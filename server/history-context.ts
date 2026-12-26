import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const CONTAINERS = new Set(["Project", "Projects", "Spring", "Studies", "_active", "repos"]);
const SKIP_NON_MAIN = new Set(["home", "tmp", "root", "unknown", "library", "documents"]);

const DEFAULT_MAX_LINES = 8;
const DEFAULT_DECISION_CHARS = 140;
const DEFAULT_WHY_CHARS = 70;
const DEFAULT_BODY_CHARS = 1200;
const DEFAULT_WIKI_CHARS = 1800;
const DEFAULT_TODAY_CHARS = 1100;

export interface HistoryProjectTarget {
  org: "company" | "personal";
  project: string;
  isMainHub: boolean;
}

function normName(s: string): string {
  const cleaned = (s || "").trim().replace(/^[_.]+/, "").replace(/[\s_]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "unknown";
}

/** Personal folder rules, kept in bridge-projects.json next to history.db. Without the file every folder is personal. */
export interface HistoryProjectRules {
  /** Folders under the home folder whose subfolders are company projects, e.g. "Desktop/acme" */
  companyRoots: string[];
  /** Single Desktop folders that are company projects */
  companyFolders: string[];
  /** Desktop folders whose subfolders are projects named "<prefix>-<subfolder>" */
  groups: Record<string, { prefix: string; alias?: Record<string, string> }>;
  renames: Record<string, string>;
}

const NO_RULES: HistoryProjectRules = { companyRoots: [], companyFolders: [], groups: {}, renames: {} };

export function loadHistoryProjectRules(file: string): HistoryProjectRules {
  try {
    return { ...NO_RULES, ...(JSON.parse(fs.readFileSync(file, "utf8")) as Partial<HistoryProjectRules>) };
  } catch {
    return NO_RULES;
  }
}

export function defaultHistoryRulesFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(path.dirname(defaultHistoryDbPath(env)), "bridge-projects.json");
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function fromEncodedTmp(enc: string, rules: HistoryProjectRules): { org: "company" | "personal"; project: string } {
  const e = enc.replace(/^-+/, "");
  for (const root of rules.companyRoots) {
    const m = e.match(new RegExp(`^Users-[^-]+-${escapeRe(root.replace(/\//g, "-"))}-(.+)$`));
    if (m) return { org: "company", project: normName(m[1]) };
  }
  if (/^Users-[^-]+-Desktop$/.test(e)) return { org: "personal", project: "desktop" };
  return { org: "personal", project: "tmp" };
}

function companyProject(p: string, rules: HistoryProjectRules): string | null {
  for (const root of rules.companyRoots) {
    const m = p.match(new RegExp(`/${escapeRe(root)}(?:/([^/]+))?(?:/|$)`));
    if (m) return normName(m[1] ?? path.posix.basename(root));
  }
  return null;
}

/**
 * Mirrors ~/Archive/ai-history/tools/extract.py map_project() so Bridge queries
 * match the exact (org, project) keys stored in history.db.
 */
export function mapHistoryProject(rawPath: string, rules = loadHistoryProjectRules(defaultHistoryRulesFile())): HistoryProjectTarget {
  if (!rawPath) return { org: "personal", project: "unknown", isMainHub: false };
  let p = rawPath.replace(/\\/g, "/");
  if (p.length > 1) p = p.replace(/\/+$/, "");

  let org: "company" | "personal" = "personal";
  let project = "unknown";
  const unwrap = (segs: string[]) => {
    let rest = segs;
    while (rest.length > 1 && CONTAINERS.has(rest[0])) rest = rest.slice(1);
    return rest;
  };

  const tmpMatch = p.match(/^\/(?:private\/)?tmp\/claude-\d+\/(-[^/]+)(?:\/|$)/);
  const company = tmpMatch ? null : companyProject(p, rules);
  const userMatch = p.match(/^\/Users\/[^/]+(?:\/(.*))?$/);
  if (tmpMatch) {
    ({ org, project } = fromEncodedTmp(tmpMatch[1], rules));
  } else if (p === "/") {
    project = "root";
  } else if (company) {
    org = "company";
    project = company;
  } else if (/^\/(?:private\/)?(?:tmp|var)(?:\/|$)/.test(p)) {
    project = "tmp";
  } else if (!userMatch) {
    const segs = p.split("/").filter(Boolean);
    project = segs.length > 0 ? normName(segs[0]) : "unknown";
  } else {
    const segs = (userMatch[1] || "").split("/").filter(Boolean);
    if (segs.length === 0) {
      project = "home";
    } else if (segs[0] === "Desktop") {
      const top = segs[1];
      if (!top) {
        project = "desktop";
      } else if (rules.companyFolders.includes(top)) {
        org = "company";
        project = normName(top);
      } else {
        const d = unwrap(segs.slice(1));
        const group = rules.groups[d[0]];
        if (group) project = d.length > 1 ? `${group.prefix}-${normName(group.alias?.[d[1]] ?? d[1])}` : group.prefix;
        else project = normName(d[0]);
      }
    } else if (segs[0] === "Library") {
      project = segs.length > 2 && segs[1] === "Application Support" ? normName(segs[2]) : "library";
    } else if (segs[0] === "Documents") {
      project = segs.length > 1 && segs[1] === "Codex" ? "codex-app" : "documents";
    } else {
      project = normName(unwrap(segs)[0]);
    }
  }

  project = rules.renames[project] ?? project;
  const isMainHub = org === "personal" && project.toLowerCase() === "desktop";
  return { org, project, isMainHub };
}

function clip(s: string, n: number): string {
  const flat = (s || "").replace(/\s+/g, " ").trim();
  return flat.length <= n ? flat : `${flat.slice(0, n - 1).trimEnd()}…`;
}

function extractField(text: string, key: string): string {
  const prefix = `${key}:`;
  for (const line of (text || "").split(/\r?\n/)) {
    if (line.startsWith(prefix)) {
      return line.slice(prefix.length).trim();
    }
  }
  return "";
}

function clipLines(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const out: string[] = [];
  let used = 0;
  for (const line of trimmed.split(/\r?\n/)) {
    const add = line.length + (out.length > 0 ? 1 : 0);
    if (used + add > maxChars - 24 && out.length > 0) {
      out.push("… (예산 초과로 이하 생략)");
      break;
    }
    out.push(line);
    used += add;
  }
  return out.join("\n").trim();
}

export function isHistoryInjectEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = (env.BRIDGE_HISTORY_INJECT ?? "on").trim().toLowerCase();
  return flag !== "0" && flag !== "off" && flag !== "false";
}

