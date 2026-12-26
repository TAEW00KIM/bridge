import { computeViewportState } from "./mobileUi";

/** How often the height is read again while a field has the focus. */
export const FOCUS_CHECK_MS = 250;
/** A phone held upright, or on its side (wider than 768 but low). The second part matches the one in styles.css. */
const isPhone = (win: Window) =>
  win.innerWidth <= 768 || win.matchMedia("(pointer: coarse) and (max-height: 500px)").matches;

/** Only a touch device has a keyboard on the screen; a narrow Mac window just follows its own height. */
const hasTouch = (win: Window) => win.matchMedia("(pointer: coarse)").matches;

/** Checks that still follow after the focus has left or the app has come back, while the keyboard moves. */
const CHECKS_AFTER_CHANGE = 6;

const isEditable = (el: Element | null) =>
  Boolean(el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT" || (el as HTMLElement).isContentEditable));

/** A frame counts too: the field with the focus may be inside it. */
const mayHaveKeyboard = (el: Element | null) => isEditable(el) || el?.tagName === "IFRAME";

/**
 * Keeps --app-vvh, --app-vv-top and data-kb-open equal to the visible area on a phone.
 *
 * Events alone are not enough: when a Home Screen app has just come back from the background, iOS changes
 * visualViewport without a resize or scroll event (iOS 27 simulator: 812 -> 416, offsetTop still 0), and the
 * composer then stays behind the keyboard. So the values are also read when the focus or the visibility changes,
 * and at a short interval for as long as a field has the focus (and briefly after).
 */
export function followVisualViewport(win: Window, onApply?: (line: string) => void): () => void {
  const vv = win.visualViewport;
  if (!vv) return () => {};
  const doc = win.document;
  const root = doc.documentElement;
  const standalone = (win.navigator as Navigator & { standalone?: boolean }).standalone === true;
  let rafId = 0;
  let timer = 0;
  let checksLeft = 0;
  let closing = false;
  let baseline = 0;
  let width = 0;
  let keyboardHeight = 0;
  const last: Record<string, string> = {};

  const setVar = (name: string, value: string) => {
    if ((last[name] ?? "") === value) return;
    last[name] = value;
    if (value) root.style.setProperty(name, value);
    else root.style.removeProperty(name);
  };
  const setKb = (open: boolean) => {
    if ((last.kb === "1") === open) return;
    last.kb = open ? "1" : "";
    if (open) root.dataset.kbOpen = "1";
    else delete root.dataset.kbOpen;
  };

  const apply = () => {
    if (rafId) win.cancelAnimationFrame(rafId);
    rafId = 0;
    let line = `inner ${win.innerWidth}x${win.innerHeight} vv ${Math.round(vv.width)}x${Math.round(vv.height)} top ${Math.round(vv.offsetTop)} left ${Math.round(vv.offsetLeft)} scale ${vv.scale.toFixed(2)} scroll ${Math.round(win.scrollX)},${Math.round(win.scrollY)} sw ${root.scrollWidth} base ${Math.round(baseline)}`;
    if (!isPhone(win)) {
      setVar("--app-vv-top", "");
      setVar("--app-vvh", "");
      setKb(false);
    } else {
      // The heights are remembered per width (rotation resets them); pinch zoom is left alone.
      if (Math.round(vv.width) !== width) {
        width = Math.round(vv.width);
        baseline = 0;
        keyboardHeight = 0;
      }
      if (vv.scale <= 1.01) {
        baseline = Math.max(baseline, vv.height);
        const state = computeViewportState({
          vvHeight: vv.height,
          vvOffsetTop: vv.offsetTop,
          // clientHeight leaves the keyboard out: it tells the full height after turning with the keyboard open.
          baselineHeight: hasTouch(win) ? Math.max(baseline, root.clientHeight) : vv.height,
          keyboardHeight: standalone ? keyboardHeight : 0,
        });
        // Coming from an app with its keyboard open, iOS can report that keyboard here as well (Safari, iOS 27
        // simulator: 484 of 714 with nothing focused). Without a field there is no keyboard, once it had time to close.
        if (state.kbOpen && !closing && !mayHaveKeyboard(doc.activeElement)) {
          state.height = Math.max(state.height, root.clientHeight);
          state.top = 0;
          state.kbOpen = false;
        }
        if (state.kbOpen) keyboardHeight = state.height;
        // The shell always matches the visible area, so the composer sits right above the keyboard in Safari tabs
        // and in home-screen apps alike; data-kb-open only tightens paddings.
        setVar("--app-vv-top", state.top > 0 ? `${state.top}px` : "");
        setVar("--app-vvh", `${state.height}px`);
        setKb(state.kbOpen);
        line += ` -> h ${state.height} top ${state.top} kb ${state.kbOpen ? 1 : 0}`;
      }
    }
    onApply?.(line);
  };
  const schedule = () => {
    if (!rafId) rafId = win.requestAnimationFrame(apply);
  };
  const stopTimer = () => {
    if (timer) win.clearInterval(timer);
    timer = 0;
  };
  // Read directly, not through a frame that was asked for before the app went to the background.
  const check = () => {
    const settling = checksLeft > 0;
    if (settling) checksLeft -= 1;
    else closing = false;
    apply();
    const watch = !doc.hidden && isPhone(win) && hasTouch(win) && (settling || isEditable(doc.activeElement));
    if (watch && !timer) timer = win.setInterval(check, FOCUS_CHECK_MS);
    if (!watch) stopTimer();
  };
  const changed = () => {
    checksLeft = CHECKS_AFTER_CHANGE;
    check();
  };
  const focusLeft = () => {
    closing = true;
    changed();
  };

  const listeners: Array<[EventTarget, string, () => void]> = [
    [vv, "resize", schedule],
    [vv, "scroll", schedule],
    [win, "resize", schedule],
    [win, "pageshow", changed],
    [doc, "visibilitychange", changed],
    [doc, "focusin", changed],
    [doc, "focusout", focusLeft],
  ];
  for (const [target, type, fn] of listeners) target.addEventListener(type, fn);
  check();
  return () => {
    if (rafId) win.cancelAnimationFrame(rafId);
    stopTimer();
    for (const [target, type, fn] of listeners) target.removeEventListener(type, fn);
  };
}
