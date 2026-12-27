import React, { useEffect, useRef, useState } from 'react';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import { Users, Plus, GitMerge, MessageSquarePlus, ScanText, Printer, FileWarning, FileCheck, CalendarPlus, MessageCircle } from 'lucide-react';
import type { Lang, RouteKey, UserSession } from '../types';
import { apiFetch, apiUrl, getStoredToken, ApiError } from '../lib/api';
import { Pagination, paginate, useViewportPerPage } from '../components/Pagination';
import { OcrScanModal } from '../components/lazyModals';
import type { OcrConfirmedGuest } from '../components/OcrScanModal';
import { StayDocumentsModal } from '../components/StayDocumentsModal';
import { OcrImageLightbox } from '../components/OcrImageLightbox';
import { normalizeWhatsAppPhone } from '../lib/bookingConfirmation';
import type { GuestDirectoryCounts, GuestMoneyBookingLine, GuestMoneyCurrencyTotal } from '../lib/guestDirectory';
import { errMessage } from '../lib/errors';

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
  is_blacklisted?: number | boolean;
  blacklist_reason?: string;
  total_stays: number;
  /** Program item 16 (GAP §16): quick fields from GET /api/guests
      (list and detail) — last visit is NULL for a guest with no stays. */
  last_visit: string | null;
  created_by_name: string | null;
  /** Program item 11 (GAP §11): identity-document status from GET /api/guests. */
  doc_status?: GuestDocStatus;
  /** Batch C: currently checked in (+ his room), from GET /api/guests. */
  is_resident?: number | boolean;
  current_room_number?: string | null;
}

interface GuestDetail {
  guest: GuestRow;
  stays: Array<{ id: number; booking_number: string; room_number: string; check_in_date: string; check_out_date: string; status: string }>;
  staysPage: number;
  staysPerPage: number;
  staysTotal: number;
  staysTotalPages: number;
  notes: Array<{ id: number; note_type: string; title: string; details: string; created_at: string }>;
  notesTotal: number;
  payments: Array<{ id: number; payment_number: string; amount: number; status: string }>;
  paymentsTotal: number;
  /** Batch C money tab: due/credit breakdown (pending = معلّق). */
  money: {
    bookings: GuestMoneyBookingLine[];
    byCurrency: GuestMoneyCurrencyTotal[];
    credit: {
      currency: string;
      balance: number;
      available: number;
      pendingTopUp: number;
      pendingSpend: number;
      pendingRefund: number;
      reserved: number;
    };
  };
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
function fmtMoney(n: number, currency: string): string {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  return `${v.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${currency}`;
}
const isResident = (g: GuestRow) => g.is_resident === true || Number(g.is_resident || 0) === 1;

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
      setErr(errMessage(e));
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

/**
 * Batch C merge picker: the directory is server-paginated now, so the
 * merge form can no longer list every guest in a <select>. Each side
 * is a small search box over the same server search (8 results max —
 * weak-device safe); picking a result locks the choice with a clear
 * button.
 */
const MergeGuestPicker: React.FC<{
  lang: Lang;
  placeholder: string;
  picked: { id: number; label: string } | null;
  onPick: (g: { id: number; label: string } | null) => void;
}> = ({ lang, placeholder, picked, onPick }) => {
  const [q, setQ] = useState('');
  const [results, setResults] = useState<GuestRow[]>([]);
  const [open, setOpen] = useState(false);
  const seq = useRef(0);
  useEffect(() => {
    if (!open || picked) return;
    const t = setTimeout(() => {
      const my = ++seq.current;
      apiFetch<{ guests: GuestRow[] }>(`/api/guests?q=${encodeURIComponent(q.trim())}&perPage=8`)
        .then((d) => { if (seq.current === my) setResults(d.guests || []); })
        .catch(() => { if (seq.current === my) setResults([]); });
    }, 300);
    return () => clearTimeout(t);
  }, [q, open, picked]);
  if (picked) {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 font-bold">
        {picked.label}
        <button type="button" onClick={() => { onPick(null); setQ(''); }} className="px-1 rounded border font-extrabold cursor-pointer" title={lang === 'ar' ? 'تغيير الاختيار' : 'Change'}>✕</button>
      </span>
    );
  }
  return (
    <span className="relative inline-block">
      <input
        type="text"
        value={q}
        onChange={(e) => { setQ(e.target.value); setOpen(true); }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 200)}
        placeholder={placeholder}
        className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800 w-56"
      />
      {open && results.length > 0 && (
        <span className="absolute z-30 top-full mt-1 start-0 w-72 max-w-[80vw] block rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl overflow-hidden">
          {results.map((g) => (
            <button
              key={g.id}
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => { onPick({ id: g.id, label: `${g.guest_code} — ${g.full_name_ar || g.full_name}` }); setOpen(false); }}
              className="block w-full text-start px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              <span className="font-mono font-bold">{g.guest_code}</span> — {g.full_name_ar || g.full_name}
              {g.phone ? <span className="text-slate-500" dir="ltr"> • {g.phone}</span> : null}
            </button>
          ))}
        </span>
      )}
    </span>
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

type DetailTab = 'profile' | 'stays' | 'money';

