import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { detectDecisionFlags } from "./decision-flags.js";

describe("detectDecisionFlags", () => {
  it("flags scope reduction, workaround, and unverified lines while ignoring code blocks", () => {
    const response = [
      "작업을 마쳤습니다.",
      "```ts",
      "// out of scope and workaround inside code block should be ignored",
      "const untested = true;",
      "```",
      "- 모바일 사파리 실기기 테스트는 미확인 상태입니다.",
      "- 기존 캐시 키 충돌은 임시 우회로 처리하고 추후 작업으로 보류했습니다.",
    ].join("\n");

    const flags = detectDecisionFlags({ turnId: "t-1", response });
    const categories = flags.map((f) => f.category);
    assert.ok(categories.includes("unverified"));
    assert.ok(categories.includes("fallback_workaround"));
    assert.ok(categories.includes("scope_reduction"));
    assert.ok(!categories.includes("assumption"));
  });

  it("flags risky tool mutations from tool_events_json", () => {
    const toolEventsJson = JSON.stringify([
      { id: "1", name: "Edit", summary: "Edit package.json", status: "done" },
    ]);
    const flags = detectDecisionFlags({
      turnId: "t-2",
      response: "정상적으로 완료했습니다.",
      toolEventsJson,
    });
    assert.equal(flags.length, 1);
    assert.equal(flags[0].category, "risky_change");
  });

  it("returns empty array for clean verified output", () => {
    const flags = detectDecisionFlags({
      turnId: "t-3",
      response: "모든 단위 테스트(14/14)와 타입 체크를 통과했습니다.",
      toolEventsJson: JSON.stringify([{ id: "1", name: "Read", summary: "Read src/App.tsx", status: "done" }]),
    });
    assert.equal(flags.length, 0);
  });
});
