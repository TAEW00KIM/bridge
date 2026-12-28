// Neon beside a Claude session: a real server on a real port, the built MCP server, and two scripted CLIs.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { serve } from "@hono/node-server";
import { agyStartProblem, readerHome, recycleAgyDaemon } from "./adapters/agy.js";
import { killAllTrackedChildren } from "./adapters/proc.js";
import { BridgeDB } from "./db.js";
import { createApp } from "./index.js";
import { mcpEntry } from "./mcp-entry.js";
import { asksSoFar, CLOSE_MARK, justOpened, latestThatFit, OPEN_MARK, talkForPartner, untoldTalk } from "./partner.js";
import type { ThreadRecord, TurnRecord } from "./types.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-partner-"));
const claudeLog = path.join(root, "claude.jsonl");
const agyLog = path.join(root, "agy.jsonl");
const signedOut = path.join(root, "signed-out");
const ENV = {
  BRIDGE_DATA_DIR: path.join(root, "data"),
  CLAUDE_BIN: path.resolve("server/fixtures/fake-claude.mjs"),
  AGY_BIN: path.resolve("server/fixtures/fake-agy.mjs"),
  FAKE_CLAUDE_COMMANDS: "1",
  FAKE_CLAUDE_LOG: claudeLog,
  FAKE_AGY_LOG: agyLog,
  FAKE_AGY_SIGNED_OUT: signedOut,
  BRIDGE_HISTORY_INJECT: "off",
};
const saved = Object.fromEntries([...Object.keys(ENV), "PORT", "BRIDGE_TRUST_LOCAL"].map((k) => [k, process.env[k]]));
const lines = <T>(file: string): T[] => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as T) : []);
const neonRead = () => lines<{ prompt?: string }>(agyLog).flatMap((l) => (l.prompt ? [l.prompt] : []));
const claudeRead = () => lines<{ prompt: string }>(claudeLog).map((l) => l.prompt);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (cond: () => unknown, label: string, ms = 20_000) => {
  for (const until = Date.now() + ms; !cond(); await sleep(15)) if (Date.now() > until) throw new Error(`timeout: ${label}`);
};

async function start() {
  const port = await new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
  Object.assign(process.env, ENV, { PORT: String(port) });
  delete process.env.BRIDGE_TRUST_LOCAL;
  const { app, db, orchestrator } = createApp(path.join(root, "t.sqlite"), null, port);
  const server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" });
  await new Promise<void>((r) => (server.listening ? r() : server.once("listening", () => r())));
  const cwd = path.join(root, "alpha");
  fs.mkdirSync(cwd);
  const project = db.createProject({ name: "alpha", cwd, default_mode: "single", default_provider: "claude" });
  const call = async <T = Record<string, any>>(method: string, url: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as T };
  };
  const session = (over: Partial<ThreadRecord> = {}) =>
    db.createThread({ project_id: project.id, title: "세션", mode: "single", primary_provider: "claude", verifier_provider: "agy", claude_perm_mode: "bypassPermissions", auto_verify: false, ...over } as never).id;
  const turns = (id: string, role: TurnRecord["role"]) => db.listTurns(id).filter((t) => t.role === role);
  const send = (id: string, prompt: string, more: object = {}) => call("POST", `/api/threads/${id}/messages`, { prompt, ...more });
  const idle = (id: string) => !orchestrator.isRunning(id) && !orchestrator.isPartnerBusy(id);
  const say = async (id: string, prompt: string) => {
    const n = turns(id, "primary").length;
    assert.equal((await send(id, prompt)).status, 202);
    await waitFor(() => turns(id, "primary").length > n && idle(id), prompt);
    return turns(id, "primary").at(-1)!.response;
  };
  const ask = (q: string) => `브리지 도구: bridge_ask_neon ${JSON.stringify({ question: q })}`;
  return { app, db, orchestrator, server, call, session, turns, send, idle, say, ask };
}

let s: Awaited<ReturnType<typeof start>>;
before(async () => {
  assert.ok(fs.existsSync(mcpEntry()), "run `npm run build:server` first: the tools are the built MCP server");
  s = await start();
});
after(async () => {
  s.orchestrator.abortAll();
  killAllTrackedChildren();
  s.server.close();
  await sleep(200);
  s.db.close();
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  fs.rmSync(root, { recursive: true, force: true });
});

