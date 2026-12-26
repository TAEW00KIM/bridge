import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { killAllTrackedChildren } from "./adapters/proc.js";
import { composeSkill, parseSkill, toSkillName } from "./bot-skills.js";
import { BOT_FILE_LIMITS, BotFiles, type BotFileVersion } from "./bots.js";
import { convertSchedule, findHermesProfiles, mergeUserItems } from "./hermes-import.js";
import { createApp } from "./index.js";
import type { BotRecord, ScheduleRecord, ThreadRecord } from "./types.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-botkit-"));
const saved = Object.fromEntries(["BRIDGE_DATA_DIR", "CLAUDE_BIN", "FAKE_CLAUDE_COMMANDS", "BRIDGE_HISTORY_INJECT", "HERMES_HOME"].map((k) => [k, process.env[k]]));
const H = { Host: "127.0.0.1:4173", "Content-Type": "application/json" };

before(() => {
  process.env.CLAUDE_BIN = path.resolve("server/fixtures/fake-claude.mjs");
  process.env.FAKE_CLAUDE_COMMANDS = "1";
  process.env.BRIDGE_HISTORY_INJECT = "off";
  // Never the real profiles of whoever runs the tests.
  process.env.HERMES_HOME = root;
});
after(() => {
  killAllTrackedChildren();
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  fs.rmSync(root, { recursive: true, force: true });
});

let seq = 0;
function setup() {
  const dir = path.join(root, `case-${++seq}`);
  const dataDir = path.join(dir, "data");
  process.env.BRIDGE_DATA_DIR = dataDir;
  const cwd = path.join(dir, "alpha");
  fs.mkdirSync(cwd, { recursive: true });
  const { app, db, orchestrator } = createApp(path.join(dataDir, "bridge.sqlite"));
  const project = db.createProject({ name: "alpha", cwd, group_name: "개발", default_mode: "single", default_provider: "claude" });
  const call = async <T = Record<string, any>>(method: string, url: string, body?: unknown) => {
    const res = await app.request(url, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as T };
  };
  const fields = { project_id: project.id, provider: "claude", model: "sonnet" };
  const create = async (name: string) =>
    (await call<{ bot: BotRecord; thread: ThreadRecord }>("POST", "/api/bots", { ...fields, name, role: `${name}의 일을 한다.` })).body;
  const said = (threadId: string, prompt: string, response: string) => {
    db.createTurn({ thread_id: threadId, role: "user", provider: null, model: null, prompt, response: prompt, status: "done" } as never);
    return db.createTurn({ thread_id: threadId, role: "primary", provider: "claude", model: "sonnet", prompt, response, status: "done" } as never);
  };
  return { app, db, orchestrator, project, dataDir, dir, call, fields, create, said, files: new BotFiles(dataDir) };
}

describe("SKILL.md", () => {
  it("reads plain, quoted and folded headers and keeps the lines it does not know", () => {
    const raw = `---\nname: "Weekly Report"\ndescription: >\n  금요일에 한 주를\n  정리한다.\nmetadata:\n  hermes:\n    requires_tools: [cronjob_manage]\n---\n\n# 절차\n1. 커밋을 모은다.`;
    const s = parseSkill(raw);
    assert.equal(s.name, "Weekly Report");
    assert.equal(s.description, "금요일에 한 주를 정리한다.");
    assert.equal(s.body, "# 절차\n1. 커밋을 모은다.");
    const again = parseSkill(composeSkill({ ...s, name: "weekly-report", description: "콜론: 이 있는 \"설명\"" }));
    assert.equal(again.description, '콜론: 이 있는 "설명"');
    assert.match(again.header, /requires_tools: \[cronjob_manage\]/);
  });

  it("falls back to the first line of text when there is no header", () => {
    assert.equal(parseSkill("# 제목\n\n빌드를 확인한다.\n1. ...").description, "빌드를 확인한다.");
  });

  it("turns a title into a safe folder name", () => {
    assert.equal(toSkillName("PR 정리 하기!"), "pr-정리-하기");
    for (const bad of ["../../etc", "..", "/", "  "]) assert.doesNotMatch(toSkillName(bad), /\/|^\./);
  });
});

