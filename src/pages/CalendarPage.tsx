import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import {
  CalendarDays, ChevronLeft, ChevronRight, AlertTriangle, ArrowRightLeft,
  ZoomIn, ZoomOut, Search, Building2, Grid3X3, List, RefreshCw, Info, ExternalLink, LogIn, LogOut
} from 'lucide-react';
import type { HotelProperty, Lang } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';
import { tentativeDeadlineLabel } from '../lib/bookingConfirmation';
import {
  WEEKLY_STATE_META, applyRoomFilters, buildWeeklyWeek, computeWeeklyCell,
  countWeekMovements, weekStartISO,
} from '../lib/weeklyCalendar';
import { errMessage } from '../lib/errors';
import { cairoToday } from '../lib/dates';

// ─── Types ───────────────────────────────────────────────────────────────────
interface CalRoom {
  id: number; room_number: string; status: string;
  building_id: number; floor_id: number; room_type_id: number;
  room_type_name_ar: string; room_type_name_en: string;
  building_name_ar: string; building_name_en: string;
  floor_name_ar: string;
  suite_id?: number | null; suite_name_ar?: string; suite_name_en?: string; suite_whole_rate?: number | null;
}
interface CalSuiteChild { roomId: number; roomNumber: string; occupied: boolean }
interface CalSuiteWholeBooking {
  bookingId: number; bookingNumber: string; guestNameAr: string; guestName: string;
  checkInDate: string; checkOutDate: string;
}
interface CalSuite {
  id: number; nameAr: string; nameEn: string; wholeRate: number;
  children: CalSuiteChild[]; occupiedCount: number; totalCount: number;
  status: 'FREE' | 'PARTIAL' | 'FULL'; wholeBookings: CalSuiteWholeBooking[];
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
  /** Guest flags (migration 049), from the calendar stays payload. */
  is_blacklisted?: number | boolean; blacklist_reason?: string;
  vip_level?: string; vip_reason?: string;
  /** Booking status + tentative deadline (migration 054). */
  booking_status?: string;
  tentative_deadline_at?: string | null;
}

