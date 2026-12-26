// Who is calling the local API: the user's own windows, or a program an agent started.
//
// Every process of this Mac's user can reach 127.0.0.1, so an agent talked into it could approve its own request or
// change its own permissions with one curl. The answer comes from the system, not from the request: the process at
// the other end of the connection, and what started it.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * user: `window` when it is Bridge's own window, not another app or a terminal. Any program can start an installed
 * app and act through it, so the most telling decisions are taken from the window alone.
 * agent: `shared` when it runs below an agent process that serves many sessions. Only then may the request say which
 * one it is for. Without `shared` and without a session, nothing ties the program to any session.
 * unknown: the system could not be asked.
 */
export type Caller = { kind: "user"; window?: true } | { kind: "agent"; threadId: string | null; shared: boolean } | { kind: "unknown" };

const NOBODY: Caller = { kind: "agent", threadId: null, shared: false };

export interface ProcessRow {
  pid: number;
  ppid: number;
  command: string;
}

/**
 * Installed apps and Safari's network process. Not "any .app": macOS runs Python itself from a Python.app, and Xcode
 * carries command-line tools.
 */
const APP_PROCESS =
  /^(?:\/Applications|\/Users\/[^/]+\/Applications|\/System\/Applications|\/System\/Library\/CoreServices)\/(?:[^/]+\/)?[^/]+\.app\/Contents\/(?:MacOS|Frameworks|XPCServices|Helpers|Library\/LoginItems)\/|\/com\.apple\.WebKit\.Networking$/;

/** Whether an executable path is an installed app. Must be the real path, never argv[0]. */
export const isAppPath = (execPath: string): boolean => APP_PROCESS.test(execPath);

/**
 * `agents`: running agent CLIs by pid, with their session when one process serves one session.
 * Anything below an agent is that agent. Otherwise a chain that reaches an app window (the terminal inside Bridge
 * hangs under the server) is the user. One that ends at launchd without an app was cut loose from whatever started
 * it, on purpose or not: it does not get the user's rights.
 */
/** The executable of each process in lsof's -Fpn output for `-d txt`: the first file (kernel path, not argv[0]). */
function executables(out: string): Map<number, string> {
  const map = new Map<number, string>();
  let pid = 0;
  for (const line of out.split("\n")) {
    if (line[0] === "p") pid = Number(line.slice(1));
    else if (line[0] === "n" && pid && !map.has(pid)) map.set(pid, line.slice(1));
  }
  return map;
}

/** The Electron that `npm run app` starts from this checkout. */
const checkoutElectron = () => {
  try {
    // native: with the letter case of the disk, as lsof tells it.
    return fs.realpathSync.native(path.join(path.dirname(fileURLToPath(import.meta.url)), "../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"));
  } catch {
    return null;
  }
};

/**
 * Whether the process that started this server is the Bridge app (so its window can exist and decides).
 * Read from the real executable path once at startup, never from argv[0]. False when the path cannot be read.
 * The app need not be installed: opened where it was downloaded, it runs this server on its own executable, and from
 * a checkout it is that checkout's Electron.
 */
export async function parentIsApp(
  ppid: number,
  { lsof = "/usr/sbin/lsof", pid = process.pid, onElectron = Boolean(process.versions.electron), checkout = checkoutElectron(), attempts = 4, attemptMs = 5_000 } = {}
): Promise<boolean> {
  if (process.platform !== "darwin" || !(ppid > 1)) return false;
  // Asked again when lsof gives no answer (a Mac busy after a restart): the decision stays for the server's whole life.
  let out: string | null = null;
  for (let n = 0; n < attempts && out === null; n++) {
    if (n > 0) await new Promise((r) => setTimeout(r, RETRY_MS));
    out = await run(lsof, ["-p", `${ppid},${pid}`, "-a", "-d", "txt", "-Fpn"], attemptMs).out;
  }
  if (out === null) {
    console.error("[bridge] Could not read which program started this server. It runs as if no Bridge window had.");
    return false;
  }
  const paths = executables(out);
  const parent = paths.get(ppid);
  if (!parent) return false;
  return isAppPath(parent) || (onElectron && parent === paths.get(pid)) || parent === checkout;
}

/** The process chain from `pid` up to launchd, each process once. */
export function processChain(pid: number, rows: Map<number, ProcessRow>): number[] {
  const chain: number[] = [];
  for (let at = pid; at > 1 && !chain.includes(at); at = rows.get(at)?.ppid ?? 0) chain.push(at);
  return chain;
}

/**
 * `isApp(pid)` must decide "an installed app" from the real executable path, not from `ps comm` (argv[0]): a program
 * can set argv[0] to an app path with `exec -a`, and `ps` would show it. `serverParentIsApp` is the same decision for
 * the process that started this server, taken once at startup. When the path cannot be read, the pid is not an app.
 */
