// The conversation of a pair on one time axis: the main agent on the left, the second one on the right, a question and
// its answer side by side. Pure, so that the window, the narrow window and the tests see the same rows.
import type { TurnRecord } from "../types";

/** Written by server/partner.ts. */
export const OPEN_MARK = "/neon-open";
export const CLOSE_MARK = "/neon-close";

export type PairTurn = TurnRecord;

/** A piece of the main agent's answer: `text.slice(from, to)`. Its tools, its thinking and the buttons go with the `last`. */
export interface Piece {
  turn: PairTurn;
  from: number;
  to: number;
  last: boolean;
  /** Nothing said since the question that is being answered: the row is there only for the work so far, if there is any. */
  waits?: boolean;
}

export type PairRow =
  /** Over the whole width: from before the second agent came, or after it left. `beside`: a divider between the two columns' rows. */
  | { kind: "wide"; key: string; turn: PairTurn; beside: boolean }
  | { kind: "mark"; key: string; turn: PairTurn; open: boolean }
  /** What the user said to the main agent. */
  | { kind: "user"; key: string; turn: PairTurn }
  /** The main agent speaks. `right`: what the user and the second agent said to each other meanwhile. */
  | { kind: "talk"; key: string; left: Piece | null; right: PairTurn[] }
  /** The main agent's question, and the answer beside it. */
  | { kind: "ask"; key: string; answer: PairTurn }
  /** The review after a turn that changed files. */
  | { kind: "review"; key: string; answer: PairTurn };

/**
 * Where the text can be cut at or after `at`: behind an empty line that is not inside a code block. The user's words to
 * the second agent fall anywhere in what the main one is writing.
 */
