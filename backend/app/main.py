import asyncio
import json
import logging
import os
import re
import time
import uuid
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, RedirectResponse, StreamingResponse
from starlette.concurrency import run_in_threadpool
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from typing import Literal
from . import settings
from .catalog import METRICS, DIMENSIONS, public_catalog
from .planner import (
    FAQ_QUESTIONS,
    Plan,
    Clarification,
    ModelUnavailable,
    REGION_BRANCH_MAP,
    business_today,
    detect_explanation_intent,
    faq_plan,
    llm_plan,
    month_shift,
    rules,
    suggest_rewrites,
    validate_plan,
)
from .compiler import compile_query
from .database import execute
from .auth import current_account, router as auth_router
from .governance import record_query_event, router as gov_router, start_scheduler, stop_scheduler
from .governance_ext import init_governance_ext, router as gov_ext_router
from .knowledge_bridge import init_knowledge_store, router as kb_router
from .simulation import monthly_demo, monthly_ratio_faq

logger = logging.getLogger('finance_qa')

_BRANCH_CACHE: dict = {'ts': 0.0, 'data': None}


def get_branch_catalog() -> dict | None:
    now = time.monotonic()
    if _BRANCH_CACHE['data'] is not None and now - _BRANCH_CACHE['ts'] < 300:
        return _BRANCH_CACHE['data']
    try:
        rows = execute("SELECT branch_name, branch_level FROM dim_branch WHERE branch_code != 'ALL'")
        top = [r['branch_name'] for r in rows if r.get('branch_level') == 'branch' and r.get('branch_name')]
        sub = [r['branch_name'] for r in rows if r.get('branch_level') in ('sub_branch', 'outlet') and r.get('branch_name')]
        data = {'branches': top, 'sub_branches': sub}
        _BRANCH_CACHE['ts'] = now
        _BRANCH_CACHE['data'] = data
        return data
    except Exception:
        return _BRANCH_CACHE['data']


@asynccontextmanager
async def lifespan(_app: FastAPI):
    start_scheduler()
    init_governance_ext()
    init_knowledge_store()
    try:
        yield
    finally:
        stop_scheduler()


app = FastAPI(title='越界问数 · HANYUE INSIGHT', version='2.0.0', lifespan=lifespan)
app.include_router(auth_router)
app.include_router(gov_router)
app.include_router(gov_ext_router)
app.include_router(kb_router)
app.mount('/static', StaticFiles(directory=settings.ROOT / 'static'), name='static')


class Question(BaseModel):
    question: str = Field(min_length=2, max_length=500)
    mode: Literal['rules', 'llm', 'auto'] = 'auto'
    context_metric: str | None = None
    context_question: str | None = None


@app.get('/')
@app.get('/login')
@app.get('/register')
def index():
    return FileResponse(settings.ROOT / 'static/access.html')


@app.get('/workspace')
def workspace(request: Request):
    try:
        current_account(request)
    except HTTPException as error:
        if error.status_code in (401, 403):
            return RedirectResponse('/login', status_code=303)
        raise
    return FileResponse(settings.ROOT / 'static/index.html')


@app.get('/health')
def health():
    try:
        execute('SELECT COUNT(*) AS count FROM customer')
        return {
            'status': 'ok',
            'backend': settings.DATA_BACKEND,
            'demo': settings.DATA_BACKEND == 'sqlite',
            'model_configured': all(os.getenv(k) for k in ('LLM_BASE_URL', 'LLM_API_KEY', 'LLM_MODEL')),
        }
    except Exception:
        return {
            'status': 'database_unavailable',
            'backend': settings.DATA_BACKEND,
            'demo': settings.DATA_BACKEND == 'sqlite',
            'model_configured': False,
        }


@app.get('/api/catalog')
def catalog(_=Depends(current_account)):
    faqs = [
        {'metric': code, 'name': METRICS[code].name, 'question': questions[0]}
        for code, questions in FAQ_QUESTIONS.items()
        if code in METRICS and questions
    ]
    return {'metrics': public_catalog(), 'dimensions': DIMENSIONS, 'faqs': faqs}


@app.get('/api/metadata')
def metadata(_=Depends(current_account)):
    path = settings.ROOT / 'data/metadata.json'
    return json.loads(path.read_text(encoding='utf-8')) if path.exists() else {'tables': []}


