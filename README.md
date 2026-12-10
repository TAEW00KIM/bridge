# Bridge

A lightweight, local-first macOS desktop app and mobile PWA that orchestrates **Claude Code (`claude`)**, **Antigravity (`agy`)**, and **Codex (`codex`)** CLIs from a single workspace.

Built to replace running multiple heavy desktop agent apps on a 16 GB MacBook while keeping your existing local CLIs, subscriptions, rules, skills, and MCP servers intact.

> **Platform note:** Built primarily for **macOS** (Apple Silicon / Intel) and shared as-is under the MIT License. The web server and UI run on Node.js 22+, while the packaged `.app` shell and macOS Computer Use MCP helper (`scripts/mac-gui.swift`) are macOS-only.

## Features

- **Multi-CLI Unified Workspace**: Drive `claude`, `agy` (persistent ACP daemon), and `codex` from one React + Electron interface, with live streaming, subagent stream isolation, and automatic recovery for corrupted sessions.
- **Pair Mode and Cross-Verification**: Run a primary agent alongside an independent verifier agent (manual `/verify` or automatic handoff rounds) with explicit `VERDICT: PASS / REVISE` detection.
- **Built-in Bridge MCP Server (`server/mcp-bridge.ts`)**: Exposes session orchestration tools (`bridge_list_projects`, `bridge_list_sessions`, `bridge_spawn_session`, `bridge_get_session`, `bridge_send_to_session`) and optional macOS Computer Use tools (`computer_windows`, `computer_screenshot`, `computer_click`, `computer_type`, `computer_key`, `computer_scroll`, `computer_activate_app`) to running agents.
- **Git Worktree Isolation and Right Drawer Tools**: Per-thread git worktrees, live Diff view, document preview, embedded browser pane, integrated PTY terminal (`xterm.js`), and environment/MCP inspector.
- **Tailscale-Guarded Mobile PWA**: Automatically detects local Tailscale identity (`whois`-guarded to the Tailscale owner) so you can monitor sessions, approve permission prompts, and send instructions from your phone with swipe navigation.
- **Slash Commands and Fuzzy Jump**: Built-in `/spawn`, `/verify`, `/clear`, `/compact`, `/handoff`, `/fork`, `/export`, skill autocomplete, and `Cmd+K` fuzzy palette.

## Architecture

```text
Electron Shell (electron/main.cjs)  <--->  Mobile PWA (over Tailscale whois guard)
                |
        Hono Local Server (server/index.ts, Node 22+ built-in node:sqlite)
                |
        Orchestrator (server/orchestrator.ts)
        ├── Claude Adapter (claude -p stream-json --resume)
        ├── AGY Adapter    (persistent agy acp daemon)
        ├── Codex Adapter  (codex exec)
        └── Bridge MCP     (server/mcp-bridge.ts + mac-gui Swift helper)
```

## Prerequisites

- **macOS** (for `.app` packaging and `mac-gui` helper)
- **Node.js 22+** (uses built-in `node:sqlite`)
- One or more agent CLIs installed and authenticated locally:
  - `claude` (Claude Code CLI)
  - `agy` (Antigravity CLI)
  - `codex` (OpenAI Codex CLI)
- *(Optional)* Tailscale CLI for remote mobile PWA access

## Quick Start

```bash
git clone https://github.com/TAEW00KIM/bridge.git
cd bridge
npm install
```

### Run in Development (Web + Server)

```bash
# Terminal 1: API & WebSocket/SSE server on :4173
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

## Configuration

Bridge works out of the box with zero configuration. Optional environment variables are documented in [`.env.example`](.env.example):

| Variable | Description |
| --- | --- |
| `PORT` | Local server port (default `4173`) |
| `BRIDGE_DB_PATH` | SQLite database file path (default `./.data/bridge.sqlite`) |
| `BRIDGE_EXTRA_SHORTCUTS` | Extra folder shortcuts in the directory picker (`label=/path,label2=~/path`) |
| `BRIDGE_GROUP_RULES` | Custom project group auto-assignment (`keyword:GroupName,...`) |
| `BRIDGE_NOTIFY_WEBHOOK_URL` | Optional HTTPS webhook for approval and long-task alerts |
| `BRIDGE_NOTIFY_WEBHOOK_TOKEN` | Optional Bearer token for the webhook |
| `BRIDGE_BUNDLE_ID` | Custom macOS bundle identifier for `install:app` |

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

## License

[MIT](LICENSE)
