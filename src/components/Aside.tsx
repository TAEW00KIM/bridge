import React from "react";
import ReactMarkdown from "react-markdown";
import { useI18n } from "../i18n";
import { MARKDOWN_PLUGINS } from "../utils/markdownPlugins";

export interface AsideState {
  threadId: string;
  question: string;
  answer?: string;
  error?: string;
}

/** One question next to the running work and its answer. Closed, it is gone: nothing of it is kept. */
export function Aside({ aside, onClose }: { aside: AsideState; onClose: () => void }) {
  const { t } = useI18n();
  return (
    <section className="aside-answer" aria-label={t("곁가지 질문", "Side question")} aria-live="polite">
      <div className="aside-head">
        <span>{t(`곁가지 질문: ${aside.question}`, `Side question: ${aside.question}`)}</span>
        <button type="button" className="session-line" onClick={onClose}>
          {t("닫기", "Close")}
        </button>
      </div>
      {aside.answer ? (
        <div className="md-body">
          <ReactMarkdown remarkPlugins={MARKDOWN_PLUGINS}>{aside.answer}</ReactMarkdown>
        </div>
      ) : (
        <div className="set-row-desc">{aside.error || t("답을 기다립니다. 작업은 계속 돕니다.", "Waiting for the answer. The work goes on.")}</div>
      )}
    </section>
  );
}
