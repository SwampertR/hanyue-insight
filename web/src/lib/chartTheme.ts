import * as echarts from 'echarts/core';
import type { ThemeName } from '../types';

export interface ChartTokens {
  dark: boolean;
  palette: readonly [string, string, string, string];
  ink: string;
  inkStrong: string;
  muted: string;
  gridLine: string;
  surfaceBg: string;
  tooltipBg: string;
  tooltipBorder: string;
  pos: string;
  neg: string;
  gold: string;
  cyan: string;
  sky: string;
}

export interface GlassTooltipConfig {
  trigger: 'axis' | 'item';
  backgroundColor: string;
  borderColor: string;
  borderWidth: number;
  padding: [number, number];
  textStyle: {
    color: string;
    fontSize: number;
  };
  extraCssText: string;
  axisPointer: {
    type: 'cross';
    lineStyle: { color: string; width: number };
    crossStyle: { color: string; width: number };
    shadowStyle: { color: string };
    label: {
      backgroundColor: string;
      color: string;
      fontSize: number;
    };
  };
}

export interface GlowLineConfig {
  lineStyle: {
    width: number;
    color: string;
    shadowColor: string;
    shadowBlur: number;
    shadowOffsetY: number;
  };
  itemStyle: {
    color: string;
    borderWidth: number;
    borderColor: string;
    shadowColor: string;
    shadowBlur: number;
  };
}

export interface AreaLayersConfig {
  opacity: number;
  color: echarts.graphic.LinearGradient;
}

export interface RoundBarConfig {
  borderRadius: [number, number, number, number];
  color: echarts.graphic.LinearGradient;
  shadowColor: string;
  shadowBlur: number;
  shadowOffsetY: number;
}

const DARK_PALETTE = ['#38BDF8', '#5EEAD4', '#F5B74F', '#A78BFA'] as const;
const LIGHT_PALETTE = ['#0284C7', '#0D9488', '#B7791F', '#7C3AED'] as const;

function withAlpha(color: string, alpha: number): string {
  const hex = color.trim();
  if (hex.startsWith('#')) {
    const raw = hex.slice(1);
    const full = raw.length === 3 ? raw.split('').map((c) => c + c).join('') : raw;
    if (full.length === 6) {
      const r = parseInt(full.slice(0, 2), 16);
      const g = parseInt(full.slice(2, 4), 16);
      const b = parseInt(full.slice(4, 6), 16);
      if ([r, g, b].every(Number.isFinite)) {
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
      }
    }
  }
  const rgbMatch = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i.exec(hex);
  if (rgbMatch) {
    return `rgba(${rgbMatch[1]}, ${rgbMatch[2]}, ${rgbMatch[3]}, ${alpha})`;
  }
  return color;
}

/**
 * 返回当前明暗主题下的 ECharts 黑曜石量化视觉 Token。
 */
export function chartTokens(theme: ThemeName): ChartTokens {
  const dark = theme === 'dark';
  return {
    dark,
    palette: dark ? DARK_PALETTE : LIGHT_PALETTE,
    ink: dark ? '#CBD5E1' : '#334155',
    inkStrong: dark ? '#F1F5F9' : '#0F172A',
    muted: dark ? '#94A3B8' : '#64748B',
    gridLine: dark ? 'rgba(148, 197, 255, 0.1)' : 'rgba(15, 23, 42, 0.08)',
    surfaceBg: dark ? '#080C14' : '#FFFFFF',
    tooltipBg: dark ? 'rgba(8, 12, 20, 0.72)' : 'rgba(255, 255, 255, 0.88)',
    tooltipBorder: dark ? 'rgba(148, 197, 255, 0.18)' : 'rgba(15, 23, 42, 0.12)',
    pos: dark ? '#34D399' : '#047857',
    neg: dark ? '#FB7185' : '#E11D48',
    gold: dark ? '#F5B74F' : '#B7791F',
    cyan: dark ? '#5EEAD4' : '#0D9488',
    sky: dark ? '#38BDF8' : '#0284C7',
  };
}

