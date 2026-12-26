import { getSettings, type AppSettings, type ConnectorSettings } from "../../settings.js";
import type { BridgeDB } from "../../db.js";
import { ConnectorHub, type HubDeps } from "../hub.js";
import { RetryLater, type ConnectorStatus, type ConnectorTransport, type Destination, type InboundMessage } from "../types.js";
import { explainSlackError, slackApiBase, slackClient, SlackError, type SlackCall } from "./api.js";
import { splitAnswer } from "../shared.js";
import { escapeText, PART_LIMIT, readAction, readMessage, requestBlocks } from "./format.js";
import { SlackSocket, type SocketEnvelope } from "./socket.js";

const ID = "slack";
/** Slack asks for at most one message per second in a channel. */
const SEND_GAP_MS = 1_050;
/** Read a little before the last seen message: events can arrive out of order. Known ones are skipped. */
const OVERLAP_S = 600;
const PAGE = 200;
const MAX_PAGES = 5;
const MAX_THREADS = 30;
const THREAD_DAYS = 14;

type SlackSettings = AppSettings["slack"];

interface Deps extends Omit<HubDeps, "transport" | "config" | "knownSecrets"> {
  db: BridgeDB;
  settings: () => SlackSettings;
}

const slackNow = () => `${(Date.now() / 1000).toFixed(6)}`;
const before = (ts: string, seconds: number) => (Number(ts) - seconds).toFixed(6);

export class SlackConnector {
  private hub: ConnectorHub;
  private socket: SlackSocket | null = null;
  private bot: SlackCall | null = null;
  private account: { team: string; botUserId: string } | null = null;
  private state: ConnectorStatus = { id: ID, state: "off", detail: "", account: "", connectedAt: null };
  /** Messages are taken one at a time, and after the catch-up read, so replies keep their order. */
  private work: Promise<void> = Promise.resolve();
  private caughtUp = false;
  private catchUpTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSend = 0;
  private run = 0;

  constructor(private deps: Deps) {
    this.hub = new ConnectorHub({
      ...deps,
      transport: this.transport(),
      config: (): ConnectorSettings => this.deps.settings(),
      knownSecrets: () => [getSettings().voice.geminiKey, this.deps.settings().botToken, this.deps.settings().appToken],
    });
  }

  private log(msg: string) {
    this.deps.log?.(`[slack] ${msg}`);
  }

  unreachable(threadId: string): string | null {
    return this.hub.unreachable(threadId);
  }

  status(): ConnectorStatus {
    return { ...this.state };
  }

  private missing(s: SlackSettings): string {
    if (!s.appToken || !s.botToken) return "토큰 두 개를 넣어 주세요.";
    if (s.allowedUsers.length === 0) return "허용할 사람을 넣어 주세요. 비어 있으면 아무도 쓸 수 없습니다.";
    if (!this.deps.db.getBot(s.botId)) return "연결할 봇을 골라 주세요.";
    return "";
  }

  /** Brings the connection in line with the settings. Off or unfinished settings leave no socket and no timer. */
  sync(prev?: SlackSettings) {
    const s = this.deps.settings();
    const store = this.deps.db.connectors;
    if (prev) {
      // Messages written while it was off, or before a person was allowed, are not picked up later.
      if (s.enabled && !prev.enabled) {
        store.forgetChannels(ID);
        store.settle(ID);
      } else {
        store.forgetChannels(ID, s.allowedUsers.filter((u) => prev.allowedUsers.includes(u)));
      }
      if (!s.enabled) store.clearQueue(ID);
    }
    const gap = s.enabled ? this.missing(s) : "";
    if (!s.enabled || gap) {
      this.stop();
      this.state = { id: ID, state: s.enabled ? "setup" : "off", detail: gap, account: "", connectedAt: null };
      return;
    }
    const sameLogin = prev && this.socket && prev.appToken === s.appToken && prev.botToken === s.botToken;
    if (sameLogin) {
      if (prev.allowedUsers.join() !== s.allowedUsers.join() && this.state.state === "connected") this.catchUp(this.run);
      return;
    }
    this.stop();
    void this.start(s);
  }

  /** Tries again after an error the user says is fixed. */
  restart() {
    this.stop();
    this.sync();
  }

  stop() {
    this.run += 1;
    this.socket?.stop();
    this.socket = null;
    this.bot = null;
    this.account = null;
    this.hub.stop();
    if (this.catchUpTimer) clearTimeout(this.catchUpTimer);
    this.catchUpTimer = null;
  }

  private fail(err: unknown, which: "bot" | "app") {
    const detail = explainSlackError(err, which);
    this.log(`stopped: ${detail}`);
    this.stop();
    this.state = { id: ID, state: "error", detail, account: "", connectedAt: null };
  }

