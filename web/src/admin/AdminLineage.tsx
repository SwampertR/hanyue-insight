import * as echarts from 'echarts';
import {
  ArrowRight,
  Box,
  GitBranch,
  Layers,
  Network,
  RefreshCw,
  Search,
  Sparkles,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { chartAnimation, chartTokens, glassTooltip } from '../lib/chartTheme';
import { escapeHtml } from '../lib/format';
import type { Graph3DLink, Graph3DNode } from '../three/Graph3DCanvas';
import type { LineageGraphData, LineageNode, ThemeName } from '../types';
import { CountUp } from '../ui/CountUp';
import { useReducedMotionSafe } from '../ui/motion';

const Graph3DCanvas = lazy(() =>
  import('../three/Graph3DCanvas').then((m) => ({ default: m.Graph3DCanvas })),
);

interface Props {
  theme: ThemeName;
  onToast: (msg: string, tone?: 'ok' | 'warn' | 'err') => void;
}

// 分类光学色阶：[0: RBAC 权限组 -> 珊瑚红, 1: MySQL 物理表/FK -> 天青, 2: 金融语义指标 -> 香槟琥珀金]
const CAT_COLORS_DARK = ['#FB7185', '#38BDF8', '#F5B74F'];
const CAT_COLORS_LIGHT = ['#E11D48', '#0284C7', '#B7791F'];

export function AdminLineage({ theme, onToast }: Props) {
  const reducedMotion = useReducedMotionSafe();
  const [data, setData] = useState<LineageGraphData | null>(null);
  const [loading, setLoading] = useState(true);
  const [layout, setLayout] = useState<'3d' | 'force' | 'circular'>('3d');
  const [showFk, setShowFk] = useState(true);
  const [showMetric, setShowMetric] = useState(true);
  const [showRbac, setShowRbac] = useState(true);
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<LineageNode | null>(null);

  const chartRef = useRef<HTMLDivElement>(null);
  const chartInstRef = useRef<echarts.ECharts | null>(null);
  const dataRef = useRef<LineageGraphData | null>(null);
  dataRef.current = data;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.adminLineage();
      setData(res);
      const pref = res.nodes.find((n) => n.id === 'tbl:loan_contract') ?? res.nodes[0] ?? null;
      setSelected((cur) => (cur ? res.nodes.find((n) => n.id === cur.id) ?? pref : pref));
    } catch (e) {
      onToast((e as Error).message || '加载 MySQL 血缘图谱失败', 'err');
    } finally {
      setLoading(false);
    }
  }, [onToast]);

  useEffect(() => {
    load();
  }, [load]);

  const filteredLinks = useMemo(() => {
    if (!data || !Array.isArray(data.links)) return [];
    return data.links.filter((l) => {
      if (l.kind === 'fk' && !showFk) return false;
      if (l.kind === 'metric' && !showMetric) return false;
      if (l.kind === 'rbac' && !showRbac) return false;
      return true;
    });
  }, [data, showFk, showMetric, showRbac]);

  const nodes3D = useMemo<Graph3DNode[]>(() => {
    if (!data || !Array.isArray(data.nodes)) return [];
    const palette = theme === 'dark' ? CAT_COLORS_DARK : CAT_COLORS_LIGHT;
    return data.nodes.map((n) => ({
      id: n.id,
      name: n.name,
      category: n.category,
      size: n.symbolSize,
      color: palette[n.category] ?? '#38BDF8',
      subtitle: n.meta?.display_name
        ? `${n.meta.display_name} · ${n.meta.domain ?? n.meta.type ?? ''}`
        : String(n.meta?.type ?? ''),
    }));
  }, [data, theme]);

  const links3D = useMemo<Graph3DLink[]>(() => {
    const tokens = chartTokens(theme);
    return filteredLinks.map((l) => ({
      source: l.source,
      target: l.target,
      label: l.label,
      color: l.kind === 'fk' ? tokens.sky : l.kind === 'metric' ? tokens.gold : tokens.neg,
    }));
  }, [filteredLinks, theme]);

  const hasData = Boolean(data);
  const is2D = layout !== '3d';
  useEffect(() => {
    const el = chartRef.current;
    if (!is2D || !el || !hasData) return;
    const chart = echarts.init(el);
    chartInstRef.current = chart;
    chart.on('click', (params: unknown) => {
      const p = params as { dataType?: string; data?: { id?: string } };
      if (p.dataType === 'node' && p.data?.id) {
        const hit = dataRef.current?.nodes.find((n) => n.id === p.data?.id) ?? null;
        if (hit) setSelected(hit);
      }
    });
    const ro = new ResizeObserver(() => chart.resize());
    ro.observe(el);
    return () => { ro.disconnect(); chart.dispose(); chartInstRef.current = null; };
  }, [hasData, is2D]);

  useEffect(() => {
    const chart = chartInstRef.current;
    if (layout === '3d' || !chart || !data) return;
    const tokens = chartTokens(theme);
    const catColors = tokens.dark ? CAT_COLORS_DARK : CAT_COLORS_LIGHT;
    const tooltipBase = glassTooltip(theme, 'item');
    const anim = chartAnimation(reducedMotion);
    const q = search.trim().toLowerCase();

    // 计算当前选中节点的上下游邻接集合，选中时非相关节点优雅降暗
    const neighborSet = new Set<string>();
    if (selected) {
      neighborSet.add(selected.id);
      for (const l of filteredLinks) {
        if (l.source === selected.id) neighborSet.add(l.target);
        if (l.target === selected.id) neighborSet.add(l.source);
      }
    }
    const hasFocusSelection = Boolean(selected && !q && neighborSet.size > 1);

    const nodes = data.nodes.map((n) => {
      const matched = q ? `${n.name} ${n.meta.display_name ?? ''} ${n.meta.code ?? ''}`.toLowerCase().includes(q) : false;
      const isSelected = selected?.id === n.id;
      const inNeighborhood = !hasFocusSelection || neighborSet.has(n.id);
      const baseColor = catColors[n.category] ?? tokens.sky;
      return {
        id: n.id,
        name: n.name,
        category: n.category,
        symbolSize: matched || isSelected ? n.symbolSize + 10 : n.symbolSize,
        value: n.meta.row_count ?? n.meta.unit ?? n.meta.type,
        itemStyle: {
          color: baseColor,
          opacity: matched ? 1 : inNeighborhood ? 0.96 : 0.22,
          borderColor: matched || isSelected ? tokens.gold : tokens.surfaceBg,
          borderWidth: matched || isSelected ? 3.2 : 1.8,
          shadowBlur: matched || isSelected ? 26 : inNeighborhood ? 14 : 4,
          shadowColor: matched || isSelected ? 'rgba(245, 183, 79, 0.72)' : baseColor,
        },
        label: {
          show: n.category !== 2 || n.symbolSize >= 26 || matched || isSelected || (hasFocusSelection && inNeighborhood),
          color: tokens.inkStrong,
          opacity: matched || inNeighborhood ? 1 : 0.28,
          fontSize: n.category === 0 || isSelected ? 12 : 10.5,
          fontWeight: n.category === 0 || matched || isSelected ? 650 : 450,
        },
      };
    });

    const links = filteredLinks.map((l) => {
      const linkColor =
        l.kind === 'fk' ? tokens.sky : l.kind === 'metric' ? tokens.gold : tokens.neg;
      const isRelatedEdge = Boolean(selected && (l.source === selected.id || l.target === selected.id));
      return {
        source: l.source,
        target: l.target,
        value: l.label,
        lineStyle: {
          color: linkColor,
          width: isRelatedEdge ? 2.6 : l.kind === 'metric' ? 1.8 : 1.25,
          opacity: hasFocusSelection ? (isRelatedEdge ? 0.95 : 0.08) : l.kind === 'rbac' ? 0.36 : 0.62,
          curveness: 0.25,
          shadowBlur: isRelatedEdge ? 12 : 6,
          shadowColor: linkColor,
        },
      };
    });

    chart.setOption({
      ...anim,
      backgroundColor: 'transparent',
      tooltip: {
        ...tooltipBase,
        formatter: (params: unknown) => {
          const p = params as { dataType: string; data: { id?: string; source?: string; target?: string; value?: string } };
          if (p.dataType === 'edge') {
            const src = escapeHtml(p.data.source?.replace(/^[a-z]+:/, ''));
            const dst = escapeHtml(p.data.target?.replace(/^[a-z]+:/, ''));
            return `<b>血缘连线</b><br/>${src} → ${dst}<br/>关系：${escapeHtml(p.data.value)}`;
          }
          const node = data.nodes.find((x) => x.id === p.data.id);
          if (!node) return '';
          const m = node.meta;
          const extra =
            node.category === 1
              ? `中文名：${escapeHtml(m.display_name || node.name)}<br/>业务域：${escapeHtml(m.domain)}<br/>权限组：${escapeHtml(m.owner_group)}<br/>行数：${Number(m.row_count || 0).toLocaleString()}`
              : node.category === 2
                ? `编码：${escapeHtml(m.code)}<br/>单位：${escapeHtml(m.unit)}<br/>公式：${escapeHtml(m.formula)}`
                : `编码：${escapeHtml(m.code)}<br/>${escapeHtml(m.desc || '')}`;
          return `<b>${escapeHtml(node.name)}</b> <span style="opacity:.7">(${escapeHtml(m.type)})</span><br/>${extra}`;
        },
      },
      legend: [
        {
          top: 8,
          left: 12,
          textStyle: { color: tokens.ink, fontSize: 12 },
          data: data.categories.map((c) => c.name),
        },
      ],
      series: [
        {
          type: 'graph',
          layout,
          data: nodes,
          links,
          categories: data.categories.map((c, idx) => ({ name: c.name, itemStyle: { color: catColors[idx] ?? tokens.sky } })),
          roam: true,
          draggable: true,
          emphasis: {
            focus: 'adjacency',
            lineStyle: { width: 3.4, opacity: 1 },
          },
          blur: {
            itemStyle: { opacity: 0.16 },
            lineStyle: { opacity: 0.06 },
          },
          force:
            layout === 'force'
              ? {
                  repulsion: 260,
                  edgeLength: [55, 130],
                  gravity: 0.08,
                }
              : undefined,
          circular: layout === 'circular' ? { rotateLabel: true } : undefined,
          edgeSymbol: ['none', 'arrow'],
          edgeSymbolSize: [3, 8],
        },
      ],
    });

  }, [data, filteredLinks, layout, reducedMotion, search, selected, theme]);

  const relatedEdges = useMemo(() => {
    if (!selected || !data) return { upstream: [], downstream: [] };
    const nodeMap = new Map(data.nodes.map((n) => [n.id, n]));
    const upstream = filteredLinks
      .filter((l) => l.target === selected.id)
      .map((l) => ({ node: nodeMap.get(l.source), label: l.label, kind: l.kind }))
      .filter((x) => x.node);
    const downstream = filteredLinks
      .filter((l) => l.source === selected.id)
      .map((l) => ({ node: nodeMap.get(l.target), label: l.label, kind: l.kind }))
      .filter((x) => x.node);
    return { upstream, downstream };
  }, [selected, data, filteredLinks]);

  return (
    <div className="adm-page">
      <div className="adm-head">
        <div>
          <span className="adm-eyebrow">LIVE MYSQL FK TOPOLOGY & SEMANTIC LINEAGE GRAPH</span>
          <h2>数据血缘图谱与指标拓扑可视化</h2>
          <p>
            实时解析 MySQL <code>information_schema.KEY_COLUMN_USAGE</code> 真实外键约束与语义层映射，全景穿透「<strong>金融语义指标 → MySQL 物理表 → RBAC 权限组</strong>」三层血缘关系。
          </p>
        </div>
        <div className="adm-head-actions">
          <div className="adm-seg">
            <button type="button" className={layout === '3d' ? 'on' : ''} onClick={() => setLayout('3d')}>
              <Box size={13} /> 3D 宇宙星图
            </button>
            <button type="button" className={layout === 'force' ? 'on' : ''} onClick={() => setLayout('force')}>
              <Network size={13} /> 2D 力导向
            </button>
            <button type="button" className={layout === 'circular' ? 'on' : ''} onClick={() => setLayout('circular')}>
              <Layers size={13} /> 环形拓扑
            </button>
          </div>
          <button type="button" className="adm-btn ghost" onClick={load} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'spin' : ''} /> 重新探测
          </button>
        </div>
      </div>

      {/* Stats Strip */}
      <div className="adm-kpi-grid">
        <div className="adm-kpi ob-surface">
          <div className="adm-kpi-top">
            <span>MySQL 物理实表</span>
            <Layers size={15} className="tone-accent" />
          </div>
          <div className="adm-kpi-val">
            <strong>
              {data ? <CountUp key={`t-${data.stats.total_mysql_tables}`} value={data.stats.total_mysql_tables} /> : '—'}
            </strong>
            <em>张</em>
          </div>
          <span className="adm-kpi-sub">核心星图渲染 {data?.stats.graph_nodes ?? 0} 个高价值节点</span>
        </div>
        <div className="adm-kpi ob-surface">
          <div className="adm-kpi-top">
            <span>真实外键血缘约束</span>
            <GitBranch size={15} className="tone-pos" />
          </div>
          <div className="adm-kpi-val">
            <strong>
              {data ? <CountUp key={`fk-${data.stats.total_mysql_fks}`} value={data.stats.total_mysql_fks} /> : '—'}
            </strong>
            <em>条</em>
          </div>
          <span className="adm-kpi-sub">核心视图展示 {data?.stats.core_fk_edges ?? 0} 条表间外键</span>
        </div>
        <div className="adm-kpi ob-surface">
          <div className="adm-kpi-top">
            <span>血缘关联边总数</span>
            <Network size={15} className="tone-warn" />
          </div>
          <div className="adm-kpi-val">
            <strong>
              <CountUp key={`lk-${filteredLinks.length}`} value={filteredLinks.length} />
            </strong>
            <em>条</em>
          </div>
          <span className="adm-kpi-sub">支持拖拽缩放 · 选中即点亮上下游链路</span>
        </div>
        <div className="adm-kpi ob-surface ob-surface--gold">
          <div className="adm-kpi-top">
            <span>映射金融语义指标</span>
            <Sparkles size={15} className="tone-warn" />
          </div>
          <div className="adm-kpi-val">
            <strong>
              {data ? <CountUp key={`mt-${data.stats.metric_nodes}`} value={data.stats.metric_nodes} /> : '—'}
            </strong>
            <em>个</em>
          </div>
          <span className="adm-kpi-sub">每个指标精准溯源至底层业务实表</span>
        </div>
      </div>

      {/* Main Graph + Inspector Split */}
      <div className="adm-lineage-split">
        <section className="adm-card ob-surface adm-graph-card">
          <div className="adm-card-head wrap">
            <label className="adm-search lineage-search">
              <Search size={14} />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="高亮定位表名或指标（如 loan_contract / 逾期率）…"
              />
            </label>
            <div className="adm-filter-checks">
              <label className="adm-check-inline">
                <input type="checkbox" checked={showFk} onChange={(e) => setShowFk(e.target.checked)} />
                <span className="dot-legend fk" /> MySQL 外键
              </label>
              <label className="adm-check-inline">
                <input type="checkbox" checked={showMetric} onChange={(e) => setShowMetric(e.target.checked)} />
                <span className="dot-legend met" /> 指标血缘
              </label>
              <label className="adm-check-inline">
                <input type="checkbox" checked={showRbac} onChange={(e) => setShowRbac(e.target.checked)} />
                <span className="dot-legend rbac" /> 权限归属
              </label>
            </div>
          </div>

          <div className="adm-lineage-stage">
            <svg className="adm-lineage-streams" viewBox="0 0 800 500" preserveAspectRatio="none" aria-hidden="true">
              <path d="M 40 420 Q 260 220 460 260 T 760 80" className="lineage-flow-path p1" />
              <path d="M 80 120 Q 340 280 520 180 T 740 390" className="lineage-flow-path p2" />
            </svg>
            {layout === '3d' && data ? (
              <Suspense fallback={<div className="adm-empty">正在启动 3D 数据血缘宇宙星图…</div>}>
                <Graph3DCanvas
                  nodes={nodes3D}
                  links={links3D}
                  selectedId={selected?.id ?? null}
                  searchQuery={search}
                  theme={theme}
                  onSelectNode={(id) => {
                    const hit = data.nodes.find((n) => n.id === id) ?? null;
                    if (hit) setSelected(hit);
                  }}
                  className="adm-lineage-canvas"
                />
              </Suspense>
            ) : (
              <div ref={chartRef} className="adm-lineage-canvas" />
            )}
          </div>
        </section>

        {/* Right Inspector Drawer */}
        <aside className="adm-card ob-surface adm-lineage-inspector">
          <div className="adm-card-head">
            <h3>节点血缘详情</h3>
            {selected && <span className="adm-pill accent">{String(selected.meta.type || '')}</span>}
          </div>

          {selected ? (
            <div className="adm-inspector-body">
              <div className="adm-insp-title">
                <strong>{selected.name}</strong>
                {selected.meta.display_name && selected.meta.display_name !== selected.name && (
                  <span>{String(selected.meta.display_name)}</span>
                )}
              </div>

              <div className="adm-insp-meta">
                {selected.meta.domain && (
                  <div>
                    <em>业务域</em>
                    <b>{String(selected.meta.domain)}</b>
                  </div>
                )}
                {selected.meta.owner_group && (
                  <div>
                    <em>权限组</em>
                    <code>{String(selected.meta.owner_group)}</code>
                  </div>
                )}
                {selected.meta.row_count !== undefined && (
                  <div>
                    <em>实时行数</em>
                    <b>{Number(selected.meta.row_count).toLocaleString()} 行</b>
                  </div>
                )}
                {selected.meta.formula && (
                  <div className="full">
                    <em>聚合公式</em>
                    <code>{String(selected.meta.formula)}</code>
                  </div>
                )}
                {selected.meta.desc && (
                  <div className="full">
                    <em>说明</em>
                    <p>{String(selected.meta.desc)}</p>
                  </div>
                )}
              </div>

              <div className="adm-edge-block">
                <h4>上游依赖 / 引用 ({relatedEdges.upstream.length})</h4>
                <div className="adm-edge-list">
                  {relatedEdges.upstream.map((e, i) => (
                    <button
                      key={i}
                      type="button"
                      className="adm-edge-pill"
                      onClick={() => e.node && setSelected(e.node)}
                    >
                      <span>{e.node?.name}</span>
                      <ArrowRight size={11} />
                      <em>{e.label}</em>
                    </button>
                  ))}
                  {relatedEdges.upstream.length === 0 && <span className="adm-note">无上游入边</span>}
                </div>
              </div>

              <div className="adm-edge-block">
                <h4>下游流向 / 归属 ({relatedEdges.downstream.length})</h4>
                <div className="adm-edge-list">
                  {relatedEdges.downstream.map((e, i) => (
                    <button
                      key={i}
                      type="button"
                      className="adm-edge-pill"
                      onClick={() => e.node && setSelected(e.node)}
                    >
                      <em>{e.label}</em>
                      <ArrowRight size={11} />
                      <span>{e.node?.name}</span>
                    </button>
                  ))}
                  {relatedEdges.downstream.length === 0 && <span className="adm-note">无下游出边</span>}
                </div>
              </div>
            </div>
          ) : (
            <div className="adm-empty">点击左侧星图中的任意节点查看上下游血缘明细</div>
          )}
        </aside>
      </div>
    </div>
  );
}
