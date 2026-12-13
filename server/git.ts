import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_DIFF_CHARS = 180_000;

export interface GitSnapshot {
  isGit: boolean;
  branch: string;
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

export async function getGitSnapshot(cwd: string): Promise<GitSnapshot> {
  try {
    const branch = (await runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    const statusShort = (await runGit(cwd, ["status", "--short"])).trimEnd();
    const changedFiles = statusShort
      ? statusShort
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
      : [];

    const [unstaged, staged] = await Promise.all([
      runGit(cwd, ["diff", "--no-color"]).catch(() => ""),
      runGit(cwd, ["diff", "--cached", "--no-color"]).catch(() => ""),
    ]);

    const combined = [
      staged ? `# Staged changes\n${staged}` : "",
      unstaged ? `# Unstaged changes\n${unstaged}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const truncated = combined.length > MAX_DIFF_CHARS;
    return {
      isGit: true,
      branch,
      statusShort,
      changedFiles,
      diff: truncated ? combined.slice(0, MAX_DIFF_CHARS) + "\n\n... (truncated)" : combined,
      truncated,
    };
  } catch {
    return {
      isGit: false,
      branch: "",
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
  return { worktreePath, branch };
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
  const q = query.trim().toLowerCase();
  let files: string[] = [];
  try {
    const out = await runGit(cwd, ["ls-files", "--cached", "--others", "--exclude-standard"]);
    files = out.split("\n").map((s) => s.trim()).filter(Boolean);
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
  return files.filter((f) => f.toLowerCase().includes(q)).slice(0, limit);
}
