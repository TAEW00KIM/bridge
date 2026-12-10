import React, { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { RotateCw, Square, Trash2 } from "lucide-react";
import { api } from "../api";
import { tr, useI18n } from "../i18n";

interface TerminalPaneProps {
  projectId: string;
  threadId: string;
  cwd: string;
  theme: "light" | "dark";
}

function buildTerminalTheme(theme: "light" | "dark") {
  return theme === "dark"
    ? {
        background: "#161513",
        foreground: "#ece7df",
        cursor: "#d97757",
        cursorAccent: "#161513",
        selectionBackground: "rgba(217, 119, 87, 0.3)",
      }
    : {
        background: "#ffffff",
        foreground: "#1f1e1a",
        cursor: "#d97757",
        cursorAccent: "#ffffff",
        selectionBackground: "rgba(217, 119, 87, 0.22)",
        black: "#1f1e1a",
        red: "#c93b2b",
        green: "#1e7a3d",
        yellow: "#9a6700",
        blue: "#1d63d6",
        magenta: "#8246af",
        cyan: "#0f7b8a",
        white: "#6c6960",
        brightBlack: "#6c6960",
        brightRed: "#d94a38",
        brightGreen: "#248f48",
        brightYellow: "#b07800",
        brightBlue: "#2d74e8",
        brightMagenta: "#9956cc",
        brightCyan: "#1490a1",
        brightWhite: "#1f1e1a",
      };
}

export default function TerminalPane({ projectId, threadId, cwd, theme }: TerminalPaneProps) {
  const { t } = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const [status, setStatus] = useState<"connecting" | "connected" | "exited" | "error">("connecting");
  const [sessionCwd, setSessionCwd] = useState(cwd);
  const [restartTick, setRestartTick] = useState(0);

  const sendRaw = useCallback((data: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    void api.sendTerminalInput(sid, data).catch(() => {});
  }, []);

  // Update xterm colors in-place without tearing down the PTY/SSE connection
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = buildTerminalTheme(theme);
    }
  }, [theme]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12.5,
      lineHeight: 1.35,
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, Monaco, Consolas, monospace',
      scrollback: 3000,
      theme: buildTerminalTheme(themeRef.current),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    try {
      fit.fit();
    } catch {
      // ignore initial fit error when hidden
    }
    termRef.current = term;
    fitRef.current = fit;

    let cancelled = false;
    let es: EventSource | null = null;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    let focusTimer: ReturnType<typeof setTimeout> | null = null;
    let inputBuf = "";
    let inputTimer: ReturnType<typeof setTimeout> | null = null;
    let inputChain = Promise.resolve();

    const flushInput = () => {
      inputTimer = null;
      const chunk = inputBuf;
      inputBuf = "";
      const sid = sessionIdRef.current;
      if (!chunk || !sid) return;
      // Serialize input POSTs so slow Tailscale links never reorder typing vs Enter
      inputChain = inputChain
        .then(() => api.sendTerminalInput(sid, chunk))
        .then(() => undefined)
        .catch(() => {});
    };

    const dataDisposable = term.onData((data) => {
      inputBuf += data;
      if (inputBuf.length >= 64 || data.includes("\r") || data.includes("\x03")) {
        if (inputTimer) {
          clearTimeout(inputTimer);
          inputTimer = null;
        }
        flushInput();
      } else if (!inputTimer) {
        inputTimer = setTimeout(flushInput, 12);
      }
    });

    const syncSize = () => {
      try {
        fit.fit();
      } catch {
        return;
      }
      const sid = sessionIdRef.current;
      if (sid && term.cols > 0 && term.rows > 0) {
        void api.resizeTerminal(sid, term.cols, term.rows).catch(() => {});
      }
    };

    const ro = new ResizeObserver(() => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(syncSize, 60);
    });
    ro.observe(el);

    setStatus("connecting");
    void api
      .createTerminal({
        projectId,
        threadId,
        cwd,
        cols: term.cols || 80,
        rows: term.rows || 24,
        forceNew: restartTick > 0,
      })
      .then(({ session }) => {
        if (cancelled) return;
        sessionIdRef.current = session.id;
        setSessionCwd(session.cwd);
        setStatus("connected");
        es = new EventSource(`/api/terminals/${session.id}/stream`);
        es.addEventListener("replay", (ev) => {
          try {
            const payload = JSON.parse((ev as MessageEvent).data) as { data?: string };
            term.reset();
            if (payload.data) term.write(payload.data);
          } catch {
            // ignore
          }
        });
        es.addEventListener("output", (ev) => {
          try {
            const payload = JSON.parse((ev as MessageEvent).data) as { data?: string };
            if (payload.data) term.write(payload.data);
          } catch {
            // ignore
          }
        });
        es.addEventListener("exit", (ev) => {
          setStatus("exited");
          try {
            const payload = JSON.parse((ev as MessageEvent).data) as { code?: number };
            term.writeln(`\r\n\x1b[90m[${tr("프로세스 종료됨", "Process exited")}: code ${payload.code ?? 0}]\x1b[0m`);
          } catch {
            term.writeln(`\r\n\x1b[90m[${tr("터미널 종료됨", "Terminal exited")}]\x1b[0m`);
          }
        });
        focusTimer = setTimeout(() => {
          syncSize();
          term.focus();
        }, 80);
      })
      .catch((err) => {
        if (cancelled) return;
        setStatus("error");
        term.writeln(`\x1b[31m[${tr("터미널 연결 실패", "Terminal connection failed")}: ${err instanceof Error ? err.message : String(err)}]\x1b[0m`);
      });

    return () => {
      cancelled = true;
      if (resizeTimer) clearTimeout(resizeTimer);
      if (focusTimer) clearTimeout(focusTimer);
      if (inputTimer) clearTimeout(inputTimer);
      ro.disconnect();
      dataDisposable.dispose();
      es?.close();
      sessionIdRef.current = null;
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [projectId, threadId, cwd, restartTick]);

  const handleRestart = () => {
    const sid = sessionIdRef.current;
    if (sid) {
      void api.deleteTerminal(sid).catch(() => {});
    }
    setRestartTick((t) => t + 1);
  };

  return (
    <div className="terminal-pane-root">
      <div className="terminal-toolbar">
        <div className="terminal-cwd" title={sessionCwd}>
          <span className={`terminal-dot ${status}`} />
          <span>{sessionCwd.replace(/^\/Users\/[^/]+/, "~")}</span>
        </div>
        <div className="terminal-actions">
          <button
            type="button"
            className="mini-btn"
            title={t("Ctrl+C 인터럽트", "Send Ctrl+C interrupt")}
            onClick={() => sendRaw("\x03")}
          >
            <Square size={10} />
            <span>Ctrl+C</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            title={t("화면 지우기", "Clear screen")}
            onClick={() => {
              termRef.current?.clear();
              sendRaw("\x0c");
            }}
          >
            <Trash2 size={13} />
          </button>
          <button type="button" className="icon-btn" title={t("새 셸로 재시작", "Restart shell")} onClick={handleRestart}>
            <RotateCw size={13} />
          </button>
        </div>
      </div>
      <div
        ref={containerRef}
        className="terminal-canvas"
        onClick={() => termRef.current?.focus()}
      />
    </div>
  );
}