describe("bot tools", () => {
  it("writes, reads, edits and removes a skill, and every step can be undone", async () => {
    const { call, create, files, db } = setup();
    const { bot, thread } = await create("릴리즈");
    const skill = (body: object) => call("POST", `/api/threads/${thread.id}/bot-skill`, body);
    const made = await skill({ action: "write", name: "Release Notes", description: "변경 기록을 쓸 때", body: "1. 커밋을 읽는다.\n2. 쓴다.", reason: "처음" });
    assert.equal(made.body.name, "release-notes");
    assert.match(files.contextBlock(bot, "claude"), /스킬:\n- release-notes: 변경 기록을 쓸 때\n/);
    assert.doesNotMatch(files.contextBlock(bot, "claude"), /커밋을 읽는다/, "only the name and description go into the context");
    assert.doesNotMatch(files.contextBlock(bot, "codex"), /release-notes/, "codex has no tool to read it with");
    assert.match((await skill({ action: "read", name: "release-notes" })).body.content, /커밋을 읽는다/);
    assert.equal((await skill({ action: "edit", name: "release-notes", old: "2. 쓴다.", text: "2. 짧게 쓴다." })).status, 200);
    await skill({ action: "edit", name: "release-notes", old: "읽는다.\n", text: "읽는다.\n   - 태그부터 본다.\n" });
    assert.match(files.read(bot.id, "skill:release-notes"), /읽는다\.\n {3}- 태그부터 본다\.\n2\. 짧게/, "line breaks and indents stay as given");
    assert.equal((await skill({ action: "edit", name: "release-notes", old: "없는 글", text: "x" })).status, 400);
    assert.equal((await skill({ action: "remove", name: "release-notes" })).status, 200);
    assert.deepEqual(files.skills(bot.id), []);

    const { versions } = (await call<{ versions: BotFileVersion[] }>("GET", `/api/bots/${bot.id}/history?group=skills`)).body;
    assert.deepEqual(versions.map((v) => [v.file, v.by]), Array(4).fill(["skill:release-notes", "bot"]));
    await call("POST", `/api/bots/${bot.id}/history/${versions[0].id}/revert`);
    assert.match(files.read(bot.id, "skill:release-notes"), /2\. 짧게 쓴다/, "the deleted skill is back with its last text");
    db.close();
  });

  it("refuses names and paths that leave the skill's folder", async () => {
    const { call, create, files, db, dataDir } = setup();
    const { bot, thread } = await create("릴리즈");
    fs.writeFileSync(path.join(dataDir, "outside.txt"), "OUTSIDE");
    const skill = (body: object) => call("POST", `/api/threads/${thread.id}/bot-skill`, body);
    await skill({ action: "write", name: "a", description: "d", body: "b" });
    for (const name of ["../a", "..", "a/../../b", ""]) assert.equal((await skill({ action: "read", name })).status, 400, name);
    for (const p of ["../../../../outside.txt", "references/../../../../../outside.txt", "history.jsonl", "/etc/hosts"]) {
      const res = await skill({ action: "read", name: "a", path: p });
      assert.equal(res.status, 400, p);
      assert.doesNotMatch(JSON.stringify(res.body), /OUTSIDE/);
    }
    assert.equal((await call("PUT", `/api/bots/${bot.id}/files/${encodeURIComponent("skill:../x")}`, { content: "x" })).status, 404);
    assert.equal(files.skills(bot.id).length, 1);
    db.close();
  });

  it("keeps the skill list short however long the descriptions are", async () => {
    const { create, files, db } = setup();
    const { bot } = await create("릴리즈");
    for (let i = 0; i < 60; i++) files.write(bot.id, `skill:s${i}`, composeSkill({ name: `s${i}`, description: "가".repeat(900), body: "x" }), "user");
    const block = files.contextBlock(bot, "claude");
    assert.ok(block.length < 7_000, String(block.length));
    assert.match(block, /그 밖에 \d+개/);
    db.close();
  });

  it("shares the user file between bots, names who wrote it and refreshes every bot's conversations", async () => {
    const { call, create, files, db, orchestrator, project } = setup();
    const a = await create("하나");
    const b = await create("둘");
    const stale: string[][] = [];
    orchestrator.markBotContextStale = (ids: string[]) => void stale.push([...ids]);
    const res = await call("POST", `/api/threads/${a.thread.id}/bot-memory`, { action: "add", target: "user", text: "짧은 답을 좋아한다" });
    assert.equal(res.body.limit, BOT_FILE_LIMITS.user);
    assert.deepEqual(stale, [[b.thread.id]], "the other bot is told, the caller already knows");
    assert.match(files.contextBlock(b.bot, "claude"), /사용자 정보\(모든 봇이 함께 봄\):\n- 짧은 답을 좋아한다/);
    assert.equal(files.read(a.bot.id, "memory"), "");
    db.updateProject(project.id, { group_name: "회사" });
    const work = await call("POST", `/api/threads/${a.thread.id}/bot-memory`, { action: "add", target: "user", text: "회사에서 하는 일" });
    assert.equal(work.status, 400, "work talk does not reach the file every bot reads");
    db.updateProject(project.id, { group_name: "개발" });
    const office = db.createProject({ name: "office", cwd: path.dirname(project.cwd), group_name: "회사", default_mode: "single", default_provider: "claude" });
    db.updateBot(a.bot.id, { project_id: office.id });
    const add = (action: string) => call("POST", `/api/threads/${a.thread.id}/bot-memory`, { action, target: "user", text: "x", old: "x" });
    assert.equal((await add("add")).status, 400, "a work bot's older conversation in another project counts too");
    assert.match((await add("read")).body.user, /짧은 답/, "reading stays possible");
    assert.match(files.contextBlock(a.bot, "claude", true), /사용자 정보는 읽기만/);
    assert.doesNotMatch(files.contextBlock(a.bot, "claude", true), /target=user/);
    db.updateBot(a.bot.id, { project_id: project.id });
    const { versions } = (await call<{ versions: BotFileVersion[] }>("GET", `/api/bots/${b.bot.id}/history?group=user`)).body;
    assert.deepEqual([versions[0].bot, versions[0].by], ["하나", "bot"]);
    await call("POST", `/api/bots/${b.bot.id}/history/${versions[0].id}/revert`);
    assert.equal(files.readShared(), "");
    db.close();
  });

  it("finds only what was said in the bot's own conversations", async () => {
    const { call, create, said, db, project } = setup();
    const a = await create("하나");
    const b = await create("둘");
    const plain = db.createThread({ project_id: project.id, title: "그냥 세션", mode: "single", primary_provider: "claude" });
    const older = (await call<{ thread: ThreadRecord }>("POST", `/api/bots/${a.bot.id}/conversations`)).body.thread;
    const hit = said(older.id, "배포는 언제 하지?", "배포는 100% 금요일 오전에 합니다.");
    said(b.thread.id, "배포 비밀", "배포 다른봇");
    said(plain.id, "배포 세션", "배포 다른세션");
    db.createTurn({ thread_id: a.thread.id, role: "user", provider: null, model: null, prompt: "배포 찾아 줘", response: "", status: "done" } as never);
    const search = (body: object) => call("POST", `/api/threads/${a.thread.id}/bot-search`, body);
    const texts = (await search({ query: "배포 금요일" })).body.results.map((r: { text: string }) => r.text);
    assert.deepEqual(texts, ["배포는 100% 금요일 오전에 합니다.", "배포는 언제 하지?"], "more matching words first; not the question being asked");
    assert.equal((await search({ query: "0%_금" })).body.results.length, 0, "wildcards are ordinary characters");
    assert.equal((await search({ query: "100%" })).body.results.length, 1);
    assert.deepEqual((await search({ turnId: hit.id })).body.turns.map((t: { who: string }) => t.who), ["사용자", "봇"]);
    const other = db.listTurns(b.thread.id)[0];
    assert.equal((await search({ turnId: other.id })).status, 404);
    assert.equal((await call("POST", `/api/threads/${plain.id}/bot-search`, { query: "배포" })).status, 403);
    db.close();
  });

  it("does not lose the role's history to a memory that changes often", async () => {
    const { create, files, db } = setup();
    const { bot } = await create("릴리즈");
    for (let i = 0; i < 70; i++) files.write(bot.id, "memory", `- ${i}`, "bot");
    assert.equal(files.history(bot.id, "role").length, 1);
    const memory = files.history(bot.id, "memory");
    assert.equal(memory.length, 50);
    assert.equal(memory.at(-1)!.previous, "- 19", "the oldest one still knows what came before it");
    files.revert(bot.id, memory.at(-1)!.id);
    assert.equal(files.read(bot.id, "memory"), "- 19");
    assert.match(files.read(bot.id, "role"), /릴리즈의 일/);
    db.close();
  });
});

