import React, { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import { useI18n } from "../i18n";
import type { ClaudePermMode, TelegramView } from "../types";
import { telegramStateText } from "../utils/connectors";
import { CLAUDE_PERM_MODE_OPTIONS } from "../utils/permModes";

const TOKEN_SHAPE = /^\d{6,14}:[A-Za-z0-9_-]{30,80}$/;
const LINK_MS = 10 * 60_000;

function Row({ label, desc, stack, children }: { label: string; desc?: React.ReactNode; stack?: boolean; children?: React.ReactNode }) {
  return (
    <div className={`set-row${stack ? " stack" : ""}`}>
      <div className="set-row-text">
        <div className="set-row-label">{label}</div>
        {desc && <div className="set-row-desc">{desc}</div>}
      </div>
      {children && <div className="set-row-control">{children}</div>}
    </div>
  );
}

/** The bot's own Telegram bot, inside the bot's settings. Every change here is saved at once, apart from the form around it. */
export function BotTelegram({ botId, botName, claude }: { botId: string; botName: string; /** The permission mode counts for Claude only. */ claude: boolean }) {
  const { t, lang } = useI18n();
  /** undefined: not read yet. null: no connection. */
  const [view, setView] = useState<TelegramView | null | undefined>(undefined);
  const [token, setToken] = useState("");
  const [replacing, setReplacing] = useState(false);
  const [link, setLink] = useState<{ url: string; people: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const load = useCallback(
    () =>
      api
        .getConnectors()
        .then((r) => setView(r.telegram.find((x) => x.botId === botId) ?? null))
        .catch(() => {}),
    [botId]
  );
  useEffect(() => {
    void load();
    const timer = setInterval(() => !document.hidden && void load(), 2_000);
    return () => clearInterval(timer);
  }, [load]);
  useEffect(() => {
    if (!link) return;
    const timer = setTimeout(() => setLink(null), LINK_MS);
    return () => clearTimeout(timer);
  }, [link]);

  const run = async (job: Promise<unknown>) => {
    setBusy(true);
    setErr("");
    try {
      await job;
      return true;
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
      return false;
    } finally {
      await load();
      setBusy(false);
    }
  };
  const connect = async () => {
    const value = token.trim();
    if (!TOKEN_SHAPE.test(value)) return setErr(t("123456789:AA... 모양의 토큰을 넣어 주세요.", "This needs a token like 123456789:AA..."));
    const ok = await run(api.connectTelegram(botId, value));
    if (!ok) return;
    // Not left in the page.
    setToken("");
    setReplacing(false);
    setLink(null);
  };
  const disconnect = () => {
    const sure = window.confirm(
      t(`"${botName}" 봇의 텔레그램 연결을 끊을까요?\n저장한 토큰을 지웁니다. 지금까지의 대화는 Bridge에 남습니다.`, `Disconnect "${botName}" from Telegram?\nThe saved token is deleted. Conversations so far stay in Bridge.`)
    );
    if (!sure) return;
    setLink(null);
    setReplacing(false);
    void run(api.disconnectTelegram(botId));
  };

  if (view === undefined) return null;
  const error = err && <div className="set-error">{err}</div>;
  const tokenField = (
    <div className="set-fields">
      <ol className="set-steps">
        <li>{t("텔레그램에서 @BotFather에게 /newbot을 보내고 이름을 정합니다.", "Send /newbot to @BotFather in Telegram and pick a name.")}</li>
        <li>{t("받은 토큰을 여기에 붙여 넣습니다. 다른 봇이나 프로그램이 쓰는 토큰은 쓸 수 없습니다.", "Paste the token it gives you here. A token that another bot or program uses does not work.")}</li>
      </ol>
      <span className="set-inline set-token">
        <input
          className="set-text set-text-full"
          type="password"
          aria-label={t("텔레그램 봇 토큰", "Telegram bot token")}
          placeholder="123456789:AA..."
          autoComplete="off"
          spellCheck={false}
          value={token}
          onChange={(e) => setToken(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            // Not the form around it.
            e.preventDefault();
            void connect();
          }}
        />
        <button type="button" className="set-btn" disabled={busy || !token.trim()} onClick={() => void connect()}>
          {view ? t("바꾸기", "Replace") : t("연결", "Connect")}
        </button>
        {view && (
          <button
            type="button"
            className="set-btn"
            onClick={() => {
              setReplacing(false);
              setToken("");
              setErr("");
            }}
          >
            {t("취소", "Cancel")}
          </button>
        )}
      </span>
      {error}
    </div>
  );

  if (!view)
    return (
      <Row
        stack
        label={t("텔레그램", "Telegram")}
        desc={t("이 봇과 말하는 텔레그램 대화방을 따로 둡니다. 질문과 답이 텔레그램 서버에 남습니다.", "Gives this bot a Telegram chat of its own. Questions and answers stay on Telegram's servers.")}
      >
        {tokenField}
      </Row>
    );

  const people = view.allowedUsers;
  const open = link && link.people === people.length ? link : null;
  return (
    <>
      <Row label={t("텔레그램", "Telegram")} desc={telegramStateText(view, lang)}>
        <span className="set-inline">
          {view.state === "error" && (
            <button type="button" className="set-btn" disabled={busy} onClick={() => void run(api.testTelegram(botId).then((r) => { if (!r.ok) throw new Error(r.message); }))}>
              {t("다시 시도", "Try again")}
            </button>
          )}
          {!replacing && (
            <button type="button" className="set-btn" onClick={() => setReplacing(true)}>
              {t("토큰 바꾸기", "Replace token")}
            </button>
          )}
          <button type="button" className="set-btn" disabled={busy} onClick={disconnect}>
            {t("연결 끊기", "Disconnect")}
          </button>
        </span>
      </Row>
      {replacing && (
        <Row stack label={t("새 토큰", "New token")} desc={t("다른 텔레그램 봇의 토큰이면 사람도 다시 연결해야 합니다.", "With another Telegram bot's token, people have to join again.")}>
          {tokenField}
        </Row>
      )}
      <Row
        stack
        label={t("텔레그램에서 쓸 수 있는 사람", "Who can write there")}
        desc={t(
          "링크를 휴대폰이나 이 맥의 텔레그램에서 열고 시작을 누릅니다. 링크는 10분 동안 한 번만 됩니다. 연결하지 않은 사람의 글은 읽지 않고 버립니다.",
          "Open the link in Telegram and press Start. A link works once, for 10 minutes. Messages from anyone else are dropped unread."
        )}
      >
        <div className="set-fields">
          {people.map((id) => (
            <span key={id} className="set-inline set-person">
              <span>{t(`사용자 ${id}`, `User ${id}`)}</span>
              <button type="button" className="set-btn" disabled={busy} onClick={() => void run(api.updateTelegram(botId, { removeUser: id }))}>
                {t("빼기", "Remove")}
              </button>
            </span>
          ))}
          {open && (
            <a href={open.url} target="_blank" rel="noreferrer" className="set-link">
              {open.url}
            </a>
          )}
          <span>
            <button type="button" className="set-btn" disabled={busy} onClick={() => void run(api.createTelegramLink(botId).then((r) => setLink({ url: r.url, people: people.length })))}>
              {people.length === 0 ? t("내 텔레그램 연결", "Connect my Telegram") : t("한 사람 더 연결", "Connect another person")}
            </button>
          </span>
          {!replacing && error}
        </div>
      </Row>
      {claude && (
        <Row label={t("텔레그램 대화의 권한", "Permissions in Telegram")} desc={t("묻는 권한은 텔레그램에 버튼으로 옵니다. 다음 새 대화부터 적용됩니다.", "What needs asking arrives there as buttons. Applies from the next new conversation.")}>
          <select
            className="set-select"
            aria-label={t("텔레그램 대화의 권한", "Permissions in Telegram")}
            value={view.claudePermMode}
            onChange={(e) => void run(api.updateTelegram(botId, { claudePermMode: e.target.value as ClaudePermMode }))}
          >
            {CLAUDE_PERM_MODE_OPTIONS.map((o) => (
              <option key={o.id} value={o.id}>
                {lang === "ko" ? o.ko : o.en}
              </option>
            ))}
          </select>
        </Row>
      )}
      <Row
        label={t("회사 그룹 프로젝트도 허용", "Allow projects in the Work group")}
        desc={t("끄면 회사 그룹에서 한 일은 텔레그램으로 보내지 않습니다. 봇이 맡긴 세션도 같습니다.", "When off, nothing done in the Work group is sent to Telegram, including sessions the bot handed work to.")}
      >
        <button
          type="button"
          role="switch"
          aria-checked={view.allowCompany}
          aria-label={t("회사 그룹 허용", "Allow Work group")}
          className={`set-switch ${view.allowCompany ? "on" : ""}`}
          onClick={() => void run(api.updateTelegram(botId, { allowCompany: !view.allowCompany }))}
        >
          <span />
        </button>
      </Row>
    </>
  );
}
