import * as echarts from 'echarts';
import {
  ArrowRight,
  GitBranch,
  Layers,
  Network,
  RefreshCw,
  Search,
  Sparkles,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import type { LineageGraphData, LineageNode, ThemeName } from '../types';

interface Props {
  theme: ThemeName;
  onToast: (msg: string, tone?: 'ok' | 'warn' | 'err') => void;
}

const CAT_COLORS = ['#a78bfa', '#38bdf8', '#34d399'];

export function AdminLineage({ theme, onToast }: Props) {
  const [data, setData] = useState<LineageGraphData | null>(null);
  const [loading, setLoading] = useState(true);
  const [layout, setLayout] = useState<'force' | 'circular'>('force');
  const [showFk, setShowFk] = useState(true);
  const [showMetric, setShowMetric] = useState(true);
  const [showRbac, setShowRbac] = useState(true);
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<LineageNode | null>(null);

  const chartRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.adminLineage();
      setData(res);
      const pref = res.nodes.find((n) => n.id === 'tbl:loan_contract') ?? res.nodes[0] ?? null;
      setSelected((cur) => cur ?? pref);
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
    if (!data) return [];
    return data.links.filter((l) => {
      if (l.kind === 'fk' && !showFk) return false;
      if (l.kind === 'metric' && !showMetric) return false;
      if (l.kind === 'rbac' && !showRbac) return false;
      return true;
    });
  }, [data, showFk, showMetric, showRbac]);

  useEffect(() => {
    const el = chartRef.current;
    if (!el || !data) return;

    const chart = echarts.init(el);
    const dark = theme === 'dark';
    const q = search.trim().toLowerCase();

    const nodes = data.nodes.map((n) => {
      const matched = q ? `${n.name} ${n.meta.display_name ?? ''} ${n.meta.code ?? ''}`.toLowerCase().includes(q) : false;
      return {
        id: n.id,
        name: n.name,
        category: n.category,
        symbolSize: matched ? n.symbolSize + 10 : n.symbolSize,
        value: n.meta.row_count ?? n.meta.unit ?? n.meta.type,
        itemStyle: {
          color: CAT_COLORS[n.category] ?? '#38bdf8',
          borderColor: matched ? '#fbbf24' : dark ? '#0b1220' : '#ffffff',
          borderWidth: matched ? 3.5 : 1.8,
          shadowBlur: matched ? 22 : 10,
          shadowColor: matched ? 'rgba(251,191,36,0.65)' : 'rgba(56,189,248,0.22)',
        },
        label: {
          show: n.category !== 2 || n.symbolSize >= 26 || matched,
          color: dark ? '#e2e8f0' : '#0f172a',
          fontSize: n.category === 0 ? 12 : 10.5,
          fontWeight: n.category === 0 || matched ? 600 : 400,
        },
      };
    });

    const links = filteredLinks.map((l) => ({
      source: l.source,
      target: l.target,
      value: l.label,
      lineStyle: {
        color: l.kind === 'fk' ? '#38bdf8' : l.kind === 'metric' ? '#34d399' : '#a78bfa',
        width: l.kind === 'metric' ? 1.8 : 1.2,
        opacity: l.kind === 'rbac' ? 0.32 : 0.55,
        curveness: layout === 'circular' ? 0.25 : 0.14,
      },
    }));

    chart.setOption({
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'item',
        backgroundColor: dark ? 'rgba(15, 23, 42, 0.94)' : '#ffffff',
        borderColor: dark ? 'rgba(148,163,184,0.24)' : 'rgba(15,23,42,0.12)',
        textStyle: { color: dark ? '#f1f5f9' : '#0f172a', fontSize: 12 },
        formatter: (params: unknown) => {
          const p = params as { dataType: string; data: { id?: string; source?: string; target?: string; value?: string } };
          if (p.dataType === 'edge') {
            return `<b>血缘连线</b><br/>${p.data.source?.replace(/^[a-z]+:/, '')} → ${p.data.target?.replace(/^[a-z]+:/, '')}<br/>关系：${p.data.value}`;
          }
          const node = data.nodes.find((x) => x.id === p.data.id);
          if (!node) return '';
          const m = node.meta;
          const extra =
            node.category === 1
              ? `中文名：${m.display_name || node.name}<br/>业务域：${m.domain}<br/>权限组：${m.owner_group}<br/>行数：${Number(m.row_count || 0).toLocaleString()}`
              : node.category === 2
                ? `编码：${m.code}<br/>单位：${m.unit}<br/>公式：${m.formula}`
                : `编码：${m.code}<br/>${m.desc || ''}`;
          return `<b>${node.name}</b> <span style="opacity:.7">(${m.type})</span><br/>${extra}`;
        },
      },
      legend: [
        {
          top: 8,
          left: 12,
          textStyle: { color: dark ? '#cbd5e1' : '#334155', fontSize: 12 },
          data: data.categories.map((c) => c.name),
        },
      ],
      series: [
        {
          type: 'graph',
          layout,
          data: nodes,
          links,
          categories: data.categories.map((c, idx) => ({ name: c.name, itemStyle: { color: CAT_COLORS[idx] } })),
          roam: true,
          draggable: true,
          emphasis: {
            focus: 'adjacency',
            lineStyle: { width: 3.2, opacity: 1 },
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
          edgeSymbolSize: [3, 7],
        },
      ],
    });

    chart.on('click', (params: unknown) => {
      const p = params as { dataType?: string; data?: { id?: string } };
      if (p.dataType === 'node' && p.data?.id) {
        const hit = data.nodes.find((n) => n.id === p.data?.id) ?? null;
        if (hit) setSelected(hit);
      }
    });

    const ro = new ResizeObserver(() => chart.resize());
    ro.observe(el);
    return () => {
      ro.disconnect();
      chart.dispose();
    };
  }, [data, filteredLinks, layout, search, theme]);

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
            <button type="button" className={layout === 'force' ? 'on' : ''} onClick={() => setLayout('force')}>
              <Network size={13} /> 力导向星图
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
        <div className="adm-kpi">
          <div className="adm-kpi-top">
            <span>MySQL 物理实表</span>
            <Layers size={15} className="tone-accent" />
          </div>
          <div className="adm-kpi-val">
            <strong>{data?.stats.total_mysql_tables ?? '—'}</strong>
            <em>张</em>
          </div>
          <span className="adm-kpi-sub">核心星图渲染 {data?.stats.graph_nodes ?? 0} 个高价值节点</span>
        </div>
        <div className="adm-kpi">
          <div className="adm-kpi-top">
            <span>真实外键血缘约束</span>
            <GitBranch size={15} className="tone-pos" />
          </div>
          <div className="adm-kpi-val">
            <strong>{data?.stats.total_mysql_fks ?? '—'}</strong>
            <em>条</em>
          </div>
          <span className="adm-kpi-sub">核心视图展示 {data?.stats.core_fk_edges ?? 0} 条表间外键</span>
        </div>
        <div className="adm-kpi">
          <div className="adm-kpi-top">
            <span>血缘关联边总数</span>
            <Network size={15} className="tone-warn" />
          </div>
          <div className="adm-kpi-val">
            <strong>{filteredLinks.length}</strong>
            <em>条</em>
          </div>
          <span className="adm-kpi-sub">支持拖拽缩放 · 悬停高亮上下游</span>
        </div>
        <div className="adm-kpi">
          <div className="adm-kpi-top">
            <span>映射金融语义指标</span>
            <Sparkles size={15} className="tone-accent" />
          </div>
          <div className="adm-kpi-val">
            <strong>{data?.stats.metric_nodes ?? '—'}</strong>
            <em>个</em>
          </div>
          <span className="adm-kpi-sub">每个指标精准溯源至底层业务实表</span>
        </div>
      </div>

      {/* Main Graph + Inspector Split */}
      <div className="adm-lineage-split">
        <section className="adm-card adm-graph-card">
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

          <div ref={chartRef} className="adm-lineage-canvas" />
        </section>

        {/* Right Inspector Drawer */}
        <aside className="adm-card adm-lineage-inspector">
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
