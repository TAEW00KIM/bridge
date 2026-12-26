import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { killAllTrackedChildren } from "./adapters/proc.js";
import { createApp } from "./index.js";
import { asDays, readOutcome, readScheduleOptions, scheduleDue } from "./schedule-due.js";
import { ScheduleRunner, systemProbes } from "./schedule-runner.js";
import type { BotRecord, ScheduleRecord } from "./types.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-schedules-"));
const log = path.join(root, "prompts.jsonl");
const saved = Object.fromEntries(["BRIDGE_DATA_DIR", "CLAUDE_BIN", "FAKE_CLAUDE_COMMANDS", "BRIDGE_HISTORY_INJECT", "FAKE_CLAUDE_LOG"].map((k) => [k, process.env[k]]));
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
const waitFor = async (cond: () => boolean, label: string, ms = 10_000) => {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
};

// 2026-06-10 is a Wednesday.
const at = (day: number, h: number, m = 0) => new Date(2026, 5, day, h, m);
const sched = (over: Partial<ScheduleRecord>) =>
  ({ daily_time: null, interval_minutes: 10, days: null, window_start: null, window_end: null, last_run_at: null, enabled_at: at(1, 0).toISOString(), created_at: at(1, 0).toISOString(), ...over }) as ScheduleRecord;

describe("when a schedule is due", () => {
  it("keeps to its weekdays, Sunday being 7", () => {
    const s = sched({ daily_time: "09:00", days: "1,2,3,4,5" });
    assert.equal(scheduleDue(s, at(10, 9, 1)).due, true);
    assert.equal(scheduleDue(s, at(13, 9, 1)).due, false, "Saturday");
    assert.equal(scheduleDue(sched({ days: "7" }), at(14, 9)).due, true, "Sunday");
    assert.equal(scheduleDue(sched({ days: "7" }), at(15, 9)).due, false, "Monday");
  });

  it("keeps an interval inside its hours, also past midnight", () => {
    const s = sched({ window_start: "08:00", window_end: "21:00" });
    assert.deepEqual([7, 8, 20, 21].map((h) => scheduleDue(s, at(10, h)).due), [false, true, true, false]);
    const night = sched({ window_start: "22:00", window_end: "06:00" });
    assert.deepEqual([21, 22, 3, 6].map((h) => scheduleDue(night, at(10, h)).due), [false, true, true, false]);
    assert.equal(scheduleDue({ ...s, last_run_at: at(10, 9, 0).toISOString() }, at(10, 9, 9)).due, false);
    assert.equal(scheduleDue({ ...s, last_run_at: at(10, 9, 0).toISOString() }, at(10, 9, 10)).due, true);
  });

  it("reads options from outside without trusting them", () => {
    assert.equal(asDays("5,1,1,9,x"), "1,5");
    assert.equal(asDays([1, 2, 3, 4, 5, 6, 7]), null);
    assert.deepEqual(readScheduleOptions({ window_start: "8:00", window_end: "25:00", conditions: "active,rm -rf /", place: "elsewhere" }), { window_start: null, window_end: null, conditions: "active", place: null });
    assert.deepEqual(readScheduleOptions({ prompt: "x" }), {}, "what was not sent stays as it is");
  });

  it("tells a quiet check and a failure from an answer", () => {
    assert.equal(readOutcome("[없음] 새 커밋이 없습니다.").result, "quiet");
    assert.deepEqual(readOutcome("[실패] 채널을 읽지 못했습니다.\n자세히"), { result: "failed", note: "채널을 읽지 못했습니다." });
    assert.equal(readOutcome("어제 오류는 [없음]").result, "ok");
  });
});

let seq = 0;
async function setup() {
  const name = `case-${++seq}`;
  const made = createApp(path.join(root, `${name}.sqlite`));
  const { app, db, orchestrator } = made;
  const cwd = path.join(root, name);
  fs.mkdirSync(cwd, { recursive: true });
  const project = db.createProject({ name: "alpha", cwd, group_name: "개발", default_mode: "single", default_provider: "claude" });
  const call = async <T = Record<string, any>>(method: string, url: string, body?: unknown) => {
    const res = await app.request(url, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as T };
  };
  const { body } = await call<{ bot: BotRecord; thread: { id: string } }>("POST", "/api/bots", { name: "점검", role: "살핀다.", project_id: project.id, provider: "claude", model: "sonnet" });
  const notices: Array<{ event: string; title: string; body: string }> = [];
  orchestrator.subscribeGlobal((ev) => {
    const n = (ev as unknown as { type: string; notification?: { event: string; title: string; body: string } }).notification;
    if (ev.type === "notify" && n) notices.push(n);
  });
  const probes = { idle: 0 as number | null, head: "a1" as string | null };
  // The app's own runner, looking at made-up probes.
  (made.schedules as unknown as { probes: unknown }).probes = { idleMs: async () => probes.idle, commit: async () => probes.head };
  const add = async (over: Record<string, unknown>) => (await call<{ schedule: ScheduleRecord }>("POST", "/api/schedules", { bot_id: body.bot.id, name: "확인", interval_minutes: 5, ...over })).body.schedule;
  const conversations = () => db.listThreads().filter((t) => t.bot_id === body.bot.id);
  const settled = async () => {
    let quiet = 0;
    await waitFor(() => (quiet = orchestrator.getActiveThreadIds().length === 0 ? quiet + 1 : 0) >= 3, "runs finished");
  };
  let clock = Date.now();
  /** One look at the clock, an hour later each time. */
  const tick = async () => {
    await made.schedules.tick(new Date((clock += 3_600_000)));
    await settled();
  };
  return { ...made, bot: body.bot, home: body.thread.id, call, add, notices, probes, conversations, tick, settled, runs: (id: string) => db.listTurns(id).filter((t) => t.role === "primary") };
}

