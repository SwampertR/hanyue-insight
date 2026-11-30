"""Versioned, reviewed finance semantics. User/model text never becomes SQL."""
from dataclasses import dataclass, field, replace


@dataclass(frozen=True)
class Metric:
    code: str
    name: str
    aliases: tuple[str, ...]
    source: str
    expression: str
    time: str
    unit: str = '笔'
    where: str = '1=1'
    currency: str | None = None
    snapshot: bool = False
    dimensions: dict[str, str] = field(default_factory=dict)
    note: str = ''


CUSTOMER = {'branch': 'b.branch_name', 'channel': 'ch.channel_name', 'customer_type': 'c.customer_type', 'risk_level': 'rl.risk_level_name'}
COMMON = {'branch': 'b.branch_name', 'channel': 'ch.channel_name', 'customer_type': 'c.customer_type'}
C = 'customer c JOIN dim_branch b ON b.id=c.branch_id JOIN dim_channel ch ON ch.id=c.register_channel_id JOIN dim_risk_level rl ON rl.id=c.risk_level_id'
A = 'bank_account a JOIN customer c ON c.id=a.customer_id JOIN dim_branch b ON b.id=a.branch_id JOIN dim_channel ch ON ch.id=a.open_channel_id'
T = 'account_transaction t JOIN bank_account a ON a.id=COALESCE(t.from_account_id,t.to_account_id) JOIN customer c ON c.id=t.customer_id JOIN dim_branch b ON b.id=a.branch_id JOIN dim_channel ch ON ch.id=t.channel_id'
W = 'wealth_order w JOIN bank_account a ON a.id=w.account_id JOIN customer c ON c.id=w.customer_id JOIN dim_branch b ON b.id=a.branch_id JOIN dim_channel ch ON ch.id=w.channel_id JOIN wealth_product p ON p.id=w.product_id JOIN dim_risk_level rl ON rl.id=p.risk_level_id'
P = 'wealth_position w JOIN bank_account a ON a.id=w.account_id JOIN customer c ON c.id=w.customer_id JOIN dim_branch b ON b.id=a.branch_id JOIN dim_channel ch ON ch.id=a.open_channel_id JOIN wealth_product p ON p.id=w.product_id JOIN dim_risk_level rl ON rl.id=p.risk_level_id'
L = 'loan_application l JOIN customer c ON c.id=l.customer_id JOIN dim_branch b ON b.id=c.branch_id JOIN dim_channel ch ON ch.id=l.channel_id JOIN loan_product p ON p.id=l.product_id'
LC = 'loan_contract l JOIN customer c ON c.id=l.customer_id JOIN bank_account a ON a.id=l.repayment_account_id JOIN dim_branch b ON b.id=a.branch_id JOIN dim_channel ch ON ch.id=a.open_channel_id JOIN loan_product p ON p.id=l.product_id'
D = 'loan_disbursement d JOIN loan_contract l ON l.id=d.contract_id JOIN customer c ON c.id=l.customer_id JOIN bank_account a ON a.id=d.account_id JOIN dim_branch b ON b.id=a.branch_id JOIN account_transaction t ON t.id=d.transaction_id JOIN dim_channel ch ON ch.id=t.channel_id JOIN loan_product p ON p.id=l.product_id'
R = 'repayment_record r JOIN customer c ON c.id=r.customer_id JOIN bank_account a ON a.id=r.account_id JOIN dim_branch b ON b.id=a.branch_id JOIN account_transaction t ON t.id=r.transaction_id JOIN dim_channel ch ON ch.id=t.channel_id'
O = 'overdue_record o JOIN customer c ON c.id=o.customer_id JOIN loan_contract l ON l.id=o.contract_id JOIN bank_account a ON a.id=l.repayment_account_id JOIN dim_branch b ON b.id=c.branch_id JOIN dim_channel ch ON ch.id=a.open_channel_id'
E = 'risk_event e JOIN customer c ON c.id=e.customer_id JOIN dim_branch b ON b.id=c.branch_id JOIN dim_channel ch ON ch.id=c.register_channel_id JOIN dim_risk_level rl ON rl.id=e.risk_level_id'
COL = 'collection_performance_daily f JOIN dim_branch b ON b.id=f.branch_id JOIN dim_employee emp ON emp.id=f.collector_id'
WD = dict(COMMON, product='p.product_name', product_type='p.product_type', risk_level='rl.risk_level_name')
LD = dict(COMMON, product='p.product_name', loan_type='p.loan_type', status='l.application_status')
CD = {'branch': 'b.branch_name', 'collector': 'emp.employee_no', 'collection_stage': 'f.collection_stage'}
METRICS: dict[str, Metric] = {}


