import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getCmdDigitShortcut, mergeTurnsWithSnapshot, upsertTurn } from "./threadSync";
import type { TurnRecord } from "../types";

function makeTurn(overrides: Partial<TurnRecord> & { id: string }): TurnRecord {
  return {
    thread_id: "t1",
    role: "primary",
    provider: "claude",
    model: "claude-opus-4-7",
    prompt: "",
    response: "",
    thinking_text: "",
    tool_events_json: "[]",
    usage_json: null,
    status: "done",
    round: 1,
    created_at: "2026-12-16T02:00:00Z",
    ...overrides,
  };
}

describe("threadSync", () => {
  it("preserves user and assistant turns received over SSE while a snapshot request was in flight", () => {
    const oldTurn = makeTurn({ id: "u1", role: "user", prompt: "old" });
    const newUser = makeTurn({ id: "u2", role: "user", prompt: "just sent" });
    const newAgent = makeTurn({ id: "a2", role: "primary", response: "streaming...", status: "running" });

    const merged = mergeTurnsWithSnapshot([oldTurn, newUser, newAgent], [oldTurn], {
      sameThread: true,
      inFlightSseTurnIds: new Set(["u2", "a2"]),
    });

    assert.deepEqual(
      merged.map((t) => t.id),
      ["u1", "u2", "a2"]
    );
  });

  it("keeps longer streaming content or finished turn when stale running snapshot arrives late", () => {
    const curDone = makeTurn({ id: "a1", response: "complete answer", status: "done" });
    const staleRunning = makeTurn({ id: "a1", response: "comp", status: "running" });

    const merged = mergeTurnsWithSnapshot([curDone], [staleRunning], {
      sameThread: true,
    });

    assert.equal(merged[0].status, "done");
    assert.equal(merged[0].response, "complete answer");
  });

  it("replaces turns completely when switching to a different thread", () => {
    const prevThreadTurn = makeTurn({ id: "old", thread_id: "t1" });
    const nextThreadTurn = makeTurn({ id: "new", thread_id: "t2" });

    const merged = mergeTurnsWithSnapshot([prevThreadTurn], [nextThreadTurn], {
      sameThread: false,
      inFlightSseTurnIds: new Set(["old"]),
    });

    assert.deepEqual(
      merged.map((t) => t.id),
      ["new"]
    );
  });

  it("upserts turn_done even if turn_start was missed during SSE reconnect", () => {
    const u1 = makeTurn({ id: "u1", role: "user", prompt: "hi" });
    const a1 = makeTurn({ id: "a1", role: "primary", response: "hello", status: "done" });

    const after = upsertTurn([u1], a1, "done");
    assert.deepEqual(
      after.map((t) => t.id),
      ["u1", "a1"]
    );
  });

  it("recognizes Cmd+1..9 via both key and physical Digit code (IME safe)", () => {
    assert.equal(
      getCmdDigitShortcut({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, key: "3", code: "Digit3" }),
      3
    );
    assert.equal(
      getCmdDigitShortcut({
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        key: "Process",
        code: "Digit7",
      }),
      7
    );
    assert.equal(
      getCmdDigitShortcut({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, key: "1", code: "Digit1" }),
      null
    );
  });

  it("returns the same array reference when snapshot matches current turns", () => {
    const t1 = makeTurn({ id: "u1", role: "user", prompt: "hello" });
    const t2 = makeTurn({ id: "a1", response: "world" });
    const current = [t1, t2];
    const snapshot = [{ ...t1 }, { ...t2 }];

    const merged = mergeTurnsWithSnapshot(current, snapshot, { sameThread: true });
    assert.equal(merged, current);
  });
});
