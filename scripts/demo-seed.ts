// Seeds a throwaway Bridge database with fictional demo data for README screenshots.
// Never point this at a real data directory: it refuses to run unless the target DB does not exist yet.
//
//   BRIDGE_DB_PATH=/tmp/bridge-demo/data/bridge.sqlite DEMO_HOME=/tmp/bridge-demo/home npx tsx scripts/demo-seed.ts
//
// Usually run through scripts/demo-screenshots.mjs, which also prepares the fake home and git workspace.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { BridgeDB } from "../server/db.js";
import { buildParentReportPrompt } from "../server/parent-report.js";
import { BotFiles } from "../server/bots.js";
import { createBotThread } from "../server/bot-routes.js";
import { OPEN_MARK } from "../server/partner.js";
import type { Provider, TurnRole } from "../server/types.js";

const dbPath = process.env.BRIDGE_DB_PATH;
const home = process.env.DEMO_HOME;
if (!dbPath || !home) throw new Error("BRIDGE_DB_PATH and DEMO_HOME are required");
if (fs.existsSync(dbPath)) throw new Error(`refusing to seed an existing database: ${dbPath}`);

const db = new BridgeDB(dbPath);
const raw = new DatabaseSync(dbPath);
const projectsDir = path.join(home, "Projects");

// Deterministic ordering: every row gets an explicit timestamp, minutes before "now".
const now = Date.now();
const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
const stamp = (table: string, id: string, minutesAgo: number) =>
  raw.prepare(`UPDATE ${table} SET created_at = ? WHERE id = ?`).run(at(minutesAgo), id);
const touchThread = (id: string, minutesAgo: number) =>
  raw.prepare("UPDATE threads SET created_at = ?, updated_at = ? WHERE id = ?").run(at(minutesAgo + 30), at(minutesAgo), id);

interface Tool {
  name: string;
  summary: string;
  detail?: string;
}

function turn(input: {
  thread: string;
  role: TurnRole;
  provider?: Provider | null;
  model?: string | null;
  prompt: string;
  response?: string;
  tools?: Tool[];
  usage?: Record<string, number>;
  round?: number;
  minutesAgo: number;
  source_thread_id?: string | null;
  source_kind?: "session" | "child_report" | null;
  to_role?: "verifier";
  asked_by?: string;
  asked_at?: number;
}) {
  const rec = db.createTurn({
    thread_id: input.thread,
    role: input.role,
    provider: input.provider ?? null,
    model: input.model ?? null,
    prompt: input.prompt,
    response: input.response ?? "",
    status: "done",
    round: input.round ?? 0,
    source_thread_id: input.source_thread_id ?? null,
    source_kind: input.source_kind ?? null,
    to_role: input.to_role,
    asked_by: input.asked_by,
    asked_at: input.asked_at,
  });
  db.updateTurn(rec.id, {
    tool_events_json: JSON.stringify(
      (input.tools ?? []).map((t) => ({ id: crypto.randomUUID(), status: "done", ...t }))
    ),
    usage_json: input.usage ? JSON.stringify(input.usage) : null,
  });
  stamp("turns", rec.id, input.minutesAgo);
  return rec.id;
}

function link(input: {
  thread: string;
  turn: string;
  action: "spawn" | "send" | "close";
  target: { id: string; title: string };
  queued?: number;
  position?: number | null;
  minutesAgo: number;
}) {
  const rec = db.insertSessionLink({
    thread_id: input.thread,
    turn_id: input.turn,
    action: input.action,
    target_thread_id: input.target.id,
    target_title: input.target.title,
    queued: input.queued ?? 0,
    position: input.position ?? null,
  });
  stamp("session_links", rec.id, input.minutesAgo);
}

const project = (name: string, group: "개발" | "생활") =>
  db.createProject({ name, cwd: path.join(projectsDir, name), group_name: group, default_mode: "single", default_provider: "claude" });

