const {
  app,
  autoUpdater,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  Notification,
  shell,
} = require("electron");
const { execFile, execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

let serverChild = null;
let mainWindow = null;
// Cap Chromium disk cache (48MB) and renderer V8 heap (512MB) to keep memory footprint lean on 16GB Macs
app.commandLine.appendSwitch("disk-cache-size", String(48 * 1024 * 1024));
app.commandLine.appendSwitch("js-flags", "--max-old-space-size=512");

function loadAppConfig() {
  const cfgPath = path.join(__dirname, "app-config.json");
  const fallbackRoot = path.resolve(__dirname, "..");
  try {
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      const standalone = Boolean(parsed.standalone);
      return {
        standalone,
        appRoot: standalone ? __dirname : parsed.appRoot || fallbackRoot,
        nodeBin: standalone ? "" : parsed.nodeBin || process.env.BRIDGE_NODE_BIN || "",
        version: parsed.version || app.getVersion(),
        gitHash: parsed.gitHash || "",
        builtAt: parsed.builtAt || "",
        // Standalone builds only. updateFeedUrl: releases JSON for the built-in updater.
        // profile/port: an isolated copy (own name, userData, lock and server port), used for update tests.
        updateFeedUrl: standalone && typeof parsed.updateFeedUrl === "string" ? parsed.updateFeedUrl : "",
        profile: typeof parsed.profile === "string" ? parsed.profile.replace(/[^a-z0-9-]/gi, "") : "",
        port: Number(parsed.port) || 0,
      };
    }
  } catch {
    // ignore malformed config and fall back
  }
  return {
    standalone: false,
    appRoot: fallbackRoot,
    nodeBin: process.env.BRIDGE_NODE_BIN || "",
    version: app.getVersion(),
    gitHash: "",
    builtAt: "",
    updateFeedUrl: "",
    profile: "",
    port: 0,
  };
}

const APP_CONFIG = loadAppConfig();
// A port pinned in app-config (isolated test builds) wins over an inherited PORT, which a shell started from inside
// Bridge carries (PORT=4173) and would otherwise attach the copy to the main server.
const PORT = Number(APP_CONFIG.port || process.env.PORT || 4173);
const SERVER_URL = `http://127.0.0.1:${PORT}`;
const SERVER_ORIGIN = new URL(SERVER_URL).origin;

/**
 * IPC is only for Bridge's own UI: the top frame of the main window, served by the local server, outside /api/
 * (raw workspace files live there). Anything else gets an error instead of file, shell or updater access.
 */
function isTrustedIpcSender(event) {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return false;
  const frame = event.senderFrame;
  if (!frame || frame.parent) return false;
  try {
    const url = new URL(frame.url);
    return url.origin === SERVER_ORIGIN && !url.pathname.startsWith("/api/");
  } catch {
    return false;
  }
}

function handleTrusted(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedIpcSender(event)) throw new Error(`Rejected ${channel} from an untrusted frame`);
    return handler(event, ...args);
  });
}
// Must run before anything reads userData or takes the single-instance lock.
app.setName(APP_CONFIG.profile ? `Bridge ${APP_CONFIG.profile}` : "Bridge");