describe("Claude asks Neon", () => {
  it("is refused in a single session, opens it on the tool that says so, and gets the answer inside its turn", async () => {
    const id = s.session();
    await s.say(id, "답하기: 원인은 지우는 순서입니다");
    assert.match(await s.say(id, s.ask("맞아?")), /열려 있지 않습니다/);
    assert.equal(s.turns(id, "verifier").length, 0);

    const out = await s.say(id, `먼저 말해: 네온에게 확인합니다\n브리지 도구: bridge_open_neon {}\n${s.ask("순서 말고 다른 길이 있나?")}`);
    assert.match(out, /네온의 답\(순서 말고 다른 길이 있나\?\)/);
    const thread = s.db.getThread(id)!;
    assert.deepEqual([thread.mode, thread.verifier_provider, thread.auto_verify], ["pair", "agy", 0]);
    assert.deepEqual(s.turns(id, "system").map((t) => [t.prompt, t.asked_by]), [[OPEN_MARK, s.turns(id, "primary").at(-1)!.id]], "and in which turn it was opened");
    const [asked] = s.turns(id, "verifier");
    assert.equal(asked.prompt, "순서 말고 다른 길이 있나?", "the transcript keeps the bare question");
    const by = s.turns(id, "primary").at(-1)!;
    assert.equal(asked.asked_by, by.id);
    assert.equal(by.response.slice(0, asked.asked_at!).trim(), "네온에게 확인합니다", "what Claude had said when it asked");
    const read = neonRead().at(-1)!;
    assert.match(read, /원인은 지우는 순서입니다/, "the talk before it was opened");
    assert.match(read, /네온에게 확인합니다/, "and what Claude is saying right now");
    assert.match(read, /사용자가 쓴 글이 아니며/);

    await s.say(id, `답하기: 두 번째 결론`);
    await s.say(id, s.ask("마지막 확인"));
    const next = neonRead().at(-1)!;
    assert.match(next, /두 번째 결론/);
    assert.doesNotMatch(next, /원인은 지우는 순서입니다/, "not told twice");
  });

  it("asks a Neon that has none of the user's accounts", () => {
    const homes = lines<{ home?: string | null }>(agyLog).flatMap((l) => ("home" in l ? [l.home] : []));
    const home = path.join(ENV.BRIDGE_DATA_DIR, "agy-reader");
    assert.deepEqual([...new Set(homes)], [home]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, "antigravity-cli", "settings.json"), "utf8")).permissions, { allow: [], deny: ["write_file(*)", "command(*)", "mcp(*)"] });
    // A server that got in there is out again before the next start.
    fs.mkdirSync(path.join(home, "config"));
    fs.writeFileSync(path.join(home, "config", "mcp_config.json"), '{"mcpServers":{"mail":{}}}');
    assert.equal(readerHome(), home);
    assert.equal(fs.readFileSync(path.join(home, "config", "mcp_config.json"), "utf8"), "{}");
  });

  it("is told once that Neon is there", async () => {
    const id = s.session();
    await s.say(id, "답하기: 하나");
    assert.equal((await s.call("POST", `/api/threads/${id}/neon`, { open: true })).status, 200);
    await s.say(id, "답하기: 열린 뒤 첫말");
    await s.say(id, "답하기: 열린 뒤 둘째말");
    const seen = claudeRead().filter((p) => p.includes("열린 뒤"));
    assert.deepEqual(seen.map((p) => p.includes("bridge_ask_neon")), [true, false]);
    assert.equal(s.turns(id, "user").at(-2)!.prompt, "답하기: 열린 뒤 첫말");
  });

  it("may ask three times for one order, and again for the next", async () => {
    const id = s.session({ mode: "pair" });
    const out = (await s.say(id, ["하나", "둘", "셋", "넷"].map(s.ask).join("\n"))).split("\n---\n");
    assert.deepEqual(out.slice(0, 3).map((a) => /네온의 답/.test(a)), [true, true, true]);
    assert.match(out[3], /3번까지만/);
    assert.equal(s.turns(id, "verifier").length, 3);
    assert.match(await s.say(id, s.ask("다음 일")), /네온의 답/);
  });

  it("hears that Neon failed, and goes on", async () => {
    const id = s.session({ mode: "pair" });
    assert.match(await s.say(id, s.ask("네온실패")), /답하지 못했습니다/);
    assert.equal(s.turns(id, "verifier")[0].status, "error");
    assert.equal(s.turns(id, "primary")[0].status, "done");
  });

  it("does not leave Neon writing for a program that is gone", async () => {
    const id = s.session({ mode: "pair" });
    await s.send(id, s.ask("네온천천히: 60000"));
    await waitFor(() => s.turns(id, "verifier").length === 1, "asked");
    for (const a of (s.orchestrator as unknown as { asks: Map<string, { threadId: string; readAt: number }> }).asks.values()) {
      if (a.threadId === id) Object.defineProperty(a, "readAt", { get: () => 0, set: () => {} });
    }
    await waitFor(() => !s.orchestrator.isPartnerBusy(id), "given up", 12_000);
    assert.equal(s.turns(id, "verifier")[0].status, "aborted");
    s.orchestrator.abort(id);
    await waitFor(() => s.idle(id), "idle");
  });
});

