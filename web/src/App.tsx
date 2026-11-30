import { AnimatePresence, motion } from 'framer-motion';
import { useEffect, useState } from 'react';
import { api } from './api';
import { AuthPage } from './auth/AuthPage';
import type { Account, Mode } from './types';
import { Workspace } from './workspace/Workspace';

interface SessionState {
  account: Account;
  mode: Mode;
}

export function App() {
  const [session, setSession] = useState<SessionState | null>(() => {
    const params = new URLSearchParams(location.search);
    if (params.get('mode') === 'demo') {
      return { account: { username: '游客', role: 'guest', branch: null }, mode: 'demo' };
    }
    return null;
  });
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
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.35 }}
        >
          <Workspace account={session.account} mode={session.mode} onLogout={handleLogout} />
        </motion.div>
      ) : (
        <motion.div
          key="auth"
          className="page-shell"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0, scale: 1.03 }}
          transition={{ duration: 0.42, ease: [0.22, 1, 0.36, 1] }}
        >
          <AuthPage onAuthed={handleAuthed} />
        </motion.div>
      )}
    </AnimatePresence>
  );
}