const core = project("bridge-core", "개발");
const mobile = project("mobile-pwa", "개발");
const docs = project("docs-site", "생활");
// Projects sort by sort_order, then created_at (identical within one run), so pin the sidebar order.
db.reorderProjects([core.id, mobile.id, docs.id]);

// ---------------------------------------------------------------- bridge-core: orchestrator + two child sessions
const lead = db.createThread({
  project_id: core.id,
  title: "Prepare v0.3 release",
  mode: "single",
  primary_provider: "claude",
  primary_model: "opus",
  primary_effort: "high",
  verifier_provider: "codex",
  verifier_model: "gpt-6.1-sol",
  pinned: true,
});
const audit = db.createThread({
  project_id: core.id,
  title: "Audit queue retry logic",
  mode: "single",
  primary_provider: "codex",
  primary_model: "gpt-6.1-sol",
  verifier_provider: "claude",
  parent_thread_id: lead.id,
});
const changelog = db.createThread({
  project_id: core.id,
  title: "Draft v0.3 changelog",
  mode: "single",
  primary_provider: "agy",
  primary_model: "gemini-4-neon-high",
  verifier_provider: "claude",
  parent_thread_id: lead.id,
});

turn({
  thread: lead.id,
  role: "user",
  prompt:
    "Split the v0.3 release prep. Have one session audit the retry path in the message queue and another draft the changelog from the commits since v0.2.0. Report back when both are done.",
  minutesAgo: 42,
});
const leadT1 = turn({
  thread: lead.id,
  role: "primary",
  provider: "claude",
  model: "opus",
  prompt: "",
  response: [
    "Started two sessions in `bridge-core`:",
    "",
    "- **Audit queue retry logic** (Codex): reads `server/message-queue.ts` and its tests, looking for lost or duplicated messages when a run aborts.",
    "- **Draft v0.3 changelog** (Gemini): groups the commits since `v0.2.0` into Added, Changed and Fixed.",
    "",
    "Both report back here when they finish. I will merge the results into one release checklist.",
  ].join("\n"),
  tools: [
    { name: "bridge_spawn_session", summary: "Audit queue retry logic (codex)" },
    { name: "bridge_spawn_session", summary: "Draft v0.3 changelog (agy)" },
    { name: "Bash", summary: "git log --oneline v0.2.0..HEAD" },
  ],
  usage: { input_tokens: 21400, output_tokens: 386, duration_ms: 9300, context_used: 21400, context_size: 200000 },
  minutesAgo: 41,
});
link({ thread: lead.id, turn: leadT1, action: "spawn", target: audit, minutesAgo: 41 });
link({ thread: lead.id, turn: leadT1, action: "spawn", target: changelog, minutesAgo: 41 });

const auditDone = [
  "Found one real issue and one test gap.",
  "1. `drain()` deletes the row before the send resolves, so a crash in between loses the message. Moved the delete after the ack.",
  "2. No test covered an aborted run with two queued messages. Added `drains in seq order after abort`.",
  "All 14 queue tests pass.",
].join("\n");
turn({
  thread: lead.id,
  role: "user",
  prompt: buildParentReportPrompt([
    {
      key: "demo-audit",
      parentThreadId: lead.id,
      childThreadId: audit.id,
      childTitle: audit.title,
      status: "done",
      text: auditDone,
      createdAt: at(18),
    },
  ]),
  source_thread_id: audit.id,
  source_kind: "child_report",
  minutesAgo: 18,
});
const leadT2 = turn({
  thread: lead.id,
  role: "primary",
  provider: "claude",
  model: "opus",
  prompt: "",
  response: [
    "The audit is done. Codex fixed an ordering bug in `drain()`: the queued row was deleted before the send was acknowledged, so a crash at the wrong moment dropped the message. It also added a regression test, and all 14 queue tests pass.",
    "",
    "I asked the changelog session to list this fix under **Fixed**. That session is still running, so the request waits in its queue.",
  ].join("\n"),
  tools: [
    { name: "Bash", summary: "git diff --stat server/message-queue.ts" },
    { name: "bridge_send_to_session", summary: "Draft v0.3 changelog" },
  ],
  usage: { input_tokens: 24800, output_tokens: 214, duration_ms: 6100, context_used: 24800, context_size: 200000 },
  minutesAgo: 17,
});
link({ thread: lead.id, turn: leadT2, action: "send", target: changelog, queued: 1, position: 1, minutesAgo: 17 });