export const GuestsPage: React.FC<{ lang: Lang; user: UserSession; refreshSignal: number; focusGuestId?: number | null; onClearFocusGuest?: () => void; initialAction?: string | null; onActionConsumed?: () => void; onNavigate?: (route: RouteKey, action?: string) => void }> = ({ lang, user, refreshSignal, focusGuestId, onClearFocusGuest, initialAction, onActionConsumed, onNavigate }) => {
  const ar = lang === 'ar';
  // Batch C: server-side pagination + filtering. The page only ever
  // holds ONE page of guests; `total`/`counts` are the server's
  // honest numbers for the current search + filters.
  const [guests, setGuests] = useState<GuestRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [counts, setCounts] = useState<GuestDirectoryCounts | null>(null);
  const [q, setQ] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [docFilter, setDocFilter] = useState<GuestDocStatusFilter>('ALL');
  const [vipOnly, setVipOnly] = useState(false);
  const [blacklistOnly, setBlacklistOnly] = useState(false);
  const [residentOnly, setResidentOnly] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const loadSeq = useRef(0);
  const guestsPerPage = useViewportPerPage(10, 8, 6);
  /** Duplicate-guest response from the server (existingGuest) — shown
   * with an «افتح الملف الموجود» button instead of a dead error. */
  const [dupGuest, setDupGuest] = useState<{ id: number; guest_code?: string; full_name_ar?: string; full_name?: string } | null>(null);
  const canManageGuests = user.permissions.includes('guests.manage');
  const canCreateBooking = user.permissions.includes('reservations.create');
  // Program item 11 (GAP §11): pending OCR drafts ("مسودات معلقة") —
  // scans awaiting review/approval. `pendingTotal` is the counter; the
  // list opens in a popup modal from the counter button.
  const [pendingTotal, setPendingTotal] = useState(0);
  const [pendingDocs, setPendingDocs] = useState<PendingDocRow[]>([]);
  const [draftsOpen, setDraftsOpen] = useState(false);
  const canReviewDocs = user.permissions.includes('ocr.scan');
  const [selected, setSelected] = useState<GuestDetail | null>(null);
  const [detailTab, setDetailTab] = useState<DetailTab>('profile');
  const [docsPage, setDocsPage] = useState(1);
  const [notesPage, setNotesPage] = useState(1);
  const [moneyPage, setMoneyPage] = useState(1);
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

  const [mergeSrc, setMergeSrc] = useState<{ id: number; label: string } | null>(null);
  const [mergeTgt, setMergeTgt] = useState<{ id: number; label: string } | null>(null);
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

  const fetchGuests = async (p: number) => {
    const seq = ++loadSeq.current;
    setLoading(true);
    const params = new URLSearchParams({
      q: debouncedQ,
      page: String(p),
      perPage: String(guestsPerPage),
      docStatus: docFilter
    });
    if (vipOnly) params.set('vip', '1');
    if (blacklistOnly) params.set('blacklist', '1');
    if (residentOnly) params.set('resident', '1');
    try {
      const res = await apiFetch<{ guests: GuestRow[]; total: number; page: number; totalPages: number; counts: GuestDirectoryCounts }>(`/api/guests?${params}`);
      if (loadSeq.current !== seq) return; // stale response — a newer search owns the list
      setGuests(res.guests || []);
      setTotal(res.total || 0);
      setTotalPages(res.totalPages || 1);
      setCounts(res.counts || null);
      if (res.page && res.page !== p) setPage(res.page); // server clamped past-the-end page
      setLoadError('');
    } catch {
      if (loadSeq.current !== seq) return;
      setLoadError(ar ? 'تعذّر تحميل قائمة النزلاء — تحقق من الاتصال وحاول مرة أخرى.' : 'Could not load the guest list — check the connection and retry.');
    } finally {
      if (loadSeq.current === seq) setLoading(false);
    }
  };
  const load = () => { void fetchGuests(page); };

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
    const t = setTimeout(() => setDebouncedQ(q), 300);
    return () => clearTimeout(t);
  }, [q]);

  // A new search/filter/perPage starts at page 1 — skip the fetch for
  // the stale page so the weak device never pays for two requests.
  const queryKey = `${debouncedQ}|${docFilter}|${vipOnly}|${blacklistOnly}|${residentOnly}|${guestsPerPage}`;
  const lastQueryKey = useRef<string | null>(null);
  useEffect(() => {
    if (lastQueryKey.current !== null && lastQueryKey.current !== queryKey && page !== 1) {
      lastQueryKey.current = queryKey;
      setPage(1);
      return;
    }
    lastQueryKey.current = queryKey;
    void fetchGuests(page);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryKey, page, refreshSignal]);

  useEffect(() => {
    loadPending();
    // eslint-disable-next-line react-hooks/exhaustive-deps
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

  const openDetail = async (id: number, staysPage = 1, keepTab = false) => {
    let res: GuestDetail;
    try {
      res = await apiFetch<GuestDetail>(`/api/guests/${id}?staysPage=${staysPage}&staysPerPage=6`);
    } catch {
      setMsg(ar ? 'تعذّر فتح ملف النزيل — حاول مرة أخرى.' : 'Could not open the guest file — try again.');
      return;
    }
    setSelected(res);
    if (!keepTab) {
      setDetailTab('profile');
      setDocsPage(1);
      setNotesPage(1);
      setMoneyPage(1);
    }
    setGuestDocs([]);
    try {
      const d = await apiFetch<{ documents: typeof guestDocs }>(`/api/ocr/documents?guestId=${id}`);
      setGuestDocs(d.documents || []);
    } catch {
      setGuestDocs([]);
    }
  };
  const closeDetail = () => { setSelected(null); setGuestDocs([]); };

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
      if (page !== 1) setPage(1); else load();
    } catch (err) {
      const existing = err instanceof ApiError
        ? (err.data as { existingGuest?: { id: number; guest_code?: string; full_name_ar?: string; full_name?: string } } | undefined)?.existingGuest
        : undefined;
      if (existing) {
        setDupGuest(existing);
        setMsg(ar
          ? `يوجد ملف نزيل بنفس الرقم القومي بالفعل${existing.guest_code ? ` (${existing.guest_code})` : ''} — ${existing.full_name_ar || existing.full_name || ''}. لم يتم إنشاء ملف مكرر.`
          : 'A guest with this ID number already exists — no duplicate was created.');
      } else {
        setMsg(ar ? 'تعذّرت إضافة النزيل — راجع البيانات وحاول مرة أخرى.' : errMessage(err));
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
      setNotesPage(1);
      openDetail(selected.guest.id, selected.staysPage, true);
    } catch {
      setMsg(ar ? 'تعذّرت إضافة الملاحظة — حاول مرة أخرى.' : 'Could not add the note — try again.');
    }
  };

  const doMerge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mergeSrc || !mergeTgt) {
      setMsg(ar ? 'اختر الملف المكرر والملف الأساسي من البحث أولًا.' : 'Pick both guest files first.');
      return;
    }
    setMsg('');
    setMergeBusy(true);
    try {
      const res = await apiFetch<{ preview: MergePreview }>('/api/guests/merge/preview', {
        method: 'POST',
        body: JSON.stringify({ sourceGuestId: mergeSrc.id, targetGuestId: mergeTgt.id })
      });
      setMergeConfirmed(false);
      setMergePreview(res.preview);
    } catch (err) {
      setMsg(errMessage(err));
    } finally {
      setMergeBusy(false);
    }
  };

  const confirmMerge = async () => {
    if (!mergePreview || !mergeConfirmed || !mergeSrc || !mergeTgt) return;
    setMergeBusy(true);
    setMsg('');
    try {
      const res = await apiFetch<{ creditBalance: { balance: number; currency: string }; blacklist: { result: boolean } }>('/api/guests/merge', {
        method: 'POST',
        body: JSON.stringify({ sourceGuestId: mergeSrc.id, targetGuestId: mergeTgt.id, reason: mergeReason, confirmed: true })
      });
      setMsg(ar
        ? `تم الدمج بنجاح — الرصيد الائتماني للملف الأساسي الآن ${res.creditBalance.balance} ${res.creditBalance.currency}${res.blacklist.result ? ' — والملف الأساسي في القائمة السوداء كما هو موضح في المعاينة' : ''}`
        : 'Guest profiles merged');
      setMergePreview(null);
      setMergeReason('');
      setMergeSrc(null);
      setMergeTgt(null);
      load();
    } catch (err) {
      setMsg(errMessage(err));
    } finally {
      setMergeBusy(false);
    }
  };

  const filterChip = (active: boolean, label: string, count: number | undefined, onClick: () => void, activeCls: string) => (
    <button
      onClick={onClick}
      className={`px-2.5 py-1.5 rounded-lg font-bold text-xs border cursor-pointer ${active ? activeCls : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700'}`}
    >
      {label}{count !== undefined ? ` (${count})` : ''}
    </button>
  );

  const waPhone = selected ? normalizeWhatsAppPhone(selected.guest.phone) : null;
  const waLink = selected && waPhone
    ? `https://wa.me/${waPhone}?text=${encodeURIComponent(ar ? `أهلًا ${selected.guest.full_name_ar || selected.guest.full_name}، معك الاستقبال.` : `Hello ${selected.guest.full_name || selected.guest.full_name_ar}, this is reception.`)}`
    : null;
  const moneyDueTotal = selected?.money.byCurrency.reduce((sum, t) => sum + t.guestDue, 0) || 0;

  return (
    <div className="h-full flex flex-col gap-3 overflow-x-hidden overflow-y-auto lg:overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Users className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{ar ? 'ملفات النزلاء وCRM' : 'Guests CRM & Profiles'}</h2>
          <HelpTip text={HELP.guests} />
          <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-xs font-extrabold" title={ar ? 'إجمالي النزلاء المطابقين للبحث والفلاتر' : 'Guests matching search + filters'}>
            {total}
          </span>
        </div>
        <input
          type="text"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={ar ? 'بحث بالاسم، الهوية، الهاتف...' : 'Search name, ID, phone...'}
          className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs w-64"
        />
        {/* Program item 11 (GAP §11): filter by identity-document status (server-side, Batch C). */}
        <select
          value={docFilter}
          onChange={(e) => setDocFilter(e.target.value as GuestDocStatusFilter)}
          className="px-2 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-bold"
          title={ar ? 'تصفية حسب وثائق الهوية' : 'Filter by identity documents'}
        >
          <option value="ALL">{ar ? `كل الوثائق${counts ? ` (${counts.all})` : ''}` : 'All documents'}</option>
          <option value="NEEDS_REVIEW">{ar ? `يحتاج مراجعة${counts ? ` (${counts.needsReview})` : ''}` : 'Needs review'}</option>
          <option value="NO_DOC">{ar ? `بدون وثيقة${counts ? ` (${counts.noDoc})` : ''}` : 'No document'}</option>
          <option value="HAS_DOC">{ar ? `موجودة${counts ? ` (${counts.hasDoc})` : ''}` : 'On file'}</option>
        </select>
        {/* Program item 11 (GAP §11): pending-drafts counter — opens the list in a popup modal. */}
        <button
          onClick={() => setDraftsOpen(true)}
          className={`px-3 py-1.5 rounded-lg font-bold flex items-center gap-1.5 cursor-pointer text-xs border ${
            pendingTotal > 0
              ? 'bg-amber-500 text-slate-950 border-amber-500'
              : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700'
          }`}
          title={ar ? 'مسودات OCR بانتظار المراجعة — اضغط لعرض القائمة' : 'OCR drafts awaiting review — click for the list'}
        >
          <FileWarning className="w-4 h-4" /> {ar ? 'مسودات معلقة' : 'Pending drafts'}
          <span className={`px-1.5 py-0.5 rounded-full text-[11px] font-extrabold ${pendingTotal > 0 ? 'bg-slate-950 text-amber-400' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'}`}>
            {pendingTotal}
          </span>
        </button>
        {canScanId && (
          <button
            onClick={() => { setOcrGuestId(null); setOcrOpen(true); }}
            className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-bold flex items-center gap-1.5 cursor-pointer text-xs"
          >
            <ScanText className="w-4 h-4" /> {ar ? 'مسح بطاقة / جواز (OCR)' : 'Scan ID (OCR)'}
          </button>
        )}
      </div>

      {/* Batch C extra filters — server-side, combinable with search
          and the document filter. Counts are for the current search. */}
      <div className="flex flex-wrap items-center gap-2">
        {filterChip(!vipOnly && !blacklistOnly && !residentOnly, ar ? 'الكل' : 'All', counts?.all, () => { setVipOnly(false); setBlacklistOnly(false); setResidentOnly(false); }, 'bg-slate-900 text-white border-slate-900')}
        {filterChip(vipOnly, 'VIP', counts?.vip, () => setVipOnly((v) => !v), 'bg-amber-500 text-slate-950 border-amber-500')}
        {filterChip(blacklistOnly, ar ? 'قائمة سوداء' : 'Blacklist', counts?.blacklist, () => setBlacklistOnly((v) => !v), 'bg-red-600 text-white border-red-600')}
        {filterChip(residentOnly, ar ? 'مقيم حاليًا' : 'Currently resident', counts?.resident, () => setResidentOnly((v) => !v), 'bg-emerald-600 text-white border-emerald-600')}
      </div>

      {msg && (
        <div className="p-2.5 rounded-lg bg-amber-50 text-amber-800 text-xs font-semibold flex flex-wrap items-center gap-2">
          <span>{msg}</span>
          {dupGuest && (
            <button
              onClick={() => { openDetail(dupGuest.id); setDupGuest(null); setMsg(''); }}
              className="px-3 py-1 rounded-lg bg-amber-500 text-slate-950 font-extrabold cursor-pointer"
            >
              {ar ? 'افتح الملف الموجود' : 'Open the existing file'}
            </button>
          )}
        </div>
      )}
      {loadError && (
        <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 text-rose-800 dark:text-rose-200 text-xs font-bold flex flex-wrap items-center gap-2">
          <span>{loadError}</span>
          <button onClick={() => load()} className="px-3 py-1 rounded-lg bg-rose-600 text-white font-extrabold cursor-pointer">
            {ar ? 'إعادة المحاولة' : 'Retry'}
          </button>
        </div>
      )}

      {canManageGuests && (
      <form onSubmit={createGuest} className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3 grid grid-cols-1 sm:grid-cols-6 gap-2 text-xs">
        <input ref={guestNameArRef} type="text" value={fullNameAr} onChange={(e) => setFullNameAr(e.target.value)} placeholder={ar ? 'الاسم بالعربية' : 'Arabic Name'} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800" required />
        <input type="text" value={fullName} onChange={(e) => setFullName(e.target.value)} placeholder={ar ? 'الاسم بالإنجليزية' : 'English Name'} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800" />
        <input type="text" dir="ltr" inputMode="numeric" value={idNumber} onChange={(e) => setIdNumber(e.target.value)} placeholder={ar ? 'رقم الهوية / الجواز' : 'ID / Passport #'} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800" />
        <input type="text" value={nationality} onChange={(e) => setNationality(e.target.value)} placeholder={ar ? 'الجنسية' : 'Nationality'} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800" />
        <input type="text" dir="ltr" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder={ar ? 'الهاتف' : 'Phone'} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800" />
        <button className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-bold flex items-center justify-center gap-1">
          <Plus className="w-3.5 h-3.5" /> {ar ? 'إضافة نزيل' : 'Add Guest'}
        </button>
      </form>
      )}

      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 dark:bg-slate-800/70">
            <tr>
              <th className="p-2.5 text-start">{ar ? 'الكود' : 'Code'}</th>
              <th className="p-2.5 text-start">{ar ? 'الاسم' : 'Name'}</th>
              <th className="p-2.5 text-start">{ar ? 'الهوية' : 'ID Number'}</th>
              <th className="p-2.5 text-start">{ar ? 'الهاتف' : 'Phone'}</th>
              {/* Program item 11 (GAP §11): identity-document column. */}
              <th className="p-2.5 text-start">{ar ? 'وثائق الهوية' : 'ID Documents'}</th>
              <th className="p-2.5 text-start">{ar ? 'الإقامات' : 'Stays'}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {loading && (
              <tr><td colSpan={6} className="p-4 text-center text-slate-500 font-bold">{ar ? 'جارٍ التحميل…' : 'Loading…'}</td></tr>
            )}
            {!loading && guests.length === 0 && (
              <tr><td colSpan={6} className="p-4 text-center text-slate-500 font-bold">
                {q.trim() || vipOnly || blacklistOnly || residentOnly || docFilter !== 'ALL'
                  ? (ar ? 'لا يوجد نزيل مطابق لهذا البحث والفلاتر — جرّب الاسم أو الرقم القومي أو الهاتف أو كود النزيل، أو ألغِ فلترًا.' : 'No guest matches this search and filters.')
                  : (ar ? 'لا يوجد نزلاء بعد.' : 'No guests yet.')}
              </td></tr>
            )}
            {!loading && guests.map((g) => {
              const docMeta = GUEST_DOC_STATUS_META[g.doc_status ?? 'NO_DOC'];
              return (
              <tr key={g.id} onClick={() => openDetail(g.id)} className="cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/40">
                <td className="p-2.5 font-mono font-bold">{g.guest_code}</td>
                <td className="p-2.5 font-semibold">
                  {g.full_name_ar || g.full_name}
                  {isResident(g) && (
                    <span className="ms-1 px-1.5 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 font-extrabold text-[10px] whitespace-nowrap">
                      {ar ? `مقيم حاليًا${g.current_room_number ? ` — غرفة ${g.current_room_number}` : ''}` : `Resident${g.current_room_number ? ` — room ${g.current_room_number}` : ''}`}
                    </span>
                  )}
                  {g.is_blacklisted ? (
                    <span className="ms-1 px-1.5 py-0.5 rounded-full bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-300 font-extrabold text-[10px] whitespace-nowrap" title={g.blacklist_reason || ''}>
                      ⚠ {ar ? 'قائمة سوداء' : 'Blacklist'}
                    </span>
                  ) : null}
                  {g.vip_level && g.vip_level !== 'STANDARD' ? (
                    <span className="ms-1 px-1.5 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-200 font-extrabold text-[10px] whitespace-nowrap" title={g.vip_reason || ''}>
                      {g.vip_level === 'VIP' ? 'VIP' : ar ? 'ذهبي' : 'Gold'}
                    </span>
                  ) : null}
                </td>
                <td className="p-2.5 font-mono" dir="ltr">{g.id_number}</td>
                <td className="p-2.5" dir="ltr">{g.phone}</td>
                <td className="p-2.5">
                  <span className={`px-2 py-0.5 rounded-full font-bold whitespace-nowrap ${docMeta.cls}`}>
                    {g.doc_status === 'HAS_DOC' && <FileCheck className="w-3 h-3 inline -mt-0.5" />}{' '}
                    {ar ? docMeta.labelAr : docMeta.labelEn}
                  </span>
                </td>
                <td className="p-2.5">{g.total_stays}</td>
              </tr>
              );
            })}
          </tbody>
        </table>
        <div className="p-2 border-t border-slate-200 dark:border-slate-800">
          <Pagination page={page} totalPages={totalPages} onPage={setPage} total={total} perPage={guestsPerPage} lang={lang} />
        </div>
      </div>

      {canMerge && (
        <form onSubmit={doMerge} className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3 flex flex-wrap items-center gap-2 text-xs">
          <GitMerge className="w-4 h-4 text-rose-500" />
          <span className="font-bold">{ar ? 'دمج ملفات مكررة (صلاحية خاصة):' : 'Merge Duplicate Profiles:'}</span>
          <MergeGuestPicker lang={lang} placeholder={ar ? 'ابحث عن الملف المكرر (المصدر)' : 'Search source duplicate'} picked={mergeSrc} onPick={setMergeSrc} />
          <MergeGuestPicker lang={lang} placeholder={ar ? 'ابحث عن الملف الأساسي (الهدف)' : 'Search target primary'} picked={mergeTgt} onPick={setMergeTgt} />
          <input type="text" value={mergeReason} onChange={(e) => setMergeReason(e.target.value)} placeholder={ar ? 'سبب الدمج' : 'Merge reason'} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800" required />
          <button disabled={mergeBusy} className="px-3 py-1.5 rounded-lg bg-rose-600 text-white font-bold disabled:opacity-50">{ar ? 'معاينة الدمج قبل التنفيذ' : 'Preview merge'}</button>
        </form>
      )}

      {/* Batch C: guest card = centered popup with tabs (never a side
          drawer): profile/documents, stays history, money — quick
          actions on top. No scrolling on desktop: each tab paginates. */}
      {selected && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-2 sm:p-4" onClick={closeDetail}>
          <div
            className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xl w-full max-w-3xl max-h-[94dvh] flex flex-col text-xs"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-label={ar ? 'ملف النزيل' : 'Guest file'}
          >
            <div className="p-3 sm:p-4 border-b border-slate-200 dark:border-slate-800 space-y-2">
              <div className="flex flex-wrap justify-between items-start gap-2">
                <div className="min-w-0">
                  <div className="font-extrabold text-base truncate">{selected.guest.full_name_ar || selected.guest.full_name}</div>
                  <div className="text-slate-500">
                    {selected.guest.guest_code} • {selected.guest.nationality || '—'} • <span dir="ltr">{selected.guest.id_number || '—'}</span>
                    {selected.guest.phone ? <> • <span dir="ltr">{selected.guest.phone}</span></> : null}
                  </div>
                  <div className="flex flex-wrap gap-1 mt-1">
                    {(() => {
                      const detailMeta = GUEST_DOC_STATUS_META[selected.guest.doc_status ?? computeGuestDocStatus(guestDocs.map((d) => d.status))];
                      return (
                        <span className={`px-2 py-0.5 rounded-full font-bold ${detailMeta.cls}`}>
                          {ar ? `وثائق الهوية: ${detailMeta.labelAr}` : `ID documents: ${detailMeta.labelEn}`}
                        </span>
                      );
                    })()}
                    {isResident(selected.guest) && (
                      <span className="px-2 py-0.5 rounded-full font-bold bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300">
                        {ar ? `مقيم حاليًا${selected.guest.current_room_number ? ` — غرفة ${selected.guest.current_room_number}` : ''}` : 'Currently resident'}
                      </span>
                    )}
                    {selected.guest.vip_level && selected.guest.vip_level !== 'STANDARD' && (
                      <span className="px-2 py-0.5 rounded-full font-bold bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-200">
                        {selected.guest.vip_level === 'VIP' ? 'VIP' : ar ? 'ذهبي' : 'Gold'}
                        {selected.guest.vip_reason ? ` — ${selected.guest.vip_reason}` : ''}
                      </span>
                    )}
                  </div>
                </div>
                <button onClick={closeDetail} className="px-2.5 py-1.5 rounded-lg border font-extrabold cursor-pointer">✕</button>
              </div>
              {selected.guest.is_blacklisted ? (
                <div className="p-2.5 rounded-xl border border-red-300 dark:border-red-700 bg-red-50 dark:bg-red-950/50 text-red-800 dark:text-red-200">
                  <span className="font-extrabold">⚠ {ar ? 'تحذير: هذا الضيف في القائمة السوداء' : 'Warning: this guest is blacklisted'}</span>
                  {' — '}{ar ? 'السبب: ' : 'Reason: '}{selected.guest.blacklist_reason || (ar ? 'بدون سبب مسجل — راجع المدير' : 'No reason on file — check with the manager')}
                </div>
              ) : null}
              {/* Quick actions */}
              <div className="flex flex-wrap gap-1.5">
                {canCreateBooking && onNavigate && (
                  <button
                    onClick={() => { const gid = selected.guest.id; closeDetail(); onNavigate('reservations', `new-booking:guest:${gid}`); }}
                    className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white font-bold flex items-center gap-1 cursor-pointer"
                  >
                    <CalendarPlus className="w-3.5 h-3.5" /> {ar ? 'حجز جديد' : 'New booking'}
                  </button>
                )}
                {canScanId && (
                  <button
                    onClick={() => { setOcrGuestId(selected.guest.id); setOcrOpen(true); }}
                    className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-bold flex items-center gap-1 cursor-pointer"
                  >
                    <ScanText className="w-3.5 h-3.5" /> {ar ? 'مسح بطاقة' : 'Scan ID'}
                  </button>
                )}
                {waLink && (
                  <a href={waLink} target="_blank" rel="noreferrer" className="px-3 py-1.5 rounded-lg bg-emerald-500 text-white font-bold flex items-center gap-1">
                    <MessageCircle className="w-3.5 h-3.5" /> {ar ? 'واتساب' : 'WhatsApp'}
                  </a>
                )}
                <button
                  onClick={() => setDocsGuestId(selected.guest.id)}
                  className="px-3 py-1.5 rounded-lg bg-slate-900 text-white font-bold flex items-center gap-1 cursor-pointer"
                >
                  <Printer className="w-3.5 h-3.5" /> {ar ? 'طباعة الوثيقة' : 'Print document'}
                </button>
              </div>
              {/* Tabs */}
              <div className="flex gap-1 pt-1">
                {([
                  { key: 'profile' as DetailTab, label: ar ? 'الملف والوثائق' : 'Profile & documents' },
                  { key: 'stays' as DetailTab, label: ar ? `الإقامات (${selected.staysTotal})` : `Stays (${selected.staysTotal})` },
                  { key: 'money' as DetailTab, label: ar ? 'الفلوس' : 'Money' }
                ]).map((t) => (
                  <button
                    key={t.key}
                    onClick={() => setDetailTab(t.key)}
                    className={`px-3 py-1.5 rounded-lg font-extrabold cursor-pointer border ${detailTab === t.key ? 'bg-amber-500 text-slate-950 border-amber-500' : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700'}`}
                  >
                    {t.label}
                    {t.key === 'money' && moneyDueTotal > 0.01 && (
                      <span className="ms-1 px-1.5 py-0.5 rounded-full bg-rose-600 text-white text-[10px]">{ar ? 'عليه مستحق' : 'Due'}</span>
                    )}
                  </button>
                ))}
              </div>
            </div>

            <div className="p-3 sm:p-4 overflow-y-auto lg:overflow-hidden">
              {detailTab === 'profile' && (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                  <div className="space-y-2">
                    {/* Batch B: marital status + spouse name in the guest file.
                        Shown always; empty marital = «غير مسجلة» (never required). */}
                    <div className="grid grid-cols-2 gap-2">
                      <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800">
                        <div className="text-slate-500">{ar ? 'الحالة الاجتماعية' : 'Marital status'}</div>
                        <div className="font-extrabold text-sm pt-0.5">
                          {selected.guest.marital_status?.trim() ? selected.guest.marital_status : (ar ? 'غير مسجلة' : 'Not recorded')}
                        </div>
                      </div>
                      <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800">
                        <div className="text-slate-500">{ar ? 'اسم الزوج/الزوجة' : 'Spouse name'}</div>
                        <div className="font-extrabold text-sm pt-0.5 break-words">
                          {selected.guest.spouse_full_name?.trim() ? selected.guest.spouse_full_name : '—'}
                        </div>
                      </div>
                      <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800">
                        <div className="text-slate-500">{ar ? 'الهاتف' : 'Phone'}</div>
                        <div className="font-extrabold text-sm pt-0.5" dir="ltr">{selected.guest.phone || '—'}</div>
                      </div>
                      <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800">
                        <div className="text-slate-500">{ar ? 'البريد' : 'Email'}</div>
                        <div className="font-extrabold text-sm pt-0.5 break-all" dir="ltr">{selected.guest.email || '—'}</div>
                      </div>
                      <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800">
                        <div className="text-slate-500">{ar ? 'نوع الوثيقة' : 'Document type'}</div>
                        <div className="font-extrabold text-sm pt-0.5">{ar ? (DOC_TYPE_AR[selected.guest.document_type] || selected.guest.document_type || '—') : (selected.guest.document_type || '—')}</div>
                      </div>
                      <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800">
                        <div className="text-slate-500">{ar ? 'الزيارات / آخر زيارة' : 'Visits / last visit'}</div>
                        <div className="font-extrabold text-sm pt-0.5">
                          {selected.guest.total_stays} • <span dir="ltr">{fmtDate(selected.guest.last_visit)}</span>
                        </div>
                      </div>
                    </div>
                    <div className="text-slate-500 font-semibold">
                      {ar ? 'أنشأ السجل: ' : 'Created by: '}<span className="text-slate-700 dark:text-slate-200 font-bold">{selected.guest.created_by_name ?? '—'}</span>
                    </div>
                    {canSetFlags && (
                      <GuestFlagsForm
                        key={selected.guest.id}
                        guest={selected.guest}
                        lang={lang}
                        onSaved={() => { load(); openDetail(selected.guest.id, selected.staysPage, true); }}
                      />
                    )}
                  </div>
                  <div className="space-y-2">
                    <div className="font-extrabold">{ar ? `مستندات النزيل (${guestDocs.length})` : `Guest documents (${guestDocs.length})`}</div>
                    {guestDocs.length === 0 ? (
                      <div className="text-slate-500">{ar ? 'لا توجد مستندات محفوظة بعد — امسح بطاقة النزيل من زر «مسح بطاقة» أعلاه.' : 'No saved documents yet — scan the guest’s card with the “Scan ID” button above.'}</div>
                    ) : (
                      <>
                        {paginate(guestDocs, docsPage, 3).map((d) => (
                          <div key={d.id} className="p-2 rounded bg-slate-50 dark:bg-slate-800 flex justify-between items-center gap-2">
                            <span className="font-semibold">{ar ? (DOC_TYPE_AR[d.document_type] || d.document_type) : d.document_type} — {ar ? (DOC_STATUS_AR[d.status] || d.status) : d.status}</span>
                            <span className="text-slate-500" dir="ltr">{fmtDate(d.created_at)}</span>
                            {canViewPii && d.image_url && (
                              <GuestDocThumb docId={d.id} label={`${d.document_type} — ${d.status}`} onEnlarge={(url, label) => setDocLightbox({ url, label })} />
                            )}
                          </div>
                        ))}
                        <Pagination page={docsPage} totalPages={Math.max(1, Math.ceil(guestDocs.length / 3))} onPage={setDocsPage} total={guestDocs.length} perPage={3} lang={lang} />
                      </>
                    )}
                    <div className="font-extrabold pt-1">{ar ? `ملاحظات (${selected.notesTotal})` : `Notes (${selected.notesTotal})`}</div>
                    {canManageGuests && (
                    <form onSubmit={addNote} className="flex gap-2">
                      <select value={noteType} onChange={(e) => setNoteType(e.target.value)} className="px-2 py-1 rounded border bg-white dark:bg-slate-800">
                        <option value="NOTE">{ar ? NOTE_TYPE_AR.NOTE : 'NOTE'}</option>
                        <option value="PREFERENCE">{ar ? NOTE_TYPE_AR.PREFERENCE : 'PREFERENCE'}</option>
                        <option value="COMPLAINT">{ar ? NOTE_TYPE_AR.COMPLAINT : 'COMPLAINT'}</option>
                        <option value="REQUEST">{ar ? NOTE_TYPE_AR.REQUEST : 'REQUEST'}</option>
                      </select>
                      <input type="text" value={noteTitle} onChange={(e) => setNoteTitle(e.target.value)} placeholder={ar ? 'إضافة ملاحظة أو شكوى أو تفضيل...' : 'Add note/complaint...'} className="flex-1 min-w-0 px-2 py-1 rounded border bg-white dark:bg-slate-800" required />
                      <button className="px-2.5 py-1 rounded bg-slate-900 text-white flex items-center gap-1 cursor-pointer"><MessageSquarePlus className="w-3.5 h-3.5" /></button>
                    </form>
                    )}
                    {selected.notes.length === 0 ? (
                      <div className="text-slate-500">{ar ? 'لا ملاحظات بعد.' : 'No notes yet.'}</div>
                    ) : (
                      <>
                        {paginate(selected.notes, notesPage, 3).map((n) => (
                          <div key={n.id} className="p-2 rounded border border-slate-200 dark:border-slate-700">
                            <span className="font-bold text-amber-600">[{ar ? (NOTE_TYPE_AR[n.note_type] || n.note_type) : n.note_type}]</span> {n.title}
                            <span className="text-slate-400 ms-2" dir="ltr">{fmtDate(n.created_at)}</span>
                          </div>
                        ))}
                        <Pagination page={notesPage} totalPages={Math.max(1, Math.ceil(selected.notes.length / 3))} onPage={setNotesPage} total={selected.notes.length} perPage={3} lang={lang} />
                        {selected.notesTotal > selected.notes.length && (
                          <div className="text-slate-500 font-semibold">{ar ? `عرض أحدث ${selected.notes.length} من ${selected.notesTotal} ملاحظة.` : `Showing latest ${selected.notes.length} of ${selected.notesTotal} notes.`}</div>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )}

              {detailTab === 'stays' && (
                <div className="space-y-2">
                  {selected.stays.length === 0 ? (
                    <div className="text-slate-500 font-semibold text-center py-6">{ar ? 'لا إقامات لهذا النزيل بعد.' : 'No stays for this guest yet.'}</div>
                  ) : (
                    selected.stays.map((s) => (
                      <div key={s.id} className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800 flex flex-wrap justify-between gap-2">
                        <span className="font-bold">{s.booking_number} — {ar ? 'غرفة' : 'Room'} #{s.room_number}</span>
                        <span><span dir="ltr">{fmtDate(s.check_in_date)} → {fmtDate(s.check_out_date)}</span> ({ar ? (STAY_STATUS_AR[s.status] || s.status) : s.status})</span>
                      </div>
                    ))
                  )}
                  <Pagination
                    page={selected.staysPage}
                    totalPages={selected.staysTotalPages}
                    onPage={(p) => openDetail(selected.guest.id, p, true)}
                    total={selected.staysTotal}
                    perPage={selected.staysPerPage}
                    lang={lang}
                  />
                </div>
              )}

              {detailTab === 'money' && (
                <div className="space-y-3">
                  {selected.money.byCurrency.length === 0 && selected.money.credit.balance <= 0.01 && selected.money.credit.pendingTopUp <= 0.01 ? (
                    <div className="text-slate-500 font-semibold text-center py-6">{ar ? 'لا حجوزات ولا رصيد ائتماني لهذا النزيل بعد.' : 'No bookings or credit for this guest yet.'}</div>
                  ) : (
                    <>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        {selected.money.byCurrency.map((t) => (
                          <div key={t.currency} className="p-3 rounded-xl border border-slate-200 dark:border-slate-700 space-y-1">
                            <div className="flex justify-between items-center">
                              <span className="font-extrabold">{ar ? `حجوزاته (${t.bookings})` : `Bookings (${t.bookings})`} — {t.currency}</span>
                              <span className={`font-extrabold text-sm ${t.guestDue > 0.01 ? 'text-rose-600' : 'text-emerald-600'}`}>
                                {t.guestDue > 0.01 ? (ar ? `المستحق عليه ${fmtMoney(t.guestDue, t.currency)}` : `Due ${fmtMoney(t.guestDue, t.currency)}`) : (ar ? 'لا مستحق عليه' : 'Nothing due')}
                              </span>
                            </div>
                            <div className="flex justify-between"><span className="text-slate-500">{ar ? 'إجمالي الحجوزات' : 'Bookings total'}</span><b>{fmtMoney(t.totalAmount, t.currency)}</b></div>
                            <div className="flex justify-between"><span className="text-slate-500">{ar ? 'محصّل مؤكد (معتمد)' : 'Confirmed collected'}</span><b className="text-emerald-600">{fmtMoney(t.approvedCollected, t.currency)}</b></div>
                            {(t.creditSpendApproved > 0.01 || t.creditSpendPending > 0.01) && (
                              <div className="flex justify-between"><span className="text-slate-500">{ar ? 'مسدد من الرصيد الائتماني' : 'Settled from credit'}</span><b>{fmtMoney(t.creditSpendApproved + t.creditSpendPending, t.currency)}</b></div>
                            )}
                            {t.pendingAmount > 0.01 && (
                              <div className="flex justify-between items-center">
                                <span className="text-slate-500">{ar ? 'مدفوع بانتظار التأكيد' : 'Paid, awaiting confirmation'}</span>
                                <span className="px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-200 font-extrabold">
                                  {ar ? 'معلّق' : 'Pending'} {fmtMoney(t.pendingAmount, t.currency)}
                                </span>
                              </div>
                            )}
                            <div className="flex justify-between border-t border-slate-100 dark:border-slate-800 pt-1">
                              <span className="text-slate-500">{ar ? 'المستحق الرسمي (قبل المعلّق)' : 'Official due (before pending)'}</span>
                              <b>{fmtMoney(t.officialDue, t.currency)}</b>
                            </div>
                            {t.overpayment > 0.01 && (
                              <div className="flex justify-between"><span className="text-slate-500">{ar ? 'زيادة مدفوعة على الحجوزات' : 'Overpaid on bookings'}</span><b className="text-emerald-600">{fmtMoney(t.overpayment, t.currency)}</b></div>
                            )}
                          </div>
                        ))}
                        <div className="p-3 rounded-xl border border-emerald-200 dark:border-emerald-800 bg-emerald-50/60 dark:bg-emerald-950/30 space-y-1">
                          <div className="flex justify-between items-center">
                            <span className="font-extrabold">{ar ? 'رصيده الائتماني عندنا' : 'Credit balance with us'}</span>
                            <span className="font-extrabold text-sm text-emerald-700 dark:text-emerald-300">{fmtMoney(selected.money.credit.balance, selected.money.credit.currency)}</span>
                          </div>
                          <div className="flex justify-between"><span className="text-slate-500">{ar ? 'متاح للصرف الآن' : 'Available to spend'}</span><b>{fmtMoney(selected.money.credit.available, selected.money.credit.currency)}</b></div>
                          {selected.money.credit.pendingTopUp > 0.01 && (
                            <div className="flex justify-between items-center">
                              <span className="text-slate-500">{ar ? 'شحن بانتظار التأكيد' : 'Top-up awaiting confirmation'}</span>
                              <span className="px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-200 font-extrabold">
                                {ar ? 'معلّق' : 'Pending'} {fmtMoney(selected.money.credit.pendingTopUp, selected.money.credit.currency)}
                              </span>
                            </div>
                          )}
                          {selected.money.credit.reserved > 0.01 && (
                            <div className="flex justify-between"><span className="text-slate-500">{ar ? 'محجوز لعمليات معلّقة' : 'Reserved for pending operations'}</span><b>{fmtMoney(selected.money.credit.reserved, selected.money.credit.currency)}</b></div>
                          )}
                        </div>
                      </div>
                      <div className="font-extrabold">{ar ? 'تفصيل كل حجز' : 'Per-booking breakdown'}</div>
                      {paginate(selected.money.bookings, moneyPage, 4).map((b) => (
                        <div key={b.bookingId} className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800 flex flex-wrap justify-between gap-x-3 gap-y-1">
                          <span className="font-bold">{b.bookingNumber} <span className="text-slate-500 font-semibold">({ar ? (STAY_STATUS_AR[b.status] || b.status) : b.status})</span></span>
                          <span>{ar ? 'الإجمالي' : 'Total'} <b>{fmtMoney(b.totalAmount, b.currency)}</b></span>
                          <span>{ar ? 'محصّل مؤكد' : 'Collected'} <b className="text-emerald-600">{fmtMoney(b.approvedCollected, b.currency)}</b></span>
                          {b.pendingAmount > 0.01 && (
                            <span className="px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-200 font-extrabold">
                              {ar ? 'معلّق' : 'Pending'} {fmtMoney(b.pendingAmount, b.currency)}
                            </span>
                          )}
                          <span className={b.guestDue > 0.01 ? 'font-extrabold text-rose-600' : 'font-extrabold text-emerald-600'}>
                            {b.guestDue > 0.01 ? (ar ? `المستحق ${fmtMoney(b.guestDue, b.currency)}` : `Due ${fmtMoney(b.guestDue, b.currency)}`) : (ar ? 'مسدد' : 'Settled')}
                          </span>
                        </div>
                      ))}
                      <Pagination page={moneyPage} totalPages={Math.max(1, Math.ceil(selected.money.bookings.length / 4))} onPage={setMoneyPage} total={selected.money.bookings.length} perPage={4} lang={lang} />
                      <div className="text-slate-500 font-semibold">
                        {ar
                          ? 'المعلّق يقلل المستحق على النزيل لكنه لا يُحسب محصّلًا رسميًا إلا بعد اعتماد المدير. الحجوزات الملغاة لا تدخل في الحساب.'
                          : 'Pending reduces what the guest owes but is not officially collected until manager approval. Cancelled bookings are excluded.'}
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Batch A: merge preview popup — nothing moves until the
          explicit confirmation below is checked and pressed. */}
      {mergePreview && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={() => setMergePreview(null)}>
          <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xl max-w-lg w-full max-h-[85dvh] flex flex-col text-xs" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between p-3 border-b border-slate-200 dark:border-slate-800">
              <div className="font-extrabold text-sm">{ar ? 'معاينة الدمج — راجع قبل التنفيذ' : 'Merge preview'}</div>
              <button onClick={() => setMergePreview(null)} className="px-2 py-1 rounded border font-bold cursor-pointer">✕</button>
            </div>
            <div className="overflow-y-auto p-3 space-y-2">
              <div className="font-bold">
                {mergePreview.source.guest_code} — {mergePreview.source.full_name_ar || mergePreview.source.full_name}
                {' ← '}
                {mergePreview.target.guest_code} — {mergePreview.target.full_name_ar || mergePreview.target.full_name}
                <span className="text-slate-500 font-semibold"> {ar ? '(المصدر يختفي ويبقى الأساسي)' : ''}</span>
              </div>
              {mergePreview.warningsAr.map((w) => (
                <div key={w} className="p-2 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200 font-bold">{w}</div>
              ))}
              <div className="font-extrabold">{ar ? 'الذي سينتقل للملف الأساسي:' : 'What moves:'}</div>
              <div className="grid grid-cols-2 gap-1">
                {mergePreview.moves.filter((m) => m.count > 0).map((m) => (
                  <div key={m.key} className="p-1.5 rounded bg-slate-50 dark:bg-slate-800">
                    {m.labelAr}: <b>{m.count}</b>{m.amount !== null ? ` (${m.amount})` : ''}
                  </div>
                ))}
                {mergePreview.stayGuests.count > 0 && (
                  <div className="p-1.5 rounded bg-slate-50 dark:bg-slate-800">
                    {ar ? 'روابط إقامة/مرافقين' : 'Stay links'}: <b>{mergePreview.stayGuests.count}</b>
                    {mergePreview.stayGuests.duplicates > 0 ? ` (${mergePreview.stayGuests.duplicates} مكررة ستُدمج)` : ''}
                  </div>
                )}
              </div>
              <div className="p-2 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 font-bold">
                {ar
                  ? `الرصيد الائتماني: المصدر ${mergePreview.credit.source.balance} + الأساسي ${mergePreview.credit.target.balance} = ${mergePreview.credit.combinedBalance} ${mergePreview.credit.source.currency} بعد الدمج`
                  : `Credit after merge: ${mergePreview.credit.combinedBalance}`}
              </div>
              <div className={mergePreview.blacklist.result ? 'font-extrabold text-rose-600' : 'font-semibold'}>
                {mergePreview.blacklist.result
                  ? (ar ? `القائمة السوداء: الملف الأساسي سيبقى محظورًا بعد الدمج${mergePreview.blacklist.resultReason ? ` — السبب: ${mergePreview.blacklist.resultReason}` : ''}` : 'Blacklist survives the merge')
                  : (ar ? 'القائمة السوداء: لا يوجد حظر على أي من الملفين' : 'No blacklist')}
              </div>
              {mergePreview.conflicts.length > 0 && (
                <div>
                  <div className="font-extrabold">{ar ? 'تعارضات (تبقى قيمة الأساسي):' : 'Conflicts:'}</div>
                  {mergePreview.conflicts.map((c) => (
                    <div key={c.field} className="p-1.5 rounded bg-slate-50 dark:bg-slate-800 mt-1">
                      {c.labelAr}: المصدر «{c.source}» / الأساسي «{c.target}» — {c.resolutionAr}
                    </div>
                  ))}
                </div>
              )}
              {mergePreview.fills.length > 0 && (
                <div className="font-semibold">{ar ? 'حقول فارغة في الأساسي ستُملأ من المصدر: ' : 'Filled from source: '}{mergePreview.fills.map((f) => f.labelAr).join('، ')}</div>
              )}
              <label className="flex items-center gap-2 font-extrabold cursor-pointer pt-1">
                <input type="checkbox" checked={mergeConfirmed} onChange={(e) => setMergeConfirmed(e.target.checked)} className="w-4 h-4 accent-rose-600" />
                {ar ? 'راجعت المعاينة وأؤكد تنفيذ الدمج' : 'I reviewed the preview and confirm the merge'}
              </label>
            </div>
            <div className="flex gap-2 p-3 border-t border-slate-200 dark:border-slate-800">
              <button disabled={!mergeConfirmed || mergeBusy} onClick={confirmMerge} className="px-3 py-1.5 rounded bg-rose-600 text-white font-bold disabled:opacity-40 cursor-pointer">
                {ar ? 'تنفيذ الدمج الآن' : 'Execute merge'}
              </button>
              <button onClick={() => setMergePreview(null)} className="px-3 py-1.5 rounded border font-bold cursor-pointer">
                {ar ? 'إلغاء — لا تغيّر شيئًا' : 'Cancel'}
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
            className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xl max-w-lg w-full max-h-[80dvh] flex flex-col text-xs"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between p-3 border-b border-slate-200 dark:border-slate-800">
              <div className="flex items-center gap-2 font-extrabold text-sm">
                <FileWarning className="w-4 h-4 text-amber-500" />
                {ar ? `مسودات معلقة (${pendingTotal})` : `Pending drafts (${pendingTotal})`}
              </div>
              <button onClick={() => setDraftsOpen(false)} className="px-2 py-1 rounded border font-bold cursor-pointer">✕</button>
            </div>
            <div className="overflow-y-auto p-3 space-y-2">
              {pendingDocs.length === 0 ? (
                <div className="text-slate-500 font-semibold text-center py-4">
                  {ar ? 'لا توجد مسودات معلقة — كل المسحات تمت مراجعتها.' : 'No pending drafts — every scan has been reviewed.'}
                </div>
              ) : (
                pendingDocs.map((d) => (
                  <div key={d.id} className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-bold truncate">
                        #{d.id} • {ar ? (DOC_TYPE_AR[d.document_type] || d.document_type) : d.document_type} — {d.guest_name || (ar ? 'بدون نزيل' : 'No guest yet')}
                      </div>
                      <div className="text-slate-500">
                        {d.scanned_by_name} • <span dir="ltr">{fmtDate(d.created_at)}</span> • {ar ? `ثقة ${d.overall_confidence}%` : `confidence ${d.overall_confidence}%`}
                      </div>
                    </div>
                    {canReviewDocs && onNavigate && (
                      <button
                        onClick={() => { setDraftsOpen(false); onNavigate('ocr', `review-doc:${d.id}`); }}
                        className="px-2.5 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-bold cursor-pointer shrink-0"
                      >
                        {ar ? 'مراجعة' : 'Review'}
                      </button>
                    )}
                  </div>
                ))
              )}
              {pendingTotal > pendingDocs.length && (
                <div className="text-slate-500 font-semibold text-center">
                  {ar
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

      {/* Single-guest document print (reprint from the guest popup). */}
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
