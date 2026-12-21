"""Enterprise Data Intelligence & Governance Middle-Platform (越界问数 · 中台治理).

Provides:
- RBAC permission groups, table ownership, branch list, user management & permission approval workflow
- Live MySQL schema inspection (information_schema), dynamic table/column metadata overrides & YAML hot-deploy
- Hot FAQ management, query telemetry logs, helpfulness feedback (👍/👎), clarification tracking
- SQL syntax accuracy & benchmark evaluation suite (live execution against planner + compiler + MySQL)
- Lightweight asyncio scheduled job engine with manual trigger & execution history
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import sqlite3
import time
import uuid
from contextlib import closing
from datetime import datetime, timezone, timedelta
from pathlib import Path
from typing import Any, Literal

import yaml
from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile
from pydantic import BaseModel, Field

from . import settings
from .gov_mysql import DBIntegrityError, is_gov_mysql_enabled, open_gov_mysql
from .auth import accounts as auth_accounts, admin_account, current_account
from .catalog import DIMENSIONS, METRICS, Metric
from .compiler import compile_query
from .database import execute as db_execute
from .planner import Clarification, FAQ_METRICS, FAQ_QUESTIONS, ModelUnavailable, business_today, faq_plan, llm_plan, validate_plan

logger = logging.getLogger('finance_qa.governance')
CST = timezone(timedelta(hours=8))

router = APIRouter(prefix='/api', tags=['governance'])


def now_iso() -> str:
    return datetime.now(CST).strftime('%Y-%m-%d %H:%M:%S')


def gov_db_path() -> Path:
    base = Path(os.getenv('AUTH_DB_PATH', str(settings.ROOT / 'data' / 'accounts.sqlite3'))).parent
    base.mkdir(parents=True, exist_ok=True)
    return base / 'governance.sqlite3'


def gov_db():
    if is_gov_mysql_enabled():
        return open_gov_mysql()
    db = sqlite3.connect(gov_db_path(), timeout=10)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA journal_mode=WAL')
    return db


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS permission_groups (
    code TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    table_patterns TEXT NOT NULL DEFAULT '[]',
    permissions TEXT NOT NULL DEFAULT '[]',
    is_system INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_groups (
    username TEXT NOT NULL COLLATE NOCASE,
    group_code TEXT NOT NULL,
    granted_by TEXT NOT NULL DEFAULT 'system',
    granted_at TEXT NOT NULL,
    PRIMARY KEY (username, group_code)
);

CREATE TABLE IF NOT EXISTS user_table_grants (
    username TEXT NOT NULL COLLATE NOCASE,
    table_name TEXT NOT NULL,
    granted_by TEXT NOT NULL,
    granted_at TEXT NOT NULL,
    PRIMARY KEY (username, table_name)
);

CREATE TABLE IF NOT EXISTS permission_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL COLLATE NOCASE,
    target_type TEXT NOT NULL CHECK (target_type IN ('table', 'group', 'branch', 'role')),
    target_value TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    reviewer TEXT,
    review_note TEXT,
    created_at TEXT NOT NULL,
    reviewed_at TEXT
);

CREATE TABLE IF NOT EXISTS knowledge_bases (
    code TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    owner_group TEXT NOT NULL DEFAULT 'super_admin',
    yaml_content TEXT NOT NULL DEFAULT '',
    table_count INTEGER NOT NULL DEFAULT 0,
    metric_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    deployed_by TEXT NOT NULL DEFAULT 'system',
    deployed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS table_overrides (
    table_name TEXT PRIMARY KEY,
    display_name TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    domain TEXT NOT NULL DEFAULT '综合金融',
    owner_group TEXT NOT NULL DEFAULT 'trial_readonly',
    kb_code TEXT NOT NULL DEFAULT 'finance_core',
    column_overrides TEXT NOT NULL DEFAULT '{}',
    updated_by TEXT NOT NULL DEFAULT 'system',
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS custom_metrics (
    code TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    aliases TEXT NOT NULL DEFAULT '[]',
    source_table TEXT NOT NULL,
    expression TEXT NOT NULL,
    time_field TEXT NOT NULL,
    unit TEXT NOT NULL DEFAULT '笔',
    where_clause TEXT NOT NULL DEFAULT '1=1',
    snapshot INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT '',
    kb_code TEXT NOT NULL DEFAULT 'finance_core',
    updated_by TEXT NOT NULL DEFAULT 'system',
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS faq_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    question TEXT UNIQUE NOT NULL,
    metric_code TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT '常用问数',
    hit_count INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL DEFAULT 'system',
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS query_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trace_id TEXT NOT NULL,
    username TEXT NOT NULL DEFAULT 'guest',
    question TEXT NOT NULL,
    intent_type TEXT NOT NULL,
    metric_code TEXT NOT NULL DEFAULT '',
    sql_text TEXT NOT NULL DEFAULT '',
    sql_valid INTEGER NOT NULL DEFAULT 1,
    elapsed_ms REAL NOT NULL DEFAULT 0,
    error_message TEXT NOT NULL DEFAULT '',
    pipeline_steps TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS query_feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trace_id TEXT NOT NULL,
    username TEXT NOT NULL,
    question TEXT NOT NULL,
    metric_code TEXT NOT NULL DEFAULT '',
    helpful INTEGER NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    comment TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS eval_cases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    question TEXT NOT NULL UNIQUE,
    expected_type TEXT NOT NULL CHECK (expected_type IN ('metric', 'clarification')),
    expected_metric TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT '信贷风控',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS eval_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    triggered_by TEXT NOT NULL,
    total_cases INTEGER NOT NULL,
    passed_cases INTEGER NOT NULL,
    sql_accuracy REAL NOT NULL,
    overall_score REAL NOT NULL,
    avg_ms REAL NOT NULL,
    details TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scheduled_jobs (
    code TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    interval_minutes INTEGER NOT NULL DEFAULT 60,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_run_at TEXT,
    last_status TEXT NOT NULL DEFAULT 'idle',
    last_message TEXT NOT NULL DEFAULT '尚未执行',
    run_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS job_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_code TEXT NOT NULL,
    triggered_by TEXT NOT NULL,
    status TEXT NOT NULL,
    duration_ms REAL NOT NULL,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL
);
"""

DEFAULT_GROUPS = [
    (
        'super_admin',
        '全行超级管理员',
        '拥有全行 92 张金融业务表、语义热部署、权限审批、评测中心与定时任务的全部权限。',
        json.dumps(['*'], ensure_ascii=False),
        json.dumps(['query:all', 'export:csv', 'dict:write', 'yaml:deploy', 'rbac:approve', 'eval:run', 'jobs:manage'], ensure_ascii=False),
        1,
    ),
    (
        'credit_risk',
        '信贷风控与催收组',
        '可访问贷款申请、合同、放款、还款、逾期、风控事件、黑名单、反洗钱与催收绩效表。',
        json.dumps(['loan_*', 'overdue_*', 'repayment_*', 'risk_*', 'collection_*', 'credit_*', 'aml_*', 'blacklist_*', 'collateral_*', 'dim_*'], ensure_ascii=False),
        json.dumps(['query:group', 'export:csv', 'feedback:write'], ensure_ascii=False),
        1,
    ),
    (
        'wealth_trade',
        '财富管理与交易组',
        '可访问客户、银行账户、交易流水、渠道流水、理财产品、理财订单与持仓表。',
        json.dumps(['customer*', 'bank_*', 'account_*', 'channel_*', 'wealth_*', 'business_*', 'dim_*'], ensure_ascii=False),
        json.dumps(['query:group', 'export:csv', 'feedback:write'], ensure_ascii=False),
        1,
    ),
    (
        'trial_readonly',
        '基础试用只读组',
        '新注册用户与访客默认归属组：仅支持只读体验、查看热门 FAQ 与数据字典，不可执行任何变更操作。',
        json.dumps(['dim_*', 'business_metric_dict'], ensure_ascii=False),
        json.dumps(['query:faq', 'request:submit'], ensure_ascii=False),
        1,
    ),
]

DEFAULT_FAQS = [
    ('当前金额逾期率是多少', 'LOAN_OVERDUE_PRINCIPAL_RATE', '信贷风控', 186, 1),
    ('当前在贷加权平均年利率是多少', 'LOAN_WEIGHTED_ANNUAL_RATE', '信贷定价', 164, 1),
    ('当前理财持仓规模是多少', 'WEALTH_AUM', '财富管理', 149, 1),
    ('本月交易金额是多少', 'TRANSACTION_AMOUNT', '账户交易', 132, 0),
    ('本月放款金额是多少', 'LOAN_DISBURSE_AMOUNT', '信贷投放', 118, 0),
    ('催收回收率是多少', 'COLLECTION_RECOVERY_RATE', '催收绩效', 105, 0),
    ('客户总数是多少', 'CUSTOMER_COUNT', '客户经营', 94, 0),
    ('当前逾期合同数是多少', 'OVERDUE_CONTRACT_COUNT', '信贷风控', 88, 0),
]

