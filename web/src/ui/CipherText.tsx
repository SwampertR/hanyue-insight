import { useEffect, useState } from 'react';
import { useDocumentVisible, useReducedMotionSafe } from './motion';

export interface CipherTextProps {
  text: string;
  duration?: number;
  className?: string;
}

const CIPHER_GLYPHS = '█▓▒░#$%&*@01ABCDEF';

function easeOutCubic(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

/**
 * 密码学解码文本原语：text 变化时从左到右由密文扰动逐字符解码为真实文本。
 */
export function CipherText({ text, duration = 900, className = '' }: CipherTextProps) {
  const reducedMotion = useReducedMotionSafe();
  const visible = useDocumentVisible();
  const [output, setOutput] = useState<string>(text);

  useEffect(() => {
    if (!text || reducedMotion || !visible || duration <= 0) {
      setOutput(text);
      return;
    }

    const chars = Array.from(text);
    const total = chars.length;
    if (total === 0) {
      setOutput('');
      return;
    }

    let rafId = 0;
    const startTime = performance.now();

    const step = (now: number) => {
      const elapsed = now - startTime;
      const progress = Math.min(1, elapsed / duration);
      if (progress >= 1) {
        setOutput(text);
        return;
      }

      const resolvedCount = Math.floor(easeOutCubic(progress) * total);
      const tickBucket = Math.floor(elapsed / 38);
      let next = '';

      for (let i = 0; i < total; i += 1) {
        const ch = chars[i];
        if (i < resolvedCount || /\s/.test(ch)) {
          next += ch;
        } else {
          const glyphIdx = (tickBucket * 7 + i * 13) % CIPHER_GLYPHS.length;
          next += CIPHER_GLYPHS[glyphIdx];
        }
      }

      setOutput(next);
      rafId = window.requestAnimationFrame(step);
    };

    rafId = window.requestAnimationFrame(step);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [text, duration, reducedMotion, visible]);

  return <span className={className ? `ob-cipher ${className}` : 'ob-cipher'}>{output}</span>;
}
