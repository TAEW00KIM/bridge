import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluateTurnWatchdog } from "./watchdog.js";
import type { ToolEventItem } from "./types.js";

function tool(id: number, name: string, summary: string, status: ToolEventItem["status"] = "done"): ToolEventItem {
  return { id: `t-${id}`, name, summary, status };
}

describe("deterministic turn watchdog", () => {
  it("flags repeated identical errors (3+) and consecutive errors (4+)", () => {
    const repeatedSame = [
      tool(1, "Bash", "Bash: npm test", "error"),
      tool(2, "Read", "파일 읽기: index.ts", "done"),
      tool(3, "Bash", "Bash: npm test", "error"),
      tool(4, "Bash", "Bash: npm test", "error"),
    ];
    const alert1 = evaluateTurnWatchdog({ threadId: "th-1", turnId: "turn-1", tools: repeatedSame });
    assert.ok(alert1);
    assert.equal(alert1.reason, "repeated_error");

    const consecutive = [
      tool(1, "Bash", "Bash: cmd 1", "error"),
      tool(2, "Read", "파일 읽기: a.ts", "error"),
      tool(3, "Grep", "Grep: foo", "error"),
      tool(4, "Bash", "Bash: cmd 2", "error"),
    ];
    const alert2 = evaluateTurnWatchdog({ threadId: "th-1", turnId: "turn-2", tools: consecutive });
    assert.ok(alert2);
    assert.equal(alert2.reason, "repeated_error");
  });

  it("flags identical tool repetition (5+ in recent 10)", () => {
    const tools = [
      tool(1, "Grep", "Grep: missingSymbol"),
      tool(2, "Grep", "Grep: missingSymbol"),
      tool(3, "Read", "파일 읽기: app.ts"),
      tool(4, "Grep", "Grep: missingSymbol"),
      tool(5, "Grep", "Grep: missingSymbol"),
      tool(6, "Grep", "Grep: missingSymbol"),
    ];
    const alert = evaluateTurnWatchdog({ threadId: "th-1", turnId: "turn-3", tools });
    assert.ok(alert);
    assert.equal(alert.reason, "repeated_tool");
  });

  it("flags long no-edit spin with errors, but does not false-positive on healthy diverse research", () => {
    const healthyResearch = Array.from({ length: 30 }, (_, i) =>
      tool(i, "Read", `파일 읽기: module-${String.fromCharCode(65 + (i % 26))}-${i}.ts`, "done")
    );
    assert.equal(evaluateTurnWatchdog({ threadId: "th-1", turnId: "turn-4", tools: healthyResearch }), null);

    const spinning = [
      ...Array.from({ length: 26 }, (_, i) => tool(i, "Read", `파일 읽기: file-${String.fromCharCode(65 + (i % 26))}.ts`, "done")),
      tool(27, "Bash", "Bash: tsc --noEmit", "error"),
      tool(28, "Bash", "Bash: npm test", "error"),
    ];
    const alert = evaluateTurnWatchdog({ threadId: "th-1", turnId: "turn-5", tools: spinning });
    assert.ok(alert);
    assert.equal(alert.reason, "no_edit_spin");
  });
});