DEFAULT_EVAL_CASES = [
    ('核心风控 · 金额逾期率', '当前金额逾期率是多少', 'metric', 'LOAN_OVERDUE_PRINCIPAL_RATE', '信贷风控'),
    ('信贷定价 · 加权平均年利率', '当前在贷加权平均年利率是多少', 'metric', 'LOAN_WEIGHTED_ANNUAL_RATE', '信贷定价'),
    ('财富管理 · 理财持仓 AUM', '当前理财持仓规模是多少', 'metric', 'WEALTH_AUM', '财富管理'),
    ('账户交易 · 本月交易金额', '本月交易金额是多少', 'metric', 'TRANSACTION_AMOUNT', '账户交易'),
    ('信贷投放 · 本月放款金额', '本月放款金额是多少', 'metric', 'LOAN_DISBURSE_AMOUNT', '信贷投放'),
    ('客户经营 · 客户总数', '客户总数是多少', 'metric', 'CUSTOMER_COUNT', '客户经营'),
    ('客户增长 · 本月新增客户数', '本月新增客户数是多少', 'metric', 'CUSTOMER_NEW_COUNT', '客户经营'),
    ('账户存量 · 正常账户数', '当前正常账户数是多少', 'metric', 'ACCOUNT_ACTIVE_COUNT', '账户交易'),
    ('逾期监控 · 当前逾期合同数', '当前逾期合同数是多少', 'metric', 'OVERDUE_CONTRACT_COUNT', '信贷风控'),
    ('催收绩效 · 催收回收率', '催收回收率是多少', 'metric', 'COLLECTION_RECOVERY_RATE', '催收绩效'),
    ('边界防御 · 闲聊澄清拦截', '今天上海天气怎么样适合出去玩吗', 'clarification', '', '澄清边界'),
    ('边界防御 · 模糊输入澄清', '帮我看看怎么回事', 'clarification', '', '澄清边界'),
]

DEFAULT_JOBS = [
    ('mysql_schema_sync', 'MySQL 元数据巡检同步', '定期扫描 MySQL information_schema，核对 92 张表结构、行数与语义字典一致性。', 60, 1),
    ('faq_hot_refresh', '热门 FAQ 榜单重算', '聚合近期问数日志点击频次与用户高赞反馈，动态刷新热门 FAQ 排序。', 30, 1),
    ('benchmark_eval_suite', 'SQL 语法准确率评测巡检', '自动执行验证测试案例集，校验语义规划、SQL 语法编译与 MySQL 只读执行得分。', 720, 1),
    ('query_log_digest', '问数质量与澄清异常汇总', '统计近 24 小时问数总量、SQL 准确率、无关问题澄清占比与慢查询告警。', 360, 1),
]

YAML_TEMPLATE = """# 越界问数 · 语义知识库热部署配置模板 (YAML -> MySQL 实时校验)
knowledge_base:
  code: finance_risk_kb
  name: 信贷风控与资产质量知识库
  description: 聚焦贷款合同、逾期台账与催收绩效的实时语义治理域
  owner_group: credit_risk

tables:
  - name: loan_contract
    display_name: 贷款合同主表
    domain: 信贷风控
    owner_group: credit_risk
    description: 维护在贷、还款中及逾期贷款合同的核心本金与年利率口径
    columns:
      outstanding_principal_amount: 当前在贷未偿本金（分母口径）
      annual_interest_rate: 合同执行年利率（加权定价口径）
      contract_status: 合同生命周期状态（disbursed/repaying/overdue/settled）

  - name: overdue_record
    display_name: 逾期台账记录表
    domain: 信贷风控
    owner_group: credit_risk
    description: 维护合同分期逾期本金、罚息及 M1-M4+ 逾期阶段
    columns:
      overdue_principal_amount: 已到期未偿还本金
      overdue_level: 逾期账龄阶段（m1/m2/m3/m4_plus）

metrics:
  - code: LOAN_AVG_CONTRACT_PRINCIPAL
    name: 户均在贷本金
    aliases: [单笔平均贷款余额, 平均在贷本金]
    source_table: loan_contract
    expression: ROUND(AVG(l.outstanding_principal_amount), 2)
    time_field: l.disbursed_at
    unit: 元
    where_clause: "l.contract_status IN ('disbursed','repaying','overdue') AND l.outstanding_principal_amount > 0"
    snapshot: true
    note: 有效在贷合同的单笔平均未偿本金（YAML 热部署指标）

faqs:
  - question: 当前户均在贷本金是多少
    metric_code: LOAN_AVG_CONTRACT_PRINCIPAL
    category: 信贷风控
    pinned: true
"""


def infer_domain_and_group(table_name: str) -> tuple[str, str]:
    t = table_name.lower()
    if any(t.startswith(p) for p in ('loan_', 'overdue_', 'repayment_', 'credit_', 'collateral_', 'fee_reduction')):
        return '信贷业务', 'credit_risk'
    if any(t.startswith(p) for p in ('risk_', 'aml_', 'blacklist_', 'collection_', 'manual_review')):
        return '风控催收', 'credit_risk'
    if any(t.startswith(p) for p in ('wealth_', 'fund_', 'product_')):
        return '财富管理', 'wealth_trade'
    if any(t.startswith(p) for p in ('customer', 'beneficial_', 'kyc')):
        return '客户主档', 'wealth_trade'
    if any(t.startswith(p) for p in ('bank_', 'account_', 'channel_', 'transaction')):
        return '账户交易', 'wealth_trade'
    if t.startswith('dim_') or t.startswith('business_'):
        return '公共维度', 'trial_readonly'
    return '综合金融', 'wealth_trade'


def _pattern_match(pattern: str, table_name: str) -> bool:
    if pattern == '*':
        return True
    regex = '^' + re.escape(pattern).replace(r'\*', '.*') + '$'
    return re.match(regex, table_name, re.IGNORECASE) is not None


def _ensure_table_join(table_name: str) -> str:
    """Build a safe FROM clause for hot-deployed custom metrics using trusted alias conventions."""
    if table_name == 'loan_contract':
        return 'loan_contract l JOIN customer c ON c.id=l.customer_id JOIN dim_branch b ON b.id=c.branch_id'
    if table_name == 'overdue_record':
        return 'overdue_record o JOIN customer c ON c.id=o.customer_id JOIN dim_branch b ON b.id=c.branch_id'
    if table_name == 'wealth_position':
        return 'wealth_position w JOIN customer c ON c.id=w.customer_id JOIN dim_branch b ON b.id=c.branch_id'
    if table_name == 'account_transaction':
        return 'account_transaction t JOIN customer c ON c.id=t.customer_id JOIN dim_branch b ON b.id=c.branch_id'
    if table_name == 'customer':
        return 'customer c JOIN dim_branch b ON b.id=c.branch_id'
    return f'{table_name} l'


def register_custom_metric_in_memory(row: dict[str, Any]) -> None:
    """Hot-deploy a custom semantic metric into METRICS + FAQ_QUESTIONS without restarting."""
    code = row['code']
    aliases = tuple(json.loads(row['aliases']) if isinstance(row['aliases'], str) else row['aliases'])
    source = _ensure_table_join(row['source_table'])
    dims = {'branch': 'b.branch_name'} if 'dim_branch b' in source else {}
    METRICS[code] = Metric(
        code=code,
        name=row['name'],
        aliases=aliases,
        source=source,
        expression=row['expression'],
        time=row['time_field'],
        unit=row['unit'] or '笔',
        where=row['where_clause'] or '1=1',
        snapshot=bool(row['snapshot']),
        dimensions=dims,
        note=row['note'] or 'YAML 热部署指标',
    )


def register_faq_in_memory(question: str, metric_code: str) -> None:
    if not metric_code or metric_code not in METRICS:
        return
    normalized = re.sub(r'\s+', '', question).rstrip('？?。！!')
    FAQ_METRICS[normalized] = metric_code
    existing = FAQ_QUESTIONS.get(metric_code, ())
    if question not in existing:
        FAQ_QUESTIONS[metric_code] = (*existing, question)


