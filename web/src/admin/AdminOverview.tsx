import * as echarts from 'echarts';
import {
  Activity,
  CheckCircle2,
  Clock,
  Download,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  ThumbsUp,
  Trash2,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { downloadBlob } from '../lib/format';
import { areaLayers, chartAnimation, chartTokens, glassTooltip, glowLine } from '../lib/chartTheme';
import type { AdminOverviewData, CatalogMetric, EvalRunDetail, ThemeName } from '../types';
import { CountUp } from '../ui/CountUp';
import { useReducedMotionSafe } from '../ui/motion';
import { formatDurationMs } from '../workspace/PipelineTrace';

interface Props {
  theme: ThemeName;
  metrics: CatalogMetric[];
  onToast: (msg: string, tone?: 'ok' | 'warn' | 'err') => void;
  onJumpTab?: (tab: string) => void;
}

export function AdminOverview({ theme, metrics, onToast, onJumpTab }: Props) {
  const reducedMotion = useReducedMotionSafe();
  const [data, setData] = useState<AdminOverviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [runningEval, setRunningEval] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [activeEval, setActiveEval] = useState<EvalRunDetail | null>(null);
  const [subTab, setSubTab] = useState<'eval' | 'cases' | 'logs'>('eval');

  // New eval case form
  const [caseName, setCaseName] = useState('');
  const [caseQ, setCaseQ] = useState('');
  const [caseType, setCaseType] = useState<'metric' | 'clarification'>('metric');
  const [caseMetric, setCaseMetric] = useState('');
  const [caseCat, setCaseCat] = useState('自定义评测');
  const [addingCase, setAddingCase] = useState(false);

  const chartRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.adminOverview();
      setData(res);
      setActiveEval(res.latest_eval);
    } catch (e) {
      onToast((e as Error).message || '加载治理总览失败', 'err');
    } finally {
      setLoading(false);
    }
  }, [onToast]);

  useEffect(() => {
    load();
  }, [load]);

  // Render ECharts benchmark score trend
  useEffect(() => {
    const el = chartRef.current;
    if (!el || !data || data.eval_history.length === 0) return;
    const chart = echarts.init(el);
    const tokens = chartTokens(theme);
    const tooltipBase = glassTooltip(theme, 'axis');
    const anim = chartAnimation(reducedMotion);
    const history = data.eval_history;

    chart.setOption({
      ...anim,
      backgroundColor: 'transparent',
      tooltip: tooltipBase,
      legend: {
        top: 0,
        right: 8,
        textStyle: { color: tokens.ink, fontSize: 12 },
      },
      grid: { top: 40, right: 20, bottom: 26, left: 48 },
      xAxis: {
        type: 'category',
        data: history.map((r) => `#${r.id} ${r.created_at.slice(5, 16)}`),
        axisLine: { lineStyle: { color: tokens.gridLine } },
        axisLabel: { color: tokens.ink, fontSize: 11 },
      },
      yAxis: {
        type: 'value',
        min: 0,
        max: 100,
        axisLabel: { color: tokens.muted, fontSize: 11, formatter: '{value}%' },
        splitLine: { lineStyle: { color: tokens.gridLine, type: 'dashed' } },
      },
      series: [
        {
          name: '评测综合得分',
          type: 'line',
          smooth: 0.34,
          symbolSize: 7,
          data: history.map((r) => r.overall_score),
          ...glowLine(tokens.sky, theme),
          areaStyle: areaLayers(tokens.sky, theme),
        },
        {
          name: 'SQL 语法准确率',
          type: 'line',
          smooth: 0.34,
          symbolSize: 7,
          data: history.map((r) => r.sql_accuracy),
          ...glowLine(tokens.pos, theme),
        },
      ],
    });

    const ro = new ResizeObserver(() => chart.resize());
    ro.observe(el);
    return () => {
      ro.disconnect();
      chart.dispose();
    };
  }, [data, reducedMotion, theme]);

  const handleExportReport = async () => {
    setExporting(true);
    try {
      const res = await api.adminExportReport();
      downloadBlob(res.filename, res.markdown, 'text/markdown;charset=utf-8;');
      onToast(`已导出中台治理与 SQL 评测报告：${res.filename}`, 'ok');
    } catch (e) {
      onToast((e as Error).message || '导出报告失败', 'err');
    } finally {
      setExporting(false);
    }
  };

  const handleRunEval = async () => {
    setRunningEval(true);
    try {
      const res = await api.adminRunEval();
      setActiveEval(res);
      setSubTab('eval');
      onToast(`全量评测完成：${res.passed_cases}/${res.total_cases} 通过，综合得分 ${res.overall_score} 分，SQL 准确率 ${res.sql_accuracy}%`, 'ok');
      await load();
    } catch (e) {
      onToast((e as Error).message || '评测执行失败', 'err');
    } finally {
      setRunningEval(false);
    }
  };

  const handleAddCase = async (e: React.FormEvent) => {
    e.preventDefault();
    if (addingCase || !caseName.trim() || !caseQ.trim()) return;
    setAddingCase(true);
    try {
      await api.adminAddEvalCase({
        name: caseName.trim(),
        question: caseQ.trim(),
        expected_type: caseType,
        expected_metric: caseType === 'metric' ? caseMetric.trim() : '',
        category: caseCat.trim() || '自定义评测',
      });
      setCaseName('');
      setCaseQ('');
      setCaseMetric('');
      onToast('已新增验证测试案例', 'ok');
      await load();
    } catch (err) {
      onToast((err as Error).message || '新增失败', 'err');
    } finally {
      setAddingCase(false);
    }
  };

  const handleDeleteCase = async (id: number) => {
    try {
      await api.adminDelEvalCase(id);
      onToast('已移除测试案例', 'ok');
      await load();
    } catch (err) {
      onToast((err as Error).message || '删除失败', 'err');
    }
  };

  const kpis = data?.kpis;

  return (
    <div className="adm-page">
      <div className="adm-head">
        <div>
          <span className="adm-eyebrow">GOVERNANCE & SQL BENCHMARK CENTER</span>
          <h2>中台治理总览与 SQL 评测中心</h2>
          <p>实时观测问数 SQL 语法准确率、用户满意度闭环、无关问题澄清拦截率，并一键对 MySQL 生产库执行端到端测试案例评测。</p>
        </div>
        <div className="adm-head-actions">
          <button type="button" className="adm-btn ghost" onClick={load} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'spin' : ''} /> 刷新
          </button>
          <button type="button" className="adm-btn ghost" onClick={handleExportReport} disabled={exporting}>
            <Download size={14} /> {exporting ? '导出中…' : '导出评测报告 (.md)'}
          </button>
          <button type="button" className="adm-btn primary" onClick={handleRunEval} disabled={runningEval}>
            <Play size={14} className={runningEval ? 'spin' : ''} />
            {runningEval ? '正在执行真实库评测…' : '一键运行全量评测'}
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="adm-kpi-grid">
        <div className="adm-kpi ob-surface ob-surface--gold">
          <div className="adm-kpi-top">
            <span>SQL 语法执行准确率</span>
            <ShieldCheck size={15} className="tone-pos" />
          </div>
          <div className="adm-kpi-val">
            <strong>
              {kpis ? <CountUp key={`acc-${kpis.sql_accuracy}`} value={kpis.sql_accuracy.toFixed(1)} /> : '—'}
            </strong>
            <em>%</em>
          </div>
          <span className="adm-kpi-sub">累计执行 {kpis?.total_queries ?? 0} 次问数审计</span>
        </div>

        <div className="adm-kpi ob-surface">
          <div className="adm-kpi-top">
            <span>回答有帮助好评率</span>
            <ThumbsUp size={15} className="tone-accent" />
          </div>
          <div className="adm-kpi-val">
            <strong>
              {kpis ? <CountUp key={`help-${kpis.helpful_rate}`} value={kpis.helpful_rate.toFixed(1)} /> : '—'}
            </strong>
            <em>%</em>
          </div>
          <span className="adm-kpi-sub">共收录 {kpis?.feedback_total ?? 0} 条用户评价</span>
        </div>

        <div className="adm-kpi ob-surface">
          <div className="adm-kpi-top">
            <span>无关问题澄清拦截</span>
            <Activity size={15} className="tone-warn" />
          </div>
          <div className="adm-kpi-val">
            <strong>
              {kpis ? <CountUp key={`clr-${kpis.clarification_count}`} value={kpis.clarification_count} /> : 0}
            </strong>
            <em>次</em>
          </div>
          <span className="adm-kpi-sub">澄清拦截占比 {kpis ? kpis.clarification_rate.toFixed(1) : '0.0'}%</span>
        </div>

        <div className="adm-kpi ob-surface">
          <div className="adm-kpi-top">
            <span>平均端到端耗时</span>
            <Clock size={15} className="tone-muted" />
          </div>
          <div className="adm-kpi-val">
            <strong>
              {kpis ? <CountUp key={`ms-${Math.round(kpis.avg_elapsed_ms)}`} value={Math.round(kpis.avg_elapsed_ms)} /> : '—'}
            </strong>
            <em>ms</em>
          </div>
          <span className="adm-kpi-sub">
            {kpis && kpis.pending_approvals > 0 ? (
              <button type="button" className="adm-link-btn" onClick={() => onJumpTab?.('admin-rbac')}>
                {kpis.pending_approvals} 条权限申请待审批 →
              </button>
            ) : (
              '当前无积压权限审批单'
            )}
          </span>
        </div>
      </div>

      {/* Benchmark Trend + Latest Run Summary */}
      <div className="adm-two-col">
        <section className="adm-card">
          <div className="adm-card-head">
            <h3>评测得分与 SQL 准确率趋势</h3>
            <span className="adm-muted-tag">近 {data?.eval_history.length ?? 0} 次评测</span>
          </div>
          {data && data.eval_history.length > 0 ? (
            <div ref={chartRef} className="adm-chart" />
          ) : (
            <div className="adm-empty-chart">
              <p>尚未产生历史评测记录，点击右上角「一键运行全量评测」立即对 12 条金融与边界测试案例跑分。</p>
            </div>
          )}
        </section>

        <section className="adm-card">
          <div className="adm-card-head">
            <h3>高频问数热度 Top 8</h3>
            <span className="adm-muted-tag">生产问数日志实时聚合</span>
          </div>
          <div className="adm-hot-list">
            {(data?.hot_questions ?? []).map((h, i) => (
              <div key={`${h.question}-${i}`} className="adm-hot-row">
                <span className="adm-rank">{i + 1}</span>
                <div className="adm-hot-main">
                  <strong>{h.question}</strong>
                  <code>{h.metric_code || 'FREE_SQL'}</code>
                </div>
                <div className="adm-hot-stat">
                  <b>{h.count} 次</b>
                  <span>{h.avg_ms} ms</span>
                </div>
              </div>
            ))}
            {(!data || data.hot_questions.length === 0) && <p className="adm-empty">暂无问数日志</p>}
          </div>
        </section>
      </div>

      {/* Sub Tabs: Latest Eval Results / Manage Cases / Query Audit Logs */}
      <section className="adm-card">
        <div className="adm-card-head wrap">
          <div className="adm-seg">
            <button type="button" className={subTab === 'eval' ? 'on' : ''} onClick={() => setSubTab('eval')}>
              最新评测打分明细 {activeEval ? `(${activeEval.passed_cases}/${activeEval.total_cases})` : ''}
            </button>
            <button type="button" className={subTab === 'cases' ? 'on' : ''} onClick={() => setSubTab('cases')}>
              验证测试案例集 ({data?.eval_cases.length ?? 0})
            </button>
            <button type="button" className={subTab === 'logs' ? 'on' : ''} onClick={() => setSubTab('logs')}>
              实时问数审计日志 ({data?.recent_logs.length ?? 0})
            </button>
          </div>
          {activeEval && subTab === 'eval' && (
            <div className="adm-eval-badges">
              <span className="adm-pill pos">综合得分 {activeEval.overall_score} 分</span>
              <span className="adm-pill accent">SQL 准确率 {activeEval.sql_accuracy}%</span>
              <span className="adm-pill neutral">均耗 {activeEval.avg_ms} ms</span>
            </div>
          )}
        </div>

        {subTab === 'eval' && (
          <div className="adm-table-wrap">
            {activeEval ? (
              <table className="adm-table">
                <thead>
                  <tr>
                    <th>测试案例</th>
                    <th>分类</th>
                    <th>预期</th>
                    <th>实际结果</th>
                    <th className="num">得分</th>
                    <th className="num">耗时</th>
                    <th>诊断说明</th>
                  </tr>
                </thead>
                <tbody>
                  {activeEval.details.map((r) => (
                    <tr key={r.case_id}>
                      <td>
                        <div className="adm-cell-title">
                          <strong>{r.name}</strong>
                          <span>{r.question}</span>
                        </div>
                      </td>
                      <td>
                        <span className="adm-pill neutral">{r.category}</span>
                      </td>
                      <td>
                        <code>{r.expected_type === 'clarification' ? '澄清拦截' : r.expected_metric || '任意指标'}</code>
                      </td>
                      <td>
                        <span className={`adm-pill ${r.passed ? 'pos' : 'neg'}`}>
                          {r.passed ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                          {r.actual_type === 'clarification' ? '已拦截澄清' : r.actual_metric || r.actual_type}
                        </span>
                      </td>
                      <td className="num">
                        <strong className={r.score >= 90 ? 'tone-pos' : r.score >= 60 ? 'tone-warn' : 'tone-neg'}>
                          {r.score}
                        </strong>
                      </td>
                      <td className="num">{r.elapsed_ms} ms</td>
                      <td>
                        <span className="adm-note">{r.note}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <div className="adm-empty">
                尚未运行过评测。点击右上角「一键运行全量评测」即可实时验证所有测试案例的指标命中率与 MySQL SQL 语法通过率。
              </div>
            )}
          </div>
        )}

        {subTab === 'cases' && (
          <div>
            <form className="adm-inline-form" onSubmit={handleAddCase}>
              <input value={caseName} onChange={(e) => setCaseName(e.target.value)} placeholder="案例名称（如：信贷余额校验）" required />
              <input value={caseQ} onChange={(e) => setCaseQ(e.target.value)} placeholder="测试问题（如：当前在贷余额是多少）" required />
              <select value={caseType} onChange={(e) => setCaseType(e.target.value as 'metric' | 'clarification')}>
                <option value="metric">预期：指标查询</option>
                <option value="clarification">预期：无关澄清拦截</option>
              </select>
              {caseType === 'metric' && (
                <select value={caseMetric} onChange={(e) => setCaseMetric(e.target.value)}>
                  <option value="">（任意有效指标）</option>
                  {metrics.map((m) => (
                    <option key={m.code} value={m.code}>
                      {m.name} ({m.code})
                    </option>
                  ))}
                </select>
              )}
              <input value={caseCat} onChange={(e) => setCaseCat(e.target.value)} placeholder="分组标签" className="w-sm" />
              <button type="submit" className="adm-btn primary" disabled={addingCase}>
                <Plus size={14} /> {addingCase ? '添加中…' : '添加案例'}
              </button>
            </form>

            <div className="adm-table-wrap">
              <table className="adm-table">
                <thead>
                  <tr>
                    <th>案例名称</th>
                    <th>提问语句</th>
                    <th>预期行为</th>
                    <th>分类</th>
                    <th className="num">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {(data?.eval_cases ?? []).map((c) => (
                    <tr key={c.id}>
                      <td><strong>{c.name}</strong></td>
                      <td>{c.question}</td>
                      <td>
                        <span className={`adm-pill ${c.expected_type === 'clarification' ? 'warn' : 'accent'}`}>
                          {c.expected_type === 'clarification' ? '澄清拦截' : c.expected_metric || '指标命中'}
                        </span>
                      </td>
                      <td><span className="adm-pill neutral">{c.category}</span></td>
                      <td className="num">
                        <button type="button" className="adm-icon-del" onClick={() => handleDeleteCase(c.id)} title="删除案例">
                          <Trash2 size={14} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {subTab === 'logs' && (
          <div className="adm-table-wrap">
            <table className="adm-table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>用户</th>
                  <th>提问内容</th>
                  <th>意图路由</th>
                  <th>指标编码</th>
                  <th>SQL 校验</th>
                  <th className="num">耗时</th>
                </tr>
              </thead>
              <tbody>
                {(data?.recent_logs ?? []).map((log) => (
                  <tr key={log.id}>
                    <td className="mono">{log.created_at.slice(5)}</td>
                    <td><strong>{log.username}</strong></td>
                    <td>
                      <div>{log.question}</div>
                      {Array.isArray(log.pipeline_steps) && log.pipeline_steps.length > 0 && (
                        <div className="adm-step-strip" aria-label="节点耗时">
                          {log.pipeline_steps.map((s) => (
                            <span
                              key={s.id}
                              className={`adm-step-chip is-${s.status}`}
                              title={`${s.label} · ${s.status}${typeof s.duration_ms === 'number' ? ` · ${s.duration_ms.toFixed(1)}ms` : ''}${s.detail ? `\n${s.detail}` : ''}`}
                            >
                              <span>{s.label}</span>
                              {typeof s.duration_ms === 'number' && <em>{formatDurationMs(s.duration_ms)}</em>}
                            </span>
                          ))}
                        </div>
                      )}
                    </td>
                    <td>
                      <span
                        className={`adm-pill ${
                          log.intent_type === 'clarification'
                            ? 'warn'
                            : log.intent_type === 'error'
                              ? 'neg'
                              : 'accent'
                        }`}
                      >
                        {log.intent_type === 'faq'
                          ? 'FAQ 直达'
                          : log.intent_type === 'llm_sql'
                            ? 'LLM 规划'
                            : log.intent_type === 'clarification'
                              ? '澄清拦截'
                              : '执行异常'}
                      </span>
                    </td>
                    <td><code>{log.metric_code || '—'}</code></td>
                    <td>
                      <span className={`adm-pill ${log.sql_valid ? 'pos' : 'neg'}`}>
                        {log.sql_valid ? '通过' : '失败'}
                      </span>
                    </td>
                    <td className="num">{log.elapsed_ms} ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
