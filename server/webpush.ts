import crypto from "node:crypto";
import type { SettingsStore } from "./settings.js";

/**
 * Minimal Web Push sender (RFC 8030 delivery, RFC 8291 aes128gcm payload encryption, RFC 8292 VAPID).
 * No third-party dependency: keys and subscriptions live in app_settings.
 */

export interface PushSubscriptionRecord {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  /** Free-form label from the browser (e.g. "iPhone Safari") */
  label?: string;
  /** The registered device it came from: its pushes end with its registration. Missing in those of older versions. */
  deviceId?: string;
  createdAt: string;
}

const VAPID_KEY = "vapid";
const SUBS_KEY = "push_subscriptions";
const VAPID_SUBJECT = "mailto:bridge-notify@example.com";

export const b64url = (buf: Buffer | Uint8Array) => Buffer.from(buf).toString("base64url");
export const fromB64url = (s: string) => Buffer.from(s, "base64url");

const hmac = (key: Buffer, data: Buffer) => crypto.createHmac("sha256", key).update(data).digest();

function rawPublicKey(ecdh: crypto.ECDH): Buffer {
  return ecdh.getPublicKey();
}

/**
 * Encrypt a payload for one subscription (RFC 8291). salt and the sender key pair are injectable for the RFC test vector.
 */
export function encryptPayload(
  payload: Buffer,
  uaPublic: Buffer,
  authSecret: Buffer,
  opts: { salt?: Buffer; senderPrivate?: Buffer; recordSize?: number } = {}
): Buffer {
  const sender = crypto.createECDH("prime256v1");
  if (opts.senderPrivate) sender.setPrivateKey(opts.senderPrivate);
  else sender.generateKeys();
  const asPublic = rawPublicKey(sender);
  const ecdhSecret = sender.computeSecret(uaPublic);
  const salt = opts.salt ?? crypto.randomBytes(16);
  const rs = opts.recordSize ?? 4096;

  const prkKey = hmac(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "latin1"), uaPublic, asPublic]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01", "latin1")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01", "latin1")).subarray(0, 12);

  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(rs, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}

interface VapidKeys {
  publicKey: string; // raw uncompressed P-256 point, base64url (applicationServerKey)
  privateJwk: crypto.JsonWebKey;
}

let store: SettingsStore | null = null;

export function initWebPush(db: SettingsStore) {
  store = db;
}

function loadVapid(): VapidKeys {
  if (!store) throw new Error("web push store is not initialised");
  const raw = store.getSetting(VAPID_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as VapidKeys;
      if (parsed.publicKey && parsed.privateJwk) return parsed;
    } catch {
      // regenerate below
    }
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const raw65 = Buffer.concat([Buffer.from([4]), fromB64url(jwk.x!), fromB64url(jwk.y!)]);
  const keys: VapidKeys = { publicKey: b64url(raw65), privateJwk: privateKey.export({ format: "jwk" }) };
  store.setSetting(VAPID_KEY, JSON.stringify(keys));
  return keys;
}

export function vapidPublicKey(): string {
  return loadVapid().publicKey;
}

/** VAPID Authorization header value for one push service origin (RFC 8292). */
// Apple accepts a new VAPID token at most once an hour per origin, so tokens are reused for 50 minutes.
const tokenCache = new Map<string, { value: string; until: number }>();

