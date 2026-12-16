import type { ToolEventItem } from "./types.js";

export type WatchdogReason = "repeated_error" | "repeated_tool" | "no_edit_spin";

export interface WatchdogAlert {
  id: string;
  threadId: string;
  turnId: string;
  reason: WatchdogReason;
  title: string;
  detail: string;
  suggestedSteer: string;
  toolCount: number;
  detectedAt: string;
}

const EDIT_TOOL_RE = /^(edit|write|notebookedit|edit_file|write_file|replace_file_content|multi_replace_file_content)$/i;

function normalizeSignature(tool: ToolEventItem): string {
  const name = (tool.name || "").trim().toLowerCase();
  const summary = (tool.summary || "")
    .toLowerCase()
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 72);
  return `${name}|${summary}`;
}

export function evaluateTurnWatchdog(params: {
  threadId: string;
  turnId: string;
  tools: ToolEventItem[];
  nowIso?: string;
}): WatchdogAlert | null {
  const { threadId, turnId, tools } = params;
  const settled = tools.filter((t) => t.status === "done" || t.status === "error");
  if (settled.length < 3) return null;
  const detectedAt = params.nowIso ?? new Date().toISOString();

  // 1. Consecutive tool errors (4+ in a row) or identical failing signature (3+ times)
  let trailingErrors = 0;
  for (let i = settled.length - 1; i >= 0; i -= 1) {
    if (settled[i].status === "error") trailingErrors += 1;
    else break;
  }
  const errorCounts = new Map<string, { count: number; sample: ToolEventItem }>();
  for (const t of settled) {
    if (t.status !== "error") continue;
    const sig = normalizeSignature(t);
    const cur = errorCounts.get(sig);
    if (cur) cur.count += 1;
    else errorCounts.set(sig, { count: 1, sample: t });
  }
  const repeatedErrorEntry = [...errorCounts.values()].find((e) => e.count >= 3);

  if (trailingErrors >= 4 || repeatedErrorEntry) {
    const sample = repeatedErrorEntry?.sample ?? settled[settled.length - 1];
    const detail = repeatedErrorEntry
      ? `동일 작업 오류가 ${repeatedErrorEntry.count}회 반복되었습니다: ${sample.summary.slice(0, 80)}`
      : `도구 실행 오류가 연속 ${trailingErrors}회 발생했습니다 (최근: ${sample.summary.slice(0, 80)})`;
    return {
      id: `${turnId}:repeated_error`,
      threadId,
      turnId,
      reason: "repeated_error",
      title: "반복 오류 감지",
      detail,
      suggestedSteer:
        "같은 오류가 반복되고 있습니다. 지금 시도를 멈추고 실패 원인을 한 문장으로 정리한 뒤 다른 접근으로 진행해 주세요.",
      toolCount: settled.length,
      detectedAt,
    };
  }

  // 2. Identical tool + normalized summary called 5+ times in the last 10 settled tools
  const recentWindow = settled.slice(-10);
  const recentCounts = new Map<string, { count: number; sample: ToolEventItem }>();
  for (const t of recentWindow) {
    const sig = normalizeSignature(t);
    const cur = recentCounts.get(sig);
    if (cur) cur.count += 1;
    else recentCounts.set(sig, { count: 1, sample: t });
  }
  const repeatedTool = [...recentCounts.values()].find((e) => e.count >= 5);
  if (repeatedTool) {
    return {
      id: `${turnId}:repeated_tool`,
      threadId,
      turnId,
      reason: "repeated_tool",
      title: "동일 도구 반복 루프 의심",
      detail: `최근 10회 중 같은 작업이 ${repeatedTool.count}회 반복되었습니다: ${repeatedTool.sample.summary.slice(0, 80)}`,
      suggestedSteer:
        "동일한 조회나 명령이 반복되고 있습니다. 지금까지 확인한 내용을 정리하고 다음 단계로 넘어가거나 막힌 점을 알려 주세요.",
      toolCount: settled.length,
      detectedAt,
    };
  }

  // 3. Long spin without any file edits: 28+ settled tools with 0 edits AND either 2+ errors or low diversity
  if (settled.length >= 28) {
    const hasEdit = settled.some((t) => EDIT_TOOL_RE.test(t.name));
    if (!hasEdit) {
      const totalErrors = settled.filter((t) => t.status === "error").length;
      const uniqueRecent = new Set(recentWindow.map(normalizeSignature)).size;
      if (totalErrors >= 2 || uniqueRecent <= 4) {
        return {
          id: `${turnId}:no_edit_spin`,
          threadId,
          turnId,
          reason: "no_edit_spin",
          title: "수정 없이 장기 반복 감지",
          detail: `파일 수정 없이 도구 호출 ${settled.length}회가 누적되었습니다 (오류 ${totalErrors}건).`,
          suggestedSteer:
            "탐색이 길어지고 있습니다. 현재까지 파악한 핵심 근거만 정리하고 바로 구현에 들어가거나 확인이 필요한 점을 질문해 주세요.",
          toolCount: settled.length,
          detectedAt,
        };
      }
    }
  }

  return null;
}