interface CalBlock {
  id: number; channel_code: string; channel_name_ar: string; room_id: number;
  room_number: string; start_date: string; end_date: string; kind: string;
  indistinguishable: number; summary: string; status: string;
}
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
function todayISO(): string { return cairoToday(); }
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
  TENTATIVE:   'bg-amber-400 hover:bg-amber-500 text-slate-950',
  CHECKED_IN:  'bg-green-500 hover:bg-green-600',
  CHECKED_OUT: 'bg-slate-400 hover:bg-slate-500',
  CANCELLED:   'bg-red-300 hover:bg-red-400 opacity-60',
  NO_SHOW:     'bg-orange-400 hover:bg-orange-500 opacity-70',
};
const STATUS_AR: Record<string, string> = {
  CONFIRMED: 'مؤكد', TENTATIVE: 'قيد الانتظار', CHECKED_IN: 'مقيم', CHECKED_OUT: 'غادر', CANCELLED: 'ملغى', NO_SHOW: 'لم يحضر'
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

// ─── Weekly color grid (program item 9, GAP §9) ──────────────────────────
// 7 days × rooms, one cell per room-day colored by arrival / departure /
// handover / staying / booked (+ turnover split + channel block). Columns
// are flex-1, so the grid always fits the width — no horizontal scrolling.
// Clicking a colored cell opens the SAME stay/block detail panel the Gantt
// view uses below (no flow is rebuilt); free cells do nothing.
const WEEKLY_ROW_HEIGHT = 46;
const WeeklyColorGrid: React.FC<{
  lang: Lang;
  rooms: CalRoom[];
  stays: CalStay[];
  channelBlocks: CalBlock[];
  dates: string[];
  today: string;
  loading: boolean;
  movements: Record<string, { arrivals: number; departures: number }>;
  onSelectStay: (stay: CalStay) => void;
  onSelectBlock: (block: CalBlock) => void;
}> = ({ lang, rooms, stays, channelBlocks, dates, today, loading, movements, onSelectStay, onSelectBlock }) => {
  const ar = lang === 'ar';

  const renderCell = (room: CalRoom, day: string) => {
    const cell = computeWeeklyCell(room.id, day, stays, channelBlocks);
    const isToday = day === today;
    const wrap = `flex-1 min-w-0 border-e border-slate-100 dark:border-slate-800 p-0.5 ${isToday ? 'bg-blue-50/50 dark:bg-blue-900/10' : ''}`;
    if (cell.state === 'free') {
      return <div key={day} className={wrap} title={ar ? 'متاحة' : 'Free'} />;
    }
    if (cell.state === 'blocked' && cell.block) {
      const block = cell.block;
      return (
        <div key={day} className={wrap}>
          <button
            className="w-full h-full rounded-md overflow-hidden cursor-pointer text-start bg-slate-400 hover:bg-slate-500 text-white"
            style={{ backgroundImage: 'repeating-linear-gradient(45deg, rgba(255,255,255,0.25) 0 6px, transparent 6px 12px)' }}
            title={`${block.channel_name_ar} — ${block.start_date} → ${block.end_date}`}
            onClick={() => onSelectBlock(block)}
          >
            <div className="px-1.5 py-1 h-full flex flex-col justify-center leading-tight">
              <div className="font-bold truncate text-[11px]">{ar ? 'محظور' : 'Blocked'}</div>
              <div className="opacity-80 truncate text-[10px]">{block.channel_name_ar}</div>
            </div>
          </button>
        </div>
      );
    }
    if (cell.state === 'turnover' && cell.stay && cell.secondStay) {
      const dep = cell.secondStay, arr = cell.stay;
      const tip = (s: CalStay) => `${ar ? (s.full_name_ar || s.full_name) : s.full_name} — ${s.booking_number} (${s.check_in_date} → ${s.check_out_date})`;
      return (
        <div key={day} className={wrap}>
          <div className="w-full h-full rounded-md overflow-hidden flex flex-col text-white">
            <button className="flex-1 min-h-0 bg-orange-500 hover:bg-orange-600 text-start px-1.5 flex items-center overflow-hidden"
              title={tip(dep)} onClick={() => onSelectStay(dep)}>
              <span className="truncate text-[11px]"><span className="font-semibold">{ar ? (dep.full_name_ar || dep.full_name) : dep.full_name}</span> • {ar ? 'مغادرة' : 'out'}</span>
            </button>
            <button className="flex-1 min-h-0 bg-teal-500 hover:bg-teal-600 text-start px-1.5 flex items-center overflow-hidden"
              title={tip(arr)} onClick={() => onSelectStay(arr)}>
              <span className="truncate text-[11px]"><span className="font-semibold">{ar ? (arr.full_name_ar || arr.full_name) : arr.full_name}</span> • {ar ? 'وصول' : 'in'}</span>
            </button>
          </div>
        </div>
      );
    }
    const stay = cell.stay!;
    const meta = WEEKLY_STATE_META[cell.state];
    return (
      <div key={day} className={wrap}>
        <button
          className={`w-full h-full rounded-md overflow-hidden cursor-pointer text-start ${meta.cellClass}`}
          title={`${ar ? (stay.full_name_ar || stay.full_name) : stay.full_name} — ${stay.booking_number} (${stay.check_in_date} → ${stay.check_out_date})`}
          onClick={() => onSelectStay(stay)}
        >
          <div className="px-1.5 py-1 h-full flex flex-col justify-center leading-tight">
            <div className="font-semibold truncate text-[11px]">{ar ? (stay.full_name_ar || stay.full_name) : stay.full_name}</div>
            <div className="opacity-90 truncate text-[10px]">{ar ? meta.ar : meta.en} • {stay.booking_number}</div>
          </div>
        </button>
      </div>
    );
  };

  return (
    <div className="flex-1 overflow-auto rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 min-h-0">
      {/* Sticky header row: 7 equal flex-1 day columns — fits any width */}
      <div className="sticky top-0 z-20 flex bg-slate-50 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700">
        <div className="flex-shrink-0 w-28 px-2 py-1.5 text-xs font-semibold text-slate-500">
          {ar ? 'الغرفة' : 'Room'}
        </div>
        <div className="flex flex-1 min-w-0">
          {dates.map(d => {
            const m = movements[d] || { arrivals: 0, departures: 0 };
            return (
              <div key={d}
                className={`flex-1 min-w-0 text-center py-1.5 border-e border-slate-200 dark:border-slate-700 text-xs ${d === today ? 'bg-blue-50 dark:bg-blue-900/30 text-blue-600 font-bold' : 'text-slate-500'}`}>
                <div className="font-medium truncate">{fmtDay(d, lang)} {fmtDayNum(d)}</div>
                <div className="text-[10px] truncate">
                  {m.arrivals === 0 && m.departures === 0
                    ? '—'
                    : `${ar ? `وصول ${m.arrivals} · مغادرة ${m.departures}` : `${m.arrivals} in · ${m.departures} out`}`}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Body */}
      {loading && rooms.length === 0 ? (
        <div className="flex items-center justify-center py-20 text-slate-400">
          <RefreshCw size={24} className="animate-spin me-2" /> {ar ? 'جاري التحميل…' : 'Loading…'}
        </div>
      ) : rooms.length === 0 ? (
        <div className="flex items-center justify-center py-20 text-slate-400 flex-col gap-3">
          <Building2 size={36} className="opacity-30" />
          {ar ? 'لا توجد غرف مطابقة للفلاتر' : 'No rooms match filters'}
        </div>
      ) : (
        <div className="relative">
          {rooms.map(room => (
            <div key={room.id}
              className={`flex border-b border-slate-100 dark:border-slate-800 hover:bg-slate-50/50 dark:hover:bg-slate-800/30 transition-colors ${room.suite_id ? 'border-s-4 border-s-violet-400' : ''}`}
              style={{ height: WEEKLY_ROW_HEIGHT }}>
              <div className="flex-shrink-0 w-28 px-2 flex flex-col justify-center bg-white dark:bg-slate-900 border-e border-slate-100 dark:border-slate-800">
                <div className="font-mono font-bold text-sm truncate">{room.room_number}{room.suite_id && <span className="ms-1 text-[10px] text-violet-600 font-bold">◆ {ar ? 'سويت' : 'Suite'}</span>}</div>
                <div className={`text-xs px-1.5 py-0.5 rounded-full inline-block mt-0.5 w-fit ${ROOM_STATUS_COLORS[room.status]}`}>
                  {ROOM_STATUS_AR[room.status] || room.status}
                </div>
              </div>
              <div className="flex flex-1 min-w-0" style={{ height: WEEKLY_ROW_HEIGHT }}>
                {dates.map(d => renderCell(room, d))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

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
  const [viewMode, setViewMode] = useState<'week' | 'twoweeks' | 'month' | 'colorweek'>('week');
  const [anchorDate, setAnchorDate] = useState(() => addDays(todayISO(), -1));
  // Weekly color view (item 9): the week always starts Saturday.
  const [weekAnchor, setWeekAnchor] = useState(() => weekStartISO(todayISO()));
  const [colWidth, setColWidth] = useState(COL_WIDTH);
  // Date-range picker: pick a start day and a length (7 / 10 / 30 days) —
  // the view starts on the chosen day and spans the chosen length.
  const [rangeStart, setRangeStart] = useState(() => addDays(todayISO(), -1));
  const [customDays, setCustomDays] = useState<number | null>(null);

  // Data
  const [rooms, setRooms] = useState<CalRoom[]>([]);
  const [suites, setSuites] = useState<CalSuite[]>([]);
  const [stays, setStays] = useState<CalStay[]>([]);
  const [channelBlocks, setChannelBlocks] = useState<CalBlock[]>([]);
  const [selectedBlock, setSelectedBlock] = useState<CalBlock | null>(null);
  const [loading, setLoading] = useState(false);

  // Filters
  const [search, setSearch] = useState('');
  const [filterBuilding, setFilterBuilding] = useState('');
  const [filterFloor, setFilterFloor] = useState('');
  const [filterType, setFilterType] = useState('');
  const [filterStatus, setFilterStatus] = useState('');

  // Selection & interaction
  const [selectedStay, setSelectedStay] = useState<CalStay | null>(null);
  // Two-step check-in confirm for blacklisted guests (migration 049):
  // the first click arms the warning for THIS stay id; the second posts.
  const [armedBlacklistStayId, setArmedBlacklistStayId] = useState<number | null>(null);
  const [swapSourceId, setSwapSourceId] = useState<number | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Drag state
  const [drag, setDrag] = useState<{ stayId: number; mode: 'move' | 'resize-end' | 'resize-start'; startX: number; origIn: string; origOut: string; origRoomId: number } | null>(null);
  const [dragPreview, setDragPreview] = useState<{ stayId: number; newIn: string; newOut: string; newRoomId: number } | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);

  const weekDates = useMemo(() => buildWeeklyWeek(weekAnchor), [weekAnchor]);
  const daysCount = viewMode === 'colorweek' ? 7 : (customDays ?? (viewMode === 'week' ? 10 : viewMode === 'twoweeks' ? 14 : 30));
  const dates = useMemo(
    () => (viewMode === 'colorweek' ? weekDates : Array.from({ length: daysCount }, (_, i) => addDays(anchorDate, i))),
    [anchorDate, daysCount, viewMode, weekDates],
  );
  const today = todayISO();

  // ── Load calendar data ─────────────────────────────────────────────────────
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const startDate = dates[0];
      const endDate = dates[dates.length - 1];
      const data = await apiFetch<{ rooms: CalRoom[]; stays: CalStay[]; suites?: CalSuite[]; channelBlocks?: CalBlock[] }>(
        `/api/reservations/calendar?startDate=${startDate}&endDate=${endDate}`
      );
      setRooms(data.rooms || []);
      setSuites(data.suites || []);
      setStays(data.stays || []);
      setChannelBlocks(data.channelBlocks || []);
    } catch { /* ignore */ } finally { setLoading(false); }
  }, [anchorDate, viewMode, customDays, weekAnchor]);

  useEffect(() => { load(); }, [anchorDate, viewMode, customDays, weekAnchor, refreshSignal]);

  // ── Derived / filtered data ────────────────────────────────────────────────
  const buildings = useMemo(() => [...new Set(rooms.map(r => r.building_name_ar))], [rooms]);
  const floors    = useMemo(() => [...new Set(rooms.map(r => r.floor_name_ar))], [rooms]);
  const types     = useMemo(() => [...new Set(rooms.map(r => r.room_type_name_ar))], [rooms]);

  // Shared by the Gantt and weekly views (src/lib/weeklyCalendar).
  const filteredRooms = useMemo(() => applyRoomFilters(rooms, {
    building: filterBuilding, floor: filterFloor, type: filterType, status: filterStatus, search,
  }), [rooms, filterBuilding, filterFloor, filterType, filterStatus, search]);

  // ── Suite grouping: a suite's rooms sit consecutively under one suite
  // header row, so a suite is never scattered across the calendar. Each
  // header shows the suite status for the visible range (free / partially
  // occupied / fully booked) and, when a whole-suite booking overlaps the
  // range, one connected violet bar across the header row.
  const SUITE_HEADER_HEIGHT = 34;
  type DisplayRow =
    | { kind: 'suite-header'; suite: CalSuite; height: number }
    | { kind: 'room'; room: CalRoom; height: number };
  const displayRows = useMemo<DisplayRow[]>(() => {
    const rows: DisplayRow[] = [];
    const suiteById = new Map(suites.map(s => [s.id, s]));
    const placedRoomIds = new Set<number>();
    // Suites first, in name order, children in room-number order.
    const suiteRooms = filteredRooms.filter(r => r.suite_id && suiteById.has(r.suite_id));
    const suiteIds = [...new Set(suiteRooms.map(r => r.suite_id as number))];
    for (const sid of suiteIds) {
      const suite = suiteById.get(sid)!;
      const children = suiteRooms.filter(r => r.suite_id === sid).sort((a, b) => a.room_number.localeCompare(b.room_number, 'en', { numeric: true }));
      if (children.length === 0) continue;
      rows.push({ kind: 'suite-header', suite, height: SUITE_HEADER_HEIGHT });
      for (const room of children) { rows.push({ kind: 'room', room, height: ROW_HEIGHT }); placedRoomIds.add(room.id); }
    }
    for (const room of filteredRooms) {
      if (!placedRoomIds.has(room.id)) rows.push({ kind: 'room', room, height: ROW_HEIGHT });
    }
    return rows;
  }, [filteredRooms, suites]);

  // Row Y offsets (header rows are shorter than room rows) — used by drag.
  const rowOffsets = useMemo(() => {
    let top = 0;
    return displayRows.map(r => { const o = { top, height: r.height }; top += r.height; return o; });
  }, [displayRows]);

  // ── Navigation ─────────────────────────────────────────────────────────────
  // In the weekly color view navigation steps a whole week at a time.
  const goBack = () => { if (viewMode === 'colorweek') setWeekAnchor(d => addDays(d, -7)); else setAnchorDate(d => addDays(d, -Math.ceil(daysCount / 2))); };
  const goFwd  = () => { if (viewMode === 'colorweek') setWeekAnchor(d => addDays(d, 7)); else setAnchorDate(d => addDays(d, Math.ceil(daysCount / 2))); };
  const goToday = () => { setCustomDays(null); if (viewMode === 'colorweek') setWeekAnchor(weekStartISO(today)); else setAnchorDate(addDays(today, -1)); };
  const applyRange = (days: number) => { setCustomDays(days); setAnchorDate(rangeStart); };
  const setView = (v: 'week' | 'twoweeks' | 'month' | 'colorweek') => { setCustomDays(null); setViewMode(v); if (v === 'colorweek') setWeekAnchor(weekStartISO(anchorDate)); };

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
    // Header rows are not rooms — a drag landing on one maps to the nearest
    // room row below it (or the room above it at the very bottom).
    for (let i = 0; i < displayRows.length; i++) {
      const o = rowOffsets[i];
      if (y >= o.top && y < o.top + o.height) {
        const row = displayRows[i];
        if (row.kind === 'room') return row.room;
        for (let j = i + 1; j < displayRows.length; j++) { const r = displayRows[j]; if (r.kind === 'room') return r.room; }
        for (let j = i - 1; j >= 0; j--) { const r = displayRows[j]; if (r.kind === 'room') return r.room; }
        return null;
      }
    }
    return null;
  }, [displayRows, rowOffsets]);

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
        setFeedback({ type: 'err', text: errMessage(err) });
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
      setFeedback({ type: 'err', text: errMessage(err) });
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

  // Weekly color view: arrivals / departures per day, shown in the day headers.
  const weekMovements = useMemo(
    () => (viewMode === 'colorweek' ? countWeekMovements(dates, stays) : {}),
    [viewMode, dates, stays],
  );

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
          <HelpTip text={HELP.calendar} />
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
          {(['week', 'twoweeks', 'month', 'colorweek'] as const).map(v => (
            <button key={v} onClick={() => setView(v)}
              className={`px-3 py-1.5 text-xs rounded font-medium transition-colors ${viewMode === v && !customDays ? 'bg-white dark:bg-slate-600 shadow-sm' : ''}`}>
              {v === 'week' ? (ar ? '10 أيام' : '10d') : v === 'twoweeks' ? (ar ? '14 يوم' : '14d') : v === 'month' ? (ar ? 'شهر' : 'Month') : (ar ? '🎨 أسبوعي ملون' : '🎨 Color week')}
            </button>
          ))}
        </div>

        {/* Date-range picker: pick a start day, then 7 / 10 / 30 days from it — Gantt views only */}
        {viewMode !== 'colorweek' && (
        <div className="flex items-center gap-1.5 bg-violet-50 dark:bg-violet-900/20 border border-violet-200 dark:border-violet-800 rounded-lg px-2 py-1">
          <span className="text-xs font-semibold text-violet-700 dark:text-violet-300">{ar ? 'من يوم:' : 'From:'}</span>
          <input
            type="date"
            value={rangeStart}
            onChange={e => { const v = e.target.value; setRangeStart(v); if (customDays) setAnchorDate(v); }}
            className="text-xs py-1 px-1.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800"
          />
          {[7, 10, 30].map(d => (
            <button key={d} onClick={() => applyRange(d)}
              className={`px-2.5 py-1 text-xs rounded font-bold transition-colors ${customDays === d ? 'bg-violet-600 text-white shadow-sm' : 'bg-white dark:bg-slate-700 hover:bg-violet-100 dark:hover:bg-violet-900/40'}`}>
              {d === 30 ? (ar ? 'شهر' : 'Month') : (ar ? `${d} أيام` : `${d}d`)}
            </button>
          ))}
          {customDays && (
            <span className="text-[11px] text-violet-700 dark:text-violet-300 font-medium">
              {ar ? `من ${dates[0]} إلى ${dates[dates.length - 1]} (${daysCount} يوم)` : `From ${dates[0]} to ${dates[dates.length - 1]} (${daysCount}d)`}
            </span>
          )}
        </div>
        )}

        {/* Zoom — Gantt views only */}
        {viewMode !== 'colorweek' && (
        <div className="flex items-center gap-1">
          <button onClick={() => setColWidth(w => Math.max(32, w - 8))} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700" title="-"><ZoomOut size={15} /></button>
          <button onClick={() => setColWidth(w => Math.min(120, w + 8))} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700" title="+"><ZoomIn size={15} /></button>
        </div>
        )}

        {/* Filters */}
        <div className="relative">
          <Search size={13} className="absolute top-2 start-2.5 text-slate-400" />
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder={ar ? 'بحث...' : 'Search...'}
            className="input ps-7 text-xs py-1.5 w-32" />
        </div>
        <select value={filterBuilding} onChange={e => setFilterBuilding(e.target.value)} className="input text-xs py-1.5 w-40">
          <option value="">{ar ? 'المبنى' : 'Building'}</option>
          {buildings.map(b => <option key={b}>{b}</option>)}
        </select>
        <select value={filterFloor} onChange={e => setFilterFloor(e.target.value)} className="input text-xs py-1.5 w-40">
          <option value="">{ar ? 'الطابق' : 'Floor'}</option>
          {floors.map(f => <option key={f}>{f}</option>)}
        </select>
        <select value={filterType} onChange={e => setFilterType(e.target.value)} className="input text-xs py-1.5 w-40">
          <option value="">{ar ? 'نوع الغرفة' : 'Room Type'}</option>
          {types.map(t => <option key={t}>{t}</option>)}
        </select>
        <select value={filterStatus} onChange={e => setFilterStatus(e.target.value)} className="input text-xs py-1.5 w-40">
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

      {/* Legend — weekly colors in the color-week view, Gantt legend otherwise */}
      {viewMode === 'colorweek' ? (
        <div className="flex flex-wrap gap-3 text-xs">
          {(['staying', 'booked', 'arrival', 'departure', 'handover'] as const).map((s) => (
            <div key={s} className="flex items-center gap-1.5">
              <div className={`w-3 h-3 rounded-sm ${WEEKLY_STATE_META[s].cellClass.split(' ')[0]}`} />
              <span className="text-slate-500">{ar ? WEEKLY_STATE_META[s].ar : WEEKLY_STATE_META[s].en}</span>
            </div>
          ))}
          <div className="flex items-center gap-1.5">
            <div className="w-3 h-3 rounded-sm" style={{ background: 'linear-gradient(to bottom, #f97316 50%, #14b8a6 50%)' }} />
            <span className="text-slate-500">{ar ? 'مغادرة + وصول (نفس اليوم)' : 'Turnover (same day)'}</span>
          </div>
          <div className="flex items-center gap-1.5">
            <div className="w-3 h-3 rounded-sm bg-slate-400" style={{ backgroundImage: 'repeating-linear-gradient(45deg, rgba(255,255,255,0.35) 0 6px, transparent 6px 12px)' }} />
            <span className="text-slate-500">{ar ? 'محظور من القناة' : 'Channel block'}</span>
          </div>
          <div className="flex items-center gap-1.5">
            <div className="w-3 h-3 rounded-sm bg-blue-200 border border-blue-400 border-dashed" />
            <span className="text-slate-500">{ar ? 'اليوم' : 'Today'}</span>
          </div>
        </div>
      ) : (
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
        <div className="flex items-center gap-1.5">
          <div className="w-3 h-3 rounded-sm bg-violet-600" />
          <span className="text-slate-500">{ar ? 'سويت كامل محجوز' : 'Whole suite booked'}</span>
        </div>
        <div className="flex items-center gap-1.5">
          <div className="w-3 h-3 rounded-sm bg-amber-400" />
          <span className="text-slate-500">{ar ? 'سويت مشغول جزئياً' : 'Suite partially occupied'}</span>
        </div>
      </div>
      )}

      {/* ── THE WEEKLY COLOR GRID (item 9) or THE GANTT GRID ─────────────── */}
      {viewMode === 'colorweek' && (
        <WeeklyColorGrid
          lang={lang}
          rooms={filteredRooms}
          stays={stays}
          channelBlocks={channelBlocks}
          dates={dates}
          today={today}
          loading={loading}
          movements={weekMovements}
          onSelectStay={setSelectedStay}
          onSelectBlock={(b) => { setSelectedBlock(b); setSelectedStay(null); }}
        />
      )}
      {viewMode !== 'colorweek' && (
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
            {displayRows.map((row) => {
              // ── Suite header row: groups the suite's rooms below it and
              // shows at a glance whether the suite is free / partially
              // occupied / fully booked, with one connected bar for each
              // whole-suite booking overlapping the visible range.
              if (row.kind === 'suite-header') {
                const suite = row.suite;
                const badge =
                  suite.status === 'FULL'
                    ? 'bg-violet-600 text-white'
                    : suite.status === 'PARTIAL'
                      ? 'bg-amber-400 text-amber-900'
                      : 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300';
                const statusText =
                  suite.status === 'FULL'
                    ? (ar ? 'سويت كامل محجوز' : 'Whole suite booked')
                    : suite.status === 'PARTIAL'
                      ? (ar ? `مشغول جزئياً (${suite.occupiedCount}/${suite.totalCount})` : `Partially occupied (${suite.occupiedCount}/${suite.totalCount})`)
                      : (ar ? 'متاح كاملاً' : 'Fully available');
                return (
                  <div key={`suite-${suite.id}`} className="flex border-b border-violet-200 dark:border-violet-800 bg-violet-50/60 dark:bg-violet-900/10"
                    style={{ height: row.height }}>
                    <div className="sticky start-0 z-10 bg-violet-50 dark:bg-violet-950 border-e border-violet-200 dark:border-violet-800 flex-shrink-0 w-28 px-2 flex flex-col justify-center">
                      <div className="font-bold text-xs text-violet-800 dark:text-violet-200 truncate" title={ar ? suite.nameAr : suite.nameEn}>
                        🏨 {ar ? suite.nameAr : suite.nameEn}
                      </div>
                      <div className={`text-[10px] px-1.5 py-0.5 rounded-full inline-block mt-0.5 font-bold w-fit ${badge}`}>{statusText}</div>
                    </div>
                    <div className="relative flex" style={{ width: daysCount * colWidth, height: row.height }}>
                      {dates.map(d => (
                        <div key={d} style={{ width: colWidth }}
                          className={`flex-shrink-0 h-full border-e border-violet-100 dark:border-violet-900/50 ${d === today ? 'bg-blue-50/40 dark:bg-blue-900/10' : ''}`} />
                      ))}
                      {suite.wholeBookings.map(wb => {
                        const pseudo = { check_in_date: wb.checkInDate, check_out_date: wb.checkOutDate, effectiveCheckInDate: wb.checkInDate, effectiveCheckOutDate: wb.checkOutDate } as CalStay;
                        const { width, left } = getStayGeometry(pseudo);
                        if (width <= 0) return null;
                        const firstStay = stays.find(s => s.booking_id === wb.bookingId);
                        return (
                          <div key={wb.bookingId}
                            className="absolute top-1 rounded-md bg-violet-600 hover:bg-violet-700 text-white text-[11px] overflow-hidden cursor-pointer z-10 shadow"
                            style={{ left, width, height: row.height - 8 }}
                            title={`${ar ? wb.guestNameAr || wb.guestName : wb.guestName} — ${wb.bookingNumber}`}
                            onClick={() => { if (firstStay) setSelectedStay(firstStay); else if (onOpenBooking) onOpenBooking(wb.bookingId); }}>
                            <div className="px-2 py-1 h-full flex items-center gap-1 truncate font-bold">
                              <span>🏨 {ar ? 'سويت كامل' : 'Whole suite'}</span>
                              <span className="truncate">{ar ? (wb.guestNameAr || wb.guestName) : wb.guestName} • {wb.bookingNumber}</span>
                            </div>
                          </div>
                        );
                      })}
                      {suite.wholeBookings.length === 0 && (
                        <div className="absolute inset-0 flex items-center px-2 text-[11px] text-violet-400">
                          {ar ? `سعر السويت الكامل: ${fmtMoney(suite.wholeRate, cur)} / ليلة` : `Whole suite: ${fmtMoney(suite.wholeRate, cur)} / night`}
                        </div>
                      )}
                    </div>
                  </div>
                );
              }

              const room = row.room;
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
                  className={`flex border-b border-slate-100 dark:border-slate-800 hover:bg-slate-50/50 dark:hover:bg-slate-800/30 transition-colors ${swapSourceId ? 'cursor-pointer' : ''} ${room.suite_id ? 'border-s-4 border-s-violet-400' : ''}`}
                  style={{ height: ROW_HEIGHT }}
                  onClick={() => { if (swapSourceId) handleRoomSwap(room.id); }}>
                  {/* Room label */}
                  <div className={`sticky start-0 z-10 bg-white dark:bg-slate-900 border-e border-slate-100 dark:border-slate-800 flex-shrink-0 w-28 px-2 flex flex-col justify-center group ${swapSourceId ? 'bg-purple-50 dark:bg-purple-900/20' : ''}`}>
                    <div className="font-mono font-bold text-sm">{room.room_number}{room.suite_id && <span className="ms-1 text-[10px] text-violet-600 font-bold">◆ {ar ? 'سويت' : 'Suite'}</span>}</div>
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
                              {stay.status === 'TENTATIVE' && <span className="ms-1 px-1 py-0.5 rounded bg-slate-950/25 text-[10px] font-extrabold">{ar ? 'قيد الانتظار' : 'Tentative'}</span>}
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

                    {/* Channel blocks (iCal): hatched bars, visually distinct
                        from Kelany stays — grey-blue Booking.com, coral Airbnb,
                        red-hatched on conflict. Clicking opens the detail panel. */}
                    {channelBlocks.filter(b => b.room_id === room.id).map(block => {
                      const startCol = Math.max(0, dateToCol(block.start_date));
                      const endCol = Math.min(daysCount, dateToCol(block.end_date));
                      const width = Math.max(0, (endCol - startCol) * colWidth - 4);
                      const left = startCol * colWidth + 2;
                      if (width <= 0) return null;
                      const isConflict = block.status === 'CONFLICT';
                      const isAirbnb = block.channel_code === 'AIRBNB';
                      return (
                        <div
                          key={`ch-${block.id}`}
                          className={`absolute top-1 rounded-md text-white text-[11px] overflow-hidden cursor-pointer select-none z-10 border border-dashed border-white/70 ${isConflict ? 'bg-rose-500/85' : isAirbnb ? 'bg-orange-400/85' : 'bg-slate-500/85'}`}
                          style={{ left, width, height: ROW_HEIGHT - 8, backgroundImage: 'repeating-linear-gradient(45deg, rgba(255,255,255,0.25) 0 6px, transparent 6px 12px)' }}
                          title={`${block.channel_name_ar} — ${block.start_date} → ${block.end_date}${isConflict ? ' — ⚠ تعارض' : ''}`}
                          onClick={e => { e.stopPropagation(); setSelectedBlock(block); setSelectedStay(null); }}
                        >
                          <div className="px-2 py-1 h-full flex flex-col justify-center overflow-hidden">
                            <div className="font-bold truncate leading-tight">
                              {isConflict ? '⚠ ' : ''}{block.channel_name_ar}{block.kind === 'BLOCK' ? (ar ? ' — حظر' : ' — block') : ''}
                            </div>
                            <div className="opacity-80 truncate">{block.start_date} → {block.end_date}</div>
                          </div>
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
      )}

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
              {selectedStay.status === 'TENTATIVE' && (
                <div className="mt-2 p-2.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-200 text-xs font-bold">
                  {ar
                    ? `حجز قيد الانتظار — الغرفة محجوزة ولا يُحسب إيرادًا مؤكدًا${selectedStay.tentative_deadline_at ? ` — ينتهي التأكيد: ${tentativeDeadlineLabel(selectedStay.tentative_deadline_at)}` : ''}`
                    : `Tentative booking — room held, not confirmed revenue${selectedStay.tentative_deadline_at ? ` — confirm by: ${tentativeDeadlineLabel(selectedStay.tentative_deadline_at)}` : ''}`}
                </div>
              )}
              {/* Blacklist warning (migration 049): shown in the stay
                  panel before check-in — a warning only; the check-in
                  button below becomes a two-step confirm. */}
              {selectedStay.is_blacklisted ? (
                <div className="mt-2 p-2.5 rounded-lg bg-red-50 dark:bg-red-900/30 border border-red-300 dark:border-red-800 text-red-800 dark:text-red-200 text-xs font-semibold space-y-0.5">
                  <div className="font-extrabold">⚠ {ar ? 'تحذير: هذا الضيف في القائمة السوداء' : 'Warning: this guest is blacklisted'}</div>
                  <div>{ar ? 'السبب: ' : 'Reason: '}{selectedStay.blacklist_reason || (ar ? 'بدون سبب مسجل — راجع المدير' : 'No reason on file — check with the manager')}</div>
                </div>
              ) : selectedStay.vip_level && selectedStay.vip_level !== 'STANDARD' ? (
                <div className="mt-2 inline-block px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-200 text-xs font-extrabold">
                  {selectedStay.vip_level === 'VIP' ? 'VIP' : ar ? 'ذهبي' : 'Gold'}
                  {selectedStay.vip_reason ? ` — ${selectedStay.vip_reason}` : ''}
                </div>
              ) : null}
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
                    // Blacklist two-step (migration 049): the first click
                    // only arms the warning; the second — labelled as
                    // «رغم التحذير» — posts. Never a silent check-in.
                    if (selectedStay.is_blacklisted && armedBlacklistStayId !== selectedStay.id) {
                      setArmedBlacklistStayId(selectedStay.id);
                      return;
                    }
                    try {
                      await apiFetch(`/api/reservations/stays/${selectedStay.id}/check-in`, { method: 'POST', idempotent: true, body: '{}' });
                      setFeedback({ type: 'ok', text: ar ? 'تم تسجيل الوصول ✓' : 'Checked in ✓' });
                      setArmedBlacklistStayId(null);
                      setSelectedStay(null);
                      load();
                    } catch (err: unknown) {
                      setFeedback({ type: 'err', text: errMessage(err) });
                    }
                  }}
                  className={`btn-xs flex items-center gap-1 ${selectedStay.is_blacklisted && armedBlacklistStayId === selectedStay.id ? 'bg-red-600 text-white' : 'btn-green'}`}
                >
                  <LogIn size={13} /> {selectedStay.is_blacklisted && armedBlacklistStayId === selectedStay.id ? (ar ? 'تأكيد تسجيل الوصول رغم التحذير' : 'Confirm check-in despite warning') : selectedStay.is_blacklisted ? (ar ? 'تسجيل وصول — تحذير: قائمة سوداء' : 'Check-in — warning: blacklisted') : (ar ? 'تسجيل وصول' : 'Check-in')}
                </button>
              )}
              {selectedStay.status === 'TENTATIVE' && (
                <button
                  onClick={async () => {
                    try {
                      await apiFetch(`/api/reservations/bookings/${selectedStay.booking_id}/status`, { method: 'POST', idempotent: true, body: JSON.stringify({ status: 'CONFIRMED' }) });
                      setFeedback({ type: 'ok', text: ar ? 'تم تأكيد الحجز ✓' : 'Booking confirmed ✓' });
                      setSelectedStay(null);
                      load();
                    } catch (err: unknown) {
                      setFeedback({ type: 'err', text: errMessage(err) });
                    }
                  }}
                  className="btn-xs bg-amber-500 hover:bg-amber-600 text-slate-950 font-extrabold flex items-center gap-1"
                >
                  {ar ? 'تأكيد الحجز' : 'Confirm booking'}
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
                      setFeedback({ type: 'err', text: errMessage(err) });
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

      {/* ── SELECTED CHANNEL BLOCK DETAIL PANEL ───────────────────────────── */}
      {selectedBlock && (
        <div className="card p-4 border-2 border-rose-200 dark:border-rose-700 bg-white dark:bg-slate-900 shadow-md">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex-1 min-w-[220px]">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-bold text-[#0d2a45] dark:text-white">{selectedBlock.channel_name_ar} — {ar ? 'محظور من القناة' : 'Channel block'}</span>
                <span className={`px-2 py-0.5 rounded-full text-xs font-medium text-white ${selectedBlock.status === 'CONFLICT' ? 'bg-rose-500' : 'bg-slate-500'}`}>
                  {selectedBlock.status === 'CONFLICT' ? (ar ? '⚠ تعارض مع حجز كيلاني' : '⚠ Conflict with a Kelany stay') : (ar ? 'محظور' : 'Blocked')}
                </span>
              </div>
              <div className="text-xs text-slate-500 mt-1 flex flex-wrap gap-3">
                <span>🛏 #{selectedBlock.room_number}</span>
                <span>📅 {selectedBlock.start_date} → {selectedBlock.end_date}</span>
                <span>{selectedBlock.kind === 'BLOCK' ? (ar ? 'حظر يدوي في القناة' : 'Manual block on the channel') : (ar ? 'حجز من القناة' : 'Channel reservation')}</span>
                {selectedBlock.indistinguishable ? <span>{ar ? 'بوكينج: لا يُميَّز الحجز عن الإغلاق اليدوي' : 'Booking.com: booking vs manual close indistinguishable'}</span> : null}
              </div>
              <p className="text-[11px] text-slate-400 mt-1">{ar ? 'هذا الحظر يمنع حجزاً مباشراً جديداً على هذه الليالي. إدارته (تحرير/حل تعارض) من صفحة القنوات.' : 'This block prevents a new direct booking on these nights. Manage it (release / resolve conflict) from the Channels page.'}</p>
            </div>
            <button onClick={() => setSelectedBlock(null)} className="text-slate-400 hover:text-slate-600 px-1 cursor-pointer">✕</button>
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
