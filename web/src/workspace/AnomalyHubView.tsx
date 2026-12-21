import * as echarts from 'echarts';
import {
  Activity,
  AlertTriangle,
  Bot,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  Cpu,
  Database,
  GitBranch,
  Layers,
  Loader2,
  Play,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Terminal,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { anomalyAnalyzeStream, api } from '../api';
import { chartTokens, glassTooltip } from '../lib/chartTheme';
import { highlightSql } from '../lib/sql';
import type {
  Account,
  AnomalyAgentRun,
  AnomalyContext,
  AnomalyDimensionItem,
  AnomalyPreset,
  AnomalyPresetsResponse,
  AnomalyResult,
  Mode,
  ThemeName,
} from '../types';
import { formatDurationMs } from './PipelineTrace';

interface Props {
  account: Account;
  mode: Mode;
  theme: ThemeName;
  initialContext: AnomalyContext | null;
  onConsumeContext: () => void;
  onToast: (msg: string, tone?: 'ok' | 'warn' | 'err') => void;
}

const DEFAULT_AGENT_SLOTS: AnomalyAgentRun[] = [
  { id: 'planner', name: 'PlannerAgent', label: '规划路由', preferred: 'Gemini', model: '待命', status: 'pending', query_count: 0, duration_ms: 0, summary: '等待启动' },
  { id: 'drilldown', name: 'DrilldownAgent', label: '多轮下钻', preferred: 'GPT', model: '待命', status: 'pending', query_count: 0, duration_ms: 0, summary: '等待启动' },
  { id: 'causal', name: 'CausalAgent', label: '因果联查', preferred: 'DeepSeek', model: '待命', status: 'pending', query_count: 0, duration_ms: 0, summary: '等待启动' },
  { id: 'reporter', name: 'ReporterAgent', label: '报告撰写', preferred: 'Qwen', model: '待命', status: 'pending', query_count: 0, duration_ms: 0, summary: '等待启动' },
  { id: 'critic', name: 'CriticAgent', label: '反幻觉核验', preferred: 'Python硬校验', model: '待命', status: 'pending', query_count: 0, duration_ms: 0, summary: '等待启动' },
];

function fmtMetricVal(val: number, unit: string): string {
  if (!Number.isFinite(val)) return '—';
  if (unit === '%') return `${val.toFixed(2)}%`;
  if (unit === '元') {
    if (Math.abs(val) >= 1e8) return `${(val / 1e8).toFixed(2)} 亿元`;
    if (Math.abs(val) >= 1e4) return `${(val / 1e4).toFixed(2)} 万元`;
    return `${val.toLocaleString('zh-CN', { maximumFractionDigits: 2 })} 元`;
  }
  if (Number.isInteger(val)) return `${val.toLocaleString('zh-CN')} ${unit}`.trim();
  return `${val.toLocaleString('zh-CN', { maximumFractionDigits: 2 })} ${unit}`.trim();
}

function ContributionChart({
  items,
  unit,
  theme,
  title,
}: {
  items: AnomalyDimensionItem[];
  unit: string;
  theme: ThemeName;
  title: string;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || items.length === 0) return;
    const chart = echarts.init(el);
    const t = chartTokens(theme);
    const top = [...items].slice(0, 8).reverse();

    chart.setOption({
      backgroundColor: 'transparent',
      tooltip: {
        ...glassTooltip(theme),
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        formatter: (params: unknown) => {
          const arr = Array.isArray(params) ? params : [params];
          const p = arr[0] as { dataIndex?: number };
          const row = top[p?.dataIndex ?? 0];
          if (!row) return '';
          return (
            `<div style="font-weight:600;margin-bottom:4px">${row.label}</div>` +
            `<div>基期：<b>${fmtMetricVal(row.baseline, unit)}</b></div>` +
            `<div>当期：<b>${fmtMetricVal(row.current, unit)}</b></div>` +
            `<div>变动：<b>${row.delta >= 0 ? '+' : ''}${fmtMetricVal(row.delta, unit)}</b>（${row.pct_change >= 0 ? '+' : ''}${row.pct_change.toFixed(1)}%）</div>` +
            `<div>拉动贡献：<b>${row.contribution_pct >= 0 ? '+' : ''}${row.contribution_pct.toFixed(1)}%</b></div>`
          );
        },
      },
      grid: { left: 108, right: 56, top: 26, bottom: 26 },
      xAxis: {
        type: 'value',
        name: unit === '%' ? 'pp 变动' : '拉动贡献 %',
        nameTextStyle: { color: t.muted, fontSize: 11 },
        axisLabel: { color: t.muted, fontSize: 11, formatter: (v: number) => `${v > 0 ? '+' : ''}${v}${unit === '%' ? 'pp' : '%'}` },
        splitLine: { lineStyle: { color: t.gridLine } },
      },
      yAxis: {
        type: 'category',
        data: top.map((r) => r.label),
        axisLine: { lineStyle: { color: t.gridLine } },
        axisTick: { show: false },
        axisLabel: { color: t.ink, fontSize: 12 },
      },
      series: [
        {
          name: title,
          type: 'bar',
          barMaxWidth: 22,
          data: top.map((r) => {
            const metricVal = unit === '%' ? r.delta : r.contribution_pct;
            const isPos = metricVal >= 0;
            return {
              value: Number(metricVal.toFixed(2)),
              itemStyle: {
                borderRadius: isPos ? [0, 6, 6, 0] : [6, 0, 0, 6],
                color: isPos
                  ? new echarts.graphic.LinearGradient(0, 0, 1, 0, [
                      { offset: 0, color: 'rgba(16, 185, 129, 0.55)' },
                      { offset: 1, color: '#34d399' },
                    ])
                  : new echarts.graphic.LinearGradient(0, 0, 1, 0, [
                      { offset: 0, color: '#fb7185' },
                      { offset: 1, color: 'rgba(244, 63, 94, 0.55)' },
                    ]),
              },
            };
          }),
          label: {
            show: true,
            position: 'outside',
            color: t.muted,
            fontSize: 11,
            formatter: (p: { value?: unknown }) => {
              const v = Number(p.value ?? 0);
              return `${v >= 0 ? '+' : ''}${v.toFixed(1)}${unit === '%' ? 'pp' : '%'}`;
            },
          },
        },
      ],
    });

    const onResize = () => chart.resize();
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      chart.dispose();
    };
  }, [items, theme, title, unit]);

  return <div ref={ref} className="anom-contrib-chart" />;
}

