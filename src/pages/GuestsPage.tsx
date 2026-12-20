import React, { useEffect, useRef, useState } from 'react';
import { Users, Plus, GitMerge, MessageSquarePlus, ScanText, Printer, FileWarning, FileCheck } from 'lucide-react';
import type { Lang, RouteKey, UserSession } from '../types';
import { apiFetch, apiUrl, getStoredToken, ApiError } from '../lib/api';
import { Pagination, paginate, usePagination, useViewportPerPage } from '../components/Pagination';
import { OcrScanModal, type OcrConfirmedGuest } from '../components/OcrScanModal';
import { StayDocumentsModal } from '../components/StayDocumentsModal';
import { OcrImageLightbox } from '../components/OcrImageLightbox';

/**
 * GuestDocThumb — inline thumbnail of a saved card image in the guest
 * documents section. Fetches the stored image once (Bearer token, never
 * a ?token= URL) and renders it as an <img>; clicking it enlarges it in
 * the centered popup. If the stored file is missing the thumbnail stays
 * a small placeholder instead of a broken image. The thumb owns its
 * object URL and revokes it when the detail panel unmounts — the detail
 * cannot close while the popup is open (the popup backdrop covers it),
 * so the URL stays valid while the popup shows it.
 */
const GuestDocThumb: React.FC<{ docId: number; label: string; onEnlarge: (url: string, label: string) => void }> = ({ docId, label, onEnlarge }) => {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    const token = getStoredToken();
    fetch(apiUrl(`/api/ocr/image/${docId}`), { headers: token ? { Authorization: `Bearer ${token}` } : {} })
      .then((r) => { if (!r.ok) throw new Error('load failed'); return r.blob(); })
      .then((b) => { if (cancelled) return; objectUrl = URL.createObjectURL(b); setUrl(objectUrl); })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [docId]);
  if (failed) return <span className="w-20 h-14 rounded border border-slate-200 dark:border-slate-700 flex items-center justify-center text-[10px] text-slate-400 font-bold shrink-0">لا توجد صورة</span>;
  if (!url) return <span className="w-20 h-14 rounded border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 animate-pulse shrink-0" />;
  return <img src={url} alt={label} title="اضغط للتكبير" onClick={() => onEnlarge(url, label)} className="w-20 h-14 object-cover rounded border border-slate-200 dark:border-slate-700 cursor-pointer shrink-0" />;
};
import {
  computeGuestDocStatus,
  GUEST_DOC_STATUS_META,
  matchesDocStatusFilter,
  type GuestDocStatus,
  type GuestDocStatusFilter,
} from '../lib/guestDocStatus';

interface GuestRow {
  id: number;
  guest_code: string;
  full_name: string;
  full_name_ar: string;
  document_type: string;
  id_number: string;
  nationality: string;
  phone: string;
  email: string;
  vip_level: string;
  /** Guest flags (migration 049): VIP reason + blacklist, from GET /api/guests (g.*). */
  vip_reason?: string;
  /** Batch B (migration 055): marital status from the card back —
   * shown in the guest file, never required («اظهر بس مش مطلوبه»). */
  marital_status?: string;
  spouse_full_name?: string;
  is_blacklisted?: number;
  blacklist_reason?: string;
  total_stays: number;
  /** Program item 16 (GAP §16): quick fields from GET /api/guests
      (list and detail) — last visit is NULL for a guest with no stays. */
  last_visit: string | null;
  created_by_name: string | null;
  /** Program item 11 (GAP §11): identity-document status from GET /api/guests. */
  doc_status?: GuestDocStatus;
}

/** One pending OCR draft (GET /api/guests/pending-documents). */
interface PendingDocRow {
  id: number;
  document_type: string;
  overall_confidence: number;
  status: string;
  created_at: string;
  guest_id: number | null;
  guest_name: string | null;
  scanned_by_name: string;
}

/* Audit fix (2026-12-20): Arabic labels — no raw English enum values
 * in front of reception. */
const STAY_STATUS_AR: Record<string, string> = {
  CONFIRMED: 'مؤكد', TENTATIVE: 'قيد الانتظار', CHECKED_IN: 'مقيم حاليًا',
  CHECKED_OUT: 'غادر', CANCELLED: 'ملغي', NO_SHOW: 'لم يحضر', IN_HOUSE: 'مقيم حاليًا'
};
const DOC_TYPE_AR: Record<string, string> = {
  NATIONAL_ID: 'بطاقة قومية', PASSPORT: 'جواز سفر', OTHER: 'مستند آخر'
};
const DOC_STATUS_AR: Record<string, string> = {
  PENDING_REVIEW: 'بانتظار المراجعة', APPROVED: 'معتمد', REJECTED: 'مرفوض'
};
const NOTE_TYPE_AR: Record<string, string> = {
  NOTE: 'ملاحظة', PREFERENCE: 'تفضيل', COMPLAINT: 'شكوى', REQUEST: 'طلب'
};
/** '2026-12-20' / '2026-12-20 14:30:00' → '20/12/2026' (+ time). */
function fmtDate(v: string | null | undefined): string {
  if (!v) return '—';
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}:\d{2}))?/);
  if (!m) return String(v);
  return `${m[3]}/${m[2]}/${m[1]}${m[4] ? ` ${m[4]}` : ''}`;
}

/**
 * Guest flags editor (migration 049) — manager only. The parent gates
 * rendering on `approvals.view`; the server enforces it again on
 * PATCH /api/guests/:id/flags. Keyed by guest id so it remounts with
 * fresh values per guest. Blacklisting requires a reason (server 400
 * otherwise); un-blacklisting clears the reason.
 */
