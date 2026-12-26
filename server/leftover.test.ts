import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const { mayEnd, isLeftover } = createRequire(import.meta.url)("../electron/leftover.cjs") as {
  mayEnd: (health: unknown) => boolean;
  isLeftover: (row: string, appRoot: string) => boolean;
};

describe("a server left over from an app that was killed", () => {
  it("is told from one that has its app, one started by hand and other programs", () => {
    assert.equal(isLeftover("    1 /usr/local/bin/node /x/bridge/dist-server/index.mjs\n", "/x/bridge"), true);
    assert.equal(isLeftover("  812 /usr/local/bin/node /x/bridge/dist-server/index.mjs", "/x/bridge"), false);
    assert.equal(isLeftover("    1 /usr/local/bin/node /y/other/dist-server/index.mjs", "/x/bridge"), false);
    assert.equal(isLeftover("", "/x/bridge"), false);
  });

  it("is replaced only when nothing runs in it", () => {
    const idle = { activeRuns: 0, activeBackgroundTasks: 0, waitingApprovalIds: [], compactingThreadIds: [] };
    assert.equal(mayEnd(idle), true);
    for (const busy of [{ activeRuns: 1 }, { activeBackgroundTasks: 1 }, { waitingApprovalIds: ["t"] }, { compactingThreadIds: ["t"] }, { activeRuns: undefined }, { supervised: true }]) assert.equal(mayEnd({ ...idle, ...busy }), false);
    assert.equal(mayEnd(null), false);
  });
});