  private async start(s: SlackSettings) {
    const run = this.run;
    this.state = { id: ID, state: "connecting", detail: "", account: "", connectedAt: null };
    let base: string;
    try {
      base = slackApiBase();
    } catch (err) {
      return this.fail(err, "bot");
    }
    const bot = slackClient(s.botToken, base);
    let me: { team_id: string; team: string; user_id: string };
    for (let wait = 1000; ; wait = Math.min(60_000, wait * 2)) {
      try {
        me = await bot("auth.test");
        break;
      } catch (err) {
        if (run !== this.run) return;
        if (!(err instanceof RetryLater)) return this.fail(err, "bot");
        this.state = { ...this.state, detail: err.message };
        await new Promise<void>((r) => {
          setTimeout(r, wait).unref?.();
        });
        if (run !== this.run) return;
      }
    }
    if (run !== this.run) return;
    this.bot = bot;
    this.account = { team: me.team_id, botUserId: me.user_id };
    this.state = { ...this.state, detail: "", account: me.team };
    this.hub.start();
    this.socket = new SlackSocket({
      open: slackClient(s.appToken, base),
      base,
      log: (m) => this.log(m),
      onConnected: () => {
        if (run !== this.run) return;
        this.state = { ...this.state, state: "connected", detail: "", connectedAt: new Date().toISOString() };
        this.log("connected");
        this.catchUp(run);
        this.hub.onConnected();
      },
      onDropped: (reason) => {
        if (run !== this.run) return;
        this.caughtUp = false;
        this.state = { ...this.state, state: "connecting", detail: `다시 연결하는 중입니다(${reason}).`, connectedAt: null };
        this.log(`reconnecting: ${reason}`);
      },
      onFatal: (err) => run === this.run && this.fail(err, "app"),
      onEnvelope: (env) => run === this.run && this.onEnvelope(env, run),
    });
    this.socket.start();
  }

  private enqueue(run: number, job: () => Promise<void> | void) {
    this.work = this.work
      .then(() => (run === this.run ? job() : undefined))
      .catch((err) => this.log(`message not handled: ${err instanceof Error ? err.message : String(err)}`));
  }

  private onEnvelope(env: SocketEnvelope, run: number) {
    if (env.type === "interactive") {
      const action = readAction(env.payload);
      if (action) void this.hub.handleAction(action).catch((err) => this.log(`button not handled: ${err instanceof Error ? err.message : String(err)}`));
      return;
    }
    if (env.type !== "events_api" || !this.account) return;
    const { team_id, event_id, event } = env.payload as { team_id?: string; event_id?: string; event?: Record<string, unknown> };
    if (team_id !== this.account.team || !event) return;
    const msg = readMessage(event, { ...this.account, eventId: event_id });
    if (msg) this.enqueue(run, () => this.take([msg]));
  }

  private take(messages: InboundMessage[]) {
    const store = this.deps.db.connectors;
    const stale: InboundMessage[] = [];
    for (const msg of messages) {
      const outcome = this.hub.handleMessage(msg);
      if (outcome === "ignored") continue;
      store.addChannel({ connector: ID, team: msg.team, channel: msg.channel, user_id: msg.userId, since_ts: before(msg.ts, 0) });
      if (outcome === "stale") stale.push(msg);
      // During a gap the cursor waits for the catch-up read, or the messages in between would be skipped.
      if (this.caughtUp) store.advanceChannel(ID, msg.channel, msg.ts);
    }
    if (stale.length > 0) this.hub.noticeStale(stale);
  }

  /** Reads what arrived while there was no connection. Slack does not promise to send those events again. */
  private catchUp(run: number) {
    this.caughtUp = false;
    this.enqueue(run, async () => {
      try {
        await this.readMissed();
        this.caughtUp = true;
      } catch (err) {
        if (run !== this.run) return;
        if (err instanceof SlackError && err.fatal) return this.fail(err, "bot");
        const wait = err instanceof RetryLater ? Math.max(err.afterMs, 15_000) : 60_000;
        this.log(`catch-up failed, trying again: ${err instanceof Error ? err.message : String(err)}`);
        this.catchUpTimer = setTimeout(() => this.catchUp(run), wait);
        this.catchUpTimer.unref?.();
      }
    });
  }