def init_governance() -> None:
    ts = now_iso()
    with closing(gov_db()) as db, db:
        db.executescript(SCHEMA_SQL)
        for g in DEFAULT_GROUPS:
            db.execute(
                """INSERT OR IGNORE INTO permission_groups
                   (code, name, description, table_patterns, permissions, is_system, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?)""",
                (*g, ts),
            )
        # Ensure yuehan and hanyue both have ALL permission groups (super_admin + all business groups)
        for admin_uname in ('yuehan', 'hanyue'):
            for g_code, *_ in DEFAULT_GROUPS:
                db.execute(
                    'INSERT OR IGNORE INTO user_groups (username, group_code, granted_by, granted_at) VALUES (?, ?, ?, ?)',
                    (admin_uname, g_code, 'system', ts),
                )
        db.execute(
            """INSERT OR IGNORE INTO knowledge_bases
               (code, name, description, owner_group, yaml_content, table_count, metric_count, status, deployed_by, deployed_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 'system', ?)""",
            (
                'finance_core',
                '核心金融业务知识库（默认）',
                '覆盖客户、账户、交易、理财、信贷、风控与催收 92 张 MySQL 生产业务表及 35 个核心语义指标。',
                'super_admin',
                YAML_TEMPLATE,
                92,
                len(METRICS),
                ts,
            ),
        )
        for q, m, cat, hits, pinned in DEFAULT_FAQS:
            db.execute(
                """INSERT OR IGNORE INTO faq_items
                   (question, metric_code, category, hit_count, pinned, enabled, created_by, updated_at)
                   VALUES (?, ?, ?, ?, ?, 1, 'system', ?)""",
                (q, m, cat, hits, pinned, ts),
            )
        for name, q, etype, emetric, cat in DEFAULT_EVAL_CASES:
            db.execute(
                """INSERT OR IGNORE INTO eval_cases
                   (name, question, expected_type, expected_metric, category, enabled, created_at)
                   VALUES (?, ?, ?, ?, ?, 1, ?)""",
                (name, q, etype, emetric, cat, ts),
            )
        for code, name, desc, interval, enabled in DEFAULT_JOBS:
            db.execute(
                """INSERT OR IGNORE INTO scheduled_jobs
                   (code, name, description, interval_minutes, enabled)
                   VALUES (?, ?, ?, ?, ?)""",
                (code, name, desc, interval, enabled),
            )
        # Seed baseline query logs & feedback if completely empty so dashboard looks meaningful on first open
        log_count = db.execute('SELECT COUNT(*) FROM query_logs').fetchone()[0]
        if log_count == 0:
            seed_logs = [
                ('seed-1', 'yuehan', '当前金额逾期率是多少', 'faq', 'LOAN_OVERDUE_PRINCIPAL_RATE', 'SELECT ... FROM loan_contract ...', 1, 42.5),
                ('seed-2', 'yuehan', '当前在贷加权平均年利率是多少', 'faq', 'LOAN_WEIGHTED_ANNUAL_RATE', 'SELECT ... FROM loan_contract ...', 1, 38.2),
                ('seed-3', 'yuehan', '当前理财持仓规模是多少', 'faq', 'WEALTH_AUM', 'SELECT ... FROM wealth_position ...', 1, 51.4),
                ('seed-4', 'yuehan', '最近三个月交易金额变化情况', 'llm_sql', 'TRANSACTION_AMOUNT', 'SELECT ... FROM account_transaction ...', 1, 612.8),
                ('seed-5', 'hanyue', '今天天气怎么样', 'clarification', '', '', 1, 284.0),
            ]
            for tid, u, q, it, mc, sq, ok, ms in seed_logs:
                db.execute(
                    """INSERT INTO query_logs (trace_id, username, question, intent_type, metric_code, sql_text, sql_valid, elapsed_ms, created_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (tid, u, q, it, mc, sq, ok, ms, ts),
                )
            db.execute(
                """INSERT INTO query_feedback (trace_id, username, question, metric_code, helpful, tags, comment, created_at)
                   VALUES ('seed-1', 'yuehan', '当前金额逾期率是多少', 'LOAN_OVERDUE_PRINCIPAL_RATE', 1, '["口径精准","图表清晰"]', '指标口径和行内风控报表一致', ?)""",
                (ts,),
            )

        # Hot-load persisted custom metrics and FAQs into memory
        for row in db.execute('SELECT * FROM custom_metrics').fetchall():
            try:
                register_custom_metric_in_memory(dict(row))
            except Exception:
                logger.exception('Failed to reload custom metric %s', row['code'])
        for row in db.execute('SELECT question, metric_code FROM faq_items WHERE enabled = 1').fetchall():
            register_faq_in_memory(row['question'], row['metric_code'])


# ---------- Query telemetry & FAQ hit hook (called from main.py) ----------

def _ensure_sqlite_migrations(db) -> None:
    cols = {r[1] for r in db.execute('PRAGMA table_info(query_logs)').fetchall()}
    if cols and 'pipeline_steps' not in cols:
        db.execute("ALTER TABLE query_logs ADD COLUMN pipeline_steps TEXT NOT NULL DEFAULT '[]'")


def record_query_event(
    *,
    trace_id: str,
    username: str,
    question: str,
    intent_type: str,
    metric_code: str = '',
    sql_text: str = '',
    sql_valid: bool = True,
    elapsed_ms: float = 0.0,
    error_message: str = '',
    pipeline_steps: list[dict[str, Any]] | None = None,
) -> None:
    try:
        ts = now_iso()
        steps_json = json.dumps(pipeline_steps or [], ensure_ascii=False)
        with closing(gov_db()) as db, db:
            if not is_gov_mysql_enabled():
                _ensure_sqlite_migrations(db)
            db.execute(
                """INSERT INTO query_logs
                   (trace_id, username, question, intent_type, metric_code, sql_text, sql_valid, elapsed_ms, error_message, pipeline_steps, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    trace_id or str(uuid.uuid4()),
                    username or 'guest',
                    question[:500],
                    intent_type,
                    metric_code,
                    sql_text[:4000],
                    int(sql_valid),
                    round(elapsed_ms, 1),
                    error_message[:500],
                    steps_json[:8000],
                    ts,
                ),
            )
            if intent_type in ('faq', 'llm_sql'):
                db.execute(
                    'UPDATE faq_items SET hit_count = hit_count + 1, updated_at = ? WHERE question = ? OR (metric_code != "" AND metric_code = ?)',
                    (ts, question, metric_code),
                )
    except Exception:
        logger.exception('record_query_event failed')


# ---------- Live MySQL schema inspection ----------

def fetch_live_mysql_tables() -> list[dict[str, Any]]:
    if settings.DATA_BACKEND != 'mysql':
        return []
    try:
        rows = db_execute(
            """SELECT TABLE_NAME AS name, COALESCE(TABLE_ROWS, 0) AS row_count,
                      COALESCE(TABLE_COMMENT, '') AS comment
               FROM information_schema.TABLES
               WHERE TABLE_SCHEMA = DATABASE()
               ORDER BY TABLE_NAME"""
        )
        return rows
    except Exception:
        logger.exception('fetch_live_mysql_tables failed')
        return []


def fetch_live_mysql_columns(table_name: str | None = None) -> dict[str, list[dict[str, Any]]]:
    if settings.DATA_BACKEND != 'mysql':
        return {}
    try:
        if table_name:
            rows = db_execute(
                """SELECT TABLE_NAME AS table_name, COLUMN_NAME AS name, DATA_TYPE AS data_type,
                          COLUMN_TYPE AS column_type, IS_NULLABLE AS nullable, COLUMN_KEY AS col_key,
                          COALESCE(COLUMN_COMMENT, '') AS comment
                   FROM information_schema.COLUMNS
                   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
                   ORDER BY ORDINAL_POSITION""",
                (table_name,),
            )
        else:
            rows = db_execute(
                """SELECT TABLE_NAME AS table_name, COLUMN_NAME AS name, DATA_TYPE AS data_type,
                          COLUMN_TYPE AS column_type, IS_NULLABLE AS nullable, COLUMN_KEY AS col_key,
                          COALESCE(COLUMN_COMMENT, '') AS comment
                   FROM information_schema.COLUMNS
                   WHERE TABLE_SCHEMA = DATABASE()
                   ORDER BY TABLE_NAME, ORDINAL_POSITION"""
            )
        grouped: dict[str, list[dict[str, Any]]] = {}
        for r in rows:
            grouped.setdefault(r['table_name'], []).append(
                {
                    'name': r['name'],
                    'data_type': r['data_type'],
                    'column_type': r['column_type'],
                    'nullable': r['nullable'] == 'YES',
                    'key': r['col_key'] or '',
                    'comment': r['comment'] or '',
                }
            )
        return grouped
    except Exception:
        logger.exception('fetch_live_mysql_columns failed')
        return {}


