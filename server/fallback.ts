import type { Provider, ToolEventItem } from "./types.js";
import type { ProviderLimits, UsageLimitsReport } from "./usage-limits.js";

export interface FallbackCandidateResult {
  provider: Provider;
  model: string;
  reason: string;
}

const RETRYABLE_FAILURE_PATTERNS: RegExp[] = [
  /\b429\b/i,
  /\b50[234]\b/i,
  /\b529\b/i,
  /rate[\s_-]?limit/i,
  /too many requests/i,
  /quota[\s_-]?exceeded/i,
  /usage[\s_-]?limit/i,
  /overloaded/i,
  /capacity/i,
  /temporarily unavailable/i,
  /resource[\s_-]?exhausted/i,
  /credit balance is too low/i,
  /한도\s*(초과|소진)/,
  /사용량\s*한도/,
];

export function isRetryableProviderFailure(result: {
  ok: boolean;
  aborted?: boolean;
  errorMessage?: string;
  response?: string;
}): boolean {
  if (result.ok || result.aborted) return false;
  // The answer text can mention "429" or "capacity" on its own, so it only counts when there is no error message.
  const text = (result.errorMessage ?? "").trim() || (result.response ?? "").slice(0, 600).trim();
  if (!text) return false;
  return RETRYABLE_FAILURE_PATTERNS.some((re) => re.test(text));
}

const NO_SIDE_EFFECT_TOOL_RE =
  /^(read|grep|glob|ls|webfetch|websearch|todowrite|toolsearch|read_file|view_file|grep_search|find_by_name|list_dir|search_web|read_url_content|update_steps|update_focus|view_file_outline|view_code_item|view_content_chunk|list_resources|read_resource|command_status|read_terminal|todoread|tasklist|taskget|listmcpresourcestool|readmcpresourcetool|mcp__bridge__bridge_ask_neon)$/i;

/**
 * A fallback provider starts the request over from the original prompt, so it must not run once a tool may already
 * have changed something (edit, shell, commit, message). Unknown tools count as side effects.
 */
export function mayHaveSideEffects(tools: ToolEventItem[]): boolean {
  return tools.some((t) => !NO_SIDE_EFFECT_TOOL_RE.test((t.name || "").trim()));
}

function isExhausted(limits: ProviderLimits | undefined, minRemainingPct: number): boolean {
  if (!limits || limits.status !== "ok") return false;
  const fiveLow = limits.fiveHour !== null && limits.fiveHour.remainingPct <= minRemainingPct;
  const weekLow = limits.weekly !== null && limits.weekly.remainingPct <= minRemainingPct;
  return fiveLow || weekLow;
}

function remainingSummary(limits: ProviderLimits | undefined): string {
  if (!limits || limits.status !== "ok") return "한도 정보 없음";
  const parts: string[] = [];
  if (limits.fiveHour !== null) parts.push(`5h ${limits.fiveHour.remainingPct}%`);
  if (limits.weekly !== null) parts.push(`7d ${limits.weekly.remainingPct}%`);
  return parts.length > 0 ? parts.join(", ") : "사용 가능";
}

export function pickFallbackTarget(params: {
  failedProvider: Provider;
  fallbackOrder: Provider[];
  modelDefaults: Record<Provider, string>;
  usageLimits?: UsageLimitsReport | null;
  minRemainingPct?: number;
}): FallbackCandidateResult | null {
  const { failedProvider, fallbackOrder, modelDefaults, usageLimits = null, minRemainingPct = 5 } = params;
  const candidates = fallbackOrder.filter((p, idx) => p !== failedProvider && fallbackOrder.indexOf(p) === idx);
  if (candidates.length === 0) return null;

  const limitsFor = (p: Provider): ProviderLimits | undefined => {
    if (!usageLimits) return undefined;
    if (p === "claude") return usageLimits.claude;
    if (p === "agy") return usageLimits.agy;
    return undefined;
  };

  // Pass 1: prefer candidates that are logged in and not exhausted.
  for (const candidate of candidates) {
    const lim = limitsFor(candidate);
    if (lim?.status === "login_required") continue;
    if (isExhausted(lim, minRemainingPct)) continue;
    return {
      provider: candidate,
      model: modelDefaults[candidate] || "auto",
      reason: remainingSummary(lim),
    };
  }

  return null;
}
