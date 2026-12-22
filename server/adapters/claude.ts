import { spawn, type ChildProcessByStdio } from "node:child_process";
import { getSettings } from "../settings.js";
import { noteClaudeResolvedModel } from "../providers.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { AdapterRunOptions, AdapterRunResult, QuestionFieldItem, ToolEventItem, TurnUsage } from "../types.js";
import {
  turnTimeoutMs,
  killProcessGroup,
  MAX_STREAM_BUFFER_BYTES,
  trackChildProcess,
  describeSpawnError,
} from "./proc.js";
import { buildToolSignature } from "../watchdog.js";

const VERIFIER_BASE_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  "Bash(git status:*)",
  "Bash(git diff --no-color:*)",
  "Bash(git diff HEAD:*)",
  "Bash(git diff --cached:*)",
  "Bash(git log:*)",
  "Bash(git show:*)",
  "Bash(git branch --show-current:*)",
  "Bash(git rev-parse:*)",
  "mcp__history__list_projects",
  "mcp__history__search_history",
  "mcp__history__get_record",
  "mcp__history__read_session",
  "mcp__history__timeline",
  "mcp__history__notion_tasks",
  "mcp__calendar__get_context",
  "mcp__calendar__list_items",
  "mcp__calendar__search_items",
  "mcp__calendar__get_item",
  "mcp__ledger__overview",
  "mcp__ledger__list_transactions",
  "mcp__ledger__summarize",
  "mcp__gmail-personal__gmail_whoami",
  "mcp__gmail-personal__gmail_search",
  "mcp__gmail-personal__gmail_get_message",
  "mcp__gmail-personal__gmail_get_thread",
  "mcp__figma__get_design_context",
  "mcp__figma__get_metadata",
  "mcp__figma__get_screenshot",
  // Notion (개인 / notion-alt / claude.ai 회사 Notion) 읽기 전용 도구 전체 허용
  "mcp__notion__notion-search",
  "mcp__notion__notion-fetch",
  "mcp__notion__notion-get-comments",
  "mcp__notion__notion-get-users",
  "mcp__notion__notion-get-teams",
  "mcp__notion__notion-get-self",
  "mcp__notion__notion-query-data-sources",
  "mcp__notion__notion-query-meeting-notes",
  "mcp__notion-alt__notion-search",
  "mcp__notion-alt__notion-fetch",
  "mcp__notion-alt__notion-get-comments",
  "mcp__notion-alt__notion-get-users",
  "mcp__notion-alt__notion-get-teams",
  "mcp__notion-alt__notion-get-self",
  "mcp__notion-alt__notion-query-data-sources",
  "mcp__notion-alt__notion-query-meeting-notes",
  "mcp__claude_ai_Notion__notion-search",
  "mcp__claude_ai_Notion__notion-fetch",
  "mcp__claude_ai_Notion__notion-get-comments",
  "mcp__claude_ai_Notion__notion-get-users",
  "mcp__claude_ai_Notion__notion-get-teams",
  "mcp__claude_ai_Notion__notion-get-self",
  "mcp__claude_ai_Notion__notion-query-data-sources",
  "mcp__claude_ai_Notion__notion-query-meeting-notes",
  // Slack / Gmail / Calendar 읽기 전용
  "mcp__claude_ai_Slack__slack_read_channel",
  "mcp__claude_ai_Slack__slack_read_thread",
  "mcp__claude_ai_Slack__slack_search_public",
  "mcp__claude_ai_Slack__slack_search_public_and_private",
  "mcp__claude_ai_Slack__slack_search_channels",
  "mcp__claude_ai_Slack__slack_search_users",
  "mcp__bench-browser__browsers",
  "mcp__bench-browser__read",
  "mcp__bench-browser__tabs",
  "mcp__bench-browser__get",
];

const VERIFIER_TEST_TOOLS = [
  "Bash(npm test:*)",
  "Bash(npm run test:*)",
  "Bash(npm run lint:*)",
  "Bash(npm run typecheck:*)",
  "Bash(npm run build:*)",
  "Bash(pnpm test:*)",
  "Bash(pnpm run test:*)",
  "Bash(pnpm lint:*)",
  "Bash(pnpm typecheck:*)",
  "Bash(yarn test:*)",
  "Bash(npx vitest:*)",
  "Bash(npx jest:*)",
  "Bash(npx tsc:*)",
  "Bash(pytest:*)",
  "Bash(python3 -m pytest:*)",
  "Bash(go test:*)",
  "Bash(cargo test:*)",
  "Bash(swift test:*)",
  "Bash(make test:*)",
];

function cleanToolName(name: string): string {
  const m = name.match(/^mcp__(?:claude_ai_)?([^_]+(?:-[^_]+)?)__(.+)$/);
  if (m) return `${m[1]}/${m[2]}`;
  return name;
}

function summarizeToolInput(name: string, input: Record<string, unknown> | undefined): string {
  const label = cleanToolName(name);
  if (!input) return label;
  if (name === "Agent" || name === "Task") {
    const desc =
      typeof input.description === "string"
        ? input.description.trim().slice(0, 48)
        : typeof input.prompt === "string"
          ? input.prompt.replace(/\s+/g, " ").trim().slice(0, 48)
          : "";
    const sub = typeof input.subagent_type === "string" ? input.subagent_type : "subagent";
    return desc ? `서브에이전트(${sub}): ${desc}` : `서브에이전트(${sub})`;
  }
  if (typeof input.file_path === "string") {
    const prefix = name === "Read" ? "파일 읽기" : name === "Edit" ? "파일 수정" : name === "Write" ? "파일 쓰기" : label;
    return `${prefix}: ${path.basename(input.file_path)}`;
  }
  if (typeof input.path === "string") return `${label}: ${path.basename(input.path)}`;
  if (typeof input.pattern === "string") return `${label}: ${input.pattern}`;
  if (typeof input.command === "string") return `Bash: ${input.command.slice(0, 72)}`;
  if (typeof input.query === "string") return `${label}: "${input.query.slice(0, 50)}"`;
  if (typeof input.page_id === "string") return `${label}: ${input.page_id.slice(0, 18)}`;
  if (typeof input.id === "string") return `${label}: ${input.id.slice(0, 24)}`;
  if (typeof input.url === "string") return `${label}: ${input.url.slice(0, 48)}`;
  return label;
}

