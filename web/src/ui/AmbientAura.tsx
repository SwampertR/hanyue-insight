import { useDocumentVisible, useReducedMotionSafe } from './motion';

export type AuraState = 'idle' | 'thinking' | 'warn';

export interface AmbientAuraProps {
  state: AuraState;
  className?: string;
}

/**
 * 顶部 220px 三态智能环境光层：idle 静谧呼吸 / thinking 横向光束流动 / warn 香槟琥珀提示。
 */
export function AmbientAura({ state, className = '' }: AmbientAuraProps) {
  const reducedMotion = useReducedMotionSafe();
  const visible = useDocumentVisible();
  const paused = reducedMotion || !visible;

  const classes = ['ob-aura', paused ? 'is-paused' : '', className].filter(Boolean).join(' ');

  return (
    <div className={classes} aria-hidden="true">
      <div className={`ob-aura-layer ${state === 'idle' ? 'is-active' : ''}`}>
        <div className="ob-aura-glow ob-aura-glow--idle" />
      </div>
      <div className={`ob-aura-layer ${state === 'thinking' ? 'is-active' : ''}`}>
        <div className="ob-aura-beam" />
      </div>
      <div className={`ob-aura-layer ${state === 'warn' ? 'is-active' : ''}`}>
        <div className="ob-aura-glow ob-aura-glow--warn" />
      </div>
    </div>
  );
}
