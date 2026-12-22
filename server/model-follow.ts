import type { ModelOption } from "./providers.js";
import type { Provider } from "./types.js";

/** Newest model id per family, as of the last catalog read. */
export type NewestModels = Record<string, string>;
export interface ModelMove {
  from: string;
  to: string;
}

/** "gemini-4-neon-high" -> family "gemini-neon-high", version [4]; "claude-opus-5-5-high" -> "claude-opus-high", [5, 5]. */
export function splitModelId(id: string): { family: string; version: number[] } {
  const version: number[] = [];
  const family = id.split("-").filter((part) => {
    // Up to two digits per part, so a date such as 20260514 stays in the family name
    if (!/^\d{1,2}(\.\d{1,2})*$/.test(part)) return true;
    version.push(...part.split(".").map(Number));
    return false;
  });
  return { family: family.join("-"), version };
}

export function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export function newestByFamily(models: Pick<ModelOption, "id">[]): NewestModels {
  const best = new Map<string, { id: string; version: number[] }>();
  for (const { id } of models) {
    const { family, version } = splitModelId(id);
    if (version.length === 0) continue;
    const cur = best.get(family);
    if (!cur || compareVersions(version, cur.version) > 0) best.set(family, { id, version });
  }
  return Object.fromEntries([...best].map(([family, { id }]) => [family, id]));
}

/**
 * Moves for families that got a newer model since the last read. Only the previously newest id moves, so a session
 * that was put on an older model on purpose stays there. The first read (no previous state) moves nothing.
 */
export function planModelMoves(prev: NewestModels, next: NewestModels): ModelMove[] {
  const moves: ModelMove[] = [];
  for (const [family, to] of Object.entries(next)) {
    const from = prev[family];
    if (from && from !== to && compareVersions(splitModelId(to).version, splitModelId(from).version) > 0) moves.push({ from, to });
  }
  return moves;
}

export interface FollowStore {
  getSetting(key: string): string | null;
  setSetting(key: string, value: string): void;
  moveThreadModels(provider: Provider, from: string, to: string): number;
}

const STATE_KEY = "model_newest";

/** Called with every real catalog (never with the built-in fallback list). Returns the moves it applied. */
export function followNewModels(
  store: FollowStore,
  provider: Provider,
  models: ModelOption[],
  opts: { enabled: boolean; moveDefault?: (move: ModelMove) => void }
): Array<ModelMove & { threads: number }> {
  if (models.length === 0) return [];
  let state: Partial<Record<Provider, NewestModels>> = {};
  try {
    state = JSON.parse(store.getSetting(STATE_KEY) || "{}") ?? {};
  } catch {
    state = {};
  }
  const prev = state[provider] ?? {};
  const seen = newestByFamily(models);
  // A family missing from one read keeps its last known id, and an older id never replaces a newer one
  const next: NewestModels = { ...prev };
  for (const [family, id] of Object.entries(seen)) {
    if (!prev[family] || compareVersions(splitModelId(id).version, splitModelId(prev[family]).version) > 0) next[family] = id;
  }
  const moves = opts.enabled ? planModelMoves(prev, next) : [];
  const applied = moves.map((m) => {
    opts.moveDefault?.(m);
    return { ...m, threads: store.moveThreadModels(provider, m.from, m.to) };
  });
  if (JSON.stringify(prev) !== JSON.stringify(next)) store.setSetting(STATE_KEY, JSON.stringify({ ...state, [provider]: next }));
  return applied;
}
