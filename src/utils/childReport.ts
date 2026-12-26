// Parses the child -> parent report prompt (server/parent-report.ts buildParentReportPrompt) for display.
// The prompt itself is written for the model and is sent unchanged; the UI shows only the per-child body
// and a short status.

export type ChildReportDisplayStatus = "done" | "failed" | "waiting" | "expired";

export interface ChildReportItem {
  title: string;
  threadId: string;
  status: ChildReportDisplayStatus | null;
  body: string;
  truncated: boolean;
}

export interface ParsedChildReport {
  items: ChildReportItem[];
  /** Children left out of the prompt for length ("- 외 N건은 ..."). */
  omitted: number;
}

const STATUS_BY_LABEL: Record<string, ChildReportDisplayStatus> = {
  완료: "done",
  실패: "failed",
  "사용자 확인 대기": "waiting",
  "답이 없어 만료됨 (거부 아님)": "expired",
};

const ITEM_RE = /^- 세션: (.+) \(threadId: ([0-9a-f-]{36})\)$/;
const STATUS_RE = /^ {2}상태: (.+)$/;
const LABEL_RE = /^ {2}(최종 응답 앞부분|대기 중인 요청|만료된 요청):$/;
const OMITTED_RE = /^- 외 (\d+)건은 /;
const TRUNCATED_LINE = "...(이하 생략)";
const EMPTY_BODY = "(응답 본문 없음)";

/** Returns null when the text is not in the report format (callers fall back to the raw text). */
export function parseChildReport(prompt: string): ParsedChildReport | null {
  const lines = prompt.replace(/\r\n/g, "\n").split("\n");
  const items: ChildReportItem[] = [];
  let omitted = 0;
  let cur: { item: ChildReportItem; body: string[] } | null = null;

  const flush = () => {
    if (!cur) return;
    let body = cur.body;
    while (body.length > 0 && !body[body.length - 1].trim()) body = body.slice(0, -1);
    if (body.length > 0 && body[body.length - 1].trim() === TRUNCATED_LINE) {
      cur.item.truncated = true;
      body = body.slice(0, -1);
    }
    const text = body.join("\n").trim();
    cur.item.body = text === EMPTY_BODY ? "" : text;
    items.push(cur.item);
    cur = null;
  };

  for (const line of lines) {
    const itemMatch = line.match(ITEM_RE);
    if (itemMatch) {
      flush();
      cur = {
        item: { title: itemMatch[1], threadId: itemMatch[2], status: null, body: "", truncated: false },
        body: [],
      };
      continue;
    }
    const omittedMatch = line.match(OMITTED_RE);
    if (omittedMatch) {
      flush();
      omitted += Number(omittedMatch[1]);
      continue;
    }
    if (!cur) continue; // header lines before the first item
    const statusMatch = line.match(STATUS_RE);
    if (statusMatch && cur.body.length === 0 && cur.item.status === null) {
      cur.item.status = STATUS_BY_LABEL[statusMatch[1].trim()] ?? null;
      continue;
    }
    if (LABEL_RE.test(line) && cur.body.length === 0) continue;
    cur.body.push(line.startsWith("    ") ? line.slice(4) : line.trimStart());
  }
  flush();
  return items.length > 0 ? { items, omitted } : null;
}
