// On a Mac without a window the user decides as root. Everything here runs as the server's own user, as its agents do.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { classifyProcess, isAppPath } from "./caller.js";
import { HERE, isolate, MAC2, startBridge } from "./device-kit.js";
import { OwnerNotes } from "./owner-notes.js";

const REG = "/api/device-registration";
const dir = fs.realpathSync.native(isolate("notes"));
const me = process.getuid!();
const folder = (name: string) => {
  const d = path.join(dir, name);
  fs.mkdirSync(d, { recursive: true, mode: 0o755 });
  return d;
};
const tick = () => new Promise((r) => setTimeout(r, 1_200));

describe("a program of the server's own user", () => {
  it("cannot allow a device: with a note, a link to a file of root, or a request from any kind of process", async () => {
    const notes = folder("mine");
    const b = await startBridge(path.join(dir, "a.sqlite"), { ownerNotes: new OwnerNotes(notes) });
    try {
      const asked = await b.ask(MAC2, "POST", REG, { body: {} });
      const code = asked.json.code as string;
      fs.writeFileSync(path.join(notes, "1-a"), `allow ${code}\n`);
      fs.symlinkSync("/etc/hosts", path.join(notes, "2-b"));
      // Cut loose, as cron, launchd and a login over ssh with an added key are: nothing above it but launchd.
      const loose = spawn("/bin/sh", ["-c", `(sleep 0.1; printf 'allow ${code}\\n' > '${notes}/3-c') &`], { detached: true, stdio: "ignore" });
      await once(loose, "exit");
      await tick();
      assert.equal((await b.ask(MAC2, "GET", REG, { cookies: asked.cookies })).json.state, "waiting");
      // Over the API: as what caller.ts makes of such processes, and of an app somebody starts.
      const rows = new Map([[1, { pid: 1, ppid: 0, command: "/sbin/launchd" }], [5, { pid: 5, ppid: 1, command: "/usr/libexec/sshd-session" }], [6, { pid: 6, ppid: 5, command: "/bin/zsh" }], [7, { pid: 7, ppid: 1, command: "/Applications/Safari.app/Contents/MacOS/Safari" }], [9, { pid: 9, ppid: 1, command: "node" }]]);
      b.local.caller = { kind: "user", window: true };
      const [req] = (await b.ask(HERE, "GET", "/api/devices")).json.requests;
      for (const pid of [5, 6, 7]) {
        b.local.caller = classifyProcess(pid, rows, new Map(), 9, 1, (p) => isAppPath(rows.get(p)?.command ?? ""), isAppPath(rows.get(1)?.command ?? ""));
        assert.equal((await b.ask(HERE, "POST", `/api/devices/requests/${req.id}/allow`, { body: { code } })).status, 403, `process ${pid}`);
        assert.ok(!(await b.ask(HERE, "GET", "/api/devices")).text.includes(code));
      }
    } finally {
      await b.stop();
    }
  });

  it("cannot make a folder of its own pass for root's", () => {
    const safe = folder("root/notes");
    fs.writeFileSync(path.join(safe, "1-a"), "allow 123456\n");
    assert.equal(new OwnerNotes(safe, me).take().length, 1, "as if this user were root");
    fs.symlinkSync(safe, path.join(dir, "link"));
    assert.equal(new OwnerNotes(path.join(dir, "link"), me).take().length, 0, "a link can be turned elsewhere");
    fs.chmodSync(path.dirname(safe), 0o775);
    assert.equal(new OwnerNotes(safe, me).take().length, 0, "a folder above it that others can write to");
    fs.chmodSync(path.dirname(safe), 0o755);
    assert.equal(new OwnerNotes(path.join(dir, "none"), me).take().length, 0);
  });
});

