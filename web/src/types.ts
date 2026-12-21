export type Mode = 'live' | 'demo';
export type ThemeName = 'light' | 'dark';
export type Domain = 'auto' | 'demo' | 'live';
export type ErrorKind = 'clarification' | 'trial_restricted' | 'llm_restricted' | 'error';

export interface Account {
  username: string;
  role: 'viewer' | 'analyst' | 'admin' | 'guest';
  branch: string | null;
  status?: string;
}

export interface Delta {
  text: string;
  dir: 'up' | 'down' | 'flat';
  /** whether the movement is good for the business (controls colour) */
  good: boolean;
}

export interface Kpi {
  label: string;
  value: string;
  unit?: string;
  delta?: Delta;
  trend?: number[];
  hint?: string;
}

export interface Series {
  name: string;
  data: (number | null)[];
  unit?: string;
  axis?: 0 | 1;
  /** force a series type regardless of the chart toggle (used for dual-axis combos) */
  lock?: 'line' | 'bar';
  /** colour bars by sign (attribution charts) */
  signed?: boolean;
}

export interface ChartSpec {
  categories: string[];
  series: Series[];
  preferred: 'line' | 'bar';
}

export interface Column {
  key: string;
  label: string;
  numeric?: boolean;
  /** signed: colour by +/-, inverse: colour by +/- reversed, status: highlight "异常" */
  tone?: 'signed' | 'inverse' | 'status';
}

export interface TableSpec {
  columns: Column[];
  rows: Record<string, string | number | null>[];
}

export interface Followup {
  label: string;
  question: string;
  kind?: 'ask' | 'trend';
  metric?: string;
}

export interface PipelineStep {
  id: string;
  label: string;
  status: 'pending' | 'running' | 'done' | 'skipped' | 'error';
  duration_ms?: number | null;
  duration_s?: number | null;
  detail?: string;
}

export interface Trace {
  tables: string[];
  lineage: string[];
  elapsedMs: number;
  rows: number;
  sql: string;
  parser?: string;
  traceId?: string;
  steps?: PipelineStep[];
}

export interface Answer {
  source: 'demo' | 'live' | 'simulation';
  title: string;
  metricCode?: string;
  tags: string[];
  trace: Trace;
  kpis: Kpi[];
  chart?: ChartSpec;
  table: TableSpec;
  insights: string[];
  warnings: string[];
  followups: Followup[];
  exportable: boolean;
  fileName: string;
}

export interface Notice {
  text: string;
  suggestions: string[];
}

export interface Turn {
  id: string;
  question: string;
  status: 'thinking' | 'done' | 'error';
  stage: number;
  stageText?: string;
  answer?: Answer;
  notice?: Notice;
  error?: string;
  errorKind?: ErrorKind;
  suggestions?: string[];
  retryable?: boolean;
  feedback?: 'up' | 'down';
  pipelineSteps?: PipelineStep[];
  startedAt: number;
}

export interface Session {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  turns: Turn[];
}

export interface Favorite {
  id: string;
  question: string;
  title: string;
  source: Answer['source'];
  savedAt: number;
}

export interface CatalogMetric {
  code: string;
  name: string;
  unit: string;
  snapshot?: boolean;
  dimensions: string[];
  note?: string;
  formula?: string;
  source?: string;
  time_field?: string;
}

export interface Catalog {
  metrics: CatalogMetric[];
  dimensions: Record<string, string>;
  faqs: { metric: string; name: string; question: string }[];
}

export interface MetaTable {
  name: string;
  description: string;
  documentation?: string;
}

/* ---------- Middle-Platform Governance Types ---------- */

export interface PermissionRequestItem {
  id: number;
  username: string;
  target_type: 'table' | 'group' | 'branch' | 'role';
  target_value: string;
  reason: string;
  status: 'pending' | 'approved' | 'rejected';
  reviewer: string | null;
  review_note: string | null;
  created_at: string;
  reviewed_at: string | null;
}

