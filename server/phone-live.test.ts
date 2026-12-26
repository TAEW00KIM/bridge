// The lock screen of the phone, from Bridge through the relay to a made-up Apple. The clock is made up too.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { killAllTrackedChildren } from "./adapters/proc.js";
import { HERE, isolate, MAC2, PHONE, startBridge } from "./device-kit.js";
import { deliverPush } from "./notify.js";
import { liveAvailable, PhoneLive, type LiveMessage, type LiveWork } from "./phone-live.js";
import type { PhoneResult } from "./phone-push.js";

const relayFile = new URL("../push-relay/relay.mjs", import.meta.url).href;
const { appleConnection, createRelay, LIVE_PER_HOUR, parseLive, PER_HOUR } = await import(relayFile);

const KEY = crypto.randomBytes(32).toString("base64url");
const TOKEN = "ab".repeat(80);
const NEXT = "cd".repeat(80);
const NOTICES = "ef".repeat(32);
const THREAD = "0acdc3ca-781b-4e0e-bad7-2e7b9936e97e";
const TOPIC = "com.example.phone";
const dir = isolate("phone-live");
const relayConfig = path.join(dir, "push-relay.json");
const apnsFile = path.join(dir, "apns.json");
const SEC = 1000;
const MIN = 60 * SEC;

/** Time that goes on only when it is told to, with the timers that come due on the way. */
function madeUpTime() {
  let at = Date.now();
  let timers: Array<{ at: number; fn: () => void }> = [];
  return {
    now: () => at,
    later: (fn: () => void, ms: number) => {
      const t = { at: at + ms, fn };
      timers.push(t);
      return () => void (timers = timers.filter((x) => x !== t));
    },
    waiting: () => timers.length,
    async pass(ms: number, settle: () => Promise<void> = () => new Promise((r) => setImmediate(r))) {
      const end = at + ms;
      for (;;) {
        await settle();
        const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers = timers.filter((x) => x !== next);
        at = Math.max(at, next.at);
        next.fn();
      }
      at = end;
      await settle();
    },
    /** The Mac slept: the clock went on, the timers did not. */
    sleep(ms: number) {
      at += ms;
      for (const t of timers) t.at += ms;
    },
  };
}

