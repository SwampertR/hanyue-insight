#!/usr/bin/env python3
"""Synthetic Financial Demo Database Generator for Hanyue Insight (越界问数).

Generates 100% synthetic, privacy-safe banking demo tables covering all 35 semantic
metrics in `backend/app/catalog.py`, all 5 Read-Only SQL Sandbox presets, and 90-day
historical snapshot trends.

Usage:
  # 1. Generate SQLite demo database (default: backend/data/demo_finance.sqlite3)
  python scripts/seed_demo_data.py

  # 2. Also export MySQL 8.0 DDL + INSERT script for Docker Compose / MySQL DW
  python scripts/seed_demo_data.py --export-mysql backend/data/demo_finance_mysql.sql

  # 3. Also regenerate backend/data/metadata.json
  python scripts/seed_demo_data.py --write-metadata
"""
from __future__ import annotations

import argparse
import json
import random
import sqlite3
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SQLITE = ROOT / "backend" / "data" / "demo_finance.sqlite3"
DEFAULT_METADATA = ROOT / "backend" / "data" / "metadata.json"

# ============================================================================
# Table Definitions (SQLite & MySQL 8.0 dual-compatible)
# ============================================================================

TABLES_META: list[tuple[str, str, list[tuple[str, str, str]]]] = [
    (
        "dim_branch",
        "机构网点维度表，维护总行、分行与支行的层级归属关系",
        [
            ("id", "INTEGER PRIMARY KEY", "机构主键 ID"),
            ("parent_id", "INTEGER", "上级机构 ID"),
            ("branch_code", "VARCHAR(32) NOT NULL", "机构编码"),
            ("branch_name", "VARCHAR(128) NOT NULL", "机构名称"),
            ("branch_level", "VARCHAR(32) NOT NULL", "机构层级 (all/hq/branch/sub_branch)"),
        ],
    ),
    (
        "dim_channel",
        "业务渠道维度表，维护手机银行、网银、柜面及开放平台渠道",
        [
            ("id", "INTEGER PRIMARY KEY", "渠道主键 ID"),
            ("channel_code", "VARCHAR(32) NOT NULL", "渠道编码"),
            ("channel_name", "VARCHAR(64) NOT NULL", "渠道名称"),
        ],
    ),
    (
        "dim_risk_level",
        "风险等级维度表，维护客户与理财产品的 R1-R5 风险等级",
        [
            ("id", "INTEGER PRIMARY KEY", "风险等级 ID"),
            ("risk_level_code", "VARCHAR(16) NOT NULL", "风险编码"),
            ("risk_level_name", "VARCHAR(64) NOT NULL", "风险等级名称"),
        ],
    ),
    (
        "dim_employee",
        "员工维度表，维护客户经理与催收坐席工号及所属机构",
        [
            ("id", "INTEGER PRIMARY KEY", "员工 ID"),
            ("employee_no", "VARCHAR(32) NOT NULL", "员工工号"),
            ("employee_name", "VARCHAR(64) NOT NULL", "员工姓名（脱敏合成）"),
            ("branch_id", "INTEGER NOT NULL", "所属机构 ID"),
        ],
    ),
    (
        "customer",
        "客户主档表，维护个人与企业客户的基础开户、状态与风险等级信息",
        [
            ("id", "INTEGER PRIMARY KEY", "客户 ID"),
            ("customer_no", "VARCHAR(32) NOT NULL", "客户编号"),
            ("customer_name", "VARCHAR(64) NOT NULL", "客户姓名（合成）"),
            ("customer_type", "VARCHAR(32) NOT NULL", "客户类型 (personal/corporate)"),
            ("customer_status", "VARCHAR(32) NOT NULL", "客户状态 (normal/active/restricted/closed)"),
            ("branch_id", "INTEGER NOT NULL", "归属机构 ID"),
            ("register_channel_id", "INTEGER NOT NULL", "注册渠道 ID"),
            ("risk_level_id", "INTEGER NOT NULL", "风险等级 ID"),
            ("opened_at", "DATETIME NOT NULL", "开户时间"),
        ],
    ),
    (
        "customer_kyc",
        "客户 KYC 实名认证记录表，维护客户身份核验与审批状态",
        [
            ("id", "INTEGER PRIMARY KEY", "KYC 记录 ID"),
            ("customer_id", "INTEGER NOT NULL", "客户 ID"),
            ("kyc_status", "VARCHAR(32) NOT NULL", "审核状态 (approved/pending/rejected)"),
            ("verified_at", "DATETIME NOT NULL", "核验时间"),
        ],
    ),
    (
        "bank_account",
        "银行账户主表，维护客户储蓄/结算账户余额、可用金额及冻结金额",
        [
            ("id", "INTEGER PRIMARY KEY", "账户 ID"),
            ("account_no", "VARCHAR(32) NOT NULL", "脱敏账号"),
            ("customer_id", "INTEGER NOT NULL", "客户 ID"),
            ("branch_id", "INTEGER NOT NULL", "开户机构 ID"),
            ("open_channel_id", "INTEGER NOT NULL", "开户渠道 ID"),
            ("account_type", "VARCHAR(32) NOT NULL", "账户类型 (debit/settlement/wealth)"),
            ("account_status", "VARCHAR(32) NOT NULL", "账户状态 (normal/active/frozen/closed)"),
            ("currency_code", "VARCHAR(8) NOT NULL", "币种 (CNY)"),
            ("balance_amount", "DECIMAL(18,2) NOT NULL", "账户总余额"),
            ("available_amount", "DECIMAL(18,2) NOT NULL", "可用余额"),
            ("frozen_amount", "DECIMAL(18,2) NOT NULL", "冻结金额"),
            ("opened_at", "DATETIME NOT NULL", "开户时间"),
        ],
    ),
    (
        "account_transaction",
        "账户交易流水表，维护转账、消费、放款及还款交易明细与对手方信息",
        [
            ("id", "INTEGER PRIMARY KEY", "交易 ID"),
            ("transaction_no", "VARCHAR(40) NOT NULL", "交易流水号"),
            ("customer_id", "INTEGER NOT NULL", "客户 ID"),
            ("from_account_id", "INTEGER", "付款账户 ID"),
            ("to_account_id", "INTEGER", "收款账户 ID"),
            ("channel_id", "INTEGER NOT NULL", "交易渠道 ID"),
            ("counterparty_name", "VARCHAR(64) NOT NULL", "对手方名称（合成）"),
            ("counterparty_account_no", "VARCHAR(32) NOT NULL", "对手方账号（合成）"),
            ("transaction_type", "VARCHAR(32) NOT NULL", "交易类型 (transfer/payment/disburse/repay)"),
            ("transaction_amount", "DECIMAL(18,2) NOT NULL", "交易金额"),
            ("currency_code", "VARCHAR(8) NOT NULL", "币种"),
            ("transaction_status", "VARCHAR(32) NOT NULL", "交易状态 (success/failed/reversed)"),
            ("transaction_at", "DATETIME NOT NULL", "交易时间"),
        ],
    ),
    (
        "wealth_product",
        "理财产品主数据表，维护固收、净值型、结构性理财产品及风险等级",
        [
            ("id", "INTEGER PRIMARY KEY", "产品 ID"),
            ("product_code", "VARCHAR(32) NOT NULL", "产品编码"),
            ("product_name", "VARCHAR(128) NOT NULL", "产品名称"),
            ("product_type", "VARCHAR(32) NOT NULL", "产品类型 (fixed_income/nav/structured)"),
            ("risk_level_id", "INTEGER NOT NULL", "产品风险等级 ID"),
            ("product_status", "VARCHAR(32) NOT NULL", "产品状态 (on_sale/closed)"),
            ("created_at", "DATETIME NOT NULL", "上架时间"),
        ],
    ),
    (
        "wealth_order",
        "理财申购与赎回订单表，记录已确认的理财交易金额",
        [
            ("id", "INTEGER PRIMARY KEY", "订单 ID"),
            ("customer_id", "INTEGER NOT NULL", "客户 ID"),
            ("account_id", "INTEGER NOT NULL", "扣款账户 ID"),
            ("channel_id", "INTEGER NOT NULL", "下单渠道 ID"),
            ("product_id", "INTEGER NOT NULL", "理财产品 ID"),
            ("order_type", "VARCHAR(32) NOT NULL", "订单类型 (purchase/redeem)"),
            ("order_status", "VARCHAR(32) NOT NULL", "订单状态 (confirmed/pending/cancelled)"),
            ("confirmed_amount", "DECIMAL(18,2) NOT NULL", "确认金额"),
            ("currency_code", "VARCHAR(8) NOT NULL", "币种"),
            ("confirmed_at", "DATETIME NOT NULL", "确认时间"),
        ],
    ),
    (
        "wealth_position",
        "客户理财持仓快照表，记录当前有效持仓市值（AUM）",
        [
            ("id", "INTEGER PRIMARY KEY", "持仓 ID"),
            ("customer_id", "INTEGER NOT NULL", "客户 ID"),
            ("account_id", "INTEGER NOT NULL", "账户 ID"),
            ("product_id", "INTEGER NOT NULL", "理财产品 ID"),
            ("position_status", "VARCHAR(32) NOT NULL", "持仓状态 (active/redeemed)"),
            ("market_value_amount", "DECIMAL(18,2) NOT NULL", "持仓市值"),
            ("currency_code", "VARCHAR(8) NOT NULL", "币种"),
            ("created_at", "DATETIME NOT NULL", "建仓时间"),
        ],
    ),
    (
        "loan_product",
        "信贷产品主表，维护消费贷、经营贷、按揭贷等产品分类",
        [
            ("id", "INTEGER PRIMARY KEY", "贷款产品 ID"),
            ("product_name", "VARCHAR(128) NOT NULL", "贷款产品名称"),
            ("loan_type", "VARCHAR(32) NOT NULL", "贷款类型 (consumer/sme/mortgage)"),
        ],
    ),
    (
        "loan_application",
        "贷款申请表，记录客户申贷提交、审批通过与拒绝状态",
        [
            ("id", "INTEGER PRIMARY KEY", "申请 ID"),
            ("customer_id", "INTEGER NOT NULL", "客户 ID"),
            ("channel_id", "INTEGER NOT NULL", "进件渠道 ID"),
            ("product_id", "INTEGER NOT NULL", "贷款产品 ID"),
            ("application_status", "VARCHAR(32) NOT NULL", "审批状态 (approved/rejected/pending)"),
            ("submitted_at", "DATETIME NOT NULL", "提交时间"),
        ],
    ),
    (
        "loan_contract",
        "贷款合同主表，维护在贷未偿本金、执行年利率与合同生命周期状态",
        [
            ("id", "INTEGER PRIMARY KEY", "合同 ID"),
            ("contract_no", "VARCHAR(40) NOT NULL", "合同编号"),
            ("customer_id", "INTEGER NOT NULL", "客户 ID"),
            ("repayment_account_id", "INTEGER NOT NULL", "还款账户 ID"),
            ("product_id", "INTEGER NOT NULL", "贷款产品 ID"),
            ("principal_amount", "DECIMAL(18,2) NOT NULL", "合同放款本金"),
            ("outstanding_principal_amount", "DECIMAL(18,2) NOT NULL", "当前未偿本金"),
            ("annual_interest_rate", "DECIMAL(8,5) NOT NULL", "合同年利率（小数，如 0.0685）"),
            ("currency_code", "VARCHAR(8) NOT NULL", "币种"),
            ("contract_status", "VARCHAR(32) NOT NULL", "合同状态 (disbursed/repaying/overdue/settled)"),
            ("disbursed_at", "DATETIME NOT NULL", "放款时间"),
        ],
    ),
    (
        "loan_disbursement",
        "贷款放款明细表，关联贷款合同与放款资金交易流水",
        [
            ("id", "INTEGER PRIMARY KEY", "放款 ID"),
            ("contract_id", "INTEGER NOT NULL", "贷款合同 ID"),
            ("customer_id", "INTEGER NOT NULL", "客户 ID"),
            ("account_id", "INTEGER NOT NULL", "收款账户 ID"),
            ("transaction_id", "INTEGER NOT NULL", "交易流水 ID"),
            ("disbursement_amount", "DECIMAL(18,2) NOT NULL", "放款金额"),
            ("currency_code", "VARCHAR(8) NOT NULL", "币种"),
            ("disbursement_status", "VARCHAR(32) NOT NULL", "放款状态 (success/failed)"),
            ("disbursed_at", "DATETIME NOT NULL", "放款时间"),
        ],
    ),
    (
        "repayment_record",
        "贷款还款记录表，记录正常还款、提前还款与冲正交易",
        [
            ("id", "INTEGER PRIMARY KEY", "还款 ID"),
            ("customer_id", "INTEGER NOT NULL", "客户 ID"),
            ("account_id", "INTEGER NOT NULL", "还款账户 ID"),
            ("transaction_id", "INTEGER NOT NULL", "交易流水 ID"),
            ("repayment_type", "VARCHAR(32) NOT NULL", "还款类型 (normal/early/reversal)"),
            ("repayment_status", "VARCHAR(32) NOT NULL", "还款状态 (success/reversed/failed)"),
            ("repayment_amount", "DECIMAL(18,2) NOT NULL", "还款金额"),
            ("currency_code", "VARCHAR(8) NOT NULL", "币种"),
            ("repaid_at", "DATETIME NOT NULL", "入账时间"),
        ],
    ),
    (
        "repayment_allocation",
        "还款冲销分摊表，记录每笔还款冲抵各期账单的本金明细",
        [
            ("id", "INTEGER PRIMARY KEY", "分摊 ID"),
            ("repayment_id", "INTEGER NOT NULL", "还款记录 ID"),
            ("bill_id", "INTEGER NOT NULL", "账单 ID"),
            ("currency_code", "VARCHAR(8) NOT NULL", "币种"),
            ("principal_amount", "DECIMAL(18,2) NOT NULL", "冲抵本金"),
        ],
    ),
    (
        "overdue_record",
        "贷款逾期台账表，维护 M1-M4+ 逾期阶段、逾期本金与罚息明细",
        [
            ("id", "INTEGER PRIMARY KEY", "逾期记录 ID"),
            ("bill_id", "INTEGER NOT NULL", "关联账单 ID"),
            ("contract_id", "INTEGER NOT NULL", "贷款合同 ID"),
            ("customer_id", "INTEGER NOT NULL", "客户 ID"),
            ("currency_code", "VARCHAR(8) NOT NULL", "币种"),
            ("overdue_level", "VARCHAR(16) NOT NULL", "逾期阶段 (m1/m2/m3/m4_plus)"),
            ("overdue_days", "INTEGER NOT NULL", "逾期天数"),
            ("overdue_status", "VARCHAR(32) NOT NULL", "逾期状态 (active/partially_settled/settled)"),
            ("overdue_principal_amount", "DECIMAL(18,2) NOT NULL", "逾期本金"),
            ("penalty_amount", "DECIMAL(18,2) NOT NULL", "逾期罚息"),
            ("outstanding_amount", "DECIMAL(18,2) NOT NULL", "未结清总金额"),
            ("paid_amount", "DECIMAL(18,2) NOT NULL", "已还金额"),
            ("reduced_amount", "DECIMAL(18,2) NOT NULL", "减免金额"),
            ("written_off_amount", "DECIMAL(18,2) NOT NULL", "核销金额"),
            ("restructured_amount", "DECIMAL(18,2) NOT NULL", "重组金额"),
            ("overdue_start_date", "DATE NOT NULL", "逾期起始日期"),
        ],
    ),
    (
        "risk_rule",
        "风控规则库表，维护反欺诈、授信准入与交易异常规则名称",
        [
            ("id", "INTEGER PRIMARY KEY", "规则 ID"),
            ("rule_code", "VARCHAR(32) NOT NULL", "规则编码"),
            ("rule_name", "VARCHAR(128) NOT NULL", "规则名称"),
        ],
    ),
    (
        "risk_event",
        "实时风控预警事件表，记录风险评分、决策动作与命中原因",
        [
            ("id", "INTEGER PRIMARY KEY", "事件 ID"),
            ("event_no", "VARCHAR(40) NOT NULL", "事件编号"),
            ("customer_id", "INTEGER NOT NULL", "客户 ID"),
            ("risk_level_id", "INTEGER NOT NULL", "风险等级 ID"),
            ("event_type", "VARCHAR(64) NOT NULL", "事件类型"),
            ("event_status", "VARCHAR(32) NOT NULL", "事件状态 (open/reviewed/closed)"),
            ("risk_score", "INTEGER NOT NULL", "风险评分 (0-100)"),
            ("decision_action", "VARCHAR(32) NOT NULL", "决策动作 (reject/review/pass)"),
            ("decision_reason", "VARCHAR(255) NOT NULL", "触发原因说明"),
            ("created_at", "DATETIME NOT NULL", "发生时间"),
        ],
    ),
    (
        "risk_hit_record",
        "风控规则命中明细表，关联风险事件与具体风控规则",
        [
            ("id", "INTEGER PRIMARY KEY", "命中 ID"),
            ("event_id", "INTEGER NOT NULL", "风险事件 ID"),
            ("rule_id", "INTEGER NOT NULL", "风控规则 ID"),
            ("created_at", "DATETIME NOT NULL", "命中时间"),
        ],
    ),
    (
        "manual_review_task",
        "风控人工复核任务表，记录待审与已处理的高风险复核工单",
        [
            ("id", "INTEGER PRIMARY KEY", "任务 ID"),
            ("customer_id", "INTEGER NOT NULL", "客户 ID"),
            ("task_status", "VARCHAR(32) NOT NULL", "复核状态 (pending/completed)"),
            ("created_at", "DATETIME NOT NULL", "创建时间"),
        ],
    ),
    (
        "collection_case",
        "贷后催收案件表，维护分案阶段与责任催收员",
        [
            ("id", "INTEGER PRIMARY KEY", "案件 ID"),
            ("customer_id", "INTEGER NOT NULL", "客户 ID"),
            ("collector_id", "INTEGER NOT NULL", "催收员 ID"),
            ("collection_stage", "VARCHAR(16) NOT NULL", "催收阶段 (M1/M2/M3/M4+)"),
            ("assigned_at", "DATETIME NOT NULL", "分案时间"),
        ],
    ),
    (
        "collection_performance_daily",
        "催收日绩效统计表，维护分案金额与实际回收金额",
        [
            ("id", "INTEGER PRIMARY KEY", "记录 ID"),
            ("branch_id", "INTEGER NOT NULL", "机构 ID"),
            ("collector_id", "INTEGER NOT NULL", "催收员 ID"),
            ("collection_stage", "VARCHAR(16) NOT NULL", "催收阶段"),
            ("currency_code", "VARCHAR(8) NOT NULL", "币种"),
            ("assigned_amount", "DECIMAL(18,2) NOT NULL", "分案金额"),
            ("recovered_amount", "DECIMAL(18,2) NOT NULL", "回收金额"),
            ("stat_date", "DATE NOT NULL", "统计日期"),
        ],
    ),
    (
        "credit_limit",
        "客户授信额度表，维护有效授信总额度及关联贷款产品",
        [
            ("id", "INTEGER PRIMARY KEY", "额度 ID"),
            ("customer_id", "INTEGER NOT NULL", "客户 ID"),
            ("product_id", "INTEGER NOT NULL", "贷款产品 ID"),
            ("total_limit_amount", "DECIMAL(18,2) NOT NULL", "授信总额度"),
            ("currency_code", "VARCHAR(8) NOT NULL", "币种"),
            ("limit_status", "VARCHAR(32) NOT NULL", "额度状态 (active/expired)"),
            ("created_at", "DATETIME NOT NULL", "授信时间"),
        ],
    ),
    (
        "fee_reduction",
        "贷后费用减免审批表，记录审批通过的息费减免金额",
        [
            ("id", "INTEGER PRIMARY KEY", "减免 ID"),
            ("customer_id", "INTEGER NOT NULL", "客户 ID"),
            ("approved_amount", "DECIMAL(18,2) NOT NULL", "批准减免金额"),
            ("currency_code", "VARCHAR(8) NOT NULL", "币种"),
            ("reduction_status", "VARCHAR(32) NOT NULL", "审批状态 (approved/rejected)"),
            ("approved_at", "DATETIME NOT NULL", "批准时间"),
        ],
    ),
    (
        "blacklist_record",
        "风险黑名单台账表，维护黑名单状态与风险等级",
        [
            ("id", "INTEGER PRIMARY KEY", "记录 ID"),
            ("risk_level_id", "INTEGER NOT NULL", "风险等级 ID"),
            ("blacklist_status", "VARCHAR(32) NOT NULL", "状态 (active/removed)"),
            ("created_at", "DATETIME NOT NULL", "入库时间"),
        ],
    ),
    (
        "aml_case",
        "反洗钱可疑交易案件表，记录可疑监测案件生命周期",
        [
            ("id", "INTEGER PRIMARY KEY", "案件 ID"),
            ("customer_id", "INTEGER NOT NULL", "客户 ID"),
            ("case_status", "VARCHAR(32) NOT NULL", "案件状态 (open/reported/closed)"),
            ("opened_at", "DATETIME NOT NULL", "立案时间"),
        ],
    ),
    (
        "business_stat_daily",
        "全行日级快照统计表，支撑时点类核心金融指标的历史趋势查询",
        [
            ("id", "INTEGER PRIMARY KEY", "统计 ID"),
            ("stat_date", "DATE NOT NULL", "统计日期"),
            ("branch_id", "INTEGER NOT NULL", "机构 ID（ALL 行对应全行汇总）"),
            ("channel_id", "INTEGER NOT NULL", "渠道 ID（ALL 行对应全渠道汇总）"),
            ("metric_code", "VARCHAR(64) NOT NULL", "指标编码"),
            ("currency_code", "VARCHAR(8)", "币种（无币种指标为 NULL）"),
            ("metric_value", "DECIMAL(18,2) NOT NULL", "指标快照值"),
        ],
    ),
]


