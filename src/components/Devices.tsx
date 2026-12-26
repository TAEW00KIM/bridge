import React, { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import { useI18n } from "../i18n";
import type { DeviceRequest, DevicesReport, RemoteDevice } from "../types";

interface DevicesState {
  report: DevicesReport | null;
  /** When the report came: the time left counts from there. */
  at: number;
  error: string;
  act: (job: () => Promise<unknown>) => Promise<void>;
}

/** The registered devices and, in Bridge's window on the Mac, those that ask. Kept up to date by the event stream. */
export function useDevices(): DevicesState {
  const [state, setState] = useState<{ report: DevicesReport | null; at: number }>({ report: null, at: 0 });
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    const report = await api.devices().catch(() => null);
    if (report) setState({ report, at: Date.now() });
  }, []);
  useEffect(() => {
    void load();
    window.addEventListener("bridge:devices-changed", load);
    return () => window.removeEventListener("bridge:devices-changed", load);
  }, [load]);
  // A number that ran out leaves without an event.
  const next = Math.min(...(state.report?.requests ?? []).map((r) => r.expiresInMs));
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => void load(), Math.max(0, state.at + next - Date.now()) + 300);
    return () => clearTimeout(timer);
  }, [next, state.at, load]);
  const act = useCallback(
    async (job: () => Promise<unknown>) => {
      setError("");
      try {
        await job();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
      await load();
    },
    [load]
  );
  return { ...state, error, act };
}

const digits = (code: string) => `${code.slice(0, 3)} ${code.slice(3)}`;

function TimeLeft({ until }: { until: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const s = Math.max(0, Math.round((until - now) / 1000));
  return <>{`${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`}</>;
}

function RequestRow({ request, at, act }: { request: DeviceRequest; at: number; act: DevicesState["act"] }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const run = (job: () => Promise<unknown>) => {
    setBusy(true);
    void act(job).finally(() => setBusy(false));
  };
  return (
    <div className="device-ask">
      <div className="device-ask-text">
        <div className="set-row-label">{t(`${request.name}에서 등록을 요청합니다`, `${request.name} asks to be registered`)}</div>
        <div className="device-code">{digits(request.code)}</div>
        <div className="set-row-desc">
          {request.os && `${request.os}, `}
          {t("남은 시간", "time left")} <TimeLeft until={at + request.expiresInMs} />
        </div>
      </div>
      <span className="set-inline">
        <button type="button" className="set-btn" disabled={busy} onClick={() => run(() => api.refuseDevice(request.id))}>
          {t("거절", "Refuse")}
        </button>
        <button type="button" className="set-btn" disabled={busy} onClick={() => run(() => api.allowDevice(request.id, request.code))}>
          {t("허용", "Allow")}
        </button>
      </span>
    </div>
  );
}

const compare = (t: ReturnType<typeof useI18n>["t"]) =>
  t("그 기기 화면에 같은 번호가 보일 때만 허용하세요. 허용한 기기는 이 맥의 세션과 파일, 터미널을 쓸 수 있습니다.", "Allow only when the device shows the same number. An allowed device can use the sessions, files and terminal of this Mac.");

/** Over whatever is on the screen: the user stands there with the other device in hand. */
export function DeviceRequests() {
  const { t } = useI18n();
  const { report, at, error, act } = useDevices();
  if (!report?.requests.length && !error) return null;
  return (
    <section className="device-asks" role="alertdialog" aria-label={t("기기 등록 요청", "Device registration")}>
      {report?.requests.map((r) => <RequestRow key={r.id} request={r} at={at} act={act} />)}
      {Boolean(report?.requests.length) && <p className="set-row-desc">{compare(t)}</p>}
      {error && (
        <div className="device-ask-error">
          <span className="set-error">{error}</span>
          <button type="button" className="set-btn" onClick={() => void act(async () => {})}>
            {t("닫기", "Close")}
          </button>
        </div>
      )}
    </section>
  );
}

function ago(at: number, t: ReturnType<typeof useI18n>["t"], lang: string): string {
  const min = Math.floor((Date.now() - at) / 60_000);
  if (min < 2) return t("방금", "just now");
  if (min < 60) return t(`${min}분 전`, `${min} min ago`);
  if (min < 24 * 60) return t(`${Math.floor(min / 60)}시간 전`, `${Math.floor(min / 60)} h ago`);
  return new Date(at).toLocaleDateString(lang === "ko" ? "ko-KR" : "en-US", { month: "long", day: "numeric" });
}

/** The page of the settings window. */
export function DeviceSettingsPage() {
  const { t, lang } = useI18n();
  const { report, error, act } = useDevices();
  if (!report) return <div className="set-row-desc">{t("불러오는 중", "Loading")}</div>;
  const remove = (d: RemoteDevice) => {
    const sure = t(`${d.name}의 등록을 끊습니다.\n열려 있는 화면도 바로 끊기고, 다시 쓰려면 이 맥에서 허용해야 합니다.`, `Remove ${d.name}?\nWhat it has open ends at once, and it has to be allowed on this Mac again.`);
    if (window.confirm(sure)) void act(() => api.removeDevice(d.id));
  };
  return (
    <>
      <p className="set-row-desc device-intro">
        {report.canDecide
          ? t("다른 기기에서 Bridge 주소를 열면 번호가 나옵니다. 같은 번호가 이 맥의 Bridge에도 뜨면 허용합니다.", "Open Bridge's address on another device and it shows a number. When the same number shows up here, allow it.")
          : report.terminal !== null
            ? t(`허용과 끊기는 그 맥의 관리자 계정 터미널에서 합니다: sudo /Library/BridgeServer/bridge remove ${report.terminal} <이름>`, `Devices are allowed and removed in the terminal of an administrator account on that Mac: sudo /Library/BridgeServer/bridge remove ${report.terminal} <name>`)
            : report.onThisMac
            ? t("허용과 끊기는 Bridge 앱 창에서만 합니다. 앱 창에서도 단추가 없으면 작업이 모두 끝난 뒤 앱을 종료했다가 다시 열어 주세요.", "Devices are allowed and removed in the Bridge app's window only. If the buttons are missing there, too, quit the app when nothing is running and open it again.")
            : t("기기를 허용하거나 끊는 것은 맥의 Bridge 앱에서 합니다.", "Devices are allowed and removed in the Bridge app on the Mac.")}
      </p>
      <div className="set-rows">
        {report.devices.map((d) => (
          <div key={d.id} className="set-row">
            <div className="set-row-text">
              <div className="set-row-label">
                {d.name}
                {d.current && t(" (이 기기)", " (this device)")}
              </div>
              <div className="set-row-desc">
                {[
                  d.os,
                  d.lastUsedAt ? t(`마지막 사용 ${ago(d.lastUsedAt, t, lang)}`, `last used ${ago(d.lastUsedAt, t, lang)}`) : t("아직 열지 않음", "not opened yet"),
                  d.how === "upgrade" && t("전부터 쓰던 기기라 자동으로 등록됨", "registered by itself, in use before"),
                ]
                  .filter(Boolean)
                  .join(", ")}
              </div>
            </div>
            {report.canDecide && (
              <div className="set-row-control">
                <button type="button" className="set-btn" aria-label={t(`${d.name} 끊기`, `Remove ${d.name}`)} onClick={() => remove(d)}>
                  {t("끊기", "Remove")}
                </button>
              </div>
            )}
          </div>
        ))}
        {report.devices.length === 0 && <div className="set-row set-row-desc">{t("등록한 기기가 없습니다.", "No registered devices.")}</div>}
      </div>
      {error && <div className="set-error">{error}</div>}
    </>
  );
}
