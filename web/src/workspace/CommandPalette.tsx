import { AnimatePresence, motion } from 'framer-motion';
import {
  Activity,
  ArrowRight,
  BookOpen,
  Bookmark,
  Clock,
  Command,
  Database,
  EyeOff,
  FileCode2,
  Flame,
  KeyRound,
  Library,
  Maximize2,
  Minimize2,
  Moon,
  Network,
  Plus,
  Radar,
  Search,
  ShieldCheck,
  Sparkles,
  Sun,
  Terminal,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { DEMO_SCENARIOS } from '../data/demo';
import type { Account, Domain, GovFaqItem, Mode, ThemeName } from '../types';
import { OB_SPRING, useReducedMotionSafe } from '../ui/motion';
import type { NavTab } from './Sidebar';

interface Props {
  open: boolean;
  onClose: () => void;
  account: Account;
  mode: Mode;
  domain: Domain;
  theme: ThemeName;
  focusMode: boolean;
  hotFaqs: GovFaqItem[];
  onNewChat: () => void;
  onTab: (tab: NavTab) => void;
  onDomain: (d: Domain) => void;
  onAsk: (question: string) => void;
  onToggleTheme: () => void;
  onToggleFocus: () => void;
}

interface PaletteAction {
  id: string;
  group: '会话' | '页面' | '数据源' | '高频问数' | '外观';
  title: string;
  subtitle?: string;
  badge?: string;
  keywords: string;
  icon: typeof Sparkles;
  gold?: boolean;
  active?: boolean;
  run: () => void;
}

const GROUP_ORDER: PaletteAction['group'][] = ['会话', '页面', '数据源', '高频问数', '外观'];

export function CommandPalette({
  open,
  onClose,
  account,
  mode,
  domain,
  theme,
  focusMode,
  hotFaqs,
  onNewChat,
  onTab,
  onDomain,
  onAsk,
  onToggleTheme,
  onToggleFocus,
}: Props) {
  const reducedMotion = useReducedMotionSafe();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const isAdmin = mode === 'live' && account.role === 'admin';
  const isGuest = mode === 'demo' || account.role === 'guest';

  const allActions = useMemo<PaletteAction[]>(() => {
    const items: PaletteAction[] = [
      {
        id: 'session-new',
        group: '会话',
        title: '新建问数会话',
        subtitle: '回到 AI 金融指挥大厅，开启空白洞察线程',
        badge: '置顶',
        keywords: 'new chat 新建 会话 问数 清空',
        icon: Plus,
        gold: true,
        run: onNewChat,
      },
      {
        id: 'nav-chat',
        group: '页面',
        title: '智能问数工作台',
        subtitle: '自然语言金融问数 · 语义编译与交互投研简报',
        keywords: 'chat 智能问数 首页 对话 工作台',
        icon: Sparkles,
        run: () => onTab('chat'),
      },
      {
        id: 'nav-knowledge',
        group: '页面',
        title: '金融智库 · 知识库 (RAG)',
        subtitle: '政策文档向量检索、引用溯源与知识图谱',
        badge: 'RAG',
        keywords: 'rag knowledge 知识库 智库 文档 研报',
        icon: Library,
        run: () => onTab('knowledge'),
      },
      {
        id: 'nav-metrics',
        group: '页面',
        title: '金融指标与收藏',
        subtitle: '查看核心口径指标目录与已收藏高频查询',
        keywords: 'metrics 指标 收藏 目录 口径',
        icon: Bookmark,
        run: () => onTab('metrics'),
      },
      {
        id: 'nav-dictionary',
        group: '页面',
        title: '金融数据字典',
        subtitle: '浏览数仓表结构、字段注释与表级权限申请',
        keywords: 'dictionary 数据字典 表 字段 schema',
        icon: BookOpen,
        run: () => onTab('dictionary'),
      },
    ];

    // 权限过滤与 Sidebar.tsx 保持严格一致
    if (!isAdmin && !isGuest) {
      items.push({
        id: 'nav-my-requests',
        group: '页面',
        title: '我的权限申请',
        subtitle: '追踪已提交的表级、分行或角色权限审批进度',
        keywords: 'requests 权限 申请 审批',
        icon: KeyRound,
        run: () => onTab('my-requests'),
      });
    }

    if (isAdmin) {
      items.push(
        {
          id: 'nav-admin-overview',
          group: '页面',
          title: '中台治理 · 总览与 SQL 评测',
          subtitle: 'SQL 准确率趋势与 12 条银行基准集回归评测',
          badge: '治理',
          keywords: 'admin overview 治理 总览 评测',
          icon: Activity,
          gold: true,
          run: () => onTab('admin-overview'),
        },
        {
          id: 'nav-admin-schema',
          group: '页面',
          title: '中台治理 · 字典与 YAML 热部署',
          subtitle: 'MySQL 元数据扫描、YAML 校验热发与版本 Diff 回滚',
          badge: '治理',
          keywords: 'admin schema yaml 热部署 字典 回滚 diff',
          icon: FileCode2,
          run: () => onTab('admin-schema'),
        },
        {
          id: 'nav-admin-clusters',
          group: '页面',
          title: '中台治理 · 问题聚类与飞轮',
          subtitle: '语义聚类热度、知识缺口识别与自愈飞轮',
          badge: '治理',
          keywords: 'admin clusters 聚类 飞轮 缺口',
          icon: Radar,
          run: () => onTab('admin-clusters'),
        },
        {
          id: 'nav-admin-lineage',
          group: '页面',
          title: '中台治理 · 血缘图谱与拓扑',
          subtitle: '277 条真实外键与语义指标交互星图',
          badge: '治理',
          keywords: 'admin lineage 血缘 图谱 拓扑 外键',
          icon: Network,
          run: () => onTab('admin-lineage'),
        },
        {
          id: 'nav-admin-sql',
          group: '页面',
          title: '中台治理 · SQL 沙箱与 EXPLAIN',
          subtitle: '只读 SQL 执行沙箱与性能诊断评分',
          badge: '治理',
          keywords: 'admin sql 沙箱 explain 诊断',
          icon: Terminal,
          run: () => onTab('admin-sql'),
        },
        {
          id: 'nav-admin-faq',
          group: '页面',
          title: '中台治理 · FAQ 与反馈闭环',
          subtitle: '高频推荐维护与用户差评归因处理',
          badge: '治理',
          keywords: 'admin faq 反馈 闭环 热门',
          icon: Flame,
          run: () => onTab('admin-faq'),
        },
        {
          id: 'nav-admin-rbac',
          group: '页面',
          title: '中台治理 · 权限组与审批',
          subtitle: 'RBAC 权限组配置、分行隔离与工单审批',
          badge: '治理',
          keywords: 'admin rbac 权限 审批 分行',
          icon: ShieldCheck,
          run: () => onTab('admin-rbac'),
        },
        {
          id: 'nav-admin-security',
          group: '页面',
          title: '中台治理 · 脱敏与安全审计',
          subtitle: 'PII 动态脱敏模拟器与全链路不可篡改审计',
          badge: '治理',
          keywords: 'admin security 脱敏 安全 审计 pii',
          icon: EyeOff,
          run: () => onTab('admin-security'),
        },
        {
          id: 'nav-admin-jobs',
          group: '页面',
          title: '中台治理 · 定时任务中心',
          subtitle: '后台巡检任务调度、手动触发与执行记录',
          badge: '治理',
          keywords: 'admin jobs 定时 任务 巡检 调度',
          icon: Clock,
          run: () => onTab('admin-jobs'),
        },
      );
    }

    // 数据源切换：仅 live 登录模式可用
    if (mode === 'live') {
      items.push(
        {
          id: 'ds-live',
          group: '数据源',
          title: '切换数据源 · 生产库 MySQL',
          subtitle: '直连金融数仓实时计算与全链路 SQL 审计',
          badge: domain === 'live' ? '当前' : undefined,
          active: domain === 'live',
          keywords: 'mysql live 生产库 数据源 实时',
          icon: Database,
          run: () => onDomain('live'),
        },
        {
          id: 'ds-demo',
          group: '数据源',
          title: '切换数据源 · 金融演示样本舱',
          subtitle: '内置信贷、理财、交易与催收多维示范案例',
          badge: domain === 'demo' ? '当前' : undefined,
          active: domain === 'demo',
          keywords: 'demo 演示 样本舱 数据源 试用',
          icon: Database,
          run: () => onDomain('demo'),
        },
      );
    }

    // 高频金融问数（DEMO_SCENARIOS + hotFaqs 去重）
    const seenQ = new Set<string>();
    for (const sc of DEMO_SCENARIOS) {
      seenQ.add(sc.question);
      items.push({
        id: `ask-demo-${sc.id}`,
        group: '高频问数',
        title: sc.question,
        subtitle: `${sc.tag} · ${sc.meta}`,
        badge: sc.tag,
        keywords: `ask 问数 ${sc.tag} ${sc.question} ${sc.meta}`,
        icon: Sparkles,
        run: () => onAsk(sc.question),
      });
    }
    for (const faq of hotFaqs) {
      if (seenQ.has(faq.question)) continue;
      seenQ.add(faq.question);
      if (seenQ.size > 10) break;
      items.push({
        id: `ask-faq-${faq.id}-${faq.question}`,
        group: '高频问数',
        title: faq.question,
        subtitle: faq.category ? `${faq.category} · 热门 FAQ` : '热门金融问数 FAQ',
        badge: faq.hit_count > 0 ? `${faq.hit_count} 次` : 'FAQ',
        keywords: `faq 问数 ${faq.category || ''} ${faq.question}`,
        icon: Flame,
        run: () => onAsk(faq.question),
      });
    }

    // 外观与视图
    items.push(
      {
        id: 'ui-theme',
        group: '外观',
        title: theme === 'dark' ? '切换至珍珠白亮色主题' : '切换至黑曜石暗色旗舰主题',
        subtitle: `当前主题：${theme === 'dark' ? '深空黑曜石（默认旗舰）' : '珍珠白（高对比日间）'}`,
        keywords: 'theme 主题 暗色 亮色 黑曜石 珍珠白 dark light',
        icon: theme === 'dark' ? Sun : Moon,
        run: onToggleTheme,
      },
      {
        id: 'ui-focus',
        group: '外观',
        title: focusMode ? '退出专注分析模式' : '进入专注分析模式',
        subtitle: focusMode ? '恢复侧边栏与标准顶栏视图' : '收起侧边栏并弱化顶栏，沉浸式大屏阅读投研简报',
        badge: focusMode ? '已开启' : undefined,
        active: focusMode,
        keywords: 'focus 专注 模式 全屏 沉浸 侧边栏',
        icon: focusMode ? Minimize2 : Maximize2,
        run: onToggleFocus,
      },
    );

    return items;
  }, [
    domain,
    focusMode,
    hotFaqs,
    isAdmin,
    isGuest,
    mode,
    onAsk,
    onDomain,
    onNewChat,
    onTab,
    onToggleFocus,
    onToggleTheme,
    theme,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allActions;
    return allActions.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        (item.subtitle && item.subtitle.toLowerCase().includes(q)) ||
        item.group.toLowerCase().includes(q) ||
        item.keywords.toLowerCase().includes(q),
    );
  }, [allActions, query]);

  const grouped = useMemo(() => {
    const map = new Map<PaletteAction['group'], { item: PaletteAction; flatIndex: number }[]>();
    filtered.forEach((item, idx) => {
      const arr = map.get(item.group) ?? [];
      arr.push({ item, flatIndex: idx });
      map.set(item.group, arr);
    });
    return GROUP_ORDER.filter((g) => map.has(g)).map((g) => ({
      group: g,
      entries: map.get(g)!,
    }));
  }, [filtered]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
    const id = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(id);
  }, [open]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open]);

  const execute = (action: PaletteAction) => {
    onClose();
    action.run();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filtered.length > 0) setActiveIndex((i) => (i + 1) % filtered.length);
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filtered.length > 0) setActiveIndex((i) => (i - 1 + filtered.length) % filtered.length);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const target = filtered[activeIndex];
      if (target) execute(target);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="cmd-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reducedMotion ? 0.12 : 0.2 }}
          onClick={onClose}
          role="dialog"
          aria-modal="true"
          aria-label="越界问数全局指挥舱"
        >
          <motion.div
            className="cmd-panel ob-surface"
            initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.95, y: -12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: -8 }}
            transition={reducedMotion ? { duration: 0.14 } : OB_SPRING}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={handleKeyDown}
          >
            <div className="cmd-search-bar">
              <Search size={16} className="cmd-search-ico" />
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="输入指令、模块名称、数据源或金融问题…（↑↓ 导航 · Enter 执行）"
                aria-label="搜索全局指挥舱指令"
              />
              <kbd className="cmd-esc-kbd" onClick={onClose} title="关闭指挥舱">
                ESC
              </kbd>
            </div>

            <div className="cmd-list" ref={listRef} role="listbox">
              {grouped.length === 0 ? (
                <div className="cmd-empty">
                  <Command size={20} />
                  <p>未匹配到与「{query}」相关的指令或模块</p>
                </div>
              ) : (
                grouped.map(({ group, entries }) => (
                  <div key={group} className="cmd-group">
                    <div className="cmd-group-title">{group}</div>
                    {entries.map(({ item, flatIndex }) => {
                      const Icon = item.icon;
                      const isActive = flatIndex === activeIndex;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          role="option"
                          aria-selected={isActive}
                          data-active={isActive}
                          className={`cmd-item ${isActive ? 'is-active' : ''} ${item.gold ? 'is-gold' : ''}`}
                          onMouseEnter={() => setActiveIndex(flatIndex)}
                          onClick={() => execute(item)}
                        >
                          <span className="cmd-item-ico">
                            <Icon size={15} />
                          </span>
                          <span className="cmd-item-text">
                            <strong>{item.title}</strong>
                            {item.subtitle && <small>{item.subtitle}</small>}
                          </span>
                          {item.badge && (
                            <span className={`cmd-item-badge ${item.active ? 'is-current' : ''}`}>
                              {item.badge}
                            </span>
                          )}
                          <ArrowRight size={13} className="cmd-item-arrow" />
                        </button>
                      );
                    })}
                  </div>
                ))
              )}
            </div>

            <footer className="cmd-foot">
              <span className="cmd-foot-brand">
                <Command size={12} /> HANYUE COMMAND DECK
              </span>
              <div className="cmd-foot-keys">
                <span>
                  <kbd>↑</kbd>
                  <kbd>↓</kbd> 选择
                </span>
                <span>
                  <kbd>↵</kbd> 执行
                </span>
                <span>
                  <kbd>ESC</kbd> 关闭
                </span>
              </div>
            </footer>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
