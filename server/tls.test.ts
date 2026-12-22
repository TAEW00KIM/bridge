import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import http from "node:http";
import { createApp } from "./index.js";
import { ListenerSlot, portAccepts } from "./listener-slot.js";
import { certNeedsRenewal, httpsPortFor, readTlsMaterial, splitPemBundle } from "./tls.js";
import { clearWhoisCacheForTests, seedWhoisFromStatus, verifyTailscalePeer } from "./tailscale.js";

function selfSigned(dir: string, name: string) {
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "30", "-subj", `/CN=${name}`,
    "-keyout", path.join(dir, `${name}.key`), "-out", path.join(dir, `${name}.crt`),
  ], { stdio: "ignore" });
}

describe("phone https listener", () => {
  it("uses the next port and reads the certificate expiry", () => {
    assert.equal(httpsPortFor(4173), 4174);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-tls-"));
    try {
      selfSigned(dir, "dev.tail00000.ts.net");
      const tls = readTlsMaterial("dev.tail00000.ts.net", dir);
      assert.ok(tls);
      const days = (tls!.validTo.getTime() - Date.now()) / 86_400_000;
      assert.ok(days > 28 && days < 31);
      assert.equal(readTlsMaterial("missing.ts.net", dir), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("splits a PEM bundle printed to stdout", () => {
    const bundle = "-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----\n-----BEGIN CERTIFICATE-----\nBBB\n-----END CERTIFICATE-----\n-----BEGIN EC PRIVATE KEY-----\nKKK\n-----END EC PRIVATE KEY-----\n";
    const pem = splitPemBundle(bundle)!;
    assert.match(pem.cert, /AAA[\s\S]*BBB/);
    assert.match(pem.key, /KKK/);
    assert.equal(splitPemBundle("nothing"), null);
  });

  it("serves the same app over https on the next port and accepts that port in Host", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-tls-app-"));
    const dbPath = path.join(dir, "bridge.sqlite");
    selfSigned(dir, "localhost");
    const tls = readTlsMaterial("localhost", dir)!;
    const httpPort = 47000 + Math.floor(Math.random() * 1000);
    const { app, db } = createApp(dbPath, null, httpPort);
    const srv = serve({
      fetch: app.fetch,
      port: httpsPortFor(httpPort),
      hostname: "127.0.0.1",
      createServer: https.createServer,
      serverOptions: { cert: tls.cert, key: tls.key },
    }) as unknown as https.Server;
    try {
      await new Promise((r) => srv.once("listening", r));
      const get = (host: string) =>
        new Promise<number>((resolve, reject) => {
          https
            .get({ host: "127.0.0.1", port: httpsPortFor(httpPort), path: "/api/health", headers: { Host: host }, rejectUnauthorized: false }, (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            })
            .on("error", reject);
        });
      assert.equal(await get(`127.0.0.1:${httpsPortFor(httpPort)}`), 200);
      assert.equal(await get("127.0.0.1:9"), 403);
    } finally {
      srv.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("phone listener self-healing", () => {
  const listen = (port = 0) =>
    new Promise<http.Server>((resolve) => {
      const srv = http.createServer((_req, res) => res.end("ok"));
      srv.listen(port, "127.0.0.1", () => resolve(srv));
    });
  const portOf = (srv: http.Server) => (srv.address() as { port: number }).port;

  it("keeps a healthy listener and closes nothing", async () => {
    const slot = new ListenerSlot<http.Server>();
    const srv = await listen();
    slot.adopt(srv, "100.64.0.1");
    try {
      assert.equal(slot.needsOpen("100.64.0.1"), false);
      assert.equal(slot.server, srv);
      assert.equal(srv.listening, true);
    } finally {
      slot.close();
    }
  });

  it("drops an open event stream when remote access is turned off", async () => {
    const slot = new ListenerSlot<http.Server>();
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": hi\n\n");
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    slot.adopt(srv, "100.64.0.1");
    const { port } = srv.address() as { port: number };
    const ended = new Promise<string>((resolve) => {
      http.get({ host: "127.0.0.1", port }, (res) => {
        res.once("data", () => slot.needsOpen(null));
        res.on("error", () => resolve("closed"));
        res.on("close", () => resolve("closed"));
      });
    });
    const timeout = new Promise<string>((r) => setTimeout(() => r("still open"), 10_000).unref());
    assert.equal(await Promise.race([ended, timeout]), "closed");
  });

  it("asks for a re-open after the listener errors", async () => {
    const slot = new ListenerSlot<http.Server>();
    const srv = await listen();
    slot.adopt(srv, "100.64.0.1");
    srv.emit("error", new Error("EADDRNOTAVAIL"));
    assert.equal(slot.server, null);
    assert.equal(slot.needsOpen("100.64.0.1"), true);
    srv.close();
  });

  it("closes the old listener and asks for a new one when the address changes", async () => {
    const slot = new ListenerSlot<http.Server>();
    const srv = await listen();
    slot.adopt(srv, "100.64.0.1");
    assert.equal(slot.needsOpen("100.64.0.2"), true);
    assert.equal(slot.server, null);
    assert.equal(srv.listening, false);
  });

  it("closes the listener when it is no longer wanted", async () => {
    const slot = new ListenerSlot<http.Server>();
    const srv = await listen();
    slot.adopt(srv, "100.64.0.1");
    assert.equal(slot.needsOpen(null), false);
    assert.equal(srv.listening, false);
  });

  it("portAccepts tells a live listener from a dead one", async () => {
    const srv = await listen();
    const port = portOf(srv);
    assert.equal(await portAccepts("127.0.0.1", port), true);
    await new Promise((r) => srv.close(r));
    assert.equal(await portAccepts("127.0.0.1", port), false);
  });
});

describe("remote performance and reliability helpers", () => {
  it("certNeedsRenewal only renews inside the 30-day window", () => {
    const now = Date.parse("2026-12-21T00:00:00Z");
    const far = { cert: "", key: "", certPath: "", keyPath: "", validTo: new Date(now + 60 * 86_400_000) };
    const near = { cert: "", key: "", certPath: "", keyPath: "", validTo: new Date(now + 10 * 86_400_000) };
    assert.equal(certNeedsRenewal(far, now), false);
    assert.equal(certNeedsRenewal(near, now), true);
  });

  it("seedWhoisFromStatus verifies known tailnet peers immediately without spawning whois", async () => {
    clearWhoisCacheForTests();
    const count = seedWhoisFromStatus({
      User: { "1": { LoginName: "owner@example.com" }, "2": { LoginName: "other@example.com" } },
      Peer: {
        a: { TailscaleIPs: ["100.101.248.16"], DNSName: "iphone.tail.ts.net.", UserID: 1 },
        b: { TailscaleIPs: ["100.101.248.17"], HostName: "guest", UserID: 2 },
      },
    });
    assert.equal(count, 2);
    const okRes = await verifyTailscalePeer("100.101.248.16", "owner@example.com");
    assert.equal(okRes.ok, true);
    assert.equal(okRes.loginName, "owner@example.com");
    const deniedRes = await verifyTailscalePeer("100.101.248.17", "owner@example.com");
    assert.equal(deniedRes.ok, false);
    assert.equal(deniedRes.loginName, "other@example.com");
    clearWhoisCacheForTests();
  });

  it("GET /api/threads/:id supports turnLimit pagination and strips internal tool signature", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-turns-"));
    const dbPath = path.join(dir, "bridge.sqlite");
    const { app, db } = createApp(dbPath);
    try {
      const proj = db.createProject({ name: "p", cwd: dir, default_mode: "single", default_provider: "claude" });
      const thread = db.createThread({ project_id: proj.id, title: "long" });
      for (let i = 1; i <= 5; i += 1) {
        const tr = db.createTurn({
          thread_id: thread.id,
          role: "primary",
          provider: "claude",
          model: "test",
          prompt: `q-${i}`,
          response: `a-${i}`,
          status: "done",
        });
        db.updateTurn(tr.id, {
          tool_events_json: JSON.stringify([
            { id: `t-${i}`, name: "read_file", summary: "파일 읽기: output.txt", status: "done", signature: "/secret/full/path|L:1-800" },
          ]),
        });
      }

      const pagedRes = await app.request(`/api/threads/${thread.id}?turnLimit=2`);
      assert.equal(pagedRes.status, 200);
      const paged = (await pagedRes.json()) as {
        turns: Array<{ prompt: string; tool_events_json: string }>;
        totalTurns: number;
        hasMoreTurns: boolean;
      };
      assert.equal(paged.totalTurns, 5);
      assert.equal(paged.hasMoreTurns, true);
      assert.deepEqual(paged.turns.map((t) => t.prompt), ["q-4", "q-5"]);
      assert.equal(paged.turns[0].tool_events_json.includes("signature"), false);

      const fullRes = await app.request(`/api/threads/${thread.id}`);
      assert.equal(fullRes.status, 200);
      const full = (await fullRes.json()) as {
        turns: Array<{ prompt: string }>;
        totalTurns: number;
        hasMoreTurns: boolean;
      };
      assert.equal(full.totalTurns, 5);
      assert.equal(full.hasMoreTurns, false);
      assert.equal(full.turns.length, 5);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
