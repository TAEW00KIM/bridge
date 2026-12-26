// A local stand-in for the parts of the Telegram Bot API that Bridge uses. Tests and the demo run whole conversations
// against it. It refuses what the documented limits refuse.
//
//   npx tsx scripts/fake-telegram.ts 4197    then start Bridge with BRIDGE_TELEGRAM_API_BASE=http://127.0.0.1:4197/
//   POST /say {"text": "...", "from": 1001, "bot": 1}   a person writes to the bot (0: the first, 1: the second)
//   POST /press {"message_id": 5, "label": "..."}   the person presses a button
//   GET  /messages                             what both sides wrote

import http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

export const TOKEN = ["12345678", "FAKEtelegramTOKENforTESTS0123456789"].join(":");
export const BOT_NAME = "bridge_demo_bot";
export const TOKEN_2 = ["87654321", "FAKEtelegramTOKENforSECOND012345678"].join(":");
export const BOT_NAME_2 = "bridge_second_bot";
export const PERSON = 5_000_001_001;

export interface FakeMessage {
  message_id: number;
  chat: number;
  mine: boolean;
  text: string;
  html?: string;
  reply_to?: number;
  buttons: Array<{ text: string; callback_data: string }>;
}

interface Replies {
  ok: (result: unknown) => void;
  error: (code: number, description: string, retryAfter?: number) => void;
}

interface Update {
  update_id: number;
  [kind: string]: unknown;
}

const plain = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

