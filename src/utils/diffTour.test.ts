import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  classifyTourGroup,
  extractUntrackedPaths,
  formatDiffCommentsPrompt,
  parseUnifiedDiff,
  sortFilesForReviewTour,
} from "./diffTour.js";

describe("diffTour utilities", () => {
  it("parses staged and unstaged unified diff sections with accurate line numbers and stats", () => {
    const sample = [
      "# Staged changes",
      "diff --git a/README.md b/README.md",
      "index 1111111..2222222 100644",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1,2 +1,3 @@",
      " # Bridge",
      "-old line",
      "+new line 1",
      "+new line 2",
      "",
      "# Unstaged changes",
      "diff --git a/server/index.ts b/server/index.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/server/index.ts",
      "@@ -0,0 +1,2 @@",
      "+export const a = 1;",
      "+export const b = 2;",
    ].join("\n");

    const files = parseUnifiedDiff(sample);
    assert.equal(files.length, 2);

    assert.equal(files[0].path, "README.md");
    assert.equal(files[0].section, "staged");
    assert.equal(files[0].additions, 2);
    assert.equal(files[0].deletions, 1);
    assert.equal(files[0].group, "docs");
    assert.deepEqual(
      files[0].hunks[0].lines.map((l) => [l.kind, l.oldLine, l.newLine]),
      [
        ["ctx", 1, 1],
        ["del", 2, null],
        ["add", null, 2],
        ["add", null, 3],
      ]
    );

    assert.equal(files[1].path, "server/index.ts");
    assert.equal(files[1].section, "unstaged");
    assert.equal(files[1].status, "added");
    assert.equal(files[1].group, "core");
  });

  it("orders files by intent group (core -> interface -> ui -> tests -> docs) and change size", () => {
    assert.equal(classifyTourGroup("server/orchestrator.ts"), "core");
    assert.equal(classifyTourGroup("server/types.ts"), "interface");
    assert.equal(classifyTourGroup("src/styles.css"), "ui");
    assert.equal(classifyTourGroup("server/surfaces.test.ts"), "tests");
    assert.equal(classifyTourGroup("docs/guide.md"), "docs");

    const ordered = sortFilesForReviewTour([
      { id: "1", path: "README.md", section: "unstaged", status: "modified", additions: 50, deletions: 0, group: "docs", hunks: [] },
      { id: "2", path: "server/a.test.ts", section: "unstaged", status: "modified", additions: 20, deletions: 0, group: "tests", hunks: [] },
      { id: "3", path: "server/types.ts", section: "unstaged", status: "modified", additions: 5, deletions: 2, group: "interface", hunks: [] },
      { id: "4", path: "server/small.ts", section: "unstaged", status: "modified", additions: 2, deletions: 1, group: "core", hunks: [] },
      { id: "5", path: "server/big.ts", section: "unstaged", status: "modified", additions: 30, deletions: 10, group: "core", hunks: [] },
      { id: "6", path: "src/styles.css", section: "unstaged", status: "modified", additions: 15, deletions: 0, group: "ui", hunks: [] },
    ]);

    assert.deepEqual(
      ordered.map((f) => f.path),
      ["server/big.ts", "server/small.ts", "server/types.ts", "src/styles.css", "server/a.test.ts", "README.md"]
    );
  });

  it("extracts untracked paths and formats grouped inline review comments into a prompt", () => {
    assert.deepEqual(extractUntrackedPaths([" M server/index.ts", "?? server/new.ts", "?? \"docs/a b.md\""]), [
      "server/new.ts",
      "docs/a b.md",
    ]);

    const prompt = formatDiffCommentsPrompt(
      [
        {
          id: "c1",
          filePath: "server/index.ts",
          lineKey: "k1",
          lineNumber: 42,
          lineKind: "add",
          lineText: "const timeout = 5000;",
          body: "설정 값에서 읽어 오도록 변경해 주세요.",
        },
        {
          id: "c2",
          filePath: "server/index.ts",
          lineKey: "k2",
          lineNumber: 55,
          lineKind: "del",
          lineText: "if (!ok) return;",
          body: "에러 로깅이 빠졌습니다.",
        },
      ],
      "bridge/feat-tour"
    );

    assert.match(prompt, /\[Diff 리뷰 코멘트 2건 \(bridge\/feat-tour\)\]/);
    assert.match(prompt, /### server\/index\.ts/);
    assert.match(prompt, /\(L42\) `\+const timeout = 5000;`/);
    assert.match(prompt, /코멘트: 설정 값에서 읽어 오도록 변경해 주세요\./);
    assert.match(prompt, /\(L55\) `-if \(!ok\) return;`/);
  });
});
