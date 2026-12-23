import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Search, User, BookOpen, BedDouble, X, Loader2 } from 'lucide-react';
import type { Lang } from '../types';
import { apiFetch } from '../lib/api';

// Global search on the home screen (program item 13, GAP §13): one box
// (name / phone / ID / booking number / room). It reuses the EXISTING
// /api/search endpoint (the same one behind the top-bar quick search) —
// no new search engine — and groups its flat results by type here.
// The top bar only navigates to the page; this box opens the actual
// record: the guest detail, the booking details, or the room page.
// The dropdown is absolutely positioned, so opening it never grows the
// page or introduces scrolling.
export interface FlatSearchResult {
  type: string; id: number; title: string; subtitle: string; route: string;
}

type FlatItem =
  | { kind: 'guest'; id: number }
  | { kind: 'booking'; id: number }
  | { kind: 'room'; id: number };

const STATUS_AR: Record<string, string> = {
  CHECKED_IN: 'مقيم', CONFIRMED: 'مؤكد', CHECKED_OUT: 'غادر', CANCELLED: 'ملغي', NO_SHOW: 'لم يحضر',
  AVAILABLE: 'متاحة', OCCUPIED: 'مشغولة', RESERVED: 'محجوزة', DIRTY: 'تحتاج تنظيف', CLEANING: 'تُنظَّف', MAINTENANCE: 'صيانة', OUT_OF_SERVICE: 'خارج الخدمة'
};

