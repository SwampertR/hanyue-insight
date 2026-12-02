import type { Answer } from '../types';

/**
 * Finance demo dataset · 越界问数 金融业务演示数据集（仅在访客演示模式或手动切换演示库时使用）
 * 表名、字段与指标口径完全对齐后端 app/catalog.py 金融语义层。
 * 覆盖：信贷风控（逾期率）、信贷定价（加权平均年利率）、理财资产（AUM）、交易与催收。
 */

export interface DemoScenario {
  id: 'overdue' | 'rate' | 'wealth' | 'tx';
  question: string;
  short: string;
  tag: string;
  icon: 'shield' | 'percent' | 'landmark' | 'activity';
  meta: string;
  keywords: [string, number][];
  answer: Answer;
}

const branches = [
  { name: '上海分行', outstanding: 4820, overdueRate: 1.42, contracts: 1842, deltaBp: -18 },
  { name: '北京分行', outstanding: 4510, overdueRate: 1.56, contracts: 1715, deltaBp: -11 },
  { name: '深圳分行', outstanding: 3980, overdueRate: 1.88, contracts: 1590, deltaBp: 14 },
  { name: '杭州分行', outstanding: 3420, overdueRate: 1.31, contracts: 1384, deltaBp: -22 },
  { name: '广州分行', outstanding: 3190, overdueRate: 2.34, contracts: 1296, deltaBp: 36 },
  { name: '成都分行', outstanding: 2740, overdueRate: 1.79, contracts: 1120, deltaBp: 6 },
];

