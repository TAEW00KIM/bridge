// A local stand-in for the parts of Slack that Bridge uses: a few Web API methods and one Socket Mode socket.
// Tests and the demo run whole conversations against it. It refuses what the documented limits refuse.
//
//   npx tsx scripts/fake-slack.ts 4196     then start Bridge with BRIDGE_SLACK_API_BASE=http://127.0.0.1:4196/api/
//   POST /say {"text": "...", "thread_ts": "..."}   the person writes to the bot
//   POST /press {"ts": "...", "label": "..."}       the person presses a button
//   GET  /messages                                  what both sides wrote

import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";

export interface FakeMessage {
  ts: string;
  thread_ts?: string;
  user: string;
  bot_id?: string;
  subtype?: string;
  files?: unknown[];
  text: string;
  blocks?: Array<Record<string, unknown>>;
}

export const TEAM = "T0FAKE001";
export const BOT_USER = "U0BRIDGE1";
export const PERSON = "U0PERSON1";
export const BOT_TOKEN = ["xoxb", "fake", "bot", "token", "00001"].join("-");
export const APP_TOKEN = ["xapp", "1", "fake", "app", "token"].join("-");

interface Button {
  action_id: string;
  text?: { text: string };
  value?: string;
}

export class FakeSlack {
  readonly channels = new Map<string, FakeMessage[]>();
  readonly reactions: Array<{ channel: string; timestamp: string; name: string }> = [];
  readonly calls: Array<{ method: string; args: Record<string, string> }> = [];
  readonly acks: string[] = [];
  connections = 0;
  /** Answer the next call of a method with this error instead. */
  readonly failNext = new Map<string, { status?: number; error?: string; retryAfter?: number }>();
  private sockets = new Set<Duplex>();
  private seq = 0;
  private server = http.createServer((req, res) => void this.handle(req, res));

  async listen(port = 0): Promise<string> {
    this.server.on("upgrade", (req, socket) => this.upgrade(req, socket));
    await new Promise<void>((r) => this.server.listen(port, "127.0.0.1", r));
    return this.apiBase;
  }

  get port() {
    return (this.server.address() as AddressInfo).port;
  }
  get apiBase() {
    return `http://127.0.0.1:${this.port}/api/`;
  }
  get connected() {
    return this.sockets.size > 0;
  }

  async close() {
    this.drop();
    this.server.closeAllConnections();
    await new Promise((r) => this.server.close(r));
  }

  ts(at = Date.now()): string {
    this.seq = (this.seq + 1) % 1000;
    return `${Math.floor(at / 1000)}.${String((at % 1000) * 1000 + this.seq).padStart(6, "0")}`;
  }

  dm(user = PERSON) {
    return `D${user.slice(1)}`;
  }
  list(user = PERSON): FakeMessage[] {
    const id = this.dm(user);
    if (!this.channels.has(id)) this.channels.set(id, []);
    return this.channels.get(id)!;
  }
  fromBot(user = PERSON) {
    return this.list(user).filter((m) => m.bot_id);
  }

