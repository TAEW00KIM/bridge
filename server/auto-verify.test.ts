import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getGitCommitDiff, getGitSnapshot, type GitSnapshot } from "./git.js";
import { buildGitChangeDigest, extractEditedTargetsFromTools, shouldRunAutoVerify } from "./orchestrator.js";
import type { ToolEventItem } from "./types.js";

function gitSnap(overrides: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    isGit: true,
    branch: "main",
    headSha: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
    statusShort: "",
    changedFiles: [],
    diff: "",
    truncated: false,
    ...overrides,
  };
}

test("shouldRunAutoVerify skips pure read/question turn with unchanged git", () => {
  const before = gitSnap();
  const after = gitSnap();
  const tools: ToolEventItem[] = [
    { id: "1", name: "read_file", summary: "파일 읽기: README.md", status: "done" },
    { id: "2", name: "run_command", summary: "Bash: git status", status: "done" },
  ];
  const res = shouldRunAutoVerify({ beforeGit: before, afterGit: after, toolEvents: tools });
  assert.equal(res.run, false);
  assert.equal(res.reason, "no_change");
  assert.deepEqual(res.editedTargets, []);
});

test("shouldRunAutoVerify triggers when files outside git cwd are edited via write_file/edit_file", () => {
  const before = gitSnap();
  const after = gitSnap();
  const tools: ToolEventItem[] = [
    {
      id: "1",
      name: "write_file",
      summary: "파일 수정: index.html",
      signature: "/Users/me/work/slides/index.html|len:1200:<html>",
      status: "done",
    },
    {
      id: "2",
      name: "edit_file",
      summary: "파일 수정: index.html",
      signature: "/Users/me/work/slides/index.html|old",
      status: "done",
    },
  ];
  const res = shouldRunAutoVerify({ beforeGit: before, afterGit: after, toolEvents: tools });
  assert.equal(res.run, true);
  assert.equal(res.reason, "edit_tool");
  assert.deepEqual(res.editedTargets, [
    "/Users/me/work/slides/index.html",
  ]);
});

test("shouldRunAutoVerify triggers when existing untracked file is edited in-place", () => {
  const before = gitSnap({ statusShort: "?? draft.md", changedFiles: ["?? draft.md"] });
  const after = gitSnap({ statusShort: "?? draft.md", changedFiles: ["?? draft.md"] });
  const tools: ToolEventItem[] = [
    {
      id: "1",
      name: "Edit",
      summary: "파일 수정: draft.md",
      signature: "/repo/draft.md|old line",
      status: "done",
    },
  ];
  const res = shouldRunAutoVerify({ beforeGit: before, afterGit: after, toolEvents: tools });
  assert.equal(res.run, true);
  assert.equal(res.reason, "edit_tool");
});

test("shouldRunAutoVerify triggers when primary commits changes inside the same turn", () => {
  const before = gitSnap({ headSha: "1111111111111111111111111111111111111111" });
  const after = gitSnap({ headSha: "2222222222222222222222222222222222222222" });
  assert.notEqual(buildGitChangeDigest(before), buildGitChangeDigest(after));
  const res = shouldRunAutoVerify({ beforeGit: before, afterGit: after, toolEvents: [] });
  assert.equal(res.run, true);
  assert.equal(res.reason, "git_changed");
});

test("shouldRunAutoVerify ignores failed file-edit tools when git is unchanged", () => {
  const before = gitSnap();
  const after = gitSnap();
  const tools: ToolEventItem[] = [
    {
      id: "1",
      name: "edit_file",
      summary: "파일 수정: broken.ts",
      signature: "/repo/broken.ts|missing",
      status: "error",
    },
  ];
  const res = shouldRunAutoVerify({ beforeGit: before, afterGit: after, toolEvents: tools });
  assert.equal(res.run, false);
  assert.equal(res.reason, "no_change");
});

test("extractEditedTargetsFromTools supports Codex file_change and deduplicates targets", () => {
  const targets = extractEditedTargetsFromTools([
    { id: "1", name: "file_change", summary: "file_change", status: "done" },
    { id: "2", name: "Write", summary: "파일 쓰기: a.ts", signature: "/repo/a.ts|len:10:const x=1", status: "done" },
    { id: "3", name: "Edit", summary: "파일 수정: a.ts", signature: "/repo/a.ts|const x=1", status: "done" },
  ]);
  assert.deepEqual(targets, ["file_change", "/repo/a.ts"]);
});

test("getGitSnapshot records headSha and getGitCommitDiff returns committed changes", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-autoverify-"));
  try {
    const run = (args: string[]) =>
      execFileSync("git", args, {
        cwd: tmp,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });
    run(["init", "-b", "main"]);
    fs.writeFileSync(path.join(tmp, "a.txt"), "v1\n");
    run(["add", "a.txt"]);
    run(["commit", "-m", "init"]);

    const before = await getGitSnapshot(tmp);
    assert.equal(before.isGit, true);
    assert.ok(before.headSha && before.headSha.length >= 40);

    fs.writeFileSync(path.join(tmp, "a.txt"), "v2\n");
    run(["add", "a.txt"]);
    run(["commit", "-m", "update"]);

    const after = await getGitSnapshot(tmp);
    assert.notEqual(before.headSha, after.headSha);
    assert.equal(after.statusShort, "");
    assert.equal(after.diff, "");

    const check = shouldRunAutoVerify({ beforeGit: before, afterGit: after, toolEvents: [] });
    assert.equal(check.run, true);
    assert.equal(check.reason, "git_changed");

    const commitDiff = await getGitCommitDiff(tmp, before.headSha!, after.headSha!);
    assert.match(commitDiff.logStat, /update/);
    assert.match(commitDiff.diff, /\+v2/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
