import React, { useState } from "react";
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderPlus,
  GitBranch,
  Moon,
  Pencil,
  Pin,
  Plus,
  Search,
  SlidersHorizontal,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../api";
import type {
  DirectoryListing,
  EffortLevel,
  HealthInfo,
  ProjectGroup,
  ProjectRecord,
  Provider,
  ThreadMode,
  ThreadRecord,
} from "../types";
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

export const THREAD_PRESETS: ThreadPreset[] = [
  {
    label: "페어: Neon 구현 + Claude 검증",
    desc: "Neon High 구현 후 Claude Sonnet(medium) 교차 검증",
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
    label: "페어: Claude Opus 구현 + Neon 검증",
    desc: "Opus 5.5(high) 구현 후 Neon High 두 번째 의견",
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
    label: "페어: Claude Opus 구현 + Codex 검증",
    desc: "Opus 5.5(high) 구현 후 Codex(gpt-6.1-sol) 독립 리뷰",
    mode: "pair",
    primary_provider: "claude",
    primary_model: "opus",
    primary_effort: "high",
    verifier_provider: "codex",
    verifier_model: "gpt-6.1-sol",
    verifier_effort: "high",
    auto_verify: true,
  },
  {
    label: "Main / 구현: Claude Opus (High)",
    desc: "일상 Main, 설계, SwiftUI 및 정밀 백엔드 구현 기본값",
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
    label: "잡무 / 정리: Claude Opus (Medium)",
    desc: "조회, 정리, 시간 정산 등 가벼운 작업",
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
    label: "단독: Antigravity (Neon High)",
    desc: "대규모 코드 탐색, 웹 QA, 윤문 (기존 ask 규칙 유지)",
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
    label: "단독: Codex (gpt-6.1-sol)",
    desc: "Codex CLI 독립 리뷰 및 구현",
    mode: "single",
    primary_provider: "codex",
    primary_model: "gpt-6.1-sol",
    primary_effort: "high",
    verifier_provider: "claude",
    verifier_model: "sonnet",
    verifier_effort: "medium",
    auto_verify: false,
  },
];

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
  selectedThreadId: string | null;
  activeView: "all" | "split" | "primary" | "verifier";
  health: HealthInfo | null;
  concurrentRuns: number;
  theme: "light" | "dark";
  onToggleTheme: () => void;
  onOpenGoPalette: () => void;
  onSelectThread: (id: string, view?: "all" | "split" | "primary" | "verifier") => void;
  onInspectSubagent?: (threadId: string, subagentId: string) => void;
  onCreateThread: (projectId: string, preset: ThreadPreset, useWorktree: boolean) => Promise<void>;
  onRenameThread: (id: string, title: string) => Promise<void>;
  onTogglePin: (id: string, nextPinned: boolean) => Promise<void>;
  onToggleArchive: (id: string, nextArchived: boolean) => Promise<void>;
  onDeleteThread: (id: string) => void;
  onCreateProject: (name: string, cwd: string) => Promise<void>;
  onUpdateProject: (id: string, patch: { name?: string; group_name?: ProjectGroup }) => Promise<void>;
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
  selectedThreadId,
  activeView,
  health,
  concurrentRuns,
  theme,
  onToggleTheme,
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
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [cwd, setCwd] = useState("");
  const [name, setName] = useState("");
  const [err, setErr] = useState("");
  const [dirList, setDirList] = useState<DirectoryListing | null>(null);
  const [presetProjectId, setPresetProjectId] = useState<string | null>(null);
  const [useWorktree, setUseWorktree] = useState(false);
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

  const openFolderPicker = async () => {
    if (window.bridgeDesktop?.pickDirectory) {
      const picked = await window.bridgeDesktop.pickDirectory();
      if (picked) {
        await onCreateProject("", picked);
        return;
      }
    }
    setAdding((v) => !v);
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
      await onCreateProject(name.trim(), cwd.trim());
      setCwd("");
      setName("");
      setAdding(false);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "프로젝트 추가 실패");
    }
  };

  const handlePickPreset = async (projectId: string, preset: ThreadPreset) => {
    setErr("");
    try {
      await onCreateThread(projectId, preset, useWorktree);
      setPresetProjectId(null);
      setUseWorktree(false);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "세션 생성 실패");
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

  return (
    <aside
      ref={asideRef}
      className={`sidebar ${collapsed ? "is-collapsed" : "is-open"}`}
      style={{ width }}
      aria-hidden={collapsed || undefined}
    >
      <div className="sidebar-resizer" onMouseDown={startResize} title="드래그해 사이드바 폭 조절" />
      <div className="sidebar-top">
        <div className="brand">
          <span>Bridge</span>
        </div>
        <button
          className="icon-btn"
          type="button"
          title="프로젝트 폴더 추가"
          onClick={() => void openFolderPicker()}
        >
          <FolderPlus size={14} />
        </button>
      </div>

      <div className="sidebar-search">
        <Search size={12} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
        <input
          type="text"
          placeholder="세션 검색 (초성)"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button
          type="button"
          className="kbd-pill"
          title="빠른 세션 전환 (/go)"
          onClick={onOpenGoPalette}
        >
          ⌘K
        </button>
      </div>

      {adding && (
        <form className="add-project-form" onSubmit={handleAddProject}>
          <input
            type="text"
            placeholder="폴더 경로 입력 또는 아래에서 선택"
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
          />
          <input
            type="text"
            placeholder="표시 이름 (비우면 폴더명)"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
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
                    상위 폴더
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
                    title="클릭: 선택, 더블클릭: 들어가기"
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
              취소
            </button>
            <button type="submit" className="primary-btn">
              이 폴더 추가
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
                    <span>{group}</span>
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
                            title="프로젝트 이름과 그룹 변경"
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
                              title="목록에서 프로젝트 제거 (디스크 파일 유지)"
                              onClick={() => {
                                if (
                                  window.confirm(
                                    `"${proj.name}" 프로젝트를 목록에서 제거할까요? 실제 폴더 파일은 지워지지 않습니다.`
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
                            title={`${proj.name}에 새 세션 만들기`}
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
                            placeholder="프로젝트 이름"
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
                                {g}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      {presetProjectId === proj.id && (
                        <div className="preset-menu">
                          <div className="preset-head">새 세션 유형 선택</div>
                          {THREAD_PRESETS.map((preset) => (
                            <button
                              key={preset.label}
                              type="button"
                              className="preset-item"
                              onClick={() => void handlePickPreset(proj.id, preset)}
                            >
                              <strong>{preset.label}</strong>
                              <small>{preset.desc}</small>
                            </button>
                          ))}
                          <label className="preset-wt">
                            <input
                              type="checkbox"
                              checked={useWorktree}
                              onChange={(e) => setUseWorktree(e.target.checked)}
                            />
                            <span>독립 git worktree 브랜치로 분리</span>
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
                                {(t.waitingApproval || t.running) && (
                                  <span className={t.waitingApproval ? "dot waiting" : "dot running"} />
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
                                  title={t.pinned ? "고정 해제" : "상단 고정"}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void onTogglePin(t.id, !t.pinned);
                                  }}
                                >
                                  <Pin size={10} />
                                </button>
                                {t.waitingApproval ? (
                                  <span className="thread-item-sub waiting">승인</span>
                                ) : (
                                  shortcutNum && <span className="thread-item-kbd">⌘{shortcutNum}</span>
                                )}
                                <button
                                  type="button"
                                  className="thread-item-del"
                                  title="이름 변경"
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
                                  title="아카이브"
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
                                  title="세션 삭제"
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
                                            ? "실행 중"
                                            : sa.status === "error"
                                              ? "오류"
                                              : "완료"}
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
                                        <span className="thread-item-title">{verifierName} 검증 세션</span>
                                        <span className="thread-item-sub">
                                          {t.verifier_sid ? "연결됨" : "대기"}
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
                                          {primaryName} &lt;-&gt; {verifierName} 분할 보기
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
              <span>아카이브 ({archivedThreads.length})</span>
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
                    title="아카이브 복원"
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

      <div className="sidebar-footer">
        <span>
          {health ? `서버 ${health.rssMB} MB` : "연결 확인 중"}
          {concurrentRuns > 0 ? ` (실행 ${concurrentRuns}/5)` : ""}
        </span>
        <button
          type="button"
          className="icon-btn"
          title={theme === "dark" ? "라이트 모드" : "다크 모드"}
          onClick={onToggleTheme}
        >
          {theme === "dark" ? <Sun size={13} /> : <Moon size={13} />}
        </button>
      </div>
    </aside>
  );
}
