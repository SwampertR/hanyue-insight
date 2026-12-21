import type {
  Account,
  AccountAuditItem,
  AdminOverviewData,
  AdminUserItem,
  AnomalyAgentRun,
  AnomalyContext,
  AnomalyHint,
  AnomalyPresetsResponse,
  AnomalyResult,
  Catalog,
  ErrorKind,
  EvalRunDetail,
  FeedbackItem,
  GovFaqItem,
  GovGroup,
  GovProfile,
  KbCitation,
  KbDomainCode,
  KbDomainOption,
  KbGraphData,
  KbFolderImportResult,
  KbImportTask,
  KbOverview,
  KbProgressEvent,
  JobRunItem,
  KnowledgeBaseItem,
  MetaTable,
  PermissionRequestItem,
  ScheduledJobItem,
  SchemaTableDetail,
  SchemaTableItem,
  YamlCheck,
  YamlDeployResult,
  YamlValidateResult,
  KbVersionItem,
  YamlDiffResult,
  ClusterDashboardData,
  LineageGraphData,
  SqlPresetItem,
  SqlExecResult,
  MaskRuleType,
  PipelineStep,
  SecurityDashboardData,
} from './types';

export class ApiError extends Error {
  status: number;
  kind?: ErrorKind;
  suggestions?: string[];
  pipelineSteps?: PipelineStep[];
  constructor(message: string, status = 0, kind?: ErrorKind, suggestions?: string[], pipelineSteps?: PipelineStep[]) {
    super(message);
    this.status = status;
    this.kind = kind;
    this.suggestions = suggestions;
    this.pipelineSteps = pipelineSteps;
  }
}

function detailOf(body: unknown): { message?: string; kind?: ErrorKind; suggestions?: string[]; pipelineSteps?: PipelineStep[] } {
  if (!body || typeof body !== 'object') return {};
  const detail = (body as { detail?: unknown }).detail;
  if (typeof detail === 'string') return { message: detail };
  if (detail && typeof detail === 'object') {
    const obj = detail as { message?: unknown; type?: unknown; suggestions?: unknown; pipeline_steps?: unknown };
    const kind =
      obj.type === 'clarification' || obj.type === 'trial_restricted' || obj.type === 'llm_restricted'
        ? (obj.type as ErrorKind)
        : undefined;
    return {
      message: typeof obj.message === 'string' ? obj.message : undefined,
      kind,
      suggestions: Array.isArray(obj.suggestions) ? obj.suggestions.map(String) : undefined,
      pipelineSteps: Array.isArray(obj.pipeline_steps) ? (obj.pipeline_steps as PipelineStep[]) : undefined,
    };
  }
  return {};
}

async function request<T>(path: string, init: RequestInit & { timeout?: number; fallback?: string } = {}): Promise<T> {
  const { timeout = 15000, fallback = '服务暂时不可用，请稍后重试。', ...rest } = init;
  let response: Response;
  try {
    response = await fetch(path, { credentials: 'same-origin', ...rest, signal: rest.signal ?? AbortSignal.timeout(timeout) });
  } catch (error) {
    const name = (error as Error).name;
    throw new ApiError(name === 'TimeoutError' ? '服务响应超时，请稍后重试。' : name === 'AbortError' ? '请求已取消。' : '网络连接失败，请检查网络。');
  }
  if (response.status === 204) return undefined as T;
  const type = response.headers.get('content-type') || '';
  const body = type.includes('application/json') ? await response.json().catch(() => null) : null;
  if (!response.ok) {
    const { message, kind, suggestions } = detailOf(body);
    throw new ApiError(message || fallback, response.status, kind, suggestions);
  }
  return body as T;
}

const json = (body: unknown, method: 'POST' | 'PUT' | 'PATCH' = 'POST'): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

export interface Challenge { id: string; image: string; expires_in: number }

export interface Credentials {
  username: string;
  password: string;
  code: string;
  challenge_id: string;
  confirm_password?: string;
}

