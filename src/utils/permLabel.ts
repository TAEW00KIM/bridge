import { type Lang } from "../i18n";

/** Approval button labels come from the server in Korean. */
export function formatPermOptionLabel(label: string, lang: Lang): string {
  if (lang !== "en") return label;
  if (label === "허용") return "Allow";
  if (label === "거부") return "Deny";
  if (label === "이번만 허용") return "Allow once";
  const m = /^이 턴 (.+) 모두 허용$/.exec(label);
  if (m) return `Allow all ${m[1]} this turn`;
  return label;
}
