import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Code2, Copy, ExternalLink, Eye, Files, FileText, FolderOpen, Link2 } from "lucide-react";
import { api, ApiError } from "../api";
import { useI18n } from "../i18n";
import { fileProblem, searchedText } from "../utils/fileProblem";

export interface FileContextTarget {
  absPath: string;
  relPath?: string;
  name?: string;
  onPreview?: () => void;
  /** The conversation that names the file: its folders are looked in when the file is not at `absPath`. */
  threadId?: string;
}

export type FileAction = "reveal" | "open" | "editor" | "copy";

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
  /** The entries are paths: shown whole. */
  paths?: boolean;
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
const FILE_ACTION_EVENT = "bridge:file-action";

interface FileActionRequest {
  action: FileAction;
  target: FileContextTarget;
  x: number;
  y: number;
}

/** What the entry of the menu does, from a button or a link. Tells the user when it did not work. */
export function runFileAction(e: React.MouseEvent, action: FileAction, target: FileContextTarget): void {
  window.dispatchEvent(new CustomEvent<FileActionRequest>(FILE_ACTION_EVENT, { detail: { action, target, x: e.clientX, y: e.clientY } }));
}

/** Whether this page can show files in Finder: only on the Mac they are on. */
export function onFilesMac(): boolean {
  if (window.bridgeDesktop?.otherMac) return false;
  return Boolean(window.bridgeDesktop?.openPath) || ["127.0.0.1", "localhost", "[::1]"].includes(window.location.hostname);
}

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
  const [toast, setToast] = useState<{ text: string; paths?: string } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  /** What was asked for before the last press or menu no longer opens, asks or tells anything. */
  const turnRef = useRef(0);
  const showToast = useCallback((text: string, problem?: { paths?: string }) => {
    setToast({ text, paths: problem?.paths });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, problem ? 7000 : 1800);
  }, []);

  useEffect(() => {
    const onOpen = (ev: Event) => {
      const detail = (ev as CustomEvent<MenuState>).detail;
      if (!detail?.target?.absPath && !detail?.list) return;
      setToast(null);
      turnRef.current++;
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

  /** Where the file is, or null when the user was told that it is not there or chose none of several. */
  const locate = async (target: FileContextTarget, x: number, y: number, quiet = false): Promise<string | null> => {
    if (!target.threadId) return target.absPath;
    const turn = ++turnRef.current;
    const found = await api.findFile(target.threadId, target.absPath).catch(() => null);
    if (turnRef.current !== turn) return null;
    if (found?.state === "found") return found.files[0].path;
    if (found?.state === "several") {
      return new Promise((resolve) => {
        setMenu({
          x,
          y,
          list: {
            title: t("어느 파일인가요?", "Which file?"),
            paths: true,
            items: found.files.map((f) => ({ label: f.shown, icon: <FileText size={13} />, onSelect: () => resolve(f.path) })),
            onClose: () => resolve(null),
          },
        });
      });
    }
    if (found?.state !== "none" || quiet) return target.absPath;
    showToast(t("파일을 찾지 못했습니다. 찾아본 폴더:", "File not found. Folders searched:"), { paths: searchedText(found.searched, 5) });
    return null;
  };

  const act = async ({ action, target, x, y }: FileActionRequest) => {
    setMenu(null);
    setToast(null);
    const file = await locate(target, x, y);
    if (!file) return;
    const failed = (reason?: string, message?: string) => {
      const why = fileProblem(reason);
      const general = {
        reveal: t("Finder에서 열지 못했습니다.", "Failed to reveal in Finder."),
        open: t("기본 앱으로 열지 못했습니다.", "Failed to open with default app."),
        editor: t("에디터로 열지 못했습니다.", "Failed to open in editor."),
        copy: t("파일 복사에 실패했습니다.", "Failed to copy file."),
      }[action];
      showToast(why ?? message ?? general, { paths: why ? file : undefined });
    };
    try {
      const desktop = window.bridgeDesktop;
      let done = false;
      if (desktop?.fileAct) {
        const res = await desktop.fileAct(action, file);
        if (!res.ok) return failed(res.reason);
        done = true;
      } else {
        const old = { reveal: desktop?.openPath, open: desktop?.openDefault, editor: desktop?.openInEditor, copy: desktop?.copyFileToClipboard }[action];
        done = Boolean(old) && (await old?.(file)) !== false;
      }
      if (!done) await { reveal: api.revealFile, open: api.openFileDefault, editor: api.openFileInEditor, copy: api.copyFileToClipboard }[action](file);
      if (action === "copy") showToast(t("파일을 클립보드에 복사했습니다.", "File copied to clipboard."));
    } catch (ex) {
      if (ex instanceof ApiError) failed(typeof ex.data.code === "string" ? ex.data.code : undefined, ex.message);
      else failed();
    }
  };
  const actRef = useRef(act);
  actRef.current = act;
  useEffect(() => {
    const onAction = (ev: Event) => void actRef.current((ev as CustomEvent<FileActionRequest>).detail);
    window.addEventListener(FILE_ACTION_EVENT, onAction);
    return () => window.removeEventListener(FILE_ACTION_EVENT, onAction);
  }, []);
  const choose = (action: FileAction) => {
    if (menu?.target) void act({ action, target: menu.target, x: menu.x, y: menu.y });
  };
  const copyPath = async () => {
    if (!menu?.target) return;
    const { target: of, x, y } = menu;
    setMenu(null);
    const file = await locate(of, x, y, true);
    if (file) await handleCopyText(file, "경로를 복사했습니다.", "Path copied.");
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
          className={`file-ctx-menu ${menu.list.paths ? "paths" : ""}`}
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
            onClick={() => choose("reveal")}
          >
            <FolderOpen size={13} />
            <span>{t("Finder에서 보기", "Reveal in Finder")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="file-ctx-item"
            onClick={() => choose("open")}
          >
            <ExternalLink size={13} />
            <span>{t("기본 앱으로 열기", "Open with Default App")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="file-ctx-item"
            onClick={() => choose("editor")}
          >
            <Code2 size={13} />
            <span>{t("에디터로 열기", "Open in Editor")}</span>
          </button>
          <div className="file-ctx-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="file-ctx-item"
            onClick={() => choose("copy")}
          >
            <Files size={13} />
            <span>{t("파일 복사", "Copy File")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="file-ctx-item"
            onClick={() => void copyPath()}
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
          {toast.text}
          {toast.paths && <div className="file-ctx-toast-paths">{toast.paths}</div>}
        </div>
      )}
    </>
  );
}
