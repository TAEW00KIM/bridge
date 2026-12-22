import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { compareVersions, newestByFamily } from "./model-follow.js";
import { getSettings } from "./settings.js";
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
  /** Codex and Antigravity: model new sessions get (newest Sol, newest Neon High), whatever the list order is. */
  defaultModel?: string;
}

const CLAUDE_MODELS: ModelOption[] = [
  { id: "opus", label: "Claude Opus", desc: "Architecture design, complex implementation, and deep debugging" },
  { id: "fable", label: "Claude Fable", desc: "New structure, bugs that resisted two fixes, and hard judgment calls" },
  { id: "sonnet", label: "Claude Sonnet", desc: "Fast coding, subagent delegation, and cross-verification" },
  { id: "haiku", label: "Claude Haiku", desc: "Quick edits and lightweight lookups" },
];

// What each Claude alias resolves to. The CLI reports the real model in its stream-json init event, so the label
// follows CLI updates; these are only the first-run defaults before any session has started.
const CLAUDE_ALIAS_DEFAULTS: Record<string, string> = {
  opus: "claude-opus-5-6",
  fable: "claude-fable-5-2",
  sonnet: "claude-sonnet-5-6",
  haiku: "claude-haiku-5-5",
};
const claudeResolvedModels = new Map<string, string>();

/** "opus" + "claude-opus-5-6[1m]" -> "Claude Opus 5.6"; a dated id like claude-sonnet-4-20250514 -> "Claude Sonnet 4". */
export function formatClaudeModelLabel(alias: string, fullId?: string): string {
  const family = alias.charAt(0).toUpperCase() + alias.slice(1);
  const m = (fullId || "")
    .toLowerCase()
    .replace(/\[.*$/, "")
    .match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-|$)/);
  if (!m || m[1] !== alias) return `Claude ${family}`;
  return `Claude ${family} ${m[2]}${m[3] ? `.${m[3]}` : ""}`;
}

