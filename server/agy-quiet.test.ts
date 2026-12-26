// The server's agy must not open its sign-in, must not be asked every minute when it does not answer, and must leave
// nothing running. The agy here is a script. "slow" does what the real one does when it cannot read its saved sign-in
// in time: open the sign-in page and wait.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { AgyAcpDaemon } from "./adapters/agy.js";
import { runAgyQuiet } from "./agy-quiet.js";
import { fetchAgyLimits, runAgyUsageCommand, UsageLimitsCache, type ProviderLimits } from "./usage-limits.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("agy asked for its usage", { concurrency: false }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-agy-quiet-"));
  const bin = path.join(root, "agy");
  const file = (name: string) => path.join(root, name);
  const read = (name: string) => (fs.existsSync(file(name)) ? fs.readFileSync(file(name), "utf8").trim().split("\n").filter(Boolean) : []);
  const kept = { BRIDGE_REAL_OPEN: process.env.BRIDGE_REAL_OPEN, PATH: process.env.PATH, BRIDGE_DATA_DIR: process.env.BRIDGE_DATA_DIR, AGY_BIN: process.env.AGY_BIN };
  const set = (state: "fine" | "slow") => fs.writeFileSync(file("state"), state);

  before(() => {
    fs.writeFileSync(
      bin,
      `#!/bin/sh
echo "$*" >> "${file("calls")}"
state=$(cat "${file("state")}")
if [ "$1" = acp ]; then
  open https://accounts.google.com/o/oauth2/auth?x=1
  open http://localhost:5173/
  exit 0
fi
if [ $state = fine ]; then
  echo '{"status":"SUCCESS","command":{"data":{"groups":[{"buckets":[{"id":"gemini-5h","remaining_fraction":0.6}]}]}}}'
  exit 0
fi
open https://accounts.google.com/o/oauth2/auth?x=1
trap '' TERM
sh -c 'trap "" TERM; echo $$ >> "${file("pids")}"; while :; do sleep 0.1; done' &
echo $$ >> "${file("pids")}"
wait
while :; do sleep 0.1; done
`,
      { mode: 0o755 }
    );
    // The browser.
    fs.mkdirSync(file("bin"));
    fs.writeFileSync(path.join(root, "bin", "open"), `#!/bin/sh\necho "$*" >> "${file("opened")}"\n`, { mode: 0o755 });
    Object.assign(process.env, { PATH: `${file("bin")}:${process.env.PATH}`, BRIDGE_DATA_DIR: file("data"), AGY_BIN: bin, BRIDGE_REAL_OPEN: path.join(root, "bin", "open") });
  });
  beforeEach(() => {
    for (const name of ["calls", "pids", "opened"]) fs.rmSync(file(name), { force: true });
  });
  after(() => {
    for (const [k, v] of Object.entries(kept)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    for (const pid of read("pids").map(Number)) if (alive(pid)) process.kill(pid, "SIGKILL");
    fs.rmSync(root, { recursive: true, force: true });
  });
  const ask = (timeoutMs: number) => fetchAgyLimits({ runUsage: () => runAgyUsageCommand(bin, timeoutMs) });

  it("ends everything it started when it takes too long, also what does not listen, and opens no sign-in", async () => {
    set("fine");
    assert.equal((await ask(5000)).fiveHour?.remainingPct, 60);
    set("slow");
    const got = await ask(700);
    assert.equal(got.status, "unavailable", "nothing is said about the sign-in");
    const pids = read("pids").map(Number);
    assert.equal(pids.length, 2);
    for (let i = 0; i < 100 && pids.some(alive); i++) await sleep(50);
    assert.deepEqual(pids.map(alive), [false, false]);
    assert.deepEqual(read("opened"), []);
    // The same agy with the PATH as it is does open it: the check above can fail.
    const { spawn } = await import("node:child_process");
    const plain = spawn(bin, ["-p", "/usage"], { detached: true, stdio: "ignore" });
    for (let i = 0; i < 100 && (read("opened").length === 0 || read("pids").length < 4); i++) await sleep(50);
    process.kill(-plain.pid!, "SIGKILL");
    assert.equal(read("opened").length, 1);
    await assert.rejects(runAgyQuiet(bin, ["-p", "x"], 200), /시간 초과/);
  });

  it("keeps the sign-in shut for sessions too, where an agent may still open other pages", async () => {
    class Daemon extends AgyAcpDaemon {
      start = () => this.ensureStarted();
    }
    new Daemon().start().catch(() => {});
    for (let i = 0; i < 100 && read("opened").length === 0; i++) await sleep(50);
    await sleep(100);
    assert.deepEqual(read("opened"), ["http://localhost:5173/"]);
  });

  it("is asked again sooner when Neon did some work", async () => {
    const { createApp } = await import("./index.js");
    const b = createApp(file("t.sqlite"), null, 4173);
    const get = async () => (await (await b.app.request("/api/usage/limits?provider=agy", { headers: { Host: "127.0.0.1:4173" } })).json()) as { agy: ProviderLimits };
    process.env.AGY_BIN = "/usr/bin/false";
    assert.equal((await get()).agy.status, "unavailable");
    process.env.AGY_BIN = bin;
    set("fine");
    b.orchestrator.onProviderWorked("claude");
    assert.equal((await get()).agy.status, "unavailable", "another provider says nothing about it");
    b.orchestrator.onProviderWorked("agy");
    assert.equal((await get()).agy.status, "ok");
    b.db.close();
  });
});