export function classifyProcess(
  pid: number,
  rows: Map<number, ProcessRow>,
  agents: Map<number, string | null>,
  serverPid = process.pid,
  serverParent = process.ppid,
  isApp: (pid: number) => boolean = () => false,
  serverParentIsApp = false
): Caller {
  const chain = processChain(pid, rows);
  for (const at of chain) {
    const threadId = agents.get(at);
    if (threadId !== undefined) return { kind: "agent", threadId, shared: threadId === null };
  }
  // The app that started this server is Bridge itself; its window's connections come from its own processes. Below
  // the server hangs the terminal, where anything may run. A server without its app has no window: not one started
  // by hand, nor one left over when its app was killed.
  if (!chain.includes(serverPid) && chain.includes(serverParent) && serverParentIsApp) return { kind: "user", window: true };
  if (!chain.some((at) => at === serverPid || isApp(at))) return NOBODY;
  return { kind: "user" };
}

/**
 * `out`: null when the program failed or did not finish in time. `gone` comes when its process has ended: a stuck one
 * is killed for good, and nothing else is started before it is gone.
 */
function run(file: string, args: string[], ms: number): { out: Promise<string | null>; gone: Promise<void> } {
  let gone = Promise.resolve();
  const out = new Promise<string | null>((resolve) => {
    // Can throw when the system is out of processes or memory.
    const child = execFile(file, args, { maxBuffer: 8 * 1024 * 1024, killSignal: "SIGKILL" }, (err, stdout) => {
      clearTimeout(timer);
      // lsof exits 1 when nothing matched: an answer, not a failure.
      resolve(err && typeof (err as { code?: unknown }).code !== "number" ? null : stdout);
    });
    gone = new Promise((r) => {
      child.once("exit", () => r());
      child.once("error", () => r());
    });
    // Not execFile's own timeout: that one answers only after the process has ended.
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(null);
    }, ms);
  }).catch(() => null);
  return { out, gone };
}

/** The two ends of a connection as the server sees them (a net.Socket). */
export interface Connection {
  remoteAddress?: string;
  remotePort?: number;
  localAddress?: string;
  localPort?: number;
}

/** "[::1]:80", "127.0.0.1:80" and an IPv4 address inside an IPv6 one, written one way. */
const endpoint = (address: string, port: number | string) => `${address.replace(/^\[|\]$/g, "").replace(/^::ffff:(?=\d+\.)/i, "")} ${port}`;

/**
 * pid holding the client side of a connection in lsof's -Fpn output, 0 when nobody does, null when the list misses
 * this server's own side and so cannot be complete. Both ends have to match in full: another program can use the same
 * port number on another address or towards another server.
 */
export function clientPid(out: string, c: Required<Connection>): number | null {
  const client = endpoint(c.remoteAddress, c.remotePort);
  const server = endpoint(c.localAddress, c.localPort);
  let pid = 0;
  let complete = false;
  for (const line of out.split("\n")) {
    if (line[0] === "p") pid = Number(line.slice(1));
    const m = line.match(/^n(.+):(\d+)->(.+):(\d+)$/);
    if (!m) continue;
    const from = endpoint(m[1], m[2]);
    const to = endpoint(m[3], m[4]);
    if (from === client && to === server) return pid;
    if (from === server && to === client) complete = true;
  }
  return complete ? 0 : null;
}

function processTable(out: string): Map<number, ProcessRow> {
  const rows = new Map<number, ProcessRow>();
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (m) rows.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), command: m[3] });
  }
  return rows;
}

/** Only tests change these. */
export interface CallerLookupOptions {
  lsof?: string;
  /** How long one lsof and ps may take. */
  attemptMs?: number;
  /** How long a request waits in all. Below the 15 seconds after which the window gives up (src/api.ts). */
  waitMs?: number;
  /** Whether the process that started this server is the Bridge app, taken once at startup (parentIsApp). */
  serverParentIsApp?: boolean;
  /** The pid of this server's parent, read live. */
  parentPid?: () => number;
  /** Real executable paths for a set of pids. Only the lsof-backed default reads the system; tests may replace it. */
  execPaths?: (pids: number[]) => Promise<Map<number, string>>;
}

/** What the system said at one moment: every connection to this server, every process, every running agent. */
interface Look {
  connections: string;
  rows: Map<number, ProcessRow>;
  agents: Map<number, string | null>;
}

const RETRY_MS = 250;

export class CallerLookup {
  /**
   * One answer per connection: the object is never another program's, unlike a port number. No cookie to remember the
   * answer by: a browser sends 127.0.0.1's cookies to every port, also to a server an agent started.
   */
  private known = new WeakMap<object, Promise<Caller>>();
  private ports = new Set<number>();
  /** Done when the processes of the last look are gone. */
  private last: Promise<unknown> = Promise.resolve();
  private next: Promise<Look | null> | null = null;

  constructor(private agents: () => Map<number, string | null>, private opts: CallerLookupOptions = {}) {
    this.serverParent = this.parentNow();
  }

