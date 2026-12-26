import React, { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { useI18n } from "../i18n";
import type { BotDetail, BotFileGroup, BotFileVersion, BotNeed, BotValue, ScheduleRecord, TelegramView, ThreadRecord } from "../types";
import { telegramGap } from "../utils/connectors";
import { conditionText, dayName, lastResultText, lineChanges, nextWhen, scheduleWhen, shortWhen, taskStateText, watchText } from "../utils/botText";
import { formatPermOptionLabel } from "../utils/permLabel";

interface BotPanelProps {
  botId: string;
  /** The conversation on screen. Its own approvals are already shown above the message box. */
  threadId: string;
  /** Changes whenever sessions changed on the server. */
  threads: ThreadRecord[];
  onSelectThread: (id: string) => void;
  onNewConversation: () => void;
  onEditBot: () => void;
}

const errText = (ex: unknown) => (ex instanceof Error ? ex.message : String(ex));

function Section({ title, action, children }: { title: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="bot-section">
      <h3>
        <span>{title}</span>
        {action}
      </h3>
      {children}
    </section>
  );
}

function Act({ children, quiet, ...rest }: { quiet?: boolean } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" className={`bot-act${quiet ? " quiet" : ""}`} {...rest}>
      {children}
    </button>
  );
}

function NeedRow({ need, onSelectThread, onDone }: { need: BotNeed; onSelectThread: (id: string) => void; onDone: () => void }) {
  const { t, lang } = useI18n();
  const [err, setErr] = useState("");
  const run = (p: Promise<unknown>) => void p.then(onDone).catch((ex) => setErr(errText(ex)));
  return (
    <div className="bot-row-item">
      <div className="bot-row-main">
        <div className="bot-row-title">{need.title}</div>
        <div className="bot-row-sub">{need.threadTitle}</div>
        <div className="bot-acts">
          {need.kind === "permission" && need.request ? (
            need.request.options.map((opt) => (
              <Act key={opt.optionId} quiet={!opt.kind.includes("allow")} onClick={() => run(api.resolvePermission(need.threadId, need.id, opt.optionId))}>
                {formatPermOptionLabel(opt.label, lang)}
              </Act>
            ))
          ) : (
            <Act onClick={() => onSelectThread(need.threadId)}>
              {need.kind === "question" ? t("답하러 가기", "Answer") : t("세션 열기", "Open session")}
            </Act>
          )}
        </div>
        {err && <div className="bot-err">{err}</div>}
      </div>
    </div>
  );
}

/** One note or skill the bot wants to keep. Shown as the lines it would change, because that is what is being agreed to. */
function ProposalRow({ botId, item, onSelectThread, onDone }: { botId: string; item: BotDetail["proposals"][number]; onSelectThread: (id: string) => void; onDone: () => void }) {
  const { t } = useI18n();
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const decide = (action: "save" | "discard") => {
    setBusy(true);
    setErr("");
    api
      .decideBotProposal(botId, item.id, action)
      .then(onDone)
      .catch((ex) => setErr(errText(ex)))
      .finally(() => setBusy(false));
  };
  const diff = lineChanges(item.before, item.next);
  const most = all ? Infinity : PROPOSAL_LINES;
  const removed = diff.removed.slice(0, most);
  const added = diff.added.slice(0, most);
  const hidden = diff.removed.length + diff.added.length - removed.length - added.length;
  const what =
    item.file === "user"
      ? t("사용자 정보에 적기(모든 봇이 봄)", "Add to About you (every bot reads it)")
      : item.file === "memory"
        ? t("기억에 적기", "Add to memory")
        : item.next
          ? t(`스킬 ${item.file.slice(6)} 적기`, `Save the skill ${item.file.slice(6)}`)
          : t(`스킬 ${item.file.slice(6)} 지우기`, `Delete the skill ${item.file.slice(6)}`);
  return (
    <div className="bot-row-item">
      <div className="bot-row-main">
        <div className="bot-row-title">{what}</div>
        {item.note && <div className="bot-row-sub">{item.note}</div>}
        <div className="bot-history-item bot-proposal">
          {removed.map((l, i) => (
            <del key={`r${i}`}>{l}</del>
          ))}
          {added.map((l, i) => (
            <ins key={`a${i}`}>{l}</ins>
          ))}
        </div>
        {(item.error || err) && <div className="bot-err">{err || item.error}</div>}
        <div className="bot-acts">
          {hidden > 0 ? (
            // Nothing is agreed to unseen.
            <Act onClick={() => setAll(true)}>{t(`${hidden}줄 더 보기`, `Show ${hidden} more lines`)}</Act>
          ) : (
            !item.error && (
              <Act disabled={busy} onClick={() => decide("save")}>
                {t("저장", "Save")}
              </Act>
            )
          )}
          <Act quiet disabled={busy} onClick={() => decide("discard")}>
            {t("버리기", "Discard")}
          </Act>
          <Act quiet onClick={() => onSelectThread(item.threadId)}>
            {t("대화 보기", "Open conversation")}
          </Act>
        </div>
      </div>
    </div>
  );
}

