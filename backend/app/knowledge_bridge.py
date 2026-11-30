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
from .governance import gov_db, now_iso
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


KB_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS kb_groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_name TEXT NOT NULL UNIQUE,
    group_desc TEXT NOT NULL DEFAULT '',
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
    ("默认金融知识组", "未指定分类的通用金融资料与制度默认归属组（系统保留，不可删除）", 1, "trial_readonly", "public"),
    ("上市银行财报组", "收录招商银行、平安银行等上市金融机构定期季报、年报与业绩摘要", 0, "wealth_trade", "public"),
    ("私募与资管合规组", "收录私募基金投教问答、资管新规、理财产品风险揭示与消保办法", 0, "wealth_trade", "public"),
    ("信贷风控制度组", "收录商业银行贷款五级分类、拨备覆盖率监管口径与不良资产处置手册", 0, "credit_risk", "restricted"),
]

# Track user-selected group_id for newly uploaded document titles so sync binds them accurately
_PENDING_DOC_GROUP: dict[str, int] = {}


def init_knowledge_store() -> None:
    now = now_iso()
    with closing(gov_db()) as db:
        db.executescript(KB_SCHEMA_SQL)
        cnt = db.execute("SELECT COUNT(*) FROM kb_groups").fetchone()[0]
        if cnt == 0:
            for gname, gdesc, is_def, owner_g, vis in DEFAULT_KB_GROUPS:
                db.execute(
                    """
                    INSERT OR IGNORE INTO kb_groups
                    (group_name, group_desc, is_default, owner_group, visibility, created_by, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, 'yuehan', ?, ?)
                    """,
                    (gname, gdesc, is_def, owner_g, vis, now, now),
                )
        db.commit()