function loadLoginShellEnv(nodeBin) {
  const merged = { ...process.env };
  if (process.platform === "darwin") {
    try {
      const out = execFileSync(
        "/bin/zsh",
        ["-lc", 'printf "__BRIDGE_ENV_S__"; env -0; printf "__BRIDGE_ENV_E__"'],
        {
          encoding: "utf8",
          timeout: 5000,
          stdio: ["ignore", "pipe", "ignore"],
        }
      );
      const s = out.indexOf("__BRIDGE_ENV_S__");
      const e = out.indexOf("__BRIDGE_ENV_E__");
      if (s !== -1 && e > s) {
        const payload = out.slice(s + "__BRIDGE_ENV_S__".length, e);
        for (const entry of payload.split("\0")) {
          const eq = entry.indexOf("=");
          if (eq > 0) {
            const k = entry.slice(0, eq);
            const v = entry.slice(eq + 1);
            if (k && k !== "_" && k !== "SHLVL" && k !== "PWD" && k !== "OLDPWD") {
              merged[k] = v;
            }
          }
        }
      }
    } catch {
      // Fall back to existing env + standard macOS tool paths
    }
  }

  const home = os.homedir();
  const extraDirs = [
    nodeBin ? path.dirname(nodeBin) : "",
    path.join(home, ".local/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ].filter(Boolean);
  const existingPath = (merged.PATH || "").split(":").filter(Boolean);
  const uniquePath = Array.from(new Set([...extraDirs, ...existingPath]));
  merged.PATH = uniquePath.join(":");
  delete merged.ANTHROPIC_API_KEY;
  return merged;
}

function resolveNodeBin(shellEnv) {
  if (APP_CONFIG.nodeBin && fs.existsSync(APP_CONFIG.nodeBin)) {
    return APP_CONFIG.nodeBin;
  }
  const candidates = (shellEnv.PATH || "")
    .split(":")
    .filter(Boolean)
    .map((dir) => path.join(dir, "node"));
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return "node";
}

/** Local time, the same format the server prefixes to its own server.log lines. */
function logStamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `[${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}]`;
}

function getLogFilePath() {
  const logDir = path.join(os.homedir(), "Library", "Logs", app.getName());
  fs.mkdirSync(logDir, { recursive: true });
  return path.join(logDir, "server.log");
}

function checkHealth() {
  return new Promise((resolve) => {
    const req = http.get(`${SERVER_URL}/api/health`, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.setTimeout(1000, () => {
      req.destroy();
      resolve(false);
    });
  });
}

let appQuitting = false;
/** Times of recent restarts after a crash, to stop a crash loop. */
let serverRestarts = [];
const SERVER_RESTART_WINDOW_MS = 10 * 60_000;
const SERVER_RESTART_MAX = 3;

/** The server went down while the app is open: start it again instead of leaving a dead window. */
async function restartCrashedServer() {
  const now = Date.now();
  serverRestarts = serverRestarts.filter((t) => now - t < SERVER_RESTART_WINDOW_MS);
  if (serverRestarts.length >= SERVER_RESTART_MAX) {
    dialog.showErrorBox(
      "Bridge 서버가 반복해서 종료됩니다",
      `10분 안에 ${SERVER_RESTART_MAX}번 다시 시작했지만 계속 종료됩니다. 앱을 다시 열어 주세요.\n로그: ${getLogFilePath()}`
    );
    return;
  }
  serverRestarts.push(now);
  await new Promise((r) => setTimeout(r, 1000));
  if (appQuitting) return;
  try {
    await ensureServer();
  } catch (err) {
    if (!appQuitting) dialog.showErrorBox("Bridge 서버 재시작 실패", err instanceof Error ? err.message : String(err));
  }
}

async function ensureServer() {
  const logPath = getLogFilePath();
  if (await checkHealth()) {
    fs.appendFileSync(logPath, `${logStamp()} [bridge-desktop] reusing running server at ${SERVER_URL}\n`);
    return;
  }
  const rootDir = APP_CONFIG.appRoot;
  const shellEnv = loadLoginShellEnv(APP_CONFIG.nodeBin);
  const useEmbeddedNode = APP_CONFIG.standalone;
  const nodeBin = useEmbeddedNode ? process.execPath : resolveNodeBin(shellEnv);
  const bundledServer = path.join(rootDir, "dist-server/index.mjs");
  const tsxCli = path.join(rootDir, "node_modules/tsx/dist/cli.mjs");
  const serverEntry = path.join(rootDir, "server/index.ts");
  const spawnArgs = fs.existsSync(bundledServer) ? [bundledServer] : [tsxCli, serverEntry];
  const childEnv = { ...shellEnv, PORT: String(PORT) };
  // Isolated copies (update tests) must never run `claude update` / `codex update` on this machine's CLIs.
  if (APP_CONFIG.profile) childEnv.BRIDGE_CLI_UPDATE = "0";
  if (useEmbeddedNode) {
    childEnv.ELECTRON_RUN_AS_NODE = "1";
    if (!childEnv.BRIDGE_DATA_DIR) {
      childEnv.BRIDGE_DATA_DIR = path.join(app.getPath("userData"), "data");
    }
  }

  fs.appendFileSync(
    logPath,
    `${logStamp()} [bridge-desktop] spawning server (${nodeBin} ${spawnArgs[0]}${useEmbeddedNode ? " [embedded-node]" : ""})\n`
  );
  const logFd = fs.openSync(logPath, "a");
  let exitedEarly = false;
  let ready = false;
  serverChild = spawn(nodeBin, spawnArgs, {
    cwd: rootDir,
    env: childEnv,
    stdio: ["ignore", logFd, logFd],
  });
  fs.closeSync(logFd);

  serverChild.on("error", (err) => {
    exitedEarly = true;
    serverChild = null;
    fs.appendFileSync(logPath, `${logStamp()} [bridge-desktop] server spawn error: ${err?.message || err}\n`);
  });

  serverChild.on("exit", (code) => {
    exitedEarly = true;
    serverChild = null;
    fs.appendFileSync(logPath, `${logStamp()} [bridge-desktop] server exited (code=${code})\n`);
    if (ready && !appQuitting) void restartCrashedServer();
  });

  for (let i = 0; i < 240; i++) {
    if (await checkHealth()) {
      ready = true;
      return;
    }
    if (exitedEarly) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  if (await checkHealth()) {
    ready = true;
    return;
  }
  const timedOutWaiting = !exitedEarly;
  if (serverChild && !serverChild.killed) {
    serverChild.kill("SIGTERM");
    serverChild = null;
  }
  if (timedOutWaiting) {
    throw new Error(
      `Bridge 로컬 서버 응답 대기 시간 초과 (60초).\nmacOS '데스크탑 폴더 접근 허용' 팝업이 떠 있었다면 허용 후 Bridge를 다시 열어 주세요.\n로그: ${logPath}`
    );
  }
  throw new Error(`Bridge 로컬 서버 시작 실패 (로그: ${logPath})`);
}

function runSelfUpdate() {
  if (APP_CONFIG.standalone) {
    if (updateState.status === "ready") {
      void installUpdateNow();
      return;
    }
    if (!updateState.supported) {
      const choice = dialog.showMessageBoxSync(mainWindow, {
        type: "info",
        buttons: ["다운로드 페이지 열기", "닫기"],
        defaultId: 0,
        cancelId: 1,
        title: "Bridge 업데이트",
        message: "이 앱은 자동 업데이트를 쓸 수 없습니다.",
        detail: updateState.reason || "",
      });
      if (choice === 0) void shell.openExternal(RELEASES_PAGE_URL);
      return;
    }
    checkForUpdatesNow();
    openSettingsInWindow("advanced");
    return;
  }
  const rootDir = APP_CONFIG.appRoot;
  const installer = path.join(rootDir, "scripts/install-app.mjs");
  if (!fs.existsSync(installer)) {
    dialog.showErrorBox("업데이트 스크립트 없음", `경로를 찾을 수 없습니다: ${installer}`);
    return;
  }
  const choice = dialog.showMessageBoxSync(mainWindow, {
    type: "question",
    buttons: ["업데이트 후 재실행", "취소"],
    defaultId: 0,
    cancelId: 1,
    title: "Bridge 업데이트",
    message: "최신 코드로 Bridge.app을 다시 빌드하고 설치할까요?",
    detail: `대상 경로: ${rootDir}\n빌드가 끝나고 실행 중인 세션이 모두 끝나면 한 번 재시작합니다. 그때까지는 계속 쓸 수 있습니다.\n진행 기록: ${path.join(rootDir, ".data/bridge-update.log")}`,
  });
  if (choice !== 0) return;

  const shellEnv = loadLoginShellEnv(APP_CONFIG.nodeBin);
  const nodeBin = resolveNodeBin(shellEnv);
  const logFd = fs.openSync(getLogFilePath(), "a");
  // --bg builds first and waits until no session is running, then quits and reopens Bridge itself
  const child = spawn(nodeBin, [installer, "--bg"], {
    cwd: rootDir,
    env: shellEnv,
    detached: true,
    stdio: ["ignore", logFd, logFd],
  });
  fs.closeSync(logFd);
  child.on("error", (err) => dialog.showErrorBox("업데이트를 시작하지 못했습니다", String(err?.message || err)));
  child.unref();
}

// ---------------------------------------------------------------------------------------------------------------
// Built-in updater for standalone (dmg) builds: Squirrel.Mac reads a static releases JSON (serverType "json")
// published with each GitHub release, downloads the signed zip and checks it against this app's code signature.
// A restart is only offered once Bridge has no running sessions or background tasks; a downloaded update is
// otherwise applied the next time the app starts.
const RELEASES_PAGE_URL = "https://github.com/TAEW00KIM/bridge/releases";
const UPDATE_FIRST_CHECK_MS = 20 * 1000;
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const UPDATE_IDLE_POLL_MS = 30 * 1000;
const updateState = {
  supported: false,
  reason: "",
  status: "idle", // idle | checking | downloading | none | ready | error
  currentVersion: APP_CONFIG.version,
  availableVersion: "",
  checkedAt: 0,
  error: "",
  autoCheck: true,
};
let updateFirstTimer = null;
let updateTimer = null;
let updateIdleTimer = null;
let updateReadyNotified = false;
let updateInstalling = false;

function errorText(err) {
  return err instanceof Error ? err.message : String(err);
}

/** Short, user-facing text for an updater error. The raw message goes to the server log. */
function friendlyUpdateError(err) {
  const raw = errorText(err);
  if (/running application/i.test(raw)) {
    return "이 앱의 서명을 확인할 수 없어 자동 업데이트를 쓸 수 없습니다. 다운로드 페이지에서 새로 설치해 주세요.";
  }
  if (/code signature|did not pass validation|signature/i.test(raw)) {
    return "받은 업데이트의 서명이 이 앱과 맞지 않아 설치하지 않았습니다.";
  }
  if (/NSURLErrorDomain|offline|internet|timed out|could not connect|network|-100\d/i.test(raw)) {
    return "업데이트 서버에 연결하지 못했습니다. 다음 확인 때 다시 시도합니다.";
  }
  if (/JSON|parse|invalid.*response|status code|404/i.test(raw)) {
    return "업데이트 정보를 읽지 못했습니다. 다음 확인 때 다시 시도합니다.";
  }
  return "업데이트를 확인하지 못했습니다. 자세한 내용은 서버 로그에 있습니다.";
}

function updatePrefsPath() {
  return path.join(app.getPath("userData"), "update-prefs.json");
}

function loadUpdatePrefs() {
  try {
    const prefs = JSON.parse(fs.readFileSync(updatePrefsPath(), "utf8"));
    if (typeof prefs.autoCheck === "boolean") updateState.autoCheck = prefs.autoCheck;
  } catch {
    // no prefs yet
  }
}

function saveUpdatePrefs() {
  try {
    fs.writeFileSync(updatePrefsPath(), JSON.stringify({ autoCheck: updateState.autoCheck }, null, 2));
  } catch {
    // ignore
  }
}

function publishUpdateState() {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send("updates:state", { ...updateState });
  }
}

function setUpdateState(patch) {
  Object.assign(updateState, patch);
  publishUpdateState();
}

function logUpdate(line) {
  try {
    fs.appendFileSync(getLogFilePath(), `${logStamp()} [bridge-update] ${line}\n`);
  } catch {
    // ignore
  }
}

function fetchHealthJson() {
  return new Promise((resolve) => {
    const req = http.get(`${SERVER_URL}/api/health`, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        try {
          resolve(res.statusCode === 200 ? JSON.parse(body) : null);
        } catch {
          resolve(null);
        }
      });
    });
    req.on("error", () => resolve(null));
    req.setTimeout(2000, () => {
      req.destroy();
      resolve(null);
    });
  });
}

