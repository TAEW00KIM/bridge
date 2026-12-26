// The microphone in the message box, apart from React: what can go wrong before a recording, and putting text in.

/** Longest recording, as on the server (server/voice.ts). It stops there by itself and is written down. */
export const VOICE_MAX_SECONDS = 5 * 60;

/** Speech needs no more, and five minutes stay small enough to send from a phone. */
export const VOICE_BITS = 48_000;

/** Safari records mp4 only, Chromium webm. */
export const recorderType = (supported: (type: string) => boolean): string =>
  ["audio/webm;codecs=opus", "audio/mp4", "audio/webm", "audio/ogg;codecs=opus"].find(supported) ?? "";

export type MicProblem = "insecure" | "unsupported" | "denied" | "missing" | "failed";

/** Why this page cannot record at all, or null. Browsers hide the microphone from pages that are not https. */
export function micBlocker(w: { isSecureContext: boolean; navigator: { mediaDevices?: unknown }; MediaRecorder?: unknown }): MicProblem | null {
  if (!w.isSecureContext) return "insecure";
  return w.navigator.mediaDevices && w.MediaRecorder ? null : "unsupported";
}

export function micProblem(err: unknown): MicProblem {
  const name = err instanceof Error || (typeof DOMException !== "undefined" && err instanceof DOMException) ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "denied";
  return name === "NotFoundError" || name === "OverconstrainedError" ? "missing" : "failed";
}

/** Puts spoken words where the caret is, a space away from what is there. Replaces nothing but a selection. */
export function insertSpoken(value: string, start: number, end: number, spoken: string): { value: string; caret: number } {
  const before = value.slice(0, start);
  const after = value.slice(end);
  // The sentence goes on after the caret: its own mark stays, not a second one.
  const words = /^[.,!?)]/.test(after) ? spoken.trim().replace(/[.,!?]+$/, "") : spoken.trim();
  const piece = `${before && !/\s$/.test(before) ? " " : ""}${words}${after && !/^[\s.,!?)]/.test(after) ? " " : ""}`;
  return { value: before + piece + after, caret: before.length + piece.length };
}

export const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
