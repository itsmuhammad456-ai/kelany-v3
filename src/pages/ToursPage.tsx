import React, { useEffect, useMemo, useState } from 'react';
import { Compass, Plus, Search, X, AlertTriangle, CalendarClock, Wallet, Landmark, TrendingUp, Users } from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';
import { MethodButtons, METHOD_OPTIONS, type MethodChoice } from '../components/payments/MethodButtons';
import {
  AccountChoice, accountsFor, currenciesFor, offeredKeys,
  resolveContainerId, usePaymentMethods
} from '../components/payments/paymentHierarchy';
import { Pagination, paginate, usePagination, useViewportPerPage } from '../components/Pagination';
import { errMessage } from '../lib/errors';
import { cairoToday } from '../lib/dates';
import { FxCurrencyPicker, usePosFx } from '../components/payments/FxCurrencyPicker';

// ===== TOURS — redesigned 2026-12-28 (Muhammad: «وصفحة رحالات دي سئه
// جدا … حاده احترافية انا عايز بقي هنا احسن منها») =====
// Numbers first, then alerts, then one filterable booking list where
// every row already shows total / collected / company due / profit —
// nothing money-shaped hides in a tab. Booking is cards + counters
// (no dropdowns), direct collection takes the hotel's enabled
// currencies with the frozen-rate rules (migration 094), supplier
// settlement happens from the row itself, and the manager edits the
// catalog here. Profit/due figures only render when the server sent
// them (tours.profit.view); reception sees totals and collection.

const PopupModal: React.FC<{ title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }> = ({ title, onClose, children, wide }) => (
  <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3" onClick={onClose}>
    <div
      className={`w-full ${wide ? 'max-w-2xl' : 'max-w-lg'} bg-white dark:bg-slate-900 rounded-2xl border shadow-2xl p-4 space-y-3 text-xs max-h-[92dvh] overflow-y-auto`}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-center justify-between">
        <div className="font-extrabold text-sm">{title}</div>
        <button onClick={onClose} className="w-7 h-7 rounded-full border flex items-center justify-center" aria-label="close">
          <X className="w-4 h-4" />
        </button>
      </div>
      {children}
    </div>
  </div>
);

interface TourCatalogItem {
  id: number; code: string; name_ar: string; name_en: string;
  supplier_id: number | null; supplier_name: string | null;
  guide_name: string; transport_info: string; capacity: number;
  adult_price: number; child_price: number;
  cost_per_person?: number; commission_percent?: number;
  is_active: boolean | number;
}
interface TourRow {
  id: number; tourBookingNumber: string; tourId: number; tourNameAr: string;
  tourDate: string; supplierId: number | null; supplierName: string;
  customerName: string; bookingNumber: string | null; billingMode: string;
  status: string; adults: number; children: number;
  totalAmount: number; totalCost: number | null; commissionAmount: number | null;
  collected: number; collectedNote: 'DIRECT' | 'FOLIO' | 'CREDIT_APPROVED' | 'CREDIT_PENDING' | 'MIGRATED';
  guestDue: number; sourceLabel: string; sourceRoomNumber: string; sourceEmployeeName: string;
  folio: { total: number; collected: number; due: number; currency: string } | null;
  settled: number | null; due: number | null;
  settlementStatus: 'UNPAID' | 'PARTIAL' | 'SETTLED' | 'NO_DUE' | null;
  payCurrency: string | null; payOriginalAmount: number | null; payExchangeRate: number | null;
}
interface Overview {
  today: string;
  period: { from: string; to: string };
  kpis: {
    todayBookings: number; todayPax: number; upcoming7Bookings: number; upcoming7Pax: number;
    periodBookings: number; periodRevenue: number; periodDirectCollected: number; periodOnFolio: number;
    periodProfit: number | null; periodMarginPct: number | null; periodCommission: number | null; periodGuestDue: number;
    openDue: number | null; openDueBookings: number | null; overdueDue: number | null; overdueBookings: number | null;
  };
  nextTours: Array<{ id: number; tourBookingNumber: string; tourNameAr: string; tourDate: string; customerName: string; pax: number; totalAmount: number }>;
  rows: TourRow[];
  suppliers: Array<{ id: number; name: string; openDue: number | null }>;
}
interface Settlement {
  id: number; settlementNumber: string; settlementDate: string; supplierName: string;
  amount: number; containerName: string | null;
  allocations: Array<{ tourBookingNumber: string; tourNameAr: string; amount: number }>;
}
interface ResBooking {
  id: number; booking_number: string; full_name_ar: string; status?: string;
  financials?: { guestCredit?: { available: number; currency: string } | null };
}

const SETTLE_AR: Record<string, string> = { UNPAID: 'لم يُسدَّد', PARTIAL: 'جزئي', SETTLED: 'مسدَّد', NO_DUE: 'لا مستحق' };
const chipCls = (active: boolean) =>
  `px-3 py-1.5 rounded-full border font-bold text-xs whitespace-nowrap ${active ? 'bg-amber-500 text-slate-950 border-amber-500' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700'}`;
const cardCls = (active: boolean) =>
  `text-start p-2.5 rounded-xl border-2 font-bold ${active ? 'border-amber-500 bg-amber-50 dark:bg-amber-900/20' : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800'}`;
const inputCls = 'w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800 font-semibold';

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const Counter: React.FC<{ label: string; value: number; min: number; onChange: (v: number) => void }> = ({ label, value, min, onChange }) => (
  <div className="flex items-center justify-between gap-2 bg-white dark:bg-slate-800 border rounded-xl px-2 py-1.5">
    <span className="font-extrabold">{label}</span>
    <div className="flex items-center gap-2">
      <button type="button" aria-label="-" onClick={() => onChange(Math.max(min, value - 1))} className="w-8 h-8 rounded-full border font-extrabold text-base">−</button>
      <span className="w-6 text-center font-extrabold text-sm">{value}</span>
      <button type="button" aria-label="+" onClick={() => onChange(Math.min(200, value + 1))} className="w-8 h-8 rounded-full bg-amber-500 text-slate-950 font-extrabold text-base">+</button>
    </div>
  </div>
);

