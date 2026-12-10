import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FileCode2,
  FileImage,
  FileText,
  Folder,
  GitBranch,
  Maximize2,
  Minimize2,
  Plus,
  RefreshCw,
  RotateCcw,
  Smartphone,
  Sparkles,
  X,
} from "lucide-react";
import { api } from "../api";
import { type Lang, tr, useI18n } from "../i18n";
import { BrowserPane } from "./BrowserPane";
import { DocumentPreview, type InlineArtifactPayload, type PreviewFileData } from "./DocumentPreview";
import { openFileContextMenu, resolveAbsPath } from "./FileContextMenu";
import type {
  ClaudeCodeImportPreview,
  ClaudePermMode,
  GitSnapshot,
  HealthInfo,
  IdleCompactSettings,
  LocalClaudeSessionSummary,
  ProjectEnvReport,
  ProjectRecord,
  ProjectWorkspaceDetails,
  Provider,
  SubagentSummary,
  ThreadArtifactItem,
  ThreadContextReport,
  ThreadRecord,
} from "../types";

const LazyTerminalPane = React.lazy(() => import("./TerminalPane"));

export type RightDrawerTab = "files" | "browser" | "terminal" | "diff" | "env" | "session";

function shortProvider(p: Provider): string {
  return p === "claude" ? "Claude" : p === "codex" ? "Codex" : "Neon";
}

function formatTokens(n: number, lang: Lang): string {
  if (lang === "en") {
    if (n >= 1_000_000) {
      return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
    }
    if (n >= 1_000) {
      return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, "")}k`;
    }
    return String(n);
  }
  if (n >= 10_000) {
    const man = n / 10_000;
    return man >= 100 ? `${Math.round(man)}만` : `${man.toFixed(1).replace(/\.0$/, "")}만`;
  }
  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}천`;
  }
  return String(n);
}

function formatRelativeDate(iso: string | null | undefined, lang: Lang): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffMs = Date.now() - ts;
  const days = Math.floor(diffMs / 86_400_000);
  if (days <= 0) {
    const hours = Math.floor(diffMs / 3_600_000);
    if (hours <= 0) return tr("방금 전", "just now", lang);
    return tr(`${hours}시간 전`, `${hours}h ago`, lang);
  }
  if (days === 1) return tr("어제", "yesterday", lang);
  if (days === 2) return tr("그저께", "2 days ago", lang);
  return tr(`${days}일 전`, `${days} days ago`, lang);
}

const SEGMENT_EN_LABELS: Record<string, string> = {
  messages: "Messages",
  mcp_tools: "MCP tools",
  system_tools: "System tools",
  memory: "Memory & instructions",
  system_prompt: "System prompt",
  cache_read: "Cached context",
  fresh_input: "Fresh input",
  free: "Free space",
};

function formatSegmentLabel(key: string, label: string, lang: Lang): string {
  if (lang !== "en") return label;
  return SEGMENT_EN_LABELS[key] || label;
}

function formatRuleLabel(label: string, lang: Lang): string {
  if (lang !== "en") return label;
  return label
    .replace(/^전역\s+/, "Global ")
    .replace(/^프로젝트\s+/, "Project ")
    .replace(/^도구 매뉴얼\s+/, "Tool guide ");
}

function fileIcon(filePath: string) {
  const lower = filePath.toLowerCase();
  if (/\.(png|jpg|jpeg|gif|webp|svg|ico)$/.test(lower)) {
    return <FileImage size={12} style={{ flexShrink: 0, color: "var(--accent)" }} />;
  }
  if (/\.(md|mdx|markdown|txt|pdf)$/.test(lower)) {
    return <FileText size={12} style={{ flexShrink: 0, color: "var(--accent)" }} />;
  }
  return <FileCode2 size={12} style={{ flexShrink: 0, color: "var(--text-muted)" }} />;
}

interface RightDrawerProps {
  project: ProjectRecord;
  thread: ThreadRecord;
  theme: "light" | "dark";
  health: HealthInfo | null;
  git: GitSnapshot | null;
  env: ProjectEnvReport | null;
  activeTab: RightDrawerTab;
  onTabChange: (tab: RightDrawerTab) => void;
  drawerWidth: number;
  onDrawerWidthChange: (width: number) => void;
  previewRequest?: { path: string; lineHint?: string; nonce: number } | null;
  artifactRequest?: InlineArtifactPayload | null;
  browserRequest?: { url: string; nonce: number } | null;
  onPreviewFileChange?: (next: { path: string; lineHint?: string } | null) => void;
  onClearArtifact?: () => void;
  onBrowserUrlChange?: (url: string | null) => void;
  subagents?: SubagentSummary[];
  focusedSubagentId?: string | null;
  detectedUrls: string[];
  onRefreshGit: () => void;
  onRefreshEnv: () => void;
  onUpdateThread: (patch: { claude_perm_mode?: ClaudePermMode }) => void;
  onRenameThread?: (title: string) => Promise<void>;
  onAutoTitleThread?: () => Promise<void>;
  onResetSession: (role: "primary" | "verifier" | "both") => Promise<void>;
  onRunSkill?: (prompt: string) => void;
  onCompactSession?: () => Promise<void>;
  onForkClaude: (role: "primary" | "verifier", sourceSid: string) => Promise<void>;
  onClose: () => void;
  mobileVisible?: boolean;
}

