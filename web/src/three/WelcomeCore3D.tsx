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

    vec3 baseDark = vec3(0.03, 0.07, 0.14);
    vec3 baseLight = vec3(0.06, 0.24, 0.42);
    vec3 cyan = vec3(0.37, 0.92, 0.83);
    vec3 sky = vec3(0.22, 0.74, 0.97);
    vec3 gold = vec3(0.96, 0.72, 0.31);

    vec3 coreCol = mix(baseLight, baseDark, uDark);
    vec3 rimCol = mix(cyan, gold, 0.32 + 0.28 * sin(uTime * 1.4 + vWave * 16.0));
    vec3 col = coreCol + sky * 0.35 + rimCol * fresnel * (1.4 + uPulse * 0.9);
    gl_FragColor = vec4(col, clamp(0.74 + fresnel * 0.25, 0.0, 0.98));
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
    camera.position.set(0, 0.35, 6.2);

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
    const wire = new THREE.LineSegments(
      new THREE.WireframeGeometry(octGeo),
      new THREE.LineBasicMaterial({
        color: 0x5eead4,
        transparent: true,
        opacity: 0.58,
        blending: THREE.AdditiveBlending,
      }),
    );
    octGeo.dispose();
    root.add(wire);

    // 三重陀螺仪轨道环
    const gyroConfigs = [
      { r: 1.78, tube: 0.022, color: 0xf5b74f, op: 0.85, rx: 1.15, ry: 0.3, sx: 0.35, sy: 0.65 },
      { r: 2.04, tube: 0.015, color: 0x38bdf8, op: 0.68, rx: 0.45, ry: 1.1, sx: -0.45, sy: 0.32 },
      { r: 2.26, tube: 0.012, color: 0x5eead4, op: 0.45, rx: -0.95, ry: 0.55, sx: 0.25, sy: -0.52 },
    ];
    const glowCyan = createGlowTexture('#5eead4');
    const glowGold = createGlowTexture('#f5b74f');

    const gyros = gyroConfigs.map((cfg, idx) => {
      const g = new THREE.Group();
      g.rotation.set(cfg.rx, cfg.ry, 0);
      const torus = new THREE.Mesh(
        new THREE.TorusGeometry(cfg.r, cfg.tube, 12, 96),
        new THREE.MeshBasicMaterial({
          color: cfg.color,
          transparent: true,
          opacity: cfg.op,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      );
      g.add(torus);
      // 轨道高亮节点球
      const orb = new THREE.Sprite(
        new THREE.SpriteMaterial({
          map: idx === 0 ? glowGold : glowCyan,
          color: cfg.color,
          transparent: true,
          opacity: 0.95,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      );
      orb.scale.set(0.32, 0.32, 1);
      orb.position.set(cfg.r, 0, 0);
      g.add(orb);
      root.add(g);
      return { group: g, sx: cfg.sx, sy: cfg.sy };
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

    const onMove = (e: PointerEvent) => {
      const rect = host.getBoundingClientRect();
      hover.tx = ((e.clientX - rect.left) / Math.max(1, rect.width) - 0.5) * 2;
      hover.ty = ((e.clientY - rect.top) / Math.max(1, rect.height) - 0.5) * 2;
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
      uniforms.uDark.value = darkRef.current ? 1 : 0;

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

    host.addEventListener('pointermove', onMove, { passive: true });
    host.addEventListener('pointerleave', onLeave, { passive: true });
    document.addEventListener('visibilitychange', onVisibility);

    if (reduced) {
      renderer.render(scene, camera);
    } else {
      rafId = requestAnimationFrame(animate);
    }

    return () => {
      running = false;
      if (rafId) cancelAnimationFrame(rafId);
      host.removeEventListener('pointermove', onMove);
      host.removeEventListener('pointerleave', onLeave);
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
