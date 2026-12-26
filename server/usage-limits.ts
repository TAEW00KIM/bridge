// Remaining plan usage for Claude (OAuth usage API) and AGY/Gemini (`agy -p /usage`).
// The Claude OAuth token is read from the macOS keychain per request and never refreshed, logged, or returned.

import { execFile } from "node:child_process";
import { runAgyQuiet } from "./agy-quiet.js";

export interface LimitWindow {
  /** Remaining share in percent (0-100). */
  remainingPct: number;
  resetsAt: string | null;
}

export type LimitStatus = "ok" | "login_required" | "unavailable";

export interface ProviderLimits {
  status: LimitStatus;
  /** null = no active window reported (shown as "기록 없음", not 0% or 100%). */
  fiveHour: LimitWindow | null;
  weekly: LimitWindow | null;
  error?: string;
  fetchedAt: string;
}

export interface UsageLimitsReport {
  claude: ProviderLimits;
  agy: ProviderLimits;
}

function clampPct(v: number): number {
  return Math.max(0, Math.min(100, Math.round(v * 10) / 10));
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v : null;
}

function claudeWindow(raw: unknown): LimitWindow | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  // utilization is the USED percentage
  const used = num(o.utilization_precise) ?? num(o.utilization);
  if (used === null) return null;
  return { remainingPct: clampPct(100 - used), resetsAt: str(o.resets_at) };
}

export function parseClaudeOauthUsage(json: unknown): { fiveHour: LimitWindow | null; weekly: LimitWindow | null } {
  const root = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  let fiveHour = claudeWindow(root.five_hour);
  let weekly = claudeWindow(root.seven_day);
  const limits = Array.isArray(root.limits) ? (root.limits as Array<Record<string, unknown>>) : [];
  for (const l of limits) {
    if (!l || typeof l !== "object") continue;
    const kind = String(l.kind ?? "");
    const group = String(l.group ?? "");
    const used = num(l.percent_precise) ?? num(l.percent);
    if (used === null) continue;
    const win: LimitWindow = { remainingPct: clampPct(100 - used), resetsAt: str(l.resets_at) };
    if (!weekly && kind === "weekly_all") weekly = win;
    if (!fiveHour && (kind.includes("five_hour") || kind.includes("session") || group === "five_hour" || group === "session")) {
      fiveHour = win;
    }
  }
  return { fiveHour, weekly };
}

export function parseAgyUsageJson(json: unknown): { fiveHour: LimitWindow | null; weekly: LimitWindow | null } {
  const root = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  const command = (root.command && typeof root.command === "object" ? root.command : {}) as Record<string, unknown>;
  const data = (command.data && typeof command.data === "object" ? command.data : {}) as Record<string, unknown>;
  const groups = Array.isArray(data.groups) ? (data.groups as Array<Record<string, unknown>>) : [];
  let fiveHour: LimitWindow | null = null;
  let weekly: LimitWindow | null = null;
  for (const g of groups) {
    const buckets = Array.isArray(g?.buckets) ? (g.buckets as Array<Record<string, unknown>>) : [];
    for (const b of buckets) {
      const frac = num(b.remaining_fraction);
      if (frac === null) continue;
      const win: LimitWindow = { remainingPct: clampPct(frac * 100), resetsAt: str(b.reset_time) };
      if (b.id === "gemini-5h") fiveHour = win;
      else if (b.id === "gemini-weekly") weekly = win;
    }
  }
  return { fiveHour, weekly };
}

export interface ClaudeLimitDeps {
  readAccessToken: () => Promise<string | null>;
  fetchImpl: typeof fetch;
}

