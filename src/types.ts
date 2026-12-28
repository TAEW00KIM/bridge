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
  /** 1 once company work went through it. */
  work?: number;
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
  /** Set on a bot's conversations. */
  bot_id?: string | null;
  created_at: string;
  updated_at: string;
  /** The main agent works. */
  running?: boolean;
  /** The second agent of a pair works. */
  partnerRunning?: boolean;
  compacting?: CompactingInfo | null;
  waitingApproval?: boolean;
  runStartedAt?: string | null;
  liveTool?: { name: string; summary: string; startedAt: string } | null;
  subagents?: SubagentSummary[];
  /** Messages waiting for this session's current turn to end (server-side queue). */
  queued?: QueuedMessage[];
  /** When something the session scheduled for itself runs next. */
  nextScheduleAt?: string | null;
}

export interface QueuedMessage {
  id: string;
  threadId: string;
  prompt: string;
  target: "primary" | "verifier";
  attachments: string[];
  autoVerify: boolean | null;
  source: "user" | "session" | ConnectorId;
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
  source_kind?: "session" | "child_report" | "resume" | ConnectorId | null;
  /** "inbox": the session pulled this message with bridge_check_inbox during a running turn. */
  delivered_via?: "inbox" | "told" | null;
  /** "verifier": the user said it to the second agent of a pair. */
  to_role?: "verifier" | null;
  /** Said beside the main agent: its turn that was at work, and how much of its answer (UTF-16 length) stood there by then. */
  asked_by?: string | null;
  asked_at?: number | null;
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
  bot_id?: string | null;
  prompt: string;
  interval_minutes: number;
  daily_time: string | null;
  /** ISO weekdays (1 Monday to 7 Sunday) joined by commas; null means every day. */
  days: string | null;
  /** Interval schedules only: runs between these local times ("08:00"). */
  window_start: string | null;
  window_end: string | null;
  /** "active": the Mac was used in the last minutes. "commits": the project has new commits. Joined by commas. */
  conditions: string | null;
  /** Which conversation it runs in. null is the bot's main one. */
  place: "fresh" | ConnectorId | null;
  /** What the server looks at first: the bot is woken only when something is new there. */
  watch: "sessions" | "repo" | "page" | null;
  watch_url: string | null;
  /** 1: also when nothing is new. */
  watch_always: number | boolean;
  /** The project's commit at the last run, for the "commits" condition. */
  seen_commit: string | null;
  last_result: "ok" | "quiet" | "failed" | null;
  /** Why it failed or did not run, for the user. */
  last_note: string | null;
  enabled: number;
  last_run_at: string | null;
  enabled_at: string | null;
  created_at: string;
  /** With a bot's details only. null: switched off. */
  next_run_at?: string | null;
}

