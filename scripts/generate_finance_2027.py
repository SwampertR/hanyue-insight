"""Generate 4-year (2024-01-01 ~ 2027-12-31) full-coverage financial dataset in isolated MySQL DB `finance_qa_2027`.

Safety guarantees:
- NEVER writes to or alters existing `finance_qa`.
- Copies all 92 table structures and seed/dimension tables from `finance_qa` into `finance_qa_2027`.
- Regenerates core fact tables across 2024-01-01 ~ 2027-12-31 with 6 embedded financial anomaly scenarios
  (plus 2027 Q1-Q4 quarterly preview scenarios) and compact `business_stat_daily` snapshots (< 80 MB total).

Usage (on server, reading MySQL admin creds from environment):
  python generate_finance_2027.py
"""
from __future__ import annotations

import os
import random
import time
from collections import defaultdict
from datetime import date, datetime, timedelta
from typing import Any

import pymysql

SOURCE_DB = os.getenv("SOURCE_DB_NAME", "finance_qa")
TARGET_DB = os.getenv("TARGET_DB_NAME", "finance_qa_2027")
DB_HOST = os.getenv("GEN_DB_HOST", os.getenv("DB_HOST", "172.17.0.1"))
DB_PORT = int(os.getenv("GEN_DB_PORT", os.getenv("DB_PORT", "3306")))
DB_USER = os.getenv("GEN_DB_USER", "root")
DB_PASSWORD = os.getenv("GEN_DB_PASSWORD", "")

START_DATE = date(2024, 1, 1)
END_DATE = date(2027, 12, 31)

# Fact tables we regenerate cleanly across 2024-2027; all other 72 tables are copied verbatim from finance_qa.
REGEN_TABLES = [
    "customer",
    "customer_kyc",
    "bank_account",
    "account_transaction",
    "wealth_position",
    "wealth_order",
    "credit_limit",
    "loan_application",
    "loan_contract",
    "loan_disbursement",
    "repayment_schedule",
    "repayment_bill",
    "repayment_record",
    "repayment_allocation",
    "overdue_record",
    "risk_event",
    "risk_hit_record",
    "manual_review_task",
    "collection_case",
    "collection_performance_daily",
    "fee_reduction",
    "blacklist_record",
    "aml_case",
    "business_stat_daily",
]

# Top 8 branches in dim_branch -> sub-branch IDs (verified from finance_qa)
TOP_BRANCHES = [
    (2, "上海分行"),
    (8, "北京分行"),
    (14, "深圳分行"),
    (20, "广州分行"),
    (26, "杭州分行"),
    (32, "南京分行"),
    (38, "成都分行"),
    (44, "武汉分行"),
]
BRANCH_WEIGHTS = {2: 1.25, 8: 1.20, 14: 1.15, 20: 1.05, 26: 1.00, 32: 0.90, 38: 0.85, 44: 0.80}


def in_range(d: date, s: date, e: date) -> bool:
    return s <= d <= e


def dt_str(d: date, h: int, m: int, s: int = 0) -> str:
    return f"{d.isoformat()} {h:02d}:{m:02d}:{s:02d}"


def batch_insert(cur, table: str, cols: list[str], rows: list[tuple[Any, ...]], chunk_size: int = 3000) -> int:
    if not rows:
        return 0
    col_sql = ", ".join(f"`{c}`" for c in cols)
    ph = ", ".join(["%s"] * len(cols))
    sql = f"INSERT INTO `{TARGET_DB}`.`{table}` ({col_sql}) VALUES ({ph})"
    total = 0
    for i in range(0, len(rows), chunk_size):
        batch = rows[i : i + chunk_size]
        cur.executemany(sql, batch)
        total += len(batch)
    return total


