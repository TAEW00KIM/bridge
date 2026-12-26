// SKILL.md: a short header (name, description) and the steps below it. The same layout other agents use, so a skill
// can move between them. Only the header lines Bridge needs are understood; the rest is kept as it was.

export const SKILL_DESCRIPTION_LIMIT = 1_024;
/** Lower-case letters (any script), digits, dot, dash, underscore. Starts with a letter or digit, so never "." or "..". */
const SKILL_NAME = /^[\p{Ll}\p{Lo}\p{N}][\p{Ll}\p{Lo}\p{N}._-]{0,63}$/u;

export const isSkillName = (name: string) => SKILL_NAME.test(name);

/** "PR 정리" -> "pr-정리". Empty when nothing usable is left. */
export function toSkillName(raw: string): string {
  const name = raw
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{Ll}\p{Lo}\p{N}._-]+/gu, "-")
    .replace(/^[^\p{Ll}\p{Lo}\p{N}]+/u, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return isSkillName(name) ? name : "";
}

export interface ParsedSkill {
  name: string;
  description: string;
  /** The whole header, for looking up fields Bridge does not use itself. */
  header: string;
  /** Header lines other than name and description. */
  rest: string[];
  body: string;
}

function headerValue(lines: string[]): string {
  const first = lines[0].slice(lines[0].indexOf(":") + 1).trim();
  const more = lines.slice(1).map((l) => l.trim());
  if (/^[>|][+-]?\d*$/.test(first)) return more.filter(Boolean).join(" ");
  const joined = [first, ...more].filter(Boolean).join(" ");
  if (joined.length > 1 && joined.startsWith('"') && joined.endsWith('"')) {
    try {
      return String(JSON.parse(joined));
    } catch {
      return joined.slice(1, -1);
    }
  }
  if (joined.length > 1 && joined.startsWith("'") && joined.endsWith("'")) return joined.slice(1, -1).replaceAll("''", "'");
  return joined;
}

export function parseSkill(raw: string): ParsedSkill {
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const m = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  const header = m?.[1] ?? "";
  const body = (m ? text.slice(m[0].length) : text).trim();
  const parts: string[][] = [];
  for (const line of header.split("\n")) {
    if (/^[A-Za-z_][\w-]*[ \t]*:/.test(line) || parts.length === 0) parts.push([line]);
    else parts[parts.length - 1].push(line);
  }
  const take = (key: string) => {
    const i = parts.findIndex((p) => p[0].split(":")[0].trim() === key);
    return i < 0 ? "" : headerValue(parts.splice(i, 1)[0]);
  };
  const name = take("name");
  const description =
    take("description") ||
    (body.split("\n").find((l) => l.trim() && !l.startsWith("#")) ?? "").trim().slice(0, 200);
  return { name, description, header, rest: parts.flat().filter((l) => l.trim()), body };
}

export function composeSkill(skill: Pick<ParsedSkill, "name" | "description" | "body"> & { rest?: string[] }): string {
  const description = skill.description.replace(/\s+/g, " ").trim();
  const plain = /^[\p{L}\p{N}][^:#"'`\\]*$/u.test(description);
  return ["---", `name: ${skill.name}`, `description: ${plain ? description : JSON.stringify(description)}`, ...(skill.rest ?? []), "---", "", skill.body.trim()].join("\n");
}
