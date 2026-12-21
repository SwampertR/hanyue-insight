"""Independent MySQL Governance & Auth Database Layer (`finance_gov`).

Keeps the core banking business database (`finance_qa`, 92 tables) strictly
read-only (`finance_qa_ro`), while storing all middle-platform metadata,
accounts, RBAC, YAML versions, audit logs, and KMP Knowledge Groups/Units
in a dedicated read-write MySQL database (`finance_gov`, user `finance_gov_rw`).
"""
from __future__ import annotations

import logging
import os
import re
import sqlite3
import threading
from datetime import date, datetime
from decimal import Decimal
from typing import Any, Iterable

try:
    import pymysql
    import pymysql.cursors
    import pymysql.err

    DBIntegrityError: tuple[type[BaseException], ...] = (sqlite3.IntegrityError, pymysql.err.IntegrityError)
except ImportError:  # pragma: no cover - local unit test without pymysql
    pymysql = None  # type: ignore[assignment]
    DBIntegrityError = (sqlite3.IntegrityError,)

logger = logging.getLogger("finance_qa.gov_mysql")

_SCHEMA_LOCK = threading.Lock()
_SCHEMA_INITIALIZED = False


def is_gov_mysql_enabled() -> bool:
    return bool(os.getenv("GOV_DB_NAME", "").strip() and os.getenv("GOV_DB_USER", "").strip() and pymysql is not None)


def gov_mysql_config() -> dict[str, Any]:
    return {
        "host": os.getenv("GOV_DB_HOST", os.getenv("DB_HOST", "127.0.0.1")),
        "port": int(os.getenv("GOV_DB_PORT", os.getenv("DB_PORT", "3306"))),
        "user": os.getenv("GOV_DB_USER", "finance_gov_rw"),
        "password": os.getenv("GOV_DB_PASSWORD", ""),
        "database": os.getenv("GOV_DB_NAME", "finance_gov"),
        "charset": "utf8mb4",
        "connect_timeout": 5,
        "read_timeout": 15,
        "write_timeout": 15,
        "autocommit": False,
    }


def _normalize_value(val: Any) -> Any:
    if isinstance(val, datetime):
        return val.strftime("%Y-%m-%d %H:%M:%S")
    if isinstance(val, date):
        return val.isoformat()
    if isinstance(val, Decimal):
        return float(val)
    return val


class DualRow(dict):
    """Row object compatible with both sqlite3.Row (`row[0]`, `row['col']`) and `dict(row)`."""

    __slots__ = ("_values",)

    def __init__(self, columns: list[str], raw_row: dict[str, Any] | tuple[Any, ...]):
        if isinstance(raw_row, dict):
            norm = {k: _normalize_value(v) for k, v in raw_row.items()}
            super().__init__(norm)
            self._values = tuple(norm.values())
        else:
            vals = tuple(_normalize_value(v) for v in raw_row)
            super().__init__(zip(columns, vals))
            self._values = vals

    def __getitem__(self, key: Any) -> Any:
        if isinstance(key, int):
            return self._values[key]
        return super().__getitem__(key)


_RE_INSERT_OR_IGNORE = re.compile(r"\bINSERT\s+OR\s+IGNORE\s+INTO\b", re.IGNORECASE)
_RE_INSERT_OR_REPLACE = re.compile(r"\bINSERT\s+OR\s+REPLACE\s+INTO\b", re.IGNORECASE)
_RE_ON_CONFLICT = re.compile(r"\bON\s+CONFLICT\s*\([^)]+\)\s+DO\s+UPDATE\s+SET\b", re.IGNORECASE)
_RE_EXCLUDED = re.compile(r"\bexcluded\.([A-Za-z_][A-Za-z0-9_]*)", re.IGNORECASE)


