"""LangGraph 5-Role Heterogeneous-Model Multi-Agent Anomaly Attribution Engine.

Strict engineering guardrails:
1. NO raw SQL from LLMs — all data access flows through validated `Plan` + `compile_query` + read-only `execute`.
2. NO mental math by LLMs — all deltas, percentages, pp changes, and dimension contribution shares are computed
   deterministically in Python.
3. Heterogeneous per-role model routing via `.env` (`AGENT_<ROLE>_MODEL` / `_BASE_URL` / `_API_KEY`),
   gracefully falling back to main `LLM_*` and deterministic reasoning when unconfigured.
4. `CriticAgent` enforces hard Python numerical + `trace_id` verification with LangGraph conditional-edge
   revision loop (`critic -> reporter -> critic`).
"""
from __future__ import annotations

import json
import logging
import os
import re
import time
import uuid
from datetime import date, timedelta
from typing import Any, Callable, TypedDict

import httpx

try:
    from langgraph.graph import END, StateGraph
    LANGGRAPH_AVAILABLE = True
except Exception:  # pragma: no cover
    StateGraph = None
    END = "__end__"
    LANGGRAPH_AVAILABLE = False

from . import settings
from .anomaly_baseline import anomaly_db_name
from .catalog import DIMENSIONS, HISTORICAL_METRICS, METRICS
from .compiler import compile_query
from .database import execute, use_database
from .planner import Plan, business_today, rules, validate_plan

logger = logging.getLogger("finance_qa.anomaly_agents")

MAX_AGENT_QUERIES = 18

# ---------- 6 Curated Scenarios (incl. 2027 Q1-Q4 Preview) ----------

ANOMALY_PRESETS: list[dict[str, Any]] = [
    {
        "id": "s1_loan_plunge",
        "code": "剧本 01",
        "title": "信贷放款暴跌 · 风控规则收紧归因",
        "subtitle": "放款金额骤降约 42%，申请量平稳而审批通过率腰斩、规则命中与人工复核激增",
        "tag": "信贷风控",
        "is_2027": False,
        "metric": "LOAN_DISBURSE_AMOUNT",
        "start": "2026-11-21",
        "end": "2026-12-20",
        "baseline_start": "2026-10-22",
        "baseline_end": "2026-11-20",
        "currency": "CNY",
        "filters": {},
        "question": "为什么 2026-11-21 至 2026-12-20 放款金额较上期大幅下降？定位核心分行、产品与风控因果链",
    },
    {
        "id": "s2_txn_risk_spike",
        "code": "剧本 02",
        "title": "交易暴涨伴生失败与风控风险预警",
        "subtitle": "交易额激增 40%+，伴随失败交易与高危风控事件暴涨 4~5 倍，聚焦开放银行 API 异常",
        "tag": "交易风控",
        "is_2027": False,
        "metric": "TRANSACTION_AMOUNT",
        "start": "2026-07-15",
        "end": "2026-08-14",
        "baseline_start": "2026-06-15",
        "baseline_end": "2026-07-14",
        "currency": "CNY",
        "filters": {},
        "question": "分析 2026-07-15 至 2026-08-14 交易金额大幅冲高的来源及伴生的失败交易与风控风险",
    },
    {
        "id": "s3_overdue_collection",
        "code": "剧本 03",
        "title": "逾期攀升 + 催收回收率下滑归因",
        "subtitle": "广州/武汉分行 M2 逾期案件激增叠加催收产能过载，整体催收回收率显著回落",
        "tag": "贷后催收",
        "is_2027": False,
        "metric": "COLLECTION_RECOVERY_RATE",
        "start": "2026-11-01",
        "end": "2026-11-30",
        "baseline_start": "2026-10-01",
        "baseline_end": "2026-10-31",
        "currency": "CNY",
        "filters": {},
        "question": "为什么 2026年11月 催收回收率较 10月 明显下滑？请联动逾期案件与分催收阶段下钻排查",
    },
    {
        "id": "s4_wealth_redeem",
        "code": "剧本 04",
        "title": "理财赎回潮与风险避险迁移",
        "subtitle": "北京/杭州分行中高风险权益产品集中赎回暴增 250%+，申购资金转向低风险现金管理",
        "tag": "财富资管",
        "is_2027": False,
        "metric": "WEALTH_REDEEM_AMOUNT",
        "start": "2026-09-01",
        "end": "2026-09-30",
        "baseline_start": "2026-08-01",
        "baseline_end": "2026-08-31",
        "currency": "CNY",
        "filters": {},
        "question": "分析 2026年9月 理财赎回金额暴涨的客群/分行/风险等级分布及避险迁移特征",
    },
    {
        "id": "s5_yoy_channel_shift",
        "code": "剧本 05",
        "title": "跨年同比渠道结构迁移诊断",
        "subtitle": "2026 上半年交易金额同比稳增，手机银行与开放银行 API 强势拉动、营业柜面显著收缩",
        "tag": "渠道转型",
        "is_2027": False,
        "metric": "TRANSACTION_AMOUNT",
        "start": "2026-01-01",
        "end": "2026-06-30",
        "baseline_start": "2025-01-01",
        "baseline_end": "2025-06-30",
        "currency": "CNY",
        "filters": {},
        "question": "对比 2026上半年 与 2025上半年 交易金额跨年同比变化，拆解各渠道正负拉动贡献",
    },
    {
        "id": "s6_2027_q1",
        "code": "2027 · Q1",
        "title": "[2027 预演] Q1 春季开门红信贷放款激增",
        "subtitle": "杭州/南京分行「薪享消费贷」放量叠加审批通过率回升，季度放款翻倍增长",
        "tag": "2027 预演",
        "is_2027": True,
        "metric": "LOAN_DISBURSE_AMOUNT",
        "start": "2027-01-01",
        "end": "2027-03-31",
        "baseline_start": "2026-10-01",
        "baseline_end": "2026-12-31",
        "currency": "CNY",
        "filters": {},
        "question": "预演归因：2027年Q1 放款金额环比 2026年Q4 大幅增长的核心区域与产品驱动力",
    },
    {
        "id": "s6_2027_q2",
        "code": "2027 · Q2",
        "title": "[2027 预演] Q2 开放银行 API 交易失败与风控激增",
        "subtitle": "深圳/上海分行开放银行 API 流量冲高触发大额与新设备规则，失败交易激增 180%+",
        "tag": "2027 预演",
        "is_2027": True,
        "metric": "TRANSACTION_FAILED_COUNT",
        "start": "2027-04-01",
        "end": "2027-06-30",
        "baseline_start": "2027-01-01",
        "baseline_end": "2027-03-31",
        "currency": "CNY",
        "filters": {},
        "question": "预演归因：2027年Q2 失败交易笔数激增的原因、渠道定位及关联风控命中情况",
    },
    {
        "id": "s6_2027_q3",
        "code": "2027 · Q3",
        "title": "[2027 预演] Q3 权益净值波动引发理财集中赎回",
        "subtitle": "上海/深圳分行中高风险理财赎回翻倍，需防范 AUM 失血与客户流失",
        "tag": "2027 预演",
        "is_2027": True,
        "metric": "WEALTH_REDEEM_AMOUNT",
        "start": "2027-07-01",
        "end": "2027-09-30",
        "baseline_start": "2027-04-01",
        "baseline_end": "2027-06-30",
        "currency": "CNY",
        "filters": {},
        "question": "预演归因：2027年Q3 理财赎回金额大幅攀升的主要分行与产品风险结构",
    },
    {
        "id": "s6_2027_q4",
        "code": "2027 · Q4",
        "title": "[2027 预演] Q4 年末逾期抬头与催收回收下滑",
        "subtitle": "成都/武汉分行年末 M2 逾期增量扩大，催收回收率环比下降约 7 个百分点",
        "tag": "2027 预演",
        "is_2027": True,
        "metric": "COLLECTION_RECOVERY_RATE",
        "start": "2027-10-01",
        "end": "2027-12-31",
        "baseline_start": "2027-07-01",
        "baseline_end": "2027-09-30",
        "currency": "CNY",
        "filters": {},
        "question": "预演归因：2027年Q4 催收回收率下滑的区域、催收阶段及逾期案件联动原因",
    },
]

PRESET_BY_ID = {p["id"]: p for p in ANOMALY_PRESETS}

