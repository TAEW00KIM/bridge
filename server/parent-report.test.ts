import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ParentReportQueue,
  REPORT_PROMPT_PREFIX,
  REPORT_TOTAL_CHARS,
  buildParentReportPrompt,
  pickReportText,
  summarizeReportText,
  type ChildReport,
} from "./parent-report.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-parent-report-"));
after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function report(partial: Partial<ChildReport> & { key: string }): ChildReport {
  return {
    parentThreadId: "parent",
    childThreadId: "child",
    childTitle: "문서 정리",
    status: "done",
    text: "완료했습니다.",
    createdAt: new Date().toISOString(),
    ...partial,
  };
}

describe("parent report formatting", () => {
  it("keeps only the first lines and caps length", () => {
    const text = Array.from({ length: 20 }, (_, i) => `줄 ${i + 1}`).join("\n");
    const out = summarizeReportText(text, 3, 1000);
    assert.equal(out, "줄 1\n줄 2\n줄 3\n...(이하 생략)");
    const long = summarizeReportText("가".repeat(5000), 6, 100);
    assert.ok(long.length <= 100 + "\n...(이하 생략)".length);
    assert.ok(long.endsWith("(이하 생략)"));
  });

  it("reports the closing answer, with the text before it only when the answer is very short", () => {
    const notes = Array.from({ length: 30 }, (_, i) => `진행 메모 ${i} ${"가".repeat(80)}`).join("\n\n");
    const answer = `결론입니다. ${"나".repeat(400)}`;
    assert.equal(pickReportText(`${notes}\n\n${answer}`, answer), answer);
    const short = pickReportText(`${notes}\n\n표로 정리한 결과\n\n끝났습니다.`, "끝났습니다.");
    assert.ok(short.endsWith("표로 정리한 결과\n\n끝났습니다."));
    assert.ok(short.length <= 1500 && !short.includes("진행 메모 0 "));
    assert.equal(pickReportText("전체 응답"), "전체 응답", "adapters that only return the whole text");
    assert.equal(pickReportText("", "끝"), "끝");
  });

  it("includes title, threadId, status, and stays within the total budget", () => {
    const reports = Array.from({ length: 12 }, (_, i) =>
      report({ key: `k${i}`, childThreadId: `child-${i}`, childTitle: `세션 ${i}`, text: "x".repeat(5000) })
    );
    const prompt = buildParentReportPrompt(reports);
    assert.ok(prompt.startsWith(REPORT_PROMPT_PREFIX));
    assert.match(prompt, /세션: 세션 0 \(threadId: child-0\)/);
    assert.match(prompt, /상태: 완료/);
    assert.match(prompt, /외 \d+건은 길이 제한으로 생략/);
    assert.ok(prompt.length < REPORT_TOTAL_CHARS + 600);
    const waiting = buildParentReportPrompt([report({ key: "w", status: "waiting", text: "Bash 실행 승인" })]);
    assert.match(waiting, /상태: 사용자 확인 대기/);
    assert.match(waiting, /대기 중인 요청/);
  });
});

describe("ParentReportQueue", () => {
  it("delivers immediately when idle, queues while busy, batches, and dedupes", async () => {
    const sent: Array<{ parent: string; prompt: string }> = [];
    let busy = true;
    const q = new ParentReportQueue({
      isBusy: () => busy,
      canReceive: () => true,
      send: async (parent, prompt) => {
        sent.push({ parent, prompt });
      },
    });

    assert.equal(q.enqueue(report({ key: "t1:done", childThreadId: "a", childTitle: "A" })), true);
    assert.equal(q.enqueue(report({ key: "t1:done", childThreadId: "a", childTitle: "A" })), false, "duplicate turn");
    assert.equal(q.enqueue(report({ key: "t2:done", childThreadId: "b", childTitle: "B" })), true);
    await new Promise((r) => setImmediate(r));
    assert.equal(sent.length, 0, "parent busy: nothing sent");
    assert.equal(q.pending("parent").length, 2);

    busy = false;
    assert.equal(await q.flush("parent"), true);
    assert.equal(sent.length, 1, "two reports batched into one turn");
    assert.match(sent[0].prompt, /세션: A/);
    assert.match(sent[0].prompt, /세션: B/);
    assert.equal(q.pending("parent").length, 0);

    assert.equal(await q.flush("parent"), false, "nothing left");
    assert.equal(q.enqueue(report({ key: "t1:done", childThreadId: "a" })), false, "still deduped after delivery");
  });

  it("requeues when the parent starts a run concurrently and drops for archived parents", async () => {
    let fail = true;
    const sent: string[] = [];
    const q = new ParentReportQueue({
      isBusy: () => false,
      canReceive: (id) => id !== "archived",
      send: async (_p, prompt) => {
        if (fail) throw new Error("이미 실행 중");
        sent.push(prompt);
      },
    });
    q.enqueue(report({ key: "r1" }));
    await new Promise((r) => setImmediate(r));
    assert.equal(sent.length, 0);
    assert.equal(q.pending("parent").length, 1, "batch returned to the queue");
    fail = false;
    assert.equal(await q.flush("parent"), true);
    assert.equal(sent.length, 1);

    q.enqueue(report({ key: "r2", parentThreadId: "archived" }));
    await new Promise((r) => setImmediate(r));
    assert.equal(q.pending("archived").length, 0);
  });

  it("goes into the parent's running turn when that turn can take it, and retries until it can", async () => {
    const sent: Array<{ prompt: string; join: boolean; count: number }> = [];
    let joinable = false;
    const q = new ParentReportQueue({
      isBusy: () => true,
      canReceive: () => true,
      canJoin: () => joinable,
      send: async (_p, prompt, batch, join) => {
        sent.push({ prompt, join, count: batch.length });
      },
      joinDelayMs: 10,
      retryMs: 10,
    });
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    q.enqueue(report({ key: "j1", childThreadId: "a", childTitle: "A" }));
    q.enqueue(report({ key: "j2", childThreadId: "b", childTitle: "B" }));
    await wait(60);
    assert.equal(sent.length, 0, "an open approval or a compaction holds the report");
    assert.equal(q.pending("parent").length, 2);
    joinable = true;
    await wait(60);
    assert.deepEqual(sent.map((s) => [s.join, s.count]), [[true, 2]], "children finishing together arrive as one message");
    assert.match(sent[0].prompt, /하던 작업은 멈추지 말고/);
    q.enqueue(report({ key: "j3" }));
    assert.equal(q.take("parent").length, 1, "bridge_check_inbox still gets it first");
    await wait(40);
    assert.equal(sent.length, 1);
  });

  it("replaces an undelivered waiting notice with the child's later result and ignores self-parenting", async () => {
    const q = new ParentReportQueue({ isBusy: () => true, canReceive: () => true, send: async () => {} });
    q.enqueue(report({ key: "t1:waiting", status: "waiting" }));
    q.enqueue(report({ key: "t1:done", status: "done" }));
    const pending = q.pending("parent");
    assert.equal(pending.length, 1);
    assert.equal(pending[0].status, "done");
    assert.equal(q.enqueue(report({ key: "self", parentThreadId: "x", childThreadId: "x" })), false);
  });
});

