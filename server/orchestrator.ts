import crypto from "node:crypto";
import path from "node:path";
import type { BridgeDB } from "./db.js";
import fs from "node:fs";
import { getGitSnapshot, restoreThreadWorktree } from "./git.js";
import { canSteerClaudeSession, disposeIdleClaudeWorkersForThread, runClaudeAdapter } from "./adapters/claude.js";
import { canSteerAgySession, isAgyInvalidArgumentError, runAgyAdapter } from "./adapters/agy.js";
import { runCodexAdapter } from "./adapters/codex.js";
import { emitLocalNotification, notify, sendPushNotification } from "./notify.js";
import { buildFallbackTitle, generateSmartSessionTitle } from "./title-gen.js";
import { ParentReportQueue, STATUS_LABEL, type ChildReportStatus } from "./parent-report.js";
import { formatDiagnosticsForVerify, runProjectDiagnostics, type DiagnosticsReport } from "./diagnostics.js";
import { evaluateTurnWatchdog, type WatchdogAlert } from "./watchdog.js";
import { isRetryableProviderFailure, pickFallbackTarget } from "./fallback.js";
import { getSettings } from "./settings.js";
import type { DecisionFlag } from "./decision-flags.js";
import type { UsageLimitsReport } from "./usage-limits.js";
import type {
  AdapterRunOptions,
  AdapterRunResult,
  AsyncTurnSink,
  CompactingInfo,
  PermissionRequestItem,
  Provider,
  RuntimeInitMeta,
  SessionLinkRecord,
  StreamEvent,
  SubagentSummary,
  SurfaceBlockRecord,
  ThreadRecord,
  ToolEventItem,
  TurnRecord,
} from "./types.js";

const SUBAGENT_TOOL_NAMES = new Set(["invoke_subagent", "Agent", "Task"]);

export function extractSubagentsFromTools(tools: ToolEventItem[], turnRunning: boolean): SubagentSummary[] {
  const out: SubagentSummary[] = [];
  for (const t of tools) {
    if (!SUBAGENT_TOOL_NAMES.has(t.name)) continue;
    let role = "";
    let prompt = "";
    if (t.detail) {
      try {
        const parsed = JSON.parse(t.detail) as Record<string, unknown>;
        if (typeof parsed.Role === "string" && parsed.Role.trim()) role = parsed.Role.trim();
        else if (typeof parsed.subagent_type === "string" && parsed.subagent_type.trim()) role = parsed.subagent_type.trim();
        else if (typeof parsed.TypeName === "string" && parsed.TypeName.trim()) role = parsed.TypeName.trim();
        if (typeof parsed.Prompt === "string") prompt = parsed.Prompt.trim();
        else if (typeof parsed.prompt === "string") prompt = parsed.prompt.trim();
        else if (typeof parsed.description === "string") prompt = parsed.description.trim();
      } catch {
        // ignore
      }
    }
    const m = t.summary.match(/^서브에이전트\(([^)]+)\):\s*(.*)$/);
    if (!role && m) role = m[1].trim();
    if (!role) {
      const m2 = t.summary.match(/^서브에이전트\(([^)]+)\)/);
      role = m2 ? m2[1].trim() : "하위 에이전트";
    }
    const task = (m?.[2] || prompt || t.summary)
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);
    // invoke_subagent returns right after launching background work; keep it shown as running until parent turn finishes
    const status: "running" | "done" | "error" =
      t.status === "error"
        ? "error"
        : t.status === "running" || (t.name === "invoke_subagent" && turnRunning)
          ? "running"
          : "done";
    out.push({
      id: t.id,
      role,
      task,
      prompt: prompt ? prompt.slice(0, 1200) : undefined,
      status,
      toolName: t.name,
    });
  }
  return out;
}

type Listener = (event: StreamEvent) => void;

/** What started a run. "child_report" runs (parent reading a child report) never report upward. */
export type RunOrigin = "user" | "child_report" | "background";

export function detectVerdict(text: string): "pass" | "revise" {
  // 전체 텍스트에서 명시적 VERDICT 줄을 모두 찾아 마지막 판정을 채택
  const explicit = [...text.matchAll(/\bVERDICT\s*:\s*(PASS|REVISE)\b/gi)];
  if (explicit.length > 0) {
    return explicit[explicit.length - 1][1].toUpperCase() === "PASS" ? "pass" : "revise";
  }
  const firstLines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 5)
    .join(" ");
  if (/\bREVISE\b|\bFAIL\b|수정\s*필요|문제\s*발견/.test(firstLines)) return "revise";
  if (/\bPASS\b/.test(firstLines)) return "pass";
  return "revise";
}

function runProvider(provider: Provider, opts: AdapterRunOptions): Promise<AdapterRunResult> {
  if (provider === "claude") return runClaudeAdapter(opts);
  if (provider === "codex") return runCodexAdapter(opts);
  return runAgyAdapter(opts);
}

/**
 * What to save as a turn's text. When the adapter's text is only part of what streamed to the screen (an adapter
 * that returns just the last block), keep the streamed text so nothing the user saw disappears on save.
 */
export function keepStreamedText(adapterText: string, liveText: string): string {
  const a = (adapterText || "").trim();
  const live = (liveText || "").trim();
  if (!a) return liveText;
  return live.length > a.length && live.includes(a) ? liveText : adapterText;
}

export interface GlobalEvent {
  type: string;
  threadId?: string;
  projectId?: string;
  /** For type "notify": what the browser may show as a desktop notification */
  notification?: { event: string; title: string; body: string; level?: string; at: number };
}

export class Orchestrator {
  private listeners = new Map<string, Set<Listener>>();
  private globalListeners = new Set<(event: GlobalEvent) => void>();
  private activeControllers = new Map<string, AbortController>();
  private activeRuns = new Map<string, Promise<void>>();
  private liveTurnStates = new Map<
    string,
    {
      threadId: string;
      startedAt: number;
      response: string;
      thinking_text: string;
      tool_events_json: string;
      subagents: SubagentSummary[];
      liveTool: { id: string; name: string; summary: string; startedAt: string } | null;
    }
  >();
  private pendingForks = new Map<string, { role: "primary" | "verifier"; sourceSid: string }>();
  private runtimeMetas = new Map<string, Partial<Record<Provider, RuntimeInitMeta>>>();
  private pendingPermissions = new Map<
    string,
    {
      request: PermissionRequestItem;
      resolve: (optionId: string | null) => void;
      timer: ReturnType<typeof setTimeout>;
      notifyTimer?: ReturnType<typeof setTimeout>;
    }
  >();

  private runLastTurn = new Map<AbortSignal, TurnRecord>();
  private runOrigins = new Map<AbortController, RunOrigin>();
  private inTurnCompacting = new Map<string, CompactingInfo>();
  private activeWatchdogAlerts = new Map<string, WatchdogAlert>();
  private dismissedWatchdogIds = new Set<string>();
  private extraBusyCheck: ((threadId: string) => boolean) | null = null;
  private usageLimitsProvider: (() => UsageLimitsReport | null) | null = null;
  readonly parentReports: ParentReportQueue;

  constructor(private db: BridgeDB) {
    this.parentReports = new ParentReportQueue({
      isBusy: (tid) => this.activeControllers.has(tid) || Boolean(this.extraBusyCheck?.(tid)),
      canReceive: (tid) => {
        const t = this.db.getThread(tid);
        return Boolean(t && !t.archived);
      },
      send: async (tid, prompt, batch) => {
        if (this.activeControllers.has(tid)) throw new Error("부모 세션이 실행 중입니다.");
        // sendUserMessage registers the run synchronously; do not await the whole run here.
        const run = this.sendUserMessage(tid, prompt, {
          target: "primary",
          autoVerify: false,
          origin: "child_report",
          sourceThreadId: batch?.[0]?.childThreadId ?? null,
        });
        const parent = this.db.getThread(tid);
        if (parent && batch && batch.length > 0) {
          notify({
            event: "childReport",
            threadId: tid,
            dedupeKey: `child-report:${tid}`,
            title: `Bridge 하위 세션 보고 (${parent.title})`,
            body: batch.map((b) => `${b.childTitle}: ${STATUS_LABEL[b.status]}`).join("\n").slice(0, 260),
            level: "ok",
          });
        }
        run.catch((err) => {
          console.warn(`[parent-report] parent run failed (${tid}): ${err instanceof Error ? err.message : String(err)}`);
        });
      },
      log: (msg) => console.warn(msg),
    });
  }

  private runFinishedListeners = new Set<(threadId: string, lastTurn: TurnRecord | null, aborted: boolean) => void>();