def add(code, name, aliases, source, expression, time, **kw):
    METRICS[code] = Metric(code, name, tuple(aliases.split('|')), source, expression, time, **kw)


add('CUSTOMER_NEW_COUNT','新增客户数','新增用户|新客户|新用户|客户新增',C,'COUNT(DISTINCT c.id)','c.opened_at',unit='户',dimensions=CUSTOMER)
add('CUSTOMER_COUNT','客户数','用户数|客户分布|客户数量|个人客户|企业客户',C,'COUNT(DISTINCT c.id)','c.opened_at',unit='户',snapshot=True,dimensions=CUSTOMER)
add('CUSTOMER_ACTIVE_COUNT','活跃客户数','活跃用户',C,'COUNT(DISTINCT c.id)','c.opened_at',unit='户',where="c.customer_status IN ('normal','active','restricted')",snapshot=True,dimensions=CUSTOMER,note='沿用老师经营口径：正常或限制客户；不是最近登录或交易活跃度。兼容文档 active 与生成器 normal。')
add('ACCOUNT_ACTIVE_COUNT','正常账户数','有效账户',A,'COUNT(DISTINCT a.id)','a.opened_at',unit='户',where="a.account_status IN ('normal','active')",snapshot=True,dimensions=dict(COMMON,product_type='a.account_type'))
add('ACCOUNT_NEW_COUNT','新增账户数','开户数|开户数量|新增账户',A,'COUNT(DISTINCT a.id)','a.opened_at',unit='户',dimensions=COMMON)
add('ACCOUNT_BALANCE','账户余额','存款余额',A,'SUM(a.balance_amount)','a.opened_at',unit='元',currency='a.currency_code',snapshot=True,dimensions=COMMON)
add('ACCOUNT_FROZEN','冻结金额','冻结余额',A,'SUM(a.frozen_amount)','a.opened_at',unit='元',currency='a.currency_code',snapshot=True,dimensions=COMMON)
add('TRANSACTION_AMOUNT','交易金额','交易额|成交金额',T,'SUM(t.transaction_amount)','t.transaction_at',unit='元',currency='t.currency_code',where="t.transaction_status='success'",dimensions=dict(COMMON,transaction_type='t.transaction_type'),note='成功交易毛额，排除失败及已冲正原交易；不等于净资金流入。同笔转账只计一次，以付款账户优先归属机构。')
add('TRANSACTION_COUNT','交易笔数','交易次数|交易数量',T,'COUNT(DISTINCT t.id)','t.transaction_at',where="t.transaction_status='success'",dimensions=COMMON)
add('TRANSACTION_FAILED_COUNT','失败交易笔数','失败交易|交易失败',T,'COUNT(DISTINCT t.id)','t.transaction_at',where="t.transaction_status='failed'",dimensions=COMMON)
add('WEALTH_AUM','理财持仓规模','AUM|理财规模|持仓规模',P,'SUM(w.market_value_amount)','w.created_at',unit='元',currency='w.currency_code',where="w.position_status='active'",snapshot=True,dimensions=WD,note='使用实际字段 market_value_amount（持仓市值），不是种子口径中的不存在字段 current_amount。')
add('WEALTH_POSITION_COUNT','理财持仓数','持仓数',P,'COUNT(DISTINCT w.id)','w.created_at',where="w.position_status='active'",snapshot=True,dimensions=WD)
add('WEALTH_ORDER_AMOUNT','理财订单金额','理财销量',W,'SUM(w.confirmed_amount)','w.confirmed_at',unit='元',currency='w.currency_code',where="w.order_status='confirmed'",dimensions=WD,note='确认金额；同时包含申购和赎回。查询销量建议明确申购金额。')
add('WEALTH_PURCHASE_AMOUNT','理财申购金额','申购金额|理财销售额',W,'SUM(w.confirmed_amount)','w.confirmed_at',unit='元',currency='w.currency_code',where="w.order_status='confirmed' AND w.order_type='purchase'",dimensions=WD)
add('WEALTH_REDEEM_AMOUNT','理财赎回金额','赎回金额',W,'SUM(w.confirmed_amount)','w.confirmed_at',unit='元',currency='w.currency_code',where="w.order_status='confirmed' AND w.order_type='redeem'",dimensions=WD)
add('LOAN_APPLICATION_COUNT','贷款申请数','申贷数|贷款申请|贷款产品申请',L,'COUNT(DISTINCT l.id)','l.submitted_at',dimensions=LD,note='按提交时间统计，含已提交后撤回的申请。')
add('LOAN_APPROVAL_RATE','贷款审批通过率','审批通过率|贷款通过率',L,"100.0*SUM(CASE WHEN l.application_status='approved' THEN 1 ELSE 0 END)/NULLIF(SUM(CASE WHEN l.application_status IN ('approved','rejected') THEN 1 ELSE 0 END),0)",'l.submitted_at',unit='%',dimensions=LD,note='按提交日归属，分母为已有明确审批结论的申请数（通过+拒绝），排除待审批、取消、过期；分母为零返回空值。')
add('LOAN_DISBURSE_AMOUNT','放款金额','放款额',D,'SUM(d.disbursement_amount)','d.disbursed_at',unit='元',currency='d.currency_code',where="d.disbursement_status='success'",dimensions=dict(COMMON,product='p.product_name',loan_type='p.loan_type'))
add('LOAN_OUTSTANDING_AMOUNT','贷款余额','剩余本金|未还本金',LC,'SUM(l.outstanding_principal_amount)','l.disbursed_at',unit='元',currency='l.currency_code',snapshot=True,dimensions=dict(COMMON,product='p.product_name',loan_type='p.loan_type',status='l.contract_status'),note='当前剩余本金，不含尚未放款额度，不把本金重复加到还款计划。')
ACTIVE_PRINCIPAL = "l.contract_status IN ('disbursed','repaying','overdue') AND l.outstanding_principal_amount > 0"
LOAN_RATIO_DIMENSIONS = dict(COMMON, product='p.product_name', loan_type='p.loan_type')
PRINCIPAL_ALLOCATION = """
    LEFT JOIN (
        SELECT a.bill_id, a.currency_code, SUM(CASE WHEN r.repayment_type = 'reversal'
                 THEN -a.principal_amount ELSE a.principal_amount END) AS paid_principal
        FROM repayment_allocation a JOIN repayment_record r ON r.id = a.repayment_id
        WHERE r.repayment_status IN ('success','reversed')
        GROUP BY a.bill_id, a.currency_code
    ) ap ON ap.bill_id = o.bill_id AND ap.currency_code = o.currency_code
"""
OVERDUE_PRINCIPAL = """
    SELECT o.contract_id, o.currency_code,
        SUM(CASE WHEN o.overdue_principal_amount > COALESCE(ap.paid_principal, 0)
                 THEN o.overdue_principal_amount - COALESCE(ap.paid_principal, 0) ELSE 0 END) AS principal,
        SUM(CASE WHEN COALESCE(o.reduced_amount, 0) > 0 OR COALESCE(o.written_off_amount, 0) > 0
                   OR COALESCE(o.restructured_amount, 0) > 0
                   OR (COALESCE(o.paid_amount, 0) > 0 AND ap.bill_id IS NULL)
                 THEN 1 ELSE 0 END) AS unresolved
    FROM overdue_record o
""" + PRINCIPAL_ALLOCATION + """
    WHERE o.overdue_status IN ('active','partially_settled')
      AND o.overdue_start_date < ?
    GROUP BY o.contract_id, o.currency_code
"""
OVERDUE_PORTFOLIO = LC + ' LEFT JOIN (' + OVERDUE_PRINCIPAL + ') op ON op.contract_id=l.id AND op.currency_code=l.currency_code'
OVERDUE_PRINCIPAL_CAPPED = 'CASE WHEN op.principal > l.outstanding_principal_amount THEN l.outstanding_principal_amount ELSE COALESCE(op.principal,0) END'
add('LOAN_OVERDUE_PRINCIPAL_RATE','金额逾期率','逾期率|本金逾期率',OVERDUE_PORTFOLIO,
    'CASE WHEN COALESCE(SUM(op.unresolved),0)>0 THEN NULL ELSE 100.0*COALESCE(SUM(' + OVERDUE_PRINCIPAL_CAPPED + '),0)/NULLIF(SUM(l.outstanding_principal_amount),0) END',
    'l.disbursed_at',unit='%',currency='l.currency_code',snapshot=True,where=ACTIVE_PRINCIPAL,
    dimensions=LOAN_RATIO_DIMENSIONS,note='已到期未偿本金 ÷ 全部在贷未偿本金。源账逾期本金超出合同未偿本金时，按合同未偿本金封顶并显示估算标记。')
