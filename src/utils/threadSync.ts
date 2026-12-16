import type { TurnRecord } from "../types";

export interface MergeTurnsOptions {
  sameThread: boolean;
  /** Turn IDs received over SSE while the snapshot HTTP request was in flight. */
  inFlightSseTurnIds?: ReadonlySet<string>;
}

/**
 * Safely inserts or updates a turn from SSE (turn_start / turn_done).
 * - If the turn does not exist yet (e.g. turn_start was missed during reconnect), appends it.
 * - If it exists and an incoming turn_start has shorter/empty content than already streamed text,
 *   keeps the longer streamed text so live output never flashes blank.
 */
export function upsertTurn(prev: TurnRecord[], incoming: TurnRecord, mode: "start" | "done"): TurnRecord[] {
  const idx = prev.findIndex((t) => t.id === incoming.id);
  if (idx === -1) {
    return [...prev, incoming];
  }
  const existing = prev[idx];
  if (mode === "start") {
    const keepResponse =
      existing.response.length > incoming.response.length ? existing.response : incoming.response;
    const keepThinking =
      (existing.thinking_text?.length ?? 0) > (incoming.thinking_text?.length ?? 0)
        ? existing.thinking_text
        : incoming.thinking_text;
    const keepTools =
      existing.tool_events_json.length > incoming.tool_events_json.length
        ? existing.tool_events_json
        : incoming.tool_events_json;
    const merged: TurnRecord = {
      ...incoming,
      response: keepResponse,
      thinking_text: keepThinking,
      tool_events_json: keepTools,
    };
    return prev.map((t, i) => (i === idx ? merged : t));
  }
  return prev.map((t, i) => (i === idx ? incoming : t));
}

/**
 * Merges a fetched `/api/threads/:id` turn snapshot with current client turns.
 * Prevents an in-flight snapshot from wiping out user messages or streaming replies
 * that arrived via SSE while the HTTP request was still traveling.
 */
export function mergeTurnsWithSnapshot(
  currentTurns: TurnRecord[],
  snapshotTurns: TurnRecord[],
  { sameThread, inFlightSseTurnIds }: MergeTurnsOptions
): TurnRecord[] {
  if (!sameThread) {
    return snapshotTurns;
  }

  const currentById = new Map<string, TurnRecord>();
  for (const t of currentTurns) currentById.set(t.id, t);

  const snapshotIds = new Set<string>();
  const merged = snapshotTurns.map((snap) => {
    snapshotIds.add(snap.id);
    const cur = currentById.get(snap.id);
    if (!cur) return snap;
    // If snapshot still says "running" while SSE already delivered "done" or longer streamed content, keep fresher data.
    if (snap.status === "running" && cur.status !== "running") {
      return cur;
    }
    if (snap.status === "running" && cur.status === "running") {
      return {
        ...snap,
        response: cur.response.length > snap.response.length ? cur.response : snap.response,
        thinking_text:
          (cur.thinking_text?.length ?? 0) > (snap.thinking_text?.length ?? 0)
            ? cur.thinking_text
            : snap.thinking_text,
        tool_events_json:
          cur.tool_events_json.length > snap.tool_events_json.length
            ? cur.tool_events_json
            : snap.tool_events_json,
      };
    }
    return snap;
  });

  if (inFlightSseTurnIds && inFlightSseTurnIds.size > 0) {
    for (const cur of currentTurns) {
      if (!snapshotIds.has(cur.id) && inFlightSseTurnIds.has(cur.id)) {
        merged.push(cur);
      }
    }
  }

  // Return the exact previous array reference when nothing changed to avoid redundant ThreadView re-renders.
  if (merged.length === currentTurns.length) {
    let unchanged = true;
    for (let i = 0; i < merged.length; i++) {
      const a = merged[i];
      const b = currentTurns[i];
      if (
        a.id !== b.id ||
        a.status !== b.status ||
        a.response !== b.response ||
        a.prompt !== b.prompt ||
        a.thinking_text !== b.thinking_text ||
        a.tool_events_json !== b.tool_events_json ||
        a.usage_json !== b.usage_json
      ) {
        unchanged = false;
        break;
      }
    }
    if (unchanged) return currentTurns;
  }

  return merged;
}

/**
 * Extracts 1..9 shortcut index for Cmd+1..9 / Ctrl+1..9 even when Korean IME alters `e.key`.
 */
export function getCmdDigitShortcut(e: {
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  key: string;
  code?: string;
}): number | null {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return null;
  if (e.key >= "1" && e.key <= "9") return Number(e.key);
  if (e.code && /^Digit[1-9]$/.test(e.code)) return Number(e.code.slice(5));
  return null;
}