const OVERDUE: DemoScenario = {
  id: 'overdue',
  question: '当前金额逾期率是多少',
  short: '金额逾期率与分机构监控',
  tag: '信贷风控',
  icon: 'shield',
  meta: '6 家重点分行 · 存量快照',
  keywords: [['逾期', 4], ['不良', 3], ['资产质量', 3], ['风控', 2], ['风险', 2], ['M1', 2]],
  answer: {
    source: 'demo',
    title: '当前金额逾期率 · 分机构资产质量',
    tags: ['金融演示库', '截至 2026-11-28（北京时间）', '全行在贷本金', 'CNY'],
    trace: {
      tables: ['loan_contract', 'overdue_record', 'repayment_allocation', 'dim_branch'],
      lineage: ['loan_contract', 'overdue_record', 'repayment_allocation', 'dim_branch'],
      elapsedMs: 1124,
      rows: 6,
      parser: 'semantic',
      sql: `WITH op AS (
  SELECT o.contract_id, o.currency_code,
         SUM(GREATEST(o.overdue_principal_amount - COALESCE(ap.paid_principal, 0), 0)) AS overdue_principal
  FROM overdue_record AS o
  LEFT JOIN (
    SELECT a.bill_id, a.currency_code, SUM(a.principal_amount) AS paid_principal
    FROM repayment_allocation AS a
    JOIN repayment_record AS r ON r.id = a.repayment_id
    WHERE r.repayment_status IN ('success', 'reversed')
    GROUP BY a.bill_id, a.currency_code
  ) AS ap ON ap.bill_id = o.bill_id AND ap.currency_code = o.currency_code
  WHERE o.overdue_status IN ('active', 'partially_settled')
  GROUP BY o.contract_id, o.currency_code
)
SELECT
  b.branch_name,
  ROUND(SUM(l.outstanding_principal_amount) / 10000, 1) AS outstanding_wan,
  ROUND(100.0 * COALESCE(SUM(LEAST(op.overdue_principal, l.outstanding_principal_amount)), 0)
        / NULLIF(SUM(l.outstanding_principal_amount), 0), 2) AS overdue_principal_rate,
  COUNT(DISTINCT l.id) AS active_contracts
FROM loan_contract AS l
JOIN customer AS c ON c.id = l.customer_id
JOIN dim_branch AS b ON b.id = c.branch_id
LEFT JOIN op ON op.contract_id = l.id AND op.currency_code = l.currency_code
WHERE l.contract_status IN ('disbursed', 'repaying', 'overdue')
  AND l.outstanding_principal_amount > 0
  AND l.currency_code = 'CNY'
GROUP BY b.branch_name
ORDER BY outstanding_wan DESC;`,
    },
    kpis: [
      { label: '全行金额逾期率', value: '1.70', unit: '%', delta: { text: '-8bp', dir: 'down', good: true }, trend: [1.92, 1.88, 1.84, 1.81, 1.78, 1.70], hint: '较上月末' },
      { label: '在贷未偿本金', value: '2.27', unit: '亿元', delta: { text: '+4.8%', dir: 'up', good: true }, trend: [2.01, 2.07, 2.11, 2.15, 2.16, 2.27], hint: 'CNY 存量' },
      { label: '逾期未偿本金', value: '385.4', unit: '万元', delta: { text: '-1.9%', dir: 'down', good: true }, trend: [412, 405, 401, 398, 393, 385], hint: '已封顶口径' },
      { label: '有效在贷合同', value: '8,947', unit: '笔', delta: { text: '+3.2%', dir: 'up', good: true }, trend: [8310, 8450, 8560, 8620, 8670, 8947], hint: '不含结清/核销' },
    ],
    chart: {
      preferred: 'bar',
      categories: branches.map((b) => b.name),
      series: [
        { name: '在贷未偿本金', unit: '万元', axis: 0, data: branches.map((b) => b.outstanding) },
        { name: '金额逾期率', unit: '%', axis: 1, lock: 'line', data: branches.map((b) => b.overdueRate) },
      ],
    },
    table: {
      columns: [
        { key: 'branch', label: '所属分行' },
        { key: 'outstanding', label: '在贷本金（万元）', numeric: true },
        { key: 'rate', label: '金额逾期率（%）', numeric: true },
        { key: 'delta', label: '较上月末', numeric: true, tone: 'inverse' },
        { key: 'contracts', label: '在贷合同数', numeric: true },
        { key: 'status', label: '风控判定', tone: 'status' },
      ],
      rows: branches.map((b) => ({
        branch: b.name,
        outstanding: b.outstanding,
        rate: b.overdueRate,
        delta: (b.deltaBp > 0 ? '+' : '') + b.deltaBp + 'bp',
        contracts: b.contracts,
        status: b.overdueRate >= 2.0 ? '预警关注（下滑）' : '稳健',
      })),
    },
    insights: [
      '全行当前金额逾期率 **1.70%**，较上月末下降 **8bp**，整体资产质量处于稳健区间。',
      '**杭州分行（1.31%）**与**上海分行（1.42%）**资产质量最优，较上月末分别压降 **22bp** 与 **18bp**。',
      '**广州分行**金额逾期率升至 **2.34%**（+36bp），超过 **2.00%** 内部预警线，建议联动催收团队重点排查 M1–M2 迁徙率。',
      '口径说明：已到期未偿本金 ÷ 全部在贷未偿本金；单笔合同逾期本金超未偿本金时按未偿本金封顶。',
    ],
    warnings: ['当前展示为金融演示库样本数据；登录真实账号后将直连生产库 MySQL 实时计算。'],
    followups: [
      { label: '查看当前在贷加权平均年利率与产品定价', question: '当前在贷加权平均年利率是多少' },
      { label: '查看当前理财持仓规模（AUM）分布', question: '当前理财持仓规模是多少' },
      { label: '查看最近三个月交易金额与催收回收率变化', question: '最近三个月交易金额变化情况' },
    ],
    exportable: true,
    fileName: 'LOAN_OVERDUE_PRINCIPAL_RATE',
  },
};

