import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CutLine } from "./CutLine";
import { pictureFailed } from "../api";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import hljs from "highlight.js/lib/core";
import typescript from "highlight.js/lib/languages/typescript";
import javascript from "highlight.js/lib/languages/javascript";
import python from "highlight.js/lib/languages/python";
import swift from "highlight.js/lib/languages/swift";
import bash from "highlight.js/lib/languages/bash";
import json from "highlight.js/lib/languages/json";
import css from "highlight.js/lib/languages/css";
import xml from "highlight.js/lib/languages/xml";
import sql from "highlight.js/lib/languages/sql";
import diff from "highlight.js/lib/languages/diff";
import markdown from "highlight.js/lib/languages/markdown";
import { AlertTriangle, ArrowDown, ArrowRight, Check, ChevronDown, ChevronRight, Copy, Eye, FileCode2, FileText, Globe, Paperclip, RotateCcw, X } from "lucide-react";
import { loadsByItself } from "../utils/markdownImage";
import { compactNote } from "../utils/compactNote";
import { connectorName, isConnector } from "../utils/connectors";
import type {
  CompactingInfo,
  HandoffRecord,
  Provider,
  SessionLink,
  SurfaceActionRequest,
  SurfaceBlockRecord,
  ThreadRecord,
  ToolEventItem,
  TurnRecord,
  TurnUsage,
  WatchdogAlert,
} from "../types";
import { SurfaceBlock } from "./SurfaceBlock";
import type { InlineArtifactPayload } from "./DocumentPreview";
import { openFileContextMenu } from "./FileContextMenu";
import { ImageLightbox } from "./ImageLightbox";
import { parseInlineCodePath, parseInlineCodeUrl } from "../utils/inlineLink";
import { MARKDOWN_PLUGINS } from "../utils/markdownPlugins";
import { tr, useI18n, type Lang } from "../i18n";
import { askAgainText, lastExpired } from "../utils/askAgain";
import { parseChildReport, type ChildReportDisplayStatus, type ParsedChildReport } from "../utils/childReport";
import { mapInboxHosts } from "../utils/inboxHosts";
import { evaluateScrollEvent, type ScrollMetrics } from "../utils/scrollPin";

hljs.registerLanguage("ts", typescript);
hljs.registerLanguage("tsx", typescript);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("js", javascript);
hljs.registerLanguage("jsx", javascript);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("py", python);
hljs.registerLanguage("python", python);
hljs.registerLanguage("swift", swift);
hljs.registerLanguage("sh", bash);
hljs.registerLanguage("zsh", bash);
hljs.registerLanguage("bash", bash);
hljs.registerLanguage("shell", bash);
hljs.registerLanguage("json", json);
hljs.registerLanguage("css", css);
hljs.registerLanguage("html", xml);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("diff", diff);
hljs.registerLanguage("md", markdown);
hljs.registerLanguage("markdown", markdown);

interface ThreadViewProps {
  thread: ThreadRecord;
  turns: TurnRecord[];
  handoffs: HandoffRecord[];
  viewMode: "all" | "split" | "primary" | "verifier";
  running: boolean;
  loading?: boolean;
  searchQuery?: string;
  activeSearchIndex?: number;
  onSearchCountChange?: (count: number) => void;
  onHandoff: (fromTurnId: string, target: "primary" | "verifier") => void;
  onRetry: (turnId: string) => void;
  onRewind?: (turnId: string) => void;
  projectCwd?: string;
  onPreviewFile?: (filePath: string, lineHint?: string) => void;
  onPreviewUrl?: (url: string) => void;
  onPreviewArtifact?: (artifact: Omit<InlineArtifactPayload, "nonce">) => void;
  sessionLinks?: SessionLink[];
  watchdogAlert?: WatchdogAlert | null;
  onSteerWatchdog?: (prompt: string) => void;
  /** Has the agent ask again for what was closed without an answer. */
  onAskAgain?: (prompt: string) => Promise<boolean>;
  onAbortWatchdog?: () => void;
  onDismissWatchdog?: () => void;
  surfaces?: SurfaceBlockRecord[];
  onSurfaceAction?: (surfaceId: string, req: SurfaceActionRequest) => Promise<void> | void;
  threads?: ThreadRecord[];
  onSelectThread?: (threadId: string) => void;
  /** Bumped when the user sends a message: jump to the bottom and stay pinned, even if scrolled up. */
  pinRequest?: number;
  /** True when the server sent a tail window of recent turns and older turns can be loaded on demand. */
  hasMoreTurns?: boolean;
  totalTurns?: number;
  loadingMoreTurns?: boolean;
  onLoadAllTurns?: () => void;
}

/** Cross-session messaging: links this session sent (per turn) and lookup/navigation for sender names. */
const SessionNavContext = React.createContext<{
  linksByTurn: Map<string, SessionLink[]>;
  titleOf: (threadId: string) => string | null;
  onSelectThread?: (threadId: string) => void;
}>({ linksByTurn: new Map(), titleOf: () => null });

function SessionLinkLines({ turnId }: { turnId: string }) {
  const { t } = useI18n();
  const { linksByTurn, titleOf, onSelectThread } = React.useContext(SessionNavContext);
  const links = linksByTurn.get(turnId);
  if (!links || links.length === 0) return null;
  return (
    <div className="session-links">
      {links.map((link) => {
        const name = titleOf(link.target_thread_id) ?? link.target_title ?? t("삭제된 세션", "Deleted session");
        const exists = titleOf(link.target_thread_id) !== null;
        const text =
          link.action === "spawn"
            ? t(`새 세션 ${name} 띄움`, `Started new session ${name}`)
            : link.action === "close"
              ? t(`${name} 닫음`, `Closed ${name}`)
              : t(`${name}에 보냄`, `Sent to ${name}`);
        const queuedText =
          link.action === "send" && link.queued
            ? link.delivered_at
              ? t("전달됨", "delivered")
              : t(
                  link.position ? `대기 ${link.position}번으로 들어감` : "대기로 들어감",
                  link.position ? `queued as #${link.position}` : "queued"
                )
            : "";
        return (
          <div key={link.id} className="clear-divider is-link">
            <button
              type="button"
              className="session-line"
              disabled={!exists || !onSelectThread}
              title={exists ? t("이 세션으로 이동", "Go to this session") : undefined}
              onClick={() => onSelectThread?.(link.target_thread_id)}
            >
              {queuedText ? `${text}, ${queuedText}` : text}
            </button>
          </div>
        );
      })}
    </div>
  );
}

function useReportStatusLabel() {
  const { t } = useI18n();
  return (status: ChildReportDisplayStatus | null) =>
    status === "done"
      ? t("완료", "Done")
      : status === "failed"
        ? t("실패", "Failed")
        : status === "waiting"
          ? t("확인 대기", "Needs your input")
          : status === "expired"
            ? t("답이 없어 만료됨", "Expired without an answer")
            : "";
}

/** "Main - Claude에서 보냄" / "하위 세션 X 보고, 완료" line on a user turn that another session sent. */
function MessageSourceLine({ turn, report, toggle }: { turn: TurnRecord; report: ParsedChildReport | null; toggle?: React.ReactNode }) {
  const { t, lang } = useI18n();
  const statusLabel = useReportStatusLabel();
  const { titleOf, onSelectThread } = React.useContext(SessionNavContext);
  if (!turn.source_kind) return null;
  if (isConnector(turn.source_kind)) {
    const name = connectorName(turn.source_kind, lang);
    return <div className="msg-source-plain">{t(`${name}에서 옴`, `From ${name}`)}</div>;
  }
  let targetId = turn.source_thread_id ?? null;
  let label: string;
  // One child: its status goes on this line. Several: each item in the body carries its own.
  const status = report && report.items.length === 1 ? report.items[0].status : null;
  if (turn.source_kind === "child_report") {
    const children = (report?.items ?? []).map((item) => ({ title: item.title, id: item.threadId }));
    targetId = targetId ?? children[0]?.id ?? null;
    const first = (targetId && titleOf(targetId)) || children[0]?.title || t("하위 세션", "child session");
    label =
      children.length > 1
        ? t(`하위 세션 ${first} 외 ${children.length - 1}건 보고`, `Report from ${first} and ${children.length - 1} more`)
        : t(`하위 세션 ${first} 보고`, `Report from child session ${first}`);
  } else {
    const name = targetId ? titleOf(targetId) : null;
    label = name ? t(`${name}에서 보냄`, `Sent from ${name}`) : t("다른 세션에서 보냄", "Sent from another session");
  }
  const canGo = Boolean(targetId && titleOf(targetId) !== null && onSelectThread);
  const notes = [status ? statusLabel(status) : "", turn.delivered_via === "inbox" ? t("작업 중 확인", "read mid-turn") : ""].filter(Boolean);
  return (
    <div className="clear-divider is-link">
      <button
        type="button"
        className="session-line"
        disabled={!canGo}
        title={canGo ? t("보낸 세션으로 이동", "Go to the sending session") : undefined}
        onClick={() => targetId && onSelectThread?.(targetId)}
      >
        {[label, ...notes].join(", ")}
      </button>
      {toggle}
    </div>
  );
}