export const api = {
  challenge: () =>
    request<Challenge>('/api/auth/challenge', { method: 'POST', fallback: '验证码暂时无法加载，请点击刷新重试。' }),
  login: (body: Credentials) => request<{ status: string; role: string }>('/api/auth/login', { ...json(body), fallback: '登录失败，请稍后重试。' }),
  register: (body: Credentials) =>
    request<{ status: string; role: string }>('/api/auth/register', { ...json(body), fallback: '注册失败，请稍后重试。' }),
  me: () => request<Account>('/api/auth/me', { timeout: 8000 }),
  logout: () => request<void>('/api/auth/logout', { method: 'POST' }),
  health: () =>
    request<{ status: string; backend: string; demo: boolean; model_configured: boolean }>('/health', { timeout: 8000 }),
  catalog: () => request<Catalog>('/api/catalog'),
  metadata: () => request<{ tables: MetaTable[] }>('/api/metadata'),
  demoTrend: (metric: string) =>
    request<LiveResult>('/api/demo/trend/' + encodeURIComponent(metric), { fallback: '模拟趋势暂时无法加载，请重试。' }),

  /* ---------- Governance (User + Public) ---------- */
  govProfile: () => request<GovProfile>('/api/governance/profile'),
  govFaqs: () => request<{ items: GovFaqItem[] }>('/api/governance/faqs'),
  govGroups: () => request<{ groups: GovGroup[] }>('/api/governance/groups'),
  govBranches: () => request<{ branches: string[] }>('/api/governance/branches'),
  govSchema: () =>
    request<{ tables: SchemaTableItem[]; knowledge_bases: KnowledgeBaseItem[]; mysql_table_count: number }>('/api/governance/schema'),
  govTableDetail: (tableName: string) =>
    request<SchemaTableDetail>('/api/governance/schema/' + encodeURIComponent(tableName)),
  submitFeedback: (body: {
    trace_id?: string;
    question: string;
    metric_code?: string;
    helpful: boolean;
    tags?: string[];
    comment?: string;
  }) => request<{ ok: boolean; message: string }>('/api/governance/feedback', json(body)),
  createPermissionRequest: (body: {
    target_type: 'table' | 'group' | 'branch' | 'role';
    target_value: string;
    reason?: string;
  }) => request<{ id: number; status: string; message: string }>('/api/governance/requests', json(body)),

  /* ---------- Middle-Platform Admin (yuehan / admin only) ---------- */
  adminOverview: () => request<AdminOverviewData>('/api/admin/analytics/overview'),
  adminRunEval: () =>
    request<EvalRunDetail>('/api/admin/eval/run', { method: 'POST', timeout: 90000, fallback: '评测执行失败，请稍后重试。' }),
  adminAddEvalCase: (body: {
    name: string;
    question: string;
    expected_type: 'metric' | 'clarification';
    expected_metric: string;
    category: string;
  }) => request<{ id: number; ok: boolean }>('/api/admin/eval/cases', json(body)),
  adminDelEvalCase: (id: number) => request<{ ok: boolean }>(`/api/admin/eval/cases/${id}`, { method: 'DELETE' }),

  adminUsers: () => request<{ users: AdminUserItem[]; audits: AccountAuditItem[] }>('/api/admin/users'),
  adminUpdateUser: (
    accountId: number,
    body: { status: 'active' | 'disabled'; role: 'viewer' | 'analyst' | 'admin'; branch: string | null; groups: string[] },
  ) => request<{ ok: boolean }>(`/api/admin/users/${accountId}`, json(body, 'PATCH')),
  adminUpsertGroup: (body: {
    code: string;
    name: string;
    description: string;
    table_patterns: string[];
    permissions: string[];
  }) => request<{ ok: boolean }>('/api/admin/groups', json(body)),
  adminRequests: () => request<{ requests: PermissionRequestItem[] }>('/api/admin/requests'),
  adminReviewRequest: (reqId: number, body: { action: 'approve' | 'reject'; review_note?: string }) =>
    request<{ ok: boolean; status: string }>(`/api/admin/requests/${reqId}/review`, json(body)),

  adminUpdateTable: (
    tableName: string,
    body: {
      display_name: string;
      description: string;
      domain: string;
      owner_group: string;
      kb_code: string;
      column_overrides: Record<string, string>;
    },
  ) => request<{ ok: boolean; hot_deployed: boolean; updated_at: string }>('/api/admin/tables/' + encodeURIComponent(tableName), json(body, 'PUT')),
  adminYamlTemplate: () => request<{ template: string }>('/api/admin/yaml/template'),
  adminYamlValidate: (yaml_text: string) =>
    request<YamlValidateResult>('/api/admin/yaml/validate', json({ yaml_text })),
  adminYamlDeploy: (yaml_text: string) =>
    request<YamlDeployResult>('/api/admin/yaml/deploy', json({ yaml_text })),
  adminYamlUpload: async (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return request<{ filename: string; yaml_text: string; valid: boolean; checks: YamlCheck[]; warnings: string[] }>(
      '/api/admin/yaml/upload',
      { method: 'POST', body: fd, fallback: 'YAML 文件上传解析失败。' },
    );
  },

  adminFaqs: () => request<{ faqs: GovFaqItem[]; feedbacks: FeedbackItem[] }>('/api/admin/faqs'),
  adminUpsertFaq: (body: {
    question: string;
    metric_code: string;
    category: string;
    pinned: boolean;
    enabled: boolean;
  }) => request<{ ok: boolean }>('/api/admin/faqs', json(body)),
  adminDeleteFaq: (faqId: number) => request<{ ok: boolean }>(`/api/admin/faqs/${faqId}`, { method: 'DELETE' }),

  adminJobs: () => request<{ jobs: ScheduledJobItem[]; runs: JobRunItem[] }>('/api/admin/jobs'),
  adminUpdateJob: (jobCode: string, body: { enabled: boolean; interval_minutes: number }) =>
    request<{ ok: boolean }>('/api/admin/jobs/' + encodeURIComponent(jobCode), json(body, 'PATCH')),
  adminRunJob: (jobCode: string) =>
    request<{ job_code: string; status: string; duration_ms: number; message: string; created_at: string }>(
      '/api/admin/jobs/' + encodeURIComponent(jobCode) + '/run',
      { method: 'POST', timeout: 90000 },
    ),

  /* ---------- Middle-Platform Pro Extensions ---------- */
  adminYamlVersions: () => request<{ versions: KbVersionItem[] }>('/api/admin/yaml/versions'),
  adminYamlDiff: (from_version_id: number, to_version_id: number) =>
    request<YamlDiffResult>('/api/admin/yaml/diff', json({ from_version_id, to_version_id })),
  adminYamlRollback: (versionId: number) =>
    request<{ ok: boolean; kb_code: string; kb_name: string; restored_from: number; new_version: number; yaml_text: string }>(
      `/api/admin/yaml/rollback/${versionId}`,
      { method: 'POST' },
    ),

  adminClusters: () => request<ClusterDashboardData>('/api/admin/clusters'),
  adminClusterAction: (body: { gap_id?: number; question: string; domain: string; action: 'promote_faq' | 'add_eval' | 'generate_yaml' }) =>
    request<{ ok: boolean; message: string; yaml_draft: string }>('/api/admin/clusters/action', json(body)),

  adminLineage: () => request<LineageGraphData>('/api/admin/lineage'),

  adminSqlPresets: () => request<{ presets: SqlPresetItem[] }>('/api/admin/sql/presets'),
  adminSqlExecute: (body: { sql: string; apply_masking: boolean; limit?: number }) =>
    request<SqlExecResult>('/api/admin/sql/execute', json(body)),

  adminSecurity: () => request<SecurityDashboardData>('/api/admin/security'),
  adminUpsertMasking: (body: {
    table_name: string;
    column_name: string;
    rule_type: MaskRuleType;
    exempt_groups: string[];
    sample_raw: string;
    description: string;
    enabled: boolean;
  }) => request<{ ok: boolean; sample_masked: string }>('/api/admin/security/masking', json(body)),
  adminDeleteMasking: (ruleId: number) => request<{ ok: boolean }>(`/api/admin/security/masking/${ruleId}`, { method: 'DELETE' }),
  adminMaskPreview: (rule_type: MaskRuleType, sample: string) =>
    request<{ raw: string; masked: string }>('/api/admin/security/masking/preview', json({ rule_type, sample })),

  adminExportReport: () => request<{ filename: string; markdown: string }>('/api/admin/report/export'),

  kbOverview: () => request<KbOverview>('/api/kb/overview'),
  anomalyPresets: () => request<AnomalyPresetsResponse>('/api/anomaly/presets'),
  kbGraph: (domain?: KbDomainCode) =>
    request<KbGraphData>(
      domain && domain !== 'auto' ? `/api/kb/graph?domain=${encodeURIComponent(domain)}` : '/api/kb/graph',
      { timeout: 25000 },
    ),
  kbImportStatus: (taskId: string) => request<KbImportTask>(`/api/kb/import/status/${encodeURIComponent(taskId)}`),
  kbImportUpload: (file: File, groupId?: number | null, domainCode?: string | null, moduleName?: string) => {
    const fd = new FormData();
    fd.append('file', file);
    if (groupId) fd.append('group_id', String(groupId));
    if (domainCode && domainCode !== 'auto') fd.append('domain_code', domainCode);
    if (moduleName?.trim()) fd.append('module_name', moduleName.trim());
    return request<{ task_id: string; filename: string; size: number; domain_code?: string; message: string }>('/api/kb/import/upload', {
      method: 'POST',
      body: fd,
      timeout: 90000,
    });
  },
  kbImportFolder: (
    entries: { file: File; relPath: string }[],
    groupId?: number | null,
    domainCode?: string | null,
    moduleName?: string,
  ) => {
    const fd = new FormData();
    for (const item of entries) {
      fd.append('files', item.file, item.file.name);
      fd.append('rel_paths', item.relPath || item.file.name);
    }
    if (groupId) fd.append('group_id', String(groupId));
    if (domainCode && domainCode !== 'auto') fd.append('domain_code', domainCode);
    if (moduleName?.trim()) fd.append('module_name', moduleName.trim());
    return request<KbFolderImportResult>('/api/kb/import/folder', {
      method: 'POST',
      body: fd,
      timeout: 120000,
    });
  },
  kbImportMarkdown: (
    filename: string,
    content: string,
    groupId?: number | null,
    domainCode?: string | null,
    moduleName?: string,
  ) =>
    request<{ task_id: string; filename: string; size: number; domain_code?: string; message: string }>(
      '/api/kb/import/markdown',
      json({
        filename,
        content,
        group_id: groupId ?? null,
        domain_code: domainCode && domainCode !== 'auto' ? domainCode : null,
        module_name: moduleName?.trim() || '',
      }),
    ),
  kbDeleteDocument: (title: string) =>
    request<{ ok: boolean; title: string; chunks_deleted: number; message: string }>(
      `/api/kb/documents?title=${encodeURIComponent(title)}`,
      { method: 'DELETE' },
    ),
  kbCreateGroup: (body: { group_name: string; group_desc: string; domain_code?: string; owner_group: string; visibility: string; is_default?: boolean }) =>
    request<{ ok: boolean; id: number; message: string }>('/api/kb/groups', json(body)),
  kbUpdateGroup: (
    groupId: number,
    body: { group_name: string; group_desc: string; domain_code?: string; owner_group: string; visibility: string; is_default?: boolean },
  ) => request<{ ok: boolean; message: string }>(`/api/kb/groups/${groupId}`, json(body, 'PUT')),
  kbDeleteGroup: (groupId: number) =>
    request<{ ok: boolean; moved_units: number; message: string }>(`/api/kb/groups/${groupId}`, { method: 'DELETE' }),
  kbUpdateUnit: (unitId: number, body: { unit_name: string; group_id: number; status: string; tags: string[] }) =>
    request<{ ok: boolean; message: string }>(`/api/kb/units/${unitId}`, json(body, 'PUT')),
};

