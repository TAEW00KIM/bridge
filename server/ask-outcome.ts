import { getSettings } from "./settings.js";

// What an approval or question ends with when the user did not decide it. Neither value is an option id, so an adapter
// that only knows options refuses the tool. null stays what it was: the user closed the request.

/** Nobody answered in time. */
export const ASK_EXPIRED = "__bridge_expired__";
/** The user typed a message instead of answering. */
export const ASK_REPLACED = "__bridge_replaced__";

export type AskKind = "permission" | "question";

export const askWaitMinutes = () => getSettings().runs.askWaitMinutes;

/** What the agent is told, or null when the user did decide. */
export function undecidedText(picked: string | null, kind: AskKind): string | null {
  if (picked === ASK_REPLACED) {
    return "사용자가 이 요청에 답하는 대신 새 메시지를 보냈습니다. 실행하지 않았습니다. 새 메시지를 읽고 어떻게 할지 정하세요.";
  }
  if (picked !== ASK_EXPIRED) return null;
  const minutes = askWaitMinutes();
  return kind === "question"
    ? `질문에 ${minutes}분 동안 답이 없어 닫혔습니다. 사용자가 답을 거부한 것이 아니며, 어느 쪽도 고르지 않았습니다. 답이 없어도 되는 일을 먼저 하고, 답이 꼭 필요하면 나중에 다시 묻거나 마지막 답에 남겨 주세요.`
    : `승인 요청에 ${minutes}분 동안 답이 없어 실행하지 않았습니다. 사용자가 거부한 것이 아니며, 허락한 것도 아닙니다. 다른 방법으로 우회하지 마세요. 승인이 필요 없는 일을 먼저 하고, 이 일이 꼭 필요하면 나중에 다시 요청하거나 마지막 답에 승인이 필요하다고 남겨 주세요.`;
}

/** Shown in the conversation after a request expired. */
export const expiredNote = (title: string, kind: AskKind) =>
  `${askWaitMinutes()}분 동안 답이 없어 ${kind === "question" ? "질문이 닫혔습니다" : "실행하지 않았습니다"}: ${title}`;