interface ActiveTurnHandler {
  onLine: (obj: Record<string, unknown>) => void;
  onExit: (code: number | null, stderr: string) => void;
  retarget: (nextOpts: TurnAttachOptions) => void;
}

interface WarmClaudeWorker {
  key: string;
  configKey: string;
  threadId?: string;
  model: string;
  child: ChildProcessByStdio<Writable, Readable, Readable>;
  sessionId: string | null;
  busy: boolean;
  unsolicitedInFlight: boolean;
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  stderrBuf: string;
  activeTurn: ActiveTurnHandler | null;
  activeBackgroundTasks: Map<string, number>;
  lastBgNotification: { taskId?: string; summary?: string } | null;
  onBackgroundWakeup?: AdapterRunOptions["onBackgroundWakeup"];
  dead: boolean;
  /** Binary generation at spawn; workers from an older generation are replaced once idle. */
  generation: number;
}

// Pool size and idle time come from settings; 0 workers means close each worker as soon as its turn ends.
const maxWarmWorkers = () => Math.max(1, getSettings().runs.warmClaudeWorkers);
const workerIdleTtlMs = () =>
  getSettings().runs.warmClaudeWorkers === 0 ? 0 : getSettings().runs.warmWorkerIdleMinutes * 60_000;
const TERMINAL_BG_STATUSES = new Set(["completed", "failed", "stopped", "killed", "cancelled", "error"]);
const warmWorkers = new Map<string, WarmClaudeWorker>();
let claudeBinaryGeneration = 0;

function isWorkerStale(worker: WarmClaudeWorker): boolean {
  return worker.generation !== claudeBinaryGeneration;
}

function canRecycleWorker(worker: WarmClaudeWorker): boolean {
  return (
    !worker.busy &&
    !worker.activeTurn &&
    !worker.unsolicitedInFlight &&
    pruneStaleBackgroundTasks(worker) === 0
  );
}

/**
 * Mark the installed claude binary as changed. Idle warm workers are disposed now (the next turn respawns with
 * --resume on the new binary); busy workers or ones with background tasks are replaced when they go idle.
 */
export function markClaudeBinaryUpdated(): { recycled: number; deferred: number } {
  claudeBinaryGeneration += 1;
  let recycled = 0;
  let deferred = 0;
  for (const w of [...warmWorkers.values()]) {
    if (w.dead || w.child.exitCode !== null) continue;
    if (canRecycleWorker(w)) {
      disposeWorker(w);
      recycled += 1;
    } else {
      deferred += 1;
    }
  }
  return { recycled, deferred };
}

export function getClaudeWorkerGenerationSummary(): { generation: number; total: number; stale: number } {
  let total = 0;
  let stale = 0;
  for (const w of warmWorkers.values()) {
    if (w.dead || w.child.exitCode !== null) continue;
    total += 1;
    if (isWorkerStale(w)) stale += 1;
  }
  return { generation: claudeBinaryGeneration, total, stale };
}

function pruneStaleBackgroundTasks(worker: WarmClaudeWorker): number {
  const cutoff = Date.now() - turnTimeoutMs();
  for (const [tid, startedAt] of worker.activeBackgroundTasks.entries()) {
    if (startedAt < cutoff) {
      worker.activeBackgroundTasks.delete(tid);
    }
  }
  return worker.activeBackgroundTasks.size;
}

function sendControlDeny(worker: WarmClaudeWorker, obj: Record<string, unknown>, message: string) {
  if (worker.dead || worker.child.exitCode !== null) return;
  const reqId = typeof obj.request_id === "string" ? obj.request_id : "";
  const reqObj = (obj.request && typeof obj.request === "object" ? obj.request : {}) as Record<string, unknown>;
  if (!reqId || reqObj.subtype !== "can_use_tool") return;
  try {
    worker.child.stdin.write(
      `${JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: reqId,
          response: { behavior: "deny", message },
        },
      })}\n`
    );
  } catch {
    // ignore closed pipe
  }
}

export function getClaudeBackgroundTaskSummary(): { activeBackgroundTasks: number; busyWorkers: number } {
  let activeBackgroundTasks = 0;
  let busyWorkers = 0;
  for (const w of warmWorkers.values()) {
    if (w.dead || w.child.exitCode !== null) continue;
    activeBackgroundTasks += pruneStaleBackgroundTasks(w);
    if (w.busy || w.unsolicitedInFlight) busyWorkers += 1;
  }
  return { activeBackgroundTasks, busyWorkers };
}

function buildConfigKey(opts: AdapterRunOptions): string {
  return JSON.stringify([
    opts.cwd,
    opts.role,
    opts.model || "sonnet",
    opts.effort || "",
    Boolean(opts.allowTests),
    Boolean(opts.readOnly),
    opts.claudePermMode || "auto",
    opts.extraDirs ?? [],
    opts.projectInstructions ?? "",
    // The bridge MCP server's env carries the calling thread id, so a worker never serves another thread.
    opts.threadId ?? "",
  ]);
}

function disposeWorker(worker: WarmClaudeWorker) {
  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = null;
  }
  worker.dead = true;
  worker.unsolicitedInFlight = false;
  worker.activeBackgroundTasks.clear();
  if (warmWorkers.get(worker.key) === worker) {
    warmWorkers.delete(worker.key);
  }
  if (worker.child.exitCode === null && !worker.child.killed) {
    killProcessGroup(worker.child);
  }
}

/** Drops this thread's idle warm workers, e.g. when its folder was deleted and rebuilt (a warm worker keeps the old one). */
export function disposeIdleClaudeWorkersForThread(threadId: string): number {
  let disposed = 0;
  for (const w of [...warmWorkers.values()]) {
    if (w.threadId !== threadId || w.busy || w.activeTurn) continue;
    disposeWorker(w);
    disposed += 1;
  }
  return disposed;
}

