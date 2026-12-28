// Rebuilds the README screenshots (docs/screenshots/*.png) from fictional demo data.
//
//   npm run build:web
//   npm i --no-save playwright-core
//   node scripts/demo-screenshots.mjs            # writes docs/screenshots/
//   node scripts/demo-screenshots.mjs --serve    # seeds and keeps the demo server running for manual checks
//   node scripts/demo-screenshots.mjs --serve --agent   # same, with a scripted claude that answers (server/fixtures/fake-claude.mjs)
//
// Isolation: everything lives under DEMO_ROOT (default /tmp/bridge-demo). The server runs with HOME pointed at a fake
// home, a minimal PATH, its own data dir and port, and stub claude/agy/codex binaries that never call a model. Any
// stub invocation is logged to DEMO_ROOT/cli-calls.log. The real Bridge data dir and port are never touched.
// Usage limits and CLI versions come from fixtures served to the browser, not from this machine's accounts.
//
// Env: DEMO_ROOT, DEMO_PORT (default 4193), CHROME_PATH (default: newest Playwright Chromium in the cache).

import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = path.resolve(process.env.DEMO_ROOT || "/tmp/bridge-demo");
const port = Number(process.env.DEMO_PORT || 4193);
const serveOnly = process.argv.includes("--serve");
const outDir = path.join(repo, "docs/screenshots");

if (path.basename(root) !== "bridge-demo") throw new Error(`DEMO_ROOT must end in /bridge-demo: ${root}`);
if (port === 4173) throw new Error("4173 is the real Bridge port");
if (!fs.existsSync(path.join(repo, "dist/index.html"))) throw new Error("run `npm run build:web` first");

const home = path.join(root, "home");
const binDir = path.join(root, "bin");
const dataDir = path.join(root, "data");
const callLog = path.join(root, "cli-calls.log");

// ------------------------------------------------------------------ fake home, stub CLIs, demo workspaces
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(path.join(home, ".local/bin"), { recursive: true });
fs.mkdirSync(binDir, { recursive: true });
fs.writeFileSync(callLog, "");

function writeStub(file, name, version) {
  fs.writeFileSync(
    file,
    `#!/bin/sh
echo "${name} $*" >> "${callLog}"
if [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi
echo "${name} is a demo stub" >&2
exit 1
`,
    { mode: 0o755 }
  );
}
if (process.argv.includes("--agent")) {
  fs.writeFileSync(
    path.join(home, ".local/bin/claude"),
    `#!/bin/sh\nFAKE_CLAUDE_COMMANDS=1 exec "${process.execPath}" "${path.join(repo, "server/fixtures/fake-claude.mjs")}" "$@"\n`,
    { mode: 0o755 }
  );
} else {
  writeStub(path.join(home, ".local/bin/claude"), "claude", "2.1.400 (Claude Code)");
}
writeStub(path.join(home, ".local/bin/agy"), "agy", "1.6.0");
writeStub(path.join(binDir, "codex"), "codex", "codex-cli 0.90.0");

const git = (cwd, ...args) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=Demo", "-c", "user.email=demo@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: { HOME: home, PATH: "/usr/bin:/bin" },
    stdio: "pipe",
  });

function workspace(name, files) {
  const dir = path.join(home, "Projects", name);
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "Initial commit");
  return dir;
}

const authBefore = `export function verifyHost(host: string | undefined, allowed: Set<string>): boolean {
  if (!host) return true;
  return allowed.has(host.split(":")[0].toLowerCase());
}
`;
const authAfter = `export function verifyHost(host: string | undefined, allowed: Set<string>): boolean {
  if (!host) return false;
  const hostname = host.replace(/^\\[|\\]$/g, "").split(":")[0].toLowerCase();
  return allowed.has(hostname);
}

export function verifyOrigin(origin: string | undefined, allowed: Set<string>): boolean {
  if (!origin) return true;
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return allowed.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}
`;
const testBefore = `import assert from "node:assert/strict";
import { verifyHost } from "./auth.js";

assert.equal(verifyHost("127.0.0.1:4173", new Set(["127.0.0.1"])), true);
`;
const testAfter = `import assert from "node:assert/strict";
import { verifyHost, verifyOrigin } from "./auth.js";

assert.equal(verifyHost("127.0.0.1:4173", new Set(["127.0.0.1"])), true);
assert.equal(verifyHost(undefined, new Set(["127.0.0.1"])), false);
assert.equal(verifyOrigin("https://evil.example", new Set(["127.0.0.1"])), false);
`;
const core = workspace("bridge-core", {
  "README.md": "# bridge-core\n",
  "package.json": JSON.stringify({ name: "bridge-core", version: "0.2.0", type: "module" }, null, 2) + "\n",
  "src/auth.ts": authBefore,
  "src/auth.test.ts": testBefore,
  "server/message-queue.ts": "export function drain() {}\n",
});
fs.writeFileSync(path.join(core, "src/auth.ts"), authAfter);
fs.writeFileSync(path.join(core, "src/auth.test.ts"), testAfter);
workspace("mobile-pwa", { "README.md": "# mobile-pwa\n" });
workspace("docs-site", { "README.md": "# docs-site\n" });

