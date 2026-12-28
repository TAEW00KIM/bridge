import type { FindResult } from "./utils/fileProblem";
import type {
  AppSettings,
  AppSettingsPatch,
  BoardItem,
  BotDetail,
  BotDraft,
  BotFileGroup,
  BotFilePreview,
  BotFileVersion,
  BotRecord,
  BotSummary,
  ClaudeCodeImportPreview,
  ClaudePermMode,
  CliVersionsReport,
  ConnectorStatus,
  DevicesReport,
  DiagnosticsReport,
  DirectoryListing,
  EffortLevel,
  GitSnapshot,
  HandoffRecord,
  HealthInfo,
  HermesPreview,
  IdleCompactSettings,
  Interruption,
  LocalClaudeSessionSummary,
  PermissionRequestItem,
  ProjectEnvReport,
  ProjectGroup,
  ProjectRecord,
  ProjectWorkspaceDetails,
  Provider,
  ProviderInfo,
  PushStatus,
  PushTestResults,
  ReviewQueueItem,
  ScheduleRecord,
  ScheduleTiming,
  SessionLink,
  SurfaceActionRequest,
  SurfaceBlockRecord,
  TelegramView,
  ThreadArtifactItem,
  ThreadContextReport,
  ThreadMode,
  ThreadRecord,
  TurnRecord,
  UploadedAttachment,
  UsageLimitsReport,
  UsageReport,
  WatchdogAlert,
  WorktreeMergePreview,
  WorktreeMergeResult,
} from "./types";
import { tr } from "./i18n";
import { REFUSED_CODE, RefusedReads } from "./utils/refusedReads";

const REQUEST_TIMEOUT_MS = 15_000;
const LONG_REQUEST_TIMEOUT_MS = 120_000;

/** The server did not answer (network error or timeout). An HTTP error response is not one of these. */
export class NetworkError extends Error {
  constructor(message = tr("서버에 연결하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.", "Could not reach the server. Check the connection and try again.")) {
    super(message);
    this.name = "NetworkError";
  }
}

/** Structured HTTP error carrying status code and parsed JSON body (e.g. 409 worktree_dirty). */
export class ApiError extends Error {
  status: number;
  data: Record<string, unknown>;
  constructor(status: number, message: string, data: Record<string, unknown> = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.data = data;
  }
}

/** Random id for one send of one draft. crypto.randomUUID is missing on plain http (the phone over the tailnet). */
export function newClientMessageId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface ConnectionState {
  down: boolean;
  /** The server answers, but is too busy to tell who is asking: reads wait (utils/refusedReads.ts). */
  busy: boolean;
  /** Time of the last successful response, when the connection went down. */
  lastOkAt: number | null;
}

let connection: ConnectionState = { down: false, busy: false, lastOkAt: null };
let lastOkAt: number | null = null;
const connectionListeners = new Set<() => void>();

function setConnectionDown(down: boolean) {
  if (connection.down === down) return;
  connection = { ...connection, down, lastOkAt: down ? lastOkAt : null };
  for (const fn of connectionListeners) fn();
}
function setConnectionBusy(busy: boolean) {
  if (connection.busy === busy) return;
  connection = { ...connection, busy };
  for (const fn of connectionListeners) fn();
}

export const getConnectionState = () => connection;
export function subscribeConnection(fn: () => void) {
  connectionListeners.add(fn);
  return () => {
    connectionListeners.delete(fn);
  };
}

type ReqInit = RequestInit & { timeoutMs?: number; silent?: boolean; /** A write that may go out late, too. */ waitIfRefused?: boolean };

const reads = new RefusedReads({
  probe: () => once("/api/settings", { silent: true }),
  isRefusal: (err) => err instanceof ApiError && err.data.code === REFUSED_CODE,
  onWaiting: setConnectionBusy,
});

/** Reads that were refused wait and ask again; a refused write is told to the user, who may want it differently by then. */
function req<T>(url: string, init?: ReqInit): Promise<T> {
  const read = !init?.method || init.method === "GET";
  if (!read && !init?.waitIfRefused) return once<T>(url, init);
  return reads.run(() => once<T>(url, init), { key: read ? url : undefined, signal: init?.signal });
}

