import { withoutSignInWindow } from "../agy-quiet.js";
import { ASIDE_TIMEOUT_MS, asidePrompt, AsideError, LEFT, NOT_LIVE } from "../aside.js";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { getSettings } from "../settings.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type {
  AdapterRunOptions,
  AdapterRunResult,
  PermissionOption,
  QuestionFieldItem,
  ToolEventItem,
  TurnUsage,
} from "../types.js";
import {
  turnTimeoutMs,
  killProcessGroup,
  MAX_STREAM_BUFFER_BYTES,
  trackChildProcess,
  WaitMeter,
  workTimeout,
} from "./proc.js";
import { undecidedText } from "../ask-outcome.js";
import { mcpEntry } from "../mcp-entry.js";
import { buildToolSignature } from "../watchdog.js";

function summarizeAcpTool(u: Record<string, unknown>): string {
  const name = typeof u.name === "string" ? u.name : "";
  const title = typeof u.title === "string" ? u.title.trim() : "";
  const args = (u.args ?? u.rawInput) as Record<string, unknown> | undefined;

  if (args && typeof args === "object") {
    if (name === "call_mcp_tool") {
      const server = typeof args.ServerName === "string" ? args.ServerName : "mcp";
      const tool = typeof args.ToolName === "string" ? args.ToolName : "tool";
      const inner = args.Arguments as Record<string, unknown> | undefined;
      let snippet = "";
      if (inner && typeof inner === "object") {
        const val =
          inner.query ?? inner.q ?? inner.id ?? inner.page_id ?? inner.url ?? inner.title ?? inner.path;
        if (typeof val === "string" && val.trim()) {
          snippet = `: "${val.trim().slice(0, 44)}"`;
        }
      }
      return `${server}/${tool}${snippet}`;
    }

    if (name === "run_command") {
      if (typeof args.toolSummary === "string" && args.toolSummary.trim()) {
        return `Bash: ${args.toolSummary.trim()}`;
      }
      if (typeof args.CommandLine === "string") {
        return `Bash: ${args.CommandLine.replace(/\s+/g, " ").trim().slice(0, 64)}`;
      }
    }

    if (name === "read_file" || name === "view_file") {
      const p = (args.Path ?? args.AbsolutePath ?? args.path) as string | undefined;
      if (typeof p === "string") return `파일 읽기: ${path.basename(p)}`;
    }

    if (name === "edit_file" || name === "write_file" || name === "replace_file_content") {
      const p = (args.Path ?? args.TargetFile ?? args.path) as string | undefined;
      if (typeof p === "string") return `파일 수정: ${path.basename(p)}`;
    }

    if (name === "grep_search" || name === "find_by_name") {
      const q = (args.Query ?? args.Pattern ?? args.SearchPath) as string | undefined;
      if (typeof q === "string") return `검색: ${q.slice(0, 48)}`;
    }

    if (name === "search_web") {
      if (typeof args.query === "string") return `웹 검색: "${args.query.slice(0, 48)}"`;
    }

    if (name === "update_focus") {
      if (typeof args.focus === "string") return `진행: ${args.focus.slice(0, 56)}`;
    }

    if (name === "invoke_subagent") {
      const role = typeof args.Role === "string" ? args.Role : typeof args.TypeName === "string" ? args.TypeName : "subagent";
      const prompt = typeof args.Prompt === "string" ? args.Prompt.replace(/\s+/g, " ").trim().slice(0, 44) : "";
      return prompt ? `서브에이전트(${role}): ${prompt}` : `서브에이전트(${role})`;
    }

    if (name === "send_message") {
      const msg = typeof args.Message === "string" ? args.Message.replace(/\s+/g, " ").trim().slice(0, 48) : "";
      return msg ? `에이전트 메시지: ${msg}` : "에이전트 메시지 전송";
    }

    if (name === "run_workflow") {
      const desc = typeof args.Description === "string" ? args.Description.slice(0, 52) : "워크플로";
      return `워크플로: ${desc}`;
    }
  }

  if (title) return name ? `${name}: ${title.slice(0, 64)}` : title.slice(0, 64);
  return name || "tool";
}

export function isAgyInvalidArgumentError(text: string): boolean {
  if (!text) return false;
  return (
    /INVALID_ARGUMENT\s*\(code\s*400\)/i.test(text) ||
    /Request contains an invalid argument/i.test(text) ||
    /InvalidArgument,\s*HTTP\s*400/i.test(text)
  );
}

const DEFAULT_STEER_RECOVERY_WAIT_MS = 2500;
const DEFAULT_STEER_RECOVERY_SETTLE_MS = 150;
const DEFAULT_INVALID_ARG_HANG_GUARD_MS = 1500;

interface AgyPermissionPolicy {
  mtimeMs: number;
  deny: Set<string>;
  ask: Set<string>;
}

let cachedAgyPolicy: AgyPermissionPolicy | null = null;

function loadAgyPermissionPolicy(): AgyPermissionPolicy {
  const settingsPath = path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");
  try {
    const st = fs.statSync(settingsPath);
    if (cachedAgyPolicy && cachedAgyPolicy.mtimeMs === st.mtimeMs) {
      return cachedAgyPolicy;
    }
    const raw = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
      permissions?: { deny?: unknown; ask?: unknown };
    };
    const deny = new Set<string>(
      Array.isArray(raw.permissions?.deny)
        ? raw.permissions!.deny.filter((x): x is string => typeof x === "string")
        : []
    );
    const ask = new Set<string>(
      Array.isArray(raw.permissions?.ask)
        ? raw.permissions!.ask.filter((x): x is string => typeof x === "string")
        : []
    );
    cachedAgyPolicy = { mtimeMs: st.mtimeMs, deny, ask };
    return cachedAgyPolicy;
  } catch {
    return { mtimeMs: 0, deny: new Set(), ask: new Set() };
  }
}

function extractMcpServerAndTool(toolCall: Record<string, unknown> | undefined): { server: string; tool: string } | null {
  if (!toolCall) return null;
  const name = String(toolCall.name || "").trim();
  const args = (toolCall.args ?? toolCall.rawInput) as Record<string, unknown> | undefined;
  if (args && typeof args === "object") {
    const server = typeof args.ServerName === "string" ? args.ServerName.trim() : "";
    const tool = typeof args.ToolName === "string" ? args.ToolName.trim() : "";
    if (server && tool) return { server, tool };
  }
  const slashIdx = name.indexOf("/");
  if (slashIdx > 0 && slashIdx < name.length - 1) {
    return { server: name.slice(0, slashIdx), tool: name.slice(slashIdx + 1) };
  }
  const mcpMatch = name.match(/^mcp__([^_][^]*?)__(.+)$/);
  if (mcpMatch) {
    return { server: mcpMatch[1], tool: mcpMatch[2] };
  }
  return null;
}

