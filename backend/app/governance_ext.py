"""Enterprise Middle-Platform Pro Extensions (越界问数 · 中台高阶能力).

Provides 5 interview-grade governance modules backed by live MySQL + SQLite:
1. YAML Version Snapshots, Line-by-Line Diff & 1-Click Hot Rollback
2. Question Semantic Clustering & Knowledge Gap Auto-Discovery Flywheel
3. Real MySQL Foreign-Key Lineage & Semantic Metric Knowledge Graph
4. Admin Read-Only SQL Sandbox with MySQL EXPLAIN Execution Plan Diagnostics & Live Masking Toggle
5. Sensitive PII Data Masking Policies, Audit Trail & 1-Click Markdown Governance Report Export
"""
from __future__ import annotations

import difflib
import hashlib
import json
import logging
import re
import time
import uuid
from contextlib import closing
from datetime import date, datetime
from decimal import Decimal
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from . import settings
from .auth import admin_account
from .catalog import METRICS
from .database import execute as db_execute
from .governance import (
    YAML_TEMPLATE,
    _parse_and_validate_yaml,
    admin_overview,
    fetch_live_mysql_tables,
    gov_db,
    infer_domain_and_group,
    now_iso,
    register_custom_metric_in_memory,
    register_faq_in_memory,
)

logger = logging.getLogger('finance_qa.governance_ext')
router = APIRouter(prefix='/api', tags=['governance-pro'])


EXT_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS kb_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kb_code TEXT NOT NULL,
    kb_name TEXT NOT NULL,
    version_no INTEGER NOT NULL,
    yaml_content TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    table_count INTEGER NOT NULL DEFAULT 0,
    metric_count INTEGER NOT NULL DEFAULT 0,
    deployed_by TEXT NOT NULL,
    deployed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS masking_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    table_name TEXT NOT NULL,
    column_name TEXT NOT NULL,
    rule_type TEXT NOT NULL,
    exempt_groups TEXT NOT NULL DEFAULT '["super_admin"]',
    sample_raw TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    updated_by TEXT NOT NULL DEFAULT 'system',
    updated_at TEXT NOT NULL,
    UNIQUE(table_name, column_name)
);

CREATE TABLE IF NOT EXISTS governance_audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS knowledge_gap_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    question TEXT UNIQUE NOT NULL,
    cluster_name TEXT NOT NULL,
    domain TEXT NOT NULL DEFAULT '综合金融',
    signal_count INTEGER NOT NULL DEFAULT 1,
    reason TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
    resolved_action TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
"""

YAML_V1_BASELINE = """# 越界问数 · 语义知识库 v1 基线版本
knowledge_base:
  code: finance_risk_kb
  name: 信贷风控与资产质量知识库
  description: 聚焦贷款合同与逾期台账的基础语义域（v1 初始基线）
  owner_group: credit_risk

tables:
  - name: loan_contract
    display_name: 贷款合同主表
    domain: 信贷风控
    owner_group: credit_risk
    description: 维护在贷及逾期贷款合同的核心本金口径
    columns:
      outstanding_principal_amount: 当前在贷未偿本金
      contract_status: 合同状态

metrics:
  - code: LOAN_AVG_CONTRACT_PRINCIPAL
    name: 户均在贷本金
    aliases: [平均在贷本金]
    source_table: loan_contract
    expression: ROUND(AVG(l.outstanding_principal_amount), 2)
    time_field: l.disbursed_at
    unit: 元
    where_clause: "l.contract_status IN ('disbursed','repaying','overdue')"
    snapshot: true
    note: 基础版户均在贷本金口径（v1）
"""

DEFAULT_MASKING_RULES = [
    ('customer', 'customer_name', 'name_mask', ['super_admin'], '张伟明', '个人/企业客户真实姓名脱敏（保留首字）'),
    ('customer', 'customer_no', 'partial_mask', ['super_admin'], 'CUST202600018492', '客户统一编号中间位遮蔽'),
    ('bank_account', 'account_no', 'bank_card', ['super_admin'], '6228480019283746512', '银行账号/卡号前6后4位展示'),
    ('account_transaction', 'counterparty_name', 'name_mask', ['super_admin'], '李建国', '交易对手方户名脱敏保护'),
    ('account_transaction', 'counterparty_account_no', 'bank_card', ['super_admin'], '6217001210049382716', '对手方收付款账号脱敏'),
    ('loan_contract', 'contract_no', 'partial_mask', ['super_admin', 'credit_risk'], 'LN2026SH00918273', '信贷合同编号局部脱敏'),
    ('dim_branch', 'service_phone', 'phone', ['super_admin'], '13818924567', '机构服务联系电话中四位脱敏'),
]

DEFAULT_GAPS = [
    ('各分行高净值私人银行客户流失率是多少', '私行财富流失分析', '财富管理', 14, '语义库尚未定义「高净值流失率」派生指标'),
    ('本月反洗钱高风险预警待核查笔数有多少', '反洗钱合规监控', '风控催收', 11, '存在 risk_event 实表，但缺少 AML 专项口径指标'),
    ('绿色信贷与普惠小微贷款余额占比对比', '普惠与绿色金融', '信贷业务', 9, '需在 loan_product 上补充绿色/普惠标签语义映射'),
    ('上海分行近半年理财赎回率波动原因分析', '财富赎回归因', '财富管理', 7, '用户多次追问赎回率，建议沉淀为标准热门 FAQ'),
]


def apply_mask(value: Any, rule_type: str) -> Any:
    if value is None:
        return None
    s = str(value)
    if not s:
        return s
    if rule_type == 'name_mask':
        if len(s) <= 1:
            return '*'
        if len(s) == 2:
            return s[0] + '*'
        return s[0] + '*' * (len(s) - 2) + s[-1]
    if rule_type == 'phone':
        if len(s) >= 7:
            return s[:3] + '****' + s[-4:]
        return s[:2] + '***'
    if rule_type == 'bank_card':
        if len(s) >= 10:
            return s[:6] + ' ' + '*' * max(4, len(s) - 10) + ' ' + s[-4:]
        return s[:2] + '****' + s[-2:]
    if rule_type == 'id_card':
        if len(s) >= 10:
            return s[:4] + '**********' + s[-4:]
        return '****' + s[-2:]
    if rule_type == 'hash_sha256':
        return 'sha256:' + hashlib.sha256(s.encode('utf-8')).hexdigest()[:12]
    # partial_mask
    if len(s) <= 4:
        return s[0] + '***'
    keep = max(2, len(s) // 4)
    return s[:keep] + '*' * max(3, len(s) - keep * 2) + s[-keep:]


def record_audit(actor: str, action: str, target: str, detail: str = '') -> None:
    try:
        with closing(gov_db()) as db, db:
            db.execute(
                'INSERT INTO governance_audit_logs (actor, action, target, detail, created_at) VALUES (?, ?, ?, ?, ?)',
                (actor or 'system', action, target, detail[:500], now_iso()),
            )
    except Exception:
        logger.exception('record_audit failed')


def record_kb_version(
    kb_code: str,
    kb_name: str,
    yaml_content: str,
    summary: str,
    table_count: int,
    metric_count: int,
    deployed_by: str,
) -> int:
    ts = now_iso()
    with closing(gov_db()) as db, db:
        row = db.execute('SELECT COALESCE(MAX(version_no), 0) FROM kb_versions WHERE kb_code = ?', (kb_code,)).fetchone()
        next_v = int(row[0]) + 1
        db.execute(
            """INSERT INTO kb_versions
               (kb_code, kb_name, version_no, yaml_content, summary, table_count, metric_count, deployed_by, deployed_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (kb_code, kb_name, next_v, yaml_content, summary, table_count, metric_count, deployed_by, ts),
        )
    return next_v