  of(socket: Connection & { destroyed?: boolean }): Promise<Caller> {
    let caller = this.known.get(socket);
    if (!caller) {
      caller = this.find(socket).then((found) => {
        if (found.kind === "unknown") this.known.delete(socket);
        return found;
      });
      this.known.set(socket, caller);
    }
    return caller;
  }

  private async find(socket: Connection & { destroyed?: boolean }): Promise<Caller> {
    const { remoteAddress, remotePort, localAddress, localPort } = socket;
    // A closed connection has no addresses any more.
    if (!remoteAddress || !remotePort || !localAddress || !localPort) return NOBODY;
    this.ports.add(localPort);
    const until = Date.now() + (this.opts.waitMs ?? 11_000);
    for (;;) {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), until - Date.now())));
      const look = await Promise.race([this.look(), late]);
      clearTimeout(timer);
      // Closed meanwhile: its port may be another program's by now. The turn of the loop lets the news arrive.
      await new Promise((r) => setImmediate(r));
      if (socket.destroyed) return NOBODY;
      const pid = look && clientPid(look.connections, { remoteAddress, remotePort, localAddress, localPort });
      if (look && pid !== null) return pid === 0 ? NOBODY : this.classify(pid, look);
      if (Date.now() + RETRY_MS >= until) return { kind: "unknown" };
      await new Promise((r) => setTimeout(r, RETRY_MS));
    }
  }

  private get serverParentIsApp(): boolean {
    return (this.opts.serverParentIsApp ?? false) && this.parentLives;
  }

  /**
   * The process that started this server, taken once now. Never read live: if that process dies the server is
   * reparented to launchd (pid 1), and pid 1 is an ancestor of every process, so a live parent would make every
   * caller look like the window. Held fixed, a dead parent means no window at all (fail closed).
   */
  private readonly serverParent: number;

  private parentNow(): number {
    return this.opts.parentPid?.() ?? process.ppid;
  }

  /**
   * Whether that process still is this server's parent. Its number alone is not enough: once it has died, the system
   * gives the number to some later program, which would pass for the window.
   */
  private get parentLives(): boolean {
    return this.parentNow() === this.serverParent;
  }

  /**
   * An agent (in the chain) or the window (under the app that started the server) is known without reading any
   * executable path. Only when neither holds does telling the user from nobody need the real paths of the chain,
   * which `ps comm` cannot give: a program can set argv[0] to an app path. That lookup is one extra lsof, reached
   * only by a local program that is neither an agent nor the window.
   */
  private async classify(pid: number, look: Look): Promise<Caller> {
    const chain = processChain(pid, look.rows);
    // An agent in the chain, the window (under the app that started the server), and the terminal inside Bridge
    // (under the server itself) all decide without any executable path. Only a program under some other installed
    // app needs the real paths, which `ps comm` cannot give; that is one extra lsof, reached only in that case.
    const settled = chain.some((at) => look.agents.has(at)) || chain.includes(process.pid) || (chain.includes(this.serverParent) && this.serverParentIsApp);
    const isApp = settled ? () => false : ((paths) => (p: number) => isAppPath(paths.get(p) ?? ""))(await this.execPaths(chain));
    return classifyProcess(pid, look.rows, look.agents, process.pid, this.serverParent, isApp, this.serverParentIsApp);
  }

  private execPaths(pids: number[]): Promise<Map<number, string>> {
    if (this.opts.execPaths) return this.opts.execPaths(pids);
    if (pids.length === 0) return Promise.resolve(new Map());
    return run(this.opts.lsof ?? "/usr/sbin/lsof", ["-p", pids.join(","), "-a", "-d", "txt", "-Fpn"], this.opts.attemptMs ?? 5_000).out.then((out) => {
      return out === null ? new Map() : executables(out);
    });
  }

  /**
   * One lsof at a time, for everyone who is waiting when it starts. A look already under way is no use to a connection
   * that came after it began: it may miss it, or show who had that port before.
   */
  private look(): Promise<Look | null> {
    this.next ??= this.last.then(() => {
      this.next = null;
      const ms = this.opts.attemptMs ?? 5_000;
      // As they are now: an agent that ends meanwhile is still in the process table read below, and what it started
      // would pass for the server's own.
      const agents = new Map(this.agents());
      const lsof = run(this.opts.lsof ?? "/usr/sbin/lsof", ["-nP", `-iTCP:${[...this.ports].join(",")}`, "-Fpn"], ms);
      const ps = run("/bin/ps", ["-axo", "pid=,ppid=,comm="], ms);
      this.last = Promise.all([lsof.gone, ps.gone]);
      return Promise.all([lsof.out, ps.out]).then(([connections, table]) => {
        const rows = processTable(table ?? "");
        return connections === null || !rows.has(process.pid) ? null : { connections, rows, agents };
      });
    });
    return this.next;
  }
}