export interface BotRecord {
  id: string;
  name: string;
  mark: string;
  project_id: string;
  provider: Provider;
  model: string;
  effort: EffortLevel;
  claude_perm_mode: ClaudePermMode;
  home_thread_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface BotSummary extends BotRecord {
  running: boolean;
  needs: number;
}

export interface BotNeed {
  id: string;
  kind: "permission" | "question" | "review";
  threadId: string;
  threadTitle: string;
  title: string;
  request?: PermissionRequestItem;
}

export interface BotTask {
  threadId: string;
  title: string;
  projectName: string;
  state: "waiting" | "running" | "done" | "error" | "stopped" | "new";
  startedAt: string | null;
  updatedAt: string;
}

export interface BotDetail {
  bot: BotRecord;
  role: string;
  memory: string;
  /** Shared by every bot. */
  user: string;
  skills: Array<{ name: string; description: string; length: number; updatedAt: string }>;
  /** What differs from person to person; `required` ones are asked for before work starts. */
  values: BotValue[];
  valuesText: string;
  limits: { role: number; memory: number; user: number; values: number; skill: number };
  /** Characters put in front of each conversation. */
  contextLength: number;
  needs: BotNeed[];
  /** Notes and skills the bot wrote in a conversation that had read outside text. Not saved until the user says so. */
  proposals: Array<{ id: string; at: string; file: string; note: string; threadId: string; before: string; next: string; error?: string }>;
  tasks: BotTask[];
  schedules: ScheduleRecord[];
  conversations: Array<{ threadId: string; /** Empty while it only has the bot's name. */ title: string; current: boolean; createdAt: string; updatedAt: string; firstMessage: string }>;
}

export type BotFileGroup = "role" | "memory" | "user" | "values" | "skills";

export interface BotValue {
  label: string;
  required: boolean;
  value: string;
}

export type ScheduleTiming = Pick<ScheduleRecord, "daily_time" | "interval_minutes"> & Partial<Pick<ScheduleRecord, "days" | "window_start" | "window_end" | "conditions" | "place" | "watch" | "watch_url" | "watch_always">>;

/** A bot worded from one sentence, for the user to look over. */
export interface BotDraft {
  draft: Pick<BotRecord, "name" | "provider" | "model" | "effort" | "claude_perm_mode"> & {
    role: string;
    project_id: string | null;
    drafted: true;
    schedules: Array<ScheduleTiming & { name: string; prompt: string }>;
  };
  missing: Array<"project_id" | "watch_url">;
}

export interface BotFilePreview {
  name: string;
  mark: string;
  role: string;
  values: BotValue[];
  schedules: Array<ScheduleTiming & { name: string; prompt: string }>;
  skills: Array<{ name: string; description: string; content: string }>;
}

/** Outside services a bot can answer in. Also the source_kind of turns that came in through one. */
export type ConnectorId = "slack" | "telegram";

export interface ConnectorSettings {
  enabled: boolean;
  allowedUsers: string[];
  botId: string;
  allowCompany: boolean;
  claudePermMode: ClaudePermMode;
}

export interface BotFileVersion {
  id: string;
  at: string;
  /** "role", "memory", "user" or "skill:<name>" */
  file: string;
  by: "bot" | "user" | "file";
  /** Name of the bot that wrote it. */
  bot?: string;
  note: string;
  content: string;
  previous: string;
}

/** What a Hermes profile folder would bring, before anything is made. */
export interface HermesPreview {
  folder: string;
  digest: string;
  name: string;
  role: string;
  memory: string;
  user: string[];
  userAdded: number;
  userFits: boolean;
  skills: Array<{ name: string; description: string; stock: boolean; missingTools: string[]; files: number; skippedFiles: number; length: number }>;
  schedules: Array<ScheduleTiming & { name: string; prompt: string; notes: string[] }>;
  left: string[];
  dropped: number;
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
  version?: string;
  commit?: string;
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
      /** Missing in apps that only say whether it worked (the four below). */
      fileAct?: (action: "reveal" | "open" | "editor" | "copy", filePath: string) => Promise<{ ok: boolean; reason?: string }>;
      openPath?: (filePath: string) => Promise<boolean | void>;
      openDefault?: (filePath: string) => Promise<boolean>;
      openInEditor?: (filePath: string) => Promise<boolean>;
      copyFileToClipboard?: (filePath: string) => Promise<boolean>;
      readClipboardImage?: () => Promise<{ name: string; dataUrl: string } | null>;
      /** This window shows the Bridge of another Mac (electron/mac-preload.cjs). */
      otherMac?: boolean;
      /** Missing in apps from before they could show other Macs. */
      macs?: {
        list: () => Promise<MacsState>;
        open: (id: string) => Promise<void>;
        settings: () => Promise<void>;
        onState: (listener: (state: MacsState) => void) => () => void;
        /** The list in the settings has changed. Only in the window of this Mac, like find. */
        reload?: () => Promise<MacsState>;
        find?: () => Promise<{ error?: string; found: OtherMac[] }>;
      };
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

/** A run of this session that was cut off (server/resume.ts). */
export interface Interruption {
  turn_id: string;
  reason: "restart" | "network" | "limit" | "exit";
  state: "waiting" | "offered";
  why: "tool" | "approval" | "again" | "old" | "limit" | "off" | "no-session" | "";
  tool: string;
  due_at: number;
}

export interface OtherMac {
  name: string;
  url: string;
}

export interface MacState {
  id: string;
  name: string;
  /** Only in the window of this Mac. */
  url?: string;
  /** electron/macs.cjs. "" = not asked yet. */
  state: "" | "connected" | "unregistered" | "tailscale-off" | "not-in-tailnet" | "offline" | "no-answer" | "refused" | "certificate" | "no-page" | "this-mac" | "not-bridge";
  waiting: number;
  running: number;
  /** "" also when that Bridge is too old to say. */
  version: string;
  commit: string;
}

export interface MacsState {
  /** Id of the Mac this window shows, "this" for the one the app runs on. */
  current: string;
  thisName: string;
  appVersion: string;
  macs: MacState[];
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
  runs: { turnTimeoutMinutes: number; askWaitMinutes: number; autoResume?: boolean; warmClaudeWorkers: number; warmWorkerIdleMinutes: number };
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
  slack: ConnectorSettings & {
    botToken: string;
    hasBotToken: boolean;
    appToken: string;
    hasAppToken: boolean;
  };
  voice: { geminiKey: string; hasGeminiKey: boolean; workSessions: boolean };
  macs: { name: string; others: OtherMac[] };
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

export interface ConnectorStatus {
  id: string;
  state: "off" | "setup" | "connecting" | "connected" | "error";
  detail: string;
  account: string;
  connectedAt: string | null;
}

/** One bot's Telegram connection. The token never comes along. */
export interface TelegramView {
  botId: string;
  botName: string;
  state: ConnectorStatus["state"];
  detail: string;
  account: string;
  connectedAt: string | null;
  allowedUsers: string[];
  allowCompany: boolean;
  claudePermMode: ClaudePermMode;
  /** There is a conversation that a schedule can report in. */
  talked: boolean;
}

export interface RemoteDevice {
  id: string;
  name: string;
  os: string;
  /** upgrade: a phone in use before devices had to be registered */
  how: "allowed" | "upgrade";
  createdAt: number;
  lastUsedAt: number | null;
  /** The device this page is open on */
  current: boolean;
}

export interface DeviceRequest {
  id: string;
  name: string;
  os: string;
  code: string;
  expiresInMs: number;
}

export interface DevicesReport {
  devices: RemoteDevice[];
  /** Only in Bridge's window on the Mac; elsewhere `requests` is empty */
  canDecide: boolean;
  onThisMac: boolean;
  /** Set for a server without a window: its name in the bridge command */
  terminal: string | null;
  requests: DeviceRequest[];
}

export interface PushStatus {
  publicKey: string;
  subscriptions: Array<{ endpoint: string; label: string; createdAt: string; deviceKnown: boolean }>;
  /** iPhones whose app gets the pushes */
  apps: Array<{ name: string; createdAt: string }>;
  appOnThisDevice: boolean;
}

export interface PushTestResults {
  web: Array<{ endpoint: string; status: number; error?: string }>;
  app: Array<"sent" | "gone" | "failed">;
}
