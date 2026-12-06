import React, { useEffect, useRef, useState } from 'react';
import { Users, Plus, GitMerge, MessageSquarePlus, ScanText, Printer } from 'lucide-react';
import type { Lang, UserSession } from '../types';
import { apiFetch, getStoredToken } from '../lib/api';
import { Pagination, paginate, usePagination, useViewportPerPage } from '../components/Pagination';
import { OcrScanModal, type OcrConfirmedGuest } from '../components/OcrScanModal';
import { StayDocumentsModal } from '../components/StayDocumentsModal';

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
  total_stays: number;
}

export const GuestsPage: React.FC<{ lang: Lang; user: UserSession; refreshSignal: number; initialAction?: string | null; onActionConsumed?: () => void }> = ({ lang, user, refreshSignal, initialAction, onActionConsumed }) => {
  const [guests, setGuests] = useState<GuestRow[]>([]);
  const [q, setQ] = useState('');
  // No scrolling: 10 guests per page, numbered pages.
  const guestsPerPage = useViewportPerPage(10, 8, 6);
  const guestsPager = usePagination(guests.length, guestsPerPage, q);
  const pageGuests = paginate(guests, guestsPager.page, guestsPerPage);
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
  const [msg, setMsg] = useState('');
  // Track 4 OCR (WP-6): scan an ID/passport into a guest profile.
  const [ocrOpen, setOcrOpen] = useState(false);
  const [ocrGuestId, setOcrGuestId] = useState<number | null>(null);
  const canScanId = user.permissions.includes('ocr.scan');
  // Stay documents print ("طباعة وثيقة النزيل") — single-guest reprint.
  const [docsGuestId, setDocsGuestId] = useState<number | null>(null);

  const handleOcrLinked = (g: OcrConfirmedGuest) => {
    load();
    if (g.guestId) openDetail(g.guestId);
  };

  const canMerge = user.permissions.includes('guests.merge');

  const load = async () => {
    const res = await apiFetch<{ guests: GuestRow[] }>(`/api/guests?q=${encodeURIComponent(q)}`);
    setGuests(res.guests);
  };

  useEffect(() => {
    load();
  }, [q, refreshSignal]);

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
    const res = await apiFetch<NonNullable<typeof selected>>(`/api/guests/${id}`);
    setSelected(res);
    setGuestDocs([]);
    try {
      const d = await apiFetch<{ documents: typeof guestDocs }>(`/api/ocr/documents?guestId=${id}`);
      setGuestDocs(d.documents || []);
    } catch {
      setGuestDocs([]);
    }
  };

  /** PII image view: fetch with the Bearer token, open a blob URL, revoke it. Never ?token= in a URL. */
  const viewGuestDoc = async (id: number) => {
    try {
      const token = getStoredToken();
      const res = await fetch(`/api/ocr/image/${id}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      });
      if (!res.ok) throw new Error(lang === 'ar' ? 'تعذّر عرض صورة المستند' : 'Could not view the document image');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      window.open(url, '_blank', 'noopener');
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err) {
      setMsg((err as Error).message);
    }
  };

  const createGuest = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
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
      setMsg((err as Error).message);
    }
  };

  const addNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    await apiFetch(`/api/guests/${selected.guest.id}/notes`, {
      method: 'POST',
      body: JSON.stringify({ noteType, title: noteTitle })
    });
    setNoteTitle('');
    openDetail(selected.guest.id);
  };

  const doMerge = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
    try {
      await apiFetch('/api/guests/merge', {
        method: 'POST',
        body: JSON.stringify({ sourceGuestId: Number(mergeSrc), targetGuestId: Number(mergeTgt), reason: mergeReason })
      });
      setMsg(lang === 'ar' ? 'تم دمج ملفات النزلاء بنجاح' : 'Guest profiles merged');
      setMergeReason('');
      load();
    } catch (err) {
      setMsg((err as Error).message);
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
        {canScanId && (
          <button
            onClick={() => { setOcrGuestId(null); setOcrOpen(true); }}
            className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-bold flex items-center gap-1.5 cursor-pointer text-xs"
          >
            <ScanText className="w-4 h-4" /> {lang === 'ar' ? 'مسح بطاقة / جواز (OCR)' : 'Scan ID (OCR)'}
          </button>
        )}
      </div>

      {msg && <div className="p-2.5 rounded-lg bg-amber-50 text-amber-800 text-xs font-semibold">{msg}</div>}

      <form onSubmit={createGuest} className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3 grid grid-cols-1 sm:grid-cols-6 gap-2 text-xs">
        <input ref={guestNameArRef} type="text" value={fullNameAr} onChange={(e) => setFullNameAr(e.target.value)} placeholder={lang === 'ar' ? 'الاسم بالعربية' : 'Arabic Name'} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800" required />
        <input type="text" value={fullName} onChange={(e) => setFullName(e.target.value)} placeholder={lang === 'ar' ? 'الاسم بالإنجليزية' : 'English Name'} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800" />
        <input type="text" value={idNumber} onChange={(e) => setIdNumber(e.target.value)} placeholder={lang === 'ar' ? 'رقم الهوية / الجواز' : 'ID / Passport #'} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800" />
        <input type="text" value={nationality} onChange={(e) => setNationality(e.target.value)} placeholder={lang === 'ar' ? 'الجنسية' : 'Nationality'} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800" />
        <input type="text" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder={lang === 'ar' ? 'الهاتف' : 'Phone'} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800" />
        <button className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-bold flex items-center justify-center gap-1">
          <Plus className="w-3.5 h-3.5" /> {lang === 'ar' ? 'إضافة نزيل' : 'Add Guest'}
        </button>
      </form>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className={`${selected ? 'lg:col-span-7' : 'lg:col-span-12'} bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-x-auto`}>
          <table className="w-full text-xs">
            <thead className="bg-slate-50 dark:bg-slate-800/70">
              <tr>
                <th className="p-2.5 text-start">{lang === 'ar' ? 'الكود' : 'Code'}</th>
                <th className="p-2.5 text-start">{lang === 'ar' ? 'الاسم' : 'Name'}</th>
                <th className="p-2.5 text-start">{lang === 'ar' ? 'الهوية' : 'ID Number'}</th>
                <th className="p-2.5 text-start">{lang === 'ar' ? 'الهاتف' : 'Phone'}</th>
                <th className="p-2.5 text-start">{lang === 'ar' ? 'الإقامات' : 'Stays'}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {pageGuests.map((g) => (
                <tr key={g.id} onClick={() => openDetail(g.id)} className="cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/40">
                  <td className="p-2.5 font-mono font-bold">{g.guest_code}</td>
                  <td className="p-2.5 font-semibold">{g.full_name_ar || g.full_name}</td>
                  <td className="p-2.5 font-mono">{g.id_number}</td>
                  <td className="p-2.5">{g.phone}</td>
                  <td className="p-2.5">{g.total_stays}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="p-2 border-t border-slate-200 dark:border-slate-800">
            <Pagination page={guestsPager.page} totalPages={guestsPager.totalPages} onPage={guestsPager.setPage} total={guests.length} perPage={guestsPerPage} lang={lang} />
          </div>
        </div>

        {selected && (
          <div className="lg:col-span-5 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-3 text-xs">
            <div className="flex justify-between items-center border-b pb-2">
              <div>
                <div className="font-extrabold text-sm">{selected.guest.full_name_ar || selected.guest.full_name}</div>
                <div className="text-slate-500">{selected.guest.guest_code} • {selected.guest.nationality} • {selected.guest.id_number}</div>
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
            <div className="font-bold">{lang === 'ar' ? 'الإقامات السابقة والحالية:' : 'Stays History:'}</div>
            {selected.stays.map((s) => (
              <div key={s.id} className="p-2 rounded bg-slate-50 dark:bg-slate-800 flex justify-between">
                <span>{s.booking_number} — #{s.room_number}</span>
                <span>{s.check_in_date} → {s.check_out_date} ({s.status})</span>
              </div>
            ))}
            <div className="font-bold pt-1">{lang === 'ar' ? 'مستندات النزيل (البطاقات المقصوصة المحفوظة):' : 'Guest documents (saved cropped cards):'}</div>
            {guestDocs.length === 0 ? (
              <div className="text-slate-500">{lang === 'ar' ? 'لا توجد مستندات محفوظة بعد — امسح بطاقة النزيل من زر «مسح بطاقة» أعلاه.' : 'No saved documents yet — scan the guest’s card with the “Scan ID” button above.'}</div>
            ) : (
              guestDocs.map((d) => (
                <div key={d.id} className="p-2 rounded bg-slate-50 dark:bg-slate-800 flex justify-between items-center gap-2">
                  <span className="font-semibold">{d.document_type} — {d.status}</span>
                  <span className="text-slate-500">{d.created_at}</span>
                  {canViewPii && d.image_url && (
                    <button onClick={() => viewGuestDoc(d.id)} className="px-2 py-1 rounded bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold cursor-pointer shrink-0">
                      {lang === 'ar' ? 'عرض الصورة' : 'View image'}
                    </button>
                  )}
                </div>
              ))
            )}
            <form onSubmit={addNote} className="flex gap-2 pt-2">
              <select value={noteType} onChange={(e) => setNoteType(e.target.value)} className="px-2 py-1 rounded border bg-white dark:bg-slate-800">
                <option value="NOTE">NOTE</option>
                <option value="PREFERENCE">PREFERENCE</option>
                <option value="COMPLAINT">COMPLAINT</option>
                <option value="REQUEST">REQUEST</option>
              </select>
              <input type="text" value={noteTitle} onChange={(e) => setNoteTitle(e.target.value)} placeholder={lang === 'ar' ? 'إضافة ملاحظة أو شكوى أو تفضيل...' : 'Add note/complaint...'} className="flex-1 px-2 py-1 rounded border bg-white dark:bg-slate-800" required />
              <button className="px-2.5 py-1 rounded bg-slate-900 text-white flex items-center gap-1"><MessageSquarePlus className="w-3.5 h-3.5" /></button>
            </form>
            {selected.notes.map((n) => (
              <div key={n.id} className="p-2 rounded border border-slate-200 dark:border-slate-700">
                <span className="font-bold text-amber-600">[{n.note_type}]</span> {n.title}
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
          <button className="px-3 py-1.5 rounded bg-rose-600 text-white font-bold">{lang === 'ar' ? 'تنفيذ الدمج' : 'Merge'}</button>
        </form>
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
    </div>
  );
};
