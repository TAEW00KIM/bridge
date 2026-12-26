import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface TailscaleHostInfo {
  ip: string;
  dnsName: string | null;
  shortHost: string | null;
  ownerLogin: string;
  /** The other devices of the tailnet at that moment (server/devices.ts). */
  peers?: TailnetPeer[];
}

export interface TailnetPeer {
  /** Tailscale's own id of the device. It stays when the address, the name or the key changes. */
  nodeId: string;
  name: string;
  /** What the device says it runs. */
  os: string;
  /** Belongs to the owner of this Bridge. */
  own: boolean;
  expired: boolean;
  tagged: boolean;
  online: boolean;
  createdAt: number;
  lastSeen: number;
}

interface WhoisCacheEntry {
  loginName: string;
  nodeName: string;
  nodeId: string;
  os: string;
  verifiedAt: number;
}

const WHOIS_FRESH_TTL_MS = 10 * 60_000;
const WHOIS_GRACE_TTL_MS = 60 * 60_000;
const WHOIS_TIMEOUT_MS = 6_000;
const whoisCache = new Map<string, WhoisCacheEntry>();
const whoisInFlight = new Map<string, Promise<WhoisCacheEntry | null>>();

function putWhoisEntry(ip: string, entry: WhoisCacheEntry): void {
  whoisCache.set(ip, entry);
  if (whoisCache.size > 100) {
    const oldestKey = whoisCache.keys().next().value;
    if (oldestKey !== undefined) whoisCache.delete(oldestKey);
  }
}

interface TailscaleStatusJson {
  BackendState?: string;
  Self?: { TailscaleIPs?: string[]; DNSName?: string; UserID?: number | string };
  Peer?: Record<
    string,
    {
      ID?: string;
      OS?: string;
      TailscaleIPs?: string[];
      DNSName?: string;
      HostName?: string;
      UserID?: number | string;
      Created?: string;
      LastSeen?: string;
      Online?: boolean;
      Expired?: boolean;
      Tags?: string[] | null;
    }
  >;
  User?: Record<string, { LoginName?: string }>;
}

/**
 * Seeds whoisCache from `tailscale status --json` peer metadata so remote requests from known tailnet
 * devices verify in 0ms without blocking on a synchronous `tailscale whois` CLI spawn.
 */
export function seedWhoisFromStatus(parsed: TailscaleStatusJson, now = Date.now()): number {
  const users = parsed.User ?? {};
  const peers = parsed.Peer ?? {};
  let seeded = 0;
  for (const peer of Object.values(peers)) {
    const uid = peer.UserID !== undefined ? String(peer.UserID) : "";
    const loginName = (users[uid]?.LoginName || "").trim();
    if (!loginName) continue;
    const nodeName = (peer.DNSName || peer.HostName || "").replace(/\.$/, "");
    for (const rawIp of peer.TailscaleIPs ?? []) {
      const ip = normalizeRemoteIp(rawIp);
      if (!isTailscaleIpv4(ip)) continue;
      putWhoisEntry(ip, { loginName, nodeName, nodeId: peer.ID ?? "", os: peer.OS ?? "", verifiedAt: now });
      seeded += 1;
    }
  }
  return seeded;
}

export function peersFromStatus(parsed: TailscaleStatusJson, ownerLogin: string): TailnetPeer[] {
  return Object.values(parsed.Peer ?? {}).map((p) => ({
    nodeId: p.ID ?? "",
    name: shortName(p.DNSName || p.HostName || ""),
    os: p.OS ?? "",
    own: Boolean(ownerLogin) && (parsed.User?.[String(p.UserID)]?.LoginName ?? "").trim().toLowerCase() === ownerLogin.toLowerCase(),
    expired: Boolean(p.Expired),
    tagged: Boolean(p.Tags?.length),
    online: Boolean(p.Online),
    createdAt: Date.parse(p.Created ?? "") || 0,
    lastSeen: Date.parse(p.LastSeen ?? "") || 0,
  }));
}

/** "phone" of "phone.tail00000.ts.net." An iPhone calls itself "localhost", so the tailnet name is the one to show. */
export const shortName = (nodeName: string) => nodeName.split(".")[0];

export function clearWhoisCacheForTests(): void {
  whoisCache.clear();
  whoisInFlight.clear();
}

export function resolveTailscaleBin(): string {
  const candidates = [
    "/usr/local/bin/tailscale",
    "/opt/homebrew/bin/tailscale",
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return "tailscale";
}

export function normalizeRemoteIp(raw: string | undefined | null): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (trimmed.startsWith("::ffff:")) return trimmed.slice(7);
  return trimmed;
}

export function isLoopbackIp(raw: string | undefined | null): boolean {
  const ip = normalizeRemoteIp(raw);
  return Boolean(ip) && (ip === "127.0.0.1" || ip === "::1" || ip === "localhost");
}