export interface LiveSubResult {
  index: number;
  question: string;
  metric: { code: string; name: string; unit: string };
  parser: string;
  data_source: string;
  short_label: string;
  scope_detail: string;
  is_scalar: boolean;
  value: string | number | null;
  formatted_value: string;
  hint?: string;
  summary?: string;
}

/** Raw result object returned by the FastAPI backend. */
export interface LiveResult {
  trace_id: string;
  question?: string;
  multi_intent?: boolean;
  sub_results?: LiveSubResult[];
  plan: { parser?: string; start?: string | null; end?: string | null; currency?: string; mode?: string; dimension?: string | null; sub_count?: number };
  metric: { code: string; name: string; unit: string };
  summary: string;
  rows: Record<string, string | number | null>[];
  sql: { statement: string; parameters: unknown }[];
  definition?: string;
  formula?: string;
  query_scope?: string | null;
  as_of?: string | null;
  estimated?: boolean;
  warnings: string[];
  insights?: string[];
  suggestions?: string[];
  truncated?: boolean;
  elapsed_ms: number;
  parsing_ms?: number;
  total_ms?: number;
  pipeline_steps?: PipelineStep[];
  anomaly_hint?: AnomalyHint;
  data_source: string;
  chart: 'line' | 'bar' | 'number';
}

