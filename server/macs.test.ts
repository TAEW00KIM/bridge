// The Macs the app can go to: which addresses count, what an answer means, what needs a touch, and the kept keys.
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { initSettings, macUrl, sanitizePatch, updateSettings } from "./settings.js";
import { parseMacAddress } from "../src/utils/macAddress.js";

const macs = createRequire(import.meta.url)("../electron/macs.cjs") as {
  macOrigin: (text: unknown) => string | null;
  macsFromSettings: (s: unknown) => Array<{ id: string; name: string; origin: string }>;
  tailnetHosts: (s: unknown) => Map<string, { os: string; online: boolean }> | null;
  unreachable: (origin: string, hosts: ReturnType<typeof macs.tailnetHosts>) => string | null;
  stateOfAnswer: (status: number, body: unknown) => string;
  stateOfError: (e: string) => string;
  needsTouch: (method: string, pathname: string, body: unknown) => string | null;
  isDeviceCookie: (name: string) => boolean;
  plainPath: (url: string) => string;
  isBridgePage: (url: string, origin: string) => boolean;
  isThisMac: (url: string, hosts: ReturnType<typeof macs.tailnetHosts>) => boolean;
  MacKeys: new (file: string, crypt: unknown) => { save: (o: string, c: object) => boolean; load: (o: string) => { value: string } | null; has: (o: string) => boolean; forget: (o: string) => void };
};

const WORK = "https://work.tail00000.ts.net:4174";

describe("the address of another Mac", () => {
  it("is https on the tailnet and nothing else, and all three places that read it agree", () => {
    const good: Array<[string, string]> = [
      ["https://work.tail00000.ts.net:4174", WORK],
      [" work.tail00000.ts.net ", WORK],
      ["https://Work.tail00000.ts.net:4184/", "https://work.tail00000.ts.net:4184"],
    ];
    for (const [text, want] of good) {
      assert.equal(macs.macOrigin(text), want);
      assert.equal(macUrl(text), want);
      assert.equal(parseMacAddress(text), want);
    }
    for (const text of ["", "http://work.tail00000.ts.net:4173", "https://example.com", "https://ts.net", "https://work.ts.net.example.com", "https://a:b@work.tail00000.ts.net", "https://100.64.0.3:4174", "file:///etc/passwd", "https://work.tail00000.ts.net:99999", "https://work.tail00000.ts.net:443"]) {
      assert.equal(macs.macOrigin(text), null, text);
      assert.equal(macUrl(text), null, text);
      assert.equal(parseMacAddress(text), null, text);
    }
  });

  it("is kept in the settings once, with a name, at most eight", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ name: `m${i}`, url: `m${i}.tail00000.ts.net` }));
    assert.equal(sanitizePatch({ macs: { others: many } }).macs?.others?.length, 8);
    const kept = new Map<string, string>();
    const store = { getSetting: (k: string) => kept.get(k) ?? null, setSetting: (k: string, v: string) => void kept.set(k, v) };
    initSettings(store);
    const s = updateSettings({ macs: { name: " Home\nMac ", others: [{ name: "", url: WORK }, { name: "again", url: WORK }, { name: "x", url: "https://example.com" }, 7] } });
    assert.deepEqual(s.macs, { name: "Home Mac", others: [{ name: "work", url: WORK }] });
    assert.deepEqual(updateSettings({ macs: { name: "Home" } }).macs.others.length, 1, "a new name leaves the list alone");
    assert.deepEqual(updateSettings({ macs: { others: [] } }).macs.others, []);
  });
});

describe("how another Mac is", () => {
  const status = {
    BackendState: "Running",
    Self: { DNSName: "here.tail00000.ts.net.", TailscaleIPs: ["100.64.0.9", "fd7a::9"] },
    Peer: { c: { DNSName: "old.tail00000.ts.net.", OS: "macOS", Online: true, Expired: true }, a: { DNSName: "work.tail00000.ts.net.", OS: "macOS", Online: true }, b: { DNSName: "attic.tail00000.ts.net.", OS: "macOS", Online: false } },
  };
  it("is asked only when it is in the tailnet and online", () => {
    const hosts = macs.tailnetHosts(status);
    assert.equal(macs.unreachable(WORK, hosts), null);
    assert.equal(macs.unreachable("https://attic.tail00000.ts.net:4174", hosts), "offline");
    assert.equal(macs.unreachable("https://old.tail00000.ts.net:4174", hosts), "offline");
    assert.equal(macs.unreachable("https://here.tail00000.ts.net:4174", hosts), "this-mac");
    assert.equal(macs.unreachable("https://other.tail11111.ts.net:4174", hosts), "not-in-tailnet");
    assert.equal(macs.unreachable(WORK, macs.tailnetHosts({ ...status, BackendState: "Stopped" })), "tailscale-off");
    assert.equal(macs.unreachable(WORK, macs.tailnetHosts(null)), "tailscale-off");
  });
  it("cannot reach this Mac from its page", () => {
    const hosts = macs.tailnetHosts(status);
    for (const url of ["http://127.0.0.1:4173/", "http://localhost:3000", "http://a.localhost", "http://[::1]:4173", "http://0.0.0.0:4173", "http://127.1:4173", "http://2130706433:4173", "http://[::ffff:127.0.0.1]:4173", "https://here.tail00000.ts.net:4174", "http://here:4173", "http://100.64.0.9:4173", "ws://127.0.0.1:1", "nonsense"]) assert.equal(macs.isThisMac(url, hosts), true, url);
    for (const url of [WORK, "https://example.com", "https://localhost.example.com"]) assert.equal(macs.isThisMac(url, hosts), false, url);
    assert.equal(macs.isThisMac("http://127.0.0.1", null), true, "also without Tailscale");
  });
  it("has a page that is told from the files it shows", () => {
    assert.equal(macs.isBridgePage(`${WORK}/?thread=1`, WORK), true);
    for (const url of [`${WORK}/api/files/raw?path=x`, `${WORK}/%61pi/uploads/x`, `${WORK}//api/x`, `${WORK}/API/x`, "https://example.com/", ""]) assert.equal(macs.isBridgePage(url, WORK), false, url);
  });
  it("is told from its answer", () => {
    assert.equal(macs.stateOfAnswer(200, { ok: true, pid: 5 }), "connected");
    assert.equal(macs.stateOfAnswer(200, null), "not-bridge");
    assert.equal(macs.stateOfAnswer(401, { code: "device_unregistered" }), "unregistered");
    assert.equal(macs.stateOfAnswer(401, null), "not-bridge");
    assert.equal(macs.stateOfAnswer(403, null), "refused");
    assert.equal(macs.stateOfError("net::ERR_CERT_DATE_INVALID"), "certificate");
    assert.equal(macs.stateOfError("net::ERR_CONNECTION_REFUSED"), "no-answer");
    assert.equal(macs.stateOfError("The operation was aborted due to timeout"), "no-answer");
  });
});

