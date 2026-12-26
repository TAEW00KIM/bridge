// Only the Bridge window acts as the user on an app-managed server, and an installed app is told from argv[0] by the
// real executable path. These guard the self-approval bypass: a program that renames itself to an app path and leaves
// the agent's process tree used to pass for the user.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { CallerLookup, classifyProcess, parentIsApp, type ProcessRow, type Caller } from "./caller.js";
import { HERE, isolate, startBridge } from "./device-kit.js";

const SERVER = 100;
const PARENT = 50;
const rows = (links: Array<[number, number]>): Map<number, ProcessRow> =>
  new Map(links.map(([pid, ppid]) => [pid, { pid, ppid, command: "x" }]));
const classify = (pid: number, links: Array<[number, number]>, opts: { agents?: Map<number, string | null>; isApp?: (p: number) => boolean; parentIsApp?: boolean } = {}): Caller =>
  classifyProcess(pid, rows(links), opts.agents ?? new Map(), SERVER, PARENT, opts.isApp ?? (() => false), opts.parentIsApp ?? false);

describe("who classifyProcess calls the user", () => {
  it("is the Bridge window: the chain reaches the app that started the server, and the server's own tree is not it", () => {
    assert.deepEqual(classify(200, [[200, PARENT], [PARENT, 1]], { parentIsApp: true }), { kind: "user", window: true });
  });

  it("is not a program that left the agent's tree and renamed itself to an app path (real path is not an app)", () => {
    // Detached under launchd, argv[0] spoofed; the real executable (isApp) is not an app.
    assert.deepEqual(classify(200, [[200, 1]], { isApp: () => false, parentIsApp: true }), { kind: "agent", threadId: null, shared: false });
  });

  it("is a real installed app in the chain (a terminal, an editor), but never with window rights", () => {
    const res = classify(200, [[200, 60], [60, 1]], { isApp: (p) => p === 60 });
    assert.equal(res.kind, "user");
    assert.equal((res as { window?: boolean }).window, undefined);
  });

  it("is the terminal inside Bridge, whose chain reaches the server itself", () => {
    const res = classify(200, [[200, SERVER]], {});
    assert.deepEqual(res, { kind: "user" });
  });

  it("is nobody when no executable path can be read and the chain has no app", () => {
    assert.deepEqual(classify(200, [[200, 40], [40, 1]], { isApp: () => false }), { kind: "agent", threadId: null, shared: false });
  });

  it("is nobody when the parent is in the chain but is not really an app", () => {
    assert.deepEqual(classify(200, [[200, PARENT], [PARENT, 1]], { parentIsApp: false, isApp: () => false }), { kind: "agent", threadId: null, shared: false });
  });

  it("is the agent whenever its pid is in the chain, whatever the names say", () => {
    const agents = new Map<number, string | null>([[70, "t1"]]);
    assert.deepEqual(classify(200, [[200, 70], [70, PARENT]], { agents, isApp: () => true, parentIsApp: true }), { kind: "agent", threadId: "t1", shared: false });
  });
});

const dir = isolate("window-gate");

