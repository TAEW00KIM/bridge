import React, { useCallback, useEffect, useMemo, useState } from "react";
import qrcode from "qrcode-generator";
import {
  Mic,
  Bell,
  ChevronLeft,
  ChevronRight,
  Cpu,
  GitCompare,
  MessageSquare,
  Monitor,
  Settings2,
  SlidersHorizontal,
  Smartphone,
  SquareTerminal,
  Timer,
  X,
  Send,
} from "lucide-react";
import { api } from "../api";
import { useI18n, type Lang } from "../i18n";
import {
  currentPushBlocker,
  currentPushSubscription,
  notificationPermission,
  playChime,
  requestNotificationPermission,
  showDesktopNotification,
  subscribePush,
  unsubscribePush,
  type NotifyPermission,
} from "../notifications";
import { useAppSettings, type DeviceSettings } from "../settingsStore";
import { DeviceSettingsPage } from "./Devices";
import { MacSettings } from "./Macs";
import { TERMINAL_FONTS, type TerminalLook } from "./terminalTheme";
import { CLAUDE_PERM_MODE_OPTIONS } from "../utils/permModes";
import { phoneAddress } from "../utils/phoneAddress";
import { connectorName, telegramStateText } from "../utils/connectors";
import type { AppSettings, AppSettingsPatch, BotSummary, ClaudePermMode, ConnectorId, ConnectorStatus, DesktopUpdateState, IdleCompactSettings, Provider, ProviderInfo, PushStatus, PushTestResults, TelegramView } from "../types";

export type ThemePref = "system" | "light" | "dark";

export interface SettingsShellProps {
  themePref: ThemePref;
  setThemePref: (next: ThemePref) => void;
  providers: ProviderInfo[];
  sidebarWidth: number;
  drawerWidth: number;
  resetWidths: () => void;
  onEditBot: (botId: string) => void;
  health: {
    remoteUrl?: string | null;
    remoteDnsUrl?: string | null;
    remoteListening?: boolean;
    remoteHttpsUrl?: string | null;
    certValidTo?: string | null;
    certError?: string | null;
  } | null;
}

/* ---------- controls ---------- */

