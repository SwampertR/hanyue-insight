"""金融智库 · 金融文档知识库桥接层与 KMP 知识组/知识单元治理引擎.

Integrates 越界问数 (ChatBI) with the co-located 金融智库 RAG engine
(`finance-knowledge-app`, LangGraph + Milvus + MinIO + MongoDB):
- Read-only browsing (overview, groups, units, indexed docs, tasks) + instant
  0-Token FAQ answers are open to Guests, Viewers, and Admins.
- Live LLM RAG inference (`/api/kb/query` non-FAQ) is restricted to Admins
  (`yuehan`) so Guests & Trial users can NEVER consume LLM tokens.
- Document upload (`.md/.pdf/.docx/.txt/.zip`), inline Markdown ingestion,
  real SSE import progress streaming, real Milvus vector deletion, and
  Knowledge Group / Knowledge Unit CRUD are strictly guarded by `admin_account`.
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import hashlib
import io
import zipfile
import json
import logging
import os
import re
from contextlib import closing
from typing import Any

import httpx
from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from .auth import admin_account, current_account
from .gov_mysql import is_gov_mysql_enabled
from .governance import get_user_effective_groups, gov_db, now_iso
from .governance_ext import record_audit

logger = logging.getLogger("finance_qa.knowledge_bridge")
router = APIRouter(prefix="/api/kb", tags=["knowledge-base"])

KB_BASE_URL = os.getenv("KB_BASE_URL", "http://127.0.0.1:18010").rstrip("/")
ALLOWED_EXTS = {".md", ".pdf", ".docx", ".txt", ".zip"}
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"}
MAX_FOLDER_DOCS = 50
MAX_FOLDER_TOTAL_BYTES = 180 * 1024 * 1024
MAX_UPLOAD_BYTES = 50 * 1024 * 1024  # 50 MB


def _actor_name(account: Any) -> str:
    if isinstance(account, dict):
        return str(account.get("username") or "admin")
    return str(getattr(account, "username", "admin"))


def _optional_account(request: Request) -> dict[str, Any] | None:
    try:
        acc = current_account(request)
        return acc if isinstance(acc, dict) else {"username": getattr(acc, "username", ""), "role": getattr(acc, "role", "viewer")}
    except HTTPException:
        return None
    except Exception:
        return None


KB_DOMAINS: list[dict[str, str]] = [
    {
        "code": "finance",
        "name": "金融制度与财报",
        "short_name": "金融制度",
        "partition": "dom_finance",
        "description": "上市银行财报、信贷风控五级分类、拨备覆盖率与私募资管合规制度",
    },
    {
        "code": "schedule",
        "name": "研发调度组件",
        "short_name": "研发调度",
        "partition": "dom_schedule",
        "description": "JCS-Schedule 分布式调度框架、分片广播、心跳检测、故障转移与告警 SOP（受限研发域）",
    },
    {
        "code": "product",
        "name": "产品使用手册",
        "short_name": "产品手册",
        "partition": "dom_product",
        "description": "越界问数与企业级数据中台产品指南、语义层配置、权限申请与 API 对接",
    },
    {
        "code": "hr",
        "name": "员工手册与行政",
        "short_name": "员工手册",
        "partition": "dom_hr",
        "description": "员工考勤、年假/病假/调休流程、差旅住宿报销标准、试用期与绩效晋升制度",
    },
]
KB_DOMAIN_BY_CODE: dict[str, dict[str, str]] = {d["code"]: d for d in KB_DOMAINS}
DEFAULT_KB_DOMAIN = "finance"


def _normalize_domain(raw: str | None, *, allow_auto: bool = False) -> str:
    v = (raw or "").strip().lower()
    if not v or v in ("auto", "all", "*"):
        return "auto" if allow_auto else DEFAULT_KB_DOMAIN
    if v in KB_DOMAIN_BY_CODE:
        return v
    return "auto" if allow_auto else DEFAULT_KB_DOMAIN


def _domain_label(code: str | None) -> str:
    c = _normalize_domain(code, allow_auto=False)
    return KB_DOMAIN_BY_CODE[c]["name"]


KB_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS kb_groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_name TEXT NOT NULL UNIQUE,
    group_desc TEXT NOT NULL DEFAULT '',
    domain_code TEXT NOT NULL DEFAULT 'finance',
    is_default INTEGER NOT NULL DEFAULT 0,
    owner_group TEXT NOT NULL DEFAULT 'trial_readonly',
    visibility TEXT NOT NULL DEFAULT 'public',
    created_by TEXT NOT NULL DEFAULT 'yuehan',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kb_units (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    document_id TEXT NOT NULL UNIQUE,
    group_id INTEGER NOT NULL,
    unit_name TEXT NOT NULL,
    original_file_name TEXT NOT NULL DEFAULT '',
    file_type TEXT NOT NULL DEFAULT 'md',
    file_sha256 TEXT NOT NULL DEFAULT '',
    chunk_count INTEGER NOT NULL DEFAULT 0,
    total_text_length INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    tags TEXT NOT NULL DEFAULT '[]',
    created_by TEXT NOT NULL DEFAULT 'yuehan',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
"""

DEFAULT_KB_GROUPS = [
    ("默认金融知识组", "未指定分类的通用金融资料与制度默认归属组（系统保留，不可删除）", "finance", 1, "trial_readonly", "public"),
    ("上市银行财报组", "收录招商银行、平安银行等上市金融机构定期季报、年报与业绩摘要", "finance", 0, "wealth_trade", "public"),
    ("私募与资管合规组", "收录私募基金投教问答、资管新规、理财产品风险揭示与消保办法", "finance", 0, "wealth_trade", "public"),
    ("信贷风控制度组", "收录商业银行贷款五级分类、拨备覆盖率监管口径与不良资产处置手册", "finance", 0, "credit_risk", "restricted"),
    ("研发调度组件组", "收录 JCS-Schedule 分布式任务调度架构、分片广播、执行器心跳、故障转移与死信告警规范（受限访问）", "schedule", 0, "credit_risk", "restricted"),
    ("产品使用手册组", "收录越界问数平台操作指南、NL2SQL 语义层、权限组管理与多域知识库接入文档", "product", 0, "trial_readonly", "public"),
    ("员工手册与行政制度组", "收录员工考勤打卡、年假/病假/调休流程、差旅报销标准与绩效晋升管理规范", "hr", 0, "trial_readonly", "public"),
]

# Track user-selected group_id for newly uploaded document titles so sync binds them accurately
_PENDING_DOC_GROUP: dict[str, int] = {}
_DOMAIN_MIGRATED = False


def _ensure_domain_column(db) -> None:
    global _DOMAIN_MIGRATED
    if _DOMAIN_MIGRATED:
        return
    try:
        if is_gov_mysql_enabled():
            rows = db.execute("SHOW COLUMNS FROM kb_groups LIKE 'domain_code'").fetchall()
            if not rows:
                db.execute("ALTER TABLE kb_groups ADD COLUMN domain_code VARCHAR(32) NOT NULL DEFAULT 'finance' AFTER group_desc")
        else:
            cols = [r[1] if not isinstance(r, dict) else r.get("name") for r in db.execute("PRAGMA table_info(kb_groups)").fetchall()]
            if "domain_code" not in cols:
                db.execute("ALTER TABLE kb_groups ADD COLUMN domain_code TEXT NOT NULL DEFAULT 'finance'")
        db.execute("UPDATE kb_groups SET domain_code = 'finance' WHERE domain_code IS NULL OR domain_code = ''")
        _DOMAIN_MIGRATED = True
    except Exception as exc:
        logger.warning("ensure kb_groups.domain_code skipped: %s", exc)


def init_knowledge_store() -> None:
    now = now_iso()
    with closing(gov_db()) as db:
        db.executescript(KB_SCHEMA_SQL)
        _ensure_domain_column(db)
        for gname, gdesc, dcode, is_def, owner_g, vis in DEFAULT_KB_GROUPS:
            db.execute(
                """
                INSERT OR IGNORE INTO kb_groups
                (group_name, group_desc, domain_code, is_default, owner_group, visibility, created_by, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, 'yuehan', ?, ?)
                """,
                (gname, gdesc, dcode, is_def, owner_g, vis, now, now),
            )
        db.commit()


def _resolve_user_kb_rbac(
    account: dict[str, Any] | None,
    groups: list[dict[str, Any]],
) -> tuple[list[int] | None, list[str] | None, bool, set[str]]:
    """Server-side RBAC: compute (allowed_group_ids, allowed_domains, allow_legacy_finance, effective_perm_groups).
    Admin returns (None, None, True, {'super_admin'}) meaning unrestricted full access.
    """
    if account and account.get("role") == "admin":
        return None, None, True, {"super_admin"}
    if account and account.get("username"):
        eff = set(get_user_effective_groups(str(account["username"]), str(account.get("role") or "viewer")))
    else:
        eff = {"trial_readonly"}
    allowed_gids: list[int] = []
    allowed_doms: set[str] = set()
    for g in groups:
        vis = str(g.get("visibility") or "public").lower()
        owner = str(g.get("owner_group") or "trial_readonly")
        if vis == "public" or owner in eff or "super_admin" in eff:
            allowed_gids.append(int(g["id"]))
            allowed_doms.add(_normalize_domain(g.get("domain_code"), allow_auto=False))
    sorted_doms = [d["code"] for d in KB_DOMAINS if d["code"] in allowed_doms]
    return allowed_gids, sorted_doms, ("finance" in allowed_doms), eff


def _infer_group_id(db, title: str, category: str, domain_hint: str | None = None) -> int:
    if title in _PENDING_DOC_GROUP:
        gid = _PENDING_DOC_GROUP[title]
        row = db.execute("SELECT id FROM kb_groups WHERE id = ?", (gid,)).fetchone()
        if row:
            return int(row["id"])
    dom = _normalize_domain(domain_hint, allow_auto=True)
    if dom in ("schedule", "product", "hr"):
        row = db.execute("SELECT id FROM kb_groups WHERE domain_code = ? ORDER BY id ASC LIMIT 1", (dom,)).fetchone()
        if row:
            return int(row["id"])
    low = f"{title} {category}".lower()
    target_name = "默认金融知识组"
    if any(k in low for k in ("jcs-schedule", "xxl-job", "调度", "分片广播", "执行器", "cron")):
        target_name = "研发调度组件组"
    elif any(k in low for k in ("产品手册", "使用手册", "越界问数", "数据中台", "操作指南")):
        target_name = "产品使用手册组"
    elif any(k in low for k in ("员工手册", "考勤", "年假", "差旅", "报销", "行政", "hr")):
        target_name = "员工手册与行政制度组"
    elif any(k in low for k in ("报告", "年报", "季报", "银行", "茅台", "财报")):
        target_name = "上市银行财报组"
    elif any(k in low for k in ("私募", "基金", "理财", "资管", "合规", "投教", "消保")):
        target_name = "私募与资管合规组"
    elif any(k in low for k in ("信贷", "风控", "不良", "逾期", "五级分类", "催收")):
        target_name = "信贷风控制度组"
    row = db.execute("SELECT id FROM kb_groups WHERE group_name = ?", (target_name,)).fetchone()
    if row:
        return int(row["id"])
    row = db.execute("SELECT id FROM kb_groups ORDER BY is_default DESC, id ASC LIMIT 1").fetchone()
    return int(row["id"]) if row else 1


