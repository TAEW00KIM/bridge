// What is folded and opened in the sidebar, kept on this device only.

export const FOLDS_KEY = "bridge-sidebar-folds";

/** groups and projects: folded by hand. empties: folders whose empty projects are shown. All else stands as at first. */
export interface Folds {
  groups: string[];
  projects: string[];
  empties: string[];
}

const KINDS = ["groups", "projects", "empties"] as const;

/** Names of projects that are gone do no harm and are not looked for: a list may be empty only because it is not here yet. */
const MOST = 300;

/** Whatever cannot be read counts as not folded. */
export function parseFolds(raw: string | null): Folds {
  const folds: Folds = { groups: [], projects: [], empties: [] };
  let kept: unknown;
  try {
    kept = JSON.parse(raw ?? "null");
  } catch {
    return folds;
  }
  if (typeof kept !== "object" || kept === null) return folds;
  for (const kind of KINDS) {
    const ids: unknown = (kept as Record<string, unknown>)[kind];
    if (Array.isArray(ids)) folds[kind] = [...new Set(ids.filter((id): id is string => typeof id === "string" && id !== ""))].slice(-MOST);
  }
  return folds;
}

/** The same object when nothing changes, so that nothing is drawn or written again. */
export function withFold(folds: Folds, kind: keyof Folds, id: string, on: boolean): Folds {
  if (folds[kind].includes(id) === on) return folds;
  const rest = folds[kind].filter((x) => x !== id);
  return { ...folds, [kind]: on ? [...rest, id].slice(-MOST) : rest };
}

export function loadFolds(): Folds {
  try {
    return parseFolds(localStorage.getItem(FOLDS_KEY));
  } catch {
    return parseFolds(null);
  }
}

export function saveFolds(folds: Folds) {
  try {
    localStorage.setItem(FOLDS_KEY, JSON.stringify(folds));
  } catch {
    // no room or no storage: it holds until the window closes
  }
}