export function vapidAuthorization(endpoint: string, nowSec = Math.floor(Date.now() / 1000)): string {
  const keys = loadVapid();
  const aud = new URL(endpoint).origin;
  const cached = tokenCache.get(aud);
  if (cached && cached.until > nowSec && cached.value.endsWith(`k=${keys.publicKey}`)) return cached.value;
  const header = b64url(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64url(Buffer.from(JSON.stringify({ aud, exp: nowSec + 12 * 3600, sub: VAPID_SUBJECT })));
  const key = crypto.createPrivateKey({ key: keys.privateJwk, format: "jwk" });
  const sig = crypto.sign("sha256", Buffer.from(`${header}.${claims}`), { key, dsaEncoding: "ieee-p1363" });
  const value = `vapid t=${header}.${claims}.${b64url(sig)}, k=${keys.publicKey}`;
  tokenCache.set(aud, { value, until: nowSec + 50 * 60 });
  return value;
}

export function listSubscriptions(): PushSubscriptionRecord[] {
  const raw = store?.getSetting(SUBS_KEY);
  if (!raw) return [];
  try {
    const list = JSON.parse(raw) as PushSubscriptionRecord[];
    return Array.isArray(list) ? list.filter((s) => s && typeof s.endpoint === "string" && s.keys?.p256dh && s.keys?.auth) : [];
  } catch {
    return [];
  }
}

function saveSubscriptions(list: PushSubscriptionRecord[]) {
  store?.setSetting(SUBS_KEY, JSON.stringify(list.slice(-20)));
}

export function isValidSubscription(sub: unknown): sub is { endpoint: string; keys: { p256dh: string; auth: string } } {
  if (!sub || typeof sub !== "object") return false;
  const s = sub as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  if (typeof s.endpoint !== "string" || !/^https:\/\//.test(s.endpoint)) return false;
  if (typeof s.keys?.p256dh !== "string" || typeof s.keys?.auth !== "string") return false;
  return fromB64url(s.keys.p256dh).length === 65 && fromB64url(s.keys.auth).length === 16;
}

export function addSubscription(sub: { endpoint: string; keys: { p256dh: string; auth: string } }, label?: string, deviceId?: string) {
  const list = listSubscriptions().filter((s) => s.endpoint !== sub.endpoint);
  list.push({ endpoint: sub.endpoint, keys: sub.keys, label: label?.slice(0, 80), deviceId, createdAt: new Date().toISOString() });
  saveSubscriptions(list);
}

export function removeSubscription(endpoint: string) {
  saveSubscriptions(listSubscriptions().filter((s) => s.endpoint !== endpoint));
}

export const ON_THIS_MAC = "this-mac";

/**
 * Also drops those nobody knows the device of: one of them may be its. A browser that still wants its pushes hands
 * in its subscription again when Bridge is opened (repairPushSubscription).
 */
export function removeSubscriptionsOf(deviceId: string) {
  saveSubscriptions(listSubscriptions().filter((s) => s.deviceId && s.deviceId !== deviceId));
}

export interface PushResult {
  endpoint: string;
  status: number;
  error?: string;
}

/** Send one JSON payload to the stored subscriptions, or those `to` picks. Expired ones (404/410) are dropped. */
export async function sendWebPush(
  payload: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
  to: (sub: PushSubscriptionRecord) => boolean = () => true
): Promise<PushResult[]> {
  const subs = listSubscriptions().filter(to);
  if (subs.length === 0) return [];
  const body = Buffer.from(JSON.stringify(payload));
  const results = await Promise.all(
    subs.map(async (sub): Promise<PushResult> => {
      try {
        const encrypted = encryptPayload(body, fromB64url(sub.keys.p256dh), fromB64url(sub.keys.auth));
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 8000);
        timer.unref?.();
        const res = await fetchImpl(sub.endpoint, {
          method: "POST",
          headers: {
            Authorization: vapidAuthorization(sub.endpoint),
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/octet-stream",
            TTL: "3600",
            Urgency: "high",
          },
          body: new Uint8Array(encrypted),
          signal: ac.signal,
        }).finally(() => clearTimeout(timer));
        const text = res.ok ? "" : await res.text().catch(() => "");
        return { endpoint: sub.endpoint, status: res.status, error: res.ok ? undefined : text.slice(0, 200) };
      } catch (err) {
        return { endpoint: sub.endpoint, status: 0, error: err instanceof Error ? err.message : String(err) };
      }
    })
  );
  const gone = new Set(results.filter((r) => r.status === 404 || r.status === 410).map((r) => r.endpoint));
  if (gone.size > 0) saveSubscriptions(listSubscriptions().filter((s) => !gone.has(s.endpoint)));
  return results;
}
