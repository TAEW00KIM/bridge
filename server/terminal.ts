import { spawn, type ChildProcess } from "node:child_process";
import { getSettings } from "./settings.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

const PYTHON_PTY_BRIDGE = `
import base64, errno, fcntl, json, os, pty, select, signal, struct, sys, termios

cwd = sys.argv[1]
cols = int(sys.argv[2]) if len(sys.argv) > 2 else 80
rows = int(sys.argv[3]) if len(sys.argv) > 3 else 24
shell = os.environ.get("SHELL") or "/bin/zsh"
if not os.path.exists(shell):
    shell = "/bin/zsh"

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

pid = os.fork()
if pid == 0:
    os.setsid()
    try:
        fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    except OSError:
        pass
    os.dup2(slave, 0)
    os.dup2(slave, 1)
    os.dup2(slave, 2)
    os.close(master)
    os.close(slave)
    try:
        os.chdir(cwd)
    except OSError:
        os.chdir(os.path.expanduser("~"))
    env = os.environ.copy()
    env["TERM"] = "xterm-256color"
    env["COLORTERM"] = "truecolor"
    env.setdefault("LANG", "en_US.UTF-8")
    env.setdefault("LC_CTYPE", "UTF-8")
    shim = env.pop("BRIDGE_ZDOTDIR_SHIM", "")
    if shim and os.path.basename(shell) == "zsh" and os.path.isdir(shim):
        env["BRIDGE_USER_ZDOTDIR"] = env.get("ZDOTDIR") or os.path.expanduser("~")
        env["ZDOTDIR"] = shim
    else:
        env.pop("BRIDGE_ZLE_PASTE", None)
    os.execvpe(shell, [shell, "-l"], env)

os.close(slave)

def cleanup(_sig=None, _frame=None):
    try:
        os.killpg(pid, signal.SIGHUP)
    except OSError:
        pass
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        pass
    sys.exit(0)

signal.signal(signal.SIGTERM, cleanup)
signal.signal(signal.SIGHUP, cleanup)

stdin_buf = b""
stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()

while True:
    try:
        rlist, _, _ = select.select([master, stdin_fd], [], [], 0.25)
    except InterruptedError:
        continue
    except OSError:
        break

    if master in rlist:
        try:
            data = os.read(master, 8192)
            if not data:
                break
            os.write(stdout_fd, data)
        except OSError as e:
            if e.errno == errno.EIO:
                break
            break

    if stdin_fd in rlist:
        try:
            chunk = os.read(stdin_fd, 8192)
            if not chunk:
                break
            stdin_buf += chunk
            while b"\\n" in stdin_buf:
                line, stdin_buf = stdin_buf.split(b"\\n", 1)
                if not line.strip():
                    continue
                try:
                    msg = json.loads(line.decode("utf-8"))
                    t = msg.get("t")
                    if t == "i":
                        raw = base64.b64decode(msg.get("d", ""))
                        if raw:
                            os.write(master, raw)
                    elif t == "r":
                        c = max(20, min(400, int(msg.get("c", 80))))
                        r = max(5, min(200, int(msg.get("r", 24))))
                        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
                        try:
                            os.killpg(pid, signal.SIGWINCH)
                        except OSError:
                            pass
                except Exception:
                    pass
        except OSError:
            break

    try:
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            break
    except ChildProcessError:
        break

try:
    os.close(master)
except OSError:
    pass
`;

export interface TerminalEvent {
  type: "output" | "exit";
  data?: string;
  code?: number | null;
}

export interface TerminalSessionInfo {
  id: string;
  cwd: string;
  alive: boolean;
  createdAt: string;
  lastActiveAt: number;
}

interface TerminalSession {
  id: string;
  cwd: string;
  proc: ChildProcess;
  alive: boolean;
  createdAt: string;
  lastActiveAt: number;
  buffer: string;
  listeners: Set<(ev: TerminalEvent) => void>;
}

const MAX_BUFFER_CHARS = 65_536;
// Limits come from settings (Settings, Terminal) and are read each time they are checked
const maxSessions = () => getSettings().terminal.maxSessions;
const idleTtlMs = () => getSettings().terminal.idleMinutes * 60_000;
const DEAD_RETAIN_MS = 60_000;

