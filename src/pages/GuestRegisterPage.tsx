import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollText, Printer, FileSpreadsheet, Download, X, Search, CalendarDays } from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../types';
import { apiFetch, apiUrl, getStoredToken } from '../lib/api';
import { errMessage } from '../lib/errors';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';

/**
 * Official daily guest register (كشف نزلاء رسمي) — manager/reception
 * only (`guests.manage`, enforced on the server; this page also refuses
 * politely so a stale tab never shows a stuck loader).
 *
 * Date + scope (arrivals / departures / in-house / all), search and
 * nationality filters, server pagination, print-ready Arabic A4
 * (landscape) in a popup modal with signature lines, and CSV/Excel
 * export downloaded with the Authorization header — the token never
 * rides in a URL for a file that carries document numbers.
 */

type Scope = 'all' | 'arrivals' | 'departures' | 'in_house';

interface RegisterRow {
  stayId: number;
  bookingNumber: string;
  guestName: string;
  nationality: string;
  documentTypeAr: string;
  documentNumber: string;
  documentMasked: boolean;
  roomNumber: string;
  roomTypeAr: string;
  arrivalDate: string;
  departureDate: string;
  nights: number;
  companionsCount: number;
  companionNames: string[];
  statusAr: string;
  isTentative: boolean;
  movement: { arrival: boolean; departure: boolean; inHouse: boolean };
}

