// Used by every connector.
import net from "node:net";
import { askWaitMinutes } from "../ask-outcome.js";
import type { PermissionRequestItem } from "../types.js";

// Node gives up on each address after 250 ms when a name has both IPv4 and IPv6.
// Telegram is about 260 ms away from Korea, so most connections ended in ETIMEDOUT.
net.setDefaultAutoSelectFamilyAttemptTimeout(3000);

export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export const deadlineNote = () => `${askWaitMinutes()}분 안에 답하지 않으면 실행하지 않고 닫습니다.`;

export const isLoopback = (host: string) => host === "127.0.0.1" || host === "localhost" || host === "[::1]";

/** The service's address, or a stand-in for tests and the demo. Only this machine is accepted, so tokens cannot be sent elsewhere. */
export function standInBase(variable: string, real: string, env: NodeJS.ProcessEnv = process.env): string {
  const raw = env[variable]?.trim();
  if (!raw) return real;
  try {
    const url = new URL(raw);
    if (url.protocol === "http:" && isLoopback(url.hostname)) return url.href.endsWith("/") ? url.href : `${url.href}/`;
  } catch {
    // fall through
  }
  throw new Error(`${variable}는 이 컴퓨터의 http 주소만 쓸 수 있습니다.`);
}

/** An approval's choices with their index. Allowing one time comes first; "all of this kind" is the wider choice. */
export function optionsToShow(req: PermissionRequestItem) {
  const shown = req.options.map((o, i) => ({ o, i })).filter(({ o }) => o.kind !== "hidden");
  shown.sort((a, b) => Number(a.o.kind === "allow_turn") - Number(b.o.kind === "allow_turn"));
  return { shown, cut: shown.length < req.options.length };
}

/** Splits at paragraphs, then lines, and keeps code blocks closed in every part. */
export function splitAnswer(text: string, limit: number, maxParts = 8): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  let reopen = "";
  while (rest) {
    // Room for the closing fence of a part that ends inside a code block.
    const room = limit - reopen.length - 4;
    if (reopen.length + rest.length <= limit) {
      parts.push(reopen + rest);
      break;
    }
    if (parts.length === maxParts - 1) {
      const tail = "\n\n(너무 길어 여기까지만 보냅니다. 전체는 Bridge에 있습니다.)";
      let last = reopen + rest.slice(0, room - tail.length);
      if (openFence(last)) last += "\n```";
      parts.push(last + tail);
      break;
    }
    const head = rest.slice(0, room);
    const cut = [head.lastIndexOf("\n\n"), head.lastIndexOf("\n"), head.lastIndexOf(" ")].find((i) => i > room / 2) ?? safeCut(head);
    let part = reopen + rest.slice(0, cut).trimEnd();
    rest = rest.slice(cut).replace(/^\n+/, "");
    const fence = openFence(part);
    if (fence) part += "\n```";
    reopen = fence ? `${fence}\n` : "";
    parts.push(part);
  }
  return parts;
}

/** Never between the two halves of an emoji. */
function safeCut(head: string): number {
  const last = head.charCodeAt(head.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? head.length - 1 : head.length;
}

/** The opening line of a code block that is still open at the end, or "". */
function openFence(text: string): string {
  let open = "";
  for (const line of text.split("\n")) {
    const m = /^\s*(```[^`]*)$/.exec(line);
    if (m) open = open ? "" : m[1].trim();
  }
  return open;
}
