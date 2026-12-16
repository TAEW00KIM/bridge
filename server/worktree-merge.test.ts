import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createThreadWorktree,
  mergeThreadWorktree,
  parseMergeTreeConflicts,
  previewWorktreeMerge,
} from "./git.js";
import { createApp } from "./index.js";

const tmpPaths: string[] = [];

afterEach(() => {
  for (const p of tmpPaths.splice(0)) {
    fs.rmSync(p, { recursive: true, force: true });
    fs.rmSync(`${p}-wal`, { force: true });
    fs.rmSync(`${p}-shm`, { force: true });
  }
});

function initTempGitRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpPaths.push(dir);
  const run = (args: string[], cwd = dir) =>
    execFileSync("git", args, { cwd, stdio: "pipe" }).toString("utf8");
  run(["init", "-b", "main"]);
  run(["config", "user.name", "Test User"]);
  run(["config", "user.email", "test@example.com"]);
  fs.writeFileSync(path.join(dir, "app.txt"), "line 1\n", "utf8");
  run(["add", "app.txt"]);
  run(["commit", "-m", "initial commit"]);
  return dir;
}

describe("worktree merge-back, conflict preview, and APFS hydration", () => {
  it("parses git merge-tree conflict output", () => {
    const out = [
      "abc123",
      "CONFLICT (content): Merge conflict in server/index.ts",
      "CONFLICT (modify/delete): src/old.ts deleted in HEAD and modified in bridge/feat.",
    ].join("\n");
    assert.deepEqual(parseMergeTreeConflicts(out), ["server/index.ts", "src/old.ts"]);
  });

  it("clones node_modules via APFS CoW when present, blocks dirty merges, and squash-merges cleanly with cleanup", async () => {
    const repo = initTempGitRepo("bridge-wt-merge-");
    fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n", "utf8");
    execFileSync("git", ["add", ".gitignore"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "ignore node_modules"], { cwd: repo });
    // Seed a fake node_modules to verify hydration
    fs.mkdirSync(path.join(repo, "node_modules", "demo-pkg"), { recursive: true });
    fs.writeFileSync(path.join(repo, "node_modules", "demo-pkg", "index.js"), "module.exports = 1;\n");

    const wt = await createThreadWorktree(repo, "feat-a");
    if (process.platform === "darwin") {
      assert.equal(fs.existsSync(path.join(wt.worktreePath, "node_modules", "demo-pkg", "index.js")), true);
    }

    // Dirty worktree blocks merge preview
    fs.writeFileSync(path.join(wt.worktreePath, "feature.txt"), "hello\n", "utf8");
    const dirtyPreview = await previewWorktreeMerge(repo, wt.worktreePath, wt.branch);
    assert.equal(dirtyPreview.canMerge, false);
    assert.equal(dirtyPreview.worktreeDirtyCount, 1);

    // Commit in worktree -> clean merge preview
    execFileSync("git", ["add", "feature.txt"], { cwd: wt.worktreePath });
    execFileSync("git", ["commit", "-m", "add feature file"], { cwd: wt.worktreePath });

    const cleanPreview = await previewWorktreeMerge(repo, wt.worktreePath, wt.branch);
    assert.equal(cleanPreview.canMerge, true);
    assert.equal(cleanPreview.aheadCount, 1);
    assert.deepEqual(cleanPreview.conflicts, []);

    // Squash merge with cleanup removes worktree and applies file to main
    const merged = await mergeThreadWorktree(repo, wt.worktreePath, wt.branch, {
      mode: "squash",
      cleanup: true,
    });
    assert.equal(merged.ok, true);
    assert.equal(merged.cleanedUp, true);
    assert.ok(merged.commitHash);
    assert.equal(fs.existsSync(path.join(repo, "feature.txt")), true);
    assert.equal(fs.existsSync(wt.worktreePath), false);
  });

  it("detects merge conflicts in dry-run preview without modifying main working tree", async () => {
    const repo = initTempGitRepo("bridge-wt-conflict-");
    const wt = await createThreadWorktree(repo, "conflict-branch");

    // Divergent edits to the same line on main and worktree
    fs.writeFileSync(path.join(repo, "app.txt"), "main change\n", "utf8");
    execFileSync("git", ["commit", "-am", "main edit"], { cwd: repo });

    fs.writeFileSync(path.join(wt.worktreePath, "app.txt"), "worktree change\n", "utf8");
    execFileSync("git", ["commit", "-am", "wt edit"], { cwd: wt.worktreePath });

    const preview = await previewWorktreeMerge(repo, wt.worktreePath, wt.branch);
    assert.equal(preview.canMerge, false);
    assert.ok(preview.conflicts.length > 0);
    assert.equal(fs.readFileSync(path.join(repo, "app.txt"), "utf8"), "main change\n");
  });

  it("serves worktree merge-preview and merge endpoints and clears thread worktree columns on cleanup", async () => {
    const repo = initTempGitRepo("bridge-wt-http-");
    const dbPath = path.join(os.tmpdir(), `bridge-wt-http-${Date.now()}.sqlite`);
    tmpPaths.push(dbPath);
    const { app, db } = createApp(dbPath);

    const proj = db.createProject({ name: "wt-demo", cwd: repo, default_mode: "single", default_provider: "claude" });
    const wt = await createThreadWorktree(repo, "http-merge");
    const thread = db.createThread({
      project_id: proj.id,
      title: "WT Session",
      worktree_path: wt.worktreePath,
      worktree_branch: wt.branch,
    });

    fs.writeFileSync(path.join(wt.worktreePath, "done.txt"), "ok\n", "utf8");
    execFileSync("git", ["add", "done.txt"], { cwd: wt.worktreePath });
    execFileSync("git", ["commit", "-m", "add done.txt"], { cwd: wt.worktreePath });

    const prevRes = await app.request(`/api/threads/${thread.id}/worktree/merge-preview`);
    assert.equal(prevRes.status, 200);
    const prevJson = (await prevRes.json()) as { preview: { canMerge: boolean; aheadCount: number } };
    assert.equal(prevJson.preview.canMerge, true);
    assert.equal(prevJson.preview.aheadCount, 1);

    const mergeRes = await app.request(`/api/threads/${thread.id}/worktree/merge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "squash", cleanup: true }),
    });
    assert.equal(mergeRes.status, 200);
    const updated = db.getThread(thread.id);
    assert.equal(updated?.worktree_path, null);
    assert.equal(updated?.worktree_branch, null);
  });
});