export function RightDrawer({
  project,
  thread,
  theme,
  health,
  git,
  env,
  activeTab,
  onTabChange,
  drawerWidth,
  onDrawerWidthChange,
  previewRequest,
  artifactRequest,
  browserRequest,
  onPreviewFileChange,
  onClearArtifact,
  onBrowserUrlChange,
  subagents = [],
  focusedSubagentId = null,
  detectedUrls,
  onRefreshGit,
  onRefreshEnv,
  onUpdateThread,
  onRenameThread,
  onAutoTitleThread,
  onResetSession,
  onRunSkill,
  onCompactSession,
  onForkClaude,
  onClose,
  mobileVisible = true,
}: RightDrawerProps) {
  const { lang, t } = useI18n();
  const asideRef = useRef<HTMLElement | null>(null);
  const edgeDragRef = useRef<{
    startX: number;
    startY: number;
    lastX: number;
    lastT: number;
    vx: number;
    locked: boolean;
    aborted: boolean;
  } | null>(null);
  const tab = activeTab;
  const setTab = onTabChange;
  const [forkSid, setForkSid] = useState("");
  const [forkMsg, setForkMsg] = useState("");
  const [titleDraft, setTitleDraft] = useState(thread.title);
  const [titleBusy, setTitleBusy] = useState(false);
  const [copiedRemote, setCopiedRemote] = useState(false);

  useEffect(() => {
    setTitleDraft(thread.title);
  }, [thread.id, thread.title]);
  const [localSessions, setLocalSessions] = useState<LocalClaudeSessionSummary[]>([]);
  const [fileQuery, setFileQuery] = useState("");
  const [projectFiles, setProjectFiles] = useState<string[]>([]);
  const [selectedFile, setSelectedFile] = useState<PreviewFileData | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [browserUrl, setBrowserUrl] = useState<string | undefined>(() => browserRequest?.url);
  const loadedPreviewKeyRef = useRef<string | null>(null);
  const [ctxReport, setCtxReport] = useState<ThreadContextReport | null>(null);
  const [ctxLoading, setCtxLoading] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [idleCompact, setIdleCompact] = useState<IdleCompactSettings | null>(null);
  const [idleCompactSaving, setIdleCompactSaving] = useState(false);
  const [workspace, setWorkspace] = useState<ProjectWorkspaceDetails | null>(null);
  const [artifacts, setArtifacts] = useState<ThreadArtifactItem[]>([]);
  const [addingDir, setAddingDir] = useState(false);
  const [newDirInput, setNewDirInput] = useState("");
  const [editingInstr, setEditingInstr] = useState<"claude_md" | "custom" | null>(null);
  const [instrDraft, setInstrDraft] = useState("");
  const [instrSaving, setInstrSaving] = useState(false);
  const [memoriesOpen, setMemoriesOpen] = useState(false);
  const [connectorsExpanded, setConnectorsExpanded] = useState(false);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [skillsList, setSkillsList] = useState<
    Array<{
      name: string;
      description: string;
      providers: Array<"claude" | "agy">;
      source: "custom" | "plugin" | "project";
      invocation: "auto" | "manual";
      path: string;
    }>
  >([]);
  const [skillFilter, setSkillFilter] = useState<"all" | "custom" | "plugin" | "project">("all");
  const [skillQuery, setSkillQuery] = useState("");
  const [selectedSkill, setSelectedSkill] = useState<string | null>(null);
  const [skillArgs, setSkillArgs] = useState("");
  const [rulesOpen, setRulesOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [expandedSubagentId, setExpandedSubagentId] = useState<string | null>(focusedSubagentId);
  const [importPreview, setImportPreview] = useState<ClaudeCodeImportPreview | null>(null);

  useEffect(() => {
    if (focusedSubagentId) setExpandedSubagentId(focusedSubagentId);
  }, [focusedSubagentId]);
  const [importMsg, setImportMsg] = useState("");
  const [importing, setImporting] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [showFullDiff, setShowFullDiff] = useState(false);
  const prevWidthRef = useRef<number>(drawerWidth);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
    };
  }, []);

  useEffect(() => {
    setShowFullDiff(false);
  }, [thread.id, git?.diff]);

  const claudeRole: "primary" | "verifier" =
    thread.verifier_provider === "claude" ? "verifier" : "primary";

  const activeCwd = thread.worktree_path || project.cwd;

  const loadContext = useCallback(() => {
    setCtxLoading(true);
    void api
      .getThreadContext(thread.id)
      .then((r) => setCtxReport(r.context))
      .catch(() => setCtxReport(null))
      .finally(() => setCtxLoading(false));
    void api
      .getIdleCompactSettings()
      .then((r) => setIdleCompact(r.settings))
      .catch(() => {});
  }, [thread.id]);

  const handleIdleCompactPreset = async (value: string) => {
    setIdleCompactSaving(true);
    try {
      if (value === "off") {
        const res = await api.updateIdleCompactSettings({ enabled: false });
        setIdleCompact(res.settings);
      } else {
        const [minStr, tokStr] = value.split(":");
        const idleMinutes = Number(minStr);
        const minTokens = Number(tokStr);
        if (Number.isFinite(idleMinutes) && Number.isFinite(minTokens)) {
          const res = await api.updateIdleCompactSettings({ enabled: true, idleMinutes, minTokens });
          setIdleCompact(res.settings);
        }
      }
    } finally {
      setIdleCompactSaving(false);
    }
  };

  const loadWorkspaceAndArtifacts = useCallback(() => {
    void api
      .getProjectWorkspace(project.id)
      .then((r) => setWorkspace(r.workspace))
      .catch(() => setWorkspace(null));
    void api
      .getThreadArtifacts(thread.id)
      .then((r) => setArtifacts(r.artifacts))
      .catch(() => setArtifacts([]));
    void api
      .listSkills(project.id)
      .then((r) => setSkillsList(r.skills))
      .catch(() => setSkillsList([]));
  }, [project.id, thread.id]);

  useEffect(() => {
    if (tab === "session") {
      void api
        .listClaudeSessions(project.id)
        .then((r) => setLocalSessions(r.sessions))
        .catch(() => setLocalSessions([]));
    } else if (tab === "env") {
      loadContext();
      loadWorkspaceAndArtifacts();
    }
  }, [tab, project.id, thread.id, thread.primary_sid, thread.updated_at, loadContext, loadWorkspaceAndArtifacts]);

  // Debounce project file listing so typing in the search box does not spawn git ls-files per keystroke
  useEffect(() => {
    if (tab !== "files") return;
    let cancelled = false;
    const delay = fileQuery.trim() ? 150 : 0;
    const timer = setTimeout(() => {
      void api
        .listProjectFiles(project.id, fileQuery)
        .then((r) => {
          if (!cancelled) setProjectFiles(r.files);
        })
        .catch(() => {
          if (!cancelled) setProjectFiles([]);
        });
    }, delay);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [tab, project.id, fileQuery]);

  const handleAddExtraDir = async () => {
    const dir = newDirInput.trim();
    if (!dir || !workspace) return;
    const next = Array.from(new Set([...workspace.extraDirs, dir]));
    await api.updateProject(project.id, { extra_dirs: next });
    setNewDirInput("");
    setAddingDir(false);
    loadWorkspaceAndArtifacts();
  };

  const handleRemoveExtraDir = async (dir: string) => {
    if (!workspace) return;
    const next = workspace.extraDirs.filter((d) => d !== dir);
    await api.updateProject(project.id, { extra_dirs: next });
    loadWorkspaceAndArtifacts();
  };

  const handleSaveInstructions = async () => {
    if (!editingInstr) return;
    setInstrSaving(true);
    try {
      if (editingInstr === "claude_md") {
        await api.saveProjectClaudeMd(project.id, instrDraft);
      } else {
        await api.updateProject(project.id, { instructions: instrDraft });
      }
      setEditingInstr(null);
      loadWorkspaceAndArtifacts();
      onRefreshEnv();
    } finally {
      setInstrSaving(false);
    }
  };

  const handlePreviewImport = async () => {
    setImportMsg("");
    const res = await api.previewClaudeCodeImport();
    setImportPreview(res.preview);
  };

  const handleRunImport = async () => {
    setImporting(true);
    setImportMsg("");
    try {
      const res = await api.runClaudeCodeImport({
        importPresets: true,
        importExtraFolders: true,
        importSchedules: true,
      });
      const parts = [
        res.importedProjects.length > 0
          ? t(`프로젝트 ${res.importedProjects.length}개`, `${res.importedProjects.length} projects`)
          : "",
        res.updatedExtras.length > 0
          ? t(`연결 폴더 ${res.updatedExtras.length}건`, `${res.updatedExtras.length} linked folders`)
          : "",
        res.importedSchedules.length > 0
          ? t(`예약 작업 ${res.importedSchedules.length}개`, `${res.importedSchedules.length} schedules`)
          : "",
      ].filter(Boolean);
      setImportMsg(
        parts.length > 0
          ? t(`가져오기 완료: ${parts.join(", ")}`, `Import complete: ${parts.join(", ")}`)
          : t("이미 모든 Claude Code 항목이 반영되어 있습니다.", "All Claude Code items are already imported.")
      );
      loadWorkspaceAndArtifacts();
    } catch (ex) {
      setImportMsg(ex instanceof Error ? ex.message : t("가져오기 실패", "Import failed"));
    } finally {
      setImporting(false);
    }
  };

  const openFilePreview = useCallback(
    async (rawTarget: string, lineHint?: string, opts?: { syncParent?: boolean; switchTab?: boolean }) => {
      const cleaned = rawTarget.trim();
      if (!cleaned) return;
      const syncParent = opts?.syncParent ?? true;
      const switchTab = opts?.switchTab ?? true;
      const isAbs = cleaned.startsWith("/") || cleaned.startsWith("~/");
      setFileLoading(true);
      if (switchTab) {
        setTab("files");
      }
      loadedPreviewKeyRef.current = `${cleaned}\0${lineHint ?? ""}`;
      if (syncParent) {
        lastPreviewNonceRef.current = lastPreviewNonceRef.current ?? 0;
        onPreviewFileChange?.({ path: cleaned, lineHint });
      }
      try {
        const res = isAbs
          ? await api.readLocalFile(cleaned)
          : await api.getProjectFile(project.id, cleaned);
        setSelectedFile({
          path: res.path,
          absPath: res.absPath,
          size: res.size,
          kind: res.kind ?? "text",
          truncated: res.truncated,
          redacted: res.redacted,
          content: res.content,
          rawUrl: res.rawUrl,
          lineHint,
        });
      } catch (ex) {
        setSelectedFile({
          path: cleaned,
          kind: "text",
          content: ex instanceof Error ? ex.message : tr("파일을 불러오지 못했습니다.", "Failed to load file."),
        });
      } finally {
        setFileLoading(false);
      }
    },
    [project.id, setTab, onPreviewFileChange]
  );

  const lastPreviewNonceRef = useRef<number | null>(null);
  const lastArtifactNonceRef = useRef<number | null>(null);

  useEffect(() => {
    if (!artifactRequest) {
      lastArtifactNonceRef.current = null;
      return;
    }
    if (lastArtifactNonceRef.current === artifactRequest.nonce) return;
    lastArtifactNonceRef.current = artifactRequest.nonce;
    loadedPreviewKeyRef.current = null;
    lastPreviewNonceRef.current = null;
    setFileLoading(false);
    setSelectedFile({
      path: artifactRequest.title,
      kind: artifactRequest.kind,
      virtual: true,
      size: new Blob([artifactRequest.content]).size,
      content: artifactRequest.content,
    });
  }, [artifactRequest]);

  useEffect(() => {
    if (!previewRequest?.path) {
      loadedPreviewKeyRef.current = null;
      lastPreviewNonceRef.current = null;
      if (!artifactRequest) setSelectedFile(null);
      return;
    }
    const key = `${previewRequest.path}\0${previewRequest.lineHint ?? ""}`;
    if (
      loadedPreviewKeyRef.current === key &&
      lastPreviewNonceRef.current === previewRequest.nonce
    ) {
      return;
    }
    lastPreviewNonceRef.current = previewRequest.nonce;
    void openFilePreview(previewRequest.path, previewRequest.lineHint, {
      syncParent: false,
      switchTab: false,
    });
  }, [previewRequest?.nonce, previewRequest?.path, previewRequest?.lineHint, openFilePreview]);

  useEffect(() => {
    if (!browserRequest?.url) return;
    setBrowserUrl(browserRequest.url);
  }, [browserRequest?.nonce, browserRequest?.url]);

  const handleBrowserPaneUrlChange = useCallback(
    (url: string) => {
      setBrowserUrl(url);
      onBrowserUrlChange?.(url);
    },
    [onBrowserUrlChange]
  );

  // Sort markdown docs to top when no search query so docs are 1 click away
  const sortedProjectFiles = useMemo(() => {
    if (fileQuery.trim()) return projectFiles;
    const docs: string[] = [];
    const others: string[] = [];
    for (const f of projectFiles) {
      if (/\.(md|mdx|markdown|pdf|html)$/i.test(f)) docs.push(f);
      else others.push(f);
    }
    return [...docs, ...others];
  }, [projectFiles, fileQuery]);

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    resizeCleanupRef.current?.();
    const startX = e.clientX;
    const startW = drawerWidth;
    const onMove = (ev: MouseEvent) => {
      const delta = startX - ev.clientX;
      const maxW = Math.max(420, Math.floor(window.innerWidth * 0.72));
      const next = Math.max(320, Math.min(maxW, startW + delta));
      onDrawerWidthChange(next);
    };
    const cleanup = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", cleanup);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      if (resizeCleanupRef.current === cleanup) resizeCleanupRef.current = null;
    };
    resizeCleanupRef.current = cleanup;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", cleanup);
  };

  const toggleExpand = () => {
    if (expanded) {
      onDrawerWidthChange(prevWidthRef.current || 480);
      setExpanded(false);
    } else {
      prevWidthRef.current = drawerWidth;
      onDrawerWidthChange(Math.max(640, Math.floor(window.innerWidth * 0.56)));
      setExpanded(true);
    }
  };

  const doFork = async (sid: string) => {
    if (!sid.trim()) return;
    setForkMsg("");
    try {
      await onForkClaude(claudeRole, sid.trim());
      setForkMsg(
        t(
          `복제 예약 완료(${sid.slice(0, 8)}): 다음 Claude 턴에 원본 손상 없이 복제됩니다.`,
          `Fork queued (${sid.slice(0, 8)}): will fork without modifying the original on the next Claude turn.`
        )
      );
      setForkSid("");
    } catch (ex) {
      setForkMsg(ex instanceof Error ? ex.message : t("포크 예약 실패", "Failed to queue fork"));
    }
  };

  const isFullHeightPane =
    tab === "browser" || tab === "terminal" || (tab === "files" && selectedFile !== null);

  const handleDrawerTouchStart = (e: React.TouchEvent<HTMLElement>) => {
    if (window.innerWidth > 768 || e.touches.length !== 1) return;
    const t = e.touches[0];
    if (t.clientX > 36) {
      edgeDragRef.current = null;
      return;
    }
    const now = performance.now();
    edgeDragRef.current = {
      startX: t.clientX,
      startY: t.clientY,
      lastX: t.clientX,
      lastT: now,
      vx: 0,
      locked: false,
      aborted: false,
    };
  };

  const handleDrawerTouchMove = (e: React.TouchEvent<HTMLElement>) => {
    const drag = edgeDragRef.current;
    if (!drag || drag.aborted || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - drag.startX;
    const dy = t.clientY - drag.startY;
    if (!drag.locked) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      if (dx <= 0 || Math.abs(dy) > Math.abs(dx) * 0.9) {
        drag.aborted = true;
        return;
      }
      drag.locked = true;
      const el = asideRef.current;
      if (el) el.dataset.dragging = "1";
    }
    const now = performance.now();
    const dt = now - drag.lastT;
    if (dt > 0) {
      drag.vx = 0.65 * ((t.clientX - drag.lastX) / dt) + 0.35 * drag.vx;
      drag.lastX = t.clientX;
      drag.lastT = now;
    }
    const clampedX = Math.max(0, dx);
    const el = asideRef.current;
    if (el) {
      el.style.transform = `translate3d(${clampedX}px, 0, 0)`;
    }
  };

  const finishDrawerTouch = (e: React.TouchEvent<HTMLElement>) => {
    const drag = edgeDragRef.current;
    edgeDragRef.current = null;
    if (!drag || !drag.locked) return;
    const el = asideRef.current;
    const touch = e.changedTouches[0];
    const dx = touch ? Math.max(0, touch.clientX - drag.startX) : 0;
    const panelW = el?.offsetWidth || window.innerWidth || 390;
    const shouldClose = dx >= panelW * 0.28 || (dx > 24 && drag.vx > 0.35);
    if (el) {
      delete el.dataset.dragging;
      el.style.transform = "";
    }
    if (shouldClose) {
      onClose();
    }
  };

  return (
    <aside
      ref={asideRef}
      className={`right-drawer ${mobileVisible ? "is-open" : "is-closing"}`}
      style={{ width: drawerWidth }}
      onTouchStart={handleDrawerTouchStart}
      onTouchMove={handleDrawerTouchMove}
      onTouchEnd={finishDrawerTouch}
      onTouchCancel={finishDrawerTouch}
    >
      <div
        className="drawer-resizer"
        onMouseDown={startResize}
        title={t("드래그해서 너비 조절", "Drag to resize")}
        role="separator"
        aria-orientation="vertical"
      />
      <div className="drawer-header">
        <div className="drawer-underline-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === "files"} className={tab === "files" ? "active" : ""} onClick={() => setTab("files")}>
            {t("문서", "Files")}
          </button>
          <button type="button" role="tab" aria-selected={tab === "browser"} className={tab === "browser" ? "active" : ""} onClick={() => setTab("browser")}>
            {t("브라우저", "Browser")}
          </button>
          <button type="button" role="tab" aria-selected={tab === "terminal"} className={tab === "terminal" ? "active" : ""} onClick={() => setTab("terminal")}>
            {t("터미널", "Terminal")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "diff"}
            className={tab === "diff" ? "active" : ""}
            onClick={() => {
              setTab("diff");
              onRefreshGit();
            }}
          >
            Diff
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "env"}
            className={tab === "env" ? "active" : ""}
            onClick={() => {
              setTab("env");
              onRefreshEnv();
            }}
          >
            {t("환경", "Env")}
          </button>
          <button type="button" role="tab" aria-selected={tab === "session"} className={tab === "session" ? "active" : ""} onClick={() => setTab("session")}>
            {t("세션", "Session")}
          </button>
        </div>
        <div style={{ display: "flex", gap: 2, flexShrink: 0 }}>
          {tab === "diff" && (
            <button type="button" className="icon-btn" title={t("Diff 새로고침", "Refresh diff")} onClick={onRefreshGit}>
              <RefreshCw size={13} />
            </button>
          )}
          {tab === "env" && (
            <button
              type="button"
              className="icon-btn"
              title={t("환경과 컨텍스트 새로고침", "Refresh environment & context")}
              onClick={() => {
                onRefreshEnv();
                loadContext();
                loadWorkspaceAndArtifacts();
              }}
            >
              <RefreshCw size={13} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn desktop-only-btn"
            title={expanded ? t("원래 너비로", "Restore width") : t("넓게 보기", "Expand drawer")}
            onClick={toggleExpand}
          >
            {expanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
          <button type="button" className="icon-btn" title={t("닫기 (Cmd+D)", "Close (Cmd+D)")} onClick={onClose}>
            <X size={14} />
          </button>
        </div>
      </div>

      <div className={`drawer-body ${isFullHeightPane ? "full-pane" : ""}`}>
        {tab === "files" && (
          selectedFile ? (
            <DocumentPreview
              file={selectedFile}
              loading={fileLoading}
              theme={theme}
              onBack={() => {
                loadedPreviewKeyRef.current = null;
                lastPreviewNonceRef.current = null;
                lastArtifactNonceRef.current = null;
                setSelectedFile(null);
                onPreviewFileChange?.(null);
                onClearArtifact?.();
              }}
              onRefresh={() =>
                void openFilePreview(selectedFile.absPath || selectedFile.path, selectedFile.lineHint, {
                  syncParent: false,
                  switchTab: false,
                })
              }
              onOpenFilePath={(p) => void openFilePreview(p)}
              onOpenBrowserUrl={(url) => {
                setBrowserUrl(url);
                onBrowserUrlChange?.(url);
                setTab("browser");
              }}
            />
          ) : (
            <div className="drawer-section">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const q = fileQuery.trim();
                  if (q.startsWith("/") || q.startsWith("~/")) {
                    void openFilePreview(q);
                  } else if (sortedProjectFiles.length > 0) {
                    void openFilePreview(sortedProjectFiles[0]);
                  }
                }}
              >
                <input
                  type="text"
                  className="inline-input"
                  placeholder={t(
                    "파일 검색 또는 절대경로 입력 (예: README.md, ~/...)",
                    "Search files or enter absolute path (e.g. README.md, ~/...)"
                  )}
                  value={fileQuery}
                  onChange={(e) => setFileQuery(e.target.value)}
                />
              </form>
              <div className="fork-list">
                {sortedProjectFiles.slice(0, 80).map((f) => (
                  <button
                    key={f}
                    type="button"
                    className="fork-item"
                    onClick={() => void openFilePreview(f)}
                    onContextMenu={(e) =>
                      openFileContextMenu(e, {
                        absPath: resolveAbsPath(activeCwd, f),
                        relPath: f,
                        onPreview: () => void openFilePreview(f),
                      })
                    }
                    title={f}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                      {fileIcon(f)}
                      <span className="thread-item-title">{f}</span>
                    </span>
                  </button>
                ))}
                {sortedProjectFiles.length === 0 && (
                  <div style={{ color: "var(--text-muted)", fontSize: 12 }}>
                    {t(
                      "일치하는 파일이 없습니다. 절대경로(`/Users/...`) 입력 후 Enter로도 바로 열 수 있습니다.",
                      "No matching files. You can also enter an absolute path (`/Users/...`) and press Enter."
                    )}
                  </div>
                )}
              </div>
            </div>
          )
        )}

        {tab === "browser" && (
          <BrowserPane
            initialUrl={browserUrl}
            detectedUrls={detectedUrls}
            onUrlChange={handleBrowserPaneUrlChange}
          />
        )}

        {tab === "terminal" && (
          <Suspense
            fallback={
              <div className="doc-preview-empty">{t("터미널 모듈을 불러오는 중...", "Loading terminal module...")}</div>
            }
          >
            <LazyTerminalPane
              projectId={project.id}
              threadId={thread.id}
              cwd={activeCwd}
              theme={theme}
            />
          </Suspense>
        )}

        {tab === "diff" && (
          <>
            <div className="drawer-section">
              <h3>{t("저장소 상태", "Repository status")}</h3>
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6 }}>
                <GitBranch size={14} />
                <span>{git?.isGit ? git.branch : t("git 저장소 아님", "Not a git repository")}</span>
                {git?.isGit && (
                  <span style={{ color: "var(--text-muted)" }}>
                    ({t(`변경 ${git.changedFiles.length}개`, `${git.changedFiles.length} changed`)})
                  </span>
                )}
              </div>
              <div style={{ fontSize: 12, color: "var(--text-muted)", wordBreak: "break-all" }}>
                {activeCwd}
              </div>
            </div>

            {git?.isGit && git.changedFiles.length > 0 && (
              <div className="drawer-section">
                <h3>{t("변경 파일 (클릭해 미리보기)", "Changed files (click to preview)")}</h3>
                <div className="fork-list">
                  {git.changedFiles.map((line) => {
                    const filePath = line.replace(/^[A-Z? ]{2,3}\s+/, "").trim();
                    return (
                      <button
                        key={line}
                        type="button"
                        className="fork-item"
                        onClick={() => void openFilePreview(filePath)}
                        onContextMenu={(e) =>
                          openFileContextMenu(e, {
                            absPath: resolveAbsPath(activeCwd, filePath),
                            relPath: filePath,
                            onPreview: () => void openFilePreview(filePath),
                          })
                        }
                        title={filePath}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                          {fileIcon(filePath)}
                          <span className="thread-item-title">{line}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="drawer-section">
              <h3>Unified Diff</h3>
              {git?.diff ? (
                (() => {
                  const allLines = git.diff.split("\n");
                  const MAX_DIFF_LINES = 1200;
                  const truncatedDiff = !showFullDiff && allLines.length > MAX_DIFF_LINES;
                  const visibleLines = truncatedDiff ? allLines.slice(0, MAX_DIFF_LINES) : allLines;
                  return (
                    <>
                      <pre className="diff-pre">
                        {visibleLines.map((line, i) => {
                          const cls =
                            line.startsWith("+") && !line.startsWith("+++")
                              ? "diff-line-add"
                              : line.startsWith("-") && !line.startsWith("---")
                                ? "diff-line-del"
                                : line.startsWith("@@")
                                  ? "diff-line-hunk"
                                  : "";
                          return (
                            <span key={i} className={cls}>
                              {line}
                              {"\n"}
                            </span>
                          );
                        })}
                      </pre>
                      {truncatedDiff && (
                        <button
                          type="button"
                          className="env-more-btn"
                          style={{ marginLeft: 0, marginTop: 6 }}
                          onClick={() => setShowFullDiff(true)}
                        >
                          {t(
                            `나머지 ${allLines.length - MAX_DIFF_LINES}줄 더 보기`,
                            `Show ${allLines.length - MAX_DIFF_LINES} more lines`
                          )}
                        </button>
                      )}
                    </>
                  );
                })()
              ) : (
                <div style={{ color: "var(--text-muted)" }}>
                  {t("작업 트리에 변경 사항이 없습니다.", "No changes in working tree.")}
                </div>
              )}
            </div>
          </>
        )}

        {tab === "env" && (
          <>
            {subagents.length > 0 && (
              <div className="drawer-section ws-panel">
                <div className="ctx-panel-head">
                  <h3 style={{ margin: 0 }}>
                    {t(
                      `하위 에이전트 (실행 중 ${subagents.filter((s) => s.status === "running").length} / 전체 ${subagents.length})`,
                      `Subagents (${subagents.filter((s) => s.status === "running").length} running / ${subagents.length} total)`
                    )}
                  </h3>
                </div>
                <div className="subagent-panel-list">
                  {subagents.map((sa) => {
                    const isOpen = expandedSubagentId === sa.id;
                    return (
                      <div key={sa.id} className={`subagent-panel-item ${sa.status}`}>
                        <button
                          type="button"
                          className="subagent-panel-head"
                          onClick={() => setExpandedSubagentId(isOpen ? null : sa.id)}
                        >
                          <span
                            className={`dot ${
                              sa.status === "running"
                                ? "running"
                                : sa.status === "error"
                                  ? "waiting"
                                  : thread.primary_provider
                            }`}
                          />
                          <span className="subagent-panel-role">{sa.role}</span>
                          <span className={`subagent-panel-badge ${sa.status}`}>
                            {sa.status === "running"
                              ? t("실행 중", "Running")
                              : sa.status === "error"
                                ? t("오류", "Error")
                                : t("완료", "Done")}
                          </span>
                        </button>
                        <div className="subagent-panel-task">{sa.task}</div>
                        {isOpen && sa.prompt && <pre className="subagent-panel-prompt">{sa.prompt}</pre>}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="drawer-section ws-panel">
              <div className="ctx-panel-head">
                <h3 style={{ margin: 0 }}>{t("환경", "Environment")}</h3>
                <button
                  type="button"
                  className="mini-btn"
                  onClick={() => setAddingDir((v) => !v)}
                  title={t("Claude --add-dir로 추가 폴더 연결", "Link additional folder via Claude --add-dir")}
                >
                  <Plus size={11} />
                  <span>{t("폴더 추가", "Add folder")}</span>
                </button>
              </div>

              <div
                className="ws-item"
                title={activeCwd}
                onContextMenu={(e) => openFileContextMenu(e, { absPath: activeCwd, name: project.name })}
              >
                <Folder size={13} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                <span className="ws-item-name" style={{ fontWeight: 500 }}>{project.name}</span>
                {git?.isGit && (
                  <span className="ws-branch">
                    <GitBranch size={11} style={{ marginRight: 3, verticalAlign: "-1px" }} />
                    {git.branch}
                  </span>
                )}
              </div>

              {(workspace?.extraDirs ?? []).map((dir) => {
                const base = dir.split("/").pop() || dir;
                return (
                  <div
                    key={dir}
                    className="ws-item"
                    title={dir}
                    onContextMenu={(e) => openFileContextMenu(e, { absPath: dir, name: base })}
                  >
                    <Folder size={13} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                    <span className="ws-item-name">{base}</span>
                    <button
                      type="button"
                      className="icon-btn ws-rm-btn"
                      title={t("연결 해제", "Unlink")}
                      onClick={() => void handleRemoveExtraDir(dir)}
                    >
                      <X size={11} />
                    </button>
                  </div>
                );
              })}

              {addingDir && (
                <form
                  className="ws-add-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleAddExtraDir();
                  }}
                >
                  <input
                    type="text"
                    className="inline-input"
                    style={{ marginBottom: 0 }}
                    placeholder={t(
                      "연결할 폴더 경로 (예: ~/Desktop/Projects/...)",
                      "Folder path to link (e.g. ~/Desktop/Projects/...)"
                    )}
                    value={newDirInput}
                    onChange={(e) => setNewDirInput(e.target.value)}
                    autoFocus
                  />
                  <button type="submit" className="mini-btn" disabled={!newDirInput.trim()}>
                    {t("연결", "Link")}
                  </button>
                </form>
              )}

              <div className="ws-item-row">
                <span className="ws-item-left">
                  <FileText size={13} style={{ color: "var(--text-muted)" }} />
                  <span>{t("지침 (CLAUDE.md)", "Instructions (CLAUDE.md)")}</span>
                </span>
                <div style={{ display: "flex", gap: 4 }}>
                  {workspace?.claudeMdExists && (
                    <button
                      type="button"
                      className="mini-btn"
                      onClick={() => void openFilePreview(workspace.claudeMdPath)}
                    >
                      {t("보기", "View")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="mini-btn"
                    onClick={() => {
                      setEditingInstr("claude_md");
                      setInstrDraft(workspace?.claudeMdContent || "");
                    }}
                  >
                    {workspace?.claudeMdExists ? t("편집", "Edit") : t("추가", "Add")}
                  </button>
                </div>
              </div>

              <div className="ws-item-row">
                <span className="ws-item-left">
                  <FileCode2 size={13} style={{ color: "var(--text-muted)" }} />
                  <span>{t("추가 시스템 지침", "Extra system instructions")}</span>
                </span>
                <button
                  type="button"
                  className="mini-btn"
                  onClick={() => {
                    setEditingInstr("custom");
                    setInstrDraft(workspace?.instructions || "");
                  }}
                >
                  {workspace?.instructions ? t("편집", "Edit") : t("추가", "Add")}
                </button>
              </div>

              {editingInstr && (
                <div className="ws-editor">
                  <div className="ws-editor-label">
                    {editingInstr === "claude_md"
                      ? `CLAUDE.md (${workspace?.claudeMdPath})`
                      : t(
                          "프로젝트 추가 시스템 지침 (--append-system-prompt)",
                          "Project extra system instructions (--append-system-prompt)"
                        )}
                  </div>
                  <textarea
                    className="ws-textarea"
                    rows={6}
                    value={instrDraft}
                    onChange={(e) => setInstrDraft(e.target.value)}
                    placeholder={t(
                      "이 프로젝트에서 에이전트가 항상 따를 지침을 입력하세요.",
                      "Enter instructions that the agent should always follow in this project."
                    )}
                  />
                  <div style={{ display: "flex", gap: 6, justifyContent: "flex-end", marginTop: 6 }}>
                    <button type="button" className="mini-btn" onClick={() => setEditingInstr(null)}>
                      {t("취소", "Cancel")}
                    </button>
                    <button
                      type="button"
                      className="primary-btn"
                      style={{ padding: "4px 10px", fontSize: 11.5 }}
                      disabled={instrSaving}
                      onClick={() => void handleSaveInstructions()}
                    >
                      {instrSaving ? t("저장 중...", "Saving...") : t("저장", "Save")}
                    </button>
                  </div>
                </div>
              )}

              <button
                type="button"
                className="ws-item-row ws-toggle-row"
                aria-expanded={memoriesOpen}
                onClick={() => setMemoriesOpen((v) => !v)}
              >
                <span className="ws-item-left">
                  <Brain size={13} style={{ color: "var(--text-muted)" }} />
                  <span>{t("메모리", "Memory")}</span>
                </span>
                <span className="ws-item-left" style={{ color: "var(--text-muted)" }}>
                  <span>{t(`${workspace?.memoryFiles.length ?? 0}개`, `${workspace?.memoryFiles.length ?? 0}`)}</span>
                  {memoriesOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                </span>
              </button>

              {memoriesOpen && (
                <div className="fork-list" style={{ marginTop: 6 }}>
                  {(workspace?.memoryFiles ?? []).map((m) => (
                    <button
                      key={m.path}
                      type="button"
                      className="fork-item"
                      onClick={() => void openFilePreview(m.path)}
                      onContextMenu={(e) =>
                        openFileContextMenu(e, {
                          absPath: m.path,
                          name: m.name,
                          onPreview: () => void openFilePreview(m.path),
                        })
                      }
                      title={m.path}
                    >
                      <span className="thread-item-title">{m.name}</span>
                      <small>{Math.max(1, Math.round(m.size / 1024))} KB</small>
                    </button>
                  ))}
                  {(workspace?.memoryFiles.length ?? 0) === 0 && (
                    <div style={{ color: "var(--text-muted)", fontSize: 11.5 }}>
                      {t("저장된 메모리 파일이 없습니다.", "No saved memory files.")}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="drawer-section ctx-panel">
              <div className="ctx-panel-head">
                <h3 style={{ margin: 0 }}>{t("컨텍스트", "Context")}</h3>
                {onCompactSession && ctxReport && ctxReport.contextUsed > 0 && (
                  <button
                    type="button"
                    className="mini-btn"
                    disabled={compacting}
                    onClick={async () => {
                      setCompacting(true);
                      try {
                        await onCompactSession();
                        loadContext();
                      } finally {
                        setCompacting(false);
                      }
                    }}
                  >
                    {compacting ? t("압축 중...", "Compacting...") : t("지금 압축", "Compact now")}
                  </button>
                )}
              </div>

              {ctxLoading && !ctxReport ? (
                <div style={{ color: "var(--text-muted)", fontSize: 12 }}>
                  {t("컨텍스트 사용량을 계산하는 중...", "Calculating context usage...")}
                </div>
              ) : ctxReport ? (
                <>
                  <div className="ctx-headline">
                    <span className="ctx-pct">
                      {t(`${Math.round(ctxReport.usedPercent)}% 사용됨`, `${Math.round(ctxReport.usedPercent)}% used`)}
                    </span>
                    <span className="ctx-ratio">
                      {formatTokens(ctxReport.contextUsed, lang)} / {formatTokens(ctxReport.contextSize, lang)}
                    </span>
                  </div>

                  <div className="ctx-bar" title={t(`사용 ${ctxReport.usedPercent}%`, `Used ${ctxReport.usedPercent}%`)}>
                    {ctxReport.segments
                      .filter((s) => s.key !== "free" && s.percent > 0)
                      .map((seg) => (
                        <div
                          key={seg.key}
                          className="ctx-bar-seg"
                          style={{
                            width: `${Math.max(0.6, Math.min(100, seg.percent))}%`,
                            backgroundColor: seg.color,
                          }}
                          title={`${formatSegmentLabel(seg.key, seg.label, lang)}: ${formatTokens(seg.tokens, lang)} (${seg.percent}%)`}
                        />
                      ))}
                    {ctxReport.autocompactPct != null && (
                      <div
                        className="ctx-bar-threshold"
                        style={{ left: `${ctxReport.autocompactPct}%` }}
                        title={t(
                          `자동 압축 기준 ${ctxReport.autocompactPct}% (${formatTokens(ctxReport.autocompactTokens || 0, lang)})`,
                          `Auto-compact threshold ${ctxReport.autocompactPct}% (${formatTokens(ctxReport.autocompactTokens || 0, lang)})`
                        )}
                      />
                    )}
                  </div>

                  <div className="ctx-threshold-row">
                    <span>{t("자동 압축 기준", "Auto-compact threshold")}</span>
                    <span style={{ color: "var(--text-primary)" }}>
                      {ctxReport.autocompactPct != null
                        ? t(
                            `${ctxReport.autocompactPct}% (${formatTokens(ctxReport.autocompactTokens || 0, lang)} 고정)`,
                            `${ctxReport.autocompactPct}% (${formatTokens(ctxReport.autocompactTokens || 0, lang)} fixed)`
                          )
                        : t("기본 (자동)", "Default (auto)")}
                    </span>
                  </div>

                  {idleCompact && (
                    <div className="ctx-threshold-row">
                      <span
                        title={t(
                          "프롬프트 캐시(1시간) 만료 전에 유휴 세션을 자동으로 압축합니다",
                          "Auto-compacts large idle sessions before the 1h prompt cache expires"
                        )}
                      >
                        {t("유휴 자동 압축", "Idle auto-compact")}
                      </span>
                      {(() => {
                        const presetKey = idleCompact.enabled
                          ? `${idleCompact.idleMinutes}:${idleCompact.minTokens}`
                          : "off";
                        const builtinKeys = new Set(["off", "54:200000", "90:200000", "120:300000"]);
                        return (
                          <select
                            className="ctx-idle-select"
                            aria-label={t("유휴 자동 압축 설정", "Idle auto-compact setting")}
                            disabled={idleCompactSaving}
                            value={presetKey}
                            onChange={(e) => void handleIdleCompactPreset(e.target.value)}
                          >
                            <option value="off">{t("꺼짐", "Off")}</option>
                            <option value="54:200000">{t("54분 (20만+)", "54m (200k+)")}</option>
                            <option value="90:200000">{t("90분 (20만+)", "90m (200k+)")}</option>
                            <option value="120:300000">{t("120분 (30만+)", "120m (300k+)")}</option>
                            {!builtinKeys.has(presetKey) && (
                              <option value={presetKey}>
                                {t(
                                  `${idleCompact.idleMinutes}분 (${formatTokens(idleCompact.minTokens, lang)}+)`,
                                  `${idleCompact.idleMinutes}m (${formatTokens(idleCompact.minTokens, lang)}+)`
                                )}
                              </option>
                            )}
                          </select>
                        );
                      })()}
                    </div>
                  )}

                  <div className="ctx-breakdown">
                    {ctxReport.segments.map((seg) => (
                      <div key={seg.key} className="ctx-row">
                        <span className="ctx-row-left">
                          <span className="ctx-dot" style={{ backgroundColor: seg.color }} />
                          <span>
                            {formatSegmentLabel(seg.key, seg.label, lang)}
                            {seg.count != null && seg.count > 0 ? t(` (${seg.count}개)`, ` (${seg.count})`) : ""}
                          </span>
                        </span>
                        <span className="ctx-row-right">
                          <span className="ctx-tok">{formatTokens(seg.tokens, lang)}</span>
                          <span className="ctx-row-pct">{seg.percent.toFixed(1)}%</span>
                        </span>
                      </div>
                    ))}
                  </div>

                  {(ctxReport.deferredMcpCount != null && ctxReport.deferredMcpCount > 0) && (
                    <div className="ctx-meta-row">
                      <span>{t("MCP 도구 (지연 로드)", "MCP tools (deferred)")}</span>
                      <span>{t(`${ctxReport.deferredMcpCount}개`, `${ctxReport.deferredMcpCount}`)}</span>
                    </div>
                  )}

                  {ctxReport.lastCompactedAt && (
                    <div className="ctx-meta-note">
                      {t(
                        `${formatRelativeDate(ctxReport.lastCompactedAt, lang)} 압축됨`,
                        `Compacted ${formatRelativeDate(ctxReport.lastCompactedAt, lang)}`
                      )}
                      {ctxReport.lastCompactPreTokens && ctxReport.lastCompactPostTokens
                        ? ` (${formatTokens(ctxReport.lastCompactPreTokens, lang)} -> ${formatTokens(ctxReport.lastCompactPostTokens, lang)})`
                        : ""}
                    </div>
                  )}

                  {ctxReport.source === "claude_jsonl" && (
                    <div className="ctx-meta-note">
                      {t(
                        "총 사용량은 API 실측이며, 항목별 비중은 마지막 요청 스키마 기준 추정입니다.",
                        "Total usage is measured from the API; per-item shares are estimated from the last request schema."
                      )}
                    </div>
                  )}
                </>
              ) : (
                <div style={{ color: "var(--text-muted)", fontSize: 12 }}>
                  {t("아직 이 세션의 토큰 사용 기록이 없습니다.", "No token usage recorded for this session yet.")}
                </div>
              )}
            </div>

            {(() => {
              if (!env) {
                return (
                  <div className="drawer-section env-loading-note">
                    {t("환경 정보를 불러오는 중입니다.", "Loading environment details...")}
                  </div>
                );
              }
              const isClaudePrimary = thread.primary_provider === "claude";
              const primaryConnectors: Array<{ name: string; status: string; ok: boolean; meta?: string }> =
                isClaudePrimary
                  ? env.claude.runtimeMeta && env.claude.runtimeMeta.mcpServers.length > 0
                    ? env.claude.runtimeMeta.mcpServers.map((m) => ({
                        name: m.name,
                        status: m.status === "connected" ? t("연결됨", "Connected") : m.status,
                        ok: m.status === "connected",
                      }))
                    : env.claude.mcpConfigured.map((m) => ({
                        name: m.name,
                        status: m.enabled ? t("활성", "Active") : t("비활성", "Inactive"),
                        ok: m.enabled,
                        meta: m.scope,
                      }))
                  : env.agy.mcpConfigured.map((m) => ({
                      name: m.name,
                      status: m.enabled ? t("활성", "Active") : t("비활성", "Inactive"),
                      ok: m.enabled,
                      meta: m.transport,
                    }));
              const visibleConnectors = connectorsExpanded
                ? primaryConnectors
                : primaryConnectors.slice(0, 6);

              return (
                <>
                  {primaryConnectors.length > 0 && (
                    <div className="drawer-section ws-panel">
                      <div className="ctx-panel-head">
                        <h3 style={{ margin: 0 }}>
                          {t(
                            `커넥터 (${isClaudePrimary ? "Claude" : "Neon"} ${primaryConnectors.length}개)`,
                            `Connectors (${isClaudePrimary ? "Claude" : "Neon"}: ${primaryConnectors.length})`
                          )}
                        </h3>
                      </div>
                      <div className="env-clean-list">
                        {visibleConnectors.map((c) => (
                          <div key={c.name} className="env-clean-row">
                            <span className="env-clean-left">
                              <span className={`env-status-dot ${c.ok ? "ok" : "off"}`} />
                              <span className="env-clean-name">{c.name}</span>
                            </span>
                            <span className={`env-clean-state ${c.ok ? "ok" : ""}`}>{c.status}</span>
                          </div>
                        ))}
                      </div>
                      {primaryConnectors.length > 6 && (
                        <button
                          type="button"
                          className="env-more-btn"
                          onClick={() => setConnectorsExpanded((v) => !v)}
                        >
                          {connectorsExpanded
                            ? t("접기", "Show less")
                            : t(`더 보기 (${primaryConnectors.length - 6}개)`, `Show more (${primaryConnectors.length - 6})`)}
                        </button>
                      )}
                    </div>
                  )}

                  {artifacts.length > 0 && (
                    <div className="drawer-section ws-panel">
                      <div className="ctx-panel-head">
                        <h3 style={{ margin: 0 }}>
                          {t(`결과물 (${artifacts.length}개)`, `Artifacts (${artifacts.length})`)}
                        </h3>
                      </div>
                      <div className="env-clean-list">
                        {artifacts.slice(0, 12).map((a) => (
                          <button
                            key={a.path}
                            type="button"
                            className="env-clean-btn"
                            onClick={() => void openFilePreview(a.path)}
                            onContextMenu={(e) =>
                              openFileContextMenu(e, {
                                absPath: a.path,
                                name: a.name,
                                onPreview: () => void openFilePreview(a.path),
                              })
                            }
                            title={a.path}
                          >
                            <span className="env-clean-left">
                              {fileIcon(a.path)}
                              <span className="thread-item-title">{a.name}</span>
                            </span>
                            <ChevronRight size={12} className="env-clean-chevron" />
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {skillsList.length > 0 && (
                    <div className="drawer-section ws-panel">
                      <button
                        type="button"
                        className="env-accordion-head"
                        aria-expanded={skillsOpen}
                        onClick={() => setSkillsOpen((v) => !v)}
                      >
                        <span>
                          {t(`스킬 런처 (${skillsList.length}개)`, `Skill Launcher (${skillsList.length})`)}
                        </span>
                        {skillsOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      </button>
                      {skillsOpen && (() => {
                        const q = skillQuery.trim().toLowerCase();
                        const filtered = skillsList.filter((s) => {
                          if (skillFilter !== "all" && s.source !== skillFilter) return false;
                          if (!q) return true;
                          return s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q);
                        });
                        const activeSkillObj = skillsList.find((s) => s.name === selectedSkill) ?? null;
                        const sourceLabel = (src: "custom" | "plugin" | "project") =>
                          src === "project"
                            ? t("프로젝트", "Project")
                            : src === "custom"
                              ? t("내 스킬", "Custom")
                              : t("플러그인", "Plugin");
                        return (
                          <div className="env-accordion-body skill-launcher-body">
                            <div className="skill-filter-bar">
                              {(["all", "custom", "plugin", "project"] as const).map((key) => (
                                <button
                                  key={key}
                                  type="button"
                                  className={`mini-btn ${skillFilter === key ? "active" : ""}`}
                                  onClick={() => setSkillFilter(key)}
                                >
                                  {key === "all"
                                    ? t("전체", "All")
                                    : key === "custom"
                                      ? t("내 스킬", "Custom")
                                      : key === "plugin"
                                        ? t("플러그인", "Plugin")
                                        : t("프로젝트", "Project")}
                                </button>
                              ))}
                            </div>
                            <input
                              type="text"
                              className="inline-input"
                              style={{ marginBottom: 6 }}
                              placeholder={t("스킬 이름 또는 설명 검색...", "Search skills...")}
                              value={skillQuery}
                              onChange={(e) => setSkillQuery(e.target.value)}
                            />
                            <div className="skill-launcher-list">
                              {filtered.map((sk) => {
                                const isSel = selectedSkill === sk.name;
                                return (
                                  <button
                                    key={`${sk.source}-${sk.name}`}
                                    type="button"
                                    className={`skill-row-btn ${isSel ? "selected" : ""}`}
                                    onClick={() => setSelectedSkill(isSel ? null : sk.name)}
                                    onContextMenu={(e) =>
                                      openFileContextMenu(e, {
                                        absPath: sk.path,
                                        name: `${sk.name} (SKILL.md)`,
                                        onPreview: () => void openFilePreview(sk.path),
                                      })
                                    }
                                    title={sk.path}
                                  >
                                    <div className="skill-row-top">
                                      <span className="skill-row-name">/{sk.name}</span>
                                      <span className="skill-row-meta">
                                        {sourceLabel(sk.source)},{" "}
                                        {sk.invocation === "manual" ? t("수동", "Manual") : t("자동", "Auto")}
                                      </span>
                                    </div>
                                    <div className="skill-row-desc">{sk.description}</div>
                                  </button>
                                );
                              })}
                              {filtered.length === 0 && (
                                <div style={{ color: "var(--text-muted)", fontSize: 11.5, padding: "4px 2px" }}>
                                  {t("일치하는 스킬이 없습니다.", "No matching skills.")}
                                </div>
                              )}
                            </div>
                            {activeSkillObj && onRunSkill && (
                              <form
                                className="skill-run-form"
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  const arg = skillArgs.trim();
                                  const cmd = arg ? `/${activeSkillObj.name} ${arg}` : `/${activeSkillObj.name}`;
                                  onRunSkill(cmd);
                                  setSkillArgs("");
                                  setSelectedSkill(null);
                                }}
                              >
                                <input
                                  type="text"
                                  className="inline-input"
                                  style={{ marginBottom: 0, flex: 1 }}
                                  placeholder={t(
                                    `/${activeSkillObj.name} 추가 지시 (선택)`,
                                    `Extra instructions for /${activeSkillObj.name} (optional)`
                                  )}
                                  value={skillArgs}
                                  onChange={(e) => setSkillArgs(e.target.value)}
                                  autoFocus
                                />
                                <button type="submit" className="primary-btn" style={{ padding: "5px 11px", fontSize: 12 }}>
                                  {t("실행", "Run")}
                                </button>
                              </form>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  )}

                  <div className="drawer-section ws-panel">
                    <button
                      type="button"
                      className="env-accordion-head"
                      aria-expanded={rulesOpen}
                      onClick={() => setRulesOpen((v) => !v)}
                    >
                      <span>
                        {t(
                          `규칙과 스킬 (Claude ${env.claude.skillsCount}, Neon ${env.agy.skillsCount})`,
                          `Rules & Skills (Claude ${env.claude.skillsCount}, Neon ${env.agy.skillsCount})`
                        )}
                      </span>
                      {rulesOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    </button>
                    {rulesOpen && (
                      <div className="env-accordion-body">
                        <div className="env-sub-label">{t("Claude 규칙과 메모리", "Claude rules & memory")}</div>
                        {env.claude.rules.map((r) => (
                          <div key={r.path} className="env-clean-row compact">
                            <span className="env-clean-name">{formatRuleLabel(r.label, lang)}</span>
                            <span className={`env-clean-state ${r.exists && r.bytes > 0 ? "ok" : ""}`}>
                              {r.exists && r.bytes > 0 ? `${r.bytes} B` : t("없음", "Missing")}
                            </span>
                          </div>
                        ))}
                        <div className="env-clean-row compact">
                          <span className="env-clean-name">{t("프로젝트 MEMORY.md", "Project MEMORY.md")}</span>
                          <span className={`env-clean-state ${env.claude.memoryExists ? "ok" : ""}`}>
                            {env.claude.memoryExists
                              ? t(`파일 ${env.claude.memoryFileCount}개`, `${env.claude.memoryFileCount} files`)
                              : t("없음", "Missing")}
                          </span>
                        </div>

                        <div className="env-sub-label">{t("Antigravity 규칙과 보호", "Antigravity rules & guards")}</div>
                        {env.agy.rules.map((r) => (
                          <div key={r.path} className="env-clean-row compact">
                            <span className="env-clean-name">{formatRuleLabel(r.label, lang)}</span>
                            <span className={`env-clean-state ${r.exists && r.bytes > 0 ? "ok" : ""}`}>
                              {r.exists && r.bytes > 0 ? `${r.bytes} B` : t("비어 있음", "Empty")}
                            </span>
                          </div>
                        ))}
                        <div className="env-clean-row compact">
                          <span className="env-clean-name">{t("Notion/Figma 쓰기 ask 보호", "Notion/Figma write ask guard")}</span>
                          <span className={`env-clean-state ${env.agy.askRuleCount > 0 ? "ok" : ""}`}>
                            {t(`${env.agy.askRuleCount}개 적용`, `${env.agy.askRuleCount} active`)}
                          </span>
                        </div>

                        <div className="env-sub-label">
                          {isClaudePrimary
                            ? t(`Antigravity MCP (${env.agy.mcpConfigured.length}개)`, `Antigravity MCP (${env.agy.mcpConfigured.length})`)
                            : t(`Claude 설정 MCP (${env.claude.mcpConfigured.length}개)`, `Claude configured MCP (${env.claude.mcpConfigured.length})`)}
                        </div>
                        {(isClaudePrimary ? env.agy.mcpConfigured : env.claude.mcpConfigured).map((m) => (
                          <div key={m.name} className="env-clean-row compact">
                            <span className="env-clean-name">{m.name}</span>
                            <span className={`env-clean-state ${m.enabled ? "ok" : ""}`}>
                              {m.enabled ? t("활성", "Active") : t("비활성", "Inactive")}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="drawer-section">
                    <button
                      type="button"
                      className="env-accordion-head"
                      aria-expanded={importOpen}
                      onClick={() => setImportOpen((v) => !v)}
                    >
                      <span>{t("Claude Code 프로젝트 이식", "Import from Claude Code")}</span>
                      {importOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    </button>
                    {importOpen && (
                      <div className="env-accordion-body">
                        <div className="ctx-meta-note" style={{ marginTop: 0, marginBottom: 8 }}>
                          {importPreview
                            ? t(
                                `프리셋 ${importPreview.presets.length}개, 연결 폴더 프로젝트 ${Object.keys(importPreview.extraFoldersByCwd).length}개, 예약 작업 ${importPreview.scheduledTasks.length}개 발견됨`,
                                `Found ${importPreview.presets.length} presets, ${Object.keys(importPreview.extraFoldersByCwd).length} linked-folder projects, and ${importPreview.scheduledTasks.length} scheduled tasks`
                              )
                            : t(
                                "로컬 Claude Code 프리셋, 연결 폴더, 예약 작업을 Bridge로 한 번에 가져옵니다.",
                                "Import local Claude Code presets, linked folders, and scheduled tasks into Bridge at once."
                              )}
                        </div>
                        <button
                          type="button"
                          className="mini-btn"
                          disabled={importing}
                          onClick={() => void (importPreview ? handleRunImport() : handlePreviewImport())}
                        >
                          <Download size={11} />
                          <span>
                            {importing
                              ? t("가져오는 중...", "Importing...")
                              : importPreview
                                ? t("모두 가져오기", "Import all")
                                : t("항목 스캔", "Scan items")}
                          </span>
                        </button>
                        {importMsg && (
                          <div style={{ marginTop: 6, fontSize: 12, color: "var(--accent)" }}>{importMsg}</div>
                        )}
                      </div>
                    )}
                  </div>
                </>
              );
            })()}
          </>
        )}

        {tab === "session" && (
          <>
            {onRenameThread && (
              <div className="drawer-section">
                <div className="ctx-panel-head">
                  <h3 style={{ margin: 0 }}>{t("세션 이름", "Session name")}</h3>
                  {onAutoTitleThread && (
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={titleBusy}
                      title={t("첫 대화를 보고 간결한 제목 자동 생성", "Auto-generate a concise title from the first exchange")}
                      onClick={async () => {
                        setTitleBusy(true);
                        try {
                          await onAutoTitleThread();
                        } finally {
                          setTitleBusy(false);
                        }
                      }}
                    >
                      <Sparkles size={11} />
                      <span>{titleBusy ? t("생성 중...", "Generating...") : t("자동 짓기", "Auto title")}</span>
                    </button>
                  )}
                </div>
                <form
                  className="ws-add-form"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const next = titleDraft.trim();
                    if (!next || next === thread.title) return;
                    setTitleBusy(true);
                    try {
                      await onRenameThread(next);
                    } finally {
                      setTitleBusy(false);
                    }
                  }}
                >
                  <input
                    type="text"
                    className="inline-input"
                    style={{ marginBottom: 0 }}
                    value={titleDraft}
                    onChange={(e) => setTitleDraft(e.target.value)}
                    placeholder={t("세션 이름 입력", "Enter session name")}
                  />
                  <button
                    type="submit"
                    className="mini-btn"
                    disabled={titleBusy || !titleDraft.trim() || titleDraft.trim() === thread.title}
                  >
                    {t("저장", "Save")}
                  </button>
                </form>
              </div>
            )}

            {health?.remoteUrl && (
              <div className="drawer-section">
                <h3>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                    <Smartphone size={12} />
                    {t("모바일 원격 접속 (Tailscale 전용)", "Mobile remote access (Tailscale only)")}
                  </span>
                </h3>
                <div className="sid-line">{health.remoteUrl}</div>
                {health.remoteDnsUrl && (
                  <div style={{ fontSize: 11, color: "var(--text-muted)", marginBottom: 6, wordBreak: "break-all" }}>
                    {health.remoteDnsUrl}
                  </div>
                )}
                <button
                  type="button"
                  className="action-link"
                  onClick={() => {
                    void navigator.clipboard.writeText(health.remoteUrl || "").then(() => {
                      setCopiedRemote(true);
                      setTimeout(() => setCopiedRemote(false), 1400);
                    });
                  }}
                >
                  {copiedRemote ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedRemote ? t("주소 복사됨", "URL copied") : t("모바일 주소 복사", "Copy mobile URL")}</span>
                </button>
              </div>
            )}

            {thread.worktree_branch && (
              <div className="drawer-section">
                <h3>{t("격리 Git Worktree", "Isolated Git Worktree")}</h3>
                <div className="sid-line">{thread.worktree_branch}</div>
                <div style={{ fontSize: 11.5, color: "var(--text-muted)", wordBreak: "break-all" }}>
                  {thread.worktree_path}
                </div>
              </div>
            )}

            <div className="drawer-section">
              <h3>{t("Claude 주 세션 권한 모드", "Claude primary permission mode")}</h3>
              <div className="env-row">
                <span>{t("권한 정책", "Permission policy")}</span>
                <select
                  className="ctrl-select"
                  value={thread.claude_perm_mode}
                  onChange={(e) =>
                    onUpdateThread({ claude_perm_mode: e.target.value as ClaudePermMode })
                  }
                >
                  <option value="auto">{t("Auto (자동 검토, 추천)", "Auto (smart review, recommended)")}</option>
                  <option value="acceptEdits">Accept Edits</option>
                  <option value="plan">{t("Plan (계획만)", "Plan (plan only)")}</option>
                  <option value="dontAsk">{t("DontAsk (읽기 위주)", "DontAsk (read-only focus)")}</option>
                </select>
              </div>
            </div>

            <div className="drawer-section">
              <h3>
                {t("주 에이전트", "Primary agent")} ({shortProvider(thread.primary_provider)}, {thread.primary_model}
                {thread.primary_provider !== "agy" ? `, ${thread.primary_effort || "high"}` : ""})
              </h3>
              <div className="sid-line">{thread.primary_sid || t("(아직 시작되지 않음)", "(Not started yet)")}</div>
              <button type="button" className="action-link" onClick={() => onResetSession("primary")}>
                <RotateCcw size={12} />
                <span>{t("주 세션 초기화", "Reset primary session")}</span>
              </button>
            </div>

            {thread.mode === "pair" && (
              <div className="drawer-section">
                <h3>
                  {t("검증 에이전트", "Verifier agent")} ({shortProvider(thread.verifier_provider)}, {thread.verifier_model}
                  {thread.verifier_provider !== "agy" ? `, ${thread.verifier_effort || "medium"}` : ""})
                </h3>
                <div className="sid-line">{thread.verifier_sid || t("(아직 시작되지 않음)", "(Not started yet)")}</div>
                <button
                  type="button"
                  className="action-link"
                  onClick={() => onResetSession("verifier")}
                >
                  <RotateCcw size={12} />
                  <span>{t("검증 세션 초기화", "Reset verifier session")}</span>
                </button>
              </div>
            )}

            <div className="drawer-section">
              <h3>{t("기존 Claude.app 세션 1클릭 복제 (--fork-session)", "1-click fork from Claude.app (--fork-session)")}</h3>
              <div style={{ color: "var(--text-muted)", marginBottom: 8, fontSize: 12 }}>
                {t(
                  `이 프로젝트의 최근 Claude 세션을 원본 손상 없이 복제해 ${claudeRole === "verifier" ? "검증" : "주"} 세션으로 연결합니다.`,
                  `Fork a recent Claude session from this project into the ${claudeRole === "verifier" ? "verifier" : "primary"} session without modifying the original.`
                )}
              </div>
              {localSessions.length > 0 && (
                <div className="fork-list">
                  {localSessions.slice(0, 6).map((s) => (
                    <button
                      key={s.sessionId}
                      type="button"
                      className="fork-item"
                      onClick={() => void doFork(s.sessionId)}
                      title={s.sessionId}
                    >
                      <span className="thread-item-title">{s.title}</span>
                      <small>{s.sizeKB} KB</small>
                    </button>
                  ))}
                </div>
              )}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void doFork(forkSid);
                }}
              >
                <input
                  className="inline-input"
                  type="text"
                  placeholder={t("또는 세션 UUID 직접 입력", "Or enter a session UUID directly")}
                  value={forkSid}
                  onChange={(e) => setForkSid(e.target.value)}
                />
                <button type="submit" className="action-link" disabled={!forkSid.trim()}>
                  {t("UUID로 포크 예약", "Queue fork by UUID")}
                </button>
              </form>
              {forkMsg && (
                <div style={{ marginTop: 6, fontSize: 12.5, color: "var(--accent)" }}>{forkMsg}</div>
              )}
            </div>
          </>
        )}
      </div>
    </aside>
  );
}
