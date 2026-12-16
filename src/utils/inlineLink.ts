const INLINE_URL_RE = /^https?:\/\/[^\s<>"{}|\\^`[\]]+$/i;

/**
 * Extracts a safe, navigable http(s) URL when an inline code span contains
 * solely a single URL (e.g. `https://kimtaewoo.dev/lab/`).
 * Rejects placeholders like `https://...` or `https://<host>` and multi-line snippets.
 */
export function parseInlineCodeUrl(raw: string): string | null {
  if (!raw || raw.includes("\n") || raw.includes("\r")) return null;
  const trimmed = raw.trim();
  if (!INLINE_URL_RE.test(trimmed)) return null;
  if (trimmed.includes("...") || trimmed.includes("…")) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase();
    if (!host) return null;
    const isValidHost =
      host === "localhost" ||
      host.includes(".") ||
      (host.startsWith("[") && host.endsWith("]"));
    if (!isValidHost) return null;
    if (host.endsWith(".")) return null;
    return trimmed;
  } catch {
    return null;
  }
}