const loanProducts = [
  { name: '小微经营快贷', principal: 6420, rate: 5.85, approval: 74.2, bps: -12 },
  { name: '个人消费信用贷', principal: 5180, rate: 7.42, approval: 68.5, bps: 15 },
  { name: '个人住房按揭贷', principal: 4960, rate: 3.65, approval: 86.4, bps: -25 },
  { name: '科创企业流资贷', principal: 3240, rate: 4.92, approval: 79.1, bps: -8 },
  { name: '供应链票据融', principal: 1920, rate: 4.38, approval: 88.7, bps: -5 },
  { name: '汽车分期专项贷', principal: 940, rate: 6.18, approval: 81.3, bps: 9 },
];

const RATE: DemoScenario = {
  id: 'rate',
  question: '当前在贷加权平均年利率是多少',
  short: '在贷加权平均年利率',
  tag: '信贷定价',
  icon: 'percent',
  meta: '6 大信贷产品 · 本金加权',
  keywords: [['利率', 4], ['年利率', 4], ['加权', 3], ['定价', 3], ['信贷', 2], ['放款', 2], ['贷款', 2]],
  answer: {
    source: 'demo',
    title: '当前在贷加权平均年利率 · 按产品结构',
    tags: ['金融演示库', '截至 2026-11-28', 'Σ(年利率×在贷本金) ÷ Σ在贷本金', 'CNY'],
    trace: {
      tables: ['loan_contract', 'loan_product', 'loan_application'],
      lineage: ['loan_contract', 'loan_product', 'loan_application', 'dim_branch'],
      elapsedMs: 1296,
      rows: 6,
      parser: 'semantic',
      sql: `SELECT
  p.product_name,
  ROUND(SUM(l.outstanding_principal_amount) / 10000, 1) AS principal_wan,
  ROUND(100.0 * SUM(l.annual_interest_rate * l.outstanding_principal_amount)
        / NULLIF(SUM(l.outstanding_principal_amount), 0), 2) AS weighted_annual_rate
FROM loan_contract AS l
JOIN loan_product AS p ON p.id = l.product_id
WHERE l.contract_status IN ('disbursed', 'repaying', 'overdue')
  AND l.outstanding_principal_amount > 0
  AND l.currency_code = 'CNY'
GROUP BY p.product_name
ORDER BY principal_wan DESC;`,
    },
    kpis: [
      { label: '在贷加权平均年利率', value: '5.48', unit: '%', delta: { text: '-9bp', dir: 'down', good: false }, trend: [5.72, 5.68, 5.64, 5.60, 5.57, 5.48], hint: '较上月末' },
      { label: '本月新放款金额', value: '3,418.6', unit: '万元', delta: { text: '+11.4%', dir: 'up', good: true }, trend: [2680, 2810, 2940, 3010, 3068, 3419], hint: '环比上月' },
      { label: '贷款审批通过率', value: '77.4', unit: '%', delta: { text: '+1.6pp', dir: 'up', good: true }, trend: [74.1, 74.8, 75.2, 75.5, 75.8, 77.4], hint: '有结论口径' },
      { label: '高收益信用贷占比', value: '22.9', unit: '%', delta: { text: '+1.2pp', dir: 'up', good: true }, trend: [19.8, 20.4, 21.0, 21.3, 21.7, 22.9], hint: '占在贷本金' },
    ],
    chart: {
      preferred: 'bar',
      categories: loanProducts.map((p) => p.name),
      series: [
        { name: '在贷未偿本金', unit: '万元', axis: 0, data: loanProducts.map((p) => p.principal) },
        { name: '加权平均年利率', unit: '%', axis: 1, lock: 'line', data: loanProducts.map((p) => p.rate) },
      ],
    },
    table: {
      columns: [
        { key: 'product', label: '信贷产品' },
        { key: 'principal', label: '在贷本金（万元）', numeric: true },
        { key: 'rate', label: '加权年利率（%）', numeric: true },
        { key: 'bps', label: '较上月变动', numeric: true, tone: 'signed' },
        { key: 'approval', label: '审批通过率（%）', numeric: true },
      ],
      rows: loanProducts.map((p) => ({
        product: p.name,
        principal: p.principal,
        rate: p.rate,
        bps: (p.bps > 0 ? '+' : '') + p.bps + 'bp',
        approval: p.approval,
      })),
    },
    insights: [
      '全行在贷加权平均年利率 **5.48%**，较上月末小幅下行 **9bp**，主要受存量住房按揭利率重定价（**-25bp**）影响。',
      '**个人消费信用贷**定价 **7.42%** 居首且较上月提升 **+15bp**，有效对冲了按揭端息差收窄。',
      '**小微经营快贷**余额 **6,420 万元**占全行第一（**28.3%**），建议在风险可控前提下优化高信用等级客群的差异化定价。',
    ],
    warnings: ['当前展示为金融演示库样本数据；登录真实账号后将直连生产库 MySQL 实时计算。'],
    followups: [
      { label: '查看当前金额逾期率与各分行资产质量', question: '当前金额逾期率是多少' },
      { label: '查看当前理财持仓规模（AUM）分布', question: '当前理财持仓规模是多少' },
      { label: '查看最近三个月交易金额变化情况', question: '最近三个月交易金额变化情况' },
    ],
    exportable: true,
    fileName: 'LOAN_WEIGHTED_ANNUAL_RATE',
  },
};

