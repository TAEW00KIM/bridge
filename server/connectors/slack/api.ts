import { isLoopback, standInBase } from "../shared.js";
import { RetryLater } from "../types.js";

const DEFAULT_BASE = "https://slack.com/api/";
const TIMEOUT_MS = 15_000;
/** Trying again cannot help until the user changes the token or the app. */
const FATAL = new Set([
  "not_authed",
  "invalid_auth",
  "account_inactive",
  "token_revoked",
  "token_expired",
  "user_removed_from_team",
  "team_disabled",
  "missing_scope",
  "not_allowed_token_type",
  "no_permission",
]);
const TRANSIENT = new Set(["ratelimited", "rate_limited", "internal_error", "fatal_error", "service_unavailable", "request_timeout"]);

export class SlackError extends Error {
  readonly fatal: boolean;
  constructor(readonly method: string, readonly code: string, readonly needed = "") {
    super(`${method}: ${code}${needed ? ` (${needed})` : ""}`);
    this.fatal = FATAL.has(code);
  }
}

export const slackApiBase = (env?: NodeJS.ProcessEnv) => standInBase("BRIDGE_SLACK_API_BASE", DEFAULT_BASE, env);

/** Throws unless the address belongs to Slack, or to the local stand-in. Tests never reach the real service. */
export function assertSlackAddress(address: string, base: string): void {
  const url = new URL(address);
  const local = isLoopback(url.hostname);
  if (process.env.NODE_TEST_CONTEXT && !local) throw new Error("테스트에서는 Slack에 접속하지 않습니다.");
  if (local && isLoopback(new URL(base).hostname)) return;
  const secure = url.protocol === "https:" || url.protocol === "wss:";
  if (!secure || !(url.hostname === "slack.com" || url.hostname.endsWith(".slack.com"))) throw new Error("Slack 주소가 아닌 곳으로는 연결하지 않습니다.");
}

export type SlackCall = <T = Record<string, unknown>>(method: string, args?: Record<string, unknown>) => Promise<T>;

export function slackClient(token: string, base: string): SlackCall {
  return async <T>(method: string, args: Record<string, unknown> = {}): Promise<T> => {
    const url = `${base}${method}`;
    assertSlackAddress(url, base);
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(args)) {
      if (v !== undefined) form.set(k, typeof v === "string" ? v : JSON.stringify(v));
    }
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
        body: form.toString(),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new RetryLater(`${method}: Slack에 닿지 못했습니다.`);
    }
    if (res.status === 429) {
      const seconds = Number(res.headers.get("retry-after"));
      throw new RetryLater(`${method}: 요청이 많아 잠시 기다립니다.`, (Number.isFinite(seconds) && seconds > 0 ? seconds : 30) * 1000);
    }
    if (res.status >= 500) throw new RetryLater(`${method}: Slack 서버 오류 ${res.status}`);
    const body = (await res.json().catch(() => ({ ok: false, error: `http_${res.status}` }))) as { ok?: boolean; error?: string; needed?: string };
    if (!body.ok) {
      const code = body.error ?? "unknown_error";
      if (TRANSIENT.has(code)) throw new RetryLater(`${method}: ${code}`);
      throw new SlackError(method, code, body.needed);
    }
    return body as T;
  };
}

/** What to do about an error, for the settings screen. */
export function explainSlackError(err: unknown, which: "bot" | "app" = "bot"): string {
  if (!(err instanceof SlackError)) return err instanceof Error ? err.message : String(err);
  const name = which === "app" ? "앱 토큰(xapp-)" : "봇 토큰(xoxb-)";
  if (err.code === "missing_scope") return `Slack 앱 권한이 모자랍니다: ${err.needed || err.method}. 앱을 고친 뒤 워크스페이스에 다시 설치해 주세요.`;
  if (err.code === "not_allowed_token_type") return `${name} 자리에 다른 종류의 토큰이 들어 있습니다.`;
  if (err.fatal) return `${name}이 맞지 않거나 더는 쓸 수 없습니다(${err.code}).`;
  return err.message;
}
