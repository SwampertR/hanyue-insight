import { useReducedMotion } from 'framer-motion';
import { useEffect, useState } from 'react';

/** 统一物理弹簧曲线 */
export const OB_SPRING = { type: 'spring' as const, stiffness: 420, damping: 36 };

/** 统一指数减速缓动曲线 */
export const OB_EASE = [0.22, 1, 0.36, 1] as const;

/** 统一 Stagger 节奏与容器/子项 Variants */
export const OB_STAGGER = {
  fast: 0.03,
  base: 0.06,
  section: 0.08,
  container: {
    hidden: { opacity: 0 },
    show: {
      opacity: 1,
      transition: { staggerChildren: 0.06, delayChildren: 0.04 },
    },
  },
  item: {
    hidden: { opacity: 0, y: 12 },
    show: {
      opacity: 1,
      y: 0,
      transition: { duration: 0.42, ease: OB_EASE },
    },
  },
} as const;

/**
 * 安全读取系统 prefers-reduced-motion 偏好，始终返回确定 boolean。
 */
export function useReducedMotionSafe(): boolean {
  const fmReduced = useReducedMotion();
  const [mqReduced, setMqReduced] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => setMqReduced(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  return Boolean(fmReduced ?? mqReduced);
}

/**
 * 监听标签页可见性（document.hidden），用于暂停后台动画与 Canvas 绘制。
 */
export function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState<boolean>(() => {
    if (typeof document === 'undefined') return true;
    return !document.hidden;
  });

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  return visible;
}