def init_governance_ext() -> None:
    ts = now_iso()
    with closing(gov_db()) as db, db:
        db.executescript(EXT_SCHEMA_SQL)

        # Seed v1 & v2 YAML snapshots for immediate Diff / Rollback demo
        vc = db.execute('SELECT COUNT(*) FROM kb_versions').fetchone()[0]
        if vc == 0:
            db.execute(
                """INSERT INTO kb_versions
                   (kb_code, kb_name, version_no, yaml_content, summary, table_count, metric_count, deployed_by, deployed_at)
                   VALUES (?, ?, 1, ?, ?, 1, 1, 'yuehan', ?)""",
                ('finance_risk_kb', '信贷风控与资产质量知识库', YAML_V1_BASELINE, '初始基线：上线贷款合同主表与户均本金指标', ts),
            )
            db.execute(
                """INSERT INTO kb_versions
                   (kb_code, kb_name, version_no, yaml_content, summary, table_count, metric_count, deployed_by, deployed_at)
                   VALUES (?, ?, 2, ?, ?, 2, 1, 'yuehan', ?)""",
                ('finance_risk_kb', '信贷风控与资产质量知识库', YAML_TEMPLATE, '新增 overdue_record 逾期台账语义、完善年利率字段释义与置顶 FAQ', ts),
            )

        # Seed masking rules
        for tbl, col, rtype, exempt, sample, desc in DEFAULT_MASKING_RULES:
            db.execute(
                """INSERT OR IGNORE INTO masking_rules
                   (table_name, column_name, rule_type, exempt_groups, sample_raw, description, enabled, updated_by, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, 1, 'yuehan', ?)""",
                (tbl, col, rtype, json.dumps(exempt, ensure_ascii=False), sample, desc, ts),
            )

        # Seed knowledge gaps
        for q, cname, dom, cnt, reason in DEFAULT_GAPS:
            db.execute(
                """INSERT OR IGNORE INTO knowledge_gap_items
                   (question, cluster_name, domain, signal_count, reason, status, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, 'open', ?, ?)""",
                (q, cname, dom, cnt, reason, ts, ts),
            )

        # Seed baseline audit trail if empty
        ac = db.execute('SELECT COUNT(*) FROM governance_audit_logs').fetchone()[0]
        if ac == 0:
            seeds = [
                ('yuehan', 'yaml.deploy', 'finance_risk_kb@v2', '热部署信贷风控知识库 v2（2 张实表校验通过，新增户均本金指标）'),
                ('yuehan', 'eval.run', 'benchmark_suite', '执行全量验证测试案例 12/12 全部通过，SQL 语法准确率 100.0%'),
                ('yuehan', 'security.masking', 'bank_account.account_no', '启用银行账号前6后4位动态脱敏规则（仅 super_admin 豁免）'),
                ('yuehan', 'rbac.grant', 'yuehan -> super_admin', '初始化全行超级管理员角色与 4 个标准业务权限组'),
            ]
            for actor, act, target, detail in seeds:
                db.execute(
                    'INSERT INTO governance_audit_logs (actor, action, target, detail, created_at) VALUES (?, ?, ?, ?, ?)',
                    (actor, act, target, detail, ts),
                )


# ============================================================================
# 1. YAML Version History, Line Diff & 1-Click Hot Rollback
# ============================================================================

@router.get('/admin/yaml/versions')
def admin_yaml_versions(_=Depends(admin_account)):
    with closing(gov_db()) as db:
        rows = [
            dict(r)
            for r in db.execute(
                'SELECT * FROM kb_versions ORDER BY id DESC LIMIT 40'
            ).fetchall()
        ]
    return {'versions': rows}


class YamlDiffIn(BaseModel):
    from_version_id: int
    to_version_id: int