function evictIdleWorkersIfNeeded() {
  while (warmWorkers.size >= maxWarmWorkers()) {
    let oldest: WarmClaudeWorker | null = null;
    for (const w of warmWorkers.values()) {
      if (w.busy || w.unsolicitedInFlight || pruneStaleBackgroundTasks(w) > 0) continue;
      if (!oldest || w.lastUsedAt < oldest.lastUsedAt) oldest = w;
    }
    if (!oldest) break;
    disposeWorker(oldest);
  }
}

function scheduleWorkerIdle(worker: WarmClaudeWorker) {
  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = null;
  }
  if (pruneStaleBackgroundTasks(worker) > 0 || worker.unsolicitedInFlight) {
    // Keep warm worker alive while background commands/subagents are still running
    return;
  }
  if (isWorkerStale(worker) && !worker.busy && !worker.activeTurn) {
    // Binary was updated while this worker was busy: replace it now that it is idle.
    disposeWorker(worker);
    return;
  }
  worker.idleTimer = setTimeout(() => {
    if (!worker.busy && !worker.unsolicitedInFlight && pruneStaleBackgroundTasks(worker) === 0) {
      disposeWorker(worker);
    }
  }, workerIdleTtlMs());
  worker.idleTimer.unref?.();
}

interface TurnAttachOptions {
  model: string;
  initialSessionId: string | null;
  signal?: AbortSignal;
  onInit?: AdapterRunOptions["onInit"];
  onDelta?: AdapterRunOptions["onDelta"];
  onThinking?: AdapterRunOptions["onThinking"];
  onTool?: AdapterRunOptions["onTool"];
  onCompactState?: AdapterRunOptions["onCompactState"];
  onPermissionRequest?: AdapterRunOptions["onPermissionRequest"];
  onSettled: (result: AdapterRunResult) => void;
}

export function appendSeparatedStreamChunk(
  current: string,
  incoming: string,
  needsSeparator: boolean
): { sep: string; next: string } {
  if (!incoming) return { sep: "", next: current };
  if (!needsSeparator || !current || current.endsWith("\n\n") || incoming.startsWith("\n")) {
    return { sep: "", next: current + incoming };
  }
  const sep = current.endsWith("\n") ? "\n" : "\n\n";
  return { sep, next: current + sep + incoming };
}

/**
 * The text to keep for a finished Claude turn. The CLI's `result` holds only the last assistant text block, so a
 * "text, tool call, text" turn would lose everything before the tool call. Keep every block in order: the streamed
 * text (deltas), or the complete text blocks of the assistant messages when those are longer (a missed delta).
 * `result` is added only when it is not already there (e.g. slash command output or an error with no prose).
 */
export function resolveClaudeTurnText(input: { result: string; streamed: string; blocks: string[] }): string {
  const joined = input.blocks.map((b) => b.trim()).filter(Boolean).join("\n\n");
  const streamed = input.streamed.trim();
  const full = joined.length > streamed.length ? joined : streamed;
  const result = input.result.trim();
  if (!result) return full;
  if (!full) return result;
  return full.includes(result) ? full : `${full}\n\n${result}`;
}

