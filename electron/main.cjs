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
  safeStorage,
  session,
  shell,
  systemPreferences,
} = require("electron");
const { guardMedia } = require("./permissions.cjs");
const { isLeftover, mayEnd } = require("./leftover.cjs");
const macRules = require("./macs.cjs");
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
        // The same copies: `tailscale status --json` to believe instead of the real one.
        tailnet: typeof parsed.profile === "string" && parsed.profile ? parsed.tailnet : undefined,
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
  return macRules.isBridgePage(frame.url, SERVER_ORIGIN);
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

function readHealth() {
  return new Promise((resolve) => {
    const req = http.get(`${SERVER_URL}/api/health`, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (text += d));
      res.on("end", () => {
        try {
          resolve(JSON.parse(text));
        } catch {
          resolve(null);
        }
      });
      res.on("error", () => resolve(null));
    });
    req.on("error", () => resolve(null));
    req.setTimeout(3000, () => {
      req.destroy();
      resolve(null);
    });
  });
}

/** Ends a server an earlier app left behind (leftover.cjs), when nothing runs in it. True when its place is free. */
async function endLeftoverServer() {
  const health = await readHealth();
  if (!mayEnd(health) || !Number.isInteger(health.pid) || health.pid <= 1) return false;
  let row = "";
  try {
    row = execFileSync("/bin/ps", ["-p", String(health.pid), "-o", "ppid=,command="], { encoding: "utf8", timeout: 3000 });
  } catch {
    return false;
  }
  if (!isLeftover(row, APP_CONFIG.appRoot)) return false;
  try {
    process.kill(health.pid, "SIGTERM");
  } catch {
    return false;
  }
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (!(await checkHealth())) return true;
  }
  return false;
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
    if (!(await endLeftoverServer())) {
      fs.appendFileSync(logPath, `${logStamp()} [bridge-desktop] reusing running server at ${SERVER_URL}\n`);
      return;
    }
    fs.appendFileSync(logPath, `${logStamp()} [bridge-desktop] ended a server left over from an earlier app\n`);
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
    buttons: ["작업이 끝나면 재실행", "멈췄다가 이어서", "취소"],
    defaultId: 0,
    cancelId: 2,
    title: "Bridge 업데이트",
    message: "최신 코드로 Bridge.app을 다시 빌드하고 설치할까요?",
    detail: `대상 경로: ${rootDir}\n빌드하는 동안은 계속 쓸 수 있습니다.\n"작업이 끝나면"은 실행 중인 세션이 모두 끝난 뒤 재시작합니다. "멈췄다가 이어서"는 세션마다 하던 명령까지만 마치고 멈춘 뒤, 새 앱에서 이어 갑니다.\n진행 기록: ${path.join(rootDir, ".data/bridge-update.log")}`,
  });
  if (choice === 2) return;

  const shellEnv = loadLoginShellEnv(APP_CONFIG.nodeBin);
  const nodeBin = resolveNodeBin(shellEnv);
  const logFd = fs.openSync(getLogFilePath(), "a");
  // --bg builds first and waits until no session is running, then quits and reopens Bridge itself
  const child = spawn(nodeBin, [installer, "--bg", ...(choice === 1 ? ["--pause"] : [])], {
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
    rememberOpenMacs();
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

/** `win`: the window of another Mac opens that Mac's settings. */
function openSettingsInWindow(tab, win = mainWindow) {
  if (!win || win.isDestroyed()) return;
  const detail = JSON.stringify({ tab: tab || "" });
  const show = () =>
    void win.webContents
      .executeJavaScript(`window.dispatchEvent(new CustomEvent("bridge:open-settings", { detail: ${detail} }))`)
      .catch(() => {});
  // A window just opened has nobody listening yet.
  if (win.webContents.isLoading()) win.webContents.once("did-finish-load", () => setTimeout(show, 600));
  else show();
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
  // The place that is kept is that of this Mac's window.
  saveWindowState(mainWindow);
}

function stepZoom(delta) {
  const win = frontWindow();
  if (win) applyZoomFactor(win, currentZoomFactor + delta);
}

/** The window the user looks at: this Mac's or that of another one. */
function frontWindow() {
  const win = BrowserWindow.getFocusedWindow() || mainWindow;
  return win && !win.isDestroyed() ? win : null;
}

function windowOptions(bounds, webPreferences) {
  return {
    ...bounds,
    minWidth: 880,
    minHeight: 600,
    title: "Bridge",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: { x: 14, y: 14 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1b1a18" : "#faf9f5",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: true,
      zoomFactor: currentZoomFactor,
      ...webPreferences,
    },
  };
}

/** What every window of a Bridge gets, whichever Mac it shows. `origin`: the only address it may show. */
function wireWindow(win, origin) {
  const otherMac = origin !== SERVER_ORIGIN;
  const contents = win.webContents;
  guardMedia(contents.session, origin, () =>
    process.platform === "darwin" ? systemPreferences.askForMediaAccess("microphone") : Promise.resolve(true),
    otherMac
  );
  /** In the user's browser. The page of another Mac cannot send it to a server on this one. */
  const openOutside = async (url) => {
    if (!url.startsWith("http://") && !url.startsWith("https://")) return;
    if (otherMac && macRules.isThisMac(url, await tailnet())) return;
    void shell.openExternal(url);
  };

  contents.on("did-finish-load", () => {
    if (!win.isDestroyed()) contents.setZoomFactor(currentZoomFactor);
  });

  // Allow right-sidebar Browser tab iframes to preview external sites/docs inside Bridge desktop
  // Filter to subFrame only so local static assets, API calls, and SSE never incur main-process IPC
  contents.session.webRequest.onHeadersReceived(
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

  contents.on("zoom-changed", (_event, zoomDirection) => {
    stepZoom(zoomDirection === "in" ? ZOOM_STEP : -ZOOM_STEP);
  });

  contents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    const mod = process.platform === "darwin" ? input.meta : input.control;
    if (!mod || input.alt) return;
    if (input.key === "=" && !input.shift) {
      event.preventDefault();
      stepZoom(ZOOM_STEP);
    }
  });

  contents.setWindowOpenHandler(({ url }) => {
    void openOutside(url);
    return { action: "deny" };
  });

  // Never allow the top-level Bridge window to navigate away to an external site
  // Same-origin /api/ pages (raw workspace files) are kept out of the window too, since it carries the preload API.
  contents.on("will-navigate", (event, url) => {
    if (macRules.isBridgePage(url, origin)) return;
    event.preventDefault();
    void openOutside(url);
  });
}

function createWindow() {
  const saved = loadWindowState();
  currentZoomFactor = saved.zoomFactor;
  mainWindow = new BrowserWindow(
    windowOptions(
      { x: saved.x, y: saved.y, width: saved.width, height: saved.height },
      { preload: path.join(__dirname, "preload.cjs") }
    )
  );
  wireWindow(mainWindow, SERVER_ORIGIN);

  let saveTimer = null;
  const scheduleSave = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => saveWindowState(mainWindow), 400);
  };
  mainWindow.on("resize", scheduleSave);
  mainWindow.on("move", scheduleSave);
  mainWindow.on("close", () => saveWindowState(mainWindow));

  mainWindow.on("closed", () => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    mainWindow = null;
  });

  void mainWindow.loadURL(SERVER_URL);
}

