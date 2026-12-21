import { AnimatePresence, motion } from 'framer-motion';
import {
  Activity,
  BookOpen,
  Bookmark,
  Check,
  ChevronDown,
  Clock,
  Database,
  EyeOff,
  Network,
  Radar,
  Terminal,
  FileCode2,
  Flame,
  KeyRound,
  Library,
  Lock,
  LogOut,
  MessageSquare,
  Moon,
  PanelLeftClose,
  Plus,
  ShieldCheck,
  Sparkles,
  Sun,
  Trash2,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Account, Domain, Mode, Session, ThemeName } from '../types';
import { relativeDay } from '../lib/format';
import { BrandMark } from '../components/BrandMark';

export type NavTab =
  | 'chat'
  | 'anomaly'
  | 'knowledge'
  | 'metrics'
  | 'dictionary'
  | 'my-requests'
  | 'admin-overview'
  | 'admin-schema'
  | 'admin-faq'
  | 'admin-clusters'
  | 'admin-lineage'
  | 'admin-sql'
  | 'admin-rbac'
  | 'admin-security'
  | 'admin-jobs';

interface Props {
  open: boolean;
  onClose: () => void;
  tab: NavTab;
  onTab: (tab: NavTab) => void;
  sessions: Session[];
  activeId: string;
  onSelectSession: (id: string) => void;
  onDeleteSession: (id: string) => void;
  onNewChat: () => void;
  mode: Mode;
  domain: Domain;
  onDomain: (d: Domain) => void;
  dbStatus: { ok: boolean; label: string };
  favoritesCount: number;
  pendingApprovals?: number;
  myPendingRequests?: number;
  account: Account;
  theme: ThemeName;
  onToggleTheme: () => void;
  onLogout: () => void;
  onTrialNotice?: (msg: string) => void;
}

const DOMAIN_OPTIONS: { id: Domain; title: string; sub: string }[] = [
  { id: 'live', title: '生产库 · MySQL', sub: '直连金融数仓实时计算与 SQL 审计' },
  { id: 'demo', title: '金融演示库 · 样本舱', sub: '信贷 / 理财 / 交易多维演示数据' },
];

const GOV_MENU_ITEMS: { id: NavTab; label: string; icon: typeof Activity; hasPendingBadge?: boolean }[] = [
  { id: 'admin-overview', label: '治理总览与评测', icon: Activity },
  { id: 'admin-schema', label: '字典与 YAML 热部署', icon: FileCode2 },
  { id: 'admin-clusters', label: '问题聚类与飞轮', icon: Radar },
  { id: 'admin-lineage', label: '血缘图谱与拓扑', icon: Network },
  { id: 'admin-sql', label: 'SQL 沙箱与 EXPLAIN', icon: Terminal },
  { id: 'admin-faq', label: 'FAQ 与反馈闭环', icon: Flame },
  { id: 'admin-rbac', label: '权限组与审批', icon: ShieldCheck, hasPendingBadge: true },
  { id: 'admin-security', label: '脱敏与安全审计', icon: EyeOff },
  { id: 'admin-jobs', label: '定时任务中心', icon: Clock },
];