export async function fetchClaudeLimits(deps: ClaudeLimitDeps, now = new Date()): Promise<ProviderLimits> {
  const fetchedAt = now.toISOString();
  let token: string | null = null;
  try {
    token = await deps.readAccessToken();
  } catch {
    token = null;
  }
  if (!token) return { status: "login_required", fiveHour: null, weekly: null, fetchedAt };
  try {
    const res = await deps.fetchImpl("https://api.anthropic.com/api/oauth/usage", {
      headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401 || res.status === 403) {
      return { status: "login_required", fiveHour: null, weekly: null, fetchedAt };
    }
    if (!res.ok) {
      return { status: "unavailable", fiveHour: null, weekly: null, error: `HTTP ${res.status}`, fetchedAt };
    }
    const parsed = parseClaudeOauthUsage(await res.json());
    return { status: "ok", ...parsed, fetchedAt };
  } catch (err) {
    return {
      status: "unavailable",
      fiveHour: null,
      weekly: null,
      error: err instanceof Error ? err.name || "fetch error" : "fetch error",
      fetchedAt,
    };
  }
}

export interface AgyLimitDeps {
  runUsage: () => Promise<string>;
}

/** Never "login_required": agy also says so when it was only too slow to read its saved sign-in. */
export async function fetchAgyLimits(deps: AgyLimitDeps, now = new Date()): Promise<ProviderLimits> {
  const fetchedAt = now.toISOString();
  try {
    const out = await deps.runUsage();
    const start = out.indexOf("{");
    const json = JSON.parse(start >= 0 ? out.slice(start) : out) as Record<string, unknown>;
    if (json.status && json.status !== "SUCCESS") {
      const err = String(json.error || json.status);
      return { status: "unavailable", fiveHour: null, weekly: null, error: err.slice(0, 160), fetchedAt };
    }
    return { status: "ok", ...parseAgyUsageJson(json), fetchedAt };
  } catch (err) {
    return {
      status: "unavailable",
      fiveHour: null,
      weekly: null,
      error: (err instanceof Error ? err.message : String(err)).split("\n")[0].slice(0, 160),
      fetchedAt,
    };
  }
}

/** Reads the Claude Code OAuth access token from the macOS keychain. Never refreshes it. */
export function readClaudeKeychainAccessToken(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "/usr/bin/security",
      ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
      { timeout: 5000 },
      (err, stdout) => {
        if (err) return resolve(null);
        const raw = String(stdout || "").trim();
        if (!raw) return resolve(null);
        try {
          const parsed = JSON.parse(raw) as { claudeAiOauth?: { accessToken?: unknown } };
          const tok = parsed.claudeAiOauth?.accessToken;
          resolve(typeof tok === "string" && tok ? tok : null);
        } catch {
          resolve(null);
        }
      }
    );
  });
}

/** `agy -p /usage --output-format json` with stdin closed (0 tokens, ~5s). */
export async function runAgyUsageCommand(agyBin: string, timeoutMs = 20_000): Promise<string> {
  const { out, err } = await runAgyQuiet(agyBin, ["-p", "/usage", "--output-format", "json", "--log-file", "/dev/null"], timeoutMs);
  if (out.includes("{")) return out;
  throw new Error(err.trim() || "agy /usage 출력 없음");
}

export interface UsageLimitsCacheOptions {
  claude: () => Promise<ProviderLimits>;
  agy: () => Promise<ProviderLimits>;
  okTtlMs?: number;
  failTtlMs?: number;
  /** How long the last good value is still served when a fetch is "unavailable" (default 15 min). */
  staleOkMs?: number;
  nowMs?: () => number;
}

type Key = "claude" | "agy";

/** How long the whole report waits for agy once Claude has answered. */
const AGY_GRACE_MS = 1_000;
/** agy that does not answer is asked less and less often: 1, 2, 4 ... minutes, at most this. */
const AGY_MAX_WAIT_MS = 30 * 60_000;
/** How long its last numbers stay meanwhile. A window that has started anew since is left out. */
const AGY_STALE_MS = 5 * 3_600_000;

/**
 * Caches each provider separately: successes for okTtlMs (default 2 min), failures for failTtlMs (default 1 min).
 * A transient "unavailable" (429, timeout) keeps serving the last ok value for up to staleOkMs,
 * so clients don't blank the numbers; login_required is passed through as is.
 * agy costs a process that a busy Mac may not finish in time, so its failures wait longer each time and keep the
 * last numbers for AGY_STALE_MS.
 */
