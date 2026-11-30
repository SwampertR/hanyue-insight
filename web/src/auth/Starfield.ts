/**
 * Starfield · interactive particle data-field + perspective grid for the auth screen.
 * Pure Canvas2D, DPR-capped, paused when the tab is hidden, respects reduced motion.
 */
interface Particle {
  x: number;
  y: number;
  z: number; // depth 0.25 – 1 (1 = closest)
  ox: number;
  oy: number;
  phase: number;
  hue: number; // 0 = cyan, 1 = indigo, 2 = ice
}

interface Pulse {
  lane: number;
  p: number;
  speed: number;
}

interface Ripple {
  x: number;
  y: number;
  t: number;
}

const COLORS = ['56,189,248', '129,140,248', '186,230,253'];

export class Starfield {
  private ctx: CanvasRenderingContext2D;
  private w = 0;
  private h = 0;
  private dpr = 1;
  private particles: Particle[] = [];
  private pulses: Pulse[] = [];
  private ripples: Ripple[] = [];
  private mouse = { x: -9999, y: -9999, sx: 0.5, sy: 0.5, tx: 0.5, ty: 0.5 };
  private raf = 0;
  private last = 0;
  private time = 0;
  private warp = 0;
  private warpTarget = 0;
  private reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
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
    this.running = true;
    this.last = performance.now();
    if (this.reduced) this.frame(this.last, true);
    else this.raf = requestAnimationFrame(this.loop);
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
    window.removeEventListener('resize', this.resize);
    window.removeEventListener('pointermove', this.onMove);
    window.removeEventListener('pointerdown', this.onDown);
    document.removeEventListener('visibilitychange', this.onVisibility);
  }

  setWarp(on: boolean) {
    this.warpTarget = on ? 1 : 0;
    if (this.reduced && on) {
      // still play a short warp even with reduced motion disabled loop
      this.reduced = false;
      this.raf = requestAnimationFrame(this.loop);
    }
  }

  private onVisibility = () => {
    if (document.hidden) cancelAnimationFrame(this.raf);
    else if (this.running && !this.reduced) {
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
    if (this.ripples.length > 4) this.ripples.shift();
    this.ripples.push({ x: e.clientX, y: e.clientY, t: 0 });
  };

  private resize = () => {
    const { canvas } = this;
    this.w = canvas.clientWidth || window.innerWidth;
    this.h = canvas.clientHeight || window.innerHeight;
    this.dpr = Math.min(window.devicePixelRatio || 1, this.w > 1600 ? 1.5 : 2);
    canvas.width = Math.round(this.w * this.dpr);
    canvas.height = Math.round(this.h * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    const target = Math.min(170, Math.round((this.w * this.h) / 9500));
    const rand = mulberry(7);
    this.particles = Array.from({ length: target }, () => ({
      x: rand() * this.w,
      y: rand() * this.h * 0.92,
      z: 0.25 + rand() * 0.75,
      ox: 0,
      oy: 0,
      phase: rand() * Math.PI * 2,
      hue: rand() < 0.62 ? 0 : rand() < 0.6 ? 1 : 2,
    }));
    this.pulses = Array.from({ length: 7 }, (_, i) => ({ lane: (i * 5) % 17 - 8, p: rand(), speed: 0.05 + rand() * 0.06 }));

    const horizon = this.h * 0.6;
    const g = this.ctx.createLinearGradient(0, horizon, 0, this.h);
    g.addColorStop(0, 'rgba(56,189,248,0)');
    g.addColorStop(0.35, 'rgba(56,189,248,0.07)');
    g.addColorStop(1, 'rgba(99,102,241,0.2)');
    this.gridGradient = g;
    if (this.reduced) this.frame(performance.now(), true);
  };

  private loop = (now: number) => {
    this.frame(now, false);
    if (this.running && !this.reduced) this.raf = requestAnimationFrame(this.loop);
  };

  private frame(now: number, still: boolean) {
    const dt = still ? 0 : Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    this.time += dt;
    const { ctx, w, h, mouse } = this;
    mouse.sx += (mouse.tx - mouse.sx) * 0.05;
    mouse.sy += (mouse.ty - mouse.sy) * 0.05;
    this.warp += (this.warpTarget - this.warp) * (this.warpTarget ? 0.06 : 0.1);
    const warp = this.warp;

    ctx.clearRect(0, 0, w, h);
    this.drawGrid(1 - warp);
    this.drawParticles(dt, warp);
    this.drawRipples(dt);
  }

  private drawGrid(alpha: number) {
    if (alpha < 0.02) return;
    const { ctx, w, h, mouse, time } = this;
    const horizon = h * 0.6;
    const vx = w * 0.5 + (mouse.sx - 0.5) * -90;
    const spacing = w / 9;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = this.gridGradient ?? 'rgba(56,189,248,.1)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = -14; i <= 14; i++) {
      ctx.moveTo(vx + i * spacing * 0.08, horizon);
      ctx.lineTo(vx + i * spacing * 1.35, h + 4);
    }
    const rows = 16;
    const phase = (time * 0.12) % 1;
    for (let k = 0; k < rows; k++) {
      const p = (k + phase) / rows;
      const y = horizon + (h - horizon) * p * p;
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
    }
    ctx.stroke();

    // light pulses travelling along grid lanes (data trajectories)
    ctx.lineCap = 'round';
    for (const pulse of this.pulses) {
      pulse.p += pulse.speed * 0.016;
      if (pulse.p > 1) {
        pulse.p = 0;
        pulse.lane = Math.round(Math.random() * 16) - 8;
      }
      const p = pulse.p * pulse.p;
      const x0 = vx + pulse.lane * spacing * 0.08;
      const x1 = vx + pulse.lane * spacing * 1.35;
      const len = 0.08;
      const a = Math.max(0, p - len);
      const ax = x0 + (x1 - x0) * a;
      const ay = horizon + (h - horizon) * a;
      const bx = x0 + (x1 - x0) * p;
      const by = horizon + (h - horizon) * p;
      const grad = ctx.createLinearGradient(ax, ay, bx, by);
      grad.addColorStop(0, 'rgba(165,243,252,0)');
      grad.addColorStop(1, `rgba(165,243,252,${0.15 + 0.6 * pulse.p})`);
      ctx.strokeStyle = grad;
      ctx.lineWidth = 1 + pulse.p * 1.6;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      ctx.stroke();
    }

    // horizon glow line
    const hg = ctx.createLinearGradient(0, 0, w, 0);
    hg.addColorStop(0, 'rgba(56,189,248,0)');
    hg.addColorStop(0.5, 'rgba(125,211,252,0.35)');
    hg.addColorStop(1, 'rgba(56,189,248,0)');
    ctx.strokeStyle = hg;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, horizon);
    ctx.lineTo(w, horizon);
    ctx.stroke();
    ctx.restore();
  }

  private drawParticles(dt: number, warp: number) {
    const { ctx, w, h, mouse, time, particles } = this;
    const cx = w / 2;
    const cy = h * 0.46;
    const R = 170;
    const px = (mouse.sx - 0.5) * 36;
    const py = (mouse.sy - 0.5) * 24;
    const pos = new Float32Array(particles.length * 2);

    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      // slow drift upward, wrapping
      p.y -= dt * 6 * p.z;
      if (p.y < -10) p.y = h * 0.95;

      if (warp > 0.01) {
        const dx = p.x - cx;
        const dy = p.y - cy;
        const d = Math.hypot(dx, dy) || 1;
        const speed = warp * warp * 1400 * p.z * dt;
        p.x += (dx / d) * speed;
        p.y += (dy / d) * speed;
        if (p.x < -40 || p.x > w + 40 || p.y < -40 || p.y > h + 40) {
          const a = Math.random() * Math.PI * 2;
          const r = 10 + Math.random() * 60;
          p.x = cx + Math.cos(a) * r;
          p.y = cy + Math.sin(a) * r;
        }
      }

      // gravitational lens around the pointer: particles glide away and spring back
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
      p.ox += (tx - p.ox) * 0.1;
      p.oy += (ty - p.oy) * 0.1;
      const fx = sx + p.ox;
      const fy = sy + p.oy;
      pos[i * 2] = fx;
      pos[i * 2 + 1] = fy;

      const twinkle = 0.55 + 0.45 * Math.sin(time * 1.6 + p.phase);
      const alpha = (0.18 + p.z * 0.6) * twinkle;
      const size = 0.6 + p.z * 1.5;
      ctx.fillStyle = `rgba(${COLORS[p.hue]},${alpha.toFixed(3)})`;
      if (warp > 0.05) {
        const dx = fx - cx;
        const dy = fy - cy;
        const d = Math.hypot(dx, dy) || 1;
        const len = warp * 60 * p.z * (d / w + 0.2);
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

    // constellation links (only near-field particles) + pointer tethers
    if (warp < 0.3) {
      ctx.lineWidth = 0.6;
      const max = 108;
      for (let i = 0; i < particles.length; i++) {
        if (particles[i].z < 0.5) continue;
        const ax = pos[i * 2];
        const ay = pos[i * 2 + 1];
        for (let j = i + 1; j < particles.length; j++) {
          if (particles[j].z < 0.5) continue;
          const dx = ax - pos[j * 2];
          if (dx > max || dx < -max) continue;
          const dy = ay - pos[j * 2 + 1];
          if (dy > max || dy < -max) continue;
          const d = Math.sqrt(dx * dx + dy * dy);
          if (d < max) {
            ctx.strokeStyle = `rgba(125,211,252,${((1 - d / max) * 0.16 * (1 - warp * 3)).toFixed(3)})`;
            ctx.beginPath();
            ctx.moveTo(ax, ay);
            ctx.lineTo(pos[j * 2], pos[j * 2 + 1]);
            ctx.stroke();
          }
        }
        const mdx = ax - mouse.x;
        const mdy = ay - mouse.y;
        const md = Math.sqrt(mdx * mdx + mdy * mdy);
        if (md < 200) {
          ctx.strokeStyle = `rgba(165,180,252,${((1 - md / 200) * 0.22).toFixed(3)})`;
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
    const { ctx } = this;
    for (const r of this.ripples) r.t += dt * 0.9;
    this.ripples = this.ripples.filter((r) => r.t < 1);
    ctx.save();
    for (const r of this.ripples) {
      ctx.strokeStyle = `rgba(125,211,252,${(0.35 * (1 - r.t)).toFixed(3)})`;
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
