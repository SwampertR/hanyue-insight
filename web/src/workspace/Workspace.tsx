import { AnimatePresence, LayoutGroup, motion } from 'framer-motion';
import {
  Activity,
  AlertCircle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Command,
  Compass,
  Cpu,
  KeyRound,
  Landmark,
  Lock,
  Maximize2,
  Minimize2,
  Moon,
  PanelLeftOpen,
  Percent,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Sun,
} from 'lucide-react';
import { lazy, type PointerEvent as ReactPointerEvent, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AdminFaqFeedback } from '../admin/AdminFaqFeedback';
import { AdminJobs } from '../admin/AdminJobs';
import { AdminOverview } from '../admin/AdminOverview';
import { AdminRbac } from '../admin/AdminRbac';
import { AdminClusters } from '../admin/AdminClusters';
import { AdminLineage } from '../admin/AdminLineage';
import { AdminSchemaYaml } from '../admin/AdminSchemaYaml';
import { AdminSecurity } from '../admin/AdminSecurity';
import { AdminSqlSandbox } from '../admin/AdminSqlSandbox';
import { ApiError, api, askStream } from '../api';
import { BrandMark } from '../components/BrandMark';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { DEMO_SCENARIOS, matchDemo } from '../data/demo';
import { adaptLive } from '../data/live';
import { greeting, load, save, sleep, uid } from '../lib/format';
import type {
  Account,
  AnomalyContext,
  Catalog,
  Domain,
  Favorite,
  Followup,
  GovFaqItem,
  GovProfile,
  MetaTable,
  Mode,
  PipelineStep,
  SchemaTableItem,
  Session,
  ThemeName,
  Turn,
} from '../types';
import { AmbientAura, type AuraState } from '../ui/AmbientAura';
import { OB_EASE, OB_SPRING, useDocumentVisible, useReducedMotionSafe } from '../ui/motion';
import { Sparkline, type SparklineTone } from '../ui/Sparkline';
import { SpotlightSurface } from '../ui/SpotlightSurface';
import { AnswerCard } from './AnswerCard';
import { AnomalyHubView } from './AnomalyHubView';
import { CatalogView } from './CatalogView';
import { CommandPalette } from './CommandPalette';
import { Composer } from './Composer';
import { KnowledgeHubView } from './KnowledgeHubView';
import { MyRequestsView } from './MyRequestsView';
import { PipelineTrace } from './PipelineTrace';
import { Sidebar, type NavTab } from './Sidebar';

const SESSIONS_KEY = 'zg.sessions.v2';
const FAVS_KEY = 'zg.favorites.v2';
const THEME_KEY = 'zg.theme.v3';

const WelcomeCore3D = lazy(() =>
  import('../three/WelcomeCore3D').then((m) => ({ default: m.WelcomeCore3D })),
);

const THINK_STAGES = ['解析金融语义与口径', '匹配指标定义与机构权限', '编译并执行只读 SQL', '合成指标摘要与交互图表'];

const NEURAL_STEPS = ['语义解析', '指标/权限校验', 'SQL 生成', '引擎执行', '研报合成'] as const;
const VISUAL_STAGE_MAP = [0, 1, 3, 4] as const;

const INSPIRE_SPARKS: { values: number[]; tone: SparklineTone; metric: string }[] = [
  { values: [1.92, 1.88, 1.84, 1.81, 1.78, 1.70], tone: 'gold', metric: 'NPL 1.70% (-8bp)' },
  { values: [5.72, 5.68, 5.64, 5.60, 5.57, 5.48], tone: 'cyan', metric: 'APR 5.48%' },
  { values: [1.54, 1.59, 1.63, 1.66, 1.68, 1.79], tone: 'pos', metric: 'AUM +6.9%' },
  { values: [8420, 8890, 9160, 9640, 10280, 11460], tone: 'cyan', metric: 'TXN +11.5%' },
];

