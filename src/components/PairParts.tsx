// What stands around the two columns of a pair: whose column it is and what it does, and the user's words that wait.
import React, { useEffect, useState } from "react";
import type { QueuedMessage } from "../types";
import { useI18n } from "../i18n";

/** Seconds since `since`, as "12초". */
export function Elapsed({ since, format }: { since: string; format: (sec: number) => string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <>{format(Math.max(0, Math.floor((now - (Date.parse(since) || now)) / 1000)))}</>;
}

export const PairHead = React.memo(function PairHead({
  left,
  right,
  main,
  reading,
  since,
  format,
}: {
  left: string;
  right: string;
  main: "idle" | "works" | "waits";
  /** The second agent works and has not written anything yet. */
  reading: boolean;
  /** Since when the second agent works. */
  since: string | null;
  format: (sec: number) => string;
}) {
  const { t } = useI18n();
  return (
    <div className="pair-head">
      <div>
        <span className="pair-name">{left}</span>
        {main !== "idle" && <span className="pair-status">{main === "waits" ? t("기다림", "Waiting") : t("일하는 중", "Working")}</span>}
      </div>
      <div>
        <span className="pair-name">{right}</span>
        {since && (
          <span className="pair-status">
            {reading ? t("읽는 중", "Reading") : t("답하는 중", "Answering")} <Elapsed since={since} format={format} />
          </span>
        )}
      </div>
    </div>
  );
});

/** Said to the second agent, not delivered yet. */
export function HeldWords({
  items,
  name,
  answering,
  onCancel,
  onSend,
}: {
  items: QueuedMessage[];
  name: string;
  answering: boolean;
  onCancel: (id: string) => void;
  onSend: (id: string) => void;
}) {
  const { t } = useI18n();
  return (
    <>
      {items.map((item) => (
        <div key={item.id} className="pair-row">
          <div className="r">
            <span className="only-narrow pair-to">{t(`${name}에게`, `To ${name}`)}</span>
            <div className="user-row">
              <div className="user-bubble">
                <div className="user-bubble-text">{item.prompt}</div>
              </div>
            </div>
            <div className="pair-held">
              {answering ? t(`${name}의 답이 끝나면 전합니다`, `Delivered when ${name} has answered`) : t("아직 전하지 않았습니다", "Not delivered yet")}
              {!answering && (
                <button type="button" className="pair-link" onClick={() => onSend(item.id)}>
                  {t("보내기", "Send")}
                </button>
              )}
              <button type="button" className="pair-link" onClick={() => onCancel(item.id)}>
                {t("취소", "Cancel")}
              </button>
            </div>
          </div>
        </div>
      ))}
    </>
  );
}
