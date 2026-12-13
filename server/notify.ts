import { spawn } from "node:child_process";
import { getSettings, type PushEvent } from "./settings.js";
import { sendWebPush } from "./webpush.js";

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
  if (params.event === "done" && (params.elapsedMs ?? 0) < settings.notify.doneMinSeconds * 1000) return false;
  return true;
}

/** Local notification now, plus a push when the settings allow it. */
export function notify(params: NotifyParams): void {
  emitLocalNotification(params);
  sendPushNotification(params);
}

/**
 * Best-effort push to the phone through every configured channel:
 * 1) Web Push to subscribed browsers (the installed PWA)
 * 2) HTTPS webhook (settings, first default BRIDGE_NOTIFY_WEBHOOK_URL / _TOKEN)
 * 3) SSH-tunneled endpoint (settings, first default BRIDGE_NOTIFY_SSH_*)
 */
export function sendPushNotification(params: NotifyParams): void {
  // Never fire real pushes during node:test runs
  if (process.env.NODE_TEST_CONTEXT) return;
  if (!shouldPush(params)) return;
  const now = Date.now();
  const prev = lastSentByKey.get(params.dedupeKey) ?? 0;
  if (now - prev < DEDUPE_MS) return;
  lastSentByKey.set(params.dedupeKey, now);
  if (lastSentByKey.size > 200) {
    for (const [k, ts] of lastSentByKey.entries()) {
      if (now - ts >= DEDUPE_MS) lastSentByKey.delete(k);
    }
  }
  deliverPush(params);
}

/** Send through every channel without the event filter (used by the settings "send test" button too). */
export function deliverPush(params: NotifyParams): Promise<unknown> {
  const cfg = getSettings().notify;
  const tasks: Promise<unknown>[] = [];
  if (cfg.webPush) {
    tasks.push(
      sendWebPush({
        title: params.title.slice(0, 80),
        body: params.body.slice(0, 260),
        level: params.level ?? "warn",
        tag: params.dedupeKey,
        threadId: params.threadId ?? null,
        url: params.threadId ? `/?thread=${encodeURIComponent(params.threadId)}` : "/",
      }).catch(() => [])
    );
  }
  tasks.push(Promise.resolve(sendLegacyPush(params, cfg)));
  return Promise.all(tasks);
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