function activeWorkCount(health) {
  if (!health) return 0;
  const compacting = Array.isArray(health.compactingThreadIds) ? health.compactingThreadIds.length : 0;
  return Number(health.activeRuns || 0) + Number(health.activeBackgroundTasks || 0) + compacting;
}

function updateUnsupportedReason() {
  if (process.platform !== "darwin") return "macOS에서만 자동 업데이트를 씁니다.";
  if (!APP_CONFIG.standalone) return "소스로 설치한 앱은 npm run update:app으로 업데이트합니다.";
  if (!APP_CONFIG.updateFeedUrl) return "이 빌드에는 업데이트 주소가 없습니다.";
  if (app.getAppPath().startsWith("/Volumes/")) {
    return "디스크 이미지에서 바로 실행 중입니다. Bridge를 응용 프로그램 폴더로 옮긴 뒤 다시 열어 주세요.";
  }
  return "";
}

function stopUpdateTimers() {
  if (updateFirstTimer) clearTimeout(updateFirstTimer);
  if (updateTimer) clearInterval(updateTimer);
  updateFirstTimer = null;
  updateTimer = null;
}

function scheduleUpdateChecks() {
  stopUpdateTimers();
  if (!updateState.supported || !updateState.autoCheck || updateState.status === "ready") return;
  updateFirstTimer = setTimeout(checkForUpdatesNow, UPDATE_FIRST_CHECK_MS);
  updateTimer = setInterval(checkForUpdatesNow, UPDATE_CHECK_INTERVAL_MS);
}