turn({
  thread: lead.id,
  role: "user",
  prompt: buildParentReportPrompt([
    {
      key: "demo-changelog",
      parentThreadId: lead.id,
      childThreadId: changelog.id,
      childTitle: changelog.title,
      status: "done",
      text: [
        "Changelog draft is in `CHANGELOG.md` under `## 0.3.0`.",
        "Added: parent reports, message queue, usage panel, image lightbox.",
        "Fixed: queue drain ordering (from the audit), mobile keyboard overlap.",
      ].join("\n"),
      createdAt: at(6),
    },
  ]),
  source_thread_id: changelog.id,
  source_kind: "child_report",
  minutesAgo: 6,
});
const leadT3 = turn({
  thread: lead.id,
  role: "primary",
  provider: "claude",
  model: "opus",
  prompt: "",
  response: [
    "Both sessions are finished. Release checklist for v0.3:",
    "",
    "| Step | Status |",
    "| --- | --- |",
    "| Queue retry audit and fix | Done, 14/14 tests pass |",
    "| `CHANGELOG.md` 0.3.0 section | Drafted, includes the drain fix |",
    "| Version bump in `package.json` | Pending your approval |",
    "",
    "I closed the audit session since its work is merged. Say the word and I will bump the version and tag `v0.3.0`.",
  ].join("\n"),
  tools: [
    { name: "Read", summary: "CHANGELOG.md" },
    { name: "bridge_close_session", summary: "Audit queue retry logic" },
  ],
  usage: { input_tokens: 27900, output_tokens: 248, duration_ms: 7400, context_used: 27900, context_size: 200000 },
  minutesAgo: 5,
});
link({ thread: lead.id, turn: leadT3, action: "close", target: audit, minutesAgo: 5 });

// Child: audit session (shows the "sent from" line on its first message).
turn({
  thread: audit.id,
  role: "user",
  prompt:
    "Audit the retry path in `server/message-queue.ts`. Look for messages that can be lost or sent twice when a run aborts, fix what you find, and add tests.",
  source_thread_id: lead.id,
  source_kind: "session",
  minutesAgo: 40,
});
turn({
  thread: audit.id,
  role: "primary",
  provider: "codex",
  model: "gpt-6.1-sol",
  prompt: "",
  response: auditDone,
  tools: [
    { name: "Read", summary: "server/message-queue.ts" },
    { name: "Edit", summary: "server/message-queue.ts (+6 / -3)" },
    { name: "Edit", summary: "server/message-queue.test.ts (+28)" },
    { name: "Bash", summary: "npx tsx --test server/message-queue.test.ts" },
  ],
  usage: { input_tokens: 38200, output_tokens: 690, duration_ms: 84000 },
  minutesAgo: 18,
});

// Child: changelog session, with a queued follow-up from the lead session.
turn({
  thread: changelog.id,
  role: "user",
  prompt: "Draft the `## 0.3.0` section of `CHANGELOG.md` from the commits since `v0.2.0`, grouped into Added, Changed and Fixed.",
  source_thread_id: lead.id,
  source_kind: "session",
  minutesAgo: 40,
});
turn({
  thread: changelog.id,
  role: "user",
  prompt: "Add the queue drain ordering fix from the audit session under Fixed.",
  source_thread_id: lead.id,
  source_kind: "session",
  minutesAgo: 9,
});
turn({
  thread: changelog.id,
  role: "primary",
  provider: "agy",
  model: "gemini-4-neon-high",
  prompt: "",
  response: [
    "Changelog draft is in `CHANGELOG.md` under `## 0.3.0`.",
    "",
    "**Added**",
    "- Child sessions report back to the session that started them.",
    "- Messages to a busy session wait in a server-side queue.",
    "- Usage panel with 5-hour and weekly limits.",
    "- Image lightbox for attachments.",
    "",
    "**Changed**",
    "- The sidebar opens with a swipe from the left half of the screen.",
    "",
    "**Fixed**",
    "- Queue drain ordering: a message is removed only after the send is acknowledged.",
    "- The composer stays above the iOS keyboard.",
  ].join("\n"),
  tools: [
    { name: "Bash", summary: "git log --oneline v0.2.0..HEAD" },
    { name: "Edit", summary: "CHANGELOG.md (+24)" },
  ],
  usage: { input_tokens: 52100, output_tokens: 540, duration_ms: 61000 },
  minutesAgo: 6,
});