function ScheduleForm({ botId, asks, initial, onClose, onSaved, onEditBot }: { onEditBot: () => void; botId: string; /** The bot asks before it runs commands. */ asks: boolean; initial: ScheduleRecord | null; onClose: () => void; onSaved: () => void }) {
  const { t, lang } = useI18n();
  const [name, setName] = useState(initial?.name ?? "");
  const [prompt, setPrompt] = useState(initial?.prompt ?? "");
  const [daily, setDaily] = useState(initial ? Boolean(initial.daily_time) : true);
  const [time, setTime] = useState(initial?.daily_time ?? "09:00");
  const [minutes, setMinutes] = useState(String(initial?.daily_time ? 60 : (initial?.interval_minutes ?? 60)));
  const [days, setDays] = useState<number[]>(initial?.days ? initial.days.split(",").map(Number) : [1, 2, 3, 4, 5, 6, 7]);
  const [hours, setHours] = useState(Boolean(initial?.window_start));
  const [from, setFrom] = useState(initial?.window_start ?? "09:00");
  const [to, setTo] = useState(initial?.window_end ?? "18:00");
  const [conditions, setConditions] = useState<string[]>(initial?.conditions?.split(",") ?? []);
  const [place, setPlace] = useState(initial?.place ?? "");
  const [watch, setWatch] = useState<string>(initial?.watch ?? "");
  const [watchUrl, setWatchUrl] = useState(initial?.watch_url ?? "");
  const [always, setAlways] = useState(Boolean(initial?.watch_always));
  const [slack, setSlack] = useState(false);
  /** undefined until read, so that nothing is said about a connection that may be fine. */
  const [telegram, setTelegram] = useState<{ view: TelegramView | undefined }>();
  const [err, setErr] = useState("");
  const gap = !watch && place === "telegram" && telegram ? telegramGap(telegram.view, lang) : "";
  const missing = gap !== "";
  useEffect(() => {
    let alive = true;
    const read = () =>
      api
        .getConnectors()
        .then((r) => {
          if (!alive) return;
          setSlack(r.connectors.some((c) => c.id === "slack" && c.state !== "off"));
          setTelegram({ view: r.telegram.find((v) => v.botId === botId) });
        })
        .catch(() => {});
    void read();
    // The user is off doing what the line below asks for: notice when it is done.
    const timer = missing ? setInterval(() => !document.hidden && void read(), 3_000) : undefined;
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [botId, missing]);
  const toggle = <T,>(list: T[], item: T, on: boolean) => (on ? [...list, item] : list.filter((x) => x !== item));
  const messengerName = { slack: t("슬랙", "Slack"), telegram: t("텔레그램", "Telegram") };
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const windowed = !daily && hours;
    const body = {
      name: name.trim() || prompt.trim().slice(0, 28),
      prompt: prompt.trim(),
      daily_time: daily ? time : null,
      interval_minutes: daily ? 1440 : Math.min(10080, Math.max(5, Number(minutes) || 60)),
      days: days.length === 7 ? null : [...days].sort().join(","),
      window_start: windowed ? from : null,
      window_end: windowed ? to : null,
      conditions: conditions.join(",") || null,
      place: (watch ? "fresh" : place || null) as ScheduleRecord["place"],
      watch: (watch || null) as ScheduleRecord["watch"],
      watch_url: watch === "page" ? watchUrl.trim() : null,
      watch_always: Boolean(watch) && always,
    };
    try {
      if (initial) await api.updateSchedule(initial.id, body);
      else await api.createSchedule({ ...body, bot_id: botId });
      onSaved();
    } catch (ex) {
      setErr(errText(ex));
    }
  };
  return (
    <form className="bot-edit" onSubmit={(e) => void save(e)}>
      <input className="set-text set-text-full" placeholder={t("이름", "Name")} aria-label={t("예약 이름", "Schedule name")} value={name} onChange={(e) => setName(e.target.value)} />
      <textarea className="set-text set-text-full bot-textarea" rows={3} placeholder={t("그때 시킬 일", "What to do then")} aria-label={t("시킬 일", "Task")} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
      <div className="set-inline bot-when">
        <select className="set-select" aria-label={t("주기", "Repeat")} value={daily ? "daily" : "interval"} onChange={(e) => setDaily(e.target.value === "daily")}>
          <option value="daily">{t("정한 시각에", "At a time")}</option>
          <option value="interval">{t("일정 간격", "Every few minutes")}</option>
        </select>
        {daily ? (
          <input className="set-text" type="time" required aria-label={t("시각", "Time")} value={time} onChange={(e) => setTime(e.target.value)} />
        ) : (
          <span className="set-number">
            <input type="number" min={5} max={10080} aria-label={t("간격(분)", "Interval (min)")} style={{ width: 76 }} value={minutes} onChange={(e) => setMinutes(e.target.value)} />
            <span className="set-unit">{t("분마다", "min")}</span>
          </span>
        )}
      </div>
      <fieldset className="bot-days" aria-label={t("요일", "Days")}>
        {[1, 2, 3, 4, 5, 6, 7].map((d) => (
          <label key={d} className="set-check">
            <input type="checkbox" checked={days.includes(d)} onChange={(e) => setDays((cur) => toggle(cur, d, e.target.checked))} />
            <span>{dayName(d, lang)}</span>
          </label>
        ))}
      </fieldset>
      {!daily && (
        <>
          <label className="set-check">
            <input type="checkbox" checked={hours} onChange={(e) => setHours(e.target.checked)} />
            <span>{t("정한 시간대에만", "Only between certain hours")}</span>
          </label>
          {hours && (
            <div className="bot-hours">
              <input className="set-text" type="time" required aria-label={t("시작", "From")} value={from} onChange={(e) => setFrom(e.target.value)} />
              <span className="set-unit">{t("부터", "to")}</span>
              <input className="set-text" type="time" required aria-label={t("끝", "To")} value={to} onChange={(e) => setTo(e.target.value)} />
              {lang === "ko" && <span className="set-unit">까지</span>}
            </div>
          )}
        </>
      )}
      {(["active", "commits"] as const).map((c) => (
        <label key={c} className="set-check">
          <input type="checkbox" checked={conditions.includes(c)} onChange={(e) => setConditions((cur) => toggle(cur, c, e.target.checked))} />
          <span>{conditionText(c, lang)}</span>
        </label>
      ))}
      <label className="bot-place">
        <span>{t("먼저 살필 것", "Look at first")}</span>
        <select className="set-select" value={watch} onChange={(e) => setWatch(e.target.value)}>
          <option value="">{t("없음", "Nothing")}</option>
          <option value="sessions">{t("남은 세션", "Unfinished sessions")}</option>
          <option value="repo">{t("깃허브 저장소", "GitHub repository")}</option>
          <option value="page">{t("웹 페이지", "Web page")}</option>
        </select>
      </label>
      {watch === "page" && (
        <input className="set-text set-text-full" type="url" required placeholder="https://" aria-label={t("살필 페이지 주소", "Address of the page")} value={watchUrl} onChange={(e) => setWatchUrl(e.target.value)} />
      )}
      {watch && (
        <label className="set-check">
          <input type="checkbox" checked={always} onChange={(e) => setAlways(e.target.checked)} />
          <span>{t("새로 생긴 것이 없어도 매번 정리", "Sum up every time, also when nothing is new")}</span>
        </label>
      )}
      {watch ? (
        <p className="bot-empty">{t("살핀 것은 실행마다 새 대화에서, 읽기만 하는 권한으로 정리합니다.", "Each time in a new conversation, where the bot may only read.")}</p>
      ) : (
        <label className="bot-place">
          <span>{t("실행할 대화", "Runs in")}</span>
          <select className="set-select" value={place} onChange={(e) => setPlace(e.target.value)}>
            <option value="">{t("기본 대화", "Main conversation")}</option>
            <option value="fresh">{t("실행마다 새 대화", "A new one each time")}</option>
            {(["telegram", "slack"] as const)
              .filter((m) => m === "telegram" || slack || place === m)
              .map((m) => (
                <option key={m} value={m}>
                  {t(`${messengerName[m]} 대화(결과가 거기로 감)`, `${messengerName[m]} (results go there)`)}
                </option>
              ))}
          </select>
        </label>
      )}
      {gap && (
        <p className="bot-empty">
          {gap}{" "}
          <Act onClick={onEditBot}>{t("봇 설정 열기", "Open bot settings")}</Act>
        </p>
      )}
      {asks && (
        <p className="bot-empty">
          {t(
            "이 봇은 명령을 실행하기 전에 묻습니다. 자리에 없으면 승인할 때까지 멈춰 있으니, 예약을 맡길 때는 봇 설정의 권한을 '자동'으로 두는 편이 낫습니다.",
            "This bot asks before it runs commands and waits for you while you are away. For scheduled work, 'Auto' in the bot settings suits better."
          )}
        </p>
      )}
      {err && <div className="bot-err">{err}</div>}
      <div className="bot-acts">
        <button type="submit" className="bot-act" disabled={!prompt.trim() || days.length === 0}>
          {t("저장", "Save")}
        </button>
        <Act quiet onClick={onClose}>
          {t("취소", "Cancel")}
        </Act>
      </div>
    </form>
  );
}

