import * as echarts from 'echarts';
import {
  ArrowRight,
  BookOpen,
  Box,
  Database,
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
import type { KbDomainCode, KbGraphData, KbGraphNode, ThemeName } from '../types';
import { CountUp } from '../ui/CountUp';
import { useReducedMotionSafe } from '../ui/motion';

const Graph3DCanvas = lazy(() =>
  import('../three/Graph3DCanvas').then((m) => ({ default: m.Graph3DCanvas })),
);

interface Props {
  isAdmin: boolean;
  activeDomain?: KbDomainCode;
  domainLabel?: string;
  onToast: (msg: string, tone?: 'ok' | 'warn' | 'err') => void;
  onAskRag: (question: string) => void;
}

const CAT_COLORS_DARK = ['#F5B74F', '#34D399', '#38BDF8', '#5EEAD4'];
const CAT_COLORS_LIGHT = ['#B7791F', '#047857', '#0284C7', '#0D9488'];
const CAT_LABELS = ['知识组', '知识单元', '抽取主体', '核心概念'];

function detectDarkTheme(): boolean {
  const dt = document.documentElement.getAttribute('data-theme');
  if (dt === 'light') return false;
  if (dt === 'dark') return true;
  return !document.documentElement.classList.contains('light');
}

export function KbKnowledgeGraph({ isAdmin, activeDomain = 'auto', domainLabel = '全部知识域', onToast, onAskRag }: Props) {
  const reducedMotion = useReducedMotionSafe();
  const [data, setData] = useState<KbGraphData | null>(null);
  const [loading, setLoading] = useState(true);
  const [layout, setLayout] = useState<'3d' | 'force' | 'circular'>('3d');
  const [showBelongs, setShowBelongs] = useState(true);
  const [showEntity, setShowEntity] = useState(true);
  const [showConcept, setShowConcept] = useState(true);
  const [showCooccur, setShowCooccur] = useState(true);
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<KbGraphNode | null>(null);
  const [isDark, setIsDark] = useState<boolean>(detectDarkTheme);
  const catColors = isDark ? CAT_COLORS_DARK : CAT_COLORS_LIGHT;

  const chartRef = useRef<HTMLDivElement>(null);
  const chartInstRef = useRef<echarts.ECharts | null>(null);
  const dataRef = useRef<KbGraphData | null>(null);
  dataRef.current = data;

  useEffect(() => {
    const obs = new MutationObserver(() => setIsDark(detectDarkTheme()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] });
    return () => obs.disconnect();
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.kbGraph(activeDomain);
      setData(res);
      setSelected((cur) => {
        if (cur && res.nodes.some((n) => n.id === cur.id)) {
          return res.nodes.find((n) => n.id === cur.id) ?? cur;
        }
        return (
          res.nodes.find((n) => n.category === 3 && n.doc_count >= 2) ??
          res.nodes.find((n) => n.category === 1) ??
          res.nodes[0] ??
          null
        );
      });
    } catch (e) {
      onToast((e as Error).message || '加载金融智库知识图谱失败', 'err');
    } finally {
      setLoading(false);
    }
  }, [activeDomain, onToast]);

  useEffect(() => {
    load();
  }, [load]);

  const filteredLinks = useMemo(() => {
    if (!data) return [];
    return data.links.filter((l) => {
      if (l.kind === 'belongs' && !showBelongs) return false;
      if (l.kind === 'entity' && !showEntity) return false;
      if (l.kind === 'concept' && !showConcept) return false;
      if (l.kind === 'cooccur' && !showCooccur) return false;
      return true;
    });
  }, [data, showBelongs, showEntity, showConcept, showCooccur]);

  // 3D 星图始终在深空观测舱中渲染（亮色模式下同样采用深色舞台，保证层次与发光质感）
  const nodes3D = useMemo<Graph3DNode[]>(() => {
    if (!data) return [];
    return data.nodes.map((n) => ({
      id: n.id,
      name: n.name,
      category: n.category,
      size: n.symbolSize,
      color: CAT_COLORS_DARK[n.category] ?? '#38BDF8',
      subtitle: `[${CAT_LABELS[n.category] ?? '节点'}] ${n.domain} · ${n.chunk_count} 切片`,
    }));
  }, [data]);

  const links3D = useMemo<Graph3DLink[]>(() => {
    const tokens = chartTokens('dark');
    return filteredLinks.map((l) => ({
      source: l.source,
      target: l.target,
      label: l.label,
      color:
        l.kind === 'belongs'
          ? tokens.gold
          : l.kind === 'entity'
            ? tokens.sky
            : l.kind === 'cooccur'
              ? tokens.pos
              : tokens.cyan,
    }));
  }, [filteredLinks]);

  const hasNodes = Boolean(data && data.nodes.length > 0);
  const is2D = layout !== '3d';
  useEffect(() => {
    const el = chartRef.current;
    if (!is2D || !el || !hasNodes) return;
    const chart = echarts.init(el);
    chartInstRef.current = chart;
    chart.on('click', (params: unknown) => {
      const p = params as { dataType?: string; data?: { id?: string } };
      if (p.dataType === 'node' && p.data?.id) {
        const hit = dataRef.current?.nodes.find((n) => n.id === p.data!.id);
        if (hit) setSelected(hit);
      }
    });
    const ro = new ResizeObserver(() => chart.resize());
    ro.observe(el);
    return () => { ro.disconnect(); chart.dispose(); chartInstRef.current = null; };
  }, [hasNodes, is2D]);

  useEffect(() => {
    const chart = chartInstRef.current;
    if (layout === '3d' || !chart || !data || data.nodes.length === 0) return;
    const themeName: ThemeName = isDark ? 'dark' : 'light';
    const tokens = chartTokens(themeName);
    const tooltipBase = glassTooltip(themeName, 'item');
    const anim = chartAnimation(reducedMotion);
    const q = search.trim().toLowerCase();

    const nodes = data.nodes.map((n) => {
      const matched = q
        ? `${n.name} ${n.full_name} ${n.domain}`.toLowerCase().includes(q)
        : false;
      const isSelected = selected?.id === n.id;
      const baseColor = catColors[n.category] ?? tokens.sky;
      return {
        id: n.id,
        name: n.name,
        category: n.category,
        symbolSize: matched || isSelected ? n.symbolSize + 8 : n.symbolSize,
        value: n.chunk_count,
        itemStyle: {
          color: baseColor,
          borderColor: matched || isSelected ? tokens.gold : tokens.surfaceBg,
          borderWidth: matched || isSelected ? 3.2 : 1.8,
          shadowBlur: matched || isSelected ? 24 : 12,
          shadowColor: matched || isSelected ? 'rgba(245, 183, 79, 0.7)' : baseColor,
        },
        label: {
          show: n.category !== 3 || n.doc_count >= 2 || n.symbolSize >= 26 || matched || isSelected,
          color: tokens.inkStrong,
          fontSize: n.category === 0 ? 12 : n.category === 1 ? 11.5 : 10.5,
          fontWeight: n.category <= 1 || matched || isSelected ? 600 : 450,
        },
      };
    });

    const links = filteredLinks.map((l) => {
      const linkColor =
        l.kind === 'belongs'
          ? tokens.gold
          : l.kind === 'entity'
            ? tokens.sky
            : l.kind === 'cooccur'
              ? tokens.pos
              : tokens.cyan;
      return {
        source: l.source,
        target: l.target,
        value: l.label,
        lineStyle: {
          color: linkColor,
          width: l.kind === 'cooccur' ? 2.4 : l.kind === 'entity' ? 1.8 : 1.2,
          type: l.kind === 'cooccur' ? ('dashed' as const) : ('solid' as const),
          opacity: l.kind === 'concept' ? 0.45 : 0.68,
          curveness: 0.25,
          shadowBlur: 6,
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
            const s = escapeHtml(data.nodes.find((x) => x.id === p.data.source)?.name ?? p.data.source);
            const t = escapeHtml(data.nodes.find((x) => x.id === p.data.target)?.name ?? p.data.target);
            return `<b>语义关系边</b><br/>${s} → ${t}<br/>关系：${escapeHtml(p.data.value)}`;
          }
          const node = data.nodes.find((x) => x.id === p.data.id);
          if (!node) return '';
          const cat = escapeHtml(CAT_LABELS[node.category] ?? '节点');
          const metricTxt =
            node.category === 3
              ? `跨 ${node.doc_count} 份文档提及 ${node.chunk_count} 次`
              : `切片 ${node.chunk_count} · 关联文档 ${node.doc_count}`;
          return `<b>[${cat}] ${escapeHtml(node.full_name)}</b><br/>归属域：${escapeHtml(node.domain)}<br/>${metricTxt}`;
        },
      },
      legend: [
        {
          data: data.categories.map((c) => c.name),
          top: 8,
          left: 'center',
          textStyle: { color: tokens.muted, fontSize: 11.5 },
          itemWidth: 11,
          itemHeight: 11,
        },
      ],
      series: [
        {
          type: 'graph',
          layout,
          top: 44,
          bottom: 18,
          roam: true,
          draggable: true,
          categories: data.categories.map((c, idx) => ({ ...c, itemStyle: { color: catColors[idx] ?? tokens.sky } })),
          data: nodes,
          links,
          emphasis: {
            focus: 'adjacency',
            lineStyle: { width: 3.4, opacity: 1 },
          },
          blur: {
            itemStyle: { opacity: 0.16 },
            lineStyle: { opacity: 0.08 },
          },
          force: {
            repulsion: 260,
            edgeLength: [62, 130],
            gravity: 0.09,
          },
          circular: {
            rotateLabel: true,
          },
          edgeSymbol: ['none', 'arrow'],
          edgeSymbolSize: [4, 7],
          label: {
            position: 'right',
            distance: 5,
          },
        },
      ],
    });

  }, [catColors, data, filteredLinks, isDark, layout, reducedMotion, search, selected?.id]);

  const neighbors = useMemo(() => {
    if (!data || !selected) return [];
    const list: { node: KbGraphNode; label: string; dir: 'out' | 'in'; kind: string }[] = [];
    for (const l of filteredLinks) {
      if (l.source === selected.id) {
        const target = data.nodes.find((n) => n.id === l.target);
        if (target) list.push({ node: target, label: l.label, dir: 'out', kind: l.kind });
      } else if (l.target === selected.id) {
        const src = data.nodes.find((n) => n.id === l.source);
        if (src) list.push({ node: src, label: l.label, dir: 'in', kind: l.kind });
      }
    }
    return list;
  }, [data, filteredLinks, selected]);

  return (
    <div className="kb-import-stack">
      <div className="adm-card kb-kg-card">
        <div className="adm-card-head wrap">
          <div>
            <h3>
              多域知识图谱（Milvus 实时实体 + 跨文档概念关系网）
              <span className="kb-domain-tag" style={{ marginLeft: 8 }}>{domainLabel}</span>
            </h3>
            <p>
              实时融合 <strong>Milvus 实体/切片集合</strong> 与 <strong>MySQL（finance_gov）知识组台账</strong>，自动构建
              「知识组 → 知识单元 → 抽取主体 → 跨文档核心概念」四层语义星图（0 Token 零算力消耗）。
            </p>
          </div>
          <div className="kb-group-actions">
            <button
              type="button"
              className={`adm-btn sm ${layout === '3d' ? 'primary' : 'ghost'}`}
              onClick={() => setLayout('3d')}
            >
              <Box size={13} /> 3D 宇宙星图
            </button>
            <button
              type="button"
              className={`adm-btn sm ${layout === 'force' ? 'primary' : 'ghost'}`}
              onClick={() => setLayout('force')}
            >
              <Network size={13} /> 2D 力导向
            </button>
            <button
              type="button"
              className={`adm-btn sm ${layout === 'circular' ? 'primary' : 'ghost'}`}
              onClick={() => setLayout('circular')}
            >
              <Layers size={13} /> 环形拓扑
            </button>
            <button type="button" className="adm-btn ghost sm" onClick={load} disabled={loading}>
              <RefreshCw size={13} className={loading ? 'spin' : ''} /> 刷新图谱
            </button>
          </div>
        </div>

        {/* KG KPI strip */}
        <div className="kb-kg-stats">
          <div className="kb-kg-stat">
            <span>图谱总节点</span>
            <strong>{data ? <CountUp key={`kn-${data.stats.total_nodes}`} value={data.stats.total_nodes} /> : 0}</strong>
            <em className="kb-kg-stat-sub">四层语义星图节点</em>
          </div>
          <div className="kb-kg-stat">
            <span>语义关系边</span>
            <strong>{data ? <CountUp key={`kl-${data.stats.total_links}`} value={data.stats.total_links} /> : 0}</strong>
            <em className="kb-kg-stat-sub">归属 · 主体 · 共现</em>
          </div>
          <div className="kb-kg-stat">
            <span>抽取主体 (Entities)</span>
            <strong>{data ? <CountUp key={`ke-${data.stats.entities}`} value={data.stats.entities} /> : 0}</strong>
            <em className="kb-kg-stat-sub">机构与金融标的</em>
          </div>
          <div className="kb-kg-stat">
            <span>跨文档共享概念</span>
            <div className="kb-kg-stat-val">
              <strong>
                {data ? <CountUp key={`kc-${data.stats.cross_doc_concepts}`} value={data.stats.cross_doc_concepts} /> : 0}
              </strong>
              <small>/ {data?.stats.concepts ?? 0}</small>
            </div>
            <em className="kb-kg-stat-sub">多文档共现概念桥</em>
          </div>
          <div className="kb-kg-stat">
            <span>扫描向量切片</span>
            <strong>{data ? <CountUp key={`ks-${data.stats.chunks_scanned}`} value={data.stats.chunks_scanned} /> : 0}</strong>
            <em className="kb-kg-stat-sub" title={data?.stats.meta_db || 'MySQL'}>
              台账：{data?.stats.meta_db || 'MySQL'}
            </em>
          </div>
        </div>

        {/* Search + Edge filters */}
        <div className="kb-kg-toolbar">
          <div className="kb-kg-search">
            <Search size={14} />
            <input
              type="text"
              className="adm-input"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索实体、文档或金融概念高亮定位（如：资本充足率、平安银行、Redis）…"
            />
          </div>
          <div className="kb-kg-filters">
            <label className="kb-check-label">
              <input type="checkbox" checked={showBelongs} onChange={(e) => setShowBelongs(e.target.checked)} />
              <span>知识组归属</span>
            </label>
            <label className="kb-check-label">
              <input type="checkbox" checked={showEntity} onChange={(e) => setShowEntity(e.target.checked)} />
              <span>主体识别</span>
            </label>
            <label className="kb-check-label">
              <input type="checkbox" checked={showConcept} onChange={(e) => setShowConcept(e.target.checked)} />
              <span>核心概念</span>
            </label>
            <label className="kb-check-label">
              <input type="checkbox" checked={showCooccur} onChange={(e) => setShowCooccur(e.target.checked)} />
              <span>跨文档共现桥</span>
            </label>
          </div>
        </div>

        {/* Main Graph Canvas + Right Detail Drawer */}
        <div className="kb-kg-body">
          <div className={`kb-kg-canvas-wrap ${layout === '3d' ? 'is-3d' : ''}`}>
            {loading ? (
              <div className="kb-kg-empty">正在实时聚合 Milvus 实体与跨文档概念图谱…</div>
            ) : !data || data.nodes.length === 0 ? (
              <div className="kb-kg-empty">暂无可构建图谱的知识单元，请先导入金融文档。</div>
            ) : layout === '3d' ? (
              <Suspense fallback={<div className="kb-kg-empty">正在启动 3D 宇宙知识星图引擎…</div>}>
                <Graph3DCanvas
                  nodes={nodes3D}
                  links={links3D}
                  selectedId={selected?.id ?? null}
                  searchQuery={search}
                  theme="dark"
                  onSelectNode={(id) => {
                    const hit = data.nodes.find((n) => n.id === id);
                    if (hit) setSelected(hit);
                  }}
                  className="kb-kg-canvas"
                />
              </Suspense>
            ) : (
              <div ref={chartRef} className="kb-kg-canvas" />
            )}
          </div>

          <aside className="kb-kg-drawer ob-surface">
            {selected ? (
              <>
                <div className="kb-kg-drawer-head">
                  <span
                    className="kb-kg-cat-badge"
                    style={{
                      borderColor: `${catColors[selected.category]}66`,
                      background: `${catColors[selected.category]}22`,
                      color: catColors[selected.category],
                    }}
                  >
                    {CAT_LABELS[selected.category] ?? '节点'}
                  </span>
                  <span className="kb-kg-dom-tag">{selected.domain}</span>
                </div>

                <h4 className="kb-kg-drawer-title">{selected.full_name}</h4>

                <div className="kb-kg-drawer-metrics">
                  <div>
                    <span>{selected.category === 3 ? '总提及次数' : '关联切片数'}</span>
                    <strong>{selected.chunk_count}</strong>
                  </div>
                  <div>
                    <span>关联文档数</span>
                    <strong>{selected.doc_count}</strong>
                  </div>
                  <div>
                    <span>直接关系边</span>
                    <strong>{neighbors.length}</strong>
                  </div>
                </div>

                {selected.excerpt && (
                  <div className="kb-kg-excerpt">
                    <div className="kb-kg-subhead">
                      <BookOpen size={12} /> 真实 Milvus 原文切片摘录
                    </div>
                    <p>{selected.excerpt}</p>
                  </div>
                )}

                {selected.sections && selected.sections.length > 0 && (
                  <div className="kb-kg-sections">
                    <div className="kb-kg-subhead">
                      <Database size={12} /> 文档核心章节目录
                    </div>
                    <div className="kb-dur-pills">
                      {selected.sections.map((s) => (
                        <span key={s} className="kb-dur-pill">
                          {s}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                <div className="kb-kg-neighbors">
                  <div className="kb-kg-subhead">
                    <GitBranch size={12} /> 语义邻接节点（点击下钻）
                  </div>
                  <div className="kb-kg-nb-list">
                    {neighbors.slice(0, 14).map((nb, idx) => (
                      <button
                        key={`${nb.node.id}-${idx}`}
                        type="button"
                        className="kb-kg-nb-item"
                        onClick={() => setSelected(nb.node)}
                      >
                        <span
                          className="kb-kg-nb-dot"
                          style={{ background: catColors[nb.node.category] ?? '#38bdf8' }}
                        />
                        <span className="kb-kg-nb-name">{nb.node.name}</span>
                        <span className="kb-kg-nb-rel">{nb.label}</span>
                        <ArrowRight size={11} />
                      </button>
                    ))}
                  </div>
                </div>

                <button
                  type="button"
                  className="adm-btn primary kb-kg-ask-btn"
                  onClick={() => onAskRag(selected.suggested_query)}
                >
                  <Sparkles size={13} />
                  <span>{isAdmin ? '围绕该节点发起实时 RAG 检索' : '切至问答页查看该主题（只读）'}</span>
                </button>
              </>
            ) : (
              <div className="kb-kg-empty">点击左侧图谱中的任意节点查看实体详情与原文溯源。</div>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
}
