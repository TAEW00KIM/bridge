import type { DatabaseSync } from "node:sqlite";

export interface ConversationRow {
  connector: string;
  team: string;
  channel: string;
  root_ts: string;
  user_id: string;
  /** Null once the Bridge session was deleted. */
  thread_id: string | null;
  /** User messages up to this time have been answered. */
  answered_at: string;
  updated_at: string;
}

export interface ChannelRow {
  connector: string;
  team: string;
  channel: string;
  user_id: string;
  /** Messages before this were sent while the connector was off or the person was not allowed. */
  since_ts: string;
  /** Everything up to here has been read. */
  last_ts: string;
}

export interface OutboxRow {
  id: number;
  connector: string;
  channel: string;
  root_ts: string;
  thread_id: string | null;
  body: string;
  created_at: string;
}

const KEEP_DAYS = 30;
const OUTBOX_DAYS = 7;

export class ConnectorStore {
  constructor(private db: DatabaseSync) {
    db.exec(`
      -- One conversation in an outside service (a Slack thread) and the Bridge session it continues.
      CREATE TABLE IF NOT EXISTS connector_conversations (
        connector TEXT NOT NULL,
        team TEXT NOT NULL,
        channel TEXT NOT NULL,
        root_ts TEXT NOT NULL,
        user_id TEXT NOT NULL,
        thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
        answered_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (connector, channel, root_ts)
      );
      CREATE INDEX IF NOT EXISTS idx_connector_conversations_thread ON connector_conversations(thread_id);
      -- Messages already taken, so a redelivery or a catch-up read never runs one twice. No message text.
      CREATE TABLE IF NOT EXISTS connector_events (
        connector TEXT NOT NULL,
        channel TEXT NOT NULL,
        ts TEXT NOT NULL,
        event_id TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (connector, channel, ts),
        UNIQUE (connector, event_id)
      );
      CREATE TABLE IF NOT EXISTS connector_channels (
        connector TEXT NOT NULL,
        team TEXT NOT NULL,
        channel TEXT NOT NULL,
        user_id TEXT NOT NULL,
        since_ts TEXT NOT NULL,
        last_ts TEXT NOT NULL,
        PRIMARY KEY (connector, channel)
      );
      -- Answers waiting to be sent: a run can end while the network is down.
      CREATE TABLE IF NOT EXISTS connector_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        connector TEXT NOT NULL,
        channel TEXT NOT NULL,
        root_ts TEXT NOT NULL,
        thread_id TEXT,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }

  /** True the first time a message is seen. */
  claim(connector: string, channel: string, ts: string, eventId?: string): boolean {
    const res = this.db
      .prepare("INSERT OR IGNORE INTO connector_events (connector, channel, ts, event_id, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(connector, channel, ts, eventId ?? null, new Date().toISOString());
    return Number(res.changes) > 0;
  }

  /** Taken before. Looks only, for work that costs something and comes before the claim. */
  taken(connector: string, channel: string, ts: string): boolean {
    return this.db.prepare("SELECT 1 FROM connector_events WHERE connector = ? AND channel = ? AND ts = ?").get(connector, channel, ts) !== undefined;
  }

  prune() {
    const before = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    this.db.prepare("DELETE FROM connector_events WHERE created_at < ?").run(before(KEEP_DAYS));
    this.db.prepare("DELETE FROM connector_outbox WHERE created_at < ?").run(before(OUTBOX_DAYS));
  }

  conversation(connector: string, channel: string, rootTs: string): ConversationRow | undefined {
    return this.db
      .prepare("SELECT * FROM connector_conversations WHERE connector = ? AND channel = ? AND root_ts = ?")
      .get(connector, channel, rootTs) as unknown as ConversationRow | undefined;
  }

  conversationByThread(connector: string, threadId: string): ConversationRow | undefined {
    return this.db
      .prepare("SELECT * FROM connector_conversations WHERE connector = ? AND thread_id = ?")
      .get(connector, threadId) as unknown as ConversationRow | undefined;
  }

  /** The session belongs to a conversation in any outside service. */
  holdsThread(threadId: string): boolean {
    return this.db.prepare("SELECT 1 FROM connector_conversations WHERE thread_id = ? LIMIT 1").get(threadId) !== undefined;
  }

  conversations(connector: string, opts: { channel?: string; limit?: number } = {}): ConversationRow[] {
    return this.db
      .prepare(
        `SELECT * FROM connector_conversations WHERE connector = @connector ${opts.channel ? "AND channel = @channel" : "AND @channel IS NULL"} ORDER BY updated_at DESC LIMIT @limit`
      )
      .all({ connector, channel: opts.channel ?? null, limit: opts.limit ?? 200 }) as unknown as ConversationRow[];
  }

  addConversation(row: Omit<ConversationRow, "answered_at" | "updated_at">) {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO connector_conversations (connector, team, channel, root_ts, user_id, thread_id, answered_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(row.connector, row.team, row.channel, row.root_ts, row.user_id, row.thread_id, "", now);
  }

  touchConversation(row: ConversationRow, answeredAt?: string) {
    this.db
      .prepare("UPDATE connector_conversations SET updated_at = ?, answered_at = COALESCE(?, answered_at) WHERE connector = ? AND channel = ? AND root_ts = ?")
      .run(new Date().toISOString(), answeredAt ?? null, row.connector, row.channel, row.root_ts);
  }

  /** Nothing written so far waits for an answer any more. */
  settle(connector: string) {
    this.db.prepare("UPDATE connector_conversations SET answered_at = ? WHERE connector = ?").run(new Date().toISOString(), connector);
  }

  channelOf(connector: string, team: string, userId: string): ChannelRow | undefined {
    return this.db
      .prepare("SELECT * FROM connector_channels WHERE connector = ? AND team = ? AND user_id = ?")
      .get(connector, team, userId) as unknown as ChannelRow | undefined;
  }

  addChannel(row: Omit<ChannelRow, "last_ts">) {
    this.db
      .prepare("INSERT OR IGNORE INTO connector_channels (connector, team, channel, user_id, since_ts, last_ts) VALUES (?, ?, ?, ?, ?, ?)")
      .run(row.connector, row.team, row.channel, row.user_id, row.since_ts, row.since_ts);
  }

  advanceChannel(connector: string, channel: string, ts: string) {
    this.db
      .prepare("UPDATE connector_channels SET last_ts = ? WHERE connector = ? AND channel = ? AND last_ts < ?")
      .run(ts, connector, channel, ts);
  }

  /** Forgets how far a person's messages were read; the next start begins at that moment. */
  forgetChannels(connector: string, exceptUsers: string[] = []) {
    const rows = this.db.prepare("SELECT channel, user_id FROM connector_channels WHERE connector = ?").all(connector) as Array<{ channel: string; user_id: string }>;
    const del = this.db.prepare("DELETE FROM connector_channels WHERE connector = ? AND channel = ?");
    for (const r of rows) if (!exceptUsers.includes(r.user_id)) del.run(connector, r.channel);
  }

  queue(row: Omit<OutboxRow, "id" | "created_at">) {
    this.db
      .prepare("INSERT INTO connector_outbox (connector, channel, root_ts, thread_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(row.connector, row.channel, row.root_ts, row.thread_id, row.body, new Date().toISOString());
  }

  nextQueued(connector: string): OutboxRow | undefined {
    return this.db.prepare("SELECT * FROM connector_outbox WHERE connector = ? ORDER BY id ASC LIMIT 1").get(connector) as unknown as OutboxRow | undefined;
  }

  unqueue(id: number) {
    this.db.prepare("DELETE FROM connector_outbox WHERE id = ?").run(id);
  }

  clearQueue(connector: string) {
    this.db.prepare("DELETE FROM connector_outbox WHERE connector = ?").run(connector);
  }
}
