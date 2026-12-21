import { RotateCcw } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { ThemeName } from '../types';
import { createGlowTexture, createRenderer, disposeScene, hasWebGLSupport } from './webgl';

export interface Graph3DNode {
  id: string;
  name: string;
  category: number;
  size: number;
  color: string;
  subtitle?: string;
}

export interface Graph3DLink {
  source: string;
  target: string;
  color: string;
  label: string;
}

interface Props {
  nodes: Graph3DNode[];
  links: Graph3DLink[];
  selectedId: string | null;
  searchQuery: string;
  theme: ThemeName;
  onSelectNode: (id: string) => void;
  className?: string;
}

interface HoverNode {
  x: number;
  y: number;
  name: string;
  subtitle?: string;
  color: string;
}

/** 确定性 3D 力导向布局：球面 Fibonacci 初始化 + 70 步斥力/引力松弛，快速收敛出宇宙星系层次。 */
function compute3DLayout(nodes: Graph3DNode[], links: Graph3DLink[]): Map<string, THREE.Vector3> {
  const pos = new Map<string, THREE.Vector3>();
  const n = nodes.length;
  if (n === 0) return pos;

  const deg = new Map<string, number>();
  for (const l of links) {
    deg.set(l.source, (deg.get(l.source) ?? 0) + 1);
    deg.set(l.target, (deg.get(l.target) ?? 0) + 1);
  }

  const golden = Math.PI * (3 - Math.sqrt(5));
  nodes.forEach((node, i) => {
    const d = deg.get(node.id) ?? 0;
    const radius = Math.max(2.4, 9.2 - Math.min(d, 10) * 0.48 + (node.category % 3) * 1.1);
    const y = 1 - ((i + 0.5) / n) * 2;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = golden * i;
    pos.set(node.id, new THREE.Vector3(Math.cos(theta) * r * radius, y * radius * 0.78, Math.sin(theta) * r * radius));
  });

  const ids = nodes.map((x) => x.id);
  const vel = new Map<string, THREE.Vector3>();
  ids.forEach((id) => vel.set(id, new THREE.Vector3()));

  const tmp = new THREE.Vector3();
  const iterations = Math.min(68, Math.max(28, Math.round(2800 / Math.max(12, n))));

  for (let iter = 0; iter < iterations; iter += 1) {
    const damping = 0.82 - (iter / iterations) * 0.2;
    // 斥力
    for (let i = 0; i < n; i += 1) {
      const a = pos.get(ids[i])!;
      const va = vel.get(ids[i])!;
      for (let j = i + 1; j < n; j += 1) {
        const b = pos.get(ids[j])!;
        tmp.subVectors(a, b);
        const distSq = tmp.lengthSq() + 0.35;
        if (distSq > 220) continue;
        const force = 2.6 / distSq;
        tmp.normalize().multiplyScalar(force);
        va.add(tmp);
        vel.get(ids[j])!.sub(tmp);
      }
      // 轻中心引力防止飘散
      va.addScaledVector(a, -0.018);
    }
    // 边弹簧引力
    for (const l of links) {
      const a = pos.get(l.source);
      const b = pos.get(l.target);
      if (!a || !b) continue;
      tmp.subVectors(b, a);
      const dist = tmp.length() || 0.01;
      const pull = (dist - 4.2) * 0.032;
      tmp.normalize().multiplyScalar(pull);
      vel.get(l.source)!.add(tmp);
      vel.get(l.target)!.sub(tmp);
    }
    for (const id of ids) {
      const v = vel.get(id)!;
      v.clampLength(0, 1.4);
      pos.get(id)!.add(v);
      v.multiplyScalar(damping);
    }
  }

  return pos;
}

