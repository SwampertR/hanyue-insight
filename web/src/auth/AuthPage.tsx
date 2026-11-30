import { AnimatePresence, LayoutGroup, motion } from 'framer-motion';
import { ArrowRight, Eye, EyeOff, KeyRound, Lock, RefreshCw, ShieldCheck, Sparkles, User } from 'lucide-react';
import { type FormEvent, type PointerEvent as ReactPointerEvent, useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api, type Challenge } from '../api';
import type { Account, Mode } from '../types';
import { sleep } from '../lib/format';
import { Starfield } from './Starfield';
import { Telemetry, Ticker } from './Telemetry';
import { VerifyOverlay } from './VerifyOverlay';
import { BrandMark } from '../components/BrandMark';

type Intent = 'login' | 'register';
type Phase = 'idle' | 'verifying' | 'granted';

const EASE = [0.22, 1, 0.36, 1] as const;
const USERNAME_RE = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;

interface Props {
  onAuthed: (account: Account, mode: Mode) => void;
}

export function AuthPage({ onAuthed }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<Starfield | null>(null);
  const [intent, setIntent] = useState<Intent>(() => (location.pathname === '/register' ? 'register' : 'login'));
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [code, setCode] = useState('');
  const [reveal, setReveal] = useState(false);
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  const [loadingChallenge, setLoadingChallenge] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error: boolean } | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [step, setStep] = useState(0);
  const [demo, setDemo] = useState(false);
  const [existing, setExisting] = useState<Account | null>(null);

  // canvas engine lifecycle
  useEffect(() => {
    if (!canvasRef.current) return;
    let field: Starfield | null = null;
    try {
      field = new Starfield(canvasRef.current);
      field.start();
      fieldRef.current = field;
    } catch {
      /* canvas unsupported – static background remains */
    }
    return () => field?.stop();
  }, []);

  // HUD crosshair / coordinates follow the pointer via CSS vars (no React re-render)
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let frame = 0;
    const move = (e: PointerEvent) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        root.style.setProperty('--px', e.clientX + 'px');
        root.style.setProperty('--py', e.clientY + 'px');
        const x = root.querySelector<HTMLElement>('[data-coord-x]');
        const y = root.querySelector<HTMLElement>('[data-coord-y]');
        if (x) x.textContent = String(Math.round(e.clientX)).padStart(4, '0');
        if (y) y.textContent = String(Math.round(e.clientY)).padStart(4, '0');
      });
    };
    window.addEventListener('pointermove', move, { passive: true });
    return () => {
      window.removeEventListener('pointermove', move);
      cancelAnimationFrame(frame);
    };
  }, []);

  const loadChallenge = useCallback(async () => {
    setLoadingChallenge(true);
    setCode('');
    try {
      const next = await api.challenge();
      if (typeof next.id !== 'string' || !next.image?.startsWith('data:image/png;base64,')) throw new ApiError('验证码暂时无法加载，请点击刷新重试。');
      setChallenge(next);
    } catch (error) {
      setChallenge(null);
      setFeedback({ text: (error as Error).message, error: true });
    } finally {
      setLoadingChallenge(false);
    }
  }, []);

  useEffect(() => {
    loadChallenge();
    api.me().then(setExisting).catch(() => setExisting(null));
  }, [loadChallenge]);

  // keep URL in sync with the segmented control
  useEffect(() => {
    const sync = () => setIntent(location.pathname === '/register' ? 'register' : 'login');
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);

  const switchIntent = (next: Intent) => {
    if (next === intent || phase !== 'idle') return;
    setIntent(next);
    setFeedback(null);
    history.pushState(null, '', next === 'register' ? '/register' : '/login');
  };

  const sequence = async (task: () => Promise<Account>, mode: Mode) => {
    setPhase('verifying');
    setStep(0);
    const t1 = setTimeout(() => setStep(1), 520);
    const t2 = setTimeout(() => setStep(2), 1050);
    try {
      const [account] = await Promise.all([task(), sleep(1500)]);
      clearTimeout(t1);
      clearTimeout(t2);
      setStep(3);
      setPhase('granted');
      await sleep(620);
      fieldRef.current?.setWarp(true);
      await sleep(420);
      onAuthed(account, mode);
    } catch (error) {
      clearTimeout(t1);
      clearTimeout(t2);
      setPhase('idle');
      setFeedback({ text: (error as Error).message || '验证失败，请重试。', error: true });
      loadChallenge();
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (phase !== 'idle') return;
    const register = intent === 'register';
    const name = username.trim();
    if (!USERNAME_RE.test(name)) return setFeedback({ text: '账号需 4–32 位，以英文字母开头，可含数字与下划线。', error: true });
    if (password.length < 6) return setFeedback({ text: '密码至少 6 个字符。', error: true });
    if (register && password !== confirm) return setFeedback({ text: '两次输入的密码不一致。', error: true });
    if (!challenge) return setFeedback({ text: '验证码未加载，请点击图片刷新。', error: true });
    if (!/^[A-Za-z0-9]{4}$/.test(code)) return setFeedback({ text: '请输入 4 位图形验证码。', error: true });
    setFeedback(null);
    setDemo(false);
    sequence(async () => {
      const body = { username: name, password, code, challenge_id: challenge.id, ...(register ? { confirm_password: confirm } : {}) };
      await (register ? api.register(body) : api.login(body));
      return api.me();
    }, 'live');
  };

  const enterDemo = () => {
    if (phase !== 'idle') return;
    setFeedback(null);
    setDemo(true);
    sequence(async () => ({ username: '游客', role: 'guest', branch: null }), 'demo');
  };

  const continueExisting = () => {
    if (!existing || phase !== 'idle') return;
    setDemo(false);
    sequence(async () => existing, 'live');
  };

  const onCardMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    e.currentTarget.style.setProperty('--mx', `${e.clientX - rect.left}px`);
    e.currentTarget.style.setProperty('--my', `${e.clientY - rect.top}px`);
  };

  const register = intent === 'register';
  const busy = phase !== 'idle';

  return (
    <div className="auth" ref={rootRef}>
      <div className="auth-aurora" aria-hidden="true">
        <i className="a1" />
        <i className="a2" />
        <i className="a3" />
      </div>
      <canvas ref={canvasRef} className="auth-canvas" aria-hidden="true" />
      <div className="auth-scan" aria-hidden="true" />
      <div className="auth-grain" aria-hidden="true" />
      <div className="auth-hud" aria-hidden="true">
        <span className="hud-corner tl" />
        <span className="hud-corner tr" />
        <span className="hud-corner bl" />
        <span className="hud-corner br" />
        <span className="hud-ruler top" />
        <span className="hud-ruler left" />
        <span className="hud-cross-x" />
        <span className="hud-cross-y" />
        <span className="hud-coord">
          X <b data-coord-x>0000</b> · Y <b data-coord-y>0000</b>
        </span>
      </div>

      <header className="auth-top">
        <div className="auth-brand">
          <BrandMark size={30} animated />
          <span>越界问数</span>
          <em>HANYUE · INSIGHT ENGINE</em>
        </div>
        <div className="auth-top-meta">
          <span className="dot-live" />
          <span>全链路加密 · TLS 1.3</span>
        </div>
      </header>

      <main className="auth-stage">
        <motion.section
          className="auth-hero"
          initial={{ opacity: 0, y: 24 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 1.1, ease: EASE, delay: 0.15 }}
        >
          <div className="hero-eyebrow">
            <span className="eyebrow-line" />
            AI 金融业务智能问数平台 · v4.2
          </div>
          <h1 className="hero-title">
            <span className="hero-title-line">越见每一比特</span>
            <span className="hero-title-line accent">金融真相</span>
          </h1>
          <p className="hero-copy">
            用一句自然语言驱动金融业务数仓，覆盖客户、交易、理财、信贷、风控与催收。语义解析、只读 SQL 审计与可视化洞察，在
            <b> 2 秒</b>内一次完成。
          </p>
          <Telemetry />
        </motion.section>

        <motion.section
          className="auth-panel"
          initial={{ opacity: 0, y: 30, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ duration: 1, ease: EASE, delay: 0.35 }}
        >
          <div className="glass" onPointerMove={onCardMove}>
            <div className="glass-sheen" aria-hidden="true" />
            <div className="glass-head">
              <span className="mono-tag">SECURE ACCESS · NODE 07</span>
              <AnimatePresence mode="wait" initial={false}>
                <motion.div
                  key={intent}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -8 }}
                  transition={{ duration: 0.28, ease: EASE }}
                >
                  <h2>{register ? '创建越界账号' : existing ? `欢迎回来，${existing.username}` : '欢迎回来'}</h2>
                  <p>{register ? '注册后即可接入金融业务数据引擎' : '登录以连接金融业务数据引擎'}</p>
                </motion.div>
              </AnimatePresence>
            </div>

            <LayoutGroup>
              <div className="segment" role="tablist" aria-label="账号操作">
                {(['login', 'register'] as Intent[]).map((key) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={intent === key}
                    className={intent === key ? 'on' : ''}
                    onClick={() => switchIntent(key)}
                    disabled={busy}
                  >
                    {intent === key && (
                      <motion.span layoutId="seg-pill" className="segment-pill" transition={{ type: 'spring', stiffness: 520, damping: 38 }} />
                    )}
                    <span className="segment-label">{key === 'login' ? '登录' : '注册'}</span>
                  </button>
                ))}
              </div>
            </LayoutGroup>

            <AnimatePresence initial={false}>
              {existing && !register && (
                <motion.button
                  type="button"
                  className="existing"
                  onClick={continueExisting}
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  exit={{ opacity: 0, height: 0 }}
                  transition={{ duration: 0.35, ease: EASE }}
                >
                  <span className="dot-live" />
                  <span>
                    已登录 <b>{existing.username}</b>，直接进入工作台
                  </span>
                  <ArrowRight size={14} />
                </motion.button>
              )}
            </AnimatePresence>

            <motion.form layout transition={{ duration: 0.42, ease: EASE }} className="auth-form" onSubmit={submit} noValidate>
              <Field icon={<User size={16} />} label="账号">
                <input
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="字母开头，4–32 位"
                  maxLength={32}
                  disabled={busy}
                  aria-label="账号"
                />
              </Field>
              <Field
                icon={<Lock size={16} />}
                label="密码"
                trailing={
                  <button type="button" className="field-icon-btn" onClick={() => setReveal((v) => !v)} aria-label={reveal ? '隐藏密码' : '显示密码'}>
                    {reveal ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                }
              >
                <input
                  type={reveal ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete={register ? 'new-password' : 'current-password'}
                  placeholder={register ? '至少 6 个字符' : '请输入密码'}
                  maxLength={128}
                  disabled={busy}
                  aria-label="密码"
                />
              </Field>
              <AnimatePresence initial={false}>
                {register && (
                  <motion.div
                    key="confirm"
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    exit={{ opacity: 0, height: 0 }}
                    transition={{ duration: 0.38, ease: EASE }}
                    style={{ overflow: 'hidden' }}
                  >
                    <Field icon={<KeyRound size={16} />} label="确认密码">
                      <input
                        type={reveal ? 'text' : 'password'}
                        value={confirm}
                        onChange={(e) => setConfirm(e.target.value)}
                        autoComplete="new-password"
                        placeholder="请再次输入密码"
                        maxLength={128}
                        disabled={busy}
                        aria-label="确认密码"
                      />
                    </Field>
                  </motion.div>
                )}
              </AnimatePresence>
              <div className="captcha-row">
                <Field icon={<ShieldCheck size={16} />} label="验证码">
                  <input
                    value={code}
                    onChange={(e) => setCode(e.target.value.replace(/[^A-Za-z0-9]/g, '').toUpperCase())}
                    autoComplete="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                    placeholder="4 位字符"
                    maxLength={4}
                    disabled={busy}
                    aria-label="图形验证码"
                  />
                </Field>
                <div className="captcha-box">
                  <button
                    type="button"
                    className={'captcha' + (loadingChallenge ? ' loading' : '')}
                    onClick={() => {
                      setFeedback(null);
                      loadChallenge();
                    }}
                    disabled={busy || loadingChallenge}
                    aria-label="点击图片刷新验证码"
                    title="看不清？点击图片刷新"
                  >
                    {challenge && <img src={challenge.image} alt="图形验证码" width={148} height={48} />}
                  </button>
                  <button
                    type="button"
                    className={'captcha-refresh-btn' + (loadingChallenge ? ' loading' : '')}
                    onClick={() => {
                      setFeedback(null);
                      loadChallenge();
                    }}
                    disabled={busy || loadingChallenge}
                    aria-label="刷新图形验证码"
                    title="换一张验证码"
                  >
                    <RefreshCw size={15} />
                  </button>
                </div>
              </div>

              <div className="feedback" role="status" aria-live="polite">
                <AnimatePresence mode="wait">
                  {feedback && (
                    <motion.p
                      key={feedback.text}
                      className={feedback.error ? 'error' : ''}
                      initial={{ opacity: 0, y: -4 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0 }}
                      transition={{ duration: 0.2 }}
                    >
                      {feedback.text}
                    </motion.p>
                  )}
                </AnimatePresence>
              </div>

              <motion.button type="submit" className="cta" whileTap={{ scale: 0.985 }} disabled={busy}>
                <span className="cta-shimmer" aria-hidden="true" />
                <span>{register ? '创建账号并进入' : '进入问数工作台'}</span>
                <ArrowRight size={17} className="cta-arrow" />
              </motion.button>
            </motion.form>

            <div className="divider">
              <span>或</span>
            </div>
            <button type="button" className="ghost" onClick={enterDemo} disabled={busy}>
              <Sparkles size={15} />
              访客演示 · 无需账号，立即体验
            </button>
          </div>
          <p className="auth-legal">会话 8 小时自动失效 · 密码经 scrypt 加盐存储 · 查询全程可溯源</p>
        </motion.section>
      </main>

      <Ticker />

      <AnimatePresence>{busy && <VerifyOverlay step={step} granted={phase === 'granted'} demo={demo} />}</AnimatePresence>
    </div>
  );
}

function Field({ icon, label, trailing, children }: { icon: React.ReactNode; label: string; trailing?: React.ReactNode; children: React.ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      <span className="field-box">
        <span className="field-icon">{icon}</span>
        {children}
        {trailing}
        <span className="field-energy" aria-hidden="true" />
      </span>
    </label>
  );
}
