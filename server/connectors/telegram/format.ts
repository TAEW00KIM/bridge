import type { PermissionRequestItem } from "../../types.js";
import { cleanText, quoteForwarded } from "../../untrusted.js";
import { clip, deadlineNote, optionsToShow } from "../shared.js";
import type { InboundMessage } from "../types.js";

/** A message takes 4,096 characters, counted after the tags are gone. */
export const PART_LIMIT = 3_800;

export const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Bold, strikethrough, links and inline code of one line. Anything unsure stays as typed. */
function inline(line: string): string {
  const codes: string[] = [];
  const held = line.replace(/`([^`]+)`/g, (_, code: string) => `\u0001${codes.push(`<code>${escapeHtml(code)}</code>`) - 1}\u0001`);
  return escapeHtml(held)
    .replace(/!?\[([^\]]+)\]\(([^\s()]+)\)/g, (_, label: string, target: string) =>
      /^https?:\/\//.test(target) ? `<a href="${target.replace(/"/g, "&quot;")}">${label}</a>` : label
    )
    .replace(/\*\*(?=\S)([^*]*[^*\s])\*\*/g, "<b>$1</b>")
    .replace(/~~(?=\S)([^~]*[^~\s])~~/g, "<s>$1</s>")
    .replace(/\u0001(\d+)\u0001/g, (_, i: string) => codes[Number(i)]);
}

