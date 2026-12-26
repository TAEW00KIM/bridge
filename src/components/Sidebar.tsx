import React, { useEffect, useRef, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  Folder,
  FolderMinus,
  FolderPlus,
  GitBranch,
  Moon,
  MoreHorizontal,
  Pencil,
  Pin,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
  Sun,
  Trash2,
} from "lucide-react";
import { api } from "../api";
import { tr, useI18n, type Lang } from "../i18n";
import { MacPicker, MacsWaiting } from "./Macs";
import { UsageLimits } from "./UsageLimits";
import type {
  BotSummary,
  DirectoryListing,
  EffortLevel,
  HealthInfo,
  ProjectGroup,
  ProjectRecord,
  Provider,
  ProviderInfo,
  ThreadMode,
  ThreadRecord,
} from "../types";
import { AGY_FALLBACK_MODEL, CODEX_FALLBACK_MODEL } from "../types";
import { useAppSettings } from "../settingsStore";
import { startModel } from "../utils/startModel";
import { scoreGoMatch } from "../utils/fuzzyGo";
import { buildFolders, buildProjectThreadHierarchy, getOrderedVisibleThreads, isListed, PROJECT_GROUPS, projectNameBeside, reorderIds, type FolderRows, type ProjectRow } from "../utils/sidebarRows";
import { FOLDS_KEY, loadFolds, parseFolds, saveFolds, withFold, type Folds } from "../utils/sidebarFolds";
import { openItemMenu } from "./FileContextMenu";

export interface ThreadPreset {
  label: string;
  desc: string;
  mode: ThreadMode;
  primary_provider: Provider;
  primary_model: string;
  primary_effort: EffortLevel;
  verifier_provider: Provider;
  verifier_model: string;
  verifier_effort: EffortLevel;
  auto_verify: boolean;
}

