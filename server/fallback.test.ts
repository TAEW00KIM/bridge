import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isRetryableProviderFailure, pickFallbackTarget } from "./fallback.js";
import type { UsageLimitsReport } from "./usage-limits.js";

describe("fallback routing", () => {
  it("detects retryable quota, rate-limit, and capacity errors only", () => {
    assert.equal(isRetryableProviderFailure({ ok: false, errorMessage: "HTTP 429 Too Many Requests" }), true);
    assert.equal(isRetryableProviderFailure({ ok: false, errorMessage: "API overloaded (529)" }), true);
    assert.equal(isRetryableProviderFailure({ ok: false, response: "사용량 한도 초과로 중단되었습니다." }), true);
    assert.equal(isRetryableProviderFailure({ ok: false, aborted: true, errorMessage: "HTTP 429" }), false);
    assert.equal(isRetryableProviderFailure({ ok: true, response: "429 mentioned in docs" }), false);
    assert.equal(isRetryableProviderFailure({ ok: false, errorMessage: "SyntaxError in user script" }), false);
  });

  it("skips exhausted or logged-out providers using cached usage limits", () => {
    const limits: UsageLimitsReport = {
      claude: {
        status: "ok",
        fiveHour: { remainingPct: 0, resetsAt: null },
        weekly: { remainingPct: 40, resetsAt: null },
        fetchedAt: "2026-12-16T00:00:00Z",
      },
      agy: {
        status: "ok",
        fiveHour: { remainingPct: 2, resetsAt: null },
        weekly: { remainingPct: 70, resetsAt: null },
        fetchedAt: "2026-12-16T00:00:00Z",
      },
    };
    const picked = pickFallbackTarget({
      failedProvider: "claude",
      fallbackOrder: ["claude", "agy", "codex"],
      modelDefaults: { claude: "opus", agy: "gemini-4-neon-high", codex: "auto" },
      usageLimits: limits,
    });
    assert.deepEqual(picked, { provider: "codex", model: "auto", reason: "한도 정보 없음" });
  });

  it("picks healthy agy when claude fails and agy has remaining quota", () => {
    const limits: UsageLimitsReport = {
      claude: {
        status: "ok",
        fiveHour: { remainingPct: 0, resetsAt: null },
        weekly: { remainingPct: 12, resetsAt: null },
        fetchedAt: "2026-12-16T00:00:00Z",
      },
      agy: {
        status: "ok",
        fiveHour: { remainingPct: 82, resetsAt: null },
        weekly: { remainingPct: 91, resetsAt: null },
        fetchedAt: "2026-12-16T00:00:00Z",
      },
    };
    const picked = pickFallbackTarget({
      failedProvider: "claude",
      fallbackOrder: ["claude", "agy", "codex"],
      modelDefaults: { claude: "opus", agy: "gemini-4-neon-high", codex: "auto" },
      usageLimits: limits,
    });
    assert.equal(picked?.provider, "agy");
    assert.equal(picked?.model, "gemini-4-neon-high");
    assert.equal(picked?.reason, "5h 82%, 7d 91%");
  });
});
