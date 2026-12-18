import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatClaudeModelLabel } from "./providers.js";

describe("formatClaudeModelLabel", () => {
  it("adds the version from the model id the CLI reports", () => {
    assert.equal(formatClaudeModelLabel("opus", "claude-opus-5-5"), "Claude Opus 5.5");
    assert.equal(formatClaudeModelLabel("fable", "claude-fable-5-2"), "Claude Fable 5.2");
    assert.equal(formatClaudeModelLabel("opus", "claude-opus-5-5[1m]"), "Claude Opus 5.5");
  });

  it("does not read a release date as a minor version", () => {
    assert.equal(formatClaudeModelLabel("sonnet", "claude-sonnet-4-20250514"), "Claude Sonnet 4");
    assert.equal(formatClaudeModelLabel("opus", "claude-opus-4-1-20250805"), "Claude Opus 4.1");
  });

  it("falls back to the family name when the id is missing or for another family", () => {
    assert.equal(formatClaudeModelLabel("haiku"), "Claude Haiku");
    assert.equal(formatClaudeModelLabel("opus", "claude-sonnet-5-5"), "Claude Opus");
    assert.equal(formatClaudeModelLabel("opus", "gpt-6.1-sol"), "Claude Opus");
  });
});
