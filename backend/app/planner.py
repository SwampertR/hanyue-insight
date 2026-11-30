"""Natural language -> validated analytic plan (no generated SQL)."""
import calendar
import json
import os
import re
from datetime import date, datetime, timedelta
from typing import Literal
from zoneinfo import ZoneInfo
import httpx
from pydantic import BaseModel, Field, ConfigDict
from .catalog import METRICS, DIMENSIONS, HISTORICAL_METRICS, public_catalog


class Clarification(ValueError):
    pass


class ModelUnavailable(RuntimeError):
    pass


def business_today():
    return datetime.now(ZoneInfo('Asia/Shanghai')).date()


class Plan(BaseModel):
    model_config = ConfigDict(extra='forbid')
    metric: str
    dimension: str | None = None
    start: date | None = None
    end: date | None = None  # inclusive dates in API; compiler uses exclusive next day
    mode: Literal['scalar','group','trend','ranking','compare'] = 'scalar'
    filters: dict[str,str] = Field(default_factory=dict)
    currency: Literal['CNY','USD','HKD','EUR'] = 'CNY'
    limit: int = Field(default=20,ge=1,le=100)
    parser: Literal['rules','llm','faq'] = 'rules'


def month_shift(d, n):
    y,m = divmod(d.year*12+d.month-1+n,12)
    return date(y,m+1,1)


def number(s):
    return {'一':1,'二':2,'两':2,'三':3,'四':4,'五':5,'六':6,'七':7,'八':8,'九':9,'十':10,'十二':12,'三十':30}.get(s,int(s) if s.isdigit() else 0)


def date_range(q, today):
    explicit = re.findall(r'\d{4}-\d{2}-\d{2}',q)
    if explicit:
        if len(explicit)>2: raise Clarification('一次查询最多指定一个日期区间。')
        return date.fromisoformat(explicit[0]),date.fromisoformat(explicit[-1])
    ym = re.search(r'(\d{4})年(\d{1,2})月',q)
    if ym:
        first=date(int(ym[1]),int(ym[2]),1)
        return first,month_shift(first,1)-timedelta(days=1)
    if '昨天' in q: return today-timedelta(days=1),today-timedelta(days=1)
    if '今天' in q or '今日' in q: return today,today
    if '今年' in q or '本年' in q: return date(today.year,1,1),today
    if '上月' in q and not any(x in q for x in ('本月','这个月')):
        return month_shift(today,-1),today.replace(day=1)-timedelta(days=1)
    if '本月' in q or '这个月' in q: return today.replace(day=1),today
    match=re.search(r'(?:最近|近|过去)\s*([\d一二两三四五六七八九十]+)\s*(?:个)?(天|日|月|年)',q)
    if match:
        n=number(match[1])
        if n<1 or n>366: raise Clarification('时间跨度需要在 1 到 366 个单位之间。')
        if match[2] in ('天','日'): return today-timedelta(days=n-1),today
        if match[2]=='年': return date(today.year-n+1,1,1),today
        return month_shift(today,1-n),today
    if any(x in q for x in ('去年','上周','本周','季度','年初','月底','上个月','前年')):
        raise Clarification('请将该时间表达改为 YYYY-MM-DD 至 YYYY-MM-DD。')
    return None,None


FAQ_QUESTIONS = {
    'CUSTOMER_COUNT': ('客户总数是多少', '目前有多少客户', '当前客户数'),
    'CUSTOMER_NEW_COUNT': ('本月新增客户数是多少', '这个月新来了多少位客户'),
    'ACCOUNT_ACTIVE_COUNT': ('当前正常账户数是多少',),
    'WEALTH_AUM': ('当前理财持仓规模是多少',),
    'TRANSACTION_AMOUNT': ('本月交易金额是多少',),
    'LOAN_DISBURSE_AMOUNT': ('本月放款金额是多少',),
    'OVERDUE_CONTRACT_COUNT': ('当前逾期合同数是多少', '现在有多少份合同逾期'),
    'COLLECTION_RECOVERY_RATE': ('催收回收率是多少',),
    'LOAN_OVERDUE_PRINCIPAL_RATE': ('当前金额逾期率是多少', '当前逾期率是多少', '金额逾期率是多少', '今天金额逾期率是多少', '今天逾期率是多少'),
    'LOAN_WEIGHTED_ANNUAL_RATE': ('当前在贷加权平均年利率是多少', '贷款加权平均利率是多少', '今天在贷加权平均年利率是多少'),
}
FAQ_METRICS = {question: metric for metric, questions in FAQ_QUESTIONS.items() for question in questions}


