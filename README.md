# Bridge

[![CI](https://github.com/TAEW00KIM/bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/TAEW00KIM/bridge/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/TAEW00KIM/bridge)](https://github.com/TAEW00KIM/bridge/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.md) | [한국어](README.ko.md)

**A Chat-first macOS desktop app and mobile PWA for orchestrating Claude Code (`claude`), Antigravity (`agy`), and Codex (`codex`) CLIs in one workspace.**

Most multi-agent orchestrators wrap terminal multiplexers (`tmux`), split TTY grids, or Kanban boards. Bridge takes a **Chat-first UI** approach instead: clean multi-step streaming threads, collapsible tool timelines, inline cross-verification (`PASS / REVISE`), sessions that start, message, and report back to each other, one-click permission approvals, and an on-demand right drawer for Git diffs, files, browser preview, and PTY terminal.

Built to replace running multiple heavy desktop agent apps on a 16 GB MacBook while keeping your existing local CLIs, subscriptions, rules, skills, and MCP servers intact.

![Bridge Chat-first Desktop UI](docs/screenshots/desktop-chat.png)

*A lead Claude session starts two child sessions, reads the Codex audit report that comes back, and queues a follow-up for the Gemini session that is still running. The sidebar shows the child under its parent and the plan usage for Claude and Gemini.*

## Why Chat-first UI?

| | Terminal Multiplexer / Kanban Tools | Bridge (Chat-first) |
| --- | --- | --- |
| **Primary surface** | Raw ANSI panes or ticket boards | Clean messaging threads with structured tool cards and diffs |
| **Multi-CLI workflow** | Separate windows or manual copy-paste | Switch or pair `claude`, `agy`, and `codex` inside the same thread |
| **Cross-verification** | Manual review across tabs | Built-in pair mode with automatic `VERDICT: PASS / REVISE` handoffs |
| **Multi-session work** | Separate terminals you check one by one | Sessions start child sessions, queue messages for busy ones, and get completion reports back in the parent thread |
| **Mobile control** | Hard to read raw terminal output on a phone | Native-feeling Tailscale PWA with swipe drawers and tap approvals |
| **Language** | English only | Instant **KO / EN** UI toggle in the top bar (auto-detects browser language) |

## Screenshots

<details open>
<summary><strong>Pair Mode with Live Git Diff Drawer &amp; Mobile PWA</strong></summary>

![Bridge Desktop with Live Git Diff Drawer](docs/screenshots/desktop-drawer.png)

*Pair mode: Claude edits, Codex verifies the diff and returns `PASS`, and the right drawer shows the working tree diff.*

<p align="center">
  <img src="docs/screenshots/mobile-pwa.png" alt="Bridge Mobile PWA" width="320" />
</p>

<p align="center"><em>The lead session on a phone: the sessions it started, and a child report with its status on top.</em></p>

</details>

## Features

- **Chat-first Multi-CLI Workspace**: Drive `claude`, `agy` (persistent ACP daemon), and `codex` from one React + Electron app, with automatic detection of installed CLIs, user-selectable default provider, subagent stream isolation, and automatic recovery for interrupted sessions.
- **Pair Mode and Cross-Verification**: Pair a primary agent with an independent verifier agent (manual `/verify` or automatic handoff on code changes) with explicit `VERDICT: PASS / REVISE` badges, `Auto-revise` vs `Show only` REVISE handling, and per-session test execution toggle.
- **Built-in Bridge MCP Server (`server/mcp-bridge.ts`)**: Exposes full session lifecycle and rich UI tools (`bridge_list_projects`, `bridge_list_sessions`, `bridge_spawn_session`, `bridge_get_session`, `bridge_send_to_session`, `bridge_check_inbox`, `bridge_close_session`, `bridge_render_surface`) so agents can spawn, monitor, and message child sessions, read incoming messages and reports during a long turn, render interactive inline surface cards (tables, checklists, metrics, action buttons), and let a parent close/archive its finished children, plus optional macOS Computer Use tools (`computer_*`).
- **Sessions That Work Together**: When a child session finishes, fails, or stops to ask you something, its parent receives a short report as a new message. Messages sent to a busy session wait in a server-side queue (`queued as #N`) that you can cancel, send right away, or steer into the running turn. Every transcript shows which sessions it started, messaged, or closed, and each line jumps to that session.
- **Diff Review Tour, Review Queue & Worktree Merge-Back**: Review changed files ordered by intent (`core`, `interface`, `ui`, `tests`, `docs`) with collapsible file diffs, inline line comments batched into one follow-up prompt, an integrated Mission Board Review Queue across projects and worktrees, dry-run `git merge-tree` conflict previews, one-click squash or merge-back with cleanup, and APFS CoW `node_modules` hydration for new worktrees.
- **Reliability Guardrails**: Quota-aware automatic provider fallback with configurable order (`claude`, `agy`, `codex`), turn-end decision flagging (scope reductions, workarounds, unverified claims, risky mutations) with one-click fix prompts, a zero-token turn watchdog that alerts on repeated errors or spinning loops, and lightweight post-turn static diagnostics (`tsc`, `go vet`, `ruff`) surfaced in the diff drawer and injected into pair verifiers.
- **On-Demand Right Drawer & Skill Launcher**: Keep the chat focused, and open Git Diff Review Tour, file preview with zoom, embedded browser pane, integrated PTY terminal (`xterm.js`, follows the app theme and highlights pasted text without turning it into a black block), categorized Skill Launcher (custom / plugin / project with one-click run), and right-click file actions (Reveal in Finder, Open in Editor, Copy File, Copy Path) only when needed.
- **Optional macOS Live Activity Companion (`live-activity/`)**: Native SwiftUI companion (`npm run install:live`) for macOS 27.3+ Dynamic Island showing active runs, auto-compaction, approval alerts with one-click allow/deny, Mac CPU/RAM/Disk stats, and provider usage limits, with `bridge://` deep links back to the session.
- **Tailscale-Guarded Mobile PWA**: Automatically detects local Tailscale identity (`whois`-guarded to the Tailscale owner) so you can monitor runs, approve prompts, and steer agents from your phone without installing a separate mobile app. Swipe from the left half of the screen to open the session list; the composer stays above the iOS keyboard.
- **Settings Window**: One window for defaults (provider, model, effort, permissions, pair verification), run limits and compaction, chat and code fonts, theme, panel widths, terminal look, notifications, and advanced options. Shared values are stored on the server and apply without a restart; fonts, theme and layout are kept per device. Works on the phone too.
- **Desktop and Phone Notifications**: Choose which events notify you (done, error, approval, question, child report), for which sessions, and with or without sound. Phones get Web Push from the home-screen app once you turn on the optional HTTPS address (a Tailscale certificate on port 4174) in Settings > Advanced; the existing HTTP address and owner check stay as they are.
- **Usage and Upkeep**: The sidebar shows how much of the 5-hour and weekly plan limits Claude and Gemini (`agy`) have used. Bridge runs `claude update` every 6 hours and swaps idle workers onto the new binary, sessions on the newest Neon or Codex model move to the next version when the CLI lists it (Settings > Models turns this off), and `/compact` really shrinks the context of long sessions.
- **KO / EN Bilingual UI & Smart Composer**: Switch languages anytime from the top bar (`KO / EN`), enjoy smart chat auto-formatting (`1. ` + `Shift+Enter` -> `2. `, `->` -> `→`, Backspace revert), drop Finder files or screenshots anywhere in the window to attach (images, PDFs, spreadsheets and CSV, Word, PowerPoint, HWP and text files) with inline chat thumbnails (tap one for a full-screen viewer), answer agent questions (`AskUserQuestion`, AGY elicitation) from multiple-choice cards, jump across sessions with `Cmd+K`, rewind messages, and use slash commands (`/spawn`, `/verify`, `/clear`, `/compact`, `/handoff`, `/fork`, `/export`).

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
  - `agy` (Antigravity CLI)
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
| `BRIDGE_GROUP_RULES` | Custom project group auto-assignment (`keyword:GroupName,...`) |
| `BRIDGE_NOTIFY_WEBHOOK_URL` | Optional HTTPS webhook for approval and long-task alerts |
| `BRIDGE_NOTIFY_WEBHOOK_TOKEN` | Optional Bearer token for the webhook |
| `BRIDGE_BUNDLE_ID` | Custom macOS bundle identifier for `install:app` and `build:dmg` |
| `BRIDGE_ENABLE_COMPUTER_USE` | Set to `1` to opt in to macOS Computer Use MCP tools (`computer_*`, disabled by default) |

## Security Model

- The local HTTP server binds to `127.0.0.1` (plus your local Tailscale IP when Tailscale is active).
- Requests over Tailscale are verified against the machine's Tailscale owner via `tailscale whois`.
- Directory browsing APIs are confined strictly to `$HOME`.
- Cross-site `POST` requests (`Sec-Fetch-Site: cross-site`) and unknown `Host` headers are rejected with `403`.
- No API keys or secrets are stored in the repository; each CLI uses its own local authentication.

## Development & Tests

```bash
npm run typecheck
npm test
npm run build
```

The README screenshots come from fictional demo data. `node scripts/demo-screenshots.mjs` seeds a throwaway database, starts a sandboxed server on its own port with stub CLIs, and rewrites `docs/screenshots/` (needs `npm run build:web` and `npm i --no-save playwright-core` first).

## License

[MIT](LICENSE)
