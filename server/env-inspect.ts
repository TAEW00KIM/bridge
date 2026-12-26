import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Provider, RuntimeInitMeta } from "./types.js";

export interface RuleFileStatus {
  label: string;
  path: string;
  exists: boolean;
  bytes: number;
}

export interface McpConfigItem {
  name: string;
  scope: "user" | "project" | "agy" | "codex";
  enabled: boolean;
  transport: string;
}

export interface ProjectEnvReport {
  cwd: string;
  claude: {
    rules: RuleFileStatus[];
    memoryDir: string;
    memoryExists: boolean;
    memoryFileCount: number;
    mcpConfigured: McpConfigItem[];
    skillsCount: number;
    runtimeMeta?: RuntimeInitMeta | null;
  };
  agy: {
    rules: RuleFileStatus[];
    mcpConfigured: McpConfigItem[];
    askRuleCount: number;
    skillsCount: number;
    runtimeMeta?: RuntimeInitMeta | null;
  };
  codex: {
    rules: RuleFileStatus[];
    mcpConfigured: McpConfigItem[];
    runtimeMeta?: RuntimeInitMeta | null;
  };
}

export interface LocalClaudeSessionSummary {
  sessionId: string;
  title: string;
  updatedAt: string;
  sizeKB: number;
}

/** A file only some people keep: listed where it exists, not as missing everywhere else. */
const ifThere = (file: RuleFileStatus): RuleFileStatus[] => (file.exists ? [file] : []);

function statFile(label: string, filePath: string): RuleFileStatus {
  try {
    const st = fs.statSync(filePath);
    return { label, path: filePath, exists: st.isFile(), bytes: st.isFile() ? st.size : 0 };
  } catch {
    return { label, path: filePath, exists: false, bytes: 0 };
  }
}

export function toClaudeProjectSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

