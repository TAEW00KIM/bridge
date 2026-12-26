// A server whose app was killed goes on without it. The next app may use it, but the server takes decisions about
// devices only from the window of the app that started it (server/caller.ts), and quitting would not end it either.

/** `row`: "ppid command" of the server's process as ps prints it. */
function isLeftover(row, appRoot) {
  const m = String(row).trim().match(/^(\d+)\s+(.*)$/s);
  return Boolean(m) && m[1] === "1" && [`${appRoot}/dist-server/index.mjs`, `${appRoot}/server/index.ts`].some((file) => m[2].includes(file));
}

/** It may be ended: nobody else looks after it and nothing runs that a restart would cut off. Unknown counts as busy. */
function mayEnd(health) {
  // Kept running by launchd on purpose (docs/remote.md), not left over.
  if (health?.supervised) return false;
  if (!health || typeof health.activeRuns !== "number" || typeof health.activeBackgroundTasks !== "number") return false;
  if (!Array.isArray(health.waitingApprovalIds) || !Array.isArray(health.compactingThreadIds)) return false;
  return health.activeRuns === 0 && health.activeBackgroundTasks === 0 && health.waitingApprovalIds.length === 0 && health.compactingThreadIds.length === 0;
}

module.exports = { isLeftover, mayEnd };
