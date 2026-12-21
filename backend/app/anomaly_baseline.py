"""Zero-LLM lightweight deterministic baseline comparison for Ask results.

Attaches `anomaly_hint` to single-metric Ask results so the frontend can display a
non-intrusive fluctuation banner and one-click jump into the Multi-Agent Anomaly Hub.
"""
from __future__ import annotations

import logging
import os
from datetime import date, timedelta
from typing import Any

from . import settings
from .catalog import HISTORICAL_METRICS, METRICS
from .compiler import compile_query
from .database import execute, use_database
from .planner import Plan, business_today, month_shift, validate_plan
from .simulation import monthly_demo

logger = logging.getLogger("finance_qa.anomaly_baseline")


def anomaly_db_name() -> str | None:
    """Return configured isolated anomaly warehouse name (e.g. finance_qa_2027), or None to use primary DB."""
    if settings.DATA_BACKEND != "mysql":
        return None
    raw = os.getenv("ANOMALY_DB_NAME", "finance_qa_2027").strip()
    return raw or None


def _to_float(val: Any) -> float | None:
    if val is None:
        return None
    try:
        return float(val)
    except (TypeError, ValueError):
        return None


def _parse_date(val: Any) -> date | None:
    if isinstance(val, date):
        return val
    if isinstance(val, str) and len(val) >= 10:
        try:
            return date.fromisoformat(val[:10])
        except ValueError:
            return None
    return None


def _scalar_query(
    metric_code: str,
    start: date | None,
    end: date | None,
    currency: str,
    filters: dict[str, str],
    today: date,
    branches: dict | None = None,
) -> float | None:
    plan = validate_plan(
        Plan(
            metric=metric_code,
            mode="scalar",
            start=start,
            end=end,
            currency=currency,
            filters=filters,
            parser="rules",
        ),
        today,
        branches=branches,
    )
    compiled = compile_query(plan, settings.DATA_BACKEND, as_of=end or today)
    items = compiled if isinstance(compiled, list) else [compiled]
    if not items:
        return None
    sql, params = items[0]
    rows = execute(sql, params)
    return _to_float(rows[0].get("value")) if rows else None


def _snapshot_history_value(metric_code: str, target_date: date, currency: str | None) -> tuple[date, float] | None:
    """Fetch nearest daily snapshot on or before target_date (within 7 days) from business_stat_daily."""
    lo = (target_date - timedelta(days=7)).isoformat()
    hi = target_date.isoformat()
    sql = (
        "SELECT s.stat_date, s.metric_value FROM business_stat_daily s "
        "JOIN dim_branch b ON b.id=s.branch_id JOIN dim_channel ch ON ch.id=s.channel_id "
        "WHERE b.branch_code='ALL' AND ch.channel_code='ALL' AND s.metric_code=? "
        "AND s.stat_date>=? AND s.stat_date<=?"
    )
    params: list[Any] = [metric_code, lo, hi]
    if currency:
        sql += " AND s.currency_code=?"
        params.append(currency)
    else:
        sql += " AND s.currency_code IS NULL"
    sql += " ORDER BY s.stat_date DESC LIMIT 1"
    rows = execute(sql, params)
    if not rows:
        return None
    val = _to_float(rows[0].get("metric_value"))
    d = _parse_date(rows[0].get("stat_date"))
    return (d, val) if (d is not None and val is not None) else None


def _fmt_num(val: float, unit: str) -> str:
    if unit == "%":
        return f"{val:.2f}%"
    if unit == "元":
        if abs(val) >= 1e8:
            return f"{val / 1e8:,.2f} 亿元"
        if abs(val) >= 1e4:
            return f"{val / 1e4:,.2f} 万元"
        return f"{val:,.2f} 元"
    if float(val).is_integer():
        return f"{int(val):,} {unit}".strip()
    return f"{val:,.2f} {unit}".strip()


