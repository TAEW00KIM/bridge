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

export interface InlineCodePath {
  path: string;
  lineHint?: string;
}

// Only these endings count as a file, so branches, versions, folders and bundles (`x.app`) stay plain code.
// Key files (.pem, .p8, .key) are left out: the server never shows them.
const FILE_EXT_RE = new RegExp(
  "\\.(?:" +
    [
      "[cm]?[jt]s|[jt]sx|json[5cl]?|css|s[ac]ss|less|html?|xml|svg|vue|svelte|astro|graphql|prisma|proto",
      "py|ipynb|rb|php|java|kts?|swift|go|rs|c|cc|cpp|h|hpp|mm?|cs|lua|sql|sh|zsh|bash|ps1|gradle",
      "mdx?|markdown|txt|log|csv|tsv|ya?ml|toml|ini|conf|cfg|plist|lock|diff|patch|properties|entitlements|webmanifest|xcconfig|xcstrings|pbxproj",
      "png|jpe?g|gif|webp|avif|ico|bmp|hei[cf]|pdf|mp[34]|mov|m4a|wav|webm",
      "docx?|xlsx?|pptx?|hwpx?|pages|numbers|zip|dmg|sqlite|db",
    ].join("|") +
    ")$",
  "i"
);
const LINE_SUFFIX_RE = /(?::(\d+)(?:-(\d+)|:\d+(?:-\d+(?::\d+)?)?)?|#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?)$/;
// Globs, placeholders, quotes and shell syntax. A colon left after the line number means a scheme, host or git ref.
const NOT_A_PATH_RE = /[*?<>|"`;$\\{}:\p{Cc}\p{Cs}]|\.\.\.|…|&&|\/\//u;
// `~/run.sh out.txt`, `src/a.ts,src/b.ts`, `~/tool --flag`, `~/tool ~/a.md`, `~/bin/tool out.txt`
const SEVERAL_WORDS_RE = /\/bin\/[^\s/]+\s|\.[a-z][a-z0-9]*[\s,]|\s(?:--?[a-z0-9]|[~/]|\.{1,2}\/)/i;

/**
 * Reads an inline code span as a file path when the whole span is one (`~/notes/a.md`, `src/a.ts:12-20`).
 * Judged by its text alone: whether the file exists or may be shown is for the server to say when it is opened.
 * Absolute paths outside a home folder are left out because the server never previews them, which also keeps
 * API routes and slash commands plain.
 */
export function parseInlineCodePath(raw: string): InlineCodePath | null {
  const trimmed = raw.trim();
  if (!trimmed.includes("/") || trimmed.length > 1024) return null;
  const line = LINE_SUFFIX_RE.exec(trimmed);
  const path = line ? trimmed.slice(0, line.index) : trimmed;
  if (NOT_A_PATH_RE.test(path) || SEVERAL_WORDS_RE.test(path)) return null;
  const name = path.slice(path.lastIndexOf("/") + 1);
  const ext = FILE_EXT_RE.exec(name);
  if (!ext || !name.slice(0, ext.index).trim()) return null;

  if (!/^(?:~|\/Users\/[^/]+)\//.test(path)) {
    // Relative: no spaces (a command looks the same), and not `/api/x.json`, `@scope/x.js`, `KEY=a/b.ts`, `example.com/a.html`
    if (/^[/~@]|[\s=&%#!'^]/.test(path)) return null;
    if (/^[^./][^/]*\./.test(path)) return null;
  }

  const start = line?.[1] ?? line?.[3];
  const end = line?.[2] ?? line?.[4];
  return start ? { path, lineHint: end ? `L${start}-L${end}` : `L${start}` } : { path };
}
