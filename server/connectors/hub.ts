// Between an outside chat service and bots: who may ask, which conversation a message continues, and what goes back.
// Nothing here knows about a particular service; each implements ConnectorTransport.

import os from "node:os";
import { createBotThread } from "../bot-routes.js";
import type { BridgeDB } from "../db.js";
import type { Orchestrator } from "../orchestrator.js";
import { redactSecrets } from "../secrets.js";
import type { ConnectorSettings } from "../settings.js";
import { buildFallbackTitle } from "../title-gen.js";
import type { ProjectRecord, ThreadRecord, TurnRecord } from "../types.js";
import type { ConversationRow } from "./store.js";
import { cleanText } from "../untrusted.js";
import { RetryLater, type ConnectorId, type ConnectorTransport, type Destination, type InboundAction, type InboundMessage } from "./types.js";

export const MAX_AGE_MS = 24 * 60 * 60_000;
const COMPANY_GROUP = "회사";
const MAX_COMMAND = 2_500;
const WORK_BOT = "이 봇은 회사 프로젝트를 맡고 있거나 맡은 적이 있어 여기서는 쓸 수 없습니다. 메신저에는 다른 봇을 연결해 주세요.";

export interface HubDeps {
  db: BridgeDB;
  orchestrator: Orchestrator;
  transport: ConnectorTransport;
  config: () => ConnectorSettings;
  /** Values that must never leave, whatever they look like (the connector's own tokens). */
  knownSecrets: () => string[];
  /** Same path as POST /api/threads/:id/messages, following the user's steer/queue setting. */
  submit: (threadId: string, prompt: string) => { queued: boolean };
  isQueued: (threadId: string) => boolean;
  /** A scheduled check that found nothing, or failed again: kept in Bridge, not sent. */
  isQuiet?: (threadId: string, turn: TurnRecord) => boolean;
  /** Sends a message that was waiting when the server stopped. */
  resumeQueue: (threadId: string) => void;
  log?: (msg: string) => void;
}

export type Outcome = "ignored" | "duplicate" | "stale" | "refused" | "answered" | "accepted";

/** "@name" on the first line picks another project. Longest name wins, so "app" does not shadow "app server". */
export function takeProject(text: string, projects: ProjectRecord[]): { project?: ProjectRecord; unknown?: string; rest: string } {
  if (!text.startsWith("@")) return { rest: text };
  const body = text.slice(1);
  const lower = body.toLowerCase();
  const hit = projects
    .filter((p) => lower.startsWith(p.name.toLowerCase()) && !/^[\p{L}\p{N}_-]/u.test(body.slice(p.name.length)))
    .sort((a, b) => b.name.length - a.name.length)[0];
  if (hit) return { project: hit, rest: body.slice(hit.name.length).replace(/^[\s:,]+/, "") };
  return { unknown: body.split(/\s/)[0] ?? "", rest: text };
}

/** Every session under this one. */
function sessionsBelow(threadId: string, threads: ThreadRecord[]): ThreadRecord[] {
  const out: ThreadRecord[] = [];
  const seen = new Set([threadId]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const t of threads) {
      if (!t.parent_thread_id || seen.has(t.id) || !seen.has(t.parent_thread_id)) continue;
      seen.add(t.id);
      out.push(t);
      grew = true;
    }
  }
  return out;
}

export class ConnectorHub {
  /** Buttons on screen in the service, by request id. */
  private asks = new Map<string, { threadId: string; channel: string; messageTs: string | null; title: string; outcome?: string }>();
  private pumping = false;
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;
  private offs: Array<() => void> = [];
  private active = false;
  /** The service, which is also the source of the turns that came in through it. */
  private readonly id: ConnectorId;
  private readonly key: string;

  constructor(private deps: HubDeps) {
    this.id = deps.transport.id;
    this.key = deps.transport.key;
  }

  private get store() {
    return this.deps.db.connectors;
  }

