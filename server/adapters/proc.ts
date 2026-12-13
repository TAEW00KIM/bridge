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

export function trackChildProcess(child: ChildProcess) {
  if (child.pid) trackedPids.add(child.pid);
  child.once("exit", () => {
    if (child.pid) trackedPids.delete(child.pid);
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

export const MAX_STREAM_BUFFER_BYTES = 2 * 1024 * 1024;
/** Run time limit from settings (BRIDGE_TURN_TIMEOUT_MINUTES is only the first default). Read at each run start. */
export function turnTimeoutMs(): number {
  return getSettings().runs.turnTimeoutMinutes * 60_000;
}
