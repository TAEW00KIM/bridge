import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgyAcpDaemon } from "./adapters/agy.js";
import type { NotifyParams } from "./notify.js";
import type { StreamEvent } from "./types.js";

// An approval nobody answered is not a refusal, and never a permission.

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, "fixtures", "fake-claude.mjs");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const EXPIRED = /답이 없어.*거부한 것이 아니/s;

describe("an approval nobody answers (Claude)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-ask-expiry-"));
  const answersFile = path.join(tmp, "answers.jsonl");
  const notices: NotifyParams[] = [];
  let kit: Awaited<ReturnType<typeof start>>;

  const start = async () => {
    process.env.CLAUDE_BIN = FAKE;
    process.env.BRIDGE_DATA_DIR = path.join(tmp, "data");
    process.env.FAKE_CLAUDE_ANSWERS = answersFile;
    const { createApp } = await import("./index.js");
    const { setLocalNotificationSink } = await import("./notify.js");
    const { app, db, orchestrator } = createApp(path.join(tmp, "t.sqlite"), null, 4173);
    setLocalNotificationSink((n) => notices.push(n));
    const H = { Host: "127.0.0.1:4173", "Content-Type": "application/json" };
    const project = db.createProject({ name: "p", cwd: tmp, default_mode: "single", default_provider: "claude" });
    const thread = (title: string, parent: string | null = null) =>
      db.createThread({ project_id: project.id, title, mode: "single", primary_provider: "claude", primary_model: "sonnet", parent_thread_id: parent }).id;
    const post = (id: string, prompt: string) =>
      app.request(`/api/threads/${id}/messages`, { method: "POST", headers: H, body: JSON.stringify({ prompt }) });
    const idle = async (...ids: string[]) => {
      for (let calm = 0; calm < 8; ) {
        await sleep(50);
        calm = ids.some((id) => orchestrator.isRunning(id)) ? 0 : calm + 1;
      }
    };
    const wait = (ms: number) => ((orchestrator as unknown as { askWaitMs: () => number }).askWaitMs = () => ms);
    return { app, db, orchestrator, thread, post, idle, wait, H };
  };
  const told = () =>
    fs.existsSync(answersFile)
      ? fs.readFileSync(answersFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { behavior: string; message?: string })
      : [];

  before(async () => {
    kit = await start();
  });
  after(async () => {
    kit.orchestrator.abortAll();
    const { killAllTrackedChildren } = await import("./adapters/proc.js");
    killAllTrackedChildren();
    await sleep(100);
    kit.db.close();
    for (const k of ["CLAUDE_BIN", "BRIDGE_DATA_DIR", "FAKE_CLAUDE_ANSWERS"]) delete process.env[k];
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("the agent, the screen, the phone and the parent session all hear that nobody answered", async () => {
    const { db, orchestrator, thread, post, idle, wait } = kit;
    const parent = thread("부모");
    const child = thread("하위", parent);
    const events: StreamEvent[] = [];
    orchestrator.subscribe(child, (ev) => events.push(ev));
    wait(600);
    await post(child, "승인 [[ask]][[tool:50]]");
    await idle(child, parent);

    const [answer] = told();
    assert.equal(answer.behavior, "deny", "never run without a yes");
    assert.match(answer.message ?? "", EXPIRED);
    assert.doesNotMatch(answer.message ?? "", /사용자가 권한 요청을 거부했습니다/);

    const note = db.listTurns(child).find((t) => t.role === "system");
    assert.match(note?.response ?? "", /답이 없어.*sleep 0/s, "what expired stays on the screen");
    assert.ok(events.some((e) => e.type === "turn_done" && e.turn.id === note?.id), "and shows up in an open window");

    const mine = notices.filter((n) => n.threadId === child && n.event === "permission").map((n) => n.title);
    assert.equal(mine.length, 3, mine.join(" / "));
    assert.match(mine[1], /곧 만료/);
    assert.match(mine[2], /만료됨/);

    const reports = db.listTurns(parent).filter((t) => t.source_kind === "child_report").map((t) => t.prompt).join("\n");
    assert.match(reports, /상태: 답이 없어 만료됨 \(거부 아님\)/);
  });

  it("a refusal is still reported as a refusal", async () => {
    const { db, orchestrator, thread, post, idle, wait } = kit;
    const id = thread("거부");
    const before = told().length;
    wait(60_000);
    await post(id, "승인 [[ask]]");
    while (!orchestrator.hasPendingPermission(id)) await sleep(20);
    orchestrator.resolvePermission(id, orchestrator.getPendingPermissions(id)[0].id, "deny");
    await idle(id);
    const answer = told()[before];
    assert.equal(answer.behavior, "deny");
    assert.match(answer.message ?? "", /사용자가 권한 요청을 거부했습니다/);
    assert.equal(db.listTurns(id).some((t) => t.role === "system"), false);
  });

  it("a message typed instead of an answer is not a refusal either", async () => {
    const { app, orchestrator, thread, post, idle, wait, H } = kit;
    const id = thread("대신 입력");
    const before = told().length;
    wait(60_000);
    await post(id, "승인 [[ask]][[tool:50]]");
    while (!orchestrator.hasPendingPermission(id)) await sleep(20);
    await app.request(`/api/threads/${id}/messages`, { method: "POST", headers: H, body: JSON.stringify({ prompt: "그거 말고", steer: true }) });
    await idle(id);
    const answer = told()[before];
    assert.equal(answer.behavior, "deny");
    assert.match(answer.message ?? "", /새 메시지를 보냈습니다/);
  });
});

