import React, { useCallback, useEffect, useState } from "react";
import { Clock, LayoutGrid, Play, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { api } from "../api";
import { type Lang, tr, useI18n } from "../i18n";
import type { BoardItem, ProjectRecord, ScheduleRecord } from "../types";

interface MissionBoardProps {
  projects: ProjectRecord[];
  onSelectThread: (threadId: string) => void;
  onClose: () => void;
}

function shortProvider(p: string | null | undefined): string {
  return p === "claude" ? "Claude" : p === "codex" ? "Codex" : "Neon";
}

function formatRelTime(iso: string | null | undefined, lang: Lang): string {
  if (!iso) return "";
  const parsed = Date.parse(iso.replace(/Z\d+$/, "Z"));
  if (!Number.isFinite(parsed)) return "";
  const sec = Math.max(0, Math.floor((Date.now() - parsed) / 1000));
  if (sec < 60) return tr("방금", "Just now", lang);
  if (sec < 3600) return tr(`${Math.floor(sec / 60)}분 전`, `${Math.floor(sec / 60)}m ago`, lang);
  if (sec < 86400) return tr(`${Math.floor(sec / 3600)}시간 전`, `${Math.floor(sec / 3600)}h ago`, lang);
  return tr(`${Math.floor(sec / 86400)}일 전`, `${Math.floor(sec / 86400)}d ago`, lang);
}

function formatPermOptionLabel(label: string, lang: Lang): string {
  if (lang !== "en") return label;
  if (label === "허용") return "Allow";
  if (label === "거부") return "Deny";
  if (label === "이번만 허용") return "Allow once";
  const m = /^이 턴 (.+) 모두 허용$/.exec(label);
  if (m) return `Allow all ${m[1]} this turn`;
  return label;
}

export function MissionBoard({ projects, onSelectThread, onClose }: MissionBoardProps) {
  const { lang, t } = useI18n();
  const [tab, setTab] = useState<"board" | "schedules">("board");
  const [items, setItems] = useState<BoardItem[]>([]);
  const [schedules, setSchedules] = useState<ScheduleRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  // Quick parallel spawn bar (swarm-style multi-worker dispatch)
  const [spawnProjId, setSpawnProjId] = useState(() => projects[0]?.id || "");
  const [spawnPrompt, setSpawnPrompt] = useState("");
  const [spawning, setSpawning] = useState(false);

  // Schedule form
  const [schedName, setSchedName] = useState("");
  const [schedProjId, setSchedProjId] = useState(() => projects[0]?.id || "");
  const [schedMode, setSchedMode] = useState<"daily" | "interval">("daily");
  const [schedDailyTime, setSchedDailyTime] = useState("09:00");
  const [schedInterval, setSchedInterval] = useState("60");
  const [schedPrompt, setSchedPrompt] = useState("");

  const loadBoard = useCallback(async () => {
    try {
      const res = await api.getBoard();
      const sorted = [...res.items].sort((a, b) => {
        const wa = Number(Boolean(a.thread.waitingApproval));
        const wb = Number(Boolean(b.thread.waitingApproval));
        if (wa !== wb) return wb - wa;
        const ra = Number(Boolean(a.thread.running));
        const rb = Number(Boolean(b.thread.running));
        if (ra !== rb) return rb - ra;
        const pa = Number(Boolean(a.thread.pinned));
        const pb = Number(Boolean(b.thread.pinned));
        if (pa !== pb) return pb - pa;
        return b.thread.updated_at.localeCompare(a.thread.updated_at);
      });
      setItems(sorted);
      setSchedules(res.schedules);
      setErr("");
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : tr("보드 조회 실패", "Failed to load board"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadBoard();
    const timer = setInterval(() => {
      if (!document.hidden) void loadBoard();
    }, 10_000);
    const onResume = () => {
      if (!document.hidden) void loadBoard();
    };
    document.addEventListener("visibilitychange", onResume);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onResume);
    };
  }, [loadBoard]);

  useEffect(() => {
    if (!spawnProjId && projects[0]) setSpawnProjId(projects[0].id);
    if (!schedProjId && projects[0]) setSchedProjId(projects[0].id);
  }, [projects, spawnProjId, schedProjId]);

  const handleResolvePerm = async (threadId: string, reqId: string, optionId: string | null) => {
    try {
      await api.resolvePermission(threadId, reqId, optionId);
      void loadBoard();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : tr("승인 처리 실패", "Failed to resolve permission"));
    }
  };

  const handleSpawnWorker = async (e: React.FormEvent) => {
    e.preventDefault();
    const proj = projects.find((p) => p.id === spawnProjId);
    if (!proj || !spawnPrompt.trim() || spawning) return;
    setSpawning(true);
    setErr("");
    try {
      const created = await api.createThread({
        project_id: proj.id,
        title: spawnPrompt.trim().slice(0, 36),
        mode: proj.default_mode,
        primary_provider: proj.default_provider,
        primary_effort: "high",
        auto_verify: proj.default_mode === "pair",
      });
      await api.sendMessage(created.thread.id, {
        prompt: spawnPrompt.trim(),
        target: "primary",
        autoVerify: created.thread.mode === "pair" && Boolean(created.thread.auto_verify),
      });
      setSpawnPrompt("");
      void loadBoard();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : tr("병렬 작업 시작 실패", "Failed to start parallel task"));
    } finally {
      setSpawning(false);
    }
  };

  const handleCreateSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!schedProjId || !schedPrompt.trim()) return;
    setErr("");
    try {
      await api.createSchedule({
        name: schedName.trim() || schedPrompt.trim().slice(0, 28),
        project_id: schedProjId,
        prompt: schedPrompt.trim(),
        daily_time: schedMode === "daily" ? schedDailyTime.trim() : null,
        interval_minutes: schedMode === "interval" ? Number(schedInterval) || 60 : 1440,
      });
      setSchedName("");
      setSchedPrompt("");
      void loadBoard();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : tr("예약 작업 추가 실패", "Failed to add scheduled task"));
    }
  };

  const runningCount = items.filter((i) => i.thread.running).length;
  const waitingCount = items.filter((i) => i.thread.waitingApproval).length;
  const enabledScheduleCount = schedules.filter((s) => s.enabled).length;
  const projById = new Map(projects.map((p) => [p.id, p]));

  return (
    <div className="mission-board">
      <div className="mission-head">
        <div className="mission-head-left">
          <LayoutGrid size={15} />
          <strong>{t("통합 보드", "Mission Board")}</strong>
          <span className="mission-summary">
            {t(
              `실행 중 ${runningCount}, 승인 대기 ${waitingCount}, 예약 ${enabledScheduleCount}`,
              `${runningCount} running, ${waitingCount} awaiting approval, ${enabledScheduleCount} scheduled`
            )}
          </span>
        </div>
        <div className="mission-head-right">
          <div className="quiet-tabs mission-tabs">
            <button type="button" className={tab === "board" ? "active" : ""} onClick={() => setTab("board")}>
              {t("세션 보드", "Sessions")}
            </button>
            <button type="button" className={tab === "schedules" ? "active" : ""} onClick={() => setTab("schedules")}>
              {t("예약 작업", "Schedules")}
            </button>
          </div>
          <button type="button" className="icon-btn" onClick={() => void loadBoard()} title={t("새로고침", "Refresh")}>
            <RefreshCw size={14} />
          </button>
          <button type="button" className="icon-btn" onClick={onClose} title={t("대화로 돌아가기", "Back to chat")}>
            <X size={15} />
          </button>
        </div>
      </div>

      {err && <div className="error-banner">{err}</div>}

      <div className="mission-body">
        {tab === "board" && (
          <>
            <form className="mission-spawn-bar" onSubmit={(e) => void handleSpawnWorker(e)}>
              <select
                className="ctrl-select"
                value={spawnProjId}
                onChange={(e) => setSpawnProjId(e.target.value)}
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <input
                type="text"
                placeholder={t(
                  "병렬 작업 세션 바로 실행 (예: 테스트 돌리고 실패 원인 정리해줘)",
                  "Run a parallel worker session (e.g. Run tests and summarize failures)"
                )}
                value={spawnPrompt}
                onChange={(e) => setSpawnPrompt(e.target.value)}
              />
              <button type="submit" className="primary-btn" disabled={spawning || !spawnPrompt.trim()}>
                <Plus size={13} />
                <span>{t("실행", "Run")}</span>
              </button>
            </form>

            {loading ? (
              <div className="empty-state">{t("보드 상태를 불러오는 중입니다.", "Loading board status...")}</div>
            ) : (
              <div className="mission-grid">
                {items.map((item) => {
                  const thread = item.thread;
                  const statusCls = thread.waitingApproval
                    ? "waiting"
                    : thread.running
                      ? "running"
                      : thread.primary_provider;
                  return (
                    <div
                      key={thread.id}
                      className={`mission-row ${thread.waitingApproval ? "is-waiting" : thread.running ? "is-running" : ""}`}
                    >
                      <button
                        type="button"
                        className="mission-row-main"
                        onClick={() => onSelectThread(thread.id)}
                      >
                        <div className="mission-row-top">
                          <span className={`dot ${statusCls}`} />
                          <span className="mission-row-title">{thread.title}</span>
                          <span className="mission-row-meta">
                            {shortProvider(thread.primary_provider)} ({thread.primary_model})
                          </span>
                          <span className="mission-row-time">{formatRelTime(thread.updated_at, lang)}</span>
                        </div>
                        <div className="mission-row-snippet">
                          {item.lastTurn?.snippet || t("아직 대화가 없습니다.", "No messages yet.")}
                        </div>
                      </button>

                      {item.pendingPermissions.map((perm) => (
                        <div key={perm.id} className="mission-perm">
                          <div className="mission-perm-title">{t("승인 대기", "Awaiting approval")}: {perm.title}</div>
                          <div className="mission-perm-actions">
                            {perm.options.map((opt) => {
                              const isAllow = opt.kind.includes("allow");
                              return (
                                <button
                                  key={opt.optionId}
                                  type="button"
                                  className={isAllow ? "primary-btn" : "perm-deny-btn"}
                                  onClick={() => void handleResolvePerm(thread.id, perm.id, opt.optionId)}
                                >
                                  {formatPermOptionLabel(opt.label, lang)}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}

        {tab === "schedules" && (
          <div className="sched-wrap">
            <form className="sched-form" onSubmit={(e) => void handleCreateSchedule(e)}>
              <div className="sched-form-row">
                <input
                  type="text"
                  placeholder={t("작업 이름 (예: 오전 상태 점검)", "Task name (e.g. Morning status check)")}
                  value={schedName}
                  onChange={(e) => setSchedName(e.target.value)}
                />
                <select
                  className="ctrl-select"
                  value={schedProjId}
                  onChange={(e) => setSchedProjId(e.target.value)}
                >
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
                <select
                  className="ctrl-select"
                  value={schedMode}
                  onChange={(e) => setSchedMode(e.target.value as "daily" | "interval")}
                >
                  <option value="daily">{t("매일 지정 시각", "Daily at time")}</option>
                  <option value="interval">{t("N분 간격", "Every N minutes")}</option>
                </select>
                {schedMode === "daily" ? (
                  <input
                    type="time"
                    value={schedDailyTime}
                    onChange={(e) => setSchedDailyTime(e.target.value)}
                    style={{ width: 112 }}
                  />
                ) : (
                  <input
                    type="number"
                    min={5}
                    max={10080}
                    value={schedInterval}
                    onChange={(e) => setSchedInterval(e.target.value)}
                    placeholder={t("분", "min")}
                    style={{ width: 88 }}
                  />
                )}
              </div>
              <div className="sched-form-row">
                <input
                  type="text"
                  placeholder={t(
                    "예약 실행할 지시 내용 (Bridge가 켜져 있을 때 자동 실행)",
                    "Prompt to run on schedule (runs automatically while Bridge is open)"
                  )}
                  value={schedPrompt}
                  onChange={(e) => setSchedPrompt(e.target.value)}
                  style={{ flex: 1 }}
                />
                <button type="submit" className="primary-btn" disabled={!schedPrompt.trim()}>
                  <Plus size={13} />
                  <span>{t("예약 추가", "Add schedule")}</span>
                </button>
              </div>
            </form>

            {schedules.length === 0 ? (
              <div className="empty-state">{t("등록된 로컬 예약 작업이 없습니다.", "No local scheduled tasks yet.")}</div>
            ) : (
              <div className="sched-list">
                {schedules.map((s) => {
                  const proj = projById.get(s.project_id);
                  return (
                    <div key={s.id} className="sched-item">
                      <div className="sched-item-main">
                        <div className="sched-item-head">
                          <Clock size={12} style={{ color: s.enabled ? "var(--accent)" : "var(--text-muted)" }} />
                          <strong>{s.name}</strong>
                          <span className="mission-row-meta">
                            {proj?.name || ""} (
                            {s.daily_time
                              ? t(`매일 ${s.daily_time}`, `Daily at ${s.daily_time}`)
                              : t(`${s.interval_minutes}분마다`, `Every ${s.interval_minutes}m`)}
                            )
                          </span>
                          {s.last_run_at && (
                            <span className="mission-row-time">
                              {t("마지막 실행", "Last run")}: {formatRelTime(s.last_run_at, lang)}
                            </span>
                          )}
                        </div>
                        <div className="mission-row-snippet">{s.prompt}</div>
                      </div>
                      <div className="sched-item-actions">
                        <button
                          type="button"
                          className="mini-btn"
                          onClick={() => void api.updateSchedule(s.id, { enabled: !s.enabled }).then(loadBoard)}
                        >
                          {s.enabled ? t("켜짐", "On") : t("꺼짐", "Off")}
                        </button>
                        <button
                          type="button"
                          className="mini-btn"
                          title={t("지금 즉시 실행", "Run now")}
                          onClick={() =>
                            void api.runScheduleNow(s.id).then((res) => {
                              void loadBoard();
                              if (res.threadId) onSelectThread(res.threadId);
                            })
                          }
                        >
                          <Play size={11} />
                        </button>
                        <button
                          type="button"
                          className="mini-btn"
                          title={t("삭제", "Delete")}
                          onClick={() => void api.deleteSchedule(s.id).then(loadBoard)}
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