/** Child report body: only what the child said, without the model-facing header lines. */
function ChildReportBody({ report }: { report: ParsedChildReport }) {
  const { t } = useI18n();
  const statusLabel = useReportStatusLabel();
  const { titleOf, onSelectThread } = React.useContext(SessionNavContext);
  const multi = report.items.length > 1;
  return (
    <div className="report-body">
      {report.items.map((item) => (
        <div key={item.threadId} className="report-item">
          {multi && (
            <button
              type="button"
              className="report-item-head"
              disabled={titleOf(item.threadId) === null || !onSelectThread}
              onClick={() => onSelectThread?.(item.threadId)}
            >
              <span className="report-item-title">{titleOf(item.threadId) ?? item.title}</span>
              {item.status && <span className="report-item-status">{statusLabel(item.status)}</span>}
            </button>
          )}
          {item.body ? (
            <div className="user-bubble-text">{item.body}</div>
          ) : (
            <div className="report-note">{t("응답 본문 없음", "No response text")}</div>
          )}
          {item.truncated && <div className="report-note">{t("(이하 생략)", "(truncated)")}</div>}
        </div>
      ))}
      {report.omitted > 0 && (
        <div className="report-note">
          {t(`외 ${report.omitted}건은 길이 제한으로 생략됨`, `${report.omitted} more not shown (length limit)`)}
        </div>
      )}
    </div>
  );
}

const PreviewLinkContext = React.createContext<{
  projectCwd?: string;
  onPreviewFile?: (filePath: string, lineHint?: string) => void;
  onPreviewUrl?: (url: string) => void;
  onPreviewArtifact?: (artifact: Omit<InlineArtifactPayload, "nonce">) => void;
}>({});

function parseTools(jsonStr: string): ToolEventItem[] {
  try {
    const parsed = JSON.parse(jsonStr);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const usageParseCache = new Map<string, TurnUsage | null>();

export function parseUsage(jsonStr: string | null): TurnUsage | null {
  if (!jsonStr) return null;
  if (usageParseCache.has(jsonStr)) return usageParseCache.get(jsonStr) ?? null;
  let parsed: TurnUsage | null = null;
  try {
    parsed = JSON.parse(jsonStr) as TurnUsage;
  } catch {
    parsed = null;
  }
  if (usageParseCache.size >= 600) usageParseCache.clear();
  usageParseCache.set(jsonStr, parsed);
  return parsed;
}

export function formatTokenShort(n?: number): string {
  if (!n || n <= 0) return "";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(n);
}

function formatDuration(totalSec: number, lang: Lang, decimalWhenShort = false): string {
  const safe = Math.max(0, totalSec);
  if (safe < 60) {
    if (lang === "en") return decimalWhenShort ? `${safe.toFixed(1)}s` : `${Math.floor(safe)}s`;
    return decimalWhenShort ? `${safe.toFixed(1)}초` : `${Math.floor(safe)}초`;
  }
  const whole = Math.floor(safe);
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  if (lang === "en") return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  return secs > 0 ? `${mins}분 ${secs}초` : `${mins}분`;
}

function providerName(p: Provider | null): string {
  return p === "claude" ? "Claude" : p === "codex" ? "Codex" : "Neon";
}

function formatSpeaker(turn: TurnRecord, lang: Lang): { label: string; cls: Provider } {
  const cls: Provider = turn.provider ?? "claude";
  const base = providerName(turn.provider);
  const roleTag = turn.role === "verifier" ? tr(", 검증", ", verifier", lang) : "";
  const modelTag = turn.model ? ` (${turn.model}${roleTag})` : roleTag ? ` (${roleTag.slice(2)})` : "";
  return { label: `${base}${modelTag}`, cls };
}

const LOCAL_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|avif)$/i;
const HAS_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|avif)/i;
const LOCAL_ARTIFACT_EXT_RE = /\.(html?|svg|md|markdown|pdf)$/i;
const HAS_ARTIFACT_EXT_RE = /\.(html?|svg|md|markdown|pdf)/i;

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function parseLocalFileHref(href: string | undefined): { path: string; lineHint?: string } | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  if (/^(mailto:|tel:|data:|blob:|javascript:|conversation:)/i.test(trimmed)) return null;
  if (/^https?:/i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      const isBridgeOrigin =
        u.origin === window.location.origin ||
        /^https?:\/\/(127\.0\.0\.1|localhost):4173$/i.test(u.origin);
      if (
        isBridgeOrigin &&
        u.pathname.length > 1 &&
        !u.pathname.startsWith("/api/") &&
        !u.pathname.startsWith("/assets/") &&
        /\.[a-z0-9]{2,8}$/i.test(u.pathname)
      ) {
        const relPath = safeDecode(u.pathname.replace(/^\/+/, "")).trim();
        if (relPath) {
          return { path: relPath, lineHint: u.hash ? u.hash.slice(1) : undefined };
        }
      }
    } catch {
      // ignore invalid URL
    }
    return null;
  }
  const raw = trimmed.startsWith("file://") ? trimmed.replace(/^file:\/\//, "") : trimmed;
  const hashIdx = raw.indexOf("#");
  const cleanPath = safeDecode(hashIdx >= 0 ? raw.slice(0, hashIdx) : raw).trim();
  if (!cleanPath) return null;
  const lineHint = hashIdx >= 0 ? raw.slice(hashIdx + 1) : undefined;
  return { path: cleanPath, lineHint };
}

function artifactKindLabel(
  filePath: string,
  lang: Lang
): { label: string; kind: "html" | "svg" | "markdown" | "pdf" } {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".html") || lower.endsWith(".htm")) {
    return { label: tr("HTML 인터랙티브", "Interactive HTML", lang), kind: "html" };
  }
  if (lower.endsWith(".svg")) return { label: tr("SVG 그래픽", "SVG graphic", lang), kind: "svg" };
  if (lower.endsWith(".pdf")) return { label: tr("PDF 문서", "PDF document", lang), kind: "pdf" };
  return { label: tr("Markdown 문서", "Markdown document", lang), kind: "markdown" };
}

function extractInlineArtifactLinks(
  markdown: string,
  projectCwd: string | undefined,
  lang: Lang
): Array<{ label: string; rawPath: string; absPath: string; kind: "html" | "svg" | "markdown" | "pdf"; kindLabel: string }> {
  if (!markdown || !HAS_ARTIFACT_EXT_RE.test(markdown)) return [];
  const results: Array<{
    label: string;
    rawPath: string;
    absPath: string;
    kind: "html" | "svg" | "markdown" | "pdf";
    kindLabel: string;
  }> = [];
  const seen = new Set<string>();
  const linkRe = /(^|[^!])\[([^\]]+)\]\(([^)\s]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(markdown)) !== null && results.length < 6) {
    const parsed = parseLocalFileHref(m[3]);
    if (!parsed || !LOCAL_ARTIFACT_EXT_RE.test(parsed.path)) continue;
    const absPath = resolveLocalFilePath(parsed.path, projectCwd);
    if (seen.has(absPath)) continue;
    seen.add(absPath);
    const meta = artifactKindLabel(parsed.path, lang);
    const displayName = m[2].trim() || parsed.path.split("/").pop() || parsed.path;
    results.push({
      label: displayName,
      rawPath: parsed.path,
      absPath,
      kind: meta.kind,
      kindLabel: meta.label,
    });
  }
  return results;
}

function resolveLocalFilePath(filePath: string, projectCwd?: string): string {
  if (filePath.startsWith("/") || filePath.startsWith("~/")) return filePath;
  if (!projectCwd) return filePath;
  return `${projectCwd.replace(/\/+$/, "")}/${filePath.replace(/^\.\//, "")}`;
}

function extractInlineImageLinks(markdown: string, projectCwd?: string): Array<{ label: string; rawPath: string; absPath: string }> {
  if (!markdown || !HAS_IMAGE_EXT_RE.test(markdown)) return [];
  const results: Array<{ label: string; rawPath: string; absPath: string }> = [];
  const seen = new Set<string>();
  // Match standard markdown links [label](href) that are NOT already image embeds ![...](...)
  const linkRe = /(^|[^!])\[([^\]]+)\]\(([^)\s]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(markdown)) !== null && results.length < 6) {
    const parsed = parseLocalFileHref(m[3]);
    if (!parsed || !LOCAL_IMAGE_EXT_RE.test(parsed.path)) continue;
    const absPath = resolveLocalFilePath(parsed.path, projectCwd);
    if (seen.has(absPath)) continue;
    seen.add(absPath);
    results.push({ label: m[2], rawPath: parsed.path, absPath });
  }
  return results;
}

function customUrlTransform(url: string): string {
  if (url.startsWith("file://") || url.startsWith("~/")) return url;
  return defaultUrlTransform(url);
}

const TurnStreamingContext = React.createContext<boolean>(false);
const InsidePreContext = React.createContext<boolean>(false);
const InsideAnchorContext = React.createContext<boolean>(false);

function LocalFileAnchor({
  file,
  href,
  className,
  children,
}: {
  file: { path: string; lineHint?: string };
  href?: string;
  className?: string;
  children?: React.ReactNode;
}) {
  const { t } = useI18n();
  const { projectCwd, onPreviewFile } = React.useContext(PreviewLinkContext);
  const resolved = resolveLocalFilePath(file.path, projectCwd);
  return (
    <InsideAnchorContext.Provider value={true}>
      <a
        href={href}
        className={className}
        title={`${resolved} (${t("클릭: 사이드바 미리보기, 우클릭: 파일 메뉴", "Click: sidebar preview, Right-click: file menu")})`}
        onContextMenu={(e) =>
          openFileContextMenu(e, {
            absPath: resolved,
            relPath: file.path !== resolved ? file.path : undefined,
            onPreview: onPreviewFile ? () => onPreviewFile(resolved, file.lineHint) : undefined,
          })
        }
        onClick={(e) => {
          e.preventDefault();
          if ((e.metaKey || e.ctrlKey) && window.bridgeDesktop?.openPath) {
            void window.bridgeDesktop.openPath(resolved);
            return;
          }
          if (onPreviewFile) {
            onPreviewFile(resolved, file.lineHint);
          } else if (window.bridgeDesktop?.openPath) {
            void window.bridgeDesktop.openPath(resolved);
          } else {
            void navigator.clipboard.writeText(resolved).catch(() => {});
          }
        }}
      >
        {children}
      </a>
    </InsideAnchorContext.Provider>
  );
}

