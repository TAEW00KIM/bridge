// Runs that were cut off: by a restart of the app, a lost connection, a usage limit or a CLI that died.
//
// The danger is doing something twice. A CLI killed in the middle of a command runs that command again when its session
// is resumed, and nobody can tell whether the first one got through. So every tool is written down when it starts and
// when it ends. A run goes on by itself only when nothing was under way that may have changed something. Otherwise the
// user decides, and the agent is told to look first.
//
// What the user stopped is never picked up again.

import { execFile } from "node:child_process";
import type { DatabaseSync } from "node:sqlite";
import { mayHaveSideEffects } from "./fallback.js";
import type { ToolEventItem } from "./types.js";
import type { UsageLimitsReport } from "./usage-limits.js";

export type CutReason = "restart" | "network" | "limit" | "exit";

/** Written while an agent's turn runs, gone when it ends. What is left at the next start was cut off. */
export interface RunProgress {
  turn_id: string;
  thread_id: string;
  role: string;
  origin: string;
  prompt: string;
  /** The process of the CLI, when it works for this session alone. */
  pid: number | null;
  /** Anything came from the agent: it has read the message. */
  read: number;
  /** Tools that started, in all. */
  tools: number;
  /** JSON: those that have not ended. */
  open_tools: string;
  /** An approval or a question was open. */
  waiting: number;
  updated_at: number;
}

export interface Interruption {
  thread_id: string;
  turn_id: string;
  reason: CutReason;
  /** waiting: goes on by itself. offered: the user decides. running: it goes on right now. The session takes nothing but the user's own messages in the first two. */
  state: "waiting" | "offered" | "running";
  /** Why it is up to the user. "limit" while waiting: when the limit ends is still to be looked up. */
  why: "tool" | "approval" | "again" | "old" | "limit" | "off" | "no-session" | "";
  /** The command or edit that was under way. */
  tool: string;
  /** The message, when the agent may not have read it. */
  unread: string;
  origin: string;
  /** Times it went on by itself in a row. */
  attempts: number;
  due_at: number;
  pid: number | null;
  created_at: number;
}

/** What the window gets. */
export type InterruptionView = Pick<Interruption, "turn_id" | "reason" | "state" | "why" | "tool" | "due_at">;

export const MAX_IN_A_ROW = 2;
const HOUR = 3_600_000;
/** The session's cache and what the agent knew of the files are long gone by then, and so may be the wish. */
const TOO_OLD_MS = 6 * HOUR;
/** Time for the window to come up, and for a user who sees it to say no. */
const RESTART_DELAY_MS = 4_000;
const NETWORK_DELAY_MS = [30_000, 180_000];
/** Tests do not wait as long. */
const delayOf = (ms: number) => Math.min(ms, Number(process.env.BRIDGE_RESUME_DELAY_MS) || ms);
const LIMIT_EXTRA_MS = 60_000;
/** How long the process of a run may outlive the server that started it. */
const ORPHAN_MS = 10 * 60_000;

const NETWORK =
  /ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EPIPE|socket hang up|fetch failed|network (?:error|is unreachable)|connection (?:error|closed|reset|refused|lost)|unable to connect|\binternet\b|too many requests|\bcapacity\b|temporarily unavailable|API Error:? *(?:5\d\d|Connection)|\b(?:502|503|504|529)\b|overloaded/i;
const LIMIT = /usage[\s_-]?limit|hit your limit|limit reached|rate[\s_-]?limit|\b429\b|quota[\s_-]?exceeded|resource[\s_-]?exhausted|한도\s*(?:초과|소진)|사용량\s*한도/i;
const EXIT = /exited with code|exit code|종료 코드|프로세스 종료됨|signal SIG/i;

/** Which of the known ways to end a run this was. null: its own error, which going on would only repeat. */
export function cutReasonOf(message: string): CutReason | null {
  if (LIMIT.test(message)) return "limit";
  if (NETWORK.test(message)) return "network";
  if (EXIT.test(message)) return "exit";
  return null;
}