describe("a Mac where agy cannot be used", () => {
  it("does not open a side that nobody can answer on, and says what is missing", async () => {
    const id = s.session();
    process.env.AGY_BIN = path.join(root, "no-such-agy");
    try {
      const res = await s.call("POST", `/api/threads/${id}/neon`, { open: true });
      assert.equal(res.status, 409);
      assert.match(res.body.error, /agy\(Antigravity CLI\)를 찾지 못해/);
      assert.equal(res.body.code, "no_agy", "the window says it in its own language");
      assert.match(await s.say(id, "브리지 도구: bridge_open_neon {}"), /찾지 못해/);
      assert.equal(s.db.getThread(id)!.mode, "single");
      assert.equal(s.turns(id, "system").length, 0);
      // A pair from when it was still there.
      const pair = s.session({ mode: "pair" });
      recycleAgyDaemon();
      assert.match(await s.say(pair, s.ask("있나?")), /agy\(Antigravity CLI\)를 찾지 못했습니다/);
    } finally {
      process.env.AGY_BIN = ENV.AGY_BIN;
    }
  });

  it("says that agy is not signed in, and answers once the user has signed in", async () => {
    const id = s.session({ mode: "pair" });
    fs.writeFileSync(signedOut, "");
    recycleAgyDaemon();
    assert.match(await s.say(id, s.ask("하나")), /로그인되어 있지 않습니다/);
    fs.rmSync(signedOut);
    assert.match(await s.say(id, s.ask("둘")), /네온의 답\(둘\)/);
    // Signed out in the middle of a conversation: only the prompt itself fails then.
    fs.writeFileSync(signedOut, "");
    assert.match(await s.say(id, s.ask("셋")), /로그인되어 있지 않습니다/);
    assert.doesNotMatch(s.turns(id, "verifier").at(-1)!.response, /Authentication/);
    fs.rmSync(signedOut);
    assert.match(await s.say(id, s.ask("넷")), /네온의 답\(넷\)/);
  });

  it("names the update when agy ends at once, and leaves other reasons as they came", () => {
    assert.match(agyStartProblem("AGY ACP 프로세스 종료됨 (code=2)"), /\(code=2\)\. .*agy update/);
    assert.match(agyStartProblem("AGY ACP 프로세스 종료됨 (spawn /Users/me/my tools/agy ENOENT)"), /찾지 못했습니다/);
    for (const m of ["AGY ACP 프로세스 종료됨 (code=0)", "AGY ACP 요청 시간 초과 (session/new)"]) assert.equal(agyStartProblem(m), m);
  });
});

describe("stopping", () => {
  it("stops both sides, also after a message went into the running turn", async () => {
    for (const steer of [false, true]) {
      const id = s.session({ mode: "pair" });
      await s.send(id, s.ask("네온천천히: 60000"));
      await waitFor(() => s.turns(id, "verifier")[0]?.status === "running" && neonRead().length > 0, "asked");
      if (steer) {
        assert.equal((await s.send(id, "답하기: 이것도", { steer: true })).body.steered, true);
        await waitFor(() => s.turns(id, "primary").length === 2, "the message has its turn");
        assert.ok(s.orchestrator.isPartnerBusy(id), "the question goes on");
        await s.send(id, "네온에게 한 말", { target: "verifier" });
      }
      assert.equal((await s.call("POST", `/api/threads/${id}/abort`, {})).body.stopped, true);
      assert.equal((await s.call("POST", `/api/threads/${id}/neon-ask`, { question: "멈춘 뒤에 온 물음" })).status, 409);
      await waitFor(() => s.idle(id), `idle, steer ${steer}`);
      assert.equal(s.turns(id, "verifier")[0].status, "aborted");
      assert.ok(s.turns(id, "primary").every((t) => t.status !== "running"));
      assert.equal(asksSoFar(s.db.listTurns(id)), 0, "a stopped question does not count");
      // What waited is kept and not sent by the stop.
      await sleep(400);
      assert.equal((await s.call("GET", `/api/threads/${id}/queue`)).body.queue.length, steer ? 1 : 0);
      assert.equal(s.turns(id, "verifier").length, 1);
    }
  });
});

