import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { after, before, describe, it } from "node:test";
import { serve } from "@hono/node-server";
import { killAllTrackedChildren } from "./adapters/proc.js";
import { applyMemoryEdit, BOT_FILE_LIMITS, BotFiles } from "./bots.js";
import { createApp } from "./index.js";
import { dropSecretLines, redactSecrets } from "./secrets.js";
import type { BotRecord, ThreadRecord } from "./types.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-bots-"));
const log = path.join(root, "prompts.jsonl");
const saved = Object.fromEntries(
  ["BRIDGE_DATA_DIR", "CLAUDE_BIN", "FAKE_CLAUDE_COMMANDS", "BRIDGE_HISTORY_INJECT", "FAKE_CLAUDE_LOG"].map((k) => [k, process.env[k]])
);
const H = { Host: "127.0.0.1:4173", "Content-Type": "application/json" };

before(() => {
  process.env.BRIDGE_DATA_DIR = path.join(root, "data");
  process.env.CLAUDE_BIN = path.resolve("server/fixtures/fake-claude.mjs");
  process.env.FAKE_CLAUDE_COMMANDS = "1";
  process.env.BRIDGE_HISTORY_INJECT = "off";
  process.env.FAKE_CLAUDE_LOG = log;
});
after(() => {
  killAllTrackedChildren();
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  fs.rmSync(root, { recursive: true, force: true });
});

const prompts = () =>
  fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { prompt: string }).prompt) : [];
const waitFor = async (cond: () => boolean, label: string, ms = 10_000) => {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
};

