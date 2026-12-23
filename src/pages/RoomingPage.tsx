import React, { useEffect, useMemo, useState } from 'react';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import {
  AlertTriangle, ArrowRight, Banknote, BedDouble, CalendarDays,
  Clock, DoorOpen, History, LogIn, LogOut, Phone, Plus, RefreshCw,
  Shirt, Sparkles, UtensilsCrossed, Users, Wallet, Wrench, X
} from 'lucide-react';
import type { HotelProperty, Lang, RouteKey, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';
import type { BoardData, FrontDeskStay } from './frontdesk/types';
import { RateLines, PendingRateBadge, stayPendingRate, ChannelBadge, ChannelRow, ChannelReceivableNote, BOOKING_STATUS_META, STAY_STATUS_META, type PendingRateRequest, type StaySummary, type ChannelSource } from '../components/reservations/BookingCard';
import { tentativeDeadlineLabel } from '../lib/bookingConfirmation';
import { MultiCurrencyPaymentModal, type BookingFinancialsFull } from '../components/reservations/MultiCurrencyPaymentModal';
import { BookingWizardModal } from '../components/reservations/BookingWizardModal';
import { fetchContainers, type ContainerOption } from '../lib/containers';
import { confirmedCollectedOf, guestDueOf, type PendingWarning } from '../lib/guestDue';
import { GuestCreditLedgerModal } from '../components/GuestCreditLedgerModal';
import { errMessage } from '../lib/errors';
import { cairoToday, cairoDatePlus } from '../lib/dates';

// =====================================================================
// تسكين (Rooming) — the room-centric home of the receptionist.
//   كروكي (room map by floor) → click a room → ENTER a full ROOM PAGE
//   (own view, back button returns to the كروكي — NOT a popup).
//   Operations inside the room page ARE popups (pay, extend, check-out,
//   status change, new booking wizard).
//
// KEY RULE — «العمليات تبقي للنزيل»: operations belong to the GUEST
// (the stay / folio), never to the room number alone. Every action
// below carries a bookingId / stayId: payment posts to the booking,
// the buffet opens the STAYING GUEST'S CARD (focusBookingId), laundry
// and services are booked on the stay. The room is just where the
// guest is. An EMPTY room page therefore offers only room-level
// things: book now / book on a date / past guests / upcoming guests.
//
// Live sources only (no stale copy): GET /api/rooms (+ /rooms/meta),
// GET /api/frontdesk/board (stays + balances, approved payments only),
// GET /api/reservations/bookings (archive), GET /api/rooms/suites
// (whole-suite blocking), GET /api/reservations/bookings/:id (room
// page money + history). No new endpoint, no new tables.
// No-scroll: h-full flex column, content fits one screen on lg.
// =====================================================================

type StatusKey = 'AVAILABLE' | 'RESERVED' | 'OCCUPIED' | 'DIRTY' | 'CLEANING' | 'OUT_OF_SERVICE' | 'BLOCKED';

const STATUS_META: Record<StatusKey, { ar: string; en: string; card: string; chip: string }> = {
  AVAILABLE: { ar: 'متاحة', en: 'Available', card: 'border-emerald-300 bg-emerald-50 dark:bg-emerald-950/30 hover:bg-emerald-100', chip: 'bg-emerald-600 text-white' },
  RESERVED: { ar: 'محجوزة', en: 'Reserved', card: 'border-amber-300 bg-amber-50 dark:bg-amber-950/30 hover:bg-amber-100', chip: 'bg-amber-500 text-white' },
  OCCUPIED: { ar: 'مشغولة', en: 'Occupied', card: 'border-[#0d2a45] bg-[#0d2a45] text-white hover:bg-[#123a5e]', chip: 'bg-[#c9a227] text-[#0d2a45]' },
  DIRTY: { ar: 'متسخة', en: 'Dirty', card: 'border-rose-300 bg-rose-50 dark:bg-rose-950/30 hover:bg-rose-100', chip: 'bg-rose-600 text-white' },
  CLEANING: { ar: 'تنظيف', en: 'Cleaning', card: 'border-sky-300 bg-sky-50 dark:bg-sky-950/30 hover:bg-sky-100', chip: 'bg-sky-500 text-white' },
  OUT_OF_SERVICE: { ar: 'خارج الخدمة — صيانة', en: 'Out of service', card: 'border-slate-300 bg-slate-100 dark:bg-slate-800/60 hover:bg-slate-200', chip: 'bg-slate-500 text-white' },
  BLOCKED: { ar: 'محظورة', en: 'Blocked', card: 'border-violet-300 bg-violet-50 dark:bg-violet-950/30 hover:bg-violet-100', chip: 'bg-violet-600 text-white' }
};

interface RoomRow {
  id: number; building_id: number; floor_id: number; room_type_id: number;
  room_number: string; status: string; hk_status?: string;
  room_type_name_ar: string; room_type_name_en: string;
  effective_rate: number; base_rate: number;
  building_name_ar: string; building_name_en: string;
  floor_name_ar: string; floor_name_en: string;
  current_guest_info?: string | null;
  open_maintenance_count?: number;
  out_of_order_count?: number;
}

interface Meta { buildings: Array<{ id: number; name_ar: string; name_en: string }>; floors: Array<{ id: number; building_id: number; floor_number: number; name_ar: string; name_en: string }>; roomTypes: Array<{ id: number; name_ar: string; name_en: string }>; ratePlans: Array<{ id: number; name_ar: string; name_en: string; meal_plan: string }>; bookingSources: Array<{ id: number; name_ar: string; name_en: string }>; corporateAccounts: Array<{ id: number; name: string }>; }

interface ArchiveStay { id: number; room_id: number; room_number: string; status: string; check_in_date: string; check_out_date: string; room_type_name_ar: string; }
interface ArchiveBooking {
  id: number; booking_number: string; status: string; currency?: string;
  tentative_deadline_at?: string | null;
  full_name: string; full_name_ar: string; phone: string;
  /** Booking channel (migration 028) — bk.* carries channel_id /
      collection_mode; code/name arrive once the backend joins them. */
  channel_id?: number | null;
  channel_code?: string | null;
  channel_name_ar?: string | null;
  channel_name_en?: string | null;
  collection_mode?: string | null;
  external_reservation_code?: string | null;
  source_name_ar?: string;
  source_name_en?: string;
  stays: ArchiveStay[];
  financials?: { balanceDue: number; totalAmount: number; approvedCollected: number; pendingApprovalAmount: number; currency: string; guestDue?: number; pendingCoveredDue?: number; netCollected?: number };
  buffet?: { total: number; paid: number; remaining: number; ordersCount: number };
}

interface BookingDetail {
  booking: { id: number; booking_number: string; status: string; currency: string; primary_guest_id: number; full_name: string; full_name_ar: string; phone: string; channel_id?: number | null; channel_code?: string | null; channel_name_ar?: string | null; channel_name_en?: string | null; collection_mode?: string | null; external_reservation_code?: string | null; source_name_ar?: string; source_name_en?: string };
  stays: Array<ArchiveStay & { adults: number; children: number; nightly_rate: number; total_room_amount: number; base_nightly_rate?: number | null; live_base_rate?: number | null; channel_gross?: number | null; channel_commission?: number | null; channel_commission_rate?: number | null; channel_net_receivable?: number | null; collection_mode?: string | null; extension_of_stay_id?: number | null; direct_nightly_rate?: number | null; pendingRateRequest?: PendingRateRequest | null; pending_rate_request?: PendingRateRequest | null }>;
  charges: Array<{ id: number; description: string; total_amount: number; charge_type: string }>;
  payments: Array<{ id: number; amount: number; currency: string; status: string; payment_method: string }>;
  history: Array<{ id: number; action: string; details: string; created_at: string; user_name?: string }>;
  financials: BookingFinancialsFull;
  /** Guest credit (migration 041): the staying guest's balance —
   *  absent when the viewer may not see this guest (server-enforced). */
  guestCredit?: { currency: string; balance: number; available: number; pendingTopUp: number; pendingSpend: number; pendingRefund: number; reserved: number };
}

interface SuiteRow { id: number; name_ar: string; blockedRooms: string[]; status: string; children: Array<{ room_id: number; room_number: string }> }

/** Channel money for the room page's staying guest (mirrors the
    /api/channels/bookings/:id/money shape used by the details drawer). */
interface RoomChannelMoney {
  channelName?: string; channelGross?: number; channelCommission?: number; channelNet?: number;
  extensionTotal?: number; outstanding?: number;
  channelStays?: Array<{ id: number }>;
  booking?: { collection_mode?: string; channel_code?: string; channel_name_ar?: string; channel_name_en?: string };
}

const todayISO = () => cairoToday();
const tomorrowISO = () => cairoDatePlus(1);
const nightsBetween = (a: string, b: string) => Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 86400000));

interface RoomingPageProps {
  lang: Lang; user: UserSession; property: HotelProperty | null; refreshSignal: number;
  /** Global search handoff (program item 13, GAP §13): open this room's page once. */
  focusRoomId?: number | null;
  onClearFocusRoom?: () => void;
  onNavigate?: (route: RouteKey) => void;
  /** Open the buffet on the STAYING GUEST'S CARD (App sets focusBookingId). */
  onOpenBuffetCard?: (bookingId: number) => void;
  /** Open the booking in Reservations (App sets focusBookingId). */
  onOpenBooking?: (bookingId: number) => void;
}

