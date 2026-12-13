// Short release notes for a CLI version change: the first lines of the official changelog, cut short (no AI summary).
// Sources: claude = CHANGELOG.md on GitHub, agy = `agy changelog`, codex = GitHub release rust-v<version>.

export type NotesTool = "claude" | "agy" | "codex";

export interface CliReleaseNotes {
  items: string[];
  /** Official changelog page, or null when there is none (agy has no public page). */
  url: string | null;
}

export const MAX_NOTE_ITEMS = 5;
export const MAX_NOTE_CHARS = 160;

export const CLAUDE_CHANGELOG_RAW_URL = "https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md";
const CLAUDE_CHANGELOG_PAGE = "https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md";

interface ChangelogSection {
  version: string;
  items: string[];
}

const BULLET_RE = /^\s*(?:[-*•·])\s+/;

/** Strip the bullet, collapse whitespace and cut to MAX_NOTE_CHARS. */
export function shortenNote(line: string): string {
  const text = line.replace(BULLET_RE, "").replace(/\s+/g, " ").trim();
  if (text.length <= MAX_NOTE_CHARS) return text;
  return `${text.slice(0, MAX_NOTE_CHARS - 1).trimEnd()}…`;
}

function splitSections(text: string, headingRe: RegExp): ChangelogSection[] {
  const sections: ChangelogSection[] = [];
  let current: ChangelogSection | null = null;
  for (const line of text.split("\n")) {
    const heading = line.match(headingRe);
    if (heading) {
      current = { version: heading[1], items: [] };
      sections.push(current);
      continue;
    }
    if (current && BULLET_RE.test(line)) current.items.push(line);
  }
  return sections;
}

/** Claude Code CHANGELOG.md: "## 2.1.346" headings, "- " items. */
export function splitClaudeChangelog(md: string): ChangelogSection[] {
  return splitSections(md, /^##\s+(\d+\.\d+\.\d+\S*)\s*$/);
}

/** `agy changelog`: "1.5.30:" headings, "· " items. */
export function splitAgyChangelog(text: string): ChangelogSection[] {
  return splitSections(text, /^(\d+\.\d+\.\d+\S*):\s*$/);
}

/**
 * Items of `to` first, then older sections until `from` (exclusive), capped at MAX_NOTE_ITEMS.
 * Empty when `to` has no section yet.
 */
export function notesBetween(sections: ChangelogSection[], from: string | null, to: string): string[] {
  const start = sections.findIndex((s) => s.version === to);
  if (start < 0) return [];
  const out: string[] = [];
  for (let i = start; i < sections.length && out.length < MAX_NOTE_ITEMS; i++) {
    if (i > start && sections[i].version === from) break;
    for (const item of sections[i].items) {
      if (out.length >= MAX_NOTE_ITEMS) break;
      const short = shortenNote(item);
      if (short) out.push(short);
    }
  }
  return out;
}

/** GitHub release body of openai/codex: bullet lines before the "## Changelog" footer. */
export function parseCodexReleaseBody(body: string): string[] {
  const out: string[] = [];
  for (const line of body.split("\n")) {
    if (/^\s*#+\s*Changelog\s*$/i.test(line)) break;
    if (!BULLET_RE.test(line) || /Full Changelog/i.test(line)) continue;
    const short = shortenNote(line);
    if (short) out.push(short);
    if (out.length >= MAX_NOTE_ITEMS) break;
  }
  return out;
}

export function releaseNotesUrl(tool: NotesTool, version: string): string | null {
  if (tool === "claude") return `${CLAUDE_CHANGELOG_PAGE}#${version.replace(/\./g, "")}`;
  if (tool === "codex") return `https://github.com/openai/codex/releases/tag/rust-v${version}`;
  return null;
}

export interface ReleaseNotesDeps {
  fetchText: (url: string, headers?: Record<string, string>) => Promise<string>;
  /** Output of `agy changelog`. */
  agyChangelog: () => Promise<string>;
}

/** Throws when the source cannot be read; callers keep the version event without notes. */
export async function fetchCliReleaseNotes(
  tool: NotesTool,
  from: string | null,
  to: string,
  deps: ReleaseNotesDeps
): Promise<CliReleaseNotes> {
  const url = releaseNotesUrl(tool, to);
  if (tool === "claude") {
    const md = await deps.fetchText(CLAUDE_CHANGELOG_RAW_URL);
    return { items: notesBetween(splitClaudeChangelog(md), from, to), url };
  }
  if (tool === "agy") {
    const text = await deps.agyChangelog();
    return { items: notesBetween(splitAgyChangelog(text), from, to), url };
  }
  const raw = await deps.fetchText(`https://api.github.com/repos/openai/codex/releases/tags/rust-v${encodeURIComponent(to)}`, {
    Accept: "application/vnd.github+json",
  });
  const body = (JSON.parse(raw) as { body?: unknown }).body;
  return { items: typeof body === "string" ? parseCodexReleaseBody(body) : [], url };
}