export function AnomalyHubView({ account, mode, theme, initialContext, onConsumeContext, onToast }: Props) {
  const isAdmin = mode === 'live' && account.role === 'admin';
  const [meta, setMeta] = useState<AnomalyPresetsResponse | null>(null);
  const [question, setQuestion] = useState('');
  const [allow2027, setAllow2027] = useState(false);
  const [useLiveLlm, setUseLiveLlm] = useState(isAdmin);
  const [running, setRunning] = useState(false);
  const [agents, setAgents] = useState<AnomalyAgentRun[]>(DEFAULT_AGENT_SLOTS);
  const [liveQueryCount, setLiveQueryCount] = useState(0);
  const [retryNotice, setRetryNotice] = useState<string | null>(null);
  const [result, setResult] = useState<AnomalyResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeDimIdx, setActiveDimIdx] = useState(0);
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [highlightTag, setHighlightTag] = useState<string | null>(null);
  const [copiedTag, setCopiedTag] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const evidenceRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setUseLiveLlm(isAdmin);
  }, [isAdmin]);

  useEffect(() => {
    api.anomalyPresets()
      .then((res) => {
        setMeta(res);
        setAgents((prev) =>
          prev.map((slot) => {
            const r = res.agents.find((a) => a.id === slot.id);
            return r ? { ...slot, model: r.active_model, preferred: r.preferred, is_heterogeneous: r.is_heterogeneous } : slot;
          }),
        );
      })
      .catch(() => {});
  }, []);

  const launchAnalysis = useCallback(
    async (ctx: AnomalyContext) => {
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;

      setRunning(true);
      setError(null);
      setRetryNotice(null);
      setResult(null);
      setActiveDimIdx(0);
      setLiveQueryCount(0);
      setHighlightTag(null);
      if (ctx.question) setQuestion(ctx.question);
      if (ctx.allow_2027) setAllow2027(true);

      setAgents(
        DEFAULT_AGENT_SLOTS.map((slot) => {
          const r = meta?.agents.find((a) => a.id === slot.id);
          return {
            ...slot,
            model: r ? r.active_model : slot.model,
            status: 'pending',
            query_count: 0,
            duration_ms: 0,
            summary: '排队等待',
          };
        }),
      );

      try {
        const finalRes = await anomalyAnalyzeStream(
          {
            ...ctx,
            allow_2027: Boolean(ctx.allow_2027 ?? allow2027),
            use_llm: isAdmin && useLiveLlm,
          },
          {
            onAgentStart: (ag) => {
              if (ctrl.signal.aborted) return;
              setAgents((prev) => prev.map((a) => (a.id === ag.id ? { ...a, ...ag, status: 'running' } : a)));
            },
            onAgentDone: (ag) => {
              if (ctrl.signal.aborted) return;
              setAgents((prev) => prev.map((a) => (a.id === ag.id ? { ...a, ...ag } : a)));
            },
            onEvidence: (ev) => {
              if (ctrl.signal.aborted) return;
              setLiveQueryCount(ev.query_count);
            },
            onCriticRetry: (info) => {
              if (ctrl.signal.aborted) return;
              setRetryNotice(`CriticAgent 检测到 ${info.issues.length} 项偏差（${info.feedback}），已通过 LangGraph 条件边打回 ReporterAgent 重写…`);
            },
          },
          ctrl.signal,
        );
        if (ctrl.signal.aborted) return;
        setResult(finalRes);
        if (finalRes.agents?.length) setAgents(finalRes.agents);
        setLiveQueryCount(finalRes.query_count);
        onToast(
          finalRes.cached
            ? `已命中预置归因缓存（${finalRes.query_count} 条 SQL 证据，0 Token）`
            : `多智能体归因完成（${finalRes.query_count} 次只读查数 · ${formatDurationMs(finalRes.total_ms)}）`,
          'ok',
        );
      } catch (err) {
        if ((err as Error).name === 'AbortError' || ctrl.signal.aborted) return;
        const msg = (err as Error).message || '归因分析执行失败，请重试。';
        setError(msg);
        onToast(msg, 'err');
      } finally {
        if (abortRef.current === ctrl) {
          abortRef.current = null;
          setRunning(false);
        }
      }
    },
    [allow2027, isAdmin, meta?.agents, onToast, useLiveLlm],
  );

  // Auto-launch when jumping from Ask AnswerCard AnomalyBanner
  useEffect(() => {
    if (!initialContext) return;
    const ctx = { ...initialContext };
    onConsumeContext();
    void launchAnalysis(ctx);
  }, [initialContext, launchAnalysis, onConsumeContext]);

  const visiblePresets = useMemo(() => {
    const all = meta?.presets ?? [];
    return allow2027 ? all : all.filter((p) => !p.is_2027);
  }, [allow2027, meta?.presets]);

  const jumpToEvidence = (tag: string) => {
    setEvidenceOpen(true);
    setHighlightTag(tag);
    requestAnimationFrame(() => {
      evidenceRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  const renderWithTraceLinks = (text: string) => {
    const parts = text.split(/(\[T\d+\]|\*\*[^*]+\*\*)/g);
    return parts.map((p, i) => {
      const mTag = p.match(/^\[(T\d+)\]$/);
      if (mTag) {
        return (
          <button
            key={i}
            type="button"
            className="anom-cite-btn"
            onClick={() => jumpToEvidence(mTag[1])}
            title={`点击核对证据 ${mTag[1]} 的参数化只读 SQL`}
          >
            {p}
          </button>
        );
      }
      if (p.startsWith('**') && p.endsWith('**')) {
        return <strong key={i}>{p.slice(2, -2)}</strong>;
      }
      return <span key={i}>{p}</span>;
    });
  };

  const copySql = async (tag: string, sql: string) => {
    try {
      await navigator.clipboard.writeText(sql);
      setCopiedTag(tag);
      setTimeout(() => setCopiedTag(null), 1600);
    } catch {
      /* ignore */
    }
  };

  const handlePresetClick = (preset: AnomalyPreset) => {
    void launchAnalysis({
      preset_id: preset.id,
      metric: preset.metric,
      start: preset.start,
      end: preset.end,
      baseline_start: preset.baseline_start,
      baseline_end: preset.baseline_end,
      currency: preset.currency,
      filters: preset.filters,
      question: preset.question,
      allow_2027: preset.is_2027 || allow2027,
    });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const q = question.trim();
    if (!q || running) return;
    void launchAnalysis({ question: q, allow_2027: allow2027 });
  };

  const activeDim = result?.dimensions?.[activeDimIdx] ?? result?.dimensions?.[0] ?? null;

  return (
    <div className="anom-hub">
      <header className="anom-hero">
        <div className="anom-hero-top">
          <div className="anom-hero-title">
            <span className="anom-hero-icon">
              <Sparkles size={18} />
            </span>
            <div>
              <h2>✦ 经营异动归因多智能体</h2>
              <p>
                5 角色异构模型协同（Planner → Drilldown → Causal → Reporter ⇄ Critic）· 零裸 SQL · 零大模型心算 · 全程 trace_id 溯源
              </p>
            </div>
          </div>

          <div className="anom-hero-pills">
            <span className="anom-meta-pill">
              <Cpu size={12} />
              {meta?.orchestrator === 'langgraph' ? 'LangGraph StateGraph' : 'Python StateGraph'}
            </span>
            <span className="anom-meta-pill">
              <Database size={12} />
              {meta?.warehouse || 'finance_qa_2027'}（4年全口径）
            </span>
            <label className={`anom-toggle-pill ${allow2027 ? 'is-on' : ''}`}>
              <input
                type="checkbox"
                checked={allow2027}
                onChange={(e) => setAllow2027(e.target.checked)}
              />
              <CalendarClock size={12} />
              <span>预演 2027 剧本</span>
            </label>
            {isAdmin && (
              <label className={`anom-toggle-pill ${useLiveLlm ? 'is-on' : ''}`} title="管理员可切换实时异构大模型协同或 0-Token 确定性快速推演">
                <input
                  type="checkbox"
                  checked={useLiveLlm}
                  onChange={(e) => setUseLiveLlm(e.target.checked)}
                />
                <Bot size={12} />
                <span>{useLiveLlm ? '多模型协同' : '0-Token 确定性'}</span>
              </label>
            )}
          </div>
        </div>

        <form className="anom-search-bar" onSubmit={handleSubmit}>
          <input
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="输入自然语言异动归因问题，例如：为什么近期放款金额大幅下降？定位分行、产品与风控规则原因…"
            disabled={running}
          />
          <button type="submit" className="anom-run-btn" disabled={running || !question.trim()}>
            {running ? <Loader2 size={15} className="spin" /> : <Play size={14} />}
            <span>{running ? '归因推演中…' : '启动归因分析'}</span>
          </button>
        </form>

        {/* Curated Scenarios Grid */}
        <div className="anom-presets-section">
          <div className="anom-section-label">
            <span>经典金融异动剧本 · 一键启动（{visiblePresets.length} 个场景{allow2027 ? ' · 已展开 2027 Q1–Q4' : ''}）</span>
            {!isAdmin && <span className="anom-guard-chip">只读保护：0 Token 真实 SQL 确定性推演</span>}
          </div>
          <div className="anom-preset-grid">
            {visiblePresets.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={`anom-preset-card ${preset.is_2027 ? 'is-2027' : ''} ${result?.preset_id === preset.id ? 'is-active' : ''}`}
                disabled={running}
                onClick={() => handlePresetClick(preset)}
              >
                <div className="anom-preset-head">
                  <span className="anom-preset-code">{preset.code}</span>
                  <span className="anom-preset-tag">{preset.tag}</span>
                </div>
                <strong>{preset.title}</strong>
                <p>{preset.subtitle}</p>
                <span className="anom-preset-period num">{preset.start} ~ {preset.end}</span>
              </button>
            ))}
          </div>
        </div>
      </header>

      {/* 5-Agent Live SSE Telemetry Bar */}
      <section className="anom-agents-bar" aria-label="多智能体实时运行状态">
        <div className="anom-agents-head">
          <span>
            <Bot size={14} /> 5-Agent 实时协同拓扑（含模型路由 · 查数次数 · 耗时）
          </span>
          <span className="num anom-agents-stats">
            累计受控 SQL 查数 <b>{liveQueryCount}</b> / {meta?.max_queries_per_run ?? 18} 次
            {result ? ` · 总耗时 ${formatDurationMs(result.total_ms)}` : ''}
          </span>
        </div>

        <div className="anom-agents-track">
          {agents.map((ag) => (
            <div key={ag.id} className={`anom-agent-card is-${ag.status}`}>
              <div className="anom-agent-top">
                <span className="anom-agent-name">
                  {ag.status === 'done' ? (
                    <CheckCircle2 size={13} />
                  ) : ag.status === 'running' ? (
                    <Loader2 size={13} className="spin" />
                  ) : ag.status === 'retry' ? (
                    <RefreshCw size={13} className="spin" />
                  ) : (
                    <span className="anom-agent-dot" />
                  )}
                  <strong>{ag.name}</strong>
                </span>
                <span className="anom-agent-role">{ag.label}</span>
              </div>
              <div className="anom-agent-model" title={`推荐异构族：${ag.preferred}`}>
                <Cpu size={11} />
                <span>{ag.model}</span>
              </div>
              <div className="anom-agent-foot num">
                <span>查数 {ag.query_count} 次</span>
                <span>{ag.duration_ms > 0 ? formatDurationMs(ag.duration_ms) : ag.status === 'running' ? '运行中' : '—'}</span>
              </div>
              <div className="anom-agent-summary" title={ag.summary}>{ag.summary}</div>
            </div>
          ))}
        </div>

        {retryNotice && (
          <div className="anom-retry-banner" role="status">
            <RefreshCw size={13} />
            <span>{retryNotice}</span>
          </div>
        )}
      </section>

      {error && (
        <div className="anom-error-box" role="alert">
          <AlertTriangle size={16} />
          <span>{error}</span>
        </div>
      )}

      {result && (
        <div className="anom-results">
          {/* Headline KPI + Critic Anti-Hallucination Badge */}
          <section className="anom-headline-card">
            <div className="anom-hl-main">
              <div className="anom-hl-title">
                <span className="anom-hl-metric">{result.headline.metric_name}</span>
                <span className={`anom-hl-badge ${result.headline.direction === 'up' ? 'is-up' : result.headline.direction === 'down' ? 'is-down' : ''}`}>
                  {result.headline.direction === 'up' ? <TrendingUp size={13} /> : result.headline.direction === 'down' ? <TrendingDown size={13} /> : <Activity size={13} />}
                  {result.headline.unit === '%'
                    ? `${result.headline.delta >= 0 ? '+' : ''}${result.headline.delta.toFixed(2)}pp (${result.headline.pct_change >= 0 ? '+' : ''}${result.headline.pct_change.toFixed(1)}%)`
                    : `${result.headline.pct_change >= 0 ? '+' : ''}${result.headline.pct_change.toFixed(1)}%`}
                </span>
                {result.cached && <span className="anom-cache-pill">缓存极速回放</span>}
              </div>

              <div className="anom-hl-nums">
                <div className="anom-hl-col">
                  <span>当期（{result.headline.current_period}）</span>
                  <strong className="num">{fmtMetricVal(result.headline.current, result.headline.unit)}</strong>
                </div>
                <div className="anom-hl-col">
                  <span>对照基期（{result.headline.baseline_period}）</span>
                  <strong className="num muted">{fmtMetricVal(result.headline.baseline, result.headline.unit)}</strong>
                </div>
                <div className="anom-hl-col">
                  <span>绝对差值（Python 精算）</span>
                  <strong className={`num ${result.headline.delta >= 0 ? 'pos' : 'neg'}`}>
                    {result.headline.delta >= 0 ? '+' : ''}
                    {fmtMetricVal(result.headline.delta, result.headline.unit)}
                  </strong>
                </div>
              </div>
            </div>

            <div className={`anom-critic-box ${result.critic.passed ? 'is-pass' : 'is-warn'}`}>
              <div className="anom-critic-head">
                <ShieldCheck size={15} />
                <strong>
                  {result.critic.passed ? 'CriticAgent 反幻觉核验通过' : 'CriticAgent 发现偏差'}
                  {result.critic.retried ? '（经打回重写修正）' : ''}
                </strong>
              </div>
              <ul className="anom-critic-checks">
                {result.critic.checks.map((ck, idx) => (
                  <li key={idx} className={ck.passed ? 'ok' : 'fail'}>
                    {ck.passed ? <Check size={11} /> : <AlertTriangle size={11} />}
                    <span>{ck.name}：{ck.detail}</span>
                  </li>
                ))}
              </ul>
            </div>
          </section>

          {/* Contribution Decomposition Chart + Nested Round-2 Drilldown */}
          {result.dimensions.length > 0 && activeDim && (
            <section className="anom-panel">
              <div className="anom-panel-head">
                <div className="anom-panel-title">
                  <Layers size={15} />
                  <h3>维度正负拉动贡献度拆解</h3>
                </div>
                <div className="anom-dim-tabs">
                  {result.dimensions.map((d, i) => (
                    <button
                      key={d.dimension}
                      type="button"
                      className={`anom-dim-tab ${i === activeDimIdx ? 'is-active' : ''}`}
                      onClick={() => setActiveDimIdx(i)}
                    >
                      按{d.dimension_label}
                    </button>
                  ))}
                </div>
              </div>

              <ContributionChart
                items={activeDim.items}
                unit={result.headline.unit}
                theme={theme}
                title={activeDim.dimension_label}
              />

              {result.nested_drilldown && result.nested_drilldown.items.length > 0 && (
                <div className="anom-nested-box">
                  <div className="anom-nested-head">
                    <GitBranch size={13} />
                    <strong>
                      二轮动态深钻：锁定「{result.nested_drilldown.filter_label}」→ 按{result.nested_drilldown.dimension_label}拆解
                    </strong>
                    <button
                      type="button"
                      className="anom-cite-btn"
                      onClick={() => jumpToEvidence(result.nested_drilldown!.trace_tag)}
                    >
                      [{result.nested_drilldown.trace_tag}]
                    </button>
                  </div>
                  <div className="anom-nested-grid">
                    {result.nested_drilldown.items.slice(0, 4).map((it) => (
                      <div key={it.label} className="anom-nested-item">
                        <span className="anom-nested-lbl">{it.label}</span>
                        <strong className={`num ${it.delta >= 0 ? 'pos' : 'neg'}`}>
                          {it.pct_change >= 0 ? '+' : ''}{it.pct_change.toFixed(1)}%
                        </strong>
                        <small className="num">
                          {fmtMetricVal(it.baseline, result.headline.unit)} → {fmtMetricVal(it.current, result.headline.unit)}
                        </small>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </section>
          )}

          {/* Causal Cross-Metric Findings */}
          {result.causal_findings.length > 0 && (
            <section className="anom-panel">
              <div className="anom-panel-head">
                <div className="anom-panel-title">
                  <Activity size={15} />
                  <h3>CausalAgent 跨指标因果联查证据</h3>
                </div>
              </div>
              <div className="anom-causal-grid">
                {result.causal_findings.map((cf) => (
                  <div key={cf.metric_code} className={`anom-causal-card sig-${cf.signal}`}>
                    <div className="anom-causal-top">
                      <strong>{cf.metric_name}</strong>
                      <span className="anom-causal-sig">
                        {cf.signal === 'strong_causal' ? '强因果联动' : cf.signal === 'corroborating' ? '辅助印证' : '平稳对照'}
                      </span>
                    </div>
                    <div className="anom-causal-rel">{cf.relation}</div>
                    <div className="anom-causal-vals num">
                      <span>{fmtMetricVal(cf.baseline, cf.unit)} → <b>{fmtMetricVal(cf.current, cf.unit)}</b></span>
                      <em className={cf.pct_change >= 0 ? 'pos' : 'neg'}>
                        {cf.pct_change >= 0 ? '+' : ''}{cf.pct_change.toFixed(1)}%
                      </em>
                    </div>
                    {cf.top_breakdown && cf.top_breakdown.length > 0 && (
                      <div className="anom-causal-chips">
                        {cf.top_breakdown.slice(0, 3).map((b) => (
                          <span key={b.label} className="anom-causal-chip">
                            {b.label} ({b.baseline.toFixed(0)}→{b.current.toFixed(0)})
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="anom-causal-foot">
                      <button type="button" className="anom-cite-btn" onClick={() => jumpToEvidence(cf.trace_tag)}>
                        [{cf.trace_tag}] SQL 证据
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Multi-Round Reasoning Timeline + Executive Diagnosis Report */}
          <div className="anom-two-col">
            <section className="anom-panel">
              <div className="anom-panel-head">
                <div className="anom-panel-title">
                  <GitBranch size={15} />
                  <h3>多轮下钻推理时间线</h3>
                </div>
              </div>
              <ol className="anom-timeline">
                {result.timeline.map((step, i) => (
                  <li key={i} className="anom-tl-item">
                    <span className="anom-tl-badge">R{step.round}</span>
                    <div className="anom-tl-body">
                      <div className="anom-tl-top">
                        <strong>{step.title}</strong>
                        <small>{step.agent}</small>
                      </div>
                      <p>{renderWithTraceLinks(step.detail)}</p>
                    </div>
                  </li>
                ))}
              </ol>
            </section>

            <section className="anom-panel">
              <div className="anom-panel-head">
                <div className="anom-panel-title">
                  <Sparkles size={15} />
                  <h3>ReporterAgent 中文经营诊断报告</h3>
                </div>
              </div>
              <div className="anom-report-body">
                {result.report.markdown_report.split('\n').map((line, i) => {
                  const t = line.trim();
                  if (!t) return <div key={i} className="anom-md-gap" />;
                  if (t.startsWith('### ')) return <h4 key={i}>{t.slice(4)}</h4>;
                  if (t.startsWith('## ')) return <h4 key={i}>{t.slice(3)}</h4>;
                  return <p key={i}>{renderWithTraceLinks(t)}</p>;
                })}
              </div>
            </section>
          </div>

          {/* Clickable Trace ID & Parameterized Read-Only SQL Evidence Drawer */}
          <section className="anom-panel anom-evidence-panel" ref={evidenceRef}>
            <button
              type="button"
              className="anom-evidence-toggle"
              aria-expanded={evidenceOpen}
              onClick={() => setEvidenceOpen((v) => !v)}
            >
              <span className="anom-panel-title">
                <Terminal size={15} />
                <strong>可核验 trace_id 与参数化只读 SQL 证据抽屉（共 {result.evidence.length} 条）</strong>
              </span>
              <span className="anom-evidence-hint">
                {evidenceOpen ? '收起证据' : '展开核对 SQL'}
                <ChevronDown size={15} className={evidenceOpen ? 'is-open' : ''} />
              </span>
            </button>

            {evidenceOpen && (
              <div className="anom-evidence-list">
                {result.evidence.map((ev) => (
                  <div
                    key={ev.tag}
                    className={`anom-ev-item ${highlightTag === ev.tag ? 'is-highlighted' : ''}`}
                  >
                    <div className="anom-ev-head">
                      <span className="anom-ev-tag">[{ev.tag}]</span>
                      <strong>{ev.purpose}</strong>
                      <span className="anom-ev-meta num">
                        {ev.agent} · {ev.period} · {ev.row_count} 行 · {formatDurationMs(ev.elapsed_ms)}
                      </span>
                      <button
                        type="button"
                        className="sql-copy-btn"
                        onClick={() => copySql(ev.tag, `${ev.sql}\n-- 绑定参数: ${JSON.stringify(ev.parameters)}`)}
                      >
                        {copiedTag === ev.tag ? <Check size={12} /> : <Copy size={12} />}
                        <span>{copiedTag === ev.tag ? '已复制' : '复制 SQL'}</span>
                      </button>
                    </div>
                    <div className="anom-ev-trace num">TRACE ID · {ev.trace_id}</div>
                    <pre className="sql-block anom-ev-sql">
                      <code dangerouslySetInnerHTML={{ __html: highlightSql(ev.sql) }} />
                    </pre>
                    <div className="anom-ev-params num">绑定参数：{JSON.stringify(ev.parameters)}</div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
