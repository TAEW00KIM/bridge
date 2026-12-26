import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const liveDir = path.join(root, "dist-server");
// install-app.mjs builds into a staging folder so the running server keeps using its own files
const outDir = process.env.BRIDGE_DIST_SERVER_DIR ? path.resolve(root, process.env.BRIDGE_DIST_SERVER_DIR) : liveDir;

let commit = "";
try {
  commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
} catch {
  // not a git checkout
}

await Promise.all([
  build({
    entryPoints: [path.join(root, "server/index.ts")],
    outfile: path.join(outDir, "index.mjs"),
    define: { "process.env.BRIDGE_BUILD_COMMIT": JSON.stringify(commit) },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    packages: "external",
    sourcemap: false,
    logLevel: "info",
  }),
  build({
    entryPoints: [path.join(root, "server/mcp-bridge.ts")],
    outfile: path.join(outDir, "mcp-bridge.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    packages: "external",
    sourcemap: false,
    logLevel: "info",
  }),
]);

// Compile native macOS Computer Use helper incrementally when on macOS (optional if swiftc is unavailable)
if (process.platform === "darwin") {
  const swiftSrc = path.join(root, "scripts/mac-gui.swift");
  const binOut = path.join(outDir, "mac-gui");
  const liveBin = path.join(liveDir, "mac-gui");
  if (outDir !== liveDir && fs.existsSync(liveBin)) {
    // Keep the same binary (and timestamp) when the source did not change, so its macOS permissions stay valid
    fs.copyFileSync(liveBin, binOut);
    const { atime, mtime, mode } = fs.statSync(liveBin);
    fs.chmodSync(binOut, mode);
    fs.utimesSync(binOut, atime, mtime);
  }
  if (fs.existsSync(swiftSrc)) {
    const needsBuild =
      !fs.existsSync(binOut) ||
      fs.statSync(swiftSrc).mtimeMs > fs.statSync(binOut).mtimeMs;
    if (needsBuild) {
      try {
        execFileSync(
          "swiftc",
          ["-O", "-framework", "AppKit", "-framework", "ApplicationServices", swiftSrc, "-o", binOut],
          { stdio: "inherit" }
        );
        console.log(`  dist-server/mac-gui  (compiled)`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`  [warn] Skipping optional macOS Computer Use helper (swiftc unavailable or failed): ${msg}`);
      }
    }
  }
}