describe("when the lock screen is brought up to date", () => {
  let time: ReturnType<typeof madeUpTime>;
  let work: LiveWork;
  let got: Array<{ at: number; token: string } & LiveMessage>;
  let kept: Map<string, string>;
  let say: () => PhoneResult | Promise<PhoneResult>;
  let live: PhoneLive;
  let start: number;
  let broken = false;
  const make = () =>
    new PhoneLive({
      store: { getSetting: (k: string) => kept.get(k) ?? null, setSetting: (k: string, v: string) => void kept.set(k, v) } as never,
      look: () => {
        if (broken) throw new Error("database is locked");
        return work;
      },
      now: time.now,
      later: time.later,
      post: async (p, m) => (got.push({ at: time.now() - start, token: p.token, ...m }), say()),
    });
  const change = (w: Partial<LiveWork>) => ((work = { ...work, ...w }), live.wake());
  const brief = () => got.map((g) => (g.event === "end" ? [g.at / SEC, "end"] : [g.at / SEC, g.running, g.waiting, g.urgent]));

  beforeEach(async () => {
    time = madeUpTime();
    start = time.now();
    work = { running: 1, waiting: 0, since: 1000 };
    got = [];
    kept = new Map();
    say = () => "sent";
    live = make();
    assert.ok(live.add("d1", TOKEN, "production"));
    await time.pass(10 * SEC);
    assert.deepEqual(brief(), [[5, 1, 0, false]], "once after the token came");
    got = [];
    start = time.now();
  });
  afterEach(() => live.stop());

  it("gathers what changes within five seconds, and sends the last", async () => {
    change({ running: 2 });
    await time.pass(3 * SEC);
    change({ running: 3 });
    await time.pass(1 * SEC);
    change({ running: 2 });
    await time.pass(30 * SEC);
    assert.deepEqual(brief(), [[5, 2, 0, false]]);
  });

  it("sends nothing when it is as before again, or nothing changed", async () => {
    change({ running: 2 });
    await time.pass(2 * SEC);
    change({ running: 1 });
    await time.pass(1 * MIN);
    for (let i = 0; i < 50; i++) live.wake();
    await time.pass(1 * MIN);
    assert.deepEqual(got, []);
  });

  it("does not wait longer because changes go on", async () => {
    for (let i = 2; i < 14; i++) (change({ running: i }), await time.pass(1 * SEC));
    assert.deepEqual(got.map((g) => g.at / SEC), [5, 10]);
  });

  it("tells at once, and with priority, that one waits; not that it was answered", async () => {
    change({ running: 0, waiting: 1, since: null });
    await time.pass(1 * SEC);
    change({ running: 1, waiting: 0, since: 1000 });
    await time.pass(10 * SEC);
    assert.deepEqual(brief(), [[0, 0, 1, true], [6, 1, 0, false]]);
  });

  it("sends one after the other, a second apart, and the newest", async () => {
    let done: (r: PhoneResult) => void = () => {};
    say = () => new Promise<PhoneResult>((r) => (done = r));
    change({ waiting: 1 });
    await time.pass(300);
    change({ waiting: 2 });
    change({ waiting: 3 });
    await time.pass(300);
    assert.equal(got.length, 1);
    say = () => "sent";
    done("sent");
    await time.pass(5 * SEC);
    assert.deepEqual(brief(), [[0, 1, 1, true], [1.6, 1, 3, true]]);
  });

  it("ends two minutes after the last one, and forgets the token", async () => {
    change({ running: 0, since: null });
    await time.pass(119 * SEC);
    assert.deepEqual(brief(), [[5, 0, 0, false]]);
    await time.pass(1 * SEC);
    assert.deepEqual(brief().at(-1), [120, "end"]);
    assert.equal(kept.get("app_live"), "[]");
    change({ running: 4 });
    await time.pass(10 * MIN);
    assert.equal(got.length, 2);
    assert.equal(time.waiting(), 0, "no timer without a phone");
  });

  it("goes on with the same one when new work comes in time", async () => {
    change({ running: 0, since: null });
    await time.pass(110 * SEC);
    change({ running: 1, since: 2000 });
    await time.pass(5 * MIN);
    assert.deepEqual(brief(), [[5, 0, 0, false], [115, 1, 0, false]]);
    change({ running: 0, since: null });
    await time.pass(119 * SEC);
    assert.notEqual(got.at(-1)!.event, "end", "counted anew");
  });

  it("says the same again before the phone calls it old, also after the Mac slept", async () => {
    await time.pass(3 * 60 * MIN);
    assert.equal(got.length, 4);
    for (const [i, g] of got.entries()) assert.ok(g.at - (got[i - 1]?.at ?? 0) < 45 * MIN);
    assert.ok(got.every((g) => g.event === "update" && !g.urgent));
    got = [];
    time.sleep(8 * 60 * MIN);
    await time.pass(1 * MIN);
    assert.equal(got.length, 1);
  });

  it("tries again later and later when it did not go through, then with what holds then", async () => {
    say = () => "failed";
    change({ running: 2 });
    await time.pass(4 * MIN);
    assert.deepEqual(got.map((g) => g.at / SEC), [5, 20, 50, 110, 230]);
    change({ running: 3 });
    say = () => "sent";
    await time.pass(10 * MIN);
    assert.deepEqual(brief().slice(5), [[530, 3, 0, false]]);
    say = () => Promise.reject(new Error("x"));
    change({ running: 0, since: null });
    await time.pass(3 * MIN);
    assert.notEqual(kept.get("app_live"), "[]", "an end that failed is not one");
    say = () => "sent";
    await time.pass(5 * MIN);
    assert.equal(got.at(-1)!.event, "end");
    assert.equal(kept.get("app_live"), "[]");
  });

  it("forgets a token that is gone, but not the next one that came meanwhile", async () => {
    let done: (r: PhoneResult) => void = () => {};
    say = () => new Promise<PhoneResult>((r) => (done = r));
    change({ running: 2 });
    await time.pass(5 * SEC);
    live.add("d1", NEXT, "production");
    say = () => "sent";
    done("gone");
    await time.pass(10 * SEC);
    assert.deepEqual(got.map((g) => g.token), [TOKEN, NEXT]);
    say = () => new Promise<PhoneResult>((r) => (done = r));
    change({ running: 5 });
    await time.pass(10 * SEC);
    // The same one handed in once more is as dead.
    live.add("d1", NEXT, "production");
    done("gone");
    await time.pass(10 * SEC);
    assert.equal(kept.get("app_live"), "[]");
    assert.equal(got.length, 3);
  });

  it("ends it on a phone that was shut out, after what is under way and until it went through", async () => {
    let done: (r: PhoneResult) => void = () => {};
    say = () => new Promise<PhoneResult>((r) => (done = r));
    change({ waiting: 1 });
    live.remove("d1", true);
    await time.pass(500);
    assert.equal(got.length, 1, "not beside another");
    say = () => "failed";
    done("sent");
    await time.pass(3 * SEC);
    change({ running: 7, waiting: 5 });
    live.stop();
    say = () => "sent";
    live = make();
    await time.pass(1 * MIN);
    assert.deepEqual(brief(), [[0, 1, 1, true], [1.5, "end"], [3.5, "end"]], "also over a restart, and no numbers any more");
    assert.equal(kept.get("app_live"), "[]");
  });

  it("does not let a phone that comes back undo the end of the old one, nor try for ever", async () => {
    say = () => "failed";
    live.remove("d1", true);
    live.add("d1", NEXT, "production");
    await time.pass(1 * MIN);
    say = () => "sent";
    await time.pass(5 * MIN);
    assert.deepEqual(got.filter((g) => g.token === TOKEN).at(-1)!.event, "end");
    assert.ok(got.filter((g) => g.token === NEXT).every((g) => g.event === "update"));
    assert.deepEqual(JSON.parse(kept.get("app_live")!).map((p: { token: string }) => p.token), [NEXT]);
    say = () => "failed";
    live.remove("d1", true);
    await time.pass(13 * 60 * MIN);
    assert.equal(kept.get("app_live"), "[]");
    assert.equal(time.waiting(), 0);
  });

  it("sends nothing beside what is under way when the same token goes and comes back", async () => {
    let done: (r: PhoneResult) => void = () => {};
    say = () => new Promise<PhoneResult>((r) => (done = r));
    change({ running: 2 });
    await time.pass(5 * SEC);
    live.remove("d1");
    live.add("d1", TOKEN, "production");
    change({ running: 3 });
    await time.pass(8 * SEC);
    assert.equal(got.length, 1);
    say = () => "sent";
    done("sent");
    await time.pass(1 * MIN);
    assert.deepEqual(brief().map((g) => g[1]), [2, 3]);
  });

  it("goes on after the database failed for a while", async (t) => {
    t.mock.method(console, "error", () => {});
    change({ running: 0, since: null });
    await time.pass(10 * SEC);
    broken = true;
    await time.pass(5 * MIN);
    assert.equal(got.length, 1);
    broken = false;
    await time.pass(1 * MIN);
    assert.equal(got.at(-1)!.event, "end");
  });

  it("keeps a phone however many others were shut out", async () => {
    say = () => "failed";
    for (let i = 0; i < 12; i++) {
      live.add(`x${i}`, i.toString(16).padStart(2, "0").repeat(32), "production");
      live.remove(`x${i}`, true);
    }
    assert.ok(JSON.parse(kept.get("app_live")!).some((p: { token: string }) => p.token === TOKEN));
  });

  it("knows the phone after a restart, and ends what is over by then", async () => {
    live.stop();
    work = { running: 0, waiting: 0, since: null };
    live = make();
    await time.pass(3 * MIN);
    assert.deepEqual(brief(), [[5, 0, 0, false], [120, "end"]]);
  });

  it("does nothing any more once it is stopped", async () => {
    change({ running: 2 });
    live.stop();
    await time.pass(1 * MIN);
    assert.deepEqual(got, []);
    assert.equal(time.waiting(), 0);
  });
});

