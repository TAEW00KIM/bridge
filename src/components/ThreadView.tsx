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
  QueuedMessage,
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
import { Elapsed, HeldWords, PairHead } from "./PairParts";
import type { InlineArtifactPayload } from "./DocumentPreview";
import { openFileContextMenu, runFileAction } from "./FileContextMenu";
import { ImageLightbox } from "./ImageLightbox";
import { parseInlineCodePath, parseInlineCodeUrl } from "../utils/inlineLink";
import { MARKDOWN_PLUGINS } from "../utils/markdownPlugins";
import { advanceStreamBlocks, blockTexts, type StreamBlocks } from "../utils/streamBlocks";
import { tr, useI18n, type Lang } from "../i18n";
import { askAgainText, lastExpired } from "../utils/askAgain";
import { parseChildReport, type ChildReportDisplayStatus, type ParsedChildReport } from "../utils/childReport";
import { mapInboxHosts } from "../utils/inboxHosts";
import { CLOSE_MARK, OPEN_MARK, pairRows, type PairRow } from "../utils/pairRows";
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
  /** The main agent works. */
  running: boolean;
  /** The second agent of a pair works. */
  partnerRunning: boolean;
  /** What waits for the second agent of a pair. */
  held: QueuedMessage[];
  onCancelHeld: (id: string) => void;
  onSendHeld: (id: string) => void;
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
  threadId?: string;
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
  // Drop the oldest entry, not all of them: a conversation with more turns than the limit would empty and refill the
  // whole cache on every render.
  if (usageParseCache.size >= 4000) usageParseCache.delete(usageParseCache.keys().next().value as string);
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
/** True inside the piece of a streaming answer that is still being written. */
const OpenBlockContext = React.createContext<boolean>(false);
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
  const { threadId, projectCwd, onPreviewFile } = React.useContext(PreviewLinkContext);
  const resolved = resolveLocalFilePath(file.path, projectCwd);
  return (
    <InsideAnchorContext.Provider value={true}>
      <a
        href={href}
        className={className}
        title={`${file.path} (${t("클릭: 사이드바 미리보기, 우클릭: 파일 메뉴", "Click: sidebar preview, Right-click: file menu")})`}
        onContextMenu={(e) =>
          openFileContextMenu(e, {
            absPath: resolved, threadId,
            relPath: file.path !== resolved ? file.path : undefined,
            onPreview: onPreviewFile ? () => onPreviewFile(resolved, file.lineHint) : undefined,
          })
        }
        onClick={(e) => {
          e.preventDefault();
          if ((e.metaKey || e.ctrlKey) && window.bridgeDesktop?.openPath) {
            runFileAction(e, "reveal", { absPath: resolved, threadId });
            return;
          }
          if (onPreviewFile) {
            onPreviewFile(resolved, file.lineHint);
          } else if (window.bridgeDesktop?.openPath) {
            runFileAction(e, "reveal", { absPath: resolved, threadId });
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
  const { threadId, projectCwd, onPreviewFile } = React.useContext(PreviewLinkContext);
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
          absPath: resolved, threadId,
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
  const { threadId, projectCwd, onPreviewFile } = React.useContext(PreviewLinkContext);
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
              absPath: img.absPath, threadId,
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
  const { threadId, projectCwd, onPreviewFile } = React.useContext(PreviewLinkContext);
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
              absPath: item.absPath, threadId,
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

const LIVE_HIGHLIGHT_MAX = 4000;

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
  // A long block that is still being written is coloured once it is finished, not again with every line.
  const waitsForEnd = React.useContext(OpenBlockContext) && codeText.length > LIVE_HIGHLIGHT_MAX;
  const highlightedHtml = useMemo(() => {
    if (!codeText || waitsForEnd) return null;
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
  }, [codeText, lang, isStreamingTurn, waitsForEnd]);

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
  counted = false,
}: {
  tools: ToolEventItem[];
  isRunning: boolean;
  createdAt: string;
  /** Only how many, also while it runs: what it does and since when stands elsewhere. */
  counted?: boolean;
}) {
  const { t, lang } = useI18n();
  const [open, setOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!isRunning || counted) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isRunning, counted]);

  const startTs = Date.parse(createdAt) || nowMs;
  const elapsedSec = Math.max(0, Math.floor((nowMs - startTs) / 1000));

  if (isRunning && !counted) {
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

const MarkdownPiece = React.memo(function MarkdownPiece({ text, open = false }: { text: string; open?: boolean }) {
  return (
    <OpenBlockContext.Provider value={open}>
      <ReactMarkdown remarkPlugins={MARKDOWN_PLUGINS} urlTransform={customUrlTransform} components={MARKDOWN_COMPONENTS}>
        {text}
      </ReactMarkdown>
    </OpenBlockContext.Provider>
  );
});

/**
 * An answer that is being written, drawn block by block: only the last block is parsed again when text arrives
 * (src/utils/streamBlocks.ts). The blocks stay as they are when the answer ends, so nothing is drawn anew at that moment.
 */
function StreamedMarkdown({ text, running }: { text: string; running: boolean }) {
  const blocksRef = useRef<StreamBlocks | null>(null);
  const blocks = (blocksRef.current = advanceStreamBlocks(blocksRef.current, text));
  const pieces = useMemo(() => blockTexts(blocks), [blocks]);
  const last = pieces.length - 1;
  return (
    <>
      {pieces.map((piece, i) => (
        <React.Fragment key={blocks.starts[i]}>
          {/* The line break the whole text has between two blocks, so that the page is the same to the letter. */}
          {i > 0 ? "\n" : null}
          <MarkdownPiece text={piece} open={running && i === last} />
        </React.Fragment>
      ))}
    </>
  );
}

const AssistantTurnBlock = React.memo(function AssistantTurnBlock({
  turn,
  thread,
  handoff,
  running,
  partnerRunning,
  highlighted,
  onHandoff,
  onRetry,
  inboxTurns,
  unread = false,
  onOpenFile,
  column,
  from = 0,
  to,
  last = true,
  named = false,
  waits = false,
}: {
  turn: TurnRecord;
  thread: ThreadRecord;
  handoff?: HandoffRecord;
  running: boolean;
  partnerRunning: boolean;
  highlighted?: boolean;
  onHandoff: (fromTurnId: string, target: "primary" | "verifier") => void;
  onRetry: (turnId: string) => void;
  /** Messages this turn pulled with bridge_check_inbox, drawn inside the turn above its answer. */
  inboxTurns?: TurnRecord[];
  /** An earlier turn is still running: the message above this one was sent but not read yet. */
  unread?: boolean;
  onOpenFile?: (filePath: string) => void;
  /** In one of the two columns of a pair. */
  column?: "left" | "right";
  /** Only this part of the answer. The work, what came of it and the buttons stand with the `last` part. */
  from?: number;
  to?: number;
  last?: boolean;
  /** In one column: say who speaks, after the other one did. */
  named?: boolean;
  /** It waits for the second agent's answer: only the work so far, without a sign that it writes. */
  waits?: boolean;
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

  const isThisTurnRunning = turn.status === "running" && last;
  const text = from > 0 || to !== undefined ? turn.response.slice(from, to) : turn.response;
  const runningTool = tools.findLast((tool) => tool.status === "running");
  const hasRunningTool = Boolean(runningTool);
  // An answer that was already finished when it came on screen is parsed once, in one piece.
  const streamedRef = useRef(isThisTurnRunning);
  if (isThisTurnRunning) streamedRef.current = true;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(turn.response || "");
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      // ignore
    }
  };

  const outcome = (
    <>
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
    </>
  );
  const thinking = last && turn.thinking_text && (
    <ThinkingBlock text={turn.thinking_text} isRunning={isThisTurnRunning && !turn.response} />
  );

  return (
    <div className={`assistant-block ${column === "right" ? "pair-answer" : ""} ${highlighted ? "search-hit" : ""}`}>
      {column === "right" ? (
        <div className="assistant-head">
          <span className="pair-name">{providerName(turn.provider)}</span>
          {outcome}
          {isThisTurnRunning ? (
            <span className="only-narrow">
              {t("답하는 중", "Answering")} <Elapsed since={turn.created_at} format={(sec) => formatDuration(sec, lang)} />
            </span>
          ) : (
            durationSec && <span>{durationSec}</span>
          )}
          <ToolGroup tools={tools} isRunning={isThisTurnRunning} createdAt={turn.created_at} counted />
          {thinking}
        </div>
      ) : (
        <>
          <div className="assistant-head">
            {column ? (
              named && <span className="pair-name only-narrow">{providerName(turn.provider)}</span>
            ) : (
              (thread.mode === "pair" || turn.role === "verifier") && <span className={`speaker-label ${speaker.cls}`}>{speaker.label}</span>
            )}
            {!column && turn.round > 0 && <span>{t(`라운드 ${turn.round}`, `Round ${turn.round}`)}</span>}
            {last && outcome}
          </div>
          {last && (
            <div className="turn-work">
              {!unread && <ToolGroup tools={tools} isRunning={isThisTurnRunning} createdAt={turn.created_at} counted={waits} />}
              {thinking}
            </div>
          )}
        </>
      )}

      {last && <SessionLinkLines turnId={turn.id} />}

      {last && inboxTurns && inboxTurns.length > 0 && (
        <div className="turn-inbox">
          {inboxTurns.map((inboxTurn) => (
            <div key={inboxTurn.id} className="user-row">
              <UserMessageBubble turn={inboxTurn} onOpenFile={onOpenFile} />
            </div>
          ))}
        </div>
      )}

      <div className="md-body">
        {text ? (
          <TurnStreamingContext.Provider value={isThisTurnRunning}>
            {streamedRef.current ? (
              <StreamedMarkdown text={text} running={isThisTurnRunning} />
            ) : (
              <MarkdownPiece text={text} />
            )}
          </TurnStreamingContext.Provider>
        ) : isThisTurnRunning && column === "right" ? (
          <span className="streaming-status">
            <span className="streaming-spinner" aria-hidden="true" />
            <span>{runningTool?.summary ?? t("지금까지의 대화를 읽고 있습니다", "Reading the conversation so far")}</span>
          </span>
        ) : isThisTurnRunning && !hasRunningTool && !waits ? (
          <span className="streaming-status">
            {!unread && <span className="streaming-spinner" aria-hidden="true" />}
            <span>
              {unread
                ? t("지금 단계가 끝나면 읽습니다", "Reads this when the current step ends")
                : t("응답 정리 중", "Composing response")}
            </span>
          </span>
        ) : null}
        {isThisTurnRunning && text && (
          <div className="streaming-tail">
            <span className="streaming-spinner" aria-hidden="true" />
          </div>
        )}
      </div>

      {last && !isThisTurnRunning && turn.response && <InlineImageGallery response={turn.response} />}
      {last && !isThisTurnRunning && turn.response && <InlineArtifactCards response={turn.response} />}

      {last && !isThisTurnRunning && (
        <div className="turn-actions">
          {/* The main agent has the answer to its own question already. */}
          {thread.mode === "pair" && turn.status === "done" && !(turn.role === "verifier" && turn.asked_by) && (
            <button
              type="button"
              className="action-link"
              disabled={running || partnerRunning}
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
              disabled={turn.role === "verifier" ? partnerRunning : running}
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
          <span className={`turn-meta ${column === "right" ? "only-wide" : ""}`}>{[(thread.mode === "pair" || turn.role === "verifier") && !column ? "" : speaker.label, column === "right" ? "" : durationSec, tokSummary].filter(Boolean).join(", ")}</span>
        </div>
      )}
    </div>
  );
}, (prev, next) => {
  return (
    prev.turn === next.turn &&
    prev.running === next.running &&
    prev.partnerRunning === next.partnerRunning &&
    prev.column === next.column &&
    prev.from === next.from &&
    prev.to === next.to &&
    prev.last === next.last &&
    prev.named === next.named &&
    prev.waits === next.waits &&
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

/** Longer than this and it is folded: it stays in sight beside a long answer, and has to leave room. */
const LONG_QUESTION = 420;

/** What the main agent handed to the second one, left of the answer. */
const PairQuestion = React.memo(function PairQuestion({ review, name, text, waiting }: { review: boolean; name: string; text: string; waiting: boolean }) {
  const { t } = useI18n();
  const long = text.length > LONG_QUESTION;
  const [open, setOpen] = useState(false);
  return (
    <div className={`l ${open ? "" : "stays"}`}>
      <div className="pair-line">
        <span>{review ? t(`${name}에게 검토 맡김`, `${name} reviews`) : t(`${name}에게 물음`, `Asked ${name}`)}</span>
      </div>
      {!review && (
        <div className={`md-body pair-question ${long && !open ? "is-folded" : ""}`}>
          <MarkdownPiece text={text} />
        </div>
      )}
      {!review && long && (
        <button type="button" className="pair-link" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? t("접기", "Show less") : t("물음 모두 보기", "Show the whole question")}
        </button>
      )}
      {waiting && <div className="only-wide pair-waits">{t(`${name}의 답을 기다립니다`, `Waits for ${name}`)}</div>}
    </div>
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
  running,
  partnerRunning,
  held,
  onCancelHeld,
  onSendHeld,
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
    () => ({ threadId: thread.id, projectCwd, onPreviewFile, onPreviewUrl, onPreviewArtifact }),
    [thread.id, projectCwd, onPreviewFile, onPreviewUrl, onPreviewArtifact]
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
  }, [searchQuery, activeSearchIndex, turns, onSearchCountChange]);

  // Reset stick-to-bottom when switching threads
  const lastClearIdx = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i].role === "system" && turns[i].prompt === "/clear") return i;
    }
    return -1;
  }, [turns]);
  const lastClearTurnId = lastClearIdx >= 0 ? turns[lastClearIdx].id : null;
  const inboxByHost = useMemo(() => mapInboxHosts(turns), [turns]);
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
  }, [thread.id, pinRequest]);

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
    held.length,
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
    if (hasMoreTurns && !loadingMoreTurns && onLoadAllTurns && rows.length <= nextLimit) {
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
      (windowed || (hasMoreTurns && !loadingMoreTurns))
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
        .filter((t) => t.role !== "user" && t.role !== "system")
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
  }, [surfaces, scopedTurns]);

  const handoffByToTurn = useMemo(() => {
    const map = new Map<string, HandoffRecord>();
    for (const h of handoffs) map.set(h.to_turn_id, h);
    return map;
  }, [handoffs]);

  const { rows, pulledByHost } = useMemo(() => {
    // Pulled messages whose agent turn is also shown move into that turn; otherwise they stay in place.
    const shown = new Set(scopedTurns.map((tr) => tr.id));
    const moved = new Set<string>();
    const byHost = new Map<string, TurnRecord[]>();
    for (const [hostId, pulled] of inboxByHost) {
      const visible = shown.has(hostId) ? pulled.filter((tr) => shown.has(tr.id)) : [];
      if (visible.length === 0) continue;
      byHost.set(hostId, visible);
      for (const tr of visible) moved.add(tr.id);
    }
    return { rows: pairRows(scopedTurns.filter((tr) => !moved.has(tr.id)), thread.mode), pulledByHost: byHost };
  }, [scopedTurns, inboxByHost, thread.mode]);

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
  }, [thread.id, loading, rows.length > 0, lastClearTurnId, showClearedHistory]);

  const windowed = !q && rows.length > activeLimit;
  const renderedRows = windowed ? rows.slice(rows.length - activeLimit) : rows;
  const turnsOf = (row: PairRow): TurnRecord[] =>
    row.kind === "talk" ? [...(row.left ? [row.left.turn] : []), ...row.right] : row.kind === "ask" || row.kind === "review" ? [row.answer] : [row.turn];
  const hiddenWindowCount = (() => {
    if (!windowed) return 0;
    const drawn = new Set(renderedRows.flatMap(turnsOf).map((tr) => tr.id));
    return new Set(rows.slice(0, rows.length - activeLimit).flatMap(turnsOf).map((tr) => tr.id).filter((id) => !drawn.has(id))).size;
  })();
  const serverHiddenCount = !q && hasMoreTurns ? Math.max(1, (totalTurns ?? turns.length) - turns.length) : 0;
  const totalHiddenCount = hiddenWindowCount + serverHiddenCount;
  const expiredTurn = lastExpired(turns);
  // Once: a second click would ask twice, before the message is in the conversation.
  const expiredLast = expiredTurn === askedAgain ? null : expiredTurn;

  const mainName = providerName(thread.primary_provider);
  const partnerName = providerName(thread.verifier_provider);
  const isPair = thread.mode === "pair";
  const elapsed = useMemo(() => (sec: number) => formatDuration(sec, lang), [lang]);
  const answering = isPair ? scopedTurns.findLast((tr) => tr.role === "verifier" && tr.status === "running") : undefined;
  const pairHead = (now: boolean) => (
    <PairHead
      left={mainName}
      right={partnerName}
      main={!now || !running ? "idle" : answering && (answering.asked_by || answering.round > 0) ? "waits" : "works"}
      reading={!answering?.response}
      since={now && partnerRunning ? (answering?.created_at ?? null) : null}
      format={elapsed}
    />
  );
  const pairHints = (
    <div className="pair-row pair-hints">
      <div className="l">
        <span>{t(`${mainName}에게 한 말과 답이 여기에 놓입니다`, `What you say to ${mainName} and its answers`)}</span>
      </div>
      <div className="r">
        <span>{t(`${partnerName}${partnerName === "Neon" ? "이" : "가"} 받은 물음과 답이 여기에 놓입니다`, `What ${partnerName} is asked and its answers`)}</span>
      </div>
    </div>
  );
  const heldWords = isPair && held.length > 0 && (
    <HeldWords items={held} name={partnerName} answering={partnerRunning} onCancel={onCancelHeld} onSend={onSendHeld} />
  );

  if (rows.length === 0 && isPair && !loading && lastClearIdx < 0 && !thread.bot_id) {
    return (
      <div className="messages-wrap">
        <div className="messages-scroll" ref={scrollRef}>
          <div className="messages-inner ends-beside" ref={innerRef}>
            <div className="pair-body is-now">
              <div className="pair-rows">
                {pairHead(true)}
                {heldWords || pairHints}
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (rows.length === 0) {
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

  const isHit = (turn: TurnRecord) => Boolean(q && (turn.prompt.toLowerCase().includes(q) || turn.response.toLowerCase().includes(q)));
  const answerBlock = (turn: TurnRecord, more?: { column: "left" | "right"; from?: number; to?: number; last?: boolean; named?: boolean; waits?: boolean }) => (
    <>
      <AssistantTurnBlock
        turn={turn}
        thread={thread}
        handoff={handoffByToTurn.get(turn.id)}
        running={running}
        partnerRunning={partnerRunning}
        highlighted={isHit(turn)}
        onHandoff={onHandoff}
        onRetry={onRetry}
        inboxTurns={pulledByHost.get(turn.id)}
        unread={runningPrimaryIds.indexOf(turn.id) > 0}
        onOpenFile={onPreviewFile}
        {...more}
      />
      {onSurfaceAction &&
        more?.last !== false &&
        (surfacesByTurn.get(turn.id) ?? []).map((surface) => (
          <SurfaceBlock key={surface.surface_id} surface={surface} onAction={onSurfaceAction} onOpenFile={onPreviewFile} />
        ))}
    </>
  );
  const speaking: { provider: Provider | null } = { provider: null };
  /** A turn over the whole width. */
  const wideTurn = (turn: TurnRecord) => {
    if (turn.role === "system") {
      speaking.provider = null;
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
              : turn.prompt === OPEN_MARK && lang === "en"
              ? `Together with ${partnerName} from here`
              : turn.prompt === CLOSE_MARK && lang === "en"
              ? `${partnerName} closed`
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
      speaking.provider = null;
      return (
        <div key={turn.id} className="clear-divider" role="separator">
          <span>{t("끊긴 작업을 이어 합니다", "Going on with the work that was cut off")}</span>
        </div>
      );
    }

    if (turn.role === "user") {
      speaking.provider = null;
      return (
        <div key={turn.id} className={`user-row ${isHit(turn) ? "search-hit" : ""}`}>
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

    const showRelay = speaking.provider !== null && turn.provider !== null && speaking.provider !== turn.provider;
    const fromName = speaking.provider ? providerName(speaking.provider) : "";
    const toName = providerName(turn.provider);
    speaking.provider = turn.provider;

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
        {answerBlock(turn)}
      </React.Fragment>
    );
  };
  /** Words to the second agent and its answer: in its column. `toPartner`: in one column it has to be said whom they were for. */
  const rightTurn = (turn: TurnRecord) =>
    turn.role === "user" ? (
      <React.Fragment key={turn.id}>
        <span className="only-narrow pair-to">{t(`${partnerName}에게`, `To ${partnerName}`)}</span>
        <div className={`user-row ${isHit(turn) ? "search-hit" : ""}`}>
          <UserMessageBubble turn={turn} onOpenFile={onPreviewFile} />
        </div>
      </React.Fragment>
    ) : (
      <React.Fragment key={turn.id}>{answerBlock(turn, { column: "right" })}</React.Fragment>
    );
  /** Besides asking the second agent. */
  const hasWork = (turn: TurnRecord) =>
    Boolean(turn.thinking_text || pulledByHost.has(turn.id) || surfacesByTurn.has(turn.id) || sessionNav.linksByTurn.has(turn.id)) ||
    parseTools(turn.tool_events_json).some((tool) => !/bridge_(?:ask|open)_neon$/.test(tool.name));
  const besideRow = (row: PairRow, afterPartner: boolean) => {
    if (row.kind === "wide" || row.kind === "mark") return <div key={row.key} className="pair-across">{wideTurn(row.turn)}</div>;
    if (row.kind === "user") return <div key={row.key} className="pair-row"><div className="l">{wideTurn(row.turn)}</div></div>;
    if (row.kind === "talk") {
      const { left, right } = row;
      if (left?.waits && right.length === 0 && !hasWork(left.turn)) return null;
      return (
        <div key={row.key} className="pair-row">
          {left && (left.last || left.to > left.from) && (
            <div className="l">
              {answerBlock(left.turn, { column: "left", from: left.from, to: left.last ? undefined : left.to, last: left.last, named: afterPartner, waits: left.waits })}
            </div>
          )}
          {right.length > 0 && <div className="r">{right.map(rightTurn)}</div>}
        </div>
      );
    }
    return (
      <div key={row.key} className="pair-row ask">
        <PairQuestion review={row.kind === "review"} name={providerName(row.answer.provider)} text={row.answer.prompt} waiting={row.answer.status === "running"} />
        <div className="r">{answerBlock(row.answer, { column: "right" })}</div>
      </div>
    );
  };
  /** The rows in order: over the whole width, and stretches of two columns with their own head. */
  const transcript = (() => {
    const out: React.ReactNode[] = [];
    const across = (row: PairRow) => row.kind === "mark" || (row.kind === "wide" && !row.beside);
    let i = 0;
    while (i < renderedRows.length) {
      const row = renderedRows[i];
      if (across(row)) {
        out.push(wideTurn((row as { turn: TurnRecord }).turn));
        i += 1;
        continue;
      }
      const start = i;
      while (i < renderedRows.length && !across(renderedRows[i])) i += 1;
      const now = isPair && i === renderedRows.length;
      speaking.provider = null;
      out.push(
        <div key={`beside:${rows.slice(0, rows.length - renderedRows.length + start).findLast(across)?.key ?? "start"}`} className={`pair-body ${now ? "is-now" : ""}`}>
          <div className="pair-rows">
            {pairHead(now)}
            {renderedRows.slice(start, i).map((r, n) => {
              const before = renderedRows[start + n - 1];
              return besideRow(r, Boolean(n > 0 && before && (before.kind === "ask" || before.kind === "review" || (before.kind === "talk" && before.right.length > 0))));
            })}
            {now && heldWords}
          </div>
        </div>
      );
      speaking.provider = null;
    }
    if (isPair && (renderedRows.length === 0 || across(renderedRows[renderedRows.length - 1]))) {
      out.push(
        <div key={`beside:${renderedRows.at(-1)?.key ?? "start"}`} className="pair-body is-now">
          <div className="pair-rows">
            {pairHead(true)}
            {heldWords || pairHints}
          </div>
        </div>
      );
    }
    return out;
  })();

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
        <div className={`messages-inner ${isPair ? "ends-beside" : ""}`} ref={innerRef}>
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
        {transcript}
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
