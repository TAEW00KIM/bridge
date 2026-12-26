import { spawn } from "node:child_process";
import { getSettings, type PushEvent } from "./settings.js";
import { phoneKind, phones, sendToPhone, type PhoneKind, type PhoneResult } from "./phone-push.js";
import { sendWebPush, type PushResult } from "./webpush.js";

export type NotifyLevel = "ok" | "warn" | "fail";

export interface NotifyParams {
  event: PushEvent;
  dedupeKey: string;
  title: string;
  body: string;
  level?: NotifyLevel;
  threadId?: string;
  /** Run duration, used by the "done" threshold */
  elapsedMs?: number;
  /** Rings however short the run was: a bot's schedule found something, and nobody sat waiting for it. */
  news?: boolean;
  /** Which sentence the iPhone app gets, where the event alone does not say it. */
  phoneKind?: PhoneKind;
}

const lastSentByKey = new Map<string, number>();
const DEDUPE_MS = 30_000;

type LocalSink = (n: NotifyParams & { at: number }) => void;
let localSink: LocalSink | null = null;

/** In-app/desktop notifications: the browser decides (scope, window hidden, sound) from its device settings. */
export function setLocalNotificationSink(fn: LocalSink | null) {
  localSink = fn;
}

export function emitLocalNotification(params: NotifyParams): void {
  try {
    localSink?.({ ...params, at: Date.now() });
  } catch {
    // never interrupt agent turns
  }
}

/** Whether this event should leave the machine as a push, per the notification settings. */
export function shouldPush(params: NotifyParams, settings = getSettings()): boolean {
  if (!settings.notify.events[params.event]) return false;
  if (params.event === "done" && !params.news && (params.elapsedMs ?? 0) < settings.notify.doneMinSeconds * 1000) return false;
  return true;
}

/** Local notification now, plus a push when the settings allow it. */
export function notify(params: NotifyParams): void {
  emitLocalNotification(params);
  sendPushNotification(params);
}

/**
 * Best-effort push to the phone through every configured channel:
 * 1) The iPhone app, with a fixed sentence and no content (phone-push.ts)
 * 2) Web Push to subscribed browsers (the installed PWA), except those of a phone whose app got it
 * 3) HTTPS webhook (settings, first default BRIDGE_NOTIFY_WEBHOOK_URL / _TOKEN)
 * 4) SSH-tunneled endpoint (settings, first default BRIDGE_NOTIFY_SSH_*)
 */
export function sendPushNotification(params: NotifyParams): void {
  // Never fire real pushes during node:test runs
  if (process.env.NODE_TEST_CONTEXT) return;
  if (!shouldPush(params)) return;
  const now = Date.now();
  // An error right after an end is news of its own.
  const key = `${params.event} ${params.dedupeKey}`;
  const prev = lastSentByKey.get(key) ?? 0;
  if (now - prev < DEDUPE_MS) return;
  lastSentByKey.set(key, now);
  if (lastSentByKey.size > 200) {
    for (const [k, ts] of lastSentByKey.entries()) {
      if (now - ts >= DEDUPE_MS) lastSentByKey.delete(k);
    }
  }
  void deliverPush(params);
}

/** The user has answered: what the session asks next rings again, also within the 30 seconds. */
export function forgetAsk(dedupeKey: string): void {
  for (const event of ["permission", "question"]) lastSentByKey.delete(`${event} ${dedupeKey}`);
}

/** Send through every channel without the event filter (used by the settings "send test" button too). */
export async function deliverPush(params: NotifyParams): Promise<{ web: PushResult[]; app: PhoneResult[] }> {
  const cfg = getSettings().notify;
  const web = (to: (deviceId: string | undefined) => boolean): Promise<PushResult[]> => {
    if (!cfg.webPush) return Promise.resolve([]);
    const payload = {
      title: params.title.slice(0, 80),
      body: params.body.slice(0, 260),
      level: params.level ?? "warn",
      tag: params.dedupeKey,
      threadId: params.threadId ?? null,
      url: params.threadId ? `/?thread=${encodeURIComponent(params.threadId)}` : "/",
    };
    return sendWebPush(payload, undefined, (sub) => to(sub.deviceId)).catch(() => []);
  };
  sendLegacyPush(params, cfg);
  const apps = phones();
  const withApp = new Set(apps.map((p) => p.deviceId));
  const app: PhoneResult[] = [];
  const results = await Promise.all([
    web((id) => !id || !withApp.has(id)),
    // One phone, one notice: its browsers only get it when the app did not.
    ...apps.map(async (phone) => {
      const result = await sendToPhone(phone, phoneKind(params), params.threadId);
      app.push(result);
      return result === "sent" ? [] : web((id) => id === phone.deviceId);
    }),
  ]);
  return { web: results.flat(), app };
}

function sendLegacyPush(params: NotifyParams, cfg: ReturnType<typeof getSettings>["notify"]): void {
  const payload = JSON.stringify({
    title: params.title.slice(0, 60),
    body: params.body.slice(0, 260),
    level: params.level ?? "warn",
  });

  const webhookUrl = cfg.webhookUrl.trim();
  if (webhookUrl) {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const token = cfg.webhookToken.trim();
    if (token) headers.Authorization = `Bearer ${token}`;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 5000);
    timer.unref?.();
    fetch(webhookUrl, { method: "POST", headers, body: payload, signal: ac.signal })
      .catch(() => {})
      .finally(() => clearTimeout(timer));
    return;
  }

  const sshHost = cfg.sshHost.trim();
  if (!sshHost) return;
  const sshEndpoint = cfg.sshEndpoint.trim() || "https://127.0.0.1:3000/internal/notify";
  const tokenPath = cfg.sshTokenPath.trim();
  const remoteCmd = tokenPath
    ? `TOKEN=$(cat ${JSON.stringify(tokenPath)} 2>/dev/null || true); [ -n "$TOKEN" ] && curl -skS --max-time 4 -X POST ${JSON.stringify(sshEndpoint)} -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" --data-binary @- >/dev/null 2>&1`
    : `curl -skS --max-time 4 -X POST ${JSON.stringify(sshEndpoint)} -H "Content-Type: application/json" --data-binary @- >/dev/null 2>&1`;

  try {
    const child = spawn(
      "ssh",
      ["-o", "ConnectTimeout=3", "-o", "BatchMode=yes", sshHost, remoteCmd],
      { stdio: ["pipe", "ignore", "ignore"] }
    );
    const killTimer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }, 6000);
    killTimer.unref?.();
    child.on("exit", () => clearTimeout(killTimer));
    child.on("error", () => clearTimeout(killTimer));
    child.stdin.end(payload);
  } catch {
    // Ignore push transport failures; never interrupt agent turns
  }
}
