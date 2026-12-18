/** Long edge (px) a phone photo is scaled down to before upload. The server applies the same limit. */
export const MAX_UPLOAD_EDGE = 2048;

const RESIZE_TIMEOUT_MS = 10_000;

/** Target size for an image whose long edge exceeds `maxEdge`, or null when it needs no resizing. */
export function fitWithin(width: number, height: number, maxEdge = MAX_UPLOAD_EDGE): { width: number; height: number } | null {
  if (!(width > 0) || !(height > 0)) return null;
  const longEdge = Math.max(width, height);
  if (longEdge <= maxEdge) return null;
  const scale = maxEdge / longEdge;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** Photos only: JPEG and HEIC/HEIF. PNG (screenshots), GIF, WebP and non-images are left alone. */
export function isResizableType(type: string, name: string): boolean {
  const mime = type.toLowerCase();
  if (mime) return mime === "image/jpeg" || mime === "image/jpg" || mime === "image/heic" || mime === "image/heif";
  return /\.(jpe?g|heic|heif)$/i.test(name);
}

async function resize(file: File): Promise<File> {
  const bitmap = await createImageBitmap(file);
  try {
    const target = fitWithin(bitmap.width, bitmap.height);
    if (!target) return file;
    const canvas = document.createElement("canvas");
    canvas.width = target.width;
    canvas.height = target.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;
    ctx.drawImage(bitmap, 0, 0, target.width, target.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.(heic|heif|jpe?g)$/i, "") + ".jpg", { type: "image/jpeg" });
  } finally {
    bitmap.close();
  }
}

/**
 * Scales a large photo down before upload. Never blocks the upload: on any failure (decode error, canvas limits,
 * no DOM, timeout) the original file comes back.
 */
export async function downscaleImageFile(file: File): Promise<File> {
  if (!isResizableType(file.type, file.name)) return file;
  try {
    if (typeof createImageBitmap !== "function" || typeof document === "undefined") return file;
    return await Promise.race([
      resize(file),
      new Promise<File>((resolve) => setTimeout(() => resolve(file), RESIZE_TIMEOUT_MS)),
    ]);
  } catch {
    return file;
  }
}
