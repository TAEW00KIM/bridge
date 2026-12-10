import type { ProjectRecord, ThreadRecord } from "../types";

const CHOSUNG = [
  "ㄱ", "ㄲ", "ㄴ", "ㄷ", "ㄸ", "ㄹ", "ㅁ", "ㅂ", "ㅃ", "ㅅ",
  "ㅆ", "ㅇ", "ㅈ", "ㅉ", "ㅊ", "ㅋ", "ㅌ", "ㅍ", "ㅎ",
];

const CHOSUNG_SET = new Set(CHOSUNG);

export function extractChosung(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code >= 0xac00 && code <= 0xd7a3) {
      const idx = Math.floor((code - 0xac00) / 588);
      out += CHOSUNG[idx] ?? ch;
    } else if (CHOSUNG_SET.has(ch)) {
      out += ch;
    }
  }
  return out;
}

function isChosungOnly(text: string): boolean {
  const cleaned = text.replace(/\s+/g, "");
  if (!cleaned) return false;
  for (const ch of cleaned) {
    if (!CHOSUNG_SET.has(ch)) return false;
  }
  return true;
}

function stripSymbols(text: string): string {
  return text.toLowerCase().replace(/[\s\-_./:,()[\]{}]+/g, "");
}

function isSubsequence(needle: string, haystack: string): boolean {
  if (!needle) return true;
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (haystack[hi] === needle[ni]) ni++;
  }
  return ni === needle.length;
}

/**
 * `/go` 세션 매칭 점수 (낮을수록 높은 우선순위, null이면 불일치)
 * 순서: 1) 정확 2) 접두 3) 부분 4) 공백/기호 무시 5) 모든 단어 6) 초성 7) 순서대로 글자
 */
export function scoreGoMatch(query: string, candidate: string): number | null {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const c = candidate.toLowerCase();

  if (c === q) return 1;
  if (c.startsWith(q)) return 2;
  if (c.includes(q)) return 3;

  const qCompact = stripSymbols(q);
  const cCompact = stripSymbols(c);
  if (qCompact && cCompact.includes(qCompact)) return 4;

  const words = q.split(/\s+/).filter(Boolean);
  if (words.length > 1 && words.every((w) => c.includes(w))) return 5;

  if (isChosungOnly(q)) {
    const qCho = q.replace(/\s+/g, "");
    const cCho = extractChosung(candidate);
    if (cCho.includes(qCho)) return 6;
  }

  if (qCompact && isSubsequence(qCompact, cCompact)) return 7;
  return null;
}

export interface GoCandidate {
  thread: ThreadRecord;
  projectName: string;
  score: number;
}

export function rankGoThreads(
  query: string,
  threads: ThreadRecord[],
  projects: ProjectRecord[],
  limit = 15
): GoCandidate[] {
  const projMap = new Map(projects.map((p) => [p.id, p.name]));
  const trimmed = query.trim();

  if (!trimmed) {
    return [...threads]
      .sort((a, b) => {
        if (Boolean(a.running) !== Boolean(b.running)) return a.running ? -1 : 1;
        if ((b.pinned || 0) !== (a.pinned || 0)) return (b.pinned || 0) - (a.pinned || 0);
        return b.updated_at.localeCompare(a.updated_at);
      })
      .slice(0, limit)
      .map((thread) => ({
        thread,
        projectName: projMap.get(thread.project_id) || "",
        score: 0,
      }));
  }

  const matches: GoCandidate[] = [];
  for (const thread of threads) {
    const projectName = projMap.get(thread.project_id) || "";
    const titleScore = scoreGoMatch(trimmed, thread.title);
    const fullScore = scoreGoMatch(trimmed, `${projectName} ${thread.title}`);
    const best =
      titleScore !== null && fullScore !== null
        ? Math.min(titleScore, fullScore + 0.5)
        : titleScore !== null
          ? titleScore
          : fullScore !== null
            ? fullScore + 0.5
            : null;
    if (best !== null) {
      matches.push({ thread, projectName, score: best });
    }
  }

  matches.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    return b.thread.updated_at.localeCompare(a.thread.updated_at);
  });

  return matches.slice(0, limit);
}
