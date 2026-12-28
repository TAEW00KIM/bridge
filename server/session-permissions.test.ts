import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decideSessionClose, isDescendantThread, type ProjectLink, type ThreadLink } from "./session-permissions.js";
import { claudePermissionArgs } from "./adapters/claude.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-session-perm-"));
after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const projects: ProjectLink[] = [
  { id: "pMain", group_name: "Main" },
  { id: "pDev", group_name: "개발" },
];
const threads: ThreadLink[] = [
  { id: "main", project_id: "pMain", parent_thread_id: null },
  { id: "a", project_id: "pDev", parent_thread_id: "main" },
  { id: "a1", project_id: "pDev", parent_thread_id: "a" },
  { id: "a1x", project_id: "pDev", parent_thread_id: "a1" },
  { id: "b", project_id: "pDev", parent_thread_id: "main", title: "남의 세션" },
  { id: "loop1", project_id: "pDev", parent_thread_id: "loop2" },
  { id: "loop2", project_id: "pDev", parent_thread_id: "loop1" },
];

describe("decideSessionClose", () => {
  it("allows descendants (grandchildren too), refuses others, and lets Main close anything", () => {
    const d = (caller: string | null, target: string) =>
      decideSessionClose({ callerThreadId: caller, targetThreadId: target, threads, projects });
    assert.deepEqual(d("a", "a1"), { ok: true, reason: "descendant" });
    assert.deepEqual(d("a", "a1x"), { ok: true, reason: "descendant" }, "grandchild");
    const other = d("a", "b");
    assert.equal(other.ok, false);
    assert.match((other as { reason: string }).reason, /남의 세션/);
    assert.equal(d("a1", "a").ok, false, "a child cannot close its parent");
    assert.equal(d("a", "a").ok, false, "not its own descendant");
    assert.deepEqual(d("main", "b"), { ok: true, reason: "main" });
    assert.deepEqual(d("main", "loop1"), { ok: true, reason: "main" });
  });

  it("refuses when the caller is unknown or missing", () => {
    const none = decideSessionClose({ callerThreadId: null, targetThreadId: "a1", threads, projects });
    assert.equal(none.ok, false);
    assert.match((none as { reason: string }).reason, /BRIDGE_THREAD_ID/);
    assert.equal(decideSessionClose({ callerThreadId: "ghost", targetThreadId: "a1", threads, projects }).ok, false);
  });

  it("survives parent cycles", () => {
    assert.equal(isDescendantThread("a", "loop1", threads), false);
    assert.equal(isDescendantThread("loop2", "loop1", threads), true);
  });
});

describe("Adapters pass the calling thread to the bridge MCP server", () => {
  it("writes a per-thread Claude MCP config and an AGY env entry carrying BRIDGE_THREAD_ID", async () => {
    const cwd = path.join(tmpRoot, "cwd");
    fs.mkdirSync(path.join(cwd, "dist-server"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "dist-server", "mcp-bridge.mjs"), "// stub\n");
    const prevCwd = process.cwd();
    const prevData = process.env.BRIDGE_DATA_DIR;
    process.chdir(cwd);
    process.env.BRIDGE_DATA_DIR = path.join(tmpRoot, "data");
    const prevDist = process.env.BRIDGE_DIST_SERVER_DIR;
    delete process.env.BRIDGE_DIST_SERVER_DIR; // set while the app is being replaced
    try {
      const { ensureBridgeMcpConfig } = await import("./adapters/claude.js");
      const { getBridgeAcpMcpServers } = await import("./adapters/agy.js");
      const tid = "0acdc3ca-781b-4e0e-bad7-2e7b9936e97e";
      const cfgPath = ensureBridgeMcpConfig(tid)!;
      assert.ok(cfgPath.endsWith(`bridge-mcp-${tid}.json`));
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      assert.equal(cfg.mcpServers.bridge.env.BRIDGE_THREAD_ID, tid);
      const shared = JSON.parse(fs.readFileSync(ensureBridgeMcpConfig(null)!, "utf8"));
      assert.equal(shared.mcpServers.bridge.env.BRIDGE_THREAD_ID, undefined, "no caller without a thread id");
      const agy = getBridgeAcpMcpServers(tid)[0] as { env: Array<{ name: string; value: string }> };
      assert.deepEqual(agy.env.find((e) => e.name === "BRIDGE_THREAD_ID"), { name: "BRIDGE_THREAD_ID", value: tid });
    } finally {
      process.chdir(prevCwd);
      if (prevDist !== undefined) process.env.BRIDGE_DIST_SERVER_DIR = prevDist;
      if (prevData === undefined) delete process.env.BRIDGE_DATA_DIR;
      else process.env.BRIDGE_DATA_DIR = prevData;
    }
  });
});

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

