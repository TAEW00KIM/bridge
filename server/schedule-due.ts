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
