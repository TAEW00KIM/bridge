// agy run by the server, with nobody waiting for a sign-in.
//
// When agy cannot read its saved sign-in within a few seconds (a busy Mac is enough), it opens the Google sign-in in
// the browser, though nobody is signed out. It looks `open` up on the PATH, so it gets one that leaves those pages
// shut and hands everything else on: an agent may still open a file or a page.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { trackChildProcess } from "./adapters/proc.js";

const OPEN = `#!/bin/sh
# Written by Bridge (server/agy-quiet.ts).
for a in "$@"; do
  case "$a" in
    https://accounts.google.com/*|https://antigravity.google/*) exit 1 ;;
  esac
done
exec "\${BRIDGE_REAL_OPEN:-/usr/bin/open}" "$@"
`;

/** The environment for an agy that cannot open its sign-in. */
export function withoutSignInWindow<T extends NodeJS.ProcessEnv>(env: T): T {
  const dir = path.resolve(process.env.BRIDGE_DATA_DIR || ".data", "no-sign-in");
  const file = path.join(dir, "open");
  try {
    if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== OPEN) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, OPEN);
    }
    fs.chmodSync(file, 0o755);
  } catch (err) {
    console.warn(`[agy] its sign-in window cannot be kept shut: ${err instanceof Error ? err.message : String(err)}`);
    return env;
  }
  return { ...env, PATH: `${dir}:${env.PATH || "/usr/bin:/bin"}` };
}

export interface AgyResult {
  /** null: ended by a signal. */
  code: number | null;
  out: string;
  err: string;
}

const KILL_AFTER_MS = 1_500;

/** One short question to agy. When it takes too long, everything it started ends with it. */
export function runAgyQuiet(bin: string, args: string[], timeoutMs: number): Promise<AgyResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: withoutSignInWindow(process.env),
      // The head of a group of its own, so that what it starts can be ended with it.
      detached: true,
    });
    trackChildProcess(child);
    let out = "";
    let err = "";
    const signal = (name: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, name);
      } catch {
        // nobody left
      }
    };
    const timer = setTimeout(() => {
      signal("SIGTERM");
      // Whether or not the first process went: one of its children may have stayed.
      setTimeout(() => signal("SIGKILL"), KILL_AFTER_MS);
      reject(new Error(`agy ${args.filter((a) => !a.startsWith("--")).join(" ")} 시간 초과`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (err += c.toString("utf8")));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
}