# ---------- Domain Causal Graph & Preferred Drilldown Dimensions ----------

CAUSAL_LINKS: dict[str, list[tuple[str, str, str | None]]] = {
    "LOAN_DISBURSE_AMOUNT": [
        ("LOAN_APPLICATION_COUNT", "上游申贷流量检验", None),
        ("LOAN_APPROVAL_RATE", "审批通过率转化漏斗", None),
        ("RISK_HIT_COUNT", "风控规则命中异动", "rule"),
        ("RISK_MANUAL_REVIEW_COUNT", "人工复核积压情况", None),
    ],
    "LOAN_APPROVAL_RATE": [
        ("LOAN_APPLICATION_COUNT", "申贷进件基数", None),
        ("LOAN_DISBURSE_AMOUNT", "下游放款联动影响", None),
        ("RISK_HIT_COUNT", "风控规则拒件归因", "rule"),
        ("RISK_MANUAL_REVIEW_COUNT", "转人工复核件数", None),
    ],
    "TRANSACTION_AMOUNT": [
        ("TRANSACTION_COUNT", "成功交易笔数联动", None),
        ("TRANSACTION_FAILED_COUNT", "伴生失败交易监控", None),
        ("RISK_EVENT_COUNT", "关联交易风控事件", "risk_level"),
        ("RISK_HIT_COUNT", "触发风控规则明细", "rule"),
    ],
    "TRANSACTION_FAILED_COUNT": [
        ("TRANSACTION_AMOUNT", "总体交易规模背景", None),
        ("RISK_EVENT_COUNT", "高危阻断风控事件", "risk_level"),
        ("RISK_HIT_COUNT", "命中阻断规则分布", "rule"),
        ("AML_CASE_COUNT", "反洗钱预警案件联动", None),
    ],
    "COLLECTION_RECOVERY_RATE": [
        ("COLLECTION_RECOVERED_AMOUNT", "实际催收回收金额", None),
        ("COLLECTION_CASE_COUNT", "新增催收分案负荷", "collection_stage"),
        ("REPAYMENT_AMOUNT", "全行正常还款回流", None),
    ],
    "OVERDUE_AMOUNT": [
        ("COLLECTION_RECOVERY_RATE", "催收回收率变化", None),
        ("COLLECTION_CASE_COUNT", "新增催收案件数", "collection_stage"),
        ("REPAYMENT_AMOUNT", "还款金额变化", None),
    ],
    "LOAN_OVERDUE_PRINCIPAL_RATE": [
        ("COLLECTION_RECOVERY_RATE", "催收回收率变化", None),
        ("COLLECTION_CASE_COUNT", "催收分案增幅", "collection_stage"),
        ("LOAN_DISBURSE_AMOUNT", "放款分母规模变动", None),
    ],
    "WEALTH_REDEEM_AMOUNT": [
        ("WEALTH_PURCHASE_AMOUNT", "同期理财申购（避险迁移检验）", "risk_level"),
        ("WEALTH_ORDER_AMOUNT", "理财总交易规模", None),
        ("TRANSACTION_AMOUNT", "账户资金活跃度联动", None),
    ],
    "WEALTH_PURCHASE_AMOUNT": [
        ("WEALTH_REDEEM_AMOUNT", "同期理财赎回对冲", "risk_level"),
        ("CUSTOMER_NEW_COUNT", "新客获客拉动", None),
    ],
    "WEALTH_AUM": [
        ("WEALTH_REDEEM_AMOUNT", "赎回资金流出", "risk_level"),
        ("WEALTH_PURCHASE_AMOUNT", "申购资金流入", "risk_level"),
    ],
}

DEFAULT_CAUSAL_FALLBACK: list[tuple[str, str, str | None]] = [
    ("RISK_EVENT_COUNT", "风控事件联动监测", None),
    ("TRANSACTION_COUNT", "交易活跃度背景", None),
]

DRILLDOWN_PREFERENCE: list[str] = [
    "branch_rollup",
    "channel",
    "product",
    "risk_level",
    "collection_stage",
    "loan_type",
    "product_type",
    "transaction_type",
    "customer_type",
    "rule",
    "collector",
    "branch",
]

# ---------- Heterogeneous 5-Role Model Registry ----------

AGENT_ROLES: tuple[dict[str, str], ...] = (
    {"id": "planner", "name": "PlannerAgent", "label": "规划路由", "env": "AGENT_PLANNER", "preferred": "Gemini"},
    {"id": "drilldown", "name": "DrilldownAgent", "label": "多轮下钻", "env": "AGENT_DRILLDOWN", "preferred": "GPT"},
    {"id": "causal", "name": "CausalAgent", "label": "因果联查", "env": "AGENT_CAUSAL", "preferred": "DeepSeek"},
    {"id": "reporter", "name": "ReporterAgent", "label": "报告撰写", "env": "AGENT_REPORTER", "preferred": "Qwen"},
    {"id": "critic", "name": "CriticAgent", "label": "反幻觉核验", "env": "AGENT_CRITIC", "preferred": "Python硬核验+轻量复核"},
)
AGENT_META = {r["id"]: r for r in AGENT_ROLES}


def resolve_role_config(role_id: str, *, use_llm: bool = True) -> dict[str, Any]:
    """Resolve per-role heterogeneous LLM config with automatic fallback to main LLM_* and deterministic mode."""
    meta = AGENT_META[role_id]
    prefix = meta["env"]
    role_model = os.getenv(f"{prefix}_MODEL", "").strip()
    role_url = os.getenv(f"{prefix}_BASE_URL", "").strip()
    role_key = os.getenv(f"{prefix}_API_KEY", "").strip()
    custom_display = os.getenv(f"{prefix}_DISPLAY_NAME", "").strip()

    main_model = os.getenv("LLM_MODEL", "").strip()
    main_url = os.getenv("LLM_BASE_URL", "").strip()
    main_key = os.getenv("LLM_API_KEY", "").strip()

    is_hetero = bool(role_model or custom_display)
    model = role_model or main_model
    base_url = role_url or main_url
    api_key = role_key or main_key

    llm_ready = bool(use_llm and model and base_url and api_key)
    shown_name = custom_display or model
    if llm_ready:
        display_model = f"Python硬校验 + {shown_name}" if role_id == "critic" else shown_name
    else:
        if role_id == "critic":
            display_model = "Python硬校验引擎"
        elif custom_display:
            display_model = f"{custom_display} (0-Token确定性)"
        else:
            display_model = "deterministic-engine"

    return {
        "role_id": role_id,
        "name": meta["name"],
        "label": meta["label"],
        "preferred": meta["preferred"],
        "model": model,
        "display_model": display_model,
        "base_url": base_url,
        "api_key": api_key,
        "llm_ready": llm_ready,
        "is_heterogeneous": is_hetero and llm_ready,
        "fallback_to_main": (not is_hetero) and llm_ready,
    }


def public_agent_routing() -> list[dict[str, Any]]:
    """Safe model routing overview for UI (NEVER exposes API keys or URLs)."""
    out = []
    for r in AGENT_ROLES:
        cfg = resolve_role_config(r["id"], use_llm=True)
        out.append({
            "id": cfg["role_id"],
            "name": cfg["name"],
            "label": cfg["label"],
            "preferred": cfg["preferred"],
            "active_model": cfg["display_model"],
            "llm_ready": cfg["llm_ready"],
            "is_heterogeneous": cfg["is_heterogeneous"],
            "fallback_to_main": cfg["fallback_to_main"],
        })
    return out