function checkForUpdatesNow() {
  if (!updateState.supported) return;
  if (["checking", "downloading", "ready"].includes(updateState.status)) return;
  try {
    autoUpdater.checkForUpdates();
  } catch (err) {
    logUpdate(`check failed: ${errorText(err)}`);
    setUpdateState({ status: "error", error: friendlyUpdateError(err), checkedAt: Date.now() });
  }
}

/** Ends the server this app spawned and waits for it, so the next launch does not reuse an old server. */
function stopServerChild(timeoutMs = 0) {
  const child = serverChild;
  serverChild = null;
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    child.once("exit", finish);
    try {
      child.kill("SIGTERM");
    } catch {
      finish();
      return;
    }
    if (timeoutMs <= 0) {
      finish();
      return;
    }
    setTimeout(() => {
      if (done) return;
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
      setTimeout(finish, 300);
    }, timeoutMs);
  });
}

function notifyUpdateReady() {
  const version = updateState.availableVersion ? ` ${updateState.availableVersion}` : "";
  logUpdate(`ready${version}, idle, notifying`);
  if (!Notification.isSupported()) return;
  const note = new Notification({
    title: `Bridge${version} 업데이트 준비됨`,
    body: "눌러서 재시작하면 적용됩니다. 그냥 두면 다음에 열 때 적용됩니다.",
  });
  note.on("click", () => void installUpdateNow());
  note.show();
}

