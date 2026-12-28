import { useRef } from "react";

type Handlers = Record<string, (...args: never[]) => unknown>;

/**
 * The same functions on every render, each calling the newest version of itself. A memoised component that gets these
 * is not drawn again just because its parent made new closures; App makes new ones about 15 times a second while an
 * answer streams in.
 */
export function useLatestHandlers<T extends Handlers>(handlers: T): T {
  const latest = useRef(handlers);
  latest.current = handlers;
  const stable = useRef<T | null>(null);
  if (!stable.current) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(handlers)) {
      out[key] = (...args: unknown[]) => (latest.current[key] as (...a: unknown[]) => unknown)(...args);
    }
    stable.current = out as T;
  }
  return stable.current;
}

/** The earlier object as long as the new one holds the same data, so that it does not count as a change. */
export function useSameWhenEqual<T>(value: T): T {
  const kept = useRef<{ json: string; value: T } | null>(null);
  const json = JSON.stringify(value);
  if (kept.current && kept.current.json === json) return kept.current.value;
  kept.current = { json, value };
  return value;
}