function makeLabelSprite(text: string, dark: boolean, highlight: boolean): THREE.Sprite {
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 68;
  const ctx = canvas.getContext('2d');
  const short = text.length > 14 ? `${text.slice(0, 13)}…` : text;
  if (ctx) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = highlight
      ? dark
        ? 'rgba(6, 10, 18, 0.92)'
        : 'rgba(255, 251, 235, 0.96)'
      : dark
        ? 'rgba(6, 10, 18, 0.82)'
        : 'rgba(255, 255, 255, 0.9)';
    ctx.strokeStyle = highlight
      ? 'rgba(245, 183, 79, 0.95)'
      : dark
        ? 'rgba(148, 197, 255, 0.3)'
        : 'rgba(15, 23, 42, 0.18)';
    ctx.lineWidth = highlight ? 3 : 2;
    ctx.beginPath();
    ctx.roundRect(10, 10, 300, 48, 16);
    ctx.fill();
    ctx.stroke();

    ctx.font = `${highlight ? '700' : '600'} 22px Inter, "PingFang SC", "Microsoft YaHei", sans-serif`;
    ctx.fillStyle = highlight ? (dark ? '#FEF3C7' : '#92400E') : dark ? '#F1F5F9' : '#0F172A';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(short, 160, 35);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  const sp = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, depthTest: false, toneMapped: false }),
  );
  sp.renderOrder = highlight ? 30 : 20;
  sp.scale.set(3.4, 0.72, 1);
  return sp;
}

/**
 * 知识图谱与 MySQL 血缘共用真 3D 宇宙拓扑星图：
 * 3D 力导向立体分布 + 多面体自发光节点 + 3D 贝塞尔曲线流动光球 + 点击节点 Camera Fly-To 聚焦与上下游点亮。
 */