function Seg<T extends string | number>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: Array<{ id: T; label: string }>;
  onChange: (next: T) => void;
  label: string;
}) {
  return (
    <div className="set-seg" role="radiogroup" aria-label={label}>
      {options.map((opt) => (
        <button
          key={String(opt.id)}
          type="button"
          role="radio"
          aria-checked={value === opt.id}
          className={value === opt.id ? "active" : ""}
          onClick={() => onChange(opt.id)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

function Toggle({ on, onChange, label, disabled }: { on: boolean; onChange: (next: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      className={`set-switch ${on ? "on" : ""}`}
      onClick={() => onChange(!on)}
    >
      <span />
    </button>
  );
}

function Select({
  value,
  options,
  onChange,
  label,
}: {
  value: string;
  options: Array<{ id: string; label: string }>;
  onChange: (next: string) => void;
  label: string;
}) {
  const known = options.some((o) => o.id === value);
  return (
    <select className="set-select" aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      {!known && <option value={value}>{value}</option>}
      {options.map((o) => (
        <option key={o.id} value={o.id}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

/** Number box that saves on blur or Enter, so typing "120" does not save 1 and 12 on the way. */
function NumberField({
  value,
  unit,
  onCommit,
  label,
  min,
  max,
  step,
  width = 72,
}: {
  value: number;
  unit?: string;
  onCommit: (next: number) => void;
  label: string;
  min?: number;
  max?: number;
  step?: number;
  width?: number;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Number(text);
    if (!Number.isFinite(n) || text.trim() === "") {
      setText(String(value));
      return;
    }
    const clamped = Math.min(max ?? Infinity, Math.max(min ?? -Infinity, n));
    setText(String(clamped));
    if (clamped !== value) onCommit(clamped);
  };
  // The px width is for the usual text size; larger text still gets room for the longest number the field takes.
  const chars = Math.max(String(max ?? "").length + (step && step % 1 !== 0 ? 2 : 0), String(value).length);
  return (
    <span className="set-number">
      <input
        type="number"
        inputMode="decimal"
        aria-label={label}
        value={text}
        min={min}
        max={max}
        step={step}
        style={{ width: `max(${width}px, calc(${chars}ch + 23px))` }}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        }}
      />
      {unit && <span className="set-unit">{unit}</span>}
    </span>
  );
}

function TextField({
  value,
  onCommit,
  label,
  placeholder,
  type = "text",
  full,
}: {
  value: string;
  onCommit: (next: string) => void;
  label: string;
  placeholder?: string;
  type?: "text" | "password" | "url";
  full?: boolean;
}) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <input
      className={`set-text ${full ? "set-text-full" : ""}`}
      type={type}
      aria-label={label}
      value={text}
      placeholder={placeholder}
      autoComplete="off"
      spellCheck={false}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        if (text !== value) onCommit(text.trim());
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
      }}
    />
  );
}

/** QR for the phone address, drawn locally: the tailnet name never goes to an outside QR service. */
function PhoneQr({ url }: { url: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const path = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(url);
    qr.make();
    const n = qr.getModuleCount();
    let d = "";
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + 4} ${r + 4}h1v1h-1z`;
    }
    return { d, size: n + 8 };
  }, [url]);
  return (
    <div className="phone-qr">
      <svg
        className="phone-qr-code"
        viewBox={`0 0 ${path.size} ${path.size}`}
        role="img"
        aria-label={t(`${url} QR 코드`, `QR code for ${url}`)}
        shapeRendering="crispEdges"
      >
        <rect width={path.size} height={path.size} fill="#ffffff" />
        <path d={path.d} fill="#000000" />
      </svg>
      <div className="phone-qr-side">
        <code className="phone-qr-url">{url}</code>
        <button
          type="button"
          className="set-btn"
          onClick={() => {
            void navigator.clipboard.writeText(url).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1400);
            });
          }}
        >
          {copied ? t("복사됨", "Copied") : t("주소 복사", "Copy address")}
        </button>
      </div>
    </div>
  );
}

/* ---------- data ---------- */

interface Row {
  id: string;
  label: string;
  desc?: React.ReactNode;
  control: React.ReactNode;
  stack?: boolean;
}

interface Section {
  id: string;
  label: string;
  icon: React.ReactNode;
  rows: Row[];
  extra?: React.ReactNode;
}

function usePushState() {
  const [status, setStatus] = useState<PushStatus | null>(null);
  const [subscribed, setSubscribed] = useState<string | null>(null);
  const refresh = useCallback(() => {
    api.pushStatus().then(setStatus).catch(() => {});
    void currentPushSubscription().then((s) => setSubscribed(s?.endpoint ?? null));
  }, []);
  useEffect(refresh, [refresh]);
  return { status, subscribed, refresh };
}

/** Built-in app updater state. Null when this window has no updater (browser, PWA, source installs before relaunch). */
function useDesktopUpdates() {
  const bridge = typeof window !== "undefined" ? window.bridgeDesktop?.updates : undefined;
  const [state, setState] = useState<DesktopUpdateState | null>(null);
  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    bridge.getState().then((s) => alive && setState(s)).catch(() => {});
    const off = bridge.onState((s) => alive && setState(s));
    return () => {
      alive = false;
      off();
    };
  }, [bridge]);
  return { bridge, state };
}

type Translate = (ko: string, en: string) => string;

/** Tokens are write-only: the server never sends one back, only whether it has one. */
function TokenField({ label, example, shape, saved, onSave, onClear }: { label: string; example: string; shape: RegExp; saved: boolean; onSave: (v: string) => void; onClear: () => void }) {
  const { t } = useI18n();
  const [wrong, setWrong] = useState(false);
  // A new field after each save, so the token does not stay in the page.
  const [round, setRound] = useState(0);
  return (
    <div className="set-fields">
      <span className="set-inline set-token">
        <TextField
          key={round}
          label={label}
          type="password"
          full
          value=""
          placeholder={saved ? t("저장됨 (바꾸려면 입력)", "Saved (type to replace)") : example}
          onCommit={(v) => {
            if (!v) return;
            const ok = shape.test(v);
            setWrong(!ok);
            setRound((n) => n + 1);
            if (ok) onSave(v);
          }}
        />
        {saved && (
          <button type="button" className="set-btn" onClick={onClear}>
            {t("지우기", "Clear")}
          </button>
        )}
      </span>
      {wrong && <div className="set-error">{t(`${example} 모양의 토큰을 넣어 주세요. 저장하지 않았습니다.`, `This needs a token like ${example}. Not saved.`)}</div>}
    </div>
  );
}

function useConnectors() {
  const [connectors, setConnectors] = useState<ConnectorStatus[]>([]);
  const [telegram, setTelegram] = useState<TelegramView[]>([]);
  const [bots, setBots] = useState<BotSummary[]>([]);
  /** The last result line of each service's section. */
  const [msgs, setMsgs] = useState<Partial<Record<ConnectorId, string>>>({});
  const refresh = useCallback(() => {
    api
      .getConnectors()
      .then((r) => {
        setConnectors(r.connectors);
        setTelegram(r.telegram);
      })
      .catch(() => {});
  }, []);
  useEffect(() => {
    refresh();
    api.listBots().then((r) => setBots(r.bots)).catch(() => {});
    const timer = setInterval(() => !document.hidden && refresh(), 3_000);
    return () => clearInterval(timer);
  }, [refresh]);
  return { connectors, telegram, bots, msgs, setMsgs, refresh };
}

interface ConnectorContext {
  s: AppSettings;
  patch: (p: AppSettingsPatch) => void;
  state: ReturnType<typeof useConnectors>;
  t: Translate;
  lang: Lang;
}

/** What every service's section shares: its state in words, saving, and the rows about the bot and what it may do. */
function connectorParts(id: Exclude<ConnectorId, "telegram">, { s, patch, state, t, lang }: ConnectorContext) {
  const { bots, refresh } = state;
  const name = connectorName(id, lang);
  const conf = s[id];
  const status = state.connectors.find((x) => x.id === id);
  const setMsg = (m: string) => state.setMsgs((cur) => ({ ...cur, [id]: m }));
  const save = (p: AppSettingsPatch["slack"]) => {
    setMsg("");
    patch({ [id]: p });
    setTimeout(refresh, 400);
  };
  const stateText = !status
    ? ""
    : status.state === "connected"
      ? t(`${status.account}에 연결되어 있습니다.`, `Connected to ${status.account}.`)
      : status.state === "connecting"
        ? status.detail || t("연결하는 중입니다.", "Connecting.")
        : status.state === "off"
          ? t("꺼져 있습니다.", "Off.")
          : status.detail;
  const run = (p: Promise<{ message: string }>) => {
    setMsg(t("확인하는 중입니다.", "Checking."));
    p.then((r) => setMsg(r.message))
      .catch((ex) => setMsg(ex instanceof Error ? ex.message : String(ex)))
      .finally(refresh);
  };
  const botRow: Row = {
    id: `${id}Bot`,
    label: t("답할 봇", "Bot that answers"),
    desc:
      bots.length === 0
        ? t("먼저 왼쪽 목록의 봇 옆 +로 봇을 만들어 주세요.", "Make a bot first, with + next to Bots in the list.")
        : t("새 대화의 첫 줄에 @프로젝트이름을 쓰면 그 프로젝트에서 시작합니다.", "Start a new conversation with @project-name to use another project."),
    control: (
      <Select
        label={t("답할 봇", "Bot that answers")}
        value={bots.some((b) => b.id === conf.botId) ? conf.botId : ""}
        onChange={(v) => save({ botId: v })}
        options={[{ id: "", label: t("고르지 않음", "None") }, ...bots.map((b) => ({ id: b.id, label: b.name }))]}
      />
    ),
  };
  const ruleRows: Row[] = [
    {
      id: `${id}Perm`,
      label: t("권한", "Permissions"),
      desc: t(`${name}에서 시작한 대화에 씁니다. 묻는 권한은 ${name}에 버튼으로 옵니다. Claude로 만든 봇에만 적용됩니다.`, `For conversations started in ${name}. What needs asking arrives there as buttons. Applies to Claude bots only.`),
      control: (
        <Select
          label={t("권한", "Permissions")}
          value={conf.claudePermMode}
          onChange={(v) => save({ claudePermMode: v as ClaudePermMode })}
          options={CLAUDE_PERM_MODE_OPTIONS.map((o) => ({ id: o.id, label: lang === "ko" ? o.ko : o.en }))}
        />
      ),
    },
    {
      id: `${id}Company`,
      label: t("회사 그룹 프로젝트도 허용", "Allow projects in the Work group"),
      desc: t(`끄면 회사 그룹에서 한 일은 ${name}으로 보내지 않습니다. 봇이 맡긴 세션도 같습니다.`, `When off, nothing done in the Work group is sent to ${name}, including sessions the bot handed work to.`),
      control: <Toggle label={t("회사 그룹 허용", "Allow Work group")} on={conf.allowCompany} onChange={(v) => save({ allowCompany: v })} />,
    },
  ];
  const checkRow = (desc: string, ready: boolean, check: () => Promise<{ message: string }>): Row => ({
    id: `${id}Test`,
    label: t("연결 시험", "Check the connection"),
    desc: (
      <>
        {desc}
        {state.msgs[id] && <div className="set-msg">{state.msgs[id]}</div>}
      </>
    ),
    control: (
      <button type="button" className="set-btn" disabled={!ready} onClick={() => run(check())}>
        {t("시험", "Check")}
      </button>
    ),
  });
  return { save, setMsg, refresh, stateText, botRow, ruleRows, checkRow };
}

function voiceSection({ s, patch, t }: ConnectorContext): Section {
  return {
    id: "voice",
    label: t("음성", "Voice"),
    icon: <Mic size={15} />,
    rows: [
      {
        id: "voiceKey",
        label: t("Gemini 키", "Gemini key"),
        desc: t(
          "입력창의 마이크와 텔레그램 음성 메시지를 글로 바꿀 때 씁니다. 녹음한 소리와 프로젝트, 세션, 봇의 이름이 Google로 전송됩니다(회사 그룹의 이름은 빼고). 1분에 약 5원입니다.",
          "Writes down what you say into the message box and in Telegram voice messages. The recording and the names of projects, sessions and bots go to Google (names from the Work group are left out). About $0.0032 a minute."
        ),
        stack: true,
        control: (
          <div className="set-fields">
            <ol className="set-steps">
              <li>{t("aistudio.google.com/apikey에서 키를 만듭니다. 결제를 연결한 프로젝트의 키라야 소리가 Google의 제품 개선에 쓰이지 않습니다.", "Make a key at aistudio.google.com/apikey. Only with billing set up for its project is the sound not used to improve Google's products.")}</li>
              <li>{t("여기에 붙여 넣습니다.", "Paste it here.")}</li>
            </ol>
            <TokenField label={t("Gemini 키", "Gemini key")} example="AIza..." shape={/^[A-Za-z0-9._-]{20,300}$/} saved={s.voice.hasGeminiKey} onSave={(v) => patch({ voice: { geminiKey: v } })} onClear={() => patch({ voice: { geminiKey: "" } })} />
          </div>
        ),
      },
      {
        id: "voiceWork",
        label: t("회사 그룹의 세션에서도 쓰기", "Use it in Work group sessions"),
        desc: t("켜면 회사 일을 하는 세션에서 녹음한 소리도 Google로 전송됩니다.", "When on, recordings made in sessions with company work also go to Google."),
        control: <Toggle label={t("회사 그룹에서 음성", "Voice in the Work group")} on={s.voice.workSessions} onChange={(v) => patch({ voice: { workSessions: v } })} />,
      },
    ],
  };
}

/** Only the list: each bot is connected in its own settings. */
function telegramSection({ state, t, lang }: ConnectorContext, onEditBot: (botId: string) => void): Section {
  return {
    id: "telegram",
    label: t("텔레그램", "Telegram"),
    icon: <Send size={15} />,
    rows: [
      {
        id: "telegramHow",
        label: t("봇마다 텔레그램 대화방을 따로 둡니다", "Each bot has a Telegram chat of its own"),
        desc: t("왼쪽 목록에서 봇을 열고 봇 설정에서 연결합니다. 질문과 답이 텔레그램 서버에 남습니다.", "Open a bot from the list on the left and connect it in its settings. Questions and answers stay on Telegram's servers."),
        control: <span />,
      },
      ...state.telegram.map((v): Row => ({
        id: `telegram-${v.botId}`,
        label: v.botName,
        desc: telegramStateText(v, lang),
        control: (
          <button type="button" className="set-btn" aria-label={t(`${v.botName} 봇 설정`, `Settings of ${v.botName}`)} onClick={() => onEditBot(v.botId)}>
            {t("봇 설정", "Bot settings")}
          </button>
        ),
      })),
    ],
  };
}

function slackSection(ctx: ConnectorContext): Section {
  const { s, t } = ctx;
  const { save, setMsg, stateText, botRow, ruleRows, checkRow } = connectorParts("slack", ctx);
  return {
    id: "slack",
    label: t("슬랙", "Slack"),
    icon: <MessageSquare size={15} />,
    rows: [
      {
        id: "slackOn",
        label: t("슬랙에서 봇에게 일 맡기기", "Ask a bot from Slack"),
        desc: (
          <>
            {t("내가 만든 슬랙 앱에 DM을 보내면 봇이 일하고 그 스레드에 답합니다. 질문과 답이 슬랙에 남습니다.", "Send a direct message to your own Slack app; the bot works and answers in the thread. Questions and answers stay in Slack.")}
            <div className="set-msg">{stateText}</div>
          </>
        ),
        control: <Toggle label={t("슬랙 켜기", "Slack on")} on={s.slack.enabled} onChange={(v) => save({ enabled: v })} />,
      },
      {
        id: "slackApp",
        label: t("슬랙 앱 만들기", "Make the Slack app"),
        stack: true,
        control: (
          <div className="set-fields">
            <ol className="set-steps">
              <li>{t("api.slack.com/apps에서 Create New App, From a manifest를 고르고 아래 내용을 붙여 넣습니다.", "On api.slack.com/apps choose Create New App, From a manifest, and paste the text below.")}</li>
              <li>{t("Basic Information의 App-Level Tokens에서 connections:write 권한으로 토큰을 만듭니다(xapp-).", "Under Basic Information, App-Level Tokens, make a token with connections:write (xapp-).")}</li>
              <li>{t("Install App에서 워크스페이스에 설치하고 Bot User OAuth Token을 복사합니다(xoxb-).", "Under Install App, install it to the workspace and copy the Bot User OAuth Token (xoxb-).")}</li>
            </ol>
            <span>
              <button
                type="button"
                className="set-btn"
                onClick={() => {
                  void api
                    .getSlackManifest()
                    .then((m) => navigator.clipboard.writeText(JSON.stringify(m, null, 2)))
                    .then(() => setMsg(t("앱 설정을 복사했습니다.", "Manifest copied.")))
                    .catch((ex) => setMsg(ex instanceof Error ? ex.message : String(ex)));
                }}
              >
                {t("앱 manifest 복사", "Copy app manifest")}
              </button>
            </span>
          </div>
        ),
      },
      {
        id: "slackAppToken",
        label: t("앱 토큰", "App token"),
        stack: true,
        control: <TokenField label={t("앱 토큰", "App token")} example="xapp-..." shape={/^xapp-[A-Za-z0-9-]{8,}$/} saved={s.slack.hasAppToken} onSave={(v) => save({ appToken: v })} onClear={() => save({ appToken: "" })} />,
      },
      {
        id: "slackBotToken",
        label: t("봇 토큰", "Bot token"),
        stack: true,
        control: <TokenField label={t("봇 토큰", "Bot token")} example="xoxb-..." shape={/^xoxb-[A-Za-z0-9-]{8,}$/} saved={s.slack.hasBotToken} onSave={(v) => save({ botToken: v })} onClear={() => save({ botToken: "" })} />,
      },
      {
        id: "slackUsers",
        label: t("쓸 수 있는 사람", "Who can ask"),
        desc: t(
          "슬랙 프로필의 더보기에서 멤버 ID를 복사해 넣습니다. 쉼표로 여러 명을 적습니다. 비어 있으면 아무도 쓸 수 없고, 목록에 없는 사람의 글은 읽지 않고 버립니다.",
          "Copy the member ID from the More menu of a Slack profile. Separate several with commas. Empty means nobody, and messages from anyone else are dropped unread."
        ),
        stack: true,
        control: (
          <TextField
            label={t("쓸 수 있는 사람", "Who can ask")}
            full
            value={s.slack.allowedUsers.join(", ")}
            placeholder="U0123ABCDEF"
            onCommit={(v) => {
              const ids = v.split(/[\s,]+/).filter(Boolean).map((x) => x.toUpperCase());
              const bad = ids.filter((x) => !/^[UW][A-Z0-9]{5,20}$/.test(x));
              save({ allowedUsers: ids });
              if (bad.length > 0) setMsg(t(`멤버 ID가 아니라서 뺐습니다: ${bad.join(", ")}`, `Left out, not a member ID: ${bad.join(", ")}`));
            }}
          />
        ),
      },
      botRow,
      ...ruleRows,
      checkRow(t("토큰 두 개로 슬랙에 닿는지 확인합니다. 메시지는 보내지 않습니다.", "Checks both tokens against Slack. Sends no message."), s.slack.hasBotToken && s.slack.hasAppToken, api.testSlack),
    ],
  };
}

function appUpdateRow(
  bridge: NonNullable<NonNullable<Window["bridgeDesktop"]>["updates"]>,
  u: DesktopUpdateState,
  t: Translate
): Row {
  const checked = u.checkedAt
    ? new Date(u.checkedAt).toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })
    : "";
  let desc: string;
  if (!u.supported) desc = u.reason;
  else if (u.status === "ready")
    desc = t(
      `${u.availableVersion || "새 버전"}을 받아 두었습니다. 재시작하면 적용되고, 그냥 두면 다음에 열 때 적용됩니다.`,
      `${u.availableVersion || "A new version"} is downloaded. Restart to apply, or it applies the next time Bridge opens.`
    );
  else if (u.status === "downloading") desc = t("새 버전을 받는 중입니다.", "Downloading the new version.");
  else if (u.status === "checking") desc = t("확인하는 중입니다.", "Checking.");
  else if (u.status === "none")
    desc = t(`최신 버전입니다 (${u.currentVersion}, ${checked} 확인).`, `Up to date (${u.currentVersion}, checked ${checked}).`);
  else if (u.status === "error") desc = u.error || t("업데이트를 확인하지 못했습니다.", "Update check failed.");
  else
    desc = u.autoCheck
      ? t(`지금 버전 ${u.currentVersion}. 6시간마다 새 버전을 확인합니다.`, `Version ${u.currentVersion}. Checks every 6 hours.`)
      : t(`지금 버전 ${u.currentVersion}. 자동 확인이 꺼져 있습니다.`, `Version ${u.currentVersion}. Automatic checks are off.`);
  const busy = u.status === "checking" || u.status === "downloading";
  return {
    id: "appUpdate",
    label: t("Bridge 업데이트", "Bridge updates"),
    desc,
    control: u.supported ? (
      <span className="set-inline">
        {u.status === "ready" ? (
          <button type="button" className="set-btn" onClick={() => void bridge.install()}>
            {t("재시작해서 적용", "Restart to update")}
          </button>
        ) : (
          <button type="button" className="set-btn" disabled={busy} onClick={() => void bridge.check()}>
            {t("지금 확인", "Check now")}
          </button>
        )}
        <span className="set-unit">{t("자동 확인", "Auto check")}</span>
        <Toggle on={u.autoCheck} onChange={(on) => void bridge.setAutoCheck(on)} label={t("자동 확인", "Auto check")} />
      </span>
    ) : (
      <span />
    ),
  };
}

function useSections(props: SettingsShellProps): Section[] {
  const { server, updateServer, device, updateDevice } = useAppSettings();
  const { lang, setLang, t } = useI18n();
  const [idle, setIdle] = useState<IdleCompactSettings | null>(null);
  const [agy, setAgy] = useState<string | null | undefined>(undefined);
  const [permission, setPermission] = useState<NotifyPermission>(() => notificationPermission());
  const [pushMsg, setPushMsg] = useState("");
  const [pushBusy, setPushBusy] = useState(false);
  const push = usePushState();
  const connectorState = useConnectors();
  const updates = useDesktopUpdates();

  useEffect(() => {
    api.getIdleCompactSettings().then((r) => setIdle(r.settings)).catch(() => {});
    api.getAgyCompact().then((r) => setAgy(r.settings.threshold)).catch(() => setAgy(null));
  }, []);

  if (!server) return [];
  const s = server;
  const phone = phoneAddress(props.health, s.advanced.remoteAccess);
  const patch = (p: AppSettingsPatch) => void updateServer(p);
  const connectors: ConnectorContext = { s, patch, state: connectorState, t, lang };
  const dev = (p: Partial<DeviceSettings>) => updateDevice(p);
  const term = (p: Partial<TerminalLook>) => updateDevice({ terminal: p });
  const patchIdle = (p: Partial<IdleCompactSettings>) => {
    if (idle) setIdle({ ...idle, ...p });
    api.updateIdleCompactSettings(p).then((r) => setIdle(r.settings)).catch(() => {});
  };

  const modelOptions = (id: Provider) =>
    (props.providers.find((p) => p.id === id)?.models ?? []).map((m) => ({ id: m.id, label: m.label || m.id }));
  const codexDefault = props.providers.find((p) => p.id === "codex")?.defaultModel ?? "";
  const agyDefault = props.providers.find((p) => p.id === "agy")?.defaultModel ?? "";
  const effortOpts: Array<{ id: AppSettings["models"]["primaryEffort"]; label: string }> = [
    { id: "low", label: "low" },
    { id: "medium", label: "medium" },
    { id: "high", label: "high" },
    { id: "xhigh", label: "xhigh" },
    { id: "max", label: "max" },
  ];
  const lineKey = Math.abs(device.chatLineHeight - 1.55) < 0.05 ? "tight" : Math.abs(device.chatLineHeight - 1.9) < 0.05 ? "loose" : "normal";
  const newSessions = t(
    "새 프로젝트의 첫 세션, Go 팔레트와 Main이 만드는 세션에 씁니다. 새 세션 메뉴의 이름 붙은 조합은 그대로입니다.",
    "Used for a new project's first session and for sessions made from the Go palette or by Main. Named combinations in the new-session menu keep their own values."
  );

  const blocker = currentPushBlocker();
  const blockerText: Record<NonNullable<typeof blocker>, string> = {
    insecure: props.health?.remoteHttpsUrl
      ? t(
          `푸시는 https 주소에서만 켤 수 있습니다. 휴대폰에서 ${props.health.remoteHttpsUrl} 을 열고 홈 화면에 추가한 뒤 여기서 켜 주세요.`,
          `Push needs https. Open ${props.health.remoteHttpsUrl} on the phone, add it to the Home Screen, then turn this on there.`
        )
      : t(
          "푸시는 https 주소로 연 Bridge에서만 켤 수 있습니다. 고급의 \"휴대폰용 https 주소\"를 켜면 주소가 생깁니다.",
          "Push needs Bridge opened over https. Turn on \"Phone https address\" in Advanced to get one."
        ),
    "ios-not-installed": t(
      "iPhone과 iPad는 Safari 공유 메뉴의 \"홈 화면에 추가\"로 설치한 Bridge에서만 푸시를 받을 수 있습니다.",
      "On iPhone and iPad, add Bridge to the Home Screen from Safari's share menu first."
    ),
    "ios-too-old": t("iOS 16.4 이상에서만 웹 푸시를 받을 수 있습니다.", "Web push needs iOS 16.4 or later."),
    unsupported: t(
      "이 화면에서는 푸시를 쓸 수 없습니다. 데스크톱 앱은 위의 데스크톱 알림을 씁니다.",
      "Push is not available here. The desktop app uses desktop notifications above."
    ),
  };
  const subs = push.status?.subscriptions ?? [];
  const apps = push.status?.apps ?? [];

  return [
    {
      id: "general",
      label: t("일반", "General"),
      icon: <Settings2 size={15} />,
      rows: [
        {
          id: "lang",
          label: t("언어", "Language"),
          desc: t("이 기기에만 적용됩니다.", "This device only."),
          control: <Seg label="lang" value={lang} onChange={setLang} options={[{ id: "ko", label: "한국어" }, { id: "en", label: "English" }]} />,
        },
        {
          id: "provider",
          label: t("기본 제공자", "Default provider"),
          desc: t("새 프로젝트와 새 세션이 처음 쓰는 CLI", "CLI used by new projects and sessions"),
          control: (
            <Seg
              label="provider"
              value={s.general.defaultProvider}
              onChange={(v) => patch({ general: { defaultProvider: v } })}
              options={[
                { id: "auto", label: t("자동", "Auto") },
                { id: "claude", label: "Claude" },
                { id: "agy", label: "Antigravity" },
                { id: "codex", label: "Codex" },
              ]}
            />
          ),
        },
        {
          id: "mode",
          label: t("새 세션 유형", "New session type"),
          desc: t("유형을 고르지 않고 만든 세션에 씁니다. 페어는 다른 제공자가 검증합니다.", "Used when a session is created without picking a type. Pair adds a reviewer."),
          control: (
            <Seg
              label="mode"
              value={s.general.newSessionMode}
              onChange={(v) => patch({ general: { newSessionMode: v } })}
              options={[{ id: "pair", label: t("페어", "Pair") }, { id: "single", label: t("단일", "Single") }]}
            />
          ),
        },
        {
          id: "busy",
          label: t("실행 중에 보내면", "Sending while running"),
          desc: t("입력창 옆에서 바꾼 값도 여기에 저장됩니다.", "The choice next to the input box is saved here too."),
          control: (
            <Seg
              label="busy"
              value={s.general.busySendMode}
              onChange={(v) => patch({ general: { busySendMode: v } })}
              options={[
                { id: "steer", label: t("끼어들기", "Steer") },
                { id: "queue", label: t("대기열", "Queue") },
                { id: "interrupt", label: t("중단 후 전송", "Interrupt") },
              ]}
            />
          ),
        },
        {
          id: "worktree",
          label: t("새 세션을 독립 worktree로", "New sessions in a git worktree"),
          desc: t("새 세션 메뉴의 체크 상자가 처음부터 켜져 있습니다.", "Pre-checks the option in the new-session menu."),
          control: <Toggle label="worktree" on={s.general.worktreeByDefault} onChange={(v) => patch({ general: { worktreeByDefault: v } })} />,
        },
        {
          id: "runwarn",
          label: t("동시 실행 상한", "Concurrent run limit"),
          desc: t(
            "이만큼 세션이 동시에 돌고 있으면 보낼 때 메모리 경고를 띄웁니다. 보내는 것을 막지는 않습니다.",
            "Warns about memory when this many sessions run at once. Sending is not blocked."
          ),
          control: (
            <NumberField
              label="runwarn"
              value={s.general.concurrentRunLimit}
              onCommit={(v) => patch({ general: { concurrentRunLimit: v } })}
              min={1}
              max={20}
              unit={t("개", "runs")}
              width={56}
            />
          ),
        },
      ],
    },
    {
      id: "display",
      label: t("화면", "Appearance"),
      icon: <Monitor size={15} />,
      rows: [
        {
          id: "theme",
          label: t("테마", "Theme"),
          control: (
            <Seg
              label="theme"
              value={props.themePref}
              onChange={props.setThemePref}
              options={[
                { id: "system", label: t("자동", "System") },
                { id: "light", label: t("밝게", "Light") },
                { id: "dark", label: t("어둡게", "Dark") },
              ]}
            />
          ),
        },
        {
          id: "chatsize",
          label: t("채팅 글자 크기", "Chat text size"),
          desc: t("응답 본문에 적용됩니다. 기본 14. 화면 설정은 이 기기에만 적용됩니다.", "Reply text. Default 14. Appearance is per device."),
          control: (
            <Seg label="size" value={device.chatSize} onChange={(v) => dev({ chatSize: v })} options={[13, 14, 15, 16, 17].map((n) => ({ id: n, label: `${n}` }))} />
          ),
        },
        {
          id: "line",
          label: t("줄 간격", "Line spacing"),
          control: (
            <Seg
              label="line"
              value={lineKey}
              onChange={(v) => dev({ chatLineHeight: v === "tight" ? 1.55 : v === "loose" ? 1.9 : 24 / 14 })}
              options={[
                { id: "tight", label: t("좁게", "Tight") },
                { id: "normal", label: t("보통", "Normal") },
                { id: "loose", label: t("넓게", "Loose") },
              ]}
            />
          ),
        },
        {
          id: "chatfont",
          label: t("채팅 글꼴", "Chat font"),
          control: (
            <Seg
              label="chatfont"
              value={device.chatFont}
              onChange={(v) => dev({ chatFont: v })}
              options={[
                { id: "system", label: t("고딕 (시스템)", "Sans (system)") },
                { id: "serif", label: t("명조", "Serif") },
              ]}
            />
          ),
        },
        {
          id: "codefont",
          label: t("코드 글꼴", "Code font"),
          desc: t("코드 블록과 도구 실행 줄", "Code blocks and tool rows"),
          control: (
            <span className="set-inline">
              <Select
                label="codefont"
                value={device.codeFont}
                onChange={(v) => dev({ codeFont: v as DeviceSettings["codeFont"] })}
                options={[
                  { id: "ui-mono", label: "SF Mono" },
                  { id: "jetbrains", label: "JetBrains Mono" },
                  { id: "menlo", label: "Menlo" },
                ]}
              />
              <NumberField label="codesize" value={device.codeSize} onCommit={(v) => dev({ codeSize: v })} min={10} max={18} step={0.5} unit="px" width={56} />
            </span>
          ),
        },
        {
          id: "widths",
          label: t("사이드바와 오른쪽 패널 폭", "Sidebar and panel width"),
          desc: t(
            `지금 ${props.sidebarWidth}px, ${props.drawerWidth}px. 끌어서 바꾼 폭을 268px, 480px로 되돌립니다.`,
            `Now ${props.sidebarWidth}px and ${props.drawerWidth}px. Resets to 268px and 480px.`
          ),
          control: (
            <button type="button" className="set-btn" onClick={props.resetWidths}>
              {t("되돌리기", "Reset")}
            </button>
          ),
        },
      ],
      extra: (
        <div className="set-preview" aria-label={t("미리보기", "Preview")}>
          <div className="set-preview-label">{t("미리보기", "Preview")}</div>
          <div className="md-body">
            <p>
              {t("테스트 47건이 모두 통과했습니다. ", "All 47 tests passed. ")}
              <code>compact-policy.ts</code>
              {t("가 압축 기준을 설정에서 읽도록 바꿨고, 남은 일은 두 가지입니다.", " now reads the threshold from settings. Two things remain:")}
            </p>
            <ul>
              <li>{t("휴대폰 폭에서 저장 버튼 위치 확인", "Check the save button on phone widths")}</li>
              <li>{t("이전 설정값을 새 형식으로 옮기기", "Migrate stored values to the new format")}</li>
            </ul>
          </div>
        </div>
      ),
    },
    {
      id: "models",
      label: t("모델", "Models"),
      icon: <Cpu size={15} />,
      rows: [
        {
          id: "claudeModel",
          label: t("Claude 기본 모델", "Claude default model"),
          desc: newSessions,
          control: <Select label="claudeModel" value={s.models.claude} onChange={(v) => patch({ models: { claude: v } })} options={modelOptions("claude")} />,
        },
        {
          id: "agyModel",
          label: t("Antigravity 기본 모델", "Antigravity default model"),
          desc: t("자동은 CLI 목록에서 가장 새 Neon High를 고릅니다.", "Auto picks the newest Neon High from the CLI catalog."),
          control: (
            <Select
              label="agyModel"
              value={s.models.agy}
              onChange={(v) => patch({ models: { agy: v } })}
              options={[{ id: "auto", label: agyDefault ? t(`자동 (${agyDefault})`, `Auto (${agyDefault})`) : t("자동", "Auto") }, ...modelOptions("agy")]}
            />
          ),
        },
        {
          id: "codexModel",
          label: t("Codex 기본 모델", "Codex default model"),
          desc: t("자동은 CLI 목록에서 가장 새 Sol을 고릅니다.", "Auto picks the newest Sol from the CLI catalog."),
          control: (
            <Select
              label="codexModel"
              value={s.models.codex}
              onChange={(v) => patch({ models: { codex: v } })}
              options={[{ id: "auto", label: codexDefault ? t(`자동 (${codexDefault})`, `Auto (${codexDefault})`) : t("자동", "Auto") }, ...modelOptions("codex")]}
            />
          ),
        },
        {
          id: "followNewModels",
          label: t("새 버전이 나오면 자동으로 바꾸기", "Switch to new versions automatically"),
          desc: t(
            "Codex와 Antigravity의 최신 모델을 쓰던 세션은 다음 버전으로 옮깁니다. 일부러 옛 모델을 고른 세션은 그대로 둡니다. Claude는 CLI가 늘 최신으로 연결합니다.",
            "Codex and Antigravity sessions on the newest model move to the next version. Sessions you put on an older model stay. Claude names always point to the newest model."
          ),
          control: <Toggle label="followNewModels" on={s.models.followNewModels} onChange={(v) => patch({ models: { followNewModels: v } })} />,
        },
        {
          id: "primaryEffort",
          label: t("구현 추론 강도", "Implementer effort"),
          control: <Seg label="primaryEffort" value={s.models.primaryEffort} onChange={(v) => patch({ models: { primaryEffort: v } })} options={effortOpts} />,
        },
        {
          id: "permMode",
          label: t("Claude 권한 모드", "Claude permission mode"),
          desc: t("새 세션이 도구를 쓸 때 묻는 방식", "How new sessions ask before using tools"),
          control: (
            <Select
              label="permMode"
              value={s.models.claudePermMode}
              onChange={(v) => patch({ models: { claudePermMode: v as AppSettings["models"]["claudePermMode"] } })}
              options={CLAUDE_PERM_MODE_OPTIONS.map((o) => ({ id: o.id, label: t(o.ko, o.en) }))}
            />
          ),
        },
      ],
    },
    {
      id: "pair",
      label: t("페어 검증", "Pair review"),
      icon: <GitCompare size={15} />,
      rows: [
        {
          id: "verifier",
          label: t("검증 제공자", "Reviewer provider"),
          desc: t("구현과 같은 제공자를 고르면 설치된 다른 제공자를 씁니다.", "If it matches the implementer, another installed CLI is used."),
          control: (
            <Select
              label="verifier"
              value={s.models.verifierProvider}
              onChange={(v) => patch({ models: { verifierProvider: v as AppSettings["models"]["verifierProvider"] } })}
              options={[
                { id: "auto", label: t("자동 (설치된 다른 제공자)", "Auto (another installed CLI)") },
                { id: "claude", label: "Claude" },
                { id: "agy", label: "Antigravity" },
                { id: "codex", label: "Codex" },
              ]}
            />
          ),
        },
        {
          id: "verifierEffort",
          label: t("검증 추론 강도", "Reviewer effort"),
          control: <Seg label="verifierEffort" value={s.models.verifierEffort} onChange={(v) => patch({ models: { verifierEffort: v } })} options={effortOpts} />,
        },
        {
          id: "autoVerify",
          label: t("구현이 끝나면 바로 검증", "Review automatically after each run"),
          control: <Toggle label="autoVerify" on={s.models.autoVerify} onChange={(v) => patch({ models: { autoVerify: v } })} />,
        },
        {
          id: "allowTests",
          label: t("검증 중 테스트 실행 허용", "Let the reviewer run tests"),
          control: <Toggle label="allowTests" on={s.models.allowTests} onChange={(v) => patch({ models: { allowTests: v } })} />,
        },
        {
          id: "recipient",
          label: t("검증 결과를 받는 쪽", "Review goes to"),
          desc: t("구현 에이전트에게 넘기면 바로 고칩니다.", "Sending it to the implementer lets it fix things right away."),
          control: (
            <Seg
              label="recipient"
              value={s.models.verifyRecipient}
              onChange={(v) => patch({ models: { verifyRecipient: v } })}
              options={[{ id: "agent", label: t("구현 에이전트", "Implementer") }, { id: "user", label: t("나", "Me") }]}
            />
          ),
        },
        {
          id: "autoFallback",
          label: t("한도 소진/오류 시 자동 전환", "Auto-fallback on quota or capacity error"),
          desc: t("429, 한도 소진, 5xx 오류가 나면 잔여 한도가 남은 다른 제공자로 대화 맥락을 이어 재시도합니다.", "Retries on another provider with remaining quota when rate limits or capacity errors occur."),
          control: (
            <Toggle
              label="autoFallback"
              on={s.models.autoFallback ?? true}
              onChange={(v) => patch({ models: { autoFallback: v } })}
            />
          ),
        },
        {
          id: "fallbackOrder",
          label: t("자동 전환 우선순위", "Fallback priority order"),
          desc: t("자동 전환이 켜져 있을 때 대체 제공자를 고르는 순서입니다.", "Order used to pick a replacement provider when auto-fallback triggers."),
          control: (
            <Select
              label="fallbackOrder"
              value={(s.models.fallbackOrder ?? ["claude", "agy", "codex"]).join(",")}
              onChange={(v) => {
                const order = v.split(",").filter((x): x is Provider => x === "claude" || x === "agy" || x === "codex");
                if (order.length > 0) patch({ models: { fallbackOrder: order } });
              }}
              options={[
                { id: "claude,agy,codex", label: "Claude -> Antigravity -> Codex" },
                { id: "agy,claude,codex", label: "Antigravity -> Claude -> Codex" },
                { id: "claude,codex,agy", label: "Claude -> Codex -> Antigravity" },
                { id: "agy,codex,claude", label: "Antigravity -> Codex -> Claude" },
                { id: "codex,claude,agy", label: "Codex -> Claude -> Antigravity" },
                { id: "codex,agy,claude", label: "Codex -> Antigravity -> Claude" },
              ]}
            />
          ),
        },
      ],
    },
    {
      id: "runs",
      label: t("실행과 압축", "Runs and compaction"),
      icon: <Timer size={15} />,
      rows: [
        {
          id: "turnTimeout",
          label: t("한 번 실행의 제한 시간", "Run time limit"),
          desc: t("넘으면 실행을 끊고 본문 끝에 사유를 남깁니다. 다음 실행부터 적용됩니다.", "Longer runs stop with a reason. Applies from the next run."),
          control: (
            <NumberField label="turnTimeout" value={s.runs.turnTimeoutMinutes} onCommit={(v) => patch({ runs: { turnTimeoutMinutes: v } })} min={10} max={1440} unit={t("분", "min")} />
          ),
        },
        {
          id: "askWait",
          label: t("승인을 기다리는 시간", "Wait for approvals"),
          desc: t(
            "승인이나 질문에 이만큼 답이 없으면 실행하지 않고 닫습니다. 에이전트에는 거부가 아니라 답이 없었다고 알립니다. 위의 제한 시간에는 넣지 않습니다.",
            "Unanswered approvals and questions close without running. The agent hears that nobody answered, not that you refused. Not counted in the run time limit."
          ),
          control: (
            <NumberField label="askWait" value={s.runs.askWaitMinutes} onCommit={(v) => patch({ runs: { askWaitMinutes: v } })} min={5} max={120} unit={t("분", "min")} />
          ),
        },
        {
          id: "autoResume",
          label: t("끊긴 작업 저절로 잇기", "Go on with interrupted work"),
          desc: t(
            "앱이 다시 켜지거나 연결과 한도가 돌아오면 멈춘 곳부터 이어 갑니다. 명령을 실행하던 중에 끊겼거나 승인을 기다리던 작업은 먼저 물어보고, 직접 멈춘 작업은 잇지 않습니다.",
            "Goes on where it stopped once the app, the connection or the limit is back. Asks first when a command was under way or an approval was open. Never picks up what you stopped."
          ),
          control: <Toggle label="autoResume" on={s.runs.autoResume ?? true} onChange={(v) => patch({ runs: { autoResume: v } })} />,
        },
        {
          id: "idle",
          label: t("유휴 자동 압축", "Idle auto-compact"),
          desc: t("프롬프트 캐시(1시간)가 끝나기 전에 오래 쉬는 큰 세션을 압축합니다.", "Compacts large idle sessions before the 1h prompt cache expires."),
          control: <Toggle label="idle" on={idle?.enabled ?? false} disabled={!idle} onChange={(v) => patchIdle({ enabled: v })} />,
        },
        {
          id: "idleMinutes",
          label: t("쉬는 시간 기준", "Idle for"),
          control: <NumberField label="idleMinutes" value={idle?.idleMinutes ?? 54} onCommit={(v) => patchIdle({ idleMinutes: v })} min={15} max={480} unit={t("분", "min")} />,
        },
        {
          id: "idleTokens",
          label: t("압축할 최소 크기", "Minimum context"),
          desc: t("이보다 작은 세션은 건너뜁니다.", "Smaller sessions are skipped."),
          control: (
            <span className="set-inline">
              <span className="set-unit">Claude</span>
              <NumberField label="minTokens" value={idle?.minTokens ?? 200000} onCommit={(v) => patchIdle({ minTokens: v })} min={50000} max={1000000} step={10000} width={92} />
              <span className="set-unit">AGY</span>
              <NumberField label="agyMinTokens" value={idle?.agyMinTokens ?? 400000} onCommit={(v) => patchIdle({ agyMinTokens: v })} min={50000} max={1000000} step={10000} width={92} />
            </span>
          ),
        },
        {
          id: "agyCompact",
          label: t("Antigravity 자동 압축 기준", "Antigravity auto-compact at"),
          desc: t("토큰 수, 400K 같은 표기, 50% 같은 비율. 비우면 AGY 기본값을 씁니다.", "Tokens, 400K, or a percentage. Empty uses the AGY default."),
          control: (
            <TextField
              label="agyCompact"
              value={agy ?? ""}
              placeholder={t("AGY 기본", "AGY default")}
              onCommit={(v) => {
                api
                  .setAgyCompact(v ? v : null)
                  .then((r) => setAgy(r.settings.threshold))
                  .catch(() => api.getAgyCompact().then((r) => setAgy(r.settings.threshold)).catch(() => {}));
              }}
            />
          ),
        },
        {
          id: "claudeCompact",
          label: t("Claude 자동 압축 시점", "Claude auto-compact at"),
          desc: t("컨텍스트 막대에 표시하는 기준입니다.", "Threshold shown on the context bar."),
          control: <span className="set-readonly">{t("컨텍스트의 70%", "70% of context")}</span>,
        },
        {
          id: "warm",
          label: t("미리 띄워 둘 Claude 프로세스", "Warm Claude workers"),
          desc: t("많을수록 다음 응답이 빨리 시작하고 메모리를 더 씁니다. 0이면 응답마다 닫습니다.", "More start replies faster and use more memory. 0 closes each one after its reply."),
          control: (
            <span className="set-inline">
              <NumberField label="warmWorkers" value={s.runs.warmClaudeWorkers} onCommit={(v) => patch({ runs: { warmClaudeWorkers: v } })} min={0} max={8} unit={t("개", "")} width={52} />
              <NumberField
                label="warmIdle"
                value={s.runs.warmWorkerIdleMinutes}
                onCommit={(v) => patch({ runs: { warmWorkerIdleMinutes: v } })}
                min={1}
                max={240}
                unit={t("분 뒤 정리", "min idle")}
                width={52}
              />
            </span>
          ),
        },
      ],
    },
    {
      id: "terminal",
      label: t("터미널", "Terminal"),
      icon: <SquareTerminal size={15} />,
      rows: [
        {
          id: "termFont",
          label: t("글꼴과 크기", "Font and size"),
          desc: t("열려 있는 터미널에도 바로 적용됩니다. 화면 설정이라 이 기기에만 적용됩니다.", "Applies to open terminals right away. Per device."),
          control: (
            <span className="set-inline">
              <Select
                label="termFont"
                value={device.terminal.font}
                onChange={(v) => term({ font: v as TerminalLook["font"] })}
                options={[
                  { id: "jetbrains", label: "JetBrains Mono" },
                  { id: "sfmono", label: "SF Mono" },
                  { id: "menlo", label: "Menlo" },
                ]}
              />
              <NumberField label="termSize" value={device.terminal.fontSize} onCommit={(v) => term({ fontSize: v })} min={9} max={24} step={0.5} unit="px" width={60} />
            </span>
          ),
        },
        {
          id: "termLine",
          label: t("줄 간격", "Line height"),
          control: (
            <Seg
              label="termLine"
              value={device.terminal.lineHeight}
              onChange={(v) => term({ lineHeight: v })}
              options={[
                { id: 1.2, label: t("좁게", "Tight") },
                { id: 1.35, label: t("보통", "Normal") },
                { id: 1.5, label: t("넓게 (기본)", "Roomy (default)") },
              ]}
            />
          ),
        },
        {
          id: "termTheme",
          label: t("색 테마", "Color theme"),
          desc: t("앱을 따라가면 밝게와 어둡게가 앱 테마와 함께 바뀝니다.", "Following the app switches with the app theme."),
          control: (
            <Seg
              label="termTheme"
              value={device.terminal.theme}
              onChange={(v) => term({ theme: v })}
              options={[
                { id: "app", label: t("앱 따라가기", "Match app") },
                { id: "light", label: t("밝게", "Light") },
                { id: "dark", label: t("어둡게", "Dark") },
              ]}
            />
          ),
        },
        {
          id: "termBlink",
          label: t("커서 깜빡임", "Blinking cursor"),
          control: <Toggle label="termBlink" on={device.terminal.cursorBlink} onChange={(v) => term({ cursorBlink: v })} />,
        },
        {
          id: "scrollback",
          label: t("되돌려 볼 줄 수", "Scrollback"),
          control: <NumberField label="scrollback" value={device.terminal.scrollback} onCommit={(v) => term({ scrollback: Math.round(v) })} min={500} max={100000} step={500} unit={t("줄", "lines")} width={84} />,
        },
        {
          id: "termLimits",
          label: t("동시 터미널과 자동 종료", "Terminals and idle close"),
          desc: t("넘으면 가장 오래 안 쓴 터미널을 닫고, 보는 사람 없이 이 시간이 지나면 닫습니다.", "Beyond the limit the least recently used terminal closes; unwatched terminals close after this long."),
          control: (
            <span className="set-inline">
              <NumberField label="termMax" value={s.terminal.maxSessions} onCommit={(v) => patch({ terminal: { maxSessions: v } })} min={1} max={32} unit={t("개", "")} width={52} />
              <NumberField label="termIdle" value={s.terminal.idleMinutes} onCommit={(v) => patch({ terminal: { idleMinutes: v } })} min={5} max={1440} unit={t("분", "min")} width={60} />
            </span>
          ),
        },
      ],
      extra: <TerminalPreview look={device.terminal} />,
    },
    {
      id: "notify",
      label: t("알림", "Notifications"),
      icon: <Bell size={15} />,
      rows: [
        {
          id: "desktop",
          label: t("이 기기의 데스크톱 알림", "Desktop notifications on this device"),
          desc:
            permission === "granted"
              ? t("시스템 알림으로 알려 줍니다.", "Shown as system notifications.")
              : permission === "denied"
                ? t("시스템 설정에서 Bridge 알림이 막혀 있습니다.", "Notifications are blocked in system settings.")
                : permission === "unsupported"
                  ? t("이 화면에서는 시스템 알림을 쓸 수 없습니다.", "System notifications are not available here.")
                  : t("처음 켤 때 알림 권한을 묻습니다.", "Asks for permission the first time."),
          control: (
            <Seg
              label="desktop"
              value={device.notifyDesktop}
              onChange={(v) => {
                dev({ notifyDesktop: v });
                if (v !== "off" && notificationPermission() === "default") {
                  void requestNotificationPermission().then(setPermission);
                }
              }}
              options={[
                { id: "off", label: t("끔", "Off") },
                { id: "hidden", label: t("창이 가려졌을 때", "When hidden") },
                { id: "always", label: t("항상", "Always") },
              ]}
            />
          ),
        },
        {
          id: "scope",
          label: t("알림 받을 세션", "Sessions to notify"),
          control: (
            <Seg
              label="scope"
              value={device.notifyScope}
              onChange={(v) => dev({ notifyScope: v })}
              options={[
                { id: "current", label: t("보고 있는 세션", "Current") },
                { id: "all", label: t("모든 세션", "All") },
              ]}
            />
          ),
        },
        {
          id: "sound",
          label: t("알림 소리", "Sound"),
          desc: t("Bridge 창이 열려 있을 때 짧은 소리를 냅니다.", "Plays a short chime while Bridge is open."),
          control: (
            <span className="set-inline">
              <button type="button" className="set-btn" onClick={() => playChime("ok")}>
                {t("들어 보기", "Preview")}
              </button>
              <Toggle label="sound" on={device.notifySound} onChange={(v) => dev({ notifySound: v })} />
            </span>
          ),
        },
        {
          id: "desktopTest",
          label: t("데스크톱 알림 시험", "Test desktop notification"),
          desc: t("창을 보고 있으면 \"항상\"일 때만 뜹니다.", "While the window is in front it only shows with \"Always\"."),
          control: (
            <button
              type="button"
              className="set-btn"
              onClick={() => {
                void requestNotificationPermission().then((p) => {
                  setPermission(p);
                  // Round trip through the server so the real notification path is exercised
                  void api.notifyTest().catch(() => {
                    showDesktopNotification(t("Bridge 알림 시험", "Bridge test notification"), t("서버에 닿지 못했습니다.", "Could not reach the server."));
                  });
                });
              }}
            >
              {t("보내 보기", "Send")}
            </button>
          ),
        },
        {
          id: "events",
          label: t("휴대폰으로 보낼 알림", "Push these to the phone"),
          stack: true,
          control: (
            <div className="set-checks">
              {(
                [
                  ["done", t("작업 완료", "Run finished")],
                  ["error", t("실행 오류", "Run error")],
                  ["permission", t("승인 요청", "Approval needed")],
                  ["question", t("선택 요청", "Choice needed")],
                  ["childReport", t("하위 세션 보고", "Sub-session report")],
                ] as const
              ).map(([id, label]) => (
                <label key={id} className="set-check">
                  <input type="checkbox" checked={s.notify.events[id]} onChange={(e) => patch({ notify: { events: { [id]: e.target.checked } } })} />
                  <span>{label}</span>
                </label>
              ))}
            </div>
          ),
        },
        {
          id: "doneMin",
          label: t("완료 푸시는 이만큼 걸린 작업만", "Finished pushes only after"),
          desc: t("짧은 응답마다 휴대폰이 울리지 않게 합니다.", "Keeps short replies from buzzing the phone."),
          control: <NumberField label="doneMin" value={s.notify.doneMinSeconds} onCommit={(v) => patch({ notify: { doneMinSeconds: v } })} min={0} max={3600} unit={t("초", "s")} width={64} />,
        },
        {
          id: "webpush",
          label: t("이 기기에서 푸시 받기", "Push to this device"),
          desc: blocker
            ? blockerText[blocker]
            : push.status?.appOnThisDevice
              ? push.subscribed
                ? t("이 폰은 브릿지 앱이 알림을 받습니다. 웹 푸시는 그동안 쉽니다.", "The Bridge app on this phone gets the notifications. Web push rests meanwhile.")
                : t("이 폰은 브릿지 앱이 알림을 받습니다.", "The Bridge app on this phone gets the notifications.")
              : push.subscribed
              ? t("이 기기는 푸시를 받고 있습니다.", "This device receives pushes.")
              : t("Bridge 창이 닫혀 있어도 알림을 받습니다.", "Get notified even when Bridge is closed."),
          control: (
            <button
              type="button"
              className="set-btn"
              disabled={Boolean(blocker) || pushBusy || !push.status}
              onClick={() => {
                setPushBusy(true);
                setPushMsg("");
                const op = push.subscribed ? unsubscribePush() : subscribePush(push.status!.publicKey).then(() => undefined);
                op.then(() => {
                  if (!s.notify.webPush) patch({ notify: { webPush: true } });
                })
                  .catch((err: unknown) => {
                    const code = err instanceof Error ? err.message : String(err);
                    setPushMsg(
                      code === "permission-denied"
                        ? t("알림 권한이 거부되었습니다. 기기 설정에서 Bridge 알림을 허용해 주세요.", "Permission denied. Allow Bridge notifications in device settings.")
                        : t(`푸시를 켜지 못했습니다: ${code}`, `Could not enable push: ${code}`)
                    );
                  })
                  .finally(() => {
                    setPushBusy(false);
                    setPermission(notificationPermission());
                    push.refresh();
                  });
              }}
            >
              {push.subscribed ? t("끄기", "Turn off") : t("켜기", "Turn on")}
            </button>
          ),
        },
        {
          id: "devices",
          label: t("푸시를 받는 기기", "Devices receiving push"),
          desc: (
            <>
              {subs.length + apps.length === 0
                ? t("아직 없습니다.", "None yet.")
                : [...apps.map((a) => ({ label: `${a.name || "iPhone"} ${t("브릿지 앱", "Bridge app")}`, createdAt: a.createdAt })), ...subs]
                    .map((d) => `${d.label || t("기기", "Device")} (${new Date(d.createdAt).toLocaleDateString(lang === "ko" ? "ko-KR" : "en-US")})`)
                    .join(", ")}
              {pushMsg && <div className="set-msg">{pushMsg}</div>}
            </>
          ),
          control: (
            <button
              type="button"
              className="set-btn"
              disabled={subs.length + apps.length === 0 && !s.notify.webhookUrl && !s.notify.sshHost}
              onClick={() => {
                setPushMsg("");
                api
                  .pushTest()
                  .then((r) => {
                    setPushMsg(describePushResults(r.results, subs, t));
                    push.refresh();
                  })
                  .catch((err) => setPushMsg(String(err instanceof Error ? err.message : err)));
              }}
            >
              {t("시험 푸시 보내기", "Send test push")}
            </button>
          ),
        },
        {
          id: "webhook",
          label: t("웹훅으로도 보내기", "Also send to a webhook"),
          desc: t("ntfy 같은 알림 서비스 주소. title, body, level을 JSON으로 보냅니다.", "A notification service URL such as ntfy. Sends title, body and level as JSON."),
          stack: true,
          control: (
            <div className="set-fields">
              <TextField label="webhookUrl" type="url" full value={s.notify.webhookUrl} placeholder="https://" onCommit={(v) => patch({ notify: { webhookUrl: v } })} />
              <TextField
                label="webhookToken"
                type="password"
                full
                value=""
                placeholder={s.notify.hasWebhookToken ? t("토큰 저장됨 (바꾸려면 입력)", "Token saved (type to replace)") : t("Bearer 토큰 (선택)", "Bearer token (optional)")}
                onCommit={(v) => {
                  if (v) patch({ notify: { webhookToken: v } });
                }}
              />
            </div>
          ),
        },
        {
          id: "ssh",
          label: t("SSH 중계로 보내기", "Send through an SSH relay"),
          desc: t("다른 서버의 알림 주소로 SSH를 거쳐 보냅니다. 비우면 쓰지 않습니다.", "Posts to a notify endpoint on another host over SSH. Leave empty to skip."),
          stack: true,
          control: (
            <div className="set-fields">
              <TextField label="sshHost" full value={s.notify.sshHost} placeholder={t("호스트 (예: user@server)", "Host (e.g. user@server)")} onCommit={(v) => patch({ notify: { sshHost: v } })} />
              <TextField label="sshEndpoint" full value={s.notify.sshEndpoint} placeholder="https://127.0.0.1:3000/internal/notify" onCommit={(v) => patch({ notify: { sshEndpoint: v } })} />
              <TextField label="sshTokenPath" full value={s.notify.sshTokenPath} placeholder={t("토큰 파일 경로 (선택)", "Token file path (optional)")} onCommit={(v) => patch({ notify: { sshTokenPath: v } })} />
            </div>
          ),
        },
      ],
    },
    voiceSection(connectors),
    telegramSection(connectors, props.onEditBot),
    slackSection(connectors),
    { id: "devices", label: t("기기", "Devices"), icon: <Smartphone size={15} />, rows: [], extra: <><MacSettings s={s} patch={patch} /><DeviceSettingsPage /></> },
    {
      id: "advanced",
      label: t("고급", "Advanced"),
      icon: <SlidersHorizontal size={15} />,
      rows: [
        ...(updates.bridge && updates.state ? [appUpdateRow(updates.bridge, updates.state, t)] : []),
        {
          id: "cliUpdate",
          label: t("CLI 자동 업데이트", "CLI auto-update"),
          desc: t("claude update와 codex update를 주기적으로 실행합니다.", "Runs claude update and codex update on a schedule."),
          control: (
            <span className="set-inline">
              <Seg
                label="cliUpdate"
                value={s.advanced.cliUpdateMode}
                onChange={(v) => patch({ advanced: { cliUpdateMode: v } })}
                options={[
                  { id: "on", label: t("켜짐", "On") },
                  { id: "record", label: t("버전만 기록", "Record only") },
                  { id: "off", label: t("꺼짐", "Off") },
                ]}
              />
              <NumberField label="cliHours" value={s.advanced.cliUpdateHours} onCommit={(v) => patch({ advanced: { cliUpdateHours: v } })} min={1} max={168} unit={t("시간마다", "h")} width={52} />
            </span>
          ),
        },
        {
          id: "usagePoll",
          label: t("사용량 새로고침", "Usage refresh"),
          control: <NumberField label="usagePoll" value={s.advanced.usagePollMinutes} onCommit={(v) => patch({ advanced: { usagePollMinutes: v } })} min={1} max={60} unit={t("분마다", "min")} width={52} />,
        },
        {
          id: "sizes",
          label: t("파일 크기 상한", "File size limits"),
          desc: t("첨부와 미리보기", "Attachments and previews"),
          control: (
            <span className="set-inline">
              <span className="set-unit">{t("첨부", "Attach")}</span>
              <NumberField label="uploadMax" value={s.advanced.uploadMaxMB} onCommit={(v) => patch({ advanced: { uploadMaxMB: v } })} min={1} max={100} unit="MB" width={52} />
              <span className="set-unit">{t("미리보기", "Preview")}</span>
              <NumberField label="previewMax" value={s.advanced.previewMaxMB} onCommit={(v) => patch({ advanced: { previewMaxMB: v } })} min={1} max={200} unit="MB" width={52} />
            </span>
          ),
        },
        {
          id: "remote",
          label: t("Tailscale 원격 접속", "Tailscale remote access"),
          desc: !props.health?.remoteDnsUrl
            ? t("Tailscale이 실행 중이 아니라 원격 주소가 없습니다.", "Tailscale is not running, so there is no remote address.")
            : !s.advanced.remoteAccess
              ? t("꺼져 있어 휴대폰에서 열 수 없습니다.", "Off: the phone cannot connect.")
              : props.health.remoteHttpsUrl
                ? t(
                    `켜져 있습니다. https 인증서는 ${new Date(props.health.certValidTo ?? "").toLocaleDateString("ko-KR")}까지이고 만료 30일 전에 자동으로 다시 받습니다.`,
                    `On. The https certificate is valid until ${new Date(props.health.certValidTo ?? "").toLocaleDateString("en-US")} and is renewed 30 days before expiry.`
                  )
                : s.advanced.phoneHttps
                  ? props.health.certError
                    ? t(`켜져 있습니다. https 인증서를 받지 못했습니다: ${props.health.certError}`, `On. Could not get the https certificate: ${props.health.certError}`)
                    : t("켜져 있습니다. https 주소를 준비하고 있습니다.", "On. Preparing the https address.")
                  : t("켜져 있습니다.", "On."),
          control: <Toggle label="remote" on={s.advanced.remoteAccess} onChange={(v) => patch({ advanced: { remoteAccess: v } })} />,
        },
        {
          id: "phoneHttps",
          label: t("휴대폰용 https 주소", "Phone https address"),
          desc: t(
            "휴대폰 푸시와 홈 화면 앱에 필요합니다. 켜면 tailscale cert로 인증서를 받아 다음 포트에 https를 엽니다. 인증서를 받으면 이 Mac의 이름이 공개 인증서 기록(Certificate Transparency)에 남습니다.",
            "Needed for phone push and the Home Screen app. Turning it on gets a certificate with tailscale cert and opens https on the next port. The certificate puts this Mac's name in public Certificate Transparency logs."
          ),
          control: (
            <Toggle
              label="phoneHttps"
              on={s.advanced.phoneHttps}
              onChange={(v) => {
                if (
                  v &&
                  !window.confirm(
                    t(
                      "휴대폰용 https 주소를 켭니다.\n기기 이름이 인증서 공개 기록에 남습니다.\n계속할까요?",
                      "Turn on the phone https address?\nThe device name will appear in public certificate logs.\nContinue?"
                    )
                  )
                ) {
                  return;
                }
                patch({ advanced: { phoneHttps: v } });
              }}
            />
          ),
        },
        ...(phone
          ? [
              {
                id: "phoneQr",
                label: t("휴대폰으로 열기", "Open on the phone"),
                desc: phone.secure
                  ? t("휴대폰 카메라로 QR을 찍어 Safari에서 연 뒤 공유, 홈 화면에 추가를 누르면 앱처럼 열리고 푸시도 받습니다.", "Scan the QR with the phone camera, open it in Safari, then Share, Add to Home Screen: it opens like an app and gets push.")
                  : t("https 주소가 없어 푸시와 홈 화면 앱은 쓸 수 없습니다. 위의 휴대폰용 https 주소를 켜면 이 QR이 https로 바뀝니다.", "No https address, so push and the Home Screen app are off. Turn on the phone https address above and this QR switches to https."),
                stack: true,
                control: <PhoneQr url={phone.primary} />,
              },
            ]
          : []),
        {
          id: "computerUse",
          label: t("컴퓨터 사용 도구", "Computer use tools"),
          desc: t("세션이 화면을 보고 마우스와 키보드를 쓸 수 있게 합니다. 새 세션부터 적용됩니다.", "Lets sessions see the screen and use mouse and keyboard. Applies to new sessions."),
          control: <Toggle label="computerUse" on={s.advanced.computerUse} onChange={(v) => patch({ advanced: { computerUse: v } })} />,
        },
        {
          id: "presets",
          label: t("브라우저 바로가기 주소", "Browser shortcuts"),
          desc: t("쉼표로 구분합니다.", "Comma separated."),
          stack: true,
          control: (
            <TextField
              label="presets"
              full
              value={s.advanced.browserPresets.join(", ")}
              onCommit={(v) =>
                patch({
                  advanced: {
                    browserPresets: v
                      .split(",")
                      .map((x) => x.trim())
                      .filter(Boolean)
                      .map((x) => (/^https?:\/\//i.test(x) ? x : `http://${x}`)),
                  },
                })
              }
            />
          ),
        },
      ],
    },
  ];
}