def _call_role_llm(role_id: str, system_prompt: str, user_prompt: str, *, use_llm: bool, max_tokens: int = 900, temperature: float = 0.2) -> tuple[str | None, str]:
    """Call OpenAI-compatible chat/completions endpoint via httpx. Returns (content, used_model_label)."""
    cfg = resolve_role_config(role_id, use_llm=use_llm)
    if not cfg["llm_ready"]:
        return None, cfg["display_model"]
    url = cfg["base_url"].rstrip("/")
    if not url.endswith("/chat/completions"):
        url = f"{url}/chat/completions"
    payload: dict[str, Any] = {
        "model": cfg["model"],
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        "temperature": temperature,
        "max_tokens": max_tokens,
    }
    # Disable slow hidden thinking mode on DashScope Qwen3.x flash models so multi-agent JSON stays sub-3s
    m_low = cfg["model"].lower()
    if "qwen" in m_low and "qwq" not in m_low and "reasoner" not in m_low:
        payload["enable_thinking"] = False
    try:
        read_to = 42.0 if role_id == "reporter" else 22.0
        with httpx.Client(timeout=httpx.Timeout(connect=6.0, read=read_to, write=8.0, pool=6.0)) as client:
            resp = client.post(
                url,
                headers={"Authorization": f"Bearer {cfg['api_key']}", "Content-Type": "application/json"},
                json=payload,
            )
            if resp.status_code >= 400:
                logger.warning("anomaly llm %s HTTP %s", role_id, resp.status_code)
                return None, f"{cfg['display_model']} (降级确定性)"
            data = resp.json()
            text = (((data.get("choices") or [{}])[0].get("message") or {}).get("content") or "").strip()
            if not text:
                return None, f"{cfg['display_model']} (降级确定性)"
            return text, cfg["display_model"]
    except Exception as exc:
        logger.warning("anomaly llm %s failed: %s", role_id, exc)
        return None, f"{cfg['display_model']} (降级确定性)"


# ---------- Controlled Read-Only Tool Execution & Python Math ----------

def _dim_label(dim: str | None) -> str:
    if not dim:
        return "全行汇总"
    if dim == "branch_rollup":
        return "一级分行"
    return DIMENSIONS.get(dim, dim)


def _fmt_val(val: float | None, unit: str) -> str:
    if val is None:
        return "—"
    if unit == "%":
        return f"{val:.2f}%"
    if unit == "元":
        if abs(val) >= 1e8:
            return f"{val / 1e8:,.2f} 亿元"
        if abs(val) >= 1e4:
            return f"{val / 1e4:,.2f} 万元"
        return f"{val:,.2f} 元"
    if abs(val - round(val)) < 1e-6:
        return f"{int(round(val)):,} {unit}".strip()
    return f"{val:,.2f} {unit}".strip()


def _parse_iso(s: str | None) -> date | None:
    if not s:
        return None
    try:
        return date.fromisoformat(str(s)[:10])
    except ValueError:
        return None


def _compute_pct(curr: float, prev: float) -> float:
    if abs(prev) > 1e-9:
        return round((curr - prev) / abs(prev) * 100.0, 2)
    return 100.0 if abs(curr) > 1e-9 else 0.0


class EvidenceCollector:
    """Thread-safe per-run read-only SQL query executor with strict circuit breaker & trace_id audit."""

    def __init__(self, db_name: str | None, branches: dict | None, emit: Callable[[str, dict], None]):
        self.db_name = db_name
        self.branches = branches
        self.emit = emit
        self.evidence: list[dict[str, Any]] = []
        self.query_count = 0
        self.role_queries: dict[str, int] = {r["id"]: 0 for r in AGENT_ROLES}

    def run_metric(
        self,
        *,
        agent: str,
        purpose: str,
        metric_code: str,
        start: date,
        end: date,
        dimension: str | None = None,
        filters: dict[str, str] | None = None,
        currency: str = "CNY",
        limit: int = 12,
    ) -> tuple[list[dict[str, Any]], dict[str, Any]]:
        if self.query_count >= MAX_AGENT_QUERIES:
            raise RuntimeError(f"已触发单次归因最大查数熔断上限（{MAX_AGENT_QUERIES} 次），停止额外下钻")
        m = METRICS[metric_code]
        eff_filters = {k: v for k, v in (filters or {}).items() if k in m.dimensions and v}
        eff_dim = dimension if (dimension and dimension in m.dimensions) else None
        t0 = time.perf_counter()

        with use_database(self.db_name):
            # Snapshot metrics with period range use business_stat_daily when no dimension/filter is requested
            if m.snapshot and eff_dim is None and not eff_filters and metric_code in HISTORICAL_METRICS:
                sql = (
                    "SELECT s.metric_value AS value, s.stat_date AS as_of FROM business_stat_daily s "
                    "JOIN dim_branch b ON b.id=s.branch_id JOIN dim_channel ch ON ch.id=s.channel_id "
                    "WHERE b.branch_code='ALL' AND ch.channel_code='ALL' AND s.metric_code=? "
                    "AND s.stat_date>=? AND s.stat_date<=?"
                )
                params: list[Any] = [metric_code, (end - timedelta(days=7)).isoformat(), end.isoformat()]
                if m.currency:
                    sql += " AND s.currency_code=?"
                    params.append(currency)
                else:
                    sql += " AND s.currency_code IS NULL"
                sql += " ORDER BY s.stat_date DESC LIMIT 1"
                raw_rows = execute(sql, params)
            else:
                plan = Plan(
                    metric=metric_code,
                    mode="ranking" if eff_dim else "scalar",
                    dimension=eff_dim,
                    start=None if m.snapshot else start,
                    end=None if m.snapshot else end,
                    currency=currency,
                    filters=eff_filters,
                    limit=limit,
                    parser="rules",
                )
                # Validate plan against end date so 2027 preview dates pass cleanly
                val_ref = max(business_today(), end)
                plan = validate_plan(plan, val_ref, branches=self.branches)
                compiled = compile_query(plan, settings.DATA_BACKEND, as_of=end)
                sql, params = compiled[0] if isinstance(compiled, list) else compiled
                raw_rows = execute(sql, params)

        elapsed_ms = round((time.perf_counter() - t0) * 1000, 1)
        clean_rows: list[dict[str, Any]] = []
        for r in raw_rows:
            row_d: dict[str, Any] = {}
            for k, v in r.items():
                if k == "capped_contracts":
                    continue
                row_d[k] = float(v) if hasattr(v, "__float__") and not isinstance(v, (bool, int, str)) else (str(v) if isinstance(v, date) else v)
            clean_rows.append(row_d)

        self.query_count += 1
        self.role_queries[agent] = self.role_queries.get(agent, 0) + 1
        tag = f"T{len(self.evidence) + 1}"
        ev = {
            "tag": tag,
            "trace_id": str(uuid.uuid4()),
            "agent": agent,
            "purpose": purpose,
            "metric_code": metric_code,
            "metric_name": m.name,
            "unit": m.unit,
            "dimension": eff_dim,
            "dimension_label": _dim_label(eff_dim),
            "filters": eff_filters,
            "period": f"{start.isoformat()} ~ {end.isoformat()}",
            "sql": sql.strip(),
            "parameters": [str(p) for p in params],
            "row_count": len(clean_rows),
            "sample_rows": clean_rows[:8],
            "elapsed_ms": elapsed_ms,
        }
        self.evidence.append(ev)
        self.emit("evidence", {
            "tag": tag,
            "trace_id": ev["trace_id"],
            "agent": agent,
            "purpose": purpose,
            "metric_name": m.name,
            "elapsed_ms": elapsed_ms,
            "query_count": self.query_count,
        })
        return clean_rows, ev


def _decompose_dimension(
    curr_rows: list[dict[str, Any]],
    prev_rows: list[dict[str, Any]],
    total_delta: float,
    unit: str,
) -> list[dict[str, Any]]:
    """Deterministic Python contribution decomposition (positive/negative driver ranking)."""
    curr_map = {str(r.get("label") or "未分类"): float(r["value"]) for r in curr_rows if r.get("value") is not None}
    prev_map = {str(r.get("label") or "未分类"): float(r["value"]) for r in prev_rows if r.get("value") is not None}
    labels = sorted(set(curr_map) | set(prev_map))
    items: list[dict[str, Any]] = []
    abs_delta_sum = sum(abs(curr_map.get(lb, 0.0) - prev_map.get(lb, 0.0)) for lb in labels) or 1.0

    for lb in labels:
        cv = round(curr_map.get(lb, 0.0), 2)
        pv = round(prev_map.get(lb, 0.0), 2)
        d = round(cv - pv, 2)
        pct = _compute_pct(cv, pv)
        if unit == "%":
            # Rate metric: show signed pp change & relative share of total absolute pp movement
            contrib_pct = round((d / abs_delta_sum) * 100.0, 1)
        elif abs(total_delta) > 1e-6:
            # Additive metric: exact contribution % to overall delta (signed: positive means pushing in same direction as overall delta? Keep intuitive: delta_i / abs(total_delta) * 100 so +/- sign matches actual up/down pull!)
            contrib_pct = round((d / abs(total_delta)) * 100.0, 1)
        else:
            contrib_pct = 0.0
        items.append({
            "label": lb,
            "current": cv,
            "baseline": pv,
            "delta": d,
            "pct_change": pct,
            "contribution_pct": contrib_pct,
            "direction": "up" if d > 1e-9 else ("down" if d < -1e-9 else "flat"),
        })

    items.sort(key=lambda x: abs(x["delta"]), reverse=True)
    return items[:10]


