// How the user allows a device on a Mac without a window.
//
// Bridge's agents run as the same user as the server, so nothing that user can do proves a person: not a process of
// its own, not a login over ssh (an agent can add a key and log in), not a secret in a file the server reads. What
// they cannot do is act as root, which takes the password of an administrator. So the decision comes as a note in a
// folder only root can write to, put there by `sudo /Library/BridgeServer/bridge allow ...` (docs/remote.md).

import fs from "node:fs";
import path from "node:path";

/** A note is acted on for this long: one written while the server was down must not surprise anybody later. */
const FRESH_MS = 2 * 60_000;
const LOOK_EVERY_MS = 1_000;

export type OwnerNote = { name: string; action: "allow"; code: string } | { name: string; action: "remove"; device: string };

function parse(name: string, text: string): OwnerNote | null {
  const m = text.match(/^(allow|remove) (\S+)\n?$/);
  if (!m) return null;
  if (m[1] === "allow") return /^\d{6}$/.test(m[2]) ? { name, action: "allow", code: m[2] } : null;
  return { name, action: "remove", device: m[2] };
}

export class OwnerNotes {
  private done = new Set<string>();
  private timer: NodeJS.Timeout | null = null;

  /** `owner`: whose notes count. Root, except in tests, which cannot become root. */
  constructor(private dir: string, private owner = 0) {}

  /** Nobody but the owner may be able to put a file there: every folder on the way counts, or one could be replaced. */
  private folderIsSafe(): boolean {
    try {
      if (fs.realpathSync.native(this.dir) !== this.dir) return false;
      for (let at = this.dir; ; at = path.dirname(at)) {
        const st = fs.lstatSync(at);
        if (!st.isDirectory() || (st.uid !== 0 && st.uid !== this.owner) || (st.mode & 0o022) !== 0) return false;
        if (at === path.dirname(at)) return true;
      }
    } catch {
      return false;
    }
  }

  /** New notes, each given once. */
  take(now = Date.now()): OwnerNote[] {
    if (!this.folderIsSafe()) return [];
    const out: OwnerNote[] = [];
    const names = fs.readdirSync(this.dir).filter((n) => /^[A-Za-z0-9-]{1,64}$/.test(n));
    for (const name of names) {
      let fd: number | null = null;
      try {
        // NONBLOCK: a pipe in its place must not hang the server.
        fd = fs.openSync(path.join(this.dir, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const st = fs.fstatSync(fd);
        const key = `${name} ${st.ino} ${st.mtimeMs}`;
        if (!st.isFile() || st.uid !== this.owner || st.nlink !== 1 || st.size > 200 || (st.mode & 0o022) !== 0) continue;
        if (Math.abs(now - st.mtimeMs) > FRESH_MS || this.done.has(key)) continue;
        const note = parse(name, fs.readFileSync(fd, "utf8"));
        // Still being written: it is looked at again.
        if (!note) continue;
        this.done.add(key);
        out.push(note);
      } catch {
        // gone meanwhile, or a link
      } finally {
        if (fd !== null) fs.closeSync(fd);
      }
    }
    if (names.length === 0) this.done.clear();
    return out;
  }

  watch(act: (note: OwnerNote) => void): void {
    this.timer ??= setInterval(() => {
      try {
        this.take().forEach(act);
      } catch (err) {
        console.warn(`[devices] could not read the owner's notes: ${err instanceof Error ? err.message : String(err)}`);
      }
    }, LOOK_EVERY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