function MarkdownAnchor({
  href,
  className,
  children,
}: {
  href?: string;
  className?: string;
  children?: React.ReactNode;
}) {
  const { t } = useI18n();
  const { onPreviewUrl } = React.useContext(PreviewLinkContext);
  const local = parseLocalFileHref(href);
  if (local) {
    return (
      <LocalFileAnchor file={local} href={href} className={className}>
        {children}
      </LocalFileAnchor>
    );
  }
  if (href && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(href) && onPreviewUrl) {
    return (
      <InsideAnchorContext.Provider value={true}>
        <a
          href={href}
          className={className}
          title={`${href} (${t("클릭: 사이드바 브라우저, Cmd+클릭: 외부 브라우저", "Click: sidebar browser, Cmd+click: external browser")})`}
          onClick={(e) => {
            if (e.metaKey || e.ctrlKey) return;
            e.preventDefault();
            onPreviewUrl(href);
          }}
          target="_blank"
          rel="noreferrer"
        >
          {children}
        </a>
      </InsideAnchorContext.Provider>
    );
  }
  return (
    <InsideAnchorContext.Provider value={true}>
      <a href={href} className={className} target="_blank" rel="noreferrer">
        {children}
      </a>
    </InsideAnchorContext.Provider>
  );
}

function MarkdownCode({ className, children, ...props }: React.HTMLAttributes<HTMLElement>) {
  const insidePre = React.useContext(InsidePreContext);
  const insideAnchor = React.useContext(InsideAnchorContext);
  if (!insidePre && !insideAnchor && !className) {
    const raw =
      typeof children === "string"
        ? children
        : Array.isArray(children) && children.every((c) => typeof c === "string")
          ? children.join("")
          : "";
    const url = parseInlineCodeUrl(raw);
    if (url) {
      return (
        <MarkdownAnchor href={url} className="md-code-link">
          {url}
        </MarkdownAnchor>
      );
    }
    const file = parseInlineCodePath(raw);
    if (file) {
      return (
        <LocalFileAnchor file={file} href={encodeURI(file.path)} className="md-code-link">
          {raw}
        </LocalFileAnchor>
      );
    }
  }
  return (
    <code className={className} {...props}>
      {children}
    </code>
  );
}

function MarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const { t } = useI18n();
  const { projectCwd, onPreviewFile } = React.useContext(PreviewLinkContext);
  const [failed, setFailed] = useState(false);
  if (!src || failed) return null;
  const local = parseLocalFileHref(src);
  const resolved = local ? resolveLocalFilePath(local.path, projectCwd) : null;
  if (!resolved && !loadsByItself(src)) {
    return <MarkdownAnchor href={src}>{t(`웹 이미지: ${alt || src}`, `Web image: ${alt || src}`)}</MarkdownAnchor>;
  }
  const imgSrc = resolved ? `/api/files/raw?path=${encodeURIComponent(resolved)}` : src;
  return (
    <img
      src={imgSrc}
      alt={alt || ""}
      className="chat-inline-img"
      loading="lazy"
      onError={(e) => void pictureFailed(e.currentTarget, () => setFailed(true))}
      onClick={() => {
        if (resolved && onPreviewFile) onPreviewFile(resolved);
      }}
      onContextMenu={(e) => {
        if (!resolved) return;
        openFileContextMenu(e, {
          absPath: resolved,
          onPreview: onPreviewFile ? () => onPreviewFile(resolved) : undefined,
        });
      }}
      title={resolved ? `${resolved} (${t("클릭해서 크게 보기", "Click to expand")})` : alt}
    />
  );
}

const MARKDOWN_COMPONENTS = {
  pre: ({ children }: { children?: React.ReactNode }) => <CodeBlockPre>{children}</CodeBlockPre>,
  code: MarkdownCode,
  a: MarkdownAnchor,
  img: MarkdownImage,
};

function InlineImageGallery({ response }: { response: string }) {
  const { t } = useI18n();
  const { projectCwd, onPreviewFile } = React.useContext(PreviewLinkContext);
  const [hiddenPaths, setHiddenPaths] = useState<Record<string, boolean>>({});
  const images = useMemo(() => extractInlineImageLinks(response, projectCwd), [response, projectCwd]);
  const visible = images.filter((img) => !hiddenPaths[img.absPath]);
  if (visible.length === 0) return null;
  return (
    <div className="chat-inline-gallery">
      {visible.map((img) => (
        <figure
          key={img.absPath}
          className="chat-inline-card"
          onClick={() => onPreviewFile?.(img.absPath)}
          onContextMenu={(e) =>
            openFileContextMenu(e, {
              absPath: img.absPath,
              name: img.label,
              onPreview: onPreviewFile ? () => onPreviewFile(img.absPath) : undefined,
            })
          }
          title={`${img.absPath} (${t("클릭해서 오른쪽 사이드바에서 크게 보기", "Click to view larger in right sidebar")})`}
        >
          <img
            src={`/api/files/raw?path=${encodeURIComponent(img.absPath)}`}
            alt={img.label}
            className="chat-inline-card-img"
            loading="lazy"
            onError={(e) => void pictureFailed(e.currentTarget, () => setHiddenPaths((prev) => ({ ...prev, [img.absPath]: true })))}
          />
          <figcaption className="chat-inline-card-cap">{img.label}</figcaption>
        </figure>
      ))}
    </div>
  );
}

function InlineArtifactCards({ response }: { response: string }) {
  const { t, lang } = useI18n();
  const { projectCwd, onPreviewFile } = React.useContext(PreviewLinkContext);
  const items = useMemo(
    () => extractInlineArtifactLinks(response, projectCwd, lang),
    [response, projectCwd, lang]
  );
  if (items.length === 0) return null;
  return (
    <div className="artifact-cards">
      {items.map((item) => (
        <button
          key={item.absPath}
          type="button"
          className="artifact-card"
          onClick={() => onPreviewFile?.(item.absPath)}
          onContextMenu={(e) =>
            openFileContextMenu(e, {
              absPath: item.absPath,
              name: item.label,
              onPreview: onPreviewFile ? () => onPreviewFile(item.absPath) : undefined,
            })
          }
          title={`${item.absPath} (${t("클릭해서 아티팩트 미리보기", "Click to preview artifact")})`}
        >
          <span className="artifact-card-icon" aria-hidden="true">
            {item.kind === "html" ? (
              <Globe size={15} />
            ) : item.kind === "svg" ? (
              <FileCode2 size={15} />
            ) : (
              <FileText size={15} />
            )}
          </span>
          <span className="artifact-card-info">
            <span className="artifact-card-title">{item.label}</span>
            <span className="artifact-card-sub">{item.kindLabel}</span>
          </span>
          <span className="artifact-card-open">{t("열기", "Open")}</span>
        </button>
      ))}
    </div>
  );
}

function CodeBlockPre({ children }: { children?: React.ReactNode }) {
  const { t } = useI18n();
  const { onPreviewArtifact } = React.useContext(PreviewLinkContext);
  const [copied, setCopied] = useState(false);

  let lang = "";
  let codeText = "";
  if (React.isValidElement(children)) {
    const props = children.props as { className?: string; children?: React.ReactNode };
    const m = (props.className || "").match(/language-([\w-]+)/);
    if (m) lang = m[1].toLowerCase();
    if (typeof props.children === "string") {
      codeText = props.children.replace(/\n$/, "");
    } else if (Array.isArray(props.children)) {
      codeText = props.children.join("").replace(/\n$/, "");
    }
  }

  const previewableKind: "html" | "svg" | "markdown" | null = (() => {
    if (!codeText.trim()) return null;
    if (lang === "html" || lang === "htm") {
      return codeText.includes("<") && codeText.length >= 40 ? "html" : null;
    }
    if (lang === "svg" || (lang === "xml" && /<svg[\s>]/i.test(codeText))) {
      return /<svg[\s>]/i.test(codeText) ? "svg" : null;
    }
    if ((lang === "md" || lang === "markdown") && codeText.length >= 80) {
      return "markdown";
    }
    return null;
  })();

  const isStreamingTurn = React.useContext(TurnStreamingContext);
  const highlightedHtml = useMemo(() => {
    if (!codeText) return null;
    try {
      if (lang && hljs.getLanguage(lang)) {
        return hljs.highlight(codeText, { language: lang, ignoreIllegals: true }).value;
      }
      if (!isStreamingTurn && codeText.length < 12_000) {
        return hljs.highlightAuto(codeText).value;
      }
    } catch {
      // fall back to plain code
    }
    return null;
  }, [codeText, lang, isStreamingTurn]);

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(codeText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      // ignore
    }
  };

  const openAsArtifact = () => {
    if (!previewableKind || !onPreviewArtifact) return;
    const titleMatch =
      previewableKind === "html"
        ? codeText.match(/<title[^>]*>([^<]{1,80})<\/title>/i)?.[1]?.trim()
        : previewableKind === "markdown"
          ? codeText.match(/^#\s+(.{1,80})/m)?.[1]?.trim()
          : undefined;
    const ext = previewableKind === "html" ? "html" : previewableKind === "svg" ? "svg" : "md";
    onPreviewArtifact({
      title: titleMatch ? `${titleMatch}.${ext}` : `artifact.${ext}`,
      kind: previewableKind,
      content: codeText,
    });
  };

  return (
    <div className="code-block-wrap">
      <div className="code-block-head">
        <span>{lang || "code"}</span>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          {previewableKind && onPreviewArtifact && (
            <button type="button" className="code-copy-btn code-preview-btn" onClick={openAsArtifact}>
              <Eye size={11} />
              <span>{t("아티팩트 보기", "View artifact")}</span>
            </button>
          )}
          <button type="button" className="code-copy-btn" onClick={() => void copyCode()}>
            {copied ? <Check size={11} /> : <Copy size={11} />}
            <span>{copied ? t("복사됨", "Copied") : t("복사", "Copy")}</span>
          </button>
        </div>
      </div>
      {highlightedHtml !== null ? (
        <pre>
          <code className="hljs" dangerouslySetInnerHTML={{ __html: highlightedHtml }} />
        </pre>
      ) : (
        <InsidePreContext.Provider value={true}>
          <pre>{children}</pre>
        </InsidePreContext.Provider>
      )}
    </div>
  );
}

