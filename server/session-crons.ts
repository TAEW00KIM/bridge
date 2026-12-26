// What a Claude session has scheduled for itself (CronCreate, ScheduleWakeup).
//
// Claude Code keeps these jobs in its own process, and Bridge closes a process that has nothing to do. So the jobs are
// written down here whenever a turn ends, and the process is opened again shortly before the next one is due. Nothing is
// sent to it: the CLI takes its jobs back with --resume and fires them itself, so a job cannot run twice.
//
// The CLI drops a one-time job whose time passed while it was not running, without a word. That is said here instead.

import type { DatabaseSync } from "node:sqlite";

export interface SessionCron {
  id: string;
  schedule: string;
  recurring: boolean;
  /** From ScheduleWakeup: the CLI does not take it back in a new process. */
  loop: boolean;
  prompt: string;
  /** With the CLI's own offset for this job. */
  next_fire_at: number;
  /** That time is over, and only the CLI can tell the next one. */
  stale?: boolean;
  /** Due and no longer on the CLI's list: it has just started, or the CLI dropped it. */
  gone?: boolean;
}

interface CronRow {
  thread_id: string;
  session_id: string;
  jobs: string;
  /** The user stopped the session and has not written since. */
  stopped: number;
  /** What the agent is to be told with its next message. */
  untold: string;
}

/** Tests do not wait as long. Loading a long conversation takes several seconds. */
export const CRON_LEAD_MS = Number(process.env.BRIDGE_CRON_LEAD_MS) || 90_000;
/** A process stays open for a job this near, instead of being closed and opened again. */
export const CRON_HOLD_MS = CRON_LEAD_MS * 2;
const TICK_MS = Math.min(5_000, CRON_LEAD_MS / 6);
/** No tick for this long: the Mac slept. */
const GAP_MS = 30_000;
/** A job that came due during sleep may still run this much later. */
const LATE_MS = 5 * 60_000;
/** The CLI's clock and this one do not tick together. */
const SLACK_MS = 2_000;
/** Set and due within one turn: it was never on the list. */
const UNLISTED = "걸어 둔 일";
/** Ticks in a row with the process there and idle, after which a job that is gone will not start any more. */
const GONE_TICKS = 2;
const MAX_RETRY_MS = 60 * 60_000;

export type CronBlock = "stopped" | "cut" | "busy";
type MissReason = CronBlock | "off" | "asleep" | "open";

const WHY: Record<MissReason, string> = {
  stopped: "멈춰 둔 세션이라 열지 않았습니다.",
  cut: "끊긴 작업을 이어 할지 아직 고르지 않은 세션이라 열지 않았습니다.",
  busy: "그 시각에 세션이 다른 일을 하고 있었습니다.",
  off: "그 시각에 Bridge가 꺼져 있었습니다.",
  asleep: "그 시각에 맥이 잠들어 있었습니다.",
  open: "그 시각에 세션이 열려 있지 않았습니다.",
};