/** The way Telegram reads HTML: known tags only, all closed in order. */
function badHtml(text: string): string {
  const open: string[] = [];
  for (const [, close, name] of text.matchAll(/<(\/?)([^\s>]*)[^>]*>/g)) {
    if (!["b", "i", "u", "s", "a", "code", "pre", "blockquote"].includes(name)) return `Unsupported start tag "${name}"`;
    if (!close) open.push(name);
    else if (open.pop() !== name) return `Unmatched end tag "${name}"`;
  }
  if (open.length > 0) return `Can't find end tag corresponding to start tag "${open.pop()}"`;
  return /&(?!(?:lt|gt|amp|quot|#\d+);)/.test(text) ? "bad entity" : "";
}

/** One Telegram bot. Message and update numbers start over with each, as they do in private chats of different bots. */
export class FakeTelegramBot {
  constructor(readonly token: string, readonly username: string) {}

  readonly messages: FakeMessage[] = [];
  readonly reactions: Array<{ chat: string; message_id: number; emoji: string }> = [];
  readonly calls: Array<{ method: string; args: Record<string, any> }> = [];
  readonly answered: Array<{ id: string; text?: string }> = [];
  /** Answer the next calls of a method with these instead; status 0 cuts the connection. */
  readonly failNext = new Map<string, Array<{ code: number; description?: string; retryAfter?: number }>>();
  /** Files people sent, by file_id. */
  readonly files = new Map<string, Buffer>();
  webhook = "";
  private updates: Update[] = [];
  private nextUpdate = 700;
  private nextMessage = 1;
  private poll: ((over?: { error: number }) => void) | null = null;

  endPoll() {
    this.poll?.();
  }

  get polling() {
    return this.poll !== null;
  }

  push(kind: string, body: unknown): Update {
    const update = { update_id: this.nextUpdate++, [kind]: body };
    this.updates.push(update);
    this.poll?.();
    return update;
  }

  /** Puts an update that was already delivered back in line. */
  redeliver(update: Update) {
    this.updates.unshift(update);
    this.poll?.();
  }

  say(text: string, over: { from?: number; date?: number; chat?: { id: number; type: string }; kind?: string; is_bot?: boolean; lang?: string; extra?: Record<string, unknown> } = {}) {
    const from = over.from ?? PERSON;
    const message_id = this.nextMessage++;
    this.messages.push({ message_id, chat: over.chat?.id ?? from, mine: false, text, buttons: [] });
    const update = this.push(over.kind ?? "message", {
      message_id,
      from: { id: from, is_bot: over.is_bot ?? false, first_name: "P", ...(over.lang ? { language_code: over.lang } : {}) },
      chat: over.chat ?? { id: from, type: "private" },
      date: Math.floor((over.date ?? Date.now()) / 1000),
      ...(text ? { text } : {}),
      ...over.extra,
    });
    return { message_id, update };
  }

  /** A voice message. `sound` stands for the recording. */
  speak(sound: string, over: { from?: number; date?: number; seconds?: number; forwarded?: boolean; lang?: string } = {}) {
    const file_id = `voice_${this.nextMessage}`;
    this.files.set(file_id, Buffer.from(sound));
    return this.say("", { ...over, extra: { voice: { file_id, duration: over.seconds ?? 3, mime_type: "audio/ogg" }, ...(over.forwarded ? { forward_origin: {} } : {}) } });
  }

  press(message: FakeMessage, label: string, from = PERSON) {
    const button = message.buttons.find((b) => b.text === label || b.text === `✓ ${label}`);
    if (!button) throw new Error(`no button "${label}" (${message.buttons.map((b) => b.text).join(", ")})`);
    return this.push("callback_query", {
      id: `cb${this.nextUpdate}`,
      from: { id: from, is_bot: false, first_name: "P" },
      message: { message_id: message.message_id, chat: { id: message.chat, type: "private" }, date: 1 },
      data: button.callback_data,
    });
  }

  fromBot(chat = PERSON) {
    return this.messages.filter((m) => m.mine && m.chat === chat);
  }

  handle(method: string, args: Record<string, any>, req: http.IncomingMessage, res: http.ServerResponse, { ok, error }: Replies) {
    const fail = this.failNext.get(method)?.shift();
    if (fail) return fail.code === 0 ? void req.socket.destroy() : error(fail.code, fail.description ?? "failed", fail.retryAfter);

    if (method === "getMe") return ok({ id: Number(this.token.split(":")[0]), is_bot: true, first_name: "Bridge", username: this.username });
    if (method === "getWebhookInfo") return ok({ url: this.webhook, pending_update_count: this.updates.length });
    if (method === "getFile") return this.files.has(args.file_id) ? ok({ file_id: args.file_id, file_path: `voice/${args.file_id}.oga` }) : error(400, "Bad Request: invalid file_id");
    if (method === "setMyCommands") return ok(true);
    if (method === "getUpdates") {
      if (this.webhook) return error(409, "Conflict: can't use getUpdates method while webhook is active");
      if (typeof args.offset === "number") this.updates = this.updates.filter((u) => u.update_id >= args.offset);
      const wanted = () => this.updates.filter((u) => !args.allowed_updates || args.allowed_updates.some((k: string) => k in u));
      this.poll?.({ error: 409 });
      if (wanted().length > 0 || !args.timeout) return ok(wanted());
      const timer = setTimeout(() => this.poll?.(), args.timeout * 1000);
      const mine = (over?: { error: number }) => {
        clearTimeout(timer);
        if (this.poll === mine) this.poll = null;
        over ? error(over.error, "Conflict: terminated by other getUpdates request") : ok(wanted());
      };
      this.poll = mine;
      res.on("close", () => {
        clearTimeout(timer);
        if (this.poll === mine) this.poll = null;
      });
      return;
    }
    const buttons = () => ((args.reply_markup?.inline_keyboard ?? []) as FakeMessage["buttons"][]).flat();
    if (buttons().some((b) => Buffer.byteLength(b.callback_data) > 64 || !b.callback_data || !b.text)) return error(400, "Bad Request: BUTTON_DATA_INVALID");
    if (method === "sendMessage" || method === "editMessageText") {
      const bad = args.parse_mode === "HTML" ? badHtml(args.text) : "";
      if (bad) return error(400, `Bad Request: can't parse entities: ${bad}`);
      const text = args.parse_mode === "HTML" ? plain(args.text) : String(args.text ?? "");
      if (!text.trim()) return error(400, "Bad Request: message text is empty");
      if (text.length > 4096) return error(400, "Bad Request: message is too long");
      if (method === "sendMessage") {
        const sent: FakeMessage = { message_id: this.nextMessage++, chat: Number(args.chat_id), mine: true, text, html: args.parse_mode ? args.text : undefined, reply_to: args.reply_parameters?.message_id, buttons: buttons() };
        this.messages.push(sent);
        return ok({ message_id: sent.message_id });
      }
    }
    const target = this.messages.find((x) => x.message_id === args.message_id);
    if (method === "editMessageText" || method === "editMessageReplyMarkup") {
      if (!target?.mine) return error(400, "Bad Request: message can't be edited");
      if (method === "editMessageText") target.text = args.text;
      target.buttons = buttons();
      return ok(true);
    }
    if (method === "setMessageReaction") {
      this.reactions.push({ chat: String(args.chat_id), message_id: args.message_id, emoji: args.reaction[0].emoji });
      return ok(true);
    }
    if (method === "answerCallbackQuery") {
      if ((args.text ?? "").length > 200) return error(400, "Bad Request: MESSAGE_TOO_LONG");
      this.answered.push({ id: args.callback_query_id, text: args.text });
      return ok(true);
    }
    return error(404, "Not Found: method not found");
  }
}

/** The service with its first bot. `second` is another bot on it. */
export class FakeTelegram extends FakeTelegramBot {
  readonly second = new FakeTelegramBot(TOKEN_2, BOT_NAME_2);
  /** No answers at all, as when the network is gone. */
  down = false;
  /** Tokens it no longer knows. */
  readonly revoked = new Set<string>();
  private server = http.createServer((req, res) => void this.serve(req, res));

  constructor() {
    super(TOKEN, BOT_NAME);
  }

  async listen(port = 0): Promise<string> {
    await new Promise<void>((r) => this.server.listen(port, "127.0.0.1", r));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/`;
  }

  async close() {
    for (const bot of [this, this.second]) bot.endPoll();
    this.server.closeAllConnections();
    await new Promise((r) => this.server.close(r));
  }

  private async serve(req: http.IncomingMessage, res: http.ServerResponse) {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const args = (raw ? JSON.parse(raw) : {}) as Record<string, any>;
    const reply = (body: unknown, status = 200) => {
      if (res.destroyed) return;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const error: Replies["error"] = (code, description, retryAfter) =>
      reply({ ok: false, error_code: code, description, ...(retryAfter ? { parameters: { retry_after: retryAfter } } : {}) }, code);
    const ok: Replies["ok"] = (result) => reply({ ok: true, result });

    const file = /^\/file\/bot([^/]+)\/voice\/(\w+)\.oga$/.exec(req.url ?? "");
    if (file) {
      const data = [this, this.second].find((b) => b.token === file[1])?.files.get(file[2]);
      return void res.writeHead(data ? 200 : 404).end(data);
    }
    const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url ?? "");
    if (!m) {
      const bot = args.bot ? this.second : this;
      if (req.url === "/say") return ok(bot.say(args.text, { from: args.from }));
      if (req.url === "/press") return ok(bot.press(bot.messages.find((x) => x.message_id === args.message_id)!, args.label, args.from));
      if (req.url === "/messages") return ok([this.messages, this.second.messages]);
      return error(404, "Not Found");
    }
    const [, token, method] = m;
    if (this.down) return void req.socket.destroy();
    const bot = token === this.second.token ? this.second : this;
    bot.calls.push({ method, args });
    if (token !== bot.token || this.revoked.has(token)) return error(401, "Unauthorized");
    return bot.handle(method, args, req, res, { ok, error });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const fake = new FakeTelegram();
  void fake.listen(Number(process.argv[2] ?? 4197)).then((base) => console.log(`fake Telegram on ${base} (tokens ${TOKEN} and ${TOKEN_2})`));
}
