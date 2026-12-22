import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCompactThresholdTokens, shouldCompactAgyAfterTurn } from "./compact-policy.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-compact-"));
after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("AGY compaction threshold policy", () => {
  it("resolves token counts, K/M shorthand, and percentages", () => {
    assert.equal(resolveCompactThresholdTokens("524288"), 524288);
    assert.equal(resolveCompactThresholdTokens("512K"), 512000);
    assert.equal(resolveCompactThresholdTokens("0.5M"), 500000);
    assert.equal(resolveCompactThresholdTokens("50%", 1048576), 524288);
    assert.equal(resolveCompactThresholdTokens("50%"), null, "percent needs the context size");
    assert.equal(resolveCompactThresholdTokens(null), null);
    assert.equal(resolveCompactThresholdTokens("abc"), null);
  });

  it("compacts only finished AGY primary turns at or above the threshold", () => {
    const turn = (usage: object, extra: Partial<{ provider: string; role: string; status: string }> = {}) =>
      ({
        provider: "agy",
        role: "primary",
        status: "done",
        usage_json: JSON.stringify(usage),
        ...extra,
      }) as Parameters<typeof shouldCompactAgyAfterTurn>[0];
    assert.deepEqual(shouldCompactAgyAfterTurn(turn({ context_used: 524288 }), "524288"), {
      contextTokens: 524288,
      thresholdTokens: 524288,
    });
    assert.equal(shouldCompactAgyAfterTurn(turn({ context_used: 523221 }), "524288"), null, "observed max stays below");
    assert.equal(shouldCompactAgyAfterTurn(turn({ context_used: 600000 }), null), null, "threshold off");
    assert.equal(shouldCompactAgyAfterTurn(turn({ context_used: 600000 }, { provider: "claude" }), "524288"), null);
    assert.equal(shouldCompactAgyAfterTurn(turn({ context_used: 600000 }, { role: "verifier" }), "524288"), null);
    assert.equal(shouldCompactAgyAfterTurn(turn({ context_used: 600000 }, { status: "error" }), "524288"), null);
    assert.equal(shouldCompactAgyAfterTurn(turn({}), "524288"), null);
    assert.ok(shouldCompactAgyAfterTurn(turn({ context_used: 600000, context_size: 1048576 }), "50%"));
  });
});

describe("Idle compaction minimum per provider", () => {
  it("uses 400000 for AGY and 200k for Claude by default, both configurable, and skips child or expired threads", async () => {
    const { BridgeDB } = await import("./db.js");
    const { findIdleCompactCandidate } = await import("./index.js");
    const db = new BridgeDB(path.join(tmpRoot, "idle.sqlite"));
    try {
      const defaults = db.getIdleCompactSettings();
      assert.equal(defaults.minTokens, 200_000);
      assert.equal(defaults.agyMinTokens, 400_000);
      // settings saved before the split (no agyMinTokens) keep the 400k AGY default
      db.setSetting("idle_compact", JSON.stringify({ enabled: true, idleMinutes: 54, minTokens: 200_000 }));
      assert.equal(db.getIdleCompactSettings().agyMinTokens, 400_000);

      const projDir = path.join(tmpRoot, "idle-proj");
      fs.mkdirSync(projDir, { recursive: true });
      const project = db.createProject({ name: "idle", cwd: projDir, default_mode: "single", default_provider: "agy" });
      const mk = (provider: "agy" | "claude", used: number, parentThreadId?: string) => {
        const t = db.createThread({
          project_id: project.id,
          title: `${provider}-${used}${parentThreadId ? "-child" : ""}`,
          mode: "single",
          primary_provider: provider,
          primary_model: "m",
          parent_thread_id: parentThreadId ?? null,
        });
        db.updateThread(t.id, { primary_sid: `sid-${t.id}` });
        const turn = db.createTurn({ thread_id: t.id, role: "primary", provider, model: "m", prompt: "x", response: "y", status: "done", round: 0 });
        db.updateTurn(turn.id, { usage_json: JSON.stringify({ context_used: used }) });
        return { thread: t, turn };
      };
      const pick = (settings = db.getIdleCompactSettings(), nowOffsetMin = 56) => {
        const attempted = new Map<string, string>();
        const picked: string[] = [];
        for (;;) {
          const c = findIdleCompactCandidate({
            db,
            settings,
            isThreadBusy: () => false,
            attemptedTurnByThread: attempted,
            nowMs: Date.now() + nowOffsetMin * 60_000,
          });
          if (!c) return picked;
          attempted.set(c.thread.id, c.latestTurnId);
          picked.push(c.thread.title);
        }
      };
      mk("agy", 300_000);
      const bigAgy = mk("agy", 430_000);
      const bigClaude = mk("claude", 260_000);
      mk("claude", 150_000);
      // Spawned child threads must never be idle-compacted
      mk("claude", 450_000, bigClaude.thread.id);
      mk("agy", 480_000, bigAgy.thread.id);
      assert.deepEqual(pick().sort(), ["agy-430000", "claude-260000"]);
      // Past 1h cache expiry (60m > 59m cap) -> skipped to avoid cold cache rebuild
      assert.deepEqual(pick(db.getIdleCompactSettings(), 60), []);

      const updated = db.updateIdleCompactSettings({ agyMinTokens: 250_000 });
      assert.equal(updated.agyMinTokens, 250_000);
      assert.equal(updated.minTokens, 200_000, "Claude minimum unchanged");
      assert.deepEqual(pick(updated).sort(), ["agy-300000", "agy-430000", "claude-260000"]);
      assert.equal(db.updateIdleCompactSettings({ agyMinTokens: 10 }).agyMinTokens, 50_000, "clamped");
    } finally {
      db.close();
    }
  });
});

