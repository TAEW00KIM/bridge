import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MessageQueue, type MessageQueueStore, type QueuedMessage } from "./message-queue.js";
import type { QueuedMessageRow } from "./types.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-message-queue-"));
after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function memoryStore(initial: QueuedMessageRow[] = []): MessageQueueStore & { rows: QueuedMessageRow[] } {
  const rows = [...initial];
  let seq = rows.reduce((m, r) => Math.max(m, r.seq ?? 0), 0);
  return {
    rows,
    insert: (row) => {
      const withSeq = { ...row, seq: row.seq ?? ++seq };
      rows.push(withSeq);
      return withSeq;
    },
    list: (threadId) =>
      rows.filter((r) => !threadId || r.thread_id === threadId).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)),
    remove: (id) => {
      const i = rows.findIndex((r) => r.id === id);
      if (i < 0) return false;
      rows.splice(i, 1);
      return true;
    },
    minSeq: () => rows.reduce((m, r) => Math.min(m, r.seq ?? 1), 1),
  };
}

function harness(opts: { initial?: QueuedMessageRow[] } = {}) {
  const store = memoryStore(opts.initial);
  const busy = new Set<string>();
  const archived = new Set<string>();
  const sent: Array<{ threadId: string; msg: QueuedMessage }> = [];
  let failNext = false;
  const changes: string[] = [];
  const queue = new MessageQueue({
    store,
    isBusy: (t) => busy.has(t),
    canReceive: (t) => !archived.has(t),
    send: (t, msg) => {
      if (failNext) {
        failNext = false;
        return false;
      }
      sent.push({ threadId: t, msg });
      busy.add(t); // a started run makes the session busy
      return true;
    },
    onChange: (t) => changes.push(t),
    abortedDrainDelayMs: 20,
  });
  const finishRun = (t: string, aborted = false) => {
    busy.delete(t);
    queue.onRunFinished(t, aborted);
  };
  return {
    store,
    busy,
    archived,
    sent,
    changes,
    queue,
    finishRun,
    failOnce: () => {
      failNext = true;
    },
  };
}

