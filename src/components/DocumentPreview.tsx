import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import hljs from "highlight.js/lib/core";
import { ArrowLeft, Check, Code2, Copy, Download, ExternalLink, Eye, FileCode2, RefreshCw, ZoomIn, ZoomOut } from "lucide-react";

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
  onBack: () => void;
  onRefresh: () => void;
  onOpenFilePath?: (path: string) => void;
  onOpenBrowserUrl?: (url: string) => void;
}

const REMARK_PLUGINS = [remarkGfm];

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

export function DocumentPreview({
  file,
  loading,
  theme = "light",
  onBack,
  onRefresh,
  onOpenFilePath,
  onOpenBrowserUrl,
}: DocumentPreviewProps) {
  const [rawMode, setRawMode] = useState(false);
  const [copiedMode, setCopiedMode] = useState<"path" | "content" | null>(null);
  const [zoom, setZoom] = useState(1);
  const [imgBaseWidth, setImgBaseWidth] = useState<number | null>(null);
  const [draggingPan, setDraggingPan] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const panRef = useRef<{ startX: number; startY: number; scrollLeft: number; scrollTop: number } | null>(null);
  const pinchRef = useRef<{ dist: number; startZoom: number } | null>(null);

  const isSvgFile = file.kind === "svg" || file.path.toLowerCase().endsWith(".svg");
  const canToggleRendered = file.kind === "markdown" || file.kind === "html" || isSvgFile;
  const showRendered = canToggleRendered && !rawMode && !file.redacted;
  const supportsZoom =
    !file.redacted &&
    (file.kind === "image" ||
      file.kind === "pdf" ||
      (showRendered && (file.kind === "html" || file.kind === "markdown" || isSvgFile)));
  const fileName = file.path.split("/").pop() || file.path;

  const clampZoom = useCallback((next: number) => {
    return Math.min(5, Math.max(0.25, Math.round(next * 100) / 100));
  }, []);

  const stepZoom = useCallback(
    (delta: number) => {
      setZoom((cur) => {
        const step = cur >= 2 ? 0.5 : 0.25;
        return clampZoom(cur + (delta > 0 ? step : -step));
      });
    },
    [clampZoom]
  );

  useEffect(() => {
    setZoom(1);
    setImgBaseWidth(null);
  }, [file.path, file.absPath, file.rawUrl, rawMode]);

  // macOS trackpad pinch-zoom (wheel + ctrlKey) and Ctrl/Cmd+Wheel inside preview pane
  useEffect(() => {
    const el = bodyRef.current;
    if (!el || !supportsZoom) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      // Clamp per-event deltaY so trackpad pinch feels smooth while mouse Ctrl+Wheel steps ~25% per notch
      const clampedDelta = Math.max(-40, Math.min(40, e.deltaY));
      const factor = Math.exp(-clampedDelta * 0.006);
      setZoom((cur) => clampZoom(cur * factor));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [supportsZoom, clampZoom]);

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!supportsZoom || e.touches.length !== 2) return;
    const dx = e.touches[0].clientX - e.touches[1].clientX;
    const dy = e.touches[0].clientY - e.touches[1].clientY;
    const dist = Math.hypot(dx, dy);
    if (dist > 10) {
      pinchRef.current = { dist, startZoom: zoom };
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    const p = pinchRef.current;
    if (!p || e.touches.length !== 2) return;
    const dx = e.touches[0].clientX - e.touches[1].clientX;
    const dy = e.touches[0].clientY - e.touches[1].clientY;
    const dist = Math.hypot(dx, dy);
    if (dist > 10) {
      setZoom(clampZoom(p.startZoom * (dist / p.dist)));
    }
  };

  const handleTouchEnd = () => {
    pinchRef.current = null;
  };

  const handlePanMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (file.kind !== "image" || zoom <= 1 || e.button !== 0) return;
    const el = bodyRef.current;
    if (!el) return;
    e.preventDefault();
    setDraggingPan(true);
    panRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      scrollLeft: el.scrollLeft,
      scrollTop: el.scrollTop,
    };
    const onMove = (ev: MouseEvent) => {
      const p = panRef.current;
      if (!p || !bodyRef.current) return;
      bodyRef.current.scrollLeft = p.scrollLeft - (ev.clientX - p.startX);
      bodyRef.current.scrollTop = p.scrollTop - (ev.clientY - p.startY);
    };
    const onUp = () => {
      panRef.current = null;
      setDraggingPan(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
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
            <a
              href={href}
              onClick={(e) => {
                e.preventDefault();
                onOpenFilePath?.(clean);
              }}
            >
              {children}
            </a>
          );
        }
        if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(href) && onOpenBrowserUrl) {
          return (
            <a
              href={href}
              onClick={(e) => {
                e.preventDefault();
                onOpenBrowserUrl(href);
              }}
            >
              {children}
            </a>
          );
        }
        return (
          <a href={href} target="_blank" rel="noreferrer">
            {children}
          </a>
        );
      },
      code: ({ className, children, ...props }: React.HTMLAttributes<HTMLElement>) => {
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

  const handleOpenExternal = () => {
    const target = file.absPath || file.path;
    if (window.bridgeDesktop?.openPath && !file.virtual) {
      void window.bridgeDesktop.openPath(target);
    } else if (file.rawUrl && file.kind !== "html" && !isSvgFile) {
      window.open(file.rawUrl, "_blank", "noopener,noreferrer");
    }
  };

  return (
    <div className="doc-preview-root">
      <div className="doc-preview-toolbar">
        <button type="button" className="icon-btn" title="파일 목록" onClick={onBack}>
          <ArrowLeft size={14} />
        </button>
        <div className="doc-preview-title-wrap" title={file.absPath || file.path}>
          <span className="doc-preview-name">{fileName}</span>
          <span className="doc-preview-meta">
            {file.virtual ? "아티팩트 " : ""}
            {file.lineHint ? `${file.lineHint} ` : ""}
            {formatSize(file.size)}
            {file.truncated ? " (일부 표시)" : ""}
          </span>
        </div>
        <div className="doc-preview-actions">
          {supportsZoom && (
            <div className="doc-zoom-controls" role="group" aria-label="확대 및 축소">
              <button
                type="button"
                className="icon-btn"
                title="축소"
                disabled={zoom <= 0.25}
                onClick={() => stepZoom(-1)}
              >
                <ZoomOut size={13} />
              </button>
              <button
                type="button"
                className="doc-zoom-pct"
                title="100% 맞춤으로 초기화"
                onClick={() => setZoom(1)}
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                className="icon-btn"
                title="확대"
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
              title={rawMode ? "렌더링 미리보기" : "원문 코드 보기"}
              onClick={() => setRawMode((v) => !v)}
            >
              {rawMode ? <Eye size={12} /> : <Code2 size={12} />}
              <span>{rawMode ? "미리보기" : "원문"}</span>
            </button>
          )}
          {file.content && !file.redacted && (
            <>
              <button
                type="button"
                className="icon-btn"
                title="전체 내용 복사"
                onClick={handleCopyContent}
              >
                {copiedMode === "content" ? <Check size={13} /> : <FileCode2 size={13} />}
              </button>
              <button
                type="button"
                className="icon-btn"
                title="파일 다운로드"
                onClick={handleDownload}
              >
                <Download size={13} />
              </button>
            </>
          )}
          {!file.virtual && (
            <>
              <button type="button" className="icon-btn" title="경로 복사" onClick={handleCopyPath}>
                {copiedMode === "path" ? <Check size={13} /> : <Copy size={13} />}
              </button>
              <button type="button" className="icon-btn" title="새로고침" onClick={onRefresh}>
                <RefreshCw size={13} />
              </button>
              <button type="button" className="icon-btn" title="외부 앱으로 열기" onClick={handleOpenExternal}>
                <ExternalLink size={13} />
              </button>
            </>
          )}
        </div>
      </div>

      {!file.virtual && <div className="doc-preview-path-sub">{file.path}</div>}

      <div
        ref={bodyRef}
        className={`doc-preview-body ${file.kind === "image" && zoom > 1 ? (draggingPan ? "is-panning" : "can-pan") : ""}`}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchEnd}
        onMouseDown={handlePanMouseDown}
      >
        {loading ? (
          <div className="doc-preview-empty">문서를 불러오는 중...</div>
        ) : file.kind === "image" && file.rawUrl ? (
          <div className={`doc-preview-image-wrap ${zoom > 1 ? "zoomed" : ""}`}>
            <img
              ref={imgRef}
              src={file.rawUrl}
              alt={fileName}
              className="doc-preview-image"
              draggable={false}
              onLoad={(e) => {
                const img = e.currentTarget;
                if (!imgBaseWidth) {
                  setImgBaseWidth(img.clientWidth || img.naturalWidth || 420);
                }
              }}
              onDoubleClick={() => setZoom((z) => (Math.abs(z - 1) < 0.05 ? 2 : 1))}
              style={
                zoom !== 1
                  ? {
                      width: `${Math.round((imgBaseWidth || imgRef.current?.clientWidth || 420) * zoom)}px`,
                      maxWidth: "none",
                      maxHeight: "none",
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
            style={zoom !== 1 ? { fontSize: `${(13.5 * zoom).toFixed(1)}px` } : undefined}
          >
            <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={mdComponents}>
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
