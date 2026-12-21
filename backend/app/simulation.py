"""Repeatable teaching data, queried in an isolated in-memory SQLite database."""
import re
import sqlite3
import time
import uuid
from contextlib import closing
from datetime import date

from .catalog import METRICS
from .planner import month_shift


SCHEMA = """
CREATE TABLE simulation_monthly_inputs (
    month TEXT NOT NULL, scenario TEXT NOT NULL, metric TEXT NOT NULL,
    component INTEGER NOT NULL, numerator INTEGER NOT NULL, denominator INTEGER NOT NULL,
    PRIMARY KEY (metric, month, component)
)
"""
SQL = """SELECT month AS label, scenario, SUM(numerator) AS numerator,
       SUM(denominator) AS denominator, ROUND(
         CASE WHEN ? = '%' THEN 100.0 * SUM(numerator) / NULLIF(SUM(denominator), 0)
              WHEN ? = '元' THEN SUM(numerator) / 100.0
              ELSE SUM(numerator) END, 2) AS value
FROM simulation_monthly_inputs
WHERE metric = ? AND month BETWEEN ? AND ?
GROUP BY month, scenario
ORDER BY month"""


MONTHLY_RATIOS = {
    '金额逾期率': 'LOAN_OVERDUE_PRINCIPAL_RATE',
    '本金逾期率': 'LOAN_OVERDUE_PRINCIPAL_RATE',
    '贷款逾期率': 'LOAN_OVERDUE_PRINCIPAL_RATE',
    '逾期率': 'LOAN_OVERDUE_PRINCIPAL_RATE',
    '在贷加权平均年利率': 'LOAN_WEIGHTED_ANNUAL_RATE',
    '贷款加权平均利率': 'LOAN_WEIGHTED_ANNUAL_RATE',
    '加权平均年利率': 'LOAN_WEIGHTED_ANNUAL_RATE',
    '加权平均利率': 'LOAN_WEIGHTED_ANNUAL_RATE',
}
RELATIVE_MONTHS = {'上上个月': -2, '上上月': -2, '上个月': -1, '上月': -1, '下个月': 1, '下月': 1, '下下个月': 2, '下下月': 2}
MONTHLY_RATIO_FAQ = re.compile(
    r'(?:(' + '|'.join(RELATIVE_MONTHS) + r'|[0-9]{4}年[0-9]{1,2}月份?|[0-9]{4}-[0-9]{2}|[0-9]{1,2}月份?)(?:的)?('
    + '|'.join(MONTHLY_RATIOS) + r')(?:是多少|是几|多少|怎么样|如何)?'
    + r'|(' + '|'.join(MONTHLY_RATIOS) + r')(' + '|'.join(RELATIVE_MONTHS) + r'|[0-9]{4}年[0-9]{1,2}月份?|[0-9]{4}-[0-9]{2}|[0-9]{1,2}月份?)(?:是多少|是几|多少|怎么样|如何)?)'
)


def _clean_monthly_question(question: str) -> str:
    s = re.sub(r'\s+', '', question).strip('？?。！!；;，,、')
    s = re.sub(r'^(?:请问|那么|那|还有|以及|另外|顺便问下|顺便看看|再看看|再查下)+', '', s)
    s = re.sub(r'(?:分别|各自)(?=(?:是多少|是几|多少|怎么样|如何|$))', '', s)
    s = re.sub(r'[呢呀啊吧嘛]+$', '', s)
    return s


def _resolve_bare_month(month_num: int, today: date) -> date | None:
    if not 1 <= month_num <= 12:
        return None
    first = month_shift(today, -3)
    last = month_shift(today, 2)
    for year in (today.year, today.year - 1, today.year + 1):
        cand = date(year, month_num, 1)
        if first <= cand <= last:
            return cand
    return date(today.year, month_num, 1)


def monthly_ratio_faq(question, today):
    normalized = _clean_monthly_question(question)
    match = MONTHLY_RATIO_FAQ.fullmatch(normalized)
    if not match:
        return None
    p1, l1, l2, p2 = match.groups()
    period = p1 or p2
    label = l1 or l2
    if period in RELATIVE_MONTHS:
        month = month_shift(today, RELATIVE_MONTHS[period])
    else:
        nums = [int(x) for x in re.findall(r'[0-9]+', period)]
        if len(nums) == 2:
            year, number = nums
            month = date(year, number, 1) if 1 <= year <= 9999 and 1 <= number <= 12 else None
        elif len(nums) == 1:
            month = _resolve_bare_month(nums[0], today)
        else:
            month = None
    return MONTHLY_RATIOS[label], month


