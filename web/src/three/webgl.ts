import * as THREE from 'three';

let cachedWebGLSupport: boolean | null = null;

/** 检测当前浏览器环境是否支持可用的 WebGL 上下文，失败时优雅降级不白屏。 */
export function hasWebGLSupport(): boolean {
  if (cachedWebGLSupport !== null) return cachedWebGLSupport;
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    cachedWebGLSupport = false;
    return false;
  }
  try {
    const canvas = document.createElement('canvas');
    const gl =
      canvas.getContext('webgl2', { powerPreference: 'high-performance', failIfMajorPerformanceCaveat: false }) ||
      canvas.getContext('webgl', { failIfMajorPerformanceCaveat: false }) ||
      canvas.getContext('experimental-webgl');
    cachedWebGLSupport = Boolean(gl);
    if (gl && 'getExtension' in gl) {
      const loseCtx = (gl as WebGLRenderingContext).getExtension('WEBGL_lose_context');
      loseCtx?.loseContext();
    }
  } catch {
    cachedWebGLSupport = false;
  }
  return cachedWebGLSupport;
}

/** 创建统一的抗锯齿透明 WebGLRenderer，严格封顶 DPR <= 1.5 以控制 GPU 占用。 */
export function createRenderer(container: HTMLElement, opts?: { alpha?: boolean; maxDpr?: number }): THREE.WebGLRenderer {
  const renderer = new THREE.WebGLRenderer({
    antialias: true,
    alpha: opts?.alpha ?? true,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: false,
  });
  const maxDpr = opts?.maxDpr ?? 1.5;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxDpr));
  renderer.setSize(Math.max(1, container.clientWidth), Math.max(1, container.clientHeight), false);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.18;
  renderer.domElement.style.display = 'block';
  renderer.domElement.style.width = '100%';
  renderer.domElement.style.height = '100%';
  return renderer;
}

/** 生成柔和发光光晕 Sprite 纹理，用于 3D 粒子、轨道星点与星图节点外光环。 */
export function createGlowTexture(innerHex: string, outerHex?: string, centerWhite = true): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const grad = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    const isHex6 = innerHex.startsWith('#') && innerHex.length === 7;
    const safeOuter = outerHex ?? (isHex6 ? `${innerHex}00` : 'rgba(0,0,0,0)');
    grad.addColorStop(0, centerWhite ? '#ffffff' : innerHex);
    grad.addColorStop(0.24, innerHex);
    grad.addColorStop(0.58, isHex6 ? `${innerHex}44` : innerHex);
    grad.addColorStop(1, safeOuter);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

/** 递归释放 Three.js 场景中的所有 Geometry / Material / Texture，防止切换页面产生显存泄漏。 */
export function disposeScene(scene: THREE.Scene, renderer: THREE.WebGLRenderer): void {
  scene.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.geometry) {
      mesh.geometry.dispose();
    }
    const mat = mesh.material;
    if (Array.isArray(mat)) {
      mat.forEach(disposeMaterial);
    } else if (mat) {
      disposeMaterial(mat);
    }
  });
  renderer.dispose();
  if (renderer.domElement.parentNode) {
    renderer.domElement.parentNode.removeChild(renderer.domElement);
  }
}

function disposeMaterial(mat: THREE.Material): void {
  const rec = mat as unknown as Record<string, unknown>;
  for (const key of ['map', 'alphaMap', 'emissiveMap', 'envMap', 'normalMap', 'roughnessMap']) {
    const val = rec[key];
    if (val && val instanceof THREE.Texture) {
      val.dispose();
    }
  }
  mat.dispose();
}
