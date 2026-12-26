// A request nobody answered in time (server/ask-outcome.ts leaves "/expired" in the conversation).

interface Said {
  id: string;
  role: string;
  prompt: string;
  source_kind?: string | null;
}

/** Come by themselves, in the user's place. */
const NOT_TYPED = new Set(["child_report", "resume", "schedule"]);

/** The one that can still be asked for again: after the user's next message it is a thing of the past. */
export function lastExpired(turns: Said[]): string | null {
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === "user" && !NOT_TYPED.has(turns[i].source_kind ?? "")) return null;
    if (turns[i].role === "system" && turns[i].prompt === "/expired") return turns[i].id;
    // The agent no longer knows what it had asked for.
    if (turns[i].role === "system" && turns[i].prompt === "/clear") return null;
  }
  return null;
}

/** `note` is what stands in the conversation: "30분 동안 답이 없어 실행하지 않았습니다: git push". */
export const askAgainText = (note: string) => `답이 없어 닫힌 요청을 다시 해 주세요. 이번에는 바로 답하겠습니다.\n\n${note}`;
