// A question next to a running session: it is answered at once, the work goes on, and nothing of it is kept.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { AgyAcpDaemon } from "./adapters/agy.js";
import { NOT_LIVE } from "./aside.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a side question to a Claude session", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-aside-"));
  const H = { Host: "127.0.0.1:4173", "Content-Type": "application/json" };
  let b: ReturnType<typeof import("./index.js").createApp>;
  let project: string;
  before(async () => {
    process.env.CLAUDE_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-claude.mjs");
    process.env.BRIDGE_DATA_DIR = path.join(root, "data");
    process.env.BRIDGE_HISTORY_INJECT = "off";
    const { createApp } = await import("./index.js");
    b = createApp(path.join(root, "t.sqlite"), null, 4173);
    project = b.db.createProject({ name: "p", cwd: root, default_mode: "single", default_provider: "claude" }).id;
  });
  after(async () => {
    b.orchestrator.abortAll();
    (await import("./adapters/proc.js")).killAllTrackedChildren();
    await sleep(100);
    b.db.close();
    delete process.env.CLAUDE_BIN;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const session = (over = {}) => b.db.createThread({ project_id: project, title: "일", mode: "single", primary_provider: "claude", primary_model: "sonnet", ...over }).id;
  const post = async (url: string, body: object) => {
    const res = await b.app.request(url, { method: "POST", headers: H, body: JSON.stringify(body) });
    return { ...((await res.json()) as Record<string, any>), status: res.status } as Record<string, any>;
  };
  const ask = (id: string, question: string) => post(`/api/threads/${id}/aside`, { question });
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 400 && !ok(); i++) await sleep(20);
    assert.ok(ok());
  };
  const atWork = (id: string) => until(() => (b.orchestrator.getLiveTurnOverlay(b.orchestrator.getLiveTurnId(id) ?? "")?.tool_events_json ?? "").includes("running"));

  it("is answered during a command, and the work neither stops nor hears of it", async () => {
    const id = session();
    const worked: string[] = [];
    b.orchestrator.onProviderWorked = (p) => worked.push(p);
    await post(`/api/threads/${id}/messages`, { prompt: "긴 일 [[tool:900]]" });
    await atWork(id);
    const started = Date.now();
    const got = await ask(id, "어디까지 됐어?");
    assert.deepEqual([got.status, got.answer], [200, "곁답: 어디까지 됐어?"]);
    assert.ok(Date.now() - started < 700);
    assert.equal(b.orchestrator.isRunning(id), true);
    await until(() => !b.orchestrator.isRunning(id));
    assert.deepEqual(worked, ["claude"], "the turn that ended, not the question");
    const turns = b.db.listTurns(id);
    assert.deepEqual(turns.map((t) => [t.role, t.status]), [["user", "done"], ["primary", "done"]]);
    assert.equal(turns[1].response, "답변. 읽은 메시지: 긴 일");
    assert.doesNotMatch(JSON.stringify(turns), /어디까지/);
    assert.equal((await ask(id, "끝난 뒤에도")).answer, "곁답: 끝난 뒤에도", "while its CLI is still warm");
  });

  it("says why there is no answer", async () => {
    assert.deepEqual([(await ask(session(), "?")).error, (await ask(session(), "?")).status], [NOT_LIVE, 409]);
    assert.match((await ask(session({ primary_provider: "codex" }), "?")).error, /Codex/);
    const id = session();
    assert.equal((await ask(id, "  ")).status, 400);
    assert.equal((await ask(id, "가".repeat(4001))).status, 400);
    process.env.FAKE_CLAUDE_NO_ASIDE = "1";
    await post(`/api/threads/${id}/messages`, { prompt: "일 [[tool:600]]" });
    await atWork(id);
    delete process.env.FAKE_CLAUDE_NO_ASIDE;
    assert.match((await ask(id, "?")).error, /답하지 못했습니다.*side_question/);
  });

  it("ends with the work when the user stops it, and takes one at a time", async () => {
    const id = session();
    await post(`/api/threads/${id}/messages`, { prompt: "일 [[tool:5000]]" });
    await atWork(id);
    const first = ask(id, "[[mute]]");
    await sleep(50);
    assert.match((await ask(id, "또")).error, /답하는 중/);
    await post(`/api/threads/${id}/abort`, {});
    assert.match((await first).error, /작업이 끝났습니다/);
  });
});

