import crypto from "node:crypto";
import type { BridgeDB } from "../../db.js";
import type { PermissionRequestItem } from "../../types.js";
import { getSettings, type ConnectorSettings } from "../../settings.js";
import { ConnectorHub, MAX_AGE_MS, type HubDeps } from "../hub.js";
import { cleanText, quoteForwarded } from "../../untrusted.js";
import { HEARD_NOTE, transcribe, VOICE_MAX_BYTES, VOICE_MAX_SECONDS, VoiceError, voiceError, voiceRefusal } from "../../voice.js";
import { clip, splitAnswer } from "../shared.js";
import { RetryLater, type ConnectorStatus, type ConnectorTransport, type InboundMessage } from "../types.js";
import { explainTelegramError, telegramApiBase, telegramClient, telegramFile, TelegramError, type TelegramCall } from "./api.js";
import type { TelegramLink } from "./links.js";
import { messageIdOf, PART_LIMIT, readMessage, readPress, requestMessage, stamp, toHtml, type TelegramMessage, type TelegramUpdate } from "./format.js";

const ID = "telegram";
/** Telegram asks for at most one message per second in a chat. */
const SEND_GAP_MS = 1_050;
const POLL_S = 30;
const PAIR_MS = 10 * 60_000;
/** Another poll with the same token. After a restart the old one may still be ending, so it is worth a few tries. */
const CONFLICT_TRIES = 4;
const WAIT_MS = process.env.NODE_TEST_CONTEXT ? 20 : 1_000;
const HELP = "할 일을 적어 주세요. 대화는 계속 이어지고, /new를 보내면 새 대화를 시작합니다.";

export interface TelegramDeps extends Omit<HubDeps, "transport" | "config" | "knownSecrets"> {
  db: BridgeDB;
  /** The Bridge bot that answers. */
  botId: string;
  /** See telegramKey. */
  key: string;
  /** This bot's connection as saved now. undefined once it was removed. */
  link: () => TelegramLink | undefined;
  /** Adds a person to the list of this connection. */
  allowUser: (userId: string) => void;
}

/** The Telegram bot's name, after checking that no other service receives its messages. Reads no messages. */
export async function loginTelegram(token: string, api = telegramClient(token, telegramApiBase())): Promise<string> {
  const me = await api<{ username: string }>("getMe");
  const hook = await api<{ url?: string }>("getWebhookInfo");
  if (hook.url) throw new Error("이 봇은 다른 서비스가 쓰고 있습니다(webhook이 켜져 있음). BotFather에서 Bridge가 쓸 봇을 따로 만들어 주세요.");
  return me.username;
}

const nowStamp = () => stamp(Math.floor(Date.now() / 1000));
const sleep = (ms: number) => new Promise<void>((r) => void setTimeout(r, ms).unref?.());

/**
 * The Telegram bot of one Bridge bot. One private chat is one conversation of the Bridge bot until /new.
 * connector_channels: since_ts is when the person was allowed or the connector switched on (older messages are not
 * taken), last_ts is where the current conversation starts.
 */
export class TelegramConnector {
  private hub: ConnectorHub;
  private api: TelegramCall | null = null;
  private state: ConnectorStatus = { id: ID, state: "off", detail: "", account: "", connectedAt: null };
  private abort: AbortController | null = null;
  private run = 0;
  private lastSend = 0;
  private pairing: { code: string; until: number; timer: ReturnType<typeof setTimeout> } | null = null;
  /** Requests on screen, by the short name used in button data. */
  private asks = new Map<string, { req: PermissionRequestItem; picks: number[][] }>();
  private lastAlbum = "";
  /** The token the running connection uses. */
  private token = "";

  constructor(private deps: TelegramDeps) {
    this.hub = new ConnectorHub({
      ...deps,
      transport: this.transport(),
      config: () => this.config(),
      knownSecrets: () => [...this.deps.db.telegramLinks.list().map((l) => l.token), getSettings().voice.geminiKey],
    });
  }

