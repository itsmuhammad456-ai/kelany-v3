import React, { useEffect, useRef, useState } from 'react';
import { RotateCcw, ScanText, Target } from 'lucide-react';
import type { Lang } from '../types';
import {
  clampZone, moveZone, resizeZone,
  DEFAULT_FRONT_ZONES, DEFAULT_BACK_ZONE,
  type UserZone, type UserZones, type ZoneHandle, type ZoneKind
} from '../lib/ocrUserZones';

/**
 * OcrZoneSelector — manual region selection (zones track, 2026-12-06).
 *
 * The user's idea, as the fallback when the crop itself fails: instead
 * of guessing where the name and the number are, the receptionist DRAWS
 * a box around the NAME and a box around the NATIONAL NUMBER on the
 * photo (front), or around the HUSBAND NAME (back), and the server reads
 * ONLY those regions. All coordinates are relative 0–1, so the boxes
 * survive the display downscale and the server's upscale alike.
 *
 * Deliberately the same interaction as the cropper (drag the box to
 * move it, drag the handles to resize it) — one gesture to learn.
 * No canvas work here at all: the modal sends the ORIGINAL photo +
 * these coordinates; the server crops the regions.
 */

const HANDLES: Array<{ id: ZoneHandle; cursor: string; pos: string }> = [
  { id: 'nw', cursor: 'nwse-resize', pos: '-top-2 -left-2' },
  { id: 'n', cursor: 'ns-resize', pos: '-top-2 left-1/2 -translate-x-1/2' },
  { id: 'ne', cursor: 'nesw-resize', pos: '-top-2 -right-2' },
  { id: 'e', cursor: 'ew-resize', pos: 'top-1/2 -translate-y-1/2 -right-2' },
  { id: 'se', cursor: 'nwse-resize', pos: '-bottom-2 -right-2' },
  { id: 's', cursor: 'ns-resize', pos: '-bottom-2 left-1/2 -translate-x-1/2' },
  { id: 'sw', cursor: 'nesw-resize', pos: '-bottom-2 -left-2' },
  { id: 'w', cursor: 'ew-resize', pos: 'top-1/2 -translate-y-1/2 -left-2' }
];

const ZONE_META: Record<ZoneKind, { labelAr: string; labelEn: string; border: string; bg: string; chip: string }> = {
  name: {
    labelAr: 'الاسم', labelEn: 'Name',
    border: 'border-amber-500', bg: 'bg-amber-500/10', chip: 'bg-amber-500 text-slate-950'
  },
  number: {
    labelAr: 'الرقم القومي', labelEn: 'National number',
    border: 'border-emerald-500', bg: 'bg-emerald-500/10', chip: 'bg-emerald-500 text-white'
  },
  husbandName: {
    labelAr: 'اسم الزوج', labelEn: "Husband's name",
    border: 'border-violet-500', bg: 'bg-violet-500/10', chip: 'bg-violet-500 text-white'
  }
};

export interface OcrZoneSelectorProps {
  /** Object URL of the photo for display. */
  imageUrl: string;
  lang: Lang;
  /** Which boxes to draw: front = name + number, back = husband name. */
  side: 'front' | 'back';
  /** Fired with the drawn zones (relative 0–1) — the caller scans them. */
  onApply: (zones: UserZones) => void;
  /** Back to the pick step. */
  onBack: () => void;
}