describe("whether the app started this server", { skip: process.platform !== "darwin" }, () => {
  // An lsof that knows two processes: the parent (50) and this server (100).
  const lsof = path.join(dir, "lsof");
  const asked = async (parent: string, own: string, onElectron: boolean, checkout: string | null = null) => {
    fs.writeFileSync(lsof, `#!/bin/sh\ncat <<'END'\np50\nftxt\nn${parent}\nftxt\nn/usr/lib/dyld\np100\nftxt\nn${own}\nEND\n`, { mode: 0o755 });
    return parentIsApp(50, { lsof, pid: 100, onElectron, checkout });
  };
  const downloaded = "/Users/me/Downloads/Bridge.app/Contents/MacOS/Bridge";
  const node = "/opt/homebrew/bin/node";

  it("is so for an installed app, whatever runs the server", async () => {
    assert.equal(await asked("/Applications/Bridge.app/Contents/MacOS/Bridge", node, false), true);
  });

  it("is so for an app opened where it was downloaded or from the disk image: the server runs on its executable", async () => {
    for (const at of [downloaded, "/Volumes/Bridge/Bridge.app/Contents/MacOS/Bridge", "/private/var/folders/x/T/AppTranslocation/0A/d/Bridge.app/Contents/MacOS/Bridge"]) assert.equal(await asked(at, at, true), true, at);
  });

  it("is so for the Electron of this checkout (npm run app), and for no other", async () => {
    const electron = "/Users/me/bridge/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron";
    assert.equal(await asked(electron, node, false, electron), true);
    assert.equal(await asked(electron, node, false, "/Users/me/other/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"), false);
  });

  it("is not so for a shell, for node started by node, or for some app that is not installed", async () => {
    assert.equal(await asked("/bin/zsh", node, false), false);
    assert.equal(await asked(node, node, false), false);
    assert.equal(await asked(downloaded, node, false), false);
    assert.equal(await asked("/bin/zsh", downloaded, true), false);
  });

  it("is not so for launchd, a parent that is gone, or an lsof that fails", async () => {
    assert.equal(await parentIsApp(1, { lsof }), false);
    fs.writeFileSync(lsof, `#!/bin/sh\nprintf 'p100\\nftxt\\nn${downloaded}\\n'\n`, { mode: 0o755 });
    assert.equal(await parentIsApp(50, { lsof, pid: 100, onElectron: true }), false);
    assert.equal(await parentIsApp(50, { lsof: path.join(dir, "missing") }), false);
  });

  it("asks again when lsof gives no answer at first: the decision stays for the server's whole life", async () => {
    const asked = path.join(dir, "asked");
    const app = "/Applications/Bridge.app/Contents/MacOS/Bridge";
    fs.rmSync(asked, { force: true });
    fs.writeFileSync(lsof, `#!/bin/sh\necho x >> '${asked}'\n[ "$(wc -l < '${asked}')" -gt 2 ] || exec sleep 30\nprintf 'p50\\nftxt\\nn${app}\\n'\n`, { mode: 0o755 });
    assert.equal(await parentIsApp(50, { lsof, pid: 100, onElectron: false, checkout: null, attemptMs: 400 }), true);
    assert.equal(fs.readFileSync(asked, "utf8").trim().split("\n").length, 3);
    fs.rmSync(asked, { force: true });
    assert.equal(await parentIsApp(50, { lsof, pid: 100, onElectron: false, checkout: null, attemptMs: 200, attempts: 2 }), false, "gives up in the end");
  });

  it("reads the real lsof of this Mac", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
      assert.equal(await parentIsApp(child.pid!, { onElectron: false, checkout: null }), false);
      // The same executable as this process: what a downloaded app and its server look like.
      assert.equal(await parentIsApp(child.pid!, { onElectron: true, checkout: null }), true);
    } finally {
      child.kill("SIGKILL");
    }
  });
});

describe("the pid of the app after the app is gone", { skip: process.platform !== "darwin" }, () => {
  it("does not make the program that got the number next the window", async () => {
    const server = net.createServer().listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as net.AddressInfo;
    const accepted = once(server, "connection") as Promise<[net.Socket]>;
    // Cut loose from this process, as the window is: it does not hang under the server.
    const hold = `const s = require("net").connect(${port}, "127.0.0.1", () => s.write(String(process.pid))); setTimeout(() => process.exit(), 20000)`;
    spawn("/bin/sh", ["-c", '"$0" -e "$1" >/dev/null 2>&1 &', process.execPath, hold], { stdio: "ignore" });
    const [socket] = await accepted;
    const pid = Number(String((await once(socket, "data"))[0]));
    try {
      let parent = pid;
      const lookup = () => new CallerLookup(() => new Map(), { serverParentIsApp: true, parentPid: () => parent });
      assert.deepEqual(await lookup().of(socket), { kind: "user", window: true }, "while that process is the parent");
      const after = lookup();
      parent = 1; // The app died, the server hangs under launchd now, and `pid` is some later program's.
      assert.deepEqual(await after.of(socket), { kind: "agent", threadId: null, shared: false });
    } finally {
      process.kill(pid, "SIGKILL");
      socket.destroy();
      server.close();
    }
  });
});

