import { test } from "node:test";
import assert from "node:assert/strict";
import { parseChildReport } from "./childReport";
import { REPORT_MAX_LINES, REPORT_PER_CHILD_CHARS, buildParentReportPrompt, type ChildReport } from "../../server/parent-report";

const ID_A = "11111111-2222-4333-8444-555555555555";
const ID_B = "66666666-7777-4888-9999-000000000000";

function report(over: Partial<ChildReport>): ChildReport {
  return {
    key: "k",
    parentThreadId: "p",
    childThreadId: ID_A,
    childTitle: "Audit queue retry logic",
    status: "done",
    text: "Found one issue.\nAll tests pass.",
    createdAt: "2026-12-12T00:00:00.000Z",
    ...over,
  };
}

test("parses the server's report prompt into body and status only", () => {
  const parsed = parseChildReport(buildParentReportPrompt([report({})]));
  assert.ok(parsed);
  assert.equal(parsed.items.length, 1);
  const item = parsed.items[0];
  assert.equal(item.title, "Audit queue retry logic");
  assert.equal(item.threadId, ID_A);
  assert.equal(item.status, "done");
  assert.equal(item.body, "Found one issue.\nAll tests pass.");
  assert.equal(item.truncated, false);
  assert.ok(!item.body.includes("threadId") && !item.body.includes("상태"));
});

test("a request nobody answered reads as expired, not as failed or refused", () => {
  const parsed = parseChildReport(buildParentReportPrompt([report({ status: "expired", text: "rm -rf build" })]));
  assert.deepEqual(parsed?.items.map((i) => [i.status, i.body]), [["expired", "rm -rf build"]]);
});

test("maps failed and waiting, keeps nested indentation, flags truncation", () => {
  const long = Array.from({ length: REPORT_MAX_LINES + 3 }, (_, i) => (i === 1 ? `  - nested ${i}` : `line ${i}`)).join("\n");
  const parsed = parseChildReport(
    buildParentReportPrompt([
      report({ status: "failed", text: long }),
      report({ childThreadId: ID_B, childTitle: "Draft changelog", status: "waiting", text: "Which version?" }),
    ])
  );
  assert.ok(parsed);
  assert.deepEqual(
    parsed.items.map((i) => [i.title, i.status]),
    [
      ["Audit queue retry logic", "failed"],
      ["Draft changelog", "waiting"],
    ]
  );
  assert.equal(parsed.items[0].truncated, true);
  assert.ok(parsed.items[0].body.includes("\n  - nested 1"));
  assert.ok(!parsed.items[0].body.includes("이하 생략"));
  assert.equal(parsed.items[1].body, "Which version?");
});

test("counts omitted children and blanks the empty-body placeholder", () => {
  const big = "x".repeat(REPORT_PER_CHILD_CHARS - 10);
  const reports = Array.from({ length: 6 }, (_, i) =>
    report({ childThreadId: `${i}1111111-2222-4333-8444-555555555555`, childTitle: `S${i}`, text: big })
  );
  reports.push(report({ childThreadId: ID_B, childTitle: "Empty", text: "" }));
  const parsed = parseChildReport(buildParentReportPrompt(reports));
  assert.ok(parsed);
  assert.ok(parsed.omitted > 0);
  assert.equal(parsed.items.length + parsed.omitted, 7);
  const empty = parseChildReport(buildParentReportPrompt([report({ text: "" })]));
  assert.equal(empty?.items[0].body, "");
});

test("returns null for text that is not a report", () => {
  assert.equal(parseChildReport("Add the fix under Fixed."), null);
});
