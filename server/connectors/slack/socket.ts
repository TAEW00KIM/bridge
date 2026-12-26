import diagnostics from "node:diagnostics_channel";
import { RetryLater } from "../types.js";
import { assertSlackAddress, SlackError, type SlackCall } from "./api.js";

export interface SocketEnvelope {
  type: string;
  payload: Record<string, unknown>;
}

interface SocketOptions {
  open: SlackCall;
  base: string;
  onConnected: () => void;
  onDropped: (reason: string) => void;
  onEnvelope: (env: SocketEnvelope) => void;
  /** The connection cannot work until the user changes something. */
  onFatal: (err: unknown) => void;
  log: (msg: string) => void;
}

const HELLO_TIMEOUT_MS = 20_000;
const WATCH_MS = 10_000;
/** Slack's own Node SDK gives up after 30 s without a ping; twice that avoids false alarms on a slow link. */
const PING_SILENCE_MS = 60_000;
/** A timer that comes this late means the Mac slept, and a socket from before the sleep is usually dead. */
const SLEEP_GAP_MS = 45_000;
const MAX_BACKOFF_MS = 60_000;

/** One Socket Mode connection, kept open. Slack replaces it every few hours, so reconnecting is normal. */
export class SlackSocket {
  private ws: WebSocket | null = null;
  private stopped = true;
  private failures = 0;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private helloTimer: ReturnType<typeof setTimeout> | null = null;
  private watch: ReturnType<typeof setInterval> | null = null;
  private lastTick = 0;
  private lastPing = 0;
  private readonly onPing = (message: unknown) => {
    if ((message as { websocket?: unknown }).websocket === this.ws) this.lastPing = Date.now();
  };

  constructor(private opts: SocketOptions) {}

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    diagnostics.subscribe("undici:websocket:ping", this.onPing);
    this.lastTick = Date.now();
    this.watch = setInterval(() => this.check(), WATCH_MS);
    this.watch.unref?.();
    void this.connect();
  }

  stop() {
    this.stopped = true;
    diagnostics.unsubscribe("undici:websocket:ping", this.onPing);
    if (this.watch) clearInterval(this.watch);
    if (this.retry) clearTimeout(this.retry);
    this.watch = this.retry = null;
    this.release();
  }

  private release() {
    if (this.helloTimer) clearTimeout(this.helloTimer);
    this.helloTimer = null;
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {
      // already closed
    }
  }

  private check() {
    const now = Date.now();
    const slept = now - this.lastTick > SLEEP_GAP_MS;
    this.lastTick = now;
    if (slept) this.reconnect("잠자기에서 깨어남", 0);
    else if (this.ws && this.lastPing > 0 && now - this.lastPing > PING_SILENCE_MS) this.reconnect("응답 없음", 0);
  }

  /** Drops this connection and opens another. */
  private reconnect(reason: string, delayMs?: number) {
    if (this.stopped) return;
    const had = Boolean(this.ws);
    this.release();
    if (had) this.opts.onDropped(reason);
    if (this.retry) clearTimeout(this.retry);
    const wait = delayMs ?? Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(this.failures, 6));
    this.failures += 1;
    this.retry = setTimeout(() => void this.connect(), wait);
    this.retry.unref?.();
  }

  private async connect() {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    let url: string;
    try {
      // The address holds a one-time ticket: never logged.
      url = (await this.opts.open<{ url: string }>("apps.connections.open")).url;
      assertSlackAddress(url, this.opts.base);
    } catch (err) {
      if (this.stopped) return;
      if (err instanceof SlackError && err.fatal) return this.opts.onFatal(err);
      this.opts.log(`connection not opened: ${err instanceof Error ? err.message : String(err)}`);
      return this.reconnect("연결하지 못함", err instanceof RetryLater && this.failures === 0 ? 1000 : undefined);
    }
    if (this.stopped || this.ws) return;
    const ws = new WebSocket(url);
    this.ws = ws;
    this.lastPing = 0;
    const mine = () => this.ws === ws;
    this.helloTimer = setTimeout(() => mine() && this.reconnect("인사를 받지 못함"), HELLO_TIMEOUT_MS);
    this.helloTimer.unref?.();
    ws.onclose = () => mine() && this.reconnect("연결이 끊김");
    ws.onerror = () => mine() && this.reconnect("연결 오류");
    ws.onmessage = (ev) => mine() && this.receive(ws, String(ev.data));
  }

  private receive(ws: WebSocket, data: string) {
    let msg: { type?: string; reason?: string; envelope_id?: string; payload?: Record<string, unknown> };
    try {
      msg = JSON.parse(data) as typeof msg;
    } catch {
      return;
    }
    // First of all, whatever it is: Slack sends an unacknowledged envelope again.
    if (msg.envelope_id) ws.send(JSON.stringify({ envelope_id: msg.envelope_id }));
    if (msg.type === "hello") {
      if (this.helloTimer) clearTimeout(this.helloTimer);
      this.helloTimer = null;
      this.failures = 0;
      this.opts.onConnected();
    } else if (msg.type === "disconnect") {
      if (msg.reason === "link_disabled") this.opts.onFatal(new Error("Slack 앱에서 Socket Mode가 꺼져 있습니다. 앱 설정에서 켜 주세요."));
      else this.reconnect("Slack이 연결을 바꿈", 0);
    } else if (msg.envelope_id && msg.type && msg.payload) {
      this.opts.onEnvelope({ type: msg.type, payload: msg.payload });
    }
  }
}
