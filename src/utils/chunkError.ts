export const CHUNK_RELOAD_KEY = "bridge:chunk-reload-at";
export const CHUNK_RELOAD_COOLDOWN_MS = 30_000;

export function isChunkLoadError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err ?? "");
  return /ChunkLoadError|Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading chunk/i.test(
    msg
  );
}

export function shouldAutoReloadForChunkError(lastReloadAtRaw: string | null, now = Date.now()): boolean {
  if (!lastReloadAtRaw) return true;
  const parsed = Number(lastReloadAtRaw);
  if (!Number.isFinite(parsed)) return true;
  return now - parsed >= CHUNK_RELOAD_COOLDOWN_MS;
}
