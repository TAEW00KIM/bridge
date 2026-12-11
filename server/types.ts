export type Provider = "claude" | "agy" | "codex";
export type ThreadMode = "single" | "pair";
export type TurnRole = "user" | "primary" | "verifier" | "system";
export type TurnStatus = "running" | "done" | "error" | "aborted";
export type ClaudePermMode = "acceptEdits" | "auto" | "plan" | "dontAsk";
export type EffortLevel = "low" | "medium" | "high" | "max";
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

export interface IdleCompactSettings {
  enabled: boolean;
  idleMinutes: number;
  minTokens: number;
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
  | { type: "run_state"; threadId: string; running: boolean; round?: number; stage?: string };

export interface AsyncTurnSink {
  signal: AbortSignal;
  onInit?: (sessionId: string, meta?: RuntimeInitMeta) => void;
  onDelta?: (text: string) => void;
  onThinking?: (text: string) => void;
  onTool?: (tool: ToolEventItem) => void;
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