/**
 * A picture hidden after an error stays hidden. When the error was such a refusal it is loaded again instead, once
 * the server knows this window.
 */
export async function pictureFailed(img: HTMLImageElement, giveUp: () => void) {
  const src = img.src;
  const url = new URL(src, window.location.href);
  if (url.origin !== window.location.origin || !url.pathname.startsWith("/api/")) return giveUp();
  const res = await fetch(src, { method: "HEAD" }).catch(() => null);
  if (res?.ok) url.searchParams.set("again", String(Date.now()));
  else if (res?.status !== 503) return giveUp();
  else {
    await reads.whenOpen();
    url.searchParams.set("again", String(Date.now()));
  }
  // Tried again once by itself: a file that is there but is no picture must not go round for ever.
  if (res?.ok && new URL(src, window.location.href).searchParams.has("again")) return giveUp();
  if (img.isConnected && img.src === src) img.src = url.href;
}

/**
 * This device was removed on the Mac: its address now shows the registration page. Not over and over, should an old
 * page come from the cache instead.
 */
function openRegistration() {
  const KEY = "bridge.registration.opened";
  try {
    if (Date.now() - Number(sessionStorage.getItem(KEY) || 0) < 30_000) return;
    sessionStorage.setItem(KEY, String(Date.now()));
  } catch {
    return;
  }
  window.location.reload();
}

async function once<T>(url: string, init?: ReqInit): Promise<T> {
  const { timeoutMs = REQUEST_TIMEOUT_MS, silent = false, waitIfRefused: _, ...fetchInit } = init ?? {};
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, timeoutMs);
  const outer = fetchInit.signal;
  const onOuterAbort = () => ac.abort();
  if (outer) {
    if (outer.aborted) ac.abort();
    else outer.addEventListener("abort", onOuterAbort, { once: true });
  }
  try {
    const res = await fetch(url, {
      ...fetchInit,
      signal: ac.signal,
      headers: {
        "Content-Type": "application/json",
        ...(fetchInit.headers ?? {}),
      },
    });
    const data = await res.json().catch(() => ({}));
    lastOkAt = Date.now();
    setConnectionDown(false);
    if (!res.ok) {
      const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
      const msg = typeof obj.error === "string" && obj.error ? obj.error : `요청 실패 (${res.status})`;
      if (res.status === 401 && obj.code === "device_unregistered") openRegistration();
      throw new ApiError(res.status, msg, obj);
    }
    return data as T;
  } catch (err) {
    // A caller-initiated abort keeps its own AbortError; only a timeout or a failed fetch means "unreachable".
    if (outer?.aborted && !timedOut) throw err;
    if (timedOut || err instanceof TypeError) {
      if (!silent) setConnectionDown(true);
      throw new NetworkError();
    }
    throw err;
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", onOuterAbort);
  }
}

