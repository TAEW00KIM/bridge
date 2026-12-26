import React, { useEffect, useState } from "react";
import { X } from "lucide-react";
import { api } from "../api";
import { useI18n } from "../i18n";
import type { BotDraft, BotRecord, ClaudePermMode, EffortLevel, ProjectRecord, Provider, ProviderInfo, ThreadRecord } from "../types";
import { botTemplates } from "../utils/botTemplates";
import { scheduleWhen, watchText } from "../utils/botText";
import { CLAUDE_PERM_MODE_OPTIONS } from "../utils/permModes";
import { BotFileImport, type BotFileChoice } from "./BotFileImport";
import { BotTelegram } from "./BotTelegram";
import { HermesImport, type HermesChoice } from "./HermesImport";
import { useAppSettings } from "../settingsStore";
import { startModel } from "../utils/startModel";

interface BotFormProps {
  /** Null makes a new bot. */
  bot: BotRecord | null;
  projects: ProjectRecord[];
  providers: ProviderInfo[];
  defaultProvider: Provider;
  defaultProjectId: string;
  onClose: () => void;
  onSaved: (thread: ThreadRecord | null) => void;
  onDeleted: () => void;
}

const HERMES = "hermes";
const FROM_FILE = "file";
const DRAFT = "draft";
/** Same as BOT_FILE_LIMITS.role on the server. */
const ROLE_LIMIT = 20_000;
const EFFORTS: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];
const PROVIDER_NAMES: Record<Provider, string> = { claude: "Claude Code", agy: "Antigravity", codex: "Codex" };

