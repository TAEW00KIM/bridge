import type { ClaudePermMode, EffortLevel, Provider, ThreadMode } from "./types.js";

/**
 * Server-wide settings shared by every device. Environment variables only supply the first defaults;
 * anything the user changes in the settings window is stored in app_settings under "app" and wins.
 */

export type BusySendMode = "steer" | "queue" | "interrupt";
export type CliUpdateMode = "on" | "record" | "off";
export type PushEvent = "done" | "error" | "permission" | "question" | "childReport";

/** Rules every outside chat service follows (server/connectors). */
export interface ConnectorSettings {
  /** Ids of the people who may ask. Empty means nobody. */
  allowedUsers: string[];
  /** The bot that answers. */
  botId: string;
  /** Let work in 회사 group projects go out to the service. */
  allowCompany: boolean;
  /** Permission mode of conversations started there. Claude only. */
  claudePermMode: ClaudePermMode;
}

export interface OtherMac {
  name: string;
  /** https://<mac>.<tailnet>.ts.net:<port> */
  url: string;
}

export interface AppSettings {
  general: {
    defaultProvider: Provider | "auto";
    newSessionMode: ThreadMode;
    busySendMode: BusySendMode;
    worktreeByDefault: boolean;
    concurrentRunLimit: number;
  };
  models: {
    claude: string;
    agy: string;
    /** "auto" = newest Sol from the Codex CLI catalog */
    codex: string;
    /** Sessions on the newest model of a family move to the next version when a CLI lists it */
    followNewModels: boolean;
    primaryEffort: EffortLevel;
    verifierEffort: EffortLevel;
    claudePermMode: ClaudePermMode;
    verifierProvider: Provider | "auto";
    autoVerify: boolean;
    allowTests: boolean;
    verifyRecipient: "agent" | "user";
    autoFallback: boolean;
    fallbackOrder: Provider[];
  };
  runs: {
    turnTimeoutMinutes: number;
    /** How long an approval or question stays open. Not counted in turnTimeoutMinutes. */
    askWaitMinutes: number;
    /** Runs cut off by a restart, a lost connection or a limit go on by themselves when that is safe (resume.ts). */
    autoResume: boolean;
    warmClaudeWorkers: number;
    warmWorkerIdleMinutes: number;
  };
  terminal: {
    maxSessions: number;
    idleMinutes: number;
  };
  notify: {
    events: Record<PushEvent, boolean>;
    /** Completion pushes only for runs that took at least this long */
    doneMinSeconds: number;
    webPush: boolean;
    webhookUrl: string;
    webhookToken: string;
    sshHost: string;
    sshEndpoint: string;
    sshTokenPath: string;
  };
  slack: ConnectorSettings & {
    enabled: boolean;
    /** xoxb-, acts as the bot user */
    botToken: string;
    /** xapp- with connections:write, opens the socket */
    appToken: string;
  };
  /** Speech to text (server/voice.ts). */
  voice: {
    geminiKey: string;
    /** Let recordings made in sessions with company work go to Google. */
    workSessions: boolean;
  };
  /** Which Mac this is and which others there are, to go from one Bridge to the next (docs/devices.md). */
  macs: {
    /** What the user calls this Mac. "" = just Bridge. */
    name: string;
    others: OtherMac[];
  };
  advanced: {
    cliUpdateMode: CliUpdateMode;
    cliUpdateHours: number;
    usagePollMinutes: number;
    uploadMaxMB: number;
    previewMaxMB: number;
    remoteAccess: boolean;
    /** https://<machine>.<tailnet>.ts.net:<port+1> for phone push. Off until the user turns it on, because
     *  issuing the certificate publishes the machine name in Certificate Transparency logs. */
    phoneHttps: boolean;
    computerUse: boolean;
    browserPresets: string[];
  };
}

type DeepPartial<T> = { [K in keyof T]?: T[K] extends Array<unknown> ? T[K] : T[K] extends object ? DeepPartial<T[K]> : T[K] };
export type AppSettingsPatch = DeepPartial<AppSettings>;

export interface SettingsStore {
  getSetting(key: string): string | null;
  setSetting(key: string, value: string): void;
}

const STORE_KEY = "app";
const PROVIDERS: Provider[] = ["claude", "agy", "codex"];
const EFFORTS: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];
export const PERM_MODES: ClaudePermMode[] = ["acceptEdits", "auto", "plan", "dontAsk", "bypassPermissions"];

const envNum = (name: string, fallback: number, min = -Infinity): number => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min && process.env[name]?.trim() ? n : fallback;
};
const envStr = (name: string) => process.env[name]?.trim() || "";

