export type DecisionFlagCategory =
  | "scope_reduction"
  | "assumption"
  | "fallback_workaround"
  | "unverified"
  | "risky_change";

export interface DecisionFlag {
  id: string;
  turnId: string;
  category: DecisionFlagCategory;
  label: string;
  excerpt: string;
  severity: "info" | "warn";
}

interface Rule {
  category: DecisionFlagCategory;
  label: string;
  severity: "info" | "warn";
  patterns: RegExp[];
}

const TEXT_RULES: Rule[] = [
  {
    category: "scope_reduction",
    label: "범위 축소/보류",
    severity: "warn",
    patterns: [
      /일부\s*생략/,
      /보류(했|하고|로)/,
      /제외(했|하고)/,
      /추후\s*(작업|반영|처리)/,
      /\bout of scope\b/i,
      /\bdeferred\b/i,
      /\bomitted\b/i,
      /\bleft as todo\b/i,
      /\bdescoped\b/i,
    ],
  },
  {
    category: "assumption",
    label: "임의 가정/기본값",
    severity: "info",
    patterns: [
      /가정하고/,
      /임의로\s*(선택|설정|진행|지정)/,
      /별도\s*확인\s*없이/,
      /\bassumed\s+(that|the|a)\b/i,
      /\barbitrarily\b/i,
      /\bdefaulted to\b/i,
    ],
  },
  {
    category: "fallback_workaround",
    label: "임시 우회/폴백",
    severity: "warn",
    patterns: [
      /임시\s*(대처|우회|수정|조치)/,
      /워크어라운드/,
      /우회(했|하여|해서|로\s*처리)/,
      /\bworkaround\b/i,
      /\btemporary fix\b/i,
      /\bbypassed\b/i,
      /\bdisabled\s+(the\s+)?test/i,
    ],
  },
  {
    category: "unverified",
    label: "미확인/검증 생략",
    severity: "warn",
    patterns: [
      /미확인/,
      /실행\s*확인\s*(을\s*)?(못|않)/,
      /테스트(를)?\s*(실행하지\s*못|생략|건너뛰)/,
      /\bnot verified\b/i,
      /\bcould not run\b/i,
      /\bskipped tests?\b/i,
      /\buntested\b/i,
    ],
  },
];

const RISKY_TOOL_PATTERNS: Array<{ re: RegExp; note: string }> = [
  { re: /(?:^|[\s/])\.env(?:\.[a-z0-9_-]+)?(?:\s|$)/i, note: "환경 변수 파일(.env) 접근" },
  { re: /(?:^|[\s/])(package\.json|package-lock\.json|pnpm-lock\.yaml)(?:\s|$)/i, note: "의존성 매니페스트 변경" },
  { re: /(?:migrations?|schema\.sql|prisma\/schema\.prisma)/i, note: "DB 스키마/마이그레이션 변경" },
  { re: /\b(rm\s+-rf|git\s+reset\s+--hard|git\s+push\s+--force)\b/i, note: "파괴적 셸/git 명령 실행" },
];

function stripCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]+`/g, " ");
}

function cleanLine(raw: string): string {
  return raw
    .replace(/^[-*•\d.)\s#]+/, "")
    .replace(/\*\*/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function detectDecisionFlags(params: {
  turnId: string;
  response: string;
  toolEventsJson?: string | null;
}): DecisionFlag[] {
  const { turnId, response, toolEventsJson } = params;
  const flags: DecisionFlag[] = [];
  const seenCategories = new Set<DecisionFlagCategory>();

  const prose = stripCodeBlocks(response || "");
  const lines = prose
    .split(/\r?\n/)
    .map(cleanLine)
    .filter((l) => l.length >= 8);

  for (const rule of TEXT_RULES) {
    if (seenCategories.has(rule.category)) continue;
    for (const line of lines) {
      if (rule.patterns.some((re) => re.test(line))) {
        seenCategories.add(rule.category);
        flags.push({
          id: `${turnId}:${rule.category}`,
          turnId,
          category: rule.category,
          label: rule.label,
          severity: rule.severity,
          excerpt: line.length > 160 ? `${line.slice(0, 157)}...` : line,
        });
        break;
      }
    }
  }

  if (toolEventsJson) {
    try {
      const parsed = JSON.parse(toolEventsJson) as Array<{ name?: string; summary?: string }>;
      if (Array.isArray(parsed)) {
        for (const ev of parsed) {
          const name = String(ev?.name || "");
          if (!/edit|write|bash|run_command|shell/i.test(name)) continue;
          const summary = String(ev?.summary || "");
          const hit = RISKY_TOOL_PATTERNS.find((p) => p.re.test(summary));
          if (hit) {
            flags.push({
              id: `${turnId}:risky_change`,
              turnId,
              category: "risky_change",
              label: "민감 파일/명령",
              severity: "warn",
              excerpt: `${hit.note}: ${summary.slice(0, 110)}`,
            });
            break;
          }
        }
      }
    } catch {
      /* ignore malformed tool JSON */
    }
  }

  return flags;
}