const wealthLevels = [
  { level: 'R1 · 谨慎型', aum: 5840, purchase: 1420, redeem: 980, share: 32.6 },
  { level: 'R2 · 稳健型', aum: 7210, purchase: 2180, redeem: 1490, share: 40.3 },
  { level: 'R3 · 平衡型', aum: 3120, purchase: 960, redeem: 820, share: 17.4 },
  { level: 'R4 · 进取型', aum: 1290, purchase: 410, redeem: 495, share: 7.2 },
  { level: 'R5 · 激进型', aum: 445, purchase: 135, redeem: 162, share: 2.5 },
];

const WEALTH: DemoScenario = {
  id: 'wealth',
  question: '当前理财持仓规模是多少',
  short: '理财持仓规模（AUM）',
  tag: '财富管理',
  icon: 'landmark',
  meta: 'R1–R5 风险等级 · 持仓市值',
  keywords: [['理财', 4], ['aum', 4], ['持仓', 3], ['申购', 2], ['赎回', 2], ['财富', 3], ['产品', 2]],
  answer: {
    source: 'demo',
    title: '当前理财持仓规模（AUM）· 按产品风险等级',
    tags: ['金融演示库', '截至 2026-11-28', 'position_status = active', 'CNY'],
    trace: {
      tables: ['wealth_position', 'wealth_product', 'wealth_order', 'dim_risk_level'],
      lineage: ['wealth_position', 'wealth_order', 'wealth_product', 'dim_risk_level'],
      elapsedMs: 1084,
      rows: 5,
      parser: 'semantic',
      sql: `SELECT
  rl.risk_level_name,
  ROUND(SUM(w.market_value_amount) / 10000, 1) AS aum_wan,
  COUNT(DISTINCT w.id)                         AS position_cnt,
  COUNT(DISTINCT w.customer_id)                AS holder_cnt
FROM wealth_position AS w
JOIN wealth_product AS p ON p.id = w.product_id
JOIN dim_risk_level AS rl ON rl.id = p.risk_level_id
WHERE w.position_status = 'active'
  AND w.currency_code = 'CNY'
GROUP BY rl.risk_level_name
ORDER BY rl.risk_level_name ASC;`,
    },
    kpis: [
      { label: '理财持仓规模 (AUM)', value: '1.79', unit: '亿元', delta: { text: '+6.9%', dir: 'up', good: true }, trend: [1.54, 1.59, 1.63, 1.66, 1.68, 1.79], hint: '持仓市值汇总' },
      { label: '本月净申购额', value: '+1,158', unit: '万元', delta: { text: '+18.4%', dir: 'up', good: true }, trend: [620, 710, 840, 890, 978, 1158], hint: '申购 − 赎回' },
      { label: '有效持仓笔数', value: '12,640', unit: '笔', delta: { text: '+5.1%', dir: 'up', good: true }, trend: [11200, 11480, 11720, 11900, 12026, 12640] },
      { label: '稳健类 (R1+R2) 占比', value: '72.9', unit: '%', delta: { text: '+1.8pp', dir: 'up', good: true }, trend: [69.1, 69.8, 70.4, 70.9, 71.1, 72.9] },
    ],
    chart: {
      preferred: 'bar',
      categories: wealthLevels.map((w) => w.level),
      series: [
        { name: '持仓规模 AUM', unit: '万元', axis: 0, data: wealthLevels.map((w) => w.aum) },
        { name: '本月申购额', unit: '万元', axis: 0, data: wealthLevels.map((w) => w.purchase) },
        { name: '规模占比', unit: '%', axis: 1, lock: 'line', data: wealthLevels.map((w) => w.share) },
      ],
    },
    table: {
      columns: [
        { key: 'level', label: '产品风险等级' },
        { key: 'aum', label: '持仓规模（万元）', numeric: true },
        { key: 'purchase', label: '本月申购（万元）', numeric: true },
        { key: 'redeem', label: '本月赎回（万元）', numeric: true },
        { key: 'net', label: '本月净申购（万元）', numeric: true, tone: 'signed' },
        { key: 'share', label: 'AUM 占比', numeric: true },
      ],
      rows: wealthLevels.map((w) => {
        const net = w.purchase - w.redeem;
        return {
          level: w.level,
          aum: w.aum,
          purchase: w.purchase,
          redeem: w.redeem,
          net: (net >= 0 ? '+' : '') + net,
          share: w.share.toFixed(1) + '%',
        };
      }),
    },
    insights: [
      '全行有效理财持仓规模达 **1.79 亿元**（环比 **+6.9%**），本月净申购 **+1,158 万元**，资金持续净流入。',
      '**R2 稳健型**与 **R1 谨慎型**合计占比 **72.9%**，分别贡献 **+690 万元**与 **+440 万元**净申购，为增长主力。',
      '**R4 进取型（-85 万元）**与 **R5 激进型（-27 万元）**出现小幅净赎回，建议加强净值波动期客群陪伴与固收+承接。',
    ],
    warnings: ['当前展示为金融演示库样本数据；登录真实账号后将直连生产库 MySQL 实时计算。'],
    followups: [
      { label: '查看最近三个月交易金额变化情况', question: '最近三个月交易金额变化情况' },
      { label: '查看当前金额逾期率是多少', question: '当前金额逾期率是多少' },
      { label: '查看当前在贷加权平均年利率是多少', question: '当前在贷加权平均年利率是多少' },
    ],
    exportable: true,
    fileName: 'WEALTH_AUM',
  },
};