// zsh startup shim: loads the user's own startup files unchanged, then only adds a paste highlight
// (zle_highlight is an array, so it cannot be passed through the environment directly).
const ZSH_SHIM_FILES: Record<string, string> = {
  ".zshenv": `_bridge_shim_dir=$ZDOTDIR
ZDOTDIR=\${BRIDGE_USER_ZDOTDIR:-$HOME}
[[ -f $ZDOTDIR/.zshenv ]] && source $ZDOTDIR/.zshenv
BRIDGE_USER_ZDOTDIR=$ZDOTDIR
ZDOTDIR=$_bridge_shim_dir
`,
  ".zprofile": `ZDOTDIR=$BRIDGE_USER_ZDOTDIR
[[ -f $ZDOTDIR/.zprofile ]] && source $ZDOTDIR/.zprofile
ZDOTDIR=$_bridge_shim_dir
`,
  ".zshrc": `ZDOTDIR=$BRIDGE_USER_ZDOTDIR
# /etc/zshrc derived HISTFILE from the shim dir before this file ran
[[ $HISTFILE == $_bridge_shim_dir/.zsh_history ]] && HISTFILE=$ZDOTDIR/.zsh_history
[[ -f $ZDOTDIR/.zshrc ]] && source $ZDOTDIR/.zshrc
if [[ -n $BRIDGE_ZLE_PASTE && -z \${(M)zle_highlight:#paste:*} ]]; then
  zle_highlight+=("paste:$BRIDGE_ZLE_PASTE")
fi
unset _bridge_shim_dir BRIDGE_USER_ZDOTDIR BRIDGE_ZLE_PASTE
`,
};

const ZLE_PASTE_ATTR = String.raw`(?:(?:fg|bg)=(?:#[0-9a-fA-F]{6}|\d{1,3})|underline|bold|standout|none)`;
const ZLE_PASTE_PATTERN = new RegExp(`^${ZLE_PASTE_ATTR}(?:,${ZLE_PASTE_ATTR})*$`);

export function normalizeZlePaste(value: unknown): string | null {
  return typeof value === "string" && ZLE_PASTE_PATTERN.test(value) ? value : null;
}

function ensureZshShim(): string | null {
  try {
    const dir = path.join(os.tmpdir(), `bridge-zsh-shim-${process.getuid?.() ?? "u"}`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const [name, body] of Object.entries(ZSH_SHIM_FILES)) {
      const file = path.join(dir, name);
      if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== body) fs.writeFileSync(file, body, { mode: 0o600 });
    }
    return dir;
  } catch {
    return null;
  }
}

