// Who is calling, asked of the real system over real connections.
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { serve } from "@hono/node-server";
import { CallerLookup, type CallerLookupOptions } from "./caller.js";
import { createApp } from "./index.js";

const listen = (host: string) =>
  new Promise<net.Server>((resolve) => {
    const s = net.createServer({ allowHalfOpen: true }).listen(0, host, () => resolve(s));
  });
const portOf = (s: net.Server) => (s.address() as net.AddressInfo).port;
/** Both ends of a new connection to `server`. */
async function connect(server: net.Server, opts: Partial<net.TcpNetConnectOpts> = {}) {
  const accepted = new Promise<net.Socket>((r) => server.once("connection", r));
  const client = net.connect({ port: portOf(server), host: "127.0.0.1", ...opts });
  client.on("error", () => {});
  const socket = await accepted;
  socket.on("error", () => {});
  return { client, socket };
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-caller-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
/** A stand-in for lsof: `body` runs first, then the real one takes over. */
function fakeLsof(name: string, body: string) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\nexec /usr/sbin/lsof "$@"\n`, { mode: 0o755 });
  return file;
}

describe("the program at the other end", { skip: process.platform !== "darwin" }, () => {
  it("is not one that uses the same port number on another address", async () => {
    const [bridge, elsewhere] = await Promise.all([listen("127.0.0.1"), listen("::1")]);
    const mine = await connect(bridge);
    const other = await connect(elsewhere, { host: "::1", localAddress: "::1", localPort: mine.client.localPort });
    try {
      const callers = new CallerLookup(() => new Map());
      assert.deepEqual(await callers.of(mine.socket), { kind: "user" });
      assert.deepEqual(await callers.of(other.socket), { kind: "user" });
      const { remoteAddress, remotePort, localAddress, localPort } = mine.socket;
      assert.deepEqual(await callers.of({ remoteAddress: `::ffff:${remoteAddress}`, remotePort, localAddress, localPort }), { kind: "user" }, "as a listener for both kinds of address sees it");
      // This program is gone, and the other one still holds the same port number.
      mine.client.destroy();
      await once(mine.client, "close");
      assert.deepEqual(await callers.of({ remoteAddress, remotePort, localAddress, localPort }), { kind: "agent", threadId: null, shared: false });
    } finally {
      for (const s of [mine.client, mine.socket, other.client, other.socket]) s.destroy();
      bridge.close();
      elsewhere.close();
    }
  });
});

describe("an agent that ends while its program is being looked up", { skip: process.platform !== "darwin" }, () => {
  it("does not turn that program into the user", async () => {
    const server = await listen("127.0.0.1");
    const agents = new Map<number, string | null>();
    const accepted = once(server, "connection") as Promise<[net.Socket]>;
    // The agent's program holds the connection and outlives it.
    const agent: ChildProcess = spawn("/bin/sh", ["-c", `/usr/bin/nc 127.0.0.1 ${portOf(server)} <&3 & wait`], { stdio: ["ignore", "ignore", "ignore", "pipe"] });
    agents.set(agent.pid!, "t1");
    agent.once("exit", () => agents.delete(agent.pid!));
    const [socket] = await accepted;
    socket.on("error", () => {});
    try {
      const asked = new CallerLookup(() => agents, { lsof: fakeLsof("slow-1s", "sleep 1") }).of(socket);
      setTimeout(() => agent.kill("SIGKILL"), 400);
      assert.deepEqual(await asked, { kind: "agent", threadId: "t1", shared: false });
      assert.equal(agents.size, 0, "it had ended by then");
    } finally {
      agent.stdio[3]?.destroy();
      socket.destroy();
      server.close();
    }
  });
});

describe("a busy Mac", { skip: process.platform !== "darwin" }, () => {
  const saved = { data: process.env.BRIDGE_DATA_DIR, history: process.env.BRIDGE_HISTORY_INJECT };
  let callers: CallerLookup;
  let server: ReturnType<typeof serve>;
  let db: ReturnType<typeof createApp>["db"];
  let port = 0;
  let session = "";
  const agents = new Map<number, string | null>();
  const log = path.join(dir, "lsof.log");

  before(async () => {
    process.env.BRIDGE_DATA_DIR = path.join(dir, "data");
    process.env.BRIDGE_HISTORY_INJECT = "off";
    const free = await listen("127.0.0.1");
    port = portOf(free);
    await new Promise((r) => free.close(r));
    const made = createApp(path.join(dir, "t.sqlite"), null, port, { callers: { of: (socket) => callers.of(socket) } });
    db = made.db;
    const project = db.createProject({ name: "alpha", cwd: dir, group_name: "개발", default_mode: "single", default_provider: "claude" });
    session = db.createThread({ project_id: project.id, title: "하위", mode: "single", primary_provider: "claude" } as never).id;
    server = serve({ fetch: made.app.fetch, port, hostname: "127.0.0.1" });
    if (!server.listening) await once(server, "listening");
  });
  after(() => {
    server.close();
    db.close();
    for (const [key, value] of [["BRIDGE_DATA_DIR", saved.data], ["BRIDGE_HISTORY_INJECT", saved.history]] as const) value === undefined ? delete process.env[key] : (process.env[key] = value);
  });

  const use = (name: string, body: string, opts: CallerLookupOptions = {}) => {
    fs.writeFileSync(log, "");
    callers = new CallerLookup(() => agents, { lsof: fakeLsof(name, `echo "start $$" >> ${log}\n${body}`), ...opts });
  };
  const started = () => fs.readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("start")).map((l) => Number(l.slice(6)));
  const alive = () => started().filter((pid) => { try { return process.kill(pid, 0); } catch { return false; } });

  type Answer = { status: number; text: string; ms: number };
  const curl = (args: string[]) => ["-s", "-m", "20", "-w", "\n%{http_code}", "-H", "Content-Type: application/json", ...args];
  const parse = (out: string, at: number): Answer => ({ status: Number(out.trim().split("\n").at(-1)), text: out, ms: Date.now() - at });
  const inbox = () => [`http://127.0.0.1:${port}/api/threads/${session}/inbox`, "-d", JSON.stringify({ callerThreadId: session })];
  const settings = () => ["-X", "PATCH", `http://127.0.0.1:${port}/api/settings`, "-d", "{}"];
  /** A program of the user's: it hangs under the server, as the terminal inside Bridge does. */
  const asUser = (args: string[]) => {
    const at = Date.now();
    return new Promise<Answer>((resolve) => execFile("/usr/bin/curl", curl(args), (_e, out) => resolve(parse(out, at))));
  };
  /** The same request from the shell of the session's agent. */
  const asAgent = async (args: string[]) => {
    const at = Date.now();
    const sh = spawn("/bin/sh", ["-c", 'read _; /usr/bin/curl "$@"; exit 0', "sh", ...curl(args)], { stdio: ["pipe", "pipe", "ignore"] });
    agents.set(sh.pid!, session);
    sh.stdin!.end("\n");
    let out = "";
    for await (const part of sh.stdout!) out += part;
    agents.delete(sh.pid!);
    return parse(out, at);
  };

  it("waits for an lsof that takes 4 seconds, and still tells an agent from the user", async () => {
    use("slow-4s", "sleep 4");
    const [child, user, agent] = await Promise.all([asAgent(inbox()), asUser(settings()), asAgent(settings())]);
    assert.equal(child.status, 200, child.text);
    assert.equal(user.status, 200, user.text);
    assert.equal(agent.status, 403, agent.text);
  });

  it("asks again when one lsof never answers, and leaves none behind", async () => {
    use("stuck-once", `if mkdir ${dir}/stuck-once.d 2>/dev/null; then trap "" TERM; while :; do sleep 0.2; done; fi`, { attemptMs: 700 });
    const [user, agent] = await Promise.all([asUser(settings()), asAgent(settings())]);
    assert.equal(user.status, 200, user.text);
    assert.equal(agent.status, 403, agent.text);
    assert.ok(started().length >= 2);
    assert.deepEqual(alive(), []);
  });

  it("refuses when lsof never answers, in time for the window to show why, and works again afterwards", async () => {
    use("stuck", 'trap "" TERM\nwhile :; do sleep 0.2; done', { attemptMs: 500, waitMs: 1_500 });
    const read = (url: string) => [`http://127.0.0.1:${port}${url}`];
    const all = await Promise.all([asUser(settings()), asAgent(inbox()), asAgent(settings()), asAgent(read(`/api/threads/${session}`)), asAgent(read("/api/events")), asUser(read("/api/threads"))]);
    for (const r of all) {
      assert.equal(r.status, 503, r.text);
      assert.match(r.text, /처리하지 않았습니다\. 잠시 뒤 다시 시도하면 됩니다/);
      assert.ok(r.ms < 3_000, `${r.ms} ms`);
    }
    await new Promise((r) => setTimeout(r, 700));
    assert.deepEqual(alive(), []);
    use("fine", ":");
    assert.equal((await asUser(settings())).status, 200);
  });

  it("does not take a list that misses its own connection for an answer", async () => {
    use("half", `if mkdir ${dir}/half.d 2>/dev/null; then exit 1; fi`);
    assert.equal((await asUser(settings())).status, 200);
    assert.equal(started().length, 2);
  });

  it("asks once for requests that come together, one lsof at a time, and gives each its own answer", async () => {
    use("shared", `sleep 0.5\necho "end $$" >> ${log}`);
    const kinds = Array.from({ length: 24 }, (_, i) => i % 3);
    const all = await Promise.all(kinds.map((k) => (k === 0 ? asUser(settings()) : k === 1 ? asAgent(settings()) : asAgent(inbox()))));
    assert.deepEqual(all.map((r) => r.status), kinds.map((k) => (k === 1 ? 403 : 200)));
    const lines = fs.readFileSync(log, "utf8").trim().split("\n");
    assert.ok(lines.length / 2 <= 4, `${lines.length / 2} lsofs for ${kinds.length} connections`);
    lines.forEach((l, i) => assert.ok(l.startsWith(i % 2 ? "end" : "start"), "never two at once"));
  });

  it("does not answer a new connection from a list made before it", async () => {
    use("before", "sleep 0.6");
    const first = asUser(settings());
    await new Promise((r) => setTimeout(r, 300));
    const [user, agent] = await Promise.all([asUser(settings()), asAgent(settings())]);
    assert.equal((await first).status, 200);
    assert.equal(user.status, 200);
    assert.equal(agent.status, 403);
    assert.equal(started().length, 2);
  });
});
