#!/usr/bin/env node
// Update or restart of a server that launchd keeps running, by its own user and without sudo: the new version is built
// next to the running one, takes its place when nothing runs, and launchd starts it again. See docs/remote.md.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { swapLiveDirs } from "../dist-swap.mjs";

const ROOT = fs.realpathSync.native(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."));
const [mode, ...args] = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1]);
const force = args.includes("--force");
if (!["update", "restart"].includes(mode) || !args.includes("--port") || !Number.isInteger(port)) {
  console.error("usage: update.mjs update|restart --port <port> [--force] [--no-pull]");
  process.exit(1);
}

const say = (msg) => console.log(`[bridge] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, a, env = {}) => {
  const res = spawnSync(cmd, a, { cwd: ROOT, stdio: "inherit", env: { ...process.env, ...env } });
  if (res.status !== 0) throw new Error(`${cmd} ${a.join(" ")} 명령이 실패했습니다(${res.status ?? res.signal}).`);
};
const git = (...a) => execFileSync("git", a, { cwd: ROOT, encoding: "utf8" }).trim();

async function health() {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(3000) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/** The server's process, once it is sure to be this folder's: the number comes from whoever answers on the port. */
function ownServer(h) {
  if (!h?.supervised || !Number.isInteger(h.pid) || h.pid <= 1) return null;
  const row = spawnSync("/bin/ps", ["-p", String(h.pid), "-o", "uid=,command="], { encoding: "utf8" }).stdout.trim();
  if (row.split(/\s+/)[0] !== String(process.getuid()) || !row.includes("dist-server/index.mjs")) return null;
  const cwd = spawnSync("/usr/sbin/lsof", ["-a", "-p", String(h.pid), "-d", "cwd", "-Fn"], { encoding: "utf8" }).stdout;
  return cwd.split("\n").includes(`n${ROOT}`) ? h.pid : null;
}

/** What a restart would cut off. A count that is missing counts as something. */
const busyWith = (h) => (h.activeRuns ?? 1) + (h.activeBackgroundTasks ?? 1) + (h.compactingThreadIds?.length ?? 1) + (h.waitingApprovalIds?.length ?? 1);

async function whenIdle() {
  let told = false;
  let asked = 0;
  for (let silent = 0; ; ) {
    const h = await health();
    if (h && (force || busyWith(h) === 0)) return h;
    // Sessions stop between two tools and go on in the new server. An earlier version would end on this signal.
    if (h?.canPause && !h.pausing && h.activeRuns > 0 && args.includes("--pause") && Date.now() - asked > 20 * 60_000 && ownServer(h)) {
      asked = Date.now();
      try {
        process.kill(h.pid, "SIGUSR2");
        say("도는 세션이 하던 명령까지만 마치고 멈춥니다. 다시 시작한 뒤 이어 갑니다.");
      } catch {
        // it just ended
      }
    }
    silent = h ? 0 : silent + 1;
    if (silent >= 6) throw new Error(`포트 ${port}의 서버가 답하지 않습니다. 로그를 확인해 주세요.`);
    if (h && !told) say("도는 작업이 끝나기를 기다립니다. 그만두려면 Ctrl+C를 누릅니다.");
    told ||= Boolean(h);
    await sleep(5000);
  }
}

/** launchd starts the server again as soon as it ends. */
async function restart(h) {
  const pid = ownServer(h);
  if (!pid) throw new Error("그 사이 다른 서버로 바뀌어 다시 시작하지 않았습니다.");
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 90; i++) {
    await sleep(1000);
    const now = await health();
    if (now && now.pid !== pid) return;
  }
  throw new Error("다시 시작한 서버가 90초 안에 답하지 않았습니다.");
}

async function update() {
  const before = git("rev-parse", "HEAD");
  if (!args.includes("--no-pull")) {
    if (git("status", "--porcelain", "--untracked-files=no")) throw new Error("저장소에 고친 파일이 있어 새 버전을 받지 않았습니다.");
    run("git", ["pull", "--ff-only"]);
  }
  const after = git("rev-parse", "HEAD");
  // The running server loads some packages late, so they are replaced only when nothing runs.
  if (before !== after && git("diff", "--name-only", before, after, "--", "package-lock.json")) {
    await whenIdle();
    run("npm", ["ci"]);
  }
  const nextDir = path.join(ROOT, ".build/next");
  const prevDir = path.join(ROOT, ".build/prev");
  fs.rmSync(nextDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(nextDir, "dist-server"), { recursive: true });
  run("npm", ["run", "build"], { BRIDGE_DIST_DIR: path.join(nextDir, "dist"), BRIDGE_DIST_SERVER_DIR: path.join(nextDir, "dist-server") });

  const h = await whenIdle();
  const swap = swapLiveDirs({ root: ROOT, nextDir, prevDir });
  try {
    await restart(h);
  } catch (err) {
    // launchd goes on trying, so the old version comes up by itself once it is back in place.
    swap.rollback();
    say("새 버전이 뜨지 않아 앞 버전을 제자리에 돌려놓았습니다.");
    throw err;
  }
  swap.commit();
  say(before === after ? "다시 빌드해 시작했습니다." : `업데이트했습니다: ${before.slice(0, 7)} -> ${after.slice(0, 7)}`);
}

try {
  if (!ownServer(await health())) throw new Error("이 폴더에서 도는 상시 서버를 찾지 못했습니다.");
  if (mode === "update") await update();
  else {
    await restart(await whenIdle());
    say("다시 시작했습니다.");
  }
} catch (err) {
  console.error(`[bridge] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
