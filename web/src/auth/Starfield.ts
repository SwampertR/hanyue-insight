/**
 * Starfield · Obsidian Quant Observatory 三层交互 Canvas2D 背景引擎
 * 1. 金融数据星云粒子（~220 颗，冰晶青/天青/香槟金 + 鼠标引力微扰 + 视差纵深）
 * 2. 3D 透视坐标地平线网格（精密量化坐标网格 + 轨道脉冲光流）
 * 3. 实时流动光轨粒子（沿优雅透视曲线滑动的柔光拖尾）
 *
 * DPR 严格上限 1.5；document.hidden 自动暂停；prefers-reduced-motion 绘制静态帧。
 */
interface Particle {
  x: number;
  y: number;
  z: number; // 纵深 0.22 - 1.0 (1 = 最近)
  ox: number;
  oy: number;
  phase: number;
  hue: number; // 0 = 天青 #38BDF8, 1 = 冰晶青 #5EEAD4, 2 = 香槟金 #F5B74F, 3 = 冰雾白青
}

interface Pulse {
  lane: number;
  p: number;
  speed: number;
  gold: boolean;
}

interface LightTrail {
  yRatio: number;
  amp: number;
  freq: number;
  phase: number;
  progress: number;
  speed: number;
  length: number;
  hue: number;
}

interface Ripple {
  x: number;
  y: number;
  t: number;
}

// 冰晶青 / 天青 / 香槟金 / 冰雾白青（完全剔除靛紫色）
const COLORS = ['56,189,248', '94,234,212', '245,183,79', '186,230,253'] as const;

export class Starfield {
  private ctx: CanvasRenderingContext2D;
  private w = 0;
  private h = 0;
  private dpr = 1;
  private particles: Particle[] = [];
  private pulses: Pulse[] = [];
  private trails: LightTrail[] = [];
  private ripples: Ripple[] = [];
  private mouse = { x: -9999, y: -9999, sx: 0.5, sy: 0.5, tx: 0.5, ty: 0.5 };
  private raf = 0;
  private last = 0;
  private time = 0;
  private warp = 0;
  private warpTarget = 0;
  private reducedQuery =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;
  private reduced = this.reducedQuery?.matches ?? false;
  private gridGradient: CanvasGradient | null = null;
  private running = false;

  constructor(private canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas2D unavailable');
    this.ctx = ctx;
  }

  start() {
    this.resize();
    window.addEventListener('resize', this.resize);
    window.addEventListener('pointermove', this.onMove, { passive: true });
    window.addEventListener('pointerdown', this.onDown, { passive: true });
    document.addEventListener('visibilitychange', this.onVisibility);
    this.reducedQuery?.addEventListener('change', this.onReducedChange);
    this.running = true;
    this.last = performance.now();
    if (this.reduced) {
      this.frame(this.last, true);
    } else if (!document.hidden) {
      this.raf = requestAnimationFrame(this.loop);
    }
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    window.removeEventListener('resize', this.resize);
    window.removeEventListener('pointermove', this.onMove);
    window.removeEventListener('pointerdown', this.onDown);
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.reducedQuery?.removeEventListener('change', this.onReducedChange);
  }

  destroy() {
    this.stop();
  }

  setWarp(on: boolean) {
    this.warpTarget = on ? 1 : 0;
    if (this.reduced && on) {
      this.warp = 0.65;
      this.frame(performance.now(), true);
    }
  }