export const api = {
  health: () => req<HealthInfo>("/api/health"),

  getUsage: () => req<UsageReport>("/api/usage"),

  getUsageLimits: (provider: "claude" | "agy", refresh = false) =>
    req<Partial<UsageLimitsReport>>(`/api/usage/limits?provider=${provider}${refresh ? "&refresh=1" : ""}`, { timeoutMs: LONG_REQUEST_TIMEOUT_MS }),

  getCliVersions: () => req<CliVersionsReport>("/api/cli-versions", { timeoutMs: LONG_REQUEST_TIMEOUT_MS }),

  listProviders: (refresh = false) =>
    req<{ providers: ProviderInfo[]; defaultProvider?: Provider }>(
      refresh ? "/api/providers?refresh=1" : "/api/providers",
      refresh ? { timeoutMs: LONG_REQUEST_TIMEOUT_MS } : undefined
    ),

  listSkills: (projectId?: string) =>
    req<{
      skills: Array<{
        name: string;
        description: string;
        providers: Array<"claude" | "agy">;
        source: "custom" | "plugin" | "project";
        invocation: "auto" | "manual";
        path: string;
      }>;
    }>(projectId ? `/api/skills?projectId=${encodeURIComponent(projectId)}` : "/api/skills"),

  listDirs: (dir?: string) =>
    req<DirectoryListing>(dir ? `/api/fs/list?dir=${encodeURIComponent(dir)}` : "/api/fs/list"),

  listProjects: () => req<{ projects: ProjectRecord[] }>("/api/projects"),

  createProject: (body: {
    name?: string;
    cwd: string;
    group_name?: ProjectGroup;
    default_mode?: ThreadMode;
    default_provider?: Provider;
  }) =>
    req<{ project: ProjectRecord }>("/api/projects", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  updateProject: (
    id: string,
    body: Partial<{
      name: string;
      group_name: ProjectGroup;
      extra_dirs: string[];
      instructions: string;
      default_provider: Provider;
    }>
  ) =>
    req<{ project: ProjectRecord }>(`/api/projects/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),

  getProjectWorkspace: (projectId: string) =>
    req<{ workspace: ProjectWorkspaceDetails }>(`/api/projects/${projectId}/workspace`),

  saveProjectClaudeMd: (projectId: string, content: string) =>
    req<{ ok: boolean; path: string; bytes: number }>(`/api/projects/${projectId}/claude-md`, {
      method: "PUT",
      body: JSON.stringify({ content }),
    }),

  saveProjectMemory: (projectId: string, name: string, content: string) =>
    req<{ ok: boolean; name: string; path: string }>(`/api/projects/${projectId}/memory`, {
      method: "PUT",
      body: JSON.stringify({ name, content }),
    }),

  previewClaudeCodeImport: () =>
    req<{ preview: ClaudeCodeImportPreview }>("/api/import/claude-code"),

  runClaudeCodeImport: (body?: {
    importPresets?: boolean;
    importExtraFolders?: boolean;
    importSchedules?: boolean;
  }) =>
    req<{
      ok: boolean;
      importedProjects: string[];
      updatedExtras: string[];
      importedSchedules: string[];
    }>("/api/import/claude-code", {
      method: "POST",
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      body: JSON.stringify(body ?? {}),
    }),

  deleteProject: (id: string, opts?: { force?: boolean }) =>
    req<{ ok: boolean }>(`/api/projects/${id}${opts?.force ? "?force=1" : ""}`, { method: "DELETE", timeoutMs: LONG_REQUEST_TIMEOUT_MS }),

  reorder: (body: { projects?: string[]; threads?: string[] }) =>
    req<{ ok: boolean }>("/api/reorder", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  getGit: (projectId: string, threadId?: string) =>
    req<GitSnapshot>(
      threadId
        ? `/api/projects/${projectId}/git?threadId=${encodeURIComponent(threadId)}`
        : `/api/projects/${projectId}/git`
    ),

  getEnv: (projectId: string) => req<ProjectEnvReport>(`/api/projects/${projectId}/env`),

  listProjectFiles: (projectId: string, q: string, threadId?: string) => {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (threadId) params.set("threadId", threadId);
    return req<{ files: string[] }>(`/api/projects/${projectId}/files?${params.toString()}`);
  },

  uploadFile: (name: string, dataBase64: string, signal?: AbortSignal) =>
    req<UploadedAttachment>("/api/uploads", {
      method: "POST",
      body: JSON.stringify({ name, dataBase64 }),
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      signal,
    }),

  listClaudeSessions: (projectId: string) =>
    req<{ sessions: LocalClaudeSessionSummary[] }>(`/api/projects/${projectId}/claude-sessions`),

  listThreads: (projectId?: string) =>
    req<{ threads: ThreadRecord[] }>(
      projectId ? `/api/threads?projectId=${encodeURIComponent(projectId)}` : "/api/threads"
    ),

  getThreadContext: (id: string) => req<{ context: ThreadContextReport }>(`/api/threads/${id}/context`),

  getThreadArtifacts: (id: string) => req<{ artifacts: ThreadArtifactItem[] }>(`/api/threads/${id}/artifacts`),

  autoTitleThread: (id: string) =>
    req<{ thread: ThreadRecord; title: string }>(`/api/threads/${id}/auto-title`, {
      method: "POST",
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
    }),

  createThread: (body: {
    project_id: string;
    title?: string;
    mode?: ThreadMode;
    primary_provider?: Provider;
    primary_model?: string;
    primary_effort?: EffortLevel;
    verifier_provider?: Provider;
    verifier_model?: string;
    verifier_effort?: EffortLevel;
    auto_verify?: boolean;
    allow_tests?: boolean;
    verify_recipient?: "agent" | "user";
    claude_perm_mode?: ClaudePermMode;
    pinned?: boolean;
    use_worktree?: boolean;
  }) =>
    req<{ thread: ThreadRecord }>("/api/threads", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  getThreadDetail: (
    id: string,
    signalOrOpts?: AbortSignal | { signal?: AbortSignal; turnLimit?: number; silent?: boolean }
  ) => {
    const opts =
      signalOrOpts && "aborted" in signalOrOpts
        ? { signal: signalOrOpts as AbortSignal }
        : (signalOrOpts ?? {});
    const qs =
      typeof opts.turnLimit === "number" && opts.turnLimit > 0
        ? `?turnLimit=${Math.floor(opts.turnLimit)}`
        : "";
    return req<{
      thread: ThreadRecord;
      project: ProjectRecord;
      turns: TurnRecord[];
      totalTurns?: number;
      hasMoreTurns?: boolean;
      handoffs: HandoffRecord[];
      links?: SessionLink[];
      pendingPermissions?: PermissionRequestItem[];
      surfaces?: SurfaceBlockRecord[];
      watchdogAlert?: WatchdogAlert | null;
      diagnostics?: DiagnosticsReport | null;
    }>(`/api/threads/${id}${qs}`, { signal: opts.signal, silent: opts.silent });
  },

  runDiagnostics: (threadId: string) =>
    req<{ ok: boolean; diagnostics: DiagnosticsReport | null }>(`/api/threads/${threadId}/diagnostics/run`, {
      method: "POST",
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
    }),

  dismissWatchdogAlert: (threadId: string) =>
    req<{ ok: boolean }>(`/api/threads/${threadId}/watchdog/dismiss`, {
      method: "POST",
    }),

  sendSurfaceAction: (threadId: string, surfaceId: string, body: SurfaceActionRequest) =>
    req<{
      ok: boolean;
      surface?: SurfaceBlockRecord;
      dismissed?: boolean;
      dispatched?: boolean;
      queued?: boolean;
      position?: number;
      steered?: boolean;
    }>(`/api/threads/${threadId}/surfaces/${encodeURIComponent(surfaceId)}/action`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  updateThread: (
    id: string,
    body: Partial<{
      title: string;
      mode: ThreadMode;
      primary_provider: Provider;
      primary_model: string;
      primary_effort: EffortLevel;
      verifier_provider: Provider;
      verifier_model: string;
      verifier_effort: EffortLevel;
      auto_verify: boolean;
      allow_tests: boolean;
      verify_recipient: "agent" | "user";
      claude_perm_mode: ClaudePermMode;
      pinned: boolean;
      archived: boolean;
    }>
  ) =>
    req<{ thread: ThreadRecord }>(`/api/threads/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),

  deleteThread: (id: string, opts?: { force?: boolean }) =>
    req<{ ok: boolean }>(`/api/threads/${id}${opts?.force ? "?force=1" : ""}`, { method: "DELETE", timeoutMs: LONG_REQUEST_TIMEOUT_MS }),

  sendMessage: (
    threadId: string,
    body: {
      prompt: string;
      target?: "primary" | "verifier";
      autoVerify?: boolean;
      maxRounds?: number;
      attachments?: string[];
      steer?: boolean;
      interrupt?: boolean;
      /** Same id when the same draft is sent again after a timeout: the server answers a repeat without sending twice. */
      clientMessageId?: string;
    }
  ) =>
    req<{ accepted: boolean; queued?: boolean; position?: number; queueId?: string; steered?: boolean; interrupted?: boolean; duplicate?: boolean }>(
      `/api/threads/${threadId}/messages`,
      {
        method: "POST",
        body: JSON.stringify(body),
      }
    ),

  cancelQueuedMessage: (threadId: string, queueId: string) =>
    req<{ ok: boolean }>(`/api/threads/${threadId}/queue/${encodeURIComponent(queueId)}`, { method: "DELETE" }),

  sendQueuedMessageNow: (threadId: string, queueId: string, mode?: "steer" | "interrupt") =>
    req<{ ok: boolean }>(`/api/threads/${threadId}/queue/${encodeURIComponent(queueId)}/send`, {
      method: "POST",
      body: JSON.stringify({ mode }),
    }),

  rewindThread: (threadId: string, turnId: string) =>
    req<{
      ok: boolean;
      thread: ThreadRecord;
      turns: TurnRecord[];
      handoffs: HandoffRecord[];
      restoredPrompt: string;
      removedCount: number;
      undoToken: string;
    }>(`/api/threads/${threadId}/rewind`, {
      method: "POST",
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      body: JSON.stringify({ turnId }),
    }),

  undoRewindThread: (threadId: string, undoToken: string) =>
    req<{
      ok: boolean;
      thread: ThreadRecord;
      turns: TurnRecord[];
      handoffs: HandoffRecord[];
    }>(`/api/threads/${threadId}/rewind/undo`, {
      method: "POST",
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      body: JSON.stringify({ undoToken }),
    }),

  handoff: (
    threadId: string,
    body: { fromTurnId: string; target: "primary" | "verifier"; note?: string }
  ) =>
    req<{ accepted: boolean }>(`/api/threads/${threadId}/handoff`, {
      method: "POST",
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      body: JSON.stringify(body),
    }),

  retryTurn: (threadId: string, turnId: string) =>
    req<{ accepted: boolean }>(`/api/threads/${threadId}/retry`, {
      method: "POST",
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      body: JSON.stringify({ turnId }),
    }),

  /** Neon beside a Claude session, or the second agent of a pair away. */
  setNeon: (threadId: string, open: boolean) =>
    req<{ thread: ThreadRecord }>(`/api/threads/${threadId}/neon`, { method: "POST", body: JSON.stringify({ open }) }),

  abort: (threadId: string) =>
    req<{ stopped: boolean }>(`/api/threads/${threadId}/abort`, { method: "POST" }),

  askAside: (threadId: string, question: string, signal: AbortSignal) =>
    req<{ answer: string }>(`/api/threads/${threadId}/aside`, { method: "POST", body: JSON.stringify({ question }), timeoutMs: LONG_REQUEST_TIMEOUT_MS, signal }),
  getInterruption: (threadId: string) => req<{ interruption: Interruption | null }>(`/api/threads/${threadId}/resume`),
  resumeRun: (threadId: string) => req<{ ok: boolean }>(`/api/threads/${threadId}/resume`, { method: "POST" }),
  dropInterruption: (threadId: string) => req<{ ok: boolean }>(`/api/threads/${threadId}/resume`, { method: "DELETE" }),

  resolvePermission: (threadId: string, requestId: string, optionId: string | null) =>
    req<{ ok: boolean }>(`/api/threads/${threadId}/permissions/${requestId}`, {
      method: "POST",
      body: JSON.stringify({ optionId }),
    }),

  resetSession: (threadId: string, role: "primary" | "verifier" | "both") =>
    req<{ thread: ThreadRecord; clearTurn?: TurnRecord }>(`/api/threads/${threadId}/reset-session`, {
      method: "POST",
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      body: JSON.stringify({ role }),
    }),

  compactSession: (threadId: string, body?: { role?: "primary" | "verifier"; focus?: string }) =>
    req<{ ok: boolean; provider: Provider; message: string }>(`/api/threads/${threadId}/compact`, {
      method: "POST",
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      body: JSON.stringify(body ?? {}),
    }),

  getSettings: () => req<{ settings: AppSettings }>("/api/settings"),

  updateSettings: (patch: AppSettingsPatch) =>
    req<{ settings: AppSettings }>("/api/settings", { method: "PATCH", body: JSON.stringify(patch) }),

  getAgyCompact: () => req<{ settings: { threshold: string | null }; active: string | null }>("/api/settings/agy-compact"),

  setAgyCompact: (threshold: string | null) =>
    req<{ settings: { threshold: string | null } }>("/api/settings/agy-compact", {
      method: "PATCH",
      body: JSON.stringify({ threshold }),
    }),

  devices: () => req<DevicesReport>("/api/devices"),

  allowDevice: (id: string, code: string) =>
    req<{ ok: boolean }>(`/api/devices/requests/${id}/allow`, { method: "POST", body: JSON.stringify({ code }) }),

  refuseDevice: (id: string) => req<{ ok: boolean }>(`/api/devices/requests/${id}/refuse`, { method: "POST", body: "{}" }),

  removeDevice: (id: string) => req<{ ok: boolean }>(`/api/devices/${id}`, { method: "DELETE" }),

  pushStatus: () => req<PushStatus>("/api/push/status"),

  pushSubscribe: (subscription: unknown, label: string) =>
    req<{ ok: boolean; count: number }>("/api/push/subscribe", { method: "POST", body: JSON.stringify({ subscription, label }) }),

  pushUnsubscribe: (endpoint: string) =>
    req<{ ok: boolean; count: number }>("/api/push/unsubscribe", { method: "POST", body: JSON.stringify({ endpoint }) }),

  notifyTest: (threadId?: string) =>
    req<{ ok: boolean }>("/api/notify/test", { method: "POST", body: JSON.stringify({ threadId }) }),

  pushTest: () => req<{ ok: boolean; results: PushTestResults }>("/api/push/test", { method: "POST", body: "{}" }),

  getIdleCompactSettings: () => req<{ settings: IdleCompactSettings }>("/api/settings/idle-compact"),

  updateIdleCompactSettings: (patch: Partial<IdleCompactSettings>) =>
    req<{ settings: IdleCompactSettings }>("/api/settings/idle-compact", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  getBoard: () => req<{ items: BoardItem[]; schedules: ScheduleRecord[] }>("/api/board"),

  getReviewQueue: () => req<{ items: ReviewQueueItem[] }>("/api/review-queue"),

  getWorktreeMergePreview: (threadId: string) =>
    req<{ preview: WorktreeMergePreview }>(`/api/threads/${threadId}/worktree/merge-preview`, {
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
    }),

  mergeWorktree: (
    threadId: string,
    body: { mode?: "merge" | "squash"; cleanup?: boolean; commitMessage?: string }
  ) =>
    req<WorktreeMergeResult>(`/api/threads/${threadId}/worktree/merge`, {
      method: "POST",
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      body: JSON.stringify(body),
    }),

  getProjectFile: (projectId: string, filePath: string, threadId?: string) => {
    const params = new URLSearchParams({ path: filePath });
    if (threadId) params.set("threadId", threadId);
    return req<{
      path: string;
      absPath?: string;
      size?: number;
      kind?: "markdown" | "image" | "pdf" | "html" | "code" | "text" | "binary";
      truncated?: boolean;
      redacted?: boolean;
      content: string;
      rawUrl?: string;
    }>(`/api/projects/${projectId}/file?${params.toString()}`);
  },

  readLocalFile: (absPath: string) =>
    req<{
      path: string;
      absPath?: string;
      size?: number;
      kind?: "markdown" | "image" | "pdf" | "html" | "code" | "text" | "binary";
      truncated?: boolean;
      redacted?: boolean;
      content: string;
      rawUrl?: string;
    }>(`/api/files/read?path=${encodeURIComponent(absPath)}`),

  /** Where a file named in the conversation is, when it is not where its path says. */
  findFile: (threadId: string, filePath: string) =>
    req<FindResult>(`/api/threads/${threadId}/find-file?path=${encodeURIComponent(filePath)}`),

  revealFile: (absPath: string) =>
    req<{ ok: boolean }>("/api/files/reveal", {
      method: "POST",
      body: JSON.stringify({ path: absPath }),
    }),

  openFileDefault: (absPath: string) =>
    req<{ ok: boolean }>("/api/files/open", {
      method: "POST",
      body: JSON.stringify({ path: absPath }),
    }),

  openFileInEditor: (absPath: string) =>
    req<{ ok: boolean; editor?: string }>("/api/files/open-editor", {
      method: "POST",
      body: JSON.stringify({ path: absPath }),
    }),

  copyFileToClipboard: (absPath: string) =>
    req<{ ok: boolean }>("/api/files/copy-file", {
      method: "POST",
      body: JSON.stringify({ path: absPath }),
    }),

  createTerminal: (body: {
    cwd?: string;
    projectId?: string;
    threadId?: string;
    cols?: number;
    rows?: number;
    forceNew?: boolean;
    zlePaste?: string | null;
  }) =>
    req<{ session: { id: string; cwd: string; alive: boolean; createdAt: string; lastActiveAt: number } }>(
      "/api/terminals",
      { method: "POST", body: JSON.stringify(body) }
    ),

  sendTerminalInput: (id: string, data: string) =>
    req<{ ok: boolean }>(`/api/terminals/${id}/input`, {
      method: "POST",
      // Keys typed while the Mac is busy arrive late, in order, instead of never.
      waitIfRefused: true,
      body: JSON.stringify({ data }),
    }),

  resizeTerminal: (id: string, cols: number, rows: number) =>
    req<{ ok: boolean }>(`/api/terminals/${id}/resize`, {
      method: "POST",
      body: JSON.stringify({ cols, rows }),
    }),

  deleteTerminal: (id: string) => req<{ ok: boolean }>(`/api/terminals/${id}`, { method: "DELETE" }),

  getConnectors: () => req<{ connectors: ConnectorStatus[]; telegram: TelegramView[] }>("/api/connectors"),

  testSlack: () => req<{ ok: boolean; message: string }>("/api/connectors/slack/test", { method: "POST", timeoutMs: LONG_REQUEST_TIMEOUT_MS }),

  /** Connects the bot to a Telegram bot, or gives it a new token. Saved only when Telegram accepts it. */
  connectTelegram: (botId: string, token: string) =>
    req<{ ok: boolean }>(`/api/bots/${botId}/telegram`, { method: "PUT", body: JSON.stringify({ token }), timeoutMs: LONG_REQUEST_TIMEOUT_MS }),

  updateTelegram: (botId: string, body: { removeUser?: string; allowCompany?: boolean; claudePermMode?: ClaudePermMode }) =>
    req<{ ok: boolean }>(`/api/bots/${botId}/telegram`, { method: "PATCH", body: JSON.stringify(body) }),

  disconnectTelegram: (botId: string) => req<{ ok: boolean }>(`/api/bots/${botId}/telegram`, { method: "DELETE" }),

  testTelegram: (botId: string) => req<{ ok: boolean; message: string }>(`/api/bots/${botId}/telegram/test`, { method: "POST", timeoutMs: LONG_REQUEST_TIMEOUT_MS }),

  /** A one-time link that adds whoever opens it to the people of this bot. */
  createTelegramLink: (botId: string) => req<{ url: string; expiresAt: string }>(`/api/bots/${botId}/telegram/link`, { method: "POST", timeoutMs: LONG_REQUEST_TIMEOUT_MS }),

  getSlackManifest: () => req<Record<string, unknown>>("/api/connectors/slack/manifest"),

  /** The words said in a recording. The sound is not kept anywhere. */
  transcribe: (body: { threadId: string; mime: string; dataBase64: string; lang: string }, signal?: AbortSignal) =>
    req<{ text: string }>("/api/voice/transcribe", { method: "POST", body: JSON.stringify(body), timeoutMs: LONG_REQUEST_TIMEOUT_MS, signal }),

  listBots: () => req<{ bots: BotSummary[] }>("/api/bots"),

  getBot: (id: string) => req<BotDetail>(`/api/bots/${id}`),

  draftBot: (text: string, projectId: string) =>
    req<BotDraft>("/api/bots/draft", { method: "POST", body: JSON.stringify({ text, project_id: projectId }), timeoutMs: LONG_REQUEST_TIMEOUT_MS }),

  createBot: (
    body: Pick<BotRecord, "name" | "mark" | "project_id" | "provider" | "model" | "effort" | "claude_perm_mode"> & {
      role: string;
      values?: string;
      schedules?: Array<ScheduleTiming & { name: string; prompt: string }>;
    }
  ) => req<{ bot: BotRecord; thread: ThreadRecord; dropped: number }>("/api/bots", { method: "POST", body: JSON.stringify(body) }),

  updateBot: (id: string, body: Partial<Omit<BotRecord, "id" | "home_thread_id" | "created_at" | "updated_at">>) =>
    req<{ bot: BotRecord }>(`/api/bots/${id}`, { method: "PATCH", body: JSON.stringify(body) }),

  deleteBot: (id: string) => req<{ ok: boolean }>(`/api/bots/${id}`, { method: "DELETE", timeoutMs: LONG_REQUEST_TIMEOUT_MS }),

  /** The bot's current conversation; the server makes one if it is gone. */
  openBot: (id: string) => req<{ thread: ThreadRecord }>(`/api/bots/${id}/open`, { method: "POST" }),

  newBotConversation: (id: string) => req<{ thread: ThreadRecord }>(`/api/bots/${id}/conversations`, { method: "POST" }),

  /** `file`: "role", "memory", "user" or "skill:<name>". An empty skill is deleted. */
  readBotFile: (id: string, file: string) => req<{ content: string }>(`/api/bots/${id}/files/${encodeURIComponent(file)}`),

  writeBotFile: (id: string, file: string, content: string) =>
    req<{ content: string; dropped: number }>(`/api/bots/${id}/files/${encodeURIComponent(file)}`, { method: "PUT", body: JSON.stringify({ content }) }),

  getBotHistory: (id: string, group: BotFileGroup) => req<{ versions: BotFileVersion[] }>(`/api/bots/${id}/history?group=${group}`),

  listHermesProfiles: () => req<{ profiles: Array<{ name: string; folder: string }> }>("/api/bots/import/hermes"),

  previewHermes: (folder: string) => req<HermesPreview>("/api/bots/import/hermes/preview", { method: "POST", body: JSON.stringify({ folder }) }),

  importHermes: (
    body: Pick<BotRecord, "name" | "mark" | "project_id" | "provider" | "model" | "effort" | "claude_perm_mode"> & {
      folder: string;
      digest: string;
      skills: string[];
      user: boolean;
    }
  ) => req<{ bot: BotRecord; thread: ThreadRecord }>("/api/bots/import/hermes", { method: "POST", body: JSON.stringify(body) }),

  /** The bot as a file for someone else: no memory, no filled-in values. */
  exportBot: (id: string, skills: string[]) => req<Record<string, unknown>>(`/api/bots/${id}/export?skills=${encodeURIComponent(skills.join(","))}`),

  previewBotFile: (text: string) => req<BotFilePreview>("/api/bots/import/file/preview", { method: "POST", body: JSON.stringify({ text }) }),

  importBotFile: (
    body: Pick<BotRecord, "name" | "mark" | "project_id" | "provider" | "model" | "effort" | "claude_perm_mode"> & { text: string; skills: string[] }
  ) => req<{ bot: BotRecord; thread: ThreadRecord }>("/api/bots/import/file", { method: "POST", body: JSON.stringify(body) }),

  decideBotProposal: (id: string, proposalId: string, action: "save" | "discard") =>
    req<{ ok: true }>(`/api/bots/${id}/proposals/${proposalId}`, { method: "POST", body: JSON.stringify({ action }) }),
  revertBotFile: (id: string, versionId: string) =>
    req<{ ok: boolean }>(`/api/bots/${id}/history/${versionId}/revert`, { method: "POST" }),

  createSchedule: (body: ScheduleTiming & { name: string; project_id?: string; bot_id?: string; prompt: string }) =>
    req<{ schedule: ScheduleRecord }>("/api/schedules", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  updateSchedule: (
    id: string,
    body: Partial<ScheduleTiming & { name: string; prompt: string; enabled: boolean }>
  ) =>
    req<{ schedule: ScheduleRecord }>(`/api/schedules/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),

  deleteSchedule: (id: string) => req<{ ok: boolean }>(`/api/schedules/${id}`, { method: "DELETE" }),

  runScheduleNow: (id: string) =>
    req<{ ok?: boolean; skipped?: boolean; reason?: "already_running" | "nothing_new"; threadId?: string }>(`/api/schedules/${id}/run`, {
      method: "POST",
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
    }),

  forkClaude: (threadId: string, role: "primary" | "verifier", sourceSessionId: string) =>
    req<{ ok: boolean }>(`/api/threads/${threadId}/fork-claude`, {
      method: "POST",
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      body: JSON.stringify({ role, sourceSessionId }),
    }),
};