export interface AskStreamProgressMeta {
  steps?: PipelineStep[];
  activeStep?: string | null;
  elapsedMs?: number;
}

/** Streams /api/ask/stream (SSE over POST) and resolves with the final result. */
export async function askStream(
  question: string,
  onProgress: (stage: string, message: string, meta?: AskStreamProgressMeta) => void,
  signal?: AbortSignal,
  context?: { metric?: string; question?: string },
): Promise<LiveResult> {
  let response: Response;
  try {
    response = await fetch('/api/ask/stream', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question,
        ...(context?.metric ? { context_metric: context.metric } : {}),
        ...(context?.question ? { context_question: context.question } : {}),
      }),
      signal: signal ?? AbortSignal.timeout(45000),
    });
  } catch (error) {
    const name = (error as Error).name;
    if (name === 'AbortError') throw error;
    throw new ApiError(name === 'TimeoutError' ? '查询超时，请重试。' : '网络连接失败，请检查网络。');
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    const { message, kind, suggestions, pipelineSteps } = detailOf(body);
    throw new ApiError(message || '无法开始查询。', response.status, kind, suggestions, pipelineSteps);
  }
  if (!response.body) throw new ApiError('浏览器不支持流式响应。');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value.replace(/\r\n/g, '\n');
      let boundary: number;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const lines = frame.split('\n');
        const type = lines.find((line) => line.startsWith('event:'))?.slice(6).trim();
        const dataLines = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart());
        const payload = dataLines.join('\n').trim();
        if (!payload) continue;
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(payload) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (type === 'progress') {
          onProgress(String(data.stage ?? ''), String(data.message ?? ''), {
            steps: Array.isArray(data.steps) ? (data.steps as PipelineStep[]) : undefined,
            activeStep: typeof data.active_step === 'string' ? data.active_step : null,
            elapsedMs: typeof data.elapsed_ms === 'number' ? data.elapsed_ms : undefined,
          });
        }
        if (type === 'failure') {
          const kind: ErrorKind =
            data.kind === 'clarification' || data.kind === 'trial_restricted' || data.kind === 'llm_restricted'
              ? (data.kind as ErrorKind)
              : 'error';
          throw new ApiError(
            String(data.message || '查询失败。'),
            data.retry ? 503 : kind === 'trial_restricted' || kind === 'llm_restricted' ? 403 : 422,
            kind,
            Array.isArray(data.suggestions) ? data.suggestions.map(String) : undefined,
            Array.isArray(data.pipeline_steps) ? (data.pipeline_steps as PipelineStep[]) : undefined,
          );
        }
        if (type === 'final') return data as unknown as LiveResult;
      }
    }
    throw new ApiError('查询连接已中断，请重试。', 503);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if ((error as Error).name === 'AbortError') throw error;
    throw new ApiError((error as Error).name === 'TimeoutError' ? '查询超时，请重试。' : '查询连接已中断，请重试。', 503);
  } finally {
    reader.cancel().catch(() => {});
  }
}

