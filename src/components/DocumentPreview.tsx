import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { pictureFailed } from "../api";
import ReactMarkdown from "react-markdown";
import hljs from "highlight.js/lib/core";
import { ArrowLeft, Check, Code2, Copy, Download, ExternalLink, Eye, FileCode2, RefreshCw, ZoomIn, ZoomOut } from "lucide-react";
import { useI18n } from "../i18n";
import { textSizeVars, useAppSettings } from "../settingsStore";
import { parseInlineCodePath, parseInlineCodeUrl } from "../utils/inlineLink";
import { loadsByItself } from "../utils/markdownImage";
import { MARKDOWN_PLUGINS } from "../utils/markdownPlugins";
import { fileProblem, isVideoPath, searchedText, type FoundFile } from "../utils/fileProblem";
import { onFilesMac, openFileContextMenu, runFileAction } from "./FileContextMenu";

const InsideDocPreContext = React.createContext<boolean>(false);
const InsideDocAnchorContext = React.createContext<boolean>(false);

export interface PreviewFileData {
  path: string;
  absPath?: string;
  size?: number;
  kind: "markdown" | "image" | "pdf" | "html" | "svg" | "code" | "text" | "binary";
  truncated?: boolean;
  redacted?: boolean;
  virtual?: boolean;
  content: string;
  rawUrl?: string;
  lineHint?: string;
  /** Why there is nothing to read, and with several files of that name, which. */
  notice?: { reason?: string; files?: FoundFile[]; searched?: string[] };
}

export interface InlineArtifactPayload {
  title: string;
  kind: "html" | "svg" | "markdown";
  content: string;
  nonce: number;
}

interface DocumentPreviewProps {
  file: PreviewFileData;
  loading: boolean;
  theme?: "light" | "dark";
  threadId?: string;
  onBack: () => void;
  onRefresh: () => void;
  onOpenFilePath?: (path: string, lineHint?: string) => void;
  onOpenBrowserUrl?: (url: string) => void;
}

function extToHljsLang(filePath: string): string | undefined {
  const ext = filePath.split(".").pop()?.toLowerCase();
  if (!ext) return undefined;
  const map: Record<string, string> = {
    ts: "typescript",
    tsx: "typescript",
    js: "javascript",
    jsx: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    py: "python",
    sh: "bash",
    zsh: "bash",
    yml: "yaml",
    yaml: "yaml",
    json: "json",
    css: "css",
    scss: "scss",
    html: "xml",
    htm: "xml",
    xml: "xml",
    md: "markdown",
    sql: "sql",
    swift: "swift",
    kt: "kotlin",
    java: "java",
    go: "go",
    rs: "rust",
    c: "c",
    cpp: "cpp",
    h: "c",
    rb: "ruby",
    php: "php",
  };
  return map[ext];
}

