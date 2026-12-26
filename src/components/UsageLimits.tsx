import { ChevronDown, RefreshCw } from "lucide-react";
import { flushSync } from "react-dom";
import { useAppSettings } from "../settingsStore";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { useI18n } from "../i18n";
import { usageLevel, usedPctFromRemaining } from "../utils/mobileUi";
import type { CliVersionEvent, CliVersionsReport, LimitWindow, ProviderLimits, UsageLimitsReport } from "../types";


function formatReset(iso: string | null, lang: "ko" | "en"): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return hm;
  const md = `${d.getMonth() + 1}/${d.getDate()}`;
  return lang === "ko" ? `${md} ${hm}` : `${md} ${hm}`;
}

function formatEventDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function WindowRow({
  label,
  win,
  provider,
  lang,
  t,
}: {
  label: string;
  win: LimitWindow | null;
  provider: ProviderLimits | undefined;
  lang: "ko" | "en";
  t: (ko: string, en: string) => string;
}) {
  let value: string;
  let level: "ok" | "warn" | "danger" | "muted" = "muted";
  let reset = "";
  if (!provider) {
    value = t("확인 중", "Checking");
  } else if (provider.status === "login_required") {
    value = t("로그인 필요", "Sign-in needed");
    level = "warn";
  } else if (provider.status !== "ok") {
    value = t("확인 안 됨", "Not checked");
  } else if (!win) {
    value = t("기록 없음", "No data");
  } else {
    const used = Math.round(usedPctFromRemaining(win.remainingPct));
    value = t(`${used}% 사용`, `${used}% used`);
    level = usageLevel(used);
    reset = formatReset(win.resetsAt, lang);
  }
  const pct = provider?.status === "ok" && win ? usedPctFromRemaining(win.remainingPct) : null;
  return (
    <div className="usage-row">
      <span className="usage-window">{label}</span>
      <span className="usage-meter" aria-hidden="true">
        {pct !== null && <span className={`usage-meter-fill is-${level}`} style={{ width: `${pct}%` }} />}
      </span>
      <span className={`usage-value is-${level}`}>{value}</span>
      <span className="usage-reset" title={win?.resetsAt ?? undefined}>
        {reset}
      </span>
    </div>
  );
}

