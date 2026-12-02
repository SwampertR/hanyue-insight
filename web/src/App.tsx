import { AnimatePresence, motion } from 'framer-motion';
import { Suspense, lazy, useEffect, useState } from 'react';
import { api } from './api';
import { AuthPage } from './auth/AuthPage';
import type { Account, Mode } from './types';
import { OB_EASE, useReducedMotionSafe } from './ui/motion';

// 懒加载主工作台（含 ECharts 与管理员中台），大幅缩短登录页首屏白屏时间
const Workspace = lazy(() => import('./workspace/Workspace').then((m) => ({ default: m.Workspace })));

interface SessionState {
  account: Account;
  mode: Mode;
}

const GUEST_SESSION: SessionState = {
  account: { username: '游客', role: 'guest', branch: null },
  mode: 'demo',
};

function readInitialSession(): SessionState | null {
  const params = new URLSearchParams(location.search);
  if (params.get('mode') === 'demo') return GUEST_SESSION;
  return null;
}

export function App() {
  const reducedMotion = useReducedMotionSafe();
  const [session, setSession] = useState<SessionState | null>(readInitialSession);
  const [booting, setBooting] = useState(() => location.pathname === '/workspace');

  // If landing directly on /workspace, hydrate real account via /api/auth/me
  useEffect(() => {
    if (location.pathname !== '/workspace') return;
    let active = true;
    api
      .me()
      .then((account) => {
        if (active) setSession({ account, mode: 'live' });
      })
      .catch(() => {
        if (active) {
          history.replaceState(null, '', '/login');
          setSession(null);
        }
      })
      .finally(() => {
        if (active) setBooting(false);
      });
    return () => {
      active = false;
    };
  }, []);

  // 监听浏览器前进/后退，保持 URL 与会话视图一致
  useEffect(() => {
    let active = true;
    const onPopState = () => {
      const params = new URLSearchParams(location.search);
      if (params.get('mode') === 'demo') {
        setSession(GUEST_SESSION);
        return;
      }
      if (location.pathname === '/workspace') {
        setBooting(true);
        api
          .me()
          .then((account) => {
            if (active) setSession({ account, mode: 'live' });
          })
          .catch(() => {
            if (active) {
              history.replaceState(null, '', '/login');
              setSession(null);
            }
          })
          .finally(() => {
            if (active) setBooting(false);
          });
        return;
      }
      setSession(null);
    };
    window.addEventListener('popstate', onPopState);
    return () => {
      active = false;
      window.removeEventListener('popstate', onPopState);
    };
  }, []);

  const handleAuthed = (account: Account, mode: Mode) => {
    setSession({ account, mode });
    if (mode === 'live') {
      history.pushState(null, '', '/workspace');
    } else {
      history.pushState(null, '', '/?mode=demo');
    }
  };

  const handleLogout = async () => {
    if (session?.mode === 'live') {
      await api.logout().catch(() => {});
    }
    setSession(null);
    history.pushState(null, '', '/login');
  };

  if (booting) {
    return (
      <div className="boot-screen" aria-busy="true">
        <span className="boot-spinner" />
      </div>
    );
  }

  return (
    <AnimatePresence mode="wait">
      {session ? (
        <motion.div
          key="workspace"
          className="page-shell"
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96, filter: 'blur(8px)' }}
          animate={
            reducedMotion
              ? { opacity: 1 }
              : { opacity: 1, scale: 1, filter: 'blur(0px)', transitionEnd: { filter: 'none', transform: 'none' } }
          }
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.98 }}
          transition={{ duration: reducedMotion ? 0.2 : 0.68, ease: OB_EASE }}
        >
          <Suspense
            fallback={
              <div className="boot-screen" aria-busy="true">
                <span className="boot-spinner" />
              </div>
            }
          >
            <Workspace account={session.account} mode={session.mode} onLogout={handleLogout} />
          </Suspense>
        </motion.div>
      ) : (
        <motion.div
          key="auth"
          className="page-shell"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={
            reducedMotion
              ? { opacity: 0 }
              : { opacity: 0, scale: 1.04, filter: 'blur(6px)' }
          }
          transition={{ duration: reducedMotion ? 0.18 : 0.42, ease: OB_EASE }}
        >
          <AuthPage onAuthed={handleAuthed} />
        </motion.div>
      )}
    </AnimatePresence>
  );
}
