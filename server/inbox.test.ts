import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MessageQueue, type MessageQueueStore, type QueuedMessage } from "./message-queue.js";
import { ParentReportQueue, type ChildReport } from "./parent-report.js";
import type { QueuedMessageRow } from "./types.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-inbox-"));
after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function memoryStore(): MessageQueueStore {
  const rows: QueuedMessageRow[] = [];
  let seq = 0;
  return {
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

describe("Inbox (bridge_check_inbox) queue primitives", () => {
  it("takes only other sessions' messages for that session, keeps user messages, and never sends them twice", () => {
    const busy = new Set(["A", "B"]);
    const sent: QueuedMessage[] = [];
    const delivered: string[] = [];
    const queue = new MessageQueue({
      store: memoryStore(),
      isBusy: (t) => busy.has(t),
      canReceive: () => true,
      send: (t, msg) => {
        sent.push(msg);
        busy.add(t);
        return true;
      },
      onDelivered: (msg) => delivered.push(msg.prompt),
    });
    queue.enqueue("A", { prompt: "user first" });
    queue.enqueue("A", { prompt: "answer 1", source: "session", sourceThreadId: "S" });
    queue.enqueue("A", { prompt: "answer 2", source: "session", sourceThreadId: "S" });
    queue.enqueue("B", { prompt: "for B", source: "session", sourceThreadId: "S" });

    const taken = queue.takeFromSessions("A");
    assert.deepEqual(taken.map((m) => m.prompt), ["answer 1", "answer 2"], "oldest first, session messages only");
    assert.deepEqual(queue.list("A").map((m) => m.prompt), ["user first"], "the user's queued message stays");
    assert.deepEqual(queue.list("B").map((m) => m.prompt), ["for B"], "another session's inbox is untouched");
    assert.deepEqual(delivered, ["answer 1", "answer 2"]);
    assert.deepEqual(queue.takeFromSessions("A"), [], "a second check returns nothing");

    // Turn ends: only the user's message is sent; the pulled ones are not delivered again.
    busy.delete("A");
    queue.onRunFinished("A", false);
    assert.deepEqual(sent.map((m) => m.prompt), ["user first"]);
    busy.delete("A");
    queue.onRunFinished("A", false);
    assert.deepEqual(sent.map((m) => m.prompt), ["user first"], "nothing else left to send");
    assert.deepEqual(delivered, ["answer 1", "answer 2", "user first"], "turn-end sends report delivery too");
  });

  it("takes undelivered child reports so the turn end does not deliver them again", async () => {
    const sends: string[] = [];
    let busy = true;
    const reports = new ParentReportQueue({
      isBusy: () => busy,
      canReceive: () => true,
      send: async (_p, prompt) => {
        sends.push(prompt);
      },
    });
    const r = (key: string): ChildReport => ({
      key,
      parentThreadId: "P",
      childThreadId: "C",
      childTitle: "child",
      status: "done",
      text: "done text",
      createdAt: new Date().toISOString(),
    });
    reports.enqueue(r("k1"));
    assert.equal(reports.pending("P").length, 1);
    assert.deepEqual(reports.take("P").map((x) => x.key), ["k1"]);
    assert.deepEqual(reports.take("P"), []);
    busy = false;
    assert.equal(await reports.flush("P"), false, "nothing left to flush");
    assert.deepEqual(sends, []);
  });
});

describe("Inbox over HTTP (fake claude CLI)", () => {
  it("pulls a queued answer during a running turn, records it in the transcript, flips the sender's line, and checks the caller", async () => {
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
  const delay = text.includes("long") ? 1500 : 30;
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
    const { app, db, orchestrator } = createApp(path.join(tmpRoot, "inbox.sqlite"), null, 4173);
    const H = { Host: "127.0.0.1:4173", "Content-Type": "application/json" };
    const post = (url: string, body: unknown) =>
      app.request(url, { method: "POST", headers: H, body: JSON.stringify(body) });
    try {
      const projDir = path.join(tmpRoot, "proj");
      fs.mkdirSync(projDir, { recursive: true });
      const project = db.createProject({ name: "p", cwd: projDir, default_mode: "single", default_provider: "claude" });
      const mk = (title: string, parent?: string) =>
        db.createThread({
          project_id: project.id,
          title,
          mode: "single",
          primary_provider: "claude",
          primary_model: "sonnet",
          parent_thread_id: parent ?? null,
        });
      const worker = mk("Long worker");
      const main = mk("Main");
      const child = mk("Child", worker.id);

      // The worker starts a long turn; Main answers while it runs, and the user also queues a message.
      await post(`/api/threads/${worker.id}/messages`, { prompt: "long task" });
      assert.equal(orchestrator.isRunning(worker.id), true);
      const answer = (await (
        await post(`/api/threads/${worker.id}/messages`, { prompt: "Main's answer", sourceThreadId: main.id })
      ).json()) as { queued: boolean; position: number; queueId: string };
      assert.equal(answer.queued, true);
      await post(`/api/threads/${worker.id}/messages`, { prompt: "user follow-up" });
      // Main's MCP server records its send line with the queue id.
      const linkRes = (await (
        await post(`/api/threads/${main.id}/session-links`, {
          action: "send",
          targetThreadId: worker.id,
          queued: true,
          position: answer.position,
          queueId: answer.queueId,
        })
      ).json()) as { link: { id: string; delivered_at: string | null } };
      assert.equal(linkRes.link.delivered_at, null);
      // A child report waiting for the worker's turn end.
      orchestrator.parentReports.enqueue({
        key: "child-done",
        parentThreadId: worker.id,
        childThreadId: child.id,
        childTitle: child.title,
        status: "done",
        text: "child finished",
        createdAt: new Date().toISOString(),
      });

      // Permission: only the session itself.
      assert.equal((await post(`/api/threads/${worker.id}/inbox`, {})).status, 403);
      assert.equal((await post(`/api/threads/${worker.id}/inbox`, { callerThreadId: main.id })).status, 403);
      assert.equal(db.listQueuedMessages(worker.id).length, 2, "a refused check takes nothing");

      const res = await post(`/api/threads/${worker.id}/inbox`, { callerThreadId: worker.id });
      assert.equal(res.status, 200);
      const { messages } = (await res.json()) as {
        messages: Array<{ kind: string; fromThreadId: string; fromTitle: string; text: string; status?: string }>;
      };
      assert.deepEqual(
        messages.map((m) => [m.kind, m.fromTitle, m.text]),
        [
          ["session", "Main", "Main's answer"],
          ["child_report", "Child", "child finished"],
        ]
      );
      assert.equal(orchestrator.isRunning(worker.id), true, "pulled during the running turn");
      assert.deepEqual(
        db.listQueuedMessages(worker.id).map((r) => r.prompt),
        ["user follow-up"],
        "the user's queued message is left for the turn end"
      );
      const inboxTurns = db.listTurns(worker.id).filter((t) => t.delivered_via === "inbox");
      assert.deepEqual(
        inboxTurns.map((t) => [t.source_kind, t.source_thread_id]),
        [
          ["session", main.id],
          ["child_report", child.id],
        ],
        "kept in the receiver's transcript as outlined bubbles"
      );
      const mainLinks = db.listSessionLinks(main.id);
      assert.ok(mainLinks[0].delivered_at, "the sender's queued line is now delivered");
      const again = (await (await post(`/api/threads/${worker.id}/inbox`, { callerThreadId: worker.id })).json()) as {
        messages: unknown[];
      };
      assert.deepEqual(again.messages, []);

      // Turn end: the user's message runs; the pulled answer and report are not delivered again.
      for (let i = 0; i < 200; i++) {
        await new Promise((r) => setTimeout(r, 25));
        if (!orchestrator.isRunning(worker.id) && db.listQueuedMessages(worker.id).length === 0) {
          await new Promise((r) => setTimeout(r, 400));
          if (!orchestrator.isRunning(worker.id)) break;
        }
      }
      const userTurns = db.listTurns(worker.id).filter((t) => t.role === "user");
      assert.equal(userTurns.filter((t) => t.prompt === "Main's answer").length, 1, "no duplicate delivery");
      assert.equal(userTurns.filter((t) => t.source_kind === "child_report").length, 1, "report not sent again");
      assert.ok(userTurns.some((t) => t.prompt === "user follow-up" && !t.delivered_via));
    } finally {
      orchestrator.abortAll();
      const { killAllTrackedChildren } = await import("./adapters/proc.js");
      killAllTrackedChildren();
      db.close();
      delete process.env.CLAUDE_BIN;
    }
  });
});