export const GlobalSearch: React.FC<{
  lang: Lang;
  onOpenGuest: (id: number) => void;
  onOpenBooking: (id: number) => void;
  onOpenRoom: (id: number) => void;
}> = ({ lang, onOpenGuest, onOpenBooking, onOpenRoom }) => {
  const ar = lang === 'ar';
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [results, setResults] = useState<FlatSearchResult[] | null>(null);
  const [active, setActive] = useState(-1);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Debounced fetch over the existing endpoint: 2+ chars only; a
  // shorter query clears the panel (the server also enforces this).
  useEffect(() => {
    const query = q.trim();
    if (query.length < 2) {
      setResults(null);
      setLoading(false);
      setActive(-1);
      return;
    }
    setLoading(true);
    const t = setTimeout(() => {
      apiFetch<{ results: FlatSearchResult[] }>(`/api/search?q=${encodeURIComponent(query)}`)
        .then((r) => {
          setResults(r.results || []);
          setActive(-1);
        })
        .catch(() => setResults(null))
        .finally(() => setLoading(false));
    }, 250);
    return () => clearTimeout(t);
  }, [q]);

  // Close on outside click.
  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [open]);

  // Home search shows only the three GAP §13 groups; the endpoint also
  // serves invoices/items to the top bar — filtered out here.
  const grouped = useMemo(() => {
    const guests = (results || []).filter((r) => r.type === 'GUEST');
    const bookings = (results || []).filter((r) => r.type === 'BOOKING');
    const rooms = (results || []).filter((r) => r.type === 'ROOM');
    return { guests, bookings, rooms };
  }, [results]);

  const flat: FlatItem[] = useMemo(() => [
    ...grouped.guests.map((g) => ({ kind: 'guest' as const, id: g.id })),
    ...grouped.bookings.map((b) => ({ kind: 'booking' as const, id: b.id })),
    ...grouped.rooms.map((r) => ({ kind: 'room' as const, id: r.id }))
  ], [grouped]);

  const totalCount = flat.length;
  const searched = q.trim().length >= 2 && results !== null && !loading;

  const openItem = (item: FlatItem) => {
    setOpen(false);
    setQ('');
    setResults(null);
    if (item.kind === 'guest') onOpenGuest(item.id);
    else if (item.kind === 'booking') onOpenBooking(item.id);
    else onOpenRoom(item.id);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      setOpen(false);
      inputRef.current?.blur();
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (totalCount === 0) return;
      setOpen(true);
      setActive((prev) => {
        const next = e.key === 'ArrowDown' ? prev + 1 : prev - 1;
        return ((next % totalCount) + totalCount) % totalCount;
      });
      return;
    }
    if (e.key === 'Enter' && active >= 0 && flat[active]) {
      e.preventDefault();
      openItem(flat[active]);
    }
  };

  const groupHeader = (title: string, count: number) => (
    <div className="px-3 pt-2 pb-1 text-[10px] font-extrabold text-slate-400 flex items-center justify-between">
      <span>{title}</span>
      <span className="px-1.5 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-500">{count}</span>
    </div>
  );

  const rowClass = (idx: number) =>
    `w-full text-start px-3 py-2 flex items-center gap-2.5 text-xs ${idx === active ? 'bg-amber-50 dark:bg-amber-950/40' : 'hover:bg-slate-50 dark:hover:bg-slate-800/60'}`;

  // Room rows come back as title "غرفة 101" + subtitle = room status.
  const roomNumberOf = (title: string) => title.replace(/[^0-9]/g, '') || title;
  const statusLabel = (s: string) => (ar ? STATUS_AR[s] || s : s);

  return (
    <div ref={boxRef} className="relative shrink-0">
      <div className="flex items-center gap-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 px-3 shadow-2xs focus-within:border-amber-400">
        <Search className="w-4 h-4 text-slate-400 shrink-0" />
        <input
          ref={inputRef}
          value={q}
          onChange={(e) => { setQ(e.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          placeholder={ar ? 'بحث عام… اسم نزيل / هاتف / هوية / رقم حجز / غرفة' : 'Search… guest name / phone / ID / booking no. / room'}
          aria-label={ar ? 'بحث عام' : 'Global search'}
          className="flex-1 min-w-0 py-2.5 bg-transparent outline-none text-sm placeholder:text-slate-400"
        />
        {loading && <Loader2 className="w-4 h-4 text-amber-500 animate-spin shrink-0" />}
        {q && !loading && (
          <button
            onClick={() => { setQ(''); setResults(null); inputRef.current?.focus(); }}
            aria-label={ar ? 'مسح البحث' : 'Clear search'}
            className="w-6 h-6 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center shrink-0"
          >
            <X className="w-3.5 h-3.5 text-slate-400" />
          </button>
        )}
      </div>

      {open && q.trim().length >= 2 && (
        <div className="absolute z-50 inset-x-0 top-full mt-1 max-h-[60dvh] overflow-y-auto rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xl">
          {loading && !results && (
            <div className="px-3 py-3 text-xs text-slate-500">{ar ? 'جارٍ البحث…' : 'Searching…'}</div>
          )}
          {searched && totalCount === 0 && (
            <div className="px-3 py-3 text-xs text-slate-500">
              {ar ? `لا توجد نتائج مطابقة لـ «${q.trim()}»` : `No results for “${q.trim()}”`}
            </div>
          )}
          {grouped.guests.length > 0 && (
            <div>
              {groupHeader(ar ? 'نزلاء' : 'Guests', grouped.guests.length)}
              {grouped.guests.map((g, i) => (
                <button key={g.id} onMouseDown={(e) => { e.preventDefault(); openItem({ kind: 'guest', id: g.id }); }} className={rowClass(i)}>
                  <span className="w-7 h-7 rounded-lg bg-cyan-50 dark:bg-cyan-950/50 text-cyan-600 flex items-center justify-center shrink-0"><User className="w-4 h-4" /></span>
                  <span className="min-w-0">
                    <span className="block font-extrabold truncate">{g.title}</span>
                    <span className="block text-[11px] text-slate-500 truncate" dir="ltr">{g.subtitle}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
          {grouped.bookings.length > 0 && (
            <div>
              {groupHeader(ar ? 'حجوزات' : 'Bookings', grouped.bookings.length)}
              {grouped.bookings.map((b, i) => (
                <button key={b.id} onMouseDown={(e) => { e.preventDefault(); openItem({ kind: 'booking', id: b.id }); }} className={rowClass(grouped.guests.length + i)}>
                  <span className="w-7 h-7 rounded-lg bg-blue-50 dark:bg-blue-950/50 text-blue-600 flex items-center justify-center shrink-0"><BookOpen className="w-4 h-4" /></span>
                  <span className="min-w-0">
                    <span className="block font-extrabold truncate"><span dir="ltr">{b.title}</span></span>
                    <span className="block text-[11px] text-slate-500 truncate">{b.subtitle}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
          {grouped.rooms.length > 0 && (
            <div>
              {groupHeader(ar ? 'غرف' : 'Rooms', grouped.rooms.length)}
              {grouped.rooms.map((r, i) => (
                <button key={r.id} onMouseDown={(e) => { e.preventDefault(); openItem({ kind: 'room', id: r.id }); }} className={rowClass(grouped.guests.length + grouped.bookings.length + i)}>
                  <span className="w-7 h-7 rounded-lg bg-teal-50 dark:bg-teal-950/50 text-teal-600 flex items-center justify-center shrink-0"><BedDouble className="w-4 h-4" /></span>
                  <span className="min-w-0">
                    <span className="block font-extrabold truncate">{ar ? 'غرفة' : 'Room'} <span dir="ltr">{roomNumberOf(r.title)}</span></span>
                    <span className="block text-[11px] text-slate-500 truncate">{statusLabel(r.subtitle)}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
