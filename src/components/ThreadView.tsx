import React, { useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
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
import { ArrowDown, ArrowRight, Brain, Check, ChevronDown, ChevronRight, Copy, Eye, FileCode2, FileText, Globe, RotateCcw } from "lucide-react";
import type { HandoffRecord, Provider, ThreadRecord, ToolEventItem, TurnRecord, TurnUsage } from "../types";
import type { InlineArtifactPayload } from "./DocumentPreview";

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

export function parseUsage(jsonStr: string | null): TurnUsage | null {
  if (!jsonStr) return null;
  try {
    return JSON.parse(jsonStr) as TurnUsage;
  } catch {
    return null;
  }
}

export function formatTokenShort(n?: number): string {
  if (!n || n <= 0) return "";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(n);
}

function formatKoreanDuration(totalSec: number, decimalWhenShort = false): string {
  const safe = Math.max(0, totalSec);
  if (safe < 60) {
    return decimalWhenShort ? `${safe.toFixed(1)}초` : `${Math.floor(safe)}초`;
  }
  const whole = Math.floor(safe);
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return secs > 0 ? `${mins}분 ${secs}초` : `${mins}분`;
}

function providerName(p: Provider | null): string {
  return p === "claude" ? "Claude" : p === "codex" ? "Codex" : "Neon";
}

function formatSpeaker(turn: TurnRecord): { label: string; cls: Provider } {
  const cls: Provider = turn.provider ?? "agy";
  const base = providerName(turn.provider);
  const roleTag = turn.role === "verifier" ? ", 검증" : "";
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

function artifactKindLabel(filePath: string): { label: string; kind: "html" | "svg" | "markdown" | "pdf" } {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return { label: "HTML 인터랙티브", kind: "html" };
  if (lower.endsWith(".svg")) return { label: "SVG 그래픽", kind: "svg" };
  if (lower.endsWith(".pdf")) return { label: "PDF 문서", kind: "pdf" };
  return { label: "Markdown 문서", kind: "markdown" };
}

function extractInlineArtifactLinks(
  markdown: string,
  projectCwd?: string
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
    const meta = artifactKindLabel(parsed.path);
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

const MARKDOWN_PLUGINS = [remarkGfm];
const TurnStreamingContext = React.createContext<boolean>(false);

function MarkdownAnchor({ href, children }: { href?: string; children?: React.ReactNode }) {
  const { projectCwd, onPreviewFile, onPreviewUrl } = React.useContext(PreviewLinkContext);
  const local = parseLocalFileHref(href);
  if (local) {
    const resolved = resolveLocalFilePath(local.path, projectCwd);
    return (
      <a
        href={href}
        title={`${resolved} (클릭: 사이드바 미리보기, Cmd+클릭: 외부 앱)`}
        onClick={(e) => {
          e.preventDefault();
          if ((e.metaKey || e.ctrlKey) && window.bridgeDesktop?.openPath) {
            void window.bridgeDesktop.openPath(resolved);
            return;
          }
          if (onPreviewFile) {
            onPreviewFile(resolved, local.lineHint);
          } else if (window.bridgeDesktop?.openPath) {
            void window.bridgeDesktop.openPath(resolved);
          } else {
            void navigator.clipboard.writeText(resolved).catch(() => {});
          }
        }}
      >
        {children}
      </a>
    );
  }
  if (href && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(href) && onPreviewUrl) {
    return (
      <a
        href={href}
        title={`${href} (클릭: 사이드바 브라우저, Cmd+클릭: 외부 브라우저)`}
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
    );
  }
  return (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

function MarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const { projectCwd, onPreviewFile } = React.useContext(PreviewLinkContext);
  const [failed, setFailed] = useState(false);
  if (!src || failed) return null;
  const local = parseLocalFileHref(src);
  const resolved = local ? resolveLocalFilePath(local.path, projectCwd) : null;
  const imgSrc = resolved ? `/api/files/raw?path=${encodeURIComponent(resolved)}` : src;
  return (
    <img
      src={imgSrc}
      alt={alt || ""}
      className="chat-inline-img"
      loading="lazy"
      onError={() => setFailed(true)}
      onClick={() => {
        if (resolved && onPreviewFile) onPreviewFile(resolved);
      }}
      title={resolved ? `${resolved} (클릭해서 크게 보기)` : alt}
    />
  );
}

const MARKDOWN_COMPONENTS = {
  pre: ({ children }: { children?: React.ReactNode }) => <CodeBlockPre>{children}</CodeBlockPre>,
  a: MarkdownAnchor,
  img: MarkdownImage,
};

function InlineImageGallery({ response }: { response: string }) {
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
          title={`${img.absPath} (클릭해서 오른쪽 사이드바에서 크게 보기)`}
        >
          <img
            src={`/api/files/raw?path=${encodeURIComponent(img.absPath)}`}
            alt={img.label}
            className="chat-inline-card-img"
            loading="lazy"
            onError={() => setHiddenPaths((prev) => ({ ...prev, [img.absPath]: true }))}
          />
          <figcaption className="chat-inline-card-cap">{img.label}</figcaption>
        </figure>
      ))}
    </div>
  );
}

