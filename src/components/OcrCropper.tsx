import React, { useEffect, useRef, useState } from 'react';
import { Crop, RotateCcw, ScanText, SkipForward } from 'lucide-react';
import type { Lang } from '../types';
import {
  clampCropRect, moveCropRect, resizeCropRect, computeCropOutputSize,
  cropImageBlob, ID_CARD_RATIO,
  type CropRect, type CropHandle
} from '../lib/ocrCrop';
import {
  quadOutputSize, relativeToAbsolute, type WarpPoint
} from '../lib/perspectiveWarp';

/**
 * OcrCropper — manual crop of the card photo BEFORE the OCR scan.
 *
 * Why: the receptionist photographs the card from far away, so the card
 * is small inside a big background and Tesseract cannot read it. The
 * receptionist drags a rectangle around the card; only that rectangle is
 * sent to /api/ocr/scan, so the card fills the frame the engine sees.
 *
 * Deliberately dependency-free and light (weak reception device):
 * the crop is one canvas drawImage + toBlob (JPEG ~0.9), capped at a
 * 1600px long side — synchronous but tiny, no worker, no library, no
 * Tesseract on the client. All geometry lives in src/lib/ocrCrop.ts
 * (pure, unit-tested); this component is a thin pointer-event shell.
 *
 * Two modes: a draggable rectangle (light, client-side canvas crop)
 * and a PERSPECTIVE mode — the receptionist drags the card's FOUR
 * corners onto the card; the server then warps that quad to a straight
 * rectangle (server/services/perspectiveService.ts) before OCR. The
 * warp is server-side on purpose: the reception PC is very slow, and a
 * tilted card is unreadable to Tesseract however tightly it is cropped.
 *
 * No automatic edge detection: it was judged not reliable enough for
 * real card photos (glare, tilted cards, busy desk backgrounds), and a
 * wrong auto-box is worse than a manual one. Manual corners always work.
 */

const HANDLES: Array<{ id: CropHandle; cursor: string; pos: string }> = [
  { id: 'nw', cursor: 'nwse-resize', pos: '-top-2 -left-2' },
  { id: 'n', cursor: 'ns-resize', pos: '-top-2 left-1/2 -translate-x-1/2' },
  { id: 'ne', cursor: 'nesw-resize', pos: '-top-2 -right-2' },
  { id: 'e', cursor: 'ew-resize', pos: 'top-1/2 -translate-y-1/2 -right-2' },
  { id: 'se', cursor: 'nwse-resize', pos: '-bottom-2 -right-2' },
  { id: 's', cursor: 'ns-resize', pos: '-bottom-2 left-1/2 -translate-x-1/2' },
  { id: 'sw', cursor: 'nesw-resize', pos: '-bottom-2 -left-2' },
  { id: 'w', cursor: 'ew-resize', pos: 'top-1/2 -translate-y-1/2 -left-2' }
];

export interface OcrCropperProps {
  /** Original file/blob (the crop source). */
  file: Blob;
  /** Object URL of `file` for display. */
  imageUrl: string;
  lang: Lang;
  /** Fired with the cropped JPEG blob — the caller sends it to the scan. */
  onApply: (cropped: Blob) => void;
  /** Perspective mode: fired with the 4 card corners (relative 0–1,
   * [top-left, top-right, bottom-right, bottom-left]) — the caller
   * sends the ORIGINAL image + these corners; the server flattens it. */
  onApplyPerspective: (corners: WarpPoint[]) => void;
  /** Send the original image unchanged. */
  onSkip: () => void;
  /** Back to the pick step (choose another image). */
  onBack: () => void;
}

