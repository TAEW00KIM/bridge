// The other Macs whose Bridge this app can show. Rules only, apart from main.cjs so that they can be tested without
// Electron. How it fits together: docs/devices.md, "The Mac app and other Macs".

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

/** Ports a Bridge with https listens on: the first and the second server of a Mac (docs/remote.md). */
const USUAL_PORTS = [4174, 4184];

/** "https://mac.tail00000.ts.net:4174" from what the user typed or the settings hold. Https on the tailnet only. */
function macOrigin(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  let url;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+\.ts\.net$/.test(url.hostname)) return null;
  // Bridge never listens there, and an address would be written in two ways: with the port and without.
  if (/:443(?:\/|$)/.test(raw)) return null;
  return `https://${url.hostname}:${url.port || USUAL_PORTS[0]}`;
}

/** Names a Mac towards pages: the page of one Mac need not learn the address of another. */
const macId = (origin) => crypto.createHash("sha256").update(origin).digest("hex").slice(0, 12);

/** The list the user keeps in the settings of the Bridge on this Mac. */
function macsFromSettings(settings) {
  const seen = new Set();
  const out = [];
  for (const m of Array.isArray(settings?.macs?.others) ? settings.macs.others : []) {
    const origin = macOrigin(m?.url);
    if (!origin || seen.has(origin)) continue;
    seen.add(origin);
    out.push({ id: macId(origin), name: String(m.name || "").trim() || new URL(origin).hostname.split(".")[0], origin });
  }
  return out;
}

/** The devices of the tailnet by name, from `tailscale status --json`. null when Tailscale is not running. */
function tailnetHosts(status) {
  if (!status || (status.BackendState && status.BackendState !== "Running")) return null;
  const hosts = new Map();
  for (const p of Object.values(status.Peer ?? {})) {
    const host = String(p.DNSName ?? "").replace(/\.$/, "").toLowerCase();
    if (host) hosts.set(host, { os: p.OS ?? "", online: p.Online === true && !p.Expired });
  }
  const self = String(status.Self?.DNSName ?? "").replace(/\.$/, "").toLowerCase();
  if (self) hosts.set(self, { os: "", online: true, self: true, ips: status.Self.TailscaleIPs ?? [] });
  return hosts;
}

/** Why a Mac need not even be asked, or null. The key goes to a device of the tailnet and to nobody else. */
function unreachable(origin, hosts) {
  if (!hosts) return "tailscale-off";
  const peer = hosts.get(new URL(origin).hostname);
  if (!peer) return "not-in-tailnet";
  if (peer.self) return "this-mac";
  return peer.online ? null : "offline";
}

/** What an answer of /api/health says. */
function stateOfAnswer(status, body) {
  if (status === 200 && body?.ok === true && typeof body.pid === "number") return "connected";
  if (status === 401 && body?.code === "device_unregistered") return "unregistered";
  if (status === 403) return "refused";
  return "not-bridge";
}

/** The same for a request that got no answer. `error`: Chromium's name for it, such as net::ERR_CONNECTION_REFUSED. */
function stateOfError(error) {
  return /ERR_CERT|ERR_SSL/.test(String(error)) ? "certificate" : "no-answer";
}

/** The path as the server reads it: it takes "/api/%73ettings" for "/api/settings". */
function plainPath(url) {
  const { pathname } = new URL(url);
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

/** Bridge's own page of `origin`, not a file it shows: those live under /api/. */
function isBridgePage(url, origin) {
  try {
    return new URL(url).origin === origin && !/^\/+api(?:\/|$)/i.test(plainPath(url));
  } catch {
    return false;
  }
}

/**
 * An address of this Mac. The page of another Mac must not reach it: what comes from the app's own processes passes
 * here for the user's window (server/caller.ts). `hosts`: the tailnet, for this Mac's own name and address in it.
 */
function isThisMac(url, hosts) {
  let host;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  } catch {
    return true;
  }
  if (host === "localhost" || host.endsWith(".localhost") || /^127\./.test(host) || /^(?:0\.0\.0\.0|::1?|::ffff:.*)$/.test(host)) return true;
  for (const [name, peer] of hosts ?? []) if (peer.self && (host === name || host === name.split(".")[0] || peer.ips.includes(host))) return true;
  return false;
}

/**
 * What the user has to confirm by touch before it leaves for another Mac: that Mac sees only this app, not whether a
 * person or a program that moves the mouse clicked. The text for the prompt, or null. `body`: null when it could not
 * be read, which counts as the kind that needs it.
 */
function needsTouch(method, pathname, body) {
  const threads = /^\/api\/threads(?:\/[^/]+)?$/.test(pathname);
  if (method === "POST" && /^\/api\/threads\/[^/]+\/permissions\/[^/]+$/.test(pathname)) {
    const option = body?.optionId;
    // Refusing is free, and answers to a question are text like any message.
    if (body && (option === null || option === undefined)) return null;
    if (typeof option === "string" && (/^(?:deny|reject|cancel)/i.test(option) || option.includes("__bridge_answers__"))) return null;
    return "승인 요청 허용";
  }
  if ((method === "POST" || method === "PATCH") && threads && (body === null || typeof body?.claude_perm_mode === "string")) return "권한 모드 변경";
  if (/^\/api\/settings(?:\/|$)/.test(pathname)) return "설정 변경";
  if (/^\/api\/bots(?:\/|$)/.test(pathname)) {
    if (/\/telegram$/.test(pathname) && method !== "DELETE") return "봇의 텔레그램 연결 변경";
    if (body === null || typeof body?.claude_perm_mode === "string" || typeof body?.claudePermMode === "string") return "봇의 권한 변경";
  }
  return null;
}

/** The cookie a Bridge gives a registered browser over https (server/devices.ts). */
const isDeviceCookie = (name) => /^__Host-bridge_device_[a-z0-9]+$/.test(name);

/**
 * The keys other Macs gave this one, in a file only this app can read: `crypt` encrypts with a key from the Keychain
 * that belongs to the signed app. Without it nothing is written, and the Macs have to allow this one again next time.
 */
class MacKeys {
  constructor(file, crypt) {
    this.file = file;
    this.crypt = crypt;
  }

  read() {
    try {
      const all = JSON.parse(fs.readFileSync(this.file, "utf8"));
      return all && typeof all === "object" && !Array.isArray(all) ? all : {};
    } catch {
      return {};
    }
  }

  write(all) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  has(origin) {
    return typeof this.read()[origin] === "string";
  }

  load(origin) {
    const sealed = this.read()[origin];
    if (typeof sealed !== "string") return null;
    try {
      const cookie = JSON.parse(this.crypt.decrypt(Buffer.from(sealed, "base64")));
      return isDeviceCookie(cookie?.name) && typeof cookie.value === "string" ? cookie : null;
    } catch {
      return null;
    }
  }

  save(origin, { name, value, expirationDate }) {
    if (!isDeviceCookie(name) || !this.crypt.available()) return false;
    const sealed = this.crypt.encrypt(JSON.stringify({ name, value, expirationDate })).toString("base64");
    this.write({ ...this.read(), [origin]: sealed });
    return true;
  }

  forget(origin) {
    const all = this.read();
    if (!(origin in all)) return;
    delete all[origin];
    this.write(all);
  }
}

module.exports = { USUAL_PORTS, macOrigin, macId, macsFromSettings, tailnetHosts, unreachable, stateOfAnswer, stateOfError, plainPath, isBridgePage, isThisMac, needsTouch, isDeviceCookie, MacKeys };
