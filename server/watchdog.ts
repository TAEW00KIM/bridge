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

/** File-changing tools of every provider (Claude, AGY, Codex). Shared with auto-verify. */
export const EDIT_TOOL_RE =
  /^(edit|write|multiedit|notebookedit|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|file_change|apply_patch)$/i;
const READ_TOOL_RE = /^(read|read_file|view_file)$/i;
const PASSIVE_REPEAT_EXEMPT_RE = /^(read|read_file|view_file|update_steps|update_focus|todowrite|manage_task)$/i;
const SHELL_TOOL_RE = /^(bash|run_command|command_execution)$/i;
const SEARCH_TOOL_RE = /^(grep|grep_search|glob|find_by_name|search_web)$/i;

function compactJson(value: unknown, maxLen = 180): string {
  try {
    return JSON.stringify(value).slice(0, maxLen);
  } catch {
    return "";
  }
}

/**
 * Builds an argument-preserving signature for loop detection so distinct paths,
 * line ranges, byte offsets, or numbered targets do not collapse into the same UI basename.
 */
export function buildToolSignature(
  name: string,
  input: Record<string, unknown> | undefined,
): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const toolName = (name || "").trim();

  if (READ_TOOL_RE.test(toolName)) {
    const filePath = input.Path ?? input.AbsolutePath ?? input.file_path ?? input.path;
    if (typeof filePath === "string" && filePath.trim()) {
      const parts = [filePath.trim()];
      const startLine = input.StartLine ?? input.startLine ?? input.start_line ?? input.offset;
      const endLine = input.EndLine ?? input.endLine ?? input.end_line ?? input.limit;
      if (startLine !== undefined || endLine !== undefined) {
        parts.push(`L:${startLine ?? ""}-${endLine ?? ""}`);
      }
      const byteOffset = input.ByteOffset ?? input.byteOffset ?? input.byte_offset;
      if (byteOffset !== undefined) parts.push(`B:${String(byteOffset)}`);
      if (input.DocumentOptions) parts.push(`doc:${compactJson(input.DocumentOptions, 80)}`);
      if (input.SpreadsheetOptions) parts.push(`sheet:${compactJson(input.SpreadsheetOptions, 80)}`);
      if (input.AudioOptions) parts.push(`aud:${compactJson(input.AudioOptions, 60)}`);
      if (input.VideoOptions) parts.push(`vid:${compactJson(input.VideoOptions, 60)}`);
      return parts.join("|").slice(0, 240);
    }
  }

  if (EDIT_TOOL_RE.test(toolName)) {
    const filePath = input.Path ?? input.TargetFile ?? input.file_path ?? input.path;
    if (typeof filePath === "string" && filePath.trim()) {
      const target =
        typeof input.Target === "string"
          ? input.Target.slice(0, 80)
          : typeof input.old_string === "string"
            ? input.old_string.slice(0, 80)
            : Array.isArray(input.Edits)
              ? compactJson(input.Edits, 100)
              : typeof input.Content === "string"
                ? `len:${input.Content.length}:${input.Content.slice(0, 40)}`
                : typeof input.content === "string"
                  ? `len:${input.content.length}:${input.content.slice(0, 40)}`
                  : "";
      return `${filePath.trim()}|${target}`.slice(0, 240);
    }
  }

  if (SHELL_TOOL_RE.test(toolName)) {
    const cmd = input.CommandLine ?? input.command;
    if (typeof cmd === "string" && cmd.trim()) {
      return cmd.replace(/\s+/g, " ").trim().slice(0, 200);
    }
  }

  if (SEARCH_TOOL_RE.test(toolName)) {
    const query = input.Query ?? input.Pattern ?? input.pattern ?? input.query;
    const scope = input.SearchPath ?? input.path ?? input.domain ?? "";
    if (typeof query === "string" && query.trim()) {
      return `${query.trim()}|${typeof scope === "string" ? scope.trim() : ""}`.slice(0, 200);
    }
  }

  if (toolName === "call_mcp_tool") {
    const server = typeof input.ServerName === "string" ? input.ServerName : "mcp";
    const tool = typeof input.ToolName === "string" ? input.ToolName : "tool";
    return `${server}/${tool}|${compactJson(input.Arguments, 160)}`.slice(0, 240);
  }

  const raw = compactJson(input, 200);
  return raw && raw !== "{}" ? raw : undefined;
}

function normalizeSignature(tool: ToolEventItem): string {
  const name = (tool.name || "").trim().toLowerCase();
  const basis =
    typeof tool.signature === "string" && tool.signature.trim()
      ? tool.signature.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 240)
      : (tool.summary || "").toLowerCase().replace(/\s+/g, " ").trim().slice(0, 96);
  return `${name}|${basis}`;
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

  // 2. Identical non-edit, non-passive tool repetition since the last successful edit:
  //    5+ consecutive identical calls OR 6+ identical calls in the last 12 settled tools since last edit.
  //    Successful file reads and progress/status checks (e.g. transcript.jsonl, output.txt) are exempt;
  //    failing reads are still caught by rule 1 (repeated_error) and long spins by rule 3 (no_edit_spin).
  let lastEditIdx = -1;
  for (let i = settled.length - 1; i >= 0; i -= 1) {
    if (settled[i].status === "done" && EDIT_TOOL_RE.test(settled[i].name)) {
      lastEditIdx = i;
      break;
    }
  }
  const sinceLastEdit = settled
    .slice(lastEditIdx + 1)
    .filter((t) => !EDIT_TOOL_RE.test(t.name) && !(t.status === "done" && PASSIVE_REPEAT_EXEMPT_RE.test(t.name)));

  let trailingSameCount = 0;
  if (sinceLastEdit.length > 0) {
    const tailSig = normalizeSignature(sinceLastEdit[sinceLastEdit.length - 1]);
    for (let i = sinceLastEdit.length - 1; i >= 0; i -= 1) {
      if (normalizeSignature(sinceLastEdit[i]) === tailSig) trailingSameCount += 1;
      else break;
    }
  }

  const recentRepeatWindow = sinceLastEdit.slice(-12);
  const recentCounts = new Map<string, { count: number; sample: ToolEventItem }>();
  for (const t of recentRepeatWindow) {
    const sig = normalizeSignature(t);
    const cur = recentCounts.get(sig);
    if (cur) cur.count += 1;
    else recentCounts.set(sig, { count: 1, sample: t });
  }
  const repeatedTool = [...recentCounts.values()].find((e) => e.count >= 6);
  if (trailingSameCount >= 5 || repeatedTool) {
    const sample =
      trailingSameCount >= 5
        ? sinceLastEdit[sinceLastEdit.length - 1]
        : repeatedTool!.sample;
    const detail =
      trailingSameCount >= 5
        ? `같은 작업이 연속 ${trailingSameCount}회 반복되었습니다: ${sample.summary.slice(0, 80)}`
        : `최근 ${recentRepeatWindow.length}회 중 같은 작업이 ${repeatedTool!.count}회 반복되었습니다: ${sample.summary.slice(0, 80)}`;
    return {
      id: `${turnId}:repeated_tool`,
      threadId,
      turnId,
      reason: "repeated_tool",
      title: "동일 도구 반복 루프 의심",
      detail,
      suggestedSteer:
        "동일한 조회나 명령이 반복되고 있습니다. 지금까지 확인한 내용을 정리하고 다음 단계로 넘어가거나 막힌 점을 알려 주세요.",
      toolCount: settled.length,
      detectedAt,
    };
  }

  // 3. Long spin without any file edits: 28+ settled tools with 0 edits AND either 2+ errors or low diversity
  const recentWindow = settled.slice(-10);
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