def translate_sql_for_mysql(sql: str, has_params: bool) -> str:
    """Translate SQLite-style placeholders & upsert syntax into MySQL 8.0 SQL safely."""
    s = _RE_INSERT_OR_IGNORE.sub("INSERT IGNORE INTO", sql)
    s = _RE_INSERT_OR_REPLACE.sub("REPLACE INTO", s)
    s = _RE_ON_CONFLICT.sub("ON DUPLICATE KEY UPDATE", s)
    s = _RE_EXCLUDED.sub(r"VALUES(\1)", s)
    s = re.sub(r"\bMAX\s*\(([^()]+,[^()]+)\)", r"GREATEST(\1)", s, flags=re.I)
    s = re.sub(r"\bMIN\s*\(([^()]+,[^()]+)\)", r"LEAST(\1)", s, flags=re.I)

    # Replace `?` outside single-quoted string literals with `%s` (and escape literal `%` when params exist)
    out: list[str] = []
    in_single = False
    i = 0
    n = len(s)
    while i < n:
        ch = s[i]
        if ch == "'":
            out.append(ch)
            if in_single and i + 1 < n and s[i + 1] == "'":
                out.append("'")
                i += 2
                continue
            in_single = not in_single
            i += 1
            continue
        if not in_single and ch == "?":
            out.append("%s")
            i += 1
            continue
        if has_params and ch == "%":
            out.append("%%")
            i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


class MySQLCompatCursor:
    def __init__(self, rows: list[DualRow], rowcount: int, lastrowid: int | None):
        self._rows = rows
        self._idx = 0
        self.rowcount = rowcount
        self.lastrowid = lastrowid

    def fetchone(self) -> DualRow | None:
        if self._idx < len(self._rows):
            row = self._rows[self._idx]
            self._idx += 1
            return row
        return None

    def fetchall(self) -> list[DualRow]:
        rest = self._rows[self._idx :]
        self._idx = len(self._rows)
        return rest

    def __iter__(self):
        return iter(self.fetchall())


class MySQLCompatConn:
    """Drop-in replacement for sqlite3.Connection backed by MySQL `finance_gov`."""

    def __init__(self, raw_conn: Any):
        self._conn = raw_conn

    def execute(self, sql: str, params: Iterable[Any] | None = None) -> MySQLCompatCursor:
        stripped = sql.strip()
        if stripped.upper().startswith("PRAGMA"):
            return MySQLCompatCursor([], 0, None)
        p_tuple = tuple(params) if params is not None else ()
        translated = translate_sql_for_mysql(sql, has_params=bool(p_tuple))
        with self._conn.cursor() as cur:
            if p_tuple:
                cur.execute(translated, p_tuple)
            else:
                cur.execute(translated)
            desc = cur.description
            if desc:
                cols = [d[0] for d in desc]
                fetched = cur.fetchall()
                rows = [DualRow(cols, r) for r in fetched]
            else:
                rows = []
            return MySQLCompatCursor(rows, cur.rowcount, cur.lastrowid)

    def executescript(self, _sql_script: str) -> None:
        # All 22 tables are provisioned via native MySQL DDL in init_gov_mysql_schema().
        init_gov_mysql_schema(self._conn)

    def commit(self) -> None:
        self._conn.commit()

    def rollback(self) -> None:
        self._conn.rollback()

    def close(self) -> None:
        try:
            self._conn.close()
        except Exception:
            pass

    def __enter__(self) -> "MySQLCompatConn":
        return self

    def __exit__(self, exc_type, exc_val, exc_tb) -> None:
        if exc_type is not None:
            self.rollback()
        else:
            self.commit()


