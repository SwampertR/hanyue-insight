import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import type { ThemeName } from '../types';
import { createGlowTexture, createRenderer, disposeScene, hasWebGLSupport } from './webgl';

interface Props {
  theme: ThemeName;
  pulseKey: number;
  busy?: boolean;
  size?: number;
}

const CRYSTAL_VERT = /* glsl */ `
  uniform float uTime;
  uniform float uPulse;
  varying vec3 vNormal;
  varying vec3 vViewPos;
  varying float vWave;

  void main() {
    float wave = sin(position.x * 3.5 + uTime * 2.2) * cos(position.y * 3.5 - uTime * 1.8) * 0.08;
    vWave = wave;
    vec3 pos = position * (1.0 + wave + uPulse * 0.14);
    vec4 mvPos = modelViewMatrix * vec4(pos, 1.0);
    vViewPos = -mvPos.xyz;
    vNormal = normalize(normalMatrix * normal);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const CRYSTAL_FRAG = /* glsl */ `
  uniform float uTime;
  uniform float uDark;
  uniform float uPulse;
  varying vec3 vNormal;
  varying vec3 vViewPos;
  varying float vWave;

  void main() {
    vec3 N = normalize(vNormal);
    vec3 V = normalize(vViewPos);
    float fresnel = pow(1.0 - max(dot(N, V), 0.0), 2.1);

    vec3 baseDark = vec3(0.025, 0.065, 0.14);
    vec3 baseLight = vec3(0.76, 0.89, 0.99);
    vec3 cyan = vec3(0.4, 0.91, 0.98);
    vec3 sky = vec3(0.22, 0.74, 0.97);
    vec3 lightRim = vec3(0.06, 0.54, 0.88);
    vec3 silver = vec3(0.86, 0.95, 1.0);

    vec3 coreCol = mix(baseLight, baseDark, uDark);
    vec3 darkRim = mix(cyan, silver, 0.32 + 0.24 * sin(uTime * 1.2 + vWave * 14.0));
    vec3 rimCol = mix(lightRim, darkRim, uDark);
    vec3 ambientTint = mix(vec3(0.14, 0.18, 0.24) * 0.18, sky * 0.34, uDark);
    vec3 col = coreCol + ambientTint + rimCol * fresnel * (mix(0.95, 1.45, uDark) + uPulse * 0.85);
    float alpha = mix(clamp(0.44 + fresnel * 0.48, 0.0, 0.92), clamp(0.66 + fresnel * 0.32, 0.0, 0.96), uDark);
    gl_FragColor = vec4(col, alpha);
  }