interface RegisterData {
  date: string;
  scope: Scope;
  hotelNameAr: string;
  hotelNameEn: string;
  generatedAt: string;
  counts: { arrivals: number; departures: number; inHouse: number; total: number; companions: number; persons: number };
  rows: RegisterRow[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

const SCOPES: Array<{ id: Scope; ar: string }> = [
  { id: 'all', ar: 'الكل' },
  { id: 'arrivals', ar: 'وصول اليوم' },
  { id: 'departures', ar: 'مغادرة اليوم' },
  { id: 'in_house', ar: 'المقيمون الليلة' },
];

const PAGE_SIZE = 12;

function todayInTimezone(timezone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone || 'Africa/Cairo',
      year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date());
    const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function fmtDateAr(iso: string): string {
  const d = new Date(`${iso}T12:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('ar-EG', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}

export const GuestRegisterPage: React.FC<{
  lang: Lang;
  user: UserSession;
  property: HotelProperty | null;
  refreshSignal: number;
}> = ({ user, property, refreshSignal }) => {
  const allowed = (user.permissions || []).includes('guests.manage');
  const [date, setDate] = useState(() => todayInTimezone(property?.timezone || 'Africa/Cairo'));
  const [scope, setScope] = useState<Scope>('all');
  const [q, setQ] = useState('');
  const [nationality, setNationality] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<RegisterData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [printData, setPrintData] = useState<RegisterData | null>(null);
  const [printLoading, setPrintLoading] = useState(false);
  const [exporting, setExporting] = useState('');
  const debounceRef = useRef<number | null>(null);
  const [debouncedQ, setDebouncedQ] = useState('');
  const [debouncedNat, setDebouncedNat] = useState('');

  useEffect(() => {
    if (debounceRef.current) window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => {
      setDebouncedQ(q.trim());
      setDebouncedNat(nationality.trim());
      setPage(1);
    }, 300);
    return () => { if (debounceRef.current) window.clearTimeout(debounceRef.current); };
  }, [q, nationality]);

  const queryString = useCallback(
    (extra: Record<string, string> = {}) => {
      const p = new URLSearchParams({ date, scope, ...extra });
      if (debouncedQ) p.set('q', debouncedQ);
      if (debouncedNat) p.set('nationality', debouncedNat);
      return p.toString();
    },
    [date, scope, debouncedQ, debouncedNat]
  );

  const load = useCallback(async () => {
    if (!allowed) { setLoading(false); return; }
    setLoading(true);
    setError('');
    try {
      const res = await apiFetch<RegisterData>(
        `/api/guest-register?${queryString({ page: String(page), pageSize: String(PAGE_SIZE) })}`
      );
      setData(res);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setLoading(false);
    }
  }, [allowed, page, queryString]);

  useEffect(() => { load(); }, [load, refreshSignal]);

  const openPrint = async () => {
    setPrintLoading(true);
    setError('');
    try {
      const res = await apiFetch<RegisterData>(`/api/guest-register?${queryString({ all: '1' })}`);
      setPrintData(res);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setPrintLoading(false);
    }
  };

  const download = async (format: 'csv' | 'xlsx') => {
    setExporting(format);
    setError('');
    try {
      const token = getStoredToken() || '';
      const res = await fetch(apiUrl(`/api/guest-register/export.${format}?${queryString()}`), {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        let message = 'تعذّر تصدير الكشف — حاول تاني.';
        try {
          const j = (await res.json()) as { message?: string };
          if (j.message) message = j.message;
        } catch { /* keep Arabic fallback */ }
        throw new Error(message);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `كشف-نزلاء-${date}.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setExporting('');
    }
  };

  if (!allowed) {
    return (
      <div className="p-4 text-sm space-y-2">
        <div className="flex items-center gap-2">
          <ScrollText className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">كشف النزلاء الرسمي</h2>
          <HelpTip text={HELP.guestRegister} label="شرح: كشف النزلاء الرسمي" />
        </div>
        <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200 font-bold text-xs">
          الكشف الرسمي للمدير وموظفي الاستقبال فقط — ليس لديك صلاحية عرضه.
        </div>
      </div>
    );
  }

  const scopeLabel = SCOPES.find((s) => s.id === scope)?.ar || 'الكل';

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ScrollText className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">كشف النزلاء الرسمي</h2>
          <HelpTip text={HELP.guestRegister} label="شرح: كشف النزلاء الرسمي" />
        </div>
        <div className="flex flex-wrap gap-2 text-xs">
          <button
            onClick={openPrint}
            disabled={printLoading}
            className="px-3 py-1.5 rounded-lg bg-slate-900 text-white font-bold flex items-center gap-1 disabled:opacity-50"
          >
            <Printer className="w-3.5 h-3.5" /> {printLoading ? 'جارٍ تجهيز الكشف…' : 'طباعة / PDF'}
          </button>
          <button
            onClick={() => download('xlsx')}
            disabled={exporting !== ''}
            className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white font-bold flex items-center gap-1 disabled:opacity-50"
          >
            <FileSpreadsheet className="w-3.5 h-3.5" /> {exporting === 'xlsx' ? 'جارٍ التصدير…' : 'تصدير Excel'}
          </button>
          <button
            onClick={() => download('csv')}
            disabled={exporting !== ''}
            className="px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border font-bold flex items-center gap-1 disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" /> {exporting === 'csv' ? 'جارٍ التصدير…' : 'تصدير CSV'}
          </button>
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <label className="flex items-center gap-1.5 font-bold text-slate-600 dark:text-slate-300">
          <CalendarDays className="w-4 h-4 text-amber-500" />
          تاريخ الكشف
          <input
            type="date"
            value={date}
            onChange={(e) => { setDate(e.target.value); setPage(1); }}
            className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-900 font-bold"
          />
        </label>
        <div className="flex gap-1.5" role="group" aria-label="نوع الكشف">
          {SCOPES.map((s) => (
            <button
              key={s.id}
              onClick={() => { setScope(s.id); setPage(1); }}
              className={`px-3 py-1.5 rounded-lg font-bold border ${scope === s.id ? 'bg-[#0d2a45] text-white border-[#0d2a45]' : 'bg-white dark:bg-slate-900 hover:border-amber-400'}`}
            >
              {s.ar}
            </button>
          ))}
        </div>
        <label className="flex items-center gap-1.5 bg-white dark:bg-slate-900 border rounded-lg px-2 py-1.5">
          <Search className="w-3.5 h-3.5 text-slate-400" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="بحث باسم النزيل أو الغرفة أو رقم الحجز"
            className="bg-transparent outline-none w-52 font-semibold"
          />
        </label>
        <input
          value={nationality}
          onChange={(e) => setNationality(e.target.value)}
          placeholder="الجنسية (مثال: مصري)"
          className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-900 font-semibold w-36"
        />
      </div>

      {error && (
        <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200 font-bold text-xs flex items-center justify-between gap-2">
          <span>{error}</span>
          <button onClick={load} className="px-3 py-1 rounded-lg bg-slate-900 text-white font-bold shrink-0">إعادة المحاولة</button>
        </div>
      )}

      {/* Day counts */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs text-center">
        {([
          ['وصول اليوم', data?.counts.arrivals],
          ['مغادرة اليوم', data?.counts.departures],
          ['المقيمون الليلة', data?.counts.inHouse],
          [`صفوف الكشف (${scopeLabel})`, data?.total],
        ] as Array<[string, number | undefined]>).map(([label, v]) => (
          <div key={label} className="rounded-xl border bg-white dark:bg-slate-900 px-2 py-2">
            <div className="text-[11px] font-bold text-slate-500">{label}</div>
            <div className="text-lg font-black leading-tight">{loading && !data ? '…' : (v ?? 0)}</div>
          </div>
        ))}
      </div>

      <div className="bg-white dark:bg-slate-900 rounded-xl border p-3">
        <div className="text-xs font-bold text-slate-500 pb-2">
          {data ? `${data.hotelNameAr} — كشف ${scopeLabel} — ${fmtDateAr(date)}` : 'جارٍ تحميل الكشف…'}
          {data && data.rows.some((r) => r.documentMasked) && (
            <span className="text-amber-600"> • أرقام المستندات مخفية جزئيًا حسب صلاحيتك</span>
          )}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-slate-500 border-b">
                {['م', 'اسم النزيل', 'الجنسية', 'المستند', 'الغرفة', 'الوصول', 'المغادرة', 'المرافقون', 'الحالة'].map((c) => (
                  <th key={c} className="text-start p-2 font-bold whitespace-nowrap">{c}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {(data?.rows || []).map((r, i) => (
                <tr key={r.stayId} className={r.isTentative ? 'bg-amber-50/60 dark:bg-amber-950/20' : ''}>
                  <td className="p-2 text-slate-400 font-bold">{(page - 1) * PAGE_SIZE + i + 1}</td>
                  <td className="p-2 font-bold">
                    {r.guestName || '—'}
                    {r.companionNames.length > 0 && (
                      <div className="text-[11px] font-semibold text-slate-500">معه: {r.companionNames.join('، ')}</div>
                    )}
                    <div className="text-[11px] font-semibold text-slate-400">{r.bookingNumber}</div>
                  </td>
                  <td className="p-2">
                    {r.nationality || <span className="text-amber-600 font-bold">غير مسجلة</span>}
                  </td>
                  <td className="p-2 whitespace-nowrap">
                    <span className="text-slate-500 font-semibold">{r.documentTypeAr}: </span>
                    {r.documentNumber
                      ? <span dir="ltr" className="font-mono font-bold">{r.documentNumber}</span>
                      : <span className="text-amber-600 font-bold">غير مسجل</span>}
                  </td>
                  <td className="p-2 font-black whitespace-nowrap">
                    {r.roomNumber}
                    {r.roomTypeAr && <span className="block text-[11px] font-semibold text-slate-400">{r.roomTypeAr}</span>}
                  </td>
                  <td className="p-2 whitespace-nowrap" dir="ltr">{r.arrivalDate}</td>
                  <td className="p-2 whitespace-nowrap" dir="ltr">{r.departureDate}</td>
                  <td className="p-2 font-bold text-center">{r.companionsCount}</td>
                  <td className="p-2 whitespace-nowrap">
                    <span className={`px-2 py-0.5 rounded-full font-bold ${r.isTentative ? 'bg-amber-100 text-amber-800' : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300'}`}>
                      {r.statusAr}
                    </span>
                    <span className="block text-[11px] font-semibold text-slate-400 pt-0.5">
                      {[r.movement.arrival && 'وصول', r.movement.departure && 'مغادرة', r.movement.inHouse && 'مقيم الليلة'].filter(Boolean).join(' • ')}
                    </span>
                  </td>
                </tr>
              ))}
              {!loading && data && data.rows.length === 0 && (
                <tr>
                  <td colSpan={9} className="p-6 text-center text-slate-500 font-bold">
                    لا يوجد نزلاء في كشف {scopeLabel} بتاريخ {date}
                    {debouncedQ || debouncedNat ? ' بالفلاتر دي — جرّب توسّع البحث.' : ' — اليوم ده فاضي.'}
                  </td>
                </tr>
              )}
              {loading && !data && (
                <tr><td colSpan={9} className="p-6 text-center text-slate-400 font-bold">جارٍ تحميل الكشف…</td></tr>
              )}
            </tbody>
          </table>
        </div>
        {data && data.totalPages > 1 && (
          <div className="flex items-center justify-center gap-1 pt-3 flex-wrap">
            <button
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page <= 1}
              className="px-2.5 h-7 rounded-lg text-xs font-bold bg-slate-100 dark:bg-slate-800 disabled:opacity-40"
            >
              السابق
            </button>
            {Array.from({ length: data.totalPages }, (_, i) => i + 1)
              .filter((p) => p === 1 || p === data.totalPages || Math.abs(p - page) <= 2)
              .map((p, idx, arr) => (
                <React.Fragment key={p}>
                  {idx > 0 && arr[idx - 1] < p - 1 && <span className="text-slate-400 text-xs font-bold">…</span>}
                  <button
                    onClick={() => setPage(p)}
                    className={`w-7 h-7 rounded-lg text-xs font-bold ${p === page ? 'bg-slate-900 text-white' : 'bg-slate-100 dark:bg-slate-800 hover:bg-slate-200'}`}
                  >
                    {p}
                  </button>
                </React.Fragment>
              ))}
            <button
              onClick={() => setPage((p) => Math.min(data.totalPages, p + 1))}
              disabled={page >= data.totalPages}
              className="px-2.5 h-7 rounded-lg text-xs font-bold bg-slate-100 dark:bg-slate-800 disabled:opacity-40"
            >
              التالي
            </button>
            <span className="text-[11px] font-bold text-slate-400 ps-2">
              صفحة {page} من {data.totalPages} — {data.total} صف
            </span>
          </div>
        )}
      </div>

      {printData && (
        <RegisterPrintModal
          data={printData}
          scopeLabel={SCOPES.find((s) => s.id === printData.scope)?.ar || 'الكل'}
          printedBy={user.fullName || user.username}
          onClose={() => setPrintData(null)}
        />
      )}
    </div>
  );
};

/** Print-ready official register: Arabic A4 landscape, all filtered
 * rows (never just the visible page), hotel name from settings,
 * totals and signature lines. Popup modal per house design rules. */
const RegisterPrintModal: React.FC<{
  data: RegisterData;
  scopeLabel: string;
  printedBy: string;
  onClose: () => void;
}> = ({ data, scopeLabel, printedBy, onClose }) => (
  <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-3">
    <style>{`
      @media print {
        @page { size: A4 landscape; margin: 10mm; }
        body * { visibility: hidden !important; }
        .guest-register-print, .guest-register-print * { visibility: visible !important; }
        .guest-register-print {
          position: absolute !important; inset: 0 auto auto 0 !important;
          width: 100% !important; max-height: none !important; overflow: visible !important;
          box-shadow: none !important; border-radius: 0 !important;
        }
        .guest-register-print thead { display: table-header-group; }
        .guest-register-print tr { page-break-inside: avoid; }
        .guest-register-no-print { display: none !important; }
      }
    `}</style>
    <div className="guest-register-print bg-white text-slate-900 rounded-2xl shadow-2xl w-full max-w-6xl max-h-[92vh] flex flex-col overflow-hidden" dir="rtl">
      <div className="guest-register-no-print px-4 py-2.5 border-b border-slate-200 flex items-center justify-between bg-slate-50">
        <h3 className="font-bold text-sm">معاينة طباعة كشف النزلاء — {data.rows.length} صف</h3>
        <div className="flex items-center gap-2">
          <button
            onClick={() => window.print()}
            className="px-3 py-1.5 rounded-lg bg-slate-900 text-white text-xs font-bold flex items-center gap-1.5 hover:bg-slate-800"
          >
            <Printer className="w-3.5 h-3.5" /> طباعة / حفظ PDF
          </button>
          <button onClick={onClose} aria-label="إغلاق" className="p-1.5 rounded-lg hover:bg-slate-200">
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      <div className="p-5 overflow-y-auto text-sm">
        <div className="flex items-start justify-between border-b-2 border-slate-900 pb-3">
          <div>
            <div className="font-extrabold text-lg">{data.hotelNameAr}</div>
            {data.hotelNameEn && <div className="text-xs text-slate-600">{data.hotelNameEn}</div>}
          </div>
          <div className="text-end">
            <div className="font-extrabold text-lg">كشف نزلاء رسمي</div>
            <div className="text-xs font-bold text-slate-600">
              {scopeLabel} — {fmtDateAr(data.date)} ({data.date})
            </div>
          </div>
        </div>

        <div className="flex flex-wrap gap-x-5 gap-y-1 py-2.5 text-xs font-bold text-slate-700">
          <span>وصول اليوم: {data.counts.arrivals}</span>
          <span>مغادرة اليوم: {data.counts.departures}</span>
          <span>المقيمون الليلة: {data.counts.inHouse}</span>
          <span>صفوف الكشف: {data.rows.length}</span>
          <span>إجمالي الأشخاص بالكشف: {data.counts.persons} (منهم مرافقون: {data.counts.companions})</span>
        </div>

        <table className="w-full text-[11px] border-collapse">
          <thead>
            <tr className="bg-slate-100">
              {['م', 'اسم النزيل', 'الجنسية', 'نوع المستند', 'رقم المستند', 'الغرفة', 'الوصول', 'المغادرة', 'الليالي', 'المرافقون', 'الحالة'].map((c) => (
                <th key={c} className="border border-slate-300 p-1.5 font-extrabold text-start whitespace-nowrap">{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.rows.map((r, i) => (
              <tr key={r.stayId}>
                <td className="border border-slate-300 p-1.5">{i + 1}</td>
                <td className="border border-slate-300 p-1.5 font-bold">
                  {r.guestName || '—'}
                  {r.companionNames.length > 0 && (
                    <span className="block font-semibold text-slate-500">معه: {r.companionNames.join('، ')}</span>
                  )}
                </td>
                <td className="border border-slate-300 p-1.5">{r.nationality || 'غير مسجلة'}</td>
                <td className="border border-slate-300 p-1.5 whitespace-nowrap">{r.documentTypeAr}</td>
                <td className="border border-slate-300 p-1.5 font-mono whitespace-nowrap" dir="ltr">{r.documentNumber || 'غير مسجل'}</td>
                <td className="border border-slate-300 p-1.5 font-extrabold">{r.roomNumber}</td>
                <td className="border border-slate-300 p-1.5 whitespace-nowrap" dir="ltr">{r.arrivalDate}</td>
                <td className="border border-slate-300 p-1.5 whitespace-nowrap" dir="ltr">{r.departureDate}</td>
                <td className="border border-slate-300 p-1.5 text-center">{r.nights}</td>
                <td className="border border-slate-300 p-1.5 text-center font-bold">{r.companionsCount}</td>
                <td className="border border-slate-300 p-1.5 whitespace-nowrap">{r.statusAr}</td>
              </tr>
            ))}
            {data.rows.length === 0 && (
              <tr>
                <td colSpan={11} className="border border-slate-300 p-4 text-center font-bold text-slate-500">
                  لا يوجد نزلاء في هذا الكشف بتاريخ {data.date}
                </td>
              </tr>
            )}
          </tbody>
        </table>

        <div className="grid grid-cols-3 gap-6 pt-8 text-xs font-bold">
          <div>
            <div>موظف الاستقبال: {printedBy}</div>
            <div className="border-b border-slate-400 mt-8 pb-1 text-slate-400">التوقيع</div>
          </div>
          <div>
            <div>مدير الفندق</div>
            <div className="border-b border-slate-400 mt-8 pb-1 text-slate-400">التوقيع</div>
          </div>
          <div>
            <div>ختم الفندق</div>
            <div className="border border-dashed border-slate-300 rounded-lg h-16 mt-2" />
          </div>
        </div>
        <div className="pt-4 text-[10px] text-slate-400 font-semibold">
          أُنشئ من نظام كيلاني لإدارة الفنادق — {new Date(data.generatedAt).toLocaleString('ar-EG')}
        </div>
      </div>
    </div>
  </div>
);