function watchForIdleThenNotify() {
  if (updateIdleTimer || updateReadyNotified) return;
  const tick = async () => {
    if (updateReadyNotified) return;
    const health = await fetchHealthJson();
    if (!health || activeWorkCount(health) > 0) return;
    clearInterval(updateIdleTimer);
    updateIdleTimer = null;
    updateReadyNotified = true;
    notifyUpdateReady();
  };
  updateIdleTimer = setInterval(() => void tick(), UPDATE_IDLE_POLL_MS);
  void tick();
}

async function installUpdateNow() {
  if (updateState.status !== "ready" || updateInstalling) return;
  const health = await fetchHealthJson();
  const busy = activeWorkCount(health);
  const version = updateState.availableVersion || "새 버전";
  let detail = "대화 기록과 설정은 그대로 남습니다.";
  if (!health) detail = "작업 상태를 확인하지 못했습니다. 실행 중인 작업이 있으면 중단됩니다.";
  else if (busy > 0) detail = `실행 중인 작업 ${busy}건이 중단됩니다. 대화 기록은 그대로 남습니다.`;
  const options = {
    type: "question",
    buttons: ["재시작", "나중에"],
    defaultId: !health || busy > 0 ? 1 : 0,
    cancelId: 1,
    title: "Bridge 업데이트",
    message: `Bridge ${version}로 재시작할까요?`,
    detail,
  };
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  const choice = win ? dialog.showMessageBoxSync(win, options) : dialog.showMessageBoxSync(options);
  if (choice !== 0) return;
  updateInstalling = true;
  logUpdate(`installing ${version} (active work ${busy})`);
  saveWindowState(mainWindow);
  await stopServerChild(5000);
  autoUpdater.quitAndInstall();
}

function setupAutoUpdater() {
  loadUpdatePrefs();
  const reason = updateUnsupportedReason();
  if (reason) {
    setUpdateState({ supported: false, reason });
    return;
  }
  try {
    autoUpdater.setFeedURL({ url: APP_CONFIG.updateFeedUrl, serverType: "json" });
  } catch (err) {
    setUpdateState({ supported: false, reason: `업데이트를 설정하지 못했습니다: ${errorText(err)}` });
    logUpdate(`setFeedURL failed: ${errorText(err)}`);
    return;
  }
  autoUpdater.on("checking-for-update", () => setUpdateState({ status: "checking", error: "" }));
  autoUpdater.on("update-available", () => {
    logUpdate("update available, downloading");
    setUpdateState({ status: "downloading" });
  });
  autoUpdater.on("update-not-available", () => setUpdateState({ status: "none", checkedAt: Date.now() }));
  autoUpdater.on("update-downloaded", (_event, _notes, releaseName) => {
    stopUpdateTimers();
    logUpdate(`downloaded ${releaseName || ""}`);
    setUpdateState({ status: "ready", availableVersion: String(releaseName || ""), checkedAt: Date.now() });
    watchForIdleThenNotify();
  });
  autoUpdater.on("error", (err) => {
    logUpdate(`error: ${errorText(err)}`);
    setUpdateState({ status: "error", error: friendlyUpdateError(err), checkedAt: Date.now() });
  });
  // quitAndInstall skips before-quit, so end the server here as well.
  autoUpdater.on("before-quit-for-update", () => {
    saveWindowState(mainWindow);
    void stopServerChild();
  });
  setUpdateState({ supported: true, reason: "" });
  scheduleUpdateChecks();
}

handleTrusted("updates:getState", () => ({ ...updateState }));
handleTrusted("updates:check", () => {
  checkForUpdatesNow();
  return { ...updateState };
});
handleTrusted("updates:install", async () => {
  await installUpdateNow();
  return { ...updateState };
});
handleTrusted("updates:setAutoCheck", (_event, on) => {
  updateState.autoCheck = Boolean(on);
  saveUpdatePrefs();
  if (updateState.autoCheck) scheduleUpdateChecks();
  else stopUpdateTimers();
  publishUpdateState();
  return { ...updateState };
});

function openSettingsInWindow(tab) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const detail = JSON.stringify({ tab: tab || "" });
  void mainWindow.webContents
    .executeJavaScript(`window.dispatchEvent(new CustomEvent("bridge:open-settings", { detail: ${detail} }))`)
    .catch(() => {});
}

const DEFAULT_ZOOM_FACTOR = 0.9;
const MIN_ZOOM_FACTOR = 0.5;
const MAX_ZOOM_FACTOR = 2.0;
const ZOOM_STEP = 0.05;
let currentZoomFactor = DEFAULT_ZOOM_FACTOR;

function clampZoomFactor(value) {
  const rounded = Math.round(value * 100) / 100;
  return Math.min(MAX_ZOOM_FACTOR, Math.max(MIN_ZOOM_FACTOR, rounded));
}

function getWindowStatePath() {
  return path.join(app.getPath("userData"), "window-state.json");
}

