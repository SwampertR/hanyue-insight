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
  borderColor?: string;
  borderWidth?: number;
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
    gridLine: dark ? 'rgba(186, 230, 253, 0.08)' : 'rgba(15, 23, 42, 0.07)',
    surfaceBg: dark ? '#04070E' : '#F8FAFC',
    tooltipBg: dark ? 'rgba(12, 19, 34, 0.94)' : 'rgba(255, 255, 255, 0.96)',
    tooltipBorder: dark ? 'rgba(186, 230, 253, 0.24)' : 'rgba(148, 163, 184, 0.28)',
    pos: dark ? '#34D399' : '#047857',
    neg: dark ? '#FB7185' : '#E11D48',
    gold: dark ? '#F5B74F' : '#B7791F',
    cyan: dark ? '#67E8F9' : '#0D9488',
    sky: dark ? '#38BDF8' : '#0284C7',
  };
}

/**
 * VisionOS 液态磨砂玻璃 Tooltip 与激光十字准线配置（兼容 echarts 与 echarts/core）。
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
    padding: [11, 15],
    textStyle: { color: t.inkStrong, fontSize: 12 },
    extraCssText: t.dark
      ? 'backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);border-radius:14px;box-shadow:inset 0 1px 0 rgba(255,255,255,0.2),0 18px 42px -12px rgba(0,0,0,0.68);'
      : 'backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);border-radius:14px;box-shadow:inset 0 1px 0 rgba(255,255,255,0.95),0 16px 36px -12px rgba(15,23,42,0.18);',
    axisPointer: {
      type: 'cross',
      lineStyle: {
        color: t.dark ? 'rgba(103, 232, 249, 0.52)' : 'rgba(2, 132, 199, 0.42)',
        width: 1,
      },
      crossStyle: {
        color: t.dark ? 'rgba(103, 232, 249, 0.36)' : 'rgba(2, 132, 199, 0.28)',
        width: 1,
      },
      shadowStyle: {
        color: t.dark ? 'rgba(56, 189, 248, 0.08)' : 'rgba(2, 132, 199, 0.06)',
      },
      label: {
        backgroundColor: t.dark ? 'rgba(14, 22, 38, 0.85)' : '#0F172A',
        color: '#F4F8FF',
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
      width: 2.6,
      color,
      shadowColor: withAlpha(color, t.dark ? 0.62 : 0.28),
      shadowBlur: 16,
      shadowOffsetY: 3,
    },
    itemStyle: {
      color: t.dark ? '#F4F8FF' : '#FFFFFF',
      borderWidth: 2.4,
      borderColor: color,
      shadowColor: withAlpha(color, t.dark ? 0.65 : 0.32),
      shadowBlur: 12,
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
      { offset: 0, color: withAlpha(color, dark ? 0.34 : 0.26) },
      { offset: 0.62, color: withAlpha(color, dark ? 0.09 : 0.07) },
      { offset: 1, color: withAlpha(color, 0) },
    ]),
  };
}

/**
 * VisionOS 冰晶光学柱状图样式：半透明渐变光柱 + 顶部高光描边封口 + 柔和外发光。
 */
export function roundBar(color: string, theme: ThemeName): RoundBarConfig {
  const dark = theme === 'dark';
  return {
    borderRadius: [8, 8, 2, 2],
    color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
      { offset: 0, color: withAlpha(color, dark ? 0.92 : 0.86) },
      { offset: 0.18, color: withAlpha(color, dark ? 0.62 : 0.64) },
      { offset: 1, color: withAlpha(color, dark ? 0.14 : 0.18) },
    ]),
    borderColor: withAlpha('#ffffff', dark ? 0.36 : 0.65),
    borderWidth: 1,
    shadowColor: withAlpha(color, dark ? 0.44 : 0.2),
    shadowBlur: 16,
    shadowOffsetY: -1,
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
