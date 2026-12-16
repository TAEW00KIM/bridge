const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, shell } = require("electron");
const { execFile, execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const PORT = Number(process.env.PORT || 4173);
const SERVER_URL = `http://127.0.0.1:${PORT}`;
let serverChild = null;
let mainWindow = null;

app.setName("Bridge");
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
  };
}

const APP_CONFIG = loadAppConfig();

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

function getLogFilePath() {
  const logDir = path.join(os.homedir(), "Library", "Logs", "Bridge");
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

async function ensureServer() {
  const logPath = getLogFilePath();
  if (await checkHealth()) {
    fs.appendFileSync(logPath, `[bridge-desktop] reusing running server at ${SERVER_URL}\n`);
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
  if (useEmbeddedNode) {
    childEnv.ELECTRON_RUN_AS_NODE = "1";
    if (!childEnv.BRIDGE_DATA_DIR) {
      childEnv.BRIDGE_DATA_DIR = path.join(app.getPath("userData"), "data");
    }
  }

  fs.appendFileSync(
    logPath,
    `[bridge-desktop] ${new Date().toISOString()} spawning server (${nodeBin} ${spawnArgs[0]}${useEmbeddedNode ? " [embedded-node]" : ""})\n`
  );
  const logFd = fs.openSync(logPath, "a");
  let exitedEarly = false;
  serverChild = spawn(nodeBin, spawnArgs, {
    cwd: rootDir,
    env: childEnv,
    stdio: ["ignore", logFd, logFd],
  });
  fs.closeSync(logFd);

  serverChild.on("error", (err) => {
    exitedEarly = true;
    serverChild = null;
    fs.appendFileSync(logPath, `[bridge-desktop] server spawn error: ${err?.message || err}\n`);
  });

  serverChild.on("exit", (code) => {
    exitedEarly = true;
    serverChild = null;
    fs.appendFileSync(logPath, `[bridge-desktop] server exited (code=${code})\n`);
  });

  for (let i = 0; i < 240; i++) {
    if (await checkHealth()) return;
    if (exitedEarly) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  if (await checkHealth()) return;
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
    void shell.openExternal("https://github.com/TAEW00KIM/bridge/releases");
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
    detail: `대상 경로: ${rootDir}\n기존 대화 기록(.data)은 그대로 유지됩니다.`,
  });
  if (choice !== 0) return;

  const shellEnv = loadLoginShellEnv(APP_CONFIG.nodeBin);
  const nodeBin = resolveNodeBin(shellEnv);
  const logFd = fs.openSync(getLogFilePath(), "a");
  const child = spawn(nodeBin, [installer, "--relaunch"], {
    cwd: rootDir,
    env: shellEnv,
    detached: true,
    stdio: ["ignore", logFd, logFd],
  });
  fs.closeSync(logFd);
  child.unref();
  app.quit();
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
  const expectedOrigin = new URL(SERVER_URL).origin;
  mainWindow.webContents.on("will-navigate", (event, url) => {
    let targetOrigin = "";
    try {
      targetOrigin = new URL(url).origin;
    } catch {
      targetOrigin = "";
    }
    if (targetOrigin !== expectedOrigin) {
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
              {
                label: "업데이트 실행...",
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

ipcMain.handle("dialog:pickDirectory", async () => {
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

ipcMain.handle("shell:openPath", async (_ev, rawPath) => {
  const target = resolveHomeDesktopPath(rawPath);
  if (target) {
    shell.showItemInFolder(target);
    return true;
  }
  return false;
});

ipcMain.handle("shell:openDefault", async (_ev, rawPath) => {
  const target = resolveHomeDesktopPath(rawPath);
  if (!target) return false;
  const errMsg = await shell.openPath(target);
  return errMsg === "";
});

ipcMain.handle("shell:openInEditor", async (_ev, rawPath) => {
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

ipcMain.handle("clipboard:copyFile", async (_ev, rawPath) => {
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

ipcMain.handle("clipboard:readImage", async () => {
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
  saveWindowState(mainWindow);
  if (serverChild && !serverChild.killed) {
    serverChild.kill("SIGTERM");
    serverChild = null;
  }
});