export interface KbQueryStreamResult {
  session_id: string;
  answer: string;
  citations: KbCitation[];
  cached?: boolean;
  note?: string;
  error?: string;
  domain?: string;
  domain_label?: string;
  route_mode?: string;
  domain_confidence?: number | null;
  route_reason?: string;
  clarify_options?: KbDomainOption[];
  switch_options?: KbDomainOption[];
  rejected?: boolean;
  reject_reason?: string;
  top_score?: number | null;
  durations?: Record<string, number>;
}

export async function kbQueryStream(
  query: string,
  sessionId: string | null,
  handlers: {
    domain?: KbDomainCode;
    enableWebSearch?: boolean;
    onSubmitted?: (info: { task_id?: string; session_id: string; cached?: boolean }) => void;
    onProgress?: (ev: KbProgressEvent) => void;
    onDelta?: (delta: string) => void;
  },
  signal?: AbortSignal,
): Promise<KbQueryStreamResult> {
  const submit = await request<{
    cached?: boolean;
    task_id?: string;
    session_id: string;
    answer?: string;
    citations?: KbCitation[];
    message?: string;
    domain?: string;
    domain_label?: string;
    route_mode?: string;
    domain_confidence?: number | null;
  }>('/api/kb/query', {
    ...json({
      query,
      session_id: sessionId,
      is_stream: true,
      enable_web_search: !!handlers.enableWebSearch,
      domain: handlers.domain || 'auto',
    }),
    timeout: 30000,
    signal,
  });

  if (submit.cached) {
    handlers.onSubmitted?.({ session_id: submit.session_id, cached: true });
    return {
      session_id: submit.session_id,
      answer: submit.answer || '',
      citations: submit.citations || [],
      cached: true,
      note: submit.message || '命中多域智库 FAQ 极速缓存（0 Token 消耗）',
      domain: submit.domain,
      domain_label: submit.domain_label,
      route_mode: submit.route_mode || 'auto',
      domain_confidence: submit.domain_confidence ?? 1.0,
    };
  }

  const taskId = (submit.task_id || '').trim();
  if (!taskId) {
    throw new ApiError('知识库未返回有效的检索任务编号，请重试。', 502);
  }
  handlers.onSubmitted?.({ task_id: taskId, session_id: submit.session_id, cached: false });

  let response: Response;
  try {
    response = await fetch(`/api/kb/stream/${encodeURIComponent(taskId)}`, {
      method: 'GET',
      credentials: 'same-origin',
      signal: signal ?? AbortSignal.timeout(95000),
    });
  } catch (error) {
    if ((error as Error).name === 'AbortError') throw error;
    throw new ApiError((error as Error).name === 'TimeoutError' ? '知识库检索超时，请重试。' : '知识库流式连接失败。');
  }
  if (!response.ok || !response.body) {
    throw new ApiError(`知识库流式通道错误（${response.status}）`, response.status);
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let accText = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value.replace(/\r\n/g, '\n');
      let boundary: number;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const lines = frame.split('\n');
        const type = lines.find((l) => l.startsWith('event:'))?.slice(6).trim();
        const payload = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n').trim();
        if (!payload) continue;
        let data: Record<string, unknown>;
        try { data = JSON.parse(payload); } catch { continue; }
        if (type === 'progress') {
          handlers.onProgress?.({
            status: String(data.status || 'processing'),
            done_list: Array.isArray(data.done_list) ? (data.done_list as string[]) : [],
            running_list: Array.isArray(data.running_list) ? (data.running_list as string[]) : [],
            durations: data.durations && typeof data.durations === 'object' ? (data.durations as Record<string, number>) : undefined,
          });
        } else if (type === 'delta') {
          const chunk = String(data.delta ?? data.content ?? '');
          if (chunk) { accText += chunk; handlers.onDelta?.(chunk); }
        } else if (type === 'final') {
          return {
            session_id: submit.session_id,
            answer: String(data.answer ?? data.content ?? accText),
            citations: Array.isArray(data.citations) ? (data.citations as KbCitation[]) : [],
            cached: false,
            error: data.error ? String(data.error) : undefined,
            domain: data.domain ? String(data.domain) : undefined,
            domain_label: data.domain_label ? String(data.domain_label) : undefined,
            route_mode: data.route_mode ? String(data.route_mode) : undefined,
            domain_confidence: typeof data.domain_confidence === 'number' ? data.domain_confidence : null,
            route_reason: data.route_reason ? String(data.route_reason) : undefined,
            clarify_options: Array.isArray(data.clarify_options) ? (data.clarify_options as KbDomainOption[]) : [],
            switch_options: Array.isArray(data.switch_options) ? (data.switch_options as KbDomainOption[]) : [],
            rejected: Boolean(data.rejected),
            reject_reason: data.reject_reason ? String(data.reject_reason) : undefined,
            top_score: typeof data.top_score === 'number' ? data.top_score : null,
            durations: data.durations && typeof data.durations === 'object' ? (data.durations as Record<string, number>) : undefined,
          };
        } else if (type === 'error') {
          throw new ApiError(String(data.error || data.content || '知识库查询失败'));
        }
      }
    }
    return { session_id: submit.session_id, answer: accText || '知识库检索未返回完整结果，请重试。', citations: [], cached: false };
  } finally {
    reader.cancel().catch(() => {});
  }
}

