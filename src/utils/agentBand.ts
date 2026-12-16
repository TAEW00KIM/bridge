import type { CompactingInfo, ProjectRecord, Provider, ThreadRecord } from "../types";

export interface LiveToolItem {
  id: string;
  threadId: string;
  label: string;
  startedAt: number;
  finishedAt?: number;
  status: "running" | "done" | "error";
}

export interface AgentBandItem {
  id: string;
  kind: "waiting" | "compacting" | "session" | "tool";
  label: string;
  /** Session title for display (always shown clearly for background runs). */
  threadTitle?: string;
  /** Project name when available (shown when different from current project or in popover). */
  projectName?: string;
  /** Short secondary detail, e.g. currently running tool or subagent summary. */
  detail?: string;
  provider?: Provider;
  startedAt: number;
  finishedAt?: number;
  status: "running" | "done" | "error" | "waiting" | "compacting";
  threadId?: string;
  isCurrentThread?: boolean;
}

export function describeCompactingShort(info: CompactingInfo): string {
  switch (info.reason) {
    case "auto_idle":
      return "유휴 자동 압축 중";
    case "auto_threshold":
      return "자동 압축 중";
    case "auto_cli":
      return "자동 압축 중";
    case "manual":
    default:
      return "문맥 압축 중";
  }
}

export interface BuildAgentBandInput {
  threads: ThreadRecord[];
  projects: ProjectRecord[];
  selectedThreadId: string | null;
  activeRunning: boolean;
  currentTools: LiveToolItem[];
  runStartByThread?: ReadonlyMap<string, number>;
  now?: number;
}

function summarizeSubagents(thread: ThreadRecord): string | undefined {
  const runningSubs = (thread.subagents ?? []).filter((s) => s.status === "running");
  if (runningSubs.length === 0) return undefined;
  const first = runningSubs[0];
  const label = first.role || first.task || first.toolName;
  if (runningSubs.length === 1) return label;
  return `${label} +${runningSubs.length - 1}`;
}

function resolveRunStartedAt(
  thread: ThreadRecord,
  runStartByThread: ReadonlyMap<string, number> | undefined,
  fallbackNow: number
): number {
  if (thread.runStartedAt) {
    const parsed = Date.parse(thread.runStartedAt);
    if (!Number.isNaN(parsed)) return parsed;
  }
  const tracked = runStartByThread?.get(thread.id);
  if (tracked) return tracked;
  const updated = Date.parse(thread.updated_at);
  return Number.isNaN(updated) ? fallbackNow : updated;
}

/**
 * Builds the composer background/activity strip items:
 * 1. Waiting-approval background sessions (highest priority)
 * 2. Other running background sessions (with clear session title, provider, project, live detail)
 * 3. Current session's active tool(s) only while the current session is actually running
 *    (stale tools from other threads are strictly excluded).
 */
export function buildAgentBandItems({
  threads,
  projects,
  selectedThreadId,
  activeRunning,
  currentTools,
  runStartByThread,
  now = Date.now(),
}: BuildAgentBandInput): AgentBandItem[] {
  const projectById = new Map<string, ProjectRecord>();
  for (const p of projects) projectById.set(p.id, p);

  const waitingOther: AgentBandItem[] = threads
    .filter((th) => Boolean(th.waitingApproval) && th.id !== selectedThreadId)
    .map((th) => {
      const projectName = projectById.get(th.project_id)?.name;
      return {
        id: `wait:${th.id}`,
        kind: "waiting",
        label: th.title,
        threadTitle: th.title,
        projectName,
        detail: th.liveTool?.summary,
        provider: th.primary_provider,
        startedAt: resolveRunStartedAt(th, runStartByThread, now),
        status: "waiting",
        threadId: th.id,
        isCurrentThread: false,
      };
    });

  const otherCompacting: AgentBandItem[] = threads
    .filter((th) => Boolean(th.compacting) && !th.waitingApproval && th.id !== selectedThreadId)
    .map((th) => {
      const projectName = projectById.get(th.project_id)?.name;
      const parsedStart = th.compacting?.startedAt ? Date.parse(th.compacting.startedAt) : NaN;
      return {
        id: `compact:${th.id}`,
        kind: "compacting",
        label: th.title,
        threadTitle: th.title,
        projectName,
        detail: th.compacting ? describeCompactingShort(th.compacting) : "자동 압축 중",
        provider: th.primary_provider,
        startedAt: Number.isNaN(parsedStart) ? now : parsedStart,
        status: "compacting",
        threadId: th.id,
        isCurrentThread: false,
      };
    });

  const otherRunning: AgentBandItem[] = threads
    .filter((th) => Boolean(th.running) && !th.waitingApproval && !th.compacting && th.id !== selectedThreadId)
    .map((th) => {
      const projectName = projectById.get(th.project_id)?.name;
      const detail = th.liveTool?.summary || summarizeSubagents(th);
      return {
        id: `thread:${th.id}`,
        kind: "session",
        label: th.title,
        threadTitle: th.title,
        projectName,
        detail,
        provider: th.primary_provider,
        startedAt: resolveRunStartedAt(th, runStartByThread, now),
        status: "running",
        threadId: th.id,
        isCurrentThread: false,
      };
    });

  const activeThread = selectedThreadId ? threads.find((th) => th.id === selectedThreadId) : undefined;
  const activeProjectName = activeThread ? projectById.get(activeThread.project_id)?.name : undefined;

  // Strictly scope tool items to the currently selected thread; drop running tools if thread stopped.
  const scopedTools: AgentBandItem[] = currentTools
    .filter((item) => {
      if (!selectedThreadId || item.threadId !== selectedThreadId) return false;
      if (item.status === "running" && !activeRunning) return false;
      return true;
    })
    .map((item) => ({
      id: item.id,
      kind: "tool",
      label: item.label,
      threadTitle: activeThread?.title,
      projectName: activeProjectName,
      provider: activeThread?.primary_provider,
      startedAt: item.startedAt,
      finishedAt: item.finishedAt,
      status: item.status,
      threadId: item.threadId,
      isCurrentThread: true,
    }));

  return [...waitingOther, ...otherCompacting, ...otherRunning, ...scopedTools];
}
