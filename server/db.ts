import { DatabaseSync } from "node:sqlite";
import { getSettings } from "./settings.js";
import { ConnectorStore } from "./connectors/store.js";
import { TelegramLinks } from "./connectors/telegram/links.js";
import { RemoteDevices } from "./devices.js";
import { ResumeStore } from "./resume.js";
import { SessionCrons } from "./session-crons.js";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type {
  BotRecord,
  ClaudePermMode,
  EffortLevel,
  HandoffRecord,
  IdleCompactSettings,
  ProjectGroup,
  ProjectRecord,
  Provider,
  QueuedMessageRow,
  ScheduleRecord,
  ScheduleRun,
  SessionLinkRecord,
  SurfaceBlockRecord,
  ThreadMode,
  ThreadRecord,
  TurnRecord,
  TurnRole,
  TurnStatus,
} from "./types.js";
import {
  defaultModelForProvider,
  getDefaultProviderSync,
  getDefaultVerifierSync,
} from "./providers.js";

const DEFAULT_DATA_DIR = process.env.BRIDGE_DATA_DIR
  ? path.resolve(process.env.BRIDGE_DATA_DIR)
  : path.resolve(process.cwd(), ".data");
const DEFAULT_DB_PATH = path.join(DEFAULT_DATA_DIR, "bridge.sqlite");

export function inferProjectGroup(name: string, cwd: string): ProjectGroup {
  const n = name.toLowerCase();
  const c = cwd.toLowerCase();
  const customRules = process.env.BRIDGE_GROUP_RULES?.trim();
  if (customRules) {
    for (const pair of customRules.split(",")) {
      const [kwRaw, grpRaw] = pair.split(":");
      const kw = kwRaw?.trim().toLowerCase();
      const grp = grpRaw?.trim() as ProjectGroup | undefined;
      if (kw && grp && (n.includes(kw) || c.includes(kw))) return grp;
    }
  }
  if (n === "main" || c.endsWith("/desktop")) return "Main";
  if (n.includes("work") || c.includes("/work/") || c.includes("/company/")) return "회사";
  if (c.includes("/school/") || c.includes("/university/") || n.includes("thesis")) return "학교";
  if (n.includes("personal") || n.includes("생활") || n.includes("life")) return "생활";
  return "개발";
}

export class BridgeDB {
  private db: DatabaseSync;
  readonly connectors: ConnectorStore;
  readonly telegramLinks: TelegramLinks;
  readonly devices: RemoteDevices;
  readonly resume: ResumeStore;
  readonly crons: SessionCrons;

