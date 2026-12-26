import { tr, type Lang } from "../i18n";
import type { BotTask, ScheduleRecord, ScheduleTiming } from "../types";

/** "오전 9:12" today, "12월 21일" on other days. */
export function shortWhen(iso: string, lang: Lang, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const locale = lang === "ko" ? "ko-KR" : "en-US";
  return d.toDateString() === now.toDateString()
    ? d.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" })
    : d.toLocaleDateString(locale, { month: "short", day: "numeric" });
}

/** "오늘 오후 6:00", "12월 25일 오전 9:00": a time to come needs its hour on other days too. */
export function nextWhen(iso: string, lang: Lang, now = new Date()): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString(lang === "ko" ? "ko-KR" : "en-US", { hour: "numeric", minute: "2-digit" });
  return d.toDateString() === now.toDateString() ? tr(`오늘 ${time}`, `today ${time}`, lang) : `${shortWhen(iso, lang, now)} ${time}`;
}

export function taskStateText(task: BotTask, lang: Lang, now = new Date()): string {
  switch (task.state) {
    case "waiting":
      return tr("확인 기다림", "Needs you", lang);
    case "running": {
      const min = task.startedAt ? Math.floor((now.getTime() - Date.parse(task.startedAt)) / 60_000) : 0;
      return min > 0 ? tr(`일하는 중, ${min}분`, `Working, ${min}m`, lang) : tr("일하는 중", "Working", lang);
    }
    case "error":
      return tr("오류로 멈춤", "Failed", lang);
    case "stopped":
      return tr("멈춤", "Stopped", lang);
    case "new":
      return tr("시작 전", "Not started", lang);
    default: {
      const when = shortWhen(task.updatedAt, lang, now);
      return tr(`${when} 끝남`, `Done ${when}`, lang);
    }
  }
}

const DAY_NAMES = { ko: ["월", "화", "수", "목", "금", "토", "일"], en: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] };
export const dayName = (day: number, lang: Lang) => DAY_NAMES[lang === "ko" ? "ko" : "en"][day - 1];

/** "평일", "주말", "월, 목", or "" for every day. */
export function daysText(days: string | null | undefined, lang: Lang): string {
  if (!days) return "";
  if (days === "1,2,3,4,5") return tr("평일", "Weekdays", lang);
  if (days === "6,7") return tr("주말", "Weekends", lang);
  return days.split(",").map((d) => dayName(Number(d), lang)).join(", ");
}

export function scheduleWhen(s: ScheduleTiming, lang: Lang): string {
  const days = daysText(s.days, lang);
  if (s.daily_time) return days ? tr(`${days} ${s.daily_time}`, `${days} at ${s.daily_time}`, lang) : tr(`매일 ${s.daily_time}`, `Daily at ${s.daily_time}`, lang);
  const h = s.interval_minutes / 60;
  const every =
    s.interval_minutes % 60 === 0
      ? tr(`${h}시간마다`, h === 1 ? "every hour" : `every ${h} hours`, lang)
      : tr(`${s.interval_minutes}분마다`, `every ${s.interval_minutes} min`, lang);
  const hours = s.window_start && s.window_end ? tr(`${s.window_start}부터 ${s.window_end}까지`, `${s.window_start} to ${s.window_end}`, lang) : "";
  const text = lang === "ko" ? [days, hours, every].filter(Boolean).join(" ") : [every, days, hours].filter(Boolean).join(", ");
  return text[0].toUpperCase() + text.slice(1);
}

/** Why a schedule may stay quiet although its time has come. */
export function conditionText(conditions: string | null | undefined, lang: Lang): string {
  const parts = conditions?.split(",") ?? [];
  return [
    parts.includes("active") && tr("최근 10분 안에 맥을 썼을 때만", "Only if the Mac was used in the last 10 minutes", lang),
    parts.includes("commits") && tr("지난번 뒤로 새 커밋이 있을 때만", "Only if there are new commits since last time", lang),
  ]
    .filter(Boolean)
    .join(", ");
}

/** What a schedule looks at before it wakes the bot. */
export function watchText(s: ScheduleTiming, lang: Lang): string {
  const always = Boolean(s.watch_always);
  switch (s.watch) {
    case "sessions":
      return always ? tr("남은 세션을 매번 정리", "Every time, unfinished sessions", lang) : tr("남은 세션이 새로 생겼을 때만", "Only when there are new unfinished sessions", lang);
    case "repo":
      return always ? tr("깃허브 저장소를 매번 정리", "Every time, the GitHub repository", lang) : tr("깃허브 저장소에 새 일이 생겼을 때만", "Only when something is new in the GitHub repository", lang);
    case "page": {
      const page = s.watch_url ?? "";
      return always ? tr(`페이지를 매번 정리: ${page}`, `Every time, the page: ${page}`, lang) : tr(`페이지가 바뀌었을 때만: ${page}`, `Only when the page has changed: ${page}`, lang);
    }
    default:
      return "";
  }
}

/** How the last run went, only when it is worth a word. */
export function lastResultText(s: Pick<ScheduleRecord, "last_result" | "last_note">, lang: Lang): string {
  if (s.last_result === "failed") return tr(`실패: ${s.last_note ?? ""}`, `Failed: ${s.last_note ?? ""}`, lang);
  if (s.last_result === "quiet") return s.last_note || tr("새로 알릴 것이 없었습니다", "Nothing new last time", lang);
  return s.last_note ?? "";
}

/** Lines that a change took out and put in, in file order. */
export function lineChanges(before: string, after: string): { removed: string[]; added: string[] } {
  const lines = (s: string) => s.split("\n").filter((l) => l.trim());
  const left = lines(before);
  const added: string[] = [];
  for (const line of lines(after)) {
    const i = left.indexOf(line);
    if (i >= 0) left.splice(i, 1);
    else added.push(line);
  }
  return { removed: left, added };
}