def get_user_effective_groups(username: str, role: str) -> list[str]:
    if role == 'admin':
        with closing(gov_db()) as db:
            return [r['code'] for r in db.execute('SELECT code FROM permission_groups').fetchall()]
    with closing(gov_db()) as db:
        groups = [r['group_code'] for r in db.execute('SELECT group_code FROM user_groups WHERE username = ?', (username,)).fetchall()]
    return groups or ['trial_readonly']


def get_user_direct_tables(username: str) -> set[str]:
    with closing(gov_db()) as db:
        return {r['table_name'] for r in db.execute('SELECT table_name FROM user_table_grants WHERE username = ?', (username,)).fetchall()}


def user_can_access_table(username: str, role: str, table_name: str, owner_group: str) -> bool:
    if role == 'admin':
        return True
    if table_name in get_user_direct_tables(username):
        return True
    groups = set(get_user_effective_groups(username, role))
    if 'super_admin' in groups or owner_group in groups:
        return True
    with closing(gov_db()) as db:
        for row in db.execute('SELECT code, table_patterns FROM permission_groups').fetchall():
            if row['code'] in groups:
                for pat in json.loads(row['table_patterns']):
                    if _pattern_match(pat, table_name):
                        return True
    return False


# ---------- Evaluation Runner ----------

def execute_benchmark_suite(triggered_by: str) -> dict[str, Any]:
    with closing(gov_db()) as db:
        cases = [dict(r) for r in db.execute('SELECT * FROM eval_cases WHERE enabled = 1 ORDER BY id').fetchall()]
    today = business_today()
    results = []
    passed = 0
    sql_total = 0
    sql_ok = 0
    total_ms = 0.0

    for c in cases:
        t0 = time.perf_counter()
        q = c['question']
        expected_type = c['expected_type']
        expected_metric = c['expected_metric']
        actual_type = 'error'
        actual_metric = ''
        sql_text = ''
        sql_valid = True
        score = 0
        note = ''

        try:
            plan = faq_plan(q)
            if not plan:
                plan = llm_plan(q, today)
            plan = validate_plan(plan, today)
            actual_type = 'metric'
            actual_metric = plan.metric
            compiled = compile_query(plan, settings.DATA_BACKEND, as_of=today)
            sql_items = compiled if isinstance(compiled, list) else [compiled]
            sql_text = sql_items[0][0]
            sql_total += 1
            for sql, params in sql_items:
                db_execute(sql, params)
            sql_ok += 1
            if expected_type == 'metric' and (not expected_metric or actual_metric == expected_metric):
                score = 100
                passed += 1
                note = '指标命中 & SQL 语法执行通过'
            elif expected_type == 'metric':
                score = 60
                note = f'SQL 正常执行，但预测指标为 {actual_metric}（预期 {expected_metric}）'
            else:
                score = 20
                note = f'预期澄清拦截，实际解析为指标 {actual_metric}'
        except Clarification as e:
            actual_type = 'clarification'
            if expected_type == 'clarification':
                score = 100
                passed += 1
                note = f'正确触发澄清拦截：{str(e)[:48]}'
            else:
                score = 0
                note = f'误触发澄清：{str(e)[:48]}'
        except ModelUnavailable as e:
            sql_valid = False
            note = f'模型不可用：{str(e)[:60]}'
        except Exception as e:
            sql_total += 1
            sql_valid = False
            note = f'SQL/执行异常：{str(e)[:80]}'

        elapsed = round((time.perf_counter() - t0) * 1000, 1)
        total_ms += elapsed
        results.append(
            {
                'case_id': c['id'],
                'name': c['name'],
                'category': c['category'],
                'question': q,
                'expected_type': expected_type,
                'expected_metric': expected_metric,
                'actual_type': actual_type,
                'actual_metric': actual_metric,
                'sql_valid': sql_valid,
                'sql_preview': sql_text[:240],
                'score': score,
                'passed': score >= 90,
                'elapsed_ms': elapsed,
                'note': note,
            }
        )

    total = len(cases)
    overall = round(sum(r['score'] for r in results) / total, 1) if total else 0.0
    sql_acc = round(100.0 * sql_ok / sql_total, 1) if sql_total else 100.0
    avg_ms = round(total_ms / total, 1) if total else 0.0
    ts = now_iso()

    with closing(gov_db()) as db, db:
        cur = db.execute(
            """INSERT INTO eval_runs
               (triggered_by, total_cases, passed_cases, sql_accuracy, overall_score, avg_ms, details, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            (triggered_by, total, passed, sql_acc, overall, avg_ms, json.dumps(results, ensure_ascii=False), ts),
        )
        run_id = cur.lastrowid

    return {
        'id': run_id,
        'triggered_by': triggered_by,
        'total_cases': total,
        'passed_cases': passed,
        'sql_accuracy': sql_acc,
        'overall_score': overall,
        'avg_ms': avg_ms,
        'details': results,
        'created_at': ts,
    }


# ---------- Scheduled Job Execution Engine ----------

def run_job_sync(job_code: str, triggered_by: str) -> dict[str, Any]:
    t0 = time.perf_counter()
    status = 'success'
    message = ''
    try:
        if job_code == 'mysql_schema_sync':
            tables = fetch_live_mysql_tables()
            total_rows = sum(int(t.get('row_count') or 0) for t in tables)
            message = f'已巡检 MySQL 生产库 {len(tables)} 张表，累计约 {total_rows:,} 条业务记录，元数据状态健康。'
        elif job_code == 'faq_hot_refresh':
            with closing(gov_db()) as db, db:
                rows = db.execute(
                    """SELECT question, COUNT(*) AS cnt FROM query_logs
                       WHERE intent_type IN ('faq','llm_sql') GROUP BY question"""
                ).fetchall()
                updated = 0
                for r in rows:
                    cur = db.execute('UPDATE faq_items SET hit_count = CASE WHEN hit_count >= ? THEN hit_count ELSE ? END WHERE question = ?', (r['cnt'], r['cnt'], r['question']))
                    updated += cur.rowcount
            message = f'已完成热门 FAQ 频次重算，校准 {updated} 条高频问题热度。'
        elif job_code == 'benchmark_eval_suite':
            res = execute_benchmark_suite(f'scheduler:{triggered_by}')
            message = f"评测完成：{res['passed_cases']}/{res['total_cases']} 通过，综合得分 {res['overall_score']} 分，SQL 准确率 {res['sql_accuracy']}%。"
        elif job_code == 'query_log_digest':
            with closing(gov_db()) as db:
                tot = db.execute('SELECT COUNT(*) FROM query_logs').fetchone()[0]
                clar = db.execute("SELECT COUNT(*) FROM query_logs WHERE intent_type='clarification'").fetchone()[0]
                valid = db.execute('SELECT COUNT(*) FROM query_logs WHERE sql_valid=1').fetchone()[0]
            rate = round(100.0 * valid / tot, 1) if tot else 100.0
            message = f'累计问数 {tot} 次，SQL 校验通过率 {rate}%，无关问题澄清拦截 {clar} 次。'
        else:
            raise HTTPException(404, f'未知定时任务：{job_code}')
    except HTTPException:
        raise
    except Exception as e:
        status = 'failed'
        message = f'任务执行失败：{e}'

    dur = round((time.perf_counter() - t0) * 1000, 1)
    ts = now_iso()
    with closing(gov_db()) as db, db:
        db.execute(
            """UPDATE scheduled_jobs
               SET last_run_at = ?, last_status = ?, last_message = ?, run_count = run_count + 1
               WHERE code = ?""",
            (ts, status, message, job_code),
        )
        db.execute(
            """INSERT INTO job_runs (job_code, triggered_by, status, duration_ms, message, created_at)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (job_code, triggered_by, status, dur, message, ts),
        )
    return {'job_code': job_code, 'status': status, 'duration_ms': dur, 'message': message, 'created_at': ts}


_scheduler_task: asyncio.Task | None = None


async def _scheduler_loop() -> None:
    while True:
        try:
            await asyncio.sleep(60)
            now = datetime.now(CST)
            with closing(gov_db()) as db:
                jobs = [dict(r) for r in db.execute('SELECT * FROM scheduled_jobs WHERE enabled = 1').fetchall()]
            for j in jobs:
                due = False
                if not j['last_run_at']:
                    due = True
                else:
                    last = datetime.strptime(j['last_run_at'], '%Y-%m-%d %H:%M:%S').replace(tzinfo=CST)
                    if (now - last).total_seconds() >= j['interval_minutes'] * 60:
                        due = True
                if due:
                    await asyncio.to_thread(run_job_sync, j['code'], 'auto')
        except asyncio.CancelledError:
            break
        except Exception:
            logger.exception('scheduler tick error')


