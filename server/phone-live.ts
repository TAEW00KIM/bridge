// The lock screen and the Dynamic Island of the iPhone (Live Activity) while the app is closed: how many sessions work,
// how many wait for the user, and since when the longest one works. Nothing else leaves this Mac for it. The app puts it
// up and hands in its token; from here it is only brought up to date and ended. It goes the way of the notices, through
// the relay (phone-push.ts), but never rings and never falls back to the web push.
import type { BridgeDB } from "./db.js";
import type { Orchestrator } from "./orchestrator.js";
import { relay, type PhoneEnv, type PhoneResult } from "./phone-push.js";
import type { SettingsStore } from "./settings.js";

export interface LiveWork {
  running: number;
  waiting: number;
  /** Seconds since 1970, so that the server and the phone mean the same. */
  since: number | null;
}

interface LivePhone {
  deviceId: string;
  token: string;
  env: PhoneEnv;
  /** This Mac shut the phone out, at this time: it gets the end and nothing else. */
  off?: number;
}

export type LiveMessage = { event: "end" } | ({ event: "update"; urgent: boolean } & LiveWork);

/** What is known of one token. Not kept over a restart: then the numbers are sent once more. */
interface Shown {
  sent: LiveWork | null;
  sentAt: number;
  changedAt: number | null;
  overAt: number | null;
  notBefore: number;
  fails: number;
  busy: boolean;
}

const KEY = "app_live";
const MAX_PHONES = 10;
/** Changes within this time go out as one. */
const GATHER_MS = 5_000;
/** Nothing works and nothing waits: what comes within this time still uses the same one. */
const END_MS = 120_000;
/** The phone calls numbers old after an hour (STALE_S of the relay). While this Mac is there, they are not. */
const REPEAT_MS = 40 * 60_000;
/** The phone tells the order by a time in whole seconds. */
const SPACE_MS = 1_000;
/** No longer than this can one stand on a lock screen: what could not be ended by then is gone. */
const LONGEST_MS = 12 * 60 * 60_000;
const RETRY_MS = [15_000, 30_000, 60_000, 120_000, 300_000];
/** Timers stand still while the Mac sleeps: the clock is looked at again at least this often. */
const LOOK_MS = 60_000;
const RELAY_TIMEOUT_MS = 9_000;
const KNOWN_MS = 10 * 60_000;
const OLD_MS = 60_000;

/** Counted as the app does while it is open (Live.tell in ios/App/Net/Live.swift, from /api/board): change both together. */
export function liveWork(db: Pick<BridgeDB, "getThread">, o: Pick<Orchestrator, "runningThreadIds" | "getWaitingApprovalThreadIds" | "getLiveRunMeta">): LiveWork {
  const listed = (id: string) => db.getThread(id)?.archived === 0;
  const waits = new Set(o.getWaitingApprovalThreadIds().filter(listed));
  const runs = o.runningThreadIds().filter((id) => !waits.has(id) && listed(id));
  const began = runs.map((id) => Date.parse(o.getLiveRunMeta(id).runStartedAt ?? "")).filter(Number.isFinite);
  return { running: runs.length, waiting: waits.size, since: began.length > 0 ? Math.floor(Math.min(...began) / 1000) : null };
}

const isOver = (w: LiveWork) => w.running === 0 && w.waiting === 0;
const same = (a: LiveWork, b: LiveWork | null) => b !== null && a.running === b.running && a.waiting === b.waiting && a.since === b.since;

