// Periodic CLI update tracking for claude, agy and codex.
// Bridge runs claude only in -p (stream-json) mode, where Claude Code's own auto-updater never runs, so the server
// runs `claude update` on a timer. codex runs per turn (`codex exec`), so `codex update` on the same timer is enough:
// running turns keep the old binary and the next turn starts the new one. agy updates itself; Bridge only records its
// version. When a version changes, warm workers are swapped to the new binary once idle (running turns are never
// interrupted), and short release notes are attached to the event.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CliReleaseNotes } from "./cli-changelog.js";

export type CliTool = "claude" | "agy" | "codex";

export interface CliVersionEvent {
  tool: CliTool;
  from: string | null;
  to: string;
  at: string;
  /** What happened to warm workers / daemon, e.g. "idle 2 replaced, 1 after its turn". */
  workers?: string;
  /** First lines of the official changelog for this change; absent when it could not be read. */
  notes?: CliReleaseNotes;
}

export interface CliVersionState {
  claude: { version: string | null; checkedAt: string | null };
  agy: { version: string | null; checkedAt: string | null };
  codex: { version: string | null; checkedAt: string | null };
  lastCheckAt: string | null;
  lastError: string | null;
  events: CliVersionEvent[];
}

export const MAX_CLI_EVENTS = 20;

export function emptyCliVersionState(): CliVersionState {
  return {
    claude: { version: null, checkedAt: null },
    agy: { version: null, checkedAt: null },
    codex: { version: null, checkedAt: null },
    lastCheckAt: null,
    lastError: null,
    events: [],
  };
}

export function parseCliVersionState(raw: string | null): CliVersionState {
  const base = emptyCliVersionState();
  if (!raw) return base;
  try {
    const parsed = JSON.parse(raw) as Partial<CliVersionState>;
    return {
      claude: { ...base.claude, ...(parsed.claude ?? {}) },
      agy: { ...base.agy, ...(parsed.agy ?? {}) },
      codex: { ...base.codex, ...(parsed.codex ?? {}) },
      lastCheckAt: typeof parsed.lastCheckAt === "string" ? parsed.lastCheckAt : null,
      lastError: typeof parsed.lastError === "string" ? parsed.lastError : null,
      events: Array.isArray(parsed.events) ? parsed.events.slice(-MAX_CLI_EVENTS) : [],
    };
  } catch {
    return base;
  }
}

/** Extract the first semver-looking token ("2.1.346 (Claude Code)" -> "2.1.346"). */
export function parseCliVersion(output: string): string | null {
  const m = output.match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/);
  return m ? m[1] : null;
}

export function resolveClaudeBin(): string {
  const local = path.join(os.homedir(), ".local/bin/claude");
  return process.env.CLAUDE_BIN || (fs.existsSync(local) ? local : "claude");
}

export function resolveAgyBin(): string {
  if (process.env.AGY_BIN) return process.env.AGY_BIN;
  const local = path.join(os.homedir(), ".local/bin/agy");
  return fs.existsSync(local) ? local : "agy";
}

export function resolveCodexBin(): string {
  return process.env.CODEX_BIN || "codex";
}

export interface CliUpdateDeps {
  exec: (bin: string, args: string[], timeoutMs: number) => Promise<{ stdout: string; stderr: string }>;
  claudeBin: string;
  agyBin: string;
  /** Omit to skip codex entirely. */
  codexBin?: string;
  /** Run `claude update` before reading the version (false = record only). */
  runClaudeUpdate: boolean;
  /** Run `codex update` before reading the version (false = record only). */
  runCodexUpdate?: boolean;
  load: () => CliVersionState;
  save: (state: CliVersionState) => void;
  /** Called after a version change; returns a short note on worker replacement. */
  onClaudeChanged: (from: string | null, to: string) => string;
  onAgyChanged: (from: string | null, to: string) => string;
  onCodexChanged?: (from: string | null, to: string) => string;
  /** Release notes for a change; failures are ignored (the event is kept without notes). */
  fetchNotes?: (tool: CliTool, from: string | null, to: string) => Promise<CliReleaseNotes | null>;
  now?: () => Date;
}

async function readVersion(deps: CliUpdateDeps, bin: string): Promise<string | null> {
  try {
    const { stdout, stderr } = await deps.exec(bin, ["--version"], 15_000);
    return parseCliVersion(`${stdout}\n${stderr}`);
  } catch {
    return null;
  }
}

export async function runCliUpdateCheck(deps: CliUpdateDeps): Promise<{ state: CliVersionState; changed: CliVersionEvent[] }> {
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const state = deps.load();
  const changed: CliVersionEvent[] = [];
  const errors: string[] = [];

  const claudeBefore = await readVersion(deps, deps.claudeBin);
  if (deps.runClaudeUpdate) {
    try {
      await deps.exec(deps.claudeBin, ["update"], 180_000);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`claude update 실패: ${msg.split("\n")[0].slice(0, 200)}`);
    }
  }
  const claudeAfter = await readVersion(deps, deps.claudeBin);
  if (claudeAfter) {
    const from = state.claude.version ?? claudeBefore;
    if (from && from !== claudeAfter) {
      changed.push({ tool: "claude", from, to: claudeAfter, at: nowIso, workers: deps.onClaudeChanged(from, claudeAfter) });
    }
    state.claude = { version: claudeAfter, checkedAt: nowIso };
  } else {
    errors.push("claude --version 확인 실패");
  }

  const agyVersion = await readVersion(deps, deps.agyBin);
  if (agyVersion) {
    const from = state.agy.version;
    if (from && from !== agyVersion) {
      changed.push({ tool: "agy", from, to: agyVersion, at: nowIso, workers: deps.onAgyChanged(from, agyVersion) });
    }
    state.agy = { version: agyVersion, checkedAt: nowIso };
  }

  if (deps.codexBin) {
    const codexBefore = await readVersion(deps, deps.codexBin);
    if (codexBefore && deps.runCodexUpdate) {
      try {
        await deps.exec(deps.codexBin, ["update"], 180_000);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`codex update 실패: ${msg.split("\n")[0].slice(0, 200)}`);
      }
    }
    const codexAfter = codexBefore ? await readVersion(deps, deps.codexBin) : null;
    if (codexAfter) {
      const from = state.codex.version ?? codexBefore;
      if (from && from !== codexAfter) {
        changed.push({
          tool: "codex",
          from,
          to: codexAfter,
          at: nowIso,
          workers: deps.onCodexChanged?.(from, codexAfter) ?? "다음 턴부터 새 버전",
        });
      }
      state.codex = { version: codexAfter, checkedAt: nowIso };
    }
  }

  if (deps.fetchNotes) {
    for (const ev of changed) {
      try {
        const notes = await deps.fetchNotes(ev.tool, ev.from, ev.to);
        if (notes) ev.notes = notes;
      } catch {
        // version tracking does not depend on release notes
      }
    }
  }

  state.events = [...state.events, ...changed].slice(-MAX_CLI_EVENTS);
  state.lastCheckAt = nowIso;
  state.lastError = errors.length ? errors.join("; ") : null;
  deps.save(state);
  return { state, changed };
}
