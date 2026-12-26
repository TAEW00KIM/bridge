// Speech to text for the microphone in the message box and for Telegram voice messages.
// The sound goes to Google and nowhere else: it is kept in memory only, and neither it nor the text is logged.
// Documentation: https://aistudio.google.com/docs/speech-to-text (read 2026-12-23).

import { isLoopback, standInBase } from "./connectors/shared.js";
import type { BridgeDB } from "./db.js";
import { redactSecrets } from "./secrets.js";
import { getSettings } from "./settings.js";

const MODEL = "gemini-transcribe-1";
const DEFAULT_BASE = "https://generativelanguage.googleapis.com/";
/** Longest recording. The window stops there by itself (src/utils/recorder.ts has the same number). */
export const VOICE_MAX_SECONDS = 5 * 60;
/** Five minutes at 128 kbit/s are 4.8 MB. A request may hold 20 MB, base64 included. */
export const VOICE_MAX_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 45_000;
/** The service takes 1,000. */
const MAX_TERMS = 500;
const MAX_TERM_LENGTH = 40;

/** What recorders give: Safari mp4, Chromium webm, Telegram ogg. All were tried against the service as they are. */
const TYPES = new Set(["audio/mp4", "audio/m4a", "audio/aac", "audio/webm", "audio/ogg", "audio/wav", "audio/mpeg"]);

export type VoiceProblem = "no_key" | "work_off" | "bad_audio" | "too_long" | "bad_key" | "no_credit" | "busy" | "offline" | "nothing_heard" | "failed";

/** `message` is said to the user as it is. */
export class VoiceError extends Error {
  constructor(readonly code: VoiceProblem, message: string) {
    super(message);
  }
}

const SAID: Record<VoiceProblem, string> = {
  no_key: "받아쓰기에 쓸 Gemini 키가 없습니다. Bridge 설정의 음성에 넣어 주세요.",
  work_off: "회사 그룹의 세션에서는 음성 받아쓰기가 꺼져 있습니다. 켜면 녹음한 소리가 Google로 전송됩니다.",
  bad_audio: "녹음한 소리를 읽지 못했습니다.",
  too_long: `한 번에 ${VOICE_MAX_SECONDS / 60}분까지만 받아쓸 수 있습니다.`,
  bad_key: "Gemini 키가 맞지 않습니다. Bridge 설정의 음성에서 확인해 주세요.",
  no_credit: "Gemini 잔액이 부족합니다.",
  busy: "Gemini가 바쁘거나 사용 한도에 걸렸습니다. 잠시 뒤 다시 시도해 주세요.",
  offline: "Google에 닿지 못했거나 답이 늦습니다.",
  nothing_heard: "알아들은 말이 없습니다.",
  failed: "받아쓰지 못했습니다.",
};
export const voiceError = (code: VoiceProblem) => new VoiceError(code, SAID[code]);

/** Why no sound may leave from here, or null. `work`: company work went through this session or bot. */
export function voiceRefusal(work: boolean): VoiceProblem | null {
  const s = getSettings().voice;
  if (work && !s.workSessions) return "work_off";
  return s.geminiKey ? null : "no_key";
}

/** Goes to the agent with words that were spoken in a messenger, where nobody read them over before sending. */
export const HEARD_NOTE =
  "[음성을 받아쓴 글이라 잘못 들었을 수 있습니다. 삭제, 배포, 푸시, 발송, 결제처럼 되돌리기 어려운 일은 실행하기 전에 무엇을 하려는지 말하고 한 번 확인하세요.]";

/**
 * Names the speech is likely to contain. Nothing that belongs to company work: not its projects, nor sessions and
 * bots it went through, whichever session is speaking.
 */
export function voiceTerms(db: BridgeDB): string[] {
  const names = [
    ...db.listProjects().filter((p) => !db.isWorkProject(p.id)).map((p) => p.name),
    ...db.listBots().filter((b) => !db.isWorkBot(b.id)).map((b) => b.name),
    ...db.listThreads().filter((t) => !t.archived && !db.isWorkThread(t.id)).map((t) => t.title),
  ];
  const out = new Set<string>();
  for (const raw of names) {
    const name = raw.replace(/\s+/g, " ").trim();
    // Longer ones are sentences (a session is first named after its first message), not names.
    if (name !== "New session" && name.length >= 2 && name.length <= MAX_TERM_LENGTH && redactSecrets(name) === name) out.add(name);
    if (out.size >= MAX_TERMS) break;
  }
  return [...out];
}

/** Tests never reach the real service. */
function apiBase(): string {
  const base = standInBase("BRIDGE_GEMINI_API_BASE", DEFAULT_BASE);
  if (process.env.NODE_TEST_CONTEXT && !isLoopback(new URL(base).hostname)) throw new Error("테스트에서는 Google에 접속하지 않습니다.");
  return base;
}

function problemOf(status: number, body: string): VoiceProblem {
  if (status === 401 || status === 403 || (status === 400 && /API_KEY|api key/i.test(body))) return "bad_key";
  if (status === 402) return "no_credit";
  if (status === 429 || status >= 500) return "busy";
  return status === 400 ? "bad_audio" : "failed";
}

/**
 * The spoken words, or a VoiceError. `lang`: the language of the speaker's screen. Korean is named to the service;
 * for any other it finds out by itself, which is what it does when no language is given.
 */
export async function transcribe(db: BridgeDB, audio: Buffer, mime: string, opts: { timeoutMs?: number; lang?: string } = {}): Promise<string> {
  const key = getSettings().voice.geminiKey;
  if (!key) throw voiceError("no_key");
  const type = mime.split(";")[0].trim().toLowerCase();
  if (audio.length === 0 || !TYPES.has(type)) throw voiceError("bad_audio");
  if (audio.length > VOICE_MAX_BYTES) throw voiceError("too_long");
  const terms = voiceTerms(db);
  const base = apiBase();
  let status: number;
  let text: string;
  try {
    const res = await fetch(`${base}v1beta/interactions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        model: MODEL,
        // Otherwise Google keeps the recording and the answer.
        store: false,
        input: [{ type: "audio", data: audio.toString("base64"), mime_type: type }],
        generation_config: { transcription_config: { ...(/^ko\b/i.test(opts.lang ?? "") ? { language_codes: ["ko-KR"] } : {}), ...(terms.length > 0 ? { custom_vocabulary: terms } : {}) } },
      }),
      redirect: "error",
      signal: AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS),
    });
    status = res.status;
    text = await res.text();
  } catch {
    throw voiceError("offline");
  }
  if (status !== 200) {
    const problem = problemOf(status, text);
    console.warn(`[voice] ${problem} (${status})`);
    throw voiceError(problem);
  }
  let answer: { status?: string; steps?: Array<{ content?: Array<{ type?: string; text?: string }> }> };
  try {
    answer = JSON.parse(text);
  } catch {
    throw voiceError("failed");
  }
  if (answer.status && answer.status !== "completed") throw voiceError("failed");
  const said = (answer.steps ?? []).flatMap((s) => s.content ?? []).map((c) => c.text ?? "").join("").trim();
  if (!said) throw voiceError("nothing_heard");
  return said;
}