add('LOAN_WEIGHTED_ANNUAL_RATE','当前在贷加权平均年利率','加权平均率|贷款加权平均利率|加权平均年利率',LC,
    '100.0*SUM(l.annual_interest_rate*l.outstanding_principal_amount)/NULLIF(SUM(l.outstanding_principal_amount),0)',
    'l.disbursed_at',unit='%',currency='l.currency_code',snapshot=True,where=ACTIVE_PRINCIPAL,
    dimensions=LOAN_RATIO_DIMENSIONS,note='Σ(合同年利率 × 在贷未偿本金) ÷ Σ(在贷未偿本金)，按同一币种计算。')
add('LOAN_CONTRACT_ACTIVE_COUNT','有效贷款合同数','有效合同数',LC,'COUNT(DISTINCT l.id)','l.disbursed_at',where="l.contract_status IN ('disbursed','repaying','overdue')",snapshot=True,dimensions=dict(COMMON,loan_type='p.loan_type',status='l.contract_status'),note='已放款且未结清合同，排除 settled、written_off、cancelled。')
add('REPAYMENT_AMOUNT','还款金额','还款额',R,"SUM(CASE WHEN r.repayment_type='reversal' THEN -r.repayment_amount ELSE r.repayment_amount END)",'r.repaid_at',unit='元',currency='r.currency_code',where="r.repayment_status IN ('success','reversed')",dimensions=dict(COMMON,status='r.repayment_status'),note='按成功入账时间：原入账（含后续标记 reversed 的原记录）为正、成功冲正记录为负；避免排除原记录后再次扣减。')
add('OVERDUE_AMOUNT','逾期余额','逾期金额|逾期阶段的金额',O,'SUM(o.outstanding_amount)','o.overdue_start_date',unit='元',currency='o.currency_code',where="o.overdue_status IN ('active','partially_settled')",snapshot=True,dimensions=dict(COMMON,overdue_stage='o.overdue_level'),note='未结清本金+利息+罚息+费用，使用 outstanding_amount；含部分结清。')
add('OVERDUE_CONTRACT_COUNT','逾期合同数','逾期合同数量',O,'COUNT(DISTINCT o.contract_id)','o.overdue_start_date',where="o.overdue_status IN ('active','partially_settled')",snapshot=True,dimensions=dict(COMMON,overdue_stage='o.overdue_level'),note='按 contract_id 去重，一份合同多期逾期只计一份；分阶段去重后的分组数不可直接相加。')
add('RISK_EVENT_COUNT','风险事件数','风控事件|风险事件',E,'COUNT(DISTINCT e.id)','e.created_at',unit='件',dimensions=dict(COMMON,risk_level='rl.risk_level_name',status='e.event_status'))
add('RISK_HIT_COUNT','规则命中数','规则命中|命中最多|风控规则', 'risk_hit_record h JOIN risk_event e ON e.id=h.event_id JOIN risk_rule rr ON rr.id=h.rule_id JOIN customer c ON c.id=e.customer_id JOIN dim_branch b ON b.id=c.branch_id JOIN dim_channel ch ON ch.id=c.register_channel_id','COUNT(DISTINCT h.id)','h.created_at',unit='次',dimensions=dict(COMMON,rule='rr.rule_name'))
add('RISK_MANUAL_REVIEW_COUNT','人工复核任务数','人工复核|复核任务','manual_review_task m JOIN customer c ON c.id=m.customer_id JOIN dim_branch b ON b.id=c.branch_id JOIN dim_channel ch ON ch.id=c.register_channel_id','COUNT(DISTINCT m.id)','m.created_at',unit='件',dimensions=COMMON)
add('COLLECTION_CASE_COUNT','催收案件数','催收案件','collection_case k JOIN customer c ON c.id=k.customer_id JOIN dim_branch b ON b.id=c.branch_id JOIN dim_channel ch ON ch.id=c.register_channel_id JOIN dim_employee emp ON emp.id=k.collector_id','COUNT(DISTINCT k.id)','k.assigned_at',unit='件',dimensions=dict(COMMON,collector='emp.employee_no',collection_stage='k.collection_stage'))
add('COLLECTION_RECOVERY_RATE','催收回收率','回收率|回收效果',COL,'100.0*SUM(f.recovered_amount)/NULLIF(SUM(f.assigned_amount),0)','f.stat_date',unit='%',currency='f.currency_code',dimensions=CD,note='绩效口径：SUM(回收金额)/SUM(分案金额)×100，不累加或平均每日回收率；分母为零返回空值。按同一币种计算。')
add('COLLECTION_RECOVERED_AMOUNT','催收回收金额','回收金额',COL,'SUM(f.recovered_amount)','f.stat_date',unit='元',currency='f.currency_code',dimensions=CD)

