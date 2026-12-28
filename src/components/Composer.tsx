import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { insertSpoken } from "../utils/recorder";
import { useVoice } from "./useVoice";
import { useAppSettings } from "../settingsStore";
import { startModel } from "../utils/startModel";
import {
  Mic,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  Loader2,
  Paperclip,
  Plus,
  RotateCcw,
  ShieldCheck,
  Square,
  X,
} from "lucide-react";
import { api, NetworkError, newClientMessageId } from "../api";
import { tr, useI18n, type Lang } from "../i18n";
import { pickClipboardFiles } from "../utils/mobileUi";
import { downscaleImageFile } from "../utils/imageResize";
import { ImageLightbox } from "./ImageLightbox";
import {
  applyAutoReplaceRevert,
  applyInlineAutoFormat,
  applyListIndent,
  applySmartNewline,
  type AutoReplaceRecord,
} from "../utils/chatAutoFormat";
import { connectorName, isConnector } from "../utils/connectors";
import type {
  EffortLevel,
  ModelOption,
  PermissionRequestItem,
  Provider,
  ProviderInfo,
  QueuedMessage,
  ThreadMode,
  ThreadRecord,
  UploadedAttachment,
} from "../types";
import { hasAllowedUploadExt, UPLOAD_ACCEPT_ATTR } from "../utils/uploadTypes";
import { shouldRemoveAttachmentOnBackspace } from "../utils/composerShortcuts";
import type { AgentBandItem } from "../utils/agentBand";
import { askedFor, askOrder, askReach, needsCancel } from "../utils/askOptions";
import { useGlide } from "./useGlide";

export type { AgentBandItem };

export type SlashAction =
  | { type: "go"; query: string }
  | { type: "aside"; question: string }
  | { type: "compact"; focus: string }
  | { type: "clear" }
  | { type: "model"; query: string }
  | { type: "effort"; level: string }
  | { type: "group"; group: string }
  | { type: "usage" }
  | { type: "status" }
  | { type: "verify" }
  | { type: "stop" }
  | { type: "drawer"; tab: "files" | "browser" | "terminal" | "diff" | "env" | "session" }
  | { type: "neon" }
  | { type: "new"; title: string }
  | { type: "spawn"; projectQuery: string; prompt: string }
  | { type: "archive" }
  | { type: "export" }
  | { type: "find" }
  | { type: "rename"; title: string }
  | { type: "pin" }
  | { type: "help" };

interface ComposerProps {
  thread: ThreadRecord;
  projectId: string;
  projectName?: string;
  providers: ProviderInfo[];
  /** The main agent works. */
  running: boolean;
  /** The second agent of a pair works. */
  partnerRunning: boolean;
  runStage: string;
  agentBandItems: AgentBandItem[];
  pendingPermissions: PermissionRequestItem[];
  concurrentRuns: number;
  runLimit: number;
  idleNudge: { show: boolean; contextTokens: number; idleMinutes: number };
  onSend: (
    prompt: string,
    target: "primary" | "verifier",
    attachments: string[],
    opts?: { steer?: boolean; interrupt?: boolean; clientMessageId?: string }
  ) => Promise<boolean> | void;
  prefillRequest?: { text: string; nonce: number } | null;
  onAbort: () => void;
  onAbortThread?: (threadId: string) => void;
  /** Server-side queue for this session (shared by every device and by other sessions over MCP). */
  queuedItems: QueuedMessage[];
  onCancelQueued: (queueId: string) => void;
  onSendQueuedNow: (queueId: string, mode?: "steer" | "interrupt") => void;
  onResolvePermission: (requestId: string, optionId: string | null) => void;
  onSlashAction: (action: SlashAction) => void;
  onSelectThread?: (threadId: string) => void;
  /** The session belongs to company work: its sound stays here unless that is switched on. */
  work: boolean;
  /** The address phones can record on. */
  httpsUrl?: string | null;
  onOpenVoiceSettings: () => void;
  onStartFreshSession?: () => void;
  onUpdateThread: (patch: {
    mode?: ThreadMode;
    primary_provider?: Provider;
    primary_model?: string;
    primary_effort?: EffortLevel;
    verifier_provider?: Provider;
    verifier_model?: string;
    verifier_effort?: EffortLevel;
    auto_verify?: boolean;
    allow_tests?: boolean;
    verify_recipient?: "agent" | "user";
  }) => void;
}

const EFFORT_OPTIONS: Array<{ id: EffortLevel; label: string; ko: string }> = [
  { id: "low", label: "Low", ko: "낮음" },
  { id: "medium", label: "Med", ko: "보통" },
  { id: "high", label: "High", ko: "높음" },
  { id: "xhigh", label: "XHigh", ko: "아주 높음" },
  { id: "max", label: "Max", ko: "최대" },
];

function EffortSlider({
  label,
  value,
  onChange,
}: {
  label: string;
  value: EffortLevel;
  onChange: (next: EffortLevel) => void;
}) {
  const found = EFFORT_OPTIONS.findIndex((o) => o.id === value);
  const idx = found < 0 ? 1 : found;
  const last = EFFORT_OPTIONS.length - 1;
  const { t } = useI18n();
  const word = (o: (typeof EFFORT_OPTIONS)[number]) => t(o.ko, o.label);
  const pick = (i: number) => {
    const next = EFFORT_OPTIONS[i]?.id;
    if (next && next !== value) onChange(next);
  };
  return (
    <div className="pop-effort">
      <div className="pop-effort-head">
        <span>{label}</span>
        <strong>{word(EFFORT_OPTIONS[idx])}</strong>
      </div>
      <input
        type="range"
        className="effort-slider"
        min={0}
        max={last}
        step={1}
        value={idx}
        aria-label={label}
        aria-valuetext={word(EFFORT_OPTIONS[idx])}
        style={{ "--effort-pct": `${(idx / last) * 100}%` } as React.CSSProperties}
        onChange={(e) => pick(Number(e.target.value))}
      />
      <div className="effort-ticks">
        {EFFORT_OPTIONS.map((opt, i) => (
          <button
            key={opt.id}
            type="button"
            className={i === idx ? "active" : ""}
            onClick={() => pick(i)}
          >
            {word(opt)}
          </button>
        ))}
      </div>
    </div>
  );
}

function getSlashCommands(lang: Lang): Array<{ cmd: string; desc: string; insert: string }> {
  return [
    {
      cmd: "/go",
      desc: tr("세션 바로 이동 (초성 검색, 실행 중 즉시 동작)", "Jump to session (fuzzy search, works while running)", lang),
      insert: "/go ",
    },
    {
      cmd: "/btw",
      desc: tr("도는 작업을 멈추지 않고 옆에서 묻기 (대화에 남지 않음)", "Ask next to the running work, without stopping it (not kept)", lang),
      insert: "/btw ",
    },
    {
      cmd: "/compact",
      desc: tr("현재 세션 문맥 압축 (Claude / AGY 지원)", "Compact current session context (Claude / AGY)", lang),
      insert: "/compact",
    },
    {
      cmd: "/clear",
      desc: tr("현재 세션 문맥 초기화 (새 대화 ID로 시작)", "Reset session context (start with new conversation ID)", lang),
      insert: "/clear",
    },
    {
      cmd: "/model",
      desc: tr("모델 변경 (예: /model opus, fable, neon, sonnet, codex)", "Switch model (e.g. /model opus, fable, neon, sonnet, codex)", lang),
      insert: "/model ",
    },
    {
      cmd: "/effort",
      desc: tr("추론 강도 변경 (low 낮음, medium 보통, high 높음, xhigh 아주 높음, max 최대)", "Change reasoning effort (low, medium, high, xhigh, max)", lang),
      insert: "/effort ",
    },
    {
      cmd: "/group",
      desc: tr("현재 프로젝트 그룹 변경 (Main, 회사, 개발, 학교, 생활)", "Change project group (Main, Work, Dev, School, Personal)", lang),
      insert: "/group ",
    },
    {
      cmd: "/usage",
      desc: tr("현재 세션 토큰과 Gemini/AGY 잔여 한도 조회", "Check session tokens and Gemini/AGY remaining quota", lang),
      insert: "/usage",
    },
    {
      cmd: "/status",
      desc: tr("현재 세션 설정, 모델, ID, 브랜치 확인", "Show session settings, model, ID, and branch", lang),
      insert: "/status",
    },
    {
      cmd: "/verify",
      desc: tr("마지막 주 에이전트 응답을 검증기에 수동 보내기", "Send last primary response to verifier manually", lang),
      insert: "/verify",
    },
    {
      cmd: "/stop",
      desc: tr("실행 중인 작업 즉시 중단", "Stop running task immediately", lang),
      insert: "/stop",
    },
    {
      cmd: "/files",
      desc: tr("우측 문서 미리보기 패널 열기", "Open right Files preview drawer", lang),
      insert: "/files",
    },
    {
      cmd: "/browser",
      desc: tr("우측 브라우저 패널 열기", "Open right Browser drawer", lang),
      insert: "/browser",
    },
    {
      cmd: "/terminal",
      desc: tr("우측 터미널 패널 열기", "Open right Terminal drawer", lang),
      insert: "/terminal",
    },
    {
      cmd: "/diff",
      desc: tr("우측 Diff 패널 열기", "Open right Diff drawer", lang),
      insert: "/diff",
    },
    {
      cmd: "/env",
      desc: tr("우측 환경(MCP, 규칙) 패널 열기", "Open right Environment (MCP, rules) drawer", lang),
      insert: "/env",
    },
    {
      cmd: "/session",
      desc: tr("우측 세션 관리 및 포크 패널 열기", "Open right Session management and fork drawer", lang),
      insert: "/session",
    },
    {
      cmd: "/fork",
      desc: tr("기존 Claude.app 세션 복제 패널 열기", "Open panel to fork an existing Claude.app session", lang),
      insert: "/fork",
    },
    {
      cmd: "/neon",
      desc: tr("Neon을 옆에 열고 닫기", "Open or close Neon beside this session", lang),
      insert: "/neon",
    },
    {
      cmd: "/new",
      desc: tr("현재 프로젝트에 새 세션 만들기", "Create a new session in this project", lang),
      insert: "/new",
    },
    {
      cmd: "/spawn",
      desc: tr("다른 프로젝트에 작업 세션 실행 (예: /spawn frontend 지시)", "Spawn a session in another project (e.g. /spawn frontend task)", lang),
      insert: "/spawn ",
    },
    {
      cmd: "/archive",
      desc: tr("현재 세션 아카이브", "Archive current session", lang),
      insert: "/archive",
    },
    {
      cmd: "/find",
      desc: tr("현재 대화 내 텍스트 검색 (Cmd+F)", "Search text in current conversation (Cmd+F)", lang),
      insert: "/find",
    },
    {
      cmd: "/export",
      desc: tr("현재 대화를 Markdown 파일로 내보내기", "Export current conversation as Markdown", lang),
      insert: "/export",
    },
    {
      cmd: "/rename",
      desc: tr("현재 세션 이름 변경 (예: /rename 새 이름)", "Rename current session (e.g. /rename New title)", lang),
      insert: "/rename ",
    },
    {
      cmd: "/pin",
      desc: tr("현재 세션 상단 고정 토글", "Toggle pinning current session to top", lang),
      insert: "/pin",
    },
    {
      cmd: "/help",
      desc: tr("사용 가능한 기본 명령어 보기", "Show available built-in commands", lang),
      insert: "/help",
    },
  ];
}

function shortProvider(p: Provider): string {
  return p === "claude" ? "Claude" : p === "codex" ? "Codex" : "Neon";
}

