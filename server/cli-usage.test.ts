import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  emptyCliVersionState,
  parseCliVersion,
  parseCliVersionState,
  runCliUpdateCheck,
  type CliVersionState,
} from "./cli-updates.js";
import {
  UsageLimitsCache,
  fetchAgyLimits,
  fetchClaudeLimits,
  parseAgyUsageJson,
  parseClaudeOauthUsage,
  type ProviderLimits,
} from "./usage-limits.js";
import {
  AGY_AUTO_COMPACT_ENV,
  AgyAcpDaemon,
  buildAgyDaemonEnv,
  getAgyAutoCompactOverride,
  normalizeAgyAutoCompactValue,
  setAgyAutoCompactOverride,
} from "./adapters/agy.js";
import type { AdapterRunOptions, AdapterRunResult } from "./types.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-cli-usage-"));
after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("CLI update tracking", () => {
  it("parses versions", () => {
    assert.equal(parseCliVersion("2.1.346 (Claude Code)"), "2.1.346");
    assert.equal(parseCliVersion("1.5.29\n"), "1.5.29");
    assert.equal(parseCliVersion("no version"), null);
    assert.deepEqual(parseCliVersionState("not json"), emptyCliVersionState());
  });

  it("runs claude update, detects version changes, swaps workers, and records events", async () => {
    let claudeVersion = "2.1.336";
    let agyVersion = "1.5.28";
    const calls: string[] = [];
    let saved: CliVersionState = emptyCliVersionState();
    const claudeChanges: string[] = [];
    const agyChanges: string[] = [];
    const deps = {
      exec: async (bin: string, args: string[]) => {
        calls.push(`${bin} ${args.join(" ")}`);
        if (bin === "claude" && args[0] === "update") {
          claudeVersion = "2.1.346";
          return { stdout: "Updated", stderr: "" };
        }
        if (bin === "claude") return { stdout: `${claudeVersion} (Claude Code)`, stderr: "" };
        return { stdout: `${agyVersion}\n`, stderr: "" };
      },
      claudeBin: "claude",
      agyBin: "agy",
      runClaudeUpdate: true,
      load: () => parseCliVersionState(JSON.stringify(saved)),
      save: (s: CliVersionState) => {
        saved = s;
      },
      onClaudeChanged: (from: string | null, to: string) => {
        claudeChanges.push(`${from}->${to}`);
        return "유휴 워커 1개 교체";
      },
      onAgyChanged: (from: string | null, to: string) => {
        agyChanges.push(`${from}->${to}`);
        return "ACP 데몬 재기동";
      },
      now: () => new Date("2026-12-12T03:00:00Z"),
    };

    const first = await runCliUpdateCheck(deps);
    assert.deepEqual(calls.slice(0, 3), ["claude --version", "claude update", "claude --version"]);
    assert.deepEqual(claudeChanges, ["2.1.336->2.1.346"], "update during the check counts as a change");
    assert.deepEqual(agyChanges, [], "first agy observation is only recorded");
    assert.equal(first.state.claude.version, "2.1.346");
    assert.equal(first.state.agy.version, "1.5.28");
    assert.equal(first.state.events.length, 1);
    assert.equal(first.state.events[0].workers, "유휴 워커 1개 교체");

    agyVersion = "1.5.29"; // agy self-updated between checks
    const second = await runCliUpdateCheck(deps);
    assert.deepEqual(claudeChanges, ["2.1.336->2.1.346"], "no further claude change");
    assert.deepEqual(agyChanges, ["1.5.28->1.5.29"]);
    assert.equal(second.state.events.length, 2);
    assert.equal(second.state.lastError, null);
  });

  it("records update failures without throwing", async () => {
    let saved = emptyCliVersionState();
    const out = await runCliUpdateCheck({
      exec: async (_bin, args) => {
        if (args[0] === "update") throw new Error("network down\nstack");
        return { stdout: "2.1.346", stderr: "" };
      },
      claudeBin: "claude",
      agyBin: "agy",
      runClaudeUpdate: true,
      load: () => saved,
      save: (s) => {
        saved = s;
      },
      onClaudeChanged: () => "",
      onAgyChanged: () => "",
    });
    assert.match(out.state.lastError || "", /claude update 실패: network down/);
    assert.equal(out.changed.length, 0);
  });
});