const months = [
  { month: '2026-06', txAmount: 8420, txCount: 41280, recovery: 61.4 },
  { month: '2026-07', txAmount: 8890, txCount: 43110, recovery: 62.8 },
  { month: '2026-08', txAmount: 9160, txCount: 44820, recovery: 63.5 },
  { month: '2026-09', txAmount: 9640, txCount: 47290, recovery: 64.9 },
  { month: '2026-10', txAmount: 10280, txCount: 49850, recovery: 66.2 },
  { month: '2026-11', txAmount: 11460, txCount: 54920, recovery: 68.7 },
];

const TX: DemoScenario = {
  id: 'tx',
  question: '最近三个月交易金额变化情况',
  short: '交易金额与催收回收趋势',
  tag: '交易与催收',
  icon: 'activity',
  meta: '近 6 个月月度走势 · CNY',
  keywords: [['交易', 4], ['成交', 2], ['趋势', 2], ['催收', 4], ['回收率', 4], ['客户', 2], ['账户', 2], ['余额', 2]],
  answer: {
    source: 'demo',
    title: '近 6 个月成功交易金额与催收回收率走势',
    tags: ['金融演示库', '2026-06 → 2026-11', 'transaction_status = success', 'CNY'],
    trace: {
      tables: ['account_transaction', 'collection_performance_daily', 'dim_channel'],
      lineage: ['account_transaction', 'bank_account', 'collection_performance_daily', 'dim_branch'],
      elapsedMs: 1412,
      rows: 6,
      parser: 'semantic',
      sql: `SELECT
  DATE_FORMAT(t.transaction_at, '%Y-%m')       AS stat_month,
  ROUND(SUM(t.transaction_amount) / 10000, 1)  AS tx_amount_wan,
  COUNT(DISTINCT t.id)                         AS tx_count
FROM account_transaction AS t
WHERE t.transaction_status = 'success'
  AND t.currency_code = 'CNY'
  AND t.transaction_at >= '2026-06-01'
GROUP BY stat_month
ORDER BY stat_month ASC;`,
    },
    kpis: [
      { label: '本月交易金额', value: '1.15', unit: '亿元', delta: { text: '+11.5%', dir: 'up', good: true }, trend: months.map((m) => m.txAmount), hint: '环比 10 月' },
      { label: '本月成功交易笔数', value: '54,920', unit: '笔', delta: { text: '+10.2%', dir: 'up', good: true }, trend: months.map((m) => m.txCount), hint: '环比 10 月' },
      { label: '催收回收率', value: '68.7', unit: '%', delta: { text: '+2.5pp', dir: 'up', good: true }, trend: months.map((m) => m.recovery), hint: 'SUM(回收)/SUM(分案)' },
      { label: '活跃客户规模', value: '38,420', unit: '户', delta: { text: '+4.3%', dir: 'up', good: true }, trend: [34100, 34900, 35600, 36200, 36840, 38420], hint: '正常及限制客户' },
    ],
    chart: {
      preferred: 'line',
      categories: months.map((m) => m.month),
      series: [
        { name: '交易金额', unit: '万元', axis: 0, data: months.map((m) => m.txAmount) },
        { name: '催收回收率', unit: '%', axis: 1, lock: 'line', data: months.map((m) => m.recovery) },
      ],
    },
    table: {
      columns: [
        { key: 'month', label: '月份' },
        { key: 'txAmount', label: '交易金额（万元）', numeric: true },
        { key: 'txCount', label: '成功交易笔数', numeric: true },
        { key: 'mom', label: '交易金额环比', numeric: true, tone: 'signed' },
        { key: 'recovery', label: '催收回收率（%）', numeric: true },
      ],
      rows: months.map((m, i) => {
        const prev = i > 0 ? months[i - 1].txAmount : null;
        const mom = prev ? (((m.txAmount - prev) / prev) * 100).toFixed(1) : null;
        return {
          month: m.month,
          txAmount: m.txAmount,
          txCount: m.txCount,
          mom: mom === null ? '—' : (Number(mom) >= 0 ? '+' : '') + mom + '%',
          recovery: m.recovery,
        };
      }),
    },
    insights: [
      '近 6 个月成功交易金额连续正增长，由 6 月 **8,420 万元**攀升至 11 月 **11,460 万元**（累计 **+36.1%**）。',
      '最近三个月（9–11 月）环比增速由 **+5.2%** 加快至 **+11.5%**，手机银行与对公网银渠道贡献主要增量。',
      '同期催收回收率稳步提升至 **68.7%**（较 6 月 **+7.3pp**），M1 早期电催触达效率改善显著。',
    ],
    warnings: ['成功交易毛额排除失败及已冲正原交易；当前为金融演示库样本，登录真实账号后可直连 MySQL 生产库。'],
    followups: [
      { label: '查看当前金额逾期率是多少', question: '当前金额逾期率是多少' },
      { label: '查看当前在贷加权平均年利率是多少', question: '当前在贷加权平均年利率是多少' },
      { label: '查看当前理财持仓规模是多少', question: '当前理财持仓规模是多少' },
    ],
    exportable: true,
    fileName: 'TRANSACTION_AMOUNT_TREND',
  },
};