export function isHistoryWikiEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = (env.BRIDGE_HISTORY_WIKI ?? "on").trim().toLowerCase();
  return flag !== "0" && flag !== "off" && flag !== "false";
}

export function defaultHistoryDbPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.BRIDGE_HISTORY_DB?.trim()) return env.BRIDGE_HISTORY_DB.trim();
  return path.join(os.homedir(), "Archive", "ai-history", "history.db");
}

export function defaultHistoryWikiDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.BRIDGE_HISTORY_WIKI_DIR?.trim()) return env.BRIDGE_HISTORY_WIKI_DIR.trim();
  return path.join(os.homedir(), "Archive", "ai-history", "wiki");
}

interface TodayDecision {
  at?: string;
  org?: string;
  project?: string;
  decision?: string;
  evidence?: string[];
}

/**
 * Decisions extracted during the current day (ai-history tools/today_decisions.py). The regular decision log only covers
 * finished days. Ignored once decisions/<date>.json exists, so nothing shows up twice. Any problem returns no lines.
 */
export function loadTodayLines(file: string, target: HistoryProjectTarget, now = new Date()): { day: string; lines: string[] } {
  const none = { day: "", lines: [] };
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as { date?: string; decisions?: TodayDecision[] };
    const day = data.date ?? "";
    const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    if (day !== localDay(now) && day !== localDay(yesterday)) return none;
    if (fs.existsSync(path.join(path.dirname(file), "..", "decisions", `${day}.json`))) return none;
    const lines: string[] = [];
    let used = 0;
    const items = [...(data.decisions ?? [])].sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
    for (const it of items) {
      if (it.org !== target.org || !(target.isMainHub || it.project === target.project) || !it.decision) continue;
      const tag = target.isMainHub && it.project && it.project !== "desktop" ? `[${it.project}] ` : "";
      const ev = it.evidence?.[0] ? ` [근거 ${it.evidence[0]}]` : "";
      const line = `- ${(it.at ?? "").slice(11, 16)} ${tag}${clip(it.decision, DEFAULT_DECISION_CHARS)}${ev}`;
      if (lines.length > 0 && used + line.length > DEFAULT_TODAY_CHARS) break;
      lines.push(line);
      used += line.length;
      if (lines.length >= DEFAULT_MAX_LINES) break;
    }
    return { day, lines };
  } catch {
    return none;
  }
}