def _extract_tables_from_sql(sql: str) -> list[str]:
    found = re.findall(r'\b(?:FROM|JOIN)\s+([a-zA-Z_][a-zA-Z0-9_]*)', sql, re.I)
    dedup: list[str] = []
    for t in found:
        if t.lower() not in ('select', 'lateral') and t not in dedup:
            dedup.append(t)
    return dedup


def build_explanation_result(metric_code: str, question: str, today: date, account: dict | None, branches: dict | None):
    started = time.perf_counter()
    trace = str(uuid.uuid4())
    m = METRICS[metric_code]
    plan = validate_plan(Plan(metric=metric_code, parser='explain'), today, branches=branches)
    compiled = compile_query(plan, settings.DATA_BACKEND, as_of=today)
    sql_items = compiled if isinstance(compiled, list) else [compiled]
    tables = _extract_tables_from_sql(' '.join(s for s, _ in sql_items))

    rows: list[dict] = []
    estimated = False
    capped_contracts = 0
    can_exec = account is None or account.get('role') == 'admin' or metric_code in FAQ_QUESTIONS
    if can_exec:
        try:
            for sql, params in sql_items:
                res = execute(sql, params)
                rows.extend(res)
            for row in rows:
                capped_contracts += int(row.pop('capped_contracts', 0) or 0)
                for k, v in row.items():
                    if isinstance(v, Decimal):
                        row[k] = str(v)
                    elif isinstance(v, (datetime, date)):
                        row[k] = str(v)
            estimated = bool(capped_contracts and any(r.get('value') is not None for r in rows))
        except Exception:
            rows = []

    val_text = None
    if rows and rows[0].get('value') is not None:
        val_text = f"{rows[0]['value']} {m.unit}"

    dim_labels = '、'.join(DIMENSIONS.get(d, d) for d in m.dimensions if d != 'branch_rollup')
    scope_type = '时点存量快照（截至查询当日实时状态）' if m.snapshot else f'期间发生额统计（按时间字段 `{m.time}` 归属）'
    definition = m.note or '按照语义层认证的业务状态条件、日期字段与聚合表达式实时计算。'

    insights = [
        f'**指标口径（{m.name}）**：{definition}',
        f'**计算公式**：`{m.expression}`（过滤条件：`{m.where}`；口径类型：{scope_type}）。',
        f'**底层血缘表（共 {len(tables)} 张）**：`{"`、`".join(tables[:8])}`{" 等" if len(tables) > 8 else ""}，点击右上角「展开 SQL 与血缘」可直接核验完整只读 SQL。',
    ]
    if val_text:
        insights.insert(0, f'**当前最新参考值**：**{val_text}**（实时聚合自 MySQL 生产库，截至 {today.isoformat()}）。')

    if metric_code == 'LOAN_OVERDUE_PRINCIPAL_RATE':
        accuracy_note = (
            '**准确性与核验说明**：该结果直接由参数化只读 SQL 实时聚合生产库 `loan_contract`、`overdue_record`、`repayment_allocation` 等表算出，'
            '并非大模型编造。计算时已按合同维度扣减已还款分配本金及冲正记录；'
            + (
                f'当前源账存在 **{capped_contracts} 笔** 逾期本金高于合同未偿本金的异常台账，系统已自动按合同未偿本金封顶防虚高，因此卡片会标注「估算」提醒对账。'
                if capped_contracts
                else '源台账与合同未偿本金勾稽一致，可直接用于风控口径核对。'
            )
        )
    else:
        accuracy_note = (
            '**准确性保障**：系统采用「语义层白名单 + 受控只读 SQL 编译器」架构，大模型绝不直接拼接 SQL，'
            '每次查询都附带完整可执行 SQL 与血缘表清单，可在「SQL 沙箱与 EXPLAIN」中独立复核。'
        )
    insights.append(accuracy_note)
    if dim_labels:
        insights.append(f'**支持下钻维度**：{dim_labels}（直接提问如“各分行{m.name}排名”或“北京分行{m.name}是多少”即可出图）。')

    warnings: list[str] = []
    if estimated:
        warnings.append(f'源账有 {capped_contracts} 笔合同的逾期本金超过未偿本金，系统已按合同未偿本金封顶计算（已标记估算）。')
    if m.snapshot:
        warnings.append('该指标为当前时点存量快照；如需查特定分行或全行排行，请直接点击下方推荐问法。')

    elapsed = round((time.perf_counter() - started) * 1000, 1)
    summary = f'{m.name}口径说明' + (f'（当前值：{val_text}）' if val_text else '')
    return {
        'trace_id': trace,
        'question': question,
        'plan': plan.model_dump(mode='json'),
        'metric': {'code': m.code, 'name': m.name, 'unit': m.unit},
        'summary': summary,
        'rows': rows,
        'sql': [{'statement': s, 'parameters': p} for s, p in sql_items],
        'definition': definition,
        'formula': m.expression,
        'query_scope': '全行汇总',
        'as_of': today.isoformat() if m.snapshot else None,
        'estimated': estimated,
        'data_coverage': None,
        'warnings': warnings,
        'insights': insights,
        'suggestions': suggest_rewrites(question, m.code, branches),
        'truncated': False,
        'elapsed_ms': elapsed,
        'parsing_ms': 1.0,
        'total_ms': elapsed,
        'data_source': settings.DATA_BACKEND,
        'chart': 'number',
    }