function loadWindowState() {
  try {
    const raw = fs.readFileSync(getWindowStatePath(), "utf8");
    const parsed = JSON.parse(raw);
    return {
      x: typeof parsed.x === "number" ? parsed.x : undefined,
      y: typeof parsed.y === "number" ? parsed.y : undefined,
      width: typeof parsed.width === "number" && parsed.width >= 880 ? parsed.width : 1360,
      height: typeof parsed.height === "number" && parsed.height >= 600 ? parsed.height : 880,
      zoomFactor:
        typeof parsed.zoomFactor === "number" &&
        parsed.zoomFactor >= MIN_ZOOM_FACTOR &&
        parsed.zoomFactor <= MAX_ZOOM_FACTOR
          ? clampZoomFactor(parsed.zoomFactor)
          : DEFAULT_ZOOM_FACTOR,
    };
  } catch {
    return { width: 1360, height: 880, zoomFactor: DEFAULT_ZOOM_FACTOR };
  }
}

function saveWindowState(win) {
  if (!win || win.isDestroyed()) return;
  try {
    const bounds = win.getBounds();
    const zoomFactor = clampZoomFactor(currentZoomFactor);
    fs.mkdirSync(path.dirname(getWindowStatePath()), { recursive: true });
    fs.writeFileSync(
      getWindowStatePath(),
      JSON.stringify({ ...bounds, zoomFactor }, null, 2)
    );
  } catch {
    // ignore save error
  }
}

function applyZoomFactor(win, nextFactor) {
  if (!win || win.isDestroyed()) return;
  const clamped = clampZoomFactor(nextFactor);
  currentZoomFactor = clamped;
  win.webContents.setZoomFactor(clamped);
  saveWindowState(win);
}

function stepZoom(delta) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  applyZoomFactor(mainWindow, currentZoomFactor + delta);
}

function createWindow() {
  const saved = loadWindowState();
  currentZoomFactor = saved.zoomFactor;
  mainWindow = new BrowserWindow({
    x: saved.x,
    y: saved.y,
    width: saved.width,
    height: saved.height,
    minWidth: 880,
    minHeight: 600,
    title: "Bridge",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: { x: 14, y: 14 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#242320" : "#faf9f5",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: true,
      zoomFactor: currentZoomFactor,
    },
  });

  mainWindow.webContents.on("did-finish-load", () => {
    mainWindow?.webContents.setZoomFactor(currentZoomFactor);
  });

  // Allow right-sidebar Browser tab iframes to preview external sites/docs inside Bridge desktop
  // Filter to subFrame only so local static assets, API calls, and SSE never incur main-process IPC
  mainWindow.webContents.session.webRequest.onHeadersReceived(
    { urls: ["http://*/*", "https://*/*"], types: ["subFrame"] },
    (details, callback) => {
      if (details.responseHeaders) {
        const headers = { ...details.responseHeaders };
        for (const key of Object.keys(headers)) {
          const lower = key.toLowerCase();
          if (lower === "x-frame-options") {
            delete headers[key];
          } else if (lower === "content-security-policy") {
            headers[key] = headers[key].map((v) =>
              v.replace(/frame-ancestors[^;]*(;|$)/gi, "")
            );
          }
        }
        callback({ responseHeaders: headers });
        return;
      }
      callback({ responseHeaders: details.responseHeaders });
    }
  );

  mainWindow.webContents.on("zoom-changed", (_event, zoomDirection) => {
    stepZoom(zoomDirection === "in" ? ZOOM_STEP : -ZOOM_STEP);
  });

  mainWindow.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    const mod = process.platform === "darwin" ? input.meta : input.control;
    if (!mod || input.alt) return;
    if (input.key === "=" && !input.shift) {
      event.preventDefault();
      stepZoom(ZOOM_STEP);
    }
  });

  let saveTimer = null;
  const scheduleSave = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => saveWindowState(mainWindow), 400);
  };
  mainWindow.on("resize", scheduleSave);
  mainWindow.on("move", scheduleSave);
  mainWindow.on("close", () => saveWindowState(mainWindow));

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("http://") || url.startsWith("https://")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  // Never allow the top-level Bridge window to navigate away to an external site
  // Same-origin /api/ pages (raw workspace files) are kept out of the window too, since it carries the preload API.
  mainWindow.webContents.on("will-navigate", (event, url) => {
    let target = null;
    try {
      target = new URL(url);
    } catch {
      target = null;
    }
    if (!target || target.origin !== SERVER_ORIGIN || target.pathname.startsWith("/api/")) {
      event.preventDefault();
      if (url.startsWith("http://") || url.startsWith("https://")) {
        void shell.openExternal(url);
      }
    }
  });

  mainWindow.on("closed", () => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    mainWindow = null;
  });

  void mainWindow.loadURL(SERVER_URL);
}