export const RoomingPage: React.FC<RoomingPageProps> = ({ lang, user, property, refreshSignal, focusRoomId, onClearFocusRoom, onNavigate, onOpenBuffetCard, onOpenBooking }) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const perms = useMemo(() => new Set(user.permissions || []), [user]);
  const canPay = perms.has('payments.record');
  const canFrontDesk = perms.has('frontdesk.operate');
  const canHk = perms.has('housekeeping.operate') || perms.has('housekeeping.assign') || perms.has('rooms.manage');
  const canBook = perms.has('reservations.create');

  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState('');
  const [meta, setMeta] = useState<Meta | null>(null);
  const [rooms, setRooms] = useState<RoomRow[]>([]);
  const [board, setBoard] = useState<BoardData | null>(null);
  const [archive, setArchive] = useState<ArchiveBooking[]>([]);
  const [suites, setSuites] = useState<SuiteRow[]>([]);
  const [containers, setContainers] = useState<ContainerOption[]>([]);
  const [groups, setGroups] = useState<Array<{ id: number; group_code: string; group_name: string }>>([]);

  // View state: 'map' (كروكي) | 'archive' | 'room' (full room page).
  const [view, setView] = useState<'map' | 'archive' | 'room'>('map');
  const [selectedRoomId, setSelectedRoomId] = useState<number | null>(null);
  const [detail, setDetail] = useState<BookingDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  /** Channel money for the staying guest's booking (settlement state +
      channel name/code) — fetched only for channel bookings. */
  const [roomChannelMoney, setRoomChannelMoney] = useState<RoomChannelMoney | null>(null);
  /** Guest-credit ledger popup (migration 041) — balance + ledger +
   *  top-up / refund forms for the staying guest. */
  const [creditModalOpen, setCreditModalOpen] = useState(false);

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | StatusKey>('ALL');
  const [floorFilter, setFloorFilter] = useState<number | 'ALL'>('ALL');
  const [expandedFloors, setExpandedFloors] = useState<Record<number, boolean>>({});
  const [archiveTab, setArchiveTab] = useState<'upcoming' | 'current' | 'finished'>('current');
  const [archiveStatus, setArchiveStatus] = useState('');
  const [archivePage, setArchivePage] = useState(1);

  // Popups (operations inside the room page are popups — never drawers).
  const [wizard, setWizard] = useState<{ open: boolean; checkIn: string; checkOut: string; roomId: number | null }>({ open: false, checkIn: todayISO(), checkOut: tomorrowISO(), roomId: null });
  const [payBooking, setPayBooking] = useState<{ bookingId: number; bookingNumber: string; guestId?: number; stayId?: number; balanceDue: number } | null>(null);
  const [extendStay, setExtendStay] = useState<FrontDeskStay | null>(null);
  const [extendDate, setExtendDate] = useState('');
  const [confirmStay, setConfirmStay] = useState<{ stay: FrontDeskStay; kind: 'checkin' | 'checkout' } | null>(null);
  const [statusRoom, setStatusRoom] = useState<RoomRow | null>(null);
  const [newStatus, setNewStatus] = useState('DIRTY');
  const [busy, setBusy] = useState(false);
  // Empty-room "book on a specific day" picker.
  const [bookDateIn, setBookDateIn] = useState(todayISO());
  const [bookDateOut, setBookDateOut] = useState(tomorrowISO());

  const today = board?.today || todayISO();
  const baseCurrency = board?.baseCurrency || cur;

  const load = async () => {
    setMsg('');
    try {
      const [m, r, b, a, s, g] = await Promise.all([
        apiFetch<Meta>('/api/rooms/meta'),
        apiFetch<{ rooms: RoomRow[] }>('/api/rooms'),
        apiFetch<BoardData>('/api/frontdesk/board'),
        apiFetch<{ bookings: ArchiveBooking[] }>('/api/reservations/bookings?limit=200'),
        apiFetch<{ suites: SuiteRow[] }>(`/api/rooms/suites?checkInDate=${todayISO()}&checkOutDate=${tomorrowISO()}`).catch(() => ({ suites: [] as SuiteRow[] })),
        apiFetch<{ groups: typeof groups }>('/api/reservations/groups').catch(() => ({ groups: [] as typeof groups }))
      ]);
      setMeta(m); setRooms(r.rooms || []); setBoard(b); setArchive(a.bookings || []); setSuites(s.suites || []); setGroups(g.groups || []);
      fetchContainers().then(setContainers).catch(() => {});
    } catch (e) {
      setMsg(errMessage(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, [refreshSignal]);

  // ---- Live stay overlay: board stays keyed by room ----------------
  const staysByRoom = useMemo(() => {
    const map = new Map<number, { inHouse?: FrontDeskStay; confirmed?: FrontDeskStay; all: FrontDeskStay[] }>();
    if (!board) return map;
    const put = (st: FrontDeskStay, kind: 'inHouse' | 'confirmed') => {
      const roomId = (st as unknown as { room_id?: number }).room_id;
      if (!roomId) return;
      const cur = map.get(roomId) || { all: [] };
      cur.all.push(st);
      if (kind === 'inHouse') cur.inHouse = st;
      else if (!cur.confirmed || st.check_in_date < cur.confirmed.check_in_date) cur.confirmed = st;
      map.set(roomId, cur);
    };
    board.inHouse.forEach((s) => put(s, 'inHouse'));
    board.departures.forEach((s) => put(s, 'inHouse'));
    board.arrivals.forEach((s) => put(s, 'confirmed'));
    board.tomorrowArrivals.forEach((s) => put(s, 'confirmed'));
    board.overdue.forEach((s) => put(s, s.status === 'CHECKED_IN' ? 'inHouse' : 'confirmed'));
    return map;
  }, [board]);

  const blockedRoomNumbers = useMemo(() => {
    const set = new Set<string>();
    suites.forEach((s) => (s.blockedRooms || []).forEach((rn) => set.add(rn)));
    return set;
  }, [suites]);

  const statusOf = (room: RoomRow): StatusKey => {
    const st = staysByRoom.get(room.id);
    if (st?.inHouse) return 'OCCUPIED';
    if (room.status === 'MAINTENANCE' || room.status === 'OUT_OF_SERVICE' || Number(room.out_of_order_count || 0) > 0) return 'OUT_OF_SERVICE';
    if (room.hk_status === 'DIRTY' || room.status === 'DIRTY') return 'DIRTY';
    if (room.hk_status === 'CLEANING' || room.status === 'CLEANING') return 'CLEANING';
    if (blockedRoomNumbers.has(room.room_number) && !st?.confirmed) return 'BLOCKED';
    if (st?.confirmed || room.status === 'RESERVED') return 'RESERVED';
    return 'AVAILABLE';
  };

  const roomStay = (roomId: number) => staysByRoom.get(roomId);

  const counts = useMemo(() => {
    const c: Record<StatusKey, number> = { AVAILABLE: 0, RESERVED: 0, OCCUPIED: 0, DIRTY: 0, CLEANING: 0, OUT_OF_SERVICE: 0, BLOCKED: 0 };
    rooms.forEach((r) => { c[statusOf(r)] += 1; });
    return c;
  }, [rooms, board, suites]);

  const q = search.trim().toLowerCase();
  const filteredRooms = useMemo(() => rooms.filter((r) => {
    if (floorFilter !== 'ALL' && r.floor_id !== floorFilter) return false;
    if (statusFilter !== 'ALL' && statusOf(r) !== statusFilter) return false;
    if (!q) return true;
    const st = roomStay(r.id);
    const guest = st?.inHouse || st?.confirmed;
    return (
      r.room_number.toLowerCase().includes(q) ||
      r.room_type_name_ar.includes(search.trim()) || r.room_type_name_en.toLowerCase().includes(q) ||
      (guest?.full_name_ar || '').toLowerCase().includes(q) || (guest?.full_name || '').toLowerCase().includes(q) ||
      (guest?.phone || '').includes(q) || (guest?.booking_number || '').toLowerCase().includes(q)
    );
  }), [rooms, q, search, statusFilter, floorFilter, board, suites]);

  const floors = useMemo(() => {
    if (!meta) return [];
    return [...meta.floors].sort((a, b) => a.building_id - b.building_id || a.floor_number - b.floor_number).map((f) => ({
      ...f,
      buildingName: meta.buildings.find((b) => b.id === f.building_id)?.name_ar || '',
      rooms: filteredRooms.filter((r) => r.floor_id === f.id)
    })).filter((f) => f.rooms.length > 0);
  }, [meta, filteredRooms]);

  // ---- Room page: past + upcoming stays for THIS room --------------
  const selectedRoom = rooms.find((r) => r.id === selectedRoomId) || null;
  const selectedStay = selectedRoom ? roomStay(selectedRoom.id) : undefined;
  const activeStay = selectedStay?.inHouse || null;
  const nextStay = selectedStay?.confirmed || null;

  const roomPastStays = useMemo(() => {
    if (!selectedRoom) return [];
    const rows: Array<{ guest: string; phone: string; bookingNumber: string; in: string; out: string; status: string; channel: ChannelSource }> = [];
    archive.forEach((b) => b.stays.filter((s) => s.room_id === selectedRoom.id && (s.status === 'CHECKED_OUT' || s.status === 'CANCELLED' || s.status === 'NO_SHOW')).forEach((s) =>
      rows.push({ guest: b.full_name_ar || b.full_name, phone: b.phone || '', bookingNumber: b.booking_number, in: s.check_in_date, out: s.check_out_date, status: s.status, channel: { channel_id: b.channel_id ?? null, channel_code: b.channel_code ?? null, source_name_ar: b.source_name_ar ?? null, source_name_en: b.source_name_en ?? null, collection_mode: b.collection_mode ?? null } })));
    return rows.sort((a, b) => (a.out < b.out ? 1 : -1));
  }, [archive, selectedRoom]);

  const roomUpcoming = useMemo(() => {
    if (!selectedRoom) return [];
    const rows: Array<{ guest: string; phone: string; bookingNumber: string; bookingId: number; in: string; out: string; balance: number; currency: string; channel: ChannelSource; status: string; tentativeDeadlineAt: string | null }> = [];
    archive.forEach((b) => b.stays.filter((s) => s.room_id === selectedRoom.id && (s.status === 'CONFIRMED' || s.status === 'TENTATIVE') && s.check_out_date >= today).forEach((s) =>
      rows.push({ guest: b.full_name_ar || b.full_name, phone: b.phone || '', bookingNumber: b.booking_number, bookingId: b.id, in: s.check_in_date, out: s.check_out_date, balance: b.financials ? guestDueOf(b.financials) : 0, currency: b.financials?.currency || b.currency || cur, channel: { channel_id: b.channel_id ?? null, channel_code: b.channel_code ?? null, source_name_ar: b.source_name_ar ?? null, source_name_en: b.source_name_en ?? null, collection_mode: b.collection_mode ?? null }, status: s.status, tentativeDeadlineAt: b.tentative_deadline_at ?? null })));
    return rows.sort((a, b) => (a.in > b.in ? 1 : -1));
  }, [archive, selectedRoom, today]);

  const openRoom = (roomId: number) => {
    setSelectedRoomId(roomId);
    setDetail(null);
    setBookDateIn(todayISO());
    setBookDateOut(tomorrowISO());
    setView('room');
  };

  const backToMap = () => { setSelectedRoomId(null); setDetail(null); setView('map'); };

  // Global search handoff (program item 13, GAP §13): open the room's
  // existing page once, then consume the focus — same pattern as
  // focusBookingId in ReservationsPage.
  useEffect(() => {
    if (focusRoomId) {
      openRoom(focusRoomId);
      onClearFocusRoom?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRoomId, onClearFocusRoom]);

  // Load the staying guest's booking detail (money + history) when a
  // room with an active stay opens. The balance here must equal the
  // board balance_due for the same stay — same server summary.
  useEffect(() => {
    if (view !== 'room' || !selectedRoom) return;
    const stay = activeStay || nextStay;
    if (!stay) { setDetail(null); return; }
    setDetailLoading(true);
    apiFetch<BookingDetail>(`/api/reservations/bookings/${(stay as unknown as { booking_id: number }).booking_id}`)
      .then(setDetail)
      .catch(() => setDetail(null))
      .finally(() => setDetailLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, selectedRoomId, board]);

  // Channel money for the room page (settlement state + channel name):
  // fetched only once the detail shows a channel booking.
  useEffect(() => {
    if (!detail || !detail.booking.channel_id) { setRoomChannelMoney(null); return; }
    apiFetch<RoomChannelMoney>(`/api/channels/bookings/${detail.booking.id}/money`)
      .then(setRoomChannelMoney)
      .catch(() => setRoomChannelMoney(null));
  }, [detail]);

  const reloadAll = async () => { await load(); };

  const act = async (fn: () => Promise<unknown>, okMsg: string) => {
    setMsg(''); setBusy(true);
    try { await fn(); setMsg(okMsg); await reloadAll(); }
    catch (e) { setMsg(errMessage(e)); }
    finally { setBusy(false); }
  };

  const doCheckIn = (stay: FrontDeskStay) => act(
    () => apiFetch(`/api/reservations/stays/${stay.id}/check-in`, { method: 'POST', idempotent: true, body: '{}' }),
    ar ? 'تم التسكين' : 'Checked in'
  );
  const doCheckOut = (stay: FrontDeskStay) => {
    // Own flow (not act()): the server returns `pendingWarning` when the
    // due was covered by pending payments only — surface it in the
    // message instead of a plain "done".
    setMsg(''); setBusy(true);
    apiFetch<{ pendingWarning?: PendingWarning }>(`/api/reservations/stays/${stay.id}/check-out`, { method: 'POST', idempotent: true, body: '{}' })
      .then(async (res) => {
        setMsg(res?.pendingWarning
          ? (ar ? `تم تسجيل الخروج — تنبيه: ${fmtMoney(res.pendingWarning.amount, res.pendingWarning.currency)} معلّق بانتظار التأكيد — لا يُحصَّل مرة ثانية.` : `Checked out — note: ${fmtMoney(res.pendingWarning.amount, res.pendingWarning.currency)} awaits confirmation — do not collect it again.`)
          : (ar ? 'تم تسجيل الخروج' : 'Checked out'));
        await reloadAll();
      })
      .catch((e) => setMsg(errMessage(e)))
      .finally(() => setBusy(false));
  };
  const doExtend = (stay: FrontDeskStay, newOut: string) => act(
    () => apiFetch(`/api/reservations/stays/${stay.id}`, { method: 'PATCH', body: JSON.stringify({ checkOutDate: newOut, reason: 'تمديد من صفحة الغرفة' }) }),
    ar ? 'تم التمديد' : 'Stay extended'
  );
  const doRequestCleaning = (room: RoomRow, stayId?: number) => act(
    () => apiFetch('/api/housekeeping/tasks', { method: 'POST', body: JSON.stringify({ roomId: room.id, taskType: 'CHECKOUT_CLEAN', stayId: stayId || null, notes: 'طلب تنظيف من صفحة التسكين' }) }),
    ar ? 'تم إرسال طلب التنظيف' : 'Cleaning requested'
  );
  const doChangeStatus = (room: RoomRow, status: string) => act(
    () => apiFetch(`/api/rooms/${room.id}/status`, { method: 'PATCH', body: JSON.stringify({ status, reason: 'تسكين' }) }),
    ar ? 'تم تغيير حالة الغرفة' : 'Room status updated'
  );

  // ---- Archive tabs -------------------------------------------------
  const archiveLists = useMemo(() => {
    const upcoming = archive.filter((b) => b.stays.some((s) => (s.status === 'CONFIRMED' || s.status === 'TENTATIVE') && s.check_out_date >= today))
      .sort((a, b) => (a.stays.find((s) => s.status === 'CONFIRMED' || s.status === 'TENTATIVE')?.check_in_date || '') > (b.stays.find((s) => s.status === 'CONFIRMED' || s.status === 'TENTATIVE')?.check_in_date || '') ? 1 : -1);
    const current = archive.filter((b) => b.stays.some((s) => s.status === 'CHECKED_IN'))
      .sort((a, b) => (a.stays.find((s) => s.status === 'CHECKED_IN')?.room_number || '') > (b.stays.find((s) => s.status === 'CHECKED_IN')?.room_number || '') ? 1 : -1);
    const finished = archive.filter((b) => b.stays.length > 0 && b.stays.every((s) => ['CHECKED_OUT', 'CANCELLED', 'NO_SHOW'].includes(s.status)))
      .sort((a, b) => (a.stays[0]?.check_out_date || '') < (b.stays[0]?.check_out_date || '') ? 1 : -1);
    return { upcoming, current, finished };
  }, [archive, today]);
  const archiveRows = archiveLists[archiveTab];
  const archiveFiltered = archiveRows.filter((b) => (!archiveStatus || b.status === archiveStatus) && (!q || b.booking_number.toLowerCase().includes(q) || (b.full_name_ar || '').toLowerCase().includes(q) || (b.full_name || '').toLowerCase().includes(q) || (b.phone || '').includes(q) || b.stays.some((s) => s.room_number.includes(search.trim()))));
  const ARCHIVE_PAGE_SIZE = 8;
  const archivePages = Math.max(1, Math.ceil(archiveFiltered.length / ARCHIVE_PAGE_SIZE));
  const archivePageRows = archiveFiltered.slice((archivePage - 1) * ARCHIVE_PAGE_SIZE, archivePage * ARCHIVE_PAGE_SIZE);

  if (loading) return <div className="h-full p-4 text-xs text-slate-500">{ar ? 'جاري تحميل الكروكي...' : 'Loading room map...'}</div>;
  if (!board) return <div className="h-full p-4 text-xs text-rose-600">{msg || (ar ? 'تعذر تحميل البيانات' : 'Failed to load')}</div>;

  const statusKeys: StatusKey[] = ['AVAILABLE', 'RESERVED', 'OCCUPIED', 'DIRTY', 'CLEANING', 'OUT_OF_SERVICE', 'BLOCKED'];

  const roomCard = (room: RoomRow) => {
    const st = statusOf(room);
    const stay = roomStay(room.id);
    const guest = stay?.inHouse || stay?.confirmed;
    const meta = STATUS_META[st];
    const occupied = st === 'OCCUPIED';
    return (
      <button key={room.id} onClick={() => openRoom(room.id)} data-room={room.room_number}
        className={`text-start rounded-xl border-2 p-2.5 shadow-sm transition ${meta.card} ${occupied ? 'text-white' : 'text-slate-800 dark:text-slate-100'}`}>
        <div className="flex items-center justify-between gap-1">
          <span className="text-lg font-extrabold leading-none">{ar ? 'غرفة' : 'Room'} {room.room_number}</span>
          <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded-full ${meta.chip}`}>{meta.ar}</span>
        </div>
        {Number(room.open_maintenance_count || 0) > 0 && (
          <div className="mt-1 inline-flex items-center gap-1 text-[10px] font-extrabold px-1.5 py-0.5 rounded-full bg-rose-600 text-white">
            <Wrench className="w-3 h-3" />{ar ? `أعطال مفتوحة: ${room.open_maintenance_count}` : `Open faults: ${room.open_maintenance_count}`}
          </div>
        )}
        <div className={`text-[11px] mt-1 ${occupied ? 'text-slate-200' : 'text-slate-500'}`}>{ar ? room.room_type_name_ar : room.room_type_name_en} • {fmtMoney(room.effective_rate, baseCurrency)} / {ar ? 'ليلة' : 'night'}</div>
        {guest ? (
          <div className="mt-1.5 text-[11px] font-bold leading-tight">
            <div className="truncate">{guest.full_name_ar || guest.full_name}</div>
            {stay?.inHouse && (() => {
              // Guest view: the board sends guest_due (pending counts as
              // collected) alongside the official balance_due.
              const gDue = guest.guest_due ?? guest.balance_due ?? 0;
              const pend = guest.pending_amount ?? 0;
              if (gDue > 0) return <div className={occupied ? 'text-amber-300' : 'text-rose-600'}>{ar ? 'متبقي' : 'Due'}: {fmtMoney(gDue, guest.balance_currency || baseCurrency)}</div>;
              if (pend > 0) return <div className={occupied ? 'text-amber-300' : 'text-amber-600'}>{ar ? 'بانتظار التأكيد' : 'Awaiting confirmation'}: {fmtMoney(pend, guest.balance_currency || baseCurrency)}</div>;
              return <div className={occupied ? 'text-emerald-300' : 'text-emerald-600'}>{ar ? 'مدفوعة بالكامل' : 'Fully paid'}</div>;
            })()}
            {stay?.confirmed && !stay?.inHouse && <div className={occupied ? 'text-slate-200' : 'text-slate-500'}>{ar ? 'وصول' : 'Arrival'} {guest.check_in_date}</div>}
          </div>
        ) : (
          <div className={`mt-1.5 text-[11px] ${occupied ? 'text-slate-200' : 'text-slate-400'}`}>
            {st === 'BLOCKED' ? (ar ? 'محظورة — جناح محجوز كاملاً' : 'Blocked — suite booked whole') : st === 'DIRTY' ? (ar ? 'تحتاج تنظيف' : 'Needs cleaning') : st === 'OUT_OF_SERVICE' ? (ar ? 'خارج الخدمة — محظورة من الحجز حتى إصلاح العطل' : 'Out of order — blocked from booking') : (ar ? 'جاهزة للحجز' : 'Ready to book')}
          </div>
        )}
      </button>
    );
  };

  return (
    <div className="h-full flex flex-col gap-2 overflow-x-hidden overflow-y-auto lg:overflow-hidden">
      {/* ===== Header (map + archive) ===== */}
      {view !== 'room' && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-extrabold text-[#0d2a45] dark:text-white">{ar ? `التسكين — كروكي الغرف (${today})` : `Rooming — Room Map (${today})`}</h2>
          <HelpTip text={HELP.rooming} />
          <div className="flex items-center gap-2">
            <div className="flex rounded-lg overflow-hidden border border-slate-300 dark:border-slate-700 text-[11px] font-bold">
              <button onClick={() => setView('map')} className={`px-3 py-1.5 ${view === 'map' ? 'bg-[#0d2a45] text-white' : 'bg-white dark:bg-slate-800'}`}>{ar ? 'الكروكي' : 'Map'}</button>
              <button onClick={() => { setView('archive'); setArchivePage(1); }} className={`px-3 py-1.5 ${view === 'archive' ? 'bg-[#0d2a45] text-white' : 'bg-white dark:bg-slate-800'}`}>{ar ? 'الأرشيف' : 'Archive'}</button>
            </div>
            <input type="text" value={search} onChange={(e) => { setSearch(e.target.value); setArchivePage(1); }}
              placeholder={ar ? 'بحث: غرفة، نزيل، هاتف، حجز...' : 'Search room, guest, phone, booking...'}
              className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs w-64" />
            <button onClick={reloadAll} className="p-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800" title={ar ? 'تحديث' : 'Refresh'}><RefreshCw className="w-4 h-4" /></button>
          </div>
        </div>
      )}
      {msg && view !== 'room' && <div className={`shrink-0 text-[11px] font-bold px-3 py-1.5 rounded-lg ${msg.includes('تنبيه') ? 'bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 border border-amber-300 dark:border-amber-800' : msg.includes('تم') || msg.includes('Checked') ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>{msg}</div>}

      {/* ===== MAP VIEW ===== */}
      {view === 'map' && (
        <>
          <div className="shrink-0 flex flex-wrap items-center gap-1.5">
            <button onClick={() => setStatusFilter('ALL')} className={`px-2.5 py-1 rounded-full text-[11px] font-bold border ${statusFilter === 'ALL' ? 'bg-[#0d2a45] text-white border-[#0d2a45]' : 'bg-white dark:bg-slate-800 border-slate-300 dark:border-slate-700'}`}>{ar ? 'الكل' : 'All'} ({rooms.length})</button>
            {statusKeys.map((k) => (
              <button key={k} onClick={() => setStatusFilter(statusFilter === k ? 'ALL' : k)} className={`px-2.5 py-1 rounded-full text-[11px] font-bold border ${statusFilter === k ? 'bg-[#0d2a45] text-white border-[#0d2a45]' : 'bg-white dark:bg-slate-800 border-slate-300 dark:border-slate-700'}`}>
                {STATUS_META[k].ar} ({counts[k]})
              </button>
            ))}
            <span className="mx-1 text-slate-300">|</span>
            <button onClick={() => setFloorFilter('ALL')} className={`px-2.5 py-1 rounded-full text-[11px] font-bold border ${floorFilter === 'ALL' ? 'bg-[#c9a227] text-[#0d2a45] border-[#c9a227]' : 'bg-white dark:bg-slate-800 border-slate-300 dark:border-slate-700'}`}>{ar ? 'كل الأدوار' : 'All floors'}</button>
            {(meta?.floors || []).map((f) => (
              <button key={f.id} onClick={() => setFloorFilter(floorFilter === f.id ? 'ALL' : f.id)} className={`px-2.5 py-1 rounded-full text-[11px] font-bold border ${floorFilter === f.id ? 'bg-[#c9a227] text-[#0d2a45] border-[#c9a227]' : 'bg-white dark:bg-slate-800 border-slate-300 dark:border-slate-700'}`}>{f.name_ar}</button>
            ))}
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto lg:overflow-hidden flex flex-col gap-2">
            {floors.length === 0 && <div className="text-xs text-slate-500 p-4">{ar ? 'لا غرف مطابقة' : 'No matching rooms'}</div>}
            {floors.map((f) => {
              const shown = expandedFloors[f.id] ? f.rooms : f.rooms.slice(0, 12);
              return (
                <section key={f.id} className="shrink-0 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white/60 dark:bg-slate-900/40 p-2">
                  <div className="flex items-center justify-between px-1 pb-1.5">
                    <h3 className="text-xs font-extrabold text-[#0d2a45] dark:text-white">{f.buildingName} — {f.name_ar}</h3>
                    <span className="text-[11px] text-slate-500">{f.rooms.length} {ar ? 'غرفة' : 'rooms'}</span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6 gap-2">
                    {shown.map(roomCard)}
                  </div>
                  {f.rooms.length > 12 && (
                    <button onClick={() => setExpandedFloors((p) => ({ ...p, [f.id]: !p[f.id] }))} className="mt-1.5 text-[11px] font-bold text-[#0d2a45] dark:text-amber-300 px-2">
                      {expandedFloors[f.id] ? (ar ? 'عرض أقل' : 'Show less') : (ar ? `عرض باقي الغرف (${f.rooms.length - 12})` : `Show remaining (${f.rooms.length - 12})`)}
                    </button>
                  )}
                </section>
              );
            })}
          </div>
        </>
      )}

      {/* ===== ARCHIVE VIEW ===== */}
      {view === 'archive' && (
        <>
          <div className="shrink-0 flex flex-wrap items-center gap-1.5">
            {([['upcoming', ar ? 'القادمة' : 'Upcoming'], ['current', ar ? 'الحالية' : 'Current'], ['finished', ar ? 'المنتهية' : 'Finished']] as const).map(([k, label]) => (
              <button key={k} onClick={() => { setArchiveTab(k); setArchivePage(1); }} className={`px-3 py-1.5 rounded-lg text-[11px] font-bold border ${archiveTab === k ? 'bg-[#0d2a45] text-white border-[#0d2a45]' : 'bg-white dark:bg-slate-800 border-slate-300 dark:border-slate-700'}`}>
                {label} ({archiveLists[k].length})
              </button>
            ))}
            <select value={archiveStatus} onChange={(e) => { setArchiveStatus(e.target.value); setArchivePage(1); }} className="input py-1.5 text-xs w-auto" aria-label={ar ? 'حالة الحجز' : 'Booking status'}>
              <option value="">{ar ? 'كل الحالات' : 'All statuses'}</option>
              {Object.entries(BOOKING_STATUS_META).map(([k, v]) => (
                <option key={k} value={k}>{ar ? v.ar : v.en}</option>
              ))}
            </select>
            <span className="text-[11px] text-slate-500">{ar ? 'اضغط على أي حجز لفتح صفحة غرفته' : 'Click any booking to open its room page'}</span>
          </div>
          <div className="flex-1 min-h-0 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 overflow-hidden flex flex-col">
            <div className="flex-1 overflow-y-auto">
              {archivePageRows.length === 0 && <div className="text-xs text-slate-500 p-4">{ar ? 'لا حجوزات في هذا التبويب' : 'No bookings in this tab'}</div>}
              {archivePageRows.map((b) => {
                const firstStay = b.stays[0];
                const roomNums = [...new Set(b.stays.map((s) => s.room_number))].join('، ');
                const archiveGuestDue = b.financials ? guestDueOf(b.financials) : 0;
                const archiveCur = b.financials?.currency || cur;
                return (
                  <button key={b.id} onClick={() => firstStay && openRoom(firstStay.room_id)}
                    className="w-full text-start px-3 py-2 border-b border-slate-100 dark:border-slate-800 hover:bg-amber-50/60 dark:hover:bg-slate-800 flex flex-wrap items-center gap-x-4 gap-y-1">
                    <span className="font-extrabold text-xs text-[#0d2a45] dark:text-white">{ar ? 'غرفة' : 'Room'} {roomNums}</span>
                    <span className="text-xs font-bold">{b.full_name_ar || b.full_name}</span>
                    <span className="text-[11px] text-slate-500">{b.booking_number}</span>
                    <span className="text-[11px] text-slate-500">{firstStay ? `${firstStay.check_in_date} ← ${firstStay.check_out_date}` : ''}</span>
                    <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${(BOOKING_STATUS_META[b.status] || BOOKING_STATUS_META.CONFIRMED).cls}`}>{ar ? (BOOKING_STATUS_META[b.status] || BOOKING_STATUS_META.CONFIRMED).ar : (BOOKING_STATUS_META[b.status] || BOOKING_STATUS_META.CONFIRMED).en}</span>
                    {b.status === 'TENTATIVE' && b.tentative_deadline_at && (
                      <span className="text-[11px] font-bold text-amber-700 dark:text-amber-300">{ar ? `ينتهي التأكيد: ${tentativeDeadlineLabel(b.tentative_deadline_at)}` : `Confirm by: ${tentativeDeadlineLabel(b.tentative_deadline_at)}`}</span>
                    )}
                    <ChannelBadge channel={b} ar={ar} />
                    {archiveGuestDue > 0 && <span className="text-[11px] font-bold text-rose-600">{ar ? 'متبقي' : 'Due'} {fmtMoney(archiveGuestDue, archiveCur)}</span>}
                    {archiveGuestDue <= 0 && <span className="text-[11px] font-bold text-emerald-600">{ar ? 'مدفوعة' : 'Paid'}</span>}
                  </button>
                );
              })}
            </div>
            {archivePages > 1 && (
              <div className="shrink-0 flex items-center justify-center gap-1 py-1.5 border-t border-slate-100 dark:border-slate-800">
                {Array.from({ length: archivePages }, (_, i) => i + 1).map((p) => (
                  <button key={p} onClick={() => setArchivePage(p)} className={`w-7 h-7 rounded-lg text-xs font-bold ${p === archivePage ? 'bg-[#0d2a45] text-white' : 'bg-slate-100 dark:bg-slate-800'}`}>{p}</button>
                ))}
              </div>
            )}
          </div>
        </>
      )}

      {/* ===== ROOM PAGE (full page, NOT a popup) ===== */}
      {view === 'room' && selectedRoom && (
        <RoomPageView
          ar={ar} room={selectedRoom} status={statusOf(selectedRoom)}
          activeStay={activeStay} nextStay={nextStay}
          detail={detail} detailLoading={detailLoading}
          channelMoney={roomChannelMoney}
          pastStays={roomPastStays} upcoming={roomUpcoming}
          bookDateIn={bookDateIn} bookDateOut={bookDateOut}
          setBookDateIn={setBookDateIn} setBookDateOut={setBookDateOut}
          baseCurrency={baseCurrency} msg={msg} busy={busy}
          canPay={canPay} canFrontDesk={canFrontDesk} canHk={canHk} canBook={canBook}
          onBack={backToMap}
          onBookNow={() => setWizard({ open: true, checkIn: todayISO(), checkOut: tomorrowISO(), roomId: selectedRoom.id })}
          onBookDate={() => setWizard({ open: true, checkIn: bookDateIn, checkOut: bookDateOut, roomId: selectedRoom.id })}
          onPay={() => detail && setPayBooking({ bookingId: detail.booking.id, bookingNumber: detail.booking.booking_number, guestId: detail.booking.primary_guest_id, stayId: activeStay?.id, balanceDue: guestDueOf(detail.financials) })}
          onOpenCredit={() => setCreditModalOpen(true)}
          onBuffet={() => detail && onOpenBuffetCard?.(detail.booking.id)}
          onLaundry={() => onNavigate?.('laundry')}
          onOpenBooking={() => detail && onOpenBooking?.(detail.booking.id)}
          onExtend={(stay) => { setExtendStay(stay); setExtendDate(stay.check_out_date); }}
          onCheckIn={(stay) => setConfirmStay({ stay, kind: 'checkin' })}
          onCheckOut={(stay) => setConfirmStay({ stay, kind: 'checkout' })}
          onRequestCleaning={() => doRequestCleaning(selectedRoom, activeStay?.id)}
          onChangeStatus={() => { setNewStatus('DIRTY'); setStatusRoom(selectedRoom); }}
          onOpenRoom={openRoom}
        />
      )}

      {/* ===== POPUPS: operations inside the room page ===== */}
      {creditModalOpen && detail && (
        <GuestCreditLedgerModal
          open={creditModalOpen}
          lang={lang}
          guestId={detail.booking.primary_guest_id}
          guestName={detail.booking.full_name_ar || detail.booking.full_name}
          baseCurrency={baseCurrency}
          canTopUp={canPay}
          onClose={() => setCreditModalOpen(false)}
          onChanged={() => {
            // Refresh the folio + credit after a top-up/refund.
            apiFetch<BookingDetail>(`/api/reservations/bookings/${detail.booking.id}`)
              .then(setDetail)
              .catch(() => undefined);
          }}
        />
      )}
      {wizard.open && meta && (
        <BookingWizardModal
          open={wizard.open} lang={lang} baseCurrency={baseCurrency}
          ratePlans={meta.ratePlans} bookingSources={meta.bookingSources}
          corporateAccounts={meta.corporateAccounts} groups={groups}
          initialCheckInDate={wizard.checkIn} initialCheckOutDate={wizard.checkOut}
          initialRoomId={wizard.roomId}
          onClose={() => setWizard((w) => ({ ...w, open: false }))}
          onCreated={(newId, action) => { reloadAll(); if (action !== 'refresh') { setWizard((w) => ({ ...w, open: false })); if (onOpenBooking) onOpenBooking(newId); } }}
        />
      )}
      {payBooking && (
        <MultiCurrencyPaymentModal
          open={!!payBooking} lang={lang} baseCurrency={baseCurrency}
          bookingId={payBooking.bookingId} bookingNumber={payBooking.bookingNumber}
          guestId={payBooking.guestId} stayId={payBooking.stayId}
          balanceDue={payBooking.balanceDue} containers={containers}
          canOverrideFx={perms.has('payments.fx_override')}
          onClose={() => setPayBooking(null)}
          onSuccess={() => { setPayBooking(null); reloadAll(); }}
        />
      )}
      {extendStay && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-md p-5 space-y-4 shadow-xl text-xs">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-sm">{ar ? `تمديد الإقامة — غرفة ${extendStay.room_number}` : `Extend stay — Room ${extendStay.room_number}`}</h3>
              <button onClick={() => setExtendStay(null)}><X className="w-4 h-4" /></button>
            </div>
            <div><label className="label">{ar ? 'تاريخ المغادرة الجديد' : 'New check-out date'}</label>
              <input type="date" value={extendDate} min={extendStay.check_out_date} onChange={(e) => setExtendDate(e.target.value)} className="input w-full" />
              <p className="text-[11px] text-slate-500 mt-1">{ar ? `من ${extendStay.check_out_date} إلى ${extendDate || '—'} — ${nightsBetween(extendStay.check_in_date, extendDate || extendStay.check_out_date)} ليلة إجمالاً` : `From ${extendStay.check_out_date} to ${extendDate || '—'}`}</p>
              <p className="text-[11px] text-slate-600 dark:text-slate-300 mt-1 font-semibold">
                {ar
                  ? `السعر المطبَّق على الليالي المضافة: ${fmtMoney(detail?.stays.find((s) => s.id === extendStay.id)?.nightly_rate ?? selectedRoom?.effective_rate ?? 0, detail?.booking.currency || baseCurrency)} /ليلة — نفس سعر الإقامة الحالي، بلا تغيير سعر.`
                  : `Rate applied to the added nights: ${fmtMoney(detail?.stays.find((s) => s.id === extendStay.id)?.nightly_rate ?? selectedRoom?.effective_rate ?? 0, detail?.booking.currency || baseCurrency)} /night — the stay's current rate, no rate change.`}
              </p>
              {(() => {
                const addedNights = nightsBetween(extendStay.check_out_date, extendDate || extendStay.check_out_date);
                const rate = detail?.stays.find((st) => st.id === extendStay.id)?.nightly_rate ?? selectedRoom?.effective_rate ?? 0;
                const cur = detail?.booking.currency || baseCurrency;
                const dueNow = detail ? guestDueOf(detail.financials) : 0;
                if (addedNights <= 0) return null;
                return (
                  <div className="mt-2 p-2.5 rounded-lg bg-blue-50 dark:bg-blue-900/20 border border-blue-100 dark:border-blue-900/40 font-semibold">
                    {ar
                      ? `التمديد: ${addedNights} ليلة × ${fmtMoney(rate, cur)} = ${fmtMoney(addedNights * rate, cur)} — المستحق بعد التمديد تقريبًا ${fmtMoney(dueNow + addedNights * rate, cur)} (قبل أي خصم أو ضريبة مطبقة على الحجز). لو الغرفة محجوزة بعد كده الخادم هيرفض ويقولك.`
                      : `Extension: ${addedNights} night(s) × ${fmtMoney(rate, cur)} = ${fmtMoney(addedNights * rate, cur)} — due after extension ≈ ${fmtMoney(dueNow + addedNights * rate, cur)} (before any booking discount/tax). If the room is booked afterwards the server refuses and says so.`}
                  </div>
                );
              })()}
              <div className="flex gap-1.5 mt-2">
                {[1, 2, 3, 7].map(n => (
                  <button key={n} type="button" onClick={() => {
                    const d = new Date(`${extendStay.check_out_date}T12:00:00Z`);
                    d.setUTCDate(d.getUTCDate() + n);
                    setExtendDate(d.toISOString().slice(0, 10));
                  }} className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 font-bold cursor-pointer">
                    {ar ? `+${n} ليلة` : `+${n} night${n > 1 ? 's' : ''}`}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex gap-2">
              <button disabled={busy || !extendDate || extendDate <= extendStay.check_out_date} onClick={() => { const s = extendStay; setExtendStay(null); doExtend(s, extendDate); }} className="flex-1 px-3 py-2 rounded-xl bg-[#0d2a45] text-white font-bold disabled:opacity-40">{ar ? 'تأكيد التمديد' : 'Confirm extension'}</button>
              <button onClick={() => setExtendStay(null)} className="px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </div>
        </div>
      )}
      {confirmStay && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-md p-5 space-y-4 shadow-xl text-xs">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-sm">{confirmStay.kind === 'checkin' ? (ar ? `تأكيد التسكين — غرفة ${confirmStay.stay.room_number}` : `Confirm check-in — Room ${confirmStay.stay.room_number}`) : (ar ? `تأكيد تسجيل الخروج — غرفة ${confirmStay.stay.room_number}` : `Confirm check-out — Room ${confirmStay.stay.room_number}`)}</h3>
              <button onClick={() => setConfirmStay(null)}><X className="w-4 h-4" /></button>
            </div>
            <p className="font-bold">{confirmStay.stay.full_name_ar || confirmStay.stay.full_name} • {confirmStay.stay.booking_number}</p>
            {confirmStay.kind === 'checkout' && (() => {
              // Guest-account rule: the warning is about the GUEST's due.
              // detail.financials is this stay's booking folio (loaded for
              // the room page); fall back to the board balance_due when it
              // has not loaded yet (board rows carry no pending split).
              const fin = detail?.financials;
              const gDue = fin ? guestDueOf(fin) : (confirmStay.stay.guest_due ?? confirmStay.stay.balance_due ?? 0);
              const pend = fin ? (fin.pendingApprovalAmount || 0) : (confirmStay.stay.pending_amount || 0);
              if (gDue > 0.01) {
                return (
                  <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 font-bold flex gap-2"><AlertTriangle className="w-4 h-4 shrink-0" />{ar ? `متبقي على النزيل ${fmtMoney(gDue, confirmStay.stay.balance_currency || baseCurrency)} — تأكد من التحصيل قبل الخروج.` : `Guest still owes ${fmtMoney(gDue, confirmStay.stay.balance_currency || baseCurrency)}.`}</div>
                );
              }
              if (pend > 0) {
                return (
                  <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-200 font-bold flex gap-2"><AlertTriangle className="w-4 h-4 shrink-0" />{ar ? `تنبيه: ${fmtMoney(pend, confirmStay.stay.balance_currency || baseCurrency)} من حساب النزيل تم تحصيلها لكنها ما زالت بانتظار التأكيد — الخروج مسموح، وسيبقى المبلغ معلّقًا حتى يعتمده المدير، ولا يُحصَّل مرة ثانية.` : `Note: ${fmtMoney(pend, confirmStay.stay.balance_currency || baseCurrency)} was collected but still awaits confirmation — check-out is allowed; the amount stays pending until a manager confirms it, and must not be collected again.`}</div>
                );
              }
              return null;
            })()}
            <div className="flex gap-2">
              <button disabled={busy} onClick={() => { const s = confirmStay; setConfirmStay(null); if (s.kind === 'checkin') doCheckIn(s.stay); else doCheckOut(s.stay); }} className="flex-1 px-3 py-2 rounded-xl bg-[#0d2a45] text-white font-bold disabled:opacity-40">{ar ? 'تأكيد' : 'Confirm'}</button>
              <button onClick={() => setConfirmStay(null)} className="px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </div>
        </div>
      )}
      {statusRoom && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-md p-5 space-y-4 shadow-xl text-xs">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-sm">{ar ? `تغيير حالة الغرفة ${statusRoom.room_number}` : `Change status — Room ${statusRoom.room_number}`}</h3>
              <button onClick={() => setStatusRoom(null)}><X className="w-4 h-4" /></button>
            </div>
            <select value={newStatus} onChange={(e) => setNewStatus(e.target.value)} className="input w-full">
              {(['AVAILABLE', 'DIRTY', 'CLEANING', 'MAINTENANCE', 'OUT_OF_SERVICE'] as const).map((s) => (
                <option key={s} value={s}>{s === 'AVAILABLE' ? (ar ? 'متاحة / جاهزة' : 'Available / ready') : STATUS_META[s as StatusKey]?.ar || s}</option>
              ))}
            </select>
            <div className="flex gap-2">
              <button disabled={busy} onClick={() => { const r = statusRoom; setStatusRoom(null); doChangeStatus(r, newStatus); }} className="flex-1 px-3 py-2 rounded-xl bg-[#0d2a45] text-white font-bold disabled:opacity-40">{ar ? 'حفظ' : 'Save'}</button>
              <button onClick={() => setStatusRoom(null)} className="px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

// =====================================================================
// Full ROOM PAGE (not a popup). Two modes:
//  - OCCUPIED: the staying guest's workspace — every operation is
//    guest-scoped (bookingId/stayId), the room is just where he is.
//  - EMPTY: book now / book on a date / past guests / upcoming guests.
// =====================================================================
function RoomPageView(props: {
  ar: boolean; room: RoomRow; status: StatusKey;
  activeStay: FrontDeskStay | null; nextStay: FrontDeskStay | null | undefined;
  detail: BookingDetail | null; detailLoading: boolean;
  /** Channel money for the staying guest's booking (settlement state +
      channel name/code) — null for direct bookings. */
  channelMoney?: RoomChannelMoney | null;
  pastStays: Array<{ guest: string; phone: string; bookingNumber: string; in: string; out: string; status: string; channel: ChannelSource }>;
  upcoming: Array<{ guest: string; phone: string; bookingNumber: string; bookingId: number; in: string; out: string; balance: number; currency: string; channel: ChannelSource; status: string; tentativeDeadlineAt: string | null }>;
  bookDateIn: string; bookDateOut: string; setBookDateIn: (v: string) => void; setBookDateOut: (v: string) => void;
  baseCurrency: string; msg: string; busy: boolean;
  canPay: boolean; canFrontDesk: boolean; canHk: boolean; canBook: boolean;
  onBack: () => void; onBookNow: () => void; onBookDate: () => void;
  onPay: () => void; onBuffet: () => void; onLaundry: () => void; onOpenBooking: () => void;
  /** Open the guest-credit ledger popup (migration 041). */
  onOpenCredit: () => void;
  onExtend: (stay: FrontDeskStay) => void; onCheckIn: (stay: FrontDeskStay) => void; onCheckOut: (stay: FrontDeskStay) => void;
  onRequestCleaning: () => void; onChangeStatus: () => void; onOpenRoom: (roomId: number) => void;
}) {
  const { ar, room, status, activeStay, nextStay, detail, detailLoading } = props;
  const meta = STATUS_META[status];
  const fin = detail?.financials;
  const occupied = !!activeStay;
  // Channel of the staying guest's booking: the money endpoint's booking
  // row carries channel_code + channel name, which the detail payload lacks.
  const roomChannel: ChannelSource | null = detail ? {
    ...detail.booking,
    channel_code: props.channelMoney?.booking?.channel_code ?? detail.booking.channel_code ?? null,
    channel_name_ar: props.channelMoney?.channelName || detail.booking.channel_name_ar || null,
  } : null;
  const roomChannelTotals = props.channelMoney && (props.channelMoney.channelStays?.length || 0) > 0
    ? { gross: props.channelMoney.channelGross || 0, commission: props.channelMoney.channelCommission || 0, net: props.channelMoney.channelNet || 0, hasChannelStays: true }
    : null;
  const btn = (label: string, icon: React.ReactNode, onClick: () => void, opts?: { gold?: boolean; disabled?: boolean; danger?: boolean }) => (
    <button onClick={onClick} disabled={opts?.disabled || props.busy}
      className={`flex items-center justify-center gap-1.5 px-2 py-2.5 rounded-xl text-[11px] font-bold border transition disabled:opacity-40 ${opts?.gold ? 'bg-[#c9a227] text-[#0d2a45] border-[#c9a227] hover:bg-[#d9b73a]' : opts?.danger ? 'bg-rose-600 text-white border-rose-600 hover:bg-rose-700' : 'bg-white dark:bg-slate-800 border-slate-200 dark:border-slate-700 hover:border-[#c9a227]'}`}>
      {icon}{label}
    </button>
  );

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-2 overflow-y-auto lg:overflow-hidden">
      {/* Room header with BACK to the كروكي */}
      <div className="shrink-0 flex flex-wrap items-center gap-2">
        <button onClick={props.onBack} data-testid="rooming-back"
          className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-[#0d2a45] text-white text-xs font-bold hover:bg-[#123a5e]">
          <ArrowRight className="w-4 h-4" /> {ar ? 'العودة للكروكي' : 'Back to map'}
        </button>
        <h2 className="text-xl font-extrabold text-[#0d2a45] dark:text-white">{ar ? 'غرفة' : 'Room'} {room.room_number}</h2>
        <span className={`text-[11px] font-bold px-2 py-1 rounded-full ${meta.chip}`}>{meta.ar}</span>
        {room.hk_status && room.hk_status !== 'CLEAN' && <span className="text-[11px] font-bold px-2 py-1 rounded-full bg-rose-100 text-rose-700">{ar ? 'النظافة' : 'HK'}: {room.hk_status}</span>}
        <span className="text-xs text-slate-500">{ar ? room.room_type_name_ar : room.room_type_name_en} • {room.building_name_ar} — {room.floor_name_ar} • {fmtMoney(room.effective_rate, props.baseCurrency)} / {ar ? 'ليلة' : 'night'}</span>
      </div>
      {props.msg && <div className={`shrink-0 text-[11px] font-bold px-3 py-1.5 rounded-lg ${props.msg.includes('تنبيه') ? 'bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 border border-amber-300 dark:border-amber-800' : props.msg.includes('تم') ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>{props.msg}</div>}

      {occupied && activeStay ? (
        <>
          {/* ===== OCCUPIED: the staying guest's workspace ===== */}
          <p className="shrink-0 text-[11px] font-bold text-amber-700 dark:text-amber-300">{ar ? 'هذه مساحة عمل النزيل المقيم — كل العمليات على حسابه (الحجز)، والغرفة مجرد مكان إقامته.' : 'Guest workspace — every operation posts to this guest’s folio.'}</p>
          <div className="flex-1 min-h-0 grid lg:grid-cols-3 gap-2">
            {/* Guest + stay */}
            <section className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 space-y-2 overflow-y-auto">
              <h3 className="font-extrabold text-sm flex items-center gap-1.5"><Users className="w-4 h-4 text-[#0d2a45]" /> {ar ? 'النزيل المقيم' : 'Staying guest'}</h3>
              {detailLoading && <p className="text-xs text-slate-500">{ar ? 'جاري تحميل بيانات النزيل...' : 'Loading guest...'}</p>}
              <p className="text-base font-extrabold">{activeStay.full_name_ar || activeStay.full_name}</p>
              {activeStay.phone && <p className="text-xs text-slate-500 flex items-center gap-1"><Phone className="w-3.5 h-3.5" /> {activeStay.phone}</p>}
              <p className="text-xs text-slate-500">{ar ? 'الحجز' : 'Booking'}: <span className="font-bold text-slate-700 dark:text-slate-200">{activeStay.booking_number}</span></p>
              {roomChannel && (
                <div className="pt-1">
                  <ChannelRow
                    channel={roomChannel}
                    stays={detail?.stays as unknown as StaySummary[]}
                    currency={detail?.booking.currency || props.baseCurrency}
                    ar={ar}
                    directRate={room.base_rate}
                    settlement={props.channelMoney ? { outstanding: props.channelMoney.outstanding, net: props.channelMoney.channelNet } : null}
                  />
                </div>
              )}
              <div className="grid grid-cols-2 gap-2 text-xs">
                <div className="rounded-lg bg-slate-50 dark:bg-slate-800 p-2"><div className="text-slate-500">{ar ? 'الوصول' : 'Check-in'}</div><div className="font-bold">{activeStay.check_in_date}</div></div>
                <div className="rounded-lg bg-slate-50 dark:bg-slate-800 p-2"><div className="text-slate-500">{ar ? 'المغادرة' : 'Check-out'}</div><div className="font-bold">{activeStay.check_out_date}</div></div>
                <div className="rounded-lg bg-slate-50 dark:bg-slate-800 p-2"><div className="text-slate-500">{ar ? 'الليالي' : 'Nights'}</div><div className="font-bold">{nightsBetween(activeStay.check_in_date, activeStay.check_out_date)}</div></div>
                <div className="rounded-lg bg-slate-50 dark:bg-slate-800 p-2">
                  <div className="text-slate-500">{ar ? 'السعر الليلي' : 'Nightly rate'}</div>
                  {(() => {
                    const dStay = detail?.stays.find((s) => s.id === activeStay.id);
                    if (!dStay) return <div className="font-bold">{fmtMoney(room.effective_rate, props.baseCurrency)}</div>;
                    return (
                      <div className="space-y-0.5">
                        <div className="font-bold">{fmtMoney(dStay.nightly_rate, props.baseCurrency)}</div>
                        <RateLines stay={dStay as unknown as StaySummary} currency={detail?.booking.currency || props.baseCurrency} ar={ar} />
                        {(() => { const p = stayPendingRate(dStay as unknown as StaySummary); return p ? <PendingRateBadge request={p} ar={ar} currency={detail?.booking.currency || props.baseCurrency} /> : null; })()}
                      </div>
                    );
                  })()}
                </div>
              </div>
              {nextStay && (
                <div className="rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 p-2 text-xs">
                  <span className="font-bold">{ar ? 'الحجز التالي على الغرفة: ' : 'Next booking on this room: '}</span>
                  {nextStay.full_name_ar || nextStay.full_name} — {ar ? 'وصول' : 'arrival'} {nextStay.check_in_date}
                </div>
              )}
              {detail && detail.history.length > 0 && (
                <div>
                  <h4 className="font-bold text-xs flex items-center gap-1"><History className="w-3.5 h-3.5" /> {ar ? 'أحداث الحجز' : 'Booking history'}</h4>
                  <ul className="text-[11px] text-slate-600 dark:text-slate-300 space-y-1 mt-1">
                    {detail.history.slice(0, 5).map((h) => <li key={h.id}>• {h.details} <span className="text-slate-400">({h.created_at})</span></li>)}
                  </ul>
                </div>
              )}
            </section>

            {/* Money — the guest's folio, approved payments only */}
            <section className="rounded-2xl border-2 border-[#c9a227] bg-amber-50/50 dark:bg-slate-900 p-3 space-y-2 overflow-y-auto">
              <h3 className="font-extrabold text-sm flex items-center gap-1.5"><Wallet className="w-4 h-4 text-[#0d2a45]" /> {ar ? 'حساب النزيل' : 'Guest folio'}</h3>
              {fin ? (
                <>
                  <div className="text-center py-1">
                    <div className="text-[11px] text-slate-500">{ar ? 'المتبقي على النزيل' : 'Balance due'}</div>
                    <div className={`text-2xl font-extrabold ${guestDueOf(fin) > 0 ? 'text-rose-600' : 'text-emerald-600'}`}>{fmtMoney(guestDueOf(fin), fin.currency)}</div>
                  </div>
                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <div className="rounded-lg bg-white dark:bg-slate-800 p-2"><div className="text-slate-500">{ar ? 'الإجمالي' : 'Total'}</div><div className="font-bold">{fmtMoney(fin.totalAmount, fin.currency)}</div></div>
                    <div className="rounded-lg bg-white dark:bg-slate-800 p-2"><div className="text-slate-500">{ar ? 'مؤكد' : 'Confirmed'}</div><div className="font-bold text-emerald-600">{fmtMoney(confirmedCollectedOf(fin), fin.currency)}</div></div>
                    <div className="rounded-lg bg-white dark:bg-slate-800 p-2"><div className="text-slate-500">{ar ? 'معلّق — تم التحصيل، بانتظار التأكيد' : 'Pending — collected, awaiting confirmation'}</div><div className="font-bold text-amber-600">{fmtMoney(fin.pendingApprovalAmount, fin.currency)}</div></div>
                    <div className="rounded-lg bg-white dark:bg-slate-800 p-2"><div className="text-slate-500">{ar ? 'العربون' : 'Deposit'}</div><div className="font-bold">{fmtMoney(fin.depositPaid, fin.currency)} / {fmtMoney(fin.depositExpected, fin.currency)} • {fin.depositStatus}</div></div>
                  </div>
                  {fin.overpayment > 0 && <p className="text-[11px] font-bold text-emerald-600">{ar ? 'زيادة مدفوعة: ' : 'Overpayment: '}{fmtMoney(fin.overpayment, fin.currency)}{ar ? ' — تتحول لرصيد الضيف عند الاعتماد' : ' — becomes guest credit on approval'}</p>}
                  {detail && roomChannel && (
                    <ChannelReceivableNote
                      channel={roomChannel}
                      stays={detail.stays as unknown as StaySummary[]}
                      currency={detail.booking.currency || props.baseCurrency}
                      ar={ar}
                      totals={roomChannelTotals}
                    />
                  )}
                  {detail?.guestCredit && (
                    <div className="rounded-lg bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-800 p-2 text-xs space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="text-slate-500">{ar ? 'رصيد الضيف (متاح للصرف)' : 'Guest credit (available)'}</span>
                        <span className="font-extrabold text-emerald-600">{fmtMoney(detail.guestCredit.available, detail.guestCredit.currency)}</span>
                      </div>
                      {detail.guestCredit.pendingTopUp > 0 && (
                        <div className="flex items-center justify-between">
                          <span className="text-slate-500">{ar ? 'شحن معلّق — لا يُصرف قبل الاعتماد' : 'Pending top-up — not spendable'}</span>
                          <span className="font-bold text-amber-600">{fmtMoney(detail.guestCredit.pendingTopUp, detail.guestCredit.currency)}</span>
                        </div>
                      )}
                      <button onClick={props.onOpenCredit} className="w-full px-2 py-1.5 rounded-lg bg-white dark:bg-slate-800 border border-emerald-300 dark:border-emerald-700 font-bold text-emerald-700 dark:text-emerald-300 hover:border-emerald-500">
                        {ar ? 'سجل الحركات / شحن رصيد' : 'Ledger / top up credit'}
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <p className="text-xs text-slate-500">{detailLoading ? (ar ? 'جاري تحميل الحساب...' : 'Loading folio...') : (ar ? 'المتبقي (من اللوحة): ' : 'Due (board): ') + fmtMoney(activeStay.guest_due ?? activeStay.balance_due, activeStay.balance_currency || props.baseCurrency)}</p>
              )}
            </section>

            {/* Guest-scoped operations (popups) */}
            <section className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 space-y-2 overflow-y-auto">
              <h3 className="font-extrabold text-sm flex items-center gap-1.5"><DoorOpen className="w-4 h-4 text-[#0d2a45]" /> {ar ? 'عمليات النزيل' : 'Guest operations'}</h3>
              <div className="grid grid-cols-2 gap-2">
                {btn(ar ? 'تحصيل من النزيل' : 'Collect payment', <Banknote className="w-4 h-4" />, props.onPay, { gold: true, disabled: !props.canPay || !detail })}
                {btn(ar ? 'رصيد الضيف / سجل الحركات' : 'Guest credit / ledger', <Wallet className="w-4 h-4" />, props.onOpenCredit, { disabled: !detail })}
                {btn(ar ? 'طلب بوفيه — كارت النزيل' : 'Buffet order — guest card', <UtensilsCrossed className="w-4 h-4" />, props.onBuffet, { disabled: !detail })}
                {btn(ar ? 'طلب لاندري' : 'Laundry order', <Shirt className="w-4 h-4" />, props.onLaundry)}
                {btn(ar ? 'إضافة خدمة / فتح الحجز' : 'Add service / open booking', <Plus className="w-4 h-4" />, props.onOpenBooking, { disabled: !detail })}
                {btn(ar ? 'تمديد الإقامة' : 'Extend stay', <CalendarDays className="w-4 h-4" />, () => props.onExtend(activeStay), { disabled: !props.canFrontDesk })}
                {btn(ar ? 'تسجيل خروج' : 'Check-out', <LogOut className="w-4 h-4" />, () => props.onCheckOut(activeStay), { danger: true, disabled: !props.canFrontDesk })}
                {btn(ar ? 'طلب تنظيف' : 'Request cleaning', <Sparkles className="w-4 h-4" />, props.onRequestCleaning, { disabled: !props.canHk })}
                {btn(ar ? 'تغيير حالة الغرفة' : 'Change room status', <Wrench className="w-4 h-4" />, props.onChangeStatus, { disabled: !props.canHk })}
              </div>
              <p className="text-[11px] text-slate-500 leading-relaxed">{ar ? 'التحصيل والبوفيه واللاندري والخدمات تُسجَّل على حجز النزيل، لا على رقم الغرفة — فاتورة النزيل واحدة مهما تنقّل بين الغرف.' : 'Payments, buffet, laundry and services post to the guest’s booking, never to the room number alone.'}</p>
            </section>
          </div>
        </>
      ) : (
        <>
          {/* ===== EMPTY ROOM: four options ===== */}
          {nextStay && (
            <div className="shrink-0 rounded-2xl border-2 border-amber-300 bg-amber-50 dark:bg-amber-950/40 p-3 flex flex-wrap items-center gap-3">
              <div className="text-xs"><span className="font-extrabold">{ar ? 'الغرفة فاضية الآن — لكنها محجوزة: ' : 'Empty now — but reserved: '}</span>{nextStay.full_name_ar || nextStay.full_name} • {ar ? 'وصول' : 'arrival'} {nextStay.check_in_date} • {nightsBetween(nextStay.check_in_date, nextStay.check_out_date)} {ar ? 'ليلة' : 'nights'}</div>
              {nextStay.check_in_date <= cairoToday() && btn(ar ? 'تسكين النزيل' : 'Check-in guest', <LogIn className="w-4 h-4" />, () => props.onCheckIn(nextStay), { gold: true, disabled: !props.canFrontDesk })}
            </div>
          )}
          <div className="flex-1 min-h-0 grid lg:grid-cols-2 gap-2">
            {/* 1 + 2 — booking */}
            <section className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 space-y-3 overflow-y-auto">
              <h3 className="font-extrabold text-sm flex items-center gap-1.5"><BedDouble className="w-4 h-4 text-[#0d2a45]" /> {ar ? 'احجز هذه الغرفة' : 'Book this room'}</h3>
              <div className="rounded-xl border-2 border-[#c9a227] bg-amber-50/60 dark:bg-amber-950/30 p-3">
                <div className="font-extrabold text-sm">1 — {ar ? 'احجزها الآن' : 'Book it now'}</div>
                <p className="text-[11px] text-slate-500 mt-0.5">{ar ? 'حجز فوري للغرفة من اليوم إلى الغد، والغرفة مختارة مسبقاً.' : 'Immediate booking for this room, today → tomorrow, room pre-selected.'}</p>
                <button onClick={props.onBookNow} disabled={!props.canBook || props.busy || status === 'OUT_OF_SERVICE' || status === 'BLOCKED'}
                  className="mt-2 w-full px-3 py-2.5 rounded-xl bg-[#c9a227] text-[#0d2a45] text-xs font-extrabold hover:bg-[#d9b73a] disabled:opacity-40">
                  {ar ? 'احجز الآن — اليوم' : 'Book now — today'}
                </button>
                {(status === 'OUT_OF_SERVICE' || status === 'BLOCKED') && <p className="text-[11px] text-rose-600 font-bold mt-1">{ar ? 'الغرفة غير متاحة للحجز بهذه الحالة.' : 'Room not bookable in this status.'}</p>}
              </div>
              <div className="rounded-xl border border-slate-200 dark:border-slate-700 p-3">
                <div className="font-extrabold text-sm">2 — {ar ? 'احجزها في يوم محدد' : 'Book it on a specific day'}</div>
                <p className="text-[11px] text-slate-500 mt-0.5">{ar ? 'اختر التاريخ، ثم يفتح الحجز بهذه الغرفة وذلك التاريخ معبّأين مسبقاً.' : 'Pick the date — the booking opens with this room and date pre-filled.'}</p>
                <div className="grid grid-cols-2 gap-2 mt-2">
                  <div><label className="label">{ar ? 'الوصول' : 'Check-in'}</label><input type="date" value={props.bookDateIn} onChange={(e) => props.setBookDateIn(e.target.value)} className="input w-full" /></div>
                  <div><label className="label">{ar ? 'المغادرة' : 'Check-out'}</label><input type="date" value={props.bookDateOut} onChange={(e) => props.setBookDateOut(e.target.value)} className="input w-full" /></div>
                </div>
                <button onClick={props.onBookDate} disabled={!props.canBook || props.busy || props.bookDateOut <= props.bookDateIn}
                  className="mt-2 w-full px-3 py-2.5 rounded-xl bg-[#0d2a45] text-white text-xs font-extrabold disabled:opacity-40">
                  {ar ? 'متابعة الحجز بهذا التاريخ' : 'Continue booking on this date'}
                </button>
              </div>
              <div className="flex gap-2">
                {btn(ar ? 'طلب تنظيف' : 'Request cleaning', <Sparkles className="w-4 h-4" />, props.onRequestCleaning, { disabled: !props.canHk })}
                {btn(ar ? 'تغيير حالة الغرفة' : 'Change room status', <Wrench className="w-4 h-4" />, props.onChangeStatus, { disabled: !props.canHk })}
              </div>
            </section>

            {/* 3 + 4 — past + upcoming guests */}
            <section className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 space-y-3 overflow-y-auto">
              <div>
                <h3 className="font-extrabold text-sm flex items-center gap-1.5"><History className="w-4 h-4 text-[#0d2a45]" /> 3 — {ar ? 'من كان فيها قبل ذلك؟' : 'Who stayed here before?'}</h3>
                {props.pastStays.length === 0 && <p className="text-xs text-slate-500 mt-1">{ar ? 'لا إقامات سابقة مسجلة على هذه الغرفة.' : 'No previous stays recorded for this room.'}</p>}
                <ul className="mt-1 space-y-1">
                  {props.pastStays.slice(0, 6).map((p, i) => (
                    <li key={i} className="text-xs flex flex-wrap items-center gap-x-3 gap-y-0.5 px-2 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-800">
                      <span className="font-bold">{p.guest}</span><span className="text-slate-500">{p.in} ← {p.out}</span><span className="text-slate-500">{p.bookingNumber}</span><span className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold ${(STAY_STATUS_META[p.status] || STAY_STATUS_META.CONFIRMED).cls}`}>{ar ? (STAY_STATUS_META[p.status] || STAY_STATUS_META.CONFIRMED).ar : (STAY_STATUS_META[p.status] || STAY_STATUS_META.CONFIRMED).en}</span>
                      <ChannelBadge channel={p.channel} ar={ar} />
                    </li>
                  ))}
                </ul>
              </div>
              <div>
                <h3 className="font-extrabold text-sm flex items-center gap-1.5"><Clock className="w-4 h-4 text-[#0d2a45]" /> 4 — {ar ? 'من قادم إليها؟' : 'Who is coming?'}</h3>
                {props.upcoming.length === 0 && <p className="text-xs text-slate-500 mt-1">{ar ? 'لا حجوزات قادمة على هذه الغرفة.' : 'No upcoming bookings for this room.'}</p>}
                <ul className="mt-1 space-y-1">
                  {props.upcoming.slice(0, 6).map((u) => (
                    <li key={u.bookingId + u.in} className="text-xs flex flex-wrap items-center gap-x-3 gap-y-0.5 px-2 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-100 dark:border-amber-900">
                      <span className="font-bold">{u.guest}</span><span className="text-slate-500">{u.in} ← {u.out}</span><span className="text-slate-500">{u.bookingNumber}</span>
                      <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold ${(STAY_STATUS_META[u.status] || STAY_STATUS_META.CONFIRMED).cls}`}>{ar ? (STAY_STATUS_META[u.status] || STAY_STATUS_META.CONFIRMED).ar : (STAY_STATUS_META[u.status] || STAY_STATUS_META.CONFIRMED).en}</span>
                      {u.status === 'TENTATIVE' && u.tentativeDeadlineAt && (
                        <span className="font-bold text-amber-700 dark:text-amber-300">{ar ? `ينتهي التأكيد: ${tentativeDeadlineLabel(u.tentativeDeadlineAt)}` : `Confirm by: ${tentativeDeadlineLabel(u.tentativeDeadlineAt)}`}</span>
                      )}
                      <ChannelBadge channel={u.channel} ar={ar} />
                      {u.balance > 0 && <span className="font-bold text-rose-600">{ar ? 'متبقي' : 'Due'} {fmtMoney(u.balance, u.currency)}</span>}
                    </li>
                  ))}
                </ul>
              </div>
            </section>
          </div>
        </>
      )}
    </div>
  );
}