/* ---------- the relay and Bridge ---------- */

interface Got {
  headers: http2.IncomingHttpHeaders;
  body: any;
}
let got: Got[];
let appleSays: { status: number; reason?: string };
let apple: http2.Http2Server;
let appleSessions: Set<http2.ServerHttp2Session>;
let relay: http.Server;
let url: string;
let clock: number;
let logged: string[];

const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
before(() => {
  fs.writeFileSync(path.join(dir, "key.p8"), privateKey.export({ type: "pkcs8", format: "pem" }));
  fs.writeFileSync(apnsFile, JSON.stringify({ keyPath: path.join(dir, "key.p8"), keyId: "KEYID", teamId: "TEAMID" }));
  process.env.BRIDGE_PUSH_RELAY_FILE = relayConfig;
});
after(() => {
  delete process.env.BRIDGE_PUSH_RELAY_FILE;
  killAllTrackedChildren();
});
beforeEach(async () => {
  got = [];
  logged = [];
  clock = Date.now();
  appleSays = { status: 200 };
  appleSessions = new Set();
  apple = http2.createServer();
  apple.on("session", (s) => (appleSessions.add(s), s.on("error", () => {})));
  apple.on("stream", (stream, headers) => {
    let text = "";
    stream.on("error", () => {});
    stream.on("data", (d) => (text += d));
    stream.on("end", () => {
      got.push({ headers, body: JSON.parse(text) });
      stream.respond({ ":status": appleSays.status });
      stream.end(appleSays.reason ? JSON.stringify({ reason: appleSays.reason }) : "");
    });
  });
  await once(apple.listen(0, "127.0.0.1"), "listening");
  const origin = `http://127.0.0.1:${(apple.address() as AddressInfo).port}`;
  relay = createRelay(
    { nodes: ["nMAC"], keyHash: crypto.createHash("sha256").update(KEY).digest("hex"), topic: TOPIC, apnsFile },
    { whois: async () => "nMAC", apple: appleConnection({ production: origin, sandbox: origin }, 1000), now: () => clock, log: (l: string) => logged.push(l) }
  );
  await once(relay.listen(0, "127.0.0.1"), "listening");
  url = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
  fs.writeFileSync(relayConfig, JSON.stringify({ url, key: KEY }));
});
afterEach(() => {
  relay.closeAllConnections();
  relay.close();
  appleSessions.forEach((s) => s.destroy());
  apple.close();
});