function showWindow(win) {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function openLocal() {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  else showWindow(mainWindow);
}

// ---------------------------------------------------------------------------------------------------------------
// The Bridge of other Macs, each in a window of its own that shows the page that Mac serves. Its page and its server
// are thus always the same version. The rules are in macs.cjs, the reasons in docs/devices.md.
//
// The key a Mac gave this app lives in a session that is never written to disk and, sealed by the Keychain, in
// mac-keys.json. It never reaches a page: it is an HttpOnly cookie.

const MAC_POLL_MS = 30_000;
const MAC_RETRY_MS = 5_000;
const MAC_ANSWER_MS = 8_000;
const MAC_STATUS_PAGE = path.join(__dirname, "mac-status.html");
const MAX_MAC_STORAGE = 2 * 1024 * 1024;

/** The list from the settings: { id, name, origin }. */
let otherMacs = [];
/** What the user calls this Mac. */
let thisMacName = "";
/** By origin: { state, waiting, running, version, commit, at }. */
const macStates = new Map();
/** By origin: { win, showing: "status" | "page", timer }. */
const macWindows = new Map();
/** By origin, once its key has been put into it. */
const macSessions = new Map();
/** By origin: a session being emptied. */
const macCleanups = new Map();
let macKeys = null;

function logMac(line) {
  try {
    fs.appendFileSync(getLogFilePath(), `${logStamp()} [bridge-macs] ${line}\n`);
  } catch {
    // ignore
  }
}

function keysOfMacs() {
  macKeys ??= new macRules.MacKeys(path.join(app.getPath("userData"), "mac-keys.json"), {
    available: () => safeStorage.isEncryptionAvailable(),
    encrypt: (text) => safeStorage.encryptString(text),
    decrypt: (sealed) => safeStorage.decryptString(sealed),
  });
  return macKeys;
}

/** One after the other: the timer and the settings window ask at the same time. */
let reading = Promise.resolve();
function readMacs() {
  reading = reading.then(readMacsNow).catch((err) => logMac(`list not read: ${errorText(err)}`));
  return reading;
}

/** The list lives with the settings of this Mac's server, so that phones see it, too. */
async function readMacsNow() {
  const settings = await getJson(`${SERVER_URL}/api/settings`);
  // A server of an earlier version has no such list: that is not an empty one, which would drop the keys.
  if (!Array.isArray(settings?.settings?.macs?.others)) return;
  const name = String(settings.settings.macs.name || "");
  const renamed = name !== thisMacName;
  thisMacName = name;
  const next = macRules.macsFromSettings(settings.settings);
  const gone = otherMacs.filter((m) => !next.some((n) => n.origin === m.origin));
  const changed = JSON.stringify(next) !== JSON.stringify(otherMacs);
  otherMacs = next;
  for (const mac of gone) await forgetMac(mac.origin);
  if (changed || renamed) {
    setupApplicationMenu();
    publishMacs();
  }
}

function getJson(url) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (text += d));
      res.on("end", () => {
        try {
          resolve(res.statusCode === 200 ? JSON.parse(text) : null);
        } catch {
          resolve(null);
        }
      });
      res.on("error", () => resolve(null));
    });
    req.on("error", () => resolve(null));
    req.setTimeout(15_000, () => {
      req.destroy();
      resolve(null);
    });
  });
}

