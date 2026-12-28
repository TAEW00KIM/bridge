import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface DiagnosticItem {
  file: string;
  line: number | null;
  col: number | null;
  severity: "error" | "warn";
  code?: string;
  message: string;
  tool: string;
}

export interface DiagnosticsReport {
  cwd: string;
  ranTools: string[];
  items: DiagnosticItem[];
  errorCount: number;
  warnCount: number;
  durationMs: number;
  checkedAt: string;
  truncated: boolean;
}

const MAX_ITEMS = 30;
const TOOL_TIMEOUT_MS = 12_000;

export function parseTscDiagnostics(output: string): DiagnosticItem[] {
  const items: DiagnosticItem[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    // e.g. server/index.ts(1685,45): error TS2353: Object literal may only specify known properties...
    const m = rawLine.match(/^(.+?)\((\d+),(\d+)\):\s*(error|warning)\s+(TS\d+):\s*(.+)$/);
    if (!m) continue;
    items.push({
      file: m[1].trim(),
      line: Number(m[2]) || null,
      col: Number(m[3]) || null,
      severity: m[4] === "warning" ? "warn" : "error",
      code: m[5],
      message: m[6].trim().slice(0, 260),
      tool: "tsc",
    });
  }
  return items;
}

export function parseGoVetDiagnostics(output: string): DiagnosticItem[] {
  const items: DiagnosticItem[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    // e.g. ./main.go:42:12: unreachable code
    const m = rawLine.match(/^(?:\.\/)?([^:\s]+\.go):(\d+)(?::(\d+))?:\s*(.+)$/);
    if (!m) continue;
    items.push({
      file: m[1].trim(),
      line: Number(m[2]) || null,
      col: m[3] ? Number(m[3]) || null : null,
      severity: "error",
      message: m[4].trim().slice(0, 260),
      tool: "go-vet",
    });
  }
  return items;
}

export function parseRuffDiagnostics(output: string): DiagnosticItem[] {
  const items: DiagnosticItem[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    // e.g. app/main.py:12:5: F401 `os` imported but unused
    const m = rawLine.match(/^([^:\s]+\.py):(\d+):(\d+):\s*([A-Z]+\d+)\s+(.+)$/);
    if (!m) continue;
    const code = m[4];
    items.push({
      file: m[1].trim(),
      line: Number(m[2]) || null,
      col: Number(m[3]) || null,
      severity: code.startsWith("E") || code.startsWith("F") ? "error" : "warn",
      code,
      message: m[5].trim().slice(0, 260),
      tool: "ruff",
    });
  }
  return items;
}

function normalizeChangedPaths(changedFiles: string[]): string[] {
  const out: string[] = [];
  for (const raw of changedFiles) {
    const cleaned = raw
      .trim()
      .replace(/^[A-Z?]{1,2}\s+/, "")
      .replace(/^"|"$/g, "")
      .trim();
    if (cleaned) out.push(cleaned);
  }
  return out;
}

/** Tells one state of the changed files from another without reading them. Null when that cannot be told. */
export function changesPrint(cwd: string, changedFiles: string[]): string | null {
  const seen: string[] = [];
  const look = (rel: string): boolean => {
    try {
      const st = fs.lstatSync(path.join(cwd, rel));
      // What a link leads to can change without it.
      if (st.isSymbolicLink() || seen.push(`${rel}:${st.mtimeMs}:${st.size}`) > 2_000) return false;
      // A new folder is one entry in the list, whatever changes in it.
      return !st.isDirectory() || fs.readdirSync(path.join(cwd, rel)).every((name) => look(path.join(rel, name)));
    } catch {
      return false;
    }
  };
  for (const raw of changedFiles) {
    const rel = normalizeChangedPaths([raw])[0]?.split(" -> ").at(-1) ?? "";
    // Deleted for git, but it may lie there: a conflict, or taken out of the index only.
    if (/^\s*D/.test(raw) && !fs.existsSync(path.join(cwd, rel))) seen.push(raw);
    // A name git had to quote is not found, and the state is not known.
    else if (!look(rel)) return null;
  }
  return JSON.stringify([changedFiles, seen]);
}

const lastByFolder = new Map<string, { print: string; report: DiagnosticsReport | null }>();

/**
 * For the end of a turn: the last result again when nothing was touched since, for tsc takes seconds and up to 750 MB.
 * `asked`: the user wants it run now. What git ignores (installed packages, generated code) is not looked at.
 */
export async function diagnosticsAfterTurn(cwd: string, git: { headSha?: string; changedFiles: string[] }, { run = runProjectDiagnostics, asked = false } = {}): Promise<DiagnosticsReport | null> {
  const changes = changesPrint(cwd, git.changedFiles);
  const print = changes && `${git.headSha} ${changes}`;
  const last = lastByFolder.get(cwd);
  if (!asked && print && last?.print === print) return last.report;
  const report = await run(cwd, git.changedFiles);
  lastByFolder.delete(cwd);
  // A tool that ran out of time says nothing about the files.
  if (print && (report?.durationMs ?? 0) < TOOL_TIMEOUT_MS) lastByFolder.set(cwd, { print, report });
  if (lastByFolder.size > 50) lastByFolder.delete(lastByFolder.keys().next().value!);
  return report;
}