  start() {
    if (this.active) return;
    this.active = true;
    const { orchestrator } = this.deps;
    const onCutEnd = this.onCutEnd.bind(this);
    orchestrator.cutEndListeners.add(onCutEnd);
    this.offs = [
      orchestrator.addRunFinishedListener((threadId, turn, aborted) => this.onRunFinished(threadId, turn, aborted)),
      orchestrator.addAnsweredListener((threadId, turn) => this.onAnswer(threadId, turn)),
      () => orchestrator.cutEndListeners.delete(onCutEnd),
      orchestrator.subscribeGlobal((ev) => {
        if (ev.expiredRequestId) this.noteOutcome(ev.expiredRequestId, "답이 없어 만료되었습니다. 실행하지 않았습니다.");
        if ((ev.type === "permission_request" || ev.type === "permission_resolved") && ev.threadId) this.syncRequests(ev.threadId);
      }),
    ];
  }

  stop() {
    this.active = false;
    for (const off of this.offs.splice(0)) off();
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    this.pumpTimer = null;
    this.asks.clear();
  }

  /** After (re)connecting: send what waited, show requests that could not be shown, and explain lost runs. */
  onConnected() {
    this.store.prune();
    for (const conv of this.store.conversations(this.key)) {
      if (!conv.thread_id) continue;
      this.syncRequests(conv.thread_id);
      // Cut off and about to go on by itself: the answer still comes.
      if (this.deps.orchestrator.isRunning(conv.thread_id) || this.deps.db.resume.isWaiting(conv.thread_id)) continue;
      if (this.deps.isQueued(conv.thread_id) && !this.deps.db.resume.isOpen(conv.thread_id)) {
        this.deps.resumeQueue(conv.thread_id);
      } else if (this.unanswered(conv)) {
        this.stopped(conv, "Bridge가 다시 시작되어 하던 일이 멈췄습니다.");
      }
    }
    this.pump();
  }

  private stopped(conv: ConversationRow, what: string) {
    this.reply(conv, `${what} ${this.deps.transport.replyHow} 이어서 합니다.`);
    this.store.touchConversation(conv, new Date().toISOString());
  }

  /** The answer was held back because the work was to go on by itself, and now it will not. */
  private onCutEnd(threadId: string, how: "offered" | "dropped") {
    const conv = this.store.conversationByThread(this.key, threadId);
    if (conv && this.unanswered(conv)) this.stopped(conv, how === "dropped" ? "Bridge에서 작업을 멈췄습니다." : "하던 일이 끝나기 전에 멈췄습니다.");
  }

  // ------------------------------------------------------------------ in

  private allowed(userId: string): boolean {
    return this.deps.config().allowedUsers.includes(userId);
  }

  private blockedProject(project: ProjectRecord | undefined): boolean {
    return project?.group_name === COMPANY_GROUP && !this.deps.config().allowCompany;
  }

  /** This bot's memory and skills come from company work: it answers only in Bridge. */
  private workOnly(botId: string | null | undefined): boolean {
    return Boolean(botId && !this.deps.config().allowCompany && this.deps.db.isWorkBot(botId));
  }