describe("running schedules", () => {
  it("runs in the main conversation, says how to answer, and tells about a failure once until it works again", async () => {
    const s = await setup();
    try {
      const job = await s.add({ prompt: "답하기: [실패] 채널을 읽지 못했습니다." });
      await s.tick();
      assert.equal(s.runs(s.home).length, 1);
      assert.equal(s.db.listTurns(s.home)[0].prompt, "[예약 작업: 확인]\n답하기: [실패] 채널을 읽지 못했습니다.");
      assert.match(fs.readFileSync(log, "utf8"), /첫 줄을 \[없음\]으로/, "the bot is told how to answer");
      const after = s.db.getSchedule(job.id)!;
      assert.equal(after.last_result, "failed");
      assert.equal(after.last_note, "채널을 읽지 못했습니다.");
      await s.tick();
      assert.equal(s.runs(s.home).length, 2, "it keeps trying");
      assert.deepEqual(s.notices.map((n) => n.title), ["예약 실패 (확인)"], "one notice, and no 'done' for a failed job");

      s.db.updateSchedule(job.id, { prompt: "답하기: 문제 없습니다" });
      await s.tick();
      assert.equal(s.db.getSchedule(job.id)!.last_result, "ok");
      assert.equal(s.db.getSchedule(job.id)!.last_note, null);
      s.db.updateSchedule(job.id, { prompt: "답하기: [실패] 또 못 읽음" });
      await s.tick();
      assert.equal(s.notices.filter((n) => n.title.startsWith("예약 실패")).length, 2, "a new failure is news again");
    } finally {
      s.db.close();
    }
  });

  it("stays silent when there is nothing new, and puts such a conversation away", async () => {
    const s = await setup();
    try {
      const job = await s.add({ prompt: "답하기: [없음]", place: "fresh" });
      await s.tick();
      await s.tick();
      assert.equal(s.db.getSchedule(job.id)!.last_result, "quiet");
      assert.deepEqual(s.notices, []);
      const mine = s.conversations().filter((t) => t.id !== s.home);
      assert.equal(mine.length, 2);
      assert.ok(mine.every((t) => t.archived), "nothing to read there");
      s.db.updateSchedule(job.id, { prompt: "답하기: 오류 한 건" });
      await s.tick();
      assert.equal(s.conversations().filter((t) => t.id !== s.home && !t.archived).length, 1);
      assert.equal(s.runs(s.home).length, 0, "the main conversation did not grow");
      assert.equal(s.db.getBot(s.bot.id)!.home_thread_id, s.home);
      assert.equal(s.notices.length, 1);
    } finally {
      s.db.close();
    }
  });

  it("waits until the Mac is used, and runs without the signal rather than never", async () => {
    const s = await setup();
    try {
      await s.add({ prompt: "답하기: 했습니다", conditions: "active" });
      s.probes.idle = 30 * 60_000;
      await s.tick();
      assert.equal(s.runs(s.home).length, 0);
      s.probes.idle = 5_000;
      await s.tick();
      assert.equal(s.runs(s.home).length, 1);
      s.probes.idle = null;
      await s.tick();
      assert.equal(s.runs(s.home).length, 2);
    } finally {
      s.db.close();
    }
  });

  it("runs only for new commits, and says so when it cannot tell", async () => {
    const s = await setup();
    try {
      const job = await s.add({ prompt: "답하기: 봤습니다", conditions: ["commits"] });
      await s.tick();
      await s.tick();
      assert.equal(s.runs(s.home).length, 1, "same commit");
      s.probes.head = "b2";
      await s.tick();
      assert.equal(s.runs(s.home).length, 2);
      s.probes.head = null;
      await s.tick();
      await s.tick();
      assert.equal(s.runs(s.home).length, 2);
      assert.equal(s.db.getSchedule(job.id)!.last_result, "failed");
      assert.equal(s.notices.filter((n) => n.title.startsWith("예약 실패")).length, 1);
    } finally {
      s.db.close();
    }
  });

  it("does not start twice, and keeps the bot's own talk going first", async () => {
    const s = await setup();
    try {
      const job = await s.add({ prompt: "답하기: 했습니다" });
      const first = await s.schedules.run(job.id);
      assert.deepEqual(await s.schedules.run(job.id), { skipped: true, reason: "already_running", threadId: (first as { threadId: string }).threadId });
      await s.settled();
      assert.equal(s.runs(s.home).length, 1);
    } finally {
      s.db.close();
    }
  });

  it("falls back to the main conversation when the messenger has none, and says why", async () => {
    const s = await setup();
    try {
      const job = await s.add({ prompt: "답하기: 했습니다", place: "telegram" });
      await s.tick();
      assert.equal(s.runs(s.home).length, 1);
      assert.match(s.db.getSchedule(job.id)!.last_note!, /텔레그램이 연결되어 있지 않아.*봇 설정에서 연결/);
      await waitFor(() => !s.orchestrator.isRunning(s.home), "first run");
      s.db.telegramLinks.add({ botId: s.bot.id, token: `12345678:${"x".repeat(35)}`, allowedUsers: [], allowCompany: false, claudePermMode: "auto" });
      await s.call("POST", `/api/schedules/${job.id}/run`);
      assert.equal(s.runs(s.home).length, 2);
      assert.match(s.db.getSchedule(job.id)!.last_note!, /텔레그램에서 먼저 말을 걸어/);
      await s.settled();
    } finally {
      s.db.close();
    }
  });

  it("starts from the time it is retimed, not from an earlier one that day", async () => {
    const s = await setup();
    try {
      const job = await s.add({ prompt: "x", daily_time: "00:01" });
      s.db.updateSchedule(job.id, { enabled_at: undefined } as never);
      const before = s.db.getSchedule(job.id)!.enabled_at!;
      await new Promise((r) => setTimeout(r, 5));
      await s.call("PATCH", `/api/schedules/${job.id}`, { days: "1,2" });
      assert.ok(s.db.getSchedule(job.id)!.enabled_at! > before);
      assert.equal(s.db.getSchedule(job.id)!.daily_time, "00:01", "other fields stay");
    } finally {
      s.db.close();
    }
  });
});