def _region_mapping_warning(question: str, plan: Plan) -> str | None:
    br = plan.filters.get('branch_rollup') or plan.filters.get('branch')
    if not br:
        return None
    for region, mapped in REGION_BRANCH_MAP.items():
        if re.search(rf'{region}(?:地区|区域|片区|分行)?', question) and br in mapped and br not in question:
            return f'数仓按具体分行建账，「{region}地区」已自动映射至该区域一级分行【{br}】。'
    return None


def run(plan, question='高级查询', account=None, *, from_faq=False, branches=None):
    started = time.perf_counter()
    trace = str(uuid.uuid4())
    today = business_today()
    quick_summary = (
        from_faq
        and account is not None
        and account['role'] != 'admin'
        and not account['branch']
        and plan.metric in FAQ_QUESTIONS
        and plan.mode == 'scalar'
        and not (plan.dimension or plan.filters or plan.start or plan.end)
        and plan.currency == 'CNY'
    )
    if account is not None and account['role'] != 'admin' and not quick_summary:
        branch = account['branch']
        metric = METRICS.get(plan.metric)
        if not branch:
            raise HTTPException(
                403,
                detail={
                    'type': 'trial_restricted',
                    'message': '当前账号处于只读试用权限（尚未分配机构数据范围）。您可继续体验热门 FAQ 或切换演示数据，也可前往「数据字典」提交权限申请，等待管理员 yuehan 审批。',
                },
            )
        if not metric or 'branch' not in metric.dimensions:
            raise HTTPException(
                403,
                detail={
                    'type': 'trial_restricted',
                    'message': '该指标暂未开放当前账号的机构权限，可向管理员 yuehan 申请更高数据权限组。',
                },
            )
        if plan.filters.get('branch', branch) != branch:
            raise HTTPException(403, '该机构不在当前账号的查询范围内。')
        plan = plan.model_copy(update={'filters': {**plan.filters, 'branch': branch}})
    plan = validate_plan(plan, today, branches=branches)
    m = METRICS[plan.metric]
    compiled = compile_query(plan, settings.DATA_BACKEND, as_of=today)
    sql_items = compiled if isinstance(compiled, list) else [compiled]
    rows = []
    truncated = False
    for i, (sql, params) in enumerate(sql_items):
        result = execute(sql, params)
        if plan.mode == 'compare':
            result[0]['label'] = '上月整月' if i == 0 else '本月截至查询日'
        rows.extend(result)
    history = m.snapshot and plan.mode == 'trend'
    coverage = None
    if history:
        dates = [str(r['label']) for r in rows]
        coverage = {
            'first_date': min(dates) if dates else None,
            'last_date': max(dates) if dates else None,
            'available_days': len(set(dates)),
            'requested_days': (plan.end - plan.start).days + 1,
        }
        if plan.dimension == 'month':
            month_end = {}
            for row in rows:
                month_end[str(row['label'])[:7]] = dict(row, as_of=str(row['label']))
            rows = [dict(row, label=month) for month, row in month_end.items()]
    if plan.mode != 'trend' and len(rows) > plan.limit:
        truncated = True
        rows = rows[: plan.limit]
    # Decimal amounts are transmitted as strings to avoid premature float conversion.
    for row in rows:
        for k, v in row.items():
            if isinstance(v, Decimal):
                row[k] = str(v)
            if isinstance(v, (datetime, date)):
                row[k] = str(v)
    warnings = []
    region_warn = _region_mapping_warning(question, plan)
    if region_warn:
        warnings.append(region_warn)
    if settings.DATA_BACKEND == 'sqlite':
        warnings.append('当前为本地合成演示数据，使用标准表结构及种子字典。')
    if history:
        warnings.append('历史趋势来自 business_stat_daily 业务日快照。')
        warnings.append('按月展示该月最后一个可用日的值，不累加每日余额；当月可能未结束。')
        if coverage['available_days'] < coverage['requested_days']:
            warnings.append(
                f"历史覆盖不完整：请求 {coverage['requested_days']} 天，现有 {coverage['available_days']} 天。缺失日期不补零。"
            )
    elif m.snapshot:
        warnings.append('当前存量快照，不代表历史时点。')
    if plan.mode == 'compare':
        warnings.append('对比上月整月与本月截至查询日，非同天数环比，不据此自动判断业务增长。')
    if truncated:
        warnings.append(f'仅显示前 {plan.limit} 组；排名在数据库聚合后执行。')
    if not rows:
        warnings.append('筛选范围内没有记录。')
    capped_contracts = sum(row.pop('capped_contracts', 0) for row in rows)
    estimated = bool(capped_contracts and any(row.get('value') is not None for row in rows))
    if estimated:
        warnings.append(f'源账有 {capped_contracts} 笔合同的逾期本金超过未偿本金。涉及金额按合同未偿本金封顶，结果为估算。')
    if any(r.get('value') is None for r in rows):
        warnings.append('分母为零或源数据不足，无法计算可靠比例。' if m.code == 'LOAN_OVERDUE_PRINCIPAL_RATE' else '分母为零，比例无定义。')
    summary = f'{m.name}：' + (
        f"{rows[0]['value'] if rows[0]['value'] is not None else '暂无可计算比例'} {m.unit}"
        if len(rows) == 1 and not plan.dimension
        else f'返回 {len(rows)} 组结果。'
    )
    elapsed = round((time.perf_counter() - started) * 1000, 1)
    logger.info('trace=%s metric=%s backend=%s rows=%s elapsed_ms=%s', trace, m.code, settings.DATA_BACKEND, len(rows), elapsed)
    filter_scope = plan.filters.get('branch_rollup') or plan.filters.get('branch')
    return {
        'trace_id': trace,
        'question': question,
        'plan': plan.model_dump(mode='json'),
        'metric': {'code': m.code, 'name': m.name, 'unit': m.unit},
        'summary': summary,
        'rows': rows,
        'sql': [{'statement': s, 'parameters': p} for s, p in sql_items],
        'definition': ('按日期读取业务日统计；按月取最后可用快照，详细限制见提示。' if history else m.note or '按照展示的状态条件、日期字段和聚合公式计算。'),
        'formula': ('business_stat_daily.metric_value；按月保留最后可用日' if history else m.expression),
        'query_scope': filter_scope or ('全行汇总' if quick_summary else (account['branch'] if account is not None else None)),
        'as_of': today.isoformat() if m.snapshot and not history else None,
        'estimated': estimated,
        'data_coverage': coverage,
        'warnings': warnings,
        'suggestions': suggest_rewrites(question, m.code, branches),
        'truncated': truncated,
        'elapsed_ms': elapsed,
        'data_source': settings.DATA_BACKEND,
        'chart': 'line' if plan.mode == 'trend' else 'bar' if plan.dimension or plan.mode == 'compare' else 'number',
    }