/** "03:31", with the day in front when it is not today. */
function scheduleTime(iso: string): string {
  const at = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  const day = at.toDateString() === new Date().toDateString() ? "" : `${at.getMonth() + 1}/${at.getDate()} `;
  return `${day}${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** "방금", "12분", "3시간", "어제", "12/20": the short form the phone app uses. */
function ago(iso: string): string {
  const d = new Date(iso);
  const s = (Date.now() - d.getTime()) / 1000;
  if (Number.isNaN(s)) return "";
  if (s < 60) return tr("방금", "now");
  if (s < 3600) return tr(`${Math.floor(s / 60)}분`, `${Math.floor(s / 60)}m`);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return tr(`${Math.floor(s / 3600)}시간`, `${Math.floor(s / 3600)}h`);
  today.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return tr("어제", "1d");
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

const PROVIDER_CHOICES: Array<{ id: Provider; label: string }> = [
  { id: "claude", label: "Claude Code" },
  { id: "agy", label: "Antigravity" },
  { id: "codex", label: "Codex" },
];

function providerFullName(p: Provider): string {
  return p === "claude" ? "Claude Code" : p === "codex" ? "Codex" : "Antigravity";
}

function getLocalizedPresets(lang: Lang, codexModel: string = CODEX_FALLBACK_MODEL, neonModel: string = AGY_FALLBACK_MODEL): ThreadPreset[] {
  return [
    {
      label: tr("페어: Claude Opus 구현 + Neon 검증", "Pair: Claude Opus + Neon verifier", lang),
      desc: tr(
        "Opus(high) 구현 후 Neon High 두 번째 의견",
        "Implement with Opus (high), second opinion from Neon High",
        lang
      ),
      mode: "pair",
      primary_provider: "claude",
      primary_model: "opus",
      primary_effort: "high",
      verifier_provider: "agy",
      verifier_model: neonModel,
      verifier_effort: "high",
      auto_verify: true,
    },
    {
      label: tr("페어: Claude Opus 구현 + Codex 검증", "Pair: Claude Opus + Codex verifier", lang),
      desc: tr(
        `Opus(high) 구현 후 Codex(${codexModel}) 독립 리뷰`,
        "Implement with Opus (high), independent review by Codex",
        lang
      ),
      mode: "pair",
      primary_provider: "claude",
      primary_model: "opus",
      primary_effort: "high",
      verifier_provider: "codex",
      verifier_model: codexModel,
      verifier_effort: "high",
      auto_verify: true,
    },
    {
      label: tr("페어: Neon 구현 + Claude 검증", "Pair: Neon + Claude verifier", lang),
      desc: tr(
        "Neon High 구현 후 Claude Sonnet(medium) 교차 검증",
        "Implement with Neon High, cross-verify with Claude Sonnet (medium)",
        lang
      ),
      mode: "pair",
      primary_provider: "agy",
      primary_model: neonModel,
      primary_effort: "high",
      verifier_provider: "claude",
      verifier_model: "sonnet",
      verifier_effort: "medium",
      auto_verify: true,
    },
    {
      label: tr("Main / 구현: Claude Opus (High)", "Main / Build: Claude Opus (High)", lang),
      desc: tr(
        "날마다 하는 일, 설계, 정밀한 구현의 기본값",
        "Default for daily Main, architecture, and precise implementation",
        lang
      ),
      mode: "single",
      primary_provider: "claude",
      primary_model: "opus",
      primary_effort: "high",
      verifier_provider: "agy",
      verifier_model: neonModel,
      verifier_effort: "high",
      auto_verify: false,
    },
    {
      label: tr("잡무 / 정리: Claude Opus (Medium)", "Quick / Tidy: Claude Opus (Medium)", lang),
      desc: tr(
        "조회와 정리 같은 가벼운 작업",
        "Lightweight lookups, cleanup, and quick tasks",
        lang
      ),
      mode: "single",
      primary_provider: "claude",
      primary_model: "opus",
      primary_effort: "medium",
      verifier_provider: "agy",
      verifier_model: neonModel,
      verifier_effort: "medium",
      auto_verify: false,
    },
    {
      label: tr("단독: Antigravity (Neon High)", "Single: Antigravity (Neon High)", lang),
      desc: tr(
        "큰 코드 살펴보기, 웹 QA, 글 다듬기",
        "Large codebase exploration, web QA, and copy editing",
        lang
      ),
      mode: "single",
      primary_provider: "agy",
      primary_model: neonModel,
      primary_effort: "high",
      verifier_provider: "claude",
      verifier_model: "sonnet",
      verifier_effort: "medium",
      auto_verify: false,
    },
    {
      label: tr(`단독: Codex (${codexModel})`, `Single: Codex (${codexModel})`, lang),
      desc: tr("Codex CLI 독립 리뷰 및 구현", "Standalone Codex CLI review and implementation", lang),
      mode: "single",
      primary_provider: "codex",
      primary_model: codexModel,
      primary_effort: "high",
      verifier_provider: "claude",
      verifier_model: "sonnet",
      verifier_effort: "medium",
      auto_verify: false,
    },
  ];
}

export const THREAD_PRESETS: ThreadPreset[] = getLocalizedPresets("ko");

function shortProvider(p: Provider): string {
  return p === "claude" ? "Claude" : p === "codex" ? "Codex" : "Neon";
}

/** What opens under a project. It takes the keys, so that Esc closes it and does not stop the run on the screen. */
function SideForm({ className, label, onClose, children }: { className: string; label: string; onClose: () => void; children: React.ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.focus({ preventScroll: true });
    box.current?.scrollIntoView({ block: "nearest" });
  }, []);
  return (
    <div
      ref={box}
      className={className}
      role="group"
      aria-label={label}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      {children}
      <button type="button" className="mini-btn side-form-close" onClick={onClose}>
        {tr("닫기", "Close")}
      </button>
    </div>
  );
}

interface SidebarProps {
  asideRef?: React.RefObject<HTMLElement | null>;
  collapsed: boolean;
  width: number;
  onWidthChange: (next: number) => void;
  projects: ProjectRecord[];
  threads: ThreadRecord[];
  bots: BotSummary[];
  onSelectBot: (bot: BotSummary) => void;
  onCreateBot: () => void;
  providers: ProviderInfo[];
  defaultProvider: Provider;
  onChangeDefaultProvider: (next: Provider) => void;
  selectedThreadId: string | null;
  activeView: "all" | "split" | "primary" | "verifier";
  health: HealthInfo | null;
  concurrentRuns: number;
  theme: "light" | "dark";
  onToggleTheme: () => void;
  onOpenSettings: () => void;
  runLimit: number;
  worktreeByDefault: boolean;
  onOpenGoPalette: () => void;
  onSelectThread: (id: string, view?: "all" | "split" | "primary" | "verifier") => void;
  onInspectSubagent?: (threadId: string, subagentId: string) => void;
  onCreateThread: (projectId: string, preset: ThreadPreset, useWorktree: boolean) => Promise<void>;
  onRenameThread: (id: string, title: string) => Promise<void>;
  onTogglePin: (id: string, nextPinned: boolean) => Promise<void>;
  onToggleArchive: (id: string, nextArchived: boolean) => Promise<void>;
  onDeleteThread: (id: string) => void;
  onCreateProject: (name: string, cwd: string, provider?: Provider) => Promise<void>;
  onUpdateProject: (
    id: string,
    patch: { name?: string; group_name?: ProjectGroup; default_provider?: Provider }
  ) => Promise<void>;
  onDeleteProject: (id: string) => void;
  onReorderProjects?: (orderedProjectIds: string[]) => Promise<void>;
  onReorderThreads?: (orderedThreadIds: string[]) => Promise<void>;
}

export function Sidebar({
  asideRef,
  collapsed,
  width,
  onWidthChange,
  projects,
  threads,
  bots,
  onSelectBot,
  onCreateBot,
  providers,
  defaultProvider,
  onChangeDefaultProvider,
  selectedThreadId,
  activeView,
  health,
  concurrentRuns,
  theme,
  onToggleTheme,
  onOpenSettings,
  runLimit,
  worktreeByDefault,
  onOpenGoPalette,
  onSelectThread,
  onInspectSubagent,
  onCreateThread,
  onRenameThread,
  onTogglePin,
  onToggleArchive,
  onDeleteThread,
  onCreateProject,
  onUpdateProject,
  onDeleteProject,
  onReorderProjects,
  onReorderThreads,
}: SidebarProps) {
  const { t: trText, lang, groupLabel } = useI18n();
  const { server: settings } = useAppSettings();
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [cwd, setCwd] = useState("");
  const [name, setName] = useState("");
  const [newProjProvider, setNewProjProvider] = useState<Provider | null>(null);
  const [err, setErr] = useState("");
  const [dirList, setDirList] = useState<DirectoryListing | null>(null);
  const [presetProjectId, setPresetProjectId] = useState<string | null>(null);
  const [useWorktree, setUseWorktree] = useState(worktreeByDefault);
  useEffect(() => setUseWorktree(worktreeByDefault), [worktreeByDefault]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const [editingProjId, setEditingProjId] = useState<string | null>(null);
  const [editingProjName, setEditingProjName] = useState("");
  const [dragState, setDragState] = useState<{
    kind: "thread" | "project";
    id: string;
    scope: string;
  } | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    kind: "thread" | "project";
    id: string;
    pos: "before" | "after";
  } | null>(null);
  const [folds, setFolds] = useState(loadFolds);
  useEffect(() => saveFolds(folds), [folds]);
  // Another window folded something: taken over, so that this one does not write its older state over it.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === FOLDS_KEY) setFolds(parseFolds(e.newValue));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  /** A search shows everything open, so nothing is folded by a click in it. */
  const setFold = (kind: keyof Folds, id: string, on: boolean) => {
    if (!query.trim()) setFolds((prev) => withFold(prev, kind, id, on));
  };
  /** The project whose menu is open: its line keeps the buttons. */
  const [openMenu, setOpenMenu] = useState<{ projectId: string } | null>(null);
  const [showArchived, setShowArchived] = useState(false);

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    const onMove = (ev: MouseEvent) => {
      const next = Math.min(380, Math.max(220, startW + (ev.clientX - startX)));
      onWidthChange(next);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const effectiveProjProvider = newProjProvider ?? defaultProvider;

  const isProviderInstalled = (p: Provider): boolean => {
    if (providers.length === 0) return true;
    const info = providers.find((x) => x.id === p);
    return info ? info.installed : true;
  };

  const openFolderPicker = async () => {
    if (window.bridgeDesktop?.pickDirectory) {
      const picked = await window.bridgeDesktop.pickDirectory();
      if (picked) {
        await onCreateProject("", picked, defaultProvider);
        return;
      }
    }
    setAdding((v) => !v);
    setNewProjProvider(null);
    setErr("");
    if (!adding) {
      const listing = await api.listDirs().catch(() => null);
      if (listing) {
        setDirList(listing);
        setCwd(listing.current);
      }
    }
  };

  const browseDir = async (targetDir: string) => {
    const listing = await api.listDirs(targetDir).catch(() => null);
    if (listing) {
      setDirList(listing);
      setCwd(listing.current);
    }
  };

  const handleAddProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cwd.trim()) return;
    setErr("");
    try {
      await onCreateProject(name.trim(), cwd.trim(), effectiveProjProvider);
      setCwd("");
      setName("");
      setNewProjProvider(null);
      setAdding(false);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : trText("프로젝트 추가 실패", "Failed to add project"));
    }
  };

  const handlePickPreset = async (projectId: string, preset: ThreadPreset) => {
    setErr("");
    try {
      await onCreateThread(projectId, preset, useWorktree);
      setPresetProjectId(null);
      setUseWorktree(false);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : trText("세션 생성 실패", "Failed to create session"));
    }
  };

  const commitRename = async () => {
    if (editingId && editingTitle.trim()) {
      await onRenameThread(editingId, editingTitle.trim());
    }
    setEditingId(null);
  };

  const clearDrag = () => {
    setDragState(null);
    setDropTarget(null);
  };

  const q = query.trim();
  const archivedThreads = threads.filter((t) => Boolean(t.archived));
  const activeThreads = threads.filter(isListed);
  const waitingThreads = activeThreads.filter((t) => t.waitingApproval);
  const [cmdHeld, setCmdHeld] = useState(false);
  useEffect(() => {
    const on = (e: KeyboardEvent) => setCmdHeld(e.metaKey);
    const off = () => setCmdHeld(false);
    window.addEventListener("keydown", on);
    window.addEventListener("keyup", on);
    window.addEventListener("blur", off);
    return () => {
      window.removeEventListener("keydown", on);
      window.removeEventListener("keyup", on);
      window.removeEventListener("blur", off);
    };
  }, []);
  const selectedBotId = threads.find((t) => t.id === selectedThreadId)?.bot_id ?? null;
  const shownBots = q ? bots.filter((b) => scoreGoMatch(q, b.name) !== null) : bots;

  /** What runs inside a session (its verifier, its subagents), under its row wherever the row stands. */
  const subSessions = (t: ThreadRecord, depth: number) =>
    ((t.mode === "pair" && selectedThreadId === t.id) || (t.subagents && t.subagents.length > 0)) && (
      <div className="sub-session-list" style={{ "--depth": depth } as React.CSSProperties}>
        {t.subagents &&
          t.subagents.map((sa) => (
            <div
              key={sa.id}
              className="sub-session-item subagent-tree-item"
              title={`${sa.role}: ${sa.task}`}
              onClick={() => {
                onSelectThread(t.id, "all");
                onInspectSubagent?.(t.id, sa.id);
              }}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  onSelectThread(t.id, "all");
                  onInspectSubagent?.(t.id, sa.id);
                }
              }}
            >
              <span
                className={`dot ${
                  sa.status === "running"
                    ? "running"
                    : sa.status === "error"
                      ? "waiting"
                      : t.primary_provider
                }`}
              />
              <span className="thread-item-title">{sa.role}</span>
              <span className="thread-item-sub">
                {sa.status === "running"
                  ? trText("실행 중", "Running")
                  : sa.status === "error"
                    ? trText("오류", "Error")
                    : trText("완료", "Done")}
              </span>
            </div>
          ))}
        {t.mode === "pair" && selectedThreadId === t.id && (
          <>
            <div
              className={`sub-session-item ${selectedThreadId === t.id && activeView === "verifier" ? "selected" : ""}`}
              onClick={() => onSelectThread(t.id, "verifier")}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") onSelectThread(t.id, "verifier");
              }}
            >
              <span className="thread-item-title">
                {trText(`${shortProvider(t.verifier_provider)} 검증 세션`, `${shortProvider(t.verifier_provider)} verifier`)}
              </span>
              <span className="thread-item-sub">
                {t.verifier_sid ? trText("연결됨", "Connected") : trText("대기", "Idle")}
              </span>
            </div>
            <div
              className={`sub-session-item ${selectedThreadId === t.id && activeView === "split" ? "selected" : ""}`}
              onClick={() => onSelectThread(t.id, "split")}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") onSelectThread(t.id, "split");
              }}
            >
              <span className="thread-item-title">
                {trText(
                  `${shortProvider(t.primary_provider)} <-> ${shortProvider(t.verifier_provider)} 분할 보기`,
                  `${shortProvider(t.primary_provider)} <-> ${shortProvider(t.verifier_provider)} split view`
                )}
              </span>
            </div>
          </>
        )}
      </div>
    );

  const folders = buildFolders(projects, threads, q ? (p, t) => scoreGoMatch(q, `${p.name} ${t.title}`) !== null : undefined);

  const shortcutByThreadId = new Map<string, number>();
  getOrderedVisibleThreads(projects, threads)
    .slice(0, 9)
    .forEach((t, idx) => shortcutByThreadId.set(t.id, idx + 1));

  const sessionPresets: ThreadPreset[] = (() => {
    const primary = defaultProvider;
    const primaryModel = startModel(primary, providers, settings);
    const otherInstalled = providers.find((p) => p.installed && p.id !== primary)?.id;
    const fallbackVerifier: Provider = otherInstalled ?? (primary === "claude" ? "agy" : "claude");
    const verifierModel = startModel(fallbackVerifier, providers, settings);

    const quick: ThreadPreset[] = [
      {
        label: trText(
          `기본 단독: ${providerFullName(primary)}`,
          `Default single: ${providerFullName(primary)}`
        ),
        desc: trText(
          `${primaryModel} 모델로 단독 세션 시작`,
          `Start a single session with ${primaryModel}`
        ),
        mode: "single",
        primary_provider: primary,
        primary_model: primaryModel,
        primary_effort: primary === "claude" ? "medium" : "high",
        verifier_provider: fallbackVerifier,
        verifier_model: verifierModel,
        verifier_effort: "medium",
        auto_verify: false,
      },
    ];

    if (otherInstalled) {
      quick.push({
        label: trText(
          `기본 페어: ${providerFullName(primary)} + ${shortProvider(otherInstalled)} 검증`,
          `Default pair: ${providerFullName(primary)} + ${shortProvider(otherInstalled)} verifier`
        ),
        desc: trText(
          `${primaryModel} 구현 후 ${shortProvider(otherInstalled)} 자동 교차 검증`,
          `Implement with ${primaryModel}, auto-verify with ${shortProvider(otherInstalled)}`
        ),
        mode: "pair",
        primary_provider: primary,
        primary_model: primaryModel,
        primary_effort: primary === "claude" ? "medium" : "high",
        verifier_provider: otherInstalled,
        verifier_model: verifierModel,
        verifier_effort: "medium",
        auto_verify: true,
      });
    }

    const localized = getLocalizedPresets(lang, startModel("codex", providers, settings), providers.find((p) => p.id === "agy")?.defaultModel);
    const curated =
      providers.length > 0
        ? [
            ...localized.filter(
              (pr) =>
                isProviderInstalled(pr.primary_provider) &&
                (pr.mode === "single" || isProviderInstalled(pr.verifier_provider))
            ),
            ...localized.filter(
              (pr) =>
                !(
                  isProviderInstalled(pr.primary_provider) &&
                  (pr.mode === "single" || isProviderInstalled(pr.verifier_provider))
                )
            ),
          ]
        : localized;

    return [...quick, ...curated];
  })();

  // A project that came down to one line is not found folded when it has two sessions again.
  const onOneLine = folders.flatMap((f) => f.rows.filter((r) => r.shape === "line").map((r) => r.project.id)).join();
  useEffect(() => {
    setFolds((prev) => onOneLine.split(",").reduce((next, id) => withFold(next, "projects", id, false), prev));
  }, [onOneLine]);

  const projectMenu = (e: React.MouseEvent<HTMLElement>, proj: ProjectRecord) => {
    // Not on the field of a name: that has the menu of the system, for copying and pasting.
    if ((e.target as HTMLElement).closest("input")) return;
    const mine = { projectId: proj.id };
    setOpenMenu(mine);
    openItemMenu(e, {
      title: trText(`프로젝트: ${proj.name}`, `Project: ${proj.name}`),
      onClose: () => setOpenMenu((cur) => (cur === mine ? null : cur)),
      items: [
        { label: trText("새 세션", "New session"), icon: <Plus size={13} />, onSelect: () => setPresetProjectId(proj.id) },
        {
          label: trText("프로젝트 설정", "Project settings"),
          icon: <SlidersHorizontal size={13} />,
          onSelect: () => {
            setEditingProjId(proj.id);
            setEditingProjName(proj.name);
          },
        },
        ...(projects.length > 1
          ? [{ label: trText("프로젝트 빼기", "Remove project"), icon: <FolderMinus size={13} />, removes: true, onSelect: () => removeProject(proj) }]
          : []),
      ],
    });
  };

  const removeProject = (proj: ProjectRecord) => {
    const count = threads.filter((t) => t.project_id === proj.id).length;
    const lost = count > 0 ? trText(` 아카이브한 것까지 세션 ${count}개의 대화도 Bridge에서 지워집니다.`, ` Its ${count} session(s), archived ones included, are deleted from Bridge.`) : "";
    const ask = trText(
      `"${proj.name}" 프로젝트를 목록에서 뺄까요?${lost} 폴더의 파일은 지워지지 않습니다.`,
      `Remove the project "${proj.name}" from the list?${lost} Files on disk are not deleted.`
    );
    if (window.confirm(ask)) onDeleteProject(proj.id);
  };

  const renderProject = (row: ProjectRow, folder: FolderRows) => {
    const { project: proj, shape, threads: projThreads, allWaitingAbove } = row;
    const { group } = folder;
    const hasThreads = projThreads.length > 0;
    // A line has nothing to fold; while its session waits at the top, its name keeps the place.
    const isLine = shape === "line" && !allWaitingAbove;
    const isProjCollapsed = shape !== "line" && folds.projects.includes(proj.id) && !q;
    const canFold = hasThreads && shape !== "line" && !allWaitingAbove;
    const topDepth = shape === "list" ? 2 : 1;

    // The empty ones stand apart, so the two kinds change places only among themselves.
    const scope = shape === "empty" ? `${group}/empty` : group;
    const canDragProj = !q && editingProjId !== proj.id && (shape === "empty" ? folder.empties : folder.rows).length > 1;
    const isProjDragging = dragState?.kind === "project" && dragState.id === proj.id;
    const projDropPos = dropTarget?.kind === "project" && dropTarget.id === proj.id ? dropTarget.pos : null;
    const startProjectDrag = (e: React.DragEvent) => {
      if (!canDragProj) return;
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", proj.id);
      setDragState({ kind: "project", id: proj.id, scope });
    };

    const openProjectMenu = (e: React.MouseEvent<HTMLElement>) => projectMenu(e, proj);
    const moreButton = {
      title: trText("프로젝트 더 보기", "More for the project"),
      "aria-label": trText(`${proj.name} 프로젝트 더 보기`, `More for the project ${proj.name}`),
      "aria-haspopup": "menu" as const,
      "aria-expanded": openMenu?.projectId === proj.id,
      onClick: openProjectMenu,
    };

    const forms = (
      <>
        {editingProjId === proj.id && (
          <SideForm className="proj-edit-form" label={trText(`${proj.name} 프로젝트 설정`, `Settings of ${proj.name}`)} onClose={() => setEditingProjId(null)}>
            <input
              type="text"
              value={editingProjName}
              onChange={(e) => setEditingProjName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && editingProjName.trim()) {
                  void onUpdateProject(proj.id, { name: editingProjName.trim() });
                  setEditingProjId(null);
                }
              }}
              placeholder={trText("프로젝트 이름", "Project name")}
            />
            <div className="proj-group-pills">
              {PROJECT_GROUPS.map((g) => (
                <button
                  key={g}
                  type="button"
                  className={`mini-btn ${(proj.group_name || "개발") === g ? "active" : ""}`}
                  onClick={() => {
                    void onUpdateProject(proj.id, {
                      name: editingProjName.trim() || proj.name,
                      group_name: g,
                    });
                    // An empty one would vanish into the folded line of its new folder.
                    if (shape === "empty") setFold("empties", g, true);
                    setEditingProjId(null);
                  }}
                >
                  {groupLabel(g)}
                </button>
              ))}
            </div>
            <div className="proj-group-pills">
              {PROVIDER_CHOICES.map((opt) => {
                const info = providers.find((p) => p.id === opt.id);
                const installed = !info || info.installed;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className={`mini-btn ${proj.default_provider === opt.id ? "active" : ""}`}
                    disabled={providers.length > 0 && !installed}
                    title={
                      info
                        ? info.installed
                          ? info.version
                          : trText("미설치", "Not installed")
                        : opt.label
                    }
                    onClick={() => {
                      void onUpdateProject(proj.id, {
                        name: editingProjName.trim() || proj.name,
                        default_provider: opt.id,
                      });
                      setEditingProjId(null);
                    }}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </SideForm>
        )}

        {presetProjectId === proj.id && (
          <SideForm className="preset-menu" label={trText(`${proj.name}의 새 세션`, `New session in ${proj.name}`)} onClose={() => setPresetProjectId(null)}>
            <div className="preset-head">{trText("기본 프로바이더", "Default provider")}</div>
            <div className="proj-group-pills" style={{ padding: "0 4px 5px" }}>
              {PROVIDER_CHOICES.map((opt) => {
                const info = providers.find((p) => p.id === opt.id);
                const installed = !info || info.installed;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className={`mini-btn ${defaultProvider === opt.id ? "active" : ""}`}
                    disabled={providers.length > 0 && !installed}
                    title={
                      info
                        ? info.installed
                          ? info.version
                          : trText("미설치", "Not installed")
                        : opt.label
                    }
                    onClick={() => onChangeDefaultProvider(opt.id)}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
            <div className="preset-head">{trText("새 세션 유형 선택", "Choose session type")}</div>
            {sessionPresets.map((preset) => {
              const presetReady =
                isProviderInstalled(preset.primary_provider) &&
                (preset.mode === "single" || isProviderInstalled(preset.verifier_provider));
              return (
                <button
                  key={preset.label}
                  type="button"
                  className="preset-item"
                  style={presetReady ? undefined : { opacity: 0.55 }}
                  onClick={() => void handlePickPreset(proj.id, preset)}
                >
                  <strong>{preset.label}</strong>
                  <small>
                    {preset.desc}
                    {!presetReady ? ` (${trText("CLI 미설치", "CLI not installed")})` : ""}
                  </small>
                </button>
              );
            })}
            <label className="preset-wt">
              <input
                type="checkbox"
                checked={useWorktree}
                onChange={(e) => setUseWorktree(e.target.checked)}
              />
              <span>{trText("독립 git worktree 브랜치로 분리", "Isolate in a git worktree branch")}</span>
            </label>
          </SideForm>
        )}
      </>
    );

    const { topLevel, childrenByParent } = buildProjectThreadHierarchy(projThreads);
    const renderedIds = new Set<string>();

    const renderThreadNode = (t: ThreadRecord, siblingList: ThreadRecord[], dragScope: string, depth: number): React.ReactNode => {
      if (renderedIds.has(t.id)) return null;
      renderedIds.add(t.id);
      // It stands at the top while it waits; the sessions it started stay in the folder.
      if (!q && t.waitingApproval) {
        const started = childrenByParent.get(t.id) ?? [];
        return started.length > 0 ? (
          <React.Fragment key={t.id}>{started.map((c) => renderThreadNode(c, started, `child:${t.id}`, depth + 1))}</React.Fragment>
        ) : null;
      }
      const isSelected = selectedThreadId === t.id;
      const primaryName = shortProvider(t.primary_provider);
      const shortcutNum = shortcutByThreadId.get(t.id);
      const isThreadDragging = dragState?.kind === "thread" && dragState.id === t.id;
      const threadDropPos =
        dropTarget?.kind === "thread" && dropTarget.id === t.id ? dropTarget.pos : null;
      const canDragThread = !q && editingId !== t.id && siblingList.length > 1;
      const childThreads = childrenByParent.get(t.id) ?? [];
      // Started by a session of another project: it cannot stand under that one, so it is marked, always at the right.
      const remoteParent = t.parent_thread_id
        ? threads.find((p) => p.id === t.parent_thread_id && p.project_id !== t.project_id)
        : undefined;

      const beside = shape === "line" ? projectNameBeside(proj, t) : "";
      const name = (
        <span
          className="thread-item-title"
          onDoubleClick={(e) => {
            e.stopPropagation();
            setEditingId(t.id);
            setEditingTitle(t.title);
          }}
        >
          {t.title}
        </span>
      );

      const item = (
        <div
          className={`thread-item ${t.running ? "two-lines" : ""} ${isSelected && activeView !== "verifier" ? "selected" : ""}`}
          style={{ "--depth": depth } as React.CSSProperties}
          draggable={shape === "line" ? canDragProj && editingId !== t.id : canDragThread}
          onDragStart={(e) => {
            if (shape === "line") return startProjectDrag(e);
            if (!canDragThread) return;
            e.stopPropagation();
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", t.id);
            setDragState({ kind: "thread", id: t.id, scope: dragScope });
          }}
          onDragEnd={clearDrag}
          onClick={() => onSelectThread(t.id, "all")}
          role="button"
          tabIndex={0}
          title={
            (shortcutNum
              ? `${t.title} (${primaryName}, ⌘${shortcutNum})`
              : `${t.title} (${primaryName})`) + (shape === "line" ? `\n${proj.name}: ${proj.cwd}` : "")
          }
          onKeyDown={(e) => {
            // Not the keys of a button or of the name field inside.
            if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
            e.preventDefault();
            onSelectThread(t.id, "all");
          }}
        >
          {(t.waitingApproval || t.compacting || t.running) && (
            <span
              className={
                t.waitingApproval
                  ? "dot waiting"
                  : t.compacting
                    ? "dot compacting"
                    : "dot running"
              }
            />
          )}
          {editingId === t.id ? (
            <input
              className="rename-input"
              value={editingTitle}
              onChange={(e) => setEditingTitle(e.target.value)}
              onBlur={() => void commitRename()}
              onKeyDown={(e) => {
                if (e.key === "Enter") void commitRename();
                if (e.key === "Escape") setEditingId(null);
              }}
              onClick={(e) => e.stopPropagation()}
              autoFocus
            />
          ) : beside ? (
            <span className="thread-item-name">
              {name}
              <span className="thread-item-beside">{beside}</span>
            </span>
          ) : (
            name
          )}
          {t.running && <span className="thread-item-what">{t.liveTool?.summary ?? trText("일하는 중", "Working")}</span>}
          {remoteParent && (
            <span
              className="thread-item-parent"
              role="img"
              aria-label={trText(`상위 세션: ${remoteParent.title}`, `Parent session: ${remoteParent.title}`)}
              title={trText(`상위 세션: ${remoteParent.title}`, `Parent session: ${remoteParent.title}`)}
            >
              <CornerDownRight size={11} />
            </span>
          )}
          {t.worktree_branch && (
            <span
              title={`worktree: ${t.worktree_branch}`}
              style={{ display: "inline-flex", color: "var(--text-muted)", flexShrink: 0 }}
            >
              <GitBranch size={11} />
            </span>
          )}
          <button
            type="button"
            className={`thread-item-pin ${t.pinned ? "pinned" : ""}`}
            title={t.pinned ? trText("고정 해제", "Unpin") : trText("상단 고정", "Pin to top")}
            onClick={(e) => {
              e.stopPropagation();
              void onTogglePin(t.id, !t.pinned);
            }}
          >
            <Pin size={10} />
          </button>
          {(t.queued?.length ?? 0) > 0 && (
            <span
              className="thread-item-sub queued"
              title={trText("턴이 끝나면 순서대로 보낼 메시지", "Messages sent in order when the turn ends")}
            >
              {trText(`대기 ${t.queued!.length}`, `${t.queued!.length} queued`)}
            </span>
          )}
          {t.waitingApproval ? (
            <span className="thread-item-sub waiting">{trText("승인", "Approve")}</span>
          ) : t.compacting ? (
            <span
              className="thread-item-sub compacting"
            >
              {trText("압축 중", "Compacting")}
            </span>
          ) : !t.running && t.nextScheduleAt ? (
            <span className="thread-item-sub" title={trText("이 세션이 걸어 둔 다음 예약", "The next thing this session has scheduled")}>
              {trText(`예약 ${scheduleTime(t.nextScheduleAt)}`, `Next ${scheduleTime(t.nextScheduleAt)}`)}
            </span>
          ) : (
            cmdHeld && shortcutNum
              ? <span className="thread-item-kbd">⌘{shortcutNum}</span>
              : !t.running && <span className="thread-item-ago">{ago(t.updated_at)}</span>
          )}
          <button
            type="button"
            className="thread-item-del"
            title={trText("이름 변경", "Rename")}
            onClick={(e) => {
              e.stopPropagation();
              setEditingId(t.id);
              setEditingTitle(t.title);
            }}
          >
            <Pencil size={11} />
          </button>
          <button
            type="button"
            className="thread-item-del"
            title={trText("아카이브", "Archive")}
            onClick={(e) => {
              e.stopPropagation();
              void onToggleArchive(t.id, true);
            }}
          >
            <Archive size={11} />
          </button>
          <button
            type="button"
            className="thread-item-del"
            title={trText("세션 삭제", "Delete session")}
            onClick={(e) => {
              e.stopPropagation();
              onDeleteThread(t.id);
            }}
          >
            <Trash2 size={12} />
          </button>
        </div>
      );

      return (
        <div
          key={t.id}
          className={`thread-tree ${isThreadDragging ? "is-dragging" : ""} ${threadDropPos ? `drop-${threadDropPos}` : ""}`}
          onDragOver={(e) => {
            if (!dragState || dragState.kind !== "thread" || dragState.scope !== dragScope || dragState.id === t.id) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = "move";
            const rect = e.currentTarget.getBoundingClientRect();
            const pos: "before" | "after" = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
            setDropTarget((cur) =>
              cur?.kind === "thread" && cur.id === t.id && cur.pos === pos
                ? cur
                : { kind: "thread", id: t.id, pos }
            );
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDropTarget((cur) => (cur?.kind === "thread" && cur.id === t.id ? null : cur));
            }
          }}
          onDrop={(e) => {
            if (!dragState || dragState.kind !== "thread" || dragState.scope !== dragScope) return;
            e.preventDefault();
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            const pos: "before" | "after" = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
            const nextIds = reorderIds(
              siblingList.map((x) => x.id),
              dragState.id,
              t.id,
              pos
            );
            clearDrag();
            if (nextIds && onReorderThreads) {
              void onReorderThreads(nextIds);
            }
          }}
        >
          {shape === "line" ? (
            // Beside the row, not in it: what stands inside a button is not reached by a screen reader.
            <div className={`thread-row ${openMenu?.projectId === proj.id ? "menu-open" : ""}`} onContextMenu={openProjectMenu}>
              {item}
              <button type="button" className="thread-item-more" {...moreButton}>
                <MoreHorizontal size={13} />
              </button>
            </div>
          ) : (
            item
          )}

          {subSessions(t, depth + 1)}

          {childThreads.length > 0 && (
            <div className="child-session-list">
              {childThreads.map((child) => renderThreadNode(child, childThreads, `child:${t.id}`, depth + 1))}
            </div>
          )}
        </div>
      );
    };

    return (
      <div
        key={proj.id}
        className={`project-block is-${shape} ${isProjDragging ? "is-dragging" : ""} ${projDropPos ? `drop-${projDropPos}` : ""}`}
        onDragOver={(e) => {
          if (!dragState || dragState.kind !== "project" || dragState.scope !== scope || dragState.id === proj.id) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          const rect = e.currentTarget.getBoundingClientRect();
          const pos: "before" | "after" = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
          setDropTarget((cur) =>
            cur?.kind === "project" && cur.id === proj.id && cur.pos === pos ? cur : { kind: "project", id: proj.id, pos }
          );
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setDropTarget((cur) => (cur?.kind === "project" && cur.id === proj.id ? null : cur));
          }
        }}
        onDrop={(e) => {
          if (!dragState || dragState.kind !== "project" || dragState.scope !== scope) return;
          e.preventDefault();
          const rect = e.currentTarget.getBoundingClientRect();
          const pos: "before" | "after" = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
          const nextGroupIds = reorderIds(folder.projects.map((p) => p.id), dragState.id, proj.id, pos);
          clearDrag();
          if (nextGroupIds && onReorderProjects) {
            void onReorderProjects(folders.flatMap((f) => (f.group === group ? nextGroupIds : f.projects.map((p) => p.id))));
          }
        }}
      >
        {!isLine && (
          <div
            className={`project-header ${shape === "folder" ? "is-folder" : ""} ${openMenu?.projectId === proj.id ? "menu-open" : ""}`}
            style={{ "--depth": shape === "folder" ? 0 : shape === "empty" ? 2 : 1 } as React.CSSProperties}
            draggable={canDragProj}
            onDragStart={startProjectDrag}
            onDragEnd={clearDrag}
            onContextMenu={openProjectMenu}
          >
            <button
              type="button"
              className="project-title-btn"
              title={proj.cwd}
              aria-expanded={canFold ? !isProjCollapsed : undefined}
              onClick={() => {
                if (canFold) setFold("projects", proj.id, !isProjCollapsed);
              }}
            >
              {shape === "list" && canFold && (isProjCollapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />)}
              <span className="project-name">{proj.name}</span>
              {canFold && isProjCollapsed && <span className="project-count">{projThreads.length}</span>}
            </button>
            {allWaitingAbove && <span className="project-note">{trText("위에서 기다림", "Waiting above")}</span>}
            <div className="project-actions">
              <button type="button" className="icon-btn" {...moreButton}>
                <MoreHorizontal size={13} />
              </button>
              <button
                type="button"
                className="icon-btn"
                title={trText(`${proj.name}에 새 세션 만들기`, `Create new session in ${proj.name}`)}
                aria-label={trText(`${proj.name}에 새 세션 만들기`, `Create new session in ${proj.name}`)}
                onClick={() => setPresetProjectId((cur) => (cur === proj.id ? null : proj.id))}
              >
                <Plus size={13} />
              </button>
            </div>
          </div>
        )}

        {!isLine && forms}

        {hasThreads && !isProjCollapsed && (
          <div className="project-threads-list">
            {topLevel.map((t) => renderThreadNode(t, topLevel, proj.id, topDepth))}
            {projThreads.filter((t) => !renderedIds.has(t.id)).map((t) => renderThreadNode(t, projThreads, proj.id, topDepth))}
          </div>
        )}

        {isLine && forms}
      </div>
    );
  };

  const renderFolder = (folder: FolderRows) => {
    const { group, rows, empties } = folder;
    // Main has no line to unfold it with.
    const isGroupCollapsed = group !== "Main" && folds.groups.includes(group) && !q;
    const emptiesOpen = folds.empties.includes(group);
    return (
      <div key={group} className="sidebar-group">
        {group !== "Main" && (
          <button
            type="button"
            className="sidebar-group-head"
            aria-expanded={!isGroupCollapsed}
            onClick={() => setFold("groups", group, !isGroupCollapsed)}
          >
            <span className="sidebar-group-head-left">
              <span>{groupLabel(group)}</span>
            </span>
            <span className="sidebar-group-head-right">
              <span className="sidebar-group-count">{folder.projects.length}</span>
              {isGroupCollapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
            </span>
          </button>
        )}

        {!isGroupCollapsed && rows.map((row) => renderProject(row, folder))}

        {!isGroupCollapsed && empties.length > 0 && (
          <>
            <div className="project-header" style={{ "--depth": 1 } as React.CSSProperties}>
              <button
                type="button"
                className="project-title-btn"
                aria-expanded={emptiesOpen}
                onClick={() => setFold("empties", group, !emptiesOpen)}
              >
                {emptiesOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                <span className="project-name">{trText(`빈 프로젝트 ${empties.length}`, `Empty projects ${empties.length}`)}</span>
              </button>
            </div>
            {emptiesOpen && empties.map((row) => renderProject(row, folder))}
          </>
        )}
      </div>
    );
  };

  return (
    <aside
      ref={asideRef}
      className={`sidebar ${collapsed ? "is-collapsed" : "is-open"}`}
      style={{ width }}
      aria-hidden={collapsed || undefined}
    >
      <div
        className="sidebar-resizer"
        onMouseDown={startResize}
        title={trText("드래그해 사이드바 폭 조절", "Drag to resize sidebar")}
      />
      <div className="sidebar-top">
        <MacPicker />
        <button
          className="icon-btn"
          type="button"
          title={trText("프로젝트 폴더 추가", "Add project folder")}
          onClick={() => void openFolderPicker()}
        >
          <FolderPlus size={14} />
        </button>
      </div>

      <MacsWaiting />

      <div className="sidebar-search">
        <Search size={12} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
        <input
          type="text"
          placeholder={trText("세션 검색 (초성)", "Search sessions")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button
          type="button"
          className="kbd-pill"
          title={trText("빠른 세션 전환 (/go)", "Quick session switcher (/go)")}
          onClick={onOpenGoPalette}
        >
          ⌘K
        </button>
      </div>

      {adding && (
        <form className="add-project-form" onSubmit={handleAddProject}>
          <input
            type="text"
            placeholder={trText("폴더 경로 입력 또는 아래에서 선택", "Enter folder path or choose below")}
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
          />
          <input
            type="text"
            placeholder={trText("표시 이름 (비우면 폴더명)", "Display name (defaults to folder name)")}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <div className="proj-group-pills" style={{ alignItems: "center" }}>
            <span style={{ fontSize: 10.5, color: "var(--text-muted)", marginRight: 2 }}>
              {trText("기본 프로바이더", "Default provider")}
            </span>
            {PROVIDER_CHOICES.map((opt) => {
              const info = providers.find((p) => p.id === opt.id);
              const installed = !info || info.installed;
              return (
                <button
                  key={opt.id}
                  type="button"
                  className={`mini-btn ${effectiveProjProvider === opt.id ? "active" : ""}`}
                  disabled={providers.length > 0 && !installed}
                  title={info ? (info.installed ? info.version : trText("미설치", "Not installed")) : opt.label}
                  onClick={() => {
                    setNewProjProvider(opt.id);
                    onChangeDefaultProvider(opt.id);
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
          {dirList && (
            <div className="dir-browser">
              <div className="dir-shortcuts">
                {dirList.shortcuts.map((s) => (
                  <button
                    key={s.path}
                    type="button"
                    className="mini-btn"
                    onClick={() => void browseDir(s.path)}
                  >
                    {s.label}
                  </button>
                ))}
                {dirList.parent && (
                  <button
                    type="button"
                    className="mini-btn"
                    onClick={() => void browseDir(dirList.parent!)}
                  >
                    {trText("상위 폴더", "Parent folder")}
                  </button>
                )}
              </div>
              <div className="dir-entries">
                {dirList.entries.slice(0, 30).map((d) => (
                  <button
                    key={d.path}
                    type="button"
                    className="dir-entry"
                    onClick={() => setCwd(d.path)}
                    onDoubleClick={() => void browseDir(d.path)}
                    title={trText("클릭: 선택, 더블클릭: 들어가기", "Click: select, double-click: open")}
                  >
                    <Folder size={12} />
                    <span className="thread-item-title">{d.name}</span>
                    {d.isGit && <GitBranch size={11} style={{ color: "var(--accent)" }} />}
                  </button>
                ))}
              </div>
            </div>
          )}
          {err && <div style={{ color: "var(--danger)", fontSize: 12 }}>{err}</div>}
          <div className="add-project-actions">
            <button type="button" className="icon-btn" onClick={() => setAdding(false)}>
              {trText("취소", "Cancel")}
            </button>
            <button type="submit" className="primary-btn">
              {trText("이 폴더 추가", "Add folder")}
            </button>
          </div>
        </form>
      )}

      <div className="sidebar-scroll">
        {!q && waitingThreads.length > 0 && (
          <div className="sidebar-group waiting-group">
            <div className="project-header is-folder">
              <span className="project-name">{trText("내 답을 기다림", "Waiting for you")}</span>
            </div>
            {waitingThreads.map((t) => (
              <React.Fragment key={t.id}>
              <div
                className={`thread-item two-lines ${selectedThreadId === t.id && activeView !== "verifier" ? "selected" : ""}`}
                role="button"
                tabIndex={0}
                title={t.title}
                onClick={() => onSelectThread(t.id, "all")}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" && e.key !== " ") return;
                  e.preventDefault();
                  onSelectThread(t.id, "all");
                }}
              >
                <span className="thread-item-words">
                  <span className="thread-item-title">{t.title}</span>
                  <span className="thread-item-what">
                    {[
                      projects.find((p) => p.id === t.project_id)?.name,
                      /^ask_?(user_?)?question$/i.test(t.liveTool?.name ?? "") ? trText("질문", "question") : trText("승인", "approval"),
                    ]
                      .filter(Boolean)
                      .join(", ")}
                  </span>
                </span>
                {cmdHeld && shortcutByThreadId.has(t.id) && <span className="thread-item-kbd">⌘{shortcutByThreadId.get(t.id)}</span>}
                <span className="dot waiting" />
              </div>
              {subSessions(t, 2)}
              </React.Fragment>
            ))}
          </div>
        )}
        {(!q || shownBots.length > 0) && (
          <div className="sidebar-group bot-group">
            <div className="project-header is-folder">
              <span className="project-name">{trText("봇", "Bots")}</span>
              <button
                type="button"
                className="icon-btn"
                style={{ padding: "1px 3px" }}
                title={trText("봇 만들기", "New bot")}
                aria-label={trText("봇 만들기", "New bot")}
                onClick={onCreateBot}
              >
                <Plus size={13} />
              </button>
            </div>
            {shownBots.map((b) => (
              <button
                key={b.id}
                type="button"
                className={`thread-item bot-item ${selectedBotId === b.id ? "selected" : ""}`}
                onClick={() => onSelectBot(b)}
              >
                {b.mark && <span className="bot-mark">{b.mark}</span>}
                <span className="thread-item-title">{b.name}</span>
                {(b.needs > 0 || b.running) && (
                  <span className="bot-item-state">
                    {b.needs > 0 ? trText(`확인 ${b.needs}`, `${b.needs} to check`) : trText("일하는 중", "Working")}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
        {folders.map(renderFolder)}

        {archivedThreads.length > 0 && (
          <div className="archive-section">
            <button
              type="button"
              className="archive-toggle-btn"
              onClick={() => setShowArchived((v) => !v)}
            >
              {showArchived ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
              <Archive size={11} />
              <span>{trText(`아카이브 (${archivedThreads.length})`, `Archived (${archivedThreads.length})`)}</span>
            </button>
            {showArchived &&
              archivedThreads.map((t) => (
                <div
                  key={t.id}
                  className={`thread-item archived ${selectedThreadId === t.id ? "selected" : ""}`}
                  onClick={() => onSelectThread(t.id, "all")}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") onSelectThread(t.id, "all");
                  }}
                >
                  <span className={`dot ${t.primary_provider}`} />
                  <span className="thread-item-title">{t.title}</span>
                  <button
                    type="button"
                    className="thread-item-del"
                    title={trText("아카이브 복원", "Restore from archive")}
                    onClick={(e) => {
                      e.stopPropagation();
                      void onToggleArchive(t.id, false);
                    }}
                  >
                    <ArchiveRestore size={12} />
                  </button>
                </div>
              ))}
          </div>
        )}
      </div>

      <UsageLimits />

      <div className="sidebar-footer">
        <span className="sidebar-server">
          {health
            ? trText(`서버 ${health.rssMB} MB`, `Server ${health.rssMB} MB`)
            : trText("연결 확인 중", "Connecting")}
          {concurrentRuns > 0 ? trText(` (실행 ${concurrentRuns}/${runLimit})`, ` (Active ${concurrentRuns}/${runLimit})`) : ""}
        </span>
        <button
          type="button"
          className="icon-btn"
          title={theme === "dark" ? trText("라이트 모드", "Light mode") : trText("다크 모드", "Dark mode")}
          onClick={onToggleTheme}
        >
          {theme === "dark" ? <Sun size={13} /> : <Moon size={13} />}
        </button>
        <button type="button" className="icon-btn" title={trText("설정", "Settings")} onClick={onOpenSettings}>
          <Settings size={13} />
        </button>
      </div>
    </aside>
  );
}