export const OcrZoneSelector: React.FC<OcrZoneSelectorProps> = ({ imageUrl, lang, side, onApply, onBack }) => {
  const ar = lang === 'ar';
  const kinds: ZoneKind[] = side === 'back' ? ['husbandName'] : ['name', 'number'];
  const defaults: UserZones = side === 'back'
    ? { husbandName: { ...DEFAULT_BACK_ZONE } }
    : { name: { ...DEFAULT_FRONT_ZONES.name }, number: { ...DEFAULT_FRONT_ZONES.number } };
  const wrapRef = useRef<HTMLDivElement>(null);
  const [natural, setNatural] = useState({ w: 0, h: 0 });
  const [boxW, setBoxW] = useState(560);
  const [zones, setZones] = useState<UserZones>(defaults);
  const [active, setActive] = useState<ZoneKind>(kinds[0]);
  const dragRef = useRef<{
    kind: ZoneKind;
    mode: 'move' | ZoneHandle;
    startX: number;
    startY: number;
    startZone: UserZone;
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
    setNatural({ w: img.naturalWidth, h: img.naturalHeight });
  };

  const scale = natural.w > 0 ? Math.min(boxW / natural.w, 420 / natural.h) : 1;
  const dispW = Math.max(1, Math.round(natural.w * scale));
  const dispH = Math.max(1, Math.round(natural.h * scale));

  const startDrag = (kind: ZoneKind, dragMode: 'move' | ZoneHandle) => (e: React.PointerEvent) => {
    const z = zones[kind];
    if (!z || !natural.w) return;
    e.preventDefault();
    e.stopPropagation();
    setActive(kind);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragRef.current = { kind, mode: dragMode, startX: e.clientX, startY: e.clientY, startZone: z };
  };

  const onDragMove = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag || !natural.w) return;
    const dx = (e.clientX - drag.startX) / dispW;
    const dy = (e.clientY - drag.startY) / dispH;
    const base = drag.startZone;
    setZones((prev) => ({
      ...prev,
      [drag.kind]: clampZone(
        drag.mode === 'move' ? moveZone(base, dx, dy) : resizeZone(base, drag.mode, dx, dy)
      )
    }));
  };

  const endDrag = () => { dragRef.current = null; };

  const resetZones = () => {
    setZones(side === 'back'
      ? { husbandName: { ...DEFAULT_BACK_ZONE } }
      : { name: { ...DEFAULT_FRONT_ZONES.name }, number: { ...DEFAULT_FRONT_ZONES.number } });
  };

  return (
    <div className="space-y-3">
      <div className="p-3 rounded-xl bg-violet-50 dark:bg-violet-950/40 border border-violet-200 text-violet-900 dark:text-violet-200 font-semibold">
        {ar
          ? '🎯 حدّد المناطق بنفسك: اسحب كل مربع فوق القيمة التي يغطيها — مربع الاسم فوق الاسم المطبوع، ومربع الرقم فوق صف الأرقام — ثم اضغط «مسح المناطق المحددة». تُقرأ المنطقتان فقط، ولا شيء غيرهما.'
          : '🎯 Mark the regions yourself: drag each box onto the value it covers — the name box over the printed name, the number box over the digit row — then press “Scan the marked regions”. Only those regions are read, nothing else.'}
      </div>

      {/* Which box is being edited. */}
      <div className="flex flex-wrap gap-2" role="tablist" aria-label={ar ? 'المنطقة' : 'Region'}>
        {kinds.map((k) => {
          const meta = ZONE_META[k];
          return (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={active === k}
              data-testid={`zone-tab-${k}`}
              onClick={() => setActive(k)}
              className={`px-3 py-1.5 rounded-lg border font-bold cursor-pointer ${active === k ? `${meta.chip} border-transparent` : 'border-slate-300 dark:border-slate-700'}`}
            >
              {ar ? meta.labelAr : meta.labelEn}
            </button>
          );
        })}
      </div>

      <div ref={wrapRef} className="w-full flex justify-center">
        <div
          data-testid="zone-image-wrap"
          className="relative select-none touch-none"
          style={{ width: dispW, height: dispH }}
          onPointerMove={onDragMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        >
          <img
            src={imageUrl}
            alt={ar ? 'صورة المستند لتحديد المناطق' : 'Document image for region selection'}
            onLoad={onImgLoad}
            draggable={false}
            className="absolute inset-0 w-full h-full object-contain rounded-lg border bg-slate-50 dark:bg-slate-800"
          />
          {natural.w > 0 && kinds.map((k) => {
            const z = zones[k];
            if (!z) return null;
            const meta = ZONE_META[k];
            const isActive = active === k;
            return (
              <div
                key={k}
                data-testid={`zone-box-${k}`}
                className={`absolute border-2 ${meta.border} ${meta.bg} ${isActive ? '' : 'opacity-70'} cursor-move`}
                style={{
                  left: z.x * dispW,
                  top: z.y * dispH,
                  width: Math.max(2, z.width * dispW),
                  height: Math.max(2, z.height * dispH)
                }}
                onPointerDown={startDrag(k, 'move')}
              >
                <span className={`absolute -top-6 start-0 px-1.5 py-0.5 rounded text-[10px] font-extrabold whitespace-nowrap ${meta.chip}`}>
                  {ar ? meta.labelAr : meta.labelEn}
                </span>
                {isActive && HANDLES.map((h) => (
                  <div
                    key={h.id}
                    data-testid={`zone-handle-${k}-${h.id}`}
                    data-handle={h.id}
                    className={`absolute w-4 h-4 rounded-full ${meta.chip} border-2 border-white shadow ${h.pos}`}
                    style={{ cursor: h.cursor, touchAction: 'none' }}
                    onPointerDown={startDrag(k, h.id)}
                  />
                ))}
              </div>
            );
          })}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          data-testid="zone-reset"
          onClick={resetZones}
          className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 font-bold flex items-center gap-1 cursor-pointer"
        >
          <RotateCcw className="w-3.5 h-3.5" /> {ar ? 'إعادة تعيين المناطق' : 'Reset regions'}
        </button>
        <span className="text-slate-500 font-semibold">
          {ar
            ? 'المربعات افتراضية على مواضع الحقول المعتادة — اسحبها فقط إن كان تخطيط هذه البطاقة مختلفاً.'
            : 'The boxes start on the usual field positions — drag them only when this card’s layout differs.'}
        </span>
      </div>

      <div className="flex flex-wrap gap-2 pt-1">
        <button
          type="button"
          data-testid="zone-apply"
          onClick={() => onApply(zones)}
          className="px-4 py-2 rounded-lg bg-violet-600 text-white font-bold flex items-center gap-1.5 cursor-pointer"
        >
          <Target className="w-4 h-4" />
          {ar ? 'مسح المناطق المحددة' : 'Scan the marked regions'}
        </button>
        <button
          type="button"
          onClick={onBack}
          className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 font-bold cursor-pointer"
        >
          {ar ? 'رجوع' : 'Back'}
        </button>
      </div>

      <div className="text-[11px] text-slate-500 font-semibold flex items-center gap-1">
        <ScanText className="w-3.5 h-3.5 shrink-0" />
        {ar
          ? 'تُرسل الصورة الأصلية مع إحداثيات المربعات فقط — لا قصّ على جهازك، والخادم يقرأ المنطقتين المحددتين فقط.'
          : 'The original photo is sent with the box coordinates only — no cropping on your device; the server reads just the two marked regions.'}
      </div>
    </div>
  );
};

