import assert from "node:assert/strict";
import { test } from "node:test";
import { compactNote } from "./compactNote.js";

test("a finished compaction reads as one plain line in both languages", () => {
  const idle = "유휴 자동 압축 완료 (54분 유휴, 문맥 350k 토큰, 프롬프트 캐시 만료 전 정리)";
  assert.equal(compactNote(idle, "ko"), "쉬는 동안 대화를 압축했습니다 (350k 토큰)");
  assert.equal(compactNote(idle, "en"), "Compacted while idle (350k tokens)");
  assert.equal(compactNote("문맥 기준 자동 압축 완료 (문맥 1.2M 토큰, 기준 400k)", "ko"), "대화가 길어져 압축했습니다 (1.2M 토큰)");
  assert.equal(compactNote("Claude 세션 문맥을 압축했습니다 (ab12cd34).", "ko"), "대화를 압축했습니다");
});