describe("a side question to an agy session", () => {
  class Fake extends AgyAcpDaemon {
    calls: string[] = [];
    updates: Array<Record<string, unknown>> = [];
    asks: Array<string | null> = [];
    failMode = false;
    /** Called when this step is asked for. It then takes until `held` ends. */
    at: [string, () => void] | null = null;
    held: Promise<void> = Promise.resolve();
    constructor() {
      super();
      this.knownSessions.add("main");
    }
    override isProcessRunning() {
      return true;
    }
    protected override notify(method: string, p: Record<string, unknown>) {
      this.calls.push(`${method} ${p.sessionId}`);
    }
    protected override async rpc<T>(method: string, p: Record<string, unknown>): Promise<T> {
      this.calls.push(`${method} ${p.sessionId}${p.modeId ? ` ${p.modeId}` : ""}`);
      if (this.at?.[0] === method) {
        this.at[1]();
        await this.held;
      }
      if (method === "session/fork") return { sessionId: "copy" } as T;
      if (method === "session/set_mode" && this.failMode) throw new Error("no such mode");
      if (method === "session/prompt") {
        const sub = this.subscribers.get("copy")!;
        this.asks.push(await sub.onPermissionRequest({ options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] }));
        for (const u of this.updates) sub.onUpdate(u);
      }
      return {} as T;
    }
  }
  const text = (t: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } });

  it("goes to a copy that may do nothing, and closes it", async () => {
    const d = new Fake();
    d.updates = [text("반쯤 "), text("됐습니다.")];
    assert.equal(await d.askAside("main", "/tmp", "m", "어디까지?", 1000), "반쯤 됐습니다.");
    assert.deepEqual(d.asks, ["no"]);
    assert.ok(d.calls.includes("session/set_mode copy default"));
    assert.equal(d.calls.at(-1), "session/close copy");
    assert.ok(!d.calls.some((c) => c !== "session/fork main" && c.includes(" main")), "the session itself is not touched");
  });
  it("stops the copy at the first tool that does more than read", async () => {
    const d = new Fake();
    d.updates = [{ sessionUpdate: "tool_call", name: "read_file" }, { sessionUpdate: "tool_call", name: "run_command" }];
    await assert.rejects(d.askAside("main", "/tmp", "m", "?", 1000), /도구를 쓰려고 해서/);
    assert.equal(d.calls.filter((c) => c === "session/cancel copy").length, 2);
  });
  it("asks nothing when the copy cannot be kept from acting, or there is no live session", async () => {
    const d = new Fake();
    d.failMode = true;
    await assert.rejects(d.askAside("main", "/tmp", "m", "?", 1000));
    assert.ok(!d.calls.some((c) => c.startsWith("session/prompt")));
    assert.equal(d.calls.at(-1), "session/close copy");
    await assert.rejects(new Fake().askAside("other", "/tmp", "m", "?", 1000), { message: NOT_LIVE });
  });
  it("is over at once when the one who asked leaves, and the copy is closed", async () => {
    for (const step of ["session/prompt", "session/set_mode"]) {
      const d = new Fake();
      const left = new AbortController();
      d.at = [step, () => left.abort()];
      d.held = new Promise<void>(() => {});
      await assert.rejects(d.askAside("main", "/tmp", "m", "?", 1000, left.signal), /닫았습니다/);
      assert.deepEqual(d.calls.slice(-2), ["session/cancel copy", "session/close copy"]);
    }
    // While the copy is made there is nothing to close yet: it is waited for.
    const d = new Fake();
    const left = new AbortController();
    d.at = ["session/fork", () => left.abort()];
    d.held = sleep(20).then(() => {});
    await assert.rejects(d.askAside("main", "/tmp", "m", "?", 1000, left.signal), /닫았습니다/);
    assert.deepEqual(d.calls, ["session/fork main", "session/cancel copy", "session/close copy"]);
  });
  it("lets a new agy in once the request that was left has ended", async () => {
    const d = new Fake();
    const left = new AbortController();
    let end = () => {};
    let idle = false;
    let renewed = 0;
    d.at = ["session/prompt", () => left.abort()];
    d.held = new Promise<void>((r) => (end = r));
    Object.assign(d, { recyclePending: true, isIdle: () => idle, recycleNow: () => renewed++ });
    await assert.rejects(d.askAside("main", "/tmp", "m", "?", 1000, left.signal), /닫았습니다/);
    assert.equal(renewed, 0);
    idle = true;
    end();
    await sleep(5);
    assert.equal(renewed, 1);
  });
});
