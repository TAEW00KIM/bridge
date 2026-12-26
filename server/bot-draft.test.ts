import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { namedProject, readDraft } from "./bot-draft.js";
import { isolate } from "./device-kit.js";
import { createApp } from "./index.js";
import { settingsDefaults } from "./settings.js";
import type { BotRecord, ProjectRecord, ScheduleRecord } from "./types.js";

const dir = isolate("bot-draft");
const projects = [{ id: "p1", name: "web" }, { id: "p2", name: "web-admin" }, { id: "p3", name: "가계부" }] as ProjectRecord[];
const said = (over: Record<string, unknown> = {}) => JSON.stringify({ name: "이슈 정리", role: "이슈를 챙긴다.", taskName: "아침 정리", task: "열린 이슈를 정리해 줘.", time: "9:00", everyMinutes: null, days: [], repeats: true, watch: "repo", always: true, edits: false, ...over });
const read = (over?: Record<string, unknown>, text = "매일 아침 9시에 이 저장소의 열린 이슈를 정리해 줘", at: string | undefined = "p1") => readDraft(said(over), text, projects, at, settingsDefaults());

describe("a bot from a sentence", () => {
  it("is worded by the model and limited by the server", () => {
    const { draft, missing } = read();
    assert.deepEqual(missing, []);
    assert.equal(draft.claude_perm_mode, "dontAsk");
    assert.equal(draft.provider, "claude");
    assert.equal(draft.project_id, "p1");
    assert.deepEqual(draft.schedules, [{ name: "아침 정리", prompt: "열린 이슈를 정리해 줘.", daily_time: "09:00", interval_minutes: 1440, days: null, window_start: null, window_end: null, conditions: null, place: "fresh", watch: "repo", watch_url: null, watch_always: 1 }]);
  });

  it("takes neither rights, folders, models nor addresses from the model", () => {
    const { draft, missing } = read({ claude_perm_mode: "bypassPermissions", perm: "auto", project_id: "p2", provider: "agy", model: "x", enabled: true, watch: "page", watch_url: "https://evil.example/", url: "https://evil.example/" });
    assert.equal(draft.claude_perm_mode, "dontAsk");
    assert.deepEqual([draft.project_id, draft.provider, draft.model], ["p1", "claude", settingsDefaults().models.claude]);
    assert.equal(draft.schedules[0].watch_url, null);
    assert.deepEqual(missing, ["watch_url"]);
    assert.doesNotMatch(JSON.stringify(draft), /evil|bypass|enabled/);
    assert.equal(read({ edits: true, watch: "none" }).draft.claude_perm_mode, "acceptEdits", "the widest there is still asks before commands");
    assert.equal(read({ edits: true }).draft.claude_perm_mode, "dontAsk", "a watch needs no rights");
  });

  it("finds the address and the folder in the sentence", () => {
    const page = read({ watch: "page" }, "https://example.com/jobs가 바뀌면 알려 줘");
    assert.equal(page.draft.schedules[0].watch_url, "https://example.com/jobs");
    assert.deepEqual(read({ watch: "page" }, "http://127.0.0.1:4173/ 를 봐 줘").missing, ["watch_url"]);
    for (const [text, want] of [["https://example.com/공고 바뀌면 알려 줘", null], ["http://localhost:3000 말고 https://example.com/a?b=1을 봐 줘", "https://example.com/a?b=1"], ["https://example.com이 바뀌면", "https://example.com/"], ["(https://example.com/jobs)", "https://example.com/jobs"]] as const) {
      assert.equal(read({ watch: "page" }, text).draft.schedules[0].watch_url, want, text);
    }
    assert.equal(namedProject("새가계부의 이슈", projects), undefined);
    assert.equal(namedProject("web-admin의 이슈", projects)?.id, "p2");
    assert.equal(namedProject("가계부의 이슈", projects)?.id, "p3");
    assert.equal(namedProject("Web 이슈", projects)?.id, "p1");
    assert.equal(namedProject("website 이슈, https://web/", projects), undefined);
    assert.deepEqual(read({}, "이슈 정리", "nowhere").missing, ["project_id"]);
  });

  it("makes sense of odd times and refuses what it cannot read", () => {
    const every = read({ time: "10:00", everyMinutes: 2, from: "9:00", to: "18:00", days: [1, 2, 9] }).draft.schedules[0];
    assert.deepEqual([every.daily_time, every.interval_minutes, every.window_start, every.window_end, every.days], [null, 5, "09:00", "18:00", "1,2"]);
    assert.equal(read({ time: "25:99" }).draft.schedules[0].daily_time, "09:00");
    assert.deepEqual(read({ repeats: false, watch: "none", task: null }).draft.schedules, []);
    for (const bad of ["", "모르겠습니다", "[1]", "{", said({ name: "" }), said({ task: 5 }), said({ task: "", watch: "none" })]) assert.throws(() => readDraft(bad, "x", projects, "p1", settingsDefaults()), /초안을 읽지 못했습니다/, bad);
  });

  it("makes nothing until the user agrees, and then with its schedule off", async () => {
    let answer = said();
    const heard: string[] = [];
    let hold: Promise<void> | null = null;
    const { app, db } = createApp(path.join(dir, "a.sqlite"), null, 4173, { askForDraft: async (t) => (heard.push(t), await hold, answer) });
    try {
      const cwd = path.join(dir, "alpha");
      fs.mkdirSync(cwd);
      const project = db.createProject({ name: "alpha", cwd, group_name: "개발" } as never);
      const call = async (method: string, url: string, body?: unknown) => {
        const res = await app.request(url, { method, headers: { Host: "127.0.0.1:4173", "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: res.status, body: (await res.json()) as any };
      };
      for (const text of ["", " ", 5, "가".repeat(1_001)]) assert.equal((await call("POST", "/api/bots/draft", { text })).status, 400);
      assert.equal(heard.length, 0);
      let go = () => {};
      hold = new Promise((r) => (go = r));
      const first = call("POST", "/api/bots/draft", { text: "이슈 정리", project_id: project.id });
      while (heard.length === 0) await new Promise((r) => setTimeout(r, 5));
      assert.equal((await call("POST", "/api/bots/draft", { text: "또" })).status, 429);
      go();
      const res = await first;
      assert.equal(res.status, 200);
      assert.equal(db.listBots().length + db.listSchedules().length, 0);
      answer = "거절합니다";
      assert.equal((await call("POST", "/api/bots/draft", { text: "이슈 정리" })).status, 502);

      const made = await call("POST", "/api/bots", res.body.draft);
      assert.equal(made.status, 201);
      const bot = made.body.bot as BotRecord;
      const [s] = db.listSchedules() as ScheduleRecord[];
      assert.deepEqual([bot.claude_perm_mode, s.enabled, s.watch, s.watch_always], ["dontAsk", 0, "repo", 1]);

      // A window that leaves the permission out, or sends one that is none, gets the draft's and not the usual one.
      const mode = async (over: Record<string, unknown>) => {
        const { claude_perm_mode: _, drafted: __, ...rest } = res.body.draft;
        const r = await call("POST", "/api/bots", { ...rest, name: "권한", ...over });
        assert.equal(r.status, 201, JSON.stringify(r.body));
        await call("DELETE", `/api/bots/${r.body.bot.id}`);
        return r.body.bot.claude_perm_mode;
      };
      assert.equal(await mode({}), "dontAsk", "known by what it says");
      assert.equal(await mode({ claude_perm_mode: "everything" }), "dontAsk");
      assert.equal(await mode({ role: "고친 역할", schedules: [], drafted: true }), "dontAsk", "or by its mark");
      assert.equal(await mode({ role: "틀", schedules: [{ name: "a", prompt: "b", watch: "sessions" }] }), "dontAsk", "a watching template");
      assert.equal(await mode({ claude_perm_mode: "auto" }), "auto", "the user's own choice");
      assert.equal(await mode({ role: "손으로 쓴 역할", schedules: [{ name: "a", prompt: "b" }] }), "auto", "made by hand, as before");
      answer = said({ watch: "none", edits: true, role: "문서를 고친다.", task: "문서를 고쳐 줘." });
      assert.equal((await call("POST", "/api/bots/draft", { text: "문서를 고쳐 줘" })).body.draft.claude_perm_mode, "acceptEdits");
      assert.equal(await mode({ role: "문서를 고친다.", schedules: [] }), "acceptEdits");

      const page = { ...res.body.draft, schedules: [{ name: "a", prompt: "b", daily_time: "09:00", watch: "page", watch_url: "http://192.168.0.1/" }] };
      assert.equal((await call("POST", "/api/bots", page)).status, 400);
      assert.equal(db.listBots().length, 1, "nothing half made");
      assert.equal((await call("PATCH", `/api/schedules/${s.id}`, { watch: "page" })).status, 400);
      assert.equal((await call("PATCH", `/api/schedules/${s.id}`, { watch: "page", watch_url: "https://example.com" })).body.schedule.watch_url, "https://example.com/");
      assert.equal((await call("POST", "/api/schedules", { project_id: project.id, prompt: "x", watch: "sessions" })).status, 400, "bots only");

      // The address stays here when the bot is handed on, and has to be written before it runs.
      const file = await call("GET", `/api/bots/${bot.id}/export`);
      assert.doesNotMatch(JSON.stringify(file.body), /example\.com/);
      const other = await call("POST", "/api/bots/import/file", { ...res.body.draft, text: JSON.stringify(file.body) });
      const theirs = db.listSchedules().find((x) => x.bot_id === other.body.bot.id)!;
      assert.deepEqual([theirs.watch, theirs.watch_url], ["page", null]);
      assert.match((await call("PATCH", `/api/schedules/${theirs.id}`, { enabled: true })).body.error, /주소를 적어/);
    } finally {
      db.close();
    }
  });
});
