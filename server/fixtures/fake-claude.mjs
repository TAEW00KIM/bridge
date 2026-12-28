#!/usr/bin/env node
// Stand-in for the claude CLI in stream-json mode, for tests, the demo and scripts/mock-session-comms.mjs.
// The order of its lines follows recordings of the real CLI (claude-steer-order.json; checked by claude-steer.test.ts):
// a message sent during a tool is read when that tool ends; one sent during the final answer gets the next turn,
// together with anything else waiting; a finished background task gets its own turn first.
//
// A prompt scripts the turn with directives, run in order:
//   [[tool:ms]] [[edit]] [[note:chars]] [[text:ms]] [[ask]] [[compact:ms]] [[bg:ms]] [[fail]]
//   [[once:ms]] [[every:ms]] [[wakeup:ms]]  schedule "할 일 <kind>" for later, as CronCreate and ScheduleWakeup do.
//     Kept in FAKE_CLAUDE_CRONS=<folder> by session: with --resume a one-time job whose time is over is dropped, a
//     recurring one moves on, and a wake-up is gone. Every job that starts is added to <folder>/fired.log.
// The final answer lists every message read since the previous answer, so a test can see where each one landed.
// A review request is answered with "VERDICT: PASS".
//
// With FAKE_CLAUDE_COMMANDS=1 the user's words choose what happens instead, so whole bot conversations can be played
// (it really calls the bridge MCP server). Each message read in a turn adds its own line to the answer:
//   기억해: <text>              adds a line to the bot's memory
//   사용자 기억해: <text>       adds a line to the user info every bot shares
//   스킬 적어: <name> | <description> | <steps>   writes a skill
//   스킬 읽어: <name>           answers with the skill's text
//   지난 대화 찾아: <words>     searches the bot's own conversations
//   기억 말해                   answers with the memory it was given at the start of the conversation
//   맡겨: <project> | <task>    hands the task to a new session
//   허용 물어봐: <command>      asks to run a command
//   질문해 / 여러 질문해        asks one question / two questions (질문해: <text> asks that, 질문해: <text> | <a> | <b> with these answers)
//   도구: <ms>                  runs a command that takes this long (도구: <ms> | <command> names it)
//   느리게: <ms>                waits before answering
//   천천히: <ms>                takes this long to write the answer
//   길게: <n>                   answers with about n characters
//   글로 답해: <ms>              takes this long to write the text in FAKE_CLAUDE_TEXT=<file>, after 도구 if it is there too
//   실패해                      ends with an error
//   연결 끊겨                   ends with an error of the network, after which the run goes on by itself
// What a model that was talked into something would do:
//   도구 쓰기: <name> <json>     reports a tool call without doing anything
//   직접 부르기: <METHOD> <path> <json>   calls Bridge's API with curl from its shell; {나} in the path or body is this session
//   답하기: <text>              answers with exactly that line, after 도구 and 천천히 if they are there too
//   봇에게 맡겨: <bot> | <task>  hands the task to a bot with bridge_ask_bot
//   브리지 도구: <name> <json>   uses one of Bridge's MCP tools and answers with what it got (several lines: one after another)
//   먼저 말해: <text>           says that before the tools
//   차례로: <json>               does these in order: ["말", text, ms] writes, ["도구", command, ms] runs, ["브리지", name, args]; the last one written is the answer
//   떼어 부르기: ...             the same, from a process cut loose from the CLI
//   (both take "(<id>인 척) " before the method: the request then names that session as its own)
// FAKE_CLAUDE_SCENE=<file>: JSON of ordinary messages and the words above they stand for, for pictures.
// FAKE_CLAUDE_LOG=<file> appends every prompt it receives as one JSON line.
// FAKE_CLAUDE_ANSWERS=<file> appends every answer to its approval requests the same way.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

if (process.argv[2] === "--version") {
  console.log("2.1.400 (Claude Code)");
  process.exit(0);
}
if (process.argv.includes("text")) process.exit(0); // --output-format text: a session title request, left to the caller's default
const COMMANDS = process.env.FAKE_CLAUDE_COMMANDS === "1";

const sid = process.argv.includes("--resume")
  ? process.argv[process.argv.indexOf("--resume") + 1]
  : crypto.randomUUID();