export const DEMO_SCENARIOS: DemoScenario[] = [OVERDUE, RATE, WEALTH, TX];

/** Keyword scoring router (used only in guest demo mode or when user explicitly selects demo source). */
export function matchDemo(question: string): DemoScenario | null {
  const q = question.toLowerCase().replace(/\s+/g, '');
  let best: DemoScenario | null = null;
  let bestScore = 0;
  for (const scenario of DEMO_SCENARIOS) {
    if (q === scenario.question.toLowerCase().replace(/\s+/g, '')) return scenario;
    const score = scenario.keywords.reduce((sum, [word, weight]) => (q.includes(word.toLowerCase()) ? sum + weight : sum), 0);
    if (score > bestScore) {
      best = scenario;
      bestScore = score;
    }
  }
  return bestScore >= 2 ? best : null;
}

export const DEMO_METRICS = [
  { name: '金额逾期率', code: 'LOAN_OVERDUE_PRINCIPAL_RATE', unit: '%', desc: '已到期未偿本金 ÷ 全部在贷未偿本金，按合同未偿本金封顶。', scenario: OVERDUE.question },
  { name: '在贷加权平均年利率', code: 'LOAN_WEIGHTED_ANNUAL_RATE', unit: '%', desc: 'Σ(合同年利率 × 在贷未偿本金) ÷ Σ(在贷未偿本金)。', scenario: RATE.question },
  { name: '理财持仓规模 (AUM)', code: 'WEALTH_AUM', unit: '元', desc: '有效持仓市值 market_value_amount 汇总。', scenario: WEALTH.question },
  { name: '交易金额', code: 'TRANSACTION_AMOUNT', unit: '元', desc: '成功交易毛额，排除失败及已冲正原交易。', scenario: TX.question },
  { name: '催收回收率', code: 'COLLECTION_RECOVERY_RATE', unit: '%', desc: 'SUM(回收金额) ÷ SUM(分案金额) × 100。', scenario: TX.question },
  { name: '贷款审批通过率', code: 'LOAN_APPROVAL_RATE', unit: '%', desc: '审批通过数 ÷（通过数 + 拒绝数）× 100。', scenario: RATE.question },
];

