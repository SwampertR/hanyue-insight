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
    def __init__(self, message: str, *, suggestions: list[str] | None = None, metric_code: str | None = None, hard: bool = False):
        super().__init__(message)
        self.suggestions = suggestions or []
        self.metric_code = metric_code
        self.hard = hard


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
    mode: Literal['scalar', 'group', 'trend', 'ranking', 'compare'] = 'scalar'
    filters: dict[str, str] = Field(default_factory=dict)
    currency: Literal['CNY', 'USD', 'HKD', 'EUR'] = 'CNY'
    limit: int = Field(default=20, ge=1, le=100)
    parser: Literal['rules', 'llm', 'faq', 'explain'] = 'rules'


EXTRA_METRIC_ALIASES: dict[str, tuple[str, ...]] = {
    'LOAN_DISBURSE_AMOUNT': ('总贷款金额', '贷款总金额', '贷款金额', '放款总额', '总放款金额', '放款总金额', '发放贷款金额', '贷出去多少钱'),
    'LOAN_OVERDUE_PRINCIPAL_RATE': ('当前逾期率', '当前金额逾期率', '贷款逾期率', '逾期比例', '不良率'),
    'LOAN_OUTSTANDING_AMOUNT': ('在贷余额', '在贷本金', '总贷款余额', '待还本金', '贷款总余额'),
    'LOAN_WEIGHTED_ANNUAL_RATE': ('加权利率', '贷款利率', '平均年利率', '在贷利率'),
    'ACCOUNT_BALANCE': ('总存款', '存款总额', '账户总余额', '存款金额'),
    'WEALTH_AUM': ('理财总规模', '理财余额', '理财总额', '理财资产'),
    'TRANSACTION_AMOUNT': ('总交易额', '交易总额', '总交易金额', '交易流水', '流水金额'),
    'REPAYMENT_AMOUNT': ('总还款额', '还款总额', '回款金额'),
    'CUSTOMER_COUNT': ('客户总数', '总客户数', '一共多少客户', '有多少客户'),
    'CUSTOMER_NEW_COUNT': ('新增客户', '新开客户', '新客数'),
    'OVERDUE_AMOUNT': ('总逾期金额', '逾期总额', '当前逾期金额'),
    'OVERDUE_CONTRACT_COUNT': ('逾期笔数', '逾期贷款数', '逾期份数'),
    'COLLECTION_RECOVERY_RATE': ('催收回款率', '清收回收率'),
}

EXPLAIN_RE = re.compile(
    r'怎么算|如何计算|怎么计算|计算公式|计算方式|计算逻辑|计算方法|统计口径|什么口径|口径是什么|口径说明|'
    r'准吗|准确吗|靠谱吗|可信吗|为啥.*估算|为什么.*估算|估算.*意思|数据来源|来自哪|哪张表|哪些表|涉及.*表|'
    r'啥意思|什么意思|怎么来的|怎么统计|如何统计|定义是什么|指标定义'
)

REGION_BRANCH_MAP: dict[str, list[str]] = {
    '华北': ['北京分行'],
    '华东': ['上海分行', '杭州分行', '南京分行'],
    '华南': ['深圳分行', '广州分行'],
    '西南': ['成都分行'],
    '华中': ['武汉分行'],
}

DEFAULT_TOP_BRANCHES = ['上海分行', '北京分行', '深圳分行', '广州分行', '杭州分行', '南京分行', '成都分行', '武汉分行']


def _metric_terms(m) -> tuple[str, ...]:
    extra = EXTRA_METRIC_ALIASES.get(m.code, ())
    return (m.name, *m.aliases, *extra)


def detect_metric(q: str, context_metric: str | None = None) -> str | None:
    ql = q.lower()
    scored = []
    for m in METRICS.values():
        score = max((len(a) for a in _metric_terms(m) if a.lower() in ql), default=0)
        if score:
            scored.append((score, m.code))
    if scored:
        scored.sort(reverse=True)
        return scored[0][1]
    if context_metric and context_metric in METRICS:
        return context_metric
    return None


def detect_explanation_intent(q: str, context_metric: str | None = None) -> str | None:
    if not EXPLAIN_RE.search(q):
        return None
    return detect_metric(q, context_metric=context_metric)


def suggest_rewrites(question: str = '', metric_code: str | None = None, branches: dict | None = None) -> list[str]:
    top_branches = (branches or {}).get('branches') or DEFAULT_TOP_BRANCHES
    b1 = '北京分行' if '北京分行' in top_branches else top_branches[0]
    b2 = '上海分行' if '上海分行' in top_branches else (top_branches[1] if len(top_branches) > 1 else b1)
    code = metric_code or detect_metric(question)
    if code and code in METRICS:
        m = METRICS[code]
        out: list[str] = []
        if m.snapshot:
            out.append(f'当前{m.name}是多少')
        else:
            out.append(f'本月{m.name}是多少')
        if 'branch_rollup' in m.dimensions or 'branch' in m.dimensions:
            out.append(f'各分行{m.name}排名')
            out.append(f'{b1}{m.name}是多少')
        if code in ('LOAN_OVERDUE_PRINCIPAL_RATE', 'LOAN_WEIGHTED_ANNUAL_RATE'):
            out.append(f'上个月的{m.name}')
        elif not m.snapshot or code in HISTORICAL_METRICS:
            out.append(f'最近6个月{m.name}按月趋势')
        else:
            out.append(f'{b2}{m.name}是多少')
        out.append(f'{m.name}是怎么计算的？')
        dedup: list[str] = []
        for item in out:
            if item not in dedup:
                dedup.append(item)
        return dedup[:4]
    return [
        '各分行当前金额逾期率排名',
        '最近6个月放款金额按月趋势',
        '本月交易金额按渠道分布',
        '当前金额逾期率是怎么计算的？',
    ]