describe("limits of two providers", () => {
  const ok = (left: number): ProviderLimits => ({ status: "ok", fiveHour: { remainingPct: left, resetsAt: null }, weekly: null, fetchedAt: "t" });

  it("shows Claude's without waiting for an agy that hangs", async () => {
    let release = (_: ProviderLimits) => {};
    const cache = new UsageLimitsCache({ claude: async () => ok(70), agy: () => new Promise((r) => (release = r)) });
    const from = Date.now();
    const got = await cache.get();
    assert.ok(Date.now() - from < 2000);
    assert.deepEqual([got.claude.fiveHour?.remainingPct, got.agy.status], [70, "unavailable"]);
    release(ok(40));
    await sleep(10);
    assert.equal(cache.peek()?.agy.fiveHour?.remainingPct, 40, "and the late answer counts");
  });

  it("asks an agy that does not answer less and less often, and shows its last numbers meanwhile", async () => {
    const MIN = 60_000;
    let now = 0;
    let works = true;
    const asked: number[] = [];
    const weekly = { remainingPct: 30, resetsAt: new Date(3 * 24 * 60 * MIN).toISOString() };
    const cache = new UsageLimitsCache({
      claude: async () => ok(1),
      agy: async () => {
        asked.push(now / MIN);
        return works ? { ...ok(40), fiveHour: { remainingPct: 40, resetsAt: new Date(60 * MIN).toISOString() }, weekly } : { status: "unavailable", fiveHour: null, weekly: null, fetchedAt: "t" };
      },
      nowMs: () => now,
    });
    await cache.one("agy");
    works = false;
    const seen = new Map<number, ProviderLimits>();
    for (let m = 1; m <= 360; m++) {
      now = m * MIN;
      seen.set(m, await cache.one("agy"));
    }
    assert.deepEqual(asked.slice(0, 10), [0, 2, 3, 5, 9, 17, 33, 63, 93, 123]);
    assert.deepEqual([seen.get(50)?.fiveHour?.remainingPct, seen.get(50)?.weekly?.remainingPct], [40, 30]);
    assert.deepEqual([seen.get(61)?.fiveHour, seen.get(61)?.weekly?.remainingPct], [null, 30], "that window has started anew");
    assert.equal(seen.get(301)?.status, "unavailable", "not for ever");
    const before = asked.length;
    await cache.fresh("agy");
    assert.equal(asked.length, before, "Bridge itself keeps to the pause");
    await cache.one("agy", true);
    assert.equal(asked.length, before + 1, "the user does not have to");
    works = true;
    cache.worked("agy");
    assert.equal((await cache.one("agy")).status, "ok");
  });
});