export const ToursPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({ lang, property, refreshSignal }) => {
  const cur = property?.currency || 'EGP';
  const ar = lang === 'ar';
  const today = cairoToday();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [tours, setTours] = useState<TourCatalogItem[]>([]);
  const [catalog, setCatalog] = useState<TourCatalogItem[]>([]);
  const [resBookings, setResBookings] = useState<ResBooking[]>([]);
  const { methods: payMethods, error: payMethodsError } = usePaymentMethods('TOURS');
  const [settlements, setSettlements] = useState<Settlement[]>([]);
  const [perms, setPerms] = useState<string[]>([]);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [tab, setTab] = useState<'bookings' | 'catalog' | 'report'>('bookings');

  const canProfit = perms.some((p) => ['tours.profit.view', 'tours.settle', 'accounting.view'].includes(p));
  const canSettle = perms.includes('tours.settle');
  const canManage = perms.includes('tours.manage');
  const canOperate = perms.includes('tours.operate');

  // Period for the KPI strip (sales/profit of the period).
  const [periodKey, setPeriodKey] = useState<'month' | 'today' | 'd30' | 'all' | 'custom'>('month');
  const [customFrom, setCustomFrom] = useState(`${today.slice(0, 8)}01`);
  const [customTo, setCustomTo] = useState(today);
  const period = useMemo(() => {
    if (periodKey === 'today') return { from: today, to: today };
    if (periodKey === 'd30') return { from: addDays(today, -29), to: today };
    if (periodKey === 'all') return { from: '2000-01-01', to: '2999-12-31' };
    if (periodKey === 'custom') return { from: customFrom, to: customTo };
    return { from: `${today.slice(0, 8)}01`, to: today };
  }, [periodKey, customFrom, customTo, today]);

  // List filters — all client-side over the overview rows (instant).
  const [search, setSearch] = useState('');
  const [dateFilter, setDateFilter] = useState<'all' | 'today' | 'upcoming' | 'past'>('all');
  const [settleFilter, setSettleFilter] = useState<'all' | 'open' | 'overdue' | 'partial' | 'settled'>('all');
  const [billingFilter, setBillingFilter] = useState<'all' | 'DIRECT_PAYMENT' | 'ROOM_CHARGE' | 'GUEST_CREDIT'>('all');

  const load = async () => {
    const qs = new URLSearchParams({ from: period.from, to: period.to });
    const [ov, tRes, rbRes, meRes] = await Promise.all([
      apiFetch<Overview>(`/api/tours/overview?${qs.toString()}`),
      apiFetch<{ tours: TourCatalogItem[] }>('/api/tours'),
      apiFetch<{ bookings: ResBooking[] }>('/api/reservations/bookings').catch(() => ({ bookings: [] })),
      apiFetch<{ user: UserSession }>('/api/auth/me').catch(() => ({ user: null as unknown as UserSession }))
    ]);
    setOverview(ov);
    setTours(tRes.tours || []);
    setResBookings((rbRes.bookings || []).filter((b) => !b.status || ['CHECKED_IN', 'CONFIRMED', 'PARTIAL_IN'].includes(b.status)));
    setPerms(meRes.user?.permissions || []);
    if ((meRes.user?.permissions || []).some((p) => ['tours.profit.view', 'tours.settle', 'accounting.view'].includes(p))) {
      apiFetch<{ settlements: Settlement[] }>('/api/tours/settlements')
        .then((r) => setSettlements(r.settlements || []))
        .catch(() => setSettlements([]));
    }
  };

  useEffect(() => {
    load().catch((e) => setErr(errMessage(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshSignal, period.from, period.to]);

  const loadCatalog = async () => {
    const r = await apiFetch<{ tours: TourCatalogItem[] }>('/api/tours?all=1');
    setCatalog(r.tours || []);
  };
  useEffect(() => {
    if (tab === 'catalog' && canManage) loadCatalog().catch((e) => setErr(errMessage(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, canManage]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (overview?.rows || []).filter((r) => {
      if (dateFilter === 'today' && r.tourDate !== today) return false;
      if (dateFilter === 'upcoming' && r.tourDate <= today) return false;
      if (dateFilter === 'past' && r.tourDate >= today) return false;
      if (billingFilter !== 'all' && r.billingMode !== billingFilter) return false;
      if (settleFilter === 'open' && !(r.due !== null && r.due > 0)) return false;
      if (settleFilter === 'overdue' && !(r.due !== null && r.due > 0 && r.tourDate < today)) return false;
      if (settleFilter === 'partial' && r.settlementStatus !== 'PARTIAL') return false;
      if (settleFilter === 'settled' && r.settlementStatus !== 'SETTLED') return false;
      if (q && !`${r.tourBookingNumber} ${r.tourNameAr} ${r.customerName} ${r.supplierName} ${r.bookingNumber || ''}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [overview, search, dateFilter, billingFilter, settleFilter, today]);

  const perPage = useViewportPerPage(10, 8, 6);
  const pager = usePagination(rows.length, perPage, rows.length);
  const k = overview?.kpis;

  // ===== Create booking (cards + counters, no dropdowns) =====
  const [createOpen, setCreateOpen] = useState(false);
  const [tourId, setTourId] = useState<number>(0);
  const [tourDate, setTourDate] = useState(today);
  const [adults, setAdults] = useState(2);
  const [children, setChildren] = useState(0);
  const [customerType, setCustomerType] = useState<'direct' | 'resident'>('direct');
  const [customerName, setCustomerName] = useState('');
  const [resSearch, setResSearch] = useState('');
  const [bookingId, setBookingId] = useState<number>(0);
  const [billingMode, setBillingMode] = useState<'ROOM_CHARGE' | 'GUEST_CREDIT'>('ROOM_CHARGE');
  const [payCurrency, setPayCurrency] = useState(cur);
  const [tendered, setTendered] = useState('');
  const [staleConfirmed, setStaleConfirmed] = useState(false);
  const [creating, setCreating] = useState(false);
  const fx = usePosFx(cur);

  const selectedTour = tours.find((t) => t.id === tourId) || tours[0];
  const total = selectedTour ? Math.round((adults * Number(selectedTour.adult_price) + children * Number(selectedTour.child_price)) * 100) / 100 : 0;
  const costTotal = selectedTour && selectedTour.cost_per_person !== undefined
    ? Math.round((adults + children) * Number(selectedTour.cost_per_person) * 100) / 100 : null;
  const rate = fx.rateFor(payCurrency);
  const exactTender = rate ? Math.ceil((total / rate) * 100) / 100 : null;
  const tenderedNum = tendered === '' ? null : Number(tendered);
  const changePreview = rate && tenderedNum !== null && tenderedNum * rate > total
    ? Math.round((tenderedNum * rate - total) * 100) / 100 : 0;
  // Direct tour collection is سداد نقدي only (server rule) into the
  // tours safe; folio is the resident path. Currency from the
  // endpoint's CASH/TOURS link, account resolved internally.
  const payCurrencies = currenciesFor(payMethods, 'CASH');
  const containerId = resolveContainerId(payMethods, 'CASH', payCurrency);
  const selectedBooking = resBookings.find((b) => b.id === bookingId);

  const openCreate = () => {
    setCreateOpen(true);
    setErr('');
    if (tours[0] && !tours.some((t) => t.id === tourId)) setTourId(tours[0].id);
    setPayCurrency(cur);
    setTendered('');
    setStaleConfirmed(false);
  };

  const createBlock = (): string | null => {
    if (!selectedTour) return ar ? 'لا توجد رحلات مفعّلة في الكتالوج — فعّل رحلة أولاً' : 'No active tours in the catalog';
    if (customerType === 'resident' && !bookingId) return ar ? 'اختر النزيل المقيم أولاً' : 'Pick the resident guest first';
    if (customerType === 'direct') {
      const rateBlock = fx.rateBlockAr(payCurrency, staleConfirmed);
      if (rateBlock) return rateBlock;
      if (!containerId) return ar ? `السداد النقدي مش متاح بعملة ${payCurrency} في الرحلات — اختر عملة تانية، أو خلّي المدير يربط حساب نقدي بيها من الإعدادات` : `Cash cannot collect in ${payCurrency} for tours — pick another currency`;
      if (payCurrency !== cur && tenderedNum === null) return ar ? `اكتب المبلغ المستلم بعملة ${payCurrency} (المطلوب تقريبًا ${exactTender ?? '—'})` : 'Enter the tendered amount';
      if (rate && tenderedNum !== null && tenderedNum * rate < total - 0.005) {
        return ar ? `المستلم لا يغطي الإجمالي ${fmtMoney(total, cur)} — المطلوب ${exactTender} ${payCurrency} تقريبًا` : 'Tender does not cover the total';
      }
    }
    return null;
  };

  const submitCreate = async () => {
    if (!selectedTour || creating) return;
    setCreating(true);
    setErr('');
    try {
      const direct = customerType === 'direct';
      const r = await apiFetch<{ tourBookingNumber: string; totalAmount: number; payment?: { currency: string; originalAmount: number; exchangeRate: number; changeBaseAmount: number }; guestCredit?: unknown }>(
        '/api/tours/bookings',
        {
          method: 'POST',
          idempotent: true,
          body: JSON.stringify({
            tourId: selectedTour.id,
            tourDate,
            bookingId: direct ? null : bookingId,
            customerName: direct ? (customerName.trim() || (ar ? 'عميل مباشر' : 'Walk-in')) : (selectedBooking?.full_name_ar || ''),
            adults,
            children,
            billingMode: direct ? 'DIRECT_PAYMENT' : billingMode,
            containerId: direct ? (containerId ?? undefined) : undefined,
            paymentCurrency: direct ? payCurrency : undefined,
            tenderedAmount: direct && tenderedNum !== null ? tenderedNum : undefined,
            staleRateConfirmed: staleConfirmed
          })
        }
      );
      setCreateOpen(false);
      setMsg(
        ar
          ? `تم حجز الرحلة ${r.tourBookingNumber} — ${fmtMoney(r.totalAmount, cur)}${r.payment && r.payment.currency !== cur ? ` (دُفع ${fmtMoney(r.payment.originalAmount, r.payment.currency)} بسعر ${r.payment.exchangeRate}${r.payment.changeBaseAmount > 0 ? ` — الباقي للعميل ${fmtMoney(r.payment.changeBaseAmount, cur)}` : ''})` : ''}${!direct && billingMode === 'GUEST_CREDIT' ? ' من رصيد الضيف (بانتظار اعتماد المدير)' : !direct ? ' على فاتورة النزيل' : ''}`
          : `Tour booked ${r.tourBookingNumber} — ${fmtMoney(r.totalAmount, cur)}`
      );
      await load();
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setCreating(false);
    }
  };

  // ===== Supplier settlement from the row =====
  const [settleRow, setSettleRow] = useState<TourRow | null>(null);
  const [settleAmount, setSettleAmount] = useState('');
  const [settleMethodKey, setSettleMethodKey] = useState('CASH');
  const [settleChosenAccount, setSettleChosenAccount] = useState<number | null>(null);
  const [settleDate, setSettleDate] = useState(today);
  const [settleNote, setSettleNote] = useState('');
  const [settling, setSettling] = useState(false);
  const settleContainer = resolveContainerId(payMethods, settleMethodKey, cur, settleChosenAccount);
  const settleMethodOptions = offeredKeys(payMethods)
    .filter((k) => k !== 'CARD' && k !== 'CORPORATE_AR' && currenciesFor(payMethods, k).includes(cur.toUpperCase()));
  const [collectRow, setCollectRow] = useState<TourRow | null>(null);
  const [collectAmount, setCollectAmount] = useState('');
  const [collectMethodKey, setCollectMethodKey] = useState('CASH');
  const [collectChosenAccount, setCollectChosenAccount] = useState<number | null>(null);
  const collectContainer = resolveContainerId(payMethods, collectMethodKey, cur, collectChosenAccount);
  const [collecting, setCollecting] = useState(false);
  const openCollect = (row: TourRow) => {
    setCollectRow(row);
    setCollectAmount(String(row.guestDue ?? ''));
    setErr('');
    setCollectMethodKey('CASH'); setCollectChosenAccount(null);
  };
  const submitCollect = async () => {
    if (!collectRow || collecting) return;
    setCollecting(true);
    setErr('');
    try {
      const r = await apiFetch<{ guestDueAfter: number }>(`/api/tours/bookings/${collectRow.id}/collect-migrated-due`, {
        method: 'POST', idempotent: true,
        body: JSON.stringify({ amount: Number(collectAmount), containerId: collectContainer || undefined })
      });
      setMsg(ar ? `تم تحصيل متبقي الرحلة المرحّلة — المتبقي بعدها ${fmtMoney(r.guestDueAfter, cur)}` : `Collected — due after ${fmtMoney(r.guestDueAfter, cur)}`);
      setCollectRow(null);
      await load();
    } catch (e) { setErr(errMessage(e)); } finally { setCollecting(false); }
  };

  const openSettle = (row: TourRow) => {
    setSettleRow(row);
    setSettleAmount(String(row.due ?? ''));
    setSettleDate(today);
    setSettleNote('');
    setErr('');
    setSettleMethodKey('CASH'); setSettleChosenAccount(null);
  };

  const submitSettle = async () => {
    if (!settleRow || settling) return;
    setSettling(true);
    setErr('');
    try {
      const r = await apiFetch<{ settlementNumber: string }>('/api/tours/settlements', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({
          supplierId: settleRow.supplierId,
          tourBookingId: settleRow.id,
          amount: Number(settleAmount),
          containerId: settleContainer || undefined,
          settlementDate: settleDate,
          note: settleNote
        })
      });
      setMsg(ar ? `تم السداد ${r.settlementNumber} — انخفض مستحق ${settleRow.supplierName}` : `Settled ${r.settlementNumber}`);
      setSettleRow(null);
      await load();
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setSettling(false);
    }
  };

  // ===== Catalog form =====
  const [catalogForm, setCatalogForm] = useState<null | {
    id: number; nameAr: string; nameEn: string; supplierId: number; newSupplier: string;
    adultPrice: string; childPrice: string; costPerPerson: string; commissionPercent: string;
    capacity: string; guideName: string;
  }>(null);
  const [savingCatalog, setSavingCatalog] = useState(false);

  const saveCatalog = async () => {
    if (!catalogForm || savingCatalog) return;
    setSavingCatalog(true);
    setErr('');
    try {
      let supplierId: number | null = catalogForm.supplierId || null;
      if (catalogForm.newSupplier.trim()) {
        const sup = await apiFetch<{ id: number }>('/api/inventory/suppliers', {
          method: 'POST',
          body: JSON.stringify({ name: catalogForm.newSupplier.trim() })
        });
        supplierId = sup.id;
      }
      const body = {
        nameAr: catalogForm.nameAr.trim(),
        nameEn: catalogForm.nameEn.trim(),
        supplierId,
        adultPrice: Number(catalogForm.adultPrice || 0),
        childPrice: Number(catalogForm.childPrice || 0),
        costPerPerson: Number(catalogForm.costPerPerson || 0),
        commissionPercent: Number(catalogForm.commissionPercent || 0),
        capacity: Number(catalogForm.capacity || 20),
        guideName: catalogForm.guideName.trim()
      };
      if (catalogForm.id) {
        await apiFetch(`/api/tours/${catalogForm.id}`, { method: 'PATCH', body: JSON.stringify(body) });
        setMsg(ar ? 'تم حفظ الرحلة — الأسعار الجديدة تسري على الحجوزات الجديدة فقط، والسابقة بأسعارها المجمدة' : 'Tour saved — new prices apply to new bookings only');
      } else {
        await apiFetch('/api/tours', { method: 'POST', body: JSON.stringify(body) });
        setMsg(ar ? 'تمت إضافة الرحلة إلى الكتالوج' : 'Tour added to the catalog');
      }
      setCatalogForm(null);
      await Promise.all([loadCatalog(), load()]);
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setSavingCatalog(false);
    }
  };

  const toggleCatalogActive = async (t: TourCatalogItem) => {
    const active = t.is_active === true || Number(t.is_active) === 1;
    setErr('');
    try {
      await apiFetch(`/api/tours/${t.id}`, { method: 'PATCH', body: JSON.stringify({ isActive: !active }) });
      setMsg(active
        ? (ar ? `تم إيقاف «${t.name_ar}» — لن تظهر في الحجز الجديد، وحجوزاتها السابقة كما هي` : `Deactivated ${t.name_ar}`)
        : (ar ? `تم تفعيل «${t.name_ar}»` : `Activated ${t.name_ar}`));
      await Promise.all([loadCatalog(), load()]);
    } catch (e) {
      setErr(errMessage(e));
    }
  };

  // ===== Profit report (kept, with its ledger cross-check) =====
  const [report, setReport] = useState<null | {
    byTour: Array<{ key: string; label: string; bookings: number; participants: number; revenue: number; cost: number; profit: number; marginPct: number }>;
    bySupplier: Array<{ key: string; label: string; bookings: number; revenue: number; cost: number; settled: number; profit: number }>;
    totals: { revenue: number; cost: number; profit: number; marginPct: number; bookings: number; participants: number };
    glCheck: { revenueJournal: number; revenueBookings: number; revenueDiff: number; settledJournal: number; settledAllocations: number; settledDiff: number };
  }>(null);
  useEffect(() => {
    if (tab !== 'report' || !canProfit) return;
    apiFetch<typeof report>(`/api/tours/profit-report?from=${period.from}&to=${period.to}`)
      .then((r) => setReport(r))
      .catch((e) => setErr(errMessage(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, canProfit, period.from, period.to]);

  const kpiCards: Array<{ label: string; value: string; sub?: string; cls: string; icon: React.ReactNode }> = k ? [
    { label: ar ? 'رحلات اليوم' : 'Today', value: String(k.todayBookings), sub: ar ? `${k.todayPax} مشارك` : `${k.todayPax} pax`, cls: 'text-slate-900 dark:text-white', icon: <CalendarClock className="w-4 h-4 text-amber-500" /> },
    { label: ar ? 'قادمة (٧ أيام)' : 'Next 7 days', value: String(k.upcoming7Bookings), sub: ar ? `${k.upcoming7Pax} مشارك` : `${k.upcoming7Pax} pax`, cls: 'text-slate-900 dark:text-white', icon: <Users className="w-4 h-4 text-sky-500" /> },
    { label: ar ? 'مبيعات الفترة' : 'Period sales', value: fmtMoney(k.periodRevenue, cur), sub: ar ? `${k.periodBookings} حجز` : `${k.periodBookings} bookings`, cls: 'text-slate-900 dark:text-white', icon: <TrendingUp className="w-4 h-4 text-emerald-500" /> },
    { label: ar ? 'محصّل مباشر' : 'Collected direct', value: fmtMoney(k.periodDirectCollected, cur), sub: ar ? 'نقدي + رصيد ضيف معتمد' : 'cash + approved credit', cls: 'text-emerald-600', icon: <Wallet className="w-4 h-4 text-emerald-500" /> },
    { label: ar ? 'على فواتير النزلاء' : 'On folios', value: fmtMoney(k.periodOnFolio, cur), sub: ar ? 'يُحصَّل مع فاتورة النزيل' : 'collected with the folio', cls: 'text-sky-600', icon: <Landmark className="w-4 h-4 text-sky-500" /> },
    ...(k.periodGuestDue > 0 ? [{ label: ar ? 'متبقي على النزلاء' : 'Guest due', value: fmtMoney(k.periodGuestDue, cur), sub: ar ? 'من رحلات مرحّلة لم تُحصَّل بالكامل' : 'open migrated dues', cls: 'text-red-600', icon: <Wallet className="w-4 h-4 text-red-500" /> }] : []),
    ...(k.openDue !== null ? [{ label: ar ? 'مستحق شركات التنفيذ' : 'Due to companies', value: fmtMoney(k.openDue, cur), sub: ar ? `${k.openDueBookings} حجز غير مسدَّد بالكامل` : `${k.openDueBookings} open`, cls: k.openDue > 0 ? 'text-red-600' : 'text-emerald-600', icon: <AlertTriangle className="w-4 h-4 text-red-500" /> }] : []),
    ...(k.periodProfit !== null ? [{ label: ar ? 'ربح الفترة' : 'Period profit', value: fmtMoney(k.periodProfit, cur), sub: ar ? `هامش ${k.periodMarginPct}% — عمولة ${fmtMoney(k.periodCommission || 0, cur)}` : `margin ${k.periodMarginPct}%`, cls: 'text-emerald-700', icon: <TrendingUp className="w-4 h-4 text-emerald-600" /> }] : [])
  ] : [];

  const collectedLabel = (r: TourRow): string => {
    if (r.collectedNote === 'DIRECT') {
      return r.payCurrency && r.payCurrency !== cur && r.payOriginalAmount
        ? (ar ? `دُفع ${fmtMoney(r.payOriginalAmount, r.payCurrency)} بسعر ${r.payExchangeRate}` : `Paid ${fmtMoney(r.payOriginalAmount, r.payCurrency)} @ ${r.payExchangeRate}`)
        : (ar ? 'نقدي — خزنة الرحلات' : 'Cash — tours safe');
    }
    if (r.collectedNote === 'MIGRATED') return r.guestDue > 0
      ? (ar ? `مرحّلة من كيلاني 1 — متبقي على النزيل ${fmtMoney(r.guestDue, cur)}` : `Migrated — guest due ${fmtMoney(r.guestDue, cur)}`)
      : (ar ? 'مرحّلة من كيلاني 1 — محصّلة بالكامل' : 'Migrated — fully collected');
    if (r.collectedNote === 'CREDIT_APPROVED') return ar ? 'من رصيد الضيف (معتمد)' : 'Guest credit (approved)';
    if (r.collectedNote === 'CREDIT_PENDING') return ar ? 'رصيد ضيف — بانتظار الاعتماد' : 'Guest credit — pending';
    return r.folio
      ? (ar ? `على الفاتورة: مدفوع ${fmtMoney(r.folio.collected, r.folio.currency)} من ${fmtMoney(r.folio.total, r.folio.currency)}` : `On folio: ${fmtMoney(r.folio.collected, r.folio.currency)} of ${fmtMoney(r.folio.total, r.folio.currency)}`)
      : (ar ? 'على فاتورة النزيل' : 'On guest folio');
  };

  return (
    <div className="h-full flex flex-col gap-3 overflow-x-hidden overflow-y-auto lg:overflow-hidden">
      <div className="flex items-center gap-2 flex-wrap">
        <Compass className="w-5 h-5 text-amber-500" />
        <h2 className="text-lg font-extrabold">{ar ? 'الرحلات' : 'Tours'}</h2>
        <div className="ms-auto flex gap-1.5">
          {canManage && (
            <button onClick={() => setTab(tab === 'catalog' ? 'bookings' : 'catalog')} className={chipCls(tab === 'catalog')}>
              {ar ? 'كتالوج الرحلات' : 'Catalog'}
            </button>
          )}
          {canProfit && (
            <button onClick={() => setTab(tab === 'report' ? 'bookings' : 'report')} className={chipCls(tab === 'report')}>
              {ar ? 'تقرير الأرباح' : 'Profit report'}
            </button>
          )}
          {canOperate && (
            <button onClick={openCreate} className="px-4 py-2 rounded-full bg-amber-500 text-slate-950 font-extrabold text-xs flex items-center gap-1">
              <Plus className="w-4 h-4" /> {ar ? 'حجز رحلة' : 'Book tour'}
            </button>
          )}
        </div>
      </div>
      {msg && <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-900/20 text-emerald-800 dark:text-emerald-200 text-xs font-semibold">{msg}</div>}
      {err && <div className="p-2.5 rounded-lg bg-red-50 dark:bg-red-900/20 text-red-800 dark:text-red-200 text-xs font-semibold">{err}</div>}

      {/* Numbers first */}
      <div className="flex gap-1.5 overflow-x-auto pb-0.5 items-center">
        {([
          ['month', ar ? 'الشهر الحالي' : 'This month'],
          ['today', ar ? 'اليوم' : 'Today'],
          ['d30', ar ? 'آخر ٣٠ يوم' : 'Last 30 days'],
          ['all', ar ? 'الكل' : 'All'],
          ['custom', ar ? 'فترة…' : 'Custom…']
        ] as const).map(([key, label]) => (
          <button key={key} onClick={() => setPeriodKey(key)} className={chipCls(periodKey === key)}>{label}</button>
        ))}
        {periodKey === 'custom' && (
          <>
            <input type="date" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs font-bold" />
            <input type="date" value={customTo} onChange={(e) => setCustomTo(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs font-bold" />
          </>
        )}
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-7 gap-2">
        {kpiCards.map((c) => (
          <div key={c.label} className="bg-white dark:bg-slate-900 rounded-xl border p-2.5">
            <div className="flex items-center gap-1 text-[11px] text-slate-500 font-bold">{c.icon}{c.label}</div>
            <div className={`font-extrabold text-base leading-tight ${c.cls}`}>{c.value}</div>
            {c.sub && <div className="text-[11px] text-slate-500">{c.sub}</div>}
          </div>
        ))}
        {!overview && <div className="text-xs text-slate-500 p-2">{ar ? 'جاري تحميل أرقام الرحلات…' : 'Loading tour figures…'}</div>}
      </div>

      {/* Alerts: overdue company dues + the next departures */}
      {k && k.overdueDue !== null && k.overdueDue > 0 && (
        <button
          onClick={() => { setTab('bookings'); setSettleFilter('overdue'); }}
          className="text-start p-2.5 rounded-xl bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 text-red-800 dark:text-red-200 text-xs font-bold flex items-center gap-2"
        >
          <AlertTriangle className="w-4 h-4 shrink-0" />
          {ar
            ? `تنبيه: مستحق شركات تنفيذ متأخر ${fmtMoney(k.overdueDue, cur)} على ${k.overdueBookings} رحلة مضت ولم تُسدَّد — اضغط لعرضها والسداد من نفس الصف`
            : `Overdue company dues ${fmtMoney(k.overdueDue, cur)} on ${k.overdueBookings} past tours — tap to view and settle`}
        </button>
      )}
      {overview && overview.nextTours.length > 0 && (
        <div className="flex gap-1.5 overflow-x-auto pb-0.5">
          <span className="text-[11px] font-extrabold text-slate-500 self-center whitespace-nowrap">{ar ? 'أقرب رحلات:' : 'Next:'}</span>
          {overview.nextTours.map((n) => (
            <span key={n.id} className="px-2.5 py-1.5 rounded-full bg-sky-50 dark:bg-sky-900/20 border border-sky-200 dark:border-sky-800 text-[11px] font-bold whitespace-nowrap">
              {n.tourDate === today ? (ar ? 'اليوم' : 'Today') : n.tourDate} — {n.tourNameAr} • {n.customerName} • {n.pax} {ar ? 'مشارك' : 'pax'} • {fmtMoney(n.totalAmount, cur)}
            </span>
          ))}
        </div>
      )}

      {tab === 'bookings' && (
        <>
          <div className="flex gap-1.5 overflow-x-auto pb-0.5 items-center">
            <div className="relative shrink-0">
              <Search className="w-3.5 h-3.5 absolute top-1/2 -translate-y-1/2 start-2 text-slate-400" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={ar ? 'بحث: اسم، رحلة، شركة، رقم…' : 'Search…'}
                className="ps-7 pe-2 py-1.5 rounded-full border bg-white dark:bg-slate-800 text-xs font-bold w-44"
              />
            </div>
            {([
              ['all', ar ? 'كل التواريخ' : 'All dates'],
              ['today', ar ? 'اليوم' : 'Today'],
              ['upcoming', ar ? 'قادمة' : 'Upcoming'],
              ['past', ar ? 'سابقة' : 'Past']
            ] as const).map(([key, label]) => (
              <button key={key} onClick={() => setDateFilter(key)} className={chipCls(dateFilter === key)}>{label}</button>
            ))}
            <span className="w-px h-5 bg-slate-200 dark:bg-slate-700 shrink-0" />
            {([
              ['all', ar ? 'كل التحصيل' : 'All billing'],
              ['DIRECT_PAYMENT', ar ? 'مباشر' : 'Direct'],
              ['ROOM_CHARGE', ar ? 'على الفوليو' : 'Folio'],
              ['GUEST_CREDIT', ar ? 'رصيد ضيف' : 'Credit']
            ] as const).map(([key, label]) => (
              <button key={key} onClick={() => setBillingFilter(key)} className={chipCls(billingFilter === key)}>{label}</button>
            ))}
            {canProfit && (
              <>
                <span className="w-px h-5 bg-slate-200 dark:bg-slate-700 shrink-0" />
                {([
                  ['all', ar ? 'كل السداد' : 'All settlement'],
                  ['open', ar ? 'غير مسدَّد' : 'Open due'],
                  ['overdue', ar ? 'متأخر' : 'Overdue'],
                  ['partial', ar ? 'جزئي' : 'Partial'],
                  ['settled', ar ? 'مسدَّد' : 'Settled']
                ] as const).map(([key, label]) => (
                  <button key={key} onClick={() => setSettleFilter(key)} className={chipCls(settleFilter === key)}>{label}</button>
                ))}
              </>
            )}
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto space-y-2 pe-0.5">
            {paginate(rows, pager.page, perPage).map((r) => (
              <div key={r.id} className="bg-white dark:bg-slate-900 rounded-xl border p-3 text-xs">
                <div className="flex items-start gap-2 flex-wrap">
                  <div className="min-w-0">
                    <div className="font-extrabold text-sm">
                      {r.tourNameAr}
                      <span className={`ms-2 px-2 py-0.5 rounded-full text-[10px] font-bold ${r.tourDate === today ? 'bg-amber-100 text-amber-800' : r.tourDate > today ? 'bg-sky-100 text-sky-800' : 'bg-slate-100 text-slate-600'}`}>
                        {r.tourDate === today ? (ar ? 'اليوم' : 'Today') : r.tourDate}
                      </span>
                      {r.settlementStatus && (
                        <span className={`ms-1 px-2 py-0.5 rounded-full text-[10px] font-bold ${r.settlementStatus === 'SETTLED' ? 'bg-emerald-100 text-emerald-700' : r.settlementStatus === 'PARTIAL' ? 'bg-amber-100 text-amber-700' : r.settlementStatus === 'NO_DUE' ? 'bg-slate-100 text-slate-600' : 'bg-red-100 text-red-700'}`}>
                          {ar ? SETTLE_AR[r.settlementStatus] : r.settlementStatus}
                        </span>
                      )}
                    </div>
                    <div className="text-slate-500 font-semibold">
                      <span className="font-mono">{r.tourBookingNumber}</span> • {r.customerName}
                      {r.bookingNumber ? ` • ${r.bookingNumber}` : ''}{r.sourceLabel ? '' : ` • ${r.adults} ${ar ? 'بالغ' : 'A'} + ${r.children} ${ar ? 'طفل' : 'C'}`}
                      {' • '}{r.supplierName}
                      {r.sourceLabel && <span className="ms-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-sky-100 text-sky-700">{r.sourceLabel}{r.sourceRoomNumber ? ` • ${ar ? 'غرفة' : 'Room'} ${r.sourceRoomNumber}` : ''}{r.sourceEmployeeName ? ` • ${r.sourceEmployeeName}` : ''}</span>}
                    </div>
                  </div>
                  <div className="ms-auto text-end">
                    <div className="font-extrabold text-sm">{fmtMoney(r.totalAmount, cur)}</div>
                    <div className="text-slate-500">{ar ? 'الإجمالي' : 'Total'}</div>
                  </div>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-2">
                  <div>
                    <div className="text-slate-500">{ar ? 'المحصّل' : 'Collected'}</div>
                    <div className="font-extrabold text-emerald-600">{fmtMoney(r.collected, cur)}</div>
                    <div className="text-[11px] text-slate-500">{collectedLabel(r)}</div>
                  </div>
                  {r.due !== null && (
                    <div>
                      <div className="text-slate-500">{ar ? 'مستحق الشركة' : 'Company due'}</div>
                      <div className={`font-extrabold ${r.due > 0 ? 'text-red-600' : 'text-emerald-600'}`}>{fmtMoney(r.due, cur)}</div>
                      <div className="text-[11px] text-slate-500">{ar ? `مسدَّد ${fmtMoney(r.settled || 0, cur)} من ${fmtMoney(r.totalCost || 0, cur)}` : `settled ${fmtMoney(r.settled || 0, cur)}`}</div>
                    </div>
                  )}
                  {r.totalCost !== null && (
                    <div>
                      <div className="text-slate-500">{ar ? 'الربح' : 'Profit'}</div>
                      <div className="font-extrabold text-emerald-700">{fmtMoney(Math.round((r.totalAmount - r.totalCost) * 100) / 100, cur)}</div>
                      <div className="text-[11px] text-slate-500">{ar ? `عمولة ${fmtMoney(r.commissionAmount || 0, cur)}` : `commission ${fmtMoney(r.commissionAmount || 0, cur)}`}</div>
                    </div>
                  )}
                  <div className="flex items-end justify-end">
                    {r.sourceLabel && r.guestDue > 0 && (
                      <button onClick={() => openCollect(r)} className="px-4 py-2 rounded-lg bg-emerald-600 text-white font-extrabold me-1.5">
                        {ar ? `تحصيل المتبقي ${fmtMoney(r.guestDue, cur)}` : 'Collect due'}
                      </button>
                    )}
                    {canSettle && r.due !== null && r.due > 0 && r.supplierId !== null && (
                      <button onClick={() => openSettle(r)} className="px-4 py-2 rounded-lg bg-amber-500 text-slate-950 font-extrabold">
                        {ar ? 'سداد الشركة' : 'Settle'}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ))}
            {rows.length === 0 && (
              <div className="bg-white dark:bg-slate-900 rounded-xl border p-6 text-center text-xs text-slate-500 font-bold">
                {ar ? 'لا توجد حجوزات رحلات مطابقة للفلاتر — جرّب «كل التواريخ» أو امسح البحث' : 'No tour bookings match the filters'}
              </div>
            )}
          </div>
          <Pagination page={pager.page} totalPages={pager.totalPages} onPage={pager.setPage} total={rows.length} perPage={perPage} lang={lang} />

          {canProfit && settlements.length > 0 && (
            <div className="bg-white dark:bg-slate-900 rounded-xl border p-2.5 text-xs">
              <div className="font-extrabold mb-1.5">{ar ? 'آخر سدادات شركات التنفيذ' : 'Recent company settlements'}</div>
              <div className="space-y-1">
                {settlements.slice(0, 5).map((s) => (
                  <div key={s.id} className="flex flex-wrap gap-x-3 gap-y-0.5 border-t border-slate-100 dark:border-slate-800 pt-1">
                    <span className="font-mono font-bold">{s.settlementNumber}</span>
                    <span>{s.settlementDate}</span>
                    <span className="font-bold">{s.supplierName}</span>
                    <span className="font-extrabold">{fmtMoney(s.amount, cur)}</span>
                    <span className="text-slate-500">{s.containerName || ''}</span>
                    <span className="text-slate-500">{s.allocations.map((a) => `${a.tourBookingNumber} (${fmtMoney(a.amount, cur)})`).join('، ')}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      {tab === 'catalog' && canManage && (
        <div className="flex-1 min-h-0 overflow-y-auto space-y-2">
          <button
            onClick={() => setCatalogForm({ id: 0, nameAr: '', nameEn: '', supplierId: 0, newSupplier: '', adultPrice: '', childPrice: '', costPerPerson: '', commissionPercent: '', capacity: '20', guideName: '' })}
            className="px-4 py-2 rounded-full bg-amber-500 text-slate-950 font-extrabold text-xs flex items-center gap-1"
          >
            <Plus className="w-4 h-4" /> {ar ? 'إضافة رحلة للكتالوج' : 'Add tour'}
          </button>
          <p className="text-[11px] text-slate-500 font-semibold">
            {ar ? 'تعديل السعر أو التكلفة أو الشركة يسري على الحجوزات الجديدة فقط — كل حجز سابق مجمّد بسعره وتكلفته وشركته وقت الحجز. الإيقاف يخفي الرحلة من الحجز الجديد ولا يمس السابق.' : 'Catalog edits apply to new bookings only; past bookings keep their frozen price, cost and company.'}
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-2">
            {catalog.map((t) => {
              const active = t.is_active === true || Number(t.is_active) === 1;
              return (
                <div key={t.id} className={`bg-white dark:bg-slate-900 rounded-xl border p-3 text-xs ${active ? '' : 'opacity-60'}`}>
                  <div className="flex items-start gap-2">
                    <div className="font-extrabold text-sm">{t.name_ar}</div>
                    <span className={`ms-auto px-2 py-0.5 rounded-full text-[10px] font-bold ${active ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-600'}`}>
                      {active ? (ar ? 'مفعّلة' : 'Active') : (ar ? 'موقوفة' : 'Inactive')}
                    </span>
                  </div>
                  <div className="text-slate-500 font-semibold mt-0.5">
                    {t.supplier_name || (ar ? 'بلا شركة تنفيذ' : 'No company')} • {ar ? 'سعة' : 'cap'} {t.capacity}
                    {t.guide_name ? ` • ${t.guide_name}` : ''}
                  </div>
                  <div className="grid grid-cols-2 gap-1 mt-2 font-bold">
                    <span>{ar ? 'بالغ' : 'Adult'}: {fmtMoney(t.adult_price, cur)}</span>
                    <span>{ar ? 'طفل' : 'Child'}: {fmtMoney(t.child_price, cur)}</span>
                    <span>{ar ? 'تكلفة الفرد' : 'Cost/pax'}: {fmtMoney(t.cost_per_person || 0, cur)}</span>
                    <span>{ar ? 'عمولة' : 'Commission'}: {t.commission_percent || 0}%</span>
                  </div>
                  <div className="flex gap-1.5 mt-2.5">
                    <button
                      onClick={() => setCatalogForm({
                        id: t.id, nameAr: t.name_ar, nameEn: t.name_en || '', supplierId: t.supplier_id || 0, newSupplier: '',
                        adultPrice: String(t.adult_price), childPrice: String(t.child_price),
                        costPerPerson: String(t.cost_per_person || 0), commissionPercent: String(t.commission_percent || 0),
                        capacity: String(t.capacity), guideName: t.guide_name || ''
                      })}
                      className="flex-1 py-1.5 rounded-lg border font-extrabold"
                    >
                      {ar ? 'تعديل' : 'Edit'}
                    </button>
                    <button onClick={() => toggleCatalogActive(t)} className={`flex-1 py-1.5 rounded-lg font-extrabold ${active ? 'bg-red-50 text-red-700 border border-red-200' : 'bg-emerald-500 text-white'}`}>
                      {active ? (ar ? 'إيقاف' : 'Deactivate') : (ar ? 'تفعيل' : 'Activate')}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {tab === 'report' && canProfit && report && (
        <div className="flex-1 min-h-0 overflow-y-auto space-y-3 text-xs">
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
            {([
              [ar ? 'إيراد الفترة' : 'Revenue', fmtMoney(report.totals.revenue, cur)],
              [ar ? 'التكاليف' : 'Costs', fmtMoney(report.totals.cost, cur)],
              [ar ? 'الربح' : 'Profit', fmtMoney(report.totals.profit, cur)],
              [ar ? 'هامش الربح' : 'Margin', `${report.totals.marginPct}%`],
              [ar ? 'حجوزات' : 'Bookings', String(report.totals.bookings)],
              [ar ? 'مشاركون' : 'Participants', String(report.totals.participants)]
            ] as const).map(([label, value]) => (
              <div key={label} className="bg-white dark:bg-slate-900 rounded-xl border p-2.5">
                <div className="text-slate-500 font-bold">{label}</div>
                <div className="font-extrabold text-sm">{value}</div>
              </div>
            ))}
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <div className="bg-white dark:bg-slate-900 rounded-xl border p-2.5">
              <div className="font-extrabold mb-1.5">{ar ? 'الربح لكل رحلة' : 'Profit per tour'}</div>
              {report.byTour.map((r) => (
                <div key={r.key} className="flex flex-wrap gap-x-3 border-t border-slate-100 dark:border-slate-800 py-1.5">
                  <span className="font-bold">{r.label}</span>
                  <span className="text-slate-500">{r.bookings} {ar ? 'حجز' : 'bookings'} • {r.participants} {ar ? 'مشارك' : 'pax'}</span>
                  <span className="ms-auto">{ar ? 'إيراد' : 'Rev'} {fmtMoney(r.revenue, cur)}</span>
                  <span>{ar ? 'تكلفة' : 'Cost'} {fmtMoney(r.cost, cur)}</span>
                  <span className="font-extrabold text-emerald-700">{ar ? 'ربح' : 'Profit'} {fmtMoney(r.profit, cur)}</span>
                </div>
              ))}
              {report.byTour.length === 0 && <div className="text-slate-500 font-bold">{ar ? 'لا توجد رحلات في الفترة' : 'No tours in this period'}</div>}
            </div>
            <div className="bg-white dark:bg-slate-900 rounded-xl border p-2.5">
              <div className="font-extrabold mb-1.5">{ar ? 'الربح لكل شركة تنفيذ' : 'Profit per company'}</div>
              {report.bySupplier.map((r) => (
                <div key={r.key} className="flex flex-wrap gap-x-3 border-t border-slate-100 dark:border-slate-800 py-1.5">
                  <span className="font-bold">{r.label}</span>
                  <span className="ms-auto">{ar ? 'إيراد' : 'Rev'} {fmtMoney(r.revenue, cur)}</span>
                  <span>{ar ? 'مسدَّد' : 'Settled'} {fmtMoney(r.settled, cur)}</span>
                  <span className="font-extrabold text-emerald-700">{ar ? 'ربح' : 'Profit'} {fmtMoney(r.profit, cur)}</span>
                </div>
              ))}
              {report.bySupplier.length === 0 && <div className="text-slate-500 font-bold">{ar ? 'لا توجد شركات في الفترة' : 'No companies in this period'}</div>}
            </div>
          </div>
          <div className="bg-white dark:bg-slate-900 rounded-xl border p-2.5">
            <div className="font-extrabold mb-1">{ar ? 'مطابقة الدفتر (نفس مصدر أرقام الرحلات)' : 'Ledger cross-check'}</div>
            <div className="flex flex-wrap gap-x-4 gap-y-1 font-semibold">
              <span>
                {ar ? 'إيراد الدفتر' : 'Ledger revenue'} {fmtMoney(report.glCheck.revenueJournal, cur)} = {ar ? 'إيراد الحجوزات' : 'booking revenue'} {fmtMoney(report.glCheck.revenueBookings, cur)}
                {' — '}{report.glCheck.revenueDiff === 0
                  ? <span className="font-bold text-emerald-600">{ar ? 'متوازن ✓' : 'Balanced ✓'}</span>
                  : <span className="font-bold text-red-600">{ar ? `فرق ${fmtMoney(report.glCheck.revenueDiff, cur)}` : `diff ${fmtMoney(report.glCheck.revenueDiff, cur)}`}</span>}
              </span>
              <span>
                {ar ? 'تكلفة مسددة في الدفتر' : 'Settled cost in ledger'} {fmtMoney(report.glCheck.settledJournal, cur)} = {ar ? 'سدادات مسجلة' : 'settlements'} {fmtMoney(report.glCheck.settledAllocations, cur)}
                {' — '}{report.glCheck.settledDiff === 0
                  ? <span className="font-bold text-emerald-600">{ar ? 'متوازن ✓' : 'Balanced ✓'}</span>
                  : <span className="font-bold text-red-600">{ar ? `فرق ${fmtMoney(report.glCheck.settledDiff, cur)}` : `diff ${fmtMoney(report.glCheck.settledDiff, cur)}`}</span>}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* ===== Create booking ===== */}
      {createOpen && (
        <PopupModal title={ar ? 'حجز رحلة جديد' : 'New tour booking'} onClose={() => setCreateOpen(false)} wide>
          <div>
            <div className="font-extrabold mb-1.5">{ar ? '١) اختر الرحلة:' : '1) Pick the tour:'}</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-44 overflow-y-auto pe-0.5">
              {tours.map((t) => (
                <button key={t.id} type="button" onClick={() => setTourId(t.id)} className={cardCls(selectedTour?.id === t.id)}>
                  <div className="font-extrabold">{t.name_ar}</div>
                  <div className="text-[11px] text-slate-500 font-semibold">
                    {ar ? 'بالغ' : 'Adult'} {fmtMoney(t.adult_price, cur)} • {ar ? 'طفل' : 'Child'} {fmtMoney(t.child_price, cur)}
                    {t.supplier_name ? ` • ${t.supplier_name}` : ''}
                  </div>
                </button>
              ))}
              {tours.length === 0 && <div className="text-red-600 font-bold">{ar ? 'لا توجد رحلات مفعّلة — فعّل رحلة من الكتالوج أولاً' : 'No active tours'}</div>}
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div>
              <div className="font-extrabold mb-1">{ar ? '٢) التاريخ:' : '2) Date:'}</div>
              <div className="flex gap-1 mb-1">
                <button type="button" onClick={() => setTourDate(today)} className={chipCls(tourDate === today)}>{ar ? 'اليوم' : 'Today'}</button>
                <button type="button" onClick={() => setTourDate(addDays(today, 1))} className={chipCls(tourDate === addDays(today, 1))}>{ar ? 'بكرة' : 'Tomorrow'}</button>
              </div>
              <input type="date" value={tourDate} min={today} onChange={(e) => setTourDate(e.target.value)} className={inputCls} />
            </div>
            <div className="sm:col-span-2 grid grid-cols-1 sm:grid-cols-2 gap-2 content-start">
              <Counter label={ar ? 'بالغين' : 'Adults'} value={adults} min={1} onChange={setAdults} />
              <Counter label={ar ? 'أطفال' : 'Children'} value={children} min={0} onChange={setChildren} />
            </div>
          </div>
          <div>
            <div className="font-extrabold mb-1.5">{ar ? '٣) العميل والتحصيل:' : '3) Customer & collection:'}</div>
            <div className="grid grid-cols-2 gap-1.5">
              <button type="button" onClick={() => setCustomerType('direct')} className={cardCls(customerType === 'direct')}>
                {ar ? 'عميل مباشر — يدفع دلوقتي' : 'Walk-in — pays now'}
              </button>
              <button type="button" onClick={() => setCustomerType('resident')} className={cardCls(customerType === 'resident')}>
                {ar ? 'نزيل مقيم — على فاتورته' : 'Resident — on folio'}
              </button>
            </div>
          </div>
          {customerType === 'direct' ? (
            <div className="space-y-2">
              <input value={customerName} onChange={(e) => setCustomerName(e.target.value)} placeholder={ar ? 'اسم العميل (اختياري)' : 'Customer name (optional)'} className={inputCls} />
              <FxCurrencyPicker
                baseCurrency={cur}
                currencies={payCurrencies.length ? payCurrencies : [cur]}
                value={payCurrency}
                onChange={(c) => { setPayCurrency(c); fx.ensureRate(c); setStaleConfirmed(false); setTendered(''); }}
                rateInfo={fx.rates[payCurrency]}
                staleConfirmed={staleConfirmed}
                onStaleConfirmed={setStaleConfirmed}
                ar={ar}
              />
              <div className="flex gap-1.5 items-center">
                <input
                  type="number" min="0" step="0.01" value={tendered} onChange={(e) => setTendered(e.target.value)}
                  placeholder={exactTender !== null ? (ar ? `المستلم ${payCurrency} — المطلوب ${exactTender}` : `Tendered ${payCurrency} — due ${exactTender}`) : (ar ? `المستلم ${payCurrency}` : `Tendered ${payCurrency}`)}
                  className={inputCls}
                />
                {exactTender !== null && (
                  <button type="button" onClick={() => setTendered(String(exactTender))} className="shrink-0 px-3 py-2 rounded-lg border font-extrabold">
                    {ar ? `بالضبط ${exactTender}` : `Exact ${exactTender}`}
                  </button>
                )}
              </div>
              {changePreview > 0 && (
                <div className="text-[11px] font-bold text-sky-700 dark:text-sky-300">
                  {ar ? `الباقي للعميل: ${fmtMoney(changePreview, cur)} (معلومة فقط — لا يُسجَّل تحصيلًا)` : `Change due: ${fmtMoney(changePreview, cur)} (info only)`}
                </div>
              )}
              <div className="font-bold text-emerald-700 dark:text-emerald-300">
                {ar ? 'سداد نقدي — يتحصّل في خزنة الرحلات' : 'Cash — collected into the tours safe'}
              </div>
              {payMethodsError && <div className="text-red-600 font-bold">{ar ? 'تعذّر تحميل طرق الدفع — حدّث الصفحة، ولو استمرت بلّغ المدير.' : 'Could not load payment methods — refresh.'}</div>}
              {payMethods && !containerId && (
                <div className="text-red-600 font-bold">{ar ? `السداد النقدي مش متاح بعملة ${payCurrency} في الرحلات — اختر عملة تانية، أو خلّي المدير يربط حساب نقدي بيها من الإعدادات.` : `Cash cannot collect in ${payCurrency} for tours — pick another currency.`}</div>
              )}
            </div>
          ) : (
            <div className="space-y-2">
              <input value={resSearch} onChange={(e) => setResSearch(e.target.value)} placeholder={ar ? 'ابحث باسم النزيل أو رقم الحجز…' : 'Search resident…'} className={inputCls} />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-40 overflow-y-auto pe-0.5">
                {resBookings
                  .filter((b) => !resSearch.trim() || `${b.full_name_ar} ${b.booking_number}`.toLowerCase().includes(resSearch.trim().toLowerCase()))
                  .slice(0, 20)
                  .map((b) => (
                    <button key={b.id} type="button" onClick={() => setBookingId(b.id)} className={cardCls(bookingId === b.id)}>
                      <div className="font-extrabold">{b.full_name_ar}</div>
                      <div className="text-[11px] text-slate-500 font-semibold">
                        {b.booking_number}
                        {b.financials?.guestCredit ? ` • ${ar ? 'رصيد ضيف متاح' : 'credit'} ${fmtMoney(b.financials.guestCredit.available, b.financials.guestCredit.currency)}` : ''}
                      </div>
                    </button>
                  ))}
                {resBookings.length === 0 && <div className="text-slate-500 font-bold">{ar ? 'لا يوجد نزلاء مقيمون حاليًا' : 'No residents in house'}</div>}
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <button type="button" onClick={() => setBillingMode('ROOM_CHARGE')} className={cardCls(billingMode === 'ROOM_CHARGE')}>
                  {ar ? 'على فاتورة النزيل' : 'On guest folio'}
                </button>
                <button type="button" onClick={() => setBillingMode('GUEST_CREDIT')} className={cardCls(billingMode === 'GUEST_CREDIT')}>
                  {ar ? `من رصيد الضيف${selectedBooking?.financials?.guestCredit ? ` (متاح ${fmtMoney(selectedBooking.financials.guestCredit.available, selectedBooking.financials.guestCredit.currency)})` : ''}` : 'From guest credit'}
                </button>
              </div>
              {billingMode === 'GUEST_CREDIT' && (
                <div className="text-[11px] font-bold text-amber-700 dark:text-amber-300">
                  {ar ? 'يُحجز من رصيده فورًا، والاعتماد النهائي بانتظار المدير.' : 'Reserved from credit at once; final approval is the manager\u2019s.'}
                </div>
              )}
            </div>
          )}
          <div className="bg-slate-50 dark:bg-slate-800 rounded-xl border p-2.5 font-bold flex flex-wrap gap-x-4 gap-y-1">
            <span>{ar ? 'الإجمالي:' : 'Total:'} <span className="font-extrabold text-sm">{fmtMoney(total, cur)}</span></span>
            {costTotal !== null && (
              <>
                <span>{ar ? 'مستحق الشركة:' : 'Company due:'} <span className="font-extrabold text-red-600">{fmtMoney(costTotal, cur)}</span></span>
                <span>{ar ? 'الربح:' : 'Profit:'} <span className="font-extrabold text-emerald-700">{fmtMoney(Math.round((total - costTotal) * 100) / 100, cur)}</span></span>
              </>
            )}
            {customerType === 'direct' && payCurrency !== cur && rate && (
              <span className="text-blue-700 dark:text-blue-300">{ar ? `يعادل ${exactTender} ${payCurrency} بسعر ${rate}` : `= ${exactTender} ${payCurrency} @ ${rate}`}</span>
            )}
          </div>
          {err && <div className="p-2 rounded-lg bg-red-50 dark:bg-red-900/20 text-red-800 dark:text-red-200 font-semibold">{err}</div>}
          {createBlock() && <div className="text-[11px] font-bold text-amber-700 dark:text-amber-300">{createBlock()}</div>}
          <div className="flex gap-2">
            <button onClick={submitCreate} disabled={creating || Boolean(createBlock())} className="flex-1 py-2.5 rounded-lg bg-amber-500 text-slate-950 font-extrabold disabled:opacity-40">
              {creating ? (ar ? 'جاري الحجز…' : 'Booking…') : (ar ? `تأكيد الحجز — ${fmtMoney(total, cur)}` : `Confirm — ${fmtMoney(total, cur)}`)}
            </button>
            <button type="button" onClick={() => setCreateOpen(false)} className="px-4 py-2.5 rounded-lg border font-bold">{ar ? 'تراجع' : 'Back'}</button>
          </div>
        </PopupModal>
      )}

      {/* ===== Settle company ===== */}
      {settleRow && (
        <PopupModal title={ar ? `سداد شركة — ${settleRow.supplierName}` : `Settle — ${settleRow.supplierName}`} onClose={() => setSettleRow(null)}>
          <p className="text-slate-500 font-semibold">
            {ar
              ? `حجز ${settleRow.tourBookingNumber} — ${settleRow.tourNameAr}: المستحق ${fmtMoney(settleRow.due || 0, cur)} (التكلفة ${fmtMoney(settleRow.totalCost || 0, cur)} — مسدَّد ${fmtMoney(settleRow.settled || 0, cur)}). السداد يخرج من خزنة الرحلات بقيد متوازن ويُوزَّع على هذا الحجز أولًا ثم أقدم حجوزات الشركة.`
              : `Booking ${settleRow.tourBookingNumber}: due ${fmtMoney(settleRow.due || 0, cur)}. Paid from the tours safe with a balanced journal.`}
          </p>
          <div className="flex gap-1.5">
            <button type="button" onClick={() => setSettleAmount(String(settleRow.due || ''))} className={chipCls(Number(settleAmount) === (settleRow.due || 0))}>
              {ar ? `كامل ${fmtMoney(settleRow.due || 0, cur)}` : `Full ${fmtMoney(settleRow.due || 0, cur)}`}
            </button>
            <button type="button" onClick={() => setSettleAmount(String(Math.round(((settleRow.due || 0) / 2) * 100) / 100))} className={chipCls(false)}>
              {ar ? 'النصف' : 'Half'}
            </button>
          </div>
          <label className="block">
            <span className="font-extrabold">{ar ? 'المبلغ' : 'Amount'}</span>
            <input type="number" min="0.01" step="0.01" value={settleAmount} onChange={(e) => setSettleAmount(e.target.value)} className={`${inputCls} mt-1`} />
          </label>
          <div>
            <div className="font-extrabold mb-1">{ar ? 'طريقة الدفع:' : 'Payment method:'}</div>
            <MethodButtons
              value={{ key: settleMethodKey as MethodChoice['key'], method: (METHOD_OPTIONS.find((o) => o.key === settleMethodKey)?.method || 'CASH') as MethodChoice['method'], containerKind: null }}
              onPick={(c) => { setSettleMethodKey(c.key || 'CASH'); setSettleChosenAccount(null); }}
              ar={ar}
              options={payMethods ? settleMethodOptions : ['CASH']} currency={cur}
            />
            <AccountChoice methodKey={settleMethodKey} accounts={accountsFor(payMethods, settleMethodKey, cur)}
              value={settleContainer} onChange={setSettleChosenAccount} ar={ar} className="mt-2" />
            {payMethods && !settleContainer && (
              <div className="text-red-600 font-bold mt-1">{ar ? `طريقة الدفع دي مش متاحة بعملة ${cur} في الرحلات — اختر طريقة تانية.` : `This method cannot pay in ${cur} for tours.`}</div>
            )}
          </div>
          <div className="grid grid-cols-2 gap-2">
            <label className="block">
              <span className="font-extrabold">{ar ? 'التاريخ' : 'Date'}</span>
              <input type="date" value={settleDate} onChange={(e) => setSettleDate(e.target.value)} className={`${inputCls} mt-1`} />
            </label>
            <label className="block">
              <span className="font-extrabold">{ar ? 'ملاحظة (اختياري)' : 'Note (optional)'}</span>
              <input value={settleNote} onChange={(e) => setSettleNote(e.target.value)} className={`${inputCls} mt-1`} />
            </label>
          </div>
          {err && <div className="p-2 rounded-lg bg-red-50 dark:bg-red-900/20 text-red-800 dark:text-red-200 font-semibold">{err}</div>}
          <div className="flex gap-2">
            <button onClick={submitSettle} disabled={settling || !(Number(settleAmount) > 0) || !settleContainer} className="flex-1 py-2.5 rounded-lg bg-amber-500 text-slate-950 font-extrabold disabled:opacity-40">
              {settling ? (ar ? 'جاري السداد…' : 'Settling…') : (ar ? 'تأكيد السداد' : 'Confirm settlement')}
            </button>
            <button type="button" onClick={() => setSettleRow(null)} className="px-4 py-2.5 rounded-lg border font-bold">{ar ? 'تراجع' : 'Back'}</button>
          </div>
        </PopupModal>
      )}

      {/* ===== Collect migrated guest due ===== */}
      {collectRow && (
        <PopupModal title={ar ? 'تحصيل متبقي رحلة مرحّلة من كيلاني 1' : 'Collect migrated due'} onClose={() => setCollectRow(null)}>
          <p className="text-slate-500 font-semibold">
            {ar
              ? `حجز ${collectRow.tourBookingNumber} — ${collectRow.tourNameAr}: المتبقي على النزيل ${fmtMoney(collectRow.guestDue, cur)}. التحصيل يدخل خزنة الرحلات بقيد متوازن مرة واحدة.`
              : `Guest due ${fmtMoney(collectRow.guestDue, cur)}.`}
          </p>
          <label className="block">
            <span className="font-extrabold">{ar ? 'المبلغ' : 'Amount'}</span>
            <input type="number" min="0.01" step="0.01" value={collectAmount} onChange={(e) => setCollectAmount(e.target.value)} className={`${inputCls} mt-1`} />
          </label>
          <div>
            <div className="font-extrabold mb-1">{ar ? 'طريقة الدفع:' : 'Payment method:'}</div>
            <MethodButtons
              value={{ key: collectMethodKey as MethodChoice['key'], method: (METHOD_OPTIONS.find((o) => o.key === collectMethodKey)?.method || 'CASH') as MethodChoice['method'], containerKind: null }}
              onPick={(c) => { setCollectMethodKey(c.key || 'CASH'); setCollectChosenAccount(null); }}
              ar={ar}
              options={payMethods ? settleMethodOptions : ['CASH']} currency={cur}
            />
            <AccountChoice methodKey={collectMethodKey} accounts={accountsFor(payMethods, collectMethodKey, cur)}
              value={collectContainer} onChange={setCollectChosenAccount} ar={ar} className="mt-2" />
            {payMethods && !collectContainer && (
              <div className="text-red-600 font-bold mt-1">{ar ? `طريقة الدفع دي مش متاحة بعملة ${cur} في الرحلات — اختر طريقة تانية.` : `This method cannot collect in ${cur} for tours.`}</div>
            )}
          </div>
          {err && <div className="p-2 rounded-lg bg-red-50 dark:bg-red-900/20 text-red-800 dark:text-red-200 font-semibold">{err}</div>}
          <div className="flex gap-2">
            <button onClick={submitCollect} disabled={collecting || !(Number(collectAmount) > 0) || !collectContainer} className="flex-1 py-2.5 rounded-lg bg-emerald-600 text-white font-extrabold disabled:opacity-40">
              {collecting ? (ar ? 'جاري التحصيل…' : 'Collecting…') : (ar ? 'تأكيد التحصيل' : 'Confirm collection')}
            </button>
            <button type="button" onClick={() => setCollectRow(null)} className="px-4 py-2.5 rounded-lg border font-bold">{ar ? 'تراجع' : 'Back'}</button>
          </div>
        </PopupModal>
      )}

      {/* ===== Catalog form ===== */}
      {catalogForm && (
        <PopupModal title={catalogForm.id ? (ar ? 'تعديل رحلة في الكتالوج' : 'Edit tour') : (ar ? 'رحلة جديدة في الكتالوج' : 'New tour')} onClose={() => setCatalogForm(null)} wide>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <label className="block">
              <span className="font-extrabold">{ar ? 'اسم الرحلة بالعربي *' : 'Name (Arabic) *'}</span>
              <input value={catalogForm.nameAr} onChange={(e) => setCatalogForm({ ...catalogForm, nameAr: e.target.value })} className={`${inputCls} mt-1`} />
            </label>
            <label className="block">
              <span className="font-extrabold">{ar ? 'الاسم بالإنجليزي (اختياري)' : 'Name (English, optional)'}</span>
              <input value={catalogForm.nameEn} onChange={(e) => setCatalogForm({ ...catalogForm, nameEn: e.target.value })} className={`${inputCls} mt-1`} />
            </label>
            <label className="block">
              <span className="font-extrabold">{ar ? `سعر البالغ (${cur})` : `Adult price (${cur})`}</span>
              <input type="number" min="0" step="0.01" value={catalogForm.adultPrice} onChange={(e) => setCatalogForm({ ...catalogForm, adultPrice: e.target.value })} className={`${inputCls} mt-1`} />
            </label>
            <label className="block">
              <span className="font-extrabold">{ar ? `سعر الطفل (${cur})` : `Child price (${cur})`}</span>
              <input type="number" min="0" step="0.01" value={catalogForm.childPrice} onChange={(e) => setCatalogForm({ ...catalogForm, childPrice: e.target.value })} className={`${inputCls} mt-1`} />
            </label>
            <label className="block">
              <span className="font-extrabold">{ar ? `تكلفة الفرد لشركة التنفيذ (${cur})` : `Cost per person (${cur})`}</span>
              <input type="number" min="0" step="0.01" value={catalogForm.costPerPerson} onChange={(e) => setCatalogForm({ ...catalogForm, costPerPerson: e.target.value })} className={`${inputCls} mt-1`} />
            </label>
            <label className="block">
              <span className="font-extrabold">{ar ? 'نسبة العمولة %' : 'Commission %'}</span>
              <input type="number" min="0" max="100" step="0.01" value={catalogForm.commissionPercent} onChange={(e) => setCatalogForm({ ...catalogForm, commissionPercent: e.target.value })} className={`${inputCls} mt-1`} />
            </label>
            <label className="block">
              <span className="font-extrabold">{ar ? 'السعة (مشارك/يوم)' : 'Capacity/day'}</span>
              <input type="number" min="1" max="500" value={catalogForm.capacity} onChange={(e) => setCatalogForm({ ...catalogForm, capacity: e.target.value })} className={`${inputCls} mt-1`} />
            </label>
            <label className="block">
              <span className="font-extrabold">{ar ? 'المرشد (اختياري)' : 'Guide (optional)'}</span>
              <input value={catalogForm.guideName} onChange={(e) => setCatalogForm({ ...catalogForm, guideName: e.target.value })} className={`${inputCls} mt-1`} />
            </label>
          </div>
          <div>
            <div className="font-extrabold mb-1">{ar ? 'شركة التنفيذ:' : 'Operating company:'}</div>
            <div className="flex flex-wrap gap-1.5">
              <button type="button" onClick={() => setCatalogForm({ ...catalogForm, supplierId: 0, newSupplier: '' })} className={chipCls(catalogForm.supplierId === 0 && !catalogForm.newSupplier)}>
                {ar ? 'بلا شركة' : 'None'}
              </button>
              {(overview?.suppliers || []).map((s) => (
                <button key={s.id} type="button" onClick={() => setCatalogForm({ ...catalogForm, supplierId: s.id, newSupplier: '' })} className={chipCls(catalogForm.supplierId === s.id && !catalogForm.newSupplier)}>
                  {s.name}{s.openDue !== null && s.openDue > 0 ? ` — ${ar ? 'مستحق' : 'due'} ${fmtMoney(s.openDue, cur)}` : ''}
                </button>
              ))}
            </div>
            <input
              value={catalogForm.newSupplier}
              onChange={(e) => setCatalogForm({ ...catalogForm, newSupplier: e.target.value })}
              placeholder={ar ? 'أو اكتب اسم شركة تنفيذ جديدة…' : 'Or a new company name…'}
              className={`${inputCls} mt-1.5`}
            />
          </div>
          <p className="text-[11px] text-slate-500 font-semibold">
            {ar ? 'الأسعار والتكلفة والشركة تُجمَّد على كل حجز وقت إنشائه — تعديل الكتالوج لا يغيّر أي حجز سابق.' : 'Price, cost and company freeze on each booking; catalog edits never change past bookings.'}
          </p>
          {err && <div className="p-2 rounded-lg bg-red-50 dark:bg-red-900/20 text-red-800 dark:text-red-200 font-semibold">{err}</div>}
          <div className="flex gap-2">
            <button onClick={saveCatalog} disabled={savingCatalog || !catalogForm.nameAr.trim()} className="flex-1 py-2.5 rounded-lg bg-amber-500 text-slate-950 font-extrabold disabled:opacity-40">
              {savingCatalog ? (ar ? 'جاري الحفظ…' : 'Saving…') : (ar ? 'حفظ الرحلة' : 'Save tour')}
            </button>
            <button type="button" onClick={() => setCatalogForm(null)} className="px-4 py-2.5 rounded-lg border font-bold">{ar ? 'تراجع' : 'Back'}</button>
          </div>
        </PopupModal>
      )}
    </div>
  );
};
