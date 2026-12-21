import { Activity, ArrowUpRight, ShieldAlert, TrendingDown, TrendingUp } from 'lucide-react';
import type { AnomalyContext, AnomalyHint } from '../types';

interface Props {
  hint: AnomalyHint;
  onJump: (ctx: AnomalyContext) => void;
}

export function AnomalyBanner({ hint, onJump }: Props) {
  const tone = hint.severity === 'high' ? 'is-high' : hint.severity === 'medium' ? 'is-medium' : 'is-normal';
  const Icon =
    hint.severity === 'high'
      ? ShieldAlert
      : hint.direction === 'up'
        ? TrendingUp
        : hint.direction === 'down'
          ? TrendingDown
          : Activity;

  const badgeText =
    hint.severity === 'high' ? '显著异动监测' : hint.severity === 'medium' ? '轻度波动监测' : '基线运行平稳';

  return (
    <div className={`anom-banner ${tone}`} role="status">
      <div className="anom-banner-left">
        <span className="anom-banner-badge">
          <Icon size={13} />
          <span>{badgeText}</span>
        </span>
        <div className="anom-banner-copy">
          <strong>{hint.headline}</strong>
          <span className="anom-banner-meta num">
            {hint.period_label} · 确定性基线对比（0 Token）
          </span>
        </div>
      </div>
      <button
        type="button"
        className="anom-jump-btn"
        onClick={() => onJump(hint.context)}
      >
        <span>一键进入异动归因</span>
        <ArrowUpRight size={14} />
      </button>
    </div>
  );
}