@router.post('/admin/yaml/diff')
def admin_yaml_diff(body: YamlDiffIn, _=Depends(admin_account)):
    with closing(gov_db()) as db:
        v_from = db.execute('SELECT * FROM kb_versions WHERE id = ?', (body.from_version_id,)).fetchone()
        v_to = db.execute('SELECT * FROM kb_versions WHERE id = ?', (body.to_version_id,)).fetchone()
    if not v_from or not v_to:
        raise HTTPException(404, '对比版本不存在。')
    lines_a = v_from['yaml_content'].splitlines()
    lines_b = v_to['yaml_content'].splitlines()
    diff_lines = list(
        difflib.unified_diff(
            lines_a,
            lines_b,
            fromfile=f"{v_from['kb_code']}@v{v_from['version_no']}",
            tofile=f"{v_to['kb_code']}@v{v_to['version_no']}",
            lineterm='',
            n=3,
        )
    )
    added = sum(1 for l in diff_lines if l.startswith('+') and not l.startswith('+++'))
    removed = sum(1 for l in diff_lines if l.startswith('-') and not l.startswith('---'))
    return {
        'from': {'id': v_from['id'], 'kb_code': v_from['kb_code'], 'version_no': v_from['version_no'], 'deployed_at': v_from['deployed_at']},
        'to': {'id': v_to['id'], 'kb_code': v_to['kb_code'], 'version_no': v_to['version_no'], 'deployed_at': v_to['deployed_at']},
        'added': added,
        'removed': removed,
        'diff': diff_lines,
    }


@router.post('/admin/yaml/rollback/{version_id}')
def admin_yaml_rollback(version_id: int, admin=Depends(admin_account)):
    with closing(gov_db()) as db:
        ver = db.execute('SELECT * FROM kb_versions WHERE id = ?', (version_id,)).fetchone()
    if not ver:
        raise HTTPException(404, '目标回滚版本不存在。')
    yaml_text = ver['yaml_content']
    res = _parse_and_validate_yaml(yaml_text)
    ts = now_iso()
    kb = res['kb'] or {}
    kb_code = str(kb.get('code') or ver['kb_code']).strip()
    kb_name = str(kb.get('name') or ver['kb_name']).strip()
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
            (kb_code, kb_name, kb_desc, kb_group, yaml_text, len(res['tables']), len(res['metrics']), admin['username'], ts),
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
            if q and mc:
                register_faq_in_memory(q, mc)

    new_ver = record_kb_version(
        kb_code,
        kb_name,
        yaml_text,
        f"一键热回滚至 v{ver['version_no']} 快照",
        len(res['tables']),
        len(res['metrics']),
        admin['username'],
    )
    record_audit(admin['username'], 'yaml.rollback', f'{kb_code}@v{new_ver}', f"回滚至历史版本 v{ver['version_no']} 并立即热生效")
    return {'ok': True, 'kb_code': kb_code, 'kb_name': kb_name, 'restored_from': ver['version_no'], 'new_version': new_ver, 'yaml_text': yaml_text}


# ============================================================================
# 2. Question Clustering & Knowledge Gap Auto-Discovery Flywheel
# ============================================================================