export const DEMO_TABLES = [
  { name: 'customer', description: '客户主档表', documentation: 'id · customer_type (personal/enterprise) · customer_status · branch_id · register_channel_id · risk_level_id · opened_at' },
  { name: 'bank_account', description: '银行账户表', documentation: 'id · customer_id · account_type · account_status · balance_amount · frozen_amount · currency_code · branch_id' },
  { name: 'account_transaction', description: '账户交易流水表', documentation: 'id · from_account_id · to_account_id · customer_id · transaction_type · transaction_amount · transaction_status · transaction_at' },
  { name: 'wealth_position', description: '理财有效持仓表', documentation: 'id · customer_id · account_id · product_id · market_value_amount · position_status · currency_code' },
  { name: 'loan_contract', description: '贷款合同表', documentation: 'id · customer_id · product_id · contract_status · annual_interest_rate · outstanding_principal_amount · disbursed_at' },
  { name: 'overdue_record', description: '贷款逾期记录表', documentation: 'id · contract_id · bill_id · overdue_level (m1/m2/m3/m4_plus) · overdue_principal_amount · outstanding_amount · overdue_status' },
  { name: 'collection_performance_daily', description: '催收日绩效事实表', documentation: 'stat_date · branch_id · collector_id · collection_stage · assigned_amount · recovered_amount · currency_code' },
  { name: 'dim_branch', description: '组织机构维度表', documentation: 'id · branch_name · branch_level · parent_id（支持逐级上卷至分行）' },
];
