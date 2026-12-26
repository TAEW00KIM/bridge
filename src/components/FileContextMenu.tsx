import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Code2, Copy, ExternalLink, Eye, Files, FileText, FolderOpen, Link2 } from "lucide-react";
import { api } from "../api";
import { useI18n } from "../i18n";

export interface FileContextTarget {
  absPath: string;
  relPath?: string;
  name?: string;
  onPreview?: () => void;
}

export interface MenuItem {
  label: string;
  icon: React.ReactNode;
  onSelect: () => void;
  /** Stands apart below a line, in the colour of what takes something away. */
  removes?: boolean;
}

export interface ItemMenu {
  title: string;
  items: MenuItem[];
  onClose?: () => void;
}

interface MenuState {
  x: number;
  y: number;
  target?: FileContextTarget;
  list?: ItemMenu;
  /** What it was opened on. The menu stays while something else scrolls. */
  anchor?: HTMLElement;
  /** Where Esc puts the focus back. */
  focusBack?: HTMLElement | null;
  /** Opened by a button, which also closes it. */
  byButton?: boolean;
}

const CONTEXT_MENU_EVENT = "bridge:file-context-menu";

export function resolveAbsPath(cwd: string | undefined, filePath: string): string {
  const cleaned = filePath.trim().replace(/^file:\/\//, "").split("#")[0];
  if (!cleaned) return "";
  if (cleaned.startsWith("/") || cleaned.startsWith("~/")) return cleaned;
  if (!cwd) return cleaned;
  const base = cwd.endsWith("/") ? cwd.slice(0, -1) : cwd;
  return `${base}/${cleaned.replace(/^\.\//, "")}`;
}

export function openFileContextMenu(
  e: React.MouseEvent,
  target: FileContextTarget
): void {
  const absPath = target.absPath.trim();
  if (!absPath) return;
  e.preventDefault();
  e.stopPropagation();
  window.dispatchEvent(
    new CustomEvent<MenuState>(CONTEXT_MENU_EVENT, {
      detail: { x: e.clientX, y: e.clientY, target: { ...target, absPath } },
    })
  );
}

/** The same menu with entries of the caller, at the pointer after a right click and below the button after a click. */
export function openItemMenu(e: React.MouseEvent<HTMLElement>, list: ItemMenu): void {
  e.preventDefault();
  e.stopPropagation();
  const anchor = e.currentTarget;
  const box = anchor.getBoundingClientRect();
  const byButton = e.type === "click";
  // A right click made with the keyboard has no place of its own.
  const atBox = byButton || (e.clientX === 0 && e.clientY === 0);
  window.dispatchEvent(
    new CustomEvent<MenuState>(CONTEXT_MENU_EVENT, {
      detail: { x: atBox ? box.left : e.clientX, y: atBox ? box.bottom + 4 : e.clientY, list, anchor, byButton, focusBack: byButton ? anchor : (document.activeElement as HTMLElement | null) },
    })
  );
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall back to execCommand below
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function FileContextMenuHost() {
  const { t } = useI18n();
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const [toast, setToast] = useState<string>("");
  const menuRef = useRef<HTMLDivElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToast("");
      toastTimerRef.current = null;
    }, 1800);
  }, []);

  useEffect(() => {
    const onOpen = (ev: Event) => {
      const detail = (ev as CustomEvent<MenuState>).detail;
      if (!detail?.target?.absPath && !detail?.list) return;
      setMenu((cur) => (detail.byButton && cur?.byButton && cur.anchor === detail.anchor ? null : detail));
      setPos({ left: detail.x, top: detail.y });
    };
    window.addEventListener(CONTEXT_MENU_EVENT, onOpen);
    return () => {
      window.removeEventListener(CONTEXT_MENU_EVENT, onOpen);
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const pad = 8;
    const left = Math.max(pad, Math.min(menu.x, window.innerWidth - rect.width - pad));
    const top = Math.max(pad, Math.min(menu.y, window.innerHeight - rect.height - pad));
    setPos({ left, top });
  }, [menu]);

  useEffect(() => {
    if (!menu?.list) return;
    menuRef.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus({ preventScroll: true });
    return menu.list.onClose;
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) return;
      if (menu.byButton && menu.anchor?.contains(e.target as Node)) return;
      close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (!menu.list) {
        if (e.key === "Escape") close();
        return;
      }
      if (e.key === "Escape" || e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
        close();
        menu.focusBack?.focus({ preventScroll: true });
        return;
      }
      const rows = [...(menuRef.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
      const at = rows.indexOf(document.activeElement as HTMLElement);
      const next = { ArrowDown: at + 1, ArrowUp: at < 0 ? -1 : at - 1, Home: 0, End: -1 }[e.key];
      if (next === undefined || rows.length === 0) return;
      e.preventDefault();
      e.stopPropagation();
      rows[(next + rows.length) % rows.length].focus({ preventScroll: true });
    };
    const onScroll = (e: Event) => {
      if (menu.anchor && !(e.target as Node).contains(menu.anchor)) return;
      close();
    };
    // Not mousedown: a phone sends none for a tap on an empty place.
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", close);
    };
  }, [menu]);

  const handleRevealInFinder = async (absPath: string) => {
    setMenu(null);
    try {
      if (window.bridgeDesktop?.openPath) {
        const res = await window.bridgeDesktop.openPath(absPath);
        if (res !== false) return;
      }
      await api.revealFile(absPath);
    } catch {
      showToast(t("Finder에서 열지 못했습니다.", "Failed to reveal in Finder."));
    }
  };

  const handleOpenDefault = async (absPath: string) => {
    setMenu(null);
    try {
      if (window.bridgeDesktop?.openDefault) {
        const ok = await window.bridgeDesktop.openDefault(absPath);
        if (ok) return;
      }
      await api.openFileDefault(absPath);
    } catch {
      showToast(t("기본 앱으로 열지 못했습니다.", "Failed to open with default app."));
    }
  };

  const handleOpenInEditor = async (absPath: string) => {
    setMenu(null);
    try {
      if (window.bridgeDesktop?.openInEditor) {
        const ok = await window.bridgeDesktop.openInEditor(absPath);
        if (ok) return;
      }
      await api.openFileInEditor(absPath);
    } catch {
      showToast(t("에디터로 열지 못했습니다.", "Failed to open in editor."));
    }
  };

  const handleCopyFile = async (absPath: string) => {
    setMenu(null);
    try {
      if (window.bridgeDesktop?.copyFileToClipboard) {
        const ok = await window.bridgeDesktop.copyFileToClipboard(absPath);
        if (ok) {
          showToast(t("파일을 클립보드에 복사했습니다.", "File copied to clipboard."));
          return;
        }
      }
      await api.copyFileToClipboard(absPath);
      showToast(t("파일을 클립보드에 복사했습니다.", "File copied to clipboard."));
    } catch {
      showToast(t("파일 복사에 실패했습니다.", "Failed to copy file."));
    }
  };

  const handleCopyText = async (value: string, koMsg: string, enMsg: string) => {
    setMenu(null);
    const ok = await copyTextToClipboard(value);
    showToast(ok ? t(koMsg, enMsg) : t("복사에 실패했습니다.", "Copy failed."));
  };

  const target = menu?.target;
  const absPath = target?.absPath ?? "";
  const relPath = target?.relPath?.trim();
  const baseName = target?.name?.trim() || absPath.split("/").pop() || absPath;
  const showRelCopy = Boolean(relPath && relPath !== absPath);

  return (
    <>
      {menu?.list && (
        <div
          ref={menuRef}
          className="file-ctx-menu"
          role="menu"
          aria-label={menu.list.title}
          style={{ left: pos.left, top: pos.top }}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div className="file-ctx-header">{menu.list.title}</div>
          {menu.list.items.map((item) => (
            <React.Fragment key={item.label}>
              {item.removes && <div className="file-ctx-sep" role="separator" />}
              <button
                type="button"
                role="menuitem"
                className={`file-ctx-item ${item.removes ? "removes" : ""}`}
                onClick={() => {
                  setMenu(null);
                  item.onSelect();
                }}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            </React.Fragment>
          ))}
        </div>
      )}
      {menu && target && (
        <div
          ref={menuRef}
          className="file-ctx-menu"
          role="menu"
          style={{ left: pos.left, top: pos.top }}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div className="file-ctx-header" title={absPath}>
            {baseName}
          </div>
          {target.onPreview && (
            <button
              type="button"
              role="menuitem"
              className="file-ctx-item"
              onClick={() => {
                const fn = target.onPreview;
                setMenu(null);
                fn?.();
              }}
            >
              <Eye size={13} />
              <span>{t("미리보기", "Preview")}</span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="file-ctx-item"
            onClick={() => void handleRevealInFinder(absPath)}
          >
            <FolderOpen size={13} />
            <span>{t("Finder에서 보기", "Reveal in Finder")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="file-ctx-item"
            onClick={() => void handleOpenDefault(absPath)}
          >
            <ExternalLink size={13} />
            <span>{t("기본 앱으로 열기", "Open with Default App")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="file-ctx-item"
            onClick={() => void handleOpenInEditor(absPath)}
          >
            <Code2 size={13} />
            <span>{t("에디터로 열기", "Open in Editor")}</span>
          </button>
          <div className="file-ctx-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="file-ctx-item"
            onClick={() => void handleCopyFile(absPath)}
          >
            <Files size={13} />
            <span>{t("파일 복사", "Copy File")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="file-ctx-item"
            onClick={() => void handleCopyText(absPath, "경로를 복사했습니다.", "Path copied.")}
          >
            <Copy size={13} />
            <span>{t("경로 복사", "Copy Path")}</span>
          </button>
          {showRelCopy && relPath && (
            <button
              type="button"
              role="menuitem"
              className="file-ctx-item"
              onClick={() =>
                void handleCopyText(relPath, "상대 경로를 복사했습니다.", "Relative path copied.")
              }
            >
              <Link2 size={13} />
              <span>{t("상대 경로 복사", "Copy Relative Path")}</span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="file-ctx-item"
            onClick={() => void handleCopyText(baseName, "파일명을 복사했습니다.", "Filename copied.")}
          >
            <FileText size={13} />
            <span>{t("파일명 복사", "Copy Filename")}</span>
          </button>
        </div>
      )}
      {toast && (
        <div className="file-ctx-toast" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </>
  );
}
