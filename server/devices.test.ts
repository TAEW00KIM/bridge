// Registering a device, removing it, and the first start after the update, over real connections (device-kit.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { classifyProcess, isAppPath, type Caller, type ProcessRow } from "./caller.js";
import { hostInfo, HERE, isolate, MAC2, PHONE, startBridge, tailnet, type Answer } from "./device-kit.js";
import { CODE_TTL_MS, KEEP_PHONES_MS } from "./devices.js";
import { clearWhoisCacheForTests, seedWhoisFromStatus } from "./tailscale.js";
import { addSubscription, listSubscriptions } from "./webpush.js";

const REG = "/api/device-registration";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const dir = isolate("devices");
let seq = 0;
const newDb = () => path.join(dir, `t${++seq}.sqlite`);
type Bridge = Awaited<ReturnType<typeof startBridge>>;
let b: Bridge;
afterEach(() => b.stop());

const jar = (a: Answer, had: Record<string, string> = {}) => Object.fromEntries(Object.entries({ ...had, ...a.cookies }).filter(([, v]) => v));
const requests = async () => (await b.ask(HERE, "GET", "/api/devices")).json.requests as Array<{ id: string; code: string; name: string }>;
const devices = async () => (await b.ask(HERE, "GET", "/api/devices")).json.devices as Array<{ id: string; name: string; how: string; current: boolean; lastUsedAt: number | null }>;
/** Everything the user and the device do to register one browser. Returns its cookies. */
async function register(ip: string): Promise<Record<string, string>> {
  const asked = await b.ask(ip, "POST", REG, { body: {} });
  assert.equal(asked.status, 200);
  const req = (await requests()).find((r) => r.code === asked.json.code)!;
  assert.equal((await b.ask(HERE, "POST", `/api/devices/requests/${req.id}/allow`, { body: { code: req.code } })).status, 200);
  const got = await b.ask(ip, "GET", REG, { cookies: jar(asked) });
  assert.equal(got.json.state, "registered");
  return jar(got, jar(asked));
}
const DEVICE = () => `bridge_device_${b.db.devices.serverId}`;
const secretOf = (cookies: Record<string, string>) => cookies[DEVICE()] ?? cookies[`__Host-${DEVICE()}`];
const reads = async (ip: string, cookies: Record<string, string> = {}) => (await b.ask(ip, "GET", "/api/threads", { cookies })).status;

/** A database as the version before this one left it. */
async function oldDb(): Promise<string> {
  const file = newDb();
  const made = await startBridge(file);
  await made.stop();
  const db = new DatabaseSync(file);
  db.exec("DROP TABLE remote_device_secrets; DROP TABLE remote_devices; DROP TABLE remote_device_upgrade;");
  db.close();
  return file;
}

