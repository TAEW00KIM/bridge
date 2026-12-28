#!/usr/bin/env node
// Stand-in for `agy acp`, for tests of the second agent of a pair. Words in what it is told decide what it does:
//   네온천천히: <ms>   takes this long to write the answer (the last one counts: the talk before may hold others)
//   네온실패           answers with an error
// FAKE_AGY_SCENE=<file>: JSON of questions and what it does with them, for pictures: { "<question>": { "tools": ["파일 읽기: a.ts"], "toolMs": 900, "text": "...", "ms": 6000 } }
// FAKE_AGY_SIGNED_OUT=<file>: a process that meets this file at its start or at a prompt is signed out, also when it is gone later.
// FAKE_AGY_LOG=<file> appends the folder it was started with, every prompt and every cancel, each as one JSON line.
import crypto from "node:crypto";
import fs from "node:fs";
import readline from "node:readline";

if (process.argv[2] !== "acp") process.exit(1);
const log = (o) => process.env.FAKE_AGY_LOG && fs.appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify(o)}\n`);
const send = (o) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...o })}\n`);
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });
const open = new Map();
const outNow = () => fs.existsSync(process.env.FAKE_AGY_SIGNED_OUT || "");
let signedOut = outNow();
const at = process.argv.indexOf("--gemini-dir");
log({ home: at < 0 ? null : process.argv[at + 1] });

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  const sid = m.params?.sessionId;
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: 1 } });
  if (m.method === "session/prompt" && outNow()) signedOut = true;
  if (signedOut && m.method.startsWith("session/")) return send({ id: m.id, error: { code: -32000, message: "Authentication required" } });
  if (m.method === "session/new") return send({ id: m.id, result: { sessionId: crypto.randomUUID() } });
  if (m.method === "session/cancel") {
    log({ cancel: sid });
    open.get(sid)?.("cancelled");
    return;
  }
  if (m.method === "session/prompt") {
    void answer(m, sid);
    return;
  }
  if (m.id != null) send({ id: m.id, result: {} });
});

async function answer(m, sid) {
  const text = (m.params.prompt || []).map((b) => b.text || "").join("");
  log({ sid, prompt: text });
  const said = text.slice(Math.max(0, text.lastIndexOf("[함께 보기")));
  if (said.includes("네온실패")) return send({ id: m.id, error: { code: -32000, message: "시험용 오류" } });
  const scene = process.env.FAKE_AGY_SCENE ? JSON.parse(fs.readFileSync(process.env.FAKE_AGY_SCENE, "utf8")) : {};
  const act = Object.entries(scene).find(([q]) => said.trim().endsWith(q))?.[1];
  let stopped = false;
  open.set(sid, () => (stopped = true));
  for (const [i, title] of (act?.tools ?? []).entries()) {
    const toolCallId = `${m.id}-${i}`;
    update(sid, { sessionUpdate: "tool_call", toolCallId, title, kind: "read", status: "in_progress" });
    await new Promise((r) => setTimeout(r, act.toolMs ?? 800));
    if (stopped) return send({ id: m.id, result: { stopReason: "cancelled" } });
    update(sid, { sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
  }
  const ms = act?.ms ?? Number([...said.matchAll(/네온천천히: *(\d+)/g)].at(-1)?.[1] ?? 0);
  const words = (act?.text ?? `네온의 답(${said.trim().split("\n").at(-1).slice(0, 80)})`).match(/[\s\S]{1,6}/g);
  let n = 0;
  const end = (stopReason) => {
    clearInterval(timer);
    open.delete(sid);
    send({ id: m.id, result: { stopReason } });
  };
  const step = () => {
    if (n < words.length) update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: words[n++] } });
    else end("end_turn");
  };
  const timer = setInterval(step, Math.max(1, ms / words.length));
  open.set(sid, end);
}
