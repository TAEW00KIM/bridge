export type Provider = "claude" | "agy" | "codex";
export type ThreadMode = "single" | "pair";
export type TurnRole = "user" | "primary" | "verifier" | "system";
export type TurnStatus = "running" | "done" | "error" | "aborted";
export type ClaudePermMode = "acceptEdits" | "auto" | "plan" | "dontAsk" | "bypassPermissions";
export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";
export type ProjectGroup = "Main" | "회사" | "개발" | "학교" | "생활";

export interface ProjectRecord {
  id: string;
  name: string;
  cwd: string;
  group_name: ProjectGroup;
  extra_dirs_json?: string;
  instructions?: string;
  default_mode: ThreadMode;
  default_provider: Provider;
  sort_order?: number | null;
  created_at: string;
}

export interface CompactingInfo {
  reason: "auto_idle" | "auto_threshold" | "auto_cli" | "manual";
  startedAt: string;
  contextTokens?: number;
  thresholdTokens?: number;
  idleMinutes?: number;
}

export interface ThreadRecord {
  id: string;
  project_id: string;
  title: string;
  mode: ThreadMode;
  primary_provider: Provider;
  primary_model: string;
  primary_effort: EffortLevel;
  primary_sid: string | null;
  verifier_provider: Provider;
  verifier_model: string;
  verifier_effort: EffortLevel;
  verifier_sid: string | null;
  auto_verify: number;
  allow_tests: number;
  verify_recipient?: "agent" | "user";
  claude_perm_mode: ClaudePermMode;
  pinned: number;
  archived: number;
  sort_order?: number | null;
  parent_thread_id?: string | null;
  worktree_path: string | null;
  worktree_branch: string | null;
  created_at: string;
  updated_at: string;
  running?: boolean;
  compacting?: CompactingInfo | null;
  waitingApproval?: boolean;
  runStartedAt?: string | null;
  liveTool?: { name: string; summary: string; startedAt: string } | null;
  subagents?: SubagentSummary[];
  /** Messages waiting for this session's current turn to end (server-side queue). */
  queued?: QueuedMessage[];
}

export interface QueuedMessage {
  id: string;
  threadId: string;
  prompt: string;
  target: "primary" | "verifier";
  attachments: string[];
  autoVerify: boolean | null;
  source: "user" | "session";
  sourceThreadId: string | null;
  createdAt: string;
}

export interface SubagentSummary {
  id: string;
  role: string;
  task: string;
  prompt?: string;
  status: "running" | "done" | "error";
  toolName: string;
}

export interface ToolEventItem {
  id: string;
  name: string;
  summary: string;
  status: "running" | "done" | "error";
  detail?: string;
}

export interface TurnUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
  context_used?: number;
  context_size?: number;
  duration_ms?: number;
}

export interface TurnRecord {
  id: string;
  thread_id: string;
  role: TurnRole;
  provider: Provider | null;
  model: string | null;
  prompt: string;
  response: string;
  thinking_text?: string;
  tool_events_json: string;
  usage_json: string | null;
  status: TurnStatus;
  round: number;
  created_at: string;
  /** User turns sent by another Bridge session (bridge MCP) or an automatic child report. */
  source_thread_id?: string | null;
  source_kind?: "session" | "child_report" | null;
  /** "inbox": the session pulled this message with bridge_check_inbox during a running turn. */
  delivered_via?: "inbox" | null;
}

/** A spawn/send/close this session made toward another session (shown as a line in its transcript). */
export interface SessionLink {
  id: string;
  thread_id: string;
  turn_id: string | null;
  action: "spawn" | "send" | "close";
  target_thread_id: string;
  target_title: string;
  queued: number;
  position: number | null;
  queue_id?: string | null;
  delivered_at?: string | null;
  created_at: string;
}

export interface PermissionOption {
  optionId: string;
  label: string;
  kind: string;
}

export interface QuestionOptionItem {
  value: string;
  label: string;
  description?: string;
}

export interface QuestionFieldItem {
  id: string;
  otherId?: string;
  header?: string;
  question: string;
  multiSelect: boolean;
  options: QuestionOptionItem[];
  allowOther?: boolean;
}

export interface PermissionRequestItem {
  id: string;
  threadId: string;
  turnId: string;
  provider: Provider;
  kind?: "permission" | "question";
  toolName: string;
  title: string;
  detail?: string;
  options: PermissionOption[];
  questions?: QuestionFieldItem[];
  createdAt: string;
}

export interface DecisionFlag {
  id: string;
  turnId: string;
  category: "scope_reduction" | "assumption" | "fallback_workaround" | "unverified" | "risky_change";
  label: string;
  excerpt: string;
  severity: "info" | "warn";
}

