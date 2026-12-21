from datetime import timedelta
from .catalog import METRICS
from .planner import business_today, month_shift


def compile_query(plan, dialect='sqlite', as_of=None):
    m=METRICS[plan.metric]
    if m.snapshot and plan.mode=='trend':
        sql="SELECT s.stat_date AS label, s.metric_value AS value FROM business_stat_daily s JOIN dim_branch b ON b.id=s.branch_id JOIN dim_channel ch ON ch.id=s.channel_id WHERE b.branch_code='ALL' AND ch.channel_code='ALL' AND s.metric_code=? AND s.stat_date>=? AND s.stat_date<?"
        params=[m.code,str(plan.start),str(plan.end+timedelta(days=1))]
        if m.currency:sql+=' AND s.currency_code=?';params.append(plan.currency)
        else:sql+=' AND s.currency_code IS NULL'
        return sql+' ORDER BY s.stat_date LIMIT 3661',params
    where=[m.where]; params=[]
    details = ''
    if m.code == 'LOAN_OVERDUE_PRINCIPAL_RATE':
        params.append(str(as_of or business_today()))
        details = ', COUNT(CASE WHEN op.principal>l.outstanding_principal_amount THEN 1 END) AS capped_contracts'
    if m.currency:
        where.append(m.currency+' = ?');params.append(plan.currency)
    if plan.start:
        where.extend([m.time+' >= ?',m.time+' < ?'])
        params.extend([str(plan.start),str(plan.end+timedelta(days=1))])
    elif m.snapshot and as_of is not None and m.time:
        where.append(f'({m.time} IS NULL OR {m.time} < ?)')
        params.append(str(as_of+timedelta(days=1)))
    for dim,value in plan.filters.items():
        where.append(m.dimensions[dim]+' = ?');params.append(value)
    group=None
    if plan.dimension in ('day','month'):
        if plan.dimension=='day': group=f'DATE({m.time})'
        elif dialect=='mysql': group=f"DATE_FORMAT({m.time}, '%%Y-%%m')"
        else: group=f"strftime('%Y-%m', {m.time})"
    elif plan.dimension: group=m.dimensions[plan.dimension]
    # ROUND at presentation boundary; original MySQL DECIMAL aggregation stays exact.
    value=f'ROUND({m.expression}, 2)' if m.unit=='%' else f'ROUND(COALESCE({m.expression},0), 2)'
    if plan.mode=='compare':
        previous_start=month_shift(plan.start,-1)
        previous_end=plan.start-timedelta(days=1)
        previous=plan.model_copy(update={'start':previous_start,'end':previous_end,'mode':'scalar'})
        current=plan.model_copy(update={'mode':'scalar'})
        return [compile_query(previous,dialect),compile_query(current,dialect)]
    sql='SELECT '+(group+' AS label, ' if group else '')+value+' AS value'+details+' FROM '+m.source+' WHERE '+' AND '.join(where)
    if group:
        sql+=' GROUP BY '+group
        sql+=' ORDER BY '+('value DESC, label ASC' if plan.mode=='ranking' else 'label ASC')
        # Trends must not silently lose dates; grouping/rank results explicitly flag limit.
        sql+=' LIMIT '+str(3661 if plan.mode=='trend' else plan.limit+1)
    return sql,params