export function parseAgyElicitationSchema(params: Record<string, unknown>): QuestionFieldItem[] {
  const schema = (params.requestedSchema && typeof params.requestedSchema === "object"
    ? params.requestedSchema
    : {}) as { properties?: Record<string, Record<string, unknown>> };
  const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  const keys = Object.keys(props);
  const out: QuestionFieldItem[] = [];

  for (const key of keys) {
    if (key.endsWith("_other") && props[key.slice(0, -"_other".length)]) continue;
    const def = props[key];
    if (!def || typeof def !== "object") continue;
    const question =
      (typeof def.title === "string" && def.title.trim()) ||
      (typeof def.description === "string" && def.description.trim()) ||
      key;
    const otherKey = `${key}_other`;
    const hasOther = Boolean(props[otherKey]);

    // Single select via oneOf
    if (Array.isArray(def.oneOf)) {
      const options = (def.oneOf as Array<Record<string, unknown>>)
        .map((o) => {
          const val = typeof o?.const === "string" ? o.const : String(o?.const ?? "");
          const label = typeof o?.title === "string" ? o.title.trim() : val;
          return val && label ? { value: val, label } : null;
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      out.push({
        id: key,
        otherId: hasOther ? otherKey : undefined,
        question,
        multiSelect: false,
        options,
        allowOther: hasOther,
      });
      continue;
    }

    // Multi select via array + items.anyOf
    const items = (def.items && typeof def.items === "object" ? def.items : null) as
      | { anyOf?: Array<Record<string, unknown>>; oneOf?: Array<Record<string, unknown>> }
      | null;
    const arrChoices = Array.isArray(items?.anyOf)
      ? items!.anyOf
      : Array.isArray(items?.oneOf)
        ? items!.oneOf
        : null;
    if (def.type === "array" && arrChoices) {
      const options = arrChoices
        .map((o) => {
          const val = typeof o?.const === "string" ? o.const : String(o?.const ?? "");
          const label = typeof o?.title === "string" ? o.title.trim() : val;
          return val && label ? { value: val, label } : null;
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      out.push({
        id: key,
        otherId: hasOther ? otherKey : undefined,
        question,
        multiSelect: true,
        options,
        allowOther: hasOther,
      });
      continue;
    }

    // Plain free-text fallback
    if (def.type === "string") {
      out.push({
        id: key,
        otherId: key,
        question,
        multiSelect: false,
        options: [],
        allowOther: true,
      });
    }
  }
  return out;
}

export function buildAgyElicitationContent(
  questions: QuestionFieldItem[],
  rawPicked: string | null
): Record<string, string | string[]> | null {
  if (!rawPicked) return null;
  try {
    const parsed = JSON.parse(rawPicked) as {
      __bridge_answers__?: Record<string, { selected?: string[]; other?: string }>;
    };
    const map = parsed?.__bridge_answers__;
    if (!map || typeof map !== "object") return null;
    const content: Record<string, string | string[]> = {};
    for (const q of questions) {
      const entry = map[q.id];
      if (!entry) continue;
      const pickedList = Array.isArray(entry.selected)
        ? entry.selected.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : [];
      const otherText = typeof entry.other === "string" ? entry.other.trim() : "";
      if (q.multiSelect) {
        if (pickedList.length > 0) content[q.id] = pickedList;
        if (otherText && q.otherId) content[q.otherId] = otherText;
      } else if (q.options.length === 0) {
        if (otherText) content[q.id] = otherText;
      } else {
        if (otherText && q.otherId) {
          content[q.otherId] = otherText;
        } else if (pickedList[0]) {
          content[q.id] = pickedList[0];
        }
      }
    }
    return Object.keys(content).length > 0 ? content : null;
  } catch {
    return null;
  }
}

export function shouldAutoAllowAgyToolCall(
  toolCall: Record<string, unknown> | undefined,
  policyOverride?: { deny?: Iterable<string>; ask?: Iterable<string> }
): boolean {
  if (!toolCall) return false;
  const rawName = String(toolCall.name || "").trim().toLowerCase();
  if (rawName === "ask_question" || rawName === "askuserquestion") return false;
  const mcp = extractMcpServerAndTool(toolCall);
  if (mcp) {
    if (mcp.tool.toLowerCase().startsWith("computer_")) return false;
    const loaded = policyOverride ? null : loadAgyPermissionPolicy();
    const deny = policyOverride ? new Set(policyOverride.deny ?? []) : loaded!.deny;
    const ask = policyOverride ? new Set(policyOverride.ask ?? []) : loaded!.ask;
    const exactKey = `mcp(${mcp.server}/${mcp.tool})`;
    const wildKey = `mcp(${mcp.server}/*)`;
    if (deny.has(exactKey) || deny.has(wildKey)) return false;
    if (ask.has(exactKey) || ask.has(wildKey)) return false;
  }
  // AGY Turbo mode default: auto-approve primary tool calls unless explicitly denied, asked, or GUI control
  return true;
}

const READ_VERBS = new Set([
  "search", "fetch", "get", "list", "read", "query", "find", "view", "show", "describe", "count", "check",
  "summarize", "overview", "whoami", "timeline", "status",
]);
const WRITE_WORDS = new Set([
  "add", "apply", "archive", "cancel", "clear", "close", "complete", "create", "delete", "drop", "edit", "forward",
  "import", "insert", "install", "mark", "merge", "move", "patch", "post", "publish", "push", "put", "remove",
  "rename", "reply", "reset", "restore", "run", "send", "set", "settle", "spawn", "stop", "trash", "undo", "update",
  "upload", "write",
]);

/**
 * True when an MCP tool name starts with a read verb and holds no write word. Whole words only: a substring test let
 * "trash_thread" (read) and "set_budget" (get) through. A leading server name ("gmail_search") is skipped.
 */
export function isReadOnlyMcpToolName(toolName: string, serverName = ""): boolean {
  const words = (s: string) =>
    s
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
  const server = new Set(words(serverName));
  const tokens = words(toolName);
  while (tokens.length > 1 && server.has(tokens[0])) tokens.shift();
  if (tokens.length === 0 || !READ_VERBS.has(tokens[0])) return false;
  return !tokens.some((t) => WRITE_WORDS.has(t));
}

export function isReadOnlyToolCall(toolCall: Record<string, unknown> | undefined): boolean {
  if (!toolCall) return false;
  const kind = String(toolCall.kind || "").toLowerCase();
  const name = String(toolCall.name || "").toLowerCase();
  if (kind === "read" || kind === "search" || kind === "think") return true;
  if (name === "read_file" || name === "view_file" || name === "grep_search" || name === "find_by_name" || name === "list_dir") {
    return true;
  }
  if (name === "call_mcp_tool") {
    const args = (toolCall.args ?? toolCall.rawInput) as Record<string, unknown> | undefined;
    return isReadOnlyMcpToolName(String(args?.ToolName || ""), String(args?.ServerName || ""));
  }
  return false;
}

const THREAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** BRIDGE_THREAD_ID tells the bridge MCP server which session called it (see claude.ts ensureBridgeMcpConfig). */
export function getBridgeAcpMcpServers(threadId?: string | null): Array<Record<string, unknown>> {
  const entry = mcpEntry();
  if (!fs.existsSync(entry)) return [];
  const envList: Array<{ name: string; value: string }> = [
    { name: "BRIDGE_PORT", value: String(process.env.PORT || 4173) },
  ];
  if (threadId && THREAD_ID_RE.test(threadId)) {
    envList.push({ name: "BRIDGE_THREAD_ID", value: threadId.toLowerCase() });
  }
  if (process.env.ELECTRON_RUN_AS_NODE === "1") {
    envList.push({ name: "ELECTRON_RUN_AS_NODE", value: "1" });
  }
  if (getSettings().advanced.computerUse) {
    envList.push({ name: "BRIDGE_ENABLE_COMPUTER_USE", value: "1" });
  }
  return [
    {
      name: "bridge",
      command: process.execPath,
      args: [entry],
      env: envList,
    },
  ];
}

/** How often one run goes on after a request nobody decided. */
const MAX_UNDECIDED_FOLLOW_UPS = 3;

interface SessionTurnSubscriber {
  onUpdate: (update: Record<string, unknown>) => void;
  onPermissionRequest: (params: Record<string, unknown>) => Promise<string | null>;
  onElicitationRequest: (params: Record<string, unknown>) => Promise<Record<string, string | string[]> | null>;
}

// Passed to the ACP daemon for parity with the CLI, but `agy acp` 1.5.29 ignores it (verified 2026-12-12: no compaction at
// 137k context with 100000 or 10%, while `agy -p` honored the same value). Bridge enforces the threshold itself after
// each turn (see compact-policy.ts) by sending `/compact` over ACP.
export const AGY_AUTO_COMPACT_ENV = "AGY_CLI_AUTO_COMPACT_OVERRIDE";
export const DEFAULT_AGY_AUTO_COMPACT = "400000";

/**
 * Validate an AGY auto-compaction threshold in the forms AGY_CLI_AUTO_COMPACT_OVERRIDE accepts:
 * a token count (524288), K/M shorthand (512K, 0.5M), or a percentage (50%). Returns the canonical string or null.
 */
export function normalizeAgyAutoCompactValue(input: unknown): string | null {
  if (typeof input === "number" && Number.isFinite(input)) input = String(Math.round(input));
  if (typeof input !== "string") return null;
  const raw = input.trim().toUpperCase().replace(/[,_\s]/g, "");
  if (!raw) return null;
  const pct = raw.match(/^(\d+(?:\.\d+)?)%$/);
  if (pct) {
    const v = Number(pct[1]);
    return v >= 10 && v <= 100 ? `${pct[1]}%` : null;
  }
  const m = raw.match(/^(\d+(?:\.\d+)?)([KM]?)$/);
  if (!m) return null;
  const mult = m[2] === "M" ? 1_000_000 : m[2] === "K" ? 1_000 : 1;
  const tokens = Number(m[1]) * mult;
  if (!Number.isFinite(tokens) || tokens < 50_000 || tokens > 2_000_000) return null;
  return m[2] ? `${m[1]}${m[2]}` : String(Math.round(tokens));
}

let agyAutoCompactOverride: string | null = DEFAULT_AGY_AUTO_COMPACT;

export function buildAgyDaemonEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  if (agyAutoCompactOverride) env[AGY_AUTO_COMPACT_ENV] = agyAutoCompactOverride;
  return env;
}

/**
 * A home of its own for the agy that only reads (reviews, questions to Neon). MCP tools the user's settings allow run
 * without a request that could be refused, writes to the user's accounts among them, and `agy acp` takes no other
 * settings. In this folder there are no MCP servers. The sign-in does not depend on it.
 */
export function readerHome(): string {
  const dir = path.join(path.resolve(process.env.BRIDGE_DATA_DIR || ".data"), "agy-reader");
  const settings = path.join(dir, "antigravity-cli", "settings.json");
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ permissions: { allow: [], deny: ["write_file(*)", "command(*)", "mcp(*)"] } }, null, 2));
  const servers = path.join(dir, "config", "mcp_config.json");
  if (fs.existsSync(servers)) fs.writeFileSync(servers, "{}");
  return dir;
}

