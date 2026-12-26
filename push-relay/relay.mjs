// Sends Bridge's notices to the iPhone app through Apple. Runs on another Mac than Bridge, because Apple's push key
// can reach every app of the team and agents on Bridge's Mac can read what lies there. Setup: docs/phone-push.md.
//
// A key on Bridge's Mac can be read by those agents too. So this server takes no text: only which of its own
// sentences to send, and the number of a session. App, sentences and limits are fixed here. For the lock screen
// (Live Activity) it takes three numbers and nothing else.
//
//   node relay.mjs            reads ~/.config/bridge-push/config.json (or $BRIDGE_PUSH_CONFIG)
//
// No packages, on purpose: one file to copy.

import { execFile } from "node:child_process";
import { createHash, createPrivateKey, sign, timingSafeEqual } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import os from "node:os";
import { fileURLToPath } from "node:url";

/** `place`: a newer notice replaces the older one of the same session in the same place. */
export const KINDS = {
  waiting: { text: "답을 기다리는 세션이 있습니다", place: "ask" },
  expiring: { text: "답을 기다리는 요청이 곧 닫힙니다", place: "ask" },
  expired: { text: "답이 없어 요청이 닫혔습니다", place: "ask" },
  done: { text: "세션이 끝났습니다", place: "end" },
  failed: { text: "확인할 세션이 있습니다", place: "end" },
  report: { text: "하위 세션의 보고가 왔습니다", place: "report" },
  test: { text: "브릿지 알림이 연결되었습니다", place: "test" },
};

export const APPLE = { production: "https://api.push.apple.com", sandbox: "https://api.sandbox.push.apple.com" };

const HOUR = 3_600_000;
/** All together, and those that only tell of an end: many of them must not use up what a waiting session needs. */
export const PER_HOUR = { all: 120, ends: 80 };
/**
 * The lock screen has a count of its own, so that it never takes the place of a notice. Apple holds back an app that
 * sends too much with priority 10 and does not say how much that is; 5 does not count. Past `urgent` it goes with 5.
 */
export const LIVE_PER_HOUR = { all: 240, urgent: 20 };
/** Without news for this long the phone shows that the numbers are old. Bridge repeats them before (server/phone-live.ts). */
export const STALE_S = 3600;
/** A phone that was off still has to hear that it is over: longer than one can stand on the lock screen. */
const END_TTL_S = 12 * 3600;
const MAX_BODY = 1024;
/** Apple refuses a token older than an hour, and new ones that come faster than every 20 minutes. */
const JWT_MS = 50 * 60_000;
const IDLE_MS = 5 * 60_000;
/** Bridge waits 9 seconds (server/phone-push.ts). */
const APPLE_TIMEOUT_MS = 6_000;
const TAILSCALE_TIMEOUT_MS = 2_500;
const KNOWN_MS = 5 * 60_000;
const UNKNOWN_MS = 30_000;
const TTL_S = 3600;

const sha256 = (s) => createHash("sha256").update(s).digest();
const home = (p) => p.replace(/^~(?=\/)/, os.homedir());
const own = (o, k) => typeof k === "string" && Object.hasOwn(o, k);

/** What Bridge asks for, or null. Anything that is not known is refused: no field may carry other text. */
export function parseSend(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (Object.keys(body).some((k) => !["token", "env", "kind", "threadId"].includes(k))) return null;
  const { token, env, kind, threadId } = body;
  if (typeof token !== "string" || !/^(?:[0-9a-f]{2}){32,100}$/.test(token)) return null;
  if (!own(APPLE, env) || !own(KINDS, kind)) return null;
  if (threadId !== undefined && (typeof threadId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(threadId))) return null;
  return { token, env, kind, threadId };
}

const count = (n) => Number.isInteger(n) && n >= 0 && n <= 999;

/**
 * What the lock screen is to show, or null: { token, env, event: "update", running, waiting, since?, urgent? } or
 * { token, env, event: "end" }. `since` is a time in seconds, of the last 30 days: no room for anything else.
 */
