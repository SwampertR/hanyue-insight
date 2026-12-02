import {
  type ComponentPropsWithoutRef,
  type ComponentRef,
  type ElementType,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
} from 'react';

export type SpotlightTag =
  | 'div'
  | 'section'
  | 'article'
  | 'aside'
  | 'header'
  | 'footer'
  | 'main'
  | 'nav'
  | 'button'
  | 'a'
  | 'li';

/**
 * 监听 pointermove 并使用 requestAnimationFrame 节流写入 --mx / --my 相对坐标（px）。
 */
export function useSpotlight<T extends HTMLElement = HTMLElement>(
  ref: RefObject<T | null>,
  disabled = false,
): void {
  useEffect(() => {
    const el = ref.current;
    if (!el || disabled) return;

    let rafId = 0;
    let latestX = 0;
    let latestY = 0;

    const flush = () => {
      rafId = 0;
      const rect = el.getBoundingClientRect();
      el.style.setProperty('--mx', `${(latestX - rect.left).toFixed(1)}px`);
      el.style.setProperty('--my', `${(latestY - rect.top).toFixed(1)}px`);
    };

    const onPointerMove = (e: PointerEvent) => {
      latestX = e.clientX;
      latestY = e.clientY;
      if (!rafId) {
        rafId = window.requestAnimationFrame(flush);
      }
    };

    el.addEventListener('pointermove', onPointerMove, { passive: true });
    return () => {
      el.removeEventListener('pointermove', onPointerMove);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [ref, disabled]);
}

export interface SpotlightOwnProps<T extends SpotlightTag = 'div'> {
  as?: T;
  className?: string;
  scan?: boolean;
  gold?: boolean;
  disableSpotlight?: boolean;
  ref?: Ref<ComponentRef<T>>;
  children?: ReactNode;
}

export type SpotlightSurfaceProps<T extends SpotlightTag = 'div'> = SpotlightOwnProps<T> &
  Omit<ComponentPropsWithoutRef<T>, keyof SpotlightOwnProps<T>>;

/**
 * VisionOS 液态玻璃光学表面容器：顶部 1px 镜面高光 + 鼠标跟随聚光边框 + 可选斜向扫光与香槟金变体。
 */
export function SpotlightSurface<T extends SpotlightTag = 'div'>({
  as,
  className = '',
  scan = false,
  gold = false,
  disableSpotlight = false,
  ref,
  children,
  ...rest
}: SpotlightSurfaceProps<T>) {
  const localRef = useRef<HTMLElement | null>(null);
  useSpotlight(localRef, disableSpotlight);

  const assignRef = useCallback(
    (node: HTMLElement | null) => {
      localRef.current = node;
      if (!ref) return;
      if (typeof ref === 'function') {
        ref(node as ComponentRef<T> | null);
      } else if (typeof ref === 'object') {
        (ref as { current: ComponentRef<T> | null }).current = node as ComponentRef<T> | null;
      }
    },
    [ref],
  );

  const classes = [
    'ob-surface',
    gold ? 'ob-surface--gold' : '',
    scan ? 'ob-scan' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  const Tag = (as ?? 'div') as ElementType;

  return (
    <Tag ref={assignRef} className={classes} {...rest}>
      {scan && <span className="ob-scan-layer" aria-hidden="true" />}
      {children}
    </Tag>
  );
}
