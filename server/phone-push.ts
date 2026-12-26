// Pushes to the iPhone app (ios/). Apple's key is not on this Mac: agents run here as the same user and could read it.
// A small server on another Mac holds it (push-relay/relay.mjs) and takes only the kind of a notice and the number of a
// session, never a text. What is kept here, the address and key of that server, is worth no more than that.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { NotifyParams } from "./notify.js";
import type { SettingsStore } from "./settings.js";

/** The sentences are the relay's (KINDS). */
export type PhoneKind = "waiting" | "expiring" | "expired" | "done" | "failed" | "report" | "test";
export type PhoneEnv = "production" | "sandbox";
export type PhoneResult = "sent" | "gone" | "failed";

interface Phone {
  /** The registered device it came from (server/devices.ts): the app and the browsers of one phone share it. */
  deviceId: string;
  token: string;
  env: PhoneEnv;
  createdAt: string;
}

const KEY = "app_push";
const MAX_PHONES = 10;
/** Longer than the relay takes with Tailscale and Apple together. */
const RELAY_TIMEOUT_MS = 9_000;

let store: SettingsStore | null = null;

export function initPhonePush(db: SettingsStore) {
  store = db;
}

/** { "url": "http://100.x.y.z:port", "key": "..." }. Read each time, so that it works without a restart of Bridge. */
export function relay(): { url: string; key: string } | null {
  const file = process.env.BRIDGE_PUSH_RELAY_FILE || path.join(os.homedir(), ".bridge", "push-relay.json");
  try {
    const { url, key } = JSON.parse(fs.readFileSync(file, "utf8")) as { url?: unknown; key?: unknown };
    if (typeof url !== "string" || !/^https?:\/\/[^/]+$/.test(url) || typeof key !== "string" || key.length < 32) return null;
    return { url, key };
  } catch {
    return null;
  }
}

export const phonePushAvailable = () => relay() !== null;

export function phones(): Phone[] {
  try {
    const list = JSON.parse(store?.getSetting(KEY) ?? "[]") as Phone[];
    return Array.isArray(list) ? list.filter((p) => p?.deviceId && p.token && p.env) : [];
  } catch {
    return [];
  }
}

const save = (list: Phone[]) => store?.setSetting(KEY, JSON.stringify(list.slice(-MAX_PHONES)));

export const hasPhone = (deviceId: string | null | undefined) => Boolean(deviceId) && phones().some((p) => p.deviceId === deviceId);

/** False: not a token of an app. */
export function addPhone(deviceId: string, token: unknown, env: unknown): boolean {
  if (typeof token !== "string" || !/^(?:[0-9a-f]{2}){32,100}$/.test(token) || (env !== "production" && env !== "sandbox")) return false;
  const others = phones().filter((p) => p.deviceId !== deviceId && p.token !== token);
  save([...others, { deviceId, token, env, createdAt: new Date().toISOString() }]);
  return true;
}

export function removePhone(deviceId: string) {
  const list = phones();
  if (list.some((p) => p.deviceId === deviceId)) save(list.filter((p) => p.deviceId !== deviceId));
}

export function phoneKind(n: Pick<NotifyParams, "event" | "phoneKind">): PhoneKind {
  if (n.phoneKind) return n.phoneKind;
  switch (n.event) {
    case "permission":
    case "question":
      return "waiting";
    case "done":
      return "done";
    case "childReport":
      return "report";
    case "error":
      return "failed";
  }
}

export async function sendToPhone(phone: Phone, kind: PhoneKind, threadId?: string): Promise<PhoneResult> {
  const to = relay();
  if (!to) return "failed";
  // The relay refuses anything else, and the notice is worth more than the way to its session.
  const session = threadId && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(threadId) ? threadId : undefined;
  try {
    const res = await fetch(`${to.url}/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${to.key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ token: phone.token, env: phone.env, kind, threadId: session }),
      redirect: "error",
      signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
    });
    const { result, reason, error } = (await res.json()) as { result?: string; reason?: string; error?: string };
    if (res.ok && result === "ok") return "sent";
    if (res.ok && result === "gone") {
      // Unless the app has handed in a new one meanwhile.
      save(phones().filter((p) => p.token !== phone.token));
      console.log(`[push] the app of a phone is gone (${reason}): its web push takes over`);
      return "gone";
    }
    console.warn(`[push] the relay did not send: ${res.status} ${reason || error || ""}`);
  } catch (err) {
    console.warn(`[push] no answer from the relay: ${err instanceof Error ? err.name : "error"}`);
  }
  return "failed";
}
