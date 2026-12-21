"""Read-only database execution layer supporting MySQL and SQLite demo mode."""
from __future__ import annotations

import contextvars
import sqlite3
from contextlib import closing, contextmanager
from typing import Any

from . import settings

_DB_OVERRIDE: contextvars.ContextVar[str | None] = contextvars.ContextVar("finance_qa_db_override", default=None)


@contextmanager
def use_database(db_name: str | None):
    """Temporarily route read-only MySQL queries to an alternate isolated schema (e.g. finance_qa_2027)."""
    token = _DB_OVERRIDE.set(db_name.strip() if db_name else None)
    try:
        yield
    finally:
        _DB_OVERRIDE.reset(token)


def current_database_name() -> str:
    override = _DB_OVERRIDE.get()
    if override:
        return override
    if hasattr(settings, "mysql_config"):
        return str(settings.mysql_config().get("database", "finance_qa"))
    return str(getattr(settings, "DB_NAME", "finance_qa"))


def _normalize_sqlite_sql(sql: str) -> str:
    return sql.replace("%s", "?")


def _normalize_mysql_sql(sql: str) -> str:
    return sql.replace("?", "%s")


def _mysql_connect_kwargs() -> dict[str, Any]:
    if hasattr(settings, "mysql_config"):
        cfg = dict(settings.mysql_config())
    else:
        cfg = {
            "host": settings.DB_HOST,
            "port": settings.DB_PORT,
            "user": settings.DB_USER,
            "password": settings.DB_PASSWORD,
            "database": settings.DB_NAME,
            "charset": "utf8mb4",
            "connect_timeout": 5,
            "read_timeout": max(5, settings.MYSQL_QUERY_TIMEOUT_MS // 1000 + 2),
        }
    override = _DB_OVERRIDE.get()
    if override:
        cfg["database"] = override
    return cfg


def _execute_mysql(sql: str, params: tuple[Any, ...] | list[Any] | None = None) -> list[dict[str, Any]]:
    import pymysql
    from pymysql.cursors import DictCursor

    cfg = _mysql_connect_kwargs()
    timeout_ms = int(getattr(settings, "MYSQL_QUERY_TIMEOUT_MS", 5000))
    conn = pymysql.connect(
        **cfg,
        cursorclass=DictCursor,
        autocommit=False,
    )
    try:
        with conn.cursor() as cur:
            cur.execute("SET SESSION TRANSACTION READ ONLY")
            cur.execute("START TRANSACTION READ ONLY")
            try:
                cur.execute(f"SET SESSION max_execution_time = {timeout_ms}")
            except Exception:
                pass
            cur.execute(_normalize_mysql_sql(sql), tuple(params) if params else ())
            rows = list(cur.fetchall() or [])
        conn.rollback()
        return rows
    finally:
        conn.close()


def _execute_sqlite(sql: str, params: tuple[Any, ...] | list[Any] | None = None) -> list[dict[str, Any]]:
    sqlite_path = getattr(settings, "SQLITE_PATH", getattr(settings, "DEMO_DB", None))
    if sqlite_path is None:
        raise RuntimeError("SQLite path is not configured")
    sqlite_path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(str(sqlite_path), timeout=5)) as conn:
        conn.row_factory = sqlite3.Row
        cur = conn.execute(_normalize_sqlite_sql(sql), tuple(params) if params else ())
        return [dict(row) for row in cur.fetchall()]


def execute(sql: str, params: tuple[Any, ...] | list[Any] | None = None) -> list[dict[str, Any]]:
    """Execute a validated read-only SQL query against the configured backend."""
    if settings.DATA_BACKEND == "mysql":
        return _execute_mysql(sql, params)
    return _execute_sqlite(sql, params)