describe("what needs a touch", () => {
  const allow = "/api/threads/t1/permissions/r1";
  it("is allowing a request, changing rights and changing settings", () => {
    assert.ok(macs.needsTouch("POST", allow, { optionId: "allow" }));
    assert.ok(macs.needsTouch("POST", allow, { optionId: "allow_turn:allow" }));
    assert.ok(macs.needsTouch("POST", allow, null), "a body that cannot be read");
    assert.ok(macs.needsTouch("PATCH", "/api/threads/t1", { claude_perm_mode: "bypassPermissions" }));
    assert.ok(macs.needsTouch("POST", "/api/threads", { project_id: "p", claude_perm_mode: "auto" }));
    assert.ok(macs.needsTouch("PATCH", "/api/bots/b1", { claude_perm_mode: "auto" }));
    assert.ok(macs.needsTouch("PATCH", "/api/settings", { runs: {} }));
    assert.ok(macs.needsTouch("PATCH", "/api/settings/idle-compact", {}));
    assert.ok(macs.needsTouch("POST", "/api/bots/import/file", { claude_perm_mode: "bypassPermissions" }));
    assert.ok(macs.needsTouch("PATCH", "/api/bots/b1/telegram", { allowCompany: true }));
    assert.ok(macs.needsTouch("PATCH", macs.plainPath(`${WORK}/api/%73ettings`), {}), "written another way");
    assert.ok(macs.needsTouch("POST", macs.plainPath(`${WORK}/%61pi/threads/t1/%70ermissions/r1`), { optionId: "allow" }));
  });
  it("is not refusing, answering, writing or stopping", () => {
    assert.equal(macs.needsTouch("POST", allow, { optionId: null }), null);
    assert.equal(macs.needsTouch("POST", allow, { optionId: "deny" }), null);
    assert.equal(macs.needsTouch("POST", allow, { optionId: '{"__bridge_answers__":{}}' }), null);
    assert.equal(macs.needsTouch("POST", "/api/threads/t1/messages", { prompt: "hi" }), null);
    assert.equal(macs.needsTouch("POST", "/api/threads/t1/abort", {}), null);
    assert.equal(macs.needsTouch("PATCH", "/api/threads/t1", { title: "x" }), null);
  });
});

describe("the keys other Macs gave", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-mac-keys-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const flip = (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a));
  const crypt = { available: () => true, encrypt: (t: string) => flip(Buffer.from(t)), decrypt: (b: Buffer) => flip(b).toString() };
  const cookie = { name: "__Host-bridge_device_ab12cd34", value: "s3cret-value", expirationDate: 2e9 };

  it("are kept sealed, for this user alone, and go when the Mac goes", () => {
    const file = path.join(dir, "a", "mac-keys.json");
    const keys = new macs.MacKeys(file, crypt);
    assert.equal(keys.save(WORK, cookie), true);
    assert.equal(new macs.MacKeys(file, crypt).load(WORK)?.value, cookie.value);
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /s3cret-value/);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    keys.forget(WORK);
    assert.equal(keys.has(WORK), false);
  });
  it("are not written without a Keychain, and nothing but a device's cookie is", () => {
    const file = path.join(dir, "b.json");
    assert.equal(new macs.MacKeys(file, { ...crypt, available: () => false }).save(WORK, cookie), false);
    assert.equal(new macs.MacKeys(file, crypt).save(WORK, { name: "other", value: "x" }), false);
    assert.equal(fs.existsSync(file), false);
    assert.equal(macs.isDeviceCookie("__Host-bridge_request_ab12cd34"), false);
    assert.equal(macs.isDeviceCookie("bridge_device_ab12cd34"), false, "one that any port of the host can set");
  });
  it("that cannot be opened any more count as none", () => {
    const file = path.join(dir, "c.json");
    new macs.MacKeys(file, crypt).save(WORK, cookie);
    const other = { ...crypt, decrypt: () => { throw new Error("no"); } };
    assert.equal(new macs.MacKeys(file, other).load(WORK), null);
  });
});
