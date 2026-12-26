// What the iPhone app reads (ios/): pages of turns, turns without the parts that are folded, positions of streamed
// pieces, small pictures. Without the new parameters the answers stay as they were.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { killAllTrackedChildren } from "./adapters/proc.js";
import { branchNow } from "./git.js";
import { HERE, HOST, isolate, PHONE, startBridge } from "./device-kit.js";

const REG = "/api/device-registration";
const dir = isolate("phone-app");
let seq = 0;
let b: Awaited<ReturnType<typeof startBridge>>;
afterEach(() => b.stop());
// The fake CLI stays open for the next message and would keep this process alive.
after(() => killAllTrackedChildren());

async function phone(): Promise<Record<string, string>> {
  const asked = await b.ask(PHONE, "POST", REG, { body: {} });
  const [req] = (await b.ask(HERE, "GET", "/api/devices")).json.requests;
  await b.ask(HERE, "POST", `/api/devices/requests/${req.id}/allow`, { body: { code: req.code } });
  return (await b.ask(PHONE, "GET", REG, { cookies: asked.cookies })).cookies;
}

async function setUp(turns: number) {
  b = await startBridge(path.join(dir, `t${++seq}.sqlite`));
  const project = b.db.createProject({ name: "p", cwd: process.env.HOME!, group_name: "개발" } as never);
  const thread = b.db.createThread({ project_id: project.id, title: "t", primary_provider: "claude" });
  const ids: string[] = [];
  for (let i = 0; i < turns; i++) {
    const t = b.db.createTurn({ thread_id: thread.id, role: i % 2 ? "primary" : "user", provider: null, model: null, prompt: `p${i}`, response: `r${i}`, thinking_text: "secret thought", status: "done" });
    b.db.updateTurn(t.id, { tool_events_json: JSON.stringify([{ id: "a", name: "Bash", summary: "Bash: ls", status: "done", detail: "long" }, { id: "b", name: "Read", summary: "x", status: "error" }]) });
    ids.push(t.id);
  }
  return { thread, ids, cookies: await phone() };
}

