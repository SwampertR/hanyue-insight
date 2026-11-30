const form = document.querySelector('#access-form');
const username = document.querySelector('#username');
const password = document.querySelector('#password');
const confirmation = document.querySelector('#confirm-password');
const code = document.querySelector('#code');
const refresh = document.querySelector('#refresh-code');
const challengeImage = document.querySelector('#challenge-image');
const submit = document.querySelector('#submit');
const feedback = document.querySelector('#feedback');
const modeButtons = [...document.querySelectorAll('[data-intent]')];
let intent = 'login';
let challengeId = '';
let submitting = false;

function show(message = '', error = false) {
  feedback.textContent = message;
  feedback.dataset.error = String(error);
}

function selectMode(mode, updateUrl = false) {
  intent = mode;
  const register = intent === 'register';
  for (const button of modeButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.intent === intent));
  }
  document.querySelector('#title').textContent = register ? '注册账号' : '登录账号';
  document.querySelector('#submit-label').textContent = register ? '提交注册' : '登录工作台';
  document.querySelector('#confirm-field').hidden = !register;
  confirmation.disabled = !register;
  password.autocomplete = register ? 'new-password' : 'current-password';
  password.placeholder = register ? '至少 6 个字符' : '请输入密码';
  if (updateUrl) history.pushState(null, '', register ? '/register' : '/login');
  show();
}

function syncMode() {
  selectMode(location.pathname === '/register' ? 'register' : 'login');
}

for (const button of modeButtons) {
  button.addEventListener('click', () => selectMode(button.dataset.intent, true));
}
window.addEventListener('popstate', syncMode);
syncMode();

async function call(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(12000),
  });
  const message = path.endsWith('/challenge') ? '验证码暂时无法加载，请点击刷新重试。' : '提交失败，请稍后重试。';
  const contentType = response.headers.get('content-type') || '';
  const result = contentType.includes('application/json') ? await response.json().catch(() => null) : null;
  if (!response.ok || !result) {
    throw new Error(typeof result?.detail === 'string' ? result.detail : message);
  }
  return result;
}

async function loadChallenge() {
  refresh.disabled = true;
  submit.disabled = true;
  challengeId = '';
  code.value = '';
  try {
    const challenge = await call('/api/auth/challenge');
    if (typeof challenge.id !== 'string' || !challenge.image?.startsWith('data:image/png;base64,')) {
      throw new Error('验证码暂时无法加载，请点击刷新重试。');
    }
    challengeImage.src = challenge.image;
    challengeImage.hidden = false;
    challengeId = challenge.id;
  } catch (error) {
    challengeImage.hidden = true;
    show(error.name === 'TimeoutError' ? '验证码加载超时，请点击刷新。' : error.message, true);
  } finally {
    refresh.disabled = false;
    submit.disabled = submitting || !challengeId;
  }
}
refresh.addEventListener('click', () => { show(); loadChallenge(); });
loadChallenge();

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (submit.disabled || !challengeId) return;
  const register = intent === 'register';
  if (register && password.value !== confirmation.value) {
    show('两次输入的密码不一致。', true);
    confirmation.focus();
    return;
  }
  submitting = true;
  submit.disabled = true;
  refresh.disabled = true;
  modeButtons.forEach(button => { button.disabled = true; });
  show('正在验证');
  try {
    const body = { username: username.value.trim(), password: password.value, code: code.value, challenge_id: challengeId };
    if (register) body.confirm_password = confirmation.value;
    await call(register ? '/api/auth/register' : '/api/auth/login', body);
    location.assign('/workspace');
  } catch (error) {
    show(error.name === 'TimeoutError' ? '登录服务响应超时，请稍后重试。' : error.message, true);
    await loadChallenge();
  } finally {
    submitting = false;
    refresh.disabled = false;
    submit.disabled = !challengeId;
    modeButtons.forEach(button => { button.disabled = false; });
  }
});

const canvas = document.querySelector('#signal');
const context = canvas.getContext('2d', { alpha: false });
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let width = 0;
let height = 0;
let targetX = 0;
let pointerX = 0;

function resize() {
  width = canvas.clientWidth;
  height = canvas.clientHeight;
  const scale = Math.min(2, devicePixelRatio || 1);
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  context.setTransform(scale, 0, 0, scale, 0, 0);
}

function phase(x, row, time) {
  return Math.sin(x * 9 - time + row / 10) * Math.cos(x * 3 + time / 3)
       + Math.sin(x * 14 - row / 12 + time / 2) * .33;
}

function draw(time) {
  context.fillStyle = '#081319';
  context.fillRect(0, 0, width, height);
  pointerX += (targetX - pointerX) * .035;
  const compact = width <= 760;
  const span = compact ? width : width * .66;
  const center = compact ? height * .16 : height * .41;
  const amplitude = Math.min(compact ? 54 : 145, height * .19);
  const start = -30;
  for (let row = 0; row < 37; row++) {
    const progress = row / 36;
    context.beginPath();
    for (let column = 0; column <= 90; column++) {
      const x = column / 90;
      const px = start + x * (span + 30);
      const offset = (progress - .5) * amplitude * 1.8;
      const py = center + offset + phase(x + pointerX * .09, row, time) * amplitude * (.35 + progress * .32);
      if (column === 0) context.moveTo(px, py);
      else context.lineTo(px, py);
    }
    context.lineWidth = row % 9 === 0 ? 1.3 : .7;
    context.strokeStyle = row % 9 === 0 ? '#55d6b5' : 'rgba(73,175,170,.28)';
    context.stroke();
  }
  context.fillStyle = '#c5f9dd';
  for (let point = 0; point < 21; point++) {
    const row = point * 7 % 37;
    const progress = row / 36;
    const x = (point * .147 + time * .047) % 1;
    const py = center + (progress - .5) * amplitude * 1.8
      + phase(x + pointerX * .09, row, time) * amplitude * (.35 + progress * .32);
    const px = start + x * (span + 30);
    context.fillRect(px, py, 3 + point % 3, 1.5);
  }
}

if (context) {
  resize();
  draw(0);
  const animate = (now) => {
    if (!reducedMotion.matches && !document.hidden) draw(now / 2400);
    requestAnimationFrame(animate);
  };
  window.addEventListener('resize', () => { resize(); draw(0); });
  window.addEventListener('pointermove', (event) => { targetX = event.clientX / width - .5; }, { passive: true });
  requestAnimationFrame(animate);
}