  private onReducedChange = () => {
    this.reduced = this.reducedQuery?.matches ?? false;
    if (this.reduced) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
      this.frame(performance.now(), true);
    } else if (this.running && !document.hidden && !this.raf) {
      this.last = performance.now();
      this.raf = requestAnimationFrame(this.loop);
    }
  };

  private onVisibility = () => {
    if (document.hidden) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    } else if (this.running && !this.reduced && !this.raf) {
      this.last = performance.now();
      this.raf = requestAnimationFrame(this.loop);
    }
  };

  private onMove = (e: PointerEvent) => {
    this.mouse.x = e.clientX;
    this.mouse.y = e.clientY;
    this.mouse.tx = e.clientX / (this.w || 1);
    this.mouse.ty = e.clientY / (this.h || 1);
  };

  private onDown = (e: PointerEvent) => {
    if (this.reduced) return;
    if (this.ripples.length > 4) this.ripples.shift();
    this.ripples.push({ x: e.clientX, y: e.clientY, t: 0 });
  };

  private resize = () => {
    const { canvas } = this;
    this.w = canvas.clientWidth || window.innerWidth;
    this.h = canvas.clientHeight || window.innerHeight;
    this.dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    canvas.width = Math.round(this.w * this.dpr);
    canvas.height = Math.round(this.h * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    const target = Math.min(220, Math.max(120, Math.round((this.w * this.h) / 6200)));
    const rand = mulberry(19);
    this.particles = Array.from({ length: target }, () => {
      const r = rand();
      const hue = r < 0.42 ? 0 : r < 0.8 ? 1 : r < 0.92 ? 2 : 3;
      return {
        x: rand() * this.w,
        y: rand() * this.h * 0.94,
        z: 0.22 + rand() * 0.78,
        ox: 0,
        oy: 0,
        phase: rand() * Math.PI * 2,
        hue,
      };
    });

    this.pulses = Array.from({ length: 8 }, (_, i) => ({
      lane: ((i * 5) % 19) - 9,
      p: rand(),
      speed: 0.055 + rand() * 0.065,
      gold: i % 4 === 3,
    }));

    this.trails = Array.from({ length: 5 }, (_, i) => ({
      yRatio: 0.16 + i * 0.11,
      amp: 24 + rand() * 28,
      freq: 1.4 + rand() * 1.1,
      phase: rand() * Math.PI * 2,
      progress: rand(),
      speed: 0.08 + rand() * 0.07,
      length: 0.18 + rand() * 0.1,
      hue: i === 2 ? 2 : i % 2,
    }));

    const horizon = this.h * 0.59;
    const g = this.ctx.createLinearGradient(0, horizon, 0, this.h);
    g.addColorStop(0, 'rgba(94,234,212,0)');
    g.addColorStop(0.32, 'rgba(56,189,248,0.08)');
    g.addColorStop(1, 'rgba(94,234,212,0.2)');
    this.gridGradient = g;

    if (this.reduced) {
      this.frame(performance.now(), true);
    }
  };

  private loop = (now: number) => {
    if (!this.running || this.reduced || document.hidden) {
      this.raf = 0;
      return;
    }
    this.frame(now, false);
    this.raf = requestAnimationFrame(this.loop);
  };

  private frame(now: number, still: boolean) {
    const dt = still ? 0 : Math.min(0.05, Math.max(0, (now - this.last) / 1000));
    this.last = now;
    this.time += dt;
    const { ctx, w, h, mouse } = this;
    mouse.sx += (mouse.tx - mouse.sx) * (still ? 1 : 0.05);
    mouse.sy += (mouse.ty - mouse.sy) * (still ? 1 : 0.05);
    if (!still) {
      this.warp += (this.warpTarget - this.warp) * (this.warpTarget ? 0.065 : 0.1);
    }
    const warp = this.warp;

    ctx.clearRect(0, 0, w, h);
    this.drawGrid(dt, 1 - warp * 0.88, warp);
    this.drawLightTrails(dt, warp);
    this.drawParticles(dt, warp);
    this.drawRipples(dt);
  }

  /** Layer 1: 3D 透视坐标地平线网格 + 轨道光脉冲 */
  private drawGrid(dt: number, alpha: number, warp: number) {
    if (alpha < 0.02) return;
    const { ctx, w, h, mouse, time } = this;
    const horizon = h * 0.59;
    const vx = w * 0.5 + (mouse.sx - 0.5) * -88;
    const spacing = w / 9;

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = this.gridGradient ?? 'rgba(56,189,248,0.1)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = -14; i <= 14; i++) {
      ctx.moveTo(vx + i * spacing * 0.075, horizon);
      ctx.lineTo(vx + i * spacing * (1.35 + warp * 0.35), h + 4);
    }
    const rows = 16;
    const phase = (time * (0.14 + warp * 0.9)) % 1;
    for (let k = 0; k < rows; k++) {
      const p = (k + phase) / rows;
      const y = horizon + (h - horizon) * p * p;
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
    }
    ctx.stroke();

    // 沿透视轨流动的金融脉冲
    ctx.lineCap = 'round';
    const step = dt > 0 ? dt : 0;
    for (const pulse of this.pulses) {
      pulse.p += pulse.speed * (1 + warp * 4.5) * step;
      if (pulse.p > 1) {
        pulse.p = 0;
        pulse.lane = Math.round(Math.random() * 18) - 9;
      }
      const p = pulse.p * pulse.p;
      const x0 = vx + pulse.lane * spacing * 0.075;
      const x1 = vx + pulse.lane * spacing * 1.35;
      const len = 0.085 + warp * 0.08;
      const a = Math.max(0, p - len);
      const ax = x0 + (x1 - x0) * a;
      const ay = horizon + (h - horizon) * a;
      const bx = x0 + (x1 - x0) * p;
      const by = horizon + (h - horizon) * p;
      const grad = ctx.createLinearGradient(ax, ay, bx, by);
      const rgb = pulse.gold ? '245,183,79' : '94,234,212';
      grad.addColorStop(0, `rgba(${rgb},0)`);
      grad.addColorStop(1, `rgba(${rgb},${(0.18 + 0.56 * pulse.p).toFixed(3)})`);
      ctx.strokeStyle = grad;
      ctx.lineWidth = 1 + pulse.p * 1.6;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      ctx.stroke();
    }

    // 地平线光学微光带 + 坐标刻度
    const hg = ctx.createLinearGradient(0, 0, w, 0);
    hg.addColorStop(0, 'rgba(56,189,248,0)');
    hg.addColorStop(0.5, 'rgba(94,234,212,0.34)');
    hg.addColorStop(1, 'rgba(56,189,248,0)');
    ctx.strokeStyle = hg;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, horizon);
    ctx.lineTo(w, horizon);
    ctx.stroke();
    ctx.restore();
  }

  /** Layer 2: 沿曲线/透视轨流动的实时光轨粒子 */
  private drawLightTrails(dt: number, warp: number) {
    const { ctx, w, h, mouse, trails } = this;
    const parallaxY = (mouse.sy - 0.5) * 18;

    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';

    for (const trail of trails) {
      if (dt > 0) {
        trail.progress += trail.speed * (1 + warp * 3.8) * dt;
        if (trail.progress > 1 + trail.length) {
          trail.progress = -0.05;
        }
      }

      const endP = Math.min(1, trail.progress);
      const startP = Math.max(0, trail.progress - trail.length);
      if (endP <= startP) continue;

      const segments = 16;
      const baseY = h * trail.yRatio + parallaxY * 0.5;
      const rgb = COLORS[trail.hue];

      const pointAt = (t: number) => {
        const x = t * w;
        const y = baseY + Math.sin(t * Math.PI * trail.freq + trail.phase) * trail.amp * (1 - warp * 0.6);
        return { x, y };
      };

      const pStart = pointAt(startP);
      const pEnd = pointAt(endP);
      const grad = ctx.createLinearGradient(pStart.x, pStart.y, pEnd.x, pEnd.y);
      grad.addColorStop(0, `rgba(${rgb},0)`);
      grad.addColorStop(0.65, `rgba(${rgb},0.16)`);
      grad.addColorStop(1, `rgba(${rgb},0.48)`);

      ctx.strokeStyle = grad;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      for (let s = 0; s <= segments; s++) {
        const t = startP + ((endP - startP) * s) / segments;
        const pt = pointAt(t);
        if (s === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      }
      ctx.stroke();

      // 头部高光微粒
      ctx.fillStyle = `rgba(${rgb},0.72)`;
      ctx.beginPath();
      ctx.arc(pEnd.x, pEnd.y, 1.8, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }

  /** Layer 3: ~220 颗金融数据星云粒子 + 星图连线 + 鼠标引力微扰 */
  private drawParticles(dt: number, warp: number) {
    const { ctx, w, h, mouse, time, particles } = this;
    const cx = w / 2;
    const cy = h * 0.46;
    const R = 175;
    const px = (mouse.sx - 0.5) * 40;
    const py = (mouse.sy - 0.5) * 26;
    const pos = new Float32Array(particles.length * 2);

    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      if (dt > 0) {
        p.y -= dt * 6.5 * p.z;
        if (p.y < -10) p.y = h * 0.95;

        if (warp > 0.01) {
          const dx = p.x - cx;
          const dy = p.y - cy;
          const d = Math.hypot(dx, dy) || 1;
          const speed = warp * warp * 1500 * p.z * dt;
          p.x += (dx / d) * speed;
          p.y += (dy / d) * speed;
          if (p.x < -40 || p.x > w + 40 || p.y < -40 || p.y > h + 40) {
            const a = Math.random() * Math.PI * 2;
            const r = 10 + Math.random() * 64;
            p.x = cx + Math.cos(a) * r;
            p.y = cy + Math.sin(a) * r;
          }
        }
      }

      const sx = p.x + px * p.z;
      const sy = p.y + py * p.z;
      const mdx = sx - mouse.x;
      const mdy = sy - mouse.y;
      const md = Math.hypot(mdx, mdy);
      let tx = 0;
      let ty = 0;
      if (md < R && md > 0.1) {
        const f = (1 - md / R) ** 2 * 34 * p.z;
        tx = (mdx / md) * f;
        ty = (mdy / md) * f;
      }
      for (const r of this.ripples) {
        const rd = Math.hypot(sx - r.x, sy - r.y);
        const radius = r.t * 520;
        const band = Math.abs(rd - radius);
        if (band < 50 && rd > 0.1) {
          const f = (1 - band / 50) * 22 * (1 - r.t) * p.z;
          tx += ((sx - r.x) / rd) * f;
          ty += ((sy - r.y) / rd) * f;
        }
      }
      if (dt > 0) {
        p.ox += (tx - p.ox) * 0.1;
        p.oy += (ty - p.oy) * 0.1;
      }
      const fx = sx + p.ox;
      const fy = sy + p.oy;
      pos[i * 2] = fx;
      pos[i * 2 + 1] = fy;

      const twinkle = 0.58 + 0.42 * Math.sin(time * 1.6 + p.phase);
      const alpha = (0.18 + p.z * 0.58) * twinkle;
      const size = p.hue === 2 ? 0.9 + p.z * 1.5 : 0.6 + p.z * 1.45;
      ctx.fillStyle = `rgba(${COLORS[p.hue]},${alpha.toFixed(3)})`;
      if (warp > 0.05) {
        const dx = fx - cx;
        const dy = fy - cy;
        const d = Math.hypot(dx, dy) || 1;
        const len = warp * 68 * p.z * (d / w + 0.2);
        ctx.strokeStyle = ctx.fillStyle;
        ctx.lineWidth = size;
        ctx.beginPath();
        ctx.moveTo(fx, fy);
        ctx.lineTo(fx - (dx / d) * len, fy - (dy / d) * len);
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.arc(fx, fy, size, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    if (warp < 0.3) {
      ctx.lineWidth = 0.6;
      const max = 104;
      for (let i = 0; i < particles.length; i++) {
        if (particles[i].z < 0.52) continue;
        const ax = pos[i * 2];
        const ay = pos[i * 2 + 1];
        for (let j = i + 1; j < particles.length; j++) {
          if (particles[j].z < 0.52) continue;
          const dx = ax - pos[j * 2];
          if (dx > max || dx < -max) continue;
          const dy = ay - pos[j * 2 + 1];
          if (dy > max || dy < -max) continue;
          const d = Math.sqrt(dx * dx + dy * dy);
          if (d < max) {
            ctx.strokeStyle = `rgba(94,234,212,${((1 - d / max) * 0.14 * (1 - warp * 3)).toFixed(3)})`;
            ctx.beginPath();
            ctx.moveTo(ax, ay);
            ctx.lineTo(pos[j * 2], pos[j * 2 + 1]);
            ctx.stroke();
          }
        }
        const mdx = ax - mouse.x;
        const mdy = ay - mouse.y;
        const md = Math.sqrt(mdx * mdx + mdy * mdy);
        if (md < 195) {
          ctx.strokeStyle = `rgba(56,189,248,${((1 - md / 195) * 0.2).toFixed(3)})`;
          ctx.beginPath();
          ctx.moveTo(ax, ay);
          ctx.lineTo(mouse.x, mouse.y);
          ctx.stroke();
        }
      }
    }
    ctx.restore();
  }

  private drawRipples(dt: number) {
    if (dt <= 0) return;
    const { ctx } = this;
    for (const r of this.ripples) r.t += dt * 0.9;
    this.ripples = this.ripples.filter((r) => r.t < 1);
    ctx.save();
    for (const r of this.ripples) {
      ctx.strokeStyle = `rgba(94,234,212,${(0.32 * (1 - r.t)).toFixed(3)})`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(r.x, r.y, r.t * 520, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }
}

function mulberry(seed: number) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
