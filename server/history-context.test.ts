import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  isHistoryInjectEnabled,
  isHistoryWikiEnabled,
  loadHistoryDecisionsBlock,
  loadHistoryProjectRules,
  mapHistoryProject as mapWithRules,
} from "./history-context.js";

function createTestHistoryDb(dir: string): string {
  const dbPath = path.join(dir, "history.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE records (
      rid INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT UNIQUE,
      source TEXT,
      kind TEXT,
      org TEXT,
      project TEXT,
      ts TEXT,
      text TEXT,
      meta TEXT
    );
    CREATE INDEX idx_records_source ON records(source, org, project, ts);
  `);
  const insert = db.prepare(
    "INSERT INTO records (id, source, kind, org, project, ts, text, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  );
  insert.run(
    "dec-1",
    "decision",
    "summary",
    "personal",
    "agent-orchestration",
    "2026-12-21T12:00:00+09:00",
    "결정: 자동검증은 외부 파일 수정 도구 호출도 감지한다\n이유: git repo 밖 문서 수정이 누락됨",
    JSON.stringify({ evidence: ["ev-1", "ev-2"] })
  );
  insert.run(
    "dec-old",
    "decision",
    "summary",
    "personal",
    "agent-orchestration",
    "2026-12-10T12:00:00+09:00",
    "결정: 예전 규칙\n이유: 교체됨",
    JSON.stringify({ status: "superseded" })
  );
  insert.run(
    "dec-company-leak",
    "decision",
    "summary",
    "personal",
    "agent-orchestration",
    "2026-12-20T12:00:00+09:00",
    "결정: 회사 내부 키 관련\n이유: 누출 방지 테스트",
    JSON.stringify({ company_hint: true })
  );
  insert.run(
    "dec-desktop",
    "decision",
    "summary",
    "personal",
    "desktop",
    "2026-12-21T12:00:00+09:00",
    "결정: 서버 백업은 매일 새벽에 돌린다\n이유: 낮 부하 회피",
    JSON.stringify({ evidence: ["ev-main"] })
  );
  insert.run(
    "dec-acme",
    "decision",
    "summary",
    "company",
    "web-app",
    "2026-12-20T12:00:00+09:00",
    "결정: 결제 화면을 새 버전으로 바꾼다\n이유: 시험 통과",
    JSON.stringify({ evidence: ["ev-acme"], status: "disputed" })
  );
  db.close();
  fs.writeFileSync(path.join(path.dirname(dbPath), "bridge-projects.json"), JSON.stringify(RULES));
  return dbPath;
}

const RULES = {
  companyRoots: ["Desktop/acme"],
  companyFolders: ["client work"],
  groups: { club: { prefix: "club" }, COURSE: { prefix: "course", alias: { 기말과제: "final" } } },
  renames: { "old-name": "new-name" },
};

test("mapHistoryProject applies the personal folder rules", () => {
  const mapHistoryProject = (cwd: string) => mapWithRules(cwd, RULES);
  assert.equal(mapWithRules("/Users/me/Desktop/acme/web_app", loadHistoryProjectRules("/no/such/file")).org, "personal");
  assert.equal(mapHistoryProject("/private/tmp/claude-501/-Users-me-Desktop-acme-web-app/x").project, "web-app");
  assert.deepEqual(mapHistoryProject("/Users/me/Desktop/client work/a"), { org: "company", project: "client-work", isMainHub: false });
  assert.equal(mapHistoryProject("/Users/me/Desktop/COURSE/기말과제").project, "course-final");
  assert.deepEqual(mapHistoryProject("/Users/me/Desktop"), {
    org: "personal",
    project: "desktop",
    isMainHub: true,
  });
  assert.deepEqual(mapHistoryProject("/Users/me/Desktop/acme/web_app"), {
    org: "company",
    project: "web-app",
    isMainHub: false,
  });
  assert.deepEqual(
    mapHistoryProject("/Users/me/Desktop/Projects/agent-orchestration/.bridge-worktrees/abc"),
    {
      org: "personal",
      project: "agent-orchestration",
      isMainHub: false,
    }
  );
  assert.deepEqual(
    mapHistoryProject("/Users/me/Desktop/Projects/Spring/club/score-server"),
    {
      org: "personal",
      project: "club-score-server",
      isMainHub: false,
    }
  );
  assert.deepEqual(mapHistoryProject("/Users/me/Desktop/Projects/old-name"), {
    org: "personal",
    project: "new-name",
    isMainHub: false,
  });
});

test("loadHistoryDecisionsBlock prefers Living State Wiki when present and respects BRIDGE_HISTORY_WIKI=off fallback", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-histctx-"));
  try {
    const dbPath = createTestHistoryDb(tmp);
    const wikiDir = path.join(tmp, "wiki");
    fs.mkdirSync(path.join(wikiDir, "personal"), { recursive: true });
    fs.writeFileSync(
      path.join(wikiDir, "personal", "agent-orchestration.md"),
      [
        "# agent-orchestration 상태 페이지 (personal)",
        "## 현재 상태",
        "- 2026-12-21 커밋: feat: wiki [commit 613aca4]",
        "## 유효한 결정",
        "- 2026-12-21 위키 우선 주입 [id dec-1, 근거 ev-1]",
        "## My Notes",
        "- 수동 메모 보존",
      ].join("\n"),
      "utf8"
    );

    const wikiRes = loadHistoryDecisionsBlock({
      cwd: "/Users/me/Desktop/Projects/agent-orchestration",
      provider: "agy",
      dbPath,
      wikiDir,
    });
    assert.equal(wikiRes.sourceKind, "wiki");
    assert.equal(wikiRes.count, 3);
    assert.match(wikiRes.block, /프로젝트 상태 페이지/);
    assert.match(wikiRes.block, /위키 우선 주입/);
    assert.match(wikiRes.block, /수동 메모 보존/);

    const fallbackRes = loadHistoryDecisionsBlock({
      cwd: "/Users/me/Desktop/Projects/agent-orchestration",
      provider: "agy",
      dbPath,
      wikiDir,
      env: { BRIDGE_HISTORY_WIKI: "off" },
    });
    assert.equal(fallbackRes.sourceKind, "decisions");
    assert.equal(fallbackRes.count, 1);
    assert.match(fallbackRes.block, /자동검증은 외부 파일 수정 도구 호출도 감지한다/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("loadHistoryDecisionsBlock falls back to project decisions for AGY and filters superseded/company_hint", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-histctx-"));
  try {
    const dbPath = createTestHistoryDb(tmp);
    const res = loadHistoryDecisionsBlock({
      cwd: "/Users/me/Desktop/Projects/agent-orchestration",
      provider: "agy",
      dbPath,
      wikiDir: path.join(tmp, "no-wiki"),
    });
    assert.equal(res.sourceKind, "decisions");
    assert.equal(res.count, 1);
    assert.match(res.block, /자동검증은 외부 파일 수정 도구 호출도 감지한다/);
    assert.match(res.block, /\[id dec-1, 근거 ev-1 외 1\]/);
    assert.doesNotMatch(res.block, /예전 규칙/);
    assert.doesNotMatch(res.block, /회사 내부 키/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("loadHistoryDecisionsBlock injects cross-project personal decisions for Main (Desktop) on AGY and postCompact", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-histctx-"));
  try {
    const dbPath = createTestHistoryDb(tmp);
    const res = loadHistoryDecisionsBlock({
      cwd: "/Users/me/Desktop",
      provider: "agy",
      dbPath,
      wikiDir: path.join(tmp, "no-wiki"),
    });
    assert.equal(res.sourceKind, "decisions");
    assert.equal(res.count, 2);
    assert.match(res.block, /서버 백업은 매일 새벽에 돌린다/);
    assert.match(res.block, /\[agent-orchestration\] 자동검증은 외부 파일 수정/);
    assert.doesNotMatch(res.block, /결제 화면을 새 버전으로/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("loadHistoryDecisionsBlock skips Claude fresh starts (hook handles both Main and projects) but injects postCompact", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-histctx-"));
  try {
    const dbPath = createTestHistoryDb(tmp);
    const wikiDir = path.join(tmp, "no-wiki");
    const freshProj = loadHistoryDecisionsBlock({
      cwd: "/Users/me/Desktop/acme/web_app",
      provider: "claude",
      dbPath,
      wikiDir,
    });
    assert.equal(freshProj.count, 0);
    assert.equal(freshProj.skippedReason, "claude_hook_handles");

    const freshMain = loadHistoryDecisionsBlock({
      cwd: "/Users/me/Desktop",
      provider: "claude",
      dbPath,
      wikiDir,
    });
    assert.equal(freshMain.count, 0);
    assert.equal(freshMain.skippedReason, "claude_hook_handles");

    const afterCompact = loadHistoryDecisionsBlock({
      cwd: "/Users/me/Desktop/acme/web_app",
      provider: "claude",
      postCompact: true,
      dbPath,
      wikiDir,
    });
    assert.equal(afterCompact.count, 1);
    assert.match(afterCompact.block, /컨텍스트 압축 직후/);
    assert.match(afterCompact.block, /\(검토 대기\)/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("decisions of one day keep the order of the log, most important first", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-history-order-"));
  try {
    const dbPath = createTestHistoryDb(dir);
    const db = new DatabaseSync(dbPath);
    const insert = db.prepare("INSERT INTO records (id, source, kind, org, project, ts, text, meta) VALUES (?, 'decision', 'summary', 'personal', ?, ?, ?, '{}')");
    for (const n of [1, 2, 3]) insert.run(`day-${n}`, "order-app", "2026-12-22T12:00:00+09:00", `결정: ${n}번째로 중요한 일`);
    insert.run("day-before", "order-app", "2026-12-20T12:00:00+09:00", "결정: 그제 정한 일");
    db.close();
    for (const cwd of ["/Users/x/Desktop/Projects/order-app", "/Users/x/Desktop"]) {
      const { block } = loadHistoryDecisionsBlock({ cwd, provider: "agy", dbPath, env: { BRIDGE_HISTORY_WIKI: "off" } });
      const at = ["1번째로", "2번째로", "3번째로", "그제 정한"].map((t) => block.indexOf(t));
      assert.ok(at.every((i) => i >= 0), `${cwd}: ${at}`);
      assert.deepEqual(at, [...at].sort((a, b) => a - b), cwd);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("same-day decisions come first, newest on top, and retire once the day's log exists", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-hist-today-"));
  try {
    const dbPath = createTestHistoryDb(tmp);
    const now = new Date();
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const item = (org: string, project: string, decision: string, hh: string) => ({ org, project, decision, at: `${day}T${hh}:00:00.000+09:00`, evidence: ["ev1"] });
    fs.mkdirSync(path.join(tmp, "state"));
    fs.writeFileSync(
      path.join(tmp, "state", "today-decisions.json"),
      JSON.stringify({ date: day, decisions: [item("personal", "notes-app", "첫 결정", "09"), item("personal", "notes-app", "나중 결정", "11"), item("company", "web-app", "회사 결정", "10")] })
    );
    const load = (cwd: string, provider = "agy", postCompact = false) =>
      loadHistoryDecisionsBlock({ cwd, provider, postCompact, dbPath, wikiDir: path.join(tmp, "no-wiki") });

    // A new project with no history yet still gets today's decisions.
    const fresh = load("/Users/me/Desktop/Projects/notes-app");
    assert.equal(fresh.sourceKind, "today");
    assert.ok(fresh.block.indexOf("나중 결정") < fresh.block.indexOf("첫 결정"));

    const main = load("/Users/me/Desktop");
    assert.match(main.block, /\[notes-app\] 나중 결정/);
    assert.doesNotMatch(main.block, /회사 결정/);

    // Claude gets it from its own SessionStart hook, so Bridge adds it only after a compaction.
    assert.equal(load("/Users/me/Desktop/Projects/notes-app", "claude").block, "");
    assert.match(load("/Users/me/Desktop/Projects/notes-app", "claude", true).block, /나중 결정/);

    fs.mkdirSync(path.join(tmp, "decisions"));
    fs.writeFileSync(path.join(tmp, "decisions", `${day}.json`), "{}");
    assert.equal(load("/Users/me/Desktop/Projects/notes-app").block, "");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("kill switch env vars toggle injection and wiki mode", () => {
  assert.equal(isHistoryInjectEnabled({}), true);
  assert.equal(isHistoryInjectEnabled({ BRIDGE_HISTORY_INJECT: "off" }), false);
  assert.equal(isHistoryInjectEnabled({ BRIDGE_HISTORY_INJECT: "0" }), false);
  assert.equal(isHistoryInjectEnabled({ BRIDGE_HISTORY_INJECT: "on" }), true);

  assert.equal(isHistoryWikiEnabled({}), true);
  assert.equal(isHistoryWikiEnabled({ BRIDGE_HISTORY_WIKI: "off" }), false);
  assert.equal(isHistoryWikiEnabled({ BRIDGE_HISTORY_WIKI: "0" }), false);
  assert.equal(isHistoryWikiEnabled({ BRIDGE_HISTORY_WIKI: "on" }), true);
});