# ---------- LangGraph State Definition ----------

class AnomalyState(TypedDict, total=False):
    # Input request
    question: str
    preset_id: str | None
    metric_code: str
    start_date: str
    end_date: str
    baseline_start: str
    baseline_end: str
    currency: str
    filters: dict[str, str]
    allow_2027: bool
    use_llm: bool

    # Planner outputs
    drilldown_dims: list[str]
    causal_targets: list[tuple[str, str, str | None]]
    hypotheses: list[str]

    # Drilldown outputs
    headline: dict[str, Any]
    dimensions: list[dict[str, Any]]
    nested_drilldown: dict[str, Any] | None
    timeline: list[dict[str, Any]]

    # Causal outputs
    causal_findings: list[dict[str, Any]]

    # Reporter & Critic outputs
    report: dict[str, Any]
    critic: dict[str, Any]
    revision_count: int
    critic_feedback: str

    # Telemetry
    agent_runs: list[dict[str, Any]]
    evidence: list[dict[str, Any]]


def _infer_plan_from_question(
    question: str,
    metric_hint: str | None,
    start_hint: str | None,
    end_hint: str | None,
    b_start_hint: str | None,
    b_end_hint: str | None,
    filters_hint: dict[str, str] | None,
    allow_2027: bool,
    branches: dict | None,
) -> dict[str, Any]:
    """Deterministically resolve metric, current period, baseline period, and filters."""
    today = business_today()
    q = (question or "").strip()

    # Check if question directly matches a known preset scenario keyword
    matched_preset = None
    if not metric_hint and not start_hint and q:
        if "2027" in q and allow_2027:
            if "Q1" in q.upper() or "一季度" in q or "开门红" in q or "放款" in q:
                matched_preset = PRESET_BY_ID["s6_2027_q1"]
            elif "Q2" in q.upper() or "二季度" in q or "失败" in q or "API" in q.upper():
                matched_preset = PRESET_BY_ID["s6_2027_q2"]
            elif "Q3" in q.upper() or "三季度" in q or "赎回" in q or "理财" in q:
                matched_preset = PRESET_BY_ID["s6_2027_q3"]
            elif "Q4" in q.upper() or "四季度" in q or "催收" in q or "逾期" in q:
                matched_preset = PRESET_BY_ID["s6_2027_q4"]
        elif any(k in q for k in ("放款暴跌", "放款下降", "放款骤降", "风控收紧")):
            matched_preset = PRESET_BY_ID["s1_loan_plunge"]
        elif any(k in q for k in ("交易暴涨", "失败交易", "开放银行")):
            matched_preset = PRESET_BY_ID["s2_txn_risk_spike"]
        elif any(k in q for k in ("催收回收", "催收下滑", "逾期攀升")):
            matched_preset = PRESET_BY_ID["s3_overdue_collection"]
        elif any(k in q for k in ("赎回潮", "避险迁移", "理财赎回")):
            matched_preset = PRESET_BY_ID["s4_wealth_redeem"]
        elif any(k in q for k in ("跨年同比", "渠道迁移", "同比")):
            matched_preset = PRESET_BY_ID["s5_yoy_channel_shift"]

    if matched_preset:
        return {
            "metric_code": matched_preset["metric"],
            "start_date": matched_preset["start"],
            "end_date": matched_preset["end"],
            "baseline_start": matched_preset["baseline_start"],
            "baseline_end": matched_preset["baseline_end"],
            "currency": matched_preset["currency"],
            "filters": dict(matched_preset["filters"]),
        }

    metric_code = metric_hint if (metric_hint and metric_hint in METRICS) else ""
    cs = _parse_iso(start_hint)
    ce = _parse_iso(end_hint)
    ps = _parse_iso(b_start_hint)
    pe = _parse_iso(b_end_hint)
    filters = dict(filters_hint or {})

    if not metric_code and q:
        try:
            ref_day = date(2027, 12, 31) if allow_2027 else today
            p = rules(q, ref_day, branches=branches)
            metric_code = p.metric
            if not cs and p.start:
                cs = p.start
            if not ce and p.end:
                ce = p.end
            if not filters and p.filters:
                filters = dict(p.filters)
        except Exception:
            # Keyword fallback across METRICS
            for code, m in METRICS.items():
                if m.name in q or any(al in q for al in m.aliases):
                    metric_code = code
                    break
    if not metric_code:
        metric_code = "LOAN_DISBURSE_AMOUNT"

    # Parse explicit YYYY-MM-DD dates from question if present
    found_dates = re.findall(r"(202[4-7]-\d{2}-\d{2})", q)
    if not cs and len(found_dates) >= 2:
        cs, ce = _parse_iso(found_dates[0]), _parse_iso(found_dates[1])

    # Default window: trailing 30 days ending at `today` (capped at today unless allow_2027)
    if not cs or not ce:
        ce = date(2026, 12, 20) if today >= date(2026, 12, 20) else today
        cs = ce - timedelta(days=29)
    if not allow_2027 and ce > today:
        ce = today
        if cs > ce:
            cs = ce - timedelta(days=29)

    if not ps or not pe:
        span = max(1, (ce - cs).days + 1)
        pe = cs - timedelta(days=1)
        ps = pe - timedelta(days=span - 1)

    return {
        "metric_code": metric_code,
        "start_date": cs.isoformat(),
        "end_date": ce.isoformat(),
        "baseline_start": ps.isoformat(),
        "baseline_end": pe.isoformat(),
        "currency": "CNY",
        "filters": filters,
    }