MYSQL_TABLES_DDL: list[str] = [
    """CREATE TABLE IF NOT EXISTS accounts (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        phone VARCHAR(32) UNIQUE,
        username VARCHAR(64) UNIQUE,
        password_hash VARCHAR(255),
        status VARCHAR(32) NOT NULL DEFAULT 'active',
        role VARCHAR(32) NOT NULL DEFAULT 'viewer',
        branch VARCHAR(128),
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        auth_version INT NOT NULL DEFAULT 0
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS account_audit (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        actor_id INT NOT NULL,
        account_id INT NOT NULL,
        status VARCHAR(32) NOT NULL,
        role VARCHAR(32) NOT NULL,
        branch VARCHAR(128),
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS permission_groups (
        code VARCHAR(64) NOT NULL PRIMARY KEY,
        name VARCHAR(128) NOT NULL,
        description VARCHAR(1000) NOT NULL DEFAULT '',
        table_patterns TEXT NOT NULL,
        permissions TEXT NOT NULL,
        is_system TINYINT NOT NULL DEFAULT 0,
        updated_at VARCHAR(32) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS user_groups (
        username VARCHAR(64) NOT NULL,
        group_code VARCHAR(64) NOT NULL,
        granted_by VARCHAR(64) NOT NULL DEFAULT 'system',
        granted_at VARCHAR(32) NOT NULL,
        PRIMARY KEY (username, group_code)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS user_table_grants (
        username VARCHAR(64) NOT NULL,
        table_name VARCHAR(128) NOT NULL,
        granted_by VARCHAR(64) NOT NULL,
        granted_at VARCHAR(32) NOT NULL,
        PRIMARY KEY (username, table_name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS permission_requests (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        username VARCHAR(64) NOT NULL,
        target_type VARCHAR(32) NOT NULL,
        target_value VARCHAR(191) NOT NULL,
        reason VARCHAR(500) NOT NULL DEFAULT '',
        status VARCHAR(32) NOT NULL DEFAULT 'pending',
        reviewer VARCHAR(64),
        review_note TEXT,
        created_at VARCHAR(32) NOT NULL,
        reviewed_at VARCHAR(32)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS knowledge_bases (
        code VARCHAR(64) NOT NULL PRIMARY KEY,
        name VARCHAR(191) NOT NULL,
        description VARCHAR(1000) NOT NULL DEFAULT '',
        owner_group VARCHAR(64) NOT NULL DEFAULT 'super_admin',
        yaml_content LONGTEXT NOT NULL,
        table_count INT NOT NULL DEFAULT 0,
        metric_count INT NOT NULL DEFAULT 0,
        status VARCHAR(32) NOT NULL DEFAULT 'active',
        deployed_by VARCHAR(64) NOT NULL DEFAULT 'system',
        deployed_at VARCHAR(32) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS table_overrides (
        table_name VARCHAR(128) NOT NULL PRIMARY KEY,
        display_name VARCHAR(191) NOT NULL DEFAULT '',
        description VARCHAR(1000) NOT NULL DEFAULT '',
        domain VARCHAR(64) NOT NULL DEFAULT '综合金融',
        owner_group VARCHAR(64) NOT NULL DEFAULT 'trial_readonly',
        kb_code VARCHAR(64) NOT NULL DEFAULT 'finance_core',
        column_overrides LONGTEXT NOT NULL,
        updated_by VARCHAR(64) NOT NULL DEFAULT 'system',
        updated_at VARCHAR(32) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS custom_metrics (
        code VARCHAR(128) NOT NULL PRIMARY KEY,
        name VARCHAR(191) NOT NULL,
        aliases TEXT NOT NULL,
        source_table VARCHAR(128) NOT NULL,
        expression TEXT NOT NULL,
        time_field VARCHAR(128) NOT NULL,
        unit VARCHAR(32) NOT NULL DEFAULT '笔',
        where_clause TEXT NOT NULL,
        snapshot TINYINT NOT NULL DEFAULT 0,
        note VARCHAR(500) NOT NULL DEFAULT '',
        kb_code VARCHAR(64) NOT NULL DEFAULT 'finance_core',
        updated_by VARCHAR(64) NOT NULL DEFAULT 'system',
        updated_at VARCHAR(32) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS faq_items (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        question VARCHAR(255) NOT NULL UNIQUE,
        metric_code VARCHAR(128) NOT NULL DEFAULT '',
        category VARCHAR(64) NOT NULL DEFAULT '常用问数',
        hit_count INT NOT NULL DEFAULT 0,
        pinned TINYINT NOT NULL DEFAULT 0,
        enabled TINYINT NOT NULL DEFAULT 1,
        created_by VARCHAR(64) NOT NULL DEFAULT 'system',
        updated_at VARCHAR(32) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS query_logs (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        trace_id VARCHAR(64) NOT NULL,
        username VARCHAR(64) NOT NULL DEFAULT 'guest',
        question TEXT NOT NULL,
        intent_type VARCHAR(64) NOT NULL,
        metric_code VARCHAR(128) NOT NULL DEFAULT '',
        sql_text LONGTEXT NOT NULL,
        sql_valid TINYINT NOT NULL DEFAULT 1,
        elapsed_ms DOUBLE NOT NULL DEFAULT 0,
        error_message VARCHAR(500) NOT NULL DEFAULT '',
        pipeline_steps LONGTEXT,
        created_at VARCHAR(32) NOT NULL,
        KEY idx_qlogs_created (created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS query_feedback (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        trace_id VARCHAR(64) NOT NULL,
        username VARCHAR(64) NOT NULL,
        question TEXT NOT NULL,
        metric_code VARCHAR(128) NOT NULL DEFAULT '',
        helpful TINYINT NOT NULL,
        tags TEXT NOT NULL,
        comment VARCHAR(500) NOT NULL DEFAULT '',
        created_at VARCHAR(32) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS eval_cases (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(191) NOT NULL,
        question VARCHAR(255) NOT NULL UNIQUE,
        expected_type VARCHAR(32) NOT NULL,
        expected_metric VARCHAR(128) NOT NULL DEFAULT '',
        category VARCHAR(64) NOT NULL DEFAULT '信贷风控',
        enabled TINYINT NOT NULL DEFAULT 1,
        created_at VARCHAR(32) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS eval_runs (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        triggered_by VARCHAR(64) NOT NULL,
        total_cases INT NOT NULL,
        passed_cases INT NOT NULL,
        sql_accuracy DOUBLE NOT NULL,
        overall_score DOUBLE NOT NULL,
        avg_ms DOUBLE NOT NULL,
        details LONGTEXT NOT NULL,
        created_at VARCHAR(32) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS scheduled_jobs (
        code VARCHAR(64) NOT NULL PRIMARY KEY,
        name VARCHAR(191) NOT NULL,
        description VARCHAR(1000) NOT NULL DEFAULT '',
        interval_minutes INT NOT NULL DEFAULT 60,
        enabled TINYINT NOT NULL DEFAULT 1,
        last_run_at VARCHAR(32),
        last_status VARCHAR(32) NOT NULL DEFAULT 'idle',
        last_message VARCHAR(500) NOT NULL DEFAULT '尚未执行',
        run_count INT NOT NULL DEFAULT 0
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS job_runs (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        job_code VARCHAR(64) NOT NULL,
        triggered_by VARCHAR(64) NOT NULL,
        status VARCHAR(32) NOT NULL,
        duration_ms DOUBLE NOT NULL,
        message TEXT NOT NULL,
        created_at VARCHAR(32) NOT NULL,
        KEY idx_jruns_code_id (job_code, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS kb_versions (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        kb_code VARCHAR(64) NOT NULL,
        kb_name VARCHAR(191) NOT NULL,
        version_no INT NOT NULL,
        yaml_content LONGTEXT NOT NULL,
        summary VARCHAR(500) NOT NULL DEFAULT '',
        table_count INT NOT NULL DEFAULT 0,
        metric_count INT NOT NULL DEFAULT 0,
        deployed_by VARCHAR(64) NOT NULL,
        deployed_at VARCHAR(32) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS masking_rules (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        table_name VARCHAR(128) NOT NULL,
        column_name VARCHAR(128) NOT NULL,
        rule_type VARCHAR(64) NOT NULL,
        exempt_groups TEXT NOT NULL,
        sample_raw VARCHAR(255) NOT NULL DEFAULT '',
        description VARCHAR(1000) NOT NULL DEFAULT '',
        enabled TINYINT NOT NULL DEFAULT 1,
        updated_by VARCHAR(64) NOT NULL DEFAULT 'system',
        updated_at VARCHAR(32) NOT NULL,
        UNIQUE KEY uk_mask_tbl_col (table_name, column_name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS governance_audit_logs (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        actor VARCHAR(64) NOT NULL,
        action VARCHAR(64) NOT NULL,
        target VARCHAR(255) NOT NULL,
        detail VARCHAR(1000) NOT NULL DEFAULT '',
        created_at VARCHAR(32) NOT NULL,
        KEY idx_gaudit_id (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS knowledge_gap_items (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        question VARCHAR(255) NOT NULL UNIQUE,
        cluster_name VARCHAR(128) NOT NULL,
        domain VARCHAR(64) NOT NULL DEFAULT '综合金融',
        signal_count INT NOT NULL DEFAULT 1,
        reason VARCHAR(500) NOT NULL DEFAULT '',
        status VARCHAR(32) NOT NULL DEFAULT 'open',
        resolved_action VARCHAR(128) NOT NULL DEFAULT '',
        created_at VARCHAR(32) NOT NULL,
        updated_at VARCHAR(32) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS kb_groups (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        group_name VARCHAR(191) NOT NULL UNIQUE,
        group_desc VARCHAR(500) NOT NULL DEFAULT '',
        domain_code VARCHAR(32) NOT NULL DEFAULT 'finance',
        is_default TINYINT NOT NULL DEFAULT 0,
        owner_group VARCHAR(64) NOT NULL DEFAULT 'trial_readonly',
        visibility VARCHAR(32) NOT NULL DEFAULT 'public',
        created_by VARCHAR(64) NOT NULL DEFAULT 'yuehan',
        created_at VARCHAR(32) NOT NULL,
        updated_at VARCHAR(32) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
    """CREATE TABLE IF NOT EXISTS kb_units (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        document_id VARCHAR(255) NOT NULL UNIQUE,
        group_id INT NOT NULL,
        unit_name VARCHAR(255) NOT NULL,
        original_file_name VARCHAR(255) NOT NULL DEFAULT '',
        file_type VARCHAR(32) NOT NULL DEFAULT 'md',
        file_sha256 VARCHAR(128) NOT NULL DEFAULT '',
        chunk_count INT NOT NULL DEFAULT 0,
        total_text_length INT NOT NULL DEFAULT 0,
        status VARCHAR(32) NOT NULL DEFAULT 'active',
        tags TEXT NOT NULL,
        created_by VARCHAR(64) NOT NULL DEFAULT 'yuehan',
        created_at VARCHAR(32) NOT NULL,
        updated_at VARCHAR(32) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci""",
]


def init_gov_mysql_schema(raw_conn: Any | None = None) -> None:
    global _SCHEMA_INITIALIZED
    if _SCHEMA_INITIALIZED:
        return
    with _SCHEMA_LOCK:
        if _SCHEMA_INITIALIZED:
            return
        own_conn = raw_conn is None
        conn = pymysql.connect(**gov_mysql_config()) if own_conn else raw_conn
        try:
            with conn.cursor() as cur:
                for ddl in MYSQL_TABLES_DDL:
                    cur.execute(ddl)
                cur.execute(
                    "SELECT COUNT(*) FROM information_schema.COLUMNS "
                    "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'kb_groups' AND COLUMN_NAME = 'domain_code'"
                )
                row = cur.fetchone()
                has_col = (row[0] if isinstance(row, (list, tuple)) else next(iter(row.values()))) if row else 0
                if not has_col:
                    cur.execute(
                        "ALTER TABLE kb_groups ADD COLUMN domain_code VARCHAR(32) NOT NULL DEFAULT 'finance' AFTER group_desc"
                    )
                cur.execute(
                    "SELECT COUNT(*) FROM information_schema.COLUMNS "
                    "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'query_logs' AND COLUMN_NAME = 'pipeline_steps'"
                )
                row_ps = cur.fetchone()
                has_ps = (row_ps[0] if isinstance(row_ps, (list, tuple)) else next(iter(row_ps.values()))) if row_ps else 0
                if not has_ps:
                    cur.execute("ALTER TABLE query_logs ADD COLUMN pipeline_steps LONGTEXT AFTER error_message")
            conn.commit()
            _SCHEMA_INITIALIZED = True
            logger.info("Initialized MySQL finance_gov schema (22 tables ready)")
        finally:
            if own_conn:
                conn.close()


def open_gov_mysql() -> MySQLCompatConn:
    if pymysql is None:
        raise RuntimeError("pymysql is required for finance_gov MySQL backend")
    raw = pymysql.connect(**gov_mysql_config())
    init_gov_mysql_schema(raw)
    return MySQLCompatConn(raw)
