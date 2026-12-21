import type { LiveResult } from '../api';
import type { Answer, Catalog, Followup, Kpi } from '../types';
import { compact, num, pctChange } from '../lib/format';
import { tablesIn } from '../lib/sql';

const LABELS: Record<string, string> = {
  personal: '个人客户', enterprise: '企业客户', m1: 'M1 · 1–30天', m2: 'M2 · 31–60天', m3: 'M3 · 61–90天',
  m4_plus: '90天以上', normal: '正常', active: '正常', repaying: '还款中', overdue: '逾期', approved: '通过', rejected: '拒绝',
};
export const label = (v: unknown) => LABELS[String(v)] || String(v ?? '未分类');

function fmtValue(v: number | null, unit: string): { value: string; unit: string } {
  if (v === null || !Number.isFinite(v)) return { value: '—', unit };
  if (unit === '%') return { value: num(v, 2), unit: '%' };
  return compact(v, unit);
}

function sourceTag(r: LiveResult) {
  if (r.data_source === 'hybrid') return '生产库 + 模拟快照';
  return r.data_source === 'simulation' ? '模拟数据' : r.data_source === 'sqlite' ? '合成演示数据' : '生产库 · MySQL';
}

function parserTag(r: LiveResult) {
  if (r.multi_intent && r.sub_results && r.sub_results.length > 1) {
    return `多意图联合识别 · ${r.sub_results.length} 问`;
  }
  if (r.data_source === 'simulation') return '月度模拟';
  if (r.plan.parser === 'explain') return '口径与血缘解析';
  if (r.plan.parser === 'rules') return '语义规则直达';
  return r.plan.parser === 'faq' ? '常用问题直达' : r.plan.parser === 'llm' ? '大模型语义解析' : '条件查询';
}