export function parseClaudeAskUserQuestions(input: Record<string, unknown>): QuestionFieldItem[] {
  const raw = Array.isArray(input.questions) ? input.questions : [];
  const out: QuestionFieldItem[] = [];
  for (let i = 0; i < raw.length; i++) {
    const q = raw[i] as Record<string, unknown> | undefined;
    if (!q || typeof q !== "object") continue;
    const question = typeof q.question === "string" ? q.question.trim() : "";
    if (!question) continue;
    const header = typeof q.header === "string" ? q.header.trim() : undefined;
    const multiSelect = Boolean(q.multiSelect);
    const rawOpts = Array.isArray(q.options) ? q.options : [];
    const options = rawOpts
      .map((o) => {
        if (typeof o === "string") return { value: o, label: o };
        if (o && typeof o === "object") {
          const obj = o as Record<string, unknown>;
          const label = typeof obj.label === "string" ? obj.label.trim() : "";
          const description = typeof obj.description === "string" ? obj.description.trim() : undefined;
          if (label) return { value: label, label, description };
        }
        return null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    out.push({
      id: question,
      header,
      question,
      multiSelect,
      options,
      allowOther: true,
    });
  }
  return out;
}

export function buildClaudeAskUserAnswers(
  questions: QuestionFieldItem[],
  rawPicked: string | null
): Record<string, string> | null {
  if (!rawPicked) return null;
  try {
    const parsed = JSON.parse(rawPicked) as {
      __bridge_answers__?: Record<string, { selected?: string[]; other?: string }>;
    };
    const map = parsed?.__bridge_answers__;
    if (!map || typeof map !== "object") return null;
    const answers: Record<string, string> = {};
    for (const q of questions) {
      const entry = map[q.id];
      if (!entry) continue;
      const pickedList = Array.isArray(entry.selected)
        ? entry.selected.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : [];
      const otherText = typeof entry.other === "string" ? entry.other.trim() : "";
      if (q.multiSelect) {
        const combined = otherText ? [...pickedList, otherText] : pickedList;
        if (combined.length > 0) answers[q.id] = combined.join(", ");
      } else {
        const chosen = otherText || pickedList[0] || "";
        if (chosen) answers[q.id] = chosen;
      }
    }
    return Object.keys(answers).length > 0 ? answers : null;
  } catch {
    return null;
  }
}

export function isClaudeSubagentEvent(obj: Record<string, unknown>): boolean {
  return typeof obj.parent_tool_use_id === "string" && obj.parent_tool_use_id.length > 0;
}

function attachTurnHandler(
  activeWorker: WarmClaudeWorker,
  initialTurnOpts: TurnAttachOptions
): { onLine: (obj: Record<string, unknown>) => void; failEarly: (message: string) => void } {
  let turnOpts = initialTurnOpts;
  let startedAt = Date.now();
  let toolEvents: ToolEventItem[] = [];
  const toolMap = new Map<string, ToolEventItem>();
  let sessionId: string | null = turnOpts.initialSessionId;
  let streamedText = "";
  let thinkingText = "";
  let needTextSep = false;
  let needThinkingSep = false;
  let finalResultText = "";
  // Complete text blocks of this turn's (non-subagent) assistant messages, in order.
  let assistantTextBlocks: string[] = [];
  let isError = false;
  let aborted = false;
  let errorMessage = "";
  let usage: TurnUsage = {};
  let isCompacting = false;
  let settled = false;

  const clearCompacting = (meta?: { trigger?: string; preTokens?: number }) => {
    if (!isCompacting) return;
    isCompacting = false;
    turnOpts.onCompactState?.(false, meta);
  };

  const completeTurn = (keepAlive: boolean) => {
    if (settled) return;
    settled = true;
    clearCompacting();
    clearTimeout(timeoutTimer);
    if (turnOpts.signal) turnOpts.signal.removeEventListener("abort", onAbort);
    activeWorker.activeTurn = null;
    activeWorker.busy = false;
    activeWorker.lastUsedAt = Date.now();
    if (keepAlive && !activeWorker.dead && activeWorker.child.exitCode === null) {
      scheduleWorkerIdle(activeWorker);
    } else {
      disposeWorker(activeWorker);
    }
    usage.duration_ms = Date.now() - startedAt;
    const text = resolveClaudeTurnText({ result: finalResultText, streamed: streamedText, blocks: assistantTextBlocks });
    turnOpts.onSettled({
      sessionId: sessionId ?? activeWorker.sessionId,
      response: text || (isError ? errorMessage : ""),
      thinkingText,
      toolEvents,
      usage,
      isError,
      aborted,
      errorMessage: isError ? errorMessage : undefined,
    });
  };

  const onAbort = () => {
    aborted = true;
    disposeWorker(activeWorker);
    completeTurn(false);
  };

  let timeoutTimer = setTimeout(() => {
    isError = true;
    errorMessage = `Claude 실행 시간이 ${Math.round(turnTimeoutMs() / 60_000)}분을 초과해 중단했습니다.`;
    disposeWorker(activeWorker);
    completeTurn(false);
  }, turnTimeoutMs());
  timeoutTimer.unref?.();

  if (turnOpts.signal) {
    if (turnOpts.signal.aborted) {
      onAbort();
      return { onLine: () => {}, failEarly: () => {} };
    }
    turnOpts.signal.addEventListener("abort", onAbort, { once: true });
  }

  const handler: ActiveTurnHandler = {
    retarget: (nextOpts) => {
      if (settled) return;
      if (turnOpts.signal) turnOpts.signal.removeEventListener("abort", onAbort);
      const prevSettled = turnOpts.onSettled;
      const prevDuration = Date.now() - startedAt;
      const prevTools = toolEvents.map((t) => (t.status === "running" ? { ...t, status: "done" as const } : { ...t }));
      const prevSnap: AdapterRunResult = {
        sessionId: sessionId ?? activeWorker.sessionId,
        response: resolveClaudeTurnText({ result: "", streamed: streamedText, blocks: assistantTextBlocks }),
        thinkingText,
        toolEvents: prevTools,
        usage: { ...usage, duration_ms: prevDuration },
        isError: false,
        aborted: false,
      };

      turnOpts = nextOpts;
      startedAt = Date.now();
      toolEvents = [];
      toolMap.clear();
      streamedText = "";
      thinkingText = "";
      needTextSep = false;
      needThinkingSep = false;
      finalResultText = "";
      assistantTextBlocks = [];
      isError = false;
      aborted = false;
      errorMessage = "";
      usage = usage.context_used ? { context_used: usage.context_used, context_size: usage.context_size } : {};

      clearTimeout(timeoutTimer);
      timeoutTimer = setTimeout(() => {
        isError = true;
        errorMessage = `Claude 실행 시간이 ${Math.round(turnTimeoutMs() / 60_000)}분을 초과해 중단했습니다.`;
        disposeWorker(activeWorker);
        completeTurn(false);
      }, turnTimeoutMs());
      timeoutTimer.unref?.();

      if (turnOpts.signal) {
        if (turnOpts.signal.aborted) {
          prevSettled(prevSnap);
          onAbort();
          return;
        }
        turnOpts.signal.addEventListener("abort", onAbort, { once: true });
      }
      prevSettled(prevSnap);
    },
    onLine: (obj) => {
      const type = obj.type;
      if (type === "system" && obj.subtype === "init" && typeof obj.session_id === "string") {
        sessionId = obj.session_id;
        const rawMcps = Array.isArray(obj.mcp_servers)
          ? (obj.mcp_servers as Array<{ name?: string; status?: string }>).map((m) => ({
              name: String(m.name || ""),
              status: String(m.status || "unknown"),
            }))
          : [];
        if (typeof obj.model === "string") noteClaudeResolvedModel(String(turnOpts.model || ""), obj.model);
        turnOpts.onInit?.(sessionId, {
          provider: "claude",
          model: String(obj.model || turnOpts.model || "sonnet"),
          toolsCount: Array.isArray(obj.tools) ? obj.tools.length : 0,
          skillsCount: Array.isArray(obj.skills) ? obj.skills.length : 0,
          mcpServers: rawMcps,
          updatedAt: new Date().toISOString(),
        });
        return;
      }

      if (type === "system" && obj.subtype === "status") {
        const st = typeof obj.status === "string" ? obj.status.trim().toLowerCase() : "";
        if (st === "compacting") {
          if (!isCompacting) {
            isCompacting = true;
            turnOpts.onCompactState?.(true, { trigger: "auto" });
          }
        } else {
          clearCompacting();
        }
        return;
      }

      if (type === "system" && obj.subtype === "compact_boundary") {
        const meta = (obj.compact_metadata && typeof obj.compact_metadata === "object"
          ? obj.compact_metadata
          : {}) as Record<string, unknown>;
        const trigger = typeof meta.trigger === "string" ? meta.trigger : undefined;
        const preTokens = typeof meta.pre_tokens === "number" ? meta.pre_tokens : undefined;
        if (isCompacting) {
          clearCompacting({ trigger, preTokens });
        } else {
          turnOpts.onCompactState?.(false, { trigger, preTokens });
        }
        return;
      }

      if (isCompacting && (type === "stream_event" || type === "assistant")) {
        clearCompacting();
      }

      if (type === "control_request") {
        const reqId = typeof obj.request_id === "string" ? obj.request_id : "";
        const reqObj = (obj.request && typeof obj.request === "object" ? obj.request : {}) as Record<string, unknown>;
        if (reqId && reqObj.subtype === "can_use_tool") {
          const toolName = String(reqObj.tool_name || "tool");
          const input = (reqObj.input && typeof reqObj.input === "object" ? reqObj.input : {}) as Record<string, unknown>;
          const reason = typeof reqObj.decision_reason === "string" ? reqObj.decision_reason : "";
          const sendControl = (allow: boolean, updatedInput: Record<string, unknown> = input, denyMessage?: string) => {
            if (activeWorker.dead || activeWorker.child.exitCode !== null) return;
            const body = allow
              ? { behavior: "allow", updatedInput }
              : { behavior: "deny", message: denyMessage || "사용자가 권한 요청을 거부했습니다." };
            try {
              activeWorker.child.stdin.write(
                `${JSON.stringify({
                  type: "control_response",
                  response: { subtype: "success", request_id: reqId, response: body },
                })}\n`
              );
            } catch {
              // ignore closed pipe
            }
          };

          if (toolName === "AskUserQuestion" && turnOpts.onPermissionRequest) {
            const questions = parseClaudeAskUserQuestions(input);
            if (questions.length > 0) {
              const title = questions.length === 1 ? questions[0].question : `질문 ${questions.length}개`;
              void turnOpts
                .onPermissionRequest({
                  provider: "claude",
                  kind: "question",
                  toolName,
                  title,
                  options: [],
                  questions,
                })
                .then((picked) => {
                  const answers = buildClaudeAskUserAnswers(questions, picked);
                  if (answers) {
                    sendControl(true, { ...input, answers });
                  } else {
                    sendControl(false, input, "사용자가 질문에 답변하지 않고 취소했습니다.");
                  }
                })
                .catch(() => sendControl(false, input, "질문 응답 처리 중 오류가 발생했습니다."));
              return;
            }
          }

          if (turnOpts.onPermissionRequest) {
            const title = summarizeToolInput(toolName, input);
            const detail = [reason, JSON.stringify(input, null, 2).slice(0, 700)].filter(Boolean).join("\n");
            void turnOpts
              .onPermissionRequest({
                provider: "claude",
                kind: "permission",
                toolName,
                title,
                detail,
                options: [
                  { optionId: "allow", label: "허용", kind: "allow_once" },
                  { optionId: "deny", label: "거부", kind: "reject_once" },
                ],
              })
              .then((picked) => sendControl(picked === "allow"))
              .catch(() => sendControl(false));
          } else {
            sendControl(false);
          }
        }
        return;
      }

      const isSubagent = isClaudeSubagentEvent(obj);

      if (type === "stream_event") {
        // Ignore subagent / advisor partial text & thinking so nested sessions never interleave into main prose
        if (isSubagent) return;
        const ev = obj.event as Record<string, unknown> | undefined;
        if (ev?.type === "message_start") {
          if (streamedText.length > 0) needTextSep = true;
          if (thinkingText.length > 0) needThinkingSep = true;
          return;
        }
        if (ev?.type === "content_block_start") {
          const block = ev.content_block as { type?: string } | undefined;
          if (block?.type === "text" && streamedText.length > 0) {
            needTextSep = true;
          } else if (block?.type === "thinking" && thinkingText.length > 0) {
            needThinkingSep = true;
          }
          return;
        }
        if (ev?.type === "content_block_delta") {
          const delta = ev.delta as Record<string, unknown> | undefined;
          if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text) {
            const { sep, next } = appendSeparatedStreamChunk(streamedText, delta.text, needTextSep);
            needTextSep = false;
            streamedText = next;
            turnOpts.onDelta?.(sep ? sep + delta.text : delta.text);
          } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
            const { sep, next } = appendSeparatedStreamChunk(thinkingText, delta.thinking, needThinkingSep);
            needThinkingSep = false;
            thinkingText = next;
            turnOpts.onThinking?.(sep ? sep + delta.thinking : delta.thinking);
          }
        }
        return;
      }

      if (type === "assistant") {
        const msg = obj.message as
          | {
              content?: Array<Record<string, unknown>>;
              usage?: {
                input_tokens?: number;
                cache_read_input_tokens?: number;
                cache_creation_input_tokens?: number;
              };
            }
          | undefined;
        if (!isSubagent && msg?.usage) {
          const stepCtx =
            (msg.usage.input_tokens || 0) +
            (msg.usage.cache_read_input_tokens || 0) +
            (msg.usage.cache_creation_input_tokens || 0);
          if (stepCtx > 0) usage.context_used = stepCtx;
        }
        for (const block of msg?.content ?? []) {
          if (block.type === "text" && !isSubagent && typeof block.text === "string" && block.text.trim()) {
            assistantTextBlocks.push(block.text);
          }
          if (block.type === "tool_use") {
            if (!isSubagent && streamedText.length > 0) {
              needTextSep = true;
            }
            const id = String(block.id || `tool-${toolEvents.length + 1}`);
            const name = String(block.name || "tool");
            const input = block.input as Record<string, unknown> | undefined;
            if (!toolMap.has(id)) {
              const keepDetail = name === "Agent" || name === "Task" || name === "invoke_subagent";
              const item: ToolEventItem = {
                id,
                name,
                summary: summarizeToolInput(name, input),
                status: "running",
                detail: keepDetail && input ? JSON.stringify(input, null, 2).slice(0, 1200) : undefined,
                signature: buildToolSignature(name, input),
              };
              toolMap.set(id, item);
              toolEvents.push(item);
              turnOpts.onTool?.(item);
            }
          }
        }
        return;
      }

      if (type === "user") {
        const msg = obj.message as { content?: Array<Record<string, unknown>> } | undefined;
        for (const block of msg?.content ?? []) {
          if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
            const item = toolMap.get(block.tool_use_id);
            if (item) {
              item.status = block.is_error ? "error" : "done";
              turnOpts.onTool?.({ ...item });
            }
          }
        }
        return;
      }

      if (type === "result") {
        if (typeof obj.session_id === "string") sessionId = obj.session_id;
        if (typeof obj.result === "string") finalResultText = obj.result;
        if (obj.is_error === true) {
          isError = true;
          errorMessage = typeof obj.result === "string" ? obj.result : "Claude 실행 오류";
        }
        const u = obj.usage as Record<string, number> | undefined;
        if (u) {
          usage.input_tokens = u.input_tokens;
          usage.output_tokens = u.output_tokens;
          usage.cache_read_tokens = u.cache_read_input_tokens;
        }
        const mu = obj.modelUsage as Record<string, { contextWindow?: number }> | undefined;
        if (mu) {
          const firstModel = Object.values(mu).find((m) => typeof m?.contextWindow === "number");
          if (firstModel?.contextWindow) usage.context_size = firstModel.contextWindow;
        }
        for (const item of toolEvents) {
          if (item.status === "running") item.status = "done";
        }
        completeTurn(!isError);
      }
    },
    onExit: (code, stderr) => {
      if (!aborted && !isError && code !== 0) {
        isError = true;
        errorMessage = stderr.trim() || `claude exited with code ${code}`;
      }
      completeTurn(false);
    },
  };

  activeWorker.activeTurn = handler;

  return {
    onLine: handler.onLine,
    failEarly: (message: string) => {
      isError = true;
      errorMessage = message;
      completeTurn(false);
    },
  };
}

const THREAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Writes the bridge MCP config for a Claude worker. With a thread id the config is per thread and its env carries
 * BRIDGE_THREAD_ID, so bridge tools know which session called them (parent link on spawn, close permission).
 */
export function ensureBridgeMcpConfig(threadId?: string | null): string | null {
  const mcpEntry = path.resolve(process.cwd(), "dist-server/mcp-bridge.mjs");
  if (!fs.existsSync(mcpEntry)) return null;
  const dataDir = process.env.BRIDGE_DATA_DIR
    ? path.resolve(process.env.BRIDGE_DATA_DIR)
    : path.resolve(process.cwd(), ".data");
  const callerId = threadId && THREAD_ID_RE.test(threadId) ? threadId.toLowerCase() : null;
  const cfgPath = callerId
    ? path.join(dataDir, "mcp", `bridge-mcp-${callerId}.json`)
    : path.join(dataDir, "bridge-mcp.json");
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  const mcpEnv: Record<string, string> = { BRIDGE_PORT: String(process.env.PORT || 4173) };
  if (callerId) mcpEnv.BRIDGE_THREAD_ID = callerId;
  if (process.env.ELECTRON_RUN_AS_NODE === "1") {
    mcpEnv.ELECTRON_RUN_AS_NODE = "1";
  }
  if (getSettings().advanced.computerUse) {
    mcpEnv.BRIDGE_ENABLE_COMPUTER_USE = "1";
  }
  const cfg = {
    mcpServers: {
      bridge: {
        command: process.execPath,
        args: [mcpEntry],
        env: mcpEnv,
      },
    },
  };
  const nextContent = JSON.stringify(cfg, null, 2);
  try {
    if (fs.existsSync(cfgPath) && fs.readFileSync(cfgPath, "utf8") === nextContent) {
      return cfgPath;
    }
  } catch {
    // rewrite below
  }
  fs.writeFileSync(cfgPath, nextContent);
  return cfgPath;
}

