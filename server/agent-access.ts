// What a program started by an agent may do over the local API. The user's windows are not limited.
//
// Agents get what the bridge MCP tools need and nothing that decides on the user's behalf: approving a request,
// changing settings, permissions, bots, schedules or files stays with the user. A bot and the sessions under it are
// limited further, to their own sessions: they read text from outside and may be talked into things.

import type { Caller } from "./caller.js";
import type { BridgeDB } from "./db.js";
import { decideSessionClose } from "./session-permissions.js";
import type { ClaudePermMode, ThreadRecord } from "./types.js";

/** Narrow to wide. A session may hand its work only to one that may do as much as itself, or less. */
const PERM_ORDER: ClaudePermMode[] = ["plan", "dontAsk", "acceptEdits", "auto", "bypassPermissions"];
export const narrowerMode = (a: ClaudePermMode, b: ClaudePermMode): ClaudePermMode => (PERM_ORDER.indexOf(a) <= PERM_ORDER.indexOf(b) ? a : b);

/**
 * Only Claude sessions keep to a permission mode here: Codex and Gemini run commands on their own. A session that
 * has to ask may not hand its work to one that does not.
 */
export function refuseHandOff(from: ThreadRecord, provider: string): string | null {
  if (from.primary_provider !== "claude" || provider === "claude" || from.claude_perm_mode === "bypassPermissions") return null;
  return `이 세션은 명령을 실행하기 전에 물어보는 권한이라, 묻지 않고 실행하는 ${provider} 세션에는 맡길 수 없습니다. provider를 claude로 지정하세요.`;
}

export interface AgentScope {
  /** The session the call comes from. null: an agent process that serves many sessions and did not say which. */
  threadId: string | null;
  thread: ThreadRecord | null;
  /** Set for a bot's conversation and every session under it: the topmost such conversation. */
  botRoot: ThreadRecord | null;
}

/**
 * `claimed` comes with the request. It counts only below a process that serves many sessions (agy), and only for a
 * session such a process can be serving: a Claude session always has a process of its own.
 */
export function agentScope(db: BridgeDB, caller: Extract<Caller, { kind: "agent" }>, claimed: string | undefined): AgentScope {
  const named = caller.shared && claimed ? db.getThread(claimed.toLowerCase()) : undefined;
  const thread = (caller.threadId ? db.getThread(caller.threadId) : named?.primary_provider === "claude" ? null : named) ?? null;
  let botRoot: ThreadRecord | null = null;
  const seen = new Set<string>();
  for (let at = thread; at && !seen.has(at.id); at = (at.parent_thread_id && db.getThread(at.parent_thread_id)) || null) {
    seen.add(at.id);
    if (at.bot_id) botRoot = at;
  }
  return { threadId: thread?.id ?? null, thread, botRoot };
}

/** The bot conversation and every session under it. */
export function inBotTree(db: BridgeDB, root: ThreadRecord, threadId: string): boolean {
  const seen = new Set<string>();
  for (let at = db.getThread(threadId); at && !seen.has(at.id); at = at.parent_thread_id ? db.getThread(at.parent_thread_id) : undefined) {
    if (at.id === root.id) return true;
    seen.add(at.id);
  }
  return false;
}

/** A bot's conversation, or a session somewhere below one. */
export function underBot(db: Pick<BridgeDB, "getThread">, threadId: string): boolean {
  const seen = new Set<string>();
  for (let at = db.getThread(threadId); at && !seen.has(at.id); at = at.parent_thread_id ? db.getThread(at.parent_thread_id) : undefined) {
    if (at.bot_id) return true;
    seen.add(at.id);
  }
  return false;
}

/**
 * The conversation of a personal bot, at or above this session, that no company work has reached yet. The mark such
 * work leaves goes up to it and is for good: it would shut the bot's talk with the user out of its memory and the
 * messenger.
 */
export function personalBotAbove(db: BridgeDB, threadId: string): ThreadRecord | null {
  const seen = new Set<string>();
  for (let at = db.getThread(threadId); at && !seen.has(at.id); at = at.parent_thread_id ? db.getThread(at.parent_thread_id) : undefined) {
    if (at.bot_id && !db.isWorkBot(at.bot_id) && !db.isWorkThread(at.id)) return at;
    seen.add(at.id);
  }
  return null;
}

/**
 * What an agent does not get to see: a bot that looks after company work, unless the agent does company work itself (its
 * session is marked, or works for such a bot). The user's own windows and phones have no scope and see everything.
 */
export function hiddenBots(db: BridgeDB, scope: AgentScope | undefined): (botId: string | null | undefined) => boolean {
  if (!scope || (scope.thread && db.isWorkThread(scope.thread.id)) || (scope.botRoot?.bot_id && db.isWorkBot(scope.botRoot.bot_id))) return () => false;
  return (botId) => Boolean(botId && db.isWorkBot(botId));
}
const HIDDEN = "회사 일을 맡은 봇의 내용은 회사 일을 하는 세션에서만 볼 수 있습니다.";

