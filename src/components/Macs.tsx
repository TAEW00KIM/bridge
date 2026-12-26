import React, { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { useI18n } from "../i18n";
import { useAppSettings } from "../settingsStore";
import type { AppSettings, AppSettingsPatch, MacState, MacsState, OtherMac } from "../types";
import { parseMacAddress } from "../utils/macAddress";

type T = ReturnType<typeof useI18n>["t"];

const desktop = () => (typeof window === "undefined" ? undefined : window.bridgeDesktop?.macs);

/** What the app knows about the other Macs. null in a browser, which can only follow the links. */
function useMacs(): MacsState | null {
  const [state, setState] = useState<MacsState | null>(null);
  useEffect(() => {
    const app = desktop();
    if (!app) return;
    let alive = true;
    app.list().then((s) => alive && setState(s)).catch(() => {});
    const off = app.onState((s) => alive && setState(s));
    // Said by the server once the list is saved.
    const changed = () => void app.reload?.().catch(() => {});
    window.addEventListener("bridge:settings-changed", changed);
    return () => {
      alive = false;
      off();
      window.removeEventListener("bridge:settings-changed", changed);
    };
  }, []);
  return state;
}

/** One short phrase, the most pressing thing first. */
function inShort(m: MacState, appVersion: string, t: T): string {
  switch (m.state) {
    case "connected":
      if (m.waiting > 0) return t(`답 기다림 ${m.waiting}`, `${m.waiting} waiting`);
      if (m.running > 0) return t(`작업 중 ${m.running}`, `${m.running} running`);
      return m.version === appVersion ? "" : t("버전이 다름", "other version");
    case "unregistered":
      return t("등록 필요", "not registered");
    case "tailscale-off":
      return t("Tailscale 꺼짐", "Tailscale off");
    case "not-in-tailnet":
      return t("전용망에 없음", "not in tailnet");
    case "offline":
      return t("꺼져 있음", "off");
    case "no-answer":
      return t("답 없음", "no answer");
    case "refused":
      return t("원격 꺼짐", "remote off");
    case "certificate":
      return t("인증서 문제", "bad certificate");
    case "no-page":
      return t("화면 준비 안 됨", "no page");
    case "this-mac":
      return t("이 맥의 주소", "this Mac");
    case "not-bridge":
      return t("Bridge 없음", "no Bridge");
    default:
      return "";
  }
}

/** The name of the Mac on the screen. With other Macs on the list, a way to them. */
export function MacPicker() {
  const { t } = useI18n();
  const { server: settings } = useAppSettings();
  const macs = useMacs();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
      window.removeEventListener("blur", close);
    };
  }, [open]);

  const app = desktop();
  const here = settings?.macs?.name ?? "";
  const links: OtherMac[] = app ? [] : settings?.macs?.others ?? [];
  const current = macs?.macs.find((m) => m.id === macs.current);
  const title = current?.name || here || "Bridge";
  if (!macs?.macs.length && links.length === 0) {
    return (
      <div className="brand">
        <span>{title}</span>
      </div>
    );
  }
  const go = (id: string) => {
    setOpen(false);
    if (id !== macs?.current) void app?.open(id);
  };
  return (
    <div className="mac-pick" ref={box}>
      <button type="button" className="mac-pick-btn" aria-expanded={open} aria-haspopup="menu" title={t("다른 맥 보기", "Show another Mac")} onClick={() => setOpen((v) => !v)}>
        <span>{title}</span>
        <ChevronDown size={13} />
      </button>
      {open && (
        <div className="mac-menu" role="menu">
          {macs ? (
            <>
              <button type="button" role="menuitem" aria-current={macs.current === "this"} onClick={() => go("this")}>
                {macs.thisName || t("이 맥", "This Mac")}
              </button>
              {macs.macs.map((m) => (
                <button key={m.id} type="button" role="menuitem" aria-current={m.id === macs.current} onClick={() => go(m.id)}>
                  {m.name}
                  <small>{inShort(m, macs.appVersion, t)}</small>
                </button>
              ))}
              <hr />
              <button type="button" role="menuitem" onClick={() => { setOpen(false); void app?.settings(); }}>
                {t("맥 추가와 관리", "Add and manage Macs")}
              </button>
            </>
          ) : (
            <>
              <button type="button" role="menuitem" aria-current onClick={() => setOpen(false)}>
                {here || t("지금 보는 맥", "This Mac")}
              </button>
              {links.map((m) => (
                <a key={m.url} role="menuitem" href={m.url} onClick={() => setOpen(false)}>
                  {m.name}
                </a>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Another Mac needs an answer: nothing on this screen would tell. */
export function MacsWaiting() {
  const { t } = useI18n();
  const macs = useMacs();
  const waiting = macs?.macs.filter((m) => m.id !== macs.current && m.state === "connected" && m.waiting > 0) ?? [];
  if (waiting.length === 0) return null;
  return (
    <>
      {waiting.map((m) => (
        <button key={m.id} type="button" className="macs-waiting" onClick={() => void desktop()?.open(m.id)}>
          {t(`${m.name}에서 답을 기다립니다 (${m.waiting})`, `${m.name} waits for an answer (${m.waiting})`)}
        </button>
      ))}
    </>
  );
}

function inFull(m: MacState, appVersion: string, t: T): string {
  if (m.state !== "connected") return m.state ? inShort(m, appVersion, t) : t("확인하는 중", "checking");
  const version = !m.version
    ? t("이전 버전이라 그 창에는 맥 목록이 없고, 메뉴 막대의 맥에서 바꿉니다", "an earlier version: its window has no list of Macs, use Mac in the menu bar")
    : m.version === appVersion
      ? t(`버전 ${m.version}`, `version ${m.version}`)
      : t(`버전 ${m.version} (이 앱은 ${appVersion})`, `version ${m.version} (this app is ${appVersion})`);
  return [t("연결됨", "connected"), m.waiting > 0 && t(`답 기다림 ${m.waiting}`, `${m.waiting} waiting`), m.running > 0 && t(`작업 중 ${m.running}`, `${m.running} running`), version].filter(Boolean).join(", ");
}

/** Top of the devices page: what this Mac is called and which others there are. */
export function MacSettings({ s, patch }: { s: AppSettings; patch: (p: AppSettingsPatch) => void }) {
  const { t } = useI18n();
  const macs = useMacs();
  const app = desktop();
  const saved = s.macs ?? { name: "", others: [] };
  const [name, setName] = useState(saved.name);
  useEffect(() => setName(saved.name), [saved.name]);
  const [adding, setAdding] = useState({ name: "", url: "" });
  const [error, setError] = useState("");
  const [found, setFound] = useState<OtherMac[] | null>(null);
  const [looking, setLooking] = useState(false);

  const add = useCallback(
    (mac: OtherMac) => {
      const url = parseMacAddress(mac.url);
      if (!url) return setError(t("https로 시작하는 Tailscale 주소를 넣어 주세요. 예: https://mac.tail00000.ts.net:4174", "This needs a Tailscale address with https, such as https://mac.tail00000.ts.net:4174"));
      if (saved.others.some((o) => o.url === url)) return setError(t("이미 목록에 있습니다.", "Already on the list."));
      setError("");
      setAdding({ name: "", url: "" });
      setFound((f) => f?.filter((o) => o.url !== url) ?? null);
      patch({ macs: { others: [...saved.others, { name: mac.name.trim(), url }] } });
    },
    [patch, saved.others, t]
  );
  const find = async () => {
    setLooking(true);
    setError("");
    const res = await app?.find?.().catch(() => null);
    setLooking(false);
    if (res?.error) setError(t("Tailscale이 꺼져 있어 찾을 수 없습니다.", "Tailscale is off, so nothing can be found."));
    setFound(res?.found ?? []);
  };
  const remove = (o: OtherMac) => {
    if (window.confirm(t(`${o.name}을(를) 목록에서 지웁니다.\n이 앱에 저장된 등록도 지워져, 다시 보려면 그 맥에서 허용해야 합니다.`, `Take ${o.name} off the list?\nIts registration in this app goes, too, and it has to be allowed on that Mac again.`))) {
      patch({ macs: { others: saved.others.filter((x) => x.url !== o.url) } });
    }
  };
  // The settings of the other Mac: its list is for phones that open it, and this app does not use it.
  const elsewhere = Boolean(window.bridgeDesktop?.otherMac);
  return (
    <section className="mac-settings">
      <div className="set-rows">
        <div className="set-row">
          <div className="set-row-text">
            <div className="set-row-label">{t("이 맥의 이름", "Name of this Mac")}</div>
            <div className="set-row-desc">{t("왼쪽 위와 휴대폰 홈 화면 아이콘에 나옵니다.", "Shown at the top left and under the icon on a phone's Home Screen.")}</div>
          </div>
          <div className="set-row-control">
            <input
              className="set-text"
              aria-label={t("이 맥의 이름", "Name of this Mac")}
              value={name}
              maxLength={24}
              placeholder="Bridge"
              onChange={(e) => setName(e.target.value)}
              onBlur={() => name.trim() !== saved.name && patch({ macs: { name: name.trim() } })}
              onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && e.currentTarget.blur()}
            />
          </div>
        </div>
        {!elsewhere &&
          saved.others.map((o) => {
            const m = macs?.macs.find((x) => x.url === o.url);
            return (
              <div key={o.url} className="set-row">
                <div className="set-row-text">
                  <div className="set-row-label">{o.name}</div>
                  <div className="set-row-desc">{[m && inFull(m, macs?.appVersion ?? "", t), o.url.replace("https://", "")].filter(Boolean).join(", ")}</div>
                </div>
                <div className="set-row-control">
                  <span className="set-inline">
                    {m ? (
                      <button type="button" className="set-btn" onClick={() => void app?.open(m.id)}>
                        {m.state === "unregistered" ? t("등록", "Register") : t("보기", "Show")}
                      </button>
                    ) : (
                      !app && (
                        <a className="set-btn" href={o.url}>
                          {t("열기", "Open")}
                        </a>
                      )
                    )}
                    <button type="button" className="set-btn" aria-label={t(`${o.name} 지우기`, `Remove ${o.name}`)} onClick={() => remove(o)}>
                      {t("지우기", "Remove")}
                    </button>
                  </span>
                </div>
              </div>
            );
          })}
        {!elsewhere && (
          <div className="set-row stack">
            <div className="set-row-text">
              <div className="set-row-label">{t("다른 맥 추가", "Add another Mac")}</div>
              <div className="set-row-desc">
                {app
                  ? t("Bridge가 켜져 있고 https 주소가 있는 맥을 전용망에서 찾습니다. 추가한 뒤 처음 열 때 그 맥에서 이 맥을 허용합니다.", "Looks in your tailnet for Macs with Bridge on and an https address. The first time you open one, allow this Mac there.")
                  : t("추가하면 왼쪽 위 이름을 눌러 그 맥으로 갑니다. 휴대폰에서는 맥마다 홈 화면에 따로 추가하는 편이 빠릅니다.", "Once added, tap the name at the top left to go there. On a phone it is quicker to add each Mac to the Home Screen.")}
              </div>
            </div>
            {found?.map((o) => (
              <div key={o.url} className="set-inline mac-found">
                <span className="set-row-desc">{`${o.name}, ${o.url.replace("https://", "")}`}</span>
                <button type="button" className="set-btn" onClick={() => add(o)}>
                  {t("추가", "Add")}
                </button>
              </div>
            ))}
            {found?.length === 0 && !error && <div className="set-row-desc">{t("새로 찾은 맥이 없습니다. 아래에 주소를 직접 넣을 수 있습니다.", "Nothing new found. You can type the address below.")}</div>}
            <form
              className="mac-add"
              onSubmit={(e) => {
                e.preventDefault();
                add(adding);
              }}
            >
              <input className="set-text" aria-label={t("이름", "Name")} placeholder={t("이름", "Name")} maxLength={24} value={adding.name} onChange={(e) => setAdding({ ...adding, name: e.target.value })} />
              <input className="set-text" aria-label={t("주소", "Address")} placeholder="https://mac.tail00000.ts.net:4174" inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={adding.url} onChange={(e) => setAdding({ ...adding, url: e.target.value })} />
              <button type="submit" className="set-btn" disabled={!adding.url.trim()}>
                {t("추가", "Add")}
              </button>
              {app?.find && (
                <button type="button" className="set-btn" disabled={looking} onClick={() => void find()}>
                  {looking ? t("찾는 중", "Looking") : t("찾기", "Find")}
                </button>
              )}
            </form>
            {error && <div className="set-error">{error}</div>}
          </div>
        )}
      </div>
      <h3 className="set-group-title mac-devices-title">{t("등록한 기기", "Registered devices")}</h3>
    </section>
  );
}