export function isTailscaleIpv4(raw: string | undefined | null): boolean {
  const ip = normalizeRemoteIp(raw);
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  // Tailscale CGNAT 100.64.0.0/10
  return nums[0] === 100 && nums[1] >= 64 && nums[1] <= 127;
}

export async function getTailscaleHostInfo(): Promise<TailscaleHostInfo | null> {
  const bin = resolveTailscaleBin();
  try {
    const { stdout } = await execFileAsync(bin, ["status", "--json"], {
      timeout: 3500,
      maxBuffer: 2 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout) as TailscaleStatusJson;
    if (parsed.BackendState && parsed.BackendState !== "Running") return null;
    const ips = parsed.Self?.TailscaleIPs ?? [];
    const ipv4 = ips.find((ip) => isTailscaleIpv4(ip));
    if (!ipv4) return null;
    const uid = parsed.Self?.UserID !== undefined ? String(parsed.Self.UserID) : "";
    // The setting first: a Mac that joined with a tag belongs to "tagged-devices", not to its user.
    const ownerLogin = (process.env.BRIDGE_TAILSCALE_OWNER || parsed.User?.[uid]?.LoginName || "").trim();
    if (!ownerLogin) return null;
    seedWhoisFromStatus(parsed);
    const dnsName = parsed.Self?.DNSName ? parsed.Self.DNSName.replace(/\.$/, "").toLowerCase() : null;
    const shortHost = dnsName ? dnsName.split(".")[0] : null;
    return { ip: ipv4, dnsName, shortHost, ownerLogin, peers: peersFromStatus(parsed, ownerLogin) };
  } catch {
    return null;
  }
}

function startWhoisRefresh(ip: string): Promise<WhoisCacheEntry | null> {
  const existing = whoisInFlight.get(ip);
  if (existing) return existing;
  const bin = resolveTailscaleBin();
  const pending = execFileAsync(bin, ["whois", "--json", ip], {
    timeout: WHOIS_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
  })
    .then(({ stdout }) => {
      const parsed = JSON.parse(stdout) as {
        Node?: { Name?: string; StableID?: string; Hostinfo?: { OS?: string } };
        UserProfile?: { LoginName?: string };
      };
      const loginName = (parsed.UserProfile?.LoginName || "").trim();
      const nodeName = (parsed.Node?.Name || "").replace(/\.$/, "");
      if (!loginName) {
        whoisCache.delete(ip);
        return null;
      }
      const entry: WhoisCacheEntry = { loginName, nodeName, nodeId: parsed.Node?.StableID ?? "", os: parsed.Node?.Hostinfo?.OS ?? "", verifiedAt: Date.now() };
      putWhoisEntry(ip, entry);
      return entry;
    })
    .catch((err: { code?: number | string; killed?: boolean }) => {
      // Explicit peer-not-found exit (rc=1 without timeout kill) clears cache immediately
      const isNotFound = !err.killed && Number(err.code) === 1;
      if (isNotFound) {
        whoisCache.delete(ip);
        return null;
      }
      // Transient CLI timeout/signal: fall back to last verified identity up to grace window
      const prev = whoisCache.get(ip);
      if (prev && Date.now() - prev.verifiedAt < WHOIS_GRACE_TTL_MS) {
        return prev;
      }
      return null;
    })
    .finally(() => {
      whoisInFlight.delete(ip);
    });
  whoisInFlight.set(ip, pending);
  return pending;
}

export async function verifyTailscalePeer(
  rawIp: string | undefined | null,
  expectedOwner: string
): Promise<{ ok: boolean; loginName?: string; nodeName?: string; nodeId?: string; os?: string }> {
  const ip = normalizeRemoteIp(rawIp);
  if (!isTailscaleIpv4(ip) || !expectedOwner) return { ok: false };

  const now = Date.now();
  const cached = whoisCache.get(ip);
  if (cached && now - cached.verifiedAt < WHOIS_FRESH_TTL_MS) {
    return {
      ok: cached.loginName.toLowerCase() === expectedOwner.toLowerCase(),
      loginName: cached.loginName,
      nodeName: cached.nodeName,
      nodeId: cached.nodeId,
      os: cached.os,
    };
  }

  // Stale-while-revalidate: within grace window, return immediately (0ms) and refresh in the background
  if (cached && now - cached.verifiedAt < WHOIS_GRACE_TTL_MS) {
    void startWhoisRefresh(ip);
    return {
      ok: cached.loginName.toLowerCase() === expectedOwner.toLowerCase(),
      loginName: cached.loginName,
      nodeName: cached.nodeName,
      nodeId: cached.nodeId,
      os: cached.os,
    };
  }

  const entry = await startWhoisRefresh(ip);
  if (!entry) return { ok: false };
  return {
    ok: entry.loginName.toLowerCase() === expectedOwner.toLowerCase(),
    loginName: entry.loginName,
    nodeName: entry.nodeName,
    nodeId: entry.nodeId,
    os: entry.os,
  };
}
