import type { ChildProcess } from "node:child_process";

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
export const DEFAULT_TURN_TIMEOUT_MS =
  Math.max(10, Number(process.env.BRIDGE_TURN_TIMEOUT_MINUTES || 180)) * 60 * 1000;