function ScheduleRow({ s, onChanged, onEdit }: { s: ScheduleRecord; onChanged: () => void; onEdit: () => void }) {
  const { t, lang } = useI18n();
  const [open, setOpen] = useState(false);
  const [msg, setMsg] = useState("");
  const run = (p: Promise<unknown>) => void p.then(onChanged).catch((ex) => setMsg(errText(ex)));
  const result = lastResultText(s, lang);
  const condition = [watchText(s, lang), conditionText(s.conditions, lang)].filter(Boolean).join(", ");
  return (
    <div className="bot-row-item">
      <div className="bot-row-main">
        <button type="button" className="bot-row-open" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <span className="bot-row-title">{s.name}</span>
          <span className="bot-row-state">{s.enabled ? scheduleWhen(s, lang) : t("꺼짐", "Off")}</span>
          <span className={`bot-row-sub${open ? "" : " clamp"}`}>{s.prompt}</span>
        </button>
        {result && (s.last_result === "failed" || open) && <div className={s.last_result === "failed" ? "bot-err" : "bot-row-sub"}>{result}</div>}
        {open && (
          <>
            {condition && <div className="bot-row-sub">{condition}</div>}
            <div className="bot-row-sub">
              {!s.enabled && `${scheduleWhen(s, lang)}. `}
              {s.last_run_at ? t(`마지막 실행 ${shortWhen(s.last_run_at, lang)}`, `Last run ${shortWhen(s.last_run_at, lang)}`) : t("아직 실행한 적이 없습니다", "Has not run yet")}
              {s.next_run_at && t(`, 다음 ${nextWhen(s.next_run_at, lang)}`, `, next ${nextWhen(s.next_run_at, lang)}`)}
            </div>
            <div className="bot-acts">
              <Act
                onClick={() => {
                  setMsg("");
                  run(
                    api.runScheduleNow(s.id).then((r) => {
                      if (r.reason === "nothing_new") return;
                      if (r.skipped) setMsg(t("지금 일하는 중이라 실행하지 않았습니다.", "Not run: the bot is busy right now."));
                    })
                  );
                }}
              >
                {t("지금 실행", "Run now")}
              </Act>
              <Act onClick={() => run(api.updateSchedule(s.id, { enabled: !s.enabled }))}>{s.enabled ? t("끄기", "Turn off") : t("켜기", "Turn on")}</Act>
              <Act quiet onClick={onEdit}>
                {t("고치기", "Edit")}
              </Act>
              <Act
                quiet
                onClick={() => {
                  if (window.confirm(t(`예약 "${s.name}"을 지울까요?`, `Delete the schedule "${s.name}"?`))) run(api.deleteSchedule(s.id));
                }}
              >
                {t("지우기", "Delete")}
              </Act>
            </div>
          </>
        )}
        {msg && <div className="bot-err">{msg}</div>}
      </div>
    </div>
  );
}