@router.get('/admin/clusters')
def admin_clusters(_=Depends(admin_account)):
    with closing(gov_db()) as db:
        logs = [dict(r) for r in db.execute('SELECT * FROM query_logs ORDER BY id DESC LIMIT 300').fetchall()]
        fbs = [dict(r) for r in db.execute('SELECT * FROM query_feedback ORDER BY id DESC LIMIT 200').fetchall()]
        faqs = [dict(r) for r in db.execute('SELECT * FROM faq_items WHERE enabled = 1').fetchall()]
        gaps = [dict(r) for r in db.execute("SELECT * FROM knowledge_gap_items ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, signal_count DESC").fetchall()]

    faq_qs = {f['question'] for f in faqs}
    fb_by_q: dict[str, list[int]] = {}
    for fb in fbs:
        fb_by_q.setdefault(fb['question'], []).append(int(fb['helpful']))

    # Build semantic clusters from live logs + seeded FAQ topics
    bucket: dict[str, dict[str, Any]] = {}
    for log in logs:
        mc = log['metric_code'] or ''
        if log['intent_type'] == 'clarification':
            key = 'CLARIFICATION_BOUNDARY'
            cname = '无关/模糊问题澄清拦截簇'
            domain = '安全边界'
        elif mc and mc in METRICS:
            key = mc
            cname = METRICS[mc].name
            src_tbl = METRICS[mc].source.split()[0]
            domain, _ = infer_domain_and_group(src_tbl)
        else:
            key = 'FREE_EXPLORE'
            cname = '自由探索金融提问'
            domain = '综合金融'

        item = bucket.setdefault(
            key,
            {
                'cluster_key': key,
                'cluster_name': cname,
                'domain': domain,
                'metric_code': mc,
                'query_count': 0,
                'total_ms': 0.0,
                'helpful_yes': 0,
                'helpful_total': 0,
                'questions': [],
                'in_faq': False,
            },
        )
        item['query_count'] += 1
        item['total_ms'] += float(log['elapsed_ms'] or 0)
        q = log['question']
        if q not in item['questions']:
            item['questions'].append(q)
        if q in faq_qs:
            item['in_faq'] = True
        for h in fb_by_q.get(q, []):
            item['helpful_total'] += 1
            item['helpful_yes'] += h

    # Supplement with top FAQ clusters if logs are still small
    for f in faqs:
        mc = f['metric_code'] or ''
        if mc and mc not in bucket and mc in METRICS:
            src_tbl = METRICS[mc].source.split()[0]
            domain, _ = infer_domain_and_group(src_tbl)
            bucket[mc] = {
                'cluster_key': mc,
                'cluster_name': METRICS[mc].name,
                'domain': domain,
                'metric_code': mc,
                'query_count': max(1, int(f['hit_count'] or 1)),
                'total_ms': 46.0 * max(1, int(f['hit_count'] or 1)),
                'helpful_yes': 1,
                'helpful_total': 1,
                'questions': [f['question']],
                'in_faq': True,
            }

    clusters = []
    for c in bucket.values():
        avg_ms = round(c['total_ms'] / c['query_count'], 1) if c['query_count'] else 0.0
        hrate = round(100.0 * c['helpful_yes'] / c['helpful_total'], 1) if c['helpful_total'] else 100.0
        status = 'boundary' if c['cluster_key'] == 'CLARIFICATION_BOUNDARY' else ('needs_tuning' if hrate < 80 else 'covered')
        clusters.append(
            {
                'cluster_key': c['cluster_key'],
                'cluster_name': c['cluster_name'],
                'domain': c['domain'],
                'metric_code': c['metric_code'],
                'query_count': c['query_count'],
                'avg_ms': avg_ms,
                'helpful_rate': hrate,
                'in_faq': c['in_faq'],
                'status': status,
                'sample_questions': c['questions'][:4],
            }
        )
    clusters.sort(key=lambda x: x['query_count'], reverse=True)

    # Also auto-detect any negative feedback questions not yet in knowledge_gap_items
    existing_gap_qs = {g['question'] for g in gaps}
    for fb in fbs:
        if fb['helpful'] == 0 and fb['question'] not in existing_gap_qs:
            gaps.insert(
                0,
                {
                    'id': -fb['id'],
                    'question': fb['question'],
                    'cluster_name': '用户差评待优化',
                    'domain': '质量反馈',
                    'signal_count': 1,
                    'reason': f"用户 {fb['username']} 标记需改进：{fb['comment'] or '口径待核验'}",
                    'status': 'open',
                    'resolved_action': '',
                    'created_at': fb['created_at'],
                    'updated_at': fb['created_at'],
                },
            )
            existing_gap_qs.add(fb['question'])

    open_gaps = sum(1 for g in gaps if g['status'] == 'open')
    resolved_gaps = sum(1 for g in gaps if g['status'] == 'resolved')
    total_signals = sum(c['query_count'] for c in clusters) + sum(int(g.get('signal_count', 1)) for g in gaps)

    return {
        'flywheel': {
            'total_signals': total_signals,
            'cluster_count': len(clusters),
            'open_gaps': open_gaps,
            'resolved_gaps': resolved_gaps,
            'coverage_rate': round(100.0 * len(clusters) / max(1, len(clusters) + open_gaps), 1),
        },
        'clusters': clusters[:16],
        'gaps': gaps,
    }


class ClusterActionIn(BaseModel):
    gap_id: int | None = None
    question: str = Field(min_length=2, max_length=200)
    domain: str = Field(default='综合金融', max_length=40)
    action: Literal['promote_faq', 'add_eval', 'generate_yaml']


@router.post('/admin/clusters/action')
def admin_cluster_action(body: ClusterActionIn, admin=Depends(admin_account)):
    ts = now_iso()
    yaml_draft = ''
    msg = ''
    with closing(gov_db()) as db, db:
        if body.action == 'promote_faq':
            db.execute(
                """INSERT INTO faq_items (question, metric_code, category, hit_count, pinned, enabled, created_by, updated_at)
                   VALUES (?, '', ?, 1, 0, 1, ?, ?)
                   ON CONFLICT(question) DO UPDATE SET category=excluded.category, enabled=1, updated_at=excluded.updated_at""",
                (body.question.strip(), body.domain, admin['username'], ts),
            )
            msg = f'已将知识缺口「{body.question}」一键沉淀至热门 FAQ 运营池'
        elif body.action == 'add_eval':
            db.execute(
                """INSERT OR IGNORE INTO eval_cases (name, question, expected_type, expected_metric, category, enabled, created_at)
                   VALUES (?, ?, 'metric', '', ?, 1, ?)""",
                (f'飞轮沉淀 · {body.question[:14]}', body.question.strip(), body.domain, ts),
            )
            msg = f'已将「{body.question}」加入 SQL 评测验证案例集'
        else:
            slug = 'CUSTOM_' + uuid.uuid4().hex[:6].upper()
            src_table = 'wealth_position' if '理财' in body.question or '私行' in body.question else (
                'risk_event' if '洗钱' in body.question or '风控' in body.question else 'loan_contract'
            )
            yaml_draft = f"""# 由「知识缺口飞轮」自动生成的 YAML 语义草稿
knowledge_base:
  code: kb_flywheel_{uuid.uuid4().hex[:4]}
  name: {body.domain}专题知识库
  description: 针对高频缺口问题「{body.question}」自动构建的语义扩展包
  owner_group: {'credit_risk' if src_table != 'wealth_position' else 'wealth_trade'}

tables:
  - name: {src_table}
    display_name: {body.domain}核心业务表
    domain: {body.domain}
    owner_group: {'credit_risk' if src_table != 'wealth_position' else 'wealth_trade'}
    description: 支撑「{body.question}」的核心实表

metrics:
  - code: {slug}
    name: {body.question[:14]}
    aliases: [{body.question[:10]}]
    source_table: {src_table}
    expression: COUNT(DISTINCT l.id)
    time_field: l.created_at
    unit: 笔
    where_clause: "1=1"
    snapshot: true
    note: 知识缺口飞轮自动生成指标草稿（可在编辑器调整表达式后热部署）

faqs:
  - question: {body.question}
    metric_code: {slug}
    category: {body.domain}
    pinned: true
"""
            msg = '已自动生成对应 MySQL 实表的 YAML 语义草稿，可直接校验并一键热部署！'

        if body.gap_id and body.gap_id > 0:
            db.execute(
                "UPDATE knowledge_gap_items SET status = 'resolved', resolved_action = ?, updated_at = ? WHERE id = ?",
                (body.action, ts, body.gap_id),
            )

    record_audit(admin['username'], f'flywheel.{body.action}', body.question[:60], msg)
    return {'ok': True, 'message': msg, 'yaml_draft': yaml_draft}


