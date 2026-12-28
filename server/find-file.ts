// An answer often names a file by the end of its path only ("renders/a.mp4"), and not from the project folder. This
// looks for it where the conversation has been: folders it names, the folder of the session and the registered ones.

import fs from "node:fs";
import path from "node:path";

export interface FoundFile {
  path: string;
  /** With ~ for the home folder. */
  shown: string;
  size: number;
}
export interface FindResult {
  /** "secret": such a file is never looked for. */
  state: "found" | "several" | "none" | "secret";
  files: FoundFile[];
  /** The folders looked in, with ~ for the home folder. */
  searched: string[];
}
export interface FindInput {
  /** As the page has it: whole, from ~, or from the folder of the session. */
  wanted: string;
  /** Where the session works. A short path means this folder first. */
  base: string;
  /** The project's own folder. Another one than `base` when the session has a worktree. */
  project: string;
  /** The folders registered with the project. Only these, `base` and `project` are searched in depth. */
  extras: string[];
  /** What was said in the conversation, newest first. */
  texts: Iterable<string>;
  home: string;
  isSecret: (file: string) => boolean;
  /** Which files the asker may be told of. */
  mayTell: (real: string) => boolean;
  limits?: { entries: number; ms: number };
}

const MAX_MENTIONS = 500;
const MAX_CHARS = 8_000_000;
const MAX_FILES = 20;
const SKIP = new Set(["node_modules", "Library"]);
const nfc = (s: string) => s.normalize("NFC");
const under = (file: string, dir: string) => file === dir || file.startsWith(dir + path.sep);

/** Whole paths below the home folder in a text. A path with spaces is read whole only in `code` or as a link. */
export function homePathsIn(text: string, homes: string[]): string[] {
  const start = `(?:~|${homes.map((h) => h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})/`;
  const whole = new RegExp(`^${start}`);
  const out = new Set<string>();
  const add = (raw: string) => {
    const p = raw.trim().replace(/^file:\/\//, "").replace(/(?::\d[\d:-]*|#L?\d.*)$/, "").replace(/[.,:;]+$/, "");
    if (whole.test(p)) out.add(p);
  };
  for (const m of text.matchAll(/`([^`\n]+)`/g)) add(m[1]);
  for (const m of text.matchAll(/\]\(<?([^)>\n]+)>?\)/g)) {
    add(m[1]);
    try {
      add(decodeURIComponent(m[1]));
    } catch {
      // a lone % in the name
    }
  }
  for (const m of text.matchAll(new RegExp(`(?<![\\w.~-])${start}[^\\s\`"'<>()|*?]+`, "g"))) add(m[0]);
  return [...out];
}

export async function findFile(input: FindInput): Promise<FindResult> {
  const { isSecret, limits = { entries: 40_000, ms: 3_000 } } = input;
  const home = fs.realpathSync.native(input.home);
  const real = (p: string) => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return null;
    }
  };
  const show = (p: string) => (p === home ? "~" : under(p, home) ? `~${p.slice(home.length)}` : p);
  const expand = (p: string) => path.resolve(p.startsWith("~/") ? path.join(home, p.slice(2)) : p);
  const files = new Map<string, FoundFile>();
  const take = (p: string, any = false) => {
    // macOS finds a Korean name in either form, other disks only in the one it was written in.
    for (const form of new Set([p, nfc(p), p.normalize("NFD")])) {
      const at = real(form);
      if (!at) continue;
      if (!under(at, home) || isSecret(form) || isSecret(at) || !input.mayTell(at)) return;
      const st = fs.statSync(at, { throwIfNoEntry: false });
      if (st && (any || st.isFile())) files.set(at, { path: at, shown: show(at), size: st.size });
      return;
    }
  };
  const answer = (searched: string[], unsure = false): FindResult => {
    const list = [...files.values()].slice(0, MAX_FILES);
    return { state: list.length === 0 ? "none" : list.length === 1 && !unsure ? "found" : "several", files: list, searched: searched.map(show) };
  };

  const wanted = input.wanted.trim();
  const base = real(input.base) ?? path.resolve(input.base);
  const isWhole = wanted.startsWith("/") || wanted.startsWith("~/");
  const full = isWhole ? expand(wanted) : path.resolve(base, wanted);
  if (isSecret(full)) return { state: "secret", files: [], searched: [] };
  take(full, true);
  if (files.size > 0) return answer([]);

  const from = [base, path.resolve(input.base)].find((dir) => under(full, dir) && full !== dir);
  // Whole paths are meant as they stand, and one that leaves the folder ("../a.ts") has no end to look for.
  if (!from) return answer([path.dirname(full)]);
  const rel = path.relative(from, full);

  const dirs = new Set<string>([base]);
  const registered = new Set<string>([base]);
  for (const f of [input.project, ...input.extras]) {
    const at = real(f);
    if (!at || !under(at, home)) continue;
    dirs.add(at);
    registered.add(at);
  }
  const homes = [...new Set([input.home, home])];
  const mentions = new Set<string>();
  let chars = 0;
  for (const text of input.texts) {
    if (mentions.size >= MAX_MENTIONS || chars > MAX_CHARS) break;
    chars += text.length;
    for (const p of homePathsIn(text, homes)) if (mentions.size < MAX_MENTIONS) mentions.add(expand(p));
  }
  // The data of other apps: macOS asks the user as soon as somebody looks there.
  const ofOtherApps = (p: string) => /^\/Library\/(?:Group )?Containers(?:\/|$)/i.test(p.slice(home.length));
  const parts = nfc(rel).split(path.sep);
  for (const p of mentions) {
    if (ofOtherApps(p)) continue;
    const st = fs.statSync(p, { throwIfNoEntry: false });
    const at = real(st?.isDirectory() ? p : path.dirname(p));
    if (!at || ofOtherApps(at)) continue;
    // Up to the home folder and without it: "renders/a.mp4" may count from any folder above the one that was named.
    // A bare name says too little for that.
    for (let dir = at; under(dir, home) && dir !== home; dir = path.dirname(dir)) {
      dirs.add(dir);
      if (parts.length === 1) break;
    }
  }
  for (const dir of dirs) take(path.join(dir, rel));
  const direct = files.size;

  // The beginning may be missing inside a registered folder, too ("clips/a.mp4" for public/clips/a.mp4).
  const until = Date.now() + limits.ms;
  let left = limits.entries;
  let cut = false;
  const above = parts.slice(0, -1).map((p) => path.sep + p).join("");
  // A set hands out what is added to it on the way, each folder once.
  const queue = new Set(registered);
  for (const dir of queue) {
    if (left <= 0 || Date.now() > until) {
      cut = true;
      break;
    }
    const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
    left -= entries.length;
    const here = nfc(dir).endsWith(above);
    for (const e of entries) {
      if (e.isDirectory()) {
        if (e.name.startsWith(".") || SKIP.has(e.name)) continue;
        queue.add(path.join(dir, e.name));
      } else if (here && nfc(e.name) === parts[parts.length - 1]) take(path.join(dir, e.name));
    }
  }

  // A session in a worktree has its own copy of what lies in the project folder: that one is meant.
  const project = real(input.project);
  for (const file of [...files.keys()]) {
    if (project && !under(file, base) && under(file, project) && files.has(path.join(base, path.relative(project, file)))) files.delete(file);
  }
  // Not everything was looked at, so another one may be there: the user says whether this is it.
  return answer([...dirs].filter((d) => d === base || input.mayTell(d)), cut && direct === 0);
}
