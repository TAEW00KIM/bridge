// Which Telegram bot each Bridge bot speaks through. A table of its own: the token must not travel with the bot's
// record, which goes to windows, into the archive of a deleted bot and into exported files.

import type { DatabaseSync } from "node:sqlite";
import { PERM_MODES } from "../../settings.js";
import type { ClaudePermMode } from "../../types.js";

export const TELEGRAM_TOKEN = /^\d{6,14}:[A-Za-z0-9_-]{30,80}$/;
const USER_ID = /^[1-9]\d{0,15}$/;
const MAX_PEOPLE = 20;

export interface TelegramLink {
  botId: string;
  /** The Telegram bot's own number, the part of the token before the colon. It stays when the token is renewed. */
  telegramId: string;
  token: string;
  /** Numeric ids of the people who may write to this bot. Each joins with a link of this bot. */
  allowedUsers: string[];
  allowCompany: boolean;
  claudePermMode: ClaudePermMode;
}

export const telegramIdOf = (token: string) => token.split(":")[0];

/**
 * What belongs to one connection in the connector_* tables. A person's private chat has the same number with every
 * Telegram bot, and message numbers start over with each, so neither may be looked up without this.
 */
export const telegramKey = (link: Pick<TelegramLink, "botId" | "telegramId">) => `telegram:${link.botId}:${link.telegramId}`;

interface Row {
  bot_id: string;
  telegram_id: string;
  token: string;
  allowed_users: string;
  allow_company: number;
  claude_perm_mode: string;
}

const people = (raw: unknown): string[] =>
  Array.isArray(raw) ? Array.from(new Set(raw.filter((x): x is string => typeof x === "string" && USER_ID.test(x)))).slice(0, MAX_PEOPLE) : [];
const permMode = (raw: unknown): ClaudePermMode => PERM_MODES.find((m) => m === raw) ?? "acceptEdits";

export class TelegramLinks {
  constructor(private db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS telegram_links (
        bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
        telegram_id TEXT NOT NULL UNIQUE,
        token TEXT NOT NULL,
        allowed_users TEXT NOT NULL DEFAULT '[]',
        allow_company INTEGER NOT NULL DEFAULT 0,
        claude_perm_mode TEXT NOT NULL DEFAULT 'acceptEdits',
        created_at TEXT NOT NULL
      );
    `);
  }

  private read(row: Row): TelegramLink {
    return {
      botId: row.bot_id,
      telegramId: row.telegram_id,
      token: row.token,
      allowedUsers: people(JSON.parse(row.allowed_users)),
      allowCompany: Boolean(row.allow_company),
      claudePermMode: permMode(row.claude_perm_mode),
    };
  }

  list(): TelegramLink[] {
    return (this.db.prepare("SELECT * FROM telegram_links ORDER BY created_at ASC, rowid ASC").all() as unknown as Row[]).map((r) => this.read(r));
  }

  get(botId: string): TelegramLink | undefined {
    const row = this.db.prepare("SELECT * FROM telegram_links WHERE bot_id = ?").get(botId) as unknown as Row | undefined;
    return row && this.read(row);
  }

  /** Throws when another bot already has this Telegram bot. */
  add(link: Omit<TelegramLink, "telegramId">) {
    this.db
      .prepare("INSERT INTO telegram_links (bot_id, telegram_id, token, allowed_users, allow_company, claude_perm_mode, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(link.botId, telegramIdOf(link.token), link.token, JSON.stringify(people(link.allowedUsers)), Number(link.allowCompany), link.claudePermMode, new Date().toISOString());
  }

  update(botId: string, patch: Partial<Pick<TelegramLink, "token" | "allowedUsers" | "allowCompany" | "claudePermMode">>) {
    const cur = this.get(botId);
    if (!cur) return;
    const next = { ...cur, ...patch };
    this.db
      .prepare("UPDATE telegram_links SET token = ?, allowed_users = ?, allow_company = ?, claude_perm_mode = ? WHERE bot_id = ?")
      .run(next.token, JSON.stringify(people(next.allowedUsers)), Number(next.allowCompany), next.claudePermMode, botId);
  }

  remove(botId: string) {
    this.db.prepare("DELETE FROM telegram_links WHERE bot_id = ?").run(botId);
    this.scrub();
  }

  /** Deleted rows are overwritten (PRAGMA secure_delete), but the write-ahead log keeps the old pages until it is emptied. */
  private scrub() {
    this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").all();
  }

  /**
   * Until 12/2026 there was one Telegram connection for the whole app, kept in the settings. It becomes the connection
   * of the bot it answered with, together with its conversations. Everything or nothing, and nothing the second time.
   */
  adoptOldSettings(log: (msg: string) => void = console.log) {
    const saved = this.db.prepare("SELECT value FROM app_settings WHERE key = 'app'").get() as { value: string } | undefined;
    let all: Record<string, unknown>;
    try {
      all = JSON.parse(saved?.value ?? "{}");
    } catch {
      return;
    }
    const old = all?.telegram as Record<string, unknown> | undefined;
    if (!old || typeof old !== "object") return;
    const token = typeof old.botToken === "string" && TELEGRAM_TOKEN.test(old.botToken) ? old.botToken : "";
    const botId = typeof old.botId === "string" && this.db.prepare("SELECT 1 FROM bots WHERE id = ?").get(old.botId) ? old.botId : "";
    delete all.telegram;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (token && botId) {
        const link = { botId, telegramId: telegramIdOf(token) };
        // Left from before a return to the old version: what was set there last counts.
        const replaced = this.db.prepare("DELETE FROM telegram_links WHERE bot_id = ? OR telegram_id = ?").run(link.botId, link.telegramId);
        if (Number(replaced.changes) > 0) log("[telegram] a connection kept from before was replaced by the one set in the earlier version");
        // It was switched off: the connection is kept, but nobody can use it until they join again.
        this.add({ botId, token, allowedUsers: old.enabled === true ? people(old.allowedUsers) : [], allowCompany: old.allowCompany === true, claudePermMode: permMode(old.claudePermMode) });
        // It stays the first one, which is the one scripts/telegram-rollback.sql gives back.
        this.db.prepare("UPDATE telegram_links SET created_at = ? WHERE bot_id = ?").run(new Date(0).toISOString(), botId);
        const key = telegramKey(link);
        // Talks that other bots had in this chat before stay behind: they must not go on through this bot.
        const own = "(thread_id IS NULL OR thread_id IN (SELECT id FROM threads WHERE bot_id = ?))";
        this.db.prepare(`UPDATE OR IGNORE connector_conversations SET connector = ? WHERE connector = 'telegram' AND ${own}`).run(key, botId);
        this.db.prepare(`UPDATE connector_outbox SET connector = ? WHERE connector = 'telegram' AND ${own}`).run(key, botId);
        for (const table of ["connector_events", "connector_channels"]) this.db.prepare(`UPDATE OR IGNORE ${table} SET connector = ? WHERE connector = 'telegram'`).run(key);
        log("[telegram] the connection from the settings now belongs to its bot");
      } else if (token) {
        log("[telegram] the old connection had no bot to answer with: its token was removed. Connect it again in a bot's settings");
      }
      this.db.prepare("UPDATE app_settings SET value = ? WHERE key = 'app'").run(JSON.stringify(all));
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    this.scrub();
  }
}