const GuestFlagsForm: React.FC<{ guest: GuestRow; lang: Lang; onSaved: () => void }> = ({ guest, lang, onSaved }) => {
  const [vipLevel, setVipLevel] = useState(guest.vip_level || 'STANDARD');
  const [vipReason, setVipReason] = useState(guest.vip_reason || '');
  const [blacklisted, setBlacklisted] = useState(Boolean(guest.is_blacklisted));
  const [blacklistReason, setBlacklistReason] = useState(guest.blacklist_reason || '');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const ar = lang === 'ar';
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    if (blacklisted && !blacklistReason.trim()) {
      setErr(ar ? 'سبب القائمة السوداء مطلوب' : 'Blacklist reason is required');
      return;
    }
    setSaving(true);
    try {
      await apiFetch(`/api/guests/${guest.id}/flags`, { method: 'PATCH', body: JSON.stringify({ vipLevel, vipReason, isBlacklisted: blacklisted, blacklistReason }) });
      onSaved();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <form onSubmit={save} className="p-3 rounded-xl border border-slate-200 dark:border-slate-700 space-y-2">
      <div className="font-extrabold">{ar ? 'علامات النزيل — مدير فقط' : 'Guest flags — manager only'}</div>
      <div className="flex flex-wrap gap-2 items-center">
        <label className="font-bold">{ar ? 'المستوى:' : 'Level:'}</label>
        <select value={vipLevel} onChange={(e) => setVipLevel(e.target.value)} className="px-2 py-1 rounded border bg-white dark:bg-slate-800">
          <option value="STANDARD">{ar ? 'عادي' : 'Standard'}</option>
          <option value="GOLD">{ar ? 'ذهبي' : 'Gold'}</option>
          <option value="VIP">VIP</option>
        </select>
        <input type="text" value={vipReason} onChange={(e) => setVipReason(e.target.value)} placeholder={ar ? 'سبب الـ VIP (اختياري)' : 'VIP reason (optional)'} className="flex-1 min-w-[140px] px-2 py-1 rounded border bg-white dark:bg-slate-800" />
      </div>
      <label className="flex items-center gap-2 font-bold cursor-pointer">
        <input type="checkbox" checked={blacklisted} onChange={(e) => setBlacklisted(e.target.checked)} className="w-4 h-4 accent-red-600" />
        {ar ? 'في القائمة السوداء' : 'Blacklisted'}
      </label>
      {blacklisted && (
        <input type="text" value={blacklistReason} onChange={(e) => setBlacklistReason(e.target.value)} placeholder={ar ? 'سبب القائمة السوداء (إلزامي)' : 'Blacklist reason (required)'} className="w-full px-2 py-1 rounded border bg-white dark:bg-slate-800" />
      )}
      {err && <div className="text-rose-600 font-bold">{err}</div>}
      <button disabled={saving} className="px-3 py-1.5 rounded bg-slate-900 text-white font-bold disabled:opacity-50 cursor-pointer">{saving ? '…' : ar ? 'حفظ العلامات' : 'Save flags'}</button>
    </form>
  );
};

interface MergePreview {
  source: { guest_code: string; full_name_ar: string; full_name: string; is_blacklisted: boolean };
  target: { guest_code: string; full_name_ar: string; full_name: string; is_blacklisted: boolean };
  moves: Array<{ key: string; labelAr: string; count: number; amount: number | null }>;
  stayGuests: { count: number; duplicates: number };
  credit: { combinedBalance: number; source: { balance: number; currency: string }; target: { balance: number } };
  blacklist: { source: boolean; target: boolean; result: boolean; resultReason: string; warningAr: string | null };
  vip: { source: string; target: string; result: string };
  conflicts: Array<{ field: string; labelAr: string; source: string; target: string; resolutionAr: string }>;
  fills: Array<{ field: string; labelAr: string }>;
  warningsAr: string[];
}

