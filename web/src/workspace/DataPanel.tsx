import * as echarts from 'echarts/core';
import { BarChart, LineChart } from 'echarts/charts';
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { AnimatePresence, motion } from 'framer-motion';
import { BarChart3, Box, Download, Image as ImageIcon, LineChart as LineIcon, Maximize2, Table2, X } from 'lucide-react';
import { type CSSProperties, lazy, Suspense, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  areaLayers,
  chartAnimation,
  chartTokens,
  glassTooltip,
  glowLine,
  roundBar,
} from '../lib/chartTheme';
import { csv, download, escapeHtml, num } from '../lib/format';
import type { ChartSpec, TableSpec, ThemeName } from '../types';
import { OB_EASE, OB_SPRING, useReducedMotionSafe } from '../ui/motion';

echarts.use([BarChart, LineChart, GridComponent, TooltipComponent, LegendComponent, CanvasRenderer]);

const Chart3DCanvas = lazy(() =>
  import('../three/Chart3DCanvas').then((m) => ({ default: m.Chart3DCanvas })),
);

type ViewMode = 'line' | 'bar' | '3d' | 'table';

interface Props {
  title: string;
  chart?: ChartSpec;
  table: TableSpec;
  theme: ThemeName;
  exportable: boolean;
  fileName: string;
}