export function parseLive(body, now = Date.now()) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { token, env, event, running, waiting, since, urgent } = body;
  const fields = event === "update" ? ["token", "env", "event", "running", "waiting", "since", "urgent"] : event === "end" ? ["token", "env", "event"] : [];
  if (Object.keys(body).some((k) => !fields.includes(k))) return null;
  // Longer than that of a notice; Apple names no length.
  if (typeof token !== "string" || !/^(?:[0-9a-f]{2}){32,200}$/.test(token) || !own(APPLE, env)) return null;
  if (event === "end") return { token, env, event };
  if (!count(running) || !count(waiting)) return null;
  const s = now / 1000;
  if (since !== undefined && !(Number.isInteger(since) && since > s - 30 * 86_400 && since < s + 600)) return null;
  if (urgent !== undefined && typeof urgent !== "boolean") return null;
  return { token, env, event, running, waiting, since, urgent: urgent === true };
}

/** The names in content-state are those of BridgeWork.ContentState in the app. */
export function livePayload({ event, running, waiting, since }, now = Date.now()) {
  const s = Math.floor(now / 1000);
  // Over: Bridge has shown that for two minutes already. A date that has passed takes it off the lock screen.
  if (event === "end") return { aps: { timestamp: s, event, "content-state": { running: 0, waiting: 0 }, "dismissal-date": s - 1 } };
  return { aps: { timestamp: s, event, "content-state": { running, waiting, ...(since === undefined ? {} : { since }) }, "stale-date": s + STALE_S } };
}

export function applePayload({ kind, threadId }) {
  return {
    aps: { alert: { body: KINDS[kind].text }, sound: "default", ...(threadId ? { "thread-id": threadId } : {}) },
    ...(threadId ? { threadId } : {}),
    kind,
  };
}

/** Apple's token, made from the key file that `apnsFile` names. Read anew each time, so a changed key is picked up. */
export function providerToken(apnsFile, now = Date.now) {
  let made = null;
  return {
    get() {
      if (made && now() - made.at < JWT_MS) return made.jwt;
      const { keyPath, keyId, teamId } = JSON.parse(readFileSync(home(apnsFile), "utf8"));
      const key = createPrivateKey(readFileSync(home(keyPath), "utf8"));
      const part = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
      const text = `${part({ alg: "ES256", kid: keyId })}.${part({ iss: teamId, iat: Math.floor(now() / 1000) })}`;
      made = { jwt: `${text}.${sign("sha256", Buffer.from(text), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`, at: now() };
      return made.jwt;
    },
    drop() {
      made = null;
    },
  };
}

/** One HTTP/2 connection to each of Apple's servers, closed after five idle minutes. */
export function appleConnection(origins = APPLE, timeoutMs = APPLE_TIMEOUT_MS) {
  const open = new Map();
  const drop = (env, s) => {
    const e = open.get(env);
    if (!e || (s && e.s !== s)) return;
    clearTimeout(e.idle);
    open.delete(env);
  };
  const session = (env) => {
    let e = open.get(env);
    const alive = Boolean(e && !e.s.closed && !e.s.destroyed);
    // One that is still being made is not an old one: when it fails, a second try would only wait again.
    const reused = alive && !e.s.connecting;
    if (!alive) {
      const s = http2.connect(origins[env]);
      e = { s, idle: undefined };
      open.set(env, e);
      s.on("error", () => drop(env, s));
      s.on("goaway", () => drop(env, s));
      s.on("close", () => drop(env, s));
    }
    clearTimeout(e.idle);
    const { s } = e;
    e.idle = setTimeout(() => (drop(env, s), s.close()), IDLE_MS);
    e.idle.unref();
    return { s, reused };
  };
  const once = (env, headers, body, until) => {
    const { s, reused } = session(env);
    return new Promise((resolve, reject) => {
      const fail = (message, again) => reject(Object.assign(new Error(message), { again }));
      let status = 0;
      let text = "";
      let req;
      const timer = setTimeout(() => {
        fail("timeout", false);
        // Not used again. A connection that hangs while it is made does not end by closing the request, it has to go
        // as a whole. One that works may be busy with others: they get their own time.
        drop(env, s);
        if (s.connecting) return s.destroy();
        req.close(http2.constants.NGHTTP2_CANCEL);
        s.close();
        setTimeout(() => s.destroy(), timeoutMs).unref();
      }, until - Date.now());
      try {
        req = s.request({ ":method": "POST", ...headers });
      } catch {
        clearTimeout(timer);
        drop(env, s);
        return fail("connection", reused);
      }
      req.setEncoding("utf8");
      req.on("response", (h) => (status = Number(h[":status"])));
      req.on("data", (d) => (text += d));
      req.on("end", () => status && resolve({ status, text }));
      req.on("error", () => {});
      req.on("close", () => {
        clearTimeout(timer);
        // Only an old connection that broke before any answer is worth a second try.
        fail("connection", reused && !status);
      });
      req.end(body);
    });
  };
  return {
    async post(env, headers, body) {
      const until = Date.now() + timeoutMs;
      try {
        return await once(env, headers, body, until);
      } catch (err) {
        if (!err.again) throw err;
        return once(env, headers, body, until);
      }
    },
    close() {
      for (const { s, idle } of open.values()) (clearTimeout(idle), s.destroy());
      open.clear();
    },
  };
}

