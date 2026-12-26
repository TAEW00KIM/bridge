import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { isReadOnlyMcpToolName } from "./adapters/agy.js";
import { codexToolSignature } from "./adapters/codex.js";
import { isRetryableProviderFailure, mayHaveSideEffects } from "./fallback.js";
import { createApp } from "./index.js";
import { runProvider, verifyRequestText } from "./orchestrator.js";
import type { AdapterRunOptions, AdapterRunResult, ToolEventItem } from "./types.js";
import { evaluateTurnWatchdog } from "./watchdog.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-run-safety-"));
const H = { Host: "127.0.0.1:4173", "Content-Type": "application/json" };
const savedEnv = { data: process.env.BRIDGE_DATA_DIR, codex: process.env.CODEX_BIN, inject: process.env.BRIDGE_HISTORY_INJECT };

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });

function gitRepo(name: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

const waitFor = async (cond: () => boolean, label: string, ms = 8000) => {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

const okResult = (over: Partial<AdapterRunResult> = {}): AdapterRunResult => ({
  sessionId: "s",
  response: "done",
  toolEvents: [],
  usage: { duration_ms: 1 },
  isError: false,
  aborted: false,
  ...over,
});

before(() => {
  process.env.BRIDGE_DATA_DIR = path.join(root, "data");
  process.env.BRIDGE_HISTORY_INJECT = "off";
});

after(() => {
  const restore = (key: string, v: string | undefined) => (v === undefined ? delete process.env[key] : (process.env[key] = v));
  restore("BRIDGE_DATA_DIR", savedEnv.data);
  restore("CODEX_BIN", savedEnv.codex);
  restore("BRIDGE_HISTORY_INJECT", savedEnv.inject);
  fs.rmSync(root, { recursive: true, force: true });
});

type AnyOrch = {
  executeAgentTurn: (p: { role: string; prompt: string; steer?: boolean; signal: AbortSignal; editedTargets?: Set<string> }) => Promise<unknown>;
  canSteer: () => boolean;
  abortAndWait: () => Promise<void>;
};

describe("a failing adapter ends the turn, not the server", () => {
  const opts = { threadId: "t", signal: new AbortController().signal } as AdapterRunOptions;
  const throwing = async () => {
    throw new Error("spawn agy ENOENT");
  };

  it("turns a throw into an error result", async () => {
    const res = await runProvider("agy", opts, { claude: throwing, codex: throwing, agy: throwing });
    assert.equal(res.isError, true);
    assert.equal(res.errorMessage, "spawn agy ENOENT");
  });

  it("reports aborted when the run was stopped", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const res = await runProvider("agy", { ...opts, signal: ctrl.signal }, { claude: throwing, codex: throwing, agy: throwing });
    assert.equal(res.aborted, true);
    assert.equal(res.isError, false);
  });

  it("frees the thread when a run rejects, without an unhandled rejection", async () => {
    const { app, db, orchestrator } = createApp(path.join(root, "reject.sqlite"));
    const project = db.createProject({ name: "p", cwd: root, default_mode: "single", default_provider: "claude" });
    const thread = db.createThread({ project_id: project.id, title: "t", mode: "single", primary_provider: "claude" });
    const seen: unknown[] = [];
    const onUnhandled = (r: unknown) => seen.push(r);
    process.on("unhandledRejection", onUnhandled);
    try {
      (orchestrator as unknown as AnyOrch).executeAgentTurn = throwing;
      const res = await app.request(`/api/threads/${thread.id}/messages`, { method: "POST", headers: H, body: JSON.stringify({ prompt: "x" }) });
      assert.equal(res.status, 202);
      await waitFor(() => !orchestrator.isRunning(thread.id), "run released");
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(seen, []);
      // It became a turn, so it must not be queued and sent again.
      const queue = (await (await app.request(`/api/threads/${thread.id}/queue`, { headers: H })).json()) as { queue: unknown[] };
      assert.equal(queue.queue.length, 0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      db.close();
    }
  });
});

describe("auto-verify after a steer", () => {
  it("reviews edits made before the steer, with both instructions", async () => {
    const { db, orchestrator } = createApp(path.join(root, "steer.sqlite"));
    try {
      const project = db.createProject({ name: "p", cwd: gitRepo("steer"), default_mode: "pair", default_provider: "claude" });
      const thread = db.createThread({ project_id: project.id, title: "t", mode: "pair", primary_provider: "claude" });
      const orch = orchestrator as unknown as AnyOrch;
      const calls: Array<{ role: string; prompt: string }> = [];
      let release: () => void = () => {};
      const steered = new Promise<void>((r) => (release = r));
      const edit: ToolEventItem = { id: "1", name: "Edit", summary: "edit", status: "done", signature: "/outside/file.ts|x" };
      orch.canSteer = () => true;
      orch.executeAgentTurn = async (p) => {
        calls.push({ role: p.role, prompt: p.prompt });
        if (p.role === "primary" && !p.steer) await steered;
        const response = p.role === "verifier" ? "VERDICT: PASS" : "ok";
        const turn = db.createTurn({ thread_id: thread.id, role: p.role as "primary", provider: "claude", model: null, prompt: p.prompt, response, status: "done", round: 1 });
        return { turn, thread: db.getThread(thread.id), result: okResult({ response, toolEvents: p.role === "primary" && !p.steer ? [edit] : [] }) };
      };
      const first = orchestrator.sendUserMessage(thread.id, "FIRST-TASK", { autoVerify: true });
      await waitFor(() => calls.length === 1, "first turn");
      const second = orchestrator.sendUserMessage(thread.id, "ALSO-THIS", { autoVerify: true, steer: true });
      release();
      await Promise.all([first, second]);
      const reviews = calls.filter((c) => c.role === "verifier");
      assert.equal(reviews.length, 1);
      assert.match(reviews[0].prompt, /FIRST-TASK/);
      assert.match(reviews[0].prompt, /ALSO-THIS/);
      assert.match(reviews[0].prompt, /\/outside\/file\.ts/);
    } finally {
      db.close();
    }
  });

  it("still reviews when the steered-away turn settles after the new one (AGY order)", async () => {
    const { db, orchestrator } = createApp(path.join(root, "steer-late.sqlite"));
    try {
      const project = db.createProject({ name: "p", cwd: gitRepo("steer-late"), default_mode: "pair", default_provider: "agy" });
      const thread = db.createThread({ project_id: project.id, title: "t", mode: "pair", primary_provider: "agy" });
      const orch = orchestrator as unknown as AnyOrch;
      const roles: string[] = [];
      let settleOld: () => void = () => {};
      const late = new Promise<void>((r) => (settleOld = r));
      orch.canSteer = () => true;
      orch.executeAgentTurn = async (p) => {
        roles.push(p.role);
        if (p.role === "primary" && !p.steer) {
          p.editedTargets?.add("/outside/late.ts");
          await late;
        }
        const response = p.role === "verifier" ? "VERDICT: PASS" : "ok";
        const turn = db.createTurn({ thread_id: thread.id, role: p.role as "primary", provider: "agy", model: null, prompt: p.prompt, response, status: "done", round: 1 });
        return { turn, thread: db.getThread(thread.id), result: okResult({ response }) };
      };
      const first = orchestrator.sendUserMessage(thread.id, "one", { autoVerify: true });
      await waitFor(() => roles.length === 1, "first turn");
      await orchestrator.sendUserMessage(thread.id, "two", { autoVerify: true, steer: true });
      assert.equal(roles.filter((r) => r === "verifier").length, 1);
      settleOld();
      await first;
      assert.equal(roles.filter((r) => r === "verifier").length, 1);
    } finally {
      db.close();
    }
  });

  it("keeps a single instruction as it is", () => {
    assert.equal(verifyRequestText(["one"]), "one");
  });
});

describe("messages are not lost or doubled up", () => {
  it("queues an interrupting message when the running turn does not stop", async () => {
    const { app, db, orchestrator } = createApp(path.join(root, "interrupt.sqlite"));
    try {
      const project = db.createProject({ name: "p", cwd: root, default_mode: "single", default_provider: "claude" });
      const thread = db.createThread({ project_id: project.id, title: "t", mode: "single", primary_provider: "claude" });
      const orch = orchestrator as unknown as AnyOrch;
      let finish: () => void = () => {};
      const stuck = new Promise<void>((r) => (finish = r));
      const prompts: string[] = [];
      orch.executeAgentTurn = async (p) => {
        prompts.push(p.prompt);
        if (p.prompt === "long") await stuck;
        const turn = db.createTurn({ thread_id: thread.id, role: "primary", provider: "claude", model: null, prompt: p.prompt, response: "ok", status: "done", round: 0 });
        return { turn, thread, result: okResult() };
      };
      orch.abortAndWait = async () => {};
      const post = (body: object) => app.request(`/api/threads/${thread.id}/messages`, { method: "POST", headers: H, body: JSON.stringify(body) });
      await post({ prompt: "long" });
      await post({ prompt: "urgent", interrupt: true });
      await new Promise((r) => setTimeout(r, 30));
      const q = (await (await app.request(`/api/threads/${thread.id}/queue`, { headers: H })).json()) as { queue: Array<{ prompt: string }> };
      assert.deepEqual(q.queue.map((m) => m.prompt), ["urgent"]);
      finish();
      await waitFor(() => prompts.includes("urgent"), "urgent sent after the run ended");
      await waitFor(() => !orchestrator.isRunning(thread.id), "idle");
    } finally {
      db.close();
    }
  });

  it("refuses a new turn, retry and handoff while the session is being compacted", async () => {
    const { db, orchestrator } = createApp(path.join(root, "busy.sqlite"));
    try {
      const project = db.createProject({ name: "p", cwd: root, default_mode: "single", default_provider: "claude" });
      const thread = db.createThread({ project_id: project.id, title: "t", mode: "single", primary_provider: "claude" });
      orchestrator.setExtraBusyCheck(() => true);
      await assert.rejects(orchestrator.sendUserMessage(thread.id, "x"), /압축/);
      await assert.rejects(orchestrator.retryTurn(thread.id, "none"), /압축/);
      await assert.rejects(orchestrator.handoffTurn(thread.id, "none", "verifier"), /압축/);
      assert.equal(db.listTurns(thread.id).length, 0);
    } finally {
      db.close();
    }
  });
});

describe("loop detection and fallback with a real run (fake codex CLI)", () => {
  const runCodex = async (name: string, lines: object[], exitCode = 0) => {
    const bin = path.join(root, `${name}.mjs`);
    fs.writeFileSync(
      bin,
      `#!/usr/bin/env node\nfor (const l of ${JSON.stringify(lines)}) process.stdout.write(JSON.stringify(l) + "\\n");\nprocess.stdin.resume();\nprocess.exitCode = ${exitCode};\nsetTimeout(() => process.exit(${exitCode}), 50);\n`
    );
    fs.chmodSync(bin, 0o755);
    process.env.CODEX_BIN = bin;
    const { db, orchestrator } = createApp(path.join(root, `${name}.sqlite`));
    try {
      const project = db.createProject({ name: "p", cwd: root, default_mode: "single", default_provider: "codex" });
      const thread = db.createThread({ project_id: project.id, title: "t", mode: "single", primary_provider: "codex" });
      const events: Array<{ type: string }> = [];
      orchestrator.subscribe(thread.id, (ev) => events.push(ev));
      await orchestrator.sendUserMessage(thread.id, "go");
      return { events, turn: db.listTurns(thread.id).at(-1)! };
    } finally {
      db.close();
    }
  };
  const cmd = (id: number, command: string) => ({ type: "item.completed", item: { id: `i${id}`, type: "command_execution", command, exit_code: 0 } });
  const longPrefix = `rg -n ${"x".repeat(80)}`;

  it("does not flag different commands that share their first 72 characters", async () => {
    const { events, turn } = await runCodex("distinct", [1, 2, 3, 4, 5, 6].map((n) => cmd(n, `${longPrefix} file${n}.ts`)));
    assert.equal(events.some((e) => e.type === "watchdog_alert"), false);
    assert.doesNotMatch(turn.tool_events_json, /signature|file6\.ts/);
  });

  it("still flags the same command repeated", async () => {
    const { events } = await runCodex("same", [1, 2, 3, 4, 5, 6].map((n) => cmd(n, `${longPrefix} same.ts`)));
    assert.equal(events.some((e) => e.type === "watchdog_alert"), true);
  });

  it("records an edit as it finishes, not when the turn ends", async () => {
    const bin = path.join(root, "edit-then-hang.mjs");
    const line = JSON.stringify({ type: "item.completed", item: { id: "e", type: "file_change", status: "completed", changes: [{ path: "/outside/live.ts", kind: "update" }] } });
    fs.writeFileSync(bin, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(line + "\n")});\nsetInterval(() => {}, 1000);\n`);
    fs.chmodSync(bin, 0o755);
    process.env.CODEX_BIN = bin;
    const { db, orchestrator } = createApp(path.join(root, "live-edit.sqlite"));
    try {
      const project = db.createProject({ name: "p", cwd: root, default_mode: "single", default_provider: "codex" });
      const thread = db.createThread({ project_id: project.id, title: "t", mode: "single", primary_provider: "codex" });
      const ctrl = new AbortController();
      const editedTargets = new Set<string>();
      const params = { thread, cwd: root, role: "primary", prompt: "go", round: 0, signal: ctrl.signal, editedTargets };
      const run = (orchestrator as unknown as AnyOrch).executeAgentTurn(params);
      await waitFor(() => editedTargets.size > 0, "edit recorded while the turn runs");
      assert.deepEqual([...editedTargets], ["/outside/live.ts"]);
      ctrl.abort();
      await run;
    } finally {
      db.close();
    }
  });

  it("does not hand a half-done task to another provider", async () => {
    const { events, turn } = await runCodex("limit", [cmd(1, "git push"), { type: "turn.failed", error: { message: "429 rate limit" } }], 1);
    assert.equal(turn.status, "error");
    assert.equal(events.some((e) => e.type === "fallback_triggered"), false);
    assert.match(turn.response, /자동 전환하지 않았습니다/);
  });
});

describe("rules", () => {
  it("treats Codex file edits as edits in loop detection", () => {
    const tools: ToolEventItem[] = Array.from({ length: 6 }, (_, i) => ({ id: String(i), name: "file_change", summary: "file_change", status: "done" }));
    assert.equal(evaluateTurnWatchdog({ threadId: "t", turnId: "u", tools }), null);
    assert.equal(codexToolSignature("file_change", { changes: [{ path: "a.ts" }, { path: "b.ts" }] }), "a.ts, b.ts");
  });

  it("falls back only on the error itself and only before side effects", () => {
    assert.equal(isRetryableProviderFailure({ ok: false, errorMessage: "exited with code 1", response: "capacity planning 429" }), false);
    assert.equal(isRetryableProviderFailure({ ok: false, errorMessage: "API Error: 529 overloaded" }), true);
    const t = (name: string): ToolEventItem => ({ id: name, name, summary: "", status: "done" });
    assert.equal(mayHaveSideEffects([t("Read"), t("grep_search")]), false);
    assert.equal(mayHaveSideEffects([t("Read"), t("Bash")]), true);
    assert.equal(mayHaveSideEffects([t("mcp__gmail__send_message")]), true);
  });

  it("matches read-only MCP tools by whole words", () => {
    for (const [tool, server] of [["gmail_search", "gmail-personal"], ["notion-get-context", "notion"], ["list_items", "calendar"], ["overview", "ledger"], ["getThread", ""]])
      assert.equal(isReadOnlyMcpToolName(tool, server), true, tool);
    for (const tool of ["trash_thread", "set_budget", "mark_thread_read", "create_checklist", "get_or_create_page", "spread", "gmail_send", ""])
      assert.equal(isReadOnlyMcpToolName(tool, "gmail"), false, tool);
  });
});

describe("API guards", () => {
  it("allows port 5173 only in development and refuses a body without a content type", async () => {
    const { app, db } = createApp(path.join(root, "guard.sqlite"));
    try {
      const url = "/api/push/subscribe";
      const dev = await app.request(url, { method: "POST", headers: { ...H, Origin: "http://localhost:5173" }, body: "{}" });
      assert.equal(dev.status, 403);
      const noType = await app.request(url, { method: "POST", headers: { Host: H.Host, "Content-Length": "2" }, body: new Blob(["{}"]) });
      assert.equal(noType.status, 415);
      const noBody = await app.request("/api/threads/none/abort", { method: "POST", headers: { Host: H.Host } });
      assert.equal(noBody.status, 200);
    } finally {
      db.close();
    }
    process.env.BRIDGE_DEV = "1";
    const second = createApp(path.join(root, "guard-dev.sqlite"));
    delete process.env.BRIDGE_DEV;
    try {
      const res = await second.app.request("/api/threads/none/abort", { method: "POST", headers: { ...H, Origin: "http://localhost:5173" } });
      assert.equal(res.status, 200);
    } finally {
      second.db.close();
    }
  });

  it("asks before deleting a session whose worktree holds unsaved work", async () => {
    const { app, db } = createApp(path.join(root, "delete.sqlite"));
    try {
      const repo = gitRepo("delete");
      const project = db.createProject({ name: "p", cwd: repo, default_mode: "single", default_provider: "claude" });
      const make = (n: number) => {
        const wt = path.join(root, `wt${n}`);
        git(repo, "worktree", "add", "-q", "-b", `bridge/wt${n}`, wt);
        const t = db.createThread({
          project_id: project.id,
          title: "t",
          mode: "single",
          primary_provider: "claude",
          worktree_path: wt,
          worktree_branch: `bridge/wt${n}`,
        });
        return { id: t.id, wt };
      };
      const clean = make(1);
      assert.equal((await app.request(`/api/threads/${clean.id}`, { method: "DELETE", headers: H })).status, 200);
      assert.equal(fs.existsSync(clean.wt), false);

      const dirty = make(2);
      fs.writeFileSync(path.join(dirty.wt, "b.txt"), "b\n");
      git(dirty.wt, "add", ".");
      git(dirty.wt, "commit", "-q", "-m", "work");
      fs.writeFileSync(path.join(dirty.wt, "c.txt"), "c\n");
      const refused = await app.request(`/api/threads/${dirty.id}`, { method: "DELETE", headers: H });
      assert.equal(refused.status, 409);
      const body = (await refused.json()) as Record<string, unknown>;
      assert.deepEqual([body.code, body.changedFiles, body.unmergedCommits], ["worktree_dirty", 1, 1]);
      assert.ok(db.getThread(dirty.id));
      assert.ok(fs.existsSync(path.join(dirty.wt, "c.txt")));

      assert.equal((await app.request(`/api/threads/${dirty.id}?force=1`, { method: "DELETE", headers: H })).status, 200);
      assert.equal(db.getThread(dirty.id), undefined);
      assert.equal(fs.existsSync(dirty.wt), false);
    } finally {
      db.close();
    }
  });

  it("asks before removing a project whose sessions hold unsaved work, and touches nothing until then", async () => {
    const { app, db, orchestrator } = createApp(path.join(root, "delete-project.sqlite"));
    try {
      const repo = gitRepo("delete-project");
      const project = db.createProject({ name: "p", cwd: repo, default_mode: "single", default_provider: "claude" });
      const make = (n: number) => {
        const wt = path.join(root, `pwt${n}`);
        git(repo, "worktree", "add", "-q", "-b", `bridge/pwt${n}`, wt);
        return { wt, id: db.createThread({ project_id: project.id, title: "t", mode: "single", primary_provider: "claude", worktree_path: wt, worktree_branch: `bridge/pwt${n}` }).id };
      };
      const [clean, dirty] = [make(1), make(2)];
      fs.writeFileSync(path.join(dirty.wt, "b.txt"), "b\n");
      git(dirty.wt, "add", ".");
      git(dirty.wt, "commit", "-q", "-m", "work");
      fs.writeFileSync(path.join(dirty.wt, "한글.txt"), "c\n");
      const stopped: string[] = [];
      const abortAndWait = orchestrator.abortAndWait.bind(orchestrator);
      orchestrator.abortAndWait = (id, ms) => (stopped.push(id), abortAndWait(id, ms));
      const events: string[] = [];
      orchestrator.subscribeGlobal((e) => events.push(e.type));
      const remove = (query = "") => app.request(`/api/projects/${project.id}${query}`, { method: "DELETE", headers: H });

      const refused = await remove();
      assert.equal(refused.status, 409);
      const body = (await refused.json()) as Record<string, unknown>;
      assert.deepEqual([body.code, body.changedFiles, body.unmergedCommits], ["worktree_dirty", 1, 1]);
      assert.match(String(body.error), /파일 1개.*커밋 1개/);
      assert.deepEqual(stopped, []);
      assert.ok(db.getProject(project.id) && db.getThread(clean.id) && db.getThread(dirty.id));
      assert.ok(fs.existsSync(clean.wt) && fs.existsSync(path.join(dirty.wt, "한글.txt")));
      assert.equal(events.length, 0);

      const bot = db.createBot({ name: "봇", mark: "", project_id: project.id, provider: "claude", model: "sonnet", effort: "medium", claude_perm_mode: "auto" });
      const used = await remove("?force=1");
      assert.equal(used.status, 409);
      assert.equal(((await used.json()) as Record<string, unknown>).code, undefined, "not a question that force answers");
      db.deleteBot(bot.id);

      assert.equal((await remove("?force=1")).status, 200);
      assert.equal(db.getProject(project.id), undefined);
      assert.equal(db.getThread(dirty.id), undefined);
      assert.ok(!fs.existsSync(clean.wt) && !fs.existsSync(dirty.wt));
      assert.ok(events.includes("projects_changed") && events.includes("threads_changed"), "other windows and phones read the lists again");
    } finally {
      db.close();
    }
  });

  it("looks again once the sessions stand still", async () => {
    const { app, db, orchestrator } = createApp(path.join(root, "delete-late.sqlite"));
    try {
      const repo = gitRepo("delete-late");
      const project = db.createProject({ name: "p", cwd: repo, default_mode: "single", default_provider: "claude" });
      const make = (n: number) => {
        const wt = path.join(root, `lwt${n}`);
        git(repo, "worktree", "add", "-q", "-b", `bridge/lwt${n}`, wt);
        return { wt, id: db.createThread({ project_id: project.id, title: "t", mode: "single", primary_provider: "claude", worktree_path: wt, worktree_branch: `bridge/lwt${n}` }).id };
      };
      const first = make(1);
      let late: ReturnType<typeof make> | null = null;
      const stopped: string[] = [];
      orchestrator.abortAndWait = async (id) => {
        stopped.push(id);
        if (id === first.id) fs.writeFileSync(path.join(first.wt, "last.txt"), "x");
        late ??= make(2);
      };
      const heard: string[] = [];
      orchestrator.subscribe(first.id, (e) => heard.push(e.type));
      const remove = (url: string) => app.request(url, { method: "DELETE", headers: H });
      for (const url of [`/api/threads/${first.id}`, `/api/projects/${project.id}`]) {
        const res = await remove(url);
        assert.deepEqual([res.status, ((await res.json()) as Record<string, unknown>).changedFiles], [409, 1], url);
        assert.ok(db.getThread(first.id) && fs.existsSync(path.join(first.wt, "last.txt")));
        fs.rmSync(path.join(first.wt, "last.txt"));
      }
      assert.ok(stopped.includes(late!.id), "a session opened meanwhile is stopped as well");
      orchestrator.emitThreadUpdated(db.getThread(first.id)!);
      assert.deepEqual(heard, ["thread_updated"], "who watches a session that was kept still hears of it");
      assert.equal((await remove(`/api/projects/${project.id}?force=1`)).status, 200);
      assert.ok(!fs.existsSync(first.wt) && !fs.existsSync(late!.wt));
    } finally {
      db.close();
    }
  });

  it("keeps what is sent while a session is being deleted, and does not trust one that would not stop", async () => {
    const { app, db, orchestrator } = createApp(path.join(root, "delete-busy.sqlite"));
    try {
      const repo = gitRepo("delete-busy");
      const project = db.createProject({ name: "p", cwd: repo, default_mode: "single", default_provider: "claude" });
      const wt = path.join(root, "bwt");
      git(repo, "worktree", "add", "-q", "-b", "bridge/bwt", wt);
      const { id } = db.createThread({ project_id: project.id, title: "t", mode: "single", primary_provider: "claude", worktree_path: wt, worktree_branch: "bridge/bwt" });
      const url = `/api/threads/${id}`;
      const during: Array<[number, unknown]> = [];
      let started = 0;
      orchestrator.sendUserMessage = async () => void started++;
      orchestrator.abortAndWait = async () => {
        if (during.length > 0) return;
        const sent = await app.request(`${url}/messages`, { method: "POST", headers: H, body: JSON.stringify({ prompt: "잠깐" }) });
        during.push([sent.status, ((await sent.json()) as Record<string, unknown>).queued]);
        // Its last run may still be ending: then these would go into it, or in its place.
        const { isRunning, canSteer } = orchestrator;
        orchestrator.isRunning = orchestrator.canSteer = () => true;
        for (const how of ["steer", "interrupt"]) {
          const res = await app.request(`${url}/messages`, { method: "POST", headers: H, body: JSON.stringify({ prompt: how, [how]: true }) });
          during.push([res.status, ((await res.json()) as Record<string, unknown>).queued]);
        }
        Object.assign(orchestrator, { isRunning, canSteer });
        const [held] = db.listQueuedMessages(id);
        for (const what of ["worktree/merge", "compact", "retry", "handoff", `queue/${held.id}/send`, "surfaces/x/action"]) {
          const res = await app.request(`${url}/${what}`, { method: "POST", headers: H, body: "{}" });
          assert.deepEqual([res.status, ((await res.json()) as Record<string, unknown>).error], [409, "이미 지우는 중입니다."], what);
        }
        assert.equal(db.listQueuedMessages(id).length, 3);
        const again = await app.request(url, { method: "DELETE", headers: H });
        during.push([again.status, ((await again.json()) as Record<string, unknown>).code]);
        assert.equal(started, 0, "nothing begins in it");
        fs.writeFileSync(path.join(wt, "last.txt"), "x");
      };
      assert.equal((await app.request(url, { method: "DELETE", headers: H })).status, 409);
      assert.deepEqual(during, [[202, true], [202, true], [202, true], [409, undefined]]);
      assert.equal(started, 1, "the message goes out once the session is kept");
      fs.rmSync(path.join(wt, "last.txt"));

      const isRunning = orchestrator.isRunning.bind(orchestrator);
      orchestrator.isRunning = () => true;
      for (const target of [url, `/api/projects/${project.id}`]) {
        const res = await app.request(target, { method: "DELETE", headers: H });
        const body = (await res.json()) as Record<string, unknown>;
        assert.deepEqual([res.status, body.code, body.unchecked], [409, "worktree_dirty", true], target);
      }
      orchestrator.isRunning = isRunning;
      assert.equal((await app.request(url, { method: "DELETE", headers: H })).status, 200);
      assert.ok(!fs.existsSync(wt) && !db.getThread(id));
    } finally {
      db.close();
    }
  });

  it("removes a project without asking when nothing would be lost", async () => {
    const { app, db } = createApp(path.join(root, "delete-clean.sqlite"));
    try {
      const project = db.createProject({ name: "p", cwd: gitRepo("delete-clean"), default_mode: "single", default_provider: "claude" });
      db.createThread({ project_id: project.id, title: "t", mode: "single", primary_provider: "claude" });
      assert.equal((await app.request(`/api/projects/${project.id}`, { method: "DELETE", headers: H })).status, 200);
      assert.equal(db.getProject(project.id), undefined);
    } finally {
      db.close();
    }
  });
});
