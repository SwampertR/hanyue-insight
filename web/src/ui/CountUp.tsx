import { useEffect, useRef, useState } from 'react';
import { useDocumentVisible, useReducedMotionSafe } from './motion';

export interface CountUpProps {
  value: string | number;
  duration?: number;
  className?: string;
}

interface ParsedMetric {
  prefix: string;
  target: number;
  decimals: number;
  useComma: boolean;
  explicitPlus: boolean;
  suffix: string;
}

const VALUE_RE = /^([^\d+-]*)([+-]?[\d,]*\.?\d+)(.*)$/;

function parseMetric(raw: string): ParsedMetric | null {
  const match = VALUE_RE.exec(raw.trim());
  if (!match) return null;
  const [, prefix, numStr, suffix] = match;
  const clean = numStr.replace(/,/g, '');
  const target = Number(clean);
  if (!Number.isFinite(target)) return null;

  const dotIdx = clean.indexOf('.');
  const decimals = dotIdx >= 0 ? clean.length - dotIdx - 1 : 0;

  return {
    prefix,
    target,
    decimals,
    useComma: numStr.includes(','),
    explicitPlus: numStr.startsWith('+'),
    suffix,
  };
}

function formatNumeric(val: number, decimals: number, useComma: boolean, explicitPlus: boolean): string {
  const epsilon = Math.pow(10, -(decimals + 1));
  const normalized = Math.abs(val) < epsilon ? 0 : val;
  const fixed = Math.abs(normalized).toFixed(decimals);
  const [intPart, fracPart] = fixed.split('.');
  const grouped = useComma ? intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',') : intPart;
  const sign = normalized < 0 ? '-' : explicitPlus && normalized > 0 ? '+' : '';
  return fracPart !== undefined ? `${sign}${grouped}.${fracPart}` : `${sign}${grouped}`;
}

function easeOutExpo(t: number): number {
  return t >= 1 ? 1 : 1 - Math.pow(2, -10 * t);
}

/**
 * 金融数值平滑计数原语：保留原始前缀、后缀、小数位与千分位格式；
 * 异步数据由 0 首次到达真实非零数值时可正常播放计数动效。
 */
export function CountUp({ value, duration = 900, className }: CountUpProps) {
  const rawText = String(value);
  const reducedMotion = useReducedMotionSafe();
  const visible = useDocumentVisible();
  const hasPlayedRef = useRef(false);

  const [display, setDisplay] = useState<string>(() => {
    if (reducedMotion || !visible) return rawText;
    const parsed = parseMetric(rawText);
    if (!parsed || parsed.target === 0) return rawText;
    return `${parsed.prefix}${formatNumeric(0, parsed.decimals, parsed.useComma, parsed.explicitPlus)}${parsed.suffix}`;
  });

  useEffect(() => {
    const parsed = parseMetric(rawText);
    if (hasPlayedRef.current || reducedMotion || !visible || !parsed || duration <= 0) {
      if (parsed && parsed.target !== 0) hasPlayedRef.current = true;
      setDisplay(rawText);
      return;
    }
    if (parsed.target === 0) {
      // 初始为 0（如异步接口未返回）时不锁定 hasPlayedRef，待真实数据到达再播放一次动画
      setDisplay(rawText);
      return;
    }

    let rafId = 0;
    const startTime = performance.now();

    const tick = (now: number) => {
      const elapsed = now - startTime;
      const progress = Math.min(1, elapsed / duration);
      if (progress >= 1) {
        hasPlayedRef.current = true;
        setDisplay(rawText);
        return;
      }
      const current = parsed.target * easeOutExpo(progress);
      setDisplay(
        `${parsed.prefix}${formatNumeric(current, parsed.decimals, parsed.useComma, parsed.explicitPlus)}${parsed.suffix}`,
      );
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [rawText, duration, reducedMotion, visible]);

  return <span className={className ? `num ${className}` : 'num'}>{display}</span>;
}
