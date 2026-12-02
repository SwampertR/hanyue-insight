<div align="center">

# 越界问数 · Hanyue Insight

**企业级金融智能问数（ChatBI） · 数据中台治理（血缘 / SQL 沙箱 / 动态脱敏） · 金融智库混合 RAG 与知识图谱一体化平台**

[![在线演示](https://img.shields.io/badge/在线演示-hanyue.icu-0ea5e9?style=for-the-badge&logo=vercel&logoColor=white)](https://hanyue.icu/)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.115+-009688?style=for-the-badge&logo=fastapi&logoColor=white)](https://fastapi.tiangolo.com/)
[![React](https://img.shields.io/badge/React-18%20%2B%20TypeScript-61dafb?style=for-the-badge&logo=react&logoColor=111827)](https://react.dev/)
[![MySQL](https://img.shields.io/badge/MySQL-8.0-4479A1?style=for-the-badge&logo=mysql&logoColor=white)](https://www.mysql.com/)
[![Milvus](https://img.shields.io/badge/Milvus-向量检索%20%2B%20知识图谱-00a1ea?style=for-the-badge)](https://milvus.io/)
[![Benchmark](https://img.shields.io/badge/Eval-12%2F12%20(100%25)-22c55e?style=for-the-badge)](eval/BENCHMARK_REPORT.md)
[![License](https://img.shields.io/badge/License-MIT-6366f1?style=for-the-badge)](LICENSE)

**简体中文** | [English](README_EN.md)

<br />

<img src="docs/assets/demo.gif" alt="越界问数 Hanyue Insight 全功能演示动图" width="960" />

<br />

> **立即免部署在线体验：** **[https://hanyue.icu/](https://hanyue.icu/)**
> 支持自助注册体验账号，直接体验语义问数、金融知识图谱、MySQL 数据血缘星图与中台治理看板（内置 0-Token 高频 FAQ 极速直达通道，防止公开体验消耗算力）。

</div>

---

## 项目定位：为什么做「越界问数」？

市面上的开源 Text-to-SQL 或 RAG Demo 往往只有一个单薄的聊天框——直接让大模型裸写 SQL 容易产生字段幻觉、表关联错误与隐私字段泄露，高频重复提问白白烧 Token，也缺乏企业级数据治理与评测闭环。

**越界问数（Hanyue Insight）** 将 **结构化金融数仓（MySQL 8.0）** 与 **非结构化金融文档（年报、研报、监管法规）** 整合在同一个工程级数据工作台中：

| 核心能力模块 | 解决的业务痛点 | 关键工程实现 |
| :--- | :--- | :--- |
| **1. 语义层 ChatBI（零幻觉查数）** | 杜绝大模型裸写 SQL 导致的口径漂移与注入风险 | 结构化语义规划（`Metric` + `Dimension` + `Filter`）→ 确定性 SQL 编译器 → `START TRANSACTION READ ONLY` + `5s` 超时防线 + 0-Token FAQ 极速直达（`~67ms`） |
| **2. 金融智库混合 RAG 与知识图谱** | 融合私有财报切片与实时公网动态，消除跨文档信息孤岛 | LangGraph SSE 流式编排、默认 BGE 向量 + HyDE 双路检索、按需一键开启 **MCP 联网三路融合** + RRF + Rerank（含 MCP 召回保底）；0-Token 构建四层 **金融知识图谱**（`知识组 → 知识单元 → 抽取主体 → 跨文档概念`），点击节点下钻 Milvus 真实原文 |
| **3. 数据中台治理与血缘星图** | 让指标口径、表依赖、评测回归与定时运维全部可视化 | ECharts 力导向星图呈现 `RBAC 权限组 → MySQL 物理表 → 金融语义指标` 全链路血缘；支持 YAML 语义层热部署与回滚、12 题基准评测集定时巡检、问题聚类飞轮 |
| **4. 只读 SQL 沙箱与动态脱敏** | 防止生产库误写与客户敏感字段（姓名/账号/身份证）泄露 | 受控只读 SQL 沙箱（仅放行 `SELECT / WITH`，阻断一切 DDL/DML/多语句/盲注），实时输出 **MySQL `EXPLAIN` 执行计划健康分（0–100）** 与全表扫描预警，支持动态 PII 列脱敏与审计留痕 |

---

## 系统架构与 AI 编排流转

### 1. 全局平台架构

```mermaid
flowchart LR
    U["前端工作台 SPA<br/>React 18 + TS + ECharts 5"] -->|REST / SSE 流| API["FastAPI 网关层<br/>图形验证码 / RBAC / 限流"]

    subgraph CHATBI["结构化语义问数引擎"]
        API --> PLAN["语义规划路由<br/>0-Token FAQ 极速直达 + LLM"]
        PLAN --> COMP["确定性 SQL 编译器<br/>零注入 / MySQL & SQLite 双适配"]
        COMP --> DW[("MySQL 8.0 业务库<br/>READ ONLY + 5s 超时保护")]
    end

    subgraph GOV["数据中台治理引擎"]
        API --> GOVSVC["治理核心服务<br/>血缘图谱 / SQL 沙箱 / EXPLAIN / 动态脱敏 / 定时调度"]
        GOVSVC --> GOVDB[("MySQL finance_gov<br/>元台账 + 审计 + 评测基准")]
        API --> REDIS[("Redis 7<br/>会话态 + 验证码 + 频控")]
    end

    subgraph RAG["金融智库与知识图谱"]
        API --> BRIDGE["智库桥接层<br/>SSE 代理 + 0-Token 知识图谱"]
        BRIDGE --> LG["LangGraph RAG 引擎<br/>BGE + HyDE + MCP 联网 + RRF + Rerank"]
        LG --> MILVUS[("Milvus 向量库<br/>文档切片 + 抽取实体")]
    end
```

### 2. LangGraph 混合 RAG + MCP 联网状态流转

```mermaid
flowchart TD
    Q["用户金融文档提问 (SSE)"] --> ROUTE{"权限与缓存路由"}
    ROUTE -->|"访客 / 命中高频 FAQ"| FAQ["0-Token 极速直达<br/>返回预验证结论 + 原文引用"]
    ROUTE -->|"管理员实时推理"| ENT["Node 1: 主体识别与改写"]
    ENT --> PAR_V["Node 2a: BGE 稠密向量召回<br/>(Milvus Chunks + Entities)"]
    ENT --> PAR_H["Node 2b: HyDE 假设文档召回"]
    ENT -->|"enable_web_search = true"| PAR_M["Node 2c: MCP 实时联网检索<br/>(失败自动用清洗原问重试)"]
    PAR_V --> RRF["Node 3: RRF 多路倒排融合"]
    PAR_H --> RRF
    PAR_M --> RRF
    RRF --> RERANK["Node 4: 交叉重排 + MCP 召回保底<br/>(开启联网时保底保留 >=2 条高相关外部资料)"]
    RERANK --> GEN["Node 5: 金融专业回答 SSE 流式生成<br/>附带百分制相关度与外链溯源卡片"]
```

---

## 量化评测与安全护栏验证（可一键本地复现）

仓库内置完整可运行的黄金测试集 [eval/golden_queries.json](eval/golden_queries.json)、评测脚本 [eval/run_benchmark.py](eval/run_benchmark.py) 与安全单测 [tests/test_security_and_compiler.py](tests/test_security_and_compiler.py)，**无需连接私有数据库或消耗大模型 Token 即可在本地 1 秒复现**（完整实测报告见 [eval/BENCHMARK_REPORT.md](eval/BENCHMARK_REPORT.md)）：

| 评测维度 | 覆盖场景 | 实测通过率 | 关键实测指标 / 工程结论 |
| :--- | :--- | :---: | :--- |
| **黄金金融语义基准集 (`eval/`)** | 10 道核心信贷/风控/财富指标 + 2 道闲聊/模糊澄清拦截 | **12 / 12 (100.0%)** | 离线语义规划 + MySQL/SQLite 双语法编译均耗 **`0.12 ms`**；线上 MySQL 实跑 FAQ 端到端 **`~67 ms`** |
| **只读 SQL 沙箱安全护栏** | 合法 `SELECT/CTE` vs `DROP/DELETE/UPDATE/INSERT/多语句/SLEEP/OUTFILE/LOAD_FILE/mysql.user` | **12 / 12 (100.0%)** | 恶意写操作、堆叠注入、时间盲注与文件外泄 **100% 前置拦截**，叠加底层 `START TRANSACTION READ ONLY` 双保险 |
| **敏感字段动态 PII 脱敏** | 手机号、身份证号、银行卡号、客户姓名、邮箱、交易账号 | **6 / 6 (100.0%)** | 6 类金融 PII 字段均按规则精准掩码，原始明文零泄漏 |
| **MySQL 治理库方言适配** | `INSERT OR IGNORE` 与标量 `MAX(a,b)` → MySQL `INSERT IGNORE` + `GREATEST(a,b)` | **1 / 1 (100.0%)** | 全量 4 个中台定时任务（含 `faq_hot_refresh` / `benchmark_eval_suite`）在 MySQL 8.0 零报错运行 |
| **全链路端到端回归（线上实测）** | 鉴权、ChatBI、中台治理 8 模块、RAG 双路/MCP 三路、知识图谱 | **41 / 41 (100.0%)** | 关闭 MCP 稳定召回 5 条本地切片；开启 MCP 稳定保底 **3 本地 + 2 MCP 联网资料（带外链）** |

```bash
# 1. 运行离线黄金基准评测并自动刷新 eval/BENCHMARK_REPORT.md
python eval/run_benchmark.py

# 2. 运行 SQL 护栏、编译器与脱敏单元测试（兼容 pytest）
python -m unittest discover -s tests -v
```

---

## 核心界面实拍预览

### 1. 语义层智能问数工作台（`67ms` 极速出数）
自然语言提问直接编译为受控只读 SQL，附带统计口径标签、KPI 卡片、SQL 与血缘溯源、CSV 导出及经营洞察总结。

<img src="docs/assets/01_chatbi_workspace.png" alt="智能问数工作台" width="960" />

### 2. 金融智库知识图谱（Milvus 实时实体 + 跨文档概念网）
0-Token 融合 Milvus 实体/切片集合与 MySQL `finance_gov` 知识组台账，点击任意概念（如「现金流」）即可下钻跨文档提及次数与真实原文摘录。

<img src="docs/assets/02_knowledge_graph.png" alt="金融智库知识图谱" width="960" />

### 3. 中台治理 · MySQL 数据血缘星图与拓扑
直观展示 **RBAC 权限组**、**MySQL 物理表** 与 **金融语义指标** 之间的外键及计算依赖，点击表节点（如 `loan_contract`）查看上下游引用清单与实时行数。

<img src="docs/assets/03_data_lineage.png" alt="MySQL 血缘星图" width="960" />

### 4. 只读 SQL 沙箱 + 动态脱敏 + MySQL EXPLAIN 诊断
在 `START TRANSACTION READ ONLY` 只读事务下运行自定义分析 SQL，自动给出执行计划健康分（如 `70/100`）、全表扫描优化建议，并实时执行敏感字段脱敏。

<img src="docs/assets/04_sql_sandbox.png" alt="SQL 沙箱与 EXPLAIN 诊断" width="960" />

---

## 3 分钟快速启动（Docker Compose）

### 0. 一键生成学习/演示用金融模拟数据（SQLite & MySQL 均支持）

仓库内置零依赖的纯合成脱敏造数脚本 [`scripts/seed_demo_data.py`](scripts/seed_demo_data.py) 与元数据字典 [`backend/data/metadata.json`](backend/data/metadata.json)，1 秒即可生成 **29 张金融业务表 + ~3,000 条虚拟数据**（覆盖全部 38 个语义指标、90 天趋势快照与 5 个 SQL 沙箱预设，100% 脱敏且无需私有库）：

```bash
# 生成 SQLite 本地演示库（backend/data/demo_finance.sqlite3）
python scripts/seed_demo_data.py

# 如使用 MySQL 8.0 / Docker Compose，可额外导出标准建表与插入 SQL
python scripts/seed_demo_data.py --export-mysql backend/data/demo_finance_mysql.sql
```

### 1. 克隆项目并配置环境变量

```bash
git clone https://github.com/SwampertR/hanyue-insight.git
cd hanyue-insight
cp .env.example .env
```

编辑 `.env`，填入你自己的数据库密码和 OpenAI 兼容大模型配置（`LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL`，兼容 DeepSeek、通义千问、OpenAI、vLLM、OneAPI 等）。
> **安全提示：** `.env` 已写入 `.gitignore`，仓库内不含任何真实密钥、生产密码或内部服务器地址。

### 2. 一键构建并启动服务

```bash
docker compose up -d --build
```

- **前端工作台：** `http://localhost:3000`
- **后端 API 与 Swagger 文档：** `http://localhost:8010/docs`
- **健康检查接口：** `http://localhost:8010/health`

### 3. 初始化管理员账号

```bash
docker exec -it hanyue-backend python -m app.auth create-admin admin
```

<details>
<summary>展开查看本地开发模式（Python + Vite，无需 Docker）</summary>

```bash
# 后端（FastAPI，支持零配置 SQLite 演示模式）
cd backend
python -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt
export DATA_BACKEND=sqlite
export REDIS_URL=redis://127.0.0.1:6379/0
export AUTH_COOKIE_SECURE=0
uvicorn app.main:app --reload --port 8010

# 前端（React 18 + Vite）
cd web
npm install
npm run dev
```

</details>

---

## 工程分层与目录结构

| 逻辑分层 | 对应目录 / 核心模块 | 职责说明 |
| :--- | :--- | :--- |
| **接入网关与鉴权层** | `backend/app/main.py`, `auth.py`, `captcha_image.py` | FastAPI 入口、SSE 推送、图形验证码、scrypt 口令与 Redis 会话态 RBAC |
| **语义问数编译层** | `backend/app/catalog.py`, `planner.py`, `compiler.py`, `simulation.py` | 金融指标/维度语义目录、0-Token FAQ + LLM 规划、防注入确定性 SQL 编译器 |
| **中台治理与安全层** | `backend/app/governance.py`, `governance_ext.py` | YAML 语义层热部署与回滚、血缘星图、只读 SQL 沙箱 + EXPLAIN 评分、动态脱敏、定时调度 |
| **RAG 与知识图谱桥接层** | `backend/app/knowledge_bridge.py` | LangGraph SSE 代理、MCP 联网开关控制、Milvus 实体/切片 0-Token 知识图谱构建 |
| **存储与配置适配层** | `backend/app/settings.py`, `database.py`, `gov_mysql.py` | 纯环境变量配置、MySQL 只读执行防线、`finance_gov` 治理持久化适配 |
| **评测与单测保障层** | `eval/`, `tests/` | 12 题黄金金融基准集、SQL 注入/脱敏/方言自动化测试与可复现评测报告 |
| **前端工作台层** | `web/src/workspace/`, `web/src/admin/` | 智能问数、金融智库、力导向知识图谱、血缘拓扑、SQL 沙箱与审计看板 |

---

## 技术栈

- **后端：** Python 3.11、FastAPI、Pydantic v2、PyMySQL、Redis、PyYAML、HTTPX
- **前端：** React 18、TypeScript、Vite、ECharts 5、Lucide Icons
- **AI 与数据：** OpenAI 兼容语义规划、LangGraph SSE 编排、Milvus 向量库、BGE + HyDE + MCP 联网 + RRF/Rerank
- **安全与运维：** Scrypt 哈希、Redis 会话与限流、`START TRANSACTION READ ONLY`、MySQL `EXPLAIN` 诊断、动态 PII 脱敏、Docker Compose

---

## 支持与开源协议

如果 **越界问数（Hanyue Insight）** 对你的 ChatBI、数据中台治理或金融 RAG 工程落地有帮助，欢迎点一颗 **Star** 支持！也欢迎提交 Issue 与 Pull Request。

本项目基于 [MIT License](LICENSE) 开源。