describe("Usage limits", () => {
  const claudeSample = {
    five_hour: null,
    seven_day: { utilization: 9, utilization_precise: 8.3, resets_at: "2026-12-17T10:00:00+00:00" },
    limits: [{ kind: "weekly_all", group: "weekly", percent: 9, percent_precise: 8.3, resets_at: "2026-12-17T10:00:00+00:00" }],
  };
  const agySample = {
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", remaining_fraction: 0.186, reset_time: "2026-12-15T06:53:49Z" },
              { id: "gemini-5h", remaining_fraction: 0.98, reset_time: "2026-12-12T06:20:00Z" },
            ],
          },
          { name: "Claude and GPT models", buckets: [{ id: "3p-5h", remaining_fraction: 1 }] },
        ],
      },
    },
  };

  it("converts Claude utilization (used) into remaining and keeps an empty 5h window as null", () => {
    const r = parseClaudeOauthUsage(claudeSample);
    assert.equal(r.fiveHour, null);
    assert.equal(r.weekly?.remainingPct, 91.7);
    const withFive = parseClaudeOauthUsage({ ...claudeSample, five_hour: { utilization: 40, resets_at: "x" } });
    assert.equal(withFive.fiveHour?.remainingPct, 60);
  });

  it("reads gemini-5h and gemini-weekly buckets from agy /usage JSON", () => {
    const r = parseAgyUsageJson(agySample);
    assert.equal(r.fiveHour?.remainingPct, 98);
    assert.equal(r.weekly?.remainingPct, 18.6);
    assert.equal(r.weekly?.resetsAt, "2026-12-15T06:53:49Z");
  });

  it("shows login required on 401 without leaking the token", async () => {
    const secret = "sk-ant-oat-SECRET-TOKEN";
    let sentAuth = "";
    const res401 = await fetchClaudeLimits({
      readAccessToken: async () => secret,
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        sentAuth = String((init?.headers as Record<string, string>).Authorization);
        return new Response("{}", { status: 401 });
      }) as typeof fetch,
    });
    assert.equal(sentAuth, `Bearer ${secret}`);
    assert.equal(res401.status, "login_required");
    assert.ok(!JSON.stringify(res401).includes(secret));

    const noToken = await fetchClaudeLimits({ readAccessToken: async () => null, fetchImpl: fetch });
    assert.equal(noToken.status, "login_required");

    const ok = await fetchClaudeLimits({
      readAccessToken: async () => secret,
      fetchImpl: (async () => new Response(JSON.stringify(claudeSample), { status: 200 })) as unknown as typeof fetch,
    });
    assert.equal(ok.status, "ok");
    assert.ok(!JSON.stringify(ok).includes(secret));

    const failing = await fetchClaudeLimits({
      readAccessToken: async () => secret,
      fetchImpl: (async () => {
        throw new Error(`boom ${secret}`);
      }) as unknown as typeof fetch,
    });
    assert.equal(failing.status, "unavailable");
    assert.ok(!JSON.stringify(failing).includes(secret), "error text from fetch must not echo the token");
  });

  it("handles agy output with a leading log line and error status", async () => {
    const ok = await fetchAgyLimits({ runUsage: async () => `warn: something\n${JSON.stringify(agySample)}` });
    assert.equal(ok.status, "ok");
    assert.equal(ok.fiveHour?.remainingPct, 98);
    const bad = await fetchAgyLimits({ runUsage: async () => JSON.stringify({ status: "ERROR", error: "Please sign in" }) });
    assert.equal(bad.status, "login_required");
  });

  it("caches successes and failures separately and dedupes concurrent fetches", async () => {
    let now = 0;
    let claudeCalls = 0;
    let agyCalls = 0;
    const okVal = (): ProviderLimits => ({ status: "ok", fiveHour: null, weekly: null, fetchedAt: "t" });
    const cache = new UsageLimitsCache({
      claude: async () => {
        claudeCalls += 1;
        return okVal();
      },
      agy: async () => {
        agyCalls += 1;
        return { status: "unavailable", fiveHour: null, weekly: null, fetchedAt: "t" };
      },
      okTtlMs: 120_000,
      failTtlMs: 60_000,
      nowMs: () => now,
    });
    await Promise.all([cache.get(), cache.get()]);
    assert.equal(claudeCalls, 1);
    assert.equal(agyCalls, 1);
    now = 61_000;
    await cache.get();
    assert.equal(claudeCalls, 1, "success still cached");
    assert.equal(agyCalls, 2, "failure expired after 1 min");
    await cache.get(true);
    assert.equal(claudeCalls, 2, "refresh=1 bypasses the cache");
  });
});

