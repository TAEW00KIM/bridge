import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { describeAgyModel, FALLBACK_AGY_MODELS, formatClaudeModelLabel } from "./providers.js";

describe("formatClaudeModelLabel", () => {
  it("adds the version from the model id the CLI reports", () => {
    assert.equal(formatClaudeModelLabel("opus", "claude-opus-5-6"), "Claude Opus 5.6");
    assert.equal(formatClaudeModelLabel("sonnet", "claude-sonnet-5-6"), "Claude Sonnet 5.6");
    assert.equal(formatClaudeModelLabel("opus", "claude-opus-5-5"), "Claude Opus 5.5");
    assert.equal(formatClaudeModelLabel("fable", "claude-fable-5-2"), "Claude Fable 5.2");
    assert.equal(formatClaudeModelLabel("opus", "claude-opus-5-6[1m]"), "Claude Opus 5.6");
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

describe("Antigravity Helium model catalog", () => {
  it("uses Gemini Helium instead of Hydrogen in fallback models", () => {
    assert.ok(FALLBACK_AGY_MODELS.some((m) => m.id === "gemini-helium-high"));
    assert.ok(!FALLBACK_AGY_MODELS.some((m) => m.id.includes("hydrogen")));
  });

  it("describes Gemini Helium variants specifically", () => {
    assert.equal(describeAgyModel("gemini-helium-high"), "Fast, high-efficiency coding and parallel work");
    assert.equal(describeAgyModel("gemini-helium-medium"), "Fast, high-efficiency coding and parallel work");
    assert.equal(describeAgyModel("gemini-helium-xhigh"), "High-efficiency deep reasoning and bug discovery");
    assert.equal(describeAgyModel("gemini-4-hydrogen-high"), "Fast responses and writing polish");
    assert.equal(describeAgyModel("gemini-pro-orchestrator-neon"), "Neon planner with fast worker orchestration");
    assert.equal(describeAgyModel("gemini-pro-orchestrator"), "Carbon planner with fast worker orchestration");
  });
});
