import type { ProjectGroup, ProjectRecord, ThreadRecord } from "../types";

// How the projects and sessions of the sidebar become lines. Drawn by components/Sidebar.tsx.

export const PROJECT_GROUPS: ProjectGroup[] = ["Main", "회사", "개발", "학교", "생활"];

const groupOf = (p: ProjectRecord): ProjectGroup => p.group_name || "개발";

/** A bot's conversations are reached through the bot, not listed again under its project. */
export const isListed = (t: ThreadRecord): boolean => !t.archived && !t.bot_id;

/**
 * folder: Main has no folder line above it, so its projects are the headings themselves.
 * line:   the only session of a project, on one line with it.
 * list:   the project, and its sessions under it.
 * empty:  no session yet; stands with the other empty ones at the end of the folder.
 */
export type ProjectShape = "folder" | "line" | "list" | "empty";

export interface ProjectRow {
  project: ProjectRecord;
  shape: ProjectShape;
  /** The sessions of the project, those that do not match a search left out. */
  threads: ThreadRecord[];
  /** Every session of it stands at the top, waiting for an answer. */
  allWaitingAbove: boolean;
}

export interface FolderRows {
  group: ProjectGroup;
  /** All projects of the folder in their saved order, whatever is shown of them. */
  projects: ProjectRecord[];
  rows: ProjectRow[];
  empties: ProjectRow[];
}

/**
 * The shape follows the number of sessions a project has, not how many are left of them by a search or by waiting at
 * the top: a line must not fold and unfold each time a session asks for approval.
 */
export function buildFolders(
  projects: ProjectRecord[],
  threads: ThreadRecord[],
  matches?: (project: ProjectRecord, thread: ThreadRecord) => boolean
): FolderRows[] {
  const listed = threads.filter(isListed);
  const folders: FolderRows[] = [];
  for (const group of PROJECT_GROUPS) {
    const own = projects.filter((p) => groupOf(p) === group);
    if (own.length === 0) continue;
    const folder: FolderRows = { group, projects: own, rows: [], empties: [] };
    for (const project of own) {
      const all = listed.filter((t) => t.project_id === project.id);
      const shown = matches ? all.filter((t) => matches(project, t)) : all;
      if (matches && shown.length === 0) continue;
      const shape: ProjectShape =
        group === "Main" ? "folder" : all.length === 0 ? "empty" : all.length === 1 ? "line" : "list";
      const allWaitingAbove = !matches && all.length > 0 && all.every((t) => t.waitingApproval);
      (shape === "empty" ? folder.empties : folder.rows).push({ project, shape, threads: shown, allWaitingAbove });
    }
    folders.push(folder);
  }
  return folders;
}

const plain = (s: string) => s.normalize("NFC").trim().toLowerCase();

/** What stands behind the title on a shared line: nothing when both have the same name. */
export function projectNameBeside(project: ProjectRecord, thread: ThreadRecord): string {
  return plain(project.name) === plain(thread.title) ? "" : project.name;
}

/** The ids with one of them moved before or after another; null when nothing moves. */
export function reorderIds(ids: string[], sourceId: string, targetId: string, pos: "before" | "after"): string[] | null {
  if (sourceId === targetId) return null;
  const rest = ids.filter((id) => id !== sourceId);
  const at = rest.indexOf(targetId);
  if (at < 0) return null;
  rest.splice(pos === "before" ? at : at + 1, 0, sourceId);
  return rest;
}

export function buildProjectThreadHierarchy(projThreads: ThreadRecord[]): {
  topLevel: ThreadRecord[];
  childrenByParent: Map<string, ThreadRecord[]>;
} {
  const idSet = new Set(projThreads.map((t) => t.id));
  const topLevel: ThreadRecord[] = [];
  const childrenByParent = new Map<string, ThreadRecord[]>();
  for (const t of projThreads) {
    const pid = t.parent_thread_id;
    if (pid && pid !== t.id && idSet.has(pid)) {
      const list = childrenByParent.get(pid);
      if (list) list.push(t);
      else childrenByParent.set(pid, [t]);
    } else {
      topLevel.push(t);
    }
  }
  return { topLevel, childrenByParent };
}

/** The sessions from top to bottom, as ⌘1 to ⌘9 and the switcher count them. */
export function getOrderedVisibleThreads(projects: ProjectRecord[], threads: ThreadRecord[]): ThreadRecord[] {
  const ordered: ThreadRecord[] = [];
  const visited = new Set<string>();
  const pushWithChildren = (t: ThreadRecord, childrenByParent: Map<string, ThreadRecord[]>) => {
    if (visited.has(t.id)) return;
    visited.add(t.id);
    ordered.push(t);
    for (const child of childrenByParent.get(t.id) ?? []) {
      pushWithChildren(child, childrenByParent);
    }
  };
  for (const { rows } of buildFolders(projects, threads)) {
    for (const { threads: own } of rows) {
      const { topLevel, childrenByParent } = buildProjectThreadHierarchy(own);
      for (const t of topLevel) pushWithChildren(t, childrenByParent);
      // Fallback in case of cyclic parent pointers
      for (const t of own) pushWithChildren(t, childrenByParent);
    }
  }
  return ordered;
}
