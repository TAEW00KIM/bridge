import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildReviewQueue, parseGitPorcelainSummary, type GitReviewSummary } from "./review-queue.js";
import { createApp } from "./index.js";
import type { ProjectRecord, ThreadRecord } from "./types.js";

const tmpFiles: string[] = [];

afterEach(() => {
  for (const f of tmpFiles.splice(0)) {
    fs.rmSync(f, { force: true });
    fs.rmSync(`${f}-wal`, { force: true });
    fs.rmSync(`${f}-shm`, { force: true });
  }
});

function fakeThread(id: string, overrides: Partial<ThreadRecord> = {}): ThreadRecord & { running: boolean; waitingApproval: boolean } {
  return {
    id,
    project_id: "proj-1",
    title: id,
    mode: "single",
    primary_provider: "claude",
    primary_model: "opus",
    primary_effort: "medium",
    primary_sid: null,
    verifier_provider: "codex",
    verifier_model: "gpt-6.1-sol",
    verifier_effort: "medium",
    verifier_sid: null,
    auto_verify: 0,
    allow_tests: 1,
    verify_recipient: "agent",
    claude_perm_mode: "auto",
    pinned: 0,
    archived: 0,
    worktree_path: null,
    worktree_branch: null,
    created_at: "2026-12-16T01:00:00.000Z",
    updated_at: "2026-12-16T01:00:00.000Z",
    running: false,
    waitingApproval: false,
    ...overrides,
  };
}

const PROJ: ProjectRecord = {
  id: "proj-1",
  name: "Bridge",
  cwd: "/tmp/shared-repo",
  group_name: "개발",
  extra_dirs_json: "[]",
  instructions: "",
  default_mode: "single",
  default_provider: "claude",
  created_at: "2026-12-16T00:00:00.000Z",
};

describe("review-queue", () => {
  it("parses git status porcelain into staged, unstaged, and untracked counts", () => {
    const summary = parseGitPorcelainSummary(
      "bridge/feat-1",
      ["M  server/a.ts", " M server/b.ts", "MM server/c.ts", "?? server/new.ts"].join("\n"),
      2
    );
    assert.equal(summary.branch, "bridge/feat-1");
    assert.equal(summary.changedCount, 4);
    assert.equal(summary.stagedCount, 2);
    assert.equal(summary.unstagedCount, 2);
    assert.equal(summary.untrackedCount, 1);
    assert.equal(summary.aheadCount, 2);
  });

  it("deduplicates shared cwd changes to newest thread, keeps worktrees independent, and sorts by priority", async () => {
    const gitByCwd: Record<string, GitReviewSummary> = {
      "/tmp/shared-repo": parseGitPorcelainSummary("main", " M server/index.ts", 0),
      "/tmp/wt-1": parseGitPorcelainSummary("bridge/wt-1", "", 3),
    };
    const calls: string[] = [];

    const items = await buildReviewQueue(
      [
        {
          thread: fakeThread("older-shared", { updated_at: "2026-12-16T01:00:00.000Z" }),
          project: PROJ,
          decisionFlags: [],
          pendingPermissions: [],
          latestHandoff: null,
          lastSnippet: "old",
        },
        {
          thread: fakeThread("newest-shared", { updated_at: "2026-12-16T03:00:00.000Z" }),
          project: PROJ,
          decisionFlags: [],
          pendingPermissions: [],
          latestHandoff: null,
          lastSnippet: "new",
        },
        {
          thread: fakeThread("flagged-thread", { updated_at: "2026-12-16T02:00:00.000Z" }),
          project: PROJ,
          decisionFlags: [
            {
              id: "f1",
              turnId: "t1",
              category: "scope_reduction",
              label: "범위 축소/보류",
              excerpt: "일부 생략했습니다.",
              severity: "warn",
            },
          ],
          pendingPermissions: [],
          latestHandoff: null,
          lastSnippet: "flagged",
        },
        {
          thread: fakeThread("worktree-thread", {
            worktree_path: "/tmp/wt-1",
            worktree_branch: "bridge/wt-1",
            updated_at: "2026-12-16T01:30:00.000Z",
          }),
          project: PROJ,
          decisionFlags: [],
          pendingPermissions: [],
          latestHandoff: null,
          lastSnippet: "wt",
        },
      ],
      async (cwd) => {
        calls.push(cwd);
        return gitByCwd[cwd];
      }
    );

    // Git inspected only once per unique cwd.
    assert.deepEqual(calls.sort(), ["/tmp/shared-repo", "/tmp/wt-1"]);
    // older-shared has no flags and does not own shared cwd -> excluded.
    assert.deepEqual(
      items.map((i) => i.thread.id),
      ["flagged-thread", "worktree-thread", "newest-shared"]
    );
    assert.equal(items[1].git.aheadCount, 3);
    assert.equal(items[1].isWorktree, true);
  });

  it("serves GET /api/review-queue over HTTP", async () => {
    const dbPath = path.join(os.tmpdir(), `bridge-rq-${Date.now()}.sqlite`);
    tmpFiles.push(dbPath);
    const { app, db } = createApp(dbPath);

    const proj = db.createProject({
      name: "demo",
      cwd: process.cwd(),
      default_mode: "single",
      default_provider: "claude",
    });
    const th = db.createThread({ project_id: proj.id, title: "Review Me" });
    db.createHandoff({
      thread_id: th.id,
      from_turn_id: "t1",
      to_turn_id: "t2",
      round: 1,
      verdict: "revise",
    });

    const res = await app.request("/api/review-queue");
    assert.equal(res.status, 200);
    const data = (await res.json()) as { items: Array<{ thread: { id: string }; latestVerdict: string | null }> };
    const found = data.items.find((i) => i.thread.id === th.id);
    assert.ok(found);
    assert.equal(found.latestVerdict, "revise");
  });
});