/** Runs one MCP tools/call against server/mcp-bridge.ts with the given caller env. */
async function callMcpTool(
  port: number,
  callerThreadId: string | null,
  name: string,
  args: Record<string, unknown>
): Promise<{ isError: boolean; text: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, BRIDGE_PORT: String(port) };
  delete env.BRIDGE_THREAD_ID;
  if (callerThreadId) env.BRIDGE_THREAD_ID = callerThreadId;
  const child = spawn(process.execPath, ["--import", "tsx", path.join(here, "mcp-bridge.ts")], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("MCP call timed out"));
    }, 20_000);
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString();
      for (const line of buf.split("\n")) {
        if (!line.trim()) continue;
        let msg: { id?: number; result?: { isError?: boolean; content?: Array<{ text?: string }> } };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 2) {
          clearTimeout(timer);
          child.kill();
          resolve({ isError: Boolean(msg.result?.isError), text: msg.result?.content?.[0]?.text ?? "" });
        }
      }
    });
    child.on("error", reject);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } })}\n`
    );
  });
}

describe("bridge MCP tools use the caller id (real HTTP server)", () => {
  it("spawn links the caller as parent; close allows own descendants and Main, refuses others and unknown callers", async () => {
    const port = await freePort();
    process.env.BRIDGE_DATA_DIR = path.join(tmpRoot, "data-http");
    // The spawned session runs a fake Claude CLI, never a real agent.
    const fakeBin = path.join(tmpRoot, "fake-claude.mjs");
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type !== "user") return;
  const text = JSON.stringify(msg.message?.content || "");
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "fake-sid", model: "fake" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", session_id: "fake-sid", result: "ok", is_error: false }) + "\\n");
  }, text.includes("slow") ? 1500 : 0);
});
`
    );
    fs.chmodSync(fakeBin, 0o755);
    process.env.CLAUDE_BIN = fakeBin;
    const { createApp } = await import("./index.js");
    const { serve } = await import("@hono/node-server");
    const { app, db, orchestrator } = createApp(path.join(tmpRoot, "perm.sqlite"), null, port);
    const server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" });
    try {
      const mainDir = path.join(tmpRoot, "main-proj");
      const devDir = path.join(tmpRoot, "dev-proj");
      fs.mkdirSync(mainDir, { recursive: true });
      fs.mkdirSync(devDir, { recursive: true });
      const mainProj = db.createProject({ name: "Main", cwd: mainDir, group_name: "Main", default_mode: "single", default_provider: "claude" });
      const devProj = db.createProject({ name: "devproj", cwd: devDir, group_name: "개발", default_mode: "single", default_provider: "claude" });
      const mk = (project_id: string, title: string, parent?: string) =>
        db.createThread({
          project_id,
          title,
          mode: "single",
          primary_provider: "claude",
          primary_model: "sonnet",
          parent_thread_id: parent ?? null,
        });
      const main = mk(mainProj.id, "Main - Claude");
      const worker = mk(devProj.id, "작업 세션");
      const child = mk(devProj.id, "하위 세션", worker.id);
      const stranger = mk(devProj.id, "남의 세션", main.id);

      // Close: own child OK, someone else's refused with a reason, unknown caller refused, Main allowed.
      const own = await callMcpTool(port, worker.id, "bridge_close_session", { threadId: child.id });
      assert.equal(own.isError, false, own.text);
      assert.equal(db.getThread(child.id)?.archived, 1);
      assert.deepEqual(
        db.listSessionLinks(worker.id).map((l) => [l.action, l.target_thread_id, l.target_title]),
        [["close", child.id, "하위 세션"]],
        "the caller's transcript records the close"
      );

      const denied = await callMcpTool(port, worker.id, "bridge_close_session", { threadId: stranger.id });
      assert.equal(denied.isError, true);
      assert.match(denied.text, /하위 세션이 아니라 닫을 수 없습니다/);
      assert.equal(db.getThread(stranger.id)?.archived, 0);

      const unknown = await callMcpTool(port, null, "bridge_close_session", { threadId: stranger.id });
      assert.equal(unknown.isError, true);
      assert.match(unknown.text, /호출한 세션을 알 수 없어/);

      const byMain = await callMcpTool(port, main.id, "bridge_close_session", { threadId: stranger.id });
      assert.equal(byMain.isError, false, byMain.text);
      assert.equal(db.getThread(stranger.id)?.archived, 1);

      // Send to a running session: queued with a position instead of the old "already running" refusal.
      const startRun = orchestrator.sendUserMessage(worker.id, "slow 긴 작업", { target: "primary" });
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(orchestrator.isRunning(worker.id), true);
      const sent = await callMcpTool(port, main.id, "bridge_send_to_session", {
        threadId: worker.id,
        prompt: "다음 지시",
        mode: "queue",
      });
      assert.equal(sent.isError, false, sent.text);
      const sentOut = JSON.parse(sent.text) as { status: string; queued: boolean; position: number };
      assert.deepEqual([sentOut.status, sentOut.queued, sentOut.position], ["queued", true, 1]);
      const sendLink = db.listSessionLinks(main.id).find((l) => l.action === "send")!;
      assert.deepEqual(
        [sendLink.target_thread_id, sendLink.queued, sendLink.position],
        [worker.id, 1, 1],
        "the send line carries the queue position"
      );
      const row = db.listQueuedMessages(worker.id)[0];
      assert.equal(row.source, "session");
      assert.equal(row.source_thread_id, main.id, "sender session id is stored for the receiving side");
      await startRun;
      for (let i = 0; i < 200 && db.listQueuedMessages(worker.id).length > 0; i++) await new Promise((r) => setTimeout(r, 25));
      const received = db.listTurns(worker.id).find((t) => t.role === "user" && t.prompt === "다음 지시");
      assert.ok(received, "sent after the turn");
      assert.deepEqual([received!.source_kind, received!.source_thread_id], ["session", main.id]);

      // Default mode is steer: a running turn that can take a steer gets the message now, otherwise it is queued
      // with a note saying why; interrupt stops the turn and sends at once.
      for (let i = 0; i < 400 && orchestrator.isRunning(worker.id); i++) await new Promise((r) => setTimeout(r, 25));
      const steerRun = orchestrator.sendUserMessage(worker.id, "slow 두 번째 긴 작업", { target: "primary" });
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(orchestrator.isRunning(worker.id), true);
      const steerable = orchestrator.canSteer(worker.id, "primary");
      const steered = await callMcpTool(port, stranger.id, "bridge_send_to_session", { threadId: worker.id, prompt: "끼어들기 지시" });
      assert.equal(steered.isError, false, steered.text);
      const steeredOut = JSON.parse(steered.text) as { status: string; queued: boolean; note?: string };
      if (steerable) {
        assert.deepEqual([steeredOut.status, steeredOut.queued], ["steered", false]);
      } else {
        assert.deepEqual([steeredOut.status, steeredOut.queued], ["queued", true]);
        assert.match(steeredOut.note ?? "", /끼어들기를 받을 수 없어/);
      }
      await steerRun.catch(() => {});
      for (let i = 0; i < 400 && (orchestrator.isRunning(worker.id) || db.listQueuedMessages(worker.id).length > 0); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const stopRun = orchestrator.sendUserMessage(worker.id, "slow 세 번째 긴 작업", { target: "primary" });
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(orchestrator.isRunning(worker.id), true);
      const stopped = await callMcpTool(port, stranger.id, "bridge_send_to_session", {
        threadId: worker.id,
        prompt: "멈추고 이것부터",
        mode: "interrupt",
      });
      assert.equal(stopped.isError, false, stopped.text);
      assert.equal((JSON.parse(stopped.text) as { status: string }).status, "interrupted");
      await stopRun.catch(() => {});
      // The interrupting message starts its own run after the old one stops; wait for that run, not just a gap.
      for (let i = 0; i < 400; i++) {
        const got = db.listTurns(worker.id).some((t) => t.role === "user" && t.prompt === "멈추고 이것부터");
        if (got && !orchestrator.isRunning(worker.id) && db.listQueuedMessages(worker.id).length === 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(
        db.listTurns(worker.id).some((t) => t.role === "user" && t.prompt === "멈추고 이것부터"),
        "the interrupting message runs right away"
      );

      // Spawn into another project while several sessions could be running: the caller becomes the parent.
      orchestrator.abortAll();
      const spawned = await callMcpTool(port, main.id, "bridge_spawn_session", {
        project: "devproj",
        prompt: "echo test",
        title: "띄운 세션",
        provider: "claude",
        model: "sonnet",
      });
      assert.equal(spawned.isError, false, spawned.text);
      const out = JSON.parse(spawned.text) as { threadId: string; parentThreadId: string | null };
      assert.equal(out.parentThreadId, main.id);
      assert.equal(db.getThread(out.threadId)?.parent_thread_id, main.id);
      const spawnLink = db.listSessionLinks(main.id).find((l) => l.action === "spawn")!;
      assert.deepEqual([spawnLink.target_thread_id, spawnLink.target_title], [out.threadId, "띄운 세션"]);
      for (let i = 0; i < 80 && !db.listTurns(out.threadId).some((t) => t.role === "user"); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const firstPrompt = db.listTurns(out.threadId).find((t) => t.role === "user")!;
      assert.deepEqual([firstPrompt.source_kind, firstPrompt.source_thread_id], ["session", main.id], "spawn prompt shows its sender");
      const detail = (await (await fetch(`http://127.0.0.1:${port}/api/threads/${main.id}`)).json()) as {
        links: Array<{ action: string }>;
      };
      assert.deepEqual(detail.links.map((l) => l.action), ["close", "send", "spawn"], "thread detail returns the links");
    } finally {
      orchestrator.abortAll();
      const { killAllTrackedChildren } = await import("./adapters/proc.js");
      killAllTrackedChildren();
      server.close();
      db.close();
      delete process.env.CLAUDE_BIN;
    }
  });
});

describe("Claude permission flags", () => {
  it("passes the thread's mode to primary runs, including bypassPermissions", () => {
    assert.deepEqual(claudePermissionArgs({ role: "primary", claudePermMode: "bypassPermissions" }), [
      "--permission-mode",
      "bypassPermissions",
      "--permission-prompt-tool",
      "stdio",
    ]);
    assert.deepEqual(claudePermissionArgs({ role: "primary" }).slice(0, 2), ["--permission-mode", "auto"]);
  });

  it("keeps the verifier and read-only runs on the allow list whatever the thread's mode", () => {
    for (const opts of [
      { role: "verifier" as const, claudePermMode: "bypassPermissions" as const },
      { role: "primary" as const, readOnly: true, claudePermMode: "bypassPermissions" as const },
    ]) {
      const args = claudePermissionArgs(opts);
      assert.deepEqual(args.slice(0, 4), ["--permission-mode", "dontAsk", "--disallowedTools", "Write,Edit,NotebookEdit"]);
      assert.ok(!args.includes("bypassPermissions"));
    }
  });
});