/** "Mac Chrome: 전달됨, iPhone Safari: 거부 403" from the per-channel results of /api/push/test. */
function describePushResults(
  results: PushTestResults,
  subs: PushStatus["subscriptions"],
  t: (ko: string, en: string) => string
): string {
  const app = {
    sent: t("전달됨", "delivered"),
    gone: t("앱이 지워져 목록에서 뺐습니다", "app removed, dropped from the list"),
    failed: t("발송 서버나 애플이 답하지 않음", "no answer from the relay or Apple"),
  };
  const web = results.web.map((r) => {
    const label = subs.find((sub) => sub.endpoint === r.endpoint)?.label || t("기기", "Device");
    if (r.status >= 200 && r.status < 300) return `${label}: ${t("전달됨", "delivered")}`;
    if (r.status === 404 || r.status === 410) return `${label}: ${t("만료되어 목록에서 뺐습니다", "expired, removed")}`;
    return `${label}: ${t("거부", "rejected")} ${r.status || ""} ${r.error ?? ""}`.trim();
  });
  const parts = [...results.app.map((r) => `${t("브릿지 앱", "Bridge app")}: ${app[r]}`), ...web];
  return parts.length > 0 ? parts.join(", ") : t("웹훅과 SSH 중계로 보냈습니다.", "Sent to the webhook and SSH relay.");
}