let tailnetAt = 0;
let tailnetAnswer = Promise.resolve(null);
/** The devices of the tailnet. Asked anew at most every few seconds. */
function tailnet() {
  if (APP_CONFIG.tailnet) return Promise.resolve(macRules.tailnetHosts(APP_CONFIG.tailnet));
  if (Date.now() - tailnetAt < 3_000) return tailnetAnswer;
  tailnetAt = Date.now();
  const bin =
    ["/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"].find((p) => fs.existsSync(p)) ||
    "tailscale";
  tailnetAnswer = new Promise((resolve) => {
    execFile(bin, ["status", "--json"], { timeout: 5_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      try {
        resolve(err ? null : macRules.tailnetHosts(JSON.parse(stdout)));
      } catch {
        resolve(null);
      }
    });
  });
  return tailnetAnswer;
}

function macSession(origin) {
  let ready = macSessions.get(origin);
  if (!ready) {
    ready = (async () => {
      const ses = session.fromPartition(`mac-${macRules.macId(origin)}`);
      // Taken off the list a moment ago: what is left of it goes first.
      await macCleanups.get(origin);
      const { hostname } = new URL(origin);
      const cookie = keysOfMacs().load(origin);
      if (cookie) {
        await ses.cookies
          .set({ url: origin, name: cookie.name, value: cookie.value, expirationDate: cookie.expirationDate, path: "/", secure: true, httpOnly: true, sameSite: "lax" })
          .catch((err) => logMac(`key not usable: ${errorText(err)}`));
      }
      ses.cookies.on("changed", (_event, changed, _cause, removed) => {
        // A page inside the window (the browser pane) can set cookies too, for its own address.
        if (removed || changed.domain !== hostname || !changed.hostOnly || !macRules.isDeviceCookie(changed.name)) return;
        if (!keysOfMacs().save(origin, changed)) logMac("no Keychain: this registration ends with the app");
      });
      ses.webRequest.onBeforeRequest((details, callback) => {
        if (!details.url.startsWith(`${origin}/`)) {
          if (!/^(?:https?|wss?):/.test(details.url)) return callback({});
          tailnet().then(
            (hosts) => callback({ cancel: macRules.isThisMac(details.url, hosts) }),
            () => callback({ cancel: true })
          );
          return;
        }
        if (details.method === "GET" || details.method === "HEAD") return callback({});
        confirmForMac(origin, details).then(
          (ok) => callback(ok ? {} : { redirectURL: `${origin}/api/not-confirmed` }),
          () => callback({ cancel: true })
        );
      });
      return ses;
    })();
    macSessions.set(origin, ready);
  }
  return ready;
}

