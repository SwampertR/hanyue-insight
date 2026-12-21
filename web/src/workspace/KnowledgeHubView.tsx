import {
  ArrowUpRight,
  BookOpen,
  Boxes,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Cpu,
  Database,
  Edit3,
  FileCode2,
  FileText,
  FolderKanban,
  FolderOpen,
  FolderPlus,
  FolderUp,
  Globe,
  Image as ImageIcon,
  KeyRound,
  Layers,
  Library,
  Loader2,
  Lock,
  MessageSquarePlus,
  Network,
  RefreshCw,
  Save,
  Search,
  Send,
  ShieldAlert,
  Sparkles,
  Terminal,
  Trash2,
  Upload,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { api, kbImportStream, kbQueryStream } from '../api';
import { KbKnowledgeGraph } from './KbKnowledgeGraph';
import { formatDurationSec } from './PipelineTrace';
import { safeHttpUrl, uid } from '../lib/format';
import type { Account, KbCitation, KbDomainCode, KbDomainInfo, KbDomainOption, KbGroup, KbImportTask, KbOverview, KbUnit, Mode } from '../types';
import { CountUp } from '../ui/CountUp';

interface Props {
  account: Account;
  mode: Mode;
  onToast: (msg: string, tone?: 'ok' | 'warn' | 'err') => void;
  onSwitchLogin: () => void;
}

interface KbTurn {
  id: string;
  question: string;
  status: 'running' | 'done' | 'error' | 'restricted';
  requestedDomain?: KbDomainCode;
  resolvedDomain?: string;
  domainLabel?: string;
  routeMode?: string;
  domainConfidence?: number | null;
  routeReason?: string;
  clarifyOptions?: KbDomainOption[];
  switchOptions?: KbDomainOption[];
  rejected?: boolean;
  rejectReason?: string;
  topScore?: number | null;
  enableWebSearch?: boolean;
  cached?: boolean;
  cacheNote?: string;
  doneList: string[];
  runningList: string[];
  durations?: Record<string, number>;
  answer: string;
  citations: KbCitation[];
  elapsedMs?: number;
  error?: string;
}

interface SseLogLine {
  ts: string;
  text: string;
  tone: 'info' | 'ok' | 'err';
}

interface UploadFileEntry {
  file: File;
  relPath: string;
}

interface LiveBatchTask extends KbImportTask {
  rel_path?: string;
  bundled_images?: number;
  bundled_zip?: boolean;
}

interface BatchSummary {
  folderName: string;
  totalDocs: number;
  matchedImages: number;
  skippedCount: number;
}

interface FsEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (cb: (f: File) => void, errCb?: (err: unknown) => void) => void;
  createReader?: () => { readEntries: (cb: (entries: FsEntryLike[]) => void, errCb?: (err: unknown) => void) => void };
}

async function readFsEntryRecursive(entry: FsEntryLike, prefix = ''): Promise<UploadFileEntry[]> {
  if (entry.isFile && entry.file) {
    return new Promise((resolve) => {
      entry.file!(
        (file) => resolve([{ file, relPath: prefix ? `${prefix}/${file.name}` : file.name }]),
        () => resolve([]),
      );
    });
  }
  if (entry.isDirectory && entry.createReader) {
    const dirPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
    const reader = entry.createReader();
    const allEntries: FsEntryLike[] = [];
    const readBatch = (): Promise<FsEntryLike[]> =>
      new Promise((resolve) => {
        reader.readEntries(
          (batch) => resolve(batch || []),
          () => resolve([]),
        );
      });
    for (;;) {
      const batch = await readBatch();
      if (!batch.length) break;
      allEntries.push(...batch);
    }
    const nested = await Promise.all(allEntries.map((child) => readFsEntryRecursive(child, dirPrefix)));
    return nested.flat();
  }
  return [];
}

async function extractDroppedFiles(dt: DataTransfer): Promise<UploadFileEntry[]> {
  const items = Array.from(dt.items || []);
  const entries: FsEntryLike[] = [];
  for (const item of items) {
    const withEntry = item as DataTransferItem & { webkitGetAsEntry?: () => FsEntryLike | null };
    if (typeof withEntry.webkitGetAsEntry === 'function') {
      const ent = withEntry.webkitGetAsEntry();
      if (ent) entries.push(ent);
    }
  }
  if (entries.length > 0) {
    const nested = await Promise.all(entries.map((ent) => readFsEntryRecursive(ent, '')));
    const flat = nested.flat();
    if (flat.length > 0) return flat;
  }
  return Array.from(dt.files || []).map((file) => {
    const withRel = file as File & { webkitRelativePath?: string };
    return { file, relPath: withRel.webkitRelativePath || file.name };
  });
}

const RAG_PIPELINE_STEPS_LOCAL = [
  '业务域路由',
  '确认问题产品',
  '切片搜索',
  '切片搜索(假设性文档)',
  '倒排融合',
  '重排序',
  '生成答案',
];

const RAG_PIPELINE_STEPS_WITH_MCP = [
  '业务域路由',
  '确认问题产品',
  '切片搜索',
  '切片搜索(假设性文档)',
  '网络搜索',
  '倒排融合',
  '重排序',
  '生成答案',
];

const FALLBACK_DOMAINS: KbDomainInfo[] = [
  { code: 'finance', name: '金融制度与财报', short_name: '金融制度', description: '上市银行财报、信贷风控与资管合规', accessible: true, group_count: 4, doc_count: 0, chunk_count: 0 },
  { code: 'schedule', name: '研发调度组件', short_name: '研发调度', description: 'JCS-Schedule 分布式调度、分片广播与故障转移', accessible: false, group_count: 1, doc_count: 0, chunk_count: 0 },
  { code: 'product', name: '产品使用手册', short_name: '产品手册', description: '越界问数平台操作指南与语义层配置', accessible: true, group_count: 1, doc_count: 0, chunk_count: 0 },
  { code: 'hr', name: '员工手册与行政', short_name: '员工手册', description: '考勤、年假病假与差旅报销标准', accessible: true, group_count: 1, doc_count: 0, chunk_count: 0 },
];

const DOMAIN_OPTIONS = [
  { value: 'finance', label: '金融制度与财报 (finance)' },
  { value: 'schedule', label: '研发调度组件 (schedule)' },
  { value: 'product', label: '产品使用手册 (product)' },
  { value: 'hr', label: '员工手册与行政 (hr)' },
];

const INGEST_PIPELINE_STEPS = [
  '上传文件',
  '检查文件',
  'PDF转Markdown',
  'Markdown图片处理',
  '文档切分',
  '主体名称识别',
  '向量生成',
  '导入向量数据库',
];

const OWNER_GROUP_OPTIONS = [
  { value: 'trial_readonly', label: '全行公开只读 (trial_readonly)' },
  { value: 'wealth_trade', label: '财富与交易组 (wealth_trade)' },
  { value: 'credit_risk', label: '信贷与风控组 (credit_risk)' },
  { value: 'super_admin', label: '超级管理员组 (super_admin)' },
];

function nowTimeStr() {
  const d = new Date();
  return d.toTimeString().slice(0, 8);
}

function renderMarkdownBlocks(text: string) {
  const lines = text.split('\n');
  return lines.map((line, i) => {
    const trimmed = line.trim();
    if (!trimmed) return <div key={i} className="kb-md-spacer" />;

    const formatInline = (raw: string) => {
      const parts = raw.split(/(\*\*[^*]+\*\*|\[资料\d+\])/g);
      return parts.map((p, idx) => {
        if (p.startsWith('**') && p.endsWith('**')) {
          return <strong key={idx}>{p.slice(2, -2)}</strong>;
        }
        if (/^\[资料\d+\]$/.test(p)) {
          return (
            <span key={idx} className="kb-cite-tag">
              {p}
            </span>
          );
        }
        return <span key={idx}>{p}</span>;
      });
    };

    if (trimmed.startsWith('#### ')) {
      return (
        <h5 key={i} className="kb-md-h3">
          {formatInline(trimmed.slice(5))}
        </h5>
      );
    }
    if (trimmed.startsWith('### ')) {
      return (
        <h5 key={i} className="kb-md-h3">
          {formatInline(trimmed.slice(4))}
        </h5>
      );
    }
    if (trimmed.startsWith('## ')) {
      return (
        <h4 key={i} className="kb-md-h2">
          {formatInline(trimmed.slice(3))}
        </h4>
      );
    }
    if (trimmed.startsWith('# ')) {
      return (
        <h3 key={i} className="kb-md-h1">
          {formatInline(trimmed.slice(2))}
        </h3>
      );
    }
    if (/^[-*•]\s+/.test(trimmed)) {
      return (
        <div key={i} className="kb-md-li">
          <span className="kb-md-dot" />
          <span>{formatInline(trimmed.replace(/^[-*•]\s+/, ''))}</span>
        </div>
      );
    }
    return (
      <p key={i} className="kb-md-p">
        {formatInline(trimmed)}
      </p>
    );
  });
}

