import { useEffect, useLayoutEffect, useRef } from "react";
import type { RefObject } from "react";

/**
 * Lets an element glide from the height it had on the screen to its new one whenever `key` changes. Not while another
 * `scope` (session) settles in: its draft and its requests arrive a moment after it, and they are not news.
 */
export function useGlide(ref: RefObject<HTMLDivElement | null>, key: string, scope: string, ms: number) {
  const seen = useRef({ h: 0, scope: "", since: 0 });
  const moving = useRef<Animation | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (moving.current?.playState !== "running") seen.current.h = el.offsetHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const from = moving.current?.playState === "running" ? el.offsetHeight : seen.current.h;
    moving.current?.cancel();
    moving.current = null;
    const to = el.offsetHeight;
    const now = performance.now();
    const since = seen.current.scope === scope ? seen.current.since : now;
    seen.current = { h: to, scope, since };
    if (now - since < 400 || Math.abs(from - to) < 2 || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    moving.current = el.animate(
      [{ height: `${from}px`, overflow: "clip" }, { height: `${to}px`, overflow: "clip" }],
      { duration: ms, easing: "cubic-bezier(0.3, 0, 0.1, 1)" }
    );
  }, [ref, key, scope, ms]);
}
