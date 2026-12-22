import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Settings2, Printer, AlertTriangle, ImageOff } from 'lucide-react';
import { PrintModal } from './PrintModal';
import { apiFetch, apiUrl, getStoredToken } from '../lib/api';
import type { HotelProperty, Lang } from '../types';
import { errMessage } from '../lib/errors';

/**
 * Stay guest documents — print sheet "طباعة وثائق النزلاء" (V2 parity,
 * improved).
 *
 * V2 behaviour kept: per-stay document, guests in numbered sections,
 * stay dates on top, front + back images side by side, "غير مسجل" +
 * dashed "لا توجد وثيقة محفوظة" frame for a guest with no saved
 * document, per-field print toggles with the same V2 defaults, A4,
 * responsive layout.
 *
 * Improvements over V2: data comes from the SAVED live record (never
 * an OCR draft), the stay is attached automatically (room + dates +
 * reference), the spouse name comes from the guest record, signature
 * lines (guest + receptionist/stamp) close the sheet, the hotel header
 * comes from settings, and images are PII-gated exactly like the OCR
 * documents list (ocr.view_pii) — a guest with a document whose image
 * the viewer may not see gets an explicit "image not available"
 * notice, never a false "no document" frame.
 *
 * Two modes: bookingId (per-stay, all guests — the primary V2 flow)
 * and guestId (single-guest reprint, from the guest panel or the OCR
 * done step).
 */

export interface StayDocGuest {
  id: number; guest_code: string; full_name: string; full_name_ar: string;
  document_type: string | null; id_number: string | null; nationality: string | null;
  date_of_birth: string | null; gender: string | null; phone: string | null;
  email: string | null; address: string | null; vip_level: number | null;
  spouse_full_name: string | null; is_primary: number;
  hasFrontDoc: boolean; hasBackDoc: boolean;
  frontImageUrl: string | null; backImageUrl: string | null;
}

export interface StayDocStay {
  id: number; stay_number: string; room_id: number; room_number: string;
  check_in_date: string; check_out_date: string; status: string;
  booking_number?: string;
  guests: StayDocGuest[];
}

export interface StayDocumentsData {
  booking?: { id: number; booking_number: string; status: string; notes: string };
  guest?: { id: number; guest_code: string; full_name: string; full_name_ar: string };
  stays: StayDocStay[];
  canViewPii: boolean;
}

export interface StayDocumentsModalProps {
  open: boolean;
  onClose: () => void;
  lang: Lang;
  /** Hotel property for the print header; when omitted it is loaded via /api/auth/me. */
  property?: HotelProperty | null;
  bookingId?: number | null;
  guestId?: number | null;
}

interface PrintSettings {
  stayDates: boolean; guestName: boolean; docType: boolean; docNumber: boolean;
  front: boolean; back: boolean;
  room: boolean; stayRef: boolean; phone: boolean; nationality: boolean; spouse: boolean; notes: boolean;
  highContrast: boolean;
}

/** V2 defaults: the six fields above ON, the rest OFF. */
const DEFAULT_SETTINGS: PrintSettings = {
  stayDates: true, guestName: true, docType: true, docNumber: true, front: true, back: true,
  room: false, stayRef: false, phone: false, nationality: false, spouse: false, notes: false,
  highContrast: false,
};

function docTypeLabel(t: string | null, ar: boolean): string {
  if (t === 'NATIONAL_ID') return ar ? 'بطاقة شخصية' : 'National ID';
  if (t === 'PASSPORT') return ar ? 'جواز سفر' : 'Passport';
  if (t === 'OTHER') return ar ? 'وثيقة أخرى' : 'Other document';
  return t || (ar ? 'غير مسجل' : 'Not registered');
}

/**
 * One document face. Images are PII: they are fetched with the Bearer
 * token (never a ?token= URL) and shown as a blob URL, exactly like
 * OcrPage. When the viewer may not see the image (no ocr.view_pii)
 * the slot says so explicitly instead of pretending no document
 * exists; when no document was ever saved the dashed V2 frame shows.
 */
