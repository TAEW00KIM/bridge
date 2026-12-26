// For tests: Bridge as other devices of the tailnet see it. Real servers and sockets; only the address a connection
// seems to come from and what Tailscale would say about it are made up.
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before } from "node:test";
import { serve } from "@hono/node-server";
import type { Caller } from "./caller.js";
import { createApp } from "./index.js";
import type { OwnerNotes } from "./owner-notes.js";
import type { LiveDeps } from "./phone-live.js";
import { clearWhoisCacheForTests, peersFromStatus, seedWhoisFromStatus } from "./tailscale.js";

export const OWNER = "owner@example.com";
export const HOST = { ip: "100.64.0.1", dnsName: "mac.tail00000.ts.net", shortHost: "mac", ownerLogin: OWNER };
const DAY = 86_400_000;

/** The tailnet as `tailscale status --json` shows it. */
export const tailnet = () => ({
  Self: { UserID: 1, TailscaleIPs: [HOST.ip], DNSName: `${HOST.dnsName}.` },
  User: { "1": { LoginName: OWNER }, "2": { LoginName: "guest@example.com" } },
  Peer: {
    phone: { ID: "nPHONE", OS: "iOS", HostName: "localhost", DNSName: "phone.tail00000.ts.net.", TailscaleIPs: ["100.64.0.2"], UserID: 1, Online: true, Created: new Date(Date.now() - 90 * DAY).toISOString() },
    otherMac: { ID: "nMAC2", OS: "macOS", HostName: "mac2", DNSName: "mac2.tail00000.ts.net.", TailscaleIPs: ["100.64.0.3"], UserID: 1, Online: true, Created: new Date(Date.now() - 90 * DAY).toISOString() },
    guest: { ID: "nGUEST", OS: "iOS", HostName: "guest", DNSName: "guest.tail00000.ts.net.", TailscaleIPs: ["100.64.0.4"], UserID: 2, Online: true, Created: new Date(Date.now() - 90 * DAY).toISOString() },
  } as Record<string, Record<string, unknown>>,
});
export const PHONE = "100.64.0.2";
export const MAC2 = "100.64.0.3";
export const GUEST = "100.64.0.4";
export const HERE = "127.0.0.1";

/**
 * These tests knock at every address. Should one open, it must not reach this Mac: `/api/cli-versions/check` once
 * updated the real CLIs. So: an empty home, no CLIs, a data folder of its own.
 */
export function isolate(name: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `bridge-${name}-`));
  const env: Record<string, string> = {
    HOME: path.join(root, "home"),
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    BRIDGE_DATA_DIR: path.join(root, "data"),
    BRIDGE_HISTORY_INJECT: "off",
    BRIDGE_CLI_UPDATE: "0",
    CLAUDE_BIN: "/usr/bin/false",
    CODEX_BIN: "/usr/bin/false",
  };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  before(() => {
    fs.mkdirSync(env.HOME, { recursive: true });
    Object.assign(process.env, env);
  });
  after(() => {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

export interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: any;
  /** name -> value of the cookies set by the answer */
  cookies: Record<string, string>;
  /** Set for an answer that goes on (an event stream): resolves when the connection ends. */
  ended?: Promise<void>;
  close: () => void;
}

/** What Bridge reads from Tailscale at its start. */
export const hostInfo = (net = tailnet()) => ({ ...HOST, peers: peersFromStatus(net as never, OWNER) });

/** `net`: null while Tailscale is not up yet. `secure`: devices come over https. */
export async function startBridge(dbPath: string, { net = tailnet() as ReturnType<typeof tailnet> | null, secure = false, ownerNotes = undefined as OwnerNotes | undefined, live = undefined as Pick<LiveDeps, "now" | "later"> | undefined, appManaged = false } = {}) {
  clearWhoisCacheForTests();
  seedWhoisFromStatus((net ?? tailnet()) as never);
  /** Who calls from this Mac, as the system would say. */
  const local: { caller: Caller } = { caller: { kind: "user", window: true } };
  const made = createApp(dbPath, net && hostInfo(net), 4173, { callers: { of: async () => local.caller }, ownerNotes, live, appManaged });
  const servers = new Map<string, http.Server>();
  const portFor = async (ip: string) => {
    let s = servers.get(ip);
    if (!s) {
      s = serve({ fetch: made.app.fetch, port: 0, hostname: "127.0.0.1" }) as unknown as http.Server;
      if (ip !== HERE) s.prependListener("connection", (socket) => Object.defineProperties(socket, { remoteAddress: { value: ip }, ...(secure ? { encrypted: { value: true } } : {}) }));
      servers.set(ip, s);
      if (!s.listening) await once(s, "listening");
    }
    return (s.address() as AddressInfo).port;
  };

  /** One request from `ip`, on a connection of its own. */
  const ask = async (ip: string, method: string, url: string, opts: { body?: unknown; cookies?: Record<string, string>; headers?: Record<string, string> } = {}): Promise<Answer> => {
    const port = await portFor(ip);
    const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const cookie = Object.entries(opts.cookies ?? {}).map(([k, v]) => `${k}=${v}`).join("; ");
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          port,
          method,
          path: url,
          agent: false,
          headers: {
            Host: ip === HERE ? "127.0.0.1:4173" : `${HOST.dnsName}:4173`,
            ...(body === undefined ? {} : { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) }),
            ...(cookie ? { Cookie: cookie } : {}),
            ...opts.headers,
          },
        },
        (res) => {
          const cookies: Record<string, string> = {};
          for (const line of res.headers["set-cookie"] ?? []) {
            const m = line.match(/^([^=]+)=([^;]*)/);
            if (m) cookies[m[1]] = m[2];
          }
          const base = { status: res.statusCode ?? 0, headers: res.headers, cookies, close: () => req.destroy() };
          if ((res.headers["content-type"] ?? "").startsWith("text/event-stream")) {
            res.resume();
            res.on("error", () => {});
            const ended = new Promise<void>((r) => res.once("close", () => r()));
            return resolve({ ...base, text: "", json: null, ended });
          }
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (d) => (text += d));
          res.on("error", reject);
          res.on("end", () => {
            let json: unknown = null;
            try {
              json = JSON.parse(text);
            } catch {
              // a page
            }
            resolve({ ...base, text, json });
          });
        }
      );
      req.on("error", reject);
      req.end(body);
    });
  };

  const stop = async () => {
    for (const s of servers.values()) {
      s.closeAllConnections();
      s.close();
    }
    made.stopConnectors();
    made.terminals.disposeAll();
    made.db.close();
    clearWhoisCacheForTests();
  };
  return { ...made, local, ask, portFor, stop };
}

/** Every address the router answers, taken from the router itself. Middleware is left out. */
export function routesOf(app: ReturnType<typeof createApp>["app"]): Array<{ method: string; url: string }> {
  const seen = new Set<string>();
  const out: Array<{ method: string; url: string }> = [];
  for (const r of app.routes) {
    if (r.method === "ALL" || r.path.includes("*")) continue;
    const key = `${r.method} ${r.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ method: r.method, url: r.path.replace(/:[^/]+/g, "x") });
  }
  return out;
}
