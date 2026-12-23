import React from 'react';
import type { Lang } from '../types';

/**
 * OcrImageLightbox — centered popup preview for a stored OCR card image.
 *
 * WHY THIS EXISTS: a stored card image used to open in a new browser tab
 * via window.open(blobUrl) — but the server served the extensionless
 * multer file as application/octet-stream, so the browser offered a
 * download instead of a preview. The server now serves a real image
 * Content-Type; this popup keeps the preview INSIDE the app (the user
 * hates side drawers and loves centered popups) and never navigates
 * away. The image is fetched with the Bearer token (never a ?token=
 * URL) by the caller and passed as a blob object URL; the caller owns
 * revoking it.
 *
 * No scrolling: the image fits the viewport (max-h 78vh) and the panel
 * never scrolls. Backdrop click or ✕ closes it.
 */
export const OcrImageLightbox: React.FC<{
  open: boolean;
  onClose: () => void;
  src: string | null;
  title: string;
  lang: Lang;
}> = ({ open, onClose, src, title, lang }) => {
  if (!open) return null;
  const ar = lang === 'ar';
  return (
    <div
      data-testid="ocr-image-lightbox"
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/70 p-4"
      onClick={onClose}
    >
      <div
        className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-700 max-w-4xl w-full max-h-[92dvh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-slate-200 dark:border-slate-700 shrink-0">
          <span className="font-extrabold text-sm truncate">{title}</span>
          <button
            onClick={onClose}
            className="px-2 py-1 rounded border font-bold cursor-pointer shrink-0"
            aria-label={ar ? 'إغلاق' : 'Close'}
          >
            ✕
          </button>
        </div>
        <div className="p-3 flex items-center justify-center overflow-hidden">
          {src ? (
            <img src={src} alt={title} className="max-w-full max-h-[78dvh] w-auto h-auto object-contain rounded-lg" />
          ) : (
            <div className="py-10 text-sm font-semibold text-slate-500">
              {ar ? 'جارٍ تحميل الصورة…' : 'Loading image…'}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
