// Child -> parent session completion reports.
// A child session's run end (done, failed, waiting for user) is summarized and delivered to its parent
// session as a new turn. If the parent is busy, reports queue until the parent's run ends.

export type ChildReportStatus = "done" | "failed" | "waiting";

export interface ChildReport {
  /** Dedupe key: one report per (turn, kind). */
  key: string;
  parentThreadId: string;
  childThreadId: string;
  childTitle: string;
  status: ChildReportStatus;
  /** Final response text (or the pending question title for "waiting"). */
  text: string;
  createdAt: string;
}

export const REPORT_MAX_LINES = 6;
export const REPORT_PER_CHILD_CHARS = 700;
export const REPORT_TOTAL_CHARS = 3000;
export const REPORT_PROMPT_PREFIX = "[하위 세션 보고]";

export const STATUS_LABEL: Record<ChildReportStatus, string> = {
  done: "완료",
  failed: "실패",
  waiting: "사용자 확인 대기",
};

export function summarizeReportText(text: string, maxLines = REPORT_MAX_LINES, maxChars = REPORT_PER_CHILD_CHARS): string {
  const lines = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  let out = lines.slice(0, maxLines).join("\n");
  let truncated = lines.length > maxLines;
  if (out.length > maxChars) {
    out = out.slice(0, maxChars).trimEnd();
    truncated = true;
  }
  return truncated ? `${out}\n...(이하 생략)` : out;
}

export function buildParentReportPrompt(reports: ChildReport[]): string {
  const header = [
    REPORT_PROMPT_PREFIX,
    "Bridge가 자동으로 보낸 하위 세션 상태 알림입니다. 내용을 읽고 사용자에게 필요한 것을 전해 주세요.",
    "이 알림에 대한 답을 하위 세션에 자동으로 보내지 마세요. 하위 세션에 추가 지시가 필요하면 사용자 확인을 먼저 받으세요.",
  ].join("\n");
  const blocks: string[] = [];
  let budget = REPORT_TOTAL_CHARS;
  let omitted = 0;
  for (const r of reports) {
    const body = summarizeReportText(r.text || "(응답 본문 없음)");
    const block = [
      `- 세션: ${r.childTitle} (threadId: ${r.childThreadId})`,
      `  상태: ${STATUS_LABEL[r.status]}`,
      `  ${r.status === "waiting" ? "대기 중인 요청" : "최종 응답 앞부분"}:`,
      body
        .split("\n")
        .map((l) => `    ${l}`)
        .join("\n"),
    ].join("\n");
    if (block.length > budget && blocks.length > 0) {
      omitted += 1;
      continue;
    }
    blocks.push(block);
    budget -= block.length;
  }
  if (omitted > 0) {
    blocks.push(`- 외 ${omitted}건은 길이 제한으로 생략했습니다. bridge_get_session으로 확인할 수 있습니다.`);
  }
  return `${header}\n\n${blocks.join("\n\n")}`;
}

export interface ParentReportDeps {
  /** True while the parent has an active run (or otherwise cannot take a new turn). */
  isBusy: (threadId: string) => boolean;
  /** Parent still exists and accepts reports (not archived/deleted). */
  canReceive: (threadId: string) => boolean;
  /** Start a new parent turn with the given prompt. Must reject if the parent is already running. */
  send: (parentThreadId: string, prompt: string, batch?: ChildReport[]) => Promise<void>;
  log?: (msg: string) => void;
}

const MAX_SEEN_KEYS = 500;
const MAX_QUEUED_PER_PARENT = 20;

export class ParentReportQueue {
  private queues = new Map<string, ChildReport[]>();
  private seen = new Set<string>();
  private flushing = new Set<string>();

  constructor(private deps: ParentReportDeps) {}

  pending(parentThreadId: string): ChildReport[] {
    return [...(this.queues.get(parentThreadId) ?? [])];
  }

  /** Removes and returns the undelivered reports for a parent (bridge_check_inbox). They are not sent again. */
  take(parentThreadId: string): ChildReport[] {
    const q = this.queues.get(parentThreadId);
    if (!q || q.length === 0) return [];
    this.queues.delete(parentThreadId);
    return q;
  }

  /** Returns false if dropped as a duplicate or invalid target. */
  enqueue(report: ChildReport): boolean {
    if (!report.parentThreadId || report.parentThreadId === report.childThreadId) return false;
    if (this.seen.has(report.key)) return false;
    this.seen.add(report.key);
    if (this.seen.size > MAX_SEEN_KEYS) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    const q = this.queues.get(report.parentThreadId) ?? [];
    // A newer report from the same child supersedes an undelivered "waiting" notice.
    const filtered = q.filter((r) => !(r.childThreadId === report.childThreadId && r.status === "waiting"));
    filtered.push(report);
    while (filtered.length > MAX_QUEUED_PER_PARENT) filtered.shift();
    this.queues.set(report.parentThreadId, filtered);
    void this.flush(report.parentThreadId);
    return true;
  }

  /** Deliver queued reports for a parent if it is idle. Call again when the parent's run ends. */
  async flush(parentThreadId: string): Promise<boolean> {
    const q = this.queues.get(parentThreadId);
    if (!q || q.length === 0) return false;
    if (this.flushing.has(parentThreadId)) return false;
    if (!this.deps.canReceive(parentThreadId)) {
      this.queues.delete(parentThreadId);
      return false;
    }
    if (this.deps.isBusy(parentThreadId)) return false;
    const batch = q.splice(0, q.length);
    this.queues.delete(parentThreadId);
    this.flushing.add(parentThreadId);
    try {
      await this.deps.send(parentThreadId, buildParentReportPrompt(batch), batch);
      return true;
    } catch (err) {
      // Lost a race with another run start: put the batch back; it is retried when that run ends.
      const cur = this.queues.get(parentThreadId) ?? [];
      this.queues.set(parentThreadId, [...batch, ...cur]);
      this.deps.log?.(
        `[parent-report] deferred delivery to ${parentThreadId}: ${err instanceof Error ? err.message : String(err)}`
      );
      return false;
    } finally {
      this.flushing.delete(parentThreadId);
    }
  }
}