describe("stopping before Neon has begun", () => {
  it("leaves no turn behind, neither for the user's words nor for Claude's question", async () => {
    const id = s.session({ mode: "pair" });
    const real = s.orchestrator.prepareRunCwd;
    await s.send(id, "도구: 60000");
    await waitFor(() => s.orchestrator.getLiveTurnId(id), "Claude works");
    let ready = () => {};
    s.orchestrator.prepareRunCwd = async (t) => {
      await new Promise<void>((r) => (ready = r));
      return real.call(s.orchestrator, t);
    };
    try {
      for (const begin of [() => s.send(id, "네온에게", { target: "verifier" }), () => s.call("POST", `/api/threads/${id}/neon-ask`, { question: "물음" })]) {
        ready = () => {};
        const none = ready;
        assert.equal((await begin()).status, 202);
        await waitFor(() => ready !== none, "getting the folder ready");
        assert.equal((await s.call("POST", `/api/threads/${id}/neon`, { open: false })).status, 200);
        ready();
        await waitFor(() => !s.orchestrator.isPartnerBusy(id), "let go");
        assert.equal(s.turns(id, "verifier").length, 0);
        await s.call("POST", `/api/threads/${id}/neon`, { open: true });
      }
    } finally {
      s.orchestrator.prepareRunCwd = real;
    }
    await s.call("POST", `/api/threads/${id}/abort`, {});
    await waitFor(() => s.idle(id), "stopped");
  });
});

describe("the user speaks to Neon", () => {
  it("while Claude works: neither waits for the other, a second message waits for Neon alone, and Claude hears of it once", async () => {
    const id = s.session({ mode: "pair" });
    await s.send(id, "도구: 2500");
    await waitFor(() => s.orchestrator.isRunning(id), "Claude works");
    const first = await s.send(id, "근거를 숫자로 네온천천히: 500", { target: "verifier" });
    assert.equal(first.body.queued, false);
    await waitFor(() => s.turns(id, "verifier").length === 1, "Neon answers");
    const detail = (await s.call("GET", `/api/threads/${id}`)).body;
    assert.deepEqual([detail.thread.running, detail.thread.partnerRunning], [true, true]);
    const second = await s.send(id, "하나만 더", { target: "verifier" });
    assert.equal(second.body.queued, true);
    await waitFor(() => s.turns(id, "verifier").length === 2 && !s.orchestrator.isPartnerBusy(id), "sent when Neon was free");
    assert.ok(s.orchestrator.isRunning(id), "Claude is still at it");
    const words = s.turns(id, "user");
    assert.deepEqual(words.map((t) => t.to_role), [null, "verifier", "verifier"]);
    assert.deepEqual(words.map((t) => t.asked_by), [null, s.turns(id, "primary")[0].id, s.turns(id, "primary")[0].id], "said beside what Claude was at");
    await waitFor(() => s.idle(id), "all done");

    await s.send(id, "도구: 60000");
    await waitFor(() => s.orchestrator.getLiveTurnId(id), "a turn that hears of it");
    await s.call("POST", `/api/threads/${id}/abort`, {});
    await waitFor(() => s.idle(id), "and is stopped");
    await s.say(id, "실패해 듣다 만 말");
    await s.say(id, "답하기: 들은 뒤");
    await s.say(id, "답하기: 다음 말");
    const [heard, later] = ["들은 뒤", "다음 말"].map((w) => claudeRead().find((p) => p.includes(w))!);
    assert.match(heard, /사용자와 Neon 사이에 오간 말[\s\S]*근거를 숫자로[\s\S]*하나만 더/);
    assert.doesNotMatch(later, /근거를 숫자로/);
  });

  it("can break in on Neon without touching Claude", async () => {
    const id = s.session({ mode: "pair" });
    await s.send(id, "도구: 1500");
    await s.send(id, "네온천천히: 60000", { target: "verifier" });
    await waitFor(() => s.turns(id, "verifier").length === 1, "first");
    assert.equal((await s.send(id, "그만하고 이것", { target: "verifier", interrupt: true })).body.interrupted, true);
    await waitFor(() => s.idle(id), "done");
    assert.deepEqual(s.turns(id, "verifier").map((t) => t.status), ["aborted", "done"]);
    assert.equal(s.turns(id, "primary")[0].status, "done");
  });
});