  private config(): ConnectorSettings {
    const link = this.deps.link();
    return { botId: this.deps.botId, allowedUsers: link?.allowedUsers ?? [], allowCompany: link?.allowCompany ?? false, claudePermMode: link?.claudePermMode ?? "acceptEdits" };
  }

  private get store() {
    return this.deps.db.connectors;
  }

  private log(msg: string) {
    this.deps.log?.(`[telegram] ${msg}`);
  }

  unreachable(threadId: string): string | null {
    return this.hub.unreachable(threadId);
  }

  status(): ConnectorStatus {
    return { ...this.state };
  }

  /** Brings the connection in line with what is saved. One nobody can use makes no request and leaves no timer. */
  sync() {
    const link = this.deps.link();
    if (!link) return this.stop();
    // Messages written before a person was allowed are not picked up later.
    this.store.forgetChannels(this.deps.key, link.allowedUsers);
    if (link.allowedUsers.length === 0 && !this.pairing) {
      this.stop();
      this.state = { id: ID, state: "setup", detail: "아직 연결한 사람이 없습니다. 내 텔레그램을 연결해 주세요.", account: "", connectedAt: null };
      return;
    }
    for (const user of link.allowedUsers) this.store.addChannel({ connector: this.deps.key, team: "", channel: user, user_id: user, since_ts: nowStamp() });
    if (this.api && this.token === link.token) return;
    this.stopPolling();
    void this.start(link.token, this.run);
  }

  restart() {
    this.stopPolling();
    this.sync();
  }

  stop() {
    this.stopPolling();
    this.endPairing();
  }

  private stopPolling() {
    this.run += 1;
    this.abort?.abort();
    this.abort = null;
    this.api = null;
    this.asks.clear();
    this.hub.stop();
  }

  private fail(err: unknown) {
    const detail = explainTelegramError(err);
    this.log(`stopped: ${detail}`);
    this.stop();
    this.state = { id: ID, state: "error", detail, account: "", connectedAt: null };
  }

  private async start(token: string, run: number) {
    this.token = token;
    this.state = { id: ID, state: "connecting", detail: "", account: "", connectedAt: null };
    let api: TelegramCall;
    try {
      api = telegramClient(token, telegramApiBase());
    } catch (err) {
      return this.fail(err);
    }
    this.api = api;
    const abort = new AbortController();
    this.abort = abort;
    let offset: number | undefined;
    let conflicts = 0;
    for (let failures = 0; run === this.run; ) {
      try {
        if (!this.state.account) {
          const account = await loginTelegram(token, api);
          if (run !== this.run) return;
          this.state = { ...this.state, account };
          this.hub.start();
          void api("setMyCommands", { commands: [{ command: "new", description: "새 대화 시작" }] }).catch(() => {});
        }
        const live = this.state.state === "connected";
        const updates = await api<TelegramUpdate[]>(
          "getUpdates",
          // Asking with a higher offset is what confirms the earlier ones, so a crash in between only repeats them.
          { offset, timeout: live ? POLL_S : 0, allowed_updates: ["message", "callback_query"] },
          { timeoutMs: (POLL_S + 10) * 1000, signal: abort.signal }
        );
        if (run !== this.run) return;
        failures = 0;
        conflicts = 0;
        if (!live) {
          this.state = { ...this.state, state: "connected", detail: "", connectedAt: new Date().toISOString() };
          this.log("connected");
          this.hub.onConnected();
        }
        const stale: InboundMessage[] = [];
        for (const update of updates) {
          offset = update.update_id + 1;
          try {
            await this.take(update, stale, run);
          } catch (err) {
            this.log(`message not handled: ${err instanceof Error ? err.message : String(err)}`);
          }
          if (run !== this.run) return;
        }
        if (stale.length > 0) this.hub.noticeStale(stale);
      } catch (err) {
        if (run !== this.run) return;
        const conflict = err instanceof TelegramError && err.code === 409;
        if (!(err instanceof RetryLater) && !(conflict && ++conflicts < CONFLICT_TRIES)) return this.fail(err);
        failures += 1;
        if (this.state.state === "connected") this.log(`reconnecting: ${err instanceof Error ? err.message : String(err)}`);
        this.state = { ...this.state, state: "connecting", detail: `다시 연결하는 중입니다(${explainTelegramError(err)})`, connectedAt: null };
        const wait = Math.min(60_000, WAIT_MS * 2 ** Math.min(failures, 6));
        await sleep(err instanceof RetryLater && err.asked ? err.afterMs : wait);
      }
    }
  }