def main() -> None:
    if SOURCE_DB == TARGET_DB:
        raise RuntimeError("Safety abort: TARGET_DB cannot equal SOURCE_DB!")

    t0 = time.perf_counter()
    rng = random.Random(20261221)
    conn = pymysql.connect(
        host=DB_HOST,
        port=DB_PORT,
        user=DB_USER,
        password=DB_PASSWORD,
        charset="utf8mb4",
        autocommit=False,
    )
    try:
        with conn.cursor(pymysql.cursors.DictCursor) as cur:
            cur.execute("SET FOREIGN_KEY_CHECKS = 0")
            cur.execute("SET UNIQUE_CHECKS = 0")
            cur.execute("SET SQL_MODE = 'NO_AUTO_VALUE_ON_ZERO'")

            # 1. Discover all 92 tables and copy non-regenerated tables verbatim from finance_qa
            cur.execute(
                "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=%s ORDER BY TABLE_NAME",
                (SOURCE_DB,),
            )
            all_tables = [r["TABLE_NAME"] for r in cur.fetchall()]
            print(f"[1/6] Found {len(all_tables)} tables in {SOURCE_DB}; copying seed/dim/secondary tables...")

            for tbl in all_tables:
                cur.execute(f"TRUNCATE TABLE `{TARGET_DB}`.`{tbl}`")
                if tbl not in REGEN_TABLES:
                    # Exclude STORED/VIRTUAL generated columns if any
                    cur.execute(
                        "SELECT COLUMN_NAME FROM information_schema.COLUMNS "
                        "WHERE TABLE_SCHEMA=%s AND TABLE_NAME=%s AND EXTRA NOT LIKE '%%GENERATED%%' "
                        "ORDER BY ORDINAL_POSITION",
                        (SOURCE_DB, tbl),
                    )
                    cols = [r["COLUMN_NAME"] for r in cur.fetchall()]
                    col_list = ", ".join(f"`{c}`" for c in cols)
                    cur.execute(
                        f"INSERT INTO `{TARGET_DB}`.`{tbl}` ({col_list}) "
                        f"SELECT {col_list} FROM `{SOURCE_DB}`.`{tbl}`"
                    )
            conn.commit()

            # Read real seed dimensions from target DB
            cur.execute(f"SELECT id, parent_id, branch_name, branch_level FROM `{TARGET_DB}`.`dim_branch`")
            all_branches = cur.fetchall()
            sub_by_top: dict[int, list[int]] = defaultdict(list)
            branch_to_top: dict[int, int] = {}
            for b in all_branches:
                if b["branch_level"] == "branch":
                    branch_to_top[b["id"]] = b["id"]
                    sub_by_top[b["id"]].append(b["id"])
                elif b["branch_level"] == "sub_branch" and b["parent_id"] in BRANCH_WEIGHTS:
                    sub_by_top[b["parent_id"]].append(b["id"])
                    branch_to_top[b["id"]] = b["parent_id"]

            cur.execute(f"SELECT id, product_name, loan_type FROM `{TARGET_DB}`.`loan_product` ORDER BY id")
            loan_products = cur.fetchall()
            loan_prod_ids = [p["id"] for p in loan_products]

            cur.execute(f"SELECT id, product_name, product_type, risk_level_id FROM `{TARGET_DB}`.`wealth_product` ORDER BY id")
            wealth_products = cur.fetchall()
            wp_low = [p["id"] for p in wealth_products if p["risk_level_id"] == 6][:10]
            wp_midlow = [p["id"] for p in wealth_products if p["risk_level_id"] == 7][:10]
            wp_mid = [p["id"] for p in wealth_products if p["risk_level_id"] == 8][:10]
            wp_high = [p["id"] for p in wealth_products if p["risk_level_id"] >= 9][:10]
            wp_all = wp_low + wp_midlow + wp_mid + wp_high

            cur.execute(f"SELECT id, branch_id FROM `{TARGET_DB}`.`dim_employee` ORDER BY id")
            emps = cur.fetchall()
            collectors_by_top: dict[int, list[tuple[int, int]]] = defaultdict(list)
            for e in emps:
                top_b = branch_to_top.get(e["branch_id"])
                if top_b in BRANCH_WEIGHTS and len(collectors_by_top[top_b]) < 4:
                    collectors_by_top[top_b].append((e["id"], e["branch_id"]))
            all_collectors = [c for lst in collectors_by_top.values() for c in lst]

            cur.execute(f"SELECT id, metric_code, metric_name, stat_domain FROM `{TARGET_DB}`.`business_metric_dict`")
            metric_dict = {r["metric_code"]: r for r in cur.fetchall()}

            # 2. Customers, KYC, Accounts, Credit Limits across 2024-01-01 ~ 2027-12-31
            print("[2/6] Generating customers, KYC, bank accounts, and credit limits...")
            customers: list[tuple] = []
            kycs: list[tuple] = []
            accounts: list[tuple] = []
            credit_limits: list[tuple] = []

            cust_meta: dict[int, dict[str, Any]] = {}
            cust_by_top: dict[int, list[int]] = defaultdict(list)

            total_days = (END_DATE - START_DATE).days + 1
            cid = 0
            aid = 0
            clid = 0
            top_ids = [b[0] for b in TOP_BRANCHES]
            top_weights = [BRANCH_WEIGHTS[b] for b in top_ids]

            def pick_channel(d: date) -> int:
                # Scenario 5: Structural YoY shift from COUNTER(3) -> MOBILE_BANK(1) & OPEN_API(4)
                yr = d.year
                if yr == 2024:
                    w = [0.30, 0.22, 0.28, 0.10, 0.08, 0.02]
                elif yr == 2025:
                    w = [0.36, 0.20, 0.24, 0.12, 0.06, 0.02]
                elif yr == 2026:
                    w = [0.48, 0.17, 0.12, 0.17, 0.05, 0.01]
                else:  # 2027
                    w = [0.52, 0.15, 0.09, 0.19, 0.04, 0.01]
                return rng.choices([1, 2, 3, 4, 5, 6], weights=w, k=1)[0]

            for day_idx in range(total_days):
                d = START_DATE + timedelta(days=day_idx)
                # Baseline ~2-3 new customers/day; slight YoY growth (~3,900 total)
                base_n = 2 if d.year == 2024 else (2 if d.year == 2025 else 3)
                n_new = base_n + (1 if (day_idx % 3 == 0 and d.year >= 2025) else 0)
                for _ in range(n_new):
                    cid += 1
                    top_b = rng.choices(top_ids, weights=top_weights, k=1)[0]
                    br_id = rng.choice(sub_by_top[top_b])
                    ch_id = pick_channel(d)
                    ctype = "enterprise" if rng.random() < 0.18 else "personal"
                    rl_id = rng.choices([1, 2, 3, 4, 5], weights=[0.18, 0.30, 0.28, 0.16, 0.08], k=1)[0]
                    cstatus = "restricted" if rng.random() < 0.04 else "normal"
                    ts = dt_str(d, rng.randint(8, 18), rng.randint(0, 59), rng.randint(0, 59))
                    customers.append((
                        cid, f"CUS27{cid:07d}", ctype, f"客户27_{cid:06d}", br_id, ch_id, rl_id, cstatus, ts, None, ts, ts
                    ))
                    # KYC
                    kyc_ok = rng.random() < 0.90
                    kycs.append((
                        cid, cid, "企业主" if ctype == "enterprise" else "专业技术人员",
                        "金融科技", round(rng.uniform(120000, 1200000), 2), "CNY",
                        "salary" if ctype == "personal" else "business_income",
                        "employed", "approved" if kyc_ok else "pending",
                        "compliant" if kyc_ok else "pending",
                        "approved" if kyc_ok else "pending",
                        None, "系统自动核验", ts if kyc_ok else None, ts, ts,
                    ))
                    # Primary CNY account
                    aid += 1
                    bal = round(rng.uniform(8000, 260000) * (3.2 if ctype == "enterprise" else 1.0), 2)
                    frz = round(bal * rng.uniform(0.02, 0.08), 2) if rng.random() < 0.12 else 0.0
                    avail = round(max(0.0, bal - frz), 2)
                    accounts.append((
                        aid, f"ACC27{aid:09d}", cid, br_id, ch_id, 1, "CNY",
                        "demand_deposit", "normal", bal, frz, avail, ts, None, ts, ts
                    ))
                    cust_meta[cid] = {
                        "top_b": top_b, "br_id": br_id, "ch_id": ch_id,
                        "acc_id": aid, "ctype": ctype, "opened": d, "bal": bal,
                    }
                    cust_by_top[top_b].append(cid)

                    # Secondary USD/HKD account for ~8% customers
                    if rng.random() < 0.08:
                        aid += 1
                        ccy = "USD" if rng.random() < 0.65 else "HKD"
                        bal2 = round(rng.uniform(2000, 65000), 2)
                        accounts.append((
                            aid, f"ACC27{aid:09d}", cid, br_id, ch_id, 1, ccy,
                            "time_deposit", "normal", bal2, 0.0, bal2, ts, None, ts, ts
                        ))

                    # Credit limit for ~42% customers
                    if rng.random() < 0.42:
                        clid += 1
                        lim = round(rng.uniform(30000, 500000), 2)
                        used = round(lim * rng.uniform(0.15, 0.65), 2)
                        credit_limits.append((
                            clid, f"CLM27{clid:07d}", None, cid, rng.choice(loan_prod_ids[:8]),
                            "CNY", lim, used, 0.0, round(lim - used, 2), "active",
                            d.isoformat(), (d + timedelta(days=730)).isoformat(), ts, ts
                        ))
                        cust_meta[cid]["cl_id"] = clid

            batch_insert(cur, "customer", [
                "id", "customer_no", "customer_type", "customer_name", "branch_id", "register_channel_id",
                "risk_level_id", "customer_status", "opened_at", "closed_at", "created_at", "updated_at",
            ], customers)
            batch_insert(cur, "customer_kyc", [
                "id", "customer_id", "occupation", "industry", "annual_income_amount", "income_currency_code",
                "fund_source", "employment_status", "kyc_status", "compliance_status", "review_result",
                "reject_reason", "review_comment", "reviewed_at", "created_at", "updated_at",
            ], kycs)
            batch_insert(cur, "bank_account", [
                "id", "account_no", "customer_id", "branch_id", "open_channel_id", "account_product_id",
                "currency_code", "account_type", "account_status", "balance_amount", "frozen_amount",
                "available_amount", "opened_at", "closed_at", "created_at", "updated_at",
            ], accounts)
            batch_insert(cur, "credit_limit", [
                "id", "limit_no", "credit_application_id", "customer_id", "product_id", "currency_code",
                "total_limit_amount", "used_limit_amount", "frozen_limit_amount", "available_limit_amount",
                "limit_status", "valid_from", "valid_to", "created_at", "updated_at",
            ], credit_limits)
            conn.commit()
            print(f"    Inserted customers={len(customers)}, accounts={len(accounts)}, credit_limits={len(credit_limits)}")

            # Build helper pools per top branch (always use customers opened on or before day d, fallback to earliest)
            def pick_customer(top_b: int, d: date) -> int:
                pool = cust_by_top[top_b]
                # Use early portion proportional to date progress so opened_at <= d
                frac = max(0.06, min(1.0, ((d - START_DATE).days + 30) / total_days))
                hi = max(1, int(len(pool) * frac))
                return pool[rng.randrange(hi)]

            # 3. Account Transactions, Wealth Orders & Positions, Risk Events, AML Cases across 2024-2027
            print("[3/6] Generating 4-year transactions, wealth orders/positions, risk & AML events...")
            txns: list[tuple] = []
            wealth_orders: list[tuple] = []
            wealth_positions: list[tuple] = []
            risk_events: list[tuple] = []
            risk_hits: list[tuple] = []
            manual_reviews: list[tuple] = []
            aml_cases: list[tuple] = []

            tx_id = 0
            wo_id = 0
            wp_id = 0
            re_id = 0
            rh_id = 0
            mr_id = 0
            aml_id = 0

            # Pre-seed active wealth positions (~1,800 across 2024-2027)
            for idx_c in range(1, cid + 1, 2):
                cm = cust_meta[idx_c]
                wp_id += 1
                pid = rng.choice(wp_all)
                cost = round(rng.uniform(25000, 320000), 2)
                mv = round(cost * rng.uniform(0.97, 1.09), 2)
                ts = dt_str(cm["opened"], 10, 30)
                wealth_positions.append((
                    wp_id, idx_c, cm["acc_id"], pid, "CNY",
                    round(cost / 1.02, 6), round(cost / 1.02, 6), 0.0,
                    cost, mv, round(mv - cost, 2), 1.020000,
                    END_DATE.isoformat(), "active", ts, ts
                ))

            # Daily accumulators for business_stat_daily
            daily_txn_amt: dict[date, float] = defaultdict(float)
            daily_txn_cnt: dict[date, int] = defaultdict(int)
            daily_txn_fail: dict[date, int] = defaultdict(int)
            daily_wealth_ord: dict[date, float] = defaultdict(float)
            daily_wealth_net: dict[date, float] = defaultdict(float)
            daily_loan_app: dict[date, int] = defaultdict(int)
            daily_loan_disb: dict[date, float] = defaultdict(float)
            daily_repay_amt: dict[date, float] = defaultdict(float)
            daily_risk_cnt: dict[date, int] = defaultdict(int)
            daily_mr_cnt: dict[date, int] = defaultdict(int)
            daily_coll_cases: dict[date, int] = defaultdict(int)
            daily_coll_rec_amt: dict[date, float] = defaultdict(float)
            daily_coll_asg_amt: dict[date, float] = defaultdict(float)

            # Define scenario date windows (mutually non-overlapping baselines!)
            S1_START, S1_END = date(2026, 11, 21), date(2026, 12, 20)  # Credit plunge - risk tightening
            S2_START, S2_END = date(2026, 7, 15), date(2026, 8, 14)    # Txn surge + failures + risk (clean baseline)
            S3_START, S3_END = date(2026, 11, 1), date(2026, 11, 30)   # Overdue climb + collection drop
            S4_START, S4_END = date(2026, 9, 1), date(2026, 9, 30)     # Wealth redeem wave + risk-off shift
            Q1_27_S, Q1_27_E = date(2027, 1, 1), date(2027, 3, 31)     # 2027 Q1 loan surge
            Q2_27_S, Q2_27_E = date(2027, 4, 1), date(2027, 6, 30)     # 2027 Q2 API txn & risk surge
            Q3_27_S, Q3_27_E = date(2027, 7, 1), date(2027, 9, 30)     # 2027 Q3 wealth redeem wave
            Q4_27_S, Q4_27_E = date(2027, 10, 1), date(2027, 12, 31)   # 2027 Q4 overdue & collection dip

            def add_risk_event(c_id: int, ev_type: str, rel_type: str, rel_id: int, rl_id: int, action: str, rule_id: int, ts: str, make_mr: bool = False):
                nonlocal re_id, rh_id, mr_id
                re_id += 1
                score = rng.randint(68, 96) if action in ("reject", "block") else rng.randint(35, 72)
                risk_events.append((
                    re_id, f"REV27{re_id:08d}", c_id, ev_type, rel_type, rel_id, 1, rl_id, score,
                    action, 1, None, f"命中风控规则#{rule_id}", "closed" if action == "reject" else "reviewing", ts, ts
                ))
                rh_id += 1
                risk_hits.append((rh_id, re_id, rule_id, score, f"规则#{rule_id} 阈值触发", action, ts))
                d_key = date.fromisoformat(ts[:10])
                daily_risk_cnt[d_key] += 1
                if make_mr:
                    mr_id += 1
                    manual_reviews.append((
                        mr_id, f"MRT27{mr_id:08d}", c_id, re_id, "risk_event", re_id, 3,
                        "risk_review", "completed" if action == "reject" else "pending",
                        "rejected" if action == "reject" else "reviewing",
                        "高风险策略自动转人工复核", ts, ts if action == "reject" else None, ts, ts
                    ))
                    daily_mr_cnt[d_key] += 1
                return re_id

            for day_idx in range(total_days):
                d = START_DATE + timedelta(days=day_idx)
                yr_growth = {2024: 0.80, 2025: 0.95, 2026: 1.22, 2027: 1.32}[d.year]
                is_s2 = in_range(d, S2_START, S2_END)
                is_q2_27 = in_range(d, Q2_27_S, Q2_27_E)
                is_s4 = in_range(d, S4_START, S4_END)
                is_q3_27 = in_range(d, Q3_27_S, Q3_27_E)

                # --- A. Transactions (~36-48/day baseline, +burst in S2 & 2027-Q2) ---
                n_txn = int(round(38 * yr_growth))
                for _ in range(n_txn):
                    tx_id += 1
                    top_b = rng.choices(top_ids, weights=top_weights, k=1)[0]
                    c_id = pick_customer(top_b, d)
                    cm = cust_meta[c_id]
                    ch_id = pick_channel(d)
                    ttype = rng.choices(["transfer", "consume", "deposit", "withdraw"], weights=[0.42, 0.30, 0.16, 0.12], k=1)[0]
                    failed = rng.random() < 0.032
                    status = "failed" if failed else "success"
                    amt = round(rng.uniform(1200, 24000) * (1.28 if ch_id in (1, 4) and d.year >= 2026 else 1.0), 2)
                    ts = dt_str(d, rng.randint(7, 22), rng.randint(0, 59), rng.randint(0, 59))
                    txns.append((
                        tx_id, f"TXN27{tx_id:09d}", c_id, cm["acc_id"], None, None, ch_id, None,
                        None, None, None, None, None, None, None,
                        ttype, status, "matched" if not failed else "unmatched", "CNY",
                        amt, 0.0, "account_transaction", tx_id, ts, ts, ts
                    ))
                    if failed:
                        daily_txn_fail[d] += 1
                    else:
                        daily_txn_amt[d] += amt
                        daily_txn_cnt[d] += 1
                    if rng.random() < 0.006:
                        add_risk_event(c_id, "transaction", "account_transaction", tx_id, 13, "review", rng.choice([1, 2, 7, 12]), ts)

                # Scenario 2 (2026-10-15 ~ 2026-11-14): 深圳分行 + 开放银行 API / 合作方渠道交易暴涨 + 失败激增 + 风控/AML飙升
                if is_s2:
                    for _ in range(20):
                        tx_id += 1
                        top_b = rng.choices([14, 2, 20], weights=[0.70, 0.18, 0.12], k=1)[0]
                        c_id = pick_customer(top_b, d)
                        cm = cust_meta[c_id]
                        ch_id = rng.choices([4, 5], weights=[0.76, 0.24], k=1)[0]  # 开放银行 API / 合作方渠道
                        failed = rng.random() < 0.28
                        status = "failed" if failed else "success"
                        amt = round(rng.uniform(22000, 62000), 2)
                        ts = dt_str(d, rng.randint(9, 23), rng.randint(0, 59), rng.randint(0, 59))
                        txns.append((
                            tx_id, f"TXN27{tx_id:09d}", c_id, cm["acc_id"], None, None, ch_id, None,
                            None, None, None, None, None, None, None,
                            "transfer", status, "matched" if not failed else "unmatched", "CNY",
                            amt, 0.0, "account_transaction", tx_id, ts, ts, ts
                        ))
                        if failed:
                            daily_txn_fail[d] += 1
                        else:
                            daily_txn_amt[d] += amt
                            daily_txn_cnt[d] += 1
                        if rng.random() < 0.30:
                            ev = add_risk_event(c_id, "transaction", "account_transaction", tx_id, 14, "block" if failed else "review", rng.choice([7, 12, 3]), ts, make_mr=failed)
                            if failed and rng.random() < 0.28:
                                aml_id += 1
                                aml_cases.append((
                                    aml_id, f"AML27{aml_id:07d}", ev, c_id, tx_id, rng.randint(3, 12),
                                    amt, "CNY", "large_suspicious", "open", 14,
                                    "开放银行 API 高频大额异常转账触发反洗钱预警", ts, None, ts, ts
                                ))

                # Scenario 6 - 2027 Q2 (2027-04-01 ~ 2027-06-30): 2027年开放银行 API 异常交易冲高 + 失败/风控暴涨
                if is_q2_27:
                    for _ in range(14):
                        tx_id += 1
                        top_b = rng.choices([14, 2], weights=[0.58, 0.42], k=1)[0]
                        c_id = pick_customer(top_b, d)
                        cm = cust_meta[c_id]
                        ch_id = rng.choices([4, 5], weights=[0.80, 0.20], k=1)[0]
                        failed = rng.random() < 0.24
                        status = "failed" if failed else "success"
                        amt = round(rng.uniform(20000, 54000), 2)
                        ts = dt_str(d, rng.randint(9, 23), rng.randint(0, 59), rng.randint(0, 59))
                        txns.append((
                            tx_id, f"TXN27{tx_id:09d}", c_id, cm["acc_id"], None, None, ch_id, None,
                            None, None, None, None, None, None, None,
                            "transfer", status, "matched" if not failed else "unmatched", "CNY",
                            amt, 0.0, "account_transaction", tx_id, ts, ts, ts
                        ))
                        if failed:
                            daily_txn_fail[d] += 1
                        else:
                            daily_txn_amt[d] += amt
                            daily_txn_cnt[d] += 1
                        if rng.random() < 0.22:
                            add_risk_event(c_id, "transaction", "account_transaction", tx_id, 14, "block" if failed else "review", rng.choice([7, 12, 8]), ts, make_mr=failed)

                # --- B. Wealth Orders (~10/day baseline; S4 & 2027-Q3 redeem surges) ---
                n_wo = 10
                for _ in range(n_wo):
                    wo_id += 1
                    top_b = rng.choices(top_ids, weights=top_weights, k=1)[0]
                    c_id = pick_customer(top_b, d)
                    cm = cust_meta[c_id]
                    ch_id = pick_channel(d)
                    is_redeem = rng.random() < 0.42
                    otype = "redeem" if is_redeem else "purchase"
                    pid = rng.choice(wp_all)
                    amt = round(rng.uniform(18000, 88000), 2)
                    ts = dt_str(d, rng.randint(9, 16), rng.randint(0, 59), rng.randint(0, 59))
                    wealth_orders.append((
                        wo_id, f"WMO27{wo_id:08d}", c_id, cm["acc_id"], pid, ch_id, None, None, None, None, None,
                        otype, "confirmed", "CNY", amt, round(amt / 1.02, 6), amt, round(amt / 1.02, 6),
                        "1.020000", 0.0, None, ts, ts, None, ts, ts
                    ))
                    daily_wealth_ord[d] += amt
                    daily_wealth_net[d] += (-amt if is_redeem else amt)

                # Scenario 4 (2026-09-01 ~ 2026-09-30): 北京分行 + 杭州分行中高风险权益/混合产品集中赎回潮 + 申购转向低风险现金管理
                if is_s4:
                    for _ in range(7):
                        wo_id += 1
                        top_b = rng.choices([8, 26, 2], weights=[0.52, 0.38, 0.10], k=1)[0]
                        c_id = pick_customer(top_b, d)
                        cm = cust_meta[c_id]
                        ch_id = rng.choices([1, 2], weights=[0.72, 0.28], k=1)[0]
                        pid = rng.choices(wp_high + wp_mid[:3], k=1)[0]
                        amt = round(rng.uniform(45000, 135000), 2)
                        ts = dt_str(d, rng.randint(9, 15), rng.randint(0, 59))
                        wealth_orders.append((
                            wo_id, f"WMO27{wo_id:08d}", c_id, cm["acc_id"], pid, ch_id, None, None, None, None, None,
                            "redeem", "confirmed", "CNY", amt, round(amt / 0.96, 6), amt, round(amt / 0.96, 6),
                            "0.960000", 0.0, None, ts, ts, None, ts, ts
                        ))
                        daily_wealth_ord[d] += amt
                        daily_wealth_net[d] -= amt
                    # Risk-off safe-haven shift into cash_management (WM_CASH_01..)
                    for _ in range(3):
                        wo_id += 1
                        top_b = rng.choices([8, 26], weights=[0.55, 0.45], k=1)[0]
                        c_id = pick_customer(top_b, d)
                        cm = cust_meta[c_id]
                        pid = rng.choice(wp_low[:3])
                        amt = round(rng.uniform(30000, 75000), 2)
                        ts = dt_str(d, rng.randint(10, 16), rng.randint(0, 59))
                        wealth_orders.append((
                            wo_id, f"WMO27{wo_id:08d}", c_id, cm["acc_id"], pid, 1, None, None, None, None, None,
                            "purchase", "confirmed", "CNY", amt, round(amt / 1.01, 6), amt, round(amt / 1.01, 6),
                            "1.010000", 0.0, None, ts, ts, None, ts, ts
                        ))
                        daily_wealth_ord[d] += amt
                        daily_wealth_net[d] += amt

                # Scenario 6 - 2027 Q3 (2027-07-01 ~ 2027-09-30): 上海分行 + 深圳分行权益产品赎回潮
                if is_q3_27:
                    for _ in range(6):
                        wo_id += 1
                        top_b = rng.choices([2, 14], weights=[0.56, 0.44], k=1)[0]
                        c_id = pick_customer(top_b, d)
                        cm = cust_meta[c_id]
                        pid = rng.choice(wp_high + wp_mid[:2])
                        amt = round(rng.uniform(42000, 120000), 2)
                        ts = dt_str(d, rng.randint(9, 15), rng.randint(0, 59))
                        wealth_orders.append((
                            wo_id, f"WMO27{wo_id:08d}", c_id, cm["acc_id"], pid, 1, None, None, None, None, None,
                            "redeem", "confirmed", "CNY", amt, round(amt / 0.95, 6), amt, round(amt / 0.95, 6),
                            "0.950000", 0.0, None, ts, ts, None, ts, ts
                        ))
                        daily_wealth_ord[d] += amt
                        daily_wealth_net[d] -= amt

            # 4. Loans (Application -> Contract -> Disbursement -> Bills -> Repayments -> Overdue -> Collection)
            print("[4/6] Generating 4-year loan lifecycle, overdue records, and collection performance...")
            loan_apps: list[tuple] = []
            loan_contracts: list[tuple] = []
            loan_disbs: list[tuple] = []
            repay_scheds: list[tuple] = []
            repay_bills: list[tuple] = []
            repay_recs: list[tuple] = []
            repay_allocs: list[tuple] = []
            overdues: list[tuple] = []
            coll_cases: list[tuple] = []
            coll_perf: list[tuple] = []
            fee_reds: list[tuple] = []
            blacklists: list[tuple] = []

            la_id = 0
            lc_id = 0
            ld_id = 0
            rb_id = 0
            rr_id = 0
            ra_id = 0
            ov_id = 0
            cc_id = 0
            cp_id = 0
            fr_id = 0
            bl_id = 0

            for day_idx in range(total_days):
                d = START_DATE + timedelta(days=day_idx)
                is_s1 = in_range(d, S1_START, S1_END)
                is_s3 = in_range(d, S3_START, S3_END)
                is_q1_27 = in_range(d, Q1_27_S, Q1_27_E)
                is_q4_27 = in_range(d, Q4_27_S, Q4_27_E)

                n_apps = 11 if not is_q1_27 else 16
                for _ in range(n_apps):
                    la_id += 1
                    if is_q1_27 and rng.random() < 0.45:
                        # 2027 Q1 开门红: 杭州分行(26) + 南京分行(32) 发力
                        top_b = rng.choices([26, 32], weights=[0.55, 0.45], k=1)[0]
                        prod_id = rng.choices([3, 1, 2], weights=[0.60, 0.25, 0.15], k=1)[0]  # 薪享消费贷
                        ch_id = 1
                    else:
                        top_b = rng.choices(top_ids, weights=top_weights, k=1)[0]
                        prod_id = rng.choice(loan_prod_ids[:12])
                        ch_id = pick_channel(d)

                    c_id = pick_customer(top_b, d)
                    cm = cust_meta[c_id]
                    cl_id = cm.get("cl_id") or 1
                    apply_amt = round(rng.uniform(25000, 140000) * (1.22 if is_q1_27 and top_b in (26, 32) else 1.0), 2)
                    ts_sub = dt_str(d, rng.randint(9, 17), rng.randint(0, 59))
                    ts_exp = dt_str(d + timedelta(days=30), 18, 0)

                    # Approval probability: baseline 74%; S1 drops sharply in 上海(2) & 北京(8)
                    approve_p = 0.74
                    if is_s1:
                        if top_b in (2, 8):
                            approve_p = 0.14
                            prod_id = rng.choices([2, 5, 1], weights=[0.55, 0.30, 0.15], k=1)[0]
                            ch_id = rng.choices([1, 5], weights=[0.78, 0.22], k=1)[0]
                        else:
                            approve_p = 0.64
                    elif is_q1_27 and top_b in (26, 32):
                        approve_p = 0.84

                    approved = rng.random() < approve_p
                    app_status = "approved" if approved else "rejected"
                    r_dec = "pass" if approved else "reject"
                    loan_apps.append((
                        la_id, f"LAP27{la_id:08d}", c_id, prod_id, cl_id, ch_id,
                        apply_amt, 12, "consumer", app_status, r_dec,
                        ts_sub, ts_sub if approved else None, None if approved else ts_sub,
                        ts_exp, ts_sub, ts_sub
                    ))
                    daily_loan_app[d] += 1

                    if not approved:
                        # Record risk hit + manual review (huge surge during S1!)
                        if is_s1 and top_b in (2, 8):
                            rule_pick = rng.choices([5, 6, 14], weights=[0.48, 0.34, 0.18], k=1)[0]
                            add_risk_event(c_id, "credit_apply", "loan_application", la_id, 14, "reject", rule_pick, ts_sub, make_mr=True)
                        elif rng.random() < 0.25:
                            add_risk_event(c_id, "credit_apply", "loan_application", la_id, 13, "reject", rng.choice([5, 6, 14]), ts_sub, make_mr=(rng.random() < 0.4))
                        continue

                    # Approved -> Contract + Disbursement + linked Account Transaction
                    lc_id += 1
                    rate = round(rng.uniform(0.048, 0.092), 6)
                    # Determine lifecycle status based on contract age relative to 2026-12-21 / 2027
                    age_to_end = (END_DATE - d).days
                    is_settled = d < date(2025, 9, 1) and rng.random() < 0.72
                    # Overdue probability: baseline ~4.2%; spikes in S3 (广州/武汉) and 2027-Q4 (成都/武汉)
                    ov_p = 0.042
                    if is_s3 and top_b in (20, 44):
                        ov_p = 0.28
                    elif is_q4_27 and top_b in (38, 44):
                        ov_p = 0.24
                    is_overdue = (not is_settled) and (rng.random() < ov_p)

                    if is_settled:
                        c_status = "settled"
                        out_prin = 0.0
                    elif is_overdue:
                        c_status = "overdue"
                        out_prin = round(apply_amt * rng.uniform(0.55, 0.88), 2)
                    else:
                        c_status = "repaying"
                        out_prin = round(apply_amt * rng.uniform(0.40, 0.85), 2)

                    loan_contracts.append((
                        lc_id, f"LCT27{lc_id:08d}", f"LOAN27{lc_id:08d}", la_id, c_id, prod_id, cm["acc_id"],
                        "CNY", apply_amt, apply_amt, 0.0, 0.0, 0.0, out_prin, rate, 12,
                        "equal_principal_interest", c_status, ts_sub, ts_sub,
                        dt_str(d + timedelta(days=360), 12, 0) if is_settled else None, ts_sub, ts_sub
                    ))

                    # Disbursement transaction (note: catalog.py D joins account_transaction t on d.transaction_id!)
                    tx_id += 1
                    txns.append((
                        tx_id, f"TXN27{tx_id:09d}", c_id, None, cm["acc_id"], None, ch_id, None,
                        None, None, None, None, None, None, None,
                        "loan_disbursement", "success", "matched", "CNY",
                        apply_amt, 0.0, "loan_disbursement", lc_id, ts_sub, ts_sub, ts_sub
                    ))
                    ld_id += 1
                    loan_disbs.append((
                        ld_id, f"DSB27{ld_id:08d}", lc_id, c_id, cm["acc_id"], tx_id, None,
                        "CNY", apply_amt, "success", ts_sub, ts_sub, ts_sub
                    ))
                    daily_loan_disb[d] += apply_amt

                    # One repayment bill + repayment record + allocation (30 days later if within range)
                    rep_d = d + timedelta(days=30)
                    if rep_d <= END_DATE:
                        rb_id += 1
                        bill_prin = round(apply_amt / 12.0, 2)
                        bill_int = round(apply_amt * rate / 12.0, 2)
                        ts_rep = dt_str(rep_d, 10, rng.randint(0, 59))
                        repay_scheds.append((
                            rb_id, lc_id, c_id, 1, 1, rep_d.isoformat(), "CNY",
                            bill_prin, bill_int, 0.0, round(bill_prin + bill_int, 2),
                            "overdue" if is_overdue else "paid", ts_sub, ts_rep
                        ))
                        if is_overdue:
                            # Unpaid overdue bill
                            repay_bills.append((
                                rb_id, f"BIL27{rb_id:08d}", lc_id, rb_id, c_id, 1,
                                rep_d.isoformat(), "CNY", bill_prin, bill_int, 0.0, round(bill_prin * 0.03, 2),
                                0.0, 0.0, 0.0, 0.0, round(bill_prin + bill_int * 1.03, 2),
                                "overdue", ts_rep, None, ts_rep, ts_rep
                            ))
                            ov_id += 1
                            ov_prin = min(out_prin, round(bill_prin * rng.uniform(1.5, 3.2), 2))
                            ov_int = round(bill_int * 1.4, 2)
                            ov_pen = round(ov_prin * 0.025, 2)
                            ov_tot = round(ov_prin + ov_int + ov_pen, 2)
                            ov_lvl = "M2" if (is_s3 or is_q4_27) and rng.random() < 0.65 else rng.choice(["M1", "M2", "M3"])
                            ov_date = d if (is_s3 or is_q4_27) else rep_d
                            ts_ov = dt_str(ov_date, 9, 0)
                            overdues.append((
                                ov_id, f"OVD27{ov_id:08d}", rb_id, lc_id, c_id, 1, ov_date.isoformat(),
                                45 if ov_lvl == "M2" else (15 if ov_lvl == "M1" else 75),
                                "CNY", ov_prin, ov_int, 0.0, ov_pen, ov_tot,
                                0.0, 0.0, 0.0, 0.0, 0.0, ov_tot, ov_lvl, "active", None, ts_ov, ts_ov
                            ))
                            # Collection case
                            cc_id += 1
                            col_emp, _ = rng.choice(collectors_by_top[top_b])
                            coll_cases.append((
                                cc_id, f"CLC27{cc_id:08d}", ov_id, lc_id, c_id, col_emp,
                                ov_lvl, "active", ov_tot, ts_ov, None, ts_ov, ts_ov
                            ))
                            daily_coll_cases[ov_date] += 1
                        else:
                            # Paid repayment
                            paid_tot = round(bill_prin + bill_int, 2)
                            repay_bills.append((
                                rb_id, f"BIL27{rb_id:08d}", lc_id, rb_id, c_id, 1,
                                rep_d.isoformat(), "CNY", bill_prin, bill_int, 0.0, 0.0,
                                0.0, paid_tot, 0.0, 0.0, 0.0, "paid", ts_rep, ts_rep, ts_rep, ts_rep
                            ))
                            tx_id += 1
                            txns.append((
                                tx_id, f"TXN27{tx_id:09d}", c_id, cm["acc_id"], None, None, ch_id, None,
                                None, None, None, None, None, None, None,
                                "loan_repayment", "success", "matched", "CNY",
                                paid_tot, 0.0, "repayment_record", rb_id, ts_rep, ts_rep, ts_rep
                            ))
                            rr_id += 1
                            rtype = "early" if rng.random() < 0.08 else "normal"
                            repay_recs.append((
                                rr_id, f"RPM27{rr_id:08d}", rb_id, lc_id, c_id, cm["acc_id"], tx_id,
                                1, None, None, None, rtype, "CNY", paid_tot, bill_prin, bill_int, 0.0, 0.0,
                                "success", ts_rep, ts_rep, ts_rep
                            ))
                            ra_id += 1
                            repay_allocs.append((
                                ra_id, f"ALL27{ra_id:08d}", rr_id, rb_id, lc_id, 1, "CNY",
                                bill_prin, bill_int, 0.0, 0.0, paid_tot, ts_rep
                            ))
                            daily_repay_amt[rep_d] += paid_tot

                # Daily Collection Performance across 8 branches (1 row per top-branch/day = ~11,688 rows total)
                for top_b, _bname in TOP_BRANCHES:
                    col_emp, col_br = collectors_by_top[top_b][day_idx % len(collectors_by_top[top_b])]
                    stage = "M2" if (is_s3 and top_b in (20, 44)) or (is_q4_27 and top_b in (38, 44)) else ("M1" if day_idx % 2 == 0 else "M2")
                    asg_amt = round(rng.uniform(85000, 145000) * BRANCH_WEIGHTS[top_b], 2)
                    rec_rate = rng.uniform(0.43, 0.50)
                    if is_s3 and top_b in (20, 44):
                        asg_amt = round(asg_amt * 1.55, 2)
                        rec_rate = rng.uniform(0.16, 0.22)  # Sharp drop in 广州 & 武汉!
                    elif is_q4_27 and top_b in (38, 44):
                        asg_amt = round(asg_amt * 1.48, 2)
                        rec_rate = rng.uniform(0.18, 0.24)  # 2027 Q4 drop in 成都 & 武汉!
                    rec_amt = round(asg_amt * rec_rate, 2)
                    cp_id += 1
                    ts_cp = dt_str(d, 23, 0)
                    coll_perf.append((
                        cp_id, d.isoformat(), col_emp, col_br, stage,
                        rng.randint(6, 18), rng.randint(4, 14), rng.randint(15, 45),
                        rng.randint(8, 24), rng.randint(3, 10), "CNY",
                        asg_amt, round(rec_amt * 1.15, 2), rec_amt,
                        rng.randint(1, 6), rng.randint(0, 3), round(rec_rate, 6), ts_cp
                    ))
                    daily_coll_asg_amt[d] += asg_amt
                    daily_coll_rec_amt[d] += rec_amt

                # Periodic fee reductions & blacklist entries
                if day_idx % 4 == 0 and lc_id > 0:
                    fr_id += 1
                    c_id = pick_customer(rng.choice(top_ids), d)
                    amt_fr = round(rng.uniform(200, 2800), 2)
                    ts_fr = dt_str(d, 15, 0)
                    fee_reds.append((
                        fr_id, f"FRD27{fr_id:07d}", rb_id or None, lc_id, c_id, "penalty_waiver",
                        "CNY", amt_fr, amt_fr, 0.0, amt_fr, 0.0, "approved", 1, "合规审批减免",
                        ts_fr, ts_fr, ts_fr
                    ))
                if day_idx % 14 == 0:
                    bl_id += 1
                    ts_bl = dt_str(d, 14, 0)
                    blacklists.append((
                        bl_id, f"BLK27{bl_id:06d}", "customer", f"MASKED_SUBJ_{bl_id:05d}",
                        14, "高风险欺诈/逾期黑名单", "active", d.isoformat(), None,
                        None, None, None, None, ts_bl, ts_bl
                    ))

            # Ensure baseline AML cases outside S2 too
            for m_idx in range(0, total_days, 8):
                d = START_DATE + timedelta(days=m_idx)
                c_id = pick_customer(rng.choice(top_ids), d)
                aml_id += 1
                ts_a = dt_str(d, 16, 0)
                aml_cases.append((
                    aml_id, f"AML27{aml_id:07d}", None, c_id, None, rng.randint(2, 6),
                    round(rng.uniform(50000, 180000), 2), "CNY", "large_suspicious", "closed",
                    13, "常规大额交易监测复核", ts_a, ts_a, ts_a, ts_a
                ))

            print("[5/6] Bulk inserting transactional, loan, wealth, risk, and collection tables...")
            batch_insert(cur, "account_transaction", [
                "id", "transaction_no", "customer_id", "from_account_id", "to_account_id", "card_id",
                "channel_id", "original_transaction_id", "biz_order_no", "external_order_no", "merchant_no",
                "merchant_name", "counterparty_name", "counterparty_account_no", "counterparty_bank_name",
                "transaction_type", "transaction_status", "reconcile_status", "currency_code",
                "transaction_amount", "fee_amount", "related_type", "related_id", "transaction_at",
                "created_at", "updated_at",
            ], txns)
            batch_insert(cur, "wealth_position", [
                "id", "customer_id", "account_id", "product_id", "currency_code",
                "holding_share", "available_share", "frozen_share", "cost_amount", "market_value_amount",
                "accumulated_income_amount", "last_nav", "last_valuation_date", "position_status",
                "created_at", "updated_at",
            ], wealth_positions)
            batch_insert(cur, "wealth_order", [
                "id", "order_no", "customer_id", "account_id", "product_id", "channel_id",
                "risk_assessment_id", "original_order_id", "transaction_id", "freeze_id", "position_id",
                "order_type", "order_status", "currency_code", "order_amount", "order_share",
                "confirmed_amount", "confirmed_share", "confirmed_nav", "fee_amount", "cancel_reason",
                "submitted_at", "confirmed_at", "cancelled_at", "created_at", "updated_at",
            ], wealth_orders)
            batch_insert(cur, "loan_application", [
                "id", "application_no", "customer_id", "product_id", "credit_limit_id", "channel_id",
                "apply_amount", "apply_term_months", "loan_purpose", "application_status", "risk_decision",
                "submitted_at", "approved_at", "rejected_at", "expired_at", "created_at", "updated_at",
            ], loan_apps)
            batch_insert(cur, "loan_contract", [
                "id", "contract_no", "loan_no", "application_id", "customer_id", "product_id",
                "repayment_account_id", "currency_code", "principal_amount", "disbursed_principal_amount",
                "undisbursed_principal_amount", "written_off_principal_amount", "restructured_principal_amount",
                "outstanding_principal_amount", "annual_interest_rate", "term_months", "repayment_method",
                "contract_status", "signed_at", "disbursed_at", "settled_at", "created_at", "updated_at",
            ], loan_contracts)
            batch_insert(cur, "loan_disbursement", [
                "id", "disbursement_no", "contract_id", "customer_id", "account_id", "transaction_id",
                "original_disbursement_id", "currency_code", "disbursement_amount", "disbursement_status",
                "disbursed_at", "created_at", "updated_at",
            ], loan_disbs)
            batch_insert(cur, "repayment_schedule", [
                "id", "contract_id", "customer_id", "schedule_version", "period_no", "due_date",
                "currency_code", "principal_amount", "interest_amount", "fee_amount", "total_amount",
                "schedule_status", "created_at", "updated_at",
            ], repay_scheds)
            batch_insert(cur, "repayment_bill", [
                "id", "bill_no", "contract_id", "schedule_id", "customer_id", "period_no", "due_date",
                "currency_code", "principal_amount", "interest_amount", "fee_amount", "penalty_amount",
                "reduced_amount", "paid_amount", "written_off_amount", "restructured_amount",
                "outstanding_amount", "bill_status", "billed_at", "paid_at", "created_at", "updated_at",
            ], repay_bills)
            batch_insert(cur, "repayment_record", [
                "id", "repayment_no", "bill_id", "contract_id", "customer_id", "account_id", "transaction_id",
                "authorization_id", "collection_case_id", "repayment_promise_id", "original_repayment_id",
                "repayment_type", "currency_code", "repayment_amount", "principal_paid_amount",
                "interest_paid_amount", "fee_paid_amount", "penalty_paid_amount", "repayment_status",
                "repaid_at", "created_at", "updated_at",
            ], repay_recs)
            batch_insert(cur, "repayment_allocation", [
                "id", "allocation_no", "repayment_id", "bill_id", "contract_id", "period_no", "currency_code",
                "principal_amount", "interest_amount", "fee_amount", "penalty_amount", "allocated_amount", "created_at",
            ], repay_allocs)
            batch_insert(cur, "overdue_record", [
                "id", "overdue_no", "bill_id", "contract_id", "customer_id", "period_no", "overdue_start_date",
                "overdue_days", "currency_code", "overdue_principal_amount", "overdue_interest_amount",
                "overdue_fee_amount", "penalty_amount", "overdue_total_amount", "paid_amount", "reduced_amount",
                "written_off_amount", "restructured_amount", "recovered_amount", "outstanding_amount",
                "overdue_level", "overdue_status", "settled_at", "created_at", "updated_at",
            ], overdues)
            batch_insert(cur, "risk_event", [
                "id", "event_no", "customer_id", "event_type", "related_type", "related_id", "strategy_id",
                "risk_level_id", "risk_score", "decision_action", "hit_flag", "no_hit_reason",
                "decision_reason", "event_status", "created_at", "updated_at",
            ], risk_events)
            batch_insert(cur, "risk_hit_record", [
                "id", "event_id", "rule_id", "hit_score", "hit_detail", "decision_action", "created_at",
            ], risk_hits)
            batch_insert(cur, "manual_review_task", [
                "id", "task_no", "customer_id", "risk_event_id", "related_type", "related_id", "assignee_id",
                "task_type", "task_status", "review_result", "review_comment", "assigned_at", "completed_at",
                "created_at", "updated_at",
            ], manual_reviews)
            batch_insert(cur, "collection_case", [
                "id", "case_no", "overdue_id", "contract_id", "customer_id", "collector_id",
                "collection_stage", "case_status", "case_amount", "assigned_at", "closed_at",
                "created_at", "updated_at",
            ], coll_cases)
            batch_insert(cur, "collection_performance_daily", [
                "id", "stat_date", "collector_id", "branch_id", "collection_stage",
                "assigned_case_count", "active_case_count", "contact_attempt_count", "connected_count",
                "promise_count", "currency_code", "assigned_amount", "promised_amount", "recovered_amount",
                "settled_case_count", "broken_promise_count", "recovery_rate", "created_at",
            ], coll_perf)
            batch_insert(cur, "fee_reduction", [
                "id", "reduction_no", "bill_id", "contract_id", "customer_id", "reduction_type", "currency_code",
                "apply_amount", "approved_amount", "approved_interest_amount", "approved_fee_amount",
                "approved_penalty_amount", "reduction_status", "approved_by", "approval_comment",
                "approved_at", "created_at", "updated_at",
            ], fee_reds)
            batch_insert(cur, "blacklist_record", [
                "id", "blacklist_no", "subject_type", "subject_value", "risk_level_id", "blacklist_reason",
                "blacklist_status", "effective_from", "effective_to", "removed_reason", "removed_by",
                "removed_at", "approval_ref", "created_at", "updated_at",
            ], blacklists)
            batch_insert(cur, "aml_case", [
                "id", "case_no", "risk_event_id", "customer_id", "primary_transaction_id", "transaction_count",
                "total_transaction_amount", "currency_code", "case_type", "case_status", "risk_level_id",
                "case_summary", "opened_at", "closed_at", "created_at", "updated_at",
            ], aml_cases)
            conn.commit()

            # 6. Compact business_stat_daily across 2024-01-01 ~ 2027-12-31 (ALL branch + ALL channel for snapshot trends!)
            print("[6/6] Populating compact business_stat_daily (2024-2027)...")
            bsd_rows: list[tuple] = []
            bsd_id = 0
            cum_cust = 1200.0
            cum_acc = 1350.0
            cum_aum = 285000000.0
            cum_wp = 1400.0
            cum_loan_out = 420000000.0
            cum_lc = 3200.0
            cum_ov_amt = 18500000.0
            cum_ov_cnt = 145.0

            def add_bsd(d: date, code: str, ccy: str | None, val: float):
                nonlocal bsd_id
                md = metric_dict.get(code)
                if not md:
                    return
                bsd_id += 1
                bsd_rows.append((
                    bsd_id, d.isoformat(), 0, 0, ccy, md["stat_domain"],
                    code, md["id"], md["metric_name"], round(max(0.0, val), 2), dt_str(d, 23, 55)
                ))

            for day_idx in range(total_days):
                d = START_DATE + timedelta(days=day_idx)
                cum_cust += 2.6
                cum_acc += 2.9
                cum_aum += daily_wealth_net[d] * 0.45
                cum_wp += 0.45 if not in_range(d, S4_START, S4_END) and not in_range(d, Q3_27_S, Q3_27_E) else -0.8
                cum_loan_out += (daily_loan_disb[d] - daily_repay_amt[d] * 0.85) * 0.28
                cum_lc += 1.6 if not in_range(d, S1_START, S1_END) else 0.4
                ov_delta = 52000.0 if in_range(d, S3_START, S3_END) else (46000.0 if in_range(d, Q4_27_S, Q4_27_E) else rng.uniform(-12000, 14000))
                cum_ov_amt = max(12000000.0, cum_ov_amt + ov_delta)
                cum_ov_cnt = max(90.0, cum_ov_cnt + (1.4 if (in_range(d, S3_START, S3_END) or in_range(d, Q4_27_S, Q4_27_E)) else rng.uniform(-0.3, 0.35)))

                add_bsd(d, "CUSTOMER_ACTIVE_COUNT", None, cum_cust)
                add_bsd(d, "ACCOUNT_ACTIVE_COUNT", None, cum_acc)
                add_bsd(d, "WEALTH_AUM", "CNY", cum_aum)
                add_bsd(d, "WEALTH_POSITION_COUNT", None, cum_wp)
                add_bsd(d, "LOAN_OUTSTANDING_AMOUNT", "CNY", cum_loan_out)
                add_bsd(d, "LOAN_CONTRACT_ACTIVE_COUNT", None, cum_lc)
                add_bsd(d, "OVERDUE_AMOUNT", "CNY", cum_ov_amt)
                add_bsd(d, "OVERDUE_CONTRACT_COUNT", None, cum_ov_cnt)
                add_bsd(d, "TRANSACTION_AMOUNT", "CNY", daily_txn_amt[d])
                add_bsd(d, "LOAN_DISBURSE_AMOUNT", "CNY", daily_loan_disb[d])
                add_bsd(d, "RISK_EVENT_COUNT", None, daily_risk_cnt[d])
                rec_r = (100.0 * daily_coll_rec_amt[d] / daily_coll_asg_amt[d]) if daily_coll_asg_amt[d] > 0 else 0.0
                add_bsd(d, "COLLECTION_RECOVERY_RATE", None, rec_r)

            batch_insert(cur, "business_stat_daily", [
                "id", "stat_date", "branch_id", "channel_id", "currency_code", "stat_domain",
                "metric_code", "metric_id", "metric_name", "metric_value", "created_at",
            ], bsd_rows)

            cur.execute("SET UNIQUE_CHECKS = 1")
            cur.execute("SET FOREIGN_KEY_CHECKS = 1")
            conn.commit()

            # Print size & counts summary
            cur.execute(
                "SELECT ROUND(SUM(DATA_LENGTH + INDEX_LENGTH)/1024/1024, 2) AS total_mb, COUNT(*) AS tbls "
                "FROM information_schema.TABLES WHERE TABLE_SCHEMA=%s",
                (TARGET_DB,),
            )
            sz = cur.fetchone()
            print(
                f"DONE in {time.perf_counter() - t0:.1f}s | DB={TARGET_DB} | tables={sz['tbls']} | "
                f"size={sz['total_mb']}MB | txns={len(txns)} | loan_apps={len(loan_apps)} | "
                f"disbs={len(loan_disbs)} | overdues={len(overdues)} | wealth_orders={len(wealth_orders)} | "
                f"risk_events={len(risk_events)} | bsd={len(bsd_rows)}"
            )
    finally:
        conn.close()


if __name__ == "__main__":
    main()
