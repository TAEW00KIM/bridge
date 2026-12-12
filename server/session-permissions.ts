// Which session may close which, for the bridge_close_session MCP tool.
// A session may close its own descendants (children, grandchildren, ...). Sessions in a "Main" group project may
// close any session. A call whose caller is unknown (no BRIDGE_THREAD_ID) is refused.

export interface ThreadLink {
  id: string;
  title?: string;
  project_id: string;
  parent_thread_id?: string | null;
}

export interface ProjectLink {
  id: string;
  group_name?: string | null;
}

export type CloseDecision =
  | { ok: true; reason: "main" | "descendant" }
  | { ok: false; reason: string };

/** True when targetId sits below ancestorId in the parent chain (not equal). Cycle-safe. */
export function isDescendantThread(ancestorId: string, targetId: string, threads: ThreadLink[]): boolean {
  const byId = new Map(threads.map((t) => [t.id, t]));
  const seen = new Set<string>();
  let cur = byId.get(targetId)?.parent_thread_id ?? null;
  while (cur && !seen.has(cur)) {
    if (cur === ancestorId) return true;
    seen.add(cur);
    cur = byId.get(cur)?.parent_thread_id ?? null;
  }
  return false;
}

export function decideSessionClose(input: {
  callerThreadId: string | null | undefined;
  targetThreadId: string;
  threads: ThreadLink[];
  projects: ProjectLink[];
}): CloseDecision {
  const { callerThreadId, targetThreadId, threads, projects } = input;
  if (!callerThreadId) {
    return { ok: false, reason: "호출한 세션을 알 수 없어 닫기를 거부했습니다(BRIDGE_THREAD_ID 없음)." };
  }
  const caller = threads.find((t) => t.id === callerThreadId);
  if (!caller) {
    return { ok: false, reason: `호출한 세션(${callerThreadId})을 찾지 못해 닫기를 거부했습니다.` };
  }
  const callerGroup = projects.find((p) => p.id === caller.project_id)?.group_name;
  if (callerGroup === "Main") return { ok: true, reason: "main" };
  if (isDescendantThread(caller.id, targetThreadId, threads)) return { ok: true, reason: "descendant" };
  const target = threads.find((t) => t.id === targetThreadId);
  const label = target?.title ? `${target.title} (${targetThreadId})` : targetThreadId;
  return {
    ok: false,
    reason: `세션 ${label}은 이 세션이 띄운 하위 세션이 아니라 닫을 수 없습니다. 하위 세션만 닫을 수 있고, 그 밖의 세션은 Main이나 사용자가 닫아야 합니다.`,
  };
}