function InlineArtifactCards({ response }: { response: string }) {
  const { projectCwd, onPreviewFile } = React.useContext(PreviewLinkContext);
  const items = useMemo(() => extractInlineArtifactLinks(response, projectCwd), [response, projectCwd]);
  if (items.length === 0) return null;
  return (
    <div className="artifact-cards">
      {items.map((item) => (
        <button
          key={item.absPath}
          type="button"
          className="artifact-card"
          onClick={() => onPreviewFile?.(item.absPath)}
          title={`${item.absPath} (클릭해서 아티팩트 미리보기)`}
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
          <span className="artifact-card-open">열기</span>
        </button>
      ))}
    </div>
  );
}

function CodeBlockPre({ children }: { children?: React.ReactNode }) {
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
              <span>아티팩트 보기</span>
            </button>
          )}
          <button type="button" className="code-copy-btn" onClick={() => void copyCode()}>
            {copied ? <Check size={11} /> : <Copy size={11} />}
            <span>{copied ? "복사됨" : "복사"}</span>
          </button>
        </div>
      </div>
      {highlightedHtml !== null ? (
        <pre>
          <code className="hljs" dangerouslySetInnerHTML={{ __html: highlightedHtml }} />
        </pre>
      ) : (
        <pre>{children}</pre>
      )}
    </div>
  );
}