const pad = (n: number) => String(n).padStart(2, "0");
const when = (ms: number) => {
  const d = new Date(ms);
  return `${d.getMonth() + 1}월 ${d.getDate()}일 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
/** A self-paced loop passes a marker instead of words. */
const cronLabel = (prompt: string) => (prompt.startsWith("<<") ? "반복 작업" : prompt.replace(/\s+/g, " ").trim());
const line = (j: SessionCron) => {
  const text = cronLabel(j.prompt);
  return `${when(j.next_fire_at)} ${j.recurring ? "(반복) " : ""}${text.length > 80 ? `${text.slice(0, 80)}…` : text}`;
};

/** What the conversation shows. */
export function missedText(jobs: SessionCron[], why: MissReason): string {
  return [
    `예약 ${jobs.length}건을 실행하지 않았습니다. ${WHY[why]}`,
    ...jobs.map(line),
    ...(jobs.some((j) => j.recurring) ? ["반복 예약은 다음 시각부터 이어집니다."] : []),
  ].join("\n");
}

export interface CronDeps {
  /** Exists, is a Claude session and is not archived. */
  thread: (id: string) => { sessionId: string | null } | null;
  /** Its CLI process is there. */
  isLive: (threadId: string) => boolean;
  /** A run, a compaction or a question to the user is going on. */
  isBusy: (threadId: string) => boolean;
  isCut: (threadId: string) => boolean;
  /** No process is opened while the app waits to be replaced. */
  hold: () => boolean;
  /** Opens the process with the session's own settings and sends nothing. */
  open: (threadId: string) => Promise<void>;
  onMissed: (threadId: string, text: string) => void;
  onChange: (threadId: string) => void;
  now?: () => number;
}

export class SessionCrons {
  private deps: CronDeps | null = null;
  private timer: NodeJS.Timeout | null = null;
  private closing = false;
  private startedAt = 0;
  private lastTick = 0;
  private naps: Array<{ from: number; to: number }> = [];
  private tries = new Map<string, { n: number; at: number }>();
  /** Why a due job could not have its process, as seen while there was still time. */
  private held = new Map<string, CronBlock>();
  private goneTicks = new Map<string, number>();

  constructor(private db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_crons (
        thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL,
        jobs TEXT NOT NULL DEFAULT '[]',
        stopped INTEGER NOT NULL DEFAULT 0,
        untold TEXT NOT NULL DEFAULT ''
      );
    `);
  }

  private now(): number {
    return this.deps?.now?.() ?? Date.now();
  }

  start(deps: CronDeps): void {
    this.deps = deps;
    this.startedAt = this.lastTick = this.now();
    this.tick();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    this.closing = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private row(threadId: string): CronRow | undefined {
    return this.db.prepare("SELECT * FROM session_crons WHERE thread_id = ?").get(threadId) as unknown as CronRow | undefined;
  }

  jobs(threadId: string): SessionCron[] {
    return this.read(this.row(threadId));
  }

  private read(row: CronRow | undefined): SessionCron[] {
    try {
      return row ? (JSON.parse(row.jobs) as SessionCron[]) : [];
    } catch {
      return [];
    }
  }

  private save(threadId: string, jobs: SessionCron[]): void {
    this.db.prepare("UPDATE session_crons SET jobs = ? WHERE thread_id = ?").run(JSON.stringify(jobs), threadId);
    // Nothing left to know about it.
    this.db.prepare("DELETE FROM session_crons WHERE thread_id = ? AND jobs = '[]' AND untold = ''").run(threadId);
    this.deps?.onChange(threadId);
  }

  /**
   * The session's jobs, as its CLI just listed them. `deleted`: those the session itself took back. A due job that is
   * not listed has either started, which is heard a moment later, or was dropped while the CLI was loading. It is kept
   * until one of the two is certain (`mayFire`, `look`). Returns what is known now.
   */
  record(threadId: string, sessionId: string, jobs: SessionCron[], deleted?: Set<string>): SessionCron[] {
    if (this.closing) return jobs;
    const old = this.row(threadId);
    if (old && old.session_id === sessionId && this.deps) {
      const now = this.now();
      const gone = this.read(old).filter((j) => !j.recurring && j.next_fire_at <= now && !deleted?.has(j.id) && !jobs.some((k) => k.id === j.id));
      jobs = [...jobs, ...gone.map((j) => ({ ...j, gone: true }))];
    }
    this.tries.delete(threadId);
    if (!old && jobs.length === 0) return jobs;
    if (old && old.session_id === sessionId && old.jobs === JSON.stringify(jobs)) return jobs;
    this.db
      .prepare("INSERT INTO session_crons (thread_id, session_id) VALUES (?, ?) ON CONFLICT (thread_id) DO UPDATE SET session_id = excluded.session_id")
      .run(threadId, sessionId);
    this.save(threadId, jobs);
    return jobs;
  }

  /** The user stopped the session: nothing opens it until they write again. */
  stopSession(threadId: string): void {
    if (this.closing) return;
    if (this.db.prepare("UPDATE session_crons SET stopped = 1 WHERE thread_id = ? AND stopped = 0").run(threadId).changes > 0) this.deps?.onChange(threadId);
  }

  /** A message goes to the session. Returns what its agent has yet to hear, once. */
  message(threadId: string, canTell: boolean): string {
    const row = this.row(threadId);
    if (!row) return "";
    this.held.delete(threadId);
    this.db.prepare("UPDATE session_crons SET stopped = 0 WHERE thread_id = ?").run(threadId);
    const untold = canTell ? row.untold : "";
    if (untold) this.db.prepare("UPDATE session_crons SET untold = '' WHERE thread_id = ?").run(threadId);
    this.save(threadId, this.read(row));
    return untold;
  }

  /** When the session's next job runs, for the session list. null: none, or it would not run. */
  nextAt(threadId: string): string | null {
    const row = this.row(threadId);
    if (!row || row.stopped) return null;
    const now = this.now();
    const next = Math.min(...this.read(row).filter((j) => !j.stale && j.next_fire_at > now).map((j) => j.next_fire_at));
    return Number.isFinite(next) ? new Date(next).toISOString() : null;
  }

  private blockOf(threadId: string, row: CronRow | undefined): CronBlock | null {
    if (row?.stopped) return "stopped";
    if (this.deps!.isCut(threadId)) return "cut";
    return this.deps!.isBusy(threadId) ? "busy" : null;
  }

  private asleepAt(at: number, now: number): boolean {
    return this.naps.some((n) => at > n.from && at <= n.to) || (now - this.lastTick > GAP_MS && at > this.lastTick);
  }

  /**
   * The CLI is about to start on a job. False: it must not, and the user is told. The jobs that do run are taken off
   * the list, so that a crash from here on does not count them as missed. "wait": ask again in a moment, unless `last`.
   */
  mayFire(threadId: string, sessionId: string | null, last = true): boolean | "wait" {
    if (!this.deps || this.closing) return false;
    const thread = this.deps.thread(threadId);
    const row = this.row(threadId);
    if (!thread || (thread.sessionId && sessionId && thread.sessionId !== sessionId)) return false;
    const now = this.now();
    const jobs = this.read(row);
    const due = jobs.filter((j) => !j.stale && j.next_fire_at <= now + SLACK_MS);
    const late = due.length > 0 && due.every((j) => now - j.next_fire_at > LATE_MS && this.asleepAt(j.next_fire_at, now));
    const why = this.blockOf(threadId, row) ?? (late ? "asleep" : null);
    // A job that came due during a long turn starts the moment that ends, before its run is wound up here.
    if (why === "busy" && !last) return "wait";
    const unknown: SessionCron = { id: "", schedule: "", recurring: false, loop: false, prompt: UNLISTED, next_fire_at: now };
    if (why) this.miss(threadId, due.length > 0 ? due : [unknown], why);
    else if (due.length > 0) this.save(threadId, this.without(jobs, due));
    return !why;
  }

  /** What starts now, in the words the session gave it. */
  dueLabel(threadId: string): string {
    const due = this.jobs(threadId).filter((j) => !j.stale && j.next_fire_at <= this.now() + SLACK_MS);
    return due.map((j) => cronLabel(j.prompt)).join(" / ") || UNLISTED;
  }

  /** The CLI started on a job just as a message was on its way: both are done. */
  fired(threadId: string): void {
    if (this.closing) return;
    const jobs = this.jobs(threadId);
    const due = jobs.filter((j) => j.next_fire_at <= this.now() + SLACK_MS);
    if (due.length > 0) this.save(threadId, this.without(jobs, due));
  }

  private without(jobs: SessionCron[], over: SessionCron[]): SessionCron[] {
    return jobs.filter((j) => j.recurring || !over.includes(j)).map((j) => (over.includes(j) ? { ...j, stale: true } : j));
  }

  private miss(threadId: string, over: SessionCron[], why: MissReason): void {
    if (over.length === 0) return;
    const text = missedText(over, why);
    const row = this.row(threadId);
    const untold = [row?.untold, text].filter(Boolean).join("\n\n").slice(-4_000);
    this.db.prepare("UPDATE session_crons SET untold = ? WHERE thread_id = ?").run(untold, threadId);
    const jobs = this.read(row);
    this.save(threadId, this.without(jobs, jobs.filter((j) => over.some((o) => o.id === j.id))));
    this.deps!.onMissed(threadId, text);
  }

  tick(): void {
    if (!this.deps || this.closing) return;
    const now = this.now();
    if (now - this.lastTick > GAP_MS) this.naps = [...this.naps, { from: this.lastTick, to: now }].slice(-50);
    this.lastTick = now;
    for (const row of this.db.prepare("SELECT * FROM session_crons WHERE jobs != '[]'").all() as unknown as CronRow[]) {
      try {
        this.look(row, now);
      } catch (err) {
        console.warn(`[session-crons] ${row.thread_id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private look(row: CronRow, now: number): void {
    const id = row.thread_id;
    const deps = this.deps!;
    const thread = deps.thread(id);
    const jobs = this.read(row);
    if (!thread) {
      // Put away: its jobs lapse in silence, as the user would expect.
      const over = jobs.filter((j) => !j.stale && j.next_fire_at < now);
      if (over.length > 0) this.save(id, this.without(jobs, over));
      return;
    }
    // Its conversation was cleared or belongs to another agent now.
    if (thread.sessionId !== row.session_id) return this.save(id, []);
    if (deps.isLive(id)) {
      this.held.delete(id);
      const gone = jobs.filter((j) => j.gone);
      const ticks = gone.length > 0 && !deps.isBusy(id) ? (this.goneTicks.get(id) ?? 0) + 1 : 0;
      if (ticks > GONE_TICKS) this.miss(id, gone, "open");
      if (ticks > 0 && ticks <= GONE_TICKS) this.goneTicks.set(id, ticks);
      else this.goneTicks.delete(id);
      return;
    }
    this.goneTicks.delete(id);
    const over = jobs.filter((j) => !j.stale && j.next_fire_at <= now);
    if (over.length > 0) {
      const at = Math.max(...over.map((j) => j.next_fire_at));
      const why = at < this.startedAt ? "off" : this.asleepAt(at, now) ? "asleep" : (this.blockOf(id, row) ?? this.held.get(id) ?? "open");
      this.held.delete(id);
      this.miss(id, over, why);
      return;
    }
    // A loop's wake-up does not come back in a new process: opening one for it is no use.
    if (!jobs.some((j) => j.stale || (!j.loop && j.next_fire_at - now <= CRON_LEAD_MS))) return;
    const block = this.blockOf(id, row);
    if (block) {
      this.held.set(id, block);
      return;
    }
    if (deps.hold()) return;
    const tried = this.tries.get(id);
    if (tried && now - tried.at < Math.min((CRON_LEAD_MS / 5) * 3 ** (tried.n - 1), MAX_RETRY_MS)) return;
    this.tries.set(id, { n: (tried?.n ?? 0) + 1, at: now });
    this.held.delete(id);
    deps.open(id).catch((err) => console.warn(`[session-crons] could not open ${id}: ${err instanceof Error ? err.message : String(err)}`));
  }
}
