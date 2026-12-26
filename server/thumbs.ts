// Smaller copies of pictures for a phone: a screenshot of 2.7 MB shown 390 points wide needs a tenth of that.
//
// Made with sips when first asked for and kept in the temporary folder, which macOS empties by itself. The caller has
// already decided that the file may be shown.

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
/** Few sizes, so that a file has few copies. Width in pixels. */
const WIDTHS = [600, 1200];
const KINDS = new Set([".png", ".jpg", ".jpeg", ".webp", ".heic"]);
/** Smaller than this is sent as it is. */
const WORTH_BYTES = 200 * 1024;
const MAX_AT_ONCE = 2;

const making = new Map<string, Promise<string | null>>();
let running = 0;
const queue: Array<() => void> = [];

async function turn<T>(work: () => Promise<T>): Promise<T> {
  // Who waits gets the place of the one that ends, so nobody can slip in between.
  if (running >= MAX_AT_ONCE) await new Promise<void>((r) => queue.push(r));
  else running += 1;
  try {
    return await work();
  } finally {
    const next = queue.shift();
    if (next) next();
    else running -= 1;
  }
}

async function make(file: string, out: string, width: number): Promise<string | null> {
  const part = `${out}.${crypto.randomUUID()}.jpg`;
  try {
    const { stdout } = await run("/usr/bin/sips", ["-g", "pixelWidth", file], { timeout: 10_000 });
    const w = Number(stdout.match(/pixelWidth:\s*(\d+)/)?.[1] || 0);
    if (!w) return null;
    const args = ["-s", "format", "jpeg", "-s", "formatOptions", "80", ...(w > width ? ["--resampleWidth", String(width)] : [])];
    await run("/usr/bin/sips", [...args, file, "--out", part], { timeout: 25_000 });
    if (fs.statSync(part).size === 0) return null;
    fs.renameSync(part, out);
    return out;
  } catch {
    return null;
  } finally {
    fs.rmSync(part, { force: true });
  }
}

/** A JPEG of about the wanted width, or null when the original should be sent. `tag` changes with the file. */
export async function thumbnail(file: string, wanted: number): Promise<{ file: string; tag: string } | null> {
  if (!Number.isFinite(wanted) || wanted <= 0 || !KINDS.has(path.extname(file).toLowerCase())) return null;
  const st = fs.statSync(file);
  if (st.size < WORTH_BYTES) return null;
  const width = WIDTHS.find((w) => w >= wanted) ?? WIDTHS[WIDTHS.length - 1];
  const tag = crypto.createHash("sha256").update(`${file}\n${st.mtimeMs}\n${st.size}\n${width}`).digest("hex").slice(0, 32);
  const dir = path.join(os.tmpdir(), "bridge-thumbs");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const out = path.join(dir, `${tag}.jpg`);
  if (fs.existsSync(out)) return { file: out, tag };
  let job = making.get(tag);
  if (!job) {
    job = turn(() => make(file, out, width)).finally(() => making.delete(tag));
    making.set(tag, job);
  }
  return (await job) ? { file: out, tag } : null;
}
