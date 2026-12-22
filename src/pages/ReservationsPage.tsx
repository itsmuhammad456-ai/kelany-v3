import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import {
  Plus, Search, LayoutGrid, Table2, CalendarDays, Layers, BookOpen,
  Filter, ArrowUpDown, X, LogIn, LogOut, Edit3, XCircle, Eye, CreditCard, Printer,
  CalendarCheck
} from 'lucide-react';
import type { HotelProperty, Lang, RouteKey, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';
import { PrintModal } from '../components/PrintModal';
import { StayDocumentsModal } from '../components/StayDocumentsModal';
import type { BoardData } from './frontdesk/types';
import { TodayBoard } from '../components/reservations/TodayBoard';
import {
  BookingCard, BOOKING_STATUS_META, getBookingTotal,
  type BookingRow, type StaySummary
} from '../components/reservations/BookingCard';
import { BookingDetailsDrawer } from '../components/reservations/BookingDetailsDrawer';
import { BookingEditModal } from '../components/reservations/BookingEditModal';
import { MultiCurrencyPaymentModal } from '../components/reservations/MultiCurrencyPaymentModal';
import { fetchContainers, type ContainerOption } from '../lib/containers';
import { guestDueOf, type PendingWarning } from '../lib/guestDue';
import { tentativeDeadlineLabel } from '../lib/bookingConfirmation';
import { BookingWizardModal } from '../components/reservations/BookingWizardModal';
import { GroupsView, type GroupRow } from '../components/reservations/GroupsView';
import { Pagination, usePagination, useViewportPerPage } from '../components/Pagination';
import {
  type BookingSummaryCounts, type BookingSummaryKey,
} from '../lib/bookingSummary';
import {
  CARDS_PER_PAGE_STORAGE_KEY, columnsForWidth, COMPACT_CARD_MIN_W, DENSE_CARD_MIN_W,
  explicitPerPage, type ChannelOption,
  perPageFromStored, rowsForHeight,
  type KpiFilterKey, type PaymentFilterKey, type QuickFilterKey, type ReservationSortKey,
} from '../lib/reservationFilters';
import { errMessage } from '../lib/errors';
import { cairoToday } from '../lib/dates';

interface ReservationsPageProps {
  lang: Lang;
  user: UserSession;
  property: HotelProperty | null;
  refreshSignal: number;
  focusBookingId?: number | null;
  onClearFocusBooking?: () => void;
  onNavigate?: (route: RouteKey) => void;
  /** Quick action from the home screen ('new-booking'): open the
      booking wizard once on mount, then consume the action. */
  initialAction?: string | null;
  onActionConsumed?: () => void;
  /** Assistant group-draft handoff: open the wizard once, prefilled
      with the draft's room + dates, then consume the draft. */
  initialDraftBooking?: { checkIn: string; checkOut: string; roomId: number } | null;
  onClearDraftBooking?: () => void;
  /** Open a booking's buffet card (App-level: sets the buffet focus
      booking and navigates to the buffet page). */
  onOpenBuffetCard?: (bookingId: number) => void;
}

export const ReservationsPage: React.FC<ReservationsPageProps> = ({
  lang, user, property, refreshSignal, focusBookingId, onClearFocusBooking, onNavigate, onOpenBuffetCard, initialAction, onActionConsumed, initialDraftBooking, onClearDraftBooking
}) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const todayStr = cairoToday();
  const canCreate = user.permissions.includes('reservations.create');

  const [tab, setTab] = useState<'bookings' | 'groups' | 'today'>('bookings');
  const [viewMode, setViewMode] = useState<'cards' | 'table'>('cards');

  const [bookings, setBookings] = useState<BookingRow[]>([]);
  const [groups, setGroups] = useState<GroupRow[]>([]);
  const [containers, setContainers] = useState<ContainerOption[]>([]);
  // Track 1 P1 D-1 — the board API is the single source of truth for
  // the shift KPIs (arrivals/departures done-vs-total, in-house,
  // occupancy). The reservations page reuses it; it never recomputes
  // these numbers from its own list. Also feeds the Today tab.
  const [board, setBoard] = useState<BoardData | null>(null);
  const [meta, setMeta] = useState<{
    roomTypes: Array<{ id: number; name_ar: string; name_en: string }>;
    ratePlans: Array<{ id: number; name_ar: string; name_en: string; meal_plan: string }>;
    bookingSources: Array<{ id: number; name_ar: string; name_en: string }>;
    corporateAccounts: Array<{ id: number; name: string }>;
  }>({ roomTypes: [], ratePlans: [], bookingSources: [], corporateAccounts: [] });

  const [loading, setLoading] = useState(false);

  // Filters & Sort
  const [search, setSearch] = useState('');
  const [filterStatus, setFilterStatus] = useState('');
  const [filterRoomType, setFilterRoomType] = useState('');
  const [filterSource, setFilterSource] = useState('');
  const [filterPayMethod, setFilterPayMethod] = useState('');
  const [filterDateFrom, setFilterDateFrom] = useState('');
  const [filterDateTo, setFilterDateTo] = useState('');
  const [quickKpiFilter, setQuickKpiFilter] = useState<KpiFilterKey>('');
  // Item 15 (GAP §15) — summary-card quick filter: ALL / CURRENT /
  // UPCOMING / FINISHED / CHECKOUT_TODAY. Client-side over the same
  // `bookings` array the list renders (see bookingSummary.ts) — the
  // counters and the filtered rows can never disagree. Mutually
  // exclusive with the KPI quick filter (ARRIVALS/DEPARTURES): picking
  // one clears the other, so a card always shows exactly what it counts.
  const [summaryFilter, setSummaryFilter] = useState<'' | Exclude<BookingSummaryKey, 'ALL'>>('');
  // Land of Gold set (GAP §15, reservationFilters.ts) — channel,
  // payment status and quick filter. Client-side over the same
  // `bookings` array, like the summary cards: no new endpoint.
  const [filterChannel, setFilterChannel] = useState('');
  const [filterPayment, setFilterPayment] = useState<PaymentFilterKey>('');
  const [filterQuick, setFilterQuick] = useState<QuickFilterKey>('');
  const [sortBy, setSortBy] = useState<ReservationSortKey>('created_desc');
  const [showFilters, setShowFilters] = useState(false);

  // Cards per page by resolution (density): columns from the viewport
  // width, rows from the MEASURED available height over the MEASURED
  // first-card height — never guessed, never scrolling. The manual
  // choice is a per-page number persisted in localStorage; it is
  // re-interpreted as a columns choice and capped at what fits, so a
  // manual choice can never clip the page.
  //
  // Explicit counts (bookings UX track): the receptionist may choose
  // exactly 10 or 20 cards per page — and the card SHRINKS with the
  // count (10 → compact, 20 → dense), so the count fits the same
  // measured height. A stored number other than 10/20 is a legacy
  // columns preference and falls back to auto on read.
  const gridRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState(() => ({ w: typeof window === 'undefined' ? 1366 : window.innerWidth, h: typeof window === 'undefined' ? 768 : window.innerHeight }));
  const [measuredRows, setMeasuredRows] = useState(1);
  const [manualPerPage, setManualPerPage] = useState<number | 'auto'>(() => {
    try {
      const raw = localStorage.getItem(CARDS_PER_PAGE_STORAGE_KEY);
      if (raw === 'auto' || raw == null) return 'auto';
      const n = Number(raw);
      if (n === 10 || n === 20) return n;
      return 'auto';
    } catch { return 'auto'; }
  });
  useEffect(() => {
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  // Measure the rows that fit: grid top + first-card height, live.
  // Below lg the page area scrolls by design (house rule), so keep the
  // historic 2 rows there; on desktop the rows are whatever fits.
  useEffect(() => {
    const measure = () => {
      if (viewport.w < 1024 || viewMode !== 'cards') { setMeasuredRows(2); return; }
      const grid = gridRef.current;
      const first = grid?.firstElementChild as HTMLElement | null | undefined;
      const cardH = first ? first.getBoundingClientRect().height : 374;
      const top = grid ? grid.getBoundingClientRect().top : 400;
      const available = viewport.h - top - 50; // pagination reserve
      setMeasuredRows(rowsForHeight(available, cardH));
    };
    measure();
    const t = window.setTimeout(measure, 400); // after cards paint
    return () => window.clearTimeout(t);
  }, [viewport, viewMode, bookings.length, tab, manualPerPage]);
  const colsMax = columnsForWidth(viewport.w);
  const explicit = explicitPerPage(manualPerPage === 'auto' ? null : manualPerPage);
  const cardVariant: 'full' | 'compact' | 'dense' = explicit === 20 ? 'dense' : explicit === 10 ? 'compact' : 'full';
  const density = perPageFromStored(explicit ? null : (manualPerPage === 'auto' ? null : manualPerPage), colsMax, viewport.w < 1024 ? 2 : measuredRows);
  const cardsPerPageAuto = explicit ?? density.perPage;
  const cardsCols = explicit
    ? columnsForWidth(viewport.w, explicit === 10 ? COMPACT_CARD_MIN_W : DENSE_CARD_MIN_W)
    : density.cols;
  const changeManualPerPage = (v: string) => {
    const next: number | 'auto' = v === 'auto' ? 'auto' : Number(v);
    setManualPerPage(next);
    try { localStorage.setItem(CARDS_PER_PAGE_STORAGE_KEY, v); } catch { /* ignore */ }
  };

  // Modals & Drawers
  const [detailsBookingId, setDetailsBookingId] = useState<number | null>(null);
  const [detailsRefresh, setDetailsRefresh] = useState(0);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardGroupId, setWizardGroupId] = useState<number | null>(null);
  /** Batch C: guest-card «حجز جديد» preselects that guest in the wizard. */
  const [wizardGuestId, setWizardGuestId] = useState<number | null>(null);
  const [wizardDraft, setWizardDraft] = useState<{ checkIn: string; checkOut: string; roomId: number } | null>(null);
  const [paymentBooking, setPaymentBooking] = useState<BookingRow | null>(null);
  const [editBooking, setEditBooking] = useState<BookingRow | null>(null);
  const [printBooking, setPrintBooking] = useState<BookingRow | null>(null);
  // Stay guest documents ("طباعة وثائق النزلاء") — per-stay print sheet.
  const [stayDocsBooking, setStayDocsBooking] = useState<BookingRow | null>(null);

  const [stayModal, setStayModal] = useState<{
    booking: BookingRow;
    stay: StaySummary;
    action: 'checkin' | 'checkout' | 'edit' | 'cancel';
  } | null>(null);
  const [editIn, setEditIn] = useState('');
  const [editOut, setEditOut] = useState('');
  const [stayReason, setStayReason] = useState('');
  const [cancelFee, setCancelFee] = useState('');
  // Channel cancellation: a CHANNEL_COLLECTED stay cannot be cancelled
  // without the manager choosing the commission treatment.
  const [commissionTreatment, setCommissionTreatment] = useState<'WAIVED' | 'CHARGED' | 'CHARGED_PARTIAL'>('WAIVED');
  const [commissionAmount, setCommissionAmount] = useState('');
  const [stayBusy, setStayBusy] = useState(false);
  const [stayErr, setStayErr] = useState('');
  // Track 1 P0 — check-out with balance: manager override (explicit,
  // reason required) + cancel-fee policy fee shown before typing.
  const [checkoutOverride, setCheckoutOverride] = useState(false);
  const [overrideReason, setOverrideReason] = useState('');
  const [cancelPolicyFee, setCancelPolicyFee] = useState<number | null>(null);
  const [stayInfo, setStayInfo] = useState('');
  /** Amber warning shown after a successful check-out whose due was
      covered by pending payments only (server `pendingWarning`). */
  const [stayWarn, setStayWarn] = useState('');
  const isManagerRole = ['SYSTEM_ADMIN', 'HOTEL_MANAGER', 'FRONT_DESK_MANAGER'].includes(user.roleCode);

  // Speed batch B: TRUE server pagination — the server filters,
  // sorts, counts and returns ONE page of enriched bookings (was:
  // download 200 enriched bookings, filter/page in the browser).
  const [serverTotal, setServerTotal] = useState(0);
  const [serverSummaryCounts, setServerSummaryCounts] = useState<BookingSummaryCounts | null>(null);
  const [serverChannelOptions, setServerChannelOptions] = useState<ChannelOption[]>([]);
  const tablePerPage = useViewportPerPage(8, 8, 6);
  const bookingsPerPage = viewMode === 'cards' ? cardsPerPageAuto : tablePerPage;
  const bookingsPager = usePagination(
    serverTotal,
    bookingsPerPage,
    [tab, summaryFilter, quickKpiFilter, filterChannel, filterPayment, filterQuick, sortBy, search, filterStatus, filterRoomType, filterSource, filterPayMethod, filterDateFrom, filterDateTo, viewMode, cardsPerPageAuto, manualPerPage].join('|')
  );

  const loadBookings = useCallback(async () => {
    setLoading(true);
    try {
      const p = new URLSearchParams({
        page: String(bookingsPager.page),
        perPage: String(bookingsPerPage),
        sort: sortBy
      });
      if (filterStatus) p.set('status', filterStatus);
      if (search.trim()) p.set('q', search.trim());
      if (filterRoomType) p.set('roomTypeId', filterRoomType);
      if (filterSource) p.set('sourceId', filterSource);
      if (filterPayMethod) p.set('paymentMethod', filterPayMethod);
      if (filterDateFrom) p.set('dateFrom', filterDateFrom);
      if (filterDateTo) p.set('dateTo', filterDateTo);
      if (summaryFilter) p.set('summary', summaryFilter);
      if (quickKpiFilter) p.set('kpi', quickKpiFilter);
      if (filterChannel) p.set('channel', filterChannel);
      if (filterPayment) p.set('payment', filterPayment);
      if (filterQuick) p.set('quick', filterQuick);
      const res = await apiFetch<{
        bookings: BookingRow[]; total?: number;
        summaryCounts?: BookingSummaryCounts; channelOptions?: ChannelOption[];
      }>(`/api/reservations/bookings?${p}`);
      setBookings(res.bookings || []);
      setServerTotal(typeof res.total === 'number' ? res.total : (res.bookings || []).length);
      if (res.summaryCounts) setServerSummaryCounts(res.summaryCounts);
      if (res.channelOptions) setServerChannelOptions(res.channelOptions);
    } catch { /* ignore */ } finally {
      setLoading(false);
    }
  }, [filterStatus, search, filterRoomType, filterSource, filterPayMethod, filterDateFrom, filterDateTo,
      summaryFilter, quickKpiFilter, filterChannel, filterPayment, filterQuick, sortBy,
      bookingsPager.page, bookingsPerPage]);

  const loadGroups = useCallback(async () => {
    try {
      const res = await apiFetch<{ groups: GroupRow[] }>('/api/reservations/groups');
      setGroups(res.groups || []);
    } catch { /* ignore */ }
  }, []);

  const loadMeta = useCallback(async () => {
    const [mRes, cRes] = await Promise.allSettled([
      apiFetch<typeof meta>('/api/rooms/meta'),
      fetchContainers().catch(() => [] as ContainerOption[])
    ]);
    if (mRes.status === 'fulfilled') setMeta(mRes.value);
    if (cRes.status === 'fulfilled') setContainers(cRes.value);
  }, []);

  const loadBoard = useCallback(async () => {
    try {
      const res = await apiFetch<BoardData>('/api/frontdesk/board');
      setBoard(res);
    } catch { /* board is a bonus strip; the list still works without it */ }
  }, []);

  useEffect(() => {
    loadBookings();
    loadGroups();
    loadMeta();
    loadBoard();
  }, [refreshSignal, loadBookings, loadGroups, loadMeta, loadBoard]);

  useEffect(() => {
    if (focusBookingId) {
      setTab('bookings');
      setDetailsBookingId(focusBookingId);
      onClearFocusBooking?.();
    }
  }, [focusBookingId, onClearFocusBooking]);

  // Quick action from the home screen: open the booking wizard once.
  // The wizard button itself is gated by reservations.create, so the
  // action is honoured only for a user who may create bookings.
  useEffect(() => {
    if ((initialAction === 'new-booking' || initialAction?.startsWith('new-booking:guest:')) && canCreate) {
      setWizardGroupId(null);
      const gid = initialAction.startsWith('new-booking:guest:')
        ? Number(initialAction.slice('new-booking:guest:'.length)) || null
        : null;
      setWizardGuestId(gid);
      setWizardOpen(true);
      onActionConsumed?.();
    }
  }, [initialAction, canCreate, onActionConsumed]);

  // Assistant group-draft handoff: open the wizard once, prefilled
  // with the draft's room + dates, then consume the draft. The wizard
  // button itself is gated by reservations.create, so the draft is
  // honoured only for a user who may create bookings.
  useEffect(() => {
    if (initialDraftBooking && canCreate) {
      setWizardGroupId(null);
      setWizardDraft(initialDraftBooking);
      setWizardOpen(true);
      onClearDraftBooking?.();
    }
  }, [initialDraftBooking, canCreate, onClearDraftBooking]);

  // D-1 — the KPI strip is 4 shift-driving numbers from the board API
  // (arrivals/departures done-vs-total, in-house, occupancy). Total /
  // booked-today / cancelled live on the Front Desk board, not here.
  // Only arrivals/departures are clickable list filters.
  const kpiCards: Array<{ key: '' | 'ARRIVALS' | 'DEPARTURES' | 'NONE'; label: string; value: string; color: string; clickable: boolean }> = [
    { key: 'ARRIVALS', label: ar ? 'الوصول اليوم' : 'Arrivals Today', value: board ? `${board.kpis.arrivalsDone}/${board.kpis.arrivalsTotal}` : '—', color: 'text-emerald-600 border-emerald-200 dark:border-emerald-900/50', clickable: true },
    { key: 'DEPARTURES', label: ar ? 'المغادرة اليوم' : 'Departures Today', value: board ? `${board.kpis.departuresDone}/${board.kpis.departuresTotal}` : '—', color: 'text-amber-600 border-amber-200 dark:border-amber-900/50', clickable: true },
    { key: 'NONE', label: ar ? 'مقيمون الآن' : 'In-house', value: board ? String(board.kpis.inHouse) : '—', color: 'text-blue-600 border-blue-200 dark:border-blue-900/50', clickable: false },
    { key: 'NONE', label: ar ? 'نسبة الإشغال' : 'Occupancy', value: board ? `${board.kpis.occupancyPct}%` : '—', color: 'text-indigo-600 border-indigo-200 dark:border-indigo-900/50', clickable: false },
  ];

  const summaryCards: Array<{ key: Exclude<BookingSummaryKey, 'ALL'> | 'ALL'; label: string; color: string }> = [
    { key: 'ALL', label: ar ? 'الإجمالي' : 'All', color: 'text-slate-700 border-slate-200 dark:border-slate-700' },
    { key: 'CURRENT', label: ar ? 'الحالية' : 'Current', color: 'text-emerald-600 border-emerald-200 dark:border-emerald-900/50' },
    { key: 'UPCOMING', label: ar ? 'القادمة' : 'Upcoming', color: 'text-sky-600 border-sky-200 dark:border-sky-900/50' },
    { key: 'FINISHED', label: ar ? 'المنتهية' : 'Finished', color: 'text-slate-500 border-slate-200 dark:border-slate-700' },
    { key: 'CHECKOUT_TODAY', label: ar ? 'خروج اليوم' : 'Checkout Today', color: 'text-amber-600 border-amber-200 dark:border-amber-900/50' },
  ];
  // Item 15 — counters from the same `bookings` array the list renders.
  const summaryCounts: BookingSummaryCounts = serverSummaryCounts || { ALL: serverTotal, CURRENT: 0, UPCOMING: 0, FINISHED: 0, CHECKOUT_TODAY: 0 };

  // D-2 — active advanced filters, shown as one quiet chip row (with a
  // count on the Filters button) instead of a six-field grid.
  // Channel options present in the fetched list (for the filter).
  const chanOpts = serverChannelOptions;

  const activeFilters: Array<{ key: string; label: string; clear: () => void }> = [
    ...(summaryFilter ? [{ key: 'summary', label: summaryCards.find((c) => c.key === summaryFilter)?.label || summaryFilter, clear: () => setSummaryFilter('') }] : []),
    ...(filterChannel ? [{ key: 'channel', label: ar ? (chanOpts.find((c) => c.key === filterChannel)?.labelAr || filterChannel) : (chanOpts.find((c) => c.key === filterChannel)?.labelEn || filterChannel), clear: () => setFilterChannel('') }] : []),
    ...(filterPayment ? [{ key: 'payment', label: ar ? ({ PAID: 'مدفوع بالكامل', DUE: 'عليه متبقي', PENDING: 'معلّق بانتظار التأكيد' } as Record<string, string>)[filterPayment] : filterPayment, clear: () => setFilterPayment('') }] : []),
    ...(filterQuick ? [{ key: 'quick', label: ar ? ({ DUE: 'عليه متبقي', PENDING: 'معلّق', ATTENTION: 'يحتاج انتباه', PAY_LATER: 'دفع آجل' } as Record<string, string>)[filterQuick] : filterQuick, clear: () => setFilterQuick('') }] : []),
    ...(filterStatus ? [{ key: 'status', label: ar ? (BOOKING_STATUS_META[filterStatus]?.ar || filterStatus) : (BOOKING_STATUS_META[filterStatus]?.en || filterStatus), clear: () => setFilterStatus('') }] : []),
    ...(filterRoomType ? [{ key: 'roomType', label: ar ? (meta.roomTypes.find((r) => String(r.id) === filterRoomType)?.name_ar || '') : (meta.roomTypes.find((r) => String(r.id) === filterRoomType)?.name_en || ''), clear: () => setFilterRoomType('') }] : []),
    ...(filterSource ? [{ key: 'source', label: ar ? (meta.bookingSources.find((s) => String(s.id) === filterSource)?.name_ar || '') : (meta.bookingSources.find((s) => String(s.id) === filterSource)?.name_en || ''), clear: () => setFilterSource('') }] : []),
    ...(filterPayMethod ? [{ key: 'payMethod', label: filterPayMethod, clear: () => setFilterPayMethod('') }] : []),
    ...(filterDateFrom || filterDateTo ? [{ key: 'dates', label: `${filterDateFrom || '…'} → ${filterDateTo || '…'}`, clear: () => { setFilterDateFrom(''); setFilterDateTo(''); } }] : []),
  ];
  const clearAllFilters = () => {
    setSummaryFilter('');
    setFilterChannel(''); setFilterPayment(''); setFilterQuick('');
    setFilterStatus(''); setFilterRoomType(''); setFilterSource(''); setFilterPayMethod(''); setFilterDateFrom(''); setFilterDateTo('');
    setQuickKpiFilter('');
    // «أعلى متبقي» is a quick-filter sort, not a standing display
    // choice — clearing all filters clears it too.
    if (sortBy === 'due_desc') setSortBy('created_desc');
  };

  // Scope picker (summary cards row + filters panel share it): the
  // scope and the KPI quick filter are mutually exclusive — picking
  // one clears the other, so a card always shows exactly what it
  // counts.
  const pickSummary = (key: Exclude<BookingSummaryKey, 'ALL'> | 'ALL') => {
    setQuickKpiFilter('');
    if (key === 'ALL') setSummaryFilter('');
    else setSummaryFilter(summaryFilter === key ? '' : key);
  };

  // Quick-filter chips (filters panel): one active chip at a time —
  // picking a quick chip clears the other quick dimension and the
  // scope, so the chip always shows exactly what it counts.
  const pickQuickChip = (key: 'ALL' | 'INHOUSE' | 'ARRIVALS' | 'DEPARTURES' | 'DUE_DESC') => {
    setSummaryFilter('');
    setFilterQuick('');
    if (key === 'ALL') {
      setQuickKpiFilter('');
      if (sortBy === 'due_desc') setSortBy('created_desc');
    } else if (key === 'DUE_DESC') {
      setQuickKpiFilter('');
      setSortBy('due_desc');
    } else {
      setQuickKpiFilter(key);
      if (sortBy === 'due_desc') setSortBy('created_desc');
    }
  };
  const quickChipActive: 'ALL' | 'INHOUSE' | 'ARRIVALS' | 'DEPARTURES' | 'DUE_DESC' =
    sortBy === 'due_desc' ? 'DUE_DESC'
    : quickKpiFilter === 'INHOUSE' ? 'INHOUSE'
    : quickKpiFilter === 'ARRIVALS' ? 'ARRIVALS'
    : quickKpiFilter === 'DEPARTURES' ? 'DEPARTURES'
    : 'ALL';

  // The server already filtered/sorted/paged — `bookings` IS the page.
  const visibleBookings = bookings;
  const pageBookings = bookings;

  const openStayAction = (booking: BookingRow, stay: StaySummary, action: 'checkin' | 'checkout' | 'edit' | 'cancel') => {
    setStayModal({ booking, stay, action });
    setEditIn(stay.check_in_date);
    setEditOut(stay.check_out_date);
    setStayReason('');
    setCancelFee('');
    setStayErr('');
    setStayInfo('');
    setStayWarn('');
    setCheckoutOverride(false);
    setOverrideReason('');
    setCancelPolicyFee(null);
    if (action === 'cancel') {
      // Show the policy fee before the receptionist types anything, so
      // a waiver below it is a visible, approval-gated choice.
      apiFetch<{ ok: boolean; policyFee: number }>(`/api/reservations/stays/${stay.id}/cancel-policy`)
        .then(r => setCancelPolicyFee(r.policyFee))
        .catch(() => setCancelPolicyFee(null));
    }
  };

  const executeStayAction = async () => {
    if (!stayModal) return;
    setStayBusy(true);
    setStayErr('');
    setStayInfo('');
    setStayWarn('');
    try {
      const { stay, action } = stayModal;
      if (action === 'checkin') {
        await apiFetch(`/api/reservations/stays/${stay.id}/check-in`, { method: 'POST', idempotent: true, body: '{}' });
      } else if (action === 'checkout') {
        const res = await apiFetch<{ pendingWarning?: PendingWarning }>(`/api/reservations/stays/${stay.id}/check-out`, {
          method: 'POST',
          idempotent: true,
          body: JSON.stringify({
            ...(checkoutOverride ? { forceWithBalance: true, overrideReason } : {})
          })
        });
        // Server contract: check-out returns pendingWarning when the due
        // was covered by pending payments only. The stay IS checked out —
        // keep the modal open with the amber warning (same pattern as the
        // cancel-approval flow) so the receptionist sees it, instead of
        // closing silently.
        if (res?.pendingWarning) {
          const w = res.pendingWarning;
          setStayWarn(ar
            ? `⚠ تم تسجيل المغادرة — تنبيه: ${fmtMoney(w.amount, w.currency)} معلّق بانتظار التأكيد (${w.count} ${w.count === 1 ? 'دفعة' : 'دفعات'}). المبلغ محسوم من حساب النزيل، والتأكيد خطوة داخلية — لا يُحصَّل مرة ثانية.`
            : `⚠ Checked out — note: ${fmtMoney(w.amount, w.currency)} awaits confirmation (${w.count} payment(s)). It is already deducted from the guest's account; confirmation is an internal step — do not collect it again.`);
          await loadBookings();
          setDetailsRefresh(r => r + 1);
          setStayBusy(false);
          return;
        }
      } else if (action === 'cancel') {
        const isChannelCollected = Boolean((stayModal.booking as any).channel_id) && (stayModal.booking as any).collection_mode === 'CHANNEL_COLLECTED';
        const res = await apiFetch<{ ok: boolean; approvalRequired?: boolean; approvalRequestNumber?: string; policyFee?: number; requestedFee?: number; waivedAmount?: number; message?: string }>(`/api/reservations/stays/${stay.id}/cancel`, {
          method: 'POST',
          body: JSON.stringify({
            reason: stayReason || 'Cancelled by user',
            cancellationFee: cancelFee === '' ? undefined : Number(cancelFee),
            ...(isChannelCollected ? {
              commissionTreatment,
              commissionAmount: commissionTreatment === 'CHARGED_PARTIAL' && commissionAmount !== '' ? Number(commissionAmount) : undefined
            } : {})
          })
        });
        // Waiver below the policy fee: the server did NOT cancel — it
        // sent a manager approval request. Keep the modal open with the
        // confirmation so the receptionist knows the stay is still live.
        if (res.approvalRequired) {
          setStayInfo(ar
            ? `تم إرسال طلب اعتماد للمدير (${res.approvalRequestNumber}) — الإعفاء من ${fmtMoney(res.policyFee ?? 0, cur)} إلى ${fmtMoney(res.requestedFee ?? 0, cur)}. الإقامة لم تُلغَ بعد، وستُلغى عند اعتماد المدير.`
            : `Sent to the manager for approval (${res.approvalRequestNumber}) — waiving the fee from ${fmtMoney(res.policyFee ?? 0, cur)} to ${fmtMoney(res.requestedFee ?? 0, cur)}. The stay was NOT cancelled yet; it cancels when the manager approves.`);
          setStayBusy(false);
          return;
        }
      } else if (action === 'edit') {
        await apiFetch(`/api/reservations/stays/${stay.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ checkInDate: editIn, checkOutDate: editOut, reason: stayReason || 'Modified via reservations' })
        });
      }
      setStayModal(null);
      await loadBookings();
      setDetailsRefresh(r => r + 1);
    } catch (e: unknown) {
      setStayErr(errMessage(e));
    } finally {
      setStayBusy(false);
    }
  };

  return (
    <div className="h-full flex flex-col gap-3 overflow-x-hidden overflow-y-auto lg:overflow-hidden">
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-extrabold text-slate-900 dark:text-white">
            {ar ? 'إدارة الحجوزات والمجموعات' : 'Reservations & Groups'}
          </h1>
          <HelpTip text={HELP.reservations} />
          <p className="text-xs text-slate-500">
            {ar ? 'متابعة الإقامات، التوافر الفوري، والدفعات متعددة العملات' : 'Live availability, multi-room stays, and multi-currency billing'}
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="bg-slate-100 dark:bg-slate-800 p-1 rounded-xl flex items-center text-xs font-bold">
            <button onClick={() => setTab('today')} className={`px-3 py-1.5 rounded-lg flex items-center gap-1.5 cursor-pointer ${tab === 'today' ? 'bg-white dark:bg-slate-900 shadow-xs text-emerald-600' : 'text-slate-500'}`}>
              <CalendarCheck className="w-3.5 h-3.5" /> {ar ? 'لوحة اليوم' : 'Today'}
            </button>
            <button onClick={() => setTab('bookings')} className={`px-3 py-1.5 rounded-lg flex items-center gap-1.5 cursor-pointer ${tab === 'bookings' ? 'bg-white dark:bg-slate-900 shadow-xs text-blue-600' : 'text-slate-500'}`}>
              <BookOpen className="w-3.5 h-3.5" /> {ar ? 'الحجوزات' : 'Bookings'}
            </button>
            <button onClick={() => setTab('groups')} className={`px-3 py-1.5 rounded-lg flex items-center gap-1.5 cursor-pointer ${tab === 'groups' ? 'bg-white dark:bg-slate-900 shadow-xs text-indigo-600' : 'text-slate-500'}`}>
              <Layers className="w-3.5 h-3.5" /> {ar ? 'المجموعات' : 'Groups'} ({groups.length})
            </button>
          </div>

          {onNavigate && (
            <button onClick={() => onNavigate('calendar')} className="btn-secondary text-xs flex items-center gap-1.5">
              <CalendarDays className="w-4 h-4 text-blue-500" /> {ar ? 'التقويم' : 'Calendar'}
            </button>
          )}

          {canCreate && (
            <button onClick={() => { setWizardGroupId(null); setWizardOpen(true); }} className="btn-primary text-xs flex items-center gap-1.5 shadow-sm">
              <Plus className="w-4 h-4" /> {ar ? 'حجز جديد' : 'New Booking'}
            </button>
          )}
        </div>
      </div>

      {tab === 'today' ? (
        <div className="flex-1 min-h-0 flex flex-col gap-3 overflow-x-hidden overflow-y-auto lg:overflow-hidden">
          <TodayBoard
            lang={lang}
            currency={cur}
            board={board}
            bookings={bookings}
            refreshSignal={refreshSignal}
            onNavigate={onNavigate}
            onNewReservation={() => { setWizardGroupId(null); setWizardOpen(true); }}
            onOpenBooking={(bid) => setDetailsBookingId(bid)}
            onQueueFilter={(f) => { setQuickKpiFilter(f); setTab('bookings'); }}
          />
        </div>
      ) : tab === 'groups' ? (
        <div className="flex-1 min-h-0 flex flex-col gap-3 overflow-x-hidden overflow-y-auto lg:overflow-hidden">
        <GroupsView
          lang={lang}
          currency={cur}
          property={property}
          corporateAccounts={meta.corporateAccounts}
          roomTypes={meta.roomTypes}
          ratePlans={meta.ratePlans}
          bookingSources={meta.bookingSources}
          containers={containers}
          user={user}
          onRefresh={() => { loadGroups(); loadBookings(); }}
          onOpenBooking={(bid) => setDetailsBookingId(bid)}
          onCreateBookingForGroup={(gid) => { setWizardGroupId(gid); setWizardOpen(true); }}
        />
        </div>
      ) : (
        <div className="flex-1 min-h-0 flex flex-col gap-2 overflow-x-hidden overflow-y-auto lg:overflow-hidden">
          {/* D-1 — 4 shift-driving KPIs from the board API */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
            {kpiCards.map(k => {
              const active = k.clickable && quickKpiFilter === k.key;
              return (
                <button
                  key={k.label}
                  onClick={() => { if (k.clickable) { setSummaryFilter(''); setQuickKpiFilter(active ? '' : (k.key as 'ARRIVALS' | 'DEPARTURES')); } }}
                  className={`p-2 rounded-2xl border text-start bg-white dark:bg-slate-900 transition-all ${k.clickable ? 'cursor-pointer' : 'cursor-default'} ${k.color} ${
                    active ? 'ring-2 ring-blue-500 shadow-sm' : k.clickable ? 'hover:shadow-xs' : ''
                  }`}
                >
                  <div className="text-[11px] text-slate-500 font-medium">{k.label}</div>
                  <div className="text-xl font-black mt-0.5">{k.value}</div>
                </button>
              );
            })}
          </div>

          {/* Item 15 (GAP §15) — clickable summary cards: each card is a
              quick filter over the same `bookings` list; its count is
              exactly the rows it shows. Click the active card (or «الكل»)
              to clear. Horizontal (label + count on one line) so the
              page still fits 1366×768 with no scrolling — the stacked
              version pushed the pagination below the fold. */}
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
            {summaryCards.map(c => {
              const active = c.key === 'ALL' ? summaryFilter === '' : summaryFilter === c.key;
              return (
                <button
                  key={c.key}
                  data-testid={`summary-card-${c.key.toLowerCase().replace('_', '-')}`}
                  onClick={() => pickSummary(c.key)}
                  title={ar ? 'اضغط للتصفية بهذه المجموعة — اضغط مرة أخرى للإلغاء' : 'Click to filter by this group — click again to clear'}
                  className={`px-3 py-1.5 rounded-2xl border bg-white dark:bg-slate-900 transition-all cursor-pointer flex items-center justify-between gap-2 ${c.color} ${
                    active ? 'ring-2 ring-blue-500 shadow-sm bg-blue-50/60 dark:bg-blue-900/20' : 'hover:shadow-xs'
                  }`}
                >
                  <span className="text-[11px] text-slate-500 font-medium truncate">{c.label}</span>
                  <span className="text-base font-black leading-none shrink-0">{summaryCounts[c.key]}</span>
                </button>
              );
            })}
          </div>

          {/* Search, Filters & View Switcher */}
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-2 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[220px]">
                <Search className="w-4 h-4 text-slate-400 absolute top-2.5 start-3" />
                <input
                  type="text"
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  placeholder={ar ? 'بحث برقم الحجز، اسم النزيل، الهاتف، أو رقم الغرفة...' : 'Search booking #, guest, phone, room #...'}
                  className="input ps-9 py-2 text-xs"
                />
              </div>

              <button onClick={() => setShowFilters(s => !s)} className={`btn-secondary text-xs flex items-center gap-1.5 ${showFilters ? 'bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300' : ''}`}>
                <Filter className="w-3.5 h-3.5" /> {ar ? 'فلاتر متقدمة' : 'Filters'}
                {activeFilters.length > 0 && (
                  <span className="px-1.5 py-0.5 rounded-full bg-blue-600 text-white text-[10px] font-black leading-none">{activeFilters.length}</span>
                )}
              </button>

              <div className="flex items-center gap-1.5 text-xs">
                <ArrowUpDown className="w-3.5 h-3.5 text-slate-400" />
                <select value={sortBy} onChange={e => setSortBy(e.target.value as typeof sortBy)} className="input py-1.5 text-xs w-auto">
                  <option value="created_desc">{ar ? 'الأحدث إنشاءً' : 'Newest First'}</option>
                  <option value="smart">{ar ? 'ذكي — وصول اليوم ثم المقيمون' : 'Smart — arrivals first'}</option>
                  <option value="checkin_asc">{ar ? 'تاريخ الوصول' : 'Check-in Date'}</option>
                  <option value="checkout_asc">{ar ? 'تاريخ المغادرة' : 'Check-out Date'}</option>
                  <option value="status">{ar ? 'الحالة' : 'Status'}</option>
                  <option value="due_desc">{ar ? 'أعلى متبقي' : 'Highest Balance Due'}</option>
                </select>
              </div>

              {/* Cards per page (bookings UX track): an explicit 10 /
                  20 — and the card SHRINKS with the count (10 →
                  compact, 20 → dense) so the count fits the same
                  measured height with no scrolling. Auto keeps the
                  resolution density. The choice is persisted. */}
              <div className="flex items-center gap-1.5 text-xs">
                <LayoutGrid className="w-3.5 h-3.5 text-slate-400" />
                <select
                  value={manualPerPage === 'auto' ? 'auto' : String(manualPerPage)}
                  onChange={e => changeManualPerPage(e.target.value)}
                  data-testid="cards-per-page"
                  title={ar ? 'عدد كروت الحجوزات في الصفحة — 10 أو 20 (الكرت يصغر مع العدد) أو تلقائي حسب دقة الشاشة' : 'Booking cards per page — 10 or 20 (cards shrink as the count grows) or auto by screen resolution'}
                  className="input py-1.5 text-xs w-auto"
                >
                  <option value="auto">{ar ? `تلقائي (${cardsPerPageAuto})` : `Auto (${cardsPerPageAuto})`}</option>
                  <option value="10">10</option>
                  <option value="20">20</option>
                </select>
              </div>

              <div className="bg-slate-100 dark:bg-slate-800 p-1 rounded-xl flex items-center">
                <button onClick={() => setViewMode('cards')} title={ar ? 'عرض الكروت' : 'Cards'} className={`p-1.5 rounded-lg cursor-pointer ${viewMode === 'cards' ? 'bg-white dark:bg-slate-900 text-blue-600 shadow-xs' : 'text-slate-500'}`}>
                  <LayoutGrid className="w-4 h-4" />
                </button>
                <button onClick={() => setViewMode('table')} title={ar ? 'عرض جدولي' : 'Table'} className={`p-1.5 rounded-lg cursor-pointer ${viewMode === 'table' ? 'bg-white dark:bg-slate-900 text-blue-600 shadow-xs' : 'text-slate-500'}`}>
                  <Table2 className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* D-2 — active filters as one quiet chip row (not a grid) */}
            {!showFilters && activeFilters.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-slate-100 dark:border-slate-800">
                {activeFilters.map(f => (
                  <button key={f.key} onClick={f.clear} title={ar ? 'إزالة هذا الفلتر' : 'Remove this filter'} className="flex items-center gap-1 px-2 py-1 rounded-full bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 text-[11px] font-bold cursor-pointer">
                    {f.label} <X className="w-3 h-3" />
                  </button>
                ))}
                <button onClick={clearAllFilters} className="text-[11px] font-bold text-slate-500 hover:text-rose-600 cursor-pointer">{ar ? 'مسح الكل' : 'Clear all'}</button>
              </div>
            )}

            {showFilters && (
              <div data-testid="filters-panel" className="pt-2 border-t border-slate-100 dark:border-slate-800 text-xs space-y-3">
                {/* 1 — فلاتر وتواريخ: the same real Kelany fields as
                    before (status, room type, source, channel,
                    payment, quick, pay method, dates), grouped under
                    one heading instead of a flat grid. */}
                <section>
                  <div className="font-bold text-slate-700 dark:text-slate-200 mb-1.5">{ar ? 'فلاتر وتواريخ' : 'Filters & Dates'}</div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
                    <select value={filterStatus} onChange={e => setFilterStatus(e.target.value)} className="input py-1.5 text-xs">
                      <option value="">{ar ? 'كل الحالات' : 'All Statuses'}</option>
                      {Object.entries(BOOKING_STATUS_META).map(([k, v]) => (
                        <option key={k} value={k}>{ar ? v.ar : v.en}</option>
                      ))}
                    </select>
                    <select value={filterRoomType} onChange={e => setFilterRoomType(e.target.value)} className="input py-1.5 text-xs">
                      <option value="">{ar ? 'كل أنواع الغرف' : 'All Room Types'}</option>
                      {meta.roomTypes.map(rt => <option key={rt.id} value={rt.id}>{ar ? rt.name_ar : rt.name_en}</option>)}
                    </select>
                    <select value={filterSource} onChange={e => setFilterSource(e.target.value)} className="input py-1.5 text-xs">
                      <option value="">{ar ? 'كل مصادر الحجز' : 'All Sources'}</option>
                      {meta.bookingSources.map(bs => <option key={bs.id} value={bs.id}>{ar ? bs.name_ar : bs.name_en}</option>)}
                    </select>
                    <select value={filterChannel} onChange={e => setFilterChannel(e.target.value)} data-testid="filter-channel" className="input py-1.5 text-xs">
                      <option value="">{ar ? 'كل القنوات' : 'All Channels'}</option>
                      {chanOpts.map(c => <option key={c.key} value={c.key}>{ar ? `${c.labelAr} (${c.count})` : `${c.labelEn} (${c.count})`}</option>)}
                    </select>
                    <select value={filterPayment} onChange={e => setFilterPayment(e.target.value as PaymentFilterKey)} data-testid="filter-payment" className="input py-1.5 text-xs">
                      <option value="">{ar ? 'كل حالات الدفع' : 'All Payment States'}</option>
                      <option value="PAID">{ar ? 'مدفوع بالكامل' : 'Fully Paid'}</option>
                      <option value="DUE">{ar ? 'عليه متبقي' : 'Balance Due'}</option>
                      <option value="PENDING">{ar ? 'معلّق بانتظار التأكيد' : 'Awaiting Confirmation'}</option>
                    </select>
                    <select value={filterQuick} onChange={e => setFilterQuick(e.target.value as QuickFilterKey)} data-testid="filter-quick" className="input py-1.5 text-xs">
                      <option value="">{ar ? 'الفلتر السريع: كل الظاهر' : 'Quick Filter: All Showing'}</option>
                      <option value="DUE">{ar ? 'عليه متبقي' : 'Has Balance Due'}</option>
                      <option value="PENDING">{ar ? 'به معلّق' : 'Has Pending'}</option>
                      <option value="ATTENTION">{ar ? 'يحتاج انتباه' : 'Needs Attention'}</option>
                      <option value="PAY_LATER">{ar ? 'دفع آجل' : 'Pay Later'}</option>
                    </select>
                    <select value={filterPayMethod} onChange={e => setFilterPayMethod(e.target.value)} className="input py-1.5 text-xs">
                      <option value="">{ar ? 'كل طرق السداد' : 'All Payment Methods'}</option>
                      <option value="CASH">{ar ? 'نقدي' : 'Cash'}</option>
                      <option value="CARD">{ar ? 'بطاقة' : 'Card'}</option>
                      <option value="BANK_TRANSFER">{ar ? 'تحويل بنكي' : 'Bank Transfer'}</option>
                      <option value="CORPORATE_AR">{ar ? 'آجل شركات' : 'Corporate'}</option>
                    </select>
                    <input type="date" value={filterDateFrom} onChange={e => setFilterDateFrom(e.target.value)} className="input py-1.5 text-xs" title={ar ? 'من تاريخ' : 'From'} />
                    <input type="date" value={filterDateTo} onChange={e => setFilterDateTo(e.target.value)} className="input py-1.5 text-xs" title={ar ? 'إلى تاريخ' : 'To'} />
                    {/* Clear-all lives inside the panel too: the chip row with
                        «مسح الكل» is hidden while this panel is open, so
                        without this button the filters could not be cleared
                        until the panel was closed first. */}
                    <button onClick={clearAllFilters} data-testid="filters-clear-all" className="py-1.5 px-2 rounded-lg border border-rose-200 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400 text-xs font-bold hover:bg-rose-100 dark:hover:bg-rose-950 cursor-pointer">{ar ? 'مسح كل الفلاتر ✕' : 'Clear all filters ✕'}</button>
                  </div>
                </section>

                {/* 2 — بحث ونطاق: the search box itself lives in the
                    toolbar above; here the SCOPE — the same five
                    summary scopes (shared state with the summary-cards
                    row, same counts) — plus the total matching the
                    current filters. */}
                <section>
                  <div className="font-bold text-slate-700 dark:text-slate-200 mb-1.5">{ar ? 'بحث ونطاق' : 'Search & Scope'}</div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {summaryCards.map(c => {
                      const activeScope = c.key === 'ALL' ? summaryFilter === '' : summaryFilter === c.key;
                      return (
                        <button
                          key={c.key}
                          data-testid={`scope-chip-${c.key.toLowerCase().replace('_', '-')}`}
                          onClick={() => pickSummary(c.key)}
                          className={`px-2.5 py-1.5 rounded-full border text-[11px] font-bold cursor-pointer flex items-center gap-1.5 ${activeScope ? 'bg-blue-600 text-white border-blue-600' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-blue-300'}`}
                        >
                          {c.label} <span className={activeScope ? 'text-blue-100' : 'text-slate-400'}>{summaryCounts[c.key]}</span>
                        </button>
                      );
                    })}
                    <span className="text-[11px] text-slate-500 ms-1">
                      {ar ? `إجمالي المطابق: ${serverTotal}` : `Total matching: ${serverTotal}`}
                    </span>
                  </div>
                </section>

                {/* 3 — فلاتر سريعة: one tap for the desk's daily
                    questions. «أعلى متبقي» is a sort (highest guest
                    remaining first), not a filter — the chip sets it. */}
                <section>
                  <div className="font-bold text-slate-700 dark:text-slate-200 mb-1.5">{ar ? 'فلاتر سريعة' : 'Quick Filters'}</div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {([
                      ['ALL', ar ? 'كل الظاهر' : 'All showing'],
                      ['INHOUSE', ar ? 'نزلاء اليوم' : "Today's guests"],
                      ['ARRIVALS', ar ? 'دخول اليوم' : 'Arrivals today'],
                      ['DEPARTURES', ar ? 'خروج اليوم' : 'Departures today'],
                      ['DUE_DESC', ar ? 'أعلى متبقي' : 'Highest balance due']
                    ] as const).map(([key, label]) => (
                      <button
                        key={key}
                        data-testid={`quick-chip-${key.toLowerCase().replace('_', '-')}`}
                        onClick={() => pickQuickChip(key)}
                        className={`px-2.5 py-1.5 rounded-full border text-[11px] font-bold cursor-pointer ${quickChipActive === key ? 'bg-blue-600 text-white border-blue-600' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-blue-300'}`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </section>

                {/* 4 — عرض: how the list looks. Shortcuts over the same
                    state the toolbar holds — «بطاقات» is full cards +
                    auto density, «مضغوط» is compact cards (10 per
                    page), «جدول» is the table view. */}
                <section>
                  <div className="font-bold text-slate-700 dark:text-slate-200 mb-1.5">{ar ? 'عرض' : 'Display'}</div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      data-testid="display-cards"
                      onClick={() => { setViewMode('cards'); changeManualPerPage('auto'); }}
                      className={`px-2.5 py-1.5 rounded-full border text-[11px] font-bold cursor-pointer ${viewMode === 'cards' && manualPerPage === 'auto' ? 'bg-blue-600 text-white border-blue-600' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-blue-300'}`}
                    >
                      {ar ? 'بطاقات' : 'Cards'}
                    </button>
                    <button
                      data-testid="display-compact"
                      onClick={() => { setViewMode('cards'); changeManualPerPage('10'); }}
                      className={`px-2.5 py-1.5 rounded-full border text-[11px] font-bold cursor-pointer ${viewMode === 'cards' && manualPerPage !== 'auto' ? 'bg-blue-600 text-white border-blue-600' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-blue-300'}`}
                    >
                      {ar ? 'عرض مضغوط (10)' : 'Compact (10)'}
                    </button>
                    <button
                      data-testid="display-table"
                      onClick={() => setViewMode('table')}
                      className={`px-2.5 py-1.5 rounded-full border text-[11px] font-bold cursor-pointer ${viewMode === 'table' ? 'bg-blue-600 text-white border-blue-600' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-blue-300'}`}
                    >
                      {ar ? 'جدول' : 'Table'}
                    </button>
                    <span className="text-[11px] text-slate-500 ms-1">
                      {ar ? `الترتيب: ${sortBy === 'due_desc' ? 'أعلى متبقي' : sortBy === 'smart' ? 'ذكي' : sortBy === 'checkin_asc' ? 'تاريخ الوصول' : sortBy === 'checkout_asc' ? 'تاريخ المغادرة' : sortBy === 'status' ? 'الحالة' : 'الأحدث إنشاءً'} — يُغيَّر من شريط الأدوات` : 'Sort is changed from the toolbar'}
                    </span>
                  </div>
                </section>
              </div>
            )}
          </div>

          {/* Results */}
          {loading ? (
            <div className="py-12 text-center text-xs text-slate-500">{ar ? 'جاري تحميل الحجوزات...' : 'Loading bookings...'}</div>
          ) : visibleBookings.length === 0 ? (
            <div className="card p-12 text-center text-xs text-slate-500">
              {ar ? 'لا توجد حجوزات مطابقة لمعايير البحث' : 'No matching reservations found'}
            </div>
          ) : viewMode === 'cards' ? (
            <div ref={gridRef} className="grid gap-3.5" style={{ gridTemplateColumns: `repeat(${cardsCols}, minmax(0, 1fr))` }}>
              {pageBookings.map(b => (
                <BookingCard
                  key={b.id}
                  booking={b}
                  lang={lang}
                  currency={cur}
                  user={user}
                  variant={cardVariant}
                  onOpenDetails={(bk) => setDetailsBookingId(bk.id)}
                  onStayAction={openStayAction}
                  onOpenPayment={(bk) => setPaymentBooking(bk)}
                  onOpenEdit={(bk) => setEditBooking(bk)}
                  onPrint={(bk) => setPrintBooking(bk)}
                  onPrintStayDocuments={(bk) => setStayDocsBooking(bk)}
                  onOpenBuffet={(bk) => { onOpenBuffetCard?.(bk.id); }}
                  onStatusChanged={() => { loadBookings(); }}
                />
              ))}
            </div>
          ) : (
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-x-auto">
              <table className="w-full text-xs text-start">
                <thead className="bg-slate-50 dark:bg-slate-800/70 text-slate-500 border-b border-slate-200 dark:border-slate-800">
                  <tr>
                    <th className="p-3 text-start">{ar ? 'الحجز' : 'Booking'}</th>
                    <th className="p-3 text-start">{ar ? 'النزيل' : 'Guest'}</th>
                    <th className="p-3 text-start">{ar ? 'الغرف' : 'Rooms'}</th>
                    <th className="p-3 text-start">{ar ? 'التواريخ' : 'Dates'}</th>
                    <th className="p-3 text-start">{ar ? 'الإجمالي' : 'Total'}</th>
                    <th className="p-3 text-start">{ar ? 'المتبقي' : 'Due'}</th>
                    <th className="p-3 text-start">{ar ? 'الحالة' : 'Status'}</th>
                    <th className="p-3 text-end">{ar ? 'إجراءات' : 'Actions'}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {pageBookings.map(b => {
                    const sm = BOOKING_STATUS_META[b.status] || BOOKING_STATUS_META.CONFIRMED;
                    const tot = getBookingTotal(b);
                    return (
                      <tr key={b.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                        <td className="p-3 font-mono font-bold">{b.booking_number}</td>
                        <td className="p-3 font-semibold">{b.full_name_ar || b.full_name}</td>
                        <td className="p-3">{b.stays.map(s => `#${s.room_number}`).join(', ')}</td>
                        <td className="p-3">{b.stays[0]?.check_in_date} → {b.stays[0]?.check_out_date}</td>
                        <td className="p-3 font-bold">{fmtMoney(tot, cur)}</td>
                        <td className={`p-3 font-bold ${guestDueOf(b.financials) > 0 ? 'text-rose-600' : 'text-emerald-600'}`}>{fmtMoney(guestDueOf(b.financials), cur)}</td>
                        <td className="p-3">
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${sm.cls}`}>{ar ? sm.ar : sm.en}</span>
                          {b.status === 'TENTATIVE' && b.tentative_deadline_at && (
                            <div className="text-[10px] font-bold text-amber-700 dark:text-amber-300 mt-0.5">
                              {ar ? `ينتهي التأكيد: ${tentativeDeadlineLabel(b.tentative_deadline_at)}` : `Confirm by: ${tentativeDeadlineLabel(b.tentative_deadline_at)}`}
                            </div>
                          )}
                        </td>
                        <td className="p-3 text-end">
                          <div className="inline-flex items-center gap-1">
                            <button onClick={() => setDetailsBookingId(b.id)} className="p-1 rounded hover:bg-slate-200 dark:hover:bg-slate-700"><Eye className="w-3.5 h-3.5" /></button>
                            <button onClick={() => setPaymentBooking(b)} className="p-1 rounded hover:bg-slate-200 dark:hover:bg-slate-700 text-emerald-600"><CreditCard className="w-3.5 h-3.5" /></button>
                            <button onClick={() => setEditBooking(b)} title={ar ? 'تعديل الحجز' : 'Edit Booking'} className="p-1 rounded hover:bg-slate-200 dark:hover:bg-slate-700 text-blue-600"><Edit3 className="w-3.5 h-3.5" /></button>
                            <button onClick={() => setPrintBooking(b)} className="p-1 rounded hover:bg-slate-200 dark:hover:bg-slate-700"><Printer className="w-3.5 h-3.5" /></button>
                            <button onClick={() => setStayDocsBooking(b)} title={ar ? 'طباعة وثائق النزلاء' : 'Print guest documents'} className="p-1 rounded hover:bg-slate-200 dark:hover:bg-slate-700 text-blue-600"><Printer className="w-3.5 h-3.5" /></button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <Pagination page={bookingsPager.page} totalPages={bookingsPager.totalPages} onPage={bookingsPager.setPage} total={serverTotal} perPage={bookingsPerPage} lang={lang} />
        </div>
      )}

      {/* Details Drawer */}
      <BookingDetailsDrawer
        bookingId={detailsBookingId}
        lang={lang}
        currency={cur}
        user={user}
        refreshKey={detailsRefresh}
        onClose={() => setDetailsBookingId(null)}
        onStayAction={openStayAction}
        onOpenPayment={(bk) => setPaymentBooking(bk)}
        onOpenEdit={(bk) => setEditBooking(bk)}
        onPrint={(bk) => setPrintBooking(bk)}
        onPrintStayDocuments={(bk) => setStayDocsBooking(bk)}
      />

      {/* Booking Edit Modal */}
      {editBooking && (
        <BookingEditModal
          open={true}
          lang={lang}
          baseCurrency={cur}
          bookingId={editBooking.id}
          bookingNumber={editBooking.booking_number}
          user={user}
          ratePlans={meta.ratePlans}
          bookingSources={meta.bookingSources}
          corporateAccounts={meta.corporateAccounts}
          groups={groups}
          onClose={() => setEditBooking(null)}
          onSaved={() => { loadBookings(); setDetailsRefresh(r => r + 1); }}
        />
      )}

      {/* Multi-Currency Payment Modal */}
      {paymentBooking && (
        <MultiCurrencyPaymentModal
          open={true}
          lang={lang}
          baseCurrency={cur}
          bookingId={paymentBooking.id}
          bookingNumber={paymentBooking.booking_number}
          stayId={paymentBooking.stays[0]?.id}
          balanceDue={guestDueOf(paymentBooking.financials)}
          containers={containers}
          canOverrideFx={user.permissions.includes('payments.fx_override')}
          onClose={() => setPaymentBooking(null)}
          onSuccess={() => { loadBookings(); setDetailsRefresh(r => r + 1); }}
        />
      )}

      {/* Booking Creation Wizard */}
      <BookingWizardModal
        open={wizardOpen}
        lang={lang}
        baseCurrency={cur}
        ratePlans={meta.ratePlans}
        bookingSources={meta.bookingSources}
        corporateAccounts={meta.corporateAccounts}
        groups={groups}
        initialGroupId={wizardGroupId}
        initialCheckInDate={wizardDraft?.checkIn}
        initialCheckOutDate={wizardDraft?.checkOut}
        initialRoomId={wizardDraft?.roomId ?? null}
        initialGuestId={wizardGuestId}
        onClose={() => setWizardOpen(false)}
        onCreated={(newId, action) => { loadBookings(); loadGroups(); if (action !== 'refresh') setDetailsBookingId(newId); }}
      />

      {/* Stay Action Modal */}
      {stayModal && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-md p-5 space-y-4 shadow-xl text-xs">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-sm">
                {stayModal.action === 'checkin' && (ar ? `تأكيد تسجيل الوصول — غرفة #${stayModal.stay.room_number}` : `Confirm Check-in — #${stayModal.stay.room_number}`)}
                {stayModal.action === 'checkout' && (ar ? `تأكيد تسجيل المغادرة — غرفة #${stayModal.stay.room_number}` : `Confirm Check-out — #${stayModal.stay.room_number}`)}
                {stayModal.action === 'edit' && (ar ? `تعديل / تمديد الإقامة — غرفة #${stayModal.stay.room_number}` : `Modify Stay — #${stayModal.stay.room_number}`)}
                {stayModal.action === 'cancel' && (ar ? `إلغاء الإقامة — غرفة #${stayModal.stay.room_number}` : `Cancel Stay — #${stayModal.stay.room_number}`)}
              </h3>
              <button onClick={() => setStayModal(null)}><X className="w-4 h-4" /></button>
            </div>

            {stayErr && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 font-semibold">{stayErr}</div>}

            {stayInfo && <div className="p-2.5 rounded-lg bg-emerald-50 text-emerald-700 font-semibold">{stayInfo}</div>}

            {stayWarn && <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-200 font-semibold">{stayWarn}</div>}

            {/* Blacklist warning (migration 049): shown before any
                check-in confirm — a warning only; the decision stays
                human, the confirm button below says so. */}
            {stayModal.booking.is_blacklisted ? (
              <div className="p-3 rounded-lg bg-red-50 dark:bg-red-900/30 border border-red-300 dark:border-red-800 text-red-800 dark:text-red-200 font-semibold space-y-1">
                <div className="font-extrabold">⚠ {ar ? 'تحذير: هذا الضيف في القائمة السوداء' : 'Warning: this guest is blacklisted'}</div>
                <div>{ar ? 'السبب: ' : 'Reason: '}{stayModal.booking.blacklist_reason || (ar ? 'بدون سبب مسجل — راجع المدير' : 'No reason on file — check with the manager')}</div>
              </div>
            ) : stayModal.booking.vip_level && stayModal.booking.vip_level !== 'STANDARD' ? (
              <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200 font-bold">
                {stayModal.booking.vip_level === 'VIP' ? 'VIP' : ar ? 'ذهبي' : 'Gold'}
                {stayModal.booking.vip_reason ? ` — ${stayModal.booking.vip_reason}` : ''}
              </div>
            ) : null}

            {stayModal.action === 'cancel' && cancelPolicyFee !== null && (
              <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 font-semibold text-slate-700 dark:text-slate-200">
                {ar
                  ? `رسوم الإلغاء حسب السياسة: ${fmtMoney(cancelPolicyFee, cur)}${cancelFee !== '' && Number(cancelFee) < cancelPolicyFee ? ' — المبلغ المدخل أقل من السياسة، وسيُرسل لاعتماد المدير ولن تُلغى الإقامة حتى يعتمد.' : ''}`
                  : `Policy cancellation fee: ${fmtMoney(cancelPolicyFee, cur)}${cancelFee !== '' && Number(cancelFee) < cancelPolicyFee ? ' — the entered fee is below policy; it will go to the manager for approval and the stay stays live until approved.' : ''}`}
              </div>
            )}

            {stayModal.action === 'edit' && (
              <div className="grid grid-cols-2 gap-3">
                <div><label className="label">{ar ? 'تاريخ الوصول' : 'Check-in'}</label><input type="date" value={editIn} onChange={e => setEditIn(e.target.value)} className="input" /></div>
                <div><label className="label">{ar ? 'تاريخ المغادرة' : 'Check-out'}</label><input type="date" value={editOut} onChange={e => setEditOut(e.target.value)} className="input" /></div>
              </div>
            )}

            {(stayModal.action === 'edit' || stayModal.action === 'cancel') && (
              <div>
                <label className="label">{ar ? 'السبب / ملاحظة' : 'Reason / Note'}</label>
                <input type="text" value={stayReason} onChange={e => setStayReason(e.target.value)} className="input" />
              </div>
            )}

            {stayModal.action === 'cancel' && (
              <div>
                <label className="label">{ar ? 'رسوم الإلغاء (اختياري)' : 'Cancellation fee (optional)'}</label>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  value={cancelFee}
                  onChange={e => setCancelFee(e.target.value)}
                  placeholder={ar ? 'اتركه فارغاً للتطبيق التلقائي: ليلة واحدة إذا كان الوصول اليوم أو غداً، وبدون رسوم قبل ذلك' : 'Leave empty for auto: one night if check-in is today or tomorrow, no fee before that'}
                  className="input"
                />
                <p className="text-[11px] text-slate-500 mt-1">
                  {ar
                    ? 'إذا كان الوصول اليوم أو غداً، الرسوم التلقائية = سعر ليلة واحدة، وتظهر في الفاتورة والرصيد. تخفيض الرسوم عن سياسة الفندق يحتاج اعتماد مدير.'
                    : 'Auto fee is one night if check-in is today or tomorrow, and it posts to the folio and balance. Reducing the fee below hotel policy needs a manager approval.'}
                </p>
              </div>
            )}

            {/* Channel cancellation: commission treatment is mandatory —
                the server refuses a CHANNEL_COLLECTED cancel without it. */}
            {stayModal.action === 'cancel' && Boolean((stayModal.booking as any).channel_id) && (stayModal.booking as any).collection_mode === 'CHANNEL_COLLECTED' && (
              <div className="rounded-lg border-2 border-amber-300 bg-amber-50 dark:bg-amber-950/30 p-3 space-y-2">
                <div className="font-bold text-amber-800 dark:text-amber-200">{ar ? 'حجز قناة — عمولة القناة عند الإلغاء (إلزامي)' : 'Channel booking — commission on cancellation (required)'}</div>
                <div>
                  <label className="label">{ar ? 'معاملة العمولة' : 'Commission treatment'}</label>
                  <select value={commissionTreatment} onChange={e => setCommissionTreatment(e.target.value as typeof commissionTreatment)} className="input">
                    <option value="WAIVED">{ar ? 'مُعفاة — لا عمولة على هذا الإلغاء' : 'Waived — no commission on this cancellation'}</option>
                    <option value="CHARGED">{ar ? 'تُدفع كاملة — حسب نسبة القناة' : 'Charged in full — per channel rate'}</option>
                    <option value="CHARGED_PARTIAL">{ar ? 'تُدفع جزئياً — حدد المبلغ' : 'Charged partially — enter the amount'}</option>
                  </select>
                </div>
                {commissionTreatment === 'CHARGED_PARTIAL' && (
                  <div>
                    <label className="label">{ar ? 'مبلغ العمولة' : 'Commission amount'}</label>
                    <input type="number" min={0} step="0.01" value={commissionAmount} onChange={e => setCommissionAmount(e.target.value)} className="input" />
                  </div>
                )}
                <p className="text-[11px] text-amber-700 dark:text-amber-300">{ar ? 'اختيار المدير فقط — لا يُفترض شيء تلقائياً.' : 'Manager’s choice only — nothing is assumed automatically.'}</p>
              </div>
            )}

            {/* Track 1 P0 — check-out with a balance due is blocked on the
                server. The modal shows the GUEST's due (guestDue — pending
                already counts as collected); a manager may override
                explicitly, with a reason (audit-logged). */}
            {stayModal.action === 'checkout' && guestDueOf(stayModal.booking.financials) > 0.01 && (
              <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-900/30 border border-rose-200 dark:border-rose-800 space-y-2">
                <div className="font-bold text-rose-700 dark:text-rose-300">
                  {ar
                    ? `لا يمكن تسجيل المغادرة — يوجد رصيد مستحق ${fmtMoney(guestDueOf(stayModal.booking.financials), cur)} من إجمالي ${fmtMoney(stayModal.booking.financials.totalAmount ?? 0, cur)} (مؤكد ${fmtMoney(stayModal.booking.financials.netCollected ?? stayModal.booking.financials.approvedCollected ?? 0, cur)}${(stayModal.booking.financials.pendingApprovalAmount || 0) > 0 ? ` + معلّق ${fmtMoney(stayModal.booking.financials.pendingApprovalAmount, cur)}` : ''}). حصّل المبلغ أولاً.`
                    : `Cannot check out — balance due ${fmtMoney(guestDueOf(stayModal.booking.financials), cur)} of total ${fmtMoney(stayModal.booking.financials.totalAmount ?? 0, cur)} (confirmed ${fmtMoney(stayModal.booking.financials.netCollected ?? stayModal.booking.financials.approvedCollected ?? 0, cur)}${(stayModal.booking.financials.pendingApprovalAmount || 0) > 0 ? ` + pending ${fmtMoney(stayModal.booking.financials.pendingApprovalAmount, cur)}` : ''}). Collect it first.`}
                </div>
                {isManagerRole ? (
                  <div className="space-y-2">
                    <label className="flex items-center gap-2 font-semibold text-rose-800 dark:text-rose-200 cursor-pointer">
                      <input type="checkbox" checked={checkoutOverride} onChange={e => setCheckoutOverride(e.target.checked)} className="w-4 h-4 accent-rose-600" />
                      {ar ? 'تجاوز مدير — تسجيل المغادرة رغم الرصيد المستحق (يُسجَّل في سجل التدقيق)' : 'Manager override — check out despite the balance due (recorded in the audit log)'}
                    </label>
                    {checkoutOverride && (
                      <div>
                        <label className="label">{ar ? 'سبب التجاوز (إلزامي)' : 'Override reason (required)'}</label>
                        <input type="text" value={overrideReason} onChange={e => setOverrideReason(e.target.value)} placeholder={ar ? 'مثال: الضيف سيدفع بالتحويل غداً' : 'e.g. guest will pay by transfer tomorrow'} className="input" />
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="font-semibold text-rose-800 dark:text-rose-200">
                    {ar ? 'التجاوز للمدير فقط — اطلب من مدير الاستقبال أو مدير الفندق.' : 'Override is manager-only — ask the Front Desk Manager or Hotel Manager.'}
                  </div>
                )}
              </div>
            )}

            {stayModal.action === 'checkout' && guestDueOf(stayModal.booking.financials) <= 0.01 && (
              <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300 font-semibold">
                {ar
                  ? `لا يوجد رصيد مستحق — الإجمالي ${fmtMoney(stayModal.booking.financials.totalAmount ?? 0, cur)} مدفوع بالكامل.`
                  : `No balance due — total ${fmtMoney(stayModal.booking.financials.totalAmount ?? 0, cur)} is fully paid.`}
              </div>
            )}

            {/* Pending-only checkout: the guest owes nothing more, but part
                of what he paid still awaits confirmation — an amber warning
                (not a block) listing the pending amounts before confirming. */}
            {stayModal.action === 'checkout' && guestDueOf(stayModal.booking.financials) <= 0.01 && (stayModal.booking.financials.pendingApprovalAmount || 0) > 0 && (
              <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-200 font-semibold">
                {ar
                  ? `⚠ تنبيه: ${fmtMoney(stayModal.booking.financials.pendingApprovalAmount, cur)} من حساب النزيل تم تحصيلها لكنها ما زالت بانتظار التأكيد — الخروج مسموح، وسيبقى المبلغ معلّقًا حتى يعتمده المدير، ولا يُحصَّل مرة ثانية.`
                  : `⚠ Note: ${fmtMoney(stayModal.booking.financials.pendingApprovalAmount, cur)} of this guest's account was collected but still awaits confirmation — check-out is allowed; the amount stays pending until a manager confirms it, and must not be collected again.`}
              </div>
            )}

            <div className="flex justify-end gap-2">
              <button onClick={() => setStayModal(null)} className="btn-secondary">{ar ? 'إلغاء' : 'Close'}</button>
              <button
                onClick={executeStayAction}
                disabled={
                  stayBusy ||
                  Boolean(stayInfo) ||
                  Boolean(stayWarn) ||
                  (stayModal.action === 'checkout' &&
                    guestDueOf(stayModal.booking.financials) > 0.01 &&
                    (!checkoutOverride || !overrideReason.trim()))
                }
                className={`btn-primary ${stayModal.action === 'cancel' ? 'bg-rose-600 hover:bg-rose-700' : ''}`}>
                {stayBusy ? '…' : (stayModal.action === 'checkin' && stayModal.booking.is_blacklisted ? (ar ? 'تأكيد تسجيل الوصول رغم التحذير' : 'Confirm check-in despite warning') : (ar ? 'تأكيد' : 'Confirm'))}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Print Modal */}
      {printBooking && property && (
        <PrintModal
          open={true}
          lang={lang}
          property={property}
          title={ar ? `فوليو الحجز ${printBooking.booking_number}` : `Booking Folio ${printBooking.booking_number}`}
          onClose={() => setPrintBooking(null)}
        >
          <div className="space-y-3 text-sm">
            <div><strong>{ar ? 'النزيل:' : 'Guest:'}</strong> {printBooking.full_name_ar || printBooking.full_name}</div>
            <table className="w-full text-sm border-collapse">
              <thead>
                <tr className="bg-slate-100">
                  <th className="border p-2 text-start">{ar ? 'الغرفة' : 'Room'}</th>
                  <th className="border p-2 text-start">{ar ? 'الوصول' : 'In'}</th>
                  <th className="border p-2 text-start">{ar ? 'المغادرة' : 'Out'}</th>
                  <th className="border p-2 text-end">{ar ? 'المبلغ' : 'Amount'}</th>
                </tr>
              </thead>
              <tbody>
                {printBooking.stays.map(s => (
                  <tr key={s.id}>
                    <td className="border p-2">#{s.room_number} ({s.room_type_name_ar})</td>
                    <td className="border p-2">{s.check_in_date}</td>
                    <td className="border p-2">{s.check_out_date}</td>
                    <td className="border p-2 text-end">{fmtMoney(s.total_room_amount, cur)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="font-bold">
                  <td colSpan={3} className="border p-2 text-end">{ar ? 'الرصيد المستحق' : 'Balance Due'}</td>
                  <td className="border p-2 text-end text-rose-600">{fmtMoney(guestDueOf(printBooking.financials), cur)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </PrintModal>
      )}

      {/* Stay guest documents — per-stay print sheet (V2 "طباعة وثائق النزلاء"). */}
      {stayDocsBooking && (
        <StayDocumentsModal
          open={true}
          lang={lang}
          property={property}
          bookingId={stayDocsBooking.id}
          onClose={() => setStayDocsBooking(null)}
        />
      )}
    </div>
  );
};