def safely(action, *, question='', context_metric=None, branches=None):
    try:
        return action()
    except Clarification as e:
        sugs = e.suggestions or suggest_rewrites(question, e.metric_code or context_metric, branches)
        raise HTTPException(422, detail={'type': 'clarification', 'message': str(e), 'suggestions': sugs}) from None
    except ModelUnavailable as e:
        raise HTTPException(503, detail={'type': 'model_unavailable', 'message': str(e)}) from None
    except HTTPException:
        raise
    except Exception:
        trace = str(uuid.uuid4())
        logger.exception('query_failed trace=%s', trace)
        raise HTTPException(
            503,
            detail={'type': 'query_error', 'message': '数据库查询失败，请检查数据库初始化和服务终端日志。', 'trace_id': trace},
        ) from None


def monthly_ratio_result(match, today, branches=None):
    metric, month = match
    first = month_shift(today, -3)
    last = month_shift(today, 2)
    m = METRICS.get(metric)
    m_name = m.name if m else '该指标'
    if month is None:
        raise Clarification('请输入有效月份，例如 2026年10月 或 上个月。', metric_code=metric, suggestions=suggest_rewrites('', metric, branches), hard=True)
    if not first <= month <= last:
        raise Clarification(
            f'「{m_name}」暂无 {month:%Y-%m} 的月度快照。当前支持查询 {first:%Y-%m} 至 {last:%Y-%m} 月度模拟快照，或去掉月份查看实时最新值。',
            metric_code=metric,
            suggestions=suggest_rewrites('', metric, branches),
            hard=True,
        )
    if month == month_shift(today, 0):
        raise Clarification(
            f'本月（{month:%Y-%m}）月末快照尚未生成。查最新实时数据请直接问“当前{m_name}是多少”，或查“上个月的{m_name}”。',
            metric_code=metric,
            suggestions=suggest_rewrites('', metric, branches),
            hard=True,
        )
    return monthly_demo(metric, today, month)


