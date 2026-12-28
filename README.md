# Bridge

[![CI](https://github.com/TAEW00KIM/bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/TAEW00KIM/bridge/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/TAEW00KIM/bridge)](https://github.com/TAEW00KIM/bridge/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.md) | [한국어](README.ko.md)

**A Chat-first macOS desktop app and mobile PWA for orchestrating Claude Code (`claude`), Antigravity (`agy`), and Codex (`codex`) CLIs in one workspace.**

Most multi-agent orchestrators wrap terminal multiplexers (`tmux`), split TTY grids, or Kanban boards. Bridge takes a **Chat-first UI** approach instead: clean multi-step streaming threads, collapsible tool timelines, inline cross-verification (`PASS / REVISE`), sessions that start, message, and report back to each other, one-click permission approvals, and an on-demand right drawer for Git diffs, files, browser preview, and PTY terminal.

Built to replace running multiple heavy desktop agent apps on a 16 GB MacBook while keeping your existing local CLIs, subscriptions, rules, skills, and MCP servers intact.

![Bridge Chat-first Desktop UI](docs/screenshots/desktop-chat.png)

*A lead Claude session starts two child sessions, reads the Codex audit report that comes back, queues a follow-up for the running Gemini session, and closes the finished child once both have reported. The sidebar shows the child under its parent and the plan usage for Claude and Gemini.*

## Why Chat-first UI?

| | Terminal Multiplexer / Kanban Tools | Bridge (Chat-first) |
| --- | --- | --- |
| **Primary surface** | Raw ANSI panes or ticket boards | Clean messaging threads with structured tool cards and diffs |
| **Multi-CLI workflow** | Separate windows or manual copy-paste | Switch or pair `claude`, `agy`, and `codex` inside the same thread |
| **Cross-verification** | Manual review across tabs | Built-in pair mode with automatic `VERDICT: PASS / REVISE` handoffs, or a second model (Neon) beside Claude that it can ask while it works |
| **Multi-session work** | Separate terminals you check one by one | Sessions start child sessions, queue messages for busy ones, and get completion reports back in the parent thread |
| **Mobile control** | Hard to read raw terminal output on a phone | Native-feeling Tailscale PWA with swipe drawers and tap approvals |
| **Language** | English only | Instant **KO / EN** switch in Settings (auto-detects browser language) |

## Screenshots

<details open>
<summary><strong>Neon Beside Claude, Pair Mode with Live Git Diff Drawer &amp; Mobile PWA</strong></summary>

![Neon beside Claude in two columns](docs/screenshots/desktop-neon.png)

*Claude on the left asks Neon (a Gemini model) on the right while it works. Each question appears next to its answer. "To Claude / To Neon" in the message box selects who gets your message.*

![Bridge Desktop with Live Git Diff Drawer](docs/screenshots/desktop-drawer.png)

*Pair mode: Claude edits, Codex verifies the diff and returns `PASS`, and the right drawer shows the working tree diff.*

<p align="center">
  <img src="docs/screenshots/mobile-pwa.png" alt="Bridge Mobile PWA" width="320" />
</p>

<p align="center"><em>The lead session on a phone: the sessions it started, and a child's report folded into one line with its status.</em></p>

![A bot with its notes](docs/screenshots/desktop-bot.png)

*A bot and what it keeps: its schedule, its memory, what it knows about you, and its role. You can edit each of them.*

</details>

## Features

- **Chat-first Multi-CLI Workspace**: Drive `claude`, `agy` (persistent ACP daemon), and `codex` from one React + Electron app, with automatic detection of installed CLIs, user-selectable default provider, subagent stream isolation, and automatic recovery for interrupted sessions.
- **Pair Mode and Cross-Verification**: Pair a primary agent with an independent verifier agent (manual `/verify` or automatic handoff on code changes) with explicit `VERDICT: PASS / REVISE` badges, `Auto-revise` vs `Show only` REVISE handling, and per-session test execution toggle.
- **Neon Beside Claude**: Neon is Google's Gemini 4 Neon model. It runs through the Antigravity CLI (`agy`), so you need both `claude` and a recent `agy` (1.6 or later, `agy update`) installed and signed in ([how to install `agy`](https://antigravity.google/docs/getting-started/?tab=cli)). Press **Bring in Neon** above a Claude session, type `/neon`, or tell Claude to look at something together with Neon, and it opens in a column on the right. Claude can then ask it up to three questions per request while it works and continue with the answers. You can write to either of them while the other works, and Claude hears what you and Neon said with your next message to it. Neon gets the latest part of the conversation and reads files, but it does not edit files, run commands or use your MCP servers. What it reads goes to Google under your own `agy` account. Closing Neon returns to a single column. Bots and the sessions under them cannot use it, and the iPhone app shows such a session in one column.
- **Built-in Bridge MCP Server (`server/mcp-bridge.ts`)**: Exposes full session lifecycle and rich UI tools (`bridge_list_projects`, `bridge_list_sessions`, `bridge_spawn_session`, `bridge_get_session`, `bridge_send_to_session`, `bridge_check_inbox`, `bridge_close_session`, `bridge_render_surface`, and `bridge_open_neon` / `bridge_ask_neon`) so agents can spawn, monitor, and message child sessions, read incoming messages and reports during a long turn, render interactive inline surface cards (tables, checklists, metrics, action buttons), and let a parent close/archive its finished children, plus optional macOS Computer Use tools (`computer_*`).
- **Sessions That Work Together**: When a child session finishes, fails, or stops to ask you something, its parent receives a short report as a new message. Messages sent to a busy session wait in a server-side queue (`queued as #N`) that you can cancel, send right away, or steer into the running turn. Every transcript shows which sessions it started, messaged, or closed, and each line jumps to that session.
- **Bots That Remember**: Give a bot a name, a role, and a project, and it keeps working across conversations. It writes down what it needs next time (its own memory, what every bot should know about you, and skills: steps worth repeating), searches its own past conversations, runs schedules, hands code work to sessions, and gathers everything that waits for you in one side panel. Every change it makes to its notes is listed and can be undone. You can also import a Hermes Agent profile folder: you see what comes in first, the folder is only read, and its schedules arrive switched off.
- **Scheduled Bot Work**: A bot can start on its own at a set time or at a fixed interval, on the weekdays and hours you pick, and only while you are using the Mac or when the project has new commits. Results stay in Bridge or go to your messenger chat with the bot, where you can follow up. A check that finds nothing stays silent, and a job that could not look where it should says so once instead of passing for "all is well". Templates for a day's wrap-up, a weekly report and a morning service check are included.
- **Bots from a Sentence**: Write "every morning at 9, sum up the open issues of this repository" and the name, role, folder, schedule and permission are filled in. You look them over before the bot is made, and its schedule runs only once you turn it on. It starts either with reading only, or with file edits allowed and a question before every command. Needs Claude Code.
- **Bots That Watch**: Bridge itself looks at unfinished sessions (waiting, cut off, left for days), a GitHub repository (failed CI, open pull requests and issues) or a public web page, and wakes the bot only when something is new. The bot needs no tool rights for it, and a check that finds nothing uses no model. For bots that run on Claude; watching a repository also needs a signed-in `gh`. What a schedule finds is sent to your phone however short the run was.
- **Bots to Share**: Your name, team and folders live in a small form apart from the role, so a bot can be saved as a file without them. The file holds the role, the blank form, the schedules and the skills you pick, never memory or conversations. Whoever opens it sees everything first, and its schedules arrive switched off.
- **Sessions Can Ask Bots**: Any session can hand a task to a bot (`bridge_list_bots`, `bridge_ask_bot`). It runs in a conversation of its own with the narrower of both permissions, and the answer comes back by itself.
- **Optional Telegram and Slack Connectors**: Give each bot a Telegram bot of its own, or connect one bot to a Slack app, and get answers, approvals and questions there. Off by default, outgoing connections only (no public address), direct messages only, and only from people you added. Setup for Telegram: [docs/telegram.md](docs/telegram.md) (Korean); Slack is set up step by step in Settings. Both were tested against local stand-ins for the services' APIs, not yet end to end with a real Telegram bot or Slack workspace.
- **Dictation**: The microphone in the message box writes what you say at the caret, on the Mac and on the phone (https address); you still press send. Voice messages to a bot on Telegram work too: the bot first shows what it heard. Uses your own Gemini key (Settings > Voice): recordings of up to 5 minutes go to Google with the names of your projects, sessions and bots, so they come out right. Google is asked not to keep them, and Bridge stores none. Off in Work group sessions until you allow it. Not tried with a real microphone in the app yet.
- **Diff Review Tour, Review Queue & Worktree Merge-Back**: Review changed files ordered by intent (`core`, `interface`, `ui`, `tests`, `docs`) with collapsible file diffs, inline line comments batched into one follow-up prompt, an integrated Mission Board Review Queue across projects and worktrees, dry-run `git merge-tree` conflict previews, one-click squash or merge-back with cleanup, and APFS CoW `node_modules` hydration for new worktrees.
- **Reliability Guardrails**: Quota-aware automatic provider fallback with configurable order (`claude`, `agy`, `codex`), a zero-token turn watchdog that alerts on repeated errors or spinning loops, and lightweight post-turn static diagnostics (`tsc`, `go vet`, `ruff`) surfaced in the diff drawer and injected into pair verifiers.
- **On-Demand Right Drawer & Skill Launcher**: Keep the chat focused, and open Git Diff Review Tour, file preview with zoom, embedded browser pane, integrated PTY terminal (`xterm.js`, follows the app theme and highlights pasted text without turning it into a black block), categorized Skill Launcher (custom / plugin / project with one-click run), and right-click file actions (Reveal in Finder, Open in Editor, Copy File, Copy Path) only when needed.
- **Files Named in an Answer**: Click a path in an answer to preview the file in the side panel, or right-click it to show it in Finder or open it in its default app. Agents often write only the last part of a path (`renders/a.mp4`), so Bridge looks for it in the folders mentioned in the conversation, the session's folder and the folders registered with the project. When several files match, it asks which one; when none match, it shows where it looked. Files outside the registered folders are found only in the window on the Mac itself, not on a phone. Files that would run when opened (scripts, apps, installers, Finder aliases) are not opened from Bridge; open them in an editor or show them in Finder.
- **Optional macOS Live Activity Companion (`live-activity/`)**: Native SwiftUI companion (`npm run install:live`) for macOS 27.3+ Dynamic Island (needs `xcodegen` and your own Apple signing team) showing active runs, auto-compaction, waiting approvals (refuse or stop from there; allowing opens Bridge), Mac CPU/RAM/Disk stats, and provider usage limits, with `bridge://` deep links back to the session.
- **Goes On After an Interruption**: When the app is restarted or replaced, the connection drops or a usage limit hits, a session picks up where it stopped, twice in a row at most. If a command was under way or an approval was open, Bridge asks you first and tells the agent to check what was done. What you stopped stays stopped. `npm run update:app -- --wait --pause` lets running sessions finish their current command and continues them in the new app.
- **Side Questions**: While a session works, `/btw how far are you?` gets a short answer above the message box from the agent that knows the conversation, without stopping the work. Neither the question nor the answer enters the conversation, and it runs no commands. For Claude and Gemini (agy) sessions.
- **More Than One Mac**: The Mac app shows the Bridge of your other Macs over Tailscale, each in its own window, and tells you when one of them waits for an answer. Allowing a request or changing permissions there asks for Touch ID. The other Mac needs its https address turned on (Settings > Advanced). So far this was tested with a simulated second Mac. Details: [docs/devices.md](docs/devices.md), [docs/remote.md](docs/remote.md) (Korean).
- **Tailscale-Guarded Mobile PWA**: Automatically detects local Tailscale identity (`whois`-guarded to the Tailscale owner) so you can monitor runs, approve prompts, and steer agents from your phone without installing a separate mobile app. Swipe from the left half of the screen to open the session list; the composer stays above the iOS keyboard.
- **iPhone App (`ios/`, source only)**: A SwiftUI app with sessions, chat, approvals behind Face ID, bots, schedules, a share sheet and a lock screen activity. It is not on the App Store: you build it with your own Apple developer team. Its push notifications need your own Apple push key and a small relay on a second Mac (`push-relay/`); without them the app works but sends no notifications. The PWA above needs none of this. Design and build notes: [docs/ios-app.md](docs/ios-app.md), [docs/phone-push.md](docs/phone-push.md) (both Korean).
- **Settings Window**: One window for defaults (provider, model, effort, permissions, pair verification), run limits and compaction, chat and code fonts, theme, panel widths, terminal look, notifications, and advanced options. Shared values are stored on the server and apply without a restart; fonts, theme and layout are kept per device. Works on the phone too.
- **Desktop and Phone Notifications**: Choose which events notify you (done, error, approval, question, child report), for which sessions, and with or without sound. Phones get Web Push from the home-screen app once you turn on the optional HTTPS address (a Tailscale certificate on port 4174) in Settings > Advanced; the existing HTTP address and owner check stay as they are. Approvals and questions stay open for 30 minutes (Settings > Runs and compaction), with a reminder 5 minutes before they close and a notice after. An unanswered request never runs, and the agent hears that nobody answered, not that you refused.
- **Usage and Upkeep**: The sidebar shows how much of the 5-hour and weekly plan limits Claude and Gemini (`agy`) have used. Bridge runs `claude update` and `codex update` every 6 hours and swaps idle Claude workers onto the new binary (Settings > Advanced), sessions on the newest Gemini (`agy`) or Codex model move to the next version when the CLI lists it (Settings > Models turns this off), and `/compact` really shrinks the context of long sessions.
- **KO / EN Bilingual UI & Smart Composer**: Switch languages anytime in Settings (`KO / EN`; the Mac's menus and dialogs and many error messages are still Korean only), enjoy smart chat auto-formatting (`1. ` + `Shift+Enter` -> `2. `, `->` -> `→`, Backspace revert), drop Finder files or screenshots anywhere in the window to attach (images, PDFs, spreadsheets and CSV, Word, PowerPoint, HWP and text files) with inline chat thumbnails (tap one for a full-screen viewer), answer agent questions (`AskUserQuestion`, AGY elicitation) from multiple-choice cards, jump across sessions with `Cmd+K`, rewind messages, and use slash commands (`/spawn`, `/verify`, `/neon`, `/clear`, `/compact`, `/fork`, `/export`).

## Architecture

```text
Electron Desktop Shell (electron/main.cjs)  <--->  Mobile PWA (Tailscale whois guard)
                      |
        Hono Local Server (server/index.ts, Node 22+ built-in node:sqlite)
                      |
        Orchestrator (server/orchestrator.ts)
        ├── Claude Adapter (claude -p stream-json --resume)
        ├── AGY Adapter    (persistent agy acp daemon)
        ├── Codex Adapter  (codex exec)
        └── Bridge MCP     (server/mcp-bridge.ts + optional mac-gui Swift helper)
```

## Prerequisites

- **Node.js 22+** (uses built-in `node:sqlite`)
- **macOS** recommended for `/Applications/Bridge.app` packaging and optional macOS Computer Use MCP (`scripts/mac-gui.swift`)
- *(Optional)* **Xcode Command Line Tools (`swiftc`)** for the macOS Computer Use helper (automatically skipped during build if unavailable)
- One or more agent CLIs installed and authenticated locally (Bridge auto-detects installed CLIs and lets you pick the default provider in the UI):
  - `claude` (Claude Code CLI)
  - `agy` (Antigravity CLI, for Gemini models; Neon beside Claude needs both `claude` and `agy`)
  - `codex` (OpenAI Codex CLI)
- *(Optional)* Tailscale CLI for remote mobile PWA access

## Quick Start

### Download macOS App (Recommended)

Download the signed and Apple-notarized `.dmg` for Apple Silicon from [GitHub Releases](https://github.com/TAEW00KIM/bridge/releases/latest), drag **Bridge** to Applications, and launch. No separate Node.js installation is required (runs on the embedded runtime, storing data in `~/Library/Application Support/Bridge/data`).

From v0.6.0 the app updates itself: it checks GitHub Releases at launch and every 6 hours, downloads the new version in the background, and offers a restart once no session or background task is running. If you skip the restart, the update applies the next time Bridge opens. Settings > Advanced > Bridge updates has Check now and an auto-check switch. Versions up to v0.5.0 have no updater, so install v0.6.0 by hand once.

### Run from Source

```bash
git clone https://github.com/TAEW00KIM/bridge.git
cd bridge
npm install
```

### Run in Development (Web + Server)

```bash
# Terminal 1: API & SSE server on :4173
npm run dev:server

# Terminal 2: Vite frontend
npm run dev:web
```

### Run as Electron Desktop App

```bash
npm run build
npm run app
```

### Install as `/Applications/Bridge.app` (macOS)

```bash
npm run install:app
```

To rebuild and safely swap the installed app only when no sessions are running:

```bash
npm run update:app
```

### Build a Standalone Signed & Notarized macOS `.dmg`

Standalone builds bundle the web UI, server, and Electron's embedded Node.js runtime (`ELECTRON_RUN_AS_NODE=1`) with data stored under `~/Library/Application Support/Bridge/data`:

```bash
# Local un-notarized standalone DMG test
node scripts/build-dmg.mjs --ad-hoc

# Signed with Developer ID Application + Apple notarization + stapling
BRIDGE_NOTARY_KEY=/path/to/AuthKey.p8 BRIDGE_NOTARY_KEY_ID=<ID> BRIDGE_NOTARY_ISSUER=<UUID> npm run release:dmg
```

Besides the `.dmg`, `release/` gets `Bridge-<version>-darwin-arm64.zip` and `releases-darwin-arm64.json`. Upload all three to the GitHub release tagged `v<version>`: installed apps read the JSON from `releases/latest/download/` and fetch the zip from the tagged release. The version must be plain `x.y.z`.

## Configuration

Bridge works out of the box with zero configuration. Optional environment variables are documented in [`.env.example`](.env.example):

| Variable | Description |
| --- | --- |
| `PORT` | Local server port (default `4173`) |
| `BRIDGE_DB_PATH` | SQLite database file path (default `./.data/bridge.sqlite`) |
| `BRIDGE_DEFAULT_PROVIDER` | Default CLI provider (`claude`, `agy`, or `codex`; auto-detects installed CLI if unset) |
| `BRIDGE_EXTRA_SHORTCUTS` | Extra folder shortcuts in the directory picker (`label=/path,label2=~/path`) |
| `BRIDGE_GROUP_RULES` | Custom project group auto-assignment (`keyword:GroupName,...`). Group names are `Main`, `회사` (Work), `개발` (Dev), `학교` (School) and `생활` (Personal) |
| `BRIDGE_NOTIFY_WEBHOOK_URL` | Optional HTTPS webhook for approval and long-task alerts |
| `BRIDGE_NOTIFY_WEBHOOK_TOKEN` | Optional Bearer token for the webhook |
| `BRIDGE_BUNDLE_ID` | Custom macOS bundle identifier for `install:app` and `build:dmg` |
| `BRIDGE_ENABLE_COMPUTER_USE` | Set to `1` to opt in to macOS Computer Use MCP tools (`computer_*`, disabled by default) |

## Security Model

- The local HTTP server binds to `127.0.0.1` (plus your local Tailscale IP when Tailscale is active).
- When the Bridge app runs the server, only its window, your phone and registered devices change anything. Another browser on the same Mac can look, but not approve, send or change settings. On a server started from source without the app, an installed browser such as Safari or Chrome can do all of that, except allow and remove devices.
- Requests over Tailscale are verified against the machine's Tailscale owner via `tailscale whois`, and the device has to be registered: it shows a number, and you allow the same number in Bridge on the Mac. Settings > Devices lists the devices and removes them. iPhones that were online in your tailnet in the 30 days before the update stay connected. Details: [docs/devices.md](docs/devices.md). To keep Bridge running on a Mac without a window: [docs/remote.md](docs/remote.md) (Korean).
- Directory browsing APIs are confined strictly to `$HOME`.
- Neon beside Claude and Gemini as a verifier only read: requests to write files or run commands are refused, and they start without your MCP servers. They can read any file your user account can read, without asking.
- Cross-site `POST` requests (`Sec-Fetch-Site: cross-site`) and unknown `Host` headers are rejected with `403`.
- No API keys or secrets are stored in the repository; each CLI uses its own local authentication.
- **Text that tries to give orders (prompt injection)**: Bridge assumes a model can be talked into things by a web page, a file, a forwarded message or another session's report, and limits what that can lead to.
  - On macOS the server asks the system which program is calling. Scripts and commands an agent runs, also ones it detaches, are refused when they try to approve requests, change settings, permissions, bots or schedules, or speak for the user or for another session. The name, memory and results of a bot that does Work group work are shown only to sessions that do such work too.
  - A bot reaches only its own conversations and the sessions under them, and work it hands on never gets more rights than the bot has. Other sessions may ask a bot, but bots do not call each other.
  - Once a bot's conversation has read outside text, what it wants to keep in its notes and skills waits for you in the bot panel. Skills and the shared user info also wait after it has read local files; its own memory does not.
  - Pictures from the web in answers are shown as links and load only when you open them.
  - What this does not stop: an agent you let run any command can edit Bridge's files on disk, or start an installed app and act through it. Gemini sessions share one process, so one of them can pass itself off as another. `BRIDGE_TRUST_LOCAL=1` turns the caller check off (for browsers that are not installed apps).
- Connectors (Telegram, Slack) are off by default and only open outgoing connections. Each Telegram connection has its own list of people, joined by a one-time link. Only people on the list are answered, button presses are checked again, tokens are never sent back to the browser, text that looks like a credential is masked, and work done in the Work project group stays out unless you allow it. What you write and what the bot answers is stored by that service.

## Development & Tests

```bash
npm run typecheck
npm test
npm run build
```

The README screenshots come from fictional demo data. `node scripts/demo-screenshots.mjs` seeds a throwaway database, starts a sandboxed server on its own port with stub CLIs, and rewrites `docs/screenshots/` (needs `npm run build:web` and `npm i --no-save playwright-core` first).

## License

[MIT](LICENSE)