/** Tailscale's id of the device an address belongs to. Not of a router for the network it is in. */
export function whoisBy(bin) {
  return (ip) =>
    new Promise((resolve) => {
      execFile(bin, ["whois", "--json", ip], { timeout: TAILSCALE_TIMEOUT_MS, maxBuffer: 1 << 20 }, (err, out) => {
        try {
          const node = err ? null : JSON.parse(out).Node;
          resolve(node?.Addresses?.some((a) => a.split("/")[0] === ip) ? node.StableID || null : null);
        } catch {
          resolve(null);
        }
      });
    });
}

/**
 * config: { nodes: StableIDs that may call, keyHash: SHA-256 (hex) of the caller's key, topic, apnsFile }
 */
export function createRelay(config, { whois, apple = appleConnection(), now = Date.now, log = console.log } = {}) {
  const nodes = new Set(config.nodes);
  const keyHash = Buffer.from(String(config.keyHash), "hex");
  if (nodes.size === 0 || keyHash.length !== 32 || !config.topic || !config.apnsFile) throw new Error("config: nodes, keyHash, topic and apnsFile are needed");
  const jwt = providerToken(config.apnsFile, now);
  const known = new Map();
  const asking = new Map();
  let sent = [];
  let live = [];

  const allowed = async (ip) => {
    const k = known.get(ip);
    if (k && now() < k.until) return k.ok;
    let p = asking.get(ip);
    if (!p) {
      p = whois(ip).then((id) => {
        const ok = Boolean(id) && nodes.has(id);
        if (known.size > 100) known.clear();
        // No answer is not remembered: Tailscale may only have been slow.
        if (id) known.set(ip, { ok, until: now() + (ok ? KNOWN_MS : UNKNOWN_MS) });
        return ok;
      });
      asking.set(ip, p);
      p.finally(() => asking.delete(ip));
    }
    return p;
  };

  const takeTurn = (kind) => {
    const from = now() - HOUR;
    sent = sent.filter((x) => x.at > from);
    const ends = KINDS[kind].place !== "ask";
    if (sent.length >= PER_HOUR.all) return false;
    if (ends && sent.filter((x) => x.ends).length >= PER_HOUR.ends) return false;
    sent.push({ at: now(), ends });
    return true;
  };

  /** The priority it goes with, or null when there were too many. */
  const takeLiveTurn = (m) => {
    const from = now() - HOUR;
    live = live.filter((x) => x.at > from);
    // Without the end the last numbers would stay: it has some room of its own.
    if (live.length >= LIVE_PER_HOUR.all + (m.event === "end" ? 60 : 0)) return null;
    const urgent = Boolean(m.urgent) && live.filter((x) => x.urgent).length < LIVE_PER_HOUR.urgent;
    live.push({ at: now(), urgent });
    return urgent ? "10" : "5";
  };

  const send = (m) =>
    toApple(m, m.kind, applePayload(m), {
      "apns-topic": config.topic,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-expiration": String(Math.floor(now() / 1000) + TTL_S),
      "apns-collapse-id": m.threadId ? `${KINDS[m.kind].place}:${m.threadId}` : m.kind,
    });

  const sendLive = (m, priority) =>
    toApple(m, `live-${m.event} p${priority}`, livePayload(m, now()), {
      "apns-topic": `${config.topic}.push-type.liveactivity`,
      "apns-push-type": "liveactivity",
      "apns-priority": priority,
      "apns-expiration": String(Math.floor(now() / 1000) + (m.event === "end" ? END_TTL_S : STALE_S)),
    });

  const toApple = async (m, name, payload, headers) => {
    let status = 0;
    let reason = "";
    try {
      const r = await apple.post(m.env, { ":path": `/3/device/${m.token}`, authorization: `bearer ${jwt.get()}`, ...headers, "content-type": "application/json" }, JSON.stringify(payload));
      status = r.status;
      if (status !== 200) reason = String(JSON.parse(r.text || "{}").reason ?? "").replace(/[^A-Za-z]/g, "").slice(0, 40);
    } catch (err) {
      reason = status ? "" : err.message === "timeout" || err.message === "connection" ? err.message : "key";
    }
    // The next one gets a new token: the key may have been changed.
    if (status === 403) jwt.drop();
    const result = status === 200 ? "ok" : status === 410 || ["Unregistered", "BadDeviceToken", "DeviceTokenNotForTopic"].includes(reason) ? "gone" : "error";
    log(`${new Date(now()).toISOString()} ${name} ${m.env} ${result} ${status} ${reason}`.trimEnd());
    return { result, status, reason };
  };

  const answer = (res, status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), "cache-control": "no-store", ...(status >= 400 ? { connection: "close" } : {}) });
    res.end(text);
  };

  const handle = async (req, res) => {
    const ip = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
    if (!(await allowed(ip))) return answer(res, 403, { error: "device" });
    const given = /^Bearer ([\x21-\x7e]{1,200})$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
    if (!timingSafeEqual(sha256(given), keyHash)) return answer(res, 401, { error: "key" });
    if (req.method === "GET" && req.url === "/health") {
      const from = now() - HOUR;
      // `live`: Bridge offers the lock screen only when this server knows /live.
      return answer(res, 200, { ok: true, lastHour: sent.filter((x) => x.at > from).length, live: true });
    }
    const forLive = req.url === "/live";
    if (req.method !== "POST" || (req.url !== "/send" && !forLive)) return answer(res, 404, { error: "address" });
    let text = "";
    req.setEncoding("utf8");
    for await (const d of req.iterator({ destroyOnReturn: false })) if ((text += d).length > MAX_BODY) return answer(res, 413, { error: "size" });
    let m = null;
    try {
      m = forLive ? parseLive(JSON.parse(text), now()) : parseSend(JSON.parse(text));
    } catch {
      // refused below
    }
    if (!m) return answer(res, 400, { error: "message" });
    if (forLive) {
      const priority = takeLiveTurn(m);
      if (priority) return answer(res, 200, await sendLive(m, priority));
      log(`${new Date(now()).toISOString()} live-${m.event} over the limit`);
      return answer(res, 429, { error: "limit" });
    }
    if (!takeTurn(m.kind)) {
      log(`${new Date(now()).toISOString()} ${m.kind} over the limit`);
      return answer(res, 429, { error: "limit" });
    }
    return answer(res, 200, await send(m));
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else answer(res, 500, { error: "server" });
    });
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  server.maxConnections = 20;
  server.on("close", () => apple.close());
  return server;
}

function main() {
  const file = process.env.BRIDGE_PUSH_CONFIG || "~/.config/bridge-push/config.json";
  const config = JSON.parse(readFileSync(home(file), "utf8"));
  const port = Number(config.port);
  // Never all addresses: only the one of the tailnet (100.64.0.0/10).
  if (!/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(config.listen ?? "") || !(port > 1023 && port < 65536)) throw new Error("config: listen has to be this Mac's Tailscale address, port a number above 1023");
  const server = createRelay(config, { whois: whoisBy(config.tailscale || "/opt/homebrew/bin/tailscale") });
  const listen = () => server.listen(port, config.listen);
  server.on("listening", () => console.log(`${new Date().toISOString()} listening on ${config.listen}:${port}`));
  server.on("error", (err) => {
    // After a restart of the Mac, Tailscale comes up later.
    if (err.code !== "EADDRNOTAVAIL") throw err;
    setTimeout(listen, 10_000);
  });
  for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => process.exit(0));
  listen();
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