/**
 * ZoneOverlayPreview — the review step's photo with the used zones drawn
 * over it, so the reviewer sees exactly which regions were read. The
 * image is `object-contain`, so the displayed photo is letterboxed
 * inside the <img> element: the overlay math measures the displayed
 * rect (natural size + element box) and positions the boxes inside it.
 */
export const ZoneOverlayPreview: React.FC<{ imageUrl: string; zones: UserZones; lang: Lang }> = ({ imageUrl, zones, lang }) => {
  const ar = lang === 'ar';
  const imgRef = useRef<HTMLImageElement>(null);
  const [rect, setRect] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [natural, setNatural] = useState({ w: 0, h: 0 });

  const measure = () => {
    const img = imgRef.current;
    if (!img || !img.naturalWidth) return;
    const el = img.getBoundingClientRect();
    const scale = Math.min(el.width / img.naturalWidth, el.height / img.naturalHeight);
    const w = img.naturalWidth * scale;
    const h = img.naturalHeight * scale;
    setRect({ x: (el.width - w) / 2, y: (el.height - h) / 2, w, h });
    setNatural({ w: img.naturalWidth, h: img.naturalHeight });
  };

  useEffect(() => {
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const kinds = (['name', 'number', 'husbandName'] as const).filter((k) => zones[k] !== undefined);
  return (
    <div className="relative">
      <img
        ref={imgRef}
        src={imageUrl}
        alt={ar ? 'صورة المستند مع المناطق المستخدمة' : 'Document photo with the used regions'}
        onLoad={measure}
        className="w-full max-h-56 object-contain rounded-lg border bg-slate-50 dark:bg-slate-800"
      />
      {rect && natural.w > 0 && kinds.map((k) => {
        const z = zones[k]!;
        const meta = ZONE_META[k];
        return (
          <div
            key={k}
            data-testid={`zone-used-${k}`}
            className={`absolute border-2 ${meta.border} pointer-events-none`}
            style={{
              left: `calc(${rect.x}px + ${z.x * rect.w}px)`,
              top: `calc(${rect.y}px + ${z.y * rect.h}px)`,
              width: Math.max(2, z.width * rect.w),
              height: Math.max(2, z.height * rect.h)
            }}
          >
            <span className={`absolute -top-5 start-0 px-1 py-0.5 rounded text-[10px] font-extrabold whitespace-nowrap ${meta.chip}`}>
              {ar ? meta.labelAr : meta.labelEn}
            </span>
          </div>
        );
      })}
    </div>
  );
};