describe("an approval nobody answers (agy)", () => {
  /** Screen control always asks; most other tools are allowed by Bridge itself. */
  const TOOL = { name: "call_mcp_tool", title: "bridge/computer_click", args: { ServerName: "bridge", ToolName: "computer_click", Arguments: {} } };
  const OPTIONS = [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
  ];
  /** agy 1.6.2 ends the turn at a refused tool and tells the model "user denied permission", whatever the reply says. */
  class FakeDaemon extends AgyAcpDaemon {
    prompts: string[] = [];
    replies: Array<string | null> = [];
    constructor(private asks: number) {
      super();
      this.knownSessions.add("sid-1");
      this.sessionModes.set("sid-1", "auto");
      this.sessionModels.set("sid-1", "gemini-4-neon-high");
    }
    protected override async ensureStarted(): Promise<void> {}
    protected override notify(): void {}
    protected override async rpc<T = unknown>(method: string, params: Record<string, unknown>): Promise<T> {
      if (method !== "session/prompt") return {} as T;
      this.prompts.push((params.prompt as Array<{ text?: string }>).map((b) => b.text ?? "").join(""));
      const sub = this.subscribers.get("sid-1")!;
      if (this.prompts.length <= this.asks) {
        this.replies.push(await sub.onPermissionRequest({ sessionId: "sid-1", toolCall: TOOL, options: OPTIONS }));
      } else {
        sub.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "다른 일을 했습니다." } });
      }
      return { stopReason: "end_turn" } as T;
    }
  }
  const run = async (daemon: FakeDaemon, picked: string | null) =>
    daemon.runTurn({
      cwd: process.cwd(),
      prompt: "파일을 만들어 줘",
      model: "gemini-4-neon-high",
      role: "primary",
      sessionId: "sid-1",
      onPermissionRequest: async () => picked,
    });

  it("goes on in the same run with a note that it was not a refusal", async () => {
    const { ASK_EXPIRED } = await import("./ask-outcome.js");
    const daemon = new FakeDaemon(1);
    const res = await run(daemon, ASK_EXPIRED);
    assert.deepEqual(daemon.replies, ["deny"], "the tool itself is refused");
    assert.equal(daemon.prompts.length, 2);
    assert.match(daemon.prompts[1], EXPIRED);
    assert.match(daemon.prompts[1], /computer_click/);
    assert.equal(res.response, "다른 일을 했습니다.");
    assert.equal(res.isError, false);
  });

  it("stops where it is after a real refusal, and does not ask forever", async () => {
    const { ASK_EXPIRED } = await import("./ask-outcome.js");
    const refused = new FakeDaemon(1);
    await run(refused, "deny");
    assert.equal(refused.prompts.length, 1);
    const stubborn = new FakeDaemon(99);
    await run(stubborn, ASK_EXPIRED);
    assert.equal(stubborn.prompts.length, 4);
    assert.ok(stubborn.replies.every((r) => r === "deny"));
  });
});

describe("waiting for a person does not use up the run's time limit", () => {
  it("counts working time only", async () => {
    const { WaitMeter, workTimeout } = await import("./adapters/proc.js");
    const meter = new WaitMeter();
    let fired = 0;
    const t0 = Date.now();
    workTimeout(200, () => meter.ms(), () => (fired = Date.now() - t0), 20);
    await meter.during(sleep(500));
    assert.equal(fired, 0, "not while waiting");
    await sleep(400);
    assert.ok(fired >= 650, `fired after ${fired} ms`);
    let late = false;
    workTimeout(50, () => 0, () => (late = true))();
    await sleep(120);
    assert.equal(late, false, "cleared");
  });
});
