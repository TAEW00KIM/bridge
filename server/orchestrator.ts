import { ASK_EXPIRED, ASK_REPLACED, askWaitMinutes, expiredNote } from "./ask-outcome.js";
import { type ConnectorId, isConnectorId } from "./connectors/types.js";
import crypto from "node:crypto";
import path from "node:path";
import type { BridgeDB } from "./db.js";
import fs from "node:fs";
import { getGitCommitDiff, getGitSnapshot, restoreThreadWorktree, type GitSnapshot } from "./git.js";
import { loadHistoryDecisionsBlock } from "./history-context.js";
import {
  canSteerClaudeSession,
  disposeIdleClaudeWorkersForThread,
  hasClaudeBackgroundTasks,
  openClaudeSession,
  runClaudeAdapter,
} from "./adapters/claude.js";
import { canSteerAgySession, isAgyInvalidArgumentError, runAgyAdapter } from "./adapters/agy.js";
import { runCodexAdapter } from "./adapters/codex.js";
import { emitLocalNotification, forgetAsk, notify, sendPushNotification } from "./notify.js";
import { buildFallbackTitle, generateSmartSessionTitle } from "./title-gen.js";
import { sessionMessagePrompt } from "./untrusted.js";
import { ParentReportQueue, STATUS_LABEL, pickReportText, type ChildReportStatus } from "./parent-report.js";
import { formatDiagnosticsForVerify, runProjectDiagnostics, type DiagnosticsReport } from "./diagnostics.js";
import { EDIT_TOOL_RE, evaluateTurnWatchdog, type WatchdogAlert } from "./watchdog.js";
import { isRetryableProviderFailure, mayHaveSideEffects, pickFallbackTarget } from "./fallback.js";
import { cutNote, type Interruption, type InterruptionView } from "./resume.js";
import { ANSWER_MAX_CHARS, ASK_ABANDONED_MS, asksSoFar, CLOSE_MARK, justOpened, latestThatFit, MAX_ASKS, noteForMain, OPEN_MARK, partnerPrompt, type PartnerWord, talkForPartner, untoldTalk, whyNoNeon } from "./partner.js";
import { underBot } from "./agent-access.js";
import { defaultModelForProvider, detectInstalledProvidersSync } from "./providers.js";
import { getSettings } from "./settings.js";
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

/** An open approval or question is pointed out again this long before it closes. */
const ASK_SOON_MS = 5 * 60_000;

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

/** A question to Neon. In memory only: after a restart nobody waits for it any more. */
interface NeonAsk {
  threadId: string;
  status: "waiting" | "running" | "done" | "failed" | "stopped";
  text: string;
  /** When the one who asked last looked. */
  readAt: number;
}

export const NO_AGY = "agy(Antigravity CLI)를 찾지 못해 Neon을 열 수 없습니다. 설치하고 로그인한 뒤 다시 열어 주세요.";
export const NOT_A_PAIR = "이 세션에는 옆에 열린 에이전트가 없습니다.";

const withAttachments = (text: string, files: string[]) =>
  files.length > 0 ? `${text}\n\n[첨부 파일 (직접 읽어 확인해 주세요)]\n${files.map((p) => `- ${p}`).join("\n")}` : text;

/** While the app waits to be replaced: how long after a tool a run is stopped, and when Bridge gives up waiting. */
const PAUSE_GAP_MS = 250;
const PAUSE_MAX_MS = 15 * 60_000;

/** The answer can mention a limit or a lost connection on its own: only its beginning counts, and only without a message. */
const errorText = (r: AdapterRunResult) => r.errorMessage?.trim() || (r.response ?? "").slice(0, 600);

/** What started a run. "child_report" runs (parent reading a child report) never report upward. */
export type RunOrigin = "user" | "child_report" | "background";

export function extractEditedTargetsFromTools(toolEvents: ToolEventItem[] | undefined): string[] {
  if (!toolEvents || toolEvents.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const ev of toolEvents) {
    if (ev.status === "error") continue;
    if (!EDIT_TOOL_RE.test((ev.name || "").trim())) continue;
    const fromSig = ev.signature?.split("|")[0]?.trim();
    const label = fromSig || ev.summary?.trim() || ev.name;
    if (label && !seen.has(label)) {
      seen.add(label);
      out.push(label);
    }
  }
  return out;
}

export function buildGitChangeDigest(git: GitSnapshot | null): string | null {
  if (!git?.isGit) return null;
  return `${git.headSha ?? ""}\n---\n${git.statusShort}\n---\n${git.diff}`;
}

export function shouldRunAutoVerify(opts: {
  beforeGit: GitSnapshot | null;
  afterGit: GitSnapshot | null;
  toolEvents: ToolEventItem[] | undefined;
}): {
  run: boolean;
  reason: "non_git" | "git_changed" | "edit_tool" | "no_change";
  editedTargets: string[];
} {
  const editedTargets = extractEditedTargetsFromTools(opts.toolEvents);
  if (!opts.beforeGit?.isGit) {
    return { run: true, reason: "non_git", editedTargets };
  }
  const beforeDigest = buildGitChangeDigest(opts.beforeGit);
  const afterDigest = buildGitChangeDigest(opts.afterGit);
  if (afterDigest !== null && afterDigest !== beforeDigest) {
    return { run: true, reason: "git_changed", editedTargets };
  }
  if (editedTargets.length > 0) {
    return { run: true, reason: "edit_tool", editedTargets };
  }
  return { run: false, reason: "no_change", editedTargets };
}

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

/** Never rejects: an adapter that throws (CLI missing, handshake timeout) ends as a normal error turn. */
export async function runProvider(
  provider: Provider,
  opts: AdapterRunOptions,
  adapters: Record<Provider, (o: AdapterRunOptions) => Promise<AdapterRunResult>> = {
    claude: runClaudeAdapter,
    codex: runCodexAdapter,
    agy: runAgyAdapter,
  }
): Promise<AdapterRunResult> {
  const startedAt = Date.now();
  try {
    return await adapters[provider](opts);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const aborted = Boolean(opts.signal?.aborted);
    if (!aborted) console.error(`[orchestrator] ${provider} adapter threw (thread ${opts.threadId}): ${message}`);
    return {
      sessionId: null,
      response: aborted ? "" : `${provider} 실행을 시작하지 못했습니다: ${message}`,
      thinkingText: "",
      toolEvents: [],
      usage: { duration_ms: Date.now() - startedAt },
      isError: !aborted,
      aborted,
      errorMessage: aborted ? undefined : message,
    };
  }
}

/**
 * What auto-verify needs about one user request. A steer replaces the run's controller, so the steered run takes this
 * over: otherwise edits made before the steer look like "no change" and the review is skipped.
 */
interface VerifyContext {
  /** This request ends with an automatic review. */
  autoVerify: boolean;
  beforeGit: Promise<GitSnapshot | null> | null;
  prompts: string[];
  editedTargets: Set<string>;
}