export interface LoadHistoryContextOptions {
  cwd: string;
  provider?: string;
  /** True when injecting right after compaction (applies to all providers including Claude). */
  postCompact?: boolean;
  dbPath?: string;
  wikiDir?: string;
  todayFile?: string;
  maxLines?: number;
  maxChars?: number;
  env?: NodeJS.ProcessEnv;
}

export interface HistoryContextResult {
  block: string;
  target: HistoryProjectTarget;
  count: number;
  sourceKind?: "wiki" | "decisions" | "today";
  skippedReason?: string;
}

interface DecisionRow {
  id: string;
  project: string;
  ts: string | null;
  text: string | null;
  meta: string | null;
}

/**
 * Loads recent non-superseded decision records from ~/Archive/ai-history/history.db (read-only).
 * Uses INDEXED BY idx_records_source so lookups finish in ~10ms even on multi-GB DBs.
 * All decisions of a day share one ts and are stored most important first, hence rid ASC within the day.
 * Any missing DB, lock, or schema drift returns an empty block so turns are never delayed or broken.
 */
export function loadHistoryDecisionsBlock(opts: LoadHistoryContextOptions): HistoryContextResult {
  const base = loadBaseBlock(opts);
  if (base.skippedReason && !["db_missing", "no_decisions", "db_error"].includes(base.skippedReason)) return base;
  const archive = path.dirname(opts.dbPath ?? defaultHistoryDbPath(opts.env ?? process.env));
  const today = loadTodayLines(opts.todayFile ?? path.join(archive, "state", "today-decisions.json"), base.target);
  if (today.lines.length === 0) return base;
  const head = `[${today.day}에 정한 것 (임시, 자동 추출)]\n최신순입니다. 서로 어긋나면 위의 것이 나중 결정입니다.\n${today.lines.join("\n")}`;
  return {
    block: base.block ? `${head}\n\n${base.block}` : head,
    target: base.target,
    count: base.count + today.lines.length,
    sourceKind: base.sourceKind ?? "today",
  };
}

