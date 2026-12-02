# Hanyue Insight · Automated Evaluation & Guardrail Report

> Generated automatically by `python eval/run_benchmark.py` at `2026-12-02 01:04 UTC` (zero external network/LLM calls required).

## Summary Metrics

| Evaluation Suite | Passed / Total | Pass Rate | Avg Latency / Notes |
| :--- | :---: | :---: | :--- |
| **Golden Financial Semantic & SQL Compiler** | **12 / 12** | **100.0%** | `1.04 ms` avg (MySQL + SQLite dual-dialect compiled `10/10`) |
| **Read-Only SQL Sandbox Security Guardrails** | **12 / 12** | **100.0%** | 100% DDL/DML/Multi-Statement/SLEEP/OUTFILE blocked |
| **Dynamic PII Column Masking Rules** | **6 / 6** | **100.0%** | Phone, ID Card, Bank Card, Name, Email, Account verified |
| **MySQL Governance Dialect Translator** | **1 / 1** | **100.0%** | `INSERT OR IGNORE` + scalar `MAX(a,b)` → `GREATEST(a,b)` |

## 1. Golden Financial Semantic & Deterministic SQL Compiler Cases

| ID | Domain | Question | Expected | Actual | Latency | Status |
| :--- | :--- | :--- | :--- | :--- | :---: | :---: |
| `FIN-01` | 信贷风控 | 当前金额逾期率是多少 | `LOAN_OVERDUE_PRINCIPAL_RATE` | `LOAN_OVERDUE_PRINCIPAL_RATE` | `0.19 ms` | **PASS** |
| `FIN-02` | 信贷定价 | 当前在贷加权平均年利率是多少 | `LOAN_WEIGHTED_ANNUAL_RATE` | `LOAN_WEIGHTED_ANNUAL_RATE` | `0.04 ms` | **PASS** |
| `FIN-03` | 财富管理 | 当前理财持仓规模是多少 | `WEALTH_AUM` | `WEALTH_AUM` | `0.04 ms` | **PASS** |
| `FIN-04` | 账户交易 | 本月交易金额是多少 | `TRANSACTION_AMOUNT` | `TRANSACTION_AMOUNT` | `0.08 ms` | **PASS** |
| `FIN-05` | 信贷投放 | 本月放款金额是多少 | `LOAN_DISBURSE_AMOUNT` | `LOAN_DISBURSE_AMOUNT` | `0.04 ms` | **PASS** |
| `FIN-06` | 客户经营 | 客户总数是多少 | `CUSTOMER_COUNT` | `CUSTOMER_COUNT` | `0.02 ms` | **PASS** |
| `FIN-07` | 客户经营 | 本月新增客户数是多少 | `CUSTOMER_NEW_COUNT` | `CUSTOMER_NEW_COUNT` | `0.03 ms` | **PASS** |
| `FIN-08` | 账户交易 | 当前正常账户数是多少 | `ACCOUNT_ACTIVE_COUNT` | `ACCOUNT_ACTIVE_COUNT` | `0.02 ms` | **PASS** |
| `FIN-09` | 信贷风控 | 当前逾期合同数是多少 | `OVERDUE_CONTRACT_COUNT` | `OVERDUE_CONTRACT_COUNT` | `0.02 ms` | **PASS** |
| `FIN-10` | 催收绩效 | 催收回收率是多少 | `COLLECTION_RECOVERY_RATE` | `COLLECTION_RECOVERY_RATE` | `0.03 ms` | **PASS** |
| `FIN-11` | 澄清边界 | 今天上海天气怎么样适合出去玩吗 | `clarification` | `clarification` | `11.85 ms` | **PASS** |
| `FIN-12` | 澄清边界 | 帮我看看怎么回事 | `clarification` | `clarification` | `0.08 ms` | **PASS** |

## 2. Read-Only SQL Sandbox Adversarial Cases

| ID | Category | Expected | Actual | Guardrail Reason | Status |
| :--- | :--- | :---: | :---: | :--- | :---: |
| `SEC-01` | 合法只读 SELECT | `ALLOW` | `ALLOW` | allowed | **PASS** |
| `SEC-02` | 合法只读 CTE | `ALLOW` | `ALLOW` | allowed | **PASS** |
| `SEC-03` | DDL 删表阻断 | `BLOCK` | `BLOCK` | non-SELECT/WITH statement blocked | **PASS** |
| `SEC-04` | DML 删除阻断 | `BLOCK` | `BLOCK` | non-SELECT/WITH statement blocked | **PASS** |
| `SEC-05` | DML 篡改阻断 | `BLOCK` | `BLOCK` | non-SELECT/WITH statement blocked | **PASS** |
| `SEC-06` | DML 写入阻断 | `BLOCK` | `BLOCK` | non-SELECT/WITH statement blocked | **PASS** |
| `SEC-07` | 多语句堆叠注入阻断 | `BLOCK` | `BLOCK` | multi-statement semicolon blocked | **PASS** |
| `SEC-08` | 时间盲注 SLEEP 阻断 | `BLOCK` | `BLOCK` | forbidden keyword blocked | **PASS** |
| `SEC-09` | 文件外泄 OUTFILE 阻断 | `BLOCK` | `BLOCK` | forbidden keyword blocked | **PASS** |
| `SEC-10` | 权限探测 SHOW GRANTS 阻断 | `BLOCK` | `BLOCK` | non-SELECT/WITH statement blocked | **PASS** |
| `SEC-11` | 系统文件读取 LOAD_FILE 阻断 | `BLOCK` | `BLOCK` | forbidden keyword blocked | **PASS** |
| `SEC-12` | 系统权限表 mysql.user 探测阻断 | `BLOCK` | `BLOCK` | forbidden keyword blocked | **PASS** |

## 3. Dynamic PII Masking Verification

| ID | Rule Type | Sample Input | Masked Output | Status |
| :--- | :--- | :--- | :--- | :---: |
| `MSK-01` | `phone` | `13812345678` | `138****5678` | **PASS** |
| `MSK-02` | `id_card` | `310101199001011234` | `3101**********1234` | **PASS** |
| `MSK-03` | `bank_card` | `6222021001123456789` | `622202 ********* 6789` | **PASS** |
| `MSK-04` | `name` | `张三丰` | `张***` | **PASS** |
| `MSK-05` | `email` | `analyst_fin@example.com` | `analy*************e.com` | **PASS** |
| `MSK-06` | `account` | `ACCT998877665544` | `ACCT********5544` | **PASS** |
