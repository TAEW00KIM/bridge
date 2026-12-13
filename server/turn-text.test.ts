import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveClaudeTurnText } from "./adapters/claude.js";
import { keepStreamedText } from "./orchestrator.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-turn-text-"));
after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const BEFORE = "중간 보고: 원인을 찾았고 이제 파일을 읽습니다.";
const AFTER = "결론: 두 곳을 고쳤습니다.";

describe("Text kept for a finished turn", () => {
  it("keeps every Claude text block, not just the CLI's result (last block)", () => {
    assert.equal(resolveClaudeTurnText({ result: AFTER, streamed: `${BEFORE}\n\n${AFTER}`, blocks: [] }), `${BEFORE}\n\n${AFTER}`);
    assert.equal(resolveClaudeTurnText({ result: AFTER, streamed: "", blocks: [BEFORE, AFTER] }), `${BEFORE}\n\n${AFTER}`);
    // A missed delta: the complete blocks are longer than what streamed.
    assert.equal(resolveClaudeTurnText({ result: AFTER, streamed: AFTER, blocks: [BEFORE, AFTER] }), `${BEFORE}\n\n${AFTER}`);
    // No prose (slash command output) or an error result that never streamed: the result is still kept.
    assert.equal(resolveClaudeTurnText({ result: "Compacted.", streamed: "", blocks: [] }), "Compacted.");
    assert.equal(resolveClaudeTurnText({ result: "API Error", streamed: BEFORE, blocks: [BEFORE] }), `${BEFORE}\n\nAPI Error`);
  });

  it("saves what streamed to the screen when an adapter returns only part of it", () => {
    assert.equal(keepStreamedText(AFTER, `${BEFORE}\n\n${AFTER}`), `${BEFORE}\n\n${AFTER}`);
    assert.equal(keepStreamedText("", BEFORE), BEFORE);
    assert.equal(keepStreamedText("다른 답", BEFORE), "다른 답", "an unrelated adapter text wins");
  });
});

describe("Saved response for a text, tool, text turn (fake claude CLI)", () => {
  it("stores both text blocks with and without partial-message deltas", async () => {
    const fakeBin = path.join(tmpRoot, "fake-claude.mjs");
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
import readline from "node:readline";
const BEFORE = ${JSON.stringify(BEFORE)};
const AFTER = ${JSON.stringify(AFTER)};
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type !== "user") return;
  const content = msg.message?.content;
  const prompt = Array.isArray(content) ? content.map((c) => c.text || "").join("") : String(content || "");
  const deltas = !prompt.includes("no-deltas");
  const sid = "fake-sid-" + process.pid;
  const textBlock = (text) => {
    if (deltas) {
      out({ type: "stream_event", event: { type: "message_start" } });
      out({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "text" } } });
      out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
    }
    out({ type: "assistant", message: { content: [{ type: "text", text }] } });
  };
  out({ type: "system", subtype: "init", session_id: sid, model: "fake" });
  textBlock(BEFORE);
  out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "a.ts" } }] } });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "x" }] } });
  textBlock(AFTER);
  out({ type: "result", session_id: sid, result: AFTER, is_error: false, usage: { input_tokens: 1, output_tokens: 1 } });
});
`
    );
    fs.chmodSync(fakeBin, 0o755);
    process.env.CLAUDE_BIN = fakeBin;
    process.env.BRIDGE_DATA_DIR = path.join(tmpRoot, "data");

    const { createApp } = await import("./index.js");
    const { app, db, orchestrator } = createApp(path.join(tmpRoot, "turn-text.sqlite"), null, 4173);
    const H = { Host: "127.0.0.1:4173", "Content-Type": "application/json" };
    try {
      const projDir = path.join(tmpRoot, "proj");
      fs.mkdirSync(projDir, { recursive: true });
      const project = db.createProject({ name: "p", cwd: projDir, default_mode: "single", default_provider: "claude" });
      for (const prompt of ["with deltas", "no-deltas"]) {
        const thread = db.createThread({
          project_id: project.id,
          title: prompt,
          mode: "single",
          primary_provider: "claude",
          primary_model: "sonnet",
        });
        await app.request(`/api/threads/${thread.id}/messages`, { method: "POST", headers: H, body: JSON.stringify({ prompt }) });
        for (let i = 0; i < 100 && orchestrator.isRunning(thread.id); i++) await new Promise((r) => setTimeout(r, 30));
        const saved = db.listTurns(thread.id).find((t) => t.role === "primary");
        assert.equal(saved?.status, "done", prompt);
        assert.equal(saved?.response, `${BEFORE}\n\n${AFTER}`, prompt);
      }
    } finally {
      orchestrator.abortAll();
      const { killAllTrackedChildren } = await import("./adapters/proc.js");
      killAllTrackedChildren();
      db.close();
      delete process.env.CLAUDE_BIN;
    }
  });
});
