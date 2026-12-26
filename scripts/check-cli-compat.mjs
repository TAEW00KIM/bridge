#!/usr/bin/env node
// Check whether a new claude / agy CLI version may affect Bridge's adapters. Report only; never edits code.
//
//   node scripts/check-cli-compat.mjs            # compare against saved --help snapshots and local changelogs
//   node scripts/check-cli-compat.mjs --fetch    # also download Claude Code's public CHANGELOG.md when the local cache is stale
//   node scripts/check-cli-compat.mjs --json     # machine-readable output
//   --snapshot-dir <dir>                         # where --help snapshots are kept (default: $BRIDGE_DATA_DIR or ./.data, /cli-compat)
//   --since-claude <ver> --since-agy <ver>       # changelog range start (default: previous snapshot version)

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const hasFlag = (f) => argv.includes(f);
const argValue = (f) => {
  const i = argv.indexOf(f);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
};

const snapshotDir = path.resolve(
  argValue("--snapshot-dir") ||
    path.join(process.env.BRIDGE_DATA_DIR ? path.resolve(process.env.BRIDGE_DATA_DIR) : path.join(root, ".data"), "cli-compat")
);

const home = os.homedir();
const claudeBin = process.env.CLAUDE_BIN || (fs.existsSync(path.join(home, ".local/bin/claude")) ? path.join(home, ".local/bin/claude") : "claude");
const agyBin = fs.existsSync(path.join(home, ".local/bin/agy")) ? path.join(home, ".local/bin/agy") : "agy";

// stdout + stderr: `agy --help` prints to stderr
function run(bin, args, timeout = 30_000) {
  const r = spawnSync(bin, args, { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024 });
  return `${r.stdout || ""}${r.stderr || ""}`;
}

export function parseVersion(text) {
  const m = String(text).match(/\b(\d+\.\d+\.\d+)\b/);
  return m ? m[1] : null;
}

export function cmpVersion(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

/** Long flags declared in a --help text ("--allowedTools, --allowed-tools <tools...>" -> both). */
export function extractHelpFlags(help) {
  const flags = new Set();
  for (const m of help.matchAll(/(?:^|[\s,])(--[a-zA-Z][a-zA-Z0-9-]*)/g)) flags.add(m[1]);
  return flags;
}

/** Flags Bridge passes, read from adapter source string literals. */
export function extractSourceFlags(src) {
  const flags = new Set();
  for (const m of src.matchAll(/"(--[a-zA-Z][a-zA-Z0-9-]*)"/g)) flags.add(m[1]);
  return flags;
}

/** Choices listed for an option in --help, e.g. --permission-mode <mode> ... (choices: "a", "b"). */
export function extractChoices(help, flag) {
  const idx = help.indexOf(flag);
  if (idx < 0) return [];
  const tail = help.slice(idx, idx + 800);
  const m = tail.match(/choices:\s*([^)]*)\)/);
  if (!m) return [];
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