const DocFace: React.FC<{
  url: string | null;
  hasDoc: boolean;
  label: string;
  ar: boolean;
  onSettled?: () => void;
}> = ({ url, hasDoc, label, ar, onSettled }) => {
  const [src, setSrc] = useState<string | null>(null);
  const [state, setState] = useState<'loading' | 'ok' | 'error'>('loading');
  const settledRef = useRef(false);

  useEffect(() => {
    settledRef.current = false;
    setSrc(null);
    if (!hasDoc || !url) return undefined;
    let cancelled = false;
    let objectUrl: string | null = null;
    setState('loading');
    const token = getStoredToken();
    fetch(apiUrl(url), { headers: token ? { Authorization: `Bearer ${token}` } : {} })
      .then((r) => {
        if (!r.ok) throw new Error('image load failed');
        return r.blob();
      })
      .then((b) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(b);
        setSrc(objectUrl);
        setState('ok');
        if (!settledRef.current) { settledRef.current = true; onSettled?.(); }
      })
      .catch(() => {
        if (cancelled) return;
        setState('error');
        if (!settledRef.current) { settledRef.current = true; onSettled?.(); }
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, hasDoc]);

  return (
    <div className="rounded-xl border border-slate-300 dark:border-slate-700 overflow-hidden">
      <div className="px-2 py-1 bg-slate-100 dark:bg-slate-800 text-[11px] font-bold text-slate-600 dark:text-slate-300 text-center">{label}</div>
      {!hasDoc ? (
        <div className="m-2 rounded-lg border-2 border-dashed border-slate-300 dark:border-slate-600 px-2 py-6 text-center text-[11px] font-bold text-slate-400">
          {ar ? 'لا توجد وثيقة محفوظة' : 'No saved document'}
        </div>
      ) : !url ? (
        <div className="m-2 rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/30 px-2 py-6 text-center text-[11px] font-bold text-amber-700 dark:text-amber-300">
          <ImageOff className="w-4 h-4 mx-auto mb-1" />
          {ar ? 'وثيقة محفوظة — عرض الصورة يتطلب صلاحية عرض صور البطاقات' : 'Document saved — viewing the image requires the ID-image permission'}
        </div>
      ) : state === 'ok' && src ? (
        <img src={src} alt={label} className="w-full h-auto block bg-white" />
      ) : state === 'error' ? (
        <div className="m-2 rounded-lg border border-rose-300 dark:border-rose-700 bg-rose-50 dark:bg-rose-900/30 px-2 py-6 text-center text-[11px] font-bold text-rose-600 dark:text-rose-300">
          {ar ? 'تعذّر تحميل الصورة' : 'Could not load the image'}
        </div>
      ) : (
        <div className="m-2 px-2 py-6 text-center text-[11px] font-semibold text-slate-400">
          {ar ? 'جارٍ تحميل الصورة…' : 'Loading image…'}
        </div>
      )}
    </div>
  );
};

/** One numbered guest section of the sheet (shared by both modes). */
const GuestDocSection: React.FC<{
  guest: StayDocGuest;
  index: number;
  settings: PrintSettings;
  ar: boolean;
  onImageSettled: () => void;
}> = ({ guest, index, settings, ar, onImageSettled }) => {
  const name = guest.full_name_ar || guest.full_name;
  const showImages = settings.front || settings.back;
  return (
    <div className="rounded-xl border border-slate-300 dark:border-slate-700 p-3 space-y-2 break-inside-avoid">
      {settings.guestName && (
        <div className="font-extrabold text-sm">
          {ar ? `النزيل ${index}: ` : `Guest ${index}: `}{name}
          <span className="text-xs font-semibold text-slate-500"> • {guest.guest_code}</span>
        </div>
      )}
      <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-xs">
        {settings.docType && (
          <span><strong>{ar ? 'نوع الوثيقة: ' : 'Document type: '}</strong>{docTypeLabel(guest.document_type, ar)}</span>
        )}
        {settings.docNumber && (
          <span><strong>{ar ? 'رقم الوثيقة: ' : 'Document number: '}</strong><span dir="ltr" className="font-mono">{guest.id_number || (ar ? 'غير مسجل' : 'Not registered')}</span></span>
        )}
        {settings.phone && guest.phone && (
          <span><strong>{ar ? 'الهاتف: ' : 'Phone: '}</strong><span dir="ltr">{guest.phone}</span></span>
        )}
        {settings.nationality && guest.nationality && (
          <span><strong>{ar ? 'الجنسية: ' : 'Nationality: '}</strong>{guest.nationality}</span>
        )}
        {settings.spouse && guest.spouse_full_name && (
          <span><strong>{ar ? 'اسم الزوج/الزوجة: ' : 'Spouse: '}</strong>{guest.spouse_full_name}</span>
        )}
      </div>
      {showImages && (
        <div className={`grid gap-3 ${settings.front && settings.back ? 'grid-cols-2 max-sm:grid-cols-1' : 'grid-cols-1'}`}>
          {settings.front && (
            <DocFace url={guest.frontImageUrl} hasDoc={guest.hasFrontDoc} label={ar ? 'الوجه الأمامي' : 'Front face'} ar={ar} onSettled={onImageSettled} />
          )}
          {settings.back && (
            <DocFace url={guest.backImageUrl} hasDoc={guest.hasBackDoc} label={ar ? 'الوجه الخلفي' : 'Back face'} ar={ar} onSettled={onImageSettled} />
          )}
        </div>
      )}
    </div>
  );
};

const SETTING_ROWS: Array<{ key: keyof Omit<PrintSettings, 'highContrast'>; labelAr: string; labelEn: string; def: boolean }> = [
  { key: 'stayDates', labelAr: 'تاريخ الإقامة', labelEn: 'Stay dates', def: true },
  { key: 'guestName', labelAr: 'اسم النزيل', labelEn: 'Guest name', def: true },
  { key: 'docType', labelAr: 'نوع الوثيقة', labelEn: 'Document type', def: true },
  { key: 'docNumber', labelAr: 'رقم الوثيقة', labelEn: 'Document number', def: true },
  { key: 'front', labelAr: 'الوجه الأمامي', labelEn: 'Front face', def: true },
  { key: 'back', labelAr: 'الوجه الخلفي', labelEn: 'Back face', def: true },
  { key: 'room', labelAr: 'اسم/رقم الغرفة', labelEn: 'Room name/number', def: false },
  { key: 'stayRef', labelAr: 'مرجع الإقامة', labelEn: 'Stay reference', def: false },
  { key: 'phone', labelAr: 'رقم الهاتف', labelEn: 'Phone number', def: false },
  { key: 'nationality', labelAr: 'الجنسية', labelEn: 'Nationality', def: false },
  { key: 'spouse', labelAr: 'اسم الزوج/الزوجة', labelEn: 'Spouse name', def: false },
  { key: 'notes', labelAr: 'الملاحظات', labelEn: 'Notes', def: false },
];

export const StayDocumentsModal: React.FC<StayDocumentsModalProps> = ({ open, onClose, lang, property: propertyProp, bookingId, guestId }) => {
  const ar = lang === 'ar';
  const [property, setProperty] = useState<HotelProperty | null>(propertyProp ?? null);
  const [data, setData] = useState<StayDocumentsData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [settings, setSettings] = useState<PrintSettings>(DEFAULT_SETTINGS);
  const [showSettings, setShowSettings] = useState(false);
  const [settledImages, setSettledImages] = useState(0);

  const totalImages = useMemo(
    () => (data?.stays || []).flatMap((s) => s.guests).reduce((n, g) => n + (g.frontImageUrl ? 1 : 0) + (g.backImageUrl ? 1 : 0), 0),
    [data]
  );
  const imagesReady = settledImages >= totalImages;

  useEffect(() => { setSettledImages(0); }, [data]);

  // Property for the print header: passed in from ReservationsPage,
  // otherwise loaded here (GuestsPage / OcrScanModal don't receive it).
  useEffect(() => {
    if (!open) return;
    if (propertyProp) { setProperty(propertyProp); return; }
    let cancelled = false;
    apiFetch<{ property: HotelProperty }>('/api/auth/me')
      .then((r) => { if (!cancelled) setProperty(r.property ?? null); })
      .catch(() => { /* header falls back to the default name */ });
    return () => { cancelled = true; };
  }, [open, propertyProp]);

  useEffect(() => {
    if (!open) return;
    setData(null);
    setError('');
    setLoading(true);
    const url = bookingId
      ? `/api/reservations/bookings/${bookingId}/stay-documents`
      : guestId
      ? `/api/guests/${guestId}/stay-documents`
      : null;
    if (!url) { setLoading(false); return; }
    let cancelled = false;
    apiFetch<StayDocumentsData>(url)
      .then((d) => { if (!cancelled) setData(d); })
      .catch((e: Error) => { if (!cancelled) setError(errMessage(e)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open, bookingId, guestId]);

  if (!open) return null;

  const title = data?.booking
    ? (ar ? `طباعة وثائق النزلاء — ${data.booking.booking_number}` : `Print guest documents — ${data.booking.booking_number}`)
    : data?.guest
    ? (ar ? `طباعة وثيقة النزيل — ${data.guest.full_name_ar || data.guest.full_name}` : `Print guest document — ${data.guest.full_name}`)
    : (ar ? 'طباعة وثائق النزلاء' : 'Print guest documents');

  const hc = settings.highContrast;
  const ink = hc ? 'text-black' : 'text-slate-900';
  const line = hc ? 'border-black' : 'border-slate-300';
  const muted = hc ? 'text-black' : 'text-slate-500';

  const onImageSettled = () => setSettledImages((c) => c + 1);

  return (
    <PrintModal open={true} onClose={onClose} title={title} lang={lang} property={property}>
      <div dir="rtl" className={ink}>
        {/* Print settings (screen only — never printed). V2 parity:
            the same toggles with the same defaults, plus A4 note and
            high-contrast mode. */}
        <div className="no-print mb-3">
          <button
            onClick={() => setShowSettings((v) => !v)}
            className="px-3 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-xs font-bold flex items-center gap-1.5 hover:bg-slate-200 dark:hover:bg-slate-700 cursor-pointer"
          >
            <Settings2 className="w-3.5 h-3.5" />
            {ar ? 'إعدادات الطباعة' : 'Print settings'}
          </button>
          {showSettings && (
            <div className="mt-2 rounded-xl border border-slate-200 dark:border-slate-700 p-3 space-y-2 bg-slate-50 dark:bg-slate-800/50">
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-3 gap-y-1.5 text-xs">
                {SETTING_ROWS.map((row) => (
                  <label key={row.key} className="flex items-center gap-1.5 font-semibold cursor-pointer">
                    <input
                      type="checkbox"
                      checked={settings[row.key]}
                      onChange={(e) => setSettings((s) => ({ ...s, [row.key]: e.target.checked }))}
                      className="accent-slate-900"
                    />
                    {ar ? row.labelAr : row.labelEn}
                    <span className="text-slate-400 font-normal">{row.def ? (ar ? '(افتراضي)' : '(default)') : ''}</span>
                  </label>
                ))}
              </div>
              <label className="flex items-center gap-1.5 text-xs font-semibold cursor-pointer">
                <input
                  type="checkbox"
                  checked={settings.highContrast}
                  onChange={(e) => setSettings((s) => ({ ...s, highContrast: e.target.checked }))}
                  className="accent-slate-900"
                />
                {ar ? 'وضع التباين العالي' : 'High contrast mode'}
              </label>
              <div className="flex items-center gap-2 text-[11px] text-slate-500">
                <Printer className="w-3.5 h-3.5" />
                {ar ? 'حجم الورق: A4 • التخطيط متجاوب — الصور جنبًا إلى جنب وتتراص على الشاشات الضيقة' : 'Paper size: A4 • Responsive layout — images side by side, stacked on narrow screens'}
                <button
                  onClick={() => setSettings(DEFAULT_SETTINGS)}
                  className="ms-auto px-2 py-0.5 rounded bg-slate-200 dark:bg-slate-700 font-bold hover:bg-slate-300 dark:hover:bg-slate-600 cursor-pointer"
                >
                  {ar ? 'إعادة تعيين' : 'Reset'}
                </button>
              </div>
            </div>
          )}
          {!imagesReady && totalImages > 0 && (
            <div className="mt-2 flex items-center gap-1.5 text-[11px] font-bold text-amber-600 dark:text-amber-400">
              <AlertTriangle className="w-3.5 h-3.5" />
              {ar ? `جارٍ تحميل صور الوثائق (${settledImages}/${totalImages}) — تأكد من ظهورها قبل الطباعة` : `Loading document images (${settledImages}/${totalImages}) — make sure they appear before printing`}
            </div>
          )}
        </div>

        {loading && (
          <div className="py-10 text-center text-sm font-semibold text-slate-500">{ar ? 'جارٍ تحميل الوثائق…' : 'Loading documents…'}</div>
        )}
        {error && (
          <div className="py-6 text-center text-sm font-bold text-rose-600">{error}</div>
        )}

        {data && data.stays.length === 0 && (
          <div className="py-10 text-center text-sm font-semibold text-slate-500">
            {ar ? 'لا توجد إقامات لعرض وثائقها' : 'No stays to show documents for'}
          </div>
        )}

        {data && data.stays.map((stay) => (
          <div key={stay.id} className="space-y-3 mb-5 last:mb-0">
            {/* Stay header — V2: stay dates on top, then a divider. */}
            <div className={`pb-2 border-b-2 ${line}`}>
              {settings.stayDates && (
                <div className="font-extrabold text-sm">
                  {ar ? 'تاريخ الإقامة: ' : 'Stay dates: '}
                  <span dir="ltr">{stay.check_in_date} ← {stay.check_out_date}</span>
                </div>
              )}
              <div className={`flex flex-wrap gap-x-4 gap-y-0.5 text-xs ${muted}`}>
                {settings.room && <span><strong>{ar ? 'الغرفة: ' : 'Room: '}</strong>#{stay.room_number}</span>}
                {settings.stayRef && <span><strong>{ar ? 'مرجع الإقامة: ' : 'Stay reference: '}</strong><span dir="ltr" className="font-mono">{stay.stay_number}</span></span>}
                {settings.stayRef && stay.booking_number && <span><strong>{ar ? 'الحجز: ' : 'Booking: '}</strong><span dir="ltr" className="font-mono">{stay.booking_number}</span></span>}
                {settings.notes && data.booking?.notes && <span><strong>{ar ? 'ملاحظات: ' : 'Notes: '}</strong>{data.booking.notes}</span>}
              </div>
            </div>

            {stay.guests.length === 0 ? (
              <div className="py-4 text-center text-xs font-semibold text-slate-400">
                {ar ? 'لا يوجد نزلاء في هذه الإقامة' : 'No guests on this stay'}
              </div>
            ) : (
              stay.guests.map((g, i) => (
                <GuestDocSection key={g.id} guest={g} index={i + 1} settings={settings} ar={ar} onImageSettled={onImageSettled} />
              ))
            )}
          </div>
        ))}

        {/* Guest signature lines (improvement over V2 — the sheet is a
            registration form, so the guest signs it). */}
        {data && data.stays.length > 0 && (
          <div className={`mt-6 pt-4 border-t ${line} flex items-end justify-between gap-6 text-xs`}>
            <div className="flex-1">
              <div className="font-bold mb-6">{ar ? 'توقيع النزيل:' : 'Guest signature:'}</div>
              <div className={`border-t ${line} pt-1 ${muted}`}>{new Date().toLocaleDateString()}</div>
            </div>
            <div className="flex-1">
              <div className="font-bold mb-6">{ar ? 'توقيع موظف الاستقبال / الختم:' : 'Receptionist signature / Stamp:'}</div>
              <div className={`border-t ${line} pt-1 ${muted}`}>{new Date().toLocaleDateString()}</div>
            </div>
          </div>
        )}
      </div>
    </PrintModal>
  );
};