function parseNumericCell(value: string | number | null): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/,/g, '').replace(/[%￥¥$万亿bps]+$/i, '').replace(/^[￥¥$]/, '');
  if (!cleaned || !/^[+-]?\d*\.?\d+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function buildOption(
  spec: ChartSpec,
  mode: 'line' | 'bar',
  theme: ThemeName,
  reducedMotion: boolean,
  fullscreen = false,
): echarts.EChartsCoreOption {
  const tokens = chartTokens(theme);
  const tooltipBase = glassTooltip(theme, 'axis');
  const anim = chartAnimation(reducedMotion, mode === 'bar');
  const hasDual = spec.series.some((s) => s.axis === 1);
  const rotate = !fullscreen && spec.categories.length > 6 && spec.categories.some((c) => c.length > 4) ? 24 : 0;

  const leftUnit = spec.series.find((s) => (s.axis ?? 0) === 0)?.unit || '';
  const rightUnit = spec.series.find((s) => s.axis === 1)?.unit || '';

  return {
    ...anim,
    color: [...tokens.palette],
    grid: {
      top: spec.series.length > 1 ? 58 : 34,
      left: 16,
      right: hasDual ? 18 : 16,
      bottom: rotate ? 40 : 24,
      containLabel: true,
    },
    legend:
      spec.series.length > 1
        ? {
            top: 4,
            left: 4,
            itemWidth: 10,
            itemHeight: 10,
            icon: 'roundRect',
            textStyle: { color: tokens.ink, fontSize: 12 },
          }
        : undefined,
    tooltip: {
      ...tooltipBase,
      formatter: (params: unknown) => {
        const list = Array.isArray(params) ? params : [params];
        const first = list[0] as { axisValueLabel?: string } | undefined;
        const head = `<div style="font-weight:650;margin-bottom:6px;font-size:12px;letter-spacing:0.02em;color:${tokens.inkStrong};">${escapeHtml(first?.axisValueLabel ?? '')}</div>`;
        const rows = list
          .map((item) => {
            const p = item as { seriesIndex: number; seriesName: string; value: unknown; color: string | { colorStops?: { color: string }[] } };
            const swatch =
              typeof p.color === 'string'
                ? p.color
                : p.color?.colorStops?.[0]?.color ?? tokens.palette[p.seriesIndex % tokens.palette.length];
            const unit = spec.series[p.seriesIndex]?.unit ?? '';
            const val = p.value === null || p.value === undefined ? '—' : num(p.value, 2) + (unit ? ` ${unit}` : '');
            return `<div style="display:flex;align-items:center;justify-content:space-between;gap:20px;line-height:1.75;font-variant-numeric:tabular-nums;">
              <span style="display:inline-flex;align-items:center;gap:7px;color:${tokens.ink}">
                <i style="width:7px;height:7px;border-radius:50%;background:${escapeHtml(swatch)};box-shadow:0 0 8px ${escapeHtml(swatch)};display:inline-block"></i>${escapeHtml(p.seriesName)}
              </span>
              <strong style="font-weight:650;color:${tokens.inkStrong}">${escapeHtml(val)}</strong>
            </div>`;
          })
          .join('');
        return head + rows;
      },
    },
    xAxis: {
      type: 'category',
      data: spec.categories,
      axisLine: { lineStyle: { color: tokens.gridLine } },
      axisTick: { show: false },
      axisLabel: {
        color: tokens.ink,
        fontSize: fullscreen ? 12 : 11.5,
        rotate,
        formatter: (v: string) => (v.length > 9 && !fullscreen ? v.slice(0, 8) + '…' : v),
      },
    },
    yAxis: hasDual
      ? [
          {
            type: 'value',
            name: leftUnit,
            nameGap: 14,
            nameTextStyle: { color: tokens.muted, fontSize: 11, padding: [0, 0, 0, -4] },
            splitLine: { lineStyle: { color: tokens.gridLine, type: 'dashed' } },
            axisLabel: { color: tokens.muted, fontSize: 11 },
          },
          {
            type: 'value',
            name: rightUnit,
            nameGap: 14,
            nameTextStyle: { color: tokens.muted, fontSize: 11, padding: [0, -4, 0, 0] },
            splitLine: { show: false },
            axisLabel: { color: tokens.muted, fontSize: 11 },
          },
        ]
      : {
          type: 'value',
          name: leftUnit,
          nameGap: 14,
          nameTextStyle: { color: tokens.muted, fontSize: 11 },
          splitLine: { lineStyle: { color: tokens.gridLine, type: 'dashed' } },
          axisLabel: { color: tokens.muted, fontSize: 11 },
        },
    series: spec.series.map((s, idx) => {
      const seriesType = s.lock ?? mode;
      const baseColor = tokens.palette[idx % tokens.palette.length];
      if (seriesType === 'line') {
        const lineVisual = glowLine(baseColor, theme);
        const area = areaLayers(baseColor, theme);
        return {
          name: s.name,
          type: 'line',
          yAxisIndex: s.axis ?? 0,
          smooth: 0.34,
          symbol: 'circle',
          symbolSize: fullscreen ? 7 : 6,
          showSymbol: spec.categories.length <= 14,
          ...lineVisual,
          areaStyle:
            spec.series.length === 1
              ? area
              : idx === 0
                ? { ...area, opacity: tokens.dark ? 0.52 : 0.42 }
                : undefined,
          data: s.data,
        };
      }
      const posBar = roundBar(tokens.pos, theme);
      const negBar = roundBar(tokens.neg, theme);
      const defaultBar = roundBar(baseColor, theme);
      return {
        name: s.name,
        type: 'bar',
        yAxisIndex: s.axis ?? 0,
        barMaxWidth: fullscreen ? 44 : 32,
        itemStyle: s.signed
          ? {
              borderRadius: [5, 5, 5, 5],
              shadowBlur: 10,
              shadowColor: tokens.dark ? 'rgba(0, 0, 0, 0.35)' : 'rgba(15, 23, 42, 0.08)',
              color: (params: { value: unknown }) => {
                const v = Number(params.value);
                return v >= 0 ? posBar.color : negBar.color;
              },
            }
          : defaultBar,
        data: s.data,
      };
    }),
  };
}

function EChartCanvas({
  spec,
  mode,
  theme,
  height,
  fullscreen,
  reducedMotion,
  onReady,
}: {
  spec: ChartSpec;
  mode: 'line' | 'bar';
  theme: ThemeName;
  height: number | string;
  fullscreen?: boolean;
  reducedMotion: boolean;
  onReady?: (inst: echarts.ECharts | null) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const instRef = useRef<echarts.ECharts | null>(null);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;

  const option = useMemo(
    () => buildOption(spec, mode, theme, reducedMotion, fullscreen),
    [spec, mode, theme, reducedMotion, fullscreen],
  );
  const optionRef = useRef(option);
  optionRef.current = option;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const inst = echarts.init(el, undefined, { renderer: 'canvas' });
    instRef.current = inst;
    inst.setOption(optionRef.current, true);
    onReadyRef.current?.(inst);
    const ro = new ResizeObserver(() => inst.resize());
    ro.observe(el);
    return () => {
      ro.disconnect();
      onReadyRef.current?.(null);
      inst.dispose();
      instRef.current = null;
    };
  }, []);

  useEffect(() => {
    instRef.current?.setOption(option, true);
  }, [option]);

  return <div ref={ref} style={{ width: '100%', height }} className="echart-host" />;
}

