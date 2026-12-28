import { ASIDE_MAX_CHARS, AsideError } from "./aside.js";
import { serve } from "@hono/node-server";
import https from "node:https";
import { certNeedsRenewal, ensureTailscaleCert, httpsPortFor, lastCertError, readTlsMaterial } from "./tls.js";
import { addSubscription, initWebPush, isValidSubscription, listSubscriptions, removeSubscription, ON_THIS_MAC, removeSubscriptionsOf, vapidPublicKey } from "./webpush.js";
import { devicePage } from "./device-page.js";
import { OwnerNotes } from "./owner-notes.js";
import { COOKIE_MAX_AGE_S, type Cuttable, type Peer } from "./devices.js";
import { liveAvailable, liveWork, PhoneLive, type LiveDeps } from "./phone-live.js";
import { addPhone, hasPhone, initPhonePush, phonePushAvailable, phones, removePhone, sendToPhone } from "./phone-push.js";
import { deliverPush, emitLocalNotification, notify, setLocalNotificationSink } from "./notify.js";
import { getSettings, initSettings, onSettingsChange, PERM_MODES, publicSettings, updateSettings } from "./settings.js";
import { asTime, readScheduleOptions, watchProblem } from "./schedule-due.js";
import { thumbnail } from "./thumbs.js";
import { findFile } from "./find-file.js";
import { openDefault, openInEditor, type OpenResult } from "../electron/open-file.cjs";
import { ScheduleRunner } from "./schedule-runner.js";
import { look, type WatchDeps } from "./watch.js";
import { askClaude } from "./bot-draft.js";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { compress } from "hono/compress";
import { streamSSE } from "hono/streaming";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { BridgeDB } from "./db.js";
import {
  collectThreadArtifacts,
  discoverClaudeCodeProjects,
  inspectProjectEnv,
  inspectThreadContext,
  listDirectories,
  listInstalledSkills,
  listLocalClaudeSessions,
  listProjectWorkspaceDetails,
} from "./env-inspect.js";
import {
  branchNow,
  createThreadWorktree,
  getGitSnapshot,
  getWorktreeLoss,
  listProjectFiles,
  mergeThreadWorktree,
  previewWorktreeMerge,
  removeThreadWorktree,
} from "./git.js";
import { NO_AGY, NOT_A_PAIR, Orchestrator } from "./orchestrator.js";
import { ASK_MAX_CHARS } from "./partner.js";
import { followNewModels } from "./model-follow.js";
import { detectInstalledProvidersSync, getProvidersCatalog, setCatalogListener } from "./providers.js";
import {
  getClaudeBackgroundTaskSummary,
  getClaudeWorkerGenerationSummary,
  markClaudeBinaryUpdated,
  runClaudeAdapter,
  askClaudeAside,
  hasLiveClaudeWorker,
} from "./adapters/claude.js";
import { shouldCompactAgyAfterTurn } from "./compact-policy.js";
import {
  getAgyAutoCompactOverride,
  normalizeAgyAutoCompactValue,
  recycleAgyDaemon,
  runAgyAdapter,
  setAgyAutoCompactOverride,
  warmupAgyDaemon,
  isAgyInvalidArgumentError, askAgyAside } from "./adapters/agy.js";
import {
  parseCliVersionState,
  resolveAgyBin,
  resolveClaudeBin,
  resolveCodexBin,
  runCliUpdateCheck,
  type CliVersionState,
} from "./cli-updates.js";
import { fetchCliReleaseNotes } from "./cli-changelog.js";
import { diagnosticsAfterTurn, runProjectDiagnostics, type DiagnosticsReport } from "./diagnostics.js";
import { buildReviewQueue, type ReviewQueueSourceItem } from "./review-queue.js";
import {
  findSurfaceAction,
  formatSurfaceActionPrompt,
  parseSurfaceNodes,
  parseSurfaceState,
  sanitizeSurfaceId,
  sanitizeSurfaceKind,
  sanitizeSurfaceNodes,
} from "./surfaces.js";
import {
  UsageLimitsCache,
  fetchAgyLimits,
  fetchClaudeLimits,
  readClaudeKeychainAccessToken,
  runAgyUsageCommand,
} from "./usage-limits.js";
import { killAllTrackedChildren, runningAgents } from "./adapters/proc.js";
import { runAgyQuiet } from "./agy-quiet.js";
import { agentScope, inBotTree, narrowerMode, personalBotAbove, refuseAgentCall, refuseHandOff, type AgentScope, hiddenBots, hiddenThread } from "./agent-access.js";
import { CallerLookup, parentIsApp, type Connection } from "./caller.js";
import { transcribe, VoiceError, voiceError, voiceRefusal } from "./voice.js";
import { ListenerSlot, portAccepts } from "./listener-slot.js";
import {
  getTailscaleHostInfo,
  isLoopbackIp,
  normalizeRemoteIp,
  shortName,
  verifyTailscalePeer,
  type TailscaleHostInfo,
} from "./tailscale.js";
import { SlackConnector } from "./connectors/slack/index.js";
import { SLACK_MANIFEST } from "./connectors/slack/manifest.js";
import { TelegramConnectors, TelegramSetupError } from "./connectors/telegram/manager.js";
import { type ConnectorId, isConnectorId } from "./connectors/types.js";
import { registerBotRoutes } from "./bot-routes.js";
import { BotFiles } from "./bots.js";
import { MessageQueue, type QueuedMessage } from "./message-queue.js";
import { buildParentReportPrompt, type ChildReport, summarizeReportText } from "./parent-report.js";
import { TerminalManager } from "./terminal.js";
import { generateSmartSessionTitle } from "./title-gen.js";
import type {
  ClaudePermMode,
  CompactingInfo,
  EffortLevel,
  IdleCompactSettings,
  ProjectGroup,
  Provider,
  ThreadMode,
  ProjectRecord,
  ThreadRecord,
  TurnRecord,
} from "./types.js";
import {
  ALLOWED_UPLOAD_EXTS as UPLOAD_EXTS_ALLOWED,
  CONVERT_TO_JPEG_EXTS as UPLOAD_EXTS_TO_JPEG,
  IMAGE_UPLOAD_EXTS as UPLOAD_EXTS_IMAGE,
} from "../src/utils/uploadTypes.js";

function isProjectGroup(v: unknown): v is ProjectGroup {
  return v === "Main" || v === "회사" || v === "개발" || v === "학교" || v === "생활";
}

const execFileAsync = promisify(execFile);

export interface IdleCompactCandidate {
  thread: ThreadRecord;
  latestTurnId: string;
  idleMinutes: number;
  contextTokens: number;
}

export function findIdleCompactCandidate(opts: {
  db: BridgeDB;
  settings: IdleCompactSettings;
  isThreadBusy: (threadId: string) => boolean;
  attemptedTurnByThread: Map<string, string>;
  nowMs?: number;
  inspectClaudeContext?: (
    cwd: string,
    model: string,
    sessionId: string,
    latestUsage: { context_used?: number; input_tokens?: number; cache_read_tokens?: number } | null
  ) => { contextUsed: number; lastCompactedAt?: string | null } | null;
}): IdleCompactCandidate | null {
  if (!opts.settings.enabled) return null;
  const nowMs = opts.nowMs ?? Date.now();
  const minIdleMs = opts.settings.idleMinutes * 60_000;
  // Keep idle compaction before 1h prompt-cache expiry (cap at 59m when idleMinutes < 59);
  // compacting after expiry would re-cache the entire context cold just to summarize it.
  const maxIdleMs = (opts.settings.idleMinutes < 59 ? 59 : opts.settings.idleMinutes + 5) * 60_000;

  const threads = opts.db.listThreads();
  for (const thread of threads) {
    if (thread.archived || thread.parent_thread_id || !thread.primary_sid) continue;
    if (thread.primary_provider !== "claude" && thread.primary_provider !== "agy") continue;
    if (opts.isThreadBusy(thread.id)) continue;

    const latest = opts.db.getLatestTurnPreview(thread.id);
    if (!latest || latest.role !== "primary" || latest.status !== "done") continue;
    if (opts.attemptedTurnByThread.get(thread.id) === latest.id) continue;

    const lastTs = Date.parse(latest.created_at);
    if (!Number.isFinite(lastTs)) continue;
    const idleMs = nowMs - lastTs;
    if (idleMs < minIdleMs || idleMs > maxIdleMs) continue;

    let latestUsage: { context_used?: number; input_tokens?: number; cache_read_tokens?: number } | null = null;
    for (const raw of opts.db.listRecentPrimaryUsageJson(thread.id, 5)) {
      try {
        const parsed = JSON.parse(raw) as {
          context_used?: number;
          input_tokens?: number;
          cache_read_tokens?: number;
        } | null;
        if (parsed && (parsed.context_used || parsed.input_tokens || parsed.cache_read_tokens)) {
          latestUsage = parsed;
          break;
        }
      } catch {
        // ignore malformed usage json
      }
    }

    let effectiveTokens =
      latestUsage?.context_used ||
      (latestUsage?.input_tokens || 0) + (latestUsage?.cache_read_tokens || 0);

    if (thread.primary_provider === "claude" && opts.inspectClaudeContext) {
      const project = opts.db.getProject(thread.project_id);
      const cwd = thread.worktree_path || project?.cwd || process.cwd();
      const ctx = opts.inspectClaudeContext(cwd, thread.primary_model, thread.primary_sid, latestUsage);
      if (ctx?.lastCompactedAt) {
        const compactedTs = Date.parse(ctx.lastCompactedAt);
        if (Number.isFinite(compactedTs) && compactedTs >= lastTs) continue;
      }
      if (ctx && ctx.contextUsed > 0) {
        effectiveTokens = ctx.contextUsed;
      }
    }

    // Per-provider minimum: AGY 400k (matches auto-compact threshold), Claude 200k (prompt-cache expiry)
    const minTokens = thread.primary_provider === "agy" ? opts.settings.agyMinTokens : opts.settings.minTokens;
    if (effectiveTokens < minTokens) continue;
    return {
      thread,
      latestTurnId: latest.id,
      idleMinutes: Math.floor(idleMs / 60_000),
      contextTokens: effectiveTokens,
    };
  }
  return null;
}

function isProvider(v: unknown): v is Provider {
  return v === "claude" || v === "agy" || v === "codex";
}

function isThreadMode(v: unknown): v is ThreadMode {
  return v === "single" || v === "pair";
}

function isClaudePermMode(v: unknown): v is ClaudePermMode {
  return typeof v === "string" && (PERM_MODES as string[]).includes(v);
}

function isEffortLevel(v: unknown): v is EffortLevel {
  return v === "low" || v === "medium" || v === "high" || v === "xhigh" || v === "max";
}

const ALLOWED_UPLOAD_EXTS = UPLOAD_EXTS_ALLOWED;
const CONVERT_TO_JPEG_EXTS = new Set<string>(UPLOAD_EXTS_TO_JPEG);
const IMAGE_UPLOAD_EXTS = new Set<string>(UPLOAD_EXTS_IMAGE);

function sniffImageExt(buf: Buffer, dataUri?: string): string | null {
  if (buf.length >= 12) {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return ".png";
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return ".jpg";
    if (buf.subarray(0, 4).toString("ascii") === "GIF8") return ".gif";
    if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
      return ".webp";
    }
    if (
      (buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
      (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)
    ) {
      return ".tiff";
    }
    // "BM" also begins texts ("BM25.md"): behind it stands how long the header is, one of a few numbers.
    if (buf[0] === 0x42 && buf[1] === 0x4d && buf.length >= 18 && [12, 16, 40, 52, 56, 64, 108, 124].includes(buf.readUInt32LE(14))) return ".bmp";
    if (buf.subarray(4, 8).toString("ascii") === "ftyp") {
      const brand = buf.subarray(8, 12).toString("ascii").toLowerCase();
      if (["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"].includes(brand)) {
        return ".heic";
      }
    }
  }
  const m = dataUri?.match(/^data:image\/([a-z0-9.+-]+);base64,/i);
  if (m) {
    const sub = m[1].toLowerCase();
    if (sub === "png") return ".png";
    if (sub === "jpeg" || sub === "jpg") return ".jpg";
    if (sub === "webp") return ".webp";
    if (sub === "gif") return ".gif";
    if (sub === "heic" || sub === "heic-sequence") return ".heic";
    if (sub === "heif" || sub === "heif-sequence") return ".heif";
    if (sub === "tiff" || sub === "tif") return ".tiff";
    if (sub === "bmp" || sub === "x-ms-bmp") return ".bmp";
  }
  return null;
}

/**
 * The name to show for a stored file: the user's own, with the ending of what was stored. Clients tell a picture by it,
 * and a HEIC is a JPEG by then.
 */
function uploadShownName(name: string, ext: string): string {
  // Whole letters, also of a name from macOS: a long one is cut between them.
  const base = path.basename(name.normalize("NFC").replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")).trim() || "file";
  const had = path.extname(base);
  const known = had.toLowerCase() === ext || ALLOWED_UPLOAD_EXTS.has(had.toLowerCase());
  const stem = known ? base.slice(0, -had.length) : base;
  return [...stem].slice(0, 120).join("") + (had.toLowerCase() === ext ? had : ext);
}

async function convertImageToJpegWithSips(inputPath: string, outputPath: string): Promise<void> {
  let maxDim = 0;
  try {
    const { stdout } = await execFileAsync("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", inputPath], {
      timeout: 10_000,
    });
    const w = Number(stdout.match(/pixelWidth:\s*(\d+)/)?.[1] || 0);
    const h = Number(stdout.match(/pixelHeight:\s*(\d+)/)?.[1] || 0);
    maxDim = Math.max(w, h);
  } catch {
    maxDim = 0;
  }
  const sipsArgs = ["-s", "format", "jpeg", "-s", "formatOptions", "88"];
  if (maxDim > 2048) {
    sipsArgs.push("-Z", "2048");
  }
  sipsArgs.push(inputPath, "--out", outputPath);
  await execFileAsync("/usr/bin/sips", sipsArgs, { timeout: 25_000 });
}

const UPLOAD_MAX_EDGE = 2048;
const PNG_PHOTO_MIN_BYTES = 2 * 1024 * 1024;
/**
 * A PNG photo is dense: a 5712x4284 camera shot stored as PNG is 2.67 bytes per pixel. Screenshots compress far better
 * (400 macOS and iPhone screenshots on the dev Mac: median 0.15, max 0.91), so they keep their full resolution and text.
 */
const PNG_PHOTO_MIN_BYTES_PER_PIXEL = 1.5;

/** Whether a PNG of this size is a photo worth scaling down, not a screenshot whose text must stay sharp. */
export function isPhotoLikePng(bytes: number, width: number, height: number): boolean {
  if (!(width > 0) || !(height > 0)) return false;
  if (bytes <= PNG_PHOTO_MIN_BYTES || Math.max(width, height) <= UPLOAD_MAX_EDGE) return false;
  return bytes / (width * height) >= PNG_PHOTO_MIN_BYTES_PER_PIXEL;
}

/**
 * Upload payload: plain base64 or a base64 data URL with any (or no) media type, e.g. `data:;base64,` from some
 * pickers or `data:image/png;name=a.png;base64,`. Anything else (a non-base64 data URL, stray characters) is null,
 * so a broken file is refused instead of being stored as garbage.
 */
export function decodeUploadData(raw: string): Buffer | null {
  let payload = raw;
  if (/^data:/i.test(raw)) {
    const comma = raw.indexOf(",");
    if (comma < 0) return null;
    const params = raw.slice(5, comma).split(";").map((x) => x.trim().toLowerCase());
    if (!params.includes("base64")) return null;
    payload = raw.slice(comma + 1);
  }
  payload = payload.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(payload)) return null;
  const buf = Buffer.from(payload, "base64");
  return buf.length > 0 ? buf : null;
}

/**
 * Phone photos are scaled to a 2048 px long edge. JPEG always; PNG only when it is dense like a photo (see
 * isPhotoLikePng), never a screenshot. Images already within the limit stay untouched, and any sips failure keeps the original file.
 */
async function downscaleUploadedImage(filePath: string, ext: string, bytes: number): Promise<number> {
  const isJpeg = ext === ".jpg" || ext === ".jpeg";
  const isPng = ext === ".png" && bytes > PNG_PHOTO_MIN_BYTES;
  if (!isJpeg && !isPng) return bytes;
  const tmpOut = path.join(path.dirname(filePath), `${crypto.randomUUID()}-resized${ext}`);
  try {
    const { stdout } = await execFileAsync("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", filePath], {
      timeout: 10_000,
    });
    const w = Number(stdout.match(/pixelWidth:\s*(\d+)/)?.[1] || 0);
    const h = Number(stdout.match(/pixelHeight:\s*(\d+)/)?.[1] || 0);
    if (Math.max(w, h) <= UPLOAD_MAX_EDGE) return bytes;
    if (isPng && !isPhotoLikePng(bytes, w, h)) return bytes;
    const args = ["-Z", String(UPLOAD_MAX_EDGE)];
    if (isJpeg) args.push("-s", "formatOptions", "85");
    await execFileAsync("/usr/bin/sips", [...args, filePath, "--out", tmpOut], { timeout: 25_000 });
    const resized = fs.statSync(tmpOut).size;
    if (resized === 0 || resized >= bytes) return bytes;
    fs.renameSync(tmpOut, filePath);
    return resized;
  } catch {
    return bytes;
  } finally {
    fs.rmSync(tmpOut, { force: true });
  }
}

/** Socket address of the client (no proxy in front of Bridge, so headers are never trusted for this). */
function clientIp(c: { env?: unknown }): string | undefined {
  return (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress;
}

// A refused phone retries (event stream, health probe), so one line per address and reason per minute is enough
const remoteDenyLoggedAt = new Map<string, number>();
function logRemoteDenied(ip: string, reason: string, method: string, reqPath: string, status = 403) {
  const key = `${ip}|${reason}`;
  const now = Date.now();
  if (now - (remoteDenyLoggedAt.get(key) ?? 0) < 60_000) return;
  remoteDenyLoggedAt.set(key, now);
  if (remoteDenyLoggedAt.size > 200) remoteDenyLoggedAt.clear();
  console.warn(`[remote] ${status} ${reason}: ${ip} ${method} ${reqPath}`);
}

type ServerSocket = Connection & Cuttable & { encrypted?: boolean };
const socketOf = (c: { env?: unknown }) => (c.env as { incoming?: { socket?: ServerSocket } } | undefined)?.incoming?.socket;

/**
 * A connection from this Mac itself, also when it calls its own Tailscale address. Every request is one or the other:
 * from here, then the program that calls is looked up (caller.ts), or from another device, then that device has to be
 * registered (devices.ts).
 */
const fromThisMac = (socket: Connection) =>
  isLoopbackIp(socket.remoteAddress) || (Boolean(socket.remoteAddress) && normalizeRemoteIp(socket.remoteAddress) === normalizeRemoteIp(socket.localAddress));

/** Over https the browser then takes it from this host alone and over https alone, and keeps it from plain http. */
const cookieName = (name: string, secure: boolean) => (secure ? `__Host-${name}` : name);
/** Lax: a link from another app must open Bridge, not the registration page. Writes are guarded by their Origin. */
const cookieLine = (name: string, value: string, secure: boolean, maxAge: number) =>
  `${cookieName(name, secure)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
/** Both kinds: a phone registered over http is known over https, too. */
function cookieValues(header: string | undefined, name: string): string[] {
  const wanted = [cookieName(name, true), cookieName(name, false)];
  const found = (header ?? "").split(";").map((part) => {
    const at = part.indexOf("=");
    return at < 0 ? ["", ""] : [part.slice(0, at).trim(), part.slice(at + 1).trim()];
  });
  return wanted.flatMap((w) => found.filter(([k]) => k === w).map(([, v]) => v));
}

/** Of the running code. The commit is written in by scripts/build-server.mjs. */
const APP_VERSION = (() => {
  try {
    return String((JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8")) as { version?: unknown }).version ?? "");
  } catch {
    return "";
  }
})();
const APP_COMMIT = process.env.BRIDGE_BUILD_COMMIT ?? "";

/** The page with the Mac's name as its title and as the name iOS suggests for the Home Screen. */
function namedPage(html: string, name: string): string {
  const safe = name.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
  return html
    .replace(/<title>[^<]*<\/title>/, () => `<title>${safe} - Bridge</title>`)
    .replace(/(<meta name="apple-mobile-web-app-title" content=")[^"]*/, (_, head: string) => head + safe);
}

/** Fetched by browsers without cookies, and in the published source anyway: the name and icons of the Home Screen app. */
const PUBLIC_FILES = new Set(["/manifest.json", "/apple-touch-icon.png", "/icon-512.png"]);
const REGISTRATION = "/api/device-registration";

function buildAllowedHosts(remoteInfo?: TailscaleHostInfo | null): Set<string> {
  const hosts = new Set<string>(["127.0.0.1", "localhost"]);
  if (remoteInfo?.ip) hosts.add(remoteInfo.ip.toLowerCase());
  if (remoteInfo?.dnsName) hosts.add(remoteInfo.dnsName.toLowerCase());
  if (remoteInfo?.shortHost) hosts.add(remoteInfo.shortHost.toLowerCase());
  return hosts;
}

function parseHostAndPort(hostHeader: string): { hostname: string; port: number | null } | null {
  const trimmed = hostHeader.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(`http://${trimmed}`);
    const port = u.port ? Number(u.port) : null;
    if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) return null;
    return { hostname: u.hostname.toLowerCase(), port };
  } catch {
    return null;
  }
}

function isAllowedHost(
  hostHeader: string | undefined,
  allowedHosts: Set<string>,
  allowedPorts: Set<number>
): boolean {
  if (!hostHeader) return Boolean(process.env.NODE_TEST_CONTEXT);
  const parsed = parseHostAndPort(hostHeader);
  if (!parsed) return false;
  if (!allowedHosts.has(parsed.hostname)) return false;
  if (parsed.port !== null && !allowedPorts.has(parsed.port)) return false;
  return true;
}

function isAllowedOrigin(
  originHeader: string | undefined,
  allowedHosts: Set<string>,
  allowedPorts: Set<number>
): boolean {
  if (!originHeader) return true;
  try {
    const u = new URL(originHeader);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (!allowedHosts.has(u.hostname.toLowerCase())) return false;
    const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
    return allowedPorts.has(port);
  } catch {
    return false;
  }
}

function resolveInsideHomeDir(rawInput: string): { ok: true; realPath: string } | { ok: false; status: 400 | 403; error: string } {
  const homeReal = fs.realpathSync.native(os.homedir());
  const expanded = rawInput.startsWith("~/")
    ? path.join(homeReal, rawInput.slice(2))
    : path.resolve(rawInput);
  if (!fs.existsSync(expanded) || !fs.statSync(expanded).isDirectory()) {
    return { ok: false, status: 400, error: `존재하지 않는 디렉터리입니다: ${expanded}` };
  }
  const realPath = fs.realpathSync.native(expanded);
  if (realPath !== homeReal && !realPath.startsWith(homeReal + path.sep)) {
    return { ok: false, status: 403, error: "홈 디렉터리 밖 경로는 허용되지 않습니다." };
  }
  return { ok: true, realPath };
}

function resolveDefaultWorkspaceCwd(): string {
  if (!process.env.BRIDGE_DATA_DIR) return process.cwd();
  const home = fs.realpathSync.native(os.homedir());
  for (const rel of ["Desktop/Projects", "Projects", "Workspace", "Desktop"]) {
    const candidate = path.join(home, rel);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return fs.realpathSync.native(candidate);
    }
  }
  return home;
}

/** Remote listener state (set by the main entry, read by /api/health). */
export const remoteListenerState: { listening: boolean; httpsUrl: string | null; certValidTo: string | null } = {
  listening: false,
  httpsUrl: null,
  certValidTo: null,
};

