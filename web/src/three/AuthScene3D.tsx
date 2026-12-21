import { memo, useEffect, useRef } from 'react';
import * as THREE from 'three';
import { createGlowTexture, createRenderer, disposeScene, hasWebGLSupport } from './webgl';

interface Props {
  warp: boolean;
  onFallback?: () => void;
}

const CORE_VERTEX = /* glsl */ `
  uniform float uTime;
  uniform float uPulse;
  varying vec3 vNormal;
  varying vec3 vViewPos;
  varying float vDisp;

  float hash(vec3 p) {
    p = fract(p * 0.3183099 + 0.1);
    p *= 17.0;
    return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
  }

  float noise(vec3 x) {
    vec3 i = floor(x);
    vec3 f = fract(x);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(mix(hash(i + vec3(0,0,0)), hash(i + vec3(1,0,0)), f.x),
          mix(hash(i + vec3(0,1,0)), hash(i + vec3(1,1,0)), f.x), f.y),
      mix(mix(hash(i + vec3(0,0,1)), hash(i + vec3(1,0,1)), f.x),
          mix(hash(i + vec3(0,1,1)), hash(i + vec3(1,1,1)), f.x), f.y),
      f.z
    );
  }

  void main() {
    float n1 = noise(normal * 2.6 + vec3(uTime * 0.45, -uTime * 0.32, uTime * 0.25));
    float n2 = noise(normal * 5.2 - vec3(uTime * 0.65, uTime * 0.4, -uTime * 0.5));
    float disp = (n1 * 0.65 + n2 * 0.35 - 0.5) * (0.28 + uPulse * 0.24);
    vDisp = disp;

    vec3 displaced = position + normal * disp;
    vec4 mvPos = modelViewMatrix * vec4(displaced, 1.0);
    vViewPos = -mvPos.xyz;
    vNormal = normalize(normalMatrix * normal);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const CORE_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform float uWarp;
  varying vec3 vNormal;
  varying vec3 vViewPos;
  varying float vDisp;

  void main() {
    vec3 N = normalize(vNormal);
    vec3 V = normalize(vViewPos);
    float fresnel = pow(1.0 - max(dot(N, V), 0.0), 2.5);

    vec3 deepObsidian = vec3(0.015, 0.032, 0.072);
    vec3 quantSky = vec3(0.22, 0.74, 0.97);
    vec3 iceCyan = vec3(0.42, 0.91, 0.98);
    vec3 silverIce = vec3(0.82, 0.93, 1.0);

    float band = smoothstep(-0.08, 0.16, vDisp);
    vec3 innerCol = mix(deepObsidian, quantSky * 0.48, band);
    vec3 rimCol = mix(iceCyan, silverIce, 0.35 + 0.25 * sin(uTime * 0.8 + vDisp * 10.0));

    vec3 col = innerCol + rimCol * fresnel * (1.58 + uWarp * 1.45);
    col += silverIce * smoothstep(0.09, 0.19, vDisp) * 0.32;

    float alpha = clamp(0.52 + fresnel * 0.44, 0.0, 0.96);
    gl_FragColor = vec4(col, alpha);
  }
`;