describe("AGY /compact over ACP (fake agy acp)", () => {
  it("compacts after a turn crosses the threshold and queues messages sent meanwhile in order", async () => {
    const logFile = path.join(tmpRoot, "acp-log.jsonl");
    const fakeAgy = path.join(tmpRoot, "fake-agy.mjs");
    // Minimal ACP agent. Like real agy, the usage_update inside a /compact turn still reports the pre-compaction size.
    fs.writeFileSync(
      fakeAgy,
      `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
if (process.argv[2] !== "acp") { fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: process.argv.slice(2) }) + "\\n"); process.exit(0); }
const used = new Map();
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: 1 } });
  if (m.method === "session/new") { used.set("s1", 0); return send({ id: m.id, result: { sessionId: "s1" } }); }
  if (m.method === "session/set_mode" || m.method === "session/set_model") return send({ id: m.id, result: {} });
  if (m.method === "session/prompt") {
    const sid = m.params.sessionId;
    const text = (m.params.prompt || []).map((b) => b.text || "").join("");
    fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ prompt: text.slice(0, 40), at: Date.now() }) + "\\n");
    const cur = used.get(sid) || 0;
    if (text.startsWith("/compact")) {
      setTimeout(() => {
        update(sid, { sessionUpdate: "usage_update", used: cur, size: 1048576 });
        used.set(sid, 20000);
        send({ id: m.id, result: { stopReason: "end_turn" } });
      }, 300);
      return;
    }
    const next = cur + (text.includes("big") ? 600000 : 1000);
    used.set(sid, next);
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
    update(sid, { sessionUpdate: "usage_update", used: next, size: 1048576 });
    return send({ id: m.id, result: { stopReason: "end_turn" } });
  }
  if (m.id != null) send({ id: m.id, result: {} });
});
`
    );
    fs.chmodSync(fakeAgy, 0o755);
    process.env.AGY_BIN = fakeAgy;
    process.env.BRIDGE_DATA_DIR = path.join(tmpRoot, "data");

    const { createApp } = await import("./index.js");
    const { killAllTrackedChildren } = await import("./adapters/proc.js");
    const { app, db, orchestrator } = createApp(path.join(tmpRoot, "compact.sqlite"));
    const headers = { Host: "127.0.0.1:4173", "Content-Type": "application/json" };
    try {
      const projDir = path.join(tmpRoot, "proj");
      fs.mkdirSync(projDir, { recursive: true });
      const project = db.createProject({ name: "p", cwd: projDir, default_mode: "single", default_provider: "agy" });
      const thread = db.createThread({
        project_id: project.id,
        title: "agy 테스트",
        mode: "single",
        primary_provider: "agy",
        primary_model: "gemini-4-neon-low",
      });
      const prompts = () =>
        fs.existsSync(logFile)
          ? fs
              .readFileSync(logFile, "utf8")
              .trim()
              .split("\n")
              .map((l) => JSON.parse(l) as { prompt?: string; argv?: string[] })
          : [];
      const post = (prompt: string) =>
        app.request(`/api/threads/${thread.id}/messages`, { method: "POST", headers, body: JSON.stringify({ prompt }) });
      const waitFor = async (cond: () => boolean, label: string, ms = 8000) => {
        const until = Date.now() + ms;
        while (Date.now() < until) {
          if (cond()) return;
          await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error(`timeout: ${label}`);
      };
      const systemCompacts = () => db.listTurns(thread.id).filter((t) => t.role === "system" && t.prompt === "/compact");

      // 1) small turn below the threshold: no compaction
      assert.equal((await post("small hello")).status, 202);
      await waitFor(() => db.listTurns(thread.id).some((t) => t.role === "primary" && t.status === "done"), "first turn");
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(systemCompacts().length, 0);

      const compactEvents: Array<unknown> = [];
      const unsubCompact = orchestrator.subscribe(thread.id, (ev) => {
        if (ev.type === "compact_state") compactEvents.push(ev.compacting);
      });
      // 2) big turn crosses 524288 -> /compact is sent over ACP right after the run ends
      assert.equal((await post("big read")).status, 202);
      await waitFor(() => prompts().some((p) => p.prompt === "/compact"), "compact prompt sent");
      // While compact runs, /api/threads, /api/threads/:id, and /api/health all expose compacting state
      const listRes = await app.request("/api/threads");
      const listBody = (await listRes.json()) as { threads: Array<{ id: string; compacting?: { reason: string; contextTokens?: number } | null }> };
      const listed = listBody.threads.find((t) => t.id === thread.id);
      assert.equal(listed?.compacting?.reason, "auto_threshold");
      assert.equal(listed?.compacting?.contextTokens, 601000);
      const detailRes = await app.request(`/api/threads/${thread.id}`);
      const detailBody = (await detailRes.json()) as { thread: { compacting?: { reason: string } | null } };
      assert.equal(detailBody.thread.compacting?.reason, "auto_threshold");
      const healthRes = await app.request("/api/health");
      const healthBody = (await healthRes.json()) as { compactingThreadIds?: string[] };
      assert.ok(healthBody.compactingThreadIds?.includes(thread.id));
      // 3) message sent while the compaction runs waits for it instead of racing it
      const queued = await post("small after");
      assert.equal(queued.status, 202);
      const queuedBody = (await queued.json()) as { afterCompact?: boolean; queued?: boolean; position?: number };
      assert.deepEqual([queuedBody.afterCompact, queuedBody.queued, queuedBody.position], [true, true, 1]);
      // a second message during the same compaction joins the server queue (it used to get a 409 from the single slot)
      const second = await post("small second");
      assert.equal(second.status, 202);
      assert.equal(((await second.json()) as { position?: number }).position, 2);
      await waitFor(
        () => db.listTurns(thread.id).filter((t) => t.role === "primary" && t.status === "done").length === 4,
        "queued turns done"
      );
      await new Promise((r) => setTimeout(r, 150));

      const order = prompts().map((p) => p.prompt);
      assert.deepEqual(order, ["small hello", "big read", "/compact", "small after", "small second"]);
      const compacts = systemCompacts();
      assert.equal(compacts.length, 1);
      assert.match(compacts[0].response, /문맥 기준 자동 압축 완료 \(문맥 601k 토큰, 기준 400k\)/);
      const primaries = db.listTurns(thread.id).filter((t) => t.role === "primary");
      const usedOf = (i: number) => (JSON.parse(primaries[i].usage_json || "{}") as { context_used?: number }).context_used;
      assert.equal(usedOf(1), 601000, "before compaction");
      assert.equal(usedOf(2), 21000, "after compaction");

      // 4) manual /compact endpoint uses ACP /compact too
      const manual = await app.request(`/api/threads/${thread.id}/compact`, { method: "POST", headers, body: "{}" });
      assert.equal(manual.status, 200);
      assert.equal(prompts().filter((p) => p.prompt === "/compact").length, 2);
      assert.equal(orchestrator.isRunning(thread.id), false);
      unsubCompact();
      assert.ok(compactEvents.length >= 4, "expected start/end compact_state events for auto and manual compact");
      assert.equal(compactEvents[compactEvents.length - 1], null);
      const healthAfter = (await (await app.request("/api/health")).json()) as { compactingThreadIds?: string[] };
      assert.equal(healthAfter.compactingThreadIds?.length, 0);

      // 5) a compaction run by Bridge marks the thread, so the next turn gets the project state again
      const marked = (orchestrator as unknown as { recentlyCompactedThreads: Set<string> }).recentlyCompactedThreads;
      assert.equal(marked.has(thread.id), true);

      // 6) deleting the session during a compaction ends both cleanly (this used to throw a foreign key error)
      const running = app.request(`/api/threads/${thread.id}/compact`, { method: "POST", headers, body: "{}" });
      await waitFor(() => prompts().filter((p) => p.prompt === "/compact").length === 3, "third compact sent");
      const del = await app.request(`/api/threads/${thread.id}`, { method: "DELETE", headers });
      assert.equal(del.status, 200);
      assert.equal((await running).ok, false);
      assert.equal(db.getThread(thread.id), undefined);
    } finally {
      orchestrator.abortAll();
      killAllTrackedChildren();
      db.close();
      delete process.env.AGY_BIN;
    }
  });
});
