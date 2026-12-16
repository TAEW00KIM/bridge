import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FileCode2,
  GitBranch,
  MessageSquarePlus,
  Send,
  Trash2,
  X,
} from "lucide-react";
import { tr, useI18n, type Lang } from "../i18n";
import { api } from "../api";
import { openFileContextMenu, resolveAbsPath } from "./FileContextMenu";
import {
  extractUntrackedPaths,
  formatDiffCommentsPrompt,
  parseUnifiedDiff,
  sortFilesForReviewTour,
  type DiffReviewComment,
  type DiffTourGroupId,
  type ParsedDiffFile,
  type ParsedDiffLine,
} from "../utils/diffTour";
import type { DecisionFlag, DiagnosticsReport, GitSnapshot, WorktreeMergePreview } from "../types";

interface DiffReviewPaneProps {
  threadId?: string;
  worktreeBranch?: string | null;
  git: GitSnapshot | null;
  activeCwd: string;
  decisionFlags?: DecisionFlag[];
  diagnostics?: DiagnosticsReport | null;
  onRunDiagnostics?: () => Promise<void>;
  onOpenFile: (filePath: string, lineHint?: string) => void;
  onSendReviewPrompt?: (prompt: string) => void;
  onPrefillPrompt?: (prompt: string) => void;
  onWorktreeMerged?: () => void;
}

function groupLabel(group: DiffTourGroupId, lang: Lang): string {
  if (group === "core") return tr("핵심 로직", "Core logic", lang);
  if (group === "interface") return tr("타입과 설정", "Types / Config", lang);
  if (group === "ui") return tr("스타일과 UI", "Styles / UI", lang);
  if (group === "tests") return tr("테스트", "Tests", lang);
  return tr("문서와 기타", "Docs / Other", lang);
}

function statusBadge(status: ParsedDiffFile["status"]): string {
  if (status === "added") return "A";
  if (status === "deleted") return "D";
  if (status === "renamed") return "R";
  return "M";
}