export class UsageLimitsCache {
  private entries = new Map<Key, { fresh: ProviderLimits; expiresAt: number }>();
  private lastOk = new Map<Key, { value: ProviderLimits; at: number }>();
  private inflight = new Map<Key, Promise<void>>();
  /** Failures of agy in a row. */
  private agyFailures = 0;
  private okTtl: number;
  private failTtl: number;
  private staleOk: number;
  private now: () => number;

  constructor(private opts: UsageLimitsCacheOptions) {
    this.okTtl = opts.okTtlMs ?? 2 * 60_000;
    this.failTtl = opts.failTtlMs ?? 60_000;
    this.staleOk = opts.staleOkMs ?? 15 * 60_000;
    this.now = opts.nowMs ?? (() => Date.now());
  }

  /** What is known now, without asking. */
  private shown(key: Key): ProviderLimits {
    const fresh = this.entries.get(key)?.fresh;
    const prev = this.lastOk.get(key);
    if ((!fresh || fresh.status === "unavailable") && prev && this.now() - prev.at <= (key === "agy" ? AGY_STALE_MS : this.staleOk)) {
      if (key === "claude") return prev.value;
      const still = (w: LimitWindow | null) => (w?.resetsAt && Date.parse(w.resetsAt) <= this.now() ? null : w);
      const value = { ...prev.value, fiveHour: still(prev.value.fiveHour), weekly: still(prev.value.weekly) };
      if (value.fiveHour || value.weekly) return value;
    }
    return fresh ?? { status: "unavailable", fiveHour: null, weekly: null, fetchedAt: new Date(this.now()).toISOString() };
  }

  /** `force`: the user asks. */
  async one(key: Key, force = false): Promise<ProviderLimits> {
    const hit = this.entries.get(key);
    if (force || !hit || hit.expiresAt <= this.now()) {
      let job = this.inflight.get(key);
      if (!job) {
        job = (key === "claude" ? this.opts.claude() : this.opts.agy())
          .then((fresh) => {
            const now = this.now();
            if (fresh.status === "ok") this.lastOk.set(key, { value: fresh, at: now });
            if (key === "agy") this.agyFailures = fresh.status === "ok" ? 0 : this.agyFailures + 1;
            const wait = key === "agy" ? Math.min(this.failTtl * 2 ** (this.agyFailures - 1), AGY_MAX_WAIT_MS) : this.failTtl;
            this.entries.set(key, { fresh, expiresAt: now + (fresh.status === "ok" ? this.okTtl : wait) });
          })
          .finally(() => this.inflight.delete(key));
        this.inflight.set(key, job);
      }
      await job;
    }
    return this.shown(key);
  }

  /** Both. Claude's numbers do not wait for an agy that hangs: what is known of it goes along, and the rest next time. */
  async get(force = false): Promise<UsageLimitsReport> {
    const asked = this.one("agy", force);
    asked.catch(() => {});
    const claude = await this.one("claude", force);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<ProviderLimits>((resolve) => {
      timer = setTimeout(() => resolve(this.shown("agy")), AGY_GRACE_MS);
    });
    try {
      return { claude, agy: await Promise.race([asked, late]) };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Newer than the cache, for Bridge's own use. An agy that does not answer keeps its pause. */
  async fresh(provider: string): Promise<UsageLimitsReport | null> {
    if (provider === "claude" || provider === "agy") await this.one(provider, provider === "claude" || this.agyFailures === 0);
    return this.peek();
  }

  /** The provider just did some work: agy is asked again the next time somebody looks. */
  worked(provider: string): void {
    if (provider !== "agy" || this.agyFailures === 0) return;
    this.agyFailures = 0;
    this.entries.delete("agy");
  }

  /** Synchronously returns what is known, or null before the first answer. */
  peek(): UsageLimitsReport | null {
    if (this.entries.size === 0) return null;
    return { claude: this.shown("claude"), agy: this.shown("agy") };
  }
}