export interface GovProfile {
  username: string;
  role: 'viewer' | 'analyst' | 'admin' | 'guest';
  branch: string | null;
  groups: string[];
  direct_tables: string[];
  pending_approvals: number;
  my_requests: PermissionRequestItem[];
}

export interface GovFaqItem {
  id: number;
  question: string;
  metric_code: string;
  category: string;
  hit_count: number;
  pinned: number;
  enabled: number;
  created_by: string;
  updated_at: string;
}

export interface GovGroup {
  code: string;
  name: string;
  description: string;
  table_patterns: string[];
  permissions: string[];
  is_system: number;
  updated_at: string;
}

export interface SchemaTableItem {
  name: string;
  display_name: string;
  description: string;
  domain: string;
  owner_group: string;
  kb_code: string;
  row_count: number;
  in_mysql: boolean;
  has_override: boolean;
  accessible: boolean;
  updated_at: string | null;
}

export interface SchemaColumn {
  name: string;
  data_type: string;
  column_type: string;
  nullable: boolean;
  key: string;
  comment: string;
  custom_comment: string;
}

export interface SchemaTableDetail {
  table_name: string;
  display_name: string;
  description: string;
  domain: string;
  owner_group: string;
  kb_code: string;
  accessible: boolean;
  columns: SchemaColumn[];
}

export interface KnowledgeBaseItem {
  code: string;
  name: string;
  description: string;
  owner_group: string;
  table_count: number;
  metric_count: number;
  deployed_by: string;
  deployed_at: string;
}

export interface EvalCaseItem {
  id: number;
  name: string;
  question: string;
  expected_type: 'metric' | 'clarification';
  expected_metric: string;
  category: string;
  enabled: number;
  created_at: string;
}

export interface EvalCaseResult {
  case_id: number;
  name: string;
  category: string;
  question: string;
  expected_type: string;
  expected_metric: string;
  actual_type: string;
  actual_metric: string;
  sql_valid: boolean;
  sql_preview: string;
  score: number;
  passed: boolean;
  elapsed_ms: number;
  note: string;
}

export interface EvalRunSummary {
  id: number;
  triggered_by: string;
  total_cases: number;
  passed_cases: number;
  sql_accuracy: number;
  overall_score: number;
  avg_ms: number;
  created_at: string;
}

export interface EvalRunDetail extends EvalRunSummary {
  details: EvalCaseResult[];
}

export interface QueryLogItem {
  id: number;
  trace_id: string;
  username: string;
  question: string;
  intent_type: string;
  metric_code: string;
  sql_text: string;
  sql_valid: number;
  elapsed_ms: number;
  error_message: string;
  pipeline_steps?: PipelineStep[];
  created_at: string;
}

export interface AdminOverviewData {
  kpis: {
    total_queries: number;
    sql_accuracy: number;
    helpful_rate: number;
    clarification_count: number;
    clarification_rate: number;
    avg_elapsed_ms: number;
    pending_approvals: number;
    feedback_total: number;
  };
  recent_logs: QueryLogItem[];
  hot_questions: { question: string; metric_code: string; count: number; avg_ms: number }[];
  eval_history: EvalRunSummary[];
  latest_eval: EvalRunDetail | null;
  eval_cases: EvalCaseItem[];
}

export interface AdminUserItem {
  id: number;
  username: string;
  status: 'active' | 'disabled';
  role: 'viewer' | 'analyst' | 'admin';
  branch: string | null;
  created_at: string;
  groups: string[];
  direct_tables: string[];
}

export interface AccountAuditItem {
  id: number;
  actor_id: number;
  account_id: number;
  status: string;
  role: string;
  branch: string | null;
  created_at: string;
}

export interface FeedbackItem {
  id: number;
  trace_id: string;
  username: string;
  question: string;
  metric_code: string;
  helpful: number;
  tags: string[];
  comment: string;
  created_at: string;
}

export interface ScheduledJobItem {
  code: string;
  name: string;
  description: string;
  interval_minutes: number;
  enabled: number;
  last_run_at: string | null;
  last_status: string | null;
  last_message: string | null;
  run_count: number;
}

