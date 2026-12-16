import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BridgeDB } from "./db.js";
import { dailyScheduleDue, localDateKey, scheduleMessage } from "./schedule-due.js";

// Local wall-clock times, so the checks hold in any server time zone.
const at = (day: number, h: number, m: number, s = 0) => new Date(2026, 11, day, h, m, s);
const iso = (d: Date) => d.toISOString();

const yesterday = iso(at(13, 9, 0));
const sched = (over: Partial<{ daily_time: string; last_run_at: string | null; created_at: string; enabled_at: string | null }> = {}) => ({
  daily_time: "02:10",
  last_run_at: null,
  created_at: yesterday,
  enabled_at: yesterday,
  ...over,
});

describe("daily schedule due check", () => {
  it("runs on time at its minute, and not before", () => {
    assert.deepEqual(dailyScheduleDue(sched(), at(14, 2, 9, 59)), { due: false });
    const due = dailyScheduleDue(sched(), at(14, 2, 10, 20));
    assert.deepEqual(due, { due: true, late: false, scheduledHhmm: "02:10", nowHhmm: "02:10" });
    assert.equal(scheduleMessage({ name: "밤 반영", prompt: "do it" }), "[예약 작업: 밤 반영]\ndo it");
  });

  it("runs late the same day when the server was off at its time, and says so", () => {
    // Last ran yesterday at 02:10; server was down from 23:36 to 06:44 and comes back after the time.
    const due = dailyScheduleDue(sched({ last_run_at: iso(at(13, 2, 10)) }), at(14, 6, 45));
    assert.deepEqual(due, { due: true, late: true, scheduledHhmm: "02:10", nowHhmm: "06:45" });
    assert.ok(due.due);
    assert.equal(
      scheduleMessage({ name: "밤 반영", prompt: "do it" }, due),
      "[예약 작업: 밤 반영]\n(예정 02:10, 대신 실행 06:45)\ndo it"
    );
  });

  it("does not catch up today for a job created or switched on after today's time", () => {
    const madeAtNoon = iso(at(14, 12, 0));
    assert.deepEqual(dailyScheduleDue(sched({ created_at: madeAtNoon, enabled_at: madeAtNoon }), at(14, 12, 0, 30)), {
      due: false,
    });
    // Old job switched back on at noon: same rule
    assert.deepEqual(dailyScheduleDue(sched({ enabled_at: madeAtNoon }), at(14, 18, 0)), { due: false });
    // Rows from before enabled_at existed fall back to created_at
    assert.deepEqual(dailyScheduleDue(sched({ created_at: madeAtNoon, enabled_at: null }), at(14, 18, 0)), {
      due: false,
    });
    // The next day it runs normally
    assert.equal(dailyScheduleDue(sched({ created_at: madeAtNoon, enabled_at: madeAtNoon }), at(15, 2, 10)).due, true);
  });

  it("runs once per local day", () => {
    const first = at(14, 2, 10, 5);
    assert.equal(dailyScheduleDue(sched(), first).due, true);
    const ran = sched({ last_run_at: iso(first) });
    for (const later of [at(14, 2, 10, 35), at(14, 6, 0), at(14, 23, 59)]) {
      assert.deepEqual(dailyScheduleDue(ran, later), { due: false });
    }
    assert.equal(dailyScheduleDue(ran, at(15, 2, 10)).due, true);
  });

  it("compares local dates, not UTC dates", () => {
    // In KST, 00:30 on the 14th is still the 13th in UTC; the day key must follow the local calendar.
    assert.equal(localDateKey(at(14, 0, 30)), "2026-12-14");
    const ranJustAfterMidnight = sched({ daily_time: "00:20", last_run_at: iso(at(14, 0, 20)) });
    assert.deepEqual(dailyScheduleDue(ranJustAfterMidnight, at(14, 9, 0)), { due: false });
    const ranLateYesterday = sched({ daily_time: "00:20", last_run_at: iso(at(13, 23, 50)) });
    assert.equal(dailyScheduleDue(ranLateYesterday, at(14, 9, 0)).due, true);
  });

  it("ignores malformed times", () => {
    assert.deepEqual(dailyScheduleDue(sched({ daily_time: "25:00" }), at(14, 23, 0)), { due: false });
    assert.deepEqual(dailyScheduleDue(sched({ daily_time: "soon" }), at(14, 23, 0)), { due: false });
  });
});

describe("schedule arming in the database", () => {
  it("records enabled_at on create, real switch-on and retime only", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-sched-"));
    const db = new BridgeDB(path.join(dir, "bridge.db"));
    try {
      const proj = db.createProject({ name: "p", cwd: dir });
      const created = db.createSchedule({ name: "n", project_id: proj.id, prompt: "x", daily_time: "02:10" });
      assert.equal(created.enabled_at, created.created_at);

      const wait = () => new Promise((r) => setTimeout(r, 5));
      await wait();
      const resent = db.updateSchedule(created.id, { enabled: 1, name: "renamed" });
      assert.equal(resent?.enabled_at, created.enabled_at, "resending enabled=true must not re-arm");

      db.updateSchedule(created.id, { enabled: 0 });
      await wait();
      const on = db.updateSchedule(created.id, { enabled: 1 });
      assert.ok(on?.enabled_at && on.enabled_at > created.enabled_at!);

      await wait();
      const retimed = db.updateSchedule(created.id, { daily_time: "03:00" });
      assert.ok(retimed?.enabled_at && retimed.enabled_at > on.enabled_at);
      assert.equal(db.getSchedule(created.id)?.enabled_at, retimed.enabled_at);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