/** Defaults, with the old environment variables as the first value when they are set. */
export function settingsDefaults(): AppSettings {
  const envProvider = envStr("BRIDGE_DEFAULT_PROVIDER").toLowerCase();
  const cli = envStr("BRIDGE_CLI_UPDATE") || "1";
  return {
    general: {
      defaultProvider: (PROVIDERS as string[]).includes(envProvider) ? (envProvider as Provider) : "auto",
      newSessionMode: "pair",
      busySendMode: "steer",
      worktreeByDefault: false,
      concurrentRunLimit: 5,
    },
    models: {
      // Work sessions default to Opus (sessions opened from a new project or the Go palette used catalog[0])
      claude: "opus",
      agy: "auto",
      codex: "auto",
      followNewModels: true,
      primaryEffort: "medium",
      verifierEffort: "medium",
      claudePermMode: "auto",
      verifierProvider: "auto",
      autoVerify: false,
      allowTests: true,
      verifyRecipient: "agent",
      autoFallback: true,
      fallbackOrder: ["claude", "agy", "codex"],
    },
    runs: {
      turnTimeoutMinutes: Math.max(10, envNum("BRIDGE_TURN_TIMEOUT_MINUTES", 180)),
      askWaitMinutes: 30,
      autoResume: true,
      warmClaudeWorkers: 4,
      warmWorkerIdleMinutes: 20,
    },
    terminal: {
      maxSessions: 8,
      idleMinutes: 30,
    },
    notify: {
      events: { done: true, error: true, permission: true, question: true, childReport: false },
      doneMinSeconds: 90,
      webPush: process.env.BRIDGE_PUSH !== "0",
      webhookUrl: envStr("BRIDGE_NOTIFY_WEBHOOK_URL"),
      webhookToken: envStr("BRIDGE_NOTIFY_WEBHOOK_TOKEN"),
      sshHost: envStr("BRIDGE_NOTIFY_SSH_HOST"),
      sshEndpoint: envStr("BRIDGE_NOTIFY_SSH_ENDPOINT") || "https://127.0.0.1:3000/internal/notify",
      sshTokenPath: envStr("BRIDGE_NOTIFY_SSH_TOKEN_PATH"),
    },
    slack: {
      enabled: false,
      botToken: "",
      appToken: "",
      allowedUsers: [],
      botId: "",
      allowCompany: false,
      // Commands ask first, with buttons. "auto" would run them without asking anyone.
      claudePermMode: "acceptEdits",
    },
    voice: { geminiKey: "", workSessions: false },
    macs: { name: "", others: [] },
    advanced: {
      cliUpdateMode: cli === "0" ? "off" : cli === "record" ? "record" : "on",
      cliUpdateHours: Math.max(1, envNum("BRIDGE_CLI_UPDATE_HOURS", 6, 1)),
      usagePollMinutes: 3,
      uploadMaxMB: 25,
      previewMaxMB: 30,
      remoteAccess: process.env.BRIDGE_REMOTE !== "0",
      phoneHttps: process.env.BRIDGE_PHONE_HTTPS === "1",
      computerUse: process.env.BRIDGE_ENABLE_COMPUTER_USE === "1",
      browserPresets: ["http://localhost:3000", "http://localhost:5173", "http://localhost:8080", "http://localhost:4000"],
    },
  };
}

/** Google has changed the look of its keys before, so only what no key contains is refused. */
const GEMINI_KEY = /^[A-Za-z0-9._-]{20,300}$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

function num(v: unknown, min: number, max: number, step = 1): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  const rounded = step >= 1 ? Math.round(v) : Math.round(v / step) * step;
  return clamp(rounded, min, max);
}
function oneOf<T extends string>(v: unknown, list: readonly T[]): T | undefined {
  return typeof v === "string" && (list as readonly string[]).includes(v) ? (v as T) : undefined;
}
function bool(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}
function str(v: unknown, max = 500): string | undefined {
  return typeof v === "string" ? v.trim().slice(0, max) : undefined;
}
function modelId(v: unknown): string | undefined {
  return typeof v === "string" && /^[A-Za-z0-9._:\-[\]]{1,80}$/.test(v.trim()) ? v.trim() : undefined;
}