/** When something is to be sent next, and what, if nothing changes until then. */
export function nextStep(r: Shown, work: LiveWork, now: number): { at: number; message: LiveMessage } {
  const changed = !same(work, r.sent);
  r.changedAt = changed ? (r.changedAt ?? now) : null;
  r.overAt = isOver(work) ? (r.overAt ?? now) : null;
  const rose = r.sent !== null && work.waiting > r.sent.waiting;
  const update = { event: "update" as const, urgent: rose, ...work };
  const at = (t: number, message: LiveMessage) => ({ at: Math.max(t, r.notBefore), message });
  const endAt = r.overAt === null ? Infinity : r.overAt + END_MS;
  if (endAt <= now) return at(now, { event: "end" });
  if (rose) return at(now, update);
  if (r.changedAt !== null) return at(r.changedAt + GATHER_MS, update);
  if (r.overAt !== null) return at(endAt, { event: "end" });
  return at(r.sentAt + REPEAT_MS, update);
}

export interface LiveDeps {
  store: SettingsStore;
  look: () => LiveWork;
  post?: (phone: LivePhone, message: LiveMessage) => Promise<PhoneResult>;
  now?: () => number;
  /** Calls once after `ms`, and gives back what calls it off. */
  later?: (fn: () => void, ms: number) => () => void;
}

const isPhone = (p: Partial<LivePhone> | null): p is LivePhone => Boolean(p?.deviceId && p.token && p.env);

export class PhoneLive {
  private list: LivePhone[];
  private shown = new Map<string, Shown>();
  private cancel: (() => void) | null = null;
  private stopped = false;
  private post: NonNullable<LiveDeps["post"]>;
  private now: NonNullable<LiveDeps["now"]>;
  private later: NonNullable<LiveDeps["later"]>;

  constructor(private deps: LiveDeps) {
    this.post = deps.post ?? sendLive;
    this.now = deps.now ?? Date.now;
    this.later =
      deps.later ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return () => clearTimeout(t);
      });
    try {
      const kept = JSON.parse(deps.store.getSetting(KEY) ?? "[]") as Array<Partial<LivePhone> | null>;
      this.list = Array.isArray(kept) ? kept.filter(isPhone) : [];
    } catch {
      this.list = [];
    }
    this.wake();
  }

  /** False: not a token of a Live Activity. A new one takes the place of the old one of the same phone. */
  add(deviceId: string, token: unknown, env: unknown): boolean {
    if (typeof token !== "string" || !/^(?:[0-9a-f]{2}){32,200}$/.test(token) || (env !== "production" && env !== "sandbox")) return false;
    const phone: LivePhone = { deviceId, token, env };
    const others = this.list.filter((p) => (p.off || p.deviceId !== deviceId) && p.token !== token);
    // When there are too many, those that were shut out go first.
    this.keep([...others.filter((p) => p.off), ...others.filter((p) => !p.off), phone].slice(-MAX_PHONES));
    this.wake();
    return true;
  }

  /** `off`: the phone does not take it down itself, because it was this Mac that shut it out. */
  remove(deviceId: string, off = false) {
    const mine = (p: LivePhone) => p.deviceId === deviceId && !p.off;
    if (!this.list.some(mine)) return;
    this.keep(off ? this.list.map((p) => (mine(p) ? { ...p, off: this.now() } : p)) : this.list.filter((p) => !mine(p)));
    this.wake();
  }

  /** Something may have changed. */
  wake() {
    this.disarm();
    if (this.stopped || this.list.length === 0) return;
    // Should the database fail below, it is looked at again all the same.
    this.arm(LOOK_MS);
    const now = this.now();
    const left = this.list.filter((p) => !p.off || now - p.off < LONGEST_MS);
    if (left.length < this.list.length) this.keep(left);
    if (left.length === 0) return this.disarm();
    const work = this.deps.look();
    let wait = LOOK_MS;
    for (const phone of this.list) {
      let r = this.shown.get(phone.token);
      if (!r) this.shown.set(phone.token, (r = { sent: null, sentAt: 0, changedAt: null, overAt: null, notBefore: 0, fails: 0, busy: false }));
      // One after the other: the phone goes by the time of each. It is looked at again when this one is through.
      if (r.busy) continue;
      const { at, message } = phone.off ? { at: Math.max(now, r.notBefore), message: { event: "end" as const } } : nextStep(r, work, now);
      if (at <= now) void this.send(phone, r, message, work);
      else wait = Math.min(wait, at - now);
    }
    this.arm(wait);
  }

  stop() {
    this.stopped = true;
    this.disarm();
  }

  private disarm() {
    this.cancel?.();
    this.cancel = null;
  }

  private arm(ms: number) {
    this.disarm();
    this.cancel = this.later(() => {
      try {
        this.wake();
      } catch (err) {
        console.error("[push] lock screen:", err);
      }
    }, ms);
  }

  private keep(list: LivePhone[]) {
    this.list = list;
    // One that is being sent to stays known: should the same token come back, nothing goes out beside it.
    for (const [token, r] of this.shown) if (!r.busy && !list.some((p) => p.token === token)) this.shown.delete(token);
    this.deps.store.setSetting(KEY, JSON.stringify(list));
  }

  private async send(phone: LivePhone, r: Shown, message: LiveMessage, work: LiveWork) {
    r.busy = true;
    const from = this.now();
    const result = await this.post(phone, message).catch(() => "failed" as const);
    r.busy = false;
    if (this.stopped) return;
    if (!this.list.some((p) => p.token === phone.token)) this.shown.delete(phone.token);
    if (result === "failed") {
      r.notBefore = this.now() + RETRY_MS[Math.min(r.fails++, RETRY_MS.length - 1)];
    } else if (result === "gone" || message.event === "end") {
      // Only this token: the app may have handed in the next meanwhile.
      if (this.list.some((p) => p.token === phone.token)) this.keep(this.list.filter((p) => p.token !== phone.token));
    } else {
      Object.assign(r, { sent: work, sentAt: from, changedAt: null, notBefore: this.now() + SPACE_MS, fails: 0 });
    }
    this.wake();
  }
}