/** Lines of one change shown at most: a new skill can be long. */
const DIFF_LINES = 30;
const PROPOSAL_LINES = 12;
const num = (n: number) => n.toLocaleString("en-US");

function HistoryList({ botId, group, version, onChanged }: { botId: string; group: BotFileGroup; version: string; onChanged: () => void }) {
  const { t, lang } = useI18n();
  const [loaded, setLoaded] = useState<{ version: string; items: BotFileVersion[] } | null>(null);
  const [err, setErr] = useState("");
  const items = loaded?.items;
  useEffect(() => {
    let alive = true;
    api
      .getBotHistory(botId, group)
      .then((r) => alive && setLoaded({ version, items: r.versions }))
      .catch((ex) => alive && setErr(errText(ex)));
    return () => {
      alive = false;
    };
  }, [botId, group, version]);
  const who = (v: BotFileVersion) =>
    v.by === "user"
      ? t("내가 고침", "Changed by you")
      : v.by === "file"
        ? t("파일에서 고침", "Changed on disk")
        : group === "user" && v.bot
          ? t(`${v.bot} 봇이 고침`, `Changed by ${v.bot}`)
          : t("봇이 고침", "Changed by the bot");
  if (err) return <div className="bot-err">{err}</div>;
  if (!items) return null;
  if (items.length === 0) return <p className="bot-empty">{t("바뀐 내역이 없습니다.", "No changes yet.")}</p>;
  return (
    <div className="bot-history">
      {items.map((v) => {
        const diff = lineChanges(v.previous, v.content);
        const removed = diff.removed.slice(0, DIFF_LINES);
        const added = diff.added.slice(0, DIFF_LINES);
        const hidden = diff.removed.length + diff.added.length - removed.length - added.length;
        return (
          <div key={v.id} className="bot-history-item">
            <div className="bot-history-head">
              <span>
                {group === "skills" && `${v.file.slice(6)}: `}
                {who(v)}, {shortWhen(v.at, lang)}
              </span>
              <Act
                quiet
                // The list is one change behind until it is read again: a click now would undo the wrong one.
                disabled={loaded?.version !== version}
                onClick={() => {
                  setErr("");
                  api.revertBotFile(botId, v.id).then(onChanged).catch((ex) => setErr(errText(ex)));
                }}
              >
                {t("이 변경 전으로", "Go back before this")}
              </Act>
            </div>
            {v.note && <div className="bot-row-sub">{v.note}</div>}
            {removed.map((l, i) => (
              <del key={`r${i}`}>{l}</del>
            ))}
            {added.map((l, i) => (
              <ins key={`a${i}`}>{l}</ins>
            ))}
            {hidden > 0 && <div className="bot-row-sub">{t(`${hidden}줄 더 있음`, `${hidden} more lines`)}</div>}
          </div>
        );
      })}
    </div>
  );
}