def _sql_literal(v: Any) -> str:
    if v is None:
        return "NULL"
    if isinstance(v, (int, float)):
        return str(v)
    s = str(v).replace("\\", "\\\\").replace("'", "''")
    return f"'{s}'"


def generate_dataset(today: date) -> dict[str, list[tuple[Any, ...]]]:
    rng = random.Random(20261202)
    rows: dict[str, list[tuple[Any, ...]]] = {t[0]: [] for t in TABLES_META}

    # 1. dim_branch (id=1 is ALL, id=2 is HQ, id=3..6 branches, id=7..14 sub-branches)
    rows["dim_branch"] = [
        (1, None, "ALL", "全行汇总", "all"),
        (2, None, "HQ001", "总行营业部", "hq"),
        (3, 2, "BR_SH", "上海分行", "branch"),
        (4, 2, "BR_BJ", "北京分行", "branch"),
        (5, 2, "BR_SZ", "深圳分行", "branch"),
        (6, 2, "BR_HZ", "杭州分行", "branch"),
        (7, 3, "SB_SH_01", "上海陆家嘴支行", "sub_branch"),
        (8, 3, "SB_SH_02", "上海静安支行", "sub_branch"),
        (9, 4, "SB_BJ_01", "北京金融街支行", "sub_branch"),
        (10, 4, "SB_BJ_02", "北京中关村支行", "sub_branch"),
        (11, 5, "SB_SZ_01", "深圳前海支行", "sub_branch"),
        (12, 5, "SB_SZ_02", "深圳科技园支行", "sub_branch"),
        (13, 6, "SB_HZ_01", "杭州西湖支行", "sub_branch"),
        (14, 6, "SB_HZ_02", "杭州滨江支行", "sub_branch"),
    ]
    sub_branch_ids = [7, 8, 9, 10, 11, 12, 13, 14]

    # 2. dim_channel (id=1 is ALL)
    rows["dim_channel"] = [
        (1, "ALL", "全渠道"),
        (2, "APP", "手机银行"),
        (3, "WEB", "网上银行"),
        (4, "COUNTER", "智慧柜面"),
        (5, "WECHAT", "微信银行"),
        (6, "OPEN_API", "开放平台API"),
    ]
    real_channel_ids = [2, 3, 4, 5, 6]

    # 3. dim_risk_level
    rows["dim_risk_level"] = [
        (1, "R1", "R1-谨慎型"),
        (2, "R2", "R2-稳健型"),
        (3, "R3", "R3-平衡型"),
        (4, "R4", "R4-进取型"),
        (5, "R5", "R5-激进型"),
    ]

    # 4. dim_employee
    for i in range(1, 13):
        rows["dim_employee"].append(
            (i, f"EMP{1000 + i}", f"催收坐席{i:02d}", rng.choice(sub_branch_ids))
        )

    # Helper to build datetime strings spread across current month and last 120 days
    def rand_dt(days_back_max: int, days_back_min: int = 0) -> str:
        delta = rng.randint(days_back_min, max(days_back_min, days_back_max))
        d = today - timedelta(days=delta)
        return f"{d.isoformat()} {rng.randint(8, 20):02d}:{rng.randint(0, 59):02d}:{rng.randint(0, 59):02d}"

    def this_month_dt() -> str:
        day_num = rng.randint(1, max(1, today.day))
        d = today.replace(day=day_num)
        return f"{d.isoformat()} {rng.randint(9, 19):02d}:{rng.randint(0, 59):02d}:{rng.randint(0, 59):02d}"

    # 5. customer (200 synthetic records) + customer_kyc
    surnames = ["陈", "林", "张", "李", "王", "赵", "周", "吴", "郑", "孙", "黄", "徐"]
    cust_branch: dict[int, int] = {}
    kyc_id = 1
    for cid in range(1, 201):
        b_id = rng.choice(sub_branch_ids)
        cust_branch[cid] = b_id
        ctype = "corporate" if cid % 5 == 0 else "personal"
        cname = f"{rng.choice(surnames)}氏测试科技{cid:03d}号" if ctype == "corporate" else f"{rng.choice(surnames)}测试{cid:03d}"
        cstatus = "restricted" if cid % 25 == 0 else ("closed" if cid % 40 == 0 else "active")
        opened = this_month_dt() if cid > 175 else rand_dt(180, max(1, today.day))
        rows["customer"].append(
            (cid, f"CUST{100000 + cid}", cname, ctype, cstatus, b_id, rng.choice(real_channel_ids), rng.randint(1, 5), opened)
        )
        if cid <= 182:
            rows["customer_kyc"].append((kyc_id, cid, "approved" if cid <= 170 else "pending", opened))
            kyc_id += 1

    # 6. bank_account (240 accounts)
    cust_primary_acc: dict[int, int] = {}
    for aid in range(1, 241):
        cid = aid if aid <= 200 else rng.randint(1, 200)
        cust_primary_acc.setdefault(cid, aid)
        b_id = cust_branch[cid]
        atype = rng.choice(["debit", "settlement", "wealth"])
        astatus = "frozen" if aid % 30 == 0 else "active"
        bal = round(rng.uniform(8000, 480000), 2)
        frozen = round(bal * rng.uniform(0.05, 0.25), 2) if astatus == "frozen" else round(rng.uniform(0, 500), 2)
        avail = round(max(0.0, bal - frozen), 2)
        opened = this_month_dt() if aid > 220 else rand_dt(180, max(1, today.day))
        rows["bank_account"].append(
            (aid, f"6222021001{aid:09d}", cid, b_id, rng.choice(real_channel_ids), atype, astatus, "CNY", bal, avail, frozen, opened)
        )

    # 7. account_transaction (500 transactions)
    tx_id = 1
    for _ in range(360):
        cid = rng.randint(1, 200)
        aid = cust_primary_acc[cid]
        ttype = rng.choice(["transfer", "payment", "transfer", "payment"])
        tstatus = "failed" if tx_id % 19 == 0 else "success"
        amt = round(rng.uniform(500, 95000), 2)
        t_at = this_month_dt() if tx_id % 3 != 0 else rand_dt(90, max(1, today.day))
        rows["account_transaction"].append(
            (
                tx_id,
                f"TX{today.strftime('%Y%m')}{tx_id:06d}",
                cid,
                aid,
                None,
                rng.choice(real_channel_ids),
                f"对手方企业{rng.randint(100, 999)}",
                f"62148300{rng.randint(10000000, 99999999)}",
                ttype,
                amt,
                "CNY",
                tstatus,
                t_at,
            )
        )
        tx_id += 1

    # 8. wealth_product, wealth_order, wealth_position
    rows["wealth_product"] = [
        (1, "WP001", "越界稳盈日日鑫", "fixed_income", 1, "on_sale", rand_dt(300, 120)),
        (2, "WP002", "铂金季享净值1号", "nav", 2, "on_sale", rand_dt(260, 100)),
        (3, "WP003", "臻选平衡混合A", "nav", 3, "on_sale", rand_dt(220, 80)),
        (4, "WP004", "量化结构增强Pro", "structured", 4, "on_sale", rand_dt(180, 60)),
        (5, "WP005", "安享固收封闭6M", "fixed_income", 2, "closed", rand_dt(240, 120)),
    ]
    for oid in range(1, 141):
        cid = rng.randint(1, 200)
        otype = "redeem" if oid % 4 == 0 else "purchase"
        amt = round(rng.uniform(10000, 350000), 2)
        dt = this_month_dt() if oid % 2 == 0 else rand_dt(90, max(1, today.day))
        rows["wealth_order"].append(
            (oid, cid, cust_primary_acc[cid], rng.choice(real_channel_ids), rng.randint(1, 4), otype, "confirmed", amt, "CNY", dt)
        )
    for pid in range(1, 111):
        cid = rng.randint(1, 200)
        pstatus = "redeemed" if pid % 15 == 0 else "active"
        mv = round(rng.uniform(20000, 520000), 2)
        rows["wealth_position"].append(
            (pid, cid, cust_primary_acc[cid], rng.randint(1, 4), pstatus, mv, "CNY", rand_dt(150, 1))
        )

    # 9. loan_product, loan_application, loan_contract, loan_disbursement, repayment, overdue
    rows["loan_product"] = [
        (1, "消费快贷", "consumer"),
        (2, "小微经营e贷", "sme"),
        (3, "个人住房按揭贷", "mortgage"),
    ]
    for app_id in range(1, 121):
        cid = rng.randint(1, 200)
        st = "approved" if app_id % 5 != 0 else ("rejected" if app_id % 10 == 0 else "pending")
        rows["loan_application"].append(
            (app_id, cid, rng.choice(real_channel_ids), rng.randint(1, 3), st, this_month_dt() if app_id % 2 == 0 else rand_dt(90, max(1, today.day)))
        )

    disb_id = 1
    rep_id = 1
    alloc_id = 1
    ov_id = 1
    for lcid in range(1, 91):
        cid = rng.randint(1, 200)
        acc_id = cust_primary_acc[cid]
        prod_id = rng.randint(1, 3)
        principal = round(rng.uniform(50000, 800000), 2)
        is_settled = lcid % 12 == 0
        is_overdue = (not is_settled) and (lcid % 7 == 0)
        status = "settled" if is_settled else ("overdue" if is_overdue else ("disbursed" if lcid % 3 == 0 else "repaying"))
        outstanding = 0.0 if is_settled else round(principal * rng.uniform(0.55, 0.96), 2)
        rate = round(rng.uniform(0.0385, 0.1180), 5)
        disb_dt = this_month_dt() if lcid > 72 else rand_dt(160, max(1, today.day))

        rows["loan_contract"].append(
            (lcid, f"LC{today.year}{lcid:05d}", cid, acc_id, prod_id, principal, outstanding, rate, "CNY", status, disb_dt)
        )

        # Disbursement transaction + record
        disb_tx = tx_id
        rows["account_transaction"].append(
            (disb_tx, f"TXD{today.strftime('%Y%m')}{disb_tx:06d}", cid, None, acc_id, rng.choice(real_channel_ids), "核心信贷专户", "6222000000000001", "disburse", principal, "CNY", "success", disb_dt)
        )
        tx_id += 1
        rows["loan_disbursement"].append((disb_id, lcid, cid, acc_id, disb_tx, principal, "CNY", "success", disb_dt))
        disb_id += 1

        # Repayment transaction + record
        rep_amt = round(principal * rng.uniform(0.04, 0.12), 2)
        rep_dt = this_month_dt() if lcid % 2 == 0 else rand_dt(60, max(1, today.day))
        rep_type = "early" if lcid % 11 == 0 else "normal"
        rep_tx = tx_id
        rows["account_transaction"].append(
            (rep_tx, f"TXR{today.strftime('%Y%m')}{rep_tx:06d}", cid, acc_id, None, rng.choice(real_channel_ids), "核心还款专户", "6222000000000002", "repay", rep_amt, "CNY", "success", rep_dt)
        )
        tx_id += 1
        rows["repayment_record"].append((rep_id, cid, acc_id, rep_tx, rep_type, "success", rep_amt, "CNY", rep_dt))

        # Overdue record for overdue contracts (clean unresolved=0 so LOAN_OVERDUE_PRINCIPAL_RATE evaluates accurately)
        if is_overdue:
            bill_id = 5000 + ov_id
            ov_days = rng.choice([18, 42, 76, 128])
            ov_lvl = "m1" if ov_days <= 30 else ("m2" if ov_days <= 60 else ("m3" if ov_days <= 90 else "m4_plus"))
            ov_prin = round(outstanding * rng.uniform(0.35, 0.72), 2)
            penalty = round(ov_prin * 0.018, 2)
            paid_prin = round(ov_prin * 0.10, 2)
            rows["repayment_allocation"].append((alloc_id, rep_id, bill_id, "CNY", paid_prin))
            alloc_id += 1
            start_d = (today - timedelta(days=ov_days)).isoformat()
            rows["overdue_record"].append(
                (
                    ov_id,
                    bill_id,
                    lcid,
                    cid,
                    "CNY",
                    ov_lvl,
                    ov_days,
                    "partially_settled" if ov_id % 3 == 0 else "active",
                    ov_prin,
                    penalty,
                    round(ov_prin - paid_prin + penalty, 2),
                    paid_prin,
                    0.0,
                    0.0,
                    0.0,
                    start_d,
                )
            )
            ov_id += 1
        rep_id += 1

    # 10. Risk, Collection, Credit Limit, Fee Reduction, Blacklist, AML
    rows["risk_rule"] = [
        (1, "RR_01", "高频异地大额转账规则"),
        (2, "RR_02", "多头借贷异常申贷规则"),
        (3, "RR_03", "凌晨大额快进快出规则"),
        (4, "RR_04", "黑名单关联设备命中规则"),
    ]
    hit_id = 1
    for eid in range(1, 46):
        cid = rng.randint(1, 200)
        score = rng.randint(45, 98)
        action = "reject" if score >= 85 else ("review" if score >= 65 else "pass")
        created = this_month_dt() if eid % 2 == 0 else rand_dt(60, max(1, today.day))
        rows["risk_event"].append(
            (eid, f"RE{today.strftime('%Y%m')}{eid:05d}", cid, rng.randint(3, 5), rng.choice(["交易反欺诈", "授信准入风控", "账户异常登录"]), "open" if eid % 3 == 0 else "reviewed", score, action, f"命中规则阈值，风险评分 {score}", created)
        )
        rows["risk_hit_record"].append((hit_id, eid, rng.randint(1, 4), created))
        hit_id += 1

    for mid in range(1, 26):
        rows["manual_review_task"].append((mid, rng.randint(1, 200), "pending" if mid % 3 == 0 else "completed", this_month_dt()))

    for kid in range(1, 31):
        rows["collection_case"].append((kid, rng.randint(1, 200), rng.randint(1, 12), rng.choice(["M1", "M2", "M3", "M4+"]), this_month_dt()))

    cp_id = 1
    for day_offset in range(0, 30):
        sd = (today - timedelta(days=day_offset)).isoformat()
        for emp_id in range(1, 5):
            assigned = round(rng.uniform(80000, 260000), 2)
            recovered = round(assigned * rng.uniform(0.32, 0.68), 2)
            rows["collection_performance_daily"].append(
                (cp_id, sub_branch_ids[emp_id % len(sub_branch_ids)], emp_id, rng.choice(["M1", "M2", "M3"]), "CNY", assigned, recovered, sd)
            )
            cp_id += 1

    for clid in range(1, 61):
        rows["credit_limit"].append(
            (clid, rng.randint(1, 200), rng.randint(1, 3), round(rng.uniform(50000, 500000), 2), "CNY", "active", rand_dt(150, 1))
        )

    for frid in range(1, 19):
        rows["fee_reduction"].append(
            (frid, rng.randint(1, 200), round(rng.uniform(300, 4800), 2), "CNY", "approved", this_month_dt())
        )

    for blid in range(1, 15):
        rows["blacklist_record"].append((blid, rng.randint(4, 5), "active", rand_dt(120, 1)))

    for amlid in range(1, 13):
        rows["aml_case"].append((amlid, rng.randint(1, 200), rng.choice(["open", "reported", "closed"]), this_month_dt()))

    # 11. business_stat_daily (90 days for snapshot trend metrics)
    stat_id = 1
    series_defs = [
        ("CUSTOMER_ACTIVE_COUNT", None, 185.0, 1.2),
        ("ACCOUNT_ACTIVE_COUNT", None, 226.0, 1.5),
        ("WEALTH_AUM", "CNY", 28500000.0, 450000.0),
        ("WEALTH_POSITION_COUNT", None, 102.0, 1.0),
        ("LOAN_OUTSTANDING_AMOUNT", "CNY", 26800000.0, 380000.0),
        ("LOAN_CONTRACT_ACTIVE_COUNT", None, 82.0, 0.8),
        ("OVERDUE_AMOUNT", "CNY", 2180000.0, 65000.0),
        ("OVERDUE_CONTRACT_COUNT", None, 12.0, 0.3),
    ]
    for offset in range(89, -1, -1):
        sd = (today - timedelta(days=offset)).isoformat()
        progress = (90 - offset) / 90.0
        for code, curr, base, jitter in series_defs:
            val = round(base * (0.94 + 0.08 * progress) + rng.uniform(-jitter, jitter), 2)
            rows["business_stat_daily"].append((stat_id, sd, 1, 1, code, curr, max(1.0, val)))
            stat_id += 1

    return rows


