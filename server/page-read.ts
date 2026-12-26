// Reads one public web page as lines of text, for schedules that watch it (watch.ts).
//
// The server does this, not the bot, and the address may lead anywhere: a page can forward, and a name can point at
// this Mac or the home network. So every address is looked up first, has to be a public one, and is the one connected to.

import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import zlib from "node:zlib";
import { cleanText } from "./untrusted.js";

/** What went wrong while looking, in words for the user. */
export class WatchError extends Error {}

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_MOVES = 5;
const TIMEOUT_MS = 15_000;
const MAX_LINES = 4_000;
const MAX_LINE = 400;

const privateV4 = new net.BlockList();
for (const [addr, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) privateV4.addSubnet(addr, bits, "ipv4");
const globalV6 = new net.BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
/** Inside 2000::/3, but not a place of its own: some of them carry an IPv4 address. */
const specialV6 = new net.BlockList();
for (const [addr, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) specialV6.addSubnet(addr, bits, "ipv6");

export function isPublicAddress(address: string): boolean {
  const kind = net.isIP(address);
  if (kind === 4) return !privateV4.check(address, "ipv4") && !isOwn(address);
  return kind === 6 && globalV6.check(address, "ipv6") && !specialV6.check(address, "ipv6") && !isOwn(address);
}
/** This Mac, or a neighbour in one of its networks: at home these have public IPv6 addresses too. */
function isOwn(address: string): boolean {
  const near = new net.BlockList();
  for (const i of Object.values(os.networkInterfaces()).flatMap((list) => list ?? [])) {
    const bits = Number(i.cidr?.split("/")[1] ?? (i.family === "IPv6" ? 128 : 32));
    near.addSubnet(i.address, bits, i.family === "IPv6" ? "ipv6" : "ipv4");
  }
  return near.check(address, net.isIP(address) === 6 ? "ipv6" : "ipv4");
}

/** The address as it is kept, or null when it cannot be a public page. Where the name leads is looked at on reading. */
export function pageUrl(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 2_000) return null;
  let u: URL;
  try {
    u = new URL(v.trim());
  } catch {
    return null;
  }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.port || u.username || u.password) return null;
  const host = u.hostname.replace(/^\[|\]$|\.$/g, "");
  if (net.isIP(host) ? !isPublicAddress(host) : !host.includes(".") || /(?:^|\.)(?:local|localhost|internal|lan|home\.arpa|ts\.net)$/i.test(host)) return null;
  u.hash = "";
  return u.href;
}

export interface PageNet {
  resolve: (host: string) => Promise<dns.LookupAddress[]>;
  isPublic: (address: string) => boolean;
  /** The address to go to, or null. */
  accept: (url: string) => string | null;
}
const realNet: PageNet = {
  resolve: (host) => dns.promises.lookup(host, { all: true }),
  isPublic: isPublicAddress,
  accept: pageUrl,
};

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

