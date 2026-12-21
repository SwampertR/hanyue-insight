"""FastAPI router for Multi-Agent Anomaly Attribution (SSE streaming, presets, cache, IP rate-limit, RBAC guard)."""
from __future__ import annotations

import asyncio
import json
import queue
import threading
import time
from collections import defaultdict, deque
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from .anomaly_agents import (
    ANOMALY_PRESETS,
    LANGGRAPH_AVAILABLE,
    MAX_AGENT_QUERIES,
    PRESET_BY_ID,
    public_agent_routing,
    run_anomaly_pipeline,
)
from .anomaly_baseline import anomaly_db_name
from .auth import current_account

router = APIRouter(prefix="/api/anomaly", tags=["anomaly"])

# ---------- Public Protection: IP Sliding-Window Rate Limit + Preset Result Cache ----------

_RATE_LOCK = threading.Lock()
_IP_HITS: dict[str, deque[float]] = defaultdict(deque)
_RATE_WINDOW_SEC = 60.0
_RATE_LIMIT_ADMIN = 30
_RATE_LIMIT_PUBLIC = 12

_CACHE_LOCK = threading.Lock()
_PRESET_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_CACHE_TTL_SEC = 600.0


def _optional_account(request: Request) -> dict[str, Any] | None:
    try:
        return current_account(request)
    except HTTPException:
        return None


def _client_ip(request: Request) -> str:
    fwd = request.headers.get("x-forwarded-for", "").split(",")[0].strip()
    return fwd or (request.client.host if request.client else "127.0.0.1")


def _check_rate_limit(ip: str, is_admin: bool) -> None:
    now = time.monotonic()
    limit = _RATE_LIMIT_ADMIN if is_admin else _RATE_LIMIT_PUBLIC
    with _RATE_LOCK:
        dq = _IP_HITS[ip]
        while dq and now - dq[0] > _RATE_WINDOW_SEC:
            dq.popleft()
        if len(dq) >= limit:
            raise HTTPException(
                429,
                detail={
                    "type": "rate_limited",
                    "message": f"归因分析请求过于频繁（每分钟限 {limit} 次），请稍候重试。",
                },
            )
        dq.append(now)


def _sse(event_name: str, data: Any) -> str:
    return f"event: {event_name}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


class AnomalyAnalyzeRequest(BaseModel):
    question: str = Field(default="", max_length=500)
    preset_id: str | None = None
    metric: str | None = None
    start: str | None = None
    end: str | None = None
    baseline_start: str | None = None
    baseline_end: str | None = None
    currency: str = "CNY"
    filters: dict[str, str] = Field(default_factory=dict)
    allow_2027: bool = False
    use_llm: bool = True


@router.get("/presets")
def get_anomaly_presets(request: Request):
    account = _optional_account(request)
    is_admin = bool(account and account.get("role") == "admin")
    return {
        "presets": ANOMALY_PRESETS,
        "agents": public_agent_routing(),
        "orchestrator": "langgraph" if LANGGRAPH_AVAILABLE else "python_stategraph",
        "warehouse": anomaly_db_name() or "primary",
        "max_queries_per_run": MAX_AGENT_QUERIES,
        "can_use_live_llm": is_admin,
        "cached_preset_ids": [k for k, (ts, _) in _PRESET_CACHE.items() if time.monotonic() - ts < _CACHE_TTL_SEC],
    }


@router.post("/analyze/stream")
async def analyze_anomaly_stream(body: AnomalyAnalyzeRequest, request: Request):
    account = _optional_account(request)
    is_admin = bool(account and account.get("role") == "admin")
    _check_rate_limit(_client_ip(request), is_admin)

    # Token protection: non-admin / guest users run deterministic 0-Token engine (and preset cache),
    # while admin unlocks live heterogeneous LLM multi-agent reasoning.
    effective_use_llm = bool(body.use_llm and is_admin)

    # Non-admin free-text custom questions without preset or structured metric jump are still served
    # via the deterministic 0-Token multi-agent engine (SQL-grounded, zero LLM cost!).
    cache_key = f"{body.preset_id}:{int(effective_use_llm)}" if (body.preset_id and body.preset_id in PRESET_BY_ID and not body.filters) else None

    from .main import get_branch_catalog
    branches = await asyncio.to_thread(get_branch_catalog)

    async def event_stream():
        # Fast replay from preset cache (zero DB & zero Token cost on repeated clicks)
        if cache_key:
            with _CACHE_LOCK:
                entry = _PRESET_CACHE.get(cache_key)
                if entry and time.monotonic() - entry[0] < _CACHE_TTL_SEC:
                    cached = dict(entry[1])
                    cached["cached"] = True
                    for ag in cached.get("agents") or []:
                        yield _sse("agent_done", ag)
                    yield _sse("final", cached)
                    return

        q_events: queue.Queue[tuple[str, Any] | None] = queue.Queue()
        result_box: dict[str, Any] = {}
        error_box: dict[str, str] = {}

        def emit_cb(ev_name: str, payload: dict[str, Any]) -> None:
            q_events.put((ev_name, payload))

        def worker() -> None:
            try:
                res = run_anomaly_pipeline(
                    question=body.question,
                    preset_id=body.preset_id,
                    metric_code=body.metric,
                    start_date=body.start,
                    end_date=body.end,
                    baseline_start=body.baseline_start,
                    baseline_end=body.baseline_end,
                    currency=body.currency,
                    filters=body.filters,
                    allow_2027=body.allow_2027,
                    use_llm=effective_use_llm,
                    branches=branches,
                    emit=emit_cb,
                )
                res["cached"] = False
                res["token_guard_note"] = (
                    "已启用管理员多智能体大模型协同分析"
                    if effective_use_llm
                    else "当前以「0 Token 确定性多智能体引擎」执行真实只读 SQL 下钻与核验（管理员登录可解锁异构大模型协同）"
                )
                result_box["data"] = res
                if cache_key:
                    with _CACHE_LOCK:
                        _PRESET_CACHE[cache_key] = (time.monotonic(), res)
            except Exception as exc:
                error_box["message"] = str(exc) or "异动归因分析失败，请重试。"
            finally:
                q_events.put(None)

        thread = threading.Thread(target=worker, daemon=True)
        thread.start()

        while True:
            item = await asyncio.to_thread(q_events.get)
            if item is None:
                break
            ev_name, payload = item
            yield _sse(ev_name, payload)

        if "message" in error_box:
            yield _sse("failure", {"message": error_box["message"]})
        elif "data" in result_box:
            yield _sse("final", result_box["data"])

    from fastapi.responses import StreamingResponse
    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
    )