export interface WatchdogAlert {
  id: string;
  threadId: string;
  turnId: string;
  reason: "repeated_error" | "repeated_tool" | "no_edit_spin";
  title: string;
  detail: string;
  suggestedSteer: string;
  toolCount: number;
  detectedAt: string;
}

export interface DiagnosticItem {
  file: string;
  line: number | null;
  col: number | null;
  severity: "error" | "warn";
  code?: string;
  message: string;
  tool: string;
}

export interface DiagnosticsReport {
  cwd: string;
  ranTools: string[];
  items: DiagnosticItem[];
  errorCount: number;
  warnCount: number;
  durationMs: number;
  checkedAt: string;
  truncated: boolean;
}

export type SurfaceTone = "default" | "muted" | "accent" | "ok" | "warn" | "danger";

export type SurfaceKind = "card" | "status" | "decision" | "review" | "checklist" | "report";

export type SurfaceNode =
  | { type: "text"; text: string; tone?: SurfaceTone }
  | { type: "kv"; items: Array<{ key: string; value: string; tone?: SurfaceTone }> }
  | { type: "metric"; items: Array<{ label: string; value: string; delta?: string; tone?: SurfaceTone }> }
  | { type: "table"; columns: string[]; rows: string[][]; caption?: string }
  | { type: "checklist"; items: Array<{ id: string; label: string; checked?: boolean; note?: string }> }
  | { type: "callout"; title?: string; body: string; tone?: SurfaceTone }
  | { type: "code"; language?: string; code: string; caption?: string }
  | { type: "diff"; file: string; summary?: string; lines: Array<{ kind: "add" | "del" | "ctx" | "hunk"; text: string }> }
  | {
      type: "actions";
      items: Array<{
        id: string;
        label: string;
        prompt?: string;
        style?: "primary" | "secondary" | "danger";
        payload?: Record<string, unknown>;
      }>;
    }
  | { type: "section"; title?: string; collapsed?: boolean; children: SurfaceNode[] };

export interface SurfaceState {
  checked?: Record<string, boolean>;
  lastAction?: {
    actionId: string;
    label: string;
    at: string;
  };
}

export interface SurfaceBlockRecord {
  id: string;
  thread_id: string;
  turn_id: string | null;
  surface_id: string;
  title: string;
  kind: SurfaceKind;
  fallback_text: string;
  nodes_json: string;
  state_json: string;
  status: "active" | "dismissed";
  created_at: string;
  updated_at: string;
}

export interface SurfaceActionRequest {
  type: "toggle_check" | "dismiss" | "trigger";
  itemId?: string;
  checked?: boolean;
  actionId?: string;
  note?: string;
}

export interface HandoffRecord {
  id: string;
  thread_id: string;
  from_turn_id: string;
  to_turn_id: string;
  round: number;
  verdict: "pass" | "revise" | "error";
  created_at: string;
}

export interface ScheduleRecord {
  id: string;
  name: string;
  project_id: string;
  thread_id: string | null;
  prompt: string;
  interval_minutes: number;
  daily_time: string | null;
  enabled: number;
  last_run_at: string | null;
  created_at: string;
}

export interface BoardItem {
  thread: ThreadRecord;
  project: ProjectRecord | null;
  pendingPermissions: PermissionRequestItem[];
  lastTurn: {
    role: TurnRole;
    provider: Provider | null;
    status: TurnStatus;
    snippet: string;
    created_at: string;
  } | null;
}

export interface GitReviewSummary {
  isGit: boolean;
  branch: string;
  changedCount: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  changedFiles: string[];
  aheadCount: number;
}

export interface ReviewQueueItem {
  thread: ThreadRecord;
  project: ProjectRecord | null;
  cwd: string;
  isWorktree: boolean;
  git: GitReviewSummary;
  decisionFlags: DecisionFlag[];
  pendingPermissions: PermissionRequestItem[];
  latestVerdict: "pass" | "revise" | "error" | null;
  lastSnippet: string;
}

export interface GitSnapshot {
  isGit: boolean;
  branch: string;
  statusShort: string;
  changedFiles: string[];
  diff: string;
  truncated: boolean;
}

export interface WorktreeMergePreview {
  branch: string;
  targetBranch: string;
  aheadCount: number;
  commits: Array<{ hash: string; subject: string }>;
  worktreeDirtyCount: number;
  targetDirtyCount: number;
  conflicts: string[];
  canMerge: boolean;
  blockReason: string | null;
}

export interface WorktreeMergeResult {
  ok: boolean;
  mode: "merge" | "squash";
  branch: string;
  targetBranch: string;
  cleanedUp: boolean;
  commitHash: string | null;
  error?: string;
  conflicts?: string[];
}

