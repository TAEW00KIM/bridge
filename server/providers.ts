import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Provider } from "./types.js";

const execFileAsync = promisify(execFile);

export interface ModelOption {
  id: string;
  label: string;
  desc: string;
}

export interface ProviderInfo {
  id: Provider;
  name: string;
  installed: boolean;
  version: string;
  desc: string;
  models: ModelOption[];
}

const CLAUDE_MODELS: ModelOption[] = [
  { id: "opus", label: "Claude Opus", desc: "Architecture design, complex implementation, and deep debugging" },
  { id: "fable", label: "Claude Fable", desc: "New structure, bugs that resisted two fixes, and hard judgment calls" },
  { id: "sonnet", label: "Claude Sonnet", desc: "Fast coding, subagent delegation, and cross-verification" },
  { id: "haiku", label: "Claude Haiku", desc: "Quick edits and lightweight lookups" },
];

const CODEX_MODELS: ModelOption[] = [
  { id: "gpt-6.1-sol", label: "Codex GPT-6.1 Sol", desc: "Independent code review, bug hunting, and test verification" },
  { id: "gpt-5.4", label: "Codex GPT-5.4", desc: "Reliable general-purpose coding and review" },
  { id: "o3", label: "OpenAI o3", desc: "Complex algorithms and deep reasoning" },
];

const FALLBACK_AGY_MODELS: ModelOption[] = [
  { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", desc: "Core implementation, planning, and edge-case analysis" },
  { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)", desc: "Balanced speed and quality" },
  { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)", desc: "Fast summaries, exploration, and tests" },
  { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", desc: "Deep debugging and complex design" },
  { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)", desc: "Fast responses and writing polish" },
  { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)", desc: "Long-context analysis" },
];

function describeAgyModel(id: string): string {
  if (id.includes("neon-xhigh")) return "Deep debugging and complex design";
  if (id.includes("neon-high")) return "Core implementation, planning, and edge-case analysis";
  if (id.includes("neon-medium")) return "Balanced speed and quality";
  if (id.includes("neon-low")) return "Fast summaries and lightweight exploration";
  if (id.includes("hydrogen")) return "Fast responses and writing polish";
  if (id.includes("carbon")) return "Long-context analysis";
  if (id.includes("orchestrator")) return "Multi-step task orchestration";
  if (id.includes("claude")) return "Claude model via Antigravity";
  return "Antigravity model";
}

async function checkVersion(bin: string, args = ["--version"]): Promise<{ ok: boolean; version: string }> {
  try {
    const { stdout } = await execFileAsync(bin, args, { timeout: 5000 });
    return { ok: true, version: stdout.trim().split("\n")[0] || "installed" };
  } catch {
    return { ok: false, version: "" };
  }
}

let cachedProviders: { at: number; data: ProviderInfo[] } | null = null;

function hasBinOnPathSync(binName: string): boolean {
  if (binName.includes(path.sep)) return fs.existsSync(binName);
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    if (fs.existsSync(path.join(dir, binName))) return true;
  }
  return false;
}

export function detectInstalledProvidersSync(): Provider[] {
  const home = os.homedir();
  const claudeOk = fs.existsSync(path.join(home, ".local/bin/claude")) || hasBinOnPathSync("claude");
  const agyOk = fs.existsSync(path.join(home, ".local/bin/agy")) || hasBinOnPathSync("agy");
  const codexBin = process.env.CODEX_BIN || "codex";
  const codexOk = hasBinOnPathSync(codexBin);
  const installed: Provider[] = [];
  if (claudeOk) installed.push("claude");
  if (agyOk) installed.push("agy");
  if (codexOk) installed.push("codex");
  return installed;
}

export function getDefaultProviderSync(): Provider {
  const envPref = process.env.BRIDGE_DEFAULT_PROVIDER?.trim().toLowerCase();
  if (envPref === "claude" || envPref === "agy" || envPref === "codex") return envPref;
  const installed = detectInstalledProvidersSync();
  return installed[0] ?? "claude";
}

export function getDefaultVerifierSync(primary: Provider): Provider {
  const installed = detectInstalledProvidersSync().filter((p) => p !== primary);
  if (installed.length > 0) return installed[0];
  return primary === "claude" ? "codex" : "claude";
}

export function defaultModelForProvider(p: Provider): string {
  if (p === "claude") return "sonnet";
  if (p === "codex") return "gpt-6.1-sol";
  return "gemini-4-neon-high";
}

export async function getProvidersCatalog(force = false): Promise<ProviderInfo[]> {
  if (!force && cachedProviders && Date.now() - cachedProviders.at < 5 * 60_000) {
    return cachedProviders.data;
  }

  const home = os.homedir();
  const claudeBin = path.join(home, ".local/bin/claude");
  const agyBin = path.join(home, ".local/bin/agy");
  const codexBin = process.env.CODEX_BIN || "codex";

  const [claudeVer, agyVer, codexVer] = await Promise.all([
    fs.existsSync(claudeBin) ? checkVersion(claudeBin) : checkVersion("claude"),
    fs.existsSync(agyBin) ? checkVersion(agyBin) : checkVersion("agy"),
    checkVersion(codexBin),
  ]);

  let agyModels = FALLBACK_AGY_MODELS;
  if (agyVer.ok) {
    try {
      const bin = fs.existsSync(agyBin) ? agyBin : "agy";
      const { stdout } = await execFileAsync(bin, ["models"], { timeout: 8000 });
      const parsed: ModelOption[] = [];
      for (const line of stdout.split("\n")) {
        const m = line.match(/^([a-z0-9._-]+)\t+(.+)$/i);
        if (m) {
          parsed.push({
            id: m[1].trim(),
            label: m[2].trim(),
            desc: describeAgyModel(m[1].trim()),
          });
        }
      }
      if (parsed.length > 0) agyModels = parsed;
    } catch {
      // fallback 유지
    }
  }

  const data: ProviderInfo[] = [
    {
      id: "claude",
      name: "Claude Code",
      installed: claudeVer.ok,
      version: claudeVer.version,
      desc: "Uses your local CLAUDE.md, MEMORY.md, skills, and MCP servers.",
      models: CLAUDE_MODELS,
    },
    {
      id: "agy",
      name: "Antigravity (AGY)",
      installed: agyVer.ok,
      version: agyVer.version,
      desc: "Uses your local ~/.gemini rules, skills, and MCP servers via persistent ACP daemon.",
      models: agyModels,
    },
    {
      id: "codex",
      name: "Codex CLI",
      installed: codexVer.ok,
      version: codexVer.version,
      desc: "Uses your ~/.codex/config.toml for independent review and implementation.",
      models: CODEX_MODELS,
    },
  ];

  cachedProviders = { at: Date.now(), data };
  return data;
}
