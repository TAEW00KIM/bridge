// What a session has scheduled for itself runs although its process was closed, once, and what could not run is told.
// Played with the scripted claude, whose schedules behave as recorded from the real one (2.1.356).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

process.env.BRIDGE_CRON_LEAD_MS = "600";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a session whose process was closed", { concurrency: false }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-crons-"));
  const dir = path.join(root, "crons");
  let createApp: typeof import("./index.js").createApp;
  let updateSettings: typeof import("./settings.js").updateSettings;
  let killAll: () => void;
  let agents: () => Map<number, string | null>;
  let b: ReturnType<typeof createApp>;
  const file = path.join(root, "t.sqlite");

  before(async () => {
    fs.mkdirSync(dir);
    process.env.CLAUDE_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-claude.mjs");
    process.env.BRIDGE_DATA_DIR = path.join(root, "data");
    process.env.FAKE_CLAUDE_CRONS = dir;
    process.env.FAKE_CLAUDE_LOG = path.join(root, "claude.log");
    process.env.BRIDGE_HISTORY_INJECT = "off";
    ({ createApp } = await import("./index.js"));
    ({ updateSettings } = await import("./settings.js"));
    ({ killAllTrackedChildren: killAll, runningAgents: agents } = await import("./adapters/proc.js"));
    // Closed as soon as a turn ends, instead of after 20 minutes.
    start();
    updateSettings({ runs: { warmClaudeWorkers: 0, autoResume: false } });
  });
  after(async () => {
    end();
    await sleep(200);
    for (const k of ["CLAUDE_BIN", "FAKE_CLAUDE_CRONS", "FAKE_CLAUDE_LOG"]) delete process.env[k];
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const start = () => (b = createApp(file, null, 4173));
  const end = () => {
    b.leaveForNextStart();
    b.orchestrator.persistLiveTurns();
    b.orchestrator.abortAll();
    killAll();
    b.db.close();
  };
  let seq = 0;
  const session = (over: Record<string, unknown> = {}) => {
    const cwd = fs.mkdtempSync(path.join(root, "p-"));
    const project = b.db.createProject({ name: `p${++seq}`, cwd, default_mode: "single", default_provider: "claude" });
    return b.db.createThread({ project_id: project.id, title: "일", mode: "single", primary_provider: "claude", primary_model: "sonnet", ...over }).id;
  };
  const H = { Host: "127.0.0.1:4173", "Content-Type": "application/json" };
  const call = async (method: string, url: string, body?: object) => (await b.app.request(url, { method, headers: H, ...(body ? { body: JSON.stringify(body) } : {}) })).json();
  const say = (id: string, prompt: string) => call("POST", `/api/threads/${id}/messages`, { prompt });
  const until = async (what: string, ok: () => boolean) => {
    for (let i = 0; i < 400; i++) {
      if (ok()) return;
      await sleep(20);
    }
    assert.fail(`timed out: ${what}`);
  };
  const open = (id: string) => [...agents()].filter(([, t]) => t === id).map(([pid]) => pid);
  const answers = (id: string) => b.db.listTurns(id).filter((t) => t.role === "primary" && t.status === "done");
  const notes = (id: string) => b.db.listTurns(id).filter((t) => t.role === "system" && t.prompt === "/schedule").map((t) => t.response);
  const fired = (id: string) => {
    const sid = b.db.getThread(id)!.primary_sid;
    const log = path.join(dir, "fired.log");
    // The last piece has no line end yet while the agent still writes it.
    return (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").slice(0, -1).map((l) => JSON.parse(l) as { sid: string; pid: number; prompt: string; args: string[] }) : []).filter((f) => f.sid === sid);
  };
  const closed = (id: string) => until("the process to be closed", () => answers(id).length > 0 && open(id).length === 0);

  describe("while the app runs", { concurrency: true }, () => {
    it("runs its one-time job at the time, once, with its own permission mode", async () => {
      const id = session({ claude_perm_mode: "plan" });
      await say(id, "[[once:3000]]");
      await closed(id);
      const at = Date.now();
      assert.equal(fired(id).length, 0);
      await until("the job", () => answers(id).length === 2);
      assert.ok(Date.now() - at > 500, "it had been closed in between");
      const turn = answers(id)[1];
      assert.deepEqual([turn.prompt, turn.response], ["[예약] 할 일 once", "했습니다: 할 일 once"]);
      const { args } = fired(id)[0];
      assert.equal(args[args.indexOf("--permission-mode") + 1], "plan");
      await closed(id);
      await sleep(900);
      assert.equal(fired(id).length, 1);
      assert.deepEqual([notes(id), open(id)], [[], []]);
    });

    it("runs a recurring job every time and no time twice", async () => {
      const id = session();
      await say(id, "[[every:2000]]");
      await until("three runs", () => fired(id).length === 3);
      await closed(id);
      assert.equal(answers(id).length, 4);
      b.db.updateThread(id, { archived: 1 });
    });

    it("runs a job that came due during a long answer as soon as that is over", async () => {
      const id = session();
      await say(id, "[[once:300]] [[tool:1200]]");
      await until("both", () => answers(id).length === 2);
      assert.deepEqual([answers(id)[1].prompt, fired(id).length, notes(id)], ["[예약] 걸어 둔 일", 1, []]);
      await say(id, "[[once:3000]]");
      await until("the list", () => b.db.crons.jobs(id).length === 1);
      await say(id, "[[tool:3400]]");
      await until("the next two", () => answers(id).length === 5);
      assert.deepEqual([answers(id)[4].prompt, fired(id).length, notes(id)], ["[예약] 할 일 once", 2, []]);
    });

    it("keeps the process for a wake-up, which would not come back", async () => {
      const id = session();
      await say(id, "[[wakeup:2500]]");
      await until("the wake-up", () => answers(id).length === 2);
      assert.equal(new Set(b.db.listTurns(id).map((t) => t.prompt)).has("[예약] 할 일 wakeup"), true);
      await closed(id);
    });

    it("uses the open process for a message that comes just before the job", async () => {
      const id = session();
      await say(id, "[[once:2500]]");
      await closed(id);
      await until("the process", () => open(id).length === 1);
      const [pid] = open(id);
      await say(id, "잠깐만");
      await until("both", () => answers(id).length === 3);
      assert.deepEqual([fired(id).length, fired(id)[0].pid], [1, pid]);
    });

    it("stops a job the CLI starts although it may not, before anything is done", async () => {
      const id = session();
      await say(id, "[[wakeup:1500]]");
      await until("the answer", () => answers(id).length === 1);
      const { mayFire } = b.db.crons;
      b.db.crons.mayFire = function (threadId, sessionId, last) {
        return threadId !== id && mayFire.call(this, threadId, sessionId, last);
      };
      await sleep(2000);
      b.db.crons.mayFire = mayFire;
      assert.deepEqual([fired(id).length, answers(id).length], [0, 1]);
      await say(id, "계속");
      await until("the next message", () => answers(id).length === 2);
    });
  });

  // The run before it is still being wound up, and the CLI, asked for its jobs at the end of that run, no longer lists it.
  it("does not call a job missed that has started and waits for the run before it", async () => {
    const id = session();
    const { deps } = b.db.crons as unknown as { deps: import("./session-crons.js").CronDeps };
    const { isBusy } = deps;
    const { mayFire } = b.db.crons;
    let asked = 0;
    b.db.crons.mayFire = function (threadId, sessionId, last) {
      asked++;
      return mayFire.call(this, threadId, sessionId, last);
    };
    // Long enough for the CLI's list to come in between.
    deps.isBusy = (tid) => isBusy(tid) || (tid === id && asked > 0 && asked < 20);
    await say(id, "[[once:3000]]");
    await until("the list", () => b.db.crons.jobs(id).length === 1);
    await say(id, "[[tool:3400]]");
    await until("the answer and the job", () => answers(id).length === 3);
    Object.assign(deps, { isBusy });
    b.db.crons.mayFire = mayFire;
    await sleep(500);
    assert.deepEqual([answers(id)[2].prompt, fired(id).length, notes(id)], ["[예약] 할 일 once", 1, []]);
  });

  it("does not give up a job because this Mac stood still for a second", async () => {
    const id = session();
    const { mayFire } = b.db.crons;
    let asked = 0;
    b.db.crons.mayFire = function (threadId, sessionId, last) {
      if (threadId !== id) return mayFire.call(this, threadId, sessionId, last);
      if (++asked === 1) for (const end = Date.now() + 1_200; Date.now() < end; );
      // Wound up a moment after it goes on.
      return asked < 4 ? (last ? false : "wait") : mayFire.call(this, threadId, sessionId, last);
    };
    await say(id, "[[once:300]] [[tool:600]]");
    await until("both", () => answers(id).length === 2);
    b.db.crons.mayFire = mayFire;
    assert.equal(fired(id).length, 1);
  });

  it("shows a job that starts in the process a compaction has opened, and does not call it missed", async () => {
    const id = session();
    await say(id, "[[once:2500]]");
    await closed(id);
    // The process stays after the compaction, as it does for 20 minutes in the app.
    updateSettings({ runs: { warmClaudeWorkers: 4 } });
    try {
      await call("POST", `/api/threads/${id}/compact`);
      await until("the job", () => fired(id).length === 1);
      await until("its turn", () => answers(id).some((t) => t.prompt === "[예약] 할 일 once"));
    } finally {
      updateSettings({ runs: { warmClaudeWorkers: 0 } });
    }
    await sleep(500);
    assert.deepEqual([fired(id).length, notes(id)], [1, []]);
  });

  it("asks again for the jobs when a busy Mac does not answer in time", async () => {
    process.env.FAKE_CLAUDE_MUTE_LIST = "1";
    const id = session();
    try {
      await say(id, "[[once:60000]]");
      await until("the list", () => b.db.crons.jobs(id).length === 1);
    } finally {
      delete process.env.FAKE_CLAUDE_MUTE_LIST;
      b.db.updateThread(id, { archived: 1 });
    }
  });

  it("runs it after the app was started again, and shows the time until then", async () => {
    const id = session();
    await say(id, "[[once:3000]]");
    await closed(id);
    end();
    start();
    const row = (await call("GET", "/api/threads")).threads.find((t: { id: string }) => t.id === id);
    assert.ok(Date.parse(row.nextScheduleAt) > Date.now());
    await until("the job", () => answers(id).length === 2);
    await sleep(500);
    assert.deepEqual([fired(id).length, notes(id)], [1, []]);
  });

  it("does not run what came due while the app was off, and tells the user and the agent", async () => {
    const id = session();
    await say(id, "[[once:2000]] [[every:2100]]");
    await closed(id);
    end();
    await sleep(2300);
    start();
    await until("the note", () => notes(id).length === 1);
    assert.match(notes(id)[0], /^예약 2건을 실행하지 않았습니다\. 그 시각에 Bridge가 꺼져 있었습니다\.\n.*할 일 once\n.*\(반복\) 할 일 every\n/);
    await until("the recurring one to go on", () => fired(id).length > 0);
    assert.equal(fired(id)[0].prompt, "할 일 every");
    await until("rest", () => !b.orchestrator.isRunning(id));
    await say(id, "안녕");
    await until("the message", () => fs.readFileSync(process.env.FAKE_CLAUDE_LOG!, "utf8").includes("안녕"));
    const told = JSON.parse(fs.readFileSync(process.env.FAKE_CLAUDE_LOG!, "utf8").trim().split("\n").at(-1)!) as { prompt: string };
    assert.match(told.prompt, /^\[Bridge 안내\][\s\S]*할 일 once[\s\S]*\n\n안녕$/);
    assert.equal(b.db.listTurns(id).find((t) => t.role === "user" && t.prompt.includes("안녕"))!.prompt, "안녕", "the user sees their own words");
    b.db.updateThread(id, { archived: 1 });
  });

  it("does not open a session that was stopped, archived, cut, or that waits for an approval", async () => {
    const [stopped, archived, cut, asking] = [session(), session(), session(), session()];
    await Promise.all([say(stopped, "[[once:4000]]"), say(archived, "[[once:4000]]"), say(cut, "[[once:4000]]"), say(asking, "[[once:4000]]")]);
    await Promise.all([stopped, archived, cut, asking].map(closed));
    b.db.updateThread(archived, { archived: 1 });
    await Promise.all([say(stopped, "[[tool:9000]]"), say(cut, "[[tool:9000]]"), say(asking, "[[ask]]")]);
    await until("all at work", () => [stopped, cut].every((id) => b.orchestrator.getLiveTurnId(id)) && b.orchestrator.hasPendingPermission(asking));
    await sleep(300);
    await call("POST", `/api/threads/${stopped}/abort`);
    end();
    start();
    assert.ok(b.db.resume.isOpen(cut) && b.db.resume.isOpen(asking));
    await until("the notes", () => [stopped, cut, asking].every((id) => notes(id).length === 1));
    await sleep(300);
    assert.deepEqual([stopped, archived, cut, asking].map((id) => [fired(id).length, open(id).length]), [[0, 0], [0, 0], [0, 0], [0, 0]]);
    assert.match(notes(stopped)[0], /멈춰 둔/);
    assert.match(notes(cut)[0], /끊긴 작업/);
    assert.deepEqual(notes(archived), []);
  });

  it("works as before with a CLI that does not list its jobs", async () => {
    process.env.FAKE_CLAUDE_OLD = "1";
    const id = session();
    await say(id, "[[once:1500]]");
    await closed(id);
    delete process.env.FAKE_CLAUDE_OLD;
    assert.deepEqual(b.db.crons.jobs(id), []);
  });
});