def _build_deterministic_report(state: AnomalyState) -> dict[str, Any]:
    """Generate a publication-grade grounded Chinese banking attribution report directly from verified Python facts."""
    hl = state["headline"]
    dims = state.get("dimensions") or []
    nested = state.get("nested_drilldown")
    causals = state.get("causal_findings") or []
    m_name = hl["metric_name"]
    unit = hl["unit"]
    curr_s = _fmt_val(hl["current"], unit)
    prev_s = _fmt_val(hl["baseline"], unit)
    pct = hl["pct_change"]
    delta = hl["delta"]
    dir_cn = "上升" if delta > 0 else ("下降" if delta < 0 else "持平")
    chg_s = f"{delta:+.2f}pp（{pct:+.1f}%）" if unit == "%" else f"{pct:+.1f}%（变动 {_fmt_val(delta, unit)}）"
    head_tags = " / ".join(f"[{t}]" for t in hl.get("trace_tags", []))

    root_causes: list[dict[str, str]] = []
    if dims:
        d0 = dims[0]
        top_items = d0.get("items") or []
        if top_items:
            lead = top_items[0]
            second = top_items[1] if len(top_items) > 1 else None
            lead_txt = f"核心驱动维度「{d0['dimension_label']}」中，**{lead['label']}**变动最为突出（{_fmt_val(lead['baseline'], unit)} → {_fmt_val(lead['current'], unit)}，{lead['pct_change']:+.1f}%，贡献度 {lead['contribution_pct']:+.1f}%）"
            if second and abs(second["contribution_pct"]) >= 12:
                lead_txt += f"；其次为 **{second['label']}**（{second['pct_change']:+.1f}%，贡献度 {second['contribution_pct']:+.1f}%）"
            lead_txt += f" [{d0['trace_tags'][0]}]。"
            root_causes.append({"title": f"{d0['dimension_label']}结构集中驱动", "detail": lead_txt, "trace_tag": d0["trace_tags"][0]})

    if nested and nested.get("items"):
        nt = nested["items"][0]
        root_causes.append({
            "title": f"二次下钻锁定「{nested['filter_label']}」细项",
            "detail": f"聚焦 **{nested['filter_label']}** 按「{nested['dimension_label']}」继续下钻，**{nt['label']}** 为首要变动源（{_fmt_val(nt['baseline'], unit)} → {_fmt_val(nt['current'], unit)}，{nt['pct_change']:+.1f}%） [{nested['trace_tag']}]。",
            "trace_tag": nested["trace_tag"],
        })

    for cf in causals[:3]:
        if abs(cf["pct_change"]) >= 12 or cf.get("signal") == "stable_control":
            sig_cn = "显著联动" if cf.get("signal") != "stable_control" else "对照平稳（排除流量衰减）"
            detail = f"关联指标「{cf['metric_name']}」{sig_cn}：{_fmt_val(cf['baseline'], cf['unit'])} → {_fmt_val(cf['current'], cf['unit'])}（{cf['pct_change']:+.1f}%）"
            if cf.get("top_breakdown"):
                tb = cf["top_breakdown"][0]
                detail += f"，其中 **{tb['label']}** 变动最显著（{tb['baseline']:.0f} → {tb['current']:.0f}）"
            detail += f" [{cf['trace_tag']}]。"
            root_causes.append({"title": f"跨指标因果：{cf['relation']}", "detail": detail, "trace_tag": cf["trace_tag"]})

    # Domain-tailored action recommendations
    mc = hl["metric_code"]
    if "LOAN" in mc:
        actions = [
            "风控策略复盘：对照触发飙升的规则（如征信评分/负债收入比阈值）核查是否存在误杀，评估分级放宽或白名单豁免。",
            "区域定向修复：围绕核心变动分行与重点消费贷产品开展审批时效与人工复核积压清理，缩短 T+0 转化周期。",
            "建立周度漏斗看板：联动监控「申贷量 → 通过率 → 放款额 → 规则命中率」四段转化，提前预警策略副作用。",
        ]
    elif "TRANSACTION" in mc:
        actions = [
            "通道风控排查：立即核查开放银行 API 及合作方渠道的大额高频异常交易与失败原因，分级限流可疑商户/设备。",
            "稳定性与拦截联动：区分系统超时失败与风控阻断失败，优化高并发路由限额并跟进反洗钱预警案件。",
            "渠道结构运营：顺应手机银行与开放 API 占比提升趋势，持续推进低效柜面业务向线上自助迁移。",
        ]
    elif "COLLECTION" in mc or "OVERDUE" in mc:
        actions = [
            "催收产能重配：向 M2/M3 逾期激增的重点分行倾斜资深催收人力与外呼资源，缓解单人案件过载。",
            "前置风控介入：对新发逾期集中客群回溯准入模型，强化 M0/M1 阶段短信与智能语音提醒，遏制向 M2 迁徙。",
            "分类处置策略：针对失联与违约承诺案件启动差异化减免/展期评估，稳住整体回款率。",
        ]
    elif "WEALTH" in mc:
        actions = [
            "流动性与客户挽留：针对中高风险权益产品集中赎回的分行高净值客群，开展一对一净值解读与资产再平衡沟通。",
            "顺势承接避险资金：加大低风险现金管理与固收+替代产品供给，留存赎回资金在行内沉淀（防 AUM 流失）。",
            "建立净值回撤预警：产品回撤超阈值时自动触发理财经理陪伴话术，平抑集中赎回冲击。",
        ]
    else:
        actions = [
            "聚焦贡献度 Top 2 维度开展定向经营复盘，核实结构性变化是否具备持续性。",
            "将本次定位的核心关联指标纳入周度异动监控阈值，实现早发现、早干预。",
        ]

    exec_summary = (
        f"本期（{hl['current_period']}）全行「{m_name}」为 {curr_s}，较基期（{hl['baseline_period']}）"
        f"{prev_s}{dir_cn} {chg_s} {head_tags}。"
        + (f"经多轮下钻与因果联查，主要驱动来自 {root_causes[0]['title']}" if root_causes else "")
        + (f"，并得到「{causals[0]['metric_name']}」等跨指标证据交叉印证。" if causals else "。")
    )

    md_lines = [
        f"### 核心经营诊断结论",
        exec_summary,
        "",
        "### 一、核心归因拆解（经 Python 确定性核验）",
    ]
    for i, rc in enumerate(root_causes, 1):
        md_lines.append(f"{i}. **{rc['title']}**：{rc['detail']}")
    md_lines.append("")
    md_lines.append("### 二、可执行经营与风控建议")
    for i, act in enumerate(actions, 1):
        md_lines.append(f"{i}. {act}")

    return {
        "executive_summary": exec_summary,
        "root_causes": root_causes,
        "action_recommendations": actions,
        "markdown_report": "\n".join(md_lines),
    }


def _hard_audit_report(report: dict[str, Any], state: AnomalyState) -> tuple[bool, list[str], list[dict[str, Any]]]:
    """Hard Python anti-hallucination verification of cited trace tags, direction, and headline numbers."""
    issues: list[str] = []
    checks: list[dict[str, Any]] = []
    hl = state["headline"]
    ev_tags = {e["tag"] for e in (state.get("evidence") or [])}
    full_text = f"{report.get('executive_summary', '')}\n{report.get('markdown_report', '')}"

    # 1. Trace ID tag existence check
    cited_tags = set(re.findall(r"\[(T\d+)\]", full_text))
    invalid_tags = sorted(cited_tags - ev_tags)
    tag_ok = len(invalid_tags) == 0 and len(cited_tags) > 0
    checks.append({
        "name": "Trace 证据引用完整性",
        "passed": tag_ok,
        "detail": f"共引用 {len(cited_tags)} 个有效证据标签" if tag_ok else (f"发现未登记证据标签: {invalid_tags}" if invalid_tags else "报告未引用任何 [T#] 证据标签"),
    })
    if not tag_ok:
        issues.append(checks[-1]["detail"])

    # 2. Direction consistency check
    pct = float(hl["pct_change"])
    dir_ok = True
    if pct <= -10.0 and any(w in report.get("executive_summary", "") for w in ("大幅增长", "显著上升", "飙升", "暴涨")) and not any(w in report.get("executive_summary", "") for w in ("下降", "下滑", "回落", "骤降", "暴跌")):
        dir_ok = False
    if pct >= 10.0 and any(w in report.get("executive_summary", "") for w in ("大幅下降", "显著下滑", "暴跌", "骤降")) and not any(w in report.get("executive_summary", "") for w in ("上升", "增长", "攀升", "暴涨", "冲高", "激增")):
        dir_ok = False
    checks.append({
        "name": "波动方向一致性校验",
        "passed": dir_ok,
        "detail": f"主指标变动 {pct:+.1f}%，结论方向一致" if dir_ok else f"摘要方向与实测变动 {pct:+.1f}% 存在矛盾",
    })
    if not dir_ok:
        issues.append(checks[-1]["detail"])

    # 3. Top dimension driver grounding check
    dims = state.get("dimensions") or []
    top_label = dims[0]["items"][0]["label"] if (dims and dims[0].get("items")) else ""
    driver_ok = (not top_label) or (top_label in full_text)
    checks.append({
        "name": "核心拉动维度落点核验",
        "passed": driver_ok,
        "detail": f"已准确点名首位驱动项「{top_label}」" if driver_ok else f"报告遗漏首位驱动项「{top_label}」",
    })
    if not driver_ok:
        issues.append(checks[-1]["detail"])

    # 4. Headline percentage grounding check (verify at least one cited % matches within 1.5pp)
    pct_nums = [abs(float(x)) for x in re.findall(r"([+-]?\d+(?:\.\d+)?)\s*%", full_text)]
    pct_ok = any(abs(n - abs(pct)) <= 1.5 for n in pct_nums) or (hl["unit"] == "%" and any(abs(n - abs(hl["current"])) <= 0.5 for n in pct_nums))
    checks.append({
        "name": "主指标幅度数值核验",
        "passed": pct_ok,
        "detail": f"实测变动 {pct:+.1f}% 与报告数值吻合（误差 ≤1.5pp）" if pct_ok else f"报告未准确体现主指标变动幅度 {pct:+.1f}%",
    })
    if not pct_ok:
        issues.append(checks[-1]["detail"])

    return len(issues) == 0, issues, checks