describe("Hermes schedules", () => {
  it("takes only what Bridge can repeat exactly", () => {
    const cron = (expr: string) => convertSchedule({ kind: "cron", expr });
    assert.deepEqual(cron("5 9 * * *"), { daily_time: "09:05", interval_minutes: 1440 });
    assert.deepEqual(cron("*/15 * * * *"), { daily_time: null, interval_minutes: 15 });
    assert.deepEqual(cron("0 */6 * * *"), { daily_time: null, interval_minutes: 360 });
    assert.deepEqual(cron("0 * * * *"), { daily_time: null, interval_minutes: 60 });
    assert.deepEqual(convertSchedule({ kind: "interval", minutes: 90 }), { daily_time: null, interval_minutes: 90 });
    assert.deepEqual(cron("0 9 * * 1-5"), { daily_time: "09:00", interval_minutes: 1440, days: "1,2,3,4,5" });
    assert.deepEqual(cron("30 8 * * 0,6"), { daily_time: "08:30", interval_minutes: 1440, days: "6,7" });
    assert.deepEqual(cron("0 9 * * 0-6"), { daily_time: "09:00", interval_minutes: 1440 });
    for (const expr of ["0 9 * * MON", "0 9 * * 5-1", "0 9 1 * 1", "0 9 1 * *", "0 9,18 * * *", "*/7 * * * *", "0 */5 * * *", "*/2 * * * *", "0 25 * * *", "@daily"]) assert.equal(cron(expr), null, expr);
    assert.equal(convertSchedule({ kind: "interval", minutes: 1 }), null);
    assert.equal(convertSchedule({ kind: "interval", minutes: 43_200 }), null);
    assert.equal(convertSchedule({ kind: "once", run_at: "2026-12-30T09:00:00" }), null);
  });
});