describe("registering a device", () => {
  it("shows a page with nothing in it, then the same number on both sides, and lets in that browser alone", async () => {
    b = await startBridge(newDb());
    const page = await b.ask(MAC2, "GET", "/some/link?x=1", { headers: { Accept: "text/html", "Accept-Language": "ko-KR,ko;q=0.9" } });
    assert.equal(page.status, 401, "the phone's service worker keeps every page that comes with 200");
    assert.match(page.text, /이 기기를 등록해 주세요/);
    assert.match(page.text, /<dd>mac2<\/dd>/);
    assert.doesNotMatch(page.text, /(?:src|href)=/, "loads nothing");
    assert.match(String(page.headers["content-security-policy"]), /^default-src 'none'/);
    assert.equal(page.headers["cache-control"], "no-store");
    assert.deepEqual(await requests(), [], "looking at the page asks for nothing");

    const first = await b.ask(MAC2, "POST", REG, { body: {} });
    const asked = await b.ask(MAC2, "POST", REG, { body: {}, cookies: jar(first) });
    assert.match(asked.json.code, /^\d{6}$/);
    assert.ok(asked.json.expiresInMs > 0 && asked.json.expiresInMs <= CODE_TTL_MS);
    assert.equal(asked.json.code, first.json.code, "the page opened again shows the same number");
    const [req, ...others] = await requests();
    assert.deepEqual([req.name, req.code, others.length], ["mac2", asked.json.code, 0]);
    assert.equal((await b.ask(MAC2, "GET", REG, { cookies: jar(asked) })).json.state, "waiting");
    assert.equal(await reads(MAC2, jar(asked)), 401, "asking is not enough");

    assert.equal((await b.ask(HERE, "POST", `/api/devices/requests/${req.id}/allow`, { body: { code: req.code } })).status, 200);
    assert.equal(await reads(MAC2, jar(asked)), 401, "not before the browser has its secret");
    assert.equal((await b.ask(MAC2, "GET", REG)).json.state, "none", "another program there gets nothing");
    assert.equal((await b.ask(PHONE, "GET", REG, { cookies: jar(asked) })).json.state, "none", "nor another device with the same cookie");
    const got = await b.ask(MAC2, "GET", REG, { cookies: jar(asked) });
    assert.equal(got.json.state, "registered");
    assert.equal((await b.ask(MAC2, "GET", REG, { cookies: jar(asked) })).json.state, "none", "given once");

    const mine = jar(got);
    assert.equal(await reads(MAC2, mine), 200);
    assert.equal(await reads(MAC2), 401, "a program of the same device without the secret stays out");
    assert.equal(await reads(MAC2, { [DEVICE()]: "A".repeat(43) }), 401);
    assert.deepEqual((await devices()).map((d) => [d.name, d.how]), [["mac2", "allowed"]]);
  });

  it("keeps the secret from scripts, from plain http and from other devices", async () => {
    b = await startBridge(newDb());
    const cookies = await register(MAC2);
    assert.equal(await reads(PHONE, cookies), 401, "a cookie that got out through another port of this Mac is worth nothing elsewhere");
    const attrs = async () => {
      const asked = await b.ask(MAC2, "POST", REG, { body: {} });
      const req = (await requests()).find((r) => r.code === asked.json.code)!;
      await b.ask(HERE, "POST", `/api/devices/requests/${req.id}/allow`, { body: { code: req.code } });
      const line = [...(asked.headers["set-cookie"] ?? []), ...((await b.ask(MAC2, "GET", REG, { cookies: jar(asked) })).headers["set-cookie"] ?? [])];
      assert.equal(line.length, 3);
      return line;
    };
    for (const l of await attrs()) assert.match(l, /; HttpOnly; SameSite=Lax/);
    await b.stop();
    b = await startBridge(newDb(), { secure: true });
    for (const l of await attrs()) assert.match(l, /^__Host-[a-z0-9_]+=[^;]*; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
  });

  it("sets no cookie for an address that is not this Mac's", async () => {
    b = await startBridge(await oldDb());
    const res = await b.ask(PHONE, "GET", "/", { headers: { Host: "rebound.example:4173", Accept: "text/html" } });
    assert.deepEqual([res.status, res.cookies], [401, {}]);
    const asked = await b.ask(PHONE, "POST", REG, { body: {}, headers: { Host: "rebound.example:4173" } });
    assert.deepEqual([asked.status, asked.cookies], [403, {}]);
  });

  it("gives the Home Screen its name and icon, which browsers fetch without cookies", async () => {
    b = await startBridge(await oldDb());
    for (const url of ["/manifest.json", "/apple-touch-icon.png", "/icon-512.png"]) {
      const res = await b.ask(MAC2, "GET", url);
      assert.notEqual(res.status, 401, url);
      assert.deepEqual((await b.ask(PHONE, "GET", url)).cookies, {}, "and no secret is made for it");
    }
  });
});

describe("cookies planted in the user's browser", () => {
  it("do not give another program what the user allows", async () => {
    b = await startBridge(newDb());
    const bot = await b.ask(MAC2, "POST", REG, { body: {} });
    const users = await b.ask(MAC2, "POST", REG, { body: {}, cookies: jar(bot) });
    const [req] = await requests();
    await b.ask(HERE, "POST", `/api/devices/requests/${req.id}/allow`, { body: { code: req.code } });
    assert.equal((await b.ask(MAC2, "GET", REG, { cookies: jar(bot) })).json.state, "none");
    assert.equal((await b.ask(MAC2, "GET", REG, { cookies: jar(users) })).json.state, "registered");
  });

  it("do not hide the real one", async () => {
    b = await startBridge(newDb());
    const real = secretOf(await register(MAC2));
    const fakes = Array.from({ length: 60 }, (_, n) => `${DEVICE()}=${String(n).padStart(43, "x")}`).join("; ");
    assert.equal((await b.ask(MAC2, "GET", "/api/threads", { headers: { Cookie: `${fakes}; ${DEVICE()}=${real}` } })).status, 200);
  });
});

describe("numbers", () => {
  it("cannot be guessed, used twice or used late", async () => {
    b = await startBridge(newDb());
    let t = Date.now();
    b.db.devices.now = () => t;
    const allow = (id: string, code: unknown) => b.ask(HERE, "POST", `/api/devices/requests/${id}/allow`, { body: { code } });
    const asked = await b.ask(MAC2, "POST", REG, { body: {} });
    const [req] = await requests();
    const wrong = req.code === "000000" ? "111111" : "000000";
    for (const code of [wrong, "", null, req.code.slice(0, 5)]) assert.equal((await allow(req.id, code)).status, 400);
    assert.equal((await allow(req.id, wrong)).status, 429, "the fifth wrong one");
    assert.equal((await allow(req.id, req.code)).status, 409, "the right one comes too late");
    assert.equal((await b.ask(MAC2, "GET", REG, { cookies: jar(asked) })).json.state, "refused");
    const blocked = await b.ask(MAC2, "POST", REG, { body: {} });
    assert.equal(blocked.status, 429);
    assert.ok(blocked.json.retryInMs > 9 * MINUTE);

    t += 11 * MINUTE;
    const second = await b.ask(MAC2, "POST", REG, { body: {} });
    const [next] = await requests();
    t += CODE_TTL_MS;
    assert.deepEqual(await requests(), []);
    assert.equal((await allow(next.id, next.code)).status, 409, "expired");
    assert.equal((await b.ask(MAC2, "GET", REG, { cookies: jar(second) })).json.state, "none");

    await b.ask(MAC2, "POST", REG, { body: {} });
    const [third] = await requests();
    assert.equal((await allow(third.id, third.code)).status, 200);
    assert.equal((await allow(third.id, third.code)).status, 409, "once");
    t += 3 * MINUTE + CODE_TTL_MS;
    assert.equal((await b.ask(MAC2, "GET", REG)).json.state, "none");
  });

  it("of a program that is refused do not take the user's own along", async () => {
    b = await startBridge(newDb());
    const [bot, mine] = [await b.ask(MAC2, "POST", REG, { body: {} }), await b.ask(MAC2, "POST", REG, { body: {} })];
    const byCode = async (code: string) => (await requests()).find((r) => r.code === code)!;
    assert.equal((await b.ask(HERE, "POST", `/api/devices/requests/${(await byCode(bot.json.code)).id}/refuse`, { body: {} })).status, 200);
    assert.equal((await b.ask(MAC2, "GET", REG, { cookies: jar(bot) })).json.state, "refused");
    assert.equal((await b.ask(MAC2, "POST", REG, { body: {}, cookies: jar(bot) })).status, 429);
    const again = await b.ask(MAC2, "POST", REG, { body: {}, cookies: jar(mine) });
    assert.equal(again.json.code, mine.json.code);
    const req = await byCode(mine.json.code);
    assert.equal((await b.ask(HERE, "POST", `/api/devices/requests/${req.id}/allow`, { body: { code: req.code } })).status, 200);
    assert.equal((await b.ask(MAC2, "GET", REG, { cookies: jar(again) })).json.state, "registered");
    assert.equal((await b.ask(MAC2, "GET", REG, { cookies: jar(bot) })).json.state, "refused");
  });

  it("run out for a device that keeps asking", async () => {
    b = await startBridge(newDb());
    let t = Date.now();
    b.db.devices.now = () => t;
    const ask = async (ip = MAC2) => (await b.ask(ip, "POST", REG, { body: {} })).status;
    assert.deepEqual([await ask(), await ask(), await ask(), await ask()], [200, 200, 200, 429]);
    assert.equal(await ask(PHONE), 200, "another device is not held up");
    for (let n = 3; n < 10; n++) {
      t += CODE_TTL_MS;
      assert.equal(await ask(), 200);
    }
    t += CODE_TTL_MS;
    assert.equal(await ask(), 429, "ten an hour");
    t += 60 * MINUTE;
    assert.equal(await ask(), 200);
  });
});

describe("deciding", () => {
  it("is for Bridge's window on this Mac, not for agents, other apps or other devices", async () => {
    b = await startBridge(newDb());
    const phone = await register(PHONE);
    const [device] = await devices();
    await b.ask(MAC2, "POST", REG, { body: {} });
    const [req] = await requests();
    const project = b.db.createProject({ name: "p", cwd: dir, default_mode: "single", default_provider: "claude" });
    const thread = b.db.createThread({ project_id: project.id, title: "t" });

    const tries = async (who: string, ip: string, cookies = {}) => {
      for (const [method, url, body] of [
        ["POST", `/api/devices/requests/${req.id}/allow`, { code: req.code }],
        ["POST", `/api/devices/requests/${req.id}/refuse`, {}],
        ["DELETE", `/api/devices/${device.id}`, {}],
      ] as const) {
        const res = await b.ask(ip, method, url, { body, cookies });
        assert.ok(res.status === 403 || res.status === 503, `${who}: ${method} ${url} -> ${res.status}`);
      }
      const list = await b.ask(ip, "GET", "/api/devices", { cookies });
      assert.ok(!list.text.includes(req.code), `${who} sees the number`);
      return list;
    };
    const as = async (who: string, caller: Caller) => {
      b.local.caller = caller;
      const list = await tries(who, HERE);
      b.local.caller = { kind: "user", window: true };
      return list;
    };
    assert.equal((await as("an agent's session", { kind: "agent", threadId: thread.id, shared: false })).status, 403);
    assert.equal((await as("a program cut loose", { kind: "agent", threadId: null, shared: false })).status, 403);
    assert.equal((await as("nobody knows who", { kind: "unknown" })).status, 503);
    const outside = await as("another app", { kind: "user" });
    assert.deepEqual([outside.status, outside.json.canDecide, outside.json.requests], [200, false, []]);
    const remote = await tries("a registered device", PHONE, phone);
    assert.deepEqual([remote.status, remote.json.canDecide, remote.json.devices[0].current], [200, false, true]);
    assert.equal((await b.ask(MAC2, "POST", `/api/devices/requests/${req.id}/allow`, { body: { code: req.code } })).status, 401);

    assert.deepEqual((await requests()).map((r) => r.id), [req.id], "still waits for the user");
    assert.equal(await reads(PHONE, phone), 200);
    assert.equal((await b.ask(HERE, "POST", `/api/devices/requests/${req.id}/refuse`, { body: {} })).status, 200);
    assert.deepEqual(await requests(), []);
  });

  it("tells Bridge's window from other programs of the user", () => {
    const APP = "/Applications/Bridge.app/Contents/MacOS/Bridge";
    const HELPER = "/Applications/Bridge.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper";
    const rows = new Map<number, ProcessRow>(
      ([[10, 1, APP], [11, 10, HELPER], [20, 10, "/usr/local/bin/node"], [21, 20, "/bin/zsh"], [22, 21, "/usr/bin/curl"], [30, 1, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"], [31, 1, APP], [40, 20, "/x/claude"], [41, 40, HELPER]] as const).map(
        ([pid, ppid, command]) => [pid, { pid, ppid, command }]
      )
    );
    const app = (p: number) => isAppPath(rows.get(p)?.command ?? "");
    const of = (pid: number) => classifyProcess(pid, rows, new Map([[40, "t"]]), 20, 10, app, app(10));
    assert.deepEqual(of(11), { kind: "user", window: true }, "the window");
    assert.deepEqual(of(22), { kind: "user" }, "the terminal in Bridge");
    assert.deepEqual(of(30), { kind: "user" }, "a browser");
    assert.deepEqual(of(31), { kind: "user" }, "a second copy of the app that anybody can start");
    assert.deepEqual(of(41), { kind: "agent", threadId: "t", shared: false });
    // The app was killed, the server goes on under launchd: nobody is its window, whatever app calls.
    rows.set(20, { pid: 20, ppid: 1, command: "/usr/local/bin/node" });
    rows.set(1, { pid: 1, ppid: 0, command: "/sbin/launchd" });
    for (const pid of [11, 30, 31]) assert.deepEqual(classifyProcess(pid, rows, new Map(), 20, 1, app, app(1)), { kind: "user" });
  });
});

describe("removing a device", () => {
  it("cuts what it has open, forgets its secrets and its pushes, and leaves the others alone", async () => {
    b = await startBridge(newDb());
    const [mac, phone] = [await register(MAC2), await register(PHONE)];
    const project = b.db.createProject({ name: "p", cwd: dir, default_mode: "single", default_provider: "claude" });
    const thread = b.db.createThread({ project_id: project.id, title: "t" });
    const term = (await b.ask(MAC2, "POST", "/api/terminals", { body: { cwd: process.env.HOME }, cookies: mac })).json.session;
    const open = await Promise.all(["/api/events", `/api/threads/${thread.id}/stream`, `/api/terminals/${term.id}/stream`].map((url) => b.ask(MAC2, "GET", url, { cookies: mac })));
    for (const s of open) assert.equal(s.status, 200);
    const other = await b.ask(PHONE, "GET", "/api/events", { cookies: phone });
    let otherEnded = false;
    void other.ended!.then(() => (otherEnded = true));
    const keys = { p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url"), auth: Buffer.alloc(16, 1).toString("base64url") };
    addSubscription({ endpoint: "https://push.example/from-an-older-version", keys });
    assert.equal((await b.ask(HERE, "POST", "/api/push/subscribe", { body: { subscription: { endpoint: "https://push.example/here", keys } } })).status, 200);
    for (const [ip, cookies] of [[MAC2, mac], [PHONE, phone]] as const) {
      assert.equal((await b.ask(ip, "POST", "/api/push/subscribe", { body: { subscription: { endpoint: `https://push.example/${ip}`, keys } }, cookies })).status, 200);
    }

    const id = (await devices()).find((d) => d.name === "mac2")!.id;
    assert.equal((await b.ask(HERE, "DELETE", `/api/devices/${id}`)).status, 200);
    await Promise.race([Promise.all(open.map((s) => s.ended)), new Promise((_, no) => setTimeout(() => no(new Error("still open")), 2_000))]);
    assert.equal(await reads(MAC2, mac), 401);
    assert.equal(await reads(PHONE, phone), 200);
    assert.equal(otherEnded, false);
    assert.deepEqual(listSubscriptions().map((s) => s.endpoint), ["https://push.example/here", `https://push.example/${PHONE}`]);
    assert.deepEqual((await devices()).map((d) => d.name), ["phone"]);
    other.close();
  });

  it("also stops one that was allowed and has not opened yet", async () => {
    b = await startBridge(newDb());
    const asked = await b.ask(MAC2, "POST", REG, { body: {} });
    const [req] = await requests();
    await b.ask(HERE, "POST", `/api/devices/requests/${req.id}/allow`, { body: { code: req.code } });
    assert.equal((await b.ask(HERE, "DELETE", `/api/devices/${(await devices())[0].id}`)).status, 200);
    assert.equal((await b.ask(MAC2, "GET", REG, { cookies: jar(asked) })).json.state, "none");
  });
});

describe("the first start after the update", () => {
  it("keeps the phone that was in use, in each of its browsers, and no Mac", async () => {
    b = await startBridge(await oldDb());
    let t = Date.now();
    b.db.devices.now = () => t;
    // The app that was open before the update knows nothing of all this: its event stream just connects again.
    const stream = await b.ask(PHONE, "GET", "/api/events");
    assert.equal(stream.status, 200);
    const safari = jar(stream);
    stream.close();
    const burst = await Promise.all([1, 2, 3].map(() => b.ask(PHONE, "GET", "/api/threads")));
    assert.deepEqual(new Set(burst.map((r) => secretOf(r.cookies))), new Set([secretOf(safari)]), "requests sent at once share one");
    t += MINUTE;
    const homeScreen = jar(await b.ask(PHONE, "GET", "/", { headers: { Accept: "text/html" } }));
    assert.ok(secretOf(homeScreen) && secretOf(homeScreen) !== secretOf(safari), "the Home Screen app gets its own");
    assert.equal((await b.ask(PHONE, "POST", "/api/notify/test", { body: {}, cookies: safari })).status, 200);
    assert.equal(await reads(MAC2), 401);
    assert.deepEqual((await devices()).map((d) => [d.name, d.how]), [["phone", "upgrade"]]);

    t += KEEP_PHONES_MS;
    assert.equal(await reads(PHONE, safari), 200, "goes on as before");
    assert.equal(await reads(PHONE, homeScreen), 200);
    assert.equal(await reads(PHONE), 401, "a new browser has to be allowed from now on");
  });

  it("is over once it is done: a device that calls itself a phone later stays out", async () => {
    const file = await oldDb();
    b = await startBridge(file);
    await b.stop();
    const later = tailnet();
    later.Peer.otherMac.OS = "iOS";
    b = await startBridge(file, { net: later });
    assert.equal(await reads(MAC2), 401);
    assert.equal(await reads(PHONE), 200);
  });

  it("does not keep phones that are new, expired, unused for long, of somebody else, or not phones", async () => {
    const net = tailnet();
    const like = (over: Record<string, unknown>) => ({ ...net.Peer.phone, ...over });
    const ips: Record<string, string> = { new: "100.64.0.11", expired: "100.64.0.12", old: "100.64.0.13", tagged: "100.64.0.14", android: "100.64.0.15", unnamed: "100.64.0.16" };
    net.Peer = {
      ...net.Peer,
      new: like({ ID: "n1", TailscaleIPs: [ips.new], Created: new Date(Date.now() + MINUTE).toISOString() }),
      expired: like({ ID: "n2", TailscaleIPs: [ips.expired], Expired: true }),
      old: like({ ID: "n3", TailscaleIPs: [ips.old], Online: false, LastSeen: new Date(Date.now() - 31 * DAY).toISOString() }),
      tagged: like({ ID: "n4", TailscaleIPs: [ips.tagged], Tags: ["tag:x"] }),
      android: like({ ID: "n5", TailscaleIPs: [ips.android], OS: "android" }),
      unnamed: like({ ID: undefined, TailscaleIPs: [ips.unnamed] }),
    };
    b = await startBridge(await oldDb(), { net });
    assert.deepEqual((await devices()).map((d) => d.name), ["phone"]);
    for (const [name, ip] of Object.entries(ips)) assert.equal(await reads(ip), name === "unnamed" ? 403 : 401, name);
  });

  it("waits for Tailscale, and keeps nothing for a new installation", async () => {
    b = await startBridge(await oldDb(), { net: null });
    assert.equal(b.db.devices.lookingForPhones, true);
    b.setRemoteInfo(hostInfo());
    assert.equal(await reads(PHONE), 200);
    await b.stop();
    b = await startBridge(newDb());
    assert.equal(b.db.devices.lookingForPhones, false);
    assert.equal(await reads(PHONE), 401);
  });

  it("can be undone for a phone that is lost", async () => {
    b = await startBridge(await oldDb());
    const cookies = jar(await b.ask(PHONE, "GET", "/api/threads"));
    await b.ask(HERE, "DELETE", `/api/devices/${(await devices())[0].id}`);
    assert.deepEqual([await reads(PHONE), await reads(PHONE, cookies)], [401, 401]);
  });

  it("does not let a program without cookies push out the phone's own browsers", async () => {
    b = await startBridge(await oldDb());
    let t = Date.now();
    b.db.devices.now = () => t;
    const mine = jar(await b.ask(PHONE, "GET", "/api/threads"));
    t += 2 * MINUTE;
    assert.equal(await reads(PHONE, mine), 200);
    for (let n = 0; n < 45; n++) {
      t += MINUTE;
      assert.equal(await reads(PHONE), 200);
    }
    t += KEEP_PHONES_MS;
    assert.equal(await reads(PHONE, mine), 200);
  });
});

describe("the secret itself", () => {
  it("is in no log, no answer and not in the database", async () => {
    const lines: string[] = [];
    const saved = { log: console.log, warn: console.warn, error: console.error };
    for (const k of ["log", "warn", "error"] as const) console[k] = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
    const file = newDb();
    try {
      b = await startBridge(file);
      const asked = await b.ask(MAC2, "POST", REG, { body: {} });
      const code = asked.json.code as string;
      const cookies = await register(MAC2);
      const secrets = [secretOf(cookies), Object.values(jar(asked))[0]];
      for (const s of secrets) assert.match(s, /^[A-Za-z0-9_-]{43}$/);
      await reads(PHONE, cookies);
      const answers = await Promise.all(["/api/devices", "/api/settings", "/api/health", "/api/push/status", "/api/projects"].flatMap((url) => [b.ask(HERE, "GET", url), b.ask(MAC2, "GET", url, { cookies })]));
      const files = [file, `${file}-wal`].filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f).toString("latin1"));
      assert.ok(files.join("").includes("nMAC2"), "the device is in there");
      for (const s of secrets) for (const text of [...lines, ...answers.map((a) => a.text), ...files]) assert.ok(!text.includes(s));
      assert.ok(lines.some((l) => l.includes("[devices] mac2")), "the log tells that it was registered");
      assert.ok(!lines.some((l) => l.includes(code)), "without the number");
    } finally {
      Object.assign(console, saved);
    }
  });

  it("is set again while the device is in use, so the browser does not drop it", async () => {
    b = await startBridge(newDb());
    let t = Date.now();
    b.db.devices.now = () => t;
    const cookies = await register(MAC2);
    assert.deepEqual((await b.ask(MAC2, "GET", "/api/threads", { cookies })).cookies, {});
    t += 2 * DAY;
    assert.equal(secretOf((await b.ask(MAC2, "GET", "/api/threads", { cookies })).cookies), secretOf(cookies));
    assert.deepEqual((await b.ask(MAC2, "GET", "/api/threads", { cookies })).cookies, {});
  });

  it("needs the device to be the user's still", async () => {
    b = await startBridge(newDb());
    const cookies = await register(MAC2);
    const net = tailnet();
    net.Peer.otherMac.UserID = 2;
    clearWhoisCacheForTests();
    seedWhoisFromStatus(net as never);
    assert.equal(await reads(MAC2, cookies), 403);
  });
});