export interface HealthInfo {
  ok: boolean;
  pid: number;
  rssMB: number;
  heapUsedMB: number;
  cwd: string;
  activeRuns?: number;
  activeThreadIds?: string[];
  waitingApprovalIds?: string[];
  compactingThreadIds?: string[];
  remoteUrl?: string | null;
  remoteDnsUrl?: string | null;
  remoteListening?: boolean;
  remoteHttpsUrl?: string | null;
  certValidTo?: string | null;
  certError?: string | null;
  tailscaleOwner?: string | null;
}

export interface UploadedAttachment {
  filename: string;
  name: string;
  path: string;
  url: string;
  size: number;
  isImage: boolean;
}

export interface LimitWindow {
  remainingPct: number;
  resetsAt: string | null;
}

export interface ProviderLimits {
  status: "ok" | "login_required" | "unavailable";
  fiveHour: LimitWindow | null;
  weekly: LimitWindow | null;
  error?: string;
  fetchedAt: string;
}

export interface UsageLimitsReport {
  claude: ProviderLimits;
  agy: ProviderLimits;
}

export interface CliVersionEvent {
  tool: "claude" | "agy" | "codex";
  from: string | null;
  to: string;
  at: string;
  workers?: string;
  notes?: { items: string[]; url: string | null };
}

export interface CliVersionsReport {
  state: {
    claude: { version: string | null; checkedAt: string | null };
    agy: { version: string | null; checkedAt: string | null };
    /** Absent on older servers. */
    codex?: { version: string | null; checkedAt: string | null };
    lastCheckAt: string | null;
    lastError: string | null;
    events: CliVersionEvent[];
  };
  claudeWorkers?: { generation: number; total: number; stale: number };
  agyAutoCompact?: string | null;
}

export interface UsageReport {
  agyQuota: Array<{ group: string; metric: string; remaining: string; resetAt: string }>;
  server: { rssMB: number; activeRuns: number };
}

export interface ContextBreakdownSegment {
  key: string;
  label: string;
  tokens: number;
  percent: number;
  color: string;
  estimated?: boolean;
  count?: number;
}

export interface ThreadContextReport {
  provider: Provider;
  model: string;
  contextUsed: number;
  contextSize: number;
  usedPercent: number;
  autocompactPct: number | null;
  autocompactTokens: number | null;
  freeTokens: number;
  segments: ContextBreakdownSegment[];
  deferredMcpCount?: number;
  loadedMcpCount?: number;
  loadedSystemToolCount?: number;
  memoryFileCount?: number;
  lastCompactedAt?: string | null;
  lastCompactPreTokens?: number | null;
  lastCompactPostTokens?: number | null;
  source: "claude_jsonl" | "turn_usage" | "none";
}

export interface IdleCompactSettings {
  enabled: boolean;
  idleMinutes: number;
  /** Claude idle-compaction minimum context (default 200k). */
  minTokens: number;
  /** AGY idle-compaction minimum context (default 400000, 400k). */
  agyMinTokens: number;
}

export interface ProjectWorkspaceDetails {
  memoryDir: string;
  memoryFiles: Array<{ name: string; path: string; size: number; updatedAt: string }>;
  claudeMdPath: string;
  claudeMdExists: boolean;
  claudeMdContent: string;
  extraDirs: string[];
  instructions: string;
}

export interface ThreadArtifactItem {
  name: string;
  path: string;
  exists: boolean;
  ext: string;
}

export interface ClaudeCodeImportPreview {
  presets: Array<{
    name: string;
    cwd: string;
    model?: string;
    effort?: string;
    exists: boolean;
    extraFolders: string[];
  }>;
  extraFoldersByCwd: Record<string, string[]>;
  scheduledTasks: Array<{
    id: string;
    displayName: string;
    cronExpression?: string;
    dailyTime: string | null;
    intervalMinutes: number;
    enabled: boolean;
    cwd: string;
    prompt: string;
  }>;
}

export interface ModelOption {
  id: string;
  label: string;
  desc: string;
}

/** Codex model used before /api/providers answers; same as the server's fallback list default. */
export const CODEX_FALLBACK_MODEL = "gpt-6.1-sol";
export const AGY_FALLBACK_MODEL = "gemini-4-neon-high";

export interface ProviderInfo {
  id: Provider;
  name: string;
  installed: boolean;
  version: string;
  desc: string;
  models: ModelOption[];
  /** Codex only: default model for new sessions (the list is in catalog priority order). */
  defaultModel?: string;
}

export interface RuleFileStatus {
  label: string;
  path: string;
  exists: boolean;
  bytes: number;
}

