import type { PermissionRequestItem } from "../../types.js";
import { clip, deadlineNote, optionsToShow } from "../shared.js";
import type { InboundAction, InboundMessage } from "../types.js";

/** markdown_text takes 12,000 characters. Shorter parts stay readable on a phone. */
export const PART_LIMIT = 8_000;

/** Slack escapes only these three in text it parses. */
export const escapeText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** What the person typed, from Slack's markup: links, mentions and escapes. */
export function readText(raw: string, botUserId: string): string {
  return raw
    .replace(/<([^<>]+)>/g, (_, inner: string) => {
      const [target, label] = inner.split(/\|(.*)/s);
      if (target.startsWith("@")) return target === `@${botUserId}` ? "" : `@${label || target.slice(1)}`;
      if (target.startsWith("#")) return `#${label || target.slice(1)}`;
      if (target.startsWith("!")) return `@${label || target.slice(1)}`;
      const plain = target.replace(/^(?:mailto|tel):/, "");
      return !label || label === plain || target.endsWith(label) ? plain : `${label} (${target})`;
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}

interface SlackMessage {
  type?: string;
  subtype?: string;
  channel_type?: string;
  channel?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
  files?: unknown[];
}

/** Written by a person: plain, with a file, or a thread reply also sent to the channel. Edits, deletions and notices are not. */
const PERSON_SUBTYPES = new Set(["file_share", "thread_broadcast"]);

/** A direct message from a person, or null. The same rule reads live events and history. */
export function readMessage(m: SlackMessage, ctx: { team: string; botUserId: string; channel?: string; eventId?: string }): InboundMessage | null {
  const channel = ctx.channel ?? m.channel;
  if (m.type !== "message" || !channel || !m.user || !m.ts || !/^\d+\.\d+$/.test(m.ts)) return null;
  if (!ctx.channel && m.channel_type !== "im") return null;
  if (m.bot_id || m.user === ctx.botUserId) return null;
  if (m.subtype && !PERSON_SUBTYPES.has(m.subtype)) return null;
  return {
    team: ctx.team,
    channel,
    ts: m.ts,
    rootTs: m.thread_ts ?? m.ts,
    userId: m.user,
    text: readText(m.text ?? "", ctx.botUserId),
    hasFiles: m.subtype === "file_share" || (m.files?.length ?? 0) > 0,
    eventId: ctx.eventId,
  };
}

const BUTTON = "bridge_pick";
const SUBMIT = "bridge_submit";
const MAX_CHOICES = 10;

/** An approval or question as Block Kit. `text` is the notification line. */
export function requestBlocks(req: PermissionRequestItem): { text: string; blocks: unknown[] } {
  const section = (text: string) => ({ type: "section", text: { type: "mrkdwn", text: clip(text, 3000) } });
  const note = (text: string) => ({ type: "context", elements: [{ type: "mrkdwn", text }] });
  const button = (label: string, value: unknown, action: string, style?: "primary" | "danger") => ({
    type: "button",
    action_id: action,
    text: { type: "plain_text", text: clip(label, 75) },
    value: JSON.stringify(value),
    ...(style ? { style } : {}),
  });
  const deadline = note(deadlineNote());

  if (req.kind !== "question") {
    const { shown, cut } = optionsToShow(req);
    return {
      text: `허용이 필요합니다: ${escapeText(req.title)}`,
      blocks: [
        section(`*허용이 필요합니다*\n${req.command ? `\`\`\`${escapeText(clip(req.command.replace(/```/g, "'''"), 2500))}\`\`\`` : escapeText(req.title)}`),
        ...(cut ? [note("명령이 길어 다 보이지 않습니다. 허용은 Bridge에서 해 주세요.")] : []),
        {
          type: "actions",
          elements: shown.map(({ o, i }) =>
            button(o.label, { r: req.id, o: i }, `${BUTTON}_${i}`, o.kind.includes("reject") || o.kind.includes("deny") ? "danger" : undefined)
          ),
        },
        deadline,
      ],
    };
  }

  const questions = req.questions ?? [];
  const text = `답이 필요합니다: ${escapeText(req.title)}`;
  const describe = (q: (typeof questions)[number]) =>
    [`*${escapeText(q.question)}*`, ...q.options.filter((o) => o.description).map((o) => `${escapeText(o.label)}: ${escapeText(o.description!)}`)].join("\n");
  if (questions.length === 0 || questions.some((q) => q.options.length === 0 || q.options.length > MAX_CHOICES)) {
    const free = questions.length === 1 && questions[0].allowOther;
    return { text, blocks: [...questions.map((q) => section(describe(q))), note(free ? "답을 이 스레드에 적어 주세요." : "여기서는 고를 수 없는 질문입니다. Bridge에서 답해 주세요."), deadline] };
  }
  const [first] = questions;
  if (questions.length === 1 && !first.multiSelect) {
    return {
      text,
      blocks: [
        section(describe(first)),
        { type: "actions", elements: first.options.map((o, i) => button(o.label, { r: req.id, o: i }, `${BUTTON}_${i}`)) },
        ...(first.allowOther ? [note("다른 답은 이 스레드에 적어 주세요.")] : []),
        deadline,
      ],
    };
  }
  return {
    text,
    blocks: [
      ...questions.flatMap((q, qi) => [
        section(describe(q)),
        {
          type: "actions",
          block_id: `q${qi}`,
          elements: [
            {
              type: q.multiSelect ? "checkboxes" : "radio_buttons",
              action_id: "pick",
              options: q.options.map((o, i) => ({ text: { type: "plain_text", text: clip(o.label, 75) }, value: String(i) })),
            },
          ],
        },
      ]),
      { type: "actions", elements: [button("답 보내기", { r: req.id }, SUBMIT, "primary")] },
      deadline,
    ],
  };
}

/** A button press from requestBlocks, or null for anything else (choosing a radio button also sends a payload). */
export function readAction(payload: Record<string, unknown>): InboundAction | null {
  const p = payload as {
    type?: string;
    user?: { id?: string };
    container?: { message_ts?: string; channel_id?: string };
    actions?: Array<{ action_id?: string; value?: string }>;
    state?: { values?: Record<string, Record<string, { selected_option?: { value?: string } | null; selected_options?: Array<{ value?: string }> }>> };
  };
  const act = p.actions?.[0];
  const channel = p.container?.channel_id;
  const messageTs = p.container?.message_ts;
  if (p.type !== "block_actions" || !p.user?.id || !channel || !messageTs || !act?.value) return null;
  let value: { r?: unknown; o?: unknown };
  try {
    value = JSON.parse(act.value) as typeof value;
  } catch {
    return null;
  }
  if (typeof value.r !== "string") return null;
  const base = { channel, messageTs, userId: p.user.id, requestId: value.r };
  if (act.action_id?.startsWith(BUTTON) && Number.isInteger(value.o)) return { ...base, choice: { option: value.o as number } };
  if (act.action_id !== SUBMIT) return null;
  const answers: number[][] = [];
  for (const [block, fields] of Object.entries(p.state?.values ?? {})) {
    const index = /^q(\d+)$/.exec(block)?.[1];
    if (index === undefined) continue;
    const pick = fields.pick;
    const values = pick?.selected_options ?? (pick?.selected_option ? [pick.selected_option] : []);
    answers[Number(index)] = values.map((v) => Number(v.value)).filter(Number.isInteger);
  }
  return { ...base, choice: { answers } };
}