function FileSection({ botId, file, text, limit, onChanged }: { botId: string; file: "role" | "memory" | "user"; text: string; limit: number; onChanged: () => void }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<string | null>(null);
  const [history, setHistory] = useState(false);
  const [msg, setMsg] = useState("");
  const [all, setAll] = useState(false);
  const title = file === "role" ? t("역할", "Role") : file === "user" ? t("사용자 정보", "About you") : t("기억", "Memory");
  const long = text.length > 1_200;
  const save = () => {
    if (draft === null) return;
    setMsg("");
    api
      .writeBotFile(botId, file, draft)
      .then((r) => {
        setDraft(null);
        if (r.dropped > 0) setMsg(t(`비밀값으로 보이는 ${r.dropped}줄은 저장하지 않았습니다.`, `${r.dropped} line(s) that look like credentials were not saved.`));
        onChanged();
      })
      .catch((ex) => setMsg(errText(ex)));
  };
  return (
    <Section
      title={title}
      action={
        draft === null && (
          <span className="bot-head-acts">
            <Act quiet onClick={() => setHistory((v) => !v)}>
              {history ? t("내역 닫기", "Hide changes") : t("바뀐 내역", "Changes")}
            </Act>
            <Act quiet onClick={() => setDraft(text)}>
              {t("고치기", "Edit")}
            </Act>
          </span>
        )
      }
    >
      {draft !== null ? (
        <div className="bot-edit">
          <textarea className="set-text set-text-full bot-textarea" rows={10} aria-label={title} value={draft} autoFocus onChange={(e) => setDraft(e.target.value)} />
          <div className="bot-acts">
            <Act disabled={draft.trim().length > limit && draft.length >= text.length} onClick={save}>
              {t("저장", "Save")}
            </Act>
            <Act quiet onClick={() => setDraft(null)}>
              {t("취소", "Cancel")}
            </Act>
            <span className="bot-count">
              {num(draft.trim().length)} / {num(limit)}
            </span>
          </div>
        </div>
      ) : text ? (
        <>
          <div className="bot-file">{long && !all ? `${text.slice(0, 900).trimEnd()}...` : text}</div>
          <div className="bot-acts">
            {long && (
              <Act quiet onClick={() => setAll((v) => !v)}>
                {all ? t("줄이기", "Show less") : t("모두 보기", "Show all")}
              </Act>
            )}
            <span className="bot-count">
              {t(`${num(text.length)}자, 상한 ${num(limit)}자`, `${num(text.length)} of ${num(limit)} characters`)}
            </span>
          </div>
        </>
      ) : (
        <p className="bot-empty">
          {file === "role"
            ? t("무엇을 맡는지 적어 두면 새 대화마다 이 역할로 시작합니다.", "Write what this bot looks after. Every new conversation starts with it.")
            : file === "user"
              ? t("부르는 말이나 일하는 방식처럼 모든 봇이 함께 알아 둘 것을 적습니다.", "What every bot should know about you, such as how you like to work.")
              : t("대화에서 알게 된 것 가운데 다음에도 필요한 것을 봇이 여기에 적습니다.", "The bot writes down what it will need again.")}
        </p>
      )}
      {text.length > limit && draft === null && (
        <div className="bot-err">
          {t(`${limit.toLocaleString("en-US")}자를 넘어 뒷부분은 봇에게 전해지지 않습니다. 줄여 주세요.`, `Over ${limit.toLocaleString("en-US")} characters: the bot does not see the rest. Please shorten it.`)}
        </div>
      )}
      {msg && <div className="bot-err">{msg}</div>}
      {history && draft === null && <HistoryList botId={botId} group={file} version={text} onChanged={onChanged} />}
    </Section>
  );
}

function SkillRow({ botId, skill, limit, onChanged }: { botId: string; skill: BotDetail["skills"][number]; limit: number; onChanged: () => void }) {
  const { t, lang } = useI18n();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [msg, setMsg] = useState("");
  const file = `skill:${skill.name}`;
  useEffect(() => {
    if (!open) return;
    let alive = true;
    api
      .readBotFile(botId, file)
      .then((r) => alive && setText(r.content))
      .catch((ex) => alive && setMsg(errText(ex)));
    return () => {
      alive = false;
    };
  }, [open, botId, file, skill.updatedAt]);
  const save = (content: string) => {
    setMsg("");
    api
      .writeBotFile(botId, file, content)
      .then((r) => {
        setDraft(null);
        if (r.dropped > 0) setMsg(t(`비밀값으로 보이는 ${r.dropped}줄은 저장하지 않았습니다.`, `${r.dropped} line(s) that look like credentials were not saved.`));
        onChanged();
      })
      .catch((ex) => setMsg(errText(ex)));
  };
  return (
    <div className="bot-row-item">
      <div className="bot-row-main">
        <button type="button" className="bot-row-open" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <span className="bot-row-title">{skill.name}</span>
          <span className="bot-row-state">{shortWhen(skill.updatedAt, lang)}</span>
          <span className={`bot-row-sub${open ? "" : " clamp"}`}>{skill.description}</span>
        </button>
        {open &&
          text !== null &&
          (draft !== null ? (
            <div className="bot-edit">
              <textarea className="set-text set-text-full bot-textarea" rows={12} aria-label={skill.name} value={draft} autoFocus onChange={(e) => setDraft(e.target.value)} />
              <div className="bot-acts">
                <Act disabled={!draft.trim() || draft.trim().length > limit} onClick={() => save(draft)}>
                  {t("저장", "Save")}
                </Act>
                <Act quiet onClick={() => setDraft(null)}>
                  {t("취소", "Cancel")}
                </Act>
              </div>
            </div>
          ) : (
            <>
              <div className="bot-file bot-skill-text">{text.replace(/^---\n[\s\S]*?\n---\s*/, "")}</div>
              <div className="bot-acts">
                <Act onClick={() => setDraft(text)}>{t("고치기", "Edit")}</Act>
                <Act
                  quiet
                  onClick={() => {
                    if (window.confirm(t(`스킬 "${skill.name}"을 지울까요? 바뀐 내역에서 되살릴 수 있습니다.`, `Delete the skill "${skill.name}"? You can bring it back from the changes.`))) save("");
                  }}
                >
                  {t("지우기", "Delete")}
                </Act>
              </div>
            </>
          ))}
        {msg && <div className="bot-err">{msg}</div>}
      </div>
    </div>
  );
}