async function confirmForMac(origin, details) {
  let body = null;
  try {
    const parts = (details.uploadData || []).map((d) => d.bytes);
    if (parts.every(Boolean)) body = JSON.parse(Buffer.concat(parts).toString("utf8") || "{}");
  } catch {
    // stays unknown
  }
  const what = macRules.needsTouch(details.method, macRules.plainPath(details.url), body);
  if (!what || process.platform !== "darwin") return true;
  const name = otherMacs.find((m) => m.origin === origin)?.name || new URL(origin).hostname;
  return touch(`${name}에 보냅니다: ${what}`);
}

let touching = Promise.resolve();
/** Touch ID, or the password where there is none. The system asks, so a program that moves the mouse cannot answer. */
function touch(reason) {
  // One prompt at a time.
  const answer = touching.then(() => touchNow(reason));
  touching = answer.then(() => {}, () => {});
  return answer;
}
async function touchNow(reason) {
  if (APP_CONFIG.profile && process.env.BRIDGE_TEST_TOUCH) return process.env.BRIDGE_TEST_TOUCH === "yes";
  try {
    await systemPreferences.promptTouchID(reason);
    return true;
  } catch {
    return false;
  }
}

const asking = new Map();
/** Asks one Mac how it is. Never throws. Those who ask meanwhile get the same answer. */
function askMac(origin) {
  let answer = asking.get(origin);
  if (!answer) {
    answer = askMacNow(origin).finally(() => asking.delete(origin));
    asking.set(origin, answer);
  }
  return answer;
}
async function askMacNow(origin) {
  let next = { state: "", waiting: 0, running: 0, version: "", commit: "" };
  const sent = keysOfMacs().load(origin)?.value;
  const why = macRules.unreachable(origin, await tailnet());
  if (why) {
    next.state = why;
  } else {
    try {
      const ses = await macSession(origin);
      const res = await ses.fetch(`${origin}/api/health`, { credentials: "include", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(MAC_ANSWER_MS) });
      const body = await res.json().catch(() => null);
      next.state = macRules.stateOfAnswer(res.status, body);
      if (next.state === "connected") {
        next.waiting = Array.isArray(body.waitingApprovalIds) ? body.waitingApprovalIds.length : 0;
        next.running = Number(body.activeRuns) || 0;
        next.version = typeof body.version === "string" ? body.version : "";
        next.commit = typeof body.commit === "string" ? body.commit : "";
      }
    } catch (err) {
      next.state = macRules.stateOfError(errorText(err));
    }
  }
  // It said so itself: the user removed this Mac over there.
  if (next.state === "unregistered" && keysOfMacs().load(origin)?.value === sent) keysOfMacs().forget(origin);
  const before = macStates.get(origin);
  macStates.set(origin, { ...next, at: Date.now() });
  if (!before || Object.keys(next).some((k) => before[k] !== next[k])) publishMacs();
  return next;
}

/** `win`: the window that asks. */
function macsFor(win) {
  const current = [...macWindows].find(([, w]) => w.win === win)?.[0];
  return {
    current: current ? macRules.macId(current) : "this",
    thisName: thisMacName,
    appVersion: APP_CONFIG.version,
    macs: otherMacs.map((m) => {
      const s = macStates.get(m.origin);
      return {
        id: m.id,
        name: m.name,
        ...(current ? {} : { url: m.origin }),
        state: s?.state ?? (keysOfMacs().has(m.origin) ? "" : "unregistered"),
        waiting: s?.waiting ?? 0,
        running: s?.running ?? 0,
        version: s?.version ?? "",
        commit: s?.commit ?? "",
      };
    }),
  };
}

