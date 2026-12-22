import type { Lang } from "../i18n";

/** One plain line for a finished compaction. The server stores a longer Korean sentence; both languages are built here. */
export function compactNote(stored: string, lang: Lang): string {
  const size = stored.match(/문맥 ([\d.]+[kKmM]?) 토큰/)?.[1];
  const [ko, en] = stored.startsWith("유휴 자동 압축 완료")
    ? ["쉬는 동안 대화를 압축했습니다", "Compacted while idle"]
    : stored.startsWith("문맥 기준 자동 압축 완료")
      ? ["대화가 길어져 압축했습니다", "Compacted because the conversation got long"]
      : ["대화를 압축했습니다", "Compacted the conversation"];
  if (lang === "ko") return size ? `${ko} (${size} 토큰)` : ko;
  return size ? `${en} (${size} tokens)` : en;
}