const call = async (body: unknown, at = "/live", key = KEY) => {
  const res = await fetch(url + at, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as any };
};
const seconds = () => Math.floor(clock / 1000);
const update = (more = {}) => ({ token: TOKEN, env: "production", event: "update", running: 2, waiting: 1, since: seconds() - 300, ...more });
const end = { token: TOKEN, env: "production", event: "end" };

describe("the relay, for the lock screen", () => {
  it("sends what Apple asks for: three numbers, and when they are old", async () => {
    assert.deepEqual((await call(update({ urgent: true }))).json, { result: "ok", status: 200, reason: "" });
    assert.deepEqual(got[0].body, { aps: { timestamp: seconds(), event: "update", "content-state": { running: 2, waiting: 1, since: seconds() - 300 }, "stale-date": seconds() + 3600 } });
    const h = got[0].headers;
    assert.deepEqual([h[":path"], h["apns-topic"], h["apns-push-type"], h["apns-priority"], h["apns-expiration"]], [`/3/device/${TOKEN}`, `${TOPIC}.push-type.liveactivity`, "liveactivity", "10", String(seconds() + 3600)]);
    await call(update({ since: undefined, urgent: false }));
    assert.deepEqual(got[1].body.aps["content-state"], { running: 2, waiting: 1 });
    assert.equal(got[1].headers["apns-priority"], "5");
    await call(end);
    assert.deepEqual(got[2].body, { aps: { timestamp: seconds(), event: "end", "content-state": { running: 0, waiting: 0 }, "dismissal-date": seconds() - 1 } });
    assert.equal(got[2].headers["apns-priority"], "5");
    assert.ok(logged.every((l) => !l.includes(TOKEN)));
    assert.match(logged[0], / live-update p10 production ok 200$/);
  });

  it("takes nothing but these numbers", async () => {
    const bad = [
      update({ title: "rm -rf" }),
      update({ alert: { body: "x" } }),
      update({ threadId: THREAD }),
      update({ kind: "waiting" }),
      update({ event: "start" }),
      update({ event: "toString" }),
      update({ event: undefined }),
      update({ running: "2" }),
      update({ running: -1 }),
      update({ running: 1.5 }),
      update({ running: 1000 }),
      update({ waiting: null }),
      update({ waiting: undefined }),
      update({ since: null }),
      update({ since: "now" }),
      update({ since: 7 }),
      update({ since: seconds() + 3600 }),
      update({ since: seconds() + 0.5 }),
      update({ urgent: "yes" }),
      update({ env: "constructor" }),
      update({ token: "../../x" }),
      { ...end, running: 3 },
      { ...end, alert: "x" },
      [],
      null,
      "x",
    ];
    for (const b of bad) assert.equal((await call(b)).status, 400, JSON.stringify(b));
    assert.equal(got.length, 0);
    assert.equal((await call(update(), "/live", "wrong")).status, 401);
    assert.ok(parseLive(update()));
    // And the address of the notices takes none of it.
    assert.equal((await call(update(), "/send")).status, 400);
  });

  it("has a count of its own: the notices keep their places, and too many urgent ones go with less", async () => {
    for (let i = 0; i < LIVE_PER_HOUR.all; i++) assert.equal((await call(update({ urgent: true }))).status, 200);
    assert.equal(got.filter((g) => g.headers["apns-priority"] === "10").length, LIVE_PER_HOUR.urgent);
    assert.equal((await call(update())).status, 429);
    assert.equal((await call(end)).status, 200);
    got = [];
    const notice = { token: NOTICES, env: "production", kind: "waiting", threadId: THREAD };
    for (let i = 0; i < PER_HOUR.all; i++) assert.equal((await call(notice, "/send")).status, 200);
    assert.equal((await call(notice, "/send")).status, 429);
    clock += 3_600_001;
    assert.equal((await call(update({ urgent: true }))).status, 200);
    assert.equal(got.at(-1)!.headers["apns-priority"], "10");
  });
});

