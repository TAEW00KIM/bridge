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
  extra_dirs_json: string;
  instructions: string;
  default_mode: ThreadMode;
  default_provider: Provider;
  sort_order?: number | null;
  created_at: string;
}

/** A message waiting for a busy session. source "session" means another Bridge session sent it (MCP). */
export interface QueuedMessageRow {
  id: string;
  thread_id: string;
  seq?: number;
  prompt: string;
  target: "primary" | "verifier";
  attachments_json: string;
  auto_verify: number | null;
  source: "user" | "session";
  source_thread_id: string | null;
  created_at: string;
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
  verify_recipient: "agent" | "user";
  claude_perm_mode: ClaudePermMode;
  pinned: number;
  archived: number;
  sort_order?: number | null;
  parent_thread_id?: string | null;
  worktree_path: string | null;
  worktree_branch: string | null;
  created_at: string;
  updated_at: string;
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
  /** Exact argument fingerprint for watchdog loop detection (distinct from short UI summary). */
  signature?: string;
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
  thinking_text: string;
  tool_events_json: string;
  usage_json: string | null;
  status: TurnStatus;
  round: number;
  created_at: string;
  /** User turns sent by another Bridge session: the sender's thread id (for a child report, the first child). */
  source_thread_id?: string | null;
  /** "session" = sent over bridge MCP (spawn/send), "child_report" = automatic child completion report. */
  source_kind?: "session" | "child_report" | null;
  /** "inbox": the session pulled this message with bridge_check_inbox during a running turn. */
  delivered_via?: "inbox" | null;
}

/** One bridge MCP action (spawn/send/close) taken by a session, shown as a line in that session's transcript. */
export interface SessionLinkRecord {
  id: string;
  thread_id: string;
  turn_id: string | null;
  action: "spawn" | "send" | "close";
  target_thread_id: string;
  target_title: string;
  queued: number;
  position: number | null;
  /** queued_messages.id of a queued send, so the line can flip to "delivered". */
  queue_id?: string | null;
  delivered_at?: string | null;
  created_at: string;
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
  /** When the schedule was last switched on or retimed; a daily job armed after today's time waits for tomorrow. */
  enabled_at: string | null;
  created_at: string;
}

export interface IdleCompactSettings {
  enabled: boolean;
  idleMinutes: number;
  /** Claude idle-compaction minimum context (default 200k). */
  minTokens: number;
  /** AGY idle-compaction minimum context (default 400000, 400k). */
  agyMinTokens: number;
}

export interface RuntimeInitMeta {
  provider: Provider;
  model: string;
  toolsCount: number;
  skillsCount: number;
  mcpServers: Array<{ name: string; status: string }>;
  updatedAt: string;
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

export interface CompactingInfo {
  reason: "auto_idle" | "auto_threshold" | "auto_cli" | "manual";
  startedAt: string;
  contextTokens?: number;
  thresholdTokens?: number;
  idleMinutes?: number;
}

import type { DecisionFlag } from "./decision-flags.js";
import type { DiagnosticItem, DiagnosticsReport } from "./diagnostics.js";
import type { SurfaceBlockRecord } from "./surfaces.js";
import type { WatchdogAlert } from "./watchdog.js";

export type { DiagnosticItem, DiagnosticsReport, SurfaceBlockRecord, WatchdogAlert };

export type StreamEvent =
  | { type: "turn_start"; threadId: string; turn: TurnRecord }
  | { type: "init"; threadId: string; turnId: string; sessionId: string; provider: Provider }
  | { type: "delta"; threadId: string; turnId: string; text: string }
  | { type: "thinking_delta"; threadId: string; turnId: string; text: string }
  | { type: "tool"; threadId: string; turnId: string; tool: ToolEventItem }
  | { type: "permission_request"; threadId: string; request: PermissionRequestItem }
  | { type: "permission_resolved"; threadId: string; requestId: string; optionId: string | null }
  | { type: "turn_done"; threadId: string; turn: TurnRecord }
  | { type: "handoff"; threadId: string; handoff: HandoffRecord }
  | { type: "thread_updated"; thread: ThreadRecord }
  | { type: "run_state"; threadId: string; running: boolean; round?: number; stage?: string }
  | { type: "compact_state"; threadId: string; compacting: CompactingInfo | null }
  | { type: "session_link"; threadId: string; link: SessionLinkRecord }
  | { type: "decision_flags"; threadId: string; flags: DecisionFlag[] }
  | { type: "surface_upsert"; threadId: string; surface: SurfaceBlockRecord }
  | { type: "surface_removed"; threadId: string; surfaceId: string }
  | { type: "watchdog_alert"; threadId: string; alert: WatchdogAlert | null }
  | { type: "diagnostics"; threadId: string; report: DiagnosticsReport | null }
  | { type: "fallback_triggered"; threadId: string; turnId: string; fromProvider: Provider; toProvider: Provider; toModel: string; reason: string };

export interface AsyncTurnSink {
  signal: AbortSignal;
  onInit?: (sessionId: string, meta?: RuntimeInitMeta) => void;
  onDelta?: (text: string) => void;
  onThinking?: (text: string) => void;
  onTool?: (tool: ToolEventItem) => void;
  onCompactState?: (compacting: boolean, meta?: { trigger?: string; preTokens?: number }) => void;
  onPermissionRequest?: AdapterRunOptions["onPermissionRequest"];
  onComplete: (result: AdapterRunResult) => void;
}

export interface AdapterRunOptions {
  threadId?: string;
  cwd: string;
  prompt: string;
  model: string;
  effort?: EffortLevel;
  images?: string[];
  role: "primary" | "verifier";
  sessionId?: string | null;
  forkSession?: boolean;
  allowTests?: boolean;
  readOnly?: boolean;
  steer?: boolean;
  claudePermMode?: ClaudePermMode;
  extraDirs?: string[];
  projectInstructions?: string;
  signal?: AbortSignal;
  onInit?: (sessionId: string, meta?: RuntimeInitMeta) => void;
  onDelta?: (text: string) => void;
  onThinking?: (text: string) => void;
  onTool?: (tool: ToolEventItem) => void;
  onCompactState?: (compacting: boolean, meta?: { trigger?: string; preTokens?: number }) => void;
  onPermissionRequest?: (req: {
    provider: Provider;
    kind?: "permission" | "question";
    toolName: string;
    title: string;
    detail?: string;
    options: PermissionOption[];
    questions?: QuestionFieldItem[];
  }) => Promise<string | null>;
  onBackgroundWakeup?: (info: {
    summary?: string;
    taskId?: string;
    sessionId?: string | null;
  }) => AsyncTurnSink | null;
}

export interface AdapterRunResult {
  sessionId: string | null;
  response: string;
  thinkingText?: string;
  toolEvents: ToolEventItem[];
  usage: TurnUsage;
  isError: boolean;
  aborted: boolean;
  errorMessage?: string;
}