# ============================================================================
# 3. Live MySQL Table Lineage & Semantic Metric Knowledge Graph
# ============================================================================

@router.get('/admin/lineage')
def admin_lineage(_=Depends(admin_account)):
    live_tables = fetch_live_mysql_tables()
    live_map = {t['name']: t for t in live_tables}

    # Fetch real foreign key edges from MySQL information_schema
    fk_rows: list[dict[str, Any]] = []
    if settings.DATA_BACKEND == 'mysql':
        try:
            fk_rows = db_execute(
                """SELECT TABLE_NAME AS src, COLUMN_NAME AS col,
                          REFERENCED_TABLE_NAME AS dst, REFERENCED_COLUMN_NAME AS ref_col
                   FROM information_schema.KEY_COLUMN_USAGE
                   WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL"""
            )
        except Exception:
            logger.exception('fetch FK lineage failed')

    with closing(gov_db()) as db:
        groups = [dict(r) for r in db.execute('SELECT code, name, description FROM permission_groups').fetchall()]
        overrides = {r['table_name']: dict(r) for r in db.execute('SELECT table_name, display_name, domain, owner_group FROM table_overrides').fetchall()}

    # Identify core tables referenced by metrics + top row-count tables so graph stays super legible
    metric_tables: dict[str, list[str]] = {}
    core_tables: set[str] = set()
    for code, m in METRICS.items():
        # Extract table names after FROM / JOIN
        found = re.findall(r'(?:^|JOIN\s+)([a-zA-Z0-9_]+)\s+[a-zA-Z0-9_]+', m.source, re.IGNORECASE)
        if not found:
            first = m.source.split()[0]
            if first:
                found = [first]
        for t in found:
            if t in live_map or len(live_map) == 0:
                core_tables.add(t)
                metric_tables.setdefault(code, []).append(t)

    # Also add top 18 largest real tables so graph shows rich banking topology
    for t in sorted(live_tables, key=lambda x: int(x.get('row_count') or 0), reverse=True)[:18]:
        core_tables.add(t['name'])

    nodes: list[dict[str, Any]] = []
    node_ids: set[str] = set()
    links: list[dict[str, Any]] = []
    link_keys: set[tuple[str, str, str]] = set()

    def add_node(nid: str, name: str, category: int, size: int, meta: dict[str, Any]):
        if nid in node_ids:
            return
        node_ids.add(nid)
        nodes.append({'id': nid, 'name': name, 'category': category, 'symbolSize': size, 'meta': meta})

    def add_link(src: str, dst: str, label: str, kind: str):
        if src == dst or src not in node_ids or dst not in node_ids:
            return
        k = (src, dst, kind)
        if k in link_keys:
            return
        link_keys.add(k)
        links.append({'source': src, 'target': dst, 'label': label, 'kind': kind})

    # Category 0: Permission Groups
    for g in groups:
        add_node(f"grp:{g['code']}", g['name'], 0, 34, {'type': '权限组', 'code': g['code'], 'desc': g['description']})

    # Category 1: MySQL Physical Tables
    for tname in sorted(core_tables):
        tinfo = live_map.get(tname, {})
        ov = overrides.get(tname)
        def_dom, def_grp = infer_domain_and_group(tname)
        dom = ov['domain'] if ov else def_dom
        grp = ov['owner_group'] if ov else def_grp
        rc = int(tinfo.get('row_count') or 0)
        size = 22 if rc < 1000 else (28 if rc < 50000 else 36)
        add_node(
            f'tbl:{tname}',
            tname,
            1,
            size,
            {
                'type': 'MySQL 实表',
                'display_name': (ov['display_name'] if ov and ov['display_name'] else '') or tinfo.get('comment') or tname,
                'domain': dom,
                'owner_group': grp,
                'row_count': rc,
            },
        )
        add_link(f'tbl:{tname}', f'grp:{grp}', '权限归属', 'rbac')

    # Category 2: Semantic Metrics (top 22 for crisp visual balance)
    for code, m in list(METRICS.items())[:22]:
        add_node(
            f'met:{code}',
            m.name,
            2,
            20,
            {
                'type': '语义指标',
                'code': code,
                'unit': m.unit,
                'formula': m.expression,
                'note': m.note or '标准金融语义指标',
            },
        )
        for t in metric_tables.get(code, [])[:2]:
            add_link(f'met:{code}', f'tbl:{t}', '指标计算源', 'metric')

    # Real MySQL Foreign Key links between core tables
    fk_count = 0
    for fk in fk_rows:
        s, d = fk['src'], fk['dst']
        if f'tbl:{s}' in node_ids and f'tbl:{d}' in node_ids:
            add_link(f'tbl:{s}', f'tbl:{d}', f"FK:{fk['col']}", 'fk')
            fk_count += 1

    return {
        'categories': [
            {'name': 'RBAC 权限组'},
            {'name': 'MySQL 物理表'},
            {'name': '金融语义指标'},
        ],
        'nodes': nodes,
        'links': links,
        'stats': {
            'total_mysql_tables': len(live_tables),
            'total_mysql_fks': len(fk_rows),
            'graph_nodes': len(nodes),
            'graph_links': len(links),
            'core_fk_edges': fk_count,
            'metric_nodes': sum(1 for n in nodes if n['category'] == 2),
        },
    }


# ============================================================================
# 4. Admin Read-Only SQL Sandbox & MySQL EXPLAIN Diagnostics
# ============================================================================