def write_sqlite(db_path: Path, dataset: dict[str, list[tuple[Any, ...]]]) -> None:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    if db_path.exists():
        db_path.unlink()
    conn = sqlite3.connect(str(db_path))
    try:
        with conn:
            for tname, _desc, cols in TABLES_META:
                col_defs = ", ".join(f"{c} {ctype}" for c, ctype, _ccomment in cols)
                conn.execute(f"CREATE TABLE {tname} ({col_defs})")
                trows = dataset[tname]
                if trows:
                    ph = ", ".join("?" for _ in cols)
                    conn.executemany(f"INSERT INTO {tname} VALUES ({ph})", trows)
    finally:
        conn.close()


def write_mysql_sql(sql_path: Path, dataset: dict[str, list[tuple[Any, ...]]]) -> None:
    sql_path.parent.mkdir(parents=True, exist_ok=True)
    lines = [
        "-- ============================================================================",
        "-- Hanyue Insight (越界问数) Synthetic Financial Demo Database (MySQL 8.0)",
        "-- 100% synthetic privacy-safe data for local learning & ChatBI evaluation.",
        "-- Usage: mysql -u finance_ro -p finance_dw < demo_finance_mysql.sql",
        "-- ============================================================================",
        "SET NAMES utf8mb4;",
        "SET FOREIGN_KEY_CHECKS = 0;",
        "",
    ]
    for tname, tdesc, cols in TABLES_META:
        lines.append(f"DROP TABLE IF EXISTS `{tname}`;")
        col_lines = []
        for cname, ctype, ccomment in cols:
            mysql_type = ctype.replace("INTEGER PRIMARY KEY", "INT NOT NULL PRIMARY KEY").replace("INTEGER", "INT")
            safe_comment = ccomment.replace("'", "''")
            col_lines.append(f"  `{cname}` {mysql_type} COMMENT '{safe_comment}'")
        safe_tdesc = tdesc.replace("'", "''")
        lines.append(f"CREATE TABLE `{tname}` (\n" + ",\n".join(col_lines) + f"\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='{safe_tdesc}';")
        trows = dataset[tname]
        if trows:
            chunk = 100
            for i in range(0, len(trows), chunk):
                batch = trows[i : i + chunk]
                vals = ",\n".join("  (" + ", ".join(_sql_literal(x) for x in r) + ")" for r in batch)
                lines.append(f"INSERT INTO `{tname}` VALUES\n{vals};")
        lines.append("")
    lines.append("SET FOREIGN_KEY_CHECKS = 1;")
    sql_path.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")