export function KnowledgeHubView({ account, mode, onToast, onSwitchLogin }: Props) {
  const isAdmin = mode === 'live' && account.role === 'admin';
  const [subTab, setSubTab] = useState<'qa' | 'graph' | 'groups' | 'units' | 'import'>('qa');
  const [activeDomain, setActiveDomain] = useState<KbDomainCode>('auto');
  const [overview, setOverview] = useState<KbOverview | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(true);

  // RAG Q&A state
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [turns, setTurns] = useState<KbTurn[]>([]);
  const [queryText, setQueryText] = useState('');
  const [asking, setAsking] = useState(false);
  const [enableWebSearch, setEnableWebSearch] = useState(false);
  const [openCites, setOpenCites] = useState<Record<string, boolean>>({});
  const chatBottomRef = useRef<HTMLDivElement>(null);

  // Import + SSE stream state
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [targetGroupId, setTargetGroupId] = useState<number | ''>('');
  const [uploadModuleName, setUploadModuleName] = useState('');
  const [mdFilename, setMdFilename] = useState('商业银行信贷风控与不良资产五级分类手册.md');
  const [mdContent, setMdContent] = useState('');
  const [liveTasks, setLiveTasks] = useState<LiveBatchTask[]>([]);
  const [batchSummary, setBatchSummary] = useState<BatchSummary | null>(null);
  const [sseLogs, setSseLogs] = useState<SseLogLine[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const importAbortsRef = useRef<AbortController[]>([]);
  const ragAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => { ragAbortRef.current?.abort(); };
  }, []);

  // Knowledge Group CRUD state
  const [groupFormOpen, setGroupFormOpen] = useState(false);
  const [editingGroupId, setEditingGroupId] = useState<number | null>(null);
  const [gName, setGName] = useState('');
  const [gDesc, setGDesc] = useState('');
  const [gDomain, setGDomain] = useState<string>('finance');
  const [gOwner, setGOwner] = useState('trial_readonly');
  const [gVis, setGVis] = useState('public');
  const [gDefault, setGDefault] = useState(false);
  const [savingGroup, setSavingGroup] = useState(false);

  // Knowledge Units filter + edit + delete confirm state
  const [unitGroupFilter, setUnitGroupFilter] = useState<number | 'all'>('all');
  const [unitSearch, setUnitSearch] = useState('');
  const [editingUnit, setEditingUnit] = useState<KbUnit | null>(null);
  const [uName, setUName] = useState('');
  const [uGroupId, setUGroupId] = useState<number>(1);
  const [uStatus, setUStatus] = useState('active');
  const [uTagsStr, setUTagsStr] = useState('');
  const [savingUnit, setSavingUnit] = useState(false);
  const [confirmDeleteTitle, setConfirmDeleteTitle] = useState<string | null>(null);
  const [deletingTitle, setDeletingTitle] = useState<string | null>(null);

  const loadOverview = useCallback(async () => {
    setLoadingOverview(true);
    try {
      const data = await api.kbOverview();
      setOverview(data);
      setMdContent((prev) => prev || data.samples?.[0]?.content || '');
      if (data.samples?.[0]?.filename) {
        setMdFilename((prev) => prev || data.samples[0].filename);
      }
    } catch (err) {
      onToast((err as Error).message || '读取金融智库状态失败', 'err');
    } finally {
      setLoadingOverview(false);
    }
  }, [onToast]);

  useEffect(() => {
    loadOverview();
  }, [loadOverview]);

  useEffect(() => {
    const el = folderInputRef.current;
    if (el) {
      el.setAttribute('webkitdirectory', '');
      el.setAttribute('directory', '');
    }
  }, [subTab]);

  useEffect(() => {
    return () => {
      importAbortsRef.current.forEach((c) => c.abort());
      importAbortsRef.current = [];
    };
  }, []);

  const domains = useMemo(() => overview?.domains ?? FALLBACK_DOMAINS, [overview?.domains]);

  const activeDomainMeta = useMemo(() => {
    if (activeDomain === 'auto') {
      return { code: 'auto' as const, name: '全部自动路由', short_name: '全部域', description: '根据问题意图自动匹配最佳业务域（低置信度自动澄清）', accessible: true };
    }
    return domains.find((d) => d.code === activeDomain) ?? domains[0];
  }, [activeDomain, domains]);

  const filteredGroups = useMemo(() => {
    const list = overview?.groups ?? [];
    if (activeDomain === 'auto') return list;
    return list.filter((g) => (g.domain_code || 'finance') === activeDomain);
  }, [overview?.groups, activeDomain]);

  const filteredUnits = useMemo(() => {
    const list = overview?.units ?? [];
    const q = unitSearch.trim().toLowerCase();
    return list.filter((u) => {
      if (activeDomain !== 'auto' && (u.domain_code || 'finance') !== activeDomain) return false;
      if (unitGroupFilter !== 'all' && u.group_id !== unitGroupFilter) return false;
      if (!q) return true;
      return (
        u.unit_name.toLowerCase().includes(q) ||
        u.original_file_name.toLowerCase().includes(q) ||
        (u.group_name || '').toLowerCase().includes(q) ||
        (u.domain_label || '').toLowerCase().includes(q) ||
        (u.tags || []).some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [overview?.units, activeDomain, unitGroupFilter, unitSearch]);

  const selectDomain = useCallback(
    (code: KbDomainCode) => {
      setActiveDomain(code);
      setUnitGroupFilter('all');
      if (code !== 'auto') {
        const matchGroup = (overview?.groups ?? []).find((g) => (g.domain_code || 'finance') === code);
        if (matchGroup) setTargetGroupId(matchGroup.id);
      } else {
        setTargetGroupId('');
      }
    },
    [overview?.groups],
  );

  const appendSseLog = useCallback((line: SseLogLine) => {
    setSseLogs((prev) => {
      const next = [...prev, line];
      return next.length > 240 ? next.slice(next.length - 240) : next;
    });
  }, []);

  const startParallelImportSse = useCallback(
    async (
      tasksInput: {
        task_id: string;
        filename: string;
        rel_path?: string;
        bundled_images?: number;
        bundled_zip?: boolean;
        status?: string;
        error?: string;
      }[],
      summary?: BatchSummary | null,
    ) => {
      importAbortsRef.current.forEach((c) => c.abort());
      importAbortsRef.current = [];

      const initialTasks: LiveBatchTask[] = tasksInput.map((t, idx) => ({
        task_id: t.task_id || `failed-${idx}`,
        filename: t.filename,
        rel_path: t.rel_path,
        bundled_images: t.bundled_images || 0,
        bundled_zip: !!t.bundled_zip,
        status: t.status === 'failed' || !t.task_id ? 'failed' : 'processing',
        running_list: t.status === 'failed' || !t.task_id ? [] : ['上传文件'],
        done_list: [],
        durations: {},
        error: t.error || '',
      }));

      setLiveTasks(initialTasks);
      setBatchSummary(
        summary ?? {
          folderName: initialTasks.length === 1 ? initialTasks[0].filename : `并行导入（${initialTasks.length} 份）`,
          totalDocs: initialTasks.length,
          matchedImages: initialTasks.reduce((acc, x) => acc + (x.bundled_images || 0), 0),
          skippedCount: 0,
        },
      );

      const totalImgs = initialTasks.reduce((acc, x) => acc + (x.bundled_images || 0), 0);
      const initLogs: SseLogLine[] = [
        {
          ts: nowTimeStr(),
          text:
            initialTasks.length > 1
              ? `🚀 已建立 ${initialTasks.filter((x) => x.status !== 'failed').length} 路并行 SSE 导入通道` +
                (totalImgs > 0 ? `（已自动关联打包 ${totalImgs} 张 images/ 图片进入多模态处理）` : '')
              : `已建立 SSE 实时导入通道，任务 #${initialTasks[0]?.task_id}（${initialTasks[0]?.filename}）`,
          tone: 'info',
        },
      ];
      initialTasks.forEach((t) => {
        if (t.status === 'failed') {
          initLogs.push({ ts: nowTimeStr(), text: `[${t.filename}] ❌ 提交失败：${t.error || '未知错误'}`, tone: 'err' });
        } else if (t.bundled_images && t.bundled_images > 0) {
          initLogs.push({
            ts: nowTimeStr(),
            text: `[${t.filename}] 🖼 已自动打包 ${t.bundled_images} 张关联图片至 images/，将触发 Markdown图片处理 节点`,
            tone: 'info',
          });
        }
      });
      setSseLogs(initLogs);

      const runnable = initialTasks.filter((t) => t.status !== 'failed' && t.task_id && !t.task_id.startsWith('failed-'));
      if (runnable.length === 0) return;

      let okCount = 0;
      let failCount = initialTasks.length - runnable.length;

      const MAX_CONCURRENCY = 3;
      let cursor = 0;
      const runWorker = async () => {
        while (cursor < runnable.length) {
          const item = runnable[cursor++];
          const ctrl = new AbortController();
          importAbortsRef.current.push(ctrl);
          const prefix = initialTasks.length > 1 ? `[${item.filename}] ` : '';
          try {
            const finalRes = await kbImportStream(
              item.task_id,
              (ev, isFinal) => {
                setLiveTasks((prev) =>
                  prev.map((row) =>
                    row.task_id === item.task_id
                      ? { ...row, ...ev, filename: item.filename || ev.filename }
                      : row,
                  ),
                );
                if (ev.logs && ev.logs.length > 0) {
                  ev.logs.forEach((line) => {
                    appendSseLog({
                      ts: nowTimeStr(),
                      text: `${prefix}${line}`,
                      tone: line.startsWith('✓') ? 'ok' : 'info',
                    });
                  });
                }
                if (isFinal) {
                  if (ev.status === 'completed') {
                    appendSseLog({
                      ts: nowTimeStr(),
                      text: `${prefix}✅ 「${item.filename}」已向量化写入 Milvus 并同步至知识单元台账！`,
                      tone: 'ok',
                    });
                  } else if (ev.status === 'failed') {
                    appendSseLog({
                      ts: nowTimeStr(),
                      text: `${prefix}❌ 导入失败：${ev.error || '未知错误'}`,
                      tone: 'err',
                    });
                  }
                }
              },
              ctrl.signal,
            );
            if (finalRes.status === 'completed') okCount += 1;
            else failCount += 1;
          } catch (err) {
            if ((err as Error).name !== 'AbortError') {
              failCount += 1;
              setLiveTasks((prev) =>
                prev.map((row) =>
                  row.task_id === item.task_id
                    ? { ...row, status: 'failed', running_list: [], error: (err as Error).message }
                    : row,
                ),
              );
              appendSseLog({
                ts: nowTimeStr(),
                text: `${prefix}⚠ SSE 流中断：${(err as Error).message}`,
                tone: 'err',
              });
            }
          }
        }
      };
      await Promise.allSettled(
        Array.from({ length: Math.min(MAX_CONCURRENCY, runnable.length) }, () => runWorker()),
      );

      if (initialTasks.length === 1) {
        if (okCount === 1) {
          onToast(`「${initialTasks[0].filename}」已通过 SSE 完成向量化入库并同步至知识单元！`, 'ok');
        } else if (failCount > 0) {
          onToast(`「${initialTasks[0].filename}」导入失败，请查看 SSE 控制台日志。`, 'err');
        }
      } else {
        onToast(
          `并行入库完成：成功 ${okCount} / ${initialTasks.length} 份` + (failCount > 0 ? `（失败 ${failCount} 份）` : '，全部写入 Milvus！'),
          failCount > 0 && okCount === 0 ? 'err' : failCount > 0 ? 'warn' : 'ok',
        );
      }
      loadOverview();
    },
    [appendSseLog, loadOverview, onToast],
  );

  const handleUploadEntries = async (entries: UploadFileEntry[]) => {
    if (!isAdmin) {
      onToast('文档上传与 Milvus 向量入库仅向超级管理员开放。', 'warn');
      return;
    }
    if (!entries.length) return;

    const gid = targetGroupId ? Number(targetGroupId) : null;
    setUploading(true);
    try {
      const domArg = activeDomain !== 'auto' ? activeDomain : null;
      if (entries.length === 1 && !entries[0].relPath.includes('/')) {
        const res = await api.kbImportUpload(entries[0].file, gid, domArg, uploadModuleName);
        onToast(res.message || `已提交「${res.filename}」进入 SSE 实时入库流水线`, 'ok');
        if (res.task_id) {
          startParallelImportSse([{ task_id: res.task_id, filename: res.filename }], {
            folderName: res.filename,
            totalDocs: 1,
            matchedImages: 0,
            skippedCount: 0,
          });
        }
      } else {
        const res = await api.kbImportFolder(entries, gid, domArg, uploadModuleName);
        onToast(res.message || `已并行提交 ${res.submitted_count} 份文档进入 SSE 流水线`, res.ok ? 'ok' : 'err');
        if (res.tasks?.length) {
          startParallelImportSse(res.tasks, {
            folderName: res.folder_name,
            totalDocs: res.tasks.length,
            matchedImages: res.matched_images,
            skippedCount: res.skipped_count,
          });
        }
      }
    } catch (err) {
      onToast((err as Error).message || '文件/文件夹上传失败', 'err');
    } finally {
      setUploading(false);
    }
  };

  const onFileInput = (e: ChangeEvent<HTMLInputElement>) => {
    const list = Array.from(e.target.files || []).map((file) => ({
      file,
      relPath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
    }));
    if (list.length) handleUploadEntries(list);
    e.target.value = '';
  };

  const onFolderInput = (e: ChangeEvent<HTMLInputElement>) => {
    const list = Array.from(e.target.files || []).map((file) => ({
      file,
      relPath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
    }));
    if (list.length) handleUploadEntries(list);
    e.target.value = '';
  };

  const onDrop = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    const list = await extractDroppedFiles(e.dataTransfer);
    if (list.length) handleUploadEntries(list);
  };

  const handleMarkdownImport = async () => {
    if (!isAdmin) {
      onToast('Markdown 知识库入库仅向超级管理员开放。', 'warn');
      return;
    }
    if (!mdFilename.trim() || mdContent.trim().length < 10) {
      onToast('请填写文件名并输入至少 10 个字的 Markdown 金融知识内容。', 'warn');
      return;
    }
    setUploading(true);
    try {
      const domArg = activeDomain !== 'auto' ? activeDomain : null;
      const res = await api.kbImportMarkdown(
        mdFilename.trim(),
        mdContent,
        targetGroupId ? Number(targetGroupId) : null,
        domArg,
        uploadModuleName,
      );
      onToast(res.message || `已提交「${res.filename}」进入 SSE 实时入库流水线`, 'ok');
      if (res.task_id) {
        startParallelImportSse([{ task_id: res.task_id, filename: res.filename }], {
          folderName: res.filename,
          totalDocs: 1,
          matchedImages: 0,
          skippedCount: 0,
        });
      }
    } catch (err) {
      onToast((err as Error).message || 'Markdown 入库失败', 'err');
    } finally {
      setUploading(false);
    }
  };

  const handleDeleteDocument = async (title: string) => {
    if (!isAdmin) {
      onToast('删除文档仅向超级管理员开放。', 'warn');
      return;
    }
    setDeletingTitle(title);
    try {
      const res = await api.kbDeleteDocument(title);
      onToast(res.message || `已删除「${title}」`, 'ok');
      setConfirmDeleteTitle(null);
      await loadOverview();
    } catch (err) {
      onToast((err as Error).message || '删除文档失败', 'err');
    } finally {
      setDeletingTitle(null);
    }
  };

  // Group CRUD handlers
  const openCreateGroup = () => {
    setEditingGroupId(null);
    setGName('');
    setGDesc('');
    setGDomain(activeDomain === 'auto' ? 'finance' : activeDomain);
    setGOwner('wealth_trade');
    setGVis('public');
    setGDefault(false);
    setGroupFormOpen(true);
  };

  const openEditGroup = (g: KbGroup) => {
    setEditingGroupId(g.id);
    setGName(g.group_name);
    setGDesc(g.group_desc || '');
    setGDomain(g.domain_code || 'finance');
    setGOwner(g.owner_group || 'trial_readonly');
    setGVis(g.visibility || 'public');
    setGDefault(g.is_default === 1);
    setGroupFormOpen(true);
  };

  const submitGroupForm = async () => {
    if (!gName.trim()) {
      onToast('请输入知识组名称', 'warn');
      return;
    }
    setSavingGroup(true);
    try {
      const payload = {
        group_name: gName.trim(),
        group_desc: gDesc.trim(),
        domain_code: gDomain,
        owner_group: gOwner,
        visibility: gVis,
        is_default: gDefault,
      };
      if (editingGroupId) {
        const res = await api.kbUpdateGroup(editingGroupId, payload);
        onToast(res.message || '知识组已更新', 'ok');
      } else {
        const res = await api.kbCreateGroup(payload);
        onToast(res.message || '知识组已创建', 'ok');
      }
      setGroupFormOpen(false);
      await loadOverview();
    } catch (err) {
      onToast((err as Error).message || '保存知识组失败', 'err');
    } finally {
      setSavingGroup(false);
    }
  };

  const handleDeleteGroup = async (g: KbGroup) => {
    if (!window.confirm(`确定删除知识组「${g.group_name}」吗？组下如有文档请先确认迁移或清理。`)) return;
    try {
      const res = await api.kbDeleteGroup(g.id);
      onToast(res.message || '已删除知识组', 'ok');
      if (unitGroupFilter === g.id) setUnitGroupFilter('all');
      await loadOverview();
    } catch (err) {
      onToast((err as Error).message || '删除知识组失败', 'err');
    }
  };

  // Unit edit handlers
  const startEditUnit = (u: KbUnit) => {
    setEditingUnit(u);
    setUName(u.unit_name);
    setUGroupId(u.group_id);
    setUStatus(u.status || 'active');
    setUTagsStr((u.tags || []).join(', '));
  };

  const saveEditUnit = async () => {
    if (!editingUnit || !uName.trim()) return;
    setSavingUnit(true);
    try {
      const tags = uTagsStr
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await api.kbUpdateUnit(editingUnit.id, {
        unit_name: uName.trim(),
        group_id: uGroupId,
        status: uStatus,
        tags,
      });
      onToast(res.message || '知识单元已更新', 'ok');
      setEditingUnit(null);
      await loadOverview();
    } catch (err) {
      onToast((err as Error).message || '更新知识单元失败', 'err');
    } finally {
      setSavingUnit(false);
    }
  };

  const runRagQuery = async (rawQ?: string, overrideDomain?: KbDomainCode) => {
    const q = (rawQ ?? queryText).trim();
    if (!q || asking) return;
    const reqDomain = overrideDomain ?? activeDomain;
    if (overrideDomain && overrideDomain !== activeDomain) {
      setActiveDomain(overrideDomain);
    }
    setSubTab('qa');
    if (!rawQ) setQueryText('');

    const turnId = uid();
    const startedAt = Date.now();
    setAsking(true);
    setTurns((prev) => [
      ...prev,
      {
        id: turnId,
        question: q,
        status: 'running',
        requestedDomain: reqDomain,
        enableWebSearch: isAdmin ? enableWebSearch : false,
        doneList: [],
        runningList: [isAdmin ? '业务域路由' : '检索 FAQ 极速缓存'],
        durations: {},
        answer: '',
        citations: [],
      },
    ]);
    requestAnimationFrame(() => chatBottomRef.current?.scrollIntoView({ behavior: 'smooth' }));

    ragAbortRef.current?.abort();
    const ragCtrl = new AbortController();
    ragAbortRef.current = ragCtrl;
    try {
      const useMcp = isAdmin && enableWebSearch;
      const result = await kbQueryStream(
        q,
        sessionId,
        {
          domain: reqDomain,
          enableWebSearch: useMcp,
          onSubmitted: ({ session_id }) => { if (!ragCtrl.signal.aborted) setSessionId(session_id); },
          onProgress: (ev) => {
            if (ragCtrl.signal.aborted) return;
            setTurns((prev) =>
              prev.map((t) =>
                t.id === turnId
                  ? {
                      ...t,
                      doneList: ev.done_list,
                      runningList: ev.running_list,
                      durations: ev.durations ? { ...(t.durations ?? {}), ...ev.durations } : t.durations,
                    }
                  : t,
              ),
            );
          },
          onDelta: (delta) => {
            if (ragCtrl.signal.aborted) return;
            setTurns((prev) =>
              prev.map((t) => (t.id === turnId ? { ...t, answer: t.answer + delta } : t)),
            );
          },
        },
        ragCtrl.signal,
      );
      if (ragCtrl.signal.aborted) return;
      setSessionId(result.session_id);
      const isShortCircuit = result.route_mode === 'clarify' || result.route_mode === 'rbac_denied';
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turnId
            ? {
                ...t,
                status: result.error ? 'error' : 'done',
                cached: !!result.cached,
                cacheNote: result.note,
                resolvedDomain: result.domain,
                domainLabel: result.domain_label,
                routeMode: result.route_mode,
                domainConfidence: result.domain_confidence,
                routeReason: result.route_reason,
                clarifyOptions: result.clarify_options ?? [],
                switchOptions: result.switch_options ?? [],
                rejected: !!result.rejected,
                rejectReason: result.reject_reason,
                topScore: result.top_score,
                doneList: result.cached
                  ? ['命中 FAQ 极速缓存（0 Token）']
                  : isShortCircuit
                    ? ['业务域路由', '生成答案']
                    : t.doneList.length > 0
                      ? Array.from(new Set([...t.doneList, '生成答案']))
                      : useMcp
                        ? RAG_PIPELINE_STEPS_WITH_MCP
                        : RAG_PIPELINE_STEPS_LOCAL,
                runningList: [],
                durations: result.durations ? { ...(t.durations ?? {}), ...result.durations } : t.durations,
                answer: result.answer || t.answer,
                citations: result.citations || [],
                elapsedMs: Date.now() - startedAt,
                error: result.error,
              }
            : t,
        ),
      );
      if (result.citations?.length) {
        setOpenCites((prev) => ({ ...prev, [turnId]: true }));
      }
      requestAnimationFrame(() => chatBottomRef.current?.scrollIntoView({ behavior: 'smooth' }));
    } catch (err) {
      if ((err as Error).name === 'AbortError' || ragCtrl.signal.aborted) return;
      const status = (err as { status?: number }).status;
      const msg = (err as Error).message || '知识库检索失败';
      const isRbac = status === 403 && msg.includes('无权访问');
      const accessibleOpts: KbDomainOption[] = domains
        .filter((d) => d.accessible)
        .map((d) => ({ code: d.code, name: d.name, short_name: d.short_name }));
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turnId
            ? {
                ...t,
                status: status === 403 ? 'restricted' : 'error',
                routeMode: isRbac ? 'rbac_denied' : undefined,
                switchOptions: isRbac ? accessibleOpts : undefined,
                runningList: [],
                error: msg,
                elapsedMs: Date.now() - startedAt,
              }
            : t,
        ),
      );
    } finally {
      if (ragAbortRef.current === ragCtrl) { ragAbortRef.current = null; setAsking(false); }
    }
  };

  const quickFaqs = useMemo(() => {
    const all = overview?.faqs ?? [];
    if (activeDomain === 'auto') return all;
    return all.filter((f) => (f.domain || 'finance') === activeDomain);
  }, [overview?.faqs, activeDomain]);

  const activeDomainStats = useMemo(() => {
    if (activeDomain === 'auto') {
      return {
        groups: overview?.stats?.groups ?? 0,
        units: overview?.stats?.units ?? overview?.stats?.documents ?? 0,
        chunks: overview?.stats?.chunks ?? 0,
      };
    }
    const dom = domains.find((d) => d.code === activeDomain);
    return {
      groups: filteredGroups.length,
      units: filteredUnits.length,
      chunks: dom?.chunk_count ?? filteredUnits.reduce((acc, u) => acc + (u.chunk_count || 0), 0),
    };
  }, [activeDomain, domains, filteredGroups.length, filteredUnits, overview?.stats]);

  return (
    <div className="adm-page kb-page">
      {/* Hero Banner */}
      <div className="adm-card kb-hero">
        <div className="kb-hero-top">
          <div className="kb-hero-title">
            <div className="kb-emblem">
              <Library size={22} />
            </div>
            <div>
              <div className="kb-title-row">
                <h2>多域智库 · 企业级多域 RAG 知识库与治理引擎</h2>
                <span className={`kb-status-pill ${overview?.online ? 'ok' : 'warn'}`}>
                  <span className="kb-dot" />
                  {loadingOverview ? '检测引擎中…' : overview?.online ? 'LangGraph + Milvus 在线' : '引擎离线'}
                </span>
                <span className={`kb-perm-pill ${isAdmin ? 'admin' : 'readonly'}`}>
                  {isAdmin ? (
                    <>
                      <Zap size={11} /> 管理员 · 实时大模型 RAG & 全量运维已解锁
                    </>
                  ) : (
                    <>
                      <Lock size={11} /> 只读体验 · 热门 FAQ 0 Token 秒看（禁调大模型）
                    </>
                  )}
                </span>
              </div>
              <p>
                与「越界问数（MySQL 结构化查数）」形成双引擎互补：内置企业级 <strong>知识组 + 知识单元台账</strong>，支持{' '}
                <strong>.md / .pdf / .docx</strong> SSE 流式向量入库、Milvus 精准删除，以及{' '}
                默认 <strong>BGE 向量 + HyDE 双路召回</strong>（支持按需一键开启 <strong>MCP 联网</strong> 三路扩展）+ <strong>RRF + Rerank</strong> 可溯源文档问答。
              </p>
            </div>
          </div>

          <button type="button" className="adm-btn ghost sm" onClick={loadOverview} disabled={loadingOverview}>
            <RefreshCw size={13} className={loadingOverview ? 'spin' : ''} /> 刷新状态
          </button>
        </div>

        <div className="kb-arch-strip">
          <span className="kb-arch-chip">
            <Database size={12} /> 向量库：Milvus
          </span>
          <span className="kb-arch-chip">
            <Layers size={12} /> 原文存储：MinIO + MongoDB
          </span>
          <span className="kb-arch-chip">
            <Database size={12} /> 台账元数据：{overview?.engine?.meta_db || 'MySQL (finance_gov)'}
          </span>
          <span className="kb-arch-chip">
            <Cpu size={12} /> 编排：LangGraph SSE 实时流
          </span>
          <span className="kb-arch-chip">
            <Sparkles size={12} /> 默认：BGE 向量 + HyDE 双路（MCP 联网按需开关）
          </span>
        </div>

        <div className="kb-kpi-row four">
          <div className="kb-kpi ob-surface ob-surface--gold">
            <span>{activeDomain === 'auto' ? '知识组 (Groups)' : `${activeDomainMeta.short_name} · 知识组`}</span>
            <strong>
              <CountUp key={`kbg-${activeDomain}-${activeDomainStats.groups}`} value={activeDomainStats.groups} />
            </strong>
            <em>{activeDomain === 'auto' ? '业务域隔离与权限绑定' : `当前已筛选：${activeDomainMeta.name}`}</em>
          </div>
          <div className="kb-kpi ob-surface">
            <span>{activeDomain === 'auto' ? '知识单元 (Units)' : `${activeDomainMeta.short_name} · 知识单元`}</span>
            <strong>
              <CountUp
                key={`kbu-${activeDomain}-${activeDomainStats.units}`}
                value={activeDomainStats.units}
              />
            </strong>
            <em>{activeDomain === 'auto' ? '全库已建档入库文档' : `该域已入库文档数`}</em>
          </div>
          <div className="kb-kpi ob-surface">
            <span>Milvus 向量切片 (Chunks)</span>
            <strong>
              <CountUp key={`kbc-${activeDomain}-${activeDomainStats.chunks}`} value={activeDomainStats.chunks} />
            </strong>
            <em>BGE 向量 + 实体双集合索引</em>
          </div>
          <div className="kb-kpi ob-surface">
            <span>问答会话累计</span>
            <strong>
              <CountUp key={`kbs-${overview?.stats?.sessions ?? 0}`} value={overview?.stats?.sessions ?? 0} />
            </strong>
            <em>支持多轮上下文与原文溯源</em>
          </div>
        </div>
      </div>

      {/* Multi-Domain Switcher Capsule Bar */}
      <div className="kb-domain-bar" role="tablist" aria-label="知识域切换">
        <span className="kb-domain-bar-label">知识域：</span>
        <button
          type="button"
          role="tab"
          aria-selected={activeDomain === 'auto'}
          className={`kb-domain-pill ${activeDomain === 'auto' ? 'active' : ''}`}
          onClick={() => selectDomain('auto')}
        >
          <Sparkles size={13} />
          <span>全部自动路由</span>
          <em className="kb-domain-cnt num">{overview?.units?.length ?? 0}</em>
        </button>
        {domains.map((dom) => {
          const isActive = activeDomain === dom.code;
          const locked = !dom.accessible;
          return (
            <button
              key={dom.code}
              type="button"
              role="tab"
              aria-selected={isActive}
              title={locked ? `${dom.name}（受限权限域，当前账号无权访问）` : dom.description}
              className={`kb-domain-pill ${isActive ? 'active' : ''} ${locked ? 'locked' : ''}`}
              onClick={() => selectDomain(dom.code)}
            >
              {locked && <Lock size={11} />}
              <span>{dom.short_name}</span>
              <em className="kb-domain-cnt num">{dom.doc_count}</em>
            </button>
          );
        })}
      </div>

      {/* 5 Sub-navigation Tabs */}
      <div className="kb-tabs">
        <button type="button" className={`kb-tab ${subTab === 'qa' ? 'on' : ''}`} onClick={() => setSubTab('qa')}>
          <Search size={14} /> 知识库问答（{isAdmin ? 'RAG 实时检索' : 'FAQ 极速看'}）
        </button>
        <button type="button" className={`kb-tab ${subTab === 'graph' ? 'on' : ''}`} onClick={() => setSubTab('graph')}>
          <Network size={14} /> 知识图谱 (KG)
        </button>
        <button type="button" className={`kb-tab ${subTab === 'groups' ? 'on' : ''}`} onClick={() => setSubTab('groups')}>
          <FolderKanban size={14} /> 知识组管理 ({filteredGroups.length})
        </button>
        <button type="button" className={`kb-tab ${subTab === 'units' ? 'on' : ''}`} onClick={() => setSubTab('units')}>
          <Boxes size={14} /> 知识单元管理 ({filteredUnits.length})
        </button>
        <button type="button" className={`kb-tab ${subTab === 'import' ? 'on' : ''}`} onClick={() => setSubTab('import')}>
          <FolderUp size={14} /> 文档导入 · SSE 流水线
          {!isAdmin && <Lock size={11} className="kb-tab-lock" />}
        </button>
      </div>

      {/* ==================== TAB 1: RAG / FAQ Q&A ==================== */}
      {subTab === 'qa' && (
        <div className="adm-card kb-qa-shell">
          <div className="kb-qa-bar">
            <div className="kb-qa-bar-left">
              {isAdmin ? (
                <>
                  <Sparkles size={14} />
                  <span>
                    超级管理员模式 · 当前检索策略：
                    <strong>{enableWebSearch ? '三路并行（向量 + HyDE + MCP 联网）' : '双路极速（向量 + HyDE，MCP 联网默认关闭）'}</strong>
                  </span>
                </>
              ) : (
                <>
                  <Zap size={14} />
                  <span>只读体验模式：点击下方热门 FAQ 立即 0 Token 秒看答案与原文引用（不调用大模型，防刷算力）</span>
                </>
              )}
            </div>
            <div className="kb-qa-bar-right">
              {!isAdmin && (
                <button type="button" className="adm-btn primary sm" onClick={onSwitchLogin}>
                  <KeyRound size={12} /> 登录管理员解锁大模型
                </button>
              )}
              {turns.length > 0 && (
                <button
                  type="button"
                  className="adm-btn ghost sm"
                  onClick={() => {
                    ragAbortRef.current?.abort();
                    ragAbortRef.current = null;
                    setAsking(false);
                    setTurns([]);
                    setSessionId(null);
                  }}
                >
                  <MessageSquarePlus size={13} /> 清空会话
                </button>
              )}
            </div>
          </div>

          {turns.length === 0 ? (
            <div className="kb-qa-welcome">
              <h4>
                {activeDomain === 'auto'
                  ? isAdmin
                    ? '直接提问已入库的多域文档（自动意图路由）'
                    : '热门智库 FAQ · 一键秒看完整结论与原文溯源'
                  : `当前知识域：${activeDomainMeta.name}（${filteredUnits.length} 份文档）· ${isAdmin ? '定向 RAG 检索' : '域内 FAQ 极速看'}`}
              </h4>
              <p>
                {isAdmin
                  ? '默认走 BGE 向量 + HyDE 双路本地检索（6 步极速推理，不走公网）；点击下方「MCP 联网」开关即可按需扩展为三路并行召回（+ 实时联网搜索）。'
                  : '为保护大模型 Token 成本，访客与普通试用账号可直接点击以下高频金融 FAQ 极速查看结果；自由调用大模型仅向管理员开放。'}
              </p>
              <div className="kb-sample-grid">
                {quickFaqs.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="kb-sample-card ob-surface ob-report-card"
                    onClick={() => runRagQuery(item.question)}
                    disabled={asking}
                  >
                    <div className="kb-sample-top-row">
                      <span className="kb-sample-tag">{item.tag}</span>
                      {!isAdmin && <span className="kb-zero-tag">⚡ 0 Token 秒看</span>}
                    </div>
                    <strong>{item.question}</strong>
                    <span className="kb-sample-go">
                      {isAdmin ? '实时 RAG 检索' : '极速查看 FAQ 结果'} <ArrowUpRight size={13} />
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="kb-turns">
              {turns.map((turn) => {
                const citesOpen = !!openCites[turn.id];
                return (
                  <div key={turn.id} className="kb-turn">
                    <div className="kb-q-bubble">{turn.question}</div>

                    {turn.status === 'restricted' ? (
                      <div className="kb-restrict-card">
                        <div className="kb-restrict-head">
                          <ShieldAlert size={16} />
                          <strong>
                            {turn.routeMode === 'rbac_denied'
                              ? 'RBAC 知识域权限拦截 · 服务端强制隔离'
                              : '大模型调用已拦截 · 算力与权限保护'}
                          </strong>
                        </div>
                        <p>{turn.error}</p>
                        {turn.switchOptions && turn.switchOptions.length > 0 && (
                          <div className="kb-action-chips">
                            <span className="kb-action-label">切换到已授权知识域：</span>
                            {turn.switchOptions.map((opt) => (
                              <button
                                key={opt.code}
                                type="button"
                                className="kb-action-chip"
                                onClick={() => selectDomain(opt.code)}
                              >
                                <Layers size={12} /> {opt.short_name || opt.name}
                              </button>
                            ))}
                          </div>
                        )}
                        <div className="kb-restrict-pills">
                          {quickFaqs.map((f) => (
                            <button
                              key={f.id}
                              type="button"
                              className="kb-tpl-pill"
                              onClick={() => runRagQuery(f.question)}
                            >
                              <Zap size={12} /> {f.question}
                            </button>
                          ))}
                        </div>
                        <div className="kb-restrict-actions">
                          <button type="button" className="adm-btn primary sm" onClick={onSwitchLogin}>
                            <KeyRound size={13} /> 切换管理员解锁实时大模型
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        {turn.cached ? (
                          <div className="kb-cache-strip ob-cache-strip">
                            <Zap size={13} className="ob-cache-bolt" />
                            <span>{turn.cacheNote || '命中金融智库 FAQ 极速缓存（0 Token 消耗）'}</span>
                            {turn.elapsedMs != null && <em className="kb-elapsed num">{turn.elapsedMs}ms</em>}
                          </div>
                        ) : (
                          <div className="kb-pipe-box ob-pipe-box">
                            <div className="kb-pipe-head">
                              <div className="kb-pipe-head-left">
                                <span>
                                  {turn.status === 'running' ? (
                                    <>
                                      <Loader2 size={13} className="spin" /> LangGraph 检索推理中…
                                    </>
                                  ) : turn.status === 'error' ? (
                                    <>
                                      <XCircle size={13} /> 检索出现异常
                                    </>
                                  ) : (
                                    <>
                                      <CheckCircle2 size={13} /> LangGraph 检索完成
                                    </>
                                  )}
                                </span>
                                <span className={`kb-mode-badge ${turn.enableWebSearch ? 'mcp' : 'local'}`}>
                                  {turn.enableWebSearch ? (
                                    <>
                                      <Globe size={11} /> 三路 · 向量 + HyDE + MCP 联网
                                    </>
                                  ) : (
                                    <>
                                      <Database size={11} /> 双路 · 向量 + HyDE
                                    </>
                                  )}
                                </span>
                                {turn.routeMode && (
                                  <span
                                    className={`kb-route-badge ${
                                      turn.routeMode === 'rbac_denied'
                                        ? 'rbac'
                                        : turn.routeMode === 'clarify'
                                          ? 'clarify'
                                          : turn.rejected
                                            ? 'rejected'
                                            : turn.routeMode === 'explicit'
                                              ? 'explicit'
                                              : 'auto'
                                    }`}
                                    title={turn.routeReason || ''}
                                  >
                                    {turn.routeMode === 'rbac_denied'
                                      ? 'RBAC 权限拦截'
                                      : turn.routeMode === 'clarify'
                                        ? '低置信度澄清'
                                        : turn.rejected
                                          ? `低分拒答${typeof turn.topScore === 'number' ? ` (${turn.topScore.toFixed(2)})` : ''}`
                                          : turn.routeMode === 'explicit'
                                            ? `显式选域 · ${turn.domainLabel || turn.resolvedDomain || ''}`
                                            : `自动路由 · ${turn.domainLabel || turn.resolvedDomain || ''}${
                                                typeof turn.domainConfidence === 'number'
                                                  ? ` ${Math.round(turn.domainConfidence * 100)}%`
                                                  : ''
                                              }`}
                                  </span>
                                )}
                              </div>
                              {turn.elapsedMs != null && (() => {
                                const nodeSum = Object.values(turn.durations ?? {}).reduce(
                                  (acc, v) => acc + (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0),
                                  0,
                                );
                                return (
                                  <em
                                    className="kb-elapsed num"
                                    title={
                                      nodeSum > 0
                                        ? `端到端耗时 ${(turn.elapsedMs / 1000).toFixed(2)}s · 各节点累计 ${nodeSum.toFixed(2)}s`
                                        : `端到端耗时 ${(turn.elapsedMs / 1000).toFixed(2)}s`
                                    }
                                  >
                                    {(turn.elapsedMs / 1000).toFixed(2)}s
                                  </em>
                                );
                              })()}
                            </div>
                            <div className="kb-pipe-steps ob-pipe-flow">
                              {(turn.enableWebSearch ? RAG_PIPELINE_STEPS_WITH_MCP : RAG_PIPELINE_STEPS_LOCAL).map((step, sIdx, arr) => {
                                const isDone = turn.doneList.includes(step);
                                const isRun = turn.runningList.includes(step);
                                const durSec = turn.durations?.[step];
                                const hasDur = typeof durSec === 'number' && Number.isFinite(durSec) && durSec >= 0;
                                return (
                                  <span key={step} className="kb-pipe-node-wrap">
                                    <span
                                      className={`kb-pipe-step ${isDone ? 'done' : isRun ? 'running' : ''}`}
                                      title={
                                        hasDur
                                          ? `${step} · 耗时 ${durSec.toFixed(3)}s (${(durSec * 1000).toFixed(1)}ms)`
                                          : step
                                      }
                                    >
                                      {isDone ? (
                                        <CheckCircle2 size={11} />
                                      ) : isRun ? (
                                        <Loader2 size={11} className="spin" />
                                      ) : (
                                        <span className="kb-step-dot" />
                                      )}
                                      {step}
                                      {hasDur && <em className="kb-step-dur">{formatDurationSec(durSec)}</em>}
                                    </span>
                                    {sIdx < arr.length - 1 && (
                                      <span className={`kb-pipe-conn ${isDone ? 'lit' : isRun ? 'flowing' : ''}`} aria-hidden="true" />
                                    )}
                                  </span>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        <div className="kb-ans-card">
                          {turn.answer ? (
                            <div className="kb-md-body">{renderMarkdownBlocks(turn.answer)}</div>
                          ) : turn.status === 'running' ? (
                            <div className="kb-ans-waiting">正在融合多路检索切片并生成金融专业回答…</div>
                          ) : (
                            <div className="kb-ans-err">{turn.error || '未能生成有效回答，请重试。'}</div>
                          )}

                          {turn.clarifyOptions && turn.clarifyOptions.length > 0 && (
                            <div className="kb-action-chips clarify">
                              <span className="kb-action-label">请点击目标知识域继续精准检索：</span>
                              {turn.clarifyOptions.map((opt) => (
                                <button
                                  key={opt.code}
                                  type="button"
                                  className="kb-action-chip primary"
                                  disabled={asking}
                                  onClick={() => runRagQuery(turn.question, opt.code)}
                                >
                                  <Sparkles size={12} /> {opt.name}
                                </button>
                              ))}
                            </div>
                          )}

                          {turn.switchOptions && turn.switchOptions.length > 0 && (
                            <div className="kb-action-chips switch">
                              <span className="kb-action-label">当前域未命中高相关资料，一键切换其他知识域重检：</span>
                              {turn.switchOptions.map((opt) => (
                                <button
                                  key={opt.code}
                                  type="button"
                                  className="kb-action-chip"
                                  disabled={asking}
                                  onClick={() => runRagQuery(turn.question, opt.code)}
                                >
                                  <ArrowUpRight size={12} /> 切至「{opt.short_name || opt.name}」重检
                                </button>
                              ))}
                            </div>
                          )}

                          {turn.citations.length > 0 && (
                            <div className="kb-cites-wrap">
                              <button
                                type="button"
                                className="kb-cites-toggle"
                                onClick={() =>
                                  setOpenCites((prev) => ({ ...prev, [turn.id]: !prev[turn.id] }))
                                }
                              >
                                <span>
                                  <FileText size={13} /> 原文引用溯源（命中 {turn.citations.length} 条高相关切片）
                                </span>
                                {citesOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                              </button>

                                {citesOpen && (
                                <div className="kb-cites-list">
                                  {turn.citations.map((c) => {
                                    const numScore = typeof c.score === 'number' ? c.score : Number(c.score);
                                    const confidencePct = Number.isFinite(numScore)
                                      ? Math.max(8, Math.min(100, Math.round((numScore > 1 ? numScore : numScore * 100))))
                                      : 78;
                                    const isWeb = c.category === '网络资料' || Boolean(c.url);
                                    return (
                                      <div key={`${c.index}-${c.title}`} className="kb-cite-item ob-cite-item">
                                        <div className="kb-cite-head">
                                          <span className="kb-cite-idx">资料 {c.index}</span>
                                          {safeHttpUrl(c.url) ? (
                                            <a
                                              href={safeHttpUrl(c.url)!}
                                              target="_blank"
                                              rel="noopener noreferrer"
                                              style={{ color: 'var(--ws-accent)', fontWeight: 600, textDecoration: 'underline' }}
                                            >
                                              {c.title}
                                            </a>
                                          ) : (
                                            <strong>{c.title}</strong>
                                          )}
                                          <span
                                            className="kb-cite-cat"
                                            style={
                                              isWeb
                                                ? {
                                                    background: 'rgba(14, 165, 233, 0.16)',
                                                    color: '#38bdf8',
                                                    borderColor: 'rgba(56, 189, 248, 0.35)',
                                                  }
                                                : undefined
                                            }
                                          >
                                            {isWeb ? 'MCP 联网资料' : c.category}
                                          </span>
                                          <span className="kb-cite-score num">
                                            {Number.isFinite(numScore)
                                              ? `置信度 ${confidencePct}%`
                                              : '融合召回'}
                                          </span>
                                        </div>
                                        <div className="kb-cite-meter" aria-hidden="true">
                                          <div
                                            className={`kb-cite-meter-fill ${confidencePct >= 82 ? 'high' : ''}`}
                                            style={{ width: `${confidencePct}%` }}
                                          />
                                        </div>
                                        <p>{c.excerpt}</p>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
              <div ref={chatBottomRef} />
            </div>
          )}

          {/* Quick FAQ strip when conversation has turns */}
          {turns.length > 0 && quickFaqs.length > 0 && (
            <div className="kb-inline-faq-row">
              <span>⚡ 热门 FAQ：</span>
              {quickFaqs.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  className="kb-inline-faq-btn"
                  disabled={asking}
                  onClick={() => runRagQuery(f.question)}
                >
                  {f.tag} · {f.question.slice(0, 18)}…
                </button>
              ))}
            </div>
          )}

          <form
            className="kb-composer"
            onSubmit={(e) => {
              e.preventDefault();
              runRagQuery();
            }}
          >
            <button
              type="button"
              className={`kb-mcp-toggle ${enableWebSearch && isAdmin ? 'on' : ''}`}
              disabled={asking}
              title={
                isAdmin
                  ? enableWebSearch
                    ? '已开启 MCP 联网搜索（三路检索：向量 + HyDE + MCP 联网），点击关闭切回双路本地极速检索'
                    : '默认关闭（双路检索：向量 + HyDE，响应更快），点击开启 MCP 实时联网三路检索'
                  : 'MCP 联网三路检索仅向管理员开放'
              }
              onClick={() => {
                if (!isAdmin) {
                  onToast('MCP 联网搜索仅向管理员开放，当前只读模式支持热门 FAQ 0 Token 秒看。', 'warn');
                  return;
                }
                const next = !enableWebSearch;
                setEnableWebSearch(next);
                onToast(
                  next
                    ? '已开启 MCP 联网搜索：切换为三路并行检索（向量 + HyDE + MCP 联网）'
                    : '已关闭 MCP 联网搜索：恢复默认双路检索（向量 + HyDE）',
                  'ok',
                );
              }}
            >
              <Globe size={14} />
              <span>MCP 联网</span>
              <span className="kb-mcp-state">{enableWebSearch && isAdmin ? '开' : '关'}</span>
            </button>
            <input
              type="text"
              value={queryText}
              onChange={(e) => setQueryText(e.target.value)}
              placeholder={
                isAdmin
                  ? enableWebSearch
                    ? '向金融智库提问（已开启 MCP 联网 · 三路并行：向量 + HyDE + MCP）…'
                    : '向金融智库提问（默认双路检索：BGE 向量 + HyDE，可点左侧按钮按需开启 MCP 联网）…'
                  : '只读模式：自由调用大模型已锁定，请点上方热门 FAQ 秒看结果（或输入测试拦截效果）…'
              }
              disabled={asking}
            />
            <button type="submit" className="adm-btn primary" disabled={asking || !queryText.trim()}>
              {asking ? <Loader2 size={14} className="spin" /> : isAdmin ? <Send size={14} /> : <Lock size={14} />}
              <span>{asking ? '检索中' : isAdmin ? '知识库检索' : '提交检测'}</span>
            </button>
          </form>
        </div>
      )}

      {/* ==================== TAB KG: FINANCIAL KNOWLEDGE GRAPH ==================== */}
      {subTab === 'graph' && (
        <KbKnowledgeGraph
          isAdmin={isAdmin}
          activeDomain={activeDomain}
          domainLabel={activeDomainMeta.name}
          onToast={onToast}
          onAskRag={(q) => runRagQuery(q)}
        />
      )}

      {/* ==================== TAB 2: KNOWLEDGE GROUPS (KMP) ==================== */}
      {subTab === 'groups' && (
        <div className="kb-import-stack">
          <div className="adm-card">
            <div className="adm-card-head">
              <div>
                <h3>知识组管理（Knowledge Groups）</h3>
                <p>按银行业务域划分金融知识资产集合，绑定 RBAC 权限组与可见范围；默认金融知识组受系统保护不可删除。</p>
              </div>
              {isAdmin ? (
                <button type="button" className="adm-btn primary sm" onClick={openCreateGroup}>
                  <FolderPlus size={14} /> 新建知识组
                </button>
              ) : (
                <span className="kb-ro-pill">
                  <Lock size={11} /> 仅管理员可新建/编辑
                </span>
              )}
            </div>

            {groupFormOpen && isAdmin && (
              <div className="kb-inline-form">
                <div className="kb-inline-form-head">
                  <strong>{editingGroupId ? '编辑知识组' : '新建金融知识组'}</strong>
                  <button type="button" className="adm-btn ghost sm" onClick={() => setGroupFormOpen(false)}>
                    <X size={13} /> 取消
                  </button>
                </div>
                <div className="kb-form-grid">
                  <label className="kb-field-label">
                    <span>知识组名称 *</span>
                    <input
                      type="text"
                      className="adm-input"
                      value={gName}
                      onChange={(e) => setGName(e.target.value)}
                      placeholder="例如：同业投研与宏观政策组"
                    />
                  </label>
                  <label className="kb-field-label">
                    <span>所属知识域 (Milvus 分区)</span>
                    <select className="adm-input" value={gDomain} onChange={(e) => setGDomain(e.target.value)}>
                      {DOMAIN_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="kb-field-label">
                    <span>归属 RBAC 权限组</span>
                    <select className="adm-input" value={gOwner} onChange={(e) => setGOwner(e.target.value)}>
                      {OWNER_GROUP_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="kb-field-label">
                    <span>可见范围</span>
                    <select className="adm-input" value={gVis} onChange={(e) => setGVis(e.target.value)}>
                      <option value="public">全行公开只读 (public)</option>
                      <option value="restricted">仅授权组可见 (restricted)</option>
                    </select>
                  </label>
                  <label className="kb-field-label kb-span-full">
                    <span>知识组说明</span>
                    <input
                      type="text"
                      className="adm-input"
                      value={gDesc}
                      onChange={(e) => setGDesc(e.target.value)}
                      placeholder="简述该知识组收录的金融文档类型与业务用途…"
                    />
                  </label>
                </div>
                <div className="kb-md-actions">
                  <label className="kb-check-label">
                    <input type="checkbox" checked={gDefault} onChange={(e) => setGDefault(e.target.checked)} />
                    <span>设为默认知识组</span>
                  </label>
                  <button type="button" className="adm-btn primary sm" onClick={submitGroupForm} disabled={savingGroup}>
                    <Save size={13} /> {savingGroup ? '保存中…' : '保存知识组'}
                  </button>
                </div>
              </div>
            )}

            <div className="kb-group-grid">
              {filteredGroups.map((g) => (
                <div key={g.id} className={`kb-group-card ob-surface ob-report-card ${g.is_default ? 'is-def ob-surface--gold' : ''}`}>
                  <div className="kb-group-top">
                    <div className="kb-group-title">
                      <FolderKanban size={16} />
                      <strong>{g.group_name}</strong>
                    </div>
                    <div className="kb-group-badges">
                      {g.domain_label && <span className="kb-domain-tag">{g.domain_label}</span>}
                      {g.is_default === 1 && <span className="kb-badge-def">默认组</span>}
                      <span className={`kb-badge-vis ${g.visibility}`}>
                        {g.visibility === 'restricted' ? '受限' : '公开'}
                      </span>
                    </div>
                  </div>
                  <p className="kb-group-desc">{g.group_desc || '暂无说明'}</p>
                  <div className="kb-group-metrics">
                    <span>知识单元：{g.unit_count}</span>
                    <span>向量切片：{g.chunk_count}</span>
                    <span>{(g.char_count / 1000).toFixed(1)}k 字</span>
                  </div>
                  <div className="kb-group-foot">
                    <span className="kb-group-owner">权限组：{g.owner_group}</span>
                    <div className="kb-group-actions">
                      <button
                        type="button"
                        className="adm-btn ghost sm"
                        onClick={() => {
                          setUnitGroupFilter(g.id);
                          setSubTab('units');
                        }}
                      >
                        查看单元
                      </button>
                      {isAdmin && (
                        <>
                          <button type="button" className="adm-btn ghost sm" onClick={() => openEditGroup(g)} title="编辑知识组">
                            <Edit3 size={12} />
                          </button>
                          {g.is_default !== 1 && (
                            <button
                              type="button"
                              className="adm-btn ghost sm danger"
                              onClick={() => handleDeleteGroup(g)}
                              title="删除知识组（下属单元自动归入默认组）"
                            >
                              <Trash2 size={12} />
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ==================== TAB 3: KNOWLEDGE UNITS (KMP) ==================== */}
      {subTab === 'units' && (
        <div className="kb-import-stack">
          <div className="adm-card">
            <div className="adm-card-head">
              <div>
                <h3>知识单元管理（Knowledge Units）</h3>
                <p>
                  与 Milvus 向量库实时双向同步的文档资产台账；管理员可随时编辑单元归属或一键彻底删除文档（同步清除 Milvus 向量切片）。
                </p>
              </div>
              {isAdmin && (
                <button type="button" className="adm-btn primary sm" onClick={() => setSubTab('import')}>
                  <FolderUp size={13} /> 导入新文档
                </button>
              )}
            </div>

            <div className="kb-unit-toolbar">
              <select
                className="adm-input kb-filter-select"
                value={unitGroupFilter}
                onChange={(e) => setUnitGroupFilter(e.target.value === 'all' ? 'all' : Number(e.target.value))}
              >
                <option value="all">
                  {activeDomain === 'auto' ? `全部知识组 (${overview?.units?.length ?? 0})` : `${activeDomainMeta.short_name} · 全部知识组 (${activeDomainStats.units})`}
                </option>
                {filteredGroups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.group_name} ({g.unit_count})
                  </option>
                ))}
              </select>
              <input
                type="text"
                className="adm-input kb-search-input"
                value={unitSearch}
                onChange={(e) => setUnitSearch(e.target.value)}
                placeholder="搜索知识单元名称、原始文件名或标签…"
              />
            </div>

            {editingUnit && isAdmin && (
              <div className="kb-inline-form">
                <div className="kb-inline-form-head">
                  <strong>编辑知识单元 · #{editingUnit.id}</strong>
                  <button type="button" className="adm-btn ghost sm" onClick={() => setEditingUnit(null)}>
                    <X size={13} /> 取消
                  </button>
                </div>
                <div className="kb-form-grid">
                  <label className="kb-field-label">
                    <span>知识单元展示名称</span>
                    <input type="text" className="adm-input" value={uName} onChange={(e) => setUName(e.target.value)} />
                  </label>
                  <label className="kb-field-label">
                    <span>所属知识组</span>
                    <select className="adm-input" value={uGroupId} onChange={(e) => setUGroupId(Number(e.target.value))}>
                      {(overview?.groups ?? []).map((g) => (
                        <option key={g.id} value={g.id}>
                          {g.group_name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="kb-field-label">
                    <span>发布状态</span>
                    <select className="adm-input" value={uStatus} onChange={(e) => setUStatus(e.target.value)}>
                      <option value="active">已发布 (active)</option>
                      <option value="disabled">已停用 (disabled)</option>
                    </select>
                  </label>
                  <label className="kb-field-label kb-span-full">
                    <span>业务标签（逗号分隔）</span>
                    <input
                      type="text"
                      className="adm-input"
                      value={uTagsStr}
                      onChange={(e) => setUTagsStr(e.target.value)}
                      placeholder="例如：2026Q1, 银行财报, 上市公司"
                    />
                  </label>
                </div>
                <div className="kb-md-actions">
                  <span className="kb-char-hint">SHA-256：{(editingUnit.file_sha256 || '—').slice(0, 16)}…（建档后只读）</span>
                  <button type="button" className="adm-btn primary sm" onClick={saveEditUnit} disabled={savingUnit}>
                    <Save size={13} /> {savingUnit ? '保存中…' : '保存变更'}
                  </button>
                </div>
              </div>
            )}

            <div className="adm-table-wrap">
              <table className="adm-table">
                <thead>
                  <tr>
                    <th>知识单元名称 / 标签</th>
                    <th>所属知识组</th>
                    <th>类型 / SHA-256</th>
                    <th>向量切片 / 字数</th>
                    <th>状态</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredUnits.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="kb-empty-td">
                        当前筛选条件下暂无知识单元
                      </td>
                    </tr>
                  ) : (
                    filteredUnits.map((u) => {
                      const isConfirming = confirmDeleteTitle === u.document_id;
                      const isDeleting = deletingTitle === u.document_id;
                      return (
                        <tr key={u.id}>
                          <td>
                            <div className="kb-unit-cell">
                              <strong>{u.unit_name}</strong>
                              <span className="kb-unit-file">{u.original_file_name}</span>
                              {u.tags && u.tags.length > 0 && (
                                <div className="kb-unit-tags">
                                  {u.tags.map((t) => (
                                    <span key={t} className="kb-dur-pill">
                                      {t}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                          </td>
                          <td>
                            <div className="kb-unit-cell">
                              <span className="kb-group-pill">{u.group_name || '默认金融知识组'}</span>
                              {u.domain_label && <span className="kb-domain-tag sm">{u.domain_label}</span>}
                            </div>
                          </td>
                          <td>
                            <div className="kb-type-cell">
                              <span className="kb-doc-ext">{(u.file_type || 'doc').toUpperCase()}</span>
                              <code title={u.file_sha256 || ''}>{u.file_sha256 ? `${u.file_sha256.slice(0, 10)}…` : '—'}</code>
                            </div>
                          </td>
                          <td>
                            <div className="kb-metric-cell">
                              <strong>{u.chunk_count} chunks</strong>
                              <span>{(u.total_text_length / 1000).toFixed(1)}k 字</span>
                            </div>
                          </td>
                          <td>
                            <span className={`kb-task-badge ${u.status === 'disabled' ? 'failed' : 'completed'}`}>
                              {u.status === 'disabled' ? '已停用' : '已发布'}
                            </span>
                          </td>
                          <td>
                            <div className="kb-unit-ops">
                              {isAdmin ? (
                                <>
                                  <button
                                    type="button"
                                    className="adm-btn ghost sm"
                                    onClick={() => runRagQuery(`请总结《${u.unit_name}》的核心要点`)}
                                    title="基于此单元发起实时 RAG 检索"
                                  >
                                    <Search size={12} /> 提问
                                  </button>
                                  <button
                                    type="button"
                                    className="adm-btn ghost sm"
                                    onClick={() => startEditUnit(u)}
                                    title="编辑知识单元名称与所属知识组"
                                  >
                                    <Edit3 size={12} /> 编辑
                                  </button>
                                  {isConfirming ? (
                                    <>
                                      <button
                                        type="button"
                                        className="adm-btn danger sm"
                                        disabled={isDeleting}
                                        onClick={() => handleDeleteDocument(u.document_id)}
                                      >
                                        {isDeleting ? <Loader2 size={12} className="spin" /> : <Trash2 size={12} />}{' '}
                                        确认删除
                                      </button>
                                      <button
                                        type="button"
                                        className="adm-btn ghost sm"
                                        onClick={() => setConfirmDeleteTitle(null)}
                                      >
                                        取消
                                      </button>
                                    </>
                                  ) : (
                                    <button
                                      type="button"
                                      className="adm-btn ghost sm danger"
                                      onClick={() => setConfirmDeleteTitle(u.document_id)}
                                      title="彻底删除文档并清除 Milvus 向量"
                                    >
                                      <Trash2 size={12} /> 删除
                                    </button>
                                  )}
                                </>
                              ) : (
                                <span className="kb-ro-pill">
                                  <Lock size={11} /> 只读浏览
                                </span>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ==================== TAB 4: IMPORT WITH REAL SSE STREAM ==================== */}
      {subTab === 'import' && (
        <div className="kb-import-stack">
          {!isAdmin && (
            <div className="adm-card kb-lock-banner">
              <div className="kb-lock-banner-left">
                <Lock size={18} />
                <div>
                  <strong>文档上传与 Milvus 向量入库仅向超级管理员开放</strong>
                  <p>
                    当前处于{mode === 'demo' ? '游客只读试用' : '普通试用账号'}状态，可浏览入库链路与历史记录；登录{' '}
                    管理员账号后即可上传 <code>.md</code> / <code>.pdf</code> 并观看 SSE 实时向量入库流水线。
                  </p>
                </div>
              </div>
              <button type="button" className="adm-btn primary sm" onClick={onSwitchLogin}>
                <KeyRound size={13} /> 切换管理员登录
              </button>
            </div>
          )}

          {/* Target Knowledge Group Selector */}
          <div className="adm-card kb-target-group-bar">
            <div className="kb-target-left">
              <FolderKanban size={16} />
              <div>
                <strong>入库归属知识组</strong>
                <span>导入完成后的知识单元将自动建档至选定知识组（选“智能匹配”则按业务关键词自动归类）</span>
              </div>
            </div>
            <div className="kb-target-controls">
              <select
                className="adm-input kb-filter-select"
                value={targetGroupId}
                disabled={!isAdmin}
                onChange={(e) => {
                  const v = e.target.value ? Number(e.target.value) : '';
                  setTargetGroupId(v);
                  if (v) {
                    const hit = (overview?.groups ?? []).find((x) => x.id === v);
                    if (hit?.domain_code) setActiveDomain(hit.domain_code as KbDomainCode);
                  }
                }}
              >
                <option value="">智能自动匹配知识组（当前域：{activeDomainMeta.short_name}）</option>
                {(overview?.groups ?? []).map((g) => (
                  <option key={g.id} value={g.id}>
                    [{g.domain_label || g.domain_code || '金融制度'}] {g.group_name}
                  </option>
                ))}
              </select>
              <input
                type="text"
                className="adm-input kb-module-input"
                value={uploadModuleName}
                disabled={!isAdmin}
                onChange={(e) => setUploadModuleName(e.target.value)}
                placeholder="可选：模块标签（如 JCS-Schedule / 差旅制度）"
              />
            </div>
          </div>

          <div className="kb-import-grid">
            <div className="adm-card kb-upload-card">
              <div className="adm-card-head">
                <div>
                  <h3>上传本地金融文档 / 整个文件夹（支持 MD + images/ 并行入库）</h3>
                  <p>支持单文件、多选或整个文件夹拖入；自动识别 Markdown 与同级 images/ 图片打包多模态处理，并行追踪各阶段耗时</p>
                </div>
              </div>

              <div
                className={`kb-dropzone ob-dropzone ${dragOver ? 'over' : ''} ${!isAdmin ? 'disabled' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (isAdmin) setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={onDrop}
                onClick={() => {
                  if (!isAdmin) {
                    onToast('仅超级管理员可上传文档入库。', 'warn');
                    return;
                  }
                  fileInputRef.current?.click();
                }}
              >
                {dragOver && (
                  <span className="kb-drop-ripple" aria-hidden="true">
                    <i />
                    <i />
                  </span>
                )}
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept=".md,.pdf,.docx,.txt,.zip,.png,.jpg,.jpeg,.webp,.gif,.bmp"
                  onChange={onFileInput}
                  hidden
                />
                <input
                  ref={folderInputRef}
                  type="file"
                  multiple
                  onChange={onFolderInput}
                  hidden
                />
                <Upload size={26} />
                <strong>{uploading ? '正在解析并并行提交至金融智库…' : '拖拽文件或整个文件夹到此处'}</strong>
                <span>支持 .md + images/ 自动打包、.pdf / .docx / .txt / .zip，单次最多 50 份并行入库</span>
                <div className="kb-upload-btns" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    className="adm-btn ghost sm"
                    disabled={!isAdmin || uploading}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Upload size={13} /> 选择文件（支持多选）
                  </button>
                  <button
                    type="button"
                    className="adm-btn primary sm"
                    disabled={!isAdmin || uploading}
                    onClick={() => folderInputRef.current?.click()}
                  >
                    <FolderOpen size={13} /> 上传文件夹（MD + images）
                  </button>
                </div>
              </div>

              <div className="kb-ingest-legend">
                <div className="kb-legend-title">LangGraph SSE 实时入库 8 步链路</div>
                <div className="kb-pipe-steps">
                  {INGEST_PIPELINE_STEPS.map((s, idx) => (
                    <span key={s} className="kb-pipe-step">
                      <em>{idx + 1}</em> {s}
                    </span>
                  ))}
                </div>
              </div>
            </div>

            <div className="adm-card kb-md-card">
              <div className="adm-card-head">
                <div>
                  <h3>在线编写 / 一键导入金融知识库 Markdown (.md)</h3>
                  <p>面试现场无需翻找本地文件，可直接加载金融制度样本或手写 Markdown，走真实 SSE 入库 Milvus</p>
                </div>
              </div>

              <div className="kb-sample-pills">
                {(overview?.samples ?? []).map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    className="kb-tpl-pill"
                    onClick={() => {
                      setMdFilename(tpl.filename);
                      setMdContent(tpl.content);
                      const dcode = (tpl.domain_code || 'finance') as KbDomainCode;
                      setActiveDomain(dcode);
                      const matchG =
                        (overview?.groups ?? []).find((g) => g.group_name === tpl.category) ??
                        (overview?.groups ?? []).find((g) => (g.domain_code || 'finance') === dcode);
                      if (matchG) setTargetGroupId(matchG.id);
                      onToast(`已加载 [${tpl.category}] 样本「${tpl.filename}」，点击下方按钮即可写入对应域分区`, 'ok');
                    }}
                  >
                    <FileCode2 size={13} />
                    <span>[{tpl.category}] {tpl.title}</span>
                  </button>
                ))}
              </div>

              <div className="kb-md-form">
                <label className="kb-field-label">
                  <span>Markdown 文件名（自动补全 .md 后缀）</span>
                  <input
                    type="text"
                    className="adm-input"
                    value={mdFilename}
                    onChange={(e) => setMdFilename(e.target.value)}
                    disabled={!isAdmin || uploading}
                    placeholder="例如：商业银行信贷风控手册.md"
                  />
                </label>

                <label className="kb-field-label">
                  <span>Markdown 知识正文</span>
                  <textarea
                    className="adm-textarea kb-md-editor"
                    rows={8}
                    value={mdContent}
                    onChange={(e) => setMdContent(e.target.value)}
                    disabled={!isAdmin || uploading}
                    placeholder="# 标题&#10;输入金融业务口径、风控规则或投教问答 Markdown…"
                  />
                </label>

                <div className="kb-md-actions">
                  <span className="kb-char-hint">当前字数：{mdContent.length} 字</span>
                  <button
                    type="button"
                    className="adm-btn primary"
                    disabled={!isAdmin || uploading}
                    onClick={handleMarkdownImport}
                  >
                    {uploading ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />}
                    <span>{isAdmin ? 'SSE 实时向量化入库（MinIO + Milvus）' : '仅管理员可入库'}</span>
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* Parallel Live SSE Streaming Progress & Per-Document Stage Durations */}
          {liveTasks.length > 0 && (() => {
            const doneCount = liveTasks.filter((t) => t.status === 'completed').length;
            const failCount = liveTasks.filter((t) => t.status === 'failed').length;
            const finishedCount = doneCount + failCount;
            const allFinished = finishedCount >= liveTasks.length;
            const pct = Math.round((finishedCount / Math.max(liveTasks.length, 1)) * 100);
            return (
              <div className="adm-card kb-live-task">
                <div className="kb-live-task-head">
                  <div>
                    <Terminal size={16} />
                    <strong>
                      {liveTasks.length > 1
                        ? `并行 SSE 实时入库监控 · ${batchSummary?.folderName || '批量资料'}`
                        : `SSE 实时入库监控 · ${liveTasks[0].filename}`}
                    </strong>
                    <span className={`kb-task-badge ${allFinished ? (failCount > 0 && doneCount === 0 ? 'failed' : 'completed') : 'processing'}`}>
                      {allFinished
                        ? `已完成 ${doneCount}/${liveTasks.length}`
                        : `并行推送中 ${finishedCount}/${liveTasks.length}`}
                    </span>
                    {(batchSummary?.matchedImages ?? 0) > 0 && (
                      <span className="kb-img-pill">
                        <ImageIcon size={11} /> 已关联打包 {batchSummary!.matchedImages} 张 images/ 图片
                      </span>
                    )}
                    {(batchSummary?.skippedCount ?? 0) > 0 && (
                      <span className="kb-ro-pill">已忽略 {batchSummary!.skippedCount} 个非文档项</span>
                    )}
                  </div>
                  <div className="kb-group-actions">
                    {doneCount > 0 && (
                      <button type="button" className="adm-btn ghost sm" onClick={() => setSubTab('units')}>
                        <BookOpen size={13} /> 查看知识单元
                      </button>
                    )}
                    {allFinished && (
                      <button
                        type="button"
                        className="adm-btn ghost sm"
                        onClick={() => {
                          setLiveTasks([]);
                          setBatchSummary(null);
                          setSseLogs([]);
                        }}
                      >
                        <X size={13} /> 收起面板
                      </button>
                    )}
                  </div>
                </div>

                {liveTasks.length > 1 && (
                  <div className="kb-batch-progress">
                    <div className="kb-batch-progress-track">
                      <div className="kb-batch-progress-fill" style={{ width: `${pct}%` }} />
                    </div>
                    <span className="kb-batch-progress-label">
                      并行进度 {pct}%（成功 {doneCount} · 处理中 {liveTasks.length - finishedCount}
                      {failCount > 0 ? ` · 失败 ${failCount}` : ''}）
                    </span>
                  </div>
                )}

                <div className="kb-batch-list">
                  {liveTasks.map((task) => {
                    const totalSec = Object.values(task.durations || {}).reduce((a, b) => a + Number(b || 0), 0);
                    return (
                      <div key={task.task_id} className={`kb-batch-card ${task.status}`}>
                        <div className="kb-batch-card-head">
                          <div className="kb-batch-title-row">
                            <code className="kb-batch-tid">#{task.task_id}</code>
                            <strong>{task.filename}</strong>
                            {task.rel_path && task.rel_path !== task.filename && (
                              <span className="kb-rel-path" title={task.rel_path}>
                                {task.rel_path}
                              </span>
                            )}
                            {(task.bundled_images ?? 0) > 0 && (
                              <span className="kb-img-pill">
                                <ImageIcon size={11} /> 含 {task.bundled_images} 张图片 (images/)
                              </span>
                            )}
                          </div>
                          <div className="kb-batch-right">
                            <span className="kb-dur-total">
                              <Clock size={12} /> {totalSec.toFixed(2)}s
                            </span>
                            <span className={`kb-task-badge ${task.status}`}>
                              {task.status === 'completed'
                                ? '已完成'
                                : task.status === 'failed'
                                  ? '失败'
                                  : '处理中'}
                            </span>
                            {task.status === 'completed' && (
                              <button
                                type="button"
                                className="adm-btn primary sm"
                                onClick={() => runRagQuery(`请总结《${task.filename.replace(/\.[^.]+$/, '')}》的核心要点`)}
                              >
                                <Search size={12} /> RAG 验证
                              </button>
                            )}
                          </div>
                        </div>

                        <div className="kb-pipe-steps">
                          {INGEST_PIPELINE_STEPS.map((step) => {
                            const done = task.done_list.includes(step);
                            const running = task.running_list.includes(step);
                            const dur = task.durations?.[step];
                            return (
                              <span key={step} className={`kb-pipe-step ${done ? 'done' : running ? 'running' : ''}`}>
                                {done ? (
                                  <CheckCircle2 size={11} />
                                ) : running ? (
                                  <Loader2 size={11} className="spin" />
                                ) : (
                                  <span className="kb-step-dot" />
                                )}
                                {step}
                                {dur !== undefined && <em>{Number(dur).toFixed(2)}s</em>}
                              </span>
                            );
                          })}
                        </div>

                        {task.error && <div className="kb-ans-err">{task.error}</div>}
                      </div>
                    );
                  })}
                </div>

                {sseLogs.length > 0 && (
                  <div className="kb-sse-console">
                    {sseLogs.map((l, idx) => (
                      <div key={idx} className={`kb-sse-line ${l.tone}`}>
                        <span className="kb-sse-ts">[{l.ts}]</span>
                        <span>{l.text}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })()}

          <div className="adm-card">
            <div className="adm-card-head">
              <div>
                <h3>历史文档向量化入库流水线记录</h3>
                <p>来自金融智库真实任务记录，透明展示解析、切分、主体识别、BGE 向量化与写入 Milvus 耗时</p>
              </div>
            </div>

            <div className="adm-table-wrap">
              <table className="adm-table">
                <thead>
                  <tr>
                    <th>任务 ID</th>
                    <th>文件名称</th>
                    <th>状态</th>
                    <th>总耗时</th>
                    <th>各阶段执行耗时明细</th>
                  </tr>
                </thead>
                <tbody>
                  {(overview?.tasks ?? []).length === 0 ? (
                    <tr>
                      <td colSpan={5} className="kb-empty-td">
                        暂无历史入库记录
                      </td>
                    </tr>
                  ) : (
                    (overview?.tasks ?? []).map((t) => {
                      const totalSec = Object.values(t.durations || {}).reduce((a, b) => a + Number(b || 0), 0);
                      return (
                        <tr key={t.task_id}>
                          <td>
                            <code>{t.task_id}</code>
                          </td>
                          <td>
                            <strong>{t.filename}</strong>
                          </td>
                          <td>
                            <span className={`kb-task-badge ${t.status}`}>
                              {t.status === 'completed' ? '已完成' : t.status === 'failed' ? '失败' : '处理中'}
                            </span>
                          </td>
                          <td>
                            <span className="kb-dur-total">
                              <Clock size={12} /> {totalSec.toFixed(2)}s
                            </span>
                          </td>
                          <td>
                            <div className="kb-dur-pills">
                              {Object.entries(t.durations || {}).map(([k, v]) => (
                                <span key={k} className="kb-dur-pill">
                                  {k} {Number(v).toFixed(2)}s
                                </span>
                              ))}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
