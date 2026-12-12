import { useEffect } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { useI18n } from "../i18n";

export interface LightboxImage {
  url: string;
  name: string;
}

/**
 * Full-size image viewer centered over a dark backdrop. Closes on backdrop click/tap, the close button, or Esc.
 * Rendered into document.body so the shell's sidebar swipe and scroll handlers never see its touches.
 */
export function ImageLightbox({
  images,
  index,
  onIndexChange,
  onClose,
}: {
  images: LightboxImage[];
  index: number;
  onIndexChange: (next: number) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const img = images[index];
  const many = images.length > 1;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (many && e.key === "ArrowRight") {
        onIndexChange((index + 1) % images.length);
      } else if (many && e.key === "ArrowLeft") {
        onIndexChange((index - 1 + images.length) % images.length);
      }
    };
    window.addEventListener("keydown", onKey, true);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.body.style.overflow = prevOverflow;
    };
  }, [index, images.length, many, onClose, onIndexChange]);

  if (!img) return null;

  return createPortal(
    <div
      className="lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={t("이미지 크게 보기", "Image viewer")}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <img className="lightbox-img" src={img.url} alt={img.name} draggable={false} />
      <button type="button" className="lightbox-btn lightbox-close" onClick={onClose} title={t("닫기 (Esc)", "Close (Esc)")}>
        <X size={18} />
      </button>
      {many && (
        <>
          <button
            type="button"
            className="lightbox-btn lightbox-prev"
            onClick={() => onIndexChange((index - 1 + images.length) % images.length)}
            title={t("이전 이미지", "Previous image")}
          >
            <ChevronLeft size={20} />
          </button>
          <button
            type="button"
            className="lightbox-btn lightbox-next"
            onClick={() => onIndexChange((index + 1) % images.length)}
            title={t("다음 이미지", "Next image")}
          >
            <ChevronRight size={20} />
          </button>
          <div className="lightbox-count">
            {index + 1} / {images.length}
          </div>
        </>
      )}
    </div>,
    document.body
  );
}