export function DiffReviewPane({
  threadId,
  worktreeBranch,
  git,
  activeCwd,
  decisionFlags = [],
  diagnostics = null,
  onRunDiagnostics,
  onOpenFile,
  onSendReviewPrompt,
  onPrefillPrompt,
  onWorktreeMerged,
}: DiffReviewPaneProps) {
  const { t, lang } = useI18n();
  const [viewMode, setViewMode] = useState<"tour" | "all">("tour");
  const [tourIndex, setTourIndex] = useState(0);
  const [collapsedIds, setCollapsedIds] = useState<Record<string, boolean>>({});
  const [reviewedIds, setReviewedIds] = useState<Record<string, boolean>>({});
  const [comments, setComments] = useState<DiffReviewComment[]>([]);
  const [diagRunning, setDiagRunning] = useState(false);
  const [diagOpen, setDiagOpen] = useState(true);
  const [mergePreview, setMergePreview] = useState<WorktreeMergePreview | null>(null);
  const [mergeLoading, setMergeLoading] = useState(false);
  const [merging, setMerging] = useState(false);
  const [cleanupAfterMerge, setCleanupAfterMerge] = useState(true);
  const [mergeNotice, setMergeNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [activeDraft, setActiveDraft] = useState<{
    filePath: string;
    lineKey: string;
    lineNumber: number | null;
    lineKind: "add" | "del" | "ctx";
    lineText: string;
    body: string;
  } | null>(null);

  const parsedFiles = useMemo(() => parseUnifiedDiff(git?.diff ?? ""), [git?.diff]);
  const tourFiles = useMemo(() => sortFilesForReviewTour(parsedFiles), [parsedFiles]);
  const untrackedFiles = useMemo(() => extractUntrackedPaths(git?.changedFiles ?? []), [git?.changedFiles]);

  useEffect(() => {
    if (tourIndex >= tourFiles.length && tourFiles.length > 0) {
      setTourIndex(tourFiles.length - 1);
    } else if (tourFiles.length === 0) {
      setTourIndex(0);
    }
  }, [tourFiles.length, tourIndex]);

  const totalStats = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const f of parsedFiles) {
      additions += f.additions;
      deletions += f.deletions;
    }
    return { additions, deletions };
  }, [parsedFiles]);

  const reviewedCount = useMemo(
    () => tourFiles.filter((f) => Boolean(reviewedIds[f.id])).length,
    [tourFiles, reviewedIds]
  );

  const commentsByLine = useMemo(() => {
    const map = new Map<string, DiffReviewComment[]>();
    for (const c of comments) {
      const list = map.get(c.lineKey);
      if (list) list.push(c);
      else map.set(c.lineKey, [c]);
    }
    return map;
  }, [comments]);

  const displayedFiles = useMemo(() => {
    if (tourFiles.length === 0) return [];
    if (viewMode === "tour") {
      return [tourFiles[Math.min(tourIndex, tourFiles.length - 1)]];
    }
    return tourFiles;
  }, [tourFiles, viewMode, tourIndex]);

  const toggleCollapseAll = (collapse: boolean) => {
    const next: Record<string, boolean> = {};
    for (const f of tourFiles) next[f.id] = collapse;
    setCollapsedIds(next);
  };

  const openLineDraft = (filePath: string, line: ParsedDiffLine) => {
    setActiveDraft({
      filePath,
      lineKey: line.key,
      lineNumber: line.newLine ?? line.oldLine,
      lineKind: line.kind,
      lineText: line.text,
      body: "",
    });
  };

  const submitDraft = () => {
    if (!activeDraft || !activeDraft.body.trim()) return;
    setComments((prev) => [
      ...prev,
      {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        filePath: activeDraft.filePath,
        lineKey: activeDraft.lineKey,
        lineNumber: activeDraft.lineNumber,
        lineKind: activeDraft.lineKind,
        lineText: activeDraft.lineText,
        body: activeDraft.body.trim(),
      },
    ]);
    setActiveDraft(null);
  };

  const removeComment = (commentId: string) => {
    setComments((prev) => prev.filter((c) => c.id !== commentId));
  };

  const handleSendAllComments = (mode: "send" | "prefill") => {
    if (comments.length === 0) return;
    const prompt = formatDiffCommentsPrompt(comments, git?.branch);
    if (!prompt) return;
    if (mode === "send" && onSendReviewPrompt) {
      onSendReviewPrompt(prompt);
      setComments([]);
      setActiveDraft(null);
    } else if (mode === "prefill" && onPrefillPrompt) {
      onPrefillPrompt(prompt);
    }
  };

  const currentTourFile = tourFiles[Math.min(tourIndex, Math.max(0, tourFiles.length - 1))];

  const loadMergePreview = async () => {
    if (!threadId || !worktreeBranch || mergeLoading) return;
    setMergeLoading(true);
    setMergeNotice(null);
    try {
      const res = await api.getWorktreeMergePreview(threadId);
      setMergePreview(res.preview);
    } catch (err) {
      setMergeNotice({
        kind: "err",
        text: err instanceof Error ? err.message : t("병합 미리보기 실패", "Failed to preview merge"),
      });
    } finally {
      setMergeLoading(false);
    }
  };

  const runWorktreeMerge = async (mode: "squash" | "merge") => {
    if (!threadId || !worktreeBranch || merging) return;
    setMerging(true);
    setMergeNotice(null);
    try {
      const res = await api.mergeWorktree(threadId, { mode, cleanup: cleanupAfterMerge });
      if (!res.ok) {
        setMergeNotice({ kind: "err", text: res.error || t("병합에 실패했습니다.", "Merge failed.") });
      } else {
        setMergePreview(null);
        setMergeNotice({
          kind: "ok",
          text: t(
            `${res.targetBranch}에 ${mode === "squash" ? "Squash" : "일반"} 병합 완료 (${res.commitHash ?? ""})${res.cleanedUp ? ", 워크트리 정리됨" : ""}`,
            `Merged into ${res.targetBranch} (${res.commitHash ?? ""})${res.cleanedUp ? ", worktree cleaned up" : ""}`
          ),
        });
        onWorktreeMerged?.();
      }
    } catch (err) {
      setMergeNotice({
        kind: "err",
        text: err instanceof Error ? err.message : t("병합 요청 실패", "Merge request failed"),
      });
    } finally {
      setMerging(false);
    }
  };

  return (
    <div className="diff-review-pane">
      <div className="drawer-section">
        <div className="diff-review-repo-row">
          <span className="diff-review-branch">
            <GitBranch size={13} />
            <strong>{git?.isGit ? git.branch : t("git 저장소 아님", "Not a git repository")}</strong>
          </span>
          {git?.isGit && (
            <span className="diff-review-counts">
              <span>{t(`파일 ${git.changedFiles.length}개`, `${git.changedFiles.length} files`)}</span>
              {parsedFiles.length > 0 && (
                <>
                  <span className="diff-stat-add">+{totalStats.additions}</span>
                  <span className="diff-stat-del">-{totalStats.deletions}</span>
                </>
              )}
            </span>
          )}
        </div>
        <div className="diff-review-cwd">{activeCwd}</div>
        {threadId && worktreeBranch && (
          <div className="wt-merge-box">
            <div className="wt-merge-top">
              <span className="wt-merge-label">{t(`격리 워크트리 (${worktreeBranch})`, `Isolated worktree (${worktreeBranch})`)}</span>
              <button
                type="button"
                className="mini-btn"
                disabled={mergeLoading}
                onClick={() => void loadMergePreview()}
              >
                {mergeLoading ? t("검사 중...", "Checking...") : t("병합 미리보기", "Merge preview")}
              </button>
            </div>
            {mergePreview && (
              <div className="wt-merge-preview">
                <div className="wt-merge-meta">
                  <span>
                    {mergePreview.branch} -&gt; {mergePreview.targetBranch}
                  </span>
                  <span>{t(`커밋 ${mergePreview.aheadCount}개`, `${mergePreview.aheadCount} commit(s)`)}</span>
                  <span className={mergePreview.conflicts.length > 0 ? "diff-stat-del" : "diff-stat-add"}>
                    {mergePreview.conflicts.length > 0
                      ? t(`충돌 ${mergePreview.conflicts.length}건`, `${mergePreview.conflicts.length} conflict(s)`)
                      : t("충돌 없음", "Clean merge")}
                  </span>
                </div>
                {mergePreview.blockReason && (
                  <div className="wt-merge-warn">{mergePreview.blockReason}</div>
                )}
                {mergePreview.conflicts.length > 0 && (
                  <div className="wt-merge-conflicts">{mergePreview.conflicts.join(", ")}</div>
                )}
                {mergePreview.commits.length > 0 && (
                  <ul className="wt-merge-commits">
                    {mergePreview.commits.slice(0, 5).map((c) => (
                      <li key={c.hash}>
                        <code>{c.hash}</code> {c.subject}
                      </li>
                    ))}
                  </ul>
                )}
                <div className="wt-merge-actions">
                  <label className="diff-reviewed-toggle">
                    <input
                      type="checkbox"
                      checked={cleanupAfterMerge}
                      onChange={(e) => setCleanupAfterMerge(e.target.checked)}
                    />
                    <span>{t("병합 후 워크트리 정리", "Clean up worktree after merge")}</span>
                  </label>
                  <div className="wt-merge-btns">
                    <button
                      type="button"
                      className="primary-btn"
                      disabled={!mergePreview.canMerge || merging}
                      onClick={() => void runWorktreeMerge("squash")}
                    >
                      {merging ? t("병합 중...", "Merging...") : t("Squash 병합", "Squash merge")}
                    </button>
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={!mergePreview.canMerge || merging}
                      onClick={() => void runWorktreeMerge("merge")}
                    >
                      {t("일반 병합", "Merge commit")}
                    </button>
                  </div>
                </div>
              </div>
            )}
            {mergeNotice && (
              <div className={`wt-merge-notice is-${mergeNotice.kind}`}>{mergeNotice.text}</div>
            )}
          </div>
        )}
      </div>

      {decisionFlags.length > 0 && (
        <div className="diff-decision-note">
          <AlertTriangle size={13} />
          <span>
            {t(
              `턴 종료 주의/결정 ${decisionFlags.length}건: ${decisionFlags.map((f) => f.label).join(", ")}`,
              `${decisionFlags.length} turn flag(s): ${decisionFlags.map((f) => f.label).join(", ")}`
            )}
          </span>
        </div>
      )}

      {(diagnostics || onRunDiagnostics) && (
        <div className={`diff-diag-box ${diagnostics && diagnostics.errorCount > 0 ? "has-errors" : ""}`}>
          <div className="diff-diag-head">
            <button
              type="button"
              className="diff-diag-toggle"
              onClick={() => setDiagOpen((v) => !v)}
              disabled={!diagnostics || diagnostics.items.length === 0}
            >
              {diagnostics && diagnostics.items.length > 0 && (
                diagOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />
              )}
              <span>
                {diagnostics
                  ? diagnostics.errorCount === 0 && diagnostics.warnCount === 0
                    ? t(
                        `정적 진단 통과 (${diagnostics.ranTools.join(", ")}, 오류 0건)`,
                        `Static diagnostics clean (${diagnostics.ranTools.join(", ")})`
                      )
                    : t(
                        `정적 진단 (${diagnostics.ranTools.join(", ")}): 오류 ${diagnostics.errorCount}건, 경고 ${diagnostics.warnCount}건`,
                        `Static diagnostics (${diagnostics.ranTools.join(", ")}): ${diagnostics.errorCount} error(s), ${diagnostics.warnCount} warning(s)`
                      )
                  : t("정적 진단 (tsc, go vet, ruff)", "Static diagnostics (tsc, go vet, ruff)")}
              </span>
            </button>
            <div className="diff-diag-head-actions">
              {diagnostics && diagnostics.errorCount > 0 && onSendReviewPrompt && (
                <button
                  type="button"
                  className="mini-btn"
                  onClick={() => {
                    const summary = diagnostics.items
                      .slice(0, 12)
                      .map((item) => {
                        const loc = item.line !== null ? `${item.file}:${item.line}` : item.file;
                        const code = item.code ? ` [${item.code}]` : "";
                        return `- (${item.severity}) ${loc}${code} ${item.message}`;
                      })
                      .join("\n");
                    onSendReviewPrompt(
                      `[정적 진단 오류 수정 요청]\n아래 진단 오류를 수정하고 다시 검증해 주세요:\n${summary}`
                    );
                  }}
                >
                  {t(`오류 ${diagnostics.errorCount}건 수정 요청`, `Fix ${diagnostics.errorCount} error(s)`)}
                </button>
              )}
              {onRunDiagnostics && (
                <button
                  type="button"
                  className="mini-btn"
                  disabled={diagRunning}
                  onClick={() => {
                    setDiagRunning(true);
                    void onRunDiagnostics().finally(() => setDiagRunning(false));
                  }}
                >
                  {diagRunning ? t("검사 중...", "Checking...") : t("진단 실행", "Run check")}
                </button>
              )}
            </div>
          </div>
          {diagnostics && diagOpen && diagnostics.items.length > 0 && (
            <ul className="diff-diag-list">
              {diagnostics.items.map((item, idx) => (
                <li key={`${item.file}-${item.line ?? 0}-${idx}`} className={`diff-diag-item sev-${item.severity}`}>
                  <button
                    type="button"
                    className="diff-diag-loc"
                    onClick={() => onOpenFile(item.file, item.line !== null ? `L${item.line}` : undefined)}
                  >
                    {item.file}
                    {item.line !== null ? `:${item.line}` : ""}
                  </button>
                  {item.code && <span className="diff-diag-code">{item.code}</span>}
                  <span className="diff-diag-msg">{item.message}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {tourFiles.length > 0 && (
        <div className="diff-tour-toolbar">
          <div className="quiet-tabs diff-tour-mode">
            <button
              type="button"
              className={viewMode === "tour" ? "active" : ""}
              onClick={() => setViewMode("tour")}
            >
              {t("리뷰 투어", "Review tour")}
            </button>
            <button
              type="button"
              className={viewMode === "all" ? "active" : ""}
              onClick={() => setViewMode("all")}
            >
              {t(`전체 (${tourFiles.length})`, `All (${tourFiles.length})`)}
            </button>
          </div>
          <div className="diff-tour-toolbar-right">
            <span className="diff-tour-progress">
              {t(`검토 ${reviewedCount}/${tourFiles.length}`, `Reviewed ${reviewedCount}/${tourFiles.length}`)}
            </span>
            {viewMode === "all" && (
              <>
                <button type="button" className="mini-btn" onClick={() => toggleCollapseAll(false)}>
                  {t("모두 펼침", "Expand all")}
                </button>
                <button type="button" className="mini-btn" onClick={() => toggleCollapseAll(true)}>
                  {t("모두 접음", "Collapse all")}
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {viewMode === "tour" && tourFiles.length > 0 && currentTourFile && (
        <div className="diff-tour-nav">
          <button
            type="button"
            className="mini-btn"
            disabled={tourIndex <= 0}
            onClick={() => setTourIndex((i) => Math.max(0, i - 1))}
          >
            <ChevronLeft size={12} />
            <span>{t("이전", "Prev")}</span>
          </button>
          <div className="diff-tour-step-info">
            <span className="diff-tour-step-idx">
              {tourIndex + 1} / {tourFiles.length}
            </span>
            <span className="diff-tour-group-tag">{groupLabel(currentTourFile.group, lang)}</span>
          </div>
          <button
            type="button"
            className="mini-btn"
            disabled={tourIndex >= tourFiles.length - 1}
            onClick={() => setTourIndex((i) => Math.min(tourFiles.length - 1, i + 1))}
          >
            <span>{t("다음", "Next")}</span>
            <ChevronRight size={12} />
          </button>
        </div>
      )}

      {tourFiles.length > 1 && viewMode === "tour" && (
        <div className="diff-tour-index">
          {tourFiles.map((file, idx) => {
            const active = idx === tourIndex;
            const done = Boolean(reviewedIds[file.id]);
            const fileComments = comments.filter((c) => c.filePath === file.path).length;
            return (
              <button
                key={file.id}
                type="button"
                className={`diff-tour-index-row ${active ? "is-active" : ""} ${done ? "is-reviewed" : ""}`}
                onClick={() => setTourIndex(idx)}
              >
                <span className="diff-tour-index-num">{idx + 1}</span>
                <span className="diff-tour-index-path">{file.path}</span>
                {fileComments > 0 && (
                  <span className="diff-tour-comment-count">{fileComments}</span>
                )}
                <span className="diff-stat-mini">
                  <span className="diff-stat-add">+{file.additions}</span>
                  <span className="diff-stat-del">-{file.deletions}</span>
                </span>
              </button>
            );
          })}
        </div>
      )}

      {displayedFiles.length > 0 ? (
        <div className="diff-file-list">
          {displayedFiles.map((file) => {
            const isCollapsed = viewMode === "all" && Boolean(collapsedIds[file.id]);
            const isReviewed = Boolean(reviewedIds[file.id]);
            return (
              <section key={file.id} className={`diff-file-card ${isReviewed ? "is-reviewed" : ""}`}>
                <div className="diff-file-head">
                  <div className="diff-file-head-left">
                    {viewMode === "all" && (
                      <button
                        type="button"
                        className="diff-collapse-btn"
                        aria-label={isCollapsed ? t("펼치기", "Expand") : t("접기", "Collapse")}
                        onClick={() =>
                          setCollapsedIds((prev) => ({ ...prev, [file.id]: !prev[file.id] }))
                        }
                      >
                        {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                      </button>
                    )}
                    <span className={`diff-status-letter st-${file.status}`}>{statusBadge(file.status)}</span>
                    <button
                      type="button"
                      className="diff-file-path-btn"
                      title={t("클릭해 파일 미리보기", "Click to preview file")}
                      onClick={() => onOpenFile(file.path)}
                      onContextMenu={(e) =>
                        openFileContextMenu(e, {
                          absPath: resolveAbsPath(activeCwd, file.path),
                          relPath: file.path,
                          onPreview: () => onOpenFile(file.path),
                        })
                      }
                    >
                      {file.path}
                    </button>
                    {file.section === "staged" && (
                      <span className="diff-staged-tag">{t("staged", "staged")}</span>
                    )}
                  </div>
                  <div className="diff-file-head-right">
                    <span className="diff-tour-group-inline">{groupLabel(file.group, lang)}</span>
                    <span className="diff-stat-mini">
                      <span className="diff-stat-add">+{file.additions}</span>
                      <span className="diff-stat-del">-{file.deletions}</span>
                    </span>
                    <label className="diff-reviewed-toggle" title={t("검토 완료 표시", "Mark as reviewed")}>
                      <input
                        type="checkbox"
                        checked={isReviewed}
                        onChange={(e) =>
                          setReviewedIds((prev) => ({ ...prev, [file.id]: e.target.checked }))
                        }
                      />
                      <span>{t("확인", "Done")}</span>
                    </label>
                  </div>
                </div>

                {!isCollapsed && (
                  <div className="diff-file-body">
                    {file.hunks.length === 0 ? (
                      <div className="diff-empty-note">
                        {t("표시할 텍스트 hunk가 없습니다(바이너리 또는 빈 변경).", "No text hunks to display.")}
                      </div>
                    ) : (
                      file.hunks.map((hunk, hi) => (
                        <div key={`${file.id}-h-${hi}`} className="diff-hunk">
                          <div className="diff-hunk-head">{hunk.header}</div>
                          <div className="diff-hunk-lines">
                            {hunk.lines.map((line) => {
                              const lineComments = commentsByLine.get(line.key) ?? [];
                              const isDraftOpen = activeDraft?.lineKey === line.key;
                              return (
                                <React.Fragment key={line.key}>
                                  <div
                                    className={`diff-code-row kind-${line.kind} ${lineComments.length > 0 ? "has-comment" : ""}`}
                                  >
                                    <span className="diff-ln">{line.oldLine ?? ""}</span>
                                    <span className="diff-ln">{line.newLine ?? ""}</span>
                                    <button
                                      type="button"
                                      className="diff-line-comment-btn"
                                      title={t("이 줄에 리뷰 코멘트 달기", "Add review comment on this line")}
                                      onClick={() => openLineDraft(file.path, line)}
                                    >
                                      <MessageSquarePlus size={11} />
                                    </button>
                                    <span className="diff-line-sign">
                                      {line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
                                    </span>
                                    <span className="diff-line-code">{line.text}</span>
                                  </div>

                                  {lineComments.map((comment) => (
                                    <div key={comment.id} className="diff-inline-comment">
                                      <div className="diff-inline-comment-body">{comment.body}</div>
                                      <button
                                        type="button"
                                        className="diff-inline-comment-del"
                                        title={t("코멘트 삭제", "Delete comment")}
                                        onClick={() => removeComment(comment.id)}
                                      >
                                        <Trash2 size={11} />
                                      </button>
                                    </div>
                                  ))}

                                  {isDraftOpen && activeDraft && (
                                    <div className="diff-inline-draft">
                                      <textarea
                                        className="diff-inline-textarea"
                                        rows={2}
                                        autoFocus
                                        placeholder={t(
                                          "수정 요청이나 질문을 적으세요 (Cmd/Ctrl+Enter로 저장)",
                                          "Write a revision comment (Cmd/Ctrl+Enter to save)"
                                        )}
                                        value={activeDraft.body}
                                        onChange={(e) =>
                                          setActiveDraft((prev) => (prev ? { ...prev, body: e.target.value } : null))
                                        }
                                        onKeyDown={(e) => {
                                          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                                            e.preventDefault();
                                            submitDraft();
                                          } else if (e.key === "Escape") {
                                            e.preventDefault();
                                            setActiveDraft(null);
                                          }
                                        }}
                                      />
                                      <div className="diff-inline-draft-actions">
                                        <button
                                          type="button"
                                          className="mini-btn"
                                          onClick={() => setActiveDraft(null)}
                                        >
                                          {t("취소", "Cancel")}
                                        </button>
                                        <button
                                          type="button"
                                          className="primary-btn diff-draft-save"
                                          disabled={!activeDraft.body.trim()}
                                          onClick={submitDraft}
                                        >
                                          <Check size={12} />
                                          <span>{t("코멘트 추가", "Add comment")}</span>
                                        </button>
                                      </div>
                                    </div>
                                  )}
                                </React.Fragment>
                              );
                            })}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      ) : (
        <div className="drawer-section" style={{ color: "var(--text-muted)" }}>
          {t("작업 트리에 tracked diff 변경 사항이 없습니다.", "No tracked diff changes in working tree.")}
        </div>
      )}

      {untrackedFiles.length > 0 && (
        <div className="drawer-section">
          <h3>{t(`신규 untracked 파일 (${untrackedFiles.length}개)`, `New untracked files (${untrackedFiles.length})`)}</h3>
          <div className="fork-list">
            {untrackedFiles.map((filePath) => (
              <button
                key={filePath}
                type="button"
                className="fork-item"
                onClick={() => onOpenFile(filePath)}
                onContextMenu={(e) =>
                  openFileContextMenu(e, {
                    absPath: resolveAbsPath(activeCwd, filePath),
                    relPath: filePath,
                    onPreview: () => onOpenFile(filePath),
                  })
                }
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                  <FileCode2 size={12} style={{ flexShrink: 0, color: "var(--accent)" }} />
                  <span className="thread-item-title">{filePath}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {comments.length > 0 && (
        <div className="diff-comments-bar">
          <div className="diff-comments-bar-head">
            <span>{t(`작성된 리뷰 코멘트 ${comments.length}건`, `${comments.length} review comment(s) ready`)}</span>
            <button
              type="button"
              className="diff-comments-clear"
              title={t("모두 지우기", "Clear all")}
              onClick={() => setComments([])}
            >
              <X size={12} />
            </button>
          </div>
          <div className="diff-comments-bar-actions">
            {onPrefillPrompt && (
              <button
                type="button"
                className="mini-btn"
                onClick={() => handleSendAllComments("prefill")}
              >
                {t("입력창에 넣기", "Insert in composer")}
              </button>
            )}
            {onSendReviewPrompt && (
              <button
                type="button"
                className="primary-btn"
                onClick={() => handleSendAllComments("send")}
              >
                <Send size={12} />
                <span>{t(`코멘트 ${comments.length}건으로 수정 요청`, `Send ${comments.length} comment(s)`)}</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