  private async readMissed() {
    const { bot, account } = this;
    if (!bot || !account) return;
    const store = this.deps.db.connectors;
    for (const user of this.deps.settings().allowedUsers) {
      let row = store.channelOf(ID, account.team, user);
      if (!row) {
        try {
          const { channel } = await bot<{ channel: { id: string } }>("conversations.open", { users: user });
          store.addChannel({ connector: ID, team: account.team, channel: channel.id, user_id: user, since_ts: slackNow() });
        } catch (err) {
          if (!(err instanceof SlackError) || err.fatal) throw err;
          this.log(`no direct message channel for an allowed user: ${err.code}`);
        }
        continue;
      }
      const early = before(row.last_ts, OVERLAP_S);
      const oldest = early > row.since_ts ? early : row.since_ts;
      const found = new Map<string, InboundMessage>();
      const collect = (list: Array<Record<string, unknown>>) => {
        for (const m of list) {
          const msg = readMessage(m, { ...account, channel: row.channel });
          if (msg && msg.userId === user && msg.ts > oldest) found.set(msg.ts, msg);
        }
      };
      const roots = new Set<string>();
      const top = await this.pages(bot, "conversations.history", { channel: row.channel, oldest });
      collect(top);
      for (const m of top) if (typeof m.thread_ts === "string") roots.add(m.thread_ts);
      // Replies are not part of the channel history: ask for each recent conversation.
      const since = new Date(Date.now() - THREAD_DAYS * 86_400_000).toISOString();
      for (const c of store.conversations(ID, { channel: row.channel, limit: MAX_THREADS })) if (c.updated_at > since) roots.add(c.root_ts);
      for (const root of roots) {
        try {
          collect(await this.pages(bot, "conversations.replies", { channel: row.channel, ts: root, oldest }));
        } catch (err) {
          // The thread was deleted in Slack
          if (!(err instanceof SlackError) || err.fatal) throw err;
        }
      }
      const messages = [...found.values()].sort((a, b) => (a.ts < b.ts ? -1 : 1));
      this.take(messages);
      if (messages.length > 0) store.advanceChannel(ID, row.channel, messages[messages.length - 1].ts);
    }
  }

  private async pages(bot: SlackCall, method: string, args: Record<string, unknown>) {
    const out: Array<Record<string, unknown>> = [];
    let cursor: string | undefined;
    for (let i = 0; i < MAX_PAGES; i++) {
      const res = await bot<{ messages?: Array<Record<string, unknown>>; response_metadata?: { next_cursor?: string } }>(method, { ...args, limit: PAGE, cursor });
      out.push(...(res.messages ?? []));
      cursor = res.response_metadata?.next_cursor || undefined;
      if (!cursor) return out;
    }
    this.log(`${method}: more than ${PAGE * MAX_PAGES} messages, the oldest were not read`);
    return out;
  }

  private transport(): ConnectorTransport {
    const call: SlackCall = (method, args) => {
      if (!this.bot) throw new RetryLater("연결되지 않았습니다.");
      return this.bot(method, args);
    };
    return {
      id: ID,
      key: ID,
      label: "슬랙",
      replyHow: "이 스레드에 답글을 달면",
      freshHow: "새 메시지로 시작하면",
      split: (text) => splitAnswer(text, PART_LIMIT),
      sendText: async (to: Destination, text: string) => {
        const wait = this.lastSend + SEND_GAP_MS - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        this.lastSend = Date.now();
        try {
          await call("chat.postMessage", { channel: to.channel, thread_ts: to.rootTs, markdown_text: text, unfurl_links: false, unfurl_media: false });
        } catch (err) {
          if (err instanceof SlackError && err.fatal) {
            const run = this.run;
            queueMicrotask(() => run === this.run && this.fail(err, "bot"));
            throw new RetryLater(err.message);
          }
          throw err;
        }
      },
      acknowledge: (msg, queued) => {
        void call("reactions.add", { channel: msg.channel, timestamp: msg.ts, name: queued ? "hourglass_flowing_sand" : "eyes" }).catch(() => {});
      },
      sendRequest: async (to, req) => {
        const { ts } = await call<{ ts: string }>("chat.postMessage", { channel: to.channel, thread_ts: to.rootTs, ...requestBlocks(req) });
        return ts;
      },
      closeRequest: async (channel, messageTs, title, outcome) => {
        const text = [title, outcome].filter(Boolean).map(escapeText).join("\n");
        await call("chat.update", { channel, ts: messageTs, text, blocks: [{ type: "section", text: { type: "mrkdwn", text: text.slice(0, 3000) } }] });
      },
    };
  }

  /** The settings screen's check: both tokens, without touching a running connection. */
  async test(): Promise<{ ok: boolean; message: string }> {
    const s = this.deps.settings();
    if (!s.appToken || !s.botToken) return { ok: false, message: "토큰 두 개를 넣어 주세요." };
    let which: "bot" | "app" = "bot";
    try {
      const base = slackApiBase();
      const me = await slackClient(s.botToken, base)<{ team: string }>("auth.test");
      which = "app";
      await slackClient(s.appToken, base)("apps.connections.open");
      if (s.enabled && this.state.state === "error") this.restart();
      return { ok: true, message: `${me.team} 워크스페이스에 연결할 수 있습니다.` };
    } catch (err) {
      return { ok: false, message: explainSlackError(err, which) };
    }
  }
}