def faq_plan(question):
    normalized = re.sub(r'\s+', '', question).rstrip('？?。！!')
    metric = FAQ_METRICS.get(normalized)
    return Plan(metric=metric, parser='faq') if metric else None


def validate_plan(plan, today):
    if plan.metric not in METRICS: raise Clarification('暂不支持该指标，请从指标目录选择。')
    m=METRICS[plan.metric]
    if plan.dimension in ('day','month'):plan.mode='trend'
    if plan.dimension and plan.dimension not in m.dimensions and plan.dimension not in ('day','month'):
        raise Clarification(f'{m.name}不支持按{DIMENSIONS.get(plan.dimension,plan.dimension)}分析。')
    for key in plan.filters:
        if key not in m.dimensions: raise Clarification(f'{m.name}不支持筛选 {key}。')
    if bool(plan.start) != bool(plan.end):
        if m.snapshot and plan.mode != 'trend':
            raise Clarification('这个指标采用当前存量。如要查历史，请指定趋势和时间范围。')
        raise Clarification('请补充统计截至哪一天。' if plan.start else '请补充统计从哪一天开始。')
    if plan.start and (plan.start>plan.end or (plan.end-plan.start).days>3660):
        raise Clarification('日期区间无效或超过十年。')
    if plan.end and plan.end>today: raise Clarification('只能查询截至今天的数据，未来日期请缩短范围。')
    if plan.mode in ('group','trend','ranking') and not plan.dimension:
        raise Clarification('请说明按渠道、机构、月份或其他维度分析。')
    if plan.mode=='compare' and (plan.dimension or plan.filters):
        raise Clarification('目前对比支持整体指标；分组或筛选条件请分别查询。')
    if m.snapshot and plan.mode=='compare':
        raise Clarification('存量指标请使用按月趋势查询，比较各月最后一个可用快照。')
    if m.snapshot and plan.mode=='trend':
        if plan.metric not in HISTORICAL_METRICS:
            raise Clarification('老师日统计未保存这个指标的快照，请查询当前值。')
        if plan.filters: raise Clarification('历史存量趋势目前仅支持全机构全渠道，筛选后的精确快照暂未接入。')
        if plan.dimension not in ('day','month'): raise Clarification('历史存量趋势仅支持按天或按月。')
        if not plan.start:plan.start=month_shift(today,-11);plan.end=today
    elif m.snapshot and plan.start:
        raise Clarification('当前存量指标请去掉时间区间；按开户日筛选不能代表历史余额。')
    if plan.mode=='compare' and not plan.start:
        plan.start=today.replace(day=1); plan.end=today
    if plan.mode=='compare' and (plan.start!=today.replace(day=1) or plan.end!=today):
        raise Clarification('当前对比口径固定为上月整月与本月截至今天，请使用“本月和上月”提问。')
    if not m.snapshot and not plan.start:
        plan.start=month_shift(today,-11 if plan.mode=='trend' else 0); plan.end=today
    return plan


