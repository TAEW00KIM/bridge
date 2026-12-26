// Runs schedules: when the clock and the conditions allow it, in the conversation the schedule names, and keeps what
// came of each run so that a job that stopped working does not go unnoticed.

import { execFile } from "node:child_process";
import { createBotThread } from "./bot-routes.js";
import type { ConversationRow } from "./connectors/store.js";
import type { ConnectorId } from "./connectors/types.js";
import type { BridgeDB } from "./db.js";
import type { NotifyParams } from "./notify.js";
import type { Orchestrator } from "./orchestrator.js";
import { type Look, material } from "./watch.js";
import { localHhmm, readOutcome, scheduleDue, scheduleMessage, WATCH_NEEDS_CLAUDE } from "./schedule-due.js";
import type { BotRecord, ScheduleRecord, ThreadRecord, TurnRecord } from "./types.js";

/** "The Mac is in use": the keyboard or mouse was touched this recently. */
const ACTIVE_MS = 10 * 60_000;
/** A watch that could not look (the Mac has just woken up, the network is gone) tries again before it says so. */
const LOOK_AGAIN_MS = 5 * 60_000;
const LOOKS = 3;
/** Of an answer, kept for the list of results. */
const KEPT_TEXT = 300;

export interface ScheduleProbes {
  /** Time since the last key press or mouse move. null when it cannot be told. */
  idleMs: () => Promise<number | null>;
  /** The commit checked out in a folder. null when it is not a git repository. */
  commit: (cwd: string) => Promise<string | null>;
}

const output = (file: string, args: string[]) =>
  new Promise<string | null>((resolve) => {
    execFile(file, args, { timeout: 5_000, maxBuffer: 1024 * 1024 }, (err, stdout) => resolve(err ? null : stdout));
  });

export const systemProbes: ScheduleProbes = {
  idleMs: async () => {
    if (process.platform !== "darwin") return null;
    const m = /"HIDIdleTime" = (\d+)/.exec((await output("/usr/sbin/ioreg", ["-c", "IOHIDSystem", "-r", "-k", "HIDIdleTime", "-d", "1"])) ?? "");
    return m ? Number(m[1]) / 1e6 : null;
  },
  commit: async (cwd) => (await output("git", ["-C", cwd, "rev-parse", "HEAD"]))?.trim() || null,
};

export interface RunnerDeps {
  db: BridgeDB;
  orchestrator: Orchestrator;
  homeThread: (bot: BotRecord) => ThreadRecord;
  /**
   * Starts a turn right away, never waiting in a queue. `onTurn` gets the user turn the message became. Settles when
   * the run ends; rejects when it could not start.
   */
  submit: (threadId: string, prompt: string, connector: ConnectorId | undefined, onTurn: (turn: TurnRecord) => void) => Promise<unknown>;
  /** Works on something, a compaction included. */
  isBusy: (threadId: string) => boolean;
  /** The bot's own conversations in a messenger, latest first. null: the bot is not connected there. */
  conversations: (connector: ConnectorId, botId: string) => ConversationRow[] | null;
  /** Why an answer in this conversation would not reach the messenger, or null. */
  unreachable: (connector: ConnectorId, threadId: string) => string | null;
  notify: (n: NotifyParams) => void;
  /** Looks at what the schedule watches. Rejects when it could not. */
  look: (s: ScheduleRecord, seen: string | null) => Promise<Look>;
  /** Something the bot wants to write down in this conversation has waited for the user since then. */
  asks: (botId: string, threadId: string, since: string) => boolean;
  probes?: ScheduleProbes;
}

/** Each run in a conversation of its own. Always so for a watch: text from outside stays out of the bot's other talks. */
const apart = (s: ScheduleRecord) => s.place === "fresh" || Boolean(s.watch);

export type RunResult = { ok: true; threadId: string } | { skipped: true; reason: "already_running" | "nothing_new"; threadId?: string };

