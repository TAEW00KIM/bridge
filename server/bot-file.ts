// A bot as one JSON file, for another Mac or another person. It carries the role, the blank form of values, the
// schedules and the skills picked by hand. Memory, filled-in values, the user file and conversations never go in.

import os from "node:os";
import { isSkillName, parseSkill } from "./bot-skills.js";
import { blankValues } from "./bot-values.js";
import type { BotFiles } from "./bots.js";
import { ImportError } from "./hermes-import.js";
import { asTime, readScheduleOptions, type ScheduleOptions } from "./schedule-due.js";
import { redactSecrets } from "./secrets.js";
import type { BotRecord, ScheduleRecord } from "./types.js";
import { cleanText } from "./untrusted.js";

const FORMAT = 1;
export const MAX_FILE_SCHEDULES = 20;
export const MAX_FILE_SKILLS = 100;
const MAX_FILE_CHARS = 3_000_000;

export interface FileSchedule extends Partial<ScheduleOptions> {
  name: string;
  prompt: string;
  daily_time: string | null;
  interval_minutes: number;
}

export interface BotFileContent {
  name: string;
  mark: string;
  role: string;
  values: string;
  schedules: FileSchedule[];
  skills: Array<{ name: string; description: string; content: string }>;
}

const scrub = (text: string) => redactSecrets(text, []).split(os.homedir()).join("~");

export function writeBotFile(bot: BotRecord, files: BotFiles, schedules: ScheduleRecord[], skillNames: string[]): Record<string, unknown> {
  return {
    bridgeBot: FORMAT,
    name: bot.name,
    mark: bot.mark,
    role: scrub(files.read(bot.id, "role")),
    values: blankValues(files.read(bot.id, "values")),
    schedules: schedules.map((s) => ({
      name: scrub(s.name),
      prompt: scrub(s.prompt),
      daily_time: s.daily_time,
      interval_minutes: s.interval_minutes,
      days: s.days,
      window_start: s.window_start,
      window_end: s.window_end,
      conditions: s.conditions,
      place: s.place === "fresh" ? "fresh" : null,
      // Not the address of a page: it may be the user's own. Whoever opens the file writes theirs.
      watch: s.watch,
      watch_always: Boolean(s.watch_always),
    })),
    skills: files
      .skills(bot.id)
      .filter((s) => skillNames.includes(s.name))
      .map((s) => ({ name: s.name, content: scrub(files.read(bot.id, `skill:${s.name}`)) })),
  };
}

const str = (v: unknown) => (typeof v === "string" ? cleanText(v).trim() : "");
const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object") : []);

/** Someone else may have written it: only the known fields are read, and none of them can start anything. */
export function parseBotFile(text: unknown): BotFileContent {
  if (typeof text !== "string" || text.length > MAX_FILE_CHARS) throw new ImportError("봇 파일이 너무 크거나 읽을 수 없습니다.");
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new ImportError("봇 파일이 아닙니다. Bridge에서 내보낸 .json 파일을 골라 주세요.");
  }
  if (!raw || typeof raw !== "object" || typeof raw.bridgeBot !== "number") throw new ImportError("봇 파일이 아닙니다. Bridge에서 내보낸 .json 파일을 골라 주세요.");
  if (raw.bridgeBot > FORMAT) throw new ImportError("더 새로운 Bridge에서 만든 파일입니다. Bridge를 업데이트한 뒤 다시 열어 주세요.");
  const schedules = list(raw.schedules).filter((s) => str(s.prompt));
  const skills = list(raw.skills)
    .map((s) => ({ name: str(s.name).normalize("NFC"), content: str(s.content) }))
    .filter((s) => isSkillName(s.name) && s.content);
  if (schedules.length > MAX_FILE_SCHEDULES || skills.length > MAX_FILE_SKILLS) throw new ImportError("예약이나 스킬이 너무 많은 파일입니다.");
  return {
    name: str(raw.name).replace(/\s+/g, " ").slice(0, 40),
    mark: Array.from(str(raw.mark)).slice(0, 2).join(""),
    role: str(raw.role),
    values: blankValues(str(raw.values)),
    schedules: schedules.map((s) => {
      const options = readScheduleOptions(s);
      const time = asTime(s.daily_time);
      if (str(s.daily_time) && !time) throw new ImportError(`예약 "${str(s.name).slice(0, 80)}"의 시각(${str(s.daily_time).slice(0, 20)})을 읽을 수 없는 파일입니다.`);
      return {
        name: str(s.name).slice(0, 80) || str(s.prompt).slice(0, 32),
        prompt: str(s.prompt),
        daily_time: time,
        interval_minutes: typeof s.interval_minutes === "number" ? s.interval_minutes : 60,
        ...options,
        // Sending results to a messenger is the user's own choice.
        place: options.place === "fresh" ? ("fresh" as const) : null,
        watch_url: null,
      };
    }),
    skills: skills.map((s) => ({ ...s, description: parseSkill(s.content).description })),
  };
}
