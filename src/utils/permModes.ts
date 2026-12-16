import type { ClaudePermMode } from "../types";

/** Claude permission modes as shown in Settings and the session drawer; each label says what the mode does. */
export const CLAUDE_PERM_MODE_OPTIONS: ReadonlyArray<{ id: ClaudePermMode; ko: string; en: string }> = [
  { id: "auto", ko: "자동 (안전 검사 후 실행, 묻지 않음)", en: "Auto (runs after a safety check, never asks)" },
  { id: "acceptEdits", ko: "편집은 허용 (파일 편집은 바로, 나머지는 묻기)", en: "Accept edits (edits run, other tools ask)" },
  { id: "plan", ko: "계획만 (읽고 계획만 세움, 바꾸지 않음)", en: "Plan only (reads and plans, changes nothing)" },
  { id: "dontAsk", ko: "허용 목록만 (나머지는 묻지 않고 거부)", en: "Allow list only (denies the rest without asking)" },
  { id: "bypassPermissions", ko: "권한 무시 (검사 없이 모두 실행)", en: "Bypass permissions (runs everything, no checks)" },
];
