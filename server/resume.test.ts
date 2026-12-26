// Runs that were cut off: which go on by themselves, what the agent is told, and that nothing is done twice. The
// second half cuts real runs of the scripted claude and starts the server again on the same database.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { afterLimit, cutNote, cutReasonOf, decide, limitResetAt, ResumeStore, resumePrompt, type CutFacts, type Interruption, type ResumeDeps } from "./resume.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MIN = 60_000;

describe("whether a run that was cut off goes on by itself", () => {
  const base: CutFacts = { reason: "restart", open: [], tools: 3, waitedForUser: false, hasSession: true, attempts: 0, cutAt: 1000, now: 2000, enabled: true, resetAt: null };
  const of = (f: Partial<CutFacts>) => decide({ ...base, ...f });

  it("does between two tools, and while one only reads", () => {
    assert.equal(of({}).state, "waiting");
    assert.equal(of({ open: [{ name: "Read", summary: "a.ts" }, { name: "Grep", summary: "x" }] }).state, "waiting");
  });
  it("does not when something may have been done, and says what", () => {
    const d = of({ open: [{ name: "Read", summary: "a.ts" }, { name: "Bash", summary: "git push" }] });
    assert.deepEqual([d.state, d.why, d.tool], ["offered", "tool", "git push"]);
    assert.equal(of({ open: [{ name: "mcp__mail__send", summary: "" }] }).tool, "mcp__mail__send", "an unknown tool counts as one that does something");
  });
  it("does not when the user had been asked, was away for long, has turned it off, or it keeps being cut", () => {
    assert.equal(of({ waitedForUser: true, open: [{ name: "Bash", summary: "rm x" }] }).why, "approval");
    assert.equal(of({ now: 1000 + 7 * 60 * MIN }).why, "old");
    assert.equal(of({ enabled: false }).why, "off");
    assert.equal(of({ attempts: 1 }).state, "waiting");
    assert.equal(of({ attempts: 2 }).why, "again");
  });
  it("does not without its session, unless it had done nothing yet", () => {
    assert.equal(of({ hasSession: false }).why, "no-session");
    assert.equal(of({ hasSession: false, tools: 0 }).state, "waiting");
  });
  it("waits for a limit to reset, and asks when nobody knows when that is", () => {
    const now = Date.parse("2026-12-24T00:00:00Z");
    const report = (five: number, week: number) => ({ claude: { status: "ok", fiveHour: { remainingPct: five, resetsAt: "2026-12-24T03:00:00Z" }, weekly: { remainingPct: week, resetsAt: "2026-12-27T00:00:00Z" } } }) as never;
    assert.equal(limitResetAt("claude", report(0, 40), now), Date.parse("2026-12-24T03:01:00Z"));
    assert.equal(limitResetAt("claude", report(0, 0), now), Date.parse("2026-12-27T00:01:00Z"), "the later of the two");
    assert.equal(limitResetAt("claude", report(50, 50), now), null);
    assert.equal(limitResetAt("codex", report(0, 0), now), null);
    assert.equal(of({ reason: "limit", resetAt: 9999 }).due_at, 9999);
    assert.deepEqual([of({ reason: "limit" }).state, of({ reason: "limit" }).why], ["waiting", "limit"], "to be looked up first");
    const far = of({ reason: "limit", resetAt: 2000 + 50 * 60 * MIN });
    assert.deepEqual([far.state, far.why, far.due_at], ["offered", "limit", 2000 + 50 * 60 * MIN], "a weekly limit is days away");
    assert.equal(afterLimit("claude", report(0, 40), now), Date.parse("2026-12-24T03:01:00Z"));
    assert.equal(afterLimit("claude", report(50, 50), now), now, "too many requests at once");
    assert.equal(afterLimit("codex", report(50, 50), now), null);
    assert.equal(afterLimit("claude", null, now), null);
  });
  it("tells the known ways to be cut from an error of its own", () => {
    for (const [text, want] of [
      ["API Error: Connection error.", "network"],
      ["getaddrinfo ENOTFOUND api.anthropic.com", "network"],
      ["API Error: 529 overloaded_error", "network"],
      ["Claude usage limit reached. Your limit will reset at 3am", "limit"],
      ["You've hit your limit", "limit"],
      ["claude exited with code 143", "exit"],
      ["AGY ACP 프로세스 종료됨 (code=0)", "exit"],
      ["429 Too Many Requests", "limit"],
      ["The model is at capacity, try later", "network"],
      ["Service temporarily unavailable", "network"],
      ["internetwork module missing", null],
      ["Invalid API key", null],
      ["Claude 실행 시간이 180분을 초과해 중단했습니다.", null],
      ["Prompt is too long", null],
    ] as const) assert.equal(cutReasonOf(text), want, text);
  });
  it("tells the agent what was under way and what it may not have read", () => {
    const text = resumePrompt({ reason: "restart", why: "tool", tool: "npm publish", unread: "" });
    assert.match(text, /다시 하지 마세요/);
    assert.match(text, /npm publish\n끝났는지 알 수 없습니다/);
    assert.doesNotMatch(text, /읽지 못했을/);
    assert.match(resumePrompt({ reason: "network", why: "", tool: "", unread: "이것도 해 줘" }), /이것도 해 줘$/);
    assert.match(resumePrompt({ reason: "restart", why: "approval", tool: "", unread: "" }), /허락을 받은 것이 아니니/);
    assert.equal(cutNote({ reason: "restart", tool: "", unread: "" }), "");
    assert.match(cutNote({ reason: "restart", tool: "npm publish", unread: "앞의 말" }), /npm publish[\s\S]*앞의 말[\s\S]*사용자의 새 메시지:/);
  });
});