function NeuralThinkingCard({
  stage,
  stageText,
  startedAt,
  pipelineSteps,
}: {
  stage: number;
  stageText?: string;
  startedAt: number;
  pipelineSteps?: PipelineStep[];
}) {
  const visible = useDocumentVisible();
  const reducedMotion = useReducedMotionSafe();
  const [elapsedMs, setElapsedMs] = useState(() => Math.max(0, Date.now() - startedAt));

  useEffect(() => {
    if (!visible) return;
    setElapsedMs(Math.max(0, Date.now() - startedAt));
    const timer = window.setInterval(() => {
      setElapsedMs(Math.max(0, Date.now() - startedAt));
    }, 50);
    return () => window.clearInterval(timer);
  }, [startedAt, visible]);

  const visualIdx = VISUAL_STAGE_MAP[Math.min(VISUAL_STAGE_MAP.length - 1, Math.max(0, stage))] ?? 0;
  const elapsedLabel = elapsedMs >= 1000 ? `${(elapsedMs / 1000).toFixed(2)}s` : `${elapsedMs}ms`;
  const hasLiveSteps = Boolean(pipelineSteps && pipelineSteps.length > 0);

  return (
    <div className="thinking-card ob-surface ob-neural-card" role="status" aria-live="polite">
      <div className="thinking-head ob-neural-head">
        <div className="ob-neural-title">
          <span className="thinking-pulse" />
          <Cpu size={14} className="ob-neural-cpu" />
          <strong>{stageText || THINK_STAGES[stage]}</strong>
        </div>
        <span className="ob-neural-timer num" aria-label="实时推理耗时">
          <i className="ob-timer-dot" />
          {elapsedLabel}
        </span>
      </div>

      {hasLiveSteps ? (
        <PipelineTrace steps={pipelineSteps} totalMs={elapsedMs} variant="live" />
      ) : (
        <div className={`ob-neural-track ${reducedMotion ? 'is-reduced' : ''}`}>
          {NEURAL_STEPS.map((label, idx) => {
            const isDone = idx < visualIdx;
            const isActive = idx === visualIdx;
            const stateCls = isDone ? 'done' : isActive ? 'active' : 'pending';
            return (
              <div key={label} className={`ob-neural-step ${stateCls}`}>
                <div className="ob-neural-node-row">
                  <span className="ob-neural-node">
                    {isDone ? <Check size={11} strokeWidth={3} /> : <i />}
                  </span>
                  {idx < NEURAL_STEPS.length - 1 && (
                    <span className={`ob-neural-beam ${idx < visualIdx ? 'is-lit' : idx === visualIdx ? 'is-flowing' : ''}`}>
                      {idx <= visualIdx && <span className="ob-beam-pulse" aria-hidden="true" />}
                    </span>
                  )}
                </div>
                <span className="ob-neural-label">{label}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface ToastItem {
  id: string;
  msg: string;
  tone: 'ok' | 'warn' | 'err';
}

function createEmptySession(): Session {
  const now = Date.now();
  return { id: uid(), title: '新问数会话', createdAt: now, updatedAt: now, turns: [] };
}

function CardIcon({ name }: { name: 'shield' | 'percent' | 'landmark' | 'activity' }) {
  if (name === 'shield') return <ShieldAlert size={17} />;
  if (name === 'percent') return <Percent size={17} />;
  if (name === 'landmark') return <Landmark size={17} />;
  return <Activity size={17} />;
}

const LOCKED_ADMIN_MODULES: {
  id: NavTab;
  short: string;
  title: string;
  desc: string;
  scope: string;
  highlights: string[];
}[] = [
  {
    id: 'admin-overview',
    short: '治理总览与评测',
    title: '中台治理总览与自动化 SQL 评测',
    desc: '实时监控全行 SQL 语法准确率、回答满意率、无关问题澄清率与平均耗时，支持一键执行 12 条银行基准集回归评测并导出 Markdown 巡检报告。',
    scope: '联查 MySQL 92 张生产实表 + SQLite 评测与审计库',
    highlights: ['12 条金融基准评测集', 'SQL 准确率趋势图', '一键导出 .md 治理报告'],
  },
  {
    id: 'admin-schema',
    short: '字典与 YAML 热部署',
    title: '数据字典治理 · YAML 热部署 · 版本回滚',
    desc: '动态扫描 MySQL 92 张金融表与字段元信息，支持上传/编辑 YAML 语义配置直连 MySQL 实表校验、零停机热发布，以及 Git 风格 Diff 对比与一键热回滚。',
    scope: '实时扫描 MySQL information_schema + SQLite 版本快照库',
    highlights: ['92 张表动态热更新', 'YAML 联表校验热部署', 'Unified Diff 与一键回滚'],
  },
  {
    id: 'admin-clusters',
    short: '问题聚类与飞轮',
    title: '高频语义聚类与知识缺口自愈飞轮',
    desc: '自动将线上问数日志按业务主题聚类，识别未命中、被澄清或被点踩的知识缺口，支持一键沉淀为热门 FAQ、一键加入评测集，或一键生成 YAML 语义草稿热部署。',
    scope: '基于 SQLite 问数/反馈日志自动聚类并联动语义层',
    highlights: ['业务主题自动聚类', '知识缺口队列识别', '一键生成 YAML 草稿热部署'],
  },
  {
    id: 'admin-lineage',
    short: '血缘图谱与拓扑',
    title: 'MySQL 外键血缘与语义指标知识星图',
    desc: '实时解析 MySQL 277 条真实外键约束，构建交互式力导向 / 环形金融知识图谱，支持按表/指标搜索高亮、边类型筛选与节点上下游一键钻取。',
    scope: '实时解析 MySQL KEY_COLUMN_USAGE（277 条真实外键）',
    highlights: ['277 条真实外键拓扑', '力导向 / 环形布局切换', '节点上下游影响分析'],
  },
  {
    id: 'admin-sql',
    short: 'SQL 沙箱与 EXPLAIN',
    title: '只读 SQL 沙箱与 MySQL EXPLAIN 性能诊断',
    desc: '内置 5 组典型银行跨表 SQL 模板，强制只读事务与超时熔断，自动执行 MySQL EXPLAIN 给出 0~100 性能评分与全表扫描优化建议，并支持动态开关 PII 脱敏。',
    scope: '直连 MySQL 只读账号执行 SELECT 与 EXPLAIN',
    highlights: ['强制只读安全护栏', 'EXPLAIN 0~100 性能诊断', '动态脱敏实时开关对比'],
  },
  {
    id: 'admin-faq',
    short: 'FAQ 与反馈闭环',
    title: '热门 FAQ 运营与 👍/👎 质量反馈闭环',
    desc: '统一维护工作台高频金融问数推荐、置顶排序与命中热度，集中处理业务人员提交的差评标签与改进建议，支持一键将优质问法沉淀为标准 FAQ。',
    scope: '联动前台问数工作台 FAQ 缓存与反馈队列',
    highlights: ['高频 FAQ 置顶与热度', '差评归因标签闭环', '一键沉淀标准问法'],
  },
  {
    id: 'admin-rbac',
    short: '权限组与审批',
    title: 'RBAC 权限组、分行隔离与表级权限审批',
    desc: '管理 4 级金融数据权限组与全行用户账号，审批普通用户从数据字典提交的表级/权限组/分行访问申请，一键通过后实时生效、立即解锁对应问数范围。',
    scope: '联查 MySQL 机构表 dim_branch + SQLite RBAC 授权库',
    highlights: ['4 大金融权限组', '表级权限申请一键审批', '分行数据范围隔离'],
  },
  {
    id: 'admin-security',
    short: '脱敏与安全审计',
    title: '金融敏感数据动态脱敏与全链路操作审计',
    desc: '内置 7 条银行 PII 脱敏规则（客户姓名、账号、对手方、证件/电话等），提供交互式脱敏模拟器实时测试，并完整记录热部署、回滚、审批与评测全链路审计日志。',
    scope: 'SQLite 脱敏策略引擎 + 全链路不可篡改审计日志',
    highlights: ['7 类银行 PII 脱敏策略', '交互式脱敏效果模拟器', '全链路治理操作审计'],
  },
  {
    id: 'admin-jobs',
    short: '定时任务中心',
    title: 'Asyncio 后台定时巡检与调度任务中心',
    desc: '托管 4 项真实后台巡检任务（MySQL 表结构同步、热门 FAQ 刷新、自动化基准回归评测、日志摘要聚合），支持暂停/启用、自定义周期、手动立即触发与历史追踪。',
    scope: 'FastAPI 内置 Asyncio 协程调度器 + 执行历史日志',
    highlights: ['4 项真实巡检任务', '支持手动立即执行', '周期调优与历史耗时追踪'],
  },
];

function tabTitle(tab: NavTab, sessionTitle: string): string {
  switch (tab) {
    case 'anomaly':
      return '✦ 经营异动归因多智能体';
    case 'knowledge':
      return '金融智库 · 金融知识库 (RAG)';
    case 'metrics':
      return '金融指标与收藏';
    case 'dictionary':
      return '金融数据字典';
    case 'my-requests':
      return '我的权限申请';
    case 'admin-overview':
      return '中台治理 · 总览与 SQL 评测';
    case 'admin-schema':
      return '中台治理 · 字典与 YAML 热部署';
    case 'admin-clusters':
      return '中台治理 · 问题聚类与知识飞轮';
    case 'admin-lineage':
      return '中台治理 · MySQL 血缘图谱与拓扑';
    case 'admin-sql':
      return '中台治理 · 只读 SQL 沙箱与 EXPLAIN';
    case 'admin-security':
      return '中台治理 · 敏感脱敏与安全审计';
    case 'admin-faq':
      return '中台治理 · 热门 FAQ 与反馈';
    case 'admin-rbac':
      return '中台治理 · 权限组与审批';
    case 'admin-jobs':
      return '中台治理 · 定时任务中心';
    default:
      return sessionTitle;
  }
}

interface Props {
  account: Account;
  mode: Mode;
  onLogout: () => void;
}

export function Workspace({ account, mode, onLogout }: Props) {
  const reducedMotion = useReducedMotionSafe();
  const [theme, setTheme] = useState<ThemeName>(() => (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'));
  const [sidebarOpen, setSidebarOpen] = useState(() => (typeof window !== 'undefined' ? window.innerWidth >= 900 : true));
  const [cmdOpen, setCmdOpen] = useState(false);
  const [focusMode, setFocusMode] = useState(false);
  const [tab, setTab] = useState<NavTab>('chat');
  const [domain, setDomain] = useState<Domain>(() => (mode === 'demo' ? 'demo' : 'live'));

  const [sessions, setSessions] = useState<Session[]>(() => {
    const saved = load<Session[]>(SESSIONS_KEY, []);
    const clean = saved.map((s) => ({
      ...s,
      turns: s.turns.filter((t) => t.status !== 'thinking'),
    }));
    return clean.length ? clean : [createEmptySession()];
  });
  const [activeId, setActiveId] = useState<string>(() => sessions[0]?.id ?? '');
  const [favorites, setFavorites] = useState<Favorite[]>(() => load<Favorite[]>(FAVS_KEY, []));
  const [input, setInput] = useState('');

  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [metaTables, setMetaTables] = useState<MetaTable[]>([]);
  const [schemaTables, setSchemaTables] = useState<SchemaTableItem[]>([]);
  const [govFaqs, setGovFaqs] = useState<GovFaqItem[]>([]);
  const [govProfile, setGovProfile] = useState<GovProfile | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [yamlDraft, setYamlDraft] = useState<string>('');
  const [pendingAnomalyCtx, setPendingAnomalyCtx] = useState<AnomalyContext | null>(null);

  const [dbStatus, setDbStatus] = useState<{ ok: boolean; label: string }>({
    ok: true,
    label: mode === 'demo' ? '金融演示库 · 在线' : '生产库 · 检查中',
  });

  const scrollRef = useRef<HTMLDivElement>(null);
  const askAbortRef = useRef<AbortController | null>(null);
  const toastTimersRef = useRef<number[]>([]);

  const isAdmin = mode === 'live' && account.role === 'admin';

  const pushToast = useCallback((msg: string, tone: 'ok' | 'warn' | 'err' = 'ok') => {
    const id = uid();
    setToasts((prev) => [...prev.slice(-3), { id, msg, tone }]);
    const tid = window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
      toastTimersRef.current = toastTimersRef.current.filter((x) => x !== tid);
    }, 4200);
    toastTimersRef.current.push(tid);
  }, []);

  useEffect(() => {
    let wasDesktop = window.innerWidth >= 1024;
    const onResize = () => {
      const isDesktop = window.innerWidth >= 1024;
      if (wasDesktop && !isDesktop) setSidebarOpen(false);
      wasDesktop = isDesktop;
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      askAbortRef.current?.abort();
      toastTimersRef.current.forEach((tid) => window.clearTimeout(tid));
      toastTimersRef.current = [];
    };
  }, []);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeId) ?? sessions[0],
    [sessions, activeId],
  );
  const busy = sessions.some((s) => s.turns.some((t) => t.status === 'thinking'));

  const auraState: AuraState = useMemo(() => {
    if (busy) return 'thinking';
    const lastTurn = activeSession?.turns[activeSession.turns.length - 1];
    if (
      lastTurn &&
      ((lastTurn.answer?.warnings && lastTurn.answer.warnings.length > 0) ||
        lastTurn.errorKind === 'trial_restricted')
    ) {
      return 'warn';
    }
    return 'idle';
  }, [busy, activeSession]);

  const toggleFocusMode = useCallback(() => {
    setFocusMode((prev) => {
      const next = !prev;
      if (next) {
        setSidebarOpen(false);
      } else {
        setSidebarOpen(typeof window !== 'undefined' ? window.innerWidth >= 1024 : true);
      }
      return next;
    });
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      /* ignore */
    }
  }, [theme]);

  useEffect(() => {
    save(SESSIONS_KEY, sessions.slice(0, 24));
  }, [sessions]);

  useEffect(() => {
    save(FAVS_KEY, favorites);
  }, [favorites]);

  const refreshGovData = useCallback(() => {
    api
      .govFaqs()
      .then((res) => setGovFaqs(res.items ?? []))
      .catch(() => {});
    if (mode !== 'live') return;
    api
      .govProfile()
      .then((p) => setGovProfile(p))
      .catch(() => {});
    api
      .govSchema()
      .then((s) => setSchemaTables(s.tables ?? []))
      .catch(() => {});
  }, [mode]);

  const refreshCatalog = useCallback(() => {
    if (mode !== 'live') return;
    api
      .catalog()
      .then((c) => setCatalog(c))
      .catch(() => {});
  }, [mode]);

  useEffect(() => {
    api
      .govFaqs()
      .then((res) => setGovFaqs(res.items ?? []))
      .catch(() => {});

    if (mode !== 'live') {
      setDbStatus({ ok: true, label: '金融演示库 · 在线' });
      return;
    }
    let cancelled = false;
    Promise.allSettled([api.health(), api.catalog(), api.metadata(), api.govProfile(), api.govSchema()]).then(
      ([h, c, m, p, s]) => {
        if (cancelled) return;
        if (h.status === 'fulfilled') {
          const ok = h.value.status === 'ok';
          setDbStatus({
            ok,
            label: ok ? (h.value.demo ? '合成演示库 · SQLite' : '生产库 · MySQL') : '数据库待配置',
          });
        } else {
          setDbStatus({ ok: false, label: '生产库 · 连接异常' });
        }
        if (c.status === 'fulfilled') setCatalog(c.value);
        if (m.status === 'fulfilled') setMetaTables(m.value.tables ?? []);
        if (p.status === 'fulfilled') setGovProfile(p.value);
        if (s.status === 'fulfilled') setSchemaTables(s.value.tables ?? []);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [mode]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const scrollToBottom = useCallback((alignToLastTurn = false) => {
    requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (!el) return;
      if (alignToLastTurn) {
        const turns = el.querySelectorAll<HTMLElement>('.turn');
        const last = turns[turns.length - 1];
        if (last) {
          el.scrollTo({ top: Math.max(0, last.offsetTop - 16), behavior: 'smooth' });
          return;
        }
      }
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    });
  }, []);

  const updateTurn = useCallback((sessionId: string, turnId: string, patch: Partial<Turn>) => {
    setSessions((prev) =>
      prev.map((s) =>
        s.id !== sessionId
          ? s
          : {
              ...s,
              updatedAt: Date.now(),
              turns: s.turns.map((t) => (t.id === turnId ? { ...t, ...patch } : t)),
            },
      ),
    );
  }, []);

  const handleNewChat = () => {
    setTab('chat');
    scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
    if (activeSession && activeSession.turns.length === 0) return;
    const next = createEmptySession();
    setSessions((prev) => [next, ...prev]);
    setActiveId(next.id);
    setInput('');
  };

  const handleDeleteSession = (id: string) => {
    if (id === activeId) askAbortRef.current?.abort();
    const rest = sessions.filter((s) => s.id !== id);
    if (!rest.length) {
      const fresh = createEmptySession();
      setSessions([fresh]);
      setActiveId(fresh.id);
      return;
    }
    setSessions(rest);
    if (id === activeId) setActiveId(rest[0].id);
  };

  const runQuery = useCallback(
    async (rawQuestion?: string, opts?: { kind?: 'ask' | 'trend'; metric?: string }) => {
      const question = (rawQuestion ?? input).trim();
      if (!question || busy) return;

      setTab('chat');
      if (!rawQuestion) setInput('');

      const sessionId = activeSession.id;
      const turnId = uid();
      const turn: Turn = {
        id: turnId,
        question,
        status: 'thinking',
        stage: 0,
        stageText: THINK_STAGES[0],
        startedAt: Date.now(),
      };

      setSessions((prev) =>
        prev.map((s) =>
          s.id !== sessionId
            ? s
            : {
                ...s,
                title: s.turns.length === 0 ? question.slice(0, 20) + (question.length > 20 ? '…' : '') : s.title,
                updatedAt: Date.now(),
                turns: [...s.turns, turn],
              },
        ),
      );
      scrollToBottom();

      // Trend request in live mode
      if (opts?.kind === 'trend' && opts.metric && mode === 'live') {
        try {
          updateTurn(sessionId, turnId, { stage: 2, stageText: '正在读取月度模拟趋势数据…' });
          const result = await api.demoTrend(opts.metric);
          const answer = adaptLive(result, question, { exportable: account.role !== 'viewer', catalog });
          updateTurn(sessionId, turnId, { status: 'done', stage: 3, answer });
          scrollToBottom(true);
        } catch (err) {
          const e = err as ApiError;
          if (e.status === 401) { onLogout(); return; }
          updateTurn(sessionId, turnId, { status: 'error', error: e.message || '模拟趋势加载失败。', errorKind: e.kind || 'error', retryable: true });
        }
        return;
      }

      const useDemo = mode === 'demo' || domain === 'demo';

      askAbortRef.current?.abort();
      const ctrl = new AbortController();
      askAbortRef.current = ctrl;

      if (useDemo) {
        const demoHit = matchDemo(question);
        await sleep(260);
        if (ctrl.signal.aborted) return;
        updateTurn(sessionId, turnId, { stage: 1, stageText: THINK_STAGES[1] });
        await sleep(300);
        if (ctrl.signal.aborted) return;
        updateTurn(sessionId, turnId, { stage: 2, stageText: THINK_STAGES[2] });
        await sleep(300);
        if (ctrl.signal.aborted) return;
        updateTurn(sessionId, turnId, { stage: 3, stageText: THINK_STAGES[3] });
        await sleep(200);
        if (ctrl.signal.aborted) return;

        if (demoHit) {
          updateTurn(sessionId, turnId, { status: 'done', answer: demoHit.answer });
        } else {
          updateTurn(sessionId, turnId, {
            status: 'done',
            notice: {
              text:
                mode === 'demo'
                  ? '当前处于「越界问数 · 游客只读试用舱」，已内置 4 组完整银行业务分析样本（信贷逾期、加权利率、理财 AUM、交易与催收）。点击下方金融问题立即体验，或登录账号直连生产库 MySQL 自由问数。'
                  : '金融演示库未匹配到该问题。你可以切回「生产库 · MySQL」直连真实数据库查询，或点击下方金融演示问题：',
              suggestions: DEMO_SCENARIOS.map((s) => s.question),
            },
          });
        }
        scrollToBottom(true);
        return;
      }

      // Live MySQL SSE query (carry last answered metric for multi-turn follow-ups & formula explanations)
      const prevAnswered = [...activeSession.turns].reverse().find((t) => t.status === 'done' && t.answer?.metricCode);
      try {
        const result = await askStream(
          question,
          (stage, message, meta) => {
            const idx = stage === 'received' ? 0 : stage === 'faq' || stage === 'model' ? 1 : stage === 'merge' ? 3 : 2;
            updateTurn(sessionId, turnId, {
              stage: idx,
              stageText: message,
              ...(meta?.steps ? { pipelineSteps: meta.steps } : {}),
            });
          },
          ctrl.signal,
          prevAnswered ? { metric: prevAnswered.answer?.metricCode, question: prevAnswered.question } : undefined,
        );
        if (ctrl.signal.aborted) return;
        const answer = adaptLive(result, question, { exportable: account.role !== 'viewer', catalog });
        updateTurn(sessionId, turnId, {
          status: 'done',
          stage: 3,
          answer,
          ...(answer.trace.steps ? { pipelineSteps: answer.trace.steps } : {}),
        });
        scrollToBottom(true);
      } catch (err) {
        if ((err as Error).name === 'AbortError' || ctrl.signal.aborted) return;
        const e = err as ApiError;
        if (e.status === 401) {
          onLogout();
          return;
        }
        updateTurn(sessionId, turnId, {
          status: 'error',
          error: e.message || '查询失败，请重试。',
          errorKind: e.kind || (e.status === 422 ? 'clarification' : e.status === 403 ? 'trial_restricted' : 'error'),
          suggestions: e.suggestions,
          pipelineSteps: e.pipelineSteps,
          retryable: e.status >= 500 || e.status === 0,
        });
        scrollToBottom();
      }
    },
    [account.role, activeSession, busy, catalog, domain, input, mode, onLogout, scrollToBottom, updateTurn],
  );

  const toggleFavorite = (question: string, title: string, source: 'demo' | 'live' | 'simulation') => {
    setFavorites((prev) => {
      const exists = prev.find((f) => f.question === question);
      if (exists) return prev.filter((f) => f.question !== question);
      return [{ id: uid(), question, title, source, savedAt: Date.now() }, ...prev];
    });
  };

  const handleFeedback = async (turn: Turn, helpful: boolean, tags: string[], comment: string): Promise<boolean> => {
    if (mode === 'demo' || account.role === 'guest') {
      pushToast('游客当前处于只读试用模式，登录后即可提交回答评价，帮助中台持续优化。', 'warn');
      return false;
    }
    try {
      const res = await api.submitFeedback({
        trace_id: turn.answer?.trace.traceId || '',
        question: turn.question,
        metric_code: turn.answer?.metricCode || turn.answer?.fileName || '',
        helpful,
        tags,
        comment,
      });
      updateTurn(activeSession.id, turn.id, { feedback: helpful ? 'up' : 'down' });
      pushToast(res.message || '感谢反馈！已收录至质量评估中心。', 'ok');
      return true;
    } catch (e) {
      pushToast((e as Error).message || '提交反馈失败', 'err');
      return false;
    }
  };

  const handleFollowup = (item: Followup) => {
    runQuery(item.question, { kind: item.kind, metric: item.metric });
  };

  const isWelcome = tab === 'chat' && activeSession.turns.length === 0;
  const hotFaqPills = useMemo(() => {
    if (govFaqs.length > 0) return govFaqs.slice(0, 8);
    return (catalog?.faqs ?? []).slice(0, 6).map((f, idx) => ({
      id: idx,
      question: f.question,
      metric_code: f.metric,
      category: '高频指标',
      hit_count: 0,
      pinned: 0,
      enabled: 1,
      created_by: 'system',
      updated_at: '',
    }));
  }, [govFaqs, catalog]);

  const myPendingCount = useMemo(
    () => (govProfile?.my_requests ?? []).filter((r) => r.status === 'pending').length,
    [govProfile],
  );

  const renderMainContent = () => {
    if (tab === 'metrics' || tab === 'dictionary') {
      return (
        <CatalogView
          view={tab}
          mode={mode}
          account={account}
          catalog={catalog}
          tables={metaTables}
          schemaTables={schemaTables}
          favorites={favorites}
          onAsk={(q) => runQuery(q)}
          onRemoveFav={(id) => setFavorites((prev) => prev.filter((f) => f.id !== id))}
          onToast={pushToast}
          onRequestSubmitted={refreshGovData}
        />
      );
    }

    if (tab === 'anomaly') {
      return (
        <AnomalyHubView
          account={account}
          mode={mode}
          theme={theme}
          initialContext={pendingAnomalyCtx}
          onConsumeContext={() => setPendingAnomalyCtx(null)}
          onToast={pushToast}
        />
      );
    }

    if (tab === 'knowledge') {
      return <KnowledgeHubView account={account} mode={mode} onToast={pushToast} onSwitchLogin={onLogout} />;
    }

    if (tab === 'my-requests') {
      return <MyRequestsView profile={govProfile} onToast={pushToast} onRefresh={refreshGovData} />;
    }

    if (tab.startsWith('admin-')) {
      if (!isAdmin) {
        const mod = LOCKED_ADMIN_MODULES.find((m) => m.id === tab) ?? LOCKED_ADMIN_MODULES[0];
        const isGuestUser = mode === 'demo' || account.role === 'guest';
        return (
          <div className="adm-page">
            <div className="adm-card adm-locked-card">
              <div className="adm-locked-icon-ring">
                <Lock size={24} />
              </div>
              <span className="adm-locked-badge">
                权限已锁定 · 仅超级管理员可操作
              </span>
              <h3>{mod.title}</h3>
              <p className="adm-locked-desc">{mod.desc}</p>

              <div className="adm-locked-highlights">
                {mod.highlights.map((h) => (
                  <span key={h} className="adm-locked-chip">
                    <Sparkles size={12} /> {h}
                  </span>
                ))}
              </div>

              <div className="adm-locked-scope">
                <span>底层数据源：{mod.scope}</span>
                <span>·</span>
                <span>
                  当前身份：{isGuestUser ? '游客（只读体验）' : `${account.username}（普通只读试用）`}，后端 /api/admin/* 接口已强拦截
                </span>
              </div>

              <div className="adm-locked-actions">
                <button type="button" className="adm-btn primary" onClick={onLogout}>
                  <KeyRound size={14} /> 切换超级管理员账号登录
                </button>
                <button type="button" className="adm-btn ghost" onClick={() => setTab('chat')}>
                  返回智能问数工作台
                </button>
              </div>
            </div>

            <div className="adm-card">
              <div className="adm-card-head">
                <div>
                  <h3>中台治理 9 大核心能力矩阵（管理员专属预览）</h3>
                  <p>当前处于只读隔离状态，点击任意模块可查阅能力定位与数据边界；登录超级管理员账号后即时解锁全量操作。</p>
                </div>
              </div>
              <div className="adm-locked-matrix">
                {LOCKED_ADMIN_MODULES.map((m, idx) => (
                  <button
                    key={m.id}
                    type="button"
                    className={`adm-locked-tile ${m.id === mod.id ? 'active' : ''}`}
                    onClick={() => setTab(m.id)}
                  >
                    <div className="adm-locked-tile-top">
                      <span className="adm-locked-idx">0{idx + 1}</span>
                      <strong>{m.short}</strong>
                      <Lock size={12} className="adm-locked-tile-ico" />
                    </div>
                    <p>{m.highlights.join(' · ')}</p>
                  </button>
                ))}
              </div>
            </div>
          </div>
        );
      }
      if (tab === 'admin-overview') {
        return (
          <AdminOverview
            theme={theme}
            metrics={catalog?.metrics ?? []}
            onToast={pushToast}
            onJumpTab={(next) => setTab(next as NavTab)}
          />
        );
      }
      if (tab === 'admin-schema') {
        return (
          <AdminSchemaYaml
            onToast={pushToast}
            draftYaml={yamlDraft}
            onDraftConsumed={() => setYamlDraft('')}
            onCatalogRefresh={() => {
              refreshCatalog();
              refreshGovData();
            }}
          />
        );
      }
      if (tab === 'admin-clusters') {
        return (
          <AdminClusters
            theme={theme}
            onToast={pushToast}
            onOpenYamlDraft={(draft) => {
              setYamlDraft(draft);
              setTab('admin-schema');
            }}
          />
        );
      }
      if (tab === 'admin-lineage') {
        return <AdminLineage theme={theme} onToast={pushToast} />;
      }
      if (tab === 'admin-sql') {
        return <AdminSqlSandbox onToast={pushToast} />;
      }
      if (tab === 'admin-security') {
        return <AdminSecurity onToast={pushToast} />;
      }
      if (tab === 'admin-faq') {
        return (
          <AdminFaqFeedback
            metrics={catalog?.metrics ?? []}
            onAsk={(q) => runQuery(q)}
            onToast={pushToast}
            onFaqRefresh={refreshGovData}
          />
        );
      }
      if (tab === 'admin-rbac') {
        return <AdminRbac onToast={pushToast} onProfileRefresh={refreshGovData} />;
      }
      if (tab === 'admin-jobs') {
        return <AdminJobs onToast={pushToast} />;
      }
    }

    if (isWelcome) {
      const heroCoreSize = typeof window !== 'undefined' && window.innerWidth < 768 ? 132 : 280;
      const heroItem = {
        hidden: { opacity: 0, y: 18 },
        show: { opacity: 1, y: 0, transition: { duration: 0.62, ease: OB_EASE } },
      };
      const heroStage = {
        hidden: { opacity: 0, scale: 0.86 },
        show: { opacity: 1, scale: 1, transition: { duration: 0.95, ease: OB_EASE } },
      };
      return (
        <motion.section
          className="welcome ob-welcome ob-hero"
          initial={reducedMotion ? false : 'hidden'}
          animate="show"
          variants={{ hidden: {}, show: { transition: { staggerChildren: 0.09, delayChildren: 0.05 } } }}
        >
          <motion.div className="hero-stage" variants={heroStage}>
            <span className="hero-beam" aria-hidden="true" />
            <span className="hero-floor" aria-hidden="true" />
            <div className="welcome-emblem ob-welcome-emblem is-3d is-hero">
              <span className="welcome-halo" aria-hidden="true" />
              <Suspense
                fallback={
                  <>
                    <span className="welcome-orbit welcome-orbit--outer" aria-hidden="true" />
                    <span className="welcome-orbit welcome-orbit--inner" aria-hidden="true" />
                    <BrandMark size={48} animated />
                  </>
                }
              >
                <WelcomeCore3D theme={theme} pulseKey={input.length} busy={busy} size={heroCoreSize} />
              </Suspense>
            </div>
          </motion.div>

          <motion.span className="hero-eyebrow" variants={heroItem}>
            <i aria-hidden="true" />
            {greeting()}，{account.username} · HANYUE INSIGHT
          </motion.span>

          <motion.h1 className="welcome-title hero-title" variants={heroItem}>
            一句话，<span className="hero-title-accent">看穿每一比特金融真相</span>
          </motion.h1>
          <motion.p className="welcome-sub" variants={heroItem}>
            涵盖客户、账户、交易、理财、信贷、风控与催收 —— 语义层编译只读 SQL，结论可追溯、可审计。
            {mode === 'live' && account.role === 'viewer' && !account.branch && (
              <span className="trial-inline-chip"> · 当前为只读试用账号，可在数据字典申请更多权限</span>
            )}
          </motion.p>

          <motion.div variants={heroItem} className="hero-composer-wrap">
            <motion.div
              layoutId="composer-shell"
              className="composer-hero-shell"
              transition={reducedMotion ? { duration: 0.14 } : OB_SPRING}
            >
              <Composer
                variant="hero"
                value={input}
                onChange={setInput}
                onSend={(q) => runQuery(q)}
                onClearSession={handleNewChat}
                busy={busy}
                mode={mode}
                domain={domain}
                onDomain={setDomain}
              />
            </motion.div>
          </motion.div>

          <motion.div className="hero-proof" variants={heroItem} aria-label="平台能力">
            <span><b className="num">7</b> 大金融业务域</span>
            <span><b>只读 SQL</b> · 全链路血缘审计</span>
            <span><b className="num">0</b> Token 热门 FAQ 秒答</span>
          </motion.div>

          <div className="inspire-grid">
            {DEMO_SCENARIOS.map((item, idx) => {
              const spark = INSPIRE_SPARKS[idx % INSPIRE_SPARKS.length];
              // 强调色收敛：欢迎卡统一冰川蓝主光，金色仅保留给「已验证 / 选中」语义
              const isGold = false;
              const onTiltMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
                if (reducedMotion || e.pointerType === 'touch') return;
                const el = e.currentTarget;
                const rect = el.getBoundingClientRect();
                const px = (e.clientX - rect.left) / Math.max(1, rect.width);
                const py = (e.clientY - rect.top) / Math.max(1, rect.height);
                el.style.setProperty('--rx', `${((0.5 - py) * 11).toFixed(2)}deg`);
                el.style.setProperty('--ry', `${((px - 0.5) * 13).toFixed(2)}deg`);
                el.style.setProperty('--gx', `${(px * 100).toFixed(1)}%`);
                el.style.setProperty('--gy', `${(py * 100).toFixed(1)}%`);
              };
              const onTiltLeave = (e: ReactPointerEvent<HTMLButtonElement>) => {
                const el = e.currentTarget;
                el.style.setProperty('--rx', '0deg');
                el.style.setProperty('--ry', '0deg');
              };
              return (
                <motion.div
                  key={item.id}
                  initial={reducedMotion ? false : { opacity: 0, y: 14 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.38, delay: 0.06 * idx, ease: OB_EASE }}
                  className="inspire-card-wrap inspire-3d-stage"
                >
                  <SpotlightSurface
                    as="button"
                    type="button"
                    scan
                    gold={isGold}
                    className={`inspire-card ob-inspire-card inspire-3d-card ${isGold ? 'is-gold' : ''}`}
                    onPointerMove={onTiltMove}
                    onPointerLeave={onTiltLeave}
                    onClick={() => runQuery(item.question)}
                  >
                    <span className="inspire-holo-glare" aria-hidden="true" />
                    <div className="inspire-top inspire-z-mid">
                      <span className="inspire-icon">
                        <CardIcon name={item.icon} />
                      </span>
                      <div className="inspire-meta-badges">
                        <span className="inspire-spark-label num">{spark.metric}</span>
                        <span className={`inspire-tag ${isGold ? 'is-gold' : ''}`}>{item.tag}</span>
                      </div>
                    </div>
                    <strong className="inspire-q inspire-z-high">{item.question}</strong>
                    <div className="inspire-preview-row inspire-z-mid">
                      <Sparkline values={spark.values} tone={spark.tone} width={180} height={38} area animate />
                      <span className="inspire-report-tag">语义直连 · 秒级审计</span>
                    </div>
                    <div className="inspire-foot inspire-z-low">
                      <span>{mode === 'live' && domain === 'live' ? '直连生产库 · 实时计算' : item.meta}</span>
                      <ArrowUpRight size={14} className="inspire-arrow" />
                    </div>
                  </SpotlightSurface>
                </motion.div>
              );
            })}
          </div>

          {hotFaqPills.length > 0 && (
            <div className="live-faq-strip">
              <span className="live-faq-label">
                <Sparkles size={13} /> 热门金融问数 FAQ
              </span>
              <div className="live-faq-pills">
                {hotFaqPills.map((faq) => (
                  <button
                    key={faq.question}
                    type="button"
                    className="live-faq-pill"
                    onClick={() => runQuery(faq.question)}
                  >
                    <span>{faq.question}</span>
                    {faq.hit_count > 0 && <em className="faq-hit num">{faq.hit_count}</em>}
                  </button>
                ))}
              </div>
            </div>
          )}
        </motion.section>
      );
    }

    return (
      <div className="thread">
        {activeSession.turns.map((turn) => (
          <div key={turn.id} className="turn">
            <div className="user-turn">
              <div className="user-bubble">{turn.question}</div>
            </div>

            <div className="ai-turn">
              <div className="ai-avatar">
                <BrandMark size={26} animated={turn.status === 'thinking'} />
              </div>
              <div className="ai-content">
                {turn.status === 'thinking' && (
                  <NeuralThinkingCard
                    stage={turn.stage}
                    stageText={turn.stageText}
                    startedAt={turn.startedAt}
                    pipelineSteps={turn.pipelineSteps}
                  />
                )}

                {turn.status === 'error' && turn.errorKind === 'clarification' && (
                  <div className="clarify-card" role="status">
                    <div className="clarify-head">
                      <Compass size={17} />
                      <strong>意图澄清引导 · 请补充金融指标或业务口径</strong>
                    </div>
                    <p>{turn.error}</p>
                    {turn.pipelineSteps && turn.pipelineSteps.length > 0 && (
                      <PipelineTrace steps={turn.pipelineSteps} variant="inline" />
                    )}
                    <div className="followup-list">
                      {(turn.suggestions && turn.suggestions.length > 0
                        ? turn.suggestions
                        : hotFaqPills.length
                          ? hotFaqPills.slice(0, 4).map((f) => f.question)
                          : DEMO_SCENARIOS.map((s) => s.question)
                      ).map(
                        (q) => (
                          <button key={q} type="button" className="followup-pill" onClick={() => runQuery(q)}>
                            <span>{q}</span>
                            <ArrowUpRight size={13} />
                          </button>
                        ),
                      )}
                    </div>
                  </div>
                )}

                {turn.status === 'error' && turn.errorKind === 'trial_restricted' && (
                  <div className="trial-card" role="status">
                    <div className="trial-head">
                      <KeyRound size={17} />
                      <strong>当前为只读试用权限</strong>
                    </div>
                    <p>{turn.error}</p>
                    {turn.pipelineSteps && turn.pipelineSteps.length > 0 && (
                      <PipelineTrace steps={turn.pipelineSteps} variant="inline" />
                    )}
                    <div className="trial-actions">
                      <button
                        type="button"
                        className="adm-btn primary sm"
                        onClick={() => setTab('dictionary')}
                      >
                        前往数据字典申请权限
                      </button>
                      <button
                        type="button"
                        className="adm-btn ghost sm"
                        onClick={() => {
                          setDomain('demo');
                          pushToast('已切换至金融演示舱，可自由体验 4 组完整分析案例', 'ok');
                        }}
                      >
                        切换金融演示舱体验
                      </button>
                    </div>
                  </div>
                )}

                {turn.status === 'error' && turn.errorKind !== 'clarification' && turn.errorKind !== 'trial_restricted' && (
                  <div className="error-card" role="alert">
                    <AlertCircle size={17} />
                    <div className="error-body">
                      <strong>分析未能完成</strong>
                      <p>{turn.error}</p>
                      {turn.pipelineSteps && turn.pipelineSteps.length > 0 && (
                        <PipelineTrace steps={turn.pipelineSteps} variant="inline" />
                      )}
                    </div>
                    {turn.retryable && (
                      <button type="button" className="retry-btn" onClick={() => runQuery(turn.question)}>
                        <RotateCcw size={13} /> 重试
                      </button>
                    )}
                  </div>
                )}

                {turn.status === 'done' && turn.notice && (
                  <div className="notice-card">
                    <p>{turn.notice.text}</p>
                    <div className="followup-list">
                      {turn.notice.suggestions.map((s) => (
                        <button key={s} type="button" className="followup-pill" onClick={() => runQuery(s)}>
                          <span>{s}</span>
                          <ArrowUpRight size={13} />
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {turn.status === 'done' && turn.answer && (
                  <AnswerCard
                    answer={turn.answer}
                    question={turn.question}
                    theme={theme}
                    starred={favorites.some((f) => f.question === turn.question)}
                    feedback={turn.feedback}
                    onStar={() => toggleFavorite(turn.question, turn.answer!.title, turn.answer!.source)}
                    onFollowup={handleFollowup}
                    onOpenAnomaly={(ctx) => {
                      setPendingAnomalyCtx(ctx);
                      setTab('anomaly');
                    }}
                    onFeedback={(helpful, tags, comment) => handleFeedback(turn, helpful, tags, comment)}
                  />
                )}
              </div>
            </div>
          </div>
        ))}
      </div>
    );
  };

  return (
    <motion.div
      className={`ws ${focusMode ? 'ws--focus' : ''}`}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.45, ease: OB_EASE }}
    >
      {/* VisionOS Full-Viewport Volumetric Breathing Aura & Micro-Grain */}
      <AmbientAura state={auraState} />
      <div className="ob-grain" aria-hidden="true" />

      {/* Global Command Palette (Ctrl/Cmd + K) */}
      <CommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        account={account}
        mode={mode}
        domain={domain}
        theme={theme}
        focusMode={focusMode}
        hotFaqs={hotFaqPills}
        onNewChat={handleNewChat}
        onTab={setTab}
        onDomain={setDomain}
        onAsk={(q) => runQuery(q)}
        onToggleTheme={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
        onToggleFocus={toggleFocusMode}
      />

      {/* Global Toast Stack */}
      <div className="toast-stack" aria-live="polite">
        <AnimatePresence>
          {toasts.map((t) => (
            <motion.div
              key={t.id}
              className={`toast-item ${t.tone}`}
              initial={{ opacity: 0, y: -12, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -8, scale: 0.96 }}
            >
              {t.tone === 'ok' ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
              <span>{t.msg}</span>
            </motion.div>
          ))}
        </AnimatePresence>
      </div>

      <AnimatePresence>
        {sidebarOpen && (
          <motion.div
            className="sb-mobile-scrim"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setSidebarOpen(false)}
          />
        )}
      </AnimatePresence>

      <motion.div
        className="ws-sidebar-slot"
        style={{ height: '100%', display: 'flex', flexShrink: 0 }}
        initial={reducedMotion ? false : { opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0, transitionEnd: { transform: 'none' } }}
        transition={{ duration: reducedMotion ? 0 : 0.46, delay: reducedMotion ? 0 : 0.08, ease: OB_EASE }}
      >
        <Sidebar
          open={sidebarOpen}
          onClose={() => setSidebarOpen(false)}
          tab={tab}
          onTab={setTab}
          sessions={sessions}
          activeId={activeSession.id}
          onSelectSession={(id) => {
            setActiveId(id);
            if (window.innerWidth < 768) setSidebarOpen(false);
          }}
          onDeleteSession={handleDeleteSession}
          onNewChat={handleNewChat}
          mode={mode}
          domain={domain}
          onDomain={setDomain}
          dbStatus={dbStatus}
          favoritesCount={favorites.length}
          pendingApprovals={govProfile?.pending_approvals ?? 0}
          myPendingRequests={myPendingCount}
          account={account}
          theme={theme}
          onToggleTheme={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
          onLogout={onLogout}
          onTrialNotice={(msg) => pushToast(msg, 'warn')}
        />
      </motion.div>

      <div className="ws-main">
        <motion.header
          className="ws-topbar"
          initial={reducedMotion ? false : { opacity: 0, y: -8 }}
          animate={{ opacity: 1, y: 0, transitionEnd: { transform: 'none' } }}
          transition={{ duration: reducedMotion ? 0 : 0.44, delay: reducedMotion ? 0 : 0.16, ease: OB_EASE }}
        >
          <div className="ws-topbar-left">
            {!sidebarOpen && (
              <button
                type="button"
                className="top-icon-btn"
                onClick={() => {
                  setFocusMode(false);
                  setSidebarOpen(true);
                }}
                title="展开侧边栏"
                aria-label="展开侧边栏"
              >
                <PanelLeftOpen size={17} />
              </button>
            )}
            <div className="top-crumb">
              <span className="crumb-root">越界问数</span>
              <span className="crumb-sep">/</span>
              <span className="crumb-cur">{tabTitle(tab, activeSession.title)}</span>
            </div>
          </div>

          <div className="ws-topbar-right">
            <button
              type="button"
              className="cmd-trigger-btn"
              onClick={() => setCmdOpen(true)}
              title="打开全局指挥舱 (Ctrl/⌘ + K)"
              aria-label="打开全局指挥舱"
            >
              <Command size={13} />
              <span>指挥舱</span>
              <kbd>⌘K</kbd>
            </button>
            {isAdmin && (
              <button
                type="button"
                className="admin-pill-btn"
                onClick={() => setTab(tab.startsWith('admin-') ? 'chat' : 'admin-overview')}
              >
                {tab.startsWith('admin-') ? '返回智能问数' : '进入中台治理'}
              </button>
            )}
            <span className="status-pill">
              <i className={mode === 'demo' || domain === 'demo' || dbStatus.ok ? 'ok' : 'warn'} />
              {mode === 'demo' || domain === 'demo' ? '金融演示舱' : dbStatus.label}
            </span>
            <button
              type="button"
              className={`top-icon-btn ws-focus-btn ${focusMode ? 'is-active' : ''}`}
              onClick={toggleFocusMode}
              title={focusMode ? '退出专注模式' : '开启专注模式'}
              aria-label={focusMode ? '退出专注模式' : '开启专注模式'}
            >
              {focusMode ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            </button>
            <button
              type="button"
              className="top-icon-btn"
              onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
              title={theme === 'light' ? '切换深空黑曜石主题' : '切换珍珠白主题'}
              aria-label="切换明暗主题"
            >
              {theme === 'light' ? <Moon size={16} /> : <Sun size={16} />}
            </button>
          </div>
        </motion.header>

        <LayoutGroup id="ws-composer-group">
          <motion.div
            className={`ws-scroll ${isWelcome ? 'is-welcome' : ''} ${tab === 'chat' && !isWelcome ? 'has-dock' : ''}`}
            ref={scrollRef}
            initial={reducedMotion ? false : { opacity: 0, y: 14 }}
            animate={{ opacity: 1, y: 0, transitionEnd: { transform: 'none' } }}
            transition={{ duration: reducedMotion ? 0 : 0.48, delay: reducedMotion ? 0 : 0.24, ease: OB_EASE }}
          >
            <ErrorBoundary scope={tabTitle(tab, activeSession.title)} resetKey={tab} onReset={() => setTab('chat')}>
              {/* 视图切换：按 tab 重挂载，交叉淡入 + 轻微景深缩放（仅 opacity / transform） */}
              <motion.div
                key={tab}
                className="ws-view-stage"
                initial={reducedMotion ? false : { opacity: 0, y: 10, scale: 0.988 }}
                animate={{ opacity: 1, y: 0, scale: 1, transitionEnd: { transform: 'none' } }}
                transition={{ duration: 0.42, ease: OB_EASE }}
              >
                {renderMainContent()}
              </motion.div>
            </ErrorBoundary>
          </motion.div>

          {tab === 'chat' && !isWelcome && (
            <motion.div
              layoutId="composer-shell"
              className="composer-dock-shell"
              transition={reducedMotion ? { duration: 0.14 } : OB_SPRING}
            >
              <Composer
                variant="dock"
                value={input}
                onChange={setInput}
                onSend={(q) => runQuery(q)}
                onClearSession={handleNewChat}
                busy={busy}
                mode={mode}
                domain={domain}
                onDomain={setDomain}
              />
            </motion.div>
          )}
        </LayoutGroup>
      </div>
    </motion.div>
  );
}
