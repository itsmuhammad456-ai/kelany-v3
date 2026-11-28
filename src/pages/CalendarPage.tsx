import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarDays, ChevronLeft, ChevronRight, AlertTriangle, ArrowRightLeft,
  ZoomIn, ZoomOut, Search, Building2, Grid3X3, List, RefreshCw, Info, ExternalLink, LogIn, LogOut
} from 'lucide-react';
import type { HotelProperty, Lang } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';

// ─── Types ───────────────────────────────────────────────────────────────────
interface CalRoom {
  id: number; room_number: string; status: string;
  building_id: number; floor_id: number; room_type_id: number;
  room_type_name_ar: string; room_type_name_en: string;
  building_name_ar: string; building_name_en: string;
  floor_name_ar: string;
}
interface CalStay {
  id: number; booking_id: number; booking_number: string; stay_number: string;
  room_id: number; check_in_date: string; check_out_date: string; status: string;
  full_name: string; full_name_ar: string; nightly_rate: number; total_room_amount: number;
  adults: number;
  half_day_before?: number; half_day_after?: number; half_day_amount?: number;
  effectiveCheckInDate?: string; effectiveCheckOutDate?: string;
  suite_id?: number | null; suite_mode?: string;
  suite_name_ar?: string; suite_name_en?: string;
}