function buildClaudeUserContent(prompt: string, images?: string[]) {
  const blocks: Array<Record<string, unknown>> = [];
  for (const imgPath of images ?? []) {
    const ext = path.extname(imgPath).toLowerCase();
    const mediaType =
      ext === ".png"
        ? "image/png"
        : ext === ".jpg" || ext === ".jpeg"
          ? "image/jpeg"
          : ext === ".webp"
            ? "image/webp"
            : ext === ".gif"
              ? "image/gif"
              : "";
    if (mediaType && fs.existsSync(imgPath)) {
      try {
        const data = fs.readFileSync(imgPath).toString("base64");
        blocks.push({ type: "image", source: { type: "base64", media_type: mediaType, data } });
      } catch {
        // ignore unreadable file
      }
    }
  }
  if (blocks.length === 0) return prompt;
  blocks.push({ type: "text", text: prompt });
  return blocks;
}

/** Permission flags: the verifier and read-only runs stay on an allow list; primary runs use the thread's mode. */
export function claudePermissionArgs(
  opts: Pick<AdapterRunOptions, "role" | "readOnly" | "allowTests" | "claudePermMode">
): string[] {
  if (opts.role === "verifier" || opts.readOnly) {
    const args = ["--permission-mode", "dontAsk", "--disallowedTools", "Write,Edit,NotebookEdit"];
    const allowList = opts.allowTests ? [...VERIFIER_BASE_TOOLS, ...VERIFIER_TEST_TOOLS] : VERIFIER_BASE_TOOLS;
    for (const tool of allowList) args.push("--allowedTools", tool);
    return args;
  }
  return ["--permission-mode", opts.claudePermMode || "auto", "--permission-prompt-tool", "stdio"];
}

