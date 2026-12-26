import type { ChildProcess } from "node:child_process";
import { getSettings } from "../settings.js";
import fs from "node:fs";

/**
 * Node reports a missing working folder as "spawn <binary> ENOENT", which reads like the CLI is missing.
 * Name the folder when that is the cause.
 */
export function describeSpawnError(err: Error, cwd?: string | null): string {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ENOENT" && cwd && !fs.existsSync(cwd)) {
    return `작업 폴더가 없어 CLI를 시작하지 못했습니다 (cwd 없음: ${cwd}). 원래 오류: ${err.message}`;
  }
  return err.message;
}

const trackedPids = new Set<number>();
/** The session each agent process works for. null: one process for many sessions, or a helper run. */
const agentPids = new Map<number, string | null>();

export const runningAgents = (): Map<number, string | null> => agentPids;

export function trackChildProcess(child: ChildProcess, threadId: string | null = null) {
  if (child.pid) {
    trackedPids.add(child.pid);
    agentPids.set(child.pid, threadId);
  }
  child.once("exit", () => {
    if (!child.pid) return;
    trackedPids.delete(child.pid);
    agentPids.delete(child.pid);
  });
}

export function killProcessGroup(child: ChildProcess, forceAfterMs = 4000) {
  const pid = child.pid;
  if (!pid) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // already exited
    }
  }
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }
  }, forceAfterMs);
  timer.unref?.();
}

export function killAllTrackedChildren() {
  for (const pid of [...trackedPids]) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // ignore
      }
    }
  }
  trackedPids.clear();
}

/** How long a run has waited for a person to answer. */
export class WaitMeter {
  private done = 0;
  private open = 0;
  private since = 0;

  async during<T>(answer: Promise<T>): Promise<T> {
    if (this.open++ === 0) this.since = Date.now();
    try {
      return await answer;
    } finally {
      if (--this.open === 0) this.done += Date.now() - this.since;
    }
  }

  ms(): number {
    return this.done + (this.open > 0 ? Date.now() - this.since : 0);
  }
}

/** Calls back after `limitMs` of work: time spent waiting for a person is added on top. Returns the way to cancel it. */
export function workTimeout(limitMs: number, waitedMs: () => number, onTimeout: () => void, minStepMs = 1000): () => void {
  let counted = waitedMs();
  let timer: ReturnType<typeof setTimeout>;
  const arm = (ms: number) => {
    timer = setTimeout(() => {
      const more = waitedMs() - counted;
      if (more <= 0) return onTimeout();
      counted += more;
      arm(Math.max(more, minStepMs));
    }, ms);
    timer.unref?.();
  };
  arm(limitMs);
  return () => clearTimeout(timer);
}

export const MAX_STREAM_BUFFER_BYTES = 2 * 1024 * 1024;
/** Run time limit from settings (BRIDGE_TURN_TIMEOUT_MINUTES is only the first default). Read at each run start. */
export function turnTimeoutMs(): number {
  return getSettings().runs.turnTimeoutMinutes * 60_000;
}
