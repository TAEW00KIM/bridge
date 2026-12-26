import React, { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { RotateCw, Square, Trash2 } from "lucide-react";
import { api } from "../api";
import { tr, useI18n } from "../i18n";
import { ZLE_PASTE_HIGHLIGHT, buildTerminalTheme, resolveTerminalTheme, terminalOptionsFor, terminalSurface } from "./terminalTheme";
import { useAppSettings } from "../settingsStore";

interface TerminalPaneProps {
  projectId: string;
  threadId: string;
  cwd: string;
  theme: "light" | "dark";
}

export default function TerminalPane({ projectId, threadId, cwd, theme: appTheme }: TerminalPaneProps) {
  const { t } = useI18n();
  const look = useAppSettings().device.terminal;
  const theme = resolveTerminalTheme(look.theme, appTheme);
  const lookRef = useRef(look);
  lookRef.current = look;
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

  // Font, size, line height, scrollback and cursor from Settings apply to the open terminal too
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const opts = terminalOptionsFor(look);
    term.options.fontFamily = opts.fontFamily;
    term.options.fontSize = opts.fontSize;
    term.options.lineHeight = opts.lineHeight;
    term.options.scrollback = opts.scrollback;
    term.options.cursorBlink = opts.cursorBlink;
    try {
      fitRef.current?.fit();
    } catch {
      // hidden pane
    }
  }, [look]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const term = new Terminal({
      ...terminalOptionsFor(lookRef.current),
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
    let exited = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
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
        zlePaste: ZLE_PASTE_HIGHLIGHT,
      })
      .then(({ session }) => {
        if (cancelled) return;
        sessionIdRef.current = session.id;
        setSessionCwd(session.cwd);
        setStatus("connected");
        const listen = (tries: number) => {
          const stream = new EventSource(`/api/terminals/${session.id}/stream`);
          es = stream;
          stream.onopen = () => (tries = 0);
          // The browser gives up after a refused answer. The first event brings back everything on the screen.
          stream.onerror = () => {
            if (stream.readyState !== stream.CLOSED || cancelled || exited || tries > 40) return;
            void api.getSettings().catch(() => {});
            retryTimer = setTimeout(() => !cancelled && listen(tries + 1), Math.min(1_000 * 2 ** tries, 15_000));
          };
          stream.addEventListener("replay", (ev) => {
            try {
              const payload = JSON.parse((ev as MessageEvent).data) as { data?: string };
              term.reset();
              if (payload.data) term.write(payload.data);
            } catch {
              // ignore
            }
          });
          stream.addEventListener("output", (ev) => {
            try {
              const payload = JSON.parse((ev as MessageEvent).data) as { data?: string };
              if (payload.data) term.write(payload.data);
            } catch {
              // ignore
            }
          });
          stream.addEventListener("exit", (ev) => {
            exited = true;
            setStatus("exited");
            try {
              const payload = JSON.parse((ev as MessageEvent).data) as { code?: number };
              term.writeln(`\r\n\x1b[90m[${tr("프로세스 종료됨", "Process exited")}: code ${payload.code ?? 0}]\x1b[0m`);
            } catch {
              term.writeln(`\r\n\x1b[90m[${tr("터미널 종료됨", "Terminal exited")}]\x1b[0m`);
            }
          });
        };
        listen(0);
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
      if (retryTimer) clearTimeout(retryTimer);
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
    <div className="terminal-pane-root" style={{ "--term-bg": terminalSurface(theme) } as React.CSSProperties}>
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