const CANARY = "CANARY-do-not-read";

/** Made at run time: a committed .env would be ignored by git and the test would then prove nothing. */
function fakeProfile(dir: string): string {
  const folder = path.join(dir, "profiles", "helper");
  const put = (rel: string, text: string) => {
    const file = path.join(folder, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  put("SOUL.md", `문서를 챙기는 도우미다.\n${"- 규칙\n".repeat(1_200)}`);
  put("memories/MEMORY.md", "문서는 docs 폴더에 있다\n§\n빌드는 두 단계다\n먼저 타입 검사\n§\npassword: hunter22hunter22");
  put("memories/USER.md", "짧은 답을 좋아한다\n§\n아침 9시에 일을 시작한다");
  put("skills/docs/check-links/SKILL.md", "---\nname: check-links\ndescription: 문서의 끊긴 주소를 찾을 때\n---\n1. `terminal`로 scripts/run.sh를 돌린다.\n2. 결과를 `text_to_speech`로 읽어 준다.");
  put("skills/docs/check-links/scripts/run.sh", "echo ok");
  put("skills/docs/check-links/references/notes.md", `주소 확인에 쓰는 값\napi_key = ${"q1w2e3r4".repeat(3)}`);
  put("skills/docs/check-links/scripts/.env", CANARY);
  put("skills/docs/check-links/references/api-token.txt", CANARY);
  put("skills/browse/SKILL.md", "---\nname: browse\ndescription: 화면을 볼 때\nmetadata:\n  hermes:\n    requires_toolsets: [browser]\n---\n브라우저에서 확인한다.");
  put("skills/stock/SKILL.md", "---\nname: stock-skill\ndescription: 기본으로 있던 것\n---\n그대로 한다.");
  put("skills/hubby/SKILL.md", "---\nname: hubby\ndescription: 받은 것\n---\n그대로 한다.");
  put("skills/.bundled_manifest", "stock-skill:abc\n");
  put("skills/.hub/lock.json", JSON.stringify({ version: 1, installed: { hubby: { install_path: "hubby" } } }));
  put("cron/jobs.json", JSON.stringify({
    jobs: [
      { name: "아침 정리", prompt: "어제 일을 정리한다", schedule: { kind: "cron", expr: "0 9 * * *", display: "0 9 * * *" }, enabled: true, skills: ["docs/check-links"], script: "gate.py", timezone: "America/New_York", deliver: "telegram:123", repeat: { times: 3, completed: 1 } },
      { name: "평일 확인", prompt: "확인한다", schedule: { kind: "cron", expr: "0 9 * * 1-5", display: "0 9 * * 1-5" }, enabled: true },
      ...Array.from({ length: 6 }, (_, i) => ({ name: `간격 ${i}`, prompt: "본다", schedule: { kind: "interval", minutes: 30 + i }, enabled: true })),
      { name: "감시", prompt: "", schedule: { kind: "interval", minutes: 10 }, no_agent: true, script: "watch.sh" },
      { name: "한 번", prompt: "알린다", schedule: { kind: "once", run_at: "2026-12-30T09:00:00" } },
    ],
  }));
  const secrets = [".env", "auth.json", "config.yaml"].map((n) => put(n, CANARY));
  fs.mkdirSync(path.join(folder, "skills/linked"));
  fs.symlinkSync("../../.env", path.join(folder, "skills/linked/SKILL.md"));
  fs.symlinkSync("../../../../.env", path.join(folder, "skills/docs/check-links/references/link.md"));
  for (const f of secrets) fs.chmodSync(f, 0o000);
  return folder;
}

const snapshot = (dir: string): string[] =>
  fs.readdirSync(dir, { recursive: true, withFileTypes: true }).map((e) => {
    const st = fs.lstatSync(path.join(e.parentPath, e.name));
    return `${path.join(e.parentPath, e.name)} ${st.size} ${st.mtimeMs} ${st.mode}`;
  }).sort();
const everyByte = (dir: string): string =>
  fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => fs.readFileSync(path.join(e.parentPath, e.name), "latin1")).join("\n");

describe("importing a Hermes profile", () => {
  it("shows what comes in, makes the bot from it and leaves the folder and its credentials alone", async () => {
    const { call, fields, files, db, dir, dataDir } = setup();
    const folder = fakeProfile(dir);
    const before = snapshot(folder);
    files.write("00000000-0000-4000-8000-000000000000", "user", "- 짧은 답을 좋아한다", "user");

    const preview = await call("POST", "/api/bots/import/hermes/preview", { folder });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const p = preview.body;
    assert.equal(p.name, "helper");
    assert.equal(p.memory, "- 문서는 docs 폴더에 있다\n- 빌드는 두 단계다\n  먼저 타입 검사");
    assert.equal(p.dropped, 1);
    assert.equal(p.userAdded, 1);
    const skills = Object.fromEntries(p.skills.map((s: { name: string }) => [s.name, s]));
    assert.deepEqual(Object.keys(skills).sort(), ["browse", "check-links", "hubby", "stock-skill"]);
    assert.deepEqual(skills["check-links"].missingTools, ["text_to_speech"], "terminal has a counterpart here");
    assert.deepEqual([skills["check-links"].files, skills["check-links"].skippedFiles], [1, 4]);
    assert.deepEqual(skills.browse.missingTools, ["browser"]);
    assert.deepEqual([skills["stock-skill"].stock, skills.hubby.stock, skills.browse.stock], [true, true, false]);
    assert.equal(p.schedules.length, 8);
    assert.equal(p.schedules[1].days, "1,2,3,4,5");
    assert.equal(p.schedules[0].notes.length, 4);
    assert.match(p.schedules[0].prompt, /^먼저 스킬 check-links/);
    assert.equal(p.left.filter((l: string) => /^예약 (감시|한 번):/.test(l)).length, 2);
    assert.equal(db.listBots().length, 0, "a preview makes nothing");

    const made = await call("POST", "/api/bots/import/hermes", { ...fields, name: "문서 도우미", folder, digest: p.digest, skills: ["check-links"], user: true });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const id = made.body.bot.id;
    assert.ok(files.read(id, "role").length > 4_000);
    assert.deepEqual(files.skills(id).map((s) => s.name), ["check-links"]);
    assert.deepEqual(files.skillFiles(id, "check-links"), ["scripts/run.sh"]);
    assert.equal(files.readShared(), "- 짧은 답을 좋아한다\n- 아침 9시에 일을 시작한다");
    const schedules = db.listSchedules().filter((s: ScheduleRecord) => s.bot_id === id);
    assert.equal(schedules.length, 8);
    assert.ok(schedules.every((s) => !s.enabled), "none of them runs until the user turns it on");

    assert.deepEqual(snapshot(folder), before, "the profile is untouched");
    db.close();
    for (const text of [JSON.stringify(p), everyByte(dataDir)]) {
      assert.ok(text.includes("check-links"), "the search below looks at the right text");
      assert.ok(!text.includes(CANARY));
      assert.ok(!text.includes("hunter22"));
      assert.ok(!text.includes("q1w2e3r4"), "a file with a key in its text stays behind");
    }
  });

  it("asks again when the folder changed, and makes nothing when something does not fit", async () => {
    const { call, fields, files, db, dir, dataDir } = setup();
    const folder = fakeProfile(dir);
    const body = { ...fields, name: "문서", folder, skills: [], user: true };
    const first = (await call("POST", "/api/bots/import/hermes/preview", { folder })).body;
    fs.writeFileSync(path.join(folder, "SOUL.md"), "다른 역할");
    assert.equal((await call("POST", "/api/bots/import/hermes", { ...body, digest: first.digest })).status, 409);
    files.write("00000000-0000-4000-8000-000000000000", "user", "가".repeat(BOT_FILE_LIMITS.user - 5), "user");
    const second = (await call("POST", "/api/bots/import/hermes/preview", { folder })).body;
    assert.equal(second.userFits, false);
    assert.equal((await call("POST", "/api/bots/import/hermes", { ...body, digest: second.digest })).status, 400);
    assert.equal(db.listBots().length, 0);
    assert.deepEqual(fs.readdirSync(path.join(dataDir, "bots")).sort(), ["USER.md", "user-history.jsonl"]);
    assert.equal((await call("POST", "/api/bots/import/hermes", { ...body, digest: second.digest, user: false })).status, 201);
    db.close();
  });

  it("says so when the folder is missing, relative or not a profile", async () => {
    const { call, db, dir } = setup();
    for (const folder of ["", "relative/path", path.join(dir, "nope"), dir]) {
      assert.equal((await call("POST", "/api/bots/import/hermes/preview", { folder })).status, 400, folder);
    }
    process.env.HERMES_HOME = path.join(root, "elsewhere");
    try {
      const outside = await call("POST", "/api/bots/import/hermes/preview", { folder: fakeProfile(dir) });
      assert.match(outside.body.error, /홈 폴더 안/);
    } finally {
      process.env.HERMES_HOME = root;
    }
    db.close();
  });

  it("lists profile folders by name", () => {
    const dir = path.join(root, "home-list");
    fakeProfile(dir);
    assert.deepEqual(findHermesProfiles(dir).map((p) => p.name), ["helper"]);
    assert.deepEqual(findHermesProfiles(path.join(root, "none")), []);
  });

  it("adds only user items that are not there yet", () => {
    assert.deepEqual(mergeUserItems("소개 글\n- 하나\n- 둘\n  이어짐", ["- 둘\n  이어짐", "- 셋"]), { text: "소개 글\n- 하나\n- 둘\n  이어짐\n- 셋", added: 1 });
  });
});
