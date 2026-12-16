import React, { useEffect, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  Folder,
  FolderPlus,
  GitBranch,
  Moon,
  Pencil,
  Pin,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../api";
import { tr, useI18n, type Lang } from "../i18n";
import { UsageLimits } from "./UsageLimits";
import type {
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
import { CODEX_FALLBACK_MODEL } from "../types";
import { scoreGoMatch } from "../utils/fuzzyGo";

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

export const PROJECT_GROUPS: ProjectGroup[] = ["Main", "회사", "개발", "학교", "생활"];

export function buildProjectThreadHierarchy(projThreads: ThreadRecord[]): {
  topLevel: ThreadRecord[];
  childrenByParent: Map<string, ThreadRecord[]>;
} {
  const idSet = new Set(projThreads.map((t) => t.id));
  const topLevel: ThreadRecord[] = [];
  const childrenByParent = new Map<string, ThreadRecord[]>();
  for (const t of projThreads) {
    const pid = t.parent_thread_id;
    if (pid && pid !== t.id && idSet.has(pid)) {
      const list = childrenByParent.get(pid);
      if (list) list.push(t);
      else childrenByParent.set(pid, [t]);
    } else {
      topLevel.push(t);
    }
  }
  return { topLevel, childrenByParent };
}

export function getOrderedVisibleThreads(
  projects: ProjectRecord[],
  threads: ThreadRecord[]
): ThreadRecord[] {
  const active = threads.filter((t) => !t.archived);
  const ordered: ThreadRecord[] = [];
  const visited = new Set<string>();
  const pushWithChildren = (t: ThreadRecord, childrenByParent: Map<string, ThreadRecord[]>) => {
    if (visited.has(t.id)) return;
    visited.add(t.id);
    ordered.push(t);
    for (const child of childrenByParent.get(t.id) ?? []) {
      pushWithChildren(child, childrenByParent);
    }
  };
  for (const group of PROJECT_GROUPS) {
    const groupProjs = projects.filter((p) => (p.group_name || "개발") === group);
    for (const proj of groupProjs) {
      const projThreads = active.filter((t) => t.project_id === proj.id);
      const { topLevel, childrenByParent } = buildProjectThreadHierarchy(projThreads);
      for (const t of topLevel) {
        pushWithChildren(t, childrenByParent);
      }
      // Fallback in case of cyclic parent pointers
      for (const t of projThreads) {
        pushWithChildren(t, childrenByParent);
      }
    }
  }
  return ordered;
}

const PROVIDER_CHOICES: Array<{ id: Provider; label: string }> = [
  { id: "claude", label: "Claude Code" },
  { id: "agy", label: "Antigravity" },
  { id: "codex", label: "Codex" },
];

function providerFullName(p: Provider): string {
  return p === "claude" ? "Claude Code" : p === "codex" ? "Codex" : "Antigravity";
}

function getDefaultModelForProvider(p: Provider, providers: ProviderInfo[]): string {
  const info = providers.find((x) => x.id === p);
  if (info && info.models.length > 0) return info.defaultModel ?? info.models[0].id;
  if (p === "claude") return "opus";
  if (p === "codex") return CODEX_FALLBACK_MODEL;
  return "gemini-4-neon-high";
}

function getVerifierModelForProvider(p: Provider, providers: ProviderInfo[]): string {
  const info = providers.find((x) => x.id === p);
  if (p === "claude") {
    const sonnet = info?.models.find((m) => m.id === "sonnet");
    return sonnet?.id ?? info?.models[0]?.id ?? "sonnet";
  }
  if (info && info.models.length > 0) return info.defaultModel ?? info.models[0].id;
  if (p === "codex") return CODEX_FALLBACK_MODEL;
  return "gemini-4-neon-high";
}

function getLocalizedPresets(lang: Lang, codexModel: string = CODEX_FALLBACK_MODEL): ThreadPreset[] {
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
      verifier_model: "gemini-4-neon-high",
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
      primary_model: "gemini-4-neon-high",
      primary_effort: "high",
      verifier_provider: "claude",
      verifier_model: "sonnet",
      verifier_effort: "medium",
      auto_verify: true,
    },
    {
      label: tr("Main / 구현: Claude Opus (High)", "Main / Build: Claude Opus (High)", lang),
      desc: tr(
        "일상 Main, 설계, SwiftUI 및 정밀 백엔드 구현 기본값",
        "Default for daily Main, architecture, and precise implementation",
        lang
      ),
      mode: "single",
      primary_provider: "claude",
      primary_model: "opus",
      primary_effort: "high",
      verifier_provider: "agy",
      verifier_model: "gemini-4-neon-high",
      verifier_effort: "high",
      auto_verify: false,
    },
    {
      label: tr("잡무 / 정리: Claude Opus (Medium)", "Quick / Tidy: Claude Opus (Medium)", lang),
      desc: tr(
        "조회, 정리, 시간 정산 등 가벼운 작업",
        "Lightweight lookups, cleanup, and quick tasks",
        lang
      ),
      mode: "single",
      primary_provider: "claude",
      primary_model: "opus",
      primary_effort: "medium",
      verifier_provider: "agy",
      verifier_model: "gemini-4-neon-high",
      verifier_effort: "medium",
      auto_verify: false,
    },
    {
      label: tr("단독: Antigravity (Neon High)", "Single: Antigravity (Neon High)", lang),
      desc: tr(
        "대규모 코드 탐색, 웹 QA, 윤문 (기존 ask 규칙 유지)",
        "Large codebase exploration, web QA, and copy editing",
        lang
      ),
      mode: "single",
      primary_provider: "agy",
      primary_model: "gemini-4-neon-high",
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

interface SidebarProps {
  asideRef?: React.RefObject<HTMLElement | null>;
  collapsed: boolean;
  width: number;
  onWidthChange: (next: number) => void;
  projects: ProjectRecord[];
  threads: ThreadRecord[];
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
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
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

  const reorderIds = (ids: string[], sourceId: string, targetId: string, pos: "before" | "after"): string[] | null => {
    if (sourceId === targetId) return null;
    const filtered = ids.filter((id) => id !== sourceId);
    const targetIdx = filtered.indexOf(targetId);
    if (targetIdx < 0) return null;
    const insertIdx = pos === "before" ? targetIdx : targetIdx + 1;
    filtered.splice(insertIdx, 0, sourceId);
    return filtered;
  };

  const q = query.trim();
  const archivedThreads = threads.filter((t) => Boolean(t.archived));
  const activeThreads = threads.filter((t) => !t.archived);

  const groupedProjects = PROJECT_GROUPS.map((group) => ({
    group,
    projects: projects.filter((p) => (p.group_name || "개발") === group),
  })).filter((g) => g.projects.length > 0);

  const shortcutByThreadId = new Map<string, number>();
  getOrderedVisibleThreads(projects, threads)
    .slice(0, 9)
    .forEach((t, idx) => shortcutByThreadId.set(t.id, idx + 1));

  const sessionPresets: ThreadPreset[] = (() => {
    const primary = defaultProvider;
    const primaryModel = getDefaultModelForProvider(primary, providers);
    const otherInstalled = providers.find((p) => p.installed && p.id !== primary)?.id;
    const fallbackVerifier: Provider = otherInstalled ?? (primary === "claude" ? "agy" : "claude");
    const verifierModel = getVerifierModelForProvider(fallbackVerifier, providers);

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

    const localized = getLocalizedPresets(lang, getDefaultModelForProvider("codex", providers));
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
        <div className="brand">
          <span>Bridge</span>
        </div>
        <button
          className="icon-btn"
          type="button"
          title={trText("프로젝트 폴더 추가", "Add project folder")}
          onClick={() => void openFolderPicker()}
        >
          <FolderPlus size={14} />
        </button>
      </div>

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
        {groupedProjects.map(({ group, projects: groupList }) => {
          const isGroupCollapsed = Boolean(collapsedGroups[group]) && !q;
          return (
            <div key={group} className="sidebar-group">
              {group !== "Main" && (
                <button
                  type="button"
                  className="sidebar-group-head"
                  onClick={() =>
                    setCollapsedGroups((prev) => ({ ...prev, [group]: !prev[group] }))
                  }
                >
                  <span className="sidebar-group-head-left">
                    <span>{groupLabel(group)}</span>
                  </span>
                  <span className="sidebar-group-head-right">
                    <span className="sidebar-group-count">{groupList.length}</span>
                    {isGroupCollapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
                  </span>
                </button>
              )}

              {!isGroupCollapsed &&
                groupList.map((proj) => {
                  const projThreads = activeThreads.filter((t) => {
                    if (t.project_id !== proj.id) return false;
                    if (!q) return true;
                    return scoreGoMatch(q, `${proj.name} ${t.title}`) !== null;
                  });
                  if (q && projThreads.length === 0) return null;
                  const isProjCollapsed = Boolean(collapsedProjects[proj.id]) && !q;
                  const hasThreads = projThreads.length > 0;

                  const isProjDragging = dragState?.kind === "project" && dragState.id === proj.id;
                  const projDropPos =
                    dropTarget?.kind === "project" && dropTarget.id === proj.id ? dropTarget.pos : null;
                  const canDragProj = !q && editingProjId !== proj.id && groupList.length > 1;

                  return (
                    <div
                      key={proj.id}
                      className={`project-block ${hasThreads ? "" : "empty"} ${isProjDragging ? "is-dragging" : ""} ${projDropPos ? `drop-${projDropPos}` : ""}`}
                      onDragOver={(e) => {
                        if (!dragState || dragState.kind !== "project" || dragState.scope !== group || dragState.id === proj.id) return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = "move";
                        const rect = e.currentTarget.getBoundingClientRect();
                        const pos: "before" | "after" = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                        setDropTarget((cur) =>
                          cur?.kind === "project" && cur.id === proj.id && cur.pos === pos
                            ? cur
                            : { kind: "project", id: proj.id, pos }
                        );
                      }}
                      onDragLeave={(e) => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                          setDropTarget((cur) => (cur?.kind === "project" && cur.id === proj.id ? null : cur));
                        }
                      }}
                      onDrop={(e) => {
                        if (!dragState || dragState.kind !== "project" || dragState.scope !== group) return;
                        e.preventDefault();
                        const rect = e.currentTarget.getBoundingClientRect();
                        const pos: "before" | "after" = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                        const nextGroupIds = reorderIds(
                          groupList.map((p) => p.id),
                          dragState.id,
                          proj.id,
                          pos
                        );
                        clearDrag();
                        if (nextGroupIds && onReorderProjects) {
                          const allOrdered: string[] = [];
                          for (const g of groupedProjects) {
                            if (g.group === group) allOrdered.push(...nextGroupIds);
                            else allOrdered.push(...g.projects.map((p) => p.id));
                          }
                          void onReorderProjects(allOrdered);
                        }
                      }}
                    >
                      <div
                        className="project-header"
                        draggable={canDragProj}
                        onDragStart={(e) => {
                          if (!canDragProj) return;
                          e.dataTransfer.effectAllowed = "move";
                          e.dataTransfer.setData("text/plain", proj.id);
                          setDragState({ kind: "project", id: proj.id, scope: group });
                        }}
                        onDragEnd={clearDrag}
                      >
                        <button
                          type="button"
                          className="project-title-btn"
                          title={proj.cwd}
                          onClick={() => {
                            if (hasThreads) {
                              setCollapsedProjects((prev) => ({ ...prev, [proj.id]: !prev[proj.id] }));
                            }
                          }}
                        >
                          <span className="project-name">{proj.name}</span>
                          {hasThreads && isProjCollapsed && (
                            <span className="project-count">{projThreads.length}</span>
                          )}
                        </button>
                        <div className="project-actions">
                          <button
                            type="button"
                            className="project-remove-btn"
                            title={trText("프로젝트 이름과 그룹 변경", "Edit project name, group, and provider")}
                            onClick={() => {
                              if (editingProjId === proj.id) {
                                setEditingProjId(null);
                              } else {
                                setEditingProjId(proj.id);
                                setEditingProjName(proj.name);
                              }
                            }}
                          >
                            <SlidersHorizontal size={11} />
                          </button>
                          {projects.length > 1 && (
                            <button
                              type="button"
                              className="project-remove-btn"
                              title={trText(
                                "목록에서 프로젝트 제거 (디스크 파일 유지)",
                                "Remove project from list (keeps files on disk)"
                              )}
                              onClick={() => {
                                if (
                                  window.confirm(
                                    trText(
                                      `"${proj.name}" 프로젝트를 목록에서 제거할까요? 실제 폴더 파일은 지워지지 않습니다.`,
                                      `Remove "${proj.name}" from the project list? Files on disk will not be deleted.`
                                    )
                                  )
                                ) {
                                  onDeleteProject(proj.id);
                                }
                              }}
                            >
                              <X size={11} />
                            </button>
                          )}
                          <button
                            type="button"
                            className="icon-btn"
                            style={{ padding: "1px 3px" }}
                            title={trText(`${proj.name}에 새 세션 만들기`, `Create new session in ${proj.name}`)}
                            onClick={() =>
                              setPresetProjectId((cur) => (cur === proj.id ? null : proj.id))
                            }
                          >
                            <Plus size={13} />
                          </button>
                        </div>
                      </div>

                      {editingProjId === proj.id && (
                        <div className="proj-edit-form">
                          <input
                            type="text"
                            value={editingProjName}
                            onChange={(e) => setEditingProjName(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && editingProjName.trim()) {
                                void onUpdateProject(proj.id, { name: editingProjName.trim() });
                                setEditingProjId(null);
                              }
                              if (e.key === "Escape") setEditingProjId(null);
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
                        </div>
                      )}

                      {presetProjectId === proj.id && (
                        <div className="preset-menu">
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
                        </div>
                      )}

                      {hasThreads && !isProjCollapsed && (() => {
                        const { topLevel, childrenByParent } = buildProjectThreadHierarchy(projThreads);
                        const renderedIds = new Set<string>();

                        const renderThreadNode = (
                          t: ThreadRecord,
                          siblingList: ThreadRecord[],
                          dragScope: string,
                          isChild: boolean
                        ): React.ReactNode => {
                          if (renderedIds.has(t.id)) return null;
                          renderedIds.add(t.id);
                          const isSelected = selectedThreadId === t.id;
                          const primaryName = shortProvider(t.primary_provider);
                          const verifierName = shortProvider(t.verifier_provider);
                          const shortcutNum = shortcutByThreadId.get(t.id);
                          const isThreadDragging = dragState?.kind === "thread" && dragState.id === t.id;
                          const threadDropPos =
                            dropTarget?.kind === "thread" && dropTarget.id === t.id ? dropTarget.pos : null;
                          const canDragThread = !q && editingId !== t.id && siblingList.length > 1;
                          const childThreads = childrenByParent.get(t.id) ?? [];
                          // Child of a session in another project: no indentation possible here, so mark it.
                          const remoteParent =
                            !isChild && t.parent_thread_id
                              ? threads.find((p) => p.id === t.parent_thread_id && p.project_id !== t.project_id)
                              : undefined;

                          return (
                            <div
                              key={t.id}
                              className={`thread-tree ${isChild ? "is-child-tree" : ""} ${isThreadDragging ? "is-dragging" : ""} ${threadDropPos ? `drop-${threadDropPos}` : ""}`}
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
                              <div
                                className={`thread-item ${isChild ? "is-child" : ""} ${isSelected && activeView !== "verifier" ? "selected" : ""}`}
                                draggable={canDragThread}
                                onDragStart={(e) => {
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
                                  shortcutNum
                                    ? `${t.title} (${primaryName}, ⌘${shortcutNum})`
                                    : `${t.title} (${primaryName})`
                                }
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === " ") onSelectThread(t.id, "all");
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
                                {remoteParent && (
                                  <span
                                    className="thread-item-parent"
                                    title={trText(`상위 세션: ${remoteParent.title}`, `Parent session: ${remoteParent.title}`)}
                                  >
                                    <CornerDownRight size={11} />
                                  </span>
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
                                ) : (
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
                                )}
                                {t.worktree_branch && (
                                  <span
                                    title={`worktree: ${t.worktree_branch}`}
                                    style={{ display: "inline-flex", color: "var(--accent)", flexShrink: 0 }}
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
                                    title={trText("문맥 압축이 진행 중입니다", "Context compaction in progress")}
                                  >
                                    {t.compacting.reason === "manual"
                                      ? trText("압축 중", "Compacting")
                                      : trText("자동 압축", "Compacting")}
                                  </span>
                                ) : (
                                  shortcutNum && <span className="thread-item-kbd">⌘{shortcutNum}</span>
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

                              {((t.mode === "pair" && isSelected) || (t.subagents && t.subagents.length > 0)) && (
                                <div className="sub-session-list">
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
                                  {t.mode === "pair" && isSelected && (
                                    <>
                                      <div
                                        className={`sub-session-item ${isSelected && activeView === "verifier" ? "selected" : ""}`}
                                        onClick={() => onSelectThread(t.id, "verifier")}
                                        role="button"
                                        tabIndex={0}
                                        onKeyDown={(e) => {
                                          if (e.key === "Enter" || e.key === " ") onSelectThread(t.id, "verifier");
                                        }}
                                      >
                                        <span className="thread-item-title">
                                          {trText(`${verifierName} 검증 세션`, `${verifierName} verifier`)}
                                        </span>
                                        <span className="thread-item-sub">
                                          {t.verifier_sid ? trText("연결됨", "Connected") : trText("대기", "Idle")}
                                        </span>
                                      </div>
                                      <div
                                        className={`sub-session-item ${isSelected && activeView === "split" ? "selected" : ""}`}
                                        onClick={() => onSelectThread(t.id, "split")}
                                        role="button"
                                        tabIndex={0}
                                        onKeyDown={(e) => {
                                          if (e.key === "Enter" || e.key === " ") onSelectThread(t.id, "split");
                                        }}
                                      >
                                        <span className="thread-item-title">
                                          {trText(
                                            `${primaryName} <-> ${verifierName} 분할 보기`,
                                            `${primaryName} <-> ${verifierName} split view`
                                          )}
                                        </span>
                                      </div>
                                    </>
                                  )}
                                </div>
                              )}

                              {childThreads.length > 0 && (
                                <div className="child-session-list">
                                  {childThreads.map((child) =>
                                    renderThreadNode(child, childThreads, `child:${t.id}`, true)
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        };

                        return (
                          <div className="project-threads-list">
                            {topLevel.map((t) => renderThreadNode(t, topLevel, proj.id, false))}
                            {projThreads
                              .filter((t) => !renderedIds.has(t.id))
                              .map((t) => renderThreadNode(t, projThreads, proj.id, false))}
                          </div>
                        );
                      })()}
                    </div>
                  );
                })}
            </div>
          );
        })}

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
        <span>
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