function cellTone(value: string | number | null, tone?: 'signed' | 'inverse' | 'status') {
  if (!tone || value === null || value === undefined) return '';
  const text = String(value);
  if (tone === 'status') {
    if (text.includes('下滑')) return 'cell-neg';
    if (text.includes('上升')) return 'cell-pos';
    return 'cell-muted';
  }
  const neg = text.startsWith('-');
  const pos = text.startsWith('+') || Number(text) > 0;
  if (tone === 'inverse') return neg ? 'cell-pos' : pos ? 'cell-neg' : '';
  return pos ? 'cell-pos' : neg ? 'cell-neg' : '';
}

export function DataPanel({ title, chart, table, theme, exportable, fileName }: Props) {
  const [view, setView] = useState<ViewMode>(() => (chart ? chart.preferred : 'table'));
  const [fullscreen, setFullscreen] = useState(false);
  const chartInst = useRef<echarts.ECharts | null>(null);
  const reducedMotion = useReducedMotionSafe();
  const rawId = useId();
  const switchLayoutId = `vs-${fileName}-${rawId.replace(/:/g, '')}`;

  // 全屏影院模式支持 Escape 快捷关闭
  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFullscreen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fullscreen]);

  // 预计算每个数值列的最大绝对值，用于渲染金融终端内联条件数据条（Inline Data Bar）
  const numericColMax = useMemo(() => {
    const maxMap = new Map<string, number>();
    for (const col of table.columns) {
      if (!col.numeric) continue;
      let maxAbs = 0;
      for (const row of table.rows) {
        const parsed = parseNumericCell(row[col.key] ?? null);
        if (parsed !== null) maxAbs = Math.max(maxAbs, Math.abs(parsed));
      }
      if (maxAbs > 0) maxMap.set(col.key, maxAbs);
    }
    return maxMap;
  }, [table]);

  const exportCsv = () => {
    const headers = table.columns.map((c) => c.label);
    const rows = table.rows.map((r) => table.columns.map((c) => r[c.key] ?? null));
    const blob = new Blob([csv([headers, ...rows])], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    download(`${fileName}.csv`, url);
    setTimeout(() => URL.revokeObjectURL(url), 600);
  };

  const exportPng = () => {
    const inst = chartInst.current;
    if (!inst) return;
    const url = inst.getDataURL({
      type: 'png',
      pixelRatio: 2,
      backgroundColor: chartTokens(theme).surfaceBg,
    });
    download(`${fileName}.png`, url);
  };

  const viewTabs: { id: ViewMode; label: string; icon: typeof BarChart3; highlight?: boolean }[] = chart
    ? [
        { id: 'bar', label: '柱状图', icon: BarChart3 },
        { id: 'line', label: '折线图', icon: LineIcon },
        { id: '3d', label: '3D 沙盘', icon: Box, highlight: true },
        { id: 'table', label: '明细表', icon: Table2 },
      ]
    : [{ id: 'table', label: '明细表', icon: Table2 }];

  return (
    <div className="data-panel ob-data-panel">
      <div className="data-panel-bar">
        <div className="view-switch" role="tablist" aria-label="视图切换">
          {viewTabs.map((item) => {
            const Icon = item.icon;
            const active = view === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`${active ? 'on' : ''} ${item.highlight ? 'is-3d-tab' : ''}`.trim()}
                onClick={() => setView(item.id)}
              >
                {active && (
                  <motion.span
                    layoutId={switchLayoutId}
                    className={`vs-active-pill ${item.highlight ? 'is-gold' : ''}`}
                    transition={reducedMotion ? { duration: 0.12 } : OB_SPRING}
                    aria-hidden="true"
                  />
                )}
                <span className="vs-label">
                  <Icon size={14} /> {item.label}
                </span>
              </button>
            );
          })}
        </div>

        <div className="panel-actions">
          {exportable && (
            <button type="button" className="icon-pill" onClick={exportCsv} title="导出 CSV 表格">
              <Download size={13} />
              <span>CSV</span>
            </button>
          )}
          {chart && view !== 'table' && (
            <>
              {view !== '3d' && (
                <button type="button" className="icon-pill" onClick={exportPng} title="导出高清 PNG 图片">
                  <ImageIcon size={13} />
                  <span>PNG</span>
                </button>
              )}
              <button
                type="button"
                className="icon-pill"
                onClick={() => setFullscreen(true)}
                title="影院级全屏分析视图"
                aria-label="影院级全屏分析视图"
              >
                <Maximize2 size={13} />
              </button>
            </>
          )}
        </div>
      </div>

      <div className="data-panel-body">
        {chart && view === '3d' ? (
          fullscreen ? (
            <div className="chart3d-loading" style={{ height: 320 }}>3D 全息沙盘已在影院大屏模式下运行</div>
          ) : (
            <Suspense fallback={<div className="chart3d-loading" style={{ height: 320 }}>正在初始化 3D 全息数据沙盘…</div>}>
              <Chart3DCanvas spec={chart} theme={theme} height={320} />
            </Suspense>
          )
        ) : chart && (view === 'line' || view === 'bar') ? (
          <EChartCanvas
            spec={chart}
            mode={view}
            theme={theme}
            height={292}
            reducedMotion={reducedMotion}
            onReady={(inst) => {
              chartInst.current = inst;
            }}
          />
        ) : (
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  {table.columns.map((col) => (
                    <th key={col.key} className={col.numeric ? 'num' : ''}>
                      {col.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {table.rows.map((row, rIdx) => (
                  <tr key={rIdx}>
                    {table.columns.map((col) => {
                      const raw = row[col.key] ?? null;
                      const formatted = typeof raw === 'number' ? num(raw, 2) : raw ?? '—';
                      const toneCls = cellTone(raw, col.tone);
                      const maxAbs = col.numeric ? numericColMax.get(col.key) : undefined;
                      const parsed = col.numeric ? parseNumericCell(raw) : null;
                      const barPct =
                        maxAbs && parsed !== null
                          ? Math.max(4, Math.min(100, Math.round((Math.abs(parsed) / maxAbs) * 100)))
                          : null;
                      const tdStyle =
                        barPct !== null ? ({ '--bar': `${barPct}%` } as CSSProperties) : undefined;
                      const isBadgeTone = col.tone === 'status' || (col.tone === 'signed' && Boolean(toneCls));

                      return (
                        <td
                          key={col.key}
                          className={[
                            col.numeric ? 'num' : '',
                            toneCls,
                            barPct !== null ? 'has-bar' : '',
                          ]
                            .filter(Boolean)
                            .join(' ')}
                          style={tdStyle}
                        >
                          {isBadgeTone && raw !== null ? (
                            <span className={`cell-badge ${toneCls}`}>{formatted}</span>
                          ) : (
                            <span className="cell-val">{formatted}</span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {fullscreen && chart && view !== 'table' && (
              <motion.div
                className="modal-backdrop cinema-backdrop"
                role="dialog"
                aria-modal="true"
                aria-label={`${title} 影院级全屏分析视图`}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: reducedMotion ? 0.12 : 0.24 }}
                onClick={() => setFullscreen(false)}
              >
                <motion.div
                  className="modal-card cinema-card ob-surface"
                  initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.95, y: 16 }}
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: 12 }}
                  transition={{ duration: reducedMotion ? 0.14 : 0.28, ease: OB_EASE }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="modal-head">
                    <div>
                      <span className="cinema-eyebrow">CINEMA ANALYTICS · FOCUS MODE</span>
                      <h3>{title}</h3>
                      <p>影院级高对比交互大屏 · 十字准线精准溯源 · ESC 退出</p>
                    </div>
                    <div className="modal-head-actions">
                      <button
                        type="button"
                        className={`icon-pill ${view === '3d' ? 'is-3d-active' : ''}`}
                        onClick={() => setView((v) => (v === '3d' ? 'bar' : '3d'))}
                      >
                        <Box size={13} /> {view === '3d' ? '切回 2D 图表' : '切换 3D 沙盘'}
                      </button>
                      {view !== '3d' && (
                        <button type="button" className="icon-pill" onClick={exportPng}>
                          <ImageIcon size={13} /> 导出高清 PNG
                        </button>
                      )}
                      <button type="button" className="icon-pill" onClick={() => setFullscreen(false)} aria-label="关闭全屏">
                        <X size={15} />
                      </button>
                    </div>
                  </div>
                  <div className="cinema-stage">
                    {view === '3d' ? (
                      <Suspense fallback={<div className="chart3d-loading" style={{ height: 560 }}>正在初始化 3D 影院沙盘…</div>}>
                        <Chart3DCanvas
                          spec={chart}
                          theme={theme}
                          height={typeof window !== 'undefined' ? Math.min(Math.round(window.innerHeight * 0.7), 620) : 560}
                          fullscreen
                        />
                      </Suspense>
                    ) : (
                      <EChartCanvas
                        spec={chart}
                        mode={view}
                        theme={theme}
                        height="min(72vh, 640px)"
                        fullscreen
                        reducedMotion={reducedMotion}
                      />
                    )}
                  </div>
                </motion.div>
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </div>
  );
}
