// What git says about a folder must not get lost on the way: a long answer, a name that is not ASCII, an error.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { getGitCommitDiff, getGitSnapshot, getWorktreeLoss, listProjectFiles, mergeThreadWorktree } from "./git.js";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-git-")));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
function repo(name: string) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "first");
  return dir;
}
const worktree = (dir: string, name: string) => {
  const at = path.join(root, `${path.basename(dir)}-${name}`);
  git(dir, "worktree", "add", "-q", "-b", `bridge/${name}`, at);
  return { path: at, branch: `bridge/${name}` };
};
const commit = (at: string, file: string) => {
  fs.writeFileSync(path.join(at, file), `${file}\n`);
  git(at, "add", ".");
  git(at, "commit", "-q", "-m", file);
};
const LONG = `${"0123456789abcdef".repeat(8)}\n`.repeat(75_000);

describe("a change of more than 8 MB", () => {
  it("shows its beginning, not that nothing changed", async () => {
    const dir = repo("long");
    fs.writeFileSync(path.join(dir, "a.txt"), LONG);
    const now = await getGitSnapshot(dir);
    assert.deepEqual([now.isGit, now.changedFiles, now.truncated], [true, ["M a.txt"], true]);
    assert.match(now.diff, /^# Unstaged changes\ndiff --git a\/a\.txt b\/a\.txt\n/);
    assert.ok(now.diff.endsWith("\n\n... (truncated)"), "the iPhone app looks for these words");
    assert.ok(now.diff.length < 200_000);

    const before = git(dir, "rev-parse", "HEAD");
    git(dir, "commit", "-q", "-am", "long");
    const done = await getGitCommitDiff(dir, before);
    assert.match(done.diff, /^diff --git/);
    assert.equal(done.truncated, true);
  });

  it("says that not all is told when only the list of files is that long", async () => {
    const dir = repo("many");
    // git writes twelve characters for each of these.
    const deep = path.join(dir, "가".repeat(80), "나".repeat(80));
    fs.mkdirSync(deep, { recursive: true });
    git(dir, "config", "status.showUntrackedFiles", "all");
    for (let i = 0; i < 3300; i++) fs.writeFileSync(path.join(deep, `${"다".repeat(75)}${i}`), "");
    const now = await getGitSnapshot(dir);
    assert.deepEqual([now.truncated, now.diff], [true, ""], "the diff itself was read: it is empty");
    assert.equal((await getWorktreeLoss(dir, [{ path: dir }])).unchecked, true);
  });

  it("is also not taken for no change when git fails at it", async () => {
    const dir = repo("fails");
    fs.writeFileSync(path.join(dir, "a.txt"), "b\n");
    git(dir, "config", "diff.external", "/usr/bin/false");
    const now = await getGitSnapshot(dir);
    assert.deepEqual([now.changedFiles, now.truncated], [["M a.txt"], true]);
  });
});

describe("finding a file by its name", () => {
  it("finds Korean names, however they are put together, and names git would quote", async () => {
    const dir = repo("names");
    const names = ["환경 설정.md", "회의록".normalize("NFD") + ".txt", 'say "hi".md'];
    for (const n of names) fs.writeFileSync(path.join(dir, n), "x");
    git(dir, "add", "환경 설정.md");
    assert.deepEqual(await listProjectFiles(dir, "환경"), ["환경 설정.md"]);
    assert.deepEqual((await listProjectFiles(dir, "회의록")).map((f) => f.normalize("NFC")), ["회의록.txt"]);
    assert.deepEqual((await listProjectFiles(dir, "회의".normalize("NFD"))).length, 1);
    assert.deepEqual(await listProjectFiles(dir, '"hi'), ['say "hi".md']);
    for (const f of await listProjectFiles(dir)) assert.ok(fs.existsSync(path.join(dir, f)), f);
  });

  it("does so outside of git, too", async () => {
    const dir = path.join(root, "plain");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "회의록".normalize("NFD") + ".txt"), "x");
    assert.equal((await listProjectFiles(dir, "회의록")).length, 1);
  });
});

describe("what would be lost with worktrees", () => {
  it("counts commits that only the branches to be deleted hold, together", async () => {
    const dir = repo("shared");
    const one = worktree(dir, "one");
    commit(one.path, "b.txt");
    const two = worktree(dir, "two");
    git(two.path, "merge", "-q", "--ff-only", "bridge/one");
    assert.equal((await getWorktreeLoss(dir, [one])).unmergedCommits, 0, "the other branch still has it");
    assert.deepEqual(await getWorktreeLoss(dir, [one, two]), { changedFiles: 0, unmergedCommits: 1, unchecked: false });
    git(dir, "merge", "-q", "--ff-only", "bridge/two");
    assert.deepEqual(await getWorktreeLoss(dir, [one, two]), { changedFiles: 0, unmergedCommits: 0, unchecked: false });
  });

  it("counts a folder once that two sessions share, and nothing for one that is gone", async () => {
    const dir = repo("twice");
    const one = worktree(dir, "one");
    fs.writeFileSync(path.join(one.path, "한글.txt"), "x");
    assert.equal((await getWorktreeLoss(dir, [one, { ...one }])).changedFiles, 1);
    const gone = worktree(dir, "gone");
    git(dir, "worktree", "remove", gone.path);
    git(dir, "branch", "-D", gone.branch);
    assert.deepEqual(await getWorktreeLoss(dir, [gone]), { changedFiles: 0, unmergedCommits: 0, unchecked: false });
  });

  it("says so when git cannot tell", async () => {
    const dir = repo("broken");
    const one = worktree(dir, "one");
    fs.writeFileSync(path.join(one.path, "b.txt"), "x");
    fs.writeFileSync(git(one.path, "rev-parse", "--git-path", "index"), "no index");
    assert.equal((await getWorktreeLoss(dir, [one])).unchecked, true);
    // Merging tidies the worktree away as well.
    commit(dir, "c.txt");
    const two = worktree(dir, "two");
    commit(two.path, "d.txt");
    fs.writeFileSync(path.join(two.path, "e.txt"), "only here");
    fs.writeFileSync(git(two.path, "rev-parse", "--git-path", "index"), "no index");
    const res = await mergeThreadWorktree(dir, two.path, two.branch, {});
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /확인하지 못/);
    assert.ok(fs.existsSync(path.join(two.path, "e.txt")));
    // The same for the folder that is merged into.
    const three = worktree(dir, "three");
    commit(three.path, "f.txt");
    fs.writeFileSync(path.join(dir, ".git/index"), "no index");
    assert.match((await mergeThreadWorktree(dir, three.path, three.branch, {})).error ?? "", /메인 저장소.*확인하지 못/);
  });
});
