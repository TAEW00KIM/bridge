// Which other devices may use this Bridge.
//
// Tailscale says whose device is calling, not who on it: a second Mac of the same account can run a bot that reads
// mail and has a shell. So a device is let in only after the user has allowed it in Bridge's window on this Mac. It
// then holds a secret for each browser on it, in a cookie its scripts cannot read. Design notes: docs/devices.md.
//
// A cookie goes to every port of a host, also to a server an agent started there. That is why a secret counts only
// from the device it was made for: Tailscale's own id of the node, which another node cannot take on.

import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { TailnetPeer } from "./tailscale.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export const CODE_TTL_MS = 5 * MINUTE;
/** How long an allowed browser has to pick up its secret. */
const PICK_UP_MS = 2 * MINUTE;
const MAX_WRONG = 5;
const BLOCK_MS = 10 * MINUTE;
const MAX_WAITING_PER_NODE = 3;
const MAX_WAITING = 10;
const MAX_ASKS_PER_HOUR = 10;
/** Browsers of one device. A phone has several: Safari and the Home Screen app, each per address. */
const MAX_SECRETS = 20;
/** For how long after the update a phone that could use Bridge before gets its secrets without being asked. */
export const KEEP_PHONES_MS = 30 * DAY;
/** Tailscale may not be up when the new version starts. How long to go on looking for the phones. */
const LOOK_FOR_PHONES_MS = 60 * MINUTE;
const PHONE_SEEN_WITHIN_MS = 30 * DAY;
/** Browsers keep a cookie 400 days at most; it is set again while the device is in use. */
export const COOKIE_MAX_AGE_S = 400 * 24 * 60 * 60;
const RENEW_MS = DAY;
/** Requests a page sends at once share one new secret. */
const SAME_BURST_MS = 10_000;

/** The device at the other end, as Tailscale describes it. Nothing here comes from the request. */
export interface Peer {
  nodeId: string;
  name: string;
  os: string;
}

export interface DeviceView {
  id: string;
  name: string;
  os: string;
  /** upgrade: a phone that was in use before devices had to be registered. */
  how: "allowed" | "upgrade";
  createdAt: number;
  lastUsedAt: number | null;
}

export interface RequestView {
  id: string;
  name: string;
  os: string;
  code: string;
  expiresAt: number;
}

interface DeviceRow {
  id: string;
  node_id: string;
  name: string;
  os: string;
  how: "allowed" | "upgrade";
  created_at: number;
  last_used_at: number | null;
  auto_until: number | null;
}
interface SecretRow {
  hash: string;
  device_id: string;
  last_used_at: number | null;
  renewed_at: number;
}

interface Waiting {
  id: string;
  peer: Peer;
  code: string;
  /** Held by the browser that asked, so nobody else can pick up what it was given. */
  ticketHash: string;
  expiresAt: number;
  wrong: number;
  allowed: boolean;
}

export type AskResult = { ok: true; code: string; expiresAt: number; ticket: string } | { ok: false; retryAt: number };
export type AskState = "waiting" | "none" | "refused";
export type AllowResult = "ok" | "gone" | "wrong" | "blocked";

/** Only what is needed to cut a connection. */
export interface Cuttable {
  destroy(): unknown;
  once(event: "close", fn: () => void): unknown;
}

const hash = (secret: string) => crypto.createHash("sha256").update(secret).digest("hex");
const newSecret = () => crypto.randomBytes(32).toString("base64url");
const looksLikeSecret = (s: string) => /^[A-Za-z0-9_-]{43}$/.test(s);

/**
 * The phones to keep after the update: iOS devices of the same account that were there before it and in use lately.
 *
 * A device tells Tailscale itself which system it runs, so whoever controls Tailscale on it (root on a Mac) could
 * claim to be an iPhone. The answer is therefore taken once, for devices that already existed when the new version
 * first started, and bound to the node's id. What a device claims later changes nothing.
 */
export function phonesToKeep(peers: TailnetPeer[], before: number, now: number): Peer[] {
  return peers
    .filter((p) => p.own && p.os === "iOS" && !p.expired && !p.tagged && p.nodeId)
    .filter((p) => p.createdAt > 0 && p.createdAt < before)
    .filter((p) => p.online || now - p.lastSeen < PHONE_SEEN_WITHIN_MS)
    .map(({ nodeId, name, os }) => ({ nodeId, name, os }));
}

