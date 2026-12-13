import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BridgeDB } from "./db.js";
import { createThreadWorktree } from "./git.js";
import { Orchestrator } from "./orchestrator.js";
import { describeSpawnError } from "./adapters/proc.js";
import type { StreamEvent } from "./types.js";

const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-wt-restore-")));
after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

let seq = 0;
async function setup() {
  seq += 1;
  const repo = path.join(tmpRoot, `repo-${seq}`);
  fs.mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"]);
  const db = new BridgeDB(path.join(tmpRoot, `db-${seq}.sqlite`));
  const orchestrator = new Orchestrator(db);
  const project = db.createProject({ name: `p${seq}`, cwd: repo });
  const wt = await createThreadWorktree(repo, `wt${seq}`);
  const thread = db.createThread({
    project_id: project.id,
    title: "worktree session",
    worktree_path: wt.worktreePath,
    worktree_branch: wt.branch,
  });
  const events: StreamEvent[] = [];
  orchestrator.subscribe(thread.id, (ev) => events.push(ev));
  return { repo, db, orchestrator, project, thread, wt, events };
}

function cwdNotes(db: BridgeDB, threadId: string) {
  return db.listTurns(threadId).filter((t) => t.role === "system" && t.prompt === "/cwd");
}

describe("Run folder when a session's worktree was deleted", () => {
  it("keeps an existing worktree as is, with no note", async () => {
    const { db, orchestrator, thread, wt } = await setup();
    assert.equal(await orchestrator.prepareRunCwd(thread.id), wt.worktreePath);
    assert.equal(cwdNotes(db, thread.id).length, 0);
  });

  it("rebuilds the worktree from its branch after `git worktree remove`, keeping the branch's commits", async () => {
    const { repo, db, orchestrator, thread, wt } = await setup();
    git(wt.worktreePath, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "work on branch"]);
    git(repo, ["worktree", "remove", "--force", wt.worktreePath]);
    assert.equal(fs.existsSync(wt.worktreePath), false);

    const cwd = await orchestrator.prepareRunCwd(thread.id);
    assert.equal(cwd, wt.worktreePath);
    assert.ok(fs.existsSync(wt.worktreePath));
    assert.equal(git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), wt.branch);
    assert.equal(git(cwd, ["log", "-1", "--format=%s"]).trim(), "work on branch");
    const notes = cwdNotes(db, thread.id);
    assert.equal(notes.length, 1);
    assert.match(notes[0].response, /다시 만들었습니다/);
    assert.equal(db.getThread(thread.id)?.worktree_path, wt.worktreePath, "the thread keeps its worktree");
  });

  it("rebuilds after the folder was deleted with rm -rf (still registered in git)", async () => {
    const { db, orchestrator, thread, wt } = await setup();
    fs.rmSync(wt.worktreePath, { recursive: true, force: true });
    const cwd = await orchestrator.prepareRunCwd(thread.id);
    assert.equal(cwd, wt.worktreePath);
    assert.equal(git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), wt.branch);
    assert.equal(cwdNotes(db, thread.id).length, 1);
  });

  it("falls back to the project folder when the branch is gone too, says so once, and stops pointing at the worktree", async () => {
    const { repo, db, orchestrator, thread, wt, events } = await setup();
    git(repo, ["worktree", "remove", "--force", wt.worktreePath]);
    git(repo, ["branch", "-D", wt.branch]);

    const cwd = await orchestrator.prepareRunCwd(thread.id);
    assert.equal(cwd, repo);
    assert.equal(fs.existsSync(wt.worktreePath), false, "no folder is created for a missing branch");
    const notes = cwdNotes(db, thread.id);
    assert.equal(notes.length, 1);
    assert.ok(notes[0].response.includes(wt.worktreePath) && notes[0].response.includes(repo), notes[0].response);
    assert.match(notes[0].response, /프로젝트 폴더/);
    const after = db.getThread(thread.id);
    assert.equal(after?.worktree_path, null);
    assert.equal(after?.worktree_branch, null);
    assert.ok(events.some((e) => e.type === "thread_updated"), "the UI drops the worktree label");
    assert.ok(events.some((e) => e.type === "turn_done" && e.turn.prompt === "/cwd"), "the note reaches the open transcript");

    assert.equal(await orchestrator.prepareRunCwd(thread.id), repo);
    assert.equal(cwdNotes(db, thread.id).length, 1, "the next run does not repeat the note");
  });

  it("names the missing folder when a CLI cannot start because its cwd is gone", async () => {
    const missing = path.join(tmpRoot, "gone");
    const err = await new Promise<Error>((resolve) => {
      const child = spawn(process.execPath, ["-e", "0"], { cwd: missing });
      child.on("error", resolve);
    });
    assert.match(err.message, /ENOENT/);
    const msg = describeSpawnError(err, missing);
    assert.ok(msg.includes("작업 폴더가 없어") && msg.includes(missing), msg);
    assert.equal(describeSpawnError(err, tmpRoot), err.message, "unchanged when the folder exists");
  });
});
