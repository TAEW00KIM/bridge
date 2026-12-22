import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildToolSignature, evaluateTurnWatchdog } from "./watchdog.js";
import type { ToolEventItem } from "./types.js";

function tool(
  id: number,
  name: string,
  summary: string,
  status: ToolEventItem["status"] = "done",
  signature?: string,
): ToolEventItem {
  return { id: `t-${id}`, name, summary, status, signature };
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

  it("flags genuine identical tool repetition (5 consecutive or 6 in last 12 without edits)", () => {
    const consecutiveTools = [
      tool(1, "Grep", "Grep: missingSymbol"),
      tool(2, "Grep", "Grep: missingSymbol"),
      tool(3, "Grep", "Grep: missingSymbol"),
      tool(4, "Grep", "Grep: missingSymbol"),
      tool(5, "Grep", "Grep: missingSymbol"),
    ];
    const alertConsecutive = evaluateTurnWatchdog({ threadId: "th-1", turnId: "turn-3a", tools: consecutiveTools });
    assert.ok(alertConsecutive);
    assert.equal(alertConsecutive.reason, "repeated_tool");

    const windowedTools = [
      tool(1, "Grep", "Grep: missingSymbol"),
      tool(2, "Read", "파일 읽기: app.ts"),
      tool(3, "Grep", "Grep: missingSymbol"),
      tool(4, "Grep", "Grep: missingSymbol"),
      tool(5, "Grep", "Grep: missingSymbol"),
      tool(6, "Grep", "Grep: missingSymbol"),
      tool(7, "Grep", "Grep: missingSymbol"),
    ];
    const alertWindow = evaluateTurnWatchdog({ threadId: "th-1", turnId: "turn-3b", tools: windowedTools });
    assert.ok(alertWindow);
    assert.equal(alertWindow.reason, "repeated_tool");
  });

  it("does not false-positive when reading distinct output.txt paths or paginated chunks", () => {
    const distinctSteps = Array.from({ length: 8 }, (_, i) =>
      tool(
        i + 1,
        "read_file",
        "파일 읽기: output.txt",
        "done",
        buildToolSignature("read_file", { Path: `/tmp/.system_generated/steps/${100 + i}/output.txt` }),
      ),
    );
    assert.equal(evaluateTurnWatchdog({ threadId: "th-1", turnId: "turn-out-1", tools: distinctSteps }), null);

    const paginated = Array.from({ length: 8 }, (_, i) =>
      tool(
        i + 1,
        "read_file",
        "파일 읽기: output.txt",
        "done",
        buildToolSignature("read_file", {
          Path: "/tmp/.system_generated/steps/100/output.txt",
          StartLine: i * 800 + 1,
          EndLine: (i + 1) * 800,
        }),
      ),
    );
    assert.equal(evaluateTurnWatchdog({ threadId: "th-1", turnId: "turn-out-2", tools: paginated }), null);

    const numberedFallback = Array.from({ length: 6 }, (_, i) =>
      tool(i + 1, "Read", `파일 읽기: step-${i + 1}.txt`, "done"),
    );
    assert.equal(evaluateTurnWatchdog({ threadId: "th-1", turnId: "turn-num", tools: numberedFallback }), null);

    // Repeated successful reads of the same log/transcript file (e.g. transcript.jsonl) should not warn
    const repeatedTranscriptReads = Array.from({ length: 8 }, (_, i) =>
      tool(i + 1, "read_file", "파일 읽기: transcript.jsonl", "done"),
    );
    assert.equal(
      evaluateTurnWatchdog({ threadId: "th-1", turnId: "turn-transcript", tools: repeatedTranscriptReads }),
      null,
    );
  });

  it("does not false-positive on iterative edit-and-test cycles or repeated successful edits", () => {
    const tddLoop = [
      tool(1, "Edit", "파일 수정: app.ts"),
      tool(2, "Bash", "Bash: npm test"),
      tool(3, "Edit", "파일 수정: app.ts"),
      tool(4, "Bash", "Bash: npm test"),
      tool(5, "Edit", "파일 수정: app.ts"),
      tool(6, "Bash", "Bash: npm test"),
      tool(7, "Edit", "파일 수정: app.ts"),
      tool(8, "Bash", "Bash: npm test"),
      tool(9, "Edit", "파일 수정: app.ts"),
      tool(10, "Bash", "Bash: npm test"),
    ];
    assert.equal(evaluateTurnWatchdog({ threadId: "th-1", turnId: "turn-tdd", tools: tddLoop }), null);

    const repeatedEdits = Array.from({ length: 6 }, (_, i) =>
      tool(i + 1, "edit_file", "파일 수정: index.html", "done"),
    );
    assert.equal(evaluateTurnWatchdog({ threadId: "th-1", turnId: "turn-edits", tools: repeatedEdits }), null);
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