export class RemoteDevices {
  /** Tests move it. */
  now: () => number = Date.now;
  /** Something the list on the screen shows has changed. */
  onChange: () => void = () => {};
  onRemoved: (deviceId: string) => void = () => {};

  /**
   * Part of the cookies' names. Browsers keep cookies by host name whatever the port, so a second Bridge on the same
   * Mac would replace this one's.
   */
  readonly serverId: string;

  private waiting = new Map<string, Waiting>();
  private refusedTickets = new Map<string, number>();
  private blocked = new Map<string, number>();
  private asks = new Map<string, number[]>();
  private fresh = new Map<string, { secret: string; at: number }>();
  private open = new Map<string, Set<Cuttable>>();

  /** `upgraded`: the database was made by a version that did not register devices. */
  constructor(private db: DatabaseSync, upgraded: boolean) {
    const known = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'remote_devices'").get();
    db.exec(`
      CREATE TABLE IF NOT EXISTS remote_devices (
        id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        os TEXT NOT NULL,
        how TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        auto_until INTEGER
      );
      CREATE TABLE IF NOT EXISTS remote_device_secrets (
        hash TEXT PRIMARY KEY,
        device_id TEXT NOT NULL REFERENCES remote_devices(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        renewed_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS remote_device_upgrade (at INTEGER NOT NULL, done INTEGER NOT NULL);
    `);
    db.prepare("INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES ('server_id', ?, ?)").run(crypto.randomBytes(4).toString("hex"), new Date().toISOString());
    this.serverId = (db.prepare("SELECT value FROM app_settings WHERE key = 'server_id'").get() as { value: string }).value;
    if (!known) db.prepare("INSERT INTO remote_device_upgrade (at, done) VALUES (?, ?)").run(Date.now(), upgraded ? 0 : 1);
  }

  /* ---------- the phones that were in use before ---------- */

