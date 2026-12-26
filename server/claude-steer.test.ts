import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterRunOptions, AdapterRunResult } from "./types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, "fixtures", "fake-claude.mjs");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-claude-steer-"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs the fake CLI directly and returns the order of its lines in the recordings' vocabulary. */
function fakeOrder(first: string, sends: Array<{ on: string; name: string; delay?: number }>, results: number) {
  return new Promise<string[]>((resolve) => {
    const child = spawn(FAKE, ["--replay-user-messages"], { stdio: ["pipe", "pipe", "inherit"] });
    const order: string[] = [];
    const names = new Map<string, string>();
    const send = (name: string, text: string) => {
      const uuid = crypto.randomUUID();
      names.set(uuid, name);
      order.push(`in ${name}`);
      child.stdin.write(`${JSON.stringify({ type: "user", uuid, message: { role: "user", content: text } })}\n`);
    };
    const todo = [...sends];
    let buf = "";
    let left = results;
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const o = JSON.parse(line);
        let kind = "";
        if (o.type === "command_lifecycle") kind = `${o.state} ${names.get(o.command_uuid)}`;
        else if (o.type === "user") kind = o.isReplay ? `read ${names.get(o.uuid)}` : "tool_result";
        else if (o.type === "assistant") kind = o.message.content[0].type;
        else if (o.type === "result") kind = "result";
        else if (o.type === "system" && ["init", "task_notification"].includes(o.subtype)) kind = o.subtype;
        if (kind) order.push(kind);
        const trigger = kind || (o.type === "stream_event" && o.event?.delta?.text ? "delta" : "");
        for (const s of todo.filter((x) => x.on === trigger)) {
          todo.splice(todo.indexOf(s), 1);
          setTimeout(() => send(s.name, s.name), s.delay ?? 0);
        }
        if (kind === "result" && --left === 0) setTimeout(() => child.stdin.end(), 50);
      }
    });
    child.on("close", () => resolve(order));
    send("P", first);
  });
}

describe("fake claude follows the recorded line order of the real CLI", () => {
  const recorded = JSON.parse(fs.readFileSync(path.join(here, "fixtures", "claude-steer-order.json"), "utf8")) as Record<
    string,
    string[]
  >;
  // Long enough that the messages arrive meanwhile on a busy Mac too: only the order is looked at.
  const cases: Array<[string, string, Array<{ on: string; name: string; delay?: number }>, number]> = [
    ["tool", "[[tool:900]]", [{ on: "tool_use", name: "S1", delay: 30 }], 1],
    ["double", "[[tool:900]]", [{ on: "tool_use", name: "S1", delay: 30 }, { on: "tool_use", name: "S2", delay: 80 }], 1],
    ["final", "[[text:900]]", [{ on: "delta", name: "S1" }], 2],
    ["final2", "[[text:900]]", [{ on: "delta", name: "S1" }, { on: "delta", name: "S2", delay: 80 }], 2],
    ["bg", "[[bg:150]]", [{ on: "task_notification", name: "S1" }], 3],
  ];
  for (const [name, prompt, sends, results] of cases) {
    it(name, async () => {
      // A long foreground tool also reports itself as a task; only the background case is about that line.
      const expected = recorded[name].filter((k) => name === "bg" || k !== "task_notification");
      const actual = await fakeOrder(prompt, sends, results);
      // Reading a message is reported by two lines whose mutual order does not matter to Bridge.
      const norm = (list: string[]) => {
        const seen = new Set<string>();
        return list
          .filter((k) => !k.startsWith("completed") && !k.startsWith("queued") && k !== "init")
          .map((k) => k.replace(/^(read|started) /, "taken "))
          .filter((k) => !k.startsWith("taken") || (!seen.has(k) && seen.add(k)));
      };
      assert.deepEqual(norm(actual), norm(expected));
    });
  }
});