export const GuestsPage: React.FC<{ lang: Lang; user: UserSession; refreshSignal: number; focusGuestId?: number | null; onClearFocusGuest?: () => void; initialAction?: string | null; onActionConsumed?: () => void; onNavigate?: (route: RouteKey, action?: string) => void }> = ({ lang, user, refreshSignal, focusGuestId, onClearFocusGuest, initialAction, onActionConsumed, onNavigate }) => {
  const [guests, setGuests] = useState<GuestRow[]>([]);
  const [q, setQ] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const loadSeq = useRef(0);
  const qRef = useRef('');
  /** Duplicate-guest response from the server (existingGuest) — shown
   * with an «افتح الملف الموجود» button instead of a dead error. */
  const [dupGuest, setDupGuest] = useState<{ id: number; guest_code?: string; full_name_ar?: string; full_name?: string } | null>(null);
  const canManageGuests = user.permissions.includes('guests.manage');
  // Program item 11 (GAP §11): "من بلا وثيقة؟" — filter the directory by
  // identity-document status (client-side; the status rides on each row).
  const [docFilter, setDocFilter] = useState<GuestDocStatusFilter>('ALL');
  const visibleGuests = guests.filter((g) => matchesDocStatusFilter(g.doc_status, docFilter));
  // No scrolling: 10 guests per page, numbered pages.
  const guestsPerPage = useViewportPerPage(10, 8, 6);
  const guestsPager = usePagination(visibleGuests.length, guestsPerPage, `${q}|${docFilter}`);
  const pageGuests = paginate(visibleGuests, guestsPager.page, guestsPerPage);
  // Program item 11 (GAP §11): pending OCR drafts ("مسودات معلقة") —
  // scans awaiting review/approval. `pendingTotal` is the counter; the
  // list opens in a popup modal from the counter button.
  const [pendingTotal, setPendingTotal] = useState(0);
  const [pendingDocs, setPendingDocs] = useState<PendingDocRow[]>([]);
  const [draftsOpen, setDraftsOpen] = useState(false);
  const canReviewDocs = user.permissions.includes('ocr.scan');
  const [selected, setSelected] = useState<{ guest: GuestRow; stays: Array<{ id: number; booking_number: string; room_number: string; check_in_date: string; check_out_date: string; status: string }>; notes: Array<{ id: number; note_type: string; title: string; details: string; created_at: string }>; payments: Array<{ id: number; payment_number: string; amount: number; status: string }> } | null>(null);
  // Crop-first (2026-12-05): the guest's saved (cropped) OCR documents,
  // fetched from /api/ocr/documents?guestId= when the detail opens.
  const [guestDocs, setGuestDocs] = useState<Array<{ id: number; document_type: string; status: string; created_at: string; image_url: string | null }>>([]);
  const canViewPii = user.permissions.includes('ocr.view_pii');

  const [fullNameAr, setFullNameAr] = useState('');
  const [fullName, setFullName] = useState('');
  const [idNumber, setIdNumber] = useState('');
  const [nationality, setNationality] = useState('Egyptian');
  const [phone, setPhone] = useState('');
  const [noteTitle, setNoteTitle] = useState('');
  const [noteType, setNoteType] = useState('NOTE');

  const [mergeSrc, setMergeSrc] = useState('');
  const [mergeTgt, setMergeTgt] = useState('');
  const [mergeReason, setMergeReason] = useState('');
  // Batch A merge safety: preview popup first (exactly what moves,
  // credit balances, blacklist outcome, conflicts), explicit confirm
  // checkbox, only then the merge executes.
  const [mergePreview, setMergePreview] = useState<MergePreview | null>(null);
  const [mergeConfirmed, setMergeConfirmed] = useState(false);
  const [mergeBusy, setMergeBusy] = useState(false);
  const [msg, setMsg] = useState('');
  // Track 4 OCR (WP-6): scan an ID/passport into a guest profile.
  const [ocrOpen, setOcrOpen] = useState(false);
  const [ocrGuestId, setOcrGuestId] = useState<number | null>(null);
  const canScanId = user.permissions.includes('ocr.scan');
  // Stay documents print ("طباعة وثيقة النزيل") — single-guest reprint.
  const [docsGuestId, setDocsGuestId] = useState<number | null>(null);
  /** Stored card image popup: the thumbnail owns the object URL, the popup only displays it. */
  const [docLightbox, setDocLightbox] = useState<{ url: string; label: string } | null>(null);

  const handleOcrLinked = (g: OcrConfirmedGuest) => {
    load();
    loadPending();
    if (g.guestId) openDetail(g.guestId);
  };

  const canMerge = user.permissions.includes('guests.merge');
  /** Guest flags (migration 049) are manager-only — same gate as the
      server-side PATCH /api/guests/:id/flags. */
  const canSetFlags = user.permissions.includes('approvals.view');

  const load = async (query?: string) => {
    const term = query ?? qRef.current;
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const res = await apiFetch<{ guests: GuestRow[] }>(`/api/guests?q=${encodeURIComponent(term)}`);
      if (loadSeq.current !== seq) return; // stale response — a newer search owns the list
      setGuests(res.guests || []);
      setLoadError('');
    } catch {
      if (loadSeq.current !== seq) return;
      setLoadError(lang === 'ar' ? 'تعذّر تحميل قائمة النزلاء — تحقق من الاتصال وحاول مرة أخرى.' : 'Could not load the guest list — check the connection and retry.');
    } finally {
      if (loadSeq.current === seq) setLoading(false);
    }
  };

  /** Pending drafts: counted by the same query that returns the rows. */
  const loadPending = async () => {
    try {
      const res = await apiFetch<{ total: number; documents: PendingDocRow[] }>('/api/guests/pending-documents');
      setPendingTotal(res.total || 0);
      setPendingDocs(res.documents || []);
    } catch {
      setPendingTotal(0);
      setPendingDocs([]);
    }
  };

  // Debounced search (~300ms): typing does not fire a request per key.
  useEffect(() => {
    qRef.current = q;
    const t = setTimeout(() => setDebouncedQ(q), 300);
    return () => clearTimeout(t);
  }, [q]);

  useEffect(() => {
    load(debouncedQ);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedQ, refreshSignal]);

  useEffect(() => {
    loadPending();
  }, [refreshSignal]);

  // Global search handoff (program item 13, GAP §13): open the guest's
  // existing detail once, then consume the focus — same pattern as
  // focusBookingId in ReservationsPage.
  useEffect(() => {
    if (focusGuestId) {
      openDetail(focusGuestId);
      onClearFocusGuest?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusGuestId, onClearFocusGuest]);

  // Quick action from the home screen: the add-guest form is always
  // visible at the top of this page, so the action just puts the
  // cursor in its first field, then consumes itself.
  const guestNameArRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (initialAction === 'new-guest') {
      guestNameArRef.current?.focus();
      onActionConsumed?.();
    }
  }, [initialAction, onActionConsumed]);

  const openDetail = async (id: number) => {
    let res: NonNullable<typeof selected>;
    try {
      res = await apiFetch<NonNullable<typeof selected>>(`/api/guests/${id}`);
    } catch {
      setMsg(lang === 'ar' ? 'تعذّر فتح ملف النزيل — حاول مرة أخرى.' : 'Could not open the guest file — try again.');
      return;
    }
    setSelected(res);
    setGuestDocs([]);
    try {
      const d = await apiFetch<{ documents: typeof guestDocs }>(`/api/ocr/documents?guestId=${id}`);
      setGuestDocs(d.documents || []);
    } catch {
      setGuestDocs([]);
    }
  };

  const createGuest = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
    setDupGuest(null);
    try {
      await apiFetch('/api/guests', {
        method: 'POST',
        body: JSON.stringify({ fullName: fullName || fullNameAr, fullNameAr, idNumber, nationality, phone })
      });
      setFullName('');
      setFullNameAr('');
      setIdNumber('');
      setPhone('');
      load();
    } catch (err) {
      const existing = err instanceof ApiError
        ? (err.data as { existingGuest?: { id: number; guest_code?: string; full_name_ar?: string; full_name?: string } } | undefined)?.existingGuest
        : undefined;
      if (existing) {
        setDupGuest(existing);
        setMsg(lang === 'ar'
          ? `يوجد ملف نزيل بنفس الرقم القومي بالفعل${existing.guest_code ? ` (${existing.guest_code})` : ''} — ${existing.full_name_ar || existing.full_name || ''}. لم يتم إنشاء ملف مكرر.`
          : 'A guest with this ID number already exists — no duplicate was created.');
      } else {
        setMsg(lang === 'ar' ? 'تعذّرت إضافة النزيل — راجع البيانات وحاول مرة أخرى.' : (err as Error).message);
      }
    }
  };

  const addNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    try {
      await apiFetch(`/api/guests/${selected.guest.id}/notes`, {
        method: 'POST',
        body: JSON.stringify({ noteType, title: noteTitle })
      });
      setNoteTitle('');
      openDetail(selected.guest.id);
    } catch {
      setMsg(lang === 'ar' ? 'تعذّرت إضافة الملاحظة — حاول مرة أخرى.' : 'Could not add the note — try again.');
    }
  };

  const doMerge = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
    setMergeBusy(true);
    try {
      const res = await apiFetch<{ preview: MergePreview }>('/api/guests/merge/preview', {
        method: 'POST',
        body: JSON.stringify({ sourceGuestId: Number(mergeSrc), targetGuestId: Number(mergeTgt) })
      });
      setMergeConfirmed(false);
      setMergePreview(res.preview);
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setMergeBusy(false);
    }
  };

  const confirmMerge = async () => {
    if (!mergePreview || !mergeConfirmed) return;
    setMergeBusy(true);
    setMsg('');
    try {
      const res = await apiFetch<{ creditBalance: { balance: number; currency: string }; blacklist: { result: boolean } }>('/api/guests/merge', {
        method: 'POST',
        body: JSON.stringify({ sourceGuestId: Number(mergeSrc), targetGuestId: Number(mergeTgt), reason: mergeReason, confirmed: true })
      });
      setMsg(lang === 'ar'
        ? `تم الدمج بنجاح — الرصيد الائتماني للملف الأساسي الآن ${res.creditBalance.balance} ${res.creditBalance.currency}${res.blacklist.result ? ' — والملف الأساسي في القائمة السوداء كما هو موضح في المعاينة' : ''}`
        : 'Guest profiles merged');
      setMergePreview(null);
      setMergeReason('');
      setMergeSrc('');
      setMergeTgt('');
      load();
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setMergeBusy(false);
    }
  };

  return (
    <div className="h-full flex flex-col gap-3 overflow-x-hidden overflow-y-auto lg:overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Users className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{lang === 'ar' ? 'ملفات النزلاء وCRM' : 'Guests CRM & Profiles'}</h2>
        </div>
        <input
          type="text"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={lang === 'ar' ? 'بحث بالاسم، الهوية، الهاتف...' : 'Search name, ID, phone...'}
          className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs w-64"
        />
        {/* Program item 11 (GAP §11): filter by identity-document status. */}
        <select
          value={docFilter}
          onChange={(e) => setDocFilter(e.target.value as GuestDocStatusFilter)}
          className="px-2 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-bold"
          title={lang === 'ar' ? 'تصفية حسب وثائق الهوية' : 'Filter by identity documents'}
        >
          <option value="ALL">{lang === 'ar' ? 'كل الوثائق' : 'All documents'}</option>
          <option value="NEEDS_REVIEW">{lang === 'ar' ? 'يحتاج مراجعة' : 'Needs review'}</option>
          <option value="NO_DOC">{lang === 'ar' ? 'بدون وثيقة' : 'No document'}</option>
          <option value="HAS_DOC">{lang === 'ar' ? 'موجودة' : 'On file'}</option>
        </select>
        {/* Program item 11 (GAP §11): pending-drafts counter — opens the list in a popup modal. */}
        <button
          onClick={() => setDraftsOpen(true)}
          className={`px-3 py-1.5 rounded-lg font-bold flex items-center gap-1.5 cursor-pointer text-xs border ${
            pendingTotal > 0
              ? 'bg-amber-500 text-slate-950 border-amber-500'
              : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700'
          }`}
          title={lang === 'ar' ? 'مسودات OCR بانتظار المراجعة — اضغط لعرض القائمة' : 'OCR drafts awaiting review — click for the list'}
        >
          <FileWarning className="w-4 h-4" /> {lang === 'ar' ? 'مسودات معلقة' : 'Pending drafts'}
          <span className={`px-1.5 py-0.5 rounded-full text-[11px] font-extrabold ${pendingTotal > 0 ? 'bg-slate-950 text-amber-400' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'}`}>
            {pendingTotal}
          </span>
        </button>
        {canScanId && (
          <button
            onClick={() => { setOcrGuestId(null); setOcrOpen(true); }}
            className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-bold flex items-center gap-1.5 cursor-pointer text-xs"
          >
            <ScanText className="w-4 h-4" /> {lang === 'ar' ? 'مسح بطاقة / جواز (OCR)' : 'Scan ID (OCR)'}
          </button>
        )}
      </div>

      {msg && (
        <div className="p-2.5 rounded-lg bg-amber-50 text-amber-800 text-xs font-semibold flex flex-wrap items-center gap-2">
          <span>{msg}</span>
          {dupGuest && (
            <button
              onClick={() => { openDetail(dupGuest.id); setDupGuest(null); setMsg(''); }}
              className="px-3 py-1 rounded-lg bg-amber-500 text-slate-950 font-extrabold cursor-pointer"
            >
              {lang === 'ar' ? 'افتح الملف الموجود' : 'Open the existing file'}
            </button>
          )}
        </div>
      )}
      {loadError && (
        <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 text-rose-800 dark:text-rose-200 text-xs font-bold flex flex-wrap items-center gap-2">
          <span>{loadError}</span>
          <button onClick={() => load()} className="px-3 py-1 rounded-lg bg-rose-600 text-white font-extrabold cursor-pointer">
            {lang === 'ar' ? 'إعادة المحاولة' : 'Retry'}
          </button>
        </div>
      )}

      {canManageGuests && (
      <form onSubmit={createGuest} className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3 grid grid-cols-1 sm:grid-cols-6 gap-2 text-xs">
        <input ref={guestNameArRef} type="text" value={fullNameAr} onChange={(e) => setFullNameAr(e.target.value)} placeholder={lang === 'ar' ? 'الاسم بالعربية' : 'Arabic Name'} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800" required />
        <input type="text" value={fullName} onChange={(e) => setFullName(e.target.value)} placeholder={lang === 'ar' ? 'الاسم بالإنجليزية' : 'English Name'} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800" />
        <input type="text" dir="ltr" inputMode="numeric" value={idNumber} onChange={(e) => setIdNumber(e.target.value)} placeholder={lang === 'ar' ? 'رقم الهوية / الجواز' : 'ID / Passport #'} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800" />
        <input type="text" value={nationality} onChange={(e) => setNationality(e.target.value)} placeholder={lang === 'ar' ? 'الجنسية' : 'Nationality'} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800" />
        <input type="text" dir="ltr" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder={lang === 'ar' ? 'الهاتف' : 'Phone'} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800" />
        <button className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-bold flex items-center justify-center gap-1">
          <Plus className="w-3.5 h-3.5" /> {lang === 'ar' ? 'إضافة نزيل' : 'Add Guest'}
        </button>
      </form>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className={`${selected ? 'lg:col-span-7' : 'lg:col-span-12'} bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-x-auto`}>
          <table className="w-full text-xs">
            <thead className="bg-slate-50 dark:bg-slate-800/70">
              <tr>
                <th className="p-2.5 text-start">{lang === 'ar' ? 'الكود' : 'Code'}</th>
                <th className="p-2.5 text-start">{lang === 'ar' ? 'الاسم' : 'Name'}</th>
                <th className="p-2.5 text-start">{lang === 'ar' ? 'الهوية' : 'ID Number'}</th>
                <th className="p-2.5 text-start">{lang === 'ar' ? 'الهاتف' : 'Phone'}</th>
                {/* Program item 11 (GAP §11): identity-document column. */}
                <th className="p-2.5 text-start">{lang === 'ar' ? 'وثائق الهوية' : 'ID Documents'}</th>
                <th className="p-2.5 text-start">{lang === 'ar' ? 'الإقامات' : 'Stays'}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {loading && (
                <tr><td colSpan={6} className="p-4 text-center text-slate-500 font-bold">{lang === 'ar' ? 'جارٍ التحميل…' : 'Loading…'}</td></tr>
              )}
              {!loading && pageGuests.length === 0 && (
                <tr><td colSpan={6} className="p-4 text-center text-slate-500 font-bold">
                  {q.trim()
                    ? (lang === 'ar' ? 'لا يوجد نزيل مطابق لهذا البحث — جرّب الاسم أو الرقم القومي أو الهاتف أو كود النزيل.' : 'No guest matches this search.')
                    : (lang === 'ar' ? 'لا يوجد نزلاء بعد.' : 'No guests yet.')}
                </td></tr>
              )}
              {pageGuests.map((g) => {
                const docMeta = GUEST_DOC_STATUS_META[g.doc_status ?? 'NO_DOC'];
                return (
                <tr key={g.id} onClick={() => openDetail(g.id)} className="cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/40">
                  <td className="p-2.5 font-mono font-bold">{g.guest_code}</td>
                  <td className="p-2.5 font-semibold">
                    {g.full_name_ar || g.full_name}
                    {g.is_blacklisted ? (
                      <span className="ms-1 px-1.5 py-0.5 rounded-full bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-300 font-extrabold text-[10px] whitespace-nowrap" title={g.blacklist_reason || ''}>
                        ⚠ {lang === 'ar' ? 'قائمة سوداء' : 'Blacklist'}
                      </span>
                    ) : g.vip_level && g.vip_level !== 'STANDARD' ? (
                      <span className="ms-1 px-1.5 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-200 font-extrabold text-[10px] whitespace-nowrap" title={g.vip_reason || ''}>
                        {g.vip_level === 'VIP' ? 'VIP' : lang === 'ar' ? 'ذهبي' : 'Gold'}
                      </span>
                    ) : null}
                  </td>
                  <td className="p-2.5 font-mono" dir="ltr">{g.id_number}</td>
                  <td className="p-2.5" dir="ltr">{g.phone}</td>
                  <td className="p-2.5">
                    <span className={`px-2 py-0.5 rounded-full font-bold whitespace-nowrap ${docMeta.cls}`}>
                      {g.doc_status === 'HAS_DOC' && <FileCheck className="w-3 h-3 inline -mt-0.5" />}{' '}
                      {lang === 'ar' ? docMeta.labelAr : docMeta.labelEn}
                    </span>
                  </td>
                  <td className="p-2.5">{g.total_stays}</td>
                </tr>
                );
              })}
            </tbody>
          </table>
          <div className="p-2 border-t border-slate-200 dark:border-slate-800">
            <Pagination page={guestsPager.page} totalPages={guestsPager.totalPages} onPage={guestsPager.setPage} total={visibleGuests.length} perPage={guestsPerPage} lang={lang} />
          </div>
        </div>

        {selected && (
          <div className="lg:col-span-5 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-3 text-xs">
            <div className="flex justify-between items-center border-b pb-2">
              <div>
                <div className="font-extrabold text-sm">{selected.guest.full_name_ar || selected.guest.full_name}</div>
                <div className="text-slate-500">{selected.guest.guest_code} • {selected.guest.nationality} • <span dir="ltr">{selected.guest.id_number}</span></div>
                {/* Program item 11 (GAP §11): same document status as the directory column, recomputed from the guest's saved documents. */}
                {(() => {
                  const detailMeta = GUEST_DOC_STATUS_META[computeGuestDocStatus(guestDocs.map((d) => d.status))];
                  return (
                    <span className={`inline-block mt-1 px-2 py-0.5 rounded-full font-bold ${detailMeta.cls}`}>
                      {lang === 'ar' ? `وثائق الهوية: ${detailMeta.labelAr}` : `ID documents: ${detailMeta.labelEn}`}
                    </span>
                  );
                })()}
                {/* Guest flags (migration 049): visible to every guests.view
                    user — the VIP badge and, above all, the blacklist
                    banner with its reason, never hidden. */}
                {selected.guest.vip_level && selected.guest.vip_level !== 'STANDARD' && (
                  <span className="inline-block mt-1 ms-1 px-2 py-0.5 rounded-full font-bold bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-200">
                    {selected.guest.vip_level === 'VIP' ? 'VIP' : lang === 'ar' ? 'ذهبي' : 'Gold'}
                    {selected.guest.vip_reason ? ` — ${selected.guest.vip_reason}` : ''}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                {canScanId && (
                  <button
                    onClick={() => { setOcrGuestId(selected.guest.id); setOcrOpen(true); }}
                    className="px-2.5 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-bold flex items-center gap-1 cursor-pointer"
                  >
                    <ScanText className="w-3.5 h-3.5" /> {lang === 'ar' ? 'مسح بطاقة' : 'Scan ID'}
                  </button>
                )}
                <button
                  onClick={() => setDocsGuestId(selected.guest.id)}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-900 text-white font-bold flex items-center gap-1 cursor-pointer"
                >
                  <Printer className="w-3.5 h-3.5" /> {lang === 'ar' ? 'طباعة الوثيقة' : 'Print document'}
                </button>
                <button onClick={() => { setSelected(null); setGuestDocs([]); }} className="px-2 py-1 rounded border">✕</button>
              </div>
            </div>
            {/* Batch B: marital status + spouse name in the guest file.
                Shown always; empty marital = «غير مسجلة» (never required). */}
            <div className="grid grid-cols-2 gap-2">
              <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800">
                <div className="text-slate-500">{lang === 'ar' ? 'الحالة الاجتماعية' : 'Marital status'}</div>
                <div className="font-extrabold text-sm pt-0.5">
                  {selected.guest.marital_status?.trim()
                    ? selected.guest.marital_status
                    : (lang === 'ar' ? 'غير مسجلة' : 'Not recorded')}
                </div>
              </div>
              <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800">
                <div className="text-slate-500">{lang === 'ar' ? 'اسم الزوج/الزوجة' : 'Spouse name'}</div>
                <div className="font-extrabold text-sm pt-0.5 break-words">
                  {selected.guest.spouse_full_name?.trim()
                    ? selected.guest.spouse_full_name
                    : '—'}
                </div>
              </div>
            </div>
            <div className="font-bold">{lang === 'ar' ? 'الإقامات السابقة والحالية:' : 'Stays History:'}</div>
            {/* Program item 16 (GAP §16): quick fields on the guest card —
                visit count, last visit, who created the record. All three
                ride on the detail row; a guest with no stays shows
                "0 زيارات" and "—" for the last visit, never a break. */}
            <div className="grid grid-cols-3 gap-2">
              <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800 text-center">
                <div className="text-slate-500">{lang === 'ar' ? 'عدد الزيارات' : 'Visits'}</div>
                <div className="font-extrabold text-sm pt-0.5">
                  {lang === 'ar'
                    ? selected.guest.total_stays === 1
                      ? 'زيارة واحدة'
                      : selected.guest.total_stays === 2
                        ? 'زيارتان'
                        : `${selected.guest.total_stays} زيارات`
                    : `${selected.guest.total_stays} ${selected.guest.total_stays === 1 ? 'visit' : 'visits'}`}
                </div>
              </div>
              <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800 text-center">
                <div className="text-slate-500">{lang === 'ar' ? 'آخر زيارة' : 'Last visit'}</div>
                <div className="font-extrabold text-sm pt-0.5" dir="ltr">{fmtDate(selected.guest.last_visit)}</div>
              </div>
              <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800 text-center">
                <div className="text-slate-500">{lang === 'ar' ? 'أنشأ السجل' : 'Created by'}</div>
                <div className="font-extrabold text-sm pt-0.5 break-words" title={selected.guest.created_by_name ?? undefined}>{selected.guest.created_by_name ?? '—'}</div>
              </div>
            </div>
            {selected.guest.is_blacklisted ? (
              <div className="p-3 rounded-xl border border-red-300 dark:border-red-700 bg-red-50 dark:bg-red-950/50 text-red-800 dark:text-red-200">
                <div className="font-extrabold">⚠ {lang === 'ar' ? 'تحذير: هذا الضيف في القائمة السوداء' : 'Warning: this guest is blacklisted'}</div>
                <div className="mt-0.5">{lang === 'ar' ? 'السبب: ' : 'Reason: '}{selected.guest.blacklist_reason || (lang === 'ar' ? 'بدون سبب مسجل — راجع المدير' : 'No reason on file — check with the manager')}</div>
              </div>
            ) : null}
            {canSetFlags && (
              <GuestFlagsForm
                key={selected.guest.id}
                guest={selected.guest}
                lang={lang}
                onSaved={() => { load(); openDetail(selected.guest.id); }}
              />
            )}
            {selected.stays.map((s) => (
              <div key={s.id} className="p-2 rounded bg-slate-50 dark:bg-slate-800 flex justify-between">
                <span>{s.booking_number} — #{s.room_number}</span>
                <span><span dir="ltr">{fmtDate(s.check_in_date)} → {fmtDate(s.check_out_date)}</span> ({lang === 'ar' ? (STAY_STATUS_AR[s.status] || s.status) : s.status})</span>
              </div>
            ))}
            <div className="font-bold pt-1">{lang === 'ar' ? 'مستندات النزيل (البطاقات المقصوصة المحفوظة):' : 'Guest documents (saved cropped cards):'}</div>
            {guestDocs.length === 0 ? (
              <div className="text-slate-500">{lang === 'ar' ? 'لا توجد مستندات محفوظة بعد — امسح بطاقة النزيل من زر «مسح بطاقة» أعلاه.' : 'No saved documents yet — scan the guest’s card with the “Scan ID” button above.'}</div>
            ) : (
              guestDocs.map((d) => (
                <div key={d.id} className="p-2 rounded bg-slate-50 dark:bg-slate-800 flex justify-between items-center gap-2">
                  <span className="font-semibold">{lang === 'ar' ? (DOC_TYPE_AR[d.document_type] || d.document_type) : d.document_type} — {lang === 'ar' ? (DOC_STATUS_AR[d.status] || d.status) : d.status}</span>
                  <span className="text-slate-500" dir="ltr">{fmtDate(d.created_at)}</span>
                  {canViewPii && d.image_url && (
                    <GuestDocThumb docId={d.id} label={`${d.document_type} — ${d.status}`} onEnlarge={(url, label) => setDocLightbox({ url, label })} />
                  )}
                </div>
              ))
            )}
            {canManageGuests && (
            <form onSubmit={addNote} className="flex gap-2 pt-2">
              <select value={noteType} onChange={(e) => setNoteType(e.target.value)} className="px-2 py-1 rounded border bg-white dark:bg-slate-800">
                <option value="NOTE">{lang === 'ar' ? NOTE_TYPE_AR.NOTE : 'NOTE'}</option>
                <option value="PREFERENCE">{lang === 'ar' ? NOTE_TYPE_AR.PREFERENCE : 'PREFERENCE'}</option>
                <option value="COMPLAINT">{lang === 'ar' ? NOTE_TYPE_AR.COMPLAINT : 'COMPLAINT'}</option>
                <option value="REQUEST">{lang === 'ar' ? NOTE_TYPE_AR.REQUEST : 'REQUEST'}</option>
              </select>
              <input type="text" value={noteTitle} onChange={(e) => setNoteTitle(e.target.value)} placeholder={lang === 'ar' ? 'إضافة ملاحظة أو شكوى أو تفضيل...' : 'Add note/complaint...'} className="flex-1 px-2 py-1 rounded border bg-white dark:bg-slate-800" required />
              <button className="px-2.5 py-1 rounded bg-slate-900 text-white flex items-center gap-1"><MessageSquarePlus className="w-3.5 h-3.5" /></button>
            </form>
            )}
            {selected.notes.map((n) => (
              <div key={n.id} className="p-2 rounded border border-slate-200 dark:border-slate-700">
                <span className="font-bold text-amber-600">[{lang === 'ar' ? (NOTE_TYPE_AR[n.note_type] || n.note_type) : n.note_type}]</span> {n.title}
                <span className="text-slate-400 ms-2" dir="ltr">{fmtDate(n.created_at)}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {canMerge && (
        <form onSubmit={doMerge} className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3 flex flex-wrap items-center gap-2 text-xs">
          <GitMerge className="w-4 h-4 text-rose-500" />
          <span className="font-bold">{lang === 'ar' ? 'دمج ملفات مكررة (صلاحية خاصة):' : 'Merge Duplicate Profiles:'}</span>
          <select value={mergeSrc} onChange={(e) => setMergeSrc(e.target.value)} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800" required>
            <option value="">{lang === 'ar' ? 'الملف المكرر (المصدر)' : 'Source Duplicate'}</option>
            {guests.map((g) => <option key={g.id} value={g.id}>{g.guest_code} — {g.full_name_ar}</option>)}
          </select>
          <select value={mergeTgt} onChange={(e) => setMergeTgt(e.target.value)} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800" required>
            <option value="">{lang === 'ar' ? 'الملف الأساسي (الهدف)' : 'Target Primary'}</option>
            {guests.map((g) => <option key={g.id} value={g.id}>{g.guest_code} — {g.full_name_ar}</option>)}
          </select>
          <input type="text" value={mergeReason} onChange={(e) => setMergeReason(e.target.value)} placeholder={lang === 'ar' ? 'سبب الدمج' : 'Merge reason'} className="px-2.5 py-1.5 rounded border bg-white dark:bg-slate-800" required />
          <button disabled={mergeBusy} className="px-3 py-1.5 rounded bg-rose-600 text-white font-bold disabled:opacity-50">{lang === 'ar' ? 'معاينة الدمج قبل التنفيذ' : 'Preview merge'}</button>
        </form>
      )}

      {/* Batch A: merge preview popup — nothing moves until the
          explicit confirmation below is checked and pressed. */}
      {mergePreview && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={() => setMergePreview(null)}>
          <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xl max-w-lg w-full max-h-[85vh] flex flex-col text-xs" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between p-3 border-b border-slate-200 dark:border-slate-800">
              <div className="font-extrabold text-sm">{lang === 'ar' ? 'معاينة الدمج — راجع قبل التنفيذ' : 'Merge preview'}</div>
              <button onClick={() => setMergePreview(null)} className="px-2 py-1 rounded border font-bold cursor-pointer">✕</button>
            </div>
            <div className="overflow-y-auto p-3 space-y-2">
              <div className="font-bold">
                {mergePreview.source.guest_code} — {mergePreview.source.full_name_ar || mergePreview.source.full_name}
                {' ← '}
                {mergePreview.target.guest_code} — {mergePreview.target.full_name_ar || mergePreview.target.full_name}
                <span className="text-slate-500 font-semibold"> {lang === 'ar' ? '(المصدر يختفي ويبقى الأساسي)' : ''}</span>
              </div>
              {mergePreview.warningsAr.map((w) => (
                <div key={w} className="p-2 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200 font-bold">{w}</div>
              ))}
              <div className="font-extrabold">{lang === 'ar' ? 'الذي سينتقل للملف الأساسي:' : 'What moves:'}</div>
              <div className="grid grid-cols-2 gap-1">
                {mergePreview.moves.filter((m) => m.count > 0).map((m) => (
                  <div key={m.key} className="p-1.5 rounded bg-slate-50 dark:bg-slate-800">
                    {m.labelAr}: <b>{m.count}</b>{m.amount !== null ? ` (${m.amount})` : ''}
                  </div>
                ))}
                {mergePreview.stayGuests.count > 0 && (
                  <div className="p-1.5 rounded bg-slate-50 dark:bg-slate-800">
                    {lang === 'ar' ? 'روابط إقامة/مرافقين' : 'Stay links'}: <b>{mergePreview.stayGuests.count}</b>
                    {mergePreview.stayGuests.duplicates > 0 ? ` (${mergePreview.stayGuests.duplicates} مكررة ستُدمج)` : ''}
                  </div>
                )}
              </div>
              <div className="p-2 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 font-bold">
                {lang === 'ar'
                  ? `الرصيد الائتماني: المصدر ${mergePreview.credit.source.balance} + الأساسي ${mergePreview.credit.target.balance} = ${mergePreview.credit.combinedBalance} ${mergePreview.credit.source.currency} بعد الدمج`
                  : `Credit after merge: ${mergePreview.credit.combinedBalance}`}
              </div>
              <div className={mergePreview.blacklist.result ? 'font-extrabold text-rose-600' : 'font-semibold'}>
                {mergePreview.blacklist.result
                  ? (lang === 'ar' ? `القائمة السوداء: الملف الأساسي سيبقى محظورًا بعد الدمج${mergePreview.blacklist.resultReason ? ` — السبب: ${mergePreview.blacklist.resultReason}` : ''}` : 'Blacklist survives the merge')
                  : (lang === 'ar' ? 'القائمة السوداء: لا يوجد حظر على أي من الملفين' : 'No blacklist')}
              </div>
              {mergePreview.conflicts.length > 0 && (
                <div>
                  <div className="font-extrabold">{lang === 'ar' ? 'تعارضات (تبقى قيمة الأساسي):' : 'Conflicts:'}</div>
                  {mergePreview.conflicts.map((c) => (
                    <div key={c.field} className="p-1.5 rounded bg-slate-50 dark:bg-slate-800 mt-1">
                      {c.labelAr}: المصدر «{c.source}» / الأساسي «{c.target}» — {c.resolutionAr}
                    </div>
                  ))}
                </div>
              )}
              {mergePreview.fills.length > 0 && (
                <div className="font-semibold">{lang === 'ar' ? 'حقول فارغة في الأساسي ستُملأ من المصدر: ' : 'Filled from source: '}{mergePreview.fills.map((f) => f.labelAr).join('، ')}</div>
              )}
              <label className="flex items-center gap-2 font-extrabold cursor-pointer pt-1">
                <input type="checkbox" checked={mergeConfirmed} onChange={(e) => setMergeConfirmed(e.target.checked)} className="w-4 h-4 accent-rose-600" />
                {lang === 'ar' ? 'راجعت المعاينة وأؤكد تنفيذ الدمج' : 'I reviewed the preview and confirm the merge'}
              </label>
            </div>
            <div className="flex gap-2 p-3 border-t border-slate-200 dark:border-slate-800">
              <button disabled={!mergeConfirmed || mergeBusy} onClick={confirmMerge} className="px-3 py-1.5 rounded bg-rose-600 text-white font-bold disabled:opacity-40 cursor-pointer">
                {lang === 'ar' ? 'تنفيذ الدمج الآن' : 'Execute merge'}
              </button>
              <button onClick={() => setMergePreview(null)} className="px-3 py-1.5 rounded border font-bold cursor-pointer">
                {lang === 'ar' ? 'إلغاء — لا تغيّر شيئًا' : 'Cancel'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Program item 11 (GAP §11): pending-drafts popup list. Clicking
          "مراجعة" navigates to the OCR page and opens that draft's review
          (page action `review-doc:<id>`); the OCR route itself needs the
          ocr.scan permission, so the button only shows for reviewers. */}
      {draftsOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={() => setDraftsOpen(false)}>
          <div
            className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xl max-w-lg w-full max-h-[80vh] flex flex-col text-xs"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between p-3 border-b border-slate-200 dark:border-slate-800">
              <div className="flex items-center gap-2 font-extrabold text-sm">
                <FileWarning className="w-4 h-4 text-amber-500" />
                {lang === 'ar' ? `مسودات معلقة (${pendingTotal})` : `Pending drafts (${pendingTotal})`}
              </div>
              <button onClick={() => setDraftsOpen(false)} className="px-2 py-1 rounded border font-bold cursor-pointer">✕</button>
            </div>
            <div className="overflow-y-auto p-3 space-y-2">
              {pendingDocs.length === 0 ? (
                <div className="text-slate-500 font-semibold text-center py-4">
                  {lang === 'ar' ? 'لا توجد مسودات معلقة — كل المسحات تمت مراجعتها.' : 'No pending drafts — every scan has been reviewed.'}
                </div>
              ) : (
                pendingDocs.map((d) => (
                  <div key={d.id} className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-bold truncate">
                        #{d.id} • {lang === 'ar' ? (DOC_TYPE_AR[d.document_type] || d.document_type) : d.document_type} — {d.guest_name || (lang === 'ar' ? 'بدون نزيل' : 'No guest yet')}
                      </div>
                      <div className="text-slate-500">
                        {d.scanned_by_name} • <span dir="ltr">{fmtDate(d.created_at)}</span> • {lang === 'ar' ? `ثقة ${d.overall_confidence}%` : `confidence ${d.overall_confidence}%`}
                      </div>
                    </div>
                    {canReviewDocs && onNavigate && (
                      <button
                        onClick={() => { setDraftsOpen(false); onNavigate('ocr', `review-doc:${d.id}`); }}
                        className="px-2.5 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-bold cursor-pointer shrink-0"
                      >
                        {lang === 'ar' ? 'مراجعة' : 'Review'}
                      </button>
                    )}
                  </div>
                ))
              )}
              {pendingTotal > pendingDocs.length && (
                <div className="text-slate-500 font-semibold text-center">
                  {lang === 'ar'
                    ? `عرض ${pendingDocs.length} من ${pendingTotal} — راجع الأقدم أولًا من صفحة OCR.`
                    : `Showing ${pendingDocs.length} of ${pendingTotal} — review the oldest first from the OCR page.`}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Track 4 OCR (WP-6): popup modal for scanning an ID/passport. */}
      {ocrOpen && (
        <OcrScanModal
          open={ocrOpen}
          lang={lang}
          user={user}
          guestId={ocrGuestId}
          onClose={() => { setOcrOpen(false); setOcrGuestId(null); }}
          onLinked={handleOcrLinked}
          onNewBooking={onNavigate ? () => onNavigate('reservations', 'new-booking') : undefined}
        />
      )}

      {/* Single-guest document print (reprint from the guest panel). */}
      {docsGuestId != null && (
        <StayDocumentsModal
          open={true}
          lang={lang}
          guestId={docsGuestId}
          onClose={() => setDocsGuestId(null)}
        />
      )}

      <OcrImageLightbox open={!!docLightbox} onClose={() => setDocLightbox(null)} src={docLightbox?.url ?? null} title={docLightbox?.label ?? ''} lang={lang} />
    </div>
  );
};