function nextBreak(text: string, at: number): number {
  if (at <= 0) return 0;
  let fence = false;
  let pos = 0;
  for (const line of text.split("\n")) {
    if (/^\s*(?:```|~~~)/.test(line)) fence = !fence;
    pos += line.length + 1;
    if (!fence && line.trim() === "" && pos >= at) return Math.min(pos, text.length);
  }
  return text.length;
}

const mark = (t: PairTurn) => t.role === "system" && (t.prompt === OPEN_MARK || t.prompt === CLOSE_MARK);
const besideFromStart = (turns: PairTurn[], mode: "single" | "pair") => {
  const first = turns.find(mark);
  return first ? first.prompt === CLOSE_MARK : mode === "pair";
};

/** The second agent mostly comes while the main one works ("look at it with Neon"): the columns begin with what the user said then. */
function openBeforeTurn(turns: PairTurn[], mode: "single" | "pair"): PairTurn[] {
  if (!turns.some((t) => t.prompt === OPEN_MARK && t.asked_by)) return turns;
  let beside = besideFromStart(turns, mode);
  const out: PairTurn[] = [];
  /** Turns that stand in one column so far. */
  const wide = new Set<string>();
  for (const t of turns) {
    if (!mark(t)) {
      if (!beside) wide.add(t.id);
      out.push(t);
      continue;
    }
    beside = t.prompt === OPEN_MARK;
    let at = beside && t.asked_by && wide.has(t.asked_by) ? out.findIndex((x) => x.id === t.asked_by) : -1;
    if (at < 0) {
      out.push(t);
      continue;
    }
    while (at > 0 && out[at - 1].role === "user") at -= 1;
    for (const x of out.slice(at)) wide.delete(x.id);
    out.splice(at, 0, t);
  }
  return out;
}

export function pairRows(given: PairTurn[], mode: "single" | "pair"): PairRow[] {
  const turns = openBeforeTurn(given, mode);
  let beside = besideFromStart(turns, mode);

  const shown = new Set(turns.map((t) => t.id));
  /** What stands beside a turn of the main agent, in order. */
  const byMain = new Map<string, PairTurn[]>();
  for (const t of turns) {
    if (!t.asked_by || !shown.has(t.asked_by) || mark(t)) continue;
    byMain.set(t.asked_by, [...(byMain.get(t.asked_by) ?? []), t]);
  }
  for (const list of byMain.values()) list.sort((a, b) => (a.asked_at ?? 0) - (b.asked_at ?? 0));

  /** The second agent's answer to the user is its next turn that answers nobody else. */
  const answerTo = new Map<string, PairTurn>();
  const waiting: PairTurn[] = [];
  for (const t of turns) {
    if (t.role === "user" && t.to_role === "verifier") waiting.push(t);
    // One is answered before the next is said. Earlier ones were stopped before the answer had begun.
    else if (t.role === "verifier" && !t.asked_by && t.round === 0 && waiting.length > 0) answerTo.set(waiting.splice(0).at(-1)!.id, t);
  }
  const drawn = new Set<string>();
  const words = (t: PairTurn): PairTurn[] => {
    const answer = answerTo.get(t.id);
    if (answer) drawn.add(answer.id);
    return answer ? [t, answer] : [t];
  };

  const rows: PairRow[] = [];
  /** Turns of the main agent that stand in the left column, with what belongs beside them. */
  const split = new Set<string>();
  const main = (turn: PairTurn) => {
    split.add(turn.id);
    const beside = byMain.get(turn.id) ?? [];
    const end = turn.response.length;
    let from = 0;
    let right: PairTurn[] = [];
    let lastFrom = -1;
    let again = 0;
    const piece = (to: number, last: boolean, waits = false) => {
      // Nothing was said before the question, or between two.
      if (!last && to <= from && right.length === 0) return;
      again = from === lastFrom ? again + 1 : 0;
      lastFrom = from;
      // By its place in the answer: a row must not be drawn anew because rows before it came or it was split.
      // Beside the user's words by those: until the paragraph ends, the place moves with every letter.
      rows.push({ kind: "talk", key: right[0]?.id ?? `${turn.id}:${from}${again ? `:${again}` : ""}`, left: { turn, from, to, last, ...(waits ? { waits } : {}) }, right });
      right = [];
    };
    for (const [i, t] of beside.entries()) {
      const said = Math.min(Math.max(t.asked_at ?? 0, from), end);
      // Not past the next question: what was said after that stays after it.
      const ask = beside.slice(i + 1).find((x) => x.role === "verifier")?.asked_at ?? end;
      const at = t.role === "verifier" ? said : Math.max(Math.min(nextBreak(turn.response, said), ask), from);
      piece(at, false);
      from = at;
      if (t.role === "verifier") rows.push({ kind: "ask", key: t.id, answer: t });
      else right = words(t);
    }
    const asked = beside.at(-1);
    piece(end, true, turn.status === "running" && end <= from && asked?.role === "verifier" && asked.status === "running");
  };

  for (const t of turns) {
    if (mark(t)) {
      beside = t.prompt === OPEN_MARK;
      // Nothing stands before it: the conversation is so from its start.
      if (rows.length > 0) rows.push({ kind: "mark", key: t.id, turn: t, open: beside });
    } else if (drawn.has(t.id) || (t.asked_by && split.has(t.asked_by))) {
      // Beside the words it belongs to, also when it was run again after the second agent had left.
      continue;
    } else if (t.role === "system" || !beside) {
      // What was asked beside a turn of this column stays in sight, in its place in time.
      rows.push({ kind: "wide", key: t.id, turn: t, beside });
    } else if (t.role === "primary") main(t);
    else if (t.role === "verifier") {
      rows.push(t.asked_by ? { kind: "ask", key: t.id, answer: t } : t.round > 0 ? { kind: "review", key: t.id, answer: t } : { kind: "talk", key: t.id, left: null, right: [t] });
    } else if (t.to_role === "verifier") rows.push({ kind: "talk", key: t.id, left: null, right: words(t) });
    else rows.push({ kind: "user", key: t.id, turn: t });
  }
  return rows;
}