export function BotForm({ bot, projects, providers, defaultProvider, defaultProjectId, onClose, onSaved, onDeleted }: BotFormProps) {
  const { t, lang } = useI18n();
  const modelsOf = (p: Provider) => providers.find((x) => x.id === p)?.models ?? [];
  const { server: settings } = useAppSettings();
  const defaultModel = (p: Provider) => startModel(p, providers, settings);
  const [name, setName] = useState(bot?.name ?? "");
  const [mark, setMark] = useState(bot?.mark ?? "");
  const [role, setRole] = useState("");
  const [templateId, setTemplateId] = useState("");
  const [hermes, setHermes] = useState<HermesChoice | null>(null);
  const [botFile, setBotFile] = useState<BotFileChoice | null>(null);
  const [projectId, setProjectId] = useState(bot?.project_id ?? defaultProjectId);
  const [provider, setProvider] = useState<Provider>(bot?.provider ?? defaultProvider);
  const [model, setModel] = useState(bot?.model ?? defaultModel(defaultProvider));
  const [effort, setEffort] = useState<EffortLevel>(bot?.effort ?? "medium");
  const [perm, setPerm] = useState<ClaudePermMode>(bot?.claude_perm_mode ?? "auto");
  const [ask, setAsk] = useState("");
  const [asking, setAsking] = useState(false);
  const [draft, setDraft] = useState<BotDraft | null>(null);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const templates = botTemplates(lang);
  const template = templates.find((x) => x.id === templateId);
  const fromHermes = !bot && templateId === HERMES;
  const fromFile = !bot && templateId === FROM_FILE;
  const importing = fromHermes || fromFile;
  const planned = importing || bot ? [] : (draft?.draft.schedules ?? template?.schedules ?? []);
  const needsUrl = planned.some((s) => s.watch === "page");
  // The sentence named no folder that is here, and none was on screen: the user has to choose, not the list's first line.
  const ready = (!importing || Boolean(fromHermes ? hermes : botFile)) && Boolean(projectId) && (!needsUrl || Boolean(url.trim()));
  const models = modelsOf(provider);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const makeDraft = async () => {
    if (!ask.trim() || asking || busy) return;
    setAsking(true);
    setErr("");
    try {
      const res = await api.draftBot(ask.trim(), projectId);
      const d = res.draft;
      setDraft(res);
      setTemplateId("");
      setName(d.name);
      setRole(d.role);
      setProjectId(d.project_id ?? "");
      setProvider(d.provider);
      setModel(d.model);
      setEffort(d.effort);
      setPerm(d.claude_perm_mode);
      setUrl(d.schedules[0]?.watch_url ?? "");
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
    } finally {
      setAsking(false);
    }
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || busy || asking || !ready) return;
    setBusy(true);
    setErr("");
    const fields = { name: name.trim(), mark: mark.trim(), project_id: projectId, provider, model, effort, claude_perm_mode: perm };
    try {
      if (bot) {
        await api.updateBot(bot.id, fields);
        onSaved(null);
      } else if (fromFile && botFile) {
        onSaved((await api.importBotFile({ ...fields, ...botFile })).thread);
      } else if (fromHermes && hermes) {
        onSaved((await api.importHermes({ ...fields, ...hermes })).thread);
      } else {
        const res = await api.createBot({ ...fields, role, values: template?.values, schedules: planned.map((s) => (s.watch === "page" ? { ...s, watch_url: url.trim() } : s)) });
        onSaved(res.thread);
      }
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!bot) return;
    const ok = window.confirm(
      t(
        `"${bot.name}" 봇을 지울까요?\n예약은 지워지고 대화는 아카이브로 옮겨집니다. 역할, 기억, 스킬 파일은 보관됩니다.`,
        `Delete "${bot.name}"?\nIts schedules are removed and its conversations move to the archive. The role, memory and skill files are kept.`
      )
    );
    if (!ok) return;
    setBusy(true);
    try {
      await api.deleteBot(bot.id);
      onDeleted();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
      setBusy(false);
    }
  };

  const row = (label: string, control: React.ReactNode, desc?: string) => (
    <div className="set-row">
      <div className="set-row-text">
        <div className="set-row-label">{label}</div>
        {desc && <div className="set-row-desc">{desc}</div>}
      </div>
      <div className="set-row-control">{control}</div>
    </div>
  );

  // A draft or a template that only reads says what the bot may do before anything else is looked over.
  const limited = !bot && !importing && Boolean(draft || template?.perm);
  const permSaid =
    perm === "dontAsk"
      ? t("읽기만 합니다. 그 밖의 일은 묻지 않고 거절합니다.", "Reads only. Anything else is refused without asking.")
      : perm === "acceptEdits"
        ? t("파일은 바로 고치고, 명령은 실행하기 전에 묻습니다.", "Changes files right away and asks before it runs a command.")
        : t("처음 채운 것보다 넓은 권한입니다. 꼭 필요할 때만 고르세요.", "More than was filled in at first. Choose this only if it is needed.");
  const permRow =
    provider === "claude" &&
    row(
      limited ? t("이 봇이 할 수 있는 일", "What this bot may do") : t("권한", "Permissions"),
      <select className="set-select" aria-label={t("권한", "Permissions")} value={perm} onChange={(e) => setPerm(e.target.value as ClaudePermMode)}>
        {CLAUDE_PERM_MODE_OPTIONS.map((o) => (
          <option key={o.id} value={o.id}>
            {lang === "ko" ? o.ko : o.en}
          </option>
        ))}
      </select>,
      limited ? permSaid : undefined
    );

  return (
    <div className="set-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="set-modal bot-form" role="dialog" aria-modal="true" aria-label={bot ? t("봇 설정", "Bot settings") : t("새 봇", "New bot")} onSubmit={save}>
        <header className="set-modal-head">
          <h2>{bot ? t("봇 설정", "Bot settings") : t("새 봇", "New bot")}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={t("닫기", "Close")}>
            <X size={18} />
          </button>
        </header>
        <div className="set-modal-scroll">
          {!bot && (
            <div className="set-row stack">
              <div className="set-row-text">
                <div className="set-row-label">{t("말로 만들기", "Describe it")}</div>
                <div className="set-row-desc">
                  {t("무엇을 언제 할지 한 문장으로 적으면 아래 칸을 채웁니다. 보고 고친 뒤 만들기를 누르세요.", "Say in one sentence what to do and when, and the fields below are filled in. Look them over, then create it.")}
                </div>
              </div>
              <textarea
                className="set-text set-text-full bot-textarea"
                aria-label={t("말로 만들기", "Describe it")}
                rows={2}
                maxLength={1000}
                value={ask}
                placeholder={t("매일 아침 9시에 이 저장소의 열린 이슈를 정리해 줘", "Every morning at 9, sum up the open issues of this repository")}
                onChange={(e) => setAsk(e.target.value)}
              />
              <div className="bot-acts">
                <button type="button" className="bot-act" disabled={!ask.trim() || asking || busy} onClick={() => void makeDraft()}>
                  {asking ? t("채우는 중", "Filling in") : t("칸 채우기", "Fill in the fields")}
                </button>
              </div>
            </div>
          )}
          {!bot &&
            row(
              t("시작 틀", "Start from"),
              <select
                className="set-select"
                aria-label={t("시작 틀", "Start from")}
                value={draft ? DRAFT : templateId}
                onChange={(e) => {
                  const next = templates.find((x) => x.id === e.target.value);
                  setTemplateId(e.target.value);
                  setDraft(null);
                  setUrl("");
                  setName(next?.name ?? "");
                  setRole(next?.role ?? "");
                  // Only Claude keeps to a permission mode.
                  if (next?.perm && provider !== "claude") {
                    setProvider("claude");
                    setModel(defaultModel("claude"));
                  }
                  setPerm(next?.perm ?? "auto");
                }}
              >
                {draft && <option value={DRAFT}>{t("말로 만든 초안", "Drafted from your words")}</option>}
                <option value="">{t("빈 봇", "Empty")}</option>
                {templates.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
                <option value={FROM_FILE}>{t("봇 파일 열기", "Open a bot file")}</option>
                <option value={HERMES}>{t("Hermes 봇 가져오기", "Import a Hermes bot")}</option>
              </select>
            )}
          {limited && permRow}
          {planned.map((s) => (
            <div key={s.name} className="set-row stack">
              <div className="set-row-text">
                <div className="set-row-label">{t(`예약: ${s.name}`, `Schedule: ${s.name}`)}</div>
                <div className="set-row-desc">
                  {[scheduleWhen(s, lang), watchText({ ...s, watch_url: null }, lang)].filter(Boolean).join(", ")}
                </div>
                <div className="set-row-desc">{s.prompt}</div>
                <div className="set-row-desc">{t("꺼진 채로 만들어집니다. 봇 정보에서 켜면 돌기 시작합니다.", "Made switched off. It starts once you turn it on in the bot info.")}</div>
              </div>
              {s.watch === "page" && (
                <input
                  className="set-text set-text-full"
                  type="url"
                  required
                  aria-label={t("살필 페이지 주소", "Address of the page")}
                  placeholder="https://"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                />
              )}
            </div>
          ))}
          {fromHermes && <HermesImport onChoice={setHermes} onName={setName} />}
          {fromFile && (
            <BotFileImport
              onChoice={setBotFile}
              onOpened={(n, m) => {
                setName(n);
                setMark(m);
              }}
            />
          )}
          {row(
            t("이름", "Name"),
            <span className="set-inline">
              <input className="set-text" aria-label={t("이름", "Name")} value={name} maxLength={40} autoFocus={!bot} onChange={(e) => setName(e.target.value)} />
              <input
                className="set-text bot-mark-input"
                aria-label={t("이름 앞 글자", "Letter before the name")}
                title={t("이름 앞에 보일 글자. 비워도 됩니다.", "Shown before the name. Optional.")}
                value={mark}
                maxLength={2}
                placeholder={t("글자", "Aa")}
                onChange={(e) => setMark(e.target.value)}
              />
            </span>
          )}
          {!bot && !importing && (
            <div className="set-row stack">
              <div className="set-row-text">
                <div className="set-row-label">{t("역할", "Role")}</div>
                <div className="set-row-desc">{t("무엇을 맡는지, 하지 말아야 할 것은 무엇인지 적습니다. 나중에 고칠 수 있습니다.", "What it looks after and what it must not do. You can change this later.")}</div>
              </div>
              <textarea className="set-text set-text-full bot-textarea" aria-label={t("역할", "Role")} rows={6} maxLength={ROLE_LIMIT} value={role} onChange={(e) => setRole(e.target.value)} />
            </div>
          )}
          {row(
            t("프로젝트", "Project"),
            <select className="set-select" aria-label={t("프로젝트", "Project")} value={projectId} onChange={(e) => setProjectId(e.target.value)}>
              {!projectId && <option value="">{t("고르세요", "Choose one")}</option>}
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>,
            bot ? t("바꾸면 다음 새 대화부터 적용됩니다.", "Applies from the next new conversation.") : t("봇이 일하는 폴더입니다.", "The folder the bot works in.")
          )}
          {row(
            t("에이전트와 모델", "Agent and model"),
            <span className="set-inline">
              <select
                className="set-select"
                aria-label={t("에이전트", "Agent")}
                value={provider}
                onChange={(e) => {
                  const next = e.target.value as Provider;
                  setProvider(next);
                  setModel(defaultModel(next));
                }}
              >
                {(["claude", "agy", "codex"] as const).map((p) => (
                  <option key={p} value={p} disabled={providers.find((x) => x.id === p)?.installed === false}>
                    {PROVIDER_NAMES[p]}
                  </option>
                ))}
              </select>
              <select className="set-select" aria-label={t("모델", "Model")} value={model} onChange={(e) => setModel(e.target.value)}>
                {!models.some((m) => m.id === model) && <option value={model}>{model}</option>}
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label || m.id}
                  </option>
                ))}
              </select>
            </span>,
            provider === "codex"
              ? t("Codex로는 기억과 스킬을 스스로 적거나 다른 세션에 일을 맡기지 못합니다.", "With Codex the bot cannot write memory or skills, or hand work to other sessions.")
              : undefined
          )}
          {row(
            t("추론 강도", "Effort"),
            <select className="set-select" aria-label={t("추론 강도", "Effort")} value={effort} onChange={(e) => setEffort(e.target.value as EffortLevel)}>
              {EFFORTS.map((x) => (
                <option key={x} value={x}>
                  {x}
                </option>
              ))}
            </select>
          )}
          {!limited && permRow}
          {err && <div className="set-error">{err}</div>}
          {bot && <BotTelegram botId={bot.id} botName={bot.name} claude={bot.provider === "claude"} />}
        </div>
        <footer className="bot-form-foot">
          {bot && (
            <button type="button" className="bot-act quiet" disabled={busy} onClick={() => void remove()}>
              {t("봇 지우기", "Delete bot")}
            </button>
          )}
          <span className="bot-form-gap" />
          <button type="button" className="set-btn" onClick={onClose}>
            {t("취소", "Cancel")}
          </button>
          <button type="submit" className="set-btn" disabled={busy || asking || !name.trim() || !ready}>
            {bot ? t("저장", "Save") : t("만들기", "Create")}
          </button>
        </footer>
      </form>
    </div>
  );
}