/**
 * 磨砂玻璃 Tooltip 与高精度十字准线配置（兼容 echarts 与 echarts/core）。
 */
export function glassTooltip(
  theme: ThemeName,
  trigger: 'axis' | 'item' = 'axis',
): GlassTooltipConfig {
  const t = chartTokens(theme);
  return {
    trigger,
    backgroundColor: t.tooltipBg,
    borderColor: t.tooltipBorder,
    borderWidth: 1,
    padding: [10, 14],
    textStyle: { color: t.inkStrong, fontSize: 12 },
    extraCssText: t.dark
      ? 'backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);border-radius:12px;box-shadow:0 12px 32px rgba(0,0,0,0.5);'
      : 'backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);border-radius:12px;box-shadow:0 12px 32px rgba(15,23,42,0.12);',
    axisPointer: {
      type: 'cross',
      lineStyle: {
        color: t.dark ? 'rgba(94, 234, 212, 0.45)' : 'rgba(2, 132, 199, 0.35)',
        width: 1,
      },
      crossStyle: {
        color: t.dark ? 'rgba(94, 234, 212, 0.35)' : 'rgba(2, 132, 199, 0.25)',
        width: 1,
      },
      shadowStyle: {
        color: t.dark ? 'rgba(56, 189, 248, 0.06)' : 'rgba(2, 132, 199, 0.05)',
      },
      label: {
        backgroundColor: t.dark ? '#141B2A' : '#0F172A',
        color: '#F1F5F9',
        fontSize: 11,
      },
    },
  };
}

/**
 * 带光学外发光的折线系列样式。
 */
export function glowLine(color: string, theme: ThemeName): GlowLineConfig {
  const t = chartTokens(theme);
  return {
    lineStyle: {
      width: 2.4,
      color,
      shadowColor: withAlpha(color, t.dark ? 0.52 : 0.24),
      shadowBlur: 12,
      shadowOffsetY: 3,
    },
    itemStyle: {
      color,
      borderWidth: 2,
      borderColor: t.surfaceBg,
      shadowColor: withAlpha(color, t.dark ? 0.52 : 0.22),
      shadowBlur: 8,
    },
  };
}

/**
 * 三段纵向半透明面积渐变（0.32 -> 0.08 -> 0）。
 */
export function areaLayers(color: string, theme: ThemeName): AreaLayersConfig {
  const dark = theme === 'dark';
  return {
    opacity: dark ? 1 : 0.82,
    color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
      { offset: 0, color: withAlpha(color, 0.32) },
      { offset: 0.62, color: withAlpha(color, 0.08) },
      { offset: 1, color: withAlpha(color, 0) },
    ]),
  };
}

/**
 * 圆角微光柱状图样式。
 */
export function roundBar(color: string, theme: ThemeName): RoundBarConfig {
  const dark = theme === 'dark';
  return {
    borderRadius: [6, 6, 0, 0],
    color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
      { offset: 0, color },
      { offset: 1, color: withAlpha(color, dark ? 0.36 : 0.62) },
    ]),
    shadowColor: withAlpha(color, dark ? 0.35 : 0.16),
    shadowBlur: 10,
    shadowOffsetY: 2,
  };
}

/** 统一图表入场动画常量 */
export const CHART_ANIMATION = {
  animationDuration: 900,
  animationEasing: 'cubicOut' as const,
  barDelay: (idx: number): number => idx * 40,
};

/**
 * 返回自适应 prefers-reduced-motion 的统一图表动画配置。
 */
export function chartAnimation(
  reducedMotion = false,
  staggered = false,
): {
  animation: boolean;
  animationDuration: number;
  animationEasing: 'cubicOut';
  animationDelay?: (idx: number) => number;
} {
  if (reducedMotion) {
    return {
      animation: false,
      animationDuration: 0,
      animationEasing: 'cubicOut',
    };
  }
  return {
    animation: true,
    animationDuration: CHART_ANIMATION.animationDuration,
    animationEasing: CHART_ANIMATION.animationEasing,
    ...(staggered ? { animationDelay: CHART_ANIMATION.barDelay } : {}),
  };
}