def _infer_group_id(db, title: str, category: str) -> int:
    if title in _PENDING_DOC_GROUP:
        gid = _PENDING_DOC_GROUP[title]
        row = db.execute("SELECT id FROM kb_groups WHERE id = ?", (gid,)).fetchone()
        if row:
            return int(row["id"])
    low = f"{title} {category}".lower()
    target_name = "默认金融知识组"
    if any(k in low for k in ("报告", "年报", "季报", "银行", "茅台", "财报")):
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
                existing = db.execute("SELECT id FROM kb_units WHERE document_id = ?", (title,)).fetchone()
                if existing:
                    db.execute(
                        "UPDATE kb_units SET chunk_count = ?, total_text_length = ?, updated_at = ? WHERE id = ?",
                        (chunks, chars, now, existing["id"]),
                    )
                else:
                    gid = _infer_group_id(db, title, cat)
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
            SELECT u.*, g.group_name
            FROM kb_units u
            LEFT JOIN kb_groups g ON u.group_id = g.id
            ORDER BY u.id DESC
            """
        ).fetchall()

        units: list[dict[str, Any]] = []
        counts_by_group: dict[int, dict[str, int]] = {}
        for r in units_rows:
            u = dict(r)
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
            agg = counts_by_group.get(int(g["id"]), {"unit_count": 0, "chunk_count": 0, "char_count": 0})
            g.update(agg)
            groups.append(g)

    return groups, units


# Pre-verified 0-Token FAQ answers derived from the real indexed documents so Guests/Viewers
# can experience instant RAG results with Citations WITHOUT invoking any LLM!
KB_QUICK_FAQS: list[dict[str, Any]] = [
    {
        "id": "faq_pab_q1",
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
]


SAMPLE_MD_TEMPLATES: list[dict[str, str]] = [
    {
        "id": "credit_risk_handbook",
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
]


class KbQueryBody(BaseModel):
    query: str = Field(min_length=1, max_length=2000)
    session_id: str | None = None
    is_stream: bool = True
    enable_web_search: bool = False


class KbMarkdownImportBody(BaseModel):
    filename: str = Field(min_length=1, max_length=160)
    content: str = Field(min_length=10, max_length=500_000)
    group_id: int | None = None


class KbGroupBody(BaseModel):
    group_name: str = Field(min_length=1, max_length=100)
    group_desc: str = Field(default="", max_length=500)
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

    return {
        "online": online,
        "can_call_llm": is_admin,
        "can_manage": is_admin,
        "engine": {
            "name": "金融智库 · 金融文档 RAG 引擎",
            "upstream": "finance-knowledge-app (LangGraph)",
            "vector_db": "Milvus",
            "object_store": "MinIO",
            "doc_store": "MongoDB",
            "meta_db": "MySQL (finance_gov)" if is_gov_mysql_enabled() else "SQLite",
            "pipeline": "BGE 向量 + HyDE 双路召回（按需开启 MCP 联网）+ RRF 融合 + Cross-Encoder 重排",
        },
        "stats": {
            "documents": len(doc_items) if online else len(units),
            "chunks": int(stats.get("chunks", 0)) if isinstance(stats, dict) else 0,
            "sessions": int(stats.get("sessions", 0)) if isinstance(stats, dict) else 0,
            "groups": len(groups),
            "units": len(units),
        },
        "groups": groups,
        "units": units,
        "documents": doc_items,
        "tasks": tasks.get("items", []) if isinstance(tasks, dict) else [],
        "faqs": [{"id": f["id"], "tag": f["tag"], "question": f["question"]} for f in KB_QUICK_FAQS],
        "samples": SAMPLE_MD_TEMPLATES,
    }


@router.get("/graph")
async def kb_graph(request: Request):
    """Build real-time Financial Knowledge Graph from Milvus entities/chunks + MySQL kb_groups/kb_units (0-Token)."""
    init_knowledge_store()
    async with httpx.AsyncClient(timeout=12.0) as client:
        gdata, docs_resp = await asyncio.gather(
            _safe_get_json(client, "/api/graph-data", {"documents": [], "total_chunks_scanned": 0, "total_entities": 0}),
            _safe_get_json(client, "/api/documents", {"items": []}),
        )

    doc_items = docs_resp.get("items", []) if isinstance(docs_resp, dict) else []
    online = bool(gdata.get("documents")) or bool(doc_items)
    groups, units = _sync_units_with_milvus(doc_items, bool(doc_items))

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

    graph_docs = gdata.get("documents") or []
    for d in graph_docs:
        ft = str(d.get("file_title") or "").strip()
        if not ft:
            continue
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
    """Query 金融智库.
    - Guests / non-admin viewers can hit instant 0-Token FAQ cache, NEVER live LLM!
    - Admins (`yuehan`) can invoke full live LangGraph + Milvus + LLM SSE RAG.
    """
    account = _optional_account(request)
    is_admin = bool(account and account.get("role") == "admin")
    q = body.query.strip()

    faq_hit = _match_quick_faq(q)
    if not is_admin:
        if faq_hit:
            return {
                "cached": True,
                "session_id": body.session_id or "faq-preview",
                "answer": faq_hit["answer"],
                "citations": faq_hit["citations"],
                "elapsed_ms": 16,
                "message": "命中金融智库 FAQ 极速缓存（0 Token 消耗）",
            }
        raise HTTPException(
            403,
            detail={
                "type": "llm_restricted",
                "message": "为管控金融大模型 Token 算力与数据安全，游客及普通试用账号仅支持浏览知识库与点击预置 FAQ 极速查看结果，不支持自由调用大模型。请点击上方「热门 FAQ 秒看」卡片体验，或切换管理员账号 yuehan 解锁实时 RAG 大模型推理。",
            },
        )

    payload = {
        "query": q,
        "session_id": body.session_id,
        "is_stream": body.is_stream,
        "enable_web_search": bool(body.enable_web_search),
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
    if group_id:
        _PENDING_DOC_GROUP[stem] = int(group_id)

    try:
        async with httpx.AsyncClient(timeout=60.0) as client:
            files = {"file": (safe_name, content, file.content_type or "application/octet-stream")}
            r = await client.post(f"{KB_BASE_URL}/upload", files=files)
            if r.status_code >= 400:
                raise HTTPException(r.status_code, f"金融智库入库引擎拒绝：{r.text[:260]}")
            data = r.json()
    except HTTPException:
        raise
    except Exception as exc:
        logger.error("KB upload failed: %s", exc)
        raise HTTPException(503, f"连接金融智库入库引擎失败：{type(exc).__name__}") from exc

    _pre_register_unit(stem, safe_name, ext, content, group_id, _actor_name(account))
    record_audit(
        _actor_name(account),
        "kb_upload",
        safe_name,
        f"task_id={data.get('task_id', '')}, group_id={group_id or 'auto'}, size={len(content)}B -> MinIO + Milvus",
    )
    return {
        "task_id": data.get("task_id"),
        "filename": safe_name,
        "size": len(content),
        "group_id": group_id,
        "message": data.get("message") or "文件已提交至金融智库 LangGraph 向量化流水线",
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
            if group_id:
                _PENDING_DOC_GROUP[stem] = int(group_id)
            try:
                r = await client.post(
                    f"{KB_BASE_URL}/upload",
                    files={"file": (item["upload_name"], item["upload_bytes"], item["upload_mime"])},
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
                _pre_register_unit(stem, item["filename"], item["ext"], item["content"], group_id, actor)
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
    if body.group_id:
        _PENDING_DOC_GROUP[stem] = int(body.group_id)

    try:
        async with httpx.AsyncClient(timeout=60.0) as client:
            files = {"file": (raw_name, raw_bytes, "text/markdown; charset=utf-8")}
            r = await client.post(f"{KB_BASE_URL}/upload", files=files)
            if r.status_code >= 400:
                raise HTTPException(r.status_code, f"金融智库入库引擎返回错误：{r.text[:260]}")
            data = r.json()
    except HTTPException:
        raise
    except Exception as exc:
        logger.error("KB markdown import failed: %s", exc)
        raise HTTPException(503, f"连接金融智库入库引擎失败：{type(exc).__name__}") from exc

    _pre_register_unit(stem, raw_name, ".md", raw_bytes, body.group_id, _actor_name(account))
    record_audit(
        _actor_name(account),
        "kb_markdown_import",
        raw_name,
        f"task_id={data.get('task_id', '')}, group_id={body.group_id or 'auto'}, chars={len(body.content)} -> MinIO + Milvus",
    )
    return {
        "task_id": data.get("task_id"),
        "filename": raw_name,
        "size": len(raw_bytes),
        "group_id": body.group_id,
        "message": data.get("message") or "Markdown 知识库已提交至 LangGraph 向量化流水线",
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
        try:
            cur = db.execute(
                """
                INSERT INTO kb_groups
                (group_name, group_desc, is_default, owner_group, visibility, created_by, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (name, body.group_desc.strip(), 1 if body.is_default else 0, body.owner_group, body.visibility, actor, now, now),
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
        try:
            db.execute(
                """
                UPDATE kb_groups
                SET group_name = ?, group_desc = ?, is_default = ?, owner_group = ?, visibility = ?, updated_at = ?
                WHERE id = ?
                """,
                (name, body.group_desc.strip(), is_def, body.owner_group, body.visibility, now, group_id),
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
