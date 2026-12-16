import React, { useMemo, useState } from "react";
import { Check, ChevronDown, ChevronRight, Copy, FileCode2, Layers, X } from "lucide-react";
import { useI18n } from "../i18n";
import type { SurfaceActionRequest, SurfaceBlockRecord, SurfaceNode, SurfaceState } from "../types";

function parseNodes(json: string): SurfaceNode[] {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as SurfaceNode[]) : [];
  } catch {
    return [];
  }
}

function parseState(json: string): SurfaceState {
  try {
    const parsed = JSON.parse(json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as SurfaceState;
    }
  } catch {
    // ignore malformed state
  }
  return {};
}

interface SurfaceNodeRendererProps {
  nodes: SurfaceNode[];
  state: SurfaceState;
  busyActionId: string | null;
  onToggleCheck: (itemId: string, checked: boolean) => void;
  onTriggerAction: (actionId: string) => void;
  onOpenFile?: (filePath: string) => void;
}

function SurfaceCodeBlock({ language, code, caption }: { language?: string; code: string; caption?: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="surface-code-wrap">
      <div className="surface-code-head">
        <span className="surface-code-lang">{caption || language || "code"}</span>
        <button type="button" className="surface-code-copy" onClick={() => void handleCopy()}>
          {copied ? <Check size={11} /> : <Copy size={11} />}
          <span>{copied ? t("복사됨", "Copied") : t("복사", "Copy")}</span>
        </button>
      </div>
      <pre className="surface-code-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function SurfaceSectionBlock({
  title,
  defaultCollapsed,
  children,
}: {
  title?: string;
  defaultCollapsed?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(!defaultCollapsed);
  return (
    <div className="surface-section">
      {title && (
        <button type="button" className="surface-section-head" onClick={() => setOpen((v) => !v)}>
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <span>{title}</span>
        </button>
      )}
      {open && <div className="surface-section-body">{children}</div>}
    </div>
  );
}

function SurfaceNodeList({
  nodes,
  state,
  busyActionId,
  onToggleCheck,
  onTriggerAction,
  onOpenFile,
}: SurfaceNodeRendererProps) {
  return (
    <>
      {nodes.map((node, idx) => {
        const key = `${node.type}-${idx}`;

        if (node.type === "text") {
          return (
            <p key={key} className={`surface-text tone-${node.tone ?? "default"}`}>
              {node.text}
            </p>
          );
        }

        if (node.type === "kv") {
          return (
            <dl key={key} className="surface-kv">
              {node.items.map((item, i) => (
                <div key={`${item.key}-${i}`} className="surface-kv-row">
                  <dt className="surface-kv-key">{item.key}</dt>
                  <dd className={`surface-kv-val tone-${item.tone ?? "default"}`}>{item.value}</dd>
                </div>
              ))}
            </dl>
          );
        }

        if (node.type === "metric") {
          return (
            <div key={key} className="surface-metrics">
              {node.items.map((item, i) => (
                <div key={`${item.label}-${i}`} className="surface-metric-cell">
                  <span className="surface-metric-label">{item.label}</span>
                  <span className={`surface-metric-value tone-${item.tone ?? "default"}`}>{item.value}</span>
                  {item.delta && <span className="surface-metric-delta">{item.delta}</span>}
                </div>
              ))}
            </div>
          );
        }

        if (node.type === "table") {
          return (
            <div key={key} className="surface-table-wrap">
              {node.caption && <div className="surface-table-caption">{node.caption}</div>}
              <table className="surface-table">
                <thead>
                  <tr>
                    {node.columns.map((col, ci) => (
                      <th key={ci}>{col}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {node.rows.map((row, ri) => (
                    <tr key={ri}>
                      {node.columns.map((_, ci) => (
                        <td key={ci}>{row[ci] ?? ""}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }

        if (node.type === "checklist") {
          return (
            <ul key={key} className="surface-checklist">
              {node.items.map((item) => {
                const checked =
                  state.checked && typeof state.checked[item.id] === "boolean"
                    ? state.checked[item.id]
                    : Boolean(item.checked);
                return (
                  <li key={item.id} className={`surface-check-row ${checked ? "is-checked" : ""}`}>
                    <label className="surface-check-label">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => onToggleCheck(item.id, e.target.checked)}
                      />
                      <span className="surface-check-text">{item.label}</span>
                    </label>
                    {item.note && <span className="surface-check-note">{item.note}</span>}
                  </li>
                );
              })}
            </ul>
          );
        }

        if (node.type === "callout") {
          return (
            <div key={key} className={`surface-callout tone-${node.tone ?? "default"}`}>
              {node.title && <div className="surface-callout-title">{node.title}</div>}
              <div className="surface-callout-body">{node.body}</div>
            </div>
          );
        }

        if (node.type === "code") {
          return <SurfaceCodeBlock key={key} language={node.language} code={node.code} caption={node.caption} />;
        }

        if (node.type === "diff") {
          return (
            <div key={key} className="surface-diff">
              <div className="surface-diff-head">
                <button
                  type="button"
                  className="surface-diff-file"
                  disabled={!onOpenFile}
                  onClick={() => onOpenFile?.(node.file)}
                >
                  <FileCode2 size={12} />
                  <span>{node.file}</span>
                </button>
                {node.summary && <span className="surface-diff-summary">{node.summary}</span>}
              </div>
              {node.lines.length > 0 && (
                <pre className="surface-diff-pre">
                  {node.lines.map((line, li) => (
                    <span
                      key={li}
                      className={
                        line.kind === "add"
                          ? "diff-line-add"
                          : line.kind === "del"
                            ? "diff-line-del"
                            : line.kind === "hunk"
                              ? "diff-line-hunk"
                              : ""
                      }
                    >
                      {line.text}
                      {"\n"}
                    </span>
                  ))}
                </pre>
              )}
            </div>
          );
        }

        if (node.type === "actions") {
          return (
            <div key={key} className="surface-actions">
              {node.items.map((item) => {
                const isBusy = busyActionId === item.id;
                const isLast = state.lastAction?.actionId === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`surface-action-btn style-${item.style ?? "secondary"} ${isLast ? "is-last" : ""}`}
                    disabled={busyActionId !== null}
                    onClick={() => onTriggerAction(item.id)}
                  >
                    {isLast && <Check size={12} />}
                    <span>{isBusy ? "..." : item.label}</span>
                  </button>
                );
              })}
            </div>
          );
        }

        if (node.type === "section") {
          return (
            <SurfaceSectionBlock key={key} title={node.title} defaultCollapsed={node.collapsed}>
              <SurfaceNodeList
                nodes={node.children}
                state={state}
                busyActionId={busyActionId}
                onToggleCheck={onToggleCheck}
                onTriggerAction={onTriggerAction}
                onOpenFile={onOpenFile}
              />
            </SurfaceSectionBlock>
          );
        }

        return null;
      })}
    </>
  );
}

export interface SurfaceBlockProps {
  surface: SurfaceBlockRecord;
  onAction: (surfaceId: string, req: SurfaceActionRequest) => Promise<void> | void;
  onOpenFile?: (filePath: string) => void;
}

export const SurfaceBlock = React.memo(function SurfaceBlock({ surface, onAction, onOpenFile }: SurfaceBlockProps) {
  const { t } = useI18n();
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const nodes = useMemo(() => parseNodes(surface.nodes_json), [surface.nodes_json]);
  const state = useMemo(() => parseState(surface.state_json), [surface.state_json]);

  const handleToggleCheck = (itemId: string, checked: boolean) => {
    void onAction(surface.surface_id, { type: "toggle_check", itemId, checked });
  };

  const handleTrigger = async (actionId: string) => {
    if (busyActionId !== null) return;
    setBusyActionId(actionId);
    try {
      await onAction(surface.surface_id, { type: "trigger", actionId });
    } finally {
      setBusyActionId(null);
    }
  };

  const handleDismiss = () => {
    void onAction(surface.surface_id, { type: "dismiss" });
  };

  return (
    <section
      className={`surface-block kind-${surface.kind}`}
      aria-label={surface.title || surface.surface_id}
      data-surface-id={surface.surface_id}
    >
      <div className="surface-block-head">
        <div className="surface-block-title-wrap">
          <Layers size={13} className="surface-block-icon" />
          <span className="surface-block-title">{surface.title || surface.surface_id}</span>
          {state.lastAction && (
            <span className="surface-block-last">
              {t(`선택됨: ${state.lastAction.label}`, `Selected: ${state.lastAction.label}`)}
            </span>
          )}
        </div>
        <button
          type="button"
          className="surface-block-close"
          title={t("닫기", "Dismiss")}
          aria-label={t("닫기", "Dismiss")}
          onClick={handleDismiss}
        >
          <X size={12} />
        </button>
      </div>
      <div className="surface-block-body">
        {nodes.length > 0 ? (
          <SurfaceNodeList
            nodes={nodes}
            state={state}
            busyActionId={busyActionId}
            onToggleCheck={handleToggleCheck}
            onTriggerAction={(actionId) => void handleTrigger(actionId)}
            onOpenFile={onOpenFile}
          />
        ) : surface.fallback_text ? (
          <p className="surface-text tone-default">{surface.fallback_text}</p>
        ) : null}
      </div>
    </section>
  );
});