function publishMacs() {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send("macs:state", macsFor(win));
  }
}

/** Only Macs that know this one are asked: to the others every question is a stranger's knock. */
async function pollMacs(olderThanMs = 0) {
  if (!BrowserWindow.getAllWindows().some((w) => w.isVisible() && !w.isMinimized())) return;
  await Promise.all(otherMacs.filter((m) => keysOfMacs().has(m.origin) && Date.now() - (macStates.get(m.origin)?.at ?? 0) >= olderThanMs).map((m) => askMac(m.origin)));
}

function openMac(mac) {
  const open = macWindows.get(mac.origin);
  if (open && !open.win.isDestroyed()) {
    showWindow(open.win);
    return;
  }
  const from = frontWindow();
  // In the same place, so that going from one Mac to the other looks like turning a page.
  const { width, height, x, y } = from ? from.getNormalBounds() : loadWindowState();
  const win = new BrowserWindow(
    windowOptions({ x, y, width, height }, { preload: path.join(__dirname, "mac-preload.cjs"), partition: `mac-${mac.id}` })
  );
  const entry = { win, showing: "status", timer: null };
  macWindows.set(mac.origin, entry);
  originOfContents.set(win.webContents, mac.origin);
  wireWindow(win, mac.origin);
  win.setTitle(mac.name);
  win.on("page-title-updated", (event) => {
    event.preventDefault();
    win.setTitle(mac.name);
  });
  win.on("closed", () => {
    clearTimeout(entry.timer);
    if (macWindows.get(mac.origin) === entry) macWindows.delete(mac.origin);
  });
  win.webContents.on("did-fail-load", (_event, code, _text, url, isMainFrame) => {
    // -3: replaced by another load.
    if (isMainFrame && code !== -3 && url.startsWith(mac.origin)) void showMacStatus(mac, true);
  });
  win.webContents.on("did-navigate", (_event, url, status) => {
    if (!url.startsWith(mac.origin)) return;
    // The registration page (401) knows nothing of this window, which has no other bar to move it by.
    if (status === 401) {
      void win.webContents.insertCSS("body::before { content: ''; position: fixed; inset: 0 0 auto 0; height: 40px; -webkit-app-region: drag; }").catch(() => {});
    } else if (status >= 400) {
      // Its server answers, its page does not: being built, or not built at all.
      macStates.set(mac.origin, { ...macStates.get(mac.origin), state: "no-page" });
      publishMacs();
      void showMacStatus(mac, true, MAC_POLL_MS);
      return;
    }
    void askMac(mac.origin);
  });
  void showMacStatus(mac, false);
}

/** The app's own page while the other Mac cannot be shown. It asks again by itself and gives way once that works. */
async function showMacStatus(mac, wait, waitMs = MAC_RETRY_MS) {
  const entry = macWindows.get(mac.origin);
  if (!entry || entry.win.isDestroyed()) return;
  clearTimeout(entry.timer);
  entry.showing = "status";
  if (!entry.win.webContents.getURL().startsWith("file:")) await entry.win.loadFile(MAC_STATUS_PAGE).catch(() => {});
  // Another call may have come first while the page loaded.
  clearTimeout(entry.timer);
  if (wait) entry.timer = setTimeout(() => void tryMac(mac), waitMs);
  else await tryMac(mac);
}

async function tryMac(mac) {
  const entry = macWindows.get(mac.origin);
  if (!entry) return;
  clearTimeout(entry.timer);
  const { state } = await askMac(mac.origin);
  if (macWindows.get(mac.origin) !== entry || entry.win.isDestroyed() || entry.showing !== "status") return;
  if (state === "connected" || state === "unregistered") {
    entry.showing = "page";
    entry.win.loadURL(`${mac.origin}/`).catch((err) => {
      // Not every failure comes through did-fail-load. ERR_ABORTED: another load took its place.
      if (err?.errno !== -3 && entry.showing === "page") void showMacStatus(mac, true);
    });
    return;
  }
  entry.timer = setTimeout(() => void tryMac(mac), MAC_RETRY_MS);
}

