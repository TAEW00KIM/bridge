export interface ScrollMetrics {
  top: number;
  height: number;
  clientHeight: number;
}

export interface ScrollEvaluationInput {
  prev: ScrollMetrics;
  curr: ScrollMetrics;
  wasSticky: boolean;
  hasPrependAnchor: boolean;
  /** True while a programmatic pin-to-bottom is settling (e.g. right after switching sessions). */
  inPinGuard: boolean;
  nearBottomThreshold?: number;
  topLoadThreshold?: number;
}

export interface ScrollEvaluationResult {
  action: "repin" | "update";
  nextSticky: boolean;
  showJumpBtn: boolean;
  shouldExpandOlder: boolean;
}

const DEFAULT_NEAR_BOTTOM = 90;
const DEFAULT_TOP_LOAD = 220;

/**
 * Pure scroll-state decision helper for ThreadView so session switches, late content/image growth,
 * and viewport height shrinks (Composer resize, banners, mobile keyboard) never drop stick-to-bottom
 * or accidentally trigger prepend-loading of older turns.
 */
export function evaluateScrollEvent(input: ScrollEvaluationInput): ScrollEvaluationResult {
  const {
    prev,
    curr,
    wasSticky,
    hasPrependAnchor,
    inPinGuard,
    nearBottomThreshold = DEFAULT_NEAR_BOTTOM,
    topLoadThreshold = DEFAULT_TOP_LOAD,
  } = input;

  const heightGrew = curr.height > prev.height + 2;
  const viewportShrunk = prev.clientHeight > 0 && curr.clientHeight < prev.clientHeight - 2;
  const userScrolledUp = curr.top < prev.top - 2;
  const dist = Math.max(0, curr.height - curr.top - curr.clientHeight);
  const nearBottom = dist < nearBottomThreshold;

  // During a programmatic pin right after switching sessions, ignore stale scroll events
  // unless the user clearly scrolled upward from the pinned bottom.
  if (inPinGuard && wasSticky && !hasPrependAnchor) {
    if (!nearBottom && !userScrolledUp) {
      return {
        action: "repin",
        nextSticky: true,
        showJumpBtn: false,
        shouldExpandOlder: false,
      };
    }
    if (nearBottom) {
      return {
        action: "update",
        nextSticky: true,
        showJumpBtn: false,
        shouldExpandOlder: false,
      };
    }
  }

  // If content grew (late image/markdown/turn) or the viewport shrank (tall composer/keyboard/banner)
  // while stuck to the bottom and the user did not scroll up, stay pinned to the bottom.
  if (wasSticky && (heightGrew || viewportShrunk) && !userScrolledUp && !hasPrependAnchor) {
    return {
      action: "repin",
      nextSticky: true,
      showJumpBtn: false,
      shouldExpandOlder: false,
    };
  }

  const nextSticky = nearBottom;
  const showJumpBtn = !nearBottom;
  // Never auto-expand older turns while pinned to the bottom (short-window race on switch).
  const shouldExpandOlder =
    !nextSticky &&
    !hasPrependAnchor &&
    curr.top < topLoadThreshold &&
    (userScrolledUp || !wasSticky);

  return {
    action: "update",
    nextSticky,
    showJumpBtn,
    shouldExpandOlder,
  };
}