export async function kbImportStream(
  taskId: string,
  onEvent: (ev: KbImportTask, isFinal: boolean) => void,
  signal?: AbortSignal,
): Promise<KbImportTask> {
  const response = await fetch(`/api/kb/import/stream/${encodeURIComponent(taskId)}`, {
    method: 'GET',
    credentials: 'same-origin',
    signal: signal ?? AbortSignal.timeout(185000),
  });
  if (!response.ok || !response.body) {
    throw new ApiError(`导入进度流连接失败（${response.status}）`, response.status);
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let last: KbImportTask = { task_id: taskId, filename: '', status: 'processing', running_list: [], done_list: [], durations: {} };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value.replace(/\r\n/g, '\n');
      let boundary: number;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const lines = frame.split('\n');
        const type = lines.find((l) => l.startsWith('event:'))?.slice(6).trim();
        const payload = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n').trim();
        if (!payload) continue;
        try {
          const parsed = JSON.parse(payload) as KbImportTask;
          last = parsed;
          const isFinal = type === 'final' || parsed.status === 'completed' || parsed.status === 'failed';
          onEvent(parsed, isFinal);
          if (isFinal) return parsed;
        } catch {
          continue;
        }
      }
    }
    return last;
  } finally {
    reader.cancel().catch(() => {});
  }
}