function loadBaseBlock(opts: LoadHistoryContextOptions): HistoryContextResult {
  const env = opts.env ?? process.env;
  const rules = loadHistoryProjectRules(
    opts.dbPath ? path.join(path.dirname(opts.dbPath), "bridge-projects.json") : defaultHistoryRulesFile(env)
  );
  const target = mapHistoryProject(opts.cwd, rules);

  if (!isHistoryInjectEnabled(env)) {
    return { block: "", target, count: 0, skippedReason: "disabled" };
  }

  // Claude CLI's own SessionStart hook (session_decisions.py) injects wiki/decisions for both
  // Main (Desktop) and project threads on startup/clear. Inject here for non-Claude providers
  // (AGY/Codex) and for all providers right after compaction.
  if (opts.provider === "claude" && !opts.postCompact) {
    return { block: "", target, count: 0, skippedReason: "claude_hook_handles" };
  }

  if (!target.isMainHub && SKIP_NON_MAIN.has(target.project.toLowerCase())) {
    return { block: "", target, count: 0, skippedReason: "skipped_project" };
  }

  // Prefer Living State Wiki page when present (<=40 lines, 100% pinned, preserves ## My Notes).
  if (isHistoryWikiEnabled(env)) {
    const wikiDir = opts.wikiDir ?? defaultHistoryWikiDir(env);
    const wikiPath = path.join(wikiDir, target.org, `${target.project}.md`);
    try {
      if (fs.existsSync(wikiPath)) {
        const raw = fs.readFileSync(wikiPath, "utf8").trim();
        if (raw.length > 0) {
          const body = clipLines(raw, opts.maxChars ?? DEFAULT_WIKI_CHARS);
          const bulletCount = body
            .split(/\r?\n/)
            .filter((ln) => ln.trimStart().startsWith("- ")).length;
          const header = `[작업 이력(History) 프로젝트 상태 페이지 (${target.project}, ${target.org})]`;
          const note = opts.postCompact
            ? "컨텍스트 압축 직후 프로젝트 상태 페이지를 다시 주입했습니다. 세부 근거는 history MCP의 get_record(id)로 확인하세요."
            : "매일 자동 갱신되는 프로젝트 상태 페이지입니다. 세부 근거는 history MCP의 get_record(id)로 확인하세요.";
          return {
            block: `${header}\n${note}\n${body}`,
            target,
            count: Math.max(bulletCount, 1),
            sourceKind: "wiki",
          };
        }
      }
    } catch {
      // Fall back cleanly to history.db decisions.
    }
  }

  const dbPath = opts.dbPath ?? defaultHistoryDbPath(env);
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { block: "", target, count: 0, skippedReason: "db_missing" };
  }

  const maxLines = opts.maxLines ?? DEFAULT_MAX_LINES;
  const maxChars = opts.maxChars ?? DEFAULT_BODY_CHARS;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    let rows: DecisionRow[];
    if (target.isMainHub) {
      // Main (~/Desktop): cross-project personal decisions so Main sees recent choices across personal threads.
      const stmt = db.prepare(
        "SELECT id, project, ts, text, meta FROM records INDEXED BY idx_records_source " +
          "WHERE source = 'decision' AND org = 'personal' " +
          "ORDER BY ts DESC, rid ASC LIMIT ?"
      );
      rows = stmt.all(maxLines * 5) as unknown as DecisionRow[];
    } else {
      const names = [target.project];
      for (const [oldName, newName] of Object.entries(rules.renames)) {
        if (newName === target.project && !names.includes(oldName)) names.push(oldName);
      }
      const placeholders = names.map(() => "?").join(",");
      const stmt = db.prepare(
        "SELECT id, project, ts, text, meta FROM records INDEXED BY idx_records_source " +
          `WHERE source = 'decision' AND org = ? AND project IN (${placeholders}) ` +
          "ORDER BY ts DESC, rid ASC LIMIT ?"
      );
      rows = stmt.all(target.org, ...names, maxLines * 4) as unknown as DecisionRow[];
    }

    const lines: string[] = [];
    let used = 0;
    for (const row of rows) {
      let meta: Record<string, unknown> = {};
      try {
        meta = JSON.parse(row.meta || "{}") as Record<string, unknown>;
      } catch {
        meta = {};
      }
      if (target.org === "personal" && meta.company_hint) continue;
      if (meta.status === "superseded" || meta.status === "rejected") continue;

      const dec = extractField(row.text || "", "결정");
      if (!dec) continue;
      let why = extractField(row.text || "", "이유");
      if (why.startsWith("(기록에 이유 없음")) why = "";

      const ev = Array.isArray(meta.evidence) ? (meta.evidence as string[]) : [];
      const evSuffix =
        ev.length > 0 ? `, 근거 ${ev[0]}${ev.length > 1 ? ` 외 ${ev.length - 1}` : ""}` : "";
      const projTag = target.isMainHub && row.project && row.project !== "desktop" ? `[${row.project}] ` : "";
      const dateStr = (row.ts || "").slice(0, 10);

      let line = `- ${dateStr} ${projTag}${clip(dec, DEFAULT_DECISION_CHARS)}`;
      if (why) line += ` (이유: ${clip(why, DEFAULT_WHY_CHARS)})`;
      line += ` [id ${row.id}${evSuffix}]`;
      if (meta.status === "disputed") line += " (검토 대기)";

      if (used + line.length > maxChars && lines.length > 0) break;
      lines.push(line);
      used += line.length;
      if (lines.length >= maxLines) break;
    }

    if (lines.length === 0) {
      return { block: "", target, count: 0, skippedReason: "no_decisions" };
    }

    const header = target.isMainHub
      ? "[작업 이력(History) 최근 개인 결정 요약 (프로젝트 횡단)]"
      : `[작업 이력(History) 최근 결정 (${target.project}, ${target.org})]`;
    const note = opts.postCompact
      ? "컨텍스트 압축 직후 핵심 결정을 다시 주입했습니다. 세부 근거는 history MCP의 get_record(id)로 확인하세요."
      : "history.db에서 대체된 결정을 제외한 최신 결정입니다. 세부 근거는 history MCP의 get_record(id)로 확인하세요.";

    return {
      block: `${header}\n${note}\n${lines.join("\n")}`,
      target,
      count: lines.length,
      sourceKind: "decisions",
    };
  } catch {
    return { block: "", target, count: 0, skippedReason: "db_error" };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}