/** Called with the alias a run asked for and the model id the CLI reported for it. */
export function noteClaudeResolvedModel(alias: string, fullId: string): void {
  if (!(alias in CLAUDE_ALIAS_DEFAULTS) || !fullId) return;
  const clean = fullId.replace(/\[.*$/, "").trim();
  if (!clean || claudeResolvedModels.get(alias) === clean) return;
  claudeResolvedModels.set(alias, clean);
  cachedProviders = null; // next catalog read picks up the new label
}

function claudeModels(): ModelOption[] {
  return CLAUDE_MODELS.map((m) => ({
    ...m,
    label: formatClaudeModelLabel(m.id, claudeResolvedModels.get(m.id) ?? CLAUDE_ALIAS_DEFAULTS[m.id]),
  }));
}

// Used when `codex debug models` is unavailable or unparsable.
export const FALLBACK_CODEX_MODELS: ModelOption[] = [
  { id: "gpt-6.1-sol", label: "Codex GPT-6.1 Sol", desc: "Independent code review, bug hunting, and test verification" },
  { id: "gpt-5.4", label: "Codex GPT-5.4", desc: "Reliable general-purpose coding and review" },
  { id: "o3", label: "OpenAI o3", desc: "Complex algorithms and deep reasoning" },
];

export const FALLBACK_AGY_MODELS: ModelOption[] = [
  { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", desc: "Core implementation, planning, and edge-case analysis" },
  { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)", desc: "Balanced speed and quality" },
  { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)", desc: "Fast summaries, exploration, and tests" },
  { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", desc: "Deep debugging and complex design" },
  { id: "gemini-helium-high", label: "Gemini Helium (High)", desc: "Fast, high-efficiency coding and parallel work" },
  { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)", desc: "Long-context analysis" },
];

export function describeAgyModel(id: string): string {
  if (id.includes("neon-xhigh")) return "Deep debugging and complex design";
  if (id.includes("neon-high")) return "Core implementation, planning, and edge-case analysis";
  if (id.includes("neon-medium")) return "Balanced speed and quality";
  if (id.includes("neon-low")) return "Fast summaries and lightweight exploration";
  if (id.includes("helium-xhigh")) return "High-efficiency deep reasoning and bug discovery";
  if (id.includes("helium")) return "Fast, high-efficiency coding and parallel work";
  if (id.includes("hydrogen")) return "Fast responses and writing polish";
  if (id.includes("carbon")) return "Long-context analysis";
  if (id.includes("orchestrator-neon")) return "Neon planner with fast worker orchestration";
  if (id.includes("orchestrator")) return "Carbon planner with fast worker orchestration";
  if (id.includes("claude")) return "Claude model via Antigravity";
  return "Antigravity model";
}

export interface CodexCatalogEntry {
  slug?: unknown;
  display_name?: unknown;
  description?: unknown;
  visibility?: unknown;
  priority?: unknown;
}

/** Parse `codex debug models` JSON: visible ("list") models only, by priority. Empty on any parse problem. */
export function parseCodexModelCatalog(stdout: string): ModelOption[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  const list = (parsed as { models?: unknown })?.models;
  if (!Array.isArray(list)) return [];
  return (list as CodexCatalogEntry[])
    .filter((m) => m && typeof m.slug === "string" && m.slug && m.visibility === "list")
    .map((m, idx) => ({ m, idx, prio: typeof m.priority === "number" ? m.priority : Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => a.prio - b.prio || a.idx - b.idx)
    .map(({ m }) => ({
      id: m.slug as string,
      label: typeof m.display_name === "string" && m.display_name ? m.display_name : (m.slug as string),
      desc: typeof m.description === "string" ? m.description : "",
    }));
}

/** Newest "gpt-<version>-sol" model (6 < 6.1 < 6.2, compared part by part); first model if there is no sol. */
export function pickDefaultCodexModel(models: ModelOption[]): string {
  let best: { id: string; ver: number[] } | null = null;
  for (const m of models) {
    const match = m.id.match(/^gpt-(\d+(?:\.\d+)*)-sol$/);
    if (!match) continue;
    const ver = match[1].split(".").map(Number);
    if (!best || compareVersions(ver, best.ver) > 0) best = { id: m.id, ver };
  }
  return best?.id ?? models[0]?.id ?? FALLBACK_CODEX_MODELS[0].id;
}

// Last codex default seen in the catalog, so sync callers (thread creation, adapter) agree with /api/providers.
let codexDefaultModel = pickDefaultCodexModel(FALLBACK_CODEX_MODELS);

export function getCodexDefaultModel(): string {
  return codexDefaultModel;
}

/** Newest "gemini-<version>-neon-high" model; first model if there is none. */
export function pickDefaultAgyModel(models: ModelOption[]): string {
  return newestByFamily(models)["gemini-neon-high"] ?? models[0]?.id ?? FALLBACK_AGY_MODELS[0].id;
}

let agyDefaultModel = pickDefaultAgyModel(FALLBACK_AGY_MODELS);

export function getAgyDefaultModel(): string {
  return agyDefaultModel;
}

type CatalogListener = (provider: Provider, models: ModelOption[]) => void;
let catalogListener: CatalogListener | null = null;

/** Called with each list a CLI really returned, not with the built-in fallback lists. */
export function setCatalogListener(fn: CatalogListener | null): void {
  catalogListener = fn;
}

function reportCatalog(provider: Provider, models: ModelOption[]): void {
  try {
    catalogListener?.(provider, models);
  } catch (err) {
    console.warn(`[bridge-server] model follow (${provider}): ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function loadCodexModels(codexBin: string): Promise<ModelOption[]> {
  try {
    // The catalog JSON carries long per-model instructions (about 0.9 MB in 0.177.4).
    const { stdout } = await execFileAsync(codexBin, ["debug", "models"], { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 });
    const parsed = parseCodexModelCatalog(stdout);
    if (parsed.length > 0) return parsed;
  } catch {
    // fall back below
  }
  return FALLBACK_CODEX_MODELS;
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
  // The settings default comes from BRIDGE_DEFAULT_PROVIDER until the user picks one
  const pref = getSettings().general.defaultProvider;
  if (pref !== "auto") return pref;
  const installed = detectInstalledProvidersSync();
  return installed[0] ?? "claude";
}

export function getDefaultVerifierSync(primary: Provider): Provider {
  const pref = getSettings().models.verifierProvider;
  if (pref !== "auto" && pref !== primary) return pref;
  const installed = detectInstalledProvidersSync().filter((p) => p !== primary);
  if (installed.length > 0) return installed[0];
  return primary === "claude" ? "codex" : "claude";
}

export function defaultModelForProvider(p: Provider): string {
  const models = getSettings().models;
  if (p === "claude") return models.claude || "sonnet";
  if (p === "codex") return models.codex && models.codex !== "auto" ? models.codex : getCodexDefaultModel();
  return models.agy && models.agy !== "auto" ? models.agy : getAgyDefaultModel();
}

let inflightProvidersRefresh: Promise<ProviderInfo[]> | null = null;

async function refreshProvidersCatalogNow(): Promise<ProviderInfo[]> {
  if (inflightProvidersRefresh) return inflightProvidersRefresh;
  inflightProvidersRefresh = (async () => {
    const home = os.homedir();
    const claudeBin = path.join(home, ".local/bin/claude");
    const agyBin = path.join(home, ".local/bin/agy");
    const codexBin = process.env.CODEX_BIN || "codex";

    const [claudeVer, agyVer, codexVer] = await Promise.all([
      fs.existsSync(claudeBin) ? checkVersion(claudeBin) : checkVersion("claude"),
      fs.existsSync(agyBin) ? checkVersion(agyBin) : checkVersion("agy"),
      checkVersion(codexBin),
    ]);

    const codexModels = codexVer.ok ? await loadCodexModels(codexBin) : FALLBACK_CODEX_MODELS;
    codexDefaultModel = pickDefaultCodexModel(codexModels);
    if (codexModels !== FALLBACK_CODEX_MODELS) reportCatalog("codex", codexModels);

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

    agyDefaultModel = pickDefaultAgyModel(agyModels);
    if (agyModels !== FALLBACK_AGY_MODELS) reportCatalog("agy", agyModels);

    const data: ProviderInfo[] = [
      {
        id: "claude",
        name: "Claude Code",
        installed: claudeVer.ok,
        version: claudeVer.version,
        desc: "Uses your local CLAUDE.md, MEMORY.md, skills, and MCP servers.",
        models: claudeModels(),
      },
      {
        id: "agy",
        name: "Antigravity (AGY)",
        installed: agyVer.ok,
        version: agyVer.version,
        desc: "Uses your local ~/.gemini rules, skills, and MCP servers via persistent ACP daemon.",
        models: agyModels,
        defaultModel: agyDefaultModel,
      },
      {
        id: "codex",
        name: "Codex CLI",
        installed: codexVer.ok,
        version: codexVer.version,
        desc: "Uses your ~/.codex/config.toml for independent review and implementation.",
        models: codexModels,
        defaultModel: codexDefaultModel,
      },
    ];
    cachedProviders = { at: Date.now(), data };
    return data;
  })().finally(() => {
    inflightProvidersRefresh = null;
  });
  return inflightProvidersRefresh;
}

export async function getProvidersCatalog(force = false): Promise<ProviderInfo[]> {
  if (!force && cachedProviders) {
    if (Date.now() - cachedProviders.at >= 5 * 60_000) {
      // Stale-while-revalidate: serve immediately and refresh in background
      void refreshProvidersCatalogNow();
    }
    return cachedProviders.data;
  }
  return refreshProvidersCatalogNow();
}