export interface JobRunItem {
  id: number;
  job_code: string;
  triggered_by: string;
  status: string;
  duration_ms: number;
  message: string;
  created_at: string;
}

export interface YamlCheck {
  kind: 'table' | 'metric';
  name: string;
  ok: boolean;
  exists_in_mysql: boolean;
  missing_columns?: string[];
  detail: string;
}

export interface YamlValidateResult {
  valid: boolean;
  checks: YamlCheck[];
  warnings: string[];
  summary: { kb_name: string; tables: number; metrics: number; faqs: number };
}

export interface YamlDeployResult {
  ok: boolean;
  kb_code: string;
  kb_name: string;
  tables_deployed: number;
  metrics_deployed: number;
  faqs_deployed: number;
  checks: YamlCheck[];
  warnings: string[];
  deployed_at: string;
}

/* ---------- Middle-Platform Pro Extensions ---------- */

export interface KbVersionItem {
  id: number;
  kb_code: string;
  kb_name: string;
  version_no: number;
  yaml_content: string;
  summary: string;
  table_count: number;
  metric_count: number;
  deployed_by: string;
  deployed_at: string;
}

export interface YamlDiffResult {
  from: { id: number; kb_code: string; version_no: number; deployed_at: string };
  to: { id: number; kb_code: string; version_no: number; deployed_at: string };
  added: number;
  removed: number;
  diff: string[];
}

export interface QuestionClusterItem {
  cluster_key: string;
  cluster_name: string;
  domain: string;
  metric_code: string;
  query_count: number;
  avg_ms: number;
  helpful_rate: number;
  in_faq: boolean;
  status: 'covered' | 'needs_tuning' | 'boundary';
  sample_questions: string[];
}

export interface KnowledgeGapItem {
  id: number;
  question: string;
  cluster_name: string;
  domain: string;
  signal_count: number;
  reason: string;
  status: 'open' | 'resolved';
  resolved_action: string;
  created_at: string;
  updated_at: string;
}

export interface ClusterDashboardData {
  flywheel: {
    total_signals: number;
    cluster_count: number;
    open_gaps: number;
    resolved_gaps: number;
    coverage_rate: number;
  };
  clusters: QuestionClusterItem[];
  gaps: KnowledgeGapItem[];
}

export interface LineageNode {
  id: string;
  name: string;
  category: number;
  symbolSize: number;
  meta: Record<string, string | number | undefined>;
}

export interface LineageLink {
  source: string;
  target: string;
  label: string;
  kind: 'fk' | 'metric' | 'rbac';
}

export interface LineageGraphData {
  categories: { name: string }[];
  nodes: LineageNode[];
  links: LineageLink[];
  stats: {
    total_mysql_tables: number;
    total_mysql_fks: number;
    graph_nodes: number;
    graph_links: number;
    core_fk_edges: number;
    metric_nodes: number;
  };
}

export interface SqlPresetItem {
  id: string;
  title: string;
  tag: string;
  sql: string;
}

export interface SqlExecResult {
  columns: string[];
  rows: Record<string, string | number | null>[];
  row_count: number;
  elapsed_ms: number;
  explain: Record<string, string | number | null>[];
  plan_score: number;
  plan_tips: { level: 'ok' | 'warn' | 'info'; text: string }[];
  masked_columns: string[];
}

export type MaskRuleType = 'name_mask' | 'phone' | 'bank_card' | 'id_card' | 'partial_mask' | 'hash_sha256';

export interface MaskingRuleItem {
  id: number;
  table_name: string;
  column_name: string;
  rule_type: MaskRuleType;
  exempt_groups: string[];
  sample_raw: string;
  sample_masked: string;
  description: string;
  enabled: number;
  updated_by: string;
  updated_at: string;
}

export interface GovAuditLogItem {
  id: number;
  actor: string;
  action: string;
  target: string;
  detail: string;
  created_at: string;
}

export interface SecurityDashboardData {
  masking_rules: MaskingRuleItem[];
  audit_logs: GovAuditLogItem[];
  stats: {
    total_rules: number;
    enabled_rules: number;
    audit_count: number;
  };
}