/** When the limit that is used up starts anew, or null when nobody knows. */
export function limitResetAt(provider: string, limits: UsageLimitsReport | null | undefined, now: number): number | null {
  const own = provider === "claude" ? limits?.claude : provider === "agy" ? limits?.agy : undefined;
  const full = [own?.fiveHour, own?.weekly].filter((w) => w && w.remainingPct <= 2 && w.resetsAt).map((w) => Date.parse(w!.resetsAt!));
  const at = full.length > 0 ? Math.max(...full) : NaN;
  return Number.isFinite(at) && at > now ? at + LIMIT_EXTRA_MS : null;
}

/** After an error of a limit, with the limits just read: when to go on, or null when only the user can say. */
export function afterLimit(provider: string, limits: UsageLimitsReport | null, now: number): number | null {
  const own = provider === "claude" ? limits?.claude : provider === "agy" ? limits?.agy : undefined;
  if (own?.status !== "ok") return null;
  const at = limitResetAt(provider, limits, now);
  if (at !== null) return at;
  // Plenty left: too many requests at once, which passes.
  return [own.fiveHour, own.weekly].some((w) => w && w.remainingPct <= 2) ? null : now;
}

export interface CutFacts {
  reason: CutReason;
  /** Tools under way at the cut. */
  open: Array<Pick<ToolEventItem, "name" | "summary">>;
  tools: number;
  waitedForUser: boolean;
  hasSession: boolean;
  /** Times it already went on by itself in a row. */
  attempts: number;
  cutAt: number;
  now: number;
  enabled: boolean;
  /** For a limit. */
  resetAt: number | null;
}

/** Whether it may go on by itself, and when. */
export function decide(f: CutFacts): Pick<Interruption, "state" | "why" | "tool" | "due_at"> {
  const risky = f.open.filter((t) => mayHaveSideEffects([t as ToolEventItem]));
  const tool = risky.map((t) => t.summary || t.name).join(", ").slice(0, 300);
  const ask = (why: Interruption["why"]) => ({ state: "offered" as const, why, tool, due_at: 0 });
  // An open approval belongs to a tool that has not run: say so instead of naming the tool.
  if (f.waitedForUser) return { ...ask("approval"), tool: "" };
  if (risky.length > 0) return ask("tool");
  // Without its session the agent knows nothing of what it did.
  if (!f.hasSession && f.tools > 0) return ask("no-session");
  if (!f.enabled) return ask("off");
  if (f.attempts >= MAX_IN_A_ROW) return ask("again");
  if (f.now - f.cutAt > TOO_OLD_MS) return ask("old");
  const delay = f.reason === "network" ? NETWORK_DELAY_MS[Math.min(f.attempts, NETWORK_DELAY_MS.length - 1)] : RESTART_DELAY_MS;
  if (f.reason !== "limit") return { state: "waiting", why: "", tool: "", due_at: f.now + delayOf(delay) };
  if (f.resetAt === null) return { state: "waiting", why: "limit", tool: "", due_at: f.now + delayOf(delay) };
  // A weekly limit: days later the user may want something else.
  return f.resetAt - f.now > TOO_OLD_MS ? { ...ask("limit"), due_at: f.resetAt } : { state: "waiting", why: "", tool: "", due_at: f.resetAt };
}

const CAUSE: Record<CutReason, string> = {
  restart: "Bridge가 다시 시작되면서",
  network: "연결이 끊겨",
  limit: "사용량 한도에 걸려",
  exit: "실행하던 프로그램이 꺼져",
};