  constructor(dbPath = process.env.BRIDGE_DB_PATH || DEFAULT_DB_PATH) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA cache_size = -8000;");
    this.db.exec("PRAGMA temp_store = MEMORY;");
    this.db.exec("PRAGMA wal_autocheckpoint = 400;");
    this.db.exec("PRAGMA journal_size_limit = 8388608;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    // Tokens are kept here: what is deleted is overwritten, not only marked as free.
    this.db.exec("PRAGMA secure_delete = ON;");
    const existed = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'projects'").get());
    this.migrate();
    this.connectors = new ConnectorStore(this.db);
    this.telegramLinks = new TelegramLinks(this.db);
    this.devices = new RemoteDevices(this.db, existed);
    this.resume = new ResumeStore(this.db);
    this.crons = new SessionCrons(this.db);
    // Holds conversations and connector tokens. SQLite gives its side files the same mode.
    for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        // in-memory database, or no side file yet
      }
    }
  }

  close(): void {
    this.resume.stop();
    this.crons.stop();
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // ignore checkpoint error on shutdown
    }
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  private migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        cwd TEXT NOT NULL UNIQUE,
        group_name TEXT NOT NULL DEFAULT '개발',
        default_mode TEXT NOT NULL DEFAULT 'pair',
        default_provider TEXT NOT NULL DEFAULT 'agy',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'pair',
        primary_provider TEXT NOT NULL DEFAULT 'agy',
        primary_model TEXT NOT NULL DEFAULT 'gemini-4-neon-high',
        primary_sid TEXT,
        verifier_provider TEXT NOT NULL DEFAULT 'claude',
        verifier_model TEXT NOT NULL DEFAULT 'sonnet',
        verifier_sid TEXT,
        auto_verify INTEGER NOT NULL DEFAULT 0,
        allow_tests INTEGER NOT NULL DEFAULT 1,
        claude_perm_mode TEXT NOT NULL DEFAULT 'auto',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        provider TEXT,
        model TEXT,
        prompt TEXT NOT NULL,
        response TEXT NOT NULL DEFAULT '',
        thinking_text TEXT NOT NULL DEFAULT '',
        tool_events_json TEXT NOT NULL DEFAULT '[]',
        usage_json TEXT,
        status TEXT NOT NULL DEFAULT 'running',
        round INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS handoffs (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        from_turn_id TEXT NOT NULL,
        to_turn_id TEXT NOT NULL,
        round INTEGER NOT NULL,
        verdict TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        thread_id TEXT,
        prompt TEXT NOT NULL,
        interval_minutes INTEGER NOT NULL DEFAULT 60,
        daily_time TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_threads_project ON threads(project_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_turns_thread ON turns(thread_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_handoffs_thread ON handoffs(thread_id, created_at ASC);

      -- Messages waiting for a busy session (sent by the user or by another session). Sent in seq order when the
      -- session's turn ends. See server/message-queue.ts.
      CREATE TABLE IF NOT EXISTS queued_messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        prompt TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT 'primary',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        auto_verify INTEGER,
        source TEXT NOT NULL DEFAULT 'user',
        source_thread_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_queued_messages_thread ON queued_messages(thread_id, seq ASC);

      -- Names of files the user sent (kept in uploads/ under random ones), as long as the files are kept.
      CREATE TABLE IF NOT EXISTS uploads (
        filename TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      -- Bridge MCP actions a session took toward other sessions (spawn/send/close), for its own transcript.
      CREATE TABLE IF NOT EXISTS session_links (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        turn_id TEXT,
        action TEXT NOT NULL,
        target_thread_id TEXT NOT NULL,
        target_title TEXT NOT NULL DEFAULT '',
        queued INTEGER NOT NULL DEFAULT 0,
        position INTEGER,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_session_links_thread ON session_links(thread_id, created_at ASC);

      -- Declarative interactive UI blocks rendered inside a thread via Bridge Surface Protocol (MCP/API).
      CREATE TABLE IF NOT EXISTS turn_surfaces (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        turn_id TEXT,
        surface_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'card',
        fallback_text TEXT NOT NULL DEFAULT '',
        nodes_json TEXT NOT NULL DEFAULT '[]',
        state_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(thread_id, surface_id)
      );
      CREATE INDEX IF NOT EXISTS idx_turn_surfaces_thread ON turn_surfaces(thread_id, created_at ASC);

      -- What a schedule's watch found last time (watch.ts). Apart from the schedule, whose row goes out to the windows.
      CREATE TABLE IF NOT EXISTS schedule_seen (
        schedule_id TEXT PRIMARY KEY,
        seen TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS schedule_runs (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        name TEXT NOT NULL,
        thread_id TEXT,
        result TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_schedule_runs_bot ON schedule_runs(bot_id, created_at DESC);

      -- Ties conversations (threads.bot_id) and schedules (schedules.bot_id) to one bot. See server/bots.ts.
      CREATE TABLE IF NOT EXISTS bots (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        mark TEXT NOT NULL DEFAULT '',
        project_id TEXT NOT NULL REFERENCES projects(id),
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        effort TEXT NOT NULL,
        claude_perm_mode TEXT NOT NULL,
        home_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    const addedGroupCol = this.ensureColumn("projects", "group_name", "TEXT NOT NULL DEFAULT '개발'");
    this.ensureColumn("projects", "extra_dirs_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("projects", "instructions", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("projects", "sort_order", "INTEGER");
    this.ensureColumn("threads", "worktree_path", "TEXT");
    this.ensureColumn("threads", "worktree_branch", "TEXT");
    this.ensureColumn("threads", "primary_effort", "TEXT NOT NULL DEFAULT 'high'");
    this.ensureColumn("threads", "verifier_effort", "TEXT NOT NULL DEFAULT 'medium'");
    this.ensureColumn("threads", "pinned", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("threads", "archived", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("threads", "sort_order", "INTEGER");
    this.ensureColumn("threads", "parent_thread_id", "TEXT");
    this.ensureColumn("threads", "verify_recipient", "TEXT NOT NULL DEFAULT 'agent'");
    this.ensureColumn("turns", "thinking_text", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("turns", "source_thread_id", "TEXT");
    this.ensureColumn("turns", "source_kind", "TEXT");
    this.ensureColumn("turns", "delivered_via", "TEXT");
    // The two sides of a pair (partner.ts). Empty for everything from before.
    if (this.ensureColumn("turns", "to_role", "TEXT")) {
      // Neon as the second agent now runs from a folder of its own (readerHome in adapters/agy.ts), which has none of its
      // earlier conversations. Without the old id its next prompt carries the talk so far. The ids are kept in settings.
      const old = this.db.prepare("SELECT id, verifier_sid FROM threads WHERE verifier_provider = 'agy' AND verifier_sid IS NOT NULL").all();
      if (old.length > 0) this.setSetting("neon_sids_before_reader", JSON.stringify(old));
      this.db.prepare("UPDATE threads SET verifier_sid = NULL WHERE verifier_provider = 'agy'").run();
    }
    this.ensureColumn("turns", "asked_by", "TEXT");
    this.ensureColumn("turns", "asked_at", "INTEGER");
    this.ensureColumn("session_links", "queue_id", "TEXT");
    this.ensureColumn("session_links", "delivered_at", "TEXT");
    this.ensureColumn("schedules", "enabled_at", "TEXT");
    this.ensureColumn("threads", "bot_id", "TEXT");
    // Company work went through it (see markWork). Never cleared: what was read stays read.
    this.ensureColumn("threads", "work", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("bots", "work", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("schedules", "bot_id", "TEXT");
    for (const col of ["days", "window_start", "window_end", "conditions", "place", "seen_commit", "run_started_at", "last_result", "last_note", "watch", "watch_url"]) {
      this.ensureColumn("schedules", col, "TEXT");
    }
    this.ensureColumn("schedules", "watch_always", "INTEGER NOT NULL DEFAULT 0");

    if (addedGroupCol) {
      const existingProjects = this.db.prepare("SELECT id, name, cwd FROM projects").all() as Array<{
        id: string;
        name: string;
        cwd: string;
      }>;
      const stmt = this.db.prepare("UPDATE projects SET group_name = ? WHERE id = ?");
      for (const p of existingProjects) {
        stmt.run(inferProjectGroup(p.name, p.cwd), p.id);
      }
    }

    // 서버 재시작 시 이전 실행 중 고착된 유령 턴을 안전하게 aborted로 복구
    this.db.prepare("UPDATE turns SET status = 'aborted' WHERE status = 'running'").run();
  }

  private ensureColumn(table: string, col: string, typeDef: string): boolean {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === col)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${typeDef}`);
      return true;
    }
    return false;
  }

  ensureDefaultProject(cwd: string) {
    const countRow = this.db.prepare("SELECT COUNT(*) as cnt FROM projects").get() as { cnt: number };
    if (countRow.cnt > 0) return;
    const realCwd = fs.existsSync(cwd) ? fs.realpathSync(cwd) : cwd;
    const name = path.basename(realCwd) || "workspace";
    const primary = getDefaultProviderSync();
    const verifier = getDefaultVerifierSync(primary);
    const proj = this.createProject({ name, cwd: realCwd, default_mode: "single", default_provider: primary });
    this.createThread({
      project_id: proj.id,
      title: "New session",
      mode: "single",
      primary_provider: primary,
      primary_model: defaultModelForProvider(primary),
      verifier_provider: verifier,
      verifier_model: defaultModelForProvider(verifier),
    });
  }

  listProjects(): ProjectRecord[] {
    return this.db
      .prepare("SELECT * FROM projects ORDER BY COALESCE(sort_order, 999999) ASC, created_at DESC")
      .all() as unknown as ProjectRecord[];
  }

  reorderProjects(orderedIds: string[]): void {
    const stmt = this.db.prepare("UPDATE projects SET sort_order = ? WHERE id = ?");
    orderedIds.forEach((id, idx) => {
      stmt.run(idx, id);
    });
  }

  reorderThreads(orderedIds: string[]): void {
    const stmt = this.db.prepare("UPDATE threads SET sort_order = ? WHERE id = ?");
    orderedIds.forEach((id, idx) => {
      stmt.run(idx, id);
    });
  }

  getProject(id: string): ProjectRecord | undefined {
    return this.db
      .prepare("SELECT * FROM projects WHERE id = ?")
      .get(id) as unknown as ProjectRecord | undefined;
  }

  createProject(input: {
    name: string;
    cwd: string;
    group_name?: ProjectGroup;
    extra_dirs?: string[];
    instructions?: string;
    default_mode?: ThreadMode;
    default_provider?: Provider;
  }): ProjectRecord {
    const resolved = fs.existsSync(input.cwd) ? fs.realpathSync(input.cwd) : path.resolve(input.cwd);
    const existing = this.db
      .prepare("SELECT * FROM projects WHERE cwd = ?")
      .get(resolved) as unknown as ProjectRecord | undefined;
    if (existing) return existing;

    const cleanName = input.name.trim() || path.basename(resolved);
    const extraDirs = Array.isArray(input.extra_dirs)
      ? Array.from(new Set(input.extra_dirs.map((d) => d.trim()).filter(Boolean)))
      : [];
    const rec: ProjectRecord = {
      id: crypto.randomUUID(),
      name: cleanName,
      cwd: resolved,
      group_name: input.group_name ?? inferProjectGroup(cleanName, resolved),
      extra_dirs_json: JSON.stringify(extraDirs),
      instructions: input.instructions?.trim() ?? "",
      default_mode: input.default_mode ?? "single",
      default_provider: input.default_provider ?? getDefaultProviderSync(),
      created_at: new Date().toISOString(),
    };
    this.db
      .prepare(
        "INSERT INTO projects (id, name, cwd, group_name, extra_dirs_json, instructions, default_mode, default_provider, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        rec.id,
        rec.name,
        rec.cwd,
        rec.group_name,
        rec.extra_dirs_json,
        rec.instructions,
        rec.default_mode,
        rec.default_provider,
        rec.created_at
      );
    return rec;
  }

  updateProject(
    id: string,
    patch: Partial<Pick<ProjectRecord, "name" | "group_name" | "extra_dirs_json" | "instructions" | "default_provider">>
  ): ProjectRecord | undefined {
    const current = this.getProject(id);
    if (!current) return undefined;
    const defined = Object.fromEntries(
      Object.entries(patch).filter(([, v]) => v !== undefined)
    ) as typeof patch;
    const next: ProjectRecord = { ...current, ...defined };
    this.db
      .prepare(
        "UPDATE projects SET name = ?, group_name = ?, extra_dirs_json = ?, instructions = ?, default_provider = ? WHERE id = ?"
      )
      .run(next.name, next.group_name, next.extra_dirs_json ?? "[]", next.instructions ?? "", next.default_provider, id);
    return next;
  }

  deleteProject(id: string) {
    this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
  }

  listThreads(projectId?: string): ThreadRecord[] {
    if (projectId) {
      return this.db
        .prepare(
          "SELECT * FROM threads WHERE project_id = ? ORDER BY archived ASC, COALESCE(sort_order, CASE WHEN pinned = 1 THEN -100000 ELSE 100000 END) ASC, pinned DESC, updated_at DESC"
        )
        .all(projectId) as unknown as ThreadRecord[];
    }
    return this.db
      .prepare(
        "SELECT * FROM threads ORDER BY archived ASC, COALESCE(sort_order, CASE WHEN pinned = 1 THEN -100000 ELSE 100000 END) ASC, pinned DESC, updated_at DESC"
      )
      .all() as unknown as ThreadRecord[];
  }

  getThread(id: string): ThreadRecord | undefined {
    return this.db
      .prepare("SELECT * FROM threads WHERE id = ?")
      .get(id) as unknown as ThreadRecord | undefined;
  }

  createThread(input: {
    project_id: string;
    title?: string;
    mode?: ThreadMode;
    primary_provider?: Provider;
    primary_model?: string;
    primary_effort?: EffortLevel;
    verifier_provider?: Provider;
    verifier_model?: string;
    verifier_effort?: EffortLevel;
    auto_verify?: boolean;
    allow_tests?: boolean;
    verify_recipient?: "agent" | "user";
    claude_perm_mode?: ClaudePermMode;
    pinned?: boolean;
    archived?: boolean;
    parent_thread_id?: string | null;
    worktree_path?: string | null;
    worktree_branch?: string | null;
    bot_id?: string | null;
  }): ThreadRecord {
    const now = new Date().toISOString();
    const defaults = getSettings().models;
    const mode: ThreadMode = input.mode ?? getSettings().general.newSessionMode;
    const primaryProvider: Provider = input.primary_provider ?? getDefaultProviderSync();
    const verifierProvider: Provider = input.verifier_provider ?? getDefaultVerifierSync(primaryProvider);
    const defaultModelFor = defaultModelForProvider;

    const rec: ThreadRecord = {
      id: crypto.randomUUID(),
      project_id: input.project_id,
      title: input.title?.trim() || (mode === "pair" ? "새 페어 세션" : "새 세션"),
      mode,
      primary_provider: primaryProvider,
      primary_model: input.primary_model || defaultModelFor(primaryProvider),
      primary_effort: input.primary_effort ?? defaults.primaryEffort,
      primary_sid: null,
      verifier_provider: verifierProvider,
      verifier_model: input.verifier_model || defaultModelFor(verifierProvider),
      verifier_effort: input.verifier_effort ?? defaults.verifierEffort,
      verifier_sid: null,
      auto_verify: (input.auto_verify ?? defaults.autoVerify) ? 1 : 0,
      allow_tests: (input.allow_tests ?? defaults.allowTests) ? 1 : 0,
      verify_recipient: (input.verify_recipient ?? defaults.verifyRecipient) === "user" ? "user" : "agent",
      claude_perm_mode: input.claude_perm_mode ?? defaults.claudePermMode,
      pinned: input.pinned ? 1 : 0,
      archived: input.archived ? 1 : 0,
      parent_thread_id: input.parent_thread_id ?? null,
      worktree_path: input.worktree_path ?? null,
      worktree_branch: input.worktree_branch ?? null,
      bot_id: input.bot_id ?? null,
      created_at: now,
      updated_at: now,
    };
    this.db
      .prepare(
        `INSERT INTO threads (
          id, project_id, title, mode, primary_provider, primary_model, primary_effort, primary_sid,
          verifier_provider, verifier_model, verifier_effort, verifier_sid, auto_verify, allow_tests,
          verify_recipient, claude_perm_mode, pinned, archived, parent_thread_id, worktree_path, worktree_branch, bot_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.id,
        rec.project_id,
        rec.title,
        rec.mode,
        rec.primary_provider,
        rec.primary_model,
        rec.primary_effort,
        rec.primary_sid,
        rec.verifier_provider,
        rec.verifier_model,
        rec.verifier_effort,
        rec.verifier_sid,
        rec.auto_verify,
        rec.allow_tests,
        rec.verify_recipient,
        rec.claude_perm_mode,
        rec.pinned,
        rec.archived,
        rec.parent_thread_id ?? null,
        rec.worktree_path,
        rec.worktree_branch,
        rec.bot_id ?? null,
        rec.created_at,
        rec.updated_at
      );
    if (this.isWorkProject(rec.project_id)) this.markWork(rec.id);
    return rec;
  }

  /** The thread no longer has a worktree (its folder and branch are gone): runs fall back to the project folder. */
  clearThreadWorktree(id: string): ThreadRecord | undefined {
    this.db
      .prepare("UPDATE threads SET worktree_path = NULL, worktree_branch = NULL, updated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), id);
    return this.getThread(id);
  }

  isWorkProject(projectId: string): boolean {
    return this.getProject(projectId)?.group_name === "회사";
  }

  /**
   * Company work passed through this session: it, and every session above it, which read or will read its report.
   * Kept in the row, so deleting or moving the lower session later does not make the upper one look clean.
   */
  markWork(threadId: string): void {
    const seen = new Set<string>();
    for (let id: string | null | undefined = threadId; id && !seen.has(id); id = this.getThread(id)?.parent_thread_id) {
      seen.add(id);
      this.db.prepare("UPDATE threads SET work = 1 WHERE id = ? AND work = 0").run(id);
    }
  }

  isWorkThread(threadId: string): boolean {
    const row = this.db.prepare("SELECT work, project_id FROM threads WHERE id = ?").get(threadId) as { work: number; project_id: string } | undefined;
    return Boolean(row && (row.work || this.isWorkProject(row.project_id)));
  }

  /** Looks after a company project now, or did: its memory and skills come from there. */
  isWorkBot(botId: string): boolean {
    const row = this.db.prepare("SELECT work, project_id FROM bots WHERE id = ?").get(botId) as { work: number; project_id: string } | undefined;
    return Boolean(row && (row.work || this.isWorkProject(row.project_id)));
  }

  updateThread(
    id: string,
    patch: Partial<
      Pick<
        ThreadRecord,
        | "title"
        | "mode"
        | "primary_provider"
        | "primary_model"
        | "primary_effort"
        | "primary_sid"
        | "verifier_provider"
        | "verifier_model"
        | "verifier_effort"
        | "verifier_sid"
        | "auto_verify"
        | "allow_tests"
        | "verify_recipient"
        | "claude_perm_mode"
        | "pinned"
        | "archived"
        | "parent_thread_id"
      >
    >
  ): ThreadRecord | undefined {
    const current = this.getThread(id);
    if (!current) return undefined;
    const definedPatch = Object.fromEntries(
      Object.entries(patch).filter(([, v]) => v !== undefined)
    ) as typeof patch;
    const next: ThreadRecord = {
      ...current,
      ...definedPatch,
      updated_at: new Date().toISOString(),
    };
    this.db
      .prepare(
        `UPDATE threads SET
          title = ?, mode = ?, primary_provider = ?, primary_model = ?, primary_effort = ?, primary_sid = ?,
          verifier_provider = ?, verifier_model = ?, verifier_effort = ?, verifier_sid = ?,
          auto_verify = ?, allow_tests = ?, verify_recipient = ?, claude_perm_mode = ?, pinned = ?, archived = ?, parent_thread_id = ?, updated_at = ?
        WHERE id = ?`
      )
      .run(
        next.title,
        next.mode,
        next.primary_provider,
        next.primary_model,
        next.primary_effort,
        next.primary_sid,
        next.verifier_provider,
        next.verifier_model,
        next.verifier_effort,
        next.verifier_sid,
        next.auto_verify,
        next.allow_tests,
        next.verify_recipient === "user" ? "user" : "agent",
        next.claude_perm_mode,
        next.pinned,
        next.archived,
        next.parent_thread_id ?? null,
        next.updated_at,
        id
      );
    if (next.parent_thread_id && next.parent_thread_id !== current.parent_thread_id && this.isWorkThread(id)) this.markWork(id);
    return next;
  }

  /** Swap one model id for another in every session of that provider. updated_at stays, so the session order does not change. */
  moveThreadModels(provider: Provider, from: string, to: string): number {
    const ids = this.db
      .prepare(
        `SELECT id FROM threads WHERE (primary_provider = @provider AND primary_model = @from)
           OR (verifier_provider = @provider AND verifier_model = @from)`
      )
      .all({ provider, from }) as Array<{ id: string }>;
    this.db.prepare("UPDATE threads SET primary_model = ? WHERE primary_provider = ? AND primary_model = ?").run(to, provider, from);
    this.db.prepare("UPDATE threads SET verifier_model = ? WHERE verifier_provider = ? AND verifier_model = ?").run(to, provider, from);
    return ids.length;
  }

  insertSessionLink(input: Omit<SessionLinkRecord, "id" | "created_at">): SessionLinkRecord {
    const rec: SessionLinkRecord = {
      ...input,
      queue_id: input.queue_id ?? null,
      delivered_at: input.delivered_at ?? null,
      id: crypto.randomUUID(),
      created_at: new Date().toISOString(),
    };
    this.db
      .prepare(
        "INSERT INTO session_links (id, thread_id, turn_id, action, target_thread_id, target_title, queued, position, queue_id, delivered_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        rec.id,
        rec.thread_id,
        rec.turn_id,
        rec.action,
        rec.target_thread_id,
        rec.target_title,
        rec.queued,
        rec.position,
        rec.queue_id ?? null,
        rec.delivered_at ?? null,
        rec.created_at
      );
    return rec;
  }

  /** Marks the send line(s) for a queued message as delivered. Returns the updated links (empty if none). */
  markSessionLinksDelivered(queueId: string): SessionLinkRecord[] {
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE session_links SET delivered_at = ? WHERE queue_id = ? AND delivered_at IS NULL")
      .run(now, queueId);
    return this.db
      .prepare("SELECT * FROM session_links WHERE queue_id = ? AND delivered_at = ?")
      .all(queueId, now) as unknown as SessionLinkRecord[];
  }

  listSessionLinks(threadId: string): SessionLinkRecord[] {
    return this.db
      .prepare("SELECT * FROM session_links WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(threadId) as unknown as SessionLinkRecord[];
  }

  insertQueuedMessage(row: QueuedMessageRow): QueuedMessageRow {
    const seq =
      row.seq ??
      Number(
        (this.db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM queued_messages").get() as { n: number } | undefined)
          ?.n ?? 1
      );
    this.db
      .prepare(
        "INSERT INTO queued_messages (id, thread_id, seq, prompt, target, attachments_json, auto_verify, source, source_thread_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        row.id,
        row.thread_id,
        seq,
        row.prompt,
        row.target,
        row.attachments_json,
        row.auto_verify,
        row.source,
        row.source_thread_id,
        row.created_at
      );
    return { ...row, seq };
  }

  listQueuedMessages(threadId?: string): QueuedMessageRow[] {
    if (threadId) {
      return this.db
        .prepare("SELECT * FROM queued_messages WHERE thread_id = ? ORDER BY seq ASC")
        .all(threadId) as unknown as QueuedMessageRow[];
    }
    return this.db.prepare("SELECT * FROM queued_messages ORDER BY seq ASC").all() as unknown as QueuedMessageRow[];
  }

  /** Lowest seq currently stored (for putting a failed send back at the front). */
  minQueuedSeq(): number {
    const r = this.db.prepare("SELECT MIN(seq) AS n FROM queued_messages").get() as { n: number | null } | undefined;
    return Number(r?.n ?? 1);
  }

  deleteQueuedMessage(id: string): boolean {
    const res = this.db.prepare("DELETE FROM queued_messages WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }

  deleteThread(id: string) {
    this.db.prepare("UPDATE threads SET parent_thread_id = NULL WHERE parent_thread_id = ?").run(id);
    this.db.prepare("DELETE FROM threads WHERE id = ?").run(id);
  }

  listTurns(threadId: string): TurnRecord[] {
    return this.db
      .prepare("SELECT * FROM turns WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(threadId) as unknown as TurnRecord[];
  }

  /** What was said in a session, newest first. */
  *turnTexts(threadId: string): Generator<string> {
    const rows = this.db.prepare("SELECT prompt, response FROM turns WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC").iterate(threadId);
    for (const row of rows as Iterable<{ prompt: string; response: string }>) {
      yield row.response;
      yield row.prompt;
    }
  }

  listRecentTurns(threadId: string, limit: number): { turns: TurnRecord[]; totalTurns: number; hasMore: boolean } {
    const countRow = this.db
      .prepare("SELECT COUNT(*) as cnt FROM turns WHERE thread_id = ?")
      .get(threadId) as { cnt?: number } | undefined;
    const totalTurns = Number(countRow?.cnt ?? 0);
    if (totalTurns <= limit) {
      return { turns: this.listTurns(threadId), totalTurns, hasMore: false };
    }
    const recentDesc = this.db
      .prepare("SELECT * FROM turns WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(threadId, limit) as unknown as TurnRecord[];
    recentDesc.reverse();
    return { turns: recentDesc, totalTurns, hasMore: true };
  }

  /** Under which name the user sent a file that is stored under a random one. */
  nameUpload(filename: string, name: string) {
    this.db.prepare("INSERT INTO uploads (filename, name, created_at) VALUES (?, ?, ?)").run(filename, name, new Date().toISOString());
  }

  uploadName(filename: string): string | null {
    return (this.db.prepare("SELECT name FROM uploads WHERE filename = ?").get(filename) as { name: string } | undefined)?.name ?? null;
  }

  forgetUploadsBefore(iso: string) {
    this.db.prepare("DELETE FROM uploads WHERE created_at < ?").run(iso);
  }

  /** The beginning of what was last asked of this session and by whom, leaving out what comes by itself in the user's place. */
  lastPrompt(threadId: string, length: number): { text: string; source: "user" | NonNullable<TurnRecord["source_kind"]>; threadId: string | null } | null {
    const row = this.db
      .prepare("SELECT SUBSTR(prompt, 1, ?) AS text, COALESCE(source_kind, 'user') AS source, source_thread_id AS threadId FROM turns WHERE thread_id = ? AND role = 'user' AND COALESCE(source_kind, '') NOT IN ('child_report', 'resume', 'schedule') ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(length, threadId) as unknown as ReturnType<BridgeDB["lastPrompt"]> | undefined;
    return row ? { ...row } : null;
  }

  /** The turns right before one, oldest first. `turns` is empty when that turn is gone or belongs to another session. */
  listTurnsBefore(threadId: string, turnId: string, limit: number): { turns: TurnRecord[]; hasMore: boolean } {
    const rows = this.db
      .prepare(
        `SELECT t.* FROM turns t, (SELECT created_at AS at, rowid AS seq FROM turns WHERE id = ? AND thread_id = ?) b
         WHERE t.thread_id = ? AND (t.created_at < b.at OR (t.created_at = b.at AND t.rowid < b.seq))
         ORDER BY t.created_at DESC, t.rowid DESC LIMIT ?`
      )
      .all(turnId, threadId, threadId, limit + 1) as unknown as TurnRecord[];
    return { turns: rows.slice(0, limit).reverse(), hasMore: rows.length > limit };
  }

  getTurn(id: string): TurnRecord | undefined {
    return this.db
      .prepare("SELECT * FROM turns WHERE id = ?")
      .get(id) as unknown as TurnRecord | undefined;
  }

  createTurn(input: {
    thread_id: string;
    role: TurnRole;
    provider: Provider | null;
    model: string | null;
    prompt: string;
    response?: string;
    thinking_text?: string;
    status?: TurnStatus;
    round?: number;
    source_thread_id?: string | null;
    source_kind?: TurnRecord["source_kind"];
    delivered_via?: TurnRecord["delivered_via"];
    to_role?: TurnRecord["to_role"];
    asked_by?: string | null;
    asked_at?: number | null;
  }): TurnRecord {
    const rec: TurnRecord = {
      id: crypto.randomUUID(),
      thread_id: input.thread_id,
      role: input.role,
      provider: input.provider,
      model: input.model,
      prompt: input.prompt,
      response: input.response ?? "",
      thinking_text: input.thinking_text ?? "",
      tool_events_json: "[]",
      usage_json: null,
      status: input.status ?? "running",
      round: input.round ?? 0,
      created_at: new Date().toISOString(),
      source_thread_id: input.source_thread_id ?? null,
      source_kind: input.source_kind ?? null,
      delivered_via: input.delivered_via ?? null,
      to_role: input.to_role ?? null,
      asked_by: input.asked_by ?? null,
      asked_at: input.asked_at ?? null,
    };
    this.db
      .prepare(
        `INSERT INTO turns (
          id, thread_id, role, provider, model, prompt, response, thinking_text,
          tool_events_json, usage_json, status, round, created_at, source_thread_id, source_kind, delivered_via,
          to_role, asked_by, asked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.id,
        rec.thread_id,
        rec.role,
        rec.provider,
        rec.model,
        rec.prompt,
        rec.response,
        rec.thinking_text,
        rec.tool_events_json,
        rec.usage_json,
        rec.status,
        rec.round,
        rec.created_at,
        rec.source_thread_id ?? null,
        rec.source_kind ?? null,
        rec.delivered_via ?? null,
        rec.to_role ?? null,
        rec.asked_by ?? null,
        rec.asked_at ?? null
      );
    this.db
      .prepare("UPDATE threads SET updated_at = ? WHERE id = ?")
      .run(rec.created_at, rec.thread_id);
    return rec;
  }

  updateTurn(
    id: string,
    patch: Partial<Pick<TurnRecord, "response" | "thinking_text" | "tool_events_json" | "usage_json" | "status">>
  ): TurnRecord | undefined {
    const cur = this.getTurn(id);
    if (!cur) return undefined;
    const next: TurnRecord = { ...cur, ...patch };
    this.db
      .prepare(
        "UPDATE turns SET response = ?, thinking_text = ?, tool_events_json = ?, usage_json = ?, status = ? WHERE id = ?"
      )
      .run(next.response, next.thinking_text, next.tool_events_json, next.usage_json, next.status, id);
    return next;
  }

  createHandoff(input: {
    thread_id: string;
    from_turn_id: string;
    to_turn_id: string;
    round: number;
    verdict: "pass" | "revise" | "error";
  }): HandoffRecord {
    const rec: HandoffRecord = {
      id: crypto.randomUUID(),
      ...input,
      created_at: new Date().toISOString(),
    };
    this.db
      .prepare(
        "INSERT INTO handoffs (id, thread_id, from_turn_id, to_turn_id, round, verdict, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(rec.id, rec.thread_id, rec.from_turn_id, rec.to_turn_id, rec.round, rec.verdict, rec.created_at);
    return rec;
  }

  listHandoffs(threadId: string): HandoffRecord[] {
    return this.db
      .prepare("SELECT * FROM handoffs WHERE thread_id = ? ORDER BY created_at ASC")
      .all(threadId) as unknown as HandoffRecord[];
  }

  getLatestTurn(threadId: string): TurnRecord | undefined {
    return this.db
      .prepare("SELECT * FROM turns WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(threadId) as unknown as TurnRecord | undefined;
  }

  getLatestTurnPreview(threadId: string):
    | {
        id: string;
        role: TurnRole;
        provider: Provider | null;
        status: TurnStatus;
        prompt: string;
        response: string;
        created_at: string;
      }
    | undefined {
    return this.db
      .prepare(
        `SELECT id, role, provider, status,
                SUBSTR(prompt, 1, 240) AS prompt,
                SUBSTR(response, 1, 240) AS response,
                created_at
         FROM turns
         WHERE thread_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(threadId) as
      | {
          id: string;
          role: TurnRole;
          provider: Provider | null;
          status: TurnStatus;
          prompt: string;
          response: string;
          created_at: string;
        }
      | undefined;
  }

  getFirstUserPrompt(threadId: string): string {
    const row = this.db
      .prepare("SELECT SUBSTR(prompt, 1, 400) AS p FROM turns WHERE thread_id = ? AND role = 'user' ORDER BY created_at ASC, rowid ASC LIMIT 1")
      .get(threadId) as { p: string } | undefined;
    return row?.p ?? "";
  }

  /**
   * Plain text search over what was said in one bot's own conversations. Turns holding more of the words come first,
   * then newer ones. The message the caller is answering right now is left out. Without `withWork`, so are the
   * conversations company work went through.
   */
  searchBotTurns(botId: string, words: string[], callerThreadId: string, limit: number, withWork = true): Array<{ id: string; thread_id: string; role: string; created_at: string; text: string }> {
    // instr, not LIKE: % and _ in the words are ordinary characters.
    const said = "CASE t.role WHEN 'user' THEN t.prompt ELSE t.response END";
    const score = words.map(() => `(instr(lower(${said}), ?) > 0)`).join(" + ");
    return this.db
      .prepare(
        `SELECT id, thread_id, role, created_at, text FROM (
           SELECT t.id, t.thread_id, t.role, t.created_at, t.rowid AS seq, ${said} AS text, ${score} AS score
           FROM turns t JOIN threads th ON th.id = t.thread_id
           WHERE th.bot_id = ? AND t.role IN ('user', 'primary')
             AND (? OR (th.work = 0 AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = th.project_id AND p.group_name = '회사')))
             AND NOT (t.thread_id = ? AND t.rowid >= COALESCE((SELECT MAX(rowid) FROM turns WHERE thread_id = ? AND role = 'user'), 0))
         ) WHERE score > 0 ORDER BY score DESC, created_at DESC, seq DESC LIMIT ?`
      )
      .all(...words.map((w) => w.replace(/[A-Z]+/g, (x) => x.toLowerCase())), botId, withWork ? 1 : 0, callerThreadId, callerThreadId, limit) as never;
  }

  listRecentPrimaryUsageJson(threadId: string, limit = 8): string[] {
    const rows = this.db
      .prepare(
        `SELECT usage_json
         FROM turns
         WHERE thread_id = ? AND role = 'primary' AND usage_json IS NOT NULL
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`
      )
      .all(threadId, limit) as Array<{ usage_json: string }>;
    return rows.map((r) => r.usage_json);
  }

  /** What the user and Neon said to each other has been passed on to the main agent. */
  markTold(turnIds: string[], told = true) {
    const mark = this.db.prepare("UPDATE turns SET delivered_via = ? WHERE id = ?");
    for (const id of turnIds) mark.run(told ? "told" : null, id);
  }

  rewindThreadToTurn(
    threadId: string,
    userTurnId: string
  ): {
    thread: ThreadRecord;
    removedTurns: TurnRecord[];
    removedHandoffs: HandoffRecord[];
    prevPrimarySid: string | null;
    prevVerifierSid: string | null;
    restoredPrompt: string;
  } | null {
    const thread = this.getThread(threadId);
    if (!thread) return null;
    const turns = this.listTurns(threadId);
    const idx = turns.findIndex((t) => t.id === userTurnId);
    if (idx < 0 || turns[idx].role !== "user") return null;

    const removedTurns = turns.slice(idx);
    const removedIds = new Set(removedTurns.map((t) => t.id));
    const allHandoffs = this.listHandoffs(threadId);
    const removedHandoffs = allHandoffs.filter(
      (h) => removedIds.has(h.from_turn_id) || removedIds.has(h.to_turn_id)
    );
    const prevPrimarySid = thread.primary_sid;
    const prevVerifierSid = thread.verifier_sid;
    const restoredPrompt = turns[idx].prompt;

    const delTurn = this.db.prepare("DELETE FROM turns WHERE id = ?");
    const delHandoff = this.db.prepare("DELETE FROM handoffs WHERE id = ?");
    this.db.exec("BEGIN");
    try {
      for (const h of removedHandoffs) delHandoff.run(h.id);
      for (const t of removedTurns) delTurn.run(t.id);
      this.db
        .prepare("UPDATE threads SET primary_sid = NULL, verifier_sid = NULL, updated_at = ? WHERE id = ?")
        .run(new Date().toISOString(), threadId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    const updated = this.getThread(threadId)!;
    return {
      thread: updated,
      removedTurns,
      removedHandoffs,
      prevPrimarySid,
      prevVerifierSid,
      restoredPrompt,
    };
  }

  restoreRewindSnapshot(
    threadId: string,
    snapshot: {
      removedTurns: TurnRecord[];
      removedHandoffs: HandoffRecord[];
      prevPrimarySid: string | null;
      prevVerifierSid: string | null;
    }
  ): ThreadRecord | undefined {
    const thread = this.getThread(threadId);
    if (!thread) return undefined;
    const insTurn = this.db.prepare(
      `INSERT OR IGNORE INTO turns (
        id, thread_id, role, provider, model, prompt, response, thinking_text,
        tool_events_json, usage_json, status, round, created_at, source_thread_id, source_kind, delivered_via,
        to_role, asked_by, asked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const insHandoff = this.db.prepare(
      `INSERT OR IGNORE INTO handoffs (
        id, thread_id, from_turn_id, to_turn_id, round, verdict, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    this.db.exec("BEGIN");
    try {
      for (const t of snapshot.removedTurns) {
        insTurn.run(
          t.id,
          t.thread_id,
          t.role,
          t.provider,
          t.model,
          t.prompt,
          t.response,
          t.thinking_text ?? "",
          t.tool_events_json ?? "[]",
          t.usage_json ?? null,
          t.status,
          t.round,
          t.created_at,
          t.source_thread_id ?? null,
          t.source_kind ?? null,
          t.delivered_via ?? null,
          t.to_role ?? null,
          t.asked_by ?? null,
          t.asked_at ?? null
        );
      }
      for (const h of snapshot.removedHandoffs) {
        insHandoff.run(h.id, h.thread_id, h.from_turn_id, h.to_turn_id, h.round, h.verdict, h.created_at);
      }
      this.db
        .prepare("UPDATE threads SET primary_sid = ?, verifier_sid = ?, updated_at = ? WHERE id = ?")
        .run(snapshot.prevPrimarySid, snapshot.prevVerifierSid, new Date().toISOString(), threadId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.getThread(threadId);
  }

  listSchedules(): ScheduleRecord[] {
    return this.db
      .prepare("SELECT * FROM schedules ORDER BY created_at DESC")
      .all() as unknown as ScheduleRecord[];
  }

  getSchedule(id: string): ScheduleRecord | undefined {
    return this.db
      .prepare("SELECT * FROM schedules WHERE id = ?")
      .get(id) as unknown as ScheduleRecord | undefined;
  }

  createSchedule(input: {
    name: string;
    project_id: string;
    thread_id?: string | null;
    bot_id?: string | null;
    prompt: string;
    interval_minutes?: number;
    daily_time?: string | null;
    days?: string | null;
    window_start?: string | null;
    window_end?: string | null;
    conditions?: string | null;
    place?: ScheduleRecord["place"];
    watch?: ScheduleRecord["watch"];
    watch_url?: string | null;
    watch_always?: number;
    enabled?: boolean;
  }): ScheduleRecord {
    const createdAt = new Date().toISOString();
    const rec: ScheduleRecord = {
      id: crypto.randomUUID(),
      name: input.name.trim() || input.prompt.slice(0, 32),
      project_id: input.project_id,
      thread_id: input.thread_id ?? null,
      bot_id: input.bot_id ?? null,
      prompt: input.prompt.trim(),
      interval_minutes: Math.max(5, Math.min(10080, Math.round(input.interval_minutes ?? 60))),
      daily_time: input.daily_time?.trim() || null,
      days: input.days ?? null,
      window_start: input.window_start ?? null,
      window_end: input.window_end ?? null,
      conditions: input.conditions ?? null,
      place: input.place ?? null,
      watch: input.watch ?? null,
      watch_url: input.watch_url ?? null,
      watch_always: input.watch_always ? 1 : 0,
      seen_commit: null,
      run_started_at: null,
      last_result: null,
      last_note: null,
      enabled: input.enabled === false ? 0 : 1,
      last_run_at: null,
      enabled_at: createdAt,
      created_at: createdAt,
    };
    this.db
      .prepare(
        `INSERT INTO schedules (id, name, project_id, thread_id, bot_id, prompt, interval_minutes, daily_time, days, window_start, window_end, conditions, place, watch, watch_url, watch_always, enabled, last_run_at, enabled_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.id,
        rec.name,
        rec.project_id,
        rec.thread_id,
        rec.bot_id ?? null,
        rec.prompt,
        rec.interval_minutes,
        rec.daily_time,
        rec.days,
        rec.window_start,
        rec.window_end,
        rec.conditions,
        rec.place,
        rec.watch,
        rec.watch_url,
        rec.watch_always,
        rec.enabled,
        rec.last_run_at,
        rec.enabled_at,
        rec.created_at
      );
    return rec;
  }

  updateSchedule(
    id: string,
    patch: Partial<Omit<ScheduleRecord, "id" | "bot_id" | "enabled_at" | "created_at">>
  ): ScheduleRecord | undefined {
    const cur = this.getSchedule(id);
    if (!cur) return undefined;
    const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    const next: ScheduleRecord = { ...cur, ...defined };
    // Re-arm only on a real off-to-on switch or a new time, so a resent enabled=true keeps today's catch-up.
    const switchedOn = !cur.enabled && Boolean(next.enabled);
    const retimed = (["daily_time", "days", "window_start", "window_end"] as const).some((k) => (next[k] ?? null) !== (cur[k] ?? null));
    if (switchedOn || retimed) next.enabled_at = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE schedules SET name = ?, prompt = ?, interval_minutes = ?, daily_time = ?, days = ?, window_start = ?, window_end = ?, conditions = ?, place = ?, watch = ?, watch_url = ?, watch_always = ?,
         seen_commit = ?, run_started_at = ?, last_result = ?, last_note = ?, enabled = ?, last_run_at = ?, thread_id = ?, enabled_at = ?, project_id = ? WHERE id = ?`
      )
      .run(
        next.name,
        next.prompt,
        next.interval_minutes,
        next.daily_time,
        next.days ?? null,
        next.window_start ?? null,
        next.window_end ?? null,
        next.conditions ?? null,
        next.place ?? null,
        next.watch ?? null,
        next.watch_url ?? null,
        next.watch_always ? 1 : 0,
        next.seen_commit ?? null,
        next.run_started_at ?? null,
        next.last_result ?? null,
        next.last_note ?? null,
        next.enabled,
        next.last_run_at,
        next.thread_id,
        next.enabled_at ?? null,
        next.project_id,
        id
      );
    return next;
  }

  deleteSchedule(id: string) {
    this.db.prepare("DELETE FROM schedule_seen WHERE schedule_id = ?").run(id);
    this.db.prepare("DELETE FROM schedule_runs WHERE schedule_id = ?").run(id);
    this.db.prepare("DELETE FROM schedules WHERE id = ?").run(id);
  }

  scheduleSeen(id: string): string | null {
    return (this.db.prepare("SELECT seen FROM schedule_seen WHERE schedule_id = ?").get(id) as { seen: string } | undefined)?.seen ?? null;
  }

  setScheduleSeen(id: string, seen: string) {
    if (this.getSchedule(id)) this.db.prepare("INSERT INTO schedule_seen (schedule_id, seen) VALUES (?, ?) ON CONFLICT(schedule_id) DO UPDATE SET seen = excluded.seen").run(id, seen);
  }

  addScheduleRun(s: ScheduleRecord, run: Pick<ScheduleRun, "result" | "text" | "thread_id">) {
    if (!s.bot_id) return;
    this.db
      .prepare("INSERT INTO schedule_runs (id, schedule_id, bot_id, name, thread_id, result, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(crypto.randomUUID(), s.id, s.bot_id, s.name, run.thread_id, run.result, run.text, new Date().toISOString());
    this.db
      .prepare("DELETE FROM schedule_runs WHERE schedule_id = ?1 AND id NOT IN (SELECT id FROM schedule_runs WHERE schedule_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT 20)")
      .run(s.id);
  }

  /** Newest first. */
  listScheduleRuns(botId: string, limit: number): ScheduleRun[] {
    return this.db.prepare("SELECT * FROM schedule_runs WHERE bot_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(botId, limit) as unknown as ScheduleRun[];
  }

  listBots(): BotRecord[] {
    return this.db.prepare("SELECT * FROM bots ORDER BY created_at ASC, rowid ASC").all() as unknown as BotRecord[];
  }

  getBot(id: string): BotRecord | undefined {
    return this.db.prepare("SELECT * FROM bots WHERE id = ?").get(id) as unknown as BotRecord | undefined;
  }

  createBot(input: Omit<BotRecord, "id" | "home_thread_id" | "created_at" | "updated_at">): BotRecord {
    const now = new Date().toISOString();
    const rec: BotRecord = { ...input, id: crypto.randomUUID(), home_thread_id: null, created_at: now, updated_at: now };
    this.db
      .prepare(
        "INSERT INTO bots (id, name, mark, project_id, provider, model, effort, claude_perm_mode, home_thread_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(rec.id, rec.name, rec.mark, rec.project_id, rec.provider, rec.model, rec.effort, rec.claude_perm_mode, null, now, now);
    if (this.isWorkProject(rec.project_id)) this.db.prepare("UPDATE bots SET work = 1 WHERE id = ?").run(rec.id);
    return rec;
  }

  updateBot(id: string, patch: Partial<Omit<BotRecord, "id" | "created_at" | "updated_at">>): BotRecord | undefined {
    const cur = this.getBot(id);
    if (!cur) return undefined;
    const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    const next: BotRecord = { ...cur, ...defined, updated_at: new Date().toISOString() };
    this.db
      .prepare(
        "UPDATE bots SET name = ?, mark = ?, project_id = ?, provider = ?, model = ?, effort = ?, claude_perm_mode = ?, home_thread_id = ?, updated_at = ? WHERE id = ?"
      )
      .run(next.name, next.mark, next.project_id, next.provider, next.model, next.effort, next.claude_perm_mode, next.home_thread_id, next.updated_at, id);
    if (this.isWorkProject(cur.project_id) || this.isWorkProject(next.project_id)) this.db.prepare("UPDATE bots SET work = 1 WHERE id = ?").run(id);
    return next;
  }

  /** Removes the bot and its schedules. Its conversations stay as ordinary archived sessions. */
  deleteBot(id: string): void {
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM schedule_seen WHERE schedule_id IN (SELECT id FROM schedules WHERE bot_id = ?)").run(id);
      this.db.prepare("DELETE FROM schedule_runs WHERE bot_id = ?").run(id);
      this.db.prepare("DELETE FROM schedules WHERE bot_id = ?").run(id);
      this.db.prepare("UPDATE threads SET bot_id = NULL, archived = 1 WHERE bot_id = ?").run(id);
      this.db.prepare("DELETE FROM bots WHERE id = ?").run(id);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Empties the write-ahead log, which keeps old pages: call after a secret was replaced or removed. */
  scrub(): void {
    this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").all();
  }

  getSetting(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM app_settings WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(key, value, new Date().toISOString());
  }

  getIdleCompactSettings(): IdleCompactSettings {
    const envEnabled = process.env.BRIDGE_IDLE_COMPACT !== "0";
    const envMinutes = Number(process.env.BRIDGE_IDLE_COMPACT_MINUTES);
    const envMinTokens = Number(process.env.BRIDGE_IDLE_COMPACT_MIN_TOKENS);
    const envAgyMinTokens = Number(process.env.BRIDGE_IDLE_COMPACT_AGY_MIN_TOKENS);
    const clampMinutes = (v: number) => Math.max(15, Math.min(480, Math.round(v)));
    const clampTokens = (v: number) => Math.max(50_000, Math.min(1_000_000, Math.round(v)));
    const fallback: IdleCompactSettings = {
      enabled: envEnabled,
      idleMinutes: Number.isFinite(envMinutes) && envMinutes > 0 ? clampMinutes(envMinutes) : 54,
      minTokens: Number.isFinite(envMinTokens) && envMinTokens > 0 ? clampTokens(envMinTokens) : 200_000,
      agyMinTokens: Number.isFinite(envAgyMinTokens) && envAgyMinTokens > 0 ? clampTokens(envAgyMinTokens) : 400_000,
    };
    const raw = this.getSetting("idle_compact");
    if (!raw) return fallback;
    try {
      const parsed = JSON.parse(raw) as Partial<IdleCompactSettings>;
      const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
      return {
        enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : fallback.enabled,
        idleMinutes: num(parsed.idleMinutes) ? clampMinutes(parsed.idleMinutes) : fallback.idleMinutes,
        minTokens: num(parsed.minTokens) ? clampTokens(parsed.minTokens) : fallback.minTokens,
        // Stored settings from before the per-provider split have no agyMinTokens: use the 400k AGY default
        agyMinTokens: num(parsed.agyMinTokens) ? clampTokens(parsed.agyMinTokens) : fallback.agyMinTokens,
      };
    } catch {
      return fallback;
    }
  }

  /**
   * AGY auto-compaction threshold passed to the ACP daemon as AGY_CLI_AUTO_COMPACT_OVERRIDE.
   * threshold null = leave AGY's own default. Default 400000 (400k).
   */
  getAgyCompactSettings(normalize: (v: unknown) => string | null): { threshold: string | null } {
    const envRaw = process.env.BRIDGE_AGY_AUTO_COMPACT?.trim();
    const fallback =
      envRaw === "off" || envRaw === "0" ? null : (envRaw ? normalize(envRaw) : null) ?? "400000";
    const raw = this.getSetting("agy_compact");
    if (!raw) return { threshold: fallback };
    try {
      const parsed = JSON.parse(raw) as { threshold?: unknown };
      if (parsed.threshold === null) return { threshold: null };
      return { threshold: normalize(parsed.threshold) ?? fallback };
    } catch {
      return { threshold: fallback };
    }
  }

  setAgyCompactSettings(threshold: string | null): { threshold: string | null } {
    this.setSetting("agy_compact", JSON.stringify({ threshold }));
    return { threshold };
  }

  updateIdleCompactSettings(patch: Partial<IdleCompactSettings>): IdleCompactSettings {
    const cur = this.getIdleCompactSettings();
    const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
    const clampTokens = (v: number) => Math.max(50_000, Math.min(1_000_000, Math.round(v)));
    const next: IdleCompactSettings = {
      enabled: typeof patch.enabled === "boolean" ? patch.enabled : cur.enabled,
      idleMinutes: num(patch.idleMinutes) ? Math.max(15, Math.min(480, Math.round(patch.idleMinutes))) : cur.idleMinutes,
      minTokens: num(patch.minTokens) ? clampTokens(patch.minTokens) : cur.minTokens,
      agyMinTokens: num(patch.agyMinTokens) ? clampTokens(patch.agyMinTokens) : cur.agyMinTokens,
    };
    this.setSetting("idle_compact", JSON.stringify(next));
    return next;
  }

  listSurfaces(threadId: string, includeDismissed = false): SurfaceBlockRecord[] {
    if (includeDismissed) {
      return this.db
        .prepare("SELECT * FROM turn_surfaces WHERE thread_id = ? ORDER BY created_at ASC")
        .all(threadId) as unknown as SurfaceBlockRecord[];
    }
    return this.db
      .prepare("SELECT * FROM turn_surfaces WHERE thread_id = ? AND status = 'active' ORDER BY created_at ASC")
      .all(threadId) as unknown as SurfaceBlockRecord[];
  }

  getSurface(threadId: string, surfaceId: string): SurfaceBlockRecord | undefined {
    return this.db
      .prepare("SELECT * FROM turn_surfaces WHERE thread_id = ? AND surface_id = ?")
      .get(threadId, surfaceId) as unknown as SurfaceBlockRecord | undefined;
  }

  upsertSurface(input: {
    thread_id: string;
    turn_id?: string | null;
    surface_id: string;
    title: string;
    kind: SurfaceBlockRecord["kind"];
    fallback_text: string;
    nodes_json: string;
    state_json?: string;
    status?: SurfaceBlockRecord["status"];
  }): SurfaceBlockRecord {
    const now = new Date().toISOString();
    const existing = this.getSurface(input.thread_id, input.surface_id);
    if (existing) {
      const next: SurfaceBlockRecord = {
        ...existing,
        turn_id: input.turn_id !== undefined ? input.turn_id : existing.turn_id,
        title: input.title,
        kind: input.kind,
        fallback_text: input.fallback_text,
        nodes_json: input.nodes_json,
        state_json: input.state_json !== undefined ? input.state_json : existing.state_json,
        status: input.status ?? "active",
        updated_at: now,
      };
      this.db
        .prepare(
          `UPDATE turn_surfaces
           SET turn_id = ?, title = ?, kind = ?, fallback_text = ?, nodes_json = ?, state_json = ?, status = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          next.turn_id,
          next.title,
          next.kind,
          next.fallback_text,
          next.nodes_json,
          next.state_json,
          next.status,
          next.updated_at,
          existing.id
        );
      return next;
    }

    const row: SurfaceBlockRecord = {
      id: crypto.randomUUID(),
      thread_id: input.thread_id,
      turn_id: input.turn_id ?? null,
      surface_id: input.surface_id,
      title: input.title,
      kind: input.kind,
      fallback_text: input.fallback_text,
      nodes_json: input.nodes_json,
      state_json: input.state_json ?? "{}",
      status: input.status ?? "active",
      created_at: now,
      updated_at: now,
    };
    this.db
      .prepare(
        `INSERT INTO turn_surfaces (
          id, thread_id, turn_id, surface_id, title, kind, fallback_text, nodes_json, state_json, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.id,
        row.thread_id,
        row.turn_id,
        row.surface_id,
        row.title,
        row.kind,
        row.fallback_text,
        row.nodes_json,
        row.state_json,
        row.status,
        row.created_at,
        row.updated_at
      );
    return row;
  }

  updateSurfaceState(
    threadId: string,
    surfaceId: string,
    stateJson: string,
    status?: SurfaceBlockRecord["status"]
  ): SurfaceBlockRecord | undefined {
    const cur = this.getSurface(threadId, surfaceId);
    if (!cur) return undefined;
    const nextStatus = status ?? cur.status;
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE turn_surfaces SET state_json = ?, status = ?, updated_at = ? WHERE id = ?")
      .run(stateJson, nextStatus, now, cur.id);
    return { ...cur, state_json: stateJson, status: nextStatus, updated_at: now };
  }

  removeSurface(threadId: string, surfaceId: string): boolean {
    const res = this.db
      .prepare("DELETE FROM turn_surfaces WHERE thread_id = ? AND surface_id = ?")
      .run(threadId, surfaceId);
    return Number(res.changes) > 0;
  }

}