/** An answer's Markdown as the few tags Telegram reads. Tables become fixed-width text. */
export function toHtml(markdown: string): string {
  const out: string[] = [];
  let block: string[] | null = null;
  let table: string[] = [];
  const endTable = () => {
    if (table.length > 0) out.push(`<pre>${escapeHtml(table.join("\n"))}</pre>`);
    table = [];
  };
  const endBlock = () => {
    if (block) out.push(`<pre>${escapeHtml(block.join("\n"))}</pre>`);
    block = null;
  };
  for (const line of markdown.replace(/\u0001/g, "").split("\n")) {
    if (/^\s*```/.test(line)) {
      endTable();
      if (block) endBlock();
      else block = [];
    } else if (block) {
      block.push(line);
    } else if (/^\s*\|.*\|\s*$/.test(line)) {
      table.push(line.trim());
    } else {
      endTable();
      const heading = /^#{1,6}\s+(.+)$/.exec(line);
      out.push(heading ? `<b>${inline(heading[1].replace(/\*\*/g, ""))}</b>` : inline(line));
    }
  }
  endTable();
  endBlock();
  return out.join("\n");
}

interface TelegramUser {
  id: number;
  is_bot: boolean;
  /** Of the person's Telegram app, such as "ko" or "en-GB". */
  language_code?: string;
}
export interface TelegramMessage {
  message_id: number;
  date: number;
  chat: { id: number; type: string };
  from?: TelegramUser;
  text?: string;
  media_group_id?: string;
  forward_origin?: unknown;
  voice?: { file_id: string; duration?: number; mime_type?: string };
  [field: string]: unknown;
}
export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: { id: string; from: TelegramUser; message?: { message_id: number; chat: { id: number; type: string } }; data?: string };
}

const MEDIA = ["photo", "document", "video", "audio", "voice", "video_note", "animation", "sticker"];

/** Sortable, starts with Unix seconds, and still names the message. */
export const stamp = (date: number, messageId = 0) => `${date}.${String(messageId).padStart(10, "0")}`;
export const messageIdOf = (ts: string) => Number(ts.split(".")[1]);

/** A direct message from a person, or null. Groups, channels, edits, bots and notices such as "pinned" are not. */
export function readMessage(update: TelegramUpdate): InboundMessage | null {
  const m = update.message;
  if (!m?.from || m.from.is_bot || m.chat.type !== "private" || m.chat.id !== m.from.id) return null;
  const hasFiles = MEDIA.some((k) => m[k] !== undefined);
  if (m.text === undefined && !hasFiles) return null;
  const ts = stamp(m.date, m.message_id);
  return {
    team: "",
    channel: String(m.chat.id),
    ts,
    rootTs: ts,
    userId: String(m.from.id),
    // Forwarded words are someone else's: quoted, and the conversation counts as having read outside text.
    text: m.forward_origin && m.text ? quoteForwarded(m.text) : cleanText(m.text ?? ""),
    hasFiles,
  };
}

export interface Keyboard {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
}
const MAX_CHOICES = 10;

/**
 * An approval or question. `ref` stands for the request in button data, which holds 64 bytes at most.
 * Data: "<ref>:o:<option>" decides, "<ref>:t:<question>:<option>" ticks, "<ref>:s" sends the ticked ones.
 */
export function requestMessage(req: PermissionRequestItem, ref: string, picks: number[][] = []): { html: string; keyboard: Keyboard } {
  const button = (text: string, data: string) => [{ text: clip(text, 60), callback_data: `${ref}:${data}` }];
  const build = (lines: string[], rows: Keyboard["inline_keyboard"]) => ({ html: [...lines, deadlineNote()].join("\n\n"), keyboard: { inline_keyboard: rows } });

  if (req.kind !== "question") {
    const { shown, cut } = optionsToShow(req);
    return build(
      [
        `<b>허용이 필요합니다</b>\n${req.command ? `<pre>${escapeHtml(clip(req.command, 2_500))}</pre>` : escapeHtml(clip(req.title, 1_000))}`,
        ...(cut ? ["명령이 길어 다 보이지 않습니다. 허용은 Bridge에서 해 주세요."] : []),
      ],
      shown.map(({ o, i }) => button(o.label, `o:${i}`))
    );
  }

  const questions = req.questions ?? [];
  const room = Math.floor(3_400 / Math.max(1, questions.length));
  const lines = questions.map((q) => {
    const [head, ...rest] = clip([q.question, ...q.options.filter((o) => o.description).map((o) => `${o.label}: ${o.description}`)].join("\n"), room).split("\n");
    return [`<b>${escapeHtml(head)}</b>`, ...rest.map(escapeHtml)].join("\n");
  });
  if (questions.length === 0 || questions.length > MAX_CHOICES || questions.some((q) => q.options.length === 0 || q.options.length > MAX_CHOICES)) {
    const free = questions.length === 1 && questions[0].allowOther;
    return build([...lines.slice(0, MAX_CHOICES), free ? "답을 글로 적어 주세요." : "여기서는 고를 수 없는 질문입니다. Bridge에서 답해 주세요."], []);
  }
  const [first] = questions;
  if (questions.length === 1 && !first.multiSelect) {
    return build([...lines, ...(first.allowOther ? ["다른 답은 글로 적어 주세요."] : [])], first.options.map((o, i) => button(o.label, `o:${i}`)));
  }
  return build(
    [...lines, "고른 뒤 답 보내기를 눌러 주세요."],
    [
      ...questions.flatMap((q, qi) =>
        q.options.map((o, i) => button(`${picks[qi]?.includes(i) ? "✓ " : ""}${questions.length > 1 ? `${qi + 1}. ` : ""}${o.label}`, `t:${qi}:${i}`))
      ),
      button("답 보내기", "s"),
    ]
  );
}

export type Press = { ref: string } & ({ kind: "option"; option: number } | { kind: "tick"; question: number; option: number } | { kind: "submit" });

export function readPress(data: string): Press | null {
  const m = /^([0-9a-f]{8}):(?:(s)|o:(\d{1,2})|t:(\d{1,2}):(\d{1,2}))$/.exec(data);
  if (!m) return null;
  if (m[2]) return { ref: m[1], kind: "submit" };
  if (m[3] !== undefined) return { ref: m[1], kind: "option", option: Number(m[3]) };
  return { ref: m[1], kind: "tick", question: Number(m[4]), option: Number(m[5]) };
}