describe("steering a running Claude turn", () => {
  let runClaudeAdapter: (opts: AdapterRunOptions) => Promise<AdapterRunResult>;
  let canSteer: (threadId: string, sid: string | null) => boolean;
  let runningTasks: () => number;

  before(async () => {
    process.env.CLAUDE_BIN = FAKE;
    process.env.BRIDGE_DATA_DIR = path.join(tmpRoot, "data");
    process.env.BRIDGE_UNREAD_SETTLE_MS = "400";
    const mod = await import("./adapters/claude.js");
    runClaudeAdapter = mod.runClaudeAdapter;
    canSteer = mod.canSteerClaudeSession;
    runningTasks = () => mod.getClaudeBackgroundTaskSummary().activeBackgroundTasks;
  });
  after(async () => {
    const { killAllTrackedChildren } = await import("./adapters/proc.js");
    killAllTrackedChildren();
    delete process.env.CLAUDE_BIN;
    delete process.env.FAKE_CLAUDE_OLD;
    delete process.env.FAKE_CLAUDE_BOOT_MS;
    delete process.env.BRIDGE_UNREAD_SETTLE_MS;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const session = (threadId = crypto.randomUUID()) => {
    const wakeups: string[] = [];
    let sessionId: string | null = null;
    const run = (prompt: string, extra: Partial<AdapterRunOptions> = {}) =>
      runClaudeAdapter({
        threadId,
        cwd: tmpRoot,
        prompt,
        model: "sonnet",
        role: "primary",
        sessionId,
        onInit: (sid: string) => {
          sessionId = sid;
        },
        onBackgroundWakeup: () => ({
          signal: new AbortController().signal,
          onComplete: (r: AdapterRunResult) => wakeups.push(r.response),
        }),
        ...extra,
      } as AdapterRunOptions);
    return { threadId, run, wakeups, sid: () => sessionId };
  };
  const tools = (r: AdapterRunResult) => r.toolEvents.map((t) => t.summary || t.name).length;

  it("splits the turn where the CLI reads the message, not where it was sent", async () => {
    const s = session();
    // Waits for the tool itself, not for a time: a busy Mac starts the CLI late.
    let atWork = () => {};
    const working = new Promise<void>((r) => (atWork = r));
    const first = s.run("작업 [[tool:800]][[tool:50]]", { onTool: () => atWork() });
    await working;
    assert.ok(canSteer(s.threadId, s.sid()));
    const second = s.run("추가", { steer: true });
    let firstDone = false;
    void first.then(() => (firstDone = true));
    await sleep(60);
    assert.equal(firstDone, false, "the running turn is not cut while its tool still runs");
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual([a.steered, a.isError, tools(a)], ["cut", false, 1]);
    assert.equal(tools(b), 1, "the second tool ran after the message was read");
    assert.equal(b.response, "답변. 읽은 메시지: 작업 / 추가");
    assert.equal(b.steered, undefined);
    assert.deepEqual(s.wakeups, []);
  });

  it("keeps the whole final answer when the message arrives while it is being written", async () => {
    const s = session();
    let atText = () => {};
    const writing = new Promise<void>((r) => (atText = r));
    const first = s.run("보고서 [[text:900]]", { onDelta: () => atText() });
    await writing;
    const second = s.run("추가", { steer: true });
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual([a.steered, a.response], ["answered", "답변. 읽은 메시지: 보고서"]);
    assert.equal(b.response, "답변. 읽은 메시지: 추가");
    await sleep(100);
    assert.deepEqual(s.wakeups, [], "no answer shows up as a background turn");
    const third = await s.run("다음");
    assert.equal(third.response, "답변. 읽은 메시지: 다음", "the process is reused and in step");
  });

  it("several messages at once: all are read and the last one carries the answer", async () => {
    for (const script of ["[[tool:250]]", "[[text:350]]"]) {
      const s = session();
      const first = s.run(`작업 ${script}`);
      await sleep(180);
      const second = s.run("둘", { steer: true });
      const third = s.run("셋", { steer: true });
      const [a, b, c] = await Promise.all([first, second, third]);
      assert.equal(a.isError || b.isError || c.isError, false);
      assert.match(c.response, /둘 \/ 셋$/);
      assert.equal(b.response, "");
      assert.deepEqual(s.wakeups, []);
    }
  });

  it("a message sent as a background task's own turn starts still gets its own answer", async () => {
    const s = session();
    await s.run("감시 [[bg:120]]");
    // Sent right after the "task finished" line: the CLI is already on its way into its own follow-up turn.
    while (runningTasks() > 0) await sleep(2);
    const r = await s.run("질문");
    assert.match(r.response, /읽은 메시지: 질문$/);
    await sleep(150);
    assert.ok(s.wakeups.every((w) => !w.includes("질문")), JSON.stringify(s.wakeups));
  });

  it("stop during the wait ends both runs", async () => {
    const s = session();
    const first = s.run("작업 [[tool:2000]]");
    await sleep(150);
    const ctrl = new AbortController();
    const second = s.run("추가", { steer: true, signal: ctrl.signal });
    await sleep(30);
    ctrl.abort();
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual([a.aborted, b.aborted], [true, true]);
    assert.equal(canSteer(s.threadId, s.sid()), false);
  });

  it("a failed turn does not take the waiting message down with it", async () => {
    const s = session();
    let atText = () => {};
    const writing = new Promise<void>((r) => (atText = r));
    const first = s.run("작업 [[fail]][[text:900]]", { onDelta: () => atText() });
    await writing;
    const second = s.run("추가", { steer: true });
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual([a.isError, a.steered], [true, "answered"]);
    assert.deepEqual([b.isError, b.response], [false, "답변. 읽은 메시지: 추가"]);
  });

  it("a message sent before the CLI is up is not lost", async () => {
    process.env.FAKE_CLAUDE_BOOT_MS = "300";
    const s = session();
    const first = s.run("작업 [[tool:50]]");
    delete process.env.FAKE_CLAUDE_BOOT_MS;
    await sleep(50);
    const second = s.run("추가", { steer: true });
    const [, b] = await Promise.all([first, second]);
    assert.match(b.response, /작업 \/ 추가$/);
  });

  it("never steers into a pair thread's verifier", async () => {
    const s = session();
    const review = s.run("검토 [[tool:300]]", { role: "verifier", readOnly: true });
    await sleep(150);
    assert.equal(canSteer(s.threadId, s.sid()), false);
    await review;
  });

  it("switches at once with a CLI that does not report reads", async () => {
    process.env.FAKE_CLAUDE_OLD = "1";
    const s = session();
    const first = s.run("작업 [[tool:2500]]");
    delete process.env.FAKE_CLAUDE_OLD;
    await sleep(700);
    const second = s.run("추가", { steer: true });
    const a = await Promise.race([first, sleep(900).then(() => null)]);
    assert.equal(a?.steered, "cut");
    assert.equal((await second).response, "답변. 읽은 메시지: 작업 / 추가");
  });
});

// Each case has its own sessions on one server, like real use.
describe("child reports and session messages during a Claude run", { concurrency: true }, () => {
  type Kit = Awaited<ReturnType<typeof start>>;
  const start = async () => {
    process.env.CLAUDE_BIN = FAKE;
    process.env.BRIDGE_DATA_DIR = path.join(tmpRoot, "data2");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-steer-orch-"));
    const { createApp } = await import("./index.js");
    const { app, db, orchestrator } = createApp(path.join(dir, "t.sqlite"), null, 4173);
    const H = { Host: "127.0.0.1:4173", "Content-Type": "application/json" };
    const project = db.createProject({ name: "p", cwd: dir, default_mode: "single", default_provider: "claude" });
    const thread = (title: string, parent: string | null = null, extra: Record<string, unknown> = {}) =>
      db.createThread({
        project_id: project.id,
        title,
        mode: "single",
        primary_provider: "claude",
        primary_model: "sonnet",
        parent_thread_id: parent,
        ...extra,
      }).id;
    const post = async (id: string, body: Record<string, unknown>) =>
      (await app.request(`/api/threads/${id}/messages`, { method: "POST", headers: H, body: JSON.stringify(body) })).json();
    const idle = async (...ids: string[]) => {
      for (let calm = 0; calm < 8; ) {
        await sleep(50);
        calm = ids.some((id) => orchestrator.isRunning(id)) ? 0 : calm + 1;
      }
    };
    const turns = (id: string) => db.listTurns(id);
    const reportsOf = (id: string) => turns(id).filter((t) => t.source_kind === "child_report");
    const answers = (id: string) => turns(id).filter((t) => t.role === "primary");
    const stop = async () => {
      orchestrator.abortAll();
      const { killAllTrackedChildren } = await import("./adapters/proc.js");
      killAllTrackedChildren();
      await sleep(100);
      db.close();
      delete process.env.CLAUDE_BIN;
      fs.rmSync(dir, { recursive: true, force: true });
    };
    return { db, orchestrator, thread, post, idle, turns, reportsOf, answers, stop };
  };
  let kit: Kit;
  before(async () => {
    kit = await start();
  });
  after(() => kit.stop());

  it("reach the running turn, keep the run's own outcome and leave approvals alone", async () => {
    const { orchestrator, thread, post, idle, turns, reportsOf, answers } = kit;
    const busyTop = thread("맨 위 1");
    const busy = thread("작업 중", busyTop);
    const busyChild = thread("하위 1", busy);
    const writingTop = thread("맨 위 2");
    const writing = thread("답 쓰는 중", writingTop);
    const writingChild = thread("하위 2", writing);
    const asking = thread("승인 대기");
    const askingChild = thread("하위 3", asking);

    const endedTop = thread("맨 위 4");
    const ended = thread("막 끝나는 중", endedTop);
    const endedChild = thread("하위 4", ended);
    // The turn ends after the report was accepted for it and before the report reaches the CLI.
    const inner = orchestrator as unknown as { prepareRunCwd: (id: string) => Promise<string> };
    const prepare = inner.prepareRunCwd.bind(orchestrator);
    let prepared = 0;
    inner.prepareRunCwd = async (id) => {
      if (id === ended && ++prepared === 2) await sleep(1500);
      return prepare(id);
    };

    const runs = [
      post(ended, { prompt: "짧은 일 [[tool:2300]]" }),
      post(endedChild, { prompt: "일 넷" }),
      post(busy, { prompt: `큰 작업 ${"[[tool:900]]".repeat(4)}` }),
      post(writing, { prompt: "보고서 [[text:2600]]" }),
      post(asking, { prompt: "승인 [[ask]][[tool:100]]" }),
      post(busyChild, { prompt: "일 하나" }),
      post(writingChild, { prompt: "일 둘" }),
      post(askingChild, { prompt: "일 셋" }),
    ];
    await Promise.all(runs);
    await sleep(700);
    const note = await post(asking, { prompt: "전달 사항", steer: true, sourceThreadId: busyTop });
    assert.equal(note.queued, true, "a message from another session waits for the approval");
    await sleep(1500);
    const [ask] = orchestrator.getPendingPermissions(asking);
    assert.ok(ask, "the approval is still open");
    assert.equal(reportsOf(asking).length, 0);
    orchestrator.resolvePermission(asking, ask.id, "allow");
    await idle(busy, writing, asking, busyChild, writingChild, askingChild, busyTop, writingTop, ended, endedChild, endedTop);

    // Busy with tools: read mid-run, the run's last answer covers both, and only that goes up.
    assert.equal(reportsOf(busy).length, 1);
    assert.deepEqual(answers(busy).map((t) => t.status), ["done", "done"]);
    assert.equal(answers(busy)[1].response, "답변. 읽은 메시지: 큰 작업 / 보고");
    assert.equal(reportsOf(busyTop).length, 1);
    assert.match(reportsOf(busyTop)[0].prompt, /큰 작업 \/ 보고/);

    // Writing the final answer: that answer goes up, not the reply to the report.
    assert.deepEqual(
      answers(writing).map((t) => t.response),
      ["답변. 읽은 메시지: 보고서", "답변. 읽은 메시지: 보고"]
    );
    assert.equal(reportsOf(writingTop).length, 1);
    assert.match(reportsOf(writingTop)[0].prompt, /읽은 메시지: 보고서/);

    assert.deepEqual(
      answers(ended).map((t) => t.response),
      ["답변. 읽은 메시지: 짧은 일", "답변. 읽은 메시지: 보고"]
    );
    assert.equal(reportsOf(endedTop).length, 1);
    assert.match(reportsOf(endedTop)[0].prompt, /읽은 메시지: 짧은 일/);

    assert.equal(reportsOf(asking).length, 1);
    assert.equal(turns(asking).filter((t) => t.source_kind === "session").length, 1);
    assert.ok(!turns(asking).some((t) => t.prompt.startsWith("[백그라운드")));
  });

  it("a follow-up sent while a child writes its answer: the parent hears once, when the child is done", async () => {
    const { orchestrator, thread, post, idle, reportsOf, turns } = kit;
    const top = thread("맨 위 5");
    const child = thread("하위 5", top);
    await post(child, { prompt: "초안 [[text:900]]" });
    // Until the answer is being written: a busy Mac starts the CLI late.
    for (let i = 0; i < 400 && !orchestrator.getLiveTurnOverlay(orchestrator.getLiveTurnId(child) ?? "")?.response; i++) await sleep(25);
    const reply = await post(child, { prompt: "이것도 [[tool:2500]]", steer: true, sourceThreadId: top });
    assert.equal(reply.steered, true);
    await sleep(900);
    assert.equal(reportsOf(top).length, 0, "the child still works on the follow-up");
    await idle(child, top);
    assert.equal(reportsOf(top).length, 1);
    assert.match(reportsOf(top)[0].prompt, /읽은 메시지: 이것도/);
    assert.equal(turns(child).filter((t) => t.role === "primary").length, 2);
  });

  it("a child's report carries its closing answer, not the notes it wrote along the way", async () => {
    const { thread, post, idle, reportsOf } = kit;
    const parent = thread("부모 8");
    const child = thread("하위 8", parent);
    await post(child, { prompt: `${"[[note:2000]][[tool:20]]".repeat(3)} 조사` });
    await idle(child, parent);
    const [r] = reportsOf(parent);
    assert.match(r.prompt, /답변\. 읽은 메시지: 조사/);
    assert.ok(!r.prompt.includes("이하 생략"));
  });

  it("a report the parent had not read when it was stopped is sent again", async () => {
    const { orchestrator, thread, post, idle, reportsOf, answers } = kit;
    const parent = thread("멈춘 부모");
    const child = thread("하위 6", parent);
    await post(parent, { prompt: "긴 일 [[tool:9000]]" });
    await post(child, { prompt: "일" });
    while (reportsOf(parent).length === 0) await sleep(50);
    await sleep(100);
    orchestrator.abort(parent);
    await sleep(500);
    await idle(parent);
    assert.equal(reportsOf(parent).length, 2, "delivered again");
    assert.equal(answers(parent).at(-1)?.response, "답변. 읽은 메시지: 보고");
    await sleep(200);
    assert.equal(orchestrator.parentReports.pending(parent).length, 0);
  });

  it("waits out a compaction, then joins the same run", async () => {
    const { thread, post, idle, reportsOf, answers, orchestrator } = kit;
    const parent = thread("압축 중");
    const child = thread("하위 7", parent);
    await post(parent, { prompt: "일 [[compact:2600]][[tool:2500]][[tool:50]]" });
    await sleep(150);
    await post(child, { prompt: "일" });
    await sleep(2000);
    assert.ok(orchestrator.getCompactingInfo(parent));
    assert.equal(reportsOf(parent).length, 0);
    await idle(parent, child);
    assert.equal(reportsOf(parent).length, 1);
    assert.equal(answers(parent).at(-1)?.response, "답변. 읽은 메시지: 일 / 보고");
  });

  it("a pair run with automatic review gets reports after the review, and the review never sees them", async () => {
    const { thread, post, idle, reportsOf, turns } = kit;
    const pair = { mode: "pair", verifier_provider: "claude", verifier_model: "sonnet", auto_verify: 1 };
    for (const [name, wait] of [["구현 중", 100], ["검증 중", 2300]] as const) {
      const parent = thread(`페어 ${name}`, null, pair);
      const child = thread(`하위 ${name}`, parent);
      await post(parent, { prompt: "고침 [[edit]][[tool:1900]]", autoVerify: true });
      await sleep(wait);
      await post(child, { prompt: "일" });
      await idle(parent, child);
      const all = turns(parent);
      const review = all.find((t) => t.role === "verifier");
      assert.ok(review, `${name}: reviewed`);
      assert.ok(!review.prompt.includes("하위 세션 보고"));
      assert.equal(reportsOf(parent).length, 1, name);
      assert.ok(all.findIndex((t) => t.source_kind === "child_report") > all.indexOf(review), `${name}: after the review`);
    }
  });

  it("typing a message instead of answering an approval closes the approval", async () => {
    const { orchestrator, thread, post, idle, answers } = kit;
    const id = thread("승인 대신 입력");
    await post(id, { prompt: "승인 [[ask]][[tool:50]]" });
    while (!orchestrator.hasPendingPermission(id)) await sleep(20);
    await post(id, { prompt: "그거 말고", steer: true });
    await sleep(50);
    assert.equal(orchestrator.hasPendingPermission(id), false);
    await idle(id);
    assert.equal(answers(id).at(-1)?.response, "답변. 읽은 메시지: 승인 / 그거 말고");
  });
});