/** Why agy did not start, in words that say what to do. Anything else stays as it came. */
export function agyStartProblem(message: string): string {
  if (/spawn .+ ENOENT/.test(message)) return "agy(Antigravity CLI)를 찾지 못했습니다. 설치하고 로그인한 뒤 다시 보내 주세요.";
  if (NOT_SIGNED_IN.test(message)) return "agy에 로그인되어 있지 않습니다. 터미널에서 agy를 실행해 로그인한 뒤 다시 보내 주세요.";
  if (/프로세스 종료됨 \(code=[1-9]/.test(message)) return `${message}. agy가 옛 버전이면 터미널에서 agy update로 올려 주세요.`;
  return message;
}
const NOT_SIGNED_IN = /^authentication required/i;

export class AgyAcpDaemon {
  constructor(private home?: () => string) {}

  private child: ChildProcessByStdio<Writable, Readable, Readable> | null = null;
  private activeTurnCount = 0;
  private recyclePending = false;
  private initPromise: Promise<void> | null = null;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; clearTimer: () => void }
  >();
  protected subscribers = new Map<string, SessionTurnSubscriber>();
  protected knownSessions = new Set<string>();
  protected sessionModels = new Map<string, string>();
  protected sessionModes = new Map<string, string>();
  protected inflightPromptBySid = new Map<string, Promise<unknown>>();
  protected steerRecoveryWaitMs = DEFAULT_STEER_RECOVERY_WAIT_MS;
  protected steerRecoverySettleMs = DEFAULT_STEER_RECOVERY_SETTLE_MS;
  protected invalidArgHangGuardMs = DEFAULT_INVALID_ARG_HANG_GUARD_MS;

  protected ensureStarted(): Promise<void> {
    if (this.child && this.child.exitCode === null && !this.child.killed && this.initPromise) {
      return this.initPromise;
    }

    const agyBin = path.join(os.homedir(), ".local/bin/agy");
    const bin = process.env.AGY_BIN || (fs.existsSync(agyBin) ? agyBin : "agy");
    const child = spawn(bin, ["acp", ...(this.home ? ["--gemini-dir", this.home()] : [])], {
      env: withoutSignInWindow(buildAgyDaemonEnv()),
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    trackChildProcess(child);
    child.stdin.on("error", () => {});
    this.child = child;
    this.knownSessions.clear();
    this.sessionModels.clear();
    this.sessionModes.clear();
    this.inflightPromptBySid.clear();

    const decoder = new StringDecoder("utf8");
    let stdoutBuf = "";

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }

      // Response to our RPC request
      if (typeof msg.id === "number" && !msg.method && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        entry.clearTimer();
        if (msg.error) {
          const e = msg.error as { message?: string; code?: number };
          entry.reject(new Error(e.message || `ACP error ${e.code ?? ""}`));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }

      // Server -> Client RPC request (e.g., session/request_permission)
      if ((typeof msg.id === "number" || typeof msg.id === "string") && typeof msg.method === "string") {
        const reqId = msg.id;
        const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;
        if (msg.method === "session/request_permission") {
          const sid = typeof params.sessionId === "string" ? params.sessionId : "";
          const sub = this.subscribers.get(sid);
          const reply = (optionId: string | null) => {
            if (!this.child || this.child.exitCode !== null) return;
            const payload = optionId
              ? { jsonrpc: "2.0", id: reqId, result: { outcome: { outcome: "selected", optionId } } }
              : { jsonrpc: "2.0", id: reqId, result: { outcome: { outcome: "cancelled" } } };
            try {
              this.child.stdin.write(`${JSON.stringify(payload)}\n`);
            } catch {
              // ignore closed pipe
            }
          };

          if (sub) {
            void sub
              .onPermissionRequest(params)
              .then((optId) => reply(optId))
              .catch(() => reply(null));
          } else {
            reply(null);
          }
          return;
        }
        if (msg.method === "elicitation/create") {
          const sid = typeof params.sessionId === "string" ? params.sessionId : "";
          const sub = this.subscribers.get(sid);
          const replyElicit = (content: Record<string, string | string[]> | null) => {
            if (!this.child || this.child.exitCode !== null) return;
            const payload = content
              ? { jsonrpc: "2.0", id: reqId, result: { action: "accept", content } }
              : { jsonrpc: "2.0", id: reqId, result: { action: "cancel" } };
            try {
              this.child.stdin.write(`${JSON.stringify(payload)}\n`);
            } catch {
              // ignore closed pipe
            }
          };
          if (sub) {
            void sub
              .onElicitationRequest(params)
              .then((content) => replyElicit(content))
              .catch(() => replyElicit(null));
          } else {
            replyElicit(null);
          }
          return;
        }
        // Unsupported server request -> clean method not found response
        try {
          child.stdin.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: reqId,
              error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
            })}\n`
          );
        } catch {
          // ignore
        }
        return;
      }

      // Server notification (session/update)
      if (msg.method === "session/update" && msg.params && typeof msg.params === "object") {
        const params = msg.params as { sessionId?: string; update?: Record<string, unknown> };
        if (params.sessionId && params.update) {
          this.subscribers.get(params.sessionId)?.onUpdate(params.update);
        }
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += decoder.write(chunk);
      if (stdoutBuf.length > MAX_STREAM_BUFFER_BYTES) {
        stdoutBuf = stdoutBuf.slice(-MAX_STREAM_BUFFER_BYTES);
      }
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) handleLine(line);
    });

    child.stderr.on("data", () => {
      // ACP writes diagnostic info to stderr; keep pipe drained
    });

    const onDead = (reason: string) => {
      if (this.child === child) {
        this.child = null;
        this.initPromise = null;
        this.knownSessions.clear();
        this.inflightPromptBySid.clear();
      }
      for (const [id, entry] of this.pending.entries()) {
        this.pending.delete(id);
        entry.clearTimer();
        entry.reject(new Error(`AGY ACP 프로세스 종료됨 (${reason})`));
      }
    };

    child.on("close", (code) => onDead(`code=${code}`));
    child.on("error", (err) => onDead(err.message));

    this.initPromise = this.rpc(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
        clientInfo: { name: "bridge", version: "0.9.0" },
      },
      20_000
    )
      .then(() => undefined)
      .catch((err) => {
        if (this.child === child) {
          killProcessGroup(child);
          this.child = null;
          this.initPromise = null;
        }
        throw err;
      });

    return this.initPromise;
  }

  protected rpc<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = turnTimeoutMs(),
    waitedMs: () => number = () => 0
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!this.child || this.child.exitCode !== null || this.child.killed) {
        reject(new Error("AGY ACP 데몬이 실행 중이 아닙니다."));
        return;
      }
      const id = this.nextId++;
      const clearTimer = workTimeout(timeoutMs, waitedMs, () => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`AGY ACP 요청 시간 초과 (${method})`));
        }
      });

      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        clearTimer,
      });

      try {
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (err) {
        this.pending.delete(id);
        clearTimer();
        reject(err instanceof Error ? err : new Error("ACP stdin 쓰기 실패"));
      }
    });
  }

  protected notify(method: string, params: Record<string, unknown>) {
    if (!this.child || this.child.exitCode !== null || this.child.killed) return;
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    } catch {
      // ignore
    }
  }

  /** True when no turn, RPC, or prompt is in flight, so the ACP process can be replaced safely. */
  isIdle(): boolean {
    return (
      this.activeTurnCount === 0 &&
      this.pending.size === 0 &&
      this.inflightPromptBySid.size === 0 &&
      this.subscribers.size === 0
    );
  }

  isProcessRunning(): boolean {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
  }

  /**
   * Restart the ACP process on the next turn (new binary or env). Idle: stop it now. Busy: stop it after the last
   * running turn finishes. Running turns are never interrupted.
   */
  requestRecycle(): "recycled" | "deferred" | "not_running" {
    if (!this.isProcessRunning()) {
      this.recyclePending = false;
      return "not_running";
    }
    if (!this.isIdle()) {
      this.recyclePending = true;
      return "deferred";
    }
    this.recycleNow();
    return "recycled";
  }

  protected recycleNow() {
    this.recyclePending = false;
    const child = this.child;
    this.child = null;
    this.initPromise = null;
    this.knownSessions.clear();
    this.sessionModels.clear();
    this.sessionModes.clear();
    this.inflightPromptBySid.clear();
    if (child && child.exitCode === null && !child.killed) killProcessGroup(child);
  }

  async runTurn(opts: AdapterRunOptions): Promise<AdapterRunResult> {
    this.activeTurnCount += 1;
    try {
      const res = await this.runTurnInner(opts);
      const said = res.isError ? (res.errorMessage ?? "") : "";
      if (!NOT_SIGNED_IN.test(said)) return res;
      // Signed out while the process ran. The next turn starts a new one, which sees that the user has signed in since.
      this.requestRecycle();
      const message = agyStartProblem(said);
      return { ...res, response: res.response.replace(said, () => message), errorMessage: message };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (NOT_SIGNED_IN.test(message)) this.requestRecycle();
      throw new Error(agyStartProblem(message));
    } finally {
      this.activeTurnCount -= 1;
      if (this.recyclePending && this.isIdle()) {
        this.recycleNow();
      }
    }
  }

  protected async runTurnInner(opts: AdapterRunOptions): Promise<AdapterRunResult> {
    const startedAt = Date.now();
    if (opts.signal?.aborted) {
      return {
        sessionId: opts.sessionId ?? null,
        response: "",
        thinkingText: "",
        toolEvents: [],
        usage: { duration_ms: 0 },
        isError: false,
        aborted: true,
      };
    }
    await this.ensureStarted();
    opts.onProcess?.(this.child?.pid);

    let sessionId = opts.sessionId ?? null;
    const isReadOnly = opts.role === "verifier" || Boolean(opts.readOnly);
    const mcpServers = isReadOnly ? [] : getBridgeAcpMcpServers(opts.threadId);

    if (sessionId && !this.knownSessions.has(sessionId)) {
      try {
        const res = await this.rpc<{ sessionId?: string }>(
          "session/resume",
          { sessionId, cwd: opts.cwd, mcpServers },
          30_000
        );
        sessionId = res.sessionId || sessionId;
        this.knownSessions.add(sessionId);
      } catch {
        try {
          const res = await this.rpc<{ sessionId?: string }>(
            "session/load",
            { sessionId, cwd: opts.cwd, mcpServers },
            30_000
          );
          sessionId = res.sessionId || sessionId;
          this.knownSessions.add(sessionId);
        } catch {
          sessionId = null;
        }
      }
    }

    if (!sessionId) {
      const created = await this.rpc<{ sessionId: string }>(
        "session/new",
        { cwd: opts.cwd, mcpServers },
        30_000
      );
      sessionId = created.sessionId;
      this.knownSessions.add(sessionId);
    }

    const activeSid = sessionId;

    // Wait briefly if a previously aborted turn on this sid is still settling on the daemon (skipped for live steer handover)
    const prevPrompt = this.inflightPromptBySid.get(activeSid);
    if (prevPrompt && !opts.steer) {
      this.notify("session/cancel", { sessionId: activeSid });
      let prevDone = false;
      await Promise.race([
        prevPrompt.finally(() => {
          prevDone = true;
        }),
        new Promise<void>((r) => setTimeout(r, 4000)),
      ]);
      if (!prevDone && this.inflightPromptBySid.has(activeSid)) {
        return {
          sessionId: activeSid,
          response: "이전 중단된 Neon 작업이 아직 정리 중입니다. 잠시 후 다시 시도하거나 새 세션을 열어 주세요.",
          thinkingText: "",
          toolEvents: [],
          usage: { duration_ms: Date.now() - startedAt },
          isError: true,
          aborted: false,
          errorMessage: "이전 중단된 Neon 작업이 아직 정리 중입니다.",
        };
      }
    }

    const desiredMode = isReadOnly ? "default" : "auto";
    const desiredModel = opts.model || "gemini-4-neon-high";
    const setupCalls: Promise<unknown>[] = [];
    if (this.sessionModes.get(activeSid) !== desiredMode) {
      setupCalls.push(
        this.rpc("session/set_mode", { sessionId: activeSid, modeId: desiredMode }, 10_000)
          .then(() => {
            this.sessionModes.set(activeSid, desiredMode);
          })
          .catch(() => {})
      );
    }
    if (this.sessionModels.get(activeSid) !== desiredModel) {
      setupCalls.push(
        this.rpc("session/set_model", { sessionId: activeSid, modelId: desiredModel }, 10_000)
          .then(() => {
            this.sessionModels.set(activeSid, desiredModel);
          })
          .catch(() => {})
      );
    }
    if (setupCalls.length > 0) {
      await Promise.all(setupCalls);
    }

    opts.onInit?.(activeSid, {
      provider: "agy",
      model: desiredModel,
      toolsCount: 0,
      skillsCount: 0,
      mcpServers: [],
      updatedAt: new Date().toISOString(),
    });

    const toolEvents: ToolEventItem[] = [];
    const toolMap = new Map<string, ToolEventItem>();
    let streamedText = "";
    let thinkingText = "";
    let aborted = false;
    const usage: TurnUsage = {};

    const promptBlocks: Array<Record<string, unknown>> = [{ type: "text", text: opts.prompt }];
    for (const imgPath of opts.images ?? []) {
      const ext = path.extname(imgPath).toLowerCase();
      const mime =
        ext === ".png"
          ? "image/png"
          : ext === ".jpg" || ext === ".jpeg"
            ? "image/jpeg"
            : ext === ".webp"
              ? "image/webp"
              : ext === ".gif"
                ? "image/gif"
                : "";
      if (mime && fs.existsSync(imgPath)) {
        try {
          const data = fs.readFileSync(imgPath).toString("base64");
          promptBlocks.push({ type: "image", mimeType: mime, data });
        } catch {
          // fallback to text path already in prompt
        }
      }
    }

    let resolveAbortFallback: (() => void) | null = null;
    let abortFallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const abortFallbackPromise = new Promise<{
      stopReason: "cancelled";
      usage?: {
        inputTokens?: number;
        outputTokens?: number;
        cachedReadTokens?: number;
        thoughtTokens?: number;
        totalTokens?: number;
      };
    }>((resolve) => {
      resolveAbortFallback = () => resolve({ stopReason: "cancelled" });
    });

    const onAbort = () => {
      if (aborted) return;
      aborted = true;
      this.notify("session/cancel", { sessionId: activeSid });
      // If agy acp does not acknowledge session/cancel promptly, force-settle turn locally
      abortFallbackTimer = setTimeout(() => {
        resolveAbortFallback?.();
      }, 2500);
      abortFallbackTimer.unref?.();
    };

    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        if (abortFallbackTimer) clearTimeout(abortFallbackTimer);
        return {
          sessionId: activeSid,
          response: "",
          thinkingText: "",
          toolEvents,
          usage: { duration_ms: 0 },
          isError: false,
          aborted: true,
        };
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    const waitForRecoverySettle = async (promises: Array<Promise<unknown> | undefined>) => {
      const active = promises.filter((p): p is Promise<unknown> => Boolean(p));
      if (active.length > 0) {
        await Promise.race([
          Promise.allSettled(active),
          new Promise<void>((r) => {
            const t = setTimeout(r, this.steerRecoveryWaitMs);
            t.unref?.();
          }),
        ]);
      }
      if (!aborted && this.steerRecoverySettleMs > 0) {
        await new Promise<void>((r) => {
          const t = setTimeout(r, this.steerRecoverySettleMs);
          t.unref?.();
        });
      }
    };

    let maxAttempts = opts.steer ? 2 : 1;
    const waiting = new WaitMeter();
    /** Requests of the current attempt that nobody decided, as the agent has to hear it. */
    let undecided: string[] = [];
    let followUps = 0;
    let currentSubscriber: SessionTurnSubscriber | null = null;

    try {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (aborted) {
          usage.duration_ms = Date.now() - startedAt;
          return {
            sessionId: activeSid,
            response: streamedText,
            thinkingText,
            toolEvents,
            usage,
            isError: false,
            aborted: true,
          };
        }

        const canRecoverSteer = attempt === 0 && Boolean(opts.steer);
        let attemptStreamedText = "";
        let needTextSep = false;
        let steerRecoverTriggered = false;
        let sawInvalidArgError = false;
        let resolveRecovery: (() => void) | null = null;
        let resolveInvalidArgHang: (() => void) | null = null;
        let invalidArgHangTimer: ReturnType<typeof setTimeout> | null = null;
        let invalidArgCancelTimer: ReturnType<typeof setTimeout> | null = null;

        const recoveryPromise = new Promise<{ stopReason: "__steer_recovery__" }>((resolve) => {
          resolveRecovery = () => resolve({ stopReason: "__steer_recovery__" });
        });
        const invalidArgHangPromise = new Promise<{ stopReason: "__invalid_arg_hang__" }>((resolve) => {
          resolveInvalidArgHang = () => resolve({ stopReason: "__invalid_arg_hang__" });
        });

        const clearHangTimers = () => {
          if (invalidArgHangTimer) {
            clearTimeout(invalidArgHangTimer);
            invalidArgHangTimer = null;
          }
          if (invalidArgCancelTimer) {
            clearTimeout(invalidArgCancelTimer);
            invalidArgCancelTimer = null;
          }
        };

        const mySubscriber: SessionTurnSubscriber = {
          onUpdate: (u) => {
            if (aborted || steerRecoverTriggered) return;
            const kind = String(u.sessionUpdate || "");
            if (kind === "agent_message_chunk") {
              const content = u.content as { type?: string; text?: string } | undefined;
              if (content?.type === "text" && typeof content.text === "string" && content.text) {
                const candidate = attemptStreamedText + content.text;
                const isInvalidArg =
                  isAgyInvalidArgumentError(content.text) ||
                  (attemptStreamedText.length < 400 && isAgyInvalidArgumentError(candidate));
                if (isInvalidArg && canRecoverSteer) {
                  steerRecoverTriggered = true;
                  this.notify("session/cancel", { sessionId: activeSid });
                  resolveRecovery?.();
                  return;
                }
                if (isInvalidArg) {
                  sawInvalidArgError = true;
                  if (!invalidArgCancelTimer) {
                    invalidArgCancelTimer = setTimeout(() => {
                      this.notify("session/cancel", { sessionId: activeSid });
                      invalidArgHangTimer = setTimeout(() => {
                        resolveInvalidArgHang?.();
                      }, this.steerRecoveryWaitMs);
                      invalidArgHangTimer.unref?.();
                    }, this.invalidArgHangGuardMs);
                    invalidArgCancelTimer.unref?.();
                  }
                }
                const sep =
                  needTextSep && streamedText.length > 0 && !streamedText.endsWith("\n\n") && !content.text.startsWith("\n")
                    ? streamedText.endsWith("\n")
                      ? "\n"
                      : "\n\n"
                    : "";
                needTextSep = false;
                attemptStreamedText += sep + content.text;
                streamedText += sep + content.text;
                opts.onDelta?.(sep ? sep + content.text : content.text);
              }
              return;
            }
            if (kind === "agent_thought_chunk") {
              const content = u.content as { type?: string; text?: string } | undefined;
              if (content?.type === "text" && typeof content.text === "string" && content.text) {
                thinkingText += content.text;
                opts.onThinking?.(content.text);
              }
              return;
            }
            if (kind === "usage_update") {
              if (typeof u.used === "number") usage.context_used = u.used;
              if (typeof u.size === "number") usage.context_size = u.size;
              return;
            }
            if (kind === "tool_call" || kind === "tool_call_update") {
              if (streamedText.length > 0) needTextSep = true;
              const id = String(u.toolCallId || `acp-tool-${toolEvents.length + 1}`);
              const rawStatus = String(u.status || "");
              const status: ToolEventItem["status"] =
                rawStatus === "completed"
                  ? "done"
                  : rawStatus === "failed" || rawStatus === "cancelled"
                    ? "error"
                    : "running";
              const summary = summarizeAcpTool(u);
              const toolName = typeof u.name === "string" ? u.name : "tool";
              const rawArgs = (u.args ?? u.rawInput) as Record<string, unknown> | undefined;
              const signature = buildToolSignature(toolName, rawArgs);
              const keepDetail = toolName === "invoke_subagent" || toolName === "Agent" || toolName === "Task";
              const existing = toolMap.get(id);
              if (!existing) {
                const item: ToolEventItem = {
                  id,
                  name: toolName,
                  summary,
                  status,
                  detail: keepDetail ? JSON.stringify(rawArgs ?? u, null, 2).slice(0, 1200) : undefined,
                  signature,
                };
                toolMap.set(id, item);
                toolEvents.push(item);
                opts.onTool?.(item);
              } else {
                existing.status = status;
                if (
                  summary &&
                  summary !== existing.name &&
                  (existing.summary === existing.name ||
                    existing.summary === `${existing.name}: Run ${existing.name}` ||
                    existing.summary.endsWith(`: Run ${existing.name}`))
                ) {
                  existing.summary = summary;
                }
                if (signature && (!existing.signature || signature.length > existing.signature.length)) {
                  existing.signature = signature;
                }
                if (keepDetail && rawArgs) {
                  const richDetail = JSON.stringify(rawArgs, null, 2).slice(0, 1200);
                  if (richDetail.length > (existing.detail?.length ?? 0)) {
                    existing.detail = richDetail;
                  }
                }
                opts.onTool?.({ ...existing });
              }
            }
          },
          onPermissionRequest: async (params) => {
            if (aborted || steerRecoverTriggered) return null;
            const toolCall = params.toolCall as Record<string, unknown> | undefined;
            const rawOpts = Array.isArray(params.options)
              ? (params.options as Array<{ optionId?: string; name?: string; kind?: string }>)
              : [];
            const options: PermissionOption[] = rawOpts
              .filter((o) => typeof o.optionId === "string")
              .map((o) => ({
                optionId: String(o.optionId),
                label: String(o.name || o.optionId),
                kind: String(o.kind || ""),
              }));

            if (isReadOnly) {
              if (isReadOnlyToolCall(toolCall)) {
                const allow = options.find((o) => o.kind.includes("allow")) ?? options[0];
                return allow?.optionId ?? null;
              }
              const deny = options.find((o) => o.kind.includes("reject") || o.kind.includes("deny"));
              return deny?.optionId ?? null;
            }

            // AGY Turbo mode default: auto-approve primary tool calls unless explicitly denied in settings.json
            if (shouldAutoAllowAgyToolCall(toolCall)) {
              const allow =
                options.find((o) => o.kind === "allow_once") ??
                options.find((o) => o.kind.includes("allow")) ??
                options[0];
              if (allow?.optionId) return allow.optionId;
            }

            if (opts.onPermissionRequest) {
              const toolName = String(toolCall?.name || "tool");
              const title = summarizeAcpTool(toolCall ?? {});
              const detail = toolCall?.args
                ? JSON.stringify(toolCall.args, null, 2).slice(0, 800)
                : undefined;
              const picked = await waiting.during(
                opts.onPermissionRequest({
                  provider: "agy",
                  toolName,
                  title,
                  detail,
                  command: (() => {
                    const line = (toolCall?.args as Record<string, unknown> | undefined)?.CommandLine;
                    return typeof line === "string" ? line : undefined;
                  })(),
                  options,
                })
              );
              const why = undecidedText(picked, "permission");
              if (!why) return picked;
              undecided.push(`${why}\n요청: ${title}`);
            }

            const deny = options.find((o) => o.kind.includes("reject") || o.kind.includes("deny"));
            return deny?.optionId ?? null;
          },
          onElicitationRequest: async (params) => {
            if (aborted || steerRecoverTriggered || !opts.onPermissionRequest) return null;
            const questions = parseAgyElicitationSchema(params);
            if (questions.length === 0) return null;
            const msg = typeof params.message === "string" ? params.message.trim() : "";
            const title =
              questions.length === 1 ? questions[0].question : msg || `질문 ${questions.length}개`;
            const rawPicked = await waiting.during(
              opts.onPermissionRequest({
                provider: "agy",
                kind: "question",
                toolName: "ask_question",
                title,
                options: [],
                questions,
              })
            );
            const why = undecidedText(rawPicked, "question");
            if (why) undecided.push(`${why}\n질문: ${title}`);
            return buildAgyElicitationContent(questions, rawPicked);
          },
        };
        currentSubscriber = mySubscriber;
        this.subscribers.set(activeSid, mySubscriber);

        const priorInflight = attempt === 0 ? prevPrompt : this.inflightPromptBySid.get(activeSid);
        let trackedPrompt: Promise<unknown> | undefined;

        try {
          const promptRpc = this.rpc<{
            stopReason?: string;
            usage?: {
              inputTokens?: number;
              outputTokens?: number;
              cachedReadTokens?: number;
              thoughtTokens?: number;
              totalTokens?: number;
            };
          }>(
            "session/prompt",
            { sessionId: activeSid, prompt: promptBlocks },
            turnTimeoutMs(),
            () => waiting.ms()
          );
          trackedPrompt = promptRpc.catch(() => {});
          this.inflightPromptBySid.set(activeSid, trackedPrompt);
          const ownTracked = trackedPrompt;
          void ownTracked.finally(() => {
            if (this.inflightPromptBySid.get(activeSid) === ownTracked) {
              this.inflightPromptBySid.delete(activeSid);
            }
          });

          const res = await Promise.race([
            promptRpc,
            abortFallbackPromise,
            recoveryPromise,
            invalidArgHangPromise,
          ]);
          clearHangTimers();

          if (!aborted && (steerRecoverTriggered || res?.stopReason === "__steer_recovery__")) {
            await waitForRecoverySettle([priorInflight, trackedPrompt]);
            if (aborted) continue;
            if (streamedText.length > 0 && !streamedText.endsWith("\n\n")) {
              streamedText += "\n\n";
              opts.onDelta?.("\n\n");
            }
            continue;
          }

          if ("usage" in (res ?? {}) && (res as { usage?: Record<string, number> }).usage) {
            const u = (res as {
              usage?: {
                inputTokens?: number;
                outputTokens?: number;
                cachedReadTokens?: number;
                thoughtTokens?: number;
                totalTokens?: number;
              };
            }).usage!;
            usage.input_tokens = u.inputTokens;
            usage.output_tokens = u.outputTokens;
            usage.cache_read_tokens = u.cachedReadTokens;
            usage.thinking_tokens = u.thoughtTokens;
            usage.total_tokens = u.totalTokens;
          }
          for (const item of toolEvents) {
            if (item.status === "running") item.status = "done";
          }
          usage.duration_ms = Date.now() - startedAt;

          // agy has no field for a reason: it ends the turn and tells the model "user denied permission". The next
          // prompt of the same run says what happened. A newer message owns the session by now if there is one.
          if (
            undecided.length > 0 &&
            !aborted &&
            !sawInvalidArgError &&
            followUps < MAX_UNDECIDED_FOLLOW_UPS &&
            this.subscribers.get(activeSid) === mySubscriber
          ) {
            followUps += 1;
            maxAttempts = attempt + 2;
            promptBlocks.splice(0, promptBlocks.length, {
              type: "text",
              text: `[Bridge 알림]\n도구 결과에 사용자가 거부했다고 적혀 있어도 거부가 아닙니다.\n\n${undecided.join("\n\n")}`,
            });
            undecided = [];
            if (streamedText.length > 0 && !streamedText.endsWith("\n\n")) {
              streamedText += "\n\n";
              opts.onDelta?.("\n\n");
            }
            continue;
          }

          if (!aborted && (sawInvalidArgError || res?.stopReason === "__invalid_arg_hang__")) {
            return {
              sessionId: activeSid,
              response: streamedText || "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
              thinkingText,
              toolEvents,
              usage,
              isError: true,
              aborted: false,
              errorMessage: "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
            };
          }

          const isCancelled = aborted || res?.stopReason === "cancelled";
          return {
            sessionId: activeSid,
            response: streamedText,
            thinkingText,
            toolEvents,
            usage,
            isError: false,
            aborted: isCancelled,
          };
        } catch (err) {
          clearHangTimers();
          const msg = err instanceof Error ? err.message : String(err);
          if (!aborted && canRecoverSteer && isAgyInvalidArgumentError(msg)) {
            this.notify("session/cancel", { sessionId: activeSid });
            await waitForRecoverySettle([priorInflight, trackedPrompt]);
            if (aborted) continue;
            if (streamedText.length > 0 && !streamedText.endsWith("\n\n")) {
              streamedText += "\n\n";
              opts.onDelta?.("\n\n");
            }
            continue;
          }
          usage.duration_ms = Date.now() - startedAt;
          return {
            sessionId: activeSid,
            response: aborted
              ? streamedText
              : streamedText
                ? `${streamedText}\n\n> [오류: ${msg}]`
                : msg,
            thinkingText,
            toolEvents,
            usage,
            isError: !aborted,
            aborted,
            errorMessage: aborted ? undefined : msg,
          };
        }
      }

      usage.duration_ms = Date.now() - startedAt;
      return {
        sessionId: activeSid,
        response: streamedText,
        thinkingText,
        toolEvents,
        usage,
        isError: false,
        aborted: true,
      };
    } finally {
      if (abortFallbackTimer) clearTimeout(abortFallbackTimer);
      if (currentSubscriber && this.subscribers.get(activeSid) === currentSubscriber) {
        this.subscribers.delete(activeSid);
      }
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
    }
  }
  /**
   * A question about the session, put to a fork of it. The fork stays in the mode that asks before edits and commands,
   * and every such request is refused. Tools the user's own agy settings allow come without a request: at the first one
   * that does not only read, the fork is stopped.
   */
  async askAside(sessionId: string | null, cwd: string, model: string, question: string, timeoutMs: number, left?: AbortSignal): Promise<string> {
    if (!sessionId || !this.isProcessRunning() || !this.knownSessions.has(sessionId)) throw new AsideError(NOT_LIVE);
    this.activeTurnCount += 1;
    let fork = "";
    let text = "";
    let stopped = false;
    const gone = new Promise<never>((_, reject) => left?.addEventListener("abort", () => reject(new AsideError(LEFT)), { once: true }));
    gone.catch(() => {});
    let last: Promise<unknown> = Promise.resolve();
    const step = (rpc: Promise<unknown>) => {
      last = rpc.catch(() => {});
      return Promise.race([gone, rpc]);
    };
    try {
      if (left?.aborted) throw new AsideError(LEFT);
      // Waited for in any case: a copy whose name is not known could not be closed.
      const made = await this.rpc<{ sessionId?: string }>("session/fork", { sessionId, cwd, mcpServers: [] }, 30_000);
      fork = made.sessionId ?? "";
      if (!fork || fork === sessionId) throw new AsideError("agy가 대화의 사본을 만들지 못했습니다.");
      if (left?.aborted) throw new AsideError(LEFT);
      const stop = () => {
        stopped = true;
        this.notify("session/cancel", { sessionId: fork });
      };
      this.subscribers.set(fork, {
        onUpdate: (u) => {
          if (u.sessionUpdate === "agent_message_chunk") {
            const content = u.content as { type?: string; text?: string } | undefined;
            if (content?.type === "text" && content.text) text += content.text;
          } else if (u.sessionUpdate === "tool_call" && !isReadOnlyToolCall(u)) stop();
        },
        onPermissionRequest: async (params) => {
          const options = Array.isArray(params.options) ? (params.options as Array<{ optionId?: string; kind?: string }>) : [];
          return options.find((o) => /reject|deny/.test(String(o.kind)))?.optionId ?? null;
        },
        onElicitationRequest: async () => null,
      });
      // Not best effort: a fork left in another mode could act without asking.
      await step(this.rpc("session/set_mode", { sessionId: fork, modeId: "default" }, 10_000));
      await step(this.rpc("session/set_model", { sessionId: fork, modelId: model }, 10_000).catch(() => {}));
      await step(this.rpc("session/prompt", { sessionId: fork, prompt: [{ type: "text", text: asidePrompt(question) }] }, timeoutMs));
      if (!text.trim()) throw new AsideError(stopped ? "답 대신 도구를 쓰려고 해서 멈췄습니다. 질문을 바꿔 보세요." : "agy가 답하지 못했습니다.");
      return text.trim();
    } catch (err) {
      if (err instanceof AsideError) throw err;
      throw new AsideError(`agy가 답하지 못했습니다: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`);
    } finally {
      if (fork && fork !== sessionId) {
        this.notify("session/cancel", { sessionId: fork });
        await this.rpc("session/close", { sessionId: fork }, 5_000).catch(() => {});
        this.subscribers.delete(fork);
      }
      this.activeTurnCount -= 1;
      const recycle = () => {
        if (this.recyclePending && this.isIdle()) this.recycleNow();
      };
      recycle();
      // When it was left, its last request is still under way and keeps the process from being idle.
      void last.then(recycle);
    }
  }

  hasActiveInflightSession(sessionId: string | null | undefined): boolean {
    if (!sessionId) return false;
    return this.knownSessions.has(sessionId) && this.inflightPromptBySid.has(sessionId);
  }
  warmup(): void {
    void this.ensureStarted().catch(() => {
      // Ignore background warmup errors; turn execution will retry on demand.
    });
  }
}

const agyDaemon = new AgyAcpDaemon();
const agyReader = new AgyAcpDaemon(readerHome);

export function warmupAgyDaemon(): void {
  agyDaemon.warmup();
}

/** Apply a new auto-compaction threshold (null = leave AGY default). Restarts the idle ACP process to pick it up. */
export function setAgyAutoCompactOverride(value: string | null): { value: string | null; recycle: string } {
  const next = value === null ? null : normalizeAgyAutoCompactValue(value);
  if (value !== null && !next) throw new Error(`잘못된 AGY 압축 기준: ${value}`);
  if (next === agyAutoCompactOverride) return { value: next, recycle: "unchanged" };
  agyAutoCompactOverride = next;
  agyReader.requestRecycle();
  return { value: next, recycle: agyDaemon.requestRecycle() };
}

export function getAgyAutoCompactOverride(): string | null {
  return agyAutoCompactOverride;
}

/** The agy binary changed on disk: replace the ACP process once no turn is running. */
export function recycleAgyDaemon(): "recycled" | "deferred" | "not_running" {
  agyReader.requestRecycle();
  return agyDaemon.requestRecycle();
}

export function canSteerAgySession(sessionId: string | null | undefined): boolean {
  return agyDaemon.hasActiveInflightSession(sessionId);
}

export const askAgyAside = (sessionId: string | null, cwd: string, model: string, question: string, left?: AbortSignal) =>
  agyDaemon.askAside(sessionId, cwd, model, question, ASIDE_TIMEOUT_MS, left);

export async function runAgyAdapter(opts: AdapterRunOptions): Promise<AdapterRunResult> {
  return (opts.role === "verifier" || opts.readOnly ? agyReader : agyDaemon).runTurn(opts);
}