/* ---------- the relay ---------- */

let known: { of: string; live: boolean; until: number } | null = null;

/**
 * Whether the relay can do this. An older one cannot, and then the app must not offer it: the numbers would stand
 * still. null: it did not answer, so nobody knows.
 */
export async function liveAvailable(now = Date.now): Promise<boolean | null> {
  const to = relay();
  if (!to) return false;
  const of = `${to.url} ${to.key}`;
  if (known?.of === of && now() < known.until) return known.live;
  try {
    const res = await fetch(`${to.url}/health`, { headers: { Authorization: `Bearer ${to.key}` }, redirect: "error", signal: AbortSignal.timeout(RELAY_TIMEOUT_MS) });
    if (!res.ok) return null;
    const live = ((await res.json()) as { live?: unknown }).live === true;
    known = { of, live, until: now() + (live ? KNOWN_MS : OLD_MS) };
    return live;
  } catch {
    return null;
  }
}

export async function sendLive(phone: LivePhone, message: LiveMessage): Promise<PhoneResult> {
  const to = relay();
  if (!to) return "failed";
  const { token, env } = phone;
  const most = (n: number) => Math.min(n, 999);
  const body =
    message.event === "end"
      ? { token, env, event: "end" }
      : { token, env, event: "update", running: most(message.running), waiting: most(message.waiting), since: message.since ?? undefined, urgent: message.urgent };
  try {
    const res = await fetch(`${to.url}/live`, {
      method: "POST",
      headers: { Authorization: `Bearer ${to.key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
    });
    // Put back to one that does not know this.
    if (res.status === 404) known = null;
    const { result, reason, error } = (await res.json()) as { result?: string; reason?: string; error?: string };
    if (res.ok && result === "ok") return "sent";
    if (res.ok && result === "gone") return "gone";
    console.warn(`[push] the relay did not bring the lock screen up to date: ${res.status} ${reason || error || ""}`);
  } catch (err) {
    console.warn(`[push] no answer from the relay for the lock screen: ${err instanceof Error ? err.name : "error"}`);
  }
  return "failed";
}