def write_metadata_json(meta_path: Path) -> None:
    meta_path.parent.mkdir(parents=True, exist_ok=True)
    tables = []
    for tname, tdesc, cols in TABLES_META:
        tables.append(
            {
                "name": tname,
                "description": tdesc,
                "columns": [{"name": c, "type": ct, "description": cd} for c, ct, cd in cols],
            }
        )
    meta_path.write_text(
        json.dumps({"version": "2.0.0", "synthetic": True, "tables": tables}, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
        newline="\n",
    )


def main() -> int:
    parser = argparse.ArgumentParser(description="Generate synthetic banking demo data for Hanyue Insight.")
    parser.add_argument("--sqlite-out", type=Path, default=DEFAULT_SQLITE, help="Output SQLite database path")
    parser.add_argument("--export-mysql", type=Path, default=None, help="Optional MySQL 8.0 SQL script output path")
    parser.add_argument("--write-metadata", action="store_true", help="Also write backend/data/metadata.json")
    args = parser.parse_args()

    today = date.today()
    dataset = generate_dataset(today)
    write_sqlite(args.sqlite_out, dataset)
    total_rows = sum(len(v) for v in dataset.values())
    print(f"[OK] SQLite demo DB written: {args.sqlite_out} ({len(TABLES_META)} tables, {total_rows} synthetic rows)")

    if args.export_mysql:
        write_mysql_sql(args.export_mysql, dataset)
        print(f"[OK] MySQL SQL script written: {args.export_mysql} ({args.export_mysql.stat().st_size // 1024} KB)")

    if args.write_metadata:
        write_metadata_json(DEFAULT_METADATA)
        print(f"[OK] Metadata dictionary written: {DEFAULT_METADATA} ({len(TABLES_META)} tables)")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
