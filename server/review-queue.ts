import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DecisionFlag } from "./decision-flags.js";
import type {
  HandoffRecord,
  PermissionRequestItem,
  ProjectRecord,
  ThreadRecord,
} from "./types.js";

const execFileAsync = promisify(execFile);

export interface GitReviewSummary {
  isGit: boolean;
  branch: string;
  changedCount: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  changedFiles: string[];
  aheadCount: number;
}

export interface ReviewQueueItem {
  thread: ThreadRecord & { running: boolean; waitingApproval: boolean };
  project: ProjectRecord | null;
  cwd: string;
  isWorktree: boolean;
  git: GitReviewSummary;
  decisionFlags: DecisionFlag[];
  pendingPermissions: PermissionRequestItem[];
  latestVerdict: "pass" | "revise" | "error" | null;
  lastSnippet: string;
}

const EMPTY_GIT: GitReviewSummary = {
  isGit: false,
  branch: "",
  changedCount: 0,
  stagedCount: 0,
  unstagedCount: 0,
  untrackedCount: 0,
  changedFiles: [],
  aheadCount: 0,
};

export function parseGitPorcelainSummary(branch: string, porcelain: string, aheadCount = 0): GitReviewSummary {
  const lines = porcelain
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;
  const changedFiles: string[] = [];

  for (const line of lines) {
    const x = line[0] ?? " ";
    const y = line[1] ?? " ";
    if (x === "?" && y === "?") {
      untrackedCount += 1;
    } else {
      if (x !== " ") stagedCount += 1;
      if (y !== " ") unstagedCount += 1;
    }
    if (changedFiles.length < 20) {
      changedFiles.push(line.trim());
    }
  }

  return {
    isGit: true,
    branch: branch.trim(),
    changedCount: lines.length,
    stagedCount,
    unstagedCount,
    untrackedCount,
    changedFiles,
    aheadCount: Math.max(0, Math.floor(aheadCount)),
  };
}

export async function inspectGitReviewSummary(cwd: string, isWorktree: boolean): Promise<GitReviewSummary> {
  const run = async (args: string[]) => {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      timeout: 3500,
      maxBuffer: 2 * 1024 * 1024,
    });
    return stdout;
  };
  try {
    const [branch, porcelain] = await Promise.all([
      run(["rev-parse", "--abbrev-ref", "HEAD"]),
      run(["status", "--porcelain"]),
    ]);
    let aheadCount = 0;
    if (isWorktree) {
      // Compare worktree branch against main/master/HEAD@{u} when available.
      for (const baseRef of ["main", "master", "@{u}"]) {
        try {
          const out = await run(["rev-list", "--count", `${baseRef}..HEAD`]);
          const parsed = Number(out.trim());
          if (Number.isFinite(parsed) && parsed >= 0) {
            aheadCount = parsed;
            break;
          }
        } catch {
          // try next candidate
        }
      }
    }
    return parseGitPorcelainSummary(branch, porcelain, aheadCount);
  } catch {
    return EMPTY_GIT;
  }
}

export interface ReviewQueueSourceItem {
  thread: ThreadRecord & { running: boolean; waitingApproval: boolean };
  project: ProjectRecord | null;
  decisionFlags: DecisionFlag[];
  pendingPermissions: PermissionRequestItem[];
  latestHandoff: HandoffRecord | null;
  lastSnippet: string;
}

export async function buildReviewQueue(
  sources: ReviewQueueSourceItem[],
  inspectGit: (cwd: string, isWorktree: boolean) => Promise<GitReviewSummary> = inspectGitReviewSummary
): Promise<ReviewQueueItem[]> {
  // Deduplicate git calls per working directory while limiting concurrency.
  const cwdTasks = new Map<string, Promise<GitReviewSummary>>();
  const uniqueCwds: Array<{ cwd: string; isWorktree: boolean }> = [];
  const seenCwd = new Set<string>();

  for (const s of sources) {
    const cwd = s.thread.worktree_path || s.project?.cwd || "";
    if (!cwd || seenCwd.has(cwd)) continue;
    seenCwd.add(cwd);
    uniqueCwds.push({ cwd, isWorktree: Boolean(s.thread.worktree_path) });
  }

  const CONCURRENCY = 4;
  let cursor = 0;
  const worker = async () => {
    while (cursor < uniqueCwds.length) {
      const idx = cursor;
      cursor += 1;
      const target = uniqueCwds[idx];
      const p = inspectGit(target.cwd, target.isWorktree).catch(() => EMPTY_GIT);
      cwdTasks.set(target.cwd, p);
      await p;
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, uniqueCwds.length) }, () => worker()));

  // For threads sharing the same non-worktree cwd, only attach cwd git changes to the newest thread
  // (unless another thread has its own decision flags, pending permissions, or revise verdict).
  const newestBySharedCwd = new Map<string, string>();
  const sortedByUpdated = [...sources].sort((a, b) => b.thread.updated_at.localeCompare(a.thread.updated_at));
  for (const s of sortedByUpdated) {
    if (s.thread.worktree_path) continue;
    const cwd = s.project?.cwd || "";
    if (cwd && !newestBySharedCwd.has(cwd)) {
      newestBySharedCwd.set(cwd, s.thread.id);
    }
  }

  const out: ReviewQueueItem[] = [];
  for (const s of sources) {
    const isWorktree = Boolean(s.thread.worktree_path);
    const cwd = s.thread.worktree_path || s.project?.cwd || "";
    const git = cwd ? ((await cwdTasks.get(cwd)) ?? EMPTY_GIT) : EMPTY_GIT;
    const hasOwnSignals =
      s.decisionFlags.length > 0 ||
      s.pendingPermissions.length > 0 ||
      s.latestHandoff?.verdict === "revise";
    const ownsSharedGit = isWorktree || (cwd && newestBySharedCwd.get(cwd) === s.thread.id);
    const hasGitChanges = git.isGit && (git.changedCount > 0 || git.aheadCount > 0);

    if (!hasOwnSignals && !(ownsSharedGit && hasGitChanges)) {
      continue;
    }

    out.push({
      thread: s.thread,
      project: s.project,
      cwd,
      isWorktree,
      git: ownsSharedGit ? git : { ...git, changedCount: 0, changedFiles: [], stagedCount: 0, unstagedCount: 0, untrackedCount: 0, aheadCount: 0 },
      decisionFlags: s.decisionFlags,
      pendingPermissions: s.pendingPermissions,
      latestVerdict: s.latestHandoff?.verdict ?? null,
      lastSnippet: s.lastSnippet,
    });
  }

  out.sort((a, b) => {
    const wa = Number(a.pendingPermissions.length > 0);
    const wb = Number(b.pendingPermissions.length > 0);
    if (wa !== wb) return wb - wa;
    if (a.decisionFlags.length !== b.decisionFlags.length) return b.decisionFlags.length - a.decisionFlags.length;
    const ra = Number(a.latestVerdict === "revise");
    const rb = Number(b.latestVerdict === "revise");
    if (ra !== rb) return rb - ra;
    const ca = a.git.changedCount + a.git.aheadCount;
    const cb = b.git.changedCount + b.git.aheadCount;
    if (ca !== cb) return cb - ca;
    return b.thread.updated_at.localeCompare(a.thread.updated_at);
  });

  return out;
}
