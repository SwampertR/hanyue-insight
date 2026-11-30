import * as echarts from 'echarts/core';
import { BarChart, LineChart } from 'echarts/charts';
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { AnimatePresence, motion } from 'framer-motion';
import { BarChart3, Download, Image as ImageIcon, LineChart as LineIcon, Maximize2, Table2, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ChartSpec, TableSpec, ThemeName } from '../types';
import { csv, download, num } from '../lib/format';

echarts.use([BarChart, LineChart, GridComponent, TooltipComponent, LegendComponent, CanvasRenderer]);

type ViewMode = 'line' | 'bar' | 'table';

interface Props {
  title: string;
  chart?: ChartSpec;
  table: TableSpec;
  theme: ThemeName;
  exportable: boolean;
  fileName: string;
}

const LIGHT_PALETTE = ['#0284C7', '#6366F1', '#0D9488', '#D97706'];
const DARK_PALETTE = ['#38BDF8', '#818CF8', '#2DD4BF', '#FBBF24'];

function buildOption(spec: ChartSpec, mode: 'line' | 'bar', theme: ThemeName, fullscreen = false): echarts.EChartsCoreOption {
  const dark = theme === 'dark';
  const palette = dark ? DARK_PALETTE : LIGHT_PALETTE;
  const ink = dark ? '#CBD5E1' : '#475569';
  const muted = dark ? '#64748B' : '#94A3B8';
  const gridLine = dark ? 'rgba(148,163,184,0.12)' : 'rgba(15,23,42,0.07)';
  const hasDual = spec.series.some((s) => s.axis === 1);
  const rotate = !fullscreen && spec.categories.length > 6 && spec.categories.some((c) => c.length > 4) ? 24 : 0;

  const leftUnit = spec.series.find((s) => (s.axis ?? 0) === 0)?.unit || '';
  const rightUnit = spec.series.find((s) => s.axis === 1)?.unit || '';

  return {
    animationDuration: 520,
    animationEasing: 'cubicOut',
    color: palette,
    grid: {
      top: spec.series.length > 1 ? 42 : 24,
      left: 16,
      right: hasDual ? 18 : 16,
      bottom: rotate ? 38 : 22,
      containLabel: true,
    },
    legend:
      spec.series.length > 1
        ? {
            top: 2,
            left: 4,
            itemWidth: 10,
            itemHeight: 10,
            icon: 'roundRect',
            textStyle: { color: ink, fontSize: 12 },
          }
        : undefined,
    tooltip: {
      trigger: 'axis',
      axisPointer: {
        type: mode === 'bar' ? 'shadow' : 'line',
        lineStyle: { color: dark ? 'rgba(56,189,248,0.45)' : 'rgba(2,132,199,0.35)', width: 1 },
        shadowStyle: { color: dark ? 'rgba(56,189,248,0.06)' : 'rgba(2,132,199,0.05)' },
      },
      backgroundColor: dark ? 'rgba(15, 23, 42, 0.94)' : 'rgba(255, 255, 255, 0.96)',
      borderColor: dark ? 'rgba(148, 163, 184, 0.22)' : 'rgba(15, 23, 42, 0.1)',
      borderWidth: 1,
      padding: [10, 14],
      textStyle: { color: dark ? '#F1F5F9' : '#0F172A', fontSize: 12 },
      formatter: (params: unknown) => {
        const list = Array.isArray(params) ? params : [params];
        const first = list[0] as { axisValueLabel?: string } | undefined;
        const head = `<div style="font-weight:600;margin-bottom:6px;font-size:12px;">${first?.axisValueLabel ?? ''}</div>`;
        const rows = list
          .map((item) => {
            const p = item as { seriesIndex: number; seriesName: string; value: unknown; color: string };
            const unit = spec.series[p.seriesIndex]?.unit ?? '';
            const val = p.value === null || p.value === undefined ? '—' : num(p.value, 2) + (unit ? ` ${unit}` : '');
            return `<div style="display:flex;align-items:center;justify-content:space-between;gap:18px;line-height:1.7;font-variant-numeric:tabular-nums;">
              <span style="display:inline-flex;align-items:center;gap:6px;opacity:.85">
                <i style="width:7px;height:7px;border-radius:50%;background:${p.color};display:inline-block"></i>${p.seriesName}
              </span>
              <strong style="font-weight:600">${val}</strong>
            </div>`;
          })
          .join('');
        return head + rows;
      },
    },
    xAxis: {
      type: 'category',
      data: spec.categories,
      axisLine: { lineStyle: { color: gridLine } },
      axisTick: { show: false },
      axisLabel: {
        color: ink,
        fontSize: 11.5,
        rotate,
        formatter: (v: string) => (v.length > 9 && !fullscreen ? v.slice(0, 8) + '…' : v),
      },
    },
    yAxis: hasDual
      ? [
          {
            type: 'value',
            name: leftUnit,
            nameTextStyle: { color: muted, fontSize: 11, padding: [0, 0, 0, -8] },
            splitLine: { lineStyle: { color: gridLine, type: 'dashed' } },
            axisLabel: { color: muted, fontSize: 11 },
          },
          {
            type: 'value',
            name: rightUnit,
            nameTextStyle: { color: muted, fontSize: 11, padding: [0, -8, 0, 0] },
            splitLine: { show: false },
            axisLabel: { color: muted, fontSize: 11 },
          },
        ]
      : {
          type: 'value',
          name: leftUnit,
          nameTextStyle: { color: muted, fontSize: 11 },
          splitLine: { lineStyle: { color: gridLine, type: 'dashed' } },
          axisLabel: { color: muted, fontSize: 11 },
        },
    series: spec.series.map((s, idx) => {
      const seriesType = s.lock ?? mode;
      const baseColor = palette[idx % palette.length];
      if (seriesType === 'line') {
        return {
          name: s.name,
          type: 'line',
          yAxisIndex: s.axis ?? 0,
          smooth: 0.32,
          symbol: 'circle',
          symbolSize: 6,
          showSymbol: spec.categories.length <= 14,
          lineStyle: { width: 2.4, color: baseColor },
          itemStyle: { color: baseColor, borderWidth: 2, borderColor: dark ? '#191D26' : '#FFFFFF' },
          areaStyle:
            spec.series.length === 1
              ? {
                  color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
                    { offset: 0, color: dark ? 'rgba(56,189,248,0.24)' : 'rgba(2,132,199,0.18)' },
                    { offset: 1, color: dark ? 'rgba(56,189,248,0.0)' : 'rgba(2,132,199,0.0)' },
                  ]),
                }
              : undefined,
          data: s.data,
        };
      }
      return {
        name: s.name,
        type: 'bar',
        yAxisIndex: s.axis ?? 0,
        barMaxWidth: fullscreen ? 42 : 30,
        itemStyle: s.signed
          ? {
              borderRadius: [4, 4, 4, 4],
              color: (params: { value: unknown }) => {
                const v = Number(params.value);
                if (v >= 0) return dark ? '#34D399' : '#059669';
                return dark ? '#FB7185' : '#E11D48';
              },
            }
          : {
              borderRadius: [5, 5, 0, 0],
              color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
                { offset: 0, color: baseColor },
                { offset: 1, color: dark ? 'rgba(56,189,248,0.42)' : 'rgba(2,132,199,0.68)' },
              ]),
            },
        data: s.data,
      };
    }),
  };
}

