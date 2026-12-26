import React, { useEffect, useState } from "react";
import { api } from "../api";
import { useI18n } from "../i18n";
import type { HermesPreview } from "../types";
import { scheduleWhen } from "../utils/botText";

export interface HermesChoice {
  folder: string;
  digest: string;
  skills: string[];
  user: boolean;
}

interface HermesImportProps {
  onChoice: (choice: HermesChoice | null) => void;
  /** The profile's folder name, offered as the bot's name. */
  onName: (name: string) => void;
}

const num = (n: number) => n.toLocaleString("en-US");

function Part({ title, note, children }: { title: string; note?: string; children?: React.ReactNode }) {
  return (
    <section className="bot-section">
      <h3>
        <span>{title}</span>
        {note && <span className="bot-count">{note}</span>}
      </h3>
      {children}
    </section>
  );
}

/** Picks a Hermes profile folder and shows what a new bot would take from it before anything is made. */
export function HermesImport({ onChoice, onName }: HermesImportProps) {
  const { t, lang } = useI18n();
  const [profiles, setProfiles] = useState<Array<{ name: string; folder: string }>>([]);
  const [folder, setFolder] = useState("");
  const [preview, setPreview] = useState<HermesPreview | null>(null);
  const [skills, setSkills] = useState<string[]>([]);
  const [user, setUser] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    api.listHermesProfiles().then((r) => setProfiles(r.profiles)).catch(() => {});
  }, []);
  useEffect(() => {
    onChoice(preview ? { folder: preview.folder, digest: preview.digest, skills, user: user && preview.userAdded > 0 && preview.userFits } : null);
  }, [preview, skills, user, onChoice]);

  const read = async (target: string) => {
    if (!target.trim() || busy) return;
    setBusy(true);
    setErr("");
    setPreview(null);
    try {
      const p = await api.previewHermes(target.trim());
      setSkills(p.skills.filter((s) => !s.stock).map((s) => s.name));
      setUser(true);
      setPreview(p);
      onName(p.name);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
    } finally {
      setBusy(false);
    }
  };

  const own = preview?.skills.filter((s) => !s.stock) ?? [];
  const stock = preview?.skills.filter((s) => s.stock) ?? [];
  const skillLine = (s: HermesPreview["skills"][number]) => (
    <label key={s.name} className="set-check bot-import-skill">
      <input type="checkbox" checked={skills.includes(s.name)} onChange={(e) => setSkills((cur) => (e.target.checked ? [...cur, s.name] : cur.filter((n) => n !== s.name)))} />
      <span>
        {s.name}
        <span className="bot-row-sub">{s.description}</span>
        {s.missingTools.length > 0 && (
          <span className="bot-row-sub bot-import-note">{t(`Bridge에 없는 도구를 씁니다: ${s.missingTools.join(", ")}`, `Uses tools Bridge does not have: ${s.missingTools.join(", ")}`)}</span>
        )}
        {s.skippedFiles > 0 && <span className="bot-row-sub">{t(`딸린 파일 ${s.skippedFiles}개는 들어오지 않습니다.`, `${s.skippedFiles} attached file(s) stay behind.`)}</span>}
      </span>
    </label>
  );

  return (
    <>
      <div className="set-row stack">
        <div className="set-row-text">
          <div className="set-row-label">{t("Hermes 프로필 폴더", "Hermes profile folder")}</div>
          <div className="set-row-desc">
            {t("원본은 읽기만 합니다. 비밀번호나 토큰이 든 설정 파일은 열지 않고, 비밀값이 섞인 줄과 파일은 가져오지 않습니다.", "The folder is only read. Settings files with passwords or tokens are not opened, and lines or files with credentials stay behind.")}
          </div>
        </div>
        <span className="bot-import-folder">
          <input
            className="set-text"
            list="hermes-profiles"
            aria-label={t("Hermes 프로필 폴더", "Hermes profile folder")}
            placeholder="~/.hermes/profiles/..."
            spellCheck={false}
            value={folder}
            onChange={(e) => setFolder(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              e.preventDefault();
              void read(folder);
            }}
          />
          <datalist id="hermes-profiles">
            {profiles.map((p) => (
              <option key={p.folder} value={p.folder}>
                {p.name}
              </option>
            ))}
          </datalist>
          <button type="button" className="set-btn" disabled={busy || !folder.trim()} onClick={() => void read(folder)}>
            {t("내용 보기", "Preview")}
          </button>
        </span>
        {err && <div className="set-error">{err}</div>}
      </div>
      {preview && (
        <div className="bot-import">
          <Part title={t("역할", "Role")} note={t(`${num(preview.role.length)}자`, `${num(preview.role.length)} characters`)}>
            {preview.role ? <div className="bot-file bot-import-text">{preview.role}</div> : <p className="bot-empty">{t("적힌 역할이 없습니다.", "No role written.")}</p>}
          </Part>
          <Part title={t("기억", "Memory")} note={t(`${num(preview.memory.length)}자`, `${num(preview.memory.length)} characters`)}>
            {preview.memory ? <div className="bot-file bot-import-text">{preview.memory}</div> : <p className="bot-empty">{t("적힌 기억이 없습니다.", "No memory written.")}</p>}
          </Part>
          <Part title={t("사용자 정보", "About you")}>
            {preview.userAdded === 0 ? (
              <p className="bot-empty">{t("더할 것이 없습니다.", "Nothing to add.")}</p>
            ) : (
              <>
                <div className="bot-file bot-import-text">{preview.user.join("\n")}</div>
                {preview.userFits ? (
                  <label className="set-check">
                    <input type="checkbox" checked={user} onChange={(e) => setUser(e.target.checked)} />
                    <span>{t(`모든 봇이 함께 보는 사용자 정보에 ${preview.userAdded}개를 더합니다`, `Add ${preview.userAdded} item(s) to what every bot knows about you`)}</span>
                  </label>
                ) : (
                  <p className="bot-err">{t("지금 사용자 정보와 합치면 상한을 넘어 들어오지 않습니다.", "Stays behind: together with what is there now it is over the limit.")}</p>
                )}
              </>
            )}
          </Part>
          <Part title={t("스킬", "Skills")} note={preview.skills.length > 0 ? t(`${preview.skills.length}개 가운데 ${skills.length}개`, `${skills.length} of ${preview.skills.length}`) : undefined}>
            {preview.skills.length === 0 && <p className="bot-empty">{t("스킬이 없습니다.", "No skills.")}</p>}
            {own.map(skillLine)}
            {stock.length > 0 && (
              <details className="bot-import-stock">
                <summary>{t(`Hermes에 들어 있던 스킬 ${stock.length}개`, `${stock.length} skill(s) that came with Hermes`)}</summary>
                {stock.map(skillLine)}
              </details>
            )}
          </Part>
          <Part title={t("예약", "Schedules")} note={preview.schedules.length > 0 ? t("모두 꺼진 채로 들어옵니다", "All switched off") : undefined}>
            {preview.schedules.length === 0 && <p className="bot-empty">{t("옮길 예약이 없습니다.", "No schedules to bring.")}</p>}
            {preview.schedules.map((s, i) => (
              <div key={i} className="bot-row-item">
                <div className="bot-row-main bot-row-open bot-import-schedule">
                  <span className="bot-row-title">{s.name}</span>
                  <span className="bot-row-state">{scheduleWhen(s, lang)}</span>
                  <span className="bot-row-sub clamp">{s.prompt}</span>
                  {s.notes.length > 0 && <span className="bot-row-sub bot-import-note">{`${s.notes.join(". ")}.`}</span>}
                </div>
              </div>
            ))}
          </Part>
          {(preview.left.length > 0 || preview.dropped > 0) && (
            <Part title={t("들어오지 않는 것", "Stays behind")}>
              {preview.left.map((l, i) => (
                <p key={i} className="bot-empty">
                  {l}
                </p>
              ))}
              {preview.dropped > 0 && <p className="bot-empty">{t(`비밀값으로 보이는 ${preview.dropped}줄.`, `${preview.dropped} line(s) that look like credentials.`)}</p>}
            </Part>
          )}
        </div>
      )}
    </>
  );
}