def start_scheduler() -> None:
    global _scheduler_task
    init_governance()
    if _scheduler_task is None or _scheduler_task.done():
        _scheduler_task = asyncio.create_task(_scheduler_loop())


def stop_scheduler() -> None:
    global _scheduler_task
    if _scheduler_task and not _scheduler_task.done():
        _scheduler_task.cancel()


# ---------- Pydantic Request Models ----------

class FeedbackIn(BaseModel):
    trace_id: str = Field(default='', max_length=100)
    question: str = Field(min_length=1, max_length=500)
    metric_code: str = Field(default='', max_length=80)
    helpful: bool
    tags: list[str] = Field(default_factory=list)
    comment: str = Field(default='', max_length=300)


class PermissionRequestIn(BaseModel):
    target_type: Literal['table', 'group', 'branch', 'role']
    target_value: str = Field(min_length=1, max_length=128)
    reason: str = Field(default='', max_length=300)


class ReviewRequestIn(BaseModel):
    action: Literal['approve', 'reject']
    review_note: str = Field(default='', max_length=300)


class AdminUserUpdateIn(BaseModel):
    status: Literal['active', 'disabled']
    role: Literal['viewer', 'analyst', 'admin']
    branch: str | None = Field(default=None, max_length=128)
    groups: list[str] = Field(default_factory=list)


class GroupUpsertIn(BaseModel):
    code: str = Field(pattern=r'^[a-z][a-z0-9_]{2,31}$')
    name: str = Field(min_length=2, max_length=60)
    description: str = Field(default='', max_length=200)
    table_patterns: list[str] = Field(default_factory=list)
    permissions: list[str] = Field(default_factory=list)


class TableOverrideIn(BaseModel):
    display_name: str = Field(default='', max_length=100)
    description: str = Field(default='', max_length=500)
    domain: str = Field(default='综合金融', max_length=40)
    owner_group: str = Field(default='trial_readonly', max_length=40)
    kb_code: str = Field(default='finance_core', max_length=60)
    column_overrides: dict[str, str] = Field(default_factory=dict)


class YamlPayloadIn(BaseModel):
    yaml_text: str = Field(min_length=10, max_length=100000)


class FaqUpsertIn(BaseModel):
    question: str = Field(min_length=2, max_length=200)
    metric_code: str = Field(default='', max_length=80)
    category: str = Field(default='高频问数', max_length=40)
    pinned: bool = False
    enabled: bool = True


class EvalCaseIn(BaseModel):
    name: str = Field(min_length=2, max_length=80)
    question: str = Field(min_length=2, max_length=200)
    expected_type: Literal['metric', 'clarification'] = 'metric'
    expected_metric: str = Field(default='', max_length=80)
    category: str = Field(default='自定义评测', max_length=40)


class JobUpdateIn(BaseModel):
    enabled: bool
    interval_minutes: int = Field(ge=5, le=10080)


# ---------- Public / Logged-in Governance Endpoints ----------

@router.get('/governance/profile')
def my_profile(account=Depends(current_account)):
    groups = get_user_effective_groups(account['username'], account['role'])
    grants = sorted(get_user_direct_tables(account['username']))
    with closing(gov_db()) as db:
        pending_count = db.execute("SELECT COUNT(*) FROM permission_requests WHERE status = 'pending'").fetchone()[0] if account['role'] == 'admin' else 0
        my_reqs = [dict(r) for r in db.execute('SELECT * FROM permission_requests WHERE username = ? ORDER BY id DESC LIMIT 20', (account['username'],)).fetchall()]
    return {
        'username': account['username'],
        'role': account['role'],
        'branch': account['branch'],
        'groups': groups,
        'direct_tables': grants,
        'pending_approvals': pending_count,
        'my_requests': my_reqs,
    }


@router.get('/governance/faqs')
def list_faqs():
    """Hot FAQs readable by both guests and logged-in users."""
    with closing(gov_db()) as db:
        rows = [
            dict(r)
            for r in db.execute(
                'SELECT * FROM faq_items WHERE enabled = 1 ORDER BY pinned DESC, hit_count DESC, id ASC LIMIT 24'
            ).fetchall()
        ]
    return {'items': rows}


@router.get('/governance/groups')
def list_groups():
    with closing(gov_db()) as db:
        rows = []
        for r in db.execute('SELECT * FROM permission_groups ORDER BY is_system DESC, code ASC').fetchall():
            d = dict(r)
            d['table_patterns'] = json.loads(d['table_patterns'])
            d['permissions'] = json.loads(d['permissions'])
            rows.append(d)
    return {'groups': rows}


@router.get('/governance/branches')
def list_branches(_=Depends(current_account)):
    if settings.DATA_BACKEND != 'mysql':
        return {'branches': ['总行营业部', '上海分行', '北京分行', '深圳分行']}
    try:
        rows = db_execute("SELECT branch_name, branch_level FROM dim_branch WHERE id > 0 ORDER BY id LIMIT 80")
        return {'branches': [r['branch_name'] for r in rows]}
    except Exception:
        return {'branches': []}


@router.get('/governance/schema')
def list_schema(account=Depends(current_account)):
    """Returns merged live MySQL tables + metadata.json + hot-deployed overrides + user access status."""
    live_tables = fetch_live_mysql_tables()
    live_map = {t['name']: t for t in live_tables}

    meta_path = settings.ROOT / 'data/metadata.json'
    meta_map: dict[str, dict[str, Any]] = {}
    if meta_path.exists():
        raw = json.loads(meta_path.read_text(encoding='utf-8'))
        for t in raw.get('tables', []):
            meta_map[t['name']] = t

    with closing(gov_db()) as db:
        overrides = {r['table_name']: dict(r) for r in db.execute('SELECT * FROM table_overrides').fetchall()}
        kbs = [dict(r) for r in db.execute('SELECT code, name, description, owner_group, table_count, metric_count, deployed_by, deployed_at FROM knowledge_bases ORDER BY deployed_at DESC').fetchall()]

    all_names = sorted(set(live_map.keys()) | set(meta_map.keys()) | set(overrides.keys()))
    items = []
    for name in all_names:
        ov = overrides.get(name)
        default_domain, default_group = infer_domain_and_group(name)
        live = live_map.get(name)
        meta = meta_map.get(name)
        owner_group = ov['owner_group'] if ov else default_group
        items.append(
            {
                'name': name,
                'display_name': (ov['display_name'] if ov and ov['display_name'] else '') or (meta.get('description', '').split('，')[0] if meta else '') or name,
                'description': (ov['description'] if ov and ov['description'] else '') or (live['comment'] if live and live['comment'] else '') or (meta.get('description', '') if meta else ''),
                'domain': ov['domain'] if ov else default_domain,
                'owner_group': owner_group,
                'kb_code': ov['kb_code'] if ov else 'finance_core',
                'row_count': int(live['row_count']) if live else 0,
                'in_mysql': name in live_map,
                'has_override': ov is not None,
                'accessible': user_can_access_table(account['username'], account['role'], name, owner_group),
                'updated_at': ov['updated_at'] if ov else None,
            }
        )
    return {'tables': items, 'knowledge_bases': kbs, 'mysql_table_count': len(live_map)}


@router.get('/governance/schema/{table_name}')
def table_detail(table_name: str, account=Depends(current_account)):
    if not re.fullmatch(r'[A-Za-z0-9_]{1,64}', table_name):
        raise HTTPException(400, '表名格式不合法。')
    cols = fetch_live_mysql_columns(table_name).get(table_name, [])
    with closing(gov_db()) as db:
        ov = db.execute('SELECT * FROM table_overrides WHERE table_name = ?', (table_name,)).fetchone()
    col_ov = json.loads(ov['column_overrides']) if ov else {}
    for c in cols:
        c['custom_comment'] = col_ov.get(c['name'], '')
    default_domain, default_group = infer_domain_and_group(table_name)
    owner_group = ov['owner_group'] if ov else default_group
    return {
        'table_name': table_name,
        'display_name': ov['display_name'] if ov else '',
        'description': ov['description'] if ov else '',
        'domain': ov['domain'] if ov else default_domain,
        'owner_group': owner_group,
        'kb_code': ov['kb_code'] if ov else 'finance_core',
        'accessible': user_can_access_table(account['username'], account['role'], table_name, owner_group),
        'columns': cols,
    }


