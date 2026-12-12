// AGY context-size compaction policy.
// `agy acp` (1.5.29) ignores AGY_CLI_AUTO_COMPACT_OVERRIDE (verified: 137k context with override 100000 or 10% never
// compacted, while `agy -p` with the same value did), so Bridge enforces the threshold itself: after an AGY primary
// turn ends with context_used at or above the threshold, it sends `/compact` to that session over ACP.

import type { TurnRecord } from "./types.js";

/** Convert a threshold setting ("524288", "512K", "0.5M", "50%") to tokens. Percent needs the model context size. */
export function resolveCompactThresholdTokens(threshold: string | null, contextSize?: number | null): number | null {
  if (!threshold) return null;
  const raw = threshold.trim().toUpperCase();
  const pct = raw.match(/^(\d+(?:\.\d+)?)%$/);
  if (pct) {
    if (!contextSize || contextSize <= 0) return null;
    return Math.round((Number(pct[1]) / 100) * contextSize);
  }
  const m = raw.match(/^(\d+(?:\.\d+)?)([KM]?)$/);
  if (!m) return null;
  const mult = m[2] === "M" ? 1_000_000 : m[2] === "K" ? 1_000 : 1;
  const tokens = Math.round(Number(m[1]) * mult);
  return Number.isFinite(tokens) && tokens > 0 ? tokens : null;
}

export interface AgyCompactDecision {
  contextTokens: number;
  thresholdTokens: number;
}

/** Decide whether a just-finished turn should trigger an AGY `/compact`. */
export function shouldCompactAgyAfterTurn(
  turn: Pick<TurnRecord, "provider" | "role" | "status" | "usage_json"> | null,
  threshold: string | null
): AgyCompactDecision | null {
  if (!turn || turn.provider !== "agy" || turn.role !== "primary" || turn.status !== "done") return null;
  let usage: { context_used?: number; context_size?: number } | null = null;
  try {
    usage = turn.usage_json ? (JSON.parse(turn.usage_json) as { context_used?: number; context_size?: number }) : null;
  } catch {
    usage = null;
  }
  const used = usage?.context_used;
  if (typeof used !== "number" || !Number.isFinite(used) || used <= 0) return null;
  const thresholdTokens = resolveCompactThresholdTokens(threshold, usage?.context_size);
  if (!thresholdTokens || used < thresholdTokens) return null;
  return { contextTokens: used, thresholdTokens };
}