export interface McpConfigItem {
  name: string;
  scope: "user" | "project" | "agy" | "codex";
  enabled: boolean;
  transport: string;
}

export interface RuntimeInitMeta {
  provider: Provider;
  model: string;
  toolsCount: number;
  skillsCount: number;
  mcpServers: Array<{ name: string; status: string }>;
  updatedAt: string;
}

export interface ProjectEnvReport {
  cwd: string;
  claude: {
    rules: RuleFileStatus[];
    memoryDir: string;
    memoryExists: boolean;
    memoryFileCount: number;
    mcpConfigured: McpConfigItem[];
    skillsCount: number;
    runtimeMeta?: RuntimeInitMeta | null;
  };
  agy: {
    rules: RuleFileStatus[];
    mcpConfigured: McpConfigItem[];
    askRuleCount: number;
    skillsCount: number;
    runtimeMeta?: RuntimeInitMeta | null;
  };
  codex: {
    rules: RuleFileStatus[];
    mcpConfigured: McpConfigItem[];
    runtimeMeta?: RuntimeInitMeta | null;
  };
}

export interface LocalClaudeSessionSummary {
  sessionId: string;
  title: string;
  updatedAt: string;
  sizeKB: number;
}

export interface DirectoryListing {
  current: string;
  parent: string | null;
  shortcuts: Array<{ label: string; path: string }>;
  entries: Array<{ name: string; path: string; isGit: boolean }>;
}

declare global {
  interface Window {
    bridgeDesktop?: {
      isElectron: boolean;
      pickDirectory: () => Promise<string | null>;
      openPath?: (filePath: string) => Promise<boolean | void>;
      openDefault?: (filePath: string) => Promise<boolean>;
      openInEditor?: (filePath: string) => Promise<boolean>;
      copyFileToClipboard?: (filePath: string) => Promise<boolean>;
      readClipboardImage?: () => Promise<{ name: string; dataUrl: string } | null>;
      /** Present only in desktop builds that ship the built-in updater (electron/main.cjs). */
      updates?: {
        getState: () => Promise<DesktopUpdateState>;
        check: () => Promise<DesktopUpdateState>;
        install: () => Promise<DesktopUpdateState>;
        setAutoCheck: (on: boolean) => Promise<DesktopUpdateState>;
        onState: (listener: (state: DesktopUpdateState) => void) => () => void;
      };
    };
  }
}

export interface DesktopUpdateState {
  supported: boolean;
  reason: string;
  status: "idle" | "checking" | "downloading" | "none" | "ready" | "error";
  currentVersion: string;
  availableVersion: string;
  checkedAt: number;
  error: string;
  autoCheck: boolean;
}

/** Server-wide settings (server/settings.ts). Secrets come back blank with a has* flag. */
export type PushEvent = "done" | "error" | "permission" | "question" | "childReport";
export interface AppSettings {
  general: {
    defaultProvider: Provider | "auto";
    newSessionMode: ThreadMode;
    busySendMode: "steer" | "queue" | "interrupt";
    worktreeByDefault: boolean;
    concurrentRunLimit: number;
  };
  models: {
    claude: string;
    agy: string;
    codex: string;
    followNewModels: boolean;
    primaryEffort: EffortLevel;
    verifierEffort: EffortLevel;
    claudePermMode: ClaudePermMode;
    verifierProvider: Provider | "auto";
    autoVerify: boolean;
    allowTests: boolean;
    verifyRecipient: "agent" | "user";
    autoFallback?: boolean;
    fallbackOrder?: Provider[];
  };
  runs: { turnTimeoutMinutes: number; warmClaudeWorkers: number; warmWorkerIdleMinutes: number };
  terminal: { maxSessions: number; idleMinutes: number };
  notify: {
    events: Record<PushEvent, boolean>;
    doneMinSeconds: number;
    webPush: boolean;
    webhookUrl: string;
    webhookToken: string;
    hasWebhookToken: boolean;
    sshHost: string;
    sshEndpoint: string;
    sshTokenPath: string;
  };
  advanced: {
    cliUpdateMode: "on" | "record" | "off";
    cliUpdateHours: number;
    usagePollMinutes: number;
    uploadMaxMB: number;
    previewMaxMB: number;
    remoteAccess: boolean;
    phoneHttps: boolean;
    computerUse: boolean;
    browserPresets: string[];
  };
}
export type DeepPartial<T> = { [K in keyof T]?: T[K] extends Array<unknown> ? T[K] : T[K] extends object ? DeepPartial<T[K]> : T[K] };
export type AppSettingsPatch = DeepPartial<AppSettings>;

export interface PushStatus {
  publicKey: string;
  subscriptions: Array<{ endpoint: string; label: string; createdAt: string }>;
}