function goHome() {
  const win = frontWindow();
  const other = [...macWindows].find(([, w]) => w.win === win)?.[0];
  if (other) {
    const mac = otherMacs.find((m) => m.origin === other);
    if (mac) void showMacStatus(mac, false);
  } else if (mainWindow && !mainWindow.isDestroyed()) {
    void mainWindow.loadURL(SERVER_URL);
  }
}

/** Taken off the list: its key and what its page kept here go, too. The other Mac still lists this one as a device. */
async function forgetMac(origin) {
  macWindows.get(origin)?.win.destroy();
  keysOfMacs().forget(origin);
  macStates.delete(origin);
  const ready = macSessions.get(origin);
  macSessions.delete(origin);
  fs.rmSync(macStorageFile(origin), { force: true });
  if (!ready) return;
  const cleanup = ready
    .then(async (ses) => {
      ses.cookies.removeAllListeners("changed");
      await ses.clearStorageData();
    })
    .catch(() => {});
  macCleanups.set(origin, cleanup);
  await cleanup;
  if (macCleanups.get(origin) === cleanup) macCleanups.delete(origin);
}

/** What the page of another Mac keeps in localStorage (theme, drafts): its session forgets it, the app does not. */
const macStorageFile = (origin) => path.join(app.getPath("userData"), "mac-storage", `${macRules.macId(origin)}.json`);

/** The list of open windows is only worth keeping once the last one has been read. */
let macsStarted = false;
const macPrefsPath = () => path.join(app.getPath("userData"), "mac-windows.json");
function rememberOpenMacs() {
  if (!macsStarted) return;
  try {
    fs.writeFileSync(macPrefsPath(), JSON.stringify({ open: [...macWindows.keys()], front: [...macWindows].find(([, w]) => !w.win.isDestroyed() && w.win.isFocused())?.[0] ?? "" }));
  } catch {
    // ignore
  }
}

async function startMacs() {
  await readMacs();
  let last = null;
  try {
    last = JSON.parse(fs.readFileSync(macPrefsPath(), "utf8"));
  } catch {
    // the first time
  }
  macsStarted = otherMacs.length > 0 || !last?.open?.length;
  const open = otherMacs.filter((m) => Array.isArray(last?.open) && last.open.includes(m.origin));
  for (const mac of open.sort((a, b) => Number(a.origin === last.front) - Number(b.origin === last.front))) openMac(mac);
  if (open.length > 0 && !last.front && mainWindow && !mainWindow.isDestroyed()) mainWindow.focus();
  setInterval(() => void readMacs().then(pollMacs).catch(() => {}), MAC_POLL_MS);
  void pollMacs();
}

/** The window of another Mac whose own page is calling: not a frame in it, not a file it shows. */
function callingMac(event) {
  for (const [origin, { win }] of macWindows) {
    if (win.isDestroyed() || event.sender !== win.webContents) continue;
    const frame = event.senderFrame;
    if (!frame || frame.parent) return null;
    if (frame.url.startsWith("file:") ? frame.url.endsWith("/mac-status.html") : macRules.isBridgePage(frame.url, origin)) return { origin, win };
  }
  return null;
}

/**
 * The Mac whose window's preload script is calling. The page itself has no way to these two channels, and while the
 * script runs the frame does not carry its address yet.
 */
const originOfContents = new WeakMap();
const macOfPreload = (event) => originOfContents.get(event.sender) ?? null;

/** For the pages of all Macs. They get names and states of the others, no address and no key. */
function handleMacs(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    const mac = callingMac(event);
    if (!mac && !isTrustedIpcSender(event)) throw new Error(`Rejected ${channel} from an untrusted frame`);
    return handler(mac ? mac.win : mainWindow, ...args);
  });
}