  // ------------------------------------------------------------------ in

  private async take(update: TelegramUpdate, stale: InboundMessage[], run: number) {
    if (update.callback_query) return this.press(update.callback_query);
    const msg = readMessage(update);
    if (!msg) return;
    if (this.pairing && Date.now() < this.pairing.until && msg.text.trim() === `/start ${this.pairing.code}`) return this.pair(msg.userId);
    // Not on the list: nothing is stored, answered or logged.
    if (!this.config().allowedUsers.includes(msg.userId)) return;
    const row = this.store.channelOf(this.deps.key, "", msg.userId);
    if (!row || msg.ts < row.since_ts) return;

    const voice = update.message?.voice;
    if (voice && !(await this.hear(msg, voice, Boolean(update.message?.forward_origin), run, update.message?.from?.language_code))) return;

    // Spoken words are never a command.
    const command = voice ? null : /^\/([A-Za-z0-9_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(msg.text.trim());
    if (command) {
      const [, name, rest = ""] = command;
      const fresh = name.toLowerCase() === "new";
      // With text, /new is an ordinary first message and the hub marks it as taken.
      if (!(fresh && rest.trim()) && !this.store.claim(this.deps.key, msg.channel, msg.ts, msg.eventId)) return;
      if (fresh) this.store.advanceChannel(this.deps.key, msg.channel, msg.ts);
      if (!fresh || !rest.trim()) {
        const text = fresh ? "새 대화를 시작합니다. 할 일을 적어 주세요." : name.toLowerCase() === "start" ? HELP : `쓸 수 있는 명령은 /new(새 대화)입니다. ${HELP}`;
        this.hub.say({ channel: msg.channel, rootTs: msg.ts }, text);
        return;
      }
      msg.text = rest;
    }
    // An album arrives as one message per picture: one answer is enough.
    const album = update.message?.media_group_id;
    if (msg.hasFiles && album) {
      if (album === this.lastAlbum) return;
      this.lastAlbum = album;
    }
    msg.rootTs = this.currentRoot(msg.channel) ?? msg.ts;
    if (this.hub.handleMessage(msg) === "stale") stale.push(msg);
  }

  /**
   * Turns a voice message into the words said in it. False when it was dealt with here. The next messages of this
   * bot wait meanwhile, so that they are read in the order they were sent.
   */
  private async hear(msg: InboundMessage, voice: NonNullable<TelegramMessage["voice"]>, forwarded: boolean, run: number, lang?: string): Promise<boolean> {
    const { db, botId, key } = this.deps;
    if (this.store.taken(key, msg.channel, msg.ts)) return false;
    // Too old: the hub says so. Not worth sending anywhere.
    if (Date.now() - Number(msg.ts) * 1000 > MAX_AGE_MS) return true;
    const root = this.currentRoot(msg.channel);
    const to = { channel: msg.channel, rootTs: root ?? msg.ts };
    const talk = root ? this.store.conversation(key, msg.channel, root)?.thread_id : null;
    const allowed = () => this.config().allowedUsers.includes(msg.userId);
    if (db.isWorkBot(botId) && !this.config().allowCompany) {
      // Refused by the hub like any message, without the sound leaving this Mac.
      msg.text = "(음성)";
      msg.hasFiles = false;
      return true;
    }
    let said: string;
    try {
      const refused = voiceRefusal(db.isWorkBot(botId) || Boolean(talk && db.isWorkThread(talk)));
      if (refused) throw voiceError(refused);
      if ((voice.duration ?? 0) > VOICE_MAX_SECONDS) throw voiceError("too_long");
      if (!this.api) return false;
      const sound = await telegramFile(this.token, this.api, voice.file_id, VOICE_MAX_BYTES).catch(() => {
        throw new VoiceError("bad_audio", "음성을 텔레그램에서 받지 못했습니다.");
      });
      said = cleanText(await transcribe(db, sound, voice.mime_type ?? "audio/ogg", { timeoutMs: 25_000, lang }));
    } catch (err) {
      if (run !== this.run || !allowed()) return false;
      if (!(err instanceof VoiceError)) this.log("voice message not read");
      if (this.store.claim(key, msg.channel, msg.ts, msg.eventId)) this.hub.say(to, `${err instanceof VoiceError ? err.message : "음성을 받아쓰지 못했습니다."} 글로 보내 주셔도 됩니다.`);
      return false;
    }
    // Stopped or taken off the list while it was being written down. Not claimed: it comes again if the bot does.
    if (run !== this.run || !allowed()) return false;
    this.hub.say(to, `들은 내용: ${clip(said, 300)}`);
    msg.text = forwarded ? quoteForwarded(said) : said;
    msg.note = HEARD_NOTE;
    msg.hasFiles = false;
    return true;
  }

  /** The conversation new messages go to. It is over when its session was deleted or another bot answers now. */
  private currentRoot(channel: string): string | undefined {
    const from = this.store.channelOf(this.deps.key, "", channel)?.last_ts ?? "";
    return this.store
      .conversations(this.deps.key, { channel })
      .filter((c) => c.thread_id && c.root_ts >= from && this.deps.db.getThread(c.thread_id)?.bot_id === this.deps.botId)
      .map((c) => c.root_ts)
      .sort()
      .pop();
  }

  private press(q: NonNullable<TelegramUpdate["callback_query"]>) {
    const userId = String(q.from.id);
    // Checked again here: the list may have changed since the buttons were sent.
    if (!q.message || q.message.chat.type !== "private" || !this.config().allowedUsers.includes(userId)) return;
    const press = readPress(q.data ?? "");
    const done = (text?: string) => void this.api?.("answerCallbackQuery", { callback_query_id: q.id, text }).catch(() => {});
    if (!press) return done();
    const ask = this.asks.get(press.ref);
    const channel = String(q.message.chat.id);
    const messageTs = String(q.message.message_id);
    if (ask && press.kind === "tick") {
      const question = ask.req.questions?.[press.question];
      if (!question?.options[press.option]) return done();
      const picked = ask.picks[press.question] ?? [];
      const had = picked.includes(press.option);
      ask.picks[press.question] = question.multiSelect ? (had ? picked.filter((n) => n !== press.option) : [...picked, press.option]) : [press.option];
      done();
      void this.api?.("editMessageReplyMarkup", { chat_id: channel, message_id: q.message.message_id, reply_markup: requestMessage(ask.req, press.ref, ask.picks).keyboard }).catch(() => {});
      return;
    }
    if (ask && press.kind === "submit" && (ask.req.questions ?? []).some((_, i) => !ask.picks[i]?.length)) return done("모든 질문에 답을 골라 주세요.");
    done();
    const choice = press.kind === "option" ? { option: press.option } : { answers: ask?.picks ?? [] };
    void this.hub
      .handleAction({ channel, messageTs, userId, requestId: ask?.req.id ?? press.ref, choice })
      .catch((err) => this.log(`button not handled: ${err instanceof Error ? err.message : String(err)}`));
  }

  // ------------------------------------------------------------------ joining

  /** A link that adds whoever opens it first to the list. Works once, for ten minutes. */
  async createLink(): Promise<{ url: string; expiresAt: string }> {
    const link = this.deps.link();
    if (!link) throw new Error("먼저 봇 토큰을 넣어 주세요.");
    let username: string;
    try {
      username = await loginTelegram(link.token);
    } catch (err) {
      throw new Error(explainTelegramError(err));
    }
    if (!this.deps.link()) throw new Error("그사이 연결이 바뀌었습니다. 다시 시도해 주세요.");
    this.endPairing();
    const timer = setTimeout(() => {
      this.pairing = null;
      this.sync();
    }, PAIR_MS);
    timer.unref?.();
    this.pairing = { code: crypto.randomBytes(24).toString("base64url"), until: Date.now() + PAIR_MS, timer };
    if (!this.api) this.sync();
    return { url: `https://t.me/${username}?start=${this.pairing.code}`, expiresAt: new Date(this.pairing.until).toISOString() };
  }

  private endPairing() {
    if (this.pairing) clearTimeout(this.pairing.timer);
    this.pairing = null;
  }

  private pair(userId: string) {
    this.endPairing();
    this.deps.allowUser(userId);
    if (!this.config().allowedUsers.includes(userId)) return;
    this.log("a person was added with the link");
    this.hub.say({ channel: userId, rootTs: this.store.channelOf(this.deps.key, "", userId)?.last_ts ?? nowStamp() }, `연결되었습니다. ${HELP}`);
  }

  // ------------------------------------------------------------------ out

  private transport(): ConnectorTransport {
    const call: TelegramCall = async (method, args) => {
      if (!this.api) throw new RetryLater("연결되지 않았습니다.");
      const run = this.run;
      try {
        return await this.api(method, args);
      } catch (err) {
        if (err instanceof TelegramError && err.fatal) {
          queueMicrotask(() => run === this.run && this.fail(err));
          throw new RetryLater(err.message);
        }
        throw err;
      }
    };
    /** Tags Telegram cannot read must not cost the answer: it is sent again as plain text. */
    const post = async (args: Record<string, unknown>, html: string, plain: string) => {
      const wait = this.lastSend + SEND_GAP_MS - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this.lastSend = Date.now();
      const base = { ...args, link_preview_options: { is_disabled: true } };
      try {
        return await call<{ message_id: number }>("sendMessage", { ...base, text: html, parse_mode: "HTML" });
      } catch (err) {
        if (!(err instanceof TelegramError) || err.code !== 400) throw err;
        return call<{ message_id: number }>("sendMessage", { ...base, text: plain });
      }
    };
    return {
      id: ID,
      key: this.deps.key,
      label: "텔레그램",
      replyHow: "메시지를 보내면",
      freshHow: "/new를 보내면",
      split: (text) => splitAnswer(text, PART_LIMIT, 10),
      sendText: async (to, text) => {
        // An answer that comes after /new points at the conversation it belongs to.
        const old = to.rootTs < (this.store.channelOf(this.deps.key, "", to.channel)?.last_ts ?? "");
        const reply = old ? { reply_parameters: { message_id: messageIdOf(to.rootTs), allow_sending_without_reply: true } } : {};
        await post({ chat_id: to.channel, ...reply }, toHtml(text), text);
      },
      acknowledge: (msg) => {
        void call("setMessageReaction", { chat_id: msg.channel, message_id: messageIdOf(msg.ts), reaction: [{ type: "emoji", emoji: "👀" }] }).catch(() => {});
      },
      sendRequest: async (to, req) => {
        const ref = crypto.randomBytes(4).toString("hex");
        this.asks.set(ref, { req, picks: [] });
        const { html, keyboard } = requestMessage(req, ref);
        try {
          const sent = await post({ chat_id: to.channel, reply_markup: keyboard }, html, req.title);
          return String(sent.message_id);
        } catch (err) {
          this.asks.delete(ref);
          throw err;
        }
      },
      closeRequest: async (channel, messageTs, title, outcome) => {
        await call("editMessageText", {
          chat_id: channel,
          message_id: Number(messageTs),
          text: [title, outcome].filter(Boolean).join("\n").slice(0, 4_000),
          reply_markup: { inline_keyboard: [] },
        });
      },
    };
  }

  /** The check in the bot's settings. Does not read messages, so a bot in use elsewhere is left alone. */
  async test(): Promise<{ ok: boolean; message: string }> {
    const link = this.deps.link();
    if (!link) return { ok: false, message: "봇 토큰을 넣어 주세요." };
    try {
      const username = await loginTelegram(link.token);
      if (this.state.state === "error") this.restart();
      return { ok: true, message: `@${username} 봇에 연결할 수 있습니다.` };
    } catch (err) {
      return { ok: false, message: explainTelegramError(err) };
    }
  }
}
