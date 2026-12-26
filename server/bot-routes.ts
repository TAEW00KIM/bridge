import fs from "node:fs";
import path from "node:path";
import type { Context, Hono } from "hono";
import { type AgentScope, hiddenBots, narrowerMode, refuseHandOff } from "./agent-access.js";
import { type BotDraft, DRAFT_TEXT_LIMIT, DraftError, readDraft } from "./bot-draft.js";
import { parseBotFile, writeBotFile, type FileSchedule } from "./bot-file.js";
import { parseSkill } from "./bot-skills.js";
import { parseValues } from "./bot-values.js";
import { asBotFile, BOT_FILE_LIMITS, BotFileError, type BotFile, type BotFileGroup, type BotFiles, type BotProposal, groupOf } from "./bots.js";
import type { BridgeDB } from "./db.js";
import { findHermesProfiles, ImportError, mergeUserItems, readHermesProfile } from "./hermes-import.js";
import type { Orchestrator } from "./orchestrator.js";
import type { ReviewQueueSourceItem } from "./review-queue.js";
import { asTime, nextRunAt, readScheduleOptions, watchProblem } from "./schedule-due.js";
import { getSettings, PERM_MODES } from "./settings.js";
import type { BotRecord, ClaudePermMode, EffortLevel, PermissionRequestItem, Provider, ThreadRecord } from "./types.js";
import { buildFallbackTitle } from "./title-gen.js";
import { conversationExposure } from "./untrusted.js";

/** One thing that waits for the user, from the bot's conversations or the sessions under them. */
export interface BotNeed {
  id: string;
  kind: "permission" | "question" | "review";
  threadId: string;
  threadTitle: string;
  title: string;
  request?: PermissionRequestItem;
}

export interface BotTask {
  threadId: string;
  title: string;
  projectName: string;
  state: "waiting" | "running" | "done" | "error" | "stopped" | "new";
  startedAt: string | null;
  updatedAt: string;
}

interface Deps {
  /** The bot's messenger connection stops before the bot goes, and its token goes with it. */
  messenger: { pause: (botId: string) => void; resume: (botId: string) => void; disconnect: (botId: string) => void };
  app: Hono;
  db: BridgeDB;
  orchestrator: Orchestrator;
  files: BotFiles;
  /** Same source the review queue reads: approvals and the last review verdict of a session. */
  reviewSource: (thread: ThreadRecord) => ReviewQueueSourceItem;
  /** The session a request comes from; null for the user's own windows. */
  callerThread: (c: Context) => ThreadRecord | null;
  /** Set when an agent's program is calling. */
  agentScope: (c: Context) => AgentScope | undefined;
  /** Hands a message from one session to another. */
  send: (threadId: string, prompt: string, fromThreadId: string) => void;
  /** Puts the user's sentence to a model and returns its answer as it came (bot-draft.ts). */
  askForDraft: (text: string) => Promise<string>;
}

const PROVIDERS: Provider[] = ["claude", "agy", "codex"];
const EFFORTS: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];
const MAX_TASKS = 20;
/** Results listed with each bot. */
const MAX_RECENT = 5;
const MAX_IMPORTED_SKILLS = 100;
/** One read of a skill: larger ones are read in parts, so a tool result stays within what agents accept. */
const READ_CHUNK = 30_000;
const oneOf = <T extends string>(v: unknown, list: readonly T[]): T | undefined =>
  typeof v === "string" && (list as readonly string[]).includes(v) ? (v as T) : undefined;

const cleanName = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 40) : "");
const cleanMark = (v: unknown) => (typeof v === "string" ? Array.from(v.trim()).slice(0, 2).join("") : "");

/** The bot's own conversations, and every session below them (handed-off work, and what that work handed off). */
export function botThreads(botId: string, threads: ThreadRecord[]): { conversations: ThreadRecord[]; tasks: ThreadRecord[] } {
  const conversations = threads.filter((t) => t.bot_id === botId);
  const children = new Map<string, ThreadRecord[]>();
  for (const t of threads) {
    if (!t.parent_thread_id) continue;
    const list = children.get(t.parent_thread_id) ?? [];
    list.push(t);
    children.set(t.parent_thread_id, list);
  }
  const seen = new Set(conversations.map((t) => t.id));
  const tasks: ThreadRecord[] = [];
  const queue = [...conversations];
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()!.id) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      queue.push(child);
      if (!child.bot_id) tasks.push(child);
    }
  }
  return { conversations, tasks };
}