// ------------------------------------------------------------------ seed
const node = process.execPath;
const tsxCli = path.join(repo, "node_modules/tsx/dist/cli.mjs");
const baseEnv = {
  HOME: home,
  PATH: `${binDir}:/usr/bin:/bin`,
  TMPDIR: os.tmpdir(),
  LANG: "en_US.UTF-8",
  BRIDGE_DATA_DIR: dataDir,
  BRIDGE_DB_PATH: path.join(dataDir, "bridge.sqlite"),
  BRIDGE_DEFAULT_PROVIDER: "claude",
  BRIDGE_REMOTE: "0",
  BRIDGE_CLI_UPDATE: "0",
  BRIDGE_IDLE_COMPACT: "0",
  BRIDGE_PUSH: "0",
  PORT: String(port),
  // The Chromium that takes the pictures is not an installed app: without this it would not count as the user.
  BRIDGE_TRUST_LOCAL: "1",
  // Local stand-ins (scripts/fake-slack.ts, scripts/fake-telegram.ts, scripts/fake-gemini.ts; Bridge itself refuses any other address) and
  // a made-up Hermes home to import from.
  ...Object.fromEntries(["BRIDGE_SLACK_API_BASE", "BRIDGE_TELEGRAM_API_BASE", "BRIDGE_GEMINI_API_BASE", "HERMES_HOME"].filter((k) => process.env[k]).map((k) => [k, process.env[k]])),
};
const ids = JSON.parse(
  execFileSync(node, [tsxCli, "scripts/demo-seed.ts"], {
    cwd: repo,
    env: { ...baseEnv, DEMO_HOME: home },
    encoding: "utf8",
  })
    .trim()
    .split("\n")
    .pop()
);

// ------------------------------------------------------------------ server
const server = spawn(node, [tsxCli, "server/index.ts"], { cwd: repo, env: baseEnv, stdio: ["ignore", "pipe", "pipe"] });
let serverLog = "";
server.stdout.on("data", (c) => (serverLog += c));
server.stderr.on("data", (c) => (serverLog += c));
const stopServer = () => {
  if (server.exitCode === null) server.kill("SIGTERM");
};
process.on("exit", stopServer);
process.on("SIGINT", () => process.exit(130));

const base = `http://127.0.0.1:${port}`;
for (let i = 0; ; i++) {
  try {
    if ((await fetch(`${base}/api/projects`)).ok) break;
  } catch {
    // not up yet
  }
  if (i > 100 || server.exitCode !== null) throw new Error(`demo server did not start:\n${serverLog}`);
  await new Promise((r) => setTimeout(r, 200));
}
console.log(`demo server on ${base} (data: ${dataDir})`);

if (serveOnly) {
  console.log(JSON.stringify(ids));
  console.log("Ctrl+C to stop");
  await new Promise(() => {});
}

// ------------------------------------------------------------------ capture
function loadPlaywright() {
  const require = createRequire(path.join(repo, "package.json"));
  try {
    return require("playwright-core");
  } catch {
    throw new Error("playwright-core not found: run `npm i --no-save playwright-core`");
  }
}
function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const cache = path.join(os.homedir(), "Library/Caches/ms-playwright");
  const dirs = fs.existsSync(cache) ? fs.readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort() : [];
  for (const d of dirs.reverse()) {
    const p = path.join(cache, d, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
    if (fs.existsSync(p)) return p;
  }
  throw new Error("no Chromium found: set CHROME_PATH");
}