/** What differs from person to person, as a form. The lines themselves (which values there are) are edited as text. */
function ValuesSection({ botId, values, text, onChanged }: { botId: string; values: BotValue[]; text: string; onChanged: () => void }) {
  const { t } = useI18n();
  const compose = (list: BotValue[]) => list.map((v) => `${v.label}${v.required ? " (필수)" : ""}: ${v.value}`.trimEnd()).join("\n");
  const [draft, setDraft] = useState<BotValue[] | null>(null);
  const [form, setForm] = useState<string | null>(null);
  const [msg, setMsg] = useState("");
  const missing = values.filter((v) => v.required && !v.value);
  const save = (text: string) => {
    setMsg("");
    api
      .writeBotFile(botId, "values", text)
      .then((r) => {
        setDraft(null);
        setForm(null);
        if (r.dropped > 0) setMsg(t(`비밀값으로 보이는 ${r.dropped}줄은 저장하지 않았습니다.`, `${r.dropped} line(s) that look like credentials were not saved.`));
        onChanged();
      })
      .catch((ex) => setMsg(errText(ex)));
  };
  const idle = draft === null && form === null;
  // Lines that are not values (the file was edited on disk): filling in the form would drop them.
  const stray = text.split("\n").filter((l) => l.trim()).length !== values.length;
  return (
    <Section
      title={t("내 값", "Your values")}
      action={
        idle && (
          <span className="bot-head-acts">
            <Act quiet onClick={() => setForm(text)}>
              {t("양식 고치기", "Edit form")}
            </Act>
            {values.length > 0 && !stray && (
              <Act quiet onClick={() => setDraft(values)}>
                {t("채우기", "Fill in")}
              </Act>
            )}
          </span>
        )
      }
    >
      {idle && values.length === 0 && (
        <p className="bot-empty">{t("이름, 팀, 폴더처럼 사람마다 다른 값을 역할과 따로 적어 둡니다. 봇을 파일로 내보낼 때 빠집니다.", "Things that differ from person to person, kept apart from the role. Left out when the bot is exported.")}</p>
      )}
      {idle && values.length > 0 && (
        <dl className="bot-values">
          {values.map((v) => (
            <React.Fragment key={v.label}>
              <dt>{v.label}</dt>
              <dd>{v.value || <span className="bot-count">{t("비어 있음", "Empty")}</span>}</dd>
            </React.Fragment>
          ))}
        </dl>
      )}
      {idle && stray && <div className="bot-err">{t("\"이름: 값\"으로 읽을 수 없거나 이름이 겹친 줄이 있습니다. 양식 고치기에서 고쳐 주세요.", "Some lines are not \"name: value\" or repeat a name. Please fix them under Edit form.")}</div>}
      {idle && missing.length > 0 && <div className="bot-err">{t("필수 값이 비어 있어 봇이 일을 시작하기 전에 물어봅니다.", "Required values are empty: the bot asks for them before it starts.")}</div>}
      {draft !== null && (
        <form
          className="bot-edit"
          onSubmit={(e) => {
            e.preventDefault();
            save(compose(draft));
          }}
        >
          {draft.map((v, i) => (
            <label key={v.label} className="bot-value">
              <span>{v.required ? t(`${v.label} (필수)`, `${v.label} (required)`) : v.label}</span>
              <input className="set-text set-text-full" value={v.value} onChange={(e) => setDraft(draft.map((x, n) => (n === i ? { ...x, value: e.target.value } : x)))} />
            </label>
          ))}
          <p className="bot-empty">{t("비밀번호와 토큰은 적지 마세요.", "Do not write passwords or tokens here.")}</p>
          <div className="bot-acts">
            <button type="submit" className="bot-act">
              {t("저장", "Save")}
            </button>
            <Act quiet onClick={() => setDraft(null)}>
              {t("취소", "Cancel")}
            </Act>
          </div>
        </form>
      )}
      {form !== null && (
        <div className="bot-edit">
          <textarea
            className="set-text set-text-full bot-textarea"
            rows={6}
            aria-label={t("양식", "Form")}
            placeholder={t("이름 (필수):\n팀:\n보고할 요일:", "Name (required):\nTeam:\nReport day:")}
            value={form}
            autoFocus
            onChange={(e) => setForm(e.target.value)}
          />
          <p className="bot-empty">{t("한 줄에 하나씩 \"이름: 값\"으로 적습니다. 꼭 필요한 값은 이름 뒤에 (필수)를 붙입니다.", "One per line, as \"name: value\". Add (required) after a name the bot cannot work without.")}</p>
          <div className="bot-acts">
            <Act onClick={() => save(form)}>{t("저장", "Save")}</Act>
            <Act quiet onClick={() => setForm(null)}>
              {t("취소", "Cancel")}
            </Act>
          </div>
        </div>
      )}
      {msg && <div className="bot-err">{msg}</div>}
    </Section>
  );
}

