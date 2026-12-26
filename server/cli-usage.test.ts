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
import {
  FALLBACK_CODEX_MODELS,
  defaultModelForProvider,
  getCodexDefaultModel,
  getProvidersCatalog,
  parseCodexModelCatalog,
  pickDefaultCodexModel,
} from "./providers.js";
import {
  MAX_NOTE_CHARS,
  fetchCliReleaseNotes,
  notesBetween,
  parseCodexReleaseBody,
  splitAgyChangelog,
  splitClaudeChangelog,
} from "./cli-changelog.js";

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
    assert.equal(bad.status, "unavailable", "it says so also when it was only slow");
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

  it("keeps serving the last ok value through a transient failure, but not a login loss", async () => {
    let now = 0;
    let calls = 0;
    const results: ProviderLimits[] = [
      { status: "ok", fiveHour: null, weekly: { remainingPct: 38, resetsAt: null }, fetchedAt: "t0" },
      { status: "unavailable", fiveHour: null, weekly: null, error: "HTTP 429", fetchedAt: "t1" },
      { status: "unavailable", fiveHour: null, weekly: null, error: "HTTP 429", fetchedAt: "t2" },
      { status: "login_required", fiveHour: null, weekly: null, fetchedAt: "t3" },
    ];
    const cache = new UsageLimitsCache({
      claude: async () => results[calls++]!,
      agy: async () => ({ status: "ok", fiveHour: null, weekly: null, fetchedAt: "a" }),
      okTtlMs: 120_000,
      failTtlMs: 60_000,
      staleOkMs: 15 * 60_000,
      nowMs: () => now,
    });
    assert.equal((await cache.get()).claude.weekly?.remainingPct, 38);
    now = 121_000;
    const during = (await cache.get()).claude;
    assert.equal(during.status, "ok", "429 must not blank the numbers");
    assert.equal(during.weekly?.remainingPct, 38);
    assert.equal(during.fetchedAt, "t0", "fetchedAt shows the age of the served value");
    now = 182_000;
    await cache.get();
    assert.equal(calls, 3, "the failure is retried after failTtl");
    now = 20 * 60_000;
    assert.equal((await cache.get()).claude.status, "login_required", "login loss is shown at once");
  });

  it("stops serving the last ok value after staleOkMs", async () => {
    let now = 0;
    let calls = 0;
    const cache = new UsageLimitsCache({
      claude: async () =>
        calls++ === 0
          ? { status: "ok", fiveHour: null, weekly: { remainingPct: 38, resetsAt: null }, fetchedAt: "t0" }
          : { status: "unavailable", fiveHour: null, weekly: null, fetchedAt: "t1" },
      agy: async () => ({ status: "ok", fiveHour: null, weekly: null, fetchedAt: "a" }),
      staleOkMs: 15 * 60_000,
      nowMs: () => now,
    });
    await cache.get();
    now = 16 * 60_000;
    assert.equal((await cache.get()).claude.status, "unavailable");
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

  it("passes 400000 to the ACP daemon env by default and can be turned off", () => {
    assert.equal(getAgyAutoCompactOverride(), "400000");
    assert.equal(buildAgyDaemonEnv({})[AGY_AUTO_COMPACT_ENV], "400000");
    setAgyAutoCompactOverride("600K");
    assert.equal(buildAgyDaemonEnv({})[AGY_AUTO_COMPACT_ENV], "600K");
    setAgyAutoCompactOverride(null);
    assert.equal(buildAgyDaemonEnv({ [AGY_AUTO_COMPACT_ENV]: "70%" })[AGY_AUTO_COMPACT_ENV], "70%", "off keeps the user's own env");
    assert.equal(AGY_AUTO_COMPACT_ENV in buildAgyDaemonEnv({}), false);
    assert.throws(() => setAgyAutoCompactOverride("abc"));
    setAgyAutoCompactOverride("400000");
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

const CODEX_CATALOG_SAMPLE = JSON.stringify({
  models: [
    { slug: "gpt-6.2-astra", display_name: "GPT-6.2-Astra", description: "Previous astra", visibility: "list", priority: 3 },
    { slug: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", description: "Most capable", visibility: "list", priority: 1 },
    { slug: "gpt-reserve", display_name: "GPT-Reserve", description: "Hidden", visibility: "hide", priority: 4 },
    { slug: "gpt-6-sol", display_name: "GPT-6-Sol", description: "Legacy sol", visibility: "list", priority: 8 },
    { slug: "gpt-6.2-sol", display_name: "GPT-6.2-Sol", description: "Go-to sol", visibility: "list", priority: 2 },
    { slug: "gpt-6.1-sol", display_name: "GPT-6.1-Sol", description: "Previous sol", visibility: "list", priority: 6 },
    { slug: "gpt-6.10-sol", display_name: "GPT-6.10-Sol", description: "Hidden newer sol", visibility: "hide", priority: 10 },
    { display_name: "No slug", visibility: "list", priority: 0 },
  ],
});

describe("Codex model catalog", () => {
  it("keeps visible models in priority order", () => {
    const models = parseCodexModelCatalog(CODEX_CATALOG_SAMPLE);
    assert.deepEqual(
      models.map((m) => m.id),
      ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6-sol"]
    );
    assert.deepEqual(models[1], { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", desc: "Go-to sol" });
  });

  it("returns nothing for output it cannot read", () => {
    assert.deepEqual(parseCodexModelCatalog("not json"), []);
    assert.deepEqual(parseCodexModelCatalog('{"models": "x"}'), []);
    assert.deepEqual(parseCodexModelCatalog("[]"), []);
  });

  it("picks the newest visible sol model, comparing version parts as numbers", () => {
    assert.equal(pickDefaultCodexModel(parseCodexModelCatalog(CODEX_CATALOG_SAMPLE)), "gpt-6.2-sol");
    const ids = (...xs: string[]) => xs.map((id) => ({ id, label: id, desc: "" }));
    assert.equal(pickDefaultCodexModel(ids("gpt-6.9-sol", "gpt-6.10-sol", "gpt-7-astra")), "gpt-6.10-sol");
    assert.equal(pickDefaultCodexModel(ids("gpt-6-sol", "gpt-6.1-sol")), "gpt-6.1-sol");
    assert.equal(pickDefaultCodexModel(ids("gpt-6.3-astra", "gpt-6-luna")), "gpt-6.3-astra", "no sol: first model");
    assert.equal(pickDefaultCodexModel([]), FALLBACK_CODEX_MODELS[0].id);
    assert.equal(pickDefaultCodexModel(FALLBACK_CODEX_MODELS), "gpt-6.1-sol");
  });

  it("loads the catalog from the codex binary and falls back to the fixed list", async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, "codex-"));
    const catalogFile = path.join(dir, "catalog.json");
    fs.writeFileSync(catalogFile, CODEX_CATALOG_SAMPLE);
    const good = path.join(dir, "codex-good");
    fs.writeFileSync(good, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.177.4"; else cat "${catalogFile}"; fi\n`, { mode: 0o755 });
    const broken = path.join(dir, "codex-broken");
    fs.writeFileSync(broken, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.177.4"; else echo "boom" >&2; exit 2; fi\n`, { mode: 0o755 });
    const prev = process.env.CODEX_BIN;
    try {
      process.env.CODEX_BIN = good;
      let codex = (await getProvidersCatalog(true)).find((p) => p.id === "codex")!;
      assert.equal(codex.models[0].id, "gpt-6.3-astra");
      assert.equal(codex.defaultModel, "gpt-6.2-sol");
      assert.equal(getCodexDefaultModel(), "gpt-6.2-sol");
      assert.equal(defaultModelForProvider("codex"), "gpt-6.2-sol");

      process.env.CODEX_BIN = broken;
      codex = (await getProvidersCatalog(true)).find((p) => p.id === "codex")!;
      assert.deepEqual(codex.models, FALLBACK_CODEX_MODELS);
      assert.equal(codex.defaultModel, "gpt-6.1-sol");
      assert.equal(defaultModelForProvider("codex"), "gpt-6.1-sol");
    } finally {
      if (prev === undefined) delete process.env.CODEX_BIN;
      else process.env.CODEX_BIN = prev;
    }
  });
});

describe("CLI release notes", () => {
  const claudeMd = [
    "# Changelog",
    "",
    "## 2.1.346",
    "",
    "- Added sandbox option",
    `- Fixed ${"a very long line ".repeat(20)}`,
    "",
    "## 2.1.345",
    "",
    "- Fixed older thing",
    "- Fixed another older thing",
    "",
    "## 2.1.344",
    "",
    "- Should not appear",
  ].join("\n");

  it("takes the new version's items, then older ones down to the previous version", () => {
    const sections = splitClaudeChangelog(claudeMd);
    assert.deepEqual(
      sections.map((s) => s.version),
      ["2.1.346", "2.1.345", "2.1.344"]
    );
    const items = notesBetween(sections, "2.1.344", "2.1.346");
    assert.equal(items.length, 4);
    assert.equal(items[0], "Added sandbox option");
    assert.ok(items[1].length <= MAX_NOTE_CHARS && items[1].endsWith("…"), "long lines are cut");
    assert.equal(items[3], "Fixed another older thing");
    assert.deepEqual(notesBetween(sections, "2.1.345", "2.1.346").length, 2);
    assert.deepEqual(notesBetween(sections, "2.1.346", "2.1.347"), [], "unknown version: no items");
  });

  it("caps at five items", () => {
    const md = ["## 1.0.1", ...Array.from({ length: 9 }, (_, i) => `- item ${i}`)].join("\n");
    assert.deepEqual(notesBetween(splitClaudeChangelog(md), null, "1.0.1"), ["item 0", "item 1", "item 2", "item 3", "item 4"]);
  });

  it("reads the agy changelog format", () => {
    const text = "1.5.30:\n· Added fallback\n· Fixed hooks\n\n1.5.29:\n· Older\n";
    assert.deepEqual(notesBetween(splitAgyChangelog(text), "1.5.29", "1.5.30"), ["Added fallback", "Fixed hooks"]);
  });

  it("reads codex release bodies and skips the changelog footer", () => {
    const body =
      "## New Features\n\n- GPT-6.3 Astra is now the default model. (#67276)\n\n## Bug Fixes\n\n- Hide unsupported options. (#67276)\n\n## Changelog\n\nFull Changelog: https://github.com/openai/codex/compare/a...b\n- not an item\n";
    assert.deepEqual(parseCodexReleaseBody(body), ["GPT-6.3 Astra is now the default model. (#67276)", "Hide unsupported options. (#67276)"]);
    assert.deepEqual(parseCodexReleaseBody("\n\n## Changelog\n\nFull Changelog: https://x\n"), []);
  });

  it("fetches from each source with links, and lets fetch failures through to the caller", async () => {
    const urls: string[] = [];
    const deps = {
      fetchText: async (url: string) => {
        urls.push(url);
        if (url.includes("api.github.com")) return JSON.stringify({ body: "- Codex item\n## Changelog\n" });
        return claudeMd;
      },
      agyChangelog: async () => "1.5.30:\n· Agy item\n",
    };
    const claude = await fetchCliReleaseNotes("claude", "2.1.345", "2.1.346", deps);
    assert.equal(claude.items.length, 2);
    assert.equal(claude.url, "https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21346");
    const codex = await fetchCliReleaseNotes("codex", "0.177.3", "0.177.4", deps);
    assert.deepEqual(codex, { items: ["Codex item"], url: "https://github.com/openai/codex/releases/tag/rust-v0.177.4" });
    assert.ok(urls.includes("https://api.github.com/repos/openai/codex/releases/tags/rust-v0.177.4"));
    const agy = await fetchCliReleaseNotes("agy", "1.5.29", "1.5.30", deps);
    assert.deepEqual(agy, { items: ["Agy item"], url: null });
    await assert.rejects(
      fetchCliReleaseNotes("claude", null, "2.1.346", {
        ...deps,
        fetchText: async () => {
          throw new Error("offline");
        },
      })
    );
  });
});

describe("Codex update tracking", () => {
  it("runs codex update, records the change with notes, and keeps the event when notes fail", async () => {
    let codexVersion = "0.177.3";
    const calls: string[] = [];
    let saved = parseCliVersionState(JSON.stringify({ claude: { version: "2.1.346" }, agy: { version: "1.5.30" } }));
    assert.equal(saved.codex.version, null, "old saved state without codex still loads");
    const notesCalls: string[] = [];
    const deps = {
      exec: async (bin: string, args: string[]) => {
        calls.push(`${bin} ${args.join(" ")}`);
        if (bin === "codex" && args[0] === "update") {
          codexVersion = "0.177.4";
          return { stdout: "Update ran successfully", stderr: "" };
        }
        if (bin === "codex") return { stdout: `codex-cli ${codexVersion}`, stderr: "" };
        if (bin === "claude") return { stdout: "2.1.346 (Claude Code)", stderr: "" };
        return { stdout: "1.5.30\n", stderr: "" };
      },
      claudeBin: "claude",
      agyBin: "agy",
      codexBin: "codex",
      runClaudeUpdate: false,
      runCodexUpdate: true,
      load: () => saved,
      save: (s: CliVersionState) => {
        saved = s;
      },
      onClaudeChanged: () => "",
      onAgyChanged: () => "",
      fetchNotes: async (tool: string, from: string | null, to: string) => {
        notesCalls.push(`${tool} ${from}->${to}`);
        return { items: ["Codex item"], url: "https://example.test/codex" };
      },
    };
    const out = await runCliUpdateCheck(deps);
    assert.ok(calls.includes("codex update"));
    assert.ok(!calls.includes("claude update"), "claude update is separate");
    assert.equal(out.state.codex.version, "0.177.4");
    assert.deepEqual(notesCalls, ["codex 0.177.3->0.177.4"]);
    assert.equal(out.changed.length, 1);
    assert.deepEqual(out.changed[0].notes, { items: ["Codex item"], url: "https://example.test/codex" });
    assert.equal(out.changed[0].workers, "다음 턴부터 새 버전");

    codexVersion = "0.178.0";
    const failing = await runCliUpdateCheck({
      ...deps,
      runCodexUpdate: false,
      fetchNotes: async () => {
        throw new Error("offline");
      },
    });
    assert.equal(failing.changed.length, 1, "version change is recorded without notes");
    assert.equal(failing.changed[0].notes, undefined);
    assert.equal(failing.state.codex.version, "0.178.0");
    assert.equal(failing.state.lastError, null);
  });

  it("skips codex when it is not installed", async () => {
    let saved = emptyCliVersionState();
    const out = await runCliUpdateCheck({
      exec: async (bin) => {
        if (bin === "codex") throw new Error("ENOENT");
        return { stdout: "2.1.346", stderr: "" };
      },
      claudeBin: "claude",
      agyBin: "agy",
      codexBin: "codex",
      runClaudeUpdate: false,
      runCodexUpdate: true,
      load: () => saved,
      save: (s) => {
        saved = s;
      },
      onClaudeChanged: () => "",
      onAgyChanged: () => "",
    });
    assert.equal(out.state.codex.version, null);
    assert.equal(out.state.lastError, null);
  });
});