handleMacs("macs:list", async (win) => {
  void pollMacs(MAC_RETRY_MS);
  return macsFor(win);
});
handleMacs("macs:open", (_win, id) => {
  if (id === "this") return openLocal();
  const mac = otherMacs.find((m) => m.id === id);
  if (mac) openMac(mac);
});
handleMacs("macs:retry", (win) => {
  const origin = [...macWindows].find(([, w]) => w.win === win)?.[0];
  const mac = otherMacs.find((m) => m.origin === origin);
  if (mac) return tryMac(mac);
});
handleMacs("macs:settings", () => {
  openLocal();
  openSettingsInWindow("devices");
});
handleTrusted("macs:reload", async () => {
  await readMacs();
  void pollMacs();
  return macsFor(mainWindow);
});
/** Macs of the tailnet where a Bridge answers and that are not on the list yet. */
handleTrusted("macs:find", async () => {
  const hosts = await tailnet();
  if (!hosts) return { error: "tailscale-off", found: [] };
  const ses = session.fromPartition("mac-find");
  const wanted = [...hosts].filter(([, p]) => p.online && /^(macOS|linux)$/i.test(p.os)).flatMap(([host]) => macRules.USUAL_PORTS.map((port) => `https://${host}:${port}`));
  const found = await Promise.all(
    wanted
      .filter((origin) => macRules.macOrigin(origin) && !otherMacs.some((m) => m.origin === origin))
      .map(async (origin) => {
        try {
          const res = await ses.fetch(`${origin}/manifest.json`, { credentials: "omit", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5_000) });
          const body = res.ok ? await res.json() : null;
          const m = typeof body?.name === "string" ? body.name.match(/^Bridge(?: (.{1,40}))?$/) : null;
          return m ? { url: origin, name: m[1] || new URL(origin).hostname.split(".")[0] } : null;
        } catch {
          return null;
        }
      })
  );
  return { found: found.filter(Boolean) };
});

ipcMain.on("macs:storage-load", (event) => {
  const origin = macOfPreload(event);
  let kept = null;
  try {
    if (origin) kept = JSON.parse(fs.readFileSync(macStorageFile(origin), "utf8"));
  } catch {
    // nothing kept yet
  }
  // Set once: the first value is the answer.
  event.returnValue = kept;
});
ipcMain.on("macs:storage-save", (event, items) => {
  // The page waits for this when it goes away: its window may be gone the next moment.
  event.returnValue = true;
  const origin = macOfPreload(event);
  if (!origin || !items || typeof items !== "object") return;
  const text = JSON.stringify(items);
  if (text.length > MAX_MAC_STORAGE) return;
  try {
    const file = macStorageFile(origin);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode: 0o600 });
  } catch {
    // ignore
  }
});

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
                click: () => {
                  const win = frontWindow();
                  const other = [...macWindows.values()].find((w) => w.win === win);
                  if (other?.showing !== "status") return openSettingsInWindow("", win);
                  openLocal();
                  openSettingsInWindow("");
                },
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
          click: () => goHome(),
        },
        { type: "separator" },
        { role: "reload", label: "새로고침" },
        { role: "forceReload", label: "강제 새로고침" },
        { role: "toggleDevTools", label: "개발자 도구" },
        { type: "separator" },
        {
          label: "기본 크기 (90%)",
          accelerator: "CmdOrCtrl+0",
          click: () => applyZoomFactor(frontWindow(), DEFAULT_ZOOM_FACTOR),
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
      label: "맥",
      submenu: [
        {
          label: thisMacName || "이 맥",
          accelerator: "CmdOrCtrl+Alt+1",
          click: () => openLocal(),
        },
        ...otherMacs.map((mac, i) => ({
          label: mac.name,
          ...(i < 8 ? { accelerator: `CmdOrCtrl+Alt+${i + 2}` } : {}),
          click: () => openMac(mac),
        })),
        { type: "separator" },
        {
          label: "다른 맥 추가...",
          click: () => {
            openLocal();
            openSettingsInWindow("devices");
          },
        },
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
      openLocal();
    }
  });

  app.whenReady().then(async () => {
    setupApplicationMenu();
    try {
      await ensureServer();
      createWindow();
      void startMacs();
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
  rememberOpenMacs();
  saveWindowState(mainWindow);
  if (serverChild && !serverChild.killed) {
    serverChild.kill("SIGTERM");
    serverChild = null;
  }
});