export function Sidebar({
  open,
  onClose,
  tab,
  onTab,
  sessions,
  activeId,
  onSelectSession,
  onDeleteSession,
  onNewChat,
  mode,
  domain,
  onDomain,
  dbStatus,
  favoritesCount,
  pendingApprovals = 0,
  myPendingRequests = 0,
  account,
  theme,
  onToggleTheme,
  onLogout,
  onTrialNotice,
}: Props) {
  const [dsOpen, setDsOpen] = useState(false);
  // 非管理员默认收起中台治理分组，降低侧栏视觉噪音（点击仍可展开预览）
  const [govOpen, setGovOpen] = useState(() => mode === 'live' && account.role === 'admin');
  const dsWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!dsOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (dsWrapRef.current && !dsWrapRef.current.contains(e.target as Node)) {
        setDsOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDsOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [dsOpen]);

  const isAdmin = mode === 'live' && account.role === 'admin';
  const isGuest = mode === 'demo' || account.role === 'guest';

  const grouped = {
    today: sessions.filter((s) => relativeDay(s.updatedAt) === 'today'),
    week: sessions.filter((s) => relativeDay(s.updatedAt) === 'week'),
    earlier: sessions.filter((s) => relativeDay(s.updatedAt) === 'earlier'),
  };

  const activeSourceLabel =
    mode === 'demo'
      ? '金融演示库 · 在线'
      : domain === 'demo'
        ? '金融演示库 · 样本舱'
        : dbStatus.label;

  const roleLabel =
    account.role === 'admin'
      ? '超级管理员 · 全权限'
      : account.role === 'guest'
        ? '游客 · 只读试用'
        : account.branch
          ? `${account.branch} · ${account.role === 'analyst' ? '分析师' : '受限'}`
          : '只读试用 · 待分配权限';

  const initial = (account.username || '越').slice(0, 1).toUpperCase();

  const handleNav = (next: NavTab) => {
    setDsOpen(false);
    onTab(next);
    if (window.innerWidth <= 768) onClose();
  };

  return (
    <aside className={`sidebar ${open ? 'is-open' : 'is-collapsed'}`} aria-label="工作台导航">
      <div className="sidebar-inner">
        <div className="sb-head">
          <div className="sb-brand">
            <BrandMark size={28} />
            <div>
              <strong>越界问数</strong>
              <span>HANYUE INSIGHT</span>
            </div>
          </div>
          <button type="button" className="sb-icon-btn" onClick={onClose} title="收起侧边栏" aria-label="收起侧边栏">
            <PanelLeftClose size={17} />
          </button>
        </div>

        <button type="button" className="sb-new-btn" onClick={() => { handleNav('chat'); onNewChat(); }} title="新建空白问数会话">
          <Plus size={16} strokeWidth={2.2} />
          <span>新建问数</span>
        </button>

        {/* Data source status capsule */}
        <div className="ds-wrap" ref={dsWrapRef}>
          <button type="button" className="ds-capsule" onClick={() => setDsOpen((v) => !v)} aria-expanded={dsOpen}>
            <span className={`ds-dot ${mode === 'demo' || domain === 'demo' || dbStatus.ok ? 'ok' : 'warn'}`} />
            <Database size={13} className="ds-ico" />
            <span className="ds-name">{activeSourceLabel}</span>
            <ChevronDown size={13} className={`ds-caret ${dsOpen ? 'open' : ''}`} />
          </button>

          <AnimatePresence>
            {dsOpen && (
              <motion.div
                className="ds-menu"
                initial={{ opacity: 0, y: -6, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -6, scale: 0.98 }}
                transition={{ duration: 0.16 }}
              >
                {DOMAIN_OPTIONS.map((opt) => {
                  const disabled = mode === 'demo' && opt.id === 'live';
                  const selected = (mode === 'demo' ? 'demo' : domain) === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className={`ds-opt ${selected ? 'on' : ''}`}
                      disabled={disabled}
                      onClick={() => {
                        onDomain(opt.id);
                        setDsOpen(false);
                      }}
                    >
                      <div>
                        <strong>{opt.title}</strong>
                        <span>{disabled ? '需登录账号后直连生产库' : opt.sub}</span>
                      </div>
                      {selected && <Check size={14} />}
                    </button>
                  );
                })}
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        <div className="sb-scroll">
        {/* Navigation links */}
        <nav className="sb-nav" aria-label="功能区">
          <button type="button" className={`sb-nav-item ${tab === 'chat' ? 'on' : ''}`} onClick={() => handleNav('chat')}>
            <Sparkles size={15} />
            <span>智能问数</span>
          </button>
          <button type="button" className={`sb-nav-item ${tab === 'anomaly' ? 'on' : ''}`} onClick={() => handleNav('anomaly')}>
            <Radar size={15} />
            <span>✦ 异动归因</span>
            <em className="sb-badge rag">Agent</em>
          </button>
          <button type="button" className={`sb-nav-item ${tab === 'knowledge' ? 'on' : ''}`} onClick={() => handleNav('knowledge')}>
            <Library size={15} />
            <span>金融智库 · 知识库</span>
            <em className="sb-badge rag">RAG</em>
          </button>
          <button type="button" className={`sb-nav-item ${tab === 'metrics' ? 'on' : ''}`} onClick={() => handleNav('metrics')}>
            <Bookmark size={15} />
            <span>金融指标与收藏</span>
            {favoritesCount > 0 && <em className="sb-badge">{favoritesCount}</em>}
          </button>
          <button type="button" className={`sb-nav-item ${tab === 'dictionary' ? 'on' : ''}`} onClick={() => handleNav('dictionary')}>
            <BookOpen size={15} />
            <span>数据字典</span>
          </button>

          {!isAdmin && !isGuest && (
            <button type="button" className={`sb-nav-item ${tab === 'my-requests' ? 'on' : ''}`} onClick={() => handleNav('my-requests')}>
              <KeyRound size={15} />
              <span>我的权限申请</span>
              {myPendingRequests > 0 && <em className="sb-badge warn">{myPendingRequests}</em>}
            </button>
          )}
        </nav>

        {/* Middle-Platform Governance Navigation (Full 9 modules visible; locked in Guest/Trial mode) */}
        <div className={`sb-gov-box ${!isAdmin ? 'is-locked-group' : ''}`}>
          <button
            type="button"
            className="sb-gov-toggle"
            onClick={() => setGovOpen((v) => !v)}
            aria-expanded={govOpen}
          >
            <span>中台治理</span>
            <span className="sb-gov-right">
              {isAdmin ? (
                pendingApprovals > 0 && <em className="sb-badge warn">{pendingApprovals}</em>
              ) : (
                <em className="sb-gov-lock-pill" title="以下 9 项中台治理功能仅向系统管理员开放">
                  <Lock size={10} /> 仅管理员
                </em>
              )}
              <ChevronDown size={13} className={govOpen ? 'open' : ''} />
            </span>
          </button>

          {govOpen && (
            <nav className="sb-nav sb-gov-nav" aria-label="中台治理菜单">
              {GOV_MENU_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = tab === item.id;
                if (isAdmin) {
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={`sb-nav-item ${active ? 'on' : ''}`}
                      onClick={() => handleNav(item.id)}
                    >
                      <Icon size={14} />
                      <span>{item.label}</span>
                      {item.hasPendingBadge && pendingApprovals > 0 && (
                        <em className="sb-badge warn">{pendingApprovals}</em>
                      )}
                    </button>
                  );
                }
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`sb-nav-item locked ${active ? 'on-locked' : ''}`}
                    aria-disabled="true"
                    title={`${item.label}（仅系统管理员可用 · 点击查看功能说明）`}
                    onClick={() => {
                      handleNav(item.id);
                      onTrialNotice?.(
                        `「${item.label}」为管理员专属中台功能，当前${isGuest ? '游客只读试用' : '普通试用账号'}不可操作。`,
                      );
                    }}
                  >
                    <Icon size={14} />
                    <span>{item.label}</span>
                    <Lock size={11} className="sb-lock-ico" aria-hidden="true" />
                  </button>
                );
              })}
            </nav>
          )}
        </div>

        {/* History sessions */}
        <div className="sb-history">
          {(['today', 'week', 'earlier'] as const).map((bucket) => {
            const list = grouped[bucket];
            if (!list.length) return null;
            const title = bucket === 'today' ? '今天' : bucket === 'week' ? '近 7 天' : '更早';
            return (
              <div key={bucket} className="sb-group">
                <div className="sb-group-title">{title}</div>
                {list.map((session) => (
                  <div key={session.id} className={`sb-session ${tab === 'chat' && session.id === activeId ? 'on' : ''}`}>
                    <button
                      type="button"
                      className="sb-session-btn"
                      onClick={() => {
                        onTab('chat');
                        onSelectSession(session.id);
                      }}
                      title={session.title}
                    >
                      <MessageSquare size={13} />
                      <span>{session.title}</span>
                    </button>
                    <button
                      type="button"
                      className="sb-session-del"
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteSession(session.id);
                      }}
                      aria-label="删除会话"
                      title="删除会话"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
              </div>
            );
          })}
        </div>

        </div>

        {/* Bottom user card */}
        <div className="sb-foot">
          <div className="user-card">
            <div className={`user-avatar ${isAdmin ? 'is-admin' : ''}`} aria-hidden="true">
              {initial}
            </div>
            <div className="user-info">
              <strong>{account.username}</strong>
              <span>{roleLabel}</span>
            </div>
            <div className="user-actions">
              <button
                type="button"
                className="sb-icon-btn"
                onClick={onToggleTheme}
                title={theme === 'light' ? '切换静谧深空灰' : '切换珍珠浅色模式'}
                aria-label="切换主题"
              >
                {theme === 'light' ? <Moon size={15} /> : <Sun size={15} />}
              </button>
              <button
                type="button"
                className="sb-icon-btn"
                onClick={onLogout}
                title={mode === 'demo' ? '返回登录入口' : '退出登录'}
                aria-label="退出"
              >
                <LogOut size={15} />
              </button>
            </div>
          </div>
        </div>
      </div>
    </aside>
  );
}
