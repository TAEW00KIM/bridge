import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import { createApp } from "./index.js";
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