  /** Someone writes to the bot. Returns the message and its event, which is delivered when a socket is open. */
  say(text: string, over: Partial<FakeMessage> & { from?: string; at?: number; channel_type?: string; silent?: boolean } = {}) {
    const { from = PERSON, at, channel_type = "im", silent, ...rest } = over;
    const message: FakeMessage = { ts: this.ts(at), user: from, text, ...rest };
    // A message somewhere else is not part of the DM history.
    if (channel_type === "im") this.list(from).push(message);
    const event = {
      type: "events_api",
      payload: {
        type: "event_callback",
        team_id: TEAM,
        event_id: `Ev${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
        event: { type: "message", channel: this.dm(from), channel_type, ...message },
      },
    };
    if (!silent) this.push(event);
    return { ts: message.ts, event };
  }

  /** Sends an envelope to the open socket. The same event with a new envelope is what a redelivery looks like. */
  push(env: { type: string; payload: unknown }): string {
    const envelope_id = crypto.randomUUID();
    this.send({ envelope_id, accepts_response_payload: false, ...env });
    return envelope_id;
  }

  buttons(m: FakeMessage): Button[] {
    return (m.blocks ?? []).filter((b) => b.type === "actions").flatMap((b) => (b.elements as Array<Button & { type: string }>).filter((e) => e.type === "button"));
  }

  press(m: FakeMessage, label: string, over: { by?: string; picks?: Record<string, string[]>; channel?: string } = {}) {
    const button = this.buttons(m).find((b) => b.text?.text === label);
    if (!button) throw new Error(`no button "${label}" (has: ${this.buttons(m).map((b) => b.text?.text).join(", ")})`);
    const values = Object.fromEntries(
      Object.entries(over.picks ?? {}).map(([block, picked]) => {
        const el = ((m.blocks ?? []).find((b) => b.block_id === block)!.elements as Array<{ type: string }>)[0];
        const options = picked.map((value) => ({ value }));
        return [block, { pick: el.type === "checkboxes" ? { type: el.type, selected_options: options } : { type: el.type, selected_option: options[0] ?? null } }];
      })
    );
    return this.push({
      type: "interactive",
      payload: {
        type: "block_actions",
        user: { id: over.by ?? PERSON },
        team: { id: TEAM },
        container: { type: "message", message_ts: m.ts, channel_id: over.channel ?? this.dm() },
        actions: [{ type: "button", action_id: button.action_id, value: button.value }],
        state: { values },
      },
    });
  }

  /** The network goes away: sockets close without a word. */
  drop() {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
  }

  ping() {
    for (const s of this.sockets) s.write(Buffer.from([0x89, 0]));
  }

  send(obj: unknown) {
    const data = Buffer.from(JSON.stringify(obj));
    const head =
      data.length < 126 ? Buffer.from([0x81, data.length]) : data.length < 65536 ? Buffer.from([0x81, 126, data.length >> 8, data.length & 255]) : null;
    if (!head) throw new Error("frame too long for the stand-in");
    for (const s of this.sockets) s.write(Buffer.concat([head, data]));
  }

  private upgrade(req: http.IncomingMessage, socket: Duplex) {
    const accept = crypto.createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    this.sockets.add(socket);
    this.connections += 1;
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) return;
        const long = (buf[1] & 127) === 126;
        if (buf.length < (long ? 8 : 6)) return;
        const len = long ? buf.readUInt16BE(2) : buf[1] & 127;
        const at = long ? 4 : 2;
        if (buf.length < at + 4 + len) return;
        const mask = buf.subarray(at, at + 4);
        const body = Buffer.from(buf.subarray(at + 4, at + 4 + len).map((b, i) => b ^ mask[i % 4]));
        const op = buf[0] & 15;
        buf = buf.subarray(at + 4 + len);
        if (op === 8) socket.end();
        if (op === 1) this.acks.push((JSON.parse(body.toString()) as { envelope_id: string }).envelope_id);
      }
    });
    const gone = () => this.sockets.delete(socket);
    socket.on("close", gone);
    socket.on("error", gone);
    this.send({ type: "hello", num_connections: 1, connection_info: { app_id: "A0FAKE" } });
  }

  private api(method: string, a: Record<string, string>): Record<string, unknown> {
    const bad = (error: string) => ({ ok: false, error });
    const channel = this.channels.get(a.channel);
    if (method === "auth.test") return { ok: true, team: "Demo workspace", team_id: TEAM, user: "bridge", user_id: BOT_USER, bot_id: "B0BRIDGE" };
    if (method === "apps.connections.open") return { ok: true, url: `ws://127.0.0.1:${this.port}/link/?ticket=${crypto.randomUUID()}` };
    if (method === "conversations.open") {
      this.list(a.users);
      return { ok: true, channel: { id: this.dm(a.users) } };
    }
    if (!channel) return bad("channel_not_found");
    if (method === "conversations.history" || method === "conversations.replies") {
      const top = method === "conversations.history";
      const seen = channel.filter((m) => (top ? !m.thread_ts || m.thread_ts === m.ts : m.thread_ts === a.ts || m.ts === a.ts));
      const isRoot = (m: FakeMessage) => channel.some((x) => x.thread_ts === m.ts);
      const messages = seen
        .filter((m) => !a.oldest || m.ts > a.oldest)
        .map((m) => ({ type: "message", ...m, ...(isRoot(m) ? { thread_ts: m.ts } : {}) }));
      if (top) messages.reverse();
      const from = Number(a.cursor ?? 0);
      const size = Number(a.limit ?? 100);
      const more = from + size < messages.length;
      return { ok: true, messages: messages.slice(from, from + size), has_more: more, response_metadata: { next_cursor: more ? String(from + size) : "" } };
    }
    if (method === "reactions.add") {
      this.reactions.push({ channel: a.channel, timestamp: a.timestamp, name: a.name });
      return { ok: true };
    }
    if (method === "chat.postMessage" || method === "chat.update") {
      const blocks = a.blocks ? (JSON.parse(a.blocks) as Array<Record<string, unknown>>) : undefined;
      if (a.markdown_text !== undefined && (a.text !== undefined || blocks)) return bad("markdown_text_conflict");
      if ((a.markdown_text?.length ?? 0) > 12_000 || (a.text?.length ?? 0) > 40_000) return bad("msg_too_long");
      for (const b of blocks ?? []) {
        const elements = (b.elements ?? []) as Array<{ type: string; text?: { text: string }; value?: string; options?: Array<{ text: { text: string } }> }>;
        const wrong =
          (b.type === "section" && !((b.text as { text: string }).text.length > 0 && (b.text as { text: string }).text.length <= 3000)) ||
          (b.type === "actions" && (elements.length < 1 || elements.length > 25)) ||
          elements.some((e) => e.type === "button" && ((e.text?.text.length ?? 0) > 75 || (e.value?.length ?? 0) > 2000)) ||
          elements.some((e) => e.options && (e.options.length > 10 || e.options.some((o) => o.text.text.length > 75)));
        if (wrong) return bad("invalid_blocks");
      }
      const text = a.markdown_text ?? a.text ?? "";
      if (method === "chat.update") {
        const m = channel.find((x) => x.ts === a.ts);
        if (!m) return bad("message_not_found");
        Object.assign(m, { text, blocks });
        return { ok: true, ts: m.ts };
      }
      const m: FakeMessage = { ts: this.ts(), thread_ts: a.thread_ts, user: BOT_USER, bot_id: "B0BRIDGE", text, blocks };
      channel.push(m);
      // Slack tells the app about its own messages too.
      this.push({
        type: "events_api",
        payload: { type: "event_callback", team_id: TEAM, event_id: `Ev${crypto.randomUUID().slice(0, 8)}`, event: { type: "message", channel: a.channel, channel_type: "im", ...m } },
      });
      return { ok: true, ts: m.ts, channel: a.channel };
    }
    return bad("unknown_method");
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    let body = "";
    for await (const chunk of req) body += chunk;
    const json = (status: number, obj: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(JSON.stringify(obj));
    };
    const method = /^\/api\/([a-zA-Z.]+)$/.exec(req.url ?? "")?.[1];
    if (method) {
      const args = Object.fromEntries(new URLSearchParams(body));
      this.calls.push({ method, args });
      const fail = this.failNext.get(method);
      if (fail) {
        this.failNext.delete(method);
        return json(fail.status ?? 200, { ok: false, error: fail.error ?? "internal_error" }, fail.retryAfter ? { "Retry-After": String(fail.retryAfter) } : {});
      }
      const wanted = method === "apps.connections.open" ? APP_TOKEN : BOT_TOKEN;
      if (req.headers.authorization !== `Bearer ${wanted}`) return json(200, { ok: false, error: "invalid_auth" });
      return json(200, this.api(method, args));
    }
    // For driving it by hand
    if (req.url === "/messages") return json(200, this.list());
    const cmd = (body ? JSON.parse(body) : {}) as { text?: string; thread_ts?: string; ts?: string; label?: string; picks?: Record<string, string[]> };
    if (req.url === "/say") return json(200, { ts: this.say(cmd.text ?? "", { thread_ts: cmd.thread_ts }).ts });
    if (req.url === "/press") {
      this.press(this.list().find((m) => m.ts === cmd.ts)!, cmd.label ?? "", { picks: cmd.picks });
      return json(200, { ok: true });
    }
    if (req.url === "/drop") {
      this.drop();
      return json(200, { ok: true });
    }
    return json(404, {});
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const slack = new FakeSlack();
  console.log(`fake Slack on ${await slack.listen(Number(process.argv[2] || 4196))}`);
}
