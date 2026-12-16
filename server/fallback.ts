import type { Provider } from "./types.js";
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
  const text = `${result.errorMessage ?? ""}\n${(result.response ?? "").slice(0, 600)}`.trim();
  if (!text) return false;
  return RETRYABLE_FAILURE_PATTERNS.some((re) => re.test(text));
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