function ThinkingBlock({ text, isRunning }: { text: string; isRunning: boolean }) {
  const [open, setOpen] = useState(false);
  if (!text.trim()) return null;
  const charCount = text.trim().length;
  return (
    <div className="thinking-block">
      <button type="button" className="tool-group-toggle" onClick={() => setOpen((v) => !v)}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <Brain size={12} />
        <span>{isRunning ? `생각 중 (${charCount}자)` : `생각 과정 (${charCount}자)`}</span>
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
  const [open, setOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!isRunning) return;
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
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
              ? `작업 진행 중 (${formatKoreanDuration(elapsedSec)}, 도구 ${tools.length}개)`
              : `에이전트 준비 중 (${formatKoreanDuration(elapsedSec)})`}
          </span>
          {tools.length > 5 && (
            <span className="live-toggle">{open ? "최근 5개만 보기" : `전체 ${tools.length}개 보기`}</span>
          )}
        </button>
        {visibleSteps.length > 0 && (
          <div className="live-steps">
            {hiddenCount > 0 && !open && (
              <div className="live-step muted">이전 단계 {hiddenCount}개 완료</div>
            )}
            {visibleSteps.map((t) => (
              <div key={t.id} className={`live-step ${t.status}`}>
                <span
                  className={
                    t.status === "running"
                      ? "dot running"
                      : t.status === "error"
                        ? "dot band-err"
                        : "dot band-done"
                  }
                />
                <span className="live-step-text">{t.summary}</span>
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
    .map((t) => t.summary)
    .join(", ");
  const more = tools.length > 2 ? ` 외 ${tools.length - 2}개` : "";
  const heading = `도구 ${tools.length}개 실행됨: ${preview}${more}`;

  return (
    <div className="tool-group">
      <button type="button" className="tool-group-toggle" onClick={() => setOpen((v) => !v)}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span>{heading}</span>
      </button>
      {open && (
        <div className="tool-list">
          {tools.map((t) => (
            <div key={t.id} className={`tool-row ${t.status === "error" ? "error" : ""}`}>
              [{t.status}] {t.summary}
            </div>
          ))}
        </div>
      )}
    </div>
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
}: {
  turn: TurnRecord;
  thread: ThreadRecord;
  handoff?: HandoffRecord;
  running: boolean;
  highlighted?: boolean;
  onHandoff: (fromTurnId: string, target: "primary" | "verifier") => void;
  onRetry: (turnId: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const speaker = formatSpeaker(turn);
  const tools = useMemo(() => parseTools(turn.tool_events_json), [turn.tool_events_json]);
  const usage = useMemo(() => parseUsage(turn.usage_json), [turn.usage_json]);
  const durationSec = usage?.duration_ms ? formatKoreanDuration(usage.duration_ms / 1000, true) : "";
  const ctxUsed = usage?.context_used;
  const inTok = ctxUsed || (usage?.input_tokens || 0) + (usage?.cache_read_tokens || 0);
  const outTok = usage?.output_tokens || 0;
  const tokSummary =
    inTok > 0 || outTok > 0
      ? [
          inTok > 0 ? `${ctxUsed ? "문맥" : "in"} ${formatTokenShort(inTok)}` : "",
          outTok > 0 ? `out ${formatTokenShort(outTok)}` : "",
        ]
          .filter(Boolean)
          .join(", ")
      : "";

  const targetForHandoff = turn.role === "primary" ? "verifier" : "primary";
  const targetLabel =
    targetForHandoff === "verifier"
      ? `${providerName(thread.verifier_provider)}에게 검증 보내기`
      : `${providerName(thread.primary_provider)}에게 수정 넘기기`;

  const isThisTurnRunning = turn.status === "running";
  const hasRunningTool = tools.some((t) => t.status === "running");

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
        <span className={`speaker-label ${speaker.cls}`}>{speaker.label}</span>
        {turn.round > 0 && <span>라운드 {turn.round}</span>}
        {handoff && (
          <span className={`verdict-text ${handoff.verdict}`}>
            {handoff.verdict === "pass"
              ? "PASS"
              : handoff.verdict === "revise"
                ? "수정 필요"
                : "오류"}
          </span>
        )}
        {durationSec && <span>{durationSec}</span>}
        {tokSummary && <span className="token-meta">{tokSummary}</span>}
        {turn.status === "aborted" && <span style={{ color: "var(--warning)" }}>중단됨</span>}
        {turn.status === "error" && <span style={{ color: "var(--danger)" }}>실행 오류</span>}
      </div>

      {turn.thinking_text && <ThinkingBlock text={turn.thinking_text} isRunning={isThisTurnRunning && !turn.response} />}

      <ToolGroup tools={tools} isRunning={isThisTurnRunning} createdAt={turn.created_at} />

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
            <span className="streaming-spinner" aria-hidden="true" />
            <span>응답 정리 중</span>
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
              className="action-link"
              disabled={running}
              onClick={() => onRetry(turn.id)}
            >
              <RotateCcw size={12} />
              <span>다시 실행</span>
            </button>
          )}
          {turn.response && (
            <button type="button" className="ghost-action" onClick={() => void handleCopy()}>
              {copied ? <Check size={11} /> : <Copy size={11} />}
              <span>{copied ? "복사됨" : "복사"}</span>
            </button>
          )}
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
    prev.thread.mode === next.thread.mode &&
    prev.thread.primary_provider === next.thread.primary_provider &&
    prev.thread.verifier_provider === next.thread.verifier_provider
  );
});

export function ThreadView({
  thread,
  turns,
  handoffs,
  viewMode,
  running,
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
}: ThreadViewProps) {
  const linkCtx = useMemo(
    () => ({ projectCwd, onPreviewFile, onPreviewUrl, onPreviewArtifact }),
    [projectCwd, onPreviewFile, onPreviewUrl, onPreviewArtifact]
  );
  const rootRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const touchDismissRef = useRef<{ y: number; dismissed: boolean } | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);
  const [showJumpBtn, setShowJumpBtn] = useState(false);

  // Zero-DOM-mutation search highlighting via CSS Custom Highlight API + smooth scroll to active match
  useEffect(() => {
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
    const trimmed = searchQuery.trim();
    if (!root || !trimmed) {
      onSearchCountChange?.(0);
      return clearHighlights;
    }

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
  const [showClearedHistory, setShowClearedHistory] = useState(false);

  useEffect(() => {
    setShowClearedHistory(false);
  }, [thread.id, lastClearTurnId]);

  useEffect(() => {
    stickRef.current = true;
    setShowJumpBtn(false);
    endRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
  }, [thread.id, viewMode]);

  useEffect(() => {
    if (stickRef.current) {
      endRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
    }
  }, [
    turns.length,
    turns[turns.length - 1]?.response.length,
    turns[turns.length - 1]?.tool_events_json.length,
    turns[turns.length - 1]?.thinking_text?.length,
  ]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = dist < 90;
    stickRef.current = nearBottom;
    setShowJumpBtn(!nearBottom);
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
  const scopedTurns =
    lastClearIdx >= 0 && !showClearedHistory && !q
      ? turns.slice(lastClearIdx + 1)
      : turns;

  const handoffByToTurn = new Map<string, HandoffRecord>();
  for (const h of handoffs) handoffByToTurn.set(h.to_turn_id, h);

  if (viewMode === "split" && thread.mode === "pair") {
    const primaryTurns = scopedTurns.filter((t) => t.role === "user" || t.role === "primary");
    const verifierTurns = scopedTurns.filter((t) => t.role === "verifier");
    const pName = providerName(thread.primary_provider);
    const vName = providerName(thread.verifier_provider);

    return (
      <PreviewLinkContext.Provider value={linkCtx}>
        <div className="split-grid" ref={rootRef}>
        <div className="split-pane">
          <div className="split-pane-header">
            <span className={`speaker-label ${thread.primary_provider}`}>
              {pName} (주 에이전트, {thread.primary_model})
            </span>
            <span className="topbar-meta">{thread.primary_sid ? "세션 유지 중" : "대기"}</span>
          </div>
          <div className="messages-scroll">
            {primaryTurns.length === 0 ? (
              <div className="empty-state">주 에이전트 대화가 아직 없습니다.</div>
            ) : (
              primaryTurns.map((turn) =>
                turn.role === "user" ? (
                  <div key={turn.id} className="user-row">
                    {onRewind && (
                      <button
                        type="button"
                        className="user-rewind-btn"
                        title="이 시점으로 되돌리고 수정하기"
                        onClick={() => onRewind(turn.id)}
                      >
                        <RotateCcw size={12} />
                        <span>되돌리기</span>
                      </button>
                    )}
                    <div className="user-bubble">{turn.prompt}</div>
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
                  />
                )
              )
            )}
          </div>
        </div>

        <div className="split-pane">
          <div className="split-pane-header">
            <span className={`speaker-label ${thread.verifier_provider}`}>
              {vName} (검증 에이전트, {thread.verifier_model})
            </span>
            <span className="topbar-meta">{thread.verifier_sid ? "세션 유지 중" : "대기"}</span>
          </div>
          <div className="messages-scroll">
            {verifierTurns.length === 0 ? (
              <div className="empty-state">
                검증 기록이 아직 없습니다. 코드 변경 시 자동 검증되거나 왼쪽 응답에서 검증 보내기를 누르세요.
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
      </PreviewLinkContext.Provider>
    );
  }

  const visibleTurns = scopedTurns.filter((t) => {
    if (viewMode === "all") return true;
    if (t.role === "system") return true;
    if (t.role === "user") return viewMode === "primary";
    return t.role === viewMode;
  });

  if (visibleTurns.length === 0) {
    return (
      <div className="messages-scroll">
        <div className="empty-state">
          <h2>
            {lastClearIdx >= 0
              ? "세션 문맥을 초기화했습니다"
              : thread.mode === "pair"
                ? `${providerName(thread.primary_provider)} 구현, ${providerName(thread.verifier_provider)} 검증 페어 세션`
                : `${providerName(thread.primary_provider)} 단독 세션`}
          </h2>
          <div>
            {lastClearIdx >= 0
              ? "다음 메시지부터 깨끗한 새 대화로 시작합니다."
              : thread.mode === "pair"
                ? "코드 변경 시에만 자동 교차 검증이 돌며, 단순 질문도 응답 하단 버튼으로 1클릭 검증을 보낼 수 있습니다."
                : "하단 모델 버튼에서 Claude, Neon, Codex와 추론 강도(Effort)를 언제든 바꿀 수 있습니다."}
          </div>
          {lastClearIdx >= 0 && hiddenPriorCount > 0 && (
            <button
              type="button"
              className="action-link"
              style={{ marginTop: 14 }}
              onClick={() => setShowClearedHistory(true)}
            >
              초기화 이전 대화 보기 ({hiddenPriorCount}턴)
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

  const handleMessagesTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    const t = touchDismissRef.current;
    if (!t || t.dismissed || e.touches.length !== 1) return;
    if (Math.abs(e.touches[0].clientY - t.y) > 24) {
      t.dismissed = true;
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl && (activeEl.tagName === "TEXTAREA" || activeEl.tagName === "INPUT")) {
        activeEl.blur();
      }
    }
  };

  const handleMessagesTouchEnd = () => {
    touchDismissRef.current = null;
  };

  return (
    <PreviewLinkContext.Provider value={linkCtx}>
      <div className="messages-wrap" ref={rootRef}>
      <div
        key={thread.id}
        className="messages-scroll thread-enter"
        ref={scrollRef}
        onScroll={handleScroll}
        onTouchStart={handleMessagesTouchStart}
        onTouchMove={handleMessagesTouchMove}
        onTouchEnd={handleMessagesTouchEnd}
        onTouchCancel={handleMessagesTouchEnd}
      >
        {lastClearIdx >= 0 && hiddenPriorCount > 0 && !q && (
          <div style={{ display: "flex", justifyContent: "center", marginBottom: 10 }}>
            <button
              type="button"
              className="action-link"
              onClick={() => setShowClearedHistory((v) => !v)}
            >
              {showClearedHistory
                ? "초기화 이전 대화 숨기기"
                : `초기화 이전 대화 보기 (${hiddenPriorCount}턴)`}
            </button>
          </div>
        )}
        {visibleTurns.map((turn) => {
          const isHit = Boolean(
            q &&
              (turn.prompt.toLowerCase().includes(q) || turn.response.toLowerCase().includes(q))
          );

          if (turn.role === "system") {
            prevAgentProvider = null;
            return (
              <div key={turn.id} className="clear-divider" role="separator">
                <span>{turn.response || "세션 문맥을 초기화했습니다."}</span>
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
                    title="이 시점으로 되돌리고 수정하기"
                    onClick={() => onRewind(turn.id)}
                  >
                    <RotateCcw size={12} />
                    <span>되돌리기</span>
                  </button>
                )}
                <div className="user-bubble">{turn.prompt}</div>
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
                    {turn.role === "verifier" ? " (교차 검증)" : " (피드백 반영)"}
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
              />
            </React.Fragment>
          );
        })}
        <div ref={endRef} />
      </div>

      <button
        type="button"
        className={`scroll-bottom-btn ${showJumpBtn ? "is-visible" : ""}`}
        onClick={jumpToBottom}
        title="최신 메시지로 이동"
        aria-hidden={!showJumpBtn}
        tabIndex={showJumpBtn ? 0 : -1}
      >
        <ArrowDown size={13} />
        <span>최신으로</span>
      </button>
      </div>
    </PreviewLinkContext.Provider>
  );
}
