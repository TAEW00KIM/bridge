import React, { useEffect, useMemo, useRef, useState } from "react";
import { Pin, Search, X } from "lucide-react";
import type { ProjectRecord, Provider, ThreadRecord } from "../types";
import { rankGoThreads } from "../utils/fuzzyGo";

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

function formatRelative(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 1) return "방금";
  if (diffMin < 60) return `${diffMin}분 전`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}시간 전`;
  return `${Math.floor(diffHr / 24)}일 전`;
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
            placeholder="세션 이동 (/go, 초성 검색 지원 예: ㅂㄹㅈ)"
          />
          <button type="button" className="icon-btn" onClick={onClose} title="닫기 (Esc)">
            <X size={14} />
          </button>
        </div>

        <div className="go-list">
          {items.length === 0 ? (
            <div className="go-empty">일치하는 세션이 없습니다.</div>
          ) : (
            items.map((item, idx) => {
              const t = item.thread;
              const isCurrent = t.id === selectedThreadId;
              return (
                <button
                  key={t.id}
                  type="button"
                  className={`go-row ${idx === cursor ? "active" : ""}`}
                  onMouseEnter={() => setCursor(idx)}
                  onClick={() => {
                    onSelect(t.id);
                    onClose();
                  }}
                >
                  <span className="go-num">{idx + 1}</span>
                  <span className={t.running ? "dot running" : `dot ${t.primary_provider}`} />
                  <span className="go-title">{t.title}</span>
                  {Boolean(t.pinned) && <Pin size={11} style={{ color: "var(--accent)", flexShrink: 0 }} />}
                  <span className="go-meta">
                    {item.projectName}, {shortProvider(t.primary_provider)}
                    {isCurrent ? " (현재)" : ""}
                  </span>
                  <span className="go-time">{formatRelative(t.updated_at)}</span>
                </button>
              );
            })
          )}
        </div>

        <div className="go-footer">
          <span>Enter 이동, 화살표 선택, Esc 닫기 (Cmd+K 또는 /go)</span>
          <span>최근 {items.length}개</span>
        </div>
      </div>
    </div>
  );
}
