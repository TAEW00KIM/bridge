import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_DIFF_CHARS = 180_000;

export interface GitSnapshot {
  isGit: boolean;
  branch: string;
  headSha?: string;
  statusShort: string;
  changedFiles: string[];
  diff: string;
  truncated: boolean;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    maxBuffer: 8 * 1024 * 1024,
    timeout: 15_000,
  });
  return stdout;
}

/** The beginning of an answer too long to be read whole, with `cut`. Any other error is thrown. */
async function runGitHead(cwd: string, args: string[]): Promise<{ text: string; cut: boolean }> {
  try {
    return { text: await runGit(cwd, args), cut: false };
  } catch (err) {
    const e = err as { code?: unknown; stdout?: unknown };
    if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && typeof e.stdout === "string") return { text: e.stdout, cut: true };
    throw err;
  }
}

/** A diff for reading. When git fails at it, what came until then counts as cut: an empty text would say that nothing changed. */
const readDiff = (cwd: string, args: string[]) =>
  runGitHead(cwd, ["diff", "--no-color", ...args]).catch((err: { stdout?: unknown }) => ({ text: typeof err.stdout === "string" ? err.stdout : "", cut: true }));

const shortened = (diff: string, cut: boolean) => {
  const truncated = cut || diff.length > MAX_DIFF_CHARS;
  return { diff: truncated ? diff.slice(0, MAX_DIFF_CHARS) + "\n\n... (truncated)" : diff, truncated };
};

/** The branch a folder is on, read from the files: asked for often, so without starting git. Null outside a repository
 *  and on a commit that no branch names. */
export function branchNow(cwd: string): string | null {
  if (!cwd) return null;
  try {
    let dir = path.resolve(cwd);
    let dotGit = path.join(dir, ".git");
    while (!fs.existsSync(dotGit)) {
      const up = path.dirname(dir);
      if (up === dir) return null;
      dir = up;
      dotGit = path.join(dir, ".git");
    }
    // A worktree has a file here that names its own folder.
    if (fs.statSync(dotGit).isFile()) {
      const named = fs.readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+?)\s*$/m)?.[1];
      if (!named) return null;
      dotGit = path.resolve(dir, named);
    }
    return fs.readFileSync(path.join(dotGit, "HEAD"), "utf8").match(/^ref: refs\/heads\/(.+?)\s*$/)?.[1] ?? null;
  } catch {
    return null;
  }
}

export async function getGitCommitDiff(
  cwd: string,
  fromSha: string,
  toSha = "HEAD"
): Promise<{ logStat: string; diff: string; truncated: boolean }> {
  const range = `${fromSha}..${toSha}`;
  const [logStat, rawDiff] = await Promise.all([
    runGitHead(cwd, ["log", "--oneline", "--stat", range]).then((r) => r.text, () => ""),
    readDiff(cwd, [range]),
  ]);
  return { logStat: logStat.trimEnd(), ...shortened(rawDiff.text, rawDiff.cut) };
}

