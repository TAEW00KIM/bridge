// Reads a Hermes Agent profile folder (SOUL.md, memories/, skills/, cron/jobs.json) and says what a Bridge bot can
// take over from it. The folder is only read. Files are opened by fixed names, links are never followed, and files
// that hold credentials are not opened even when they sit inside a skill.
// File names, the entry separator and the job fields follow the project's own docs (NousResearch/hermes-agent, MIT).

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { composeSkill, parseSkill, SKILL_DESCRIPTION_LIMIT, toSkillName } from "./bot-skills.js";
import { asDays } from "./schedule-due.js";
import { BOT_FILE_LIMITS, SKILL_FOLDERS } from "./bots.js";
import { dropSecretLines, redactSecrets } from "./secrets.js";

export class ImportError extends Error {}

export interface ImportedSkill {
  name: string;
  description: string;
  /** Came with Hermes or from its hub, not written by this bot or its user. */
  stock: boolean;
  /** Hermes tools the skill names that a Bridge session does not have. */
  missingTools: string[];
  files: number;
  skippedFiles: number;
  content: string;
  /** Path of each file to copy, from the skill's folder. */
  copy: Array<{ from: string; to: string }>;
}

export interface ImportedSchedule {
  name: string;
  prompt: string;
  daily_time: string | null;
  interval_minutes: number;
  days?: string;
  notes: string[];
}

export interface HermesProfile {
  folder: string;
  name: string;
  role: string;
  memory: string;
  user: string[];
  skills: ImportedSkill[];
  schedules: ImportedSchedule[];
  /** What stays behind, one plain sentence each. */
  left: string[];
  /** Lines that looked like credentials and were left out. */
  dropped: number;
  digest: string;
}

const MAX_TEXT = 1024 * 1024;
const MAX_FILES = 100;
const MAX_SKILL_BYTES = 10 * 1024 * 1024;
const MAX_SKILLS = 100;
const MAX_JOBS = 50;
const SECRET_NAME = /^\.|\.(?:env|pem|key|p8|p12|pfx|keychain)$|^(?:auth|config|credentials?|tokens?|secrets?|cookies)\b|credential|secret|token|^id_(?:rsa|ed25519|ecdsa)/i;

/** Named only where a tool would be named: in the header or between backticks. */
const MISSING_TOOLS = new Set(
  (
    "browser_exec browser_cdp browser_dialog browser_vault cronjob_manage " +
    "computer_use image_generate video_generate video_analyze xai_video_edit xai_video_extend text_to_speech x_search discord discord_admin " +
    "manage_connections manage_catalog setup_beat desktop_project desktop_preview drive_preview annotate_preview read_window_below focus_pane react_to_message gui_tour show_tip set_theme"
  ).split(" ")
);
const MISSING_PREFIX = /^(?:mobile|kanban)_[a-z_]+$/;
const MISSING_TOOLSETS = new Set("browser cronjob computer_use image_gen video_gen video x_search tts discord discord_admin kanban desktop_ui connections catalog".split(" "));

/** A regular file's text, or "" when it is absent, a link or in a linked folder, too big or not text. */
function readPlain(file: string): string {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > MAX_TEXT || !isDir(path.dirname(file))) return "";
    const text = fs.readFileSync(file, "utf8");
    return text.includes("\0") ? "" : text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim();
  } catch {
    return "";
  }
}

const isDir = (p: string) => {
  try {
    return fs.lstatSync(p).isDirectory();
  } catch {
    return false;
  }
};
/** A file that cannot be read counts as one that must stay behind. */
const holdsSecret = (file: string) => {
  try {
    const text = fs.readFileSync(file, "utf8");
    return redactSecrets(text) !== text;
  } catch {
    return true;
  }
};
const list = (dir: string): fs.Dirent[] => {
  if (!isDir(dir)) return [];
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
};

const entriesOf = (text: string) => text.split(/^§$/m).map((e) => e.trim()).filter(Boolean);
/** One entry as one list item; further lines are indented under it. */
const asItem = (entry: string) => {
  const [first, ...more] = entry.replace(/^[-*]\s+/, "").split("\n");
  return [`- ${first}`, ...more.map((l) => (l.trim() ? `  ${l}` : ""))].filter((l) => l.trim()).join("\n");
};

/** Hermes's own profile folders on this machine, by name only. Nothing inside is read. */
export function findHermesProfiles(home = process.env.HERMES_HOME || path.join(os.homedir(), ".hermes")): Array<{ name: string; folder: string }> {
  const looks = (dir: string) => ["SOUL.md", "memories", "cron"].some((n) => fs.existsSync(path.join(dir, n)));
  const out: Array<{ name: string; folder: string }> = [];
  if (isDir(home) && looks(home)) out.push({ name: "Hermes", folder: home });
  for (const d of list(path.join(home, "profiles"))) {
    const folder = path.join(home, "profiles", d.name);
    if (d.isDirectory() && !d.name.startsWith(".") && looks(folder)) out.push({ name: d.name, folder });
  }
  return out;
}