add('KYC_APPROVED_COUNT','KYC完成客户数','KYC完成情况|KYC完成数|已完成KYC',C,"COUNT(DISTINCT CASE WHEN EXISTS (SELECT 1 FROM customer_kyc k WHERE k.customer_id=c.id AND k.kyc_status='approved') THEN c.id END)",'c.opened_at',unit='户',snapshot=True,dimensions=CUSTOMER,note='至少有一条 approved KYC 的客户去重数；不将多条 KYC 资料重复计入。')
add('WEALTH_PRODUCT_COUNT','理财产品数量','理财产品数','wealth_product p JOIN dim_risk_level rl ON rl.id=p.risk_level_id','COUNT(DISTINCT p.id)','p.created_at',unit='个',snapshot=True,dimensions={'product_type':'p.product_type','risk_level':'rl.risk_level_name','status':'p.product_status'},note='产品主数据总数，包含不同生命周期状态；可按状态拆分。')
add('CREDIT_LIMIT_AMOUNT','授信额度','授信金额','credit_limit l JOIN customer c ON c.id=l.customer_id JOIN dim_branch b ON b.id=c.branch_id JOIN dim_channel ch ON ch.id=c.register_channel_id JOIN loan_product p ON p.id=l.product_id','SUM(l.total_limit_amount)','l.created_at',unit='元',currency='l.currency_code',snapshot=True,where="l.limit_status='active'",dimensions=dict(COMMON,product='p.product_name',loan_type='p.loan_type'),note='有效状态额度总额，不等于贷款余额或可用额度。')
add('EARLY_REPAYMENT_AMOUNT','提前还款金额','提前还款',R,'SUM(r.repayment_amount)','r.repaid_at',unit='元',currency='r.currency_code',where="r.repayment_status='success' AND r.repayment_type='early'",dimensions=COMMON)
add('FEE_REDUCTION_AMOUNT','费用减免金额','费用减免|减免金额','fee_reduction f JOIN customer c ON c.id=f.customer_id JOIN dim_branch b ON b.id=c.branch_id JOIN dim_channel ch ON ch.id=c.register_channel_id','SUM(f.approved_amount)','f.approved_at',unit='元',currency='f.currency_code',where="f.reduction_status='approved'",dimensions=COMMON)
add('BLACKLIST_COUNT','黑名单记录数','黑名单数量|黑名单记录','blacklist_record k JOIN dim_risk_level rl ON rl.id=k.risk_level_id','COUNT(DISTINCT k.id)','k.created_at',unit='条',snapshot=True,dimensions={'risk_level':'rl.risk_level_name','status':'k.blacklist_status'},note='黑名单记录数量；不返回 subject_value 等敏感主体信息。')
add('AML_CASE_COUNT','反洗钱案件数','反洗钱案件|AML案件','aml_case x JOIN customer c ON c.id=x.customer_id JOIN dim_branch b ON b.id=c.branch_id JOIN dim_channel ch ON ch.id=c.register_channel_id','COUNT(DISTINCT x.id)','x.opened_at',unit='件',dimensions=dict(COMMON,status='x.case_status'))