function formatSize(bytes?: number): string {
  if (bytes == null) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** In place of the content: what the file is or why it is not shown, and what can be done with it on the Mac. */
function Unreadable({ file, isVideo, target, onOpenFilePath }: { file: PreviewFileData; isVideo: boolean; target: { absPath: string; threadId?: string }; onOpenFilePath?: (path: string, lineHint?: string) => void }) {
  const { t, lang } = useI18n();
  const { reason, files = [], searched = [] } = file.notice ?? {};
  const several = files.length > 0;
  const there = !file.notice || Boolean(file.absPath);
  const type = /[^/]\.([^./]+)$/.exec(file.path)?.[1].toUpperCase();
  return (
    <div className="doc-unreadable">
      <strong>
        {several
          ? t("이 경로로 끝나는 파일입니다. 열 파일을 골라 주세요.", "These files end in this path. Choose the one to open.")
          : there && isVideo && reason !== "missing"
            ? t("영상은 여기서 재생하지 않습니다.", "Videos are not played here.")
            : (fileProblem(reason, lang) ?? t("미리볼 수 없는 형식입니다.", "This format has no preview."))}
      </strong>
      {there && <span className="doc-unreadable-meta">{[type, formatSize(file.size)].filter(Boolean).join(", ")}</span>}
      {several && (
        <div className="doc-unreadable-files">
          {files.map((f) => (
            <button key={f.path} type="button" onClick={() => onOpenFilePath?.(f.path, file.lineHint)}>
              <span>{f.shown}</span>
              <small>{formatSize(f.size)}</small>
            </button>
          ))}
        </div>
      )}
      {!several && !there && searched.length > 0 && (
        <>
          <span className="doc-unreadable-meta">{t("찾아본 폴더", "Folders searched")}</span>
          <span className="doc-unreadable-paths">{searchedText(searched, 12, lang)}</span>
        </>
      )}
      {there &&
        (!reason || reason === "not_allowed") &&
        (onFilesMac() ? (
          <div className="doc-unreadable-actions">
            <button type="button" className="mini-btn" onClick={(e) => runFileAction(e, "reveal", target)}>
              {t("Finder에서 보기", "Reveal in Finder")}
            </button>
            <button type="button" className="mini-btn" onClick={(e) => runFileAction(e, "open", target)}>
              {t("기본 앱으로 열기", "Open with Default App")}
            </button>
          </div>
        ) : (
          <span className="doc-unreadable-meta">{t("파일이 있는 맥의 Bridge 앱에서 열 수 있습니다.", "It can be opened in the Bridge app on the Mac it is on.")}</span>
        ))}
    </div>
  );
}

export function DocumentPreview({
  file,
  loading,
  theme = "light",
  threadId,
  onBack,
  onRefresh,
  onOpenFilePath,
  onOpenBrowserUrl,
}: DocumentPreviewProps) {
  const { t } = useI18n();
  const { device } = useAppSettings();
  const [rawMode, setRawMode] = useState(false);
  const [copiedMode, setCopiedMode] = useState<"path" | "content" | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [draggingPan, setDraggingPan] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const viewRef = useRef<{ zoom: number; x: number; y: number }>({ zoom: 1, x: 0, y: 0 });
  const panDragRef = useRef<{ startX: number; startY: number; originX: number; originY: number } | null>(null);
  const panCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      panCleanupRef.current?.();
    };
  }, []);
  const touchRef = useRef<
    | { mode: "pinch"; dist: number; startZoom: number; startX: number; startY: number; midX: number; midY: number }
    | { mode: "pan"; startX: number; startY: number; originX: number; originY: number }
    | null
  >(null);

  const isSvgFile = file.kind === "svg" || file.path.toLowerCase().endsWith(".svg");
  const canToggleRendered = file.kind === "markdown" || file.kind === "html" || isSvgFile;
  const showRendered = canToggleRendered && !rawMode && !file.redacted;
  const supportsZoom =
    !file.redacted &&
    (file.kind === "image" ||
      file.kind === "pdf" ||
      (showRendered && (file.kind === "html" || file.kind === "markdown" || isSvgFile)));
  const fileName = file.path.split("/").pop() || file.path;
  const isVideo = !file.virtual && isVideoPath(file.path);
  const unreadable = !file.redacted && (Boolean(file.notice) || file.kind === "binary" || isVideo);
  const target = { absPath: file.absPath || file.path, threadId };

  const clampZoom = useCallback((next: number) => {
    return Math.min(5, Math.max(0.25, next));
  }, []);

  const clampPan = useCallback((x: number, y: number, z: number): { x: number; y: number } => {
    if (z <= 1.001) return { x: 0, y: 0 };
    const stage = stageRef.current;
    const img = imgRef.current;
    if (!stage || !img) return { x, y };
    const viewW = stage.clientWidth;
    const viewH = stage.clientHeight;
    const scaledW = img.offsetWidth * z;
    const scaledH = img.offsetHeight * z;
    const pad = 16;
    const maxX = scaledW > viewW - pad * 2 ? (scaledW - viewW) / 2 + pad : 0;
    const maxY = scaledH > viewH - pad * 2 ? (scaledH - viewH) / 2 + pad : 0;
    return {
      x: Math.max(-maxX, Math.min(maxX, x)),
      y: Math.max(-maxY, Math.min(maxY, y)),
    };
  }, []);

  const applyView = useCallback(
    (nextZoomRaw: number, anchor?: { clientX: number; clientY: number }) => {
      const prev = viewRef.current;
      const nextZoom = clampZoom(nextZoomRaw);
      let nextX = prev.x;
      let nextY = prev.y;

      if (file.kind === "image") {
        if (nextZoom <= 1.001) {
          nextX = 0;
          nextY = 0;
        } else {
          const stage = stageRef.current;
          let dx = 0;
          let dy = 0;
          if (anchor && stage) {
            const rect = stage.getBoundingClientRect();
            dx = anchor.clientX - (rect.left + rect.width / 2);
            dy = anchor.clientY - (rect.top + rect.height / 2);
          }
          const ix = (dx - prev.x) / prev.zoom;
          const iy = (dy - prev.y) / prev.zoom;
          const clamped = clampPan(dx - ix * nextZoom, dy - iy * nextZoom, nextZoom);
          nextX = clamped.x;
          nextY = clamped.y;
        }
      }

      viewRef.current = { zoom: nextZoom, x: nextX, y: nextY };
      setZoom(nextZoom);
      setPan({ x: nextX, y: nextY });
    },
    [clampZoom, clampPan, file.kind]
  );

  const resetView = useCallback(() => {
    viewRef.current = { zoom: 1, x: 0, y: 0 };
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const stepZoom = useCallback(
    (delta: number) => {
      const cur = viewRef.current.zoom;
      const step = delta > 0 ? (cur >= 2 ? 0.5 : 0.25) : cur > 2 ? 0.5 : 0.25;
      const target =
        delta > 0
          ? Math.floor(cur / step + 1e-6) * step + step
          : Math.ceil(cur / step - 1e-6) * step - step;
      applyView(target);
    },
    [applyView]
  );

  useEffect(() => {
    resetView();
  }, [file.path, file.absPath, file.rawUrl, rawMode, resetView]);

  // Calibrated trackpad pinch (ctrlKey + wheel), Ctrl/Cmd + mouse wheel, and 2-finger pan for zoomed images
  useEffect(() => {
    const el = bodyRef.current;
    if (!el || !supportsZoom) return;
    const onWheel = (e: WheelEvent) => {
      const isZoomGesture = e.ctrlKey || e.metaKey;
      if (isZoomGesture) {
        if (file.kind === "pdf") return;
        e.preventDefault();
        let dy = e.deltaY;
        if (e.deltaMode === 1) dy *= 16;
        else if (e.deltaMode === 2) dy *= 100;
        if (dy === 0) return;

        // Discrete mouse wheel tick vs smooth trackpad pinch / smooth mouse
        const isDiscreteWheel = e.deltaMode !== 0 || (Math.abs(dy) >= 48 && Number.isInteger(dy));
        const factor = isDiscreteWheel
          ? dy > 0
            ? 1 / 1.1
            : 1.1
          : Math.exp(-Math.max(-24, Math.min(24, dy)) * 0.0028);

        applyView(viewRef.current.zoom * factor, { clientX: e.clientX, clientY: e.clientY });
        return;
      }

      // When an image is zoomed in, 2-finger trackpad scroll pans smoothly inside the viewport
      if (file.kind === "image" && viewRef.current.zoom > 1.001) {
        e.preventDefault();
        const cur = viewRef.current;
        const clamped = clampPan(cur.x - e.deltaX, cur.y - e.deltaY, cur.zoom);
        viewRef.current = { zoom: cur.zoom, x: clamped.x, y: clamped.y };
        setPan(clamped);
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [supportsZoom, file.kind, applyView, clampPan]);

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!supportsZoom) return;
    if (e.touches.length === 2) {
      const t0 = e.touches[0];
      const t1 = e.touches[1];
      const dist = Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY);
      if (dist > 10) {
        touchRef.current = {
          mode: "pinch",
          dist,
          startZoom: viewRef.current.zoom,
          startX: viewRef.current.x,
          startY: viewRef.current.y,
          midX: (t0.clientX + t1.clientX) / 2,
          midY: (t0.clientY + t1.clientY) / 2,
        };
      }
    } else if (e.touches.length === 1 && file.kind === "image" && viewRef.current.zoom > 1.001) {
      touchRef.current = {
        mode: "pan",
        startX: e.touches[0].clientX,
        startY: e.touches[0].clientY,
        originX: viewRef.current.x,
        originY: viewRef.current.y,
      };
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    const t = touchRef.current;
    if (!t) return;
    if (t.mode === "pinch" && e.touches.length === 2) {
      const t0 = e.touches[0];
      const t1 = e.touches[1];
      const dist = Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY);
      if (dist > 10) {
        const nextZoom = clampZoom(t.startZoom * (dist / t.dist));
        const curMidX = (t0.clientX + t1.clientX) / 2;
        const curMidY = (t0.clientY + t1.clientY) / 2;
        if (file.kind === "image") {
          const stage = stageRef.current;
          let dx = 0;
          let dy = 0;
          if (stage) {
            const rect = stage.getBoundingClientRect();
            dx = t.midX - (rect.left + rect.width / 2);
            dy = t.midY - (rect.top + rect.height / 2);
          }
          const ix = (dx - t.startX) / t.startZoom;
          const iy = (dy - t.startY) / t.startZoom;
          const rawX = dx - ix * nextZoom + (curMidX - t.midX);
          const rawY = dy - iy * nextZoom + (curMidY - t.midY);
          const clamped = clampPan(rawX, rawY, nextZoom);
          viewRef.current = { zoom: nextZoom, x: clamped.x, y: clamped.y };
          setZoom(nextZoom);
          setPan(clamped);
        } else {
          viewRef.current = { zoom: nextZoom, x: 0, y: 0 };
          setZoom(nextZoom);
        }
      }
    } else if (t.mode === "pan" && e.touches.length === 1 && file.kind === "image") {
      const cur = viewRef.current;
      const clamped = clampPan(
        t.originX + (e.touches[0].clientX - t.startX),
        t.originY + (e.touches[0].clientY - t.startY),
        cur.zoom
      );
      viewRef.current = { zoom: cur.zoom, x: clamped.x, y: clamped.y };
      setPan(clamped);
    }
  };

  const handleTouchEnd = () => {
    touchRef.current = null;
  };

  const handlePanMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (file.kind !== "image" || viewRef.current.zoom <= 1.001 || e.button !== 0) return;
    e.preventDefault();
    panCleanupRef.current?.();
    setDraggingPan(true);
    panDragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      originX: viewRef.current.x,
      originY: viewRef.current.y,
    };
    const onMove = (ev: MouseEvent) => {
      const p = panDragRef.current;
      if (!p) return;
      const cur = viewRef.current;
      const clamped = clampPan(
        p.originX + (ev.clientX - p.startX),
        p.originY + (ev.clientY - p.startY),
        cur.zoom
      );
      viewRef.current = { zoom: cur.zoom, x: clamped.x, y: clamped.y };
      setPan(clamped);
    };
    const cleanup = () => {
      panDragRef.current = null;
      setDraggingPan(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", cleanup);
      if (panCleanupRef.current === cleanup) panCleanupRef.current = null;
    };
    panCleanupRef.current = cleanup;
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", cleanup);
  };

  const virtualHtmlSrcDoc = useMemo(() => {
    if (!showRendered || !file.content) return "";
    if (isSvgFile) {
      const bg = theme === "dark" ? "#1f1e1c" : "#ffffff";
      return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:16px;min-height:100vh;box-sizing:border-box;display:flex;align-items:center;justify-content:center;background:${bg};}svg{max-width:100%;height:auto;}</style></head><body>${file.content}</body></html>`;
    }
    if (file.kind === "html" && !file.rawUrl) {
      const themeStyle =
        theme === "dark"
          ? `<style data-bridge-theme>:root{color-scheme:dark;--background:#1f1e1c;--foreground:#eceae4;--card:#292724;--muted:#302e2a;--muted-foreground:#a4a096;--border:#3c3934;--primary:#d97757;}</style>`
          : `<style data-bridge-theme>:root{color-scheme:light;--background:#faf9f5;--foreground:#1f1e1c;--card:#ffffff;--muted:#f2f0ea;--muted-foreground:#6b6860;--border:#e5e2d9;--primary:#c86443;}</style>`;
      return /<head[^>]*>/i.test(file.content)
        ? file.content.replace(/<head([^>]*)>/i, `<head$1>${themeStyle}`)
        : `<!doctype html><html><head><meta charset="utf-8">${themeStyle}</head><body>${file.content}</body></html>`;
    }
    return "";
  }, [showRendered, file.content, file.kind, file.rawUrl, isSvgFile, theme]);

  const highlightedCodeHtml = useMemo(() => {
    if (file.kind !== "code" && !(canToggleRendered && rawMode)) return "";
    if (!file.content || file.redacted) return "";
    // Avoid freezing on huge files
    if (file.content.length > 80_000) return "";
    try {
      const lang = extToHljsLang(file.path);
      if (lang && hljs.getLanguage(lang)) {
        return hljs.highlight(file.content, { language: lang, ignoreIllegals: true }).value;
      }
      return hljs.highlightAuto(file.content).value;
    } catch {
      return "";
    }
  }, [file.content, file.kind, file.path, file.redacted, canToggleRendered, rawMode]);

  const mdComponents = useMemo(
    () => ({
      pre: ({ children, ...props }: React.HTMLAttributes<HTMLPreElement>) => (
        <InsideDocPreContext.Provider value={true}>
          <pre {...props}>{children}</pre>
        </InsideDocPreContext.Provider>
      ),
      img: ({ src, alt }: { src?: string; alt?: string }) =>
        !src || loadsByItself(src) ? (
          <img src={src} alt={alt || ""} />
        ) : (
          <a href={src} target="_blank" rel="noreferrer">
            {t(`웹 이미지: ${alt || src}`, `Web image: ${alt || src}`)}
          </a>
        ),
      a: ({ href, children }: { href?: string; children?: React.ReactNode }) => {
        if (!href) return <a>{children}</a>;
        if (!href.startsWith("#") && !/^(https?:|mailto:|tel:|data:|javascript:|conversation:)/i.test(href)) {
          const raw = href.startsWith("file://") ? href.replace(/^file:\/\//, "") : href;
          let clean = raw.split("#")[0];
          try {
            clean = decodeURIComponent(clean);
          } catch {
            // keep raw
          }
          return (
            <InsideDocAnchorContext.Provider value={true}>
              <a
                href={href}
                onClick={(e) => {
                  e.preventDefault();
                  onOpenFilePath?.(clean);
                }}
              >
                {children}
              </a>
            </InsideDocAnchorContext.Provider>
          );
        }
        if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(href) && onOpenBrowserUrl) {
          return (
            <InsideDocAnchorContext.Provider value={true}>
              <a
                href={href}
                onClick={(e) => {
                  e.preventDefault();
                  onOpenBrowserUrl(href);
                }}
              >
                {children}
              </a>
            </InsideDocAnchorContext.Provider>
          );
        }
        return (
          <InsideDocAnchorContext.Provider value={true}>
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          </InsideDocAnchorContext.Provider>
        );
      },
      code: ({ className, children, ...props }: React.HTMLAttributes<HTMLElement>) => {
        const insidePre = React.useContext(InsideDocPreContext);
        const insideAnchor = React.useContext(InsideDocAnchorContext);
        const match = /language-([\w-]+)/.exec(className || "");
        const text = String(children ?? "").replace(/\n$/, "");
        if (match && hljs.getLanguage(match[1])) {
          try {
            const html = hljs.highlight(text, { language: match[1], ignoreIllegals: true }).value;
            return <code className={`hljs ${className || ""}`} dangerouslySetInnerHTML={{ __html: html }} />;
          } catch {
            // fallback
          }
        }
        if (!insidePre && !insideAnchor && !className) {
          const raw =
            typeof children === "string"
              ? children
              : Array.isArray(children) && children.every((c) => typeof c === "string")
                ? children.join("")
                : "";
          const url = parseInlineCodeUrl(raw);
          if (url) {
            if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(url) && onOpenBrowserUrl) {
              return (
                <a
                  href={url}
                  className="md-code-link"
                  onClick={(e) => {
                    e.preventDefault();
                    onOpenBrowserUrl(url);
                  }}
                >
                  {url}
                </a>
              );
            }
            return (
              <a href={url} className="md-code-link" target="_blank" rel="noreferrer">
                {url}
              </a>
            );
          }
          const linked = onOpenFilePath ? parseInlineCodePath(raw) : null;
          if (linked) {
            return (
              <a
                href={encodeURI(linked.path)}
                className="md-code-link"
                onClick={(e) => {
                  e.preventDefault();
                  onOpenFilePath?.(linked.path, linked.lineHint);
                }}
              >
                {raw}
              </a>
            );
          }
        }
        return (
          <code className={className} {...props}>
            {children}
          </code>
        );
      },
    }),
    [onOpenFilePath, onOpenBrowserUrl]
  );

  const handleCopyPath = () => {
    const p = file.absPath || file.path;
    void navigator.clipboard.writeText(p).then(() => {
      setCopiedMode("path");
      setTimeout(() => setCopiedMode(null), 1400);
    });
  };

  const handleCopyContent = () => {
    if (!file.content) return;
    void navigator.clipboard.writeText(file.content).then(() => {
      setCopiedMode("content");
      setTimeout(() => setCopiedMode(null), 1400);
    });
  };

  const handleDownload = () => {
    if (!file.content) return;
    const mime =
      file.kind === "html"
        ? "text/html;charset=utf-8"
        : isSvgFile
          ? "image/svg+xml;charset=utf-8"
          : file.kind === "markdown"
            ? "text/markdown;charset=utf-8"
            : "text/plain;charset=utf-8";
    const blob = new Blob([file.content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleOpenExternal = (e: React.MouseEvent) => {
    if (window.bridgeDesktop?.openPath && !file.virtual) {
      runFileAction(e, "reveal", target);
    } else if (file.rawUrl && file.kind !== "html" && !isSvgFile) {
      window.open(file.rawUrl, "_blank", "noopener,noreferrer");
    }
  };

  return (
    <div className="doc-preview-root">
      <div className="doc-preview-toolbar">
        <button type="button" className="icon-btn" title={t("파일 목록", "File list")} onClick={onBack}>
          <ArrowLeft size={14} />
        </button>
        <div
          className="doc-preview-title-wrap"
          title={file.absPath || file.path}
          onContextMenu={(e) => {
            if (file.virtual) return;
            openFileContextMenu(e, {
              ...target,
              relPath: file.absPath && file.path !== file.absPath ? file.path : undefined,
              name: fileName,
            });
          }}
        >
          <span className="doc-preview-name">{fileName}</span>
          <span className="doc-preview-meta">
            {file.virtual ? t("아티팩트 ", "Artifact ") : ""}
            {file.lineHint ? `${file.lineHint} ` : ""}
            {formatSize(file.size)}
            {file.truncated ? t(" (일부 표시)", " (truncated)") : ""}
          </span>
        </div>
        <div className="doc-preview-actions">
          {supportsZoom && (
            <div className="doc-zoom-controls" role="group" aria-label={t("확대 및 축소", "Zoom controls")}>
              <button
                type="button"
                className="icon-btn"
                title={t("축소", "Zoom out")}
                disabled={zoom <= 0.25}
                onClick={() => stepZoom(-1)}
              >
                <ZoomOut size={13} />
              </button>
              <button
                type="button"
                className="doc-zoom-pct"
                title={t("100% 맞춤으로 초기화", "Reset to 100%")}
                onClick={resetView}
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                className="icon-btn"
                title={t("확대", "Zoom in")}
                disabled={zoom >= 5}
                onClick={() => stepZoom(1)}
              >
                <ZoomIn size={13} />
              </button>
            </div>
          )}
          {canToggleRendered && !file.redacted && (
            <button
              type="button"
              className="mini-btn"
              title={rawMode ? t("렌더링 미리보기", "Rendered preview") : t("원문 코드 보기", "View raw source")}
              onClick={() => setRawMode((v) => !v)}
            >
              {rawMode ? <Eye size={12} /> : <Code2 size={12} />}
              <span>{rawMode ? t("미리보기", "Preview") : t("원문", "Raw")}</span>
            </button>
          )}
          {file.content && !file.redacted && !unreadable && (
            <>
              <button
                type="button"
                className="icon-btn"
                title={t("전체 내용 복사", "Copy content")}
                onClick={handleCopyContent}
              >
                {copiedMode === "content" ? <Check size={13} /> : <FileCode2 size={13} />}
              </button>
              <button
                type="button"
                className="icon-btn"
                title={t("파일 다운로드", "Download file")}
                onClick={handleDownload}
              >
                <Download size={13} />
              </button>
            </>
          )}
          {!file.virtual && (
            <>
              <button type="button" className="icon-btn" title={t("경로 복사", "Copy path")} onClick={handleCopyPath}>
                {copiedMode === "path" ? <Check size={13} /> : <Copy size={13} />}
              </button>
              <button type="button" className="icon-btn" title={t("새로고침", "Refresh")} onClick={onRefresh}>
                <RefreshCw size={13} />
              </button>
              <button type="button" className="icon-btn" title={t("외부 앱으로 열기", "Open in external app")} onClick={handleOpenExternal}>
                <ExternalLink size={13} />
              </button>
            </>
          )}
        </div>
      </div>

      {!file.virtual && <div className="doc-preview-path-sub">{file.path}</div>}

      <div
        ref={bodyRef}
        className={`doc-preview-body ${file.kind === "image" ? "image-mode" : ""} ${file.kind === "image" && zoom > 1.001 ? (draggingPan ? "is-panning" : "can-pan") : ""}`}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchEnd}
        onMouseDown={handlePanMouseDown}
      >
        {loading ? (
          <div className="doc-preview-empty">{t("문서를 불러오는 중...", "Loading document...")}</div>
        ) : unreadable ? (
          <Unreadable file={file} isVideo={isVideo} target={target} onOpenFilePath={onOpenFilePath} />
        ) : file.kind === "image" && file.rawUrl ? (
          <div ref={stageRef} className="doc-preview-image-stage">
            <img
              ref={imgRef}
              src={file.rawUrl}
              onError={(e) => void pictureFailed(e.currentTarget, () => {})}
              alt={fileName}
              className="doc-preview-image"
              draggable={false}
              onDoubleClick={(e) => {
                if (Math.abs(viewRef.current.zoom - 1) < 0.05) {
                  applyView(2, { clientX: e.clientX, clientY: e.clientY });
                } else {
                  resetView();
                }
              }}
              style={
                zoom !== 1 || pan.x !== 0 || pan.y !== 0
                  ? {
                      transform: `translate(${pan.x.toFixed(2)}px, ${pan.y.toFixed(2)}px) scale(${zoom.toFixed(4)})`,
                      transformOrigin: "center center",
                    }
                  : undefined
              }
            />
          </div>
        ) : file.kind === "pdf" && file.rawUrl ? (
          <iframe
            key={`${file.rawUrl}#zoom=${Math.round(zoom * 100)}`}
            src={`${file.rawUrl}#zoom=${Math.round(zoom * 100)}`}
            title={fileName}
            className="doc-preview-frame"
          />
        ) : showRendered && isSvgFile && virtualHtmlSrcDoc ? (
          <div className="doc-preview-zoom-stage">
            <div
              className="doc-preview-zoom-inner"
              style={
                zoom > 1
                  ? {
                      width: `${(zoom * 100).toFixed(2)}%`,
                      height: `${(zoom * 100).toFixed(2)}%`,
                    }
                  : undefined
              }
            >
              <iframe
                srcDoc={virtualHtmlSrcDoc}
                title={fileName}
                className="doc-preview-frame"
                sandbox=""
                style={
                  zoom !== 1
                    ? {
                        transform: `scale(${zoom})`,
                        transformOrigin: "top left",
                        width: `${(100 / zoom).toFixed(4)}%`,
                        height: `${(100 / zoom).toFixed(4)}%`,
                      }
                    : undefined
                }
              />
            </div>
          </div>
        ) : showRendered && file.kind === "html" && file.rawUrl ? (
          <div className="doc-preview-zoom-stage">
            <div
              className="doc-preview-zoom-inner"
              style={
                zoom > 1
                  ? {
                      width: `${(zoom * 100).toFixed(2)}%`,
                      height: `${(zoom * 100).toFixed(2)}%`,
                    }
                  : undefined
              }
            >
              <iframe
                src={`${file.rawUrl}${file.rawUrl.includes("?") ? "&" : "?"}theme=${theme}`}
                title={fileName}
                className="doc-preview-frame"
                sandbox="allow-scripts allow-forms"
                style={
                  zoom !== 1
                    ? {
                        transform: `scale(${zoom})`,
                        transformOrigin: "top left",
                        width: `${(100 / zoom).toFixed(4)}%`,
                        height: `${(100 / zoom).toFixed(4)}%`,
                      }
                    : undefined
                }
              />
            </div>
          </div>
        ) : showRendered && file.kind === "html" && virtualHtmlSrcDoc ? (
          <div className="doc-preview-zoom-stage">
            <div
              className="doc-preview-zoom-inner"
              style={
                zoom > 1
                  ? {
                      width: `${(zoom * 100).toFixed(2)}%`,
                      height: `${(zoom * 100).toFixed(2)}%`,
                    }
                  : undefined
              }
            >
              <iframe
                srcDoc={virtualHtmlSrcDoc}
                title={fileName}
                className="doc-preview-frame"
                sandbox="allow-scripts allow-forms"
                style={
                  zoom !== 1
                    ? {
                        transform: `scale(${zoom})`,
                        transformOrigin: "top left",
                        width: `${(100 / zoom).toFixed(4)}%`,
                        height: `${(100 / zoom).toFixed(4)}%`,
                      }
                    : undefined
                }
              />
            </div>
          </div>
        ) : showRendered && file.kind === "markdown" ? (
          <div
            className="md-body doc-preview-md"
            style={zoom !== 1 ? (textSizeVars(device, zoom) as React.CSSProperties) : undefined}
          >
            <ReactMarkdown remarkPlugins={MARKDOWN_PLUGINS} components={mdComponents}>
              {file.content}
            </ReactMarkdown>
          </div>
        ) : highlightedCodeHtml ? (
          <pre className="diff-pre doc-preview-code">
            <code className="hljs" dangerouslySetInnerHTML={{ __html: highlightedCodeHtml }} />
          </pre>
        ) : (
          <pre className="diff-pre doc-preview-code">{file.content}</pre>
        )}
      </div>
    </div>
  );
}