def observations(today):
    for offset in range(-3, 3):
        month = month_shift(today, offset)
        key = month.strftime('%Y-%m')
        scenario = '未来模拟' if offset > 0 else '本月模拟' if offset == 0 else '历史模拟'
        serial = (month.year - 2020) * 12 + month.month
        for segment in range(3):
            variation = (serial * 7 + segment * 13) % 17
            customers = max(120, 350 + serial * 2 + segment * 105)
            principal = (380_000 + serial * 2150 + segment * 52_000) * 100
            overdue = principal * (310 + 37 * variation + 20 * segment) // 10_000
            interest_bps = 540 + 9 * variation + 24 * segment
            assigned = (26_000 + variation * 1000 + segment * 3200) * 100
            recovered = assigned * (5600 + 111 * variation) // 10_000
            metrics = {
                'CUSTOMER_COUNT': (customers, 0),
                'CUSTOMER_NEW_COUNT': (12 + variation + 3 * segment, 0),
                'ACCOUNT_ACTIVE_COUNT': (customers * 3 // 2, 0),
                'WEALTH_AUM': ((460_000 + serial * 2100 + variation * 4700) * 100, 0),
                'TRANSACTION_AMOUNT': ((940_000 + serial * 6100 + variation * 23_000) * 100, 0),
                'LOAN_DISBURSE_AMOUNT': ((69_000 + serial * 560 + variation * 3100) * 100, 0),
                'OVERDUE_CONTRACT_COUNT': (11 + variation + segment, 0),
                'COLLECTION_RECOVERY_RATE': (recovered, assigned),
                'LOAN_OVERDUE_PRINCIPAL_RATE': (overdue, principal),
                'LOAN_WEIGHTED_ANNUAL_RATE': (principal * interest_bps, principal * 10_000),
            }
            for metric, (numerator, denominator) in metrics.items():
                yield key, scenario, metric, segment, numerator, denominator


def monthly_demo(code, today, month=None):
    started = time.perf_counter()
    metric = METRICS[code]
    first = month_shift(today, -3).strftime('%Y-%m')
    last = month_shift(today, 2).strftime('%Y-%m')
    if month is not None:
        first = last = month.strftime('%Y-%m')
    params = [metric.unit, metric.unit, code, first, last]
    with closing(sqlite3.connect(':memory:')) as db:
        db.row_factory = sqlite3.Row
        db.execute(SCHEMA)
        db.executemany('INSERT INTO simulation_monthly_inputs VALUES (?, ?, ?, ?, ?, ?)', observations(today))
        rows = [dict(row) for row in db.execute(SQL, params)]
    for row in rows:
        if metric.unit != '%':
            row.pop('numerator')
            row.pop('denominator')
    single_month = month is not None
    summary = (f'{first} {metric.name}：{rows[0]["value"]:.2f}%（{rows[0]["scenario"]}）'
               if single_month else f'{metric.name} · {len(rows)} 个月的模拟结果')
    return {
        'trace_id': str(uuid.uuid4()),
        'metric': {'code': code, 'name': metric.name, 'unit': metric.unit},
        'plan': {'mode': 'scalar' if single_month else 'trend', 'parser': 'faq', 'start': first, 'end': last, 'currency': 'CNY'},
        'summary': summary,
        'rows': rows,
        'sql': [{'statement': SQL, 'parameters': params}],
        'definition': '按所选月份汇总三组独立生成的模拟数据。' if single_month else '基于独立生成的三组模拟数据汇总，覆盖近三个月、本月和未来两个月。',
        'formula': ('SUM(numerator) ÷ SUM(denominator) × 100' if metric.unit == '%'
                    else 'SUM(numerator) ÷ 100（分转换成元）' if metric.unit == '元' else 'SUM(numerator)'),
        'warnings': (['该指标没有可对账的历史月末快照；此结果仅供演示。'] if single_month and month <= today
                     else ['模拟数据仅供演示，不能用于预测或业务对账。']),
        'elapsed_ms': round((time.perf_counter() - started) * 1000, 1),
        'data_source': 'simulation',
        'chart': 'number' if single_month else 'line',
    }
