// Per-session message queue, persisted in the DB (queued_messages).
// A message sent to a busy session (by the user from any device, or by another session over MCP) waits here and the
// server sends it when the session's turn ends, one message per turn, in arrival order. The server is the only
// dispatcher, so the list survives session switches, reloads and devices, and two clients never both send.

import { type ConnectorId, isConnectorId } from "./connectors/types.js";
import crypto from "node:crypto";
import type { QueuedMessageRow } from "./types.js";

export interface QueuedMessage {
  id: string;
  threadId: string;
  prompt: string;
  target: "primary" | "verifier";
  attachments: string[];
  autoVerify: boolean | null;
  source: "user" | "session" | ConnectorId;
  sourceThreadId: string | null;
  createdAt: string;
}

export interface EnqueueInput {
  prompt: string;
  target?: "primary" | "verifier";
  attachments?: string[];
  autoVerify?: boolean | null;
  source?: "user" | "session" | ConnectorId;
  sourceThreadId?: string | null;
}

export interface MessageQueueStore {
  insert: (row: QueuedMessageRow) => QueuedMessageRow;
  list: (threadId?: string) => QueuedMessageRow[];
  remove: (id: string) => boolean;
  minSeq: () => number;
}

export interface MessageQueueDeps {
  store: MessageQueueStore;
  /** True while that side of the session runs a turn or is otherwise busy (compaction). */
  isBusy: (threadId: string, target: QueuedMessage["target"]) => boolean;
  /** Session exists and is not archived. */
  canReceive: (threadId: string) => boolean;
  /** Start a turn for the message. Returns true once the run is registered (synchronously), false if it could not start. */
  send: (threadId: string, msg: QueuedMessage) => boolean;
  onChange?: (threadId: string) => void;
  /** A message left the queue to the session: sent as a turn, or pulled with bridge_check_inbox. */
  onDelivered?: (msg: QueuedMessage) => void;
  log?: (msg: string) => void;
  /** Wait after an aborted run so an interrupting message or close goes first. */
  abortedDrainDelayMs?: number;
}

function fromRow(r: QueuedMessageRow): QueuedMessage {
  let attachments: string[] = [];
  try {
    const parsed = JSON.parse(r.attachments_json || "[]");
    if (Array.isArray(parsed)) attachments = parsed.filter((x): x is string => typeof x === "string");
  } catch {
    attachments = [];
  }
  return {
    id: r.id,
    threadId: r.thread_id,
    prompt: r.prompt,
    target: r.target === "verifier" ? "verifier" : "primary",
    attachments,
    autoVerify: r.auto_verify === null || r.auto_verify === undefined ? null : Boolean(r.auto_verify),
    source: r.source === "session" || isConnectorId(r.source) ? r.source : "user",
    sourceThreadId: r.source_thread_id ?? null,
    createdAt: r.created_at,
  };
}

export class MessageQueue {
  /** `${threadId}:${target}`. The user pressed stop: skip the auto-dispatch for that run's end (the list stays). */
  private suppressed = new Set<string>();
  /** Restored from the DB at startup: wait for the session's next turn end or an explicit send, never auto-send cold. */
  private held = new Set<string>();

  constructor(private deps: MessageQueueDeps) {
    for (const r of deps.store.list()) this.held.add(r.thread_id);
  }

  list(threadId: string): QueuedMessage[] {
    return this.deps.store.list(threadId).map(fromRow);
  }

  /** All queued messages grouped by thread (for the thread list). */
  byThread(): Map<string, QueuedMessage[]> {
    const out = new Map<string, QueuedMessage[]>();
    for (const r of this.deps.store.list()) {
      const m = fromRow(r);
      const arr = out.get(m.threadId) ?? [];
      arr.push(m);
      out.set(m.threadId, arr);
    }
    return out;
  }

  isHeld(threadId: string): boolean {
    return this.held.has(threadId);
  }

  /** Adds a message at the end. position is 1-based within the session's queue. */
  enqueue(threadId: string, input: EnqueueInput): { message: QueuedMessage; position: number; dispatched: boolean } {
    const row = this.deps.store.insert({
      id: crypto.randomUUID(),
      thread_id: threadId,
      prompt: input.prompt,
      target: input.target === "verifier" ? "verifier" : "primary",
      attachments_json: JSON.stringify(input.attachments ?? []),
      auto_verify: input.autoVerify === null || input.autoVerify === undefined ? null : input.autoVerify ? 1 : 0,
      source: input.source ?? "user",
      source_thread_id: input.sourceThreadId ?? null,
      created_at: new Date().toISOString(),
    });
    const message = fromRow(row);
    // Someone is using the session again: restored messages are live too (they keep their place in front).
    this.held.delete(threadId);
    const position = this.list(threadId).findIndex((m) => m.id === message.id) + 1;
    this.deps.onChange?.(threadId);
    // The session may have gone idle between the caller's busy check and now.
    const dispatched = this.drain(threadId, message.target) === message.id;
    return { message, position, dispatched };
  }

