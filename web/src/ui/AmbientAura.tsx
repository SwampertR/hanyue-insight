import { useEffect, useRef } from 'react';
import { useDocumentVisible, useReducedMotionSafe } from './motion';

export type AuraState = 'idle' | 'thinking' | 'warn';

export interface AmbientAuraProps {
  state: AuraState;
  className?: string;
}

/**
 * VisionOS 全屏体积呼吸光场：
 * - 4 团预羽化径向渐变光团（零 filter: blur、零 SVG 滤镜），仅 translate3d 漂移；
 * - 远/近两层景深随鼠标视差（rAF 节流写入 CSS 变量，只驱动 transform）；
 * - 一条缓慢扫过的焦散光带，让玻璃有“光在流动”的折射感；
 * - AI 思考 / 风险预警时整体切换色温与呼吸速率。
 */
export function AmbientAura({ state, className = '' }: AmbientAuraProps) {
  const reducedMotion = useReducedMotionSafe();
  const visible = useDocumentVisible();
  const paused = reducedMotion || !visible;
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = rootRef.current;
    if (!el || reducedMotion) return;
    let raf = 0;
    let tx = 0;
    let ty = 0;
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      tx = e.clientX / Math.max(1, window.innerWidth) - 0.5;
      ty = e.clientY / Math.max(1, window.innerHeight) - 0.5;
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        el.style.setProperty('--px', tx.toFixed(3));
        el.style.setProperty('--py', ty.toFixed(3));
      });
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    return () => {
      window.removeEventListener('pointermove', onMove);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [reducedMotion]);

  const classes = ['ob-aura', 'ob-aura--spatial', paused ? 'is-paused' : '', className].filter(Boolean).join(' ');

  return (
    <div ref={rootRef} className={classes} data-aura={state} aria-hidden="true">
      <div className="ob-aura-depth ob-aura-depth--far">
        <div className="ob-orb ob-orb--1" />
        <div className="ob-orb ob-orb--2" />
      </div>
      <div className="ob-aura-depth ob-aura-depth--near">
        <div className="ob-orb ob-orb--3" />
        <div className="ob-orb ob-orb--4" />
      </div>
      <div className="ob-caustic" />
      <div className="ob-horizon" />
      <div className={`ob-aura-layer ob-aura-layer--thinking ${state === 'thinking' ? 'is-active' : ''}`}>
        <div className="ob-aura-beam" />
      </div>
    </div>
  );
}
