// One TelegramConnector per bot that has a Telegram bot of its own. They share nothing but the database, where each
// keeps to its own key: one that fails, is switched off or is deleted leaves the others running.

import type { ClaudePermMode, ThreadRecord } from "../../types.js";
import type { ConversationRow } from "../store.js";
import type { ConnectorState } from "../types.js";
import { explainTelegramError } from "./api.js";
import { loginTelegram, TelegramConnector, type TelegramDeps } from "./index.js";
import { TELEGRAM_TOKEN, telegramIdOf, telegramKey, type TelegramLink } from "./links.js";

/** Said to the user as it is. */
export class TelegramSetupError extends Error {}

/** What windows see: everything but the token. */
export interface TelegramView {
  botId: string;
  botName: string;
  state: ConnectorState;
  detail: string;
  account: string;
  connectedAt: string | null;
  allowedUsers: string[];
  allowCompany: boolean;
  claudePermMode: ClaudePermMode;
  /** There is a conversation that a schedule can report in. */
  talked: boolean;
}

type Deps = Omit<TelegramDeps, "botId" | "key" | "link" | "allowUser">;

const NOT_LINKED = "이 봇에는 텔레그램이 연결되어 있지 않습니다.";
const WORK = "회사 프로젝트를 맡고 있거나 맡은 적이 있는 봇은 텔레그램에 연결할 수 없습니다.";

export class TelegramConnectors {
  private byBot = new Map<string, TelegramConnector>();
  /** Bots being deleted. */
  private paused = new Set<string>();

  constructor(private deps: Deps) {}

  private get links() {
    return this.deps.db.telegramLinks;
  }

  private get store() {
    return this.deps.db.connectors;
  }

  /** Call once when the server starts. */
  start() {
    for (const link of this.links.list()) this.open(link);
  }

  stop() {
    for (const c of this.byBot.values()) c.stop();
    this.byBot.clear();
  }

  private open(link: TelegramLink) {
    const { botId } = link;
    const key = telegramKey(link);
    // Work left over from a connection that was removed or replaced must not go on with what is there now.
    const now = () => (this.byBot.get(botId) === connector && !this.paused.has(botId) ? this.links.get(botId) : undefined);
    const connector: TelegramConnector = new TelegramConnector({
      ...this.deps,
      log: (msg) => this.deps.log?.(`${msg} (bot ${botId.slice(0, 8)})`),
      botId,
      key,
      link: now,
      allowUser: (userId) => {
        const cur = now();
        if (cur) this.update(botId, { allowedUsers: [...cur.allowedUsers, userId] });
      },
    });
    this.byBot.set(botId, connector);
    connector.sync();
  }

  /** Why this bot cannot have this Telegram bot, or null. */
  private refusal(botId: string, token: string): string | null {
    const { db } = this.deps;
    if (!db.getBot(botId) || this.paused.has(botId)) return "봇을 찾을 수 없습니다.";
    if (db.isWorkBot(botId) && !this.links.get(botId)?.allowCompany) return WORK;
    const taken = this.links.list().find((l) => l.telegramId === telegramIdOf(token) && l.botId !== botId);
    if (taken) return `이 토큰의 텔레그램 봇은 이미 "${db.getBot(taken.botId)?.name}" 봇이 쓰고 있습니다. BotFather에서 /newbot으로 하나 더 만들어 주세요.`;
    return null;
  }

  /** A new connection, or a new token for one. Nothing is saved unless Telegram accepts the token. */
  async connect(botId: string, token: string): Promise<void> {
    if (!TELEGRAM_TOKEN.test(token)) throw new TelegramSetupError("123456789:AA... 모양의 토큰을 넣어 주세요.");
    const refuse = () => {
      const why = this.refusal(botId, token);
      if (why) throw new TelegramSetupError(why);
    };
    refuse();
    try {
      await loginTelegram(token);
    } catch (err) {
      throw new TelegramSetupError(explainTelegramError(err));
    }
    // Things may have changed while Telegram answered.
    refuse();
    const cur = this.links.get(botId);
    if (cur && cur.telegramId === telegramIdOf(token)) {
      this.links.update(botId, { token });
      this.byBot.get(botId)?.sync();
      return;
    }
    // Another Telegram bot is another chat: nobody has pressed Start there yet, so nobody is carried over.
    if (cur) this.disconnect(botId);
    this.links.add({ botId, token, allowedUsers: [], allowCompany: cur?.allowCompany ?? false, claudePermMode: cur?.claudePermMode ?? "acceptEdits" });
    this.open(this.links.get(botId)!);
  }

  update(botId: string, patch: Partial<Pick<TelegramLink, "allowedUsers" | "allowCompany" | "claudePermMode">>) {
    if (!this.links.get(botId)) throw new TelegramSetupError(NOT_LINKED);
    this.links.update(botId, patch);
    this.byBot.get(botId)?.sync();
  }

  /** Stops receiving and forgets the token. Its conversations stay in Bridge. */
  disconnect(botId: string) {
    this.byBot.get(botId)?.stop();
    this.byBot.delete(botId);
    this.paused.delete(botId);
    const link = this.links.get(botId);
    if (!link) return;
    const key = telegramKey(link);
    this.store.clearQueue(key);
    // What is written meanwhile is not picked up when the same Telegram bot is connected again.
    this.store.forgetChannels(key);
    this.store.settle(key);
    this.links.remove(botId);
  }

  /** While a bot is being deleted nothing new may start. `resume` when it stays after all. */
  pause(botId: string) {
    this.paused.add(botId);
    this.byBot.get(botId)?.stop();
  }

  resume(botId: string) {
    this.paused.delete(botId);
    this.byBot.get(botId)?.sync();
  }

  views(): TelegramView[] {
    return this.links.list().map((link) => {
      const { state, detail, account, connectedAt } = this.byBot.get(link.botId)!.status();
      const silent = this.deps.db.isWorkBot(link.botId) && !link.allowCompany;
      return {
        botId: link.botId,
        botName: this.deps.db.getBot(link.botId)?.name ?? "",
        state,
        detail: silent ? "회사 프로젝트를 맡은 적이 있는 봇이라 텔레그램에서는 답하지 않습니다." : detail,
        account,
        connectedAt,
        allowedUsers: link.allowedUsers,
        allowCompany: link.allowCompany,
        claudePermMode: link.claudePermMode,
        talked: this.latest(link.botId) !== undefined,
      };
    });
  }

  private connector(botId: string): TelegramConnector {
    const c = this.byBot.get(botId);
    if (!c) throw new TelegramSetupError(NOT_LINKED);
    return c;
  }

  createLink(botId: string) {
    return this.connector(botId).createLink();
  }

  test(botId: string) {
    return this.connector(botId).test();
  }

  /** The bot's own conversations there, latest first. null: it has no connection. */
  conversations(botId: string): ConversationRow[] | null {
    const link = this.links.get(botId);
    return link ? this.store.conversations(telegramKey(link)) : null;
  }

  private latest(botId: string): ThreadRecord | undefined {
    for (const c of this.conversations(botId) ?? []) {
      const thread = c.thread_id ? this.deps.db.getThread(c.thread_id) : undefined;
      if (thread?.bot_id === botId && !thread.archived) return thread;
    }
    return undefined;
  }

  unreachable(threadId: string): string | null {
    const botId = this.deps.db.getThread(threadId)?.bot_id;
    const c = botId ? this.byBot.get(botId) : undefined;
    return c ? c.unreachable(threadId) : "연결이 꺼져 있어";
  }
}