describe("MessageQueue", () => {
  it("queues while busy and sends one message per finished turn in arrival order", () => {
    const h = harness();
    h.busy.add("A");
    const r1 = h.queue.enqueue("A", { prompt: "첫째" });
    const r2 = h.queue.enqueue("A", { prompt: "둘째", source: "session", sourceThreadId: "MAIN" });
    const r3 = h.queue.enqueue("A", { prompt: "셋째" });
    assert.deepEqual([r1.position, r2.position, r3.position], [1, 2, 3]);
    assert.equal(r1.dispatched, false);
    assert.equal(h.sent.length, 0, "nothing sent while the turn runs");
    assert.deepEqual(
      h.queue.list("A").map((m) => [m.prompt, m.source]),
      [
        ["첫째", "user"],
        ["둘째", "session"],
        ["셋째", "user"],
      ],
      "people and sessions share one ordered list"
    );

    h.finishRun("A");
    assert.deepEqual(h.sent.map((s) => s.msg.prompt), ["첫째"]);
    h.finishRun("A");
    h.finishRun("A");
    assert.deepEqual(h.sent.map((s) => s.msg.prompt), ["첫째", "둘째", "셋째"]);
    assert.equal(h.sent[1].msg.sourceThreadId, "MAIN");
    assert.equal(h.queue.list("A").length, 0);
    h.finishRun("A");
    assert.equal(h.sent.length, 3, "empty queue sends nothing");
  });

  it("keeps sessions separate", () => {
    const h = harness();
    h.busy.add("A");
    h.busy.add("B");
    h.queue.enqueue("A", { prompt: "a1" });
    h.queue.enqueue("B", { prompt: "b1" });
    h.finishRun("B");
    assert.deepEqual(h.sent.map((s) => `${s.threadId}:${s.msg.prompt}`), ["B:b1"]);
    assert.equal(h.queue.list("A").length, 1);
    assert.deepEqual([...h.queue.byThread().keys()], ["A"]);
  });

  it("skips the auto-send after a user stop, keeps the list, and resumes after the next turn", () => {
    const h = harness();
    h.busy.add("A");
    h.queue.enqueue("A", { prompt: "대기" });
    h.queue.noteUserAbort("A");
    h.finishRun("A", true);
    assert.equal(h.sent.length, 0, "stop does not trigger the queued message");
    assert.equal(h.queue.list("A").length, 1, "queued message is kept");

    // The user then sends something directly; when that turn ends normally the queue moves again.
    h.busy.add("A");
    h.finishRun("A");
    assert.deepEqual(h.sent.map((s) => s.msg.prompt), ["대기"]);
  });

  it("waits briefly after a non-user abort (interrupt) so the interrupting message goes first", async () => {
    const h = harness();
    h.busy.add("A");
    h.queue.enqueue("A", { prompt: "대기" });
    h.finishRun("A", true);
    assert.equal(h.sent.length, 0, "not sent synchronously");
    h.busy.add("A"); // the interrupting message's run started meanwhile
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(h.sent.length, 0, "still busy: waits for that run");
    h.finishRun("A");
    assert.deepEqual(h.sent.map((s) => s.msg.prompt), ["대기"]);
  });

  it("does not auto-send messages restored at startup until the session's next turn ends", () => {
    const restored: QueuedMessageRow = {
      id: "q1",
      thread_id: "A",
      seq: 1,
      prompt: "재시작 전 대기",
      target: "primary",
      attachments_json: "[]",
      auto_verify: null,
      source: "user",
      source_thread_id: null,
      created_at: new Date().toISOString(),
    };
    const h = harness({ initial: [restored] });
    assert.equal(h.queue.isHeld("A"), true);
    assert.equal(h.queue.drain("A"), null, "idle after restart: held, not sent");
    h.busy.add("A");
    h.finishRun("A");
    assert.deepEqual(h.sent.map((s) => s.msg.prompt), ["재시작 전 대기"]);
  });

  it("puts a message back at the front when the send cannot start, and holds for archived sessions", () => {
    const h = harness();
    h.busy.add("A");
    h.queue.enqueue("A", { prompt: "1" });
    h.queue.enqueue("A", { prompt: "2" });
    h.failOnce();
    h.finishRun("A");
    assert.equal(h.sent.length, 0);
    assert.deepEqual(h.queue.list("A").map((m) => m.prompt), ["1", "2"], "order kept after a failed start");

    h.archived.add("A");
    h.queue.drain("A");
    assert.equal(h.sent.length, 0, "archived session receives nothing");
    h.archived.delete("A");
    h.queue.drain("A");
    assert.deepEqual(h.sent.map((s) => s.msg.prompt), ["1"]);
  });

  it("removes and takes single messages, and dispatches right away if the session went idle", () => {
    const h = harness();
    h.busy.add("A");
    const a = h.queue.enqueue("A", { prompt: "취소할 것" });
    const b = h.queue.enqueue("A", { prompt: "바로 보낼 것" });
    assert.equal(h.queue.remove("B", a.message.id), false, "wrong session cannot remove it");
    assert.equal(h.queue.remove("A", a.message.id), true);
    const taken = h.queue.take("A", b.message.id);
    assert.equal(taken?.prompt, "바로 보낼 것");
    assert.equal(h.queue.list("A").length, 0);

    h.busy.delete("A");
    const c = h.queue.enqueue("A", { prompt: "유휴" });
    assert.equal(c.dispatched, true, "idle session: sent immediately");
    assert.deepEqual(h.sent.map((s) => s.msg.prompt), ["유휴"]);
  });
});

/** Inserts a queued row directly (as if queued earlier) and returns its id. */
function messageQueue(db: { insertQueuedMessage: (r: QueuedMessageRow) => QueuedMessageRow }, threadId: string, prompt: string) {
  const id = `q-${Math.random().toString(36).slice(2)}`;
  db.insertQueuedMessage({
    id,
    thread_id: threadId,
    prompt,
    target: "primary",
    attachments_json: "[]",
    auto_verify: null,
    source: "user",
    source_thread_id: null,
    created_at: new Date().toISOString(),
  });
  return id;
}