const TERRAIN_VERTEX = /* glsl */ `
  uniform float uTime;
  uniform float uWarp;
  varying vec2 vUv;
  varying float vElev;
  varying float vDist;

  void main() {
    vUv = uv;
    vec3 pos = position;
    float travel = uTime * (1.1 + uWarp * 6.5);
    float wave1 = sin(pos.x * 0.36 + uTime * 0.55) * cos(pos.y * 0.28 - travel * 0.65);
    float wave2 = sin((pos.x + pos.y) * 0.22 - travel * 0.4) * 0.55;
    float ridge = exp(-abs(pos.x) * 0.14) * 0.75;
    float elev = (wave1 * 0.55 + wave2 * 0.45) * (0.65 + ridge);
    pos.z += elev;

    vElev = elev;
    vec4 mvPos = modelViewMatrix * vec4(pos, 1.0);
    vDist = length(mvPos.xyz);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const TERRAIN_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform float uWarp;
  varying vec2 vUv;
  varying float vElev;
  varying float vDist;

  void main() {
    // Silky volumetric aurora caustic wave (zero cyberpunk wireframe grid)
    float flow = sin(vUv.x * 7.5 + uTime * 0.32) * cos(vUv.y * 5.2 - uTime * (0.28 + uWarp * 1.6));
    float caustic = smoothstep(-0.15, 0.88, vElev * 0.78 + flow * 0.36);
    float ribbon = smoothstep(0.32, 0.92, sin((vUv.y * 6.0 - uTime * 0.36) + vElev * 1.8) * 0.5 + 0.5);

    vec3 deepSapphire = vec3(0.08, 0.26, 0.58);
    vec3 glacierSky = vec3(0.22, 0.74, 0.97);
    vec3 iceCyan = vec3(0.4, 0.91, 0.98);

    vec3 col = mix(deepSapphire, glacierSky, caustic);
    col = mix(col, iceCyan, ribbon * caustic * 0.52);

    float radialFade = 1.0 - smoothstep(8.0, 32.0, vDist);
    float edgeFade = smoothstep(0.0, 0.24, vUv.x) * smoothstep(1.0, 0.76, vUv.x)
                   * smoothstep(0.0, 0.24, vUv.y) * smoothstep(1.0, 0.68, vUv.y);

    float alpha = (0.07 + caustic * 0.14 + ribbon * 0.07 + uWarp * 0.16) * radialFade * edgeFade;
    if (alpha < 0.005) discard;
    gl_FragColor = vec4(col, alpha);
  }
`;

/**
 * 登录门户全屏 WebGL 3D 场景：
 * 多层菲涅耳量子星核 + 香槟金/冰晶青轨道粒子流 + GLSL 3D 金融量化地形 + 真 3D 虫洞跃迁。
 */