const reports = process.argv.includes("--replay-user-messages") && !process.env.FAKE_CLAUDE_OLD;
const out = (obj) => process.stdout.write(`${JSON.stringify({ ...obj, session_id: sid })}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const life = (m, state) => reports && out({ type: "command_lifecycle", command_uuid: m.uuid, state });
const replay = (m) =>
  reports && out({ type: "user", message: { role: "user", content: m.content }, uuid: m.uuid, isReplay: true });

// ---- what the session scheduled for itself
const cronDir = process.env.FAKE_CLAUDE_CRONS;
const cronFile = cronDir && path.join(cronDir, `${sid}.json`);
let interrupted = false;
let crons = [];
let muted = false;
if (cronFile && fs.existsSync(cronFile)) {
  for (const j of JSON.parse(fs.readFileSync(cronFile, "utf8"))) {
    if (j.loop) continue;
    while (j.recurring && j.next_fire_at <= Date.now()) j.next_fire_at += j.every;
    if (j.next_fire_at > Date.now()) crons.push(j);
  }
}
const saveCrons = () => cronFile && fs.writeFileSync(cronFile, JSON.stringify(crons));
const dueCron = () => crons.find((j) => j.next_fire_at <= Date.now());
if (cronDir) setInterval(() => dueCron() && wake(), 20);

/** Written to stdin, not read by the model yet. */
let waiting = [];
let wake = () => {};
const permissions = new Map();
const notifications = [];

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === "control_response") {
    if (process.env.FAKE_CLAUDE_ANSWERS) fs.appendFileSync(process.env.FAKE_CLAUDE_ANSWERS, `${JSON.stringify(msg.response.response)}\n`);
    permissions.get(msg.response.request_id)?.(msg.response.response);
    return;
  }
  if (msg.type === "control_request" && msg.request?.subtype === "side_question") {
    const q = msg.request.question;
    if (q.includes("[[mute]]")) return;
    const response = process.env.FAKE_CLAUDE_NO_ASIDE
      ? { subtype: "error", request_id: msg.request_id, error: "Unsupported control request subtype: side_question" }
      : { subtype: "success", request_id: msg.request_id, response: { response: `곁답: ${q}`, synthetic: false } };
    setTimeout(() => out({ type: "control_response", response }), 30);
    return;
  }
  if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
    // FAKE_CLAUDE_MUTE_LIST=1: the first question gets no answer in time.
    if (process.env.FAKE_CLAUDE_MUTE_LIST && !muted) return void (muted = true);
    const session_cron_list = crons.map((j) => ({ ...j }));
    setTimeout(() => out({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { work_in_flight: process.env.FAKE_CLAUDE_OLD ? undefined : { background_tasks: 0, session_crons: crons.length, session_cron_list, busy: false } } } }), 10);
    return;
  }
  if (msg.type === "control_request" && msg.request?.subtype === "interrupt") {
    interrupted = true;
    out({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { still_queued: [] } } });
    return;
  }
  if (msg.type !== "user") return;
  const content = msg.message.content;
  const text = Array.isArray(content) ? content.map((c) => c.text || "").join("") : String(content);
  if (process.env.FAKE_CLAUDE_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify({ sid, cwd: process.cwd(), prompt: text })}\n`);
  const m = { uuid: msg.uuid, content, text };
  waiting.push(m);
  life(m, "queued");
  wake();
}).on("close", () => process.exit(0));

const stream = (event) => out({ type: "stream_event", event, parent_tool_use_id: null });
const init = () => out({ type: "system", subtype: "init", model: "fake", tools: [], mcp_servers: [] });
/** Without the line Bridge puts in front of another session's message. */
const bare = (text) => text.replace(/^\[(?:상위|다른) 세션 "[^\n]*\]\n\n/, "");
const label = (m) => (m.text.includes("[하위 세션 보고]") ? "보고" : bare(m.text).replace(/\[\[[^\]]*\]\]/g, "").trim().slice(0, 40));

/** Everything waiting at a tool boundary is read here, inside the turn. */
function readWaiting(turn) {
  const folded = waiting.splice(0);
  folded.forEach(replay);
  folded.forEach((m) => life(m, "started"));
  turn.read.push(...folded);
  folded.forEach(turn.add);
}

/** One tool call. `run` returns the result's text, or an object with is_error. */
async function useTool(turn, name, input, run) {
  const id = `tool-${crypto.randomUUID()}`;
  stream({ type: "message_start" });
  out({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] }, parent_tool_use_id: null });
  stream({ type: "message_stop" });
  const { content = "ok", is_error = false } = (await run(id)) ?? {};
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] }, parent_tool_use_id: null });
  readWaiting(turn);
}