/** Converts a backend result into the unified Answer model rendered by the workspace. */
export function adaptLive(r: LiveResult, question: string, opts: { exportable: boolean; catalog: Catalog | null }): Answer {
  const unit = r.metric.unit;
  const rows = r.rows ?? [];
  const values = rows.map((row) => (row.value === null || row.value === undefined ? null : Number(row.value)));
  const valid = values.filter((v): v is number => v !== null && Number.isFinite(v));
  const hasLabel = rows.some((row) => 'label' in row);
  const statement = r.sql.map((s) => s.statement.trim() + '\n-- 绑定参数：' + JSON.stringify(s.parameters)).join('\n\n');
  const tables = [...new Set(r.sql.flatMap((s) => tablesIn(s.statement)))];
  const elapsed = r.total_ms ?? r.elapsed_ms;

  const kpis: Kpi[] = [];
  const insights: string[] = [];
  const isPct = unit === '%';
  const delta = (a: number, b: number) => {
    if (isPct) {
      const d = b - a;
      return { text: (d >= 0 ? '+' : '') + num(d, 2) + 'pp', dir: d > 0 ? 'up' : d < 0 ? 'down' : 'flat', good: d >= 0 } as const;
    }
    const p = pctChange(a, b);
    if (p === null) return undefined;
    return { text: (p >= 0 ? '+' : '') + num(p * 100, 1) + '%', dir: p > 0 ? 'up' : p < 0 ? 'down' : 'flat', good: p >= 0 } as const;
  };

  const isMulti = Boolean(r.multi_intent && Array.isArray(r.sub_results) && r.sub_results.length > 1);
  const subs = r.sub_results ?? [];
  const sameSubMetric = isMulti && new Set(subs.map((s) => s.metric.code)).size === 1;

  if (isMulti) {
    for (const sub of subs.slice(0, 4)) {
      const rawNum = sub.value === null || sub.value === undefined ? null : Number(sub.value);
      const fv = fmtValue(rawNum, sub.metric.unit);
      kpis.push({
        label: sameSubMetric ? sub.short_label : `${sub.metric.name} · ${sub.short_label}`,
        value: fv.value,
        unit: fv.unit,
        hint: sub.question,
      });
    }
    if (subs.length < 4) {
      kpis.push({
        label: '联合查询耗时',
        value: num(elapsed, 0),
        unit: 'ms',
        hint: `${subs.length} 个子意图独立编译`,
      });
    }
  } else if (r.chart === 'number' || (!hasLabel && rows.length <= 1)) {
    const v = fmtValue(valid[0] ?? null, unit);
    kpis.push({ label: r.metric.name, value: v.value, unit: v.unit, hint: r.as_of ? '截至 ' + r.as_of : undefined });
    kpis.push({ label: '统计口径', value: r.as_of ? '时点快照' : r.plan.start ? '期间统计' : '当前存量', hint: r.formula ? '见下方口径说明' : undefined });
    kpis.push({ label: '数据范围', value: r.query_scope || '全行汇总' });
    kpis.push({ label: '查询耗时', value: num(elapsed, 0), unit: 'ms' });
    insights.push(`${r.metric.name}为 **${v.value} ${v.unit}**${r.as_of ? `（截至 ${r.as_of}，北京时间）` : ''}。`);
  } else if (r.chart === 'line') {
    if (valid.length === 0) {
      kpis.push({ label: '最新值', value: '—', unit, hint: '暂无有效观测点' });
      kpis.push({ label: '查询耗时', value: num(elapsed, 0), unit: 'ms' });
      insights.push(`${r.metric.name}在当前区间内暂无有效数值记录。`);
    } else {
      const first = valid[0];
      const last = valid[valid.length - 1];
      const peak = Math.max(...valid);
      const low = Math.min(...valid);
      const peakRow = rows[values.indexOf(peak)];
      const avg = valid.reduce((s, v) => s + v, 0) / valid.length;
      const lastF = fmtValue(last, unit);
      kpis.push({ label: '最新值', value: lastF.value, unit: lastF.unit, delta: delta(first, last), trend: valid, hint: '较区间首期' });
      const peakF = fmtValue(peak, unit);
      kpis.push({ label: '区间峰值', value: peakF.value, unit: peakF.unit, hint: label(peakRow?.label) });
      const avgF = fmtValue(avg, unit);
      kpis.push({ label: '区间均值', value: avgF.value, unit: avgF.unit, hint: `${valid.length} 个观测点` });
      const lowF = fmtValue(low, unit);
      kpis.push({ label: '区间低点', value: lowF.value, unit: lowF.unit, hint: label(rows[values.indexOf(low)]?.label) });
      const d = delta(first, last);
      insights.push(`${r.metric.name}由 **${fmtValue(first, unit).value}** 变为 **${lastF.value} ${lastF.unit}**${d ? `，区间变动 **${d.text}**` : ''}。`);
      insights.push(`峰值出现在 **${label(peakRow?.label)}**，为 **${peakF.value} ${peakF.unit}**。`);
    }
  } else {
    const pairs = rows.map((row, i) => ({ label: label(row.label), v: values[i] })).filter((p) => p.v !== null) as { label: string; v: number }[];
    const sorted = [...pairs].sort((a, b) => b.v - a.v);
    const top = sorted[0];
    const bottom = sorted[sorted.length - 1];
    const total = valid.reduce((s, v) => s + v, 0);
    if (top) {
      const t = fmtValue(top.v, unit);
      kpis.push({ label: '最高 · ' + top.label, value: t.value, unit: t.unit, trend: valid.length > 2 ? valid : undefined });
    }
    if (!isPct) {
      const t = fmtValue(total, unit);
      kpis.push({ label: '合计', value: t.value, unit: t.unit });
    } else {
      const a = fmtValue(total / (valid.length || 1), unit);
      kpis.push({ label: '简单平均', value: a.value, unit: a.unit });
    }
    kpis.push({ label: '分组数', value: String(rows.length), unit: '组' });
    kpis.push({ label: '查询耗时', value: num(elapsed, 0), unit: 'ms' });
    if (top) insights.push(`**${top.label}** 最高，为 **${fmtValue(top.v, unit).value} ${fmtValue(top.v, unit).unit}**${!isPct && total ? `，占合计 **${num((top.v / total) * 100, 1)}%**` : ''}。`);
    if (bottom && bottom !== top) insights.push(`**${bottom.label}** 最低，为 **${fmtValue(bottom.v, unit).value} ${fmtValue(bottom.v, unit).unit}**。`);
  }

  if (Array.isArray(r.insights) && r.insights.length > 0) {
    insights.length = 0;
    insights.push(...r.insights);
  } else {
    if (r.summary) insights.unshift(r.summary.replace(/：(.+)$/, '：**$1**'));
    if (r.definition) insights.push('统计口径：' + r.definition + (r.formula ? `（${r.formula}）` : ''));
  }

  const scenario = rows.some((row) => 'scenario' in row);
  const asOf = rows.some((row) => 'as_of' in row);
  const hasSubQuestion = isMulti && rows.some((row) => 'sub_question' in row);
  const hasDisplayVal = isMulti && !sameSubMetric && rows.some((row) => 'display_value' in row);

  const columns = hasDisplayVal
    ? [
        { key: 'sub_question', label: '子意图问题' },
        { key: 'metric_name', label: '指标' },
        { key: 'scope', label: '统计范围 / 口径' },
        { key: 'display_value', label: '查询结果' },
      ]
    : hasSubQuestion
      ? [
          { key: 'sub_question', label: '子意图问题' },
          { key: 'label', label: '对比维度' },
          { key: 'scope', label: '数据来源与口径' },
          { key: 'value', label: `数值（${unit}）`, numeric: true },
        ]
      : [
          ...(hasLabel ? [{ key: 'label', label: '分组' }] : []),
          ...(asOf ? [{ key: 'as_of', label: '快照日期' }] : []),
          ...(scenario ? [{ key: 'scenario', label: '数据类型' }] : []),
          { key: 'value', label: `数值（${unit}）`, numeric: true },
        ];

  const followups: Followup[] = [];
  const faqs = opts.catalog?.faqs ?? [];
  if (Array.isArray(r.suggestions) && r.suggestions.length > 0) {
    for (const s of r.suggestions) {
      if (followups.length >= 4) break;
      if (s !== question && !followups.some((f) => f.question === s)) {
        followups.push({ label: s, question: s });
      }
    }
  }
  for (const f of faqs) {
    if (followups.length >= 3) break;
    if (f.metric !== r.metric.code && f.question !== question && !followups.some((x) => x.question === f.question)) {
      followups.push({ label: f.question, question: f.question });
    }
  }

  const tags = [sourceTag(r), parserTag(r)];
  if (r.plan.start) tags.push(`${r.plan.start} → ${r.plan.end}`);
  else if (r.as_of) tags.push('截至 ' + r.as_of);
  if (r.query_scope) tags.push(r.query_scope);
  if (r.estimated) tags.push('估算');
  if (r.plan.currency) tags.push(r.plan.currency);

  return {
    source: r.data_source === 'simulation' ? 'simulation' : 'live',
    title: isMulti
      ? sameSubMetric
        ? `${r.metric.name} · 多意图联合对比`
        : r.metric.name
      : r.plan.parser === 'explain'
        ? `${r.metric.name} · 口径与血缘说明`
        : r.metric.name,
    metricCode: r.metric.code,
    tags,
    trace: {
      tables,
      lineage: tables,
      elapsedMs: elapsed,
      rows: rows.length,
      sql: statement,
      parser: r.plan.parser,
      traceId: r.trace_id,
      steps: Array.isArray(r.pipeline_steps) ? r.pipeline_steps : undefined,
    },
    kpis,
    chart:
      r.chart === 'number' || !hasLabel
        ? undefined
        : {
            preferred: r.chart === 'line' ? 'line' : 'bar',
            categories: rows.map((row) => label(row.label)),
            series: [{ name: r.metric.name, unit, axis: 0, data: values }],
          },
    table: {
      columns,
      rows: rows.map((row) => ({
        label: label(row.label),
        sub_question: (row.sub_question as string) ?? null,
        metric_name: (row.metric_name as string) ?? null,
        scope: (row.scope as string) ?? null,
        display_value: (row.display_value as string) ?? null,
        as_of: (row.as_of as string) ?? null,
        scenario: (row.scenario as string) ?? null,
        value: row.value === null || row.value === undefined ? null : Number(row.value),
      })),
    },
    insights,
    warnings: r.warnings ?? [],
    followups,
    anomalyHint: r.anomaly_hint,
    exportable: opts.exportable,
    fileName: r.metric.code,
  };
}
