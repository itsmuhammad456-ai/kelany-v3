import React, { useEffect, useState } from 'react';
import { UtensilsCrossed, Shirt, Compass, ShoppingCart, Search, Archive, X, Plus, Check, Clock, Receipt, RotateCcw, Trash2 } from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';
import { policyFromSettings, SENSITIVE_BUTTONS_OFF, showSensitiveButton, type SensitiveButtonPolicy } from '../lib/sensitiveButtons';
import { containerLabel, containersForCurrency, fetchContainers, type ContainerOption } from '../lib/containers';
import { Pagination, paginate, usePagination, useViewportPerPage } from '../components/Pagination';
import { errMessage } from '../lib/errors';
import { cairoToday } from '../lib/dates';
import { FxCurrencyPicker, usePosFx } from '../components/payments/FxCurrencyPicker';

// Popup modal (the house style: management screens use popups, not inline forms).
const PopupModal: React.FC<{ title: string; onClose: () => void; children: React.ReactNode }> = ({ title, onClose, children }) => (
  <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
    <div
      className="w-full max-w-lg bg-white dark:bg-slate-900 rounded-2xl border shadow-2xl p-4 space-y-3 text-xs max-h-[90dvh] overflow-y-auto"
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

// ===== RESTAURANT & BUFFET (F&B) =====
// Room cards: one card per occupied room/guest (booking). Tap a room, tap
// menu items to add them, see live totals, post the order to the guest
// folio (ROOM_CHARGE — same posting + journal rules as before). When the
// guest has paid, the cashier closes the card and it moves to the archive
// tab — never deleted. Walk-in orders are paid at the till, so they go
// straight to the archive and never open a card.
type PosLine = { menu_item_id: number; quantity: number; unit_price: number; line_total: number; name_ar: string; name_en: string };
type PosOrder = {
  id: number; order_number: string; order_type: string; subtotal: number; discount_amount: number;
  tax_amount: number; total_amount: number; payment_status: string; is_archived: number;
  archived_at: string | null; created_at: string; lines: PosLine[];
};
type PosCard = {
  bookingId: number; bookingNumber: string; guestNameAr: string; rooms: string[]; inHouse: boolean;
  orders: PosOrder[]; openOrders: PosOrder[]; archivedOrders: PosOrder[];
  openSubtotal: number; openDiscount: number; openTax: number; openTotal: number;
  archivedTotal: number; folioDue: number; folioServicesTotal: number;
};
type MenuItem = { id: number; name_ar: string; name_en: string; meal_period: string; sale_price: number; cost_price: number };

// Cashier screen lives in PosCashierPage.tsx (layout copied from the
// "سيوف POS" screenshot, adapted to a hotel). Re-exported here so the
// existing App import keeps working.
export { FbPage } from './PosCashierPage';

// ===== LAUNDRY =====
// Linked to the booking + invoice: a ROOM_CHARGE order posts its folio
// charge (and journal) at creation — the existing rule, kept as-is — so
// the charge already shows on the booking card, details and invoice.
// The pipeline below only tracks the physical work:
// RECEIVED (استلام) -> PROCESSING (قيد الغسيل) -> READY (جاهز) ->
// DELIVERED (تم التسليم), each step stamped with its own time.
const LAUNDRY_STATUS_AR: Record<string, string> = {
  RECEIVED: 'تم الاستلام',
  PROCESSING: 'قيد الغسيل',
  READY: 'عاد للاستقبال — جاهز',
  DELIVERED: 'تم التسليم',
  CANCELLED: 'ملغي'
};
// V1 four-step flow, mapped onto the v3 stage codes: the order is
// received from a live booking, sent to housekeeping (washing),
// returns to reception ready, then handed over + collected.
const LAUNDRY_STAGE_SUB: Record<string, string> = {
  RECEIVED: 'استلام من حجز جارٍ',
  PROCESSING: 'أُرسل للهوس كيپنج',
  READY: 'عاد للاستقبال',
  DELIVERED: 'تم التسليم والتحصيل'
};
const LAUNDRY_NEXT: Record<string, string> = { RECEIVED: 'PROCESSING', PROCESSING: 'READY', READY: 'DELIVERED' };
const LAUNDRY_STEPS = ['RECEIVED', 'PROCESSING', 'READY', 'DELIVERED'];
const KANBAN_PER_COL = 3;

type LaundryService = { id: number; code: string; name_ar: string; name_en: string; price: number; cost_estimate: number; orders_count?: number };
type LaundryItem = { laundry_service_id: number; item_description: string; quantity: number; unit_price: number; line_total: number };
type LaundryOrder = {
  id: number; order_number: string; booking_id: number | null; booking_number?: string; room_number?: string;
  guest_name_ar?: string; status: string; billing_mode: string; total_amount: number;
  received_date: string; expected_delivery_date: string; created_at: string;
  processing_at: string | null; ready_at: string | null; delivered_at: string | null;
  incident_notes?: string; has_incident?: number; items: LaundryItem[];
  pay_currency?: string | null; pay_original_amount?: number | null; pay_exchange_rate?: number | null;
};

export const LaundryPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({
  lang,
  property,
  refreshSignal
}) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const [services, setServices] = useState<LaundryService[]>([]);
  const [orders, setOrders] = useState<LaundryOrder[]>([]);
  const [bookings, setBookings] = useState<Array<{ id: number; booking_number: string; full_name_ar: string; financials?: { guestCredit?: { available: number; currency: string } | null } }>>([]);
  const [msg, setMsg] = useState('');

  const [statusFilter, setStatusFilter] = useState('ALL');
  // GAP item 3 (V1): tabs (orders / prices), Kanban board per stage,
  // priority filters + sorting. Overdue = expected date passed while
  // the order is still in the pipeline (not delivered/cancelled).
  const [tab, setTab] = useState<'ORDERS' | 'PRICES'>('ORDERS');
  const [view, setView] = useState<'LIST' | 'KANBAN'>('LIST');
  const [sortBy, setSortBy] = useState<'NEWEST' | 'EXPECTED' | 'AMOUNT' | 'OVERDUE_FIRST'>('NEWEST');
  const [overdueOnly, setOverdueOnly] = useState(false);
  const [kanbanPages, setKanbanPages] = useState<Record<string, number>>({});
  const [priceModal, setPriceModal] = useState<null | { mode: 'ADD' } | { mode: 'EDIT'; service: LaundryService }>(null);
  const [priceDelete, setPriceDelete] = useState<null | LaundryService>(null);
  // Sensitive-button policy (GAP §8, item 8) — the price-list service
  // delete button shows only when its switch is ON *and* the user
  // holds laundry.operate. Defaults to ALL OFF while settings load.
  // NOTE: v3 has no laundry-ORDER delete — orders are never deleted
  // (they move to the archive); the service delete is the laundry
  // delete surface that exists, so the switch gates it.
  const [policy, setPolicy] = useState<SensitiveButtonPolicy>(SENSITIVE_BUTTONS_OFF);
  const [canDeleteLaundry, setCanDeleteLaundry] = useState(false);
  const [priceNameAr, setPriceNameAr] = useState('');
  const [priceNameEn, setPriceNameEn] = useState('');
  const [priceValue, setPriceValue] = useState('');
  const [priceCost, setPriceCost] = useState('');
  const todayStr = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })();
  const isOverdue = (o: LaundryOrder) =>
    o.status !== 'DELIVERED' && o.status !== 'CANCELLED' && o.expected_delivery_date < todayStr;
  const [newModal, setNewModal] = useState(false);
  const [newBookingId, setNewBookingId] = useState(0);
  /** Guest-credit billing (migration 041): when a booking is chosen
   *  the laundry can be paid from the guest's credit instead of the
   *  folio — the server reserves the balance at creation (409 when
   *  the credit does not cover it). */
  const [newBillingMode, setNewBillingMode] = useState<'ROOM_CHARGE' | 'GUEST_CREDIT' | 'DIRECT_PAYMENT'>('ROOM_CHARGE');
  // Direct laundry payment in an enabled currency (migration 092).
  const laundryFx = usePosFx(cur);
  const [payCurrency, setPayCurrency] = useState(cur);
  const [payTendered, setPayTendered] = useState('');
  const [payStaleConfirmed, setPayStaleConfirmed] = useState(false);
  const [containers, setContainers] = useState<ContainerOption[]>([]);
  const [payContainerId, setPayContainerId] = useState<number | null>(null);
  const [currencyCollections, setCurrencyCollections] = useState<Array<{ currency: string; original_total: number; base_total: number; orders_count: number }>>([]);
  const [newExpected, setNewExpected] = useState(() => cairoToday());
  const [newRows, setNewRows] = useState<Array<{ serviceId: number; qty: string }>>([{ serviceId: 0, qty: '1' }]);
  const [stepModal, setStepModal] = useState<null | { order: LaundryOrder; next: string }>(null);
  const [cancelModal, setCancelModal] = useState<null | { order: LaundryOrder }>(null);
  const [incidentNotes, setIncidentNotes] = useState('');

  const load = async () => {
    const [s, o, cntRes, b, meRes, setRes] = await Promise.all([
      apiFetch<{ services: LaundryService[] }>('/api/laundry/services'),
      apiFetch<{ orders: LaundryOrder[]; currencyCollections?: Array<{ currency: string; original_total: number; base_total: number; orders_count: number }> }>('/api/laundry/orders'),
      fetchContainers().catch(() => [] as ContainerOption[]),
      apiFetch<{ bookings: typeof bookings }>('/api/reservations/bookings').catch(() => ({ bookings: [] })),
      apiFetch<{ user: UserSession }>('/api/auth/me').catch(() => ({ user: null as unknown as UserSession })),
      apiFetch<{ settings: Record<string, string> }>('/api/settings').catch(() => ({ settings: {} as Record<string, string> }))
    ]);
    setServices(s.services);
    setOrders(o.orders);
    setCurrencyCollections(o.currencyCollections || []);
    setContainers(cntRes);
    setPayContainerId((prev) => {
      const list = containersForCurrency(cntRes, payCurrency);
      if (prev && list.some((c) => c.id === prev)) return prev;
      return list.find((c) => c.kind === 'CASH')?.id ?? list[0]?.id ?? null;
    });
    setBookings(b.bookings || []);
    setPolicy(policyFromSettings(setRes.settings));
    setCanDeleteLaundry(Boolean(meRes.user?.permissions?.includes('laundry.operate')));
    if (s.services[0]) setNewRows((rows) => rows.map((r) => (r.serviceId === 0 ? { ...r, serviceId: s.services[0].id } : r)));
    if (b.bookings?.[0] && !newBookingId) setNewBookingId(b.bookings[0].id);
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const createOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    const items = newRows
      .filter((r) => r.serviceId > 0 && Number(r.qty) > 0)
      .map((r) => ({ serviceId: r.serviceId, quantity: Number(r.qty) }));
    if (items.length === 0) return;
    setMsg('');
    try {
      const directPay = !newBookingId || newBillingMode === 'DIRECT_PAYMENT';
      const res = await apiFetch<{ orderNumber: string; totalAmount: number; guestCredit?: { availableAfter: number }; payment?: { currency: string; tenderedAmount: number; exchangeRate: number; baseAmount: number; changeBaseAmount: number } }>('/api/laundry/orders', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({
          bookingId: newBookingId || null,
          billingMode: directPay ? 'DIRECT_PAYMENT' : newBillingMode,
          expectedDeliveryDate: newExpected,
          items,
          ...(directPay
            ? {
                containerId: payContainerId ?? undefined,
                paymentCurrency: payCurrency,
                tenderedAmount: payTendered ? Number(payTendered) : undefined,
                staleRateConfirmed: payStaleConfirmed || undefined
              }
            : {})
        })
      });
      setNewModal(false);
      setNewRows([{ serviceId: services[0]?.id || 0, qty: '1' }]);
      setMsg(
        newBookingId && newBillingMode === 'GUEST_CREDIT'
          ? `${ar ? 'تم إنشاء طلب اللاندري من رصيد الضيف (بانتظار اعتماد المدير):' : 'Laundry order created from guest credit (pending manager approval):'} ${res.orderNumber} — ${fmtMoney(res.totalAmount, cur)}${res.guestCredit ? ` — ${ar ? 'المتبقي في رصيده' : 'Credit left'} ${fmtMoney(res.guestCredit.availableAfter, cur)}` : ''}`
          : newBookingId && newBillingMode !== 'DIRECT_PAYMENT'
            ? `${ar ? 'تم إنشاء طلب اللاندري وإضافته على حساب النزيل (فوليو) عند الإنشاء:' : 'Laundry order created and charged to the guest folio:'} ${res.orderNumber} — ${fmtMoney(res.totalAmount, cur)}`
            : `${ar ? 'تم إنشاء طلب لاندري (دفع مباشر):' : 'Laundry order created (direct payment):'} ${res.orderNumber} — ${fmtMoney(res.totalAmount, cur)}${res.payment && res.payment.currency !== cur ? ` — ${ar ? 'دُفع' : 'paid'} ${fmtMoney(res.payment.tenderedAmount, res.payment.currency)} ${ar ? 'بسعر' : 'at'} ${res.payment.exchangeRate}` : ''}${res.payment && res.payment.changeBaseAmount > 0 ? ` — ${ar ? 'الباقي للعميل' : 'Change'} ${fmtMoney(res.payment.changeBaseAmount, cur)}` : ''}`
      );
      setPayTendered('');
      setPayStaleConfirmed(false);
      load();
    } catch (err) {
      setMsg(errMessage(err));
    }
  };

  const changeStatus = async (order: LaundryOrder, status: string, notes?: string) => {
    try {
      await apiFetch(`/api/laundry/orders/${order.id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status, incidentNotes: notes || '' })
      });
      setMsg(`${order.order_number}: ${LAUNDRY_STATUS_AR[status] || status}`);
      load();
    } catch (err) {
      setMsg(errMessage(err));
    }
  };

  const saveService = async (e: React.FormEvent) => {
    e.preventDefault();
    const price = Number(priceValue);
    const cost = priceCost === '' ? 0 : Number(priceCost);
    if (!priceNameAr.trim() || !(price >= 0)) return;
    setMsg('');
    try {
      if (priceModal?.mode === 'EDIT') {
        await apiFetch(`/api/laundry/services/${priceModal.service.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ nameAr: priceNameAr.trim(), nameEn: priceNameEn.trim(), price, costEstimate: cost })
        });
        setMsg(`${ar ? 'تم تعديل سعر الخدمة — يسري على الطلبات الجديدة فقط، والطلبات القديمة تحتفظ بسعرها:' : 'Service price updated — applies to new orders only, old orders keep their price:'} ${priceNameAr.trim()}`);
      } else {
        const res = await apiFetch<{ code: string }>('/api/laundry/services', {
          method: 'POST',
          idempotent: true,
          body: JSON.stringify({ nameAr: priceNameAr.trim(), nameEn: priceNameEn.trim(), price, costEstimate: cost })
        });
        setMsg(`${ar ? 'تمت إضافة خدمة اللاندري:' : 'Laundry service added:'} ${priceNameAr.trim()} (${res.code})`);
      }
      setPriceModal(null);
      load();
    } catch (err) {
      setMsg(errMessage(err));
    }
  };

  const deleteService = async (svc: LaundryService) => {
    setMsg('');
    try {
      await apiFetch(`/api/laundry/services/${svc.id}`, { method: 'DELETE' });
      setMsg(`${ar ? 'تم حذف خدمة اللاندري:' : 'Laundry service deleted:'} ${svc.name_ar}`);
      setPriceDelete(null);
      load();
    } catch (err) {
      setMsg(errMessage(err));
    }
  };

  const openPriceAdd = () => {
    setPriceNameAr('');
    setPriceNameEn('');
    setPriceValue('');
    setPriceCost('');
    setPriceModal({ mode: 'ADD' });
  };

  const openPriceEdit = (svc: LaundryService) => {
    setPriceNameAr(svc.name_ar);
    setPriceNameEn(svc.name_en);
    setPriceValue(String(svc.price));
    setPriceCost(String(svc.cost_estimate ?? 0));
    setPriceModal({ mode: 'EDIT', service: svc });
  };

  const filtered = statusFilter === 'ALL' ? orders : orders.filter((o) => o.status === statusFilter);
  const visible = overdueOnly ? filtered.filter(isOverdue) : filtered;
  const sorted = [...visible].sort((a, b) => {
    if (sortBy === 'EXPECTED') return a.expected_delivery_date.localeCompare(b.expected_delivery_date) || b.id - a.id;
    if (sortBy === 'AMOUNT') return b.total_amount - a.total_amount;
    if (sortBy === 'OVERDUE_FIRST') return Number(isOverdue(b)) - Number(isOverdue(a)) || a.expected_delivery_date.localeCompare(b.expected_delivery_date);
    return b.id - a.id;
  });

  // Group by booking/guest — one block per guest with its totals.
  const groups = new Map<string, { key: string; title: string; sub: string; orders: LaundryOrder[] }>();
  for (const o of sorted) {
    const key = o.booking_id ? `bk:${o.booking_id}` : 'direct';
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        title: o.booking_id ? `${o.booking_number || ''} — ${o.guest_name_ar || ''}` : ar ? 'عميل مباشر (بدون حجز)' : 'Walk-in (no booking)',
        sub: o.booking_id ? `${ar ? 'غرفة' : 'Room'} ${o.room_number || '—'}` : '',
        orders: []
      });
    }
    groups.get(key)!.orders.push(o);
  }

  // No scrolling: 2 guest groups per page (1 on mobile), numbered pages.
  const groupList = [...groups.values()];
  const laundryPerPage = useViewportPerPage(2, 2, 1);
  const laundryPager = usePagination(groupList.length, laundryPerPage, statusFilter);
  const pageGroups = paginate(groupList, laundryPager.page, laundryPerPage);

  const stepTime = (o: LaundryOrder, step: string): string | null => {
    if (step === 'RECEIVED') return o.created_at || o.received_date;
    if (step === 'PROCESSING') return o.processing_at;
    if (step === 'READY') return o.ready_at;
    if (step === 'DELIVERED') return o.delivered_at;
    return null;
  };

  const newTotal = newRows.reduce((s, r) => {
    const svc = services.find((x) => x.id === r.serviceId);
    return s + (svc ? svc.price * (Number(r.qty) || 0) : 0);
  }, 0);

  return (
    <div className="h-full flex flex-col gap-3 overflow-x-hidden overflow-y-auto lg:overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Shirt className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{ar ? 'إدارة اللاندري' : 'Laundry Operations'}</h2>
        </div>
        {tab === 'ORDERS' ? (
          <button onClick={() => setNewModal(true)} className="px-3 py-2 rounded-lg bg-amber-500 text-slate-950 text-xs font-bold flex items-center gap-1">
            <Plus className="w-4 h-4" /> {ar ? 'تسجيل طلب لاندري' : 'New Laundry Order'}
          </button>
        ) : (
          <button onClick={openPriceAdd} className="px-3 py-2 rounded-lg bg-amber-500 text-slate-950 text-xs font-bold flex items-center gap-1">
            <Plus className="w-4 h-4" /> {ar ? 'إضافة خدمة' : 'Add Service'}
          </button>
        )}
      </div>
      {msg && <div className="p-2.5 rounded-lg bg-emerald-50 text-emerald-800 text-xs font-semibold">{msg}</div>}
      {currencyCollections.length > 0 && (
        <div className="p-2.5 rounded-lg bg-white dark:bg-slate-900 border text-xs font-bold flex flex-wrap gap-x-4 gap-y-1">
          <span>{ar ? 'تحصيل اللاندري المباشر اليوم بالعملات:' : 'Direct laundry collections today by currency:'}</span>
          {currencyCollections.map((c) => (
            <span key={c.currency}>{c.currency}: {fmtMoney(c.original_total, c.currency)}{c.currency !== cur ? ` = ${fmtMoney(c.base_total, cur)}` : ''} ({c.orders_count})</span>
          ))}
          <span>{ar ? 'الإجمالي الأساسي:' : 'Base total:'} {fmtMoney(currencyCollections.reduce((sum, c) => sum + Number(c.base_total || 0), 0), cur)}</span>
        </div>
      )}

      {/* Tabs: orders pipeline / price list */}
      <div className="flex gap-2 text-xs font-bold">
        <button
          onClick={() => setTab('ORDERS')}
          className={`px-3 py-1.5 rounded-full border ${tab === 'ORDERS' ? 'bg-amber-500 text-slate-950 border-amber-500' : 'bg-white dark:bg-slate-900'}`}
        >
          {ar ? 'الطلبات' : 'Orders'} ({orders.length})
        </button>
        <button
          onClick={() => setTab('PRICES')}
          className={`px-3 py-1.5 rounded-full border ${tab === 'PRICES' ? 'bg-amber-500 text-slate-950 border-amber-500' : 'bg-white dark:bg-slate-900'}`}
        >
          {ar ? 'الأسعار' : 'Prices'} ({services.length})
        </button>
      </div>

      {tab === 'ORDERS' && (
      <>
      <div className="flex flex-wrap items-center gap-2 text-xs font-bold">
        <div className="flex gap-2 overflow-x-auto pb-1">
          {['ALL', ...LAUNDRY_STEPS, 'CANCELLED'].map((st) => (
            <button
              key={st}
              onClick={() => setStatusFilter(st)}
              className={`shrink-0 px-3 py-1.5 rounded-full border ${statusFilter === st ? 'bg-amber-500 text-slate-950 border-amber-500' : 'bg-white dark:bg-slate-900'}`}
            >
              {st === 'ALL' ? (ar ? 'الكل' : 'All') : LAUNDRY_STATUS_AR[st]} ({st === 'ALL' ? orders.length : orders.filter((o) => o.status === st).length})
            </button>
          ))}
        </div>
        <div className="ms-auto flex items-center gap-2">
          <div className="flex rounded-lg border overflow-hidden">
            <button
              onClick={() => setView('LIST')}
              className={`px-2.5 py-1.5 ${view === 'LIST' ? 'bg-amber-500 text-slate-950' : 'bg-white dark:bg-slate-900'}`}
            >
              {ar ? 'قائمة' : 'List'}
            </button>
            <button
              onClick={() => setView('KANBAN')}
              className={`px-2.5 py-1.5 ${view === 'KANBAN' ? 'bg-amber-500 text-slate-950' : 'bg-white dark:bg-slate-900'}`}
            >
              {ar ? 'لوحة المراحل' : 'Kanban'}
            </button>
          </div>
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
            className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800"
            title={ar ? 'ترتيب' : 'Sort'}
          >
            <option value="NEWEST">{ar ? 'الأحدث' : 'Newest'}</option>
            <option value="EXPECTED">{ar ? 'الأقرب للتسليم' : 'Earliest delivery'}</option>
            <option value="AMOUNT">{ar ? 'الأكبر مبلغًا' : 'Largest amount'}</option>
            <option value="OVERDUE_FIRST">{ar ? 'المتأخر أولًا' : 'Overdue first'}</option>
          </select>
          <button
            onClick={() => setOverdueOnly((v) => !v)}
            className={`px-2.5 py-1.5 rounded-lg border ${overdueOnly ? 'bg-red-600 text-white border-red-600' : 'bg-white dark:bg-slate-900 text-red-600'}`}
          >
            {ar ? 'المتأخر فقط' : 'Overdue only'} ({orders.filter(isOverdue).length})
          </button>
        </div>
      </div>
      </>
      )}

      {tab === 'ORDERS' && (
      <>
      {sorted.length === 0 && (
        <div className="p-4 text-center text-slate-500 text-xs bg-white dark:bg-slate-900 rounded-xl border">
          {ar ? 'لا توجد طلبات لاندري مطابقة' : 'No matching laundry orders'}
        </div>
      )}

      {view === 'KANBAN' ? (
        <div className="flex-1 min-h-0 grid grid-cols-2 lg:grid-cols-4 gap-3">
          {LAUNDRY_STEPS.map((st) => {
            const colOrders = sorted.filter((o) => o.status === st);
            const totalPages = Math.max(1, Math.ceil(colOrders.length / KANBAN_PER_COL));
            const colPage = Math.min(kanbanPages[st] || 1, totalPages);
            const pageOrders = colOrders.slice((colPage - 1) * KANBAN_PER_COL, colPage * KANBAN_PER_COL);
            return (
              <div key={st} className="bg-slate-50 dark:bg-slate-800/50 rounded-xl border p-2.5 flex flex-col gap-2 min-h-0">
                <div className="flex items-start justify-between gap-1">
                  <div>
                    <div className="font-extrabold text-[13px]">{LAUNDRY_STATUS_AR[st]}</div>
                    <div className="text-[11px] text-slate-500">{LAUNDRY_STAGE_SUB[st]}</div>
                  </div>
                  <span className="px-2 py-0.5 rounded-full bg-amber-500 text-slate-950 font-extrabold">{colOrders.length}</span>
                </div>
                {pageOrders.map((o) => {
                  const next = LAUNDRY_NEXT[o.status];
                  const pieces = o.items.reduce((a, it) => a + it.quantity, 0);
                  return (
                    <div key={o.id} className="bg-white dark:bg-slate-900 rounded-xl border p-2.5 space-y-1.5">
                      <div className="flex items-center justify-between gap-1">
                        <span className="font-extrabold">{o.order_number}</span>
                        <span className="font-extrabold">{fmtMoney(o.total_amount, cur)}</span>
                      </div>
                      <div className="text-slate-500">
                        {o.booking_id ? `${o.booking_number || ''} — ${o.guest_name_ar || ''}` : ar ? 'عميل مباشر' : 'Walk-in'}
                        {o.room_number ? ` • ${ar ? 'غرفة' : 'Room'} ${o.room_number}` : ''}
                      </div>
                      <div className="flex items-center justify-between gap-1">
                        <span>{ar ? 'القطع:' : 'Pieces:'} {pieces}</span>
                        <span className={isOverdue(o) ? 'text-red-600 font-extrabold' : 'text-slate-500'}>
                          {isOverdue(o) ? (ar ? 'متأخر — ' : 'Overdue — ') : ''}{ar ? 'التسليم:' : 'Due:'} {o.expected_delivery_date}
                        </span>
                      </div>
                      {next && (
                        <button
                          onClick={() => setStepModal({ order: o, next })}
                          className="w-full px-2 py-1.5 rounded-lg bg-emerald-600 text-white font-bold flex items-center justify-center gap-1"
                        >
                          <Check className="w-3.5 h-3.5" /> {ar ? `نقل إلى: ${LAUNDRY_STATUS_AR[next]}` : `Move to: ${LAUNDRY_STATUS_AR[next]}`}
                        </button>
                      )}
                    </div>
                  );
                })}
                {colOrders.length === 0 && <div className="text-slate-400 text-center py-3">{ar ? 'لا طلبات' : 'No orders'}</div>}
                {totalPages > 1 && (
                  <div className="mt-auto flex items-center justify-between text-[11px] font-bold">
                    <button
                      disabled={colPage <= 1}
                      onClick={() => setKanbanPages((p) => ({ ...p, [st]: colPage - 1 }))}
                      className="px-2 py-1 rounded-lg border disabled:opacity-40"
                    >
                      ‹
                    </button>
                    <span>{colPage} / {totalPages}</span>
                    <button
                      disabled={colPage >= totalPages}
                      onClick={() => setKanbanPages((p) => ({ ...p, [st]: colPage + 1 }))}
                      className="px-2 py-1 rounded-lg border disabled:opacity-40"
                    >
                      ›
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
      <div className="flex-1 min-h-0 overflow-x-hidden overflow-y-auto lg:overflow-hidden flex flex-col gap-3">
      {pageGroups.map((g) => {
        const pieces = g.orders.reduce((s, o) => s + o.items.reduce((a, it) => a + it.quantity, 0), 0);
        const total = g.orders.reduce((s, o) => s + o.total_amount, 0);
        return (
          <div key={g.key} className="bg-white dark:bg-slate-900 rounded-xl border p-4 text-xs space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-extrabold text-sm">{g.title}</div>
                {g.sub && <div className="text-slate-500">{g.sub}</div>}
              </div>
              <div className="flex gap-3 font-bold">
                <span>{ar ? 'القطع:' : 'Pieces:'} {pieces}</span>
                <span>{ar ? 'الطلبات:' : 'Orders:'} {g.orders.length}</span>
                <span>{ar ? 'الإجمالي:' : 'Total:'} {fmtMoney(total, cur)}</span>
              </div>
            </div>

            {g.orders.map((o) => {
              const stepIdx = LAUNDRY_STEPS.indexOf(o.status);
              const next = LAUNDRY_NEXT[o.status];
              return (
                <div key={o.id} className="rounded-xl border p-3 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-bold">
                      {o.order_number}
                      <span className="ms-2 px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200">
                        {LAUNDRY_STATUS_AR[o.status] || o.status}
                      </span>
                      {isOverdue(o) && (
                        <span className="ms-2 px-2 py-0.5 rounded-full bg-red-600 text-white font-bold">
                          {ar ? 'متأخر' : 'Overdue'}
                        </span>
                      )}
                      <span className="ms-2 font-normal text-slate-500">
                        {o.billing_mode === 'ROOM_CHARGE'
                          ? ar ? '• على حساب النزيل (أُضيف للفوليو عند الإنشاء)' : '• Room charge (posted to folio at creation)'
                          : ar ? '• دفع مباشر' : '• Direct payment'}
                      </span>
                    </div>
                    <div className="font-extrabold text-end">
                      {fmtMoney(o.total_amount, cur)}
                      {o.pay_currency && o.pay_currency !== cur && o.pay_original_amount ? (
                        <div className="text-[11px] text-blue-600">{ar ? 'دُفع' : 'Paid'} {fmtMoney(o.pay_original_amount, o.pay_currency)} {ar ? 'بسعر' : 'at'} {o.pay_exchange_rate}</div>
                      ) : null}
                    </div>
                  </div>

                  {/* Items: pieces × price per piece */}
                  <div className="divide-y divide-slate-100 dark:divide-slate-800">
                    {o.items.map((it, i) => (
                      <div key={i} className="flex justify-between py-1">
                        <span>{it.item_description} × {it.quantity} <span className="text-slate-500">({fmtMoney(it.unit_price, cur)} / {ar ? 'قطعة' : 'piece'})</span></span>
                        <b>{fmtMoney(it.line_total, cur)}</b>
                      </div>
                    ))}
                  </div>

                  {/* Status pipeline with timestamps */}
                  {o.status !== 'CANCELLED' ? (
                    <div className="flex items-center gap-1 pt-1">
                      {LAUNDRY_STEPS.map((st, i) => {
                        const done = stepIdx >= i;
                        const t = stepTime(o, st);
                        return (
                          <React.Fragment key={st}>
                            <div className="flex flex-col items-center text-center min-w-0">
                              <span className={`w-6 h-6 rounded-full flex items-center justify-center font-bold ${done ? 'bg-emerald-600 text-white' : 'bg-slate-200 dark:bg-slate-700 text-slate-500'}`}>
                                {done ? <Check className="w-3.5 h-3.5" /> : i + 1}
                              </span>
                              <span className={`mt-1 font-semibold ${done ? '' : 'text-slate-400'}`}>{LAUNDRY_STATUS_AR[st]}</span>
                              <span className="text-[10px] text-slate-400 flex items-center gap-0.5">
                                {t ? <><Clock className="w-3 h-3" />{String(t).slice(0, 16).replace('T', ' ')}</> : '—'}
                              </span>
                            </div>
                            {i < LAUNDRY_STEPS.length - 1 && <div className={`flex-1 h-0.5 ${stepIdx > i ? 'bg-emerald-600' : 'bg-slate-200 dark:bg-slate-700'}`} />}
                          </React.Fragment>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="text-red-600 font-bold">{ar ? 'تم إلغاء الطلب' : 'Order cancelled'}{o.incident_notes ? ` — ${o.incident_notes}` : ''}</div>
                  )}
                  {o.has_incident === 1 && o.incident_notes && o.status !== 'CANCELLED' && (
                    <div className="text-amber-700 dark:text-amber-400">{ar ? 'ملاحظة:' : 'Note:'} {o.incident_notes}</div>
                  )}

                  <div className="flex gap-2">
                    {next && (
                      <button
                        onClick={() => setStepModal({ order: o, next })}
                        className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white font-bold flex items-center gap-1"
                      >
                        <Check className="w-3.5 h-3.5" /> {ar ? `نقل إلى: ${LAUNDRY_STATUS_AR[next]}` : `Move to: ${LAUNDRY_STATUS_AR[next]}`}
                      </button>
                    )}
                    {o.status !== 'DELIVERED' && o.status !== 'CANCELLED' && (
                      <button
                        onClick={() => { setIncidentNotes(''); setCancelModal({ order: o }); }}
                        className="px-3 py-1.5 rounded-lg border font-bold flex items-center gap-1 text-red-600"
                      >
                        <Trash2 className="w-3.5 h-3.5" /> {ar ? 'إلغاء الطلب' : 'Cancel'}
                      </button>
                    )}
                    <span className="ms-auto text-slate-500 self-center">
                      {ar ? 'التسليم المتوقع:' : 'Expected:'} {o.expected_delivery_date}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        );
      })}

      <Pagination page={laundryPager.page} totalPages={laundryPager.totalPages} onPage={laundryPager.setPage} total={groupList.length} perPage={laundryPerPage} lang={lang} />
      </div>
      )}
      </>
      )}

      {tab === 'PRICES' && (
      <div className="flex-1 min-h-0 overflow-y-auto lg:overflow-hidden flex flex-col gap-3">
        <p className="text-[11px] text-slate-500 leading-relaxed">
          {ar
            ? 'أسعار القطعة لكل خدمة — تغيير السعر يسري على الطلبات الجديدة فقط، والطلبات القديمة تحتفظ بالسعر الذي أُنشئت به. لا يمكن حذف خدمة مستخدمة في طلبات سابقة.'
            : 'Per-piece price per service — a price change applies to new orders only; old orders keep the price they were created with. A service used in past orders cannot be deleted.'}
        </p>
        <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 dark:bg-slate-800">
              <tr>
                <th className="p-2.5 text-start">{ar ? 'الكود' : 'Code'}</th>
                <th className="p-2.5 text-start">{ar ? 'الخدمة' : 'Service'}</th>
                <th className="p-2.5 text-end">{ar ? 'السعر / قطعة' : 'Price / piece'}</th>
                <th className="p-2.5 text-end">{ar ? 'التكلفة التقديرية' : 'Est. cost'}</th>
                <th className="p-2.5 text-center">{ar ? 'مستخدم في' : 'Used in'}</th>
                <th className="p-2.5 text-center">{ar ? 'إجراءات' : 'Actions'}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {services.map((s) => (
                <tr key={s.id}>
                  <td className="p-2.5 font-mono font-bold">{s.code}</td>
                  <td className="p-2.5 font-semibold">
                    {s.name_ar}
                    <span className="block text-slate-500 font-normal">{s.name_en}</span>
                  </td>
                  <td className="p-2.5 text-end font-bold">{fmtMoney(s.price, cur)}</td>
                  <td className="p-2.5 text-end">{fmtMoney(s.cost_estimate ?? 0, cur)}</td>
                  <td className="p-2.5 text-center">{s.orders_count ?? 0} {ar ? 'طلب' : 'orders'}</td>
                  <td className="p-2.5 text-center whitespace-nowrap">
                    <button onClick={() => openPriceEdit(s)} className="px-2 py-1 rounded-lg border font-bold">{ar ? 'تعديل' : 'Edit'}</button>{' '}
                    {/* Laundry delete (GAP §8, item 8): hidden unless its
                        switch is ON and the user holds laundry.operate. */}
                    {showSensitiveButton(policy.showLaundryDelete, canDeleteLaundry) && (
                      <button
                        onClick={() => setPriceDelete(s)}
                        disabled={(s.orders_count ?? 0) > 0}
                        title={(s.orders_count ?? 0) > 0 ? (ar ? 'خدمة مستخدمة في طلبات — لا يمكن حذفها' : 'Used in orders — cannot be deleted') : ''}
                        className="px-2 py-1 rounded-lg border font-bold text-red-600 disabled:opacity-40"
                      >
                        {ar ? 'حذف' : 'Delete'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      )}

      {/* New laundry order — popup modal, multiple service rows */}
      {newModal && (
        <PopupModal title={ar ? 'تسجيل طلب لاندري جديد' : 'New Laundry Order'} onClose={() => setNewModal(false)}>
          <form onSubmit={createOrder} className="space-y-3">
            <label className="block">
              <span className="font-bold block mb-1">{ar ? 'الحجز / النزيل' : 'Booking / Guest'}</span>
              <select value={newBookingId} onChange={(e) => { setNewBookingId(Number(e.target.value)); setNewBillingMode('ROOM_CHARGE'); }} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800">
                <option value={0}>{ar ? 'عميل مباشر — دفع مباشر' : 'Walk-in — direct payment'}</option>
                {bookings.map((b) => <option key={b.id} value={b.id}>{b.booking_number} — {b.full_name_ar}</option>)}
              </select>
            </label>
            {newBookingId > 0 && (
              <label className="block">
                <span className="font-bold block mb-1">{ar ? 'طريقة التحصيل' : 'Billing'}</span>
                <select value={newBillingMode} onChange={(e) => setNewBillingMode(e.target.value as 'ROOM_CHARGE' | 'GUEST_CREDIT' | 'DIRECT_PAYMENT')} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800">
                  <option value="ROOM_CHARGE">{ar ? 'على حساب النزيل (فوليو)' : 'Guest folio (room charge)'}</option>
                  <option value="GUEST_CREDIT">{ar ? 'من رصيد العميل' : 'From guest credit'}</option>
                  <option value="DIRECT_PAYMENT">{ar ? 'دفع مباشر الآن (نقدي / عملة)' : 'Pay now (cash / currency)'}</option>
                </select>
                {newBillingMode === 'GUEST_CREDIT' && (
                  <span className="block mt-1 text-[11px] text-emerald-600 font-bold">
                    {ar
                      ? `رصيد الضيف المتاح: ${fmtMoney(bookings.find((b) => b.id === newBookingId)?.financials?.guestCredit?.available ?? 0, cur)} — يُحجز فورًا عند الإنشاء، والاعتماد بانتظار المدير.`
                      : `Guest credit available: ${fmtMoney(bookings.find((b) => b.id === newBookingId)?.financials?.guestCredit?.available ?? 0, cur)} — reserved at creation, approval pending manager.`}
                  </span>
                )}
              </label>
            )}
            {(!newBookingId || newBillingMode === 'DIRECT_PAYMENT') && (
              <div className="space-y-2 p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-900/20">
                {laundryFx.currencies.length > 1 && (
                  <FxCurrencyPicker
                    baseCurrency={cur}
                    currencies={laundryFx.currencies}
                    value={payCurrency}
                    onChange={(c) => {
                      laundryFx.ensureRate(c);
                      setPayCurrency(c);
                      setPayStaleConfirmed(false);
                      const list = containersForCurrency(containers, c);
                      setPayContainerId(list.find((x) => x.kind === 'CASH')?.id ?? list[0]?.id ?? null);
                    }}
                    rateInfo={laundryFx.rates[payCurrency]}
                    staleConfirmed={payStaleConfirmed}
                    onStaleConfirmed={setPayStaleConfirmed}
                    ar={ar}
                  />
                )}
                {payCurrency !== cur && (
                  <label className="block">
                    <span className="font-bold block mb-1">{ar ? `المبلغ المستلم (${payCurrency})` : `Tendered (${payCurrency})`}</span>
                    <input
                      type="text" inputMode="decimal" value={payTendered}
                      onChange={(e) => setPayTendered(e.target.value.replace(/[^0-9.]/g, ''))}
                      placeholder={laundryFx.rateFor(payCurrency) ? String(Math.ceil((newTotal / (laundryFx.rateFor(payCurrency) || 1)) * 100) / 100) : '0.00'}
                      className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800 font-extrabold"
                    />
                    {payTendered && laundryFx.rateFor(payCurrency) ? (
                      <span className="text-[11px] font-bold text-blue-600">
                        {`= ${fmtMoney(Number((Number(payTendered) * (laundryFx.rateFor(payCurrency) || 0)).toFixed(2)), cur)}`}
                        {Number(payTendered) * (laundryFx.rateFor(payCurrency) || 0) > newTotal
                          ? ` — ${ar ? 'الباقي' : 'Change'} ${fmtMoney(Number((Number(payTendered) * (laundryFx.rateFor(payCurrency) || 0) - newTotal).toFixed(2)), cur)}`
                          : ''}
                      </span>
                    ) : null}
                    {laundryFx.rateBlockAr(payCurrency, payStaleConfirmed) && (
                      <span className="block text-[11px] font-bold text-rose-600">{laundryFx.rateBlockAr(payCurrency, payStaleConfirmed)}</span>
                    )}
                  </label>
                )}
                <label className="block">
                  <span className="font-bold block mb-1">{ar ? 'حاوية التحصيل' : 'Collection container'}</span>
                  <select
                    value={payContainerId ?? ''}
                    onChange={(e) => setPayContainerId(Number(e.target.value) || null)}
                    className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800"
                  >
                    <option value="">{ar ? 'اختر الحاوية' : 'Choose container'}</option>
                    {containersForCurrency(containers, payCurrency).map((c) => (
                      <option key={c.id} value={c.id}>{containerLabel(c, ar)}</option>
                    ))}
                  </select>
                  {containersForCurrency(containers, payCurrency).length === 0 && (
                    <span className="block mt-1 text-[11px] font-bold text-rose-600">
                      {ar ? `لا توجد حاوية بعملة ${payCurrency} — أنشئ حاوية ${payCurrency} من صفحة الخزينة أولاً` : `No ${payCurrency} container — create one from the Cash page first`}
                    </span>
                  )}
                </label>
              </div>
            )}
            <div className="space-y-2">
              <div className="font-bold">{ar ? 'الأصناف والقطع (سعر القطعة يُحسب تلقائياً من الخدمة)' : 'Items & pieces (price per piece from the service)'}</div>
              {newRows.map((row, i) => (
                <div key={i} className="flex gap-2">
                  <select value={row.serviceId} onChange={(e) => setNewRows(newRows.map((r, j) => (j === i ? { ...r, serviceId: Number(e.target.value) } : r)))} className="flex-1 px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800">
                    {services.map((s) => <option key={s.id} value={s.id}>{s.name_ar} ({fmtMoney(s.price, cur)})</option>)}
                  </select>
                  <input type="number" min="1" value={row.qty} onChange={(e) => setNewRows(newRows.map((r, j) => (j === i ? { ...r, qty: e.target.value } : r)))} className="w-20 px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800" title={ar ? 'عدد القطع' : 'Pieces'} required />
                  {newRows.length > 1 && (
                    <button type="button" onClick={() => setNewRows(newRows.filter((_, j) => j !== i))} className="px-2 rounded-lg border text-red-600 font-bold">×</button>
                  )}
                </div>
              ))}
              <button type="button" onClick={() => setNewRows([...newRows, { serviceId: services[0]?.id || 0, qty: '1' }])} className="px-2.5 py-1.5 rounded-lg border font-bold">+ {ar ? 'إضافة صنف' : 'Add item'}</button>
            </div>
            <label className="block">
              <span className="font-bold block mb-1">{ar ? 'تاريخ التسليم المتوقع' : 'Expected delivery date'}</span>
              <input type="date" value={newExpected} onChange={(e) => setNewExpected(e.target.value)} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" required />
            </label>
            <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800 space-y-1">
              <div className="flex justify-between"><span>{ar ? 'الإجمالي' : 'Total'}</span><b>{fmtMoney(newTotal, cur)}</b></div>
              <div className="text-slate-500 leading-relaxed">
                {newBookingId && newBillingMode === 'GUEST_CREDIT'
                  ? ar
                    ? 'سيُخصم المبلغ من رصيد الضيف فور الإنشاء (حجز) — قيد داخلي فقط (مدين 2304 / دائن إيراد اللاندري)، بانتظار اعتماد المدير، ولا يحرّك نقدية.'
                    : 'The amount is spent from the guest credit at creation (reserved) — internal journal only (Dr 2304 / Cr laundry revenue), pending manager approval, moves no cash.'
                  : newBookingId
                    ? ar
                      ? 'ستُضاف القيمة على حساب النزيل (الفوليو) فور إنشاء الطلب — القاعدة الحالية في النظام — وتظهر في بطاقة الحجز والتفاصيل والفاتورة.'
                      : 'The amount is charged to the guest folio at creation — the current system rule — and shows on the booking card, details and invoice.'
                    : ar ? 'دفع مباشر من العميل بدون حجز.' : 'Direct payment from the customer, no booking.'}
              </div>
            </div>
            <div className="flex gap-2">
              <button
                disabled={(!newBookingId || newBillingMode === 'DIRECT_PAYMENT') && payCurrency !== cur && newTotal > 0 && (!payTendered || laundryFx.rateBlockAr(payCurrency, payStaleConfirmed) !== null)}
                className="flex-1 py-2 rounded-lg bg-amber-500 text-slate-950 font-bold disabled:opacity-40"
              >{ar ? 'تسجيل الطلب' : 'Create Order'}</button>
              <button type="button" onClick={() => setNewModal(false)} className="px-4 py-2 rounded-lg border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </form>
        </PopupModal>
      )}

      {/* Confirm next pipeline step */}
      {stepModal && (
        <PopupModal
          title={`${ar ? 'نقل الطلب إلى' : 'Move order to'} ${LAUNDRY_STATUS_AR[stepModal.next]}`}
          onClose={() => setStepModal(null)}
        >
          <div>{stepModal.order.order_number} — {stepModal.order.guest_name_ar || stepModal.order.booking_number || ''}</div>
          <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
            {ar
              ? `سيتم تسجيل وقت «${LAUNDRY_STATUS_AR[stepModal.next]}» الآن، ولا يمكن الرجوع للخطوة السابقة.`
              : `The "${LAUNDRY_STATUS_AR[stepModal.next]}" time will be stamped now, and the order cannot go back a step.`}
          </p>
          <div className="flex gap-2">
            <button
              onClick={() => { const o = stepModal.order; const n = stepModal.next; setStepModal(null); changeStatus(o, n); }}
              className="flex-1 py-2 rounded-lg bg-emerald-600 text-white font-bold"
            >
              {ar ? 'تأكيد' : 'Confirm'}
            </button>
            <button onClick={() => setStepModal(null)} className="px-4 py-2 rounded-lg border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
          </div>
        </PopupModal>
      )}

      {/* Cancel order with optional incident note */}
      {cancelModal && (
        <PopupModal title={ar ? 'إلغاء طلب اللاندري' : 'Cancel Laundry Order'} onClose={() => setCancelModal(null)}>
          <div>{cancelModal.order.order_number}</div>
          <label className="block">
            <span className="font-bold block mb-1">{ar ? 'ملاحظة / سبب الإلغاء (اختياري)' : 'Note / reason (optional)'}</span>
            <input value={incidentNotes} onChange={(e) => setIncidentNotes(e.target.value)} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" placeholder={ar ? 'مثال: تلف قطعة أثناء الغسيل' : 'e.g. item damaged during wash'} />
          </label>
          <div className="flex gap-2">
            <button
              onClick={() => { const o = cancelModal.order; setCancelModal(null); changeStatus(o, 'CANCELLED', incidentNotes); }}
              className="flex-1 py-2 rounded-lg bg-red-600 text-white font-bold"
            >
              {ar ? 'تأكيد الإلغاء' : 'Confirm Cancel'}
            </button>
            <button onClick={() => setCancelModal(null)} className="px-4 py-2 rounded-lg border font-bold">{ar ? 'تراجع' : 'Back'}</button>
          </div>
        </PopupModal>
      )}

      {/* Add / edit laundry service price — popup modal */}
      {priceModal && (
        <PopupModal
          title={priceModal.mode === 'EDIT' ? `${ar ? 'تعديل خدمة:' : 'Edit service:'} ${priceModal.service.name_ar}` : ar ? 'إضافة خدمة لاندري' : 'Add Laundry Service'}
          onClose={() => setPriceModal(null)}
        >
          <form onSubmit={saveService} className="space-y-3">
            <label className="block">
              <span className="font-bold block mb-1">{ar ? 'الاسم (عربي)' : 'Name (Arabic)'} *</span>
              <input value={priceNameAr} onChange={(e) => setPriceNameAr(e.target.value)} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" required />
            </label>
            <label className="block">
              <span className="font-bold block mb-1">{ar ? 'الاسم (إنجليزي)' : 'Name (English)'}</span>
              <input value={priceNameEn} onChange={(e) => setPriceNameEn(e.target.value)} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="font-bold block mb-1">{ar ? 'السعر / قطعة' : 'Price / piece'} *</span>
                <input type="number" min="0" step="0.01" value={priceValue} onChange={(e) => setPriceValue(e.target.value)} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" required />
              </label>
              <label className="block">
                <span className="font-bold block mb-1">{ar ? 'التكلفة التقديرية' : 'Est. cost'}</span>
                <input type="number" min="0" step="0.01" value={priceCost} onChange={(e) => setPriceCost(e.target.value)} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" />
              </label>
            </div>
            <p className="text-slate-500 leading-relaxed">
              {ar
                ? 'تغيير السعر يسري على الطلبات الجديدة فقط — الطلبات القديمة تحتفظ بسعر القطعة الذي أُنشئت به، فلا يتغير أي فوليو أو قيد.'
                : 'A price change applies to new orders only — old orders keep the per-piece price they were created with, so no folio or journal changes.'}
            </p>
            <div className="flex gap-2">
              <button className="flex-1 py-2 rounded-lg bg-amber-500 text-slate-950 font-bold">{ar ? 'حفظ' : 'Save'}</button>
              <button type="button" onClick={() => setPriceModal(null)} className="px-4 py-2 rounded-lg border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </form>
        </PopupModal>
      )}

      {/* Confirm delete laundry service */}
      {priceDelete && (
        <PopupModal title={ar ? 'حذف خدمة اللاندري' : 'Delete Laundry Service'} onClose={() => setPriceDelete(null)}>
          <div>{priceDelete.name_ar} ({priceDelete.code}) — {fmtMoney(priceDelete.price, cur)}</div>
          <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
            {ar ? 'سيتم حذف الخدمة نهائيًا من قائمة الأسعار. الخدمات المستخدمة في طلبات سابقة محمية ولا تصل إلى هنا أصلًا.' : 'The service will be removed from the price list permanently. Services used in past orders are protected and never reach this step.'}
          </p>
          <div className="flex gap-2">
            <button onClick={() => deleteService(priceDelete)} className="flex-1 py-2 rounded-lg bg-red-600 text-white font-bold">
              {ar ? 'تأكيد الحذف' : 'Confirm Delete'}
            </button>
            <button onClick={() => setPriceDelete(null)} className="px-4 py-2 rounded-lg border font-bold">{ar ? 'تراجع' : 'Back'}</button>
          </div>
        </PopupModal>
      )}
    </div>
  );
};

// ===== TOURS FINANCIAL CONTROL & PROFIT REPORT (migration 047, program item 12, GAP §12) =====
interface TourControlRow {
  id: number;
  tourBookingNumber: string;
  tourId: number;
  tourNameAr: string;
  tourDate: string;
  supplierId: number | null;
  supplierName: string;
  customerName: string;
  bookingNumber: string | null;
  billingMode: string;
  totalAmount: number;
  totalCost: number;
  commissionAmount: number;
  collected: number;
  collectedNote: 'DIRECT' | 'FOLIO' | 'CREDIT_APPROVED' | 'CREDIT_PENDING';
  folio: { total: number; collected: number; due: number; currency: string } | null;
  settled: number;
  due: number;
  settlementStatus: 'UNPAID' | 'PARTIAL' | 'SETTLED' | 'NO_DUE';
}
interface TourControlData {
  rows: TourControlRow[];
  suppliers: Array<{ id: number; name: string; openDue: number }>;
  totals: { bookings: number; revenue: number; directCollected: number; onFolio: number; cost: number; settled: number; due: number; profit: number };
}
interface TourProfitRowData {
  key: string;
  label: string;
  bookings: number;
  participants: number;
  revenue: number;
  cost: number;
  commission: number;
  settled: number;
  unsettledCost: number;
  profit: number;
  marginPct: number;
}
interface TourProfitReportData {
  from: string;
  to: string;
  byTour: TourProfitRowData[];
  bySupplier: TourProfitRowData[];
  totals: TourProfitRowData;
  glCheck: { revenueJournal: number; revenueBookings: number; revenueDiff: number; settledJournal: number; settledAllocations: number; settledDiff: number; periodRevenueJournal: number };
}
interface TourSettlementData {
  id: number;
  settlementNumber: string;
  settlementDate: string;
  supplierId: number;
  supplierName: string;
  amount: number;
  containerName: string | null;
  note: string;
  createdByName: string;
  allocations: Array<{ tourBookingNumber: string; tourNameAr: string; amount: number }>;
}

const TOUR_SETTLE_STATUS_AR: Record<TourControlRow['settlementStatus'], string> = {
  UNPAID: 'لم يُسدَّد',
  PARTIAL: 'جزئي',
  SETTLED: 'مسدَّد',
  NO_DUE: 'لا مستحق'
};
const TOUR_SETTLE_STATUS_EN: Record<TourControlRow['settlementStatus'], string> = {
  UNPAID: 'Unpaid',
  PARTIAL: 'Partial',
  SETTLED: 'Settled',
  NO_DUE: 'No due'
};

// ===== TOURS & ACTIVITIES =====
export const ToursPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({
  lang,
  property,
  refreshSignal
}) => {
  const cur = property?.currency || 'EGP';
  const ar = lang === 'ar';
  const [tours, setTours] = useState<Array<{ id: number; name_ar: string; guide_name: string; capacity: number; adult_price: number; child_price: number }>>([]);
  const [bookings, setBookings] = useState<Array<{ id: number; tour_booking_number: string; tour_name_ar: string; tour_date: string; customer_name: string; adults: number; children: number; total_amount: number; commission_amount: number }>>([]);
  const [resBookings, setResBookings] = useState<Array<{ id: number; booking_number: string; full_name_ar: string; financials?: { guestCredit?: { available: number; currency: string } | null } }>>([]);

  const [tourId, setTourId] = useState<number>(1);
  const [bookingId, setBookingId] = useState<string>('');
  /** Guest-credit billing (migration 041): a tour on a booking can be
   *  paid from the guest's credit instead of the folio. */
  const [tourBillingMode, setTourBillingMode] = useState<'ROOM_CHARGE' | 'GUEST_CREDIT'>('ROOM_CHARGE');
  const [containers, setContainers] = useState<ContainerOption[]>([]);
  const [containerId, setContainerId] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [tourDate, setTourDate] = useState(() => cairoToday());
  const [adults, setAdults] = useState('2');
  const [children, setChildren] = useState('0');
  const [msg, setMsg] = useState('');

  // ===== Financial control + profit report (migration 047, program item 12) =====
  const [tourTab, setTourTab] = useState<'bookings' | 'control' | 'report'>('bookings');
  const [control, setControl] = useState<TourControlData | null>(null);
  const [controlFrom, setControlFrom] = useState('');
  const [controlTo, setControlTo] = useState('');
  const [controlSupplier, setControlSupplier] = useState('');
  const [controlStatus, setControlStatus] = useState('');
  const [report, setReport] = useState<TourProfitReportData | null>(null);
  const [reportFrom, setReportFrom] = useState(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
  });
  const [reportTo, setReportTo] = useState(() => cairoToday());
  const [reportSupplier, setReportSupplier] = useState('');
  const [reportTour, setReportTour] = useState('');
  const [settlements, setSettlements] = useState<TourSettlementData[]>([]);
  const [settleRow, setSettleRow] = useState<TourControlRow | null>(null);
  const [settleAmount, setSettleAmount] = useState('');
  const [settleContainer, setSettleContainer] = useState('');
  const [settleDate, setSettleDate] = useState(() => cairoToday());
  const [settleNote, setSettleNote] = useState('');
  const [settleMsg, setSettleMsg] = useState('');

  const loadControl = async () => {
    const qs = new URLSearchParams();
    if (controlFrom) qs.set('from', controlFrom);
    if (controlTo) qs.set('to', controlTo);
    if (controlSupplier) qs.set('supplierId', controlSupplier);
    if (controlStatus) qs.set('status', controlStatus);
    const [cRes, sRes] = await Promise.all([
      apiFetch<TourControlData>(`/api/tours/control?${qs.toString()}`),
      apiFetch<{ settlements: TourSettlementData[] }>(`/api/tours/settlements?${qs.toString()}`)
    ]);
    setControl(cRes);
    setSettlements(sRes.settlements || []);
  };

  const loadReport = async () => {
    const qs = new URLSearchParams();
    if (reportFrom) qs.set('from', reportFrom);
    if (reportTo) qs.set('to', reportTo);
    if (reportSupplier) qs.set('supplierId', reportSupplier);
    if (reportTour) qs.set('tourId', reportTour);
    setReport(await apiFetch<TourProfitReportData>(`/api/tours/profit-report?${qs.toString()}`));
  };

  useEffect(() => {
    if (tourTab === 'control') loadControl().catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tourTab, controlFrom, controlTo, controlSupplier, controlStatus, refreshSignal]);

  useEffect(() => {
    if (tourTab === 'report') loadReport().catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tourTab, reportFrom, reportTo, reportSupplier, reportTour, refreshSignal]);

  const openSettle = (row: TourControlRow) => {
    setSettleRow(row);
    setSettleAmount(String(row.due));
    setSettleNote('');
    setSettleMsg('');
    const base = containersForCurrency(containers, cur);
    setSettleContainer((prev) => (prev && base.some((c) => String(c.id) === prev) ? prev : String(base[0]?.id || '')));
  };

  const submitSettlement = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!settleRow) return;
    setSettleMsg('');
    try {
      const r = await apiFetch<{ settlementNumber: string }>('/api/tours/settlements', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({
          supplierId: settleRow.supplierId,
          tourBookingId: settleRow.id,
          amount: Number(settleAmount),
          containerId: settleContainer ? Number(settleContainer) : undefined,
          settlementDate: settleDate,
          note: settleNote
        })
      });
      setSettleMsg(ar ? `تم السداد ${r.settlementNumber} — انخفض مستحق الشركة` : `Settled ${r.settlementNumber} — supplier due reduced`);
      setSettleRow(null);
      loadControl().catch(() => undefined);
    } catch (err) {
      setSettleMsg(errMessage(err));
    }
  };

  const load = async () => {
    const [tRes, tbRes, rbRes, cntRes] = await Promise.all([
      apiFetch<{ tours: typeof tours }>('/api/tours'),
      apiFetch<{ bookings: typeof bookings }>('/api/tours/bookings'),
      apiFetch<{ bookings: typeof resBookings }>('/api/reservations/bookings').catch(() => ({ bookings: [] })),
      fetchContainers().catch(() => [] as ContainerOption[])
    ]);
    setTours(tRes.tours);
    if (tRes.tours[0]) setTourId(tRes.tours[0].id);
    setBookings(tbRes.bookings);
    setResBookings(rbRes.bookings || []);
    setContainers(cntRes);
    setContainerId((prev) => {
      const base = containersForCurrency(cntRes, cur);
      if (prev && base.some((c) => String(c.id) === prev)) return prev;
      const fdCash = base.find((c) => c.kind === 'CASH' && c.boxes.some((b) => b.box_code === 'CB-FD'));
      return String((fdCash || base[0])?.id || '');
    });
  };

  const tourPerPage = useViewportPerPage(10, 8, 6);
  const tourPager = usePagination(bookings.length, tourPerPage, bookings.length);

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const bookTour = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
    try {
      const r = await apiFetch<{ tourBookingNumber: string; totalAmount: number; guestCredit?: { availableAfter: number } }>('/api/tours/bookings', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({
          tourId,
          tourDate,
          bookingId: bookingId ? Number(bookingId) : null,
          customerName: customerName || 'Guest',
          adults: Number(adults),
          children: Number(children),
          billingMode: bookingId ? tourBillingMode : 'DIRECT_PAYMENT',
          containerId: bookingId ? undefined : (containerId ? Number(containerId) : undefined)
        })
      });
      setMsg(
        bookingId && tourBillingMode === 'GUEST_CREDIT'
          ? `${lang === 'ar' ? 'تم حجز الرحلة من رصيد الضيف (بانتظار اعتماد المدير):' : 'Tour booked from guest credit (pending manager approval):'} ${r.tourBookingNumber}${r.guestCredit ? ` — ${lang === 'ar' ? 'المتبقي في رصيده' : 'Credit left'} ${fmtMoney(r.guestCredit.availableAfter, cur)}` : ''}`
          : `${lang === 'ar' ? 'تم حجز الرحلة بنجاح:' : 'Booked tour:'} ${r.tourBookingNumber}`
      );
      load();
    } catch (err) {
      setMsg(errMessage(err));
    }
  };

  return (
    <div className="h-full flex flex-col gap-3 overflow-x-hidden overflow-y-auto lg:overflow-hidden">
      <div className="flex items-center gap-2">
        <Compass className="w-5 h-5 text-amber-500" />
        <h2 className="text-lg font-extrabold">{lang === 'ar' ? 'الرحلات والأنشطة السياحية' : 'Tours & Excursions'}</h2>
      </div>
      {msg && <div className="p-2.5 rounded-lg bg-emerald-50 text-emerald-800 text-xs font-semibold">{msg}</div>}

      <div className="flex gap-1 text-xs font-bold">
        {([
          ['bookings', ar ? 'الحجوزات' : 'Bookings'],
          ['control', ar ? 'رقابة مالية' : 'Financial Control'],
          ['report', ar ? 'تقرير الأرباح' : 'Profit Report']
        ] as const).map(([k, label]) => (
          <button
            key={k}
            onClick={() => setTourTab(k)}
            className={`px-3 py-1.5 rounded-lg border ${tourTab === k ? 'bg-amber-500 text-slate-950 border-amber-500' : 'bg-white dark:bg-slate-900'}`}
          >
            {label}
          </button>
        ))}
      </div>

      {tourTab === 'bookings' && (
      <>
      <form onSubmit={bookTour} className="bg-white dark:bg-slate-900 rounded-xl border p-3 grid grid-cols-1 sm:grid-cols-6 gap-2 text-xs">
        <select value={tourId} onChange={(e) => setTourId(Number(e.target.value))} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
          {tours.map((t) => <option key={t.id} value={t.id}>{t.name_ar} ({fmtMoney(t.adult_price, cur)})</option>)}
        </select>
        <select value={bookingId} onChange={(e) => { setBookingId(e.target.value); setTourBillingMode('ROOM_CHARGE'); }} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
          <option value="">{lang === 'ar' ? 'دفع مباشر' : 'Direct Pay'}</option>
          {resBookings.map((b) => <option key={b.id} value={b.id}>{b.booking_number} — {b.full_name_ar}</option>)}
        </select>
        {bookingId && (
          <select value={tourBillingMode} onChange={(e) => setTourBillingMode(e.target.value as 'ROOM_CHARGE' | 'GUEST_CREDIT')} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800" title={lang === 'ar' ? 'طريقة التحصيل' : 'Billing'}>
            <option value="ROOM_CHARGE">{lang === 'ar' ? 'على الفوليو' : 'Folio'}</option>
            <option value="GUEST_CREDIT">{lang === 'ar' ? `من رصيد العميل (متاح ${fmtMoney(resBookings.find((b) => String(b.id) === bookingId)?.financials?.guestCredit?.available ?? 0, cur)})` : `Guest credit (available ${fmtMoney(resBookings.find((b) => String(b.id) === bookingId)?.financials?.guestCredit?.available ?? 0, cur)})`}</option>
          </select>
        )}
        <input type="text" value={customerName} onChange={(e) => setCustomerName(e.target.value)} placeholder={lang === 'ar' ? 'اسم المشارك' : 'Participant'} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800" required />
        <input type="date" value={tourDate} onChange={(e) => setTourDate(e.target.value)} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800" required />
        <div className="flex gap-1">
          <input type="number" min="1" value={adults} onChange={(e) => setAdults(e.target.value)} className="w-1/2 px-2 py-1.5 rounded border bg-white dark:bg-slate-800" title="Adults" />
          <input type="number" min="0" value={children} onChange={(e) => setChildren(e.target.value)} className="w-1/2 px-2 py-1.5 rounded border bg-white dark:bg-slate-800" title="Children" />
        </div>
        {!bookingId && (
          <select value={containerId} onChange={(e) => setContainerId(e.target.value)} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800" title={lang === 'ar' ? 'حاوية التحصيل' : 'Collection container'}>
            {containersForCurrency(containers, cur).length === 0 && <option value="">{lang === 'ar' ? `لا توجد حاوية بعملة ${cur} — أنشئ حاوية من صفحة الخزينة أولاً` : `No container in ${cur} — create one from the Cash page first`}</option>}
            {containersForCurrency(containers, cur).map((c) => <option key={c.id} value={c.id}>{containerLabel(c, lang === 'ar')}</option>)}
          </select>
        )}
        <button className="px-3 py-1.5 rounded bg-amber-500 text-slate-950 font-bold">{lang === 'ar' ? 'حجز رحلة' : 'Book Tour'}</button>
      </form>

      <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 dark:bg-slate-800">
            <tr>
              <th className="p-2.5 text-start">#</th>
              <th className="p-2.5 text-start">{lang === 'ar' ? 'الرحلة' : 'Tour'}</th>
              <th className="p-2.5 text-start">{lang === 'ar' ? 'التاريخ' : 'Date'}</th>
              <th className="p-2.5 text-start">{lang === 'ar' ? 'المشارك' : 'Guest'}</th>
              <th className="p-2.5 text-start">{lang === 'ar' ? 'المشاركون' : 'Pax'}</th>
              <th className="p-2.5 text-end">{lang === 'ar' ? 'الإجمالي' : 'Total'}</th>
              <th className="p-2.5 text-end">{lang === 'ar' ? 'العمولة' : 'Comm.'}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {paginate(bookings, tourPager.page, tourPerPage).map((b) => (
              <tr key={b.id}>
                <td className="p-2.5 font-mono font-bold">{b.tour_booking_number}</td>
                <td className="p-2.5 font-semibold">{b.tour_name_ar}</td>
                <td className="p-2.5">{b.tour_date}</td>
                <td className="p-2.5">{b.customer_name}</td>
                <td className="p-2.5">{b.adults}A + {b.children}C</td>
                <td className="p-2.5 text-end font-bold">{fmtMoney(b.total_amount, cur)}</td>
                <td className="p-2.5 text-end text-emerald-600">{fmtMoney(b.commission_amount, cur)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pagination page={tourPager.page} totalPages={tourPager.totalPages} onPage={tourPager.setPage} total={bookings.length} perPage={tourPerPage} lang={lang} />
      </>
      )}

      {tourTab === 'control' && (
      <>
      <p className="text-[11px] text-slate-500 dark:text-slate-400">
        {ar
          ? 'المستحق للشركة = تكلفة الرحلة المخزنة في الحجز (ما يدفعه الفندق لشركة التشغيل). السداد يخرج من خزنة الرحلات بقيد متوازن (مدين تكلفة الرحلات 5102 / دائن الحاوية) ويُنقِص مستحق الشركة فورًا. الدفع المباشر يُحصَّل نقدًا في خزنة الرحلات، والدفع على الغرفة يُحصَّل مع فاتورة النزيل.'
          : 'Company due = the stored tour cost on the booking (what the hotel owes the operating company). Settlement leaves the tours safe with a balanced journal (Dr tour cost 5102 / Cr container) and reduces the company due at once. Direct pay is collected in the tours safe; room charge is collected with the guest folio.'}
      </p>
      {control && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 text-xs">
          {([
            [ar ? 'حجوزات' : 'Bookings', String(control.totals.bookings), ''],
            [ar ? 'إيراد الرحلات' : 'Tours revenue', fmtMoney(control.totals.revenue, cur), 'text-slate-900 dark:text-white'],
            [ar ? 'محصّل مباشر' : 'Direct collected', fmtMoney(control.totals.directCollected, cur), 'text-emerald-600'],
            [ar ? 'على فواتير النزلاء' : 'On guest folios', fmtMoney(control.totals.onFolio, cur), 'text-sky-600'],
            [ar ? 'مستحق للشركات' : 'Due to companies', fmtMoney(control.totals.due, cur), 'text-red-600'],
            [ar ? 'ربح الرحلات' : 'Tours profit', fmtMoney(control.totals.profit, cur), 'text-emerald-700']
          ] as const).map(([label, value, cls]) => (
            <div key={label} className="bg-white dark:bg-slate-900 rounded-xl border p-2.5">
              <div className="text-slate-500">{label}</div>
              <div className={`font-extrabold text-sm ${cls}`}>{value}</div>
            </div>
          ))}
        </div>
      )}
      <div className="bg-white dark:bg-slate-900 rounded-xl border p-2.5 flex flex-wrap gap-2 text-xs items-center">
        <input type="date" value={controlFrom} onChange={(e) => setControlFrom(e.target.value)} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800" title={ar ? 'من تاريخ الرحلة' : 'From tour date'} />
        <input type="date" value={controlTo} onChange={(e) => setControlTo(e.target.value)} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800" title={ar ? 'إلى تاريخ الرحلة' : 'To tour date'} />
        <select value={controlSupplier} onChange={(e) => setControlSupplier(e.target.value)} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
          <option value="">{ar ? 'كل الشركات' : 'All companies'}</option>
          {(control?.suppliers || []).map((s) => <option key={s.id} value={s.id}>{s.name} — {ar ? 'مستحق' : 'due'} {fmtMoney(s.openDue, cur)}</option>)}
        </select>
        <select value={controlStatus} onChange={(e) => setControlStatus(e.target.value)} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
          <option value="">{ar ? 'كل الحالات' : 'All statuses'}</option>
          <option value="UNPAID">{ar ? 'لم يُسدَّد' : 'Unpaid'}</option>
          <option value="PARTIAL">{ar ? 'جزئي' : 'Partial'}</option>
          <option value="SETTLED">{ar ? 'مسدَّد' : 'Settled'}</option>
          <option value="NO_DUE">{ar ? 'لا مستحق' : 'No due'}</option>
        </select>
        <button onClick={() => loadControl().catch(() => undefined)} className="px-3 py-1.5 rounded-lg border font-bold">{ar ? 'تحديث' : 'Refresh'}</button>
      </div>
      <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 dark:bg-slate-800">
            <tr>
              <th className="p-2 text-start">#</th>
              <th className="p-2 text-start">{ar ? 'الرحلة' : 'Tour'}</th>
              <th className="p-2 text-start">{ar ? 'التاريخ' : 'Date'}</th>
              <th className="p-2 text-start">{ar ? 'المشارك' : 'Guest'}</th>
              <th className="p-2 text-end">{ar ? 'الإجمالي' : 'Total'}</th>
              <th className="p-2 text-end">{ar ? 'المحصّل' : 'Collected'}</th>
              <th className="p-2 text-end">{ar ? 'المستحق للشركة' : 'Due to company'}</th>
              <th className="p-2 text-end">{ar ? 'مسدَّد' : 'Settled'}</th>
              <th className="p-2 text-start">{ar ? 'حالة السداد' : 'Settlement'}</th>
              <th className="p-2 text-start"></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {(control?.rows || []).map((b) => (
              <tr key={b.id}>
                <td className="p-2 font-mono font-bold">{b.tourBookingNumber}</td>
                <td className="p-2 font-semibold">{b.tourNameAr}<div className="text-slate-500 font-normal">{b.supplierName}</div></td>
                <td className="p-2">{b.tourDate}</td>
                <td className="p-2">{b.customerName}{b.bookingNumber ? <div className="text-slate-500">{b.bookingNumber}</div> : null}</td>
                <td className="p-2 text-end font-bold">{fmtMoney(b.totalAmount, cur)}</td>
                <td className="p-2 text-end">
                  <span className="font-bold">{fmtMoney(b.collected, cur)}</span>
                  <div className="text-slate-500">
                    {b.collectedNote === 'DIRECT' ? (ar ? 'نقدي — خزنة الرحلات' : 'Cash — tours safe')
                      : b.collectedNote === 'CREDIT_APPROVED' ? (ar ? 'من رصيد الضيف (معتمد)' : 'Guest credit (approved)')
                      : b.collectedNote === 'CREDIT_PENDING' ? (ar ? 'رصيد ضيف — بانتظار الاعتماد' : 'Guest credit — pending approval')
                      : b.folio ? (ar ? `على الفاتورة: مدفوع ${fmtMoney(b.folio.collected, b.folio.currency)} من ${fmtMoney(b.folio.total, b.folio.currency)}` : `On folio: paid ${fmtMoney(b.folio.collected, b.folio.currency)} of ${fmtMoney(b.folio.total, b.folio.currency)}`)
                      : (ar ? 'على الفاتورة' : 'On folio')}
                  </div>
                </td>
                <td className="p-2 text-end font-bold text-red-600">{fmtMoney(b.due, cur)}</td>
                <td className="p-2 text-end">{fmtMoney(b.settled, cur)}</td>
                <td className="p-2">
                  <span className={`px-2 py-0.5 rounded-full font-bold ${b.settlementStatus === 'SETTLED' ? 'bg-emerald-100 text-emerald-700' : b.settlementStatus === 'PARTIAL' ? 'bg-amber-100 text-amber-700' : b.settlementStatus === 'NO_DUE' ? 'bg-slate-100 text-slate-600' : 'bg-red-100 text-red-700'}`}>
                    {ar ? TOUR_SETTLE_STATUS_AR[b.settlementStatus] : TOUR_SETTLE_STATUS_EN[b.settlementStatus]}
                  </span>
                </td>
                <td className="p-2">
                  {b.due > 0 && b.supplierId !== null && (
                    <button onClick={() => openSettle(b)} className="px-2.5 py-1 rounded-lg bg-amber-500 text-slate-950 font-bold">{ar ? 'سداد' : 'Settle'}</button>
                  )}
                </td>
              </tr>
            ))}
            {(control?.rows || []).length === 0 && (
              <tr><td colSpan={10} className="p-3 text-center text-slate-500">{ar ? 'لا توجد حجوزات رحلات مطابقة' : 'No matching tour bookings'}</td></tr>
            )}
          </tbody>
        </table>
      </div>
      {settlements.length > 0 && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
          <div className="p-2.5 font-extrabold text-xs border-b">{ar ? 'سدادات الشركات الأخيرة' : 'Recent company settlements'}</div>
          <table className="w-full text-xs">
            <thead className="bg-slate-50 dark:bg-slate-800">
              <tr>
                <th className="p-2 text-start">{ar ? 'الرقم' : 'No.'}</th>
                <th className="p-2 text-start">{ar ? 'التاريخ' : 'Date'}</th>
                <th className="p-2 text-start">{ar ? 'الشركة' : 'Company'}</th>
                <th className="p-2 text-end">{ar ? 'المبلغ' : 'Amount'}</th>
                <th className="p-2 text-start">{ar ? 'الحاوية' : 'Container'}</th>
                <th className="p-2 text-start">{ar ? 'التوزيع على الحجوزات' : 'Allocated to bookings'}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {settlements.slice(0, 5).map((s) => (
                <tr key={s.id}>
                  <td className="p-2 font-mono font-bold">{s.settlementNumber}</td>
                  <td className="p-2">{s.settlementDate}</td>
                  <td className="p-2 font-semibold">{s.supplierName}</td>
                  <td className="p-2 text-end font-bold">{fmtMoney(s.amount, cur)}</td>
                  <td className="p-2">{s.containerName || '—'}</td>
                  <td className="p-2 text-slate-500">{s.allocations.map((a) => `${a.tourBookingNumber} (${fmtMoney(a.amount, cur)})`).join('، ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      </>
      )}

      {tourTab === 'report' && (
      <>
      <div className="bg-white dark:bg-slate-900 rounded-xl border p-2.5 flex flex-wrap gap-2 text-xs items-center">
        <input type="date" value={reportFrom} onChange={(e) => setReportFrom(e.target.value)} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800" title={ar ? 'من تاريخ الرحلة' : 'From tour date'} />
        <input type="date" value={reportTo} onChange={(e) => setReportTo(e.target.value)} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800" title={ar ? 'إلى تاريخ الرحلة' : 'To tour date'} />
        <select value={reportSupplier} onChange={(e) => setReportSupplier(e.target.value)} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
          <option value="">{ar ? 'كل الشركات' : 'All companies'}</option>
          {(control?.suppliers || []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <select value={reportTour} onChange={(e) => setReportTour(e.target.value)} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
          <option value="">{ar ? 'كل الرحلات' : 'All tours'}</option>
          {tours.map((t) => <option key={t.id} value={t.id}>{t.name_ar}</option>)}
        </select>
        <button onClick={() => loadReport().catch(() => undefined)} className="px-3 py-1.5 rounded-lg border font-bold">{ar ? 'تحديث' : 'Refresh'}</button>
      </div>
      {report && (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 text-xs">
            {([
              [ar ? 'إيراد الفترة' : 'Period revenue', fmtMoney(report.totals.revenue, cur), ''],
              [ar ? 'التكاليف' : 'Costs', fmtMoney(report.totals.cost, cur), 'text-red-600'],
              [ar ? 'الربح' : 'Profit', fmtMoney(report.totals.profit, cur), 'text-emerald-700'],
              [ar ? 'هامش الربح' : 'Margin', `${report.totals.marginPct}%`, ''],
              [ar ? 'حجوزات' : 'Bookings', String(report.totals.bookings), ''],
              [ar ? 'مشاركون' : 'Participants', String(report.totals.participants), '']
            ] as const).map(([label, value, cls]) => (
              <div key={label} className="bg-white dark:bg-slate-900 rounded-xl border p-2.5">
                <div className="text-slate-500">{label}</div>
                <div className={`font-extrabold text-sm ${cls}`}>{value}</div>
              </div>
            ))}
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
              <div className="p-2.5 font-extrabold text-xs border-b">{ar ? 'الربح لكل رحلة' : 'Profit per tour'}</div>
              <table className="w-full text-xs">
                <thead className="bg-slate-50 dark:bg-slate-800">
                  <tr>
                    <th className="p-2 text-start">{ar ? 'الرحلة' : 'Tour'}</th>
                    <th className="p-2 text-end">{ar ? 'إيراد' : 'Revenue'}</th>
                    <th className="p-2 text-end">{ar ? 'تكاليف' : 'Costs'}</th>
                    <th className="p-2 text-end">{ar ? 'ربح' : 'Profit'}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {report.byTour.map((r) => (
                    <tr key={r.key}>
                      <td className="p-2 font-semibold">{r.label}<div className="text-slate-500 font-normal">{r.bookings} {ar ? 'حجز' : 'bookings'} — {r.participants} {ar ? 'مشارك' : 'pax'}</div></td>
                      <td className="p-2 text-end">{fmtMoney(r.revenue, cur)}</td>
                      <td className="p-2 text-end">{fmtMoney(r.cost, cur)}</td>
                      <td className="p-2 text-end font-bold text-emerald-700">{fmtMoney(r.profit, cur)}</td>
                    </tr>
                  ))}
                  {report.byTour.length === 0 && <tr><td colSpan={4} className="p-3 text-center text-slate-500">{ar ? 'لا توجد رحلات في الفترة' : 'No tours in this period'}</td></tr>}
                </tbody>
              </table>
            </div>
            <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
              <div className="p-2.5 font-extrabold text-xs border-b">{ar ? 'الربح لكل شركة' : 'Profit per company'}</div>
              <table className="w-full text-xs">
                <thead className="bg-slate-50 dark:bg-slate-800">
                  <tr>
                    <th className="p-2 text-start">{ar ? 'الشركة' : 'Company'}</th>
                    <th className="p-2 text-end">{ar ? 'إيراد' : 'Revenue'}</th>
                    <th className="p-2 text-end">{ar ? 'تكاليف' : 'Costs'}</th>
                    <th className="p-2 text-end">{ar ? 'مسدَّد' : 'Settled'}</th>
                    <th className="p-2 text-end">{ar ? 'ربح' : 'Profit'}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {report.bySupplier.map((r) => (
                    <tr key={r.key}>
                      <td className="p-2 font-semibold">{r.label}</td>
                      <td className="p-2 text-end">{fmtMoney(r.revenue, cur)}</td>
                      <td className="p-2 text-end">{fmtMoney(r.cost, cur)}</td>
                      <td className="p-2 text-end">{fmtMoney(r.settled, cur)}</td>
                      <td className="p-2 text-end font-bold text-emerald-700">{fmtMoney(r.profit, cur)}</td>
                    </tr>
                  ))}
                  {report.bySupplier.length === 0 && <tr><td colSpan={5} className="p-3 text-center text-slate-500">{ar ? 'لا توجد شركات في الفترة' : 'No companies in this period'}</td></tr>}
                </tbody>
              </table>
            </div>
          </div>
          <div className="bg-white dark:bg-slate-900 rounded-xl border p-2.5 text-xs">
            <div className="font-extrabold mb-1">{ar ? 'مطابقة الدفتر (نفس مصدر أرقام الرحلات — لا مصدر جديد)' : 'Ledger cross-check (same source as the tour figures — no new source)'}</div>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              <span>
                {ar ? 'إيراد الدفتر (REV_TOURS)' : 'Ledger revenue (REV_TOURS)'} {fmtMoney(report.glCheck.revenueJournal, cur)} = {ar ? 'إيراد الحجوزات' : 'booking revenue'} {fmtMoney(report.glCheck.revenueBookings, cur)}
                {' — '}
                {report.glCheck.revenueDiff === 0
                  ? <span className="font-bold text-emerald-600">{ar ? 'متوازن ✓' : 'Balanced ✓'}</span>
                  : <span className="font-bold text-red-600">{ar ? `فرق ⚠ ${fmtMoney(report.glCheck.revenueDiff, cur)}` : `Difference ⚠ ${fmtMoney(report.glCheck.revenueDiff, cur)}`}</span>}
              </span>
              <span>
                {ar ? 'تكلفة مسددة في الدفتر (5102 / CC-TOURS)' : 'Settled cost in ledger (5102 / CC-TOURS)'} {fmtMoney(report.glCheck.settledJournal, cur)} = {ar ? 'سدادات مسجلة' : 'recorded settlements'} {fmtMoney(report.glCheck.settledAllocations, cur)}
                {' — '}
                {report.glCheck.settledDiff === 0
                  ? <span className="font-bold text-emerald-600">{ar ? 'متوازن ✓' : 'Balanced ✓'}</span>
                  : <span className="font-bold text-red-600">{ar ? `فرق ⚠ ${fmtMoney(report.glCheck.settledDiff, cur)}` : `Difference ⚠ ${fmtMoney(report.glCheck.settledDiff, cur)}`}</span>}
              </span>
            </div>
            <div className="text-slate-500 mt-1">
              {ar
                ? `قيود إيراد الفترة حسب تاريخ القيد: ${fmtMoney(report.glCheck.periodRevenueJournal, cur)} — قد تختلف عن إيراد الفترة حسب تاريخ الرحلة لأن القيد يُسجَّل بتاريخ الحجز.`
                : `Period revenue journals by entry date: ${fmtMoney(report.glCheck.periodRevenueJournal, cur)} — may differ from period revenue by tour date because the journal posts on the booking date.`}
            </div>
          </div>
        </>
      )}
      </>
      )}

      {settleRow && (
        <PopupModal title={ar ? `سداد شركة — ${settleRow.supplierName}` : `Settle company — ${settleRow.supplierName}`} onClose={() => setSettleRow(null)}>
          <p className="text-slate-500">
            {ar
              ? `حجز ${settleRow.tourBookingNumber} — ${settleRow.tourNameAr}: المستحق ${fmtMoney(settleRow.due, cur)} (التكلفة ${fmtMoney(settleRow.totalCost, cur)} — مسدَّد ${fmtMoney(settleRow.settled, cur)}). السداد يخرج من خزنة الرحلات بقيد متوازن، ويُوزَّع على هذا الحجز أولًا ثم على أقدم حجوزات الشركة المفتوحة.`
              : `Booking ${settleRow.tourBookingNumber} — ${settleRow.tourNameAr}: due ${fmtMoney(settleRow.due, cur)} (cost ${fmtMoney(settleRow.totalCost, cur)} — settled ${fmtMoney(settleRow.settled, cur)}). The payment leaves the tours safe with a balanced journal, allocated to this booking first, then to the company's oldest open bookings.`}
          </p>
          {settleMsg && <div className="p-2 rounded-lg bg-amber-50 text-amber-800 font-semibold">{settleMsg}</div>}
          <form onSubmit={submitSettlement} className="space-y-2">
            <label className="block">
              <span className="font-bold">{ar ? 'المبلغ' : 'Amount'}</span>
              <input type="number" min="0.01" step="0.01" max={settleRow.due} value={settleAmount} onChange={(e) => setSettleAmount(e.target.value)} className="mt-1 w-full px-2 py-1.5 rounded border bg-white dark:bg-slate-800" required />
            </label>
            <label className="block">
              <span className="font-bold">{ar ? 'حاوية الدفع (من خزنة الرحلات)' : 'Paying container (from the tours safe)'}</span>
              <select value={settleContainer} onChange={(e) => setSettleContainer(e.target.value)} className="mt-1 w-full px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
                {containersForCurrency(containers, cur).map((c) => <option key={c.id} value={c.id}>{containerLabel(c, ar)}</option>)}
              </select>
            </label>
            <label className="block">
              <span className="font-bold">{ar ? 'التاريخ' : 'Date'}</span>
              <input type="date" value={settleDate} onChange={(e) => setSettleDate(e.target.value)} className="mt-1 w-full px-2 py-1.5 rounded border bg-white dark:bg-slate-800" required />
            </label>
            <label className="block">
              <span className="font-bold">{ar ? 'ملاحظة' : 'Note'}</span>
              <input type="text" value={settleNote} onChange={(e) => setSettleNote(e.target.value)} className="mt-1 w-full px-2 py-1.5 rounded border bg-white dark:bg-slate-800" />
            </label>
            <div className="flex gap-2">
              <button className="flex-1 py-2 rounded-lg bg-amber-500 text-slate-950 font-bold">{ar ? 'تأكيد السداد' : 'Confirm settlement'}</button>
              <button type="button" onClick={() => setSettleRow(null)} className="px-4 py-2 rounded-lg border font-bold">{ar ? 'تراجع' : 'Back'}</button>
            </div>
          </form>
        </PopupModal>
      )}
    </div>
  );
};