def month_shift(d, n):
    y, m = divmod(d.year * 12 + d.month - 1 + n, 12)
    return date(y, m + 1, 1)


def number(s):
    return {'一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10, '十二': 12, '三十': 30}.get(
        s, int(s) if s.isdigit() else 0
    )


def _safe_date(y: int, m: int, d: int) -> date:
    try:
        return date(y, m, d)
    except ValueError:
        raise Clarification(f'日期 {y}-{m:02d}-{d:02d} 无效，请检查月份和天数。', hard=True)


def date_range(q, today):
    # 1. Explicit YYYY-MM-DD / YYYY/MM/DD / YYYY.MM.DD
    explicit = re.findall(r'(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})', q)
    if explicit:
        if len(explicit) > 2:
            raise Clarification('一次查询最多指定一个日期区间。', hard=True)
        d0 = _safe_date(int(explicit[0][0]), int(explicit[0][1]), int(explicit[0][2]))
        d1 = _safe_date(int(explicit[-1][0]), int(explicit[-1][1]), int(explicit[-1][2]))
        return d0, d1

    # 2. Compact 8-digit YYYYMMDD (e.g. 20261115当天)
    compact = re.findall(r'(?<!\d)(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?!\d)', q)
    if compact:
        if len(compact) > 2:
            raise Clarification('一次查询最多指定一个日期区间。', hard=True)
        d0 = _safe_date(int(compact[0][0]), int(compact[0][1]), int(compact[0][2]))
        d1 = _safe_date(int(compact[-1][0]), int(compact[-1][1]), int(compact[-1][2]))
        return d0, d1

    # 3. Chinese YYYY年M月D日/号
    ymd = re.findall(r'(\d{4})年(\d{1,2})月(\d{1,2})[日号]', q)
    if ymd:
        if len(ymd) > 2:
            raise Clarification('一次查询最多指定一个日期区间。', hard=True)
        d0 = _safe_date(int(ymd[0][0]), int(ymd[0][1]), int(ymd[0][2]))
        d1 = _safe_date(int(ymd[-1][0]), int(ymd[-1][1]), int(ymd[-1][2]))
        return d0, d1

    # 4. Bare M月D日/号 (current year, or previous year if future)
    md = re.findall(r'(?<!\d)(\d{1,2})月(\d{1,2})[日号]', q)
    if md:
        if len(md) > 2:
            raise Clarification('一次查询最多指定一个日期区间。', hard=True)
        dates = []
        for m_s, d_s in (md[0], md[-1]):
            cand = _safe_date(today.year, int(m_s), int(d_s))
            if cand > today:
                cand = _safe_date(today.year - 1, int(m_s), int(d_s))
            dates.append(cand)
        return dates[0], dates[1]

    # 5. YYYY年M月 / YYYY年M月份
    ym = re.search(r'(\d{4})年(\d{1,2})月份?', q)
    if ym:
        y_val, m_val = int(ym[1]), int(ym[2])
        if not 1 <= m_val <= 12:
            raise Clarification('请输入有效的月份（1-12月）。', hard=True)
        first = date(y_val, m_val, 1)
        last = min(month_shift(first, 1) - timedelta(days=1), today) if first <= today else month_shift(first, 1) - timedelta(days=1)
        return first, last

    # 6. Relative keywords
    if '昨天' in q or '昨日' in q:
        return today - timedelta(days=1), today - timedelta(days=1)
    if '今天' in q or '今日' in q:
        return today, today
    if '上周' in q:
        this_mon = today - timedelta(days=today.weekday())
        return this_mon - timedelta(days=7), this_mon - timedelta(days=1)
    if '本周' in q or '这周' in q:
        this_mon = today - timedelta(days=today.weekday())
        return this_mon, today
    if '去年' in q:
        return date(today.year - 1, 1, 1), date(today.year - 1, 12, 31)
    if '今年' in q or '本年' in q:
        return date(today.year, 1, 1), today
    if '本季度' in q or '这季度' in q:
        q_month = ((today.month - 1) // 3) * 3 + 1
        return date(today.year, q_month, 1), today
    if ('上月' in q or '上个月' in q) and not any(x in q for x in ('本月', '这个月')):
        return month_shift(today, -1), today.replace(day=1) - timedelta(days=1)
    if '本月' in q or '这个月' in q:
        return today.replace(day=1), today
    if '近半年' in q or '最近半年' in q or '过去半年' in q:
        return month_shift(today, -5), today

    match = re.search(r'(?:最近|近|过去)\s*([\d一二两三四五六七八九十]+)\s*(?:个)?(天|日|月|年)', q)
    if match:
        n = number(match[1])
        if n < 1 or n > 366:
            raise Clarification('时间跨度需要在 1 到 366 个单位之间。', hard=True)
        if match[2] in ('天', '日'):
            return today - timedelta(days=n - 1), today
        if match[2] == '年':
            return date(today.year - n + 1, 1, 1), today
        return month_shift(today, 1 - n), today

    # 7. Bare M月份 / M月 (not preceded by 近/最近/前/按/每/个)
    bare_m = re.search(r'(?<![\d近前按每几个上本这下])(1[0-2]|0?[1-9])月份?(?!\s*[天日])', q)
    if bare_m:
        m_val = int(bare_m[1])
        y_val = today.year if m_val <= today.month else today.year - 1
        first = date(y_val, m_val, 1)
        last = min(month_shift(first, 1) - timedelta(days=1), today)
        return first, last

    if any(x in q for x in ('季度', '年初', '月底', '前年')):
        raise Clarification('请将该时间表达改为 YYYY-MM-DD 至 YYYY-MM-DD，或直接说“本月 / 上个月 / 最近6个月 / 7月份”。')
    return None, None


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
    normalized = re.sub(r'\s+', '', question).rstrip('？?。！!；;')
    normalized = re.sub(r'^(?:请问|那么|那)+', '', normalized)
    normalized = re.sub(r'(?:分别|各自)(?=(?:是多少|多少|$))', '', normalized)
    normalized = re.sub(r'[呢呀啊吧嘛]+$', '', normalized)
    metric = FAQ_METRICS.get(normalized)
    if not metric and normalized.endswith('多少') and not normalized.endswith('是多少'):
        metric = FAQ_METRICS.get(normalized[:-2] + '是多少')
    return Plan(metric=metric, parser='faq') if metric else None


def validate_plan(plan, today, *, branches: dict | None = None):
    if plan.metric not in METRICS:
        raise Clarification('暂不支持该指标，请从「金融指标与收藏」目录查看全部 36 个认证指标。', suggestions=suggest_rewrites('', None, branches))
    m = METRICS[plan.metric]
    if plan.dimension in ('day', 'month'):
        plan.mode = 'trend'
    if plan.dimension and plan.dimension not in m.dimensions and plan.dimension not in ('day', 'month'):
        dim_names = '、'.join(DIMENSIONS.get(d, d) for d in m.dimensions if d != 'branch_rollup')
        raise Clarification(
            f'{m.name}暂不支持按「{DIMENSIONS.get(plan.dimension, plan.dimension)}」分析。支持的维度：{dim_names}。',
            metric_code=m.code,
            suggestions=suggest_rewrites('', m.code, branches),
            hard=True,
        )
    for key in plan.filters:
        if key not in m.dimensions:
            raise Clarification(
                f'{m.name}不支持按「{DIMENSIONS.get(key, key)}」筛选。',
                metric_code=m.code,
                suggestions=suggest_rewrites('', m.code, branches),
                hard=True,
            )
    if bool(plan.start) != bool(plan.end):
        if m.snapshot and plan.mode != 'trend':
            raise Clarification(
                f'{m.name}采用当前时点存量口径。如要看历史变化，请查按月/按天趋势或去掉日期查当前值。',
                metric_code=m.code,
                suggestions=suggest_rewrites('', m.code, branches),
                hard=True,
            )
        raise Clarification('请补充统计截至哪一天。' if plan.start else '请补充统计从哪一天开始。', metric_code=m.code)
    if plan.start and (plan.start > plan.end or (plan.end - plan.start).days > 3660):
        raise Clarification('日期区间无效或超过十年。', metric_code=m.code, hard=True)
    if plan.end and plan.end > today:
        raise Clarification(f'只能查询截至今天（{today.isoformat()}）的数据，未来日期请缩短范围。', metric_code=m.code, suggestions=suggest_rewrites('', m.code, branches), hard=True)
    if plan.mode in ('group', 'trend', 'ranking') and not plan.dimension:
        raise Clarification('请说明按分行、渠道、产品、月份或其他维度分析。', metric_code=m.code, suggestions=suggest_rewrites('', m.code, branches))
    if plan.mode == 'compare' and (plan.dimension or plan.filters):
        raise Clarification('环比对比目前支持整体指标；分组或筛选条件请分别查询。', metric_code=m.code, suggestions=suggest_rewrites('', m.code, branches), hard=True)
    if m.snapshot and plan.mode == 'compare':
        raise Clarification(f'{m.name}为存量指标，请使用按月趋势查询比较各月快照。', metric_code=m.code, suggestions=suggest_rewrites('', m.code, branches), hard=True)

    # Auto-promote dated scalar queries on historical snapshot series to daily trend from business_stat_daily
    if m.snapshot and plan.start and plan.mode == 'scalar' and plan.metric in HISTORICAL_METRICS and not plan.filters:
        plan.mode = 'trend'
        plan.dimension = 'day'

    if m.snapshot and plan.mode == 'trend':
        if plan.metric not in HISTORICAL_METRICS:
            raise Clarification(
                f'「{m.name}」为实时时点存量指标，日统计快照表未保存其按天历史序列。您可查询实时当前值、各分行实时排名，或查月度模拟快照（如“上个月的{m.name}”）。',
                metric_code=m.code,
                suggestions=suggest_rewrites('', m.code, branches),
                hard=True,
            )
        if plan.filters:
            raise Clarification(
                f'「{m.name}」的历史存量趋势目前仅支持全行全渠道汇总；查具体分行请去掉日期查看最新实时存量。',
                metric_code=m.code,
                suggestions=suggest_rewrites('', m.code, branches),
                hard=True,
            )
        if plan.dimension not in ('day', 'month'):
            raise Clarification('历史存量趋势仅支持按天或按月。', metric_code=m.code, hard=True)
        if not plan.start:
            plan.start = month_shift(today, -11)
            plan.end = today
    elif m.snapshot and plan.start:
        if plan.metric in HISTORICAL_METRICS and plan.filters:
            raise Clarification(
                f'「{m.name}」的历史日快照仅支持全行汇总，暂不支持同时按机构/渠道筛选；若要查该机构当前值，请去掉日期。',
                metric_code=m.code,
                suggestions=suggest_rewrites('', m.code, branches),
                hard=True,
            )
        extra_tip = f'，或直接查月度模拟快照（例如“上个月的{m.name}”）' if m.code in ('LOAN_OVERDUE_PRINCIPAL_RATE', 'LOAN_WEIGHTED_ANNUAL_RATE') else ''
        raise Clarification(
            f'「{m.name}」为实时时点存量指标，底层未留存 {plan.start} 当天的历史快照（不能按开户/放款日倒推历史余额）。请去掉日期查实时当前值或按分行对比{extra_tip}。',
            metric_code=m.code,
            suggestions=suggest_rewrites('', m.code, branches),
            hard=True,
        )

    if plan.mode == 'compare' and not plan.start:
        plan.start = today.replace(day=1)
        plan.end = today
    if plan.mode == 'compare' and (plan.start != today.replace(day=1) or plan.end != today):
        raise Clarification('当前对比口径固定为上月整月与本月截至今天，请使用“本月和上月”提问。', metric_code=m.code, suggestions=suggest_rewrites('', m.code, branches), hard=True)
    if not m.snapshot and not plan.start:
        plan.start = month_shift(today, -11 if plan.mode == 'trend' else 0)
        plan.end = today
    return plan


def _resolve_branch_filter(q: str, m, branches: dict | None, filters: dict[str, str], dim: str | None) -> tuple[str | None, str | None]:
    """Match real top-level branches, sub-branches, or regions from dim_branch.

    Returns (region_note, None) on match, or raises hard Clarification if user named
    an unsupported branch/region explicitly.
    """
    if 'branch' not in m.dimensions and 'branch_rollup' not in m.dimensions:
        return None, None
    # Skip if user is asking for breakdown across all branches
    if any(x in q for x in ('哪个分行', '各分行', '各个分行', '不同分行', '按分行', '分行排名', '各机构', '按机构', '各个支行', '各支行')):
        return None, None

    top_branches: list[str] = (branches or {}).get('branches') or DEFAULT_TOP_BRANCHES
    sub_branches: list[str] = (branches or {}).get('sub_branches') or []

    # 1. Exact sub-branch / outlet match first (longest first)
    for sb in sorted(sub_branches, key=len, reverse=True):
        if sb and sb in q:
            filters['branch'] = sb
            return None, None

    # 2. Exact top-level branch match (e.g. 北京分行 / 上海分行)
    for b in sorted(top_branches, key=len, reverse=True):
        if b and b in q:
            if 'branch_rollup' in m.dimensions:
                filters['branch_rollup'] = b
            else:
                filters['branch'] = b
            return None, None

    # 3. Named XX分行 that does NOT exist in dim_branch (e.g. 河北分行)
    named = re.search(r'([\u4e00-\u9fff]{2,6}分行)', q)
    if named:
        asked_branch = named.group(1)
        avail = '、'.join(top_branches)
        raise Clarification(
            f'当前生产库收录的一级分行为：{avail}（暂未收录「{asked_branch}」）。您可直接查询上述任意分行，或查看全行各分行排名。',
            metric_code=m.code,
            suggestions=[
                f'各分行{m.name}排名',
                f'{top_branches[0]}{m.name}是多少',
                f'{top_branches[1] if len(top_branches) > 1 else top_branches[0]}{m.name}是多少',
                f'当前{m.name}是多少' if m.snapshot else f'本月{m.name}是多少',
            ],
            hard=True,
        )

    # 4. Region expressions (华北地区 / 华东地区 / 华南地区 / 西南 / 华中)
    for region, mapped in REGION_BRANCH_MAP.items():
        if re.search(rf'{region}(?:地区|区域|片区|分行)?', q):
            live_mapped = [b for b in mapped if b in top_branches] or mapped
            if len(live_mapped) == 1:
                target = live_mapped[0]
                if 'branch_rollup' in m.dimensions:
                    filters['branch_rollup'] = target
                else:
                    filters['branch'] = target
                return f'注：数仓按分行维度建账，「{region}地区」已自动对应至该区域唯一一级分行【{target}】。', None
            raise Clarification(
                f'数仓按具体分行而非大区建账，「{region}地区」下辖：{"、".join(live_mapped)}。请选择具体分行或查看全行各分行对比。',
                metric_code=m.code,
                suggestions=[f'{b}{m.name}是多少' for b in live_mapped[:3]] + [f'各分行{m.name}排名'],
                hard=True,
            )

    return None, None


def rules(q, today, *, context_metric: str | None = None, branches: dict | None = None):
    if re.search(r'\b(select|delete|drop|insert|update|truncate|alter)\b', q, re.I) or any(
        x in q for x in ('删除', '身份证', '手机号', '银行卡号', '密码')
    ):
        raise Clarification('这里只提供聚合问数，不支持原始敏感信息或数据修改。', suggestions=suggest_rewrites(q, context_metric, branches), hard=True)
    if any(x in q for x in ('同比', '环比增速', '预测', '大于', '小于', '超过', '不超过', '至少', '不含', '剔除')):
        raise Clarification('该复杂条件暂未纳入可验证口径，请拆成基础指标或明确支持的筛选条件。', suggestions=suggest_rewrites(q, context_metric, branches))

    scored = []
    ql = q.lower()
    for m in METRICS.values():
        score = max((len(a) for a in _metric_terms(m) if a.lower() in ql), default=0)
        if score:
            scored.append((score, m.code))

    if not scored:
        # Allow multi-turn follow-up when context_metric is known AND question has a clear analytic signal
        followup_signal = bool(
            context_metric
            and context_metric in METRICS
            and (
                re.search(r'分行|支行|机构|渠道|产品|类型|阶段|等级|排名|趋势|变化|按月|每月|按天|对比|本月|上月|上个月|最近|近\d|华北|华东|华南|西南|华中|呢$', q)
            )
        )
        if followup_signal:
            code = context_metric
        else:
            raise Clarification('没有识别到金融指标，您可以直接提问业务指标（如放款金额、金额逾期率、交易金额、理财规模等），或点下方示例体验。', suggestions=suggest_rewrites(q, context_metric, branches))
    else:
        scored.sort(reverse=True)
        code = scored[0][1]
        # Soft-escalate independent multi-metric clauses so multi-intent splitter / LLM can decompose them.
        winning = METRICS[code]
        residual = q
        for a in sorted(_metric_terms(winning), key=len, reverse=True):
            residual = re.sub(re.escape(a), '', residual, flags=re.I)
        if any(any(a.lower() in residual.lower() for a in _metric_terms(METRICS[c])) for _, c in scored[1:]):
            raise Clarification('检测到单句包含多个金融指标，正在拆解或请分别提问。', metric_code=code, suggestions=suggest_rewrites(q, code, branches), hard=False)

    winning = METRICS[code]
    start, end = date_range(q, today)
    dim = None
    patterns = [
        ('customer_type', r'客户类型|个人.*企业|企业.*个人'),
        ('product_type', r'产品类型'),
        ('loan_type', r'贷款类型'),
        ('overdue_stage', r'逾期阶段|逾期等级'),
        ('collection_stage', r'催收阶段'),
        ('risk_level', r'风险等级'),
        ('collector', r'催收人员|催收员'),
        ('rule', r'哪个.*规则|命中最多'),
        ('branch', r'各.*分行|各个.*分行|哪个.*分行|按.*分行|按.*机构|不同.*机构|各.*机构|分行.*排名|各.*支行'),
        ('channel', r'渠道'),
        ('product', r'哪个.*产品|各.*产品|按产品'),
        ('status', r'状态分布|按状态|还款状态|合同状态'),
        ('transaction_type', r'交易类型'),
    ]
    found = [d for d, p in patterns if re.search(p, q)]
    if len(found) > 1:
        raise Clarification('一次支持一个分组维度，请拆开查询。', metric_code=code, suggestions=suggest_rewrites(q, code, branches), hard=True)
    if found:
        dim = found[0]
    if dim == 'branch' and '分行' in q:
        dim = 'branch_rollup'
    mode = 'group' if dim else 'scalar'
    if any(x in q for x in ('趋势', '变化', '每月', '按月', '各月', '每天', '按天', '每日')):
        if dim:
            raise Clarification('趋势分析目前按时间分组，请移除其他分组维度。', metric_code=code, suggestions=suggest_rewrites(q, code, branches), hard=True)
        dim = 'month' if any(x in q for x in ('月', '每月', '按月', '各月')) else 'day'
        mode = 'trend'
    if any(x in q for x in ('排名', '排行', '最高', '最多', '最好', '前十', '前五', 'top', 'TOP')):
        mode = 'ranking'
    if ('本月' in q or '这个月' in q) and ('上月' in q or '上个月' in q):
        mode = 'compare'
        dim = None

    filters: dict[str, str] = {}
    if '个人' in q and '企业' not in q:
        filters['customer_type'] = 'personal'
    if '企业' in q and '个人' not in q:
        filters['customer_type'] = 'enterprise'
    if '手机银行' in q:
        filters['channel'] = '手机银行'
        if dim == 'channel':
            dim = None
            mode = 'scalar'
    if '网上银行' in q:
        filters['channel'] = '网上银行'
        if dim == 'channel':
            dim = None
            mode = 'scalar'

    _resolve_branch_filter(q, winning, branches, filters, dim)

    currency = 'USD' if '美元' in q or 'USD' in q.upper() else 'HKD' if '港币' in q else 'EUR' if '欧元' in q else 'CNY'
    top = re.search(r'(?:前|top\s*)(\d+|十|五)', q, re.I)
    limit = number(top[1]) if top else 20
    return validate_plan(
        Plan(metric=code, dimension=dim, start=start, end=end, mode=mode, filters=filters, currency=currency, limit=limit, parser='rules'),
        today,
        branches=branches,
    )


def llm_plan(question, today, *, context_metric: str | None = None, branches: dict | None = None):
    url = os.getenv('LLM_BASE_URL', '').rstrip('/')
    key = os.getenv('LLM_API_KEY', '')
    model = os.getenv('LLM_MODEL', '')
    if not all((url, key, model)):
        raise Clarification('模型服务暂未配置。你可以先查询首页的常用问题或使用标准指标提问。', suggestions=suggest_rewrites(question, context_metric, branches))
    metrics = [
        {k: v for k, v in entry.items() if k in ('code', 'name', 'aliases', 'snapshot', 'dimensions')}
        for entry in public_catalog()
    ]
    top_branches = (branches or {}).get('branches') or DEFAULT_TOP_BRANCHES
    system = (
        '你是金融问数计划解析器。只输出 JSON。无法支持时输出 {"clarification":"原因"}。'
        '一次只允许一个指标和一个维度。保持用户所有条件，不可忽略未知筛选。今天为 '
        + str(today)
        + '。计划 JSON schema：'
        + json.dumps(Plan.model_json_schema(), ensure_ascii=False)
        + '。库内合法一级分行（筛选分行时请用 filters.branch_rollup）：'
        + json.dumps(top_branches, ensure_ascii=False)
        + '。指标与合法维度：'
        + json.dumps(metrics, ensure_ascii=False, separators=(',', ':'))
        + '。没有明确的时间要求时省略 start 和 end，由系统按指标默认时间填充。'
        + '当前存量指标(snapshot=true)不填日期。只有起始日且明确说“至今”时，把结束日期填为今天。'
    )
    if context_metric and context_metric in METRICS:
        system += f' 上一轮对话查询的指标为 {context_metric}（{METRICS[context_metric].name}），如果当前问题为省略指标名的追问，请沿用该指标。'
    try:
        response = httpx.post(
            url + '/chat/completions',
            headers={'Authorization': 'Bearer ' + key},
            json={
                'model': model,
                'temperature': 0,
                'messages': [
                    {'role': 'system', 'content': system},
                    {'role': 'user', 'content': question},
                ],
            },
            timeout=httpx.Timeout(22, connect=5),
            trust_env=False,
        )
        response.raise_for_status()
        raw = response.json()['choices'][0]['message']['content'].strip()
        raw = re.sub(r'^```(?:json)?\s*|\s*```$', '', raw)
        obj = json.loads(raw)
        if 'clarification' in obj:
            raise Clarification(str(obj['clarification']), suggestions=suggest_rewrites(question, context_metric, branches))
        obj['parser'] = 'llm'
        if not re.search(r'\d{4}|月份|[年月周季天日]|期间|截至|至今|昨天|先前|最近|过去', question):
            obj.pop('start', None)
            obj.pop('end', None)
        return validate_plan(Plan.model_validate(obj), today, branches=branches)
    except Clarification:
        raise
    except httpx.TimeoutException:
        raise ModelUnavailable('模型响应超时，可以重试或尝试用更标准的指标词提问。') from None
    except Exception:
        raise ModelUnavailable('模型暂时无法生成查询计划，请稍后重试。') from None


_CLAUSE_CONNECTOR_RE = re.compile(
    r'(?:[？?；;。！!\n]+|(?:[，,]\s*)?(?:以及|同时|另外|顺便问下|顺便看看|顺便查下|还有|再看看|再查下|再问下)\s*)'
)
_INTERROGATIVE_CUE_RE = re.compile(
    r'多少|是几|几笔|几家|几个|排名|排行|趋势|变化|怎么算|如何计算|口径|准吗|分布|对比|怎么样|如何|呢$'
)
_TIME_OR_SCOPE_CUE_RE = re.compile(
    r'当前|目前|现在|今天|今日|昨天|昨日|本月|这个月|上月|上个月|上上个月|下个月|今年|去年|本季度|最近|近\d|\d{4}年|\d{1,2}月份?|分行|支行|个人|企业|手机银行|网上银行'
)
_PURE_MONTH_FOLLOWUP_RE = re.compile(
    r'^(?:那|那么)?(上上个月|上上月|上个月|上月|下个月|下月|\d{4}年\d{1,2}月份?|\d{4}-\d{2}|\d{1,2}月份?)(?:的)?(?:是多少|是几|多少|怎么样|如何|呢)?$'
)


def _clean_subclause(text: str) -> str:
    s = text.strip().strip('？?；;。！!，,、 ')
    s = re.sub(r'^(?:请问一下|请问|那么|那|以及|同时|另外|还有|顺便问下|顺便看看|再看看|再查下)\s*', '', s)
    s = re.sub(r'(?:分别|各自)\s*(?=(?:是多少|是几|多少|怎么样|如何|呢|$))', '', s)
    return s.strip('？?；;。！!，,、 ')


def _non_overlapping_metric_spans(q: str) -> list[tuple[int, int, str, str]]:
    """Return non-overlapping (start, end, matched_term, metric_code) in text order."""
    candidates: list[tuple[int, int, int, str, str]] = []
    ql = q.lower()
    for m in METRICS.values():
        for term in _metric_terms(m):
            tl = term.lower()
            if not tl:
                continue
            pos = ql.find(tl)
            while pos != -1:
                candidates.append((len(term), -pos, pos, term, m.code))
                pos = ql.find(tl, pos + 1)
    # Longest match first, earliest position tie-breaker
    candidates.sort(reverse=True)
    occupied = [False] * len(q)
    chosen: list[tuple[int, int, str, str]] = []
    seen_codes: set[str] = set()
    for _length, _neg_pos, start, term, code in candidates:
        end = start + len(term)
        if any(occupied[start:end]):
            continue
        for i in range(start, end):
            occupied[i] = True
        if code not in seen_codes:
            seen_codes.add(code)
            chosen.append((start, end, term, code))
    chosen.sort(key=lambda x: x[0])
    return chosen


def _should_split_comma_pair(left: str, right: str, branches: dict | None) -> bool:
    l_clean, r_clean = _clean_subclause(left), _clean_subclause(right)
    if len(l_clean) < 3 or len(r_clean) < 3:
        return False
    # Never split pure date range prefix like "2026年8月到9月，按天看理财规模"
    l_metric = detect_metric(l_clean)
    r_metric = detect_metric(r_clean)
    l_ask = bool(_INTERROGATIVE_CUE_RE.search(l_clean) or EXPLAIN_RE.search(l_clean))
    r_ask = bool(_INTERROGATIVE_CUE_RE.search(r_clean) or EXPLAIN_RE.search(r_clean))
    if l_ask and r_ask:
        return True
    if l_metric and r_metric and (l_metric != r_metric or (_TIME_OR_SCOPE_CUE_RE.search(l_clean) and _TIME_OR_SCOPE_CUE_RE.search(r_clean))):
        return True
    if l_metric and not r_metric and r_ask and _TIME_OR_SCOPE_CUE_RE.search(r_clean):
        return True
    top_branches = (branches or {}).get('branches') or DEFAULT_TOP_BRANCHES
    l_br = [b for b in top_branches if b in l_clean]
    r_br = [b for b in top_branches if b in r_clean]
    if l_br and r_br and set(l_br) != set(r_br) and (l_metric or r_metric):
        return True
    return False


def _expand_parallel_branches(clause: str, branches: dict | None) -> list[str]:
    if any(x in clause for x in ('各分行', '各个分行', '哪个分行', '按分行', '分行排名', '不同分行')):
        return [clause]
    top_branches = (branches or {}).get('branches') or DEFAULT_TOP_BRANCHES
    # Find non-overlapping branch mentions in order
    hits: list[tuple[int, int, str]] = []
    for b in sorted(top_branches, key=len, reverse=True):
        pos = clause.find(b)
        while pos != -1:
            end = pos + len(b)
            if not any(not (end <= s or pos >= e) for s, e, _ in hits):
                hits.append((pos, end, b))
            pos = clause.find(b, pos + 1)
    hits.sort(key=lambda x: x[0])
    # Deduplicate while keeping order
    uniq_hits: list[tuple[int, int, str]] = []
    seen: set[str] = set()
    for h in hits:
        if h[2] not in seen:
            seen.add(h[2])
            uniq_hits.append(h)
    if not (2 <= len(uniq_hits) <= 4):
        return [clause]
    # Check if branches form a contiguous conjunction span like "北京分行和上海分行" / "北京分行、上海分行"
    span_start, span_end = uniq_hits[0][0], uniq_hits[-1][1]
    between_ok = all(
        re.fullmatch(r'[、，,和与及跟以及\s]*', clause[uniq_hits[i][1]:uniq_hits[i + 1][0]]) is not None
        for i in range(len(uniq_hits) - 1)
    )
    if not between_ok:
        return [clause]
    prefix, suffix = clause[:span_start], clause[span_end:]
    if not suffix.strip():
        return [clause]
    return [_clean_subclause(f'{prefix}{b}{suffix}') for _, _, b in uniq_hits]


def _expand_parallel_metrics(clause: str) -> list[str]:
    spans = _non_overlapping_metric_spans(clause)
    if not (2 <= len(spans) <= 4):
        return [clause]
    between_ok = all(
        re.fullmatch(r'[、，,和与及跟以及的\s]*', clause[spans[i][1]:spans[i + 1][0]]) is not None
        for i in range(len(spans) - 1)
    )
    if not between_ok:
        return [clause]
    prefix, suffix = clause[:spans[0][0]], clause[spans[-1][1]:]
    if not suffix.strip():
        suffix = '是多少'
    return [_clean_subclause(f'{prefix}{term}{suffix}') for _, _, term, _ in spans]


def split_subquestions(question: str, *, context_metric: str | None = None, branches: dict | None = None) -> list[tuple[str, str | None]]:
    """Decompose a compound natural-language prompt into [(sub_question, inherited_metric_code), ...].

    Returns a 1-element list for normal single-intent questions so existing behavior is 100% preserved.
    """
    raw = (question or '').strip()
    if not raw:
        return []

    # Preserve single-intent month-over-month compare queries like "本月和上月放款金额对比"
    if (
        not re.search(r'[？?；;。\n]', raw[:-1])
        and ('本月' in raw or '这个月' in raw)
        and ('上月' in raw or '上个月' in raw)
        and any(w in raw for w in ('对比', '比较', '环比'))
    ):
        return [(raw, context_metric)]

    # Step 1: Split on strong sentence / conjunction boundaries
    coarse = [c for c in _CLAUSE_CONNECTOR_RE.split(raw) if _clean_subclause(c)]

    # Step 2: Conditionally split comma-separated independent intents
    comma_expanded: list[str] = []
    for chunk in coarse:
        parts = re.split(r'[，,]', chunk)
        if len(parts) <= 1:
            comma_expanded.append(chunk)
            continue
        acc = parts[0]
        for nxt in parts[1:]:
            if _should_split_comma_pair(acc, nxt, branches):
                comma_expanded.append(acc)
                acc = nxt
            else:
                acc = acc + '，' + nxt
        comma_expanded.append(acc)

    # Step 3: Expand parallel branches & parallel metrics inside each clause
    fine: list[str] = []
    for chunk in comma_expanded:
        cleaned = _clean_subclause(chunk)
        if not cleaned:
            continue
        for b_clause in _expand_parallel_branches(cleaned, branches):
            for m_clause in _expand_parallel_metrics(b_clause):
                if m_clause:
                    fine.append(m_clause)

    if len(fine) <= 1:
        return [(raw, context_metric)]

    # Step 4: Forward/backward metric inheritance across clauses
    detected: list[str | None] = [detect_metric(c) for c in fine]
    first_known = next((m for m in detected if m), context_metric)
    out: list[tuple[str, str | None]] = []
    carry = first_known
    for clause, det in zip(fine, detected):
        if det:
            carry = det
            out.append((clause, det))
        else:
            eff_clause = clause
            if carry and carry in METRICS:
                m_meta = METRICS[carry]
                pm = _PURE_MONTH_FOLLOWUP_RE.match(re.sub(r'\s+', '', clause))
                if pm:
                    eff_clause = f'{pm.group(1)}的{m_meta.name}'
                elif not EXPLAIN_RE.search(clause) and not re.search(r'是多少|多少|排名|趋势|分布', clause):
                    base_c = re.sub(r'[呢呀啊吧嘛]+$', '', clause).rstrip('的 ')
                    eff_clause = f'{base_c}{m_meta.name}是多少'
            out.append((eff_clause, carry))
    return out


def llm_multi_plan(question: str, today: date, *, context_metric: str | None = None, branches: dict | None = None) -> list[tuple[str, Plan]]:
    """Fallback LLM decomposition when a single sentence contains multiple intents or complex phrasing."""
    url = os.getenv('LLM_BASE_URL', '').rstrip('/')
    key = os.getenv('LLM_API_KEY', '')
    model = os.getenv('LLM_MODEL', '')
    if not all((url, key, model)):
        raise Clarification('模型服务暂未配置。你可以先查询首页的常用问题或使用标准指标提问。', suggestions=suggest_rewrites(question, context_metric, branches))
    metrics = [
        {k: v for k, v in entry.items() if k in ('code', 'name', 'aliases', 'snapshot', 'dimensions')}
        for entry in public_catalog()
    ]
    top_branches = (branches or {}).get('branches') or DEFAULT_TOP_BRANCHES
    system = (
        '你是金融问数多意图计划解析器。只输出 JSON。无法支持时输出 {"clarification":"原因"}。'
        '若用户包含多个子问题或多个指标/多范围，请拆分为最多 4 个独立子计划输出：'
        '{"plans":[{"sub_question":"子问题简述","plan":<Plan JSON>}, ...]}；'
        '若只有一个问题，也可直接输出单个 Plan JSON。'
        '每个子 Plan 一次只含一个指标和一个维度，保持用户所有条件，不可忽略未知筛选。今天为 '
        + str(today)
        + '。单个 Plan JSON schema：'
        + json.dumps(Plan.model_json_schema(), ensure_ascii=False)
        + '。库内合法一级分行（筛选分行时请用 filters.branch_rollup）：'
        + json.dumps(top_branches, ensure_ascii=False)
        + '。指标与合法维度：'
        + json.dumps(metrics, ensure_ascii=False, separators=(',', ':'))
        + '。没有明确的时间要求时省略 start 和 end。当前存量指标(snapshot=true)不填日期。'
    )
    if context_metric and context_metric in METRICS:
        system += f' 上一轮对话查询的指标为 {context_metric}（{METRICS[context_metric].name}），若子问题省略指标名请沿用该指标。'
    try:
        response = httpx.post(
            url + '/chat/completions',
            headers={'Authorization': 'Bearer ' + key},
            json={
                'model': model,
                'temperature': 0,
                'messages': [
                    {'role': 'system', 'content': system},
                    {'role': 'user', 'content': question},
                ],
            },
            timeout=httpx.Timeout(24, connect=5),
            trust_env=False,
        )
        response.raise_for_status()
        raw = response.json()['choices'][0]['message']['content'].strip()
        raw = re.sub(r'^```(?:json)?\s*|\s*```$', '', raw)
        obj = json.loads(raw)
        if 'clarification' in obj:
            raise Clarification(str(obj['clarification']), suggestions=suggest_rewrites(question, context_metric, branches))
        raw_items = obj.get('plans') if isinstance(obj.get('plans'), list) else [{'sub_question': question, 'plan': obj}]
        results: list[tuple[str, Plan]] = []
        for item in raw_items[:4]:
            sub_q = str(item.get('sub_question') or question)
            p_obj = dict(item.get('plan') if isinstance(item.get('plan'), dict) else item)
            p_obj.pop('sub_question', None)
            p_obj['parser'] = 'llm'
            if not re.search(r'\d{4}|月份|[年月周季天日]|期间|截至|至今|昨天|先前|最近|过去', sub_q + ' ' + question):
                p_obj.pop('start', None)
                p_obj.pop('end', None)
            results.append((sub_q, validate_plan(Plan.model_validate(p_obj), today, branches=branches)))
        if not results:
            raise Clarification('未解析出有效查询计划，请补充具体金融指标。', suggestions=suggest_rewrites(question, context_metric, branches))
        return results
    except Clarification:
        raise
    except httpx.TimeoutException:
        raise ModelUnavailable('模型响应超时，可以重试或尝试用更标准的指标词提问。') from None
    except Exception:
        raise ModelUnavailable('模型暂时无法生成查询计划，请稍后重试。') from None
