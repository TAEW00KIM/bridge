// Remaining plan usage for Claude (OAuth usage API) and AGY/Gemini (`agy -p /usage`).
// The Claude OAuth token is read from the macOS keychain per request and never refreshed, logged, or returned.

import { execFile, spawn } from "node:child_process";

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

export async function fetchAgyLimits(deps: AgyLimitDeps, now = new Date()): Promise<ProviderLimits> {
  const fetchedAt = now.toISOString();
  try {
    const out = await deps.runUsage();
    const start = out.indexOf("{");
    const json = JSON.parse(start >= 0 ? out.slice(start) : out) as Record<string, unknown>;
    if (json.status && json.status !== "SUCCESS") {
      const err = String(json.error || json.status);
      const login = /log ?in|sign ?in|auth|credential/i.test(err);
      return { status: login ? "login_required" : "unavailable", fiveHour: null, weekly: null, error: err.slice(0, 160), fetchedAt };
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
export function runAgyUsageCommand(agyBin: string, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(agyBin, ["-p", "/usage", "--output-format", "json", "--log-file", "/dev/null"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let errOut = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("agy /usage 시간 초과"));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", (c: Buffer) => {
      out += c.toString("utf8");
    });
    child.stderr.on("data", (c: Buffer) => {
      errOut += c.toString("utf8");
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", () => {
      clearTimeout(timer);
      if (out.includes("{")) resolve(out);
      else reject(new Error(errOut.trim() || "agy /usage 출력 없음"));
    });
  });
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

/**
 * Caches each provider separately: successes for okTtlMs (default 2 min), failures for failTtlMs (default 1 min).
 * A transient "unavailable" (429, timeout) keeps serving the last ok value for up to staleOkMs,
 * so clients don't blank the numbers; login_required is passed through as is.
 */
export class UsageLimitsCache {
  private entries = new Map<"claude" | "agy", { value: ProviderLimits; expiresAt: number }>();
  private lastOk = new Map<"claude" | "agy", { value: ProviderLimits; at: number }>();
  private inflight = new Map<"claude" | "agy", Promise<ProviderLimits>>();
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

  private async getOne(key: "claude" | "agy", force: boolean): Promise<ProviderLimits> {
    const hit = this.entries.get(key);
    if (!force && hit && hit.expiresAt > this.now()) return hit.value;
    const running = this.inflight.get(key);
    if (running) return running;
    const p = (key === "claude" ? this.opts.claude() : this.opts.agy())
      .then((fresh) => {
        const now = this.now();
        let value = fresh;
        if (fresh.status === "ok") {
          this.lastOk.set(key, { value: fresh, at: now });
        } else if (fresh.status === "unavailable") {
          const prev = this.lastOk.get(key);
          if (prev && now - prev.at <= this.staleOk) value = prev.value;
        }
        // A failure is retried after failTtl even when the last good value is served meanwhile.
        this.entries.set(key, { value, expiresAt: now + (fresh.status === "ok" ? this.okTtl : this.failTtl) });
        return value;
      })
      .finally(() => {
        this.inflight.delete(key);
      });
    this.inflight.set(key, p);
    return p;
  }

  async get(force = false): Promise<UsageLimitsReport> {
    const [claude, agy] = await Promise.all([this.getOne("claude", force), this.getOne("agy", force)]);
    return { claude, agy };
  }

  /** Synchronously returns cached limits when both providers have been fetched at least once. */
  peek(): UsageLimitsReport | null {
    const claude = this.entries.get("claude")?.value;
    const agy = this.entries.get("agy")?.value;
    if (!claude && !agy) return null;
    const empty: ProviderLimits = { status: "unavailable", fiveHour: null, weekly: null, fetchedAt: new Date(this.now()).toISOString() };
    return { claude: claude ?? empty, agy: agy ?? empty };
  }
}