  /** Synchronous from the claim to the saved turn, so a crash cannot leave a message claimed but never run. */
  handleMessage(raw: InboundMessage, now = Date.now()): Outcome {
    const msg = { ...raw, text: cleanText(raw.text) };
    // Not allowed: nothing is stored, answered or counted.
    if (!this.allowed(msg.userId)) return "ignored";
    if (!this.store.claim(this.key, msg.channel, msg.ts, msg.eventId)) return "duplicate";
    if (now - Number(msg.ts) * 1000 > MAX_AGE_MS) return "stale";
    const to = { channel: msg.channel, rootTs: msg.rootTs };
    const prompt = (text: string) => (msg.note ? `${text}\n\n${msg.note}` : text);
    const refuse = (text: string): Outcome => {
      this.enqueue(to, null, text);
      return "refused";
    };
    if (msg.hasFiles) return refuse("첨부 파일은 받지 못합니다. 내용을 글로 다시 보내 주세요.");
    if (!msg.text.trim()) return "ignored";

    const { db } = this.deps;
    const conv = this.store.conversation(this.key, msg.channel, msg.rootTs);
    if (conv && !conv.thread_id) return refuse("이 대화는 Bridge에서 지워졌습니다. 새 메시지로 다시 시작해 주세요.");
    if (conv?.thread_id) {
      const thread = db.getThread(conv.thread_id)!;
      if (!thread.bot_id) return refuse("이 대화를 맡던 봇이 지워졌습니다. 새 메시지로 다시 시작해 주세요.");
      if (this.blockedProject(db.getProject(thread.project_id))) return refuse("회사 프로젝트의 대화는 여기서 이어 갈 수 없습니다. Bridge에서 이어 가 주세요.");
      if (this.workOnly(thread.bot_id)) return refuse(WORK_BOT);
      if (this.answerQuestion(thread.id, msg.text)) return "answered";
      if (thread.archived) db.updateThread(thread.id, { archived: 0 });
      this.store.touchConversation(conv);
      // Writing instead of pressing a button takes back the open request, as typing in the app does.
      const open = this.deps.orchestrator.getPendingPermissions(thread.id);
      for (const p of open) this.noteOutcome(p.id, "새 메시지를 보내서 취소했습니다.");
      const { queued } = this.deps.submit(thread.id, prompt(msg.text));
      if (queued) for (const p of open) this.noteOutcome(p.id, undefined);
      this.deps.transport.acknowledge(msg, queued);
      return "accepted";
    }

    const bot = db.getBot(this.deps.config().botId);
    if (!bot) return refuse(`연결된 봇이 없습니다. Bridge 설정의 ${this.deps.transport.label}에서 봇을 골라 주세요.`);
    // Its memory and skills come from work, whichever project it is asked about.
    const home = db.getProject(bot.project_id);
    if (this.workOnly(bot.id)) return refuse(WORK_BOT);
    const open = db.listProjects().filter((p) => !this.blockedProject(p));
    const picked = takeProject(msg.text.trim(), open);
    if (picked.unknown !== undefined) {
      return refuse(`"${picked.unknown}" 프로젝트를 찾지 못했습니다. 쓸 수 있는 이름: ${open.map((p) => p.name).join(", ")}`);
    }
    const project = picked.project ?? home;
    if (!project) return refuse("이 봇의 프로젝트를 찾지 못했습니다. Bridge에서 봇 설정을 확인해 주세요.");
    if (!picked.rest.trim()) return refuse("할 일을 함께 적어 주세요.");
    const thread = createBotThread(db, bot, {
      project_id: project.id,
      title: buildFallbackTitle(picked.rest) || bot.name,
      claude_perm_mode: this.deps.config().claudePermMode,
    });
    this.store.addConversation({ connector: this.key, team: msg.team, channel: msg.channel, root_ts: msg.rootTs, user_id: msg.userId, thread_id: thread.id });
    this.deps.orchestrator.emitGlobal({ type: "threads_changed", threadId: thread.id });
    this.deps.transport.acknowledge(msg, this.deps.submit(thread.id, prompt(picked.rest)).queued);
    return "accepted";
  }

  /** A line from Bridge itself, outside any session. */
  say(to: Destination, text: string) {
    this.enqueue(to, null, text);
  }

  /** One note per conversation for messages that waited too long. */
  noticeStale(messages: InboundMessage[]) {
    const byRoot = new Map<string, InboundMessage[]>();
    for (const m of messages) {
      const key = m.rootTs === m.ts ? m.channel : `${m.channel}:${m.rootTs}`;
      byRoot.set(key, [...(byRoot.get(key) ?? []), m]);
    }
    for (const list of byRoot.values()) {
      const last = list[list.length - 1];
      const what = list.length === 1 ? "이 메시지는" : `메시지 ${list.length}건은`;
      this.enqueue({ channel: last.channel, rootTs: last.rootTs }, null, `${what} 하루가 넘게 지나 처리하지 않았습니다. 아직 필요하면 다시 보내 주세요.`);
    }
  }