describe("a note of the owner", () => {
  it("counts once, while it is fresh, when it is whole and names a number or a device", () => {
    const d = folder("rules");
    const notes = new OwnerNotes(d, me);
    const put = (name: string, text: string, ageMs = 0) => {
      const file = path.join(d, name);
      fs.writeFileSync(file, text, { mode: 0o644 });
      fs.utimesSync(file, new Date(Date.now() - ageMs), new Date(Date.now() - ageMs));
    };
    put("1", "allow 123456\n");
    put("2", "allow 654321\n", 3 * 60_000);
    put("3", "allow 12345\n");
    put("4", "allow 111111\nallow 222222\n");
    put("5", "remove phone\n");
    put(".6", "allow 333333\n");
    fs.linkSync(path.join(d, "2"), path.join(dir, "hard"));
    assert.deepEqual(notes.take(), [{ name: "1", action: "allow", code: "123456" }, { name: "5", action: "remove", device: "phone" }]);
    assert.deepEqual(notes.take(), []);
    put("3", "allow 777777\n");
    assert.deepEqual(notes.take().map((n) => n.name), ["3"], "one that was not finished yet is read again");
  });

  it("allows and removes, and tells the bridge command what came of it", async () => {
    const d = folder("works");
    const b = await startBridge(path.join(dir, "b.sqlite"), { ownerNotes: new OwnerNotes(d, me) });
    const list = () => fs.readFileSync(path.join(process.env.BRIDGE_DATA_DIR!, "devices.txt"), "utf8");
    try {
      fs.mkdirSync(process.env.BRIDGE_DATA_DIR!, { recursive: true });
      const asked = await b.ask(MAC2, "POST", REG, { body: {} });
      assert.ok(!list().includes(asked.json.code), "agents can read this file");
      const wrong = asked.json.code === "000000" ? "111111" : "000000";
      fs.writeFileSync(path.join(d, "n1"), `allow ${wrong}\n`);
      await tick();
      assert.match(list(), /^note\tn1\tno-such-number$/m);
      fs.writeFileSync(path.join(d, "n2"), `allow ${asked.json.code}\n`);
      await tick();
      assert.match(list(), /^note\tn2\tallowed mac2$/m);
      const got = await b.ask(MAC2, "GET", REG, { cookies: asked.cookies });
      assert.equal(got.json.state, "registered");
      const events = await b.ask(MAC2, "GET", "/api/events", { cookies: got.cookies });
      assert.equal(events.status, 200);
      fs.writeFileSync(path.join(d, "n3"), "remove mac2\n");
      await Promise.race([events.ended, new Promise((_, no) => setTimeout(() => no(new Error("still open")), 3_000))]);
      assert.match(list(), /^note\tn3\tremoved mac2\n$/m);
    } finally {
      await b.stop();
    }
  });
});

describe("a server that runs by itself", () => {
  const saved = { ...process.env };
  after(() => {
    for (const k of ["BRIDGE_SUPERVISED", "BRIDGE_SERVER_NAME", "BRIDGE_TRUST_LOCAL"]) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
  });

  it("tells the device what to run on the Mac, and never takes every local program for the user", async () => {
    Object.assign(process.env, { BRIDGE_SUPERVISED: "1", BRIDGE_SERVER_NAME: "work", BRIDGE_TRUST_LOCAL: "1" });
    const { createApp } = await import("./index.js");
    const b = await startBridge(path.join(dir, "c.sqlite"));
    try {
      const page = await b.ask(MAC2, "GET", "/", { headers: { Accept: "text/html" } });
      assert.match(page.text, /data-command="sudo \/Library\/BridgeServer\/bridge allow work"/);
      const plain = createApp(path.join(dir, "d.sqlite"), null, 4173);
      const list = (await (await plain.app.request("/api/devices")).json()) as { canDecide: boolean; terminal: string };
      assert.deepEqual([list.canDecide, list.terminal], [false, "work"]);
      plain.stopConnectors();
      plain.db.close();
    } finally {
      await b.stop();
    }
  });
});