  /** Called once per finished run (after the thread is idle), with the run's last primary turn. */
  addRunFinishedListener(fn: (threadId: string, lastTurn: TurnRecord | null, aborted: boolean) => void): () => void {
    this.runFinishedListeners.add(fn);
    return () => {
      this.runFinishedListeners.delete(fn);
    };
  }

  /** Extra busy signal for threads doing work outside Orchestrator runs (e.g. manual compaction). */
  setExtraBusyCheck(fn: ((threadId: string) => boolean) | null) {
    this.extraBusyCheck = fn;
  }

  /** Supplies cached provider usage limits for quota-aware fallback routing. */
  setUsageLimitsProvider(fn: (() => UsageLimitsReport | null) | null) {
    this.usageLimitsProvider = fn;
  }

  flushParentReports(threadId: string) {
    void this.parentReports.flush(threadId);
  }

  private isReportOriginRun(threadId: string): boolean {
    const ctrl = this.activeControllers.get(threadId);
    return Boolean(ctrl && this.runOrigins.get(ctrl) === "child_report");
  }

  private reportToParent(threadId: string, status: ChildReportStatus, key: string, text: string) {
    const thread = this.db.getThread(threadId);
    const parentId = thread?.parent_thread_id;
    if (!thread || !parentId || parentId === thread.id) return;
    this.parentReports.enqueue({
      key,
      parentThreadId: parentId,
      childThreadId: thread.id,
      childTitle: thread.title,
      status,
      text,
      createdAt: new Date().toISOString(),
    });
  }