/** Effective occupied range: half-day before arrival blocks the previous day, after departure blocks one extra day. */
function effectiveRange(stay: CalStay): { effectiveIn: string; effectiveOut: string } {
  if (stay.effectiveCheckInDate || stay.effectiveCheckOutDate) {
    return { effectiveIn: stay.effectiveCheckInDate || stay.check_in_date, effectiveOut: stay.effectiveCheckOutDate || stay.check_out_date };
  }
  return {
    effectiveIn: stay.half_day_before ? addDays(stay.check_in_date, -1) : stay.check_in_date,
    effectiveOut: stay.half_day_after ? addDays(stay.check_out_date, 1) : stay.check_out_date
  };
}
function hasHalfDay(stay: CalStay): boolean {
  return Boolean(stay.half_day_before) || Boolean(stay.half_day_after);
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function diffDays(a: string, b: string): number {
  return Math.round((new Date(`${b}T00:00:00Z`).getTime() - new Date(`${a}T00:00:00Z`).getTime()) / 86400000);
}
function todayISO(): string { return new Date().toISOString().slice(0, 10); }
function fmtDay(dateStr: string, lang: Lang): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  const days = lang === 'ar' ? ['أحد', 'إثن', 'ثلا', 'أرب', 'خمس', 'جمع', 'سبت'] : ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return days[d.getUTCDay()];
}
function fmtDayNum(dateStr: string): string { return String(new Date(`${dateStr}T00:00:00Z`).getUTCDate()); }
function fmtMonth(dateStr: string, lang: Lang): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  const months = lang === 'ar'
    ? ['يناير','فبراير','مارس','أبريل','مايو','يونيو','يوليو','أغسطس','سبتمبر','أكتوبر','نوفمبر','ديسمبر']
    : ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return `${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

const STATUS_COLORS: Record<string, string> = {
  CONFIRMED:   'bg-blue-400 hover:bg-blue-500',
  CHECKED_IN:  'bg-green-500 hover:bg-green-600',
  CHECKED_OUT: 'bg-slate-400 hover:bg-slate-500',
  CANCELLED:   'bg-red-300 hover:bg-red-400 opacity-60',
  NO_SHOW:     'bg-orange-400 hover:bg-orange-500 opacity-70',
};
const STATUS_AR: Record<string, string> = {
  CONFIRMED: 'مؤكد', CHECKED_IN: 'مقيم', CHECKED_OUT: 'غادر', CANCELLED: 'ملغى', NO_SHOW: 'لم يحضر'
};
const ROOM_STATUS_COLORS: Record<string, string> = {
  AVAILABLE: 'bg-green-100 dark:bg-green-900/30 text-green-700',
  RESERVED: 'bg-blue-100 dark:bg-blue-900/30 text-blue-700',
  OCCUPIED: 'bg-red-100 dark:bg-red-900/30 text-red-700',
  DIRTY: 'bg-orange-100 dark:bg-orange-900/30 text-orange-700',
  CLEANING: 'bg-yellow-100 dark:bg-yellow-900/30 text-yellow-700',
  MAINTENANCE: 'bg-slate-200 dark:bg-slate-700 text-slate-600',
  OUT_OF_SERVICE: 'bg-gray-200 dark:bg-gray-700 text-gray-500',
};
const ROOM_STATUS_AR: Record<string, string> = {
  AVAILABLE: 'متاحة', RESERVED: 'محجوزة', OCCUPIED: 'مشغولة',
  DIRTY: 'متسخة', CLEANING: 'تنظيف', MAINTENANCE: 'صيانة', OUT_OF_SERVICE: 'خارج الخدمة'
};

const COL_WIDTH = 56; // pixels per day column
const ROW_HEIGHT = 44; // pixels per room row

// ─── Main Component ──────────────────────────────────────────────────────────
export const CalendarPage: React.FC<{
  lang: Lang;
  property?: HotelProperty | null;
  refreshSignal: number;
  onOpenBooking?: (bookingId: number) => void;
}> = ({ lang, property, refreshSignal, onOpenBooking }) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';

  // View state
  const [viewMode, setViewMode] = useState<'week' | 'twoweeks' | 'month'>('week');
  const [anchorDate, setAnchorDate] = useState(() => addDays(todayISO(), -1));
  const [colWidth, setColWidth] = useState(COL_WIDTH);

  // Data
  const [rooms, setRooms] = useState<CalRoom[]>([]);
  const [stays, setStays] = useState<CalStay[]>([]);
  const [loading, setLoading] = useState(false);

  // Filters
  const [search, setSearch] = useState('');
  const [filterBuilding, setFilterBuilding] = useState('');
  const [filterType, setFilterType] = useState('');
  const [filterStatus, setFilterStatus] = useState('');

  // Selection & interaction
  const [selectedStay, setSelectedStay] = useState<CalStay | null>(null);
  const [swapSourceId, setSwapSourceId] = useState<number | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Drag state
  const [drag, setDrag] = useState<{ stayId: number; mode: 'move' | 'resize-end' | 'resize-start'; startX: number; origIn: string; origOut: string; origRoomId: number } | null>(null);
  const [dragPreview, setDragPreview] = useState<{ stayId: number; newIn: string; newOut: string; newRoomId: number } | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);

  const daysCount = viewMode === 'week' ? 10 : viewMode === 'twoweeks' ? 14 : 30;
  const dates = useMemo(() => Array.from({ length: daysCount }, (_, i) => addDays(anchorDate, i)), [anchorDate, daysCount]);
  const today = todayISO();

  // ── Load calendar data ─────────────────────────────────────────────────────
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const startDate = dates[0];
      const endDate = dates[dates.length - 1];
      const data = await apiFetch<{ rooms: CalRoom[]; stays: CalStay[] }>(
        `/api/reservations/calendar?startDate=${startDate}&endDate=${endDate}`
      );
      setRooms(data.rooms || []);
      setStays(data.stays || []);
    } catch { /* ignore */ } finally { setLoading(false); }
  }, [anchorDate, viewMode]);

  useEffect(() => { load(); }, [anchorDate, viewMode, refreshSignal]);

  // ── Derived / filtered data ────────────────────────────────────────────────
  const buildings = useMemo(() => [...new Set(rooms.map(r => r.building_name_ar))], [rooms]);
  const types     = useMemo(() => [...new Set(rooms.map(r => r.room_type_name_ar))], [rooms]);

  const filteredRooms = useMemo(() => rooms.filter(r => {
    if (filterBuilding && r.building_name_ar !== filterBuilding) return false;
    if (filterType     && r.room_type_name_ar !== filterType)    return false;
    if (filterStatus   && r.status !== filterStatus)             return false;
    if (search) {
      const q = search.toLowerCase();
      if (!r.room_number.toLowerCase().includes(q) && !r.room_type_name_ar.includes(q)) return false;
    }
    return true;
  }), [rooms, filterBuilding, filterType, filterStatus, search]);

  // ── Navigation ─────────────────────────────────────────────────────────────
  const goBack = () => setAnchorDate(d => addDays(d, -Math.ceil(daysCount / 2)));
  const goFwd  = () => setAnchorDate(d => addDays(d, Math.ceil(daysCount / 2)));
  const goToday = () => setAnchorDate(addDays(today, -1));

  // ── Position helpers ───────────────────────────────────────────────────────
  const dateToCol = useCallback((dateStr: string): number => {
    return diffDays(dates[0], dateStr);
  }, [dates]);

  // ── Stay bar geometry (uses the EFFECTIVE range so half-day stays block the neighbouring day) ──
  const getStayGeometry = useCallback((stay: CalStay) => {
    const { effectiveIn, effectiveOut } = effectiveRange(stay);
    const startCol = Math.max(0, dateToCol(effectiveIn));
    const endCol   = Math.min(daysCount, dateToCol(effectiveOut));
    const width    = Math.max(0, (endCol - startCol) * colWidth - 4);
    const left     = startCol * colWidth + 2;
    const clipped  = dateToCol(effectiveIn) < 0 || dateToCol(effectiveOut) > daysCount;
    return { startCol, endCol, width, left, clipped };
  }, [dateToCol, daysCount, colWidth]);

  // ── Drag & Drop ────────────────────────────────────────────────────────────
  const onDragMouseDown = (e: React.MouseEvent, stayId: number, mode: 'move' | 'resize-end' | 'resize-start') => {
    e.preventDefault(); e.stopPropagation();
    const stay = stays.find(s => s.id === stayId);
    if (!stay) return;
    setDrag({ stayId, mode, startX: e.clientX, origIn: stay.check_in_date, origOut: stay.check_out_date, origRoomId: stay.room_id });
  };

  const getRoomFromY = useCallback((y: number): CalRoom | null => {
    const rowIdx = Math.floor(y / ROW_HEIGHT);
    return filteredRooms[rowIdx] || null;
  }, [filteredRooms]);

  useEffect(() => {
    if (!drag) return;
    const onMove = (e: MouseEvent) => {
      const stay = stays.find(s => s.id === drag.stayId);
      if (!stay) return;
      const dx = e.clientX - drag.startX;
      const daysDelta = Math.round(dx / colWidth);
      let newIn = drag.origIn, newOut = drag.origOut, newRoomId = drag.origRoomId;
      const dur = diffDays(drag.origIn, drag.origOut);

      if (drag.mode === 'move') {
        newIn  = addDays(drag.origIn, daysDelta);
        newOut = addDays(newIn, dur);
        // detect room change from Y position
        if (gridRef.current) {
          const rect = gridRef.current.getBoundingClientRect();
          const relY = e.clientY - rect.top;
          const hoveredRoom = getRoomFromY(relY);
          if (hoveredRoom) newRoomId = hoveredRoom.id;
        }
      } else if (drag.mode === 'resize-end') {
        newOut = addDays(drag.origOut, daysDelta);
        if (diffDays(newIn, newOut) < 1) newOut = addDays(newIn, 1);
      } else {
        newIn = addDays(drag.origIn, daysDelta);
        if (diffDays(newIn, newOut) < 1) newIn = addDays(newOut, -1);
      }
      setDragPreview({ stayId: drag.stayId, newIn, newOut, newRoomId });
    };

    const onUp = async (e: MouseEvent) => {
      if (!dragPreview) { setDrag(null); return; }
      const { stayId, newIn, newOut, newRoomId } = dragPreview;
      const stay = stays.find(s => s.id === stayId);
      if (!stay || (newIn === stay.check_in_date && newOut === stay.check_out_date && newRoomId === stay.room_id)) {
        setDrag(null); setDragPreview(null); return;
      }
      // Optimistic update
      setStays(prev => prev.map(s => s.id === stayId ? { ...s, check_in_date: newIn, check_out_date: newOut, room_id: newRoomId } : s));
      setDrag(null); setDragPreview(null);
      try {
        await apiFetch(`/api/reservations/stays/${stayId}`, {
          method: 'PATCH',
          body: JSON.stringify({ checkInDate: newIn, checkOutDate: newOut, roomId: newRoomId !== stay.room_id ? newRoomId : undefined, reason: 'Calendar drag update' })
        });
        setFeedback({ type: 'ok', text: ar ? 'تم تحديث الحجز ✓' : 'Stay updated ✓' });
        setTimeout(() => setFeedback(null), 2500);
        load(); // reload to get fresh pricing
      } catch (err: unknown) {
        // Rollback
        setStays(prev => prev.map(s => s.id === stayId ? { ...s, check_in_date: stay.check_in_date, check_out_date: stay.check_out_date, room_id: stay.room_id } : s));
        setFeedback({ type: 'err', text: (err as Error).message });
        setTimeout(() => setFeedback(null), 4000);
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => { window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp); };
  }, [drag, dragPreview, stays, colWidth, getRoomFromY, ar, load]);

  // ── Keyboard navigation ────────────────────────────────────────────────────
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft')  { e.preventDefault(); goBack(); }
      if (e.key === 'ArrowRight') { e.preventDefault(); goFwd(); }
      if (e.key === '+' || e.key === '=') setColWidth(w => Math.min(120, w + 8));
      if (e.key === '-') setColWidth(w => Math.max(32, w - 8));
      if (e.key === 't' || e.key === 'T') goToday();
      if (e.key === 'Escape') { setSelectedStay(null); setSwapSourceId(null); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // ── Room swap ──────────────────────────────────────────────────────────────
  const handleRoomSwap = async (targetRoomId: number) => {
    if (!swapSourceId) return;
    const stay = stays.find(s => s.id === swapSourceId);
    if (!stay) { setSwapSourceId(null); return; }
    try {
      await apiFetch(`/api/reservations/stays/${swapSourceId}`, {
        method: 'PATCH',
        body: JSON.stringify({ roomId: targetRoomId, reason: 'Room swap via calendar' })
      });
      setFeedback({ type: 'ok', text: ar ? 'تم تبديل الغرفة ✓' : 'Room swapped ✓' });
      setSwapSourceId(null);
      load();
    } catch (err: unknown) {
      setFeedback({ type: 'err', text: (err as Error).message });
    }
    setTimeout(() => setFeedback(null), 3000);
  };

  // ── Stats ──────────────────────────────────────────────────────────────────
  const stats = useMemo(() => {
    const checkedIn = stays.filter(s => s.status === 'CHECKED_IN').length;
    const confirmed = stays.filter(s => s.status === 'CONFIRMED').length;
    const total = filteredRooms.length;
    const occ = total > 0 ? Math.round((checkedIn / total) * 100) : 0;
    return { checkedIn, confirmed, total, occ };
  }, [stays, filteredRooms]);

  // ═══════════════════════════════════════════════════════════════════════════
  // RENDER
  // ═══════════════════════════════════════════════════════════════════════════
  return (
    <div className={`space-y-3 h-full flex flex-col ${ar ? 'rtl' : 'ltr'}`} style={{ userSelect: 'none' }}>
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-bold flex items-center gap-2">
          <Grid3X3 size={22} className="text-indigo-500" />
          {ar ? 'تقويم الإشغال' : 'Occupancy Calendar'}
        </h1>
        <div className="flex items-center gap-2 flex-wrap">
          {/* Stats pills */}
          <div className="flex gap-2 text-xs">
            <span className="px-2.5 py-1 bg-green-100 text-green-700 rounded-full">{stats.checkedIn} {ar ? 'مقيم' : 'in-house'}</span>
            <span className="px-2.5 py-1 bg-blue-100 text-blue-700 rounded-full">{stats.confirmed} {ar ? 'مؤكد' : 'confirmed'}</span>
            <span className="px-2.5 py-1 bg-indigo-100 text-indigo-700 rounded-full">{stats.occ}% {ar ? 'إشغال' : 'occ.'}</span>
          </div>
          <button onClick={load} className="p-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-500" title={ar ? 'تحديث' : 'Refresh'}>
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {/* Toolbar */}
      <div className="flex flex-wrap gap-2 items-center">
        {/* Navigation */}
        <div className="flex items-center gap-1 bg-slate-100 dark:bg-slate-800 rounded-lg p-1">
          <button onClick={goBack} className="p-1.5 rounded hover:bg-white dark:hover:bg-slate-700"><ChevronLeft size={16} /></button>
          <button onClick={goToday} className="px-3 py-1.5 text-sm rounded hover:bg-white dark:hover:bg-slate-700 font-medium">{ar ? 'اليوم' : 'Today'}</button>
          <button onClick={goFwd}  className="p-1.5 rounded hover:bg-white dark:hover:bg-slate-700"><ChevronRight size={16} /></button>
        </div>
        <span className="text-sm font-medium text-slate-600 dark:text-slate-300 min-w-28 text-center">
          {fmtMonth(dates[0], lang)}
          {fmtMonth(dates[0], lang) !== fmtMonth(dates[dates.length - 1], lang) && ` — ${fmtMonth(dates[dates.length - 1], lang)}`}
        </span>

        {/* View mode */}
        <div className="flex items-center gap-1 bg-slate-100 dark:bg-slate-800 rounded-lg p-1">
          {(['week', 'twoweeks', 'month'] as const).map(v => (
            <button key={v} onClick={() => setViewMode(v)}
              className={`px-3 py-1.5 text-xs rounded font-medium transition-colors ${viewMode === v ? 'bg-white dark:bg-slate-600 shadow-sm' : ''}`}>
              {v === 'week' ? (ar ? '10 أيام' : '10d') : v === 'twoweeks' ? (ar ? '14 يوم' : '14d') : (ar ? 'شهر' : 'Month')}
            </button>
          ))}
        </div>

        {/* Zoom */}
        <div className="flex items-center gap-1">
          <button onClick={() => setColWidth(w => Math.max(32, w - 8))} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700" title="-"><ZoomOut size={15} /></button>
          <button onClick={() => setColWidth(w => Math.min(120, w + 8))} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700" title="+"><ZoomIn size={15} /></button>
        </div>

        {/* Filters */}
        <div className="relative">
          <Search size={13} className="absolute top-2 start-2.5 text-slate-400" />
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder={ar ? 'بحث...' : 'Search...'}
            className="input ps-7 text-xs py-1.5 w-32" />
        </div>
        <select value={filterBuilding} onChange={e => setFilterBuilding(e.target.value)} className="input text-xs py-1.5">
          <option value="">{ar ? 'المبنى' : 'Building'}</option>
          {buildings.map(b => <option key={b}>{b}</option>)}
        </select>
        <select value={filterType} onChange={e => setFilterType(e.target.value)} className="input text-xs py-1.5">
          <option value="">{ar ? 'نوع الغرفة' : 'Room Type'}</option>
          {types.map(t => <option key={t}>{t}</option>)}
        </select>
        <select value={filterStatus} onChange={e => setFilterStatus(e.target.value)} className="input text-xs py-1.5">
          <option value="">{ar ? 'الحالة' : 'Status'}</option>
          {Object.entries(ROOM_STATUS_AR).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>

        {/* Swap mode indicator */}
        {swapSourceId && (
          <div className="bg-purple-100 text-purple-700 text-xs px-3 py-1.5 rounded-lg flex items-center gap-2 animate-pulse">
            <ArrowRightLeft size={13} /> {ar ? 'انقر على الغرفة المستهدفة' : 'Click target room row'} |
            <button onClick={() => setSwapSourceId(null)} className="underline">{ar ? 'إلغاء' : 'Cancel'}</button>
          </div>
        )}
      </div>

      {/* Feedback toast */}
      {feedback && (
        <div className={`text-sm px-4 py-2 rounded-lg flex items-center gap-2 ${feedback.type === 'ok' ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'}`}>
          {feedback.type === 'err' && <AlertTriangle size={15} />}
          {feedback.text}
        </div>
      )}

      {/* Legend */}
      <div className="flex flex-wrap gap-3 text-xs">
        {Object.entries(STATUS_AR).map(([s, l]) => (
          <div key={s} className="flex items-center gap-1.5">
            <div className={`w-3 h-3 rounded-sm ${STATUS_COLORS[s]?.split(' ')[0]}`} />
            <span className="text-slate-500">{l}</span>
          </div>
        ))}
        <div className="flex items-center gap-1.5">
          <div className="w-3 h-3 rounded-sm bg-blue-200 border border-blue-400 border-dashed" />
          <span className="text-slate-500">{ar ? 'اليوم' : 'Today'}</span>
        </div>
        <div className="flex items-center gap-1.5">
          <div className="w-3 h-3 rounded-sm bg-violet-200 border border-violet-400" />
          <span className="text-slate-500">{ar ? 'نصف يوم (يمتد الشريط يوماً إضافياً)' : 'Half-day (bar extends one extra day)'}</span>
        </div>
      </div>

      {/* ── THE GANTT GRID ────────────────────────────────────────────────── */}
      <div className="flex-1 overflow-auto rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 min-h-0">
        {/* Sticky header row */}
        <div className="sticky top-0 z-20 flex bg-slate-50 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700">
          {/* Room label col */}
          <div className="sticky start-0 z-30 bg-slate-50 dark:bg-slate-800 border-e border-slate-200 dark:border-slate-700 flex-shrink-0 w-28 px-2 py-2 text-xs font-semibold text-slate-500">
            {ar ? 'الغرفة' : 'Room'}
          </div>
          {/* Date columns */}
          <div className="flex" style={{ width: daysCount * colWidth }}>
            {dates.map(d => (
              <div key={d} style={{ width: colWidth }}
                className={`flex-shrink-0 text-center py-2 border-e border-slate-200 dark:border-slate-700 text-xs ${d === today ? 'bg-blue-50 dark:bg-blue-900/30 text-blue-600 font-bold' : 'text-slate-500'}`}>
                <div className="font-medium">{fmtDay(d, lang)}</div>
                <div>{fmtDayNum(d)}</div>
              </div>
            ))}
          </div>
        </div>

        {/* Body */}
        {loading && filteredRooms.length === 0 ? (
          <div className="flex items-center justify-center py-20 text-slate-400">
            <RefreshCw size={24} className="animate-spin me-2" /> {ar ? 'جاري التحميل…' : 'Loading…'}
          </div>
        ) : filteredRooms.length === 0 ? (
          <div className="flex items-center justify-center py-20 text-slate-400 flex-col gap-3">
            <Building2 size={36} className="opacity-30" />
            {ar ? 'لا توجد غرف مطابقة للفلاتر' : 'No rooms match filters'}
          </div>
        ) : (
          <div ref={gridRef} className="relative">
            {filteredRooms.map((room) => {
              const roomStays = stays.filter(s => {
                // show if preview overrides room
                if (dragPreview?.stayId && dragPreview.newRoomId === room.id) {
                  const os = stays.find(x => x.id === dragPreview.stayId);
                  if (os && os.room_id !== room.id) return true;
                }
                return s.room_id === room.id;
              });

              return (
                <div key={room.id}
                  className={`flex border-b border-slate-100 dark:border-slate-800 hover:bg-slate-50/50 dark:hover:bg-slate-800/30 transition-colors ${swapSourceId ? 'cursor-pointer' : ''}`}
                  style={{ height: ROW_HEIGHT }}
                  onClick={() => { if (swapSourceId) handleRoomSwap(room.id); }}>
                  {/* Room label */}
                  <div className={`sticky start-0 z-10 bg-white dark:bg-slate-900 border-e border-slate-100 dark:border-slate-800 flex-shrink-0 w-28 px-2 flex flex-col justify-center group ${swapSourceId ? 'bg-purple-50 dark:bg-purple-900/20' : ''}`}>
                    <div className="font-mono font-bold text-sm">{room.room_number}</div>
                    <div className={`text-xs px-1.5 py-0.5 rounded-full inline-block mt-0.5 ${ROOM_STATUS_COLORS[room.status]}`}>
                      {ROOM_STATUS_AR[room.status] || room.status}
                    </div>
                  </div>

                  {/* Day grid background */}
                  <div className="relative flex" style={{ width: daysCount * colWidth, height: ROW_HEIGHT }}>
                    {dates.map(d => (
                      <div key={d} style={{ width: colWidth }}
                        className={`flex-shrink-0 h-full border-e border-slate-100 dark:border-slate-800 ${d === today ? 'bg-blue-50/40 dark:bg-blue-900/10' : ''}`} />
                    ))}

                    {/* Stays bars */}
                    {roomStays.map(stay => {
                      const isPreview = dragPreview?.stayId === stay.id;
                      const previewStay = isPreview
                        ? { ...stay, check_in_date: dragPreview!.newIn, check_out_date: dragPreview!.newOut, room_id: dragPreview!.newRoomId, effectiveCheckInDate: undefined, effectiveCheckOutDate: undefined }
                        : stay;
                      if (previewStay.room_id !== room.id) return null;

                      const { width, left, clipped } = getStayGeometry(previewStay);
                      if (width <= 0) return null;
                      const isSelected = selectedStay?.id === stay.id;
                      const isDragging = drag?.stayId === stay.id;

                      return (
                        <div
                          key={stay.id}
                          className={`absolute top-1 rounded-md text-white text-xs overflow-hidden cursor-grab select-none transition-shadow ${STATUS_COLORS[stay.status] || 'bg-blue-400'} ${isSelected ? 'ring-2 ring-offset-1 ring-white shadow-lg z-20' : 'z-10'} ${isDragging ? 'opacity-80 shadow-xl cursor-grabbing z-30' : ''}`}
                          style={{ left, width, height: ROW_HEIGHT - 8 }}
                          onClick={e => { e.stopPropagation(); setSelectedStay(isSelected ? null : stay); }}
                          onMouseDown={e => { if (e.button === 0) onDragMouseDown(e, stay.id, 'move'); }}>
                          {/* Resize handle — start */}
                          {stay.status !== 'CHECKED_OUT' && (
                            <div className="absolute start-0 top-0 w-2 h-full cursor-ew-resize hover:bg-black/20 rounded-s-md z-10"
                              onMouseDown={e => { e.stopPropagation(); onDragMouseDown(e, stay.id, 'resize-start'); }} />
                          )}

                          {/* Bar content */}
                          <div className="px-2 py-1 h-full flex flex-col justify-center overflow-hidden">
                            <div className="font-semibold truncate leading-tight">
                              {clipped && '…'}{ar ? (stay.full_name_ar || stay.full_name) : stay.full_name}
                              {stay.suite_id && <span className="ms-1 px-1 py-0.5 rounded bg-white/25 text-[10px] font-bold">{stay.suite_mode === 'WHOLE' ? (ar ? 'سويت كامل' : 'Whole suite') : (ar ? 'سويت' : 'Suite')}</span>}
                              {hasHalfDay(stay) && <span className="ms-1 px-1 py-0.5 rounded bg-white/25 text-[10px] font-bold">{ar ? 'نصف يوم' : 'Half-day'}</span>}
                            </div>
                            <div className="opacity-80 truncate">{stay.booking_number}</div>
                          </div>

                          {/* Resize handle — end */}
                          {stay.status !== 'CHECKED_OUT' && (
                            <div className="absolute end-0 top-0 w-2 h-full cursor-ew-resize hover:bg-black/20 rounded-e-md z-10"
                              onMouseDown={e => { e.stopPropagation(); onDragMouseDown(e, stay.id, 'resize-end'); }} />
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* ── SELECTED STAY DETAIL PANEL ────────────────────────────────────── */}
      {selectedStay && (
        <div className="card p-4 border-2 border-indigo-200 dark:border-indigo-700 bg-white dark:bg-slate-900 shadow-md">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex-1 min-w-[220px]">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-mono font-bold text-indigo-700 dark:text-indigo-400">{selectedStay.booking_number}</span>
                <span className={`px-2 py-0.5 rounded-full text-xs font-medium text-white ${STATUS_COLORS[selectedStay.status]?.split(' ')[0] || 'bg-blue-500'}`}>
                  {STATUS_AR[selectedStay.status] || selectedStay.status}
                </span>
                <span className="text-xs font-bold text-emerald-600">{fmtMoney(selectedStay.total_room_amount, cur)}</span>
              </div>
              <div className="text-sm mt-1 font-bold text-slate-900 dark:text-white">{ar ? selectedStay.full_name_ar || selectedStay.full_name : selectedStay.full_name}</div>
              <div className="text-xs text-slate-500 mt-1 flex flex-wrap gap-3">
                <span>🛏 #{rooms.find(r => r.id === selectedStay.room_id)?.room_number} ({rooms.find(r => r.id === selectedStay.room_id)?.room_type_name_ar})</span>
                <span>📅 {selectedStay.check_in_date} → {selectedStay.check_out_date}</span>
                {hasHalfDay(selectedStay) && (
                  <span className="px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 font-bold">
                    {ar ? 'نصف يوم' : 'Half-day'}
                    {selectedStay.half_day_before ? (ar ? ' قبل الوصول' : ' before') : ''}{selectedStay.half_day_after ? (ar ? ' بعد المغادرة' : ' after') : ''}
                    {` (${effectiveRange(selectedStay).effectiveIn} → ${effectiveRange(selectedStay).effectiveOut})`}
                    {(selectedStay.half_day_amount || 0) > 0 ? ` +${fmtMoney(selectedStay.half_day_amount || 0, cur)}` : ''}
                  </span>
                )}
                <span>👤 {selectedStay.adults} {ar ? 'بالغ' : 'adults'}</span>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {selectedStay.status === 'CONFIRMED' && (
                <button
                  onClick={async () => {
                    try {
                      await apiFetch(`/api/reservations/stays/${selectedStay.id}/check-in`, { method: 'POST', idempotent: true, body: '{}' });
                      setFeedback({ type: 'ok', text: ar ? 'تم تسجيل الوصول ✓' : 'Checked in ✓' });
                      setSelectedStay(null);
                      load();
                    } catch (err: unknown) {
                      setFeedback({ type: 'err', text: (err as Error).message });
                    }
                  }}
                  className="btn-xs btn-green flex items-center gap-1"
                >
                  <LogIn size={13} /> {ar ? 'تسجيل وصول' : 'Check-in'}
                </button>
              )}
              {selectedStay.status === 'CHECKED_IN' && (
                <button
                  onClick={async () => {
                    try {
                      await apiFetch(`/api/reservations/stays/${selectedStay.id}/check-out`, { method: 'POST', idempotent: true, body: '{}' });
                      setFeedback({ type: 'ok', text: ar ? 'تم تسجيل المغادرة ✓' : 'Checked out ✓' });
                      setSelectedStay(null);
                      load();
                    } catch (err: unknown) {
                      setFeedback({ type: 'err', text: (err as Error).message });
                    }
                  }}
                  className="btn-xs bg-blue-600 text-white flex items-center gap-1"
                >
                  <LogOut size={13} /> {ar ? 'تسجيل مغادرة' : 'Check-out'}
                </button>
              )}
              {selectedStay.status !== 'CHECKED_OUT' && selectedStay.status !== 'CANCELLED' && (
                <button onClick={() => { setSwapSourceId(selectedStay.id); setSelectedStay(null); }}
                  className="btn-secondary text-xs flex items-center gap-1.5 py-1 px-2.5">
                  <ArrowRightLeft size={13} /> {ar ? 'تبديل الغرفة' : 'Swap Room'}
                </button>
              )}
              {onOpenBooking && (
                <button onClick={() => onOpenBooking(selectedStay.booking_id)}
                  className="btn-primary text-xs flex items-center gap-1.5 py-1 px-2.5">
                  <ExternalLink size={13} /> {ar ? 'فتح الحجز' : 'Open Booking'}
                </button>
              )}
              <button onClick={() => setSelectedStay(null)} className="text-slate-400 hover:text-slate-600 px-1 cursor-pointer">✕</button>
            </div>
          </div>
        </div>
      )}

      {/* Keyboard shortcuts hint */}
      <div className="text-xs text-slate-400 flex flex-wrap gap-3">
        <span>⌨️ {ar ? 'مفاتيح:' : 'Keys:'}</span>
        <span>← → {ar ? 'تنقل' : 'navigate'}</span>
        <span>+ / - {ar ? 'تكبير/تصغير' : 'zoom'}</span>
        <span>T {ar ? 'اليوم' : 'today'}</span>
        <span>Esc {ar ? 'إلغاء التحديد' : 'deselect'}</span>
        <span>{ar ? 'سحب الشريط لتحريكه أو تغيير التواريخ' : 'Drag bar to move or resize'}</span>
      </div>
    </div>
  );
};