# Explicitly distinguish an opening institution from its parent branch.
for code,m in list(METRICS.items()):
    if 'branch' in m.dimensions:
        source=m.source+' LEFT JOIN dim_branch b1 ON b1.id=b.parent_id LEFT JOIN dim_branch b2 ON b2.id=b1.parent_id LEFT JOIN dim_branch b3 ON b3.id=b2.parent_id'
        dimensions=dict(m.dimensions,branch_rollup="CASE WHEN b.branch_level='branch' THEN b.branch_name WHEN b1.branch_level='branch' THEN b1.branch_name WHEN b2.branch_level='branch' THEN b2.branch_name WHEN b3.branch_level='branch' THEN b3.branch_name ELSE '总行直属/未归属分行' END")
        METRICS[code]=replace(m,source=source,dimensions=dimensions)

DIMENSIONS = {'branch':'机构','channel':'渠道','customer_type':'客户类型','risk_level':'风险等级','product':'产品','product_type':'产品类型','loan_type':'贷款类型','status':'状态','overdue_stage':'逾期阶段','collection_stage':'催收阶段','collector':'催收人员','rule':'风控规则','transaction_type':'交易类型','day':'日期','month':'月份'}
DIMENSIONS['branch_rollup']='上卷到分行'

# Only these snapshot series exist in the supplied daily statistics.
HISTORICAL_METRICS={'CUSTOMER_ACTIVE_COUNT','ACCOUNT_ACTIVE_COUNT','WEALTH_AUM','WEALTH_POSITION_COUNT','LOAN_OUTSTANDING_AMOUNT','LOAN_CONTRACT_ACTIVE_COUNT','OVERDUE_AMOUNT','OVERDUE_CONTRACT_COUNT'}


def public_catalog():
    return [dict(code=m.code,name=m.name,aliases=m.aliases,unit=m.unit,snapshot=m.snapshot,
                 dimensions=list(m.dimensions),note=m.note,formula=m.expression,source=m.source,time_field=m.time) for m in METRICS.values()]
