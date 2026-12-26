import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "./index.js";
import { BridgeDB } from "./db.js";
import { shouldPush } from "./notify.js";
import { turnTimeoutMs } from "./adapters/proc.js";
import { TerminalManager } from "./terminal.js";
import { defaultModelForProvider, getDefaultProviderSync, getDefaultVerifierSync } from "./providers.js";
import {
  getSettings,
  initSettings,
  sanitizePatch,
  settingsDefaults,
  updateSettings,
  type SettingsStore,
} from "./settings.js";
import {
  addSubscription,
  encryptPayload,
  fromB64url,
  b64url,
  initWebPush,
  listSubscriptions,
  sendWebPush,
  vapidAuthorization,
  vapidPublicKey,
} from "./webpush.js";

const tmpFiles: string[] = [];
afterEach(() => {
  for (const f of tmpFiles.splice(0)) {
    fs.rmSync(f, { force: true });
    fs.rmSync(`${f}-wal`, { force: true });
    fs.rmSync(`${f}-shm`, { force: true });
  }
});

function memStore(): SettingsStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getSetting: (k) => data.get(k) ?? null, setSetting: (k, v) => void data.set(k, v) };
}

function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function tmpDb(tag: string): string {
  const p = path.join(os.tmpdir(), `bridge-settings-${tag}-${process.pid}-${Date.now()}.sqlite`);
  tmpFiles.push(p);
  return p;
}