  /** A single open question that takes free text is answered by simply writing in the thread. */
  private answerQuestion(threadId: string, text: string): boolean {
    const pending = this.deps.orchestrator.getPendingPermissions(threadId);
    const [req] = pending;
    if (pending.length !== 1 || req.kind !== "question" || req.questions?.length !== 1 || !req.questions[0].allowOther) return false;
    this.noteOutcome(req.id, `답함: ${text}`);
    return this.deps.orchestrator.resolvePermission(
      threadId,
      req.id,
      JSON.stringify({ __bridge_answers__: { [req.questions[0].id]: { selected: [], other: text } } })
    );
  }

  async handleAction(action: InboundAction): Promise<void> {
    // Checked again here: the list may have changed since the buttons were sent.
    if (!this.allowed(action.userId)) return;
    const { orchestrator, transport, db } = this.deps;
    const ask = this.asks.get(action.requestId);
    const req = ask ? orchestrator.getPendingPermissions(ask.threadId).find((p) => p.id === action.requestId) : undefined;
    if (!ask || !req || (ask.messageTs && ask.messageTs !== action.messageTs)) {
      await transport.closeRequest(action.channel, action.messageTs, ask?.title ?? "", "이미 끝났거나 시간이 지난 요청입니다.").catch(() => {});
      return;
    }
    const conv = this.store.conversationByThread(this.key, ask.threadId);
    if (!conv || conv.channel !== action.channel || this.blockedProject(db.getProject(db.getThread(ask.threadId)?.project_id ?? ""))) return;

    if ("option" in action.choice) {
      const option = req.options[action.choice.option];
      const single = req.questions?.[0];
      if (req.kind === "question") {
        const picked = single?.options[action.choice.option];
        if (!single || !picked) return;
        this.noteOutcome(req.id, `고름: ${picked.label}`);
        orchestrator.resolvePermission(ask.threadId, req.id, JSON.stringify({ __bridge_answers__: { [single.id]: { selected: [picked.value], other: "" } } }));
      } else if (option) {
        this.noteOutcome(req.id, option.kind.includes("allow") ? "허용했습니다." : "거부했습니다.");
        orchestrator.resolvePermission(ask.threadId, req.id, option.optionId);
      }
      return;
    }
    const answers: Record<string, { selected: string[]; other: string }> = {};
    const labels: string[] = [];
    for (const [i, q] of (req.questions ?? []).entries()) {
      const picks = ((action.choice.answers[i] ?? []).map((n) => q.options[n])).filter(Boolean);
      if (picks.length === 0) {
        this.reply(conv, "모든 질문에 답을 고른 뒤 보내 주세요.");
        return;
      }
      answers[q.id] = { selected: picks.map((p) => p.value), other: "" };
      labels.push(picks.map((p) => p.label).join(", "));
    }
    this.noteOutcome(req.id, `고름: ${labels.join(" / ")}`);
    orchestrator.resolvePermission(ask.threadId, req.id, JSON.stringify({ __bridge_answers__: answers }));
  }

  private noteOutcome(requestId: string, outcome: string | undefined) {
    const ask = this.asks.get(requestId);
    if (ask) ask.outcome = outcome;
  }

  // ------------------------------------------------------------------ out

  /** What leaves this machine: credentials masked, the home folder's name dropped. */
  clean(text: string): string {
    return redactSecrets(text, this.deps.knownSecrets()).split(os.homedir()).join("~");
  }

  /** Messages from the service that no finished run has covered yet. */
  private unanswered(conv: ConversationRow): boolean {
    return this.userTurns(conv).some((t) => t.source_kind === this.id && t.created_at > conv.answered_at);
  }

