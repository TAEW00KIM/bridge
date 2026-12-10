import { spawn } from "node:child_process";

export type NotifyLevel = "ok" | "warn" | "fail";

const lastSentByKey = new Map<string, number>();
const DEDUPE_MS = 30_000;

function isEnabled(): boolean {
  if (process.env.BRIDGE_PUSH === "0") return false;
  // Never fire real pushes during node:test runs
  if (process.env.NODE_TEST_CONTEXT) return false;
  return Boolean(process.env.BRIDGE_NOTIFY_WEBHOOK_URL || process.env.BRIDGE_NOTIFY_SSH_HOST);
}

/**
 * Best-effort optional push notification via either:
 * 1) Direct HTTPS webhook: BRIDGE_NOTIFY_WEBHOOK_URL (+ optional BRIDGE_NOTIFY_WEBHOOK_TOKEN)
 * 2) SSH-tunneled endpoint: BRIDGE_NOTIFY_SSH_HOST + BRIDGE_NOTIFY_SSH_ENDPOINT (+ optional BRIDGE_NOTIFY_SSH_TOKEN_PATH)
 * Disabled by default unless explicitly configured via environment variables.
 */
export function sendPushNotification(params: {
  dedupeKey: string;
  title: string;
  body: string;
  level?: NotifyLevel;
}): void {
  if (!isEnabled()) return;
  const now = Date.now();
  const prev = lastSentByKey.get(params.dedupeKey) ?? 0;
  if (now - prev < DEDUPE_MS) return;
  lastSentByKey.set(params.dedupeKey, now);
  if (lastSentByKey.size > 200) {
    for (const [k, ts] of lastSentByKey.entries()) {
      if (now - ts >= DEDUPE_MS) lastSentByKey.delete(k);
    }
  }

  const payload = JSON.stringify({
    title: params.title.slice(0, 60),
    body: params.body.slice(0, 260),
    level: params.level ?? "warn",
  });

  const webhookUrl = process.env.BRIDGE_NOTIFY_WEBHOOK_URL?.trim();
  if (webhookUrl) {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const token = process.env.BRIDGE_NOTIFY_WEBHOOK_TOKEN?.trim();
    if (token) headers.Authorization = `Bearer ${token}`;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 5000);
    timer.unref?.();
    fetch(webhookUrl, { method: "POST", headers, body: payload, signal: ac.signal })
      .catch(() => {})
      .finally(() => clearTimeout(timer));
    return;
  }

  const sshHost = process.env.BRIDGE_NOTIFY_SSH_HOST?.trim();
  if (!sshHost) return;
  const sshEndpoint = process.env.BRIDGE_NOTIFY_SSH_ENDPOINT?.trim() || "https://127.0.0.1:3000/internal/notify";
  const tokenPath = process.env.BRIDGE_NOTIFY_SSH_TOKEN_PATH?.trim() || "";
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