// ---------------------------------------------------------------- bridge-core: pair mode cross-verify (drawer shot)
const pair = db.createThread({
  project_id: core.id,
  title: "Harden Host & Origin guard middleware",
  mode: "pair",
  primary_provider: "claude",
  primary_model: "opus",
  verifier_provider: "codex",
  verifier_model: "gpt-6.1-sol",
  auto_verify: true,
});
turn({
  thread: pair.id,
  role: "user",
  prompt:
    "Harden `verifyHost` so missing Host headers are rejected, add `verifyOrigin` for cross-site protection, and update the unit tests.",
  minutesAgo: 95,
});
const pairPrimary = turn({
  thread: pair.id,
  role: "primary",
  provider: "claude",
  model: "opus",
  prompt: "",
  round: 1,
  response: [
    "Updated `src/auth.ts` and `src/auth.test.ts` to enforce strict Host and Origin validation:",
    "",
    "- `verifyHost`: now rejects missing `Host` headers (`false` instead of `true`) and strips IPv6 brackets before matching the allowlist.",
    "- `verifyOrigin`: parses incoming `Origin` URLs, restricts protocols to `http:` / `https:`, and checks the hostname against the allowed set.",
    "- **Tests**: added regression assertions for missing `Host` and cross-origin requests; all 3 assertions pass.",
  ].join("\n"),
  tools: [
    { name: "Read", summary: "src/auth.ts" },
    { name: "Edit", summary: "src/auth.ts (+12 / -1)" },
    { name: "Edit", summary: "src/auth.test.ts (+3 / -1)" },
    { name: "Bash", summary: "npx tsx src/auth.test.ts" },
  ],
  usage: { input_tokens: 18400, output_tokens: 412, duration_ms: 8400, context_used: 18400, context_size: 200000 },
  minutesAgo: 94,
});
const pairVerifier = turn({
  thread: pair.id,
  role: "verifier",
  provider: "codex",
  model: "gpt-6.1-sol",
  prompt: "",
  round: 1,
  response: [
    "Reviewed the `git diff` on `src/auth.ts` and `src/auth.test.ts`, and re-ran the test suite locally.",
    "",
    "- Missing `Host` headers are rejected cleanly without throwing.",
    "- `verifyOrigin` handles malformed URLs safely inside `try/catch` and blocks non-HTTP schemes.",
    "- No unintended side effects or regressions detected.",
    "",
    "VERDICT: PASS",
  ].join("\n"),
  tools: [
    { name: "Bash", summary: "git diff --stat" },
    { name: "Bash", summary: "npx tsx src/auth.test.ts" },
  ],
  usage: { input_tokens: 6200, output_tokens: 168, duration_ms: 4200 },
  minutesAgo: 93,
});
const handoff = db.createHandoff({
  thread_id: pair.id,
  from_turn_id: pairPrimary,
  to_turn_id: pairVerifier,
  round: 1,
  verdict: "pass",
});
stamp("handoffs", handoff.id, 93);

