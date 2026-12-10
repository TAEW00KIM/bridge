import React, { useEffect, useMemo, useRef, useState } from "react";
import { Pin, Search, X } from "lucide-react";
import type { ProjectRecord, Provider, ThreadRecord } from "../types";
import { rankGoThreads } from "../utils/fuzzyGo";
import { type Lang, tr, useI18n } from "../i18n";

interface GoPaletteProps {
  open: boolean;
  initialQuery?: string;
  threads: ThreadRecord[];
  projects: ProjectRecord[];
  selectedThreadId: string | null;
  onSelect: (threadId: string) => void;
  onClose: () => void;
}

function shortProvider(p: Provider): string {
  return p === "claude" ? "Claude" : p === "codex" ? "Codex" : "Neon";
}

function formatRelative(iso: string, lang: Lang): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 1) return tr("방금", "Just now", lang);
  if (diffMin < 60) return tr(`${diffMin}분 전`, `${diffMin}m ago`, lang);
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return tr(`${diffHr}시간 전`, `${diffHr}h ago`, lang);
  return tr(`${Math.floor(diffHr / 24)}일 전`, `${Math.floor(diffHr / 24)}d ago`, lang);
}

export function GoPalette({
  open,
  initialQuery = "",
  threads,
  projects,
  selectedThreadId,
  onSelect,
  onClose,
}: GoPaletteProps) {
  const { lang, t } = useI18n();
  const [query, setQuery] = useState(initialQuery);
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setQuery(initialQuery);
      setCursor(0);
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open, initialQuery]);

  const items = useMemo(() => rankGoThreads(query, threads, projects, 15), [query, threads, projects]);

  useEffect(() => {
    setCursor((c) => (items.length === 0 ? 0 : Math.min(c, items.length - 1)));
  }, [items.length]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (items.length > 0) setCursor((c) => (c + 1) % items.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (items.length > 0) setCursor((c) => (c - 1 + items.length) % items.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const num = Number(query.trim());
      if (/^\d+$/.test(query.trim()) && num >= 1 && num <= items.length) {
        onSelect(items[num - 1].thread.id);
        onClose();
        return;
      }
      const picked = items[cursor];
      if (picked) {
        onSelect(picked.thread.id);
        onClose();
      }
    }
  };

  return (
    <div className="go-backdrop" onMouseDown={onClose}>
      <div className="go-modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="go-input-row">
          <Search size={15} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setCursor(0);
            }}
            onKeyDown={handleKeyDown}
            placeholder={t("세션 이동 (/go, 초성 검색 지원 예: ㅂㄹㅈ)", "Jump to session (/go, fuzzy search)")}
          />
          <button type="button" className="icon-btn" onClick={onClose} title={t("닫기 (Esc)", "Close (Esc)")}>
            <X size={14} />
          </button>
        </div>

        <div className="go-list">
          {items.length === 0 ? (
            <div className="go-empty">{t("일치하는 세션이 없습니다.", "No matching sessions.")}</div>
          ) : (
            items.map((item, idx) => {
              const thread = item.thread;
              const isCurrent = thread.id === selectedThreadId;
              return (
                <button
                  key={thread.id}
                  type="button"
                  className={`go-row ${idx === cursor ? "active" : ""}`}
                  onMouseEnter={() => setCursor(idx)}
                  onClick={() => {
                    onSelect(thread.id);
                    onClose();
                  }}
                >
                  <span className="go-num">{idx + 1}</span>
                  <span className={thread.running ? "dot running" : `dot ${thread.primary_provider}`} />
                  <span className="go-title">{thread.title}</span>
                  {Boolean(thread.pinned) && <Pin size={11} style={{ color: "var(--accent)", flexShrink: 0 }} />}
                  <span className="go-meta">
                    {item.projectName}, {shortProvider(thread.primary_provider)}
                    {isCurrent ? t(" (현재)", " (current)") : ""}
                  </span>
                  <span className="go-time">{formatRelative(thread.updated_at, lang)}</span>
                </button>
              );
            })
          )}
        </div>

        <div className="go-footer">
          <span>{t("Enter 이동, 화살표 선택, Esc 닫기 (Cmd+K 또는 /go)", "Enter to jump, arrows to select, Esc to close (Cmd+K or /go)")}</span>
          <span>{t(`최근 ${items.length}개`, `${items.length} recent`)}</span>
        </div>
      </div>
    </div>
  );
}
