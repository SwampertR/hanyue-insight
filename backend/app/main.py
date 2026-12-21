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
    llm_multi_plan,
    llm_plan,
    month_shift,
    rules,
    split_subquestions,
    suggest_rewrites,
    validate_plan,
)
from .compiler import compile_query
from .database import execute
from .auth import current_account, router as auth_router
from .governance import record_query_event, router as gov_router, start_scheduler, stop_scheduler
from .governance_ext import init_governance_ext, router as gov_ext_router
from .knowledge_bridge import init_knowledge_store, router as kb_router
from .anomaly_baseline import compute_anomaly_hint
from .anomaly_router import router as anomaly_router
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
app.include_router(anomaly_router)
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
    t_val = time.perf_counter()
    plan = validate_plan(Plan(metric=metric_code, parser='explain'), today, branches=branches)
    compiled = compile_query(plan, settings.DATA_BACKEND, as_of=today)
    validate_ms = round((time.perf_counter() - t_val) * 1000, 1)
    sql_items = compiled if isinstance(compiled, list) else [compiled]
    tables = _extract_tables_from_sql(' '.join(s for s, _ in sql_items))

    rows: list[dict] = []
    estimated = False
    capped_contracts = 0
    can_exec = account is None or account.get('role') == 'admin' or metric_code in FAQ_QUESTIONS
    t_exe = time.perf_counter()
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
    execute_ms = round((time.perf_counter() - t_exe) * 1000, 1)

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
        'parsing_ms': 0.0,
        'total_ms': elapsed,
        'stage_timings': {'validate_ms': validate_ms, 'execute_ms': execute_ms},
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
    validated_t = time.perf_counter()
    validate_ms = round((validated_t - started) * 1000, 1)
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
    exec_ms = round((time.perf_counter() - validated_t) * 1000, 1)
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
        'stage_timings': {'validate_ms': validate_ms, 'execute_ms': exec_ms},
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
    t0 = time.perf_counter()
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
    val_ms = round((time.perf_counter() - t0) * 1000, 1)
    res = monthly_demo(metric, today, month)
    res['stage_timings'] = {'validate_ms': val_ms, 'execute_ms': float(res.get('elapsed_ms') or 0.0)}
    return res


PIPELINE_DEFS: tuple[tuple[str, str], ...] = (
    ('receive', '接收与预处理'),
    ('decompose', '多意图拆解'),
    ('parse', '语义意图解析'),
    ('validate', '口径与权限校验'),
    ('execute', 'SQL 编译执行'),
    ('merge', '结果融合与洞察'),
)


class PipelineTracker:
    """Tracks per-node execution state, duration (ms/s), and details for SSE & audit logs."""

    def __init__(self, started: float):
        self.started = started
        self.steps: list[dict] = [
            {'id': sid, 'label': lbl, 'status': 'pending', 'duration_ms': None, 'duration_s': None, 'detail': ''}
            for sid, lbl in PIPELINE_DEFS
        ]
        self._index = {sid: i for i, (sid, _) in enumerate(PIPELINE_DEFS)}
        self._acc_ms: dict[str, float] = {sid: 0.0 for sid, _ in PIPELINE_DEFS}
        self._active_id: str | None = None

    def _set_dur(self, step_id: str, ms: float) -> None:
        r_ms = round(max(0.0, ms), 1)
        step = self.steps[self._index[step_id]]
        step['duration_ms'] = r_ms
        step['duration_s'] = round(r_ms / 1000.0, 3)

    def start(self, step_id: str, detail: str = '') -> None:
        if self._active_id and self._active_id != step_id:
            prev = self.steps[self._index[self._active_id]]
            if prev['status'] == 'running':
                prev['status'] = 'done'
        step = self.steps[self._index[step_id]]
        step['status'] = 'running'
        if detail:
            step['detail'] = detail
        self._active_id = step_id

    def done(self, step_id: str, duration_ms: float, detail: str = '') -> None:
        step = self.steps[self._index[step_id]]
        step['status'] = 'done'
        self._set_dur(step_id, duration_ms)
        if detail:
            step['detail'] = detail
        if self._active_id == step_id:
            self._active_id = None

    def add_ms(self, step_id: str, delta_ms: float) -> None:
        self._acc_ms[step_id] += max(0.0, float(delta_ms))
        self._set_dur(step_id, self._acc_ms[step_id])

    def finish_acc(self, step_id: str, detail: str = '', status: str = 'done') -> None:
        step = self.steps[self._index[step_id]]
        step['status'] = status
        self._set_dur(step_id, self._acc_ms[step_id])
        if detail:
            step['detail'] = detail
        if self._active_id == step_id:
            self._active_id = None

    def skip(self, step_id: str, detail: str = '') -> None:
        step = self.steps[self._index[step_id]]
        if step['status'] in ('pending', 'running'):
            step['status'] = 'skipped'
            if detail:
                step['detail'] = detail
            if self._active_id == step_id:
                self._active_id = None

    def fail(self, step_id: str, detail: str = '', duration_ms: float | None = None) -> None:
        idx = self._index[step_id]
        step = self.steps[idx]
        step['status'] = 'error'
        if duration_ms is not None:
            self._set_dur(step_id, duration_ms)
        elif self._acc_ms[step_id] > 0:
            self._set_dur(step_id, self._acc_ms[step_id])
        if detail:
            step['detail'] = detail[:160]
        for later in self.steps[idx + 1:]:
            if later['status'] in ('pending', 'running'):
                later['status'] = 'skipped'
        self._active_id = None

    def fail_active(self, detail: str = '', fallback_step: str = 'parse') -> None:
        target = self._active_id or next(
            (s['id'] for s in self.steps if s['status'] in ('running', 'pending')),
            fallback_step,
        )
        self.fail(target, detail)

    def snapshot(self) -> list[dict]:
        return [dict(s) for s in self.steps]

    def total_ms(self) -> float:
        return round((time.perf_counter() - self.started) * 1000, 1)

    def sse_payload(self, stage: str, message: str, active_step: str | None = None) -> dict:
        return {
            'stage': stage,
            'message': message,
            'active_step': active_step if active_step is not None else self._active_id,
            'elapsed_ms': self.total_ms(),
            'steps': self.snapshot(),
        }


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