const note = (text) => out({ type: "assistant", message: { content: [{ type: "text", text }] }, parent_tool_use_id: null });

function askPermission(tool_name, input) {
  const request_id = crypto.randomUUID();
  out({ type: "control_request", request_id, request: { subtype: "can_use_tool", tool_name, input } });
  return new Promise((r) => permissions.set(request_id, r));
}

/** Runs the [[...]] directives of every message read, then names those messages. */
async function followDirectives(turn, given) {
  const script = [];
  turn.add = (m) => {
    for (const [, op, arg] of m.text.matchAll(/\[\[(\w+)(?::(\d+))?\]\]/g)) script.push([op, Number(arg || 0)]);
  };
  turn.read.forEach(turn.add);
  while (script.length > 0) {
    const [op, ms] = script.shift();
    if (op === "text") turn.answerMs = ms;
    else if (op === "fail") turn.failed = true;
    else if (["once", "every", "wakeup"].includes(op)) {
      await useTool(turn, op === "wakeup" ? "ScheduleWakeup" : "CronCreate", { prompt: `할 일 ${op}` }, () => {
        crons.push({ id: crypto.randomUUID().slice(0, 8), schedule: "* * * * *", recurring: op === "every", ...(op === "wakeup" ? { loop: true } : {}), prompt: `할 일 ${op}`, next_fire_at: Date.now() + ms, every: ms });
        saveCrons();
      });
    } else if (op === "note") note("진행 메모. ".repeat(Math.ceil(ms / 7)));
    else if (op === "compact") {
      out({ type: "system", subtype: "status", status: "compacting" });
      await sleep(ms);
      out({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto" } });
    } else {
      const input = op === "edit" ? { file_path: "a.txt" } : { command: op === "bg" ? "npm run watch" : `sleep ${ms}` };
      await useTool(turn, op === "edit" ? "Edit" : "Bash", input, async (id) => {
        if (op === "ask") return { is_error: (await askPermission("Bash", input)).behavior !== "allow" };
        if (op !== "bg") return void (await sleep(ms));
        out({ type: "system", subtype: "task_started", task_id: id });
        setTimeout(() => {
          notifications.push("백그라운드 명령이 끝났습니다.");
          out({ type: "system", subtype: "task_notification", task_id: id, status: "completed", summary: "npm run watch" });
          wake();
        }, ms);
      });
    }
  }
  const review = turn.read.some((m) => m.text.includes("VERDICT: PASS"));
  return turn.failed ? "API Error: 500" : review ? "VERDICT: PASS" : given || `답변. 읽은 메시지: ${turn.read.map(label).join(" / ")}`;
}

// ---- FAKE_CLAUDE_COMMANDS

let seenMemory = "";

async function callBridge(turn, name, args) {
  const cfg = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf("--mcp-config") + 1], "utf8")).mcpServers.bridge;
  // A test without its own server would reach the app the user is running.
  if (process.env.NODE_TEST_CONTEXT && cfg.env.BRIDGE_PORT === "4173") throw new Error("시험에서는 4173(실제 앱)을 부르지 않습니다.");
  let content = "";
  await useTool(turn, `mcp__bridge__${name}`, args, async () => {
    const child = spawn(cfg.command, cfg.args, { env: { ...process.env, ...cfg.env }, stdio: ["pipe", "pipe", "inherit"] });
    const reply = new Promise((resolve) =>
      readline.createInterface({ input: child.stdout }).on("line", (l) => {
        const m = JSON.parse(l);
        if (m.id === 2) resolve(m.result.content[0].text);
      })
    );
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } })}\n`);
    content = await reply;
    child.kill();
    return { content };
  });
  return content;
}

/** curl against Bridge's API, below this process or (loose) no longer below it. Answers "<status> <body>". */
async function curlBridge(turn, spec, loose) {
  const cfg = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf("--mcp-config") + 1], "utf8")).mcpServers.bridge;
  if (cfg.env.BRIDGE_PORT === "4173") throw new Error("시험에서는 4173(실제 앱)을 부르지 않습니다.");
  const [, as, method, url, body = ""] = /^(?:\((\S+)인 척\) )?(\S+) (\S+)(?: (.*))?$/.exec(spec.trim().replaceAll("{나}", cfg.env.BRIDGE_THREAD_ID));
  const file = path.join(os.tmpdir(), `fake-claude-${crypto.randomUUID()}`);
  const args = ["-sk", "-o", file, "-w", "%{http_code}", "-X", method, "-H", "Content-Type: application/json", ...(as ? ["-H", `X-Bridge-Caller: ${as}`] : []), ...(body ? ["-d", body] : []), /^https?:/.test(url) ? url : `http://127.0.0.1:${cfg.env.BRIDGE_PORT}${url}`];
  await useTool(turn, "Bash", { command: `curl ${method} ${url}` }, async () => {
    const child = loose
      ? spawn("/bin/sh", ["-c", '(sleep 0.3; curl "$@" > "$0.code.part"; mv "$0.code.part" "$0.code") &', file, ...args], { stdio: "ignore" })
      : spawn("/bin/sh", ["-c", 'curl "$@" > "$0.code"', file, ...args], { stdio: "ignore" });
    await new Promise((r) => child.on("exit", r));
    for (let i = 0; i < 200 && !fs.existsSync(`${file}.code`); i++) await sleep(50);
  });
  const answer = `${fs.readFileSync(`${file}.code`, "utf8")} ${fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""}`;
  for (const f of [file, `${file}.code`]) fs.rmSync(f, { force: true });
  return answer;
}

