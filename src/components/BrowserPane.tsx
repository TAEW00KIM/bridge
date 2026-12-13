import React, { useEffect, useRef, useState } from "react";
import { useAppSettings } from "../settingsStore";
import { ArrowLeft, ArrowRight, ExternalLink, Globe, Monitor, RefreshCw, Smartphone } from "lucide-react";
import { useI18n } from "../i18n";

interface BrowserPaneProps {
  initialUrl?: string;
  detectedUrls: string[];
  onUrlChange?: (url: string) => void;
}

const FALLBACK_PRESETS = [
  "http://localhost:3000",
  "http://localhost:5173",
  "http://localhost:8080",
  "http://localhost:4000",
];

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^(localhost|127\.0\.0\.1|\d+\.\d+\.\d+\.\d+)(:\d+)?(\/.*)?$/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  return `https://${trimmed}`;
}

export function BrowserPane({ initialUrl, detectedUrls, onUrlChange }: BrowserPaneProps) {
  const { lang, t } = useI18n();
  const [history, setHistory] = useState<string[]>(() => {
    const start = initialUrl || detectedUrls[0] || "";
    return start ? [start] : [];
  });
  const [idx, setIdx] = useState(() => (initialUrl || detectedUrls[0] ? 0 : -1));
  const currentUrl = idx >= 0 ? history[idx] ?? "" : "";
  const [inputVal, setInputVal] = useState(currentUrl);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [viewportMode, setViewportMode] = useState<"full" | "mobile">("full");
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const onUrlChangeRef = useRef(onUrlChange);
  onUrlChangeRef.current = onUrlChange;

  useEffect(() => {
    if (!initialUrl) return;
    setHistory((prev) => {
      if (prev[prev.length - 1] === initialUrl) return prev;
      const next = [...prev.slice(0, idx + 1), initialUrl];
      setIdx(next.length - 1);
      return next;
    });
    setInputVal(initialUrl);
  }, [initialUrl]);

  useEffect(() => {
    setInputVal(currentUrl);
    if (currentUrl) onUrlChangeRef.current?.(currentUrl);
  }, [currentUrl]);

  const navigate = (raw: string) => {
    const url = normalizeUrl(raw);
    if (!url) return;
    setHistory((prev) => {
      const next = [...prev.slice(0, idx + 1), url];
      setIdx(next.length - 1);
      return next;
    });
    setInputVal(url);
  };

  const canBack = idx > 0;
  const canForward = idx >= 0 && idx < history.length - 1;

  const presets = useAppSettings().server?.advanced.browserPresets ?? FALLBACK_PRESETS;
  const chips = Array.from(new Set([...detectedUrls, ...presets])).slice(0, 6);

  return (
    <div className="browser-pane-root">
      <form
        className="browser-toolbar"
        onSubmit={(e) => {
          e.preventDefault();
          navigate(inputVal);
        }}
      >
        <button
          type="button"
          className="icon-btn"
          title={t("뒤로", "Back")}
          disabled={!canBack}
          onClick={() => canBack && setIdx((i) => i - 1)}
        >
          <ArrowLeft size={13} />
        </button>
        <button
          type="button"
          className="icon-btn"
          title={t("앞으로", "Forward")}
          disabled={!canForward}
          onClick={() => canForward && setIdx((i) => i + 1)}
        >
          <ArrowRight size={13} />
        </button>
        <button
          type="button"
          className="icon-btn"
          title={t("새로고침", "Refresh")}
          disabled={!currentUrl}
          onClick={() => setReloadNonce((n) => n + 1)}
        >
          <RefreshCw size={13} />
        </button>
        <input
          type="text"
          className="browser-url-input"
          placeholder={t("http://localhost:3000 또는 URL 입력", "Enter http://localhost:3000 or URL")}
          value={inputVal}
          onChange={(e) => setInputVal(e.target.value)}
        />
        <button
          type="button"
          className={`icon-btn ${viewportMode === "mobile" ? "active" : ""}`}
          title={viewportMode === "mobile" ? t("전체 폭 보기", "Full width view") : t("모바일 폭(390px) 보기", "Mobile width (390px) view")}
          onClick={() => setViewportMode((m) => (m === "full" ? "mobile" : "full"))}
        >
          {viewportMode === "mobile" ? <Monitor size={13} /> : <Smartphone size={13} />}
        </button>
        {currentUrl && (
          <button
            type="button"
            className="icon-btn"
            title={t("외부 브라우저로 열기", "Open in external browser")}
            onClick={() => window.open(currentUrl, "_blank", "noopener,noreferrer")}
          >
            <ExternalLink size={13} />
          </button>
        )}
      </form>

      <div className="browser-presets">
        {chips.map((url) => {
          const label = url.replace(/^https?:\/\//, "");
          const active = currentUrl === url;
          return (
            <button
              key={url}
              type="button"
              className={`browser-preset-btn ${active ? "active" : ""}`}
              onClick={() => navigate(url)}
              title={url}
            >
              {label}
            </button>
          );
        })}
      </div>

      <div className={`browser-viewport ${viewportMode === "mobile" ? "mobile" : ""}`}>
        {currentUrl ? (
          <iframe
            key={`${currentUrl}#${reloadNonce}`}
            ref={iframeRef}
            src={currentUrl}
            title={t("Bridge 브라우저 미리보기", "Bridge browser preview")}
            className="browser-iframe"
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
          />
        ) : (
          <div className="browser-empty">
            <Globe size={22} style={{ color: "var(--text-muted)", opacity: 0.6 }} />
            <div style={{ fontWeight: 600 }}>{t("내장 브라우저 미리보기", "Built-in browser preview")}</div>
            <div style={{ color: "var(--text-muted)", fontSize: 12, textAlign: "center", maxWidth: 260 }}>
              {lang === "en" ? (
                <>
                  Enter an address like <code>localhost:3000</code> above or click a preset to preview apps and docs.
                </>
              ) : (
                <>
                  상단에 <code>localhost:3000</code> 등 주소를 입력하거나 위 프리셋을 눌러 앱과 문서를 바로 확인하세요.
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
