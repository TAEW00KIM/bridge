import { pageUrl } from "./page-read.js";
import type { ScheduleRecord } from "./types.js";

type DailySchedule = Pick<ScheduleRecord, "daily_time" | "last_run_at" | "created_at"> & {
  enabled_at?: string | null;
};

export type DailyDue = { due: false } | { due: true; late: boolean; scheduledHhmm: string; nowHhmm: string };

/** Local calendar date (YYYY-MM-DD) in the server's time zone. */
export function localDateKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function localHhmm(d: Date): string {
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * A daily schedule runs once per local day, at or after its time. If the server was off at that minute it runs
 * late the same day, unless it was created or switched on after today's time (a new 02:10 job must not fire at noon).
 */
export function dailyScheduleDue(s: DailySchedule, now: Date): DailyDue {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.daily_time?.trim() ?? "");
  if (!m) return { due: false };
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  if (hours > 23 || minutes > 59) return { due: false };
  const scheduled = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hours, minutes, 0, 0);
  if (now.getTime() < scheduled.getTime()) return { due: false };

  if (s.last_run_at) {
    const last = new Date(s.last_run_at);
    if (!Number.isNaN(last.getTime()) && localDateKey(last) === localDateKey(now)) return { due: false };
  }

  const armedAt = Date.parse(s.enabled_at || s.created_at);
  if (!Number.isNaN(armedAt) && armedAt > scheduled.getTime()) return { due: false };

  const scheduledHhmm = localHhmm(scheduled);
  const nowHhmm = localHhmm(now);
  return { due: true, late: nowHhmm !== scheduledHhmm, scheduledHhmm, nowHhmm };
}

/** Message sent to the session; a late run says when it was due and when it actually ran. */
export function scheduleMessage(
  s: Pick<ScheduleRecord, "name" | "prompt">,
  late?: { scheduledHhmm: string; nowHhmm: string }
): string {
  const lateLine = late ? `(예정 ${late.scheduledHhmm}, 대신 실행 ${late.nowHhmm})\n` : "";
  return `[예약 작업: ${s.name}]\n${lateLine}${s.prompt}`;
}

// ---- weekdays, hours and conditions

export const CONDITIONS = ["active", "commits"] as const;
export type Condition = (typeof CONDITIONS)[number];

const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;
/** "9:05" as "09:05"; null for a time that does not exist. */
export const asTime = (v: unknown): string | null => {
  const m = typeof v === "string" ? TIME.exec(v.trim()) : null;
  return m ? `${m[1].padStart(2, "0")}:${m[2]}` : null;
};
const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));

/** "1,2,3" for Monday to Wednesday; null for every day or anything unusable. */
export function asDays(v: unknown): string | null {
  const parts = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : [];
  const days = [...new Set(parts.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 7))].sort((a, b) => a - b);
  return days.length === 0 || days.length === 7 ? null : days.join(",");
}

export const WATCHES = ["sessions", "repo", "page"] as const;

export type ScheduleOptions = Pick<ScheduleRecord, "days" | "window_start" | "window_end" | "conditions" | "place" | "watch" | "watch_url" | "watch_always">;

/** The others run commands without asking, and the text a watch brings in may tell them to. */
export const WATCH_NEEDS_CLAUDE = "살피기는 Claude로 일하는 봇에서만 쓸 수 있습니다. 봇 설정에서 에이전트를 바꿔 주세요.";

/** Why a schedule cannot watch what it says, or null. */
export function watchProblem(s: Partial<Pick<ScheduleRecord, "watch" | "watch_url">>, bot: { provider?: unknown } | undefined): string | null {
  if (!s.watch) return null;
  if (!bot) return "살피기는 봇의 예약에서만 쓸 수 있습니다.";
  if (bot.provider !== "claude") return WATCH_NEEDS_CLAUDE;
  if (s.watch === "page" && !s.watch_url) return "살필 페이지의 주소를 적어 주세요. 누구나 볼 수 있는 http나 https 주소여야 합니다.";
  return null;
}