  remove(threadId: string, id: string): boolean {
    const found = this.list(threadId).some((m) => m.id === id);
    if (!found) return false;
    const ok = this.deps.store.remove(id);
    if (ok) this.deps.onChange?.(threadId);
    return ok;
  }

  /** Removes and returns a message (for "send now"). */
  take(threadId: string, id: string): QueuedMessage | null {
    const msg = this.list(threadId).find((m) => m.id === id) ?? null;
    if (!msg || !this.deps.store.remove(id)) return null;
    this.deps.onChange?.(threadId);
    return msg;
  }

  /**
   * Removes and returns every message other sessions sent to this one (source "session"), oldest first, for
   * bridge_check_inbox during a long turn. Messages the user queued stay for the turn end.
   */
  takeFromSessions(threadId: string): QueuedMessage[] {
    const taken: QueuedMessage[] = [];
    for (const msg of this.list(threadId)) {
      if (msg.source !== "session") continue;
      if (this.deps.store.remove(msg.id)) taken.push(msg);
    }
    if (taken.length > 0) {
      this.deps.onChange?.(threadId);
      for (const msg of taken) this.notifyDelivered(msg);
    }
    return taken;
  }

  notifyDelivered(msg: QueuedMessage) {
    try {
      this.deps.onDelivered?.(msg);
    } catch (err) {
      this.deps.log?.(`[message-queue] onDelivered failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Puts a message back at the front (a send that could not start). */
  restoreFront(msg: QueuedMessage) {
    this.deps.store.insert({
      id: msg.id,
      thread_id: msg.threadId,
      seq: this.deps.store.minSeq() - 1,
      prompt: msg.prompt,
      target: msg.target,
      attachments_json: JSON.stringify(msg.attachments),
      auto_verify: msg.autoVerify === null ? null : msg.autoVerify ? 1 : 0,
      source: msg.source,
      source_thread_id: msg.sourceThreadId,
      created_at: msg.createdAt,
    });
    this.deps.onChange?.(msg.threadId);
  }

  clearHold(threadId: string) {
    this.held.delete(threadId);
  }

  /** Called from the user stop button path (/abort), not from interrupts or timeouts. */
  noteUserAbort(threadId: string, target: QueuedMessage["target"] = "primary") {
    this.suppressed.add(`${threadId}:${target}`);
  }

  /** Call once per finished run. Sends the next message unless the user just stopped the run. */
  onRunFinished(threadId: string, aborted: boolean, target?: QueuedMessage["target"]): void {
    if (this.suppressed.delete(`${threadId}:${target ?? "primary"}`)) return;
    this.held.delete(threadId);
    if (aborted) {
      // A timer can outlive the store (app shutdown, a test closing its db): log instead of throwing from a timer.
      const timer = setTimeout(() => {
        try {
          this.drain(threadId, target);
        } catch (err) {
          console.warn(`[message-queue] delayed drain skipped for ${threadId}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }, this.deps.abortedDrainDelayMs ?? 300);
      timer.unref?.();
      return;
    }
    this.drain(threadId, target);
  }

  /**
   * Sends the first queued message of each side that is idle, or of `target` alone. The two sides of a pair do not
   * wait for each other. Returns the id of the first one sent, or null.
   */
  drain(threadId: string, target?: QueuedMessage["target"]): string | null {
    if (!target) {
      const main = this.drain(threadId, "primary");
      const other = this.drain(threadId, "verifier");
      return main ?? other;
    }
    if (this.held.has(threadId)) return null;
    if (!this.deps.canReceive(threadId) || this.deps.isBusy(threadId, target)) return null;
    const first = this.list(threadId).find((m) => m.target === target);
    if (!first) return null;
    if (!this.deps.store.remove(first.id)) return null;
    let started = false;
    try {
      started = this.deps.send(threadId, first);
    } catch (err) {
      this.deps.log?.(`[message-queue] send failed (${threadId}): ${err instanceof Error ? err.message : String(err)}`);
      started = false;
    }
    if (!started) {
      this.restoreFront(first);
      return null;
    }
    this.deps.onChange?.(threadId);
    this.notifyDelivered(first);
    return first.id;
  }
}