describe("settings store", () => {
  it("uses the old environment variables only as first defaults", () => {
    withEnv(
      { BRIDGE_TURN_TIMEOUT_MINUTES: "45", BRIDGE_CLI_UPDATE: "record", BRIDGE_CLI_UPDATE_HOURS: "12", BRIDGE_REMOTE: "0" },
      () => {
        const store = memStore();
        const s = initSettings(store);
        assert.equal(s.runs.turnTimeoutMinutes, 45);
        assert.equal(s.advanced.cliUpdateMode, "record");
        assert.equal(s.advanced.cliUpdateHours, 12);
        assert.equal(s.advanced.remoteAccess, false);
        // A stored choice wins over the environment from then on
        updateSettings({ runs: { turnTimeoutMinutes: 240 }, advanced: { remoteAccess: true } });
        const reloaded = initSettings(store);
        assert.equal(reloaded.runs.turnTimeoutMinutes, 240);
        assert.equal(reloaded.advanced.remoteAccess, true);
        assert.equal(reloaded.advanced.cliUpdateMode, "record");
      }
    );
  });

  it("drops unknown keys and invalid values, and clamps numbers", () => {
    const patch = sanitizePatch({
      general: { concurrentRunLimit: 99, defaultProvider: "gpt", nope: 1 },
      models: { claude: "opus; rm -rf /", primaryEffort: "max" },
      advanced: { uploadMaxMB: 0, browserPresets: ["http://localhost:3000", "javascript:alert(1)", 4] },
      notify: { webhookUrl: "ftp://x", events: { done: false, bogus: true } },
      evil: { x: 1 },
    });
    assert.deepEqual(patch, {
      general: { concurrentRunLimit: 20 },
      models: { primaryEffort: "max" },
      advanced: { uploadMaxMB: 1, browserPresets: ["http://localhost:3000"] },
      notify: { events: { done: false } },
    });
  });

  it("feeds new-session defaults, models, provider choice and the run time limit", () => {
    const db = new BridgeDB(tmpDb("defaults"));
    initSettings(db);
    const project = db.createProject({ name: "p", cwd: os.tmpdir() });
    updateSettings({
      general: { defaultProvider: "codex", newSessionMode: "single" },
      models: {
        claude: "opus",
        agy: "gemini-4-neon-low",
        codex: "gpt-test-sol",
        primaryEffort: "max",
        verifierEffort: "low",
        claudePermMode: "plan",
        verifierProvider: "agy",
        autoVerify: true,
        allowTests: false,
        verifyRecipient: "user",
      },
      runs: { turnTimeoutMinutes: 30 },
    });
    assert.equal(getDefaultProviderSync(), "codex");
    assert.equal(getDefaultVerifierSync("codex"), "agy");
    assert.equal(defaultModelForProvider("claude"), "opus");
    assert.equal(defaultModelForProvider("agy"), "gemini-4-neon-low");
    assert.equal(defaultModelForProvider("codex"), "gpt-test-sol");
    assert.equal(turnTimeoutMs(), 30 * 60_000);

    const t = db.createThread({ project_id: project.id });
    assert.equal(t.mode, "single");
    assert.equal(t.primary_provider, "codex");
    assert.equal(t.primary_model, "gpt-test-sol");
    assert.equal(t.primary_effort, "max");
    assert.equal(t.verifier_provider, "agy");
    assert.equal(t.verifier_effort, "low");
    assert.equal(t.claude_perm_mode, "plan");
    assert.equal(t.auto_verify, 1);
    assert.equal(t.allow_tests, 0);
    assert.equal(t.verify_recipient, "user");
    // Explicit choices from the new-session menu still win
    const explicit = db.createThread({ project_id: project.id, primary_provider: "claude", primary_effort: "low", auto_verify: false });
    assert.equal(explicit.primary_model, "opus");
    assert.equal(explicit.primary_effort, "low");
    assert.equal(explicit.auto_verify, 0);
    db.close();
  });

  it("filters pushes by event switch and the completion threshold", () => {
    initSettings(memStore());
    const base = { dedupeKey: "k", title: "t", body: "b" };
    assert.equal(shouldPush({ ...base, event: "done", elapsedMs: 30_000 }), false);
    assert.equal(shouldPush({ ...base, event: "done", elapsedMs: 120_000 }), true);
    assert.equal(shouldPush({ ...base, event: "childReport" }), false);
    updateSettings({ notify: { doneMinSeconds: 0, events: { childReport: true, error: false } } });
    assert.equal(shouldPush({ ...base, event: "done", elapsedMs: 1 }), true);
    assert.equal(shouldPush({ ...base, event: "childReport" }), true);
    assert.equal(shouldPush({ ...base, event: "error" }), false);
    assert.equal(shouldPush({ ...base, event: "permission" }), true);
  });

  it("defaults match the values that used to be hard-coded", () => {
    withEnv(
      {
        BRIDGE_TURN_TIMEOUT_MINUTES: undefined,
        BRIDGE_CLI_UPDATE: undefined,
        BRIDGE_CLI_UPDATE_HOURS: undefined,
        BRIDGE_REMOTE: undefined,
        BRIDGE_DEFAULT_PROVIDER: undefined,
      },
      () => {
        const d = settingsDefaults();
        assert.equal(d.general.concurrentRunLimit, 5);
        assert.equal(d.runs.turnTimeoutMinutes, 180);
        assert.equal(d.runs.askWaitMinutes, 30);
        assert.equal(d.runs.warmClaudeWorkers, 4);
        assert.equal(d.terminal.maxSessions, 8);
        assert.equal(d.advanced.uploadMaxMB, 25);
        assert.equal(d.advanced.previewMaxMB, 30);
        assert.equal(d.advanced.cliUpdateHours, 6);
        assert.equal(d.advanced.cliUpdateMode, "on");
        assert.equal(d.advanced.remoteAccess, true);
        assert.equal(d.advanced.phoneHttps, false);
        assert.equal(d.general.defaultProvider, "auto");
        assert.equal(d.models.claude, "opus");
        assert.equal(d.models.primaryEffort, "medium");
        assert.equal(d.models.claudePermMode, "auto");
      }
    );
  });

  it("accepts every Claude permission mode, including bypassPermissions, and rejects others", () => {
    for (const mode of ["auto", "acceptEdits", "plan", "dontAsk", "bypassPermissions"]) {
      assert.deepEqual(sanitizePatch({ models: { claudePermMode: mode } }), { models: { claudePermMode: mode } });
    }
    assert.deepEqual(sanitizePatch({ models: { claudePermMode: "yolo" } }), {});
  });
});