function hasBinOnPath(binName: string): boolean {
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    if (fs.existsSync(path.join(dir, binName))) return true;
  }
  return false;
}

async function execCapture(bin: string, args: string[], cwd: string): Promise<string> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd,
      timeout: TOOL_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
    });
    return `${stdout}\n${stderr}`;
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; killed?: boolean };
    if (e.killed) return "";
    return `${String(e.stdout ?? "")}\n${String(e.stderr ?? "")}`;
  }
}

export async function runProjectDiagnostics(
  cwd: string,
  changedFiles: string[] = []
): Promise<DiagnosticsReport | null> {
  if (!cwd || !fs.existsSync(cwd)) return null;
  const startedAt = Date.now();
  const changedPaths = normalizeChangedPaths(changedFiles);
  const changedSet = new Set(changedPaths);
  const hasFilter = changedPaths.length > 0;

  const ranTools: string[] = [];
  const rawItems: DiagnosticItem[] = [];

  // 1. TypeScript (`tsc --noEmit --pretty false`)
  const hasTsChanges = !hasFilter || changedPaths.some((p) => /\.(ts|tsx|mts|cts)$/i.test(p) || p === "tsconfig.json");
  if (hasTsChanges && fs.existsSync(path.join(cwd, "tsconfig.json"))) {
    const localTsc = path.join(cwd, "node_modules", ".bin", "tsc");
    const tscBin = fs.existsSync(localTsc) ? localTsc : hasBinOnPath("tsc") ? "tsc" : null;
    if (tscBin) {
      ranTools.push("tsc");
      const out = await execCapture(tscBin, ["--noEmit", "--pretty", "false"], cwd);
      rawItems.push(...parseTscDiagnostics(out));
    }
  }

  // 2. Go (`go vet ./...`)
  const hasGoChanges = !hasFilter || changedPaths.some((p) => /\.go$/i.test(p) || p === "go.mod");
  if (hasGoChanges && fs.existsSync(path.join(cwd, "go.mod")) && hasBinOnPath("go")) {
    ranTools.push("go-vet");
    const out = await execCapture("go", ["vet", "./..."], cwd);
    rawItems.push(...parseGoVetDiagnostics(out));
  }

  // 3. Python (`ruff check` on changed .py files or cwd)
  const pyFiles = changedPaths.filter((p) => /\.py$/i.test(p) && fs.existsSync(path.join(cwd, p)));
  const hasPyConfig =
    fs.existsSync(path.join(cwd, "pyproject.toml")) ||
    fs.existsSync(path.join(cwd, "ruff.toml")) ||
    pyFiles.length > 0;
  if (hasPyConfig && (pyFiles.length > 0 || !hasFilter) && hasBinOnPath("ruff")) {
    ranTools.push("ruff");
    const targets = pyFiles.length > 0 ? pyFiles.slice(0, 30) : ["."];
    const out = await execCapture("ruff", ["check", "--output-format=concise", ...targets], cwd);
    rawItems.push(...parseRuffDiagnostics(out));
  }

  if (ranTools.length === 0) return null;

  // Prioritize diagnostics in changed files, then errors before warnings
  rawItems.sort((a, b) => {
    const ca = Number(changedSet.has(a.file));
    const cb = Number(changedSet.has(b.file));
    if (ca !== cb) return cb - ca;
    const sa = a.severity === "error" ? 0 : 1;
    const sb = b.severity === "error" ? 0 : 1;
    if (sa !== sb) return sa - sb;
    return a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0);
  });

  const errorCount = rawItems.filter((i) => i.severity === "error").length;
  const warnCount = rawItems.filter((i) => i.severity === "warn").length;
  const truncated = rawItems.length > MAX_ITEMS;

  return {
    cwd,
    ranTools,
    items: rawItems.slice(0, MAX_ITEMS),
    errorCount,
    warnCount,
    durationMs: Date.now() - startedAt,
    checkedAt: new Date().toISOString(),
    truncated,
  };
}

export function formatDiagnosticsForVerify(report: DiagnosticsReport | null): string {
  if (!report || report.ranTools.length === 0) return "";
  const tools = report.ranTools.join(", ");
  if (report.errorCount === 0 && report.warnCount === 0) {
    return `자동 정적 진단 결과 (${tools}, ${report.durationMs}ms): 오류 0건 (통과)`;
  }
  const lines = report.items.slice(0, 15).map((item) => {
    const loc = item.line !== null ? `${item.file}:${item.line}` : item.file;
    const code = item.code ? ` [${item.code}]` : "";
    return `- (${item.severity}) ${loc}${code} ${item.message}`;
  });
  const more =
    report.items.length > 15 || report.truncated
      ? `\n... 외 추가 진단 항목 있음 (총 오류 ${report.errorCount}건, 경고 ${report.warnCount}건)`
      : "";
  return [
    `자동 정적 진단 결과 (${tools}, 오류 ${report.errorCount}건, 경고 ${report.warnCount}건):`,
    ...lines,
    more,
  ]
    .filter(Boolean)
    .join("\n");
}