describe("a schedule and the user in one conversation", () => {
  const said = (s: Awaited<ReturnType<typeof setup>>, prompt: string, over: Record<string, unknown> = {}) => s.call("POST", `/api/threads/${s.home}/messages`, { prompt, ...over });
  const failures = (s: Awaited<ReturnType<typeof setup>>) => s.notices.filter((n) => n.title.startsWith("예약 실패")).map((n) => n.title);

  it("reads its own answer when the user speaks while it is being written", async () => {
    const s = await setup();
    try {
      const job = await s.add({ prompt: "천천히: 900 답하기: [실패] 채널을 읽지 못했습니다." });
      await s.schedules.run(job.id);
      await waitFor(() => s.runs(s.home).some((t) => t.status === "running" && (s.orchestrator.getLiveTurnOverlay(t.id)?.response ?? "") !== ""), "answer started");
      assert.equal((await said(s, "왜?", { steer: true })).body.steered, true);
      await s.settled();
      assert.equal(s.runs(s.home).at(-1)!.response, "받았습니다: 왜?");
      assert.equal(s.db.getSchedule(job.id)!.last_result, "failed");
      assert.equal(s.db.getSchedule(job.id)!.last_note, "채널을 읽지 못했습니다.");
      assert.deepEqual(failures(s), ["예약 실패 (확인)"]);
    } finally {
      s.db.close();
    }
  });

  it("does not hide an answer that is also for the user, nor put that conversation away", async () => {
    const s = await setup();
    try {
      const job = await s.add({ prompt: "도구: 700 답하기: [없음]", place: "fresh" });
      const { threadId } = (await s.schedules.run(job.id)) as { threadId: string };
      await waitFor(() => (s.orchestrator.getLiveTurnOverlay(s.runs(threadId)[0]?.id ?? "")?.tool_events_json ?? "").includes("Bash"), "tool started");
      await s.call("POST", `/api/threads/${threadId}/messages`, { prompt: "지금 어때?", steer: true });
      await s.settled();
      assert.equal(s.runs(threadId).at(-1)!.response, "[없음]\n받았습니다: 지금 어때?");
      assert.equal(s.db.getThread(threadId)!.archived, 0);
      assert.deepEqual(s.notices.map((n) => n.event), ["done"]);
    } finally {
      s.db.close();
    }
  });

  it("keeps a conversation in which the user already waits for the next answer", async () => {
    const s = await setup();
    try {
      const job = await s.add({ prompt: "도구: 500 답하기: [없음]", place: "fresh" });
      const { threadId } = (await s.schedules.run(job.id)) as { threadId: string };
      await waitFor(() => s.runs(threadId).length === 1, "started");
      assert.equal((await s.call("POST", `/api/threads/${threadId}/messages`, { prompt: "다음 질문" })).body.queued, true);
      await s.settled();
      assert.equal(s.runs(threadId).length, 2);
      assert.equal(s.db.getSchedule(job.id)!.last_result, "quiet", "its own answer was only for the schedule");
      assert.equal(s.db.getThread(threadId)!.archived, 0);
    } finally {
      s.db.close();
    }
  });

  it("waits out a compaction, and never takes the user's answer or another schedule's for its own", async () => {
    const s = await setup();
    try {
      const bad = await s.add({ name: "가", prompt: "답하기: [실패] 가를 못 읽음" });
      const good = await s.add({ name: "나", prompt: "답하기: 나는 됐습니다" });
      s.db.updateSchedule(bad.id, { enabled: 0 });
      s.db.updateSchedule(good.id, { enabled: 0 });
      await said(s, "안녕");
      await s.settled();
      s.notices.length = 0;
      const compacting = s.call("POST", `/api/threads/${s.home}/compact`, { focus: "느리게: 700" });
      await new Promise((r) => setTimeout(r, 200));
      assert.equal((await said(s, "먼저 물어본 것")).body.queued, true);
      for (const job of [bad, good]) s.db.updateSchedule(job.id, { enabled: 1 });
      await s.schedules.tick(new Date());
      await s.schedules.tick(new Date());
      await compacting;
      await s.settled();
      for (const _ of [1, 2, 3]) {
        await s.schedules.tick(new Date());
        await s.settled();
      }
      assert.deepEqual(s.runs(s.home).map((t) => t.response).sort(), ["[실패] 가를 못 읽음", "나는 됐습니다", "받았습니다: 먼저 물어본 것", "받았습니다: 안녕"].sort(), "each ran once");
      assert.deepEqual([bad, good].map((j) => s.db.getSchedule(j.id)!.last_result), ["failed", "ok"]);
      assert.deepEqual(failures(s), ["예약 실패 (가)"]);
    } finally {
      s.db.close();
    }
  });

  it("starts each time in a new conversation once, not again while it works", async () => {
    const s = await setup();
    try {
      const job = await s.add({ prompt: "도구: 400 답하기: 했습니다", place: "fresh" });
      const first = (await s.schedules.run(job.id)) as { threadId: string };
      assert.deepEqual(await s.schedules.run(job.id), { skipped: true, reason: "already_running", threadId: first.threadId });
      await s.settled();
      assert.equal(s.conversations().length, 2);
    } finally {
      s.db.close();
    }
  });
});

