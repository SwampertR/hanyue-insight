import { RotateCcw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { chartTokens } from '../lib/chartTheme';
import { num } from '../lib/format';
import type { ChartSpec, ThemeName } from '../types';
import { createGlowTexture, createRenderer, disposeScene, hasWebGLSupport } from './webgl';

interface Props {
  spec: ChartSpec;
  theme: ThemeName;
  height: number | string;
  fullscreen?: boolean;
}

interface HoverInfo {
  x: number;
  y: number;
  category: string;
  seriesName: string;
  valueText: string;
  color: string;
}

function createTextSprite(text: string, color: string, bgColor?: string): THREE.Sprite {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const label = text.length > 10 ? `${text.slice(0, 9)}…` : text;
  canvas.width = 256;
  canvas.height = 64;
  if (ctx) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (bgColor) {
      ctx.fillStyle = bgColor;
      ctx.beginPath();
      ctx.roundRect(14, 10, 228, 44, 14);
      ctx.fill();
    }
    ctx.font = '600 24px Inter, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.fillStyle = color;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, 128, 33);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, toneMapped: false });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(2.35, 0.58, 1);
  return sprite;
}

/**
 * 问数回答卡片真 3D 金融数据沙盘：
 * 360° OrbitControls 环绕旋转 + 半透明发光 3D 玻璃柱群 + 3D 悬浮样条光带 + Raycaster 精准悬停 Tooltip。
 */
export function Chart3DCanvas({ spec, theme, height, fullscreen = false }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const resetFnRef = useRef<(() => void) | null>(null);
  const flyRef = useRef<{ cam: THREE.Vector3; target: THREE.Vector3 } | null>(null);
  const [hover, setHover] = useState<HoverInfo | null>(null);
  const [supported, setSupported] = useState(true);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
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
    const tokens = chartTokens(theme);
    const dark = tokens.dark;
    renderer.setClearColor(0x000000, 0);
    host.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.background = null;

    const width = Math.max(240, host.clientWidth);
    const heightPx = Math.max(220, host.clientHeight);
    renderer.setSize(width, heightPx, false);
    const camera = new THREE.PerspectiveCamera(42, width / heightPx, 0.1, 120);

    const catCount = Math.max(1, spec.categories.length);
    const barSeries = spec.series.filter((s, i) => s.lock !== 'line' && (i === 0 || (s.axis ?? 0) === 0));
    const lineSeries = spec.series.filter((s) => !barSeries.includes(s));
    const effectiveBars = barSeries.length > 0 ? barSeries : [spec.series[0]].filter(Boolean);

    const spanX = Math.max(7.5, catCount * 1.55);
    const spanZ = Math.max(4.4, effectiveBars.length * 1.85 + 2.4);

    const defaultTarget = new THREE.Vector3(0, 1.85, 0);
    const defaultCamPos = new THREE.Vector3(spanX * 0.56, Math.max(7.2, spanX * 0.58), spanX * 1.06);
    camera.position.copy(defaultCamPos);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.065;
    controls.minDistance = 4.5;
    controls.maxDistance = Math.max(28, spanX * 2.5);
    controls.maxPolarAngle = Math.PI * 0.485;
    controls.minPolarAngle = 0.18;
    controls.target.copy(defaultTarget);
    controls.autoRotate = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    controls.autoRotateSpeed = 0.46;

    const stopAutoRotate = () => {
      controls.autoRotate = false;
      flyRef.current = null;
    };
    controls.addEventListener('start', stopAutoRotate);

    resetFnRef.current = () => {
      flyRef.current = { cam: defaultCamPos.clone(), target: defaultTarget.clone() };
      controls.autoRotate = false;
    };

    // 三点光学照明系统
    scene.add(new THREE.AmbientLight(dark ? 0x99ccff : 0xffffff, dark ? 0.72 : 1.05));
    const dirLight = new THREE.DirectionalLight(0xffffff, dark ? 1.55 : 1.35);
    dirLight.position.set(8, 14, 10);
    scene.add(dirLight);
    const cyanLight = new THREE.PointLight(0x5eead4, dark ? 22 : 10, 34, 1.4);
    cyanLight.position.set(-7, 6, 5);
    scene.add(cyanLight);
    const goldLight = new THREE.PointLight(0xf5b74f, dark ? 16 : 8, 30, 1.4);
    goldLight.position.set(7, 5, -5);
    scene.add(goldLight);

    // 1. 半透明玻璃镜面底座平台 + 柔和衰减网格
    const basePlatform = new THREE.Mesh(
      new THREE.BoxGeometry(spanX + 2.2, 0.14, spanZ + 2.0),
      new THREE.MeshPhysicalMaterial({
        color: dark ? 0x0c1628 : 0xffffff,
        metalness: 0.18,
        roughness: 0.16,
        clearcoat: 1.0,
        transparent: true,
        opacity: dark ? 0.34 : 0.46,
      }),
    );
    basePlatform.position.set(0, -0.08, 0);
    scene.add(basePlatform);

    const baseRim = new THREE.LineSegments(
      new THREE.EdgesGeometry(basePlatform.geometry),
      new THREE.LineBasicMaterial({
        color: dark ? 0x7dd3fc : 0x0284c7,
        transparent: true,
        opacity: dark ? 0.36 : 0.24,
      }),
    );
    baseRim.position.copy(basePlatform.position);
    scene.add(baseRim);

    const grid = new THREE.GridHelper(
      Math.max(spanX + 1.6, spanZ + 1.6),
      16,
      dark ? 0x38bdf8 : 0x94a3b8,
      dark ? 0x16243a : 0xcbd5e1,
    );
    grid.position.y = 0.005;
    (grid.material as THREE.Material).transparent = true;
    (grid.material as THREE.Material).opacity = dark ? 0.22 : 0.28;
    scene.add(grid);

    // 2. 构建发光半透明 3D 玻璃柱体
    const maxBarHeight = 4.6;
    const pickables: THREE.Mesh[] = [];
    const animatedBars: {
      group: THREE.Group;
      targetScale: number;
      delay: number;
      mesh: THREE.Mesh;
      baseEmissive: number;
    }[] = [];

    const glowTex = createGlowTexture(dark ? '#5eead4' : '#0284c7', undefined, dark);
    const goldGlowTex = createGlowTexture(dark ? '#f5b74f' : '#d97706', undefined, dark);

    effectiveBars.forEach((series, sIdx) => {
      const nums = series.data.map((v) => (v === null || v === undefined ? 0 : Math.abs(Number(v))));
      const maxVal = Math.max(1e-6, ...nums);
      const colHex = tokens.palette[sIdx % tokens.palette.length];
      const zPos =
        effectiveBars.length === 1 ? 0 : (sIdx - (effectiveBars.length - 1) / 2) * 1.45;
      const barW = Math.min(0.84, (spanX / catCount) * 0.56);

      spec.categories.forEach((cat, cIdx) => {
        const raw = series.data[cIdx];
        const numeric = raw === null || raw === undefined ? 0 : Number(raw);
        const h = Math.max(0.16, (Math.abs(numeric) / maxVal) * maxBarHeight);
        const xPos = (cIdx - (catCount - 1) / 2) * (spanX / catCount);

        let barColorHex = colHex;
        if (series.signed) {
          barColorHex = numeric >= 0 ? tokens.pos : tokens.neg;
        }
        const colorObj = new THREE.Color(barColorHex);

        const barGroup = new THREE.Group();
        barGroup.position.set(xPos, 0, zPos);

        const boxGeo = new THREE.BoxGeometry(barW, h, barW);
        boxGeo.translate(0, h / 2, 0);

        const barMat = new THREE.MeshPhysicalMaterial({
          color: colorObj,
          emissive: colorObj,
          emissiveIntensity: dark ? 0.28 : 0.12,
          roughness: 0.08,
          metalness: 0.12,
          transmission: 0.32,
          ior: 1.45,
          transparent: true,
          opacity: dark ? 0.68 : 0.78,
          clearcoat: 1.0,
          clearcoatRoughness: 0.08,
        });

        const barMesh = new THREE.Mesh(boxGeo, barMat);
        barMesh.userData = {
          category: cat,
          seriesName: series.name,
          valueText: raw === null || raw === undefined ? '—' : `${num(raw, 2)}${series.unit ? ` ${series.unit}` : ''}`,
          color: barColorHex,
          baseEmissive: dark ? 0.28 : 0.12,
        };
        barGroup.add(barMesh);
        pickables.push(barMesh);

        // 顶部冰晶高亮封口板（Glowing Crystal Cap）
        const capMesh = new THREE.Mesh(
          new THREE.BoxGeometry(barW * 0.98, 0.055, barW * 0.98),
          new THREE.MeshBasicMaterial({
            color: dark ? 0xe0f2fe : 0xffffff,
            transparent: true,
            opacity: dark ? 0.88 : 0.92,
          }),
        );
        capMesh.position.set(0, h + 0.025, 0);
        barGroup.add(capMesh);

        // 柱体荧光边缘线框
        const edgeLine = new THREE.LineSegments(
          new THREE.EdgesGeometry(boxGeo),
          new THREE.LineBasicMaterial({
            color: dark ? 0xa5f3fc : colorObj,
            transparent: true,
            opacity: dark ? 0.55 : 0.35,
          }),
        );
        barGroup.add(edgeLine);

        // 顶部能量光点
        const topOrb = new THREE.Sprite(
          new THREE.SpriteMaterial({
            map: cIdx === 0 ? goldGlowTex : glowTex,
            color: colorObj,
            transparent: true,
            opacity: dark ? 0.85 : 0.56,
            blending: dark ? THREE.AdditiveBlending : THREE.NormalBlending,
            depthWrite: false,
          }),
        );
        topOrb.scale.set(0.55, 0.55, 1);
        topOrb.position.set(0, h + 0.12, 0);
        barGroup.add(topOrb);

        barGroup.scale.y = 0.001;
        scene.add(barGroup);
        animatedBars.push({
          group: barGroup,
          targetScale: 1,
          delay: cIdx * 0.055 + sIdx * 0.08,
          mesh: barMesh,
          baseEmissive: dark ? 0.34 : 0.14,
        });

        // 底座前方分类标签（仅画一次）
        if (sIdx === 0) {
          const lbl = createTextSprite(
            cat,
            dark ? '#e2e8f0' : '#0f172a',
            dark ? 'rgba(8, 12, 20, 0.72)' : 'rgba(255, 255, 255, 0.82)',
          );
          lbl.position.set(xPos, 0.24, spanZ / 2 + 0.72);
          scene.add(lbl);
        }
      });
    });

    // 3. 若有第二轴/折线系列，在 3D 柱群上方绘制悬浮发光 3D 样条光带
    lineSeries.forEach((series, lIdx) => {
      const nums = series.data.map((v) => (v === null || v === undefined ? 0 : Number(v)));
      const minV = Math.min(...nums);
      const maxV = Math.max(...nums);
      const spanV = maxV - minV || 1;
      const lineColorHex = lIdx === 0 ? tokens.gold : tokens.cyan;
      const lineColor = new THREE.Color(lineColorHex);

      const pts: THREE.Vector3[] = [];
      spec.categories.forEach((cat, cIdx) => {
        const raw = series.data[cIdx];
        const v = raw === null || raw === undefined ? minV : Number(raw);
        const x = (cIdx - (catCount - 1) / 2) * (spanX / catCount);
        const y = 2.0 + ((v - minV) / spanV) * 3.1;
        const z = -0.35 - lIdx * 0.5;
        const pt = new THREE.Vector3(x, y, z);
        pts.push(pt);

        const nodeMesh = new THREE.Mesh(
          new THREE.SphereGeometry(0.16, 18, 18),
          new THREE.MeshStandardMaterial({
            color: lineColor,
            emissive: lineColor,
            emissiveIntensity: 0.9,
            roughness: 0.2,
            metalness: 0.3,
          }),
        );
        nodeMesh.position.copy(pt);
        nodeMesh.userData = {
          category: cat,
          seriesName: series.name,
          valueText: raw === null || raw === undefined ? '—' : `${num(raw, 2)}${series.unit ? ` ${series.unit}` : ''}`,
          color: lineColorHex,
          baseEmissive: 0.9,
        };
        scene.add(nodeMesh);
        pickables.push(nodeMesh);
      });

      if (pts.length >= 2) {
        const curve = new THREE.CatmullRomCurve3(pts);
        const tube = new THREE.Mesh(
          new THREE.TubeGeometry(curve, pts.length * 16, 0.055, 10, false),
          new THREE.MeshStandardMaterial({
            color: lineColor,
            emissive: lineColor,
            emissiveIntensity: dark ? 0.85 : 0.45,
            roughness: 0.25,
          }),
        );
        scene.add(tube);
      }
    });

    // ---- Raycaster 3D 精准交互拾取 ----
    const raycaster = new THREE.Raycaster();
    const pointerNdc = new THREE.Vector2(99, 99);
    let hoveredMesh: THREE.Mesh | null = null;
    let pointerIn = false;
    let clientOffset = { x: 0, y: 0 };

    const onPointerMove = (e: PointerEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      clientOffset = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      pointerNdc.x = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
      pointerNdc.y = -((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1;
      pointerIn = true;
    };
    const onPointerLeave = () => {
      pointerIn = false;
      if (hoveredMesh) {
        const m = hoveredMesh.material as THREE.MeshStandardMaterial;
        m.emissiveIntensity = Number(hoveredMesh.userData.baseEmissive ?? 0.34);
        hoveredMesh = null;
      }
      setHover(null);
      renderer.domElement.style.cursor = 'grab';
    };

    renderer.domElement.style.cursor = 'grab';
    renderer.domElement.addEventListener('pointermove', onPointerMove);
    renderer.domElement.addEventListener('pointerleave', onPointerLeave);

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

    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const clock = new THREE.Clock();
    let rafId = 0;
    let running = true;

    const easeOutBack = (t: number) => {
      const c1 = 1.35;
      const c3 = c1 + 1;
      return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
    };

    const animate = () => {
      rafId = 0;
      if (!running || document.hidden) return;
      const dt = Math.min(0.05, clock.getDelta());
      const elapsed = clock.elapsedTime;

      if (flyRef.current) {
        const { cam, target } = flyRef.current;
        camera.position.lerp(cam, Math.min(1, dt * 6.5));
        controls.target.lerp(target, Math.min(1, dt * 6.5));
        if (camera.position.distanceTo(cam) < 0.05 && controls.target.distanceTo(target) < 0.04) {
          camera.position.copy(cam);
          controls.target.copy(target);
          flyRef.current = null;
        }
      }

      for (const b of animatedBars) {
        if (reduced) {
          b.group.scale.y = 1;
        } else {
          const p = Math.max(0, Math.min(1, (elapsed - b.delay) / 0.72));
          b.group.scale.y = Math.max(0.001, easeOutBack(p));
        }
      }

      if (pointerIn) {
        raycaster.setFromCamera(pointerNdc, camera);
        const hits = raycaster.intersectObjects(pickables, false);
        const nextHit = (hits[0]?.object as THREE.Mesh | undefined) ?? null;
        if (nextHit !== hoveredMesh) {
          if (hoveredMesh) {
            const prevMat = hoveredMesh.material as THREE.MeshStandardMaterial;
            prevMat.emissiveIntensity = Number(hoveredMesh.userData.baseEmissive ?? 0.34);
          }
          hoveredMesh = nextHit;
          if (hoveredMesh) {
            const curMat = hoveredMesh.material as THREE.MeshStandardMaterial;
            curMat.emissiveIntensity = 1.15;
            renderer.domElement.style.cursor = 'pointer';
          } else {
            renderer.domElement.style.cursor = 'grab';
            setHover(null);
          }
        }
        if (hoveredMesh) {
          const ud = hoveredMesh.userData;
          setHover({
            x: clientOffset.x,
            y: clientOffset.y,
            category: String(ud.category),
            seriesName: String(ud.seriesName),
            valueText: String(ud.valueText),
            color: String(ud.color),
          });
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
        rafId = requestAnimationFrame(animate);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    rafId = requestAnimationFrame(animate);

    return () => {
      running = false;
      if (rafId) cancelAnimationFrame(rafId);
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      controls.removeEventListener('start', stopAutoRotate);
      controls.dispose();
      renderer.domElement.removeEventListener('pointermove', onPointerMove);
      renderer.domElement.removeEventListener('pointerleave', onPointerLeave);
      document.removeEventListener('visibilitychange', onVisibility);
      ro.disconnect();
      glowTex.dispose();
      goldGlowTex.dispose();
      disposeScene(scene, renderer);
    };
  }, [spec, theme, fullscreen]);

  if (!supported) {
    return (
      <div className="chart3d-fallback" style={{ height }}>
        当前浏览器环境暂不支持 WebGL 3D 沙盘，请切换至柱状图或折线图查看。
      </div>
    );
  }

  return (
    <div className={`chart3d-shell ${fullscreen ? 'is-cinema' : ''}`} style={{ height }}>
      <div ref={hostRef} className="chart3d-host" />

      {hover && (
        <div
          className="chart3d-tooltip"
          style={{
            left: Math.min(hover.x + 14, (hostRef.current?.clientWidth ?? 600) - 210),
            top: Math.max(12, hover.y - 62),
          }}
        >
          <div className="chart3d-tt-head">{hover.category}</div>
          <div className="chart3d-tt-row">
            <span className="chart3d-tt-name">
              <i style={{ background: hover.color, boxShadow: `0 0 8px ${hover.color}` }} />
              {hover.seriesName}
            </span>
            <strong className="num">{hover.valueText}</strong>
          </div>
        </div>
      )}

      <div className="chart3d-hud">
        <span>3D 全息数据沙盘 · 左键拖拽 360° 旋转 · 滚轮缩放</span>
        <button type="button" className="chart3d-reset-btn" onClick={() => resetFnRef.current?.()}>
          <RotateCcw size={11} /> 重置视角
        </button>
      </div>
    </div>
  );
}