// ---------------------------------------------------------------- bridge-core: Neon beside Claude (two columns)
const beside = db.createThread({
  project_id: core.id,
  title: "Messages lost when a run stops",
  mode: "pair",
  primary_provider: "claude",
  primary_model: "opus",
  primary_effort: "high",
  verifier_provider: "agy",
  verifier_model: "gemini-4-neon-high",
  auto_verify: false,
});
turn({
  thread: beside.id,
  role: "user",
  prompt: "Messages sent while a run is being stopped sometimes disappear. Find out why, and check it with Neon before you change anything.",
  minutesAgo: 64,
});
const said = [
  "`drain()` in `server/message-queue.ts` deletes the row first and sends the message after that. If the run stops in between, the message is gone. I will ask Neon to look for other ways to lose one.\n\n",
  "That fits the reports where the message came back later. My fix would be to delete the row only after the send is confirmed.\n\n",
  [
    "Neon and I agree on the cause. What I would change:",
    "",
    "1. Delete the row after the send is confirmed.",
    "2. Give each message an id, so that a second delivery is ignored.",
    "3. Look at the queue again after a stop.",
    "",
    "I have not changed anything yet. Shall I go ahead?",
  ].join("\n"),
];
const besideTurn = turn({
  thread: beside.id,
  role: "primary",
  provider: "claude",
  model: "opus",
  prompt: "",
  response: said.join(""),
  tools: [
    { name: "Read", summary: "server/message-queue.ts" },
    { name: "Grep", summary: "drain( in server/" },
  ],
  usage: { input_tokens: 31200, output_tokens: 420, duration_ms: 96000, context_used: 31200, context_size: 200000 },
  minutesAgo: 63,
});
const mark = db.createTurn({ thread_id: beside.id, role: "system", provider: null, model: null, prompt: OPEN_MARK, response: "여기부터 Neon과 함께", status: "done", asked_by: besideTurn });
stamp("turns", mark.id, 62.9);
const neon = (prompt: string, response: string, tools: Tool[], minutesAgo: number, asked?: number) =>
  turn({
    thread: beside.id,
    role: "verifier",
    provider: "agy",
    model: "gemini-4-neon-high",
    prompt,
    response,
    tools,
    usage: { input_tokens: 14200, output_tokens: 130, duration_ms: 21000 },
    asked_by: asked === undefined ? undefined : besideTurn,
    asked_at: asked,
    minutesAgo,
  });
neon(
  "Is there another way a queued message can get lost in `server/message-queue.ts` when a run is stopped?",
  "One that only looks like it: `onRunFinished()` returns early after a stop, so what waits is not sent until the next run ends.\n\nThe delete in `drain()` is the only place where a message is really lost.",
  [{ name: "read_file", summary: "server/message-queue.ts" }],
  62.5,
  said[0].length
);
neon(
  "If the row is deleted only after the send is confirmed, can a message be sent twice?",
  "Yes, when the app quits between the two steps. Give each message an id and ignore one that has already been taken.",
  [{ name: "read_file", summary: "server/orchestrator.ts" }],
  62,
  said[0].length + said[1].length
);
turn({ thread: beside.id, role: "user", prompt: "Which of the three would you do first?", to_role: "verifier", minutesAgo: 60 });
neon("Which of the three would you do first?", "The delete, together with the id. That one loses messages, the other only delays them.", [], 59.5);

// ---------------------------------------------------------------- other projects (sidebar filler)
const mobileThread = db.createThread({
  project_id: mobile.id,
  title: "Keep composer above the iOS keyboard",
  mode: "single",
  primary_provider: "claude",
  primary_model: "opus",
  verifier_provider: "codex",
});
turn({ thread: mobileThread.id, role: "user", prompt: "The composer hides behind the keyboard on iPhone. Pin it above the keyboard.", minutesAgo: 180 });
turn({
  thread: mobileThread.id,
  role: "primary",
  provider: "claude",
  model: "opus",
  prompt: "",
  response: "Pinned the composer to `visualViewport` height and removed the fixed bottom offset. Checked on a 390 x 844 viewport.",
  minutesAgo: 178,
});
const swipeThread = db.createThread({
  project_id: mobile.id,
  title: "Swipe to open the session list",
  mode: "single",
  primary_provider: "agy",
  verifier_provider: "claude",
});
turn({ thread: swipeThread.id, role: "user", prompt: "Open the sidebar with a right swipe from the left half of the screen.", minutesAgo: 300 });