`;

/**
 * 问数工作台欢迎大厅 3D 全息 AI 金融核心：
 * 光学折射棱镜核 + 三重陀螺仪金属光环 + 环绕粒子云；随用户输入键盘脉冲律动。
 */
export function WelcomeCore3D({ theme, pulseKey, busy = false, size = 188 }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const pulseRef = useRef(0);
  const busyRef = useRef(busy);
  const darkRef = useRef(theme === 'dark');

  busyRef.current = busy;
  darkRef.current = theme === 'dark';

  useEffect(() => {
    if (pulseKey > 0) {
      pulseRef.current = Math.min(1.4, pulseRef.current + 0.65);
    }
  }, [pulseKey]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !hasWebGLSupport()) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = createRenderer(host, { alpha: true, maxDpr: 1.5 });
    } catch {
      return;
    }
    host.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 40);
    camera.position.set(0, 0.35, 6.9);

    const root = new THREE.Group();
    scene.add(root);

    // 棱镜内核
    const uniforms = {
      uTime: { value: 0 },
      uPulse: { value: 0 },
      uDark: { value: darkRef.current ? 1 : 0 },
    };
    const core = new THREE.Mesh(
      new THREE.OctahedronGeometry(1.08, 2),
      new THREE.ShaderMaterial({
        uniforms,
        vertexShader: CRYSTAL_VERT,
        fragmentShader: CRYSTAL_FRAG,
        transparent: true,
        depthWrite: false,
      }),
    );
    root.add(core);

    // 外棱镜线框
    const octGeo = new THREE.OctahedronGeometry(1.42, 0);
    const wireMat = new THREE.LineBasicMaterial({
      color: darkRef.current ? 0x67e8f9 : 0x0284c7,
      transparent: true,
      opacity: darkRef.current ? 0.52 : 0.36,
      blending: darkRef.current ? THREE.AdditiveBlending : THREE.NormalBlending,
    });
    const wire = new THREE.LineSegments(new THREE.WireframeGeometry(octGeo), wireMat);
    octGeo.dispose();
    root.add(wire);

    // 三重陀螺仪轨道环（克制冰川蓝 + 银白光环，支持暗亮自适配）
    const gyroConfigs = [
      { r: 1.78, tube: 0.02, colorDark: 0x7dd3fc, colorLight: 0x0284c7, opDark: 0.78, opLight: 0.42, rx: 1.15, ry: 0.3, sx: 0.35, sy: 0.65 },
      { r: 2.04, tube: 0.014, colorDark: 0x38bdf8, colorLight: 0x0ea5e9, opDark: 0.64, opLight: 0.36, rx: 0.45, ry: 1.1, sx: -0.45, sy: 0.32 },
      { r: 2.26, tube: 0.011, colorDark: 0x67e8f9, colorLight: 0x0d9488, opDark: 0.42, opLight: 0.28, rx: -0.95, ry: 0.55, sx: 0.25, sy: -0.52 },
    ];
    const glowCyan = createGlowTexture('#67e8f9');
    const glowGold = createGlowTexture('#38bdf8');

    const gyros = gyroConfigs.map((cfg, idx) => {
      const g = new THREE.Group();
      g.rotation.set(cfg.rx, cfg.ry, 0);
      const torusMat = new THREE.MeshBasicMaterial({
        color: darkRef.current ? cfg.colorDark : cfg.colorLight,
        transparent: true,
        opacity: darkRef.current ? cfg.opDark : cfg.opLight,
        blending: darkRef.current ? THREE.AdditiveBlending : THREE.NormalBlending,
        depthWrite: false,
      });
      const torus = new THREE.Mesh(new THREE.TorusGeometry(cfg.r, cfg.tube, 12, 96), torusMat);
      g.add(torus);
      // 轨道高亮节点球
      const orbMat = new THREE.SpriteMaterial({
        map: idx === 0 ? glowGold : glowCyan,
        color: darkRef.current ? cfg.colorDark : cfg.colorLight,
        transparent: true,
        opacity: darkRef.current ? 0.92 : 0.62,
        blending: darkRef.current ? THREE.AdditiveBlending : THREE.NormalBlending,
        depthWrite: false,
      });
      const orb = new THREE.Sprite(orbMat);
      orb.scale.set(0.32, 0.32, 1);
      orb.position.set(cfg.r, 0, 0);
      g.add(orb);
      root.add(g);
      return { group: g, sx: cfg.sx, sy: cfg.sy, torusMat, orbMat, cfg };
    });

    // 环绕量子粒子云（150 颗）
    const pCount = 150;
    const pPos = new Float32Array(pCount * 3);
    const pCol = new Float32Array(pCount * 3);
    const c1 = new THREE.Color(0x5eead4);
    const c2 = new THREE.Color(0x38bdf8);
    const c3 = new THREE.Color(0xf5b74f);
    for (let i = 0; i < pCount; i += 1) {
      const rad = 1.65 + Math.random() * 1.15;
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      pPos[i * 3] = rad * Math.sin(phi) * Math.cos(theta);
      pPos[i * 3 + 1] = rad * Math.sin(phi) * Math.sin(theta);
      pPos[i * 3 + 2] = rad * Math.cos(phi);
      const col = i % 6 === 0 ? c3 : i % 2 === 0 ? c1 : c2;
      pCol[i * 3] = col.r;
      pCol[i * 3 + 1] = col.g;
      pCol[i * 3 + 2] = col.b;
    }
    const cloudGeo = new THREE.BufferGeometry();
    cloudGeo.setAttribute('position', new THREE.BufferAttribute(pPos, 3));
    cloudGeo.setAttribute('color', new THREE.BufferAttribute(pCol, 3));
    const cloud = new THREE.Points(
      cloudGeo,
      new THREE.PointsMaterial({
        size: 0.14,
        map: glowCyan,
        vertexColors: true,
        transparent: true,
        opacity: 0.82,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    root.add(cloud);

    const reducedMq = window.matchMedia('(prefers-reduced-motion: reduce)');
    let reduced = reducedMq.matches;
    const hover = { x: 0, y: 0, tx: 0, ty: 0 };
    let rafId = 0;
    let running = true;
    const clock = new THREE.Clock();

    // 全屏视差：鼠标在整个视口移动时，核心随视线轻微偏转（空间计算的“注视感”）
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      const rect = host.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      hover.tx = Math.max(-1, Math.min(1, (e.clientX - cx) / Math.max(1, window.innerWidth * 0.5)));
      hover.ty = Math.max(-1, Math.min(1, (e.clientY - cy) / Math.max(1, window.innerHeight * 0.5)));
    };
    const onLeave = () => {
      hover.tx = 0;
      hover.ty = 0;
    };
    const onVisibility = () => {
      if (document.hidden) {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else if (running && !reduced && !rafId) {
        clock.getDelta();
        rafId = requestAnimationFrame(animate);
      }
    };

    const animate = () => {
      rafId = 0;
      if (!running || document.hidden) return;
      const dt = Math.min(0.05, clock.getDelta());
      const t = clock.elapsedTime;

      pulseRef.current = Math.max(0, pulseRef.current - dt * 2.4);
      hover.x += (hover.tx - hover.x) * Math.min(1, dt * 6);
      hover.y += (hover.ty - hover.y) * Math.min(1, dt * 6);

      uniforms.uTime.value = t;
      uniforms.uPulse.value = pulseRef.current;
      const isDark = darkRef.current;
      uniforms.uDark.value = isDark ? 1 : 0;

      // Sync theme-adaptive wire & gyro blending when user switches Dark <-> Light
      const wantBlend = isDark ? THREE.AdditiveBlending : THREE.NormalBlending;
      if (wireMat.blending !== wantBlend) {
        wireMat.color.setHex(isDark ? 0x67e8f9 : 0x0284c7);
        wireMat.opacity = isDark ? 0.52 : 0.36;
        wireMat.blending = wantBlend;
        wireMat.needsUpdate = true;
        for (const g of gyros) {
          g.torusMat.color.setHex(isDark ? g.cfg.colorDark : g.cfg.colorLight);
          g.torusMat.opacity = isDark ? g.cfg.opDark : g.cfg.opLight;
          g.torusMat.blending = wantBlend;
          g.torusMat.needsUpdate = true;
          g.orbMat.color.setHex(isDark ? g.cfg.colorDark : g.cfg.colorLight);
          g.orbMat.opacity = isDark ? 0.92 : 0.62;
          g.orbMat.blending = wantBlend;
          g.orbMat.needsUpdate = true;
        }
      }

      const mult = 1 + (busyRef.current ? 2.4 : 0) + pulseRef.current * 2.1;
      root.rotation.y += dt * 0.36 * mult;
      root.rotation.x += (hover.y * 0.42 - root.rotation.x) * Math.min(1, dt * 5);
      root.rotation.z += (-hover.x * 0.32 - root.rotation.z) * Math.min(1, dt * 5);

      core.rotation.y -= dt * 0.25 * mult;
      wire.rotation.x += dt * 0.42 * mult;
      wire.rotation.y += dt * 0.32 * mult;
      cloud.rotation.y -= dt * 0.18 * mult;

      for (const g of gyros) {
        g.group.rotation.x += dt * g.sx * mult;
        g.group.rotation.z += dt * g.sy * mult;
      }

      renderer.render(scene, camera);
      if (!reduced) {
        rafId = requestAnimationFrame(animate);
      }
    };

    window.addEventListener('pointermove', onMove, { passive: true });
    document.documentElement.addEventListener('pointerleave', onLeave, { passive: true });
    document.addEventListener('visibilitychange', onVisibility);

    if (reduced) {
      renderer.render(scene, camera);
    } else {
      rafId = requestAnimationFrame(animate);
    }

    return () => {
      running = false;
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener('pointermove', onMove);
      document.documentElement.removeEventListener('pointerleave', onLeave);
      document.removeEventListener('visibilitychange', onVisibility);
      glowCyan.dispose();
      glowGold.dispose();
      disposeScene(scene, renderer);
    };
  }, []);

  return (
    <div
      ref={hostRef}
      className="welcome-core-3d"
      style={{ width: size, height: size }}
      title="越界 AI 金融量子引擎 · 交互式 3D 全息核心"
    />
  );
}
