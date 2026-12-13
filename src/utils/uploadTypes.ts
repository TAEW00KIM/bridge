/**
 * File types the composer accepts as attachments (file picker, paste, drop) and the server stores in uploads.
 * Images go to the model as image blocks; everything else is passed as a path the agent reads itself.
 * Executables and shell scripts stay out on purpose.
 */
export const IMAGE_UPLOAD_EXTS = [".png", ".jpg", ".jpeg", ".webp", ".gif"] as const;

/** Converted to JPEG on upload (sips), so the model sees a supported image. */
export const CONVERT_TO_JPEG_EXTS = [".heic", ".heif", ".tif", ".tiff", ".bmp"] as const;

export const DOCUMENT_UPLOAD_EXTS = [
  // text and data
  ".pdf",
  ".txt",
  ".md",
  ".json",
  ".csv",
  ".tsv",
  ".xml",
  ".yaml",
  ".yml",
  ".toml",
  ".log",
  ".html",
  ".htm",
  ".rtf",
  // spreadsheets
  ".xlsx",
  ".xls",
  ".xlsm",
  ".numbers",
  // documents and slides
  ".docx",
  ".doc",
  ".pptx",
  ".ppt",
  ".key",
  ".pages",
  ".hwp",
  ".hwpx",
  ".odt",
  ".ods",
  ".odp",
  // code
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".py",
  ".swift",
  ".kt",
  ".java",
  ".go",
  ".rs",
  ".sql",
  ".css",
] as const;

export const ALLOWED_UPLOAD_EXTS: ReadonlySet<string> = new Set<string>([
  ...IMAGE_UPLOAD_EXTS,
  ...CONVERT_TO_JPEG_EXTS,
  ...DOCUMENT_UPLOAD_EXTS,
]);

/** Value for the file input's accept attribute. */
export const UPLOAD_ACCEPT_ATTR = ["image/*", ...ALLOWED_UPLOAD_EXTS].join(",");

export function hasAllowedUploadExt(name: string): boolean {
  const m = /\.[a-z0-9]+$/i.exec(name || "");
  return !!m && ALLOWED_UPLOAD_EXTS.has(m[0].toLowerCase());
}
