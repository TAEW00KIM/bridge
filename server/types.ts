import type { InterruptionView } from "./resume.js";
import type { SessionCron } from "./session-crons.js";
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

/** A message waiting for a busy session. source "session" means another Bridge session sent it (MCP), "slack" and "telegram" the connectors. */
export interface QueuedMessageRow {
  id: string;
  thread_id: string;
  seq?: number;
  prompt: string;
  target: "primary" | "verifier";
  attachments_json: string;
  auto_verify: number | null;
  source: "user" | "session" | "slack" | "telegram";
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
  /** Set on conversations that belong to a bot. */
  bot_id?: string | null;
  created_at: string;
  updated_at: string;
}

/** A bot: settings for its conversations. Role and memory live in files (server/bots.ts). */
export interface BotRecord {
  id: string;
  name: string;
  /** Up to two characters shown before the name, when the user set them. */
  mark: string;
  project_id: string;
  provider: Provider;
  model: string;
  effort: EffortLevel;
  claude_perm_mode: ClaudePermMode;
  /** The conversation that opens when the bot is selected; schedules run here. */
  home_thread_id: string | null;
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
  /** "session" = sent over bridge MCP (spawn/send), "child_report" = automatic child completion report, "resume" = Bridge going on with a run that was cut off (resume.ts), "slack" / "telegram" = that connector. */
  source_kind?: "session" | "child_report" | "resume" | "slack" | "telegram" | null;
  /** "inbox": the session pulled this message with bridge_check_inbox during a running turn. */
  /** "told": said to Neon, and passed on to the main agent since. */
  delivered_via?: "inbox" | "told" | null;
  /** User turns: said to the verifier's side, not to the main agent. */
  to_role?: "verifier" | null;
  /**
   * Verifier turns: the main agent's turn that asked, and how much of its answer (UTF-16 length) stood before the
   * question. User turns with to_role: the turn the main agent was at, if any, and the same.
   */
  asked_by?: string | null;
  asked_at?: number | null;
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
  /** Runs in this bot's current conversation instead of thread_id. */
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
  place: "fresh" | "slack" | "telegram" | null;
  /** What the server looks at first; the bot is woken only when something is new there. See watch.ts. */
  watch: "sessions" | "repo" | "page" | null;
  watch_url: string | null;
  /** 1: wakes the bot each time, also when nothing is new. */
  watch_always: number;
  /** The project's commit at the last run, for the "commits" condition. */
  seen_commit: string | null;
  /** Set while a run goes on, so that a run cut off by a restart is noticed. */
  run_started_at: string | null;
  last_result: "ok" | "quiet" | "failed" | null;
  /** Why it failed or did not run, for the user. */
  last_note: string | null;
  enabled: number;
  last_run_at: string | null;
  /** When the schedule was last switched on or retimed; a daily job armed after today's time waits for tomorrow. */
  enabled_at: string | null;
  created_at: string;
}

/** A run of a bot's schedule that had something to tell, or the first one that failed. */
export interface ScheduleRun {
  id: string;
  schedule_id: string;
  bot_id: string;
  name: string;
  thread_id: string | null;
  result: "ok" | "failed";
  /** The start of the answer, or why it failed. */
  text: string;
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
  /** The whole shell command, when that is what needs approval (title shortens it). */
  command?: string;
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

import type { DiagnosticItem, DiagnosticsReport } from "./diagnostics.js";
import type { SurfaceBlockRecord } from "./surfaces.js";
import type { WatchdogAlert } from "./watchdog.js";

export type { DiagnosticItem, DiagnosticsReport, SurfaceBlockRecord, WatchdogAlert };

export type StreamEvent =
  | { type: "turn_start"; threadId: string; turn: TurnRecord }
  | { type: "init"; threadId: string; turnId: string; sessionId: string; provider: Provider }
  /** `end`: length of the turn's answer with this piece (UTF-16), to tell a piece already in a snapshot from a missing one. */
  | { type: "delta"; threadId: string; turnId: string; text: string; end?: number }
  | { type: "thinking_delta"; threadId: string; turnId: string; text: string }
  | { type: "tool"; threadId: string; turnId: string; tool: ToolEventItem }
  | { type: "permission_request"; threadId: string; request: PermissionRequestItem }
  | { type: "permission_resolved"; threadId: string; requestId: string; optionId: string | null; expired?: true }
  | { type: "turn_done"; threadId: string; turn: TurnRecord }
  | { type: "handoff"; threadId: string; handoff: HandoffRecord }
  | { type: "thread_updated"; thread: ThreadRecord }
  | { type: "run_state"; threadId: string; running: boolean; round?: number; stage?: string }
  /** The verifier's side has a run of its own beside the main one (partner.ts). */
  | { type: "partner_state"; threadId: string; running: boolean }
  | { type: "compact_state"; threadId: string; compacting: CompactingInfo | null }
  | { type: "session_link"; threadId: string; link: SessionLinkRecord }
  | { type: "interruption"; threadId: string; interruption: InterruptionView | null }
  | { type: "surface_upsert"; threadId: string; surface: SurfaceBlockRecord }
  | { type: "surface_removed"; threadId: string; surfaceId: string }
  | { type: "watchdog_alert"; threadId: string; alert: WatchdogAlert | null }
  | { type: "diagnostics"; threadId: string; report: DiagnosticsReport | null }
  | { type: "fallback_triggered"; threadId: string; turnId: string; fromProvider: Provider; toProvider: Provider; toModel: string; reason: string };

export interface AsyncTurnSink {
  signal: AbortSignal;
  onProcess?: (pid: number | undefined) => void;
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
  /** The process that gets the message, before it does. */
  onProcess?: (pid: number | undefined) => void;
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
    command?: string;
    options: PermissionOption[];
    questions?: QuestionFieldItem[];
  }) => Promise<string | null>;
  onBackgroundWakeup?: (info: {
    summary?: string;
    taskId?: string;
    sessionId?: string | null;
    /** What the session had scheduled for itself, when that is what starts now. */
    scheduled?: string;
  }) => AsyncTurnSink | null;
  /** Keeps what the session schedules for itself (session-crons.ts). */
  crons?: {
    record: (sessionId: string, jobs: SessionCron[], deleted: Set<string>) => SessionCron[];
    mayFire: (sessionId: string | null, last: boolean) => boolean | "wait";
    fired: () => void;
    dueLabel: () => string;
  };
}

export interface AdapterRunResult {
  sessionId: string | null;
  response: string;
  /** The closing answer alone, when the adapter knows it. `response` also has the text written between tool calls. */
  finalText?: string;
  thinkingText?: string;
  toolEvents: ToolEventItem[];
  usage: TurnUsage;
  isError: boolean;
  aborted: boolean;
  errorMessage?: string;
  /**
   * Set when a message sent into this running turn took over the session. "cut": the CLI read it mid-turn, so this
   * result is only the part before it. "answered": this turn ended with its own answer and the message comes next.
   */
  steered?: "cut" | "answered";
  /** The session ended before the CLI read this run's message. */
  unread?: boolean;
}