describe("Orchestrator child -> parent reporting (fake claude CLI)", () => {
  it("reports a finished child run to an idle parent once, and the parent's report run never reports back (cycle)", async () => {
    // Fake claude: answers each stream-json user message with an init + result line.
    const fakeBin = path.join(tmpRoot, "fake-claude.mjs");
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let n = 0;
rl.on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type !== "user") return;
  n += 1;
  const content = msg.message?.content;
  const text = Array.isArray(content) ? content.map((c) => c.text || "").join("") : String(content || "");
  const sid = "fake-sid-" + process.pid;
  const delay = text.includes("slow") ? 600 : 0;
  const isError = text.includes("fail-now");
  const k = n;
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sid, model: "fake" }) + "\\n");
    const reply = "응답 " + k + ": " + text.split("\\n")[0].slice(0, 40) + "\\n둘째 줄";
    process.stdout.write(JSON.stringify({ type: "result", session_id: sid, result: reply, is_error: isError, usage: { input_tokens: 1, output_tokens: 1 } }) + "\\n");
  }, delay);
});
`
    );
    fs.chmodSync(fakeBin, 0o755);
    process.env.CLAUDE_BIN = fakeBin;
    process.env.BRIDGE_DATA_DIR = path.join(tmpRoot, "data");

    const { BridgeDB } = await import("./db.js");
    const { Orchestrator } = await import("./orchestrator.js");
    const db = new BridgeDB(path.join(tmpRoot, "orch.sqlite"));
    const orch = new Orchestrator(db);
    try {
      const projDir = path.join(tmpRoot, "proj");
      fs.mkdirSync(projDir, { recursive: true });
      const project = db.createProject({ name: "p", cwd: projDir, default_mode: "single", default_provider: "claude" });
      const parent = db.createThread({
        project_id: project.id,
        title: "Main",
        mode: "single",
        primary_provider: "claude",
        primary_model: "sonnet",
      });
      const child = db.createThread({
        project_id: project.id,
        title: "문서 정리",
        mode: "single",
        primary_provider: "claude",
        primary_model: "sonnet",
        parent_thread_id: parent.id,
      });
      // Make a parent cycle (Main is also a child of 문서 정리) to prove the loop guard.
      db.updateThread(parent.id, { parent_thread_id: child.id });

      const waitIdle = async () => {
        for (let i = 0; i < 200; i++) {
          await new Promise((r) => setTimeout(r, 25));
          if (!orch.isRunning(parent.id) && !orch.isRunning(child.id)) {
            await new Promise((r) => setTimeout(r, 150));
            if (!orch.isRunning(parent.id) && !orch.isRunning(child.id)) return;
          }
        }
        throw new Error("timeout waiting for runs");
      };

      await orch.sendUserMessage(child.id, "작업을 끝내 주세요", { target: "primary" });
      await waitIdle();

      const parentTurns = db.listTurns(parent.id);
      const childTurns = db.listTurns(child.id);
      const reportTurns = parentTurns.filter((t) => t.role === "user" && t.prompt.startsWith(REPORT_PROMPT_PREFIX));
      assert.equal(reportTurns.length, 1, "parent received exactly one report");
      assert.match(reportTurns[0].prompt, new RegExp(`threadId: ${child.id}`));
      assert.match(reportTurns[0].prompt, /상태: 완료/);
      assert.match(reportTurns[0].prompt, /응답 1: 작업을 끝내 주세요/);
      assert.deepEqual(
        [reportTurns[0].source_kind, reportTurns[0].source_thread_id],
        ["child_report", child.id],
        "report turn is marked with the reporting child"
      );
      assert.equal(
        parentTurns.filter((t) => t.role === "primary" && t.status === "done").length,
        1,
        "parent answered the report"
      );
      assert.equal(childTurns.length, 2, "child got no automatic reply from the parent's report run");
      assert.equal(db.getThread(parent.id)?.title, "Main");

      // --- Parent busy: report waits, then is delivered once after the parent's run ends naturally
      db.updateThread(parent.id, { parent_thread_id: null });
      const countReports = () =>
        db.listTurns(parent.id).filter((t) => t.role === "user" && t.prompt.startsWith(REPORT_PROMPT_PREFIX)).length;
      const parentRun = orch.sendUserMessage(parent.id, "slow 부모 작업", { target: "primary" });
      await orch.sendUserMessage(child.id, "두 번째 작업", { target: "primary" });
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(orch.parentReports.pending(parent.id).length, 1, "queued while parent runs");
      assert.equal(countReports(), 1, "not delivered during the parent's run");
      await parentRun;
      await waitIdle();
      assert.equal(countReports(), 2, "delivered after the parent's run ended");
      assert.equal(orch.parentReports.pending(parent.id).length, 0);

      // --- Failed child run is reported as 실패
      await orch.sendUserMessage(child.id, "fail-now 작업", { target: "primary" });
      await waitIdle();
      const last = db
        .listTurns(parent.id)
        .filter((t) => t.role === "user" && t.prompt.startsWith(REPORT_PROMPT_PREFIX))
        .pop();
      assert.match(last?.prompt || "", /상태: 실패/);

      // --- Interrupting a parent that has a queued report must not lose the user's message
      void orch.sendUserMessage(parent.id, "slow 긴 작업", { target: "primary" });
      await orch.sendUserMessage(child.id, "세 번째 작업", { target: "primary" });
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(orch.parentReports.pending(parent.id).length, 1);
      await orch.sendUserMessage(parent.id, "끼어든 질문", { target: "primary", interrupt: true });
      await waitIdle();
      const pTurns = db.listTurns(parent.id);
      const interruptedUser = pTurns.find((t) => t.role === "user" && t.prompt === "끼어든 질문");
      assert.ok(interruptedUser, "user's interrupting message was accepted");
      const idx = pTurns.indexOf(interruptedUser!);
      assert.ok(
        pTurns.slice(idx + 1).some((t) => t.role === "primary" && t.status === "done"),
        "user's message got an answer"
      );
      assert.equal(countReports(), 4, "queued report still delivered after the user's run");
    } finally {
      orch.abortAll();
      const { killAllTrackedChildren } = await import("./adapters/proc.js");
      killAllTrackedChildren();
      db.close();
      delete process.env.CLAUDE_BIN;
    }
  });
});

describe("a report left when the store is already closed", () => {
  it("is logged, not thrown where nobody catches it", async () => {
    const thrown: unknown[] = [];
    const note = (err: unknown) => thrown.push(err);
    process.on("unhandledRejection", note);
    let closed = false;
    const logs: string[] = [];
    const q = new ParentReportQueue({
      isBusy: () => !closed,
      canReceive: () => {
        throw new Error("database is not open");
      },
      send: async () => {},
      log: (msg) => logs.push(msg),
    });
    try {
      q.enqueue(report({ key: "a" })); // waits for the busy parent
      closed = true;
      q.flushSafely("parent"); // the parent's run ends during shutdown
      q.enqueue(report({ key: "b" }));
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      process.off("unhandledRejection", note);
    }
    assert.deepEqual(thrown, []);
    assert.equal(logs.filter((l) => l.includes("database is not open")).length, 2);
  });
});

describe("the signal that the list of sessions is another", () => {
  it("goes out at once, and then once a second while more comes", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { BridgeDB } = await import("./db.js");
    const { Orchestrator } = await import("./orchestrator.js");
    const db = new BridgeDB(":memory:");
    const orch = new Orchestrator(db);
    const seen: string[] = [];
    orch.subscribeGlobal((e) => e.type === "threads_changed" && seen.push(e.threadId ?? ""));
    const changed = (id: string) => (orch as unknown as { listChanged: (id: string) => void }).listChanged(id);
    for (let i = 0; i < 30; i++) changed("a");
    changed("b");
    assert.deepEqual(seen, ["a", "b"]);
    t.mock.timers.tick(1_000);
    assert.deepEqual(seen, ["a", "b", "a"], "the last state is told too");
    t.mock.timers.tick(5_000);
    changed("a");
    assert.deepEqual(seen, ["a", "b", "a", "a"], "quiet since: at once again");
    db.close();
  });
});