export function Graph3DCanvas({
  nodes,
  links,
  selectedId,
  searchQuery,
  theme,
  onSelectNode,
  className = '',
}: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const resetFnRef = useRef<(() => void) | null>(null);
  const flyTargetRef = useRef<{ cam: THREE.Vector3; look: THREE.Vector3 } | null>(null);
  const onSelectRef = useRef(onSelectNode);
  onSelectRef.current = onSelectNode;

  const [hover, setHover] = useState<HoverNode | null>(null);
  const [supported, setSupported] = useState(true);

  const layoutMap = useMemo(() => compute3DLayout(nodes, links), [nodes, links]);

  // 选中节点变化时平滑触发 3D 摄像机 Fly-To 聚焦
  useEffect(() => {
    if (!selectedId) return;
    const p = layoutMap.get(selectedId);
    if (!p) return;
    const dir = p.clone().normalize();
    if (dir.lengthSq() < 0.01) dir.set(0.4, 0.3, 1).normalize();
    const camDest = p.clone().addScaledVector(dir, 14.5).add(new THREE.Vector3(0, 2.8, 0));
    flyTargetRef.current = { cam: camDest, look: p.clone() };
  }, [selectedId, layoutMap]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || nodes.length === 0) return;
    if (!hasWebGLSupport()) {
      setSupported(false);
      return;
    }

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = createRenderer(host, { alpha: true, maxDpr: 1.5 });
    } catch {
      setSupported(false);
      return;
    }
    renderer.setClearColor(0x000000, 0);
    host.appendChild(renderer.domElement);

    const dark = theme === 'dark';
    const scene = new THREE.Scene();

    const width = Math.max(240, host.clientWidth);
    const height = Math.max(240, host.clientHeight);
    renderer.setSize(width, height, false);
    const camera = new THREE.PerspectiveCamera(48, width / height, 0.1, 180);
    const defaultCam = new THREE.Vector3(0, 6.2, 26.5);
    camera.position.copy(defaultCam);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.minDistance = 4;
    controls.maxDistance = 58;
    controls.autoRotate = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    controls.autoRotateSpeed = 0.36;

    const onControlStart = () => {
      controls.autoRotate = false;
      flyTargetRef.current = null;
    };
    controls.addEventListener('start', onControlStart);

    resetFnRef.current = () => {
      flyTargetRef.current = { cam: defaultCam.clone(), look: new THREE.Vector3(0, 0, 0) };
    };

    // 灯光
    scene.add(new THREE.AmbientLight(dark ? 0x99c6ff : 0xffffff, dark ? 0.72 : 1.05));
    const dirLight = new THREE.DirectionalLight(0xffffff, dark ? 1.15 : 1.4);
    dirLight.position.set(10, 18, 14);
    scene.add(dirLight);
    const p1 = new THREE.PointLight(0x5eead4, 24, 60, 1.4);
    p1.position.set(14, 14, 16);
    scene.add(p1);
    const p2 = new THREE.PointLight(0xf5b74f, 18, 55, 1.4);
    p2.position.set(-16, -8, 12);
    scene.add(p2);

    // 深空微星尘背景层
    const dustCount = 320;
    const dustPos = new Float32Array(dustCount * 3);
    for (let i = 0; i < dustCount; i += 1) {
      dustPos[i * 3] = (Math.random() - 0.5) * 65;
      dustPos[i * 3 + 1] = (Math.random() - 0.5) * 45;
      dustPos[i * 3 + 2] = (Math.random() - 0.5) * 65;
    }
    const dustGeo = new THREE.BufferGeometry();
    dustGeo.setAttribute('position', new THREE.BufferAttribute(dustPos, 3));
    const glowTex = createGlowTexture(dark ? '#5eead4' : '#0284c7', undefined, dark);
    const goldTex = createGlowTexture(dark ? '#f5b74f' : '#d97706', undefined, dark);
    const dust = new THREE.Points(
      dustGeo,
      new THREE.PointsMaterial({
        size: dark ? 0.22 : 0.26,
        map: glowTex,
        color: dark ? 0x5eead4 : 0x0284c7,
        transparent: true,
        opacity: dark ? 0.35 : 0.28,
        depthWrite: false,
        blending: dark ? THREE.AdditiveBlending : THREE.NormalBlending,
      }),
    );
    scene.add(dust);

    // 计算当前选中节点的上下游邻接集
    const q = searchQuery.trim().toLowerCase();
    const neighborSet = new Set<string>();
    if (selectedId) {
      neighborSet.add(selectedId);
      for (const l of links) {
        if (l.source === selectedId) neighborSet.add(l.target);
        if (l.target === selectedId) neighborSet.add(l.source);
      }
    }
    const hasFocus = Boolean(selectedId && !q && neighborSet.size > 1);

    // 构建 3D 节点几何体（按 category 呈现不同精密立体形态）
    const pickables: THREE.Mesh[] = [];
    const rotatingNodes: THREE.Mesh[] = [];

    nodes.forEach((node) => {
      const p = layoutMap.get(node.id);
      if (!p) return;

      const matched = q ? `${node.name} ${node.subtitle ?? ''}`.toLowerCase().includes(q) : false;
      const isSelected = selectedId === node.id;
      const inFocus = !hasFocus || neighborSet.has(node.id) || matched;
      const radius = Math.max(0.28, Math.min(0.88, node.size * 0.022)) * (isSelected || matched ? 1.32 : 1);

      const geom =
        node.category === 0
          ? new THREE.OctahedronGeometry(radius * 1.15, 0)
          : node.category === 2
            ? new THREE.DodecahedronGeometry(radius * 1.05, 0)
            : new THREE.SphereGeometry(radius, 20, 20);

      const col = new THREE.Color(node.color);
      const mat = new THREE.MeshStandardMaterial({
        color: col,
        emissive: col,
        emissiveIntensity: isSelected || matched ? (dark ? 1.25 : 0.62) : inFocus ? (dark ? 0.62 : 0.22) : 0.1,
        roughness: dark ? 0.22 : 0.18,
        metalness: dark ? 0.35 : 0.14,
        transparent: true,
        opacity: inFocus ? 0.98 : dark ? 0.18 : 0.24,
      });

      const mesh = new THREE.Mesh(geom, mat);
      mesh.position.copy(p);
      mesh.userData = { node };
      scene.add(mesh);
      pickables.push(mesh);
      if (node.category === 0 || node.category === 2) {
        rotatingNodes.push(mesh);
      }

      // 节点发光外晕
      if (inFocus || isSelected || matched) {
        const halo = new THREE.Sprite(
          new THREE.SpriteMaterial({
            map: isSelected || matched ? goldTex : glowTex,
            color: isSelected || matched ? (dark ? 0xf5b74f : 0xd97706) : col,
            transparent: true,
            opacity: isSelected || matched ? (dark ? 0.62 : 0.45) : dark ? 0.38 : 0.24,
            blending: dark ? THREE.AdditiveBlending : THREE.NormalBlending,
            depthWrite: false,
          }),
        );
        const hs = radius * (isSelected || matched ? 4.2 : 3.0);
        halo.scale.set(hs, hs, 1);
        halo.position.copy(p);
        scene.add(halo);
      }

      // 选中、搜索命中或高权重节点展示 3D 悬浮标签
      if (isSelected || matched || (inFocus && (node.category === 0 || node.size >= 26 || (hasFocus && neighborSet.has(node.id))))) {
        const label = makeLabelSprite(node.name, dark, isSelected || matched);
        label.position.set(p.x, p.y + radius + 0.88, p.z);
        scene.add(label);
      }
    });

    // 构建 3D 弯曲血缘连线 + 穿梭能量粒子
    const flowingParticles: {
      curve: THREE.QuadraticBezierCurve3;
      sprite: THREE.Sprite;
      t: number;
      speed: number;
    }[] = [];

    links.forEach((l, idx) => {
      const a = layoutMap.get(l.source);
      const b = layoutMap.get(l.target);
      if (!a || !b) return;

      const isHot = Boolean(selectedId && (l.source === selectedId || l.target === selectedId));
      const mid = a.clone().add(b).multiplyScalar(0.5);
      const perp = new THREE.Vector3().crossVectors(a, b);
      if (perp.lengthSq() < 0.01) perp.set(0, 1, 0);
      perp.normalize().multiplyScalar(0.85 + (idx % 3) * 0.35);
      mid.add(perp);

      const curve = new THREE.QuadraticBezierCurve3(a, mid, b);
      const linePts = curve.getPoints(20);
      const lineGeo = new THREE.BufferGeometry().setFromPoints(linePts);
      const lineCol = new THREE.Color(isHot ? (dark ? '#f5b74f' : '#d97706') : l.color);
      const lineMat = new THREE.LineBasicMaterial({
        color: lineCol,
        transparent: true,
        opacity: hasFocus ? (isHot ? 0.92 : dark ? 0.06 : 0.14) : dark ? 0.42 : 0.48,
        blending: dark ? THREE.AdditiveBlending : THREE.NormalBlending,
      });
      scene.add(new THREE.Line(lineGeo, lineMat));

      // 为所有激活边或前 90 条边附加沿曲线高速飞驰的能量光球
      if (isHot || (!hasFocus && idx < 90)) {
        const sp = new THREE.Sprite(
          new THREE.SpriteMaterial({
            map: isHot ? goldTex : glowTex,
            color: lineCol,
            transparent: true,
            opacity: isHot ? 0.96 : dark ? 0.72 : 0.86,
            blending: dark ? THREE.AdditiveBlending : THREE.NormalBlending,
            depthWrite: false,
          }),
        );
        const s = isHot ? 0.44 : 0.28;
        sp.scale.set(s, s, 1);
        scene.add(sp);
        flowingParticles.push({
          curve,
          sprite: sp,
          t: (idx * 0.17) % 1,
          speed: isHot ? 0.46 : 0.22 + (idx % 4) * 0.05,
        });
      }
    });

    // ---- Raycaster 悬停 + 点击选中（区分拖拽与点击） ----
    const raycaster = new THREE.Raycaster();
    const pointerNdc = new THREE.Vector2(99, 99);
    let downPos = { x: 0, y: 0 };
    let clientOffset = { x: 0, y: 0 };
    let pointerIn = false;

    const onMove = (e: PointerEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      clientOffset = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      pointerNdc.x = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
      pointerNdc.y = -((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1;
      pointerIn = true;
    };
    const onDown = (e: PointerEvent) => {
      downPos = { x: e.clientX, y: e.clientY };
    };
    const onUp = (e: PointerEvent) => {
      if (Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y) > 6) return;
      const rect = renderer.domElement.getBoundingClientRect();
      pointerNdc.x = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
      pointerNdc.y = -((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1;
      raycaster.setFromCamera(pointerNdc, camera);
      const hit = raycaster.intersectObjects(pickables, false)[0];
      if (hit) {
        const node = hit.object.userData.node as Graph3DNode | undefined;
        if (node) onSelectRef.current(node.id);
      }
    };
    const onLeave = () => {
      pointerIn = false;
      setHover(null);
      renderer.domElement.style.cursor = 'grab';
    };

    renderer.domElement.style.cursor = 'grab';
    renderer.domElement.addEventListener('pointermove', onMove);
    renderer.domElement.addEventListener('pointerdown', onDown);
    renderer.domElement.addEventListener('pointerup', onUp);
    renderer.domElement.addEventListener('pointerleave', onLeave);

    let resizeRaf = 0;
    const ro = new ResizeObserver(() => {
      if (resizeRaf) return;
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        const w = host.clientWidth;
        const h = host.clientHeight;
        if (w < 10 || h < 10) return;
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h, false);
      });
    });
    ro.observe(host);

    const clock = new THREE.Clock();
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let rafId = 0;
    let running = true;

    const animate = () => {
      rafId = 0;
      if (!running || document.hidden) return;
      const dt = Math.min(0.05, clock.getDelta());

      // 摄像机平滑 Fly-To
      if (flyTargetRef.current) {
        const { cam, look } = flyTargetRef.current;
        camera.position.lerp(cam, Math.min(1, dt * 4.5));
        controls.target.lerp(look, Math.min(1, dt * 5.2));
        if (camera.position.distanceTo(cam) < 0.12 && controls.target.distanceTo(look) < 0.08) {
          flyTargetRef.current = null;
        }
      }

      if (!reduced) {
        for (const m of rotatingNodes) {
          m.rotation.y += dt * 0.6;
          m.rotation.x += dt * 0.25;
        }
        for (const fp of flowingParticles) {
          fp.t = (fp.t + dt * fp.speed) % 1;
          fp.curve.getPoint(fp.t, fp.sprite.position);
        }
        dust.rotation.y += dt * 0.02;
      }

      if (pointerIn) {
        raycaster.setFromCamera(pointerNdc, camera);
        const hit = raycaster.intersectObjects(pickables, false)[0];
        if (hit) {
          const node = hit.object.userData.node as Graph3DNode;
          renderer.domElement.style.cursor = 'pointer';
          setHover({
            x: clientOffset.x,
            y: clientOffset.y,
            name: node.name,
            subtitle: node.subtitle,
            color: node.color,
          });
        } else {
          renderer.domElement.style.cursor = 'grab';
          setHover(null);
        }
      }

      controls.update();
      renderer.render(scene, camera);
      rafId = requestAnimationFrame(animate);
    };

    const onVisibility = () => {
      if (document.hidden) {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else if (running && !rafId) {
        clock.getDelta();
        rafId = requestAnimationFrame(animate);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    rafId = requestAnimationFrame(animate);

    return () => {
      running = false;
      if (rafId) cancelAnimationFrame(rafId);
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      controls.removeEventListener('start', onControlStart);
      controls.dispose();
      renderer.domElement.removeEventListener('pointermove', onMove);
      renderer.domElement.removeEventListener('pointerdown', onDown);
      renderer.domElement.removeEventListener('pointerup', onUp);
      renderer.domElement.removeEventListener('pointerleave', onLeave);
      document.removeEventListener('visibilitychange', onVisibility);
      ro.disconnect();
      glowTex.dispose();
      goldTex.dispose();
      disposeScene(scene, renderer);
    };
  }, [layoutMap, links, nodes, searchQuery, selectedId, theme]);

  if (!supported) {
    return (
      <div className="chart3d-fallback" style={{ height: '100%' }}>
        当前浏览器暂不支持 WebGL 3D 宇宙星图，请切回 2D 力导向或环形视图。
      </div>
    );
  }

  return (
    <div className={`graph3d-shell ${className}`}>
      <div ref={hostRef} className="graph3d-host" />

      {hover && (
        <div
          className="chart3d-tooltip"
          style={{
            left: Math.min(hover.x + 14, (hostRef.current?.clientWidth ?? 600) - 220),
            top: Math.max(12, hover.y - 58),
          }}
        >
          <div className="chart3d-tt-head" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <i
              style={{
                width: 8,
                height: 8,
                borderRadius: '50%',
                background: hover.color,
                boxShadow: `0 0 8px ${hover.color}`,
                display: 'inline-block',
              }}
            />
            {hover.name}
          </div>
          {hover.subtitle && <div className="chart3d-tt-sub">{hover.subtitle}</div>}
        </div>
      )}

      <div className="chart3d-hud">
        <span>3D 宇宙拓扑星图 · 拖拽 360° 环绕 · 点击节点飞移聚焦血缘</span>
        <button type="button" className="chart3d-reset-btn" onClick={() => resetFnRef.current?.()}>
          <RotateCcw size={11} /> 重置视角
        </button>
      </div>
    </div>
  );
}