  private userTurns(conv: ConversationRow): TurnRecord[] {
    return this.deps.db.listRecentTurns(conv.thread_id!, 60).turns.filter((t) => t.role === "user");
  }

  /** The service is listening when it asked something unanswered, or spoke last (reports and wake-ups follow it). */
  private isFollowing(conv: ConversationRow, upTo?: string): boolean {
    // The next queued message may already be a turn when a run ends: it says nothing about the run that ended.
    const spoken = this.userTurns(conv).filter((t) => (!t.source_kind || t.source_kind === this.id) && (!upTo || t.created_at <= upTo));
    if (spoken.some((t) => t.source_kind === this.id && t.created_at > conv.answered_at)) return true;
    return spoken[spoken.length - 1]?.source_kind === this.id;
  }

  /** Why nothing said in this conversation can be sent now, or null. */
  unreachable(threadId: string): string | null {
    if (!this.active) return "연결이 꺼져 있어";
    const conv = this.store.conversationByThread(this.key, threadId);
    return conv && this.allowed(conv.user_id) ? null : "대화하던 사람이 허용 목록에 없어";
  }

  /** Why an answer must stay in Bridge, or null. */
  private withheld(conv: ConversationRow): string | null {
    const { db } = this.deps;
    if (!this.allowed(conv.user_id)) return "";
    const thread = db.getThread(conv.thread_id!);
    if (!thread) return "";
    if (this.deps.config().allowCompany) return null;
    if (this.workOnly(thread.bot_id)) return WORK_BOT;
    // The mark stays with the conversation, also after the company session under it is deleted or moved.
    if (!db.isWorkThread(thread.id) && !sessionsBelow(thread.id, db.listThreads()).some((t) => db.isWorkThread(t.id))) return null;
    return `회사 프로젝트에서 한 일이 들어온 대화라 내용을 보내지 않았습니다. Bridge에서 확인해 주세요. ${this.deps.transport.freshHow} 다른 일은 계속 맡길 수 있습니다.`;
  }

  private onRunFinished(threadId: string, turn: TurnRecord | null, aborted: boolean) {
    const conv = this.store.conversationByThread(this.key, threadId);
    if (!conv || !this.isFollowing(conv, turn?.created_at) || this.deps.db.resume.isWaiting(threadId)) return;
    if (aborted) {
      // Usually a newer message took over; only a real stop is worth a line.
      setTimeout(() => {
        if (!this.active || this.deps.orchestrator.isRunning(threadId) || this.deps.isQueued(threadId)) return;
        const now = this.store.conversationByThread(this.key, threadId);
        if (!now || !this.unanswered(now)) return;
        this.store.touchConversation(now, new Date().toISOString());
        this.reply(now, "Bridge에서 작업을 멈췄습니다.");
      }, 1_000).unref?.();
      return;
    }
    this.answer(conv, turn);
  }

  /** The turn ended with its own answer while a newer message waits: that one gets its own answer later. */
  private onAnswer(threadId: string, turn: TurnRecord) {
    const conv = this.store.conversationByThread(this.key, threadId);
    if (conv && this.isFollowing(conv, turn.created_at)) this.answer(conv, turn);
  }

  private answer(conv: ConversationRow, turn: TurnRecord | null) {
    // A message sent into the running turn is older than the turn that answers it; one still queued is not a turn yet.
    this.store.touchConversation(conv, turn?.created_at ?? new Date().toISOString());
    if (turn && this.deps.isQuiet?.(conv.thread_id!, turn)) return;
    const text = turn ? this.deps.orchestrator.finalText(turn) : "";
    if (!turn || turn.status === "error") {
      this.reply(conv, `오류로 끝내지 못했습니다. 자세한 내용은 Bridge에서 확인해 주세요. ${this.deps.transport.replyHow} 이어서 합니다.`);
      return;
    }
    this.reply(conv, text.trim() || "끝났습니다.");
  }

  private reply(conv: ConversationRow, text: string) {
    const held = this.withheld(conv);
    if (held === "") return;
    this.enqueue({ channel: conv.channel, rootTs: conv.root_ts }, conv.thread_id, held ?? text);
  }

