// From Bridge through the relay (push-relay/relay.mjs) to a made-up Apple. Nothing here can reach the real one.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import type http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { killAllTrackedChildren } from "./adapters/proc.js";
import { HERE, isolate, MAC2, PHONE, startBridge } from "./device-kit.js";
import { deliverPush, forgetAsk, sendPushNotification } from "./notify.js";
import { updateSettings } from "./settings.js";
import { addSubscription } from "./webpush.js";

const relayFile = new URL("../push-relay/relay.mjs", import.meta.url).href;
const { APPLE, KINDS, PER_HOUR, appleConnection, createRelay, parseSend, whoisBy } = await import(relayFile);

const KEY = crypto.randomBytes(32).toString("base64url");
const TOKEN = "ab".repeat(32);
const THREAD = "0acdc3ca-781b-4e0e-bad7-2e7b9936e97e";
const TOPIC = "com.example.phone";
const dir = isolate("phone-push");
const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });

interface Got {
  headers: http2.IncomingHttpHeaders;
  body: any;
}

/** Apple over plain HTTP/2. `say` decides on the answer; null: none at all. */
async function fakeApple() {
  const got: Got[] = [];
  const sessions = new Set<http2.ServerHttp2Session>();
  const a = {
    got,
    say: (_: Got): { status: number; reason?: string } | null => ({ status: 200 }),
    slow: 0,
    origin: "",
    hangUp: () => sessions.forEach((s) => s.destroy()),
    stop: () => (a.hangUp(), server.close()),
  };
  const server = http2.createServer();
  server.on("session", (s) => (sessions.add(s), s.on("close", () => sessions.delete(s)), s.on("error", () => {})));
  server.on("stream", (stream, headers) => {
    let text = "";
    stream.on("error", () => {});
    stream.on("data", (d) => (text += d));
    stream.on("end", () => {
      const g = { headers, body: JSON.parse(text) };
      got.push(g);
      const r = a.say(g);
      if (!r) return;
      const answer = () => {
        if (stream.destroyed) return;
        stream.respond({ ":status": r.status });
        stream.end(r.reason ? JSON.stringify({ reason: r.reason }) : "");
      };
      a.slow ? setTimeout(answer, a.slow) : answer();
    });
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  a.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return a;
}

let apple: Awaited<ReturnType<typeof fakeApple>>;
let relay: http.Server;
let url: string;
let clock: number;
let node: string | null;
let logged: string[];
const apnsFile = path.join(dir, "apns.json");
const relayConfig = path.join(dir, "push-relay.json");

before(() => {
  fs.writeFileSync(path.join(dir, "key.p8"), privateKey.export({ type: "pkcs8", format: "pem" }));
  fs.writeFileSync(apnsFile, JSON.stringify({ keyPath: path.join(dir, "key.p8"), keyId: "KEYID", teamId: "TEAMID", topic: "com.example.other" }));
  process.env.BRIDGE_PUSH_RELAY_FILE = relayConfig;
});
after(() => {
  delete process.env.BRIDGE_PUSH_RELAY_FILE;
  killAllTrackedChildren();
});

beforeEach(async () => {
  apple = await fakeApple();
  clock = Date.now();
  node = "nMAC";
  logged = [];
  relay = createRelay(
    { nodes: ["nMAC", "nSELF"], keyHash: crypto.createHash("sha256").update(KEY).digest("hex"), topic: TOPIC, apnsFile },
    { whois: async () => node, apple: appleConnection({ production: apple.origin, sandbox: apple.origin }, 400), now: () => clock, log: (l: string) => logged.push(l) }
  );
  await once(relay.listen(0, "127.0.0.1"), "listening");
  url = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
  fs.writeFileSync(relayConfig, JSON.stringify({ url, key: KEY }));
});
afterEach(() => {
  relay.closeAllConnections();
  relay.close();
  apple.stop();
});

const call = async (body: unknown, { key = KEY, method = "POST", at = "/send" } = {}) => {
  const res = await fetch(url + at, { method, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as any };
};
const waiting = { token: TOKEN, env: "production", kind: "waiting", threadId: THREAD };

describe("the relay", () => {
  it("sends its own sentence and the number of the session, signed for this app", async () => {
    assert.deepEqual(await call(waiting), { status: 200, json: { result: "ok", status: 200, reason: "" } });
    const [{ headers, body }] = apple.got;
    assert.deepEqual(body, { aps: { alert: { body: "답을 기다리는 세션이 있습니다" }, sound: "default", "thread-id": THREAD }, threadId: THREAD, kind: "waiting" });
    assert.equal(headers[":path"], `/3/device/${TOKEN}`);
    assert.equal(headers["apns-topic"], TOPIC);
    assert.equal(headers["apns-push-type"], "alert");
    assert.equal(headers["apns-collapse-id"], `ask:${THREAD}`);
    const [head, claims, sig] = String(headers.authorization).replace("bearer ", "").split(".");
    assert.deepEqual(JSON.parse(Buffer.from(head, "base64url").toString()), { alg: "ES256", kid: "KEYID" });
    assert.equal(JSON.parse(Buffer.from(claims, "base64url").toString()).iss, "TEAMID");
    assert.ok(crypto.verify("sha256", Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url")));
  });

  it("points at Apple and nowhere else unless told so", () => {
    assert.deepEqual(APPLE, { production: "https://api.push.apple.com", sandbox: "https://api.sandbox.push.apple.com" });
  });

  it("takes no text of the caller, in no field", async () => {
    const bad = [
      { ...waiting, title: "rm -rf" },
      { ...waiting, aps: {} },
      { ...waiting, kind: "hello" },
      { ...waiting, kind: "toString" },
      { ...waiting, kind: ["waiting"] },
      { ...waiting, threadId: "read this: my secret" },
      { ...waiting, threadId: `${THREAD}\n` },
      { ...waiting, threadId: null },
      { ...waiting, env: "constructor" },
      { ...waiting, token: "../../x" },
      { ...waiting, token: TOKEN.toUpperCase() },
      { ...waiting, token: "ab" },
      [],
      null,
      "{",
    ];
    for (const b of bad) assert.equal((await call(b)).status, 400, JSON.stringify(b));
    assert.equal((await call(JSON.stringify(waiting) + " ".repeat(2000))).status, 413);
    assert.equal(apple.got.length, 0);
    for (const kind of Object.keys(KINDS)) assert.ok(parseSend({ ...waiting, kind }), kind);
  });

  it("answers only the two Macs, and only with the key", async () => {
    assert.equal((await call(waiting, { key: "x".repeat(43) })).status, 401);
    assert.equal((await call(waiting, { key: "" })).status, 401);
    assert.equal((await call(null, { method: "GET", at: "/health" })).status, 200);
    assert.equal((await call(null, { method: "GET", at: "/health", key: "wrong" })).status, 401);
    assert.equal((await call(waiting, { at: "/other" })).status, 404);
    // Another device of the same account, then one Tailscale does not know, both with the right key.
    for (const other of ["nPHONE", null]) {
      clock += 10 * 60_000;
      node = other;
      assert.equal((await call(waiting)).status, 403);
    }
    // Tailscale did not answer in time: asked again at once.
    node = "nSELF";
    assert.equal((await call(waiting)).status, 200);
    assert.equal(apple.got.length, 1);
  });

  it("asks Tailscale for the device itself, not for a router in front of it", async () => {
    const bin = path.join(dir, "tailscale");
    const node = { StableID: "nMAC", Addresses: ["100.64.0.9/32"], AllowedIPs: ["100.64.0.9/32", "192.168.0.0/24"] };
    fs.writeFileSync(bin, `#!/bin/sh\n[ "$3" = 100.64.0.7 ] && exit 1\necho '${JSON.stringify({ Node: node })}'\n`, { mode: 0o755 });
    assert.equal(await whoisBy(bin)("100.64.0.9"), "nMAC");
    assert.equal(await whoisBy(bin)("192.168.0.20"), null);
    assert.equal(await whoisBy(bin)("100.64.0.7"), null);
    assert.equal(await whoisBy(path.join(dir, "missing"))("100.64.0.9"), null);
  });

  it("lets one that hangs not take the others with it, nor ring twice for them", async () => {
    await call(waiting);
    const other = "0acdc3ca-781b-4e0e-bad7-000000000002";
    let late: Promise<{ json: any }> | null = null;
    apple.slow = 250;
    apple.say = (g) => (g.body.threadId === THREAD ? null : { status: 200 });
    const hangs = call(waiting);
    await new Promise((r) => setTimeout(r, 300));
    late = call({ ...waiting, threadId: other });
    assert.equal((await hangs).json.reason, "timeout");
    assert.equal((await late).json.result, "ok");
    assert.equal(apple.got.filter((g) => g.body.threadId === other).length, 1);
  });

  it("does not wait twice for an Apple that cannot be reached", async () => {
    const sockets: net.Socket[] = [];
    const dead = net.createServer((s) => void sockets.push(s));
    await once(dead.listen(0, "127.0.0.1"), "listening");
    const c = appleConnection({ production: `http://127.0.0.1:${(dead.address() as AddressInfo).port}` }, 300);
    const from = Date.now();
    const both = await Promise.allSettled([c.post("production", {}, "{}"), new Promise((r) => setTimeout(r, 200)).then(() => c.post("production", {}, "{}"))]);
    assert.deepEqual(both.map((r) => r.status), ["rejected", "rejected"]);
    assert.ok(Date.now() - from < 700, `${Date.now() - from} ms`);
    c.close();
    sockets.forEach((s) => s.destroy());
    dead.close();
  });

  it("holds to its limit an hour, and many ends leave room for a waiting session", async () => {
    for (let i = 0; i < PER_HOUR.ends; i++) assert.equal((await call({ ...waiting, kind: "done" })).status, 200);
    assert.equal((await call({ ...waiting, kind: "done" })).status, 429);
    assert.equal((await call({ ...waiting, kind: "report" })).status, 429);
    for (let i = PER_HOUR.ends; i < PER_HOUR.all; i++) assert.equal((await call(waiting)).status, 200);
    assert.equal((await call(waiting)).status, 429);
    assert.equal(apple.got.length, PER_HOUR.all);
    clock += 3_600_001;
    assert.equal((await call(waiting)).status, 200);
  });

  it("tells a phone that is gone from an Apple that has trouble", async () => {
    for (const [status, reason, result] of [
      [410, "Unregistered", "gone"],
      [400, "BadDeviceToken", "gone"],
      [400, "DeviceTokenNotForTopic", "gone"],
      [403, "InvalidProviderToken", "error"],
      [400, "TopicDisallowed", "error"],
      [429, "TooManyRequests", "error"],
      [503, "", "error"],
    ] as const) {
      apple.say = () => ({ status, reason });
      assert.deepEqual((await call(waiting)).json, { result, status, reason });
    }
    apple.say = () => null;
    assert.deepEqual((await call(waiting)).json, { result: "error", status: 0, reason: "timeout" });
    // The hanging connection is not used again.
    apple.say = () => ({ status: 200 });
    assert.equal((await call(waiting)).json.result, "ok");
  });

  it("gets over a connection Apple has closed", async () => {
    await call(waiting);
    apple.hangUp();
    assert.equal((await call(waiting)).json.result, "ok");
    assert.equal(apple.got.length, 2);
  });

  it("uses one token for 50 minutes, and a new key file after a refusal", async () => {
    const auth = () => apple.got.at(-1)!.headers.authorization;
    await call(waiting);
    const first = auth();
    clock += 49 * 60_000;
    await call(waiting);
    assert.equal(auth(), first);
    apple.say = () => ({ status: 403, reason: "InvalidProviderToken" });
    await call(waiting);
    apple.say = () => ({ status: 200 });
    await call(waiting);
    assert.notEqual(auth(), first);
  });

  it("writes neither tokens, sessions nor keys into its log", async () => {
    await call(waiting);
    assert.equal(logged.length, 1);
    assert.match(logged[0], / waiting production ok 200$/);
  });
});

/* ---------- Bridge ---------- */

let seq = 0;
describe("Bridge", () => {
  let b: Awaited<ReturnType<typeof startBridge>>;
  let phoneCookies: Record<string, string>;
  let webGot: string[];
  const realFetch = globalThis.fetch;
  const WEB = "https://web.example/";
  const keys = { p256dh: (() => { const e = crypto.createECDH("prime256v1"); return e.generateKeys().toString("base64url"); })(), auth: crypto.randomBytes(16).toString("base64url") };

  const register = async (ip: string) => {
    const reg = "/api/device-registration";
    const asked = await b.ask(ip, "POST", reg, { body: {} });
    const [req] = (await b.ask(HERE, "GET", "/api/devices")).json.requests;
    await b.ask(HERE, "POST", `/api/devices/requests/${req.id}/allow`, { body: { code: req.code } });
    return (await b.ask(ip, "GET", reg, { cookies: asked.cookies })).cookies;
  };
  const phone = (method: string, url: string, body?: unknown) => b.ask(PHONE, method, url, { cookies: phoneCookies, body });
  const on = () => phone("POST", "/api/push/app", { token: TOKEN, env: "production" });
  const notice = { event: "permission" as const, dedupeKey: "k", title: "Bridge 승인 필요 (비밀 제목)", body: "rm -rf 비밀", threadId: THREAD };

  beforeEach(async () => {
    b = await startBridge(path.join(dir, `p${++seq}.sqlite`));
    phoneCookies = await register(PHONE);
    webGot = [];
    globalThis.fetch = (async (to: string, init: RequestInit) => {
      if (!String(to).startsWith(WEB)) return realFetch(to, init);
      webGot.push(String(to).slice(WEB.length));
      return new Response("", { status: 201 });
    }) as typeof fetch;
    assert.equal((await phone("POST", "/api/push/subscribe", { subscription: { endpoint: `${WEB}phone`, keys }, label: "iPhone Safari" })).status, 200);
    addSubscription({ endpoint: `${WEB}desktop`, keys }, "Mac", "this-mac");
    addSubscription({ endpoint: `${WEB}unknown`, keys }, "old");
  });
  afterEach(async () => {
    globalThis.fetch = realFetch;
    await b.stop();
  });

  it("rings a phone once: its app instead of its browser, the other devices as before", async () => {
    await deliverPush(notice);
    assert.deepEqual(webGot.sort(), ["desktop", "phone", "unknown"]);
    assert.equal(apple.got.length, 0);

    assert.deepEqual((await phone("GET", "/api/push/app")).json, { available: true, registered: false });
    assert.equal((await on()).status, 200);
    assert.deepEqual((await phone("GET", "/api/push/app")).json, { available: true, registered: true });
    webGot = [];
    assert.deepEqual((await deliverPush(notice)).app, ["sent"]);
    assert.deepEqual(webGot.sort(), ["desktop", "unknown"]);
    assert.equal(apple.got.length, 1);
    assert.doesNotMatch(JSON.stringify(apple.got), /비밀|rm -rf/);

    assert.equal((await phone("DELETE", "/api/push/app")).status, 200);
    webGot = [];
    await deliverPush(notice);
    assert.deepEqual(webGot.sort(), ["desktop", "phone", "unknown"]);
    assert.equal(apple.got.length, 1);
  });

  it("goes back to the browser at once when the app is gone or the relay does not answer", async () => {
    await on();
    webGot = [];
    apple.say = () => ({ status: 503 });
    assert.deepEqual((await deliverPush(notice)).app, ["failed"]);
    assert.deepEqual(webGot.sort(), ["desktop", "phone", "unknown"]);
    assert.equal((await phone("GET", "/api/push/app")).json.registered, true);

    relay.closeAllConnections();
    relay.close();
    webGot = [];
    assert.deepEqual((await deliverPush(notice)).app, ["failed"]);
    assert.ok(webGot.includes("phone"));
  });

  it("forgets the app when Apple says it was removed", async () => {
    await on();
    apple.say = () => ({ status: 410, reason: "Unregistered" });
    webGot = [];
    assert.deepEqual((await deliverPush(notice)).app, ["gone"]);
    assert.ok(webGot.includes("phone"));
    assert.equal((await phone("GET", "/api/push/app")).json.registered, false);
    assert.deepEqual((await deliverPush(notice)).app, []);
  });

  it("keeps a new token that came in while the old one was found dead", async () => {
    await on();
    const next = "cd".repeat(32);
    let handedIn: Promise<unknown> | null = null;
    apple.say = () => null;
    const sending = deliverPush(notice);
    while (apple.got.length === 0) await new Promise((r) => setTimeout(r, 5));
    handedIn = phone("POST", "/api/push/app", { token: next, env: "production" });
    await handedIn;
    await sending;
    apple.say = (g) => (String(g.headers[":path"]).endsWith(TOKEN) ? { status: 410, reason: "Unregistered" } : { status: 200 });
    assert.deepEqual((await deliverPush(notice)).app, ["sent"]);
    assert.equal(apple.got.at(-1)!.headers[":path"], `/3/device/${next}`);
  });

  it("lets only a registered phone hand in a token, and only its own", async () => {
    const body = { token: TOKEN, env: "production" };
    assert.equal((await b.ask(HERE, "POST", "/api/push/app", { body })).status, 400);
    assert.equal((await b.ask(HERE, "DELETE", "/api/push/app")).status, 400);
    b.local.caller = { kind: "agent", threadId: null } as never;
    assert.equal((await b.ask(HERE, "POST", "/api/push/app", { body })).status, 403);
    b.local.caller = { kind: "user", window: true };
    assert.equal((await b.ask(MAC2, "POST", "/api/push/app", { body })).status, 401);
    for (const wrong of [{ token: "zz", env: "production" }, { token: TOKEN, env: "x" }, { token: TOKEN }, {}]) assert.equal((await phone("POST", "/api/push/app", wrong)).status, 400);
    await on();
    const mac2 = await register(MAC2);
    // Allowed in, but no phone.
    assert.equal((await b.ask(MAC2, "POST", "/api/push/app", { cookies: mac2, body })).status, 400);
    assert.equal((await b.ask(MAC2, "DELETE", "/api/push/app", { cookies: mac2 })).status, 400);
    assert.equal((await phone("GET", "/api/push/app")).json.registered, true);
  });

  it("ends with the registration of the phone", async () => {
    await on();
    const [d] = (await b.ask(HERE, "GET", "/api/devices")).json.devices;
    assert.equal((await b.ask(HERE, "DELETE", `/api/devices/${d.id}`)).status, 200);
    webGot = [];
    assert.deepEqual((await deliverPush(notice)).app, []);
    assert.equal(apple.got.length, 0);
    assert.ok(!webGot.includes("phone"));
  });

  it("says so when there is no relay, and refuses to be turned on", async () => {
    fs.rmSync(relayConfig);
    assert.deepEqual((await phone("GET", "/api/push/app")).json, { available: false, registered: false });
    const r = await on();
    assert.deepEqual([r.status, r.json.code], [503, "push_unavailable"]);
    assert.equal((await phone("POST", "/api/push/app/test", {})).json.code, "push_unavailable");
  });

  it("still rings when a schedule names no proper session", async () => {
    await on();
    for (const threadId of ["", "Schedule 1"]) assert.deepEqual((await deliverPush({ ...notice, event: "error", threadId })).app, ["sent"]);
    assert.deepEqual(apple.got.map((g) => g.body.threadId), [undefined, undefined]);
  });

  it("rings again for the next request once the last one was answered, and for an error after an end", async () => {
    await on();
    const inTest = process.env.NODE_TEST_CONTEXT;
    delete process.env.NODE_TEST_CONTEXT;
    try {
      const n = { ...notice, dedupeKey: "perm:t1" };
      sendPushNotification(n);
      sendPushNotification(n);
      forgetAsk("perm:t1");
      sendPushNotification({ ...n, event: "question" });
      const end = { ...notice, dedupeKey: "done:t1" };
      sendPushNotification({ ...end, event: "done", elapsedMs: 1e6 });
      sendPushNotification({ ...end, event: "error" });
      sendPushNotification({ ...end, event: "error" });
    } finally {
      process.env.NODE_TEST_CONTEXT = inTest;
    }
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(apple.got.map((g) => g.body.kind).sort(), ["done", "failed", "waiting", "waiting"]);
  });

  it("sends a test to the phone that asks", async () => {
    assert.equal((await phone("POST", "/api/push/app/test", {})).status, 409);
    await on();
    webGot = [];
    assert.deepEqual((await phone("POST", "/api/push/app/test", {})).json, { ok: true, result: "sent" });
    assert.deepEqual(apple.got[0].body, { aps: { alert: { body: KINDS.test.text }, sound: "default" }, kind: "test" });
    assert.deepEqual(webGot, []);
    const status = (await phone("GET", "/api/push/status")).json;
    assert.equal(status.appOnThisDevice, true);
    assert.deepEqual(status.apps.map((a: { name: string }) => a.name), ["phone"]);
    assert.ok(!JSON.stringify(status).includes(TOKEN));
    assert.equal((await b.ask(HERE, "GET", "/api/push/status")).json.appOnThisDevice, false);
  });

  it("follows the settings of the web push when a real run ends", async () => {
    await on();
    process.env.CLAUDE_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/fake-claude.mjs");
    process.env.PATH = `${path.dirname(process.execPath)}:${process.env.PATH}`;
    process.env.FAKE_CLAUDE_COMMANDS = "1";
    // Pushes are off in tests; this one has nowhere real to send to.
    const inTest = process.env.NODE_TEST_CONTEXT;
    delete process.env.NODE_TEST_CONTEXT;
    try {
      const project = b.db.createProject({ name: "p", cwd: process.env.HOME!, group_name: "개발" } as never);
      const run = async () => {
        const t = b.db.createThread({ project_id: project.id, title: "비밀 제목", primary_provider: "claude" });
        await b.ask(HERE, "POST", `/api/threads/${t.id}/messages`, { body: { prompt: "답하기: 비밀 답" } });
        while (!b.db.listTurns(t.id).some((x) => x.role === "primary" && x.status === "done")) await new Promise((r) => setTimeout(r, 20));
        await new Promise((r) => setTimeout(r, 150));
        return t.id;
      };
      await run();
      assert.equal(apple.got.length, 0, "a short answer does not ring");
      updateSettings({ notify: { doneMinSeconds: 0 } });
      const id = await run();
      assert.equal(apple.got.length, 1);
      assert.deepEqual(apple.got[0].body, { aps: { alert: { body: "세션이 끝났습니다" }, sound: "default", "thread-id": id }, threadId: id, kind: "done" });
      updateSettings({ notify: { events: { done: false } } });
      await run();
      assert.equal(apple.got.length, 1);

      // A bot's schedule rings for what it found however short it took, and for nothing else.
      updateSettings({ notify: { doneMinSeconds: 90, events: { done: true } } });
      apple.got.length = 0;
      const made = await b.ask(HERE, "POST", "/api/bots", { body: { name: "비밀 봇", role: "본다", project_id: project.id, provider: "claude", model: "sonnet", schedules: [{ name: "비밀 예약", prompt: "x", interval_minutes: 5, place: "fresh" }] } });
      const [job] = b.db.listSchedules();
      const scheduled = async (prompt: string) => {
        apple.got.length = 0;
        b.db.updateSchedule(job.id, { prompt });
        const { threadId } = (await b.ask(HERE, "POST", `/api/schedules/${job.id}/run`, { body: {} })).json;
        while (b.db.getSchedule(job.id)!.run_started_at) await new Promise((r) => setTimeout(r, 20));
        await new Promise((r) => setTimeout(r, 150));
        return [threadId, apple.got.map((g) => g.body.kind)];
      };
      const [found, kinds] = await scheduled("답하기: 비밀 결과");
      assert.deepEqual(kinds, ["done"]);
      assert.deepEqual(apple.got[0].body, { aps: { alert: { body: "세션이 끝났습니다" }, sound: "default", "thread-id": found }, threadId: found, kind: "done" });
      assert.deepEqual((await scheduled("답하기: [없음]"))[1], []);
      assert.deepEqual((await scheduled("답하기: [실패] 비밀 이유"))[1], ["failed"]);
      assert.deepEqual((await scheduled("답하기: [실패] 비밀 이유"))[1], [], "the same trouble once");
      assert.equal(made.status, 201);
      updateSettings({ notify: { events: { done: false } } });
      assert.deepEqual((await scheduled("답하기: 비밀 결과"))[1], [], "the switch counts for bots too");
    } finally {
      process.env.NODE_TEST_CONTEXT = inTest;
      process.env.CLAUDE_BIN = "/usr/bin/false";
      delete process.env.FAKE_CLAUDE_COMMANDS;
    }
  });
});