export function verifyRequestText(prompts: string[]): string {
  const [first = "", ...steers] = prompts;
  return steers.length > 0 ? `${first}\n\n[진행 중 추가 지시]\n${steers.map((p) => `- ${p}`).join("\n")}` : first;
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

function turnDurationMs(turn: TurnRecord): number {
  try {
    return Number((JSON.parse(turn.usage_json || "{}") as { duration_ms?: number }).duration_ms) || 0;
  } catch {
    return 0;
  }
}

export interface GlobalEvent {
  /** With permission_resolved: this request closed because nobody answered. */
  expiredRequestId?: string;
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
  private verifyContexts = new WeakMap<AbortController, VerifyContext>();
  /** A turn another provider answered after a limit error; the original session has not seen it yet. */
  private fallbackNotes = new Map<string, string>();
  private liveTurnStates = new Map<
    string,
    {
      threadId: string;
      role: "primary" | "verifier";
      startedAt: number;
      response: string;
      thinking_text: string;
      tool_events_json: string;
      subagents: SubagentSummary[];
      liveTool: { id: string; name: string; summary: string; startedAt: string } | null;
    }
  >();
  /**
   * The verifier's side: one run at a time, in the order they came, whatever the main side does. A review of the main
   * run waits here like a question or the user's own words to the second agent.
   */
  private partnerTails = new Map<string, Promise<void>>();
  private partnerCtrls = new Map<string, Set<AbortController>>();
  private asks = new Map<string, NeonAsk>();
  /** Runs of the verifier's side that answer the user, not the main agent. */
  private toldRuns = new WeakSet<AbortController>();
  private pendingForks = new Map<string, { role: "primary" | "verifier"; sourceSid: string }>();
  private runtimeMetas = new Map<string, Partial<Record<Provider, RuntimeInitMeta>>>();
  private pendingPermissions = new Map<
    string,
    {
      request: PermissionRequestItem;
      resolve: (optionId: string | null) => void;
      timer: ReturnType<typeof setTimeout>;
      notifyTimer?: ReturnType<typeof setTimeout>;
      /** "Expires soon" */
      soonTimer?: ReturnType<typeof setTimeout>;
    }
  >();

  private runLastTurn = new Map<AbortSignal, TurnRecord>();
  private runOrigins = new Map<AbortController, RunOrigin>();
  /** Turn id -> its closing answer, kept until the run's outcome is reported. */
  private finalTexts = new Map<string, string>();
  /** Run -> the run of the message sent into it. */
  private steeredInto = new WeakMap<AbortController, AbortController>();
  /** Time the same work already took in the runs this one replaced, for the "took N minutes" push. */
  private earlierMs = new WeakMap<AbortSignal, number>();
  /** Runs whose message is a child report. */
  private reportRuns = new WeakSet<AbortController>();
  private inTurnCompacting = new Map<string, CompactingInfo>();
  private recentlyCompactedThreads = new Set<string>();
  private activeWatchdogAlerts = new Map<string, WatchdogAlert>();
  private dismissedWatchdogIds = new Set<string>();
  private extraBusyCheck: ((threadId: string) => boolean) | null = null;
  /** A turn of this provider came to its end. */
  onProviderWorked: (provider: Provider) => void = () => {};
  private usageLimitsProvider: (() => UsageLimitsReport | null) | null = null;
  readonly parentReports: ParentReportQueue;

  constructor(private db: BridgeDB) {
    this.parentReports = new ParentReportQueue({
      isBusy: (tid) => this.activeControllers.has(tid) || Boolean(this.extraBusyCheck?.(tid)) || this.pausing || this.db.resume.isOpen(tid),
      canReceive: (tid) => {
        const t = this.db.getThread(tid);
        return Boolean(t && !t.archived);
      },
      canJoin: (tid) => this.canJoinRun(tid) && getSettings().general.busySendMode === "steer",
      send: async (tid, prompt, batch, join) => {
        if (this.activeControllers.has(tid) && !join) throw new Error("부모 세션이 실행 중입니다.");
        // sendUserMessage registers the run synchronously; do not await the whole run here.
        const run = this.sendUserMessage(tid, prompt, {
          target: "primary",
          autoVerify: false,
          origin: "child_report",
          steer: join,
          sourceThreadId: batch?.[0]?.childThreadId ?? null,
          onUnread: () => this.parentReports.restore(tid, batch),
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

  /** Says whether a session's "done" or "error" notice goes out: a schedule that found nothing stays silent. */
  noticeFilter: (threadId: string, event: "done" | "error", turn: TurnRecord) => boolean | "news" = () => true;

  private runFinishedListeners = new Set<(threadId: string, lastTurn: TurnRecord | null, aborted: boolean) => void>();

  /** Called once per finished run (after the thread is idle), with the run's last primary turn. */
  addRunFinishedListener(fn: (threadId: string, lastTurn: TurnRecord | null, aborted: boolean) => void): () => void {
    this.runFinishedListeners.add(fn);
    return () => {
      this.runFinishedListeners.delete(fn);
    };
  }

  /** The verifier's side is free again. `turn`: its answer, when the user had spoken to it. */
  readonly partnerFinishedListeners = new Set<(threadId: string, turn: TurnRecord | null, aborted: boolean) => void>();

  private answeredListeners = new Set<(threadId: string, turn: TurnRecord) => void>();

  /**
   * Called when a turn ended with its own answer although the session goes on with a message sent meanwhile. The run
   * of that message calls the run-finished listeners later, with its own answer. A turn cut short by a message it
   * read is not reported: the answer to both comes at the end.
   */
  addAnsweredListener(fn: (threadId: string, turn: TurnRecord) => void): () => void {
    this.answeredListeners.add(fn);
    return () => {
      this.answeredListeners.delete(fn);
    };
  }

  /** Extra busy signal for threads doing work outside Orchestrator runs (e.g. manual compaction). */
  setExtraBusyCheck(fn: ((threadId: string) => boolean) | null) {
    this.extraBusyCheck = fn;
  }

  /** Where the text after a turn's last tool call starts, for agents that do not name their closing answer. */
  private answerStarts = new Map<string, number>();

  /** The answer without the remarks made along the way. Known until the run's outcome is reported. */
  finalText(turn: TurnRecord): string {
    return this.finalTexts.get(turn.id)?.trim() || turn.response.slice(this.answerStarts.get(turn.id) ?? 0).trim() || turn.response;
  }

  private noteAnswerStart(turnId: string, length: number) {
    this.answerStarts.set(turnId, length);
    if (this.answerStarts.size > 200) this.answerStarts.delete(this.answerStarts.keys().next().value!);
  }

  private botContextProvider: ((botId: string, provider: Provider) => string) | null = null;
  /** Bot conversations whose live session has not seen the latest role or memory. */
  private staleBotContext = new Set<string>();

  /** Supplies the role and memory text of a bot for its conversations. */
  setBotContextProvider(fn: ((botId: string, provider: Provider) => string) | null) {
    this.botContextProvider = fn;
  }

  /** The next primary turn of these conversations gets the bot's role and memory again. */
  markBotContextStale(threadIds: string[]) {
    for (const id of threadIds) this.staleBotContext.add(id);
  }

  private botContextBlock(thread: ThreadRecord, provider: Provider): string {
    if (!thread.bot_id || !this.botContextProvider) return "";
    try {
      return this.botContextProvider(thread.bot_id, provider);
    } catch (err) {
      console.warn(`[orchestrator] bot context skipped (${thread.id}): ${err instanceof Error ? err.message : String(err)}`);
      return "";
    }
  }

  /** Supplies cached provider usage limits for quota-aware fallback routing. */
  setUsageLimitsProvider(fn: (() => UsageLimitsReport | null) | null) {
    this.usageLimitsProvider = fn;
  }

  flushParentReports(threadId: string) {
    this.parentReports.flushSafely(threadId);
  }

  private isReportOriginRun(threadId: string): boolean {
    const ctrl = this.activeControllers.get(threadId);
    return Boolean(ctrl && this.runOrigins.get(ctrl) === "child_report");
  }

  private reportToParent(threadId: string, status: ChildReportStatus, key: string, text: string) {
    const thread = this.db.getThread(threadId);
    if (thread && this.db.isWorkThread(threadId)) this.db.markWork(threadId);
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
      const timer = setTimeout(() => this.parentReports.flushSafely(threadId), 300);
      timer.unref?.();
    } else {
      this.parentReports.flushSafely(threadId);
    }
    this.reportOutcome(threadId, origin, turn);
  }

  private noteFinalText(thread: ThreadRecord, turnId: string, result: AdapterRunResult) {
    if ((!thread.parent_thread_id && !thread.bot_id) || !result.finalText || result.steered === "cut") return;
    this.finalTexts.set(turnId, result.finalText);
    if (this.finalTexts.size > 200) this.finalTexts.delete(this.finalTexts.keys().next().value!);
  }

  private reportOutcome(threadId: string, origin: RunOrigin, turn: TurnRecord | null) {
    const finalText = turn ? this.finalTexts.get(turn.id) : undefined;
    this.finalTexts.delete(turn?.id ?? "");
    if (origin === "child_report" || !turn) return;
    // It goes on by itself: a parent told of a failure now might have the work done a second time.
    if (turn.status === "error" && this.db.resume.isWaiting(threadId)) return;
    const status: ChildReportStatus | null =
      turn.status === "done" ? "done" : turn.status === "error" ? "failed" : null;
    if (!status) return;
    const answer = pickReportText(turn.response || "", finalText);
    const text =
      status === "done" && hasClaudeBackgroundTasks(threadId)
        ? `(백그라운드 작업이 아직 돌고 있습니다.)\n${answer}`
        : answer;
    this.reportToParent(threadId, status, `${turn.id}:${status}`, text);
  }

  /**
   * A run was replaced by a message sent into it. If its turn had already ended with its own answer and only child
   * reports follow, that answer is this run's outcome: report it now and let the reports run as ordinary report runs.
   */
  private onRunSuperseded(threadId: string, ctrl: AbortController, turn: TurnRecord | null, result?: AdapterRunResult) {
    // Without a mark the turn ended in the moment between accepting the message and writing it to the CLI.
    const answered =
      result?.steered === "answered" || (!result?.steered && !result?.aborted && turn?.provider === "claude");
    const origin = this.runOrigins.get(ctrl) ?? "user";
    this.runOrigins.delete(ctrl);
    this.runLastTurn.delete(ctrl.signal);
    if (!answered) {
      const next = this.steeredInto.get(ctrl);
      if (next && turn) this.earlierMs.set(next.signal, (this.earlierMs.get(ctrl.signal) ?? 0) + turnDurationMs(turn));
      return;
    }
    if (turn) {
      for (const fn of this.answeredListeners) {
        try {
          fn(threadId, turn);
        } catch (err) {
          console.warn(`[orchestrator] answered listener error: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    const followers: AbortController[] = [];
    for (let next = this.steeredInto.get(ctrl); next; next = this.steeredInto.get(next)) followers.push(next);
    // Someone asked for more meanwhile: the session is still working, and the run that ends that reports.
    if (followers.some((c) => !this.reportRuns.has(c))) return;
    for (const c of followers) if (this.runOrigins.has(c)) this.runOrigins.set(c, "child_report");
    this.reportOutcome(threadId, origin, turn);
  }

  cleanupThread(threadId: string): void {
    this.fallbackNotes.delete(threadId);
    this.recentlyCompactedThreads.delete(threadId);
    this.staleBotContext.delete(threadId);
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
    const live = [...this.liveTurnStates].filter(([, entry]) => entry.threadId === threadId);
    return (live.find(([, entry]) => entry.role === "primary") ?? live[0])?.[0] ?? null;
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
    return [...new Set([...this.activeControllers.keys(), ...this.partnerTails.keys()])];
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
    const live = [...this.liveTurnStates.values()].filter((e) => e.threadId === threadId);
    const main = live.some((e) => e.role === "primary");
    for (const entry of live) {
      if (main && entry.role !== "primary") continue;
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

  /** How long an approval or question stays open. */
  private askWaitMs(): number {
    return askWaitMinutes() * 60_000;
  }

  /** Whether this answer to a waiting request is a refusal, by the kind the request itself gave the option. */
  isRefusal(threadId: string, requestId: string, optionId: unknown): boolean {
    const request = this.pendingPermissions.get(requestId)?.request;
    if (!request || request.threadId !== threadId || typeof optionId !== "string") return false;
    return /^(?:reject|deny)/.test(request.options.find((o) => o.optionId === optionId)?.kind ?? "");
  }

  resolvePermission(threadId: string, requestId: string, optionId: string | null): boolean {
    const entry = this.pendingPermissions.get(requestId);
    if (!entry || entry.request.threadId !== threadId) return false;
    this.pendingPermissions.delete(requestId);
    this.syncWaiting(entry.request.turnId);
    clearTimeout(entry.timer);
    clearTimeout(entry.notifyTimer);
    clearTimeout(entry.soonTimer);
    forgetAsk(`perm:${threadId}`);
    entry.resolve(optionId);
    this.emit(threadId, { type: "permission_resolved", threadId, requestId, optionId });
    return true;
  }

  private clearThreadPermissions(threadId: string, turnId?: string, outcome: typeof ASK_REPLACED | null = null) {
    for (const [reqId, entry] of this.pendingPermissions.entries()) {
      if (entry.request.threadId === threadId && (!turnId || entry.request.turnId === turnId)) {
        this.pendingPermissions.delete(reqId);
        this.syncWaiting(entry.request.turnId);
        clearTimeout(entry.timer);
        clearTimeout(entry.notifyTimer);
        clearTimeout(entry.soonTimer);
        forgetAsk(`perm:${threadId}`);
        entry.resolve(outcome);
        this.emit(threadId, { type: "permission_resolved", threadId, requestId: reqId, optionId: null });
      }
    }
  }

  private trackRun(threadId: string, promise: Promise<void>): Promise<void> {
    this.activeRuns.set(threadId, promise);
    // then(clear, clear), not finally(): finally() makes a second promise whose rejection nobody handles.
    const clear = () => {
      if (this.activeRuns.get(threadId) === promise) this.activeRuns.delete(threadId);
    };
    promise.then(clear, clear);
    return promise;
  }

  /* ---------- runs that were cut off (resume.ts) ---------- */

  private syncWaiting(turnId: string) {
    this.db.resume.setWaiting(turnId, [...this.pendingPermissions.values()].some((p) => p.request.turnId === turnId));
  }

  /** Goes on with a run that was cut off. False when the session is busy. */
  resumeRun(threadId: string, prompt: string, i: Interruption): boolean {
    if (this.activeControllers.has(threadId) || this.extraBusyCheck?.(threadId)) return false;
    this.sendUserMessage(threadId, prompt, { origin: i.origin as RunOrigin, resumed: i }).catch((err) => {
      console.error("[resume] run failed:", err);
    });
    return this.activeControllers.has(threadId);
  }

  /** It will not go on by itself: the user is told, and the parent session that waits for it. */
  onResumeOffered(i: Interruption) {
    const thread = this.db.getThread(i.thread_id);
    if (!thread) return;
    const what = i.tool ? `실행하던 작업: ${i.tool}` : "";
    for (const fn of this.cutEndListeners) fn(thread.id, "offered");
    notify({
      event: "error",
      threadId: thread.id,
      dedupeKey: `cut:${thread.id}`,
      title: `Bridge 작업이 멈춰 있음 (${thread.title})`,
      body: ["이어서 할지 골라 주세요.", what].filter(Boolean).join(" ").slice(0, 200),
      level: "warn",
    });
    if (i.origin !== "child_report") {
      this.reportToParent(thread.id, "failed", `${i.turn_id}:cut:${i.created_at}`, ["작업이 끝나기 전에 끊겼습니다. 저절로 이어 가지 않고 사용자가 이어서 할지 고릅니다. 같은 일을 새로 맡기지 마세요.", what].filter(Boolean).join("\n"));
    }
  }

  /** The user does not want it to go on. Whoever was to hear of it when it went on hears now. */
  giveUpCut(threadId: string): boolean {
    const i = this.db.resume.get(threadId);
    if (!i || !this.db.resume.drop(threadId)) return false;
    this.db.crons.stopSession(threadId);
    if (i.state !== "waiting") return true;
    if (i.origin !== "child_report") this.reportToParent(threadId, "failed", `${i.turn_id}:cut:${i.created_at}`, "작업이 끝나기 전에 끊겼고, 사용자가 이어 가지 않기로 했습니다.");
    for (const fn of this.cutEndListeners) fn(threadId, "dropped");
    return true;
  }

  /** Something that was to go on by itself will not. */
  readonly cutEndListeners = new Set<(threadId: string, how: "offered" | "dropped") => void>();

  private pause: { since: number; timer: ReturnType<typeof setTimeout> } | null = null;

  /** The app waits to be replaced: runs stop between two tools and go on in the new one. */
  get pausing(): boolean {
    return this.pause !== null;
  }

  get pausedSince(): string | null {
    return this.pause ? new Date(this.pause.since).toISOString() : null;
  }

  emitInterruption(threadId: string, interruption: InterruptionView | null) {
    this.emit(threadId, { type: "interruption", threadId, interruption });
  }

  startPause(): void {
    if (this.pause || !getSettings().runs.autoResume) return;
    console.log("[resume] the app is about to be replaced: running sessions stop at the end of their current tool");
    const timer = setTimeout(() => this.stopPause(), PAUSE_MAX_MS);
    timer.unref?.();
    this.pause = { since: Date.now(), timer };
    this.emitGlobal({ type: "threads_changed" });
  }

  /** Nobody replaced it: everything goes on here. */
  stopPause(): void {
    if (!this.pause) return;
    clearTimeout(this.pause.timer);
    this.pause = null;
    console.log("[resume] the app was not replaced: sessions go on");
    for (const fn of this.pauseEndListeners) fn();
  }

  endPauseTimer(): void {
    if (this.pause) clearTimeout(this.pause.timer);
  }

  readonly pauseEndListeners = new Set<() => void>();

  /**
   * A tool just ended. This is the moment to stop: its result is written down, and the model needs longer than this to
   * come up with the next one. At any other time a command may have started that Bridge has not heard of yet.
   */
  private pauseSoon(threadId: string): void {
    if (!this.pause) return;
    const pause = this.pause;
    const seen = this.quietTools(threadId);
    if (seen === null) return;
    const timer = setTimeout(() => {
      const ctrl = this.activeControllers.get(threadId);
      if (this.pause !== pause || this.db.resume.closing || !ctrl) return;
      try {
        if (this.quietTools(threadId) !== seen) return;
        this.db.resume.paused(this.liveRows(threadId).map((r) => r!.turn_id));
        ctrl.abort();
      } catch (err) {
        console.warn(`[resume] could not stop ${threadId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }, PAUSE_GAP_MS);
    timer.unref?.();
  }

  private liveRows(threadId: string) {
    return [...this.liveTurnStates].filter(([, e]) => e.threadId === threadId).map(([id]) => this.db.resume.progress(id));
  }

  /** How many tools the run has used, or null when it cannot be stopped now. */
  private quietTools(threadId: string): number | null {
    const rows = this.liveRows(threadId);
    // No row: a review, which is left to end. Not read: the CLI may not have kept the message.
    if (rows.length === 0 || rows.some((r) => !r || !r.read || r.waiting || r.open_tools !== "[]")) return null;
    // Commands in the background would end with the CLI. The replacement waits for them anyway.
    if (this.inTurnCompacting.has(threadId) || hasClaudeBackgroundTasks(threadId)) return null;
    return rows.reduce((n, r) => n + r!.tools, 0);
  }

  async abortAndWait(threadId: string, timeoutMs = 5000, mainOnly = false): Promise<void> {
    this.abort(threadId, mainOnly);
    const runs = [this.activeRuns.get(threadId), mainOnly ? undefined : this.partnerTails.get(threadId)].filter((r) => r !== undefined);
    if (runs.length === 0) return;
    await Promise.race([
      Promise.allSettled(runs),
      new Promise<void>((r) => setTimeout(r, timeoutMs)),
    ]);
  }

  /** Saves what running turns have streamed so far, so a restart does not leave them empty. */
  persistLiveTurns() {
    for (const [turnId, entry] of this.liveTurnStates.entries()) {
      try {
        this.db.updateTurn(turnId, {
          response: entry.response,
          thinking_text: entry.thinking_text,
          tool_events_json: entry.tool_events_json,
          status: "aborted",
        });
      } catch (err) {
        console.warn(`[orchestrator] could not save live turn ${turnId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** The next primary turn of this thread gets the project state again. For compactions run outside a turn. */
  markCompacted(threadId: string) {
    this.recentlyCompactedThreads.add(threadId);
  }

  abortAll() {
    for (const ctrl of this.activeControllers.values()) {
      ctrl.abort();
    }
    for (const threadId of this.partnerCtrls.keys()) this.abortPartner(threadId);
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

  private listWaits = new Map<string, { again: boolean }>();

  /** For what comes in quick succession: every client reads the whole list for each signal. The first at once, the rest once a second. */
  private listChanged(threadId: string) {
    const waits = this.listWaits.get(threadId);
    if (waits) {
      waits.again = true;
      return;
    }
    const mine = { again: false };
    this.listWaits.set(threadId, mine);
    this.emitGlobal({ type: "threads_changed", threadId });
    setTimeout(() => {
      this.listWaits.delete(threadId);
      if (mine.again) this.listChanged(threadId);
    }, 1_000).unref();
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
      this.recentlyCompactedThreads.add(threadId);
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
      const expired = event.type === "permission_resolved" && event.expired;
      this.emitGlobal({ type: event.type, threadId, ...(expired ? { expiredRequestId: event.requestId } : {}) });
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

  runningThreadIds(): string[] {
    return this.getActiveThreadIds();
  }

  /** The verifier's side works or has something waiting. isRunning() is about the main side. */
  isPartnerBusy(threadId: string): boolean {
    return this.partnerTails.has(threadId);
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

  /**
   * Whether a message nobody typed here (a child report, another session's message) can go into the running turn.
   * Not while the user is being asked something, not during compaction, and not into a run that ends with a review.
   */
  canJoinRun(threadId: string): boolean {
    const ctrl = this.activeControllers.get(threadId);
    if (!ctrl || this.verifyContexts.get(ctrl)?.autoVerify || this.inTurnCompacting.has(threadId)) return false;
    if (this.db.getThread(threadId)?.primary_provider !== "claude" || !this.canSteer(threadId)) return false;
    return !this.hasPendingPermission(threadId);
  }

  /** `mainOnly`: what the user asked the second agent goes on. The main agent's own question to it does not. */
  abort(threadId: string, mainOnly = false): boolean {
    this.db.resume.forget(threadId);
    this.clearThreadPermissions(threadId);
    // Both sides: a message sent into the main run gave that run a new controller, which knows nothing of a question.
    const partner = this.abortPartner(threadId, mainOnly);
    const ctrl = this.activeControllers.get(threadId);
    if (!ctrl) return partner;
    this.db.crons.stopSession(threadId);
    ctrl.abort();
    return true;
  }

  /* ---------- the second agent of a pair (partner.ts) ---------- */

  /** Stops the verifier's side alone. */
  abortPartner(threadId: string, notTold = false): boolean {
    const ctrls = [...(this.partnerCtrls.get(threadId) ?? [])].filter((c) => !notTold || !this.toldRuns.has(c));
    for (const ctrl of ctrls) ctrl.abort();
    return ctrls.length > 0;
  }

  /**
   * Runs `work` when the verifier's side is free. Two at once would write into one session of its CLI. The side counts
   * as busy from the call on. Null when it was stopped while it waited.
   */
  private async beside<T>(threadId: string, ctrl: AbortController, work: () => Promise<T>, spokenTo = false): Promise<T | null> {
    const before = this.partnerTails.get(threadId);
    let free = () => {};
    const mine = new Promise<void>((r) => (free = r));
    this.partnerTails.set(threadId, mine);
    const ctrls = this.partnerCtrls.get(threadId) ?? new Set();
    this.partnerCtrls.set(threadId, ctrls.add(ctrl));
    if (!before) this.partnerChanged(threadId, true);
    let result: T | null = null;
    try {
      await before;
      if (!ctrl.signal.aborted) result = await work();
      return result;
    } finally {
      ctrls.delete(ctrl);
      if (ctrls.size === 0 && this.partnerCtrls.get(threadId) === ctrls) this.partnerCtrls.delete(threadId);
      const last = this.partnerTails.get(threadId) === mine;
      if (last) this.partnerTails.delete(threadId);
      free();
      if (last) this.partnerChanged(threadId, false);
      const turn = spokenTo ? ((result as { turn?: TurnRecord } | null)?.turn ?? null) : null;
      if (last || turn) {
        for (const fn of this.partnerFinishedListeners) {
          try {
            fn(threadId, turn, ctrl.signal.aborted);
          } catch (err) {
            console.warn(`[orchestrator] partner listener error: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
    }
  }

  private partnerChanged(threadId: string, running: boolean) {
    this.emit(threadId, { type: "partner_state", threadId, running });
    this.emitGlobal({ type: "threads_changed", threadId });
  }

  /** The main agent's turn at work and how much of its answer stands. The latest: one that a message replaced may still be ending. */
  private mainAtWork(threadId: string): { by: string; at: number } | undefined {
    const last = [...this.liveTurnStates].findLast(([, e]) => e.threadId === threadId && e.role === "primary");
    return last && { by: last[0], at: last[1].response.length };
  }

  /** A turn of the verifier with the talk it has not seen. The transcript keeps the bare words. */
  private partnerTurn(thread: ThreadRecord, words: string, from: PartnerWord, ctrl: AbortController, more: { cwd: string; images?: string[]; attachments?: string[]; asked?: { by: string; at: number } }) {
    const current = this.db.getThread(thread.id) ?? thread;
    const now = this.mainAtWork(thread.id);
    const live = now && { turnId: now.by, text: this.liveTurnStates.get(now.by)!.response };
    const first = !current.verifier_sid;
    return this.executeAgentTurn({
      thread: current,
      cwd: more.cwd,
      role: "verifier",
      prompt: words,
      sent: partnerPrompt(withAttachments(words, more.attachments ?? []), from, talkForPartner(this.db.listTurns(thread.id), !first, live), first),
      images: more.images,
      asked: more.asked,
      round: 0,
      signal: ctrl.signal,
    });
  }

  /** Where the second column begins or ends. Opened in the middle of a turn, it notes which: the columns begin with that turn. */
  neonMark(threadId: string, open: boolean, verifier_provider: Provider = "agy") {
    const [prompt, response] = open
      ? [OPEN_MARK, `여기부터 ${verifier_provider === "agy" ? "Neon과" : verifier_provider === "codex" ? "Codex와" : "Claude와"} 함께`]
      : [CLOSE_MARK, `${verifier_provider === "agy" ? "Neon을" : verifier_provider === "codex" ? "Codex를" : "Claude를"} 닫음`];
    this.emitTurnCreated(threadId, this.db.createTurn({ thread_id: threadId, role: "system", provider: null, model: null, prompt, response, status: "done", round: 0, asked_by: open ? this.mainAtWork(threadId)?.by : undefined }));
  }

  /** Puts Neon beside a single Claude session. The session becomes a pair without automatic reviews. */
  openNeon(threadId: string): ThreadRecord {
    const thread = this.db.getThread(threadId);
    if (!thread) throw new Error("스레드를 찾을 수 없습니다.");
    if (underBot(this.db, threadId)) throw new Error("봇의 대화와 그 하위 세션에는 Neon을 열 수 없습니다.");
    if (thread.mode === "pair") {
      const why = whyNoNeon(thread);
      if (why) throw new Error(why);
      return thread;
    }
    if (thread.primary_provider !== "claude") throw new Error("Claude 세션에서만 Neon을 옆에 열 수 있습니다.");
    if (!detectInstalledProvidersSync().includes("agy")) throw new Error(NO_AGY);
    const other = thread.verifier_provider !== "agy";
    // A pair the user had closed gets back the reviews it had. A single session does not start to have them.
    const wasPair = this.db.listTurns(threadId).some((t) => t.role === "system" && t.prompt === CLOSE_MARK);
    const updated = this.db.updateThread(threadId, {
      mode: "pair",
      ...(wasPair ? {} : { auto_verify: 0 }),
      ...(other ? { verifier_provider: "agy" as const, verifier_model: defaultModelForProvider("agy"), verifier_sid: null } : {}),
    })!;
    this.emitThreadUpdated(updated);
    this.neonMark(threadId, true);
    this.emitGlobal({ type: "threads_changed", threadId });
    return updated;
  }

  /** Back to one column. Neon keeps its conversation for the next time. */
  closeNeon(threadId: string): ThreadRecord {
    const thread = this.db.getThread(threadId);
    if (!thread) throw new Error("스레드를 찾을 수 없습니다.");
    if (thread.mode !== "pair") return thread;
    this.abortPartner(threadId);
    const updated = this.db.updateThread(threadId, { mode: "single" })!;
    this.emitThreadUpdated(updated);
    this.neonMark(threadId, false, thread.verifier_provider);
    this.emitGlobal({ type: "threads_changed", threadId });
    return updated;
  }

  /** The main agent asks Neon in the middle of its turn. Returns at once; neonAnswer() has the answer. Throws why not. */
  askNeon(threadId: string, question: string): string {
    const thread = this.db.getThread(threadId);
    if (!thread) throw new Error("스레드를 찾을 수 없습니다.");
    if (underBot(this.db, threadId)) throw new Error("봇의 대화와 그 하위 세션에서는 Neon에게 물을 수 없습니다.");
    const why = whyNoNeon(thread);
    if (why) throw new Error(why);
    // Not a run that was just stopped: its CLI may get one more request out before it ends.
    const asked = this.activeControllers.get(threadId)?.signal.aborted === false ? this.mainAtWork(threadId) : undefined;
    if (!asked) throw new Error("일하는 중인 턴에서만 Neon에게 물을 수 있습니다.");
    if (this.pausing) throw new Error("앱을 바꾸는 중이라 지금은 Neon에게 물을 수 없습니다. 가진 것으로 이어 가세요.");
    const waiting = [...this.asks.values()].filter((a) => a.threadId === threadId && a.status === "waiting").length;
    if (asksSoFar(this.db.listTurns(threadId)) + waiting >= MAX_ASKS) {
      throw new Error(`한 번 맡은 일에는 Neon에게 ${MAX_ASKS}번까지만 물을 수 있습니다. 받은 답으로 마무리하고, 더 필요하면 사용자에게 말하세요.`);
    }

    const ctrl = new AbortController();
    const ask: NeonAsk = { threadId, status: "waiting", text: "", readAt: Date.now() };
    const id = crypto.randomUUID();
    this.asks.set(id, ask);
    if (this.asks.size > 200) this.asks.delete(this.asks.keys().next().value!);
    // Whoever asked is gone (its CLI ended without a stop): the answer would be written for nobody.
    const watch = setInterval(() => Date.now() - ask.readAt > ASK_ABANDONED_MS && ctrl.abort(), 5_000);
    watch.unref?.();
    void this.beside(threadId, ctrl, async () => {
      const cwd = await this.prepareRunCwd(threadId);
      if (ctrl.signal.aborted) return null;
      const run = this.partnerTurn(thread, question, { from: "main", provider: thread.primary_provider }, ctrl, { cwd, asked });
      ask.status = "running";
      return run;
    })
      .then((res) => {
        if (!res || res.result.aborted) return Object.assign(ask, { status: "stopped", text: "Neon의 답을 받기 전에 멈췄습니다." });
        if (res.result.isError) return Object.assign(ask, { status: "failed", text: `Neon이 답하지 못했습니다: ${(res.result.errorMessage || res.turn.response || "알 수 없는 오류").slice(0, 500)}` });
        const answer = res.turn.response.trim();
        Object.assign(ask, { status: "done", text: answer.length > ANSWER_MAX_CHARS ? `${answer.slice(0, ANSWER_MAX_CHARS)}...(생략)` : answer });
      })
      .catch((err) => Object.assign(ask, { status: "failed", text: `Neon에게 묻지 못했습니다: ${err instanceof Error ? err.message : String(err)}` }))
      .finally(() => {
        clearInterval(watch);
        this.runLastTurn.delete(ctrl.signal);
      });
    return id;
  }

  /** The answer to a question of this session, or that it is still coming. Null: no such question. */
  neonAnswer(threadId: string, askId: string): Pick<NeonAsk, "status" | "text"> | null {
    const ask = this.asks.get(askId);
    if (!ask || ask.threadId !== threadId) return null;
    ask.readAt = Date.now();
    return { status: ask.status, text: ask.text };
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

    let expiredInTurn = 0;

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
      // These reach only the bot's own notes and conversations, and every change can be undone: no approval each time.
      if (thread.bot_id && /^mcp__bridge__bridge_bot_(?:memory|skill|search)$/.test(req.toolName ?? "") && allowOpt) {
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
          command: req.command,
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
        const kind = isQuestion ? ("question" as const) : ("permission" as const);
        const waitMs = this.askWaitMs();
        const timer = setTimeout(() => {
          const entry = this.pendingPermissions.get(id);
          if (!entry) return;
          this.pendingPermissions.delete(id);
          this.syncWaiting(turnId);
          clearTimeout(entry.notifyTimer);
          clearTimeout(entry.soonTimer);
          expiredInTurn += 1;
          // The agent first: it must not hang if keeping the record fails, and a throw in a timer would end the server.
          finish(ASK_EXPIRED);
          this.emit(thread.id, { type: "permission_resolved", threadId: thread.id, requestId: id, optionId: null, expired: true });
          try {
            this.recordExpired(thread, item, kind);
          } catch (err) {
            console.error("[orchestrator] could not record an expired request:", err);
          }
        }, waitMs);
        timer.unref?.();
        const soonMs = Math.min(ASK_SOON_MS, waitMs / 2);
        const soonTimer = setTimeout(() => {
          notify({
            ...permNotice,
            dedupeKey: `perm:${thread.id}:soon`,
            phoneKind: "expiring",
            title: `Bridge ${isQuestion ? "질문" : "승인 요청"}이 곧 만료 (${thread.title})`,
            body: `${Math.max(1, Math.round(soonMs / 60_000))}분 안에 답하지 않으면 닫힙니다: ${item.title}`,
          });
        }, waitMs - soonMs);
        soonTimer.unref?.();
        const permNotice = {
          event: kind,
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
              // Asked again after nobody answered: worth telling once more.
              expiredInTurn > 0 ? `${turnId}:waiting:${expiredInTurn}` : `${turnId}:waiting`,
              [item.title, item.detail].filter(Boolean).join("\n")
            );
          }
          sendPushNotification(permNotice);
        }, 12_000);
        notifyTimer.unref?.();
        this.pendingPermissions.set(id, { request: item, resolve: finish, timer, notifyTimer, soonTimer });
        this.syncWaiting(turnId);
        this.emit(thread.id, { type: "permission_request", threadId: thread.id, request: item });
      });
    };
  }

  /** Nobody answered: keep what it was in the conversation, and tell the phone and the parent session. */
  private recordExpired(thread: ThreadRecord, request: PermissionRequestItem, kind: "permission" | "question") {
    if (this.db.getThread(thread.id)) {
      const turn = this.db.createTurn({
        thread_id: thread.id,
        role: "system",
        provider: null,
        model: null,
        prompt: "/expired",
        response: expiredNote(request.title, kind),
        status: "done",
        round: 0,
      });
      this.emitTurnCreated(thread.id, turn);
    }
    if (!this.isReportOriginRun(thread.id)) {
      this.reportToParent(
        thread.id,
        "expired",
        `${request.turnId}:expired:${request.id}`,
        [request.title, request.detail].filter(Boolean).join("\n")
      );
    }
    notify({
      event: kind,
      dedupeKey: `perm:${thread.id}:expired`,
      phoneKind: "expired",
      title: `Bridge ${kind === "question" ? "질문이 답 없이 만료됨" : "승인 요청이 만료됨"} (${thread.title})`,
      body: `${kind === "question" ? "답을 고르지 않은 채 이어 갑니다" : "실행하지 않았습니다"}: ${request.title}`,
      level: "warn",
      threadId: thread.id,
    });
  }

  /** What a CLI process of this session is started with. The same every time: a process is only used again for the same. */
  private sessionOptions(thread: ThreadRecord, role: "primary" | "verifier", cwd: string) {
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
    return {
      threadId: thread.id,
      cwd,
      role,
      model: role === "primary" ? thread.primary_model : thread.verifier_model,
      effort: role === "primary" ? thread.primary_effort : thread.verifier_effort,
      allowTests: Boolean(thread.allow_tests),
      readOnly: role === "verifier",
      claudePermMode: thread.claude_perm_mode,
      extraDirs,
      projectInstructions: (project?.instructions || "").trim() || undefined,
    };
  }

  /** For every process of the session's main agent, whoever opens it: it runs what the session has scheduled. */
  scheduleHooks(threadId: string): Pick<AdapterRunOptions, "crons" | "onBackgroundWakeup"> {
    return { crons: this.cronsOf(threadId), onBackgroundWakeup: this.createBackgroundWakeupHandler(threadId) };
  }

  private cronsOf(threadId: string): NonNullable<AdapterRunOptions["crons"]> {
    return {
      record: (sessionId, jobs, deleted) => this.db.crons.record(threadId, sessionId, jobs, deleted),
      fired: () => this.db.crons.fired(threadId),
      dueLabel: () => this.db.crons.dueLabel(threadId),
      mayFire: (sessionId, last) => this.db.crons.mayFire(threadId, sessionId, last),
    };
  }

  /** Opens the session's CLI shortly before something it has scheduled is due. The CLI starts that by itself. */
  async openForSchedule(threadId: string): Promise<void> {
    const cwd = await this.prepareRunCwd(threadId);
    const thread = this.db.getThread(threadId);
    // The user may have written or put it away meanwhile.
    if (!thread || thread.archived || thread.primary_provider !== "claude" || !thread.primary_sid || this.activeControllers.has(threadId)) return;
    openClaudeSession({
      ...this.sessionOptions(thread, "primary", cwd),
      prompt: "",
      sessionId: thread.primary_sid,
      ...this.scheduleHooks(threadId),
    });
  }

  /** The conversation says what the session had scheduled and did not do, and the user is told. */
  onCronsMissed(threadId: string, text: string): void {
    const thread = this.db.getThread(threadId);
    if (!thread) return;
    const turn = this.db.createTurn({ thread_id: threadId, role: "system", provider: null, model: null, prompt: "/schedule", response: text, status: "done", round: 0 });
    this.emitTurnCreated(threadId, turn);
    notify({
      event: "error",
      threadId,
      dedupeKey: `cron:${threadId}`,
      title: `Bridge 예약을 실행하지 않음 (${thread.title})`,
      body: text.replace(/\n/g, " ").slice(0, 200),
      level: "warn",
    });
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

      const promptLabel = info.scheduled
        ? `[예약] ${info.scheduled.slice(0, 400)}`
        : info.summary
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
      this.db.resume.begin({ turnId: turn.id, threadId: thread.id, role: "primary", origin: "background", prompt: "" });

      this.emit(thread.id, {
        type: "run_state",
        threadId: thread.id,
        running: true,
        round: 1,
        stage: info.scheduled ? "예약한 일을 하는 중..." : "백그라운드 완료 응답 중...",
      });
      this.emit(thread.id, { type: "turn_start", threadId: thread.id, turn });

      const liveTools: ToolEventItem[] = [];
      let liveText = "";
      let liveThinking = "";
      const liveEntry = {
        threadId: thread.id,
        role: "primary" as const,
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
        onProcess: (pid) => this.db.resume.setPid(turn.id, pid),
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
          if (!liveText) this.db.resume.note(turn.id, liveTools);
          liveText += delta;
          liveEntry.response = liveText;
          this.emit(thread.id, { type: "delta", threadId: thread.id, turnId: turn.id, text: delta, end: liveText.length });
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
          else {
            liveTools.push(compactTool);
            this.noteAnswerStart(turn.id, liveText.length);
          }
          syncLiveTools();
          this.db.resume.note(turn.id, liveTools);
          if (tool.status !== "running") this.pauseSoon(thread.id);
          this.emit(thread.id, { type: "tool", threadId: thread.id, turnId: turn.id, tool: compactTool });
          if (SUBAGENT_TOOL_NAMES.has(compactTool.name)) this.listChanged(thread.id);
        },
        onCompactState: (compacting, meta) => {
          this.setInTurnCompacting(thread.id, compacting, meta);
        },
        onPermissionRequest,
        onComplete: (result) => {
          let finishedTurn: TurnRecord | null = null;
          // A message was sent into this turn: its run goes on, so the session is not idle yet.
          const superseded = this.activeControllers.has(thread.id) && this.activeControllers.get(thread.id) !== controller;
          try {
            if (!superseded) this.setInTurnCompacting(thread.id, false);
            this.clearThreadPermissions(thread.id, turn.id);
            this.liveTurnStates.delete(turn.id);
            if (this.activeControllers.get(thread.id) === controller) {
              this.activeControllers.delete(thread.id);
            }
            const finalStatus = result.aborted ? "aborted" : result.isError ? "error" : "done";
            if (finalStatus === "error") this.db.resume.failed(turn.id, errorText(result));
            // The pause came as it ended.
            if (finalStatus === "done" && this.db.resume.get(thread.id)?.turn_id === turn.id) this.db.resume.finished(thread.id);
            this.db.resume.end(turn.id);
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
            this.noteFinalText(thread, finalTurn.id, result);

            this.emit(thread.id, { type: "turn_done", threadId: thread.id, turn: finalTurn });
            if (!superseded) this.emit(thread.id, { type: "run_state", threadId: thread.id, running: false });
            this.emitGlobal({ type: "threads_changed", threadId: thread.id });

            if (result.steered === "cut") {
              // Only the part before the message; the run that took over notifies at its end.
            } else if (finalStatus === "error") {
              notify({
                event: "error",
                threadId: thread.id,
                dedupeKey: `bg-done:${thread.id}`,
                title: `Bridge ${info.scheduled ? "예약" : "백그라운드"} 오류 (${thread.title})`,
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
                title: `Bridge ${info.scheduled ? "예약" : "백그라운드"} 완료 (${thread.title})`,
                body: `${thread.title}: ${preview}`,
                level: "ok",
              });
            }
          } finally {
            this.clearThreadPermissions(thread.id, turn.id);
            this.liveTurnStates.delete(turn.id);
            if (this.activeControllers.get(thread.id) === controller) {
              this.activeControllers.delete(thread.id);
            }
            if (superseded) {
              this.onRunSuperseded(thread.id, controller, finishedTurn, result);
            } else if (this.runOrigins.has(controller)) {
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
        !t.to_role &&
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
      const lines = latestThatFit(
        historyTurns.map((t) => ({ who: t.role === "user" ? "사용자" : `어시스턴트(${t.provider ?? "agent"})`, text: t.role === "user" ? t.prompt : t.response }))
      );
      if (lines) {
        effectivePrompt = [
          "[이전 세션 대화 기록: Bridge로 동기화된 최근 대화입니다. 이 맥락을 이어서 답해 주세요.]",
          lines,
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
    /** Filled as each edit finishes. After a steer the old turn may settle later than the new one (AGY). */
    editedTargets?: Set<string>;
    origin?: RunOrigin;
    /** What the user or the other session wrote, for a run that is cut before the agent reads it. */
    request?: string;
    /** Stood for this turn in the notes of running work until now. */
    placeholder?: string;
    /** A message the agent did not read goes back to its queue. */
    requeues?: boolean;
    /** What the agent reads when that is more than `prompt`, which the transcript keeps. */
    sent?: string;
    /** The main agent's question: its turn, and how much of its answer stood before it. */
    asked?: { by: string; at: number };
  }): Promise<{ turn: TurnRecord; result: AdapterRunResult; thread: ThreadRecord }> {
    const { role, cwd, prompt, images, round, steer, signal } = params;
    let thread = this.db.getThread(params.thread.id) ?? params.thread;
    const provider = role === "primary" ? thread.primary_provider : thread.verifier_provider;
    const model = role === "primary" ? thread.primary_model : thread.verifier_model;
    const existingSid = role === "primary" ? thread.primary_sid : thread.verifier_sid;

    const forkKey = `${thread.id}:${role}`;
    const pendingFork = this.pendingForks.get(forkKey);
    const useFork = Boolean(pendingFork && provider === "claude");
    const sessionIdToUse = useFork ? pendingFork!.sourceSid : existingSid;

    const ownOptions = this.sessionOptions(thread, role, cwd);
    const { effort, extraDirs } = ownOptions;
    const projectInstructions = ownOptions.projectInstructions ?? "";

    const wasRecentlyCompacted = role === "primary" && this.recentlyCompactedThreads.delete(thread.id);
    const historyInjectBlock =
      role === "primary" && (!sessionIdToUse || wasRecentlyCompacted)
        ? loadHistoryDecisionsBlock({
            cwd,
            provider,
            postCompact: Boolean(sessionIdToUse && wasRecentlyCompacted),
          }).block
        : "";

    let botBlock = "";
    if (role === "primary" && thread.bot_id) {
      const wasStale = this.staleBotContext.delete(thread.id);
      if (!sessionIdToUse || wasRecentlyCompacted || wasStale) {
        // Text in front of a slash command would stop the CLI from running it: wait for the next message.
        if (prompt.trimStart().startsWith("/")) this.staleBotContext.add(thread.id);
        else botBlock = this.botContextBlock(thread, provider);
      }
    }

    // If this thread already has imported/prior turns in Bridge DB but no live provider session yet,
    // carry recent conversation context into the first prompt so continuation feels seamless.
    // Never carry turns from before an explicit /clear boundary.
    let finalPrompt = params.sent ?? prompt;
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
      finalPrompt = `[프로젝트 환경]\n${ctxParts.join("\n\n")}\n\n${finalPrompt}`;
    }
    let told: string[] = [];
    // Text in front of a slash command would stop the CLI from running it: wait for the next message.
    if (role === "primary" && !prompt.trimStart().startsWith("/")) {
      const turns = this.db.listTurns(thread.id);
      const talk = untoldTalk(turns, this.isPartnerBusy(thread.id));
      const opened = !steer && whyNoNeon(thread) === null && !underBot(this.db, thread.id) && justOpened(turns);
      const note = noteForMain(thread, talk.text, opened);
      if (note) finalPrompt = `${note}\n\n${finalPrompt}`;
      told = talk.ids;
    }
    if (role === "primary") {
      const note = this.fallbackNotes.get(thread.id);
      this.fallbackNotes.delete(thread.id);
      // Without a session the carryover above already holds the fallback turn.
      if (note && sessionIdToUse) finalPrompt = `${note}\n\n${finalPrompt}`;
    }
    if (historyInjectBlock) {
      finalPrompt = `${historyInjectBlock}\n\n${finalPrompt}`;
    }
    if (botBlock) finalPrompt = `${botBlock}\n\n${finalPrompt}`;

    const turn = this.db.createTurn({
      thread_id: thread.id,
      role,
      provider,
      model,
      prompt,
      status: "running",
      round,
      asked_by: params.asked?.by,
      asked_at: params.asked?.at,
    });
    if (told.length > 0) this.db.markTold(told);
    if (role === "primary") {
      this.db.resume.begin({ turnId: turn.id, threadId: thread.id, role, origin: params.origin ?? "user", prompt: params.request ?? prompt });
      if (params.placeholder) this.db.resume.end(params.placeholder);
    }
    this.emit(thread.id, { type: "turn_start", threadId: thread.id, turn });

    const liveTools: ToolEventItem[] = [];
    /** Kept apart from liveTools: signatures are for loop detection and are not sent to clients or saved. */
    const toolSignatures = new Map<string, string>();
    let liveText = "";
    let liveThinking = "";
    const liveEntry = {
      threadId: thread.id,
      role,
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

    /** What a crash would lose. At the end of each tool: often enough, and not with every word. */
    const keepSoFar = () =>
      void this.db.updateTurn(turn.id, { response: liveText, thinking_text: liveThinking, tool_events_json: liveEntry.tool_events_json });

    const turnAllowedScopes = new Set<string>();
    const onPermissionRequest = this.createPermissionHandler(thread, turn.id, turnAllowedScopes);

    const makeAdapterCallbacks = (targetProvider: Provider = provider, persistSessionId = true) => ({
      onProcess: (pid: number | undefined) => this.db.resume.setPid(turn.id, pid),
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
        if (!liveText) this.db.resume.note(turn.id, liveTools);
        liveText += delta;
        liveEntry.response = liveText;
        this.emit(thread.id, { type: "delta", threadId: thread.id, turnId: turn.id, text: delta, end: liveText.length });
      },
      onThinking: (delta: string) => {
        if (!liveThinking) this.db.resume.note(turn.id, liveTools);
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
        else {
          liveTools.push(compactTool);
          this.noteAnswerStart(turn.id, liveText.length);
        }
        syncLiveTools();
        this.db.resume.note(turn.id, liveTools);
        if (tool.status !== "running") {
          keepSoFar();
          this.pauseSoon(thread.id);
        }
        this.emit(thread.id, { type: "tool", threadId: thread.id, turnId: turn.id, tool: compactTool });
        if (tool.signature) toolSignatures.set(tool.id, tool.signature);
        if (params.editedTargets && tool.status === "done") {
          const edit = { ...tool, signature: toolSignatures.get(tool.id) };
          for (const target of extractEditedTargetsFromTools([edit])) params.editedTargets.add(target);
        }
        this.checkWatchdog(
          thread.id,
          turn.id,
          liveTools.map((t) => ({ ...t, signature: toolSignatures.get(t.id) }))
        );
        if (SUBAGENT_TOOL_NAMES.has(compactTool.name)) this.listChanged(thread.id);
      },
      onCompactState: (compacting: boolean, meta?: { trigger?: string; preTokens?: number }) => {
        this.setInTurnCompacting(thread.id, compacting, meta);
      },
      onPermissionRequest,
      onBackgroundWakeup:
        role === "primary" && provider === "claude"
          ? this.createBackgroundWakeupHandler(thread.id)
          : undefined,
      crons: role === "primary" && targetProvider === "claude" && persistSessionId ? this.cronsOf(thread.id) : undefined,
    });

    let result = await runProvider(provider, {
      ...ownOptions,
      prompt: finalPrompt,
      images,
      sessionId: sessionIdToUse,
      forkSession: useFork,
      steer: Boolean(steer),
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
      this.emit(thread.id, { type: "delta", threadId: thread.id, turnId: turn.id, text: notice, end: liveText.length });

      const recoveryHistory = loadHistoryDecisionsBlock({ cwd, provider: "agy" }).block;
      const recoveryBase = this.buildCarryoverPrompt(
        thread.id,
        prompt,
        extraDirs,
        projectInstructions,
        turn.id
      );
      const recoveryPrompt = recoveryHistory ? `${recoveryHistory}\n\n${recoveryBase}` : recoveryBase;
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
    let workedBy: Provider = provider;
    const appModels = getSettings().models;
    const retryableFailure =
      role === "primary" &&
      !signal.aborted &&
      !result.aborted &&
      !result.steered &&
      appModels.autoFallback &&
      isRetryableProviderFailure({
        ok: !result.isError,
        aborted: result.aborted,
        errorMessage: result.errorMessage,
        response: result.response || liveText,
      });
    if (retryableFailure && mayHaveSideEffects(liveTools.length > 0 ? liveTools : result.toolEvents)) {
      const notice =
        "\n\n[한도/일시 오류로 멈췄습니다. 이미 실행한 작업이 반복되지 않도록 다른 모델로 자동 전환하지 않았습니다.]\n\n";
      liveText += notice;
      liveEntry.response = liveText;
      result = { ...result, response: liveText };
      this.emit(thread.id, { type: "delta", threadId: thread.id, turnId: turn.id, text: notice, end: liveText.length });
    } else if (retryableFailure) {
      const target = pickFallbackTarget({
        failedProvider: provider,
        // Codex runs commands without asking here: a bot's work must not move to it on its own.
        fallbackOrder: thread.bot_id ? appModels.fallbackOrder.filter((x) => x !== "codex") : appModels.fallbackOrder,
        modelDefaults: {
          claude: appModels.claude,
          agy: appModels.agy,
          codex: appModels.codex,
        },
        usageLimits: this.usageLimitsProvider?.() ?? null,
      });
      if (target) {
        usedFallback = true;
        workedBy = target.provider;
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
        this.emit(thread.id, { type: "delta", threadId: thread.id, turnId: turn.id, text: notice, end: liveText.length });

        const fallbackHistory = loadHistoryDecisionsBlock({ cwd, provider: target.provider }).block;
        const carryoverBase = this.buildCarryoverPrompt(
          thread.id,
          prompt,
          target.provider === "claude" ? [] : extraDirs,
          target.provider === "claude" ? "" : projectInstructions,
          turn.id
        );
        const carryoverPrompt = [this.botContextBlock(thread, target.provider), fallbackHistory, carryoverBase]
          .filter(Boolean)
          .join("\n\n");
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
        if (!fbResult.aborted && result.sessionId) {
          this.fallbackNotes.set(
            thread.id,
            [
              `[직전 턴 안내] 바로 앞 요청은 ${provider} 한도/일시 오류로 ${target.provider}가 대신 ${fbResult.isError ? "처리하다가 끝내지 못했습니다" : "처리했습니다"}. 이 세션에는 그 내용이 없으니 참고해 주세요.`,
              `요청: ${prompt.slice(0, 2000)}`,
              `처리 결과: ${fbResult.response.slice(-4000)}`,
            ].join("\n")
          );
        }
        const primaryError = result.errorMessage;
        result = {
          ...fbResult,
          errorMessage:
            fbResult.isError && primaryError
              ? `${primaryError} / ${target.provider} 폴백도 실패: ${fbResult.errorMessage ?? "알 수 없는 오류"}`
              : fbResult.errorMessage,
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
    if (finalStatus === "done") this.onProviderWorked(workedBy);
    const cut = role === "primary" && finalStatus === "error" ? this.db.resume.failed(turn.id, errorText(result), { requeued: Boolean(result.unread && params.requeues), elsewhere: usedFallback }) : null;
    this.db.resume.end(turn.id);
    if (role === "primary" && finalStatus === "done") this.db.resume.finished(thread.id);
    // The session may not have read it (the CLI died, the run was stopped): send it again next time.
    if (botBlock && (finalStatus !== "done" || usedFallback)) this.staleBotContext.add(thread.id);
    if (told.length > 0 && (finalStatus !== "done" || usedFallback)) this.db.markTold(told, false);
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
    if (role === "primary") this.noteFinalText(thread, finalTurn.id, result);
    if (role === "primary" || !this.runLastTurn.has(signal)) {
      this.runLastTurn.set(signal, finalTurn);
    }
    const elapsedMs = (result.usage?.duration_ms ?? 0) + (this.earlierMs.get(signal) ?? 0);
    const tells = finalStatus === "done" && role === "primary" && result.steered !== "cut" && this.noticeFilter(thread.id, "done", finalTurn);
    if (finalStatus === "error" && this.noticeFilter(thread.id, "error", finalTurn)) {
      notify({
        event: "error",
        threadId: thread.id,
        dedupeKey: `done:${thread.id}`,
        title: `Bridge 실행 오류 (${thread.title})`,
        body: `${thread.title}: ${cut?.state === "waiting" ? "저절로 이어 갑니다. " : ""}${(result.errorMessage || "작업 중 오류가 발생했습니다.").slice(0, 140)}`,
        level: "fail",
      });
    } else if (tells) {
      // Push per answer past the "done" threshold (default 90s). The desktop notification waits for the whole
      // run (pair review included) and is sent from the run-finished listener in index.ts.
      const sec = Math.round(elapsedMs / 1000);
      const dur = sec >= 60 ? `${Math.floor(sec / 60)}분 ${sec % 60}초` : `${sec}초`;
      sendPushNotification({
        event: "done",
        threadId: thread.id,
        elapsedMs,
        news: tells === "news",
        // Two schedules may end in one conversation within the half minute in which equal notices count as one.
        dedupeKey: tells === "news" ? `done:${thread.id}:${finalTurn.id}` : `done:${thread.id}`,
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
    allowTests = true,
    extra?: { beforeHeadSha?: string; editedTargets?: string[] }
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
        : "tracked 파일의 uncommitted git diff는 없습니다(신규 untracked 파일이나 워크스페이스 밖 수정 파일이 있으면 아래 목록을 직접 읽어 확인하세요)."
      : "";
    let commitSection = "";
    if (git.isGit && extra?.beforeHeadSha && git.headSha && git.headSha !== extra.beforeHeadSha) {
      const committed = await getGitCommitDiff(cwd, extra.beforeHeadSha, git.headSha).catch(() => null);
      if (committed && (committed.logStat || committed.diff)) {
        const parts = [
          `이번 턴에서 새로 커밋된 변경 (${extra.beforeHeadSha.slice(0, 7)}..${git.headSha.slice(0, 7)}):`,
        ];
        if (committed.logStat) parts.push(`\`\`\`\n${committed.logStat.slice(0, 4000)}\n\`\`\``);
        if (committed.diff) parts.push(`\`\`\`diff\n${committed.diff.slice(0, 24000)}\n\`\`\``);
        commitSection = parts.join("\n");
      }
    }
    const editedSection =
      extra?.editedTargets && extra.editedTargets.length > 0
        ? `이번 턴에서 도구로 수정/작성된 경로:\n${extra.editedTargets.slice(0, 30).map((t) => `- ${t}`).join("\n")}`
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
      commitSection,
      editedSection,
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

  /** 첫 사용자 메시지면 임시 제목을 넣고 백그라운드에서 AI로 간결한 세션 제목 자동 생성 */
  private nameFromFirstMessage(thread: ThreadRecord, prompt: string) {
    if (!thread.title.startsWith("새 ") || thread.bot_id) return;
    const fallbackTitle = buildFallbackTitle(prompt);
    if (fallbackTitle) {
      const renamed = this.db.updateThread(thread.id, { title: fallbackTitle });
      if (renamed) {
        this.emit(thread.id, { type: "thread_updated", thread: renamed });
        this.emitGlobal({ type: "threads_changed", threadId: thread.id });
      }
      void generateSmartSessionTitle(prompt)
        .then((smartTitle) => {
          if (!smartTitle || smartTitle === fallbackTitle) return;
          const current = this.db.getThread(thread.id);
          // 사용자가 그사이 수동으로 이름을 바꿨다면 덮어쓰지 않음
          if (!current || current.title !== fallbackTitle) return;
          const updated = this.db.updateThread(thread.id, { title: smartTitle });
          if (updated) {
            this.emit(thread.id, { type: "thread_updated", thread: updated });
            this.emitGlobal({ type: "threads_changed", threadId: thread.id });
          }
        })
        .catch(() => {});
    }
  }

  private keepAttachments(turn: TurnRecord, attachments: string[]) {
    if (attachments.length === 0) return;
    const serialized = JSON.stringify(
      attachments.map((p) => {
        const base = path.basename(p);
        const isUpload = p.includes(`${path.sep}uploads${path.sep}`);
        return {
          kind: "attachment",
          path: p,
          name: (isUpload && this.db.uploadName(base)) || base,
          url: isUpload ? `/api/uploads/${encodeURIComponent(base)}` : `/api/files/raw?path=${encodeURIComponent(p)}`,
        };
      })
    );
    this.db.updateTurn(turn.id, { tool_events_json: serialized });
    turn.tool_events_json = serialized;
  }

  /** The user speaks to the second agent of a pair. The main agent goes on with what it does, and hears of it with its next message. */
  private async tellPartner(threadId: string, prompt: string, opts?: { attachments?: string[]; interrupt?: boolean; onAccepted?: (userTurn: TurnRecord) => void }): Promise<void> {
    const busy = this.partnerTails.get(threadId);
    if (busy && opts?.interrupt) {
      this.abortPartner(threadId);
      await Promise.race([busy, new Promise((r) => setTimeout(r, 5000))]);
    }
    if (this.isPartnerBusy(threadId)) throw new Error("검증 에이전트가 답하는 중입니다. 끝난 뒤 다시 시도해 주세요.");
    if (this.extraBusyCheck?.(threadId)) throw new Error("세션을 압축하는 중입니다. 끝난 뒤 다시 시도해 주세요.");
    const thread = this.db.getThread(threadId);
    if (!thread) throw new Error("스레드를 찾을 수 없습니다.");
    if (thread.mode !== "pair") throw new Error(NOT_A_PAIR);
    this.nameFromFirstMessage(thread, prompt);
    const attachments = opts?.attachments?.filter(Boolean) ?? [];
    const beside = this.mainAtWork(threadId);
    const userTurn = this.db.createTurn({
      thread_id: threadId,
      role: "user",
      provider: null,
      model: null,
      prompt,
      response: prompt,
      status: "done",
      round: 0,
      to_role: "verifier",
      asked_by: beside?.by,
      asked_at: beside?.at,
    });
    this.keepAttachments(userTurn, attachments);
    opts?.onAccepted?.(userTurn);
    this.emitTurnCreated(threadId, userTurn);
    const ctrl = new AbortController();
    this.toldRuns.add(ctrl);
    try {
      await this.beside(
        threadId,
        ctrl,
        async () => {
          const cwd = await this.prepareRunCwd(threadId);
          return ctrl.signal.aborted ? null : this.partnerTurn(thread, prompt, { from: "user" }, ctrl, { cwd, images: attachments, attachments });
        },
        true
      );
    } finally {
      this.runLastTurn.delete(ctrl.signal);
    }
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
      /** The connector the message came through. */
      sourceKind?: ConnectorId;
      /** Called once the message is saved as a turn. If the promise rejects before that, the message was not taken. */
      onAccepted?: (userTurn: TurnRecord) => void;
      /** The message went into a running turn that ended before the CLI read it. */
      onUnread?: () => void;
      /** Going on with a run that was cut off; the prompt is Bridge's own. */
      resumed?: Interruption;
    }
  ): Promise<void> {
    if (opts?.target === "verifier") return this.tellPartner(threadId, prompt, opts);
    const isReport = opts?.origin === "child_report";
    if (opts?.interrupt && this.activeControllers.has(threadId)) {
      await this.abortAndWait(threadId, 5000, true);
    }
    const isSteering = Boolean(!opts?.interrupt && opts?.steer && this.canSteer(threadId));
    if (this.activeControllers.has(threadId) && !isSteering) {
      throw new Error("이미 실행 중인 작업이 있습니다. 중단 후 다시 시도해 주세요.");
    }
    // A second CLI process on a session that is being compacted would fork it (Claude) or cancel the compaction (AGY).
    if (!isSteering && this.extraBusyCheck?.(threadId)) {
      throw new Error("세션을 압축하는 중입니다. 끝난 뒤 다시 시도해 주세요.");
    }
    const thread = this.db.getThread(threadId);
    if (!thread) throw new Error("스레드를 찾을 수 없습니다.");
    const project = this.db.getProject(thread.project_id);
    if (!project) throw new Error("프로젝트를 찾을 수 없습니다.");

    if (!isReport && !opts?.resumed) this.nameFromFirstMessage(thread, prompt);

    const attachments = opts?.attachments?.filter(Boolean) ?? [];

    // The user wants something else of this session. Everybody else's messages wait while work lies here.
    const left = opts?.resumed || isSteering ? null : this.db.resume.get(threadId);
    if (left) this.db.resume.drop(threadId);
    const leftNote = left ? cutNote(left) : "";
    // Text in front of a slash command would stop the CLI from running it.
    const missed = this.db.crons.message(threadId, thread.primary_provider === "claude" && !prompt.trimStart().startsWith("/"));
    const missedNote = missed ? `[Bridge 안내] 이 세션이 걸어 둔 예약 가운데 실행되지 않은 것이 있습니다. 아직 필요한 일인지 살펴 주세요.\n${missed}\n\n` : "";

    const sourceKind = opts?.resumed ? "resume" : isReport ? "child_report" : (opts?.sourceKind ?? (opts?.sourceThreadId ? "session" : null));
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
    this.keepAttachments(userTurn, attachments);
    opts?.onAccepted?.(userTurn);
    this.emit(threadId, { type: "turn_start", threadId, turn: userTurn });
    this.emit(threadId, { type: "turn_done", threadId, turn: userTurn });

    const ctrl = new AbortController();
    const steeredCtrl = isSteering ? this.activeControllers.get(threadId) : undefined;
    const autoVerify =
      thread.mode === "pair" && (opts?.autoVerify ?? Boolean(thread.auto_verify));
    const verifyCtx: VerifyContext = (steeredCtrl && this.verifyContexts.get(steeredCtrl)) ?? {
      autoVerify,
      beforeGit: null,
      prompts: [],
      editedTargets: new Set(),
    };
    verifyCtx.autoVerify = autoVerify;
    if (opts?.resumed) {
      // The review looks at the whole work, also at what was done before the cut.
      const before = this.db.getTurn(opts.resumed.turn_id);
      verifyCtx.prompts.push(before?.prompt ?? prompt);
      try {
        for (const t of extractEditedTargetsFromTools(JSON.parse(before?.tool_events_json || "[]") as ToolEventItem[])) verifyCtx.editedTargets.add(t);
      } catch {
        // an old record
      }
    } else if (!isReport) verifyCtx.prompts.push(prompt);
    this.verifyContexts.set(ctrl, verifyCtx);
    // A report read in the middle of a run is input to that run: its final answer still goes to whoever asked for it.
    const origin: RunOrigin =
      isReport && steeredCtrl ? (this.runOrigins.get(steeredCtrl) ?? "user") : (opts?.origin ?? "user");
    if (steeredCtrl) this.steeredInto.set(steeredCtrl, ctrl);
    if (isReport) this.reportRuns.add(ctrl);
    this.activeControllers.set(threadId, ctrl);
    this.runOrigins.set(ctrl, origin);
    // Typing instead of answering an open question or approval cancels it; the CLI reads the message only after that.
    if (steeredCtrl && (!sourceKind || isConnectorId(sourceKind)) && thread.primary_provider === "claude") this.clearThreadPermissions(threadId, undefined, ASK_REPLACED);
    const verifyRecipient: "agent" | "user" = thread.verify_recipient === "user" ? "user" : "agent";
    const defaultMaxRounds = verifyRecipient === "agent" ? 2 : 1;
    const maxRounds = Math.min(Math.max(opts?.maxRounds ?? defaultMaxRounds, 1), 3);

    this.emit(threadId, { type: "run_state", threadId, running: true, round: 1, stage: "primary" });

    // The model is told who is speaking: another session's words are not the user's.
    const from = sourceKind === "session" && opts?.sourceThreadId ? this.db.getThread(opts.sourceThreadId) : undefined;
    const said = from ? sessionMessagePrompt(prompt, { title: from.title, isParent: from.id === thread.parent_thread_id }) : prompt;
    const wholePrompt = missedNote + leftNote + withAttachments(said, attachments);
    const request = opts?.resumed ? opts.resumed.unread : wholePrompt;
    // From here on the message is this run's alone. Its turn starts only after the folder is ready.
    if (!isSteering) {
      this.db.resume.begin({ turnId: userTurn.id, threadId, role: "primary", origin, prompt: request });
    }

    const runPromise = (async () => {
      let lastResult: { turn: TurnRecord; result: AdapterRunResult } | null = null;
      try {
      await this.db.resume.leftoverGone(threadId);
      const effectiveCwd = await this.prepareRunCwd(threadId);
      if (autoVerify) verifyCtx.beforeGit ??= getGitSnapshot(effectiveCwd).catch(() => null);
      const beforeGit = autoVerify ? await verifyCtx.beforeGit : null;

      let currentThread = this.db.getThread(threadId) ?? thread;
      let lastPrimary = await this.executeAgentTurn({
        thread: currentThread,
        cwd: effectiveCwd,
        role: "primary",
        prompt: wholePrompt,
        origin,
        request,
        placeholder: userTurn.id,
        requeues: Boolean(opts?.onUnread),
        images: attachments,
        round: autoVerify ? 1 : 0,
        steer: isSteering,
        signal: ctrl.signal,
        editedTargets: verifyCtx.editedTargets,
      });
      lastResult = lastPrimary;
      if (lastPrimary.result.unread) opts?.onUnread?.();
      currentThread = lastPrimary.thread;
      for (const t of extractEditedTargetsFromTools(lastPrimary.result.toolEvents)) verifyCtx.editedTargets.add(t);

      // Steered: the new run took over verifyCtx and reviews both parts at its end.
      if (this.activeControllers.get(threadId) !== ctrl) {
        return;
      }

      if (!autoVerify || lastPrimary.result.isError || lastPrimary.result.aborted) {
        return;
      }

      // 파일 변경이 없는 단순 조회/질문 턴은 자동 검증 생략 (git 상태/커밋/diff 변화 또는 파일 수정 도구 호출이 있으면 실행)
      const afterGit = beforeGit?.isGit ? await getGitSnapshot(effectiveCwd).catch(() => null) : null;
      const verifyCheck = shouldRunAutoVerify({
        beforeGit,
        afterGit,
        toolEvents: lastPrimary.result.toolEvents,
      });
      if (!verifyCheck.run && verifyCtx.editedTargets.size === 0) {
        console.log(`[auto-verify] skipped for thread ${threadId}: no git change or file-edit tool`);
        return;
      }

      const seenEditedTargets = verifyCtx.editedTargets;
      for (let round = 1; round <= maxRounds; round++) {
        if (ctrl.signal.aborted) break;

        this.emit(threadId, { type: "run_state", threadId, running: true, round, stage: "verifier" });
        const verifyPrompt = await this.buildVerifyPrompt(
          effectiveCwd,
          verifyRequestText(verifyCtx.prompts),
          lastPrimary.turn.response,
          round,
          Boolean(currentThread.allow_tests),
          {
            beforeHeadSha: beforeGit?.headSha || undefined,
            editedTargets: [...seenEditedTargets],
          }
        );
        const reviewed = currentThread;
        const verified = await this.beside(threadId, ctrl, () =>
          this.executeAgentTurn({
            thread: reviewed,
            cwd: effectiveCwd,
            role: "verifier",
            prompt: verifyPrompt,
            round,
            signal: ctrl.signal,
          })
        );
        if (!verified) break;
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
        lastResult = lastPrimary;
        currentThread = lastPrimary.thread;
        for (const t of extractEditedTargetsFromTools(lastPrimary.result.toolEvents)) {
          seenEditedTargets.add(t);
        }

        // Steered during the revise turn: the new run continues, so this one must not start another review.
        if (this.activeControllers.get(threadId) !== ctrl) return;
        if (lastPrimary.result.isError || lastPrimary.result.aborted) {
          break;
        }
      }
    } finally {
      this.db.resume.end(userTurn.id);
      if (this.activeControllers.get(threadId) === ctrl) {
        this.activeControllers.delete(threadId);
        this.db.resume.settle(threadId, ctrl.signal.aborted);
        this.emit(threadId, { type: "run_state", threadId, running: false });
        this.onRunFinished(threadId, ctrl);
      } else {
        // Superseded by a steer/interrupt run; that run reports instead.
        this.onRunSuperseded(threadId, ctrl, lastResult?.turn ?? null, lastResult?.result);
      }
    }
    })();
    return this.trackRun(threadId, runPromise);
  }

  /** Handoff and retry skip sendUserMessage, so they need the same checks and must be tracked for abortAndWait. */
  private assertIdle(threadId: string) {
    if (this.activeControllers.has(threadId)) throw new Error("이미 실행 중인 작업이 있습니다.");
    if (this.extraBusyCheck?.(threadId)) throw new Error("세션을 압축하는 중입니다. 끝난 뒤 다시 시도해 주세요.");
  }

  async handoffTurn(
    threadId: string,
    fromTurnId: string,
    target: "primary" | "verifier",
    note?: string
  ): Promise<void> {
    this.assertIdle(threadId);
    return this.trackRun(threadId, this.runHandoff(threadId, fromTurnId, target, note));
  }

  private async runHandoff(
    threadId: string,
    fromTurnId: string,
    target: "primary" | "verifier",
    note?: string
  ): Promise<void> {
    const thread = this.db.getThread(threadId);
    if (!thread) throw new Error("스레드를 찾을 수 없습니다.");
    const project = this.db.getProject(thread.project_id);
    if (!project) throw new Error("프로젝트를 찾을 수 없습니다.");
    const fromTurn = this.db.getTurn(fromTurnId);
    if (!fromTurn) throw new Error("기준 턴을 찾을 수 없습니다.");

    const ctrl = new AbortController();
    this.activeControllers.set(threadId, ctrl);
    this.runOrigins.set(ctrl, "user");
    // The user chose what is done next. A review leaves the work as it lies.
    if (target === "primary") this.db.resume.drop(threadId);
    this.emit(threadId, { type: "run_state", threadId, running: true, stage: target });

    try {
      await this.db.resume.leftoverGone(threadId);
      const effectiveCwd = await this.prepareRunCwd(threadId);
      let prompt: string;
      if (target === "verifier") {
        let fromTools: ToolEventItem[] | undefined;
        try {
          fromTools = JSON.parse(fromTurn.tool_events_json || "[]") as ToolEventItem[];
        } catch {
          fromTools = undefined;
        }
        const base = await this.buildVerifyPrompt(
          effectiveCwd,
          fromTurn.prompt || "(수동 핸드오프)",
          fromTurn.response,
          (fromTurn.round || 0) + 1,
          Boolean(thread.allow_tests),
          { editedTargets: extractEditedTargetsFromTools(fromTools) }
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

      const work = () =>
        this.executeAgentTurn({
          thread,
          cwd: effectiveCwd,
          role: target,
          prompt,
          round: (fromTurn.round || 0) + 1,
          signal: ctrl.signal,
        });
      const res = await (target === "verifier" ? this.beside(threadId, ctrl, work) : work());
      if (!res) return;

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
    this.assertIdle(threadId);
    return this.trackRun(threadId, this.runRetry(threadId, turnId));
  }

  private async runRetry(threadId: string, turnId: string): Promise<void> {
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
    // The user chose to have it done anew.
    this.db.resume.drop(threadId);
    this.emit(threadId, { type: "run_state", threadId, running: true, stage: turn.role });
    try {
      await this.db.resume.leftoverGone(threadId);
      const cwd = await this.prepareRunCwd(threadId);
      const again = this.db.getThread(threadId) ?? thread;
      const work = () => {
        // A question or the user's words to the second agent: it reads them with the talk around them, as the first time.
        if (turn.role === "verifier" && turn.round === 0) {
          const asked = turn.asked_by ? { by: turn.asked_by, at: turn.asked_at ?? 0 } : undefined;
          return this.partnerTurn(again, turn.prompt, asked ? { from: "main", provider: again.primary_provider } : { from: "user" }, ctrl, { cwd, asked });
        }
        return this.executeAgentTurn({ thread: again, cwd, role: turn.role as "primary" | "verifier", prompt: turn.prompt, round: turn.round, signal: ctrl.signal });
      };
      await (turn.role === "verifier" ? this.beside(threadId, ctrl, work) : work());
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