/** A conversation of such a bot in a list: that it is there and whether it runs, so that Main can still close it. */
export const hiddenThread = <T extends ThreadRecord>(t: T): T => ({ ...t, title: "회사 일을 맡은 봇의 대화", primary_sid: null, verifier_sid: null, worktree_path: null, worktree_branch: null });

const OWN = /^\/api\/threads\/([^/]+)\/(session-links|inbox|surfaces|bot-memory|bot-skill|bot-search|neon|neon-ask|neon-answer)$/;
const USER_ONLY = "이 작업은 사용자가 Bridge 화면에서 직접 해야 합니다. 에이전트가 띄운 프로그램에서는 할 수 없습니다.";
const UNKNOWN = "어느 세션에서 부르는지 알 수 없어 보여 주지 않았습니다.";
const NOT_YOURS = "이 봇의 대화와 그 하위 세션만 다룰 수 있습니다.";

/** Why the call is refused, or null. `body` is the parsed JSON of a write, if any. */
export function refuseAgentCall(db: BridgeDB, scope: AgentScope, method: string, reqPath: string, body: Record<string, unknown>): string | null {
  const target = decodeURIComponent(reqPath.match(/^\/api\/threads\/([^/]+)/)?.[1] ?? "").toLowerCase();
  const foreign = Boolean(scope.botRoot && target && !inBotTree(db, scope.botRoot, target));
  // Which devices may come in, and the numbers of those that ask: not even to look at.
  if (/^\/api\/devices?(?:[/-]|$)/i.test(reqPath)) return USER_ONLY;

  if (method === "GET" || method === "HEAD") {
    // A program that cut itself loose may come from a bot: it gets what an installer needs to see and no more.
    if (!scope.threadId) return reqPath === "/api/health" ? null : UNKNOWN;
    const bot = decodeURIComponent(reqPath.match(/^\/api\/bots\/([^/]+)/)?.[1] ?? "");
    if (hiddenBots(db, scope)(bot || db.getThread(target)?.bot_id)) return HIDDEN;
    if (!scope.botRoot) return null;
    if (/^\/api\/(?:health|projects|threads)$/.test(reqPath)) return null;
    return target && !foreign ? null : NOT_YOURS;
  }

  const own = reqPath.match(OWN);
  if (method === "POST" && own) {
    if (target !== scope.threadId) return "다른 세션의 이름으로는 부를 수 없습니다.";
    // Neon reads files anywhere without asking. A bot has to ask, so it must not get at them through it.
    if (own[2].startsWith("neon") && scope.botRoot) return "봇의 대화와 그 하위 세션에서는 Neon을 쓸 수 없습니다.";
    // Closing takes words out of the user's sight: theirs to do.
    if (own[2] === "neon" && body.open !== true) return USER_ONLY;
    return null;
  }
  if (method === "POST" && reqPath === "/api/threads") {
    if (!scope.threadId) return "어느 세션에서 부르는지 알 수 없어 새 세션을 만들지 않았습니다.";
    const parent = typeof body.parent_thread_id === "string" ? body.parent_thread_id : "";
    return scope.botRoot && !inBotTree(db, scope.botRoot, parent) ? NOT_YOURS : null;
  }
  if (method === "POST" && /^\/api\/threads\/[^/]+\/messages$/.test(reqPath)) {
    if (!scope.threadId) return "보낸 세션을 알 수 없어 메시지를 받지 않았습니다.";
    if (target === scope.threadId) return "자기 세션에는 메시지를 보낼 수 없습니다.";
    // The second agent of a pair takes words from the user and from the main agent beside it, from nobody else.
    if (body.target !== undefined && body.target !== "primary") return "다른 세션의 검증 에이전트에게는 메시지를 보낼 수 없습니다.";
    return foreign ? NOT_YOURS : null;
  }
  if (method === "POST" && /^\/api\/bots\/[^/]+\/ask$/.test(reqPath)) {
    if (!scope.threadId) return "어느 세션에서 부르는지 알 수 없어 봇에게 맡기지 않았습니다.";
    return scope.botRoot ? "봇은 다른 봇을 부를 수 없습니다." : null;
  }
  const closing =
    (method === "POST" && /^\/api\/threads\/[^/]+\/abort$/.test(reqPath)) ||
    (method === "DELETE" && /^\/api\/threads\/[^/]+$/.test(reqPath)) ||
    (method === "PATCH" && /^\/api\/threads\/[^/]+$/.test(reqPath) && Object.keys(body).length === 1 && body.archived === true);
  if (closing) {
    // Its reason names the session.
    const hidden = hiddenBots(db, scope);
    const d = decideSessionClose({ callerThreadId: scope.threadId, targetThreadId: target, threads: db.listThreads().map((t) => (hidden(t.bot_id) ? hiddenThread(t) : t)), projects: db.listProjects() });
    return d.ok ? null : d.reason;
  }
  return USER_ONLY;
}
