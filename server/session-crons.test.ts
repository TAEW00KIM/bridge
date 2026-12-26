// Which session is opened for what it has scheduled for itself, and when a job is said to have been missed.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

process.env.BRIDGE_CRON_LEAD_MS = "600";
const MIN = 60_000;

describe("the list of schedules", async () => {
  const { SessionCrons, CRON_LEAD_MS } = await import("./session-crons.js");
  type Deps = import("./session-crons.js").CronDeps;
  type Job = import("./session-crons.js").SessionCron;
  const job = (over: Partial<Job> = {}): Job => ({ id: "j1", schedule: "31 3 24 12 *", recurring: false, loop: false, prompt: "배포 확인", next_fire_at: 0, ...over });
  const make = (over: Partial<Deps> = {}) => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY); INSERT INTO threads VALUES ('t')");
    const crons = new SessionCrons(db);
    const opened: string[] = [];
    const missed: string[] = [];
    const s = { now: Date.parse("2026-12-24T03:00:00"), live: false, busy: false, cut: false, sid: "s" as string | null, gone: false };
    crons.start({
      thread: () => (s.gone ? null : { sessionId: s.sid }),
      isLive: () => s.live,
      isBusy: () => s.busy,
      isCut: () => s.cut,
      hold: () => false,
      open: async (id) => void opened.push(id),
      onMissed: (_id, text) => void missed.push(text),
      onChange: () => {},
      now: () => s.now,
      ...over,
    });
    clearInterval((crons as unknown as { timer: NodeJS.Timeout }).timer);
    /** Time goes by with the Mac awake. */
    const pass = (ms: number) => {
      for (const end = s.now + ms; s.now < end; ) {
        s.now = Math.min(end, s.now + 10_000);
        crons.tick();
      }
    };
    /** The clock jumps, as it does over a sleep. */
    const nap = (ms: number) => (s.now += ms);
    return { crons, s, opened, missed, pass, nap };
  };

  it("opens a session only when its next job is near", () => {
    const h = make();
    h.crons.record("t", "s", [job({ next_fire_at: h.s.now + 60 * MIN })]);
    h.pass(59 * MIN);
    assert.equal(h.opened.length, 0);
    h.s.now += MIN - CRON_LEAD_MS;
    h.crons.tick();
    h.crons.tick();
    assert.deepEqual([h.opened, h.missed], [["t"], []], "once, not at every tick");
  });

  it("does not run a job that came due during sleep, says so, and lets one run that is a moment late", () => {
    const h = make();
    const at = h.s.now + 60 * MIN;
    h.crons.record("t", "s", [job({ next_fire_at: at })]);
    h.nap(3 * 60 * MIN);
    h.crons.tick();
    assert.equal(h.opened.length, 0);
    assert.match(h.missed[0], /^예약 1건을 실행하지 않았습니다\. 그 시각에 맥이 잠들어 있었습니다\.\n12월 24일 04:00 배포 확인$/);
    h.crons.tick();
    assert.equal(h.missed.length, 1);
    assert.equal(h.crons.nextAt("t"), null);

    // The process was there and starts on it as the Mac wakes, before the next tick.
    for (const [nap, runs] of [[3 * 60 * MIN, false], [62 * MIN, true]] as const) {
      const w = make();
      w.s.live = true;
      w.crons.record("t", "s", [job({ next_fire_at: w.s.now + 60 * MIN })]);
      w.nap(nap);
      assert.equal(w.crons.mayFire("t", "s"), runs);
      assert.equal(w.missed.length, runs ? 0 : 1);
    }
  });

  it("lets a job run late when the session was at work", () => {
    const h = make();
    h.s.live = true;
    h.crons.record("t", "s", [job({ next_fire_at: h.s.now + 5 * MIN })]);
    h.pass(90 * MIN);
    assert.deepEqual([h.crons.mayFire("t", "s"), h.missed], [true, []]);
  });

  it("lets a job wait for the run before it to be wound up, and says so when that takes too long", () => {
    const h = make();
    h.s.live = h.s.busy = true;
    h.crons.record("t", "s", [job({ next_fire_at: h.s.now })]);
    assert.deepEqual([h.crons.mayFire("t", "s", false), h.missed.length], ["wait", 0]);
    assert.equal(h.crons.mayFire("t", "s", true), false);
    assert.match(h.missed[0], /다른 일을/);
    assert.equal(h.crons.mayFire("t", "s", true), false);
    assert.match(h.missed[1], /걸어 둔 일$/, "one that was not on the list yet");
  });

  it("asks the CLI for the next time of a recurring job that was missed, and does not catch up", () => {
    const h = make();
    h.crons.record("t", "s", [job({ recurring: true, next_fire_at: h.s.now + 5 * MIN })]);
    h.nap(60 * MIN);
    h.crons.tick();
    assert.match(h.missed[0], /\(반복\) 배포 확인\n반복 예약은 다음 시각부터 이어집니다\.$/);
    h.crons.tick();
    assert.deepEqual(h.opened, ["t"]);
    h.crons.record("t", "s", [job({ recurring: true, next_fire_at: h.s.now + 5 * MIN })]);
    assert.ok(h.crons.nextAt("t"));
    assert.equal(h.missed.length, 1);
  });

  it("does not open a session that the user stopped, that was cut, or that is busy, and names the reason", () => {
    for (const [why, set] of [[/멈춰 둔/, "stop"], [/끊긴 작업/, "cut"], [/다른 일을/, "busy"]] as const) {
      const h = make();
      h.crons.record("t", "s", [job({ next_fire_at: h.s.now + 5 * MIN })]);
      if (set === "stop") h.crons.stopSession("t");
      else h.s[set] = true;
      h.pass(4 * MIN + 59_800);
      h.pass(10_000);
      assert.equal(h.opened.length, 0, set);
      assert.match(h.missed[0], why);
    }
  });

  it("opens a stopped session again once the user has written", () => {
    const h = make();
    h.crons.record("t", "s", [job({ next_fire_at: h.s.now + 5 * MIN })]);
    h.crons.stopSession("t");
    assert.equal(h.crons.nextAt("t"), null);
    h.crons.message("t", true);
    assert.ok(h.crons.nextAt("t"));
    h.s.now += 5 * MIN - CRON_LEAD_MS;
    h.crons.tick();
    assert.deepEqual(h.opened, ["t"]);
  });

  it("forgets the jobs of an archived session in silence and those of a conversation that was cleared", () => {
    const h = make();
    h.crons.record("t", "s", [job({ next_fire_at: h.s.now + 5 * MIN })]);
    h.s.gone = true;
    h.pass(6 * MIN);
    assert.deepEqual([h.opened, h.missed, h.crons.jobs("t")], [[], [], []]);
    h.s.gone = false;
    h.crons.record("t", "s", [job({ next_fire_at: h.s.now + 5 * MIN })]);
    h.s.sid = null;
    h.pass(6 * MIN);
    assert.deepEqual([h.opened, h.missed, h.crons.jobs("t")], [[], [], []]);
    h.s.sid = "new";
    assert.equal(h.crons.mayFire("t", "s"), false, "an old process may not work for the new conversation");
  });

  it("gives up more and more on a session that does not open, and says so when the time is over", () => {
    const h = make({ open: async () => Promise.reject(new Error("no")) });
    let n = 0;
    (h.crons as unknown as { deps: Deps }).deps.open = async () => void n++;
    h.crons.record("t", "s", [job({ recurring: true, next_fire_at: h.s.now + 5 * MIN })]);
    h.nap(20 * MIN);
    h.pass(10 * 60 * MIN);
    assert.ok(n > 2 && n < 25, String(n));
  });

  it("notices a job that the CLI dropped while it was loading, and not one the session took back or that ran", () => {
    const h = make();
    const at = h.s.now + 5 * MIN;
    const list = [job({ id: "a", next_fire_at: at }), job({ id: "b", prompt: "지운 것", next_fire_at: at })];
    h.crons.record("t", "s", list);
    h.s.live = true;
    h.pass(6 * MIN);
    h.crons.record("t", "s", [], new Set(["b"]));
    assert.equal(h.missed.length, 0, "it may be starting");
    h.pass(MIN);
    assert.equal(h.missed.length, 1);
    assert.match(h.missed[0], /^예약 1건.*열려 있지 않았습니다\.\n.*배포 확인$/);
    h.crons.record("t", "s", [job({ next_fire_at: h.s.now + MIN })]);
    h.pass(MIN);
    h.crons.fired("t");
    h.crons.record("t", "s", []);
    h.crons.record("t", "s", [job({ next_fire_at: h.s.now + MIN })]);
    h.crons.record("t", "s", []);
    assert.equal(h.missed.length, 1, "taken back before its time");
  });

  it("does not call a job missed that has started and is no longer listed", () => {
    const h = make();
    const gone = () => {
      h.crons.record("t", "s", [job({ next_fire_at: h.s.now + MIN })]);
      h.pass(MIN);
      assert.equal(h.crons.record("t", "s", []).length, 1, "the process stays open for it");
    };
    h.s.live = true;
    gone();
    // The run before it takes its time, and the start is heard only after that.
    h.s.busy = true;
    h.pass(10 * MIN);
    assert.equal(h.crons.mayFire("t", "s", false), "wait");
    h.s.busy = false;
    h.crons.tick();
    assert.equal(h.crons.dueLabel("t"), "배포 확인");
    assert.equal(h.crons.mayFire("t", "s", false), true);
    h.pass(10 * MIN);
    assert.deepEqual([h.missed, h.crons.jobs("t")], [[], []]);

    // Its process ends before it says that it started.
    gone();
    h.s.live = false;
    h.crons.tick();
    h.crons.tick();
    assert.deepEqual([h.missed.length, h.opened.length], [1, 0]);
  });

  it("does not open a session for a job whose time was a moment ago", () => {
    const h = make();
    h.crons.record("t", "s", [job({ next_fire_at: h.s.now + 5 * MIN })]);
    h.nap(5 * MIN + 100);
    h.crons.tick();
    assert.deepEqual([h.opened.length, h.missed.length], [0, 1]);
  });

  it("tells the agent once, with a message that can carry it", () => {
    const h = make();
    h.crons.record("t", "s", [job({ next_fire_at: h.s.now + 5 * MIN })]);
    h.nap(60 * MIN);
    h.crons.tick();
    assert.equal(h.crons.message("t", false), "");
    assert.match(h.crons.message("t", true), /배포 확인/);
    assert.equal(h.crons.message("t", true), "");
  });
});