/** Https on the tailnet only: the app and the phone send their key there. The port is written out. */
export function macUrl(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const m = v.trim().toLowerCase().match(/^(?:https:\/\/)?([a-z0-9-]+(?:\.[a-z0-9-]+)+\.ts\.net)(?::(\d{1,5}))?\/?$/);
  const port = Number(m?.[2] ?? 4174);
  // 443: Bridge never listens there, and browsers leave it out when they write the address.
  if (!m || port < 1 || port > 65535 || port === 443) return null;
  return `https://${m[1]}:${port}`;
}
/** One line without control characters. */
const macName = (v: unknown): string | undefined => str(typeof v === "string" ? v.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ") : v, 24);

/** Keep only known keys with valid values. Unknown or invalid values are dropped, never thrown. */
export function sanitizePatch(raw: unknown): AppSettingsPatch {
  const out: AppSettingsPatch = {};
  if (!isObj(raw)) return out;
  const put = <S extends keyof AppSettings>(section: S, key: keyof AppSettings[S], value: unknown) => {
    if (value === undefined) return;
    const target = ((out[section] as Record<string, unknown> | undefined) ?? {}) as Record<string, unknown>;
    target[key as string] = value;
    (out as Record<string, unknown>)[section] = target;
  };
  const g = isObj(raw.general) ? raw.general : {};
  put("general", "defaultProvider", oneOf(g.defaultProvider, [...PROVIDERS, "auto"] as const));
  put("general", "newSessionMode", oneOf(g.newSessionMode, ["single", "pair"] as const));
  put("general", "busySendMode", oneOf(g.busySendMode, ["steer", "queue", "interrupt"] as const));
  put("general", "worktreeByDefault", bool(g.worktreeByDefault));
  put("general", "concurrentRunLimit", num(g.concurrentRunLimit, 1, 20));

  const m = isObj(raw.models) ? raw.models : {};
  put("models", "claude", modelId(m.claude));
  put("models", "agy", modelId(m.agy));
  put("models", "codex", modelId(m.codex));
  put("models", "followNewModels", bool(m.followNewModels));
  put("models", "primaryEffort", oneOf(m.primaryEffort, EFFORTS));
  put("models", "verifierEffort", oneOf(m.verifierEffort, EFFORTS));
  put("models", "claudePermMode", oneOf(m.claudePermMode, PERM_MODES));
  put("models", "verifierProvider", oneOf(m.verifierProvider, [...PROVIDERS, "auto"] as const));
  put("models", "autoVerify", bool(m.autoVerify));
  put("models", "allowTests", bool(m.allowTests));
  put("models", "verifyRecipient", oneOf(m.verifyRecipient, ["agent", "user"] as const));
  put("models", "autoFallback", bool(m.autoFallback));
  if (Array.isArray(m.fallbackOrder)) {
    const dedup = Array.from(
      new Set(m.fallbackOrder.filter((p): p is Provider => typeof p === "string" && (PROVIDERS as string[]).includes(p)))
    );
    if (dedup.length > 0) put("models", "fallbackOrder", dedup);
  }

  const r = isObj(raw.runs) ? raw.runs : {};
  put("runs", "turnTimeoutMinutes", num(r.turnTimeoutMinutes, 10, 1440));
  put("runs", "askWaitMinutes", num(r.askWaitMinutes, 5, 120));
  put("runs", "autoResume", bool(r.autoResume));
  put("runs", "warmClaudeWorkers", num(r.warmClaudeWorkers, 0, 8));
  put("runs", "warmWorkerIdleMinutes", num(r.warmWorkerIdleMinutes, 1, 240));

  const t = isObj(raw.terminal) ? raw.terminal : {};
  put("terminal", "maxSessions", num(t.maxSessions, 1, 32));
  put("terminal", "idleMinutes", num(t.idleMinutes, 5, 1440));

  const n = isObj(raw.notify) ? raw.notify : {};
  if (isObj(n.events)) {
    const ev: Partial<Record<PushEvent, boolean>> = {};
    for (const k of ["done", "error", "permission", "question", "childReport"] as const) {
      const b = bool(n.events[k]);
      if (b !== undefined) ev[k] = b;
    }
    if (Object.keys(ev).length > 0) put("notify", "events", ev);
  }
  put("notify", "doneMinSeconds", num(n.doneMinSeconds, 0, 3600));
  put("notify", "webPush", bool(n.webPush));
  const url = str(n.webhookUrl, 1000);
  if (url !== undefined && (url === "" || /^https?:\/\//i.test(url))) put("notify", "webhookUrl", url);
  put("notify", "webhookToken", str(n.webhookToken, 1000));
  const host = str(n.sshHost, 200);
  if (host !== undefined && /^[A-Za-z0-9@._:\-]*$/.test(host)) put("notify", "sshHost", host);
  const ep = str(n.sshEndpoint, 1000);
  if (ep !== undefined && (ep === "" || /^https?:\/\//i.test(ep))) put("notify", "sshEndpoint", ep);
  put("notify", "sshTokenPath", str(n.sshTokenPath, 500));

  const sl = isObj(raw.slack) ? raw.slack : {};
  put("slack", "enabled", bool(sl.enabled));
  for (const [key, shape] of [["botToken", /^xoxb-[A-Za-z0-9-]{8,300}$/], ["appToken", /^xapp-[A-Za-z0-9-]{8,300}$/]] as const) {
    const token = str(sl[key], 400);
    if (token !== undefined && (token === "" || shape.test(token))) put("slack", key, token);
  }
  if (Array.isArray(sl.allowedUsers)) {
    const ids = sl.allowedUsers.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter((x) => /^[UW][A-Z0-9]{5,20}$/.test(x));
    put("slack", "allowedUsers", Array.from(new Set(ids)).slice(0, 20));
  }
  if (typeof sl.botId === "string" && /^[0-9a-f-]{36}$|^$/i.test(sl.botId)) put("slack", "botId", sl.botId);
  put("slack", "allowCompany", bool(sl.allowCompany));
  put("slack", "claudePermMode", oneOf(sl.claudePermMode, PERM_MODES));

  const v = isObj(raw.voice) ? raw.voice : {};
  const geminiKey = str(v.geminiKey, 300);
  if (geminiKey !== undefined && (geminiKey === "" || GEMINI_KEY.test(geminiKey))) put("voice", "geminiKey", geminiKey);
  put("voice", "workSessions", bool(v.workSessions));

  const mc = isObj(raw.macs) ? raw.macs : {};
  put("macs", "name", macName(mc.name));
  if (Array.isArray(mc.others)) {
    const byUrl = new Map<string, OtherMac>();
    for (const o of mc.others) {
      const url = isObj(o) ? macUrl(o.url) : null;
      if (url && !byUrl.has(url)) byUrl.set(url, { name: macName((o as { name?: unknown }).name) || url.slice(8).split(".")[0].slice(0, 24), url });
    }
    put("macs", "others", [...byUrl.values()].slice(0, 8));
  }

  const a = isObj(raw.advanced) ? raw.advanced : {};
  put("advanced", "cliUpdateMode", oneOf(a.cliUpdateMode, ["on", "record", "off"] as const));
  put("advanced", "cliUpdateHours", num(a.cliUpdateHours, 1, 168));
  put("advanced", "usagePollMinutes", num(a.usagePollMinutes, 1, 60));
  put("advanced", "uploadMaxMB", num(a.uploadMaxMB, 1, 100));
  put("advanced", "previewMaxMB", num(a.previewMaxMB, 1, 200));
  put("advanced", "remoteAccess", bool(a.remoteAccess));
  put("advanced", "phoneHttps", bool(a.phoneHttps));
  put("advanced", "computerUse", bool(a.computerUse));
  if (Array.isArray(a.browserPresets)) {
    const list = a.browserPresets
      .filter((x): x is string => typeof x === "string")
      .map((x) => x.trim())
      .filter((x) => /^https?:\/\/[^\s]+$/i.test(x))
      .slice(0, 12);
    put("advanced", "browserPresets", list);
  }
  return out;
}

function merge<T>(base: T, patch: unknown): T {
  if (!isObj(base) || !isObj(patch)) return (patch === undefined ? base : (patch as T));
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    out[k] = isObj(out[k]) && isObj(v) ? merge(out[k], v) : v;
  }
  return out as T;
}

type Listener = (next: AppSettings, prev: AppSettings) => void;

let store: SettingsStore | null = null;
let overrides: AppSettingsPatch = {};
let current: AppSettings = settingsDefaults();
const listeners = new Set<Listener>();

/** Bind the settings to a database. Called by createApp; tests get a fresh store each time. */
export function initSettings(db: SettingsStore): AppSettings {
  store = db;
  overrides = {};
  const raw = db.getSetting(STORE_KEY);
  if (raw) {
    try {
      overrides = sanitizePatch(JSON.parse(raw));
    } catch {
      overrides = {};
    }
  }
  current = merge(settingsDefaults(), overrides);
  return current;
}

export function getSettings(): AppSettings {
  return current;
}

export function updateSettings(rawPatch: unknown): AppSettings {
  const patch = sanitizePatch(rawPatch);
  const prev = current;
  overrides = merge(overrides, patch);
  current = merge(settingsDefaults(), overrides);
  store?.setSetting(STORE_KEY, JSON.stringify(overrides));
  for (const fn of listeners) {
    try {
      fn(current, prev);
    } catch (err) {
      console.warn(`[bridge-server] settings listener failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return current;
}

export function onSettingsChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Settings as sent to the browser: secrets are replaced by a flag. */
export function publicSettings(s: AppSettings = current) {
  return {
    ...s,
    notify: {
      ...s.notify,
      webhookToken: "",
      hasWebhookToken: Boolean(s.notify.webhookToken),
    },
    slack: {
      ...s.slack,
      botToken: "",
      appToken: "",
      hasBotToken: Boolean(s.slack.botToken),
      hasAppToken: Boolean(s.slack.appToken),
    },
    voice: { ...s.voice, geminiKey: "", hasGeminiKey: Boolean(s.voice.geminiKey) },
  };
}

export const turnTimeoutMs = () => current.runs.turnTimeoutMinutes * 60_000;