function resolvePythonBin(): string {
  for (const candidate of ["/usr/bin/python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3"]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "python3";
}

export class TerminalManager {
  private sessions = new Map<string, TerminalSession>();
  private sweepTimer: ReturnType<typeof setInterval>;

  constructor() {
    this.sweepTimer = setInterval(() => this.sweepIdle(), 5 * 60_000);
    this.sweepTimer.unref?.();
  }

  private sweepIdle(): void {
    const now = Date.now();
    for (const [id, s] of this.sessions.entries()) {
      if (!s.alive) {
        if (now - s.lastActiveAt > DEAD_RETAIN_MS) {
          s.buffer = "";
          s.listeners.clear();
          this.sessions.delete(id);
        }
        continue;
      }
      if (s.listeners.size === 0 && now - s.lastActiveAt > idleTtlMs()) {
        this.kill(id);
      }
    }
  }

  createOrGet(cwd: string, cols = 80, rows = 24, forceNew = false, zlePaste: string | null = null): TerminalSessionInfo {
    const safeCwd = fs.existsSync(cwd) ? cwd : os.homedir();
    const safeCols = Number.isFinite(cols) ? Math.max(20, Math.min(400, Math.round(cols))) : 80;
    const safeRows = Number.isFinite(rows) ? Math.max(5, Math.min(200, Math.round(rows))) : 24;

    if (!forceNew) {
      for (const s of this.sessions.values()) {
        if (s.alive && s.cwd === safeCwd) {
          s.lastActiveAt = Date.now();
          this.resize(s.id, safeCols, safeRows);
          return this.toInfo(s);
        }
      }
    }

    // Evict dead sessions or oldest session if at limit
    for (const [id, s] of this.sessions.entries()) {
      if (!s.alive) this.sessions.delete(id);
    }
    if (this.sessions.size >= maxSessions()) {
      let oldest: TerminalSession | null = null;
      for (const s of this.sessions.values()) {
        if (!oldest || s.lastActiveAt < oldest.lastActiveAt) oldest = s;
      }
      if (oldest) this.kill(oldest.id);
    }

    const id = crypto.randomUUID();
    const pythonBin = resolvePythonBin();
    const cleanEnv = { ...process.env };
    delete cleanEnv.ANTHROPIC_API_KEY;
    delete cleanEnv.BRIDGE_ZDOTDIR_SHIM;
    delete cleanEnv.BRIDGE_ZLE_PASTE;
    const paste = normalizeZlePaste(zlePaste);
    const shimDir = paste ? ensureZshShim() : null;
    if (paste && shimDir) {
      cleanEnv.BRIDGE_ZDOTDIR_SHIM = shimDir;
      cleanEnv.BRIDGE_ZLE_PASTE = paste;
    }

    const proc = spawn(pythonBin, ["-u", "-c", PYTHON_PTY_BRIDGE, safeCwd, String(safeCols), String(safeRows)], {
      cwd: safeCwd,
      env: cleanEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    // Prevent unhandled EPIPE error on stdin if python exits while a write/resize is in flight
    proc.stdin?.on("error", () => {
      // handled via proc close event
    });

    const session: TerminalSession = {
      id,
      cwd: safeCwd,
      proc,
      alive: true,
      createdAt: new Date().toISOString(),
      lastActiveAt: Date.now(),
      buffer: "",
      listeners: new Set(),
    };

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    const emitText = (text: string) => {
      if (!text) return;
      session.lastActiveAt = Date.now();
      session.buffer += text;
      if (session.buffer.length > MAX_BUFFER_CHARS) {
        session.buffer = session.buffer.slice(session.buffer.length - MAX_BUFFER_CHARS);
      }
      for (const fn of session.listeners) {
        try {
          fn({ type: "output", data: text });
        } catch {
          // ignore listener error
        }
      }
    };

    proc.stdout?.on("data", (chunk: Buffer) => emitText(stdoutDecoder.write(chunk)));
    proc.stderr?.on("data", (chunk: Buffer) => emitText(stderrDecoder.write(chunk)));
    proc.on("close", (code) => {
      emitText(stdoutDecoder.end());
      emitText(stderrDecoder.end());
      session.alive = false;
      session.lastActiveAt = Date.now();
      for (const fn of session.listeners) {
        try {
          fn({ type: "exit", code });
        } catch {
          // ignore
        }
      }
      session.listeners.clear();
      const cleanupTimer = setTimeout(() => {
        if (!session.alive && this.sessions.get(id) === session) {
          session.buffer = "";
          this.sessions.delete(id);
        }
      }, DEAD_RETAIN_MS);
      cleanupTimer.unref?.();
    });
    proc.on("error", (err) => {
      session.alive = false;
      emitText(`\r\n[터미널 실행 오류: ${err.message}]\r\n`);
    });

    this.sessions.set(id, session);
    return this.toInfo(session);
  }

  get(id: string): TerminalSession | undefined {
    return this.sessions.get(id);
  }

  getScrollback(id: string): string {
    return this.sessions.get(id)?.buffer ?? "";
  }

  write(id: string, data: string): boolean {
    const s = this.sessions.get(id);
    if (!s || !s.alive || !s.proc.stdin?.writable || s.proc.stdin.destroyed) return false;
    s.lastActiveAt = Date.now();
    const payload = JSON.stringify({ t: "i", d: Buffer.from(data, "utf8").toString("base64") }) + "\n";
    try {
      s.proc.stdin.write(payload);
      return true;
    } catch {
      return false;
    }
  }

  resize(id: string, cols: number, rows: number): boolean {
    const s = this.sessions.get(id);
    if (!s || !s.alive || !s.proc.stdin?.writable || s.proc.stdin.destroyed) return false;
    const safeCols = Number.isFinite(cols) ? Math.max(20, Math.min(400, Math.round(cols))) : 80;
    const safeRows = Number.isFinite(rows) ? Math.max(5, Math.min(200, Math.round(rows))) : 24;
    s.lastActiveAt = Date.now();
    const payload = JSON.stringify({ t: "r", c: safeCols, r: safeRows }) + "\n";
    try {
      s.proc.stdin.write(payload);
      return true;
    } catch {
      return false;
    }
  }

  subscribe(id: string, listener: (ev: TerminalEvent) => void): () => void {
    const s = this.sessions.get(id);
    if (!s) return () => {};
    s.listeners.add(listener);
    return () => {
      s.listeners.delete(listener);
    };
  }

  kill(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    s.alive = false;
    s.buffer = "";
    s.listeners.clear();
    try {
      s.proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    this.sessions.delete(id);
    return true;
  }

  disposeAll(): void {
    clearInterval(this.sweepTimer);
    for (const id of Array.from(this.sessions.keys())) {
      this.kill(id);
    }
  }

  private toInfo(s: TerminalSession): TerminalSessionInfo {
    return {
      id: s.id,
      cwd: s.cwd,
      alive: s.alive,
      createdAt: s.createdAt,
      lastActiveAt: s.lastActiveAt,
    };
  }
}