describe("reading a session page by page", () => {
  it("gives every turn once, also when many were made in the same millisecond", async () => {
    const { thread, ids, cookies } = await setUp(47);
    const first = (await b.ask(PHONE, "GET", `/api/threads/${thread.id}?turnLimit=10&lean=1`, { cookies })).json;
    assert.equal(first.totalTurns, 47);
    let got: string[] = first.turns.map((t: { id: string }) => t.id);
    let more: boolean = first.hasMoreTurns;
    for (let pages = 0; more && pages < 10; pages++) {
      const page = (await b.ask(PHONE, "GET", `/api/threads/${thread.id}?turnLimit=10&lean=1&before=${got[0]}`, { cookies })).json;
      assert.deepEqual(Object.keys(page).sort(), ["hasMoreTurns", "turns"]);
      got = [...page.turns.map((t: { id: string }) => t.id), ...got];
      more = page.hasMoreTurns;
    }
    assert.deepEqual(got, ids);
  });

  it("does not page with a turn of another session", async () => {
    const { thread, ids, cookies } = await setUp(4);
    const other = b.db.createThread({ project_id: thread.project_id, title: "o", primary_provider: "claude" });
    const page = (await b.ask(PHONE, "GET", `/api/threads/${other.id}?before=${ids[3]}`, { cookies })).json;
    assert.deepEqual(page, { turns: [], hasMoreTurns: false });
    assert.equal((await b.ask(PHONE, "GET", `/api/threads/${other.id}/turns/${ids[1]}`, { cookies })).status, 404);
  });

  it("leaves out what is folded, and gives it when asked", async () => {
    const { thread, ids, cookies } = await setUp(2);
    const [asked, answered] = (await b.ask(PHONE, "GET", `/api/threads/${thread.id}?turnLimit=10&lean=1`, { cookies })).json.turns;
    assert.equal(asked.prompt, "p0");
    assert.deepEqual([answered.tool_events_json, answered.tool_count, answered.tool_errors, answered.thinking_text, answered.has_thinking], ["[]", 2, 1, "", true]);
    const { turn } = (await b.ask(PHONE, "GET", `/api/threads/${thread.id}/turns/${ids[1]}`, { cookies })).json;
    assert.equal(turn.thinking_text, "secret thought");
    assert.deepEqual(JSON.parse(turn.tool_events_json).map((t: { summary: string; detail?: string }) => [t.summary, t.detail]), [["Bash: ls", undefined], ["x", undefined]]);
  });

  it("shows what was asked for and by whom, not what came by itself after it", async () => {
    const { thread, cookies } = await setUp(1);
    const said = (prompt: string, source_kind: "child_report" | "session" | "telegram", source_thread_id: string | null = null) =>
      b.db.createTurn({ thread_id: thread.id, role: "user", provider: null, model: null, prompt, status: "done", source_kind, source_thread_id });
    const listed = async () => {
      const [item] = (await b.ask(PHONE, "GET", "/api/board", { cookies })).json.items;
      return [item.lastPrompt, item.lastPromptSource, item.lastPromptThreadId];
    };
    assert.deepEqual(await listed(), [null, null, null], "only while it waits for an answer");
    b.orchestrator.hasPendingPermission = () => true;
    said("a report", "child_report", "child");
    assert.deepEqual(await listed(), ["p0", "user", null]);
    said("from above", "session", "parent");
    assert.deepEqual(await listed(), ["from above", "session", "parent"]);
    said("on the way", "telegram");
    assert.deepEqual(await listed(), ["on the way", "telegram", null]);
  });

  it("names the branch a waiting command would run on, also in a worktree", () => {
    const repo = path.join(dir, "repo");
    const copy = path.join(dir, "copy");
    fs.mkdirSync(path.join(repo, ".git/worktrees/copy"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src/deep"), { recursive: true });
    fs.mkdirSync(copy);
    fs.writeFileSync(path.join(repo, ".git/HEAD"), "ref: refs/heads/main\n");
    fs.writeFileSync(path.join(repo, ".git/worktrees/copy/HEAD"), "ref: refs/heads/feature/a-b\n");
    fs.writeFileSync(path.join(copy, ".git"), `gitdir: ${path.join(repo, ".git/worktrees/copy")}\n`);
    assert.deepEqual([repo, path.join(repo, "src/deep"), copy].map(branchNow), ["main", "main", "feature/a-b"]);
    fs.writeFileSync(path.join(repo, ".git/HEAD"), "0123456789012345678901234567890123456789\n");
    assert.equal(branchNow(repo), null, "a commit without a name");
    assert.equal(branchNow(""), null);
  });

  it("answers as before without the new parameters", async () => {
    const { thread, cookies } = await setUp(2);
    const { turns } = (await b.ask(PHONE, "GET", `/api/threads/${thread.id}?turnLimit=60`, { cookies })).json;
    assert.equal(turns[1].thinking_text, "secret thought");
    assert.equal(JSON.parse(turns[1].tool_events_json).length, 2);
    assert.ok(!("tool_count" in turns[1]));
  });

  it("is refused to a device that is not registered", async () => {
    const { thread, ids } = await setUp(2);
    for (const url of [`/api/threads/${thread.id}?before=${ids[1]}&lean=1`, `/api/threads/${thread.id}/turns/${ids[1]}`]) assert.equal((await b.ask(PHONE, "GET", url)).status, 401);
  });
});

describe("streamed pieces", () => {
  it("say where they end, so that a reader joining in the middle neither repeats nor misses any", async () => {
    process.env.CLAUDE_BIN = path.resolve("server/fixtures/fake-claude.mjs");
    process.env.FAKE_CLAUDE_COMMANDS = "1";
    const bare = process.env.PATH;
    process.env.PATH = `${path.dirname(process.execPath)}:${bare}`;
    try {
      const { thread, cookies } = await setUp(0);
      const port = await b.portFor(PHONE);
      const events: Array<{ type: string; turnId?: string; text?: string; end?: number; turn?: { id: string; role: string; response: string; thinking_text: string } }> = [];
      const open = () =>
        new Promise<http.ClientRequest>((resolve) => {
          let buf = "";
          const req = http.get({ port, path: `/api/threads/${thread.id}/stream?lean=1`, headers: { Host: `${HOST.dnsName}:4173`, Cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ") } }, (res) => {
            res.on("error", () => {});
            res.on("data", (d) => {
              buf += d;
              for (let at; (at = buf.indexOf("\n\n")) >= 0; buf = buf.slice(at + 2)) {
                const data = buf.slice(0, at).split("\n").find((l) => l.startsWith("data: "));
                if (data && data !== "data: {}") events.push(JSON.parse(data.slice(6)));
              }
              resolve(req);
            });
          });
          req.on("error", () => {});
        });
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const until = async (what: string, ok: () => boolean) => {
        for (let i = 0; !ok(); i++) {
          if (i > 400) throw new Error(`timed out: ${what}`);
          await wait(25);
        }
      };
      const first = await open();
      assert.equal((await b.ask(PHONE, "POST", `/api/threads/${thread.id}/messages`, { cookies, body: { prompt: `답하기: ${"가나다 😀 라마바 ".repeat(30)} 천천히: 1200` } })).status, 202);
      await until("some text", () => events.filter((e) => e.type === "delta").length > 5);
      first.destroy();
      await wait(250);
      // Joining again: the stream first, then the snapshot. Pieces the snapshot already has are told apart by `end`.
      const before = events.length;
      const second = await open();
      const snap = (await b.ask(PHONE, "GET", `/api/threads/${thread.id}?turnLimit=5&lean=1`, { cookies })).json.turns.at(-1);
      assert.equal(snap.status, "running");
      await until("the end", () => events.some((e) => e.type === "turn_done" && e.turn?.role === "primary"));
      second.destroy();
      let text: string = snap.response;
      for (const e of events.slice(before)) {
        if (e.type !== "delta" || e.turnId !== snap.id) continue;
        const start = e.end! - e.text!.length;
        if (e.end! <= text.length) continue;
        assert.ok(start <= text.length, "no gap");
        text += e.text!.slice(text.length - start);
      }
      const done = events.findLast((e) => e.type === "turn_done" && e.turn?.role === "primary")!.turn!;
      assert.equal(text.trim(), done.response.trim());
      assert.ok(done.response.includes("😀"));
    } finally {
      process.env.CLAUDE_BIN = "/usr/bin/false";
      process.env.PATH = bare;
      delete process.env.FAKE_CLAUDE_COMMANDS;
    }
  });
});

describe("small pictures", () => {
  it("come smaller when asked for, with the same rules about what may be read", async () => {
    const { cookies } = await setUp(0);
    const home = fs.realpathSync(process.env.HOME!);
    const file = path.join(home, "big.png");
    // Noise does not pack: 900 x 900 is about 2.4 MB.
    const bmp = Buffer.alloc(54 + 900 * 900 * 3);
    bmp.write("BM");
    bmp.writeUInt32LE(bmp.length, 2);
    bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14);
    bmp.writeInt32LE(900, 18);
    bmp.writeInt32LE(900, 22);
    bmp.writeUInt16LE(1, 26);
    bmp.writeUInt16LE(24, 28);
    for (let i = 54, r = 7; i < bmp.length; i++) bmp[i] = (r = (r * 1103515245 + 12345) & 0x7fffffff) >> 16;
    fs.writeFileSync(path.join(home, "big.bmp"), bmp);
    execFileSync("/usr/bin/sips", ["-s", "format", "png", path.join(home, "big.bmp"), "--out", file], { stdio: "ignore" });
    const url = `/api/files/raw?path=${encodeURIComponent(file)}`;
    const whole = await b.ask(PHONE, "GET", url, { cookies });
    const small = await b.ask(PHONE, "GET", `${url}&w=600`, { cookies });
    assert.equal(whole.headers["content-type"], "image/png");
    assert.equal(small.headers["content-type"], "image/jpeg");
    assert.ok(small.text.length < whole.text.length / 2);
    assert.equal((await b.ask(PHONE, "GET", `${url}&w=600`, { cookies, headers: { "If-None-Match": String(small.headers.etag) } })).status, 304);
    assert.equal((await b.ask(PHONE, "GET", `${url}&w=600`)).status, 401);
    fs.copyFileSync(file, path.join(home, "secret.png"));
    assert.equal((await b.ask(PHONE, "GET", `/api/files/raw?path=${encodeURIComponent(path.join(home, "secret.png"))}&w=600`, { cookies })).status, 403);
  });
});

/** A picture without compression, as other programs write it. */
function bitmap(side: number): Buffer {
  const bmp = Buffer.alloc(54 + side * side * 4);
  bmp.write("BM");
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(side, 18);
  bmp.writeInt32LE(side, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(32, 28);
  return bmp;
}

describe("a file that is sent along", () => {
  const upload = (cookies: Record<string, string>, name: string, data: Buffer) => b.ask(PHONE, "POST", "/api/uploads", { cookies, body: { name, dataBase64: data.toString("base64") } });

  it("is not taken for a picture because its text begins with BM", async () => {
    const { cookies } = await setUp(0);
    const text = Buffer.from("BM25 정리\n점수는 낱말이 드물수록 높다.");
    for (const name of ["BM25 정리.md", "BMW.csv"]) {
      const sent = await upload(cookies, name, text);
      assert.deepEqual([sent.status, sent.json.isImage], [200, false], sent.text);
      assert.deepEqual(fs.readFileSync(sent.json.path), text);
    }
    for (const name of ["그림.bmp", "그림"]) {
      const sent = await upload(cookies, name, bitmap(8));
      assert.deepEqual([sent.status, sent.json.isImage, path.extname(sent.json.path)], [200, true, ".jpg"], sent.text);
    }
  });

  it("keeps its name in the conversation, with the ending of what was stored", async () => {
    const { thread, cookies } = await setUp(0);
    const paths: string[] = [];
    for (const [name, data] of [["회의록.pdf", Buffer.from("%PDF-1.4")], ["그림.bmp", bitmap(8)], ["사진 v1.2", bitmap(8)], ["a/b\nc.TXT", Buffer.from("x")], [`${"각".repeat(130)}.md`.normalize("NFD"), Buffer.from("x")], [" ", bitmap(8)]] as const) paths.push((await upload(cookies, name, data)).json.path);
    const elsewhere = path.join(process.env.HOME!, "uploads", "그대로.txt");
    assert.equal((await b.ask(PHONE, "POST", `/api/threads/${thread.id}/messages`, { cookies, body: { prompt: "봐 줘", attachments: [...paths, elsewhere] } })).status, 202);
    const [turn] = (await b.ask(PHONE, "GET", `/api/threads/${thread.id}?turnLimit=5&lean=1`, { cookies })).json.turns;
    const files = JSON.parse(turn.tool_events_json) as Array<{ kind: string; path: string; name: string; url: string }>;
    assert.deepEqual(files.map((f) => f.name), ["회의록.pdf", "그림.jpg", "사진 v1.2.jpg", "b c.TXT", `${"각".repeat(120)}.md`, "file.jpg", "그대로.txt"]);
    assert.deepEqual(files.map((f) => f.path), [...paths, elsewhere]);
    assert.equal((await b.ask(PHONE, "GET", files[0].url, { cookies })).text, "%PDF-1.4");
    await b.orchestrator.abortAndWait(thread.id);
  });
});

describe("a side question that is left", () => {
  it("makes room for the next one at once", async () => {
    process.env.CLAUDE_BIN = path.resolve("server/fixtures/fake-claude.mjs");
    const bare = process.env.PATH;
    process.env.PATH = `${path.dirname(process.execPath)}:${bare}`;
    try {
      const { thread, cookies } = await setUp(0);
      await b.ask(PHONE, "POST", `/api/threads/${thread.id}/messages`, { cookies, body: { prompt: "일" } });
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 400 && (b.orchestrator.isRunning(thread.id) || i === 0); i++) await wait(25);
      const url = `/api/threads/${thread.id}/aside`;
      const body = JSON.stringify({ question: "[[mute]]" });
      const left = http.request({ port: await b.portFor(PHONE), method: "POST", path: url, agent: false, headers: { Host: `${HOST.dnsName}:4173`, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), Cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ") } });
      left.on("error", () => {});
      left.end(body);
      await wait(300);
      assert.equal((await b.ask(PHONE, "POST", url, { cookies, body: { question: "또" } })).status, 409, "one at a time while it is waited for");
      // Asked before the other one is left, as when a question takes its place.
      const next = b.ask(PHONE, "POST", url, { cookies, body: { question: "다음" } });
      await wait(200);
      left.destroy();
      const got = await next;
      assert.deepEqual([got.status, got.json.answer], [200, "곁답: 다음"]);
    } finally {
      process.env.CLAUDE_BIN = "/usr/bin/false";
      process.env.PATH = bare;
    }
  });
});
