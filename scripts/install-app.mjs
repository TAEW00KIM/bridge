#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { signWithPlan } from "./codesign-plan.mjs";
import { swapLiveDirs } from "./dist-swap.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

const rawArgs = process.argv.slice(2);
const args = new Set(rawArgs);
const skipChecks = args.has("--skip-checks");
const relaunch = args.has("--relaunch");
const noLaunch = args.has("--no-launch");
const forceRestart = args.has("--force");
const waitMode = args.has("--wait");
/** Running sessions stop between two tools and go on in the new app (server/resume.ts), instead of being waited for. */
const pauseMode = args.has("--pause");
const bgMode = args.has("--bg") || args.has("--background");
const PORT = Number(process.env.PORT || 4173);

function readNumberFlag(flag, fallback, min, max) {
  const idx = rawArgs.indexOf(flag);
  if (idx < 0 || idx + 1 >= rawArgs.length) return fallback;
  const n = Number(rawArgs[idx + 1]);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

const WAIT_INTERVAL_SEC = readNumberFlag("--wait-interval", 10, 2, 120);
const WAIT_TIMEOUT_MIN = readNumberFlag("--wait-timeout", 180, 1, 720);

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function checkActiveBridgeRuns() {
  const res = spawnSync("curl", ["-sf", "--max-time", "2.5", `http://127.0.0.1:${PORT}/api/health`], {
    cwd: ROOT,
    encoding: "utf8",
  });
  // curl exit code 7 = failed to connect (Bridge server is not running -> safe to proceed)
  if (res.status === 7) {
    return { status: "down", activeRuns: 0, activeBackgroundTasks: 0, activeThreadIds: [] };
  }
  if (res.status !== 0 || !res.stdout) {
    return { status: "unknown", activeRuns: 0, activeBackgroundTasks: 0, activeThreadIds: [] };
  }
  try {
    const parsed = JSON.parse(res.stdout.trim());
    const activeRuns = Number(parsed.activeRuns || 0);
    // A compaction outside a turn is not in activeRuns, but a restart would still cut it off
    const compacting = Array.isArray(parsed.compactingThreadIds) ? parsed.compactingThreadIds.length : 0;
    const activeBackgroundTasks = Number(parsed.activeBackgroundTasks || 0) + compacting;
    const activeThreadIds = Array.isArray(parsed.activeThreadIds) ? parsed.activeThreadIds : [];
    return { status: "ok", activeRuns, activeBackgroundTasks, activeThreadIds, pid: Number(parsed.pid), canPause: parsed.canPause === true, pausing: parsed.pausing === true };
  } catch {
    return { status: "unknown", activeRuns: 0, activeBackgroundTasks: 0, activeThreadIds: [] };
  }
}

function assertNoActiveRuns(stage) {
  if (forceRestart) return;
  const info = checkActiveBridgeRuns();
  if (info.status === "unknown") {
    console.error(
      `[install-app] ABORT (${stage}): Bridge /api/health 응답을 확인하지 못했습니다(타임아웃 또는 일시 오류). 안전을 위해 중단합니다. 대기 자동 배포는 --wait 또는 --bg, 강제 재시작은 --force 를 사용하세요.`
    );
    process.exit(2);
  }
  if (info.activeRuns > 0 || info.activeBackgroundTasks > 0) {
    console.error(
      `[install-app] ABORT (${stage}): 실행 중인 작업이 있습니다 (세션 ${info.activeRuns}건, 백그라운드 ${info.activeBackgroundTasks}건${info.activeThreadIds.length ? `: ${info.activeThreadIds.join(", ")}` : ""}). 완료 대기 자동 배포는 --wait 또는 --bg, 강제 재시작은 --force 를 사용하세요.`
    );
    process.exit(2);
  }
}

let toldNoPause = false;
let pauseAskedAt = 0;
/** The server gives up after 15 minutes when something long is running, and is asked again. */
function askToPause(info) {
  // A server of an earlier version would end on this signal.
  if (!info.canPause && !toldNoPause) {
    toldNoPause = true;
    console.log("[install-app] 켜져 있는 앱이 멈췄다가 이어 하기를 하지 않습니다(이전 버전이거나 설정에서 끔). 작업이 끝나기를 기다립니다.");
  }
  if (!info.canPause || info.pausing || info.activeRuns === 0 || Date.now() - pauseAskedAt < 20 * 60_000) return;
  const row = capture("ps", ["-p", String(info.pid), "-o", "uid=,command="]).trim();
  if (row.split(/\s+/)[0] !== String(process.getuid()) || !row.includes("dist-server/index.mjs")) return;
  pauseAskedAt = Date.now();
  try {
    process.kill(info.pid, "SIGUSR2");
  } catch {
    return; // it just ended
  }
  console.log("[install-app] 도는 세션에 하던 명령까지만 마치고 멈추라고 알렸습니다. 새 앱에서 이어 갑니다.");
}

async function waitUntilBridgeIdle() {
  if (forceRestart) return;
  const deadline = Date.now() + WAIT_TIMEOUT_MIN * 60_000;
  let lastSig = "";
  while (true) {
    const info = checkActiveBridgeRuns();
    if (info.status === "down" || (info.status === "ok" && info.activeRuns === 0 && info.activeBackgroundTasks === 0)) {
      if (lastSig) {
        console.log("[install-app] 실행 중인 작업이 모두 끝났습니다. 앱 교체 및 재시작을 진행합니다.");
      }
      return;
    }
    if (pauseMode) askToPause(info);
    const sig =
      info.status === "unknown"
        ? "unknown"
        : `${info.activeRuns}:${info.activeBackgroundTasks}:${info.activeThreadIds.join(",")}`;
    if (sig !== lastSig) {
      lastSig = sig;
      if (info.status === "unknown") {
        console.log(`[install-app] /api/health 일시 무응답, 안전을 위해 ${WAIT_INTERVAL_SEC}초 뒤 재확인합니다...`);
      } else {
        console.log(
          `[install-app] 유휴 대기 중 (세션 ${info.activeRuns}건, 백그라운드 ${info.activeBackgroundTasks}건${info.activeThreadIds.length ? `: ${info.activeThreadIds.join(", ")}` : ""})... ${WAIT_INTERVAL_SEC}초마다 확인합니다.`
        );
      }
    }
    if (Date.now() >= deadline) {
      console.error(`[install-app] TIMEOUT: ${WAIT_TIMEOUT_MIN}분 동안 작업이 끝나지 않아 자동 배포를 중단했습니다.`);
      process.exit(3);
    }
    // Not sleepMs: Atomics.wait blocks the event loop, and a blocked loop never runs the SIGTERM handler.
    await new Promise((r) => setTimeout(r, WAIT_INTERVAL_SEC * 1000));
  }
}

function isLiveBridgeUpdaterPid(pid) {
  if (!Number.isFinite(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const cmd = capture("ps", ["-p", String(pid), "-o", "command="]);
  return cmd.includes("install-app.mjs");
}

function spawnBackgroundUpdater() {
  const dataDir = path.join(ROOT, ".data");
  fs.mkdirSync(dataDir, { recursive: true });
  const pidFile = path.join(dataDir, "bridge-update.pid");
  const logFile = path.join(dataDir, "bridge-update.log");

  if (fs.existsSync(pidFile)) {
    const prevPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    if (isLiveBridgeUpdaterPid(prevPid)) {
      console.log(`[install-app] 이미 백그라운드 배포 워처가 실행 중입니다 (pid=${prevPid}, log=${logFile}).`);
      process.exit(0);
    }
    fs.rmSync(pidFile, { force: true });
  }

  const forwarded = rawArgs.filter((a) => a !== "--bg" && a !== "--background");
  if (!forwarded.includes("--wait")) forwarded.push("--wait");
  if (!forwarded.includes("--relaunch") && !forwarded.includes("--no-launch")) {
    forwarded.push("--relaunch");
  }

  const outFd = fs.openSync(logFile, "a");
  fs.writeSync(outFd, `\n=== [bridge-update --bg] started ${new Date().toISOString()} ===\n`);
  const child = spawn(process.execPath, [__filename, ...forwarded], {
    cwd: ROOT,
    detached: true,
    stdio: ["ignore", outFd, outFd],
    env: process.env,
  });
  child.unref();
  fs.closeSync(outFd);
  if (child.pid) {
    fs.writeFileSync(pidFile, `${child.pid}\n`);
  }
  console.log(`[install-app] 백그라운드 자동 배포 워처를 시작했습니다 (pid=${child.pid}, log=${logFile}).`);
  console.log("[install-app] 빌드를 먼저 완료한 뒤, 실행 중인 세션과 백그라운드 작업이 0건이 되면 자동으로 앱을 교체하고 재시작합니다.");
  process.exit(0);
}

const APP_NAME = "Bridge";
const BUNDLE_ID = process.env.BRIDGE_BUNDLE_ID || "dev.kimtaewoo.bridge";
const TARGET_APP = `/Applications/${APP_NAME}.app`;
const BUILD_DIR = path.join(ROOT, ".build");
// Built here while Bridge keeps running, moved into place only after it has stopped
const NEXT_DIR = path.join(BUILD_DIR, "next");
const PREV_DIR = path.join(BUILD_DIR, "prev");
const STAGING_APP = path.join(BUILD_DIR, `${APP_NAME}.app`);
const ELECTRON_SRC = path.join(ROOT, "node_modules/electron/dist/Electron.app");
const ICON_PATH = path.join(ROOT, "electron/Bridge.icns");

function run(cmd, cmdArgs, opts = {}) {
  const res = spawnSync(cmd, cmdArgs, {
    cwd: ROOT,
    stdio: "inherit",
    ...opts,
  });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${cmdArgs.join(" ")}`);
  }
}

function buildNext() {
  fs.rmSync(NEXT_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(NEXT_DIR, "dist-server"), { recursive: true });
  run("npm", ["run", "build"], {
    env: {
      ...process.env,
      BRIDGE_DIST_DIR: path.join(NEXT_DIR, "dist"),
      BRIDGE_DIST_SERVER_DIR: path.join(NEXT_DIR, "dist-server"),
    },
  });
}

function capture(cmd, cmdArgs) {
  try {
    return execFileSync(cmd, cmdArgs, { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

function detectSigningIdentity() {
  if (process.env.BRIDGE_CODESIGN_IDENTITY) {
    return { id: process.env.BRIDGE_CODESIGN_IDENTITY, label: process.env.BRIDGE_CODESIGN_IDENTITY };
  }
  const out = capture("security", ["find-identity", "-v", "-p", "codesigning"]);
  const lines = out.split(/\r?\n/);
  for (const pattern of [/Developer ID Application:/, /Apple Development:/]) {
    for (const line of lines) {
      if (!pattern.test(line)) continue;
      const m = line.match(/\b([0-9A-F]{40})\b\s+"([^"]+)"/);
      if (m) return { id: m[1], label: m[2] };
    }
  }
  return { id: "-", label: "ad-hoc" };
}

function ensureIcon() {
  if (fs.existsSync(ICON_PATH)) return;
  console.log("[install-app] Generating Bridge.icns...");
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  const png1024 = path.join(BUILD_DIR, "Bridge-1024.png");
  const iconsetDir = path.join(BUILD_DIR, "Bridge.iconset");
  fs.rmSync(iconsetDir, { recursive: true, force: true });
  fs.mkdirSync(iconsetDir, { recursive: true });

  run("swift", [path.join(ROOT, "scripts/make-icon.swift"), png1024]);

  const sizes = [16, 32, 128, 256, 512];
  for (const s of sizes) {
    run("sips", ["-z", String(s), String(s), png1024, "--out", path.join(iconsetDir, `icon_${s}x${s}.png`)], {
      stdio: "ignore",
    });
    const s2 = s * 2;
    run("sips", ["-z", String(s2), String(s2), png1024, "--out", path.join(iconsetDir, `icon_${s}x${s}@2x.png`)], {
      stdio: "ignore",
    });
  }
  run("iconutil", ["-c", "icns", iconsetDir, "-o", ICON_PATH]);
  fs.rmSync(iconsetDir, { recursive: true, force: true });
}

function stopRunningBridgeApp() {
  // Quit gracefully if Bridge.app is currently open
  spawnSync("osascript", ["-e", `tell application "${APP_NAME}" to quit`], { stdio: "ignore" });
  const deadline = Date.now() + 2500;
  let stillRunning = false;
  while (Date.now() < deadline) {
    const check = spawnSync("pgrep", ["-f", `${TARGET_APP}/Contents/MacOS/${APP_NAME}`], { stdio: "ignore" });
    if (check.status !== 0) {
      stillRunning = false;
      break;
    }
    stillRunning = true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  }
  if (stillRunning) {
    spawnSync("pkill", ["-TERM", "-f", `${TARGET_APP}/Contents/MacOS/${APP_NAME}`], { stdio: "ignore" });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
    const checkKill = spawnSync("pgrep", ["-f", `${TARGET_APP}/Contents/MacOS/${APP_NAME}`], { stdio: "ignore" });
    if (checkKill.status === 0) {
      spawnSync("pkill", ["-KILL", "-f", `${TARGET_APP}/Contents/MacOS/${APP_NAME}`], { stdio: "ignore" });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    }
  }

  // Stop any standalone Bridge backend running from this repo so relaunched Bridge.app starts fresh server code
  const p1 = spawnSync("pkill", ["-TERM", "-f", `${ROOT}/node_modules/tsx.*server/index.ts`], {
    stdio: "ignore",
  });
  const p2 = spawnSync("pkill", ["-TERM", "-f", `${ROOT}/dist-server/index.mjs`], {
    stdio: "ignore",
  });
  if (p1.status === 0 || p2.status === 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
  }
}

function installCliUpdater() {
  const localBin = path.join(os.homedir(), ".local/bin");
  fs.mkdirSync(localBin, { recursive: true });
  const binPath = path.join(localBin, "bridge-update");
  const nodeBin = process.execPath;
  const script = `#!/usr/bin/env zsh
set -euo pipefail
cd "${ROOT}"
exec "${nodeBin}" "${ROOT}/scripts/install-app.mjs" --relaunch "$@"
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  console.log(`[install-app] Installed CLI updater: ${binPath}`);
}

async function main() {
  if (bgMode) {
    spawnBackgroundUpdater();
    return;
  }
  const pidFile = path.join(ROOT, ".data/bridge-update.pid");
  const cleanupPidFile = () => {
    try {
      if (fs.existsSync(pidFile) && Number(fs.readFileSync(pidFile, "utf8").trim()) === process.pid) {
        fs.rmSync(pidFile, { force: true });
      }
    } catch {
      // ignore
    }
  };
  process.on("exit", cleanupPidFile);
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      cleanupPidFile();
      process.exit(130);
    });
  }

  if (!waitMode) {
    assertNoActiveRuns("preflight");
  }
  if (!fs.existsSync(ELECTRON_SRC)) {
    throw new Error(`Electron.app not found at ${ELECTRON_SRC}. Run "node node_modules/electron/install.js" first.`);
  }

  if (!skipChecks) {
    console.log("[install-app] Running typecheck, web+server build, and tests...");
    run("npm", ["run", "typecheck"]);
    buildNext();
    // The live dist-server is still the old build here
    run("npm", ["test"], { env: { ...process.env, BRIDGE_DIST_SERVER_DIR: path.join(NEXT_DIR, "dist-server") } });
  } else {
    console.log("[install-app] Building web and server bundles...");
    buildNext();
  }

  ensureIcon();

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const gitHash = capture("git", ["rev-parse", "--short", "HEAD"]);
  const version = pkg.version || "0.1.0";

  console.log(`[install-app] Packaging ${APP_NAME}.app (${version}${gitHash ? ` / ${gitHash}` : ""})...`);
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  fs.rmSync(STAGING_APP, { recursive: true, force: true });

  // Copy Electron.app preserving symlinks & permissions (macOS cp -cR / -a)
  run("cp", ["-R", ELECTRON_SRC, STAGING_APP]);

  // Rename executable Electron -> Bridge
  const oldExec = path.join(STAGING_APP, "Contents/MacOS/Electron");
  const newExec = path.join(STAGING_APP, "Contents/MacOS", APP_NAME);
  if (fs.existsSync(oldExec)) {
    fs.renameSync(oldExec, newExec);
  }

  // Copy custom icon
  const resourcesDir = path.join(STAGING_APP, "Contents/Resources");
  fs.copyFileSync(ICON_PATH, path.join(resourcesDir, "Bridge.icns"));
  const defaultAsar = path.join(resourcesDir, "default_app.asar");
  if (fs.existsSync(defaultAsar)) fs.rmSync(defaultAsar, { force: true });

  // Write Contents/Resources/app/
  const appDir = path.join(resourcesDir, "app");
  fs.mkdirSync(appDir, { recursive: true });
  fs.copyFileSync(path.join(ROOT, "electron/main.cjs"), path.join(appDir, "main.cjs"));
  fs.copyFileSync(path.join(ROOT, "electron/preload.cjs"), path.join(appDir, "preload.cjs"));
  fs.copyFileSync(path.join(ROOT, "electron/permissions.cjs"), path.join(appDir, "permissions.cjs"));
  fs.copyFileSync(path.join(ROOT, "electron/leftover.cjs"), path.join(appDir, "leftover.cjs"));
  fs.copyFileSync(path.join(ROOT, "electron/macs.cjs"), path.join(appDir, "macs.cjs"));
  fs.copyFileSync(path.join(ROOT, "electron/open-file.cjs"), path.join(appDir, "open-file.cjs"));
  fs.copyFileSync(path.join(ROOT, "electron/mac-preload.cjs"), path.join(appDir, "mac-preload.cjs"));
  fs.copyFileSync(path.join(ROOT, "electron/mac-status.html"), path.join(appDir, "mac-status.html"));
  fs.writeFileSync(
    path.join(appDir, "package.json"),
    JSON.stringify(
      {
        name: "bridge-desktop",
        productName: APP_NAME,
        version,
        main: "main.cjs",
      },
      null,
      2
    )
  );
  fs.writeFileSync(
    path.join(appDir, "app-config.json"),
    JSON.stringify(
      {
        appRoot: ROOT,
        nodeBin: process.execPath,
        version,
        gitHash,
        builtAt: new Date().toISOString(),
      },
      null,
      2
    )
  );

  // Update Info.plist via PlistBuddy
  const plist = path.join(STAGING_APP, "Contents/Info.plist");
  const plistSets = [
    ["Set :CFBundleName", APP_NAME],
    ["Set :CFBundleDisplayName", APP_NAME],
    ["Set :CFBundleExecutable", APP_NAME],
    ["Set :CFBundleIdentifier", BUNDLE_ID],
    ["Set :CFBundleIconFile", "Bridge.icns"],
    ["Set :CFBundleShortVersionString", version],
    ["Set :CFBundleVersion", gitHash ? `${version}.${gitHash}` : version],
    // Shown by macOS the first time the microphone is used
    ["Set :NSMicrophoneUsageDescription", "입력창에 말로 적을 때 마이크를 씁니다. 녹음은 마이크 단추를 누른 동안만 합니다."],
  ];
  for (const [cmd, val] of plistSets) {
    spawnSync("/usr/libexec/PlistBuddy", ["-c", `${cmd} ${val}`, plist], { stdio: "ignore" });
  }
  const urlSchemeOps = [
    "Delete :CFBundleURLTypes",
    "Add :CFBundleURLTypes array",
    "Add :CFBundleURLTypes:0 dict",
    `Add :CFBundleURLTypes:0:CFBundleURLName string ${BUNDLE_ID}`,
    "Add :CFBundleURLTypes:0:CFBundleURLSchemes array",
    "Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string bridge",
  ];
  for (const cmd of urlSchemeOps) {
    spawnSync("/usr/libexec/PlistBuddy", ["-c", cmd, plist], { stdio: "ignore" });
  }

  // Sign with stable Apple Development / Developer ID cert when available so macOS TCC Desktop permission persists across updates
  const signer = detectSigningIdentity();
  console.log(`[install-app] Signing Bridge.app (${signer.label})...`);
  const signed = signWithPlan({
    identityId: signer.id,
    appPath: STAGING_APP,
    runCodesign: (codesignArgs) => spawnSync("codesign", codesignArgs, { cwd: ROOT, stdio: "inherit" }).status,
    sleep: sleepMs,
    log: (msg) => console.warn(`[install-app] ${msg}`),
  });
  if (signed.tries > 1) console.log(`[install-app] Signed (${signed.label}) on try ${signed.tries}`);

  // Swap into /Applications/Bridge.app safely with backup
  if (waitMode) {
    await waitUntilBridgeIdle();
  } else {
    assertNoActiveRuns("before-stop");
  }
  stopRunningBridgeApp();
  const backupApp = path.join(os.tmpdir(), `Bridge.app.bak.${Date.now()}`);
  let swap = null;
  try {
    swap = swapLiveDirs({ root: ROOT, nextDir: NEXT_DIR, prevDir: PREV_DIR });
    if (fs.existsSync(TARGET_APP)) {
      fs.renameSync(TARGET_APP, backupApp);
    }
    run("mv", [STAGING_APP, TARGET_APP]);
    if (fs.existsSync(backupApp)) {
      fs.rmSync(backupApp, { recursive: true, force: true });
    }
    swap.commit();
  } catch (err) {
    swap?.rollback();
    if (!fs.existsSync(TARGET_APP) && fs.existsSync(backupApp)) {
      fs.renameSync(backupApp, TARGET_APP);
    }
    // The old version is back in place: do not leave the user without a running app
    if (!noLaunch && fs.existsSync(TARGET_APP)) spawnSync("open", ["-g", TARGET_APP], { stdio: "ignore" });
    throw err;
  }

  // Register with LaunchServices so Spotlight & Finder immediately recognize Bridge.app
  const lsreg = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
  if (fs.existsSync(lsreg)) {
    spawnSync(lsreg, ["-f", TARGET_APP], { stdio: "ignore" });
  }

  installCliUpdater();
  console.log(`[install-app] Installed ${TARGET_APP} (${version}${gitHash ? ` / ${gitHash}` : ""})`);

  if (relaunch || !noLaunch) {
    console.log("[install-app] Launching Bridge.app...");
    spawnSync("open", ["-g", TARGET_APP], { stdio: "ignore" });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