export function UsageLimits() {
  const pollMs = (useAppSettings().server?.advanced.usagePollMinutes ?? 3) * 60_000;
  const { t, lang } = useI18n();
  const [limits, setLimits] = useState<Partial<UsageLimitsReport>>({});
  const [cli, setCli] = useState<CliVersionsReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLElement | null>(null);
  const brief = (name: string, p: ProviderLimits | undefined) => {
    const pct = (w: LimitWindow | null | undefined) => (w ? `${Math.round(usedPctFromRemaining(w.remainingPct))}%` : t("기록 없음", "no data"));
    const worst = p?.status === "ok" ? Math.max(...[p.fiveHour, p.weekly].map((w) => (w ? usedPctFromRemaining(w.remainingPct) : 0))) : 0;
    return (
      <span className={`usage-brief is-${p?.status === "ok" ? usageLevel(worst) : "muted"}`}>
        <span>{name}</span>
        <span>
          {!p
            ? t("확인 중", "Checking")
            : p.status === "login_required"
              ? t("로그인 필요", "Sign-in needed")
              : p.status !== "ok"
                ? t("확인 안 됨", "Not checked")
                : t(`5시간 ${pct(p.fiveHour)}, 주간 ${pct(p.weekly)}`, `5h ${pct(p.fiveHour)}, week ${pct(p.weekly)}`)}
        </span>
      </span>
    );
  };
  const inflight = useRef(false);

  const load = useCallback(async (refresh = false) => {
    if (inflight.current) return;
    inflight.current = true;
    setLoading(true);
    try {
      // Each is shown as soon as it is there: one that hangs does not hold up the other.
      const show = (key: "claude" | "agy") =>
        api.getUsageLimits(key, refresh).then((r) => {
          // An older server answers unknown /api paths with index.html (parsed as {}): only accept the expected shape.
          const value = r?.[key];
          if (value) setLimits((cur) => ({ ...cur, [key]: value }));
        });
      const [v] = await Promise.allSettled([api.getCliVersions(), show("claude"), show("agy")]);
      if (v.status === "fulfilled" && v.value?.state?.claude && Array.isArray(v.value.state.events)) setCli(v.value);
    } finally {
      inflight.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, pollMs);
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load, pollMs]);

  // Latest update per CLI, newest first.
  const latestEvents: CliVersionEvent[] = [];
  for (const ev of [...(cli?.state.events ?? [])].reverse()) {
    if (!latestEvents.some((e) => e.tool === ev.tool)) latestEvents.push(ev);
  }
  const toolName = (tool: CliVersionEvent["tool"]) =>
    tool === "claude" ? "Claude Code" : tool === "codex" ? "Codex" : "agy";
  const versions = [
    cli?.state.claude.version ? `Claude Code ${cli.state.claude.version}` : "",
    cli?.state.agy.version ? `agy ${cli.state.agy.version}` : "",
    cli?.state.codex?.version ? `Codex ${cli.state.codex.version}` : "",
  ]
    .filter(Boolean)
    .join(", ");

  // Numbers from before stay while agy does not answer: when they are from is there for whoever looks.
  const checkedAt = (p: ProviderLimits | undefined) =>
    p?.status === "ok" ? t(`${formatReset(p.fetchedAt, lang)}에 확인한 값`, `As of ${formatReset(p.fetchedAt, lang)}`) : undefined;

  // The button that was pressed goes away with its view: the one that undoes it takes the focus.
  const fold = (next: boolean) => {
    flushSync(() => setOpen(next));
    boxRef.current?.querySelector<HTMLButtonElement>(next ? ".usage-fold" : ".usage-briefs")?.focus({ preventScroll: true });
  };

  return (
    <section ref={boxRef} className={`usage-limits ${open ? "is-open" : ""}`} aria-label={t("사용량", "Usage")}>
      <button type="button" className="usage-briefs" aria-expanded={open} title={t("사용량 자세히", "Usage details")} onClick={() => fold(true)}>
        {brief("Claude", limits.claude)}
        {brief("Gemini", limits.agy)}
      </button>
      <div className="usage-more">
      <div className="usage-head">
        <button type="button" className="usage-fold" aria-expanded={open} title={t("사용량 접기", "Fold usage")} onClick={() => fold(false)}>
          {t("사용량", "Usage")}
          <ChevronDown size={12} />
        </button>
        <button
          type="button"
          className="icon-btn usage-refresh"
          title={t("새로 고침", "Refresh")}
          onClick={() => void load(true)}
          disabled={loading}
        >
          <RefreshCw size={11} className={loading ? "spin" : undefined} />
        </button>
      </div>
      <div className="usage-provider">Claude</div>
      <WindowRow label={t("5시간", "5h")} win={limits.claude?.fiveHour ?? null} provider={limits.claude} lang={lang} t={t} />
      <WindowRow label={t("주간", "Week")} win={limits.claude?.weekly ?? null} provider={limits.claude} lang={lang} t={t} />
      <div className="usage-provider" title={checkedAt(limits.agy)}>Gemini (agy)</div>
      <WindowRow label={t("5시간", "5h")} win={limits.agy?.fiveHour ?? null} provider={limits.agy} lang={lang} t={t} />
      <WindowRow label={t("주간", "Week")} win={limits.agy?.weekly ?? null} provider={limits.agy} lang={lang} t={t} />
      {versions && (
        <div className="usage-cli" title={cli?.state.lastError ?? undefined}>
          {versions}
          {latestEvents.map((ev) => {
            const line = (
              <>
                {t(
                  `${formatEventDate(ev.at)} ${toolName(ev.tool)} ${ev.from ?? "?"} → ${ev.to} 업데이트`,
                  `${formatEventDate(ev.at)} ${toolName(ev.tool)} ${ev.from ?? "?"} → ${ev.to} updated`
                )}
                {ev.workers ? ` (${ev.workers})` : ""}
              </>
            );
            const items = ev.notes?.items ?? [];
            const url = ev.notes?.url ?? null;
            if (items.length === 0 && !url) {
              return (
                <div key={ev.tool} className="usage-cli-event">
                  {line}
                </div>
              );
            }
            return (
              <details key={ev.tool} className="usage-cli-event usage-cli-notes">
                <summary>{line}</summary>
                {items.length > 0 && (
                  <ul>
                    {items.map((item, i) => (
                      <li key={i}>{item}</li>
                    ))}
                  </ul>
                )}
                {url && (
                  <a href={url} target="_blank" rel="noreferrer">
                    {t("변경 기록 전체 보기", "Full changelog")}
                  </a>
                )}
              </details>
            );
          })}
        </div>
      )}
      </div>
    </section>
  );
}