describe("on an app-managed server only the window changes things", () => {
  let b: Awaited<ReturnType<typeof startBridge>>;
  let thread = "";
  before(async () => {
    b = await startBridge(path.join(dir, "t.sqlite"), { appManaged: true });
    const project = b.db.listProjects()[0];
    thread = b.db.createThread({ project_id: project.id, title: "t", mode: "single", primary_provider: "claude" } as never).id;
  });
  after(async () => {
    await b.stop();
  });

  const asWindow = () => (b.local.caller = { kind: "user", window: true });
  const asLocalProgram = () => (b.local.caller = { kind: "user" });

  it("lets the window read and write", async () => {
    asWindow();
    assert.equal((await b.ask(HERE, "GET", "/api/threads")).status, 200);
    assert.equal((await b.ask(HERE, "PATCH", "/api/settings", { body: {} })).status, 200);
  });

  it("lets another local program read but refuses its writes", async () => {
    asLocalProgram();
    assert.equal((await b.ask(HERE, "GET", "/api/threads")).status, 200, "reads still work");
    for (const [method, url] of [
      ["PATCH", "/api/settings"],
      ["POST", `/api/threads/${thread}/permissions/anything`],
      ["PATCH", `/api/threads/${thread}`],
      ["POST", `/api/threads/${thread}/messages`],
      ["POST", "/api/threads"],
      ["POST", "/api/bots"],
      ["POST", "/api/schedules"],
    ] as const) {
      const res = await b.ask(HERE, method, url, { body: { claude_perm_mode: "bypassPermissions", prompt: "x", project_id: "x" } });
      assert.equal(res.status, 403, `${method} ${url} -> ${res.status}`);
      assert.equal(res.json?.error, "이 요청은 Bridge 앱 창에서만 할 수 있습니다. 맥의 다른 브라우저나 프로그램에서는 보기만 됩니다. 폰이나 등록한 기기에서는 됩니다.");
    }
  });

  it("lets the Live Activity's app stop a run and refuse a request, but never allow one", async () => {
    asLocalProgram();
    const o = b.orchestrator as unknown as { pendingPermissions: Map<string, unknown> };
    const answers: Array<string | null> = [];
    const wait = () =>
      o.pendingPermissions.set("ask-1", {
        request: { id: "ask-1", threadId: thread, turnId: "turn-1", title: "t", options: [{ optionId: "allow", label: "허용", kind: "allow_once" }, { optionId: "deny", label: "거부", kind: "reject_once" }] },
        resolve: (id: string | null) => answers.push(id),
      });
    wait();
    const answer = (optionId: unknown, id = "ask-1") => b.ask(HERE, "POST", `/api/threads/${thread}/permissions/${id}`, { body: { optionId } });
    for (const no of ["allow", null, "", "reject", ["deny"], { deny: 1 }]) assert.equal((await answer(no)).status, 403, JSON.stringify(no));
    assert.equal((await answer("deny", "ask-2")).status, 403, "not a request that waits");
    assert.deepEqual(answers, []);
    assert.equal((await answer("deny")).status, 200);
    assert.deepEqual(answers, ["deny"]);
    assert.equal((await b.ask(HERE, "POST", `/api/threads/${thread}/abort`, { body: {} })).status, 200);
    // A program an agent started still gets neither.
    wait();
    b.local.caller = { kind: "agent", threadId: null, shared: false };
    assert.equal((await answer("deny")).status, 403);
    o.pendingPermissions.delete("ask-1");
  });

  it("still refuses a renamed, detached program that now looks like an agent with no session", async () => {
    b.local.caller = { kind: "agent", threadId: null, shared: false };
    assert.equal((await b.ask(HERE, "GET", "/api/bots")).status, 403, "a cut-loose program reads nothing");
    assert.equal((await b.ask(HERE, "PATCH", "/api/settings", { body: {} })).status, 403);
  });
});

const dir2 = isolate("source-server");
describe("a source-launched server (no app, no window)", () => {
  let b: Awaited<ReturnType<typeof startBridge>>;
  before(async () => {
    b = await startBridge(path.join(dir2, "t.sqlite"), { appManaged: false });
  });
  after(async () => {
    await b.stop();
  });

  it("keeps working from a local browser: the gate only applies when the app manages the server", async () => {
    b.local.caller = { kind: "user" };
    assert.equal((await b.ask(HERE, "GET", "/api/threads")).status, 200);
    assert.equal((await b.ask(HERE, "PATCH", "/api/settings", { body: {} })).status, 200);
  });
});