function ThinkingBlock({ text, isRunning }: { text: string; isRunning: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  if (!text.trim()) return null;
  return (
    <div className="thinking-block">
      <button type="button" className="tool-group-toggle" onClick={() => setOpen((v) => !v)}>
        <span>
          {isRunning
            ? t("생각하는 중", "Thinking")
            : t("생각 과정", "Thought process")}
        </span>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>
      {open && <pre className="thinking-body">{text.trim()}</pre>}
    </div>
  );
}

function ToolGroup({
  tools,
  isRunning,
  createdAt,
}: {
  tools: ToolEventItem[];
  isRunning: boolean;
  createdAt: string;
}) {
  const { t, lang } = useI18n();
  const [open, setOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!isRunning) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isRunning]);

  const startTs = Date.parse(createdAt) || nowMs;
  const elapsedSec = Math.max(0, Math.floor((nowMs - startTs) / 1000));

  if (isRunning) {
    const visibleSteps = open ? tools : tools.slice(-5);
    const hiddenCount = tools.length - visibleSteps.length;
    return (
      <div className="live-timeline">
        <button type="button" className="live-head" onClick={() => setOpen((v) => !v)}>
          <span className="dot running" />
          <span>
            {tools.length > 0
              ? t(
                  `일하는 중 ${formatDuration(elapsedSec, lang)}, 도구 ${tools.length}번`,
                  `Working (${formatDuration(elapsedSec, lang)}, ${tools.length} ${tools.length === 1 ? "tool" : "tools"})`
                )
              : t(
                  `준비하는 중 ${formatDuration(elapsedSec, lang)}`,
                  `Preparing agent (${formatDuration(elapsedSec, lang)})`
                )}
          </span>
          {tools.length > 5 && (
            <span className="live-toggle">
              {open ? t("최근 5개만 보기", "Show latest 5") : t(`전체 ${tools.length}개 보기`, `Show all ${tools.length}`)}
            </span>
          )}
        </button>
        {visibleSteps.length > 0 && (
          <div className="live-steps">
            {hiddenCount > 0 && !open && (
              <div className="live-step muted">
                {t(
                  `이전 단계 ${hiddenCount}개 완료`,
                  `${hiddenCount} earlier ${hiddenCount === 1 ? "step" : "steps"} completed`
                )}
              </div>
            )}
            {visibleSteps.map((tool) => (
              <div key={tool.id} className={`live-step ${tool.status}`}>
                <span
                  className={
                    tool.status === "running"
                      ? "dot running"
                      : tool.status === "error"
                        ? "dot band-err"
                        : "dot band-done"
                  }
                />
                <span className="live-step-text">{tool.summary}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (tools.length === 0) return null;

  const preview = tools
    .slice(0, 2)
    .map((tool) => tool.summary)
    .join(", ");
  const more = tools.length > 2 ? t(` 외 ${tools.length - 2}개`, ` +${tools.length - 2} more`) : "";
  const errors = tools.filter((tool) => tool.status === "error").length;
  const heading = t(`도구 ${tools.length}번 사용`, `${tools.length} ${tools.length === 1 ? "tool" : "tools"} used`);

  return (
    <div className="tool-group">
      <button type="button" className="tool-group-toggle" onClick={() => setOpen((v) => !v)}>
        <span title={`${preview}${more}`}>{heading}</span>
        {errors > 0 && <span className="tool-errors">{t(`오류 ${errors}번`, `${errors} failed`)}</span>}
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>
      {open && (
        <div className="tool-list">
          {tools.map((tool) => (
            <div key={tool.id} className={`tool-row ${tool.status === "error" ? "error" : ""}`}>
              {tool.summary}
              {tool.status === "error" && t(" (오류)", " (failed)")}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function sameTurnList(a?: TurnRecord[], b?: TurnRecord[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((turn, i) => turn === b[i]);
}

function isEmptyPart(turn: TurnRecord): boolean {
  return (
    turn.role === "primary" &&
    turn.status === "done" &&
    !turn.response &&
    !turn.thinking_text &&
    parseTools(turn.tool_events_json).length === 0
  );
}

const AssistantTurnBlock = React.memo(function AssistantTurnBlock({
  turn,
  thread,
  handoff,
  running,
  highlighted,
  onHandoff,
  onRetry,
  inboxTurns,
  unread = false,
  onOpenFile,
}: {
  turn: TurnRecord;
  thread: ThreadRecord;
  handoff?: HandoffRecord;
  running: boolean;
  highlighted?: boolean;
  onHandoff: (fromTurnId: string, target: "primary" | "verifier") => void;
  onRetry: (turnId: string) => void;
  /** Messages this turn pulled with bridge_check_inbox, drawn inside the turn above its answer. */
  inboxTurns?: TurnRecord[];
  /** An earlier turn is still running: the message above this one was sent but not read yet. */
  unread?: boolean;
  onOpenFile?: (filePath: string) => void;
}) {
  const { t, lang } = useI18n();
  const [copied, setCopied] = useState(false);
  const speaker = formatSpeaker(turn, lang);
  const tools = useMemo(() => parseTools(turn.tool_events_json), [turn.tool_events_json]);
  const usage = useMemo(() => parseUsage(turn.usage_json), [turn.usage_json]);
  const durationSec = usage?.duration_ms ? formatDuration(usage.duration_ms / 1000, lang, true) : "";
  const ctxUsed = usage?.context_used;
  const inTok = ctxUsed || (usage?.input_tokens || 0) + (usage?.cache_read_tokens || 0);
  const outTok = usage?.output_tokens || 0;
  const tokSummary =
    inTok > 0 || outTok > 0
      ? [
          inTok > 0 ? `${ctxUsed ? t("문맥", "ctx") : "in"} ${formatTokenShort(inTok)}` : "",
          outTok > 0 ? `${t("출력", "out")} ${formatTokenShort(outTok)}` : "",
        ]
          .filter(Boolean)
          .join(", ")
      : "";

  const targetForHandoff = turn.role === "primary" ? "verifier" : "primary";
  const targetLabel =
    targetForHandoff === "verifier"
      ? t(
          `${providerName(thread.verifier_provider)}에게 검증 보내기`,
          `Send to ${providerName(thread.verifier_provider)} to verify`
        )
      : t(
          `${providerName(thread.primary_provider)}에게 수정 넘기기`,
          `Hand off revision to ${providerName(thread.primary_provider)}`
        );

  const isThisTurnRunning = turn.status === "running";
  const hasRunningTool = tools.some((tool) => tool.status === "running");

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(turn.response || "");
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      // ignore
    }
  };

  return (
    <div className={`assistant-block ${highlighted ? "search-hit" : ""}`}>
      <div className="assistant-head">
        {thread.mode === "pair" && <span className={`speaker-label ${speaker.cls}`}>{speaker.label}</span>}
        {turn.round > 0 && <span>{t(`라운드 ${turn.round}`, `Round ${turn.round}`)}</span>}
        {handoff && (
          <span className={`verdict-text ${handoff.verdict}`}>
            {handoff.verdict === "pass"
              ? "PASS"
              : handoff.verdict === "revise"
                ? t("수정 필요", "Revise")
                : t("오류", "Error")}
          </span>
        )}
        {turn.status === "aborted" && <span style={{ color: "var(--warning)" }}>{t("중단됨", "Aborted")}</span>}
        {turn.status === "error" && <span style={{ color: "var(--danger)" }}>{t("실행 오류", "Error")}</span>}
      </div>

      <div className="turn-work">
        {!unread && <ToolGroup tools={tools} isRunning={isThisTurnRunning} createdAt={turn.created_at} />}
        {turn.thinking_text && <ThinkingBlock text={turn.thinking_text} isRunning={isThisTurnRunning && !turn.response} />}
      </div>

      <SessionLinkLines turnId={turn.id} />

      {inboxTurns && inboxTurns.length > 0 && (
        <div className="turn-inbox">
          {inboxTurns.map((inboxTurn) => (
            <div key={inboxTurn.id} className="user-row">
              <UserMessageBubble turn={inboxTurn} onOpenFile={onOpenFile} />
            </div>
          ))}
        </div>
      )}

      <div className="md-body">
        {turn.response ? (
          <TurnStreamingContext.Provider value={isThisTurnRunning}>
            <ReactMarkdown
              remarkPlugins={MARKDOWN_PLUGINS}
              urlTransform={customUrlTransform}
              components={MARKDOWN_COMPONENTS}
            >
              {turn.response}
            </ReactMarkdown>
          </TurnStreamingContext.Provider>
        ) : isThisTurnRunning && !hasRunningTool ? (
          <span className="streaming-status">
            {!unread && <span className="streaming-spinner" aria-hidden="true" />}
            <span>
              {unread
                ? t("지금 단계가 끝나면 읽습니다", "Reads this when the current step ends")
                : t("응답 정리 중", "Composing response")}
            </span>
          </span>
        ) : null}
        {isThisTurnRunning && turn.response && (
          <div className="streaming-tail">
            <span className="streaming-spinner" aria-hidden="true" />
          </div>
        )}
      </div>

      {!isThisTurnRunning && turn.response && <InlineImageGallery response={turn.response} />}
      {!isThisTurnRunning && turn.response && <InlineArtifactCards response={turn.response} />}

      {!isThisTurnRunning && (
        <div className="turn-actions">
          {thread.mode === "pair" && turn.status === "done" && (
            <button
              type="button"
              className="action-link"
              disabled={running}
              onClick={() => onHandoff(turn.id, targetForHandoff)}
            >
              <ArrowRight size={12} />
              <span>{targetLabel}</span>
            </button>
          )}
          {(turn.status === "error" || turn.status === "aborted") && (
            <button
              type="button"
              className="action-link turn-retry"
              disabled={running}
              onClick={() => onRetry(turn.id)}
            >
              <RotateCcw size={12} />
              <span>{t("다시 실행", "Retry")}</span>
            </button>
          )}
          {turn.response && (
            <button type="button" className="ghost-action" onClick={() => void handleCopy()}>
              {copied ? <Check size={11} /> : <Copy size={11} />}
              <span>{copied ? t("복사됨", "Copied") : t("복사", "Copy")}</span>
            </button>
          )}
          <span className="turn-meta">{[thread.mode === "pair" ? "" : speaker.label, durationSec, tokSummary].filter(Boolean).join(", ")}</span>
        </div>
      )}
    </div>
  );
}, (prev, next) => {
  return (
    prev.turn === next.turn &&
    prev.running === next.running &&
    prev.highlighted === next.highlighted &&
    prev.handoff === next.handoff &&
    prev.unread === next.unread &&
    sameTurnList(prev.inboxTurns, next.inboxTurns) &&
    prev.onOpenFile === next.onOpenFile &&
    prev.thread.mode === next.thread.mode &&
    prev.thread.primary_provider === next.thread.primary_provider &&
    prev.thread.verifier_provider === next.thread.verifier_provider
  );
});

const USER_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif|svg)$/i;

interface UserAttachmentItem {
  path: string;
  name: string;
  url: string;
  isImage: boolean;
}

function parseUserMessageContent(turn: TurnRecord): { text: string; attachments: UserAttachmentItem[] } {
  const seen = new Set<string>();
  const attachments: UserAttachmentItem[] = [];

  const pushAttachment = (rawPath: string, name?: string, explicitUrl?: string) => {
    const cleaned = rawPath.trim();
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    const base = name?.trim() || cleaned.split("/").pop() || cleaned;
    const isUpload = cleaned.includes("/uploads/");
    const url =
      explicitUrl ||
      (isUpload
        ? `/api/uploads/${encodeURIComponent(base)}`
        : `/api/files/raw?path=${encodeURIComponent(cleaned)}`);
    attachments.push({
      path: cleaned,
      name: base,
      url,
      isImage: USER_IMAGE_EXT_RE.test(base) || USER_IMAGE_EXT_RE.test(url),
    });
  };

  try {
    const parsed = JSON.parse(turn.tool_events_json || "[]") as Array<{
      kind?: string;
      path?: string;
      name?: string;
      url?: string;
    }>;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item?.kind === "attachment" && typeof item.path === "string") {
          pushAttachment(item.path, item.name, item.url);
        }
      }
    }
  } catch {
    // ignore malformed tool_events_json
  }

  let text = turn.prompt || "";
  const legacyBlockRe = /\n*\s*\[첨부 파일[^\]]*\]\n((?:- [^\n]+\n?)+)/g;
  text = text.replace(legacyBlockRe, (_full, listBlock: string) => {
    for (const line of listBlock.split("\n")) {
      const m = line.match(/^-\s+(.+)$/);
      if (m?.[1]) pushAttachment(m[1]);
    }
    return "";
  });

  return { text: text.trim(), attachments };
}

const UserMessageBubble = React.memo(function UserMessageBubble({
  turn,
  onOpenFile,
}: {
  turn: TurnRecord;
  onOpenFile?: (filePath: string) => void;
}) {
  const { text: rawText, attachments } = useMemo(
    () => parseUserMessageContent(turn),
    [turn.prompt, turn.tool_events_json]
  );
  // Child reports are written for the model (header, threadId, status lines); show only the parsed body.
  const report = useMemo(
    () => (turn.source_kind === "child_report" ? parseChildReport(turn.prompt) : null),
    [turn.source_kind, turn.prompt]
  );
  const text =
    turn.source_kind === "child_report" && !report && rawText.includes("\n\n")
      ? rawText.slice(rawText.indexOf("\n\n") + 2)
      : rawText;
  const images = attachments.filter((a) => a.isImage);
  const files = attachments.filter((a) => !a.isImage);
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);

  const { t } = useI18n();
  const [reportOpen, setReportOpen] = useState(false);
  const fromSession = Boolean(turn.source_kind) && !isConnector(turn.source_kind);
  // The answer below a report already says what came of it: the report itself stays folded.
  const folded = Boolean(report) && !reportOpen;

  return (
    <div className={fromSession ? "session-note" : "user-bubble"}>
      <MessageSourceLine
        turn={turn}
        report={report}
        toggle={
          report && (
            <button type="button" className="session-line" aria-expanded={reportOpen} onClick={() => setReportOpen((v) => !v)}>
              {reportOpen ? t("접기", "Hide") : t("내용 보기", "Show")}
            </button>
          )
        }
      />
      {viewerIndex !== null && (
        <ImageLightbox
          images={images}
          index={viewerIndex}
          onIndexChange={setViewerIndex}
          onClose={() => setViewerIndex(null)}
        />
      )}
      {images.length > 0 && (
        <div className={`user-attachments-grid ${images.length === 1 ? "single" : ""}`}>
          {images.map((img, idx) => (
            <button
              key={img.path}
              type="button"
              className="user-attach-img-btn"
              title={img.name}
              onClick={() => setViewerIndex(idx)}
              onContextMenu={(e) =>
                openFileContextMenu(e, {
                  absPath: img.path,
                  name: img.name,
                  onPreview: onOpenFile ? () => onOpenFile(img.path) : undefined,
                })
              }
            >
              <img src={img.url} alt={img.name} className="user-attach-img" loading="lazy" decoding="async" onError={(e) => void pictureFailed(e.currentTarget, () => {})} />
            </button>
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div className="user-attachments-files">
          {files.map((f) => (
            <button
              key={f.path}
              type="button"
              className="user-attach-file-chip"
              title={f.path}
              onClick={() => onOpenFile?.(f.path)}
              onContextMenu={(e) =>
                openFileContextMenu(e, {
                  absPath: f.path,
                  name: f.name,
                  onPreview: onOpenFile ? () => onOpenFile(f.path) : undefined,
                })
              }
            >
              <Paperclip size={12} />
              <span>{f.name}</span>
            </button>
          ))}
        </div>
      )}
      {report ? !folded && <ChildReportBody report={report} /> : text && <div className="user-bubble-text">{text}</div>}
    </div>
  );
});

function CompactingLine({ info }: { info: CompactingInfo }) {
  const { t } = useI18n();
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const startTs = Date.parse(info.startedAt) || nowMs;
  const elapsedSec = Math.max(0, Math.floor((nowMs - startTs) / 1000));
  const min = Math.floor(elapsedSec / 60);
  const sec = elapsedSec % 60;
  const elapsedText = `${min}:${String(sec).padStart(2, "0")}`;

  return (
    <div className="clear-divider" role="status" aria-live="polite">
      <span>
        {t("대화를 압축하는 중", "Compacting the conversation")} <span className="clear-divider-time">{elapsedText}</span>
      </span>
    </div>
  );
}

const INITIAL_RENDER_TURNS = 16;
const LOAD_MORE_TURNS = 28;

export const ThreadView = React.memo(function ThreadView({
  thread,
  turns,
  handoffs,
  viewMode,
  running,
  loading = false,
  searchQuery = "",
  activeSearchIndex = 0,
  onSearchCountChange,
  onHandoff,
  onRetry,
  onRewind,
  projectCwd,
  onPreviewFile,
  onPreviewUrl,
  onPreviewArtifact,
  sessionLinks,
  watchdogAlert = null,
  onSteerWatchdog,
  onAskAgain,
  onAbortWatchdog,
  onDismissWatchdog,
  surfaces = [],
  onSurfaceAction,
  threads,
  onSelectThread,
  pinRequest = 0,
  hasMoreTurns = false,
  totalTurns,
  loadingMoreTurns = false,
  onLoadAllTurns,
}: ThreadViewProps) {
  const { t, lang } = useI18n();
  const linkCtx = useMemo(
    () => ({ projectCwd, onPreviewFile, onPreviewUrl, onPreviewArtifact }),
    [projectCwd, onPreviewFile, onPreviewUrl, onPreviewArtifact]
  );
  const assistantTurnIdsKey = useMemo(
    () => turns.filter((tr) => tr.role !== "user").map((tr) => tr.id).join("|"),
    [turns]
  );
  const sessionNav = useMemo(() => {
    const titles = new Map((threads ?? []).map((th) => [th.id, th.title]));
    const assistantIds = assistantTurnIdsKey ? assistantTurnIdsKey.split("|") : [];
    const known = new Set(assistantIds);
    const fallback = assistantIds[assistantIds.length - 1];
    const linksByTurn = new Map<string, SessionLink[]>();
    for (const link of sessionLinks ?? []) {
      if (link.thread_id !== thread.id) continue;
      // A link recorded with no turn shows under the latest reply; one whose turn was rewound away stays hidden
      // (it comes back with the turn on rewind undo).
      const key = link.turn_id ? (known.has(link.turn_id) ? link.turn_id : undefined) : fallback;
      if (!key) continue;
      const arr = linksByTurn.get(key) ?? [];
      arr.push(link);
      linksByTurn.set(key, arr);
    }
    return { linksByTurn, titleOf: (id: string) => titles.get(id) ?? null, onSelectThread };
  }, [threads, assistantTurnIdsKey, sessionLinks, thread.id, onSelectThread]);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const splitPrimaryRef = useRef<HTMLDivElement | null>(null);
  const splitVerifierRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const touchDismissRef = useRef<{ y: number; dismissed: boolean } | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);
  const pinGuardUntilRef = useRef(0);
  const lastScrollMetricsRef = useRef<ScrollMetrics>({ top: 0, height: 0, clientHeight: 0 });
  const scrollRafRef = useRef<number | null>(null);
  const hadSearchRef = useRef(false);
  const [showJumpBtn, setShowJumpBtn] = useState(false);
  const [askedAgain, setAskedAgain] = useState<string | null>(null);

  // Zero-DOM-mutation search highlighting via CSS Custom Highlight API + smooth scroll to active match
  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed && !hadSearchRef.current) return;

    type HighlightRegistryLike = {
      set: (name: string, highlight: unknown) => void;
      delete: (name: string) => void;
    };
    type HighlightCtor = new (...ranges: AbstractRange[]) => unknown;
    const cssHighlights = (globalThis.CSS as unknown as { highlights?: HighlightRegistryLike } | undefined)
      ?.highlights;
    const HighlightClass = (globalThis as unknown as { Highlight?: HighlightCtor }).Highlight;

    const clearHighlights = () => {
      cssHighlights?.delete("bridge-search");
      cssHighlights?.delete("bridge-search-active");
    };

    clearHighlights();

    const root = rootRef.current;
    if (!root || !trimmed) {
      hadSearchRef.current = false;
      onSearchCountChange?.(0);
      return clearHighlights;
    }
    hadSearchRef.current = true;

    const lower = trimmed.toLowerCase();
    const ranges: Range[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (!parent.closest(".messages-scroll")) return NodeFilter.FILTER_REJECT;
        const tag = parent.tagName;
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "BUTTON" || tag === "INPUT") {
          return NodeFilter.FILTER_REJECT;
        }
        return (node.nodeValue || "").toLowerCase().includes(lower)
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_SKIP;
      },
    });

    let cur = walker.nextNode();
    while (cur) {
      const textNode = cur as Text;
      const origLower = (textNode.nodeValue || "").toLowerCase();
      let pos = 0;
      let idx = origLower.indexOf(lower, pos);
      while (idx !== -1) {
        const r = document.createRange();
        r.setStart(textNode, idx);
        r.setEnd(textNode, idx + trimmed.length);
        ranges.push(r);
        pos = idx + trimmed.length;
        idx = origLower.indexOf(lower, pos);
      }
      cur = walker.nextNode();
    }

    onSearchCountChange?.(ranges.length);

    if (ranges.length > 0) {
      const safeIdx = ((activeSearchIndex % ranges.length) + ranges.length) % ranges.length;
      const activeRange = ranges[safeIdx];
      if (cssHighlights && HighlightClass) {
        cssHighlights.set("bridge-search", new HighlightClass(...ranges));
        cssHighlights.set("bridge-search-active", new HighlightClass(activeRange));
      }
      const scroller =
        (activeRange.startContainer.parentElement?.closest(".messages-scroll") as HTMLElement | null) ||
        scrollRef.current;
      const rect = activeRange.getBoundingClientRect();
      if (scroller && rect.height > 0) {
        const scrollerRect = scroller.getBoundingClientRect();
        const delta = rect.top - scrollerRect.top - scrollerRect.height / 2 + rect.height / 2;
        scroller.scrollBy({ top: delta, behavior: "smooth" });
      } else {
        activeRange.startContainer.parentElement?.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }

    return clearHighlights;
  }, [searchQuery, activeSearchIndex, turns, viewMode, onSearchCountChange]);

  // Reset stick-to-bottom when switching threads
  const lastClearIdx = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i].role === "system" && turns[i].prompt === "/clear") return i;
    }
    return -1;
  }, [turns]);
  const lastClearTurnId = lastClearIdx >= 0 ? turns[lastClearIdx].id : null;
  const inboxByHost = useMemo(() => mapInboxHosts(turns), [turns]);
  // For one rendered list: pulled messages whose agent turn is also shown move into that turn; otherwise they stay in place.
  const hoistInbox = (list: TurnRecord[]) => {
    const shown = new Set(list.map((tr) => tr.id));
    const moved = new Set<string>();
    const byHost = new Map<string, TurnRecord[]>();
    for (const [hostId, pulled] of inboxByHost) {
      if (!shown.has(hostId)) continue;
      const visible = pulled.filter((tr) => shown.has(tr.id));
      if (visible.length === 0) continue;
      byHost.set(hostId, visible);
      for (const tr of visible) moved.add(tr.id);
    }
    return { moved, byHost };
  };
  const [showClearedHistory, setShowClearedHistory] = useState(false);
  const [windowState, setWindowState] = useState<{ threadId: string; limit: number }>({
    threadId: thread.id,
    limit: INITIAL_RENDER_TURNS,
  });
  const prependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  // A session opens at its end, so older turns unfolded on an earlier visit are folded again: drawing them all
  // would hold up the first keys typed after the switch.
  if (windowState.threadId !== thread.id) setWindowState({ threadId: thread.id, limit: INITIAL_RENDER_TURNS });
  const activeLimit = windowState.threadId === thread.id ? windowState.limit : INITIAL_RENDER_TURNS;
  const lastTurn = turns[turns.length - 1];
  const lastTurnId = lastTurn?.id ?? "";

  useEffect(() => {
    setShowClearedHistory(false);
  }, [thread.id, lastClearTurnId]);

  const pinToBottom = (withGuard = false) => {
    if (withGuard) pinGuardUntilRef.current = performance.now() + 250;
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      lastScrollMetricsRef.current = {
        top: el.scrollTop,
        height: el.scrollHeight,
        clientHeight: el.clientHeight,
      };
    }
    if (splitPrimaryRef.current) {
      splitPrimaryRef.current.scrollTop = splitPrimaryRef.current.scrollHeight;
    }
    if (splitVerifierRef.current) {
      splitVerifierRef.current.scrollTop = splitVerifierRef.current.scrollHeight;
    }
  };

  useLayoutEffect(() => {
    stickRef.current = true;
    setShowJumpBtn(false);
    prependAnchorRef.current = null;
    pinToBottom(true);
    let raf2: number | null = null;
    const raf1 = requestAnimationFrame(() => {
      if (stickRef.current) pinToBottom(true);
      raf2 = requestAnimationFrame(() => {
        if (stickRef.current) pinToBottom();
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2 !== null) cancelAnimationFrame(raf2);
    };
  }, [thread.id, viewMode, pinRequest]);

  // Keep viewport pinned to bottom before first paint when turns load/update (0 -> N or cached -> fresh snapshot),
  // while preserving scroll anchor when expanding earlier turns upward.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (prependAnchorRef.current && el) {
      const anchor = prependAnchorRef.current;
      prependAnchorRef.current = null;
      el.scrollTop = anchor.scrollTop + (el.scrollHeight - anchor.scrollHeight);
      lastScrollMetricsRef.current = {
        top: el.scrollTop,
        height: el.scrollHeight,
        clientHeight: el.clientHeight,
      };
      return;
    }
    if (stickRef.current) {
      pinToBottom();
    }
  }, [turns.length, lastTurnId, activeLimit, loading]);

  // Keep pinned to bottom as images / syntax blocks / composer / banners change layout after thread switch
  useEffect(() => {
    const inner = innerRef.current;
    const scroller = scrollRef.current;
    if ((!inner && !scroller) || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (prependAnchorRef.current) return;
      if (stickRef.current) {
        pinToBottom();
      }
    });
    if (inner) ro.observe(inner);
    if (scroller) ro.observe(scroller);
    return () => ro.disconnect();
  }, [thread.id, viewMode, loading, turns.length > 0, lastClearTurnId, showClearedHistory]);

  useEffect(() => {
    if (!stickRef.current) return;
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      if (stickRef.current) pinToBottom();
    });
  }, [
    turns.length,
    lastTurnId,
    lastTurn?.response.length,
    lastTurn?.tool_events_json.length,
    lastTurn?.thinking_text?.length,
    Boolean(thread.compacting),
    Boolean(watchdogAlert),
    surfaces.length,
  ]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    };
  }, []);

  const expandOlderTurns = (el?: HTMLDivElement | null) => {
    if (el) {
      prependAnchorRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
    }
    const nextLimit = (windowState.threadId === thread.id ? windowState.limit : INITIAL_RENDER_TURNS) + LOAD_MORE_TURNS;
    setWindowState({
      threadId: thread.id,
      limit: nextLimit,
    });
    if (hasMoreTurns && !loadingMoreTurns && onLoadAllTurns && turns.length <= nextLimit) {
      onLoadAllTurns();
    }
  };

  useEffect(() => {
    if (searchQuery.trim() && hasMoreTurns && !loadingMoreTurns && onLoadAllTurns) {
      onLoadAllTurns();
    }
  }, [searchQuery, hasMoreTurns, loadingMoreTurns, onLoadAllTurns]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    // The transcript never scrolls sideways; undo any horizontal offset iOS applies (focus, selection, scrollIntoView).
    if (el.scrollLeft !== 0) el.scrollLeft = 0;
    const curr: ScrollMetrics = {
      top: el.scrollTop,
      height: el.scrollHeight,
      clientHeight: el.clientHeight,
    };
    const res = evaluateScrollEvent({
      prev: lastScrollMetricsRef.current,
      curr,
      wasSticky: stickRef.current,
      hasPrependAnchor: Boolean(prependAnchorRef.current),
      inPinGuard: performance.now() < pinGuardUntilRef.current,
    });

    if (res.action === "repin") {
      pinToBottom();
      return;
    }

    lastScrollMetricsRef.current = curr;
    stickRef.current = res.nextSticky;
    setShowJumpBtn((prevShow) => (prevShow === res.showJumpBtn ? prevShow : res.showJumpBtn));
    if (
      res.shouldExpandOlder &&
      !searchQuery.trim() &&
      (turns.length > activeLimit || (hasMoreTurns && !loadingMoreTurns))
    ) {
      expandOlderTurns(el);
    }
  };

  const jumpToBottom = () => {
    stickRef.current = true;
    setShowJumpBtn(false);
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  };

  const q = searchQuery.trim().toLowerCase();
  const hiddenPriorCount =
    lastClearIdx >= 0
      ? turns.slice(0, lastClearIdx).filter((t) => t.role !== "system").length
      : 0;
  // Messages read at the same moment get one answer, on the last of them: the parts in between have nothing to show.
  const scopeStart = lastClearIdx >= 0 && !showClearedHistory && !q ? lastClearIdx + 1 : 0;
  const scopedTurns = useMemo(() => turns.slice(scopeStart).filter((t) => !isEmptyPart(t)), [turns, scopeStart]);
  const runningPrimaryIds = scopedTurns.filter((t) => t.role === "primary" && t.status === "running").map((t) => t.id);

  const { surfacesByTurn, orphanSurfaces } = useMemo(() => {
    const byTurn = new Map<string, SurfaceBlockRecord[]>();
    const visibleTurnIds = new Set(
      scopedTurns
        .filter((t) => {
          if (t.role === "user" || t.role === "system") return false;
          if (viewMode === "all" || viewMode === "split") return true;
          return t.role === viewMode;
        })
        .map((t) => t.id)
    );
    const orphans: SurfaceBlockRecord[] = [];
    for (const surface of surfaces) {
      if (surface.status !== "active") continue;
      if (surface.turn_id && visibleTurnIds.has(surface.turn_id)) {
        const list = byTurn.get(surface.turn_id);
        if (list) list.push(surface);
        else byTurn.set(surface.turn_id, [surface]);
      } else {
        orphans.push(surface);
      }
    }
    return { surfacesByTurn: byTurn, orphanSurfaces: orphans };
  }, [surfaces, scopedTurns, viewMode]);

  const handoffByToTurn = useMemo(() => {
    const map = new Map<string, HandoffRecord>();
    for (const h of handoffs) map.set(h.to_turn_id, h);
    return map;
  }, [handoffs]);

  if (viewMode === "split" && thread.mode === "pair") {
    const primaryTurns = scopedTurns.filter((t) => t.role === "user" || t.role === "primary");
    const verifierTurns = scopedTurns.filter((t) => t.role === "verifier");
    const primaryHoist = hoistInbox(primaryTurns);
    const pName = providerName(thread.primary_provider);
    const vName = providerName(thread.verifier_provider);

    return (
      <PreviewLinkContext.Provider value={linkCtx}>
      <SessionNavContext.Provider value={sessionNav}>
        <div className="split-grid" ref={rootRef}>
        <div className="split-pane">
          <div className="split-pane-header">
            <span className={`speaker-label ${thread.primary_provider}`}>
              {pName} ({t("주 에이전트", "Primary")}, {thread.primary_model})
            </span>
            <span className="topbar-meta">{thread.primary_sid ? t("세션 유지 중", "Active session") : t("대기", "Idle")}</span>
          </div>
          <div key={`${thread.id}:primary`} className="messages-scroll" ref={splitPrimaryRef}>
            {primaryTurns.length === 0 ? (
              <div className="empty-state">{t("주 에이전트 대화가 아직 없습니다.", "No primary agent messages yet.")}</div>
            ) : (
              primaryTurns.map((turn) =>
                primaryHoist.moved.has(turn.id) ? null : turn.role === "user" ? (
                  <div key={turn.id} className="user-row">
                    {onRewind && (
                      <button
                        type="button"
                        className="user-rewind-btn"
                        title={t("이 시점으로 되돌리고 수정하기", "Rewind to this point and edit")}
                        onClick={() => onRewind(turn.id)}
                      >
                        <RotateCcw size={12} />
                        <span>{t("되돌리기", "Rewind")}</span>
                      </button>
                    )}
                    <UserMessageBubble turn={turn} onOpenFile={onPreviewFile} />
                  </div>
                ) : (
                  <AssistantTurnBlock
                    key={turn.id}
                    turn={turn}
                    thread={thread}
                    handoff={handoffByToTurn.get(turn.id)}
                    running={running}
                    highlighted={Boolean(q && turn.response.toLowerCase().includes(q))}
                    onHandoff={onHandoff}
                    onRetry={onRetry}
                    inboxTurns={primaryHoist.byHost.get(turn.id)}
                    unread={runningPrimaryIds.indexOf(turn.id) > 0}
                    onOpenFile={onPreviewFile}
                  />
                )
              )
            )}
          </div>
        </div>

        <div className="split-pane">
          <div className="split-pane-header">
            <span className={`speaker-label ${thread.verifier_provider}`}>
              {vName} ({t("검증 에이전트", "Verifier")}, {thread.verifier_model})
            </span>
            <span className="topbar-meta">{thread.verifier_sid ? t("세션 유지 중", "Active session") : t("대기", "Idle")}</span>
          </div>
          <div key={`${thread.id}:verifier`} className="messages-scroll" ref={splitVerifierRef}>
            {verifierTurns.length === 0 ? (
              <div className="empty-state">
                {t(
                  "검증 기록이 아직 없습니다. 코드 변경 시 자동 검증되거나 왼쪽 응답에서 검증 보내기를 누르세요.",
                  "No verification turns yet. Code changes auto-verify, or click Send to verify on a primary response."
                )}
              </div>
            ) : (
              verifierTurns.map((turn) => (
                <AssistantTurnBlock
                  key={turn.id}
                  turn={turn}
                  thread={thread}
                  handoff={handoffByToTurn.get(turn.id)}
                  running={running}
                  highlighted={Boolean(q && turn.response.toLowerCase().includes(q))}
                  onHandoff={onHandoff}
                  onRetry={onRetry}
                />
              ))
            )}
          </div>
        </div>
      </div>
            </SessionNavContext.Provider>
    </PreviewLinkContext.Provider>
    );
  }

  const visibleTurns = scopedTurns.filter((t) => {
    if (viewMode === "all") return true;
    if (t.role === "system") return true;
    if (t.role === "user") return viewMode === "primary";
    return t.role === viewMode;
  });
  const hiddenWindowCount = !q && visibleTurns.length > activeLimit ? visibleTurns.length - activeLimit : 0;
  const serverHiddenCount = !q && hasMoreTurns ? Math.max(1, (totalTurns ?? turns.length) - turns.length) : 0;
  const totalHiddenCount = hiddenWindowCount + serverHiddenCount;
  const renderedTurns = hiddenWindowCount > 0 ? visibleTurns.slice(hiddenWindowCount) : visibleTurns;
  const expiredTurn = lastExpired(turns);
  // Once: a second click would ask twice, before the message is in the conversation.
  const expiredLast = expiredTurn === askedAgain ? null : expiredTurn;
  const visibleHoist = hoistInbox(renderedTurns);

  if (visibleTurns.length === 0) {
    if (loading) {
      return <div className="messages-scroll" ref={scrollRef} aria-busy="true" />;
    }
    return (
      <div className="messages-scroll">
        <div className="empty-state">
          <h2>
            {lastClearIdx >= 0
              ? t("세션 문맥을 초기화했습니다", "Session context cleared")
              : thread.bot_id
                ? thread.title
                : thread.mode === "pair"
                  ? t(
                    `${providerName(thread.primary_provider)} 구현, ${providerName(thread.verifier_provider)} 검증 페어 세션`,
                    `Pair session: ${providerName(thread.primary_provider)} primary, ${providerName(thread.verifier_provider)} verifier`
                  )
                : t(
                    `${providerName(thread.primary_provider)} 단독 세션`,
                    `${providerName(thread.primary_provider)} single session`
                  )}
          </h2>
          <div>
            {lastClearIdx >= 0
              ? t("다음 메시지부터 깨끗한 새 대화로 시작합니다.", "The next message will start a fresh conversation.")
              : thread.bot_id
                ? t("맡길 일을 적어 주세요.", "Write what you want done.")
                : thread.mode === "pair"
                ? t(
                    "코드 변경 시에만 자동 교차 검증이 돌며, 단순 질문도 응답 하단 버튼으로 1클릭 검증을 보낼 수 있습니다.",
                    "Auto cross-verification runs only on code changes, and you can also send any response to verify in one click."
                  )
                : t(
                    "하단 모델 버튼에서 Claude, Neon, Codex와 추론 강도(Effort)를 언제든 바꿀 수 있습니다.",
                    "You can switch between Claude, Neon, Codex, and reasoning effort anytime from the bottom model selector."
                  )}
          </div>
          {lastClearIdx >= 0 && hiddenPriorCount > 0 && (
            <button
              type="button"
              className="action-link"
              style={{ marginTop: 14 }}
              onClick={() => setShowClearedHistory(true)}
            >
              {t(
                `초기화 이전 대화 보기 (${hiddenPriorCount}턴)`,
                `Show messages before clear (${hiddenPriorCount} ${hiddenPriorCount === 1 ? "turn" : "turns"})`
              )}
            </button>
          )}
        </div>
      </div>
    );
  }

  let prevAgentProvider: Provider | null = null;

  const handleMessagesTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (window.innerWidth > 768 || e.touches.length !== 1) return;
    touchDismissRef.current = { y: e.touches[0].clientY, dismissed: false };
  };

  // Scrolling keeps the keyboard open; a plain tap on the message area closes it.
  const handleMessagesTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    const t = touchDismissRef.current;
    if (!t || t.dismissed || e.touches.length !== 1) return;
    if (Math.abs(e.touches[0].clientY - t.y) > 10) t.dismissed = true;
  };

  const handleMessagesTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    const t = touchDismissRef.current;
    touchDismissRef.current = null;
    if (!t || t.dismissed || e.type === "touchcancel") return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("a, button, input, textarea, select, summary, [role='button'], img")) return;
    if (window.getSelection()?.toString()) return;
    const activeEl = document.activeElement as HTMLElement | null;
    if (activeEl && (activeEl.tagName === "TEXTAREA" || activeEl.tagName === "INPUT")) {
      activeEl.blur();
    }
  };

  return (
    <PreviewLinkContext.Provider value={linkCtx}>
      <SessionNavContext.Provider value={sessionNav}>
      <div className="messages-wrap" ref={rootRef}>
      <div
        key={thread.id}
        className="messages-scroll"
        ref={scrollRef}
        onScroll={handleScroll}
        onTouchStart={handleMessagesTouchStart}
        onTouchMove={handleMessagesTouchMove}
        onTouchEnd={handleMessagesTouchEnd}
        onTouchCancel={handleMessagesTouchEnd}
      >
        <div className="messages-inner" ref={innerRef}>
        {totalHiddenCount > 0 && !q && (
          <div style={{ display: "flex", justifyContent: "center", marginBottom: 10 }}>
            <button
              type="button"
              className="action-link"
              disabled={loadingMoreTurns}
              onClick={() => expandOlderTurns(scrollRef.current)}
            >
              {loadingMoreTurns
                ? t("이전 대화 불러오는 중...", "Loading earlier messages...")
                : t(
                    `이전 대화 ${totalHiddenCount}개 더 보기`,
                    `Show ${totalHiddenCount} earlier ${totalHiddenCount === 1 ? "message" : "messages"}`
                  )}
            </button>
          </div>
        )}
        {lastClearIdx >= 0 && hiddenPriorCount > 0 && !q && hiddenWindowCount === 0 && (
          <div style={{ display: "flex", justifyContent: "center", marginBottom: 10 }}>
            <button
              type="button"
              className="action-link"
              onClick={() => setShowClearedHistory((v) => !v)}
            >
              {showClearedHistory
                ? t("초기화 이전 대화 숨기기", "Hide messages before clear")
                : t(
                    `초기화 이전 대화 보기 (${hiddenPriorCount}턴)`,
                    `Show messages before clear (${hiddenPriorCount} ${hiddenPriorCount === 1 ? "turn" : "turns"})`
                  )}
            </button>
          </div>
        )}
        {renderedTurns.map((turn) => {
          if (visibleHoist.moved.has(turn.id)) return null;
          const isHit = Boolean(
            q &&
              (turn.prompt.toLowerCase().includes(q) || turn.response.toLowerCase().includes(q))
          );

          if (turn.role === "system") {
            prevAgentProvider = null;
            const isCompactDone = turn.prompt === "/compact";
            return (
              <div
                key={turn.id}
                className={`clear-divider${["/cwd", "/expired", "/schedule"].includes(turn.prompt) ? " is-note" : ""}`}
                role="separator"
              >
                <span title={isCompactDone ? turn.response : undefined}>
                  {isCompactDone
                    ? compactNote(turn.response, lang)
                    : turn.response || t("세션 문맥을 초기화했습니다.", "Session context cleared.")}
                  {onAskAgain && turn.id === expiredLast && (
                    <button type="button" className="ask-again" onClick={() => {
                      setAskedAgain(turn.id);
                      void onAskAgain(askAgainText(turn.response)).then((sent) => { if (!sent) setAskedAgain(null); });
                    }}>
                      {t("다시 묻게 하기", "Have it ask again")}
                    </button>
                  )}
                </span>
              </div>
            );
          }

          if (turn.role === "user" && turn.source_kind === "resume") {
            prevAgentProvider = null;
            return (
              <div key={turn.id} className="clear-divider" role="separator">
                <span>{t("끊긴 작업을 이어 합니다", "Going on with the work that was cut off")}</span>
              </div>
            );
          }

          if (turn.role === "user") {
            prevAgentProvider = null;
            return (
              <div key={turn.id} className={`user-row ${isHit ? "search-hit" : ""}`}>
                {onRewind && (
                  <button
                    type="button"
                    className="user-rewind-btn"
                    title={t("이 시점으로 되돌리고 수정하기", "Rewind to this point and edit")}
                    onClick={() => onRewind(turn.id)}
                  >
                    <RotateCcw size={12} />
                    <span>{t("되돌리기", "Rewind")}</span>
                  </button>
                )}
                <UserMessageBubble turn={turn} onOpenFile={onPreviewFile} />
              </div>
            );
          }

          const showRelay =
            viewMode === "all" &&
            prevAgentProvider !== null &&
            turn.provider !== null &&
            prevAgentProvider !== turn.provider;
          const fromName = prevAgentProvider ? providerName(prevAgentProvider) : "";
          const toName = providerName(turn.provider);
          prevAgentProvider = turn.provider;

          return (
            <React.Fragment key={turn.id}>
              {showRelay && (
                <div className="relay-divider">
                  <span className="relay-line" />
                  <span className="relay-label">
                    {fromName} -&gt; {toName}
                    {turn.role === "verifier" ? t(" (교차 검증)", " (Cross-verify)") : t(" (피드백 반영)", " (Apply feedback)")}
                  </span>
                  <span className="relay-line" />
                </div>
              )}
              <AssistantTurnBlock
                turn={turn}
                thread={thread}
                handoff={handoffByToTurn.get(turn.id)}
                running={running}
                highlighted={isHit}
                onHandoff={onHandoff}
                onRetry={onRetry}
                inboxTurns={visibleHoist.byHost.get(turn.id)}
                unread={runningPrimaryIds.indexOf(turn.id) > 0}
                onOpenFile={onPreviewFile}
              />
              {onSurfaceAction &&
                (surfacesByTurn.get(turn.id) ?? []).map((surface) => (
                  <SurfaceBlock
                    key={surface.surface_id}
                    surface={surface}
                    onAction={onSurfaceAction}
                    onOpenFile={onPreviewFile}
                  />
                ))}
            </React.Fragment>
          );
        })}
        {thread.compacting && <CompactingLine info={thread.compacting} />}
        <CutLine threadId={thread.id} running={running} />
        {running && watchdogAlert && (
          <div className="watchdog-alert-card" role="alert">
            <div className="watchdog-alert-head">
              <span className="watchdog-alert-title">
                <AlertTriangle size={14} />
                <span>{watchdogAlert.title}</span>
              </span>
              {onDismissWatchdog && (
                <button
                  type="button"
                  className="watchdog-alert-close"
                  title={t("무시", "Dismiss")}
                  aria-label={t("무시", "Dismiss")}
                  onClick={onDismissWatchdog}
                >
                  <X size={12} />
                </button>
              )}
            </div>
            <div className="watchdog-alert-detail">{watchdogAlert.detail}</div>
            <div className="watchdog-alert-actions">
              {onSteerWatchdog && (
                <button
                  type="button"
                  className="primary-btn"
                  onClick={() => onSteerWatchdog(watchdogAlert.suggestedSteer)}
                >
                  <span>{t("방향 전환 보내기", "Send steering guidance")}</span>
                </button>
              )}
              {onAbortWatchdog && (
                <button type="button" className="perm-deny-btn" onClick={onAbortWatchdog}>
                  <span>{t("작업 중단", "Stop run")}</span>
                </button>
              )}
            </div>
          </div>
        )}
        {onSurfaceAction &&
          orphanSurfaces.map((surface) => (
            <SurfaceBlock
              key={surface.surface_id}
              surface={surface}
              onAction={onSurfaceAction}
              onOpenFile={onPreviewFile}
            />
          ))}
        <div ref={endRef} />
        </div>
      </div>

      <button
        type="button"
        className={`scroll-bottom-btn ${showJumpBtn ? "is-visible" : ""}`}
        onClick={jumpToBottom}
        title={t("최신 메시지로 이동", "Jump to latest message")}
        aria-hidden={!showJumpBtn}
        tabIndex={showJumpBtn ? 0 : -1}
      >
        <ArrowDown size={13} />
        <span>{t("최신으로", "Latest")}</span>
      </button>
      </div>
          </SessionNavContext.Provider>
    </PreviewLinkContext.Provider>
  );
});