function SkillSection({ botId, detail, onChanged }: { botId: string; detail: BotDetail; onChanged: () => void }) {
  const { t } = useI18n();
  const [history, setHistory] = useState(false);
  return (
    <Section
      title={t("스킬", "Skills")}
      action={
        <Act quiet onClick={() => setHistory((v) => !v)}>
          {history ? t("내역 닫기", "Hide changes") : t("바뀐 내역", "Changes")}
        </Act>
      }
    >
      {detail.skills.length === 0 && (
        <p className="bot-empty">
          {detail.bot.provider === "codex"
            ? t("Codex로는 스킬을 쓰지 못합니다.", "Skills do not work with Codex.")
            : t("여러 단계 일을 끝내면 봇이 다시 쓸 절차를 여기에 적습니다.", "After work with several steps, the bot writes the steps down here.")}
        </p>
      )}
      {detail.skills.map((s) => (
        <SkillRow key={s.name} botId={botId} skill={s} limit={detail.limits.skill} onChanged={onChanged} />
      ))}
      {history && <HistoryList botId={botId} group="skills" version={detail.skills.map((s) => s.name + s.updatedAt).join()} onChanged={onChanged} />}
    </Section>
  );
}

/** Saves the bot as a file to hand to someone else. */
function ExportBot({ detail }: { detail: BotDetail }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [skills, setSkills] = useState<string[]>([]);
  const [err, setErr] = useState("");
  const save = async () => {
    try {
      const data = await api.exportBot(detail.bot.id, skills);
      const url = URL.createObjectURL(new Blob([`${JSON.stringify(data, null, 2)}\n`], { type: "application/json" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = `${detail.bot.name.replace(/[\\/:*?"<>|]/g, "-")}.bridge-bot.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1_000);
      setOpen(false);
    } catch (ex) {
      setErr(errText(ex));
    }
  };
  if (!open)
    return (
      <Act quiet onClick={() => setOpen(true)}>
        {t("파일로 내보내기", "Export as a file")}
      </Act>
    );
  return (
    <div className="bot-edit">
      <p className="bot-empty">
        {t("역할, 예약, 내 값의 빈 양식이 들어갑니다. 기억, 채운 값, 사용자 정보, 대화는 들어가지 않습니다. 역할과 예약에 적은 개인 내용은 그대로 들어가니 먼저 확인하세요.", "Contains the role, the schedules and the blank form of your values. Memory, filled-in values, what bots know about you and conversations stay here. Anything personal written in the role or schedules goes along, so check them first.")}
      </p>
      {detail.skills.map((s) => (
        <label key={s.name} className="set-check bot-import-skill">
          <input type="checkbox" checked={skills.includes(s.name)} onChange={(e) => setSkills((cur) => (e.target.checked ? [...cur, s.name] : cur.filter((n) => n !== s.name)))} />
          <span>
            {t(`스킬 ${s.name}`, `Skill ${s.name}`)}
            <span className="bot-row-sub">{s.description}</span>
          </span>
        </label>
      ))}
      {err && <div className="bot-err">{err}</div>}
      <div className="bot-acts">
        <Act onClick={() => void save()}>{t("파일 저장", "Save file")}</Act>
        <Act quiet onClick={() => setOpen(false)}>
          {t("취소", "Cancel")}
        </Act>
      </div>
    </div>
  );
}

/** Everything about a bot beside its conversation: what waits for the user, handed-off work, schedules, role, memory. */
export function BotPanel({ botId, threadId, threads, onSelectThread, onNewConversation, onEditBot }: BotPanelProps) {
  const { t, lang } = useI18n();
  const [detail, setDetail] = useState<BotDetail | null>(null);
  const [err, setErr] = useState("");
  const [editing, setEditing] = useState<ScheduleRecord | "new" | null>(null);
  const [now, setNow] = useState(() => new Date());
  const latest = useRef(0);

  const load = useCallback(() => {
    const n = ++latest.current;
    api
      .getBot(botId)
      .then((d) => {
        if (n !== latest.current) return;
        setDetail(d);
        setErr("");
      })
      .catch((ex) => n === latest.current && setErr(errText(ex)));
  }, [botId]);

  useEffect(load, [load, threads]);
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(timer);
  }, []);

  if (!detail || detail.bot.id !== botId) return <aside className="bot-panel">{err && <div className="bot-err">{err}</div>}</aside>;
  const asks = detail.bot.provider === "claude" && detail.bot.claude_perm_mode === "acceptEdits";
  // A server from before 12/25 also sends "flag", for words in an answer.
  const needs = detail.needs.filter((n) => n.threadId !== threadId && (n.kind as string) !== "flag");
  // A session listed under "needs you" is not repeated below with the same state.
  const asking = new Set(needs.map((n) => n.threadId));
  const tasks = detail.tasks.filter((task) => !asking.has(task.threadId));
  // Empty ones are listed only while they are on screen or the one that opens with the bot.
  const conversations = detail.conversations.filter((c) => c.title || c.firstMessage || c.current || c.threadId === threadId).slice(0, 15);

  return (
    <aside className="bot-panel" aria-label={t("봇 정보", "Bot info")}>
      {err && <div className="bot-err">{err}</div>}
      {needs.length + detail.proposals.length > 0 && (
        <Section title={t("확인 필요", "Needs you")}>
          {needs.map((n) => (
            <NeedRow key={n.id} need={n} onSelectThread={onSelectThread} onDone={load} />
          ))}
          {detail.proposals.length > 0 && (
            <p className="bot-empty bot-proposal-why">
              {t("봇이 다른 글을 읽은 대화에서 적으려는 내용입니다. 그 글이 시킨 것일 수 있으니 읽어 보고 저장하세요.", "The bot wants to keep these after reading other text, which may have told it to. Read them before saving.")}
            </p>
          )}
          {detail.proposals.map((p) => (
            <ProposalRow key={p.id} botId={botId} item={p} onSelectThread={onSelectThread} onDone={load} />
          ))}
        </Section>
      )}
      {(tasks.length > 0 || asking.size === 0) && <Section title={t("맡긴 일", "Handed off")}>
        {tasks.length === 0 && asking.size === 0 && <p className="bot-empty">{t("다른 세션에 맡긴 일이 없습니다.", "No work handed to other sessions.")}</p>}
        {tasks.map((task) => (
          <div key={task.threadId} className="bot-row-item">
            <button type="button" className="bot-row-main bot-row-open" onClick={() => onSelectThread(task.threadId)}>
              <span className="bot-row-title">{task.title}</span>
              <span className="bot-row-state">{taskStateText(task, lang, now)}</span>
              <span className="bot-row-sub">{task.projectName}</span>
            </button>
          </div>
        ))}
      </Section>}
      <Section title={t("예약", "Schedules")} action={editing === null && <Act quiet onClick={() => setEditing("new")}>{t("추가", "Add")}</Act>}>
        {editing === "new" && <ScheduleForm botId={botId} asks={asks} initial={null} onEditBot={onEditBot} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
        {detail.schedules.length === 0 && editing !== "new" && <p className="bot-empty">{t("정해진 때에 스스로 할 일이 없습니다.", "Nothing runs on its own yet.")}</p>}
        {detail.schedules.map((s) =>
          editing !== null && editing !== "new" && editing.id === s.id ? (
            <ScheduleForm key={s.id} botId={botId} asks={asks} initial={s} onEditBot={onEditBot} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />
          ) : (
            <ScheduleRow key={s.id} s={s} onChanged={load} onEdit={() => setEditing(s)} />
          )
        )}
      </Section>
      <ValuesSection key={`values-${botId}`} botId={botId} values={detail.values} text={detail.valuesText} onChanged={load} />
      <FileSection key={`memory-${botId}`} botId={botId} file="memory" text={detail.memory} limit={detail.limits.memory} onChanged={load} />
      <FileSection key={`user-${botId}`} botId={botId} file="user" text={detail.user} limit={detail.limits.user} onChanged={load} />
      <SkillSection key={`skills-${botId}`} botId={botId} detail={detail} onChanged={load} />
      <FileSection key={`role-${botId}`} botId={botId} file="role" text={detail.role} limit={detail.limits.role} onChanged={load} />
      <Section title={t("대화", "Conversations")} action={<Act quiet onClick={onNewConversation}>{t("새 대화", "New")}</Act>}>
        {conversations.map((c) => (
          <div key={c.threadId} className="bot-row-item">
            <button type="button" className="bot-row-main bot-row-open" aria-current={c.threadId === threadId || undefined} onClick={() => onSelectThread(c.threadId)}>
              <span className="bot-row-title one-line">{c.title || c.firstMessage || t("새 대화", "New conversation")}</span>
              <span className="bot-row-state">
                {c.threadId === threadId ? t("보는 중", "Open") : c.current ? t("기본 대화", "Main one") : shortWhen(c.updatedAt, lang, now)}
              </span>
            </button>
          </div>
        ))}
      </Section>
      <div className="bot-panel-foot">
        <p className="bot-empty">
          {t(`대화를 시작할 때 봇이 읽는 글은 ${num(detail.contextLength)}자입니다.`, `The bot reads ${num(detail.contextLength)} characters at the start of a conversation.`)}
        </p>
        <ExportBot detail={detail} />
        <Act quiet onClick={onEditBot}>
          {t("봇 설정", "Bot settings")}
        </Act>
      </div>
    </aside>
  );
}