async function get(url: string, use: PageNet, signal: AbortSignal): Promise<Answer> {
  const u = new URL(url);
  const found = await use.resolve(u.hostname.replace(/^\[|\]$/g, "")).catch(() => {
    throw new WatchError("페이지의 주소를 찾지 못했습니다.");
  });
  if (found.length === 0 || !found.every((a) => use.isPublic(a.address))) throw new WatchError("누구나 볼 수 있는 웹 주소가 아니라 읽지 않았습니다.");
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const req = (u.protocol === "https:" ? https : http).request(
      u,
      {
        agent: false,
        signal,
        headers: { "User-Agent": "Mozilla/5.0 (compatible; page-watch)", Accept: "text/html,text/plain,application/xhtml+xml,application/xml;q=0.9", "Accept-Encoding": "gzip, br", "Accept-Language": "ko,en;q=0.8" },
        // The addresses just checked: looking the name up again could give another one.
        lookup: (_host, o, cb) => (o.all ? (cb as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, found) : cb(null, found[0].address, found[0].family)),
      },
      (res) => {
        const parts: Buffer[] = [];
        let size = 0;
        res.on("data", (d: Buffer) => {
          size += d.length;
          if (size > MAX_BYTES) return req.destroy(new WatchError("페이지가 너무 커서 읽지 않았습니다."));
          parts.push(d);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts) }));
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function unpack(a: Answer): Buffer {
  const how = String(a.headers["content-encoding"] ?? "").trim().toLowerCase();
  try {
    if (how === "gzip" || how === "x-gzip") return zlib.gunzipSync(a.body, { maxOutputLength: MAX_BYTES * 2 });
    if (how === "br") return zlib.brotliDecompressSync(a.body, { maxOutputLength: MAX_BYTES * 2 });
  } catch {
    throw new WatchError("페이지의 내용을 풀지 못했습니다.");
  }
  if (how && how !== "identity") throw new WatchError("페이지의 내용을 풀지 못했습니다.");
  return a.body;
}

function decode(body: Buffer, type: string): string {
  const named = /charset=["']?([\w-]+)/i.exec(type)?.[1] ?? /<meta[^>]{0,200}?charset=["']?([\w-]+)/i.exec(body.subarray(0, 2_048).toString("latin1"))?.[1] ?? "utf-8";
  try {
    return new TextDecoder(named).decode(body);
  } catch {
    return new TextDecoder().decode(body);
  }
}

/** The page's text, one entry for each line a reader would see. */
export async function readPage(url: string, use: PageNet = realNet): Promise<string[]> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const late = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new WatchError("페이지가 제때 답하지 않았습니다.")), { once: true }));
  late.catch(() => {});
  const read = async () => {
    let at = use.accept(url);
    for (let moves = 0; at; moves++) {
      const a = await get(at, use, signal);
      if ([301, 302, 303, 307, 308].includes(a.status) && a.headers.location) {
        if (moves >= MAX_MOVES) throw new WatchError("페이지가 다른 주소로 계속 넘겨 읽지 못했습니다.");
        const to = URL.canParse(a.headers.location, at) ? new URL(a.headers.location, at) : null;
        // Nobody on the way may change what an https page says.
        if (to?.protocol === "http:" && at.startsWith("https:")) throw new WatchError("페이지가 암호화되지 않은 주소로 넘겨 읽지 않았습니다.");
        at = to && use.accept(to.href);
        continue;
      }
      if (a.status !== 200) throw new WatchError(`페이지가 ${a.status}로 답해 읽지 못했습니다.`);
      const type = String(a.headers["content-type"] ?? "text/html").toLowerCase();
      if (!/^\s*(?:text\/|application\/(?:xhtml\+|rss\+|atom\+)?xml|application\/json)/.test(type)) throw new WatchError("글로 된 페이지가 아닙니다.");
      const text = decode(unpack(a), type);
      const lines = /^\s*(?:text\/plain|application\/json)/.test(type) ? tidy(text) : pageLines(text);
      if (lines.join("").length < 20) throw new WatchError("페이지에서 글을 찾지 못했습니다. 로그인이 필요하거나 화면을 나중에 그리는 페이지일 수 있습니다.");
      return lines;
    }
    throw new WatchError("누구나 볼 수 있는 웹 주소가 아니라 읽지 않았습니다.");
  };
  try {
    return await Promise.race([read(), late]);
  } catch (err) {
    if (err instanceof WatchError) throw err;
    throw new WatchError(signal.aborted ? "페이지가 제때 답하지 않았습니다." : "페이지에 연결하지 못했습니다.");
  }
}

const tidy = (text: string) =>
  cleanText(text)
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim().slice(0, MAX_LINE))
    .filter(Boolean)
    .slice(0, MAX_LINES);

/** Elements whose inside is not for reading. */
const SKIPPED = new Set(["script", "style", "noscript", "svg", "template", "iframe", "textarea", "select"]);
const INLINE = new Set(["a", "abbr", "b", "bdi", "bdo", "cite", "code", "data", "del", "em", "font", "i", "img", "ins", "kbd", "label", "mark", "q", "s", "samp", "small", "span", "strong", "sub", "sup", "time", "u", "var", "wbr"]);
const CELL = new Set(["td", "th"]);
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", middot: "·", hellip: "...", ndash: "-", mdash: "-", copy: "(c)", lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"', bull: "-" };

const entities = (text: string) =>
  text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (all, name: string) => {
    if (name[0] !== "#") return NAMED[name.toLowerCase()] ?? all;
    const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : all;
  });

/** Goes over the page once, from front to back: patterns over a hostile page could take the server minutes. */
export function pageLines(html: string): string[] {
  const low = html.toLowerCase();
  // Some letters grow when lowered, and every place after them would be off.
  const same = low.length === html.length ? low : html;
  let out = "";
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open < 0) {
      out += html.slice(at).replace(/\s+/g, " ");
      break;
    }
    out += html.slice(at, open).replace(/\s+/g, " ");
    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      if (end < 0) break;
      at = end + 3;
      continue;
    }
    if (html.startsWith("<![CDATA[", open)) {
      const end = html.indexOf("]]>", open);
      out += html.slice(open + 9, end < 0 ? undefined : end).replace(/\s+/g, " ");
      if (end < 0) break;
      at = end + 3;
      continue;
    }
    const name = /^<\/?([a-z][a-z0-9:-]{0,30})/i.exec(html.slice(open, open + 34))?.[1].toLowerCase();
    if (!name && html[open + 1] !== "!" && html[open + 1] !== "?") {
      out += "<";
      at = open + 1;
      continue;
    }
    const end = html.indexOf(">", open);
    if (end < 0) break;
    at = end + 1;
    if (!name) continue;
    if (SKIPPED.has(name) && html[open + 1] !== "/" && html[end - 1] !== "/") {
      const close = same.indexOf(`</${name}`, at);
      if (close < 0) break;
      at = close;
      continue;
    }
    out += INLINE.has(name) ? "" : CELL.has(name) ? " " : "\n";
  }
  return tidy(entities(out));
}