const iso = (minutesFromNow) => new Date(Date.now() + minutesFromNow * 60_000).toISOString();
const limitsFixture = {
  claude: {
    status: "ok",
    fiveHour: { remainingPct: 64, resetsAt: iso(138) },
    weekly: { remainingPct: 81, resetsAt: iso(3 * 24 * 60) },
    fetchedAt: iso(0),
  },
  agy: {
    status: "ok",
    fiveHour: { remainingPct: 92, resetsAt: iso(201) },
    weekly: { remainingPct: 70, resetsAt: iso(5 * 24 * 60) },
    fetchedAt: iso(0),
  },
};
const cliFixture = {
  state: {
    claude: { version: "2.1.400", checkedAt: iso(-40) },
    agy: { version: "1.6.0", checkedAt: iso(-40) },
    lastCheckAt: iso(-40),
    lastError: null,
    events: [],
  },
};

const { chromium } = loadPlaywright();
const browser = await chromium.launch({ executablePath: chromePath(), headless: true });

async function open(viewport, threadId, mobile = false) {
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
    isMobile: mobile,
    hasTouch: mobile,
    colorScheme: "light",
    locale: "en-US",
  });
  await context.addInitScript((id) => {
    localStorage.setItem("bridge.lang", "en");
    localStorage.setItem("bridge-theme", "light");
    localStorage.setItem("bridge-last-thread", id);
  }, threadId);
  await context.route("**/api/usage/limits**", (r) => r.fulfill({ json: limitsFixture }));
  await context.route("**/api/cli-versions", (r) => r.fulfill({ json: cliFixture }));
  const page = await context.newPage();
  await page.goto(base);
  // The app keeps an event stream open, so wait for rendered messages instead of network idle.
  await page.waitForSelector(".user-bubble", { timeout: 20_000 });
  await page.waitForTimeout(1500);
  return { context, page };
}

// Scrolls the transcript so the given text sits near the top (or to the very top with null).
async function scrollTo(page, text) {
  await page.evaluate((needle) => {
    const box = document.querySelector(".messages-scroll");
    if (!box) return;
    if (!needle) {
      box.scrollTop = 0;
      return;
    }
    const el = Array.from(box.querySelectorAll("*")).find((n) => n.children.length === 0 && n.textContent?.includes(needle));
    if (el) box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top - 16;
  }, text);
  await page.waitForTimeout(400);
  // The floating "Latest" button appears whenever the transcript is not at the bottom; keep it out of the shot.
  await page.addStyleTag({ content: ".scroll-bottom-btn { display: none !important; }" });
}

fs.mkdirSync(outDir, { recursive: true });
const shots = (process.env.DEMO_SHOTS || "chat,neon,drawer,bot,mobile").split(",");

if (shots.includes("chat")) {
  const { context, page } = await open({ width: 1440, height: 900 }, ids.lead);
  await scrollTo(page, null);
  await page.screenshot({ path: path.join(outDir, "desktop-chat.png") });
  await context.close();
}

if (shots.includes("neon")) {
  // Neon beside Claude: each question stands next to its answer.
  const { context, page } = await open({ width: 1440, height: 900 }, ids.neon);
  await page.waitForSelector(".pair-head");
  await scrollTo(page, null);
  await page.screenshot({ path: path.join(outDir, "desktop-neon.png") });
  await context.close();
}

if (shots.includes("drawer")) {
  const { context, page } = await open({ width: 1440, height: 900 }, ids.pair);
  await page.getByRole("button", { name: "Right drawer" }).click();
  await page.getByRole("tab", { name: /^Diff$/ }).click();
  await page.waitForTimeout(1200);
  await page.screenshot({ path: path.join(outDir, "desktop-drawer.png") });
  await context.close();
}

if (shots.includes("bot")) {
  // A bot's conversation beside what it keeps: schedule, memory, user info, skills and role.
  const { context, page } = await open({ width: 1440, height: 900 }, ids.bot);
  await page.waitForSelector(".bot-panel");
  await page.screenshot({ path: path.join(outDir, "desktop-bot.png") });
  await context.close();
}

if (shots.includes("mobile")) {
  // The lead session on a phone: the child's report arrives as an outlined bubble with its status on top.
  const { context, page } = await open({ width: 390, height: 844 }, ids.lead, true);
  await scrollTo(page, "Started new session Audit");
  await page.screenshot({ path: path.join(outDir, "mobile-pwa.png") });
  await context.close();
}

await browser.close();
stopServer();

const calls = fs.readFileSync(callLog, "utf8").trim();
const nonVersion = calls.split("\n").filter((l) => l && !/ --version$/.test(l));
console.log(`stub CLI calls: ${calls ? calls.split("\n").length : 0} (non --version: ${nonVersion.length})`);
if (nonVersion.length) console.log(nonVersion.join("\n"));
console.log(`wrote ${shots.join(", ")} to ${path.relative(repo, outDir)}`);