function setupApplicationMenu() {
  const isMac = process.platform === "darwin";
  const versionDetail = APP_CONFIG.gitHash
    ? `버전 ${APP_CONFIG.version} (${APP_CONFIG.gitHash})`
    : `버전 ${APP_CONFIG.version}`;

  app.setAboutPanelOptions({
    applicationName: "Bridge",
    applicationVersion: APP_CONFIG.version,
    version: APP_CONFIG.gitHash || "local",
    credits: `로컬 Claude, Antigravity(Neon), Codex 통합 워크스페이스\n${versionDetail}`,
  });

  const template = [
    ...(isMac
      ? [
          {
            label: "Bridge",
            submenu: [
              { role: "about", label: "Bridge 정보" },
              { type: "separator" },
              {
                label: "설정...",
                accelerator: "CmdOrCtrl+,",
                click: () => openSettingsInWindow(),
              },
              { type: "separator" },
              {
                label: APP_CONFIG.standalone ? "업데이트 확인..." : "업데이트 실행...",
                click: () => runSelfUpdate(),
              },
              {
                label: "서버 로그 열기",
                click: () => void shell.showItemInFolder(getLogFilePath()),
              },
              { type: "separator" },
              { role: "services" },
              { type: "separator" },
              { role: "hide", label: "Bridge 숨기기" },
              { role: "hideOthers", label: "기타 숨기기" },
              { role: "unhide", label: "모두 보기" },
              { type: "separator" },
              { role: "quit", label: "Bridge 종료" },
            ],
          },
        ]
      : []),
    {
      label: "편집",
      submenu: [
        { role: "undo", label: "실행 취소" },
        { role: "redo", label: "다시 실행" },
        { type: "separator" },
        { role: "cut", label: "오려두기" },
        { role: "copy", label: "복사" },
        { role: "paste", label: "붙여넣기" },
        ...(isMac ? [{ role: "pasteAndMatchStyle", label: "붙여넣고 스타일 일치" }] : []),
        { role: "delete", label: "삭제" },
        { role: "selectAll", label: "모두 선택" },
      ],
    },
    {
      label: "보기",
      submenu: [
        {
          label: "Bridge 홈으로 돌아가기",
          accelerator: "CmdOrCtrl+Shift+H",
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              void mainWindow.loadURL(SERVER_URL);
            }
          },
        },
        { type: "separator" },
        { role: "reload", label: "새로고침" },
        { role: "forceReload", label: "강제 새로고침" },
        { role: "toggleDevTools", label: "개발자 도구" },
        { type: "separator" },
        {
          label: "기본 크기 (90%)",
          accelerator: "CmdOrCtrl+0",
          click: () => applyZoomFactor(mainWindow, DEFAULT_ZOOM_FACTOR),
        },
        {
          label: "확대",
          accelerator: "CmdOrCtrl+Plus",
          click: () => stepZoom(ZOOM_STEP),
        },
        {
          label: "축소",
          accelerator: "CmdOrCtrl+-",
          click: () => stepZoom(-ZOOM_STEP),
        },
        { type: "separator" },
        { role: "togglefullscreen", label: "전체 화면" },
      ],
    },
    {
      label: "윈도우",
      submenu: [
        { role: "minimize", label: "최소화" },
        { role: "zoom", label: "확대/축소" },
        ...(isMac ? [{ type: "separator" }, { role: "front", label: "모두 앞으로 가져오기" }] : [{ role: "close" }]),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

handleTrusted("dialog:pickDirectory", async () => {
  const win = BrowserWindow.getFocusedWindow() || mainWindow;
  const result = await dialog.showOpenDialog(win, {
    properties: ["openDirectory", "createDirectory"],
    title: "프로젝트 폴더 선택",
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

function resolveHomeDesktopPath(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return null;
  const stripped = rawPath.replace(/^file:\/\//, "").split("#")[0].trim();
  let cleaned = stripped;
  try {
    cleaned = decodeURIComponent(stripped);
  } catch {
    cleaned = stripped;
  }
  const homeReal = fs.realpathSync.native(os.homedir());
  const expanded = cleaned.startsWith("~/") ? path.join(homeReal, cleaned.slice(2)) : cleaned;
  const resolved = path.resolve(expanded);
  if (resolved !== homeReal && !resolved.startsWith(homeReal + path.sep)) return null;
  try {
    const realPath = fs.realpathSync.native(resolved);
    if (realPath !== homeReal && !realPath.startsWith(homeReal + path.sep)) return null;
    return realPath;
  } catch {
    return null;
  }
}

handleTrusted("shell:openPath", async (_ev, rawPath) => {
  const target = resolveHomeDesktopPath(rawPath);
  if (target) {
    shell.showItemInFolder(target);
    return true;
  }
  return false;
});

handleTrusted("shell:openDefault", async (_ev, rawPath) => {
  const target = resolveHomeDesktopPath(rawPath);
  if (!target) return false;
  const errMsg = await shell.openPath(target);
  return errMsg === "";
});

handleTrusted("shell:openInEditor", async (_ev, rawPath) => {
  const target = resolveHomeDesktopPath(rawPath);
  if (!target || process.platform !== "darwin") return false;
  const editors = [
    "/Applications/Cursor.app",
    "/Applications/Visual Studio Code.app",
    "/Applications/Zed.app",
    "/Applications/Antigravity.app",
  ];
  const appPath = editors.find((p) => fs.existsSync(p));
  if (!appPath) {
    const errMsg = await shell.openPath(target);
    return errMsg === "";
  }
  return await new Promise((resolve) => {
    execFile("open", ["-a", appPath, target], { timeout: 5000 }, (err) => resolve(!err));
  });
});

handleTrusted("clipboard:copyFile", async (_ev, rawPath) => {
  const target = resolveHomeDesktopPath(rawPath);
  if (!target || process.platform !== "darwin") return false;
  return await new Promise((resolve) => {
    execFile(
      "osascript",
      [
        "-e",
        "on run argv",
        "-e",
        "set the clipboard to (POSIX file (item 1 of argv))",
        "-e",
        "end run",
        "--",
        target,
      ],
      { timeout: 5000 },
      (err) => resolve(!err)
    );
  });
});

handleTrusted("clipboard:readImage", async () => {
  try {
    // 1. Check macOS file URL on clipboard (Finder copy / iPhone Universal Clipboard file)
    const rawFileUrl = clipboard.read("public.file-url");
    if (rawFileUrl && rawFileUrl.startsWith("file://")) {
      const filePath = decodeURIComponent(rawFileUrl.replace(/^file:\/\//, "").trim());
      const ext = path.extname(filePath).toLowerCase();
      const imageExts = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".heic", ".heif", ".tif", ".tiff", ".bmp"]);
      if (imageExts.has(ext) && fs.existsSync(filePath)) {
        const stat = fs.statSync(filePath);
        if (stat.isFile() && stat.size > 0 && stat.size <= 25 * 1024 * 1024) {
          const buf = fs.readFileSync(filePath);
          return {
            name: path.basename(filePath),
            dataUrl: `data:application/octet-stream;base64,${buf.toString("base64")}`,
          };
        }
      }
    }
    // 2. Native NSPasteboard image (handles iPhone Universal Clipboard HEIC/TIFF, screenshots, Safari copy image)
    const img = clipboard.readImage();
    if (img && !img.isEmpty()) {
      const png = img.toPNG();
      if (png.length > 0 && png.length <= 25 * 1024 * 1024) {
        if (png.length > 4 * 1024 * 1024) {
          const jpg = img.toJPEG(88);
          return { name: "clipboard.jpg", dataUrl: `data:image/jpeg;base64,${jpg.toString("base64")}` };
        }
        return { name: "clipboard.png", dataUrl: `data:image/png;base64,${png.toString("base64")}` };
      }
    }
  } catch {
    // ignore clipboard read failure
  }
  return null;
});

let pendingDeepLinkThreadId = null;

function parseBridgeDeepLink(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "bridge:") return null;
    if (parsed.hostname === "thread") {
      const id = parsed.pathname.replace(/^\/+/, "").trim();
      return id || null;
    }
    const qThread = parsed.searchParams.get("thread");
    return qThread ? qThread.trim() : null;
  } catch {
    return null;
  }
}

function navigateToThread(threadId) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    pendingDeepLinkThreadId = threadId;
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (threadId) {
    const targetUrl = `${SERVER_URL}/?thread=${encodeURIComponent(threadId)}`;
    void mainWindow.loadURL(targetUrl);
  }
}

app.setAsDefaultProtocolClient("bridge");
app.on("open-url", (event, url) => {
  event.preventDefault();
  const threadId = parseBridgeDeepLink(url);
  if (app.isReady()) {
    navigateToThread(threadId);
  } else {
    pendingDeepLinkThreadId = threadId;
  }
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    } else {
      createWindow();
    }
  });

  app.whenReady().then(async () => {
    setupApplicationMenu();
    try {
      await ensureServer();
      createWindow();
      setupAutoUpdater();
      if (pendingDeepLinkThreadId) {
        const tid = pendingDeepLinkThreadId;
        pendingDeepLinkThreadId = null;
        navigateToThread(tid);
      }
    } catch (err) {
      dialog.showErrorBox(
        "Bridge 시작 실패",
        err instanceof Error ? err.message : String(err)
      );
      app.quit();
      return;
    }

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  appQuitting = true;
  saveWindowState(mainWindow);
  if (serverChild && !serverChild.killed) {
    serverChild.kill("SIGTERM");
    serverChild = null;
  }
});
