import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lineChanges, scheduleWhen, taskStateText, nextWhen, watchText } from "./botText";
import type { BotTask } from "../types";

describe("bot panel text", () => {
  const now = new Date(2026, 5, 10, 9, 30);
  const task = (over: Partial<BotTask>): BotTask => ({
    threadId: "t",
    title: "",
    projectName: "",
    state: "done",
    startedAt: null,
    updatedAt: new Date(2026, 5, 10, 9, 12).toISOString(),
    ...over,
  });

  it("says the state once, in words", () => {
    assert.equal(taskStateText(task({}), "ko", now), "오전 9:12 끝남");
    assert.equal(taskStateText(task({ updatedAt: new Date(2026, 5, 9, 9, 12).toISOString() }), "ko", now), "6월 9일 끝남");
    assert.equal(taskStateText(task({ state: "running", startedAt: new Date(2026, 5, 10, 9, 26).toISOString() }), "ko", now), "일하는 중, 4분");
    assert.equal(taskStateText(task({ state: "waiting" }), "en", now), "Needs you");
    assert.equal(scheduleWhen({ daily_time: null, interval_minutes: 60 }, "ko"), "1시간마다");
    assert.equal(scheduleWhen({ daily_time: null, interval_minutes: 90 }, "ko"), "90분마다");
    assert.equal(scheduleWhen({ daily_time: "17:40", interval_minutes: 1440, days: "1,2,3,4,5" }, "ko"), "평일 17:40");
    assert.equal(scheduleWhen({ daily_time: "16:00", interval_minutes: 1440, days: "4" }, "en"), "Thu at 16:00");
    assert.equal(scheduleWhen({ daily_time: null, interval_minutes: 10, days: "1,3", window_start: "08:00", window_end: "21:00" }, "ko"), "월, 수 08:00부터 21:00까지 10분마다");
    assert.equal(scheduleWhen({ daily_time: null, interval_minutes: 60, window_start: "08:00", window_end: "21:00" }, "en"), "Every hour, 08:00 to 21:00");
  });

  it("shows only the lines a change touched, counting repeats", () => {
    assert.deepEqual(lineChanges("- a\n- b\n- b", "- a\n- c\n- b"), { removed: ["- b"], added: ["- c"] });
    assert.deepEqual(lineChanges("", "- a"), { removed: [], added: ["- a"] });
  });
});

describe("what a schedule watches", () => {
  const s = { daily_time: "09:00", interval_minutes: 1440 };
  it("says when the bot is woken", () => {
    assert.equal(watchText(s, "ko"), "");
    assert.equal(watchText({ ...s, watch: "repo" }, "ko"), "깃허브 저장소에 새 일이 생겼을 때만");
    assert.equal(watchText({ ...s, watch: "page", watch_url: "https://example.com/", watch_always: 1 }, "ko"), "페이지를 매번 정리: https://example.com/");
  });
  it("gives a time to come its hour on every day", () => {
    const now = new Date(2026, 11, 25, 9, 0);
    assert.equal(nextWhen(new Date(2026, 11, 25, 18, 0).toISOString(), "ko", now), "오늘 오후 6:00");
    assert.equal(nextWhen(new Date(2026, 11, 26, 9, 0).toISOString(), "ko", now), "12월 26일 오전 9:00");
  });
});