  get lookingForPhones(): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM remote_device_upgrade WHERE done = 0").get());
  }

  /** Once, at the first start of a version that registers devices. `remoteAccess`: off means no phone was in use. */
  keepPhones(peers: TailnetPeer[] | undefined, remoteAccess: boolean, log: (msg: string) => void = console.log): void {
    const row = this.db.prepare("SELECT at FROM remote_device_upgrade WHERE done = 0").get() as { at: number } | undefined;
    if (!row || !peers) return;
    const now = this.now();
    const phones = remoteAccess ? phonesToKeep(peers, row.at, now) : [];
    if (phones.length === 0 && remoteAccess && now - row.at < LOOK_FOR_PHONES_MS) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const p of phones) {
        this.db
          .prepare("INSERT OR IGNORE INTO remote_devices (id, node_id, name, os, how, created_at, auto_until) VALUES (?, ?, ?, ?, 'upgrade', ?, ?)")
          .run(crypto.randomUUID(), p.nodeId, p.name, p.os, now, now + KEEP_PHONES_MS);
      }
      this.db.prepare("UPDATE remote_device_upgrade SET done = 1").run();
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    log(`[devices] kept from before the update: ${phones.map((p) => p.name).join(", ") || "none"}`);
    if (phones.length > 0) this.onChange();
  }

  /* ---------- every request ---------- */

  /**
   * The device a request comes from, or null when it is not registered. `renew`: the secret the browser should be
   * given (again) with the answer.
   */
  admit(peer: Peer, secrets: string[], canSetCookie: boolean): { deviceId: string; renew: string | null } | null {
    const now = this.now();
    // All of them: a page on another port of this Mac can add cookies, which must not hide the real one. Node bounds the header.
    for (const secret of secrets.filter(looksLikeSecret)) {
      const row = this.db
        .prepare("SELECT s.* FROM remote_device_secrets s JOIN remote_devices d ON d.id = s.device_id WHERE s.hash = ? AND d.node_id = ?")
        .get(hash(secret), peer.nodeId) as unknown as SecretRow | undefined;
      if (!row) continue;
      if (now - (row.last_used_at ?? 0) > MINUTE) {
        this.db.prepare("UPDATE remote_device_secrets SET last_used_at = ? WHERE hash = ?").run(now, row.hash);
        this.db.prepare("UPDATE remote_devices SET last_used_at = ?, name = ? WHERE id = ?").run(now, peer.name, row.device_id);
      }
      const renew = canSetCookie && now - row.renewed_at > RENEW_MS;
      if (renew) this.db.prepare("UPDATE remote_device_secrets SET renewed_at = ? WHERE hash = ?").run(now, row.hash);
      return { deviceId: row.device_id, renew: renew ? secret : null };
    }
    const kept = this.db.prepare("SELECT * FROM remote_devices WHERE node_id = ? AND auto_until > ?").get(peer.nodeId, now) as unknown as DeviceRow | undefined;
    if (!kept || !canSetCookie) return null;
    return { deviceId: kept.id, renew: this.issue(kept.id) };
  }

  private issue(deviceId: string): string {
    const now = this.now();
    const last = this.fresh.get(deviceId);
    if (last && now - last.at < SAME_BURST_MS) return last.secret;
    const secret = newSecret();
    // Those that never came back go first: a program that keeps no cookies must not push out the phone's own.
    const extra = this.db
      .prepare("SELECT hash FROM remote_device_secrets WHERE device_id = ? ORDER BY last_used_at IS NULL, last_used_at DESC, created_at DESC LIMIT -1 OFFSET ?")
      .all(deviceId, MAX_SECRETS - 1) as Array<{ hash: string }>;
    for (const { hash: old } of extra) this.db.prepare("DELETE FROM remote_device_secrets WHERE hash = ?").run(old);
    this.db.prepare("INSERT INTO remote_device_secrets (hash, device_id, created_at, renewed_at) VALUES (?, ?, ?, ?)").run(hash(secret), deviceId, now, now);
    this.fresh.set(deviceId, { secret, at: now });
    setTimeout(() => {
      if (this.fresh.get(deviceId)?.secret === secret) this.fresh.delete(deviceId);
    }, SAME_BURST_MS).unref?.();
    return secret;
  }

  /** Remembers a connection a registered device uses, to cut it when the device is removed. */
  track(deviceId: string, socket: Cuttable): void {
    let set = this.open.get(deviceId);
    if (!set) this.open.set(deviceId, (set = new Set()));
    if (set.has(socket)) return;
    set.add(socket);
    socket.once("close", () => {
      set.delete(socket);
      if (set.size === 0 && this.open.get(deviceId) === set) this.open.delete(deviceId);
    });
  }

  /* ---------- registering ---------- */

  private sweep(): void {
    const now = this.now();
    for (const [id, w] of this.waiting) if (w.expiresAt <= now) this.waiting.delete(id);
    for (const [node, until] of this.blocked) if (until <= now) this.blocked.delete(node);
    for (const [ticket, until] of this.refusedTickets) if (until <= now) this.refusedTickets.delete(ticket);
    for (const [node, times] of this.asks) if (times.every((t) => now - t > 60 * MINUTE)) this.asks.delete(node);
  }

  private byTicket(peer: Peer, ticket: string | undefined): Waiting | undefined {
    if (!ticket || !looksLikeSecret(ticket)) return undefined;
    const h = hash(ticket);
    return [...this.waiting.values()].find((w) => w.ticketHash === h && w.peer.nodeId === peer.nodeId);
  }

  /** A browser asks to be let in. The same browser gets the same number again while it holds. */
  ask(peer: Peer, ticket: string | undefined): AskResult {
    this.sweep();
    const now = this.now();
    const mine = this.byTicket(peer, ticket);
    if (mine) {
      // A new ticket each time: one that somebody else planted in this browser is worth nothing to them any more.
      const secret = newSecret();
      mine.ticketHash = hash(secret);
      return { ok: true, code: mine.code, expiresAt: mine.expiresAt, ticket: secret };
    }
    const until = this.blocked.get(peer.nodeId);
    if (until) return { ok: false, retryAt: until };
    const recent = (this.asks.get(peer.nodeId) ?? []).filter((t) => now - t < 60 * MINUTE);
    if (recent.length >= MAX_ASKS_PER_HOUR) return { ok: false, retryAt: recent[0] + 60 * MINUTE };
    const same = [...this.waiting.values()].filter((w) => w.peer.nodeId === peer.nodeId);
    const full = same.length >= MAX_WAITING_PER_NODE ? same : this.waiting.size >= MAX_WAITING ? [...this.waiting.values()] : null;
    if (full) return { ok: false, retryAt: Math.min(...full.map((w) => w.expiresAt)) };
    this.asks.set(peer.nodeId, [...recent, now]);
    const codes = new Set([...this.waiting.values()].map((w) => w.code));
    let code: string;
    do code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    while (codes.has(code));
    const secret = newSecret();
    const w: Waiting = { id: crypto.randomUUID(), peer, code, ticketHash: hash(secret), expiresAt: now + CODE_TTL_MS, wrong: 0, allowed: false };
    this.waiting.set(w.id, w);
    this.onChange();
    return { ok: true, code, expiresAt: w.expiresAt, ticket: secret };
  }

  /** What became of it. An allowed browser gets its secret here, once. */
  check(peer: Peer, ticket: string | undefined): { state: AskState } | { state: "allowed"; secret: string } {
    this.sweep();
    const w = this.byTicket(peer, ticket);
    if (!w) return { state: ticket && this.refusedTickets.has(hash(ticket)) ? "refused" : "none" };
    if (!w.allowed) return { state: "waiting" };
    this.waiting.delete(w.id);
    const device = this.db.prepare("SELECT id FROM remote_devices WHERE node_id = ?").get(peer.nodeId) as { id: string } | undefined;
    if (!device) return { state: "none" };
    // Not the one another browser of the device may just have got: each has its own.
    this.fresh.delete(device.id);
    return { state: "allowed", secret: this.issue(device.id) };
  }

  /** The user allows it. `code` is the number they compared: a list that is out of date must not let in another one. */
  allow(id: string, code: string): AllowResult {
    this.sweep();
    const w = this.waiting.get(id);
    if (!w || w.allowed) return "gone";
    if (w.code !== code) {
      w.wrong += 1;
      if (w.wrong < MAX_WRONG) return "wrong";
      this.drop(w);
      return "blocked";
    }
    const now = this.now();
    w.allowed = true;
    w.expiresAt = Math.max(w.expiresAt, now + PICK_UP_MS);
    this.db
      .prepare(
        `INSERT INTO remote_devices (id, node_id, name, os, how, created_at) VALUES (?, ?, ?, ?, 'allowed', ?)
         ON CONFLICT(node_id) DO UPDATE SET name = excluded.name, os = excluded.os`
      )
      .run(crypto.randomUUID(), w.peer.nodeId, w.peer.name, w.peer.os, now);
    this.onChange();
    return "ok";
  }

  /** The user typed the number they read on the device, on a Mac without a window (owner-notes.ts). Its name, or null. */
  allowByCode(code: string): string | null {
    this.sweep();
    const w = [...this.waiting.values()].find((x) => x.code === code && !x.allowed);
    return w && this.allow(w.id, code) === "ok" ? w.peer.name : null;
  }

  removeByName(name: string): boolean {
    const row = this.db.prepare("SELECT id FROM remote_devices WHERE name = ? OR id = ?").get(name, name) as { id: string } | undefined;
    return row ? this.remove(row.id) : false;
  }

  refuse(id: string): boolean {
    const w = this.waiting.get(id);
    if (!w || w.allowed) return false;
    this.drop(w);
    return true;
  }

  /**
   * Nobody on the device may ask anew for a while. What already waits stays: the user may be refusing a program that
   * asked next to their own browser.
   */
  private drop(w: Waiting): void {
    const until = this.now() + BLOCK_MS;
    this.blocked.set(w.peer.nodeId, until);
    this.refusedTickets.set(w.ticketHash, until);
    this.waiting.delete(w.id);
    this.onChange();
  }

  /* ---------- the list ---------- */

  list(): DeviceView[] {
    const rows = this.db.prepare("SELECT * FROM remote_devices ORDER BY created_at ASC, rowid ASC").all() as unknown as DeviceRow[];
    return rows.map((r) => ({ id: r.id, name: r.name, os: r.os, how: r.how, createdAt: r.created_at, lastUsedAt: r.last_used_at }));
  }

  requests(): RequestView[] {
    this.sweep();
    return [...this.waiting.values()].filter((w) => !w.allowed).map((w) => ({ id: w.id, name: w.peer.name, os: w.peer.os, code: w.code, expiresAt: w.expiresAt }));
  }

  /** Ends its registration and every connection it has open. */
  remove(id: string): boolean {
    const row = this.db.prepare("SELECT node_id FROM remote_devices WHERE id = ?").get(id) as { node_id: string } | undefined;
    if (!row) return false;
    this.db.prepare("DELETE FROM remote_devices WHERE id = ?").run(id);
    this.fresh.delete(id);
    // Allowed a moment ago and not picked up yet.
    for (const [key, w] of this.waiting) if (w.peer.nodeId === row.node_id) this.waiting.delete(key);
    this.onRemoved(id);
    for (const socket of [...(this.open.get(id) ?? [])]) socket.destroy();
    this.open.delete(id);
    this.onChange();
    return true;
  }
}