_CIRCLED_NUMS = ('①', '②', '③', '④', '⑤', '⑥')


def _fmt_sub_value(val, unit: str) -> str:
    if val is None:
        return '暂无数据'
    try:
        num_v = float(val)
    except (TypeError, ValueError):
        return f'{val} {unit}'.strip()
    if unit == '%':
        return f'{num_v:.2f}%'
    if unit == '元':
        if abs(num_v) >= 1e8:
            return f'{num_v / 1e8:,.2f} 亿元'
        if abs(num_v) >= 1e4:
            return f'{num_v / 1e4:,.2f} 万元'
        return f'{num_v:,.2f} 元'
    if float(num_v).is_integer():
        return f'{int(num_v):,} {unit}'.strip()
    return f'{num_v:,.2f} {unit}'.strip()


def _summarize_sub_item(sub_q: str, res: dict, idx: int) -> dict:
    m = res['metric']
    p = res.get('plan') or {}
    parser = p.get('parser') or 'rules'
    ds = res.get('data_source') or 'mysql'
    rows = res.get('rows') or []
    q_scope = res.get('query_scope') or '全行汇总'

    if parser == 'explain':
        short_label = f'{m["name"]} · 口径'
        scope_detail = '认证语义层 · 口径与血缘'
    elif ds == 'simulation':
        sim_period = p.get('start') or '月度'
        sim_tag = rows[0].get('scenario', '模拟快照') if rows else '模拟快照'
        short_label = f'{sim_period}（{sim_tag}）'
        scope_detail = f'{sim_period} · {sim_tag}'
    elif p.get('dimension'):
        dim_cn = DIMENSIONS.get(p['dimension'], p['dimension'])
        short_label = f'{q_scope} · 按{dim_cn}' if q_scope != '全行汇总' else f'按{dim_cn}'
        scope_detail = f'生产库 · {short_label}'
    elif p.get('start') and p.get('end'):
        rng = str(p['start']) if p['start'] == p['end'] else f"{p['start']}~{p['end']}"
        short_label = f'{q_scope} · {rng}' if q_scope != '全行汇总' else rng
        scope_detail = f'生产库 · {short_label}'
    elif res.get('as_of'):
        short_label = f'{q_scope} · 当前' if q_scope != '全行汇总' else '全行当前'
        scope_detail = f'生产库 · 截至 {res["as_of"]}' + (f'（{q_scope}）' if q_scope != '全行汇总' else '（全行）')
    else:
        short_label = q_scope
        scope_detail = f'生产库 · {q_scope}'

    is_scalar = False
    raw_val = None
    hint = scope_detail
    if len(rows) == 1 and ('label' not in rows[0] or ds == 'simulation'):
        is_scalar = True
        raw_val = rows[0].get('value')
    elif len(rows) >= 1:
        if res.get('chart') == 'line':
            last_row = rows[-1]
            raw_val = last_row.get('value')
            hint = f"最新期 {last_row.get('label', '')}（共 {len(rows)} 期）"
        else:
            valid_rows = [r for r in rows if r.get('value') is not None]
            if valid_rows:
                top_row = max(valid_rows, key=lambda r: float(r['value']))
                raw_val = top_row.get('value')
                hint = f"最高：{top_row.get('label', '')}（共 {len(rows)} 组）"

    return {
        'index': idx + 1,
        'question': sub_q,
        'metric': m,
        'parser': parser,
        'data_source': ds,
        'short_label': short_label,
        'scope_detail': scope_detail,
        'is_scalar': is_scalar,
        'value': raw_val,
        'formatted_value': _fmt_sub_value(raw_val, m.get('unit', '')),
        'hint': hint,
        'summary': res.get('summary') or '',
    }


