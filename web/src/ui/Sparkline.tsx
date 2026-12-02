import { type CSSProperties, useId, useMemo } from 'react';
import { useReducedMotionSafe } from './motion';

export type SparklineTone = 'pos' | 'neg' | 'gold' | 'cyan';

export interface SparklineProps {
  values: number[];
  good?: boolean;
  tone?: SparklineTone;
  width?: number;
  height?: number;
  area?: boolean;
  animate?: boolean;
  className?: string;
}

const TONE_COLOR: Record<SparklineTone, string> = {
  pos: 'var(--ws-pos)',
  neg: 'var(--ws-neg)',
  gold: 'var(--q-gold)',
  cyan: 'var(--q-cyan)',
};

/**
 * 精密微缩趋势折线原语：700ms 路径描边入场 + 纵向面积渐变填充。
 */
export function Sparkline({
  values,
  good = true,
  tone,
  width = 68,
  height = 24,
  area = true,
  animate = true,
  className = '',
}: SparklineProps) {
  const rawId = useId();
  const gradId = `ob-spark-grad-${rawId.replace(/:/g, '')}`;
  const reducedMotion = useReducedMotionSafe();

  const geometry = useMemo(() => {
    if (values.length < 2) return null;
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min;
    const pad = Math.min(3, height / 4);
    const usableH = Math.max(1, height - pad * 2);

    const points = values.map((v, i) => {
      const x = (i / (values.length - 1)) * width;
      const y = span === 0 ? height / 2 : height - pad - ((v - min) / span) * usableH;
      return { x, y };
    });

    let linePath = '';
    let totalLen = 0;
    for (let i = 0; i < points.length; i += 1) {
      const p = points[i];
      linePath += `${i === 0 ? 'M' : 'L'}${p.x.toFixed(2)},${p.y.toFixed(2)}`;
      if (i > 0) {
        const prev = points[i - 1];
        totalLen += Math.hypot(p.x - prev.x, p.y - prev.y);
      }
    }

    const first = points[0];
    const last = points[points.length - 1];
    const areaPath = `${linePath} L${last.x.toFixed(2)},${height.toFixed(2)} L${first.x.toFixed(2)},${height.toFixed(2)} Z`;

    return {
      linePath,
      areaPath,
      totalLen: Math.max(1, Math.ceil(totalLen)),
      last,
    };
  }, [values, width, height]);

  if (!geometry) return null;

  const resolvedTone: SparklineTone = tone ?? (good ? 'pos' : 'neg');
  const shouldAnimate = animate && !reducedMotion;
  const lineStyle = shouldAnimate
    ? ({ '--spark-len': String(geometry.totalLen) } as CSSProperties)
    : undefined;

  const classes = ['ob-spark', 'spark', good ? 'good' : 'bad', className].filter(Boolean).join(' ');

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className={classes}
      style={{ color: TONE_COLOR[resolvedTone] }}
      aria-hidden="true"
    >
      {area && (
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity={0.28} />
            <stop offset="100%" stopColor="currentColor" stopOpacity={0} />
          </linearGradient>
        </defs>
      )}
      {area && (
        <path
          d={geometry.areaPath}
          fill={`url(#${gradId})`}
          className={shouldAnimate ? 'ob-spark-area is-animated' : 'ob-spark-area'}
        />
      )}
      <path
        d={geometry.linePath}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeDasharray={shouldAnimate ? geometry.totalLen : undefined}
        style={lineStyle}
        className={shouldAnimate ? 'ob-spark-line is-animated' : 'ob-spark-line'}
      />
      <circle
        cx={geometry.last.x}
        cy={geometry.last.y}
        r={2}
        fill="currentColor"
        className={shouldAnimate ? 'ob-spark-area is-animated' : undefined}
      />
    </svg>
  );
}
