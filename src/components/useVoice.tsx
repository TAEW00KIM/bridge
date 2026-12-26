import React, { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "../api";
import { useI18n } from "../i18n";
import { useAppSettings } from "../settingsStore";
import { clock, micBlocker, micProblem, recorderType, VOICE_BITS, VOICE_MAX_SECONDS, type MicProblem } from "../utils/recorder";

type Phase =
  | { at: "idle" }
  | { at: "asking" }
  | { at: "recording"; since: number }
  | { at: "writing" }
  /** `kept`: the recording is still here and can be tried again. */
  | { at: "problem"; text: string; kept: boolean; fix?: "settings" | "work" };

interface Recording {
  threadId: string;
  blob: Blob;
}

const toBase64 = async (blob: Blob) => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
};

/**
 * Recording and writing down for one message box. `onText` gets the words with the session they were spoken in: the
 * user may have moved to another one meanwhile.
 */
export function useVoice({ threadId, onText, httpsUrl, onOpenSettings }: { threadId: string; onText: (threadId: string, text: string) => void; httpsUrl?: string | null; onOpenSettings: () => void }) {
  const { t, lang } = useI18n();
  const { server, updateServer } = useAppSettings();
  const hasKey = Boolean(server?.voice.hasGeminiKey);
  const [phase, setPhase] = useState<Phase>({ at: "idle" });
  const [seconds, setSeconds] = useState(0);
  const recorder = useRef<MediaRecorder | null>(null);
  const kept = useRef<Recording | null>(null);
  const sending = useRef<AbortController | null>(null);
  /** Counts attempts: what an earlier one still brings is ignored. */
  const turn = useRef(0);
  const deliver = useRef(onText);
  deliver.current = onText;

  const micText = useCallback(
    (p: MicProblem) => {
      switch (p) {
        case "insecure":
          return httpsUrl
            ? t(`마이크는 https 주소에서만 쓸 수 있습니다. ${httpsUrl} 에서 열어 주세요.`, `The microphone works on https only. Open ${httpsUrl} instead.`)
            : t("마이크는 https 주소에서만 쓸 수 있습니다. 맥의 Bridge 설정, 고급에서 휴대폰용 https 주소를 켜 주세요.", "The microphone works on https only. Turn on the https address for phones in Bridge settings, Advanced, on the Mac.");
        case "denied":
          return t("마이크가 허용되지 않았습니다. 맥은 시스템 설정의 개인정보 보호 및 보안, 휴대폰은 설정에서 Bridge의 마이크를 켜 주세요.", "The microphone is not allowed. Turn it on for Bridge under Privacy & Security in System Settings on the Mac, or in Settings on the phone.");
        case "missing":
          return t("마이크를 찾지 못했습니다.", "No microphone found.");
        case "unsupported":
          return t("이 브라우저에서는 녹음할 수 없습니다.", "This browser cannot record.");
        default:
          return t("녹음을 시작하지 못했습니다.", "Could not start recording.");
      }
    },
    [httpsUrl, t]
  );

  /** Ends the recorder without writing anything down, and lets go of the microphone. */
  const drop = useCallback(() => {
    const r = recorder.current;
    recorder.current = null;
    if (!r) return;
    r.ondataavailable = null;
    r.onstop = null;
    if (r.state !== "inactive") r.stop();
    for (const track of r.stream.getTracks()) track.stop();
  }, []);

  const cancel = useCallback(() => {
    turn.current += 1;
    drop();
    sending.current?.abort();
    kept.current = null;
    setPhase({ at: "idle" });
  }, [drop]);

  const write = useCallback(async () => {
    const rec = kept.current;
    if (!rec) return;
    const mine = ++turn.current;
    setPhase({ at: "writing" });
    const ac = new AbortController();
    sending.current = ac;
    try {
      const { text } = await api.transcribe({ threadId: rec.threadId, mime: rec.blob.type, dataBase64: await toBase64(rec.blob), lang }, ac.signal);
      if (mine !== turn.current) return;
      kept.current = null;
      setPhase({ at: "idle" });
      deliver.current(rec.threadId, text);
    } catch (ex) {
      if (mine !== turn.current) return;
      const code = ex instanceof ApiError ? ex.data.code : undefined;
      const nothing = code === "nothing_heard";
      if (nothing) kept.current = null;
      setPhase({
        at: "problem",
        text: ex instanceof Error ? ex.message : String(ex),
        kept: !nothing,
        fix: code === "no_key" || code === "bad_key" ? "settings" : code === "work_off" ? "work" : undefined,
      });
    }
  }, [lang]);

  const stop = useCallback(() => {
    const r = recorder.current;
    if (r && r.state !== "inactive") r.stop();
  }, []);

  const start = useCallback(
    async (refusal: Extract<Phase, { at: "problem" }> | null) => {
      const mine = ++turn.current;
      kept.current = null;
      const blocker = micBlocker(window as never);
      if (blocker) return setPhase({ at: "problem", text: micText(blocker), kept: false });
      // Asked for before anyone talks for a minute in vain.
      if (refusal) return setPhase(refusal);
      setPhase({ at: "asking" });
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      } catch (ex) {
        if (mine === turn.current) setPhase({ at: "problem", text: micText(micProblem(ex)), kept: false });
        return;
      }
      if (mine !== turn.current) return stream.getTracks().forEach((track) => track.stop());
      const type = recorderType((x) => MediaRecorder.isTypeSupported(x));
      const parts: Blob[] = [];
      let r: MediaRecorder;
      try {
        r = new MediaRecorder(stream, { ...(type ? { mimeType: type } : {}), audioBitsPerSecond: VOICE_BITS });
        r.ondataavailable = (e) => e.data.size > 0 && parts.push(e.data);
        r.onstop = () => {
          // Also when a call or another app took the microphone: what was said so far is not lost.
          for (const track of stream.getTracks()) track.stop();
          recorder.current = null;
          if (mine !== turn.current) return;
          kept.current = { threadId, blob: new Blob(parts, { type: r.mimeType || type }) };
          void write();
        };
        r.start(1_000);
      } catch {
        stream.getTracks().forEach((track) => track.stop());
        return setPhase({ at: "problem", text: micText("failed"), kept: false });
      }
      recorder.current = r;
      setSeconds(0);
      setPhase({ at: "recording", since: Date.now() });
    },
    [micText, threadId, write]
  );

  // The key was added: nothing to say any more.
  const needsKey = phase.at === "problem" && phase.fix === "settings" && !phase.kept;
  useEffect(() => {
    if (needsKey && hasKey) setPhase({ at: "idle" });
  }, [needsKey, hasKey]);

  const since = phase.at === "recording" ? phase.since : 0;
  useEffect(() => {
    if (!since) return;
    const timer = setInterval(() => {
      const past = (Date.now() - since) / 1000;
      setSeconds(past);
      if (past >= VOICE_MAX_SECONDS) stop();
    }, 250);
    return () => clearInterval(timer);
  }, [since, stop]);
  useEffect(
    () => () => {
      turn.current += 1;
      drop();
    },
    [drop]
  );

  const line = (() => {
    const act = (label: string, onClick: () => void) => (
      <button type="button" className="voice-act" onClick={onClick}>
        {label}
      </button>
    );
    if (phase.at === "recording")
      return (
        <>
          <span className="voice-text">
            {t("녹음 중", "Recording")} <span className="voice-time">{clock(seconds)}</span>
            {seconds > VOICE_MAX_SECONDS - 30 && t(` (${VOICE_MAX_SECONDS / 60}분에 멈춥니다)`, ` (stops at ${VOICE_MAX_SECONDS / 60} minutes)`)}
          </span>
          {act(t("취소", "Cancel"), cancel)}
        </>
      );
    if (phase.at === "asking")
      return (
        <>
          <span className="voice-text">{t("마이크를 켜는 중입니다. 허용을 물으면 허용해 주세요.", "Turning on the microphone. Allow it if you are asked.")}</span>
          {act(t("취소", "Cancel"), cancel)}
        </>
      );
    if (phase.at === "writing")
      return (
        <>
          <span className="voice-text">{t("받아쓰는 중", "Writing it down")}</span>
          {act(t("취소", "Cancel"), cancel)}
        </>
      );
    if (phase.at !== "problem") return null;
    return (
      <>
        <span className="voice-text">{phase.text}</span>
        {phase.fix === "settings" && act(t("설정 열기", "Open settings"), onOpenSettings)}
        {phase.fix === "work" &&
          act(t("켜기", "Turn on"), () => {
            void updateServer({ voice: { workSessions: true } }).then(() => (kept.current ? write() : start(null)));
          })}
        {phase.kept && phase.fix !== "work" && act(t("다시 시도", "Try again"), () => void write())}
        {act(phase.kept ? t("버리기", "Discard") : t("닫기", "Close"), cancel)}
      </>
    );
  })();

  return {
    recording: phase.at === "recording",
    // A recording that could not be written down waits for "try again" or "discard": a new one would replace it.
    busy: phase.at === "asking" || phase.at === "writing" || (phase.at === "problem" && phase.kept),
    start,
    stop,
    line: line && (
      <div className="voice-line" role="status">
        {line}
      </div>
    ),
  };
}