/** The optional fields of a schedule as they came in a request or a bot file. Unknown values fall back to "no limit". */
export function readScheduleOptions(raw: Record<string, unknown>): Partial<ScheduleOptions> {
  const out: Partial<ScheduleOptions> = {};
  if ("days" in raw) out.days = asDays(raw.days);
  if ("window_start" in raw || "window_end" in raw) {
    const start = asTime(raw.window_start);
    const end = asTime(raw.window_end);
    const usable = start && end && start !== end;
    out.window_start = usable ? start : null;
    out.window_end = usable ? end : null;
  }
  if ("conditions" in raw) {
    const list = Array.isArray(raw.conditions) ? raw.conditions : typeof raw.conditions === "string" ? raw.conditions.split(",") : [];
    out.conditions = CONDITIONS.filter((c) => list.includes(c)).join(",") || null;
  }
  if ("place" in raw) out.place = raw.place === "fresh" || raw.place === "slack" || raw.place === "telegram" ? raw.place : null;
  if ("watch" in raw) out.watch = WATCHES.find((w) => w === raw.watch) ?? null;
  if ("watch_url" in raw) out.watch_url = pageUrl(raw.watch_url);
  if ("watch_always" in raw) out.watch_always = raw.watch_always === true || raw.watch_always === 1 ? 1 : 0;
  return out;
}

/** Whether the clock allows a run now. Conditions are looked at afterwards, by the runner. */
export function scheduleDue(s: DailySchedule & Partial<Pick<ScheduleRecord, "days" | "window_start" | "window_end">> & Pick<ScheduleRecord, "interval_minutes">, now: Date): DailyDue {
  if (s.days && !s.days.split(",").includes(String(now.getDay() || 7))) return { due: false };
  if (s.daily_time) return dailyScheduleDue(s, now);
  if (s.window_start && s.window_end) {
    const at = now.getHours() * 60 + now.getMinutes();
    const from = minutesOf(s.window_start);
    const to = minutesOf(s.window_end);
    // "22:00 to 06:00" goes past midnight.
    if (from < to ? at < from || at >= to : at < from && at >= to) return { due: false };
  }
  const last = s.last_run_at ? Date.parse(s.last_run_at) : 0;
  if (now.getTime() - last < s.interval_minutes * 60_000) return { due: false };
  return { due: true, late: false, scheduledHhmm: localHhmm(now), nowHhmm: localHhmm(now) };
}

/** The next moment the clock allows a run; null when it is off. A condition or a watch may still let that one pass. */
export function nextRunAt(s: Parameters<typeof scheduleDue>[0] & Pick<ScheduleRecord, "enabled">, now: Date): Date | null {
  if (!s.enabled) return null;
  const isDue = (d: Date) => scheduleDue(s, d).due;
  if (isDue(now)) return now;
  const start = s.daily_time ? asTime(s.daily_time) : s.window_start && s.window_end ? s.window_start : null;
  const last = s.last_run_at ? Date.parse(s.last_run_at) : 0;
  const after = new Date(Math.max(now.getTime(), last + s.interval_minutes * 60_000));
  const found = s.daily_time ? [] : [after];
  // Otherwise it starts with a day, or with the hours it keeps to. An interval may be a week long.
  for (let day = 0; day <= 15; day++) {
    for (const hhmm of new Set([s.daily_time ? null : "00:00", start])) {
      if (hhmm) found.push(new Date(now.getFullYear(), now.getMonth(), now.getDate() + day, Number(hhmm.slice(0, 2)), Number(hhmm.slice(3))));
    }
  }
  return found.filter((d) => d > now).sort((a, b) => a.getTime() - b.getTime()).find(isDue) ?? null;
}

// ---- what a run came to

const QUIET = /^\s*\[없음\]/;
const FAILED = /^\s*\[실패\][ \t:]*([^\n]*)/;

/** Part of what a bot reads first: nobody may be watching a scheduled run, and a check that finds nothing should stay silent. */
export const SCHEDULE_REPLY_RULE =
  "[예약 작업: 이름]으로 시작하는 메시지는 정해진 때에 저절로 온 것입니다. 사용자가 자리에 없을 수 있으니 결정이 필요한 것은 기다리지 말고 답에 적습니다. " +
  "새로 알릴 것이 없으면 답의 첫 줄을 [없음]으로, 봐야 할 곳을 보지 못했거나 일을 끝내지 못했으면 첫 줄을 [실패]와 이유로 시작합니다. 보지 못한 곳을 문제없다고 하지 않습니다.";

export function readOutcome(text: string): { result: "ok" | "quiet" | "failed"; note: string | null } {
  if (QUIET.test(text)) return { result: "quiet", note: null };
  const failed = FAILED.exec(text);
  return failed ? { result: "failed", note: failed[1].trim().slice(0, 200) || "이유를 적지 않았습니다." } : { result: "ok", note: null };
}