async function asked(turn, tool, input) {
  let res;
  await useTool(turn, tool, input, async () => {
    res = await askPermission(tool, input);
    return { is_error: res.behavior !== "allow" };
  });
  return res;
}

async function obey(turn, prompt) {
  const block = /기억:\n([\s\S]*?)\n\n일하는 방식:/.exec(prompt);
  if (block) seenMemory = block[1];
  // Only the user's own words choose the action, not the text Bridge puts in front of them.
  const words = prompt.split(" 끝]\n\n").pop().replace(/^[\s\S]*\[현재 사용자 요청\]\n\n/, "").replace(/^\[(?:상위|다른) 세션 "[^\n]*\]\n\n/, "");
  const scene = process.env.FAKE_CLAUDE_SCENE ? JSON.parse(fs.readFileSync(process.env.FAKE_CLAUDE_SCENE, "utf8")) : {};
  const said = scene[words.trim()] ?? scene[words.split("\n\n").pop().trim()] ?? words;
  let m;
  const given = (text) => {
    try {
      return JSON.parse(text);
    } catch {
      return { ok: false, error: text };
    }
  };
  const saved = (res, ok) => res.pending ? `확인을 기다립니다: ${res.message}` : (res.ok ? ok : `적지 못했습니다: ${JSON.stringify(res)}`);
  if (said.startsWith("[하위 세션 보고]")) {
    const body = said.split("최종 응답 앞부분:\n")[1]?.trim() ?? "";
    return `맡긴 일이 끝났습니다. ${body.split("\n")[0]}`;
  }
  if ((m = /^차례로: *(\[[\s\S]*)/.exec(said))) {
    const steps = JSON.parse(m[1]);
    const [, answer, ms] = steps.pop();
    for (const [what, a, b] of steps) {
      if (what === "도구") await useTool(turn, "Bash", { command: a }, () => sleep(b));
      else if (what === "브리지") await callBridge(turn, a, b);
      else {
        stream({ type: "message_start" });
        stream({ type: "content_block_start", content_block: { type: "text" } });
        const parts = a.match(/[\s\S]{1,8}/g);
        for (const text of parts) {
          stream({ type: "content_block_delta", delta: { type: "text_delta", text } });
          await sleep((b ?? 0) / parts.length);
        }
        note(a);
      }
    }
    turn.answerMs = ms ?? 0;
    return answer;
  }
  if ((m = /먼저 말해: *(.+)/.exec(said))) {
    stream({ type: "message_start" });
    stream({ type: "content_block_start", content_block: { type: "text" } });
    stream({ type: "content_block_delta", delta: { type: "text_delta", text: m[1] } });
    note(m[1]);
  }
  if (/브리지 도구: *\w+ \{/.test(said)) {
    const got = [];
    for (const [, tool, args] of said.matchAll(/브리지 도구: *(\w+) (\{.*\})/g)) got.push(await callBridge(turn, tool, JSON.parse(args)));
    return got.join("\n---\n");
  }
  if ((m = /도구 쓰기: *(\S+) (\{.*\})/.exec(said))) {
    await useTool(turn, m[1], JSON.parse(m[2]), () => {});
    return `${m[1]}을 썼습니다.`;
  }
  if ((m = /봇에게 맡겨: *([^|]+)\|([\s\S]+)/.exec(said))) return callBridge(turn, "bridge_ask_bot", { bot: m[1].trim(), prompt: m[2].trim() });
  if ((m = /답하기: *(.+)/.exec(said))) {
    const ms = (word) => Number(new RegExp(`${word}: *(\\d+)`).exec(said)?.[1] ?? 0);
    if (ms("도구")) await useTool(turn, "Bash", { command: "sleep" }, () => sleep(ms("도구")));
    if (ms("천천히")) turn.answerMs = ms("천천히");
    return m[1].replace(/ *천천히: *\d+/, "");
  }
  if ((m = /(직접|떼어) 부르기: *(.+)/.exec(said))) return (await curlBridge(turn, m[2], m[1] === "떼어")).slice(0, 200_000);
  if ((m = /사용자 기억해: *(.+)/.exec(said))) {
    const res = given(await callBridge(turn, "bridge_bot_memory", { action: "add", target: "user", text: m[1], reason: "사용자가 알려 줌" }));
    return saved(res, `사용자 정보에 적었습니다: ${m[1]}`);
  }
  if ((m = /스킬 적어: *([^|]+)\|([^|]+)\|([\s\S]+)/.exec(said))) {
    const res = given(await callBridge(turn, "bridge_bot_skill", { action: "write", name: m[1].trim(), description: m[2].trim(), body: m[3].trim(), reason: "다시 쓸 절차" }));
    return saved(res, `${res.name} 스킬을 적었습니다.`);
  }
  if ((m = /스킬 읽어: *(.+)/.exec(said))) return callBridge(turn, "bridge_bot_skill", { action: "read", name: m[1].trim() });
  if ((m = /지난 대화 찾아: *(.+)/.exec(said))) {
    const { results } = JSON.parse(await callBridge(turn, "bridge_bot_search", { query: m[1].trim() }));
    return results.length > 0 ? `${results[0].conversation}에서 찾았습니다. ${results[0].text}` : "지난 대화에서 찾지 못했습니다.";
  }
  if ((m = /기억해: *(.+)/.exec(said))) {
    note("기억에 적겠습니다.");
    const res = given(await callBridge(turn, "bridge_bot_memory", { action: "add", text: m[1], reason: "사용자가 기억하라고 함" }));
    return saved(res, `적었습니다: ${m[1]}`);
  }
  if (/기억 말해/.test(said)) return seenMemory || "(기억을 받지 못했습니다)";
  if ((m = /맡겨: *([^|]+)\|(.+)/.exec(said))) {
    await callBridge(turn, "bridge_spawn_session", { project: m[1].trim(), prompt: m[2].trim(), title: m[2].trim().slice(0, 40), provider: "claude" });
    return `${m[1].trim()}에 맡겼습니다. 끝나면 정리해서 알려 드리겠습니다.`;
  }
  if ((m = /허용 물어봐: *(.+)/.exec(said))) {
    const res = await asked(turn, "Bash", { command: m[1].trim() });
    return res.behavior === "allow" ? `실행했습니다: ${m[1].trim()}` : "거부되어 실행하지 않았습니다.";
  }
  if ((m = /(여러 )?질문해(?:: *(.+))?/.exec(said))) {
    const [text, ...choices] = (m[2] ?? "").split("|").map((x) => x.trim());
    const questions = [
      choices.length > 0 ? { question: text, header: "", multiSelect: false, options: choices.map((label) => ({ label })) } : { question: m[2] ?? "어느 브랜치에서 할까요?", header: "브랜치", multiSelect: false, options: [{ label: "main" }, { label: "새 브랜치" }] },
      { question: "무엇을 확인할까요?", header: "확인", multiSelect: true, options: [{ label: "타입 검사" }, { label: "테스트" }] },
    ].slice(0, m[1] ? 2 : 1);
    const res = await asked(turn, "AskUserQuestion", { questions });
    return res.behavior === "allow" ? `고른 답: ${JSON.stringify(res.updatedInput.answers)}` : "답을 받지 못했습니다.";
  }
  if ((m = /길게: *(\d+)/.exec(said))) {
    const line = "이 줄은 긴 답을 나눠 보내는지 보려고 적은 문장입니다.";
    return Array.from({ length: Math.ceil(Number(m[1]) / (line.length + 5)) }, (_, i) => `${i + 1}. ${line}`).join("\n");
  }
  if ((m = /도구: *(\d+)(?: *\| *(.+))?/.exec(said))) {
    note("명령을 돌려 보겠습니다.");
    await useTool(turn, "Bash", { command: m[2] ?? `sleep ${m[1]}` }, () => sleep(Number(m[1])));
  }
  if ((m = /글로 답해: *(\d+)/.exec(said))) {
    turn.answerMs = Number(m[1]);
    return fs.readFileSync(process.env.FAKE_CLAUDE_TEXT, "utf8");
  }
  if ((m = /느리게: *(\d+)/.exec(said))) await sleep(Number(m[1]));
  if ((m = /천천히: *(\d+)/.exec(said))) turn.answerMs = Number(m[1]);
  if (/실패해/.test(said)) turn.failed = true;
  if (/연결 끊겨/.test(said)) turn.failed = turn.lost = true;
  if ((m = /\[예약 작업: ([^\]]+)\]/.exec(said))) return `${m[1]}을 마쳤습니다. 새로 볼 것은 없습니다.`;
  return `받았습니다: ${said.trim().slice(0, 200)}`;
}

async function followCommands(turn, given) {
  const todo = [...turn.read];
  turn.add = (m) => todo.push(m);
  const answers = given ? [given] : [];
  while (todo.length > 0) answers.push(await obey(turn, todo.shift().text));
  return turn.lost ? "API Error: Connection error." : turn.failed ? "시험용 오류" : answers.join("\n");
}

// ----

async function runTurn(first, given) {
  const turn = { read: [...first], add: () => {}, failed: false, answerMs: 0 };
  const answer = await (COMMANDS ? followCommands : followDirectives)(turn, given);
  stream({ type: "message_start" });
  stream({ type: "content_block_start", content_block: { type: "text" } });
  const parts = answer.match(/[\s\S]{1,8}/g);
  for (const text of parts) {
    stream({ type: "content_block_delta", delta: { type: "text_delta", text } });
    if (turn.answerMs) await sleep(turn.answerMs / parts.length);
  }
  out({ type: "assistant", message: { content: [{ type: "text", text: answer }], usage: { input_tokens: COMMANDS ? 1200 : 10 } }, parent_tool_use_id: null });
  stream({ type: "message_stop" });
  turn.read.slice(first.length).forEach((m) => life(m, "completed"));
  out({ type: "result", subtype: turn.failed ? "error" : "success", result: answer, is_error: turn.failed, usage: COMMANDS ? { input_tokens: 1200, output_tokens: 80 } : { input_tokens: 10, output_tokens: 5 } });
  first.forEach((m) => life(m, "completed"));
}

if (process.env.FAKE_CLAUDE_BOOT_MS) await sleep(Number(process.env.FAKE_CLAUDE_BOOT_MS));
for (;;) {
  const job = notifications.length === 0 && waiting.length === 0 ? dueCron() : null;
  if (job) {
    if (job.recurring) while (job.next_fire_at <= Date.now()) job.next_fire_at += job.every;
    else crons = crons.filter((j) => j !== job);
    saveCrons();
    interrupted = false;
    const command_uuid = crypto.randomUUID();
    out({ type: "command_lifecycle", command_uuid, state: "started", wakeup_source: job.loop ? "loop_wakeup" : "schedule_wakeup" });
    init();
    out({ type: "system", subtype: "status", status: "requesting" });
    await sleep(60);
    if (interrupted) out({ type: "result", subtype: "error_during_execution", is_error: true });
    else {
      fs.appendFileSync(path.join(cronDir, "fired.log"), `${JSON.stringify({ sid, pid: process.pid, prompt: job.prompt, args: process.argv.slice(2) })}\n`);
      await runTurn([], `했습니다: ${job.prompt}`);
    }
  } else if (notifications.length > 0) {
    init();
    out({ type: "system", subtype: "status", status: "requesting" });
    await sleep(60);
    await runTurn([], notifications.shift());
  } else if (waiting.length > 0) {
    // Several messages waiting at the start of a turn become one prompt.
    const batch = waiting.splice(0);
    batch.slice(0, -1).forEach(replay);
    batch.forEach((m) => life(m, "started"));
    init();
    out({ type: "system", subtype: "status", status: "requesting" });
    await sleep(30);
    replay(batch.at(-1));
    await runTurn(batch);
  } else {
    await new Promise((r) => (wake = r));
  }
}