let seq = 0;
function setup() {
  const name = `case-${++seq}`;
  const { app, db, orchestrator } = createApp(path.join(root, `${name}.sqlite`));
  const mk = (n: string) => {
    const cwd = path.join(root, name, n);
    fs.mkdirSync(cwd, { recursive: true });
    return db.createProject({ name: n, cwd, group_name: "개발", default_mode: "single", default_provider: "claude" });
  };
  const project = mk("alpha");
  const call = async <T = Record<string, unknown>>(method: string, url: string, body?: unknown) => {
    const res = await app.request(url, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as T };
  };
  const create = async (over: Record<string, unknown> = {}) => {
    const res = await call<{ bot: BotRecord; thread: ThreadRecord }>("POST", "/api/bots", {
      name: "릴리즈 담당",
      role: "릴리즈를 챙긴다.",
      project_id: project.id,
      provider: "claude",
      model: "sonnet",
      ...over,
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body;
  };
  const say = async (threadId: string, prompt: string) => {
    await call("POST", `/api/threads/${threadId}/messages`, { prompt });
    await waitFor(() => !orchestrator.isRunning(threadId), `answer to ${prompt}`);
    return db.listTurns(threadId).filter((t) => t.role === "primary").pop()!;
  };
  /** A finished child session starts a report run in its parent: close only once nothing runs any more. */
  const close = async () => {
    let quiet = 0;
    await waitFor(() => (quiet = orchestrator.getActiveThreadIds().length === 0 ? quiet + 1 : 0) >= 4, "all runs finished");
    db.close();
  };
  return { app, db, orchestrator, project, mk, call, create, say, close, files: new BotFiles(process.env.BRIDGE_DATA_DIR!) };
}

describe("credential filter", () => {
  // Built at run time so the repository holds nothing that looks like a real key.
  const fake = {
    slack: ["xoxb", "123456789012", "abcdefABCDEF"].join("-"),
    github: `ghp_${"a1B2".repeat(9)}`,
    jwt: ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0In0", "abcdefghijklmnop"].join("."),
  };

  it("masks tokens, credentials in URLs and assignments", () => {
    for (const value of Object.values(fake)) assert.ok(!redactSecrets(`값은 ${value} 입니다`).includes(value), value);
    assert.equal(redactSecrets("postgres://admin:hunter22@db/main"), "postgres://[가림]@db/main");
    assert.equal(redactSecrets('API_KEY="q1w2e3r4"'), 'API_KEY="[가림]"');
    assert.equal(redactSecrets("비밀번호: hunter22"), "비밀번호: [가림]");
    assert.equal(redactSecrets("값 plain-known-value 끝", ["plain-known-value"]), "값 [가림] 끝");
  });

  it("leaves ordinary writing and code alone", () => {
    for (const line of [
      "토큰은 설정 화면에서 바꾼다.",
      "token: string",
      "password: process.env.DB_PASSWORD",
      "input_tokens 1200, output_tokens 80",
      "커밋 0a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
      "https://example.com/docs?page=2",
    ]) {
      assert.equal(redactSecrets(line), line);
    }
  });

  it("drops only the lines that hold a credential, and whole key blocks", () => {
    const key = ["-----BEGIN PRIVATE KEY-----", "abc", "-----END PRIVATE KEY-----"].join("\n");
    assert.deepEqual(dropSecretLines(`첫 줄\n${fake.github}\n${key}\n끝 줄`), { text: "첫 줄\n\n끝 줄", dropped: 4 });
  });
});

describe("bot memory file", () => {
  const files = new BotFiles(path.join(root, "files"));
  const id = "11111111-1111-4111-8111-111111111111";

  it("adds, replaces and removes one place at a time", () => {
    let m = applyMemoryEdit("", { action: "add", text: "릴리즈는 화요일에 낸다." });
    m = applyMemoryEdit(m, { action: "add", text: "변경 기록은 짧게 쓴다." });
    assert.equal(m, "- 릴리즈는 화요일에 낸다.\n- 변경 기록은 짧게 쓴다.");
    assert.throws(() => applyMemoryEdit(m, { action: "add", text: "변경 기록은 짧게 쓴다." }), /이미/);
    assert.throws(() => applyMemoryEdit(m, { action: "replace", old: "다.", text: "x" }), /여러 곳/);
    assert.throws(() => applyMemoryEdit(m, { action: "remove", old: "없는 말" }), /찾지 못했습니다/);
    assert.equal(applyMemoryEdit(m, { action: "replace", old: "화요일", text: "$& 목요일" }).split("\n")[0], "- 릴리즈는 $& 목요일에 낸다.");
    assert.equal(applyMemoryEdit(m, { action: "remove", old: "릴리즈는 화요일에 낸다." }), "- 변경 기록은 짧게 쓴다.");
  });

  it("keeps a history that can be undone, including edits made on disk", () => {
    files.write(id, "memory", "하나", "user");
    files.write(id, "memory", "둘", "bot", "바꿈");
    fs.writeFileSync(path.join(files.dir(id), "MEMORY.md"), "셋\n");
    const h = files.history(id);
    assert.deepEqual(h.map((v) => [v.by, v.previous, v.content]), [["file", "둘", "셋"], ["bot", "하나", "둘"], ["user", "", "하나"]]);
    files.revert(id, h[1].id);
    assert.equal(files.read(id, "memory"), "하나");
    assert.equal(files.history(id).length, 4);
  });

  it("refuses text over the limit but lets an oversized file shrink", () => {
    const limit = BOT_FILE_LIMITS.memory;
    assert.throws(() => files.write(id, "memory", "가".repeat(limit + 1), "bot"), /8,000자까지/);
    fs.writeFileSync(path.join(files.dir(id), "MEMORY.md"), "가".repeat(limit + 500));
    assert.match(files.contextBlock({ id, name: "봇" }, "claude"), /뒷부분은 빠졌습니다/);
    assert.equal(files.write(id, "memory", "가".repeat(limit + 100), "user").content.length, limit + 100);
  });
});

describe("bot conversations", () => {
  it("gives role and memory once per conversation, again after the user edits them, and to a new conversation", async () => {
    const { call, create, say, db, close } = setup();
    try {
      const { bot, thread } = await create();
      assert.equal(thread.bot_id, bot.id);
      assert.equal(bot.home_thread_id, thread.id);
      const from = prompts().length;
      await say(thread.id, "첫 말");
      await say(thread.id, "둘째 말");
      await call("PUT", `/api/bots/${bot.id}/files/memory`, { content: "릴리즈는 화요일 오후" });
      await say(thread.id, "/cost");
      await say(thread.id, "셋째 말");
      const next = await call<{ thread: ThreadRecord }>("POST", `/api/bots/${bot.id}/conversations`);
      const answer = await say(next.body.thread.id, "기억 말해");
      const seen = prompts().slice(from);
      assert.match(seen[0], /역할:\n릴리즈를 챙긴다\.[\s\S]*첫 말$/);
      assert.equal(seen[1], "둘째 말", "the live session already has it");
      assert.equal(seen[2], "/cost", "nothing goes in front of a slash command");
      assert.match(seen[3], /기억:\n릴리즈는 화요일 오후[\s\S]*셋째 말$/);
      assert.equal(answer.response, "릴리즈는 화요일 오후");
      assert.equal(db.getBot(bot.id)!.home_thread_id, next.body.thread.id);
      assert.equal(db.listTurns(thread.id)[0].prompt, "첫 말", "the transcript shows only what the user wrote");
      assert.equal(db.getThread(thread.id)!.title, "릴리즈 담당", "no automatic title");
      const listed = async () =>
        (await call<{ conversations: Array<{ threadId: string; title: string; firstMessage: string }> }>("GET", `/api/bots/${bot.id}`)).body.conversations.find((c) => c.threadId === thread.id)!;
      assert.deepEqual([(await listed()).title, (await listed()).firstMessage], ["", "첫 말"]);
      await call("PATCH", `/api/threads/${thread.id}`, { title: "화요일 릴리즈" });
      assert.equal((await listed()).title, "화요일 릴리즈", "the list follows a new title");
      const spare = (await call<{ thread: ThreadRecord }>("POST", `/api/bots/${bot.id}/conversations`)).body.thread;
      await call("POST", `/api/bots/${bot.id}/conversations`);
      await call("PATCH", `/api/bots/${bot.id}`, { name: "배포 담당" });
      assert.equal(db.getThread(spare.id)!.title, "배포 담당", "an older unnamed conversation takes the new name too");
      assert.equal(db.getThread(thread.id)!.title, "화요일 릴리즈");
    } finally {
      await close();
    }
  });

  it("does not give a bot's role to the sessions it hands work to", async () => {
    const { create, say, db, project, close } = setup();
    try {
      const { thread } = await create();
      const child = db.createThread({ project_id: project.id, title: "작업", mode: "single", primary_provider: "claude", parent_thread_id: thread.id });
      await say(child.id, "일하기");
      assert.equal(prompts().pop(), "일하기");
      await waitFor(() => db.listTurns(thread.id).some((t) => t.role === "primary" && t.status === "done"), "report to the bot");
      assert.match(db.listTurns(thread.id).pop()!.response, /맡긴 일이 끝났습니다/);
    } finally {
      await close();
    }
  });
});

describe("bridge_bot_memory over MCP", () => {
  it("is listed and usable only in the bot's own conversations", async () => {
    const { app, create, db, project, call, close } = setup();
    const server = serve({ fetch: (req) => app.fetch(new Request(req, { headers: { ...Object.fromEntries(req.headers), host: "127.0.0.1:4173" } })), port: 0, hostname: "127.0.0.1" });
    try {
      await new Promise<void>((r) => (server.listening ? r() : server.once("listening", () => r())));
      const { bot, thread } = await create();
      const plain = db.createThread({ project_id: project.id, title: "보통 세션", mode: "single" });
      const mcp = async (threadId: string, calls: Array<{ method: string; params?: unknown }>) => {
        const child = spawn(process.execPath, ["--import", "tsx", path.resolve("server/mcp-bridge.ts")], {
          env: { ...process.env, BRIDGE_PORT: String((server.address() as AddressInfo).port), BRIDGE_THREAD_ID: threadId },
          stdio: ["pipe", "pipe", "inherit"],
        });
        const replies: Array<{ id: number; result: { tools?: Array<{ name: string }>; isError?: boolean; content?: Array<{ text: string }> } }> = [];
        readline.createInterface({ input: child.stdout }).on("line", (l) => replies.push(JSON.parse(l)));
        for (const [i, req] of calls.entries()) {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: i + 1, ...req })}\n`);
          await waitFor(() => replies.length === i + 1, `mcp reply ${i + 1}`);
        }
        child.kill();
        return replies.map((r) => r.result);
      };
      const tool = (args: unknown) => ({ method: "tools/call", params: { name: "bridge_bot_memory", arguments: args } });
      const secret = `ghp_${"z9Y8".repeat(9)}`;

      const [list, add, leak, read] = await mcp(thread.id, [
        { method: "tools/list" },
        tool({ action: "add", text: "배포는 화요일", reason: "사용자가 정함" }),
        tool({ action: "add", text: `키는 ${secret}` }),
        tool({ action: "read" }),
      ]);
      assert.ok(list.tools!.some((t) => t.name === "bridge_bot_memory"));
      assert.equal(JSON.parse(add.content![0].text).ok, true);
      assert.match(leak.content![0].text, /1줄은 저장하지 않았습니다/);
      assert.equal(JSON.parse(read.content![0].text).memory, "- 배포는 화요일");
      const hist = await call<{ versions: Array<{ by: string; note: string }> }>("GET", `/api/bots/${bot.id}/history`);
      assert.deepEqual([hist.body.versions[0].by, hist.body.versions[0].note], ["bot", "사용자가 정함"]);

      const [otherList, refused] = await mcp(plain.id, [{ method: "tools/list" }, tool({ action: "read" })]);
      assert.ok(!otherList.tools!.some((t) => t.name === "bridge_bot_memory"));
      assert.equal(refused.isError, true);
    } finally {
      server.close();
      await close();
    }
  });
});

describe("bot schedules, needs and removal", () => {
  it("starts template schedules switched off and runs them in the current conversation", async () => {
    const { call, create, db, orchestrator, close } = setup();
    try {
      const { bot, thread } = await create({ schedules: [{ name: "아침 점검", prompt: "살펴보기", daily_time: "09:00", enabled: true }] });
      const [sched] = db.listSchedules();
      assert.deepEqual([sched.bot_id, sched.enabled, sched.daily_time], [bot.id, 0, "09:00"]);
      const next = await call<{ thread: ThreadRecord }>("POST", `/api/bots/${bot.id}/conversations`);
      const run = await call<{ threadId: string }>("POST", `/api/schedules/${sched.id}/run`);
      assert.equal(run.body.threadId, next.body.thread.id);
      assert.notEqual(run.body.threadId, thread.id);
      await waitFor(() => !orchestrator.isRunning(run.body.threadId), "schedule run");
      assert.match(db.listTurns(run.body.threadId).pop()!.response, /아침 점검을 마쳤습니다/);
    } finally {
      await close();
    }
  });

  it("collects approvals from handed-off sessions, even two levels down", async () => {
    const { call, create, db, orchestrator, mk, close } = setup();
    try {
      const { bot, thread } = await create({ claude_perm_mode: "acceptEdits" });
      const other = mk("beta");
      const child = db.createThread({ project_id: other.id, title: "맡긴 일", mode: "single", primary_provider: "claude", parent_thread_id: thread.id });
      const grandchild = db.createThread({ project_id: other.id, title: "다시 맡긴 일", mode: "single", primary_provider: "claude", parent_thread_id: child.id });
      db.createThread({ project_id: other.id, title: "상관없는 세션", mode: "single" });
      await call("POST", `/api/threads/${grandchild.id}/messages`, { prompt: "허용 물어봐: npm publish" });
      await waitFor(() => orchestrator.hasPendingPermission(grandchild.id), "approval request");
      const detail = await call<{ needs: Array<{ kind: string; threadId: string; request: { id: string } }>; tasks: Array<{ title: string; state: string }> }>("GET", `/api/bots/${bot.id}`);
      assert.deepEqual(detail.body.needs.map((n) => [n.kind, n.threadId]), [["permission", grandchild.id]]);
      assert.deepEqual(detail.body.tasks.map((t) => [t.title, t.state]), [["다시 맡긴 일", "waiting"], ["맡긴 일", "new"]]);
      const list = await call<{ bots: Array<{ needs: number }> }>("GET", "/api/bots");
      assert.equal(list.body.bots[0].needs, 1);
      await call("POST", `/api/threads/${grandchild.id}/permissions/${detail.body.needs[0].request.id}`, { optionId: "allow" });
      await waitFor(() => !orchestrator.isRunning(grandchild.id), "run after approval");
      assert.equal(db.listTurns(grandchild.id).pop()!.response, "실행했습니다: npm publish");
    } finally {
      await close();
    }
  });

  it("keeps the folder and the conversations when a bot is deleted, and protects its project", async () => {
    const { call, create, db, files, project, close } = setup();
    try {
      const { bot, thread } = await create({ schedules: [{ name: "점검", prompt: "보기", daily_time: "09:00" }] });
      const blocked = await call<{ error: string }>("DELETE", `/api/projects/${project.id}`);
      assert.equal(blocked.status, 409);
      assert.match(blocked.body.error, /릴리즈 담당/);
      const res = await call<{ folder: string }>("DELETE", `/api/bots/${bot.id}`);
      assert.equal(res.status, 200);
      assert.equal(fs.existsSync(files.dir(bot.id)), false);
      assert.equal(fs.readFileSync(path.join(res.body.folder, "ROLE.md"), "utf8"), "릴리즈를 챙긴다.\n");
      const meta = JSON.parse(fs.readFileSync(path.join(res.body.folder, "bot.json"), "utf8")) as { schedules: unknown[] };
      assert.equal(meta.schedules.length, 1);
      assert.equal(db.listSchedules().length, 0);
      const left = db.getThread(thread.id)!;
      assert.deepEqual([left.bot_id, left.archived], [null, 1]);
      assert.equal((await call("DELETE", `/api/projects/${project.id}`)).status, 200);
    } finally {
      await close();
    }
  });
});