describe("Queued messages over HTTP (fake claude CLI)", () => {
  it("queues sends to a running session, returns queued+position, and sends them in order after the turn", async () => {
    const fakeBin = path.join(tmpRoot, "fake-claude.mjs");
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type !== "user") return;
  const content = msg.message?.content;
  const text = Array.isArray(content) ? content.map((c) => c.text || "").join("") : String(content || "");
  const sid = "fake-sid-" + process.pid;
  const delay = text.includes("slow") ? 500 : 30;
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sid, model: "fake" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", session_id: sid, result: "ok: " + text.slice(0, 30), is_error: false, usage: { input_tokens: 1, output_tokens: 1 } }) + "\\n");
  }, delay);
});
`
    );
    fs.chmodSync(fakeBin, 0o755);
    process.env.CLAUDE_BIN = fakeBin;
    process.env.BRIDGE_DATA_DIR = path.join(tmpRoot, "data");

    const { createApp } = await import("./index.js");
    const dbPath = path.join(tmpRoot, "queue.sqlite");
    const { app, db, orchestrator } = createApp(dbPath, null, 4173);
    const H = { Host: "127.0.0.1:4173", "Content-Type": "application/json" };
    const post = (url: string, body: unknown) =>
      app.request(url, { method: "POST", headers: H, body: JSON.stringify(body) });
    try {
      const projDir = path.join(tmpRoot, "proj");
      fs.mkdirSync(projDir, { recursive: true });
      const project = db.createProject({ name: "p", cwd: projDir, default_mode: "single", default_provider: "claude" });
      const mk = (title: string) =>
        db.createThread({ project_id: project.id, title, mode: "single", primary_provider: "claude", primary_model: "sonnet" });
      const target = mk("작업");
      const sender = mk("Main");

      const waitIdle = async () => {
        for (let i = 0; i < 300; i++) {
          await new Promise((r) => setTimeout(r, 25));
          if (!orchestrator.isRunning(target.id) && db.listQueuedMessages(target.id).length === 0) {
            await new Promise((r) => setTimeout(r, 150));
            if (!orchestrator.isRunning(target.id)) return;
          }
        }
        throw new Error("timeout waiting for the queue to drain");
      };

      const first = await post(`/api/threads/${target.id}/messages`, { prompt: "slow 첫 작업" });
      assert.equal(first.status, 202);
      assert.equal(((await first.json()) as { queued: boolean }).queued, false);
      assert.equal(orchestrator.isRunning(target.id), true);

      const second = await post(`/api/threads/${target.id}/messages`, { prompt: "두 번째" });
      assert.equal(second.status, 202, "running session no longer answers 409");
      const secondBody = (await second.json()) as { queued: boolean; position: number; queueId: string };
      assert.equal(secondBody.queued, true);
      assert.equal(secondBody.position, 1);

      const third = await post(`/api/threads/${target.id}/messages`, {
        prompt: "세 번째 (세션이 보냄)",
        sourceThreadId: sender.id,
      });
      const thirdBody = (await third.json()) as { queued: boolean; position: number };
      assert.deepEqual([thirdBody.queued, thirdBody.position], [true, 2]);

      const list = (await (await app.request("/api/threads", { headers: H })).json()) as {
        threads: Array<{ id: string; queued: Array<{ prompt: string; source: string; sourceThreadId: string | null }> }>;
      };
      const row = list.threads.find((t) => t.id === target.id)!;
      assert.deepEqual(
        row.queued.map((q) => [q.prompt, q.source, q.sourceThreadId]),
        [
          ["두 번째", "user", null],
          ["세 번째 (세션이 보냄)", "session", sender.id],
        ],
        "thread list carries the queue for every client"
      );

      await waitIdle();
      const userPrompts = db
        .listTurns(target.id)
        .filter((t) => t.role === "user")
        .map((t) => t.prompt);
      assert.deepEqual(userPrompts, ["slow 첫 작업", "두 번째", "세 번째 (세션이 보냄)"], "sent in order after each turn");
      const fromSession = db.listTurns(target.id).find((t) => t.prompt === "세 번째 (세션이 보냄)")!;
      assert.deepEqual(
        [fromSession.source_kind, fromSession.source_thread_id],
        ["session", sender.id],
        "the sender survives the queue and is stored on the turn"
      );
      const fromUser = db.listTurns(target.id).find((t) => t.prompt === "두 번째")!;
      assert.equal(fromUser.source_kind ?? null, null, "a person's message has no source");

      // --- User stop keeps the queue and skips the auto-send; DELETE cancels a queued message
      await post(`/api/threads/${target.id}/messages`, { prompt: "slow 멈출 작업" });
      const q = (await (await post(`/api/threads/${target.id}/messages`, { prompt: "멈춘 뒤 대기" })).json()) as {
        queueId: string;
      };
      const stopped = (await (await post(`/api/threads/${target.id}/abort`, {})).json()) as { stopped: boolean };
      assert.equal(stopped.stopped, true);
      for (let i = 0; i < 100 && orchestrator.isRunning(target.id); i++) await new Promise((r) => setTimeout(r, 25));
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(db.listQueuedMessages(target.id).length, 1, "still queued after the stop");
      assert.ok(!db.listTurns(target.id).some((t) => t.prompt === "멈춘 뒤 대기"), "not sent after the stop");
      const del = await app.request(`/api/threads/${target.id}/queue/${q.queueId}`, { method: "DELETE", headers: H });
      assert.equal(del.status, 200);
      assert.equal(db.listQueuedMessages(target.id).length, 0);

      // --- "Send now": idle send starts a turn; running + interrupt replaces the turn; a rejected start keeps it queued
      const idleQ = messageQueue(db, target.id, "지금 보낼 것 (유휴)");
      const idleRes = await post(`/api/threads/${target.id}/queue/${idleQ}/send`, {});
      assert.equal(idleRes.status, 202);
      await waitIdle();
      assert.ok(db.listTurns(target.id).some((t) => t.role === "user" && t.prompt === "지금 보낼 것 (유휴)"));

      await post(`/api/threads/${target.id}/messages`, { prompt: "slow 끊길 작업" });
      const runQ = (await (await post(`/api/threads/${target.id}/messages`, { prompt: "끼어들 메시지" })).json()) as {
        queueId: string;
      };
      const intr = (await (await post(`/api/threads/${target.id}/queue/${runQ.queueId}/send`, { mode: "interrupt" })).json()) as {
        interrupted: boolean;
      };
      assert.equal(intr.interrupted, true);
      await waitIdle();
      const prompts = db.listTurns(target.id).filter((t) => t.role === "user").map((t) => t.prompt);
      assert.equal(prompts[prompts.length - 1], "끼어들 메시지", "interrupting message ran after the stopped turn");

      const failQ = messageQueue(db, target.id, "시작 실패할 것");
      const original = orchestrator.sendUserMessage.bind(orchestrator);
      orchestrator.sendUserMessage = async () => {
        throw new Error("이미 실행 중인 작업이 있습니다.");
      };
      try {
        await post(`/api/threads/${target.id}/queue/${failQ}/send`, {});
        await new Promise((r) => setTimeout(r, 100));
      } finally {
        orchestrator.sendUserMessage = original;
      }
      assert.deepEqual(
        db.listQueuedMessages(target.id).map((r) => r.prompt),
        ["시작 실패할 것"],
        "a send that never started is put back in the queue"
      );
    } finally {
      orchestrator.abortAll();
      const { killAllTrackedChildren } = await import("./adapters/proc.js");
      killAllTrackedChildren();
      db.close();
      delete process.env.CLAUDE_BIN;
    }
  });
});