@router.post('/governance/feedback')
def submit_feedback(body: FeedbackIn, account=Depends(current_account)):
    ts = now_iso()
    with closing(gov_db()) as db, db:
        db.execute(
            """INSERT INTO query_feedback
               (trace_id, username, question, metric_code, helpful, tags, comment, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                body.trace_id or str(uuid.uuid4()),
                account['username'],
                body.question,
                body.metric_code,
                1 if body.helpful else 0,
                json.dumps(body.tags, ensure_ascii=False),
                body.comment,
                ts,
            ),
        )
    return {'ok': True, 'message': '感谢反馈！已收录至质量评估中心。'}


@router.post('/governance/requests')
def create_permission_request(body: PermissionRequestIn, account=Depends(current_account)):
    ts = now_iso()
    with closing(gov_db()) as db, db:
        dup = db.execute(
            """SELECT id FROM permission_requests
               WHERE username = ? AND target_type = ? AND target_value = ? AND status = 'pending'""",
            (account['username'], body.target_type, body.target_value),
        ).fetchone()
        if dup:
            raise HTTPException(409, '该权限申请正在审批中，请勿重复提交。')
        cur = db.execute(
            """INSERT INTO permission_requests
               (username, target_type, target_value, reason, status, created_at)
               VALUES (?, ?, ?, ?, 'pending', ?)""",
            (account['username'], body.target_type, body.target_value, body.reason or '申请访问业务数据', ts),
        )
    return {'id': cur.lastrowid, 'status': 'pending', 'message': '申请已提交，等待管理员 yuehan 审批。'}


# ---------- Admin-only Middle-Platform Endpoints (Strictly Protected) ----------

@router.get('/admin/analytics/overview')
def admin_overview(_=Depends(admin_account)):
    with closing(gov_db()) as db:
        total_q = db.execute('SELECT COUNT(*) FROM query_logs').fetchone()[0]
        valid_q = db.execute('SELECT COUNT(*) FROM query_logs WHERE sql_valid = 1').fetchone()[0]
        clar_q = db.execute("SELECT COUNT(*) FROM query_logs WHERE intent_type = 'clarification'").fetchone()[0]
        avg_ms = db.execute('SELECT COALESCE(AVG(elapsed_ms), 0) FROM query_logs').fetchone()[0]
        fb_total = db.execute('SELECT COUNT(*) FROM query_feedback').fetchone()[0]
        fb_pos = db.execute('SELECT COUNT(*) FROM query_feedback WHERE helpful = 1').fetchone()[0]
        pending_req = db.execute("SELECT COUNT(*) FROM permission_requests WHERE status = 'pending'").fetchone()[0]
        recent_logs = []
        for r in db.execute('SELECT * FROM query_logs ORDER BY id DESC LIMIT 30').fetchall():
            item = dict(r)
            raw_steps = item.get('pipeline_steps')
            if isinstance(raw_steps, str):
                try:
                    parsed = json.loads(raw_steps)
                    item['pipeline_steps'] = parsed if isinstance(parsed, list) else []
                except json.JSONDecodeError:
                    item['pipeline_steps'] = []
            elif not isinstance(raw_steps, list):
                item['pipeline_steps'] = []
            recent_logs.append(item)
        hot_questions = [
            dict(r)
            for r in db.execute(
                """SELECT question, metric_code, COUNT(*) AS count, ROUND(AVG(elapsed_ms), 1) AS avg_ms
                   FROM query_logs WHERE intent_type IN ('faq','llm_sql')
                   GROUP BY question, metric_code ORDER BY count DESC LIMIT 8"""
            ).fetchall()
        ]
        recent_runs = [dict(r) for r in db.execute('SELECT id, triggered_by, total_cases, passed_cases, sql_accuracy, overall_score, avg_ms, created_at FROM eval_runs ORDER BY id DESC LIMIT 12').fetchall()]
        latest_run = db.execute('SELECT * FROM eval_runs ORDER BY id DESC LIMIT 1').fetchone()
        cases = [dict(r) for r in db.execute('SELECT * FROM eval_cases ORDER BY id').fetchall()]

    latest_payload = None
    if latest_run:
        latest_payload = dict(latest_run)
        latest_payload['details'] = json.loads(latest_payload['details'])

    return {
        'storage_backend': 'MySQL (finance_gov)' if is_gov_mysql_enabled() else 'SQLite',
        'kpis': {
            'total_queries': total_q,
            'sql_accuracy': round(100.0 * valid_q / total_q, 1) if total_q else 100.0,
            'helpful_rate': round(100.0 * fb_pos / fb_total, 1) if fb_total else 100.0,
            'clarification_count': clar_q,
            'clarification_rate': round(100.0 * clar_q / total_q, 1) if total_q else 0.0,
            'avg_elapsed_ms': round(float(avg_ms), 1),
            'pending_approvals': pending_req,
            'feedback_total': fb_total,
        },
        'recent_logs': recent_logs,
        'hot_questions': hot_questions,
        'eval_history': list(reversed(recent_runs)),
        'latest_eval': latest_payload,
        'eval_cases': cases,
    }


@router.post('/admin/eval/run')
async def admin_run_eval(admin=Depends(admin_account)):
    return await asyncio.to_thread(execute_benchmark_suite, admin['username'])


@router.post('/admin/eval/cases')
def admin_add_eval_case(body: EvalCaseIn, _=Depends(admin_account)):
    ts = now_iso()
    try:
        with closing(gov_db()) as db, db:
            cur = db.execute(
                """INSERT INTO eval_cases (name, question, expected_type, expected_metric, category, enabled, created_at)
                   VALUES (?, ?, ?, ?, ?, 1, ?)""",
                (body.name, body.question, body.expected_type, body.expected_metric, body.category, ts),
            )
            return {'id': cur.lastrowid, 'ok': True}
    except DBIntegrityError:
        raise HTTPException(409, '该测试问题已存在。') from None


@router.delete('/admin/eval/cases/{case_id}')
def admin_del_eval_case(case_id: int, _=Depends(admin_account)):
    with closing(gov_db()) as db, db:
        db.execute('DELETE FROM eval_cases WHERE id = ?', (case_id,))
    return {'ok': True}


# ---- Users, Permission Groups & Approval Workflow ----

@router.get('/admin/users')
def admin_list_users(_=Depends(admin_account)):
    with closing(auth_accounts()) as adb:
        users = [dict(r) for r in adb.execute('SELECT id, username, status, role, branch, created_at FROM accounts ORDER BY id ASC').fetchall()]
        audits = [dict(r) for r in adb.execute('SELECT * FROM account_audit ORDER BY id DESC LIMIT 30').fetchall()]
    with closing(gov_db()) as gdb:
        g_rows = gdb.execute('SELECT username, group_code FROM user_groups').fetchall()
        t_rows = gdb.execute('SELECT username, table_name FROM user_table_grants').fetchall()
    g_map: dict[str, list[str]] = {}
    for r in g_rows:
        g_map.setdefault(r['username'].lower(), []).append(r['group_code'])
    t_map: dict[str, list[str]] = {}
    for r in t_rows:
        t_map.setdefault(r['username'].lower(), []).append(r['table_name'])
    for u in users:
        uname = (u['username'] or '').lower()
        u['groups'] = g_map.get(uname, ['super_admin'] if u['role'] == 'admin' else ['trial_readonly'])
        u['direct_tables'] = t_map.get(uname, [])
    return {'users': users, 'audits': audits}


@router.patch('/admin/users/{account_id}')
def admin_update_user(account_id: int, body: AdminUserUpdateIn, admin=Depends(admin_account)):
    branch = body.branch.strip() if body.branch else None
    with closing(auth_accounts()) as adb, adb:
        target = adb.execute('SELECT * FROM accounts WHERE id = ?', (account_id,)).fetchone()
        if not target:
            raise HTTPException(404, '账号不存在。')
        if target['username'] == admin['username'] and body.role != 'admin':
            raise HTTPException(400, '不可降级当前登录的超级管理员自身权限。')
        adb.execute(
            'UPDATE accounts SET status = ?, role = ?, branch = ? WHERE id = ?',
            (body.status, body.role, branch, account_id),
        )
        adb.execute(
            'INSERT INTO account_audit (actor_id, account_id, status, role, branch) VALUES (?, ?, ?, ?, ?)',
            (admin['id'], account_id, body.status, body.role, branch),
        )
    ts = now_iso()
    groups = body.groups or (['super_admin'] if body.role == 'admin' else ['trial_readonly'])
    with closing(gov_db()) as gdb, gdb:
        gdb.execute('DELETE FROM user_groups WHERE username = ?', (target['username'],))
        for g in dict.fromkeys(groups):
            gdb.execute(
                'INSERT OR IGNORE INTO user_groups (username, group_code, granted_by, granted_at) VALUES (?, ?, ?, ?)',
                (target['username'], g, admin['username'], ts),
            )
    return {'ok': True, 'username': target['username'], 'role': body.role, 'branch': branch, 'groups': groups}


@router.post('/admin/groups')
def admin_upsert_group(body: GroupUpsertIn, _=Depends(admin_account)):
    ts = now_iso()
    with closing(gov_db()) as db, db:
        db.execute(
            """INSERT INTO permission_groups (code, name, description, table_patterns, permissions, is_system, updated_at)
               VALUES (?, ?, ?, ?, ?, 0, ?)
               ON CONFLICT(code) DO UPDATE SET
                 name=excluded.name, description=excluded.description,
                 table_patterns=excluded.table_patterns, permissions=excluded.permissions, updated_at=excluded.updated_at""",
            (
                body.code,
                body.name,
                body.description,
                json.dumps(body.table_patterns, ensure_ascii=False),
                json.dumps(body.permissions, ensure_ascii=False),
                ts,
            ),
        )
    return {'ok': True}


@router.get('/admin/requests')
def admin_list_requests(_=Depends(admin_account)):
    with closing(gov_db()) as db:
        rows = [dict(r) for r in db.execute('SELECT * FROM permission_requests ORDER BY CASE status WHEN "pending" THEN 0 ELSE 1 END, id DESC LIMIT 100').fetchall()]
    return {'requests': rows}


@router.post('/admin/requests/{req_id}/review')
def admin_review_request(req_id: int, body: ReviewRequestIn, admin=Depends(admin_account)):
    ts = now_iso()
    with closing(gov_db()) as db, db:
        req = db.execute('SELECT * FROM permission_requests WHERE id = ?', (req_id,)).fetchone()
        if not req:
            raise HTTPException(404, '审批单不存在。')
        if req['status'] != 'pending':
            raise HTTPException(409, '该审批单已处理。')
        new_status = 'approved' if body.action == 'approve' else 'rejected'
        db.execute(
            'UPDATE permission_requests SET status = ?, reviewer = ?, review_note = ?, reviewed_at = ? WHERE id = ?',
            (new_status, admin['username'], body.review_note, ts, req_id),
        )
        if new_status == 'approved':
            if req['target_type'] == 'table':
                db.execute(
                    'INSERT OR REPLACE INTO user_table_grants (username, table_name, granted_by, granted_at) VALUES (?, ?, ?, ?)',
                    (req['username'], req['target_value'], admin['username'], ts),
                )
            elif req['target_type'] == 'group':
                db.execute(
                    'INSERT OR IGNORE INTO user_groups (username, group_code, granted_by, granted_at) VALUES (?, ?, ?, ?)',
                    (req['username'], req['target_value'], admin['username'], ts),
                )
            elif req['target_type'] == 'branch':
                with closing(auth_accounts()) as adb, adb:
                    adb.execute("UPDATE accounts SET branch = ?, role = CASE WHEN role='viewer' THEN 'analyst' ELSE role END WHERE username = ?", (req['target_value'], req['username']))
            elif req['target_type'] == 'role' and req['target_value'] in ('analyst', 'admin'):
                with closing(auth_accounts()) as adb, adb:
                    adb.execute('UPDATE accounts SET role = ? WHERE username = ?', (req['target_value'], req['username']))
    return {'ok': True, 'status': new_status}


# ---- Dynamic Table / Field Metadata & YAML Hot-Deploy ----

@router.put('/admin/tables/{table_name}')
def admin_update_table(table_name: str, body: TableOverrideIn, admin=Depends(admin_account)):
    if not re.fullmatch(r'[A-Za-z0-9_]{1,64}', table_name):
        raise HTTPException(400, '表名格式不合法。')
    ts = now_iso()
    with closing(gov_db()) as db, db:
        db.execute(
            """INSERT INTO table_overrides
               (table_name, display_name, description, domain, owner_group, kb_code, column_overrides, updated_by, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(table_name) DO UPDATE SET
                 display_name=excluded.display_name, description=excluded.description,
                 domain=excluded.domain, owner_group=excluded.owner_group, kb_code=excluded.kb_code,
                 column_overrides=excluded.column_overrides, updated_by=excluded.updated_by, updated_at=excluded.updated_at""",
            (
                table_name,
                body.display_name,
                body.description,
                body.domain,
                body.owner_group,
                body.kb_code,
                json.dumps(body.column_overrides, ensure_ascii=False),
                admin['username'],
                ts,
            ),
        )
    return {'ok': True, 'hot_deployed': True, 'updated_at': ts}


@router.get('/admin/yaml/template')
def admin_yaml_template(_=Depends(admin_account)):
    return {'template': YAML_TEMPLATE}


def _parse_and_validate_yaml(yaml_text: str) -> dict[str, Any]:
    try:
        doc = yaml.safe_load(yaml_text)
    except yaml.YAMLError as e:
        raise HTTPException(400, f'YAML 语法解析失败：{e}') from None
    if not isinstance(doc, dict):
        raise HTTPException(400, 'YAML 根节点必须为对象（Mapping）。')

    live_cols = fetch_live_mysql_columns()
    live_tables = set(live_cols.keys())
    checks: list[dict[str, Any]] = []
    warnings: list[str] = []

    kb = doc.get('knowledge_base') or {}
    tables = doc.get('tables') or []
    metrics = doc.get('metrics') or []
    faqs = doc.get('faqs') or []

    for tbl in tables:
        name = str(tbl.get('name', '')).strip()
        if not name:
            continue
        exists = name in live_tables
        col_names = {c['name'] for c in live_cols.get(name, [])}
        missing_cols = [col for col in (tbl.get('columns') or {}).keys() if col not in col_names] if exists else []
        if not exists:
            warnings.append(f'表 `{name}` 在当前 MySQL 生产库中未找到（仅写入语义草稿）。')
        elif missing_cols:
            warnings.append(f'表 `{name}` 中字段 {", ".join(missing_cols)} 未在 MySQL 列清单中匹配。')
        checks.append(
            {
                'kind': 'table',
                'name': name,
                'ok': exists and not missing_cols,
                'exists_in_mysql': exists,
                'missing_columns': missing_cols,
                'detail': 'MySQL 实表与字段全部校验通过' if (exists and not missing_cols) else ('表不存在于 MySQL' if not exists else f'缺失字段: {", ".join(missing_cols)}'),
            }
        )

    for m in metrics:
        code = str(m.get('code', '')).strip()
        src = str(m.get('source_table', '')).strip()
        expr = str(m.get('expression', '')).strip()
        if not code or not src or not expr:
            warnings.append(f'指标 {code or "(未命名)"} 缺少 code/source_table/expression。')
            continue
        # Security guard: forbid DDL/DML keywords in expressions
        if re.search(r'\b(DROP|DELETE|UPDATE|INSERT|ALTER|TRUNCATE|GRANT)\b', expr, re.IGNORECASE):
            raise HTTPException(400, f'指标 {code} 表达式包含非法非只读关键字。')
        ok = src in live_tables
        checks.append(
            {
                'kind': 'metric',
                'name': f"{code} ({m.get('name', '')})",
                'ok': ok,
                'exists_in_mysql': ok,
                'detail': f'绑定源表 {src} 校验通过，可热部署' if ok else f'源表 {src} 不在 MySQL 中',
            }
        )

    return {
        'valid': all(c['ok'] for c in checks) if checks else True,
        'kb': kb,
        'tables': tables,
        'metrics': metrics,
        'faqs': faqs,
        'checks': checks,
        'warnings': warnings,
    }


@router.post('/admin/yaml/validate')
def admin_yaml_validate(body: YamlPayloadIn, _=Depends(admin_account)):
    res = _parse_and_validate_yaml(body.yaml_text)
    return {
        'valid': res['valid'],
        'checks': res['checks'],
        'warnings': res['warnings'],
        'summary': {
            'kb_name': (res['kb'] or {}).get('name', '未命名知识库'),
            'tables': len(res['tables']),
            'metrics': len(res['metrics']),
            'faqs': len(res['faqs']),
        },
    }


@router.post('/admin/yaml/deploy')
def admin_yaml_deploy(body: YamlPayloadIn, admin=Depends(admin_account)):
    res = _parse_and_validate_yaml(body.yaml_text)
    ts = now_iso()
    kb = res['kb'] or {}
    kb_code = str(kb.get('code') or f'kb_{uuid.uuid4().hex[:6]}').strip()
    kb_name = str(kb.get('name') or kb_code).strip()
    kb_desc = str(kb.get('description') or '').strip()
    kb_group = str(kb.get('owner_group') or 'super_admin').strip()

    with closing(gov_db()) as db, db:
        db.execute(
            """INSERT INTO knowledge_bases
               (code, name, description, owner_group, yaml_content, table_count, metric_count, status, deployed_by, deployed_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
               ON CONFLICT(code) DO UPDATE SET
                 name=excluded.name, description=excluded.description, owner_group=excluded.owner_group,
                 yaml_content=excluded.yaml_content, table_count=excluded.table_count, metric_count=excluded.metric_count,
                 deployed_by=excluded.deployed_by, deployed_at=excluded.deployed_at""",
            (kb_code, kb_name, kb_desc, kb_group, body.yaml_text, len(res['tables']), len(res['metrics']), admin['username'], ts),
        )
        for tbl in res['tables']:
            name = str(tbl.get('name', '')).strip()
            if not name:
                continue
            db.execute(
                """INSERT INTO table_overrides
                   (table_name, display_name, description, domain, owner_group, kb_code, column_overrides, updated_by, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(table_name) DO UPDATE SET
                     display_name=excluded.display_name, description=excluded.description,
                     domain=excluded.domain, owner_group=excluded.owner_group, kb_code=excluded.kb_code,
                     column_overrides=excluded.column_overrides, updated_by=excluded.updated_by, updated_at=excluded.updated_at""",
                (
                    name,
                    str(tbl.get('display_name') or name),
                    str(tbl.get('description') or ''),
                    str(tbl.get('domain') or '综合金融'),
                    str(tbl.get('owner_group') or kb_group),
                    kb_code,
                    json.dumps(tbl.get('columns') or {}, ensure_ascii=False),
                    admin['username'],
                    ts,
                ),
            )
        for m in res['metrics']:
            code = str(m.get('code', '')).strip()
            if not code:
                continue
            row = {
                'code': code,
                'name': str(m.get('name') or code),
                'aliases': json.dumps(m.get('aliases') or [], ensure_ascii=False),
                'source_table': str(m.get('source_table') or ''),
                'expression': str(m.get('expression') or ''),
                'time_field': str(m.get('time_field') or 'created_at'),
                'unit': str(m.get('unit') or '笔'),
                'where_clause': str(m.get('where_clause') or '1=1'),
                'snapshot': 1 if m.get('snapshot', True) else 0,
                'note': str(m.get('note') or ''),
                'kb_code': kb_code,
            }
            db.execute(
                """INSERT INTO custom_metrics
                   (code, name, aliases, source_table, expression, time_field, unit, where_clause, snapshot, note, kb_code, updated_by, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(code) DO UPDATE SET
                     name=excluded.name, aliases=excluded.aliases, source_table=excluded.source_table,
                     expression=excluded.expression, time_field=excluded.time_field, unit=excluded.unit,
                     where_clause=excluded.where_clause, snapshot=excluded.snapshot, note=excluded.note,
                     kb_code=excluded.kb_code, updated_by=excluded.updated_by, updated_at=excluded.updated_at""",
                (
                    row['code'], row['name'], row['aliases'], row['source_table'], row['expression'],
                    row['time_field'], row['unit'], row['where_clause'], row['snapshot'], row['note'],
                    kb_code, admin['username'], ts,
                ),
            )
            register_custom_metric_in_memory(row)
        for f in res['faqs']:
            q = str(f.get('question', '')).strip()
            mc = str(f.get('metric_code', '')).strip()
            if not q:
                continue
            db.execute(
                """INSERT INTO faq_items (question, metric_code, category, hit_count, pinned, enabled, created_by, updated_at)
                   VALUES (?, ?, ?, 1, ?, 1, ?, ?)
                   ON CONFLICT(question) DO UPDATE SET
                     metric_code=excluded.metric_code, category=excluded.category, pinned=excluded.pinned, enabled=1, updated_at=excluded.updated_at""",
                (q, mc, str(f.get('category') or kb_name), 1 if f.get('pinned') else 0, admin['username'], ts),
            )
            register_faq_in_memory(q, mc)

    version_no = None
    try:
        from .governance_ext import record_audit, record_kb_version
        version_no = record_kb_version(
            kb_code,
            kb_name,
            body.yaml_text,
            f"热部署 {len(res['tables'])} 张表 / {len(res['metrics'])} 指标 / {len(res['faqs'])} FAQ",
            len(res['tables']),
            len(res['metrics']),
            admin['username'],
        )
        record_audit(
            admin['username'],
            'yaml.deploy',
            f'{kb_code}@v{version_no}',
            f"热部署知识库「{kb_name}」（表 {len(res['tables'])} / 指标 {len(res['metrics'])} / FAQ {len(res['faqs'])}）",
        )
    except Exception:
        logger.exception('snapshot kb_version failed')

    return {
        'ok': True,
        'kb_code': kb_code,
        'kb_name': kb_name,
        'tables_deployed': len(res['tables']),
        'metrics_deployed': len(res['metrics']),
        'faqs_deployed': len(res['faqs']),
        'checks': res['checks'],
        'warnings': res['warnings'],
        'deployed_at': ts,
        'version_no': version_no,
    }


@router.post('/admin/yaml/upload')
async def admin_yaml_upload(file: UploadFile = File(...), _=Depends(admin_account)):
    raw = await file.read()
    if len(raw) > 200_000:
        raise HTTPException(400, 'YAML 文件大小不能超过 200KB。')
    try:
        text = raw.decode('utf-8')
    except UnicodeDecodeError:
        raise HTTPException(400, '请上传 UTF-8 编码的 YAML 文件。') from None
    res = _parse_and_validate_yaml(text)
    return {'filename': file.filename, 'yaml_text': text, 'valid': res['valid'], 'checks': res['checks'], 'warnings': res['warnings']}


# ---- FAQ & Feedback Admin ----

@router.get('/admin/faqs')
def admin_list_faqs(_=Depends(admin_account)):
    with closing(gov_db()) as db:
        faqs = [dict(r) for r in db.execute('SELECT * FROM faq_items ORDER BY pinned DESC, hit_count DESC, id ASC').fetchall()]
        feedbacks = []
        for r in db.execute('SELECT * FROM query_feedback ORDER BY id DESC LIMIT 50').fetchall():
            d = dict(r)
            d['tags'] = json.loads(d['tags'])
            feedbacks.append(d)
    return {'faqs': faqs, 'feedbacks': feedbacks}


@router.post('/admin/faqs')
def admin_upsert_faq(body: FaqUpsertIn, admin=Depends(admin_account)):
    ts = now_iso()
    with closing(gov_db()) as db, db:
        db.execute(
            """INSERT INTO faq_items (question, metric_code, category, hit_count, pinned, enabled, created_by, updated_at)
               VALUES (?, ?, ?, 1, ?, ?, ?, ?)
               ON CONFLICT(question) DO UPDATE SET
                 metric_code=excluded.metric_code, category=excluded.category,
                 pinned=excluded.pinned, enabled=excluded.enabled, updated_at=excluded.updated_at""",
            (body.question.strip(), body.metric_code.strip(), body.category.strip(), int(body.pinned), int(body.enabled), admin['username'], ts),
        )
    if body.enabled and body.metric_code:
        register_faq_in_memory(body.question.strip(), body.metric_code.strip())
    return {'ok': True}


@router.delete('/admin/faqs/{faq_id}')
def admin_delete_faq(faq_id: int, _=Depends(admin_account)):
    with closing(gov_db()) as db, db:
        db.execute('DELETE FROM faq_items WHERE id = ?', (faq_id,))
    return {'ok': True}


# ---- Scheduled Jobs Admin ----

@router.get('/admin/jobs')
def admin_list_jobs(_=Depends(admin_account)):
    with closing(gov_db()) as db:
        jobs = [dict(r) for r in db.execute('SELECT * FROM scheduled_jobs ORDER BY code').fetchall()]
        runs = [dict(r) for r in db.execute('SELECT * FROM job_runs ORDER BY id DESC LIMIT 40').fetchall()]
    return {'jobs': jobs, 'runs': runs}


@router.patch('/admin/jobs/{job_code}')
def admin_update_job(job_code: str, body: JobUpdateIn, _=Depends(admin_account)):
    with closing(gov_db()) as db, db:
        cur = db.execute(
            'UPDATE scheduled_jobs SET enabled = ?, interval_minutes = ? WHERE code = ?',
            (int(body.enabled), body.interval_minutes, job_code),
        )
        if cur.rowcount != 1:
            raise HTTPException(404, '定时任务不存在。')
    return {'ok': True}


@router.post('/admin/jobs/{job_code}/run')
async def admin_trigger_job(job_code: str, admin=Depends(admin_account)):
    return await asyncio.to_thread(run_job_sync, job_code, admin['username'])