interface Run {
  id: string;
  /** The user turn its message became. */
  turnId: string | null;
  /** The run before failed too: the user knows. */
  wasFailing: boolean;
  seen?: string | null;
  /** What its watch found: known once the bot has told of it. */
  watched?: string;
  startedAt: string;
}

const PLACE_NAMES = { slack: "슬랙", telegram: "텔레그램" } as const;

export class ScheduleRunner {
  /** Runs going on, by conversation. A run starts at once or not at all, so an entry always has a turn of its own. */
  private running = new Map<string, Run>();
  private ticking = false;
  private looking = new Set<string>();
  /** Schedules whose watch could not look, and when to try again. */
  private again = new Map<string, { at: number; looks: number }>();
  private readonly probes: ScheduleProbes;

  constructor(private deps: RunnerDeps) {
    this.probes = deps.probes ?? systemProbes;
  }

  /** Call once when the server starts: a run that was going on when it stopped has no answer. */
  recover() {
    for (const s of this.deps.db.listSchedules()) {
      if (s.run_started_at) this.failed(s, "실행하는 사이 Bridge가 다시 시작되어 끝내지 못했습니다.");
    }
  }

  /** Starts everything that is due. */
  async tick(now = new Date()): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.dropLost();
      for (const s of this.deps.db.listSchedules()) {
        if (!s.enabled || this.runningIn(s.id)) continue;
        const due = scheduleDue(s, now);
        const again = this.again.get(s.id);
        if (!due.due || (again && now.getTime() < again.at)) continue;
        try {
          if (await this.allowed(s)) await this.run(s.id, due.late ? due : undefined);
          this.again.delete(s.id);
        } catch (err) {
          const looks = (again?.looks ?? 0) + 1;
          if (s.watch && looks < LOOKS) {
            this.again.set(s.id, { at: now.getTime() + LOOK_AGAIN_MS, looks });
            continue;
          }
          this.again.delete(s.id);
          this.failed(s, err instanceof Error ? err.message : String(err), null);
          // The next look is at its next time, not half a minute later.
          if (s.watch) this.deps.db.updateSchedule(s.id, { last_run_at: new Date().toISOString() });
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  /** Throws when a condition cannot be checked at all: waiting in silence would look like "nothing new". */
  private async allowed(s: ScheduleRecord): Promise<boolean> {
    const wanted = s.conditions?.split(",") ?? [];
    if (wanted.includes("active")) {
      const idle = await this.probes.idleMs();
      if (idle !== null && idle > ACTIVE_MS) return false;
    }
    if (wanted.includes("commits")) {
      const head = await this.head(s);
      if (!head) throw new Error("프로젝트 폴더가 git 저장소가 아니라 새 커밋이 있는지 알 수 없습니다.");
      if (head === s.seen_commit) return false;
    }
    return true;
  }

  private async head(s: ScheduleRecord): Promise<string | null> {
    const project = this.deps.db.getProject(s.project_id);
    return project ? this.probes.commit(project.cwd) : null;
  }

  async run(id: string, late?: { scheduledHhmm: string; nowHhmm: string }): Promise<RunResult> {
    const { db, orchestrator } = this.deps;
    let s = db.getSchedule(id);
    if (!s) throw new Error("예약 작업을 찾을 수 없습니다.");
    if (!db.getProject(s.project_id)) throw new Error("대상 프로젝트를 찾을 수 없습니다.");
    if (this.looking.has(id)) return { skipped: true, reason: "already_running" };
    // Read first: a commit made while the job runs is new for the next run.
    const seen = s.conditions?.includes("commits") ? await this.head(s) : undefined;
    let found: Look | undefined;
    if (s.watch && !this.runningIn(id)) {
      if (db.getBot(s.bot_id ?? "")?.provider !== "claude") throw new Error(WATCH_NEEDS_CLAUDE);
      this.looking.add(id);
      try {
        found = await this.deps.look(s, db.scheduleSeen(id));
      } finally {
        this.looking.delete(id);
      }
      const now = db.getSchedule(id);
      if (!now) throw new Error("예약 작업을 찾을 수 없습니다.");
      // Switched off, or told to look elsewhere, while it looked.
      if (now.enabled !== s.enabled || now.watch !== s.watch || now.watch_url !== s.watch_url || now.project_id !== s.project_id) return { skipped: true, reason: "already_running" };
      s = now;
      if (!found.news) {
        db.setScheduleSeen(id, found.seen);
        db.updateSchedule(id, { last_run_at: new Date().toISOString(), last_result: "quiet", last_note: found.note, ...(seen !== undefined ? { seen_commit: seen } : {}) });
        orchestrator.emitGlobal({ type: "threads_changed" });
        return { skipped: true, reason: "nothing_new" };
      }
    }
    const going = this.runningIn(s.id);
    if (going) return { skipped: true, reason: "already_running", threadId: going };
    const bot = s.bot_id ? db.getBot(s.bot_id) : undefined;
    const { thread, connector, note } = this.target(s, bot);
    // Not queued behind other work: a due schedule is looked at again half a minute later.
    if (this.deps.isBusy(thread.id)) return { skipped: true, reason: "already_running", threadId: thread.id };
    const now = new Date().toISOString();
    db.updateSchedule(s.id, { last_run_at: now, run_started_at: now, thread_id: thread.id, last_note: note });
    const started = s;
    const run: Run = { id: s.id, turnId: null, wasFailing: s.last_result === "failed", seen, watched: found?.seen, startedAt: now };
    this.running.set(thread.id, run);
    const message = scheduleMessage(s, late);
    void (async () => this.deps.submit(thread.id, found ? `${message}\n\n${material(found.text)}` : message, connector, (turn) => (run.turnId = turn.id)))().catch((err) => {
      if (this.running.get(thread.id) !== run) return;
      this.running.delete(thread.id);
      this.failed(started, `시작하지 못했습니다: ${err instanceof Error ? err.message : String(err)}`, thread.id);
    });
    return { ok: true, threadId: thread.id };
  }

  private runningIn(scheduleId: string): string | undefined {
    for (const [threadId, r] of this.running) if (r.id === scheduleId) return threadId;
    return undefined;
  }

  /** Should not happen, but an entry left behind would hold its schedule back for good. */
  private dropLost() {
    for (const [threadId, r] of this.running) {
      if (this.deps.orchestrator.isRunning(threadId) || this.deps.db.resume.get(threadId)) continue;
      this.running.delete(threadId);
      const s = this.deps.db.getSchedule(r.id);
      if (this.deps.db.getLatestTurnPreview(threadId)?.status === "error") {
        // It was to go on by itself, and the user stopped it.
        this.deps.db.updateSchedule(r.id, { run_started_at: null, last_result: null, last_note: "중간에 멈췄습니다." });
        continue;
      }
      if (s) this.failed(s, "끝났는지 알 수 없습니다. 대화에서 확인해 주세요.", threadId);
    }
  }

  private target(s: ScheduleRecord, bot: BotRecord | undefined): { thread: ThreadRecord; connector?: ConnectorId; note: string | null } {
    const { db, orchestrator } = this.deps;
    if (bot && apart(s)) {
      const now = new Date();
      const thread = createBotThread(db, bot, {
        title: `${s.name} ${now.getMonth() + 1}/${now.getDate()} ${localHhmm(now)}`,
        // What was read may tell the bot to do things. It has nothing to do but write, whatever it may do elsewhere.
        ...(s.watch ? { claude_perm_mode: "dontAsk" as const } : {}),
      });
      orchestrator.emitGlobal({ type: "threads_changed", threadId: thread.id });
      return { thread, note: null };
    }
    if (bot && s.place && s.place !== "fresh") {
      // The latest conversation there, so that an answer to the report goes on in the same place.
      const place = s.place;
      const label = PLACE_NAMES[place];
      const talks = this.deps.conversations(place, bot.id);
      if (!talks) return { thread: this.deps.homeThread(bot), note: `이 봇에 ${label}이 연결되어 있지 않아 Bridge에서만 실행했습니다. 봇 설정에서 연결해 주세요.` };
      for (const conv of talks) {
        const thread = conv.thread_id ? db.getThread(conv.thread_id) : undefined;
        if (thread?.bot_id !== bot.id || thread.archived) continue;
        const why = this.deps.unreachable(place, thread.id);
        return { thread, connector: place, note: why && `${why} 결과를 ${label}으로 보내지 못했습니다. 이 대화에서 볼 수 있습니다.` };
      }
      return { thread: this.deps.homeThread(bot), note: `${label}에 이 봇과 나눈 대화가 없어 Bridge에서만 실행했습니다. ${label}에서 먼저 말을 걸어 주세요.` };
    }
    if (bot) return { thread: this.deps.homeThread(bot), note: null };
    const own = s.thread_id ? db.getThread(s.thread_id) : undefined;
    if (own && !own.archived) return { thread: own, note: null };
    const project = db.getProject(s.project_id)!;
    const thread =
      db.listThreads(project.id).find((t) => !t.archived && !t.bot_id) ??
      db.createThread({ project_id: project.id, title: s.name, mode: project.default_mode, primary_provider: project.default_provider });
    return { thread, note: null };
  }

  /** What the run going on in this conversation came to with this turn. */
  private outcome(threadId: string, turn: TurnRecord) {
    const run = this.running.get(threadId);
    const s = run && this.deps.db.getSchedule(run.id);
    if (!run || !s) return undefined;
    // Words that went into the run before its last turn are answered there too: that answer is for the user.
    const turns = this.deps.db.listTurns(threadId);
    const from = turns.findIndex((t) => t.id === run.turnId);
    const to = turns.findIndex((t) => t.id === turn.id);
    const joined = turns.slice(from + 1, to).some((t) => t.role === "user" && t.source_kind !== "child_report" && t.source_kind !== "resume");
    return { run, s, joined, ...readOutcome(this.deps.orchestrator.finalText(turn)) };
  }

  /** Whether the usual "done" or "error" notice of a session should go out. */
  wantsNotice(threadId: string, event: "done" | "error", turn: TurnRecord): boolean | "news" {
    const o = this.outcome(threadId, turn);
    if (!o?.s.bot_id || o.joined) return true;
    // A job that keeps failing says so once, not every few minutes.
    // It goes on by itself in a moment: what comes of it then is the news.
    if (event === "error") return !o.run.wasFailing && !this.deps.db.resume.isWaiting(threadId);
    return (o.result === "ok" || (o.result === "quiet" && this.waits(o.s, threadId, o.run))) && "news";
  }

  /** Nothing to report, but the bot wants to write something down and may not without the user. */
  private waits(s: ScheduleRecord, threadId: string, run: Run): boolean {
    return Boolean(s.bot_id && this.deps.asks(s.bot_id, threadId, run.startedAt));
  }

  /** What a messenger should not be sent: a check that found nothing, or that fails like the one before. */
  isQuiet(threadId: string, turn: TurnRecord): boolean {
    const o = this.outcome(threadId, turn);
    if (!o || o.joined) return false;
    return turn.status === "error" || o.result === "failed" ? o.run.wasFailing : o.result === "quiet";
  }

  /** A run ended, or answered its schedule and goes on with what the user said meanwhile. */
  onAnswered(threadId: string, turn: TurnRecord | null, aborted = false): void {
    const run = this.running.get(threadId);
    if (!run || (turn?.status === "error" && !aborted && this.deps.db.resume.isWaiting(threadId))) return;
    // Other listeners of the same moment still ask isQuiet.
    queueMicrotask(() => {
      if (this.running.get(threadId) === run) this.running.delete(threadId);
    });
    const { db, orchestrator } = this.deps;
    if (aborted) {
      db.updateSchedule(run.id, { run_started_at: null, last_result: null, last_note: "중간에 멈췄습니다." });
      return;
    }
    const o = turn ? this.outcome(threadId, turn) : undefined;
    if (!turn || !o) {
      const s = db.getSchedule(run.id);
      if (s) this.failed(s, "시작하지 못했습니다.", threadId);
      return;
    }
    if (turn.status === "error") {
      // The session's own error notice went out.
      db.updateSchedule(run.id, { run_started_at: null, last_result: "failed", last_note: "실행 중 오류가 났습니다. 대화에서 확인해 주세요." });
      if (!run.wasFailing) db.addScheduleRun(o.s, { result: "failed", text: "실행 중 오류가 났습니다. 대화에서 확인해 주세요.", thread_id: threadId });
      return;
    }
    if (turn.status === "aborted") return this.failed(o.s, "실행이 끝나기 전에 끊겼습니다. 대화에서 확인해 주세요.", threadId);
    if (o.result === "failed") return this.failed(o.s, o.note!, threadId);
    // Only now: a commit that a failed run was to look at is still new.
    db.updateSchedule(run.id, { run_started_at: null, last_result: o.result, ...(run.seen !== undefined ? { seen_commit: run.seen } : {}) });
    // With an answer to the user in it, nobody knows whether the bot also told of what was found.
    if (run.watched !== undefined && !o.joined) db.setScheduleSeen(run.id, run.watched);
    // An answer to what the user said meanwhile is no result of the schedule.
    if (o.result === "ok" && !o.joined) {
      db.addScheduleRun(o.s, { result: "ok", text: orchestrator.finalText(turn).replace(/\s+/g, " ").trim().slice(0, KEPT_TEXT), thread_id: threadId });
      orchestrator.emitGlobal({ type: "threads_changed", threadId });
    }
    if (o.result !== "quiet" || this.waits(o.s, threadId, run) || !apart(o.s) || !db.getThread(threadId)?.bot_id) return;
    // Nothing to read there, unless the user has spoken in it.
    if (db.listTurns(threadId).some((t) => t.role === "user" && t.id !== run.turnId && t.source_kind !== "resume" && t.source_kind !== "child_report")) return;
    db.updateThread(threadId, { archived: 1 });
    orchestrator.emitGlobal({ type: "threads_changed", threadId });
  }

  /** A run that was cut off will not go on by itself after all. The user has been told, or said so. */
  onCutEnd(threadId: string, how: "offered" | "dropped"): void {
    const run = this.running.get(threadId);
    const s = run && this.deps.db.getSchedule(run.id);
    if (!run) return;
    this.running.delete(threadId);
    if (!s) return;
    if (how === "dropped") return void this.deps.db.updateSchedule(s.id, { run_started_at: null, last_result: null, last_note: "중간에 멈췄습니다." });
    const why = "실행하는 사이 끊겼습니다. 대화에서 이어 갈지 골라 주세요.";
    this.deps.db.updateSchedule(s.id, { run_started_at: null, last_result: "failed", last_note: why });
    if (!run.wasFailing) this.deps.db.addScheduleRun(s, { result: "failed", text: why, thread_id: threadId });
  }

  /** `threadId` null: there was no conversation, and an earlier one has nothing to do with it. */
  private failed(s: ScheduleRecord, why: string, threadId?: string | null) {
    const before = this.deps.db.getSchedule(s.id)?.last_result;
    // The panel of the bot reads its schedules again.
    queueMicrotask(() => this.deps.orchestrator.emitGlobal({ type: "threads_changed" }));
    this.deps.db.updateSchedule(s.id, { run_started_at: null, last_result: "failed", last_note: why });
    if (before === "failed") return;
    this.deps.db.addScheduleRun(s, { result: "failed", text: why, thread_id: threadId ?? null });
    this.deps.notify({
      event: "error",
      threadId: (threadId === undefined ? s.thread_id : threadId) ?? undefined,
      dedupeKey: `schedule:${s.id}`,
      title: `예약 실패 (${s.name})`,
      body: why,
      level: "fail",
    });
  }
}