def _merge_multi_results(
    full_question: str,
    executed: list[tuple[str, dict]],
    skipped_notes: list[str],
    started: float,
    branches: dict | None,
) -> dict:
    total_ms = round((time.perf_counter() - started) * 1000, 1)
    if len(executed) == 1 and not skipped_notes:
        only = executed[0][1]
        only.setdefault('total_ms', total_ms)
        return only

    sub_infos = [_summarize_sub_item(sq, res, idx) for idx, (sq, res) in enumerate(executed)]
    # Ensure short_label uniqueness when two sub-queries share identical scope labels
    seen_labels: dict[str, int] = {}
    for info in sub_infos:
        lbl = info['short_label']
        if lbl in seen_labels:
            seen_labels[lbl] += 1
            info['short_label'] = f"{info['metric']['name']} · {lbl}"
        else:
            seen_labels[lbl] = 1

    distinct_codes = list(dict.fromkeys(r['metric']['code'] for _, r in executed))
    same_metric = len(distinct_codes) == 1
    all_scalar = all(info['is_scalar'] and info['value'] is not None for info in sub_infos)

    first_res = executed[0][1]
    last_code = executed[-1][1]['metric']['code']
    primary_metric = (
        dict(first_res['metric'])
        if same_metric
        else {'code': last_code, 'name': f'多意图联合分析（{len(executed)} 项子查询）', 'unit': ''}
    )

    merged_sql: list[dict] = []
    warnings: list[str] = []
    insights: list[str] = []
    estimated = False
    parsers_used: list[str] = []

    for idx, ((sq, res), info) in enumerate(zip(executed, sub_infos)):
        tag = _CIRCLED_NUMS[idx] if idx < len(_CIRCLED_NUMS) else f'({idx + 1})'
        p_name = (res.get('plan') or {}).get('parser') or 'rules'
        if p_name not in parsers_used:
            parsers_used.append(p_name)
        if res.get('estimated'):
            estimated = True
        for s_idx, s_item in enumerate(res.get('sql') or []):
            prefix = f'-- [{tag} 子意图：{sq}]\n' if s_idx == 0 else f'-- [{tag} 子意图续]\n'
            merged_sql.append({'statement': prefix + s_item['statement'].lstrip(), 'parameters': s_item.get('parameters', [])})

        if p_name == 'explain' and res.get('insights'):
            insights.append(f'**{tag} {sq}**：' + ' '.join(str(x) for x in res['insights'][:2]))
        elif info['is_scalar']:
            insights.append(f"**{tag} {sq}** → **{info['metric']['name']}**（{info['scope_detail']}）：**{info['formatted_value']}**")
        else:
            insights.append(f"**{tag} {sq}** → {res.get('summary', '')}（{info['hint']}）")

        for w in res.get('warnings') or []:
            if w not in warnings:
                warnings.append(w)

    for note in skipped_notes:
        warnings.append(note)
        insights.append(f'**部分子问题澄清提示**：{note}')

    # Choose optimal chart & table representation
    multi_row_candidates = [(sq, res) for (sq, res), info in zip(executed, sub_infos) if not info['is_scalar'] and len(res.get('rows') or []) > 1]
    if same_metric and all_scalar and len(sub_infos) >= 2:
        chart = 'bar'
        rows = [
            {
                'label': info['short_label'],
                'sub_question': info['question'],
                'scope': info['scope_detail'],
                'value': info['value'],
            }
            for info in sub_infos
        ]
    elif len(multi_row_candidates) == 1:
        _, m_res = multi_row_candidates[0]
        chart = m_res.get('chart', 'bar')
        rows = m_res.get('rows', [])
    else:
        chart = 'number'
        rows = [
            {
                'label': info['short_label'] if same_metric else f"{info['metric']['name']}（{info['short_label']}）",
                'sub_question': info['question'],
                'metric_name': info['metric']['name'],
                'scope': info['scope_detail'],
                'display_value': info['formatted_value'],
                'value': info['value'],
            }
            for info in sub_infos
        ]

    has_sim = any(r.get('data_source') == 'simulation' for _, r in executed)
    has_live = any(r.get('data_source') != 'simulation' for _, r in executed)
    data_source = 'hybrid' if (has_sim and has_live) else ('simulation' if has_sim else settings.DATA_BACKEND)
    merged_parser = 'llm' if 'llm' in parsers_used else ('explain' if parsers_used == ['explain'] else 'rules')

    summary_parts = [f"{info['short_label']} {info['formatted_value']}" for info in sub_infos]
    summary = f"已完成 {len(executed)} 个子意图联合查询：" + '；'.join(summary_parts)

    return {
        'trace_id': str(uuid.uuid4()),
        'question': full_question,
        'multi_intent': True,
        'sub_results': sub_infos,
        'plan': {
            'mode': 'multi',
            'parser': merged_parser,
            'start': None,
            'end': None,
            'currency': 'CNY',
            'sub_count': len(executed),
        },
        'metric': primary_metric,
        'summary': summary,
        'rows': rows,
        'sql': merged_sql,
        'definition': first_res.get('definition') if same_metric else '多意图并行拆解后分别按认证语义层口径独立编译执行，各子查询 SQL 与血缘均已在上方完整列出。',
        'formula': first_res.get('formula') if same_metric else None,
        'query_scope': f'联合查询（{len(executed)} 项）',
        'as_of': first_res.get('as_of') if same_metric else business_today().isoformat(),
        'estimated': estimated,
        'data_coverage': None,
        'warnings': warnings,
        'insights': insights,
        'suggestions': suggest_rewrites(full_question, last_code, branches),
        'truncated': False,
        'elapsed_ms': total_ms,
        'parsing_ms': round(sum(float(r.get('parsing_ms') or 0) for _, r in executed), 1),
        'total_ms': total_ms,
        'data_source': data_source,
        'chart': chart,
    }