export function registerBotRoutes({ app, db, orchestrator, files, reviewSource, callerThread, agentScope, send, messenger, askForDraft }: Deps) {
  const changed = (threadId?: string) => orchestrator.emitGlobal({ type: "threads_changed", threadId });

  const needsOf = (threads: ThreadRecord[]): BotNeed[] => {
    const out: BotNeed[] = [];
    for (const t of threads) {
      if (t.archived) continue;
      const src = reviewSource(t);
      const base = { threadId: t.id, threadTitle: t.title };
      for (const p of src.pendingPermissions) {
        out.push({ ...base, id: p.id, kind: p.kind === "question" ? "question" : "permission", title: p.title, request: p });
      }
      // A rejected review waits for the user only until the session goes on.
      if (src.latestHandoff?.verdict === "revise" && !src.thread.running && db.getLatestTurnPreview(t.id)?.role === "verifier") {
        out.push({ ...base, id: src.latestHandoff.id, kind: "review", title: "검증에서 고칠 점이 나왔습니다" });
      }
    }
    const rank = { permission: 0, question: 0, review: 1 };
    return out.sort((a, b) => rank[a.kind] - rank[b.kind]);
  };

  const taskOf = (t: ThreadRecord): BotTask => {
    const latest = db.getLatestTurnPreview(t.id);
    const running = orchestrator.isRunning(t.id);
    const state: BotTask["state"] = orchestrator.hasPendingPermission(t.id)
      ? "waiting"
      : running
        ? "running"
        : !latest || latest.role === "user"
          ? "new"
          : latest.status === "error"
            ? "error"
            : latest.status === "aborted"
              ? "stopped"
              : "done";
    return {
      threadId: t.id,
      title: t.title,
      projectName: db.getProject(t.project_id)?.name ?? "",
      state,
      startedAt: running ? orchestrator.getLiveRunMeta(t.id).runStartedAt : null,
      updatedAt: t.updated_at,
    };
  };

  /** Starts a conversation for the bot and makes it the one that opens and that schedules use. */
  const startConversation = (bot: BotRecord): ThreadRecord => {
    const thread = createBotThread(db, bot);
    db.updateBot(bot.id, { home_thread_id: thread.id });
    changed(thread.id);
    return thread;
  };

  const homeThread = (bot: BotRecord): ThreadRecord => {
    const home = bot.home_thread_id ? db.getThread(bot.home_thread_id) : undefined;
    return home && !home.archived ? home : startConversation(bot);
  };

  const readFields = (body: Record<string, unknown>) => ({
    provider: oneOf(body.provider, PROVIDERS),
    model: typeof body.model === "string" && /^[A-Za-z0-9._:\-[\]]{1,80}$/.test(body.model.trim()) ? body.model.trim() : undefined,
    effort: oneOf(body.effort, EFFORTS),
    claude_perm_mode: oneOf<ClaudePermMode>(body.claude_perm_mode, PERM_MODES),
  });

  /** Conversations that carry a file's text: one bot's, or every bot's for the shared user file. */
  const markStale = (bot: BotRecord, file: BotFile, exceptThreadId?: string) => {
    const threads = db.listThreads().filter((t) => (file === "user" ? t.bot_id : t.bot_id === bot.id) && t.id !== exceptThreadId);
    orchestrator.markBotContextStale(threads.map((t) => t.id));
  };

  /** The settings a new bot needs, or why they are not usable. */
  const newBotInput = (body: Record<string, unknown>): Parameters<BridgeDB["createBot"]>[0] | { error: string; status: 400 | 404 } => {
    const name = cleanName(body.name);
    if (!name) return { error: "봇 이름이 필요합니다.", status: 400 };
    const project = typeof body.project_id === "string" ? db.getProject(body.project_id) : undefined;
    if (!project) return { error: "프로젝트를 찾을 수 없습니다.", status: 404 };
    const f = readFields(body);
    if (!f.provider || !f.model) return { error: "에이전트와 모델이 필요합니다.", status: 400 };
    return {
      name,
      mark: cleanMark(body.mark),
      project_id: project.id,
      provider: f.provider,
      model: f.model,
      effort: f.effort ?? "medium",
      claude_perm_mode: f.claude_perm_mode ?? "auto",
    };
  };

  app.get("/api/bots", (c) => {
    const threads = db.listThreads();
    const there = new Set(threads.map((t) => t.id));
    const schedules = db.listSchedules();
    const now = new Date();
    const scope = agentScope(c);
    const hidden = hiddenBots(db, scope);
    const bots = db.listBots().filter((b) => !hidden(b.id)).map((bot) => {
      const next = schedules
        .filter((s) => s.bot_id === bot.id)
        .map((s) => ({ s, at: nextRunAt(s, now) }))
        .filter((x): x is { s: (typeof schedules)[number]; at: Date } => x.at !== null)
        .sort((a, b) => a.at.getTime() - b.at.getTime())[0];
      const { conversations, tasks } = botThreads(bot.id, threads);
      return {
        ...bot,
        about: files.read(bot.id, "role").split("\n")[0].slice(0, 160),
        running: conversations.some((t) => orchestrator.isRunning(t.id)),
        needs: needsOf([...conversations, ...tasks]).length + files.proposals(bot.id).length,
        ...(!scope && {
          next: next ? { scheduleId: next.s.id, name: next.s.name, at: next.at.toISOString() } : null,
          recent: db.listScheduleRuns(bot.id, MAX_RECENT).map((r) => ({
            id: r.id,
            scheduleId: r.schedule_id,
            name: r.name,
            at: r.created_at,
            result: r.result,
            text: r.text,
            threadId: r.thread_id && there.has(r.thread_id) ? r.thread_id : null,
          })),
        }),
      };
    });
    return c.json({ bots });
  });

  let drafting = false;
  /** A bot to look over, from one sentence. Nothing is made: the window sends it to POST /api/bots when the user agrees. */
  app.post("/api/bots/draft", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) return c.json({ error: "무엇을 시킬지 적어 주세요." }, 400);
    if (text.length > DRAFT_TEXT_LIMIT) return c.json({ error: `${DRAFT_TEXT_LIMIT.toLocaleString("en-US")}자까지 적을 수 있습니다.` }, 400);
    if (drafting) return c.json({ error: "다른 초안을 만드는 중입니다. 잠시 뒤 다시 해 주세요." }, 429);
    drafting = true;
    try {
      const onScreen = typeof body.project_id === "string" ? body.project_id : undefined;
      const res: BotDraft = readDraft(await askForDraft(text), text, db.listProjects(), onScreen, getSettings());
      recentDrafts.unshift(res.draft);
      recentDrafts.length = Math.min(recentDrafts.length, 20);
      return c.json(res);
    } catch (err) {
      if (err instanceof DraftError) return c.json({ error: err.message }, 502);
      throw err;
    } finally {
      drafting = false;
    }
  });

  /**
   * The permission for a bot that comes from a draft or a watching template, when the window left it out or sent one
   * that is none. The usual default would give it more than its draft said.
   */
  const recentDrafts: BotDraft["draft"][] = [];
  const draftedMode = (body: Record<string, unknown>): ClaudePermMode | undefined => {
    const schedules = (Array.isArray(body.schedules) ? body.schedules : []) as Array<Record<string, unknown> | null>;
    const draft = recentDrafts.find((d) => (d.role && d.role === body.role) || d.schedules.some((s) => schedules.some((x) => x?.prompt === s.prompt)));
    if (draft) return draft.claude_perm_mode;
    return body.drafted === true || schedules.some((s) => s?.watch) ? "dontAsk" : undefined;
  };

  app.post("/api/bots", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const input = newBotInput(readFields(body).claude_perm_mode ? body : { ...body, claude_perm_mode: draftedMode(body) });
    if ("error" in input) return c.json({ error: input.error }, input.status);
    const role = typeof body.role === "string" ? body.role : "";
    if (role.trim().length > BOT_FILE_LIMITS.role) return c.json({ error: `역할은 ${BOT_FILE_LIMITS.role}자까지 적을 수 있습니다.` }, 400);
    const values = typeof body.values === "string" ? body.values : "";
    const wrongTime = (Array.isArray(body.schedules) ? body.schedules : []).some((s) => s?.daily_time && !asTime(s.daily_time));
    if (wrongTime) return c.json({ error: "예약 시각은 00:00에서 23:59 사이로 적어 주세요." }, 400);
    const wrongWatch = (Array.isArray(body.schedules) ? body.schedules.slice(0, 5) : []).map((s) => watchProblem(readScheduleOptions((s ?? {}) as Record<string, unknown>), input)).find(Boolean);
    if (wrongWatch) return c.json({ error: wrongWatch }, 400);
    try {
      files.check("values", values);
    } catch (err) {
      if (err instanceof BotFileError) return c.json({ error: err.message }, 400);
      throw err;
    }
    const bot = db.createBot(input);
    const { dropped } = files.write(bot.id, "role", role, "user");
    if (values.trim()) files.write(bot.id, "values", values, "user");
    for (const raw of Array.isArray(body.schedules) ? body.schedules.slice(0, 5) : []) {
      const s = (raw ?? {}) as Record<string, unknown>;
      if (typeof s.prompt !== "string" || !s.prompt.trim()) continue;
      db.createSchedule({
        name: typeof s.name === "string" ? s.name : "",
        project_id: bot.project_id,
        bot_id: bot.id,
        prompt: s.prompt,
        daily_time: asTime(s.daily_time),
        interval_minutes: typeof s.interval_minutes === "number" ? s.interval_minutes : undefined,
        ...readScheduleOptions(s),
        // Work that repeats on its own starts only when the user turns it on.
        enabled: false,
      });
    }
    const thread = startConversation(bot);
    return c.json({ bot: db.getBot(bot.id), thread, dropped }, 201);
  });

  /** A bot with everything it comes with, or nothing: whatever can be refused is checked before anything is made. */
  const buildBot = (
    input: Parameters<BridgeDB["createBot"]>[0],
    from: { role: string; memory?: string; values?: string; skills: Array<{ name: string; content: string }>; schedules: FileSchedule[] },
    note: string
  ): BotRecord => {
    const texts: Array<[BotFile, string]> = [
      ["role", from.role],
      ["memory", from.memory ?? ""],
      ["values", from.values ?? ""],
      ...from.skills.map((s): [BotFile, string] => [`skill:${s.name}`, s.content]),
    ];
    for (const [file, text] of texts) files.check(file, text);
    const bot = db.createBot(input);
    try {
      for (const [file, text] of texts) if (text) files.write(bot.id, file, text, "user", note);
      for (const s of from.schedules) db.createSchedule({ ...s, project_id: bot.project_id, bot_id: bot.id, enabled: false });
      return bot;
    } catch (err) {
      discard(bot);
      throw err;
    }
  };
  const discard = (bot: BotRecord) => {
    db.deleteBot(bot.id);
    fs.rmSync(files.dir(bot.id), { recursive: true, force: true });
  };

  // ---- a bot as a file

  app.get("/api/bots/:id/export", (c) => {
    const bot = db.getBot(c.req.param("id"));
    if (!bot) return c.json({ error: "봇을 찾을 수 없습니다." }, 404);
    const skills = (c.req.query("skills") ?? "").split(",").filter(Boolean);
    return c.json(writeBotFile(bot, files, db.listSchedules().filter((s) => s.bot_id === bot.id).reverse(), skills));
  });

  app.post("/api/bots/import/file/preview", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    return editResult(c, () => {
      const p = parseBotFile(body.text);
      return { ...p, values: parseValues(p.values) };
    });
  });

  app.post("/api/bots/import/file", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const input = newBotInput(body);
    if ("error" in input) return c.json({ error: input.error }, input.status);
    return editResult(c, () => {
      const p = parseBotFile(body.text);
      const wanted = new Set(Array.isArray(body.skills) ? body.skills : []);
      const bot = buildBot(input, { ...p, skills: p.skills.filter((s) => wanted.has(s.name)) }, "파일에서 가져옴");
      const thread = startConversation(bot);
      return { bot: db.getBot(bot.id), thread };
    });
  });

  // ---- another session asks the bot

  app.post("/api/bots/:id/ask", async (c) => {
    // By name too: a session may be told to ask a bot that its list leaves out (hiddenBots).
    const wanted = c.req.param("id");
    const named = db.listBots().filter((b) => b.name.toLowerCase() === wanted.toLowerCase());
    const bot = db.getBot(wanted) ?? (named.length === 1 ? named[0] : undefined);
    if (!bot) return c.json({ error: "봇을 찾을 수 없습니다." }, 404);
    const from = callerThread(c);
    if (!from) return c.json({ error: "Bridge 세션에서만 쓸 수 있습니다." }, 400);
    const body = (await c.req.json().catch(() => ({}))) as { prompt?: unknown };
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) return c.json({ error: "맡길 일(prompt)이 비어 있습니다." }, 400);
    const refused = refuseHandOff(from, bot.provider);
    if (refused) return c.json({ error: refused }, 403);
    // A conversation of its own, under the asking session: the bot's talks with the user stay as they are, and the
    // answer comes back as a child report.
    const thread = createBotThread(db, bot, {
      title: buildFallbackTitle(prompt) || bot.name,
      claude_perm_mode: from.primary_provider === "claude" ? narrowerMode(from.claude_perm_mode, bot.claude_perm_mode) : bot.claude_perm_mode,
      parent_thread_id: from.id,
    });
    // What a bot remembers from company work comes back with the answer.
    const work = db.isWorkThread(from.id) || db.isWorkBot(bot.id);
    if (work) db.markWork(thread.id);
    changed(thread.id);
    send(thread.id, prompt, from.id);
    return c.json(
      { thread, ...(work && !db.isWorkBot(bot.id) ? { note: "회사 일이 들어온 세션에서 부른 대화라, 봇이 여기서 알게 된 것은 봇의 기억에 남지 않습니다." } : {}) },
      201
    );
  });

  // ---- a bot from a Hermes profile folder. The folder is only read.

  app.get("/api/bots/import/hermes", (c) => c.json({ profiles: findHermesProfiles() }));

  app.post("/api/bots/import/hermes/preview", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { folder?: unknown };
    return editResult(c, () => {
      const p = readHermesProfile(typeof body.folder === "string" ? body.folder : "");
      const current = files.readShared();
      const merged = mergeUserItems(current, p.user);
      return {
        ...p,
        skills: p.skills.map(({ content, copy: _copy, ...s }) => ({ ...s, length: content.length })),
        userAdded: merged.added,
        userFits: merged.text.length <= BOT_FILE_LIMITS.user,
      };
    });
  });

  app.post("/api/bots/import/hermes", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const input = newBotInput(body);
    if ("error" in input) return c.json({ error: input.error }, input.status);
    let bot: BotRecord | undefined;
    try {
      const p = readHermesProfile(typeof body.folder === "string" ? body.folder : "");
      if (p.digest !== body.digest) return c.json({ error: "미리 본 뒤에 폴더의 내용이 바뀌었습니다. 다시 확인해 주세요." }, 409);
      const wanted = new Set(Array.isArray(body.skills) ? body.skills.filter((v) => typeof v === "string") : []);
      const skills = p.skills.filter((s) => wanted.has(s.name));
      if (skills.length > MAX_IMPORTED_SKILLS) throw new ImportError(`스킬은 ${MAX_IMPORTED_SKILLS}개까지 고를 수 있습니다.`);
      const user = body.user === true ? mergeUserItems(files.readShared(), p.user) : { text: "", added: 0 };
      if (user.added > 0) files.check("user", user.text);
      const note = "Hermes에서 가져옴";
      bot = buildBot(input, { role: p.role, memory: p.memory, skills, schedules: p.schedules }, note);
      for (const s of skills) {
        for (const f of s.copy) {
          const to = path.join(files.skillDir(bot.id, s.name), f.to);
          fs.mkdirSync(path.dirname(to), { recursive: true });
          fs.copyFileSync(f.from, to);
          fs.chmodSync(to, 0o600);
        }
      }
      if (user.added > 0) {
        files.write(bot.id, "user", user.text, "user", `${note}: ${bot.name}`);
        markStale(bot, "user");
      }
      return c.json({ bot: db.getBot(bot.id), thread: startConversation(bot) }, 201);
    } catch (err) {
      if (bot) discard(bot);
      if (err instanceof ImportError || err instanceof BotFileError) return c.json({ error: err.message }, 400);
      throw err;
    }
  });

  app.get("/api/bots/:id", (c) => {
    const bot = db.getBot(c.req.param("id"));
    if (!bot) return c.json({ error: "봇을 찾을 수 없습니다." }, 404);
    const { conversations, tasks } = botThreads(bot.id, db.listThreads());
    const active = (t: BotTask) => Number(t.state === "waiting" || t.state === "running");
    return c.json({
      bot,
      role: files.read(bot.id, "role"),
      memory: files.read(bot.id, "memory"),
      user: files.read(bot.id, "user"),
      values: parseValues(files.read(bot.id, "values")),
      valuesText: files.read(bot.id, "values"),
      skills: files.skills(bot.id),
      limits: BOT_FILE_LIMITS,
      contextLength: files.contextBlock(bot, bot.provider, db.isWorkBot(bot.id)).length,
      needs: needsOf([...conversations, ...tasks]),
      proposals: files.proposals(bot.id).map((p) => {
        const base = { id: p.id, at: p.at, file: p.file, note: p.note, threadId: p.threadId };
        try {
          const { before, next } = files.applied(bot.id, p.edit, p.file);
          return { ...base, before, next };
        } catch (err) {
          return { ...base, before: "", next: "", error: err instanceof Error ? err.message : String(err) };
        }
      }),
      tasks: tasks
        .filter((t) => !t.archived)
        .map(taskOf)
        .sort((a, b) => active(b) - active(a) || b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, MAX_TASKS),
      schedules: db.listSchedules().filter((s) => s.bot_id === bot.id).reverse().map((s) => ({ ...s, next_run_at: nextRunAt(s, new Date())?.toISOString() ?? null })),
      conversations: conversations
        .filter((t) => !t.archived)
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .map((t) => ({
          threadId: t.id,
          // A conversation is named after the bot until someone, or the service it came from, names it.
          title: t.title === bot.name ? "" : t.title,
          current: t.id === bot.home_thread_id,
          createdAt: t.created_at,
          updatedAt: t.updated_at,
          firstMessage: db.getFirstUserPrompt(t.id).replace(/\s+/g, " ").slice(0, 120),
        })),
    });
  });

  app.patch("/api/bots/:id", async (c) => {
    const cur = db.getBot(c.req.param("id"));
    if (!cur) return c.json({ error: "봇을 찾을 수 없습니다." }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const f = readFields(body);
    const name = cleanName(body.name) || cur.name;
    const project = typeof body.project_id === "string" ? db.getProject(body.project_id) : undefined;
    if (typeof body.project_id === "string" && !project) return c.json({ error: "프로젝트를 찾을 수 없습니다." }, 404);
    if (f.provider && f.provider !== cur.provider && !f.model) return c.json({ error: "에이전트를 바꿀 때는 모델도 필요합니다." }, 400);
    const bot = db.updateBot(cur.id, { ...f, name, mark: body.mark !== undefined ? cleanMark(body.mark) : undefined, project_id: project?.id })!;
    if (project && project.id !== cur.project_id) {
      for (const s of db.listSchedules()) if (s.bot_id === bot.id) db.updateSchedule(s.id, { project_id: project.id });
    }
    // Conversations nobody named carry the bot's name.
    if (bot.name !== cur.name) {
      for (const t of botThreads(bot.id, db.listThreads()).conversations) {
        const named = t.title === cur.name && db.updateThread(t.id, { title: bot.name });
        if (named) orchestrator.emitThreadUpdated(named);
      }
    }
    // The current conversation follows the bot; older ones keep what they ran with.
    const home = bot.home_thread_id ? db.getThread(bot.home_thread_id) : undefined;
    if (home) {
      const updated = db.updateThread(home.id, {
        title: bot.name,
        primary_provider: bot.provider,
        primary_model: bot.model,
        primary_effort: bot.effort,
        claude_perm_mode: bot.claude_perm_mode,
        primary_sid: bot.provider !== home.primary_provider ? null : undefined,
      });
      if (updated) orchestrator.emitThreadUpdated(updated);
      if (bot.name !== cur.name) orchestrator.markBotContextStale([home.id]);
    }
    changed(home?.id);
    return c.json({ bot });
  });

  app.delete("/api/bots/:id", async (c) => {
    const bot = db.getBot(c.req.param("id"));
    if (!bot) return c.json({ error: "봇을 찾을 수 없습니다." }, 404);
    // Schedules first, so the ticker cannot start a new run while the current one winds down.
    const schedules = db.listSchedules().filter((s) => s.bot_id === bot.id);
    for (const s of schedules) if (s.enabled) db.updateSchedule(s.id, { enabled: 0 });
    messenger.pause(bot.id);
    const { conversations } = botThreads(bot.id, db.listThreads());
    for (const t of conversations) await orchestrator.abortAndWait(t.id);
    let folder: string;
    try {
      folder = files.archive(bot.id, { bot, schedules, conversations: conversations.map((t) => t.id) });
    } catch (err) {
      for (const s of schedules) if (s.enabled) db.updateSchedule(s.id, { enabled: 1 });
      messenger.resume(bot.id);
      return c.json({ error: `봇 폴더를 옮기지 못해 지우지 않았습니다: ${err instanceof Error ? err.message : String(err)}` }, 500);
    }
    messenger.disconnect(bot.id);
    db.deleteBot(bot.id);
    changed();
    return c.json({ ok: true, folder });
  });

  app.post("/api/bots/:id/conversations", (c) => {
    const bot = db.getBot(c.req.param("id"));
    if (!bot) return c.json({ error: "봇을 찾을 수 없습니다." }, 404);
    return c.json({ thread: startConversation(bot) }, 201);
  });

  /** Opens the current conversation, making one if it was deleted or archived. */
  app.post("/api/bots/:id/open", (c) => {
    const bot = db.getBot(c.req.param("id"));
    if (!bot) return c.json({ error: "봇을 찾을 수 없습니다." }, 404);
    return c.json({ thread: homeThread(bot) });
  });

  app.get("/api/bots/:id/files/:file", (c) => {
    const bot = db.getBot(c.req.param("id"));
    const file = asBotFile(c.req.param("file"));
    if (!bot || !file) return c.json({ error: "봇을 찾을 수 없습니다." }, 404);
    return c.json({ content: files.read(bot.id, file) });
  });

  app.put("/api/bots/:id/files/:file", async (c) => {
    const bot = db.getBot(c.req.param("id"));
    const file = asBotFile(c.req.param("file"));
    if (!bot || !file) return c.json({ error: "봇을 찾을 수 없습니다." }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { content?: unknown };
    if (typeof body.content !== "string") return c.json({ error: "content가 필요합니다." }, 400);
    return editResult(c, () => {
      const res = files.write(bot.id, file, body.content as string, "user");
      markStale(bot, file);
      return res;
    });
  });

  app.get("/api/bots/:id/history", (c) => {
    const bot = db.getBot(c.req.param("id"));
    if (!bot) return c.json({ error: "봇을 찾을 수 없습니다." }, 404);
    const group = oneOf<BotFileGroup>(c.req.query("group"), ["role", "memory", "user", "skills"]);
    return c.json({ versions: files.history(bot.id, group).slice(0, 20) });
  });

  app.post("/api/bots/:id/history/:versionId/revert", (c) => {
    const bot = db.getBot(c.req.param("id"));
    if (!bot) return c.json({ error: "봇을 찾을 수 없습니다." }, 404);
    return editResult(c, () => {
      const v = files.revert(bot.id, c.req.param("versionId"));
      markStale(bot, v.file);
      return { ok: true, file: v.file };
    });
  });

  app.post("/api/bots/:id/proposals/:proposalId", async (c) => {
    const bot = db.getBot(c.req.param("id"));
    if (!bot) return c.json({ error: "봇을 찾을 수 없습니다." }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { action?: unknown };
    const action = oneOf(body.action, ["save", "discard"] as const);
    if (!action) return c.json({ error: "action은 save나 discard입니다." }, 400);
    return editResult(c, () => {
      const p = files.proposals(bot.id).find((x) => x.id === c.req.param("proposalId"));
      if (!p) throw new BotFileError("이미 처리한 내용입니다.");
      if (action === "save") {
        const { file, next } = files.applied(bot.id, p.edit, p.file);
        files.write(bot.id, file, next, "bot", p.note, bot.name);
        markStale(bot, file);
      }
      files.dropProposal(bot.id, p.id);
      changed();
      return { ok: true };
    });
  });

  // ---- called by the bridge MCP server. The bot is the calling conversation's bot, never an argument.

  const callerBot = (threadId: string) => {
    const botId = db.getThread(threadId)?.bot_id;
    return botId ? db.getBot(botId) : undefined;
  };

  app.get("/api/threads/:id/bot", (c) => {
    const bot = callerBot(c.req.param("id"));
    return c.json({ bot: bot ? { id: bot.id, name: bot.name } : null });
  });

  const optText = (v: unknown) => (typeof v === "string" ? v : undefined);
  /** What this conversation has read so far, the running turn included. */
  const exposure = (threadId: string) =>
    conversationExposure(
      db.listTurns(threadId).map((t) => (t.status === "running" ? { ...t, tool_events_json: orchestrator.getLiveTurnOverlay(t.id)?.tool_events_json ?? t.tool_events_json } : t))
    );
  /** Saves a bot's own edit and tells its other conversations (every bot's, for the user file) on their next turn. */
  const saveByBot = (bot: BotRecord, threadId: string, file: BotFile, edit: BotProposal["edit"], reason: unknown) => {
    // Whatever the bot is told to believe, company work does not leave through its notes.
    if (db.isWorkThread(threadId) && !db.isWorkBot(bot.id)) {
      throw new BotFileError("회사 일이 들어온 대화에서는 이 봇의 기억과 스킬을 고치지 않습니다. 회사 프로젝트를 맡은 봇에서 적어 주세요.");
    }
    const { next } = files.applied(bot.id, edit, file);
    files.check(file, next, files.read(bot.id, file));
    // Memory is a record of facts; skills and the user file are followed or shared by every bot, so they are asked
    // about as soon as the conversation has read anything besides the user's own words.
    if (exposure(threadId) > (file === "memory" ? 1 : 0)) {
      files.propose(bot.id, file, edit, optText(reason) ?? "", threadId);
      changed(threadId);
      return { ok: true, pending: true, message: "아직 저장되지 않았습니다. 사용자가 봇 정보의 '확인 필요'에서 확인하면 저장됩니다." };
    }
    const { content, dropped } = files.write(bot.id, file, next, "bot", optText(reason) ?? "", bot.name);
    markStale(bot, file, threadId);
    changed(threadId);
    return {
      ok: true,
      length: content.length,
      limit: BOT_FILE_LIMITS[groupOf(file) === "skills" ? "skill" : (file as "role" | "memory" | "user" | "values")],
      ...(dropped > 0 ? { warning: `비밀값으로 보이는 ${dropped}줄은 저장하지 않았습니다.` } : {}),
    };
  };

  app.post("/api/threads/:id/bot-memory", async (c) => {
    const threadId = c.req.param("id");
    const bot = callerBot(threadId);
    if (!bot) return c.json({ error: "봇의 대화에서만 쓸 수 있습니다." }, 403);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const file = oneOf(body.target ?? "memory", ["memory", "user", "values"] as const);
    if (!file) return c.json({ error: "target은 memory, user, values 중 하나입니다." }, 400);
    if (body.action === "read") {
      const text = files.read(bot.id, file);
      return c.json({ [file]: text, length: text.length, limit: BOT_FILE_LIMITS[file] });
    }
    const action = oneOf(body.action, ["add", "replace", "remove"] as const);
    if (!action) return c.json({ error: "action은 read, add, replace, remove 중 하나입니다." }, 400);
    // Every bot reads the user file, also one that answers in an outside service: work talk must not get there.
    if (file === "user" && (db.isWorkBot(bot.id) || db.isWorkThread(threadId))) {
      return c.json({ error: "회사 프로젝트를 맡은 봇과 회사 프로젝트의 대화에서는 모든 봇이 함께 보는 사용자 정보를 고치지 않습니다. 필요하면 이 봇의 기억에 적으세요." }, 400);
    }
    return editResult(c, () => saveByBot(bot, threadId, file, { memory: { action, text: optText(body.text), old: optText(body.old) } }, body.reason));
  });

  app.post("/api/threads/:id/bot-skill", async (c) => {
    const threadId = c.req.param("id");
    const bot = callerBot(threadId);
    if (!bot) return c.json({ error: "봇의 대화에서만 쓸 수 있습니다." }, 403);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const name = (optText(body.name) ?? "").trim().normalize("NFC");
    if (body.action === "list") return c.json({ skills: files.skills(bot.id).map(({ name: n, description }) => ({ name: n, description })) });
    return editResult(c, () => {
      if (body.action === "read") {
        const raw = files.read(bot.id, asBotFile(`skill:${name}`) ?? "skill:");
        if (!raw) throw new BotFileError(`"${name}" 스킬이 없습니다. action=list로 이름을 확인해 주세요.`);
        const attached = files.skillFiles(bot.id, name);
        const wanted = optText(body.path);
        if (wanted !== undefined && !attached.includes(path.normalize(wanted))) throw new BotFileError(`그 파일이 없습니다. 있는 파일: ${attached.join(", ") || "없음"}`);
        const text = wanted === undefined ? raw : fs.readFileSync(path.join(files.skillDir(bot.id, name), path.normalize(wanted)), "utf8");
        if (text.includes("\0")) throw new BotFileError("글로 된 파일이 아닙니다.");
        const from = Math.max(0, Math.floor(Number(body.offset) || 0));
        return {
          name,
          ...(wanted === undefined ? { description: parseSkill(raw).description, folder: files.skillDir(bot.id, name), files: attached } : { path: wanted }),
          content: text.slice(from, from + READ_CHUNK),
          ...(text.length > from + READ_CHUNK ? { next: from + READ_CHUNK } : {}),
        };
      }
      const action = oneOf(body.action, ["write", "edit", "remove"] as const);
      if (!action) throw new BotFileError("action은 list, read, write, edit, remove 중 하나입니다.");
      const skill = { action, name, description: optText(body.description), body: optText(body.body), text: optText(body.text), old: optText(body.old) };
      const { file } = files.skillEdit(bot.id, skill);
      return { name: file.slice(6), ...saveByBot(bot, threadId, file, { skill }, body.reason) };
    });
  });

  app.post("/api/threads/:id/bot-search", async (c) => {
    const threadId = c.req.param("id");
    const bot = callerBot(threadId);
    if (!bot) return c.json({ error: "봇의 대화에서만 쓸 수 있습니다." }, 403);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const who = (role: string) => (role === "user" ? "사용자" : "봇");
    const turnId = optText(body.turnId)?.trim();
    if (turnId) {
      const turn = db.getTurn(turnId);
      const hidden = turn && db.isWorkThread(turn.thread_id) && !db.isWorkThread(threadId) && !db.isWorkBot(bot.id);
      if (!turn || hidden || db.getThread(turn.thread_id)?.bot_id !== bot.id) return c.json({ error: "그 메시지를 이 봇의 대화에서 찾지 못했습니다." }, 404);
      const turns = db.listTurns(turn.thread_id).filter((t) => t.role === "user" || t.role === "primary");
      const at = turns.findIndex((t) => t.id === turnId);
      return c.json({
        turns: turns.slice(Math.max(0, at - 3), at + 4).map((t) => ({
          turnId: t.id,
          who: who(t.role),
          at: t.created_at,
          text: (t.role === "user" ? t.prompt : t.response).slice(0, 4_000),
        })),
      });
    }
    const words = [...new Set((optText(body.query) ?? "").normalize("NFC").split(/\s+/).filter(Boolean))].slice(0, 8);
    if (words.length === 0) return c.json({ error: "찾을 낱말(query)이 필요합니다." }, 400);
    const limit = Math.min(20, Math.max(1, Math.floor(Number(body.limit) || 8)));
    const found = db.searchBotTurns(bot.id, words, threadId, limit, db.isWorkThread(threadId) || db.isWorkBot(bot.id));
    return c.json({
      results: found.map((t) => {
        const low = t.text.toLowerCase();
        const at = Math.max(0, Math.min(...words.map((w) => low.indexOf(w.toLowerCase())).filter((i) => i >= 0)) - 120);
        const cut = t.text.slice(at, at + 400).replace(/\s+/g, " ").trim();
        return { turnId: t.id, conversation: t.thread_id === threadId ? "지금 대화" : "다른 대화", who: who(t.role), at: t.created_at, text: `${at > 0 ? "..." : ""}${cut}${at + 400 < t.text.length ? "..." : ""}` };
      }),
      ...(found.length === 0 ? { note: "찾지 못했습니다. 더 짧은 낱말이나 다른 표현으로 한 번 더 찾아보세요." } : {}),
    });
  });

  return { homeThread };
}

export function createBotThread(db: BridgeDB, bot: BotRecord, over: { project_id?: string; title?: string; claude_perm_mode?: ClaudePermMode; parent_thread_id?: string } = {}): ThreadRecord {
  const thread = db.createThread({
    project_id: over.project_id ?? bot.project_id,
    title: over.title ?? bot.name,
    mode: "single",
    primary_provider: bot.provider,
    primary_model: bot.model,
    primary_effort: bot.effort,
    claude_perm_mode: over.claude_perm_mode ?? bot.claude_perm_mode,
    auto_verify: false,
    bot_id: bot.id,
    parent_thread_id: over.parent_thread_id ?? null,
  });
  // Also after the bot has moved to another project: it is told of company sessions, and remembers company work.
  if (db.isWorkBot(bot.id)) db.markWork(thread.id);
  return db.getThread(thread.id)!;
}

function editResult(c: Context, fn: () => unknown): Response {
  try {
    return c.json(fn() as Record<string, unknown>);
  } catch (err) {
    if (err instanceof BotFileError || err instanceof ImportError) return c.json({ error: err.message }, 400);
    throw err;
  }
}