function countDirEntries(dir: string): number {
  try {
    return fs.readdirSync(dir).filter((f) => !f.startsWith(".")).length;
  } catch {
    return 0;
  }
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function extractMcpKeys(obj: unknown, scope: McpConfigItem["scope"]): McpConfigItem[] {
  if (!obj || typeof obj !== "object") return [];
  const out: McpConfigItem[] = [];
  for (const [name, rawCfg] of Object.entries(obj as Record<string, unknown>)) {
    const cfg = (rawCfg && typeof rawCfg === "object" ? rawCfg : {}) as Record<string, unknown>;
    const disabled = cfg.disabled === true || cfg.enabled === false;
    const transport =
      typeof cfg.url === "string" || typeof cfg.serverUrl === "string"
        ? "http"
        : typeof cfg.command === "string"
          ? "stdio"
          : String(cfg.type || "unknown");
    out.push({ name, scope, enabled: !disabled, transport });
  }
  return out;
}

function extractCodexTomlMcps(tomlPath: string): McpConfigItem[] {
  try {
    const raw = fs.readFileSync(tomlPath, "utf8");
    const matches = [...raw.matchAll(/^\[mcp_servers\.([A-Za-z0-9_-]+)\]/gm)];
    return matches.map((m) => ({
      name: m[1],
      scope: "codex",
      enabled: true,
      transport: "toml",
    }));
  } catch {
    return [];
  }
}

export function inspectProjectEnv(
  cwd: string,
  runtimeMetas?: Partial<Record<"claude" | "agy" | "codex", RuntimeInitMeta>>
): ProjectEnvReport {
  const home = os.homedir();
  const realCwd = fs.existsSync(cwd) ? fs.realpathSync(cwd) : path.resolve(cwd);

  const claudeRules: RuleFileStatus[] = [
    statFile("전역 CLAUDE.md", path.join(home, ".claude/CLAUDE.md")),
    statFile("프로젝트 CLAUDE.md", path.join(realCwd, "CLAUDE.md")),
    statFile("프로젝트 CLAUDE.local.md", path.join(realCwd, "CLAUDE.local.md")),
    ...ifThere(statFile("도구 매뉴얼 tool-ops.md", path.join(home, ".claude/refs/tool-ops.md"))),
  ];

  const slug = toClaudeProjectSlug(realCwd);
  const memoryDir = path.join(home, ".claude/projects", slug, "memory");
  const memoryMd = path.join(memoryDir, "MEMORY.md");
  const memoryExists = fs.existsSync(memoryMd);
  const memoryFileCount = countDirEntries(memoryDir);

  const claudeJson = readJsonSafe(path.join(home, ".claude.json"));
  const claudeMcps: McpConfigItem[] = [...extractMcpKeys(claudeJson?.mcpServers, "user")];
  const projMap = claudeJson?.projects as Record<string, Record<string, unknown>> | undefined;
  if (projMap && projMap[realCwd]?.mcpServers) {
    claudeMcps.push(...extractMcpKeys(projMap[realCwd].mcpServers, "project"));
  }
  const dotMcp = readJsonSafe(path.join(realCwd, ".mcp.json"));
  if (dotMcp?.mcpServers) {
    claudeMcps.push(...extractMcpKeys(dotMcp.mcpServers, "project"));
  }

  const agyRules: RuleFileStatus[] = [
    ...ifThere(statFile("전역 claude-core.md (always_on)", path.join(home, ".gemini/config/plugins/migrated-claude/rules/claude-core.md"))),
    ...ifThere(statFile("전역 writing-and-docs.md", path.join(home, ".gemini/config/plugins/migrated-claude/rules/writing-and-docs.md"))),
    statFile("전역 ~/.gemini/GEMINI.md", path.join(home, ".gemini/GEMINI.md")),
    statFile("프로젝트 GEMINI.md", path.join(realCwd, "GEMINI.md")),
  ];

  const agyMcpJson = readJsonSafe(path.join(home, ".gemini/config/mcp_config.json"));
  const agyMcps = extractMcpKeys(agyMcpJson?.mcpServers, "agy");

  const agySettings = readJsonSafe(path.join(home, ".gemini/antigravity-cli/settings.json"));
  const perms = agySettings?.permissions as { ask?: unknown[] } | undefined;
  const askRuleCount = Array.isArray(perms?.ask) ? perms.ask.length : 0;

  const codexConfigPath = path.join(home, ".codex/config.toml");
  const codexRules: RuleFileStatus[] = [
    statFile("전역 ~/.codex/config.toml", codexConfigPath),
    statFile("프로젝트 AGENTS.md", path.join(realCwd, "AGENTS.md")),
  ];
  const codexMcps = extractCodexTomlMcps(codexConfigPath);

  return {
    cwd: realCwd,
    claude: {
      rules: claudeRules,
      memoryDir,
      memoryExists,
      memoryFileCount,
      mcpConfigured: claudeMcps,
      skillsCount: countDirEntries(path.join(home, ".claude/skills")),
      runtimeMeta: runtimeMetas?.claude ?? null,
    },
    agy: {
      rules: agyRules,
      mcpConfigured: agyMcps,
      askRuleCount,
      skillsCount:
        countDirEntries(path.join(home, ".gemini/config/skills")) +
        countDirEntries(path.join(home, ".gemini/config/plugins/migrated-claude/skills")),
      runtimeMeta: runtimeMetas?.agy ?? null,
    },
    codex: {
      rules: codexRules,
      mcpConfigured: codexMcps,
      runtimeMeta: runtimeMetas?.codex ?? null,
    },
  };
}

export function listLocalClaudeSessions(cwd: string, limit = 15): LocalClaudeSessionSummary[] {
  const home = os.homedir();
  const realCwd = fs.existsSync(cwd) ? fs.realpathSync(cwd) : path.resolve(cwd);
  const dir = path.join(home, ".claude/projects", toClaudeProjectSlug(realCwd));
  if (!fs.existsSync(dir)) return [];

  const entries = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => {
      const full = path.join(dir, f);
      const st = fs.statSync(full);
      return { f, full, mtimeMs: st.mtimeMs, size: st.size };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, limit);

  const results: LocalClaudeSessionSummary[] = [];
  for (const item of entries) {
    const sessionId = item.f.replace(/\.jsonl$/, "");
    let title = sessionId.slice(0, 8);
    try {
      // 앞쪽 48KB만 읽어 첫 사용자 프롬프트를 제목으로 추출
      const fd = fs.openSync(item.full, "r");
      const buf = Buffer.alloc(Math.min(item.size, 48 * 1024));
      fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      const lines = buf.toString("utf8").split("\n");
      for (const line of lines) {
        if (!line.trim().startsWith("{")) continue;
        try {
          const o = JSON.parse(line) as {
            type?: string;
            message?: { role?: string; content?: unknown };
          };
          if (o.type === "user" && o.message?.role === "user") {
            const c = o.message.content;
            let text = "";
            if (typeof c === "string") text = c;
            else if (Array.isArray(c)) {
              const tb = c.find(
                (b): b is { type?: string; text?: string } =>
                  Boolean(b && typeof b === "object" && (b as { type?: string }).type === "text")
              );
              if (tb?.text) text = tb.text;
            }
            const clean = text.replace(/\s+/g, " ").trim();
            if (clean && !clean.startsWith("<")) {
              title = clean.slice(0, 64);
              break;
            }
          }
        } catch {
          // ignore partial trailing line
        }
      }
    } catch {
      // ignore
    }
    results.push({
      sessionId,
      title,
      updatedAt: new Date(item.mtimeMs).toISOString(),
      sizeKB: Math.max(1, Math.round(item.size / 1024)),
    });
  }
  return results;
}

export function listDirectories(dirInput?: string): {
  current: string;
  parent: string | null;
  shortcuts: Array<{ label: string; path: string }>;
  entries: Array<{ name: string; path: string; isGit: boolean }>;
} {
  const home = fs.realpathSync.native(os.homedir());
  const expanded = !dirInput
    ? path.join(home, "Desktop/Projects")
    : dirInput.startsWith("~/")
      ? path.join(home, dirInput.slice(2))
      : path.resolve(dirInput);

  // 보안을 위해 사용자 홈 디렉터리 하위로만 탐색 제한 (심볼릭 링크 탈출 차단)
  let current = home;
  try {
    if (fs.existsSync(expanded) && fs.statSync(expanded).isDirectory()) {
      const realTarget = fs.realpathSync.native(expanded);
      if (realTarget === home || realTarget.startsWith(home + path.sep)) {
        current = realTarget;
      }
    }
  } catch {
    current = home;
  }
  const rawParent = path.dirname(current);
  const parent =
    rawParent !== current && (rawParent === home || rawParent.startsWith(home + path.sep))
      ? rawParent
      : null;

  const extraShortcuts = (process.env.BRIDGE_EXTRA_SHORTCUTS || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const eq = entry.indexOf("=");
      if (eq <= 0) return null;
      const label = entry.slice(0, eq).trim();
      const rawPath = entry.slice(eq + 1).trim();
      const resolved = rawPath.startsWith("~/") ? path.join(home, rawPath.slice(2)) : path.resolve(rawPath);
      return label && (resolved === home || resolved.startsWith(home + path.sep)) ? { label, path: resolved } : null;
    })
    .filter((s): s is { label: string; path: string } => s !== null);

  const shortcuts = [
    { label: "Projects", path: path.join(home, "Desktop/Projects") },
    { label: "Workspace", path: path.join(home, "Workspace") },
    ...extraShortcuts,
    { label: "Desktop", path: path.join(home, "Desktop") },
    { label: "Home", path: home },
  ].filter((s) => fs.existsSync(s.path));

  const entries: Array<{ name: string; path: string; isGit: boolean }> = [];
  try {
    for (const dirent of fs.readdirSync(current, { withFileTypes: true })) {
      if (!dirent.isDirectory() || dirent.name.startsWith(".")) continue;
      const full = path.join(current, dirent.name);
      entries.push({
        name: dirent.name,
        path: full,
        isGit: fs.existsSync(path.join(full, ".git")),
      });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    // ignore permission errors
  }

  return { current, parent, shortcuts, entries };
}

export interface ContextBreakdownSegment {
  key: string;
  label: string;
  tokens: number;
  percent: number;
  color: string;
  estimated?: boolean;
  count?: number;
}

export interface ThreadContextReport {
  provider: Provider;
  model: string;
  contextUsed: number;
  contextSize: number;
  usedPercent: number;
  autocompactPct: number | null;
  autocompactTokens: number | null;
  freeTokens: number;
  segments: ContextBreakdownSegment[];
  deferredMcpCount?: number;
  loadedMcpCount?: number;
  loadedSystemToolCount?: number;
  memoryFileCount?: number;
  lastCompactedAt?: string | null;
  lastCompactPreTokens?: number | null;
  lastCompactPostTokens?: number | null;
  source: "claude_jsonl" | "turn_usage" | "none";
}

interface ParsedClaudeJsonlStats {
  mtimeMs: number;
  size: number;
  contextUsed: number;
  systemPromptTokens: number;
  mcpToolsTokens: number;
  systemToolsTokens: number;
  loadedMcpCount: number;
  deferredMcpCount: number;
  loadedSystemToolCount: number;
  lastCompactedAt: string | null;
  lastCompactPreTokens: number | null;
  lastCompactPostTokens: number | null;
}

const CLAUDE_JSONL_CACHE_MAX = 64;
const claudeJsonlCache = new Map<string, ParsedClaudeJsonlStats>();

function findClaudeSessionFile(cwd: string, sessionId: string | null): string | null {
  if (!sessionId) return null;
  const home = os.homedir();
  const projectsRoot = path.join(home, ".claude", "projects");
  const realCwd = fs.existsSync(cwd) ? fs.realpathSync(cwd) : path.resolve(cwd);
  const direct = path.join(projectsRoot, toClaudeProjectSlug(realCwd), `${sessionId}.jsonl`);
  if (fs.existsSync(direct)) return direct;
  try {
    for (const dirent of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      const candidate = path.join(projectsRoot, dirent.name, `${sessionId}.jsonl`);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    // ignore
  }
  return null;
}

function scanClaudeJsonlWindow(filePath: string, fileSize: number, maxBytes: number) {
  const readWindow = Math.min(fileSize, maxBytes);
  const fd = fs.openSync(filePath, "r");
  let rawText = "";
  try {
    const buf = Buffer.allocUnsafe(readWindow);
    const bytesRead = fs.readSync(fd, buf, 0, readWindow, fileSize - readWindow);
    rawText = buf.toString("utf8", 0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }

  const lines = rawText.split("\n");
  let contextUsed = 0;
  let systemPromptTokens = 0;
  let mcpToolsTokens = 0;
  let systemToolsTokens = 0;
  let loadedMcpCount = 0;
  let deferredMcpCount = 0;
  let loadedSystemToolCount = 0;
  let lastCompactedAt: string | null = null;
  let lastCompactPreTokens: number | null = null;
  let lastCompactPostTokens: number | null = null;
  let foundShape = false;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    if (contextUsed > 0 && foundShape && lastCompactedAt !== null) break;
    // Fast substring pre-filter skips 98%+ of unrelated JSONL lines without JSON.parse overhead
    const maybeUsage = contextUsed === 0 && line.includes('"usage"') && line.includes('"assistant"');
    const maybeShape = !foundShape && line.includes('"api-request-shape"');
    const maybeCompact = lastCompactedAt === null && line.includes('"compact_boundary"');
    if (!maybeUsage && !maybeShape && !maybeCompact) continue;
    try {
      const o = JSON.parse(line) as {
        type?: string;
        subtype?: string;
        timestamp?: string;
        message?: {
          usage?: {
            input_tokens?: number;
            cache_creation_input_tokens?: number;
            cache_read_input_tokens?: number;
          };
        };
        shape?: {
          system?: Array<{ text?: string }>;
          tools?: Array<{ name?: string; defer_loading?: boolean }>;
        };
        compactMetadata?: { preTokens?: number; postTokens?: number };
      };
      if (contextUsed === 0 && o.type === "assistant" && o.message?.usage) {
        const u = o.message.usage;
        const total =
          (u.input_tokens || 0) +
          (u.cache_creation_input_tokens || 0) +
          (u.cache_read_input_tokens || 0);
        if (total > 0) contextUsed = total;
      }
      if (!foundShape && o.type === "api-request-shape" && o.shape) {
        foundShape = true;
        const sysArr = Array.isArray(o.shape.system) ? o.shape.system : [];
        const sysChars = sysArr.reduce((sum, b) => sum + (typeof b?.text === "string" ? b.text.length : 0), 0);
        systemPromptTokens = Math.round(sysChars / 3.5);

        const toolsArr = Array.isArray(o.shape.tools) ? o.shape.tools : [];
        const loadedMcp: unknown[] = [];
        const loadedSys: unknown[] = [];
        for (const t of toolsArr) {
          const isMcp = typeof t?.name === "string" && t.name.startsWith("mcp__");
          if (t?.defer_loading) {
            if (isMcp) deferredMcpCount++;
          } else if (isMcp) {
            loadedMcpCount++;
            loadedMcp.push(t);
          } else {
            loadedSystemToolCount++;
            loadedSys.push(t);
          }
        }
        mcpToolsTokens = Math.round(JSON.stringify(loadedMcp).length / 3.5);
        systemToolsTokens = Math.round(JSON.stringify(loadedSys).length / 3.5);
      }
      if (lastCompactedAt === null && o.type === "system" && o.subtype === "compact_boundary") {
        lastCompactedAt = o.timestamp ?? null;
        lastCompactPreTokens = o.compactMetadata?.preTokens ?? null;
        lastCompactPostTokens = o.compactMetadata?.postTokens ?? null;
      }
    } catch {
      // skip truncated first line
    }
  }

  return {
    contextUsed,
    systemPromptTokens,
    mcpToolsTokens,
    systemToolsTokens,
    loadedMcpCount,
    deferredMcpCount,
    loadedSystemToolCount,
    lastCompactedAt,
    lastCompactPreTokens,
    lastCompactPostTokens,
    foundShape,
  };
}

function parseClaudeSessionJsonl(filePath: string): ParsedClaudeJsonlStats | null {
  try {
    const st = fs.statSync(filePath);
    const cached = claudeJsonlCache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      // Touch for LRU ordering
      claudeJsonlCache.delete(filePath);
      claudeJsonlCache.set(filePath, cached);
      return cached;
    }

    // Read tail 512KB first to avoid allocating 8MB buffers on every refresh; expand only if needed
    const FAST_WINDOW = 512 * 1024;
    const FULL_WINDOW = 8 * 1024 * 1024;
    let scanned = scanClaudeJsonlWindow(filePath, st.size, FAST_WINDOW);
    if (st.size > FAST_WINDOW && (scanned.contextUsed === 0 || !scanned.foundShape)) {
      scanned = scanClaudeJsonlWindow(filePath, st.size, FULL_WINDOW);
    }

    const parsed: ParsedClaudeJsonlStats = {
      mtimeMs: st.mtimeMs,
      size: st.size,
      contextUsed: scanned.contextUsed,
      systemPromptTokens: scanned.systemPromptTokens,
      mcpToolsTokens: scanned.mcpToolsTokens,
      systemToolsTokens: scanned.systemToolsTokens,
      loadedMcpCount: scanned.loadedMcpCount,
      deferredMcpCount: scanned.deferredMcpCount,
      loadedSystemToolCount: scanned.loadedSystemToolCount,
      lastCompactedAt: scanned.lastCompactedAt,
      lastCompactPreTokens: scanned.lastCompactPreTokens,
      lastCompactPostTokens: scanned.lastCompactPostTokens,
    };
    claudeJsonlCache.set(filePath, parsed);
    if (claudeJsonlCache.size > CLAUDE_JSONL_CACHE_MAX) {
      const oldestKey = claudeJsonlCache.keys().next().value;
      if (oldestKey !== undefined) claudeJsonlCache.delete(oldestKey);
    }
    return parsed;
  } catch {
    return null;
  }
}

export function inspectThreadContext(opts: {
  cwd: string;
  provider: Provider;
  model: string;
  sessionId: string | null;
  latestUsage: {
    context_used?: number;
    context_size?: number;
    input_tokens?: number;
    output_tokens?: number;
    cache_read_tokens?: number;
    thinking_tokens?: number;
  } | null;
}): ThreadContextReport {
  const { cwd, provider, model, sessionId, latestUsage } = opts;
  const pct = (n: number, denom: number) => (denom > 0 ? Math.round((n / denom) * 1000) / 10 : 0);

  if (provider === "claude") {
    const contextSize = latestUsage?.context_size || 1_000_000;
    const autocompactPct = 70;
    const autocompactTokens = Math.round((contextSize * autocompactPct) / 100);
    const jsonlPath = findClaudeSessionFile(cwd, sessionId);
    const parsed = jsonlPath ? parseClaudeSessionJsonl(jsonlPath) : null;
    // Prefer JSONL's latest assistant usage (reflects post-compaction drop accurately) when available
    const contextUsed = parsed?.contextUsed || latestUsage?.context_used || 0;

    // Measure memory + rule file sizes on disk
    const home = os.homedir();
    const realCwd = fs.existsSync(cwd) ? fs.realpathSync(cwd) : path.resolve(cwd);
    const memDir = path.join(home, ".claude", "projects", toClaudeProjectSlug(realCwd), "memory");
    let memoryBytes = 0;
    let memoryFileCount = 0;
    for (const p of [
      path.join(home, ".claude", "CLAUDE.md"),
      path.join(realCwd, "CLAUDE.md"),
      path.join(memDir, "MEMORY.md"),
    ]) {
      try {
        if (fs.existsSync(p)) {
          memoryBytes += fs.statSync(p).size;
          memoryFileCount++;
        }
      } catch {
        // ignore
      }
    }
    const memoryTokens = Math.min(contextUsed, Math.round(memoryBytes / 3.2));
    const mcpTokens = parsed ? Math.min(contextUsed, parsed.mcpToolsTokens) : 0;
    const sysToolsTokens = parsed ? Math.min(contextUsed, parsed.systemToolsTokens) : 0;
    const sysPromptTokens = parsed ? Math.min(contextUsed, parsed.systemPromptTokens) : 0;
    const overhead = mcpTokens + sysToolsTokens + memoryTokens + sysPromptTokens;
    const messageTokens = Math.max(0, contextUsed - overhead);
    const freeTokens = Math.max(0, contextSize - contextUsed);

    const segments: ContextBreakdownSegment[] = [];
    if (contextUsed > 0) {
      segments.push({
        key: "messages",
        label: "메시지",
        tokens: messageTokens,
        percent: pct(messageTokens, contextSize),
        color: "#2f7cf6",
      });
      if (mcpTokens > 0) {
        segments.push({
          key: "mcp_tools",
          label: "MCP 도구",
          tokens: mcpTokens,
          percent: pct(mcpTokens, contextSize),
          color: "#e67332",
          estimated: true,
          count: parsed?.loadedMcpCount,
        });
      }
      if (sysToolsTokens > 0) {
        segments.push({
          key: "system_tools",
          label: "시스템 도구",
          tokens: sysToolsTokens,
          percent: pct(sysToolsTokens, contextSize),
          color: "#14a37f",
          estimated: true,
          count: parsed?.loadedSystemToolCount,
        });
      }
      if (memoryTokens > 0) {
        segments.push({
          key: "memory",
          label: "메모리 및 지침",
          tokens: memoryTokens,
          percent: pct(memoryTokens, contextSize),
          color: "#eab308",
          estimated: true,
          count: memoryFileCount,
        });
      }
      if (sysPromptTokens > 0) {
        segments.push({
          key: "system_prompt",
          label: "시스템 프롬프트",
          tokens: sysPromptTokens,
          percent: pct(sysPromptTokens, contextSize),
          color: "#7c7a75",
          estimated: true,
        });
      }
    }
    segments.push({
      key: "free",
      label: "여유 공간",
      tokens: freeTokens,
      percent: pct(freeTokens, contextSize),
      color: "var(--surface-2)",
    });

    return {
      provider,
      model,
      contextUsed,
      contextSize,
      usedPercent: pct(contextUsed, contextSize),
      autocompactPct,
      autocompactTokens,
      freeTokens,
      segments,
      deferredMcpCount: parsed?.deferredMcpCount,
      loadedMcpCount: parsed?.loadedMcpCount,
      loadedSystemToolCount: parsed?.loadedSystemToolCount,
      memoryFileCount,
      lastCompactedAt: parsed?.lastCompactedAt ?? null,
      lastCompactPreTokens: parsed?.lastCompactPreTokens ?? null,
      lastCompactPostTokens: parsed?.lastCompactPostTokens ?? null,
      source: parsed ? "claude_jsonl" : contextUsed > 0 ? "turn_usage" : "none",
    };
  }

  // AGY / Codex: exact API-reported context usage
  const defaultSize = provider === "agy" ? 1_048_576 : 400_000;
  const contextSize = latestUsage?.context_size || defaultSize;
  const contextUsed = latestUsage?.context_used || 0;
  const cacheRead = Math.min(contextUsed, latestUsage?.cache_read_tokens || 0);
  const freshInput = Math.max(0, contextUsed - cacheRead);
  const freeTokens = Math.max(0, contextSize - contextUsed);

  const segments: ContextBreakdownSegment[] = [];
  if (contextUsed > 0) {
    if (cacheRead > 0) {
      segments.push({
        key: "cache_read",
        label: "캐시된 문맥",
        tokens: cacheRead,
        percent: pct(cacheRead, contextSize),
        color: "#6b5ce7",
      });
    }
    if (freshInput > 0) {
      segments.push({
        key: "fresh_input",
        label: "신규 입력",
        tokens: freshInput,
        percent: pct(freshInput, contextSize),
        color: "#2f7cf6",
      });
    }
  }
  segments.push({
    key: "free",
    label: "여유 공간",
    tokens: freeTokens,
    percent: pct(freeTokens, contextSize),
    color: "var(--surface-2)",
  });

  return {
    provider,
    model,
    contextUsed,
    contextSize,
    usedPercent: pct(contextUsed, contextSize),
    autocompactPct: null,
    autocompactTokens: null,
    freeTokens,
    segments,
    source: contextUsed > 0 ? "turn_usage" : "none",
  };
}

export interface ProjectMemoryFileItem {
  name: string;
  path: string;
  size: number;
  updatedAt: string;
}

export interface ProjectWorkspaceDetails {
  memoryDir: string;
  memoryFiles: ProjectMemoryFileItem[];
  claudeMdPath: string;
  claudeMdExists: boolean;
  claudeMdContent: string;
}

export function listProjectWorkspaceDetails(cwd: string): ProjectWorkspaceDetails {
  const home = os.homedir();
  const realCwd = fs.existsSync(cwd) ? fs.realpathSync(cwd) : path.resolve(cwd);
  const memoryDir = path.join(home, ".claude", "projects", toClaudeProjectSlug(realCwd), "memory");
  const memoryFiles: ProjectMemoryFileItem[] = [];
  if (fs.existsSync(memoryDir)) {
    try {
      for (const entry of fs.readdirSync(memoryDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const full = path.join(memoryDir, entry.name);
        const st = fs.statSync(full);
        memoryFiles.push({
          name: entry.name,
          path: full,
          size: st.size,
          updatedAt: new Date(st.mtimeMs).toISOString(),
        });
      }
      memoryFiles.sort((a, b) => {
        if (a.name === "MEMORY.md") return -1;
        if (b.name === "MEMORY.md") return 1;
        return b.updatedAt.localeCompare(a.updatedAt);
      });
    } catch {
      // ignore
    }
  }
  const claudeMdPath = path.join(realCwd, "CLAUDE.md");
  let claudeMdExists = false;
  let claudeMdContent = "";
  try {
    if (fs.existsSync(claudeMdPath) && fs.statSync(claudeMdPath).isFile()) {
      claudeMdExists = true;
      claudeMdContent = fs.readFileSync(claudeMdPath, "utf8").slice(0, 60_000);
    }
  } catch {
    // ignore
  }
  return { memoryDir, memoryFiles, claudeMdPath, claudeMdExists, claudeMdContent };
}

export interface ClaudeCodeImportPreview {
  presets: Array<{
    name: string;
    cwd: string;
    model?: string;
    effort?: string;
    exists: boolean;
    extraFolders: string[];
  }>;
  extraFoldersByCwd: Record<string, string[]>;
  scheduledTasks: Array<{
    id: string;
    displayName: string;
    cronExpression?: string;
    dailyTime: string | null;
    intervalMinutes: number;
    enabled: boolean;
    cwd: string;
    prompt: string;
  }>;
}

function parseCronToBridgeSchedule(cronExpr?: string): {
  dailyTime: string | null;
  intervalMinutes: number;
  exactMatch: boolean;
} {
  if (!cronExpr) return { dailyTime: null, intervalMinutes: 60, exactMatch: false };
  const parts = cronExpr.trim().split(/\s+/);
  if (parts.length === 5) {
    const [minStr, hourStr, dom, mon, dow] = parts;
    const min = Number(minStr);
    const hour = Number(hourStr);
    if (
      Number.isInteger(min) &&
      Number.isInteger(hour) &&
      min >= 0 &&
      min < 60 &&
      hour >= 0 &&
      hour < 24 &&
      dom === "*" &&
      mon === "*" &&
      dow === "*"
    ) {
      return {
        dailyTime: `${String(hour).padStart(2, "0")}:${String(min).padStart(2, "0")}`,
        intervalMinutes: 1440,
        exactMatch: true,
      };
    }
    const step = minStr.match(/^\*\/(\d+)$/);
    if (step && hourStr === "*" && dom === "*" && mon === "*" && dow === "*") {
      return { dailyTime: null, intervalMinutes: Math.max(5, Number(step[1])), exactMatch: true };
    }
    // Preserve time hint for weekday/weekly crons, but mark exactMatch=false so they import disabled
    if (Number.isInteger(min) && Number.isInteger(hour) && min >= 0 && min < 60 && hour >= 0 && hour < 24) {
      return {
        dailyTime: `${String(hour).padStart(2, "0")}:${String(min).padStart(2, "0")}`,
        intervalMinutes: 1440,
        exactMatch: false,
      };
    }
  }
  return { dailyTime: null, intervalMinutes: 60, exactMatch: false };
}

export function discoverClaudeCodeProjects(): ClaudeCodeImportPreview {
  const home = os.homedir();
  const appSupport = path.join(home, "Library", "Application Support", "Claude");
  const extraByCwd = new Map<string, Set<string>>();

  const addExtra = (baseCwd: string, folder: string, isExplicitRepo = false) => {
    if (!baseCwd || !folder) return;
    try {
      const realBase = fs.existsSync(baseCwd) ? fs.realpathSync(baseCwd) : path.resolve(baseCwd);
      const realFolder = fs.existsSync(folder) ? fs.realpathSync(folder) : "";
      if (!realFolder || realFolder === realBase || !fs.statSync(realFolder).isDirectory()) return;
      if (/\/(node_modules|\.claude\/worktrees|Library\/Application Support\/Claude)(\/|$)/.test(realFolder)) {
        return;
      }
      // Skip redundant sub-folders already inside project cwd unless they are separate git repos
      if (realFolder.startsWith(realBase + path.sep)) {
        if (!isExplicitRepo || !fs.existsSync(path.join(realFolder, ".git"))) return;
      }
      if (!extraByCwd.has(realBase)) extraByCwd.set(realBase, new Set());
      extraByCwd.get(realBase)!.add(realFolder);
    } catch {
      // ignore invalid folder
    }
  };

  // 1. Scan Claude Desktop local session metadata for multi-folder workspaces & scheduled tasks
  const sessionsRoot = path.join(appSupport, "claude-code-sessions");
  const scheduledTasks: ClaudeCodeImportPreview["scheduledTasks"] = [];
  const seenSchedIds = new Set<string>();

  const walkSessions = (dir: string, depth = 0) => {
    if (depth > 3 || !fs.existsSync(dir)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walkSessions(full, depth + 1);
      } else if (ent.name === "scheduled-tasks.json") {
        const parsed = readJsonSafe(full) as {
          scheduledTasks?: Array<{
            id?: string;
            displayName?: string;
            cronExpression?: string;
            enabled?: boolean;
            filePath?: string;
            cwd?: string;
          }>;
        } | null;
        for (const task of parsed?.scheduledTasks ?? []) {
          if (!task?.id || !task.displayName || seenSchedIds.has(task.id)) continue;
          seenSchedIds.add(task.id);
          let prompt = "";
          if (task.filePath && fs.existsSync(task.filePath)) {
            try {
              prompt = fs.readFileSync(task.filePath, "utf8").trim().slice(0, 8000);
            } catch {
              // ignore
            }
          }
          if (!prompt) prompt = task.displayName;
          const sched = parseCronToBridgeSchedule(task.cronExpression);
          scheduledTasks.push({
            id: task.id,
            displayName: task.displayName,
            cronExpression: task.cronExpression,
            dailyTime: sched.dailyTime,
            intervalMinutes: sched.intervalMinutes,
            enabled: Boolean(task.enabled && sched.exactMatch),
            cwd: task.cwd || path.join(home, "Desktop"),
            prompt,
          });
        }
      } else if (ent.name.startsWith("local_") && ent.name.endsWith(".json")) {
        const meta = readJsonSafe(full) as {
          cwd?: string;
          shellFolders?: unknown;
          writtenRepositories?: unknown;
        } | null;
        if (!meta?.cwd) continue;
        if (Array.isArray(meta.shellFolders)) {
          for (const f of meta.shellFolders) {
            if (typeof f === "string") addExtra(meta.cwd, f);
          }
        }
        if (Array.isArray(meta.writtenRepositories)) {
          for (const r of meta.writtenRepositories) {
            if (typeof r === "string") addExtra(meta.cwd, r, true);
            else if (r && typeof r === "object" && typeof (r as { path?: unknown }).path === "string") {
              addExtra(meta.cwd, (r as { path: string }).path, true);
            }
          }
        }
      }
    }
  };
  walkSessions(sessionsRoot);

  // 2. Read ccd-session-presets.json
  const presets: ClaudeCodeImportPreview["presets"] = [];
  const seenPresetCwds = new Set<string>();
  const presetsJson = readJsonSafe(path.join(appSupport, "ccd-session-presets.json")) as {
    byAccount?: Record<
      string,
      {
        presets?: Array<{
          name?: string;
          target?: { kind?: string; cwd?: string };
          settings?: { modelId?: string; effort?: string };
        }>;
      }
    >;
  } | null;

  for (const acct of Object.values(presetsJson?.byAccount ?? {})) {
    for (const p of acct?.presets ?? []) {
      const rawCwd = p?.target?.cwd;
      if (!rawCwd) continue;
      const exists = fs.existsSync(rawCwd) && fs.statSync(rawCwd).isDirectory();
      const norm = exists ? fs.realpathSync(rawCwd) : path.resolve(rawCwd);
      if (seenPresetCwds.has(norm)) continue;
      seenPresetCwds.add(norm);
      presets.push({
        name: p.name?.trim() || path.basename(norm),
        cwd: norm,
        model: p.settings?.modelId,
        effort: p.settings?.effort,
        exists,
        extraFolders: Array.from(extraByCwd.get(norm) ?? []).slice(0, 8),
      });
    }
  }

  const extraFoldersByCwd: Record<string, string[]> = {};
  for (const [k, v] of extraByCwd.entries()) {
    extraFoldersByCwd[k] = Array.from(v).slice(0, 8);
  }

  return { presets, extraFoldersByCwd, scheduledTasks };
}

export interface ThreadArtifactItem {
  name: string;
  path: string;
  exists: boolean;
  ext: string;
}

export function collectThreadArtifacts(
  turns: Array<{ response: string; tool_events_json: string }>,
  cwd: string
): ThreadArtifactItem[] {
  const seen = new Set<string>();
  const out: ThreadArtifactItem[] = [];
  const home = os.homedir();
  const realCwd = fs.existsSync(cwd) ? fs.realpathSync(cwd) : path.resolve(cwd);

  const pushPath = (raw: string) => {
    const rawPart = raw.replace(/^file:\/\//, "").split("#")[0];
    let decoded = rawPart;
    try {
      decoded = decodeURIComponent(rawPart);
    } catch {
      // keep raw path if malformed percent-encoding (e.g. 100%/foo)
    }
    const cleaned = decoded.trim();
    if (!cleaned || cleaned.includes("\n")) return;
    const expanded = cleaned.startsWith("~/")
      ? path.join(home, cleaned.slice(2))
      : path.isAbsolute(cleaned)
        ? cleaned
        : path.resolve(realCwd, cleaned);
    if (!expanded.startsWith(home + path.sep) && expanded !== home) return;
    if (seen.has(expanded)) return;
    const exists = fs.existsSync(expanded) && (() => {
      try {
        return fs.statSync(expanded).isFile();
      } catch {
        return false;
      }
    })();
    if (!exists) return;
    seen.add(expanded);
    out.push({
      name: path.basename(expanded),
      path: expanded,
      exists,
      ext: path.extname(expanded).toLowerCase(),
    });
  };

  const fileLinkRe = /file:\/\/([^\s)"'`<>]+)/g;
  for (let i = turns.length - 1; i >= 0 && out.length < 30; i--) {
    const t = turns[i];
    if (t.response) {
      let m: RegExpExecArray | null;
      while ((m = fileLinkRe.exec(t.response)) !== null && out.length < 30) {
        pushPath(m[1]);
      }
    }
    try {
      const tools = JSON.parse(t.tool_events_json || "[]") as Array<{ name?: string; summary?: string; detail?: string }>;
      for (const tool of tools) {
        const n = String(tool.name || "").toLowerCase();
        if (n === "write" || n === "edit" || n === "write_file" || n === "edit_file" || n === "replace_file_content") {
          const sum = String(tool.summary || "");
          const colon = sum.indexOf(": ");
          if (colon > 0) {
            const candidate = sum.slice(colon + 2).trim();
            if (candidate && !candidate.includes(" ")) pushPath(candidate);
          }
        }
      }
    } catch {
      // ignore
    }
  }
  return out;
}

export type SkillSourceKind = "custom" | "plugin" | "project";
export type SkillInvocationKind = "auto" | "manual";

export interface InstalledSkillItem {
  name: string;
  description: string;
  providers: Array<"claude" | "agy">;
  source: SkillSourceKind;
  invocation: SkillInvocationKind;
  path: string;
}

function parseSkillFrontmatter(
  filePath: string,
  fallbackName: string
): { name: string; description: string; invocation: SkillInvocationKind } {
  let name = fallbackName;
  let description = "";
  let invocation: SkillInvocationKind = "auto";
  try {
    const fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(3072);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const head = buf.subarray(0, bytes).toString("utf8");
    const fm = head.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (fm) {
      const yaml = fm[1];
      const nameMatch = yaml.match(/^name\s*:\s*(.+)$/m);
      if (nameMatch) {
        const cleanName = nameMatch[1].trim().replace(/^["']|["']$/g, "");
        if (cleanName) name = cleanName;
      }
      if (/^disable-model-invocation\s*:\s*true\b/im.test(yaml)) {
        invocation = "manual";
      }
      const descMatch = yaml.match(/^description\s*:\s*(.*)$/m);
      if (descMatch) {
        let rawDesc = descMatch[1].trim();
        if (rawDesc === ">" || rawDesc === ">-" || rawDesc === "|" || rawDesc === "|-") {
          const lines = yaml.slice(yaml.indexOf(descMatch[0]) + descMatch[0].length).split(/\r?\n/);
          const collected: string[] = [];
          for (const l of lines) {
            if (!l.trim()) continue;
            if (!/^\s+/.test(l)) break;
            collected.push(l.trim());
          }
          rawDesc = collected.join(" ");
        }
        description = rawDesc.replace(/^["']|["']$/g, "").replace(/\s+/g, " ").trim();
      }
    }
  } catch {
    // ignore unreadable SKILL.md
  }
  if (description.length > 90) {
    description = `${description.slice(0, 87)}...`;
  }
  return { name, description, invocation };
}

export function listInstalledSkills(projectCwd?: string): InstalledSkillItem[] {
  const home = os.homedir();
  const roots: Array<{ dir: string; provider: "claude" | "agy"; source: SkillSourceKind }> = [];
  if (projectCwd) {
    roots.push(
      { dir: path.join(projectCwd, ".claude/skills"), provider: "claude", source: "project" },
      { dir: path.join(projectCwd, ".agents/skills"), provider: "agy", source: "project" }
    );
  }
  roots.push(
    { dir: path.join(home, ".claude/skills"), provider: "claude", source: "custom" },
    { dir: path.join(home, ".gemini/config/skills"), provider: "agy", source: "custom" },
    { dir: path.join(home, ".gemini/config/plugins/migrated-claude/skills"), provider: "agy", source: "plugin" },
    { dir: path.join(home, ".agents/skills"), provider: "agy", source: "plugin" }
  );

  const byKey = new Map<string, InstalledSkillItem>();

  for (const root of roots) {
    if (!fs.existsSync(root.dir)) continue;
    let entries: string[];
    try {
      entries = fs.readdirSync(root.dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.startsWith(".")) continue;
      const skillDir = path.join(root.dir, entry);
      try {
        if (!fs.statSync(skillDir).isDirectory()) continue;
      } catch {
        continue;
      }
      const skillMd = path.join(skillDir, "SKILL.md");
      if (!fs.existsSync(skillMd)) continue;
      const { name, description, invocation } = parseSkillFrontmatter(skillMd, entry);
      const key = name.toLowerCase();
      const existing = byKey.get(key);
      if (existing) {
        if (!existing.providers.includes(root.provider)) {
          existing.providers.push(root.provider);
        }
        if (!existing.description && description) {
          existing.description = description;
        }
        if (invocation === "manual") {
          existing.invocation = "manual";
        }
      } else {
        byKey.set(key, {
          name,
          description: description || `${name} 스킬 실행`,
          providers: [root.provider],
          source: root.source,
          invocation,
          path: skillMd,
        });
      }
    }
  }

  return Array.from(byKey.values()).sort((a, b) => {
    if (a.name.toLowerCase() === "handoff") return -1;
    if (b.name.toLowerCase() === "handoff") return 1;
    return a.name.localeCompare(b.name, "ko");
  });
}