describe("terminal limits", () => {
  it("closes the least recently used terminal beyond the configured limit", () => {
    initSettings(memStore());
    updateSettings({ terminal: { maxSessions: 1 } });
    const terminals = new TerminalManager();
    const a = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-term-a-"));
    const b = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-term-b-"));
    try {
      const first = terminals.createOrGet(a, 80, 24, true);
      const second = terminals.createOrGet(b, 80, 24, true);
      assert.equal(terminals.get(first.id)?.alive ?? false, false);
      assert.equal(terminals.get(second.id)?.alive, true);
    } finally {
      terminals.disposeAll();
      fs.rmSync(a, { recursive: true, force: true });
      fs.rmSync(b, { recursive: true, force: true });
    }
  });
});

describe("settings API", () => {
  it("never returns the webhook token and applies limits to uploads", async () => {
    const { app } = createApp(tmpDb("api"));
    const patch = await app.request("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ notify: { webhookUrl: "https://hooks.example/x", webhookToken: "s3cret" }, advanced: { uploadMaxMB: 1 } }),
    });
    assert.equal(patch.status, 200);
    const body = (await patch.json()) as { settings: { notify: { webhookToken: string; hasWebhookToken: boolean; webhookUrl: string } } };
    assert.equal(body.settings.notify.webhookToken, "");
    assert.equal(body.settings.notify.hasWebhookToken, true);
    assert.equal(getSettings().notify.webhookToken, "s3cret");

    const big = Buffer.alloc(1024 * 1024 + 10, 1).toString("base64");
    const up = await app.request("/api/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "a.txt", dataBase64: big }),
    });
    assert.equal(up.status, 400);
    assert.match(((await up.json()) as { error: string }).error, /1MB/);
  });

  it("refuses Tailscale requests while remote access is off", async () => {
    const { app } = createApp(tmpDb("remote"), {
      ip: "100.64.0.42",
      dnsName: "dev.tail00000.ts.net",
      shortHost: "dev",
      ownerLogin: "user@example.com",
    });
    updateSettings({ advanced: { remoteAccess: false } });
    const res = await app.request(
      "/api/health",
      { headers: { Host: "100.64.0.42:4173" } },
      { incoming: { socket: { remoteAddress: "100.64.0.7" } } }
    );
    assert.equal(res.status, 403);
    const local = await app.request("/api/health", {}, { incoming: { socket: { remoteAddress: "127.0.0.1" } } });
    assert.equal(local.status, 200);
  });
});

describe("desktop completion notification", () => {
  it("is sent once when a whole run ends, not for aborted or failed runs", () => {
    const { db, orchestrator } = createApp(tmpDb("runend"));
    const project = db.createProject({ name: "p", cwd: os.tmpdir() });
    const thread = db.createThread({ project_id: project.id, title: "설정 창 구현", mode: "pair" });
    const seen: Array<{ type: string; threadId?: string; notification?: { event: string; title: string } }> = [];
    orchestrator.subscribeGlobal((ev) => {
      if (ev.type === "notify") seen.push(ev);
    });
    const finish = (status: "done" | "error", aborted = false) => {
      const ctrl = new AbortController();
      if (aborted) ctrl.abort();
      (orchestrator as unknown as { onRunFinished: (id: string, c: AbortController, t: unknown) => void }).onRunFinished(
        thread.id,
        ctrl,
        { id: "t1", thread_id: thread.id, status }
      );
    };
    finish("done");
    finish("done", true);
    finish("error");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].threadId, thread.id);
    assert.equal(seen[0].notification?.event, "done");
    assert.match(seen[0].notification?.title ?? "", /설정 창 구현/);
    db.close();
  });
});