export const OcrCropper: React.FC<OcrCropperProps> = ({ file, imageUrl, lang, onApply, onApplyPerspective, onSkip, onBack }) => {
  const ar = lang === 'ar';
  const wrapRef = useRef<HTMLDivElement>(null);
  const [natural, setNatural] = useState({ w: 0, h: 0 });
  const [boxW, setBoxW] = useState(560);
  const [rect, setRect] = useState<CropRect | null>(null);
  const [lockRatio, setLockRatio] = useState(false);
  const [cropping, setCropping] = useState(false);
  const [err, setErr] = useState('');
  const [mode, setMode] = useState<'rect' | 'perspective'>('rect');
  /** Card corners, relative 0–1, [TL, TR, BR, BL]. */
  const [corners, setCorners] = useState<WarpPoint[]>([]);
  const dragRef = useRef<{
    mode: 'move' | CropHandle | number; // number = perspective corner index
    startX: number;
    startY: number;
    startRect: CropRect;
    startCorners: WarpPoint[];
  } | null>(null);

  /* Measure the available width; the image is fitted inside (boxW × 420). */
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setBoxW(el.clientWidth || 560));
    ro.observe(el);
    setBoxW(el.clientWidth || 560);
    return () => ro.disconnect();
  }, []);

  const onImgLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    setNatural({ w, h });
    // Default frame: the card area with a small inset — the receptionist
    // tightens it by dragging. Full-frame default would crop nothing.
    setRect(clampCropRect({ x: w * 0.08, y: h * 0.08, w: w * 0.84, h: h * 0.84 }, w, h));
    // Default quad: inset frame — the receptionist drags each numbered
    // dot onto the card's actual corner.
    setCorners([
      { x: 0.18, y: 0.15 },
      { x: 0.82, y: 0.15 },
      { x: 0.82, y: 0.85 },
      { x: 0.18, y: 0.85 }
    ]);
  };

  const scale = natural.w > 0 ? Math.min(boxW / natural.w, 420 / natural.h) : 1;
  const dispW = Math.max(1, Math.round(natural.w * scale));
  const dispH = Math.max(1, Math.round(natural.h * scale));

  const startDrag = (dragMode: 'move' | CropHandle | number) => (e: React.PointerEvent) => {
    if (!natural.w) return;
    if (typeof dragMode !== 'number' && !rect) return;
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragRef.current = { mode: dragMode, startX: e.clientX, startY: e.clientY, startRect: rect as CropRect, startCorners: corners };
  };

  const onDragMove = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag || !natural.w) return;
    if (typeof drag.mode === 'number') {
      // Perspective corner: drag in relative coords, clamped to the image.
      const dx = (e.clientX - drag.startX) / dispW;
      const dy = (e.clientY - drag.startY) / dispH;
      const idx = drag.mode;
      setCorners(drag.startCorners.map((c, i) =>
        i === idx
          ? { x: Math.min(1, Math.max(0, c.x + dx)), y: Math.min(1, Math.max(0, c.y + dy)) }
          : c
      ));
      return;
    }
    const dx = (e.clientX - drag.startX) / scale;
    const dy = (e.clientY - drag.startY) / scale;
    const base = drag.startRect;
    setRect(
      drag.mode === 'move'
        ? moveCropRect(base, dx, dy, natural.w, natural.h)
        : resizeCropRect(base, drag.mode, dx, dy, natural.w, natural.h, lockRatio ? ID_CARD_RATIO : null)
    );
  };

  const endDrag = () => { dragRef.current = null; };

  const resetRect = () => {
    if (!natural.w) return;
    if (mode === 'perspective') {
      setCorners([
        { x: 0.18, y: 0.15 },
        { x: 0.82, y: 0.15 },
        { x: 0.82, y: 0.85 },
        { x: 0.18, y: 0.85 }
      ]);
      return;
    }
    setRect(clampCropRect({ x: natural.w * 0.08, y: natural.h * 0.08, w: natural.w * 0.84, h: natural.h * 0.84 }, natural.w, natural.h));
  };

  const applyCrop = async () => {
    if (mode === 'perspective') {
      // No client-side pixel work at all: the server warps. The modal
      // sends the original file + these corners; the stored image is
      // the flattened card.
      if (corners.length !== 4) return;
      onApplyPerspective(corners);
      return;
    }
    if (!rect) return;
    setErr('');
    setCropping(true);
    try {
      const { blob } = await cropImageBlob(file, rect);
      onApply(blob);
    } catch (e) {
      setErr((e as Error).message || (ar ? 'تعذّر قصّ الصورة — جرّب تخطي القصّ' : 'Could not crop the image — try skipping the crop'));
    } finally {
      setCropping(false);
    }
  };

  const out = mode === 'perspective'
    ? (corners.length === 4 && natural.w > 0 ? quadOutputSize(relativeToAbsolute(corners, natural.w, natural.h)) : null)
    : (rect ? computeCropOutputSize(rect) : null);

  return (
    <div className="space-y-3">
      {/* Mode switch: rectangle crop (light, client-side) vs perspective
          (4 corners — for cards photographed at an angle). */}
      <div className="flex flex-wrap gap-2" role="tablist" aria-label={ar ? 'وضع القصّ' : 'Crop mode'}>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'rect'}
          data-testid="crop-mode-rect"
          onClick={() => setMode('rect')}
          className={`px-3 py-1.5 rounded-lg border font-bold cursor-pointer ${mode === 'rect' ? 'bg-amber-500 text-slate-950 border-amber-500' : 'border-slate-300 dark:border-slate-700'}`}
        >
          {ar ? '✂️ قصّ مستطيل' : '✂️ Rectangle crop'}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'perspective'}
          data-testid="crop-mode-perspective"
          onClick={() => setMode('perspective')}
          className={`px-3 py-1.5 rounded-lg border font-bold cursor-pointer ${mode === 'perspective' ? 'bg-amber-500 text-slate-950 border-amber-500' : 'border-slate-300 dark:border-slate-700'}`}
        >
          {ar ? '📐 تصحيح المنظور — بطاقة مائلة' : '📐 Perspective — tilted card'}
        </button>
      </div>

      <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 text-amber-900 dark:text-amber-200 font-semibold">
        {mode === 'perspective'
          ? (ar
            ? '📐 اسحب النقاط الأربع المرقّمة (١–٤) إلى زوايا البطاقة الأربع بالترتيب — سيقوم الخادم بتسطيح البطاقة إلى مستطيل مستقيم قبل المسح. استخدم هذا الوضع عندما تكون البطاقة مصوَّرة بزاوية مائلة.'
            : '📐 Drag the four numbered dots (1–4) onto the card’s four corners in order — the server flattens the card to a straight rectangle before scanning. Use this when the card was photographed at an angle.')
          : (ar
            ? '✂️ حدّد إطار البطاقة: اسحب الإطار من المنتصف لنقله، واسحب المقابض من الزوايا أو الحواف لتغيير حجمه — ليملأ البطاقةُ الإطارَ تماماً قبل المسح. إن كانت البطاقة تملأ الصورة أصلاً، تخطَّ القصّ.'
            : '✂️ Frame the card: drag the frame from the middle to move it, drag the corner/edge handles to resize it — the card should fill the frame before scanning. If the card already fills the photo, skip the crop.')}
      </div>

      {err && <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 font-semibold">{err}</div>}

      <div ref={wrapRef} className="w-full flex justify-center">
        <div
          data-testid="crop-image-wrap"
          className="relative select-none touch-none"
          style={{ width: dispW, height: dispH }}
          onPointerMove={onDragMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        >
          <img
            src={imageUrl}
            alt={ar ? 'صورة المستند للقصّ' : 'Document image to crop'}
            onLoad={onImgLoad}
            draggable={false}
            className="absolute inset-0 w-full h-full object-contain rounded-lg border bg-slate-50 dark:bg-slate-800"
          />
          {mode === 'perspective' && corners.length === 4 && natural.w > 0 && (
            <svg
              data-testid="persp-overlay"
              className="absolute inset-0"
              width={dispW}
              height={dispH}
              viewBox={`0 0 ${dispW} ${dispH}`}
            >
              <polygon
                points={corners.map((c) => `${c.x * dispW},${c.y * dispH}`).join(' ')}
                fill="rgba(245,158,11,0.12)"
                stroke="#f59e0b"
                strokeWidth={2}
              />
              {corners.map((c, i) => (
                <g key={i} onPointerDown={startDrag(i)} style={{ cursor: 'grab', touchAction: 'none' }}>
                  <circle
                    data-testid={`persp-corner-${i}`}
                    cx={c.x * dispW}
                    cy={c.y * dispH}
                    r={13}
                    fill="#f59e0b"
                    stroke="#fff"
                    strokeWidth={2}
                  />
                  <text
                    x={c.x * dispW}
                    y={c.y * dispH + 4}
                    textAnchor="middle"
                    fontSize={11}
                    fontWeight={800}
                    fill="#1c1917"
                    pointerEvents="none"
                  >
                    {i + 1}
                  </text>
                </g>
              ))}
            </svg>
          )}
          {mode === 'rect' && rect && natural.w > 0 && (
            <>
              {/* Dim everything outside the frame so the card stands out. */}
              <div className="absolute pointer-events-none" style={{ boxShadow: '0 0 0 9999px rgba(0,0,0,0.55)', left: rect.x * scale, top: rect.y * scale, width: rect.w * scale, height: rect.h * scale }} />
              <div
                data-testid="crop-overlay"
                className="absolute border-2 border-amber-500 cursor-move"
                style={{ left: rect.x * scale, top: rect.y * scale, width: rect.w * scale, height: rect.h * scale }}
                onPointerDown={startDrag('move')}
              >
                {HANDLES.map((h) => (
                  <div
                    key={h.id}
                    data-testid={`crop-handle-${h.id}`}
                    data-handle={h.id}
                    className={`absolute w-4 h-4 rounded-full bg-amber-500 border-2 border-white shadow ${h.pos}`}
                    style={{ cursor: h.cursor, touchAction: 'none' }}
                    onPointerDown={startDrag(h.id)}
                  />
                ))}
              </div>
            </>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        {mode === 'rect' && (
          <label className="flex items-center gap-1.5 cursor-pointer font-semibold">
            <input type="checkbox" checked={lockRatio} onChange={(e) => setLockRatio(e.target.checked)} />
            {ar ? 'قفل نسبة أبعاد البطاقة (1.6:1)' : 'Lock card aspect ratio (1.6:1)'}
          </label>
        )}
        <button
          type="button"
          data-testid="crop-reset"
          onClick={resetRect}
          className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 font-bold flex items-center gap-1 cursor-pointer"
        >
          <RotateCcw className="w-3.5 h-3.5" /> {ar ? 'إعادة تعيين الإطار' : 'Reset frame'}
        </button>
        {out && (
          <span className="text-slate-500 font-semibold">
            {mode === 'perspective'
              ? (ar ? `المسطَّحة: ${out.width}×${out.height} بكسل` : `Flattened: ${out.width}×${out.height}px`)
              : (ar ? `المقصوص: ${out.width}×${out.height} بكسل` : `Cropped: ${out.width}×${out.height}px`)}
          </span>
        )}
      </div>

      <div className="flex flex-wrap gap-2 pt-1">
        <button
          type="button"
          data-testid="crop-apply"
          onClick={applyCrop}
          disabled={(mode === 'rect' && !rect) || (mode === 'perspective' && corners.length !== 4) || cropping}
          className="px-4 py-2 rounded-lg bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
        >
          <Crop className="w-4 h-4" />
          {cropping
            ? (ar ? 'جارٍ القصّ…' : 'Cropping…')
            : mode === 'perspective'
              ? (ar ? 'تسطيح ومسح' : 'Flatten & scan')
              : (ar ? 'قصّ ومسح' : 'Crop & scan')}
        </button>
        <button
          type="button"
          data-testid="crop-skip"
          onClick={onSkip}
          disabled={cropping}
          className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 font-bold flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
        >
          <SkipForward className="w-4 h-4" />
          {ar ? 'تخطي القصّ — مسح الصورة كما هي' : 'Skip crop — scan as-is'}
        </button>
        <button
          type="button"
          onClick={onBack}
          disabled={cropping}
          className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 font-bold disabled:opacity-50 cursor-pointer"
        >
          {ar ? 'رجوع' : 'Back'}
        </button>
      </div>

      <div className="text-[11px] text-slate-500 font-semibold flex items-center gap-1">
        <ScanText className="w-3.5 h-3.5 shrink-0" />
        {mode === 'perspective'
          ? (ar
            ? 'تصحيح المنظور يتم على الخادم — تُرسل الصورة الأصلية مع إحداثيات الزوايا الأربع، وتُحفظ البطاقة المسطَّحة هي نفسها للمراجعة.'
            : 'Perspective correction runs on the server — the original photo is sent with the four corner coordinates, and the flattened card is the one saved for review.')
          : (ar
            ? 'القصّ يتم على جهازك فقط (Canvas) — تُرسل الصورة المقصوصة للخادم وتُحفظ هي نفسها للمراجعة.'
            : 'Cropping happens on your device only (canvas) — the cropped image is sent to the server and is the one saved for review.')}
      </div>
    </div>
  );
};