export const AuthScene3D = memo(function AuthScene3D({ warp, onFallback }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const warpRef = useRef(warp);
  warpRef.current = warp;
  const onFallbackRef = useRef(onFallback);
  onFallbackRef.current = onFallback;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    if (!hasWebGLSupport()) {
      onFallbackRef.current?.();
      return;
    }

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = createRenderer(host, { alpha: true, maxDpr: 1.5 });
    } catch {
      onFallbackRef.current?.();
      return;
    }
    host.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2(0x04060a, 0.032);

    const width = Math.max(1, host.clientWidth);
    const height = Math.max(1, host.clientHeight);
    const CAMERA_BASE_Y = 0.42;
    const CAMERA_BASE_Z = 12.2;
    const BASE_FOV = 44;
    const camera = new THREE.PerspectiveCamera(BASE_FOV, width / height, 0.1, 120);
    camera.position.set(0, CAMERA_BASE_Y, CAMERA_BASE_Z);
    camera.lookAt(0, CAMERA_BASE_Y, 0);

    // 灯光系统
    const ambient = new THREE.AmbientLight(0x88c5ff, 0.52);
    scene.add(ambient);
    const keyLight = new THREE.PointLight(0x5eead4, 24, 32, 1.5);
    keyLight.position.set(-4.5, 4.2, 6.5);
    scene.add(keyLight);
    const goldLight = new THREE.PointLight(0xf5b74f, 18, 28, 1.5);
    goldLight.position.set(5, -1, 5);
    scene.add(goldLight);

    // ---- 1. 悬浮 3D 金融量子星核组（精准投影锚定至左侧 3D 展台） ----
    const coreGroup = new THREE.Group();
    const anchorTarget = { x: -3.0, y: 1.7, z: 0, scale: 0.82 };
    const coreScreenHit = { x: 0, y: 0, r: 0 };

    const computeAnchorLayout = (immediate = false) => {
      const w = Math.max(1, host.clientWidth);
      const h = Math.max(1, host.clientHeight);
      const visH = 2 * CAMERA_BASE_Z * Math.tan(THREE.MathUtils.degToRad(BASE_FOV * 0.5));
      const visW = visH * (w / h);

      const anchorEl = document.querySelector<HTMLElement>('[data-core-anchor]');
      if (anchorEl) {
        const rect = anchorEl.getBoundingClientRect();
        if (rect.width > 40 && rect.height > 40) {
          const cx = rect.left + rect.width * 0.5;
          const cy = rect.top + rect.height * 0.47;
          const ndcX = (cx / w) * 2 - 1;
          const ndcY = -(cy / h) * 2 + 1;
          anchorTarget.x = ndcX * (visW * 0.5);
          anchorTarget.y = CAMERA_BASE_Y + ndcY * (visH * 0.5);
          anchorTarget.z = 0;

          coreScreenHit.x = cx;
          coreScreenHit.y = cy;
          coreScreenHit.r = Math.min(rect.width * 0.42, rect.height * 0.48);

          const boxWorldH = (rect.height / h) * visH;
          const boxWorldW = (rect.width / w) * visW;
          anchorTarget.scale = THREE.MathUtils.clamp(
            Math.min(boxWorldH / 3.9, boxWorldW / 6.85),
            0.62,
            1.04,
          );
          if (immediate) {
            coreGroup.position.set(anchorTarget.x, anchorTarget.y, anchorTarget.z);
            coreGroup.scale.setScalar(anchorTarget.scale);
          }
          return;
        }
      }

      // 移动端或展台隐藏时的柔和背景降级锚点（关闭点击扩散命中区）
      coreScreenHit.r = 0;
      if (w >= 980) {
        anchorTarget.x = -visW * 0.22;
        anchorTarget.y = CAMERA_BASE_Y - visH * 0.14;
        anchorTarget.z = -0.4;
        anchorTarget.scale = 0.88;
      } else {
        anchorTarget.x = 0;
        anchorTarget.y = CAMERA_BASE_Y + visH * 0.2;
        anchorTarget.z = -1.6;
        anchorTarget.scale = 0.62;
      }
      if (immediate) {
        coreGroup.position.set(anchorTarget.x, anchorTarget.y, anchorTarget.z);
        coreGroup.scale.setScalar(anchorTarget.scale);
      }
    };
    computeAnchorLayout(true);
    scene.add(coreGroup);

    // L0: 内部反旋香槟金晶体内核（透过半透明液态外壳呈现立体纵深）
    const innerGeo = new THREE.OctahedronGeometry(0.68, 0);
    const innerPrism = new THREE.Mesh(
      innerGeo,
      new THREE.MeshBasicMaterial({
        color: 0xf5b74f,
        transparent: true,
        opacity: 0.24,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    const innerWire = new THREE.LineSegments(
      new THREE.WireframeGeometry(innerGeo),
      new THREE.LineBasicMaterial({
        color: 0xfde68a,
        transparent: true,
        opacity: 0.62,
        blending: THREE.AdditiveBlending,
      }),
    );
    innerPrism.add(innerWire);
    coreGroup.add(innerPrism);

    // L1: GLSL 菲涅耳液态能量星核
    const coreUniforms = {
      uTime: { value: 0 },
      uPulse: { value: 0 },
      uWarp: { value: 0 },
    };
    const coreMesh = new THREE.Mesh(
      new THREE.IcosahedronGeometry(1.42, 5),
      new THREE.ShaderMaterial({
        uniforms: coreUniforms,
        vertexShader: CORE_VERTEX,
        fragmentShader: CORE_FRAGMENT,
        transparent: true,
        depthWrite: false,
      }),
    );
    coreGroup.add(coreMesh);

    // L2: 精密二十面体光学晶格罩
    const cageGeo = new THREE.IcosahedronGeometry(1.88, 1);
    const cageWire = new THREE.LineSegments(
      new THREE.WireframeGeometry(cageGeo),
      new THREE.LineBasicMaterial({
        color: 0x5eead4,
        transparent: true,
        opacity: 0.28,
        blending: THREE.AdditiveBlending,
      }),
    );
    cageGeo.dispose();
    coreGroup.add(cageWire);

    // L2.5: 晶格顶点星光（对二十面体非索引顶点去重，避免叠加过曝成方块）
    const rawCageGeo = new THREE.IcosahedronGeometry(1.91, 1);
    const rawPos = rawCageGeo.getAttribute('position');
    const seenVerts = new Set<string>();
    const uniqueVerts: number[] = [];
    for (let i = 0; i < rawPos.count; i += 1) {
      const vx = rawPos.getX(i);
      const vy = rawPos.getY(i);
      const vz = rawPos.getZ(i);
      const key = `${Math.round(vx * 100)},${Math.round(vy * 100)},${Math.round(vz * 100)}`;
      if (!seenVerts.has(key)) {
        seenVerts.add(key);
        uniqueVerts.push(vx, vy, vz);
      }
    }
    rawCageGeo.dispose();
    const cagePtsGeo = new THREE.BufferGeometry();
    cagePtsGeo.setAttribute('position', new THREE.Float32BufferAttribute(uniqueVerts, 3));
    const glowTex = createGlowTexture('#5eead4');
    const goldGlowTex = createGlowTexture('#f5b74f');
    const cagePoints = new THREE.Points(
      cagePtsGeo,
      new THREE.PointsMaterial({
        size: 0.22,
        map: glowTex,
        transparent: true,
        opacity: 0.86,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    coreGroup.add(cagePoints);

    // L3: 三重陀螺仪倾角轨道环（1 香槟金 + 2 冰晶青/天青）
    const ringSpecs = [
      { r: 2.42, tube: 0.018, color: 0xf5b74f, op: 0.72, rx: 1.26, ry: 0.24, rz: 0.14, speed: 0.28 },
      { r: 2.92, tube: 0.013, color: 0x38bdf8, op: 0.52, rx: 1.16, ry: -0.44, rz: -0.18, speed: -0.22 },
      { r: 3.42, tube: 0.01, color: 0x5eead4, op: 0.36, rx: 1.38, ry: 0.36, rz: 0.22, speed: 0.15 },
    ];
    const rings: { group: THREE.Group; speed: number; r: number }[] = [];
    const orbitParticles: { sprite: THREE.Sprite; ringIdx: number; angle: number; speed: number; radius: number }[] = [];

    ringSpecs.forEach((spec, rIdx) => {
      const rg = new THREE.Group();
      rg.rotation.set(spec.rx, spec.ry, spec.rz);
      const torus = new THREE.Mesh(
        new THREE.TorusGeometry(spec.r, spec.tube, 12, 128),
        new THREE.MeshBasicMaterial({
          color: spec.color,
          transparent: true,
          opacity: spec.op,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      );
      rg.add(torus);

      // 每条轨道上安置 10 颗高速飞驰的能量卫星光球
      const count = 10;
      for (let i = 0; i < count; i += 1) {
        const isGold = rIdx === 0 || i % 4 === 0;
        const sprite = new THREE.Sprite(
          new THREE.SpriteMaterial({
            map: isGold ? goldGlowTex : glowTex,
            color: isGold ? 0xf5b74f : 0x5eead4,
            transparent: true,
            opacity: 0.88,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
          }),
        );
        const s = isGold ? 0.24 : 0.18;
        sprite.scale.set(s, s, 1);
        const angle = (i / count) * Math.PI * 2;
        sprite.position.set(Math.cos(angle) * spec.r, Math.sin(angle) * spec.r, 0);
        rg.add(sprite);
        orbitParticles.push({
          sprite,
          ringIdx: rIdx,
          angle,
          speed: (0.45 + (i % 3) * 0.18) * (rIdx % 2 === 0 ? 1 : -1),
          radius: spec.r,
        });
      }

      coreGroup.add(rg);
      rings.push({ group: rg, speed: spec.speed, r: spec.r });
    });

    // L3.5: 底部全息投影底座同心光环（增强空间悬浮承托感）
    const pedestalGroup = new THREE.Group();
    pedestalGroup.position.set(0, -1.92, 0);
    pedestalGroup.rotation.x = -Math.PI * 0.46;
    const pedRingInner = new THREE.Mesh(
      new THREE.RingGeometry(1.18, 1.22, 64),
      new THREE.MeshBasicMaterial({
        color: 0x5eead4,
        transparent: true,
        opacity: 0.22,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    const pedRingOuter = new THREE.Mesh(
      new THREE.RingGeometry(1.82, 1.85, 72),
      new THREE.MeshBasicMaterial({
        color: 0x38bdf8,
        transparent: true,
        opacity: 0.14,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    pedestalGroup.add(pedRingInner, pedRingOuter);
    coreGroup.add(pedestalGroup);

    // L4: 核心体积光晕
    const halo = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: glowTex,
        color: 0x38bdf8,
        transparent: true,
        opacity: 0.3,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    halo.scale.set(6.6, 6.6, 1);
    coreGroup.add(halo);

    // 点击扩散冲击波光环
    const shockMat = new THREE.MeshBasicMaterial({
      color: 0xf5b74f,
      transparent: true,
      opacity: 0,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const shockRing = new THREE.Mesh(new THREE.RingGeometry(1.42, 1.54, 72), shockMat);
    coreGroup.add(shockRing);
    let shockProgress = 1;

    // ---- 2. 底部 3D 金融量化曲面地形 ----
    const terrainUniforms = {
      uTime: { value: 0 },
      uWarp: { value: 0 },
    };
    const terrain = new THREE.Mesh(
      new THREE.PlaneGeometry(52, 38, 68, 52),
      new THREE.ShaderMaterial({
        uniforms: terrainUniforms,
        vertexShader: TERRAIN_VERTEX,
        fragmentShader: TERRAIN_FRAGMENT,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
      }),
    );
    terrain.rotation.x = -Math.PI * 0.45;
    terrain.position.set(0, -3.72, -7.6);
    scene.add(terrain);

    // ---- 3. 3D 空间金融星云粒子场（900 颗，warp 时高速迎面飞驰） ----
    const starCount = 900;
    const starPositions = new Float32Array(starCount * 3);
    const starColors = new Float32Array(starCount * 3);
    const palette = [
      new THREE.Color(0x5eead4),
      new THREE.Color(0x38bdf8),
      new THREE.Color(0x93c5fd),
      new THREE.Color(0xf5b74f),
    ];
    for (let i = 0; i < starCount; i += 1) {
      starPositions[i * 3] = (Math.random() - 0.5) * 34;
      starPositions[i * 3 + 1] = (Math.random() - 0.5) * 20;
      starPositions[i * 3 + 2] = -28 + Math.random() * 38;
      const c = i % 9 === 0 ? palette[3] : palette[i % 3];
      starColors[i * 3] = c.r;
      starColors[i * 3 + 1] = c.g;
      starColors[i * 3 + 2] = c.b;
    }
    const starGeo = new THREE.BufferGeometry();
    starGeo.setAttribute('position', new THREE.BufferAttribute(starPositions, 3));
    starGeo.setAttribute('color', new THREE.BufferAttribute(starColors, 3));
    const starMat = new THREE.PointsMaterial({
      size: 0.14,
      map: glowTex,
      vertexColors: true,
      transparent: true,
      opacity: 0.78,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const starField = new THREE.Points(starGeo, starMat);
    scene.add(starField);

    // ---- 交互与动画循环 ----
    const reducedMq = window.matchMedia('(prefers-reduced-motion: reduce)');
    let reduced = reducedMq.matches;
    const pointer = { x: 0, y: 0, tx: 0, ty: 0 };
    let warpFactor = 0;
    let pulseEnergy = 0;
    let rafId = 0;
    let running = true;
    const clock = new THREE.Clock();

    const onPointerMove = (e: PointerEvent) => {
      pointer.tx = (e.clientX / Math.max(1, window.innerWidth) - 0.5) * 2;
      pointer.ty = (e.clientY / Math.max(1, window.innerHeight) - 0.5) * 2;
    };
    const onPointerDown = (e: PointerEvent) => {
      if (coreScreenHit.r <= 0) return;
      if (e.target instanceof Element && e.target.closest('.auth-panel, .auth-top, .tel-card, button, input, a')) {
        return;
      }
      const dist = Math.hypot(e.clientX - coreScreenHit.x, e.clientY - coreScreenHit.y);
      if (dist <= coreScreenHit.r) {
        shockProgress = 0;
        pulseEnergy = 1;
      }
    };
    let layoutRaf = 0;
    const scheduleAnchorSync = (immediate = false) => {
      if (layoutRaf) cancelAnimationFrame(layoutRaf);
      layoutRaf = requestAnimationFrame(() => {
        layoutRaf = 0;
        if (!running) return;
        computeAnchorLayout(immediate);
        if (reduced) renderer.render(scene, camera);
      });
    };

    const onResize = () => {
      const w = Math.max(1, host.clientWidth);
      const h = Math.max(1, host.clientHeight);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
      computeAnchorLayout(true);
      if (reduced) renderer.render(scene, camera);
    };
    const onStageScroll = () => scheduleAnchorSync(false);
    const stageEl = document.querySelector<HTMLElement>('.auth-stage');
    const anchorElInitial = document.querySelector<HTMLElement>('[data-core-anchor]');
    const anchorRo =
      typeof ResizeObserver !== 'undefined' && anchorElInitial
        ? new ResizeObserver(() => scheduleAnchorSync(false))
        : null;
    if (anchorRo && anchorElInitial) anchorRo.observe(anchorElInitial);
    const settleTimer = window.setTimeout(() => computeAnchorLayout(false), 380);

    const onReducedChange = () => {
      reduced = reducedMq.matches;
      if (!reduced && running && !document.hidden && !rafId) {
        clock.getDelta();
        rafId = requestAnimationFrame(animate);
      }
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
      const elapsed = clock.elapsedTime;

      const targetWarp = warpRef.current ? 1 : 0;
      warpFactor += (targetWarp - warpFactor) * Math.min(1, dt * 4.2);
      pulseEnergy = Math.max(0, pulseEnergy - dt * 1.9);

      pointer.x += (pointer.tx - pointer.x) * Math.min(1, dt * 4.5);
      pointer.y += (pointer.ty - pointer.y) * Math.min(1, dt * 4.5);

      coreUniforms.uTime.value = elapsed;
      coreUniforms.uPulse.value = pulseEnergy;
      coreUniforms.uWarp.value = warpFactor;
      terrainUniforms.uTime.value = elapsed;
      terrainUniforms.uWarp.value = warpFactor;

      // 平滑锁定星核至左侧 3D 展台（叠加微幅呼吸悬浮）
      const hoverBob = Math.sin(elapsed * 1.35) * 0.08 * (1 - warpFactor);
      const followRate = Math.min(1, dt * 8.5);
      coreGroup.position.x += (anchorTarget.x - coreGroup.position.x) * followRate;
      coreGroup.position.y += (anchorTarget.y + hoverBob - coreGroup.position.y) * followRate;
      coreGroup.position.z += (anchorTarget.z - coreGroup.position.z) * followRate;
      const nextScale = coreGroup.scale.x + (anchorTarget.scale - coreGroup.scale.x) * followRate;
      coreGroup.scale.setScalar(nextScale);

      // 3D 摄像机克制视差（常态直视 Z=0 保证展台像素级居中，跃迁时穿入星核）
      const targetCamX = pointer.x * 0.58 * (1 - warpFactor) + coreGroup.position.x * warpFactor * 0.96;
      const targetCamY =
        CAMERA_BASE_Y - pointer.y * 0.36 * (1 - warpFactor) + (coreGroup.position.y - CAMERA_BASE_Y) * warpFactor;
      const targetCamZ = CAMERA_BASE_Z - warpFactor * 11.4;
      camera.position.x += (targetCamX - camera.position.x) * Math.min(1, dt * 5.2);
      camera.position.y += (targetCamY - camera.position.y) * Math.min(1, dt * 5.2);
      camera.position.z += (targetCamZ - camera.position.z) * Math.min(1, dt * 5.2);

      const targetFov = BASE_FOV + warpFactor * 66;
      if (Math.abs(camera.fov - targetFov) > 0.05) {
        camera.fov += (targetFov - camera.fov) * Math.min(1, dt * 5.5);
        camera.updateProjectionMatrix();
      }
      camera.lookAt(
        coreGroup.position.x * warpFactor,
        CAMERA_BASE_Y * (1 - warpFactor) + coreGroup.position.y * warpFactor,
        coreGroup.position.z,
      );

      // 星核、晶体内核与晶格自旋
      const spinMult = 1 + warpFactor * 7.5 + pulseEnergy * 2.2;
      innerPrism.rotation.y -= dt * 0.52 * spinMult;
      innerPrism.rotation.x += dt * 0.31 * spinMult;
      coreMesh.rotation.y += dt * 0.24 * spinMult;
      coreMesh.rotation.x = pointer.y * 0.22;
      cageWire.rotation.y -= dt * 0.18 * spinMult;
      cageWire.rotation.z += dt * 0.09 * spinMult;
      cagePoints.rotation.copy(cageWire.rotation);
      pedestalGroup.rotation.z += dt * 0.16 * spinMult;
      const pedPulse = 1 + Math.sin(elapsed * 2.1) * 0.035;
      pedestalGroup.scale.setScalar(pedPulse);

      for (const ring of rings) {
        ring.group.rotation.z += dt * ring.speed * spinMult;
      }
      for (const p of orbitParticles) {
        p.angle += dt * p.speed * spinMult;
        p.sprite.position.set(Math.cos(p.angle) * p.radius, Math.sin(p.angle) * p.radius, 0);
      }

      // 冲击波扩散
      if (shockProgress < 1) {
        shockProgress = Math.min(1, shockProgress + dt * 1.35);
        const s = 1 + shockProgress * 3.4;
        shockRing.scale.set(s, s, 1);
        shockRing.lookAt(camera.position);
        shockMat.opacity = (1 - shockProgress) * 0.65;
      } else if (shockMat.opacity > 0) {
        shockMat.opacity = 0;
      }

      // 3D 星云向前流淌（跃迁时高速冲刺）
      const posAttr = starGeo.getAttribute('position') as THREE.BufferAttribute;
      const arr = posAttr.array as Float32Array;
      const starSpeed = 0.65 + warpFactor * 28.0;
      for (let i = 0; i < starCount; i += 1) {
        let z = arr[i * 3 + 2] + dt * starSpeed;
        if (z > 12) z = -28;
        arr[i * 3 + 2] = z;
      }
      posAttr.needsUpdate = true;

      renderer.render(scene, camera);
      if (!reduced || warpRef.current) {
        rafId = requestAnimationFrame(animate);
      }
    };

    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    window.addEventListener('resize', onResize);
    stageEl?.addEventListener('scroll', onStageScroll, { passive: true });
    document.addEventListener('visibilitychange', onVisibility);
    reducedMq.addEventListener('change', onReducedChange);

    if (reduced) {
      renderer.render(scene, camera);
    } else {
      rafId = requestAnimationFrame(animate);
    }

    return () => {
      running = false;
      if (rafId) cancelAnimationFrame(rafId);
      if (layoutRaf) cancelAnimationFrame(layoutRaf);
      window.clearTimeout(settleTimer);
      anchorRo?.disconnect();
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('resize', onResize);
      stageEl?.removeEventListener('scroll', onStageScroll);
      document.removeEventListener('visibilitychange', onVisibility);
      reducedMq.removeEventListener('change', onReducedChange);
      glowTex.dispose();
      goldGlowTex.dispose();
      disposeScene(scene, renderer);
    };
  }, []);

  return <div ref={hostRef} className="auth-scene-3d" aria-hidden="true" />;
});