/** Cron weekdays ("1-5", "0,6") as Bridge writes them, Sunday being 7. Undefined when they cannot be read. */
function cronDays(field: string): string | null | undefined {
  if (field === "*") return null;
  if (!/^[0-7](?:-[0-7])?(?:,[0-7](?:-[0-7])?)*$/.test(field)) return undefined;
  const days: number[] = [];
  for (const part of field.split(",")) {
    const [from, to = from] = part.split("-").map(Number);
    if (to < from) return undefined;
    for (let d = from; d <= to; d++) days.push(d || 7);
  }
  return asDays(days);
}

/** Only what Bridge schedules can repeat exactly: a time of day or a fixed gap, on some weekdays. Null for anything else. */
export function convertSchedule(raw: unknown): { daily_time: string | null; interval_minutes: number; days?: string } | null {
  const s = (raw ?? {}) as { kind?: unknown; expr?: unknown };
  const f = s.kind === "cron" && typeof s.expr === "string" ? s.expr.trim().split(/\s+/) : [];
  const days = f.length === 5 ? cronDays(f[4]) : null;
  if (days === undefined) return null;
  const at = convertTimes(f.length === 5 ? { ...s, expr: [...f.slice(0, 4), "*"].join(" ") } : raw);
  return at && days ? { ...at, days } : at;
}

function convertTimes(raw: unknown): { daily_time: string | null; interval_minutes: number } | null {
  const s = (raw ?? {}) as { kind?: unknown; expr?: unknown; minutes?: unknown };
  const every = (min: number) => (Number.isInteger(min) && min >= 5 && min <= 10_080 ? { daily_time: null, interval_minutes: min } : null);
  if (s.kind === "interval") return every(Number(s.minutes));
  if (s.kind !== "cron" || typeof s.expr !== "string") return null;
  const f = s.expr.trim().split(/\s+/);
  if (f.length !== 5 || f.slice(2).some((x) => x !== "*")) return null;
  const [min, hour] = f;
  const num = (v: string, max: number) => (/^\d{1,2}$/.test(v) && Number(v) <= max ? Number(v) : null);
  const m = num(min, 59);
  const h = num(hour, 23);
  if (m !== null && h !== null) return { daily_time: `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`, interval_minutes: 1440 };
  if (m !== null && hour === "*") return every(60);
  const step = (v: string, of: number) => {
    const n = Number(/^\*\/(\d{1,2})$/.exec(v)?.[1]);
    return n > 0 && of % n === 0 ? n : NaN;
  };
  if (hour === "*") return every(step(min, 60));
  if (m !== null) return every(step(hour, 24) * 60);
  return null;
}