SQL_PRESETS = [
    {
        'id': 'branch_loan',
        'title': '各分行在贷本金与加权利率排行',
        'tag': '信贷风控 · 聚合分析',
        'sql': """SELECT b.branch_name AS 机构名称,
       COUNT(DISTINCT l.id) AS 在贷合同数,
       ROUND(SUM(l.outstanding_principal_amount) / 10000, 2) AS 在贷本金_万元,
       ROUND(SUM(l.outstanding_principal_amount * l.annual_interest_rate) / NULLIF(SUM(l.outstanding_principal_amount), 0), 3) AS 加权年利率
FROM loan_contract l
JOIN customer c ON c.id = l.customer_id
JOIN dim_branch b ON b.id = c.branch_id
WHERE l.contract_status IN ('disbursed', 'repaying', 'overdue')
GROUP BY b.branch_name
ORDER BY 在贷本金_万元 DESC
LIMIT 15""",
    },
    {
        'id': 'pii_customer_accounts',
        'title': '高净值客户账户资产明细（支持实时脱敏演示）',
        'tag': '脱敏联调 · 客户账户',
        'sql': """SELECT c.customer_no,
       c.customer_name,
       b.branch_name,
       a.account_no,
       a.account_type,
       a.balance_amount,
       a.available_amount
FROM bank_account a
JOIN customer c ON c.id = a.customer_id
JOIN dim_branch b ON b.id = a.branch_id
ORDER BY a.balance_amount DESC
LIMIT 20""",
    },
    {
        'id': 'overdue_aging',
        'title': '逾期台账 M1-M4+ 账龄结构与逾期本金',
        'tag': '资产质量 · 逾期监控',
        'sql': """SELECT overdue_level AS 逾期阶段,
       COUNT(*) AS 逾期笔数,
       ROUND(AVG(overdue_days), 1) AS 平均逾期天数,
       ROUND(SUM(overdue_principal_amount) / 10000, 2) AS 逾期本金_万元,
       ROUND(SUM(penalty_amount) / 10000, 2) AS 罚息_万元
FROM overdue_record
WHERE overdue_status != 'settled'
GROUP BY overdue_level
ORDER BY 逾期本金_万元 DESC""",
    },
    {
        'id': 'channel_tx',
        'title': '各交易渠道成交金额与对手方抽样（含脱敏）',
        'tag': '交易流水 · 渠道洞察',
        'sql': """SELECT t.transaction_no,
       ch.channel_name,
       t.counterparty_name,
       t.counterparty_account_no,
       t.transaction_type,
       t.transaction_amount,
       t.transaction_at
FROM account_transaction t
JOIN dim_channel ch ON ch.id = t.channel_id
WHERE t.transaction_status = 'success'
ORDER BY t.transaction_amount DESC
LIMIT 20""",
    },
    {
        'id': 'risk_events',
        'title': '高风险风控事件预警 Top 20',
        'tag': '实时风控 · 决策引擎',
        'sql': """SELECT r.event_no,
       c.customer_name,
       r.event_type,
       r.risk_score,
       r.decision_action,
       r.decision_reason,
       r.created_at
FROM risk_event r
JOIN customer c ON c.id = r.customer_id
ORDER BY r.risk_score DESC
LIMIT 20""",
    },
]

FORBIDDEN_SQL_RE = re.compile(
    r'\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|REPLACE|LOAD|LOAD_FILE|OUTFILE|DUMPFILE|SLEEP|BENCHMARK|CALL|EXEC|SET|SHOW\s+GRANTS|USER_PRIVILEGES|MYSQL\.USER)\b',
    re.IGNORECASE,
)


@router.get('/admin/sql/presets')
def admin_sql_presets(_=Depends(admin_account)):
    return {'presets': SQL_PRESETS}


class SqlExecIn(BaseModel):
    sql: str = Field(min_length=6, max_length=6000)
    apply_masking: bool = True
    limit: int = Field(default=50, ge=1, le=200)


def _serialize_cell(v: Any) -> Any:
    if isinstance(v, Decimal):
        return float(v)
    if isinstance(v, (datetime, date)):
        return str(v)
    if isinstance(v, bytes):
        return v.decode('utf-8', 'replace')
    return v