describe("AGY auto-compaction threshold", () => {
  it("normalizes the forms AGY_CLI_AUTO_COMPACT_OVERRIDE accepts", () => {
    assert.equal(normalizeAgyAutoCompactValue("524288"), "524288");
    assert.equal(normalizeAgyAutoCompactValue(524288), "524288");
    assert.equal(normalizeAgyAutoCompactValue("512k"), "512K");
    assert.equal(normalizeAgyAutoCompactValue("0.5M"), "0.5M");
    assert.equal(normalizeAgyAutoCompactValue("50%"), "50%");
    assert.equal(normalizeAgyAutoCompactValue("524,288"), "524288");
    assert.equal(normalizeAgyAutoCompactValue("abc"), null);
    assert.equal(normalizeAgyAutoCompactValue("5%"), null);
    assert.equal(normalizeAgyAutoCompactValue("1000"), null);
    assert.equal(normalizeAgyAutoCompactValue(""), null);
  });

  it("passes 524288 to the ACP daemon env by default and can be turned off", () => {
    assert.equal(getAgyAutoCompactOverride(), "524288");
    assert.equal(buildAgyDaemonEnv({})[AGY_AUTO_COMPACT_ENV], "524288");
    setAgyAutoCompactOverride("600K");
    assert.equal(buildAgyDaemonEnv({})[AGY_AUTO_COMPACT_ENV], "600K");
    setAgyAutoCompactOverride(null);
    assert.equal(buildAgyDaemonEnv({ [AGY_AUTO_COMPACT_ENV]: "70%" })[AGY_AUTO_COMPACT_ENV], "70%", "off keeps the user's own env");
    assert.equal(AGY_AUTO_COMPACT_ENV in buildAgyDaemonEnv({}), false);
    assert.throws(() => setAgyAutoCompactOverride("abc"));
    setAgyAutoCompactOverride("524288");
  });

  it("recycles the ACP process only when idle and defers while a turn runs", async () => {
    class FakeDaemon extends AgyAcpDaemon {
      release: (() => void) | null = null;
      protected override async runTurnInner(opts: AdapterRunOptions): Promise<AdapterRunResult> {
        await new Promise<void>((r) => {
          this.release = r;
        });
        return { sessionId: opts.sessionId ?? null, response: "ok", thinkingText: "", toolEvents: [], usage: {}, isError: false, aborted: false };
      }
      attach() {
        const child = spawn("sleep", ["30"], { stdio: ["pipe", "pipe", "pipe"], detached: true });
        (this as unknown as { child: unknown }).child = child;
        return child;
      }
    }
    const d = new FakeDaemon();
    assert.equal(d.requestRecycle(), "not_running");

    const idleChild = d.attach();
    assert.equal(d.requestRecycle(), "recycled");
    assert.equal(d.isProcessRunning(), false);
    await new Promise((r) => idleChild.once("exit", r));

    const busyChild = d.attach();
    const turn = d.runTurn({ cwd: tmpRoot, prompt: "x", model: "m", role: "primary", sessionId: "s1" } as AdapterRunOptions);
    await new Promise((r) => setImmediate(r));
    assert.equal(d.requestRecycle(), "deferred");
    assert.equal(d.isProcessRunning(), true, "running turn is not interrupted");
    d.release?.();
    const res = await turn;
    assert.equal(res.response, "ok");
    assert.equal(d.isProcessRunning(), false, "recycled after the turn ended");
    await new Promise((r) => busyChild.once("exit", r));
  });
});

describe("Claude warm worker replacement after a binary update (fake claude CLI)", () => {
  it("replaces idle workers now and busy workers after their turn", async () => {
    const fakeBin = path.join(tmpRoot, "fake-claude-slow.mjs");
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.type !== "user") return;
  const text = JSON.stringify(msg.message?.content || "");
  const delay = text.includes("slow") ? 400 : 0;
  setTimeout(() => {
    const sid = "sid-" + process.pid;
    process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sid }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", session_id: sid, result: "ok", is_error: false }) + "\\n");
  }, delay);
});
`
    );
    fs.chmodSync(fakeBin, 0o755);
    process.env.CLAUDE_BIN = fakeBin;
    // keep ensureBridgeMcpConfig away from <cwd>/.data once dist-server exists
    process.env.BRIDGE_DATA_DIR = path.join(tmpRoot, "data");
    const { runClaudeAdapter, markClaudeBinaryUpdated, getClaudeWorkerGenerationSummary } = await import(
      "./adapters/claude.js"
    );
    try {
      const base = { cwd: tmpRoot, model: "sonnet", role: "primary" as const, claudePermMode: "auto" as const };
      const r1 = await runClaudeAdapter({ ...base, prompt: "fast", threadId: "t-idle" });
      assert.equal(r1.isError, false);
      assert.equal(getClaudeWorkerGenerationSummary().total, 1);

      const idle = markClaudeBinaryUpdated();
      assert.deepEqual(idle, { recycled: 1, deferred: 0 });
      assert.equal(getClaudeWorkerGenerationSummary().total, 0);

      const slow = runClaudeAdapter({ ...base, prompt: "slow", threadId: "t-busy" });
      await new Promise((r) => setTimeout(r, 100));
      const busy = markClaudeBinaryUpdated();
      assert.deepEqual(busy, { recycled: 0, deferred: 1 }, "running turn is not interrupted");
      const r2 = await slow;
      assert.equal(r2.isError, false);
      assert.equal(r2.response, "ok");
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(getClaudeWorkerGenerationSummary().total, 0, "replaced once its turn finished");

      const r3 = await runClaudeAdapter({ ...base, prompt: "fast", threadId: "t-new" });
      assert.equal(r3.isError, false);
      const summary = getClaudeWorkerGenerationSummary();
      assert.equal(summary.total, 1);
      assert.equal(summary.stale, 0, "new worker runs on the current generation");
    } finally {
      const { killAllTrackedChildren } = await import("./adapters/proc.js");
      killAllTrackedChildren();
      delete process.env.CLAUDE_BIN;
    }
  });
});