function compactProviderTag(p?: Provider): string {
  if (p === "claude") return "CLD";
  if (p === "codex") return "CDX";
  if (p === "agy") return "NEON";
  return "";
}

function formatEffortShort(e?: EffortLevel): string {
  if (!e) return "High";
  if (e === "low") return "Low";
  if (e === "medium") return "Medium";
  if (e === "xhigh") return "XHigh";
  if (e === "max") return "Max";
  return "High";
}

function splitModelLabel(label: string): { main: string; tier: string } {
  const m = label.match(/^(.+?)\s*\(([^)]+)\)$/);
  if (m) return { main: m[1].trim(), tier: m[2].trim() };
  return { main: label, tier: "" };
}

function pickCompactModels(providerId: Provider, models: ModelOption[], showAll: boolean): ModelOption[] {
  if (showAll || providerId !== "agy" || models.length <= 6) return models;
  // Names without the version, so the short list keeps working when a new version ships
  const preferred = [
    "gemini-neon-high",
    "gemini-neon-medium",
    "gemini-neon-low",
    "gemini-carbon-medium",
    "gemini-helium-high",
    "gemini-pro-orchestrator-neon",
    "gemini-pro-orchestrator",
  ];
  const version = (id: string) => Number(id.match(/-(\d+(?:\.\d+)?)(?=-)/)?.[1] ?? 0);
  const picked = preferred
    .map((name) =>
      models
        .filter((m) => m.id.replace(/-\d+(?:\.\d+)?(?=-)/, "") === name)
        .sort((a, b) => version(b.id) - version(a.id))[0]
    )
    .filter((m): m is ModelOption => Boolean(m));
  return picked.length >= 4 ? picked : models.slice(0, 6);
}

function supportsEffort(provider: Provider): boolean {
  return provider === "claude" || provider === "codex";
}

function formatElapsed(startedAt: number, now: number, finishedAt?: number): string {
  const sec = Math.max(0, Math.floor(((finishedAt ?? now) - startedAt) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function formatIdleMinutes(mins: number, lang: Lang): string {
  if (mins < 60) return lang === "en" ? `${mins}m` : `${mins}분`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (lang === "en") return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return m > 0 ? `${h}시간 ${m}분` : `${h}시간`;
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

const MAX_FILES_PER_PICK = 6;

/** One chip per picked file until its upload finishes; a failed one stays with retry and remove. */
interface PendingUpload {
  id: string;
  name: string;
  status: "uploading" | "error";
  error?: string;
  previewUrl?: string;
  file?: File;
  dataUrl?: string;
}

let pendingSeq = 0;
// crypto.randomUUID is missing on plain http (the phone reaches Bridge over the tailnet), so a counter
const nextPendingId = () => `upload-${++pendingSeq}`;

function uploadErrorMessage(ex: unknown): string {
  const raw = ex instanceof Error ? ex.message : "";
  if (ex instanceof NetworkError || !raw || /load failed|failed to fetch|networkerror|network request failed/i.test(raw)) {
    return tr("업로드에 실패했습니다. 연결을 확인하고 다시 시도해 주세요.", "Upload failed. Check the connection and try again.");
  }
  return raw;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error(tr("파일을 읽지 못했습니다.", "Failed to read file.")));
    reader.readAsDataURL(file);
  });
}

const DRAFT_STORAGE_KEY = "bridge-drafts-v1";
let draftCache: Record<string, string> | null = null;
let draftPersistTimer: ReturnType<typeof setTimeout> | null = null;

function getDraftCache(): Record<string, string> {
  if (draftCache) return draftCache;
  try {
    const raw = localStorage.getItem(DRAFT_STORAGE_KEY);
    draftCache = raw ? (JSON.parse(raw) as Record<string, string>) : {};
  } catch {
    draftCache = {};
  }
  return draftCache;
}

function loadDraft(threadId: string): string {
  const map = getDraftCache();
  return typeof map[threadId] === "string" ? map[threadId] : "";
}

function saveDraft(threadId: string, val: string) {
  const map = getDraftCache();
  if (val) map[threadId] = val;
  else delete map[threadId];
  // Cap retained draft keys so deleted threads never bloat localStorage
  const keys = Object.keys(map);
  if (keys.length > 40) {
    for (const k of keys.slice(0, keys.length - 40)) {
      if (k !== threadId) delete map[k];
    }
  }
  if (draftPersistTimer) clearTimeout(draftPersistTimer);
  draftPersistTimer = setTimeout(() => {
    draftPersistTimer = null;
    try {
      localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(map));
    } catch {
      // ignore storage quota errors
    }
  }, 300);
}

const draftAttachmentsCache = new Map<string, UploadedAttachment[]>();
const draftRetrySendIdCache = new Map<string, string>();

function loadDraftAttachments(threadId: string): UploadedAttachment[] {
  return draftAttachmentsCache.get(threadId) ?? [];
}

function saveDraftAttachments(threadId: string, list: UploadedAttachment[]) {
  if (list.length > 0) {
    draftAttachmentsCache.set(threadId, list);
    if (draftAttachmentsCache.size > 40) {
      const oldest = draftAttachmentsCache.keys().next().value;
      if (oldest && oldest !== threadId) draftAttachmentsCache.delete(oldest);
    }
  } else {
    draftAttachmentsCache.delete(threadId);
  }
}

function takeDraftRetrySendId(threadId: string): string | null {
  const id = draftRetrySendIdCache.get(threadId) ?? null;
  if (id) draftRetrySendIdCache.delete(threadId);
  return id;
}

function saveDraftRetrySendId(threadId: string, sendId: string | null) {
  if (sendId) {
    draftRetrySendIdCache.set(threadId, sendId);
    if (draftRetrySendIdCache.size > 40) {
      const oldest = draftRetrySendIdCache.keys().next().value;
      if (oldest && oldest !== threadId) draftRetrySendIdCache.delete(oldest);
    }
  } else {
    draftRetrySendIdCache.delete(threadId);
  }
}

function QuestionPromptCard({
  req,
  named,
  onSubmit,
  onCancel,
}: {
  req: PermissionRequestItem;
  /** Two agents work here: say which one asks. */
  named: boolean;
  onSubmit: (payload: string) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const questions = req.questions ?? [];
  const [answers, setAnswers] = useState<Record<string, { selected: string[]; other: string }>>(() => {
    const init: Record<string, { selected: string[]; other: string }> = {};
    for (const q of questions) init[q.id] = { selected: [], other: "" };
    return init;
  });

  const toggleOption = (qId: string, val: string, multi: boolean) => {
    setAnswers((prev) => {
      const cur = prev[qId] ?? { selected: [], other: "" };
      if (multi) {
        const exists = cur.selected.includes(val);
        const nextSel = exists ? cur.selected.filter((x) => x !== val) : [...cur.selected, val];
        return { ...prev, [qId]: { ...cur, selected: nextSel } };
      }
      return { ...prev, [qId]: { selected: [val], other: "" } };
    });
  };

  const setOther = (qId: string, val: string, multi: boolean) => {
    setAnswers((prev) => {
      const cur = prev[qId] ?? { selected: [], other: "" };
      return {
        ...prev,
        [qId]: { selected: multi ? cur.selected : val.trim() ? [] : cur.selected, other: val },
      };
    });
  };

  const canSubmit =
    questions.length > 0 &&
    questions.every((q) => {
      const cur = answers[q.id];
      if (!cur) return false;
      return cur.selected.length > 0 || cur.other.trim().length > 0;
    });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    onSubmit(JSON.stringify({ __bridge_answers__: answers }));
  };

  return (
    <form className="permission-card question-card" onSubmit={handleSubmit}>
      <div className="permission-head">
        <strong>{t("답을 기다립니다", "Waiting for your answer")}</strong>
        {named && <span className="permission-tool">{shortProvider(req.provider)}</span>}
      </div>
      <div className="question-list">
        {questions.map((q, qIdx) => {
          const cur = answers[q.id] ?? { selected: [], other: "" };
          return (
            <div key={q.id} className="question-block">
              <div className="question-title-row">
                <span className="question-title">
                  {questions.length > 1 ? `${qIdx + 1}. ` : ""}
                  {q.question}
                </span>
                {q.multiSelect && (
                  <span className="question-hint">{t("복수 선택", "Multi-select")}</span>
                )}
              </div>
              {q.options.length > 0 && (
                <div className="question-options">
                  {q.options.map((opt, idx) => {
                    const active = cur.selected.includes(opt.value);
                    return (
                      <button
                        key={`${q.id}-${opt.value}-${idx}`}
                        type="button"
                        className={`question-opt-btn ${active ? "selected" : ""}`}
                        onClick={() => toggleOption(q.id, opt.value, q.multiSelect)}
                      >
                        <span className="question-opt-num">{idx + 1}</span>
                        <span className="question-opt-body">
                          <span className="question-opt-label">{opt.label}</span>
                          {opt.description && (
                            <span className="question-opt-desc">{opt.description}</span>
                          )}
                        </span>
                        {active && <Check size={14} className="question-opt-check" />}
                      </button>
                    );
                  })}
                </div>
              )}
              {q.allowOther && (
                <input
                  type="text"
                  className="inline-input question-other-input"
                  placeholder={t("직접 입력 (선택)", "Other (optional)")}
                  value={cur.other}
                  onChange={(e) => setOther(q.id, e.target.value, q.multiSelect)}
                />
              )}
            </div>
          );
        })}
      </div>
      <div className="permission-actions">
        <button type="submit" className="ask-btn ask-once" disabled={!canSubmit}>
          {t("선택 완료", "Submit answer")}
        </button>
        <button type="button" className="ask-btn ask-cancel" onClick={onCancel}>
          {t("취소", "Cancel")}
        </button>
      </div>
    </form>
  );
}

const BandElapsed = React.memo(function BandElapsed({
  startedAt,
  finishedAt,
}: {
  startedAt: number;
  finishedAt?: number;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (finishedAt !== undefined) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [finishedAt]);
  return <span className="band-time">{formatElapsed(startedAt, now, finishedAt)}</span>;
});

