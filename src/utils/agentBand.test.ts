import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildAgentBandItems, type LiveToolItem } from "./agentBand";
import type { ProjectRecord, ThreadRecord } from "../types";

function makeProject(id: string, name: string): ProjectRecord {
  return {
    id,
    name,
    cwd: `/tmp/${id}`,
    group_name: "개발",
    default_mode: "single",
    default_provider: "claude",
    created_at: "2026-12-16T00:00:00Z",
  };
}

function makeThread(overrides: Partial<ThreadRecord> & { id: string; title: string }): ThreadRecord {
  return {
    project_id: "p1",
    mode: "single",
    primary_provider: "claude",
    primary_model: "claude-opus-4-7",
    primary_effort: "high",
    primary_sid: null,
    verifier_provider: "agy",
    verifier_model: "neon",
    verifier_effort: "high",
    verifier_sid: null,
    auto_verify: 0,
    allow_tests: 0,
    claude_perm_mode: "bypassPermissions",
    pinned: 0,
    archived: 0,
    worktree_path: null,
    worktree_branch: null,
    created_at: "2026-12-16T00:00:00Z",
    updated_at: "2026-12-16T00:10:00Z",
    ...overrides,
  };
}

describe("buildAgentBandItems", () => {
  const projects = [makeProject("p1", "Bridge"), makeProject("p2", "Vling")];

  it("drops stale tool items that belong to a different thread", () => {
    const t1 = makeThread({ id: "t1", title: "Current", running: true });
    const t2 = makeThread({ id: "t2", title: "Other", project_id: "p2", running: true, primary_provider: "agy" });
    const staleTools: LiveToolItem[] = [
      { id: "tool:1:a", threadId: "t2", label: "Bash: old build", startedAt: 1000, status: "running" },
      { id: "tool:2:b", threadId: "t1", label: "Bash: npm test", startedAt: 2000, status: "running" },
    ];

    const items = buildAgentBandItems({
      threads: [t1, t2],
      projects,
      selectedThreadId: "t1",
      activeRunning: true,
      currentTools: staleTools,
      now: 5000,
    });

    assert.deepEqual(
      items.map((i) => i.id),
      ["thread:t2", "tool:2:b"]
    );
    assert.equal(items[0].kind, "session");
    assert.equal(items[0].threadTitle, "Other");
    assert.equal(items[0].projectName, "Vling");
    assert.equal(items[0].provider, "agy");
    assert.equal(items[0].threadId, "t2");
    assert.equal(items[0].isCurrentThread, false);

    assert.equal(items[1].kind, "tool");
    assert.equal(items[1].label, "Bash: npm test");
    assert.equal(items[1].threadId, "t1");
    assert.equal(items[1].isCurrentThread, true);
  });

  it("drops running tool items when the active thread is no longer running", () => {
    const t1 = makeThread({ id: "t1", title: "Current", running: false });
    const tools: LiveToolItem[] = [
      { id: "tool:1:a", threadId: "t1", label: "Bash: lingering", startedAt: 1000, status: "running" },
      { id: "tool:1:b", threadId: "t1", label: "Bash: done", startedAt: 1000, finishedAt: 4500, status: "done" },
    ];

    const items = buildAgentBandItems({
      threads: [t1],
      projects,
      selectedThreadId: "t1",
      activeRunning: false,
      currentTools: tools,
      now: 5000,
    });

    assert.deepEqual(
      items.map((i) => i.id),
      ["tool:1:b"]
    );
  });

  it("orders waiting sessions first, then other running sessions, then current tools", () => {
    const tCurrent = makeThread({ id: "t1", title: "Current", running: true });
    const tWait = makeThread({ id: "t2", title: "Need Approval", running: true, waitingApproval: true });
    const tBg = makeThread({
      id: "t3",
      title: "Background Build",
      project_id: "p2",
      running: true,
      primary_provider: "codex",
      runStartedAt: "2026-12-16T00:05:00Z",
      liveTool: { name: "Bash", summary: "Bash: npm run build", startedAt: "2026-12-16T00:06:00Z" },
    });
    const tools: LiveToolItem[] = [
      { id: "tool:1:a", threadId: "t1", label: "Read: App.tsx", startedAt: 2000, status: "running" },
    ];

    const items = buildAgentBandItems({
      threads: [tCurrent, tBg, tWait],
      projects,
      selectedThreadId: "t1",
      activeRunning: true,
      currentTools: tools,
      now: 5000,
    });

    assert.deepEqual(
      items.map((i) => i.id),
      ["wait:t2", "thread:t3", "tool:1:a"]
    );
    assert.equal(items[1].detail, "Bash: npm run build");
    assert.equal(items[1].startedAt, Date.parse("2026-12-16T00:05:00Z"));
  });

  it("falls back to tracked client run start time when server runStartedAt is absent", () => {
    const tBg = makeThread({ id: "t2", title: "Bg", running: true, updated_at: "2026-12-16T00:00:00Z" });
    const map = new Map<string, number>([["t2", 123456]]);
    const items = buildAgentBandItems({
      threads: [tBg],
      projects,
      selectedThreadId: "t1",
      activeRunning: false,
      currentTools: [],
      runStartByThread: map,
      now: 999999,
    });

    assert.equal(items[0].startedAt, 123456);
  });

  it("shows background compacting sessions clearly without duplicating running sessions", () => {
    const tCurrent = makeThread({ id: "t1", title: "Current", running: false });
    const tCompact = makeThread({
      id: "t2",
      title: "Main - Claude",
      project_id: "p2",
      running: false,
      compacting: {
        reason: "auto_idle",
        startedAt: "2026-12-16T00:08:00Z",
        idleMinutes: 55,
        contextTokens: 240_000,
      },
    });
    const tRunAndCompact = makeThread({
      id: "t3",
      title: "In-Turn Compact",
      running: true,
      compacting: {
        reason: "auto_cli",
        startedAt: "2026-12-16T00:09:00Z",
      },
    });
    const items = buildAgentBandItems({
      threads: [tCurrent, tCompact, tRunAndCompact],
      projects,
      selectedThreadId: "t1",
      activeRunning: false,
      currentTools: [],
      now: 999999,
    });

    assert.deepEqual(
      items.map((i) => i.id),
      ["compact:t2", "compact:t3"]
    );
    assert.equal(items[0].status, "compacting");
    assert.equal(items[0].detail, "유휴 자동 압축 중");
    assert.equal(items[0].startedAt, Date.parse("2026-12-16T00:08:00Z"));
    assert.equal(items[1].status, "compacting");
    assert.equal(items[1].detail, "자동 압축 중");
  });
});