  private enqueue(to: Destination, threadId: string | null, text: string) {
    if (!this.active) return;
    // Mask before splitting, so a credential cannot survive by being cut in two.
    for (const part of this.deps.transport.split(this.clean(text))) {
      this.store.queue({ connector: this.key, channel: to.channel, root_ts: to.rootTs, thread_id: threadId, body: part });
    }
    this.pump();
  }

  private pump() {
    if (this.pumping || !this.active) return;
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    this.pumpTimer = null;
    this.pumping = true;
    void (async () => {
      let retryMs = 0;
      while (this.active) {
        const row = this.store.nextQueued(this.key);
        if (!row) break;
        // The person may have been taken off the list while this waited.
        const holder = row.thread_id ? this.store.conversationByThread(this.key, row.thread_id) : undefined;
        if (holder && !this.allowed(holder.user_id)) {
          this.store.unqueue(row.id);
          continue;
        }
        try {
          await this.deps.transport.sendText({ channel: row.channel, rootTs: row.root_ts }, row.body);
        } catch (err) {
          if (err instanceof RetryLater) {
            retryMs = err.afterMs;
            break;
          }
          this.deps.log?.(`[${this.id}] message dropped: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (this.active) this.store.unqueue(row.id);
      }
      this.pumping = false;
      if (retryMs > 0 && this.active) {
        this.pumpTimer = setTimeout(() => this.pump(), retryMs);
        this.pumpTimer.unref?.();
      }
    })().catch((err) => {
      this.pumping = false;
      this.deps.log?.(`[${this.id}] outbox stopped: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /** Shows new approval requests and questions of a conversation, and closes the ones that are gone. */
  private syncRequests(threadId: string) {
    const { orchestrator, transport } = this.deps;
    const pending = orchestrator.getPendingPermissions(threadId);
    for (const [id, ask] of this.asks) {
      if (ask.threadId !== threadId || pending.some((p) => p.id === id) || !ask.messageTs) continue;
      this.asks.delete(id);
      void transport.closeRequest(ask.channel, ask.messageTs, ask.title, this.clean(ask.outcome ?? "Bridge에서 처리했거나 시간이 지나 닫혔습니다.")).catch(() => {});
    }
    if (pending.length === 0) return;
    const conv = this.store.conversationByThread(this.key, threadId);
    if (!conv || !this.isFollowing(conv) || this.withheld(conv) !== null) return;
    for (const req of pending) {
      if (this.asks.has(req.id)) continue;
      const title = this.clean(req.title);
      const ask = { threadId, channel: conv.channel, messageTs: null as string | null, title };
      this.asks.set(req.id, ask);
      const shown = {
        ...req,
        title,
        // File contents live in detail: never sent. A command is what is being approved, so it is sent whole or not at all.
        detail: undefined,
        command: req.command ? this.clean(req.command) : undefined,
        questions: req.questions?.map((q) => ({
          ...q,
          header: q.header && this.clean(q.header),
          question: this.clean(q.question),
          options: q.options.map((o) => ({ ...o, label: this.clean(o.label), description: o.description && this.clean(o.description) })),
        })),
        options: req.command && req.command.length > MAX_COMMAND ? req.options.map((o) => (o.kind.includes("allow") ? { ...o, kind: "hidden" } : o)) : req.options,
      };
      transport
        .sendRequest({ channel: conv.channel, rootTs: conv.root_ts }, shown)
        .then((ts) => {
          ask.messageTs = ts;
          // Resolved while the message was on its way.
          if (!orchestrator.getPendingPermissions(threadId).some((p) => p.id === req.id)) this.syncRequests(threadId);
        })
        .catch((err) => {
          this.asks.delete(req.id);
          this.deps.log?.(`[${this.id}] request not shown: ${err instanceof Error ? err.message : String(err)}`);
        });
    }
  }
}
