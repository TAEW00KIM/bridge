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
import { httpsPortFor, readTlsMaterial, splitPemBundle } from "./tls.js";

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