def _execute_subquestion_sync(
    sub_q: str,
    today: date,
    account: dict,
    branches: dict | None,
    *,
    context_metric: str | None = None,
) -> list[tuple[str, dict, str]]:
    """Execute one decomposed sub-question; may return >1 result if LLM decomposes an unsplit multi-intent sentence."""
    sub_start = time.perf_counter()
    explain_code = detect_explanation_intent(sub_q, context_metric)
    if explain_code:
        res = build_explanation_result(explain_code, sub_q, today, account, branches)
        return [(sub_q, res, 'faq')]

    monthly = monthly_ratio_faq(sub_q, today)
    if monthly:
        res = monthly_ratio_result(monthly, today, branches=branches)
        res.setdefault('total_ms', round((time.perf_counter() - sub_start) * 1000, 1))
        return [(sub_q, res, 'faq')]

    faq = faq_plan(sub_q)
    if faq is not None:
        parsed_t = time.perf_counter()
        res = run(faq, sub_q, account, from_faq=True, branches=branches)
        res['parsing_ms'] = round((parsed_t - sub_start) * 1000, 1)
        res['total_ms'] = round((time.perf_counter() - sub_start) * 1000, 1)
        return [(sub_q, res, 'faq')]

    if account.get('role') != 'admin':
        raise HTTPException(
            403,
            detail={
                'type': 'trial_restricted',
                'message': '为管控金融大模型 Token 算力成本，非管理员账号仅支持点击热门 FAQ 规则直查结果，不支持自由调用大模型解析。请点击页面热门 FAQ 快速查看结果，或切换管理员账号 yuehan 解锁自由问数。',
            },
        )

    try:
        plan = rules(sub_q, today, context_metric=context_metric, branches=branches)
        plan_pairs = [(sub_q, plan)]
        intent_kind = 'faq'
    except Clarification as rule_err:
        if rule_err.hard:
            raise
        try:
            plan_pairs = llm_multi_plan(sub_q, today, context_metric=context_metric, branches=branches)
            intent_kind = 'llm_sql'
        except ModelUnavailable:
            raise rule_err from None

    parsed_t = time.perf_counter()
    out: list[tuple[str, dict, str]] = []
    for item_q, item_plan in plan_pairs:
        res = run(item_plan, item_q, account, from_faq=False, branches=branches)
        res['parsing_ms'] = round((parsed_t - sub_start) * 1000, 1)
        res['total_ms'] = round((time.perf_counter() - sub_start) * 1000, 1)
        out.append((item_q, res, intent_kind))
    return out


_CHANNEL_LABELS: dict[str, str] = {
    'explain': '口径血缘',
    'monthly': '月度快照',
    'faq': 'FAQ 直达',
    'rules': '规则编译',
    'llm': '大模型解析',
}


def _summarize_channels(channels: list[str]) -> str:
    seen = list(dict.fromkeys(_CHANNEL_LABELS.get(c, c) for c in channels if c))
    return ' + '.join(seen) if seen else '规则编译'