describe("what is written down about cut runs", () => {
  const make = (over: Partial<ResumeDeps> = {}) => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY); INSERT INTO threads VALUES ('t')");
    const store = new ResumeStore(db);
    const went: string[] = [];
    const offered: Interruption[] = [];
    let now = 1_000_000;
    const deps: ResumeDeps = {
      enabled: () => true,
      thread: () => ({ hasSession: true, provider: "claude" }),
      isBusy: () => false,
      limits: () => null,
      freshLimits: async () => ({}) as never,
      start: (_id, prompt) => Boolean(went.push(prompt)),
      onChange: () => {},
      onOffered: (i) => void offered.push(i),
      alive: async () => false,
      now: () => now,
      ...over,
    };
    store.start(deps);
    clearInterval((store as unknown as { timer: NodeJS.Timeout }).timer);
    const run = (turnId: string, prompt = "") => store.begin({ turnId, threadId: "t", role: "primary", origin: "user", prompt });
    const bash = [{ id: "1", name: "Bash", summary: "git push", status: "running" as const }];
    return { store, went, offered, run, bash, pass: (ms: number) => (now += ms), deps };
  };
  const LOST = "API Error: Connection error.";

  it("keeps the command under way when a message sent into the run fails with it", () => {
    const { store, run, bash } = make();
    run("a", "일");
    store.note("a", bash);
    run("b", "덧붙인 말");
    assert.equal(store.failed("a", LOST)?.why, "tool");
    store.end("a");
    const i = store.failed("b", LOST)!;
    assert.deepEqual([i.state, i.why, i.tool, i.unread], ["offered", "tool", "git push", "덧붙인 말"]);
  });

  it("does not send a message twice that goes back to its queue", () => {
    const { store, run } = make();
    run("a", "하위 세션 보고");
    assert.equal(store.failed("a", LOST, { requeued: true })?.unread, "");
  });

  it("asks again when going on was cut before the agent read the warning, and not when it had", () => {
    for (const read of [false, true]) {
      const { store, run, bash } = make();
      run("a");
      store.note("a", bash);
      store.failed("a", LOST);
      store.end("a");
      assert.equal(store.resumeNow("t"), "ok");
      run("b");
      if (read) store.note("b", []);
      const i = store.failed("b", LOST)!;
      assert.deepEqual([i.state, i.tool], read ? ["waiting", ""] : ["offered", "git push"]);
    }
  });

  it("does not start a CLI again that never got going, and keeps what it was to go on with", () => {
    const { store, run, bash } = make();
    run("a", "일");
    assert.equal(store.failed("a", "claude exited with code 1"), null);
    store.note("a", bash);
    store.failed("a", LOST);
    store.end("a");
    store.resumeNow("t");
    run("b");
    const i = store.failed("b", "claude exited with code 1")!;
    assert.deepEqual([i.state, i.why, i.tool], ["offered", "tool", "git push"]);
  });

  it("asks when another provider had worked on it, and sends the request again when it had not", () => {
    const { store, run } = make();
    run("a", "요청");
    store.note("a", [{ id: "1", name: "Bash", summary: "npm test", status: "done" }]);
    assert.deepEqual([store.failed("a", LOST, { elsewhere: true })?.why, store.get("t")?.unread], ["no-session", "요청"]);
    store.forget("t");
    run("b", "요청");
    store.note("b", []);
    assert.deepEqual([store.failed("b", LOST, { elsewhere: true })?.state, store.get("t")?.unread], ["waiting", "요청"]);
  });

  it("looks the limit up, then waits, goes on or asks", async () => {
    const at = (h: number) => new Date(1_000_000 + h * 60 * MIN).toISOString();
    for (const [left, hours, state] of [[0, 3, "waiting"], [0, 60, "offered"], [80, 3, "running"], [null, 0, "offered"]] as const) {
      const { store, run, pass, offered } = make({
        freshLimits: async () => {
          if (left === null) throw new Error("no answer");
          return { claude: { status: "ok", fiveHour: { remainingPct: left, resetsAt: at(hours) }, weekly: null } } as never;
        },
      });
      run("a");
      store.note("a", []);
      store.failed("a", "Claude usage limit reached");
      pass(5000);
      await store.tick();
      assert.equal(store.get("t")?.state, state, `${left} ${hours}`);
      assert.equal(offered.length, state === "offered" ? 1 : 0);
      if (left === 0) assert.equal(store.get("t")?.due_at, Date.parse(at(hours)) + MIN);
    }
  });

  it("looks again after it waited for the old process: the session may be busy or the app about to be replaced", async () => {
    for (const change of ["busy", "hold", "closing"] as const) {
      let busy = false;
      const h = make({ isBusy: () => busy, alive: async () => {
        if (change === "busy") busy = true;
        if (change === "hold") h.store.hold = () => true;
        if (change === "closing") h.store.closing = true;
        return false;
      } });
      h.run("a");
      h.store.note("a", []);
      h.store.setPid("a", 42);
      const rows = h.store.progress("a")!;
      assert.equal(rows.pid, 42);
      h.store.start(h.deps);
      h.pass(5000);
      await h.store.tick();
      h.store.stop();
      assert.deepEqual([h.went.length, h.store.get("t")?.state], [0, "waiting"], change);
    }
  });

  it("does not count a stop for a new version as a failure", () => {
    const { store, run } = make();
    for (let n = 0; n < 5; n++) {
      run(`r${n}`);
      store.note(`r${n}`, []);
      store.paused([`r${n}`]);
      store.end(`r${n}`);
      const i = store.get("t")!;
      assert.equal(i.state, "waiting");
      (store as unknown as { go: (i: Interruption, n: number) => void }).go(i, i.attempts + 1);
    }
  });

  it("leaves nothing hanging when a run that was to go on ends without a word", () => {
    const { store, run, offered } = make();
    run("a");
    store.note("a", []);
    store.failed("a", LOST);
    store.resumeNow("t");
    store.settle("t", false);
    assert.deepEqual([store.get("t")?.state, offered.length], ["offered", 1]);
    store.resumeNow("t");
    store.settle("t", true);
    assert.equal(store.get("t"), null);
  });

  /** A process named like a CLI. `lost`: its parent is gone, as after a crash of the server. */
  const cli = (name = "claude") => Number(spawnSync("/bin/bash", ["-c", `(exec -a ${name} sleep 30) >/dev/null 2>&1 & echo $!`], { encoding: "utf8" }).stdout.trim());
  const there = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const cutWith = (pid: number, over: Partial<ResumeDeps> = {}) => {
    const h = make({ alive: async (p) => there(p), ...over });
    h.run("a", "일");
    h.store.note("a", h.bash);
    h.store.setPid("a", pid);
    h.store.start(h.deps);
    clearInterval((h.store as unknown as { timer: NodeJS.Timeout }).timer);
    return h;
  };

  it("lets a process that outlived the server end before the user's go-on starts another", async () => {
    const pid = cli();
    const { store, went, pass } = cutWith(pid);
    assert.equal(store.resumeNow("t"), "ok");
    await store.tick();
    assert.deepEqual([went.length, store.get("t")?.state, store.view("t")?.due_at], [0, "waiting", 0]);
    process.kill(pid, "SIGKILL");
    while (there(pid)) await sleep(20);
    pass(3000);
    await store.tick();
    assert.equal(went.length, 1);
    assert.match(went[0], /git push\n끝났는지 알 수 없습니다/);
  });

  it("ends it when the user wants something else, and no process that is not such a leftover", async () => {
    const [left, other] = [cli(), cli("editor")];
    for (const pid of [left, other, process.pid]) {
      const { store } = cutWith(pid);
      store.drop("t");
      await store.leftoverGone("t");
    }
    assert.deepEqual([there(left), there(other)], [false, true]);
    process.kill(other, "SIGKILL");
  });

  it("survives a note it cannot read", () => {
    const { store, run, deps } = make();
    run("a");
    store.note("a", []);
    (store as unknown as { db: DatabaseSync }).db.exec("UPDATE run_progress SET open_tools = '{'");
    store.start(deps);
    store.stop();
    assert.equal(store.get("t")?.why, "tool");
  });
});