/** Small static sample in the chosen terminal look, so changes are visible without opening a terminal. */
function TerminalPreview({ look }: { look: TerminalLook }) {
  const { t } = useI18n();
  const appTheme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  const mode = look.theme === "app" ? appTheme : look.theme;
  return (
    <div className="set-preview">
      <div className="set-preview-label">{t("미리보기", "Preview")}</div>
      <pre
        className={`set-term-preview ${mode}`}
        style={{ fontFamily: TERMINAL_FONTS[look.font], fontSize: look.fontSize, lineHeight: look.lineHeight }}
      >
        <span className="tp-dim">~/agent-orchestration</span> <span className="tp-accent">main</span> % npm test{"\n"}
        <span className="tp-ok">ℹ pass 108</span>{"\n"}
        <span className="tp-dim">ℹ fail 0</span>{"\n"}
        <span className="tp-dim">~/agent-orchestration</span> <span className="tp-accent">main</span> % <span className="tp-cursor"> </span>
      </pre>
    </div>
  );
}

function SectionRows({ section }: { section: Section }) {
  return (
    <>
      <div className="set-rows">
        {section.rows.map((row) => (
          <div key={row.id} className={`set-row ${row.stack ? "stack" : ""}`}>
            <div className="set-row-text">
              <div className="set-row-label">{row.label}</div>
              {row.desc && <div className="set-row-desc">{row.desc}</div>}
            </div>
            <div className="set-row-control">{row.control}</div>
          </div>
        ))}
      </div>
      {section.extra}
    </>
  );
}