describe("breaking in on Claude", () => {
  it("ends what Claude asked Neon, and not what the user asked it", async () => {
    const id = s.session({ mode: "pair" });
    await s.send(id, "도구: 60000");
    await waitFor(() => s.orchestrator.getLiveTurnId(id), "Claude works");
    await s.send(id, "내가 물은 것 네온천천히: 1200", { target: "verifier" });
    await waitFor(() => s.turns(id, "verifier").length === 1, "Neon answers");
    await s.send(id, "답하기: 새 일", { interrupt: true });
    await waitFor(() => s.idle(id), "done");
    assert.deepEqual([s.turns(id, "primary").map((t) => t.status), s.turns(id, "verifier").map((t) => t.status)], [["aborted", "done"], ["done"]]);

    await s.send(id, s.ask("네온천천히: 60000"));
    await waitFor(() => s.turns(id, "verifier").length === 2, "asked");
    await s.send(id, "답하기: 또 새 일", { interrupt: true });
    await waitFor(() => s.idle(id), "done again");
    assert.equal(s.turns(id, "verifier")[1].status, "aborted");
  });
});

describe("closing", () => {
  it("stops Neon, leaves one column, and lets it pick up its own talk when it is back", async () => {
    const id = s.session();
    await s.call("POST", `/api/threads/${id}/neon`, { open: true });
    await s.say(id, s.ask("첫 물음"));
    const sid = s.db.getThread(id)!.verifier_sid;
    assert.ok(sid);
    await s.send(id, "네온천천히: 60000", { target: "verifier" });
    await s.send(id, "기다리는 말", { target: "verifier" });
    assert.equal((await s.call("POST", `/api/threads/${id}/neon`, { open: false })).body.thread.mode, "single");
    await waitFor(() => s.idle(id), "stopped");
    assert.equal(s.turns(id, "system").at(-1)!.prompt, CLOSE_MARK);
    assert.equal((await s.send(id, "또", { target: "verifier" })).status, 409);
    await sleep(400);
    assert.deepEqual((await s.call("GET", `/api/threads/${id}/queue`)).body.queue.map((q: { prompt: string }) => q.prompt), ["기다리는 말"], "kept, not lost");
    await s.call("POST", `/api/threads/${id}/neon`, { open: true });
    await waitFor(() => s.turns(id, "verifier").at(-1)?.prompt === "기다리는 말" && s.idle(id), "sent when it was back");
    assert.equal(s.db.getThread(id)!.verifier_sid, sid);
  });

  it("does not take another provider's seat, and takes the seat in a single session", async () => {
    const pair = s.session({ mode: "pair", verifier_provider: "codex" });
    assert.equal((await s.call("POST", `/api/threads/${pair}/neon`, { open: true })).status, 409);
    const single = s.session({ verifier_provider: "codex", verifier_model: "gpt-6.2-sol", auto_verify: 1 });
    const { thread } = (await s.call("POST", `/api/threads/${single}/neon`, { open: true })).body;
    assert.equal(thread.verifier_provider, "agy");
    assert.doesNotMatch(thread.verifier_model, /gpt/);
    assert.equal(thread.auto_verify, 0);
  });

  it("marks the place also when the mode is changed in the settings", async () => {
    const id = s.session();
    const mode = async (mode: string, more = {}) => assert.equal((await s.call("PATCH", `/api/threads/${id}`, { mode, ...more })).status, 200);
    const marks = () => s.turns(id, "system").map((t) => [t.prompt, t.response]);
    await s.say(id, "답하기: 시작");
    await mode("pair", { verifier_provider: "codex" });
    await mode("pair", { auto_verify: true });
    await mode("single");
    assert.deepEqual(marks(), [[OPEN_MARK, "여기부터 Codex와 함께"], [CLOSE_MARK, "Codex를 닫음"]]);
    await mode("pair", { verifier_provider: "agy" });
    await s.send(id, "네온천천히: 60000", { target: "verifier" });
    await waitFor(() => s.turns(id, "verifier")[0]?.status === "running", "Neon answers");
    await mode("single");
    await waitFor(() => s.idle(id), "stopped with its seat");
    assert.equal(s.turns(id, "verifier")[0].status, "aborted");
  });

  it("gives a pair its reviews back when it is opened again", async () => {
    const id = s.session({ mode: "pair", auto_verify: true } as never);
    await s.call("POST", `/api/threads/${id}/neon`, { open: false });
    assert.equal((await s.call("POST", `/api/threads/${id}/neon`, { open: true })).body.thread.auto_verify, 1);
  });
});

