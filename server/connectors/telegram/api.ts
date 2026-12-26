import { isLoopback, standInBase } from "../shared.js";
import { RetryLater } from "../types.js";

const DEFAULT_BASE = "https://api.telegram.org/";
const TIMEOUT_MS = 15_000;

/** Never carries the address: the token is part of it. */
export class TelegramError extends Error {
  constructor(readonly method: string, readonly code: number, readonly description: string) {
    super(`${method}: ${code} ${description}`);
  }
  get fatal() {
    return this.code === 401;
  }
}

export const telegramApiBase = (env?: NodeJS.ProcessEnv) => standInBase("BRIDGE_TELEGRAM_API_BASE", DEFAULT_BASE, env);

/** Tests never reach the real service. */
export function assertTelegramAddress(base: string): void {
  const url = new URL(base);
  if (isLoopback(url.hostname)) return;
  if (process.env.NODE_TEST_CONTEXT) throw new Error("테스트에서는 텔레그램에 접속하지 않습니다.");
  if (url.href !== DEFAULT_BASE) throw new Error("텔레그램 주소가 아닌 곳으로는 연결하지 않습니다.");
}

export type TelegramCall = <T = unknown>(method: string, args?: Record<string, unknown>, opts?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<T>;

export function telegramClient(token: string, base: string): TelegramCall {
  assertTelegramAddress(base);
  return async <T>(method: string, args: Record<string, unknown> = {}, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> => {
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS);
    let status: number;
    let body: { ok?: boolean; result?: unknown; error_code?: number; description?: string; parameters?: { retry_after?: number } };
    try {
      const res = await fetch(`${base}bot${token}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(args),
        redirect: "error",
        signal: opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout,
      });
      status = res.status;
      body = (await res.json()) as typeof body;
    } catch {
      throw new RetryLater("텔레그램에 닿지 못했습니다.");
    }
    if (body.ok) return body.result as T;
    const code = body.error_code ?? status;
    if (code === 429) throw new RetryLater("요청이 많아 잠시 기다립니다.", Math.max(1, body.parameters?.retry_after ?? 30) * 1000, true);
    if (code >= 500) throw new RetryLater(`텔레그램 서버 오류 ${code}`);
    throw new TelegramError(method, code, body.description ?? "");
  };
}

/** The contents of a file someone sent. Like the client, never says the address: the token is part of it. */
export async function telegramFile(token: string, api: TelegramCall, fileId: string, maxBytes: number): Promise<Buffer> {
  const base = telegramApiBase();
  assertTelegramAddress(base);
  const { file_path: at } = await api<{ file_path?: string }>("getFile", { file_id: fileId });
  if (!at || !/^[\w./-]+$/.test(at) || at.includes("..")) throw new Error("파일을 받지 못했습니다.");
  let data: Buffer;
  try {
    const res = await fetch(`${base}file/bot${token}/${at}`, { redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok || Number(res.headers.get("content-length") ?? 0) > maxBytes) throw new Error();
    data = Buffer.from(await res.arrayBuffer());
  } catch {
    throw new Error("파일을 받지 못했습니다.");
  }
  if (data.length > maxBytes) throw new Error("파일을 받지 못했습니다.");
  return data;
}

/** What to do about an error, for the settings screen. */
export function explainTelegramError(err: unknown): string {
  // 404 is not in the documentation; seen as an answer to a malformed token.
  if (err instanceof TelegramError && (err.fatal || (err.code === 404 && err.method === "getMe"))) return "봇 토큰이 맞지 않거나 더는 쓸 수 없습니다. BotFather에서 다시 확인해 주세요.";
  if (err instanceof TelegramError && err.code === 409) return "다른 프로그램이 같은 봇으로 글을 받고 있습니다. BotFather에서 Bridge가 쓸 봇을 따로 만들어 주세요.";
  return err instanceof Error ? err.message : String(err);
}