function readSkills(root: string, left: string[]): { skills: ImportedSkill[]; dropped: number } {
  const base = path.join(root, "skills");
  const stock = new Set(readPlain(path.join(base, ".bundled_manifest")).split("\n").map((l) => l.split(":")[0].trim()).filter(Boolean));
  const hubPaths = new Set<string>();
  try {
    const lock = JSON.parse(readPlain(path.join(base, ".hub", "lock.json"))) as { installed?: Record<string, { install_path?: unknown }> };
    for (const [name, v] of Object.entries(lock.installed ?? {})) {
      stock.add(name);
      if (typeof v?.install_path === "string") hubPaths.add(path.normalize(v.install_path));
    }
  } catch {
    // no hub skills
  }

  const dirs: string[] = [];
  let links = 0;
  const walk = (rel: string, depth: number) => {
    const entries = list(path.join(base, rel));
    links += entries.filter((e) => e.isSymbolicLink()).length;
    if (rel && entries.some((e) => e.name === "SKILL.md")) {
      dirs.push(rel);
      return;
    }
    if (depth < 3) for (const e of entries) if (e.isDirectory() && !e.name.startsWith(".")) walk(path.join(rel, e.name), depth + 1);
  };
  walk("", 0);

  const skills: ImportedSkill[] = [];
  const names = new Set<string>();
  let dropped = 0;
  let unreadable = 0;
  for (const rel of dirs) {
    const dir = path.join(base, rel);
    const parsed = parseSkill(readPlain(path.join(dir, "SKILL.md")));
    const folderName = path.basename(rel);
    const wanted = toSkillName(parsed.name) || toSkillName(folderName);
    if (!parsed.body || !wanted) {
      unreadable += 1;
      continue;
    }
    let name = wanted;
    for (let i = 2; names.has(name); i++) name = `${wanted.slice(0, 60)}-${i}`;
    names.add(name);

    const copy: ImportedSkill["copy"] = [];
    let bytes = 0;
    let skippedFiles = 0;
    const collect = (sub: string) => {
      for (const e of list(path.join(dir, sub))) {
        const file = path.join(sub, e.name);
        if (e.isDirectory() && !e.name.startsWith(".")) {
          collect(file);
          continue;
        }
        const size = e.isFile() ? fs.lstatSync(path.join(dir, file)).size : 0;
        if (!e.isFile() || SECRET_NAME.test(e.name) || size > MAX_TEXT || copy.length >= MAX_FILES || bytes + size > MAX_SKILL_BYTES || holdsSecret(path.join(dir, file))) {
          skippedFiles += 1;
          continue;
        }
        bytes += size;
        copy.push({ from: path.join(dir, file), to: file });
      }
    };
    SKILL_FOLDERS.forEach(collect);

    const clean = dropSecretLines(composeSkill({ ...parsed, name, description: parsed.description.slice(0, SKILL_DESCRIPTION_LIMIT) }));
    if (clean.text.length > BOT_FILE_LIMITS.skill) {
      left.push(`스킬 ${name}: ${BOT_FILE_LIMITS.skill.toLocaleString("en-US")}자를 넘습니다.`);
      continue;
    }
    dropped += clean.dropped;
    const missing = new Set<string>();
    for (const [, word] of parsed.body.matchAll(/`([a-z][a-z_]+)(?:\([^`]*\))?`/g)) {
      if (MISSING_TOOLS.has(word) || MISSING_PREFIX.test(word)) missing.add(word);
    }
    for (const [, key, inline, block] of parsed.header.matchAll(/^[ \t]*(requires_tools(?:ets)?)[ \t]*:[ \t]*(?:\[([^\]]*)\]|((?:\n[ \t]*-[^\n]*)+))/gm)) {
      for (const word of (inline ?? block).split(/[,\n]/).map((w) => w.replace(/^[\s-]+|["'\s]+/g, ""))) {
        if (MISSING_TOOLS.has(word) || MISSING_PREFIX.test(word) || (key === "requires_toolsets" && MISSING_TOOLSETS.has(word))) missing.add(word);
      }
    }
    skills.push({
      name,
      description: parsed.description,
      stock: stock.has(parsed.name) || stock.has(folderName) || hubPaths.has(path.normalize(rel)),
      missingTools: [...missing].sort(),
      files: copy.length,
      skippedFiles,
      content: clean.text,
      copy,
    });
  }
  if (links > 0) left.push(`바로가기로 연결된 스킬이나 파일 ${links}개는 따라가지 않습니다.`);
  if (unreadable > 0) left.push(`내용을 읽을 수 없는 스킬 ${unreadable}개.`);
  return { skills, dropped };
}

function readSchedules(root: string, left: string[]): { schedules: ImportedSchedule[]; dropped: number } {
  const raw = readPlain(path.join(root, "cron", "jobs.json"));
  if (!raw) return { schedules: [], dropped: 0 };
  let jobs: unknown;
  try {
    const parsed = JSON.parse(raw) as { jobs?: unknown };
    jobs = Array.isArray(parsed) ? parsed : parsed.jobs;
  } catch {
    left.push("예약 파일(cron/jobs.json)을 읽지 못했습니다.");
  }
  if (!Array.isArray(jobs)) return { schedules: [], dropped: 0 };
  const schedules: ImportedSchedule[] = [];
  let dropped = 0;
  for (const item of jobs) {
    const j = (item ?? {}) as Record<string, unknown>;
    const str = (k: string) => (typeof j[k] === "string" ? (j[k] as string).trim() : "");
    const schedule = (j.schedule ?? {}) as { kind?: unknown; expr?: unknown; display?: unknown };
    const name = str("name").slice(0, 80) || str("prompt").slice(0, 28) || "이름 없는 예약";
    const when = [schedule.display, schedule.expr].find((v): v is string => typeof v === "string" && v.trim() !== "") ?? "주기 모름";
    const skip = (why: string) => left.push(`예약 ${name}: ${why}`);
    const clean = dropSecretLines(str("prompt"));
    if (schedule.kind === "once") {
      skip("한 번만 하는 예약입니다.");
      continue;
    }
    if (j.no_agent === true || !clean.text.trim()) {
      skip("스크립트만 도는 예약입니다.");
      continue;
    }
    const at = convertSchedule(schedule);
    if (!at) {
      skip(`주기(${when})를 Bridge 예약으로 옮길 수 없습니다. 정한 요일의 한 시각이나 5분에서 7일 사이의 간격만 됩니다.`);
      continue;
    }
    if (schedules.length >= MAX_JOBS) {
      skip(`예약은 ${MAX_JOBS}개까지 가져옵니다.`);
      continue;
    }
    dropped += clean.dropped;
    const notes: string[] = [];
    if (str("script") || str("monitor_script") || str("monitor_url")) notes.push("실행 전에 돌던 스크립트는 들어오지 않습니다");
    if (str("timezone") && at.daily_time) notes.push(`원래 시간대는 ${str("timezone")}입니다`);
    const times = (j.repeat as { times?: unknown } | null)?.times;
    if (typeof times === "number") notes.push(`원래 ${times}번만 하는 예약입니다`);
    const deliver = str("deliver");
    if (deliver && deliver !== "local" && deliver !== "origin") notes.push(`${deliver.split(":")[0]}에는 보내지 않고 이 봇의 대화에 남습니다`);
    const skills = (Array.isArray(j.skills) ? j.skills : [j.skill]).filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => toSkillName(path.basename(v)));
    schedules.push({
      name,
      prompt: skills.length > 0 ? `먼저 스킬 ${skills.join(", ")}의 절차를 읽는다.\n\n${clean.text.trim()}` : clean.text.trim(),
      ...at,
      notes,
    });
  }
  return { schedules, dropped };
}

export function readHermesProfile(input: string): HermesProfile {
  const asked = input.trim().replace(/^~(?=\/|$)/, os.homedir());
  if (!path.isAbsolute(asked)) throw new ImportError("폴더의 전체 경로를 적어 주세요.");
  let folder: string;
  try {
    folder = fs.realpathSync(asked);
  } catch {
    throw new ImportError("그 폴더를 찾지 못했습니다.");
  }
  // Like the other folder routes: nothing outside the home folder, except where Hermes itself was told to live.
  const inside = [os.homedir(), process.env.HERMES_HOME].some((root) => {
    try {
      return root && (folder + path.sep).startsWith(fs.realpathSync(root) + path.sep);
    } catch {
      return false;
    }
  });
  if (!inside) throw new ImportError("홈 폴더 안에 있는 프로필만 가져올 수 있습니다.");
  if (!isDir(folder)) throw new ImportError("폴더가 아닙니다.");

  const left: string[] = [];
  let dropped = 0;
  const clean = (text: string) => {
    const res = dropSecretLines(text);
    dropped += res.dropped;
    return res.text.trim();
  };
  let role = clean(readPlain(path.join(folder, "SOUL.md")));
  if (role.length > BOT_FILE_LIMITS.role) {
    left.push(`역할은 ${role.length.toLocaleString("en-US")}자 가운데 앞 ${BOT_FILE_LIMITS.role.toLocaleString("en-US")}자만 들어옵니다.`);
    role = role.slice(0, BOT_FILE_LIMITS.role);
  }
  const memoryItems = entriesOf(clean(readPlain(path.join(folder, "memories", "MEMORY.md")))).map(asItem);
  const kept: string[] = [];
  let size = 0;
  for (const item of memoryItems) {
    size += item.length + 1;
    if (size > BOT_FILE_LIMITS.memory) break;
    kept.push(item);
  }
  if (kept.length < memoryItems.length) left.push(`기억 ${memoryItems.length - kept.length}개는 상한을 넘어 들어오지 않습니다.`);
  const user = entriesOf(clean(readPlain(path.join(folder, "memories", "USER.md")))).map(asItem);
  const skills = readSkills(folder, left);
  const schedules = readSchedules(folder, left);
  if (skills.skills.length > MAX_SKILLS) left.push(`스킬은 ${MAX_SKILLS}개까지 고를 수 있습니다.`);
  if (!role && kept.length === 0 && user.length === 0 && skills.skills.length === 0 && schedules.schedules.length === 0) {
    throw new ImportError("이 폴더에서 Hermes 봇의 파일(SOUL.md, memories, skills, cron)을 찾지 못했습니다.");
  }
  const base = path.basename(folder);
  const profile = {
    folder,
    name: base.startsWith(".") ? "Hermes" : base.slice(0, 40),
    role,
    memory: kept.join("\n"),
    user,
    skills: skills.skills,
    schedules: schedules.schedules,
    left,
    dropped: dropped + skills.dropped + schedules.dropped,
  };
  return { ...profile, digest: crypto.createHash("sha256").update(JSON.stringify(profile)).digest("hex") };
}

/** Items the shared user file does not have yet, added below what is there. */
export function mergeUserItems(current: string, items: string[]): { text: string; added: number } {
  const have = `\n${current.trim()}\n`;
  const fresh = items.filter((i) => !have.includes(`\n${i}\n`));
  return { text: [current.trim(), ...fresh].filter(Boolean).join("\n"), added: fresh.length };
}