def compute_anomaly_hint(
    result: dict[str, Any],
    *,
    branches: dict | None = None,
    use_anomaly_db: bool = False,
) -> dict[str, Any] | None:
    """Compute a fast, deterministic, 0-LLM baseline comparison hint for an Ask result."""
    try:
        if result.get("multi_intent") or result.get("data_source") == "simulation":
            return None
        plan_dict = result.get("plan") or {}
        if plan_dict.get("parser") == "explain" or plan_dict.get("mode") == "compare":
            return None

        metric_info = result.get("metric") or {}
        code = str(metric_info.get("code") or "")
        if code not in METRICS:
            return None
        m = METRICS[code]
        currency = str(plan_dict.get("currency") or "CNY")
        filters = dict(plan_dict.get("filters") or {})
        today = business_today()
        rows = result.get("rows") or []
        if not rows:
            return None

        db_target = anomaly_db_name() if use_anomaly_db else None
        with use_database(db_target):
            curr_val: float | None = None
            prev_val: float | None = None
            cs: date
            ce: date
            ps: date
            pe: date
            compare_type = "equal_period"

            if m.snapshot:
                # Current value from scalar or sum of rows (or last trend point)
                if len(rows) == 1 and "label" not in rows[0]:
                    curr_val = _to_float(rows[0].get("value"))
                elif plan_dict.get("mode") == "trend":
                    curr_val = _to_float(rows[-1].get("value"))
                elif m.unit != "%":
                    vals = [_to_float(r.get("value")) for r in rows]
                    valid = [v for v in vals if v is not None]
                    curr_val = sum(valid) if valid else None
                else:
                    curr_val = _scalar_query(code, None, None, currency, filters, today, branches)

                ce = _parse_date(plan_dict.get("end")) or today
                cs = ce - timedelta(days=29)
                pe = cs - timedelta(days=1)
                ps = pe - timedelta(days=29)
                compare_type = "snapshot_30d"

                if code in HISTORICAL_METRICS and not filters:
                    snap_prev = _snapshot_history_value(code, pe, currency if m.currency else None)
                    snap_curr = _snapshot_history_value(code, ce, currency if m.currency else None)
                    if snap_prev:
                        pe, prev_val = snap_prev
                        if snap_curr and plan_dict.get("mode") == "trend":
                            ce, curr_val = snap_curr
                elif code == "LOAN_OVERDUE_PRINCIPAL_RATE" and not filters:
                    prev_m = month_shift(today, -1)
                    sim = monthly_demo(code, today, prev_m)
                    sim_rows = sim.get("rows") or []
                    if sim_rows:
                        prev_val = _to_float(sim_rows[0].get("value"))
                        compare_type = "monthly_snapshot"
                if prev_val is None or curr_val is None:
                    return None
            else:
                # Flow metric: equal-day preceding period
                p_start = _parse_date(plan_dict.get("start"))
                p_end = _parse_date(plan_dict.get("end"))
                if p_start and p_end:
                    cs, ce = p_start, p_end
                    span = max(1, (ce - cs).days + 1)
                    pe = cs - timedelta(days=1)
                    ps = pe - timedelta(days=span - 1)
                    if len(rows) == 1 and "label" not in rows[0]:
                        curr_val = _to_float(rows[0].get("value"))
                    else:
                        curr_val = _scalar_query(code, cs, ce, currency, filters, today, branches)
                else:
                    ce = today
                    cs = today - timedelta(days=29)
                    pe = cs - timedelta(days=1)
                    ps = pe - timedelta(days=29)
                    curr_val = _scalar_query(code, cs, ce, currency, filters, today, branches)

                prev_val = _scalar_query(code, ps, pe, currency, filters, today, branches)
                if curr_val is None or prev_val is None:
                    return None

        delta = curr_val - prev_val
        pct_change = ((delta / abs(prev_val)) * 100.0) if abs(prev_val) > 1e-9 else (100.0 if abs(delta) > 1e-9 else 0.0)
        direction = "up" if delta > 1e-9 else ("down" if delta < -1e-9 else "flat")

        if m.unit == "%":
            if abs(delta) >= 1.5 or abs(pct_change) >= 15.0:
                severity = "high"
            elif abs(delta) >= 0.6 or abs(pct_change) >= 8.0:
                severity = "medium"
            else:
                severity = "normal"
            change_text = f"{delta:+.2f}pp（{pct_change:+.1f}%）"
        else:
            if abs(pct_change) >= 18.0:
                severity = "high"
            elif abs(pct_change) >= 8.0:
                severity = "medium"
            else:
                severity = "normal"
            change_text = f"{pct_change:+.1f}%"

        if severity == "high":
            verb = "显著冲高" if direction == "up" else "显著下滑"
            headline = f"检测到「{m.name}」较上期{verb} {change_text}（{_fmt_num(prev_val, m.unit)} → {_fmt_num(curr_val, m.unit)}），建议启动多智能体深度归因"
        elif severity == "medium":
            verb = "温和上升" if direction == "up" else "小幅回落"
            headline = f"「{m.name}」较上期{verb} {change_text}（{_fmt_num(prev_val, m.unit)} → {_fmt_num(curr_val, m.unit)}），可一键核查结构与因果变化"
        else:
            headline = f"「{m.name}」整体运行平稳（较上期 {change_text}），支持一键进入归因视图复核细分结构"

        return {
            "detected": severity in ("high", "medium"),
            "severity": severity,
            "direction": direction,
            "compare_type": compare_type,
            "metric_code": m.code,
            "metric_name": m.name,
            "unit": m.unit,
            "current_value": round(curr_val, 2),
            "baseline_value": round(prev_val, 2),
            "delta": round(delta, 2),
            "pct_change": round(pct_change, 2),
            "period_label": f"{cs.isoformat()} ~ {ce.isoformat()} 对比 {ps.isoformat()} ~ {pe.isoformat()}",
            "headline": headline,
            "context": {
                "metric": m.code,
                "start": cs.isoformat(),
                "end": ce.isoformat(),
                "baseline_start": ps.isoformat(),
                "baseline_end": pe.isoformat(),
                "currency": currency,
                "filters": filters,
                "question": f"请归因分析 {cs.isoformat()} 至 {ce.isoformat()}「{m.name}」较上期波动的核心原因",
            },
        }
    except Exception as exc:
        logger.debug("anomaly_baseline skipped: %s", exc)
        return None