export type KbDomainCode = 'auto' | 'finance' | 'schedule' | 'product' | 'hr';

export interface KbDomainInfo {
  code: Exclude<KbDomainCode, 'auto'>;
  name: string;
  short_name: string;
  partition?: string;
  description: string;
  accessible: boolean;
  group_count: number;
  doc_count: number;
  chunk_count: number;
}

export interface KbDomainOption {
  code: Exclude<KbDomainCode, 'auto'>;
  name: string;
  short_name?: string;
  description?: string;
}

export interface KbDocItem {
  title: string;
  category: string;
  file_type: string;
  domain?: string;
  domain_label?: string;
  chunk_count: number;
  char_count: number;
}
export interface KbGroup {
  id: number;
  group_name: string;
  group_desc: string;
  domain_code?: string;
  domain_label?: string;
  accessible?: boolean;
  is_default: number;
  owner_group: string;
  visibility: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  unit_count: number;
  chunk_count: number;
  char_count: number;
}
export interface KbUnit {
  id: number;
  document_id: string;
  group_id: number;
  group_name?: string;
  domain_code?: string;
  domain_label?: string;
  unit_name: string;
  original_file_name: string;
  file_type: string;
  file_sha256: string;
  chunk_count: number;
  total_text_length: number;
  status: string;
  tags: string[];
  created_by: string;
  created_at: string;
  updated_at: string;
}
export interface KbQuickFaq {
  id: string;
  domain?: string;
  tag: string;
  question: string;
}
export interface KbImportTask {
  task_id: string;
  filename: string;
  status: string;
  running_list: string[];
  done_list: string[];
  durations: Record<string, number>;
  error?: string;
  logs?: string[];
}
export interface KbFolderImportTask {
  ok: boolean;
  task_id: string;
  filename: string;
  rel_path: string;
  bundled_images: number;
  bundled_zip: boolean;
  size: number;
  status: string;
  error?: string;
}
export interface KbFolderImportResult {
  ok: boolean;
  folder_name: string;
  total_files_received: number;
  submitted_count: number;
  failed_count: number;
  matched_images: number;
  skipped_count: number;
  skipped_files: string[];
  tasks: KbFolderImportTask[];
  message: string;
}
export interface KbSampleTemplate {
  id: string;
  domain_code?: string;
  filename: string;
  title: string;
  category: string;
  summary: string;
  content: string;
}
export interface KbOverview {
  online: boolean;
  can_call_llm: boolean;
  can_manage: boolean;
  engine: { name: string; upstream: string; vector_db: string; object_store: string; doc_store: string; meta_db?: string; pipeline: string };
  domains?: KbDomainInfo[];
  stats: { documents: number; chunks: number; sessions: number; groups: number; units: number };
  groups: KbGroup[];
  units: KbUnit[];
  documents: KbDocItem[];
  tasks: KbImportTask[];
  faqs: KbQuickFaq[];
  samples: KbSampleTemplate[];
}
export interface KbCitation {
  index: number;
  title: string;
  category: string;
  score: number | string;
  excerpt: string;
  url?: string;
}
export interface KbProgressEvent {
  status: string;
  done_list: string[];
  running_list: string[];
  durations?: Record<string, number>;
}

export interface KbGraphNode {
  id: string;
  name: string;
  full_name: string;
  category: number;
  symbolSize: number;
  domain: string;
  chunk_count: number;
  doc_count: number;
  excerpt: string;
  sections: string[];
  suggested_query: string;
}
export interface KbGraphLink {
  source: string;
  target: string;
  label: string;
  kind: 'belongs' | 'entity' | 'concept' | 'cooccur';
  weight: number;
}
export interface KbGraphData {
  online: boolean;
  active_domain?: string;
  categories: { name: string }[];
  nodes: KbGraphNode[];
  links: KbGraphLink[];
  stats: {
    groups: number;
    documents: number;
    entities: number;
    concepts: number;
    cross_doc_concepts: number;
    total_nodes: number;
    total_links: number;
    chunks_scanned: number;
    meta_db: string;
  };
}