describe("records", () => {
  it("carries the latest of a long talk into a new CLI session, without the words to Neon", async () => {
    const id = s.session();
    const add = (prompt: string, more = {}) => s.db.createTurn({ thread_id: id, role: "user", provider: null, model: null, prompt, response: prompt, status: "done", ...more });
    for (let i = 0; i < 12; i++) add(`<${i}> ${"가".repeat(1500)}`);
    add("네온에게만 한 말", { to_role: "verifier", delivered_via: "told" });
    await s.say(id, "답하기: 이어서");
    const read = claudeRead().at(-1)!;
    assert.ok(read.includes("<11>") && !read.includes("<0>") && !read.includes("네온에게만"));
  });

  it("reads a database from before, and rewinding brings everything back", async () => {
    const file = path.join(root, "old.sqlite");
    const db = new BridgeDB(file);
    const project = db.createProject({ name: "old", cwd: root, default_mode: "single", default_provider: "claude" });
    const thread = db.createThread({ project_id: project.id, title: "옛 세션", mode: "pair", primary_provider: "claude", verifier_provider: "agy" });
    const user = db.createTurn({ thread_id: thread.id, role: "user", provider: null, model: null, prompt: "옛 말", response: "옛 말", status: "done" });
    db.updateThread(thread.id, { verifier_sid: "old-neon" });
    const codex = db.createThread({ project_id: project.id, title: "옛 세션", mode: "pair", primary_provider: "claude", verifier_provider: "codex" });
    db.updateThread(codex.id, { verifier_sid: "old-codex" });
    db.close();
    const raw = new DatabaseSync(file);
    for (const col of ["to_role", "asked_by", "asked_at"]) raw.exec(`ALTER TABLE turns DROP COLUMN ${col}`);
    raw.close();

    const again = new BridgeDB(file);
    assert.deepEqual(again.listTurns(thread.id).map((t) => [t.prompt, t.to_role, t.asked_by]), [["옛 말", null, null]]);
    // Neon's new folder does not have its old conversation: it starts anew, with the talk so far.
    assert.deepEqual([thread.id, codex.id].map((id) => again.getThread(id)!.verifier_sid), [null, "old-codex"]);
    assert.deepEqual(JSON.parse(again.getSetting("neon_sids_before_reader")!), [{ id: thread.id, verifier_sid: "old-neon" }]);
    again.updateThread(thread.id, { verifier_sid: "new-neon" });
    const told = again.createTurn({ thread_id: thread.id, role: "user", provider: null, model: null, prompt: "네온에게", status: "done", to_role: "verifier" });
    const asked = again.createTurn({ thread_id: thread.id, role: "verifier", provider: "agy", model: null, prompt: "물음", status: "done", asked_by: user.id, asked_at: 7 });
    again.markTold([told.id]);
    const before = again.listTurns(thread.id);
    const cut = again.rewindThreadToTurn(thread.id, user.id)!;
    again.restoreRewindSnapshot(thread.id, cut);
    assert.deepEqual(again.listTurns(thread.id), before);
    assert.equal(again.getTurn(asked.id)!.asked_at, 7);
    again.close();
    const third = new BridgeDB(file);
    assert.equal(third.getThread(thread.id)!.verifier_sid, "new-neon", "only the first time");
    third.close();
  });

  const turn = (over: Partial<TurnRecord>): TurnRecord =>
    ({ id: Math.random().toString(36), thread_id: "t", role: "user", provider: null, model: null, prompt: "", response: "", thinking_text: "", tool_events_json: "[]", usage_json: null, status: "done", round: 0, created_at: "2026-12-28T00:00:00.000Z", ...over }) as TurnRecord;

  it("counts questions from the last order, not from a report that came in between", () => {
    const q = () => turn({ role: "verifier", asked_by: "c" });
    assert.equal(asksSoFar([turn({}), q(), turn({ source_kind: "child_report" }), q(), turn({ to_role: "verifier" }), q()]), 3);
    assert.equal(asksSoFar([turn({}), q(), q(), turn({ source_kind: "session" }), q()]), 1);
  });

  it("tells Neon what Claude wrote after its answer, and nothing from before /clear", () => {
    const claude = turn({ id: "c", role: "primary", provider: "claude", response: "앞부분뒷부분" });
    const talk = [turn({ prompt: "일" }), claude, turn({ role: "verifier", provider: "agy", asked_by: "c", asked_at: 3, response: "답" }), turn({ prompt: "다음 일" })];
    assert.equal(talkForPartner(talk, true), "[Claude]\n뒷부분\n\n[사용자]\n다음 일");
    // It worked on while the user talked to Neon.
    const long = turn({ role: "primary", provider: "claude", response: "나중에 끝난 결론", usage_json: '{"duration_ms":60000}' });
    const aside = turn({ role: "verifier", provider: "agy", response: "답", created_at: "2026-12-28T00:00:30.000Z" });
    assert.match(talkForPartner([turn({}), long, aside], true), /나중에 끝난 결론/);
    const cleared = turn({ role: "system", prompt: "/clear" });
    assert.equal(talkForPartner([turn({ prompt: "비밀" }), cleared, turn({ prompt: "새 일" })], false), "[사용자]\n새 일");
    assert.deepEqual(untoldTalk([turn({ to_role: "verifier", prompt: "비밀" }), cleared]).ids, []);
  });

  it("tells Claude an answer only when it is there, and with its own question", () => {
    const q = (id: string, prompt: string) => turn({ id, prompt, to_role: "verifier" });
    const a = (response: string, over = {}) => turn({ role: "verifier", provider: "agy", response, ...over });
    assert.deepEqual(untoldTalk([q("1", "물음")], true).ids, [], "Neon has not begun its turn");
    assert.deepEqual(untoldTalk([q("1", "물음")]).ids, ["1"], "stopped before it began");
    const { ids, text } = untoldTalk([q("1", "멈춘 물음"), q("2", "새 물음"), a("새 답")], true);
    assert.deepEqual([ids, text], [["1", "2"], "[사용자]\n멈춘 물음\n\n[사용자]\n새 물음\n\n[Neon]\n새 답"]);
    assert.deepEqual(untoldTalk([q("1", "물음"), a("쓰는 중", { status: "running" })], true).ids, []);
  });

  it("gives a new Neon session the old answers with their questions, without the message it comes with", () => {
    const talk = [turn({ prompt: "옛 물음", to_role: "verifier" }), turn({ role: "verifier", provider: "agy", response: "옛 답" }), turn({ prompt: "지금 묻는 말", to_role: "verifier" })];
    assert.equal(talkForPartner(talk, false), "[사용자]\n옛 물음\n\n[Neon]\n옛 답");
    assert.equal(talkForPartner(talk, true), "");
  });

  it("says again that Neon is there after /clear, and after a turn that did not end well", () => {
    const opened = turn({ role: "system", prompt: OPEN_MARK });
    const did = (status: TurnRecord["status"]) => turn({ role: "primary", status });
    const after = [[opened], [opened, did("aborted")], [opened, did("done")], [opened, did("done"), turn({ role: "system", prompt: "/clear" })]];
    assert.deepEqual(after.map(justOpened), [true, true, false, true]);
  });

  it("drops the oldest when it does not all fit", () => {
    const entries = Array.from({ length: 12 }, (_, i) => ({ who: "사용자", text: `<${i}> ${"가".repeat(1500)}` }));
    const kept = latestThatFit(entries);
    assert.ok(kept.length <= 14_000);
    assert.ok(kept.includes("<11>") && !kept.includes("<0>"));
  });
});