def run_anomaly_pipeline(
    *,
    question: str = "",
    preset_id: str | None = None,
    metric_code: str | None = None,
    start_date: str | None = None,
    end_date: str | None = None,
    baseline_start: str | None = None,
    baseline_end: str | None = None,
    currency: str = "CNY",
    filters: dict[str, str] | None = None,
    allow_2027: bool = False,
    use_llm: bool = False,
    branches: dict | None = None,
    emit: Callable[[str, dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Execute the 5-Agent LangGraph attribution workflow synchronously, streaming events via `emit`."""
    t_total = time.perf_counter()
    emitter = emit or (lambda _ev, _data: None)
    db_target = anomaly_db_name()
    collector = EvidenceCollector(db_target, branches, emitter)

    # Apply preset defaults if preset_id is provided
    preset = PRESET_BY_ID.get(preset_id or "")
    if preset:
        metric_code = metric_code or preset["metric"]
        start_date = start_date or preset["start"]
        end_date = end_date or preset["end"]
        baseline_start = baseline_start or preset["baseline_start"]
        baseline_end = baseline_end or preset["baseline_end"]
        currency = currency or preset["currency"]
        filters = filters if filters is not None else dict(preset["filters"])
        question = question or preset["question"]
        if preset.get("is_2027"):
            allow_2027 = True

    agent_runs: list[dict[str, Any]] = []

    def begin_agent(role_id: str, msg: str) -> tuple[float, dict[str, Any]]:
        cfg = resolve_role_config(role_id, use_llm=use_llm)
        rec = {
            "id": role_id,
            "name": cfg["name"],
            "label": cfg["label"],
            "preferred": cfg["preferred"],
            "model": cfg["display_model"],
            "is_heterogeneous": cfg["is_heterogeneous"],
            "status": "running",
            "query_count": 0,
            "duration_ms": 0.0,
            "summary": msg,
        }
        emitter("agent_start", dict(rec))
        return time.perf_counter(), rec

    def finish_agent(t0: float, rec: dict[str, Any], summary: str, *, model_override: str | None = None, status: str = "done") -> None:
        rec["status"] = status
        rec["duration_ms"] = round((time.perf_counter() - t0) * 1000, 1)
        rec["query_count"] = collector.role_queries.get(rec["id"], 0)
        rec["summary"] = summary
        if model_override:
            rec["model"] = model_override
        # Update or append in agent_runs (keep latest per role_id or preserve revision)
        existing = next((r for r in agent_runs if r["id"] == rec["id"]), None)
        if existing is not None:
            existing.update(rec)
        else:
            agent_runs.append(rec)
        emitter("agent_done", dict(rec))

    # --- Node 1: PlannerAgent ---
    def planner_node(state: AnomalyState) -> AnomalyState:
        t0, rec = begin_agent("planner", "解析归因目标、时间对照窗与候选下钻维度")
        resolved = _infer_plan_from_question(
            state.get("question", ""),
            state.get("metric_code"),
            state.get("start_date"),
            state.get("end_date"),
            state.get("baseline_start"),
            state.get("baseline_end"),
            state.get("filters"),
            bool(state.get("allow_2027")),
            branches,
        )
        mc = resolved["metric_code"]
        m = METRICS[mc]
        avail_dims = [d for d in DRILLDOWN_PREFERENCE if d in m.dimensions and d not in resolved["filters"]]
        chosen_dims = avail_dims[:3]
        causal_targets = [
            item for item in CAUSAL_LINKS.get(mc, DEFAULT_CAUSAL_FALLBACK)
            if item[0] in METRICS and item[0] != mc
        ][:4]

        hypotheses = [
            f"核验「{m.name}」在 {resolved['start_date']}~{resolved['end_date']} 相对基期 {resolved['baseline_start']}~{resolved['baseline_end']} 的精确幅度",
            f"按 {' / '.join(_dim_label(d) for d in chosen_dims)} 拆解正负贡献度并锁定 Top 驱动切片",
            f"联查 {' / '.join(METRICS[c[0]].name for c in causal_targets)} 验证跨指标因果链",
        ]
        used_model = rec["model"]
        if state.get("use_llm"):
            llm_out, used_model = _call_role_llm(
                "planner",
                "你是商业银行经营归因规划专家（PlannerAgent）。仅输出不超过2句中文归因假设，绝不编造数字或SQL。",
                f"用户问题：{state.get('question')}\n目标指标：{m.name}({mc})\n当期：{resolved['start_date']}~{resolved['end_date']}，基期：{resolved['baseline_start']}~{resolved['baseline_end']}\n候选维度：{[_dim_label(d) for d in chosen_dims]}\n关联指标：{[METRICS[c[0]].name for c in causal_targets]}",
                use_llm=True,
                max_tokens=180,
            )
            if llm_out:
                hypotheses.insert(0, llm_out.replace("\n", " ").strip()[:180])

        finish_agent(
            t0,
            rec,
            f"锁定「{m.name}」· {len(chosen_dims)} 个下钻维度 · {len(causal_targets)} 项关联指标",
            model_override=used_model,
        )
        return {
            **resolved,
            "drilldown_dims": chosen_dims,
            "causal_targets": causal_targets,
            "hypotheses": hypotheses,
            "timeline": [{
                "round": 0,
                "agent": "PlannerAgent",
                "title": f"归因路由规划 · {m.name}",
                "detail": f"对照窗 {resolved['start_date']}~{resolved['end_date']} vs {resolved['baseline_start']}~{resolved['baseline_end']}，计划下钻 {' / '.join(_dim_label(d) for d in chosen_dims)}",
            }],
        }

    # --- Node 2: DrilldownAgent ---
    def drilldown_node(state: AnomalyState) -> AnomalyState:
        t0, rec = begin_agent("drilldown", "执行受控只读 SQL 并进行多轮贡献度拆解")
        mc = state["metric_code"]
        m = METRICS[mc]
        cs, ce = date.fromisoformat(state["start_date"]), date.fromisoformat(state["end_date"])
        ps, pe = date.fromisoformat(state["baseline_start"]), date.fromisoformat(state["baseline_end"])
        ccy = state.get("currency") or "CNY"
        base_filters = dict(state.get("filters") or {})
        timeline = list(state.get("timeline") or [])

        # Round 0: Headline scalar (current vs baseline)
        c_rows, ev_c = collector.run_metric(agent="drilldown", purpose=f"查询当期「{m.name}」全量基准值", metric_code=mc, start=cs, end=ce, filters=base_filters, currency=ccy)
        p_rows, ev_p = collector.run_metric(agent="drilldown", purpose=f"查询基期「{m.name}」对照基准值", metric_code=mc, start=ps, end=pe, filters=base_filters, currency=ccy)
        curr_val = float(c_rows[0]["value"]) if c_rows and c_rows[0].get("value") is not None else 0.0
        prev_val = float(p_rows[0]["value"]) if p_rows and p_rows[0].get("value") is not None else 0.0
        total_delta = round(curr_val - prev_val, 2)
        total_pct = _compute_pct(curr_val, prev_val)

        headline = {
            "metric_code": mc,
            "metric_name": m.name,
            "unit": m.unit,
            "current": round(curr_val, 2),
            "baseline": round(prev_val, 2),
            "delta": total_delta,
            "pct_change": total_pct,
            "direction": "up" if total_delta > 0 else ("down" if total_delta < 0 else "flat"),
            "current_period": f"{cs.isoformat()} ~ {ce.isoformat()}",
            "baseline_period": f"{ps.isoformat()} ~ {pe.isoformat()}",
            "trace_tags": [ev_c["tag"], ev_p["tag"]],
        }

        # Round 1: Top dimensions contribution breakdown
        dims_out: list[dict[str, Any]] = []
        for dim in (state.get("drilldown_dims") or [])[:3]:
            if collector.query_count + 2 > MAX_AGENT_QUERIES:
                break
            dim_cn = _dim_label(dim)
            dc_rows, ev_dc = collector.run_metric(agent="drilldown", purpose=f"当期按「{dim_cn}」拆解「{m.name}」", metric_code=mc, start=cs, end=ce, dimension=dim, filters=base_filters, currency=ccy)
            dp_rows, ev_dp = collector.run_metric(agent="drilldown", purpose=f"基期按「{dim_cn}」拆解「{m.name}」", metric_code=mc, start=ps, end=pe, dimension=dim, filters=base_filters, currency=ccy)
            items = _decompose_dimension(dc_rows, dp_rows, total_delta, m.unit)
            dims_out.append({
                "dimension": dim,
                "dimension_label": dim_cn,
                "trace_tags": [ev_dc["tag"], ev_dp["tag"]],
                "items": items,
            })
            if items:
                top_i = items[0]
                timeline.append({
                    "round": 1,
                    "agent": "DrilldownAgent",
                    "title": f"一轮下钻 · 按{dim_cn}",
                    "detail": f"首位驱动项「{top_i['label']}」：{_fmt_val(top_i['baseline'], m.unit)} → {_fmt_val(top_i['current'], m.unit)}（{top_i['pct_change']:+.1f}%，贡献 {top_i['contribution_pct']:+.1f}%）[{ev_dc['tag']}]",
                })

        # Round 2: Dynamic nested drilldown on #1 driver slice
        nested_out: dict[str, Any] | None = None
        used_model = rec["model"]
        if len(dims_out) >= 2 and dims_out[0]["items"] and collector.query_count + 2 <= MAX_AGENT_QUERIES:
            primary_dim = dims_out[0]["dimension"]
            top_candidates = [it["label"] for it in dims_out[0]["items"][:3]]
            chosen_slice = top_candidates[0]
            secondary_dim = dims_out[1]["dimension"]

            # Optional LLM tool decision among verified candidates (strictly bounded to valid slice names)
            if state.get("use_llm") and len(top_candidates) > 1:
                llm_pick, used_model = _call_role_llm(
                    "drilldown",
                    "你是多轮下钻决策智能体（DrilldownAgent）。从候选切片中只输出最值得二次下钻的1个精确名称，不要输出多余内容。",
                    f"主指标：{m.name}（变动 {total_pct:+.1f}%）\n候选切片：{json.dumps(dims_out[0]['items'][:3], ensure_ascii=False)}",
                    use_llm=True,
                    max_tokens=40,
                    temperature=0.0,
                )
                if llm_pick:
                    for cand in top_candidates:
                        if cand in llm_pick:
                            chosen_slice = cand
                            break

            nested_filters = {**base_filters, primary_dim: chosen_slice}
            sec_cn = _dim_label(secondary_dim)
            nc_rows, ev_nc = collector.run_metric(agent="drilldown", purpose=f"二次下钻：锁定「{chosen_slice}」按「{sec_cn}」查当期", metric_code=mc, start=cs, end=ce, dimension=secondary_dim, filters=nested_filters, currency=ccy)
            np_rows, ev_np = collector.run_metric(agent="drilldown", purpose=f"二次下钻：锁定「{chosen_slice}」按「{sec_cn}」查基期", metric_code=mc, start=ps, end=pe, dimension=secondary_dim, filters=nested_filters, currency=ccy)
            slice_delta = dims_out[0]["items"][0]["delta"] if chosen_slice == top_candidates[0] else total_delta
            n_items = _decompose_dimension(nc_rows, np_rows, slice_delta, m.unit)
            nested_out = {
                "filter_dim": primary_dim,
                "filter_dim_label": dims_out[0]["dimension_label"],
                "filter_label": chosen_slice,
                "dimension": secondary_dim,
                "dimension_label": sec_cn,
                "trace_tag": ev_nc["tag"],
                "baseline_trace_tag": ev_np["tag"],
                "items": n_items[:6],
            }
            if n_items:
                t1 = n_items[0]
                timeline.append({
                    "round": 2,
                    "agent": "DrilldownAgent",
                    "title": f"二轮深钻 · {chosen_slice} × {sec_cn}",
                    "detail": f"锁定「{chosen_slice}」后发现「{t1['label']}」变动最剧烈（{_fmt_val(t1['baseline'], m.unit)} → {_fmt_val(t1['current'], m.unit)}，{t1['pct_change']:+.1f}%）[{ev_nc['tag']}]",
                })

        finish_agent(
            t0,
            rec,
            f"完成 2 轮下钻 · 查数 {collector.role_queries['drilldown']} 次 · 主指标 {total_pct:+.1f}%",
            model_override=used_model,
        )
        return {"headline": headline, "dimensions": dims_out, "nested_drilldown": nested_out, "timeline": timeline}

    # --- Node 3: CausalAgent ---
    def causal_node(state: AnomalyState) -> AnomalyState:
        t0, rec = begin_agent("causal", "跨指标因果联查与风控/催收/避险证据验证")
        cs, ce = date.fromisoformat(state["start_date"]), date.fromisoformat(state["end_date"])
        ps, pe = date.fromisoformat(state["baseline_start"]), date.fromisoformat(state["baseline_end"])
        ccy = state.get("currency") or "CNY"
        base_filters = dict(state.get("filters") or {})
        timeline = list(state.get("timeline") or [])

        findings: list[dict[str, Any]] = []
        for c_code, relation, breakdown_dim in (state.get("causal_targets") or []):
            if collector.query_count + 2 > MAX_AGENT_QUERIES:
                break
            cm = METRICS[c_code]
            c_rows, ev_c = collector.run_metric(agent="causal", purpose=f"因果联查当期「{cm.name}」（{relation}）", metric_code=c_code, start=cs, end=ce, filters=base_filters, currency=ccy)
            p_rows, ev_p = collector.run_metric(agent="causal", purpose=f"因果联查基期「{cm.name}」（{relation}）", metric_code=c_code, start=ps, end=pe, filters=base_filters, currency=ccy)
            cv = float(c_rows[0]["value"]) if c_rows and c_rows[0].get("value") is not None else 0.0
            pv = float(p_rows[0]["value"]) if p_rows and p_rows[0].get("value") is not None else 0.0
            delta = round(cv - pv, 2)
            pct = _compute_pct(cv, pv)
            signal = "strong_causal" if abs(pct) >= 25.0 else ("corroborating" if abs(pct) >= 10.0 else "stable_control")

            top_breakdown: list[dict[str, Any]] = []
            if breakdown_dim and breakdown_dim in cm.dimensions and collector.query_count + 2 <= MAX_AGENT_QUERIES:
                bc_rows, _ = collector.run_metric(agent="causal", purpose=f"当期按「{DIMENSIONS.get(breakdown_dim, breakdown_dim)}」定位「{cm.name}」细项", metric_code=c_code, start=cs, end=ce, dimension=breakdown_dim, filters=base_filters, currency=ccy, limit=6)
                bp_rows, _ = collector.run_metric(agent="causal", purpose=f"基期按「{DIMENSIONS.get(breakdown_dim, breakdown_dim)}」定位「{cm.name}」细项", metric_code=c_code, start=ps, end=pe, dimension=breakdown_dim, filters=base_filters, currency=ccy, limit=6)
                top_breakdown = _decompose_dimension(bc_rows, bp_rows, delta, cm.unit)[:4]

            findings.append({
                "metric_code": c_code,
                "metric_name": cm.name,
                "unit": cm.unit,
                "relation": relation,
                "current": round(cv, 2),
                "baseline": round(pv, 2),
                "delta": delta,
                "pct_change": pct,
                "signal": signal,
                "trace_tag": ev_c["tag"],
                "baseline_trace_tag": ev_p["tag"],
                "breakdown_dim_label": DIMENSIONS.get(breakdown_dim, "") if breakdown_dim else "",
                "top_breakdown": top_breakdown,
            })

        used_model = rec["model"]
        causal_note = ""
        if state.get("use_llm") and findings:
            llm_c, used_model = _call_role_llm(
                "causal",
                "你是金融因果推理专家（CausalAgent）。基于给定的确定性联查数据，用2句精炼中文总结核心因果传导链，严格使用给定数字，不编造。",
                f"主指标：{json.dumps(state['headline'], ensure_ascii=False)}\n关联指标：{json.dumps(findings, ensure_ascii=False)}",
                use_llm=True,
                max_tokens=220,
            )
            if llm_c:
                causal_note = llm_c.strip()

        if findings:
            strong = [f"「{f['metric_name']}」({f['pct_change']:+.1f}%)" for f in findings[:3]]
            timeline.append({
                "round": 3,
                "agent": "CausalAgent",
                "title": "三轮因果联查 · 跨指标交叉印证",
                "detail": causal_note or f"联查 {len(findings)} 个关联指标：" + "、".join(strong),
            })

        finish_agent(
            t0,
            rec,
            f"联查 {len(findings)} 项关联指标 · 查数 {collector.role_queries['causal']} 次",
            model_override=used_model,
        )
        return {"causal_findings": findings, "timeline": timeline}

    # --- Node 4: ReporterAgent ---
    def reporter_node(state: AnomalyState) -> AnomalyState:
        rev = int(state.get("revision_count") or 0)
        t0, rec = begin_agent("reporter", "根据核验反馈重写归因报告" if rev > 0 else "撰写中文经营异动诊断报告")
        base_report = _build_deterministic_report(state)
        used_model = rec["model"]
        final_report = base_report

        if state.get("use_llm"):
            facts_pack = {
                "headline": state["headline"],
                "top_dimensions": [
                    {"dimension": d["dimension_label"], "trace_tag": d["trace_tags"][0], "top3": d["items"][:3]}
                    for d in (state.get("dimensions") or [])[:2]
                ],
                "nested_drilldown": state.get("nested_drilldown"),
                "causal_findings": state.get("causal_findings"),
                "valid_trace_tags": [e["tag"] for e in collector.evidence],
            }
            fb_prompt = f"\n上轮 CriticAgent 打回反馈（必须逐条修正）：{state.get('critic_feedback')}" if rev > 0 else ""
            sys_p = (
                "你是商业银行首席经营分析官（ReporterAgent）。仅依据给定的 Python 确定性事实包撰写中文经营异动诊断报告。"
                "严禁心算或编造任何未出现在事实包中的数字，所有关键数据结论必须附带事实包中的证据编号（如 [T1]）。"
                "请输出合法 JSON：{\"executive_summary\": \"...\", \"markdown_report\": \"...\", \"action_recommendations\": [\"...\", \"...\", \"...\"]}。"
            )
            llm_txt, used_model = _call_role_llm(
                "reporter",
                sys_p,
                f"用户问题：{state.get('question')}\n确定性事实包：{json.dumps(facts_pack, ensure_ascii=False)}{fb_prompt}",
                use_llm=True,
                max_tokens=720,
                temperature=0.2,
            )
            if llm_txt:
                m_json = re.search(r"\{[\s\S]*\}", llm_txt)
                if m_json:
                    try:
                        parsed = json.loads(m_json.group(0))
                        if parsed.get("executive_summary") and parsed.get("markdown_report"):
                            final_report = {
                                "executive_summary": str(parsed["executive_summary"]).strip(),
                                "root_causes": base_report["root_causes"],
                                "action_recommendations": [str(x) for x in (parsed.get("action_recommendations") or base_report["action_recommendations"])][:4],
                                "markdown_report": str(parsed["markdown_report"]).strip(),
                            }
                    except Exception:
                        pass

        finish_agent(
            t0,
            rec,
            f"报告生成完成（第 {rev + 1} 稿 · {len(final_report['markdown_report'])} 字）",
            model_override=used_model,
        )
        return {"report": final_report, "evidence": list(collector.evidence)}

    # --- Node 5: CriticAgent ---
    def critic_node(state: AnomalyState) -> AnomalyState:
        rev = int(state.get("revision_count") or 0)
        t0, rec = begin_agent("critic", "执行 Python 反幻觉数字核验与证据链一致性检查")
        report = state["report"]
        passed, issues, checks = _hard_audit_report(report, state)
        used_model = rec["model"]

        # Optional lightweight LLM semantic audit when hard checks pass
        if passed and state.get("use_llm"):
            llm_c, used_model = _call_role_llm(
                "critic",
                "你是反幻觉审核员（CriticAgent）。核对报告是否忠实于事实包，无凭空捏造数据。仅回复 JSON：{\"passed\": true, \"note\": \"一句话核验意见\"}。",
                f"事实摘要：{json.dumps(state['headline'], ensure_ascii=False)}\n报告摘要：{report.get('executive_summary', '')}",
                use_llm=True,
                max_tokens=120,
                temperature=0.0,
            )
            if llm_c:
                m_j = re.search(r"\{[\s\S]*\}", llm_c)
                if m_j:
                    try:
                        cj = json.loads(m_j.group(0))
                        checks.append({"name": "异构模型语义复核", "passed": bool(cj.get("passed", True)), "detail": str(cj.get("note") or "语义与事实一致")})
                    except Exception:
                        pass

        # If second attempt still fails hard audit on LLM prose, enforce deterministic grounded report so delivered output is 100% verified!
        updated_report = report
        if not passed and rev >= 1:
            updated_report = _build_deterministic_report(state)
            passed, issues, checks = _hard_audit_report(updated_report, state)
            checks.append({"name": "确定性兜底纠偏", "passed": True, "detail": "二稿复核仍存在偏差，已切换为 100% 确定性核验稿"})

        needs_retry = (not passed) and rev < 1
        if needs_retry:
            fb = "；".join(issues)
            emitter("critic_retry", {"revision": rev + 1, "issues": issues, "feedback": fb})
            finish_agent(t0, rec, f"核验未通过（{len(issues)} 项偏差），已触发条件边打回重写", model_override=used_model, status="retry")
            return {
                "report": updated_report,
                "critic": {"passed": False, "revision_count": rev + 1, "issues": issues, "checks": checks, "retried": True},
                "revision_count": rev + 1,
                "critic_feedback": fb,
            }

        finish_agent(
            t0,
            rec,
            f"反幻觉核验通过（{sum(1 for c in checks if c['passed'])}/{len(checks)} 项通过）",
            model_override=used_model,
        )
        return {
            "report": updated_report,
            "critic": {"passed": passed, "revision_count": rev, "issues": issues, "checks": checks, "retried": rev > 0},
        }

    def should_retry(state: AnomalyState) -> str:
        c = state.get("critic") or {}
        if not c.get("passed") and int(state.get("revision_count") or 0) <= 1:
            return "reporter"
        return END

    init_state: AnomalyState = {
        "question": question,
        "preset_id": preset_id,
        "metric_code": metric_code or "",
        "start_date": start_date or "",
        "end_date": end_date or "",
        "baseline_start": baseline_start or "",
        "baseline_end": baseline_end or "",
        "currency": currency or "CNY",
        "filters": dict(filters or {}),
        "allow_2027": allow_2027,
        "use_llm": use_llm,
        "revision_count": 0,
        "critic_feedback": "",
    }

    if LANGGRAPH_AVAILABLE and StateGraph is not None:
        graph = StateGraph(AnomalyState)
        graph.add_node("planner", planner_node)
        graph.add_node("drilldown", drilldown_node)
        graph.add_node("causal", causal_node)
        graph.add_node("reporter", reporter_node)
        graph.add_node("critic", critic_node)
        graph.set_entry_point("planner")
        graph.add_edge("planner", "drilldown")
        graph.add_edge("drilldown", "causal")
        graph.add_edge("causal", "reporter")
        graph.add_edge("reporter", "critic")
        graph.add_conditional_edges("critic", should_retry, {"reporter": "reporter", END: END})
        app_graph = graph.compile()
        final_state = app_graph.invoke(init_state, config={"recursion_limit": 12})
    else:  # pragma: no cover
        st = dict(init_state)
        st.update(planner_node(st))
        st.update(drilldown_node(st))
        st.update(causal_node(st))
        st.update(reporter_node(st))
        st.update(critic_node(st))
        if should_retry(st) == "reporter":
            st.update(reporter_node(st))
            st.update(critic_node(st))
        final_state = st

    total_ms = round((time.perf_counter() - t_total) * 1000, 1)
    return {
        "run_id": str(uuid.uuid4()),
        "preset_id": preset_id,
        "orchestrator": "langgraph" if LANGGRAPH_AVAILABLE else "python_stategraph",
        "warehouse": db_target or settings.DATA_BACKEND,
        "use_llm": use_llm,
        "question": question or final_state["headline"]["metric_name"],
        "headline": final_state["headline"],
        "hypotheses": final_state.get("hypotheses") or [],
        "dimensions": final_state.get("dimensions") or [],
        "nested_drilldown": final_state.get("nested_drilldown"),
        "causal_findings": final_state.get("causal_findings") or [],
        "timeline": final_state.get("timeline") or [],
        "report": final_state["report"],
        "critic": final_state["critic"],
        "agents": agent_runs,
        "evidence": collector.evidence,
        "query_count": collector.query_count,
        "total_ms": total_ms,
    }