function spawnWarmClaudeWorker(opts: AdapterRunOptions, configKey: string): WarmClaudeWorker {
  evictIdleWorkersIfNeeded();
  const localClaude = path.join(os.homedir(), ".local/bin/claude");
  const claudeBin = process.env.CLAUDE_BIN || (fs.existsSync(localClaude) ? localClaude : "claude");
  const args: string[] = [
    "-p",
    "--model",
    opts.model || "sonnet",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
  ];

  if (opts.effort) {
    args.push("--effort", opts.effort);
  }

  for (const extraDir of opts.extraDirs ?? []) {
    if (extraDir && fs.existsSync(extraDir)) {
      args.push("--add-dir", extraDir);
    }
  }

  if (opts.projectInstructions?.trim()) {
    args.push("--append-system-prompt", opts.projectInstructions.trim());
  }

  args.push(...claudePermissionArgs(opts));
  if (!(opts.role === "verifier" || opts.readOnly)) {
    const bridgeMcpCfg = ensureBridgeMcpConfig(opts.threadId);
    if (bridgeMcpCfg) {
      args.push("--mcp-config", bridgeMcpCfg);
    }
  }

  if (opts.sessionId) {
    args.push("--resume", opts.sessionId);
    if (opts.forkSession) {
      args.push("--fork-session");
    }
  }

  const cleanEnv = { ...process.env };
  delete cleanEnv.ANTHROPIC_API_KEY;
  // Pin Claude to 1M context window with 50% (~500k) autocompact threshold
  cleanEnv.CLAUDE_CODE_DISABLE_1M_CONTEXT = "0";
  cleanEnv.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = "50";

  const child = spawn(claudeBin, args, {
    cwd: opts.cwd,
    env: cleanEnv,
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  child.stdin?.on("error", () => {
    // prevent unhandled EPIPE if worker exits while stdin write is in flight
  });
  trackChildProcess(child);

  const initialKey = opts.sessionId && !opts.forkSession ? `${configKey}::${opts.sessionId}` : `${configKey}::tmp-${Date.now()}-${Math.random()}`;
  const worker: WarmClaudeWorker = {
    key: initialKey,
    configKey,
    threadId: opts.threadId,
    model: opts.model || "sonnet",
    child,
    sessionId: opts.forkSession ? null : (opts.sessionId ?? null),
    busy: true,
    unsolicitedInFlight: false,
    lastUsedAt: Date.now(),
    idleTimer: null,
    stderrBuf: "",
    activeTurn: null,
    activeBackgroundTasks: new Map<string, number>(),
    lastBgNotification: null,
    onBackgroundWakeup: opts.onBackgroundWakeup,
    dead: false,
    generation: claudeBinaryGeneration,
  };
  warmWorkers.set(initialKey, worker);

  const decoder = new StringDecoder("utf8");
  let stdoutBuf = "";

  const handleRawLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (typeof obj.session_id === "string" && obj.session_id && obj.session_id !== worker.sessionId) {
      const nextKey = `${worker.configKey}::${obj.session_id}`;
      if (warmWorkers.get(worker.key) === worker) {
        warmWorkers.delete(worker.key);
      }
      const existing = warmWorkers.get(nextKey);
      if (
        existing &&
        existing !== worker &&
        !existing.busy &&
        !existing.unsolicitedInFlight &&
        pruneStaleBackgroundTasks(existing) === 0
      ) {
        disposeWorker(existing);
      }
      worker.sessionId = obj.session_id;
      worker.key = nextKey;
      warmWorkers.set(nextKey, worker);
    }

    // Track Claude background tasks (Bash run_in_background, background Agent, Monitor, ScheduleWakeup)
    if (obj.type === "system" && obj.subtype === "task_started" && typeof obj.task_id === "string") {
      worker.activeBackgroundTasks.set(obj.task_id, Date.now());
      if (worker.idleTimer) {
        clearTimeout(worker.idleTimer);
        worker.idleTimer = null;
      }
    } else if (
      obj.type === "system" &&
      obj.subtype === "task_updated" &&
      typeof obj.task_id === "string" &&
      typeof obj.status === "string" &&
      TERMINAL_BG_STATUSES.has(obj.status.toLowerCase())
    ) {
      worker.activeBackgroundTasks.delete(obj.task_id);
      if (!worker.activeTurn && !worker.busy && !worker.unsolicitedInFlight && pruneStaleBackgroundTasks(worker) === 0) {
        scheduleWorkerIdle(worker);
      }
    } else if (obj.type === "system" && obj.subtype === "task_notification") {
      const taskId = typeof obj.task_id === "string" ? obj.task_id : undefined;
      if (taskId) worker.activeBackgroundTasks.delete(taskId);
      const summary = typeof obj.summary === "string" ? obj.summary : undefined;
      worker.lastBgNotification = { taskId, summary };
      if (!worker.activeTurn && !worker.busy && !worker.unsolicitedInFlight && pruneStaleBackgroundTasks(worker) === 0) {
        scheduleWorkerIdle(worker);
      }
    }

    if (worker.activeTurn) {
      worker.activeTurn.onLine(obj);
      return;
    }

    // Drain rejected unsolicited turn until its terminal result so stdin/stdout never interleave
    if (worker.unsolicitedInFlight) {
      if (obj.type === "control_request") {
        sendControlDeny(worker, obj, "비활성 세션의 백그라운드 권한 요청이 거부되었습니다.");
      } else if (obj.type === "result") {
        worker.unsolicitedInFlight = false;
        scheduleWorkerIdle(worker);
      }
      return;
    }

    // Unsolicited async follow-up turn triggered by a completed background task
    const isAsyncTurnEvent =
      obj.type === "stream_event" ||
      obj.type === "assistant" ||
      obj.type === "control_request" ||
      obj.type === "result" ||
      (obj.type === "system" && obj.subtype === "status" && (obj.status === "requesting" || obj.status === "compacting"));

    if (isAsyncTurnEvent) {
      const note = worker.lastBgNotification;
      worker.lastBgNotification = null;
      const sink = worker.onBackgroundWakeup
        ? worker.onBackgroundWakeup({
            summary: note?.summary,
            taskId: note?.taskId,
            sessionId: worker.sessionId,
          })
        : null;
      if (sink) {
        worker.busy = true;
        worker.lastUsedAt = Date.now();
        worker.stderrBuf = "";
        if (worker.idleTimer) {
          clearTimeout(worker.idleTimer);
          worker.idleTimer = null;
        }
        const bgHandle = attachTurnHandler(worker, {
          model: worker.model,
          initialSessionId: worker.sessionId,
          signal: sink.signal,
          onInit: sink.onInit,
          onDelta: sink.onDelta,
          onThinking: sink.onThinking,
          onTool: sink.onTool,
          onCompactState: sink.onCompactState,
          onPermissionRequest: sink.onPermissionRequest,
          onSettled: sink.onComplete,
        });
        bgHandle.onLine(obj);
      } else {
        if (obj.type === "control_request") {
          sendControlDeny(worker, obj, "비활성 세션의 백그라운드 권한 요청이 거부되었습니다.");
        }
        if (obj.type !== "result") {
          worker.unsolicitedInFlight = true;
        }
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
    for (const line of lines) handleRawLine(line);
  });

  child.stderr.on("data", (chunk: Buffer) => {
    worker.stderrBuf += chunk.toString("utf8");
    if (worker.stderrBuf.length > 100_000) worker.stderrBuf = worker.stderrBuf.slice(-100_000);
  });

  const handleClose = (code: number | null) => {
    const rest = decoder.end();
    if (rest) stdoutBuf += rest;
    if (stdoutBuf.trim()) handleRawLine(stdoutBuf);
    stdoutBuf = "";
    worker.dead = true;
    worker.unsolicitedInFlight = false;
    worker.activeBackgroundTasks.clear();
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }
    if (warmWorkers.get(worker.key) === worker) {
      warmWorkers.delete(worker.key);
    }
    const turn = worker.activeTurn;
    worker.activeTurn = null;
    turn?.onExit(code, worker.stderrBuf);
  };

  child.on("close", (code) => handleClose(code));
  child.on("error", (err) => {
    worker.stderrBuf += `\n${describeSpawnError(err, opts.cwd)}`;
    handleClose(1);
  });

  return worker;
}

function findActiveClaudeWorker(
  threadId: string | null | undefined,
  sessionId: string | null | undefined
): WarmClaudeWorker | undefined {
  for (const w of warmWorkers.values()) {
    if (
      w.dead ||
      !w.busy ||
      !w.activeTurn ||
      w.child.exitCode !== null ||
      w.child.killed ||
      !w.child.stdin.writable ||
      w.child.stdin.destroyed
    ) {
      continue;
    }
    if (threadId && w.threadId === threadId) return w;
    if (sessionId && w.sessionId === sessionId) return w;
  }
  return undefined;
}

export function canSteerClaudeSession(
  threadId: string | null | undefined,
  sessionId: string | null | undefined
): boolean {
  return Boolean(findActiveClaudeWorker(threadId, sessionId));
}

export async function runClaudeAdapter(opts: AdapterRunOptions): Promise<AdapterRunResult> {
  if (opts.steer && !opts.forkSession && opts.role === "primary") {
    const runningWorker = findActiveClaudeWorker(opts.threadId, opts.sessionId);
    if (runningWorker?.activeTurn) {
      runningWorker.lastUsedAt = Date.now();
      return new Promise<AdapterRunResult>((resolve) => {
        runningWorker.activeTurn!.retarget({
          model: opts.model || runningWorker.model || "sonnet",
          initialSessionId: opts.sessionId ?? runningWorker.sessionId,
          signal: opts.signal,
          onInit: opts.onInit,
          onDelta: opts.onDelta,
          onThinking: opts.onThinking,
          onTool: opts.onTool,
          onPermissionRequest: opts.onPermissionRequest,
          onSettled: resolve,
        });
        try {
          const payload = JSON.stringify({
            type: "user",
            message: { role: "user", content: buildClaudeUserContent(opts.prompt, opts.images) },
          });
          runningWorker.child.stdin.write(`${payload}\n`);
        } catch (err) {
          disposeWorker(runningWorker);
          resolve({
            sessionId: runningWorker.sessionId,
            response: err instanceof Error ? err.message : "Claude 중간 전달 실패",
            thinkingText: "",
            toolEvents: [],
            usage: { duration_ms: 0 },
            isError: true,
            aborted: false,
            errorMessage: err instanceof Error ? err.message : "Claude 중간 전달 실패",
          });
        }
      });
    }
  }

  const configKey = buildConfigKey(opts);
  const lookupKey = opts.sessionId && !opts.forkSession ? `${configKey}::${opts.sessionId}` : null;

  let worker = lookupKey ? warmWorkers.get(lookupKey) : undefined;
  if (
    worker &&
    (worker.dead ||
      worker.busy ||
      worker.unsolicitedInFlight ||
      worker.child.exitCode !== null ||
      worker.child.killed)
  ) {
    if (worker.dead) warmWorkers.delete(worker.key);
    worker = undefined;
  }
  if (worker && isWorkerStale(worker) && canRecycleWorker(worker)) {
    disposeWorker(worker);
    worker = undefined;
  }

  if (!worker) {
    worker = spawnWarmClaudeWorker(opts, configKey);
  } else {
    worker.busy = true;
    worker.threadId = opts.threadId ?? worker.threadId;
    worker.lastUsedAt = Date.now();
    worker.stderrBuf = "";
    if (opts.onBackgroundWakeup !== undefined) {
      worker.onBackgroundWakeup = opts.onBackgroundWakeup;
    }
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }
  }

  const activeWorker = worker;
  return new Promise<AdapterRunResult>((resolve) => {
    const handle = attachTurnHandler(activeWorker, {
      model: opts.model || "sonnet",
      initialSessionId: opts.forkSession ? null : (opts.sessionId ?? activeWorker.sessionId),
      signal: opts.signal,
      onInit: opts.onInit,
      onDelta: opts.onDelta,
      onThinking: opts.onThinking,
      onTool: opts.onTool,
      onCompactState: opts.onCompactState,
      onPermissionRequest: opts.onPermissionRequest,
      onSettled: resolve,
    });

    try {
      const payload = JSON.stringify({
        type: "user",
        message: { role: "user", content: buildClaudeUserContent(opts.prompt, opts.images) },
      });
      activeWorker.child.stdin.write(`${payload}\n`);
    } catch (err) {
      handle.failEarly(err instanceof Error ? err.message : "Claude 입력 전송 실패");
    }
  });
}
