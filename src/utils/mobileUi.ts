import { hasAllowedUploadExt } from "./uploadTypes";
// Pure helpers for the mobile shell (keyboard viewport, sidebar swipe), clipboard paste and usage display.

/* ---------- Keyboard / visual viewport ---------- */

export interface ViewportInput {
  /** visualViewport.height */
  vvHeight: number;
  /** visualViewport.offsetTop */
  vvOffsetTop: number;
  /** Largest visualViewport.height seen at the current width (keyboard closed). */
  baselineHeight: number;
  /** Height last used with the keyboard open at this width, in a Home Screen app; 0 when there is none. */
  keyboardHeight?: number;
}

export interface ViewportState {
  height: number;
  top: number;
  kbOpen: boolean;
}

/** A keyboard (or keyboard + accessory bar) is always taller than this; Safari toolbar collapse is smaller. */
export const KEYBOARD_MIN_PX = 120;

/**
 * The bar with the arrows and the check mark above the iOS keyboard. A Home Screen app that has just come back from
 * the background can get a height without it (iOS 27 simulator: 484 instead of 416), and the bar then lies over the
 * composer. iOS does not correct the value later, so exactly this difference is taken off again.
 */
export const ACCESSORY_BAR_PX = 68;

/**
 * The shell always follows the visual viewport. Keyboard detection compares against the tallest height seen,
 * not window.innerHeight: iOS 27 Safari shrinks innerHeight together with the visual viewport when the keyboard
 * opens (measured 714 -> 384 for both), so `innerHeight - vv.height` stays 0 while the keyboard covers the composer.
 */
export function computeViewportState({ vvHeight, vvOffsetTop, baselineHeight, keyboardHeight = 0 }: ViewportInput): ViewportState {
  const height = Math.max(0, Math.round(vvHeight));
  const top = Math.max(0, Math.round(vvOffsetTop));
  const kbOpen = Math.max(baselineHeight, vvHeight) - vvHeight > KEYBOARD_MIN_PX;
  const barMissing = kbOpen && keyboardHeight > 0 && Math.abs(height - keyboardHeight - ACCESSORY_BAR_PX) <= 1;
  return { height: barMissing ? keyboardHeight : height, top, kbOpen };
}

/* ---------- Sidebar swipe ---------- */

/** Left strip reserved for the Safari back gesture (browser tab only; standalone apps have none). */
export const SWIPE_SYSTEM_EDGE_PX = 20;

/** Where a closed-sidebar swipe may start: the left half of the screen, outside the system edge in a browser tab. */
export function canStartSidebarSwipe(opts: { x: number; viewportWidth: number; standalone: boolean }): boolean {
  const minX = opts.standalone ? 0 : SWIPE_SYSTEM_EDGE_PX;
  const maxX = Math.min(opts.viewportWidth * 0.5, 240);
  return opts.x >= minX && opts.x <= maxX;
}

export type SwipeAxis = "pending" | "horizontal" | "vertical";

/** Decide once the finger moved far enough: horizontal only when clearly more sideways than vertical. */
export function classifySwipe(dx: number, dy: number): SwipeAxis {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ax < 10 && ay < 10) return "pending";
  if (ax >= 10 && ax > ay * 1.3) return "horizontal";
  if (ay >= 10 && ay >= ax) return "vertical";
  return "pending";
}

/** Final open/closed state after a horizontal drag. progress is 0 (closed) .. 1 (open); vx in px/ms. */
export function sidebarOpenAfterSwipe(opts: { wasOpen: boolean; progress: number; vx: number }): boolean {
  if (opts.wasOpen) return !(opts.progress < 0.7 || opts.vx < -0.3);
  return opts.progress > 0.3 || opts.vx > 0.3;
}

/* ---------- Clipboard paste ---------- */

export interface ClipboardFileLike {
  name: string;
  size: number;
  type: string;
}

export function isPasteableFile(f: ClipboardFileLike): boolean {
  const t = (f.type || "").toLowerCase();
  // Text items in the item fallback come from copying text, which should paste as text, not as a file.
  if (t.startsWith("text/")) return false;
  return t.startsWith("image/") || t === "" || t === "application/octet-stream" || hasAllowedUploadExt(f.name || "");
}

/**
 * One paste must add each clipboard file once. Chromium exposes the same pasted image through both
 * DataTransfer.files and items[].getAsFile(), each a new File object with its own lastModified, so the files
 * list is the source of truth and items are only a fallback (some browsers leave files empty). In that fallback
 * several image items are format variants of one clipboard image (for example png and jpeg from Universal
 * Clipboard), so only one image is kept.
 */
export function pickClipboardFiles<F extends ClipboardFileLike>(files: F[], itemFiles: F[]): F[] {
  const seen = new Set<string>();
  const unique = (list: F[]) =>
    list.filter((f) => {
      if (!f || f.size === 0) return false;
      const key = `${f.name}:${f.size}:${f.type}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const fromFiles = unique(files);
  if (fromFiles.length > 0) return fromFiles;
  const candidates = unique(itemFiles.filter(isPasteableFile));
  const images = candidates.filter((f) => (f.type || "").toLowerCase().startsWith("image/"));
  const others = candidates.filter((f) => !(f.type || "").toLowerCase().startsWith("image/"));
  if (images.length <= 1) return candidates;
  const preferred = images.find((f) => f.type.toLowerCase() === "image/png") ?? images[0];
  return [preferred, ...others];
}

/* ---------- Usage limits ---------- */

export type UsageLevel = "ok" | "warn" | "danger";

/** Server reports remaining percent; the UI shows how much has been used. */
export function usedPctFromRemaining(remainingPct: number): number {
  if (!Number.isFinite(remainingPct)) return 0;
  return Math.max(0, Math.min(100, 100 - remainingPct));
}

export function usageLevel(usedPct: number): UsageLevel {
  if (usedPct >= 90) return "danger";
  if (usedPct >= 75) return "warn";
  return "ok";
}