export async function anomalyAnalyzeStream(
  payload: AnomalyContext & { use_llm?: boolean },
  handlers: {
    onAgentStart?: (ag: AnomalyAgentRun) => void;
    onAgentDone?: (ag: AnomalyAgentRun) => void;
    onEvidence?: (ev: { tag: string; trace_id: string; agent: string; purpose: string; metric_name: string; elapsed_ms: number; query_count: number }) => void;
    onCriticRetry?: (info: { revision: number; issues: string[]; feedback: string }) => void;
  },
  signal?: AbortSignal,
): Promise<AnomalyResult> {
  let response: Response;
  try {
    response = await fetch('/api/anomaly/analyze/stream', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: signal ?? AbortSignal.timeout(95000),
    });
  } catch (error) {
    if ((error as Error).name === 'AbortError') throw error;
    throw new ApiError((error as Error).name === 'TimeoutError' ? '异动归因分析超时，请重试。' : '网络连接失败，请检查网络。');
  }
  if (!response.ok || !response.body) {
    const body = await response.json().catch(() => null);
    const { message } = detailOf(body);
    throw new ApiError(message || `异动归因服务返回错误（${response.status}）`, response.status);
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value.replace(/\r\n/g, '\n');
      let boundary: number;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const lines = frame.split('\n');
        const type = lines.find((l) => l.startsWith('event:'))?.slice(6).trim();
        const dataStr = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n').trim();
        if (!dataStr) continue;
        let data: Record<string, unknown>;
        try { data = JSON.parse(dataStr); } catch { continue; }
        if (type === 'agent_start') handlers.onAgentStart?.(data as unknown as AnomalyAgentRun);
        else if (type === 'agent_done') handlers.onAgentDone?.(data as unknown as AnomalyAgentRun);
        else if (type === 'evidence') handlers.onEvidence?.(data as unknown as { tag: string; trace_id: string; agent: string; purpose: string; metric_name: string; elapsed_ms: number; query_count: number });
        else if (type === 'critic_retry') handlers.onCriticRetry?.(data as unknown as { revision: number; issues: string[]; feedback: string });
        else if (type === 'failure') throw new ApiError(String(data.message || '异动归因分析失败。'), 500);
        else if (type === 'final') return data as unknown as AnomalyResult;
      }
    }
    throw new ApiError('异动归因流式连接提前中断，请重试。', 503);
  } finally {
    reader.cancel().catch(() => {});
  }
}