export const Composer = React.memo(function Composer({
  thread,
  projectId,
  projectName,
  providers,
  running,
  partnerRunning,
  runStage,
  agentBandItems,
  pendingPermissions,
  concurrentRuns,
  runLimit,
  idleNudge,
  onSend,
  prefillRequest,
  onAbort,
  onAbortThread,
  queuedItems,
  onCancelQueued,
  onSendQueuedNow,
  onResolvePermission,
  onSlashAction,
  work,
  httpsUrl,
  onOpenVoiceSettings,
  onSelectThread,
  onStartFreshSession,
  onUpdateThread,
}: ComposerProps) {
  const { t, lang } = useI18n();
  const [text, setText] = useState(() => loadDraft(thread.id));
  // Saved in the server settings (Settings, General) so every device starts with the same choice
  const { server: appSettings, updateServer } = useAppSettings();
  const busySendMode = appSettings?.general.busySendMode ?? "steer";
  // Whom the words are for, in a pair. Another session, or one column again: the main agent.
  const [toPartnerIn, setToPartnerIn] = useState("");
  const isPair = thread.mode === "pair";
  const toPartner = isPair && toPartnerIn === thread.id;
  useEffect(() => setToPartnerIn(""), [isPair, thread.id]);
  const [openPop, setOpenPop] = useState<"model" | "verify" | "runs" | null>(null);
  const [browseProvider, setBrowseProvider] = useState<Provider>(thread.primary_provider);
  const [showAllModels, setShowAllModels] = useState(false);

  const [attachments, setAttachments] = useState<UploadedAttachment[]>([]);
  const [pending, setPending] = useState<PendingUpload[]>([]);
  const [uploadNotice, setUploadNotice] = useState("");
  const uploading = pending.some((p) => p.status === "uploading");
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [globalDragOver, setGlobalDragOver] = useState(false);
  const globalDragDepthRef = useRef(0);

  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionStart, setMentionStart] = useState(0);
  const [mentionFiles, setMentionFiles] = useState<string[]>([]);
  const [mentionIdx, setMentionIdx] = useState(0);

  const [slashIdx, setSlashIdx] = useState(0);
  const [installedSkills, setInstalledSkills] = useState<
    Array<{ name: string; description: string; providers: Array<"claude" | "agy"> }>
  >([]);
  const [dismissedNudgeId, setDismissedNudgeId] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const lastPrefillNonceRef = useRef<number | null>(null);
  const lastAutoReplaceRef = useRef<AutoReplaceRecord | null>(null);
  const resizeRafRef = useRef<number | null>(null);

  // Cmd+L (Ctrl+L outside the terminal, where it clears the screen) puts the caret at the end of the composer.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.shiftKey || e.altKey || e.isComposing || e.key.toLowerCase() !== "l") return;
      if (!e.metaKey && !e.ctrlKey) return;
      if (!e.metaKey && (e.target as HTMLElement | null)?.closest?.(".xterm")) return;
      const el = textareaRef.current;
      if (!el || el.disabled) return;
      e.preventDefault();
      el.focus();
      const end = el.value.length;
      el.setSelectionRange(end, end);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const scheduleTextareaResize = useCallback(() => {
    if (resizeRafRef.current !== null) return;
    resizeRafRef.current = requestAnimationFrame(() => {
      resizeRafRef.current = null;
      const el = textareaRef.current;
      if (!el) return;
      el.style.height = "26px";
      el.style.height = `${Math.min(el.scrollHeight, 170)}px`;
    });
  }, []);

  useEffect(() => {
    return () => {
      if (resizeRafRef.current !== null) cancelAnimationFrame(resizeRafRef.current);
    };
  }, []);

  const selectBusySendMode = (next: "steer" | "queue" | "interrupt") => {
    void updateServer({ general: { busySendMode: next } });
  };

  useEffect(() => {
    if (!prefillRequest || lastPrefillNonceRef.current === prefillRequest.nonce) return;
    lastPrefillNonceRef.current = prefillRequest.nonce;
    setText(prefillRequest.text);
    saveDraft(thread.id, prefillRequest.text);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.style.height = "26px";
      el.style.height = `${Math.min(el.scrollHeight, 170)}px`;
      el.focus({ preventScroll: true });
      const len = el.value.length;
      el.setSelectionRange(len, len);
    });
  }, [prefillRequest, thread.id]);

  // Load saved draft; auto-focus input on desktop, dismiss keyboard on mobile when switching threads
  useEffect(() => {
    const draft = loadDraft(thread.id);
    setText(draft);
    setAttachments(loadDraftAttachments(thread.id));
    retrySendIdRef.current = takeDraftRetrySendId(thread.id);
    // Uploads still running belong to the session that was left: stop them so they do not land here
    for (const ac of uploadAborts.current.values()) ac.abort();
    uploadAborts.current.clear();
    setPending((prev) => {
      for (const p of prev) if (p.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(p.previewUrl);
      return [];
    });
    setUploadNotice("");
    setMentionQuery(null);
    if (textareaRef.current) {
      textareaRef.current.style.height = "26px";
      if (draft) {
        textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 170)}px`;
      }
    }
    const isMobile =
      window.innerWidth <= 768 || window.matchMedia("(pointer: coarse)").matches;
    if (isMobile) {
      textareaRef.current?.blur();
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl && activeEl !== document.body) {
        activeEl.blur();
      }
      return;
    }
    const raf = requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      const activeEl = document.activeElement as HTMLElement | null;
      if (
        activeEl &&
        (activeEl.classList.contains("thread-rename-input") ||
          activeEl.classList.contains("topbar-title-input"))
      ) {
        return;
      }
      el.focus({ preventScroll: true });
      const len = el.value.length;
      el.setSelectionRange(len, len);
    });
    return () => cancelAnimationFrame(raf);
  }, [thread.id]);

  useEffect(() => {
    setBrowseProvider(thread.primary_provider);
  }, [thread.primary_provider]);

  useEffect(() => {
    const onDocPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpenPop(null);
      }
    };
    document.addEventListener("pointerdown", onDocPointerDown);
    return () => document.removeEventListener("pointerdown", onDocPointerDown);
  }, []);

  // @ file mention lookup
  useEffect(() => {
    if (mentionQuery === null) {
      setMentionFiles([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void api
        .listProjectFiles(projectId, mentionQuery, thread.id)
        .then((res) => {
          if (!cancelled) {
            setMentionFiles(res.files.slice(0, 12));
            setMentionIdx(0);
          }
        })
        .catch(() => {
          if (!cancelled) setMentionFiles([]);
        });
    }, 90);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [mentionQuery, projectId, thread.id]);

  useEffect(() => {
    let cancelled = false;
    void api
      .listSkills()
      .then((res) => {
        if (!cancelled) setInstalledSkills(res.skills);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Slash command menu detection (only when starting with / and no space yet)
  const slashMatches = (() => {
    if (!text.startsWith("/") || text.includes(" ") || text.includes("\n")) return [];
    const slashCommands = getSlashCommands(lang);
    const q = text.toLowerCase();
    const qBody = q.slice(1);
    const builtInCmds = new Set(slashCommands.map((s) => s.cmd.toLowerCase()));
    const skillCmds = installedSkills
      .filter((sk) => {
        if (builtInCmds.has(`/${sk.name.toLowerCase()}`)) return false;
        if (thread.primary_provider === "claude" || thread.primary_provider === "agy") {
          return sk.providers.includes(thread.primary_provider);
        }
        return true;
      })
      .map((sk) => ({
        cmd: `/${sk.name}`,
        desc: `[${t("스킬", "Skill")}] ${sk.description}`,
        insert: `/${sk.name}`,
      }));
    const all = [...slashCommands, ...skillCmds];
    const starts = all.filter((s) => s.cmd.toLowerCase().startsWith(q));
    if (!qBody) return starts;
    const contains = all.filter(
      (s) => !s.cmd.toLowerCase().startsWith(q) && s.cmd.toLowerCase().includes(qBody)
    );
    return [...starts, ...contains];
  })();

  useEffect(() => {
    setSlashIdx((i) => (slashMatches.length === 0 ? 0 : Math.min(i, slashMatches.length - 1)));
  }, [slashMatches.length]);

  const primaryInfo = providers.find((p) => p.id === thread.primary_provider);
  const browseInfo = providers.find((p) => p.id === browseProvider) ?? primaryInfo;
  const verifierInfo = providers.find((p) => p.id === thread.verifier_provider);
  const currentModelObj = primaryInfo?.models.find((m) => m.id === thread.primary_model);
  const shown = (() => {
    const [provider, model, effort, known] = toPartner
      ? [thread.verifier_provider, thread.verifier_model, thread.verifier_effort, verifierInfo?.models.find((m) => m.id === thread.verifier_model)]
      : [thread.primary_provider, thread.primary_model, thread.primary_effort, currentModelObj];
    return { ...splitModelLabel(known?.label || `${shortProvider(provider)} (${model})`), effort: supportsEffort(provider) ? formatEffortShort(effort) : "" };
  })();

  const detectMention = (val: string, caret: number) => {
    const before = val.slice(0, caret);
    const m = before.match(/(?:^|\s)@([^\s@]*)$/);
    if (m) {
      const tokenLen = m[1].length + 1;
      setMentionQuery(m[1]);
      setMentionStart(caret - tokenLen);
    } else {
      setMentionQuery(null);
    }
  };

  const applyMention = (filePath: string) => {
    const el = textareaRef.current;
    const caret = el ? el.selectionStart : text.length;
    const next = `${text.slice(0, mentionStart)}@${filePath} ${text.slice(caret)}`;
    setText(next);
    setMentionQuery(null);
    setMentionFiles([]);
    setTimeout(() => {
      if (el) {
        const pos = mentionStart + filePath.length + 2;
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    }, 0);
  };

  const applySlashInsert = (insert: string) => {
    if (!insert.endsWith(" ")) {
      if (executeSlashCommand(insert)) {
        setText("");
        saveDraft(thread.id, "");
        if (textareaRef.current) textareaRef.current.style.height = "26px";
        return;
      }
      setText(`${insert} `);
      setTimeout(() => textareaRef.current?.focus(), 0);
      return;
    }
    setText(insert);
    setTimeout(() => textareaRef.current?.focus(), 0);
  };

  const executeSlashCommand = (trimmed: string): boolean => {
    if (!trimmed.startsWith("/")) return false;
    const [rawCmd, ...rest] = trimmed.split(/\s+/);
    const cmd = rawCmd.toLowerCase();
    const arg = rest.join(" ").trim();

    if (cmd === "/go") {
      onSlashAction({ type: "go", query: arg });
      return true;
    }
    if (cmd === "/btw") {
      // As written: the line breaks of the question stay.
      onSlashAction({ type: "aside", question: trimmed.slice(rawCmd.length).trim() });
      return true;
    }
    if (cmd === "/compact") {
      onSlashAction({ type: "compact", focus: arg });
      return true;
    }
    if (cmd === "/clear" || cmd === "/reset") {
      onSlashAction({ type: "clear" });
      return true;
    }
    if (cmd === "/model") {
      if (!arg) {
        setBrowseProvider(thread.primary_provider);
        setOpenPop("model");
        return true;
      }
      onSlashAction({ type: "model", query: arg });
      return true;
    }
    if (cmd === "/effort") {
      onSlashAction({ type: "effort", level: arg });
      return true;
    }
    if (cmd === "/group") {
      onSlashAction({ type: "group", group: arg });
      return true;
    }
    if (cmd === "/usage" || cmd === "/cost" || cmd === "/context") {
      onSlashAction({ type: "usage" });
      return true;
    }
    if (cmd === "/status") {
      onSlashAction({ type: "status" });
      return true;
    }
    if (cmd === "/verify") {
      onSlashAction({ type: "verify" });
      return true;
    }
    if (cmd === "/stop" || cmd === "/abort") {
      onSlashAction({ type: "stop" });
      return true;
    }
    if (cmd === "/files") {
      onSlashAction({ type: "drawer", tab: "files" });
      return true;
    }
    if (cmd === "/browser") {
      onSlashAction({ type: "drawer", tab: "browser" });
      return true;
    }
    if (cmd === "/terminal") {
      onSlashAction({ type: "drawer", tab: "terminal" });
      return true;
    }
    if (cmd === "/diff") {
      onSlashAction({ type: "drawer", tab: "diff" });
      return true;
    }
    if (cmd === "/env") {
      onSlashAction({ type: "drawer", tab: "env" });
      return true;
    }
    if (cmd === "/session" || cmd === "/fork") {
      onSlashAction({ type: "drawer", tab: "session" });
      return true;
    }
    // The old name of what stood in its place.
    if (cmd === "/neon" || cmd === "/split") {
      onSlashAction({ type: "neon" });
      return true;
    }
    if (cmd === "/new") {
      onSlashAction({ type: "new", title: arg });
      return true;
    }
    if (cmd === "/spawn") {
      const [projQ, ...restPrompt] = rest;
      onSlashAction({ type: "spawn", projectQuery: projQ || "", prompt: restPrompt.join(" ").trim() });
      return true;
    }
    if (cmd === "/archive") {
      onSlashAction({ type: "archive" });
      return true;
    }
    if (cmd === "/export") {
      onSlashAction({ type: "export" });
      return true;
    }
    if (cmd === "/find") {
      onSlashAction({ type: "find" });
      return true;
    }
    if (cmd === "/rename") {
      onSlashAction({ type: "rename", title: arg });
      return true;
    }
    if (cmd === "/pin") {
      onSlashAction({ type: "pin" });
      return true;
    }
    if (cmd === "/help") {
      onSlashAction({ type: "help" });
      return true;
    }
    return false;
  };

  const inferUploadFilename = (file: File): string => {
    const rawName = (file.name || "").trim();
    if (rawName && (hasAllowedUploadExt(rawName) || /\.[a-z0-9]{2,5}$/i.test(rawName))) return rawName;
    const mime = (file.type || "").toLowerCase();
    const ext =
      mime === "image/heic" || mime === "image/heic-sequence"
        ? ".heic"
        : mime === "image/heif" || mime === "image/heif-sequence"
          ? ".heif"
          : mime === "image/jpeg" || mime === "image/jpg"
            ? ".jpg"
            : mime === "image/webp"
              ? ".webp"
              : mime === "image/gif"
                ? ".gif"
                : mime === "image/tiff"
                  ? ".tiff"
                  : mime === "image/bmp"
                    ? ".bmp"
                    : ".png";
    return rawName ? `${rawName}${ext}` : `pasted${ext}`;
  };

  // One controller per upload: the cancel button and a session switch stop it, and a stopped upload never lands
  const uploadAborts = useRef(new Map<string, AbortController>());
  const startUpload = (id: string) => {
    const ac = new AbortController();
    uploadAborts.current.set(id, ac);
    return ac;
  };

  const runUpload = useCallback(async (item: PendingUpload) => {
    const ac = uploadAborts.current.get(item.id);
    if (!ac || ac.signal.aborted) return;
    try {
      let res;
      if (item.file) {
        const file = await downscaleImageFile(item.file);
        if (ac.signal.aborted) return;
        const dataUrl = await readFileAsDataUrl(file);
        if (ac.signal.aborted) return;
        res = await api.uploadFile(inferUploadFilename(file), dataUrl, ac.signal);
      } else {
        res = await api.uploadFile(item.name, item.dataUrl ?? "", ac.signal);
      }
      if (ac.signal.aborted) return;
      // The photo is kept as soon as it is on the server, whatever happens to the other files
      setAttachments((prev) => {
        const next = [...prev, res];
        saveDraftAttachments(currentThreadIdRef.current, next);
        return next;
      });
      setPending((prev) => prev.filter((p) => p.id !== item.id));
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    } catch (ex) {
      if (ac.signal.aborted) return;
      setPending((prev) =>
        prev.map((p) => (p.id === item.id ? { ...p, status: "error", error: uploadErrorMessage(ex) } : p))
      );
    } finally {
      if (uploadAborts.current.get(item.id) === ac) uploadAborts.current.delete(item.id);
    }
  }, []);

  const removePending = (item: PendingUpload) => {
    uploadAborts.current.get(item.id)?.abort();
    uploadAborts.current.delete(item.id);
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    setPending((prev) => prev.filter((p) => p.id !== item.id));
  };

  const retryUpload = (item: PendingUpload) => {
    startUpload(item.id);
    setPending((prev) => prev.map((p) => (p.id === item.id ? { ...p, status: "uploading", error: undefined } : p)));
    void runUpload(item);
  };

  const uploadFiles = useCallback(
    async (files: FileList | File[]) => {
      const all = Array.from(files);
      if (all.length === 0) return;
      const list = all.slice(0, MAX_FILES_PER_PICK);
      setUploadNotice(
        all.length > MAX_FILES_PER_PICK
          ? tr(
              `한 번에 ${MAX_FILES_PER_PICK}개까지 첨부할 수 있어 ${MAX_FILES_PER_PICK}개만 올렸습니다.`,
              `You can attach up to ${MAX_FILES_PER_PICK} files at once, so only ${MAX_FILES_PER_PICK} were uploaded.`
            )
          : ""
      );
      const items: PendingUpload[] = list.map((file) => ({
        id: nextPendingId(),
        name: file.name || inferUploadFilename(file),
        status: "uploading",
        file,
        previewUrl: file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined,
      }));
      retrySendIdRef.current = null;
      for (const item of items) startUpload(item.id);
      setPending((prev) => [...prev, ...items]);
      // One at a time keeps phone memory and bandwidth in check; every chip already shows its state
      for (const item of items) await runUpload(item);
    },
    [runUpload]
  );

  const uploadBase64Image = useCallback(
    async (name: string, dataUrl: string) => {
      setUploadNotice("");
      const item: PendingUpload = { id: nextPendingId(), name, status: "uploading", dataUrl, previewUrl: dataUrl };
      retrySendIdRef.current = null;
      startUpload(item.id);
      setPending((prev) => [...prev, item]);
      await runUpload(item);
    },
    [runUpload]
  );

  const extractClipboardFiles = (dt: DataTransfer | null): File[] => {
    if (!dt) return [];
    const files = dt.files ? Array.from(dt.files) : [];
    const itemFiles: File[] = [];
    if (files.length === 0 && dt.items) {
      for (const item of Array.from(dt.items)) {
        if (item.kind !== "file") continue;
        const f = item.getAsFile();
        if (f) itemFiles.push(f);
      }
    }
    return pickClipboardFiles(files, itemFiles);
  };

  const handleClipboardPasteEvent = useCallback(
    (dt: DataTransfer | null, preventDefault: () => void) => {
      const files = extractClipboardFiles(dt);
      if (files.length > 0) {
        preventDefault();
        void uploadFiles(files);
        return true;
      }
      const plainText = dt?.getData("text/plain") ?? "";
      if (!plainText && window.bridgeDesktop?.readClipboardImage) {
        void window.bridgeDesktop.readClipboardImage().then((clip) => {
          if (clip?.dataUrl) {
            void uploadBase64Image(clip.name || "clipboard.png", clip.dataUrl);
          }
        });
        return true;
      }
      return false;
    },
    [uploadFiles, uploadBase64Image]
  );

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    handleClipboardPasteEvent(e.clipboardData, () => e.preventDefault());
  };

  useEffect(() => {
    const onWindowPaste = (e: ClipboardEvent) => {
      const targetEl = e.target as HTMLElement | null;
      if (
        targetEl &&
        (targetEl === textareaRef.current ||
          targetEl.tagName === "INPUT" ||
          targetEl.tagName === "TEXTAREA" ||
          targetEl.isContentEditable)
      ) {
        return;
      }
      handleClipboardPasteEvent(e.clipboardData, () => e.preventDefault());
    };
    window.addEventListener("paste", onWindowPaste);
    return () => window.removeEventListener("paste", onWindowPaste);
  }, [handleClipboardPasteEvent]);

  useEffect(() => {
    const hasExternalFiles = (dt: DataTransfer | null): boolean => {
      if (!dt) return false;
      const types = Array.from(dt.types || []);
      return types.includes("Files") || types.includes("application/x-moz-file");
    };

    const resetDrag = () => {
      globalDragDepthRef.current = 0;
      setGlobalDragOver(false);
      setDragOver(false);
    };

    const onWindowDragEnter = (e: DragEvent) => {
      if (!hasExternalFiles(e.dataTransfer)) return;
      e.preventDefault();
      globalDragDepthRef.current += 1;
      setGlobalDragOver(true);
    };

    const onWindowDragOver = (e: DragEvent) => {
      if (!hasExternalFiles(e.dataTransfer)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      setGlobalDragOver(true);
    };

    const onWindowDragLeave = (e: DragEvent) => {
      if (!hasExternalFiles(e.dataTransfer)) return;
      globalDragDepthRef.current = Math.max(0, globalDragDepthRef.current - 1);
      if (globalDragDepthRef.current === 0 || (e.clientX <= 0 && e.clientY <= 0)) {
        resetDrag();
      }
    };

    const onWindowDrop = (e: DragEvent) => {
      if (!hasExternalFiles(e.dataTransfer)) return;
      e.preventDefault();
      resetDrag();
      const files = extractClipboardFiles(e.dataTransfer);
      if (files.length > 0) {
        void uploadFiles(files);
        textareaRef.current?.focus();
      }
    };

    window.addEventListener("dragenter", onWindowDragEnter);
    window.addEventListener("dragover", onWindowDragOver);
    window.addEventListener("dragleave", onWindowDragLeave);
    window.addEventListener("drop", onWindowDrop);
    window.addEventListener("blur", resetDrag);
    return () => {
      window.removeEventListener("dragenter", onWindowDragEnter);
      window.removeEventListener("dragover", onWindowDragOver);
      window.removeEventListener("dragleave", onWindowDragLeave);
      window.removeEventListener("drop", onWindowDrop);
      window.removeEventListener("blur", resetDrag);
    };
  }, [uploadFiles]);

  // Id of the last send whose draft came back after a failure (the server may still have taken it). Sending that
  // draft untouched reuses the id so the server can drop a repeat; any edit, or a new draft, gets a fresh id.
  const retrySendIdRef = useRef<string | null>(null);
  const currentThreadIdRef = useRef(thread.id);
  currentThreadIdRef.current = thread.id;
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // A failed send hands the message back ONLY to the session that sent it.
  // Persist to originThreadId's draft caches BEFORE checking mount/focus: switching to an uncached thread unmounts
  // Composer, where React state updaters inside setText() are not guaranteed to run.
  const restoreDraft = (originThreadId: string, prompt: string, sent: UploadedAttachment[], sendId: string) => {
    const hasDraftText = Boolean(loadDraft(originThreadId).trim());
    const hasDraftAttachments = loadDraftAttachments(originThreadId).length > 0;
    if (!hasDraftText) {
      saveDraft(originThreadId, prompt);
    }
    if (!hasDraftAttachments && sent.length > 0) {
      saveDraftAttachments(originThreadId, sent);
    }
    if (!hasDraftText && !hasDraftAttachments) {
      saveDraftRetrySendId(originThreadId, sendId);
    }

    if (!isMountedRef.current || currentThreadIdRef.current !== originThreadId) {
      return;
    }

    if (!hasDraftText) {
      setText((cur) => (cur.trim() ? cur : prompt));
    }
    if (!hasDraftAttachments && sent.length > 0) {
      setAttachments((cur) => (cur.length > 0 ? cur : sent));
    }
    if (!hasDraftText && !hasDraftAttachments) {
      retrySendIdRef.current = sendId;
      saveDraftRetrySendId(originThreadId, null);
    }
    // Grow the box once React has put the text back
    setTimeout(() => {
      if (!isMountedRef.current || currentThreadIdRef.current !== originThreadId) return;
      const el = textareaRef.current;
      if (!el) return;
      el.style.height = "26px";
      el.style.height = `${Math.min(el.scrollHeight, 170)}px`;
    }, 50);
  };

  const submit = () => {
    const trimmed = text.trim();
    const effectivePrompt =
      trimmed || (attachments.length > 0 ? t("첨부한 이미지를 확인해 주세요.", "Please inspect the attached image.") : "");
    if (!effectivePrompt) return;
    // Hold the send until every photo is on the server, so the message never goes out without it
    if (uploading) return;

    // Immediate slash commands work even during an active turn (/go, /diff, /env, /neon, /stop, etc.)
    if (trimmed && executeSlashCommand(trimmed)) {
      setText("");
      saveDraft(thread.id, "");
      setMentionQuery(null);
      setOpenPop(null);
      if (textareaRef.current) textareaRef.current.style.height = "26px";
      return;
    }

    const originThreadId = thread.id;
    const sendTarget = toPartner ? "verifier" : "primary";
    const paths = attachments.map((a) => a.path);
    const clientMessageId = retrySendIdRef.current ?? newClientMessageId();
    retrySendIdRef.current = null;

    // While a turn is running, dispatch according to user's chosen busySendMode (steer / queue / interrupt).
    // Words to the second agent wait for its answer by themselves, and the main agent's work is not theirs to end.
    if (running && !toPartner) {
      const canLiveSteer = thread.primary_provider === "agy" || thread.primary_provider === "claude";
      const effectiveMode = busySendMode === "steer" && !canLiveSteer ? "queue" : busySendMode;

      setText("");
      saveDraft(originThreadId, "");
      saveDraftAttachments(originThreadId, []);
      saveDraftRetrySendId(originThreadId, null);
      setAttachments([]);
      setPending([]);
      setUploadNotice("");
      setMentionQuery(null);
      setOpenPop(null);
      if (textareaRef.current) textareaRef.current.style.height = "26px";

      // The server decides: steer into the turn, interrupt it, or hold the message in the session's queue
      // (queue mode, or a steer the provider cannot take). On failure the text comes back to the input.
      const sentAttachments = attachments;
      const flags =
        effectiveMode === "interrupt" ? { interrupt: true } : effectiveMode === "steer" ? { steer: true } : {};
      void Promise.resolve(onSend(effectivePrompt, sendTarget, paths, { ...flags, clientMessageId })).then((ok) => {
        if (ok !== false) return;
        restoreDraft(originThreadId, effectivePrompt, sentAttachments, clientMessageId);
      });
      return;
    }

    setOpenPop(null);
    setMentionQuery(null);
    const sentAttachments = attachments;
    setText("");
    saveDraft(originThreadId, "");
    saveDraftAttachments(originThreadId, []);
    saveDraftRetrySendId(originThreadId, null);
    setAttachments([]);
    setPending([]);
    setUploadNotice("");
    if (textareaRef.current) textareaRef.current.style.height = "26px";
    void Promise.resolve(onSend(effectivePrompt, sendTarget, paths, { clientMessageId })).then((ok) => {
      if (ok === false) restoreDraft(originThreadId, effectivePrompt, sentAttachments, clientMessageId);
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    const isMobile =
      window.innerWidth <= 768 || window.matchMedia("(pointer: coarse)").matches;

    if (mentionQuery !== null && mentionFiles.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIdx((i) => (i + 1) % mentionFiles.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIdx((i) => (i - 1 + mentionFiles.length) % mentionFiles.length);
        return;
      }
      if ((!isMobile && e.key === "Enter") || e.key === "Tab") {
        e.preventDefault();
        applyMention(mentionFiles[mentionIdx]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMentionQuery(null);
        return;
      }
    }

    if (slashMatches.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashIdx((i) => (i + 1) % slashMatches.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashIdx((i) => (i - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        applySlashInsert(slashMatches[slashIdx].insert);
        return;
      }
      if (!isMobile && e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        const exact = slashMatches.find((s) => s.cmd === text.trim().toLowerCase());
        if (exact) {
          submit();
        } else {
          applySlashInsert(slashMatches[slashIdx].insert);
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setText("");
        return;
      }
    }

    if (e.key === "Escape") {
      if (previewIndex !== null) {
        e.preventDefault();
        setPreviewIndex(null);
        return;
      }
      if (openPop !== null) {
        e.preventDefault();
        setOpenPop(null);
        return;
      }
      if (running || partnerRunning) {
        e.preventDefault();
        onAbort();
        return;
      }
    }

    if (
      shouldRemoveAttachmentOnBackspace({
        key: e.key,
        isComposing: e.nativeEvent.isComposing,
        valueLength: e.currentTarget.value.length,
        attachmentCount: attachments.length,
        hasMetaOrCtrlOrAlt: e.metaKey || e.ctrlKey || e.altKey,
      })
    ) {
      e.preventDefault();
      retrySendIdRef.current = null;
      setPreviewIndex(null);
      setAttachments((prev) => {
        const next = prev.slice(0, -1);
        saveDraftAttachments(currentThreadIdRef.current, next);
        return next;
      });
      return;
    }

    if (e.key === "Backspace" && lastAutoReplaceRef.current) {
      const el = e.currentTarget;
      const reverted = applyAutoReplaceRevert(
        el.value,
        el.selectionStart ?? 0,
        el.selectionEnd ?? 0,
        lastAutoReplaceRef.current
      );
      lastAutoReplaceRef.current = null;
      if (reverted) {
        e.preventDefault();
        applyFormattedValue(el, reverted.value, reverted.caret);
        return;
      }
    } else if (e.key !== "Shift" && e.key !== "Meta" && e.key !== "Control" && e.key !== "Alt") {
      lastAutoReplaceRef.current = null;
    }

    if (e.key === "Tab") {
      const el = e.currentTarget;
      const indented = applyListIndent(
        el.value,
        el.selectionStart ?? 0,
        el.selectionEnd ?? 0,
        e.shiftKey
      );
      if (indented) {
        e.preventDefault();
        applyFormattedValue(el, indented.value, indented.caret);
        return;
      }
    }

    if (e.key === "Enter" && (e.shiftKey || isMobile)) {
      const el = e.currentTarget;
      const continued = applySmartNewline(
        el.value,
        el.selectionStart ?? 0,
        el.selectionEnd ?? 0
      );
      if (continued) {
        e.preventDefault();
        applyFormattedValue(el, continued.value, continued.caret);
        return;
      }
      if (isMobile) return;
      return;
    }

    if (e.key === "Enter" && !e.shiftKey) {
      if (isMobile) return;
      e.preventDefault();
      submit();
    }
  };

  const applyFormattedValue = (el: HTMLTextAreaElement, nextVal: string, nextCaret: number) => {
    setText(nextVal);
    saveDraft(thread.id, nextVal);
    if (openPop) setOpenPop(null);
    detectMention(nextVal, nextCaret);
    requestAnimationFrame(() => {
      if (!textareaRef.current) return;
      textareaRef.current.selectionStart = nextCaret;
      textareaRef.current.selectionEnd = nextCaret;
      textareaRef.current.style.height = "26px";
      textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 170)}px`;
    });
  };

  const voice = useVoice({
    threadId: thread.id,
    httpsUrl,
    onOpenSettings: onOpenVoiceSettings,
    onText: (spokenIn, words) => {
      const el = textareaRef.current;
      if (spokenIn !== thread.id || !el) {
        // Spoken in a session the user has left: it waits there.
        const draft = loadDraft(spokenIn);
        saveDraft(spokenIn, insertSpoken(draft, draft.length, draft.length, words).value);
        return;
      }
      retrySendIdRef.current = null;
      lastAutoReplaceRef.current = null;
      const next = insertSpoken(el.value, el.selectionStart, el.selectionEnd, words);
      applyFormattedValue(el, next.value, next.caret);
    },
  });
  const onMic = () => {
    if (voice.recording) return voice.stop();
    const s = appSettings?.voice;
    if (work && s && !s.workSessions)
      return void voice.start({
        at: "problem",
        kept: false,
        fix: "work",
        text: t("회사 그룹의 세션에서는 음성 받아쓰기가 꺼져 있습니다. 켜면 녹음한 소리가 Google로 전송됩니다.", "Voice is off in Work group sessions. When on, what you record is sent to Google."),
      });
    void voice.start(
      s && !s.hasGeminiKey
        ? { at: "problem", kept: false, fix: "settings", text: t("받아쓰기에 쓸 Gemini 키가 없습니다. 설정의 음성에 넣어 주세요.", "Voice needs a Gemini key. Add it under Voice in the settings.") }
        : null
    );
  };

  const handleInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    retrySendIdRef.current = null;
    const el = e.target;
    const rawVal = el.value;
    const caret = el.selectionStart ?? rawVal.length;
    const nativeEvt = e.nativeEvent as InputEvent | undefined;
    const isComposing = Boolean(nativeEvt?.isComposing);
    const inputType = nativeEvt?.inputType;

    if (!isComposing) {
      const formatted = applyInlineAutoFormat(text, rawVal, caret, inputType);
      if (formatted) {
        lastAutoReplaceRef.current = formatted.record ?? null;
        applyFormattedValue(el, formatted.value, formatted.caret);
        return;
      }
    }
    lastAutoReplaceRef.current = null;
    setText(rawVal);
    saveDraft(thread.id, rawVal);
    if (openPop) setOpenPop(null);
    detectMention(rawVal, caret);
    scheduleTextareaResize();
  };

  const pickPrimary = (provider: Provider, modelId: string) => {
    const patch: Parameters<ComposerProps["onUpdateThread"]>[0] = {
      primary_provider: provider,
      primary_model: modelId,
    };
    if (thread.mode === "pair" && thread.verifier_provider === provider) {
      const otherInstalled = providers.find((p) => p.installed && p.id !== provider)?.id;
      const nextV: Provider = otherInstalled ?? (provider === "claude" ? "agy" : "claude");
      patch.verifier_provider = nextV;
      patch.verifier_model = startModel(nextV, providers, appSettings);
    }
    onUpdateThread(patch);
    if (!supportsEffort(provider)) setOpenPop(null);
  };

  const pickVerifierProvider = (provider: Provider) => {
    onUpdateThread({ verifier_provider: provider, verifier_model: startModel(provider, providers, appSettings) });
  };

  // Wide windows: refusing and cancelling stand beside "this once", what allows more stands apart at the end.
  // Phones: every answer keeps the cell it had, so a thumb that knows the place never lands on one that allows more.
  const answers = (req: PermissionRequestItem): Array<{ optionId: string | null; label: string; kind: string }> => {
    const cancel = needsCancel(req.provider, req.options) ? [{ optionId: null, label: t("취소", "Cancel"), kind: "cancel" }] : [];
    const all = [...req.options, ...cancel];
    return window.innerWidth <= 768 ? all : askOrder(all);
  };
  // A request grows out of the field and sinks back into it, so the conversation glides instead of jumping.
  const trayRef = useRef<HTMLDivElement | null>(null);
  useGlide(trayRef, pendingPermissions.map((p) => p.id).join(), thread.id, 280);
  // Wide windows: one row until the words need a second line, and back to one row when the field is empty.
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [tallIn, setTallIn] = useState("");
  const tall = tallIn === thread.id;
  const attached = attachments.length + pending.length;
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if ((!text && attached === 0) || window.innerWidth <= 768) setTallIn("");
    else if (!tall && (attached > 0 || el.scrollHeight > 32)) setTallIn(thread.id);
  }, [text, attached, tall, thread.id]);
  useLayoutEffect(() => {
    // The field is wider on a row of its own: measure its lines again before the box glides.
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "26px";
    el.style.height = `${Math.min(el.scrollHeight, 170)}px`;
  }, [tall]);
  useGlide(boxRef, String(tall), thread.id, 260);
  const pName = shortProvider(thread.primary_provider);
  const vName = shortProvider(thread.verifier_provider);
  const visibleModels = browseInfo
    ? pickCompactModels(browseInfo.id, browseInfo.models, showAllModels)
    : [];

  const verifyTriggerLabel = (() => {
    if (thread.mode === "single") return t("단독", "Single");
    if (!thread.auto_verify) return t("수동 검증", "Manual verify");
    const eff = supportsEffort(thread.verifier_provider)
      ? ` ${formatEffortShort(thread.verifier_effort).toLowerCase()}`
      : "";
    return t(`자동 검증 (${vName}${eff})`, `Verify (${vName}${eff})`);
  })();
  // Phones: the shield (accent when on) already says "verify", so the label names only who verifies
  const verifyTriggerShort =
    thread.mode === "single" ? t("단독", "Single") : !thread.auto_verify ? t("수동", "Manual") : vName;

  return (
    <div className="composer-wrap" ref={wrapRef}>
      {globalDragOver && (
        <div className="global-drop-overlay" aria-live="polite">
          <div className="global-drop-card">
            <Paperclip size={26} />
            <strong>{t("여기에 놓아 파일 또는 이미지 첨부", "Drop files or images anywhere to attach")}</strong>
            <span>{t("Finder 파일이나 macOS 스크린샷을 창 어디에 놓아도 바로 첨부됩니다.", "Drop from Finder or macOS screenshots anywhere in the window.")}</span>
          </div>
        </div>
      )}
      {/* Inline Interactive Permission & Agent Question Cards */}
      <div className="ask-tray" ref={trayRef}>
        {pendingPermissions.map((req) => {
          if (req.kind === "question" && req.questions && req.questions.length > 0) {
            return (
              <QuestionPromptCard
                key={req.id}
                req={req}
                named={thread.mode === "pair"}
                onSubmit={(payload) => onResolvePermission(req.id, payload)}
                onCancel={() => onResolvePermission(req.id, null)}
              />
            );
          }
          const { command, rest } = askedFor(req.title, req.detail);
          return (
            <div key={req.id} className="permission-card">
              <div className="permission-head">
                <strong>
                  {req.title.startsWith("Bash:")
                    ? t("이 명령을 실행하려고 합니다", "Wants to run this command")
                    : t("허용이 필요합니다", "Permission required")}
                </strong>
                {thread.mode === "pair" && <span className="permission-tool">{shortProvider(req.provider)}</span>}
              </div>
              <pre className="permission-detail">{command}</pre>
              {rest && <pre className="permission-rest">{rest}</pre>}
              <div className="permission-actions">
                {answers(req).map((opt) => (
                  <button
                    key={opt.optionId ?? "cancel"}
                    type="button"
                    className={`ask-btn ask-${opt.optionId === null ? "cancel" : askReach(opt.kind)}`}
                    onClick={() => onResolvePermission(req.id, opt.optionId)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          );
        })}
      </div>

      {/* Server-side queue: sent in order when the running turn ends */}
      {queuedItems.length > 0 && (
        <div className="queue-strip">
          {queuedItems.map((qItem, idx) => {
            const canSteer =
              (thread.primary_provider === "claude" || thread.primary_provider === "agy") &&
              qItem.target === "primary";
            return (
              <div key={qItem.id} className="queue-row">
                <span className="queue-badge">{t(`대기 ${idx + 1}`, `Queued ${idx + 1}`)}</span>
                <span
                  className="queue-text"
                  title={qItem.source === "session" ? t("다른 세션이 보낸 메시지", "Sent by another session") : undefined}
                >
                  {qItem.source !== "user" && <span className="queue-source">{isConnector(qItem.source) ? connectorName(qItem.source, lang) : t("세션", "Session")}</span>}
                  {qItem.prompt}
                </span>
                {qItem.target === "verifier" ? (
                  // The second agent was closed meanwhile.
                  <span className="queue-source">{t("Neon을 다시 열면 전합니다", "Delivered when the second agent is back")}</span>
                ) : (
                  <button
                    type="button"
                    className="queue-send-now"
                    title={t("지금 바로 보내기", "Send now")}
                    onClick={() =>
                      onSendQueuedNow(
                        qItem.id,
                        running ? (canSteer && busySendMode !== "interrupt" ? "steer" : "interrupt") : undefined
                      )
                    }
                  >
                    {running ? t("바로 보내기", "Send now") : t("보내기", "Send")}
                  </button>
                )}
                <button
                  type="button"
                  className="attach-remove"
                  title={t("대기 취소", "Remove from queue")}
                  onClick={() => onCancelQueued(qItem.id)}
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* Idle >60m & Context >300k nudge */}
      {idleNudge.show && dismissedNudgeId !== thread.id && (
        <div className="idle-nudge-bar">
          <span className="idle-nudge-text">
            {t(
              `${formatIdleMinutes(idleNudge.idleMinutes, lang)} 유휴, 누적 ${formatCompactTokens(idleNudge.contextTokens)} 토큰`,
              `Idle ${formatIdleMinutes(idleNudge.idleMinutes, lang)}, ${formatCompactTokens(idleNudge.contextTokens)} context tokens`
            )}
          </span>
          <div className="idle-nudge-actions">
            {onStartFreshSession && (
              <button type="button" className="idle-nudge-btn" onClick={onStartFreshSession}>
                {t("새 세션", "New session")}
              </button>
            )}
            <button
              type="button"
              className="attach-remove"
              title={t("닫기", "Close")}
              onClick={() => setDismissedNudgeId(thread.id)}
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}

      {/* agent-band: background running sessions & current thread active tool */}
      {(agentBandItems.length > 0 || concurrentRuns >= 2) && (() => {
        const visibleItems = agentBandItems.slice(0, 3);
        const overflowCount = Math.max(0, agentBandItems.length - visibleItems.length);
        // Phones have room for one item (styles.css hides the rest), so their +N counts everything after the first.
        const phoneOverflowCount = Math.max(0, agentBandItems.length - 1);
        const backgroundItems = agentBandItems.filter((item) => item.kind !== "tool");
        const canOpenRunsPopover = backgroundItems.length > 0 || running || concurrentRuns >= 2;
        const formatTitleTooltip = (item: AgentBandItem) => {
          if (item.kind === "tool") {
            return t(`현재 세션 (${thread.title}): ${item.label}`, `Current session (${thread.title}): ${item.label}`);
          }
          const parts: string[] = [];
          if (item.projectName) parts.push(item.projectName);
          if (item.threadTitle) parts.push(item.threadTitle);
          const head = parts.join(" / ") || item.label;
          if (item.status === "waiting") {
            return t(`${head} (승인 대기 중, 클릭해 이동)`, `${head} (approval needed, click to open)`);
          }
          if (item.status === "compacting") {
            return t(`${head} (압축 중, 클릭해 이동)`, `${head} (compacting, click to open)`);
          }
          return item.detail
            ? t(`${head} (${item.detail}, 클릭해 이동)`, `${head} (${item.detail}, click to open)`)
            : t(`${head} (실행 중, 클릭해 이동)`, `${head} (running, click to open)`);
        };
        return (
          <div className="agent-band-wrap">
            {openPop === "runs" && (
              <div className="agent-band-popover" role="dialog" aria-label={t("실행 중인 작업", "Active sessions")}>
                <div className="pop-header-bar">
                  <span className="pop-label">
                    {t("실행 중인 작업", "Active sessions")} ({concurrentRuns}/{runLimit})
                  </span>
                  <button
                    type="button"
                    className="attach-remove"
                    title={t("닫기", "Close")}
                    onClick={() => setOpenPop(null)}
                  >
                    <X size={12} />
                  </button>
                </div>
                <div className="band-pop-list">
                  {running && (
                    <div className="band-pop-row is-current">
                      <button
                        type="button"
                        className="band-pop-main"
                        onClick={() => setOpenPop(null)}
                      >
                        <span className="dot running" />
                        <span className={`band-prov ${thread.primary_provider}`}>
                          {compactProviderTag(thread.primary_provider)}
                        </span>
                        <span className="band-pop-body">
                          <span className="band-pop-title-line">
                            <span className="band-pop-title">{thread.title}</span>
                            <span className="band-pop-current-tag">{t("현재", "Current")}</span>
                          </span>
                          {(runStage || agentBandItems.find((x) => x.kind === "tool")?.label) && (
                            <span className="band-pop-sub">
                              {runStage || agentBandItems.find((x) => x.kind === "tool")?.label}
                            </span>
                          )}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="band-pop-stop"
                        title={t("현재 세션 작업 중단", "Stop current session")}
                        onClick={() => {
                          onAbort();
                          setOpenPop(null);
                        }}
                      >
                        <Square size={10} fill="currentColor" />
                      </button>
                    </div>
                  )}
                  {backgroundItems.map((item) => (
                    <div key={item.id} className={`band-pop-row ${item.status}`}>
                      <button
                        type="button"
                        className="band-pop-main"
                        onClick={() => {
                          if (item.threadId) onSelectThread?.(item.threadId);
                          setOpenPop(null);
                        }}
                      >
                        <span
                          className={
                            item.status === "waiting"
                              ? "dot waiting"
                              : item.status === "compacting"
                                ? "dot compacting"
                                : "dot running"
                          }
                        />
                        {item.provider && (
                          <span className={`band-prov ${item.provider}`}>{compactProviderTag(item.provider)}</span>
                        )}
                        <span className="band-pop-body">
                          <span className="band-pop-title-line">
                            <span className="band-pop-title">{item.threadTitle || item.label}</span>
                            {item.projectName && (
                              <span className="band-pop-proj">{item.projectName}</span>
                            )}
                          </span>
                          <span className="band-pop-sub">
                            {item.status === "waiting"
                              ? t("승인 대기 중", "Waiting for approval")
                              : item.status === "compacting"
                                ? t("압축 중", "Compacting")
                                : item.detail || t("응답 생성 중", "Running")}
                          </span>
                        </span>
                        <BandElapsed startedAt={item.startedAt} finishedAt={item.finishedAt} />
                      </button>
                      {item.threadId && item.status !== "compacting" && onAbortThread && (
                        <button
                          type="button"
                          className="band-pop-stop"
                          title={t(`${item.threadTitle || item.label} 중단`, `Stop ${item.threadTitle || item.label}`)}
                          onClick={(e) => {
                            e.stopPropagation();
                            onAbortThread(item.threadId!);
                          }}
                        >
                          <Square size={10} fill="currentColor" />
                        </button>
                      )}
                    </div>
                  ))}
                  {!running && backgroundItems.length === 0 && (
                    <div className="band-pop-empty">{t("실행 중인 다른 세션이 없습니다.", "No other running sessions.")}</div>
                  )}
                </div>
              </div>
            )}

            <div className="agent-band">
              <div className="agent-band-items">
                {visibleItems.map((item) => {
                  const isBgSession = item.kind !== "tool";
                  const showOtherProj = Boolean(
                    isBgSession &&
                      item.projectName &&
                      projectName &&
                      item.projectName !== projectName &&
                      !(item.threadTitle || item.label).toLowerCase().startsWith(item.projectName.toLowerCase())
                  );
                  return (
                    <div key={item.id} className={`band-item ${item.status} ${isBgSession ? "is-session" : "is-tool"}`}>
                      <button
                        type="button"
                        className={`band-chip ${item.status}`}
                        title={formatTitleTooltip(item)}
                        onClick={() => {
                          if (isBgSession && item.threadId) {
                            onSelectThread?.(item.threadId);
                          } else {
                            const scrollEl = document.querySelector(".thread-scroll");
                            if (scrollEl) scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior: "smooth" });
                          }
                        }}
                      >
                        <span
                          className={
                            item.status === "waiting"
                              ? "dot waiting"
                              : item.status === "compacting"
                                ? "dot compacting"
                                : item.status === "running"
                                  ? "dot running"
                                  : item.status === "error"
                                    ? "dot band-err"
                                    : "dot band-done"
                          }
                        />
                        {isBgSession ? (
                          <>
                            {item.provider && (
                              <span className={`band-prov ${item.provider}`}>{compactProviderTag(item.provider)}</span>
                            )}
                            {showOtherProj && <span className="band-proj">{item.projectName}/</span>}
                            <span className="band-session-title">{item.threadTitle || item.label}</span>
                            {item.status === "waiting" ? (
                              <span className="band-wait-tag">{t("승인", "Approve")}</span>
                            ) : item.status === "compacting" ? (
                              <span className="band-detail">{t("압축 중", "Compacting")}</span>
                            ) : item.detail ? (
                              <span className="band-detail">{item.detail}</span>
                            ) : null}
                          </>
                        ) : (
                          <>
                            <span className="band-current-tag">{t("현재", "Here")}</span>
                            <span className="band-label">{item.label}</span>
                          </>
                        )}
                        <BandElapsed startedAt={item.startedAt} finishedAt={item.finishedAt} />
                      </button>
                      {isBgSession && item.status !== "compacting" && item.threadId && onAbortThread && (
                        <button
                          type="button"
                          className="band-stop-btn"
                          title={t(`${item.threadTitle || item.label} 중단`, `Stop ${item.threadTitle || item.label}`)}
                          aria-label={t(`${item.threadTitle || item.label} 중단`, `Stop ${item.threadTitle || item.label}`)}
                          onClick={(e) => {
                            e.stopPropagation();
                            onAbortThread(item.threadId!);
                          }}
                        >
                          <Square size={8} fill="currentColor" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
              <div className="agent-band-right">
                {phoneOverflowCount > 0 && (
                  <button
                    type="button"
                    className={`band-more-btn ${overflowCount > 0 ? "" : "band-more-phone"} ${openPop === "runs" ? "open" : ""}`}
                    title={t("실행 중인 작업 모두 보기", "View all active tasks")}
                    onClick={() => setOpenPop((p) => (p === "runs" ? null : "runs"))}
                  >
                    <span className="band-more-wide">+{overflowCount}</span>
                    <span className="band-more-phone">+{phoneOverflowCount}</span>
                  </button>
                )}
                {canOpenRunsPopover && (
                  <button
                    type="button"
                    className={`band-cap ${concurrentRuns >= runLimit ? "warn" : ""} ${openPop === "runs" ? "open" : ""}`}
                    title={t("실행 중인 세션 목록 열기", "Open active sessions list")}
                    onClick={() => setOpenPop((p) => (p === "runs" ? null : "runs"))}
                  >
                    {concurrentRuns >= 2
                      ? t(`동시 실행 ${concurrentRuns}/${runLimit}`, `Active ${concurrentRuns}/${runLimit}`)
                      : t(`실행 ${concurrentRuns}`, `Active ${concurrentRuns}`)}
                  </button>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* @ File Mention Dropdown */}
      {mentionQuery !== null && mentionFiles.length > 0 && (
        <div className="autocomplete-pop">
          <div className="pop-header-bar">
            <span className="pop-label">{t("파일 참조 (@)", "Mention file (@)")}</span>
            <span className="pop-label">{t(`${mentionFiles.length}개`, `${mentionFiles.length}`)}</span>
          </div>
          <div className="pop-menu-list">
            {mentionFiles.map((f, i) => (
              <button
                key={f}
                type="button"
                className={`pop-menu-row ${i === mentionIdx ? "picked" : ""}`}
                onMouseEnter={() => setMentionIdx(i)}
                onClick={() => applyMention(f)}
              >
                <span className="pop-row-left">
                  <FileText size={13} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
                  <span className="pop-row-name" style={{ fontWeight: 500 }}>
                    {f}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* / Slash Command Dropdown */}
      {slashMatches.length > 0 && mentionQuery === null && (
        <div className="autocomplete-pop">
          <div className="pop-header-bar">
            <span className="pop-label">{t("빠른 명령 (/)", "Commands (/)")}</span>
          </div>
          <div className="pop-menu-list">
            {slashMatches.map((s, i) => (
              <button
                key={s.cmd}
                type="button"
                className={`pop-menu-row ${i === slashIdx ? "picked" : ""}`}
                onMouseEnter={() => setSlashIdx(i)}
                onClick={() => applySlashInsert(s.insert)}
              >
                <span className="pop-row-left">
                  <span className="pop-row-name">{s.cmd}</span>
                  <span className="pop-row-tier">{s.desc}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Compact 312px Model + Effort Popover */}
      {openPop === "model" && (
        <div className="composer-popover">
          <div className="pop-header-bar">
            <span className="pop-label">{t("모델", "Model")}</span>
            <div className="pop-mini-tabs">
              {providers.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={browseProvider === p.id ? "active" : ""}
                  disabled={!p.installed}
                  onClick={() => {
                    setBrowseProvider(p.id);
                    setShowAllModels(false);
                  }}
                  title={p.installed ? p.version : t("미설치", "Not installed")}
                >
                  {shortProvider(p.id)}
                </button>
              ))}
            </div>
          </div>

          <div className="pop-menu-list">
            {visibleModels.map((m) => {
              const { main, tier } = splitModelLabel(m.label);
              const isPicked =
                thread.primary_provider === browseInfo?.id && thread.primary_model === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  className={`pop-menu-row ${isPicked ? "picked" : ""}`}
                  onClick={() => browseInfo && pickPrimary(browseInfo.id, m.id)}
                  title={m.desc}
                >
                  <span className="pop-row-left">
                    <span className={`dot ${browseInfo?.id ?? thread.primary_provider}`} />
                    <span className="pop-row-name">{main}</span>
                    {tier && <span className="pop-row-tier">{tier}</span>}
                  </span>
                  {isPicked && <Check size={14} style={{ color: "var(--text-primary)", flexShrink: 0 }} />}
                </button>
              );
            })}
          </div>

          {browseInfo && supportsEffort(browseInfo.id) && (
            <>
              <div className="pop-divider" />
              <EffortSlider
                label={t("추론 강도", "Reasoning effort")}
                value={thread.primary_effort || (thread.primary_provider === "claude" ? "medium" : "high")}
                onChange={(next) => {
                  const patch: Parameters<ComposerProps["onUpdateThread"]>[0] = {
                    primary_effort: next,
                  };
                  if (thread.primary_provider !== browseInfo.id) {
                    patch.primary_provider = browseInfo.id;
                    patch.primary_model = startModel(browseInfo.id, providers, appSettings);
                  }
                  onUpdateThread(patch);
                }}
              />
            </>
          )}

          {browseInfo && browseInfo.models.length > 6 && (
            <>
              <div className="pop-divider" />
              <button
                type="button"
                className="pop-menu-row"
                onClick={() => setShowAllModels((v) => !v)}
              >
                <span className="pop-row-tier">
                  {showAllModels
                    ? t("주요 모델만 보기", "Show key models only")
                    : t(`전체 모델 보기 (${browseInfo.models.length}개)`, `Show all models (${browseInfo.models.length})`)}
                </span>
                <ChevronRight size={13} style={{ color: "var(--text-muted)" }} />
              </button>
            </>
          )}

          {browseInfo && (
            <>
              <div className="pop-divider" />
              <div className="pop-footnote">{browseInfo.desc}</div>
            </>
          )}
        </div>
      )}

      {/* Compact Auto-Verify + Verifier Effort Popover */}
      {openPop === "verify" && (
        <div className="composer-popover right-aligned">
          <div className="pop-header-bar">
            <span className="pop-label">{t("자동 검증 설정", "Auto-verify settings")}</span>
          </div>
          <div className="pop-footnote" style={{ paddingTop: 0, paddingBottom: 6 }}>
            {lang === "en" ? (
              <>
                Runs a read-only check only on turns with workspace code changes (<code>git diff</code>),
                and auto-returns once on real bugs or errors. Skips read-only queries.
              </>
            ) : (
              <>
                워크스페이스에 코드 변경(<code>git diff</code>)이 생긴 턴에만 읽기 전용으로 점검하며,
                실제 버그나 오류 지적 시 1회 자동 회송합니다. 단순 조회에는 자동 검증을 생략합니다.
              </>
            )}
          </div>
          <div className="pop-divider" />

          <div className="pop-compact-row">
            <span>{t("모드", "Mode")}</span>
            <div className="segmented">
              <button
                type="button"
                className={thread.mode === "pair" ? "active" : ""}
                onClick={() => onUpdateThread({ mode: "pair" })}
              >
                {t("페어", "Pair")}
              </button>
              <button
                type="button"
                className={thread.mode === "single" ? "active" : ""}
                onClick={() => {
                  onUpdateThread({ mode: "single", auto_verify: false });
                  setToPartnerIn("");
                }}
              >
                {t("단독", "Single")}
              </button>
            </div>
          </div>

          {thread.mode === "pair" && (
            <>
              <div className="pop-compact-row">
                <span>{t("자동 검증", "Auto verify")}</span>
                <button
                  type="button"
                  className={`ctrl-toggle ${thread.auto_verify ? "on" : ""}`}
                  onClick={() => onUpdateThread({ auto_verify: !thread.auto_verify })}
                >
                  {thread.auto_verify ? t("켜짐 (코드 변경 시)", "On (on code change)") : t("꺼짐 (수동)", "Off (manual)")}
                </button>
              </div>

              <div className="pop-compact-row">
                <span>{t("검증기", "Verifier")}</span>
                <div style={{ display: "flex", gap: 4 }}>
                  <select
                    className="ctrl-select"
                    value={thread.verifier_provider}
                    onChange={(e) => pickVerifierProvider(e.target.value as Provider)}
                  >
                    {providers
                      .filter((p) => p.installed)
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          {shortProvider(p.id)}
                        </option>
                      ))}
                  </select>
                  <select
                    className="ctrl-select"
                    value={thread.verifier_model}
                    onChange={(e) => onUpdateThread({ verifier_model: e.target.value })}
                    style={{ maxWidth: 130 }}
                  >
                    {(verifierInfo?.models ?? []).map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {supportsEffort(thread.verifier_provider) && (
                <EffortSlider
                  label={t("검증 추론 강도", "Verifier effort")}
                  value={thread.verifier_effort || "medium"}
                  onChange={(next) => onUpdateThread({ verifier_effort: next })}
                />
              )}

              <div className="pop-compact-row">
                <span>{t("테스트 실행", "Allow tests")}</span>
                <button
                  type="button"
                  className={`ctrl-toggle ${thread.allow_tests ? "on" : ""}`}
                  onClick={() => onUpdateThread({ allow_tests: !thread.allow_tests })}
                >
                  {thread.allow_tests ? t("허용", "Allowed") : t("차단", "Blocked")}
                </button>
              </div>

              <div className="pop-compact-row">
                <span>{t("REVISE 처리", "On REVISE")}</span>
                <div className="segmented">
                  <button
                    type="button"
                    className={(thread.verify_recipient ?? "agent") === "agent" ? "active" : ""}
                    onClick={() => onUpdateThread({ verify_recipient: "agent" })}
                    title={t(
                      "REVISE 판정 시 주 에이전트에게 자동으로 1회 수정 회송",
                      "Automatically send REVISE feedback back to primary agent once"
                    )}
                  >
                    {t("자동 회송", "Auto-revise")}
                  </button>
                  <button
                    type="button"
                    className={thread.verify_recipient === "user" ? "active" : ""}
                    onClick={() => onUpdateThread({ verify_recipient: "user" })}
                    title={t(
                      "자동 회송 없이 검증 결과만 표시",
                      "Show verification result only without auto-handoff"
                    )}
                  >
                    {t("나만 보기", "Show only")}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      )}

      <div
        ref={boxRef}
        className={`composer-box ${tall ? "is-tall" : ""} ${dragOver ? "drag-over" : ""}`}
        onDragOver={(e) => {
          if (!Array.from(e.dataTransfer.types || []).includes("Files")) return;
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          if (!Array.from(e.dataTransfer.types || []).includes("Files")) return;
          e.preventDefault();
          e.stopPropagation();
          globalDragDepthRef.current = 0;
          setGlobalDragOver(false);
          setDragOver(false);
          const files = extractClipboardFiles(e.dataTransfer);
          if (files.length > 0) {
            void uploadFiles(files);
            textareaRef.current?.focus();
          }
        }}
      >
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          accept={UPLOAD_ACCEPT_ATTR}
          onChange={(e) => {
            if (e.target.files?.length) {
              void uploadFiles(e.target.files);
              e.target.value = "";
            }
          }}
        />

        {previewIndex !== null && previewIndex >= 0 && (
          <ImageLightbox
            images={attachments.filter((a) => a.isImage)}
            index={previewIndex}
            onIndexChange={setPreviewIndex}
            onClose={() => setPreviewIndex(null)}
          />
        )}
        {(attachments.length > 0 || pending.length > 0 || uploadNotice) && (
          <div className="attach-strip">
            {attachments.map((att) => (
              <div key={att.filename} className={`attach-item${att.isImage ? " is-image" : ""}`} title={att.name}>
                {att.isImage ? (
                  <img
                    src={att.url}
                    alt={att.name}
                    className="attach-thumb"
                    decoding="async"
                    onClick={() =>
                      setPreviewIndex(attachments.filter((a) => a.isImage).findIndex((a) => a.filename === att.filename))
                    }
                  />
                ) : (
                  <>
                    <Paperclip size={12} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
                    <span className="attach-name">{att.name}</span>
                  </>
                )}
                <button
                  type="button"
                  className="attach-remove"
                  onClick={() => {
                    retrySendIdRef.current = null;
                    setAttachments((prev) => {
                      const next = prev.filter((x) => x.filename !== att.filename);
                      saveDraftAttachments(currentThreadIdRef.current, next);
                      return next;
                    });
                  }}
                  title={t("첨부 제거", "Remove attachment")}
                >
                  <X size={11} />
                </button>
              </div>
            ))}
            {pending.map((item) =>
              item.status === "uploading" ? (
                <div
                  key={item.id}
                  className={`attach-item attach-pending${item.previewUrl ? " is-image" : ""}`}
                  title={t("올리는 중…", "Uploading...")}
                >
                  {item.previewUrl ? (
                    <img src={item.previewUrl} alt={item.name} className="attach-thumb" decoding="async" />
                  ) : (
                    <>
                      <Paperclip size={12} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
                      <span className="attach-name">{item.name}</span>
                    </>
                  )}
                  <span className="attach-spinner">
                    <Loader2 size={item.previewUrl ? 20 : 13} className="spin" />
                  </span>
                  <button
                    type="button"
                    className="attach-remove"
                    onClick={() => removePending(item)}
                    title={t("업로드 취소", "Cancel upload")}
                    aria-label={t("업로드 취소", "Cancel upload")}
                  >
                    <X size={11} />
                  </button>
                </div>
              ) : (
                <div key={item.id} className="attach-item attach-failed" title={item.name}>
                  <div className="attach-failed-head">
                    {item.previewUrl ? (
                      <img src={item.previewUrl} alt="" className="attach-thumb" decoding="async" />
                    ) : (
                      <Paperclip size={12} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
                    )}
                    <span className="attach-name">{item.name}</span>
                    <button
                      type="button"
                      className="attach-remove"
                      onClick={() => removePending(item)}
                      title={t("첨부 제거", "Remove attachment")}
                    >
                      <X size={11} />
                    </button>
                  </div>
                  <span className="attach-error">{item.error}</span>
                  <button type="button" className="attach-retry" onClick={() => retryUpload(item)}>
                    <RotateCcw size={11} />
                    {t("다시 시도", "Retry")}
                  </button>
                </div>
              )
            )}
            {uploading && (
              <span className="attach-note">{t("사진 올리는 중… 끝나면 보낼 수 있습니다.", "Uploading photos... you can send once they finish.")}</span>
            )}
            {uploadNotice && <span className="attach-note">{uploadNotice}</span>}
          </div>
        )}

        <div className="composer-text">
          <textarea
            ref={textareaRef}
            className="composer-textarea"
            enterKeyHint="enter"
            // A message, not a contact field: iOS offered the home address above the keyboard
            autoComplete="off"
            placeholder={
              thread.compacting
                ? t(
                    "압축 중입니다. 지금 보내면 끝난 뒤 전송됩니다",
                    "Compacting. Messages you send now go out when it finishes"
                  )
                : toPartner
                  ? t(`${vName}에게 할 말`, `Message ${vName}`)
                  : running
                    ? t("하는 일에 덧붙일 말", "Add to what it is doing")
                    : isPair
                      ? t(`${pName}에게 할 말`, `Message ${pName}`)
                      : t("메시지", "Message")
            }
            value={text}
            onChange={handleInput}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            rows={1}
          />
          <button
            type="button"
            className={`flat-icon-btn mic-btn ${voice.recording ? "on" : ""}`}
            disabled={voice.busy}
            aria-pressed={voice.recording}
            aria-label={voice.recording ? t("녹음을 끝내고 받아쓰기", "Stop and write it down") : t("말로 적기", "Dictate")}
            title={voice.recording ? t("녹음을 끝내고 받아쓰기", "Stop and write it down") : t("말로 적기", "Dictate")}
            onClick={onMic}
          >
            {voice.recording ? <Square size={12} fill="currentColor" /> : <Mic size={15} />}
          </button>
        </div>

        {voice.line}
        <div className="composer-bar">
          <div className="composer-controls">
            <button
              type="button"
              className="flat-icon-btn"
              title={t("파일이나 이미지 첨부 (Cmd+V 붙여넣기 가능)", "Attach file or image (Cmd+V supported)")}
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
            >
              <Plus size={15} />
            </button>

            {isPair && (
              <div className="quiet-tabs to-whom" role="group" aria-label={t("받는 쪽", "To")}>
                {[false, true].map((partner) => (
                  <button
                    key={String(partner)}
                    type="button"
                    className={toPartner === partner ? "active" : ""}
                    aria-pressed={toPartner === partner}
                    onClick={() => {
                      setToPartnerIn(partner ? thread.id : "");
                      setOpenPop(null);
                    }}
                  >
                    {t(`${partner ? vName : pName}에게`, `To ${partner ? vName : pName}`)}
                  </button>
                ))}
              </div>
            )}

            <button
              type="button"
              className={`flat-trigger ${openPop === (toPartner ? "verify" : "model") ? "open" : ""}`}
              onClick={() => {
                setBrowseProvider(thread.primary_provider);
                // The second agent is set up with the reviews.
                const pop = toPartner ? "verify" : "model";
                setOpenPop((cur) => (cur === pop ? null : pop));
              }}
            >
              <span className={`dot ${toPartner ? thread.verifier_provider : thread.primary_provider}`} />
              <span className="trigger-label">
                <span className="trigger-maker">{shown.main.match(/^(?:Claude|Gemini(?: [\d.]+)?) (?=\S)/)?.[0]}</span>
                {shown.main.replace(/^(?:Claude|Gemini(?: [\d.]+)?) (?=\S)/, "")}
              </span>
              {(shown.tier || shown.effort) && (
                <span className="model-tier">
                  {t({ Low: "낮음", Medium: "보통", High: "높음", XHigh: "아주 높음", Max: "최대" }[shown.tier || shown.effort] ?? (shown.tier || shown.effort), shown.tier || shown.effort)}
                </span>
              )}
              <ChevronDown size={12} style={{ color: "var(--text-muted)" }} />
            </button>

            {(running || partnerRunning) && runStage && <span className="stage-note">{runStage}</span>}
          </div>

          <div className="composer-right-controls">
            <button
              type="button"
              className={`flat-trigger ${thread.mode === "pair" && thread.auto_verify ? "on" : ""} ${openPop === "verify" ? "open" : ""}`}
              onClick={() => setOpenPop((cur) => (cur === "verify" ? null : "verify"))}
              title={t("자동 검증 및 페어 설정", "Auto-verify and pair settings")}
              aria-label={`${t("자동 검증 및 페어 설정", "Auto-verify and pair settings")}: ${verifyTriggerLabel}`}
            >
              <ShieldCheck size={13} />
              <span className="trigger-label trigger-label-full">{verifyTriggerLabel}</span>
              <span className="trigger-label trigger-label-short">{verifyTriggerShort}</span>
              <ChevronDown size={11} style={{ opacity: 0.7 }} />
            </button>

            {running || partnerRunning ? (
              <>
                {running && !toPartner && (text.trim() || attachments.length > 0) && (
                  <div
                    className="busy-mode-toggle"
                    role="group"
                    aria-label={t("실행 중 메시지 전송 방식", "Send mode while running")}
                  >
                    {(thread.primary_provider === "claude" || thread.primary_provider === "agy") && (
                      <button
                        type="button"
                        className={busySendMode === "steer" ? "active" : ""}
                        onClick={() => selectBusySendMode("steer")}
                        title={t("실행 중인 작업 흐름에 바로 끼워 넣기", "Steer directly into the running turn")}
                      >
                        {t("끼어들기", "Steer")}
                      </button>
                    )}
                    <button
                      type="button"
                      className={
                        busySendMode === "queue" ||
                        (busySendMode === "steer" &&
                          thread.primary_provider !== "claude" &&
                          thread.primary_provider !== "agy")
                          ? "active"
                          : ""
                      }
                      onClick={() => selectBusySendMode("queue")}
                      title={t("현재 턴 종료 후 자동 전송", "Auto-send after current turn finishes")}
                    >
                      {t("대기", "Queue")}
                    </button>
                    <button
                      type="button"
                      className={busySendMode === "interrupt" ? "active" : ""}
                      onClick={() => selectBusySendMode("interrupt")}
                      title={t("현재 작업 중단 후 바로 보내기", "Interrupt current task and send now")}
                    >
                      {t("중단 후 전송", "Interrupt")}
                    </button>
                  </div>
                )}
                {(text.trim() || attachments.length > 0) && (
                  <button
                    type="button"
                    className="send-btn"
                    disabled={uploading}
                    onClick={submit}
                    title={
                      uploading
                        ? t("사진 올리는 중…", "Uploading photos...")
                        : !(toPartner ? partnerRunning : running)
                        ? t("전송 (Enter)", "Send (Enter)")
                        : toPartner
                        ? t(`${vName}의 답이 끝나면 전하기`, `Deliver when ${vName} has answered`)
                        : busySendMode === "interrupt"
                        ? t("중단 후 바로 보내기", "Interrupt and send now")
                        : busySendMode === "steer" &&
                            (thread.primary_provider === "agy" || thread.primary_provider === "claude")
                          ? t("실행 중 바로 끼워 넣기", "Steer into running turn")
                          : t("대기열에 추가", "Add to queue")
                    }
                  >
                    <ArrowUp size={15} />
                  </button>
                )}
                <button
                  type="button"
                  className="stop-btn"
                  onClick={() => onAbort()}
                  title={isPair ? t("둘 다 멈춤 (Esc)", "Stop both (Esc)") : t("실행 중단 (Esc)", "Stop run (Esc)")}
                >
                  <Square size={12} fill="currentColor" />
                </button>
              </>
            ) : (
              <button
                type="button"
                className="send-btn"
                disabled={uploading || (!text.trim() && attachments.length === 0)}
                onClick={submit}
                title={uploading ? t("사진 올리는 중…", "Uploading photos...") : t("전송 (Enter)", "Send (Enter)")}
              >
                <ArrowUp size={15} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});