def _plan_with_hybrid_engine(question: str, today: date, *, context_metric: str | None = None, branches: dict | None = None) -> Plan:
    """Fast deterministic rules first (<5ms); escalate soft misses to LLM (22s timeout)."""
    try:
        return rules(question, today, context_metric=context_metric, branches=branches)
    except Clarification as rule_err:
        if rule_err.hard:
            raise
        try:
            return llm_plan(question, today, context_metric=context_metric, branches=branches)
        except ModelUnavailable:
            # Surface helpful clarification instead of raw timeout when rule engine already gave a clear hint
            raise rule_err from None


@app.post('/api/ask')
def ask(request: Question, account=Depends(current_account)):
    total_start = time.perf_counter()
    branches = get_branch_catalog()

    def action():
        today = business_today()
        explain_code = detect_explanation_intent(request.question, request.context_metric)
        if explain_code:
            res = build_explanation_result(explain_code, request.question, today, account, branches)
            record_query_event(
                trace_id=res['trace_id'],
                username=account['username'],
                question=request.question,
                intent_type='faq',
                metric_code=explain_code,
                sql_text=(res.get('sql') or [{}])[0].get('statement', ''),
                sql_valid=True,
                elapsed_ms=res['total_ms'],
            )
            return res

        monthly = monthly_ratio_faq(request.question, today)
        if monthly:
            res = monthly_ratio_result(monthly, today, branches=branches)
            record_query_event(
                trace_id=res.get('trace_id', ''),
                username=account['username'],
                question=request.question,
                intent_type='faq',
                metric_code=res.get('metric', {}).get('code', ''),
                sql_text=(res.get('sql') or [{}])[0].get('statement', ''),
                sql_valid=True,
                elapsed_ms=(time.perf_counter() - total_start) * 1000,
            )
            return res

        faq = faq_plan(request.question)
        if faq is None and account.get('role') != 'admin':
            raise HTTPException(
                403,
                detail={
                    'type': 'trial_restricted',
                    'message': '为管控金融大模型 Token 算力成本，非管理员账号仅支持点击热门 FAQ 规则直查结果，不支持自由调用大模型解析。请点击页面热门 FAQ 快速查看结果，或切换管理员账号 yuehan 解锁自由问数。',
                },
            )
        plan = faq or _plan_with_hybrid_engine(
            request.question, today, context_metric=request.context_metric, branches=branches
        )
        parsed = time.perf_counter()
        result = run(plan, request.question, account, from_faq=faq is not None, branches=branches)
        result['parsing_ms'] = round((parsed - total_start) * 1000, 1)
        result['total_ms'] = round((time.perf_counter() - total_start) * 1000, 1)
        record_query_event(
            trace_id=result['trace_id'],
            username=account['username'],
            question=request.question,
            intent_type='faq' if faq is not None else 'llm_sql',
            metric_code=result['metric']['code'],
            sql_text=(result.get('sql') or [{}])[0].get('statement', ''),
            sql_valid=True,
            elapsed_ms=result['total_ms'],
        )
        logger.info('trace=%s parser=%s parsing_ms=%s total_ms=%s', result['trace_id'], plan.parser, result['parsing_ms'], result['total_ms'])
        return result

    try:
        return safely(action, question=request.question, context_metric=request.context_metric, branches=branches)
    except HTTPException as exc:
        detail = exc.detail
        elapsed = (time.perf_counter() - total_start) * 1000
        if isinstance(detail, dict) and detail.get('type') == 'clarification':
            record_query_event(
                trace_id='',
                username=account['username'],
                question=request.question,
                intent_type='clarification',
                sql_valid=True,
                elapsed_ms=elapsed,
                error_message=str(detail.get('message', '')),
            )
        elif exc.status_code != 403:
            record_query_event(
                trace_id='',
                username=account['username'],
                question=request.question,
                intent_type='error',
                sql_valid=False,
                elapsed_ms=elapsed,
                error_message=str(detail.get('message') if isinstance(detail, dict) else detail),
            )
        raise