def rules(q,today):
    if re.search(r'\b(select|delete|drop|insert|update|truncate|alter)\b',q,re.I) or any(x in q for x in ('删除','身份证','手机号','银行卡号','密码')):
        raise Clarification('这里只提供聚合问数，不支持原始敏感信息或数据修改。')
    if any(x in q for x in ('同比','环比增速','预测','大于','小于','超过','不超过','至少','不含','剔除')):
        raise Clarification('该复杂条件暂未纳入可验证口径，请拆成基础指标或明确支持的筛选条件。')
    scored=[]
    for m in METRICS.values():
        score=max((len(a) for a in (m.name,*m.aliases) if a.lower() in q.lower()),default=0)
        if score: scored.append((score,m.code))
    if not scored: raise Clarification('没有识别到指标，请参考示例或选择指标目录。')
    scored.sort(reverse=True)
    code=scored[0][1]
    # Reject two independent measures, but allow aliases nested inside a longer name.
    winning=METRICS[code]
    residual=q
    for a in sorted((winning.name,*winning.aliases),key=len,reverse=True): residual=re.sub(re.escape(a),'',residual,flags=re.I)
    if any(any(a.lower() in residual.lower() for a in (METRICS[c].name,*METRICS[c].aliases)) for _,c in scored[1:]):
        raise Clarification('一次请查询一个指标，多个指标请分别提问。')
    start,end=date_range(q,today)
    dim=None
    patterns=[('customer_type',r'客户类型|个人.*企业|企业.*个人'),('product_type',r'产品类型'),('loan_type',r'贷款类型'),('overdue_stage',r'逾期阶段|逾期等级'),('collection_stage',r'催收阶段'),('risk_level',r'风险等级'),('collector',r'催收人员|催收员'),('rule',r'哪个.*规则|命中最多'),('branch',r'各.*分行|哪个.*分行|按.*机构|不同.*机构|各.*机构|分行.*排名'),('channel',r'渠道'),('product',r'哪个.*产品|各.*产品|按产品'),('status',r'状态分布|按状态|还款状态|合同状态'),('transaction_type',r'交易类型')]
    found=[d for d,p in patterns if re.search(p,q)]
    if len(found)>1: raise Clarification('一次支持一个分组维度，请拆开查询。')
    if found: dim=found[0]
    if dim=='branch' and '分行' in q:dim='branch_rollup'
    mode='group' if dim else 'scalar'
    if any(x in q for x in ('趋势','变化','每月','按月','每天','按天','每日')):
        if dim: raise Clarification('趋势分析目前按时间分组，请移除其他分组维度。')
        dim='month' if any(x in q for x in ('月','每月','按月')) else 'day'; mode='trend'
    if any(x in q for x in ('排名','最高','最多','最好','前十','前五','top')):
        mode='ranking'
    if '本月' in q and '上月' in q: mode='compare';dim=None
    filters={}
    if '个人' in q and '企业' not in q: filters['customer_type']='personal'
    if '企业' in q and '个人' not in q: filters['customer_type']='enterprise'
    if '手机银行' in q: filters['channel']='手机银行'
    if '网上银行' in q: filters['channel']='网上银行'
    # A named branch must not silently become an unfiltered overall query.
    if re.search(r'[\u4e00-\u9fff]{2,}分行',q) and not any(x in q for x in ('哪个分行','各分行','不同分行','按分行')):
        raise Clarification('指定分行筛选请在高级条件中填写完整机构名称。')
    currency='USD' if '美元' in q or 'USD' in q.upper() else 'HKD' if '港币' in q else 'EUR' if '欧元' in q else 'CNY'
    top=re.search(r'(?:前|top\s*)(\d+|十|五)',q,re.I)
    limit=number(top[1]) if top else 20
    return validate_plan(Plan(metric=code,dimension=dim,start=start,end=end,mode=mode,filters=filters,currency=currency,limit=limit),today)


def llm_plan(question,today):
    url=os.getenv('LLM_BASE_URL','').rstrip('/')
    key=os.getenv('LLM_API_KEY',''); model=os.getenv('LLM_MODEL','')
    if not all((url,key,model)):
        raise Clarification('模型服务暂未配置。你可以先查询首页的常用问题。')
    metrics = [{key: value for key, value in entry.items() if key in ('code','name','aliases','snapshot','dimensions')}
               for entry in public_catalog()]
    system='你是金融问数计划解析器。只输出 JSON。无法支持时输出 {"clarification":"原因"}。一次只允许一个指标和一个维度。保持用户所有条件，不可忽略未知筛选。今天为 '+str(today)+'。计划 JSON schema：'+json.dumps(Plan.model_json_schema(),ensure_ascii=False)+'。指标与合法维度：'+json.dumps(metrics,ensure_ascii=False,separators=(',',':'))
    system += '没有明确的时间要求时省略 start 和 end，由系统按指标默认时间填充。当前存量指标不填日期。只有起始日且明确说“至今”时，把结束日期填为今天。'
    try:
        response=httpx.post(url+'/chat/completions',headers={'Authorization':'Bearer '+key},json={'model':model,'temperature':0,'messages':[{'role':'system','content':system},{'role':'user','content':question}]},timeout=httpx.Timeout(10,connect=3),trust_env=False)
        response.raise_for_status()
        raw=response.json()['choices'][0]['message']['content'].strip()
        raw=re.sub(r'^```(?:json)?\s*|\s*```$','',raw)
        obj=json.loads(raw)
        if 'clarification' in obj: raise Clarification(str(obj['clarification']))
        obj['parser']='llm'
        if not re.search(r'\d{4}|月份|[年月周季天日]|期间|截至|至今|昨天|先前|最近|过去',question):
            obj.pop('start',None)
            obj.pop('end',None)
        return validate_plan(Plan.model_validate(obj),today)
    except Clarification:
        raise
    except httpx.TimeoutException:
        raise ModelUnavailable('模型响应超时，可以重试或先查首页的常用问题。') from None
    except Exception:
        raise ModelUnavailable('模型暂时无法生成查询计划，请稍后重试。') from None