function EChartCanvas({ spec, mode, theme, height, fullscreen, onReady }: { spec: ChartSpec; mode: 'line' | 'bar'; theme: ThemeName; height: number; fullscreen?: boolean; onReady?: (inst: echarts.ECharts | null) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const instRef = useRef<echarts.ECharts | null>(null);
  const option = useMemo(() => buildOption(spec, mode, theme, fullscreen), [spec, mode, theme, fullscreen]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const inst = echarts.init(el, undefined, { renderer: 'canvas' });
    instRef.current = inst;
    onReady?.(inst);
    const ro = new ResizeObserver(() => inst.resize());
    ro.observe(el);
    return () => {
      ro.disconnect();
      onReady?.(null);
      inst.dispose();
      instRef.current = null;
    };
  }, [onReady]);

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
      backgroundColor: theme === 'dark' ? '#191D26' : '#FFFFFF',
    });
    download(`${fileName}.png`, url);
  };

  return (
    <div className="data-panel">
      <div className="data-panel-bar">
        <div className="view-switch" role="tablist" aria-label="视图切换">
          {chart && (
            <>
              <button type="button" role="tab" aria-selected={view === 'bar'} className={view === 'bar' ? 'on' : ''} onClick={() => setView('bar')}>
                <BarChart3 size={14} /> 柱状图
              </button>
              <button type="button" role="tab" aria-selected={view === 'line'} className={view === 'line' ? 'on' : ''} onClick={() => setView('line')}>
                <LineIcon size={14} /> 折线图
              </button>
            </>
          )}
          <button type="button" role="tab" aria-selected={view === 'table'} className={view === 'table' ? 'on' : ''} onClick={() => setView('table')}>
            <Table2 size={14} /> 明细表
          </button>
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
              <button type="button" className="icon-pill" onClick={exportPng} title="导出高清 PNG 图片">
                <ImageIcon size={13} />
                <span>PNG</span>
              </button>
              <button type="button" className="icon-pill" onClick={() => setFullscreen(true)} title="全屏查看">
                <Maximize2 size={13} />
              </button>
            </>
          )}
        </div>
      </div>

      <div className="data-panel-body">
        {chart && view !== 'table' ? (
          <EChartCanvas spec={chart} mode={view} theme={theme} height={284} onReady={(inst) => { chartInst.current = inst; }} />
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
                      return (
                        <td key={col.key} className={`${col.numeric ? 'num' : ''} ${cellTone(raw, col.tone)}`}>
                          {formatted}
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

      <AnimatePresence>
        {fullscreen && chart && view !== 'table' && (
          <motion.div
            className="modal-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setFullscreen(false)}
          >
            <motion.div
              className="modal-card"
              initial={{ opacity: 0, scale: 0.96, y: 12 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 12 }}
              transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="modal-head">
                <div>
                  <h3>{title}</h3>
                  <p>交互式全屏分析视图 · 悬浮查看精确数值</p>
                </div>
                <div className="modal-head-actions">
                  <button type="button" className="icon-pill" onClick={exportPng}>
                    <ImageIcon size={13} /> 导出 PNG
                  </button>
                  <button type="button" className="icon-pill" onClick={() => setFullscreen(false)} aria-label="关闭全屏">
                    <X size={15} />
                  </button>
                </div>
              </div>
              <EChartCanvas spec={chart} mode={view} theme={theme} height={480} fullscreen />
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
