import asyncio
import json
import logging
import os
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
from .planner import FAQ_QUESTIONS, Plan, Clarification, ModelUnavailable, business_today, faq_plan, llm_plan, month_shift, validate_plan
from .compiler import compile_query
from .database import execute
from .auth import current_account, router as auth_router
from .governance import record_query_event, router as gov_router, start_scheduler, stop_scheduler
from .governance_ext import init_governance_ext, router as gov_ext_router
from .knowledge_bridge import init_knowledge_store, router as kb_router
from .simulation import monthly_demo, monthly_ratio_faq

logger = logging.getLogger('finance_qa')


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


def run(plan, question='高级查询', account=None, *, from_faq=False):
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
    plan = validate_plan(plan, today)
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
        'query_scope': '全行汇总' if quick_summary else (account['branch'] if account is not None else None),
        'as_of': today.isoformat() if m.snapshot and not history else None,
        'estimated': estimated,
        'data_coverage': coverage,
        'warnings': warnings,
        'truncated': truncated,
        'elapsed_ms': elapsed,
        'data_source': settings.DATA_BACKEND,
        'chart': 'line' if plan.mode == 'trend' else 'bar' if plan.dimension or plan.mode == 'compare' else 'number',
    }


def safely(action):
    try:
        return action()
    except Clarification as e:
        raise HTTPException(422, detail={'type': 'clarification', 'message': str(e)}) from None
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


def monthly_ratio_result(match, today):
    metric, month = match
    first = month_shift(today, -3)
    last = month_shift(today, 2)
    if month is None:
        raise Clarification('请输入有效月份，例如 2026 年 10 月。')
    if not first <= month <= last:
        raise Clarification(f'该指标暂无所问月份的快照。模拟月份可查 {first:%Y-%m} 至 {last:%Y-%m}。')
    if month == month_shift(today, 0):
        raise Clarification('本月月末快照尚未生成。查最新实际数据，请点击首页的当前指标。')
    return monthly_demo(metric, today, month)


@app.post('/api/ask')
def ask(request: Question, account=Depends(current_account)):
    total_start = time.perf_counter()

    def action():
        today = business_today()
        monthly = monthly_ratio_faq(request.question, today)
        if monthly:
            res = monthly_ratio_result(monthly, today)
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
        plan = faq or llm_plan(request.question, business_today())
        parsed = time.perf_counter()
        result = run(plan, request.question, account, from_faq=faq is not None)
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
        return safely(action)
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
        yield event('progress', {'stage': 'received', 'message': '已收到问题'})
        try:
            today = business_today()
            monthly = monthly_ratio_faq(request.question, today)
            if monthly:
                yield event('progress', {'stage': 'query', 'message': '正在查询对应月份的模拟数据'})
                result = await run_in_threadpool(monthly_ratio_result, monthly, today)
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
                yield event('progress', {'stage': 'model', 'message': '正在解析金融语义意图'})
                plan = await asyncio.wait_for(
                    run_in_threadpool(llm_plan, request.question, business_today()),
                    timeout=13,
                )
            parsed = time.perf_counter()
            yield event('progress', {'stage': 'query', 'message': '正在执行受控只读 SQL'})
            result = await asyncio.wait_for(
                run_in_threadpool(safely, lambda: run(plan, request.question, account, from_faq=faq is not None)),
                timeout=13,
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
            record_query_event(
                trace_id='',
                username=account['username'],
                question=request.question,
                intent_type='clarification',
                sql_valid=True,
                elapsed_ms=(time.perf_counter() - started) * 1000,
                error_message=str(error),
            )
            yield event('failure', {'kind': 'clarification', 'message': str(error), 'retry': False})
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
            yield event('failure', {'kind': kind, 'message': msg, 'retry': error.status_code >= 500})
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
    return safely(lambda: run(plan, account=account))


@app.get('/api/demo/trend/{metric}')
def demo_trend(metric: str, _=Depends(current_account)):
    if metric not in FAQ_QUESTIONS:
        raise HTTPException(404, '该指标没有模拟趋势。')
    return monthly_demo(metric, business_today())
