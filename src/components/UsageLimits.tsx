import { RefreshCw } from "lucide-react";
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
    value = t("확인 불가", "Unavailable");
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
  const [limits, setLimits] = useState<UsageLimitsReport | null>(null);
  const [cli, setCli] = useState<CliVersionsReport | null>(null);
  const [loading, setLoading] = useState(false);
  const inflight = useRef(false);

  const load = useCallback(async (refresh = false) => {
    if (inflight.current) return;
    inflight.current = true;
    setLoading(true);
    try {
      const [l, v] = await Promise.allSettled([api.getUsageLimits(refresh), api.getCliVersions()]);
      // An older server answers unknown /api paths with index.html (parsed as {}): only accept the expected shape.
      if (l.status === "fulfilled" && l.value?.claude && l.value?.agy) setLimits(l.value);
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

  return (
    <section className="usage-limits" aria-label={t("사용량", "Usage")}>
      <div className="usage-head">
        <span>{t("사용량", "Usage")}</span>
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
      <WindowRow label={t("5시간", "5h")} win={limits?.claude.fiveHour ?? null} provider={limits?.claude} lang={lang} t={t} />
      <WindowRow label={t("주간", "Week")} win={limits?.claude.weekly ?? null} provider={limits?.claude} lang={lang} t={t} />
      <div className="usage-provider">Gemini (agy)</div>
      <WindowRow label={t("5시간", "5h")} win={limits?.agy.fiveHour ?? null} provider={limits?.agy} lang={lang} t={t} />
      <WindowRow label={t("주간", "Week")} win={limits?.agy.weekly ?? null} provider={limits?.agy} lang={lang} t={t} />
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
    </section>
  );
}
