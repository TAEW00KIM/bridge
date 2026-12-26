import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { resolveTailscaleBin } from "./tailscale.js";

const execFileAsync = promisify(execFile);

/**
 * HTTPS for the phone. Web Push, service workers and the Notification API need a secure origin, and the
 * Tailscale address is plain http, so Bridge also listens on https://<machine>.<tailnet>.ts.net:<port+1>
 * with a certificate from `tailscale cert`. The files live outside the repository (default ~/.bridge/tls).
 */

export interface TlsMaterial {
  cert: string;
  key: string;
  validTo: Date;
  certPath: string;
  keyPath: string;
}

/** Reissue when fewer than 30 days remain (Let's Encrypt certificates last 90 days). */
export const MIN_VALIDITY = "720h";
export const RENEWAL_WINDOW_MS = 30 * 24 * 60 * 60_000;

export function certNeedsRenewal(tls: TlsMaterial, nowMs = Date.now()): boolean {
  return !Number.isFinite(tls.validTo.getTime()) || tls.validTo.getTime() - nowMs < RENEWAL_WINDOW_MS;
}

export function tlsDir(): string {
  return process.env.BRIDGE_TLS_DIR ? path.resolve(process.env.BRIDGE_TLS_DIR) : path.join(os.homedir(), ".bridge", "tls");
}

export function httpsPortFor(httpPort: number): number {
  const fromEnv = Number(process.env.BRIDGE_HTTPS_PORT);
  return Number.isInteger(fromEnv) && fromEnv > 0 ? fromEnv : httpPort + 1;
}

export function readTlsMaterial(dnsName: string, dir = tlsDir()): TlsMaterial | null {
  const certPath = path.join(dir, `${dnsName}.crt`);
  const keyPath = path.join(dir, `${dnsName}.key`);
  try {
    const cert = fs.readFileSync(certPath, "utf8");
    const key = fs.readFileSync(keyPath, "utf8");
    const validTo = new Date(new crypto.X509Certificate(cert).validTo);
    return { cert, key, validTo, certPath, keyPath };
  } catch {
    return null;
  }
}

/** Split a PEM bundle written to stdout into the certificate chain and the private key. */
export function splitPemBundle(text: string): { cert: string; key: string } | null {
  const blocks = text.match(/-----BEGIN [^-]+-----[\s\S]+?-----END [^-]+-----/g) ?? [];
  const key = blocks.find((b) => /PRIVATE KEY/.test(b));
  const certs = blocks.filter((b) => /BEGIN CERTIFICATE/.test(b));
  if (!key || certs.length === 0) return null;
  return { cert: `${certs.join("\n")}\n`, key: `${key}\n` };
}

/** Last `tailscale cert` failure, shown in Settings, Advanced. */
export let lastCertError: string | null = null;

/**
 * Run `tailscale cert` so the certificate stays valid for at least MIN_VALIDITY. Tailscale only reissues when
 * needed, so this is cheap to call at start-up and once a day. Falls back to stdout when the CLI cannot write
 * into the directory (the sandboxed Mac App Store CLI).
 */
export async function ensureTailscaleCert(dnsName: string, dir = tlsDir()): Promise<TlsMaterial | null> {
  // Only root may ask Tailscale for a certificate there; the bridge command renews it (docs/remote.md).
  if (process.env.BRIDGE_TLS_MANAGED === "1") return readTlsMaterial(dnsName, dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const certPath = path.join(dir, `${dnsName}.crt`);
  const keyPath = path.join(dir, `${dnsName}.key`);
  const bin = resolveTailscaleBin();
  const base = ["cert", "--min-validity", MIN_VALIDITY];
  try {
    await execFileAsync(bin, [...base, "--cert-file", certPath, "--key-file", keyPath, dnsName], { timeout: 120_000 });
    // A sandboxed CLI can report success without writing outside its container
    if (!readTlsMaterial(dnsName, dir)) throw new Error("tailscale cert wrote no files");
  } catch (err) {
    try {
      const { stdout } = await execFileAsync(bin, [...base, "--cert-file", "-", "--key-file", "-", dnsName], {
        timeout: 120_000,
        maxBuffer: 1024 * 1024,
      });
      const pem = splitPemBundle(stdout);
      if (!pem) throw err;
      fs.writeFileSync(certPath, pem.cert, { mode: 0o644 });
      fs.writeFileSync(keyPath, pem.key, { mode: 0o600 });
    } catch (err2) {
      lastCertError = (err2 instanceof Error ? err2.message : String(err2)).split("\n")[0].slice(0, 300);
      console.warn(`[bridge-server] tailscale cert failed: ${lastCertError}`);
      return readTlsMaterial(dnsName, dir);
    }
  }
  lastCertError = null;
  try {
    fs.chmodSync(keyPath, 0o600);
  } catch {
    // ignore
  }
  return readTlsMaterial(dnsName, dir);
}