@app.post('/api/ask')
def ask(request: Question, account=Depends(current_account)):
    total_start = time.perf_counter()
    tracker = PipelineTracker(total_start)
    t_recv = time.perf_counter()
    branches = get_branch_catalog()
    tracker.done('receive', (time.perf_counter() - t_recv) * 1000, f'已接收 · 加载 {len((branches or {}).get("branches") or [])} 个一级分行')

    def action():
        today = business_today()
        t_dec = time.perf_counter()
        sub_specs = split_subquestions(request.question, context_metric=request.context_metric, branches=branches)
        skipped_notes: list[str] = []
        if len(sub_specs) > 4:
            skipped_notes.append(f'单次复合提问最多同时执行前 4 个子意图（共检测到 {len(sub_specs)} 个），其余问题请继续追问。')
            sub_specs = sub_specs[:4]
        tracker.done('decompose', (time.perf_counter() - t_dec) * 1000, '单意图直通' if len(sub_specs) <= 1 else f'拆解为 {len(sub_specs)} 个子意图')

        executed: list[tuple[str, dict]] = []
        last_err: Clarification | None = None
        carry_metric = request.context_metric
        intent_kinds: list[str] = []
        channels: list[str] = []
        total_sql_cnt = 0
        total_rows_cnt = 0

        for sub_q, inherited_metric in sub_specs:
            eff_ctx = inherited_metric or carry_metric
            sub_t0 = time.perf_counter()
            try:
                items = _execute_subquestion_sync(sub_q, today, account, branches, context_metric=eff_ctx)
                for rq, rdict, ikind in items:
                    executed.append((rq, rdict))
                    intent_kinds.append(ikind)
                    p_mode = (rdict.get('plan') or {}).get('parser') or 'rules'
                    channels.append('monthly' if rdict.get('data_source') == 'simulation' else p_mode)
                    st = rdict.get('stage_timings') or {}
                    val_ms = float(st.get('validate_ms') or 0.0)
                    exe_ms = float(st.get('execute_ms') or rdict.get('elapsed_ms') or 0.0)
                    parse_ms = float(rdict['parsing_ms']) if rdict.get('parsing_ms') is not None else max(0.0, (time.perf_counter() - sub_t0) * 1000 - val_ms - exe_ms)
                    tracker.add_ms('parse', parse_ms)
                    tracker.add_ms('validate', val_ms)
                    tracker.add_ms('execute', exe_ms)
                    total_sql_cnt += len(rdict.get('sql') or [])
                    total_rows_cnt += len(rdict.get('rows') or [])
                    carry_metric = rdict['metric']['code']
            except Clarification as sub_err:
                tracker.add_ms('parse', (time.perf_counter() - sub_t0) * 1000)
                if len(sub_specs) == 1:
                    tracker.fail('parse', str(sub_err))
                    raise
                last_err = sub_err
                skipped_notes.append(f'子问题「{sub_q}」未能直接出数：{sub_err}')

        if not executed:
            if last_err is not None:
                tracker.fail('parse', str(last_err))
                raise last_err
            tracker.fail('parse', '未识别到可执行的金融指标查询')
            raise Clarification('未识别到可执行的金融指标查询，请补充指标名称。', suggestions=suggest_rewrites(request.question, request.context_metric, branches))

        tracker.finish_acc('parse', _summarize_channels(channels))
        tracker.finish_acc('validate', '白名单口径与 RBAC 通过')
        tracker.finish_acc('execute', f'{total_sql_cnt} 条只读 SQL · {total_rows_cnt} 行')

        t_merge = time.perf_counter()
        final_res = _merge_multi_results(request.question, executed, skipped_notes, total_start, branches)
        hint = compute_anomaly_hint(final_res, branches=branches)
        if hint is not None:
            final_res['anomaly_hint'] = hint
        tracker.done('merge', (time.perf_counter() - t_merge) * 1000, '多子结果融合完成' if len(executed) > 1 else '摘要与基线异动检测就绪')
        final_res['pipeline_steps'] = tracker.snapshot()
        final_res['total_ms'] = tracker.total_ms()
        record_query_event(
            trace_id=final_res.get('trace_id', ''),
            username=account['username'],
            question=request.question,
            intent_type='llm_sql' if 'llm_sql' in intent_kinds else 'faq',
            metric_code=final_res['metric']['code'],
            sql_text=(final_res.get('sql') or [{}])[0].get('statement', ''),
            sql_valid=True,
            elapsed_ms=final_res['total_ms'],
            pipeline_steps=final_res['pipeline_steps'],
        )
        return final_res

    try:
        return safely(action, question=request.question, context_metric=request.context_metric, branches=branches)
    except HTTPException as exc:
        detail = exc.detail
        elapsed = tracker.total_ms()
        msg = str(detail.get('message') if isinstance(detail, dict) else detail)
        if not any(s['status'] == 'error' for s in tracker.steps):
            tracker.fail_active(msg)
        steps_snap = tracker.snapshot()
        if isinstance(detail, dict):
            detail['pipeline_steps'] = steps_snap
            if detail.get('type') == 'clarification':
                record_query_event(
                    trace_id='',
                    username=account['username'],
                    question=request.question,
                    intent_type='clarification',
                    sql_valid=True,
                    elapsed_ms=elapsed,
                    error_message=msg,
                    pipeline_steps=steps_snap,
                )
            elif exc.status_code != 403:
                record_query_event(
                    trace_id='',
                    username=account['username'],
                    question=request.question,
                    intent_type='error',
                    sql_valid=False,
                    elapsed_ms=elapsed,
                    error_message=msg,
                    pipeline_steps=steps_snap,
                )
        elif exc.status_code != 403:
            record_query_event(
                trace_id='',
                username=account['username'],
                question=request.question,
                intent_type='error',
                sql_valid=False,
                elapsed_ms=elapsed,
                error_message=msg,
                pipeline_steps=steps_snap,
            )
        raise


def event(name, data):
    return 'event: ' + name + '\ndata: ' + json.dumps(data, ensure_ascii=False) + '\n\n'


