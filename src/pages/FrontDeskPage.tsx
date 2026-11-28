import React, { useEffect, useState } from 'react';
import { LogIn, LogOut, ClipboardCheck } from 'lucide-react';
import type { Lang } from '../types';
import { apiFetch } from '../lib/api';

interface FrontDeskStay {
  id: number;
  stay_number: string;
  booking_number: string;
  room_number: string;
  room_status: string;
  room_type_name_ar: string;
  full_name: string;
  full_name_ar: string;
  phone: string;
  check_in_date: string;
  check_out_date: string;
  status: string;
}

export const FrontDeskPage: React.FC<{ lang: Lang; refreshSignal: number }> = ({ lang, refreshSignal }) => {
  const [board, setBoard] = useState<{
    today: string;
    arrivals: FrontDeskStay[];
    departures: FrontDeskStay[];
    inHouse: FrontDeskStay[];
    overdue: FrontDeskStay[];
  } | null>(null);
  const [handovers, setHandovers] = useState<Array<{ id: number; shift_name: string; shift_date: string; expected_cash: number; counted_cash: number; variance: number; outgoing_name: string; notes: string }>>([]);
  const [boxes, setBoxes] = useState<Array<{ id: number; name_ar: string }>>([]);
  const [shiftName, setShiftName] = useState('MORNING');
  const [cashBoxId, setCashBoxId] = useState<number>(2);
  const [countedCash, setCountedCash] = useState('');
  const [notes, setNotes] = useState('');
  const [msg, setMsg] = useState('');
  const [search, setSearch] = useState('');

  const load = async () => {
    const [b, h, cb] = await Promise.all([
      apiFetch<NonNullable<typeof board>>('/api/frontdesk/board'),
      apiFetch<{ handovers: typeof handovers }>('/api/frontdesk/handovers'),
      apiFetch<{ boxes: typeof boxes }>('/api/cash/boxes').catch(() => ({ boxes: [] }))
    ]);
    setBoard(b);
    setHandovers(h.handovers);
    setBoxes(cb.boxes || []);
    if (cb.boxes?.[0]) setCashBoxId(cb.boxes[0].id);
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const act = async (stayId: number, action: 'check-in' | 'check-out') => {
    setMsg('');
    try {
      await apiFetch(`/api/reservations/stays/${stayId}/${action}`, { method: 'POST', idempotent: true, body: '{}' });
      setMsg(`${action} OK`);
      load();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };

  const submitHandover = async (e: React.FormEvent) => {
    e.preventDefault();
    await apiFetch('/api/frontdesk/handovers', {
      method: 'POST',
      body: JSON.stringify({ shiftName, cashBoxId, countedCash: Number(countedCash), notes })
    });
    setCountedCash('');
    setNotes('');
    load();
  };

  if (!board) return <div className="p-4 text-xs text-slate-500">Loading...</div>;

  const q = search.trim().toLowerCase();
  const filterStays = (list: FrontDeskStay[]) => !q ? list : list.filter(st =>
    st.room_number.toLowerCase().includes(q) ||
    (st.full_name_ar || '').toLowerCase().includes(q) ||
    (st.full_name || '').toLowerCase().includes(q) ||
    (st.phone || '').toLowerCase().includes(q) ||
    st.booking_number.toLowerCase().includes(q)
  );

  const Section: React.FC<{ title: string; items: FrontDeskStay[]; action?: 'check-in' | 'check-out' }> = ({ title, items, action }) => {
    const filtered = filterStays(items);
    return (
    <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden">
      <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 font-bold text-xs flex justify-between">
        <span>{title}</span>
        <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800">{filtered.length}</span>
      </div>
      <div className="divide-y divide-slate-100 dark:divide-slate-800">
        {filtered.length === 0 ? (
          <div className="p-4 text-xs text-slate-500 text-center">{lang === 'ar' ? 'لا يوجد' : 'None'}</div>
        ) : (
          filtered.map((st) => (
            <div key={st.id} className="p-3 flex items-center justify-between gap-2 text-xs">
              <div>
                <div className="font-bold">#{st.room_number} ({st.room_type_name_ar}) — {st.full_name_ar || st.full_name}</div>
                <div className="text-[11px] text-slate-500">{st.booking_number} • {st.check_in_date} → {st.check_out_date}{st.phone ? ` • ${st.phone}` : ''}</div>
              </div>
              {action === 'check-in' && (
                <button onClick={() => act(st.id, 'check-in')} className="px-2.5 py-1 rounded-lg bg-emerald-600 text-white font-bold flex items-center gap-1 cursor-pointer">
                  <LogIn className="w-3.5 h-3.5" /> {lang === 'ar' ? 'وصول' : 'Check-in'}
                </button>
              )}
              {action === 'check-out' && (
                <button onClick={() => act(st.id, 'check-out')} className="px-2.5 py-1 rounded-lg bg-blue-600 text-white font-bold flex items-center gap-1 cursor-pointer">
                  <LogOut className="w-3.5 h-3.5" /> {lang === 'ar' ? 'مغادرة' : 'Check-out'}
                </button>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-extrabold">{lang === 'ar' ? `لوحة الاستقبال اليومية (${board.today})` : `Front Desk Operations (${board.today})`}</h2>
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={lang === 'ar' ? 'بحث برقم الغرفة، النزيل، الهاتف، الحجز...' : 'Search room, guest, phone, booking...'}
          className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs w-72"
        />
      </div>
      {msg && <div className="p-2.5 rounded-lg bg-amber-50 text-amber-800 text-xs font-semibold">{msg}</div>}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <Section title={lang === 'ar' ? 'وصول اليوم' : "Today's Arrivals"} items={board.arrivals} action="check-in" />
        <Section title={lang === 'ar' ? 'مغادرة اليوم' : "Today's Departures"} items={board.departures} action="check-out" />
        <Section title={lang === 'ar' ? 'النزلاء المقيمون حالياً' : 'In-House Guests'} items={board.inHouse} action="check-out" />
        <Section title={lang === 'ar' ? 'حجوزات / مغادرات متأخرة' : 'Overdue / Late'} items={board.overdue} />
      </div>

      {/* Shift Handover */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <form onSubmit={submitHandover} className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-3">
          <div className="font-bold text-sm flex items-center gap-1.5">
            <ClipboardCheck className="w-4 h-4 text-amber-500" />
            <span>{lang === 'ar' ? 'تسليم الوردية وجرد الدرج' : 'Shift Handover & Cash Drawer Count'}</span>
          </div>
          <div className="grid grid-cols-3 gap-2 text-xs">
            <select value={shiftName} onChange={(e) => setShiftName(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800">
              <option value="MORNING">MORNING</option>
              <option value="EVENING">EVENING</option>
              <option value="NIGHT">NIGHT</option>
            </select>
            <select value={cashBoxId} onChange={(e) => setCashBoxId(Number(e.target.value))} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800">
              {boxes.map((b) => <option key={b.id} value={b.id}>{b.name_ar}</option>)}
            </select>
            <input type="number" step="0.01" value={countedCash} onChange={(e) => setCountedCash(e.target.value)} placeholder={lang === 'ar' ? 'النقد الفعلي' : 'Counted Cash'} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800" required />
          </div>
          <input type="text" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={lang === 'ar' ? 'ملاحظات تسليم الوردية...' : 'Handover notes...'} className="w-full px-3 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs" />
          <button className="px-4 py-2 rounded-lg bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 text-xs font-bold">
            {lang === 'ar' ? 'تسجيل تسليم الوردية' : 'Submit Handover'}
          </button>
        </form>

        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-2">
          <div className="font-bold text-sm">{lang === 'ar' ? 'سجل تسليم الورديات' : 'Recent Handovers'}</div>
          {handovers.map((h) => (
            <div key={h.id} className="p-2 rounded border border-slate-200 dark:border-slate-800 text-xs flex justify-between">
              <div>
                <strong>{h.shift_date} ({h.shift_name})</strong> — {h.outgoing_name}
                <div className="text-[11px] text-slate-500">{h.notes}</div>
              </div>
              <div className="text-end">
                <div>{lang === 'ar' ? 'الفعلي:' : 'Counted:'} {h.counted_cash}</div>
                <div className={`text-[11px] font-bold ${h.variance !== 0 ? 'text-rose-600' : 'text-emerald-600'}`}>
                  {lang === 'ar' ? 'الفرق:' : 'Var:'} {h.variance}
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
