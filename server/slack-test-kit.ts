// Shared by the Slack connector tests: a Bridge server, a scripted agent and the local Slack stand-in.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before } from "node:test";
import { APP_TOKEN, BOT_TOKEN, FakeSlack, PERSON, TEAM } from "../scripts/fake-slack.js";
import { killAllTrackedChildren } from "./adapters/proc.js";
import { createApp } from "./index.js";

export const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-slack-"));
const saved = Object.fromEntries(["BRIDGE_DATA_DIR", "CLAUDE_BIN", "FAKE_CLAUDE_COMMANDS", "BRIDGE_HISTORY_INJECT", "BRIDGE_SLACK_API_BASE"].map((k) => [k, process.env[k]]));
const H = { Host: "127.0.0.1:4173", "Content-Type": "application/json" };
export const STRANGER = "U0STRANGE";
export const DAY = 86_400_000;

before(() => {
  process.env.BRIDGE_DATA_DIR = path.join(root, "data");
  process.env.CLAUDE_BIN = path.resolve("server/fixtures/fake-claude.mjs");
  process.env.FAKE_CLAUDE_COMMANDS = "1";
  process.env.BRIDGE_HISTORY_INJECT = "off";
});
after(() => {
  killAllTrackedChildren();
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  fs.rmSync(root, { recursive: true, force: true });
});

export const waitFor = async (cond: () => boolean, label: string, ms = 15_000) => {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
};
export const settle = (ms = 250) => new Promise((r) => setTimeout(r, ms));

let seq = 0;
export async function setup(over: Record<string, unknown> = {}) {
  const slack = new FakeSlack();
  process.env.BRIDGE_SLACK_API_BASE = await slack.listen();
  const name = `case-${++seq}`;
  const dbPath = path.join(root, `${name}.sqlite`);
  let made = createApp(dbPath);
  const { db } = made;
  const mk = (n: string, group: "개발" | "회사" = "개발") => {
    const cwd = path.join(root, name, n);
    fs.mkdirSync(cwd, { recursive: true });
    return db.createProject({ name: n, cwd, group_name: group, default_mode: "single", default_provider: "claude" });
  };
  const project = mk("alpha");
  const beta = mk("beta");
  const secret = mk("secret-work", "회사");
  const bot = db.createBot({ name: "도우미", mark: "", project_id: project.id, provider: "claude", model: "sonnet", effort: "medium", claude_perm_mode: "auto" });
  const call = async <T = Record<string, unknown>>(method: string, url: string, body?: unknown) => {
    const res = await made.app.request(url, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body) });
    return (await res.json()) as T;
  };
  const patch = (p: Record<string, unknown>) => call("PATCH", "/api/settings", { slack: p });
  const connect = async (extra: Record<string, unknown> = {}) => {
    await patch({ enabled: true, botToken: BOT_TOKEN, appToken: APP_TOKEN, allowedUsers: [PERSON], botId: bot.id, ...over, ...extra });
    await waitFor(() => slack.connected, "socket");
    // The first catch-up read opens the DM channel and sets where reading starts.
    await waitFor(() => made.db.connectors.channelOf("slack", TEAM, PERSON) !== undefined, "channel");
    await settle(30);
  };
  const threads = () => made.db.listThreads().filter((t) => t.bot_id === bot.id);
  const idle = async () => {
    let quiet = 0;
    await waitFor(() => (quiet = made.orchestrator.getActiveThreadIds().length === 0 ? quiet + 1 : 0) >= 4, "all runs finished");
  };
  const dbFile = dbPath;
  const close = async () => {
    made.stopConnectors();
    await idle();
    made.db.close();
    await slack.close();
  };
  /** A server restart: same database, new process state. */
  const restart = () => {
    made.stopConnectors();
    made.orchestrator.abortAll();
    made.db.close();
    made = createApp(dbPath);
  };
  const replies = (rootTs: string) => slack.fromBot().filter((m) => m.thread_ts === rootTs).map((m) => m.text);
  return { dbFile, slack, project, beta, secret, bot, mk, call, patch, connect, threads, idle, close, restart, replies, get db() { return made.db; }, get orchestrator() { return made.orchestrator; } };
}
