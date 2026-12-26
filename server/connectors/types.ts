import type { PermissionRequestItem } from "../types.js";

/** Also the source_kind of turns that came in through it. */
export type ConnectorId = "slack" | "telegram";
export const isConnectorId = (v: unknown): v is ConnectorId => v === "slack" || v === "telegram";

/** Times are the service's own message ids, comparable as strings and starting with Unix seconds (Slack "ts", Telegram date and message id). */
export interface InboundMessage {
  team: string;
  channel: string;
  ts: string;
  /** The message that started the conversation this belongs to; equal to ts for one that starts it. */
  rootTs: string;
  userId: string;
  text: string;
  hasFiles: boolean;
  /** Bridge's own remark about the text, for the agent only: it takes no part in commands, titles or answers. */
  note?: string;
  eventId?: string;
}

export interface InboundAction {
  channel: string;
  /** The message that holds the buttons. */
  messageTs: string;
  userId: string;
  requestId: string;
  /** Index into the request's options, or the picked option indexes per question. */
  choice: { option: number } | { answers: number[][] };
}

export type ConnectorState = "off" | "setup" | "connecting" | "connected" | "error";

export interface ConnectorStatus {
  id: string;
  state: ConnectorState;
  /** Why it is not connected, in words the user can act on. */
  detail: string;
  account: string;
  connectedAt: string | null;
}

export interface Destination {
  channel: string;
  rootTs: string;
}

/** What a service has to provide. Everything about bots, sessions and who may ask lives in ConnectorHub. */
export interface ConnectorTransport {
  readonly id: ConnectorId;
  /** What this connection's rows in the connector_* tables go by. Two connections to one service never share it. */
  readonly key: string;
  /** The service's name in messages. */
  readonly label: string;
  /** How the person goes on with a conversation, up to "... 이어서 합니다". */
  readonly replyHow: string;
  /** How to start another conversation there, as the first half of a sentence. */
  readonly freshHow: string;
  /** Posts text. Throws RetryLater to keep it for another try; any other error drops it. */
  sendText(to: Destination, text: string): Promise<void>;
  acknowledge(msg: InboundMessage, queued: boolean): void;
  /** Shows an approval or question with buttons. Returns the message id, for closing it later. */
  sendRequest(to: Destination, req: PermissionRequestItem): Promise<string>;
  /** Replaces the buttons with what happened. */
  closeRequest(channel: string, messageTs: string, title: string, outcome: string): Promise<void>;
  /** Splits an answer into messages the service accepts. */
  split(text: string): string[];
}

export class RetryLater extends Error {
  /** `asked`: the service itself named the wait. */
  constructor(message: string, readonly afterMs = 15_000, readonly asked = false) {
    super(message);
  }
}