const docsThread = db.createThread({
  project_id: docs.id,
  title: "Write English & Korean quickstart",
  mode: "single",
  primary_provider: "claude",
  primary_model: "sonnet",
  verifier_provider: "codex",
});
turn({ thread: docsThread.id, role: "user", prompt: "Write a short quickstart in English and Korean.", minutesAgo: 1440 });

// ---------------------------------------------------------------- a bot with notes, a schedule and one conversation
const files = new BotFiles(path.dirname(dbPath));
const bot = db.createBot({
  name: "Release keeper",
  mark: "",
  project_id: core.id,
  provider: "claude",
  model: "opus",
  effort: "medium",
  claude_perm_mode: "auto",
});
files.write(
  bot.id,
  "role",
  "Look after this project's releases.\n- Know what goes into the next release from the commits and open work.\n- Write the changelog short, with only what users will notice.\n- Tag and publish only when I ask.",
  "user"
);
files.write(bot.id, "memory", "- Releases go out on Tuesdays\n- The changelog has three parts: Added, Changed, Fixed\n- The queue tests must pass before a tag", "bot");
files.write(bot.id, "user", "- Prefers short answers with the open question first", "bot");
db.createSchedule({
  name: "Morning check",
  project_id: core.id,
  bot_id: bot.id,
  prompt: "Read yesterday's commits and the open work, then list up to three things to look at today.",
  daily_time: "09:00",
  days: "1,2,3,4,5",
  conditions: "commits",
  enabled: true,
});
const botThread = createBotThread(db, bot);
db.updateBot(bot.id, { home_thread_id: botThread.id });
db.updateThread(botThread.id, { title: "What is left for v0.3?" });
turn({ thread: botThread.id, role: "user", prompt: "What is left before we can tag v0.3?", minutesAgo: 4 });
turn({
  thread: botThread.id,
  role: "primary",
  provider: "claude",
  model: "opus",
  prompt: "",
  response: [
    "One thing needs you: the version in `package.json` still says `0.2.0`. Shall I bump it?",
    "",
    "Everything else is ready:",
    "",
    "- The queue fix is in, and all 14 queue tests pass.",
    "- `CHANGELOG.md` has a `0.3.0` section with Added, Changed and Fixed.",
    "",
    "Tomorrow is Tuesday, so the release can go out on the usual day. I noted that the queue tests have to pass before a tag.",
  ].join("\n"),
  tools: [
    { name: "Bash", summary: "git log --oneline v0.2.0..HEAD" },
    { name: "Read", summary: "CHANGELOG.md" },
    { name: "bridge_bot_memory", summary: "The queue tests must pass before a tag" },
  ],
  usage: { input_tokens: 9800, output_tokens: 172, duration_ms: 5200, context_used: 9800, context_size: 200000 },
  minutesAgo: 3,
});

// Close the audit session the way bridge_close_session does (archive), so the lead's "Closed" line is accurate.
// Runs before the timestamps below because updateThread bumps updated_at.
db.updateThread(audit.id, { archived: 1 });

// Thread recency drives sidebar order inside a project.
touchThread(lead.id, 5);
touchThread(botThread.id, 3);
touchThread(audit.id, 18);
touchThread(changelog.id, 6);
touchThread(beside.id, 59);
touchThread(pair.id, 93);
touchThread(mobileThread.id, 178);
touchThread(swipeThread.id, 300);
touchThread(docsThread.id, 1440);

raw.close();
db.close();

console.log(
  JSON.stringify({ lead: lead.id, audit: audit.id, changelog: changelog.id, pair: pair.id, neon: beside.id, mobile: mobileThread.id, bot: botThread.id })
);