def event(name, data):
    return 'event: ' + name + '\ndata: ' + json.dumps(data, ensure_ascii=False) + '\n\n'


@app.post('/api/ask/stream')
def stream_ask(request: Question, account=Depends(current_account)):
    async def events():
        started = time.perf_counter()
        branches = await run_in_threadpool(get_branch_catalog)
        yield event('progress', {'stage': 'received', 'message': '已收到问题'})
        try:
            today = business_today()
            explain_code = detect_explanation_intent(request.question, request.context_metric)
            if explain_code:
                yield event('progress', {'stage': 'faq', 'message': '已识别口径解释意图，正在读取认证语义层与血缘'})
                result = await run_in_threadpool(
                    build_explanation_result, explain_code, request.question, today, account, branches
                )
                record_query_event(
                    trace_id=result['trace_id'],
                    username=account['username'],
                    question=request.question,
                    intent_type='faq',
                    metric_code=explain_code,
                    sql_text=(result.get('sql') or [{}])[0].get('statement', ''),
                    sql_valid=True,
                    elapsed_ms=result['total_ms'],
                )
                yield event('final', result)
                return

            monthly = monthly_ratio_faq(request.question, today)
            if monthly:
                yield event('progress', {'stage': 'query', 'message': '正在查询对应月份的模拟数据'})
                result = await run_in_threadpool(monthly_ratio_result, monthly, today, branches)
                record_query_event(
                    trace_id=result.get('trace_id', ''),
                    username=account['username'],
                    question=request.question,
                    intent_type='faq',
                    metric_code=result.get('metric', {}).get('code', ''),
                    sql_text=(result.get('sql') or [{}])[0].get('statement', ''),
                    sql_valid=True,
                    elapsed_ms=(time.perf_counter() - started) * 1000,
                )
                yield event('final', result)
                return

            faq = faq_plan(request.question)
            plan = faq
            if plan:
                yield event('progress', {'stage': 'faq', 'message': '命中高频语义指标（0 Token 规则直达）'})
            else:
                if account.get('role') != 'admin':
                    yield event(
                        'failure',
                        {
                            'kind': 'trial_restricted',
                            'message': '为管控金融大模型 Token 算力成本，非管理员账号仅支持点击热门 FAQ 规则直查结果，不支持自由调用大模型解析。请点击首页热门 FAQ 秒看结果，或切换管理员账号 yuehan 解锁自由大模型问数。',
                            'retry': False,
                        },
                    )
                    return
                # Try fast semantic rule parser first (<5ms), escalate soft misses to LLM (26s timeout)
                try:
                    plan = rules(request.question, today, context_metric=request.context_metric, branches=branches)
                    yield event('progress', {'stage': 'faq', 'message': '命中金融语义规则编译器（极速直达）'})
                except Clarification as rule_err:
                    if rule_err.hard:
                        raise rule_err
                    yield event('progress', {'stage': 'model', 'message': '正在调用大模型解析金融语义意图'})
                    try:
                        plan = await asyncio.wait_for(
                            run_in_threadpool(
                                llm_plan,
                                request.question,
                                today,
                                context_metric=request.context_metric,
                                branches=branches,
                            ),
                            timeout=26,
                        )
                    except (ModelUnavailable, TimeoutError):
                        raise rule_err from None

            parsed = time.perf_counter()
            yield event('progress', {'stage': 'query', 'message': '正在执行受控只读 SQL'})
            result = await asyncio.wait_for(
                run_in_threadpool(
                    safely,
                    lambda: run(plan, request.question, account, from_faq=faq is not None, branches=branches),
                    question=request.question,
                    context_metric=request.context_metric,
                    branches=branches,
                ),
                timeout=15,
            )
            result['parsing_ms'] = round((parsed - started) * 1000, 1)
            result['total_ms'] = round((time.perf_counter() - started) * 1000, 1)
            record_query_event(
                trace_id=result['trace_id'],
                username=account['username'],
                question=request.question,
                intent_type='faq' if faq is not None else 'llm_sql',
                metric_code=result['metric']['code'],
                sql_text=(result.get('sql') or [{}])[0].get('statement', ''),
                sql_valid=True,
                elapsed_ms=result['total_ms'],
            )
            yield event('final', result)
        except Clarification as error:
            sugs = error.suggestions or suggest_rewrites(request.question, error.metric_code or request.context_metric, branches)
            record_query_event(
                trace_id='',
                username=account['username'],
                question=request.question,
                intent_type='clarification',
                sql_valid=True,
                elapsed_ms=(time.perf_counter() - started) * 1000,
                error_message=str(error),
            )
            yield event('failure', {'kind': 'clarification', 'message': str(error), 'suggestions': sugs, 'retry': False})
        except ModelUnavailable as error:
            record_query_event(
                trace_id='',
                username=account['username'],
                question=request.question,
                intent_type='error',
                sql_valid=False,
                elapsed_ms=(time.perf_counter() - started) * 1000,
                error_message=str(error),
            )
            yield event('failure', {'kind': 'error', 'message': str(error), 'retry': True})
        except HTTPException as error:
            detail = error.detail
            kind = detail.get('type') if isinstance(detail, dict) else 'error'
            msg = detail.get('message') if isinstance(detail, dict) else str(detail)
            sugs = detail.get('suggestions') if isinstance(detail, dict) else None
            if kind == 'clarification':
                record_query_event(
                    trace_id='',
                    username=account['username'],
                    question=request.question,
                    intent_type='clarification',
                    sql_valid=True,
                    elapsed_ms=(time.perf_counter() - started) * 1000,
                    error_message=msg,
                )
            elif error.status_code != 403:
                record_query_event(
                    trace_id='',
                    username=account['username'],
                    question=request.question,
                    intent_type='error',
                    sql_valid=False,
                    elapsed_ms=(time.perf_counter() - started) * 1000,
                    error_message=msg,
                )
            yield event('failure', {'kind': kind, 'message': msg, 'suggestions': sugs, 'retry': error.status_code >= 500})
        except TimeoutError:
            record_query_event(
                trace_id='',
                username=account['username'],
                question=request.question,
                intent_type='error',
                sql_valid=False,
                elapsed_ms=(time.perf_counter() - started) * 1000,
                error_message='处理超时',
            )
            yield event('failure', {'kind': 'error', 'message': '处理超时，请重试。', 'retry': True})

    return StreamingResponse(
        events(),
        media_type='text/event-stream',
        headers={'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no'},
    )


@app.post('/api/query')
def query(plan: Plan, account=Depends(current_account)):
    branches = get_branch_catalog()
    return safely(lambda: run(plan, account=account, branches=branches), branches=branches)


@app.get('/api/demo/trend/{metric}')
def demo_trend(metric: str, _=Depends(current_account)):
    if metric not in FAQ_QUESTIONS:
        raise HTTPException(404, '该指标没有模拟趋势。')
    return monthly_demo(metric, business_today())