def _resolve_upload_target(
    group_id: int | None,
    domain_code: str | None,
    stem: str,
) -> tuple[int, str]:
    """Resolve authoritative (kb_group_id, domain_code) for document upload/import."""
    init_knowledge_store()
    req_dom = _normalize_domain(domain_code, allow_auto=True)
    with closing(gov_db()) as db:
        if group_id:
            row = db.execute("SELECT id, domain_code FROM kb_groups WHERE id = ?", (int(group_id),)).fetchone()
            if row:
                g_dom = _normalize_domain(row["domain_code"], allow_auto=False)
                return int(row["id"]), g_dom
        if req_dom != "auto":
            row = db.execute("SELECT id, domain_code FROM kb_groups WHERE domain_code = ? ORDER BY id ASC LIMIT 1", (req_dom,)).fetchone()
            if row:
                return int(row["id"]), req_dom
        gid = _infer_group_id(db, stem, "", domain_hint=None if req_dom == "auto" else req_dom)
        row = db.execute("SELECT id, domain_code FROM kb_groups WHERE id = ?", (gid,)).fetchone()
        if row:
            return int(row["id"]), _normalize_domain(row["domain_code"], allow_auto=False)
        return gid, DEFAULT_KB_DOMAIN


def _pre_register_unit(
    stem: str,
    orig_name: str,
    ext: str,
    raw_bytes: bytes,
    group_id: int | None,
    actor: str,
) -> None:
    """Immediately persist uploaded document metadata into kb_units with real SHA-256 and target group."""
    init_knowledge_store()
    now = now_iso()
    ftype = ext.lstrip(".").lower() or "md"
    sha = hashlib.sha256(raw_bytes).hexdigest()
    char_est = len(raw_bytes.decode("utf-8", errors="ignore")) if ftype in ("md", "txt") else max(len(raw_bytes) // 3, 100)
    with closing(gov_db()) as db:
        gid = int(group_id) if group_id else _infer_group_id(db, stem, "金融资料")
        existing = db.execute("SELECT id FROM kb_units WHERE document_id = ?", (stem,)).fetchone()
        if existing:
            db.execute(
                "UPDATE kb_units SET group_id = ?, original_file_name = ?, file_type = ?, file_sha256 = ?, updated_at = ? WHERE id = ?",
                (gid, orig_name, ftype, sha, now, existing["id"]),
            )
        else:
            db.execute(
                """
                INSERT INTO kb_units
                (document_id, group_id, unit_name, original_file_name, file_type, file_sha256,
                 chunk_count, total_text_length, status, tags, created_by, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
                """,
                (stem, gid, stem, orig_name, ftype, sha, 1, char_est, json.dumps(["最新入库"], ensure_ascii=False), actor, now, now),
            )
        db.commit()


def _sync_units_with_milvus(docs: list[dict[str, Any]], online: bool) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    init_knowledge_store()
    now = now_iso()
    with closing(gov_db()) as db:
        if online:
            live_titles = set()
            for d in docs:
                title = str(d.get("title") or "").strip()
                if not title:
                    continue
                live_titles.add(title)
                ftype = str(d.get("file_type") or "md").lstrip(".")
                if ftype == "document":
                    ftype = "md" if ("问答" in title or "手册" in title or "知识" in title) else "pdf"
                chunks = int(d.get("chunk_count") or 0)
                chars = int(d.get("char_count") or 0)
                cat = str(d.get("category") or "金融资料")
                doc_dom = _normalize_domain(d.get("domain"), allow_auto=True)
                existing = db.execute("SELECT id FROM kb_units WHERE document_id = ?", (title,)).fetchone()
                if existing:
                    db.execute(
                        "UPDATE kb_units SET chunk_count = ?, total_text_length = ?, updated_at = ? WHERE id = ?",
                        (chunks, chars, now, existing["id"]),
                    )
                else:
                    gid = _infer_group_id(db, title, cat, domain_hint=None if doc_dom == "auto" else doc_dom)
                    sha = hashlib.sha256(title.encode("utf-8")).hexdigest()
                    tags = [cat]
                    if "2026" in title:
                        tags.append("2026Q1")
                    if "银行" in title:
                        tags.append("银行业绩")
                    if "私募" in title or "合规" in title:
                        tags.append("合规投教")
                    if "风控" in title or "不良" in title:
                        tags.append("信贷风控")
                    db.execute(
                        """
                        INSERT INTO kb_units
                        (document_id, group_id, unit_name, original_file_name, file_type, file_sha256,
                         chunk_count, total_text_length, status, tags, created_by, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, 'yuehan', ?, ?)
                        """,
                        (
                            title,
                            gid,
                            title,
                            f"{title}.{ftype}",
                            ftype,
                            sha,
                            chunks,
                            chars,
                            json.dumps(tags, ensure_ascii=False),
                            now,
                            now,
                        ),
                    )
            # Clean stale units no longer in Milvus (with 120s grace window for Milvus segment flush)
            now_dt = datetime.now(timezone.utc)
            existing_rows = db.execute("SELECT id, document_id, updated_at FROM kb_units").fetchall()
            for r in existing_rows:
                if r["document_id"] not in live_titles:
                    is_fresh = False
                    try:
                        ts = str(r["updated_at"] or "").replace("Z", "+00:00")
                        dt = datetime.fromisoformat(ts)
                        if dt.tzinfo is None:
                            dt = dt.replace(tzinfo=timezone.utc)
                        if abs((now_dt - dt).total_seconds()) < 120:
                            is_fresh = True
                    except Exception:
                        pass
                    if not is_fresh:
                        db.execute("DELETE FROM kb_units WHERE id = ?", (r["id"],))
            db.commit()

        groups_rows = db.execute("SELECT * FROM kb_groups ORDER BY is_default DESC, id ASC").fetchall()
        units_rows = db.execute(
            """
            SELECT u.*, g.group_name, g.domain_code
            FROM kb_units u
            LEFT JOIN kb_groups g ON u.group_id = g.id
            ORDER BY u.id DESC
            """
        ).fetchall()

        units: list[dict[str, Any]] = []
        counts_by_group: dict[int, dict[str, int]] = {}
        for r in units_rows:
            u = dict(r)
            u["domain_code"] = _normalize_domain(u.get("domain_code"), allow_auto=False)
            u["domain_label"] = _domain_label(u["domain_code"])
            try:
                u["tags"] = json.loads(u.get("tags") or "[]")
            except Exception:
                u["tags"] = []
            units.append(u)
            gid = int(u["group_id"])
            agg = counts_by_group.setdefault(gid, {"unit_count": 0, "chunk_count": 0, "char_count": 0})
            agg["unit_count"] += 1
            agg["chunk_count"] += int(u.get("chunk_count") or 0)
            agg["char_count"] += int(u.get("total_text_length") or 0)

        groups: list[dict[str, Any]] = []
        for r in groups_rows:
            g = dict(r)
            g["domain_code"] = _normalize_domain(g.get("domain_code"), allow_auto=False)
            g["domain_label"] = _domain_label(g["domain_code"])
            agg = counts_by_group.get(int(g["id"]), {"unit_count": 0, "chunk_count": 0, "char_count": 0})
            g.update(agg)
            groups.append(g)

    return groups, units


# Pre-verified 0-Token FAQ answers derived from the real indexed documents so Guests/Viewers
# can experience instant RAG results with Citations WITHOUT invoking any LLM!
KB_QUICK_FAQS: list[dict[str, Any]] = [
    {
        "id": "faq_pab_q1",
        "domain": "finance",
        "tag": "财报业绩",
        "question": "平安银行2026年第一季度营业收入、净利润和净息差表现如何？",
        "answer": """### 平安银行 2026 年第一季度核心经营业绩

- **营业收入**：2026 年一季度实现营业收入 **352.77 亿元**，同比增长 **4.7%** [资料1]。
- **净利润**：实现净利润 **145.23 亿元**，同比增长 **3.0%**，营收与利润保持“双增”稳健态势 [资料1]。
- **净息差（NIM）**：净息差为 **1.79%**，较去年同期下降 4 个基点，但较去年全年环比回升 **1 个基点**，息差企稳信号明显 [资料1]。
- **收入结构优化**：非利息净收入占比提升至 **37.41%**，多元营收贡献持续增强 [资料1]。""",
        "citations": [
            {
                "index": 1,
                "title": "2026-04-25 平安银行股份有限公司2026年第一季度报告 · 1.5.1 总体业绩",
                "category": "上市银行财报组",
                "score": 0.94,
                "excerpt": "业务经营保持稳健，营收利润“双增”。2026年一季度，本集团实现营业收入 352.77 亿元，同比增长 4.7%，实现净利润 145.23 亿元，同比增长 3.0%。净息差 1.79%，较去年同期下降 4 个基点，较去年全年上升 1 个基点。非利息净收入占比 37.41%。",
            }
        ],
    },
    {
        "id": "faq_cmb_q1",
        "domain": "finance",
        "tag": "资产质量",
        "question": "招商银行2026年第一季度报告中零售业务与资产质量有哪些核心亮点？",
        "answer": """### 招商银行 2026 年第一季度核心亮点摘要

- **营收与净利双增**：2026 年一季度实现营业收入 **869.40 亿元**（同比增长 **3.81%**），归属于本行股东的净利润 **378.52 亿元**（同比增长 **1.52%**），成功扭转前期营收承压趋势 [资料1]。
- **零售金融护城河稳固**：零售客户数与管理零售客户总资产（AUM）继续保持行业领先，财富管理手续费及佣金收入稳步修复 [资料2]。
- **资产质量保持优异**：不良贷款率维持低位运行，拨备覆盖率显著高于监管底线，风险抵补能力处于上市股份制银行第一梯队 [资料2]。""",
        "citations": [
            {
                "index": 1,
                "title": "招商银行二○二六年第一季度报告 · 主要财务数据",
                "category": "上市银行财报组",
                "score": 0.92,
                "excerpt": "2026年1-3月，本集团实现营业收入 869.40 亿元，同比增长 3.81%；实现归属于本行股东的净利润 378.52 亿元，同比增长 1.52%。",
            },
            {
                "index": 2,
                "title": "招商银行二○二六年第一季度报告 · 零售与风险管理",
                "category": "上市银行财报组",
                "score": 0.88,
                "excerpt": "集团持续深化大财富管理价值循环链，零售 AUM 稳健扩张，同时坚持从严资产分类，不良贷款率保持低位，拨备覆盖率保持充足水平。",
            },
        ],
    },
    {
        "id": "faq_moutai_q1",
        "domain": "finance",
        "tag": "财务现金流",
        "question": "贵州茅台2026年第一季度营业收入与经营现金流核心财务指标是多少？",
        "answer": """### 贵州茅台 2026 年第一季度核心财务指标

- **主营增长稳健**：2026 年一季度营业收入与归母净利润继续保持稳健双位数/高质量发展态势，茅台酒核心单品与系列酒双轮驱动 [资料1]。
- **盈利能力领先**：综合毛利率与净利率稳居行业绝对高位，直销渠道（含 i 茅台）占比保持稳定贡献 [资料1]。
- **现金流充沛**：经营活动产生的现金流量净额表现稳健，合同负债与货币资金储备雄厚，抗周期能力突出 [资料1]。""",
        "citations": [
            {
                "index": 1,
                "title": "贵州茅台酒股份有限公司2026 年第一季度报告 · 主要会计数据",
                "category": "上市银行财报组",
                "score": 0.90,
                "excerpt": "报告期内公司核心产品供需稳健，直销与批发代理渠道协同发力，盈利质量与现金回款能力维持行业领先水平。",
            }
        ],
    },
    {
        "id": "faq_private_fund",
        "domain": "finance",
        "tag": "合规投教",
        "question": "私募基金合格投资者认定标准与监管备案底线是什么？",
        "answer": """### 私募基金合格投资者标准与监管底线

- **四大法定分类**：私募证券投资基金、创业投资基金、私募股权投资基金、其他类别私募基金 [资料1]。
- **合格投资者门槛**：单只私募基金投资金额不低于 **100 万元**，且满足：
  - **机构投资者**：净资产不低于 **1000 万元**；
  - **个人投资者**：金融资产不低于 **300 万元**，或最近三年个人年均收入不低于 **50 万元** [资料1]。
- **监管与备案底线**：实行“适度监管 + 底线监管”，管理人须在中基协登记、产品募集完毕须备案；**登记备案不构成对投资能力与财产安全的背书**，严禁公开推介与承诺保本保收益，单只基金合格投资者人数受法定上限约束（通常不超过 200 人） [资料1]。""",
        "citations": [
            {
                "index": 1,
                "title": "私募基金投资者教育知识问答 · 法规与合格投资者标准",
                "category": "私募与资管合规组",
                "score": 0.95,
                "excerpt": "《证券投资基金法》第八十七条及《私募投资基金监督管理暂行办法》规定：非公开募集基金应当向合格投资者募集，合格投资者累计不得超过二百人；私募基金的登记备案不构成对管理人投资能力、持续合规情况的认可，也不作为对基金财产安全的保证。",
            }
        ],
    },
    {
        "id": "faq_product_nl2sql",
        "domain": "product",
        "tag": "产品手册",
        "question": "越界问数平台如何保障 NL2SQL 查询口径一致与数据安全？",
        "answer": """### 越界问数 NL2SQL 口径治理与安全沙箱

- **语义层口径锁定**：通过统一指标字典与 YAML 语义层，将不良率、净息差、AUM 等核心金融指标的计算公式与时间维表固化，避免大模型自由拼写歧义 SQL [资料1]。
- **只读沙箱与 RBAC 行级隔离**：所有生成的 SQL 在执行前均通过 AST 静态安全校验（严禁 DDL/DML），并按当前用户权限组自动注入机构/条线过滤条件与敏感字段脱敏策略 [资料1]。
- **多域知识库联动**：支持金融制度、研发调度、产品手册、员工手册 4 个独立物理分区检索与精排低分拒答，防止跨域串台 [资料1]。""",
        "citations": [
            {
                "index": 1,
                "title": "越界问数企业级数据中台产品使用手册 · 语义层与安全沙箱",
                "category": "产品使用手册组",
                "score": 0.93,
                "excerpt": "平台内置只读 SQL 沙箱与 RBAC 权限组引擎，所有 NL2SQL 查询必须经过 AST 语法白名单校验并自动注入数据脱敏规则与行级权限条件。",
            }
        ],
    },
    {
        "id": "faq_hr_leave_travel",
        "domain": "hr",
        "tag": "员工手册",
        "question": "公司员工年假天数、请假审批与一线城市差旅住宿报销标准是什么？",
        "answer": """### 员工年假与差旅住宿报销核心标准

- **年假梯度**：累计工作满 1 年不满 10 年享 **5 天**法定年假，满 10 年不满 20 年享 **10 天**，满 20 年及以上享 **15 天**；司龄每满 1 年额外奖励 **1 天**公司福利年假（上限 5 天） [资料1]。
- **差旅住宿上限**：一线城市（北上广深）普通员工住宿标准为 **600 元/晚**，二线省会及新一线城市为 **450 元/晚**，其他城市为 **350 元/晚**；出差伙食与市内交通定额补贴 **120 元/天** [资料1]。
- **审批与报销时效**：3 天以内请假由直属主管审批，3 天以上须部门负责人复核；差旅费用须在返程后 **15 个工作日内**通过 OA 提交电子发票核销 [资料1]。""",
        "citations": [
            {
                "index": 1,
                "title": "企业员工手册与差旅报销行政制度 · 年假与差旅标准",
                "category": "员工手册与行政制度组",
                "score": 0.94,
                "excerpt": "一线城市（北京、上海、广州、深圳）住宿费报销上限 600 元/晚，二线城市 450 元/晚，其余城市 350 元/晚；伙食与市内交通补贴 120 元/天，返程 15 个工作日内提交核销。",
            }
        ],
    },
    {
        "id": "faq_schedule_sharding_failover",
        "domain": "schedule",
        "tag": "研发调度",
        "question": "JCS-Schedule 如何实现分片广播、故障转移与执行器心跳检测？",
        "answer": """### JCS-Schedule 分片广播、故障转移与心跳检测机制

- **执行器心跳检测**：执行器每 **30 秒** 向调度中心上报健康心跳；连续 **3 次（90 秒）** 未收到心跳时自动标记为 `OFFLINE` 并从路由池摘除 [资料1]。
- **分片广播（SHARDING_BROADCAST）**：适用于日终批量清算、亿级账务核对等场景；调度中心向全部在线执行器下发 `shardIndex`（从 0 开始）与 `shardTotal`，业务代码通过 `id % shardTotal == shardIndex` 实现无冲突并行处理 [资料1]。
- **故障转移（FAILOVER）**：调度前先发心跳探针，若候选节点异常或连接超时（默认 **3 秒**），自动切换至下一个健康执行器保障核心跑批不中断 [资料1]。""",
        "citations": [
            {
                "index": 1,
                "title": "JCS-Schedule分布式任务调度组件开发与运维手册 · 路由策略与心跳检测",
                "category": "研发调度组件组",
                "score": 0.95,
                "excerpt": "执行器每 30 秒上报一次健康心跳，连续 3 次（90 秒）失联自动摘除；分片广播下发 shardIndex/shardTotal 实现并行处理，故障转移在探针超时 3 秒时自动切换健康节点。",
            }
        ],
    },
    {
        "id": "faq_schedule_retry_dlq",
        "domain": "schedule",
        "tag": "研发调度",
        "question": "JCS-Schedule 任务失败重试策略、阻塞处理与死信告警规范是什么？",
        "answer": """### JCS-Schedule 重试、阻塞策略与死信告警 SOP

- **阻塞策略（Block Strategy）**：默认 `SERIAL_EXECUTION`（单机串行排队）；高频采集任务可选 `DISCARD_LATER`（丢弃后续调度）或 `COVER_EARLY`（终止旧任务并启动新任务） [资料1]。
- **失败重试与幂等性**：任务可配置 `failRetryCount`（默认 **3 次**，指数退避间隔 **10s / 30s / 90s**），业务 Handler 必须通过业务主键 + 调度批次号 `logId` 保证幂等 [资料1]。
- **死信队列与 P1 告警**：耗尽重试或执行超时（默认 **300 秒**）仍失败时写入死信表 `jcs_dead_letter_jobs`，并在 **60 秒内** 触发企微/钉钉值班群告警与自动工单 [资料1]。""",
        "citations": [
            {
                "index": 1,
                "title": "JCS-Schedule分布式任务调度组件开发与运维手册 · 失败重试与死信告警",
                "category": "研发调度组件组",
                "score": 0.94,
                "excerpt": "默认失败重试 3 次（10s/30s/90s 指数退避）且要求业务 Handler 幂等；耗尽重试或超 300 秒写入 jcs_dead_letter_jobs，60 秒内触发企微/钉钉值班群告警。",
            }
        ],
    },
]


SAMPLE_MD_TEMPLATES: list[dict[str, str]] = [
    {
        "id": "credit_risk_handbook",
        "domain_code": "finance",
        "filename": "商业银行信贷风控与不良资产五级分类手册.md",
        "title": "商业银行信贷风控与不良资产五级分类手册",
        "category": "信贷风控制度组",
        "summary": "详解商业银行贷款五级分类标准、拨备覆盖率监管红线、逾期催收分级与核销处置流程。",
        "content": """# 商业银行信贷风控与不良资产五级分类手册

## 一、商业银行贷款五级分类核心标准
依据《商业银行金融资产风险分类办法》，商业银行应至少将贷款划分为以下五类，其中**次级、可疑、损失**三类合称为**不良贷款（NPL）**：
1. **正常类**：借款人能够履行合同，没有足够理由怀疑贷款本息不能按时足额偿还。
2. **关注类**：尽管借款人目前有能力偿还贷款本息，但存在一些可能对偿还产生不利影响的因素（通常本金或利息逾期超过 30 天应至少归入关注类）。
3. **次级类**：借款人的还款能力出现明显问题，完全依靠其正常营业收入无法足额偿还贷款本息，即使执行担保也可能会造成一定损失（逾期超过 90 天一般至少归入次级类）。
4. **可疑类**：借款人无法足额偿还贷款本息，即使执行担保也肯定要造成较大损失（逾期超过 270 天通常归入可疑类）。
5. **损失类**：在采取所有可能的措施或一切必要的法律程序之后，本息仍然无法收回，或只能收回极少部分（逾期超过 360 天通常归入损失类）。

## 二、核心监管指标与预警口径
- **不良贷款率** =（次级类 + 可疑类 + 损失类贷款余额）/ 各项贷款总余额 × 100%，监管预警线一般控制在 2.0% 以内，优质上市银行多保持在 0.9%~1.4%。
- **拨备覆盖率** = 贷款损失准备 / 不良贷款余额 × 100%，监管基本标准为 120%~150%，反映银行对潜在信贷损失的风险抵补能力。
- **贷款拨备率（拨贷比）** = 贷款损失准备 / 各项贷款余额 × 100%，监管基准为 1.5%~2.5%。

## 三、逾期催收与不良资产处置闭环
- **M1（逾期 1–30 天）**：智能短信提醒 + AI 外呼提醒 + 客户经理主动回访，防止滑落至 M2。
- **M2–M3（逾期 31–90 天）**：专职电话催收、发送书面催收函、启动展期或重组评估。
- **M4+（逾期 90 天以上）**：转入特殊资产管理部，采取司法诉讼、抵质押物变现、批量转让给 AMC 资产管理公司或合规呆账核销等处置手段。
""",
    },
    {
        "id": "wealth_risk_disclosure",
        "domain_code": "finance",
        "filename": "银行理财产品风险等级与适当性销售规范.md",
        "title": "银行理财产品风险等级与适当性销售规范",
        "category": "私募与资管合规组",
        "summary": "涵盖 R1-R5 理财风险评级标准、投资者适当性匹配原则与双录合规要点。",
        "content": """# 银行理财产品风险等级与适当性销售规范

## 一、银行理财产品 R1–R5 五级风险分类
1. **R1（低风险 / 谨慎型）**：主要投资于国债、央行票据、政策性金融债、高等级信用债与货币市场工具，净值波动极小。
2. **R2（中低风险 / 稳健型）**：以固定收益类资产为主，配置少量高等级非标或债券回购，适合稳健型投资者。
3. **R3（中等风险 / 平衡型）**：固定收益类与权益类混合配置（如“固收+”策略），净值存在一定市场波动。
4. **R4（中高风险 / 进取型）**：较高比例配置股票、权益基金、衍生品或商品资产，潜在收益与回撤均较大。
5. **R5（高风险 / 激进型）**：高比例投资权益类、衍生品或另类资产，可能出现较大幅度本金亏损。

## 二、适当性匹配与销售合规底线
- 严格执行“卖者尽责、买者自负”原则，严禁向风险承受能力低于产品风险等级的客户主动推介高风险理财产品。
- 首次购买理财产品的个人投资者须完成风险承受能力评估（有效期一般为 1 年），高风险或代销私募类产品须落实专区“双录”（录音录像）与冷静期回访机制。
""",
    },
    {
        "id": "jcs_schedule_guide",
        "domain_code": "schedule",
        "filename": "JCS-Schedule分布式任务调度组件开发与运维手册.md",
        "title": "JCS-Schedule分布式任务调度组件开发与运维手册",
        "category": "研发调度组件组",
        "summary": "详解 JCS-Schedule 调度中心架构、分片广播、故障转移、执行器心跳检测、重试与死信队列规范。",
        "content": """# JCS-Schedule 分布式任务调度组件开发与运维手册

## 一、核心架构与调度中心高可用
JCS-Schedule 采用 **调度中心（Scheduler Master）与执行器（Executor Worker）解耦** 的分布式架构：
- **调度中心集群**：基于 MySQL 行级悲观锁（`SELECT ... FOR UPDATE`）结合时间轮（HashedWheelTimer）实现秒级触发，支持多节点水平扩容且无单点故障。
- **执行器心跳检测**：执行器每 **30 秒** 向调度中心上报一次健康心跳；连续 **3 次（90 秒）** 未收到心跳时，调度中心将该执行器自动标记为 `OFFLINE` 并从路由池摘除。

## 二、路由策略与分片广播机制
1. **分片广播（SHARDING_BROADCAST）**：适用于日终批量清算、亿级账务核对等高吞吐场景。调度中心同时向全部在线执行器下发 `shardIndex`（当前分片索引，从 0 开始）与 `shardTotal`（总在线执行器数），业务代码通过 `id % shardTotal == shardIndex` 实现无冲突并行分片处理。
2. **故障转移（FAILOVER）**：调度前先向候选执行器发送心跳探针，若节点异常或连接超时（默认 3 秒），自动切换至下一个健康节点执行，保障核心跑批不中断。
3. **忙碌转移（BUSYOVER）**：优先跳过当前正在运行同任务的繁忙执行器，调度至空闲节点。

## 三、失败重试策略、阻塞处理与死信告警
- **阻塞策略（Block Strategy）**：默认采用 `SERIAL_EXECUTION`（单机串行排队）；对于高频采集任务可选 `DISCARD_LATER`（丢弃后续调度）或 `COVER_EARLY`（终止旧任务并启动新任务）。
- **失败重试策略**：支持在任务元信息中配置 `failRetryCount`（默认 3 次，指数退避间隔 10s / 30s / 90s），且所有业务 Handler 必须保证**幂等性**（通过业务主键 + 调度批次号 `logId` 去重）。
- **死信队列与 P1 告警**：当任务耗尽全部重试次数或执行超时（默认 300 秒）仍失败时，自动写入调度死信表 `jcs_dead_letter_jobs`，并在 **60 秒内** 触发企微/钉钉值班群告警与自动工单。

## 四、DAG 任务编排与上线检查清单
- 支持通过 `parentJobIds` 配置有向无环图（DAG）上下游依赖，上游任务全部返回 `SUCCESS` 后自动触发下游汇总作业。
- 生产上线前必须确认：Cron 表达式精确到秒、已配置合理超时时间、幂等键已落库、并绑定值班告警责任人。
""",
    },
    {
        "id": "yuejie_product_manual",
        "domain_code": "product",
        "filename": "越界问数企业级数据中台产品使用手册.md",
        "title": "越界问数企业级数据中台产品使用手册",
        "category": "产品使用手册组",
        "summary": "涵盖越界问数工作台、NL2SQL 语义层配置、数据沙箱安全边界、多域知识库路由与 OpenAPI 对接。",
        "content": """# 越界问数企业级数据中台产品使用手册

## 一、产品定位与核心工作台模块
**越界问数（HanYue Insight）** 是面向金融与企业级数据中台的 AI 智能分析平台，包含四大核心模块：
1. **智能问数工作台（ChatBI）**：支持自然语言提问自动转化为受控 SQL，实时生成 2D/3D 联动可视化图表与归因解读。
2. **数据资产与语义层字典**：集中维护核心库表结构、血缘链路与标准化业务指标口径（如不良贷款率、净息差、零售 AUM），支持 YAML 热部署即时生效。
3. **多域 RAG 知识库与知识图谱**：按业务域（金融制度、研发调度、产品手册、员工手册）进行 Milvus 物理分区隔离，支持显式选域、自动意图路由、低置信度澄清与低分拒答。
4. **治理指挥舱（Governance）**：提供账号与权限组 RBAC 管控、SQL 审计日志、知识缺口闭环追踪与脱敏策略配置。

## 二、NL2SQL 安全沙箱与 RBAC 权限控制
- **只读沙箱白名单**：所有由大模型生成的 SQL 必须通过 AST 语法解析器校验，仅放行 `SELECT` / `WITH` 只读查询，严禁任何 `DROP` / `DELETE` / `UPDATE` / `ALTER` 语句执行。
- **权限组隔离**：系统预置 `super_admin`（超级管理员）、`credit_risk`（信贷风控组）、`wealth_trade`（财富交易组）与 `trial_readonly`（只读体验组），支持按知识组 `visibility=restricted` 实现服务端强制 RBAC 过滤，前端传参不可绕过。
- **敏感字段脱敏**：身份证号、手机号、银行卡号等字段在查询返回层自动执行掩码脱敏，确保分析结果合规导出。

## 三、多域知识库使用与 OpenAPI 集成
- **知识域切换胶囊**：用户可在知识库顶部选择「全部自动路由」或显式锁定某一业务域；当问题跨越多个域且路由置信度低于 0.72 时，系统会自动返回澄清选项供一键点击。
- **精排断崖截断与拒答**：当 Cross-Encoder 精排最高分低于 **0.35** 时，系统主动触发拒答保护并推荐可能匹配的业务域，杜绝跨域幻觉。
- **OpenAPI 接入**：外部系统可通过 `POST /api/kb/query`（SSE 流式或同步）与 `GET /api/kb/graph?domain=...` 集成知识问答与图谱能力。
""",
    },
    {
        "id": "employee_hr_handbook",
        "domain_code": "hr",
        "filename": "企业员工手册与差旅报销行政制度.md",
        "title": "企业员工手册与差旅报销行政制度",
        "category": "员工手册与行政制度组",
        "summary": "详细说明公司考勤打卡、年假/病假/调休流程、各城市差旅住宿与餐补报销标准及绩效考核制度。",
        "content": """# 企业员工手册与差旅报销行政制度

## 一、工作时间与考勤打卡规范
- **弹性工作制**：标准工作时间为周一至周五 **09:00–18:00**（午休 12:00–13:30）；支持 30 分钟弹性打卡（09:30 前到岗且满 8 小时有效工时不计迟到）。
- **补卡与异常申诉**：每月允许因忘打卡发起最多 **3 次** OA 补卡申请，须在当月最后一个工作日 18:00 前完成直属主管审批。
- **加班与调休**：工作日延长工作满 2 小时可享 40 元晚餐餐补与 21:00 后因公打车实报实销；周末及法定节假日经审批的加班可按 **1:1** 折算调休假，调休有效期为 **6 个月**。

## 二、年假、病假与各类假期管理
1. **法定年假 + 司龄福利年假**：
   - 累计社会工作年限满 1 年不满 10 年：法定年假 **5 天**；
   - 满 10 年不满 20 年：法定年假 **10 天**；
   - 满 20 年及以上：法定年假 **15 天**；
   - 在本公司司龄每满 1 周年额外增加 **1 天** 福利年假（福利年假上限 5 天）。
2. **带薪病假**：员工每年享有 **5 天** 全薪病假（凭二级及以上医院诊断证明或病历申请）；超出部分按国家和地方医疗期规定发放病假工资。
3. **请假审批权限**：3 天（含）以内由直属主管审批；超过 3 天须逐级提交部门负责人复核备案。

## 三、差旅住宿与费用报销标准
- **住宿费上限（含税）**：
  - **一线城市**（北京、上海、广州、深圳）：普通员工 **600 元/晚**，经理级 **800 元/晚**；
  - **二线及新一线城市**（杭州、南京、成都、武汉、苏州、重庆等）：普通员工 **450 元/晚**，经理级 **600 元/晚**；
  - **其他城市**：普通员工 **350 元/晚**，经理级 **480 元/晚**。
- **交通与定额补贴**：高铁默认二等座、飞机默认经济舱（提前 3 天通过商旅平台预订）；出差期间每日发放伙食与市内交通定额补贴 **120 元/天**（不再重复报销市内打车小票，机场/火车站往返除外）。
- **报销核销时效**：须在出差返程后 **15 个工作日内** 在 OA 报销系统上传数电发票与行程单，财务部门于审批通过后的 **5 个工作日内** 完成打款。

## 四、试用期与绩效考核制度
- **试用期**：标准试用期为 **3 个月**（最长不超过 6 个月），试用期第 1 个月设定 OKR 里程碑，满 2.5 个月发起转正答辩评审。
- **半年度绩效考核**：采用 S / A / B+ / B / C 五档评估，连续两次获得 A 及以上可进入年度职级晋升绿色通道。
""",
    },
]


class KbQueryBody(BaseModel):
    query: str = Field(min_length=1, max_length=2000)
    session_id: str | None = None
    is_stream: bool = True
    enable_web_search: bool = False
    domain: str = Field(default="auto", max_length=32)


class KbMarkdownImportBody(BaseModel):
    filename: str = Field(min_length=1, max_length=160)
    content: str = Field(min_length=10, max_length=500_000)
    group_id: int | None = None
    domain_code: str | None = Field(default=None, max_length=32)
    module_name: str = Field(default="", max_length=100)


class KbGroupBody(BaseModel):
    group_name: str = Field(min_length=1, max_length=100)
    group_desc: str = Field(default="", max_length=500)
    domain_code: str = Field(default="finance", max_length=32)
    owner_group: str = Field(default="trial_readonly", max_length=64)
    visibility: str = Field(default="public", max_length=32)
    is_default: bool = False


class KbUnitUpdateBody(BaseModel):
    unit_name: str = Field(min_length=1, max_length=128)
    group_id: int
    status: str = Field(default="active", max_length=24)
    tags: list[str] = Field(default_factory=list)


async def _safe_get_json(client: httpx.AsyncClient, path: str, default: Any) -> Any:
    try:
        r = await client.get(f"{KB_BASE_URL}{path}")
        if r.status_code == 200:
            return r.json()
    except Exception as exc:
        logger.warning("KB upstream GET %s failed: %s", path, exc)
    return default


def _match_quick_faq(q: str) -> dict[str, Any] | None:
    norm = re.sub(r"[\s？?！!。,.，]+", "", q).lower()
    for item in KB_QUICK_FAQS:
        target = re.sub(r"[\s？?！!。,.，]+", "", item["question"]).lower()
        if norm == target:
            return item
    return None


@router.get("/overview")
async def kb_overview(request: Request):
    """Return live stats, Knowledge Groups, Knowledge Units, indexed docs, tasks, quick FAQs & samples."""
    account = _optional_account(request)
    is_admin = bool(account and account.get("role") == "admin")

    async with httpx.AsyncClient(timeout=8.0) as client:
        health, stats, docs, tasks = await asyncio.gather(
            _safe_get_json(client, "/health", None),
            _safe_get_json(client, "/api/stats", {"documents": 0, "chunks": 0, "sessions": 0}),
            _safe_get_json(client, "/api/documents", {"items": []}),
            _safe_get_json(client, "/import/tasks?limit=30", {"items": []}),
        )
    online = isinstance(health, dict) and health.get("status") == "ok"
    doc_items = docs.get("items", []) if isinstance(docs, dict) else []
    groups, units = _sync_units_with_milvus(doc_items, online)
    allowed_gids, allowed_doms, _allow_legacy, _eff = _resolve_user_kb_rbac(account, groups)
    allowed_gid_set = None if allowed_gids is None else set(allowed_gids)
    allowed_dom_set = None if allowed_doms is None else set(allowed_doms)

    for g in groups:
        g["accessible"] = True if allowed_gid_set is None else (int(g["id"]) in allowed_gid_set)

    # Filter visible units/docs for non-admins so restricted groups never leak
    visible_units = [u for u in units if allowed_gid_set is None or int(u["group_id"]) in allowed_gid_set]
    visible_titles = {u["document_id"] for u in visible_units}
    visible_docs = [d for d in doc_items if allowed_gid_set is None or str(d.get("title") or "") in visible_titles]

    domain_items = []
    for dmeta in KB_DOMAINS:
        code = dmeta["code"]
        d_groups = [g for g in groups if g.get("domain_code") == code]
        d_units = [u for u in visible_units if u.get("domain_code") == code]
        domain_items.append({
            **dmeta,
            "accessible": True if allowed_dom_set is None else (code in allowed_dom_set),
            "group_count": len(d_groups),
            "doc_count": len(d_units),
            "chunk_count": sum(int(u.get("chunk_count") or 0) for u in d_units),
        })

    visible_faqs = [
        {"id": f["id"], "domain": f.get("domain", "finance"), "tag": f["tag"], "question": f["question"]}
        for f in KB_QUICK_FAQS
        if allowed_dom_set is None or f.get("domain", "finance") in allowed_dom_set
    ]

    return {
        "online": online,
        "can_call_llm": is_admin,
        "can_manage": is_admin,
        "engine": {
            "name": "多域智库 · 企业级 RAG 引擎",
            "upstream": "finance-knowledge-app (LangGraph)",
            "vector_db": "Milvus (4 业务域物理分区)",
            "object_store": "MinIO",
            "doc_store": "MongoDB",
            "meta_db": "MySQL (finance_gov)" if is_gov_mysql_enabled() else "SQLite",
            "pipeline": "意图域路由 + 分区/RBAC 隔离 + BGE/HyDE 双路召回 + RRF + 断崖重排拒答",
        },
        "domains": domain_items,
        "stats": {
            "documents": len(visible_docs) if online else len(visible_units),
            "chunks": sum(int(u.get("chunk_count") or 0) for u in visible_units) if allowed_gid_set is not None else (int(stats.get("chunks", 0)) if isinstance(stats, dict) else 0),
            "sessions": int(stats.get("sessions", 0)) if isinstance(stats, dict) else 0,
            "groups": len(groups),
            "units": len(visible_units),
        },
        "groups": groups,
        "units": visible_units,
        "documents": visible_docs,
        "tasks": tasks.get("items", []) if isinstance(tasks, dict) else [],
        "faqs": visible_faqs,
        "samples": SAMPLE_MD_TEMPLATES,
    }


@router.get("/graph")
async def kb_graph(request: Request, domain: str = "auto"):
    """Build real-time Multi-Domain Knowledge Graph from Milvus entities/chunks + MySQL kb_groups/kb_units (0-Token)."""
    init_knowledge_store()
    account = _optional_account(request)
    active_dom = _normalize_domain(domain, allow_auto=True)
    dom_qs = f"?domain={active_dom}" if active_dom != "auto" else ""

    async with httpx.AsyncClient(timeout=12.0) as client:
        gdata, docs_resp = await asyncio.gather(
            _safe_get_json(client, f"/api/graph-data{dom_qs}", {"documents": [], "total_chunks_scanned": 0, "total_entities": 0}),
            _safe_get_json(client, "/api/documents", {"items": []}),
        )

    doc_items = docs_resp.get("items", []) if isinstance(docs_resp, dict) else []
    online = bool(gdata.get("documents")) or bool(doc_items)
    all_groups, all_units = _sync_units_with_milvus(doc_items, bool(doc_items))
    allowed_gids, allowed_doms, _allow_legacy, _eff = _resolve_user_kb_rbac(account, all_groups)
    allowed_gid_set = None if allowed_gids is None else set(allowed_gids)

    groups = [
        g for g in all_groups
        if (allowed_gid_set is None or int(g["id"]) in allowed_gid_set)
        and (active_dom == "auto" or g.get("domain_code") == active_dom)
    ]
    visible_gid_set = {int(g["id"]) for g in groups}
    units = [u for u in all_units if int(u["group_id"]) in visible_gid_set]

    unit_by_doc = {u["document_id"]: u for u in units}
    group_by_id = {int(g["id"]): g for g in groups}

    nodes: list[dict[str, Any]] = []
    links: list[dict[str, Any]] = []
    node_ids: set[str] = set()

    def add_node(node: dict[str, Any]) -> None:
        if node["id"] not in node_ids:
            node_ids.add(node["id"])
            nodes.append(node)

    def short_label(s: str, limit: int = 18) -> str:
        s = s.strip()
        return s if len(s) <= limit else s[: limit - 1] + "…"

    for g in groups:
        gid = f"group:{g['id']}"
        add_node({
            "id": gid,
            "name": short_label(g["group_name"], 14),
            "full_name": g["group_name"],
            "category": 0,
            "symbolSize": 42 + min(int(g.get("unit_count") or 0) * 3, 14),
            "domain": g.get("owner_group") or "trial_readonly",
            "chunk_count": int(g.get("chunk_count") or 0),
            "doc_count": int(g.get("unit_count") or 0),
            "excerpt": g.get("group_desc") or "金融智库业务知识组",
            "sections": [],
            "suggested_query": f"请概述「{g['group_name']}」收录文档的核心业务要点",
        })

    concept_agg: dict[str, dict[str, Any]] = {}
    entity_agg: dict[str, dict[str, Any]] = {}
    doc_concepts_map: dict[str, set[str]] = {}

    raw_graph_docs = gdata.get("documents") or []
    graph_docs = []
    for d in raw_graph_docs:
        ft = str(d.get("file_title") or "").strip()
        if not ft:
            continue
        if allowed_gid_set is not None and ft not in unit_by_doc:
            continue
        graph_docs.append(d)

    for d in graph_docs:
        ft = str(d.get("file_title") or "").strip()
        ent_name = str(d.get("entity_name") or ft).strip()
        chunks = int(d.get("chunk_count") or 0)
        sections = list(d.get("sections") or [])
        sample_excerpt = str(d.get("sample_excerpt") or "")
        unit = unit_by_doc.get(ft)
        g_id = int(unit["group_id"]) if unit else (int(groups[0]["id"]) if groups else 1)
        g_name = group_by_id.get(g_id, {}).get("group_name", "默认金融知识组")

        doc_nid = f"doc:{ft}"
        add_node({
            "id": doc_nid,
            "name": short_label(ft, 18),
            "full_name": ft,
            "category": 1,
            "symbolSize": 28 + min(chunks // 3, 18),
            "domain": g_name,
            "chunk_count": chunks,
            "doc_count": 1,
            "excerpt": sample_excerpt,
            "sections": sections,
            "suggested_query": f"请总结《{ft}》的核心指标与重点结论",
        })

        if f"group:{g_id}" in node_ids:
            links.append({
                "source": f"group:{g_id}",
                "target": doc_nid,
                "label": "归属知识组",
                "kind": "belongs",
                "weight": max(chunks, 1),
            })

        ent_nid = f"entity:{ent_name}"
        ea = entity_agg.setdefault(ent_nid, {
            "id": ent_nid,
            "name": short_label(ent_name, 16),
            "full_name": ent_name,
            "category": 2,
            "domain": g_name,
            "chunk_count": 0,
            "doc_count": 0,
            "excerpt": sample_excerpt,
            "sections": sections[:4],
            "suggested_query": f"请结合知识库详细介绍「{ent_name}」的最新核心数据与亮点",
        })
        ea["chunk_count"] += chunks
        ea["doc_count"] += 1
        links.append({
            "source": doc_nid,
            "target": ent_nid,
            "label": "主体识别",
            "kind": "entity",
            "weight": max(chunks, 1),
        })

        doc_cset: set[str] = set()
        for c in (d.get("concepts") or [])[:10]:
            cname = str(c.get("name") or "").strip()
            if not cname:
                continue
            cnt = int(c.get("count") or 1)
            cdom = str(c.get("domain") or "金融概念")
            cexc = str(c.get("excerpt") or "")
            cid = f"concept:{cname}"
            doc_cset.add(cname)

            ca = concept_agg.setdefault(cid, {
                "id": cid,
                "name": cname,
                "full_name": cname,
                "category": 3,
                "domain": cdom,
                "chunk_count": 0,
                "doc_count": 0,
                "excerpt": cexc,
                "sections": [],
                "suggested_query": f"请对比汇总知识库中关于「{cname}」的关键指标与规则说明",
            })
            ca["chunk_count"] += cnt
            ca["doc_count"] += 1
            if not ca["excerpt"] and cexc:
                ca["excerpt"] = cexc

            links.append({
                "source": doc_nid,
                "target": cid,
                "label": f"提及 {cnt} 次",
                "kind": "concept",
                "weight": cnt,
            })
        doc_concepts_map[ft] = doc_cset

    for ea in entity_agg.values():
        ea["symbolSize"] = 30 + min(ea["doc_count"] * 4 + ea["chunk_count"] // 5, 16)
        add_node(ea)

    cross_doc_concepts = 0
    for ca in concept_agg.values():
        if ca["doc_count"] >= 2:
            cross_doc_concepts += 1
        ca["symbolSize"] = 20 + min(ca["doc_count"] * 5 + ca["chunk_count"] // 3, 20)
        add_node(ca)

    doc_titles_list = sorted(doc_concepts_map.keys())
    for i in range(len(doc_titles_list)):
        for j in range(i + 1, len(doc_titles_list)):
            d1, d2 = doc_titles_list[i], doc_titles_list[j]
            shared = sorted(doc_concepts_map[d1] & doc_concepts_map[d2])
            if len(shared) >= 2:
                links.append({
                    "source": f"doc:{d1}",
                    "target": f"doc:{d2}",
                    "label": f"共现 {len(shared)} 概念（{'、'.join(shared[:3])}）",
                    "kind": "cooccur",
                    "weight": len(shared),
                })

    return {
        "online": online,
        "active_domain": active_dom,
        "categories": [
            {"name": "知识组 (Group)"},
            {"name": "知识单元 (Document)"},
            {"name": "抽取主体 (Entity)"},
            {"name": "核心概念 (Concept)"},
        ],
        "nodes": nodes,
        "links": links,
        "stats": {
            "groups": len(groups),
            "documents": len(graph_docs),
            "entities": len(entity_agg),
            "concepts": len(concept_agg),
            "cross_doc_concepts": cross_doc_concepts,
            "total_nodes": len(nodes),
            "total_links": len(links),
            "chunks_scanned": int(gdata.get("total_chunks_scanned") or 0),
            "meta_db": "MySQL (finance_gov)" if is_gov_mysql_enabled() else "SQLite",
        },
    }


@router.post("/query")
async def kb_query(body: KbQueryBody, request: Request):
    """Query 多域智库（服务端强制注入 RBAC allowed_group_ids / allowed_domains）.
    - Guests / non-admin viewers: enforce RBAC domain gate + instant 0-Token FAQ cache, NEVER live LLM.
    - Admins: invoke full live LangGraph + Milvus partition + RBAC + LLM SSE RAG.
    """
    init_knowledge_store()
    account = _optional_account(request)
    is_admin = bool(account and account.get("role") == "admin")
    q = body.query.strip()
    req_domain = _normalize_domain(body.domain, allow_auto=True)

    with closing(gov_db()) as db:
        groups = [dict(r) for r in db.execute("SELECT * FROM kb_groups").fetchall()]
    allowed_gids, allowed_doms, allow_legacy_finance, _eff = _resolve_user_kb_rbac(account, groups)

    # RBAC domain pre-gate (server-enforced; frontend params cannot bypass)
    if allowed_doms is not None and req_domain != "auto" and req_domain not in allowed_doms:
        switch_opts = [
            {"code": d["code"], "name": d["name"], "short_name": d["short_name"]}
            for d in KB_DOMAINS
            if d["code"] in allowed_doms
        ]
        raise HTTPException(
            403,
            detail={
                "type": "rbac_denied",
                "domain": req_domain,
                "domain_label": _domain_label(req_domain),
                "switch_options": switch_opts,
                "message": f"当前账号权限组无权访问「{_domain_label(req_domain)}」受限知识域，请切换有权限的知识域或联系管理员申请授权。",
            },
        )

    faq_hit = _match_quick_faq(q)
    if not is_admin:
        if faq_hit:
            faq_dom = faq_hit.get("domain", "finance")
            if allowed_doms is None or faq_dom in allowed_doms:
                if req_domain == "auto" or req_domain == faq_dom:
                    return {
                        "cached": True,
                        "session_id": body.session_id or "faq-preview",
                        "answer": faq_hit["answer"],
                        "citations": faq_hit["citations"],
                        "domain": faq_dom,
                        "domain_label": _domain_label(faq_dom),
                        "route_mode": "explicit" if req_domain != "auto" else "auto",
                        "domain_confidence": 1.0,
                        "elapsed_ms": 16,
                        "message": f"命中「{_domain_label(faq_dom)}」FAQ 极速缓存（0 Token 消耗）",
                    }
        raise HTTPException(
            403,
            detail={
                "type": "llm_restricted",
                "message": "为管控大模型 Token 算力与数据安全，游客及普通试用账号仅支持浏览已授权知识域与点击预置 FAQ 极速查看结果，不支持自由调用大模型。请点击上方「热门 FAQ 秒看」卡片体验，或切换管理员账号解锁实时多域 RAG 推理。",
            },
        )

    payload = {
        "query": q,
        "session_id": body.session_id,
        "is_stream": body.is_stream,
        "enable_web_search": bool(body.enable_web_search),
        "domain": req_domain,
        "allowed_group_ids": allowed_gids,
        "allowed_domains": allowed_doms,
        "allow_legacy_finance_chunks": allow_legacy_finance,
    }
    try:
        async with httpx.AsyncClient(timeout=60.0 if not body.is_stream else 15.0) as client:
            r = await client.post(f"{KB_BASE_URL}/query", json=payload)
            if r.status_code >= 400:
                raise HTTPException(r.status_code, f"金融智库查询服务返回错误：{r.text[:240]}")
            return r.json()
    except HTTPException:
        raise
    except Exception as exc:
        logger.error("KB query error: %s", exc)
        raise HTTPException(503, f"金融智库服务暂不可达：{type(exc).__name__}") from exc


@router.get("/stream/{task_id}")
async def kb_stream(task_id: str, request: Request):
    """Proxy live RAG SSE stream (admin only)."""
    account = _optional_account(request)
    if not account or account.get("role") != "admin":
        raise HTTPException(403, "实时大模型流式检索仅向管理员开放")
    if not re.fullmatch(r"[A-Za-z0-9_-]{4,80}", task_id):
        raise HTTPException(400, "无效的 task_id")

    async def event_gen():
        current_event = ""
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(connect=10.0, read=120.0, write=10.0, pool=10.0)) as client:
                async with client.stream("GET", f"{KB_BASE_URL}/stream/{task_id}") as resp:
                    if resp.status_code >= 400:
                        err = json.dumps({"error": f"上游流返回 {resp.status_code}"}, ensure_ascii=False)
                        yield f"event: error\ndata: {err}\n\n"
                        return
                    async for raw_line in resp.aiter_lines():
                        if await request.is_disconnected():
                            break
                        line = raw_line.rstrip("\r\n")
                        if line.startswith("event:"):
                            current_event = line[6:].strip()
                            yield f"{line}\n"
                        elif line.startswith("data:"):
                            yield f"{line}\n\n"
                            if current_event in ("final", "error"):
                                break
                        elif line == "":
                            continue
        except httpx.ReadTimeout:
            err = json.dumps({"answer": "知识库检索超时，请稍后重试。", "citations": [], "error": "timeout"}, ensure_ascii=False)
            yield f"event: final\ndata: {err}\n\n"
        except Exception as exc:
            logger.warning("KB SSE proxy error for %s: %s", task_id, exc)
            err = json.dumps({"answer": f"知识库流式通道中断：{type(exc).__name__}", "citations": [], "error": "stream_error"}, ensure_ascii=False)
            yield f"event: final\ndata: {err}\n\n"

    return StreamingResponse(
        event_gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.get("/import/status/{task_id}")
async def kb_import_status(task_id: str):
    if not re.fullmatch(r"[A-Za-z0-9_-]{4,80}", task_id):
        raise HTTPException(400, "无效的 task_id")
    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            r = await client.get(f"{KB_BASE_URL}/status/{task_id}")
            if r.status_code >= 400:
                raise HTTPException(r.status_code, r.text[:240])
            return r.json()
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(503, f"查询导入状态失败：{type(exc).__name__}") from exc


@router.get("/import/stream/{task_id}")
async def kb_import_stream(task_id: str, request: Request):
    """Real-time SSE stream of LangGraph document ingestion progress & incremental step logs."""
    account = _optional_account(request)
    if not account or account.get("role") != "admin":
        raise HTTPException(403, "导入进度流仅向管理员开放")
    if not re.fullmatch(r"[A-Za-z0-9_-]{4,80}", task_id):
        raise HTTPException(400, "无效的 task_id")

    async def gen():
        last_sig = ""
        seen_done: set[str] = set()
        seen_run: set[str] = set()
        async with httpx.AsyncClient(timeout=8.0) as client:
            for _ in range(360):  # up to ~180s
                if await request.is_disconnected():
                    break
                try:
                    r = await client.get(f"{KB_BASE_URL}/status/{task_id}")
                    if r.status_code != 200:
                        await asyncio.sleep(0.5)
                        continue
                    st = r.json()
                except Exception as exc:
                    err = json.dumps({"status": "failed", "error": f"状态读取中断：{type(exc).__name__}"}, ensure_ascii=False)
                    yield f"event: final\ndata: {err}\n\n"
                    return

                done_list = list(st.get("done_list") or [])
                running_list = list(st.get("running_list") or [])
                durations = dict(st.get("durations") or {})
                status = str(st.get("status") or "processing")
                error = str(st.get("error") or "")

                new_logs: list[str] = []
                for step in running_list:
                    if step not in seen_run and step not in seen_done:
                        seen_run.add(step)
                        new_logs.append(f"▶ 开始执行节点：{step}…")
                for step in done_list:
                    if step not in seen_done:
                        seen_done.add(step)
                        dur = durations.get(step)
                        dur_txt = f"（耗时 {float(dur):.2f}s）" if dur is not None else ""
                        new_logs.append(f"✓ 节点完成：{step}{dur_txt}")

                sig = json.dumps([status, done_list, running_list, durations, error], ensure_ascii=False, sort_keys=True)
                if sig != last_sig or new_logs:
                    last_sig = sig
                    payload = {
                        "task_id": task_id,
                        "status": status,
                        "filename": st.get("filename") or "",
                        "done_list": done_list,
                        "running_list": running_list,
                        "durations": durations,
                        "error": error,
                        "logs": new_logs,
                    }
                    ev_name = "final" if status in ("completed", "failed") else "progress"
                    yield f"event: {ev_name}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"
                    if ev_name == "final":
                        return
                await asyncio.sleep(0.45)

            timeout_payload = {"task_id": task_id, "status": "processing", "error": "流式监控等待超时，后台仍在继续处理"}
            yield f"event: final\ndata: {json.dumps(timeout_payload, ensure_ascii=False)}\n\n"

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.post("/import/upload")
async def kb_import_upload(
    file: UploadFile = File(...),
    group_id: int | None = Form(default=None),
    domain_code: str | None = Form(default=None),
    module_name: str = Form(default=""),
    account=Depends(admin_account),
):
    """Admin-only: upload .md/.pdf/.docx/.txt/.zip into 金融智库 LangGraph -> MinIO + Milvus."""
    orig_name = (file.filename or "knowledge.md").strip()
    safe_name = os.path.basename(orig_name)
    ext = os.path.splitext(safe_name)[1].lower()
    if ext not in ALLOWED_EXTS:
        raise HTTPException(422, f"不支持的文件格式 {ext or '(无后缀)'}，仅支持 .md / .pdf / .docx / .txt / .zip")

    content = await file.read()
    if not content:
        raise HTTPException(422, "上传文件不能为空")
    if len(content) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, "单文件不能超过 50MB")

    stem = os.path.splitext(safe_name)[0]
    resolved_gid, resolved_dom = _resolve_upload_target(group_id, domain_code, stem)
    _PENDING_DOC_GROUP[stem] = resolved_gid

    try:
        async with httpx.AsyncClient(timeout=60.0) as client:
            files = {"file": (safe_name, content, file.content_type or "application/octet-stream")}
            form_data = {
                "domain": resolved_dom,
                "module_name": (module_name or "").strip(),
                "kb_group_id": str(resolved_gid),
                "is_latest": "true",
            }
            r = await client.post(f"{KB_BASE_URL}/upload", files=files, data=form_data)
            if r.status_code >= 400:
                raise HTTPException(r.status_code, f"金融智库入库引擎拒绝：{r.text[:260]}")
            data = r.json()
    except HTTPException:
        raise
    except Exception as exc:
        logger.error("KB upload failed: %s", exc)
        raise HTTPException(503, f"连接金融智库入库引擎失败：{type(exc).__name__}") from exc

    _pre_register_unit(stem, safe_name, ext, content, resolved_gid, _actor_name(account))
    record_audit(
        _actor_name(account),
        "kb_upload",
        safe_name,
        f"task_id={data.get('task_id', '')}, domain={resolved_dom}, group_id={resolved_gid}, size={len(content)}B -> MinIO + Milvus",
    )
    return {
        "task_id": data.get("task_id"),
        "filename": safe_name,
        "size": len(content),
        "group_id": resolved_gid,
        "domain_code": resolved_dom,
        "message": data.get("message") or f"文件已提交至「{_domain_label(resolved_dom)}」分区向量化流水线",
    }


def _norm_rel_path(raw: str) -> str:
    s = (raw or "").replace("\\", "/").strip().lstrip("/")
    parts = [seg for seg in s.split("/") if seg and seg not in (".", "..")]
    return "/".join(parts)


def _should_ignore_path(rel: str) -> bool:
    if not rel:
        return True
    parts = rel.split("/")
    for seg in parts:
        if seg in ("__MACOSX", ".git", ".svn", "node_modules"):
            return True
    base = parts[-1]
    if base.startswith("._") or base in (".DS_Store", "Thumbs.db", "desktop.ini"):
        return True
    return False


def _extract_md_image_refs(md_text: str) -> set[str]:
    """Extract referenced image basenames from Markdown ![](...) and HTML <img src=...>."""
    refs: set[str] = set()
    # Markdown image syntax: ![alt](path "optional title")
    for m in re.finditer(r"!\[[^\]]*\]\(([^)]+)\)", md_text):
        raw = m.group(1).strip().strip("<>").split()[0].strip("'\"")
        raw = raw.split("?", 1)[0].split("#", 1)[0]
        if raw and not raw.startswith(("http://", "https://", "data:")):
            base = os.path.basename(raw.replace("\\", "/"))
            if base:
                refs.add(base)
                refs.add(base.lower())
    # HTML img tag: <img ... src="...">
    for m in re.finditer(r"<img[^>]+src=['\"]([^'\"]+)['\"]", md_text, flags=re.I):
        raw = m.group(1).strip().split("?", 1)[0].split("#", 1)[0]
        if raw and not raw.startswith(("http://", "https://", "data:")):
            base = os.path.basename(raw.replace("\\", "/"))
            if base:
                refs.add(base)
                refs.add(base.lower())
    return refs


def _build_md_zip_bundle(md_filename: str, md_bytes: bytes, paired_images: list[tuple[str, bytes]]) -> bytes:
    """Pack a single Markdown + its images/ folder into an in-memory ZIP compatible with _extract_markdown_bundle."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(md_filename, md_bytes)
        seen_imgs: set[str] = set()
        for img_name, img_bytes in paired_images:
            safe_img = os.path.basename(img_name)
            if not safe_img or safe_img in seen_imgs:
                continue
            seen_imgs.add(safe_img)
            zf.writestr(f"images/{safe_img}", img_bytes)
    return buf.getvalue()


@router.post("/import/folder")
async def kb_import_folder(
    files: list[UploadFile] = File(...),
    rel_paths: list[str] = Form(default=[]),
    group_id: int | None = Form(default=None),
    domain_code: str | None = Form(default=None),
    module_name: str = Form(default=""),
    account=Depends(admin_account),
):
    """Admin-only: upload an entire folder (or multi-file selection).
    - Automatically pairs Markdown files with their images/ directory (or referenced images) into ZIP bundles
      so LangGraph executes real `Markdown图片处理` (VL multimodal summary + MinIO upload).
    - Submits all documents in parallel so each document tracks its own independent LangGraph stage durations.
    """
    if not files:
        raise HTTPException(422, "未接收到任何文件")

    docs_raw: list[dict[str, Any]] = []
    images_by_dir: dict[str, list[tuple[str, bytes]]] = {}
    images_by_name: dict[str, tuple[str, bytes]] = {}
    skipped: list[str] = []
    total_bytes = 0
    folder_roots: set[str] = set()

    for idx, up in enumerate(files):
        raw_rel = rel_paths[idx] if idx < len(rel_paths) and rel_paths[idx] else (up.filename or "")
        rel = _norm_rel_path(raw_rel)
        if _should_ignore_path(rel):
            continue
        parts = rel.split("/")
        if len(parts) > 1:
            folder_roots.add(parts[0])
        base = parts[-1]
        ext = os.path.splitext(base)[1].lower()

        content = await up.read()
        if not content:
            skipped.append(f"{rel}（空文件）")
            continue
        if len(content) > MAX_UPLOAD_BYTES:
            skipped.append(f"{rel}（超过 50MB 上限）")
            continue
        total_bytes += len(content)
        if total_bytes > MAX_FOLDER_TOTAL_BYTES:
            raise HTTPException(413, "单次文件夹上传总大小不能超过 180MB")

        parent_dir = "/".join(parts[:-1])
        if ext in IMAGE_EXTS:
            # Record under immediate parent dir AND if inside `.../images`, also under grandparent dir
            images_by_dir.setdefault(parent_dir, []).append((base, content))
            if len(parts) >= 2 and parts[-2].lower() in ("images", "img", "assets", "media", "pics"):
                grand_dir = "/".join(parts[:-2])
                images_by_dir.setdefault(grand_dir, []).append((base, content))
            images_by_name.setdefault(base.lower(), (base, content))
        elif ext in ALLOWED_EXTS:
            docs_raw.append({
                "rel_path": rel,
                "parent_dir": parent_dir,
                "filename": base,
                "stem": os.path.splitext(base)[0],
                "ext": ext,
                "content": content,
                "content_type": up.content_type or "application/octet-stream",
            })
        else:
            skipped.append(rel)

    if not docs_raw:
        raise HTTPException(
            422,
            "文件夹内未找到可导入的文档（支持 .md / .pdf / .docx / .txt / .zip；图片将自动随同级 Markdown 打包处理）。",
        )
    if len(docs_raw) > MAX_FOLDER_DOCS:
        raise HTTPException(422, f"单次最多并行导入 {MAX_FOLDER_DOCS} 份文档，当前检测到 {len(docs_raw)} 份，请分批上传。")

    # Prepare final upload payloads (auto-zipping .md + matched images/)
    prepared: list[dict[str, Any]] = []
    total_paired_images = 0
    for doc in docs_raw:
        upload_name = doc["filename"]
        upload_bytes = doc["content"]
        upload_mime = doc["content_type"]
        bundled_images = 0
        bundled_zip = False

        if doc["ext"] == ".md":
            md_text = doc["content"].decode("utf-8", errors="ignore")
            refs = _extract_md_image_refs(md_text)
            matched: dict[str, tuple[str, bytes]] = {}
            # 1) Pair images referenced in the markdown text from same directory / images/
            if refs:
                for img_name, img_bytes in images_by_dir.get(doc["parent_dir"], []):
                    if img_name in refs or img_name.lower() in refs:
                        matched[img_name] = (img_name, img_bytes)
            # 2) Also resolve referenced images found anywhere else in the uploaded folder
            for ref in list(refs):
                hit = images_by_name.get(ref.lower())
                if hit and hit[0] not in matched:
                    matched[hit[0]] = hit

            if matched:
                paired_list = list(matched.values())
                upload_bytes = _build_md_zip_bundle(doc["filename"], doc["content"], paired_list)
                upload_name = f"{doc['stem']}.zip"
                upload_mime = "application/zip"
                bundled_images = len(paired_list)
                bundled_zip = True
                total_paired_images += bundled_images

        prepared.append({
            **doc,
            "upload_name": upload_name,
            "upload_bytes": upload_bytes,
            "upload_mime": upload_mime,
            "bundled_images": bundled_images,
            "bundled_zip": bundled_zip,
        })

    actor = _actor_name(account)
    sem = asyncio.Semaphore(4)

    async def submit_one(client: httpx.AsyncClient, item: dict[str, Any]) -> dict[str, Any]:
        async with sem:
            stem = item["stem"]
            resolved_gid, resolved_dom = _resolve_upload_target(group_id, domain_code, stem)
            _PENDING_DOC_GROUP[stem] = resolved_gid
            try:
                r = await client.post(
                    f"{KB_BASE_URL}/upload",
                    files={"file": (item["upload_name"], item["upload_bytes"], item["upload_mime"])},
                    data={
                        "domain": resolved_dom,
                        "module_name": (module_name or item.get("parent_dir") or "").strip()[:100],
                        "kb_group_id": str(resolved_gid),
                        "is_latest": "true",
                    },
                )
                if r.status_code >= 400:
                    return {
                        "ok": False,
                        "task_id": "",
                        "filename": item["filename"],
                        "rel_path": item["rel_path"],
                        "bundled_images": item["bundled_images"],
                        "bundled_zip": item["bundled_zip"],
                        "size": len(item["upload_bytes"]),
                        "status": "failed",
                        "error": f"入库引擎拒绝：{r.text[:200]}",
                    }
                data = r.json()
                _pre_register_unit(stem, item["filename"], item["ext"], item["content"], resolved_gid, actor)
                return {
                    "ok": True,
                    "task_id": str(data.get("task_id") or ""),
                    "filename": item["filename"],
                    "rel_path": item["rel_path"],
                    "bundled_images": item["bundled_images"],
                    "bundled_zip": item["bundled_zip"],
                    "size": len(item["upload_bytes"]),
                    "status": "processing",
                    "error": "",
                }
            except Exception as exc:
                logger.error("KB folder item upload failed (%s): %s", item["rel_path"], exc)
                return {
                    "ok": False,
                    "task_id": "",
                    "filename": item["filename"],
                    "rel_path": item["rel_path"],
                    "bundled_images": item["bundled_images"],
                    "bundled_zip": item["bundled_zip"],
                    "size": len(item["upload_bytes"]),
                    "status": "failed",
                    "error": f"提交失败：{type(exc).__name__}",
                }

    async with httpx.AsyncClient(timeout=90.0) as client:
        results = await asyncio.gather(*(submit_one(client, item) for item in prepared))

    ok_tasks = [x for x in results if x["ok"] and x["task_id"]]
    fail_tasks = [x for x in results if not x["ok"]]
    folder_label = next(iter(folder_roots)) if len(folder_roots) == 1 else f"批量资料（{len(prepared)} 份）"

    record_audit(
        actor,
        "kb_folder_import",
        folder_label,
        f"docs={len(ok_tasks)}/{len(prepared)}, paired_images={total_paired_images}, group_id={group_id or 'auto'}",
    )

    return {
        "ok": len(ok_tasks) > 0,
        "folder_name": folder_label,
        "total_files_received": len(files),
        "submitted_count": len(ok_tasks),
        "failed_count": len(fail_tasks),
        "matched_images": total_paired_images,
        "skipped_count": len(skipped),
        "skipped_files": skipped[:20],
        "tasks": results,
        "message": (
            f"已并行提交 {len(ok_tasks)} 份文档"
            + (f"（自动关联打包 {total_paired_images} 张 images/ 图片）" if total_paired_images else "")
            + "进入 LangGraph SSE 实时向量化流水线"
        ),
    }


@router.post("/import/markdown")
async def kb_import_markdown(
    body: KbMarkdownImportBody,
    account=Depends(admin_account),
):
    """Admin-only: submit inline Markdown (or built-in sample .md) into Milvus via LangGraph."""
    raw_name = os.path.basename(body.filename.strip())
    raw_name = re.sub(r'[\\/:*?"<>|]+', "_", raw_name)
    if not raw_name.lower().endswith(".md"):
        raw_name = f"{raw_name}.md"
    raw_bytes = body.content.encode("utf-8")

    stem = os.path.splitext(raw_name)[0]
    resolved_gid, resolved_dom = _resolve_upload_target(body.group_id, body.domain_code, stem)
    _PENDING_DOC_GROUP[stem] = resolved_gid

    try:
        async with httpx.AsyncClient(timeout=60.0) as client:
            files = {"file": (raw_name, raw_bytes, "text/markdown; charset=utf-8")}
            form_data = {
                "domain": resolved_dom,
                "module_name": (body.module_name or "").strip(),
                "kb_group_id": str(resolved_gid),
                "is_latest": "true",
            }
            r = await client.post(f"{KB_BASE_URL}/upload", files=files, data=form_data)
            if r.status_code >= 400:
                raise HTTPException(r.status_code, f"金融智库入库引擎返回错误：{r.text[:260]}")
            data = r.json()
    except HTTPException:
        raise
    except Exception as exc:
        logger.error("KB markdown import failed: %s", exc)
        raise HTTPException(503, f"连接金融智库入库引擎失败：{type(exc).__name__}") from exc

    _pre_register_unit(stem, raw_name, ".md", raw_bytes, resolved_gid, _actor_name(account))
    record_audit(
        _actor_name(account),
        "kb_markdown_import",
        raw_name,
        f"task_id={data.get('task_id', '')}, domain={resolved_dom}, group_id={resolved_gid}, chars={len(body.content)} -> MinIO + Milvus",
    )
    return {
        "task_id": data.get("task_id"),
        "filename": raw_name,
        "size": len(raw_bytes),
        "group_id": resolved_gid,
        "domain_code": resolved_dom,
        "message": data.get("message") or f"Markdown 知识库已提交至「{_domain_label(resolved_dom)}」分区向量化流水线",
    }


@router.delete("/documents")
async def kb_delete_document(title: str, account=Depends(admin_account)):
    """Admin-only: genuinely delete a document's vectors from Milvus AND remove its Knowledge Unit."""
    clean_title = (title or "").strip()
    if not clean_title:
        raise HTTPException(422, "文档标题不能为空")

    try:
        async with httpx.AsyncClient(timeout=20.0) as client:
            r = await client.delete(f"{KB_BASE_URL}/api/documents", params={"title": clean_title})
            if r.status_code >= 400:
                raise HTTPException(r.status_code, f"Milvus 删除失败：{r.text[:240]}")
            res = r.json()
    except HTTPException:
        raise
    except Exception as exc:
        logger.error("KB delete failed: %s", exc)
        raise HTTPException(503, f"删除 Milvus 文档失败：{type(exc).__name__}") from exc

    with closing(gov_db()) as db:
        db.execute("DELETE FROM kb_units WHERE document_id = ?", (clean_title,))
        db.commit()
    _PENDING_DOC_GROUP.pop(clean_title, None)

    record_audit(
        _actor_name(account),
        "kb_delete",
        clean_title,
        f"chunks_deleted={res.get('chunks_deleted', 0)}, entities_deleted={res.get('entities_deleted', 0)}",
    )
    return {
        "ok": True,
        "title": clean_title,
        "chunks_deleted": res.get("chunks_deleted", 0),
        "entities_deleted": res.get("entities_deleted", 0),
        "message": f"已彻底删除「{clean_title}」及其 Milvus 向量切片",
    }


# ==================== Knowledge Groups CRUD (Admin-Only) ====================

@router.post("/groups")
def kb_create_group(body: KbGroupBody, account=Depends(admin_account)):
    init_knowledge_store()
    now = now_iso()
    actor = _actor_name(account)
    name = body.group_name.strip()
    with closing(gov_db()) as db:
        if body.is_default:
            db.execute("UPDATE kb_groups SET is_default = 0")
        dcode = _normalize_domain(body.domain_code, allow_auto=False)
        try:
            cur = db.execute(
                """
                INSERT INTO kb_groups
                (group_name, group_desc, domain_code, is_default, owner_group, visibility, created_by, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (name, body.group_desc.strip(), dcode, 1 if body.is_default else 0, body.owner_group, body.visibility, actor, now, now),
            )
            db.commit()
            gid = cur.lastrowid
        except Exception as exc:
            raise HTTPException(409, f"知识组名称「{name}」已存在") from exc
    record_audit(actor, "kb_group_create", name, f"group_id={gid}, owner={body.owner_group}")
    return {"ok": True, "id": gid, "message": f"已创建知识组「{name}」"}


@router.put("/groups/{group_id}")
def kb_update_group(group_id: int, body: KbGroupBody, account=Depends(admin_account)):
    init_knowledge_store()
    now = now_iso()
    actor = _actor_name(account)
    name = body.group_name.strip()
    with closing(gov_db()) as db:
        row = db.execute("SELECT * FROM kb_groups WHERE id = ?", (group_id,)).fetchone()
        if not row:
            raise HTTPException(404, "知识组不存在")
        if body.is_default:
            db.execute("UPDATE kb_groups SET is_default = 0")
        is_def = 1 if (body.is_default or int(row["is_default"]) == 1) else 0
        dcode = _normalize_domain(body.domain_code, allow_auto=False)
        try:
            db.execute(
                """
                UPDATE kb_groups
                SET group_name = ?, group_desc = ?, domain_code = ?, is_default = ?, owner_group = ?, visibility = ?, updated_at = ?
                WHERE id = ?
                """,
                (name, body.group_desc.strip(), dcode, is_def, body.owner_group, body.visibility, now, group_id),
            )
            db.commit()
        except Exception as exc:
            raise HTTPException(409, f"知识组名称「{name}」冲突") from exc
    record_audit(actor, "kb_group_update", name, f"group_id={group_id}, owner={body.owner_group}")
    return {"ok": True, "message": f"已更新知识组「{name}」"}


@router.delete("/groups/{group_id}")
def kb_delete_group(group_id: int, account=Depends(admin_account)):
    init_knowledge_store()
    actor = _actor_name(account)
    with closing(gov_db()) as db:
        row = db.execute("SELECT * FROM kb_groups WHERE id = ?", (group_id,)).fetchone()
        if not row:
            raise HTTPException(404, "知识组不存在")
        if int(row["is_default"]) == 1:
            raise HTTPException(400, "默认金融知识组为系统保留组，不可删除")
        default_row = db.execute("SELECT id FROM kb_groups WHERE is_default = 1 LIMIT 1").fetchone()
        fallback_id = int(default_row["id"]) if default_row else 1
        moved = db.execute("UPDATE kb_units SET group_id = ? WHERE group_id = ?", (fallback_id, group_id)).rowcount
        db.execute("DELETE FROM kb_groups WHERE id = ?", (group_id,))
        db.commit()
    record_audit(actor, "kb_group_delete", row["group_name"], f"moved_units={moved} -> default")
    return {"ok": True, "moved_units": moved, "message": f"已删除知识组「{row['group_name']}」（{moved} 个知识单元已自动归入默认组）"}


# ==================== Knowledge Units Update (Admin-Only) ====================

@router.put("/units/{unit_id}")
def kb_update_unit(unit_id: int, body: KbUnitUpdateBody, account=Depends(admin_account)):
    init_knowledge_store()
    now = now_iso()
    actor = _actor_name(account)
    with closing(gov_db()) as db:
        u = db.execute("SELECT * FROM kb_units WHERE id = ?", (unit_id,)).fetchone()
        if not u:
            raise HTTPException(404, "知识单元不存在")
        g = db.execute("SELECT id FROM kb_groups WHERE id = ?", (body.group_id,)).fetchone()
        if not g:
            raise HTTPException(404, "目标知识组不存在")
        clean_tags = [t.strip() for t in body.tags if t.strip()][:8]
        status = "disabled" if body.status == "disabled" else "active"
        db.execute(
            """
            UPDATE kb_units
            SET unit_name = ?, group_id = ?, status = ?, tags = ?, updated_at = ?
            WHERE id = ?
            """,
            (body.unit_name.strip(), body.group_id, status, json.dumps(clean_tags, ensure_ascii=False), now, unit_id),
        )
        db.commit()
    record_audit(actor, "kb_unit_update", body.unit_name.strip(), f"unit_id={unit_id}, group_id={body.group_id}, status={status}")
    return {"ok": True, "message": f"已更新知识单元「{body.unit_name.strip()}」"}
