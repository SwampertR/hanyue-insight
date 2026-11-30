"""Read-only database execution layer supporting MySQL and SQLite demo mode."""
from __future__ import annotations

import sqlite3
from contextlib import closing
from typing import Any

from . import settings


def _normalize_sqlite_sql(sql: str) -> str:
    return sql.replace("%s", "?")


def _execute_mysql(sql: str, params: tuple[Any, ...] | list[Any] | None = None) -> list[dict[str, Any]]:
    import pymysql
    from pymysql.cursors import DictCursor

    conn = pymysql.connect(
        host=settings.DB_HOST,
        port=settings.DB_PORT,
        user=settings.DB_USER,
        password=settings.DB_PASSWORD,
        database=settings.DB_NAME,
        charset="utf8mb4",
        cursorclass=DictCursor,
        connect_timeout=5,
        read_timeout=max(5, settings.MYSQL_QUERY_TIMEOUT_MS // 1000 + 2),
        autocommit=False,
    )
    try:
        with conn.cursor() as cur:
            cur.execute("SET SESSION TRANSACTION READ ONLY")
            cur.execute("START TRANSACTION READ ONLY")
            try:
                cur.execute(f"SET SESSION max_execution_time = {int(settings.MYSQL_QUERY_TIMEOUT_MS)}")
            except Exception:
                pass
            cur.execute(sql, tuple(params) if params else ())
            rows = list(cur.fetchall() or [])
        conn.rollback()
        return rows
    finally:
        conn.close()


def _execute_sqlite(sql: str, params: tuple[Any, ...] | list[Any] | None = None) -> list[dict[str, Any]]:
    settings.SQLITE_PATH.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(str(settings.SQLITE_PATH), timeout=5)) as conn:
        conn.row_factory = sqlite3.Row
        cur = conn.execute(_normalize_sqlite_sql(sql), tuple(params) if params else ())
        return [dict(row) for row in cur.fetchall()]


def execute(sql: str, params: tuple[Any, ...] | list[Any] | None = None) -> list[dict[str, Any]]:
    """Execute a validated read-only SQL query against the configured backend."""
    if settings.DATA_BACKEND == "mysql":
        return _execute_mysql(sql, params)
    return _execute_sqlite(sql, params)