export function createApp(
  dbPath?: string,
  remoteInfo?: TailscaleHostInfo | null,
  listenPort = Number(process.env.PORT || 4173),
  opts: { callers?: Pick<CallerLookup, "of">; ownerNotes?: OwnerNotes; askForDraft?: typeof askClaude; watch?: WatchDeps; live?: Pick<LiveDeps, "now" | "later">; appManaged?: boolean } = {}
) {
  const db = new BridgeDB(dbPath);
  // Before the settings are read: they no longer know the old Telegram section and would drop it.
  db.telegramLinks.adoptOldSettings();
  initSettings(db);
  initWebPush(db);
  initPhonePush(db);
  db.ensureDefaultProject(resolveDefaultWorkspaceCwd());
  const orchestrator = new Orchestrator(db);
  const phoneLive = new PhoneLive({ store: db, look: () => liveWork(db, orchestrator), ...opts.live });
  orchestrator.subscribeGlobal(() => phoneLive.wake());
  setCatalogListener((provider, models) => {
    const moves = followNewModels(db, provider, models, {
      enabled: getSettings().models.followNewModels,
      moveDefault: ({ from, to }) => {
        if (provider !== "claude" && getSettings().models[provider] === from) updateSettings({ models: { [provider]: to } });
      },
    });
    for (const m of moves) console.log(`[bridge-server] new model ${m.from} -> ${m.to}: moved ${m.threads} session(s)`);
    if (moves.length > 0) orchestrator.emitGlobal({ type: "threads_changed" });
  });
  setLocalNotificationSink((n) =>
    orchestrator.emitGlobal({
      type: "notify",
      threadId: n.threadId,
      notification: { event: n.event, title: n.title, body: n.body, level: n.level, at: n.at },
    })
  );
  const terminals = new TerminalManager();
  try {
    setAgyAutoCompactOverride(db.getAgyCompactSettings(normalizeAgyAutoCompactValue).threshold);
  } catch (err) {
    console.warn(`[bridge-server] agy compact setting ignored: ${err instanceof Error ? err.message : String(err)}`);
  }
  const MAX_REWIND_SNAPSHOTS = 10;
  const REWIND_TTL_MS = 15 * 60_000;
  const lastRewindByThread = new Map<
    string,
    {
      undoToken: string;
      createdAt: number;
      removedTurns: ReturnType<BridgeDB["listTurns"]>;
      removedHandoffs: ReturnType<BridgeDB["listHandoffs"]>;
      prevPrimarySid: string | null;
      prevVerifierSid: string | null;
    }
  >();
  const pruneRewindSnapshots = () => {
    const now = Date.now();
    for (const [tid, entry] of lastRewindByThread.entries()) {
      if (now - entry.createdAt > REWIND_TTL_MS) {
        lastRewindByThread.delete(tid);
      }
    }
    while (lastRewindByThread.size > MAX_REWIND_SNAPSHOTS) {
      const oldestKey = lastRewindByThread.keys().next().value;
      if (oldestKey === undefined) break;
      lastRewindByThread.delete(oldestKey);
    }
  };
  const allowedHosts = buildAllowedHosts(remoteInfo);
  // Tailscale may not be up yet when the server starts (after a reboot). The main entry fills it in later.
  const setRemoteInfo = (info: TailscaleHostInfo) => {
    remoteInfo = info;
    // Replace, not add: an old Tailscale address or name must stop being accepted once it changes
    allowedHosts.clear();
    for (const h of buildAllowedHosts(info)) allowedHosts.add(h);
    db.devices.keepPhones(info.peers, getSettings().advanced.remoteAccess);
  };
  /** Set for a server without a window, which launchd keeps running (docs/remote.md): its name in the bridge command. */
  const supervised = process.env.BRIDGE_SUPERVISED === "1" ? (process.env.BRIDGE_SERVER_NAME ?? "") : null;
  const allowCommand = supervised === null ? null : `sudo /Library/BridgeServer/bridge allow ${supervised}`;
  const notesDir = supervised === null ? "" : (process.env.BRIDGE_OWNER_NOTES ?? "");
  const ownerNotes = opts.ownerNotes ?? (notesDir ? new OwnerNotes(notesDir) : null);
  const listDir = process.env.BRIDGE_DATA_DIR ? path.resolve(process.env.BRIDGE_DATA_DIR) : null;
  let lastNote: { name: string; result: string } | null = null;
  /** For the bridge command, which has no way to ask the server. Holds no secret and no number. */
  const writeDeviceList = () => {
    if (!ownerNotes || !listDir) return;
    const lines = db.devices.list().map((d) => `${d.name}\t${d.os}\t${d.lastUsedAt ? new Date(d.lastUsedAt).toISOString() : "-"}`);
    try {
      fs.writeFileSync(path.join(listDir, "devices.txt"), [`note\t${lastNote?.name ?? "-"}\t${lastNote?.result ?? "-"}`, ...lines, ""].join("\n"), { mode: 0o600 });
    } catch (err) {
      console.warn(`[devices] could not write the list: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  db.devices.onChange = () => {
    writeDeviceList();
    orchestrator.emitGlobal({ type: "devices_changed" });
  };
  ownerNotes?.watch((note) => {
    let result: string;
    if (note.action === "allow") {
      const name = db.devices.allowByCode(note.code);
      result = name ? `allowed ${name}` : "no-such-number";
    } else {
      result = db.devices.removeByName(note.device) ? `removed ${note.device}` : "no-such-device";
    }
    console.log(`[devices] by the owner in the terminal: ${result}`);
    lastNote = { name: note.name, result };
    writeDeviceList();
  });
  writeDeviceList();
  db.devices.onRemoved = (deviceId) => {
    removeSubscriptionsOf(deviceId);
    removePhone(deviceId);
    phoneLive.remove(deviceId, true);
  };
  db.devices.keepPhones(remoteInfo?.peers, getSettings().advanced.remoteAccess);

  const app = new Hono();

  // Gzip/deflate compression for static assets & JSON APIs (skip SSE streams & already-compressed binary routes)
  const compressMw = compress();
  app.use("*", async (c, next) => {
    const reqPath = c.req.path;
    if (
      reqPath === "/api/events" ||
      reqPath.endsWith("/stream") ||
      reqPath === "/api/files/raw" ||
      reqPath.startsWith("/api/uploads/")
    ) {
      return next();
    }
    return compressMw(c, next);
  });

  const allowedPorts = new Set<number>([listenPort, httpsPortFor(listenPort)]);
  // Vite dev server (npm run dev:server). In normal use another project's page on 5173 must not reach this API.
  if (process.env.BRIDGE_DEV === "1") allowedPorts.add(5173);

  // Tailscale 원격 접속 시 본인 Tailnet 기기(whois)만 허용 (fail-closed)
  app.use("*", async (c, next) => {
    const remoteIp = clientIp(c);
    if (!remoteIp) {
      if (!process.env.NODE_TEST_CONTEXT) {
        logRemoteDenied("?", "no client address", c.req.method, c.req.path);
        return c.text("클라이언트 주소를 확인할 수 없습니다.", 403);
      }
    } else if (!isLoopbackIp(remoteIp)) {
      if (!remoteInfo?.ownerLogin || !getSettings().advanced.remoteAccess) {
        logRemoteDenied(remoteIp, remoteInfo?.ownerLogin ? "remote access off" : "tailscale owner unknown", c.req.method, c.req.path);
        return c.text("원격 접속이 비활성화되어 있습니다.", 403);
      }
      const verified = await verifyTailscalePeer(remoteIp, remoteInfo.ownerLogin);
      if (!verified.ok) {
        logRemoteDenied(
          remoteIp,
          verified.loginName ? `not the owner (${verified.loginName}${verified.nodeName ? `, ${verified.nodeName}` : ""})` : "whois failed",
          c.req.method,
          c.req.path
        );
        return c.text("허용되지 않은 Tailscale 기기입니다.", 403);
      }
      const socket = socketOf(c);
      if (!socket || !fromThisMac(socket)) {
        if (!verified.nodeId) {
          logRemoteDenied(remoteIp, "tailscale gave no device id", c.req.method, c.req.path);
          return c.text("Tailscale에서 이 기기를 확인하지 못했습니다.", 403);
        }
        return admitDevice(c, next, { nodeId: verified.nodeId, name: shortName(verified.nodeName ?? "") || remoteIp, os: verified.os ?? "" });
      }
    }
    await next();
  });

  const DEVICE_COOKIE = `bridge_device_${db.devices.serverId}`;
  const TICKET_COOKIE = `bridge_request_${db.devices.serverId}`;
  // Tailscale says whose device it is, not which program on it calls. It has to be registered (server/devices.ts).
  const remotePeers = new WeakMap<Request, { peer: Peer; deviceId: string | null }>();
  const admitDevice = async (c: Context, next: () => Promise<void>, peer: Peer): Promise<Response | void> => {
    const socket = socketOf(c);
    const secure = Boolean(socket?.encrypted);
    // Only to an address of this Mac: under another name the answer may go to a page that is not Bridge's.
    const canSetCookie = isAllowedHost(c.req.header("host"), allowedHosts, allowedPorts) && !PUBLIC_FILES.has(c.req.path);
    const admitted = db.devices.admit(peer, cookieValues(c.req.header("cookie"), DEVICE_COOKIE), canSetCookie);
    remotePeers.set(c.req.raw, { peer, deviceId: admitted?.deviceId ?? null });
    if (admitted) {
      if (socket) db.devices.track(admitted.deviceId, socket);
      await next();
      if (admitted.renew) c.header("Set-Cookie", cookieLine(DEVICE_COOKIE, admitted.renew, secure, COOKIE_MAX_AGE_S), { append: true });
      return;
    }
    const { method, path: reqPath } = c.req;
    if (reqPath === REGISTRATION && (method === "GET" || method === "POST")) return next();
    if (method === "GET" && PUBLIC_FILES.has(reqPath)) return next();
    logRemoteDenied(clientIp(c) ?? "?", `not registered (${peer.name})`, method, reqPath, 401);
    c.header("Cache-Control", "no-store");
    // Not 200: the service worker of a phone would keep this page in place of the app.
    const mode = c.req.header("sec-fetch-mode");
    const opensPage = method === "GET" && !reqPath.startsWith("/api/") && (mode ? mode === "navigate" : (c.req.header("accept") ?? "").includes("text/html"));
    if (!opensPage) return c.json({ error: "등록하지 않은 기기입니다. Bridge를 새로 열어 등록해 주세요.", code: "device_unregistered" }, 401);
    const { html, csp } = devicePage(peer.name, c.req.header("accept-language"), allowCommand);
    c.header("Content-Security-Policy", csp);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    return c.html(html, 401);
  };

  // DNS rebinding 및 교차 포트/교차 사이트 CSRF 차단
  app.use("/api/*", async (c, next) => {
    if (!isAllowedHost(c.req.header("host"), allowedHosts, allowedPorts)) {
      logRemoteDenied(clientIp(c) ?? "?", `host ${c.req.header("host") ?? "(none)"} not allowed`, c.req.method, c.req.path);
      return c.json({ error: "허용되지 않은 Host 헤더입니다." }, 403);
    }
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      const secFetchSite = (c.req.header("sec-fetch-site") || "").toLowerCase();
      if (secFetchSite === "cross-site") {
        return c.json({ error: "교차 사이트 요청이 차단되었습니다." }, 403);
      }
      if (!isAllowedOrigin(c.req.header("origin"), allowedHosts, allowedPorts)) {
        return c.json({ error: "허용되지 않은 Origin입니다." }, 403);
      }
      const ct = (c.req.header("content-type") || "").split(";")[0].trim().toLowerCase();
      // A browser can send a body with no Content-Type (a Blob) without a preflight, so "missing" is not allowed either.
      const hasBody = Number(c.req.header("content-length") || 0) > 0 || Boolean(c.req.header("transfer-encoding"));
      if (ct ? ct !== "application/json" : hasBody) {
        return c.json({ error: "허용되지 않은 Content-Type입니다." }, 415);
      }
    }
    await next();
  });

  // Which program is calling. Phones and other devices were checked above; on this Mac every process can connect.
  // Never on a server that runs by itself: every program there would pass for the user.
  const trustLocal = process.env.BRIDGE_TRUST_LOCAL === "1" && supervised === null;
  // The Bridge app started this server: a window can exist, so only the window acts as the user for write requests.
  const appManaged = Boolean(opts.appManaged) && !trustLocal;
  const callers = opts.callers ?? (process.platform === "darwin" && !trustLocal ? new CallerLookup(runningAgents, { serverParentIsApp: appManaged }) : null);
  const agentCalls = new WeakMap<Request, AgentScope>();
  /** Set when an agent's program is calling, not the user. */
  const agentOf = (c: Context): AgentScope | undefined => agentCalls.get(c.req.raw);
  const onlyStops = async (c: Context): Promise<boolean> => {
    if (c.req.method !== "POST") return false;
    if (/^\/api\/threads\/[^/]+\/abort$/.test(c.req.path)) return true;
    const answer = c.req.path.match(/^\/api\/threads\/([^/]+)\/permissions\/([^/]+)$/);
    if (!answer) return false;
    const body = (await c.req.json().catch(() => null)) as { optionId?: unknown } | null;
    return orchestrator.isRefusal(decodeURIComponent(answer[1]), decodeURIComponent(answer[2]), body?.optionId);
  };
  /** Requests known to come from Bridge's own window on this Mac. Never set when it could not be told. */
  const windowCalls = new WeakSet<Request>();
  app.use("/api/*", async (c, next) => {
    if (remotePeers.has(c.req.raw)) return next();
    const socket = socketOf(c);
    if (!callers || (!socket && !opts.callers)) {
      if (trustLocal) windowCalls.add(c.req.raw);
      return next();
    }
    const caller = await callers.of(socket ?? {});
    const write = c.req.method !== "GET" && c.req.method !== "HEAD";
    if (caller.kind === "user") {
      if (caller.window) {
        windowCalls.add(c.req.raw);
        return next();
      }
      // A local program that is not the Bridge window (another app, a terminal, or one that renamed itself to look
      // like an app) may read, but only the window changes approvals, permissions, settings, bots or schedules.
      // Stopping a run and refusing a request are open to it: the Live Activity on this Mac has buttons for both, and
      // neither gives an agent anything.
      if (appManaged && write && !(await onlyStops(c))) {
        logRemoteDenied("local", "not the Bridge window", c.req.method, c.req.path, 403);
        return c.json({ error: NOT_THE_WINDOW }, 403);
      }
      return next();
    }
    if (caller.kind === "unknown") {
      // It may be a program of a bot, which must not read more by making the check fail. Streams stay open once
      // given, so they are refused too. The window asks again by itself (src/utils/refusedReads.ts).
      if (!write && c.req.path === "/api/health") return next();
      console.warn(`[agent-access] no answer from lsof or ps in time: ${c.req.method} ${c.req.path} not done`);
      const error = "맥이 바빠 어느 프로그램의 요청인지 제때 확인하지 못해 처리하지 않았습니다. 잠시 뒤 다시 시도하면 됩니다.";
      c.header("Retry-After", "3");
      // A file preview loads as a page of its own: nobody else could ask again for it.
      if (!write && c.req.header("sec-fetch-dest") === "iframe") {
        return c.html(`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="3"><p style="font:13px system-ui;color:#888;margin:16px">맥이 바빠 잠시 뒤 다시 불러옵니다.</p>`, 503);
      }
      return c.json({ error, code: "caller_unknown" }, 503);
    }
    const scope = agentScope(db, caller, c.req.header("x-bridge-caller"));
    const body = write ? await c.req.json().catch(() => ({})) : {};
    const refused = refuseAgentCall(db, scope, c.req.method, c.req.path, body && typeof body === "object" ? (body as Record<string, unknown>) : {});
    if (refused) {
      console.warn(`[agent-access] refused ${c.req.method} ${c.req.path} from session ${scope.threadId ?? "?"}`);
      return c.json({ error: refused }, 403);
    }
    agentCalls.set(c.req.raw, scope);
    await next();
  });

  const compactingThreads = new Map<string, CompactingInfo>();
  const getThreadCompacting = (threadId: string): CompactingInfo | null =>
    compactingThreads.get(threadId) ?? orchestrator.getCompactingInfo(threadId);
  const getAllCompactingThreadIds = (): string[] => {
    const ids = new Set<string>(compactingThreads.keys());
    for (const tid of orchestrator.getCompactingThreadIds()) ids.add(tid);
    return Array.from(ids);
  };

  // The device's side: a number to compare, then whether it was allowed. The rest of the page is server/device-page.ts.
  app.post(REGISTRATION, (c) => {
    const from = remotePeers.get(c.req.raw);
    if (!from) return c.json({ error: "다른 기기에서만 쓸 수 있습니다." }, 400);
    c.header("Cache-Control", "no-store");
    if (from.deviceId) return c.json({ state: "registered" });
    const res = db.devices.ask(from.peer, cookieValues(c.req.header("cookie"), TICKET_COOKIE)[0]);
    const now = db.devices.now();
    if (!res.ok) return c.json({ error: "지금은 번호를 받을 수 없습니다.", retryInMs: Math.max(0, res.retryAt - now) }, 429);
    console.log(`[devices] ${from.peer.name} (${from.peer.os}) asks to be registered`);
    c.header("Set-Cookie", cookieLine(TICKET_COOKIE, res.ticket, Boolean(socketOf(c)?.encrypted), 600), { append: true });
    return c.json({ state: "waiting", code: res.code, expiresInMs: res.expiresAt - now });
  });
  app.get(REGISTRATION, (c) => {
    const from = remotePeers.get(c.req.raw);
    if (!from) return c.json({ error: "다른 기기에서만 쓸 수 있습니다." }, 400);
    c.header("Cache-Control", "no-store");
    if (from.deviceId) return c.json({ state: "registered" });
    const res = db.devices.check(from.peer, cookieValues(c.req.header("cookie"), TICKET_COOKIE)[0]);
    if (res.state !== "allowed") return c.json({ state: res.state });
    const secure = Boolean(socketOf(c)?.encrypted);
    c.header("Set-Cookie", cookieLine(DEVICE_COOKIE, res.secret, secure, COOKIE_MAX_AGE_S), { append: true });
    c.header("Set-Cookie", cookieLine(TICKET_COOKIE, "", secure, 0), { append: true });
    console.log(`[devices] ${from.peer.name} (${from.peer.os}) is registered`);
    return c.json({ state: "registered" });
  });

  // The user's side. Looking is for every registered device, deciding for Bridge's window on this Mac alone.
  const WINDOW_ONLY = "이 맥의 Bridge 앱 창에서만 할 수 있습니다. 앱 창에서도 이렇게 나오면 작업이 모두 끝난 뒤 앱을 종료했다가 다시 열어 주세요.";
  const NOT_THE_WINDOW = "이 요청은 Bridge 앱 창에서만 할 수 있습니다. 맥의 다른 브라우저나 프로그램에서는 보기만 됩니다. 폰이나 등록한 기기에서는 됩니다.";
  app.get("/api/devices", (c) => {
    const here = windowCalls.has(c.req.raw);
    c.header("Cache-Control", "no-store");
    const now = db.devices.now();
    return c.json({
      devices: db.devices.list().map((d) => ({ ...d, current: d.id === remotePeers.get(c.req.raw)?.deviceId })),
      canDecide: here,
      onThisMac: !remotePeers.has(c.req.raw),
      terminal: supervised,
      requests: here ? db.devices.requests().map(({ expiresAt, ...r }) => ({ ...r, expiresInMs: expiresAt - now })) : [],
    });
  });
  app.post("/api/devices/requests/:id/allow", async (c) => {
    if (!windowCalls.has(c.req.raw)) return c.json({ error: WINDOW_ONLY }, 403);
    const body = (await c.req.json().catch(() => ({}))) as { code?: unknown };
    const res = db.devices.allow(c.req.param("id"), typeof body.code === "string" ? body.code : "");
    if (res === "ok") return c.json({ ok: true });
    if (res === "gone") return c.json({ error: "번호가 만료되었습니다. 기기에서 새 번호를 받아 주세요." }, 409);
    return c.json({ error: res === "wrong" ? "번호가 다릅니다." : "번호가 여러 번 틀려 이 요청을 막았습니다." }, res === "wrong" ? 400 : 429);
  });
  app.post("/api/devices/requests/:id/refuse", (c) => {
    if (!windowCalls.has(c.req.raw)) return c.json({ error: WINDOW_ONLY }, 403);
    return db.devices.refuse(c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: "이미 끝난 요청입니다." }, 409);
  });
  app.delete("/api/devices/:id", (c) => {
    if (!windowCalls.has(c.req.raw)) return c.json({ error: WINDOW_ONLY }, 403);
    const name = db.devices.list().find((d) => d.id === c.req.param("id"))?.name;
    if (!db.devices.remove(c.req.param("id"))) return c.json({ error: "기기를 찾을 수 없습니다." }, 404);
    console.log(`[devices] ${name} was removed`);
    return c.json({ ok: true });
  });

  // Where the Mac app sends a request the user did not confirm by touch (electron/main.cjs): the page gets an answer.
  app.all("/api/not-confirmed", (c) => c.json({ error: "지문으로 확인하지 않아 보내지 않았습니다.", code: "not_confirmed" }, 403));

  app.get("/api/health", (c) => {
    const mem = process.memoryUsage();
    const activeThreadIds = orchestrator.getActiveThreadIds();
    const waitingApprovalIds = orchestrator.getWaitingApprovalThreadIds();
    const compactingThreadIds = getAllCompactingThreadIds();
    const claudeBg = getClaudeBackgroundTaskSummary();
    return c.json({
      ok: true,
      pid: process.pid,
      rssMB: Math.round(mem.rss / 1024 / 1024),
      heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
      cwd: process.cwd(),
      activeRuns: activeThreadIds.length,
      activeBackgroundTasks: claudeBg.activeBackgroundTasks,
      activeThreadIds,
      waitingApprovalIds,
      compactingThreadIds,
      remoteUrl: remoteInfo?.ip ? `http://${remoteInfo.ip}:${listenPort}` : null,
      remoteDnsUrl: remoteInfo?.dnsName ? `http://${remoteInfo.dnsName}:${listenPort}` : null,
      tailscaleOwner: remoteInfo?.ownerLogin ?? null,
      remoteListening: remoteListenerState.listening,
      remoteHttpsUrl: remoteListenerState.httpsUrl,
      certValidTo: remoteListenerState.certValidTo,
      certError: lastCertError,
      supervised: supervised !== null,
      // The installer may ask running sessions to stop between two tools (SIGUSR2). Older servers would die of it.
      canPause: getSettings().runs.autoResume,
      pausing: orchestrator.pausing,
      version: APP_VERSION,
      commit: APP_COMMIT,
      name: getSettings().macs.name,
    });
  });

  app.get("/api/providers", async (c) => {
    const force = c.req.query("refresh") === "1";
    const providers = await getProvidersCatalog(force);
    const installed = providers.filter((p) => p.installed).map((p) => p.id);
    const envPref = getSettings().general.defaultProvider;
    const defaultProvider =
      envPref === "claude" || envPref === "agy" || envPref === "codex"
        ? envPref
        : installed.includes("claude")
          ? "claude"
          : installed[0] || "claude";
    return c.json({ providers, defaultProvider });
  });

  app.get("/api/skills", (c) => {
    const projectId = c.req.query("projectId")?.trim();
    const project = projectId ? db.getProject(projectId) : undefined;
    return c.json({ skills: listInstalledSkills(project?.cwd) });
  });

  app.get("/api/usage", async (c) => {
    const agyQuota: Array<{ group: string; metric: string; remaining: string; resetAt: string }> = [];
    try {
      const stdout = (await runAgyQuiet(resolveAgyBin(), ["usage"], 8000)).out;
      for (const line of stdout.split("\n")) {
        const parts = line.split("\t").map((s) => s.trim());
        if (parts.length >= 3 && parts[0] && parts[2]) {
          agyQuota.push({
            group: parts[0],
            metric: parts[1],
            remaining: parts[2],
            resetAt: parts[3] || "",
          });
        }
      }
    } catch {
      // agy usage unavailable
    }
    const mem = process.memoryUsage();
    return c.json({
      agyQuota,
      server: {
        rssMB: Math.round(mem.rss / 1024 / 1024),
        activeRuns: orchestrator.getActiveThreadIds().length,
      },
    });
  });

  const usageLimits = new UsageLimitsCache({
    claude: () => fetchClaudeLimits({ readAccessToken: readClaudeKeychainAccessToken, fetchImpl: fetch }),
    agy: () => fetchAgyLimits({ runUsage: () => runAgyUsageCommand(resolveAgyBin()) }),
  });
  orchestrator.setUsageLimitsProvider(() => usageLimits.peek());
  orchestrator.onProviderWorked = (provider) => usageLimits.worked(provider);

  const diagnosticsByThread = new Map<string, DiagnosticsReport>();

  // Remaining 5h / weekly plan usage for Claude and AGY (Gemini). Cached server-side; no tokens in the response.
  app.get("/api/usage/limits", async (c) => {
    const force = c.req.query("refresh") === "1";
    const provider = c.req.query("provider");
    // One at a time for the window: a slow one does not hold up the other.
    if (provider === "claude" || provider === "agy") return c.json({ [provider]: await usageLimits.one(provider, force) });
    return c.json(await usageLimits.get(force));
  });

  const CLI_VERSIONS_KEY = "cli_versions";
  let cliCheckRunning: Promise<CliVersionState> | null = null;
  const runCliCheck = (runClaudeUpdate: boolean): Promise<CliVersionState> => {
    if (cliCheckRunning) return cliCheckRunning;
    cliCheckRunning = runCliUpdateCheck({
      exec: async (bin, args, timeoutMs) => {
        const env = { ...process.env };
        delete env.ANTHROPIC_API_KEY;
        // stdin closed so `claude update` can never wait on a prompt
        const p = execFileAsync(bin, args, { timeout: timeoutMs, env });
        p.child.stdin?.end();
        const { stdout, stderr } = await p;
        return { stdout: String(stdout), stderr: String(stderr) };
      },
      claudeBin: resolveClaudeBin(),
      agyBin: resolveAgyBin(),
      codexBin: resolveCodexBin(),
      runClaudeUpdate,
      runCodexUpdate: runClaudeUpdate,
      load: () => parseCliVersionState(db.getSetting(CLI_VERSIONS_KEY)),
      save: (state) => db.setSetting(CLI_VERSIONS_KEY, JSON.stringify(state)),
      onClaudeChanged: (from, to) => {
        const r = markClaudeBinaryUpdated();
        console.log(
          `[bridge-server] claude ${from} -> ${to}: replaced ${r.recycled} idle warm worker(s), ${r.deferred} after their turn`
        );
        return `유휴 워커 ${r.recycled}개 교체, 실행 중 ${r.deferred}개는 턴 종료 후 교체`;
      },
      onAgyChanged: (from, to) => {
        const r = recycleAgyDaemon();
        console.log(`[bridge-server] agy ${from} -> ${to}: ACP daemon ${r}`);
        void getProvidersCatalog(true).catch(() => {});
        return r === "recycled"
          ? "ACP 데몬 재기동"
          : r === "deferred"
            ? "실행 중인 턴이 끝난 뒤 ACP 데몬 재기동"
            : "다음 턴부터 새 버전";
      },
      onCodexChanged: (from, to) => {
        console.log(`[bridge-server] codex ${from} -> ${to}: next turn uses the new binary`);
        // A new codex can ship a new model catalog: refresh the list and the default now.
        void getProvidersCatalog(true).catch(() => {});
        return "다음 턴부터 새 버전";
      },
      fetchNotes: (tool, from, to) =>
        fetchCliReleaseNotes(tool, from, to, {
          fetchText: async (url, headers) => {
            const res = await fetch(url, {
              headers: { "User-Agent": "bridge-cli-notes", ...headers },
              signal: AbortSignal.timeout(15_000),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.text();
          },
          agyChangelog: async () => {
            const { stdout } = await execFileAsync(resolveAgyBin(), ["changelog"], {
              timeout: 15_000,
              maxBuffer: 16 * 1024 * 1024,
            });
            return String(stdout);
          },
        }),
    })
      .then((out) => {
        if (out.changed.length > 0) orchestrator.emitGlobal({ type: "cli_versions_changed" });
        return out.state;
      })
      .finally(() => {
        cliCheckRunning = null;
      });
    return cliCheckRunning;
  };

  app.get("/api/cli-versions", (c) => {
    return c.json({
      state: parseCliVersionState(db.getSetting(CLI_VERSIONS_KEY)),
      claudeWorkers: getClaudeWorkerGenerationSummary(),
      agyAutoCompact: getAgyAutoCompactOverride(),
    });
  });

  app.post("/api/cli-versions/check", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { update?: boolean };
    const state = await runCliCheck(body.update !== false);
    return c.json({ state, claudeWorkers: getClaudeWorkerGenerationSummary() });
  });

  app.get("/api/fs/list", (c) => {
    const dir = c.req.query("dir");
    return c.json(listDirectories(dir || undefined));
  });

  const dataDir = process.env.BRIDGE_DATA_DIR
    ? path.resolve(process.env.BRIDGE_DATA_DIR)
    : path.resolve(process.cwd(), ".data");
  const uploadsDir = path.join(dataDir, "uploads");
  fs.mkdirSync(uploadsDir, { recursive: true });
  // 7일 이상 지난 임시 업로드 파일 정리 (기동 시 + 24시간 주기)
  const cleanupOldUploads = () => {
    try {
      const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
      db.forgetUploadsBefore(new Date(cutoff).toISOString());
      for (const name of fs.readdirSync(uploadsDir)) {
        const full = path.join(uploadsDir, name);
        const st = fs.statSync(full);
        if (st.isFile() && st.mtimeMs < cutoff) fs.rmSync(full, { force: true });
      }
    } catch {
      // ignore cleanup error
    }
  };
  cleanupOldUploads();
  const uploadsCleanupTimer = setInterval(cleanupOldUploads, 24 * 60 * 60 * 1000);
  uploadsCleanupTimer.unref?.();

  app.get("/api/events", (c) => {
    c.header("X-Accel-Buffering", "no");
    c.header("Cache-Control", "no-cache, no-transform");
    return streamSSE(c, async (stream) => {
      let closed = false;
      let resolveDone: (() => void) | null = null;
      let timer: ReturnType<typeof setInterval> | null = null;
      let unsub: (() => void) | null = null;

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
        if (unsub) {
          unsub();
          unsub = null;
        }
        resolveDone?.();
        resolveDone = null;
      };

      stream.onAbort(cleanup);
      // Flush SSE headers immediately so mobile browsers transition EventSource to OPEN in 1 RTT
      await stream.writeSSE({ event: "ping", data: "{}" }).catch(cleanup);
      if (closed) return;
      // Notices are for the user: they name sessions, bots and what came of their schedules.
      const agent = agentOf(c) !== undefined;
      unsub = orchestrator.subscribeGlobal((ev) => {
        if (closed || (agent && ev.type === "notify")) return;
        void stream.writeSSE({ event: ev.type, data: JSON.stringify(ev) }).catch(cleanup);
      });
      timer = setInterval(() => {
        if (closed) return;
        void stream.writeSSE({ event: "ping", data: "{}" }).catch(cleanup);
      }, 20_000);
      timer.unref?.();

      await new Promise<void>((resolve) => {
        if (closed) {
          resolve();
          return;
        }
        resolveDone = resolve;
      });
    });
  });

  // Speech from the message box. Programs of an agent are refused by refuseAgentCall: it costs money, and the text
  // would pass for something the user said.
  app.post("/api/voice/transcribe", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { threadId?: unknown; mime?: unknown; dataBase64?: unknown; lang?: unknown } | null;
    const thread = typeof body?.threadId === "string" ? db.getThread(body.threadId) : undefined;
    if (!thread) return c.json({ error: "세션을 찾을 수 없습니다." }, 404);
    try {
      const refused = voiceRefusal(db.isWorkThread(thread.id));
      if (refused) throw voiceError(refused);
      const audio = typeof body?.dataBase64 === "string" ? decodeUploadData(body.dataBase64) : null;
      if (!audio) throw voiceError("bad_audio");
      return c.json({ text: await transcribe(db, audio, String(body?.mime ?? ""), { lang: String(body?.lang ?? "") }) });
    } catch (err) {
      if (err instanceof VoiceError) return c.json({ error: err.message, code: err.code }, 422);
      throw err;
    }
  });

  app.post("/api/uploads", async (c) => {
    // Every refusal goes to server.log with the client address, so a failed phone upload can be traced afterwards
    const fail = (error: string, detail: string) => {
      console.warn(`[upload] 400 from ${clientIp(c) ?? "?"}: ${error} (${detail})`);
      return c.json({ error }, 400);
    };
    const body = (await c.req.json().catch(() => null)) as { name?: string; dataBase64?: string } | null;
    if (!body?.name || !body.dataBase64) {
      return fail("파일 이름과 데이터가 필요합니다.", body ? "missing name or data" : "unreadable body");
    }
    const rawExt = path.extname(body.name).toLowerCase();
    const buf = decodeUploadData(body.dataBase64);
    if (!buf) {
      return fail("파일 데이터를 읽지 못했습니다. 다시 첨부해 주세요.", `bad data, ext=${rawExt || "none"}, head=${body.dataBase64.slice(0, 32)}`);
    }
    const uploadMaxMB = getSettings().advanced.uploadMaxMB;
    if (buf.length > uploadMaxMB * 1024 * 1024) {
      return fail(`파일 크기는 ${uploadMaxMB}MB 이하여야 합니다.`, `${buf.length} bytes, ext=${rawExt || "none"}`);
    }
    const sniffedExt = sniffImageExt(buf, body.dataBase64);
    const ext = sniffedExt && (!rawExt || CONVERT_TO_JPEG_EXTS.has(sniffedExt))
      ? sniffedExt
      : rawExt || sniffedExt || ".png";
    if (!ALLOWED_UPLOAD_EXTS.has(ext)) {
      return fail(`허용되지 않은 파일 형식입니다: ${ext}`, `${buf.length} bytes`);
    }

    if (CONVERT_TO_JPEG_EXTS.has(ext)) {
      const tmpIn = path.join(uploadsDir, `${crypto.randomUUID()}-src${ext}`);
      const filename = `${crypto.randomUUID()}.jpg`;
      const outPath = path.join(uploadsDir, filename);
      try {
        fs.writeFileSync(tmpIn, buf);
        await convertImageToJpegWithSips(tmpIn, outPath);
        const stat = fs.statSync(outPath);
        db.nameUpload(filename, uploadShownName(body.name, ".jpg"));
        return c.json({
          filename,
          name: body.name,
          path: outPath,
          url: `/api/uploads/${filename}`,
          size: stat.size,
          isImage: true,
        });
      } catch (err) {
        return fail(
          `이미지 변환(${ext} -> .jpg)에 실패했습니다: ${err instanceof Error ? err.message : String(err)}`,
          `${buf.length} bytes`
        );
      } finally {
        try {
          fs.rmSync(tmpIn, { force: true });
        } catch {
          // ignore
        }
      }
    }

    const filename = `${crypto.randomUUID()}${ext}`;
    const fullPath = path.join(uploadsDir, filename);
    fs.writeFileSync(fullPath, buf);
    const storedSize = await downscaleUploadedImage(fullPath, ext, buf.length);
    db.nameUpload(filename, uploadShownName(body.name, ext));
    return c.json({
      filename,
      name: body.name,
      path: fullPath,
      url: `/api/uploads/${filename}`,
      size: storedSize,
      isImage: IMAGE_UPLOAD_EXTS.has(ext),
    });
  });

  /** `?w=600`: a smaller copy of a picture, when there is one worth sending. */
  const smaller = async (c: Context, file: string): Promise<Response | null> => {
    const wanted = Number(c.req.query("w") || 0);
    const thumb = wanted > 0 ? await thumbnail(file, wanted).catch(() => null) : null;
    if (!thumb) return null;
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = new Uint8Array(fs.readFileSync(thumb.file));
    } catch {
      // macOS empties the temporary folder when it likes. The original is still there.
      return null;
    }
    const headers = { ETag: `"${thumb.tag}"`, "Cache-Control": "private, no-cache", "Content-Security-Policy": "sandbox", "X-Content-Type-Options": "nosniff" };
    if (c.req.header("if-none-match") === headers.ETag) return new Response(null, { status: 304, headers });
    return new Response(bytes, { headers: { ...headers, "Content-Type": "image/jpeg" } });
  };

  app.get("/api/uploads/:filename", async (c) => {
    const raw = path.basename(c.req.param("filename"));
    const full = path.join(uploadsDir, raw);
    if (!fs.existsSync(full)) return c.json({ error: "파일을 찾을 수 없습니다." }, 404);
    const small = await smaller(c, full);
    if (small) return small;
    const ext = path.extname(raw).toLowerCase();
    const mime =
      ext === ".png"
        ? "image/png"
        : ext === ".jpg" || ext === ".jpeg"
          ? "image/jpeg"
          : ext === ".webp"
            ? "image/webp"
            : ext === ".gif"
              ? "image/gif"
              : "application/octet-stream";
    const st = fs.statSync(full);
    const body = Readable.toWeb(fs.createReadStream(full)) as unknown as BodyInit;
    return new Response(body, {
      headers: {
        "Content-Type": mime,
        "Content-Length": String(st.size),
        "Cache-Control": "private, max-age=86400",
      },
    });
  });

  // Nothing new begins in a session while it is being deleted (merging, compacting, going on ...). Messages wait.
  app.use("/api/threads/:id/*", async (c, next) => {
    const id = c.req.param("id");
    const what = c.req.path.split("/").slice(4).join("/");
    if (c.req.method === "GET" || !what || what === "messages" || !deletingThreads.has(id)) return next();
    return c.json({ error: ALREADY_DELETING }, 409);
  });

  app.get("/api/projects", (c) => {
    const botId = agentOf(c)?.botRoot?.bot_id;
    const hideWork = botId && !db.isWorkBot(botId);
    return c.json({ projects: db.listProjects().filter((p) => !hideWork || p.group_name !== "회사") });
  });

  app.post("/api/reorder", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      projects?: unknown;
      threads?: unknown;
    };
    const projectIds = Array.isArray(body.projects)
      ? body.projects.filter((x): x is string => typeof x === "string" && x.length > 0)
      : [];
    const threadIds = Array.isArray(body.threads)
      ? body.threads.filter((x): x is string => typeof x === "string" && x.length > 0)
      : [];
    if (projectIds.length > 0) {
      db.reorderProjects(projectIds);
    }
    if (threadIds.length > 0) {
      db.reorderThreads(threadIds);
    }
    if (projectIds.length > 0 || threadIds.length > 0) {
      orchestrator.emitGlobal({ type: "threads_changed" });
    }
    return c.json({ ok: true });
  });

  app.post("/api/projects", async (c) => {
    const body = (await c.req.json()) as {
      name?: string;
      cwd?: string;
      group_name?: ProjectGroup;
      default_mode?: ThreadMode;
      default_provider?: Provider;
    };
    if (!body.cwd || typeof body.cwd !== "string") {
      return c.json({ error: "cwd 경로가 필요합니다." }, 400);
    }
    const checkedDir = resolveInsideHomeDir(body.cwd);
    if (!checkedDir.ok) {
      return c.json({ error: checkedDir.error }, checkedDir.status);
    }
    const project = db.createProject({
      name: body.name || path.basename(checkedDir.realPath),
      cwd: checkedDir.realPath,
      group_name: isProjectGroup(body.group_name) ? body.group_name : undefined,
      default_mode: body.default_mode,
      default_provider: body.default_provider,
    });
    orchestrator.emitGlobal({ type: "projects_changed", projectId: project.id });
    return c.json({ project }, 201);
  });

  app.patch("/api/projects/:id", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json()) as {
      name?: string;
      group_name?: ProjectGroup;
      extra_dirs?: string[];
      instructions?: string;
      default_provider?: Provider;
    };
    let extraDirsJson: string | undefined;
    if (Array.isArray(body.extra_dirs)) {
      const home = fs.realpathSync(os.homedir());
      const cleaned: string[] = [];
      for (const raw of body.extra_dirs) {
        if (typeof raw !== "string" || !raw.trim()) continue;
        const expanded = raw.trim().startsWith("~/") ? path.join(home, raw.trim().slice(2)) : path.resolve(raw.trim());
        if (fs.existsSync(expanded) && fs.statSync(expanded).isDirectory()) {
          const real = fs.realpathSync(expanded);
          if ((real === home || real.startsWith(home + path.sep)) && !cleaned.includes(real)) {
            cleaned.push(real);
          }
        }
      }
      extraDirsJson = JSON.stringify(cleaned);
    }
    const updated = db.updateProject(id, {
      name: typeof body.name === "string" && body.name.trim() ? body.name.trim() : undefined,
      group_name: isProjectGroup(body.group_name) ? body.group_name : undefined,
      extra_dirs_json: extraDirsJson,
      instructions: typeof body.instructions === "string" ? body.instructions : undefined,
      default_provider:
        body.default_provider === "claude" || body.default_provider === "agy" || body.default_provider === "codex"
          ? body.default_provider
          : undefined,
    });
    if (!updated) return c.json({ error: "프로젝트를 찾을 수 없습니다." }, 404);
    orchestrator.emitGlobal({ type: "projects_changed", projectId: updated.id });
    return c.json({ project: updated });
  });

  app.get("/api/projects/:id/workspace", (c) => {
    const project = db.getProject(c.req.param("id"));
    if (!project) return c.json({ error: "프로젝트를 찾을 수 없습니다." }, 404);
    const details = listProjectWorkspaceDetails(project.cwd);
    let extraDirs: string[] = [];
    try {
      const parsed = JSON.parse(project.extra_dirs_json || "[]");
      if (Array.isArray(parsed)) extraDirs = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      extraDirs = [];
    }
    return c.json({ workspace: { ...details, extraDirs, instructions: project.instructions || "" } });
  });

  app.put("/api/projects/:id/claude-md", async (c) => {
    const project = db.getProject(c.req.param("id"));
    if (!project) return c.json({ error: "프로젝트를 찾을 수 없습니다." }, 404);
    const body = (await c.req.json()) as { content?: string };
    if (typeof body.content !== "string") return c.json({ error: "content 문자열이 필요합니다." }, 400);
    if (Buffer.byteLength(body.content, "utf8") > 200_000) {
      return c.json({ error: "CLAUDE.md 크기는 200KB를 초과할 수 없습니다." }, 413);
    }
    const realCwd = fs.existsSync(project.cwd) ? fs.realpathSync(project.cwd) : path.resolve(project.cwd);
    const target = path.join(realCwd, "CLAUDE.md");
    if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) {
      return c.json({ error: "심볼릭 링크 CLAUDE.md는 직접 덮어쓸 수 없습니다." }, 403);
    }
    fs.writeFileSync(target, body.content, "utf8");
    return c.json({ ok: true, path: target, bytes: Buffer.byteLength(body.content, "utf8") });
  });

  app.put("/api/projects/:id/memory", async (c) => {
    const project = db.getProject(c.req.param("id"));
    if (!project) return c.json({ error: "프로젝트를 찾을 수 없습니다." }, 404);
    const body = (await c.req.json()) as { name?: string; content?: string };
    const rawName = (body.name || "").trim();
    if (!rawName || rawName.includes("/") || rawName.includes("\\") || rawName.includes("..")) {
      return c.json({ error: "유효한 메모리 파일 이름이 필요합니다." }, 400);
    }
    const safeName = rawName.endsWith(".md") ? rawName : `${rawName}.md`;
    if (typeof body.content !== "string") return c.json({ error: "content 문자열이 필요합니다." }, 400);
    if (Buffer.byteLength(body.content, "utf8") > 200_000) {
      return c.json({ error: "메모리 파일 크기는 200KB를 초과할 수 없습니다." }, 413);
    }
    const details = listProjectWorkspaceDetails(project.cwd);
    fs.mkdirSync(details.memoryDir, { recursive: true });
    const target = path.join(details.memoryDir, safeName);
    if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) {
      return c.json({ error: "심볼릭 링크 메모리 파일은 직접 덮어쓸 수 없습니다." }, 403);
    }
    fs.writeFileSync(target, body.content, "utf8");
    return c.json({ ok: true, name: safeName, path: target });
  });

  app.get("/api/import/claude-code", (c) => {
    const preview = discoverClaudeCodeProjects();
    return c.json({ preview });
  });

  app.post("/api/import/claude-code", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      importPresets?: boolean;
      importExtraFolders?: boolean;
      importSchedules?: boolean;
    };
    const preview = discoverClaudeCodeProjects();
    const doPresets = body.importPresets !== false;
    const doExtras = body.importExtraFolders !== false;
    const doSchedules = body.importSchedules !== false;

    const importedProjects: string[] = [];
    const updatedExtras: string[] = [];
    const importedSchedules: string[] = [];

    if (doPresets) {
      for (const preset of preview.presets) {
        if (!preset.exists) continue;
        const existing = db.listProjects().find((p) => p.cwd === preset.cwd);
        if (!existing) {
          db.createProject({
            name: preset.name,
            cwd: preset.cwd,
            extra_dirs: preset.extraFolders,
            default_provider: "claude",
          });
          importedProjects.push(preset.name);
        }
      }
    }

    if (doExtras) {
      for (const proj of db.listProjects()) {
        const discovered = preview.extraFoldersByCwd[proj.cwd] ?? [];
        if (discovered.length === 0) continue;
        let current: string[] = [];
        try {
          const parsed = JSON.parse(proj.extra_dirs_json || "[]");
          if (Array.isArray(parsed)) current = parsed.filter((x): x is string => typeof x === "string");
        } catch {
          current = [];
        }
        const merged = Array.from(new Set([...current, ...discovered]));
        if (merged.length > current.length) {
          db.updateProject(proj.id, { extra_dirs_json: JSON.stringify(merged) });
          updatedExtras.push(`${proj.name} (+${merged.length - current.length})`);
        }
      }
    }

    if (doSchedules) {
      const existingSchedNames = new Set(db.listSchedules().map((s) => s.name));
      for (const task of preview.scheduledTasks) {
        if (existingSchedNames.has(task.displayName)) continue;
        const normCwd = fs.existsSync(task.cwd) ? fs.realpathSync(task.cwd) : path.resolve(task.cwd);
        let proj = db.listProjects().find((p) => p.cwd === normCwd);
        if (!proj && fs.existsSync(normCwd)) {
          proj = db.createProject({ name: path.basename(normCwd), cwd: normCwd, default_provider: "claude" });
        }
        if (!proj) continue;
        db.createSchedule({
          name: task.displayName,
          project_id: proj.id,
          prompt: task.prompt,
          interval_minutes: task.intervalMinutes,
          daily_time: task.dailyTime,
          enabled: task.enabled,
        });
        existingSchedNames.add(task.displayName);
        importedSchedules.push(task.displayName);
      }
    }

    orchestrator.emitGlobal({ type: "projects_changed" });
    return c.json({
      ok: true,
      importedProjects,
      updatedExtras,
      importedSchedules,
    });
  });

  app.delete("/api/projects/:id", async (c) => {
    const id = c.req.param("id");
    const project = db.getProject(id);
    if (!project) return c.json({ ok: true });
    const refusal = async (stopped = false) => {
      const users = db.listBots().filter((b) => b.project_id === id);
      if (users.length > 0) {
        return { error: `이 프로젝트를 쓰는 봇이 있습니다: ${users.map((b) => b.name).join(", ")}. 봇의 프로젝트를 바꾸거나 봇을 지운 뒤 제거해 주세요.` };
      }
      return c.req.query("force") === "1" ? null : worktreeRefusal(project, db.listThreads(id), stopped);
    };
    const refused = await refusal();
    if (refused) return c.json(refused, 409);
    const stopped = new Set<string>();
    const others = () => db.listThreads(id).filter((t) => !stopped.has(t.id));
    try {
      // Until they stand still they go on writing and may open further sessions: looked at again after that.
      do {
        for (let more = others(); more.length > 0; more = others()) {
          if (more.some((t) => deletingThreads.has(t.id))) return c.json({ error: ALREADY_DELETING }, 409);
          for (const t of more) stopped.add(t.id), deletingThreads.add(t.id);
          await Promise.all(more.map((t) => stopForDeletion(t.id)));
        }
        const late = await refusal(true);
        if (late) return c.json(late, 409);
      } while (others().length > 0);
      // The records first, at once: nothing can begin in a session that is gone, while its folder is taken away.
      const threads = db.listThreads(id);
      db.deleteProject(id);
      for (const t of threads) forgetThread(t.id);
      orchestrator.cleanupProject(id);
      for (const t of threads) {
        if (t.worktree_path) await removeThreadWorktree(project.cwd, t.worktree_path, t.worktree_branch);
      }
    } finally {
      for (const t of stopped) endDeletion(t);
    }
    orchestrator.emitGlobal({ type: "projects_changed", projectId: id });
    orchestrator.emitGlobal({ type: "threads_changed" });
    return c.json({ ok: true });
  });

  app.get("/api/projects/:id/git", async (c) => {
    const project = db.getProject(c.req.param("id"));
    if (!project) return c.json({ error: "프로젝트를 찾을 수 없습니다." }, 404);
    const threadId = c.req.query("threadId");
    const thread = threadId ? db.getThread(threadId) : undefined;
    const snapshot = await getGitSnapshot(thread?.worktree_path || project.cwd);
    return c.json(snapshot);
  });

  app.get("/api/projects/:id/files", async (c) => {
    const project = db.getProject(c.req.param("id"));
    if (!project) return c.json({ error: "프로젝트를 찾을 수 없습니다." }, 404);
    const threadId = c.req.query("threadId");
    const thread = threadId ? db.getThread(threadId) : undefined;
    const q = c.req.query("q") || "";
    const files = await listProjectFiles(thread?.worktree_path || project.cwd, q, 40);
    return c.json({ files });
  });

  app.get("/api/projects/:id/env", (c) => {
    const project = db.getProject(c.req.param("id"));
    if (!project) return c.json({ error: "프로젝트를 찾을 수 없습니다." }, 404);
    const report = inspectProjectEnv(project.cwd, orchestrator.getRuntimeMetas(project.id));
    return c.json(report);
  });

  app.get("/api/projects/:id/claude-sessions", (c) => {
    const project = db.getProject(c.req.param("id"));
    if (!project) return c.json({ error: "프로젝트를 찾을 수 없습니다." }, 404);
    // A transcript is listed with its first message, which for a bot holds its role and memory.
    const hidden = hiddenBots(db, agentOf(c));
    const bots = db.listBots().filter((b) => hidden(b.id));
    if (bots.length > 0 && (db.isWorkProject(project.id) || bots.some((b) => b.project_id === project.id))) return c.json({ sessions: [] });
    const own = new Set(db.listThreads().filter((t) => hidden(t.bot_id)).map((t) => t.primary_sid));
    const sessions = listLocalClaudeSessions(project.cwd).filter((s) => !own.has(s.sessionId));
    return c.json({ sessions });
  });

  app.get("/api/threads", (c) => {
    const projectId = c.req.query("projectId");
    const queues = messageQueue.byThread();
    const botRoot = agentOf(c)?.botRoot;
    const listed = db.listThreads(projectId || undefined).filter((t) => !botRoot || inBotTree(db, botRoot, t.id));
    const hidden = hiddenBots(db, agentOf(c));
    const threads = listed.map((t) => {
      if (hidden(t.bot_id)) return { ...hiddenThread(t), running: orchestrator.isRunning(t.id), waitingApproval: orchestrator.hasPendingPermission(t.id), queued: [], subagents: [] };
      const running = orchestrator.isRunning(t.id);
      const liveMeta = running ? orchestrator.getLiveRunMeta(t.id) : { runStartedAt: null, liveTool: null };
      return {
        ...t,
        running,
        partnerRunning: orchestrator.isPartnerBusy(t.id),
        compacting: getThreadCompacting(t.id),
        runStartedAt: liveMeta.runStartedAt,
        liveTool: liveMeta.liveTool,
        queued: queues.get(t.id) ?? [],
        waitingApproval: orchestrator.hasPendingPermission(t.id),
        nextScheduleAt: t.archived ? null : db.crons.nextAt(t.id),
        subagents: running ? orchestrator.getLiveSubagents(t.id) : [],
      };
    });
    return c.json({ threads });
  });

  app.post("/api/threads", async (c) => {
    const body = (await c.req.json()) as {
      project_id?: string;
      title?: string;
      mode?: ThreadMode;
      primary_provider?: Provider;
      primary_model?: string;
      primary_effort?: EffortLevel;
      verifier_provider?: Provider;
      verifier_model?: string;
      verifier_effort?: EffortLevel;
      auto_verify?: boolean;
      allow_tests?: boolean;
      verify_recipient?: "agent" | "user";
      claude_perm_mode?: ClaudePermMode;
      pinned?: boolean;
      parent_thread_id?: string | null;
      use_worktree?: boolean;
    };
    if (!body.project_id) return c.json({ error: "project_id가 필요합니다." }, 400);
    const project = db.getProject(body.project_id);
    if (!project) return c.json({ error: "프로젝트를 찾을 수 없습니다." }, 404);

    let parentThreadId: string | null = null;
    if (typeof body.parent_thread_id === "string" && body.parent_thread_id.trim()) {
      const parent = db.getThread(body.parent_thread_id.trim());
      if (parent) parentThreadId = parent.id;
    }

    // An agent does not choose more rights than the user's default for new sessions. Work handed on below a bot also
    // never gets more than the session it comes from.
    const agent = agentOf(c);
    const above = agent && parentThreadId ? personalBotAbove(db, parentThreadId) : null;
    if (above && !(agent?.threadId && inBotTree(db, above, agent.threadId)) && (db.isWorkProject(project.id) || (agent?.threadId && db.isWorkThread(agent.threadId)))) {
      return c.json({ error: "회사 일을 개인 봇의 대화 아래에 둘 수 없습니다." }, 403);
    }
    const from = agent?.botRoot ? agent.thread : null;
    if (from) {
      const primary = isProvider(body.primary_provider) ? body.primary_provider : project.default_provider;
      const refused = refuseHandOff(from, primary);
      if (refused) return c.json({ error: refused }, 403);
    }
    const wantedMode = isClaudePermMode(body.claude_perm_mode) ? body.claude_perm_mode : undefined;
    const usual = getSettings().models.claudePermMode;
    let permMode = agent ? narrowerMode(wantedMode ?? usual, usual) : wantedMode;
    if (from) permMode = narrowerMode(permMode ?? usual, from.claude_perm_mode);

    let worktreePath: string | null = null;
    let worktreeBranch: string | null = null;
    if (body.use_worktree) {
      try {
        const slug = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const wt = await createThreadWorktree(project.cwd, slug);
        worktreePath = wt.worktreePath;
        worktreeBranch = wt.branch;
      } catch (err) {
        return c.json(
          { error: `git worktree 생성 실패: ${err instanceof Error ? err.message : String(err)}` },
          400
        );
      }
    }

    const thread = db.createThread({
      project_id: body.project_id,
      title: body.title,
      // Neon and Codex review without asking what they read: a bot must not learn through a review what it may not see.
      mode: from && body.verifier_provider !== "claude" ? "single" : isThreadMode(body.mode) ? body.mode : undefined,
      primary_provider: isProvider(body.primary_provider) ? body.primary_provider : undefined,
      primary_model: typeof body.primary_model === "string" ? body.primary_model : undefined,
      primary_effort: isEffortLevel(body.primary_effort) ? body.primary_effort : undefined,
      verifier_provider: isProvider(body.verifier_provider) ? body.verifier_provider : undefined,
      verifier_model: typeof body.verifier_model === "string" ? body.verifier_model : undefined,
      verifier_effort: isEffortLevel(body.verifier_effort) ? body.verifier_effort : undefined,
      auto_verify: body.auto_verify,
      allow_tests: body.allow_tests,
      verify_recipient: body.verify_recipient === "user" ? "user" : body.verify_recipient === "agent" ? "agent" : undefined,
      claude_perm_mode: permMode,
      pinned: body.pinned,
      parent_thread_id: parentThreadId,
      worktree_path: worktreePath,
      worktree_branch: worktreeBranch,
    });
    orchestrator.emitGlobal({ type: "threads_changed", threadId: thread.id });
    return c.json({ thread: { ...thread, running: false } }, 201);
  });

  const SUBAGENT_TOOLS = new Set(["invoke_subagent", "Agent", "Task"]);

  function stripToolDetails(rawJson: string): string {
    if (!rawJson || rawJson === "[]" || (!rawJson.includes('"detail"') && !rawJson.includes('"signature"'))) {
      return rawJson;
    }
    try {
      const arr = JSON.parse(rawJson) as Array<Record<string, unknown>>;
      if (!Array.isArray(arr)) return rawJson;
      return JSON.stringify(
        arr.map(({ id, name, summary, status, detail }) =>
          typeof name === "string" && SUBAGENT_TOOLS.has(name) && typeof detail === "string"
            ? { id, name, summary, status, detail: detail.slice(0, 1200) }
            : { id, name, summary, status }
        )
      );
    } catch {
      return rawJson;
    }
  }

  /**
   * A turn for a client that asks for the rest when it is unfolded (`lean=1`, the iPhone app): counts in place of a
   * finished turn's tools, no thinking. What a running turn does is shown as it goes, so its tools stay.
   */
  const leanTurn = (turn: TurnRecord) => {
    const slim = { ...turn, thinking_text: "", has_thinking: turn.thinking_text.length > 0 };
    if (turn.role === "user" || turn.role === "system" || turn.status === "running") return { ...slim, tool_events_json: stripToolDetails(turn.tool_events_json) };
    let events: Array<{ status?: string }> = [];
    try {
      const parsed = JSON.parse(turn.tool_events_json || "[]");
      if (Array.isArray(parsed)) events = parsed;
    } catch {
      // shown as a turn without tools
    }
    return { ...slim, tool_events_json: "[]", tool_count: events.length, tool_errors: events.filter((e) => e?.status === "error").length };
  };

  /** What `lean=1` left out of one turn. */
  app.get("/api/threads/:id/turns/:turnId", (c) => {
    const turn = db.getTurn(c.req.param("turnId"));
    if (!turn || turn.thread_id !== c.req.param("id")) return c.json({ error: "이 메시지를 찾을 수 없습니다." }, 404);
    const live = turn.status === "running" ? orchestrator.getLiveTurnOverlay(turn.id) : undefined;
    const now = { ...turn, ...(live ?? {}) };
    return c.json({ turn: { ...now, tool_events_json: stripToolDetails(now.tool_events_json) } });
  });

  app.get("/api/threads/:id", (c) => {
    const id = c.req.param("id");
    const thread = db.getThread(id);
    if (!thread) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    const project = db.getProject(thread.project_id);
    const rawLimit = Number(c.req.query("turnLimit"));
    const hasLimit = Number.isInteger(rawLimit) && rawLimit > 0;
    const boundedLimit = hasLimit ? Math.min(rawLimit, 5000) : 0;
    const lean = c.req.query("lean") === "1";
    // Older turns, a page at a time. Only the turns: everything else about the session is in the first answer.
    const before = c.req.query("before");
    if (before) {
      const page = db.listTurnsBefore(id, before, boundedLimit || 60);
      return c.json({
        turns: page.turns.map((t) => {
          // A message sent into a running turn leaves that turn above it.
          const now = t.status === "running" ? { ...t, ...(orchestrator.getLiveTurnOverlay(t.id) ?? {}) } : t;
          return lean ? leanTurn(now) : { ...now, tool_events_json: stripToolDetails(now.tool_events_json) };
        }),
        hasMoreTurns: page.hasMore,
      });
    }
    const turnPage = hasLimit
      ? db.listRecentTurns(id, boundedLimit)
      : (() => {
          const all = db.listTurns(id);
          return { turns: all, totalTurns: all.length, hasMore: false };
        })();
    const turns = turnPage.turns.map((t) => {
      const base = t.status === "running" ? { ...t, ...(orchestrator.getLiveTurnOverlay(t.id) ?? {}) } : t;
      if (lean) return leanTurn(base);
      return {
        ...base,
        tool_events_json: stripToolDetails(base.tool_events_json),
      };
    });
    const handoffs = db.listHandoffs(id);
    return c.json({
      thread: {
        ...thread,
        running: orchestrator.isRunning(id),
        partnerRunning: orchestrator.isPartnerBusy(id),
        compacting: getThreadCompacting(id),
        waitingApproval: orchestrator.hasPendingPermission(id),
        subagents: orchestrator.isRunning(id) ? orchestrator.getLiveSubagents(id) : [],
        queued: messageQueue.list(id),
      },
      project,
      turns,
      totalTurns: turnPage.totalTurns,
      hasMoreTurns: turnPage.hasMore,
      handoffs,
      links: db.listSessionLinks(id),
      pendingPermissions: orchestrator.getPendingPermissions(id),
      interruption: db.resume.view(id),
      // Read by windows from before 12/25. Always empty.
      decisionFlags: [],
      surfaces: db.listSurfaces(id),
      watchdogAlert: orchestrator.getWatchdogAlert(id),
      diagnostics: diagnosticsByThread.get(id) ?? null,
    });
  });

  app.post("/api/threads/:id/diagnostics/run", async (c) => {
    const id = c.req.param("id");
    const thread = db.getThread(id);
    if (!thread) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    const project = db.getProject(thread.project_id);
    if (!project) return c.json({ error: "프로젝트를 찾을 수 없습니다." }, 404);
    const cwd = thread.worktree_path || project.cwd;
    const git = await getGitSnapshot(cwd).catch(() => null);
    const report = await (git?.isGit ? diagnosticsAfterTurn(cwd, git, { asked: true }) : runProjectDiagnostics(cwd));
    if (!db.getThread(id)) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    if (report) {
      diagnosticsByThread.set(id, report);
    } else {
      diagnosticsByThread.delete(id);
    }
    orchestrator.emitDiagnostics(id, report);
    return c.json({ ok: true, diagnostics: report });
  });

  app.post("/api/threads/:id/watchdog/dismiss", (c) => {
    const id = c.req.param("id");
    if (!db.getThread(id)) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    orchestrator.dismissWatchdogAlert(id);
    return c.json({ ok: true });
  });

  app.get("/api/threads/:id/surfaces", (c) => {
    const id = c.req.param("id");
    if (!db.getThread(id)) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    const includeDismissed = c.req.query("includeDismissed") === "1";
    return c.json({ surfaces: db.listSurfaces(id, includeDismissed) });
  });

  app.post("/api/threads/:id/surfaces", async (c) => {
    const id = c.req.param("id");
    if (!db.getThread(id)) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    const body = (await c.req.json().catch(() => ({}))) as {
      surfaceId?: string;
      mode?: "upsert" | "patch" | "remove";
      title?: string;
      kind?: string;
      fallbackText?: string;
      turnId?: string;
      nodes?: unknown;
      appendNodes?: unknown;
    };
    const surfaceId = sanitizeSurfaceId(body.surfaceId);
    if (!surfaceId) {
      return c.json({ error: "유효한 surfaceId(영문, 숫자, ., _, :, - 최대 64자)가 필요합니다." }, 400);
    }

    const mode = body.mode === "remove" || body.mode === "patch" ? body.mode : "upsert";
    if (mode === "remove") {
      db.removeSurface(id, surfaceId);
      orchestrator.emitSurfaceRemoved(id, surfaceId);
      return c.json({ ok: true, removed: true, surfaceId });
    }

    const existing = db.getSurface(id, surfaceId);
    let nextNodes =
      body.nodes !== undefined
        ? sanitizeSurfaceNodes(body.nodes)
        : existing
          ? parseSurfaceNodes(existing.nodes_json)
          : [];
    if (mode === "patch" && body.appendNodes !== undefined) {
      const extra = sanitizeSurfaceNodes(body.appendNodes);
      nextNodes = sanitizeSurfaceNodes([...nextNodes, ...extra]);
    }
    const fallbackText =
      typeof body.fallbackText === "string"
        ? body.fallbackText.trim().slice(0, 4000)
        : (existing?.fallback_text ?? "");
    if (nextNodes.length === 0 && !fallbackText) {
      return c.json({ error: "유효한 nodes 또는 fallbackText가 하나 이상 필요합니다." }, 400);
    }

    const title =
      typeof body.title === "string"
        ? body.title.trim().slice(0, 140)
        : (existing?.title ?? surfaceId);
    const kind = body.kind !== undefined ? sanitizeSurfaceKind(body.kind) : (existing?.kind ?? "card");
    const lastAssistantTurn = db.listTurns(id).filter((t) => t.role !== "user").pop();
    const resolvedTurnId =
      typeof body.turnId === "string" && body.turnId.trim()
        ? body.turnId.trim()
        : (existing?.turn_id ?? orchestrator.getLiveTurnId(id) ?? lastAssistantTurn?.id ?? null);

    const surface = db.upsertSurface({
      thread_id: id,
      turn_id: resolvedTurnId,
      surface_id: surfaceId,
      title,
      kind,
      fallback_text: fallbackText,
      nodes_json: JSON.stringify(nextNodes),
      status: "active",
    });
    orchestrator.emitSurfaceUpsert(id, surface);
    return c.json({ ok: true, surface }, existing ? 200 : 201);
  });

  app.post("/api/threads/:id/surfaces/:surfaceId/action", async (c) => {
    const id = c.req.param("id");
    const rawSurfaceId = c.req.param("surfaceId");
    const surfaceId = sanitizeSurfaceId(rawSurfaceId);
    if (!surfaceId) return c.json({ error: "유효하지 않은 surfaceId입니다." }, 400);
    const thread = db.getThread(id);
    if (!thread) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    const surface = db.getSurface(id, surfaceId);
    if (!surface) return c.json({ error: "Surface를 찾을 수 없습니다." }, 404);

    const body = (await c.req.json().catch(() => ({}))) as {
      type?: "toggle_check" | "dismiss" | "trigger";
      itemId?: string;
      checked?: boolean;
      actionId?: string;
      note?: string;
    };
    const actionType = body.type ?? "trigger";
    const curState = parseSurfaceState(surface.state_json);

    if (actionType === "dismiss") {
      const updated = db.updateSurfaceState(id, surfaceId, JSON.stringify(curState), "dismissed");
      orchestrator.emitSurfaceRemoved(id, surfaceId);
      return c.json({ ok: true, dismissed: true, surface: updated });
    }

    if (actionType === "toggle_check") {
      const itemId = typeof body.itemId === "string" ? body.itemId.trim().slice(0, 60) : "";
      if (!itemId || typeof body.checked !== "boolean") {
        return c.json({ error: "itemId와 checked(boolean)가 필요합니다." }, 400);
      }
      const nextState = {
        ...curState,
        checked: { ...(curState.checked ?? {}), [itemId]: body.checked },
      };
      const updated = db.updateSurfaceState(id, surfaceId, JSON.stringify(nextState));
      if (updated) orchestrator.emitSurfaceUpsert(id, updated);
      return c.json({ ok: true, surface: updated });
    }

    const actionId = typeof body.actionId === "string" ? body.actionId.trim() : "";
    if (!actionId) return c.json({ error: "actionId가 필요합니다." }, 400);
    const nodes = parseSurfaceNodes(surface.nodes_json);
    const found = findSurfaceAction(nodes, actionId);
    if (!found) return c.json({ error: "해당 액션을 찾을 수 없습니다." }, 404);

    const nextState = {
      ...curState,
      lastAction: { actionId: found.id, label: found.label, at: new Date().toISOString() },
    };
    const updated = db.updateSurfaceState(id, surfaceId, JSON.stringify(nextState)) ?? surface;
    orchestrator.emitSurfaceUpsert(id, updated);

    const prompt = formatSurfaceActionPrompt({
      surface: updated,
      action: found,
      note: typeof body.note === "string" ? body.note : undefined,
    });

    const wasRunning = orchestrator.isRunning(id);
    const compacting = compactingThreads.has(id);
    const canSteer = wasRunning && orchestrator.canSteer(id, "primary");

    if (compacting || (wasRunning && !canSteer) || (!wasRunning && orchestrator.pausing)) {
      const queued = messageQueue.enqueue(id, {
        prompt,
        target: "primary",
        attachments: [],
        autoVerify: null,
        source: "user",
        sourceThreadId: null,
      });
      return c.json(
        {
          ok: true,
          surface: updated,
          dispatched: queued.dispatched,
          queued: !queued.dispatched,
          position: queued.dispatched ? 0 : queued.position,
        },
        202
      );
    }

    void orchestrator
      .sendUserMessage(id, prompt, {
        target: "primary",
        steer: canSteer,
      })
      .catch((err) => {
        console.error("[orchestrator] surface action sendUserMessage error:", err);
      });

    return c.json({ ok: true, surface: updated, dispatched: true, queued: false, steered: canSteer }, 202);
  });

  /** Asked by phone apps and windows from before 12/25; there is nothing left to dismiss. */
  app.post("/api/threads/:id/decision-flags/dismiss", (c) => {
    if (!db.getThread(c.req.param("id"))) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    return c.json({ ok: true, decisionFlags: [] });
  });

  // Called by the bridge MCP server after a spawn/send/close succeeded: :id is the calling session. The line is
  // attached to the caller's streaming turn so its transcript shows "-> <session>" where the tool call happened.
  app.post("/api/threads/:id/session-links", async (c) => {
    const id = c.req.param("id");
    const caller = db.getThread(id);
    if (!caller) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    const body = (await c.req.json().catch(() => ({}))) as {
      action?: string;
      targetThreadId?: string;
      targetTitle?: string;
      queued?: boolean;
      position?: number;
      queueId?: string;
    };
    const action = body.action === "spawn" || body.action === "send" || body.action === "close" ? body.action : null;
    const targetId = typeof body.targetThreadId === "string" ? body.targetThreadId.trim() : "";
    const queueId = typeof body.queueId === "string" ? body.queueId.trim() : "";
    if (!action || !targetId) return c.json({ error: "action과 targetThreadId가 필요합니다." }, 400);
    const target = db.getThread(targetId);
    const lastTurn = db.listTurns(id).filter((t) => t.role !== "user").pop();
    const link = db.insertSessionLink({
      thread_id: id,
      turn_id: orchestrator.getLiveTurnId(id) ?? lastTurn?.id ?? null,
      action,
      target_thread_id: targetId,
      target_title: (target?.title || (typeof body.targetTitle === "string" ? body.targetTitle : "") || "").slice(0, 200),
      queued: body.queued ? 1 : 0,
      position: typeof body.position === "number" && Number.isFinite(body.position) ? body.position : null,
      queue_id: queueId || null,
      // Already gone from the target's queue (sent or pulled before this line was recorded): delivered now.
      delivered_at:
        queueId && body.queued && !messageQueue.list(targetId).some((m) => m.id === queueId)
          ? new Date().toISOString()
          : null,
    });
    orchestrator.emitSessionLink(link);
    return c.json({ ok: true, link });
  });

  // bridge_check_inbox: the calling session pulls what other sessions sent it (queued session messages and
  // undelivered child reports) during a long turn. Only its own inbox; messages the user queued are left alone.
  app.post("/api/threads/:id/inbox", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as { callerThreadId?: string };
    if (typeof body.callerThreadId !== "string" || body.callerThreadId.toLowerCase() !== id.toLowerCase()) {
      return c.json({ error: "자기 세션의 받은 메시지만 확인할 수 있습니다." }, 403);
    }
    if (!db.getThread(id)) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    const items: Array<{
      kind: "session" | "child_report";
      fromThreadId: string | null;
      fromTitle: string | null;
      status?: string;
      receivedAt: string;
      text: string;
    }> = [];
    for (const msg of messageQueue.takeFromSessions(id)) {
      const from = msg.sourceThreadId ? db.getThread(msg.sourceThreadId) : undefined;
      orchestrator.recordInboxMessage(id, { prompt: msg.prompt, sourceThreadId: msg.sourceThreadId, sourceKind: "session" });
      items.push({
        kind: "session",
        fromThreadId: msg.sourceThreadId,
        fromTitle: from?.title ?? null,
        receivedAt: msg.createdAt,
        text: msg.prompt,
      });
    }
    const reports = orchestrator.parentReports.take(id);
    if (reports.length > 0) {
      orchestrator.recordInboxMessage(id, {
        prompt: buildParentReportPrompt(reports),
        sourceThreadId: reports[0].childThreadId,
        sourceKind: "child_report",
      });
      for (const r of reports) {
        items.push({
          kind: "child_report",
          fromThreadId: r.childThreadId,
          fromTitle: r.childTitle,
          status: r.status,
          receivedAt: r.createdAt,
          text: summarizeReportText(r.text || ""),
        });
      }
    }
    items.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
    return c.json({ messages: items });
  });

  app.get("/api/threads/:id/context", (c) => {
    const id = c.req.param("id");
    const thread = db.getThread(id);
    if (!thread) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    const project = db.getProject(thread.project_id);
    const cwd = thread.worktree_path || project?.cwd || process.cwd();
    const recentUsageRows = db.listRecentPrimaryUsageJson(id, 8);
    type LatestUsageShape = {
      context_used?: number;
      context_size?: number;
      input_tokens?: number;
      output_tokens?: number;
      cache_read_tokens?: number;
      thinking_tokens?: number;
    };
    let latestUsage: LatestUsageShape | null = null;
    for (const raw of recentUsageRows) {
      try {
        const parsed = JSON.parse(raw) as LatestUsageShape | null;
        if (parsed && (parsed.context_used || parsed.input_tokens || parsed.cache_read_tokens)) {
          latestUsage = parsed;
          break;
        }
      } catch {
        // ignore
      }
    }
    const report = inspectThreadContext({
      cwd,
      provider: thread.primary_provider,
      model: thread.primary_model,
      sessionId: thread.primary_sid,
      latestUsage,
    });
    return c.json({ context: report });
  });

  app.get("/api/threads/:id/artifacts", (c) => {
    const id = c.req.param("id");
    const thread = db.getThread(id);
    if (!thread) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    const project = db.getProject(thread.project_id);
    const cwd = thread.worktree_path || project?.cwd || process.cwd();
    const turns = db.listTurns(id);
    const artifacts = collectThreadArtifacts(turns, cwd);
    return c.json({ artifacts });
  });

  app.patch("/api/threads/:id", async (c) => {
    const id = c.req.param("id");
    const existing = db.getThread(id);
    if (!existing) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    const body = (await c.req.json()) as Record<string, unknown>;
    const nextPrimaryProvider = isProvider(body.primary_provider) ? body.primary_provider : undefined;
    const nextVerifierProvider = isProvider(body.verifier_provider) ? body.verifier_provider : undefined;

    const nextParentThreadId =
      body.parent_thread_id === null
        ? null
        : typeof body.parent_thread_id === "string" && body.parent_thread_id.trim() && body.parent_thread_id.trim() !== id
          ? db.getThread(body.parent_thread_id.trim())?.id
          : undefined;

    const updated = db.updateThread(id, {
      title: typeof body.title === "string" ? body.title : undefined,
      parent_thread_id: nextParentThreadId,
      mode: isThreadMode(body.mode) ? body.mode : undefined,
      primary_provider: nextPrimaryProvider,
      primary_model: typeof body.primary_model === "string" ? body.primary_model : undefined,
      primary_effort: isEffortLevel(body.primary_effort) ? body.primary_effort : undefined,
      primary_sid:
        nextPrimaryProvider && nextPrimaryProvider !== existing.primary_provider ? null : undefined,
      verifier_provider: nextVerifierProvider,
      verifier_model: typeof body.verifier_model === "string" ? body.verifier_model : undefined,
      verifier_effort: isEffortLevel(body.verifier_effort) ? body.verifier_effort : undefined,
      verifier_sid:
        nextVerifierProvider && nextVerifierProvider !== existing.verifier_provider ? null : undefined,
      auto_verify: typeof body.auto_verify === "boolean" ? (body.auto_verify ? 1 : 0) : undefined,
      allow_tests: typeof body.allow_tests === "boolean" ? (body.allow_tests ? 1 : 0) : undefined,
      verify_recipient:
        body.verify_recipient === "agent" || body.verify_recipient === "user"
          ? body.verify_recipient
          : undefined,
      claude_perm_mode: isClaudePermMode(body.claude_perm_mode) ? body.claude_perm_mode : undefined,
      pinned: typeof body.pinned === "boolean" ? (body.pinned ? 1 : 0) : undefined,
      archived: typeof body.archived === "boolean" ? (body.archived ? 1 : 0) : undefined,
    });
    if (!updated) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    if (updated.primary_provider !== existing.primary_provider) forgetCut(id);
    // Another agent in the seat is not the one that is answering.
    if (updated.mode !== "pair" || updated.verifier_provider !== existing.verifier_provider) orchestrator.abortPartner(id);
    orchestrator.emitThreadUpdated(updated);
    if (updated.mode !== existing.mode) {
      orchestrator.neonMark(id, updated.mode === "pair", updated.mode === "pair" ? updated.verifier_provider : existing.verifier_provider);
      if (updated.mode === "pair") messageQueue.drain(id, "verifier");
    }
    const shown = updated && hiddenBots(db, agentOf(c))(updated.bot_id) ? hiddenThread(updated) : updated;
    return c.json({ thread: { ...shown, running: orchestrator.isRunning(id), partnerRunning: orchestrator.isPartnerBusy(id) } });
  });

  app.post("/api/threads/:id/auto-title", async (c) => {
    const id = c.req.param("id");
    const existing = db.getThread(id);
    if (!existing) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    const turns = db.listTurns(id);
    const firstUser = turns.find((t) => t.role === "user")?.prompt || existing.title;
    const firstReply = turns.find((t) => t.role === "primary" && t.response)?.response || "";
    const smart = await generateSmartSessionTitle(firstUser, firstReply);
    if (!smart) return c.json({ error: "자동 제목 생성에 실패했습니다." }, 500);
    const updated = db.updateThread(id, { title: smart });
    if (updated) {
      orchestrator.emitThreadUpdated(updated);
    }
    return c.json({ thread: { ...(updated ?? existing), running: orchestrator.isRunning(id) }, title: smart });
  });

  app.get("/api/threads/:id/worktree/merge-preview", async (c) => {
    const id = c.req.param("id");
    const thread = db.getThread(id);
    if (!thread) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    if (!thread.worktree_path || !thread.worktree_branch) {
      return c.json({ error: "워크트리로 격리된 세션이 아닙니다." }, 400);
    }
    const project = db.getProject(thread.project_id);
    if (!project) return c.json({ error: "프로젝트를 찾을 수 없습니다." }, 404);
    try {
      const preview = await previewWorktreeMerge(project.cwd, thread.worktree_path, thread.worktree_branch);
      return c.json({ preview });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "병합 미리보기 실패" }, 500);
    }
  });

  app.post("/api/threads/:id/worktree/merge", async (c) => {
    const id = c.req.param("id");
    const thread = db.getThread(id);
    if (!thread) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    if (!thread.worktree_path || !thread.worktree_branch) {
      return c.json({ error: "워크트리로 격리된 세션이 아닙니다." }, 400);
    }
    if (orchestrator.isRunning(id)) {
      return c.json({ error: "실행 중인 세션의 워크트리는 병합할 수 없습니다." }, 409);
    }
    const project = db.getProject(thread.project_id);
    if (!project) return c.json({ error: "프로젝트를 찾을 수 없습니다." }, 404);
    const body = (await c.req.json().catch(() => ({}))) as {
      mode?: "merge" | "squash";
      cleanup?: boolean;
      commitMessage?: string;
    };
    const result = await mergeThreadWorktree(project.cwd, thread.worktree_path, thread.worktree_branch, {
      mode: body.mode === "merge" ? "merge" : "squash",
      cleanup: body.cleanup !== false,
      commitMessage: typeof body.commitMessage === "string" ? body.commitMessage : undefined,
    });
    if (!result.ok) {
      return c.json(result, 409);
    }
    if (result.cleanedUp) {
      const updated = db.clearThreadWorktree(id);
      if (updated) {
        orchestrator.emitThreadUpdated(updated);
      }
      orchestrator.emitGlobal({ type: "threads_changed", threadId: id });
    }
    return c.json(result);
  });

  /** The answer to a deletion that would lose work kept nowhere else. Null when there is none. */
  const worktreeRefusal = async (project: ProjectRecord, threads: ThreadRecord[], stopped: boolean) => {
    const trees = threads.flatMap((t) => (t.worktree_path ? [{ path: t.worktree_path, branch: t.worktree_branch }] : []));
    if (trees.length === 0) return null;
    const loss = await getWorktreeLoss(project.cwd, trees);
    // One that would not stop in time may still write.
    if (stopped && threads.some((t) => t.worktree_path && (orchestrator.isRunning(t.id) || compactingThreads.has(t.id)))) loss.unchecked = true;
    if (!loss.unchecked && loss.changedFiles === 0 && loss.unmergedCommits === 0) return null;
    const known = `워크트리에 커밋하지 않은 파일 ${loss.changedFiles}개, 병합하지 않은 커밋 ${loss.unmergedCommits}개가 있습니다.`;
    return { error: loss.unchecked ? "워크트리에 남은 변경을 다 확인하지 못했습니다." : known, code: "worktree_dirty", ...loss };
  };

  const stopForDeletion = async (id: string) => {
    await orchestrator.abortAndWait(id, 15_000);
    const compaction = compactPromises.get(id);
    if (compaction) {
      compactAborts.get(id)?.abort();
      await Promise.race([compaction, new Promise((r) => setTimeout(r, 15_000))]);
    }
  };
  /** What was sent meanwhile goes on, should the session have been kept. */
  const endDeletion = (id: string) => {
    if (deletingThreads.delete(id) && db.getThread(id)) messageQueue.drain(id);
  };
  const forgetThread = (id: string) => {
    orchestrator.cleanupThread(id);
    lastRewindByThread.delete(id);
    diagnosticsByThread.delete(id);
  };

  app.delete("/api/threads/:id", async (c) => {
    const id = c.req.param("id");
    const thread = db.getThread(id);
    const project = thread?.worktree_path ? db.getProject(thread.project_id) : undefined;
    const refusal = async (stopped: boolean) => (thread && project && c.req.query("force") !== "1" ? worktreeRefusal(project, [thread], stopped) : null);
    const refused = await refusal(false);
    if (refused) return c.json(refused, 409);
    if (deletingThreads.has(id)) return c.json({ error: ALREADY_DELETING }, 409);
    // Queued messages must not start a turn while the run or the compaction below is winding down.
    deletingThreads.add(id);
    try {
      await stopForDeletion(id);
      // It may have written until it stood still.
      const late = await refusal(true);
      if (late) return c.json(late, 409);
      db.deleteThread(id);
      forgetThread(id);
      if (thread?.worktree_path && project) {
        await removeThreadWorktree(project.cwd, thread.worktree_path, thread.worktree_branch);
      }
    } finally {
      endDeletion(id);
    }
    orchestrator.emitGlobal({ type: "threads_changed", threadId: id });
    return c.json({ ok: true });
  });

  const deletingThreads = new Set<string>();
  const ALREADY_DELETING = "이미 지우는 중입니다.";

  /** The conversation it belonged to is gone: a new or shorter one must not be told to go on. */
  const forgetCut = (threadId: string) => {
    if (!orchestrator.isRunning(threadId) && orchestrator.giveUpCut(threadId)) messageQueue.drain(threadId);
  };
  const REPLACING = "앱을 바꾸는 중입니다. 새 앱이 켜진 뒤 다시 시도해 주세요.";
  /** One of the two sides of a pair. */
  const eitherRuns = (id: string) => orchestrator.isRunning(id) || orchestrator.isPartnerBusy(id);

  /** Sends now. If the message is refused before it becomes a turn, it goes to the front of the queue, never lost. */
  const sendOrRequeue = (msg: QueuedMessage, opts: { steer: boolean; interrupt: boolean; maxRounds?: number }) => {
    let accepted = false;
    void orchestrator
      .sendUserMessage(msg.threadId, msg.prompt, {
        target: msg.target,
        autoVerify: msg.autoVerify ?? undefined,
        maxRounds: opts.maxRounds,
        attachments: msg.attachments,
        steer: opts.steer,
        interrupt: opts.interrupt,
        sourceThreadId: msg.sourceThreadId,
        sourceKind: isConnectorId(msg.source) ? msg.source : undefined,
        onAccepted: () => {
          accepted = true;
        },
      })
      .catch((err) => {
        console.error("[orchestrator] sendUserMessage error:", err);
        // Also while it is being deleted: it may yet be kept.
        if (accepted || !db.getThread(msg.threadId)) return;
        messageQueue.restoreFront(msg);
        messageQueue.clearHold(msg.threadId);
        messageQueue.drain(msg.threadId);
      });
  };

  /**
   * Another session asked for its message to go into the running turn, but the turn could not take it yet (starting,
   * an approval is open). Keep trying; if the turn ends first, the queue sends it as usual.
   */
  const joinWhenPossible = (threadId: string, queueId: string, canJoin: () => boolean) => {
    const timer = setInterval(() => {
      try {
        if (!messageQueue.list(threadId).some((m) => m.id === queueId)) return clearInterval(timer);
        if (!canJoin()) return;
        clearInterval(timer);
        const msg = messageQueue.take(threadId, queueId);
        if (!msg) return;
        messageQueue.notifyDelivered(msg);
        sendOrRequeue(msg, { steer: true, interrupt: false });
      } catch (err) {
        clearInterval(timer);
        console.warn(`[messages] delayed steer stopped for ${threadId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }, 1000);
    timer.unref?.();
  };

  /** Every message to a session goes through here: from the app, another session, a schedule's caller or a connector. */
  const submitMessage = (
    id: string,
    input: {
      prompt: string;
      target?: "primary" | "verifier";
      attachments?: string[];
      autoVerify?: boolean | null;
      source: QueuedMessage["source"];
      sourceThreadId?: string | null;
      steer?: boolean;
      interrupt?: boolean;
      maxRounds?: number;
    }
  ) => {
    const { prompt, source, target = "primary", attachments, autoVerify = null, sourceThreadId = null } = input;
    // The two sides of a pair do not wait for each other.
    const wasRunning = target === "verifier" ? orchestrator.isPartnerBusy(id) : orchestrator.isRunning(id);
    const willInterrupt = Boolean(wasRunning && input.interrupt);
    // Another session's message waits while the user is being asked something; the user's own does not.
    const canJoin = () => !deletingThreads.has(id) && orchestrator.canSteer(id, target) && !(sourceThreadId && orchestrator.hasPendingPermission(id));
    const canSteer = Boolean(!willInterrupt && input.steer && canJoin());
    lastRewindByThread.delete(id);

    // Busy (a turn that cannot take a steer, or a compaction): hold the message on the server and send it when the
    // session goes idle. Replaces the old 409 and the single "after compaction" slot.
    const compacting = compactingThreads.has(id);
    // Work that was cut off lies there: only the user's own words come before it.
    const behindCut = Boolean(sourceThreadId) && db.resume.isOpen(id);
    // A session that is being deleted may yet be kept: nothing goes into its last run.
    if (deletingThreads.has(id) || (wasRunning && !canSteer && !willInterrupt) || (!wasRunning && (compacting || orchestrator.pausing || behindCut))) {
      const queued = messageQueue.enqueue(id, { prompt, target, attachments, autoVerify, source, sourceThreadId });
      if (sourceThreadId && input.steer && !queued.dispatched) joinWhenPossible(id, queued.message.id, canJoin);
      return {
        accepted: true,
        queued: !queued.dispatched,
        position: queued.dispatched ? 0 : queued.position,
        queueId: queued.message.id,
        steered: false,
        interrupted: false,
        afterCompact: compacting,
      };
    }
    sendOrRequeue(
      {
        id: crypto.randomUUID(),
        threadId: id,
        prompt,
        target,
        attachments: attachments ?? [],
        autoVerify,
        source,
        sourceThreadId,
        createdAt: new Date().toISOString(),
      },
      { steer: canSteer, interrupt: willInterrupt, maxRounds: input.maxRounds }
    );
    return { accepted: true, queued: false, steered: wasRunning && canSteer, interrupted: willInterrupt, afterCompact: false };
  };

  // A phone on a slow link can time out after the server already took its message; the retry carries the same
  // clientMessageId, gets the first answer back, and the message is not sent twice.
  const recentSends = new Map<string, { at: number; status: 202; body: Record<string, unknown> }>();
  const SEND_DEDUPE_MS = 15 * 60_000;
  const rememberSend = (key: string | null, body: Record<string, unknown>) => {
    if (!key) return;
    const now = Date.now();
    for (const [k, v] of recentSends) {
      if (now - v.at > SEND_DEDUPE_MS) recentSends.delete(k);
    }
    recentSends.set(key, { at: now, status: 202, body });
  };

  app.post("/api/threads/:id/messages", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json()) as {
      /** Random id the client keeps for one draft across retries. */
      clientMessageId?: string;
      prompt?: string;
      target?: "primary" | "verifier";
      autoVerify?: boolean;
      maxRounds?: number;
      attachments?: string[];
      steer?: boolean;
      interrupt?: boolean;
      /** Set by the bridge MCP server: the session that sent this message. */
      sourceThreadId?: string;
    };
    const prompt = body.prompt?.trim();
    if (!prompt) return c.json({ error: "메시지가 비어 있습니다." }, 400);
    const to = db.getThread(id);
    if (!to) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    if (body.target === "verifier" && to.mode !== "pair") return c.json({ error: NOT_A_PAIR }, 409);
    const dedupeKey =
      typeof body.clientMessageId === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(body.clientMessageId)
        ? `${id}:${body.clientMessageId}`
        : null;
    const earlier = dedupeKey ? recentSends.get(dedupeKey) : undefined;
    if (earlier && Date.now() - earlier.at <= SEND_DEDUPE_MS) {
      console.log(`[messages] duplicate send ignored for thread ${id} (${body.clientMessageId})`);
      return c.json({ ...earlier.body, duplicate: true }, earlier.status);
    }
    const targetRole = body.target === "verifier" ? "verifier" : "primary";
    const attachments = Array.isArray(body.attachments)
      ? // Paths go into the prompt one per line: a line break in one would start text that looks like the user's.
        body.attachments.filter((x): x is string => typeof x === "string" && !/[\r\n\u2028\u2029]/.test(x))
      : undefined;
    // An agent's message carries its own session, whatever the request says: it cannot pass for the user's.
    const claimed = agentOf(c)?.threadId ?? body.sourceThreadId;
    const sourceThreadId = typeof claimed === "string" && claimed !== id && db.getThread(claimed) ? claimed : null;
    if (sourceThreadId && db.isWorkThread(sourceThreadId)) {
      if (personalBotAbove(db, id)) {
        return c.json({ error: "회사 일이 들어온 세션에서는 이 봇의 대화와 그 하위 세션에 직접 보낼 수 없습니다. bridge_ask_bot으로 따로 맡겨 주세요." }, 403);
      }
      db.markWork(id);
    }
    const reply = submitMessage(id, {
      prompt,
      target: targetRole,
      attachments,
      autoVerify: typeof body.autoVerify === "boolean" ? body.autoVerify : null,
      source: sourceThreadId ? "session" : "user",
      sourceThreadId,
      steer: Boolean(body.steer),
      interrupt: Boolean(body.interrupt),
      maxRounds: body.maxRounds,
    });
    rememberSend(dedupeKey, reply);
    return c.json(reply, 202);
  });

  app.get("/api/threads/:id/queue", (c) => {
    const id = c.req.param("id");
    if (!db.getThread(id)) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    return c.json({ queue: messageQueue.list(id), held: messageQueue.isHeld(id) });
  });

  app.delete("/api/threads/:id/queue/:qid", (c) => {
    const ok = messageQueue.remove(c.req.param("id"), c.req.param("qid"));
    if (!ok) return c.json({ error: "대기 메시지를 찾을 수 없습니다." }, 404);
    return c.json({ ok: true });
  });

  // "Send now" for one queued message: steer into the running turn, interrupt it, or start a turn when idle.
  app.post("/api/threads/:id/queue/:qid/send", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as { mode?: "steer" | "interrupt" };
    const msg = messageQueue.take(id, c.req.param("qid"));
    if (!msg) return c.json({ error: "대기 메시지를 찾을 수 없습니다." }, 404);
    if (msg.target === "verifier" && db.getThread(id)?.mode !== "pair") {
      messageQueue.restoreFront(msg);
      return c.json({ error: NOT_A_PAIR }, 409);
    }
    const running = msg.target === "verifier" ? orchestrator.isPartnerBusy(id) : orchestrator.isRunning(id);
    if (!running && compactingThreads.has(id)) {
      messageQueue.restoreFront(msg);
      return c.json({ error: "압축이 끝나면 대기 메시지가 순서대로 전송됩니다." }, 409);
    }
    if (!running && orchestrator.pausing) {
      messageQueue.restoreFront(msg);
      return c.json({ error: "앱을 바꾸는 중입니다. 새 앱이 켜지면 보냅니다." }, 409);
    }
    const canSteer = running && body.mode !== "interrupt" && orchestrator.canSteer(id, msg.target);
    messageQueue.clearHold(id);
    messageQueue.notifyDelivered(msg);
    sendOrRequeue(msg, { steer: canSteer, interrupt: running && !canSteer });
    return c.json({ ok: true, steered: canSteer, interrupted: running && !canSteer }, 202);
  });

  app.post("/api/threads/:id/rewind", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as { turnId?: string };
    const turnId = typeof body.turnId === "string" ? body.turnId.trim() : "";
    if (!turnId) return c.json({ error: "turnId가 필요합니다." }, 400);
    if (!db.getThread(id)) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    if (eitherRuns(id)) {
      await orchestrator.abortAndWait(id);
    }
    if (eitherRuns(id)) return c.json({ error: "실행 중인 작업이 아직 멈추지 않았습니다. 잠시 후 다시 시도해 주세요." }, 409);
    const rewound = db.rewindThreadToTurn(id, turnId);
    if (!rewound) {
      return c.json({ error: "되돌릴 수 있는 사용자 메시지를 찾지 못했습니다." }, 404);
    }
    const undoToken = crypto.randomUUID();
    pruneRewindSnapshots();
    lastRewindByThread.set(id, {
      undoToken,
      createdAt: Date.now(),
      removedTurns: rewound.removedTurns,
      removedHandoffs: rewound.removedHandoffs,
      prevPrimarySid: rewound.prevPrimarySid,
      prevVerifierSid: rewound.prevVerifierSid,
    });
    pruneRewindSnapshots();
    forgetCut(id);
    orchestrator.emitThreadUpdated(rewound.thread);
    orchestrator.emitGlobal({ type: "threads_changed", threadId: id });
    return c.json({
      ok: true,
      thread: { ...rewound.thread, running: false },
      turns: db.listTurns(id).map((t) => ({ ...t, tool_events_json: stripToolDetails(t.tool_events_json) })),
      handoffs: db.listHandoffs(id),
      restoredPrompt: rewound.restoredPrompt,
      removedCount: rewound.removedTurns.length,
      undoToken,
    });
  });

  app.post("/api/threads/:id/rewind/undo", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as { undoToken?: string };
    pruneRewindSnapshots();
    const snap = lastRewindByThread.get(id);
    if (!snap || (body.undoToken && body.undoToken !== snap.undoToken)) {
      return c.json({ error: "복원할 되돌리기 기록이 없습니다." }, 404);
    }
    if (orchestrator.isRunning(id)) {
      await orchestrator.abortAndWait(id);
    }
    if (orchestrator.isRunning(id)) return c.json({ error: "실행 중인 작업이 아직 멈추지 않았습니다. 잠시 후 다시 시도해 주세요." }, 409);
    const restored = db.restoreRewindSnapshot(id, snap);
    if (!restored) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    lastRewindByThread.delete(id);
    orchestrator.emitThreadUpdated(restored);
    orchestrator.emitGlobal({ type: "threads_changed", threadId: id });
    return c.json({
      ok: true,
      thread: { ...restored, running: false },
      turns: db.listTurns(id).map((t) => ({ ...t, tool_events_json: stripToolDetails(t.tool_events_json) })),
      handoffs: db.listHandoffs(id),
    });
  });

  app.post("/api/threads/:id/handoff", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json()) as {
      fromTurnId?: string;
      target?: "primary" | "verifier";
      note?: string;
    };
    if (!body.fromTurnId || (body.target !== "primary" && body.target !== "verifier")) {
      return c.json({ error: "fromTurnId와 target이 필요합니다." }, 400);
    }
    if (!db.getThread(id)) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    const fromTurn = db.getTurn(body.fromTurnId);
    if (!fromTurn || fromTurn.thread_id !== id) {
      return c.json({ error: "해당 스레드에 속한 턴을 찾을 수 없습니다." }, 404);
    }
    if (orchestrator.isRunning(id)) {
      return c.json({ error: "이미 실행 중인 작업이 있습니다." }, 409);
    }
    if (compactingThreads.has(id)) return c.json({ error: "압축이 끝난 뒤 다시 시도해 주세요." }, 409);
    if (orchestrator.pausing) return c.json({ error: REPLACING }, 409);
    void orchestrator.handoffTurn(id, body.fromTurnId, body.target, body.note).catch((err) => {
      console.error("[orchestrator] handoff error:", err);
    });
    return c.json({ accepted: true }, 202);
  });

  app.post("/api/threads/:id/retry", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json()) as { turnId?: string };
    if (!body.turnId) return c.json({ error: "turnId가 필요합니다." }, 400);
    if (!db.getThread(id)) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    const turn = db.getTurn(body.turnId);
    if (!turn || turn.thread_id !== id || (turn.role !== "primary" && turn.role !== "verifier")) {
      return c.json({ error: "재시도할 수 있는 에이전트 턴이 아닙니다." }, 404);
    }
    if (orchestrator.isRunning(id)) {
      return c.json({ error: "이미 실행 중인 작업이 있습니다." }, 409);
    }
    if (compactingThreads.has(id)) return c.json({ error: "압축이 끝난 뒤 다시 시도해 주세요." }, 409);
    if (orchestrator.pausing) return c.json({ error: REPLACING }, 409);
    void orchestrator.retryTurn(id, body.turnId).catch((err) => {
      console.error("[orchestrator] retry error:", err);
    });
    return c.json({ accepted: true }, 202);
  });

  // Neon beside a Claude session (partner.ts). The window opens and closes it; Claude opens it when the user says so.
  app.post("/api/threads/:id/neon", async (c) => {
    const id = c.req.param("id");
    if (!db.getThread(id)) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    const { open } = (await c.req.json().catch(() => ({}))) as { open?: unknown };
    if (typeof open !== "boolean") return c.json({ error: "open이 필요합니다." }, 400);
    try {
      const thread = open ? orchestrator.openNeon(id) : orchestrator.closeNeon(id);
      if (open) messageQueue.drain(id, "verifier");
      return c.json({ thread: { ...thread, running: orchestrator.isRunning(id), partnerRunning: orchestrator.isPartnerBusy(id) } });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return c.json({ error, code: error === NO_AGY ? "no_agy" : undefined }, 409);
    }
  });

  // Claude's question from inside its turn. The answer can take minutes: it is fetched in pieces of time (neon-answer).
  app.post("/api/threads/:id/neon-ask", async (c) => {
    const id = c.req.param("id");
    if (!db.getThread(id)) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    const { question } = (await c.req.json().catch(() => ({}))) as { question?: unknown };
    const text = typeof question === "string" ? question.trim() : "";
    if (!text) return c.json({ error: "question이 필요합니다." }, 400);
    if (text.length > ASK_MAX_CHARS) return c.json({ error: `물음은 ${ASK_MAX_CHARS}자까지 보낼 수 있습니다. 파일은 경로로 알려 주세요.` }, 400);
    if (compactingThreads.has(id) || deletingThreads.has(id)) return c.json({ error: "지금은 이 세션이 바빠 물을 수 없습니다." }, 409);
    try {
      return c.json({ askId: orchestrator.askNeon(id, text) }, 202);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
    }
  });

  /** Shorter than the MCP server waits for one request (mcp-bridge.ts). */
  const ANSWER_WAIT_MS = 20_000;
  app.post("/api/threads/:id/neon-answer", async (c) => {
    const id = c.req.param("id");
    const { askId } = (await c.req.json().catch(() => ({}))) as { askId?: unknown };
    const until = Date.now() + ANSWER_WAIT_MS;
    for (;;) {
      const answer = typeof askId === "string" ? orchestrator.neonAnswer(id, askId) : null;
      if (!answer) return c.json({ error: "물음을 찾을 수 없습니다. 그사이 Bridge가 다시 시작되었을 수 있습니다." }, 404);
      if ((answer.status !== "waiting" && answer.status !== "running") || Date.now() >= until || c.req.raw.signal.aborted) return c.json(answer);
      await new Promise((r) => setTimeout(r, 250));
    }
  });

  /** One at a time for a session: each reads the whole conversation. One whose asker has left no longer counts. */
  const asking = new Map<string, AbortSignal>();
  app.post("/api/threads/:id/aside", async (c) => {
    const id = c.req.param("id");
    const thread = db.getThread(id);
    if (!thread) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    const { question } = (await c.req.json().catch(() => ({}))) as { question?: unknown };
    const text = typeof question === "string" ? question.trim() : "";
    if (!text) return c.json({ error: "/btw 뒤에 물어볼 말을 적어 주세요." }, 400);
    if (text.length > ASIDE_MAX_CHARS) return c.json({ error: `곁가지 질문은 ${ASIDE_MAX_CHARS}자까지 물을 수 있습니다.` }, 400);
    if (thread.primary_provider === "codex") return c.json({ error: "Codex 세션에는 옆에서 물을 수 없습니다." }, 409);
    // Ends when the connection does: closed on the phone or in the window.
    const left = c.req.raw.signal;
    const taken = () => asking.get(id)?.aborted === false;
    // A question put in the place of another can come before the news that the other was left.
    for (let i = 0; i < 20 && taken(); i++) await new Promise((r) => setTimeout(r, 50));
    if (taken()) return c.json({ error: "앞의 곁가지 질문에 답하는 중입니다." }, 409);
    asking.set(id, left);
    try {
      const cwd = thread.worktree_path || db.getProject(thread.project_id)?.cwd || os.homedir();
      const answer = await (thread.primary_provider === "agy"
        ? askAgyAside(thread.primary_sid, cwd, thread.primary_model, text, left)
        : askClaudeAside(id, thread.primary_sid, text, left));
      return c.json({ answer });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, err instanceof AsideError ? 409 : 500);
    } finally {
      if (asking.get(id) === left) asking.delete(id);
    }
  });

  app.get("/api/threads/:id/resume", (c) => c.json({ interruption: db.resume.view(c.req.param("id")) }));
  app.post("/api/threads/:id/resume", (c) => {
    const res = db.resume.resumeNow(c.req.param("id"));
    if (res === "ok") return c.json({ ok: true });
    return c.json({ error: res === "gone" ? "이어서 할 작업이 없습니다." : "지금은 이 세션이 바빠 이어 갈 수 없습니다." }, 409);
  });
  app.delete("/api/threads/:id/resume", (c) => {
    const id = c.req.param("id");
    const dropped = orchestrator.giveUpCut(id);
    if (dropped) messageQueue.drain(id);
    return c.json({ ok: dropped });
  });

  app.post("/api/threads/:id/abort", (c) => {
    const id = c.req.param("id");
    // A user stop keeps queued messages but skips the auto-send for this run's end.
    if (orchestrator.isRunning(id)) messageQueue.noteUserAbort(id);
    if (orchestrator.isPartnerBusy(id)) messageQueue.noteUserAbort(id, "verifier");
    const stopped = orchestrator.abort(id);
    return c.json({ stopped });
  });

  app.post("/api/threads/:id/permissions/:reqId", async (c) => {
    const id = c.req.param("id");
    const reqId = c.req.param("reqId");
    const body = (await c.req.json().catch(() => ({}))) as { optionId?: string | null };
    const ok = orchestrator.resolvePermission(
      id,
      reqId,
      typeof body.optionId === "string" ? body.optionId : null
    );
    if (!ok) return c.json({ error: "대기 중인 승인 요청을 찾을 수 없습니다." }, 404);
    return c.json({ ok: true });
  });

  app.post("/api/threads/:id/reset-session", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json()) as { role?: "primary" | "verifier" | "both" };
    const role = body.role ?? "both";
    if (eitherRuns(id)) {
      await orchestrator.abortAndWait(id);
    }
    const patch: { primary_sid?: null; verifier_sid?: null } = {};
    if (role === "primary" || role === "both") patch.primary_sid = null;
    if (role === "verifier" || role === "both") patch.verifier_sid = null;
    const updated = db.updateThread(id, patch);
    if (!updated) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    const clearTurn = db.createTurn({
      thread_id: id,
      role: "system",
      provider: null,
      model: null,
      prompt: "/clear",
      response:
        role === "verifier"
          ? "검증기 세션 문맥을 초기화했습니다. 다음 검증부터 새 대화로 시작합니다."
          : "세션 문맥을 초기화했습니다. 다음 메시지부터 새 대화로 시작합니다.",
      status: "done",
      round: 0,
    });
    if (role !== "verifier") forgetCut(id);
    orchestrator.emitThreadUpdated(updated);
    orchestrator.emitTurnCreated(id, clearTurn);
    return c.json({ thread: { ...updated, running: orchestrator.isRunning(id) }, clearTurn });
  });

  // A stuck /compact must not hold the session (and messages queued behind it) for the 180-minute turn timeout.
  const COMPACT_TIMEOUT_MS = 10 * 60_000;
  const idleCompactAttempted = new Map<string, string>();
  orchestrator.setExtraBusyCheck((tid) => compactingThreads.has(tid) || deletingThreads.has(tid));

  async function performThreadCompact(
    id: string,
    opts?: {
      role?: "primary" | "verifier";
      focus?: string;
      autoIdle?: { idleMinutes: number; contextTokens: number };
      autoThreshold?: { contextTokens: number; thresholdTokens: number };
    }
  ): Promise<{ ok: true; provider: Provider; message: string } | { ok: false; status: number; error: string }> {
    const thread = db.getThread(id);
    if (!thread) return { ok: false, status: 404, error: "스레드를 찾을 수 없습니다." };
    if (orchestrator.isRunning(id) || compactingThreads.has(id) || (opts?.role === "verifier" && orchestrator.isPartnerBusy(id))) {
      return { ok: false, status: 409, error: "실행 중인 작업이 끝난 뒤 압축할 수 있습니다." };
    }
    const project = db.getProject(thread.project_id);
    if (!project) return { ok: false, status: 404, error: "프로젝트를 찾을 수 없습니다." };

    const role = opts?.role === "verifier" ? "verifier" : "primary";
    const provider = role === "verifier" ? thread.verifier_provider : thread.primary_provider;
    const model = role === "verifier" ? thread.verifier_model : thread.primary_model;
    const sid = role === "verifier" ? thread.verifier_sid : thread.primary_sid;
    const focus = typeof opts?.focus === "string" ? opts.focus.trim() : "";

    if (deletingThreads.has(id)) return { ok: false, status: 409, error: ALREADY_DELETING };
    if (!sid) {
      return {
        ok: false,
        status: 400,
        error: "압축할 활성 세션이 아직 없습니다. 대화를 시작한 뒤 실행해 주세요.",
      };
    }

    const compactInfo: CompactingInfo = opts?.autoIdle
      ? {
          reason: "auto_idle",
          startedAt: new Date().toISOString(),
          idleMinutes: opts.autoIdle.idleMinutes,
          contextTokens: opts.autoIdle.contextTokens,
        }
      : opts?.autoThreshold
        ? {
            reason: "auto_threshold",
            startedAt: new Date().toISOString(),
            contextTokens: opts.autoThreshold.contextTokens,
            thresholdTokens: opts.autoThreshold.thresholdTokens,
          }
        : {
            reason: "manual",
            startedAt: new Date().toISOString(),
          };
    compactingThreads.set(id, compactInfo);
    const compactAbort = new AbortController();
    compactAborts.set(id, compactAbort);
    // From here on the finally below must run, or the session stays marked as compacting
    try {
      const signal = AbortSignal.any([AbortSignal.timeout(COMPACT_TIMEOUT_MS), compactAbort.signal]);
      const deletedMeanwhile = { ok: false, status: 404, error: "압축하는 사이 세션이 삭제되었습니다." } as const;
      orchestrator.emitCompactState(id, compactInfo);
      const runCwd = await orchestrator.prepareRunCwd(id);
      const formatTokLabel = (n: number) =>
        n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);

      if (provider === "agy") {
        // `/compact` over ACP is AGY's context compaction (summarizes history, frees the context window).
        // `agy conversations compact` only deduplicates saved files on disk and does not shrink context.
        // No focus text: for AGY `/compact <text>` means "compact, then answer <text>", unlike Claude's focus hint.
        const res = await runAgyAdapter({
          threadId: id,
          cwd: runCwd,
          prompt: "/compact",
          model,
          effort: role === "verifier" ? thread.verifier_effort : thread.primary_effort,
          role,
          sessionId: sid,
          allowTests: Boolean(thread.allow_tests),
          readOnly: role === "verifier",
          signal,
        });
        if (!db.getThread(id)) return deletedMeanwhile;
        if (res.isError || res.aborted || isAgyInvalidArgumentError(res.response || "")) {
          return {
            ok: false,
            status: 500,
            error: `AGY 압축 실패: ${(res.errorMessage || res.response || "중단되었거나 시간 초과").slice(0, 300)}`,
          };
        }
        if (res.sessionId && res.sessionId !== sid) {
          const updated = db.updateThread(id, role === "verifier" ? { verifier_sid: res.sessionId } : { primary_sid: res.sessionId });
          if (updated) orchestrator.emitThreadUpdated(updated);
        }
        if (role === "primary") orchestrator.markCompacted(id);
        const msg = opts?.autoIdle
          ? `유휴 자동 압축 완료 (${opts.autoIdle.idleMinutes}분 유휴, 문맥 ${formatTokLabel(opts.autoIdle.contextTokens)} 토큰)`
          : opts?.autoThreshold
            ? `문맥 기준 자동 압축 완료 (문맥 ${formatTokLabel(opts.autoThreshold.contextTokens)} 토큰, 기준 ${formatTokLabel(opts.autoThreshold.thresholdTokens)})`
            : (res.response || "").trim() || `AGY 대화 문맥을 압축했습니다 (${sid.slice(0, 8)}).`;
        const compactTurn = db.createTurn({
          thread_id: id,
          role: "system",
          provider: null,
          model: null,
          prompt: "/compact",
          response: msg.slice(0, 240),
          status: "done",
          round: 0,
        });
        orchestrator.emitTurnCreated(id, compactTurn);
        orchestrator.emitGlobal({ type: "threads_changed", threadId: id });
        return { ok: true, provider, message: msg };
      }

      if (provider === "claude") {
        const prompt = focus ? `/compact ${focus}` : "/compact";
        let extraDirs: string[] = [];
        try {
          const parsedDirs = JSON.parse(project.extra_dirs_json || "[]");
          if (Array.isArray(parsedDirs)) {
            extraDirs = parsedDirs.filter((d): d is string => typeof d === "string" && d.trim().length > 0);
          }
        } catch {
          extraDirs = [];
        }
        const effort = role === "verifier" ? thread.verifier_effort : thread.primary_effort;
        const res = await runClaudeAdapter({
          threadId: id,
          cwd: runCwd,
          prompt,
          model,
          effort,
          role,
          sessionId: sid,
          allowTests: Boolean(thread.allow_tests),
          readOnly: role === "verifier",
          claudePermMode: thread.claude_perm_mode,
          extraDirs,
          projectInstructions: (project.instructions || "").trim() || undefined,
          // The process stays open afterwards, and the session's schedules run in it.
          ...(role === "primary" ? orchestrator.scheduleHooks(id) : {}),
          signal,
        });
        if (!db.getThread(id)) return deletedMeanwhile;
        if (res.isError || res.aborted) {
          return {
            ok: false,
            status: 500,
            error: res.errorMessage || (res.aborted ? "Claude 압축이 중단되었거나 시간 초과되었습니다." : "Claude 압축 실패"),
          };
        }
        if (role === "primary") orchestrator.markCompacted(id);
        const rawMsg = res.response?.trim() || `Claude 세션 문맥을 압축했습니다 (${sid.slice(0, 8)}).`;
        const msg = opts?.autoIdle
          ? `유휴 자동 압축 완료 (${opts.autoIdle.idleMinutes}분 유휴, 문맥 ${formatTokLabel(opts.autoIdle.contextTokens)} 토큰, 프롬프트 캐시 만료 전 정리)`
          : rawMsg;
        const compactTurn = db.createTurn({
          thread_id: id,
          role: "system",
          provider: null,
          model: null,
          prompt: "/compact",
          response: msg.slice(0, 240),
          status: "done",
          round: 0,
        });
        orchestrator.emitTurnCreated(id, compactTurn);
        orchestrator.emitGlobal({ type: "threads_changed", threadId: id });
        return { ok: true, provider, message: msg };
      }

      return {
        ok: false,
        status: 400,
        error: "Codex CLI는 수동 compact를 지원하지 않습니다. /clear 또는 /new를 사용해 주세요.",
      };
    } finally {
      compactingThreads.delete(id);
      compactAborts.delete(id);
      orchestrator.emitCompactState(id, orchestrator.getCompactingInfo(id));
      // Messages queued during the compaction go first; child reports are deferred behind them.
      messageQueue.drain(id);
      const flushTimer = setTimeout(() => orchestrator.flushParentReports(id), 300);
      flushTimer.unref?.();
    }
  }

  const compactPromises = new Map<string, Promise<unknown>>();
  const compactAborts = new Map<string, AbortController>();
  /** Never rejects: a throw inside the compaction becomes a failed result. */
  function startThreadCompact(id: string, opts: Parameters<typeof performThreadCompact>[1]) {
    const p = performThreadCompact(id, opts).catch((err: unknown) => {
      const error = err instanceof Error ? err.message : String(err);
      console.error(`[bridge-server] compact threw (${id}): ${error}`);
      return { ok: false, status: 500, error } as const;
    });
    compactPromises.set(id, p);
    void p.finally(() => {
      if (compactPromises.get(id) === p) compactPromises.delete(id);
    });
    return p;
  }

  // AGY ignores AGY_CLI_AUTO_COMPACT_OVERRIDE in `agy acp` mode, so Bridge enforces the threshold after each turn.
  const thresholdCompactAttempted = new Set<string>();
  orchestrator.addRunFinishedListener((threadId, turn, aborted) => {
    if (aborted || !turn) return;
    const decision = shouldCompactAgyAfterTurn(turn, db.getAgyCompactSettings(normalizeAgyAutoCompactValue).threshold);
    if (!decision || thresholdCompactAttempted.has(turn.id)) return;
    thresholdCompactAttempted.add(turn.id);
    if (thresholdCompactAttempted.size > 500) {
      const oldest = thresholdCompactAttempted.values().next().value;
      if (oldest !== undefined) thresholdCompactAttempted.delete(oldest);
    }
    console.log(
      `[bridge-server] agy threshold compact: thread=${threadId} context=${decision.contextTokens} threshold=${decision.thresholdTokens}`
    );
    void startThreadCompact(threadId, { role: "primary", autoThreshold: decision }).then((res) => {
      if (!res.ok) console.warn(`[bridge-server] agy threshold compact failed (${threadId}): ${res.error}`);
    });
  });

  const messageQueue = new MessageQueue({
    store: {
      insert: (row) => db.insertQueuedMessage(row),
      list: (threadId) => db.listQueuedMessages(threadId),
      remove: (qid) => db.deleteQueuedMessage(qid),
      minSeq: () => db.minQueuedSeq(),
    },
    // What was cut off comes first: a queued message would take its place.
    isBusy: (tid, target) =>
      compactingThreads.has(tid) ||
      orchestrator.pausing ||
      // Closed meanwhile: the words wait until the second agent is back.
      (target === "verifier" ? orchestrator.isPartnerBusy(tid) || db.getThread(tid)?.mode !== "pair" : orchestrator.isRunning(tid) || db.resume.isOpen(tid)),
    canReceive: (tid) => {
      const t = db.getThread(tid);
      return Boolean(t && !t.archived && !deletingThreads.has(tid));
    },
    send: (tid, msg) => {
      // sendUserMessage registers the run before its first await, so isRunning is true right after the call.
      void orchestrator
        .sendUserMessage(tid, msg.prompt, {
          target: msg.target,
          autoVerify: msg.autoVerify ?? undefined,
          attachments: msg.attachments,
          sourceThreadId: msg.sourceThreadId,
          sourceKind: isConnectorId(msg.source) ? msg.source : undefined,
        })
        .catch((err) => {
          console.error("[message-queue] queued run error:", err);
        });
      return msg.target === "verifier" ? orchestrator.isPartnerBusy(tid) : orchestrator.isRunning(tid);
    },
    onChange: (tid) => orchestrator.emitGlobal({ type: "threads_changed", threadId: tid }),
    // The sender's "queued as #N" line becomes "delivered".
    onDelivered: (msg) => {
      for (const link of db.markSessionLinksDelivered(msg.id)) orchestrator.emitSessionLink(link);
    },
    log: (msg) => console.warn(msg),
  });
  db.resume.hold = () => orchestrator.pausing;
  db.resume.start({
    enabled: () => getSettings().runs.autoResume,
    thread: (id) => {
      const t = db.getThread(id);
      return t && !t.archived && !deletingThreads.has(id) ? { hasSession: Boolean(t.primary_sid), provider: t.primary_provider } : null;
    },
    isBusy: (id) => orchestrator.isRunning(id) || compactingThreads.has(id),
    limits: () => usageLimits.peek(),
    freshLimits: (provider) => usageLimits.fresh(provider),
    start: (id, prompt, i) => orchestrator.resumeRun(id, prompt, i),
    onChange: (id) => orchestrator.emitInterruption(id, db.resume.view(id)),
    onOffered: (i) => orchestrator.onResumeOffered(i),
  });
  db.crons.start({
    thread: (id) => {
      const t = db.getThread(id);
      return t && !t.archived && !deletingThreads.has(id) && t.primary_provider === "claude" ? { sessionId: t.primary_sid } : null;
    },
    isLive: hasLiveClaudeWorker,
    isBusy: (id) => orchestrator.isRunning(id) || compactingThreads.has(id) || orchestrator.hasPendingPermission(id),
    isCut: (id) => db.resume.get(id) !== null,
    hold: () => orchestrator.pausing,
    open: (id) => orchestrator.openForSchedule(id),
    onMissed: (id, text) => orchestrator.onCronsMissed(id, text),
    onChange: (id) => orchestrator.emitGlobal({ type: "threads_changed", threadId: id }),
  });
  // The rest of what the last server left undone: reports nobody had read, and messages sent while it was ending.
  const LEFT = "left_for_next_start";
  try {
    const left = JSON.parse(db.getSetting(LEFT) ?? "{}") as { reports?: ChildReport[]; pausedAt?: string };
    if (left.reports?.length || left.pausedAt) db.setSetting(LEFT, "{}");
    for (const r of left.reports ?? []) orchestrator.parentReports.enqueue(r);
    if (left.pausedAt) {
      for (const [tid, list] of messageQueue.byThread()) {
        const late = list.filter((m) => m.createdAt >= left.pausedAt!);
        if (late.length === 0) continue;
        if (late.length === list.length) {
          messageQueue.clearHold(tid);
          messageQueue.drain(tid);
        } else if (!db.resume.isOpen(tid)) {
          // Older ones were left lying by the user. This one would have started a run at once.
          const msg = messageQueue.take(tid, late[0].id);
          if (msg) sendOrRequeue(msg, { steer: false, interrupt: false });
        }
      }
    }
  } catch (err) {
    console.warn(`[resume] nothing taken over from the last start: ${err instanceof Error ? err.message : String(err)}`);
  }
  orchestrator.pauseEndListeners.add(() => {
    for (const tid of messageQueue.byThread().keys()) messageQueue.drain(tid);
  });
  // Also for a server that dies: a report nobody has read is written down as soon as it waits.
  orchestrator.parentReports.onChange = () => {
    if (db.resume.closing) return;
    try {
      db.setSetting(LEFT, JSON.stringify({ reports: orchestrator.parentReports.all() }));
    } catch (err) {
      console.warn(`[resume] reports not written down: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  /** Before the runs are ended: what is written down from here on is what the next start reads. */
  const leaveForNextStart = () => {
    const pausedAt = orchestrator.pausedSince;
    db.setSetting(LEFT, JSON.stringify({ reports: orchestrator.parentReports.all(), ...(pausedAt ? { pausedAt } : {}) }));
    db.resume.closing = true;
    db.resume.stop();
    db.crons.stop();
    orchestrator.endPauseTimer();
  };
  // Registered after the threshold-compaction listener: a post-turn compaction marks the thread busy first, and the
  // queue then drains when that compaction ends (performThreadCompact's finally).
  orchestrator.addRunFinishedListener((threadId, _turn, aborted) => messageQueue.onRunFinished(threadId, aborted));
  orchestrator.partnerFinishedListeners.add((threadId, turn, aborted) => {
    if (!orchestrator.isPartnerBusy(threadId)) messageQueue.onRunFinished(threadId, aborted, "verifier");
    const thread = db.getThread(threadId);
    if (aborted || turn?.status !== "done" || !thread || !orchestrator.noticeFilter(threadId, "done", turn)) return;
    emitLocalNotification({ event: "done", threadId, dedupeKey: `run-done:${threadId}`, title: `Bridge 답변 도착 (${thread.title})`, body: `${thread.title}: 옆에서 물은 것에 답했습니다.`, level: "ok" });
  });
  // Post-turn lightweight static diagnostics (tsc / go vet / ruff) when working tree files changed.
  orchestrator.addRunFinishedListener((threadId, lastTurn, aborted) => {
    if (process.env.NODE_TEST_CONTEXT) return;
    if (aborted || !lastTurn || lastTurn.status !== "done" || lastTurn.role !== "primary") return;
    const thread = db.getThread(threadId);
    if (!thread) return;
    const project = db.getProject(thread.project_id);
    if (!project) return;
    const cwd = thread.worktree_path || project.cwd;
    void (async () => {
      const git = await getGitSnapshot(cwd).catch(() => null);
      if (!git?.isGit || git.changedFiles.length === 0) return;
      const report = await diagnosticsAfterTurn(cwd, git).catch(() => null);
      if (!report || !db.getThread(threadId)) return;
      diagnosticsByThread.set(threadId, report);
      orchestrator.emitDiagnostics(threadId, report);
    })();
  });

  // One desktop notification when a whole run ends (after pair review rounds), not after every answer
  orchestrator.addRunFinishedListener((threadId, lastTurn, aborted) => {
    if (aborted || !lastTurn || lastTurn.status !== "done") return;
    const thread = db.getThread(threadId);
    if (!thread || !orchestrator.noticeFilter(threadId, "done", lastTurn)) return;
    emitLocalNotification({
      event: "done",
      threadId,
      dedupeKey: `run-done:${threadId}`,
      title: `Bridge 작업 완료 (${thread.title})`,
      body: `${thread.title}: 실행이 끝났습니다.`,
      level: "ok",
    });
  });

  app.get("/api/settings", (c) => c.json({ settings: publicSettings() }));

  app.patch("/api/settings", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    updateSettings(body);
    orchestrator.emitGlobal({ type: "settings_changed" });
    return c.json({ settings: publicSettings() });
  });

  app.get("/api/push/status", (c) => {
    const subs = listSubscriptions().map((s) => ({ endpoint: s.endpoint, label: s.label ?? "", createdAt: s.createdAt, deviceKnown: Boolean(s.deviceId) }));
    const devices = new Map(db.devices.list().map((d) => [d.id, d.name]));
    return c.json({
      publicKey: vapidPublicKey(),
      subscriptions: subs,
      apps: phones().map((p) => ({ name: devices.get(p.deviceId) ?? "", createdAt: p.createdAt })),
      // The app on the phone this browser runs on gets the pushes, its browsers rest.
      appOnThisDevice: hasPhone(remotePeers.get(c.req.raw)?.deviceId),
    });
  });

  // The iPhone app. Only from a registered phone itself, and only for that phone: not from this Mac, where agents run.
  const phoneOf = (c: Context): string | null => {
    const from = remotePeers.get(c.req.raw);
    return from?.peer.os === "iOS" ? from.deviceId : null;
  };
  const NOT_A_PHONE = { error: "등록한 폰의 앱에서만 쓸 수 있습니다." };
  const NO_RELAY = { error: "맥의 Bridge에 알림을 보낼 서버가 아직 연결되지 않았습니다.", code: "push_unavailable" };
  app.get("/api/push/app", (c) => c.json({ available: phonePushAvailable(), registered: hasPhone(phoneOf(c)) }));

  app.post("/api/push/app", async (c) => {
    const deviceId = phoneOf(c);
    if (!deviceId) return c.json(NOT_A_PHONE, 400);
    if (!phonePushAvailable()) return c.json(NO_RELAY, 503);
    const body = (await c.req.json().catch(() => null)) as { token?: unknown; env?: unknown } | null;
    if (!addPhone(deviceId, body?.token, body?.env)) return c.json({ error: "토큰이나 env가 올바르지 않습니다." }, 400);
    return c.json({ ok: true });
  });

  app.delete("/api/push/app", (c) => {
    const deviceId = phoneOf(c);
    if (!deviceId) return c.json(NOT_A_PHONE, 400);
    // The lock screen is a switch of its own and stays as it is.
    removePhone(deviceId);
    return c.json({ ok: true });
  });

  // The lock screen of the phone. The app puts it up and takes it down; while it is closed, this Mac goes on (phone-live.ts).
  app.get("/api/push/app/live", async (c) => {
    const available = await liveAvailable();
    // Not "no": the app would take down what is there.
    if (available === null) return c.json({ error: "알림을 보낼 서버가 지금 답하지 않습니다.", code: "push_unreachable" }, 503);
    return c.json({ available });
  });

  app.post("/api/push/app/live", async (c) => {
    const deviceId = phoneOf(c);
    if (!deviceId) return c.json(NOT_A_PHONE, 400);
    if (!phonePushAvailable()) return c.json(NO_RELAY, 503);
    const body = (await c.req.json().catch(() => null)) as { token?: unknown; env?: unknown } | null;
    if (!phoneLive.add(deviceId, body?.token, body?.env)) return c.json({ error: "토큰이나 env가 올바르지 않습니다." }, 400);
    return c.json({ ok: true });
  });

  app.delete("/api/push/app/live", (c) => {
    const deviceId = phoneOf(c);
    if (!deviceId) return c.json(NOT_A_PHONE, 400);
    phoneLive.remove(deviceId);
    return c.json({ ok: true });
  });

  app.post("/api/push/app/test", async (c) => {
    const deviceId = phoneOf(c);
    if (!deviceId) return c.json(NOT_A_PHONE, 400);
    if (!phonePushAvailable()) return c.json(NO_RELAY, 503);
    const phone = phones().find((p) => p.deviceId === deviceId);
    if (!phone) return c.json({ error: "이 폰은 알림을 켜지 않았습니다." }, 409);
    return c.json({ ok: true, result: await sendToPhone(phone, "test") });
  });

  app.post("/api/push/subscribe", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { subscription?: unknown; label?: string };
    if (!isValidSubscription(body.subscription)) return c.json({ error: "구독 정보가 올바르지 않습니다." }, 400);
    addSubscription(body.subscription, typeof body.label === "string" ? body.label : undefined, remotePeers.get(c.req.raw)?.deviceId ?? ON_THIS_MAC);
    return c.json({ ok: true, count: listSubscriptions().length });
  });

  app.post("/api/push/unsubscribe", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { endpoint?: unknown };
    if (typeof body.endpoint !== "string") return c.json({ error: "endpoint가 필요합니다." }, 400);
    removeSubscription(body.endpoint);
    return c.json({ ok: true, count: listSubscriptions().length });
  });

  // Goes through the same path as real events: server "notify" event, then each browser's device settings decide.
  app.post("/api/notify/test", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { threadId?: unknown };
    emitLocalNotification({
      event: "done",
      dedupeKey: `test-local:${Date.now()}`,
      title: "Bridge 알림 시험",
      body: "데스크톱 알림이 켜져 있습니다.",
      level: "ok",
      threadId: typeof body.threadId === "string" ? body.threadId : undefined,
    });
    return c.json({ ok: true });
  });

  // Sends through every configured channel regardless of the event switches, so the user can check delivery.
  app.post("/api/push/test", async (c) => {
    const results = await deliverPush({
      event: "done",
      dedupeKey: `test:${Date.now()}`,
      phoneKind: "test",
      title: "Bridge 알림 시험",
      body: "이 알림이 보이면 휴대폰 알림이 연결된 것입니다.",
      level: "ok",
    });
    return c.json({ ok: true, results });
  });

  app.get("/api/settings/idle-compact", (c) => {
    return c.json({ settings: db.getIdleCompactSettings() });
  });

  app.patch("/api/settings/idle-compact", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Partial<IdleCompactSettings>;
    const settings = db.updateIdleCompactSettings({
      enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
      idleMinutes: typeof body.idleMinutes === "number" ? body.idleMinutes : undefined,
      minTokens: typeof body.minTokens === "number" ? body.minTokens : undefined,
      agyMinTokens: typeof body.agyMinTokens === "number" ? body.agyMinTokens : undefined,
    });
    return c.json({ settings });
  });

  app.get("/api/settings/agy-compact", (c) => {
    return c.json({
      settings: db.getAgyCompactSettings(normalizeAgyAutoCompactValue),
      active: getAgyAutoCompactOverride(),
    });
  });

  // threshold: token count (524288), K/M shorthand (512K), percent (50%), or null for AGY's default
  app.patch("/api/settings/agy-compact", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { threshold?: unknown };
    if (!("threshold" in body)) return c.json({ error: "threshold가 필요합니다." }, 400);
    const next = body.threshold === null ? null : normalizeAgyAutoCompactValue(body.threshold);
    if (body.threshold !== null && !next) {
      return c.json({ error: "토큰 수(524288), K/M 표기(512K), 비율(50%) 중 하나로 입력해 주세요." }, 400);
    }
    const settings = db.setAgyCompactSettings(next);
    const applied = setAgyAutoCompactOverride(next);
    return c.json({ settings, active: applied.value, daemon: applied.recycle });
  });

  app.post("/api/threads/:id/compact", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as {
      role?: "primary" | "verifier";
      focus?: string;
    };
    const out = await startThreadCompact(id, {
      role: body.role === "verifier" ? "verifier" : "primary",
      focus: typeof body.focus === "string" ? body.focus : "",
    });
    if (!out.ok) {
      return c.json({ error: out.error }, out.status as 400 | 404 | 409 | 500);
    }
    return c.json(out);
  });

  app.post("/api/threads/:id/fork-claude", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json()) as { role?: "primary" | "verifier"; sourceSessionId?: string };
    if (!body.sourceSessionId?.trim()) {
      return c.json({ error: "sourceSessionId가 필요합니다." }, 400);
    }
    const thread = db.getThread(id);
    if (!thread) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    const role = body.role ?? (thread.verifier_provider === "claude" ? "verifier" : "primary");
    orchestrator.queueFork(id, role, body.sourceSessionId);
    return c.json({ ok: true, role, queuedFork: body.sourceSessionId.trim() });
  });

  app.get("/api/threads/:id/stream", (c) => {
    const id = c.req.param("id");
    const lean = c.req.query("lean") === "1";
    c.header("X-Accel-Buffering", "no");
    c.header("Cache-Control", "no-cache, no-transform");
    return streamSSE(c, async (stream) => {
      let closed = false;
      let resolveDone: (() => void) | null = null;
      let timer: ReturnType<typeof setInterval> | null = null;
      let unsubscribe: (() => void) | null = null;

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
        resolveDone?.();
        resolveDone = null;
      };

      stream.onAbort(cleanup);

      unsubscribe = orchestrator.subscribe(id, (full) => {
        if (closed || (lean && full.type === "thinking_delta")) return;
        const ev = lean && (full.type === "turn_start" || full.type === "turn_done") ? { ...full, turn: leanTurn(full.turn) } : full;
        void stream
          .writeSSE({
            event: ev.type,
            data: JSON.stringify(ev),
          })
          .catch(cleanup);
      });

      await stream
        .writeSSE({
          event: "run_state",
          data: JSON.stringify({
            type: "run_state",
            threadId: id,
            running: orchestrator.isRunning(id),
          }),
        })
        .catch(cleanup);

      if (closed) return;

      for (const perm of orchestrator.getPendingPermissions(id)) {
        if (closed) return;
        await stream
          .writeSSE({
            event: "permission_request",
            data: JSON.stringify({ type: "permission_request", threadId: id, request: perm }),
          })
          .catch(cleanup);
      }

      if (closed) return;

      timer = setInterval(() => {
        if (closed) return;
        void stream.writeSSE({ event: "ping", data: "{}" }).catch(cleanup);
      }, 15_000);
      timer.unref?.();

      await new Promise<void>((resolve) => {
        if (closed) {
          resolve();
          return;
        }
        resolveDone = resolve;
      });
    });
  });

  const SECRET_FILE_RE =
    /^\.env(\.|$)|\.p8$|\.pem$|\.key$|^application-.*\.(yml|yaml|properties)$|credentials|secret|oauth[-_]?token|oauth_creds|^auth\.json$|^\.claude\.json$|^hosts\.yml$|_history$|^id_(rsa|ed25519|ecdsa)|^\.npmrc$|^\.netrc$|^cookies$|^\.(zshrc|zprofile|zshenv|bashrc|bash_profile|profile)$/i;

  const SENSITIVE_DIR_SEGMENTS = new Set([
    ".ssh",
    ".aws",
    ".gnupg",
    ".kube",
    ".appstoreconnect",
    ".codex",
    ".docker",
    "keychains",
  ]);

  function isSecretOrSensitivePath(absPath: string): boolean {
    const baseName = path.basename(absPath);
    if (SECRET_FILE_RE.test(baseName)) return true;
    const normalizedLower = absPath.toLowerCase();
    const parts = normalizedLower.split(path.sep);
    if (parts.some((seg) => SENSITIVE_DIR_SEGMENTS.has(seg))) return true;
    // Block ~/.config/gh and credential folders case-insensitively on macOS APFS
    if (normalizedLower.includes(`${path.sep}.config${path.sep}gh${path.sep}`)) return true;
    if (normalizedLower.includes(`${path.sep}.gemini${path.sep}config${path.sep}`)) return true;
    return false;
  }

  type PreviewKind = "markdown" | "image" | "pdf" | "html" | "code" | "text" | "binary";

  const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".bmp", ".avif"]);
  const MARKDOWN_EXTS = new Set([".md", ".mdx", ".markdown"]);
  const CODE_EXTS = new Set([
    ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".css", ".scss", ".less",
    ".py", ".swift", ".kt", ".java", ".go", ".rs", ".c", ".cpp", ".h", ".hpp",
    ".sh", ".zsh", ".bash", ".yml", ".yaml", ".toml", ".xml", ".sql", ".graphql",
    ".rb", ".php", ".dockerfile", ".makefile", ".gradle", ".plist",
  ]);
  const MIME_BY_EXT: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".bmp": "image/bmp",
    ".avif": "image/avif",
    ".pdf": "application/pdf",
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
  };

  function classifyFileKind(filePath: string, sampleBuf?: Buffer): PreviewKind {
    const ext = path.extname(filePath).toLowerCase();
    if (MARKDOWN_EXTS.has(ext)) return "markdown";
    if (IMAGE_EXTS.has(ext)) return "image";
    if (ext === ".pdf") return "pdf";
    if (ext === ".html" || ext === ".htm") return "html";
    if (CODE_EXTS.has(ext)) return "code";
    if (sampleBuf) {
      const len = Math.min(sampleBuf.length, 4096);
      for (let i = 0; i < len; i++) {
        if (sampleBuf[i] === 0) return "binary";
      }
    }
    return "text";
  }

  function getAllowedPreviewRoots(): string[] {
    const homeReal = fs.realpathSync.native(os.homedir());
    const roots = new Set<string>();
    const tryAdd = (dir: string) => {
      try {
        if (dir && fs.existsSync(dir)) {
          roots.add(fs.realpathSync.native(dir));
        }
      } catch {
        // ignore missing roots
      }
    };
    tryAdd(uploadsDir);
    tryAdd(path.join(homeReal, ".claude", "projects"));
    tryAdd(path.join(homeReal, ".claude", "skills"));
    tryAdd(path.join(homeReal, ".gemini", "antigravity-cli", "brain"));
    tryAdd(path.join(homeReal, ".gemini", "config", "skills"));
    tryAdd(path.join(homeReal, ".gemini", "config", "plugins"));
    tryAdd(path.join(homeReal, ".agents", "skills"));
    for (const p of db.listProjects()) {
      tryAdd(p.cwd);
      try {
        const extras = JSON.parse(p.extra_dirs_json || "[]");
        if (Array.isArray(extras)) {
          for (const ex of extras) if (typeof ex === "string") tryAdd(ex);
        }
      } catch {
        // ignore
      }
    }
    for (const t of db.listThreads()) {
      if (t.worktree_path) tryAdd(t.worktree_path);
    }
    return Array.from(roots);
  }

  function isPathUnderAnyRoot(realPath: string, roots: string[]): boolean {
    const lowerTarget = realPath.toLowerCase();
    for (const r of roots) {
      const lowerRoot = r.toLowerCase();
      if (lowerTarget === lowerRoot || lowerTarget.startsWith(lowerRoot + path.sep)) return true;
    }
    return false;
  }

  function resolveHomeConfinedFile(rawPath: string): { ok: true; realPath: string } | { ok: false; status: 400 | 403 | 404; error: string; code?: string } {
    const trimmed = rawPath.trim();
    if (!trimmed) return { ok: false, status: 400, error: "path 쿼리가 필요합니다." };
    const homeReal = fs.realpathSync.native(os.homedir());
    const expanded = trimmed.startsWith("~/")
      ? path.join(homeReal, trimmed.slice(2))
      : trimmed;
    const resolved = path.resolve(expanded);
    if (resolved !== homeReal && !resolved.startsWith(homeReal + path.sep)) {
      return { ok: false, status: 403, error: "홈 디렉터리 밖 파일은 미리볼 수 없습니다.", code: "outside_home" };
    }
    if (isSecretOrSensitivePath(resolved)) {
      return { ok: false, status: 403, error: "보안상 비밀 파일은 미리볼 수 없습니다.", code: "secret" };
    }
    try {
      const realPath = fs.realpathSync.native(resolved);
      if (realPath !== homeReal && !realPath.startsWith(homeReal + path.sep)) {
        return { ok: false, status: 403, error: "홈 디렉터리 밖 파일은 미리볼 수 없습니다.", code: "outside_home" };
      }
      if (isSecretOrSensitivePath(realPath)) {
        return { ok: false, status: 403, error: "보안상 비밀 파일은 미리볼 수 없습니다.", code: "secret" };
      }
      const allowedRoots = getAllowedPreviewRoots();
      if (!isPathUnderAnyRoot(realPath, allowedRoots)) {
        return { ok: false, status: 403, error: "등록된 프로젝트 또는 허용된 작업 폴더 내 파일만 미리볼 수 있습니다.", code: "not_allowed" };
      }
      const st = fs.statSync(realPath);
      if (!st.isFile()) return { ok: false, status: 400, error: "파일이 아닙니다." };
      return { ok: true, realPath };
    } catch {
      return { ok: false, status: 404, error: "파일을 찾을 수 없습니다.", code: "missing" };
    }
  }

  function buildFilePreviewPayload(displayPath: string, targetReal: string) {
    const st = fs.statSync(targetReal);
    const ext = path.extname(targetReal).toLowerCase();
    const preliminary = classifyFileKind(targetReal);
    if (preliminary === "image" || preliminary === "pdf") {
      return {
        path: displayPath,
        absPath: targetReal,
        size: st.size,
        kind: preliminary,
        truncated: false,
        content: "",
        rawUrl: `/api/files/raw?path=${encodeURIComponent(targetReal)}`,
      };
    }
    const maxRead = 240_000;
    const truncated = st.size > maxRead;
    const fd = fs.openSync(targetReal, "r");
    const buf = Buffer.alloc(Math.min(st.size, maxRead));
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const slice = buf.subarray(0, bytes);
    const kind = classifyFileKind(targetReal, slice);
    if (kind === "binary") {
      return {
        path: displayPath,
        absPath: targetReal,
        size: st.size,
        kind: "binary" as PreviewKind,
        truncated: false,
        content: `[바이너리 파일(${ext || "unknown"}, ${st.size.toLocaleString()} B)은 텍스트로 미리볼 수 없습니다.]`,
        rawUrl: `/api/files/raw?path=${encodeURIComponent(targetReal)}`,
      };
    }
    return {
      path: displayPath,
      absPath: targetReal,
      size: st.size,
      kind,
      truncated,
      content: slice.toString("utf8"),
      rawUrl: `/api/files/raw?path=${encodeURIComponent(targetReal)}`,
    };
  }

  app.get("/api/projects/:id/file", (c) => {
    const proj = db.getProject(c.req.param("id"));
    if (!proj) return c.json({ error: "프로젝트를 찾을 수 없습니다." }, 404);
    const threadId = c.req.query("threadId");
    const thread = threadId ? db.getThread(threadId) : undefined;
    const baseDir = thread && thread.project_id === proj.id && thread.worktree_path ? thread.worktree_path : proj.cwd;
    const rel = String(c.req.query("path") || "").trim();
    if (!rel) return c.json({ error: "path 쿼리가 필요합니다." }, 400);
    if (isSecretOrSensitivePath(rel)) {
      return c.json({
        path: rel,
        kind: "text",
        redacted: true,
        content: "[보안상 비밀 파일 내용은 화면에 표시하지 않습니다.]",
      });
    }
    try {
      const rootReal = fs.realpathSync(baseDir);
      const targetAbs = path.resolve(rootReal, rel);
      if (targetAbs !== rootReal && !targetAbs.startsWith(rootReal + path.sep)) {
        return c.json({ error: "프로젝트 폴더 밖 파일은 열 수 없습니다." }, 403);
      }
      const targetReal = fs.realpathSync(targetAbs);
      if (targetReal !== rootReal && !targetReal.startsWith(rootReal + path.sep)) {
        return c.json({ error: "프로젝트 폴더 밖 파일은 열 수 없습니다." }, 403);
      }
      if (isSecretOrSensitivePath(targetReal)) {
        return c.json({
          path: rel,
          kind: "text",
          redacted: true,
          content: "[보안상 비밀 파일 내용은 화면에 표시하지 않습니다.]",
        });
      }
      const st = fs.statSync(targetReal);
      if (!st.isFile()) return c.json({ error: "파일이 아닙니다." }, 400);
      return c.json(buildFilePreviewPayload(rel, targetReal));
    } catch {
      return c.json({ error: "파일을 읽을 수 없습니다.", code: "missing" }, 404);
    }
  });

  app.get("/api/files/read", (c) => {
    const rawPath = String(c.req.query("path") || "");
    const res = resolveHomeConfinedFile(rawPath);
    if (!res.ok) return c.json({ error: res.error, code: res.code }, res.status);
    try {
      return c.json(buildFilePreviewPayload(res.realPath, res.realPath));
    } catch {
      return c.json({ error: "파일을 읽을 수 없습니다." }, 404);
    }
  });

  app.get("/api/files/raw", async (c) => {
    const rawPath = String(c.req.query("path") || "");
    const res = resolveHomeConfinedFile(rawPath);
    if (!res.ok) return c.text(res.error, res.status);
    const ext = path.extname(res.realPath).toLowerCase();
    const mime = MIME_BY_EXT[ext] || "application/octet-stream";
    try {
      const st = fs.statSync(res.realPath);
      const previewMaxMB = getSettings().advanced.previewMaxMB;
      if (st.size > previewMaxMB * 1024 * 1024) {
        return c.text(`${previewMaxMB}MB를 초과하는 파일은 미리볼 수 없습니다.`, 413);
      }
      const small = await smaller(c, res.realPath);
      if (small) return small;
      const isHtml = ext === ".html" || ext === ".htm";
      const isSvg = ext === ".svg";
      let body: BodyInit;
      const headers: Record<string, string> = {
        "Content-Type": mime,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-cache",
        "Permissions-Policy": "microphone=(), camera=()",
        // Null-origin sandbox isolates HTML/SVG from Bridge APIs while allowing full CSS/fonts/CDN visualization libs
        "Content-Security-Policy": isHtml
          ? "sandbox allow-scripts allow-forms; connect-src 'none'"
          : isSvg
            ? "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:"
            : "sandbox",
      };
      if (isHtml) {
        const rawBytes = fs.readFileSync(res.realPath);
        const theme = c.req.query("theme") === "dark" ? "dark" : "light";
        const themeStyle =
          theme === "dark"
            ? `<style data-bridge-theme>:root{color-scheme:dark;--background:#1f1e1c;--foreground:#eceae4;--card:#292724;--card-foreground:#eceae4;--popover:#292724;--popover-foreground:#eceae4;--muted:#302e2a;--muted-foreground:#a4a096;--secondary:#302e2a;--secondary-foreground:#eceae4;--accent:#36332e;--accent-foreground:#eceae4;--primary:#d97757;--primary-foreground:#ffffff;--border:#3c3934;--input:#3c3934;--ring:#d97757;--code-foreground:#eceae4;--destructive:#e05a47;--error:#e05a47;--warning:#e5a93c;--success:#3fb950;--chart-1:#d97757;--chart-2:#3fb950;--chart-3:#5b8def;--chart-4:#e5a93c;--chart-5:#8fb4d9;}</style>`
            : `<style data-bridge-theme>:root{color-scheme:light;--background:#faf9f5;--foreground:#1f1e1c;--card:#ffffff;--card-foreground:#1f1e1c;--popover:#ffffff;--popover-foreground:#1f1e1c;--muted:#f2f0ea;--muted-foreground:#6b6860;--secondary:#f2f0ea;--secondary-foreground:#1f1e1c;--accent:#ece9e0;--accent-foreground:#1f1e1c;--primary:#c86443;--primary-foreground:#ffffff;--border:#e5e2d9;--input:#e5e2d9;--ring:#c86443;--code-foreground:#1f1e1c;--destructive:#c93b2b;--error:#c93b2b;--warning:#b87a14;--success:#1c7f56;--chart-1:#c86443;--chart-2:#1c7f56;--chart-3:#2f7cf6;--chart-4:#b87a14;--chart-5:#7c5ce7;}</style>`;
        const htmlStr = rawBytes.toString("utf8");
        body = /<head[^>]*>/i.test(htmlStr)
          ? htmlStr.replace(/<head([^>]*)>/i, `<head$1>${themeStyle}`)
          : `${themeStyle}${htmlStr}`;
      } else {
        body = Readable.toWeb(fs.createReadStream(res.realPath)) as unknown as BodyInit;
        headers["Content-Length"] = String(st.size);
      }
      return new Response(body, {
        status: 200,
        headers,
      });
    } catch {
      return c.text("파일을 읽을 수 없습니다.", 404);
    }
  });

  function resolveHomeConfinedEntry(
    rawPath: string
  ): { ok: true; realPath: string } | { ok: false; status: 400 | 403 | 404; error: string; code?: string } {
    const trimmed = rawPath.trim();
    if (!trimmed) return { ok: false, status: 400, error: "path가 필요합니다." };
    const homeReal = fs.realpathSync.native(os.homedir());
    const expanded = trimmed.startsWith("~/") ? path.join(homeReal, trimmed.slice(2)) : trimmed;
    const resolved = path.resolve(expanded);
    if (resolved !== homeReal && !resolved.startsWith(homeReal + path.sep)) {
      return { ok: false, status: 403, error: "홈 디렉터리 밖 경로는 열 수 없습니다.", code: "outside_home" };
    }
    if (isSecretOrSensitivePath(resolved)) {
      return { ok: false, status: 403, error: "보안상 비밀 파일에는 사용할 수 없습니다.", code: "secret" };
    }
    try {
      const realPath = fs.realpathSync.native(resolved);
      if (realPath !== homeReal && !realPath.startsWith(homeReal + path.sep)) {
        return { ok: false, status: 403, error: "홈 디렉터리 밖 경로는 열 수 없습니다.", code: "outside_home" };
      }
      if (isSecretOrSensitivePath(realPath)) {
        return { ok: false, status: 403, error: "보안상 비밀 파일에는 사용할 수 없습니다.", code: "secret" };
      }
      const allowedRoots = getAllowedPreviewRoots();
      if (!isPathUnderAnyRoot(realPath, allowedRoots)) {
        return { ok: false, status: 403, error: "허용된 프로젝트 또는 작업 폴더 내 경로만 사용할 수 있습니다.", code: "not_allowed" };
      }
      fs.statSync(realPath);
      return { ok: true, realPath };
    } catch {
      return { ok: false, status: 404, error: "경로를 찾을 수 없습니다.", code: "missing" };
    }
  }

  function isLocalDesktopClient(c: { env?: unknown }): boolean {
    const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
    const remoteIp = incoming?.socket?.remoteAddress;
    if (!remoteIp) return Boolean(process.env.NODE_TEST_CONTEXT);
    return isLoopbackIp(remoteIp);
  }

  const execFileAsync = promisify(execFile);

  /** `code` is what the page tells the user by (src/utils/fileProblem.ts). */
  const openAnswer = (c: Context, res: OpenResult, error: string, more: Record<string, unknown> = {}) =>
    res.ok ? c.json({ ok: true, ...more }) : c.json({ error, code: res.reason }, res.reason === "runs" ? 403 : res.reason === "missing" ? 404 : 500);

  // Where a file named in a conversation really is. It only tells: reading and opening check the path again.
  app.get("/api/threads/:id/find-file", async (c) => {
    const thread = db.getThread(c.req.param("id"));
    const project = thread && db.getProject(thread.project_id);
    if (!thread || !project) return c.json({ error: "스레드를 찾을 수 없습니다." }, 404);
    if (agentOf(c)) return c.json({ error: "사용자의 화면에서만 쓸 수 있습니다." }, 403);
    const wanted = String(c.req.query("path") || "").trim();
    if (!wanted) return c.json({ error: "path 쿼리가 필요합니다." }, 400);
    let extras: unknown;
    try {
      extras = JSON.parse(project.extra_dirs_json || "[]");
    } catch {
      extras = [];
    }
    // Only the window on this Mac can show a file outside the folders that may be read, so nobody else hears of one.
    const here = windowCalls.has(c.req.raw);
    const roots = getAllowedPreviewRoots();
    c.header("Cache-Control", "no-store");
    return c.json(
      await findFile({
        wanted,
        base: thread.worktree_path || project.cwd,
        project: project.cwd,
        extras: Array.isArray(extras) ? extras.filter((x): x is string => typeof x === "string") : [],
        texts: db.turnTexts(thread.id),
        home: os.homedir(),
        isSecret: isSecretOrSensitivePath,
        mayTell: (real) => here || isPathUnderAnyRoot(real, roots),
      })
    );
  });

  app.post("/api/files/reveal", async (c) => {
    if (!isLocalDesktopClient(c)) return c.json({ error: "로컬 데스크톱에서만 사용할 수 있습니다." }, 403);
    if (process.platform !== "darwin") return c.json({ error: "macOS에서만 지원됩니다." }, 501);
    const body = (await c.req.json().catch(() => ({}))) as { path?: string };
    const res = resolveHomeConfinedEntry(String(body.path || ""));
    if (!res.ok) return c.json({ error: res.error, code: res.code }, res.status);
    try {
      await execFileAsync("open", ["-R", res.realPath], { timeout: 5000 });
      return c.json({ ok: true });
    } catch {
      return c.json({ error: "Finder에서 열지 못했습니다." }, 500);
    }
  });

  app.post("/api/files/open", async (c) => {
    if (!isLocalDesktopClient(c)) return c.json({ error: "로컬 데스크톱에서만 사용할 수 있습니다." }, 403);
    if (process.platform !== "darwin") return c.json({ error: "macOS에서만 지원됩니다." }, 501);
    const body = (await c.req.json().catch(() => ({}))) as { path?: string };
    const res = resolveHomeConfinedEntry(String(body.path || ""));
    if (!res.ok) return c.json({ error: res.error, code: res.code }, res.status);
    return openAnswer(c, await openDefault(res.realPath), "기본 앱으로 열지 못했습니다.");
  });

  app.post("/api/files/open-editor", async (c) => {
    if (!isLocalDesktopClient(c)) return c.json({ error: "로컬 데스크톱에서만 사용할 수 있습니다." }, 403);
    if (process.platform !== "darwin") return c.json({ error: "macOS에서만 지원됩니다." }, 501);
    const body = (await c.req.json().catch(() => ({}))) as { path?: string };
    const res = resolveHomeConfinedEntry(String(body.path || ""));
    if (!res.ok) return c.json({ error: res.error, code: res.code }, res.status);
    const editors = [
      "/Applications/Cursor.app",
      "/Applications/Visual Studio Code.app",
      "/Applications/Zed.app",
      "/Applications/Antigravity.app",
    ];
    const editorApp = editors.find((p) => fs.existsSync(p));
    return openAnswer(c, await openInEditor(res.realPath, editorApp), "에디터로 열지 못했습니다.", { editor: editorApp ? path.basename(editorApp, ".app") : "default" });
  });

  app.post("/api/files/copy-file", async (c) => {
    if (!isLocalDesktopClient(c)) return c.json({ error: "로컬 데스크톱에서만 사용할 수 있습니다." }, 403);
    if (process.platform !== "darwin") return c.json({ error: "macOS에서만 지원됩니다." }, 501);
    const body = (await c.req.json().catch(() => ({}))) as { path?: string };
    const res = resolveHomeConfinedEntry(String(body.path || ""));
    if (!res.ok) return c.json({ error: res.error, code: res.code }, res.status);
    try {
      await execFileAsync(
        "osascript",
        [
          "-e",
          "on run argv",
          "-e",
          "set the clipboard to (POSIX file (item 1 of argv))",
          "-e",
          "end run",
          "--",
          res.realPath,
        ],
        { timeout: 5000 }
      );
      return c.json({ ok: true });
    } catch {
      return c.json({ error: "파일을 클립보드에 복사하지 못했습니다." }, 500);
    }
  });

  // Interactive macOS PTY Terminal endpoints for RightDrawer
  app.post("/api/terminals", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      cwd?: string;
      projectId?: string;
      threadId?: string;
      cols?: number;
      rows?: number;
      forceNew?: boolean;
      zlePaste?: string | null;
    };
    let cwd = body.cwd?.trim() || "";
    if (!cwd && body.threadId) {
      const th = db.getThread(body.threadId);
      if (th?.worktree_path && fs.existsSync(th.worktree_path)) cwd = th.worktree_path;
      else if (th) {
        const p = db.getProject(th.project_id);
        if (p) cwd = p.cwd;
      }
    }
    if (!cwd && body.projectId) {
      const p = db.getProject(body.projectId);
      if (p) cwd = p.cwd;
    }
    if (!cwd) cwd = process.cwd();
    const checkedTermDir = resolveInsideHomeDir(cwd);
    if (!checkedTermDir.ok) {
      return c.json({ error: checkedTermDir.error }, checkedTermDir.status);
    }
    const session = terminals.createOrGet(
      checkedTermDir.realPath,
      Number(body.cols || 80),
      Number(body.rows || 24),
      Boolean(body.forceNew),
      body.zlePaste ?? null
    );
    return c.json({ session });
  });

  app.get("/api/terminals/:id/stream", (c) => {
    const id = c.req.param("id");
    const session = terminals.get(id);
    if (!session) return c.json({ error: "터미널 세션을 찾을 수 없습니다." }, 404);
    c.header("X-Accel-Buffering", "no");
    c.header("Cache-Control", "no-cache, no-transform");
    return streamSSE(c, async (stream) => {
      let closed = false;
      let resolveDone: (() => void) | null = null;
      let hb: ReturnType<typeof setInterval> | null = null;
      let unsub: (() => void) | null = null;
      const queued: Array<{ type: "output" | "exit"; data?: string; code?: number | null }> = [];
      let replaying = true;

      const cleanup = () => {
        if (closed) return;
        closed = true;
        queued.length = 0;
        if (hb) {
          clearInterval(hb);
          hb = null;
        }
        if (unsub) {
          unsub();
          unsub = null;
        }
        resolveDone?.();
        resolveDone = null;
      };

      stream.onAbort(cleanup);

      // Subscribe BEFORE snapshotting scrollback so zero bytes are lost in between
      unsub = terminals.subscribe(id, (ev) => {
        if (closed) return;
        if (replaying) {
          queued.push(ev);
          return;
        }
        void stream
          .writeSSE({
            event: ev.type,
            data: JSON.stringify(ev.type === "output" ? { data: ev.data ?? "" } : { code: ev.code ?? 0 }),
          })
          .catch(cleanup);
      });

      const scrollback = terminals.getScrollback(id);
      await stream.writeSSE({ event: "replay", data: JSON.stringify({ data: scrollback }) }).catch(cleanup);
      replaying = false;
      for (const ev of queued) {
        if (closed) break;
        await stream
          .writeSSE({
            event: ev.type,
            data: JSON.stringify(ev.type === "output" ? { data: ev.data ?? "" } : { code: ev.code ?? 0 }),
          })
          .catch(cleanup);
      }
      queued.length = 0;
      if (closed) return;
      if (!session.alive) {
        cleanup();
        await stream.writeSSE({ event: "exit", data: JSON.stringify({ code: 0 }) }).catch(() => {});
        return;
      }
      hb = setInterval(() => {
        if (closed) return;
        void stream.writeSSE({ event: "ping", data: "ok" }).catch(cleanup);
      }, 20_000);
      hb.unref?.();
      await new Promise<void>((resolve) => {
        if (closed) {
          resolve();
          return;
        }
        resolveDone = resolve;
      });
    });
  });

  app.post("/api/terminals/:id/input", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as { data?: string };
    if (typeof body.data !== "string") return c.json({ error: "data 문자열이 필요합니다." }, 400);
    const ok = terminals.write(id, body.data);
    if (!ok) return c.json({ error: "터미널 세션이 종료되었거나 없습니다." }, 404);
    return c.json({ ok: true });
  });

  app.post("/api/terminals/:id/resize", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as { cols?: number; rows?: number };
    const cols = Number(body.cols || 80);
    const rows = Number(body.rows || 24);
    const ok = terminals.resize(id, cols, rows);
    if (!ok) return c.json({ error: "터미널 세션이 종료되었거나 없습니다." }, 404);
    return c.json({ ok: true });
  });

  app.delete("/api/terminals/:id", (c) => {
    const id = c.req.param("id");
    terminals.kill(id);
    return c.json({ ok: true });
  });

  app.get("/api/board", (c) => {
    const projects = db.listProjects();
    const projMap = new Map(projects.map((p) => [p.id, p]));
    const hidden = hiddenBots(db, agentOf(c));
    const threads = db.listThreads().filter((t) => !t.archived && !hidden(t.bot_id));
    const items = threads.map((t) => {
      const latest = db.getLatestTurnPreview(t.id);
      const live = latest && latest.status === "running" ? orchestrator.getLiveTurnOverlay(latest.id) : undefined;
      const rawText = latest ? (live?.response || (latest.role === "user" ? latest.prompt : latest.response)) : "";
      const asked = orchestrator.hasPendingPermission(t.id) ? db.lastPrompt(t.id, 300) : null;
      const running = orchestrator.isRunning(t.id);
      return {
        thread: {
          ...t,
          running,
          ...(running ? orchestrator.getLiveRunMeta(t.id) : { runStartedAt: null, liveTool: null }),
          waitingApproval: orchestrator.hasPendingPermission(t.id),
        },
        project: projMap.get(t.project_id) ?? null,
        pendingPermissions: orchestrator.getPendingPermissions(t.id),
        // What led to the question, to answer it without opening the session.
        lastPrompt: asked?.text ?? null,
        // "user", "session" or the messenger it came through; the session, when one sent it.
        lastPromptSource: asked?.source ?? null,
        lastPromptThreadId: asked?.threadId ?? null,
        branch: orchestrator.hasPendingPermission(t.id) ? branchNow(t.worktree_path || projMap.get(t.project_id)?.cwd || "") : null,
        lastTurn: latest
          ? {
              role: latest.role,
              provider: latest.provider,
              status: latest.status,
              snippet: rawText.replace(/\s+/g, " ").trim().slice(0, 180),
              created_at: latest.created_at,
            }
          : null,
      };
    });
    return c.json({ items, schedules: db.listSchedules().filter((s) => !hidden(s.bot_id)) });
  });

  const reviewSource = (t: ThreadRecord): ReviewQueueSourceItem => {
    const latest = db.getLatestTurnPreview(t.id);
    const live = latest && latest.status === "running" ? orchestrator.getLiveTurnOverlay(latest.id) : undefined;
    const rawText = latest ? (live?.response || (latest.role === "user" ? latest.prompt : latest.response)) : "";
    const handoffs = db.listHandoffs(t.id);
    return {
      thread: {
        ...t,
        running: orchestrator.isRunning(t.id),
        waitingApproval: orchestrator.hasPendingPermission(t.id),
      },
      project: db.getProject(t.project_id) ?? null,
      pendingPermissions: orchestrator.getPendingPermissions(t.id),
      latestHandoff: handoffs.length > 0 ? handoffs[handoffs.length - 1] : null,
      lastSnippet: rawText.replace(/\s+/g, " ").trim().slice(0, 180),
    };
  };

  app.get("/api/review-queue", async (c) => {
    const hidden = hiddenBots(db, agentOf(c));
    const sources = db.listThreads().filter((t) => !t.archived && !hidden(t.bot_id)).map(reviewSource);
    const items = await buildReviewQueue(sources);
    return c.json({ items });
  });

  const botFiles = new BotFiles(dataDir);
  orchestrator.setBotContextProvider((botId, provider) => {
    const bot = db.getBot(botId);
    return bot ? botFiles.contextBlock(bot, provider, db.isWorkBot(bot.id)) : "";
  });
  const { homeThread: botHomeThread } = registerBotRoutes({
    app,
    db,
    orchestrator,
    files: botFiles,
    reviewSource,
    callerThread: (c) => agentOf(c)?.thread ?? null,
    agentScope: agentOf,
    messenger: { pause: (id) => telegram.pause(id), resume: (id) => telegram.resume(id), disconnect: (id) => telegram.disconnect(id) },
    send: (threadId, prompt, sourceThreadId) => void submitMessage(threadId, { prompt, source: "session", sourceThreadId }),
    askForDraft: opts.askForDraft ?? askClaude,
  });

  const schedules: ScheduleRunner = new ScheduleRunner({
    db,
    orchestrator,
    homeThread: botHomeThread,
    submit: (threadId, prompt, connector, onTurn) =>
      orchestrator.sendUserMessage(threadId, prompt, { target: "primary", autoVerify: false, sourceKind: connector, onAccepted: onTurn }),
    isBusy: (threadId) => orchestrator.isRunning(threadId) || compactingThreads.has(threadId) || orchestrator.pausing || db.resume.isOpen(threadId),
    conversations: (connector, botId) => (connector === "slack" ? db.connectors.conversations("slack") : telegram.conversations(botId)),
    unreachable: (connector, threadId) => (connector === "slack" ? slack : telegram).unreachable(threadId),
    notify,
    look: (s, seen) => look(s, seen, db, orchestrator, opts.watch),
    asks: (botId, threadId, since) => botFiles.proposals(botId).some((p) => p.threadId === threadId && p.at >= since),
  });
  schedules.recover();
  orchestrator.noticeFilter = (threadId, event, turn) => schedules.wantsNotice(threadId, event, turn);
  orchestrator.addRunFinishedListener((threadId, turn, aborted) => schedules.onAnswered(threadId, turn, aborted));
  orchestrator.addAnsweredListener((threadId, turn) => schedules.onAnswered(threadId, turn));
  orchestrator.cutEndListeners.add((threadId, how) => schedules.onCutEnd(threadId, how));

  // Outside services. Nothing connects until the user turns one on.
  const connectorDeps = (id: ConnectorId) => ({
    db,
    orchestrator,
    submit: (threadId: string, prompt: string) => {
      const mode = getSettings().general.busySendMode;
      return submitMessage(threadId, { prompt, source: id, steer: mode === "steer", interrupt: mode === "interrupt" });
    },
    isQuiet: (threadId: string, turn: TurnRecord) => schedules.isQuiet(threadId, turn),
    isQueued: (threadId: string) => messageQueue.list(threadId).length > 0,
    resumeQueue: (threadId: string) => {
      messageQueue.clearHold(threadId);
      messageQueue.drain(threadId);
    },
    log: (msg: string) => console.log(msg),
  });
  const slack = new SlackConnector({ ...connectorDeps("slack"), settings: () => getSettings().slack });
  const telegram = new TelegramConnectors(connectorDeps("telegram"));
  slack.sync();
  telegram.start();
  const offConnectorSettings = onSettingsChange((next, prev) => {
    if (JSON.stringify(next.slack) !== JSON.stringify(prev.slack)) slack.sync(prev.slack);
    if (prev.voice.geminiKey && next.voice.geminiKey !== prev.voice.geminiKey) db.scrub();
  });
  const stopConnectors = () => {
    offConnectorSettings();
    phoneLive.stop();
    ownerNotes?.stop();
    slack.stop();
    telegram.stop();
  };

  app.get("/api/connectors", (c) => c.json({ connectors: [slack.status()], telegram: telegram.views().filter((v) => !hiddenBots(db, agentOf(c))(v.botId)) }));
  // A bot's own Telegram bot. The user's windows only: refuseAgentCall lets no program of an agent write here.
  const telegramCall = async (c: Context, job: () => unknown) => {
    try {
      return c.json(((await job()) ?? { ok: true }) as Record<string, unknown>);
    } catch (err) {
      if (!(err instanceof TelegramSetupError)) console.warn(`[telegram] setup failed: ${err instanceof Error ? err.message : String(err)}`);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  };
  app.put("/api/bots/:id/telegram", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { token?: unknown };
    return telegramCall(c, () => telegram.connect(c.req.param("id"), typeof body.token === "string" ? body.token.trim() : ""));
  });
  app.patch("/api/bots/:id/telegram", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as { removeUser?: unknown; allowCompany?: unknown; claudePermMode?: unknown };
    return telegramCall(c, () =>
      telegram.update(id, {
        // People come in only by opening a link of this bot (createLink), never by number.
        ...(typeof body.removeUser === "string" ? { allowedUsers: (db.telegramLinks.get(id)?.allowedUsers ?? []).filter((u) => u !== body.removeUser) } : {}),
        ...(typeof body.allowCompany === "boolean" ? { allowCompany: body.allowCompany } : {}),
        ...(PERM_MODES.some((m) => m === body.claudePermMode) ? { claudePermMode: body.claudePermMode as ClaudePermMode } : {}),
      })
    );
  });
  app.delete("/api/bots/:id/telegram", (c) => telegramCall(c, () => telegram.disconnect(c.req.param("id"))));
  app.post("/api/bots/:id/telegram/link", (c) => telegramCall(c, () => telegram.createLink(c.req.param("id"))));
  app.post("/api/bots/:id/telegram/test", (c) => telegramCall(c, () => telegram.test(c.req.param("id"))));
  app.get("/api/connectors/slack/manifest", (c) => c.json(SLACK_MANIFEST));
  app.post("/api/connectors/slack/test", async (c) => c.json(await slack.test()));

  app.get("/api/schedules", (c) => {
    const hidden = hiddenBots(db, agentOf(c));
    return c.json({ schedules: db.listSchedules().filter((s) => !hidden(s.bot_id)) });
  });

  const WRONG_TIME = "예약 시각은 00:00에서 23:59 사이로 적어 주세요.";
  app.post("/api/schedules", async (c) => {
    const body = (await c.req.json()) as Record<string, unknown> & {
      name?: string;
      project_id?: string;
      thread_id?: string | null;
      bot_id?: string | null;
      prompt?: string;
      interval_minutes?: number;
      daily_time?: string | null;
      enabled?: boolean;
    };
    const bot = typeof body.bot_id === "string" ? db.getBot(body.bot_id) : undefined;
    if (body.bot_id && !bot) return c.json({ error: "봇을 찾을 수 없습니다." }, 404);
    if (bot) body.project_id = bot.project_id;
    if (!body.project_id || !body.prompt?.trim()) {
      return c.json({ error: "project_id와 prompt가 필요합니다." }, 400);
    }
    if (!db.getProject(body.project_id)) {
      return c.json({ error: "프로젝트를 찾을 수 없습니다." }, 404);
    }
    if (body.daily_time && !asTime(body.daily_time)) return c.json({ error: WRONG_TIME }, 400);
    const problem = watchProblem(readScheduleOptions(body), bot);
    if (problem) return c.json({ error: problem }, 400);
    const schedule = db.createSchedule({
      name: body.name || body.prompt.slice(0, 32),
      project_id: body.project_id,
      thread_id: body.thread_id ?? null,
      bot_id: bot?.id ?? null,
      prompt: body.prompt,
      interval_minutes: body.interval_minutes,
      daily_time: asTime(body.daily_time),
      ...readScheduleOptions(body),
      enabled: body.enabled,
    });
    // Conversations that began before bots were told how to answer a scheduled run read it now.
    if (bot) orchestrator.markBotContextStale(db.listThreads().filter((t) => t.bot_id === bot.id).map((t) => t.id));
    return c.json({ schedule }, 201);
  });

  app.patch("/api/schedules/:id", async (c) => {
    const body = (await c.req.json()) as Record<string, unknown> & {
      name?: string;
      prompt?: string;
      interval_minutes?: number;
      daily_time?: string | null;
      enabled?: boolean;
    };
    if (body.daily_time && !asTime(body.daily_time)) return c.json({ error: WRONG_TIME }, 400);
    const cur = db.getSchedule(c.req.param("id"));
    if (cur && (body.enabled === true || "watch" in body || "watch_url" in body)) {
      const problem = watchProblem({ ...cur, ...readScheduleOptions(body) }, cur.bot_id ? db.getBot(cur.bot_id) : undefined);
      if (problem) return c.json({ error: problem }, 400);
    }
    const updated = db.updateSchedule(c.req.param("id"), {
      name: typeof body.name === "string" ? body.name : undefined,
      prompt: typeof body.prompt === "string" ? body.prompt : undefined,
      interval_minutes: typeof body.interval_minutes === "number" ? body.interval_minutes : undefined,
      daily_time: body.daily_time !== undefined ? asTime(body.daily_time) : undefined,
      ...readScheduleOptions(body),
      enabled: typeof body.enabled === "boolean" ? (body.enabled ? 1 : 0) : undefined,
    });
    if (!updated) return c.json({ error: "예약 작업을 찾을 수 없습니다." }, 404);
    return c.json({ schedule: updated });
  });

  app.delete("/api/schedules/:id", (c) => {
    db.deleteSchedule(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post("/api/schedules/:id/run", async (c) => {
    try {
      const out = await schedules.run(c.req.param("id"));
      return c.json(out);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "실행 실패" }, 400);
    }
  });

  // Lightweight local scheduler ticker (checks every 30s; disabled in unit tests)
  if (!process.env.NODE_TEST_CONTEXT) {
    const schedTimer = setInterval(() => void schedules.tick(), 30_000);
    schedTimer.unref?.();

    // Idle session auto-compaction ticker (Claude Code parity: compacts large idle sessions before 1h prompt-cache expiry)
    let idleCompactRunning = false;
    const idleCompactTimer = setInterval(() => {
      if (idleCompactRunning || orchestrator.pausing) return;
      const settings = db.getIdleCompactSettings();
      if (!settings.enabled) return;
      const candidate = findIdleCompactCandidate({
        db,
        settings,
        isThreadBusy: (tid) =>
          orchestrator.isRunning(tid) || orchestrator.hasPendingPermission(tid) || compactingThreads.has(tid) || db.resume.isOpen(tid),
        attemptedTurnByThread: idleCompactAttempted,
        inspectClaudeContext: (cwd, model, sessionId, latestUsage) =>
          inspectThreadContext({ cwd, provider: "claude", model, sessionId, latestUsage }),
      });
      if (!candidate) return;
      idleCompactAttempted.set(candidate.thread.id, candidate.latestTurnId);
      if (idleCompactAttempted.size > 200) {
        const oldestKey = idleCompactAttempted.keys().next().value;
        if (oldestKey !== undefined) idleCompactAttempted.delete(oldestKey);
      }
      idleCompactRunning = true;
      console.log(
        `[bridge-server] idle auto-compact: thread=${candidate.thread.id} (${candidate.thread.title}) idle=${candidate.idleMinutes}m tokens=${candidate.contextTokens}`
      );
      void startThreadCompact(candidate.thread.id, {
        role: "primary",
        autoIdle: { idleMinutes: candidate.idleMinutes, contextTokens: candidate.contextTokens },
      })
        .then((res) => {
          if (!res.ok) {
            console.warn(`[bridge-server] idle auto-compact failed (${candidate.thread.id}): ${res.error}`);
          }
        })
        .catch((err) => {
          console.warn(
            `[bridge-server] idle auto-compact error (${candidate.thread.id}): ${err instanceof Error ? err.message : String(err)}`
          );
        })
        .finally(() => {
          idleCompactRunning = false;
        });
    }, 60_000);
    idleCompactTimer.unref?.();

    // New models can appear without a CLI update, and nobody may open the model list for days
    const catalogTimer = setInterval(() => void getProvidersCatalog(true).catch(() => {}), 6 * 60 * 60_000);
    catalogTimer.unref?.();

    // CLI update tracker: claude -p never self-updates, so run `claude update` and `codex update` periodically and
    // record agy's version. Mode and interval come from settings (BRIDGE_CLI_UPDATE / _HOURS are the first defaults)
    // and are rescheduled when they change.
    let cliFirstTimer: ReturnType<typeof setTimeout> | null = null;
    let cliTimer: ReturnType<typeof setInterval> | null = null;
    const scheduleCliUpdates = () => {
      if (cliFirstTimer) clearTimeout(cliFirstTimer);
      if (cliTimer) clearInterval(cliTimer);
      cliFirstTimer = null;
      cliTimer = null;
      const { cliUpdateMode, cliUpdateHours } = getSettings().advanced;
      if (cliUpdateMode === "off") return;
      const tick = () => {
        void runCliCheck(getSettings().advanced.cliUpdateMode === "on")
          .then((state) => {
            if (state.lastError) console.warn(`[bridge-server] cli update check: ${state.lastError}`);
          })
          .catch((err) => {
            console.warn(`[bridge-server] cli update check error: ${err instanceof Error ? err.message : String(err)}`);
          });
      };
      cliFirstTimer = setTimeout(tick, 3 * 60_000);
      cliFirstTimer.unref?.();
      cliTimer = setInterval(tick, cliUpdateHours * 60 * 60_000);
      cliTimer.unref?.();
    };
    scheduleCliUpdates();
    onSettingsChange((next, prev) => {
      if (
        next.advanced.cliUpdateMode !== prev.advanced.cliUpdateMode ||
        next.advanced.cliUpdateHours !== prev.advanced.cliUpdateHours
      ) {
        scheduleCliUpdates();
      }
    });
  }

  const distDir = path.resolve(process.cwd(), "dist");
  if (fs.existsSync(distDir)) {
    app.use("/assets/*", async (c, next) => {
      await next();
      if (c.res.status === 200) {
        c.header("Cache-Control", "public, max-age=31536000, immutable");
      }
    });
    app.use("/", async (c, next) => {
      await next();
      if (c.res.status === 200) {
        c.header("Cache-Control", "no-cache");
      }
    });
    // index.html and the service worker must be revalidated, or a phone keeps an old shell after build:web
    for (const route of ["/index.html", "/sw.js", "/manifest.json"]) {
      app.use(route, async (c, next) => {
        await next();
        if (c.res.status === 200) {
          c.header("Cache-Control", "no-cache");
        }
      });
    }
    // On a phone each Mac is an icon of its own, and only the name tells them apart.
    app.get("/manifest.json", async (c, next) => {
      const { name } = getSettings().macs;
      if (!name) return next();
      const manifest = JSON.parse(fs.readFileSync(path.join(distDir, "manifest.json"), "utf8")) as Record<string, unknown>;
      return c.json({ ...manifest, name: `Bridge ${name}`, short_name: name });
    });
    app.get("/", async (c, next) => {
      const { name } = getSettings().macs;
      if (!name) return next();
      return c.html(namedPage(fs.readFileSync(path.join(distDir, "index.html"), "utf8"), name));
    });
    app.use("/*", serveStatic({ root: "./dist" }));
    app.get("*", (c) => {
      c.header("Cache-Control", "no-cache");
      const html = fs.readFileSync(path.join(distDir, "index.html"), "utf8");
      return c.html(html);
    });
  }

  return { app, db, orchestrator, schedules, terminals, setRemoteInfo, stopConnectors, leaveForNextStart };
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
/** server.log has no time of its own (stdout goes straight to the file), so every console line gets local time. */
function installLogTimestamps() {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = () => {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  };
  for (const level of ["log", "info", "warn", "error"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => original(`[${stamp()}]`, ...args);
  }
}

if (isMain) {
  installLogTimestamps();
  void (async () => {
    const port = Number(process.env.PORT || 4173);
    const host = "127.0.0.1";
    // Host info is read even when remote access is off, so the setting can turn the listener on without a restart.
    let remoteInfo = await getTailscaleHostInfo();
    // Only the Bridge window counts as the user when the app started this server; a source/hand-launched server has no window.
    const appManaged = await parentIsApp(process.ppid).catch(() => false);
    const { app, db, orchestrator, terminals, setRemoteInfo, stopConnectors, leaveForNextStart } = createApp(undefined, remoteInfo, port, { appManaged });
    const servers: Array<ReturnType<typeof serve>> = [];

    // Who calls is looked up once per connection: keep the window's connections open between its requests.
    const KEEP_ALIVE = { keepAliveTimeout: 65_000 };
    const localServer = serve({ fetch: app.fetch, port, hostname: host, serverOptions: KEEP_ALIVE }, (info) => {
      console.log(`[bridge-server] listening on http://${host}:${info.port}`);
      // Load the codex catalog early so threads created before the first /api/providers get the catalog default.
      void getProvidersCatalog().catch(() => {});
      if (detectInstalledProvidersSync().includes("agy")) {
        const warmTimer = setTimeout(() => warmupAgyDaemon(), 600);
        warmTimer.unref?.();
      }
    });
    servers.push(localServer);

    const tsSlot = new ListenerSlot<ReturnType<typeof serve>>();
    const syncRemoteListener = () => {
      const ri = remoteInfo;
      const want = getSettings().advanced.remoteAccess && Boolean(ri?.ip);
      if (tsSlot.needsOpen(want && ri?.ip ? ri.ip : null) && ri?.ip) {
        try {
          const srv = serve({ fetch: app.fetch, port, hostname: ri.ip }, (info) => {
            remoteListenerState.listening = true;
            console.log(
              `[bridge-server] tailscale remote on http://${ri.ip}:${info.port} (owner: ${ri.ownerLogin})`
            );
          });
          srv.on("error", (err) => {
            remoteListenerState.listening = false;
            console.warn(`[bridge-server] tailscale listener skipped: ${err.message}`);
          });
          tsSlot.adopt(srv, ri.ip);
        } catch (err) {
          console.warn(
            `[bridge-server] tailscale listener failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      } else if (!want && remoteListenerState.listening) {
        remoteListenerState.listening = false;
        console.log("[bridge-server] tailscale remote listener closed");
      }
    };
    // HTTPS on the tailnet name (port+1) so the phone gets a secure origin for Web Push. Same app, same
    // owner-only check: requests still come from the peer's Tailscale address.
    const httpsPort = httpsPortFor(port);
    const httpsSlot = new ListenerSlot<https.Server>();
    let httpsStarting = false;
    const syncHttpsListener = async () => {
      const ri = remoteInfo;
      const { remoteAccess, phoneHttps } = getSettings().advanced;
      const want = remoteAccess && phoneHttps && Boolean(ri?.ip && ri?.dnsName);
      if (!want) {
        if (httpsSlot.server) {
          httpsSlot.close();
          remoteListenerState.httpsUrl = null;
          console.log("[bridge-server] tailscale https listener closed");
        }
        return;
      }
      if (httpsStarting || !ri?.dnsName || !ri.ip) return;
      httpsStarting = true;
      try {
        // Use a valid on-disk certificate immediately so wake/restart never stalls HTTPS for up to 120s on `tailscale cert`.
        const cached = readTlsMaterial(ri.dnsName);
        const cachedValid = Boolean(cached && cached.validTo.getTime() > Date.now());
        const tls = cachedValid ? cached : await ensureTailscaleCert(ri.dnsName);
        if (!tls) return;
        // The switch may have been turned off while the certificate was being fetched
        const now = getSettings().advanced;
        if (!now.remoteAccess || !now.phoneHttps) return;
        remoteListenerState.certValidTo = tls.validTo.toISOString();
        // A new address or name needs a new listener (and its certificate); the same one only gets a renewed certificate
        if (!httpsSlot.needsOpen(`${ri.ip}|${ri.dnsName}`)) {
          // Renewed certificate: swap it in without dropping connections
          if (!cachedValid || !certNeedsRenewal(tls)) {
            httpsSlot.server?.setSecureContext({ cert: tls.cert, key: tls.key });
            return;
          }
          const renewed = await ensureTailscaleCert(ri.dnsName);
          if (renewed) {
            remoteListenerState.certValidTo = renewed.validTo.toISOString();
            httpsSlot.server?.setSecureContext({ cert: renewed.cert, key: renewed.key });
          }
          return;
        }
        const srv = serve({
          fetch: app.fetch,
          port: httpsPort,
          hostname: ri.ip,
          createServer: https.createServer,
          serverOptions: { cert: tls.cert, key: tls.key },
        }) as unknown as https.Server;
        srv.on("listening", () => {
          remoteListenerState.httpsUrl = `https://${ri.dnsName}:${httpsPort}`;
          console.log(`[bridge-server] tailscale https on ${remoteListenerState.httpsUrl} (cert until ${tls.validTo.toISOString()})`);
        });
        srv.on("error", (err) => {
          remoteListenerState.httpsUrl = null;
          console.warn(`[bridge-server] tailscale https listener skipped: ${err.message}`);
        });
        httpsSlot.adopt(srv, `${ri.ip}|${ri.dnsName}`);
        // If the on-disk cert is inside the 30-day renewal window, renew asynchronously after opening the socket
        if (cachedValid && certNeedsRenewal(tls)) {
          const dnsName = ri.dnsName;
          void ensureTailscaleCert(dnsName).then((renewed) => {
            if (!renewed) return;
            remoteListenerState.certValidTo = renewed.validTo.toISOString();
            httpsSlot.server?.setSecureContext({ cert: renewed.cert, key: renewed.key });
          }).catch((err) => {
            console.warn(`[bridge-server] tailscale cert renewal failed: ${err instanceof Error ? err.message : String(err)}`);
          });
        }
      } catch (err) {
        console.warn(`[bridge-server] tailscale https failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        httpsStarting = false;
      }
    };
    if (remoteInfo?.dnsName) {
      const existing = readTlsMaterial(remoteInfo.dnsName);
      if (existing) remoteListenerState.certValidTo = existing.validTo.toISOString();
    }
    syncRemoteListener();
    void syncHttpsListener();
    // After a reboot Bridge can start before Tailscale (12/15: 27 s earlier) and remoteInfo stays null,
    // so the phone listener never opens. Keep reading until Tailscale answers, then open the listeners.
    if (!remoteInfo) {
      const tsRetry = setInterval(() => {
        // The check below, every 45 s, may have found it first.
        if (remoteInfo) return clearInterval(tsRetry);
        void getTailscaleHostInfo().then((info) => {
          if (!info || remoteInfo) return;
          clearInterval(tsRetry);
          remoteInfo = info;
          setRemoteInfo(info);
          console.log(`[bridge-server] tailscale became available (${info.ip})`);
          syncRemoteListener();
          void syncHttpsListener();
        });
      }, 15_000);
      tsRetry.unref?.();
    }
    // Tailscale can change the address or name, or the phone listener can die, long after the first successful read
    // (sleep, network switch, tailscaled restart). Re-read it periodically and re-open only on a change or a dead socket.
    const refreshTailscale = async () => {
      const info = await getTailscaleHostInfo();
      if (!info) return; // Tailscale is down right now: keep what is open and look again next time
      const moved =
        !remoteInfo || remoteInfo.ip !== info.ip || remoteInfo.dnsName !== info.dnsName || remoteInfo.ownerLogin !== info.ownerLogin;
      if (moved) {
        remoteInfo = info;
        setRemoteInfo(info);
      }
      const { remoteAccess, phoneHttps } = getSettings().advanced;
      if (db.devices.lookingForPhones) db.devices.keepPhones(info.peers, remoteAccess);
      let reason = moved ? "address changed" : "";
      // A listener that errored out was cleared by its slot; it is wanted but absent, so this check re-opens it
      if ((remoteAccess && !tsSlot.server) || (remoteAccess && phoneHttps && info.dnsName && !httpsSlot.server)) {
        reason ||= "listener had stopped";
      }
      if (remoteAccess && tsSlot.server && !(await portAccepts(info.ip, port))) {
        tsSlot.close();
        reason ||= "listener was down";
      }
      if (remoteAccess && phoneHttps && httpsSlot.server && !(await portAccepts(info.ip, httpsPort))) {
        httpsSlot.close();
        remoteListenerState.httpsUrl = null;
        reason ||= "https listener was down";
      }
      const before = [tsSlot.server, httpsSlot.server];
      syncRemoteListener();
      // `tailscale cert` runs on every https sync, so only sync when something moved or the listener is missing
      if (moved || (remoteAccess && phoneHttps && info.dnsName && !httpsSlot.server)) await syncHttpsListener();
      const opened = (tsSlot.server && tsSlot.server !== before[0]) || (httpsSlot.server && httpsSlot.server !== before[1]);
      if (reason && opened) {
        console.log(`[bridge-server] tailscale listeners re-opened on ${info.ip} (${reason})`);
      }
    };
    const tsRefreshTimer = setInterval(() => void refreshTailscale().catch(() => {}), 45_000);
    tsRefreshTimer.unref?.();
    // tailscale cert only reissues inside the last 30 days, so a daily check keeps it renewed
    const certTimer = setInterval(() => void syncHttpsListener(), 24 * 60 * 60_000);
    certTimer.unref?.();
    onSettingsChange((next, prev) => {
      if (next.advanced.remoteAccess !== prev.advanced.remoteAccess) syncRemoteListener();
      if (
        next.advanced.remoteAccess !== prev.advanced.remoteAccess ||
        next.advanced.phoneHttps !== prev.advanced.phoneHttps
      ) {
        void syncHttpsListener();
      }
    });

    const shutdown = () => {
      stopConnectors();
      leaveForNextStart();
      orchestrator.persistLiveTurns();
      orchestrator.abortAll();
      terminals.disposeAll();
      killAllTrackedChildren();
      for (const s of servers) s.close();
      tsSlot.close();
      httpsSlot.close();
      db.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    process.on("SIGUSR2", () => orchestrator.startPause());
    // One missed catch must not end every running session: Node exits on an unhandled rejection by default.
    process.on("unhandledRejection", (reason) => {
      console.error("[bridge-server] unhandled rejection:", reason);
    });
    process.on("exit", () => killAllTrackedChildren());
  })();
}