export async function getGitSnapshot(cwd: string): Promise<GitSnapshot> {
  try {
    const branch = (await runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    const [headSha, status, unstaged, staged] = await Promise.all([
      runGit(cwd, ["rev-parse", "HEAD"])
        .then((s) => s.trim())
        .catch(() => ""),
      runGitHead(cwd, ["status", "--short"]),
      readDiff(cwd, []),
      readDiff(cwd, ["--cached"]),
    ]);
    const statusShort = status.text.trimEnd();
    const changedFiles = statusShort
      ? statusShort
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
      : [];

    const combined = [
      staged.text ? `# Staged changes\n${staged.text}` : "",
      unstaged.text ? `# Unstaged changes\n${unstaged.text}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const read = shortened(combined, staged.cut || unstaged.cut);
    return {
      isGit: true,
      branch,
      headSha,
      statusShort,
      changedFiles,
      diff: read.diff,
      truncated: read.truncated || status.cut,
    };
  } catch {
    return {
      isGit: false,
      branch: "",
      headSha: "",
      statusShort: "",
      changedFiles: [],
      diff: "",
      truncated: false,
    };
  }
}

// 규칙 준수: Desktop이 아닌 레포 내부(.bridge-worktrees)에 격리 worktree 생성
export async function createThreadWorktree(
  repoCwd: string,
  slug: string
): Promise<{ worktreePath: string; branch: string }> {
  const top = (await runGit(repoCwd, ["rev-parse", "--show-toplevel"])).trim();
  const baseDir = path.join(top, ".bridge-worktrees");
  fs.mkdirSync(baseDir, { recursive: true });

  // gitignore에 없으면 .git/info/exclude에 등록해 untracked 오염 방지
  try {
    const excludeFile = path.join(top, ".git/info/exclude");
    if (fs.existsSync(excludeFile)) {
      const content = fs.readFileSync(excludeFile, "utf8");
      if (!content.includes(".bridge-worktrees/")) {
        fs.appendFileSync(excludeFile, "\n.bridge-worktrees/\n");
      }
    }
  } catch {
    // ignore
  }

  const safeSlug = slug.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || Date.now().toString(36);
  const branch = `bridge/${safeSlug}`;
  const worktreePath = path.join(baseDir, safeSlug);

  await runGit(top, ["worktree", "add", "-b", branch, worktreePath, "HEAD"]);
  await hydrateWorktreeDependencies(top, worktreePath);
  return { worktreePath, branch };
}

/**
 * On macOS APFS, clone top-level node_modules into a new worktree via copy-on-write (`cp -cR`)
 * so tests and typecheck run immediately without extra disk usage or reinstall latency.
 * Best-effort: silently skips on non-APFS or if absent.
 */
export async function hydrateWorktreeDependencies(repoTop: string, worktreePath: string): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const src = path.join(repoTop, "node_modules");
  const dst = path.join(worktreePath, "node_modules");
  if (!fs.existsSync(src) || fs.existsSync(dst)) return false;
  // Only hydrate node_modules when git already ignores it, so we never pollute worktree git status.
  try {
    await runGit(repoTop, ["check-ignore", "-q", "node_modules"]);
  } catch {
    return false;
  }
  try {
    await execFileAsync("cp", ["-cR", src, dst], { timeout: 20_000 });
    return fs.existsSync(dst);
  } catch {
    // Non-APFS or permission failure: clean up any partial dir and continue cleanly
    try {
      fs.rmSync(dst, { recursive: true, force: true });
    } catch {
      // ignore
    }
    return false;
  }
}

export interface WorktreeMergePreview {
  branch: string;
  targetBranch: string;
  aheadCount: number;
  commits: Array<{ hash: string; subject: string }>;
  worktreeDirtyCount: number;
  targetDirtyCount: number;
  conflicts: string[];
  canMerge: boolean;
  blockReason: string | null;
}

export interface WorktreeMergeResult {
  ok: boolean;
  mode: "merge" | "squash";
  branch: string;
  targetBranch: string;
  cleanedUp: boolean;
  commitHash: string | null;
  error?: string;
  conflicts?: string[];
}

export function parseMergeTreeConflicts(stdout: string): string[] {
  const conflicts = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    // git merge-tree --write-tree prints "CONFLICT (...): Merge conflict in <path>"
    const m1 = trimmed.match(/^CONFLICT\s*\([^)]*\):\s*Merge conflict in\s+(.+)$/i);
    if (m1?.[1]) {
      conflicts.add(m1[1].trim());
      continue;
    }
    // Or "CONFLICT (modify/delete): <path> deleted in ..."
    const m2 = trimmed.match(/^CONFLICT\s*\([^)]*\):\s+([^\s]+)\s+/);
    if (m2?.[1]) {
      conflicts.add(m2[1].trim());
    }
  }
  return Array.from(conflicts);
}

async function dryRunMergeTreeConflicts(
  repoTop: string,
  targetBranch: string,
  branch: string
): Promise<{ supported: boolean; conflicts: string[] }> {
  try {
    await execFileAsync("git", ["merge-tree", "--write-tree", targetBranch, branch], {
      cwd: repoTop,
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { supported: true, conflicts: [] };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    const stderr = String(e.stderr ?? "");
    const stdout = String(e.stdout ?? "");
    if (/unknown option|usage:\s*git merge-tree/i.test(stderr)) {
      return { supported: false, conflicts: [] };
    }
    const parsed = parseMergeTreeConflicts(`${stdout}\n${stderr}`);
    return {
      supported: true,
      conflicts: parsed.length > 0 ? parsed : ["(충돌 파일 확인 필요)"],
    };
  }
}

export async function previewWorktreeMerge(
  repoCwd: string,
  worktreePath: string,
  branch: string
): Promise<WorktreeMergePreview> {
  const top = (await runGit(repoCwd, ["rev-parse", "--show-toplevel"])).trim();
  const targetBranch = (await runGit(top, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();

  const [targetPorcelain, wtPorcelain, logOut] = await Promise.all([
    // It is committed to, and set back when that fails.
    runGitHead(top, ["status", "--porcelain"]).then((r) => r.text, () => {
      throw new Error("메인 저장소에 남은 변경을 확인하지 못했습니다. 잠시 뒤 다시 시도해 주세요.");
    }),
    // Merging removes the worktree afterwards: not knowing what is in it must not pass for a clean one.
    fs.existsSync(worktreePath)
      ? runGitHead(worktreePath, ["status", "--porcelain"]).then((r) => r.text, () => {
          throw new Error("워크트리에 남은 변경을 확인하지 못했습니다. 잠시 뒤 다시 시도해 주세요.");
        })
      : Promise.resolve(""),
    runGit(top, ["log", "--format=%h\t%s", "-n", "20", `${targetBranch}..${branch}`]).catch(() => ""),
  ]);

  const targetDirtyCount = targetPorcelain.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
  const worktreeDirtyCount = wtPorcelain.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
  const commits = logOut
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [hash, ...rest] = line.split("\t");
      return { hash: hash || "", subject: rest.join("\t") || "" };
    });

  const aheadCountStr = (await runGit(top, ["rev-list", "--count", `${targetBranch}..${branch}`]).catch(() => "0")).trim();
  const aheadCount = Number.isFinite(Number(aheadCountStr)) ? Number(aheadCountStr) : commits.length;

  let conflicts: string[] = [];
  if (aheadCount > 0 && targetBranch !== branch) {
    const check = await dryRunMergeTreeConflicts(top, targetBranch, branch);
    conflicts = check.conflicts;
  }

  let blockReason: string | null = null;
  if (targetBranch === branch) {
    blockReason = "현재 메인 저장소가 동일한 브랜치를 체크아웃하고 있습니다.";
  } else if (worktreeDirtyCount > 0) {
    blockReason = `워크트리에 미커밋 변경 ${worktreeDirtyCount}건이 있습니다. 먼저 커밋해 주세요.`;
  } else if (targetDirtyCount > 0) {
    blockReason = `메인 저장소(${targetBranch})에 미커밋 변경 ${targetDirtyCount}건이 있습니다.`;
  } else if (aheadCount === 0) {
    blockReason = `${targetBranch} 대비 병합할 새 커밋이 없습니다.`;
  } else if (conflicts.length > 0) {
    blockReason = `충돌 파일 ${conflicts.length}건이 감지되었습니다.`;
  }

  return {
    branch,
    targetBranch,
    aheadCount,
    commits,
    worktreeDirtyCount,
    targetDirtyCount,
    conflicts,
    canMerge: blockReason === null,
    blockReason,
  };
}

export async function mergeThreadWorktree(
  repoCwd: string,
  worktreePath: string,
  branch: string,
  opts: { mode?: "merge" | "squash"; cleanup?: boolean; commitMessage?: string } = {}
): Promise<WorktreeMergeResult> {
  const mode = opts.mode === "merge" ? "merge" : "squash";
  const cleanup = opts.cleanup !== false;
  let preview: WorktreeMergePreview;
  try {
    preview = await previewWorktreeMerge(repoCwd, worktreePath, branch);
  } catch (err) {
    return { ok: false, mode, branch, targetBranch: "", cleanedUp: false, commitHash: null, error: err instanceof Error ? err.message : String(err) };
  }
  if (!preview.canMerge) {
    return {
      ok: false,
      mode,
      branch,
      targetBranch: preview.targetBranch,
      cleanedUp: false,
      commitHash: null,
      error: preview.blockReason ?? "병합할 수 없는 상태입니다.",
      conflicts: preview.conflicts,
    };
  }

  const top = (await runGit(repoCwd, ["rev-parse", "--show-toplevel"])).trim();
  const message =
    opts.commitMessage?.trim() ||
    (mode === "squash"
      ? `merge(${branch}): ${preview.commits[0]?.subject || "apply worktree changes"}`
      : `Merge branch '${branch}' into ${preview.targetBranch}`);

  try {
    if (mode === "squash") {
      await runGit(top, ["merge", "--squash", branch]);
      await runGit(top, ["commit", "-m", message]);
    } else {
      await runGit(top, ["merge", "--no-ff", branch, "-m", message]);
    }
  } catch (err) {
    if (mode === "squash") {
      await runGit(top, ["reset", "--merge"]).catch(() => {});
    } else {
      await runGit(top, ["merge", "--abort"]).catch(() => {});
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      mode,
      branch,
      targetBranch: preview.targetBranch,
      cleanedUp: false,
      commitHash: null,
      error: `병합 실패(원상 복구됨): ${msg.split("\n").filter(Boolean).pop() ?? msg}`,
    };
  }

  const commitHash = (await runGit(top, ["rev-parse", "--short", "HEAD"]).catch(() => "")).trim() || null;
  let cleanedUp = false;
  if (cleanup) {
    await removeThreadWorktree(top, worktreePath, branch);
    cleanedUp = true;
  }

  return {
    ok: true,
    mode,
    branch,
    targetBranch: preview.targetBranch,
    cleanedUp,
    commitHash,
  };
}

export type WorktreeRestoreResult =
  | { status: "exists" }
  | { status: "recreated" }
  | { status: "unavailable"; reason: string };

/**
 * A session's worktree folder can disappear while the thread still points at it (the session removed its own
 * worktree, or someone ran rm -rf). Rebuild it from the thread's branch when that branch still exists.
 */
export async function restoreThreadWorktree(
  repoCwd: string,
  worktreePath: string,
  branch: string | null | undefined
): Promise<WorktreeRestoreResult> {
  if (fs.existsSync(worktreePath)) return { status: "exists" };
  if (!branch) return { status: "unavailable", reason: "브랜치 기록 없음" };
  let top: string;
  try {
    top = (await runGit(repoCwd, ["rev-parse", "--show-toplevel"])).trim();
  } catch {
    return { status: "unavailable", reason: "프로젝트 폴더가 git 저장소가 아님" };
  }
  try {
    await runGit(top, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  } catch {
    return { status: "unavailable", reason: `브랜치 ${branch} 없음` };
  }
  try {
    // A folder deleted without `git worktree remove` stays registered and blocks `worktree add` until pruned.
    await runGit(top, ["worktree", "prune"]);
    await runGit(top, ["worktree", "add", worktreePath, branch]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { status: "unavailable", reason: `워크트리 재생성 실패: ${msg.split("\n").filter(Boolean).pop() ?? msg}` };
  }
  return fs.existsSync(worktreePath) ? { status: "recreated" } : { status: "unavailable", reason: "워크트리 재생성 실패" };
}

export interface WorktreeLoss {
  changedFiles: number;
  unmergedCommits: number;
  /** git could not tell all of it: there may be more. */
  unchecked: boolean;
}

/** What deleting these worktrees and their branches would lose: uncommitted files, and commits no other branch holds. */
export async function getWorktreeLoss(repoCwd: string, trees: Array<{ path: string; branch?: string | null }>): Promise<WorktreeLoss> {
  const loss: WorktreeLoss = { changedFiles: 0, unmergedCommits: 0, unchecked: false };
  try {
    await runGit(repoCwd, ["rev-parse", "--show-toplevel"]);
  } catch (err) {
    // Without its repository nothing is removed (removeThreadWorktree).
    return { ...loss, unchecked: fs.existsSync(repoCwd) && (err as { code?: unknown }).code !== 128 };
  }
  for (const folder of new Set(trees.map((t) => t.path))) {
    if (!fs.existsSync(folder)) continue;
    const status = await runGitHead(folder, ["status", "--porcelain"]).catch(() => null);
    if (status) loss.changedFiles += status.text.split("\n").filter((l) => l.trim()).length;
    if (!status || status.cut) loss.unchecked = true;
  }
  // removeThreadWorktree only deletes bridge/ branches, so commits on any other branch stay reachable
  const wanted = new Set(trees.map((t) => t.branch).filter((b) => b?.startsWith("bridge/")));
  if (wanted.size === 0) return loss;
  try {
    const there = (await runGit(repoCwd, ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads/bridge/"])).split("\n").filter((b) => wanted.has(b));
    if (there.length > 0) {
      // All that go are left out together: two that hold the same commit must not vouch for each other.
      const count = await runGit(repoCwd, ["rev-list", "--count", ...there.map((b) => `refs/heads/${b}`), "--not", ...there.map((b) => `--exclude=${b}`), "--branches", "--remotes"]);
      loss.unmergedCommits = Number(count.trim());
    }
  } catch {
    loss.unchecked = true;
  }
  return loss;
}

export async function removeThreadWorktree(
  repoCwd: string,
  worktreePath: string,
  branch?: string | null
): Promise<void> {
  try {
    const top = (await runGit(repoCwd, ["rev-parse", "--show-toplevel"])).trim();
    await runGit(top, ["worktree", "remove", "--force", worktreePath]).catch(() => {});
    if (branch && branch.startsWith("bridge/")) {
      await runGit(top, ["branch", "-D", branch]).catch(() => {});
    }
  } catch {
    // 이미 수동 삭제된 경우 무시
  }
}

export async function listProjectFiles(cwd: string, query = "", limit = 40): Promise<string[]> {
  // macOS may keep a Korean name in pieces (NFD), and it is typed whole.
  const plain = (s: string) => s.normalize("NFC").toLowerCase();
  const q = plain(query.trim());
  let files: string[] = [];
  try {
    // -z: otherwise git writes a Korean name as "\\355\\231\\230".
    const { text, cut } = await runGitHead(cwd, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    files = text.split("\0");
    // Nothing stands behind the last one, or it was cut.
    files.pop();
    if (cut) console.warn(`[git] more files than are read at once in ${cwd}`);
  } catch {
    // git 저장소가 아니면 2단계 얕은 탐색
    const walk = (dir: string, prefix: string, depth: number) => {
      if (depth > 2 || files.length > 300) return;
      try {
        for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
          if (d.name.startsWith(".") || d.name === "node_modules" || d.name === "dist") continue;
          const rel = prefix ? `${prefix}/${d.name}` : d.name;
          if (d.isDirectory()) walk(path.join(dir, d.name), rel, depth + 1);
          else files.push(rel);
        }
      } catch {
        // ignore
      }
    };
    walk(cwd, "", 0);
  }
  if (!q) return files.slice(0, limit);
  return files.filter((f) => plain(f).includes(q)).slice(0, limit);
}