describe("a run that did not get to its end", () => {
  it("looks at the same commit again after a failure", async () => {
    const s = await setup();
    try {
      const job = await s.add({ prompt: "답하기: [실패] 못 읽음", conditions: "commits" });
      await s.tick();
      await s.tick();
      assert.equal(s.runs(s.home).length, 2, "the commit was not looked at yet");
      s.db.updateSchedule(job.id, { prompt: "답하기: 봤습니다" });
      await s.tick();
      await s.tick();
      assert.equal(s.runs(s.home).length, 3);
    } finally {
      s.db.close();
    }
  });

  it("is told as a failure when Bridge stopped meanwhile", async () => {
    const s = await setup();
    const job = await s.add({ prompt: "도구: 5000 답하기: 했습니다", conditions: "commits" });
    await s.schedules.run(job.id);
    await waitFor(() => s.runs(s.home).length === 1, "started");
    s.orchestrator.abortAll();
    s.db.close();
    const again = createApp(path.join(root, `case-${seq}.sqlite`));
    try {
      const after = again.db.getSchedule(job.id)!;
      assert.equal(after.last_result, "failed");
      assert.match(after.last_note!, /Bridge가 다시 시작/);
      assert.equal(after.seen_commit, null);
    } finally {
      again.db.close();
    }
  });
});

describe("the real probes", () => {
  it("read this machine", async () => {
    assert.match((await systemProbes.commit(process.cwd()))!, /^[0-9a-f]{40}$/);
    assert.equal(await systemProbes.commit(os.tmpdir()), null);
    const idle = await systemProbes.idleMs();
    if (process.platform === "darwin" && !process.env.CI) assert.ok(idle !== null && idle >= 0);
    assert.ok(ScheduleRunner);
  });
});
