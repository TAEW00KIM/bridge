import React, { useEffect, useState } from "react";
import { api } from "../api";
import { useI18n } from "../i18n";
import type { Interruption } from "../types";

type T = ReturnType<typeof useI18n>["t"];

function cause(i: Interruption, t: T): string {
  switch (i.reason) {
    case "network":
      return t("연결이 끊겨 작업이 멈췄습니다.", "The connection was lost and the work stopped.");
    case "limit":
      return t("사용량 한도에 걸려 작업이 멈췄습니다.", "The work stopped at the usage limit.");
    case "exit":
      return t("실행하던 프로그램이 꺼져 작업이 멈췄습니다.", "The program running the work ended.");
    default:
      return t("앱이 다시 시작되어 작업이 멈췄습니다.", "The app started again and the work stopped.");
  }
}

function next(i: Interruption, t: T, lang: string): string {
  const at = new Date(i.due_at);
  const today = at.toDateString() === new Date().toDateString();
  const time = at.toLocaleString(lang === "ko" ? "ko-KR" : "en-US", { ...(today ? {} : { month: "long", day: "numeric" }), hour: "2-digit", minute: "2-digit" });
  if (i.state === "waiting") {
    if (!i.due_at) return t("앞의 실행이 아직 끝나지 않아, 끝나는 대로 이어 갑니다.", "The earlier run is still ending. It goes on as soon as that is done.");
    if (i.due_at - Date.now() < 60_000) return t("곧 저절로 이어 갑니다.", "It goes on by itself in a moment.");
    return t(`${time}에 저절로 이어 갑니다.`, `It goes on by itself at ${time}.`);
  }
  switch (i.why) {
    case "tool":
      return i.tool
        ? t(`이 작업을 하던 중이라 끝났는지 알 수 없습니다: ${i.tool}`, `This was under way, so it may or may not be done: ${i.tool}`)
        : t("앞의 실행이 아직 남아 있는지 알 수 없습니다.", "The earlier run may still be there.");
    case "approval":
      return t("승인이나 답을 기다리던 중이었습니다.", "It was waiting for your approval or answer.");
    case "again":
      return t("두 번 이어 봤지만 또 멈췄습니다.", "It went on twice and stopped again.");
    case "old":
      return t("멈춘 지 오래되어 저절로 잇지 않았습니다.", "That was long ago, so it did not go on by itself.");
    case "limit":
      return i.due_at > Date.now()
        ? t(`한도는 ${time}에 풀립니다.`, `The limit ends at ${time}.`)
        : t("한도가 언제 풀리는지 알 수 없습니다.", "It is not known when the limit ends.");
    case "no-session":
      return t("에이전트에 남은 대화가 없어 한 일을 다시 확인해야 합니다.", "The agent has no record of what it did and has to check.");
    default:
      return "";
  }
}

/** One line at the end of the conversation, while work that was cut off lies there. */
export function CutLine({ threadId, running }: { threadId: string; running: boolean }) {
  const { t, lang } = useI18n();
  const [cut, setCut] = useState<{ threadId: string; i: Interruption | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    setError("");
    const load = () => api.getInterruption(threadId).then((r) => alive && setCut({ threadId, i: r.interruption })).catch(() => {});
    void load();
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ threadId: string; interruption: Interruption | null }>).detail;
      if (d.threadId === threadId) setCut({ threadId, i: d.interruption });
    };
    window.addEventListener("bridge:interruption", on);
    return () => {
      alive = false;
      window.removeEventListener("bridge:interruption", on);
    };
    // Asked again when a run ends: an event may have been missed while the page was away.
  }, [threadId, running]);
  const i = cut?.threadId === threadId ? cut.i : null;
  if (!i || running) return null;
  const act = (job: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    job()
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="cut-line" role="status">
      <span>{[cause(i, t), next(i, t, lang), error].filter(Boolean).join(" ")}</span>
      <span className="set-inline">
        <button type="button" className="set-btn" disabled={busy} onClick={() => act(() => api.resumeRun(threadId))}>
          {i.state === "waiting" ? t("지금 잇기", "Go on now") : i.why === "tool" ? t("확인하고 잇기", "Check and go on") : t("이어 하기", "Go on")}
        </button>
        <button type="button" className="set-btn" disabled={busy} onClick={() => act(() => api.dropInterruption(threadId))}>
          {t("그만두기", "Leave it")}
        </button>
      </span>
    </div>
  );
}
