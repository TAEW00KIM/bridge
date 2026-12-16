#!/usr/bin/env node
/**
 * Build a standalone, distributable macOS Bridge.app + DMG installer,
 * with inside-out Hardened Runtime signing and optional Apple Notarization.
 *
 * Usage:
 *   node scripts/build-dmg.mjs                  # Signed with Developer ID (or ad-hoc if --ad-hoc)
 *   node scripts/build-dmg.mjs --ad-hoc         # Local standalone packaging smoke test (no Developer ID)
 *   node scripts/build-dmg.mjs --notarize       # Full Developer ID sign + Apple notarytool + staple + spctl verify
 *
 * Notarization env vars (when --notarize is passed):
 *   Option A (Keychain profile): BRIDGE_NOTARY_PROFILE=<profile-name>
 *   Option B (ASC API key):      BRIDGE_NOTARY_KEY=/path/to/AuthKey_XXX.p8
 *                                BRIDGE_NOTARY_KEY_ID=<key-id>
 *                                BRIDGE_NOTARY_ISSUER=<issuer-uuid>
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

const args = new Set(process.argv.slice(2));
const doNotarize = args.has("--notarize");
const allowAdHoc = args.has("--ad-hoc");
const skipBuild = args.has("--skip-build");

if (process.platform !== "darwin") {
  console.error("[build-dmg] macOS only.");
  process.exit(1);
}

const APP_NAME = "Bridge";
const BUNDLE_ID = process.env.BRIDGE_BUNDLE_ID || "dev.kimtaewoo.bridge";
const ELECTRON_SRC = path.join(ROOT, "node_modules/electron/dist/Electron.app");
const ICON_PATH = path.join(ROOT, "electron/Bridge.icns");
const ENTITLEMENTS = path.join(ROOT, "electron/entitlements.mac.plist");
const STAGE_ROOT = path.join(ROOT, ".build/dmg-stage");
const DMG_CONTENT = path.join(STAGE_ROOT, "dmg-root");
const STAGING_APP = path.join(DMG_CONTENT, `${APP_NAME}.app`);
const RELEASE_DIR = path.join(ROOT, "release");

function run(cmd, cmdArgs, opts = {}) {
  const res = spawnSync(cmd, cmdArgs, { cwd: ROOT, stdio: "inherit", ...opts });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${cmdArgs.join(" ")}`);
  }
}

function capture(cmd, cmdArgs) {
  try {
    return execFileSync(cmd, cmdArgs, { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

function findDeveloperIdIdentity() {
  if (process.env.BRIDGE_CODESIGN_IDENTITY) {
    return { id: process.env.BRIDGE_CODESIGN_IDENTITY, label: process.env.BRIDGE_CODESIGN_IDENTITY, isDevId: true };
  }
  const out = capture("security", ["find-identity", "-v", "-p", "codesigning"]);
  for (const line of out.split(/\r?\n/)) {
    if (!/Developer ID Application:/.test(line)) continue;
    const m = line.match(/\b([0-9A-F]{40})\b\s+"([^"]+)"/);
    if (m) return { id: m[1], label: m[2], isDevId: true };
  }
  return null;
}

function listFilesByPredicate(rootDir, predicate) {
  const found = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (predicate(full, ent)) found.push(full);
      if (ent.isDirectory()) walk(full);
    }
  };
  if (fs.existsSync(rootDir)) walk(rootDir);
  return found;
}

function codesignTarget(targetPath, identity, hardened) {
  const signArgs = ["--force", "--sign", identity];
  if (hardened) {
    signArgs.push("--options", "runtime", "--timestamp", "--entitlements", ENTITLEMENTS);
  }
  signArgs.push(targetPath);
  run("codesign", signArgs);
}

function signAppInsideOut(appPath, signer) {
  const hardened = signer.isDevId;
  console.log(`[build-dmg] Signing ${path.basename(appPath)} inside-out (${signer.label}, hardened=${hardened})...`);

  // 1. Optional native mac-gui helper inside bundled resources
  const macGui = path.join(appPath, "Contents/Resources/app/dist-server/mac-gui");
  if (fs.existsSync(macGui)) {
    codesignTarget(macGui, signer.id, hardened);
  }

  // 2. Sign nested dylibs / .so / Mach-O helpers inside Frameworks (deepest first)
  const frameworksDir = path.join(appPath, "Contents/Frameworks");
  const nestedLibs = listFilesByPredicate(frameworksDir, (full, ent) => {
    if (!ent.isFile()) return false;
    if (full.endsWith(".dylib") || full.endsWith(".so") || full.endsWith(".node")) return true;
    const base = path.basename(full);
    if (base === "ShipIt" || base === "chrome_crashpad_handler" || base === "app_shim_loader") return true;
    return false;
  }).sort((a, b) => b.length - a.length);
  for (const lib of nestedLibs) {
    codesignTarget(lib, signer.id, hardened);
  }

  // 3. Sign helper .app bundles and .framework bundles (deepest first)
  const nestedBundles = listFilesByPredicate(frameworksDir, (full, ent) => {
    if (!ent.isDirectory()) return false;
    return full.endsWith(".app") || full.endsWith(".framework");
  }).sort((a, b) => b.length - a.length);
  for (const bundle of nestedBundles) {
    codesignTarget(bundle, signer.id, hardened);
  }

  // 4. Sign the main .app bundle last
  codesignTarget(appPath, signer.id, hardened);

  // 5. Strict signature verification
  run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath]);
}

function buildNotaryAuthArgs() {
  const profile = process.env.BRIDGE_NOTARY_PROFILE?.trim();
  if (profile) {
    return ["--keychain-profile", profile];
  }
  const keyPath = process.env.BRIDGE_NOTARY_KEY?.trim();
  const keyId = process.env.BRIDGE_NOTARY_KEY_ID?.trim();
  const issuer = process.env.BRIDGE_NOTARY_ISSUER?.trim();
  if (keyPath && keyId && issuer) {
    if (!fs.existsSync(keyPath)) {
      throw new Error(`Notary API key file not found: ${keyPath}`);
    }
    return ["--key", keyPath, "--key-id", keyId, "--issuer", issuer];
  }
  throw new Error(
    "Notarization credentials required. Set BRIDGE_NOTARY_PROFILE or (BRIDGE_NOTARY_KEY + BRIDGE_NOTARY_KEY_ID + BRIDGE_NOTARY_ISSUER)."
  );
}

function copyRuntimeModules(destAppDir) {
  const destNm = path.join(destAppDir, "node_modules");
  fs.mkdirSync(path.join(destNm, "@hono"), { recursive: true });
  const required = [
    ["hono", "hono"],
    ["@hono/node-server", "@hono/node-server"],
  ];
  for (const [srcRel, dstRel] of required) {
    const src = path.join(ROOT, "node_modules", srcRel);
    const dst = path.join(destNm, dstRel);
    if (!fs.existsSync(src)) {
      throw new Error(`Missing runtime dependency: ${src}. Run npm install first.`);
    }
    run("cp", ["-R", src, dst]);
  }
}

function main() {
  if (!fs.existsSync(ELECTRON_SRC)) {
    throw new Error(`Electron.app not found at ${ELECTRON_SRC}. Run npm install first.`);
  }
  if (!fs.existsSync(ENTITLEMENTS)) {
    throw new Error(`Entitlements plist missing: ${ENTITLEMENTS}`);
  }

  const devIdSigner = findDeveloperIdIdentity();
  if (doNotarize && !devIdSigner) {
    throw new Error(
      "Developer ID Application certificate not found in Keychain.\n" +
        "Open Xcode -> Settings -> Accounts -> Manage Certificates -> '+' -> 'Developer ID Application', then re-run."
    );
  }
  const signer = devIdSigner ?? (allowAdHoc ? { id: "-", label: "ad-hoc", isDevId: false } : null);
  if (!signer) {
    throw new Error(
      "Developer ID Application certificate not found. Pass --ad-hoc for a local un-notarized test build, or install a Developer ID Application certificate."
    );
  }

  if (!skipBuild) {
    console.log("[build-dmg] Building web and server bundles...");
    run("npm", ["run", "typecheck"]);
    run("npm", ["run", "build"]);
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const version = pkg.version || "0.1.0";
  const gitHash = capture("git", ["rev-parse", "--short", "HEAD"]);
  const arch = process.arch === "arm64" ? "arm64" : process.arch;

  console.log(`[build-dmg] Assembling standalone ${APP_NAME}.app v${version} (${arch})...`);
  fs.rmSync(STAGE_ROOT, { recursive: true, force: true });
  fs.mkdirSync(DMG_CONTENT, { recursive: true });
  fs.mkdirSync(RELEASE_DIR, { recursive: true });

  // Copy Electron.app and rebrand executable + icon
  run("cp", ["-R", ELECTRON_SRC, STAGING_APP]);
  const oldExec = path.join(STAGING_APP, "Contents/MacOS/Electron");
  const newExec = path.join(STAGING_APP, "Contents/MacOS", APP_NAME);
  if (fs.existsSync(oldExec)) fs.renameSync(oldExec, newExec);

  const resourcesDir = path.join(STAGING_APP, "Contents/Resources");
  if (fs.existsSync(ICON_PATH)) {
    fs.copyFileSync(ICON_PATH, path.join(resourcesDir, "Bridge.icns"));
  }
  const defaultAsar = path.join(resourcesDir, "default_app.asar");
  if (fs.existsSync(defaultAsar)) fs.rmSync(defaultAsar, { force: true });

  // Assemble standalone app resources inside Contents/Resources/app/
  const appDir = path.join(resourcesDir, "app");
  fs.mkdirSync(appDir, { recursive: true });
  fs.copyFileSync(path.join(ROOT, "electron/main.cjs"), path.join(appDir, "main.cjs"));
  fs.copyFileSync(path.join(ROOT, "electron/preload.cjs"), path.join(appDir, "preload.cjs"));
  run("cp", ["-R", path.join(ROOT, "dist"), path.join(appDir, "dist")]);
  run("cp", ["-R", path.join(ROOT, "dist-server"), path.join(appDir, "dist-server")]);
  copyRuntimeModules(appDir);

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
  // Zero hardcoded local paths in standalone config
  fs.writeFileSync(
    path.join(appDir, "app-config.json"),
    JSON.stringify(
      {
        standalone: true,
        version,
        gitHash,
        builtAt: new Date().toISOString(),
      },
      null,
      2
    )
  );

  // Update Info.plist
  const plist = path.join(STAGING_APP, "Contents/Info.plist");
  const plistOps = [
    ["Set :CFBundleName", APP_NAME],
    ["Set :CFBundleDisplayName", APP_NAME],
    ["Set :CFBundleExecutable", APP_NAME],
    ["Set :CFBundleIdentifier", BUNDLE_ID],
    ["Set :CFBundleIconFile", "Bridge.icns"],
    ["Set :CFBundleShortVersionString", version],
    ["Set :CFBundleVersion", gitHash ? `${version}.${gitHash}` : version],
    ["Set :LSMinimumSystemVersion", "13.0"],
  ];
  for (const [cmd, val] of plistOps) {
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

  // Sign standalone Bridge.app inside-out
  signAppInsideOut(STAGING_APP, signer);

  // Add /Applications symlink for drag-to-install DMG layout
  fs.symlinkSync("/Applications", path.join(DMG_CONTENT, "Applications"));

  // Create compressed read-only DMG
  const dmgName = `${APP_NAME}-${version}-${arch}.dmg`;
  const dmgPath = path.join(RELEASE_DIR, dmgName);
  fs.rmSync(dmgPath, { force: true });
  console.log(`[build-dmg] Creating ${dmgPath}...`);
  run("hdiutil", [
    "create",
    "-volname",
    APP_NAME,
    "-srcfolder",
    DMG_CONTENT,
    "-ov",
    "-format",
    "UDZO",
    dmgPath,
  ]);

  if (signer.isDevId) {
    console.log(`[build-dmg] Signing DMG with ${signer.label}...`);
    run("codesign", ["--force", "--timestamp", "--sign", signer.id, dmgPath]);
  }

  if (doNotarize) {
    const authArgs = buildNotaryAuthArgs();
    console.log(`[build-dmg] Submitting ${dmgName} to Apple Notary Service (this may take 1-5 min)...`);
    run("xcrun", ["notarytool", "submit", dmgPath, ...authArgs, "--wait"]);
    console.log("[build-dmg] Stapling notarization ticket to DMG...");
    run("xcrun", ["stapler", "staple", dmgPath]);
    run("xcrun", ["stapler", "validate", dmgPath]);
    console.log("[build-dmg] Verifying Gatekeeper acceptance...");
    run("spctl", ["-a", "-t", "open", "--context", "context:primary-signature", "-v", dmgPath]);
  }

  const sizeMB = (fs.statSync(dmgPath).size / (1024 * 1024)).toFixed(1);
  console.log(`[build-dmg] Done: ${dmgPath} (${sizeMB} MB, signed=${signer.label}, notarized=${doNotarize})`);
}

main();
