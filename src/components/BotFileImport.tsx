import React, { useEffect, useState } from "react";
import { api } from "../api";
import { useI18n } from "../i18n";
import type { BotFilePreview } from "../types";
import { scheduleWhen } from "../utils/botText";

export interface BotFileChoice {
  text: string;
  skills: string[];
}

/** Opens a bot file and shows everything in it before a bot is made: someone else may have written it. */
export function BotFileImport({ onChoice, onOpened }: { onChoice: (choice: BotFileChoice | null) => void; onOpened: (name: string, mark: string) => void }) {
  const { t, lang } = useI18n();
  const [text, setText] = useState("");
  const [preview, setPreview] = useState<BotFilePreview | null>(null);
  const [skills, setSkills] = useState<string[]>([]);
  const [err, setErr] = useState("");

  useEffect(() => {
    onChoice(preview ? { text, skills } : null);
  }, [preview, text, skills, onChoice]);

  const open = async (file: File | undefined) => {
    if (!file) return;
    setErr("");
    setPreview(null);
    try {
      const raw = await file.text();
      const p = await api.previewBotFile(raw);
      setText(raw);
      setSkills([]);
      setPreview(p);
      onOpened(p.name, p.mark);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
    }
  };

  return (
    <>
      <div className="set-row stack">
        <div className="set-row-text">
          <div className="set-row-label">{t("봇 파일", "Bot file")}</div>
          <div className="set-row-desc">{t("다른 사람이 만든 파일이면 역할과 예약에 적힌 말을 읽어 보고 만드세요. 봇은 거기 적힌 대로 일합니다.", "If someone else made it, read the role and the schedules first. The bot does what they say.")}</div>
        </div>
        <input className="bot-file-input" type="file" accept=".json,application/json" aria-label={t("봇 파일", "Bot file")} onChange={(e) => void open(e.target.files?.[0])} />
        {err && <div className="set-error">{err}</div>}
      </div>
      {preview && (
        <div className="bot-import">
          <section className="bot-section">
            <h3>
              <span>{t("역할", "Role")}</span>
            </h3>
            {preview.role ? <div className="bot-file bot-import-text">{preview.role}</div> : <p className="bot-empty">{t("적힌 역할이 없습니다.", "No role written.")}</p>}
          </section>
          {preview.values.length > 0 && (
            <section className="bot-section">
              <h3>
                <span>{t("만든 뒤에 채울 값", "To fill in afterwards")}</span>
              </h3>
              <p className="bot-empty">{preview.values.map((v) => v.label).join(", ")}</p>
            </section>
          )}
          {preview.schedules.length > 0 && (
            <section className="bot-section">
              <h3>
                <span>{t("예약", "Schedules")}</span>
                <span className="bot-count">{t("모두 꺼진 채로 들어옵니다", "All switched off")}</span>
              </h3>
              {preview.schedules.map((s, i) => (
                <div key={i} className="bot-row-item">
                  <div className="bot-row-main bot-row-open bot-import-schedule">
                    <span className="bot-row-title">{s.name}</span>
                    <span className="bot-row-state">{scheduleWhen(s, lang)}</span>
                    <span className="bot-row-sub">{s.prompt}</span>
                  </div>
                </div>
              ))}
            </section>
          )}
          {preview.skills.length > 0 && (
            <section className="bot-section">
              <h3>
                <span>{t("스킬", "Skills")}</span>
                <span className="bot-count">{t("읽어 보고 고른 것만 들어옵니다", "Only the ones you pick after reading")}</span>
              </h3>
              {preview.skills.map((s) => (
                <div key={s.name}>
                  <label className="set-check bot-import-skill">
                    <input type="checkbox" checked={skills.includes(s.name)} onChange={(e) => setSkills((cur) => (e.target.checked ? [...cur, s.name] : cur.filter((n) => n !== s.name)))} />
                    <span>
                      {s.name}
                      <span className="bot-row-sub">{s.description}</span>
                    </span>
                  </label>
                  <details className="bot-import-stock">
                    <summary>{t("내용 보기", "Read it")}</summary>
                    <div className="bot-file bot-skill-text">{s.content}</div>
                  </details>
                </div>
              ))}
            </section>
          )}
        </div>
      )}
    </>
  );
}