/** What the agent is told when it goes on. */
export function resumePrompt(i: Pick<Interruption, "reason" | "tool" | "why" | "unread">): string {
  return [
    `[이어 하기] 앞의 작업이 끝나기 전에 ${CAUSE[i.reason]} 멈췄습니다. Bridge가 보내는 안내이며 새로운 요청이 아닙니다.`,
    "멈춘 곳부터 이어서 끝내 주세요. 이미 끝난 명령, 수정, 전송은 다시 하지 마세요. 어디까지 됐는지 확실하지 않으면 먼저 확인하세요(파일, git status, 실행 결과).",
    "뒤에서 돌리던 명령과 하위 에이전트는 함께 꺼졌습니다.",
    i.tool && `멈출 때 이 작업을 실행하고 있었습니다: ${i.tool}\n끝났는지 알 수 없습니다. 결과부터 확인하고, 두 번 하면 안 되는 일이면 다시 하지 말고 사용자에게 물어보세요.`,
    i.why === "approval" && "사용자의 허락이나 답을 기다리던 중이었습니다. 허락을 받은 것이 아니니 필요하면 다시 물어보세요.",
    i.unread && `멈추기 직전에 온 아래 메시지는 아직 읽지 못했을 수 있습니다. 읽지 못했다면 이것부터 하세요.\n\n${i.unread}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** What the agent is told when the user writes something else instead. "": it needs no telling. */
export function cutNote(i: Pick<Interruption, "reason" | "tool" | "unread">): string {
  if (!i.tool && !i.unread) return "";
  return [
    `[Bridge 안내] 앞의 작업은 끝나기 전에 ${CAUSE[i.reason]} 멈췄습니다. 아래 사용자의 새 메시지를 따르세요.`,
    i.tool && `멈출 때 이 작업을 실행하고 있었고, 끝났는지 알 수 없습니다: ${i.tool}\n다시 하기 전에 결과부터 확인하세요.`,
    i.unread && `멈추기 직전에 온 아래 메시지는 읽지 못했을 수 있습니다.\n\n${i.unread}`,
    "사용자의 새 메시지:\n\n",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The process that a cut run left behind still runs the session: two at once would do the work twice. */
export function agentAlive(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("/bin/ps", ["-p", String(pid), "-o", "command="], { timeout: 5_000 }, (err, out) => {
      if (err && typeof (err as { code?: unknown }).code !== "number") return resolve(true);
      resolve(/claude|codex|agy/i.test(out));
    });
  });
}

const exists = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Claude goes on by itself to the end of its turn when only the server dies. Ends such a process, for a user who wants
 * something else now. Only one that lost its parent: the number may belong to another program by now.
 */
export async function stopLeftover(pid: number): Promise<void> {
  if (!exists(pid)) return;
  const row = await new Promise<string>((resolve) => execFile("/bin/ps", ["-p", String(pid), "-o", "ppid=,command="], { timeout: 5_000 }, (_err, out) => resolve(String(out ?? "").trim())));
  if (!/^1\s/.test(row) || !/claude|codex|agy/i.test(row)) return;
  const end = (signal: NodeJS.Signals) => {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, signal);
        return;
      } catch {
        // not the head of a group, or gone
      }
    }
  };
  end("SIGTERM");
  for (let i = 0; i < 30 && exists(pid); i++) await new Promise((r) => setTimeout(r, 100));
  if (exists(pid)) end("SIGKILL");
}

function openTools(r: RunProgress): CutFacts["open"] {
  try {
    return JSON.parse(r.open_tools) as CutFacts["open"];
  } catch {
    return [{ name: "?", summary: "알 수 없는 작업" }];
  }
}

export interface ResumeDeps {
  enabled: () => boolean;
  /** Exists and is not archived. `hasSession`: the agent can pick up its own conversation. */
  thread: (id: string) => { hasSession: boolean; provider: string } | null;
  isBusy: (threadId: string) => boolean;
  limits: () => UsageLimitsReport | null;
  /** Asks the providers again. */
  freshLimits: (provider: string) => Promise<UsageLimitsReport | null>;
  /** Starts the run. False when it could not. */
  start: (threadId: string, prompt: string, i: Interruption) => boolean;
  onChange: (threadId: string) => void;
  /** It is up to the user now. */
  onOffered: (i: Interruption) => void;
  alive?: (pid: number) => Promise<boolean>;
  now?: () => number;
}

export class ResumeStore {
  private timer: NodeJS.Timeout | null = null;
  private checking = false;
  private deps: ResumeDeps | null = null;
  /** Processes of cut runs that are being ended. */
  private ending = new Map<string, Promise<void>>();
  /** The server is ending: what is written down now is what the next start reads. */
  closing = false;

  constructor(private db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS run_progress (
        turn_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        origin TEXT NOT NULL,
        prompt TEXT NOT NULL,
        pid INTEGER,
        read INTEGER NOT NULL DEFAULT 0,
        tools INTEGER NOT NULL DEFAULT 0,
        open_tools TEXT NOT NULL DEFAULT '[]',
        waiting INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS interruptions (
        thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        state TEXT NOT NULL,
        why TEXT NOT NULL DEFAULT '',
        tool TEXT NOT NULL DEFAULT '',
        unread TEXT NOT NULL DEFAULT '',
        origin TEXT NOT NULL DEFAULT 'user',
        attempts INTEGER NOT NULL DEFAULT 0,
        due_at INTEGER NOT NULL DEFAULT 0,
        pid INTEGER,
        created_at INTEGER NOT NULL
      );
    `);
  }

  private now(): number {
    return this.deps?.now?.() ?? Date.now();
  }

  /* ---------- while a turn runs ---------- */

  begin(p: { turnId: string; threadId: string; role: string; origin: string; prompt: string }): void {
    this.db
      .prepare("INSERT OR REPLACE INTO run_progress (turn_id, thread_id, role, origin, prompt, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(p.turnId, p.threadId, p.role, p.origin, p.prompt, this.now());
  }

  /** The process that has the message now. */
  setPid(turnId: string, pid: number | undefined): void {
    if (pid && !this.closing) this.db.prepare("UPDATE run_progress SET pid = ? WHERE turn_id = ?").run(pid, turnId);
  }

  /** The agent said something, or a tool started or ended. */
  note(turnId: string, tools: ToolEventItem[]): void {
    if (this.closing) return;
    const open = tools.filter((t) => t.status === "running").map((t) => ({ name: t.name, summary: (t.summary || "").slice(0, 300) }));
    this.db
      .prepare("UPDATE run_progress SET read = 1, tools = ?, open_tools = ?, updated_at = ? WHERE turn_id = ?")
      .run(tools.length, JSON.stringify(open), this.now(), turnId);
  }

  setWaiting(turnId: string, waiting: boolean): void {
    if (!this.closing) this.db.prepare("UPDATE run_progress SET waiting = ?, updated_at = ? WHERE turn_id = ?").run(waiting ? 1 : 0, this.now(), turnId);
  }

  progress(turnId: string): RunProgress | undefined {
    return this.db.prepare("SELECT * FROM run_progress WHERE turn_id = ?").get(turnId) as unknown as RunProgress | undefined;
  }

  end(turnId: string): void {
    if (!this.closing) this.db.prepare("DELETE FROM run_progress WHERE turn_id = ?").run(turnId);
  }

  /** The user stopped it, or wants something else now: nothing of it goes on, not even after a crash this very moment. */
  forget(threadId: string): void {
    if (this.closing) return;
    this.db.prepare("DELETE FROM run_progress WHERE thread_id = ?").run(threadId);
    this.drop(threadId);
  }

  /* ---------- what was cut ---------- */

  get(threadId: string): Interruption | null {
    return (this.db.prepare("SELECT * FROM interruptions WHERE thread_id = ?").get(threadId) as unknown as Interruption | undefined) ?? null;
  }

  view(threadId: string): InterruptionView | null {
    const i = this.get(threadId);
    if (!i || i.state === "running") return null;
    const { turn_id, reason, state, why, tool, due_at } = i;
    return { turn_id, reason, state, why, tool, due_at };
  }

  /** It will go on by itself: whoever waits for this session's outcome gets it then. */
  isWaiting(threadId: string): boolean {
    return this.get(threadId)?.state === "waiting";
  }

  /** Work lies here that comes first, or that the user has yet to decide about: nobody else's message may start a run. */
  isOpen(threadId: string): boolean {
    const state = this.get(threadId)?.state;
    return state === "waiting" || state === "offered";
  }

  /** A new run of this session waits for this: two at once would do the work twice. */
  async leftoverGone(threadId: string): Promise<void> {
    await this.ending.get(threadId);
  }

  private endLeftover(i: Interruption): void {
    if (!i.pid || this.closing) return;
    const job = stopLeftover(i.pid).finally(() => {
      if (this.ending.get(i.thread_id) === job) this.ending.delete(i.thread_id);
    });
    this.ending.set(i.thread_id, job);
  }

  drop(threadId: string): boolean {
    const i = this.get(threadId);
    if (i && i.state !== "running") this.endLeftover(i);
    const gone = this.db.prepare("DELETE FROM interruptions WHERE thread_id = ?").run(threadId).changes > 0;
    if (gone) this.deps?.onChange(threadId);
    return gone;
  }

  /**
   * `rows`: what was written down about the runs of one session, oldest first (a message sent into a run has its own).
   * `planned`: stopped by Bridge itself for a new version, which is no failure.
   */
  private cut(threadId: string, reason: CutReason, rows: RunProgress[], limits: UsageLimitsReport | null, planned = false): Interruption | null {
    const thread = this.deps?.thread(threadId);
    // A review cut short changes nothing: the work it looked at is done.
    const own = rows.filter((r) => r.role === "primary");
    if (!thread || own.length === 0) return null;
    const now = this.now();
    const prior = this.get(threadId);
    // Two runs of a session end with the same error when a message had been sent into the first: one cut, not two.
    const same = prior && prior.state !== "running" ? prior : null;
    // Going on was cut before the agent read what it had to check.
    const unwarned = prior?.state === "running" && prior.why !== "" && own.every((r) => !r.read) ? prior : null;
    const attempts = (prior?.attempts ?? 0) - (planned ? 1 : 0);
    const asked = same?.state === "offered" ? same : unwarned;
    const outcome = asked
      ? { state: "offered" as const, why: asked.why, tool: asked.tool, due_at: 0 }
      : decide({
          reason,
          open: own.flatMap((r) => openTools(r)),
          tools: own.reduce((n, r) => n + r.tools, 0),
          waitedForUser: own.some((r) => r.waiting === 1),
          hasSession: thread.hasSession,
          attempts,
          cutAt: Math.max(...own.map((r) => r.updated_at)),
          now,
          enabled: this.deps!.enabled(),
          resetAt: reason === "limit" ? limitResetAt(thread.provider, limits, now) : null,
        });
    const unread = [same?.unread, ...own.filter((r) => !r.read).map((r) => r.prompt)].filter((t): t is string => Boolean(t));
    const i: Interruption = {
      thread_id: threadId,
      turn_id: own[own.length - 1].turn_id,
      reason,
      ...outcome,
      unread: [...new Set(unread)].join("\n\n"),
      origin: same?.origin ?? own[0].origin,
      attempts,
      pid: own.map((r) => r.pid).filter(Boolean).at(-1) ?? null,
      created_at: now,
    };
    this.db
      .prepare(
        "INSERT OR REPLACE INTO interruptions (thread_id, turn_id, reason, state, why, tool, unread, origin, attempts, due_at, pid, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(i.thread_id, i.turn_id, i.reason, i.state, i.why, i.tool, i.unread, i.origin, i.attempts, i.due_at, i.pid, i.created_at);
    this.deps?.onChange(threadId);
    return i;
  }

  /**
   * A run ended with an error. Returns what becomes of it, or null when it is simply over. Call before end().
   * `requeued`: the message goes back to where it came from. `elsewhere`: another provider worked on it, so the
   * session knows nothing of that.
   */
  failed(turnId: string, message: string, how: { requeued?: boolean; elsewhere?: boolean } = {}): Interruption | null {
    const row = this.progress(turnId);
    if (!row) return null;
    const prior = this.get(row.thread_id);
    let reason = cutReasonOf(message);
    // It never got going (its arguments, the sign-in): once more would end the same way.
    if (reason === "exit" && !row.read) reason = null;
    if (prior && prior.state !== "running") reason ??= prior.reason;
    if (!reason) {
      // Its own error. What it was to go on with still lies there when the agent never got to it.
      if (prior && !row.read) this.set(row.thread_id, "offered", prior.why || "again");
      else this.drop(row.thread_id);
      return this.get(row.thread_id);
    }
    // Its process is gone, or it said itself that it stopped.
    const left: RunProgress = { ...row, pid: null, read: how.requeued ? 1 : how.elsewhere ? 0 : row.read };
    const i = this.cut(row.thread_id, reason, [left], this.deps?.limits() ?? null);
    if (i?.state === "waiting" && how.elsewhere && row.tools > 0) this.set(row.thread_id, "offered", "no-session");
    return this.get(row.thread_id);
  }

  /** The app is about to be replaced and this run was stopped for it, between two tools. */
  paused(turnIds: string[]): void {
    const rows = turnIds.map((id) => this.progress(id)).filter((r): r is RunProgress => Boolean(r));
    const i = rows.length > 0 ? this.cut(rows[0].thread_id, "restart", rows.map((r) => ({ ...r, pid: null })), null, true) : null;
    if (i?.state === "offered") this.deps?.onOffered(i);
  }

  /** The answer came: the next cut starts counting anew. */
  finished(threadId: string): void {
    if (!this.closing) this.drop(threadId);
  }

  /** A run is over. If it was to go on with something and neither finished nor failed, it never got to it. */
  settle(threadId: string, stopped: boolean): void {
    const i = this.closing ? null : this.get(threadId);
    if (i?.state !== "running") return;
    if (stopped) this.drop(threadId);
    else this.offer(threadId, i.why || "again");
  }

  /* ---------- going on ---------- */

  /** Once, when the server has started. */
  start(deps: ResumeDeps): void {
    this.deps = deps;
    // One that was going on again when the server ended is judged like any other, from what its run left behind.
    const rows = this.db.prepare("SELECT * FROM run_progress ORDER BY rowid ASC").all() as unknown as RunProgress[];
    this.db.exec("DELETE FROM run_progress");
    const byThread = new Map<string, RunProgress[]>();
    for (const r of rows) byThread.set(r.thread_id, [...(byThread.get(r.thread_id) ?? []), r]);
    for (const [threadId, own] of byThread) {
      try {
        const i = this.cut(threadId, "restart", own, null);
        if (i?.state === "offered") this.deps.onOffered(i);
      } catch (err) {
        console.warn(`[resume] ${threadId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    this.db.prepare("DELETE FROM interruptions WHERE state = 'running'").run();
    this.timer = setInterval(() => void this.tick(), delayOf(2_000));
    this.timer.unref?.();
  }

  stop(): void {
    this.closing = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Sets one aside while the app waits to be replaced. */
  hold: () => boolean = () => false;

  async tick(): Promise<void> {
    if (this.checking || this.closing || !this.deps || this.hold()) return;
    this.checking = true;
    try {
      if (!this.deps.enabled()) {
        // Turned off meanwhile: that is also about those that wait.
        for (const i of this.db.prepare("SELECT thread_id FROM interruptions WHERE state = 'waiting'").all() as Array<{ thread_id: string }>) this.offer(i.thread_id, "off");
        return;
      }
      const now = this.now();
      const due = this.db.prepare("SELECT * FROM interruptions WHERE state = 'waiting' AND due_at <= ? ORDER BY due_at ASC").all(now) as unknown as Interruption[];
      for (const i of due) {
        const provider = this.deps.thread(i.thread_id)?.provider;
        if (!provider) {
          this.drop(i.thread_id);
          continue;
        }
        if (this.deps.isBusy(i.thread_id)) continue;
        const alive = Boolean(i.pid) && (await (this.deps.alive ?? agentAlive)(i.pid!));
        const limits = !alive && i.why === "limit" ? await this.deps.freshLimits(provider).catch(() => null) : null;
        // Meanwhile the user may have written or taken it back, a compaction may have begun, the server may be ending.
        if (this.closing || this.hold()) return;
        const still = this.get(i.thread_id);
        if (still?.state !== "waiting" || still.turn_id !== i.turn_id || !this.deps.thread(i.thread_id) || this.deps.isBusy(i.thread_id)) continue;
        if (alive) {
          if (now - i.created_at > ORPHAN_MS) this.offer(i.thread_id, "tool");
          continue;
        }
        if (i.why === "limit") {
          const at = afterLimit(provider, limits, now);
          if (at === null || at - now > TOO_OLD_MS) {
            this.offer(i.thread_id, "limit", at ?? 0);
            continue;
          }
          this.set(i.thread_id, "waiting", "", at);
          if (at > now) continue;
          still.why = "";
        }
        this.go(still, still.attempts + 1);
        // One at a time: they all read their whole conversation anew.
        break;
      }
    } catch (err) {
      console.warn(`[resume] ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.checking = false;
    }
  }

  private set(threadId: string, state: "waiting" | "offered", why: Interruption["why"], dueAt = 0): void {
    this.db.prepare("UPDATE interruptions SET state = ?, why = ?, due_at = ? WHERE thread_id = ?").run(state, why, dueAt, threadId);
    this.deps?.onChange(threadId);
  }

  private offer(threadId: string, why: Interruption["why"], dueAt = 0): void {
    this.set(threadId, "offered", why, dueAt);
    const i = this.get(threadId);
    if (i) this.deps?.onOffered(i);
  }

  private go(i: Interruption, attempts: number): boolean {
    this.db.prepare("UPDATE interruptions SET state = 'running', attempts = ? WHERE thread_id = ?").run(attempts, i.thread_id);
    let started = false;
    try {
      started = this.deps!.start(i.thread_id, resumePrompt(i), i);
    } catch (err) {
      console.warn(`[resume] could not go on (${i.thread_id}): ${err instanceof Error ? err.message : String(err)}`);
    }
    if (started) this.deps!.onChange(i.thread_id);
    else this.offer(i.thread_id, "again");
    return started;
  }

  /** The user says go on. Counts anew: it is their decision. */
  resumeNow(threadId: string): "ok" | "gone" | "busy" {
    const i = this.get(threadId);
    if (!i || i.state === "running") return "gone";
    if (this.deps?.isBusy(threadId)) return "busy";
    if (this.hold()) {
      // The new version goes on with it, a moment from now.
      this.db.prepare("UPDATE interruptions SET state = 'waiting', attempts = -1, due_at = ? WHERE thread_id = ?").run(this.now(), threadId);
      this.deps?.onChange(threadId);
      return "ok";
    }
    if (i.pid && exists(i.pid) && this.now() - i.created_at <= ORPHAN_MS) {
      // The old process is still at it. Its command is better ended than cut: tick() goes on as soon as it is gone.
      this.db.prepare("UPDATE interruptions SET state = 'waiting', attempts = -1, due_at = 0 WHERE thread_id = ?").run(threadId);
      this.deps?.onChange(threadId);
      return "ok";
    }
    this.endLeftover(i);
    return this.go(i, 0) ? "ok" : "busy";
  }
}