@app.post('/api/ask/stream')
def stream_ask(request: Question, account=Depends(current_account)):
    async def events():
        started = time.perf_counter()
        tracker = PipelineTracker(started)
        tracker.start('receive', '正在加载语义上下文与机构目录')
        yield event('progress', tracker.sse_payload('received', '已收到问题，正在预处理', 'receive'))
        branches = await run_in_threadpool(get_branch_catalog)
        branch_cnt = len((branches or {}).get('branches') or [])
        tracker.done('receive', (time.perf_counter() - started) * 1000, f'机构目录就绪（{branch_cnt} 个分行）')
        try:
            today = business_today()
            tracker.start('decompose', '正在检测复合多意图与省略槽位')
            yield event('progress', tracker.sse_payload('received', '正在进行多意图拆解与槽位继承', 'decompose'))
            t_dec = time.perf_counter()
            sub_specs = split_subquestions(request.question, context_metric=request.context_metric, branches=branches)
            skipped_notes: list[str] = []
            if len(sub_specs) > 4:
                skipped_notes.append(f'单次复合提问最多同时执行前 4 个子意图（共检测到 {len(sub_specs)} 个），其余问题请继续追问。')
                sub_specs = sub_specs[:4]

            is_multi = len(sub_specs) > 1
            tracker.done(
                'decompose',
                (time.perf_counter() - t_dec) * 1000,
                f'拆解为 {len(sub_specs)} 个子意图' if is_multi else '单意图直通',
            )
            yield event(
                'progress',
                tracker.sse_payload(
                    'faq',
                    f'已识别复合多意图（共 {len(sub_specs)} 个子问题），正在逐项独立路由执行' if is_multi else '单意图解析完成，正在匹配语义路由',
                    'parse',
                ),
            )

            executed: list[tuple[str, dict]] = []
            last_err: Clarification | None = None
            carry_metric = request.context_metric
            intent_kinds: list[str] = []
            channels: list[str] = []
            total_sql_cnt = 0
            total_rows_cnt = 0

            for idx, (sub_q, inherited_metric) in enumerate(sub_specs):
                eff_ctx = inherited_metric or carry_metric
                tag_prefix = f'[{idx + 1}/{len(sub_specs)}] ' if is_multi else ''
                t_parse = time.perf_counter()
                parse_recorded = False
                try:
                    tracker.start('parse', f'{tag_prefix}正在识别语义意图')
                    explain_code = detect_explanation_intent(sub_q, eff_ctx)
                    if explain_code:
                        sub_parse_ms = (time.perf_counter() - t_parse) * 1000
                        tracker.add_ms('parse', sub_parse_ms)
                        parse_recorded = True
                        channels.append('explain')
                        tracker.finish_acc('parse', _summarize_channels(channels))
                        tracker.start('execute', f'{tag_prefix}读取认证语义层与血缘')
                        yield event('progress', tracker.sse_payload('faq', f'{tag_prefix}已识别口径解释意图，正在读取认证语义层与血缘', 'execute'))
                        res = await run_in_threadpool(build_explanation_result, explain_code, sub_q, today, account, branches)
                        st = res.get('stage_timings') or {}
                        val_ms = float(st['validate_ms']) if st.get('validate_ms') is not None else 0.0
                        exe_ms = float(st['execute_ms']) if st.get('execute_ms') is not None else float(res.get('elapsed_ms') or 0.0)
                        tracker.add_ms('validate', val_ms)
                        tracker.add_ms('execute', exe_ms)
                        res['parsing_ms'] = round(sub_parse_ms, 1)
                        total_sql_cnt += len(res.get('sql') or [])
                        total_rows_cnt += len(res.get('rows') or [])
                        executed.append((sub_q, res))
                        intent_kinds.append('faq')
                        carry_metric = explain_code
                        continue

                    monthly = monthly_ratio_faq(sub_q, today)
                    if monthly:
                        sub_parse_ms = (time.perf_counter() - t_parse) * 1000
                        tracker.add_ms('parse', sub_parse_ms)
                        parse_recorded = True
                        channels.append('monthly')
                        tracker.finish_acc('parse', _summarize_channels(channels))
                        tracker.start('validate', f'{tag_prefix}校验月度快照区间')
                        yield event('progress', tracker.sse_payload('query', f'{tag_prefix}正在校验并查询对应月份的模拟快照', 'validate'))
                        res = await run_in_threadpool(monthly_ratio_result, monthly, today, branches)
                        st = res.get('stage_timings') or {}
                        val_ms = float(st['validate_ms']) if st.get('validate_ms') is not None else 0.0
                        exe_ms = float(st['execute_ms']) if st.get('execute_ms') is not None else float(res.get('elapsed_ms') or 0.0)
                        tracker.add_ms('validate', val_ms)
                        tracker.add_ms('execute', exe_ms)
                        res['parsing_ms'] = round(sub_parse_ms, 1)
                        res.setdefault('total_ms', round((time.perf_counter() - t_parse) * 1000, 1))
                        total_sql_cnt += len(res.get('sql') or [])
                        total_rows_cnt += len(res.get('rows') or [])
                        executed.append((sub_q, res))
                        intent_kinds.append('faq')
                        carry_metric = res['metric']['code']
                        continue

                    faq = faq_plan(sub_q)
                    if faq is not None:
                        sub_parse_ms = (time.perf_counter() - t_parse) * 1000
                        tracker.add_ms('parse', sub_parse_ms)
                        parse_recorded = True
                        channels.append('faq')
                        tracker.finish_acc('parse', _summarize_channels(channels))
                        tracker.start('validate', f'{tag_prefix}校验口径与机构权限')
                        yield event('progress', tracker.sse_payload('faq', f'{tag_prefix}命中高频语义指标（0 Token 规则直达）', 'validate'))
                        res = await asyncio.wait_for(
                            run_in_threadpool(
                                safely,
                                lambda f=faq, sq=sub_q: run(f, sq, account, from_faq=True, branches=branches),
                                question=sub_q,
                                context_metric=eff_ctx,
                                branches=branches,
                            ),
                            timeout=15,
                        )
                        st = res.get('stage_timings') or {}
                        val_ms = float(st['validate_ms']) if st.get('validate_ms') is not None else 0.0
                        exe_ms = float(st['execute_ms']) if st.get('execute_ms') is not None else float(res.get('elapsed_ms') or 0.0)
                        tracker.add_ms('validate', val_ms)
                        tracker.add_ms('execute', exe_ms)
                        res['parsing_ms'] = round(sub_parse_ms, 1)
                        res['total_ms'] = round((time.perf_counter() - t_parse) * 1000, 1)
                        total_sql_cnt += len(res.get('sql') or [])
                        total_rows_cnt += len(res.get('rows') or [])
                        executed.append((sub_q, res))
                        intent_kinds.append('faq')
                        carry_metric = res['metric']['code']
                        continue

                    if account.get('role') != 'admin':
                        err_msg = '为管控金融大模型 Token 算力成本，非管理员账号仅支持点击热门 FAQ 规则直查结果，不支持自由调用大模型解析。请点击首页热门 FAQ 秒看结果，或切换管理员账号 yuehan 解锁自由大模型问数。'
                        tracker.fail('parse', '只读账号仅支持热门 FAQ 直达', (time.perf_counter() - t_parse) * 1000)
                        yield event(
                            'failure',
                            {
                                'kind': 'trial_restricted',
                                'message': err_msg,
                                'retry': False,
                                'total_ms': tracker.total_ms(),
                                'pipeline_steps': tracker.snapshot(),
                            },
                        )
                        return

                    try:
                        plan = rules(sub_q, today, context_metric=eff_ctx, branches=branches)
                        plan_pairs = [(sub_q, plan)]
                        ikind = 'faq'
                        channels.append('rules')
                        sub_parse_ms = (time.perf_counter() - t_parse) * 1000
                        tracker.add_ms('parse', sub_parse_ms)
                        parse_recorded = True
                        tracker.finish_acc('parse', _summarize_channels(channels))
                        yield event('progress', tracker.sse_payload('faq', f'{tag_prefix}命中金融语义规则编译器（极速直达）', 'validate'))
                    except Clarification as rule_err:
                        if rule_err.hard:
                            sub_parse_ms = (time.perf_counter() - t_parse) * 1000
                            tracker.add_ms('parse', sub_parse_ms)
                            parse_recorded = True
                            raise rule_err
                        yield event('progress', tracker.sse_payload('model', f'{tag_prefix}正在调用大模型解析金融语义意图', 'parse'))
                        try:
                            plan_pairs = await asyncio.wait_for(
                                run_in_threadpool(
                                    llm_multi_plan,
                                    sub_q,
                                    today,
                                    context_metric=eff_ctx,
                                    branches=branches,
                                ),
                                timeout=26,
                            )
                            ikind = 'llm_sql'
                            channels.append('llm')
                            sub_parse_ms = (time.perf_counter() - t_parse) * 1000
                            tracker.add_ms('parse', sub_parse_ms)
                            parse_recorded = True
                            tracker.finish_acc('parse', _summarize_channels(channels))
                        except (ModelUnavailable, TimeoutError):
                            sub_parse_ms = (time.perf_counter() - t_parse) * 1000
                            tracker.add_ms('parse', sub_parse_ms)
                            parse_recorded = True
                            raise rule_err from None

                    tracker.start('validate', f'{tag_prefix}校验指标口径与 RBAC 权限')
                    tracker.start('execute', f'{tag_prefix}正在执行受控只读 SQL')
                    yield event('progress', tracker.sse_payload('query', f'{tag_prefix}正在执行受控只读 SQL', 'execute'))
                    for item_q, item_plan in plan_pairs:
                        res = await asyncio.wait_for(
                            run_in_threadpool(
                                safely,
                                lambda p=item_plan, iq=item_q: run(p, iq, account, from_faq=False, branches=branches),
                                question=item_q,
                                context_metric=eff_ctx,
                                branches=branches,
                            ),
                            timeout=15,
                        )
                        st = res.get('stage_timings') or {}
                        val_ms = float(st['validate_ms']) if st.get('validate_ms') is not None else 0.0
                        exe_ms = float(st['execute_ms']) if st.get('execute_ms') is not None else float(res.get('elapsed_ms') or 0.0)
                        tracker.add_ms('validate', val_ms)
                        tracker.add_ms('execute', exe_ms)
                        res['parsing_ms'] = round(sub_parse_ms, 1)
                        res['total_ms'] = round((time.perf_counter() - t_parse) * 1000, 1)
                        total_sql_cnt += len(res.get('sql') or [])
                        total_rows_cnt += len(res.get('rows') or [])
                        executed.append((item_q, res))
                        intent_kinds.append(ikind)
                        carry_metric = res['metric']['code']
                except Clarification as sub_err:
                    if not parse_recorded:
                        tracker.add_ms('parse', (time.perf_counter() - t_parse) * 1000)
                    if not is_multi:
                        fail_step = 'validate' if tracker._active_id in ('validate', 'execute') else 'parse'
                        tracker.fail(fail_step, str(sub_err))
                        raise
                    last_err = sub_err
                    skipped_notes.append(f'子问题「{sub_q}」未能直接出数：{sub_err}')
                except HTTPException as http_exc:
                    if not is_multi or http_exc.status_code == 403 or not isinstance(http_exc.detail, dict) or http_exc.detail.get('type') != 'clarification':
                        msg_err = str(http_exc.detail.get('message') if isinstance(http_exc.detail, dict) else http_exc.detail)
                        tracker.fail('validate', msg_err)
                        raise
                    msg = str(http_exc.detail.get('message') or '')
                    last_err = Clarification(msg, suggestions=http_exc.detail.get('suggestions') or [])
                    skipped_notes.append(f'子问题「{sub_q}」未能直接出数：{msg}')

            if not executed:
                if last_err is not None:
                    tracker.fail('parse', str(last_err))
                    raise last_err
                tracker.fail('parse', '未识别到可执行的金融指标查询')
                raise Clarification('未识别到可执行的金融指标查询，请补充指标名称。', suggestions=suggest_rewrites(request.question, request.context_metric, branches))

            tracker.finish_acc('parse', _summarize_channels(channels))
            tracker.finish_acc('validate', '口径白名单与 RBAC 通过')
            tracker.finish_acc('execute', f'{total_sql_cnt} 条只读 SQL · {total_rows_cnt} 行')
            tracker.start('merge', '正在融合结果、生成洞察与写入审计日志')
            yield event('progress', tracker.sse_payload('merge', '正在合成指标摘要与交互图表', 'merge'))

            t_merge = time.perf_counter()
            final_result = _merge_multi_results(request.question, executed, skipped_notes, started, branches)
            hint = await run_in_threadpool(compute_anomaly_hint, final_result, branches=branches)
            if hint is not None:
                final_result['anomaly_hint'] = hint
            tracker.done('merge', (time.perf_counter() - t_merge) * 1000, f'已融合 {len(executed)} 项子结果' if len(executed) > 1 else '摘要与基线异动检测就绪')
            final_result['pipeline_steps'] = tracker.snapshot()
            final_result['total_ms'] = tracker.total_ms()
            record_query_event(
                trace_id=final_result['trace_id'],
                username=account['username'],
                question=request.question,
                intent_type='llm_sql' if 'llm_sql' in intent_kinds else 'faq',
                metric_code=final_result['metric']['code'],
                sql_text=(final_result.get('sql') or [{}])[0].get('statement', ''),
                sql_valid=True,
                elapsed_ms=final_result['total_ms'],
                pipeline_steps=final_result['pipeline_steps'],
            )
            yield event('final', final_result)
        except Clarification as error:
            if not any(s['status'] == 'error' for s in tracker.steps):
                tracker.fail_active(str(error))
            steps_snap = tracker.snapshot()
            tot_ms = tracker.total_ms()
            sugs = error.suggestions or suggest_rewrites(request.question, error.metric_code or request.context_metric, branches)
            record_query_event(
                trace_id='',
                username=account['username'],
                question=request.question,
                intent_type='clarification',
                sql_valid=True,
                elapsed_ms=tot_ms,
                error_message=str(error),
                pipeline_steps=steps_snap,
            )
            yield event('failure', {'kind': 'clarification', 'message': str(error), 'suggestions': sugs, 'retry': False, 'total_ms': tot_ms, 'pipeline_steps': steps_snap})
        except ModelUnavailable as error:
            if not any(s['status'] == 'error' for s in tracker.steps):
                tracker.fail('parse', str(error))
            steps_snap = tracker.snapshot()
            tot_ms = tracker.total_ms()
            record_query_event(
                trace_id='',
                username=account['username'],
                question=request.question,
                intent_type='error',
                sql_valid=False,
                elapsed_ms=tot_ms,
                error_message=str(error),
                pipeline_steps=steps_snap,
            )
            yield event('failure', {'kind': 'error', 'message': str(error), 'retry': True, 'total_ms': tot_ms, 'pipeline_steps': steps_snap})
        except HTTPException as error:
            detail = error.detail
            kind = detail.get('type') if isinstance(detail, dict) else 'error'
            msg = detail.get('message') if isinstance(detail, dict) else str(detail)
            sugs = detail.get('suggestions') if isinstance(detail, dict) else None
            if not any(s['status'] == 'error' for s in tracker.steps):
                tracker.fail_active(msg)
            steps_snap = tracker.snapshot()
            tot_ms = tracker.total_ms()
            if kind == 'clarification':
                record_query_event(
                    trace_id='',
                    username=account['username'],
                    question=request.question,
                    intent_type='clarification',
                    sql_valid=True,
                    elapsed_ms=tot_ms,
                    error_message=msg,
                    pipeline_steps=steps_snap,
                )
            elif error.status_code != 403:
                record_query_event(
                    trace_id='',
                    username=account['username'],
                    question=request.question,
                    intent_type='error',
                    sql_valid=False,
                    elapsed_ms=tot_ms,
                    error_message=msg,
                    pipeline_steps=steps_snap,
                )
            yield event('failure', {'kind': kind, 'message': msg, 'suggestions': sugs, 'retry': error.status_code >= 500, 'total_ms': tot_ms, 'pipeline_steps': steps_snap})
        except TimeoutError:
            if not any(s['status'] == 'error' for s in tracker.steps):
                tracker.fail_active('处理超时')
            steps_snap = tracker.snapshot()
            tot_ms = tracker.total_ms()
            record_query_event(
                trace_id='',
                username=account['username'],
                question=request.question,
                intent_type='error',
                sql_valid=False,
                elapsed_ms=tot_ms,
                error_message='处理超时',
                pipeline_steps=steps_snap,
            )
            yield event('failure', {'kind': 'error', 'message': '处理超时，请重试。', 'retry': True, 'total_ms': tot_ms, 'pipeline_steps': steps_snap})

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