/** Settings window: left tabs on desktop; on phones a list that opens one section at a time. */
export function SettingsModal({ initialTab, onClose, ...props }: SettingsShellProps & { initialTab?: string; onClose: () => void }) {
  const { t } = useI18n();
  const { saveError } = useAppSettings();
  const sections = useSections(props);
  const [active, setActive] = useState(initialTab || "general");
  const [mobileDetail, setMobileDetail] = useState(Boolean(initialTab));
  const current = sections.find((s) => s.id === active) ?? sections[0];
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="set-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`set-modal ${mobileDetail ? "show-detail" : ""}`} role="dialog" aria-modal="true" aria-label={t("설정", "Settings")}>
        <nav className="set-modal-nav">
          <div className="set-modal-title">
            <span>{t("설정", "Settings")}</span>
            <button type="button" className="icon-btn set-mobile-only" onClick={onClose} aria-label={t("닫기", "Close")}>
              <X size={18} />
            </button>
          </div>
          {sections.map((s) => (
            <button
              key={s.id}
              type="button"
              className={`set-nav-item ${current && s.id === current.id ? "active" : ""}`}
              onClick={() => {
                setActive(s.id);
                setMobileDetail(true);
              }}
            >
              {s.icon}
              <span>{s.label}</span>
              <ChevronRight size={14} className="set-mobile-only set-nav-chev" />
            </button>
          ))}
        </nav>
        <section className="set-modal-body">
          <header className="set-modal-head">
            <button type="button" className="icon-btn set-mobile-only" onClick={() => setMobileDetail(false)} aria-label={t("뒤로", "Back")}>
              <ChevronLeft size={20} />
            </button>
            <h2>{current?.label ?? t("설정", "Settings")}</h2>
            <button type="button" className="icon-btn" onClick={onClose} aria-label={t("닫기", "Close")}>
              <X size={18} />
            </button>
          </header>
          <div className="set-modal-scroll">
            {saveError && <div className="set-error">{t(`저장하지 못했습니다: ${saveError}`, `Could not save: ${saveError}`)}</div>}
            {current ? <SectionRows section={current} /> : <div className="set-row-desc">{t("불러오는 중", "Loading")}</div>}
          </div>
        </section>
      </div>
    </div>
  );
}
