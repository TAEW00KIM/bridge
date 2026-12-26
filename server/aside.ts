// A short question about a running session, asked next to it: the work goes on and never hears of it.
//
// Nothing of it is kept. Claude's CLI answers from the conversation without tools ("side_question", a request its docs
// do not mention: scripts/check-cli-compat.mjs looks whether it is still there). agy gets a fork of the conversation
// that may do nothing but read, and is closed after the answer.

export const ASIDE_MAX_CHARS = 4_000;
export const ASIDE_TIMEOUT_MS = 90_000;

/** Why there is no answer, in words for the user. */
export class AsideError extends Error {}

export const NOT_LIVE = "지금 켜져 있는 작업이 없어 옆에서 물을 수 없습니다. 그냥 메시지로 물어보세요.";

/** Told to nobody: the one who asked is gone. */
export const LEFT = "곁가지 질문을 닫았습니다.";

/** For an agent that has tools in the fork. Claude's own request needs none of this. */
export const asidePrompt = (question: string) =>
  [
    "[곁가지 질문] 본 작업은 다른 곳에서 계속 돌고 있습니다. 이 대화는 그 사본이며, 답한 뒤 버려집니다.",
    "작업을 이어서 하거나 새로 시작하지 마세요. 도구를 쓰지 말고, 지금까지의 대화만 보고 짧게 답하세요. 대화에 없으면 모른다고 하세요.",
    "",
    question,
  ].join("\n");