describe("a server that ends in the middle of a run", { concurrency: false }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-resume-"));
  const log = path.join(root, "claude.log");
  let createApp: typeof import("./index.js").createApp;
  let updateSettings: typeof import("./settings.js").updateSettings;
  let killAll: () => void;
  type Bridge = ReturnType<typeof createApp> & { file: string };
  let b: Bridge;
  let seq = 0;

  before(async () => {
    process.env.CLAUDE_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-claude.mjs");
    process.env.BRIDGE_DATA_DIR = path.join(root, "data");
    process.env.BRIDGE_RESUME_DELAY_MS = "150";
    process.env.FAKE_CLAUDE_LOG = log;
    process.env.BRIDGE_HISTORY_INJECT = "off";
    ({ createApp } = await import("./index.js"));
    ({ updateSettings } = await import("./settings.js"));
    killAll = (await import("./adapters/proc.js")).killAllTrackedChildren;
  });
  after(async () => {
    end();
    await sleep(200);
    for (const k of ["CLAUDE_BIN", "BRIDGE_RESUME_DELAY_MS", "FAKE_CLAUDE_LOG"]) delete process.env[k];
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const start = (file = path.join(root, `t${++seq}.sqlite`)) => (b = Object.assign(createApp(file, null, 4173), { file }));
  const end = () => {
    b.leaveForNextStart();
    b.orchestrator.persistLiveTurns();
    b.orchestrator.abortAll();
    killAll();
    b.db.close();
  };
  /** Ends as the app does when it is quit or replaced, and starts the next one. */
  const restart = () => {
    const { file } = b;
    end();
    return start(file);
  };
  /** As if the power went: the next one gets the file as it was that moment. */
  const crash = () => {
    const file = path.join(root, `t${++seq}.sqlite`);
    const db = new DatabaseSync(b.file);
    db.exec(`VACUUM INTO '${file}'`);
    db.close();
    end();
    return start(file);
  };
  const session = (over: Record<string, unknown> = {}) => {
    const cwd = fs.mkdtempSync(path.join(root, "p-"));
    const project = b.db.createProject({ name: `p${seq}-${path.basename(cwd)}`, cwd, default_mode: "single", default_provider: "claude" });
    return b.db.createThread({ project_id: project.id, title: "일", mode: "single", primary_provider: "claude", primary_model: "sonnet", ...over }).id;
  };
  const H = { Host: "127.0.0.1:4173", "Content-Type": "application/json" };
  const call = async (method: string, url: string, body?: object) => (await b.app.request(url, { method, headers: H, ...(body ? { body: JSON.stringify(body) } : {}) })).json();
  const say = (id: string, prompt: string) => call("POST", `/api/threads/${id}/messages`, { prompt });
  const view = async (id: string) => (await call("GET", `/api/threads/${id}`)).interruption;
  const until = async (what: string, ok: () => boolean) => {
    for (let i = 0; i < 600; i++) {
      if (ok()) return;
      await sleep(20);
    }
    assert.fail(`timed out: ${what}`);
  };
  const tools = (id: string) => JSON.parse(b.orchestrator.getLiveTurnOverlay(b.orchestrator.getLiveTurnId(id) ?? "")?.tool_events_json ?? "[]") as Array<{ status: string }>;
  const atWork = (id: string) => until("a tool under way", () => tools(id).some((t) => t.status === "running"));
  const writing = (id: string) => until("the answer being written", () => Boolean(b.orchestrator.getLiveTurnOverlay(b.orchestrator.getLiveTurnId(id) ?? "")?.response));
  const done = (id: string, n: number) => until(`${n} finished answers`, () => !b.orchestrator.isRunning(id) && b.db.listTurns(id).filter((t) => t.role === "primary" && t.status === "done").length >= n);
  const resumed = (id: string) => b.db.listTurns(id).filter((t) => t.source_kind === "resume");
  const prompts = () => fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { sid: string; prompt: string });

  for (const [how, next] of [["is replaced", restart], ["loses power", crash]] as const) {
    it(`goes on by itself after the app ${how} between two tools, in the same session`, async () => {
      start();
      const id = session();
      await say(id, "보고서 [[tool:20]][[text:6000]]");
      await writing(id);
      const sid = b.db.getThread(id)!.primary_sid;
      next();
      assert.equal((await view(id)).state, "waiting");
      await done(id, 1);
      assert.equal(resumed(id).length, 1);
      const last = prompts().at(-1)!;
      assert.equal(last.sid, sid);
      assert.match(last.prompt, /^\[이어 하기\]/);
      assert.doesNotMatch(last.prompt, /보고서/, "it has read the message: not a second time");
      assert.equal(await view(id), null);
      await sleep(500);
      assert.equal(resumed(id).length, 1, "once");
      end();
    });

    it(`leaves it to the user when the app ${how} during a command`, async () => {
      start();
      const id = session();
      await say(id, "배포 [[tool:30]][[tool:6000]]");
      await until("the second tool", () => tools(id).length === 2 && tools(id)[1].status === "running");
      next();
      const v = await view(id);
      assert.deepEqual([v.state, v.why, v.tool], ["offered", "tool", "Bash: sleep 6000"]);
      assert.match(b.db.listTurns(id).find((t) => t.role === "primary")!.tool_events_json, /sleep 30"/, "what was done before is still shown");
      await sleep(600);
      assert.equal(resumed(id).length, 0, "not by itself");
      assert.equal((await call("POST", `/api/threads/${id}/resume`)).ok, true);
      await done(id, 1);
      assert.match(prompts().at(-1)!.prompt, /sleep 6000\n끝났는지 알 수 없습니다/);
      assert.match((await call("POST", `/api/threads/${id}/resume`)).error, /없습니다/);
      end();
    });
  }

  it("sends a message along that the agent had not read", async () => {
    start();
    process.env.FAKE_CLAUDE_BOOT_MS = "3000";
    const id = session();
    await say(id, "방금 보낸 말");
    await until("the run", () => b.orchestrator.isRunning(id) && Boolean(b.orchestrator.getLiveTurnId(id)));
    delete process.env.FAKE_CLAUDE_BOOT_MS;
    restart();
    await done(id, 1);
    assert.match(prompts().at(-1)!.prompt, /방금 보낸 말/);
    end();
  });

  it("does not go on with what the user stopped, answers to an open question by itself, or an archived session", async () => {
    start();
    const [stopped, asking, archived] = [session(), session(), session()];
    await Promise.all([say(stopped, "하나 [[text:6000]]"), say(asking, "둘 [[ask]]"), say(archived, "셋 [[text:6000]]")]);
    await Promise.all([writing(stopped), writing(archived), until("the question", () => b.orchestrator.hasPendingPermission(asking))]);
    await call("POST", `/api/threads/${stopped}/abort`);
    b.db.updateThread(archived, { archived: 1 });
    crash();
    assert.equal(await view(stopped), null);
    assert.equal(await view(archived), null);
    assert.deepEqual([(await view(asking)).state, (await view(asking)).why], ["offered", "approval"]);
    await sleep(600);
    assert.deepEqual([stopped, asking, archived].map((id) => resumed(id).length), [0, 0, 0]);
    assert.equal((await call("DELETE", `/api/threads/${asking}/resume`)).ok, true);
    assert.equal(await view(asking), null);
    end();
  });

  it("gives way to the user, and lets nobody else's message go before the user has decided", async () => {
    start();
    updateSettings({ runs: { autoResume: false } });
    const other = session();
    const [mine, theirs] = [session(), session()];
    await Promise.all([say(mine, "하나 [[text:6000]]"), say(theirs, "둘 [[text:6000]]")]);
    await Promise.all([writing(mine), writing(theirs)]);
    restart();
    assert.equal((await view(mine)).why, "off");
    await say(mine, "그만두고 이걸 해 줘");
    await done(mine, 1);
    assert.doesNotMatch(prompts().find((p) => p.prompt.includes("이걸 해 줘"))!.prompt, /이어 하기/);
    assert.equal((await call("POST", `/api/threads/${theirs}/messages`, { prompt: "상태 알려 줘", sourceThreadId: other })).queued, true);
    b.orchestrator.parentReports.enqueue({ key: "k0", parentThreadId: theirs, childThreadId: other, childTitle: "하위", status: "done", text: "하위가 끝났습니다", createdAt: new Date().toISOString() });
    await sleep(400);
    assert.equal((await view(theirs)).why, "off");
    assert.equal(b.orchestrator.isRunning(theirs), false);
    await call("POST", `/api/threads/${theirs}/resume`);
    await done(theirs, 3);
    assert.match(prompts().find((p) => p.prompt.includes("상태 알려 줘"))!.prompt, /상태 알려 줘/);
    assert.ok(prompts().some((p) => p.prompt.includes("하위가 끝났습니다")));
    assert.deepEqual([await view(mine), await view(theirs)], [null, null]);
    updateSettings({ runs: { autoResume: true } });
    end();
  });

  it("does not go on in a conversation that was cleared, and tells the parent and the queue", async () => {
    start();
    const top = session();
    const id = session({ parent_thread_id: top });
    await say(id, "보고서 [[text:6000]]");
    await writing(id);
    process.env.BRIDGE_RESUME_DELAY_MS = "1500";
    restart();
    process.env.BRIDGE_RESUME_DELAY_MS = "150";
    assert.equal((await view(id)).state, "waiting");
    await call("POST", `/api/threads/${id}/reset-session`, { role: "both" });
    assert.equal(await view(id), null);
    await until("the report", () => b.db.listTurns(top).some((t) => t.source_kind === "child_report" && t.prompt.includes("이어 가지 않기로")));
    await sleep(1800);
    assert.equal(resumed(id).length, 0);
    end();
  });

  it("tells the agent of the command under way when the user writes something else", async () => {
    start();
    const id = session();
    await say(id, "배포 [[tool:6000]]");
    await atWork(id);
    crash();
    await say(id, "됐는지 봐 줘");
    await done(id, 1);
    assert.match(prompts().find((p) => p.prompt.includes("됐는지 봐 줘"))!.prompt, /sleep 6000[\s\S]*사용자의 새 메시지:\s+됐는지 봐 줘/);
    end();
  });

  it("does not lose a message when the app dies before its run has a turn", async () => {
    start();
    const id = session();
    b.orchestrator["prepareRunCwd"] = () => new Promise(() => {});
    await say(id, "폴더를 만드는 사이");
    crash();
    await done(id, 1);
    assert.match(prompts().at(-1)!.prompt, /폴더를 만드는 사이/);
    end();
  });

  it("tries twice in a row after errors of the connection, then asks; the parent hears of it only then", async () => {
    start();
    const top = session();
    const id = session({ parent_thread_id: top });
    // Every answer of this one is "API Error: 500", also to Bridge's own message: the words stay in its session.
    const real = b.orchestrator.resumeRun.bind(b.orchestrator);
    b.orchestrator.resumeRun = (t, p, i) => real(t, `${p} [[fail]]`, i);
    updateSettings({ models: { autoFallback: false } });
    await say(id, "내려받기 [[tool:20]][[fail]]");
    await until("the end", () => b.db.resume.get(id)?.state === "offered");
    assert.equal(resumed(id).length, 2);
    assert.equal((await view(id)).why, "again");
    await until("the report", () => b.db.listTurns(top).some((t) => t.source_kind === "child_report"));
    await sleep(300);
    assert.equal(b.db.listTurns(top).filter((t) => t.source_kind === "child_report").length, 1);
    updateSettings({ models: { autoFallback: true } });
    end();
  });

  it("stops runs between two tools when the app waits to be replaced, and keeps what is sent meanwhile", async () => {
    start();
    const [busy, idle] = [session(), session()];
    await say(busy, "긴 일 [[tool:900]][[text:6000]]");
    await atWork(busy);
    b.orchestrator.startPause();
    await sleep(400);
    assert.equal(b.orchestrator.isRunning(busy), true, "not during the command");
    assert.equal((await say(idle, "그 사이에 온 말")).queued, true);
    await until("the pause", () => !b.orchestrator.isRunning(busy));
    assert.deepEqual([b.db.resume.get(busy)?.state, b.db.resume.get(busy)?.tool], ["waiting", ""]);
    restart();
    await done(idle, 1);
    await done(busy, 1);
    assert.equal(resumed(busy).length, 1);
    end();
  });

  it("lets commands that follow each other at once run, and never stops in one", async () => {
    start();
    const id = session();
    await say(id, "잇달아 [[tool:200]][[tool:200]][[tool:200]]");
    await atWork(id);
    b.orchestrator.startPause();
    await done(id, 1);
    assert.equal(b.db.resume.get(id), null);
    end();
  });

  it("goes on in the same app when nobody replaces it", async () => {
    start();
    const id = session();
    await say(id, "글 [[tool:300]][[text:6000]]");
    await atWork(id);
    b.orchestrator.startPause();
    await until("the pause", () => !b.orchestrator.isRunning(id));
    await sleep(400);
    assert.equal(resumed(id).length, 0, "not while it waits");
    b.orchestrator.stopPause();
    await done(id, 1);
    assert.equal(resumed(id).length, 1);
    end();
  });

  it("does not start a second CLI while the first one is still there", async () => {
    start();
    const id = session();
    await say(id, "글 [[text:6000]]");
    await writing(id);
    crash();
    let alive = true;
    const deps = (b.db.resume as unknown as { deps: { alive: () => Promise<boolean> } }).deps;
    deps.alive = async () => alive;
    await sleep(500);
    assert.equal(resumed(id).length, 0);
    alive = false;
    await done(id, 1);
    end();
  });

  it("hands undelivered reports to the next start", async () => {
    start();
    const top = session();
    const child = session({ parent_thread_id: top });
    b.orchestrator.startPause();
    b.orchestrator.parentReports.enqueue({ key: "k1", parentThreadId: top, childThreadId: child, childTitle: "하위", status: "done", text: "다 했습니다", createdAt: new Date().toISOString() });
    restart();
    await until("the report", () => b.db.listTurns(top).some((t) => t.source_kind === "child_report" && t.prompt.includes("다 했습니다")));
    end();
  });

  it("hands them on also when the app dies, and none twice", async () => {
    start();
    const top = session();
    const child = session({ parent_thread_id: top });
    const report = (key: string, text: string) => b.orchestrator.parentReports.enqueue({ key, parentThreadId: top, childThreadId: child, childTitle: "하위", status: "done", text, createdAt: new Date().toISOString() });
    report("k1", "첫 보고");
    await done(top, 1);
    b.orchestrator.startPause();
    report("k2", "둘째 보고");
    crash();
    await done(top, 2);
    await sleep(300);
    // What the agent read: the first CLI is still ending when the second server starts in this same process.
    const got = prompts().map((p) => p.prompt);
    assert.deepEqual(["첫 보고", "둘째 보고"].map((w) => got.filter((p) => p.includes(w)).length), [1, 1]);
  });

  it("sends what was written during the pause, not what the user had left waiting before", async () => {
    start();
    const id = session();
    await say(id, "글 [[text:6000]]");
    await writing(id);
    b.db.insertQueuedMessage({ id: "old", thread_id: id, prompt: "묵은 말", target: "primary", attachments_json: "[]", auto_verify: null, source: "user", source_thread_id: null, created_at: new Date(Date.now() - 60_000).toISOString() });
    await call("POST", `/api/threads/${id}/abort`);
    await until("the stop", () => !b.orchestrator.isRunning(id));
    b.orchestrator.startPause();
    await say(id, "새 말");
    restart();
    await until("the new message", () => b.db.listTurns(id).some((t) => t.role === "user" && t.prompt === "새 말"));
    assert.equal(b.db.listTurns(id).filter((t) => t.role === "user")[1].prompt, "새 말");
  });
});
