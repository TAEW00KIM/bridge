// The values a bot needs that differ from person to person (name, team, folders). They live apart from the role, one
// "label: value" per line, so that a role can be handed to someone else without them.

export interface BotValue {
  label: string;
  required: boolean;
  value: string;
}

const LINE = /^\s*(?:[-*]\s+)?([^:：\n]{1,60}?)\s*[:：][ \t]*(.*)$/;
const REQUIRED = /\s*\((?:필수|required)\)$/i;

export function parseValues(text: string): BotValue[] {
  const out: BotValue[] = [];
  for (const line of text.split("\n")) {
    const m = LINE.exec(line);
    if (!m) continue;
    const label = m[1].replace(REQUIRED, "").trim();
    if (label && !out.some((v) => v.label === label)) out.push({ label, required: REQUIRED.test(m[1]), value: m[2].trim() });
  }
  return out;
}

/** The first line that would not be read back as a value of its own, or null. */
export function strayLine(text: string): string | null {
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const [v] = parseValues(line);
    if (!v || seen.has(v.label)) return line.trim();
    seen.add(v.label);
  }
  return null;
}

export const composeValues = (values: BotValue[]): string =>
  values.map((v) => `${v.label}${v.required ? " (필수)" : ""}: ${v.value.replace(/\s+/g, " ").trim()}`.trimEnd()).join("\n");

/** The form without anyone's answers. */
export const blankValues = (text: string): string => composeValues(parseValues(text).map((v) => ({ ...v, value: "" })));

export const missingValues = (text: string): string[] => parseValues(text).filter((v) => v.required && !v.value).map((v) => v.label);