  /**
   * Called once when a run's controller is released. Delivers this thread's queued child reports (it may be a parent)
   * and reports this run's outcome upward. Runs started by a child report never report upward (loop guard).
   */
  private onRunFinished(threadId: string, ctrl: AbortController, lastTurn?: TurnRecord | null) {
    this.setInTurnCompacting(threadId, false);
    this.clearWatchdogAlert(threadId);
    const origin = this.runOrigins.get(ctrl) ?? "user";
    this.runOrigins.delete(ctrl);
    const turn = lastTurn ?? this.runLastTurn.get(ctrl.signal) ?? null;
    this.runLastTurn.delete(ctrl.signal);
    // Listeners first: a post-turn compaction marks the thread busy synchronously, so queued child reports wait for it.
    for (const fn of this.runFinishedListeners) {
      try {
        fn(threadId, turn, ctrl.signal.aborted);
      } catch (err) {
        console.warn(`[orchestrator] run-finished listener error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (ctrl.signal.aborted) {
      // Aborted runs are usually followed right away by an interrupting message, reset, or close: let that go first.
      // flush() re-checks busy/archived, so a report waits for that run's end instead of taking the slot.
      const timer = setTimeout(() => void this.parentReports.flush(threadId), 300);
      timer.unref?.();
    } else {
      void this.parentReports.flush(threadId);
    }
    if (origin === "child_report" || !turn) return;
    const status: ChildReportStatus | null =
      turn.status === "done" ? "done" : turn.status === "error" ? "failed" : null;
    if (!status) return;
    this.reportToParent(threadId, status, `${turn.id}:${status}`, turn.response || "");
  }

  cleanupThread(threadId: string): void {
    this.pendingForks.delete(`${threadId}:primary`);
    this.pendingForks.delete(`${threadId}:verifier`);
    this.listeners.delete(threadId);
    for (const [turnId, entry] of this.liveTurnStates.entries()) {
      if (entry.threadId === threadId) {
        this.liveTurnStates.delete(turnId);
      }
    }
  }

  cleanupProject(projectId: string): void {
    this.runtimeMetas.delete(projectId);
  }

  getRuntimeMetas(projectId: string): Partial<Record<Provider, RuntimeInitMeta>> | undefined {
    return this.runtimeMetas.get(projectId);
  }

  /** The primary turn currently streaming for a thread, if any. */
  getLiveTurnId(threadId: string): string | null {
    for (const [turnId, entry] of this.liveTurnStates.entries()) {
      if (entry.threadId === threadId) return turnId;
    }
    return null;
  }

  /**
   * Records a message the session pulled with bridge_check_inbox as a user turn, so the transcript keeps the outlined
   * bubble it would have had at the turn end. Display only: the model already got the text as the tool result.
   */
  recordInboxMessage(
    threadId: string,
    input: { prompt: string; sourceThreadId: string | null; sourceKind: "session" | "child_report" }
  ): TurnRecord {
    const turn = this.db.createTurn({
      thread_id: threadId,
      role: "user",
      provider: null,
      model: null,
      prompt: input.prompt,
      response: input.prompt,
      status: "done",
      round: 0,
      source_thread_id: input.sourceThreadId,
      source_kind: input.sourceKind,
      delivered_via: "inbox",
    });
    this.emit(threadId, { type: "turn_start", threadId, turn });
    this.emit(threadId, { type: "turn_done", threadId, turn });
    return turn;
  }

  /**
   * The folder a run starts in. When the thread's worktree folder is gone, rebuild it from the thread's branch;
   * when the branch is gone too, run in the project folder. Either way a line in the transcript says so, so the
   * session never silently works somewhere else.
   */
  async prepareRunCwd(threadId: string): Promise<string> {
    const thread = this.db.getThread(threadId);
    if (!thread) throw new Error("스레드를 찾을 수 없습니다.");
    const project = this.db.getProject(thread.project_id);
    if (!project) throw new Error("프로젝트를 찾을 수 없습니다.");
    const wt = thread.worktree_path;
    if (!wt || fs.existsSync(wt)) return wt || project.cwd;

    const restored = await restoreThreadWorktree(project.cwd, wt, thread.worktree_branch);
    // A warm Claude worker still sits in the deleted folder; the next run must start a fresh one.
    disposeIdleClaudeWorkersForThread(threadId);
    let cwd: string;
    let note: string;
    if (restored.status === "exists" || restored.status === "recreated") {
      cwd = wt;
      note = `작업 폴더(워크트리)가 지워져 있어 브랜치 ${thread.worktree_branch}에서 다시 만들었습니다: ${wt}`;
    } else {
      cwd = project.cwd;
      note = `작업 폴더(워크트리) ${wt}가 없고 다시 만들 수 없어(${restored.reason}) 프로젝트 폴더 ${project.cwd}에서 이어서 실행합니다.`;
      const updated = this.db.clearThreadWorktree(threadId);
      if (updated) {
        this.emitThreadUpdated(updated);
        this.emitGlobal({ type: "threads_changed", threadId });
      }
    }
    const noteTurn = this.db.createTurn({
      thread_id: threadId,
      role: "system",
      provider: null,
      model: null,
      prompt: "/cwd",
      response: note,
      status: "done",
      round: 0,
    });
    this.emitTurnCreated(threadId, noteTurn);
    return cwd;
  }

  emitSessionLink(link: SessionLinkRecord) {
    this.emit(link.thread_id, { type: "session_link", threadId: link.thread_id, link });
  }

  getActiveThreadIds(): string[] {
    return Array.from(this.activeControllers.keys());
  }

  getLiveTurnOverlay(turnId: string): { response: string; thinking_text: string; tool_events_json: string } | undefined {
    const entry = this.liveTurnStates.get(turnId);
    if (!entry) return undefined;
    return {
      response: entry.response,
      thinking_text: entry.thinking_text,
      tool_events_json: entry.tool_events_json,
    };
  }

  getLiveSubagents(threadId: string): SubagentSummary[] {
    for (const entry of this.liveTurnStates.values()) {
      if (entry.threadId === threadId && entry.subagents.length > 0) {
        return entry.subagents;
      }
    }
    return [];
  }

  getLiveRunMeta(threadId: string): {
    runStartedAt: string | null;
    liveTool: { name: string; summary: string; startedAt: string } | null;
  } {
    let earliest: number | null = null;
    let liveTool: { name: string; summary: string; startedAt: string } | null = null;
    for (const entry of this.liveTurnStates.values()) {
      if (entry.threadId !== threadId) continue;
      if (earliest === null || entry.startedAt < earliest) earliest = entry.startedAt;
      if (entry.liveTool) {
        liveTool = {
          name: entry.liveTool.name,
          summary: entry.liveTool.summary,
          startedAt: entry.liveTool.startedAt,
        };
      }
    }
    return {
      runStartedAt: earliest !== null ? new Date(earliest).toISOString() : null,
      liveTool,
    };
  }

  getPendingPermissions(threadId: string): PermissionRequestItem[] {
    const out: PermissionRequestItem[] = [];
    for (const p of this.pendingPermissions.values()) {
      if (p.request.threadId === threadId) out.push(p.request);
    }
    return out;
  }

  hasPendingPermission(threadId: string): boolean {
    for (const p of this.pendingPermissions.values()) {
      if (p.request.threadId === threadId) return true;
    }
    return false;
  }

  getWaitingApprovalThreadIds(): string[] {
    const ids = new Set<string>();
    for (const p of this.pendingPermissions.values()) {
      ids.add(p.request.threadId);
    }
    return Array.from(ids);
  }

  resolvePermission(threadId: string, requestId: string, optionId: string | null): boolean {
    const entry = this.pendingPermissions.get(requestId);
    if (!entry || entry.request.threadId !== threadId) return false;
    this.pendingPermissions.delete(requestId);
    clearTimeout(entry.timer);
    if (entry.notifyTimer) clearTimeout(entry.notifyTimer);
    entry.resolve(optionId);
    this.emit(threadId, { type: "permission_resolved", threadId, requestId, optionId });
    return true;
  }

  private clearThreadPermissions(threadId: string, turnId?: string) {
    for (const [reqId, entry] of this.pendingPermissions.entries()) {
      if (entry.request.threadId === threadId && (!turnId || entry.request.turnId === turnId)) {
        this.pendingPermissions.delete(reqId);
        clearTimeout(entry.timer);
        if (entry.notifyTimer) clearTimeout(entry.notifyTimer);
        entry.resolve(null);
        this.emit(threadId, { type: "permission_resolved", threadId, requestId: reqId, optionId: null });
      }
    }
  }

  private trackRun(threadId: string, promise: Promise<void>): Promise<void> {
    this.activeRuns.set(threadId, promise);
    void promise.finally(() => {
      if (this.activeRuns.get(threadId) === promise) {
        this.activeRuns.delete(threadId);
      }
    });
    return promise;
  }

  async abortAndWait(threadId: string, timeoutMs = 5000): Promise<void> {
    this.abort(threadId);
    const run = this.activeRuns.get(threadId);
    if (!run) return;
    await Promise.race([
      run.catch(() => {}),
      new Promise<void>((r) => setTimeout(r, timeoutMs)),
    ]);
  }

  abortAll() {
    for (const ctrl of this.activeControllers.values()) {
      ctrl.abort();
    }
  }

  subscribe(threadId: string, listener: Listener): () => void {
    let set = this.listeners.get(threadId);
    if (!set) {
      set = new Set();
      this.listeners.set(threadId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.listeners.delete(threadId);
    };
  }

  subscribeGlobal(listener: (event: GlobalEvent) => void): () => void {
    this.globalListeners.add(listener);
    return () => {
      this.globalListeners.delete(listener);
    };
  }

  emitGlobal(event: GlobalEvent) {
    for (const fn of this.globalListeners) {
      try {
        fn(event);
      } catch {
        // ignore closed listener
      }
    }
  }

  emitThreadUpdated(thread: ThreadRecord) {
    this.emit(thread.id, { type: "thread_updated", thread });
  }

  emitTurnCreated(threadId: string, turn: TurnRecord) {
    this.emit(threadId, { type: "turn_start", threadId, turn });
    this.emit(threadId, { type: "turn_done", threadId, turn });
  }

  getCompactingInfo(threadId: string): CompactingInfo | null {
    return this.inTurnCompacting.get(threadId) ?? null;
  }

  getCompactingThreadIds(): string[] {
    return Array.from(this.inTurnCompacting.keys());
  }

  emitCompactState(threadId: string, compacting: CompactingInfo | null) {
    this.emit(threadId, { type: "compact_state", threadId, compacting });
  }

  emitDecisionFlags(threadId: string, flags: DecisionFlag[]) {
    this.emit(threadId, { type: "decision_flags", threadId, flags });
  }

  emitSurfaceUpsert(threadId: string, surface: SurfaceBlockRecord) {
    this.emit(threadId, { type: "surface_upsert", threadId, surface });
  }

  emitSurfaceRemoved(threadId: string, surfaceId: string) {
    this.emit(threadId, { type: "surface_removed", threadId, surfaceId });
  }

  emitDiagnostics(threadId: string, report: DiagnosticsReport | null) {
    this.emit(threadId, { type: "diagnostics", threadId, report });
  }

  getWatchdogAlert(threadId: string): WatchdogAlert | null {
    return this.activeWatchdogAlerts.get(threadId) ?? null;
  }

  dismissWatchdogAlert(threadId: string) {
    const cur = this.activeWatchdogAlerts.get(threadId);
    if (cur) {
      this.dismissedWatchdogIds.add(cur.id);
      if (this.dismissedWatchdogIds.size > 300) {
        const oldest = this.dismissedWatchdogIds.values().next().value;
        if (oldest !== undefined) this.dismissedWatchdogIds.delete(oldest);
      }
      this.activeWatchdogAlerts.delete(threadId);
      this.emit(threadId, { type: "watchdog_alert", threadId, alert: null });
    }
  }

  clearWatchdogAlert(threadId: string) {
    if (this.activeWatchdogAlerts.delete(threadId)) {
      this.emit(threadId, { type: "watchdog_alert", threadId, alert: null });
    }
  }

  private checkWatchdog(threadId: string, turnId: string, tools: ToolEventItem[]) {
    const alert = evaluateTurnWatchdog({ threadId, turnId, tools });
    if (!alert) return;
    if (this.dismissedWatchdogIds.has(alert.id)) return;
    const prev = this.activeWatchdogAlerts.get(threadId);
    if (prev && prev.id === alert.id && prev.toolCount === alert.toolCount) return;
    this.activeWatchdogAlerts.set(threadId, alert);
    this.emit(threadId, { type: "watchdog_alert", threadId, alert });
  }

  private setInTurnCompacting(threadId: string, compacting: boolean, meta?: { trigger?: string; preTokens?: number }) {
    if (compacting) {
      const existing = this.inTurnCompacting.get(threadId);
      const next: CompactingInfo = {
        reason: meta?.trigger === "manual" ? "manual" : "auto_cli",
        startedAt: existing?.startedAt ?? new Date().toISOString(),
        contextTokens: meta?.preTokens ?? existing?.contextTokens,
      };
      this.inTurnCompacting.set(threadId, next);
      this.emitCompactState(threadId, next);
    } else if (this.inTurnCompacting.delete(threadId)) {
      this.emitCompactState(threadId, null);
    }
  }

  private emit(threadId: string, event: StreamEvent) {
    if (
      event.type === "run_state" ||
      event.type === "compact_state" ||
      event.type === "thread_updated" ||
      event.type === "permission_request" ||
      event.type === "permission_resolved"
    ) {
      this.emitGlobal({ type: event.type, threadId });
    }
    const set = this.listeners.get(threadId);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(event);
      } catch {
        // ignore closed subscriber
      }
    }
  }

  isRunning(threadId: string): boolean {
    return this.activeControllers.has(threadId);
  }

  canSteer(threadId: string, target: "primary" | "verifier" = "primary"): boolean {
    if (target !== "primary" || !this.activeControllers.has(threadId)) return false;
    const thread = this.db.getThread(threadId);
    if (!thread) return false;
    if (thread.primary_provider === "agy") {
      return canSteerAgySession(thread.primary_sid);
    }
    if (thread.primary_provider === "claude") {
      return canSteerClaudeSession(threadId, thread.primary_sid);
    }
    return false;
  }

  abort(threadId: string): boolean {
    this.clearThreadPermissions(threadId);
    const ctrl = this.activeControllers.get(threadId);
    if (!ctrl) return false;
    ctrl.abort();
    return true;
  }

  queueFork(threadId: string, role: "primary" | "verifier", sourceSid: string) {
    // 원본 세션 ID를 DB에 미리 쓰지 않고 pendingForks에만 보관(첫 포크 실패 시 원본 세션 변조 방지)
    this.pendingForks.set(`${threadId}:${role}`, { role, sourceSid: sourceSid.trim() });
  }

  private createPermissionHandler(
    thread: ThreadRecord,
    turnId: string,
    turnAllowedScopes: Set<string>
  ): NonNullable<AdapterRunOptions["onPermissionRequest"]> {
    const ALLOW_TURN_PREFIX = "__bridge_allow_turn__:";
    const permissionScopeKey = (title: string, toolName: string): string => {
      const m = title.match(/^([a-z0-9_-]+)\//i);
      return (m ? m[1] : toolName || "tool").toLowerCase();
    };

    return (req) => {
      const isQuestion = req.kind === "question";
      const scope = permissionScopeKey(req.title, req.toolName);
      const allowOpt = isQuestion
        ? undefined
        : req.options.find((o) => o.kind === "allow_once") ??
          req.options.find((o) => o.kind.includes("allow"));

      if (!isQuestion && turnAllowedScopes.has(scope) && allowOpt) {
        return Promise.resolve(allowOpt.optionId);
      }

      const enhancedOptions =
        !isQuestion && allowOpt
          ? [
              {
                optionId: `${ALLOW_TURN_PREFIX}${allowOpt.optionId}`,
                label: `이 턴 ${scope} 모두 허용`,
                kind: "allow_turn",
              },
              ...req.options.map((o) =>
                o.optionId === allowOpt.optionId
                  ? { ...o, label: "이번만 허용", kind: "allow_once_secondary" }
                  : o
              ),
            ]
          : req.options;

      return new Promise<string | null>((resolve) => {
        const id = crypto.randomUUID();
        const item: PermissionRequestItem = {
          id,
          threadId: thread.id,
          turnId,
          provider: req.provider,
          kind: req.kind ?? "permission",
          toolName: req.toolName,
          title: req.title,
          detail: req.detail,
          options: enhancedOptions,
          questions: req.questions,
          createdAt: new Date().toISOString(),
        };
        const finish = (selected: string | null) => {
          if (!isQuestion && selected && selected.startsWith(ALLOW_TURN_PREFIX)) {
            turnAllowedScopes.add(scope);
            resolve(selected.slice(ALLOW_TURN_PREFIX.length));
          } else {
            resolve(selected);
          }
        };
        const timer = setTimeout(() => {
          if (this.pendingPermissions.has(id)) {
            const entry = this.pendingPermissions.get(id);
            this.pendingPermissions.delete(id);
            if (entry?.notifyTimer) clearTimeout(entry.notifyTimer);
            finish(null);
            this.emit(thread.id, {
              type: "permission_resolved",
              threadId: thread.id,
              requestId: id,
              optionId: null,
            });
          }
        }, 5 * 60_000);
        timer.unref?.();
        const permNotice = {
          event: isQuestion ? ("question" as const) : ("permission" as const),
          dedupeKey: `perm:${thread.id}`,
          title: isQuestion ? `Bridge 선택 필요 (${thread.title})` : `Bridge 승인 필요 (${thread.title})`,
          body: `${thread.title}: ${item.title}`,
          level: "warn" as const,
          threadId: thread.id,
        };
        emitLocalNotification(permNotice);
        const notifyTimer = setTimeout(() => {
          if (!this.pendingPermissions.has(id)) return;
          if (!this.isReportOriginRun(thread.id)) {
            this.reportToParent(
              thread.id,
              "waiting",
              `${turnId}:waiting`,
              [item.title, item.detail].filter(Boolean).join("\n")
            );
          }
          sendPushNotification(permNotice);
        }, 12_000);
        notifyTimer.unref?.();
        this.pendingPermissions.set(id, { request: item, resolve: finish, timer, notifyTimer });
        this.emit(thread.id, { type: "permission_request", threadId: thread.id, request: item });
      });
    };
  }

  private createBackgroundWakeupHandler(threadId: string): NonNullable<AdapterRunOptions["onBackgroundWakeup"]> {
    return (info): AsyncTurnSink | null => {
      const thread = this.db.getThread(threadId);
      if (!thread || thread.archived || thread.primary_provider !== "claude") return null;
      if (info.sessionId && thread.primary_sid && thread.primary_sid !== info.sessionId) return null;
      if (this.activeControllers.has(threadId)) return null;

      const controller = new AbortController();
      this.activeControllers.set(threadId, controller);
      this.runOrigins.set(controller, "background");

      let resolveRun!: () => void;
      const runPromise = new Promise<void>((r) => {
        resolveRun = r;
      });
      this.trackRun(threadId, runPromise);

      const promptLabel = info.summary
        ? `[백그라운드 완료] ${info.summary}`
        : "[백그라운드 작업 완료]";

      const turn = this.db.createTurn({
        thread_id: thread.id,
        role: "primary",
        provider: "claude",
        model: thread.primary_model,
        prompt: promptLabel,
        status: "running",
        round: 1,
      });

      this.emit(thread.id, {
        type: "run_state",
        threadId: thread.id,
        running: true,
        round: 1,
        stage: "백그라운드 완료 응답 중...",
      });
      this.emit(thread.id, { type: "turn_start", threadId: thread.id, turn });

      const liveTools: ToolEventItem[] = [];
      let liveText = "";
      let liveThinking = "";
      const liveEntry = {
        threadId: thread.id,
        startedAt: Date.now(),
        response: "",
        thinking_text: "",
        tool_events_json: "[]",
        subagents: [] as SubagentSummary[],
        liveTool: null as { id: string; name: string; summary: string; startedAt: string } | null,
      };
      this.liveTurnStates.set(turn.id, liveEntry);
      const syncLiveTools = () => {
        liveEntry.tool_events_json = JSON.stringify(liveTools);
        liveEntry.subagents = extractSubagentsFromTools(liveTools, true);
        const lastRunning = [...liveTools].reverse().find((t) => t.status === "running");
        if (lastRunning) {
          const prevSame = liveEntry.liveTool?.id === lastRunning.id;
          liveEntry.liveTool = {
            id: lastRunning.id,
            name: lastRunning.name,
            summary: lastRunning.summary,
            startedAt: prevSame ? liveEntry.liveTool!.startedAt : new Date().toISOString(),
          };
        } else {
          liveEntry.liveTool = null;
        }
      };

      const turnAllowedScopes = new Set<string>();
      const onPermissionRequest = this.createPermissionHandler(thread, turn.id, turnAllowedScopes);

      return {
        signal: controller.signal,
        onInit: (sid, meta) => {
          if (meta) {
            const cur = this.runtimeMetas.get(thread.project_id) ?? {};
            cur.claude = meta;
            this.runtimeMetas.set(thread.project_id, cur);
          }
          if (sid && sid !== thread.primary_sid) {
            const updated = this.db.updateThread(thread.id, { primary_sid: sid });
            if (updated) {
              this.emit(thread.id, { type: "thread_updated", thread: updated });
            }
          }
          this.emit(thread.id, { type: "init", threadId: thread.id, turnId: turn.id, sessionId: sid, provider: "claude" });
        },
        onDelta: (delta) => {
          liveText += delta;
          liveEntry.response = liveText;
          this.emit(thread.id, { type: "delta", threadId: thread.id, turnId: turn.id, text: delta });
        },
        onThinking: (delta) => {
          liveThinking += delta;
          liveEntry.thinking_text = liveThinking;
          this.emit(thread.id, { type: "thinking_delta", threadId: thread.id, turnId: turn.id, text: delta });
        },
        onTool: (tool) => {
          const compactTool: ToolEventItem = SUBAGENT_TOOL_NAMES.has(tool.name)
            ? tool
            : { id: tool.id, name: tool.name, summary: tool.summary, status: tool.status };
          const idx = liveTools.findIndex((t) => t.id === compactTool.id);
          if (idx >= 0) liveTools[idx] = compactTool;
          else liveTools.push(compactTool);
          syncLiveTools();
          this.emit(thread.id, { type: "tool", threadId: thread.id, turnId: turn.id, tool: compactTool });
          if (SUBAGENT_TOOL_NAMES.has(compactTool.name)) {
            this.emitGlobal({ type: "threads_changed", threadId: thread.id });
          }
        },
        onCompactState: (compacting, meta) => {
          this.setInTurnCompacting(thread.id, compacting, meta);
        },
        onPermissionRequest,
        onComplete: (result) => {
          let finishedTurn: TurnRecord | null = null;
          try {
            this.setInTurnCompacting(thread.id, false);
            this.clearThreadPermissions(thread.id);
            this.liveTurnStates.delete(turn.id);
            if (this.activeControllers.get(thread.id) === controller) {
              this.activeControllers.delete(thread.id);
            }
            const finalStatus = result.aborted ? "aborted" : result.isError ? "error" : "done";
            const rawTools = result.toolEvents.length ? result.toolEvents : liveTools;
            const persistedTools = rawTools.map((t) =>
              SUBAGENT_TOOL_NAMES.has(t.name)
                ? t
                : { id: t.id, name: t.name, summary: t.summary, status: t.status }
            );
            const finalTurn =
              this.db.updateTurn(turn.id, {
                response: keepStreamedText(result.response, liveText),
                thinking_text: result.thinkingText || liveThinking,
                tool_events_json: JSON.stringify(persistedTools),
                usage_json: JSON.stringify(result.usage),
                status: finalStatus,
              }) ?? turn;
            finishedTurn = finalTurn;

            this.emit(thread.id, { type: "turn_done", threadId: thread.id, turn: finalTurn });
            this.emit(thread.id, { type: "run_state", threadId: thread.id, running: false });
            this.emitGlobal({ type: "threads_changed", threadId: thread.id });

            if (finalStatus === "error") {
              notify({
                event: "error",
                threadId: thread.id,
                dedupeKey: `bg-done:${thread.id}`,
                title: `Bridge 백그라운드 오류 (${thread.title})`,
                body: `${thread.title}: ${(result.errorMessage || "백그라운드 후속 처리 중 오류가 발생했습니다.").slice(0, 140)}`,
                level: "fail",
              });
            } else if (finalStatus === "done") {
              const preview = (result.response || liveText || info.summary || "백그라운드 작업이 완료되었습니다.")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 140);
              notify({
                event: "done",
                threadId: thread.id,
                elapsedMs: Date.now() - Date.parse(turn.created_at),
                dedupeKey: `bg-done:${thread.id}`,
                title: `Bridge 백그라운드 완료 (${thread.title})`,
                body: `${thread.title}: ${preview}`,
                level: "ok",
              });
            }
          } finally {
            this.clearThreadPermissions(thread.id);
            this.liveTurnStates.delete(turn.id);
            if (this.activeControllers.get(thread.id) === controller) {
              this.activeControllers.delete(thread.id);
            }
            if (this.runOrigins.has(controller)) {
              this.onRunFinished(thread.id, controller, finishedTurn);
            }
            resolveRun();
          }
        },
      };
    };
  }

  private buildCarryoverPrompt(
    threadId: string,
    prompt: string,
    extraDirs: string[],
    projectInstructions: string,
    excludeTurnId?: string
  ): string {
    const allTurns = this.db.listTurns(threadId);
    let clearIdx = -1;
    for (let i = allTurns.length - 1; i >= 0; i--) {
      if (allTurns[i].role === "system" && allTurns[i].prompt === "/clear") {
        clearIdx = i;
        break;
      }
    }
    const afterClear = clearIdx >= 0 ? allTurns.slice(clearIdx + 1) : allTurns;
    const priorTurns = afterClear.filter(
      (t) =>
        t.id !== excludeTurnId &&
        t.status === "done" &&
        (t.role === "user" || t.role === "primary") &&
        !(t.role === "primary" && isAgyInvalidArgumentError(t.response))
    );
    // Drop the just-created current user turn at the tail if it matches this prompt
    const historyTurns =
      priorTurns.length > 0 &&
      priorTurns[priorTurns.length - 1].role === "user" &&
      priorTurns[priorTurns.length - 1].prompt.trim() === prompt.trim()
        ? priorTurns.slice(0, -1)
        : priorTurns;

    let effectivePrompt = prompt;
    if (historyTurns.length > 0) {
      const recent = historyTurns.slice(-14);
      const lines: string[] = [];
      let budget = 14_000;
      for (const t of recent) {
        const speaker = t.role === "user" ? "사용자" : `어시스턴트(${t.provider ?? "agent"})`;
        const body = (t.role === "user" ? t.prompt : t.response).trim();
        if (!body) continue;
        const clipped = body.length > 1800 ? `${body.slice(0, 1800)}...(생략)` : body;
        const entry = `[${speaker}]\n${clipped}`;
        if (budget - entry.length < 0 && lines.length > 0) break;
        lines.push(entry);
        budget -= entry.length;
      }
      if (lines.length > 0) {
        effectivePrompt = [
          "[이전 세션 대화 기록: Bridge로 동기화된 최근 대화입니다. 이 맥락을 이어서 답해 주세요.]",
          lines.join("\n\n"),
          "[현재 사용자 요청]",
          prompt,
        ].join("\n\n");
      }
    }

    if (extraDirs.length > 0 || projectInstructions) {
      const ctxParts: string[] = [];
      if (extraDirs.length > 0) {
        ctxParts.push(`추가 연결 폴더:\n${extraDirs.map((d) => `- ${d}`).join("\n")}`);
      }
      if (projectInstructions) {
        ctxParts.push(`프로젝트 지침:\n${projectInstructions}`);
      }
      return `[프로젝트 환경]\n${ctxParts.join("\n\n")}\n\n${effectivePrompt}`;
    }
    return effectivePrompt;
  }

  private async executeAgentTurn(params: {
    thread: ThreadRecord;
    cwd: string;
    role: "primary" | "verifier";
    prompt: string;
    images?: string[];
    round: number;
    steer?: boolean;
    signal: AbortSignal;
  }): Promise<{ turn: TurnRecord; result: AdapterRunResult; thread: ThreadRecord }> {
    const { role, cwd, prompt, images, round, steer, signal } = params;
    let thread = this.db.getThread(params.thread.id) ?? params.thread;
    const provider = role === "primary" ? thread.primary_provider : thread.verifier_provider;
    const model = role === "primary" ? thread.primary_model : thread.verifier_model;
    const effort = role === "primary" ? thread.primary_effort : thread.verifier_effort;
    const existingSid = role === "primary" ? thread.primary_sid : thread.verifier_sid;

    const forkKey = `${thread.id}:${role}`;
    const pendingFork = this.pendingForks.get(forkKey);
    const useFork = Boolean(pendingFork && provider === "claude");
    const sessionIdToUse = useFork ? pendingFork!.sourceSid : existingSid;

    const project = this.db.getProject(thread.project_id);
    let extraDirs: string[] = [];
    try {
      const parsedDirs = JSON.parse(project?.extra_dirs_json || "[]");
      if (Array.isArray(parsedDirs)) {
        extraDirs = parsedDirs.filter((d): d is string => typeof d === "string" && d.trim().length > 0);
      }
    } catch {
      extraDirs = [];
    }
    const projectInstructions = (project?.instructions || "").trim();

    // If this thread already has imported/prior turns in Bridge DB but no live provider session yet,
    // carry recent conversation context into the first prompt so continuation feels seamless.
    // Never carry turns from before an explicit /clear boundary.
    let finalPrompt = prompt;
    if (role === "primary" && !sessionIdToUse) {
      finalPrompt = this.buildCarryoverPrompt(
        thread.id,
        prompt,
        provider === "claude" ? [] : extraDirs,
        provider === "claude" ? "" : projectInstructions
      );
    } else if (provider !== "claude" && !sessionIdToUse && (extraDirs.length > 0 || projectInstructions)) {
      const ctxParts: string[] = [];
      if (extraDirs.length > 0) {
        ctxParts.push(`추가 연결 폴더:\n${extraDirs.map((d) => `- ${d}`).join("\n")}`);
      }
      if (projectInstructions) {
        ctxParts.push(`프로젝트 지침:\n${projectInstructions}`);
      }
      finalPrompt = `[프로젝트 환경]\n${ctxParts.join("\n\n")}\n\n${prompt}`;
    }

    const turn = this.db.createTurn({
      thread_id: thread.id,
      role,
      provider,
      model,
      prompt,
      status: "running",
      round,
    });
    this.emit(thread.id, { type: "turn_start", threadId: thread.id, turn });

    const liveTools: ToolEventItem[] = [];
    let liveText = "";
    let liveThinking = "";
    const liveEntry = {
      threadId: thread.id,
      startedAt: Date.now(),
      response: "",
      thinking_text: "",
      tool_events_json: "[]",
      subagents: [] as SubagentSummary[],
      liveTool: null as { id: string; name: string; summary: string; startedAt: string } | null,
    };
    this.liveTurnStates.set(turn.id, liveEntry);
    const syncLiveTools = () => {
      liveEntry.tool_events_json = JSON.stringify(liveTools);
      liveEntry.subagents = extractSubagentsFromTools(liveTools, true);
      const lastRunning = [...liveTools].reverse().find((t) => t.status === "running");
      if (lastRunning) {
        const prevSame = liveEntry.liveTool?.id === lastRunning.id;
        liveEntry.liveTool = {
          id: lastRunning.id,
          name: lastRunning.name,
          summary: lastRunning.summary,
          startedAt: prevSame ? liveEntry.liveTool!.startedAt : new Date().toISOString(),
        };
      } else {
        liveEntry.liveTool = null;
      }
    };

    const turnAllowedScopes = new Set<string>();
    const onPermissionRequest = this.createPermissionHandler(thread, turn.id, turnAllowedScopes);

    const makeAdapterCallbacks = (targetProvider: Provider = provider, persistSessionId = true) => ({
      onInit: (sid: string, meta?: RuntimeInitMeta) => {
        // 포크 성공으로 새 세션 ID를 발급받은 시점에만 pendingFork 해제
        if (persistSessionId && useFork && sid && sid !== pendingFork!.sourceSid) {
          this.pendingForks.delete(forkKey);
        }
        if (meta) {
          const cur = this.runtimeMetas.get(thread.project_id) ?? {};
          cur[targetProvider] = meta;
          this.runtimeMetas.set(thread.project_id, cur);
        }
        if (persistSessionId && (!useFork || (sid && sid !== pendingFork!.sourceSid))) {
          const patch = role === "primary" ? { primary_sid: sid } : { verifier_sid: sid };
          const updated = this.db.updateThread(thread.id, patch);
          if (updated) {
            thread = updated;
            this.emit(thread.id, { type: "thread_updated", thread: updated });
          }
        }
        this.emit(thread.id, { type: "init", threadId: thread.id, turnId: turn.id, sessionId: sid, provider: targetProvider });
      },
      onDelta: (delta: string) => {
        liveText += delta;
        liveEntry.response = liveText;
        this.emit(thread.id, { type: "delta", threadId: thread.id, turnId: turn.id, text: delta });
      },
      onThinking: (delta: string) => {
        liveThinking += delta;
        liveEntry.thinking_text = liveThinking;
        this.emit(thread.id, { type: "thinking_delta", threadId: thread.id, turnId: turn.id, text: delta });
      },
      onTool: (tool: ToolEventItem) => {
        const compactTool: ToolEventItem = SUBAGENT_TOOL_NAMES.has(tool.name)
          ? tool
          : { id: tool.id, name: tool.name, summary: tool.summary, status: tool.status };
        const idx = liveTools.findIndex((t) => t.id === compactTool.id);
        if (idx >= 0) liveTools[idx] = compactTool;
        else liveTools.push(compactTool);
        syncLiveTools();
        this.emit(thread.id, { type: "tool", threadId: thread.id, turnId: turn.id, tool: compactTool });
        this.checkWatchdog(thread.id, turn.id, liveTools);
        if (SUBAGENT_TOOL_NAMES.has(compactTool.name)) {
          this.emitGlobal({ type: "threads_changed", threadId: thread.id });
        }
      },
      onCompactState: (compacting: boolean, meta?: { trigger?: string; preTokens?: number }) => {
        this.setInTurnCompacting(thread.id, compacting, meta);
      },
      onPermissionRequest,
      onBackgroundWakeup:
        role === "primary" && provider === "claude"
          ? this.createBackgroundWakeupHandler(thread.id)
          : undefined,
    });

    let result = await runProvider(provider, {
      threadId: thread.id,
      cwd,
      prompt: finalPrompt,
      model,
      effort,
      images,
      role,
      sessionId: sessionIdToUse,
      forkSession: useFork,
      allowTests: Boolean(thread.allow_tests),
      readOnly: role === "verifier",
      steer: Boolean(steer),
      claudePermMode: thread.claude_perm_mode,
      extraDirs,
      projectInstructions: projectInstructions || undefined,
      signal,
      ...makeAdapterCallbacks(),
    });

    // If an existing AGY session trajectory is corrupted and keeps returning HTTP 400 INVALID_ARGUMENT,
    // automatically roll over to a fresh AGY session carrying recent conversation context (once per turn).
    if (
      provider === "agy" &&
      !signal.aborted &&
      !result.aborted &&
      Boolean(sessionIdToUse) &&
      isAgyInvalidArgumentError(result.errorMessage || result.response || liveText)
    ) {
      const notice = "\n\n[세션 문맥 오류(400)를 감지해 새 Neon 세션으로 대화 맥락을 이어받아 자동 재시도합니다.]\n\n";
      liveText += notice;
      liveEntry.response = liveText;
      this.emit(thread.id, { type: "delta", threadId: thread.id, turnId: turn.id, text: notice });

      const recoveryPrompt = this.buildCarryoverPrompt(
        thread.id,
        prompt,
        extraDirs,
        projectInstructions,
        turn.id
      );
      const retryResult = await runProvider("agy", {
        threadId: thread.id,
        cwd,
        prompt: recoveryPrompt,
        model,
        effort,
        images,
        role,
        sessionId: null,
        forkSession: false,
        allowTests: Boolean(thread.allow_tests),
        readOnly: role === "verifier",
        steer: false,
        claudePermMode: thread.claude_perm_mode,
        extraDirs,
        projectInstructions: projectInstructions || undefined,
        signal,
        ...makeAdapterCallbacks(),
      });
      result = {
        ...retryResult,
        response: keepStreamedText(retryResult.response, liveText),
        thinkingText: retryResult.thinkingText || liveThinking,
        toolEvents: retryResult.toolEvents.length > 0 ? retryResult.toolEvents : liveTools,
      };
    }

    let usedFallback = false;
    const appModels = getSettings().models;
    if (
      role === "primary" &&
      !signal.aborted &&
      !result.aborted &&
      appModels.autoFallback &&
      isRetryableProviderFailure({
        ok: !result.isError,
        aborted: result.aborted,
        errorMessage: result.errorMessage,
        response: result.response || liveText,
      })
    ) {
      const target = pickFallbackTarget({
        failedProvider: provider,
        fallbackOrder: appModels.fallbackOrder,
        modelDefaults: {
          claude: appModels.claude,
          agy: appModels.agy,
          codex: appModels.codex,
        },
        usageLimits: this.usageLimitsProvider?.() ?? null,
      });
      if (target) {
        usedFallback = true;
        this.emit(thread.id, {
          type: "fallback_triggered",
          threadId: thread.id,
          turnId: turn.id,
          fromProvider: provider,
          toProvider: target.provider,
          toModel: target.model,
          reason: target.reason,
        });
        const notice = `\n\n[한도/일시 오류 감지: ${provider} -> ${target.provider}(${target.model}, ${target.reason})로 대화 맥락을 이어받아 자동 폴백합니다.]\n\n`;
        liveText += notice;
        liveEntry.response = liveText;
        this.emit(thread.id, { type: "delta", threadId: thread.id, turnId: turn.id, text: notice });

        const carryoverPrompt = this.buildCarryoverPrompt(
          thread.id,
          prompt,
          target.provider === "claude" ? [] : extraDirs,
          target.provider === "claude" ? "" : projectInstructions,
          turn.id
        );
        const fbResult = await runProvider(target.provider, {
          threadId: thread.id,
          cwd,
          prompt: carryoverPrompt,
          model: target.model,
          effort,
          images,
          role,
          sessionId: null,
          forkSession: false,
          allowTests: Boolean(thread.allow_tests),
          readOnly: false,
          steer: false,
          claudePermMode: thread.claude_perm_mode,
          extraDirs,
          projectInstructions: projectInstructions || undefined,
          signal,
          ...makeAdapterCallbacks(target.provider, false),
        });
        result = {
          ...fbResult,
          sessionId: result.sessionId,
          response: keepStreamedText(fbResult.response, liveText),
          thinkingText: fbResult.thinkingText || liveThinking,
          toolEvents: fbResult.toolEvents.length > 0 ? fbResult.toolEvents : liveTools,
        };
      }
    }

    this.clearThreadPermissions(thread.id, turn.id);
    this.liveTurnStates.delete(turn.id);

    if (
      !usedFallback &&
      result.sessionId &&
      (!useFork || result.sessionId !== pendingFork!.sourceSid) &&
      result.sessionId !== (role === "primary" ? thread.primary_sid : thread.verifier_sid)
    ) {
      if (useFork) this.pendingForks.delete(forkKey);
      const patch = role === "primary" ? { primary_sid: result.sessionId } : { verifier_sid: result.sessionId };
      const updated = this.db.updateThread(thread.id, patch);
      if (updated) {
        thread = updated;
        this.emit(thread.id, { type: "thread_updated", thread: updated });
      }
    }

    const finalStatus = result.aborted ? "aborted" : result.isError ? "error" : "done";
    const rawTools = result.toolEvents.length ? result.toolEvents : liveTools;
    const persistedTools = rawTools.map((t) =>
      SUBAGENT_TOOL_NAMES.has(t.name)
        ? t
        : { id: t.id, name: t.name, summary: t.summary, status: t.status }
    );
    const finalTurn =
      this.db.updateTurn(turn.id, {
        response: keepStreamedText(result.response, liveText),
        thinking_text: result.thinkingText || liveThinking,
        tool_events_json: JSON.stringify(persistedTools),
        usage_json: JSON.stringify(result.usage),
        status: finalStatus,
      }) ?? turn;

    this.emit(thread.id, { type: "turn_done", threadId: thread.id, turn: finalTurn });
    if (role === "primary" || !this.runLastTurn.has(signal)) {
      this.runLastTurn.set(signal, finalTurn);
    }
    const elapsedMs = result.usage?.duration_ms ?? 0;
    if (finalStatus === "error") {
      notify({
        event: "error",
        threadId: thread.id,
        dedupeKey: `done:${thread.id}`,
        title: `Bridge 실행 오류 (${thread.title})`,
        body: `${thread.title}: ${(result.errorMessage || "작업 중 오류가 발생했습니다.").slice(0, 140)}`,
        level: "fail",
      });
    } else if (finalStatus === "done" && role === "primary") {
      // Push per answer past the "done" threshold (default 90s). The desktop notification waits for the whole
      // run (pair review included) and is sent from the run-finished listener in index.ts.
      const sec = Math.round(elapsedMs / 1000);
      const dur = sec >= 60 ? `${Math.floor(sec / 60)}분 ${sec % 60}초` : `${sec}초`;
      sendPushNotification({
        event: "done",
        threadId: thread.id,
        elapsedMs,
        dedupeKey: `done:${thread.id}`,
        title: `Bridge 작업 완료 (${thread.title})`,
        body: `${thread.title}: ${dur} 만에 응답이 완료되었습니다.`,
        level: "ok",
      });
    }
    return { turn: finalTurn, result, thread };
  }

  private async buildVerifyPrompt(
    cwd: string,
    userRequest: string,
    primaryResponse: string,
    round: number,
    allowTests = true
  ) {
    const git = await getGitSnapshot(cwd);
    const statusSection = git.isGit
      ? git.statusShort
        ? `현재 git status --short (변경 및 신규 untracked 파일):\n\`\`\`\n${git.statusShort.slice(0, 6000)}\n\`\`\``
        : "현재 git status --short: 변경 또는 신규 파일 없음"
      : "git 저장소가 아닙니다.";
    const diffSection = git.isGit
      ? git.diff
        ? `현재 git diff (tracked 파일 기준):\n\`\`\`diff\n${git.diff.slice(0, 24000)}\n\`\`\``
        : "tracked 파일의 uncommitted git diff는 없습니다(신규 untracked 파일이 있으면 위 status 목록의 파일을 직접 읽어 확인하세요)."
      : "";
    const diagReport =
      git.isGit && git.changedFiles.length > 0
        ? await runProjectDiagnostics(cwd, git.changedFiles).catch(() => null)
        : null;
    const diagSection = formatDiagnosticsForVerify(diagReport);

    return [
      `[교차 검증 요청 - 라운드 ${round}]`,
      `원래 작업 지시: ${userRequest}`,
      "",
      "구현 에이전트 보고:",
      primaryResponse.slice(0, 12000),
      "",
      statusSection,
      diffSection,
      diagSection,
      "",
      "검증 규칙:",
      "1. 첫 줄에 반드시 `VERDICT: PASS` 또는 `VERDICT: REVISE` 중 하나를 적으세요.",
      "2. `VERDICT: REVISE`는 실제 버그, 동작 깨짐, 치명적 사실 오류, 보안/안전 규칙 위반이 있을 때만 내세요. 사소한 문체, 언어 선택, 포맷, 권장 개선은 `VERDICT: PASS`로 통과시키고 한 줄 참고로만 남기세요.",
      "3. 파일 수정은 하지 말고 핵심 근거만 짧게 보고하세요.",
      allowTests
        ? "4. 필요하면 관련 테스트와 타입체크를 읽기 전용으로 실행해 검증할 수 있습니다(파일 수정, 커밋, 배포 금지)."
        : "4. 테스트나 빌드 명령은 실행하지 말고 코드와 diff만 읽고 검증하세요.",
    ]
      .filter(Boolean)
      .join("\n");
  }

  async sendUserMessage(
    threadId: string,
    prompt: string,
    opts?: {
      target?: "primary" | "verifier";
      autoVerify?: boolean;
      maxRounds?: number;
      attachments?: string[];
      steer?: boolean;
      interrupt?: boolean;
      origin?: RunOrigin;
      /** The Bridge session that sent this message (bridge MCP spawn/send, or the reporting child). */
      sourceThreadId?: string | null;
    }
  ): Promise<void> {
    const targetRole = opts?.target ?? "primary";
    const origin: RunOrigin = opts?.origin ?? "user";
    if (opts?.interrupt && this.activeControllers.has(threadId)) {
      await this.abortAndWait(threadId);
    }
    const isSteering = Boolean(!opts?.interrupt && opts?.steer && this.canSteer(threadId, targetRole));
    if (this.activeControllers.has(threadId) && !isSteering) {
      throw new Error("이미 실행 중인 작업이 있습니다. 중단 후 다시 시도해 주세요.");
    }
    const thread = this.db.getThread(threadId);
    if (!thread) throw new Error("스레드를 찾을 수 없습니다.");
    const project = this.db.getProject(thread.project_id);
    if (!project) throw new Error("프로젝트를 찾을 수 없습니다.");

    // 첫 사용자 메시지면 임시 제목을 넣고 백그라운드에서 AI로 간결한 세션 제목 자동 생성
    if (thread.title.startsWith("새 ") && origin !== "child_report") {
      const fallbackTitle = buildFallbackTitle(prompt);
      if (fallbackTitle) {
        const renamed = this.db.updateThread(threadId, { title: fallbackTitle });
        if (renamed) {
          this.emit(threadId, { type: "thread_updated", thread: renamed });
          this.emitGlobal({ type: "threads_changed", threadId });
        }
        void generateSmartSessionTitle(prompt)
          .then((smartTitle) => {
            if (!smartTitle || smartTitle === fallbackTitle) return;
            const current = this.db.getThread(threadId);
            // 사용자가 그사이 수동으로 이름을 바꿨다면 덮어쓰지 않음
            if (!current || current.title !== fallbackTitle) return;
            const updated = this.db.updateThread(threadId, { title: smartTitle });
            if (updated) {
              this.emit(threadId, { type: "thread_updated", thread: updated });
              this.emitGlobal({ type: "threads_changed", threadId });
            }
          })
          .catch(() => {});
      }
    }

    const attachments = opts?.attachments?.filter(Boolean) ?? [];
    const attachmentEvents = attachments.map((p) => {
      const base = path.basename(p);
      const isUpload = p.includes(`${path.sep}uploads${path.sep}`);
      return {
        kind: "attachment",
        path: p,
        name: base,
        url: isUpload ? `/api/uploads/${encodeURIComponent(base)}` : `/api/files/raw?path=${encodeURIComponent(p)}`,
      };
    });

    const sourceKind = origin === "child_report" ? "child_report" : opts?.sourceThreadId ? "session" : null;
    const userTurn = this.db.createTurn({
      thread_id: threadId,
      role: "user",
      provider: null,
      model: null,
      prompt,
      response: prompt,
      status: "done",
      round: 0,
      source_thread_id: sourceKind ? (opts?.sourceThreadId ?? null) : null,
      source_kind: sourceKind,
    });
    if (attachmentEvents.length > 0) {
      const serialized = JSON.stringify(attachmentEvents);
      this.db.updateTurn(userTurn.id, { tool_events_json: serialized });
      userTurn.tool_events_json = serialized;
    }
    this.emit(threadId, { type: "turn_start", threadId, turn: userTurn });
    this.emit(threadId, { type: "turn_done", threadId, turn: userTurn });

    const ctrl = new AbortController();
    this.activeControllers.set(threadId, ctrl);
    this.runOrigins.set(ctrl, origin);
    const autoVerify =
      thread.mode === "pair" && targetRole === "primary" && (opts?.autoVerify ?? Boolean(thread.auto_verify));
    const verifyRecipient: "agent" | "user" = thread.verify_recipient === "user" ? "user" : "agent";
    const defaultMaxRounds = verifyRecipient === "agent" ? 2 : 1;
    const maxRounds = Math.min(Math.max(opts?.maxRounds ?? defaultMaxRounds, 1), 3);

    this.emit(threadId, { type: "run_state", threadId, running: true, round: 1, stage: targetRole });

    const promptWithAttachments =
      attachments.length > 0
        ? `${prompt}\n\n[첨부 파일 (직접 읽어 확인해 주세요)]\n${attachments.map((p) => `- ${p}`).join("\n")}`
        : prompt;

    const runPromise = (async () => {
      try {
      const effectiveCwd = await this.prepareRunCwd(threadId);
      const beforeGit = autoVerify ? await getGitSnapshot(effectiveCwd).catch(() => null) : null;
      const beforeDigest = beforeGit?.isGit ? `${beforeGit.statusShort}\n---\n${beforeGit.diff}` : null;

      let currentThread = this.db.getThread(threadId) ?? thread;
      let lastPrimary = await this.executeAgentTurn({
        thread: currentThread,
        cwd: effectiveCwd,
        role: targetRole,
        prompt: promptWithAttachments,
        images: attachments,
        round: autoVerify ? 1 : 0,
        steer: isSteering,
        signal: ctrl.signal,
      });
      currentThread = lastPrimary.thread;

      if (this.activeControllers.get(threadId) !== ctrl) {
        return;
      }

      if (!autoVerify || lastPrimary.result.isError || lastPrimary.result.aborted) {
        return;
      }

      // 워크스페이스 파일 변경이 없는 단순 조회/질문 턴은 자동 코드 검증을 생략 (수동 '검증 보내기'는 언제든 가능)
      if (beforeGit?.isGit) {
        const afterGit = await getGitSnapshot(effectiveCwd).catch(() => null);
        const afterDigest = afterGit?.isGit ? `${afterGit.statusShort}\n---\n${afterGit.diff}` : null;
        if (afterDigest === beforeDigest) {
          return;
        }
      }

      for (let round = 1; round <= maxRounds; round++) {
        if (ctrl.signal.aborted) break;

        this.emit(threadId, { type: "run_state", threadId, running: true, round, stage: "verifier" });
        const verifyPrompt = await this.buildVerifyPrompt(
          effectiveCwd,
          prompt,
          lastPrimary.turn.response,
          round,
          Boolean(currentThread.allow_tests)
        );
        const verified = await this.executeAgentTurn({
          thread: currentThread,
          cwd: effectiveCwd,
          role: "verifier",
          prompt: verifyPrompt,
          round,
          signal: ctrl.signal,
        });
        currentThread = verified.thread;

        const verdict: "pass" | "revise" | "error" =
          verified.result.isError || verified.result.aborted
            ? "error"
            : detectVerdict(verified.turn.response);

        const handoff = this.db.createHandoff({
          thread_id: threadId,
          from_turn_id: lastPrimary.turn.id,
          to_turn_id: verified.turn.id,
          round,
          verdict,
        });
        this.emit(threadId, { type: "handoff", threadId, handoff });

        if (
          verdict !== "revise" ||
          currentThread.verify_recipient === "user" ||
          round >= maxRounds ||
          ctrl.signal.aborted
        ) {
          break;
        }

        // 수정 지적을 주 에이전트로 자동 회송
        this.emit(threadId, { type: "run_state", threadId, running: true, round: round + 1, stage: "primary" });
        const revisePrompt = [
          `[교차 검증 지적 반영 요청 - 라운드 ${round + 1}]`,
          "검증 에이전트가 아래 사항을 지적했습니다. 코드로 직접 재확인한 뒤 타당한 지적을 수정하고 결과를 요약해 주세요.",
          "",
          verified.turn.response.slice(0, 12000),
        ].join("\n");

        lastPrimary = await this.executeAgentTurn({
          thread: currentThread,
          cwd: effectiveCwd,
          role: "primary",
          prompt: revisePrompt,
          round: round + 1,
          signal: ctrl.signal,
        });
        currentThread = lastPrimary.thread;

        if (lastPrimary.result.isError || lastPrimary.result.aborted) {
          break;
        }
      }
    } finally {
      if (this.activeControllers.get(threadId) === ctrl) {
        this.activeControllers.delete(threadId);
        this.emit(threadId, { type: "run_state", threadId, running: false });
        this.onRunFinished(threadId, ctrl);
      } else {
        // Superseded by a steer/interrupt run; that run reports instead.
        this.runOrigins.delete(ctrl);
        this.runLastTurn.delete(ctrl.signal);
      }
    }
    })();
    return this.trackRun(threadId, runPromise);
  }

  async handoffTurn(
    threadId: string,
    fromTurnId: string,
    target: "primary" | "verifier",
    note?: string
  ): Promise<void> {
    if (this.activeControllers.has(threadId)) {
      throw new Error("이미 실행 중인 작업이 있습니다.");
    }
    const thread = this.db.getThread(threadId);
    if (!thread) throw new Error("스레드를 찾을 수 없습니다.");
    const project = this.db.getProject(thread.project_id);
    if (!project) throw new Error("프로젝트를 찾을 수 없습니다.");
    const fromTurn = this.db.getTurn(fromTurnId);
    if (!fromTurn) throw new Error("기준 턴을 찾을 수 없습니다.");

    const ctrl = new AbortController();
    this.activeControllers.set(threadId, ctrl);
    this.runOrigins.set(ctrl, "user");
    this.emit(threadId, { type: "run_state", threadId, running: true, stage: target });

    try {
      const effectiveCwd = await this.prepareRunCwd(threadId);
      let prompt: string;
      if (target === "verifier") {
        const base = await this.buildVerifyPrompt(
          effectiveCwd,
          fromTurn.prompt || "(수동 핸드오프)",
          fromTurn.response,
          (fromTurn.round || 0) + 1,
          Boolean(thread.allow_tests)
        );
        prompt = note?.trim() ? `${base}\n\n추가 지시: ${note.trim()}` : base;
      } else {
        prompt = [
          "[검증 피드백 반영 요청 (수동 핸드오프)]",
          note?.trim() ? `사용자 메모: ${note.trim()}\n` : "",
          "상대 에이전트의 검토 결과:",
          fromTurn.response.slice(0, 12000),
          "",
          "직접 코드로 확인하고 필요한 수정을 적용한 뒤 결과를 요약해 주세요.",
        ]
          .filter(Boolean)
          .join("\n");
      }

      const res = await this.executeAgentTurn({
        thread,
        cwd: effectiveCwd,
        role: target,
        prompt,
        round: (fromTurn.round || 0) + 1,
        signal: ctrl.signal,
      });

      const verdict: "pass" | "revise" | "error" =
        res.result.isError || res.result.aborted
          ? "error"
          : target === "verifier"
            ? detectVerdict(res.turn.response)
            : "revise";

      const handoff = this.db.createHandoff({
        thread_id: threadId,
        from_turn_id: fromTurn.id,
        to_turn_id: res.turn.id,
        round: (fromTurn.round || 0) + 1,
        verdict,
      });
      this.emit(threadId, { type: "handoff", threadId, handoff });
    } finally {
      if (this.activeControllers.get(threadId) === ctrl) {
        this.activeControllers.delete(threadId);
        this.emit(threadId, { type: "run_state", threadId, running: false });
        this.onRunFinished(threadId, ctrl);
      } else {
        this.runOrigins.delete(ctrl);
        this.runLastTurn.delete(ctrl.signal);
      }
    }
  }

  async retryTurn(threadId: string, turnId: string): Promise<void> {
    if (this.activeControllers.has(threadId)) {
      throw new Error("이미 실행 중인 작업이 있습니다.");
    }
    const thread = this.db.getThread(threadId);
    if (!thread) throw new Error("스레드를 찾을 수 없습니다.");
    const project = this.db.getProject(thread.project_id);
    if (!project) throw new Error("프로젝트를 찾을 수 없습니다.");
    const turn = this.db.getTurn(turnId);
    if (!turn || (turn.role !== "primary" && turn.role !== "verifier")) {
      throw new Error("재시도할 수 있는 에이전트 턴이 아닙니다.");
    }

    const ctrl = new AbortController();
    this.activeControllers.set(threadId, ctrl);
    this.runOrigins.set(ctrl, "user");
    this.emit(threadId, { type: "run_state", threadId, running: true, stage: turn.role });
    try {
      const cwd = await this.prepareRunCwd(threadId);
      await this.executeAgentTurn({
        thread: this.db.getThread(threadId) ?? thread,
        cwd,
        role: turn.role,
        prompt: turn.prompt,
        round: turn.round,
        signal: ctrl.signal,
      });
    } finally {
      if (this.activeControllers.get(threadId) === ctrl) {
        this.activeControllers.delete(threadId);
        this.emit(threadId, { type: "run_state", threadId, running: false });
        this.onRunFinished(threadId, ctrl);
      } else {
        this.runOrigins.delete(ctrl);
        this.runLastTurn.delete(ctrl.signal);
      }
    }
  }
}