let seq = 0;
describe("Bridge, for the lock screen", () => {
  let b: Awaited<ReturnType<typeof startBridge>>;
  let time: ReturnType<typeof madeUpTime>;
  let cookies: Record<string, string>;
  const register = async (ip: string) => {
    const reg = "/api/device-registration";
    const asked = await b.ask(ip, "POST", reg, { body: {} });
    const [req] = (await b.ask(HERE, "GET", "/api/devices")).json.requests;
    await b.ask(HERE, "POST", `/api/devices/requests/${req.id}/allow`, { body: { code: req.code } });
    return (await b.ask(ip, "GET", reg, { cookies: asked.cookies })).cookies;
  };
  const LIVE = "/api/push/app/live";
  const phone = (method: string, at: string, body?: unknown) => b.ask(PHONE, method, at, { cookies, body });
  const on = (token = TOKEN) => phone("POST", LIVE, { token, env: "production" });
  const tokens = () => (JSON.parse(b.db.getSetting("app_live") ?? "[]") as Array<{ token: string }>).map((p) => p.token);
  /** Real requests are under way while the made-up clock stands. */
  const pass = (ms: number) => time.pass(ms, () => new Promise((r) => setTimeout(r, 60)));
  const states = () => got.map((g) => g.body.aps["content-state"]);

  beforeEach(async () => {
    time = madeUpTime();
    b = await startBridge(path.join(dir, `l${++seq}.sqlite`), { live: time });
    cookies = await register(PHONE);
  });
  afterEach(() => b.stop());

  it("shows what the board says, from the start of a run through a question to its end", async () => {
    process.env.CLAUDE_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/fake-claude.mjs");
    process.env.PATH = `${path.dirname(process.execPath)}:${process.env.PATH}`;
    const o = b.orchestrator as any;
    const project = b.db.createProject({ name: "비밀 폴더", cwd: process.env.HOME!, group_name: "개발" } as never);
    const thread = (title: string) => b.db.createThread({ project_id: project.id, title, primary_provider: "claude" }).id;
    /** As a run and a question stand in the orchestrator. */
    const run = (id: string, ago: number) => (o.activeControllers.set(id, new AbortController()), o.liveTurnStates.set(`turn-${id}`, { threadId: id, startedAt: Date.now() - ago, subagents: [], liveTool: null, response: "", thinking_text: "", tool_events_json: "[]" }), o.emit(id, { type: "run_state", threadId: id, running: true }));
    const ask = (id: string) => (o.pendingPermissions.set(`ask-${id}`, { request: { id: `ask-${id}`, threadId: id, turnId: `turn-${id}`, title: "비밀 명령", options: [] }, resolve: () => {} }), o.emit(id, { type: "permission_request", threadId: id, request: {} }));
    /** The words of Live.tell in the app. */
    const asTheApp = async () => {
      const { items } = (await phone("GET", "/api/board")).json;
      const runs = items.filter((i: any) => i.thread.running && i.pendingPermissions.length === 0);
      const began = runs.map((i: any) => i.thread.runStartedAt).filter(Boolean).map((s: string) => Math.floor(Date.parse(s) / 1000));
      return { running: runs.length, waiting: items.filter((i: any) => i.pendingPermissions.length > 0).length, ...(began.length ? { since: Math.min(...began) } : {}) };
    };
    const [one, two, away] = [thread("비밀 하나"), thread("비밀 둘"), thread("치운 것")];
    b.db.updateThread(away, { archived: 1 } as never);
    run(one, 90_000);
    run(two, 30_000);
    run(away, 900_000);
    assert.equal((await on()).status, 200);
    await pass(6 * SEC);
    assert.deepEqual(states(), [await asTheApp()]);
    assert.deepEqual([states()[0].running, states()[0].waiting], [2, 0]);

    ask(one);
    await pass(0);
    assert.deepEqual(states().slice(1), [await asTheApp()]);
    assert.deepEqual([states()[1].running, states()[1].waiting], [1, 1]);
    assert.deepEqual(got.map((g) => g.headers["apns-priority"]), ["5", "10"]);

    for (const id of [one, two, away]) (o.activeControllers.delete(id), o.liveTurnStates.delete(`turn-${id}`));
    o.pendingPermissions.clear();
    b.orchestrator.emitGlobal({ type: "threads_changed" });
    await pass(3 * MIN);
    assert.deepEqual(got.slice(2).map((g) => [g.body.aps.event, g.body.aps["content-state"]]), [["update", { running: 0, waiting: 0 }], ["end", { running: 0, waiting: 0 }]]);
    assert.deepEqual(tokens(), []);
    assert.doesNotMatch(JSON.stringify(got), /비밀|title|threadId|alert|sound/);
    process.env.CLAUDE_BIN = "/usr/bin/false";
  });

  it("follows a real run", async () => {
    process.env.CLAUDE_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/fake-claude.mjs");
    process.env.PATH = `${path.dirname(process.execPath)}:${process.env.PATH}`;
    process.env.FAKE_CLAUDE_COMMANDS = "1";
    try {
      const project = b.db.createProject({ name: "p", cwd: process.env.HOME!, group_name: "개발" } as never);
      const t = b.db.createThread({ project_id: project.id, title: "t", primary_provider: "claude" });
      await on();
      await b.ask(HERE, "POST", `/api/threads/${t.id}/messages`, { body: { prompt: "답하기: 비밀 답" } });
      assert.deepEqual(b.orchestrator.runningThreadIds(), [t.id]);
      while (b.orchestrator.isRunning(t.id)) await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(b.orchestrator.runningThreadIds(), []);
      await pass(3 * MIN);
      assert.deepEqual(got.map((g) => g.body.aps.event), ["update", "end"]);
    } finally {
      process.env.CLAUDE_BIN = "/usr/bin/false";
      delete process.env.FAKE_CLAUDE_COMMANDS;
    }
  });

  it("lets only a registered phone hand in a token, and only its own", async () => {
    const body = { token: TOKEN, env: "production" };
    assert.equal((await b.ask(HERE, "POST", LIVE, { body })).status, 400);
    assert.equal((await b.ask(HERE, "DELETE", LIVE)).status, 400);
    b.local.caller = { kind: "agent", threadId: null } as never;
    assert.equal((await b.ask(HERE, "POST", LIVE, { body })).status, 403);
    b.local.caller = { kind: "user", window: true };
    assert.equal((await b.ask(MAC2, "POST", LIVE, { body })).status, 401);
    // startToken: putting it up from here is not made.
    for (const wrong of [{ token: "zz", env: "production" }, { token: TOKEN, env: "x" }, { startToken: TOKEN, env: "production" }, {}]) assert.equal((await phone("POST", LIVE, wrong)).status, 400);
    const mac2 = await register(MAC2);
    assert.equal((await b.ask(MAC2, "POST", LIVE, { cookies: mac2, body })).status, 400);
    await on();
    assert.equal((await b.ask(MAC2, "DELETE", LIVE, { cookies: mac2 })).status, 400);
    await on(NEXT);
    assert.deepEqual(tokens(), [NEXT], "the new one takes the place of the old");
  });

  it("is over with its own switch and with the registration of the phone, not with the notices", async () => {
    await on();
    assert.equal((await phone("DELETE", LIVE)).status, 200);
    assert.deepEqual(tokens(), []);
    await pass(10 * MIN);
    assert.equal(got.length, 0, "the app takes it down itself");
    await phone("POST", "/api/push/app", { token: NOTICES, env: "production" });
    await on();
    assert.equal((await phone("DELETE", "/api/push/app")).status, 200);
    assert.equal((await phone("GET", "/api/push/app")).json.registered, false);
    assert.deepEqual(tokens(), [TOKEN]);
    await pass(6 * SEC);
    assert.deepEqual(got.map((g) => [g.headers["apns-push-type"], g.body.aps.event]), [["liveactivity", "update"]], "still brought up to date");
    got = [];
    const [d] = (await b.ask(HERE, "GET", "/api/devices")).json.devices;
    assert.equal((await b.ask(HERE, "DELETE", `/api/devices/${d.id}`)).status, 200);
    await pass(10 * MIN);
    assert.deepEqual(got.map((g) => g.body.aps.event), ["end"], "shut out by the Mac: taken down from here");
    assert.deepEqual(tokens(), []);
  });

  it("leaves the notices alone when the lock screen is gone", async () => {
    await phone("POST", "/api/push/app", { token: NOTICES, env: "production" });
    await on();
    appleSays = { status: 410, reason: "ExpiredToken" };
    await pass(6 * SEC);
    assert.deepEqual(tokens(), []);
    assert.equal((await phone("GET", "/api/push/app")).json.registered, true);
    appleSays = { status: 200 };
    assert.deepEqual((await deliverPush({ event: "permission", dedupeKey: "k", title: "t", body: "b", threadId: THREAD })).app, ["sent"]);
    assert.equal(got.at(-1)!.headers["apns-push-type"], "alert");
  });

  it("offers it only with a relay that can do it, and a notice still goes through one that cannot", async () => {
    assert.deepEqual((await phone("GET", LIVE)).json, { available: true });
    // The relay as it was before: its answers to what it does not know, and to a notice.
    const asked: string[] = [];
    const old = http.createServer((req, res) => {
      asked.push(req.url!);
      req.resume();
      const known = req.url === "/health" || req.url === "/send";
      res.writeHead(known ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url === "/health" ? { ok: true, lastHour: 0 } : known ? { result: "ok", status: 200, reason: "" } : { error: "address" }));
    });
    await once(old.listen(0, "127.0.0.1"), "listening");
    fs.writeFileSync(relayConfig, JSON.stringify({ url: `http://127.0.0.1:${(old.address() as AddressInfo).port}`, key: KEY }));
    try {
      assert.deepEqual((await phone("GET", LIVE)).json, { available: false });
      await phone("POST", "/api/push/app", { token: NOTICES, env: "production" });
      await on();
      await pass(6 * SEC);
      assert.ok(asked.includes("/live"));
      assert.deepEqual(tokens(), [TOKEN], "kept until the relay is the new one");
      assert.deepEqual((await deliverPush({ event: "done", dedupeKey: "k", title: "t", body: "b", threadId: THREAD })).app, ["sent"]);
      assert.equal((await phone("GET", "/api/push/app")).json.registered, true);
    } finally {
      old.closeAllConnections();
      old.close();
    }
  });

  it("does not say no when the relay does not answer: the app would take down what is there", async () => {
    fs.writeFileSync(relayConfig, JSON.stringify({ url: "http://127.0.0.1:9", key: KEY }));
    assert.equal(await liveAvailable(), null);
    assert.equal((await phone("GET", LIVE)).status, 503);
    fs.rmSync(relayConfig);
    assert.deepEqual((await phone("GET", LIVE)).json, { available: false });
    assert.equal((await on()).json.code, "push_unavailable");
  });
});
