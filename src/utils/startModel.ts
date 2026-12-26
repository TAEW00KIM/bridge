import { AGY_FALLBACK_MODEL, CODEX_FALLBACK_MODEL, type AppSettings, type Provider, type ProviderInfo } from "../types";

/**
 * The model something new starts with: the one chosen in the settings, else the CLI's newest. The same rule as
 * `defaultModelForProvider` on the server. `defaultModel` of the catalog is only what "auto" stands for.
 */
export function startModel(p: Provider, providers: ProviderInfo[], settings: Pick<AppSettings, "models"> | null | undefined): string {
  const chosen = settings?.models[p];
  if (chosen && chosen !== "auto") return chosen;
  const info = providers.find((x) => x.id === p);
  return info?.defaultModel ?? info?.models[0]?.id ?? (p === "claude" ? "opus" : p === "codex" ? CODEX_FALLBACK_MODEL : AGY_FALLBACK_MODEL);
}