describe("web push", () => {
  it("encrypts exactly like the RFC 8291 appendix A example", () => {
    const out = encryptPayload(
      Buffer.from("When I grow up, I want to be a watermelon"),
      fromB64url("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
      fromB64url("BTBZMqHH6r4Tts7J_aSIgg"),
      { salt: fromB64url("DGv6ra1nlYgDCS1FRnbzlw"), senderPrivate: fromB64url("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw") }
    );
    assert.equal(
      b64url(out),
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
    );
  });

  it("signs a VAPID token the public key verifies, and reuses it within the hour", () => {
    initWebPush(memStore());
    const header = vapidAuthorization("https://web.push.apple.com/abc", 1_000_000);
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header);
    assert.ok(m);
    const [, h, c, sig, k] = m!;
    assert.equal(k, vapidPublicKey());
    const claims = JSON.parse(Buffer.from(c, "base64url").toString()) as { aud: string; exp: number; sub: string };
    assert.equal(claims.aud, "https://web.push.apple.com");
    assert.ok(claims.exp - 1_000_000 <= 24 * 3600);
    assert.match(claims.sub, /^mailto:/);
    const raw = fromB64url(k);
    const pub = crypto.createPublicKey({
      key: { kty: "EC", crv: "P-256", x: b64url(raw.subarray(1, 33)), y: b64url(raw.subarray(33)) },
      format: "jwk",
    });
    assert.ok(crypto.verify("sha256", Buffer.from(`${h}.${c}`), { key: pub, dsaEncoding: "ieee-p1363" }, fromB64url(sig)));
    assert.equal(vapidAuthorization("https://web.push.apple.com/other", 1_000_000 + 600), header);
  });

  it("posts an encrypted payload to each subscription and forgets expired ones", async () => {
    initWebPush(memStore());
    const ua = crypto.createECDH("prime256v1");
    ua.generateKeys();
    const auth = crypto.randomBytes(16);
    const keys = { p256dh: b64url(ua.getPublicKey()), auth: b64url(auth) };
    addSubscription({ endpoint: "https://push.example/live", keys }, "desktop");
    addSubscription({ endpoint: "https://push.example/gone", keys }, "old phone");
    const seen: Array<{ url: string; headers: Record<string, string>; body: Buffer }> = [];
    const fakeFetch = (async (url: string, init: { headers: Record<string, string>; body: Uint8Array }) => {
      seen.push({ url, headers: init.headers, body: Buffer.from(init.body) });
      return new Response("", { status: url.endsWith("gone") ? 410 : 201 });
    }) as unknown as typeof fetch;
    const results = await sendWebPush({ title: "Bridge", body: "done" }, fakeFetch);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 410]);
    assert.deepEqual(listSubscriptions().map((s) => s.endpoint), ["https://push.example/live"]);
    const live = seen.find((s) => s.url.endsWith("live"))!;
    assert.equal(live.headers["Content-Encoding"], "aes128gcm");
    assert.match(live.headers.Authorization, /^vapid t=/);
    // The receiving browser can decrypt it (RFC 8291 in reverse)
    const salt = live.body.subarray(0, 16);
    const keyLen = live.body.readUInt8(20);
    const asPublic = live.body.subarray(21, 21 + keyLen);
    const secret = ua.computeSecret(asPublic);
    const h = (key: Buffer, data: Buffer) => crypto.createHmac("sha256", key).update(data).digest();
    const prkKey = h(auth, secret);
    const ikm = h(prkKey, Buffer.concat([Buffer.from("WebPush: info\0", "latin1"), ua.getPublicKey(), asPublic, Buffer.from([1])]));
    const prk = h(salt, ikm);
    const cek = h(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01", "latin1")).subarray(0, 16);
    const nonce = h(prk, Buffer.from("Content-Encoding: nonce\0\x01", "latin1")).subarray(0, 12);
    const ct = live.body.subarray(21 + keyLen);
    const decipher = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
    decipher.setAuthTag(ct.subarray(ct.length - 16));
    const plain = Buffer.concat([decipher.update(ct.subarray(0, ct.length - 16)), decipher.final()]);
    assert.equal(plain[plain.length - 1], 2);
    assert.deepEqual(JSON.parse(plain.subarray(0, -1).toString()), { title: "Bridge", body: "done" });
  });
});