/** Changelog sections strictly newer than `since` and up to `upto` (inclusive). Headings: "## 2.1.340" or "2.1.340:". */
export function changelogSections(text, since, upto) {
  const lines = text.split("\n");
  const out = [];
  let cur = null;
  for (const line of lines) {
    const h = line.match(/^(?:##\s*)?v?(\d+\.\d+\.\d+)\s*:?\s*$/);
    if (h) {
      cur = { version: h[1], lines: [] };
      out.push(cur);
      continue;
    }
    if (cur) cur.lines.push(line);
  }
  return out.filter(
    (s) => (!since || cmpVersion(s.version, since) > 0) && (!upto || cmpVersion(s.version, upto) <= 0)
  );
}

const CLAUDE_KEYWORDS = [
  "stream-json", "--print", " -p ", "--output-format", "--input-format", "--include-partial-messages", "--verbose",
  "--permission-mode", "permission mode", "--permission-prompt-tool", "control_request", "control_response", "can_use_tool",
  "--resume", "--fork-session", "--mcp-config", "--append-system-prompt", "--add-dir", "--effort", "--allowedTools",
  "--disallowedTools", "dontAsk", "auto mode", "AskUserQuestion", "task_notification", "task_started", "background task",
  "result event", "system/init", "session_id", "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", "CLAUDE_CODE_DISABLE_1M_CONTEXT",
  "autocompact", "Agent SDK", "SDK",
];
const AGY_KEYWORDS = [
  "acp", "ACP", "session/prompt", "session/load", "session/new", "session/cancel", "request_permission", "elicitation",
  "usage_update", "context window", "AGY_CLI_AUTO_COMPACT_OVERRIDE", "auto-compaction", "--mode", "--model", "--effort",
  "conversations compact", "/usage", "stream-json",
];

function keywordHits(sections, keywords) {
  const hits = [];
  for (const s of sections) {
    for (const line of s.lines) {
      const t = line.trim();
      if (!t) continue;
      const matched = keywords.filter((k) => t.includes(k));
      if (matched.length) hits.push({ version: s.version, line: t.replace(/^[-·*]\s*/, "").slice(0, 300), keywords: matched });
    }
  }
  return hits;
}

function latestSnapshot(tool, exceptVersion) {
  if (!fs.existsSync(snapshotDir)) return null;
  const files = fs
    .readdirSync(snapshotDir)
    .map((f) => f.match(new RegExp(`^${tool}-(\\d+\\.\\d+\\.\\d+)-help\\.txt$`)))
    .filter(Boolean)
    .map((m) => ({ version: m[1], file: path.join(snapshotDir, m[0]) }))
    .filter((s) => s.version !== exceptVersion)
    .sort((a, b) => cmpVersion(b.version, a.version));
  return files[0] ?? null;
}

function saveSnapshot(tool, version, help) {
  fs.mkdirSync(snapshotDir, { recursive: true });
  fs.writeFileSync(path.join(snapshotDir, `${tool}-${version}-help.txt`), help);
}

async function claudeChangelog(installed) {
  const cachePath = path.join(home, ".claude/cache/changelog.md");
  let text = fs.existsSync(cachePath) ? fs.readFileSync(cachePath, "utf8") : "";
  let source = text ? cachePath : null;
  const newest = text ? changelogSections(text).map((s) => s.version).sort(cmpVersion).pop() : null;
  if ((!newest || (installed && cmpVersion(newest, installed) < 0)) && hasFlag("--fetch")) {
    try {
      const res = await fetch("https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md", {
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) {
        text = await res.text();
        source = "github.com/anthropics/claude-code CHANGELOG.md";
      }
    } catch {
      // keep local cache
    }
  }
  const finalNewest = text ? changelogSections(text).map((s) => s.version).sort(cmpVersion).pop() : null;
  return { text, source, newest: finalNewest };
}

async function main() {
  const report = { generatedAt: new Date().toISOString(), snapshotDir, claude: {}, agy: {} };

  // ---- claude
  const claudeVersion = parseVersion(run(claudeBin, ["--version"]));
  const claudeHelp = run(claudeBin, ["--help"]);
  const claudeSrc = fs.readFileSync(path.join(root, "server/adapters/claude.ts"), "utf8");
  const claudeHelpFlags = extractHelpFlags(claudeHelp);
  const claudeUsed = [...extractSourceFlags(claudeSrc)];
  const claudePrev = latestSnapshot("claude", claudeVersion);
  const claudePrevFlags = claudePrev ? extractHelpFlags(fs.readFileSync(claudePrev.file, "utf8")) : null;
  const permChoices = extractChoices(claudeHelp, "--permission-mode");
  const permUsed = [...new Set([...claudeSrc.matchAll(/"--permission-mode",\s*"([^"]+)"/g)].map((m) => m[1]))];
  const permTypeSrc = fs.readFileSync(path.join(root, "server/types.ts"), "utf8").match(/export type ClaudePermMode\s*=\s*([^;]+);/);
  const permDeclared = permTypeSrc ? [...permTypeSrc[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]) : [];
  const claudeSince = argValue("--since-claude") || claudePrev?.version || null;
  const cl = await claudeChangelog(claudeVersion);
  const claudeSections = cl.text ? changelogSections(cl.text, claudeSince, claudeVersion) : [];
  report.claude = {
    version: claudeVersion,
    previousSnapshot: claudePrev?.version ?? null,
    missingFlags: claudeUsed.filter((f) => !claudeHelpFlags.has(f)),
    addedFlags: claudePrevFlags ? [...claudeHelpFlags].filter((f) => !claudePrevFlags.has(f)) : null,
    removedFlags: claudePrevFlags ? [...claudePrevFlags].filter((f) => !claudeHelpFlags.has(f)) : null,
    permissionModes: {
      available: permChoices,
      usedByAdapter: permUsed,
      declaredInTypes: permDeclared,
      missing: permChoices.length ? [...new Set([...permUsed, ...permDeclared])].filter((m) => !permChoices.includes(m)) : null,
      new: permChoices.length ? permChoices.filter((m) => !permDeclared.includes(m)) : null,
    },
    changelog: {
      source: cl.source,
      newestInSource: cl.newest,
      covered: Boolean(cl.newest && claudeVersion && cmpVersion(cl.newest, claudeVersion) >= 0),
      range: `${claudeSince ?? "(처음)"} 초과 ~ ${claudeVersion ?? "?"}`,
      hits: keywordHits(claudeSections, CLAUDE_KEYWORDS),
    },
  };
  // Not in the docs or --help (server/aside.ts). null: the file could not be read.
  report.claude.sideQuestion = (() => {
    try {
      return fs.readFileSync(fs.realpathSync(claudeBin)).includes("side_question");
    } catch {
      return null;
    }
  })();
  // server/session-crons.ts: the reply to "initialize" lists the session's own schedules.
  report.claude.sessionCrons = (() => {
    try {
      const bin = fs.readFileSync(fs.realpathSync(claudeBin));
      return bin.includes("session_cron_list") && bin.includes("schedule_wakeup");
    } catch {
      return null;
    }
  })();
  if (claudeVersion && claudeHelp.includes("--")) saveSnapshot("claude", claudeVersion, claudeHelp);

  // ---- agy
  const agyVersion = parseVersion(run(agyBin, ["--version"]));
  const agyHelp = run(agyBin, ["--help"]) + "\n" + run(agyBin, ["conversations", "compact", "--help"]);
  const agySrc = fs.readFileSync(path.join(root, "server/adapters/agy.ts"), "utf8");
  const agyHelpFlags = extractHelpFlags(agyHelp);
  const agyUsedFlags = [...extractSourceFlags(agySrc)];
  const agyPrev = latestSnapshot("agy", agyVersion);
  const agyPrevFlags = agyPrev ? extractHelpFlags(fs.readFileSync(agyPrev.file, "utf8")) : null;
  const acpMethods = [...new Set([...agySrc.matchAll(/"(session\/[a-z_]+|initialize|elicitation\/[a-z_]+)"/g)].map((m) => m[1]))];
  const agySince = argValue("--since-agy") || agyPrev?.version || null;
  const agyChangelog = run(agyBin, ["changelog"], 30_000);
  const agySections = changelogSections(agyChangelog, agySince, agyVersion);
  report.agy = {
    version: agyVersion,
    previousSnapshot: agyPrev?.version ?? null,
    acpSubcommand: /\bacp\b/.test(agyHelp),
    missingFlags: agyUsedFlags.filter((f) => !agyHelpFlags.has(f)),
    addedFlags: agyPrevFlags ? [...agyHelpFlags].filter((f) => !agyPrevFlags.has(f)) : null,
    removedFlags: agyPrevFlags ? [...agyPrevFlags].filter((f) => !agyHelpFlags.has(f)) : null,
    acpMethodsUsed: acpMethods,
    changelog: {
      source: "agy changelog",
      range: `${agySince ?? "(처음)"} 초과 ~ ${agyVersion ?? "?"}`,
      hits: keywordHits(agySections, AGY_KEYWORDS),
    },
  };
  if (agyVersion && agyHelp.includes("--")) saveSnapshot("agy", agyVersion, agyHelp);

  if (hasFlag("--json")) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const p = (s = "") => console.log(s);
  const list = (arr) => (arr && arr.length ? arr.join(", ") : "없음");
  p(`CLI 호환성 점검 (${report.generatedAt})`);
  p(`스냅샷 폴더: ${snapshotDir}`);
  p();
  const c = report.claude;
  p(`[claude ${c.version ?? "버전 확인 실패"}] 이전 스냅샷: ${c.previousSnapshot ?? "없음(이번 실행이 기준)"}`);
  p(`- 어댑터가 쓰는데 --help에 없는 플래그: ${list(c.missingFlags)}`);
  if (c.addedFlags) p(`- 새 플래그: ${list(c.addedFlags)}`);
  if (c.removedFlags) p(`- 사라진 플래그: ${list(c.removedFlags)}`);
  p(`- 권한 모드: 제공 ${list(c.permissionModes.available)} / 어댑터 사용 ${list(c.permissionModes.usedByAdapter)}`);
  if (c.permissionModes.missing) p(`  지원 안 되는 사용 값: ${list(c.permissionModes.missing)}`);
  if (c.permissionModes.new) p(`  Bridge 타입에 없는 새 모드: ${list(c.permissionModes.new)}`);
  p(`- 곁가지 질문(side_question): ${c.sideQuestion === null ? "확인 못 함" : c.sideQuestion ? "있음" : "없음 (server/aside.ts가 쓰는 요청이 사라졌을 수 있음)"}`);
  p(`- 세션 예약 목록(session_cron_list): ${c.sessionCrons === null ? "확인 못 함" : c.sessionCrons ? "있음" : "없음 (server/session-crons.ts가 예약을 알 수 없게 됐을 수 있음)"}`);
  p(`- changelog: ${c.changelog.source ?? "없음"} (최신 ${c.changelog.newestInSource ?? "?"}, 범위 ${c.changelog.range})`);
  if (!c.changelog.covered) p("  미확인: changelog 사본이 설치 버전보다 오래됐습니다. --fetch로 공개 CHANGELOG를 받아 다시 보세요.");
  for (const h of c.changelog.hits.slice(0, 40)) p(`  ${h.version} [${h.keywords.join(", ")}] ${h.line}`);
  if (c.changelog.hits.length > 40) p(`  외 ${c.changelog.hits.length - 40}줄`);
  p();
  const a = report.agy;
  p(`[agy ${a.version ?? "버전 확인 실패"}] 이전 스냅샷: ${a.previousSnapshot ?? "없음(이번 실행이 기준)"}`);
  p(`- acp 하위 명령: ${a.acpSubcommand ? "있음" : "없음 (어댑터가 쓰는 agy acp가 사라졌을 수 있음)"}`);
  p(`- 어댑터가 쓰는데 --help에 없는 플래그: ${list(a.missingFlags)}`);
  if (a.addedFlags) p(`- 새 플래그: ${list(a.addedFlags)}`);
  if (a.removedFlags) p(`- 사라진 플래그: ${list(a.removedFlags)}`);
  p(`- 어댑터가 쓰는 ACP 메서드: ${list(a.acpMethodsUsed)}`);
  p(`- changelog: ${a.changelog.source} (범위 ${a.changelog.range})`);
  for (const h of a.changelog.hits.slice(0, 40)) p(`  ${h.version} [${h.keywords.join(", ")}] ${h.line}`);
  if (a.changelog.hits.length > 40) p(`  외 ${a.changelog.hits.length - 40}줄`);
  p();
  p("이 스크립트는 보고만 합니다. 어댑터(server/adapters/claude.ts, agy.ts)는 사람이 확인한 뒤 고칩니다.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