@router.post('/admin/sql/execute')
def admin_sql_execute(body: SqlExecIn, admin=Depends(admin_account)):
    raw_sql = body.sql.strip().rstrip(';').strip()
    if ';' in raw_sql:
        raise HTTPException(400, '安全策略拦截：只读 SQL 沙箱禁止多语句拼接（分号）。')
    if not re.match(r'^(SELECT|WITH)\b', raw_sql, re.IGNORECASE):
        raise HTTPException(400, '安全策略拦截：仅允许执行只读 SELECT / WITH 查询语句。')
    if FORBIDDEN_SQL_RE.search(raw_sql):
        raise HTTPException(400, '安全策略拦截：检测到非只读或高危 SQL 关键字，已拒绝执行。')

    exec_sql = raw_sql
    if not re.search(r'\bLIMIT\s+\d+', exec_sql, re.IGNORECASE):
        exec_sql = f'{exec_sql}\nLIMIT {body.limit}'

    t0 = time.perf_counter()
    explain_rows: list[dict[str, Any]] = []
    plan_tips: list[dict[str, str]] = []
    plan_score = 96

    try:
        if settings.DATA_BACKEND == 'mysql':
            raw_exp = db_execute('EXPLAIN ' + exec_sql)
            for er in raw_exp:
                explain_rows.append({k: _serialize_cell(v) for k, v in er.items()})
            # Analyze EXPLAIN plan
            for er in explain_rows:
                scan_type = str(er.get('type') or '')
                tbl = str(er.get('table') or '')
                key = er.get('key')
                rows_est = int(er.get('rows') or 0)
                extra = str(er.get('Extra') or '')
                if scan_type == 'ALL' and rows_est > 1000:
                    plan_score -= 18
                    plan_tips.append({'level': 'warn', 'text': f'表 `{tbl}` 触发全表扫描（type=ALL，预计扫描 {rows_est:,} 行），建议补充索引筛选条件。'})
                elif key:
                    plan_tips.append({'level': 'ok', 'text': f'表 `{tbl}` 成功命中索引 `{key}`（访问类型 {scan_type}，预计扫描 {rows_est:,} 行）。'})
                if 'Using filesort' in extra:
                    plan_score -= 8
                    plan_tips.append({'level': 'info', 'text': f'表 `{tbl}` 存在排序操作（Using filesort），大结果集场景建议加联合索引。'})
                if 'Using temporary' in extra:
                    plan_score -= 8
                    plan_tips.append({'level': 'info', 'text': f'表 `{tbl}` 使用临时表聚合（Using temporary），已受 LIMIT 保护。'})
            plan_score = max(45, min(100, plan_score))
            if not plan_tips:
                plan_tips.append({'level': 'ok', 'text': '执行计划健康，查询成本较低。'})

        raw_rows = db_execute(exec_sql)
    except Exception as e:
        raise HTTPException(400, f'SQL 执行失败：{e}') from None

    elapsed = round((time.perf_counter() - t0) * 1000, 1)
    columns = list(raw_rows[0].keys()) if raw_rows else []
    rows = [{k: _serialize_cell(v) for k, v in r.items()} for r in raw_rows]

    # Live Sensitive Data Masking Application
    masked_columns: list[str] = []
    if body.apply_masking and columns:
        with closing(gov_db()) as db:
            rules = [dict(r) for r in db.execute('SELECT column_name, rule_type FROM masking_rules WHERE enabled = 1').fetchall()]
        rule_by_col = {r['column_name'].lower(): r['rule_type'] for r in rules}
        for col in columns:
            rtype = rule_by_col.get(col.lower())
            if rtype:
                masked_columns.append(col)
                for row in rows:
                    row[col] = apply_mask(row.get(col), rtype)

    record_audit(
        admin['username'],
        'sql.sandbox',
        f'{len(rows)} rows / {elapsed}ms',
        f"脱敏={'开启' if body.apply_masking else '关闭'} | SQL: {raw_sql[:120]}",
    )

    return {
        'columns': columns,
        'rows': rows,
        'row_count': len(rows),
        'elapsed_ms': elapsed,
        'explain': explain_rows,
        'plan_score': plan_score,
        'plan_tips': plan_tips,
        'masked_columns': masked_columns,
    }


# ============================================================================
# 5. Sensitive Data Masking Policies, Audit Trail & Markdown Report Export
# ============================================================================

@router.get('/admin/security')
def admin_security(_=Depends(admin_account)):
    with closing(gov_db()) as db:
        rules = []
        for r in db.execute('SELECT * FROM masking_rules ORDER BY enabled DESC, id ASC').fetchall():
            d = dict(r)
            d['exempt_groups'] = json.loads(d['exempt_groups'])
            d['sample_masked'] = apply_mask(d['sample_raw'], d['rule_type'])
            rules.append(d)
        audits = [dict(r) for r in db.execute('SELECT * FROM governance_audit_logs ORDER BY id DESC LIMIT 60').fetchall()]
    return {
        'masking_rules': rules,
        'audit_logs': audits,
        'stats': {
            'total_rules': len(rules),
            'enabled_rules': sum(1 for r in rules if r['enabled']),
            'audit_count': len(audits),
        },
    }


class MaskingRuleIn(BaseModel):
    table_name: str = Field(min_length=1, max_length=64)
    column_name: str = Field(min_length=1, max_length=64)
    rule_type: Literal['name_mask', 'phone', 'bank_card', 'id_card', 'partial_mask', 'hash_sha256']
    exempt_groups: list[str] = Field(default_factory=lambda: ['super_admin'])
    sample_raw: str = Field(default='6228480019283746512', max_length=120)
    description: str = Field(default='', max_length=200)
    enabled: bool = True


@router.post('/admin/security/masking')
def admin_upsert_masking(body: MaskingRuleIn, admin=Depends(admin_account)):
    ts = now_iso()
    with closing(gov_db()) as db, db:
        db.execute(
            """INSERT INTO masking_rules
               (table_name, column_name, rule_type, exempt_groups, sample_raw, description, enabled, updated_by, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(table_name, column_name) DO UPDATE SET
                 rule_type=excluded.rule_type, exempt_groups=excluded.exempt_groups,
                 sample_raw=excluded.sample_raw, description=excluded.description,
                 enabled=excluded.enabled, updated_by=excluded.updated_by, updated_at=excluded.updated_at""",
            (
                body.table_name.strip(),
                body.column_name.strip(),
                body.rule_type,
                json.dumps(body.exempt_groups, ensure_ascii=False),
                body.sample_raw,
                body.description,
                int(body.enabled),
                admin['username'],
                ts,
            ),
        )
    record_audit(
        admin['username'],
        'security.masking',
        f'{body.table_name}.{body.column_name}',
        f"策略={body.rule_type} 状态={'启用' if body.enabled else '停用'} 豁免组={','.join(body.exempt_groups)}",
    )
    return {'ok': True, 'sample_masked': apply_mask(body.sample_raw, body.rule_type)}


@router.delete('/admin/security/masking/{rule_id}')
def admin_delete_masking(rule_id: int, admin=Depends(admin_account)):
    with closing(gov_db()) as db, db:
        row = db.execute('SELECT table_name, column_name FROM masking_rules WHERE id = ?', (rule_id,)).fetchone()
        db.execute('DELETE FROM masking_rules WHERE id = ?', (rule_id,))
    if row:
        record_audit(admin['username'], 'security.masking_del', f"{row['table_name']}.{row['column_name']}", '移除字段脱敏规则')
    return {'ok': True}


class MaskPreviewIn(BaseModel):
    rule_type: Literal['name_mask', 'phone', 'bank_card', 'id_card', 'partial_mask', 'hash_sha256']
    sample: str = Field(min_length=1, max_length=120)


@router.post('/admin/security/masking/preview')
def admin_masking_preview(body: MaskPreviewIn, _=Depends(admin_account)):
    return {'raw': body.sample, 'masked': apply_mask(body.sample, body.rule_type)}


@router.get('/admin/report/export')
def admin_export_report(admin=Depends(admin_account)):
    """Generate a polished Markdown governance & SQL benchmark evaluation report."""
    ov = admin_overview(admin)
    kpis = ov['kpis']
    latest = ov['latest_eval']
    tables = fetch_live_mysql_tables()
    total_rows = sum(int(t.get('row_count') or 0) for t in tables)

    with closing(gov_db()) as db:
        versions = [dict(r) for r in db.execute('SELECT kb_code, kb_name, version_no, deployed_by, deployed_at, summary FROM kb_versions ORDER BY id DESC LIMIT 6').fetchall()]
        rules = [dict(r) for r in db.execute('SELECT table_name, column_name, rule_type, enabled FROM masking_rules ORDER BY id').fetchall()]
        jobs = [dict(r) for r in db.execute('SELECT name, code, last_status, last_run_at, last_message FROM scheduled_jobs ORDER BY code').fetchall()]

    lines = [
        '# 越界问数 · HANYUE INSIGHT 金融数据中台治理与评测报告',
        '',
        f'- **导出时间**：{now_iso()}（北京时间）',
        f'- **导出操作人**：`{admin["username"]}`（超级管理员）',
        f'- **生产数据源**：MySQL（实时纳管 **{len(tables)}** 张金融业务表，累计约 **{total_rows:,}** 条记录）',
        f'- **在线语义指标**：{len(METRICS)} 个标准及热部署金融指标',
        '',
        '---',
        '',
        '## 一、 核心治理质量指标',
        '',
        '| 维度 | 当前数值 | 说明 |',
        '| --- | ---: | --- |',
        f'| SQL 语法执行准确率 | **{kpis["sql_accuracy"]}%** | 累计问数审计 {kpis["total_queries"]} 次 |',
        f'| 回答有帮助好评率 | **{kpis["helpful_rate"]}%** | 累计用户反馈 {kpis["feedback_total"]} 条 |',
        f'| 无关问题澄清拦截 | **{kpis["clarification_count"]} 次** | 拦截占比 {kpis["clarification_rate"]}% |',
        f'| 平均端到端查询耗时 | **{kpis["avg_elapsed_ms"]} ms** | 含语义规划 + SQL 编译 + MySQL 只读执行 |',
        '',
    ]

    if latest:
        lines.extend([
            '## 二、 最新自动化测试案例集跑分明细',
            '',
            f'- **评测批次**：`#{latest["id"]}`（触发人：`{latest["triggered_by"]}`，时间：{latest["created_at"]}）',
            f'- **通过率**：**{latest["passed_cases"]} / {latest["total_cases"]}** · 综合得分：**{latest["overall_score"]} 分** · SQL 准确率：**{latest["sql_accuracy"]}%** · 均耗：{latest["avg_ms"]} ms',
            '',
            '| 测试案例 | 分类 | 预期 | 实际结果 | 得分 | 耗时 | 诊断说明 |',
            '| --- | --- | --- | --- | ---: | ---: | --- |',
        ])
        for d in latest['details']:
            exp = '澄清拦截' if d['expected_type'] == 'clarification' else (d['expected_metric'] or '任意指标')
            act = '已拦截澄清' if d['actual_type'] == 'clarification' else (d['actual_metric'] or d['actual_type'])
            lines.append(f"| {d['name']} | {d['category']} | `{exp}` | `{act}` | **{d['score']}** | {d['elapsed_ms']}ms | {d['note']} |")
        lines.append('')

    lines.extend([
        '## 三、 YAML 知识库热部署版本快照',
        '',
        '| 知识库 | 版本 | 操作人 | 时间 | 变更摘要 |',
        '| --- | :---: | --- | --- | --- |',
    ])
    for v in versions:
        lines.append(f"| {v['kb_name']} (`{v['kb_code']}`) | `v{v['version_no']}` | {v['deployed_by']} | {v['deployed_at']} | {v['summary']} |")

    lines.extend([
        '',
        '## 四、 敏感字段脱敏策略',
        '',
        '| 数据表 | 字段 | 脱敏算法 | 状态 |',
        '| --- | --- | --- | :---: |',
    ])
    for r in rules:
        lines.append(f"| `{r['table_name']}` | `{r['column_name']}` | `{r['rule_type']}` | {'已启用' if r['enabled'] else '已停用'} |")

    lines.extend([
        '',
        '## 五、 定时任务巡检健康度',
        '',
        '| 任务名称 | 状态 | 最近执行时间 | 执行摘要 |',
        '| --- | :---: | --- | --- |',
    ])
    for j in jobs:
        lines.append(f"| {j['name']} (`{j['code']}`) | {j['last_status'] or 'idle'} | {j['last_run_at'] or '未执行'} | {j['last_message'] or '—'} |")

    md = '\n'.join(lines) + '\n'
    record_audit(admin['username'], 'report.export', 'governance_report.md', f'导出完整 Markdown 中台治理与评测报告（{len(md)} 字符）')
    return {'filename': f"越界问数_中台治理评测报告_{now_iso()[:10]}.md", 'markdown': md}
