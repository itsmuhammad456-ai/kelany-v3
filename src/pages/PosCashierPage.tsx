import React, { useEffect, useRef, useState } from 'react';
import { UtensilsCrossed, Search, Archive, X, Check, Clock, Receipt, RotateCcw, Plus, Pause, CreditCard, User, Users, BedDouble, ShoppingBag, AlertTriangle, Volume2, VolumeX, LayoutGrid, Banknote, Star } from 'lucide-react';
import type { HotelProperty, Lang } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';
import { MethodButtons, METHOD_OPTIONS, type MethodChoice } from '../components/payments/MethodButtons';
import {
  AccountChoice, accountsFor, currenciesFor, offeredKeys,
  resolveContainerId, usePaymentMethods
} from '../components/payments/paymentHierarchy';
import { Pagination, paginate, usePagination, useViewportPerPage } from '../components/Pagination';
import { SofPaymentModal, type SofPayMethod, type SofPayResult } from '../components/SofPaymentModal';
import { PrintModal } from '../components/PrintModal';
import { errMessage } from '../lib/errors';
import { FxCurrencyPicker, usePosFx } from '../components/payments/FxCurrencyPicker';

// ===== HOTEL BUFFET / RESTAURANT CASHIER =====
// Layout copied from the "سيوف POS" cashier screenshot Muhammad sent,
// adapted to a HOTEL (not a restaurant):
// - Top bar: big search by name/code (Ctrl+K), new order, hold, open cards.
// - Right sidebar: real menu_categories from the DB (الكل + each category),
//   plus meal-period chips. No invented categories.
// - Center: item grid cards with price and stock (الرصيد) + low-stock ⚠.
// - Left order panel: a ROOM/GUEST card (room + guest + folio due) or a
//   "عميل عام" walk-in card; order type (غرفة / تيك أواي / دليفري);
//   draft lines with +/-, subtotal, discount, cost, profit, VAT checkbox
//   (opt-in only, default off), big grand total, Hold (F9) and big green
//   Pay button (F10). Closed cards go to the archive, never deleted.
// Backend is unchanged: pos_orders, ROOM_CHARGE folio posting, journals,
// recipe deduction and /api/fb/cards are reused as-is. The server computes
// every total; the draft numbers here are only a live preview.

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

type PosLine = { menu_item_id: number; quantity: number; unit_price: number; line_total: number; name_ar: string; name_en: string };
type PosOrder = {
  id: number; order_number: string; order_type: string; subtotal: number; discount_amount: number;
  tax_amount: number; total_amount: number; payment_status: string; is_archived: number;
  archived_at: string | null; created_at: string; lines: PosLine[];
  // Per-order payments (migration 017): approved/pending payments
  // linked to THIS order only — derived server-side, never stored.
  paid_amount?: number; pending_amount?: number;
};
type BuffetLine = {
  orderNumber: string; orderId: number; orderDate: string; itemNameAr: string; itemNameEn: string;
  quantity: number; unitPrice: number; lineTotal: number; archived: boolean;
};
type LastFbOrder = { orderNumber: string; totalAmount: number; createdAt: string; lines: Array<{ menuItemId: number; nameAr: string; nameEn: string; quantity: number }> };
type PosCard = {
  bookingId: number; bookingNumber: string; guestNameAr: string; rooms: string[]; inHouse: boolean;
  orders: PosOrder[]; openOrders: PosOrder[]; archivedOrders: PosOrder[];
  // Latest confirmed order — the «تكرار آخر طلب» button copies it.
  // Null when the guest has never ordered (button disabled then).
  lastOrder: LastFbOrder | null;
  buffetLines: BuffetLine[]; buffetSubtotal: number; buffetDiscount: number; buffetTax: number;
  openSubtotal: number; openDiscount: number; openTax: number; openTotal: number;
  archivedTotal: number; fbTotal: number; paid: number; folioDue: number; folioServicesTotal: number;
};
type MenuCategory = { id: number; name_ar: string; name_en: string; sort_order: number };
type MenuItem = {
  id: number; code: string; category_id: number | null; name_ar: string; name_en: string;
  meal_period: string; sale_price: number; cost_price: number;
  stock_available: number | null; low_stock?: boolean;
  item_type?: string; inventory_item_id?: number | null; stock_qty_per_sale?: number;
};
// ===== Expanded Buffet management (migration 012) =====
type RecipeIngredient = { inventory_item_id: number; quantity: number; name_ar: string; name_en: string; uom: string; avg_cost: number };
type ManageMenuItem = MenuItem & {
  category_name_ar?: string; linked_item_name_ar?: string; linked_item_uom?: string;
  ingredients: RecipeIngredient[]; recipe_cost: number | null; cost: number; margin: number; profit: number;
};
type StockLocation = { warehouse_id: number; warehouse_name_ar: string; warehouse_code: string; quantity: number };
type StockItem = {
  id: number; sku: string; name_ar: string; name_en: string; uom: string; reorder_level: number;
  avg_cost: number; total_qty: number; warehouse_name_ar?: string; warehouse_code?: string; category_name_ar?: string;
  pack_size: number; pack_unit: string; locations: StockLocation[]; low_stock?: boolean;
};
type ManagerData = {
  date: string; from?: string; to?: string; sales: number; cost: number; profit: number; discounts: number; ordersCount: number;
  comparison?: { from: string; to: string; sales: number; profit: number; ordersCount: number };
  methodFlow?: { cash: number; card: number; wallet: number; payroll: number; other: number; total: number };
  currencyFlow?: { baseCurrency: string; currencies: Array<{ currency: string; originalTotal: number; baseTotal: number; count: number }>; baseTotal: number };
  dueSplit: { guests: number; staff: number; credit: number; buffetDue: number; fxUnconvertedCurrencies?: string[] };
  lowStock: Array<{ warehouse_id: number; warehouse_name_ar: string; warehouse_code: string; item_id: number; sku: string; name_ar: string; uom: string; reorder_level: number; avg_cost: number; pack_size: number; pack_unit: string; quantity: number }>;
  purchaseList: Array<{ item_id: number; name_ar: string; uom: string; total_qty: number; target_qty: number; to_buy: number; packs_to_buy: number; pack_unit: string; est_cost: number; forecast_qty?: number }>;
  forecast?: { date: string; covers: number; rooms: number; arrivals: number; boxName: string };
  bestSellers: Array<{ id: number; code: string; name_ar: string; qty_sold: number; revenue: number; cost: number; profit: number; margin: number }>;
  leastSellers: Array<{ id: number; code: string; name_ar: string; qty_sold: number; revenue: number; cost: number; profit: number; margin: number }>;
  profitPerItem: Array<{ id: number; code: string; name_ar: string; qty_sold: number; revenue: number; cost: number; profit: number; margin: number }>;
  wasteToday: { amount: number; count: number };
  currentShift: { id: number; opened_at: string; opening_cash: number; opened_by_name?: string } | null;
  pendingCounts: number;
};
type StockCountRow = {
  id: number; item_id: number; warehouse_id: number; system_qty: number; counted_qty: number; difference: number;
  status: string; item_name_ar: string; uom: string; warehouse_name_ar: string; counted_by_name?: string; created_at: string;
};
type FbExceptionData = {
  from: string; to: string;
  voidsByUser: Array<{ user_name: string; count: number; amount: number }>;
  voidsList: Array<{ order_number: string; total_amount: number; void_reason: string; archived_at: string; user_name: string }>;
  discountsByUser: Array<{ user_name: string; count: number; amount: number; bigCount: number }>;
  shiftsByUser: Array<{ user_name: string; count: number; shortage: number; overage: number }>;
};
type FbShiftRow = {
  id: number; opened_at: string; closed_at: string | null; opening_cash: number; counted_cash: number | null;
  expected_cash: number | null; difference: number | null; status: string; opened_by_name?: string; closed_by_name?: string;
  methodBreakdown?: { cash?: { in: number; out: number; net: number }; card?: { in: number }; wallet?: { in: number } } | null;
};
type CheckedOutDueRow = {
  bookingId: number; bookingNumber: string; guestNameAr: string; phone: string; rooms: string;
  checkedOutOn: string; openOrders: number; total: number; paid: number; pending: number; remaining: number; oldestOrder: string;
};
type CheckedOutDueData = {
  from: string; to: string; currency: string; guests: CheckedOutDueRow[]; totalRemaining: number; guestCount: number;
};
type StaffOrder = { id: number; order_number: string; total_amount: number; payment_status: string; staff_pay_status: string; created_at: string; items_summary?: string };
// ===== Credit-customer cards (migration 013) =====
// A walk-in sitting in reception with his own card: orders accumulate
// on it, he pays when he leaves. total/paid/remaining are computed
// server-side (orders − payments), never stored.
type CreditPayment = { id: number; amount: number; payment_method: string; created_at: string };
type CreditCard = {
  id: number; nameAr: string; phone: string; status: 'OPEN' | 'CLOSED'; openedAt: string; closedAt: string | null; notes: string;
  creditLimit: number;
  total: number; paid: number; remaining: number; orders: PosOrder[]; payments: CreditPayment[];
};
type StaffAccount = {
  id: number; employee_code: string; full_name: string; department: string; job_title: string; is_active: number;
  total: number; paid: number; remaining: number; orders: StaffOrder[];
  payments: { id: number; amount: number; payment_method: string; created_at: string }[];
};
type TreasuryData = {
  buffetWallet: { id: number; code: string; nameAr: string; balance: number; currency: string } | null;
  hotelTreasury: { id: number; code: string; nameAr: string; balance: number; currency: string } | null;
  buffetDue: number; staffDue: number; openRoomBuffet: number; creditDue: number; hotelDue: number | null;
  fxUnconvertedCurrencies?: string[];
  currencyFlowToday?: { baseCurrency: string; currencies: Array<{ currency: string; originalTotal: number; baseTotal: number; count: number }>; baseTotal: number };
  settlements: { id: number; settlement_number: string; from_name_ar: string; to_name_ar: string; amount: number; created_at: string }[];
};
type FbLogRow = { id: number; log_date: string; operation_type: string; reference_number: string; amount: number; description_ar: string; employee_name?: string };
// ===== Beep sound (Web Audio, no audio file) =====
// Short beep when an item is added / a barcode is scanned, a two-tone
// beep when payment succeeds, a low warning beep when an item is out of
// stock. Mute is persisted per cashier device in localStorage.
const BEEP_MUTED_KEY = 'kelany-pos-beep-muted-v1';
function playBeep(kind: 'add' | 'success' | 'warn', audioCtx: AudioContext | null, muted: boolean): AudioContext | null {
  if (muted) return audioCtx;
  try {
    const ctx = audioCtx ?? new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
    const now = ctx.currentTime;
    const tone = (freq: number, start: number, dur: number) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.12, now + start);
      gain.gain.exponentialRampToValueAtTime(0.001, now + start + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + start);
      osc.stop(now + start + dur + 0.02);
    };
    if (kind === 'add') tone(880, 0, 0.07);
    else if (kind === 'success') { tone(880, 0, 0.09); tone(1318, 0.1, 0.12); }
    else tone(220, 0, 0.18);
    return ctx;
  } catch {
    return audioCtx;
  }
}

type HeldDraft = { key: string; label: string; cart: Record<number, number>; discount: string; taxChecked: boolean };

// Held drafts survive a page refresh on this cashier device: they are
// saved in the browser (localStorage) under this key, and restored when
// the cashier screen opens again. Nothing is posted to the folio or the
// accounts until the cashier resumes a draft and submits it.
const HELD_DRAFTS_KEY = 'kelany-pos-held-drafts-v1';
function loadHeldDrafts(): HeldDraft[] {
  try {
    const raw = localStorage.getItem(HELD_DRAFTS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((d): d is Record<string, unknown> => !!d && typeof d === 'object')
      .map((d) => ({
        key: String(d.key || ''),
        label: String(d.label || ''),
        cart: Object.fromEntries(
          Object.entries((d.cart as Record<string, unknown>) || {})
            .map(([k, v]) => [Number(k), Number(v) || 0] as const)
            .filter(([, v]) => v > 0)
        ),
        discount: String(d.discount || ''),
        taxChecked: !!d.taxChecked,
      }))
      .filter((d) => d.key && Object.keys(d.cart).length > 0);
  } catch {
    return [];
  }
}
// ===== Staff account card — one card per employee (total / paid /
// remaining + recent orders), exactly like the guest room cards. Used
// both in the Cards tab ("كروت الموظفين") and in the Staff Accounts tab.
const StaffAccountCard: React.FC<{
  acc: StaffAccount;
  ar: boolean;
  cur: string;
  onOrder: (acc: StaffAccount) => void;
  onCollect: (acc: StaffAccount) => void;
  onSettle: (employeeId: number) => void;
  onPayOrder?: (acc: StaffAccount, order: StaffOrder) => void;
}> = ({ acc: a, ar, cur, onOrder, onCollect, onSettle, onPayOrder }) => (
  <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 text-xs space-y-2">
    <div className="flex items-start justify-between gap-2">
      <div className="font-extrabold text-sm flex items-center gap-1.5"><User className="w-4 h-4 text-violet-500" />{a.full_name}</div>
      <span className="text-slate-500">{a.employee_code} • {a.department}</span>
    </div>
    <div className="grid grid-cols-3 gap-2 text-center">
      <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800"><div className="text-slate-500">{ar ? 'الإجمالي' : 'Total'}</div><div className="font-extrabold">{fmtMoney(a.total, cur)}</div></div>
      <div className="p-2 rounded-lg bg-emerald-50 dark:bg-emerald-900/20"><div className="text-slate-500">{ar ? 'مدفوع' : 'Paid'}</div><div className="font-extrabold text-emerald-700 dark:text-emerald-300">{fmtMoney(a.paid, cur)}</div></div>
      <div className="p-2 rounded-lg bg-amber-50 dark:bg-amber-900/20"><div className="text-slate-500">{ar ? 'المتبقي' : 'Remaining'}</div><div className="font-extrabold text-amber-700 dark:text-amber-300">{fmtMoney(a.remaining, cur)}</div></div>
    </div>
    {a.orders.slice(0, 5).map((o) => (
      <div key={o.id} className="flex justify-between items-center gap-2 p-1.5 rounded bg-slate-50 dark:bg-slate-800">
        <span>{o.order_number} • {o.created_at} • {o.items_summary || ''}</span>
        <span className="flex items-center gap-2">
          <b>{fmtMoney(o.total_amount, cur)}</b>
          {o.staff_pay_status === 'ON_ACCOUNT' && onPayOrder && (
            <button onClick={() => onPayOrder(a, o)} className="px-2 py-0.5 rounded border text-emerald-600 font-bold">{ar ? 'ادفع' : 'Pay'}</button>
          )}
        </span>
      </div>
    ))}
    <div className="flex gap-2">
      <button onClick={() => onOrder(a)} className="flex-1 py-2 rounded-lg bg-violet-600 text-white font-bold flex items-center justify-center gap-1"><Plus className="w-3.5 h-3.5" />{ar ? 'طلب جديد' : 'New Order'}</button>
      <button onClick={() => onCollect(a)} disabled={a.remaining <= 0} className="flex-1 py-2 rounded-lg bg-emerald-500 text-white font-bold disabled:opacity-40">{ar ? 'تحصيل' : 'Collect'}</button>
      <button onClick={() => onSettle(a.id)} disabled={a.remaining <= 0} className="flex-1 py-2 rounded-lg border font-bold disabled:opacity-40">{ar ? 'تسوية نهاية الشهر' : 'Month-end settle'}</button>
    </div>
  </div>
);

type CashBoxLite = { id: number; code: string; name_ar: string; name_en: string; box_type: string; provider?: string; kind?: string; parent_box_id?: number | null; department?: string };

const MEAL_PERIODS = ['ALL', 'BREAKFAST', 'LUNCH', 'DINNER', 'DRINKS'] as const;
const MEAL_AR: Record<string, string> = { ALL: 'كل الوجبات', BREAKFAST: 'فطار', LUNCH: 'غداء', DINNER: 'عشاء', DRINKS: 'مشروبات' };

export const FbPage: React.FC<{
  lang: Lang; property: HotelProperty | null; refreshSignal: number;
  /** When set (from a booking card's "open buffet card" link), the card
      for this booking opens automatically once the cards load. */
  focusBookingId?: number | null;
  onClearFocusBooking?: () => void;
}> = ({
  lang,
  property,
  refreshSignal,
  focusBookingId,
  onClearFocusBooking
}) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  // Payment hierarchy (FB): method + currency only; accounts resolve
  // internally from /api/payment-methods?department=FB.
  const { methods: payMethods, error: payMethodsError } = usePaymentMethods('FB');
  const fbMethodOptions = offeredKeys(payMethods)
    .filter((k) => k !== 'CORPORATE_AR' && currenciesFor(payMethods, k).includes(cur.toUpperCase()));
  // POS tax is opt-in only: the server charges it only when the hotel
  // enabled pos_tax_enabled in Settings — the UI mirrors that exactly,
  // and the per-order VAT box defaults to OFF.
  const posTaxEnabled = property?.pos_tax_enabled === 1;
  const taxRate = property?.tax_rate || 0;

  const [menu, setMenu] = useState<MenuItem[]>([]);
  const [categories, setCategories] = useState<MenuCategory[]>([]);
  const [cards, setCards] = useState<PosCard[]>([]);
  const [walkInOrders, setWalkInOrders] = useState<PosOrder[]>([]);
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<number | 'ALL'>('ALL');
  const [mealFilter, setMealFilter] = useState<string>('ALL');
  // Orders are split into two separate entries (Muhammad's request):
  // 'order-guest' = guest orders on room cards, 'order-staff' = staff &
  // manager orders on staff cards. Each has its own icon, its own
  // picker and its own cards — never mixed in one screen.
  const [tab, setTab] = useState<'cards' | 'order-guest' | 'order-staff' | 'archive' | 'menu' | 'stock' | 'staff' | 'treasury' | 'log' | 'manager'>('cards');
  const [showCostProfit, setShowCostProfit] = useState(false);
  const [mgmtOpen, setMgmtOpen] = useState(false);
  // One card's order list expanded at a time (audit §4) — collapsed
  // cards show only the count, so the grid stays calm.
  const [expandedCard, setExpandedCard] = useState<number | null>(null);
  // Expanded Buffet management data (migration 012): loaded lazily when
  // a management tab opens, so the cashier stays fast.
  const [manageItems, setManageItems] = useState<ManageMenuItem[]>([]);
  const [stockItems, setStockItems] = useState<StockItem[]>([]);
  const [warehouses, setWarehouses] = useState<{ id: number; code: string; name_ar: string }[]>([]);
  const [employees, setEmployees] = useState<{ id: number; employee_code: string; full_name: string; department: string; job_title: string; is_active: number }[]>([]);
  const [staffAccounts, setStaffAccounts] = useState<StaffAccount[]>([]);
  const [treasury, setTreasury] = useState<TreasuryData | null>(null);
  const [logRows, setLogRows] = useState<FbLogRow[]>([]);
  const [menuModal, setMenuModal] = useState<null | { item?: ManageMenuItem }>(null);
  const [recipeModal, setRecipeModal] = useState<null | { item: ManageMenuItem }>(null);
  const [stockModal, setStockModal] = useState<null | { item: StockItem }>(null);
  const [staffPayModal, setStaffPayModal] = useState<null | { acc: StaffAccount; order?: StaffOrder }>(null);
  const [cardDetails, setCardDetails] = useState<null | PosCard>(null);
  // Credit-customer cards (migration 013).
  const [creditCards, setCreditCards] = useState<CreditCard[]>([]);
  // QA0101 (perf): the archive (closed room cards + closed credit
  // cards) grows forever — load only the most recent 100 of each by
  // default and let the archive tab load more on demand. Open and
  // in-house cards are never capped server-side.
  const archiveLimitRef = useRef(100);
  const [archiveTotals, setArchiveTotals] = useState<{ archived: number; closedCredit: number } | null>(null);
  const [creditModal, setCreditModal] = useState(false);
  const [creditForm, setCreditForm] = useState({ name: '', phone: '', notes: '', creditLimit: '' });
  const [creditPayModal, setCreditPayModal] = useState<null | { card: CreditCard; order?: PosOrder }>(null);
  // Per-order pay (migration 017): pay ONE guest order now, defer the rest.
  const [orderPayModal, setOrderPayModal] = useState<null | { card: PosCard; order: PosOrder }>(null);
  /** Guest credit of the staying guest on the order-pay card
   *  (migration 041) — null until the booking detail answers, or when
   *  the user may not see this guest (403 hides the option). */
  const [orderGuestCredit, setOrderGuestCredit] = useState<null | { available: number }>(null);
  // Card pay: pay the card's BUFFET remaining (Sof-style window) — the
  // server splits it FIFO over the card's open orders.
  const [cardPayModal, setCardPayModal] = useState<null | { card: PosCard; allocations?: Array<{ orderId: number; amount: number }> | null }>(null);
  // P2-1 — FIFO override editor: which orders this card payment covers.
  // Default = every open order at its full remaining (FIFO on the
  // server); the cashier unchecks / edits amounts to skip a disputed
  // order and pay the others.
  const [allocEditor, setAllocEditor] = useState<null | { card: PosCard; rows: Array<{ orderId: number; orderNumber: string; remaining: number; checked: boolean; amount: number }> }>(null);
  // Receipt shown (Kelany PrintModal) after a "confirm & print" payment.
  const [receipt, setReceipt] = useState<null | {
    title: string; lines: Array<{ label: string; value: string }>; total: number; paid: number; change: number; remainingAfter: number;
  }>(null);
  const [creditDetails, setCreditDetails] = useState<null | CreditCard>(null);
  // Kitchen ticket (KOT, P1-2): printed on submit for charge/on-account
  // orders; direct-pay orders show the receipt instead (one modal at a
  // time — the KOT can be reprinted from the card / archive anytime).
  const [kotModal, setKotModal] = useState<null | { orderId: number; orderNumber: string; label: string; lines: Array<{ name: string; qty: number; total: number }> }>(null);
  const openKot = async (orderId: number) => {
    try {
      const d = await apiFetch<{ order: PosOrder & { lines: PosLine[]; guest_name_ar?: string; credit_name?: string; staff_name?: string; booking_number?: string } }>(`/api/fb/orders/${orderId}`);
      setKotModal({
        orderId,
        orderNumber: d.order.order_number,
        label: String(d.order.guest_name_ar || d.order.credit_name || d.order.staff_name || d.order.booking_number || ''),
        lines: d.order.lines.map((l) => ({ name: ar ? l.name_ar : l.name_en, qty: Number(l.quantity), total: Number(l.line_total) }))
      });
    } catch (err) {
      setMsg(errMessage(err));
    }
  };
  const startKotPrep = async () => {
    if (!kotModal) return;
    try {
      await apiFetch(`/api/fb/orders/${kotModal.orderId}/kot`, { method: 'PATCH', body: JSON.stringify({ status: 'PREPARING' }) });
      setMsg(ar ? `تذكرة المطبخ ${kotModal.orderNumber}: بدأ التحضير` : `Kitchen ticket ${kotModal.orderNumber}: preparing`);
      setKotModal(null);
      await load();
    } catch (err) {
      setMsg(errMessage(err));
    }
  };
  // Partial refund (P2-10): return part of what was collected for an
  // order. The server caps it at the collected amount minus refunds
  // already approved/pending, and the refund itself is a REFUND
  // payment pending manager approval — cash leaves the FB box only
  // when the manager approves, and the folio due rises again.
  const [refundModal, setRefundModal] = useState<null | { order: PosOrder; max: number }>(null);
  const [refundForm, setRefundForm] = useState({ amount: '', reason: '' });
  const [refundMethodKey, setRefundMethodKey] = useState('CASH');
  const [refundChosenAccount, setRefundChosenAccount] = useState<number | null>(null);
  const refundContainerId = resolveContainerId(payMethods, refundMethodKey, cur, refundChosenAccount);
  const openRefund = (order: PosOrder) => {
    const max = order.payment_status === 'PAID_DIRECT'
      ? Number(order.total_amount || 0)
      : Math.max(0, Number(order.paid_amount || 0));
    setRefundForm({ amount: String(max), reason: '' }); setRefundMethodKey('CASH'); setRefundChosenAccount(null);
    setRefundModal({ order, max });
  };
  const saveRefund = async () => {
    if (!refundModal) return;
    const amt = Number(refundForm.amount || 0);
    if (!(amt > 0)) { setMsg(ar ? 'أدخل مبلغ الاسترداد' : 'Enter the refund amount'); return; }
    if (!refundForm.reason.trim()) { setMsg(ar ? 'الاسترداد يحتاج سبباً' : 'A refund needs a reason'); return; }
    const method = METHOD_OPTIONS.find((o) => o.key === refundMethodKey)?.method || 'CASH';
    try {
      const r = await apiFetch<{ amount: number; refundableAfter: number }>(`/api/fb/orders/${refundModal.order.id}/refund`, {
        method: 'POST', idempotent: true,
        body: JSON.stringify({ amount: amt, reason: refundForm.reason.trim(), containerId: refundContainerId || undefined, paymentMethod: method })
      });
      setMsg(ar ? `تم تسجيل استرداد ${fmtMoney(r.amount, cur)} لطلب ${refundModal.order.order_number} — بانتظار اعتماد المدير، القابل للاسترداد بعده ${fmtMoney(r.refundableAfter, cur)}` : `Refund of ${fmtMoney(r.amount, cur)} recorded for order ${refundModal.order.order_number} — pending manager approval, refundable after it ${fmtMoney(r.refundableAfter, cur)}`);
      setRefundModal(null);
      await load();
    } catch (err) {
      setMsg(errMessage(err));
    }
  };  const [editOrderModal, setEditOrderModal] = useState<null | { order: PosOrder }>(null);
  const [editLines, setEditLines] = useState<Record<number, number>>({});
  const openEditOrder = (order: PosOrder) => {
    setEditLines(Object.fromEntries(order.lines.map((l) => [l.menu_item_id, Number(l.quantity)])));
    setEditOrderModal({ order });
  };
  const saveEditOrder = async () => {
    if (!editOrderModal) return;
    const items = Object.entries(editLines)
      .filter(([, q]) => q > 0)
      .map(([menuItemId, quantity]) => ({ menuItemId: Number(menuItemId), quantity }));
    if (items.length === 0) { setMsg(ar ? 'لا يمكن أن يكون الطلب فارغاً — ألغِ الطلب بدلاً من ذلك' : 'An order cannot be empty — void it instead'); return; }
    try {
      const r = await apiFetch<{ totalAmount: number; oldTotal: number }>(`/api/fb/orders/${editOrderModal.order.id}`, {
        method: 'PATCH', idempotent: true, body: JSON.stringify({ items })
      });
      setMsg(ar ? `تم تعديل الطلب ${editOrderModal.order.order_number}: الإجمالي من ${fmtMoney(r.oldTotal, cur)} إلى ${fmtMoney(r.totalAmount, cur)}` : `Order ${editOrderModal.order.order_number} edited: total from ${fmtMoney(r.oldTotal, cur)} to ${fmtMoney(r.totalAmount, cur)}`);
      setEditOrderModal(null);
      await load();
    } catch (err) {
      setMsg(errMessage(err));
    }
  };
  const [creditFilter, setCreditFilter] = useState<'ALL' | 'OPEN' | 'CLOSED'>('ALL');
  const [staffPayMode, setStaffPayMode] = useState<'PAY_NOW' | 'ON_ACCOUNT'>('ON_ACCOUNT');
  // Management popup form state.
  const [menuForm, setMenuForm] = useState({ code: '', nameAr: '', nameEn: '', categoryId: '', mealPeriod: 'ALL', salePrice: '', costPrice: '', itemType: 'RECIPE', inventoryItemId: '', stockQtyPerSale: '1' });
  const [recipeRows, setRecipeRows] = useState<{ inventoryItemId: string; quantity: string }[]>([]);
  const [stockForm, setStockForm] = useState({ warehouseId: '', movementType: 'RECEIPT', quantity: '', unitCost: '', notes: '' });
  const [settleMode, setSettleMode] = useState<'CASH' | 'PAYROLL'>('CASH');
  const [settleMethodKey, setSettleMethodKey] = useState('CASH');
  const [settleChosenAccount, setSettleChosenAccount] = useState<number | null>(null);
  const settleContainerId = resolveContainerId(payMethods, settleMethodKey, cur, settleChosenAccount);
  const [fbSettleForm, setFbSettleForm] = useState({ amount: '', notes: '' });
  // Manager daily view + stock counts + shifts + external purchases.
  const [managerData, setManagerData] = useState<ManagerData | null>(null);
  // Manager date range + exception report + shift history (P1-6/7/8).
  const [mgrFrom, setMgrFrom] = useState('');
  const [mgrTo, setMgrTo] = useState('');
  const [exceptions, setExceptions] = useState<FbExceptionData | null>(null);
  const [shiftHistory, setShiftHistory] = useState<FbShiftRow[]>([]);
  const [zReport, setZReport] = useState<null | FbShiftRow>(null);
  // P2-4 — checked-out guests who still owe buffet money.
  const [checkedOutDue, setCheckedOutDue] = useState<CheckedOutDueData | null>(null);
  const [stockCounts, setStockCounts] = useState<StockCountRow[]>([]);
  const [transferModal, setTransferModal] = useState<null | { item: StockItem }>(null);
  const [countModal, setCountModal] = useState<null | { item: StockItem; warehouseId: number }>(null);
  const [countQty, setCountQty] = useState('');
  const [transferForm, setTransferForm] = useState({ fromWarehouseId: '', toWarehouseId: '', quantity: '' });
  const [extPurchaseModal, setExtPurchaseModal] = useState<null | { item: ManageMenuItem }>(null);
  const [extPurchaseForm, setExtPurchaseForm] = useState({ description: '', supplierName: '', quantity: '1', unitCost: '' });
  const [shiftModal, setShiftModal] = useState<null | { kind: 'open' | 'close' }>(null);
  const [stockPacks, setStockPacks] = useState('');
  const [shiftCash, setShiftCash] = useState('');
  const [voidModal, setVoidModal] = useState<null | { order: PosOrder }>(null);
  const [voidReason, setVoidReason] = useState('');
  // Discount reason per draft (manager control: a discount needs a
  // reason; above 10% it needs a manager — enforced server-side too).
  const [discountReasons, setDiscountReasons] = useState<Record<string, string>>({});
  const [cardFilter, setCardFilter] = useState<'ALL' | 'ACTIVE' | 'PAID' | 'UNCOLLECTED'>('ALL');
  const [cardsView, setCardsView] = useState<'guests' | 'credit' | 'staff'>('guests');
  // Archive sub-view (room cards / walk-ins / credit) + menu-tab search.
  const [archiveView, setArchiveView] = useState<'rooms' | 'walkin' | 'credit'>('rooms');
  const [menuSearch, setMenuSearch] = useState('');
  const [beepMuted, setBeepMuted] = useState(() => {
    try { return localStorage.getItem(BEEP_MUTED_KEY) === '1'; } catch { return false; }
  });
  const audioCtxRef = useRef<AudioContext | null>(null);
  const beep = (kind: 'add' | 'success' | 'warn') => {
    audioCtxRef.current = playBeep(kind, audioCtxRef.current, beepMuted);
  };
  useEffect(() => {
    try { localStorage.setItem(BEEP_MUTED_KEY, beepMuted ? '1' : '0'); } catch { /* ignore */ }
  }, [beepMuted]);
  const [activeKey, setActiveKey] = useState('walkin');
  const [carts, setCarts] = useState<Record<string, Record<number, number>>>({});
  const [discounts, setDiscounts] = useState<Record<string, string>>({});
  const [taxChecked, setTaxChecked] = useState<Record<string, boolean>>({});
  const [held, setHeld] = useState<HeldDraft[]>(loadHeldDrafts);
  const [orderMode, setOrderMode] = useState<'ROOM' | 'TAKEAWAY' | 'DELIVERY'>('ROOM');
  const [customerName, setCustomerName] = useState('');
  // Cash destination for direct-pay / walk-in orders (migration 011):
  // defaults to the FB sub-box (CB-FB) when it exists, else the
  // front-desk box (CB-FD), else the first cash box. Room-charge orders
  // still post to the room card's folio — this selector only picks
  // where walk-in cash actually lands.
  const [cashBoxes, setCashBoxes] = useState<CashBoxLite[]>([]);
  // cashBoxId is kept ONLY for the buffet shift drawer (not a payment).
  const [cashBoxId, setCashBoxId] = useState<number | null>(null);
  // Direct buffet pay is سداد نقدي only (server rule) into the FB
  // safe; the employee picks the currency only — from the endpoint's
  // CASH/FB link — and the account resolves internally.
  const directFx = usePosFx(cur);
  const [directCurrency, setDirectCurrency] = useState(cur);
  const [directTendered, setDirectTendered] = useState('');
  const [directStaleConfirmed, setDirectStaleConfirmed] = useState(false);
  const directCurrencies = currenciesFor(payMethods, 'CASH');
  const containerId = resolveContainerId(payMethods, 'CASH', directCurrency);
  // External purchase pays out by method (cash default), base currency.
  const [extMethodKey, setExtMethodKey] = useState('CASH');
  const [extChosenAccount, setExtChosenAccount] = useState<number | null>(null);
  const extContainerId = resolveContainerId(payMethods, extMethodKey, cur, extChosenAccount);
  const [msg, setMsg] = useState('');
  const [cardModal, setCardModal] = useState<null | { kind: 'close' | 'reopen'; card: PosCard }>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const discountRef = useRef<HTMLInputElement>(null);
  const didInit = React.useRef(false);

  const load = async () => {
    const [mRes, cRes, bRes] = await Promise.all([
      apiFetch<{ categories: MenuCategory[]; items: MenuItem[] }>('/api/fb/menu'),
      // QA31 (perf): compact cards — open/archived/buffetLines/lastOrder
      // repeat `orders` on the wire (7MB at 3.2k orders); derive them
      // here with the server's exact definitions instead.
      apiFetch<{ cards: Array<Omit<PosCard, 'openOrders' | 'archivedOrders' | 'buffetLines' | 'lastOrder'>>; walkInOrders: PosOrder[]; creditCards?: CreditCard[]; archivedCardsTotal?: number; closedCreditTotal?: number }>(`/api/fb/cards?compact=1&archiveLimit=${archiveLimitRef.current}`).then((r) => ({
        ...r,
        cards: r.cards.map((c): PosCard => {
          const last = c.orders.length > 0 ? c.orders[c.orders.length - 1] : null;
          return {
            ...c,
            openOrders: c.orders.filter((o) => !o.is_archived),
            archivedOrders: c.orders.filter((o) => o.is_archived),
            lastOrder: last
              ? {
                  orderNumber: last.order_number,
                  totalAmount: Number(last.total_amount || 0),
                  createdAt: last.created_at,
                  lines: last.lines.map((l) => ({
                    menuItemId: l.menu_item_id,
                    nameAr: l.name_ar,
                    nameEn: l.name_en,
                    quantity: Number(l.quantity || 0)
                  }))
                }
              : null,
            buffetLines: c.orders.flatMap((o) =>
              o.lines.map((l) => ({
                orderNumber: o.order_number,
                orderId: o.id,
                orderDate: o.created_at,
                itemNameAr: l.name_ar,
                itemNameEn: l.name_en,
                quantity: l.quantity,
                unitPrice: l.unit_price,
                lineTotal: l.line_total,
                archived: !!o.is_archived
              }))
            )
          };
        })
      })),
      apiFetch<{ boxes: CashBoxLite[] }>('/api/cash/boxes').catch(() => ({ boxes: [] as CashBoxLite[] }))
    ]);
    setMenu(mRes.items);
    setCategories(mRes.categories);
    setCards(cRes.cards);
    setWalkInOrders(cRes.walkInOrders);
    setCreditCards(cRes.creditCards || []);
    if (typeof cRes.archivedCardsTotal === 'number' && typeof cRes.closedCreditTotal === 'number') {
      setArchiveTotals({ archived: cRes.archivedCardsTotal, closedCredit: cRes.closedCreditTotal });
    }
    if (bRes.boxes.length > 0) {
      setCashBoxes(bRes.boxes);
      setCashBoxId((prev) => {
        if (prev && bRes.boxes.some((b) => b.id === prev)) return prev;
        const fb = bRes.boxes.find((b) => b.code === 'CB-FB');
        const fd = bRes.boxes.find((b) => b.code === 'CB-FD');
        const firstCash = bRes.boxes.find((b) => (b.kind || (b.provider ? 'WALLET' : b.box_type)) === 'CASH');
        return (fb || fd || firstCash || bRes.boxes[0]).id;
      });
    }
    if (!didInit.current) {
      didInit.current = true;
      const firstOpen = cRes.cards.find((c) => c.openOrders.length > 0 || c.inHouse);
      if (firstOpen) setActiveKey(`booking:${firstOpen.bookingId}`);
    }
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  // Open a buffet card from a booking card's "open buffet card" link:
  // once the cards load, show that booking's card details.
  const handledFocusRef = useRef<number | null>(null);
  useEffect(() => {
    if (!focusBookingId) return;
    if (handledFocusRef.current === focusBookingId) return;
    const target = cards.find((c) => c.bookingId === focusBookingId);
    if (!target) return;
    handledFocusRef.current = focusBookingId;
    setTab('cards');
    setCardsView('guests');
    setCardDetails(target);
    onClearFocusBooking?.();
  }, [focusBookingId, cards, onClearFocusBooking]);

  // P2-8 — quick picks: today's most-ordered items, one tap to add.
  const [quickPicks, setQuickPicks] = useState<Array<{ id: number; qtyToday: number }>>([]);
  const loadQuickPicks = async () => {
    try {
      const r = await apiFetch<{ picks: Array<{ id: number; qtyToday: number }> }>('/api/fb/quick-picks');
      setQuickPicks(r.picks);
    } catch { /* non-fatal — the grid still works without the row */ }
  };
  // Management data is loaded lazily per tab (migration 012).
  const loadManage = async () => {
    const r = await apiFetch<{ menuItems: ManageMenuItem[]; stockItems: StockItem[]; warehouses: { id: number; code: string; name_ar: string }[]; employees: typeof employees }>('/api/fb/manage');
    setManageItems(r.menuItems);
    setStockItems(r.stockItems);
    setWarehouses(r.warehouses);
    setEmployees(r.employees);
    setMenu(r.menuItems.map((m) => ({ ...m, stock_available: m.stock_available, low_stock: m.low_stock })));
  };
  const loadStaff = async () => {
    const r = await apiFetch<{ accounts: StaffAccount[] }>('/api/fb/staff');
    setStaffAccounts(r.accounts);
  };
  const loadCredit = async () => {
    const r = await apiFetch<{ creditCards: CreditCard[] }>('/api/fb/credit-customers');
    setCreditCards(r.creditCards);
  };
  // Credit-customer cards (migration 013): open a card for a walk-in
  // sitting in reception, pay it (partial allowed) when he leaves,
  // close it (only when nothing is owed — the server refuses otherwise).
  const openCreditCard = async () => {
    if (!creditForm.name.trim()) return;
    try {
      const r = await apiFetch<{ id: number; nameAr: string }>('/api/fb/credit-customers', {
        method: 'POST', idempotent: true,
        body: JSON.stringify({ name: creditForm.name.trim(), phone: creditForm.phone.trim(), notes: creditForm.notes.trim(), creditLimit: Number(creditForm.creditLimit || 0) })
      });
      setCreditForm({ name: '', phone: '', notes: '', creditLimit: '' });
      setCreditModal(false);
      setMsg(ar ? `تم فتح كارت عميل آجل للعميل ${r.nameAr} — سجّل طلباته على الكارت، ويدفع عند المغادرة` : `Credit card opened for ${r.nameAr} — record orders on the card, he pays when leaving`);
      await loadCredit();
      setActiveKey(`credit:${r.id}`);
      setTab('order-guest');
    } catch (err) {
      setMsg(errMessage(err));
    }
  };
  // Sof-style pay window result: method already mapped to a Kelany
  // container (CASH -> cash, CARD -> bank, WALLET -> wallet/InstaPay).
  // CREDIT means "defer" — the amount stays on the account, no server
  // call, exactly what Muhammad asked for (pay one order now, defer
  // another for later).
  const methodLabel = (m: SofPayMethod) =>
    m === 'CASH' ? (ar ? 'سداد نقدي' : 'Cash') : m === 'BANK_TRANSFER' ? (ar ? 'تحويل بنكي / إنستاباي' : 'Bank / InstaPay') : m === 'CARD' ? (ar ? 'بطاقة' : 'Card') : m === 'WALLET' ? (ar ? 'محفظة' : 'Wallet') : m === 'GUEST_CREDIT' ? (ar ? 'من رصيد العميل' : 'Guest credit') : (ar ? 'آجل' : 'Credit');
  const showReceipt = (title: string, lines: Array<{ label: string; value: string }>, total: number, paid: number, change: number, remainingAfter: number) =>
    setReceipt({ title, lines, total, paid, change, remainingAfter });
  // Split tender (P1-1): one Sof window can collect several lines;
  // the caller posts one payment per line, in order, each with its
  // own idempotency key. A single-method result is one line.
  const splitTenders = (r: SofPayResult) =>
    r.tenders && r.tenders.length > 0
      ? r.tenders
      : [{ method: r.method, containerId: r.containerId, amount: r.amount, currency: r.currency, originalAmount: r.originalAmount, tenderedAmount: r.tenderedAmount, staleRateConfirmed: r.staleRateConfirmed, reference: '', proofPhotoPath: '' }];
  const splitMethodsLabel = (r: SofPayResult) => splitTenders(r).map((t) => `${methodLabel(t.method)} ${t.currency && t.currency !== cur ? `${fmtMoney(t.originalAmount, t.currency)} = ` : ''}${fmtMoney(t.amount, cur)}`).join(' + ');
  // FX fields every buffet collection sends (migration 092): the
  // payment currency + tendered amount; the server freezes the rate.
  const fxBody = (t: ReturnType<typeof splitTenders>[number]) => ({
    currency: t.currency || cur,
    tenderedAmount: t.tenderedAmount ?? t.amount,
    staleRateConfirmed: t.staleRateConfirmed || undefined
  });
  // Reprint a receipt from stored rows (P1-4): the receipt exists
  // only in the moment after payment otherwise. Change is never
  // stored, so a reprint shows the stored paid/remaining only.
  const reprintOrder = async (orderId: number) => {
    try {
      const d = await apiFetch<{
        order: PosOrder & { lines: PosLine[]; order_number: string; total_amount: number; payment_status: string; guest_name_ar?: string; credit_name?: string; staff_name?: string; booking_number?: string; pay_currency?: string | null; pay_original_amount?: number | null; pay_exchange_rate?: number | null };
        folioPayments: Array<{ amount: number; status: string; direction?: string }>;
        creditPayments: Array<{ amount: number }>;
        staffPayments: Array<{ amount: number }>;
        guestCreditSpends?: Array<{ amount: number; status: string }>;
      }>(`/api/fb/orders/${orderId}`);
      const paid =
        d.folioPayments.filter((p) => p.status === 'APPROVED').reduce((s, p) => s + (p.direction === 'REFUND' ? -Number(p.amount || 0) : Number(p.amount || 0)), 0) +
        d.creditPayments.reduce((s, p) => s + Number(p.amount || 0), 0) +
        d.staffPayments.reduce((s, p) => s + Number(p.amount || 0), 0) +
        // Guest-credit spends (migration 041): approved spends paid the
        // order from the guest's balance — no cash, but the order IS paid.
        (d.guestCreditSpends || []).filter((p) => p.status === 'APPROVED').reduce((s, p) => s + Number(p.amount || 0), 0);
      const total = Number(d.order.total_amount || 0);
      const paidShown = paid > 0 ? paid : d.order.payment_status === 'PAID_DIRECT' ? total : 0;
      showReceipt(
        ar ? `إيصال بوفيه — ${d.order.order_number} (إعادة طباعة)` : `Buffet receipt — ${d.order.order_number} (reprint)`,
        [
          ...(d.order.guest_name_ar || d.order.credit_name || d.order.staff_name ? [{ label: ar ? 'العميل' : 'Customer', value: String(d.order.guest_name_ar || d.order.credit_name || d.order.staff_name) }] : []),
          ...d.order.lines.map((l) => ({ label: `${ar ? l.name_ar : l.name_en} × ${l.quantity}`, value: fmtMoney(l.line_total, cur) })),
          ...(d.order.pay_currency && d.order.pay_currency !== cur && d.order.pay_original_amount
            ? [{ label: ar ? 'الدفع' : 'Paid', value: `${fmtMoney(d.order.pay_original_amount, d.order.pay_currency)} ${ar ? 'بسعر' : 'at'} ${d.order.pay_exchange_rate} = ${fmtMoney(total, cur)}` }]
            : [])
        ],
        total, paidShown, 0, Math.max(0, Number((total - paidShown).toFixed(2)))
      );
    } catch (err) {
      setMsg(errMessage(err));
    }
  };
  const submitCreditPay = async (r: SofPayResult) => {
    if (!creditPayModal) return;
    if (r.method === 'CREDIT') {
      setCreditPayModal(null);
      setMsg(ar ? 'تم التأجيل — المبلغ باقٍ على حساب العميل الآجل' : 'Deferred — the amount stays on the credit account');
      return;
    }
    const amt = r.amount;
    try {
      let res: { remaining: number; closed: boolean } | undefined;
      for (const t of splitTenders(r)) {
        res = await apiFetch<{ remaining: number; closed: boolean }>(`/api/fb/credit-customers/${creditPayModal.card.id}/pay`, {
          method: 'POST', idempotent: true,
          body: JSON.stringify({ amount: t.amount, ...fxBody(t), containerId: t.containerId, paymentMethod: t.method, gatewayReference: t.reference || '', proofPhotoPath: t.proofPhotoPath || '', notes: '', orderId: creditPayModal.order?.id })
        });
      }
      if (!res) throw new Error('No payment recorded');
      beep('success');
      setMsg(
        res.closed
          ? `${ar ? 'تم سداد كارت العميل بالكامل وإغلاقه ونقله إلى الأرشيف' : 'Card fully paid, closed and moved to archive'}${r.change > 0 ? ` — ${ar ? 'الباقي للعميل' : 'Change to customer'} ${fmtMoney(r.change, cur)}` : ''}`
          : `${ar ? 'تم تحصيل' : 'Collected'} ${fmtMoney(amt, cur)} (${splitMethodsLabel(r)}) — ${ar ? 'المتبقي' : 'Remaining'} ${fmtMoney(res.remaining, cur)}${r.change > 0 ? ` — ${ar ? 'الباقي للعميل' : 'Change to customer'} ${fmtMoney(r.change, cur)}` : ''}`
      );
      if (r.print) {
        showReceipt(
          ar ? `إيصال تحصيل بوفيه — ${creditPayModal.card.nameAr}` : `Buffet receipt — ${creditPayModal.card.nameAr}`,
          [
            { label: ar ? 'طريقة الدفع' : 'Method', value: splitMethodsLabel(r) },
            { label: ar ? 'المتبقي على الكارت' : 'Card remaining', value: fmtMoney(res.remaining, cur) }
          ],
          creditPayModal.card.total, amt, r.change, res.remaining
        );
      }
      setCreditPayModal(null);
      await loadCredit();
    } catch (err) {
      beep('warn');
      setMsg(errMessage(err));
    }
  };
  // Per-order pay (migration 017): the guest pays ONE order now and
  // defers the others — unpaid orders simply stay in the card's
  // remaining. Partial payment of one order is allowed; the amount is
  // recorded on the folio (pending manager approval) and reduces the
  // order's remaining once approved.
  const orderRemaining = (o: PosOrder) =>
    Math.max(0, Number((o.total_amount - (o.paid_amount || 0) - (o.pending_amount || 0)).toFixed(2)));
  // Buffet-only card totals (never the room or the folio): paid =
  // APPROVED per-order payments; pending = recorded but still awaiting
  // manager approval (does NOT reduce the remaining yet).
  const buffetPaid = (c: PosCard) =>
    Number(c.orders.reduce((s, o) => s + Number(o.paid_amount || 0), 0).toFixed(2));
  const buffetPending = (c: PosCard) =>
    Number(c.orders.reduce((s, o) => s + Number(o.pending_amount || 0), 0).toFixed(2));
  // NOTE: the customer change is never shown on the card — it is a
  // momentary hint inside the payment window (and on the printed
  // receipt, built from in-memory data) and is never stored anywhere
  // (migration 020 dropped the change_amount column 019 added).
  const buffetRemaining = (c: PosCard) =>
    Math.max(0, Number((c.fbTotal - buffetPaid(c)).toFixed(2)));
  const openOrderPay = (card: PosCard, order: PosOrder) => {
    setOrderPayModal({ card, order });
    setMsg('');
    // Guest credit (migration 041): the staying guest's spendable
    // balance, so the Sof window can offer "من رصيد العميل". A 403
    // (no relation to this guest) simply hides the option.
    setOrderGuestCredit(null);
    apiFetch<{ guestCredit?: { available: number } }>(`/api/reservations/bookings/${card.bookingId}`)
      .then((d) => setOrderGuestCredit(d.guestCredit ? { available: Number(d.guestCredit.available || 0) } : null))
      .catch(() => setOrderGuestCredit(null));
  };
  const openCardPay = (card: PosCard) => {
    // P2-1: first the allocation editor (which orders this payment
    // covers) — "pay all FIFO" is one tap inside it.
    setAllocEditor({
      card,
      rows: card.openOrders
        .map((o) => ({ orderId: o.id, orderNumber: o.order_number, remaining: orderRemaining(o), checked: true, amount: orderRemaining(o) }))
        .filter((r) => r.remaining > 0)
    });
    setMsg('');
  };
  const submitOrderPay = async (r: SofPayResult) => {
    if (!orderPayModal) return;
    if (r.method === 'CREDIT') {
      setOrderPayModal(null);
      setMsg(ar ? 'تم التأجيل — الطلب باقٍ في متبقي البوفيه ويمكن دفعه لاحقاً' : 'Deferred — the order stays in the buffet remaining and can be paid later');
      return;
    }
    const amt = r.amount;
    try {
      let res: { amount: number; remainingAfter: number; pendingApproval: boolean; creditAvailableAfter?: number } | undefined;
      for (const t of splitTenders(r)) {
        res = await apiFetch<{ amount: number; remainingAfter: number; pendingApproval: boolean; creditAvailableAfter?: number }>(
          `/api/fb/orders/${orderPayModal.order.id}/pay`,
          { method: 'POST', idempotent: true, body: JSON.stringify({ amount: t.amount, ...fxBody(t), containerId: t.containerId, paymentMethod: t.method, gatewayReference: t.reference || '', proofPhotoPath: t.proofPhotoPath || '' }) }
        );
      }
      if (!res) throw new Error('No payment recorded');
      beep('success');
      const hasCreditTender = splitTenders(r).some((t) => t.method === 'GUEST_CREDIT');
      const creditNote = hasCreditTender && res.creditAvailableAfter != null
        ? (ar ? ` — المتبقي في رصيد العميل ${fmtMoney(res.creditAvailableAfter, cur)}` : ` — Guest credit left ${fmtMoney(res.creditAvailableAfter, cur)}`)
        : '';
      setMsg(
        ar
          ? `تم تسجيل دفع ${fmtMoney(amt, cur)} (${splitMethodsLabel(r)}) لطلب ${orderPayModal.order.order_number} — بانتظار اعتماد المدير، المتبقي على الطلب ${fmtMoney(res.remainingAfter, cur)}${creditNote}${r.change > 0 ? ` — الباقي للعميل ${fmtMoney(r.change, cur)}` : ''}`
          : `Recorded ${fmtMoney(amt, cur)} (${splitMethodsLabel(r)}) for order ${orderPayModal.order.order_number} — pending manager approval, remaining on the order ${fmtMoney(res.remainingAfter, cur)}${creditNote}${r.change > 0 ? ` — Change to customer ${fmtMoney(r.change, cur)}` : ''}`
      );
      if (r.print) {
        showReceipt(
          ar ? `إيصال دفع طلب بوفيه — ${orderPayModal.order.order_number}` : `Buffet order receipt — ${orderPayModal.order.order_number}`,
          [
            { label: ar ? 'النزيل' : 'Guest', value: `${orderPayModal.card.guestNameAr} • ${orderPayModal.card.rooms.join('، ')}` },
            { label: ar ? 'الطلب' : 'Order', value: orderPayModal.order.lines.map((l) => `${ar ? l.name_ar : l.name_en} × ${l.quantity}`).join('، ') },
            { label: ar ? 'طريقة الدفع' : 'Method', value: splitMethodsLabel(r) }
          ],
          orderPayModal.order.total_amount, amt, r.change, res.remainingAfter
        );
      }
      setOrderPayModal(null);
      await load();
    } catch (err) {
      beep('warn');
      setMsg(errMessage(err));
    }
  };
  // Pay the whole card's BUFFET remaining: the server splits it FIFO
  // over the card's open orders (same approval flow per order), or
  // honours the cashier's chosen allocation (P2-1) — sliced across
  // split-tender lines in order, each slice summing exactly to its
  // tender amount.
  const submitCardPay = async (r: SofPayResult) => {
    if (!cardPayModal) return;
    if (r.method === 'CREDIT') {
      setCardPayModal(null);
      setMsg(ar ? 'تم التأجيل — متبقي البوفيه باقٍ على حساب النزيل' : 'Deferred — the buffet remaining stays on the guest folio');
      return;
    }
    const amt = r.amount;
    const allocQueue = (cardPayModal.allocations || []).map((a) => ({ ...a }));
    const sliceFor = (amount: number) => {
      if (!cardPayModal.allocations) return undefined;
      const out: Array<{ orderId: number; amount: number }> = [];
      let left = Number(amount.toFixed(2));
      while (left > 0 && allocQueue.length > 0) {
        const head = allocQueue[0];
        const take = Math.min(head.amount, left);
        out.push({ orderId: head.orderId, amount: Number(take.toFixed(2)) });
        head.amount = Number((head.amount - take).toFixed(2));
        left = Number((left - take).toFixed(2));
        if (head.amount <= 0) allocQueue.shift();
      }
      return out;
    };
    try {
      let res: { amount: number; remainingAfter: number; allocations: Array<{ orderNumber: string; amount: number }>; pendingApproval: boolean } | undefined;
      const allAllocations: Array<{ orderNumber: string; amount: number }> = [];
      for (const t of splitTenders(r)) {
        const one = await apiFetch<{ amount: number; remainingAfter: number; allocations: Array<{ orderNumber: string; amount: number }>; pendingApproval: boolean }>(
          `/api/fb/cards/${cardPayModal.card.bookingId}/pay`,
          { method: 'POST', idempotent: true, body: JSON.stringify({ amount: t.amount, ...fxBody(t), containerId: t.containerId, paymentMethod: t.method, gatewayReference: t.reference || '', proofPhotoPath: t.proofPhotoPath || '', allocations: sliceFor(t.amount) }) }
        );
        allAllocations.push(...one.allocations);
        res = one;
      }
      if (!res) throw new Error('No payment recorded');
      beep('success');
      setMsg(
        ar
          ? `تم تسجيل دفع ${fmtMoney(amt, cur)} (${splitMethodsLabel(r)}) على بطاقة بوفيه ${cardPayModal.card.bookingNumber} — بانتظار اعتماد المدير، متبقي البوفيه ${fmtMoney(res.remainingAfter, cur)}${r.change > 0 ? ` — الباقي للعميل ${fmtMoney(r.change, cur)}` : ''}`
          : `Recorded ${fmtMoney(amt, cur)} (${splitMethodsLabel(r)}) on buffet card ${cardPayModal.card.bookingNumber} — pending manager approval, buffet remaining ${fmtMoney(res.remainingAfter, cur)}${r.change > 0 ? ` — Change to customer ${fmtMoney(r.change, cur)}` : ''}`
      );
      if (r.print) {
        showReceipt(
          ar ? `إيصال دفع بطاقة بوفيه — ${cardPayModal.card.bookingNumber}` : `Buffet card receipt — ${cardPayModal.card.bookingNumber}`,
          [
            { label: ar ? 'النزيل' : 'Guest', value: `${cardPayModal.card.guestNameAr} • ${cardPayModal.card.rooms.join('، ')}` },
            { label: ar ? 'طريقة الدفع' : 'Method', value: splitMethodsLabel(r) },
            ...allAllocations.map((a) => ({ label: a.orderNumber, value: fmtMoney(a.amount, cur) }))
          ],
          buffetRemaining(cardPayModal.card), amt, r.change, res.remainingAfter
        );
      }
      setCardPayModal(null);
      await load();
    } catch (err) {
      beep('warn');
      setMsg(errMessage(err));
    }
  };
  const closeCreditCard = async (card: CreditCard) => {
    try {
      await apiFetch(`/api/fb/credit-customers/${card.id}/close`, { method: 'POST' });
      setMsg(ar ? `تم إغلاق كارت العميل ${card.nameAr} ونقله إلى الأرشيف` : `Credit card for ${card.nameAr} closed and archived`);
      await loadCredit();
    } catch (err) {
      setMsg(errMessage(err));
    }
  };
  const openOrderForCredit = (card: CreditCard) => {
    setActiveKey(`credit:${card.id}`);
    setOrderMode('ROOM');
    setTab('order-guest');
    setMsg('');
  };
  const loadTreasury = async () => {
    const r = await apiFetch<TreasuryData>('/api/fb/treasury');
    setTreasury(r);
  };
  const loadLog = async () => {
    const r = await apiFetch<{ log: FbLogRow[] }>('/api/fb/log');
    setLogRows(r.log);
  };
  const loadManager = async (from?: string, to?: string) => {
    const qs = from && to ? `?from=${from}&to=${to}` : '';
    const r = await apiFetch<ManagerData>(`/api/fb/manager${qs}`);
    setManagerData(r);
  };
  const loadExceptions = async (from?: string, to?: string) => {
    const qs = from && to ? `?from=${from}&to=${to}` : '';
    const r = await apiFetch<FbExceptionData>(`/api/fb/exceptions${qs}`);
    setExceptions(r);
  };
  const loadShifts = async () => {
    const r = await apiFetch<{ shifts: FbShiftRow[] }>('/api/fb/shifts');
    setShiftHistory(r.shifts);
  };
  const loadCheckedOutDue = async (from?: string, to?: string) => {
    const qs = from && to ? `?from=${from}&to=${to}` : '';
    const r = await apiFetch<CheckedOutDueData>(`/api/fb/reports/checked-out-due${qs}`);
    setCheckedOutDue(r);
  };
  const loadCounts = async () => {
    const r = await apiFetch<{ counts: StockCountRow[] }>('/api/fb/stock-counts');
    setStockCounts(r.counts);
  };
  useEffect(() => {
    if (tab === 'menu' || tab === 'stock') loadManage().catch((e) => setMsg(errMessage(e)));
    if ((tab === 'order-guest' || tab === 'order-staff') && employees.length === 0) loadManage().catch(() => undefined);
    if (tab === 'order-guest' || tab === 'order-staff') loadQuickPicks();
    if (tab === 'staff' || tab === 'cards') loadStaff().catch(() => undefined);
    if (tab === 'treasury') loadTreasury().catch((e) => setMsg(errMessage(e)));
    if (tab === 'log') loadLog().catch((e) => setMsg(errMessage(e)));
    if (tab === 'manager') { loadManager(mgrFrom || undefined, mgrTo || undefined).catch((e) => setMsg(errMessage(e))); loadExceptions(mgrFrom || undefined, mgrTo || undefined).catch(() => undefined); loadShifts().catch(() => undefined); loadCheckedOutDue(mgrFrom || undefined, mgrTo || undefined).catch(() => undefined); }
    if (tab === 'stock') loadCounts().catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  // Persist held drafts on every change, so a refresh (or an accidental
  // reload) no longer loses them. If storage is blocked or full, the
  // drafts simply stay in memory for this session.
  useEffect(() => {
    try {
      localStorage.setItem(HELD_DRAFTS_KEY, JSON.stringify(held));
    } catch {
      // ignore: held drafts remain in memory for this session
    }
  }, [held]);

  const openCards = cards.filter((c) => c.openOrders.length > 0 || c.inHouse);
  const archivedCards = cards.filter((c) => c.archivedOrders.length > 0 && c.openOrders.length === 0);
  // Guest eligibility (strict, UI side): the room/guest picker lists ONLY
  // guests who are CHECKED_IN right now. CONFIRMED-but-not-arrived and
  // CHECKED_OUT guests never appear. The server enforces the same rule
  // (GUEST_NOT_CHECKED_IN 409) — hiding them here is not the only guard.
  const eligibleCards = cards.filter((c) => c.inHouse);
  // Card status is BUFFET-only now: a card is PAID when its buffet
  // remaining is 0 — never because the room was paid.
  const cardStatus = (c: PosCard): 'ACTIVE' | 'PAID' | 'UNCOLLECTED' =>
    buffetRemaining(c) <= 0.01 && c.fbTotal > 0 ? 'PAID' : c.inHouse ? 'ACTIVE' : 'UNCOLLECTED';
  const filteredCards = cards.filter((c) => {
    if (cardFilter === 'ALL') return true;
    return cardStatus(c) === cardFilter;
  });
  // No scrolling: numbered pages + filter above. Page size adapts to the
  // device (desktop 8 / tablet 6 / mobile 4) so cards never clip.
  const cardsPerPage = useViewportPerPage(8, 6, 4);
  const cardsPager = usePagination(filteredCards.length, cardsPerPage, cardFilter);
  const pageCards = paginate(filteredCards, cardsPager.page, cardsPerPage);
  const visibleCreditCards = creditCards.filter((c) => creditFilter === 'ALL' || c.status === creditFilter);
  const creditPager = usePagination(visibleCreditCards.length, cardsPerPage, creditFilter);
  const pageCreditCards = paginate(visibleCreditCards, creditPager.page, cardsPerPage);
  // Staff cards in the Cards tab: one card per employee (all employees
  // have an account row from /api/fb/staff, even with zero totals).
  const staffCardsPager = usePagination(staffAccounts.length, cardsPerPage, cardsView);
  const pageStaffCards = paginate(staffAccounts, staffCardsPager.page, cardsPerPage);
  const cardsTotal = cards.reduce((s, c) => s + c.fbTotal, 0);
  // Uncollected = buffet remaining only (never the room / folio due).
  const cardsUncollected = cards.reduce((s, c) => s + buffetRemaining(c), 0);
  // Card -> Order link: open the guest-order tab with this room/guest
  // already selected and its remaining balance visible before adding items.
  const openOrderFor = (card: PosCard) => {
    setActiveKey(`booking:${card.bookingId}`);
    setOrderMode('ROOM');
    setTab('order-guest');
    setMsg('');
  };
  // Repeat last order (program item 7, GAP §7): one tap re-orders the
  // guest's last confirmed order — same items + quantities, new order
  // number, same price/stock/journal/folio path as a fresh order
  // (the server does the copy; no discount is carried over). The
  // button is disabled when the guest is not in-house or never
  // ordered — the server re-checks both and answers 404/409.
  const repeatLastOrder = async (card: PosCard) => {
    if (!card.inHouse || !card.lastOrder) return;
    setMsg('');
    try {
      const r = await apiFetch<{ orderId: number; orderNumber: string; totalAmount: number; lossWarning?: boolean; repeatedFromOrderNumber: string; lines: Array<{ menuItemId: number; nameAr: string; nameEn: string; quantity: number; unitPrice: number }> }>('/api/fb/orders/repeat', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({ bookingId: card.bookingId })
      });
      beep('success');
      setKotModal({
        orderId: r.orderId,
        orderNumber: r.orderNumber,
        label: `${ar ? 'غرفة' : 'Room'} ${card.rooms.join('، ') || ''} • ${card.guestNameAr}`,
        lines: r.lines.map((l) => ({ name: ar ? l.nameAr : l.nameEn, qty: l.quantity, total: Math.round(l.unitPrice * l.quantity * 100) / 100 }))
      });
      setMsg(
        `${ar ? 'تم تكرار آخر طلب' : 'Last order repeated'} ${r.repeatedFromOrderNumber} ← ${r.orderNumber} — ${fmtMoney(r.totalAmount, cur)} ${ar ? '— تم ترحيله على حساب الغرفة وخصم مكونات الوصفة من المخزن' : '— posted to the room folio & recipe stock deducted'}`
      );
      if (r.lossWarning) {
        setMsg((prev) => `${prev} ${ar ? '⚠️ تنبيه: هذا الطلب بيتباع أقل من تكلفته (خسارة) — راجعه مع المدير.' : '⚠️ Warning: this order sells below cost (loss-making) — review with the manager.'}`);
      }
      await load();
    } catch (err) {
      beep('warn');
      setMsg(errMessage(err));
    }
  };
  // Split order entries: guest orders (room cards) and staff/manager
  // orders (staff cards) are separate tabs with separate pickers.
  const openGuestOrder = (key?: string) => {
    setTab('order-guest');
    if (key) { setActiveKey(key); return; }
    if (activeKey.startsWith('staff:')) {
      const firstOpen = eligibleCards[0];
      setActiveKey(firstOpen ? `booking:${firstOpen.bookingId}` : 'walkin');
      setOrderMode('ROOM');
    }
    setMsg('');
  };
  const openStaffOrder = (employeeId?: number) => {
    setTab('order-staff');
    const id = employeeId ?? employees.find((e) => e.is_active)?.id;
    if (id) setActiveKey(`staff:${id}`);
    setMsg('');
  };
  // Safety net: a staff-order tab must never point at a guest/walk-in
  // key (the picker only lists employees there — submitting with a
  // stale key would post the wrong order type).
  useEffect(() => {
    if (tab === 'order-staff' && !activeKey.startsWith('staff:')) {
      const first = employees.find((e) => e.is_active);
      if (first) setActiveKey(`staff:${first.id}`);
    }
    if (tab === 'order-guest' && activeKey.startsWith('staff:')) {
      const firstOpen = eligibleCards[0];
      setActiveKey(firstOpen ? `booking:${firstOpen.bookingId}` : 'walkin');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, employees]);
  const isWalkIn = activeKey === 'walkin';
  const isStaff = activeKey.startsWith('staff:');
  const staffId = isStaff ? Number(activeKey.split(':')[1]) : null;
  const activeStaff = isStaff ? employees.find((e) => e.id === staffId) : undefined;
  const isCredit = activeKey.startsWith('credit:');
  const creditId = isCredit ? Number(activeKey.split(':')[1]) : null;
  const activeCredit = isCredit ? creditCards.find((c) => c.id === creditId) : undefined;
  const activeCard = !isWalkIn && !isStaff && !isCredit ? cards.find((c) => `booking:${c.bookingId}` === activeKey) : undefined;
  const cart = carts[activeKey] || {};
  const cartEntries = Object.entries(cart).filter(([, q]) => q > 0);

  const draftSubtotal = cartEntries.reduce((s, [id, q]) => {
    const it = menu.find((m) => m.id === Number(id));
    return s + (it ? it.sale_price * q : 0);
  }, 0);
  const draftCost = cartEntries.reduce((s, [id, q]) => {
    const it = menu.find((m) => m.id === Number(id));
    return s + (it ? it.cost_price * q : 0);
  }, 0);
  const draftDiscount = Math.min(Math.max(0, Number(discounts[activeKey] || 0) || 0), draftSubtotal);
  const draftTax = posTaxEnabled && taxChecked[activeKey] ? Math.round(((draftSubtotal - draftDiscount) * taxRate) / 100 * 100) / 100 : 0;
  const draftTotal = Math.round((draftSubtotal - draftDiscount + draftTax) * 100) / 100;
  const draftProfit = Math.round((draftSubtotal - draftDiscount - draftCost) * 100) / 100;

  const filteredMenu = menu.filter((it) => {
    if (categoryFilter !== 'ALL' && it.category_id !== categoryFilter) return false;
    if (mealFilter !== 'ALL' && it.meal_period !== 'ALL' && it.meal_period !== mealFilter) return false;
    if (!search.trim()) return true;
    const q = search.trim().toLowerCase();
    return it.name_ar.includes(search.trim()) || it.name_en.toLowerCase().includes(q) || (it.code || '').toLowerCase().includes(q);
  });

  // Numbered pagination for EVERY list in the buffet (house rule: no
  // scrolling — each list shows a fixed page + filter). Before this fix
  // only the Cards tab was paginated; the cashier grid, menu/stock/log
  // tables, staff grid, archive and manager lists all rendered in full
  // inside a fixed-height page and were clipped below the fold on
  // desktop, so whole sections looked "missing".
  const itemsPerPage = useViewportPerPage(12, 9, 6);
  const itemsPager = usePagination(filteredMenu.length, itemsPerPage, `${categoryFilter}|${mealFilter}|${search}`);
  const pageMenu = paginate(filteredMenu, itemsPager.page, itemsPerPage);
  const filteredManageItems = menuSearch.trim()
    ? manageItems.filter((m) => (m.name_ar || '').includes(menuSearch.trim()) || (m.name_en || '').toLowerCase().includes(menuSearch.trim().toLowerCase()) || (m.code || '').toLowerCase().includes(menuSearch.trim().toLowerCase()))
    : manageItems;
  const menuRowsPerPage = useViewportPerPage(10, 8, 6);
  const menuPager = usePagination(filteredManageItems.length, menuRowsPerPage, `${tab}|${menuSearch}`);
  const pageManageItems = paginate(filteredManageItems, menuPager.page, menuRowsPerPage);
  const stockRowsPerPage = useViewportPerPage(6, 6, 4);
  const stockPager = usePagination(stockItems.length, stockRowsPerPage, tab);
  const pageStockItems = paginate(stockItems, stockPager.page, stockRowsPerPage);
  const countsPager = usePagination(stockCounts.length, 4, tab);
  const pageStockCounts = paginate(stockCounts, countsPager.page, 4);
  const staffPerPage = useViewportPerPage(6, 6, 4);
  const staffPager = usePagination(staffAccounts.length, staffPerPage, tab);
  const pageStaffAccounts = paginate(staffAccounts, staffPager.page, staffPerPage);
  const logRowsPerPage = useViewportPerPage(10, 8, 6);
  const logPager = usePagination(logRows.length, logRowsPerPage, tab);
  const pageLogRows = paginate(logRows, logPager.page, logRowsPerPage);
  const closedCreditCards = creditCards.filter((c) => c.status === 'CLOSED');
  const archiveRoomPager = usePagination(archivedCards.length, 2, tab);
  const pageArchivedCards = paginate(archivedCards, archiveRoomPager.page, 2);
  const archiveWalkinPager = usePagination(walkInOrders.length, 8, tab);
  const pageWalkInOrders = paginate(walkInOrders, archiveWalkinPager.page, 8);
  const archiveCreditPager = usePagination(closedCreditCards.length, 2, tab);
  const pageClosedCredit = paginate(closedCreditCards, archiveCreditPager.page, 2);
  const purchaseList = managerData?.purchaseList ?? [];
  const profitPerItem = managerData?.profitPerItem ?? [];
  const purchasePager = usePagination(purchaseList.length, 4, tab);
  const pagePurchaseList = paginate(purchaseList, purchasePager.page, 4);
  const profitPager = usePagination(profitPerItem.length, 4, tab);
  const pageProfitPerItem = paginate(profitPerItem, profitPager.page, 4);

  const setQty = (menuId: number, qty: number) => {
    const it = menu.find((m) => m.id === menuId);
    if (it && it.stock_available !== null && qty > it.stock_available) {
      beep('warn');
      setMsg(ar ? `الكمية المتاحة من ${it.name_ar} هي ${it.stock_available} فقط` : `Only ${it.stock_available} of ${it.name_en} available`);
      return;
    }
    const prev = cart[menuId] || 0;
    setCarts({ ...carts, [activeKey]: { ...cart, [menuId]: Math.max(0, qty) } });
    if (qty > prev) beep('add');
  };

  // Barcode / code scan: Enter in the search box adds the item whose code
  // matches exactly (or the single filtered result) and beeps.
  const scanSearch = () => {
    const q = search.trim().toLowerCase();
    if (!q) return;
    const exact = filteredMenu.find((it) => (it.code || '').toLowerCase() === q);
    const hit = exact || (filteredMenu.length === 1 ? filteredMenu[0] : undefined);
    if (hit) {
      setQty(hit.id, (cart[hit.id] || 0) + 1);
      setSearch('');
    }
  };

  const submitOrder = async () => {
    const items = cartEntries.map(([id, quantity]) => ({ menuItemId: Number(id), quantity }));
    if (items.length === 0) return;
    setMsg('');
    // Receipt / KOT lines are captured BEFORE the cart is cleared.
    const draftReceiptLines = cartEntries.map(([id, q]) => {
      const it = menu.find((m) => m.id === Number(id));
      return { label: `${it ? (ar ? it.name_ar : it.name_en) : ''} × ${q}`, value: fmtMoney((it?.sale_price || 0) * q, cur) };
    });
    const draftKotLines = cartEntries.map(([id, q]) => {
      const it = menu.find((m) => m.id === Number(id));
      return { name: it ? (ar ? it.name_ar : it.name_en) : '', qty: q, total: (it?.sale_price || 0) * q };
    });
    try {
      const r = await apiFetch<{ orderId?: number; orderNumber?: string; totalAmount?: number; lossWarning?: boolean; pendingApproval?: boolean; requestNumber?: string; discountAmount?: number; payment?: { currency: string; originalAmount: number; tenderedAmount: number; exchangeRate: number; baseAmount: number; changeBaseAmount: number; changeOriginalAmount: number } }>('/api/fb/orders', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({
          orderType: isCredit ? 'CREDIT' : isStaff ? 'STAFF' : isWalkIn ? 'WALK_IN' : 'ROOM_CHARGE',
          bookingId: !isStaff && !isWalkIn && !isCredit ? activeCard!.bookingId : null,
          staffEmployeeId: isStaff ? staffId : undefined,
          payMode: isStaff ? staffPayMode : undefined,
          creditCustomerId: isCredit ? creditId : undefined,
          customerName: isCredit ? (activeCredit?.nameAr || '') : isWalkIn ? (customerName.trim() || 'عميل عام') : '',
          containerId: containerId ?? undefined,
          // Direct-pay FX (migration 092) — only walk-in / staff
          // pay-now collect at the till; room/credit/staff-account
          // orders carry no payment currency.
          ...((isWalkIn || (isStaff && staffPayMode === 'PAY_NOW')) && draftTotal > 0
            ? {
                paymentCurrency: directCurrency,
                tenderedAmount: directTendered ? Number(directTendered) : undefined,
                staleRateConfirmed: directStaleConfirmed || undefined
              }
            : {}),
          items,
          discountAmount: draftDiscount,
          discountReason: discountReasons[activeKey] || undefined,
          applyTax: posTaxEnabled && !!taxChecked[activeKey]
        })
      });
      // P2-2 — the order went to the manager as a discount draft
      // (202): no order, no stock move, no charge yet. The cart is
      // cleared and the cashier is told the request number — the
      // order appears after the manager approves it.
      if (r.pendingApproval) {
        setCarts({ ...carts, [activeKey]: {} });
        setDiscounts({ ...discounts, [activeKey]: '' });
        setDiscountReasons({ ...discountReasons, [activeKey]: '' });
        setTaxChecked({ ...taxChecked, [activeKey]: false });
        beep('success');
        setMsg(ar ? `تم إرسال الطلب للمدير للاعتماد — خصم ${fmtMoney(r.discountAmount || 0, cur)} أكبر من 10% (طلب ${r.requestNumber}) — سيظهر الطلب بعد الاعتماد من مركز الاعتمادات` : `Order sent to the manager for approval — discount ${fmtMoney(r.discountAmount || 0, cur)} is over 10% (request ${r.requestNumber}) — the order will appear after approval in the Approvals Center`);
        await load();
        return;
      }
      setCarts({ ...carts, [activeKey]: {} });
      setDiscounts({ ...discounts, [activeKey]: '' });
      setDiscountReasons({ ...discountReasons, [activeKey]: '' });
      setTaxChecked({ ...taxChecked, [activeKey]: false });
      if (r.lossWarning) beep('warn');
      else beep('success');
      // P1-4: a direct-pay walk-in / staff pay-now order finally gets a
      // numbered receipt (it used to show only a success message).
      // P1-2: charge / on-account orders get a kitchen ticket (KOT)
      // with items + room/guest + time + order number instead.
      const isDirectPay = isWalkIn || (isStaff && staffPayMode === 'PAY_NOW');
      if (isDirectPay) {
        showReceipt(
          ar ? `إيصال بوفيه — ${r.orderNumber}` : `Buffet receipt — ${r.orderNumber}`,
          [
            { label: ar ? 'العميل' : 'Customer', value: activeLabel },
            ...draftReceiptLines,
            ...(r.payment && r.payment.currency !== cur
              ? [{ label: ar ? 'الدفع' : 'Paid', value: `${fmtMoney(r.payment.tenderedAmount, r.payment.currency)} ${ar ? 'بسعر' : 'at'} ${r.payment.exchangeRate} = ${fmtMoney(r.payment.baseAmount, cur)}` }]
              : []),
            { label: ar ? 'طريقة الدفع' : 'Method', value: ar ? `سداد نقدي (${directCurrency})` : `Cash (${directCurrency})` }
          ],
          r.totalAmount!, r.totalAmount!, r.payment?.changeBaseAmount || 0, 0
        );
        setDirectTendered('');
        setDirectStaleConfirmed(false);
      } else {
        setKotModal({ orderId: r.orderId!, orderNumber: r.orderNumber!, label: activeLabel, lines: draftKotLines });
      }
      setMsg(
        isCredit
          ? `${ar ? 'تم تسجيل الطلب على كارت العميل الآجل' : 'Order recorded on the credit card'} ${activeCredit?.nameAr || ''}: ${r.orderNumber} — ${fmtMoney(r.totalAmount, cur)} ${ar ? '(يدفع عند المغادرة)' : '(pays when leaving)'}`
          : isStaff
          ? staffPayMode === 'ON_ACCOUNT'
            ? `${ar ? 'تم تسجيل طلب الموظف على حسابه:' : 'Staff order charged to account:'} ${r.orderNumber} — ${fmtMoney(r.totalAmount, cur)}`
            : `${ar ? 'تم تسجيل طلب الموظف والدفع مباشرة:' : 'Staff order paid:'} ${r.orderNumber} — ${fmtMoney(r.totalAmount, cur)}`
          : isWalkIn
            ? `${ar ? 'تم تسجيل طلب العميل العام والدفع مباشرة:' : 'Walk-in order paid:'} ${r.orderNumber} — ${fmtMoney(r.totalAmount, cur)}`
            : `${ar ? 'تم ترحيل الطلب على حساب الغرفة وخصم مكونات الوصفة من المخزن:' : 'Order posted to room folio & inventory deducted:'} ${r.orderNumber} — ${fmtMoney(r.totalAmount, cur)}`
      );
      if (r.lossWarning) {
        setMsg((prev) => `${prev} ${ar ? '⚠️ تنبيه: هذا الطلب بيتباع أقل من تكلفته (خسارة) — راجعه مع المدير.' : '⚠️ Warning: this order sells below cost (loss-making) — review with the manager.'}`);
      }
      // Back to the Cards tab so the cashier sees the card with its new
      // total / paid / remaining right after posting (staff orders go
      // to the staff accounts tab).
      await load();
      if (isStaff) loadStaff().catch(() => undefined);
      setTab(isStaff ? 'staff' : isWalkIn ? 'archive' : 'cards');
    } catch (err) {
      beep('warn');
      setMsg(errMessage(err));
    }
  };

  // Hold (F9): keep the draft aside under the active card/guest and start
  // a fresh draft. Held drafts are saved in this browser (see
  // HELD_DRAFTS_KEY) so a refresh no longer loses them; nothing is posted
  // to the folio or the accounts until the cashier resumes and submits it.
  const holdDraft = () => {
    if (cartEntries.length === 0) return;
    const label = isCredit
      ? `${ar ? 'عميل آجل' : 'Credit customer'} • ${activeCredit?.nameAr || ''}`
      : isWalkIn
      ? (ar ? 'عميل عام' : 'Walk-in')
      : `${ar ? 'غرفة' : 'Room'} ${activeCard?.rooms.join('، ') || ''} • ${activeCard?.guestNameAr || ''}`;
    setHeld([...held, { key: `${activeKey}:${Date.now()}`, label, cart: { ...cart }, discount: discounts[activeKey] || '', taxChecked: !!taxChecked[activeKey] }]);
    setCarts({ ...carts, [activeKey]: {} });
    setDiscounts({ ...discounts, [activeKey]: '' });
    setMsg(ar ? 'تم تعليق الطلب — يمكن استئنافه من قائمة الطلبات المعلقة' : 'Order held — resume it from the held orders list');
  };

  const resumeHeld = (h: HeldDraft) => {
    setCarts({ ...carts, [activeKey]: { ...h.cart } });
    setDiscounts({ ...discounts, [activeKey]: h.discount });
    setTaxChecked({ ...taxChecked, [activeKey]: h.taxChecked });
    setHeld(held.filter((x) => x.key !== h.key));
  };

  const confirmCardAction = async () => {
    if (!cardModal) return;
    const { kind, card } = cardModal;
    setCardModal(null);
    try {
      await apiFetch(`/api/fb/cards/${card.bookingId}/${kind}`, { method: 'POST' });
      setMsg(
        kind === 'close'
          ? `${ar ? 'تم إغلاق بطاقة الغرفة ونقلها إلى الأرشيف:' : 'Card closed and moved to archive:'} ${card.bookingNumber}`
          : `${ar ? 'تمت إعادة فتح بطاقة الغرفة:' : 'Card reopened:'} ${card.bookingNumber}`
      );
      if (kind === 'close') setTab('archive');
      load();
    } catch (err) {
      setMsg(errMessage(err));
    }
  };

  // Keyboard shortcuts like the reference cashier: Ctrl+K search,
  // F10 pay / post, F9 hold, F2 discount.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      } else if (e.key === 'F10') {
        e.preventDefault();
        if (tab === 'order-guest' || tab === 'order-staff') submitOrder();
      } else if (e.key === 'F9') {
        e.preventDefault();
        if (tab === 'order-guest' || tab === 'order-staff') holdDraft();
      } else if (e.key === 'F2') {
        e.preventDefault();
        discountRef.current?.focus();
        discountRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, cart, activeKey, discounts, taxChecked, isWalkIn, activeCard]);

  // ===== Expanded Buffet management actions (migration 012) =====
  const openMenuModal = (item?: ManageMenuItem) => {
    if (item) {
      setMenuForm({
        code: item.code, nameAr: item.name_ar, nameEn: item.name_en,
        categoryId: item.category_id ? String(item.category_id) : '',
        mealPeriod: item.meal_period, salePrice: String(item.sale_price), costPrice: String(item.cost_price),
        itemType: item.item_type || 'RECIPE', inventoryItemId: item.inventory_item_id ? String(item.inventory_item_id) : '',
        stockQtyPerSale: String(item.stock_qty_per_sale || 1)
      });
    } else {
      setMenuForm({ code: '', nameAr: '', nameEn: '', categoryId: '', mealPeriod: 'ALL', salePrice: '', costPrice: '', itemType: 'RECIPE', inventoryItemId: '', stockQtyPerSale: '1' });
    }
    setMenuModal({ item });
  };
  const saveMenuItem = async () => {
    if (!menuForm.code.trim() || !menuForm.nameAr.trim() || !menuForm.salePrice) { setMsg(ar ? 'الكود والاسم العربي والسعر مطلوبون' : 'Code, Arabic name and price are required'); return; }
    try {
      const body = {
        code: menuForm.code.trim(), nameAr: menuForm.nameAr.trim(), nameEn: menuForm.nameEn.trim(),
        categoryId: menuForm.categoryId ? Number(menuForm.categoryId) : null, mealPeriod: menuForm.mealPeriod,
        salePrice: Number(menuForm.salePrice), costPrice: Number(menuForm.costPrice || 0),
        itemType: menuForm.itemType,
        inventoryItemId: menuForm.itemType === 'STOCK' && menuForm.inventoryItemId ? Number(menuForm.inventoryItemId) : null,
        stockQtyPerSale: Number(menuForm.stockQtyPerSale || 1)
      };
      if (menuModal?.item) await apiFetch(`/api/fb/menu/${menuModal.item.id}`, { method: 'PATCH', body: JSON.stringify(body) });
      else await apiFetch('/api/fb/menu', { method: 'POST', body: JSON.stringify(body) });
      setMenuModal(null);
      setMsg(ar ? 'تم حفظ الصنف' : 'Menu item saved');
      await loadManage();
    } catch (err) { setMsg(errMessage(err)); }
  };
  const openRecipeModal = (item: ManageMenuItem) => {
    setRecipeRows(item.ingredients.map((g) => ({ inventoryItemId: String(g.inventory_item_id), quantity: String(g.quantity) })));
    setRecipeModal({ item });
  };
  const saveRecipe = async () => {
    if (!recipeModal) return;
    const ingredients = recipeRows.filter((r) => r.inventoryItemId && Number(r.quantity) > 0).map((r) => ({ inventoryItemId: Number(r.inventoryItemId), quantity: Number(r.quantity) }));
    if (ingredients.length === 0) { setMsg(ar ? 'أضف مكوناً واحداً على الأقل' : 'Add at least one ingredient'); return; }
    try {
      const r = await apiFetch<{ cost: number }>(`/api/fb/menu/${recipeModal.item.id}/recipe`, { method: 'PUT', body: JSON.stringify({ ingredients }) });
      setRecipeModal(null);
      setMsg(`${ar ? 'تم حفظ الوصفة — التكلفة الجديدة:' : 'Recipe saved — new cost:'} ${fmtMoney(r.cost, cur)}`);
      await loadManage();
    } catch (err) { setMsg(errMessage(err)); }
  };
  const saveStockMovement = async (kind: 'RECEIPT' | 'ISSUE' | 'ADJUSTMENT' | 'WASTE') => {
    if (!stockModal) return;
    const qty = Number(stockForm.quantity || 0);
    if (qty === 0) { setMsg(ar ? 'الكمية مطلوبة' : 'Quantity is required'); return; }
    try {
      if (kind === 'WASTE') {
        await apiFetch('/api/fb/waste', { method: 'POST', body: JSON.stringify({ warehouseId: Number(stockForm.warehouseId), itemId: stockModal.item.id, quantity: Math.abs(qty), notes: stockForm.notes || undefined }) });
      } else {
        await apiFetch('/api/inventory/movements', {
          method: 'POST', idempotent: true,
          body: JSON.stringify({
            warehouseId: Number(stockForm.warehouseId), itemId: stockModal.item.id, movementType: kind,
            quantity: kind === 'ADJUSTMENT' ? qty : Math.abs(qty),
            unitCost: stockForm.unitCost ? Number(stockForm.unitCost) : undefined,
            notes: stockForm.notes || undefined
          })
        });
      }
      setStockModal(null);
      setMsg(ar ? 'تم تسجيل الحركة المخزنية' : 'Stock movement recorded');
      await loadManage();
    } catch (err) { setMsg(errMessage(err)); }
  };
  const saveStaffPay = async (r: SofPayResult) => {
    if (!staffPayModal) return;
    if (r.method === 'CREDIT') {
      setStaffPayModal(null);
      setMsg(ar ? 'تم التأجيل — المبلغ باقٍ على حساب الموظف' : 'Deferred — the amount stays on the staff account');
      return;
    }
    const amt = r.amount;
    try {
      let res: { remaining: number } | undefined;
      for (const t of splitTenders(r)) {
        res = await apiFetch<{ remaining: number }>(`/api/fb/staff/${staffPayModal.acc.id}/pay`, {
          method: 'POST', idempotent: true,
          body: JSON.stringify({ amount: t.amount, ...fxBody(t), containerId: t.containerId, paymentMethod: t.method, gatewayReference: t.reference || '', proofPhotoPath: t.proofPhotoPath || '', orderId: staffPayModal.order?.id })
        });
      }
      if (!res) throw new Error('No payment recorded');
      setMsg(`${ar ? 'تم التحصيل' : 'Collected'} ${fmtMoney(amt, cur)} (${splitMethodsLabel(r)}) — ${ar ? 'المتبقي على الموظف:' : 'staff remaining:'} ${fmtMoney(res.remaining, cur)}${r.change > 0 ? ` — ${ar ? 'الباقي للعميل' : 'Change to customer'} ${fmtMoney(r.change, cur)}` : ''}`);
      if (r.print) {
        showReceipt(
          ar ? `إيصال تحصيل بوفيه — ${staffPayModal.acc.full_name}` : `Buffet receipt — ${staffPayModal.acc.full_name}`,
          [
            { label: ar ? 'طريقة الدفع' : 'Method', value: splitMethodsLabel(r) },
            ...(staffPayModal.order ? [{ label: ar ? 'الطلب' : 'Order', value: staffPayModal.order.order_number }] : [])
          ],
          staffPayModal.order ? staffPayModal.order.total_amount : staffPayModal.acc.total, amt, r.change, res.remaining
        );
      }
      setStaffPayModal(null);
      await loadStaff();
    } catch (err) { setMsg(errMessage(err)); }
  };
  const settleStaff = async (employeeId?: number) => {
    try {
      const r = await apiFetch<{ settled: { employeeId: number; name: string; amount: number }[]; totalSettled: number }>('/api/fb/staff/settle', {
        method: 'POST', idempotent: true,
        body: JSON.stringify({
          employeeId, mode: settleMode,
          containerId: settleMode === 'CASH' ? (settleContainerId ?? undefined) : undefined
        })
      });
      setMsg(
        r.settled.length === 0
          ? (ar ? 'لا يوجد رصيد مستحق للتسوية' : 'No outstanding balance to settle')
          : `${ar ? 'تمت التسوية — عدد الموظفين:' : 'Settled — employees:'} ${r.settled.length} — ${fmtMoney(r.totalSettled, cur)} (${settleMode === 'CASH' ? (ar ? 'تحصيل نقدي' : 'cash') : (ar ? 'خصم من الراتب' : 'payroll deduction')})`
      );
      await loadStaff();
      if (tab === 'treasury') await loadTreasury();
    } catch (err) { setMsg(errMessage(err)); }
  };
  const saveFbSettlement = async () => {
    const amt = Number(fbSettleForm.amount || 0);
    if (amt <= 0) { setMsg(ar ? 'المبلغ مطلوب' : 'Amount is required'); return; }
    try {
      const r = await apiFetch<{ settlementNumber: string; fromBalance: number; toBalance: number }>('/api/fb/settlement', {
        method: 'POST', idempotent: true,
        body: JSON.stringify({ amount: amt, notes: fbSettleForm.notes || undefined })
      });
      setFbSettleForm({ amount: '', notes: '' });
      setMsg(`${ar ? 'تمت تسوية البوفيه' : 'Buffet settled'} ${r.settlementNumber} — ${ar ? 'رصيد خزينة البوفيه:' : 'Buffet wallet:'} ${fmtMoney(r.fromBalance, cur)} • ${ar ? 'رصيد الخزينة الرئيسية:' : 'Main treasury:'} ${fmtMoney(r.toBalance, cur)}`);
      await loadTreasury();
    } catch (err) { setMsg(errMessage(err)); }
  };

  // ===== Stock transfer between locations (fridge <-> storage) =====
  // One simple form: from where, to where, how many base units. The
  // server moves the stock in one balanced pair (OUT + IN).
  const saveTransfer = async () => {
    if (!transferModal) return;
    const qty = Number(transferForm.quantity || 0);
    if (!transferForm.fromWarehouseId || !transferForm.toWarehouseId || qty <= 0) {
      setMsg(ar ? 'اختار المخزنين والكمية' : 'Choose both locations and a quantity');
      return;
    }
    if (transferForm.fromWarehouseId === transferForm.toWarehouseId) {
      setMsg(ar ? 'مخزن المصدر هو نفسه مخزن الوجهة' : 'Source and destination are the same');
      return;
    }
    // The source location must actually hold the quantity — an item
    // sitting in only one location can still move out of it.
    const fromQty = transferModal.item.locations.find((l) => l.warehouse_id === Number(transferForm.fromWarehouseId))?.quantity ?? 0;
    if (qty > Number(fromQty)) {
      setMsg(ar ? `الكمية المتاحة في موقع المصدر هي ${fromQty} ${transferModal.item.uom} فقط` : `Only ${fromQty} ${transferModal.item.uom} is available at the source location`);
      return;
    }
    try {
      await apiFetch('/api/inventory/transfer', {
        method: 'POST', idempotent: true,
        body: JSON.stringify({
          fromWarehouseId: Number(transferForm.fromWarehouseId), toWarehouseId: Number(transferForm.toWarehouseId),
          itemId: transferModal.item.id, quantity: qty, notes: `نقل بوفيه: ${transferModal.item.name_ar}`
        })
      });
      setTransferModal(null);
      setMsg(ar ? 'تم النقل بين المخزنين' : 'Transfer recorded');
      await loadManage();
    } catch (err) { setMsg(errMessage(err)); }
  };
  // ===== Quick stock count =====
  const saveStockCount = async () => {
    if (!countModal) return;
    const counted = Number(countQty);
    if (!Number.isFinite(counted) || counted < 0) { setMsg(ar ? 'أدخل الكمية الفعلية المعدودة' : 'Enter the counted quantity'); return; }
    try {
      const r = await apiFetch<{ systemQty: number; countedQty: number; difference: number; status: string }>('/api/fb/stock-count', {
        method: 'POST', idempotent: true,
        body: JSON.stringify({ itemId: countModal.item.id, warehouseId: countModal.warehouseId, countedQty: counted })
      });
      setCountModal(null);
      setMsg(
        r.status === 'APPLIED'
          ? `${ar ? 'تم الجرد وتطبيقه (مدير) — الفرق:' : 'Count applied (manager) — difference:'} ${r.difference}`
          : `${ar ? 'تم تسجيل الجرد — الفرق:' : 'Count filed — difference:'} ${r.difference} (${ar ? 'بانتظار اعتماد المدير' : 'awaiting manager approval'})`
      );
      await loadCounts();
      await loadManage();
    } catch (err) { setMsg(errMessage(err)); }
  };
  const decideCount = async (id: number, kind: 'apply' | 'reject') => {
    try {
      await apiFetch(`/api/fb/stock-count/${id}/${kind}`, { method: 'POST', idempotent: true });
      setMsg(kind === 'apply' ? (ar ? 'تم اعتماد الجرد وتطبيق الفرق' : 'Count approved and applied') : (ar ? 'تم رفض الجرد' : 'Count rejected'));
      await loadCounts();
      await loadManage();
    } catch (err) { setMsg(errMessage(err)); }
  };
  // ===== External purchase (lunch from an outside restaurant) =====
  // The cashier pays the restaurant from the cash he has on hand; the
  // server records Dr F&B cost / Cr cash box and sets the item cost.
  const saveExtPurchase = async () => {
    if (!extPurchaseModal) return;
    const qty = Number(extPurchaseForm.quantity || 1);
    const unit = Number(extPurchaseForm.unitCost || 0);
    if (qty <= 0 || unit <= 0 || !extContainerId) { setMsg(ar ? 'الكمية وسعر الشراء وطريقة دفع متاحة مطلوبة' : 'Quantity, purchase price and an available payment method are required'); return; }
    try {
      const r = await apiFetch<{ total: number; newBalance: number }>('/api/fb/external-purchase', {
        method: 'POST', idempotent: true,
        body: JSON.stringify({
          menuItemId: extPurchaseModal.item.id,
          description: extPurchaseForm.description || extPurchaseModal.item.name_ar,
          supplierName: extPurchaseForm.supplierName || undefined,
          quantity: qty, unitCost: unit, containerId: extContainerId
        })
      });
      setExtPurchaseModal(null);
      setMsg(`${ar ? 'تم تسجيل الشراء الخارجي — المدفوع:' : 'External purchase recorded — paid:'} ${fmtMoney(r.total, cur)} • ${ar ? 'رصيد الخزينة الآن:' : 'Box balance now:'} ${fmtMoney(r.newBalance, cur)}`);
      await loadManage();
    } catch (err) { setMsg(errMessage(err)); }
  };
  // ===== Buffet shifts =====
  const saveShift = async () => {
    if (!shiftModal) return;
    const cash = Number(shiftCash || 0);
    try {
      if (shiftModal.kind === 'open') {
        await apiFetch('/api/fb/shift/open', { method: 'POST', idempotent: true, body: JSON.stringify({ openingCash: cash, cashBoxId: cashBoxId ?? undefined }) });
        setMsg(`${ar ? 'تم فتح وردية البوفيه — النقدية في الدرج:' : 'Buffet shift opened — drawer cash:'} ${fmtMoney(cash, cur)}`);
      } else {
        const r = await apiFetch<{ expectedCash: number; countedCash: number; difference: number; cashSales: number }>('/api/fb/shift/close', {
          method: 'POST', idempotent: true, body: JSON.stringify({ countedCash: cash })
        });
        setMsg(
          r.difference === 0
            ? `${ar ? 'أُغلقت الوردية — الدرج مطابق تماماً:' : 'Shift closed — drawer exact:'} ${fmtMoney(r.countedCash, cur)}`
            : r.difference > 0
              ? `${ar ? 'أُغلقت الوردية — زيادة في الدرج:' : 'Shift closed — overage:'} ${fmtMoney(r.difference, cur)} (${ar ? 'المتوقع' : 'expected'} ${fmtMoney(r.expectedCash, cur)} • ${ar ? 'المعدود' : 'counted'} ${fmtMoney(r.countedCash, cur)})`
              : `${ar ? 'أُغلقت الوردية — عجز في الدرج:' : 'Shift closed — shortage:'} ${fmtMoney(-r.difference, cur)} (${ar ? 'المتوقع' : 'expected'} ${fmtMoney(r.expectedCash, cur)} • ${ar ? 'المعدود' : 'counted'} ${fmtMoney(r.countedCash, cur)})`
        );
      }
      setShiftModal(null);
      await loadManager();
    } catch (err) { setMsg(errMessage(err)); }
  };
  // ===== Void an order (manager + reason) =====
  const saveVoid = async () => {
    if (!voidModal) return;
    if (!voidReason.trim()) { setMsg(ar ? 'اكتب سبب الإلغاء' : 'Write the void reason'); return; }
    try {
      await apiFetch(`/api/fb/orders/${voidModal.order.id}/void`, { method: 'POST', idempotent: true, body: JSON.stringify({ reason: voidReason }) });
      setVoidModal(null);
      setVoidReason('');
      setMsg(`${ar ? 'تم إلغاء الطلب وإرجاع المخزون وعكس القيد:' : 'Order voided, stock restored and journal reversed:'} ${voidModal.order.order_number}`);
      await load();
    } catch (err) { setMsg(errMessage(err)); }
  };

  const orderLines = (o: PosOrder) => (
    <div className="ps-2 space-y-0.5 text-slate-600 dark:text-slate-300">
      {o.lines.map((l) => (
        <div key={`${o.id}-${l.menu_item_id}`} className="flex justify-between">
          <span>{ar ? l.name_ar : l.name_en} × {l.quantity}</span>
          <span>{fmtMoney(l.line_total, cur)}</span>
        </div>
      ))}
    </div>
  );

  const activeLabel = isStaff
    ? `${ar ? 'موظف' : 'Staff'} • ${activeStaff?.full_name || ''}`
    : isWalkIn ? (ar ? 'عميل عام' : 'Walk-in') : `${activeCard?.rooms.join('، ') || ''} • ${activeCard?.guestNameAr || ''}`;

  return (
    <div className="h-full flex flex-col gap-3 overflow-x-hidden overflow-y-auto lg:overflow-hidden">
      {/* ===== Top bar: search / new / hold / open cards / tax status ===== */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-2">
          <UtensilsCrossed className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{ar ? 'كاشير البوفيه والمطعم' : 'Buffet & Restaurant Cashier'}</h2>
        </div>
        <div className="relative flex-1 min-w-52">
          <Search className="w-4 h-4 absolute top-1/2 -translate-y-1/2 start-2.5 text-slate-400" />
          <input
            ref={searchRef}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); scanSearch(); } }}
            placeholder={ar ? 'ابحث باسم الصنف أو الكود… (Ctrl+K) — أو امسح الباركود واضغط Enter' : 'Search item name or code… (Ctrl+K) — or scan a barcode and press Enter'}
            className="w-full ps-8 pe-2.5 py-2 rounded-lg border bg-white dark:bg-slate-900 text-xs"
          />
        </div>
        <button
          onClick={() => setBeepMuted(!beepMuted)}
          title={beepMuted ? (ar ? 'تشغيل صوت البيب' : 'Unmute beep') : (ar ? 'كتم صوت البيب' : 'Mute beep')}
          className="px-3 py-2 rounded-lg border bg-white dark:bg-slate-900 text-xs font-bold flex items-center gap-1"
        >
          {beepMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
          {beepMuted ? (ar ? 'الصوت مكتوم' : 'Muted') : (ar ? 'البيب شغال' : 'Beep on')}
        </button>
        <button
          onClick={() => openGuestOrder()}
          className="px-4 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-sm font-extrabold flex items-center gap-1.5 shadow-md"
        >
          <BedDouble className="w-5 h-5" /> {ar ? 'طلب جديد للنزلاء والعملاء الخارجين' : 'New Guest / Walk-in Order'}
        </button>
        <button
          onClick={() => openStaffOrder()}
          className="px-4 py-2.5 rounded-xl bg-violet-600 hover:bg-violet-500 text-white text-sm font-extrabold flex items-center gap-1.5 shadow-md"
        >
          <Users className="w-5 h-5" /> {ar ? 'طلب جديد للموظفين' : 'New Staff Order'}
        </button>
        <button onClick={holdDraft} disabled={cartEntries.length === 0} className="px-3 py-2 rounded-lg border bg-white dark:bg-slate-900 text-xs font-bold flex items-center gap-1 disabled:opacity-40">
          <Pause className="w-4 h-4" /> {ar ? 'تعليق (F9)' : 'Hold (F9)'}
        </button>
        <span className="px-2.5 py-1.5 rounded-full bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200 text-xs font-bold">
          {ar ? 'بطاقات مفتوحة:' : 'Open cards:'} {openCards.length}
        </span>
        <span className="px-2.5 py-1.5 rounded-full bg-slate-100 dark:bg-slate-800 text-xs font-bold">
          {posTaxEnabled
            ? (ar ? `ضريبة المطعم مفعّلة (${taxRate}٪)` : `POS tax on (${taxRate}%)`)
            : (ar ? 'بدون ضريبة — غير مفعّلة في الإعدادات' : 'No tax — not enabled in Settings')}
        </span>
      </div>
      {msg && <div className="p-2.5 rounded-lg bg-emerald-50 text-emerald-800 text-xs font-semibold">{msg}</div>}

      {/* Cards / Cashier / Archive tabs + one "إدارة ▾" overflow for the
          six management tabs — the old two-row tab bar crowded the
          whole page (audit §4). */}
      <div className="flex gap-2 text-xs font-bold flex-wrap">
        <button
          onClick={() => setTab('cards')}
          className={`px-3 py-1.5 rounded-full border flex items-center gap-1 ${tab === 'cards' ? 'bg-amber-500 text-slate-950 border-amber-500' : 'bg-white dark:bg-slate-900'}`}
        >
          <LayoutGrid className="w-3.5 h-3.5" /> {ar ? 'الكروت' : 'Cards'} ({cards.length})
        </button>
        <button
          onClick={() => openGuestOrder()}
          className={`px-3 py-1.5 rounded-full border flex items-center gap-1 ${tab === 'order-guest' ? 'bg-amber-500 text-slate-950 border-amber-500' : 'bg-white dark:bg-slate-900'}`}
        >
          <BedDouble className="w-3.5 h-3.5" /> {ar ? 'طلب نزيل' : 'Guest Order'}
        </button>
        <button
          onClick={() => openStaffOrder()}
          className={`px-3 py-1.5 rounded-full border flex items-center gap-1 ${tab === 'order-staff' ? 'bg-violet-600 text-white border-violet-600' : 'bg-white dark:bg-slate-900'}`}
        >
          <Users className="w-3.5 h-3.5" /> {ar ? 'طلب موظفين ومديرين' : 'Staff & Managers Order'}
        </button>
        <button
          onClick={() => setTab('archive')}
          className={`px-3 py-1.5 rounded-full border flex items-center gap-1 ${tab === 'archive' ? 'bg-amber-500 text-slate-950 border-amber-500' : 'bg-white dark:bg-slate-900'}`}
        >
          <Archive className="w-3.5 h-3.5" /> {ar ? 'الأرشيف' : 'Archive'} ({(archiveTotals?.archived ?? archivedCards.length) + walkInOrders.length + (archiveTotals?.closedCredit ?? creditCards.filter((c) => c.status === 'CLOSED').length)})
        </button>
        <div className="relative">
          <button
            onClick={() => setMgmtOpen(!mgmtOpen)}
            className={`px-3 py-1.5 rounded-full border flex items-center gap-1 ${['manager', 'menu', 'stock', 'staff', 'treasury', 'log'].includes(tab) ? 'bg-violet-600 text-white border-violet-600' : 'bg-white dark:bg-slate-900'}`}
          >
            {ar ? 'إدارة البوفيه' : 'Buffet management'} {mgmtOpen ? '▴' : '▾'}
          </button>
          {mgmtOpen && (
            <div className="absolute z-30 mt-1 w-56 rounded-xl border bg-white dark:bg-slate-900 shadow-lg p-1.5 space-y-0.5">
              {([
                ['manager', ar ? 'لوحة المدير (اليوم)' : 'Manager Dashboard'],
                ['menu', ar ? 'الأصناف والوصفات' : 'Menu & Recipes'],
                ['stock', ar ? 'المخزون' : 'Stock'],
                ['staff', ar ? 'حسابات الموظفين' : 'Staff Accounts'],
                ['treasury', ar ? 'الخزينة والتسوية' : 'Treasury & Settlement'],
                ['log', ar ? 'سجل العمليات' : 'Operations Log']
              ] as const).map(([t, label]) => (
                <button
                  key={t}
                  onClick={() => { setTab(t); setMgmtOpen(false); }}
                  className={`w-full text-start px-3 py-2 rounded-lg ${tab === t ? 'bg-violet-600 text-white' : 'hover:bg-slate-100 dark:hover:bg-slate-800'}`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {tab === 'cards' ? (
        /* ===== Cards tab: one card per room/guest, like Muhammad's live
           buffet page (kelany.vercel.app/buffet) ===== */
        <div className="flex-1 min-h-0 overflow-x-hidden overflow-y-auto lg:overflow-hidden space-y-3">
          {/* KPI tiles moved off this tab (audit §4) — the same totals
              live on the Manager Dashboard; the header chip already
              shows the open-cards count. */}

          <div className="flex gap-2 text-xs font-bold">
            <button
              onClick={() => setCardsView('guests')}
              className={`px-3 py-1.5 rounded-full border ${cardsView === 'guests' ? 'bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950' : 'bg-white dark:bg-slate-900'}`}
            >
              {ar ? 'بطاقات النزلاء' : 'Guest cards'} ({filteredCards.length})
            </button>
            <button
              onClick={() => setCardsView('credit')}
              className={`px-3 py-1.5 rounded-full border flex items-center gap-1 ${cardsView === 'credit' ? 'bg-teal-600 text-white border-teal-600' : 'bg-white dark:bg-slate-900'}`}
            >
              <CreditCard className="w-3.5 h-3.5" /> {ar ? 'كروت العملاء الآجلين' : 'Credit customers'} ({creditCards.filter((c) => c.status === 'OPEN').length} {ar ? 'مفتوح' : 'open'} • {ar ? 'متبقي' : 'due'} {fmtMoney(creditCards.reduce((t, c) => t + (c.status === 'OPEN' ? c.remaining : 0), 0), cur)})
            </button>
            <button
              onClick={() => setCardsView('staff')}
              className={`px-3 py-1.5 rounded-full border flex items-center gap-1 ${cardsView === 'staff' ? 'bg-violet-600 text-white border-violet-600' : 'bg-white dark:bg-slate-900'}`}
            >
              <Users className="w-3.5 h-3.5" /> {ar ? 'كروت الموظفين' : 'Staff cards'} ({staffAccounts.length} • {ar ? 'متبقي' : 'due'} {fmtMoney(staffAccounts.reduce((t, a) => t + a.remaining, 0), cur)})
            </button>
          </div>

          {cardsView === 'guests' && (
          <>
          <div className="flex flex-wrap items-center gap-2 text-xs font-bold">
            {(['ALL', 'ACTIVE', 'PAID', 'UNCOLLECTED'] as const).map((f) => (
              <button
                key={f}
                onClick={() => setCardFilter(f)}
                className={`px-3 py-1.5 rounded-full border ${cardFilter === f ? 'bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950' : 'bg-white dark:bg-slate-900'}`}
              >
                {f === 'ALL' ? (ar ? 'الكل' : 'All') : f === 'ACTIVE' ? (ar ? 'نشط' : 'Active') : f === 'PAID' ? (ar ? 'مدفوع' : 'Paid') : (ar ? 'غير محصل' : 'Uncollected')}
              </button>
            ))}
            <span className="text-slate-500 font-normal">
              {ar ? 'تظهر فقط بطاقات النزلاء — والطلب الجديد متاح للنزيل المسجل دخوله فقط.' : 'Guest cards only — new orders are for checked-in guests only.'}
            </span>
          </div>

          {filteredCards.length === 0 && (
            <div className="p-4 text-center text-slate-500 text-xs bg-white dark:bg-slate-900 rounded-xl border">
              {ar ? 'لا توجد بطاقات مطابقة — لا يوجد نزيل مسجل دخوله حالياً أو لا توجد طلبات بوفيه بعد' : 'No matching cards — no checked-in guest or no buffet orders yet'}
            </div>
          )}
          <div className="grid md:grid-cols-2 xl:grid-cols-4 gap-3">
            {pageCards.map((c) => {
              const st = cardStatus(c);
              return (
                <div key={c.bookingId} className="bg-white dark:bg-slate-900 rounded-xl border p-4 text-xs space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="font-extrabold text-sm flex items-center gap-1.5">
                        <BedDouble className="w-4 h-4 text-amber-500" />
                        {ar ? 'غرفة' : 'Room'} {c.rooms.join('، ') || '—'} — {c.guestNameAr}
                      </div>
                      <div className="text-slate-500">{c.bookingNumber}{c.inHouse ? '' : (ar ? ' • غادر الفندق' : ' • Checked out')}</div>
                    </div>
                    <span className={`px-2 py-1 rounded-full font-bold ${
                      st === 'PAID' ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200'
                      : st === 'ACTIVE' ? 'bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200'
                      : 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200'
                    }`}>
                      {st === 'PAID' ? (ar ? 'مدفوع' : 'Paid') : st === 'ACTIVE' ? (ar ? 'فاتورة مفتوحة' : 'Open invoice') : (ar ? 'غير محصل' : 'Uncollected')}
                    </span>
                  </div>
                  {/* Buffet ONLY: total / paid / remaining of the buffet
                      alone. Room money never appears on a buffet card —
                      a room payment settles the folio, not the buffet,
                      so showing the folio due here (e.g. 4,621.50 for a
                      card whose buffet is 85.50) was the confusion
                      Muhammad reported. */}
                  <div className="grid grid-cols-3 gap-2 text-center">
                    <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800">
                      <div className="text-slate-500">{ar ? 'إجمالي البوفيه' : 'Buffet total'}</div>
                      <div className="font-extrabold text-sm">{fmtMoney(c.fbTotal, cur)}</div>
                    </div>
                    <div className="p-2 rounded-lg bg-emerald-50 dark:bg-emerald-900/20">
                      <div className="text-slate-500">{ar ? 'مدفوع البوفيه' : 'Buffet paid'}</div>
                      <div className="font-extrabold text-sm text-emerald-700 dark:text-emerald-300">{fmtMoney(buffetPaid(c), cur)}</div>
                    </div>
                    <div className="p-2 rounded-lg bg-amber-50 dark:bg-amber-900/20">
                      <div className="text-slate-500">{ar ? 'متبقي البوفيه' : 'Buffet due'}</div>
                      <div className="font-extrabold text-sm text-amber-700 dark:text-amber-300">{fmtMoney(buffetRemaining(c), cur)}</div>
                    </div>
                  </div>
                  {buffetPending(c) > 0 && (
                    <div className="text-[11px] text-amber-600 dark:text-amber-400 font-bold">
                      {ar ? `بانتظار اعتماد المدير: ${fmtMoney(buffetPending(c), cur)} — يُخصم من المتبقي بعد الاعتماد` : `Pending manager approval: ${fmtMoney(buffetPending(c), cur)} — deducted from the remaining after approval`}
                    </div>
                  )}
                  {c.openOrders.length > 0 && (
                    <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800 space-y-1">
                      <button onClick={() => setExpandedCard(expandedCard === c.bookingId ? null : c.bookingId)} className="w-full flex justify-between font-bold">
                        <span>{ar ? 'ملخص الأصناف:' : 'Items summary:'} ({c.openOrders.length})</span>
                        <span>{expandedCard === c.bookingId ? '▴' : '▾'}</span>
                      </button>
                      {expandedCard === c.bookingId && c.openOrders.map((o) => {
                        const paid = Number(o.paid_amount || 0);
                        const pending = Number(o.pending_amount || 0);
                        const remaining = orderRemaining(o);
                        return (
                          <div key={o.id} className="flex items-start justify-between gap-2">
                            <div>
                              <div>{o.order_number} — {o.lines.map((l) => `${ar ? l.name_ar : l.name_en} × ${l.quantity}`).join('، ')}</div>
                              <div className="text-[11px] text-slate-500">
                                {ar ? 'الإجمالي' : 'Total'} {fmtMoney(o.total_amount, cur)}
                                {paid > 0 && <> • {ar ? 'مدفوع' : 'Paid'} <b className="text-emerald-600">{fmtMoney(paid, cur)}</b></>}
                                {pending > 0 && <> • {ar ? 'بانتظار الاعتماد' : 'Pending approval'} <b className="text-amber-600">{fmtMoney(pending, cur)}</b></>}
                                {remaining > 0
                                  ? <> • {ar ? 'متبقٍ' : 'Remaining'} <b className="text-red-600">{fmtMoney(remaining, cur)}</b></>
                                  : <> • <b className="text-emerald-600">{ar ? 'مدفوع ✓' : 'Paid ✓'}</b></>}
                              </div>
                            </div>
                            {remaining > 0 && (
                              <button
                                onClick={() => openOrderPay(c, o)}
                                className="shrink-0 px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold"
                              >
                                {ar ? 'ادفع' : 'Pay'}
                              </button>
                            )}
                            {paid > 0 && (
                              <button
                                onClick={() => openRefund(o)}
                                className="shrink-0 px-2 py-1 rounded-lg border text-xs font-bold text-orange-600"
                                title={ar ? 'استرداد جزئي مما تم تحصيله (بانتظار اعتماد المدير)' : 'Partial refund of what was collected (pending manager approval)'}
                              >
                                {ar ? 'استرداد' : 'Refund'}
                              </button>
                            )}
                            <button
                              onClick={() => openKot(o.id)}
                              className="shrink-0 px-2 py-1 rounded-lg border text-xs font-bold"
                              title={ar ? 'تذكرة المطبخ' : 'Kitchen ticket'}
                            >
                              {ar ? 'مطبخ' : 'KOT'}
                            </button>
                            {paid === 0 && pending === 0 && (
                              <button
                                onClick={() => openEditOrder(o)}
                                className="shrink-0 px-2 py-1 rounded-lg border text-xs font-bold"
                                title={ar ? 'تعديل الطلب قبل الدفع' : 'Edit order before payment'}
                              >
                                {ar ? 'تعديل' : 'Edit'}
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                  <div className="flex gap-2">
                    <button
                      onClick={() => openOrderFor(c)}
                      disabled={!c.inHouse}
                      title={!c.inHouse ? (ar ? 'النزيل غادر — لا يمكن عمل طلب جديد' : 'Guest checked out — no new orders') : ''}
                      className="flex-1 py-2 rounded-lg bg-amber-500 text-slate-950 font-bold flex items-center justify-center gap-1 disabled:opacity-40"
                    >
                      <Plus className="w-4 h-4" /> {ar ? 'طلب جديد' : 'New Order'}
                    </button>
                    {/* Repeat last order (program item 7, GAP §7): same
                        items + quantities as the guest's last confirmed
                        order, as a new order. Disabled when the guest
                        is not in-house or never ordered — the tooltip
                        says which. */}
                    <button
                      onClick={() => repeatLastOrder(c)}
                      disabled={!c.inHouse || !c.lastOrder}
                      title={
                        !c.inHouse
                          ? (ar ? 'النزيل غادر — لا يمكن تكرار طلب' : 'Guest checked out — cannot repeat an order')
                          : !c.lastOrder
                            ? (ar ? 'لا يوجد طلب سابق لهذا النزيل' : 'This guest has no previous order')
                            : (ar ? `تكرار آخر طلب ${c.lastOrder.orderNumber}: ${c.lastOrder.lines.map((l) => `${l.nameAr} × ${l.quantity}`).join('، ')}` : `Repeat last order ${c.lastOrder.orderNumber}: ${c.lastOrder.lines.map((l) => `${l.nameEn} × ${l.quantity}`).join(', ')}`)
                      }
                      className="flex-1 py-2 rounded-lg bg-violet-600 text-white font-bold flex items-center justify-center gap-1 disabled:opacity-40"
                    >
                      <RotateCcw className="w-4 h-4" /> {ar ? 'تكرار آخر طلب' : 'Repeat Last Order'}
                    </button>
                    {buffetRemaining(c) > 0 && (
                      <button
                        onClick={() => openCardPay(c)}
                        className="flex-1 py-2 rounded-lg bg-emerald-600 text-white font-bold flex items-center justify-center gap-1"
                      >
                        <Banknote className="w-4 h-4" /> {ar ? 'ادفع البوفيه' : 'Pay Buffet'}
                      </button>
                    )}
                    <button
                      onClick={() => setCardDetails(c)}
                      className="px-3 py-2 rounded-lg border font-bold flex items-center gap-1"
                    >
                      <Receipt className="w-4 h-4" /> {ar ? 'تفاصيل البوفيه' : 'Buffet Details'}
                    </button>
                    {c.openOrders.length > 0 && (
                      <button
                        onClick={() => setCardModal({ kind: 'close', card: c })}
                        className="px-3 py-2 rounded-lg bg-slate-800 text-white font-bold"
                      >
                        {ar ? 'إغلاق البطاقة' : 'Close Card'}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          <Pagination page={cardsPager.page} totalPages={cardsPager.totalPages} onPage={cardsPager.setPage} total={filteredCards.length} perPage={cardsPerPage} lang={lang} />
          </>
          )}
          {cardsView === 'credit' && (
          <>
          {/* ===== Credit-customer cards (migration 013) ===== */}
          {/* A walk-in sitting in reception with his own card: orders
              accumulate on it, he pays when he leaves. Shown alongside
              the guest cards, clearly labelled — never lumped with
              guest folios. */}
          <div className="pt-3 border-t">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-extrabold text-sm flex items-center gap-1.5">
                <CreditCard className="w-4 h-4 text-teal-600" />
                {ar ? 'كروت العملاء الآجلين (جالسين في الريسبشن)' : 'Credit-customer cards (sitting in reception)'}
                <span className="px-2 py-0.5 rounded-full bg-teal-100 text-teal-800 dark:bg-teal-900/40 dark:text-teal-200 text-[11px]">
                  {creditCards.filter((c) => c.status === 'OPEN').length} {ar ? 'كارت مفتوح' : 'open'} • {ar ? 'متبقي آجل' : 'Credit due'} {fmtMoney(creditCards.reduce((s, c) => s + (c.status === 'OPEN' ? c.remaining : 0), 0), cur)}
                </span>
              </div>
              <button
                onClick={() => setCreditModal(true)}
                className="px-3 py-2 rounded-lg bg-teal-600 text-white text-xs font-bold flex items-center gap-1"
              >
                <Plus className="w-4 h-4" /> {ar ? 'فتح كارت عميل جديد' : 'Open new credit card'}
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs font-bold mt-2">
              {(['ALL', 'OPEN', 'CLOSED'] as const).map((f) => (
                <button
                  key={f}
                  onClick={() => setCreditFilter(f)}
                  className={`px-3 py-1.5 rounded-full border ${creditFilter === f ? 'bg-teal-600 text-white border-teal-600' : 'bg-white dark:bg-slate-900'}`}
                >
                  {f === 'ALL' ? (ar ? 'الكل' : 'All') : f === 'OPEN' ? (ar ? 'مفتوح' : 'Open') : (ar ? 'مغلق' : 'Closed')}
                </button>
              ))}
              <span className="text-slate-500 font-normal">
                {ar ? 'العميل يطلب على الكارت ويدفع عند المغادرة — الدفع جزئي مسموح، والكارت يُغلق تلقائياً عند اكتمال السداد.' : 'The customer orders on the card and pays when leaving — partial payment allowed, the card closes automatically when fully paid.'}
              </span>
            </div>
            {visibleCreditCards.length === 0 && (
              <div className="p-4 mt-2 text-center text-slate-500 text-xs bg-white dark:bg-slate-900 rounded-xl border">
                {ar ? 'لا توجد كروت عملاء آجلين بعد — افتح كارتاً لعميل جالس في الريسبشن من الزر أعلاه' : 'No credit-customer cards yet — open one for a customer sitting in reception from the button above'}
              </div>
            )}
            <div className="grid md:grid-cols-2 xl:grid-cols-4 gap-3 mt-2">
              {pageCreditCards.map((c) => (
                <div key={c.id} className="bg-white dark:bg-slate-900 rounded-xl border p-4 text-xs space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="font-extrabold text-sm flex items-center gap-1.5">
                        <CreditCard className="w-4 h-4 text-teal-600" />
                        {c.nameAr}
                      </div>
                      <div className="text-slate-500">
                        {c.phone ? <span dir="ltr">{c.phone}</span> : (ar ? 'بدون هاتف' : 'No phone')} • {ar ? 'فتح' : 'Opened'} {c.openedAt}
                        {c.status === 'CLOSED' && c.closedAt ? ` • ${ar ? 'أُغلق' : 'Closed'} ${c.closedAt}` : ''}
                      </div>
                    </div>
                    <span className={`px-2 py-1 rounded-full font-bold ${
                      c.status === 'CLOSED' ? 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200'
                      : c.remaining > 0 ? 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200'
                      : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200'
                    }`}>
                      {c.status === 'CLOSED' ? (ar ? 'مغلق — مسدد' : 'Closed — paid') : c.remaining > 0 ? (ar ? 'مفتوح — عليه متبقي' : 'Open — due') : (ar ? 'مفتوح' : 'Open')}
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-2 text-center">
                    <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800">
                      <div className="text-slate-500">{ar ? 'إجمالي الكارت' : 'Card total'}</div>
                      <div className="font-extrabold text-sm">{fmtMoney(c.total, cur)}</div>
                    </div>
                    <div className="p-2 rounded-lg bg-emerald-50 dark:bg-emerald-900/20">
                      <div className="text-slate-500">{ar ? 'مدفوع' : 'Paid'}</div>
                      <div className="font-extrabold text-sm text-emerald-700 dark:text-emerald-300">{fmtMoney(c.paid, cur)}</div>
                    </div>
                    <div className="p-2 rounded-lg bg-amber-50 dark:bg-amber-900/20">
                      <div className="text-slate-500">{ar ? 'المتبقي' : 'Remaining'}</div>
                      <div className="font-extrabold text-sm text-amber-700 dark:text-amber-300">{fmtMoney(c.remaining, cur)}</div>
                    </div>
                  </div>
                  {c.orders.length > 0 && (
                    <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800 space-y-1">
                      <div className="font-bold">{ar ? 'ملخص الطلبات:' : 'Orders summary:'}</div>
                      {c.orders.map((o) => (
                        <div key={o.id} className="flex justify-between">
                          <span>{o.order_number} — {o.lines.map((l) => `${ar ? l.name_ar : l.name_en} × ${l.quantity}`).join('، ')}</span>
                          <b>{fmtMoney(o.total_amount, cur)}</b>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="flex flex-wrap gap-2">
                    {c.status === 'OPEN' && (
                      <>
                        <button
                          onClick={() => openOrderForCredit(c)}
                          className="flex-1 py-2 rounded-lg bg-teal-600 text-white font-bold flex items-center justify-center gap-1"
                        >
                          <Plus className="w-4 h-4" /> {ar ? 'طلب جديد' : 'New Order'}
                        </button>
                        <button
                          onClick={() => { setCreditPayModal({ card: c }); }}
                          disabled={c.remaining <= 0}
                          className="flex-1 py-2 rounded-lg bg-emerald-500 text-white font-bold disabled:opacity-40"
                        >
                          {ar ? 'دفع' : 'Pay'}
                        </button>
                      </>
                    )}
                    <button
                      onClick={() => setCreditDetails(c)}
                      className="px-3 py-2 rounded-lg border font-bold flex items-center gap-1"
                    >
                      <Receipt className="w-4 h-4" /> {ar ? 'تفاصيل' : 'Details'}
                    </button>
                    {c.status === 'OPEN' && c.total === 0 && (
                      <button
                        onClick={() => closeCreditCard(c)}
                        className="px-3 py-2 rounded-lg bg-slate-800 text-white font-bold"
                      >
                        {ar ? 'إغلاق' : 'Close'}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
            <Pagination page={creditPager.page} totalPages={creditPager.totalPages} onPage={creditPager.setPage} total={visibleCreditCards.length} perPage={cardsPerPage} lang={lang} />
          </div>
          </>
          )}

          {cardsView === 'staff' && (
          <>
          {/* ===== Staff cards (one card per employee — total / paid /
              remaining, exactly like the guest room cards) ===== */}
          <div className="pt-3 border-t">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-extrabold text-sm flex items-center gap-1.5">
                <Users className="w-4 h-4 text-violet-600" />
                {ar ? 'كروت الموظفين — طلبات الموظفين والمديرين' : 'Staff cards — staff & manager orders'}
                <span className="px-2 py-0.5 rounded-full bg-violet-100 text-violet-800 dark:bg-violet-900/40 dark:text-violet-200 text-[11px]">
                  {staffAccounts.length} {ar ? 'موظف' : 'employees'} • {ar ? 'متبقي' : 'Due'} {fmtMoney(staffAccounts.reduce((s, a) => s + a.remaining, 0), cur)}
                </span>
              </div>
              <button
                onClick={() => setTab('staff')}
                className="px-3 py-2 rounded-lg border text-xs font-bold"
              >
                {ar ? 'حسابات الموظفين والتسوية' : 'Staff accounts & settlement'}
              </button>
            </div>
            <p className="text-[11px] text-slate-500 mt-2">
              {ar ? 'كارت لكل موظف: إجمالي طلباته ومدفوعه ومتبقيه. دوس "طلب جديد" لطلب موظف، و"تحصيل" لتحصيل المتبقي، و"تسوية نهاية الشهر" للخصم من الراتب أو التحصيل النقدي.' : 'One card per employee: total orders, paid and remaining. "New Order" starts a staff order, "Collect" takes a payment, "Month-end settle" deducts from payroll or collects cash.'}
            </p>
            {staffAccounts.length === 0 && (
              <div className="p-4 mt-2 text-center text-slate-500 text-xs bg-white dark:bg-slate-900 rounded-xl border">
                {ar ? 'لا توجد حسابات موظفين بعد — اطلب لموظف من تبويب "طلب موظفين ومديرين" وسيظهر كارتة هنا' : 'No staff accounts yet — order for an employee from the "Staff & Managers Order" tab and their card appears here'}
              </div>
            )}
            <div className="grid md:grid-cols-2 xl:grid-cols-4 gap-3 mt-2">
              {pageStaffCards.map((a) => (
                <StaffAccountCard
                  key={a.id}
                  acc={a}
                  ar={ar}
                  cur={cur}
                  onOrder={(acc) => openStaffOrder(acc.id)}
                  onCollect={(acc) => { setStaffPayModal({ acc }); }}
                  onSettle={(id) => settleStaff(id)}
                />
              ))}
            </div>
            <Pagination page={staffCardsPager.page} totalPages={staffCardsPager.totalPages} onPage={staffCardsPager.setPage} total={staffAccounts.length} perPage={cardsPerPage} lang={lang} />
          </div>
          </>
          )}
        </div>
      ) : (tab === 'order-guest' || tab === 'order-staff') ? (
        <div className="space-y-3">
          {/* Mode banner: the two order entries are visibly separate */}
          {tab === 'order-staff' ? (
            <div className="p-2.5 rounded-xl bg-violet-600 text-white text-xs font-bold flex items-center gap-2">
              <Users className="w-4 h-4 shrink-0" />
              <span>{ar ? 'طلب موظفين ومديرين — الطلب يُسجَّل على حساب الموظف (على الحساب) أو يُدفع الآن، ويظهر في كروت الموظفين.' : 'Staff & managers order — charged to the staff account (on account) or paid now, shown on staff cards.'}</span>
            </div>
          ) : (
            <div className="p-2.5 rounded-xl bg-amber-500 text-slate-950 text-xs font-bold flex items-center gap-2">
              <BedDouble className="w-4 h-4 shrink-0" />
              <span>{ar ? 'طلب نزيل — الطلب يُرحَّل على حساب الغرفة (الفوليو)، أو يُدفع مباشرة (عميل عام / عميل آجل).' : 'Guest order — charged to the room folio, or paid directly (walk-in / credit customer).'}</span>
            </div>
          )}
          {/* Categories + meal as ONE top chip row (audit §4): the
              sidebar squeezed the item grid into a narrow column and
              was the last <aside> on the page. */}
          <div className="w-full bg-white dark:bg-slate-900 rounded-xl border px-2.5 py-2 flex flex-wrap items-center gap-1.5 text-xs">
            <span className="font-extrabold px-1">{ar ? 'التصنيفات:' : 'Categories:'}</span>
            <button
              onClick={() => setCategoryFilter('ALL')}
              className={`px-3 py-1.5 rounded-full border font-bold ${categoryFilter === 'ALL' ? 'bg-amber-500 text-slate-950 border-amber-500' : 'bg-white dark:bg-slate-900'}`}
            >
              {ar ? 'الكل' : 'All'} ({menu.length})
            </button>
            {categories.map((c) => {
              const n = menu.filter((m) => m.category_id === c.id).length;
              return (
                <button
                  key={c.id}
                  onClick={() => setCategoryFilter(c.id)}
                  className={`px-3 py-1.5 rounded-full border font-bold ${categoryFilter === c.id ? 'bg-amber-500 text-slate-950 border-amber-500' : 'bg-white dark:bg-slate-900'}`}
                >
                  {ar ? c.name_ar : c.name_en} ({n})
                </button>
              );
            })}
            <span className="text-slate-300 dark:text-slate-600 px-1">|</span>
            <span className="font-extrabold px-1">{ar ? 'الوجبة:' : 'Meal:'}</span>
            {MEAL_PERIODS.map((m) => (
              <button
                key={m}
                onClick={() => setMealFilter(m)}
                className={`px-2 py-1 rounded-full border font-bold ${mealFilter === m ? 'bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950' : 'bg-white dark:bg-slate-900'}`}
              >
                {MEAL_AR[m]}
              </button>
            ))}
            <span className="ms-auto text-[11px] text-slate-500 hidden md:inline">
              {ar ? 'اختصارات: Ctrl+K بحث • F10 دفع • F9 تعليق • F2 خصم' : 'Shortcuts: Ctrl+K search • F10 pay • F9 hold • F2 discount'}
            </span>
          </div>
          <div className="flex flex-col lg:flex-row gap-3 items-start">

          {/* ===== Center: item grid (paginated — 12/9/6 per device) ===== */}
          <div className="flex-1 min-w-0 order-2">
            {/* P2-8 quick picks: today's most-ordered items, one tap to
                add — the favourites row. Photos are deferred (no
                storage bucket yet — see the endpoint note). */}
            {quickPicks.length > 0 && (
              <div className="mb-2.5 flex flex-wrap items-center gap-1.5">
                <span className="text-xs font-extrabold flex items-center gap-1"><Star className="w-3.5 h-3.5 text-amber-500" /> {ar ? 'الأكثر طلباً اليوم:' : 'Most ordered today:'}</span>
                {quickPicks.map((p) => {
                  const it = menu.find((m) => m.id === p.id);
                  if (!it) return null;
                  const inCart = cart[it.id] || 0;
                  const out = it.stock_available !== null && it.stock_available <= 0;
                  return (
                    <button
                      key={p.id}
                      onClick={() => setQty(it.id, inCart + 1)}
                      disabled={out}
                      className="px-3 py-1.5 rounded-full border bg-amber-50 dark:bg-amber-900/20 font-bold text-xs flex items-center gap-1.5 disabled:opacity-40"
                    >
                      {ar ? it.name_ar : it.name_en} • {fmtMoney(it.sale_price, cur)}
                      <span className="text-slate-500">×{p.qtyToday}</span>
                      {inCart > 0 && <span className="w-5 h-5 rounded-full bg-amber-500 text-slate-950 text-[11px] font-bold flex items-center justify-center">{inCart}</span>}
                    </button>
                  );
                })}
              </div>
            )}
            <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-2.5">
              {pageMenu.map((it) => {
                const inCart = cart[it.id] || 0;
                const out = it.stock_available !== null && it.stock_available <= 0;
                return (
                  <button
                    key={it.id}
                    onClick={() => setQty(it.id, inCart + 1)}
                    disabled={out}
                    className="bg-white dark:bg-slate-900 rounded-xl border p-3 text-start hover:border-amber-500 disabled:opacity-50 disabled:hover:border-slate-200"
                  >
                    <div className="flex items-start justify-between gap-1">
                      <span className="font-bold text-xs leading-snug">{ar ? it.name_ar : it.name_en}</span>
                      {inCart > 0 && <span className="w-6 h-6 shrink-0 rounded-full bg-amber-500 text-slate-950 text-xs font-bold flex items-center justify-center">{inCart}</span>}
                    </div>
                    <div className="mt-1.5 flex items-center justify-between">
                      <span className="font-extrabold text-sm">{fmtMoney(it.sale_price, cur)}</span>
                      <span className={`text-[11px] font-bold flex items-center gap-0.5 ${it.low_stock ? 'text-red-600' : 'text-slate-500'}`}>
                        {it.low_stock && <AlertTriangle className="w-3 h-3" />}
                        {it.stock_available === null
                          ? (ar ? 'متوفر' : 'Available')
                          : `${ar ? 'الرصيد:' : 'Stock:'} ${it.stock_available} ${ar ? 'قطعة' : 'pcs'}`}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-400">{it.code} • {MEAL_AR[it.meal_period] || it.meal_period}</div>
                  </button>
                );
              })}
              {filteredMenu.length === 0 && (
                <div className="col-span-full p-4 text-center text-slate-500 text-xs bg-white dark:bg-slate-900 rounded-xl border">
                  {ar ? 'لا توجد أصناف مطابقة للبحث' : 'No matching menu items'}
                </div>
              )}
            </div>
            <Pagination page={itemsPager.page} totalPages={itemsPager.totalPages} onPage={itemsPager.setPage} total={filteredMenu.length} perPage={itemsPerPage} lang={lang} />

            {tab === 'order-staff' ? (
              /* Staff chips strip: every active employee — tap to order
                 for them. Their remaining balance shows on the chip. */
              <div className="mt-3 flex gap-2 overflow-x-auto pb-1">
                {employees.filter((e) => e.is_active).map((e) => {
                  const acc = staffAccounts.find((a) => a.id === e.id);
                  return (
                    <button
                      key={e.id}
                      onClick={() => setActiveKey(`staff:${e.id}`)}
                      className={`shrink-0 px-3 py-2 rounded-xl border text-start text-xs ${
                        activeKey === `staff:${e.id}` ? 'bg-violet-600 text-white border-violet-600 font-extrabold' : 'bg-white dark:bg-slate-900'
                      }`}
                    >
                      <div className="font-extrabold flex items-center gap-1"><Users className="w-3.5 h-3.5" /> {e.full_name}</div>
                      <div className="opacity-80">{e.department}</div>
                      <div className="font-bold">{ar ? 'المتبقي:' : 'Due:'} {fmtMoney(acc?.remaining || 0, cur)}</div>
                    </button>
                  );
                })}
                {employees.filter((e) => e.is_active).length === 0 && (
                  <div className="p-3 text-xs text-slate-500 bg-white dark:bg-slate-900 rounded-xl border">{ar ? 'جارٍ تحميل الموظفين…' : 'Loading employees…'}</div>
                )}
              </div>
            ) : (
            <>
            {/* Room cards strip under the grid — ONLY checked-in guests
                (eligible for new orders). CONFIRMED-not-arrived and
                CHECKED_OUT guests never appear here. */}
            <div className="mt-3 flex gap-2 overflow-x-auto pb-1">
              {eligibleCards.map((c) => (
                <button
                  key={c.bookingId}
                  onClick={() => { setActiveKey(`booking:${c.bookingId}`); setOrderMode('ROOM'); }}
                  className={`shrink-0 px-3 py-2 rounded-xl border text-start text-xs ${
                    activeKey === `booking:${c.bookingId}` ? 'bg-amber-500 text-slate-950 border-amber-500 font-extrabold' : 'bg-white dark:bg-slate-900'
                  }`}
                >
                  <div className="font-extrabold flex items-center gap-1"><BedDouble className="w-3.5 h-3.5" /> {ar ? 'غرفة' : 'Room'} {c.rooms.join('، ') || '—'} • {c.bookingNumber}</div>
                  <div className="opacity-80">{c.guestNameAr}</div>
                  <div className="font-bold">{ar ? 'المفتوح:' : 'Open:'} {fmtMoney(c.openTotal, cur)}</div>
                </button>
              ))}
              <button
                onClick={() => { setActiveKey('walkin'); setOrderMode('TAKEAWAY'); }}
                className={`shrink-0 px-3 py-2 rounded-xl border text-start text-xs ${
                  isWalkIn ? 'bg-amber-500 text-slate-950 border-amber-500 font-extrabold' : 'bg-white dark:bg-slate-900'
                }`}
              >
                <div className="font-extrabold flex items-center gap-1"><User className="w-3.5 h-3.5" /> {ar ? 'عميل عام' : 'Walk-in'}</div>
                <div className="opacity-80">{ar ? 'دفع مباشر' : 'Direct payment'}</div>
              </button>
              {/* Open credit cards (migration 013): a walk-in sitting in
                  reception — record his orders on his card, he pays
                  when he leaves. */}
              {creditCards.filter((c) => c.status === 'OPEN').map((c) => (
                <button
                  key={c.id}
                  onClick={() => { setActiveKey(`credit:${c.id}`); setOrderMode('ROOM'); }}
                  className={`shrink-0 px-3 py-2 rounded-xl border text-start text-xs ${
                    activeKey === `credit:${c.id}` ? 'bg-teal-600 text-white border-teal-600 font-extrabold' : 'bg-white dark:bg-slate-900'
                  }`}
                >
                  <div className="font-extrabold flex items-center gap-1"><CreditCard className="w-3.5 h-3.5" /> {ar ? 'عميل آجل' : 'Credit'} • {c.nameAr}</div>
                  <div className="opacity-80">{c.phone || (ar ? 'بدون هاتف' : 'No phone')}</div>
                  <div className="font-bold">{ar ? 'المتبقي:' : 'Due:'} {fmtMoney(c.remaining, cur)}{c.creditLimit > 0 ? ` / ${ar ? 'الحد' : 'limit'} ${fmtMoney(c.creditLimit, cur)}` : ''}</div>
                </button>
              ))}
            </div>
            </>
            )}

            {/* Held drafts */}
            {held.length > 0 && (
              <div className="mt-2 bg-white dark:bg-slate-900 rounded-xl border p-3 text-xs space-y-1.5">
                <div className="font-extrabold flex items-center gap-1"><Clock className="w-4 h-4 text-amber-500" /> {ar ? 'طلبات معلقة:' : 'Held orders:'}</div>
                {held.map((h) => (
                  <div key={h.key} className="flex items-center justify-between gap-2">
                    <span>{h.label} — {Object.values(h.cart).reduce((s, q) => s + q, 0)} {ar ? 'صنف' : 'items'}</span>
                    <button onClick={() => resumeHeld(h)} className="px-2.5 py-1 rounded-lg bg-amber-500 text-slate-950 font-bold">{ar ? 'استئناف' : 'Resume'}</button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* ===== Left order panel: the room/guest card. No inner scroll
              (audit §4) — the posted-orders list moved back to the card
              itself, so the panel is just the picker + cart + totals. ===== */}
          <div className="w-full lg:w-80 shrink-0 bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-3 text-xs h-fit order-3">
            <div className="font-extrabold text-sm flex items-center gap-1.5">
              <ShoppingBag className="w-4 h-4 text-amber-500" />
              {isCredit
                ? `${ar ? 'بطاقة عميل آجل' : 'Credit Card'} • ${activeCredit?.nameAr || ''}`
                : isStaff
                ? `${ar ? 'بطاقة موظف' : 'Staff Card'} • ${activeStaff?.full_name || ''}`
                : isWalkIn ? (ar ? 'بطاقة عميل عام' : 'Walk-in Card') : `${ar ? 'بطاقة الغرفة' : 'Room Card'} ${activeCard?.rooms.join('، ') || ''}`}
            </div>
            {/* Picker is split by order entry: guest orders list ONLY
                checked-in guests + walk-in + open credit cards; staff
                orders list ONLY employees. A guest who is only CONFIRMED
                or already CHECKED_OUT is not listed. */}
            <label className="block">
              <span className="font-bold block mb-1">{tab === 'order-staff' ? (ar ? 'اختر الموظف / المدير' : 'Choose employee / manager') : (ar ? 'اختر الغرفة / النزيل / العميل الآجل' : 'Choose room / guest / credit customer')}</span>
              <select
                value={activeKey}
                onChange={(e) => {
                  const v = e.target.value;
                  setActiveKey(v);
                  setOrderMode(v === 'walkin' ? 'TAKEAWAY' : 'ROOM');
                }}
                className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800"
              >
                {tab === 'order-staff' ? (
                  <>
                    {employees.filter((e) => e.is_active).map((e) => (
                      <option key={e.id} value={`staff:${e.id}`}>
                        {ar ? 'موظف:' : 'Staff:'} {e.full_name} ({e.department})
                      </option>
                    ))}
                    {employees.filter((e) => e.is_active).length === 0 && (
                      <option value="">{ar ? 'جارٍ تحميل الموظفين…' : 'Loading employees…'}</option>
                    )}
                  </>
                ) : (
                  <>
                    {eligibleCards.map((c) => (
                      <option key={c.bookingId} value={`booking:${c.bookingId}`}>
                        {ar ? 'غرفة' : 'Room'} {c.rooms.join('، ')} • {c.guestNameAr} ({c.bookingNumber}) — {ar ? 'متبقي' : 'Due'} {fmtMoney(c.folioDue, cur)}
                      </option>
                    ))}
                    <option value="walkin">{ar ? 'عميل عام (بدون غرفة)' : 'Walk-in (no room)'}</option>
                    {creditCards.filter((c) => c.status === 'OPEN').map((c) => (
                      <option key={c.id} value={`credit:${c.id}`}>
                        {ar ? 'عميل آجل:' : 'Credit:'} {c.nameAr} — {ar ? 'متبقي' : 'Due'} {fmtMoney(c.remaining, cur)}
                      </option>
                    ))}
                  </>
                )}
              </select>
              <span className="text-[11px] text-slate-500 block mt-1">
                {tab === 'order-staff'
                  ? (ar ? 'طلبات الموظفين والمديرين فقط — تُسجَّل على حساب الموظف أو تُدفع الآن، ولا تختلط بحسابات النزلاء.' : 'Staff & manager orders only — charged to the staff account or paid now, never mixed with guest folios.')
                  : (ar ? 'يظهر فقط النزلاء المسجل دخولهم — الحاجز الذي لم يدخل بعد أو الذي غادر لا يظهر.' : 'Only checked-in guests appear — a guest who has not arrived or has checked out is not listed.')}
              </span>
            </label>
            {isCredit && activeCredit && (
              <div className="p-2.5 rounded-lg bg-teal-50 dark:bg-teal-900/20 space-y-1">
                <div className="flex justify-between"><span>{ar ? 'العميل' : 'Customer'}</span><b>{activeCredit.nameAr}</b></div>
                {activeCredit.phone && <div className="flex justify-between"><span>{ar ? 'الهاتف' : 'Phone'}</span><b dir="ltr">{activeCredit.phone}</b></div>}
                <div className="flex justify-between"><span>{ar ? 'إجمالي الكارت' : 'Card total'}</span><b>{fmtMoney(activeCredit.total, cur)}</b></div>
                <div className="flex justify-between"><span>{ar ? 'مدفوع' : 'Paid'}</span><b className="text-emerald-600">{fmtMoney(activeCredit.paid, cur)}</b></div>
                <div className="flex justify-between"><span>{ar ? 'المتبقي عليه' : 'Remaining'}</span><b className="text-red-600">{fmtMoney(activeCredit.remaining, cur)}</b></div>
                <div className="text-[11px] text-slate-500">{ar ? 'الطلبات تُسجَّل على الكارت الآن، والعميل يدفع عند المغادرة — الدفع من تبويب الكروت.' : 'Orders are recorded on the card now; the customer pays when leaving — pay from the Cards tab.'}</div>
              </div>
            )}
            {isStaff && activeStaff && (
              <div className="p-2.5 rounded-lg bg-violet-50 dark:bg-violet-900/20 space-y-1">
                <div className="flex justify-between"><span>{ar ? 'الموظف' : 'Employee'}</span><b>{activeStaff.full_name}</b></div>
                <div className="flex justify-between"><span>{ar ? 'القسم' : 'Department'}</span><b>{activeStaff.department}</b></div>
                <div className="grid grid-cols-2 gap-1 pt-1">
                  <button
                    onClick={() => setStaffPayMode('PAY_NOW')}
                    className={`py-1.5 rounded-lg border font-bold ${staffPayMode === 'PAY_NOW' ? 'bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950' : ''}`}
                  >{ar ? 'يدفع الآن' : 'Pay now'}</button>
                  <button
                    onClick={() => setStaffPayMode('ON_ACCOUNT')}
                    className={`py-1.5 rounded-lg border font-bold ${staffPayMode === 'ON_ACCOUNT' ? 'bg-violet-600 text-white' : ''}`}
                  >{ar ? 'على الحساب' : 'On account'}</button>
                </div>
                <div className="text-[11px] text-slate-500">
                  {staffPayMode === 'ON_ACCOUNT'
                    ? (ar ? 'يُسجَّل على حساب الموظف ويُحصَّل لاحقاً أو يُخصم آخر الشهر من التسوية.' : 'Charged to the staff account — collected later or deducted at month-end settlement.')
                    : (ar ? 'يدفع الموظف نقداً الآن من الخزينة المختارة.' : 'The employee pays cash now into the selected cash box.')}
                </div>
              </div>
            )}
            {activeCard && (
              <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800 space-y-1">
                <div className="flex justify-between"><span>{ar ? 'النزيل' : 'Guest'}</span><b>{activeCard.guestNameAr}</b></div>
                <div className="flex justify-between"><span>{ar ? 'الحجز' : 'Booking'}</span><b>{activeCard.bookingNumber}</b></div>
                <div className="flex justify-between"><span>{ar ? 'المفتوح من المطعم' : 'Open F&B total'}</span><b>{fmtMoney(activeCard.openTotal, cur)}</b></div>
                <div className="flex justify-between"><span>{ar ? 'المتبقي على حساب النزيل (فوليو)' : 'Folio balance due'}</span><b className={activeCard.folioDue > 0 ? 'text-red-600' : 'text-emerald-600'}>{fmtMoney(activeCard.folioDue, cur)}</b></div>
              </div>
            )}

            {/* Order type: takeaway / delivery — walk-in only. Guest
                orders are always on the room card (folio) and staff
                orders are always type STAFF, so this row is hidden
                for them. The hotel has no buffet hall. */}
            {!isStaff && isWalkIn && (
            <div>
              <div className="font-bold mb-1">{ar ? 'نوع الطلب' : 'Order type'}</div>
              <div className="grid grid-cols-3 gap-1">
                <button onClick={() => setOrderMode('TAKEAWAY')} className={`py-1.5 rounded-lg border font-bold ${orderMode === 'TAKEAWAY' ? 'bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950' : ''}`}>{ar ? 'استلام من المحل' : 'Pickup'}</button>
                <button onClick={() => setOrderMode('DELIVERY')} className={`py-1.5 rounded-lg border font-bold ${orderMode === 'DELIVERY' ? 'bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950' : ''}`}>{ar ? 'دليفري' : 'Delivery'}</button>
                <span className="py-1.5 text-center text-slate-400">{ar ? 'دفع مباشر' : 'Direct pay'}</span>
              </div>
            </div>
            )}

            {isWalkIn && (
              <label className="block">
                <span className="font-bold block mb-1">{ar ? 'اسم العميل' : 'Customer name'}</span>
                <input
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                  placeholder={ar ? 'أدخل اسم العميل…' : 'Customer name…'}
                  className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800"
                />
              </label>
            )}
            {/* Walk-in defer one-tap (P2-9): the customer is sitting in
                reception and will pay when he leaves — one tap turns
                the typed name into a credit card and switches the
                order onto it instead of forcing direct payment. */}
            {isWalkIn && customerName.trim() && (
              <button
                onClick={() => { setCreditForm({ name: customerName.trim(), phone: '', notes: '', creditLimit: '' }); setCreditModal(true); }}
                className="w-full py-2 rounded-lg bg-teal-600 text-white font-bold"
              >
                {ar ? 'فتح تبويب لهذا العميل (آجل — يدفع عند المغادرة)' : 'Open a tab for this customer (credit — pays when leaving)'}
              </button>
            )}

            {/* Cash destination for direct-pay (walk-in) orders — defaults
                to the FB sub-box (CB-FB), else the front-desk box. Room
                charges post to the room folio; this only picks the till
                that receives walk-in cash. */}
            {(isWalkIn || (isStaff && staffPayMode === 'PAY_NOW')) && directCurrencies.length > 1 && (
              <FxCurrencyPicker
                baseCurrency={cur}
                currencies={directCurrencies}
                value={directCurrency}
                onChange={(c) => {
                  directFx.ensureRate(c);
                  setDirectCurrency(c);
                  setDirectStaleConfirmed(false);
                }}
                rateInfo={directFx.rates[directCurrency]}
                staleConfirmed={directStaleConfirmed}
                onStaleConfirmed={setDirectStaleConfirmed}
                ar={ar}
              />
            )}
            {(isWalkIn || (isStaff && staffPayMode === 'PAY_NOW')) && directCurrency !== cur && (
              <label className="block">
                <span className="font-bold block mb-1">{ar ? `المبلغ المستلم (${directCurrency})` : `Tendered (${directCurrency})`}</span>
                <input
                  type="text" inputMode="decimal" value={directTendered}
                  onChange={(e) => setDirectTendered(e.target.value.replace(/[^0-9.]/g, ''))}
                  placeholder={directFx.rateFor(directCurrency) ? String(Math.ceil((draftTotal / (directFx.rateFor(directCurrency) || 1)) * 100) / 100) : '0.00'}
                  className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800 font-extrabold"
                />
                {directTendered && directFx.rateFor(directCurrency) && (
                  <span className="text-[11px] font-bold text-blue-600">
                    {ar
                      ? `= ${fmtMoney(Number((Number(directTendered) * (directFx.rateFor(directCurrency) || 0)).toFixed(2)), cur)} — الإجمالي ${fmtMoney(draftTotal, cur)}${Number(directTendered) * (directFx.rateFor(directCurrency) || 0) > draftTotal ? ` — الباقي ${fmtMoney(Number((Number(directTendered) * (directFx.rateFor(directCurrency) || 0) - draftTotal).toFixed(2)), cur)}` : ''}`
                      : `= ${fmtMoney(Number((Number(directTendered) * (directFx.rateFor(directCurrency) || 0)).toFixed(2)), cur)} — total ${fmtMoney(draftTotal, cur)}`}
                  </span>
                )}
                {directFx.rateBlockAr(directCurrency, directStaleConfirmed) && (
                  <span className="block text-[11px] font-bold text-rose-600">{directFx.rateBlockAr(directCurrency, directStaleConfirmed)}</span>
                )}
              </label>
            )}
            {(isWalkIn || (isStaff && staffPayMode === 'PAY_NOW')) && (
              <div className="font-bold text-emerald-700 dark:text-emerald-300 text-[11px]">
                {ar ? 'سداد نقدي — يتحصّل في خزنة البوفيه' : 'Cash — collected into the buffet safe'}
              </div>
            )}
            {(isWalkIn || (isStaff && staffPayMode === 'PAY_NOW')) && payMethodsError && (
              <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 text-[11px] font-semibold">
                {ar ? 'تعذّر تحميل طرق الدفع — حدّث الصفحة، ولو استمرت بلّغ المدير.' : 'Could not load payment methods — refresh.'}
              </div>
            )}
            {(isWalkIn || (isStaff && staffPayMode === 'PAY_NOW')) && payMethods && !containerId && (
              <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 text-[11px] font-semibold">
                {ar ? `السداد النقدي مش متاح بعملة ${directCurrency} في البوفيه — اختر عملة تانية، أو خلّي المدير يربط حساب نقدي بيها من الإعدادات.` : `Cash cannot collect in ${directCurrency} at the buffet — pick another currency.`}
              </div>
            )}
            {!isWalkIn && !isStaff && !isCredit && (
              <div className="text-[11px] text-slate-500">{ar ? 'طلب الغرفة يُرحَّل على حساب النزيل (الفوليو) — السداد يُسجَّل من الحجوزات.' : 'Room orders post to the guest folio — settlement is recorded from Reservations.'}</div>
            )}
            {isCredit && (
              <div className="text-[11px] text-slate-500">{ar ? 'طلب العميل الآجل يُسجَّل على كارت العميل — لا يوجد دفع الآن، العميل يدفع عند المغادرة.' : 'Credit-customer orders go on the customer card — no payment now, the customer pays when leaving.'}</div>
            )}

            {/* Draft lines */}
            <div className="pt-2 border-t space-y-1.5">
              <div className="font-bold">{ar ? 'أصناف الطلب:' : 'Order lines:'}</div>
              {cartEntries.length === 0 && <div className="text-slate-500">{ar ? 'اضغط على صنف من الشبكة لإضافته' : 'Tap an item in the grid to add it'}</div>}
              {cartEntries.map(([id, q]) => {
                const it = menu.find((m) => m.id === Number(id));
                if (!it) return null;
                return (
                  <div key={id} className="flex items-center justify-between gap-2">
                    <span className="font-semibold">{ar ? it.name_ar : it.name_en}</span>
                    <span className="flex items-center gap-1.5">
                      <button onClick={() => setQty(it.id, q - 1)} className="w-6 h-6 rounded border">-</button>
                      <span className="w-5 text-center font-bold">{q}</span>
                      <button onClick={() => setQty(it.id, q + 1)} className="w-6 h-6 rounded bg-amber-500 text-slate-950 font-bold">+</button>
                      <button onClick={() => setQty(it.id, 0)} className="w-6 h-6 rounded border text-red-600" aria-label="remove">×</button>
                      <span className="w-16 text-end font-bold">{fmtMoney(it.sale_price * q, cur)}</span>
                    </span>
                  </div>
                );
              })}
            </div>

            {/* Totals like the reference cashier: subtotal / discount / cost / profit / VAT / grand total */}
            <div className="pt-2 border-t space-y-1.5">
              <div className="flex justify-between"><span>{ar ? 'المجموع الفرعي' : 'Subtotal'}</span><b>{fmtMoney(draftSubtotal, cur)}</b></div>
              <label className="flex justify-between items-center gap-2">
                <span>{ar ? 'الخصم على الفاتورة (F2)' : 'Discount (F2)'}</span>
                <input
                  ref={discountRef}
                  type="number" min="0" value={discounts[activeKey] || ''}
                  onChange={(e) => setDiscounts({ ...discounts, [activeKey]: e.target.value })}
                  className="w-24 px-2 py-1 rounded border bg-white dark:bg-slate-800 text-end"
                  placeholder="0"
                />
              </label>
              {draftDiscount > 0 && (
                <label className="flex justify-between items-center gap-2">
                  <span>{ar ? 'سبب الخصم (إجباري)' : 'Discount reason (required)'}</span>
                  <input
                    type="text"
                    value={discountReasons[activeKey] || ''}
                    onChange={(e) => setDiscountReasons({ ...discountReasons, [activeKey]: e.target.value })}
                    className="w-40 px-2 py-1 rounded border bg-white dark:bg-slate-800"
                    placeholder={ar ? 'مثال: عميل دائم / ترويج' : 'e.g. regular guest / promo'}
                  />
                </label>
              )}
              {draftDiscount > draftSubtotal * 0.1 && draftSubtotal > 0 && (
                <div className="p-2 rounded-lg bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-200 font-bold">
                  {ar ? '⚠️ الخصم أكبر من 10% — عند الترحيل يُرسَل الطلب للمدير للاعتماد (لا يُرحَّل مباشرة)، ويظهر بعد الاعتماد من مركز الاعتمادات.' : '⚠️ Discount over 10% — on posting, the order is sent to the manager for approval (it is not posted directly) and appears after approval in the Approvals Center.'}
                </div>
              )}
              {draftProfit < 0 && (
                <div className="p-2 rounded-lg bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-300 font-bold">
                  {ar ? '⚠️ تنبيه: الطلب ده بيتباع بخسارة — إجمالي البيع أقل من التكلفة. راجع الأسعار مع المدير قبل الترحيل.' : '⚠️ Warning: this order sells at a loss — sale total is below cost. Check prices with the manager before posting.'}
                </div>
              )}
              {/* Cost / profit are hidden behind a toggle (audit §4) —
                  the cashier needs subtotal / discount / total; the
                  margin is a manager view. The loss warning above
                  still shows whenever the order sells below cost. */}
              <button onClick={() => setShowCostProfit(!showCostProfit)} className="text-start text-slate-500 font-bold">
                {showCostProfit ? (ar ? '▴ إخفاء التكلفة والربح' : '▴ Hide cost & profit') : (ar ? '▾ عرض التكلفة والربح' : '▾ Show cost & profit')}
              </button>
              {showCostProfit && (
                <>
                  <div className="flex justify-between"><span>{ar ? 'تكلفة الفاتورة' : 'Cost'}</span><b>{fmtMoney(draftCost, cur)}</b></div>
                  <div className="flex justify-between"><span>{ar ? 'ربح الفاتورة' : 'Profit'}</span><b className={draftProfit >= 0 ? 'text-emerald-600' : 'text-red-600'}>{fmtMoney(draftProfit, cur)}</b></div>
                </>
              )}
              {posTaxEnabled ? (
                <label className="flex justify-between items-center gap-2 cursor-pointer">
                  <span>{ar ? `ضريبة القيمة المضافة (${taxRate}٪)` : `VAT (${taxRate}%)`}</span>
                  <span className="flex items-center gap-2">
                    <b>{fmtMoney(draftTax, cur)}</b>
                    <input
                      type="checkbox"
                      checked={!!taxChecked[activeKey]}
                      onChange={(e) => setTaxChecked({ ...taxChecked, [activeKey]: e.target.checked })}
                      className="w-4 h-4"
                    />
                  </span>
                </label>
              ) : (
                <div className="text-[11px] text-slate-500">{ar ? 'بدون ضريبة — ضريبة المطعم غير مفعّلة في الإعدادات (اختياري فقط)' : 'No tax — POS tax is not enabled in Settings (opt-in only)'}</div>
              )}
              <div className="flex justify-between text-base pt-1 border-t"><span className="font-extrabold">{ar ? 'الإجمالي المطلوب:' : 'Grand total:'}</span><b>{fmtMoney(draftTotal, cur)}</b></div>
              <div className="text-[11px] text-slate-500 leading-relaxed">
                {ar
                  ? 'التكلفة والربح تقديريان من سعر التكلفة — التكلفة الفعلية تُحسب من الوصفات عند الترحيل. الأرقام النهائية تُحسب على الخادم.'
                  : 'Cost/profit are estimates from cost price — the actual cost comes from recipes at posting. Final amounts are computed on the server.'}
              </div>
            </div>

            <button
              onClick={holdDraft}
              disabled={cartEntries.length === 0}
              className="w-full py-2 rounded-lg border font-bold flex items-center justify-center gap-1.5 disabled:opacity-40"
            >
              <Pause className="w-4 h-4" /> {ar ? 'تعليق (F9)' : 'Hold (F9)'}
            </button>
            <button
              onClick={submitOrder}
              disabled={cartEntries.length === 0 || ((isWalkIn || (isStaff && staffPayMode === 'PAY_NOW')) && (!containerId || (directCurrency !== cur && draftTotal > 0 && (!directTendered || directFx.rateBlockAr(directCurrency, directStaleConfirmed) !== null))))}
              className="w-full py-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-white font-extrabold text-base flex items-center justify-center gap-2 disabled:opacity-40"
            >
              <CreditCard className="w-5 h-5" />
              {isStaff
                ? staffPayMode === 'ON_ACCOUNT'
                  ? `${ar ? 'تسجيل على حساب الموظف' : 'Charge to Staff Account'} • ${fmtMoney(draftTotal, cur)}`
                  : `${ar ? 'ادفع الآن' : 'Pay Now'} • ${fmtMoney(draftTotal, cur)}`
                : isWalkIn
                ? `${ar ? 'ادفع' : 'Pay'} • ${fmtMoney(draftTotal, cur)}`
                : isCredit
                  ? `${ar ? 'تسجيل على الكارت' : 'Record on Card'} • ${fmtMoney(draftTotal, cur)}`
                  : `${ar ? 'ترحيل على حساب الغرفة' : 'Charge to Room'} • ${fmtMoney(draftTotal, cur)}`}
            </button>
            <div className="text-center text-[11px] text-slate-500">
              {isWalkIn
                ? (ar ? 'الدفع وإصدار الفاتورة (F10) — دفع مباشر' : 'Pay & issue invoice (F10) — direct payment')
                : isCredit
                  ? (ar ? 'تسجيل على كارت العميل الآجل (F10) — العميل يدفع عند المغادرة' : 'Record on the credit card (F10) — the customer pays when leaving')
                  : (ar ? 'ترحيل على الفوليو (F10) — السداد يُسجَّل من الحجوزات' : 'Post to folio (F10) — settlement is recorded from Reservations')}
            </div>

            {/* Card orders live on the card itself (Cards tab) — the
                panel no longer duplicates them (audit §4: the inner
                scroll came from this list). */}
            {activeCard && activeCard.openOrders.length > 0 && (
              <div className="pt-2 border-t space-y-2">
                <button
                  onClick={() => setTab('cards')}
                  className="w-full py-2 rounded-lg border font-bold"
                >
                  {ar ? `طلبات هذه البطاقة (${activeCard.openOrders.length}) — الدفع والإلغاء والتعديل من تبويب الكروت` : `This card's orders (${activeCard.openOrders.length}) — pay / void / edit from the Cards tab`}
                </button>
                <button
                  onClick={() => setCardModal({ kind: 'close', card: activeCard })}
                  className="w-full py-2 rounded-lg bg-slate-800 text-white font-bold"
                >
                  {ar ? 'إغلاق البطاقة ونقلها للأرشيف (بعد السداد)' : 'Close Card to Archive (after payment)'}
                </button>
              </div>
            )}
          </div>
        </div>
        </div>
      ) : tab === 'menu' ? (
        /* ===== Menu & recipes tab ===== */
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="font-extrabold text-sm">{ar ? 'الأصناف والوصفات' : 'Menu & Recipes'}</div>
            <input
              value={menuSearch}
              onChange={(e) => setMenuSearch(e.target.value)}
              placeholder={ar ? 'ابحث باسم الصنف أو الكود…' : 'Search item name or code…'}
              className="flex-1 min-w-44 px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-900 text-xs"
            />
            <button onClick={() => openMenuModal()} className="px-3 py-2 rounded-lg bg-violet-600 text-white text-xs font-bold flex items-center gap-1"><Plus className="w-4 h-4" /> {ar ? 'إضافة صنف' : 'Add item'}</button>
          </div>
          <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
            <table className="w-full text-xs">
              <thead><tr className="text-start text-slate-500 border-b">
                <th className="p-2 text-start">{ar ? 'الصنف' : 'Item'}</th><th className="p-2 text-start">{ar ? 'النوع' : 'Type'}</th>
                <th className="p-2 text-end">{ar ? 'سعر البيع' : 'Sale'}</th>{manageItems[0]?.cost !== undefined && <><th className="p-2 text-end">{ar ? 'التكلفة' : 'Cost'}</th>
                <th className="p-2 text-end">{ar ? 'الربح' : 'Profit'}</th><th className="p-2 text-end">{ar ? 'الهامش' : 'Margin'}</th></>}
                <th className="p-2 text-end">{ar ? 'المتاح' : 'Available'}</th><th className="p-2 text-start">{ar ? 'الوصفة / الربط' : 'Recipe / Link'}</th>
                <th className="p-2"></th>
              </tr></thead>
              <tbody>
                {pageManageItems.map((m) => (
                  <tr key={m.id} className="border-b last:border-0">
                    <td className="p-2 font-bold">{ar ? m.name_ar : m.name_en}<div className="text-slate-500 font-normal">{m.code} • {m.category_name_ar || ''}</div></td>
                    <td className="p-2"><span className={`px-2 py-0.5 rounded-full font-bold ${m.item_type === 'RECIPE' ? 'bg-amber-100 text-amber-800' : m.item_type === 'STOCK' ? 'bg-sky-100 text-sky-800' : 'bg-slate-100 text-slate-700'}`}>
                      {m.item_type === 'RECIPE' ? (ar ? 'وصفة' : 'Recipe') : m.item_type === 'STOCK' ? (ar ? 'مخزني' : 'Stocked') : (ar ? 'غير مخزني' : 'Non-stock')}
                    </span></td>
                    <td className="p-2 text-end font-bold">{fmtMoney(m.sale_price, cur)}</td>
                    {m.cost !== undefined && <><td className="p-2 text-end">{fmtMoney(m.cost, cur)}</td>
                    <td className={`p-2 text-end font-bold ${m.profit < 0 ? 'text-red-600' : 'text-emerald-600'}`}>{fmtMoney(m.profit, cur)}{m.profit < 0 && (ar ? ' ⚠️ خسارة' : ' ⚠️ loss')}</td>
                    <td className="p-2 text-end">{m.margin}%</td></>}
                    <td className="p-2 text-end font-bold">{m.stock_available === null ? '—' : m.stock_available}{m.low_stock && m.stock_available !== null && <span className="text-red-600"> ⚠️</span>}</td>
                    <td className="p-2 text-slate-500">
                      {m.item_type === 'RECIPE' ? (m.ingredients.map((g) => `${g.name_ar} ${g.quantity} ${g.uom}`).join(' + ') || (ar ? 'بدون وصفة بعد' : 'No recipe yet'))
                        : m.item_type === 'STOCK' ? (m.linked_item_name_ar || '—')
                        : (ar ? 'شراء خارجي' : 'Outside purchase')}
                    </td>
                    <td className="p-2 whitespace-nowrap">
                      <button onClick={() => openMenuModal(m)} className="px-2 py-1 rounded border font-bold">{ar ? 'تعديل' : 'Edit'}</button>{' '}
                      {m.item_type === 'RECIPE' && <button onClick={() => openRecipeModal(m)} className="px-2 py-1 rounded border font-bold">{ar ? 'الوصفة' : 'Recipe'}</button>}{' '}
                      {m.item_type === 'NON_STOCK' && <button onClick={() => { setExtPurchaseModal({ item: m }); setExtPurchaseForm({ description: m.name_ar, supplierName: '', quantity: '1', unitCost: String(m.cost_price || '') }); }} className="px-2 py-1 rounded border font-bold">{ar ? 'شراء خارجي' : 'Buy outside'}</button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination page={menuPager.page} totalPages={menuPager.totalPages} onPage={menuPager.setPage} total={filteredManageItems.length} perPage={menuRowsPerPage} lang={lang} />
          <p className="text-[11px] text-slate-500">{ar ? 'الأنواع ثلاثة فقط: وصفة (ليه وصفة — زي الشاي والقهوة وعلبة الإفطار)، مخزني (صنف جاهز يُخصم من المخزن)، غير مخزني (وجبة من مطعم خارجي — تُدفع من الخزينة وتُباع بربح).' : 'Exactly three types: Recipe (tea/coffee/breakfast box), Stocked (ready item deducted from stock), Non-stock (outside-restaurant meal — paid from the till, sold with profit).'}</p>
        </div>
      ) : tab === 'stock' ? (
        /* ===== Stock tab: locations, transfer, quick count ===== */
        <div className="space-y-3">
          <div className="font-extrabold text-sm">{ar ? 'المخزون — ثلاجة ومخزن خارجي' : 'Stock — Fridge & Outside Storage'}</div>
          <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
            <table className="w-full text-xs">
              <thead><tr className="text-start text-slate-500 border-b">
                <th className="p-2 text-start">{ar ? 'الخامة' : 'Item'}</th><th className="p-2 text-start">{ar ? 'الوحدة' : 'Unit'}</th>
                <th className="p-2 text-start">{ar ? 'التوزيع حسب الموقع' : 'By location'}</th>
                <th className="p-2 text-end">{ar ? 'الإجمالي' : 'Total'}</th><th className="p-2 text-end">{ar ? 'حد الطلب' : 'Reorder'}</th>
                <th className="p-2 text-end">{ar ? 'تكلفة الوحدة' : 'Unit cost'}</th><th className="p-2"></th>
              </tr></thead>
              <tbody>
                {pageStockItems.map((s) => (
                  <tr key={s.id} className={`border-b last:border-0 ${s.low_stock ? 'bg-red-50 dark:bg-red-900/10' : ''}`}>
                    <td className="p-2 font-bold">{ar ? s.name_ar : s.name_en}<div className="text-slate-500 font-normal">{s.sku}{s.pack_size > 1 ? ` • ${ar ? 'الباكيت' : 'Pack'}: ${s.pack_size} ${s.pack_unit || ''}` : ''}</div></td>
                    <td className="p-2">{s.uom}</td>
                    <td className="p-2">
                      {s.locations.length === 0 && <span className="text-slate-400">—</span>}
                      {s.locations.map((l) => (
                        <div key={l.warehouse_id} className="flex items-center gap-1">
                          <span>{l.warehouse_name_ar}:</span><b>{l.quantity}</b>
                          <button onClick={() => { setCountModal({ item: s, warehouseId: l.warehouse_id }); setCountQty(String(l.quantity)); }} className="px-1.5 py-0.5 rounded border font-bold">{ar ? 'جرد' : 'Count'}</button>
                        </div>
                      ))}
                    </td>
                    <td className="p-2 text-end font-extrabold">{s.total_qty}{s.low_stock && <span className="text-red-600"> ⚠️ {ar ? 'منخفض' : 'low'}</span>}</td>
                    <td className="p-2 text-end">{s.reorder_level}</td>
                    <td className="p-2 text-end">{fmtMoney(s.avg_cost, cur)}</td>
                    <td className="p-2 whitespace-nowrap">
                      <button onClick={() => { setStockModal({ item: s }); setStockForm({ warehouseId: String(s.locations[0]?.warehouse_id || warehouses[0]?.id || ''), movementType: 'RECEIPT', quantity: '', unitCost: '', notes: '' }); }} className="px-2 py-1 rounded border font-bold">{ar ? 'حركة' : 'Movement'}</button>{' '}
                      <button onClick={() => { const fromLoc = s.locations.find((l) => Number(l.quantity) > 0) || s.locations[0]; const toWh = warehouses.find((w) => w.id !== fromLoc?.warehouse_id); setTransferModal({ item: s }); setTransferForm({ fromWarehouseId: String(fromLoc?.warehouse_id || ''), toWarehouseId: String(toWh?.id || ''), quantity: '' }); }} className="px-2 py-1 rounded border font-bold" disabled={!s.locations.some((l) => Number(l.quantity) > 0)}>{ar ? 'نقل' : 'Transfer'}</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination page={stockPager.page} totalPages={stockPager.totalPages} onPage={stockPager.setPage} total={stockItems.length} perPage={stockRowsPerPage} lang={lang} />
          <p className="text-[11px] text-slate-500">{ar ? 'النقل بين الثلاجة والمخزن الخارجي نقلة واحدة بسيطة (من → إلى + الكمية بالوحدة الأساسية). الجرد: أدخل الكمية الفعلية المعدودة — يظهر الفرق فوراً، وتطبيق الفرق يحتاج اعتماد مدير.' : 'Fridge ↔ outside storage is one simple transfer (from → to + base units). Count: enter the actual counted quantity — the difference shows at once; applying it needs a manager.'}</p>
          {stockCounts.length > 0 && (
            <div className="bg-white dark:bg-slate-900 rounded-xl border p-3 space-y-2">
              <div className="font-bold">{ar ? 'سجلات الجرد' : 'Stock counts'}</div>
              {pageStockCounts.map((c) => (
                <div key={c.id} className="flex flex-wrap items-center justify-between gap-2 p-2 rounded-lg bg-slate-50 dark:bg-slate-800">
                  <span>{c.item_name_ar} • {c.warehouse_name_ar} — {ar ? 'النظام' : 'System'} {c.system_qty} • {ar ? 'المعدود' : 'Counted'} {c.counted_qty} • <b className={c.difference === 0 ? '' : c.difference > 0 ? 'text-emerald-600' : 'text-red-600'}>{ar ? 'الفرق' : 'Diff'} {c.difference}</b> • {c.status}</span>
                  {c.status === 'PENDING' && (
                    <span className="flex gap-1">
                      <button onClick={() => decideCount(c.id, 'apply')} className="px-2 py-1 rounded bg-emerald-500 text-white font-bold">{ar ? 'اعتماد (مدير)' : 'Approve (manager)'}</button>
                      <button onClick={() => decideCount(c.id, 'reject')} className="px-2 py-1 rounded border font-bold">{ar ? 'رفض' : 'Reject'}</button>
                    </span>
                  )}
                </div>
              ))}
              <Pagination page={countsPager.page} totalPages={countsPager.totalPages} onPage={countsPager.setPage} total={stockCounts.length} perPage={4} lang={lang} />
            </div>
          )}
        </div>
      ) : tab === 'staff' ? (
        /* ===== Staff accounts tab ===== */
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-extrabold text-sm">{ar ? 'حسابات الموظفين — البوفيه' : 'Staff Accounts — Buffet'}</div>
            <div className="flex flex-wrap items-center gap-2 text-xs font-bold">
              <label className="flex items-center gap-1">
                <span>{ar ? 'طريقة التسوية:' : 'Settlement:'}</span>
                <select value={settleMode} onChange={(e) => setSettleMode(e.target.value as 'CASH' | 'PAYROLL')} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-900">
                  <option value="CASH">{ar ? 'تحصيل نقدي' : 'Cash collection'}</option>
                  <option value="PAYROLL">{ar ? 'خصم من الراتب' : 'Payroll deduction'}</option>
                </select>
              </label>
              {settleMode === 'CASH' && (
                <span className="flex items-center gap-2">
                  <MethodButtons
                    value={{ key: settleMethodKey as MethodChoice['key'], method: (METHOD_OPTIONS.find((o) => o.key === settleMethodKey)?.method || 'CASH') as MethodChoice['method'], containerKind: null }}
                    onPick={(c) => { setSettleMethodKey(c.key || 'CASH'); setSettleChosenAccount(null); }}
                    ar={ar}
                    options={payMethods ? fbMethodOptions : ['CASH']}
                    currency={cur}
                  />
                  <AccountChoice methodKey={settleMethodKey} accounts={accountsFor(payMethods, settleMethodKey, cur)}
                    value={settleContainerId} onChange={setSettleChosenAccount} ar={ar} />
                </span>
              )}
              {settleMode === 'CASH' && payMethods && !settleContainerId && (
                <span className="px-2 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300">{ar ? `طريقة الدفع دي مش متاحة بعملة ${cur} في البوفيه — اختر طريقة تانية.` : `This method cannot collect in ${cur} at the buffet.`}</span>
              )}
              <button onClick={() => settleStaff()} className="px-3 py-1.5 rounded-lg bg-violet-600 text-white">{ar ? 'تحصيل كل المبالغ الآن' : 'Collect All Now'}</button>
            </div>
          </div>
          <div className="grid md:grid-cols-2 xl:grid-cols-3 gap-3">
            {pageStaffAccounts.map((a) => (
              <StaffAccountCard
                key={a.id}
                acc={a}
                ar={ar}
                cur={cur}
                onOrder={(acc) => openStaffOrder(acc.id)}
                onCollect={(acc) => { setStaffPayModal({ acc }); }}
                onPayOrder={(acc, order) => { setStaffPayModal({ acc, order }); }}
                onSettle={(id) => settleStaff(id)}
              />
            ))}
          </div>
          <Pagination page={staffPager.page} totalPages={staffPager.totalPages} onPage={staffPager.setPage} total={staffAccounts.length} perPage={staffPerPage} lang={lang} />
          {staffAccounts.length === 0 && <div className="p-4 text-center text-slate-500 text-xs bg-white dark:bg-slate-900 rounded-xl border">{ar ? 'لا توجد حسابات موظفين بعد — طلب موظف على الحساب يفتح حسابه هنا تلقائياً' : 'No staff accounts yet — a staff order on account opens their account here automatically'}</div>}
          <p className="text-[11px] text-slate-500">{ar ? 'حسابات الموظفين منفصلة تماماً عن حسابات النزلاء. الموظف إما يدفع فوراً أو يتراكم عليه ويُخصم آخر الشهر (تحصيل نقدي أو خصم من الراتب بقيد محاسبي متوازن).' : 'Staff accounts are fully separate from guest accounts. Staff either pay at once or accumulate and settle at month end (cash collection or payroll deduction with a balanced journal entry).'}</p>
        </div>
      ) : tab === 'treasury' ? (
        /* ===== Treasury tab ===== */
        <div className="space-y-3">
          <div className="font-extrabold text-sm">{ar ? 'الخزينة والتسوية' : 'Treasury & Settlement'}</div>
          {treasury && (
            <>
              <div className="grid md:grid-cols-2 gap-3">
                <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 text-xs space-y-2">
                  <div className="font-extrabold text-sm">{ar ? 'محفظة البوفيه' : 'Buffet Wallet'}</div>
                  <div className="text-2xl font-extrabold">{treasury.buffetWallet ? fmtMoney(treasury.buffetWallet.balance, cur) : '—'}</div>
                  <div className="text-slate-500">{treasury.buffetWallet?.nameAr || ''} ({treasury.buffetWallet?.code || ''})</div>
                </div>
                <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 text-xs space-y-2">
                  <div className="font-extrabold text-sm">{ar ? 'الخزينة الرئيسية للفندق' : 'Hotel Main Treasury'}</div>
                  <div className="text-2xl font-extrabold">{treasury.hotelTreasury ? fmtMoney(treasury.hotelTreasury.balance, cur) : '—'}</div>
                  <div className="text-slate-500">{treasury.hotelTreasury?.nameAr || ''} ({treasury.hotelTreasury?.code || ''})</div>
                </div>
              </div>
              {/* Buffet due and hotel due are shown SEPARATELY — never summed. */}
              <div className="grid md:grid-cols-2 gap-3">
                <div className="bg-amber-50 dark:bg-amber-900/20 rounded-xl border p-4 text-xs space-y-1">
                  <div className="font-extrabold text-sm">{ar ? 'متبقي البوفيه فقط (منفصل)' : 'Buffet Due Only (separate)'}</div>
                  <div className="flex justify-between"><span>{ar ? 'على النزلاء (طلبات غرف مفتوحة)' : 'Guests (open room orders)'}</span><b>{fmtMoney(treasury.openRoomBuffet, cur)}</b></div>
                  <div className="flex justify-between"><span>{ar ? 'على الموظفين (حساب)' : 'Staff (on account)'}</span><b>{fmtMoney(treasury.staffDue, cur)}</b></div>
                  <div className="flex justify-between"><span>{ar ? 'على العملاء الآجلين (كروت مفتوحة)' : 'Credit customers (open cards)'}</span><b>{fmtMoney(treasury.creditDue, cur)}</b></div>
                  <div className="flex justify-between text-sm pt-1 border-t"><span className="font-extrabold">{ar ? 'إجمالي متبقي البوفيه' : 'Total buffet due'}</span><b>{fmtMoney(treasury.buffetDue, cur)}</b></div>
                </div>
                <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 text-xs space-y-1">
                  <div className="font-extrabold text-sm">{ar ? 'متبقي الفندق الكلي (حجوزات)' : 'Hotel Collections Due (bookings)'}</div>
                  <div className="flex justify-between text-sm pt-1"><span className="font-extrabold">{ar ? 'إجمالي متبقي الفندق' : 'Total hotel due'}</span><b>{treasury.hotelDue === null ? '—' : fmtMoney(treasury.hotelDue, cur)}</b></div>
                  <p className="text-slate-500">{ar ? 'رقم الفندق معروض منفصلاً تماماً عن متبقي البوفيه — لا يُجمعان أبداً.' : 'The hotel figure is shown fully separate from buffet due — they are never summed.'}</p>
                  {(treasury.fxUnconvertedCurrencies?.length || 0) > 0 && (
                    <p className="p-2 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 font-semibold">{ar ? `تنبيه: لا يوجد سعر صرف لـ ${treasury.fxUnconvertedCurrencies!.join('، ')} — حجوزات هذه العملات غير مشمولة في إجمالي المتبقي، حدّث الأسعار أولاً.` : `Warning: no FX rate for ${treasury.fxUnconvertedCurrencies!.join(', ')} — bookings in those currencies are excluded from the due total; update rates first.`}</p>
                  )}
                </div>
              </div>
              {treasury.currencyFlowToday && treasury.currencyFlowToday.currencies.length > 0 && (
                <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 text-xs space-y-1">
                  <div className="font-extrabold text-sm">{ar ? 'تحصيل البوفيه اليوم بالعملات' : 'Buffet collections today by currency'}</div>
                  {treasury.currencyFlowToday.currencies.map((c) => (
                    <div key={c.currency} className="flex justify-between gap-2">
                      <span>{c.currency} ({c.count} {ar ? 'عملية' : 'payments'})</span>
                      <b>{fmtMoney(c.originalTotal, c.currency)}{c.currency !== cur ? ` = ${fmtMoney(c.baseTotal, cur)}` : ''}</b>
                    </div>
                  ))}
                  <div className="flex justify-between gap-2 pt-1 border-t">
                    <span className="font-extrabold">{ar ? 'الإجمالي بالعملة الأساسية' : 'Base-currency total'}</span>
                    <b>{fmtMoney(treasury.currencyFlowToday.baseTotal, cur)}</b>
                  </div>
                </div>
              )}
              <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 text-xs space-y-2">
                <div className="font-bold">{ar ? 'تسوية من محفظة البوفيه إلى الخزينة الرئيسية' : 'Settle from Buffet Wallet to Main Treasury'}</div>
                <div className="flex flex-wrap gap-2">
                  <input type="number" min="0" value={fbSettleForm.amount} onChange={(e) => setFbSettleForm({ ...fbSettleForm, amount: e.target.value })} placeholder={ar ? 'المبلغ' : 'Amount'} className="px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800 w-32" />
                  <input value={fbSettleForm.notes} onChange={(e) => setFbSettleForm({ ...fbSettleForm, notes: e.target.value })} placeholder={ar ? 'ملاحظات (اختياري)' : 'Notes (optional)'} className="flex-1 min-w-40 px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" />
                  <button onClick={saveFbSettlement} className="px-3 py-2 rounded-lg bg-violet-600 text-white font-bold">{ar ? 'تسوية' : 'Settle'}</button>
                </div>
                {treasury.settlements.slice(0, 8).map((s) => (
                  <div key={s.id} className="flex justify-between p-2 rounded-lg bg-slate-50 dark:bg-slate-800">
                    <span>{s.settlement_number} • {s.from_name_ar} ← {s.to_name_ar} • {s.created_at}</span>
                    <b>{fmtMoney(s.amount, cur)}</b>
                  </div>
                ))}
              </div>
            </>
          )}
          {!treasury && <div className="p-4 text-center text-slate-500 text-xs bg-white dark:bg-slate-900 rounded-xl border">{ar ? 'جاري تحميل الخزينة…' : 'Loading treasury…'}</div>}
        </div>
      ) : tab === 'log' ? (
        /* ===== Operations log tab ===== */
        <div className="space-y-3">
          <div className="font-extrabold text-sm">{ar ? 'سجل عمليات البوفيه' : 'Buffet Operations Log'}</div>
          <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
            <table className="w-full text-xs">
              <thead><tr className="text-start text-slate-500 border-b">
                <th className="p-2 text-start">{ar ? 'التاريخ' : 'Date'}</th><th className="p-2 text-start">{ar ? 'النوع' : 'Type'}</th>
                <th className="p-2 text-start">{ar ? 'المرجع' : 'Ref'}</th><th className="p-2 text-end">{ar ? 'المبلغ' : 'Amount'}</th>
                <th className="p-2 text-start">{ar ? 'البيان' : 'Description'}</th><th className="p-2 text-start">{ar ? 'الموظف' : 'Employee'}</th>
              </tr></thead>
              <tbody>
                {pageLogRows.map((r) => (
                  <tr key={r.id} className="border-b last:border-0">
                    <td className="p-2 whitespace-nowrap">{r.log_date}</td>
                    <td className="p-2"><span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 font-bold">{r.operation_type}</span></td>
                    <td className="p-2">{r.reference_number}</td>
                    <td className={`p-2 text-end font-bold ${r.amount < 0 ? 'text-red-600' : ''}`}>{fmtMoney(r.amount, cur)}</td>
                    <td className="p-2">{r.description_ar}</td>
                    <td className="p-2">{r.employee_name || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination page={logPager.page} totalPages={logPager.totalPages} onPage={logPager.setPage} total={logRows.length} perPage={logRowsPerPage} lang={lang} />
          {logRows.length === 0 && <div className="p-4 text-center text-slate-500 text-xs bg-white dark:bg-slate-900 rounded-xl border">{ar ? 'لا توجد عمليات بوفيه مسجلة بعد' : 'No buffet operations recorded yet'}</div>}
        </div>
      ) : tab === 'manager' ? (
        /* ===== Manager daily screen ===== */
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="font-extrabold text-sm">{ar ? 'لوحة مدير البوفيه' : 'Buffet Manager Dashboard'} {managerData ? `(${managerData.from || managerData.date}${managerData.to && managerData.to !== managerData.from ? ` → ${managerData.to}` : ''})` : ''}</div>
            <input type="date" value={mgrFrom} onChange={(e) => setMgrFrom(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs" aria-label="from" />
            <span className="text-xs text-slate-500">→</span>
            <input type="date" value={mgrTo} onChange={(e) => setMgrTo(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs" aria-label="to" />
            <button onClick={() => { loadManager(mgrFrom || undefined, mgrTo || undefined); loadExceptions(mgrFrom || undefined, mgrTo || undefined); loadCheckedOutDue(mgrFrom || undefined, mgrTo || undefined); }} disabled={!mgrFrom || !mgrTo} className="px-3 py-1.5 rounded-lg bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 text-xs font-bold disabled:opacity-40">{ar ? 'عرض الفترة' : 'Show period'}</button>
            <button onClick={() => { setMgrFrom(''); setMgrTo(''); loadManager(); loadExceptions(); loadCheckedOutDue(); }} className="px-3 py-1.5 rounded-lg border text-xs font-bold">{ar ? 'اليوم' : 'Today'}</button>
            <button onClick={() => loadManager(mgrFrom || undefined, mgrTo || undefined)} className="px-3 py-1.5 rounded-lg border text-xs font-bold">{ar ? 'تحديث' : 'Refresh'}</button>
          </div>
          {!managerData && <div className="p-4 text-center text-slate-500 text-xs bg-white dark:bg-slate-900 rounded-xl border">{ar ? 'جاري تحميل لوحة المدير…' : 'Loading manager dashboard…'}</div>}
          {managerData && (
            <>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-xs">
                <div className="bg-white dark:bg-slate-900 rounded-xl border p-3"><div className="text-slate-500 font-bold">{ar ? 'مبيعات الفترة' : 'Period sales'}</div><div className="text-lg font-extrabold">{fmtMoney(managerData.sales, cur)}</div><div className="text-slate-500">{managerData.ordersCount} {ar ? 'طلب' : 'orders'}{managerData.comparison ? ` • ${ar ? 'الفترة السابقة' : 'Previous period'}: ${fmtMoney(managerData.comparison.sales, cur)} (${managerData.comparison.ordersCount} ${ar ? 'طلب' : 'orders'})` : ''}</div></div>
                <div className="bg-white dark:bg-slate-900 rounded-xl border p-3"><div className="text-slate-500 font-bold">{ar ? 'ربح الفترة' : 'Period profit'}</div><div className={`text-lg font-extrabold ${managerData.profit < 0 ? 'text-red-600' : 'text-emerald-600'}`}>{fmtMoney(managerData.profit, cur)}</div><div className="text-slate-500">{ar ? 'التكلفة' : 'Cost'} {fmtMoney(managerData.cost, cur)} • {ar ? 'خصومات' : 'Discounts'} {fmtMoney(managerData.discounts, cur)}{managerData.comparison ? ` • ${ar ? 'ربح الفترة السابقة' : 'Previous profit'} ${fmtMoney(managerData.comparison.profit, cur)}` : ''}</div></div>
                <div className="bg-amber-50 dark:bg-amber-900/20 rounded-xl border p-3"><div className="text-slate-500 font-bold">{ar ? 'متبقي البوفيه' : 'Buffet due'}</div><div className="text-lg font-extrabold">{fmtMoney(managerData.dueSplit.buffetDue, cur)}</div><div className="text-slate-500">{ar ? 'نزلاء' : 'Guests'} {fmtMoney(managerData.dueSplit.guests, cur)} • {ar ? 'موظفين' : 'Staff'} {fmtMoney(managerData.dueSplit.staff, cur)} • {ar ? 'آجل' : 'Credit'} {fmtMoney(managerData.dueSplit.credit, cur)}</div>{(managerData.dueSplit.fxUnconvertedCurrencies?.length || 0) > 0 && (<div className="text-amber-700 dark:text-amber-300 font-semibold">{ar ? `تنبيه: لا يوجد سعر صرف لـ ${managerData.dueSplit.fxUnconvertedCurrencies!.join('، ')} — سقف الفوليو لهذه العملات غير محسوب` : `Warning: no FX rate for ${managerData.dueSplit.fxUnconvertedCurrencies!.join(', ')} — folio cap not computed for those currencies`}</div>)}</div>
                <div className="bg-white dark:bg-slate-900 rounded-xl border p-3"><div className="text-slate-500 font-bold">{ar ? 'هالك اليوم' : 'Waste today'}</div><div className="text-lg font-extrabold text-red-600">{fmtMoney(managerData.wasteToday.amount, cur)}</div><div className="text-slate-500">{managerData.wasteToday.count} {ar ? 'حركة هالك' : 'waste movements'}</div></div>
              </div>
              {/* Per-method cash flow (P1-6): where the period's money
                  came in — cash / card / wallet / payroll — never lumped. */}
              {managerData.methodFlow && (
                <div className="grid grid-cols-2 md:grid-cols-5 gap-2 text-xs">
                  <div className="bg-emerald-50 dark:bg-emerald-900/20 rounded-xl border p-3"><div className="text-slate-500 font-bold">{ar ? 'نقدي داخل' : 'Cash in'}</div><div className="text-base font-extrabold">{fmtMoney(managerData.methodFlow.cash, cur)}</div></div>
                  <div className="bg-blue-50 dark:bg-blue-900/20 rounded-xl border p-3"><div className="text-slate-500 font-bold">{ar ? 'بطاقات داخل' : 'Card in'}</div><div className="text-base font-extrabold">{fmtMoney(managerData.methodFlow.card, cur)}</div></div>
                  <div className="bg-violet-50 dark:bg-violet-900/20 rounded-xl border p-3"><div className="text-slate-500 font-bold">{ar ? 'محافظ داخل' : 'Wallet in'}</div><div className="text-base font-extrabold">{fmtMoney(managerData.methodFlow.wallet, cur)}</div></div>
                  <div className="bg-white dark:bg-slate-900 rounded-xl border p-3"><div className="text-slate-500 font-bold">{ar ? 'خصم من الراتب' : 'Payroll deduction'}</div><div className="text-base font-extrabold">{fmtMoney(managerData.methodFlow.payroll, cur)}</div></div>
                  <div className="bg-white dark:bg-slate-900 rounded-xl border p-3"><div className="text-slate-500 font-bold">{ar ? 'إجمالي التحصيل' : 'Total collected'}</div><div className="text-base font-extrabold">{fmtMoney(managerData.methodFlow.total, cur)}</div></div>
                </div>
              )}
              {/* Collections split by currency (migration 092): foreign
                  originals in their currency + base equivalent + total. */}
              {managerData.currencyFlow && managerData.currencyFlow.currencies.length > 0 && (
                <div className="bg-white dark:bg-slate-900 rounded-xl border p-3 text-xs space-y-1">
                  <div className="font-extrabold">{ar ? 'تحصيل الفترة بالعملات' : 'Period collections by currency'}</div>
                  {managerData.currencyFlow.currencies.map((c) => (
                    <div key={c.currency} className="flex justify-between gap-2">
                      <span>{c.currency} ({c.count} {ar ? 'عملية' : 'payments'})</span>
                      <b>{fmtMoney(c.originalTotal, c.currency)}{c.currency !== cur ? ` = ${fmtMoney(c.baseTotal, cur)}` : ''}</b>
                    </div>
                  ))}
                  <div className="flex justify-between gap-2 pt-1 border-t">
                    <span className="font-extrabold">{ar ? 'الإجمالي بالعملة الأساسية' : 'Base-currency total'}</span>
                    <b>{fmtMoney(managerData.currencyFlow.baseTotal, cur)}</b>
                  </div>
                </div>
              )}
              {/* Manager dashboard in two columns on desktop (shift + purchase
                  list on one side, sellers on the other) so the whole
                  dashboard fits on one screen without scrolling. */}
              <div className="grid lg:grid-cols-2 gap-3 items-start">
                <div className="space-y-3">
              {/* Shift: open with drawer cash, close with count vs expected */}
              <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 text-xs space-y-2">
                <div className="font-bold">{ar ? 'الوردية' : 'Shift'}</div>
                {managerData.currentShift ? (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>{ar ? 'وردية مفتوحة منذ' : 'Shift open since'} {managerData.currentShift.opened_at} • {ar ? 'نقدية الافتتاح' : 'Opening cash'} {fmtMoney(managerData.currentShift.opening_cash, cur)} • {managerData.currentShift.opened_by_name || ''}</span>
                    <button onClick={() => { setShiftModal({ kind: 'close' }); setShiftCash(''); }} className="px-3 py-2 rounded-lg bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold">{ar ? 'إغلاق الوردية وجرد الدرج' : 'Close shift & count drawer'}</button>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-slate-500">{ar ? 'لا توجد وردية مفتوحة — افتح وردية وعدّ النقدية في الدرج أولاً.' : 'No open shift — open one and count the drawer cash first.'}</span>
                    <button onClick={() => { setShiftModal({ kind: 'open' }); setShiftCash(''); }} className="px-3 py-2 rounded-lg bg-emerald-500 text-white font-bold">{ar ? 'فتح وردية' : 'Open shift'}</button>
                  </div>
                )}
                {managerData.pendingCounts > 0 && <div className="text-amber-700 dark:text-amber-300 font-bold">⚠️ {ar ? 'يوجد' : 'There are'} {managerData.pendingCounts} {ar ? 'جرد بانتظار اعتمادك (تبويب المخزون)' : 'stock counts awaiting your approval (Stock tab)'}</div>}
              </div>
              {/* Low stock + ready purchase list — P2-7: the list is now
                  demand-driven for tomorrow (covers × breakfast box),
                  not just reorder level. */}
              <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 text-xs space-y-2">
                <div className="font-bold flex items-center gap-1.5"><AlertTriangle className="w-4 h-4 text-red-500" /> {ar ? 'تنبيهات المخزون المنخفض وقائمة الشراء الجاهزة' : 'Low-stock alerts & ready purchase list'}</div>
                {managerData.forecast && (
                  <div className="p-2 rounded-lg bg-blue-50 dark:bg-blue-900/20">
                    {ar
                      ? `توقع الغد (${managerData.forecast.date}): ${managerData.forecast.covers} نزيل في ${managerData.forecast.rooms} غرفة (${managerData.forecast.arrivals} وصول)${managerData.forecast.boxName ? ` — علب الفطور المتوقعة ${managerData.forecast.covers} × ${managerData.forecast.boxName}` : ''} — الكميات المطلوبة تشمل استهلاك الغد.`
                      : `Tomorrow's forecast (${managerData.forecast.date}): ${managerData.forecast.covers} guests in ${managerData.forecast.rooms} rooms (${managerData.forecast.arrivals} arrivals)${managerData.forecast.boxName ? ` — expected breakfast boxes ${managerData.forecast.covers} × ${managerData.forecast.boxName}` : ''} — quantities to buy include tomorrow's usage.`}
                  </div>
                )}
                {purchaseList.length === 0 && <div className="text-slate-500">{ar ? 'لا توجد أصناف منخفضة — كل المخزون فوق حد الطلب.' : 'No low items — all stock above reorder level.'}</div>}
                {pagePurchaseList.map((p) => (
                  <div key={p.item_id} className="flex flex-wrap items-center justify-between gap-2 p-2 rounded-lg bg-red-50 dark:bg-red-900/10">
                    <span><b>{p.name_ar}</b> — {ar ? 'المتاح' : 'On hand'} {p.total_qty} {p.uom} • {ar ? 'المطلوب شراؤه' : 'Buy'} <b>{p.to_buy} {p.uom}</b>{p.packs_to_buy > 0 ? ` (${p.packs_to_buy} ${p.pack_unit || (ar ? 'باكيت' : 'pack')})` : ''} • {ar ? 'تكلفة تقديرية' : 'Est. cost'} {fmtMoney(p.est_cost, cur)}{(p.forecast_qty || 0) > 0 ? ` • ⚠️ ${ar ? 'استهلاك الغد المتوقع' : 'Tomorrow forecast'} ${p.forecast_qty} ${p.uom}` : ''}</span>
                    <span className="text-slate-500">{ar ? 'الهدف' : 'Target'} {p.target_qty}</span>
                  </div>
                ))}
                <Pagination page={purchasePager.page} totalPages={purchasePager.totalPages} onPage={purchasePager.setPage} total={purchaseList.length} perPage={4} lang={lang} />
              </div>
                </div>
                <div className="space-y-3">
              {/* Best / least sellers */}
                <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 text-xs space-y-2">
                  <div className="font-bold">{ar ? 'الأكثر مبيعاً' : 'Best sellers'}</div>
                  {managerData.bestSellers.map((s) => (
                    <div key={s.id} className="flex justify-between p-1.5 rounded bg-slate-50 dark:bg-slate-800"><span>{s.name_ar} × {s.qty_sold}</span><b>{fmtMoney(s.revenue, cur)} • {ar ? 'ربح' : 'profit'} {fmtMoney(s.profit, cur)}</b></div>
                  ))}
                  {managerData.bestSellers.length === 0 && <div className="text-slate-500">{ar ? 'لا توجد مبيعات مسجلة بعد' : 'No sales recorded yet'}</div>}
                </div>
                <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 text-xs space-y-2">
                  <div className="font-bold">{ar ? 'الأقل مبيعاً' : 'Least sellers'}</div>
                  {managerData.leastSellers.map((s) => (
                    <div key={s.id} className="flex justify-between p-1.5 rounded bg-slate-50 dark:bg-slate-800"><span>{s.name_ar} × {s.qty_sold}</span><b>{fmtMoney(s.revenue, cur)} • {ar ? 'ربح' : 'profit'} {fmtMoney(s.profit, cur)}</b></div>
                  ))}
                  {managerData.leastSellers.length === 0 && <div className="text-slate-500">{ar ? 'لا توجد مبيعات مسجلة بعد' : 'No sales recorded yet'}</div>}
                </div>
                </div>
              </div>
              {/* Exception report (P1-7): voids / discounts / shift
                  differences by person — the morning fraud-control view. */}
              {exceptions && (
                <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 text-xs space-y-2">
                  <div className="font-extrabold text-sm">{ar ? 'تقرير الاستثناءات — إلغاءات / خصومات / فروقات ورديات حسب الموظف' : 'Exception report — voids / discounts / shift differences by employee'} {exceptions.from === exceptions.to ? `(${exceptions.from})` : `(${exceptions.from} → ${exceptions.to})`}</div>
                  {(exceptions.voidsByUser.length === 0 && exceptions.discountsByUser.length === 0 && exceptions.shiftsByUser.length === 0) && (
                    <div className="text-slate-500">{ar ? 'لا توجد استثناءات في هذه الفترة — لا إلغاءات ولا خصومات ولا فروقات ورديات.' : 'No exceptions in this period — no voids, discounts or shift differences.'}</div>
                  )}
                  {exceptions.voidsByUser.length > 0 && (
                    <div className="space-y-1">
                      <div className="font-bold">{ar ? 'إلغاءات حسب الموظف' : 'Voids by employee'}</div>
                      {exceptions.voidsByUser.map((v, i) => (
                        <div key={i} className="flex justify-between p-1.5 rounded bg-red-50 dark:bg-red-900/10"><span>{v.user_name} — {v.count} {ar ? 'إلغاء' : 'void(s)'}</span><b className="text-red-600">{fmtMoney(v.amount, cur)}</b></div>
                      ))}
                      {exceptions.voidsList.slice(0, 5).map((v, i) => (
                        <div key={`vl-${i}`} className="flex justify-between text-slate-500"><span>{v.order_number} • {v.user_name} • {v.void_reason || '—'}</span><span>{fmtMoney(v.total_amount, cur)}</span></div>
                      ))}
                    </div>
                  )}
                  {exceptions.discountsByUser.length > 0 && (
                    <div className="space-y-1">
                      <div className="font-bold">{ar ? 'خصومات حسب الموظف' : 'Discounts by employee'}</div>
                      {exceptions.discountsByUser.map((d, i) => (
                        <div key={i} className="flex justify-between p-1.5 rounded bg-amber-50 dark:bg-amber-900/10"><span>{d.user_name} — {d.count} {ar ? 'خصم' : 'discount(s)'}{d.bigCount > 0 ? ` ⚠️ ${d.bigCount} ${ar ? 'فوق 10%' : 'over 10%'}` : ''}</span><b>{fmtMoney(d.amount, cur)}</b></div>
                      ))}
                    </div>
                  )}
                  {exceptions.shiftsByUser.length > 0 && (
                    <div className="space-y-1">
                      <div className="font-bold">{ar ? 'فروقات الورديات حسب الكاشير' : 'Shift differences by cashier'}</div>
                      {exceptions.shiftsByUser.map((s, i) => (
                        <div key={i} className="flex justify-between p-1.5 rounded bg-slate-50 dark:bg-slate-800"><span>{s.user_name} — {s.count} {ar ? 'وردية' : 'shift(s)'}</span><span><b className="text-red-600">{ar ? 'عجز' : 'Shortage'} {fmtMoney(s.shortage, cur)}</b> • <b className="text-emerald-600">{ar ? 'زيادة' : 'Overage'} {fmtMoney(s.overage, cur)}</b></span></div>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {/* Shift history + Z-report (P1-8). */}
              {shiftHistory.length > 0 && (
                <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 text-xs space-y-2">
                  <div className="font-extrabold text-sm">{ar ? 'سجل الورديات (تقرير Z)' : 'Shift history (Z-report)'}</div>
                  {shiftHistory.slice(0, 5).map((s) => (
                    <div key={s.id} className="flex flex-wrap items-center justify-between gap-2 p-2 rounded-lg bg-slate-50 dark:bg-slate-800">
                      <span>{ar ? 'وردية' : 'Shift'} #{s.id} • {s.opened_at}{s.closed_at ? ` → ${s.closed_at}` : ` • ${ar ? 'مفتوحة' : 'open'}`} • {s.opened_by_name || ''}{s.closed_by_name ? ` / ${s.closed_by_name}` : ''}</span>
                      <span className="flex items-center gap-2">
                        <span>{ar ? 'متوقع نقداً' : 'Expected cash'} <b>{s.expected_cash !== null ? fmtMoney(s.expected_cash, cur) : '—'}</b></span>
                        <span>{ar ? 'معدود' : 'Counted'} <b>{s.counted_cash !== null ? fmtMoney(s.counted_cash, cur) : '—'}</b></span>
                        {s.difference !== null && s.difference !== 0 && <b className={s.difference < 0 ? 'text-red-600' : 'text-emerald-600'}>{s.difference < 0 ? `${ar ? 'عجز' : 'Shortage'} ${fmtMoney(-s.difference, cur)}` : `${ar ? 'زيادة' : 'Overage'} ${fmtMoney(s.difference, cur)}`}</b>}
                        {s.status === 'CLOSED' && (
                          <button onClick={() => setZReport(s)} className="px-2 py-1 rounded border font-bold">{ar ? 'تقرير Z' : 'Z-report'}</button>
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {/* P2-4 — checked-out guests who still owe buffet money
                  (the fraud backstop: a guest who left with a balance
                  is the signal a payment was pocketed unrecorded). */}
              {checkedOutDue && (
                <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 text-xs space-y-2">
                  <div className="font-extrabold text-sm flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4 text-red-500" />
                    {ar ? 'نزلاء غادروا وما زال عليهم متبقي بوفيه' : 'Checked-out guests with buffet balance'} ({checkedOutDue.from} → {checkedOutDue.to})
                    <span className="px-2 py-0.5 rounded-full bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200">
                      {checkedOutDue.guestCount} {ar ? 'نزيل' : 'guest(s)'} • {fmtMoney(checkedOutDue.totalRemaining, cur)}
                    </span>
                  </div>
                  {checkedOutDue.guests.length === 0 && (
                    <div className="text-slate-500">{ar ? 'لا يوجد نزلاء غادروا وعليهم متبقي بوفيه في هذه الفترة — كل المغادرين مسدَّدون.' : 'No checked-out guest owes buffet money in this period — every departure is settled.'}</div>
                  )}
                  {checkedOutDue.guests.slice(0, 10).map((g) => (
                    <div key={g.bookingId} className="flex flex-wrap items-center justify-between gap-2 p-2 rounded-lg bg-red-50 dark:bg-red-900/10">
                      <span><b>{g.guestNameAr}</b> • {ar ? 'غرفة' : 'Room'} {g.rooms || '—'} • {g.bookingNumber} • {ar ? 'غادر' : 'Left'} {g.checkedOutOn}{g.phone ? ` • ${g.phone}` : ''}</span>
                      <span className="flex items-center gap-2">
                        <span>{g.openOrders} {ar ? 'طلب مفتوح' : 'open order(s)'}</span>
                        {g.pending > 0 && <span className="text-amber-600 font-bold">{ar ? 'بانتظار الاعتماد' : 'Pending'} {fmtMoney(g.pending, cur)}</span>}
                        <b className="text-red-600">{fmtMoney(g.remaining, cur)}</b>
                      </span>
                    </div>
                  ))}
                </div>
              )}
              <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 text-xs space-y-2">
                <div className="font-bold">{ar ? 'الربح لكل صنف' : 'Profit per item'}</div>
                <div className="overflow-x-auto"><table className="w-full">
                  <thead><tr className="text-start text-slate-500 border-b"><th className="p-1.5 text-start">{ar ? 'الصنف' : 'Item'}</th><th className="p-1.5 text-end">{ar ? 'مباع' : 'Sold'}</th><th className="p-1.5 text-end">{ar ? 'الإيراد' : 'Revenue'}</th><th className="p-1.5 text-end">{ar ? 'التكلفة' : 'Cost'}</th><th className="p-1.5 text-end">{ar ? 'الربح' : 'Profit'}</th><th className="p-1.5 text-end">{ar ? 'الهامش' : 'Margin'}</th></tr></thead>
                  <tbody>
                    {pageProfitPerItem.map((s) => (
                      <tr key={s.id} className="border-b last:border-0">
                        <td className="p-1.5 font-bold">{s.name_ar}</td><td className="p-1.5 text-end">{s.qty_sold}</td>
                        <td className="p-1.5 text-end">{fmtMoney(s.revenue, cur)}</td><td className="p-1.5 text-end">{fmtMoney(s.cost, cur)}</td>
                        <td className={`p-1.5 text-end font-bold ${s.profit < 0 ? 'text-red-600' : 'text-emerald-600'}`}>{fmtMoney(s.profit, cur)}</td>
                        <td className="p-1.5 text-end">{s.margin}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table></div>
                <Pagination page={profitPager.page} totalPages={profitPager.totalPages} onPage={profitPager.setPage} total={profitPerItem.length} perPage={4} lang={lang} />
                {profitPerItem.length === 0 && <div className="text-slate-500">{ar ? 'لا توجد مبيعات مسجلة بعد' : 'No sales recorded yet'}</div>}
              </div>
            </>
          )}
        </div>
      ) : (
        /* Archive tab: closed room cards + paid walk-in orders + closed
           credit cards. Never deleted. Split into sub-views (rooms /
           walk-ins / credit), each paginated, so the archive fits on one
           screen without scrolling. */
        <div className="space-y-3">
          <div className="flex gap-2 text-xs font-bold">
            <button
              onClick={() => setArchiveView('rooms')}
              className={`px-3 py-1.5 rounded-full border ${archiveView === 'rooms' ? 'bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950' : 'bg-white dark:bg-slate-900'}`}
            >
              {ar ? 'بطاقات الغرف' : 'Room cards'} ({archiveTotals?.archived ?? archivedCards.length})
            </button>
            <button
              onClick={() => setArchiveView('walkin')}
              className={`px-3 py-1.5 rounded-full border ${archiveView === 'walkin' ? 'bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950' : 'bg-white dark:bg-slate-900'}`}
            >
              {ar ? 'عملاء عامون' : 'Walk-ins'} ({walkInOrders.length})
            </button>
            <button
              onClick={() => setArchiveView('credit')}
              className={`px-3 py-1.5 rounded-full border ${archiveView === 'credit' ? 'bg-teal-600 text-white border-teal-600' : 'bg-white dark:bg-slate-900'}`}
            >
              {ar ? 'عملاء آجلون' : 'Credit'} ({archiveTotals?.closedCredit ?? closedCreditCards.length})
            </button>
          </div>
          {archiveTotals && (archivedCards.length < archiveTotals.archived || closedCreditCards.length < archiveTotals.closedCredit) && (
            <div className="flex items-center gap-2 text-xs">
              <span className="text-slate-500">
                {ar
                  ? `المعروض أحدث ${archivedCards.length} من ${archiveTotals.archived} بطاقة غرف مؤرشفة، و${closedCreditCards.length} من ${archiveTotals.closedCredit} كارت آجل مغلق`
                  : `Showing latest ${archivedCards.length} of ${archiveTotals.archived} archived room cards, ${closedCreditCards.length} of ${archiveTotals.closedCredit} closed credit cards`}
              </span>
              <button
                onClick={() => { archiveLimitRef.current += 100; load(); }}
                className="px-3 py-1.5 rounded-full border font-bold bg-white dark:bg-slate-900"
              >
                {ar ? 'تحميل 100 أقدم' : 'Load 100 older'}
              </button>
            </div>
          )}
          {archiveView === 'rooms' && (<>
          {archivedCards.length === 0 && (
            <div className="p-4 text-center text-slate-500 text-xs bg-white dark:bg-slate-900 rounded-xl border">
              {ar ? 'لا توجد بطاقات غرف مؤرشفة بعد — البطاقات المغلقة تظهر هنا' : 'No archived room cards yet — closed cards appear here'}
            </div>
          )}
          {pageArchivedCards.map((c) => (
            <div key={c.bookingId} className="bg-white dark:bg-slate-900 rounded-xl border p-4 text-xs space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-bold">
                  {ar ? 'غرفة' : 'Room'} {c.rooms.join('، ')} • {c.bookingNumber} — {c.guestNameAr}
                </div>
                <div className="flex items-center gap-2">
                  <span className="font-extrabold">{fmtMoney(c.archivedTotal, cur)}</span>
                  <button
                    onClick={() => setCardModal({ kind: 'reopen', card: c })}
                    className="px-2.5 py-1.5 rounded-lg border font-bold flex items-center gap-1"
                  >
                    <RotateCcw className="w-3.5 h-3.5" /> {ar ? 'إعادة فتح' : 'Reopen'}
                  </button>
                </div>
              </div>
              {c.archivedOrders.map((o) => (
                <div key={o.id} className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800 space-y-1">
                  <div className="flex justify-between font-bold">
                    <span>{o.order_number} • {o.created_at}</span>
                    <span className="flex items-center gap-2">
                      <span>{fmtMoney(o.total_amount, cur)}</span>
                      <button onClick={() => reprintOrder(o.id)} className="px-2 py-0.5 rounded border font-bold text-xs">{ar ? 'إعادة طباعة' : 'Reprint'}</button>
                      <button onClick={() => openKot(o.id)} className="px-2 py-0.5 rounded border font-bold text-xs">{ar ? 'مطبخ' : 'KOT'}</button>
                    </span>
                  </div>
                  {orderLines(o)}
                </div>
              ))}
            </div>
          ))}
          <Pagination page={archiveRoomPager.page} totalPages={archiveRoomPager.totalPages} onPage={archiveRoomPager.setPage} total={archivedCards.length} perPage={2} lang={lang} />
          </>)}
          {archiveView === 'walkin' && (<>
          {walkInOrders.length === 0 && (
            <div className="p-4 text-center text-slate-500 text-xs bg-white dark:bg-slate-900 rounded-xl border">
              {ar ? 'لا توجد طلبات عملاء عامين مؤرشفة بعد' : 'No archived walk-in orders yet'}
            </div>
          )}
          {pageWalkInOrders.length > 0 && (
            <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 text-xs space-y-2">
              <div className="font-bold flex items-center gap-1.5"><Receipt className="w-4 h-4 text-amber-500" /> {ar ? 'طلبات العملاء العامين (مدفوعة مباشرة)' : 'Walk-in orders (paid direct)'}</div>
              {pageWalkInOrders.map((o) => (
                <div key={o.id} className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800 space-y-1">
                  <div className="flex justify-between font-bold">
                    <span>{o.order_number} • {o.created_at}</span>
                    <span className="flex items-center gap-2">
                      <span>{fmtMoney(o.total_amount, cur)}</span>
                      <button onClick={() => reprintOrder(o.id)} className="px-2 py-0.5 rounded border font-bold text-xs">{ar ? 'إعادة طباعة' : 'Reprint'}</button>
                      <button onClick={() => openKot(o.id)} className="px-2 py-0.5 rounded border font-bold text-xs">{ar ? 'مطبخ' : 'KOT'}</button>
                      <button onClick={() => openRefund(o)} className="px-2 py-0.5 rounded border font-bold text-xs text-orange-600">{ar ? 'استرداد' : 'Refund'}</button>
                    </span>
                  </div>
                  {orderLines(o)}
                </div>
              ))}
            </div>
          )}
          <Pagination page={archiveWalkinPager.page} totalPages={archiveWalkinPager.totalPages} onPage={archiveWalkinPager.setPage} total={walkInOrders.length} perPage={8} lang={lang} />
          </>)}
          {archiveView === 'credit' && (<>
          {/* Closed credit cards: paid in full and archived, never deleted. */}
          {closedCreditCards.length === 0 && (
            <div className="p-4 text-center text-slate-500 text-xs bg-white dark:bg-slate-900 rounded-xl border">
              {ar ? 'لا توجد كروت عملاء آجلين مغلقة بعد' : 'No closed credit cards yet'}
            </div>
          )}
          {pageClosedCredit.map((c) => (
            <div key={`credit-${c.id}`} className="bg-white dark:bg-slate-900 rounded-xl border p-4 text-xs space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-bold flex items-center gap-1.5">
                  <CreditCard className="w-4 h-4 text-teal-600" />
                  {ar ? 'عميل آجل' : 'Credit customer'} • {c.nameAr}{c.phone ? <span dir="ltr">({c.phone})</span> : ''} • {ar ? 'أُغلق' : 'Closed'} {c.closedAt || ''}
                </div>
                <span className="font-extrabold text-emerald-600">{ar ? 'مسدد' : 'Paid'} {fmtMoney(c.total, cur)}</span>
              </div>
              {c.orders.map((o) => (
                <div key={o.id} className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800 space-y-1">
                  <div className="flex justify-between font-bold">
                    <span>{o.order_number} • {o.created_at}</span>
                    <span>{fmtMoney(o.total_amount, cur)}</span>
                  </div>
                  {orderLines(o)}
                </div>
              ))}
              {c.payments.length > 0 && (
                <div className="p-2 rounded-lg bg-emerald-50 dark:bg-emerald-900/20 space-y-1">
                  <div className="font-bold">{ar ? 'الدفعات:' : 'Payments:'}</div>
                  {c.payments.map((p) => (
                    <div key={p.id} className="flex justify-between">
                      <span>{p.created_at}</span>
                      <b>{fmtMoney(p.amount, cur)}</b>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
          <Pagination page={archiveCreditPager.page} totalPages={archiveCreditPager.totalPages} onPage={archiveCreditPager.setPage} total={closedCreditCards.length} perPage={2} lang={lang} />
          </>)}
        </div>
      )}

      {cardDetails && (
        <PopupModal
          title={`${ar ? 'تفاصيل بطاقة الغرفة' : 'Room Card Details'} — ${cardDetails.rooms.join('، ')} • ${cardDetails.guestNameAr}`}
          onClose={() => setCardDetails(null)}
        >
          <div className="space-y-3">
            <div className="text-slate-500">{cardDetails.bookingNumber}{cardDetails.inHouse ? '' : (ar ? ' • غادر الفندق' : ' • Checked out')}</div>
            {/* Buffet lines only: what was ordered, how much, paid vs
                remaining FOR THE BUFFET ALONE — never lumped with the
                room's total folio. */}
            <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-900/20 space-y-1">
              <div className="font-extrabold">{ar ? 'سطور البوفيه (بوفيه فقط)' : 'Buffet lines (buffet only)'}</div>
              {cardDetails.buffetLines.length === 0 && <div className="text-slate-500">{ar ? 'لا توجد سطور بوفيه على هذه البطاقة' : 'No buffet lines on this card'}</div>}
              {(() => {
                const groups = new Map<number, { orderNumber: string; orderDate: string; lines: BuffetLine[] }>();
                for (const l of cardDetails.buffetLines) {
                  const g = groups.get(l.orderId) || { orderNumber: l.orderNumber, orderDate: l.orderDate, lines: [] as BuffetLine[] };
                  g.lines.push(l);
                  groups.set(l.orderId, g);
                }
                return [...groups.entries()].map(([orderId, g]) => {
                  const order = cardDetails.openOrders.find((o) => o.id === orderId) || cardDetails.archivedOrders.find((o) => o.id === orderId);
                  const paid = Number(order?.paid_amount || 0);
                  const pending = Number(order?.pending_amount || 0);
                  const total = g.lines.reduce((s, l) => s + Number(l.lineTotal || 0), 0);
                  const remaining = Math.max(0, Number((total - paid - pending).toFixed(2)));
                  return (
                    <div key={orderId} className="pt-1 border-t first:border-t-0">
                      <div className="flex justify-between font-bold">
                        <span>{g.orderNumber} <span className="text-slate-500 font-normal">({g.orderDate})</span></span>
                        <span className="flex items-center gap-2">
                          <span>{fmtMoney(total, cur)}</span>
                          {order && !order.is_archived && remaining > 0 && (
                            <button
                              onClick={() => { setCardDetails(null); openOrderPay(cardDetails, order); }}
                              className="px-2 py-0.5 rounded border text-emerald-600 font-bold text-xs"
                            >
                              {ar ? 'ادفع' : 'Pay'}
                            </button>
                          )}
                        </span>
                      </div>
                      {g.lines.map((l, i) => (
                        <div key={`${l.orderId}-${i}`} className="flex justify-between text-sm">
                          <span>{ar ? l.itemNameAr : l.itemNameEn} × {l.quantity}</span>
                          <b>{fmtMoney(l.lineTotal, cur)}</b>
                        </div>
                      ))}
                      {order && (paid > 0 || pending > 0) && (
                        <div className="text-[11px] text-slate-500">
                          {paid > 0 && <>{ar ? 'مدفوع' : 'Paid'} <b className="text-emerald-600">{fmtMoney(paid, cur)}</b> </>}
                          {pending > 0 && <>• {ar ? 'بانتظار الاعتماد' : 'Pending approval'} <b className="text-amber-600">{fmtMoney(pending, cur)}</b> </>}
                          {remaining > 0
                            ? <>• {ar ? 'متبقٍ' : 'Remaining'} <b className="text-red-600">{fmtMoney(remaining, cur)}</b></>
                            : <>• <b className="text-emerald-600">{ar ? 'مدفوع ✓' : 'Paid ✓'}</b></>}
                        </div>
                      )}
                    </div>
                  );
                });
              })()}
              <div className="flex justify-between pt-1 border-t"><span>{ar ? 'إجمالي البوفيه' : 'Buffet subtotal'}</span><b>{fmtMoney(cardDetails.buffetSubtotal, cur)}</b></div>
              {cardDetails.buffetDiscount > 0 && <div className="flex justify-between"><span>{ar ? 'خصم البوفيه' : 'Buffet discount'}</span><b>{fmtMoney(cardDetails.buffetDiscount, cur)}</b></div>}
              {cardDetails.buffetTax > 0 && <div className="flex justify-between"><span>{ar ? 'ضريبة البوفيه' : 'Buffet tax'}</span><b>{fmtMoney(cardDetails.buffetTax, cur)}</b></div>}
              <div className="flex justify-between"><span>{ar ? 'إجمالي البوفيه بعد الخصم والضريبة' : 'Buffet total (after discount & tax)'}</span><b>{fmtMoney(cardDetails.buffetSubtotal - cardDetails.buffetDiscount + cardDetails.buffetTax, cur)}</b></div>
              <div className="text-[11px] text-slate-500">{ar ? 'يمكن دفع طلب بوفيه منفرد من زر «ادفع» بجانب الطلب — الدفعة تُسجَّل على الفاتورة وتقلل المتبقي على الطلب بعد اعتماد المدير، والطلبات غير المدفوعة تبقى في المتبقي ويمكن دفعها لاحقاً.' : 'You can pay one buffet order alone with the Pay button next to it — the payment is recorded on the folio and reduces the order remaining once the manager approves it; unpaid orders stay in the remaining and can be paid later.'}</div>
            </div>
            {/* Buffet-only summary: total / paid / remaining of the
                buffet alone — the room's folio never appears here. */}
            <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800 space-y-1">
              <div className="font-bold">{ar ? 'ملخص البوفيه (بوفيه فقط)' : 'Buffet summary (buffet only)'}</div>
              <div className="flex justify-between"><span>{ar ? 'إجمالي البوفيه' : 'Buffet total'}</span><b>{fmtMoney(cardDetails.fbTotal, cur)}</b></div>
              <div className="flex justify-between"><span>{ar ? 'مدفوع البوفيه' : 'Buffet paid'}</span><b className="text-emerald-600">{fmtMoney(buffetPaid(cardDetails), cur)}</b></div>
              {buffetPending(cardDetails) > 0 && (
                <div className="flex justify-between"><span>{ar ? 'بانتظار الاعتماد' : 'Pending approval'}</span><b className="text-amber-600">{fmtMoney(buffetPending(cardDetails), cur)}</b></div>
              )}
              <div className="flex justify-between"><span>{ar ? 'متبقي البوفيه' : 'Buffet due'}</span><b className="text-red-600">{fmtMoney(buffetRemaining(cardDetails), cur)}</b></div>
            </div>
            <div className="flex gap-2">
              <button onClick={() => { setCardDetails(null); openOrderFor(cardDetails); }} className="flex-1 py-2 rounded-lg bg-amber-500 text-slate-950 font-bold">{ar ? 'طلب جديد' : 'New Order'}</button>
              <button onClick={() => setCardDetails(null)} className="px-4 py-2 rounded-lg border font-bold">{ar ? 'إغلاق' : 'Close'}</button>
            </div>
          </div>
        </PopupModal>
      )}

      {menuModal && (
        <PopupModal title={menuModal.item ? (ar ? 'تعديل صنف' : 'Edit Item') : (ar ? 'إضافة صنف جديد' : 'Add Menu Item')} onClose={() => setMenuModal(null)}>
          <div className="space-y-2">
            <label className="block"><span className="font-bold block mb-1">{ar ? 'الكود (للباركود)' : 'Code (barcode)'}</span>
              <input value={menuForm.code} onChange={(e) => setMenuForm({ ...menuForm, code: e.target.value })} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" placeholder="FB-TEA" /></label>
            <label className="block"><span className="font-bold block mb-1">{ar ? 'الاسم بالعربي' : 'Arabic name'}</span>
              <input value={menuForm.nameAr} onChange={(e) => setMenuForm({ ...menuForm, nameAr: e.target.value })} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" /></label>
            <label className="block"><span className="font-bold block mb-1">{ar ? 'الاسم بالإنجليزي' : 'English name'}</span>
              <input value={menuForm.nameEn} onChange={(e) => setMenuForm({ ...menuForm, nameEn: e.target.value })} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" /></label>
            <div className="grid grid-cols-2 gap-2">
              <label className="block"><span className="font-bold block mb-1">{ar ? 'النوع' : 'Type'}</span>
                <select value={menuForm.itemType} onChange={(e) => setMenuForm({ ...menuForm, itemType: e.target.value })} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800">
                  <option value="RECIPE">{ar ? 'وصفة (ليه وصفة)' : 'Recipe'}</option>
                  <option value="STOCK">{ar ? 'مخزني (جاهز)' : 'Stocked (ready)'}</option>
                  <option value="NON_STOCK">{ar ? 'غير مخزني (شراء خارجي)' : 'Non-stock (outside purchase)'}</option>
                </select></label>
              <label className="block"><span className="font-bold block mb-1">{ar ? 'الفئة' : 'Category'}</span>
                <select value={menuForm.categoryId} onChange={(e) => setMenuForm({ ...menuForm, categoryId: e.target.value })} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800">
                  <option value="">{ar ? 'بدون فئة' : 'No category'}</option>
                  {categories.map((c) => <option key={c.id} value={c.id}>{ar ? c.name_ar : c.name_en}</option>)}
                </select></label>
              <label className="block"><span className="font-bold block mb-1">{ar ? 'سعر البيع' : 'Sale price'}</span>
                <input type="number" min="0" value={menuForm.salePrice} onChange={(e) => setMenuForm({ ...menuForm, salePrice: e.target.value })} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" /></label>
              <label className="block"><span className="font-bold block mb-1">{ar ? 'سعر التكلفة' : 'Cost price'}</span>
                <input type="number" min="0" value={menuForm.costPrice} onChange={(e) => setMenuForm({ ...menuForm, costPrice: e.target.value })} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" /></label>
            </div>
            {menuForm.itemType === 'STOCK' && (
              <div className="grid grid-cols-2 gap-2">
                <label className="block"><span className="font-bold block mb-1">{ar ? 'الخامة المخزنية المرتبطة' : 'Linked stock item'}</span>
                  <select value={menuForm.inventoryItemId} onChange={(e) => setMenuForm({ ...menuForm, inventoryItemId: e.target.value })} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800">
                    <option value="">{ar ? 'اختار الخامة' : 'Choose stock item'}</option>
                    {stockItems.map((s) => <option key={s.id} value={s.id}>{s.name_ar} ({s.uom})</option>)}
                  </select></label>
                <label className="block"><span className="font-bold block mb-1">{ar ? 'الكمية المخصومة لكل عملية بيع' : 'Qty deducted per sale'}</span>
                  <input type="number" min="0" step="0.01" value={menuForm.stockQtyPerSale} onChange={(e) => setMenuForm({ ...menuForm, stockQtyPerSale: e.target.value })} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" /></label>
              </div>
            )}
            {menuForm.itemType === 'RECIPE' && <p className="text-slate-500">{ar ? 'بعد الحفظ، عدّل الوصفة من زر «الوصفة» — التكلفة تُحسب تلقائياً من المكونات.' : 'After saving, edit the recipe from the Recipe button — cost is computed from ingredients automatically.'}</p>}
            {menuForm.itemType === 'NON_STOCK' && <p className="text-slate-500">{ar ? 'صنف غير مخزني: لا خصم مخزني عند البيع. سجّل دفع المطعم الخارجي من زر «شراء خارجي» في تبويب الأصناف.' : 'Non-stock item: no stock deduction at sale. Record the outside-restaurant payment from the Buy outside button in the Menu tab.'}</p>}
            <div className="flex gap-2">
              <button onClick={saveMenuItem} className="flex-1 py-2 rounded-lg bg-violet-600 text-white font-bold">{ar ? 'حفظ الصنف' : 'Save Item'}</button>
              <button onClick={() => setMenuModal(null)} className="px-4 py-2 rounded-lg border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </div>
        </PopupModal>
      )}

      {recipeModal && (
        <PopupModal title={`${ar ? 'وصفة' : 'Recipe'} — ${recipeModal.item.name_ar}`} onClose={() => setRecipeModal(null)}>
          <div className="space-y-2">
            <p className="text-slate-500">{ar ? 'كل مكون يُخصم من المخزن عند البيع. التكلفة تُحسب تلقائياً من تكلفة المكونات.' : 'Each ingredient is deducted from stock at sale. Cost is computed from ingredient costs automatically.'}</p>
            {recipeRows.map((r, i) => (
              <div key={i} className="flex gap-2">
                <select value={r.inventoryItemId} onChange={(e) => setRecipeRows(recipeRows.map((x, j) => j === i ? { ...x, inventoryItemId: e.target.value } : x))} className="flex-1 px-2 py-2 rounded-lg border bg-white dark:bg-slate-800">
                  <option value="">{ar ? 'اختار المكون' : 'Choose ingredient'}</option>
                  {stockItems.map((s) => <option key={s.id} value={s.id}>{s.name_ar} ({s.uom}) — {fmtMoney(s.avg_cost, cur)}/{s.uom}</option>)}
                </select>
                <input type="number" min="0" step="0.01" value={r.quantity} onChange={(e) => setRecipeRows(recipeRows.map((x, j) => j === i ? { ...x, quantity: e.target.value } : x))} placeholder={ar ? 'الكمية' : 'Qty'} className="w-20 px-2 py-2 rounded-lg border bg-white dark:bg-slate-800" />
                <button onClick={() => setRecipeRows(recipeRows.filter((_, j) => j !== i))} className="px-2 rounded-lg border text-red-600 font-bold">×</button>
              </div>
            ))}
            <button onClick={() => setRecipeRows([...recipeRows, { inventoryItemId: '', quantity: '' }])} className="px-3 py-1.5 rounded-lg border font-bold">+ {ar ? 'إضافة مكون' : 'Add ingredient'}</button>
            <div className="flex gap-2">
              <button onClick={saveRecipe} className="flex-1 py-2 rounded-lg bg-violet-600 text-white font-bold">{ar ? 'حفظ الوصفة' : 'Save Recipe'}</button>
              <button onClick={() => setRecipeModal(null)} className="px-4 py-2 rounded-lg border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </div>
        </PopupModal>
      )}

      {stockModal && (
        <PopupModal title={`${ar ? 'حركة مخزنية' : 'Stock Movement'} — ${stockModal.item.name_ar}`} onClose={() => setStockModal(null)}>
          <div className="space-y-2">
            <label className="block"><span className="font-bold block mb-1">{ar ? 'الموقع' : 'Location'}</span>
              <select value={stockForm.warehouseId} onChange={(e) => setStockForm({ ...stockForm, warehouseId: e.target.value })} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800">
                {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name_ar} ({w.code})</option>)}
              </select></label>
            <label className="block"><span className="font-bold block mb-1">{ar ? 'نوع الحركة' : 'Movement type'}</span>
              <select value={stockForm.movementType} onChange={(e) => setStockForm({ ...stockForm, movementType: e.target.value })} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800">
                <option value="RECEIPT">{ar ? 'استلام (شراء)' : 'Receipt (purchase)'}</option>
                <option value="ISSUE">{ar ? 'صرف' : 'Issue'}</option>
                <option value="ADJUSTMENT">{ar ? 'تسوية (زيادة/نقص)' : 'Adjustment'}</option>
                <option value="WASTE">{ar ? 'هالك / تالف / منتهي' : 'Waste / spoiled / expired'}</option>
              </select></label>
            {stockForm.movementType === 'RECEIPT' && stockModal.item.pack_size > 1 && (
              <label className="block"><span className="font-bold block mb-1">{ar ? `عدد الباكيتات (${stockModal.item.pack_size} ${stockModal.item.pack_unit || 'وحدة'} للباكيت)` : `Packs (${stockModal.item.pack_size} ${stockModal.item.pack_unit || 'units'} per pack)`}</span>
                <input type="number" min="0" value={stockPacks} onChange={(e) => { setStockPacks(e.target.value); setStockForm({ ...stockForm, quantity: String((Number(e.target.value) || 0) * stockModal.item.pack_size) }); }} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" placeholder="0" /></label>
            )}
            <label className="block"><span className="font-bold block mb-1">{ar ? `الكمية (${stockModal.item.uom})` : `Quantity (${stockModal.item.uom})`}</span>
              <input type="number" step="0.01" value={stockForm.quantity} onChange={(e) => setStockForm({ ...stockForm, quantity: e.target.value })} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" /></label>
            {stockForm.movementType === 'RECEIPT' && (
              <label className="block"><span className="font-bold block mb-1">{ar ? 'تكلفة الوحدة عند الشراء' : 'Unit cost at purchase'}</span>
                <input type="number" min="0" step="0.01" value={stockForm.unitCost} onChange={(e) => setStockForm({ ...stockForm, unitCost: e.target.value })} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" /></label>
            )}
            <label className="block"><span className="font-bold block mb-1">{ar ? 'السبب / ملاحظات' : 'Reason / notes'}</span>
              <input value={stockForm.notes} onChange={(e) => setStockForm({ ...stockForm, notes: e.target.value })} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" placeholder={stockForm.movementType === 'WASTE' ? (ar ? 'مثال: منتهي الصلاحية / تالف' : 'e.g. expired / damaged') : ''} /></label>
            <div className="flex gap-2">
              <button onClick={() => saveStockMovement(stockForm.movementType as 'RECEIPT' | 'ISSUE' | 'ADJUSTMENT' | 'WASTE')} className="flex-1 py-2 rounded-lg bg-violet-600 text-white font-bold">{ar ? 'تسجيل الحركة' : 'Record Movement'}</button>
              <button onClick={() => setStockModal(null)} className="px-4 py-2 rounded-lg border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </div>
        </PopupModal>
      )}

      {staffPayModal && (
        <SofPaymentModal
          title={ar ? 'إتمام الدفع وإصدار الفاتورة' : 'Complete Payment & Issue Invoice'}
          subtitle={`${staffPayModal.acc.full_name} • ${staffPayModal.acc.employee_code} — ${ar ? 'تحصيل بوفيه من موظف' : 'Buffet collection from staff'}${staffPayModal.order ? ` • ${staffPayModal.order.order_number}` : ''}`}
          totalDue={staffPayModal.order ? staffPayModal.order.total_amount : staffPayModal.acc.remaining}
          currency={cur}
          summary={[
            { label: ar ? 'إجمالي حساب الموظف' : 'Staff account total', value: fmtMoney(staffPayModal.acc.total, cur) },
            { label: ar ? 'المدفوع' : 'Paid', value: fmtMoney(staffPayModal.acc.paid, cur) }
          ]}
          ar={ar}
          note={ar ? 'التحصيل يُرحَّل فوراً على حساب الموظف — لا يحتاج اعتماد مدير، مثل كل تحصيلات البوفيه المباشرة.' : 'The collection posts immediately on the staff account — no manager approval needed, like all direct buffet collections.'}
          onClose={() => setStaffPayModal(null)}
          onConfirm={saveStaffPay}
        />
      )}

      {transferModal && (
        <PopupModal title={`${ar ? 'نقل مخزون بين موقعين' : 'Transfer Stock Between Locations'} — ${transferModal.item.name_ar}`} onClose={() => setTransferModal(null)}>
          <div className="space-y-2">
            <p className="text-slate-500">{ar ? 'نقلة واحدة بسيطة: من موقع إلى موقع بالوحدة الأساسية (مثلاً كانز). لا عملية معقدة.' : 'One simple transfer: from one location to another in base units (e.g. cans). No complex process.'}</p>
            <label className="block"><span className="font-bold block mb-1">{ar ? 'من' : 'From'}</span>
              <select value={transferForm.fromWarehouseId} onChange={(e) => setTransferForm({ ...transferForm, fromWarehouseId: e.target.value })} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800">
                <option value="">{ar ? 'اختار الموقع' : 'Choose location'}</option>
                {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name_ar} ({w.code}) — {transferModal.item.locations.find((l) => l.warehouse_id === w.id)?.quantity ?? 0} {transferModal.item.uom}</option>)}
              </select></label>
            <label className="block"><span className="font-bold block mb-1">{ar ? 'إلى' : 'To'}</span>
              <select value={transferForm.toWarehouseId} onChange={(e) => setTransferForm({ ...transferForm, toWarehouseId: e.target.value })} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800">
                <option value="">{ar ? 'اختار الموقع' : 'Choose location'}</option>
                {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name_ar} ({w.code}) — {transferModal.item.locations.find((l) => l.warehouse_id === w.id)?.quantity ?? 0} {transferModal.item.uom}</option>)}
              </select></label>
            <label className="block"><span className="font-bold block mb-1">{ar ? `الكمية (${transferModal.item.uom})` : `Quantity (${transferModal.item.uom})`}</span>
              <input type="number" min="0" step="0.01" value={transferForm.quantity} onChange={(e) => setTransferForm({ ...transferForm, quantity: e.target.value })} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" /></label>
            <div className="flex gap-2">
              <button onClick={saveTransfer} className="flex-1 py-2 rounded-lg bg-violet-600 text-white font-bold">{ar ? 'تأكيد النقل' : 'Confirm Transfer'}</button>
              <button onClick={() => setTransferModal(null)} className="px-4 py-2 rounded-lg border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </div>
        </PopupModal>
      )}

      {countModal && (
        <PopupModal title={`${ar ? 'جرد سريع' : 'Quick Stock Count'} — ${countModal.item.name_ar}`} onClose={() => setCountModal(null)}>
          <div className="space-y-2">
            <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800 space-y-1">
              <div className="flex justify-between"><span>{ar ? 'الموقع' : 'Location'}</span><b>{warehouses.find((w) => w.id === countModal.warehouseId)?.name_ar || ''}</b></div>
              <div className="flex justify-between"><span>{ar ? 'رصيد النظام' : 'System stock'}</span><b>{countModal.item.locations.find((l) => l.warehouse_id === countModal.warehouseId)?.quantity ?? 0} {countModal.item.uom}</b></div>
              <div className="flex justify-between"><span>{ar ? 'الفرق' : 'Difference'}</span><b className={(Number(countQty || 0) - (countModal.item.locations.find((l) => l.warehouse_id === countModal.warehouseId)?.quantity ?? 0)) === 0 ? '' : 'text-red-600'}>{Number(countQty || 0) - (countModal.item.locations.find((l) => l.warehouse_id === countModal.warehouseId)?.quantity ?? 0)}</b></div>
            </div>
            <label className="block"><span className="font-bold block mb-1">{ar ? `الكمية الفعلية المعدودة (${countModal.item.uom})` : `Actual counted quantity (${countModal.item.uom})`}</span>
              <input type="number" min="0" step="0.01" value={countQty} onChange={(e) => setCountQty(e.target.value)} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" /></label>
            <p className="text-slate-500">{ar ? 'تطبيق الفرق على المخزون يحتاج اعتماد مدير — الجرد يُسجَّل بانتظار الاعتماد إن لم تكن مديراً.' : 'Applying the difference needs a manager — the count is filed pending approval if you are not a manager.'}</p>
            <div className="flex gap-2">
              <button onClick={saveStockCount} className="flex-1 py-2 rounded-lg bg-violet-600 text-white font-bold">{ar ? 'تسجيل الجرد' : 'File Count'}</button>
              <button onClick={() => setCountModal(null)} className="px-4 py-2 rounded-lg border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </div>
        </PopupModal>
      )}

      {extPurchaseModal && (
        <PopupModal title={`${ar ? 'شراء خارجي من مطعم' : 'Outside-Restaurant Purchase'} — ${extPurchaseModal.item.name_ar}`} onClose={() => setExtPurchaseModal(null)}>
          <div className="space-y-2">
            <p className="text-slate-500">{ar ? 'الوجبة تُشترى من مطعم خارجي: الكاشير يدفع من الخزينة التي معه، ثم تُباع بربح. المبلغ يُسجَّل كمصروف مشتريات خارجية ويُحدَّث سعر التكلفة.' : 'The meal is bought from an outside restaurant: the cashier pays from the till, then sells it with a profit. The payment is recorded as an outside-purchase expense and the cost price is updated.'}</p>
            <label className="block"><span className="font-bold block mb-1">{ar ? 'البيان' : 'Description'}</span>
              <input value={extPurchaseForm.description} onChange={(e) => setExtPurchaseForm({ ...extPurchaseForm, description: e.target.value })} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" /></label>
            <label className="block"><span className="font-bold block mb-1">{ar ? 'اسم المطعم / المورد' : 'Restaurant / supplier'}</span>
              <input value={extPurchaseForm.supplierName} onChange={(e) => setExtPurchaseForm({ ...extPurchaseForm, supplierName: e.target.value })} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" /></label>
            <div className="grid grid-cols-2 gap-2">
              <label className="block"><span className="font-bold block mb-1">{ar ? 'الكمية' : 'Quantity'}</span>
                <input type="number" min="1" value={extPurchaseForm.quantity} onChange={(e) => setExtPurchaseForm({ ...extPurchaseForm, quantity: e.target.value })} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" /></label>
              <label className="block"><span className="font-bold block mb-1">{ar ? 'سعر الشراء للوحدة (ج.م)' : 'Unit purchase price (EGP)'}</span>
                <input type="number" min="0" value={extPurchaseForm.unitCost} onChange={(e) => setExtPurchaseForm({ ...extPurchaseForm, unitCost: e.target.value })} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" /></label>
            </div>
            <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800 flex justify-between">
              <span>{ar ? 'الربح المتوقع عند البيع' : 'Expected profit at sale'}</span>
              <b className={extPurchaseModal.item.sale_price - (Number(extPurchaseForm.unitCost) || 0) >= 0 ? 'text-emerald-600' : 'text-red-600'}>
                {fmtMoney((extPurchaseModal.item.sale_price - (Number(extPurchaseForm.unitCost) || 0)) * (Number(extPurchaseForm.quantity) || 1), cur)}
              </b>
            </div>
            <div>
              <span className="font-bold block mb-1">{ar ? 'طريقة الدفع' : 'Payment method'}</span>
              <MethodButtons
                value={{ key: extMethodKey as MethodChoice['key'], method: (METHOD_OPTIONS.find((o) => o.key === extMethodKey)?.method || 'CASH') as MethodChoice['method'], containerKind: null }}
                onPick={(c) => { setExtMethodKey(c.key || 'CASH'); setExtChosenAccount(null); }}
                ar={ar}
                options={payMethods ? fbMethodOptions : ['CASH']}
              />
              <AccountChoice methodKey={extMethodKey} accounts={accountsFor(payMethods, extMethodKey, cur)}
                value={extContainerId} onChange={setExtChosenAccount} ar={ar} className="mt-2" />
              {payMethods && !extContainerId && (
                <span className="block mt-1 text-[11px] font-bold text-rose-600">{ar ? `طريقة الدفع دي مش متاحة بعملة ${cur} في البوفيه — اختر طريقة تانية.` : `This method cannot pay in ${cur} at the buffet.`}</span>
              )}
            </div>
            <div className="flex gap-2">
              <button onClick={saveExtPurchase} className="flex-1 py-2 rounded-lg bg-violet-600 text-white font-bold">{ar ? 'تسجيل الدفع للمطعم' : 'Record Payment to Restaurant'}</button>
              <button onClick={() => setExtPurchaseModal(null)} className="px-4 py-2 rounded-lg border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </div>
        </PopupModal>
      )}

      {shiftModal && (
        <PopupModal title={shiftModal.kind === 'open' ? (ar ? 'فتح وردية بوفيه' : 'Open Buffet Shift') : (ar ? 'إغلاق وردية البوفيه' : 'Close Buffet Shift')} onClose={() => setShiftModal(null)}>
          <div className="space-y-2">
            <p className="text-slate-500">
              {shiftModal.kind === 'open'
                ? (ar ? 'عدّ النقدية الموجودة في الدرج الآن واكتبها — ستُقارن بها مبيعات الوردية عند الإغلاق.' : 'Count the cash in the drawer now and write it — shift sales will be compared against it at close.')
                : (ar ? 'عدّ النقدية في الدرج الآن — المتوقع = نقدية الافتتاح + مبيعات الوردية النقدية، والفرق يظهر عجزاً أو زيادة.' : 'Count the drawer cash now — expected = opening cash + cash sales during the shift, and the difference shows as shortage or overage.')}
            </p>
            <label className="block"><span className="font-bold block mb-1">{shiftModal.kind === 'open' ? (ar ? 'النقدية في الدرج عند الفتح' : 'النقدية المعدودة في الدرج الآن') : (ar ? 'Cash in drawer' : 'Cash in drawer')}</span>
              <input type="number" min="0" value={shiftCash} onChange={(e) => setShiftCash(e.target.value)} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" placeholder="0" /></label>
            <div className="flex gap-2">
              <button onClick={saveShift} className="flex-1 py-2 rounded-lg bg-emerald-500 text-white font-bold">{shiftModal.kind === 'open' ? (ar ? 'فتح الوردية' : 'Open Shift') : (ar ? 'إغلاق الوردية' : 'Close Shift')}</button>
              <button onClick={() => setShiftModal(null)} className="px-4 py-2 rounded-lg border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </div>
        </PopupModal>
      )}

      {voidModal && (
        <PopupModal title={`${ar ? 'إلغاء طلب بوفيه' : 'Void Buffet Order'} — ${voidModal.order.order_number}`} onClose={() => setVoidModal(null)}>
          <div className="space-y-2">
            <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800 flex justify-between"><span>{ar ? 'قيمة الطلب' : 'Order total'}</span><b>{fmtMoney(voidModal.order.total_amount, cur)}</b></div>
            <p className="text-slate-500">{ar ? 'الإلغاء يعكس القيد المحاسبي ويرجع المخزون المخصوم ويزيل الطلب من الفاتورة. الإلغاء يحتاج مديراً وسبباً — ويُسجَّل في سجل العمليات.' : 'Voiding reverses the journal entry, restores deducted stock and removes the order from the folio. Voiding needs a manager and a reason — and is recorded in the operations log.'}</p>
            <label className="block"><span className="font-bold block mb-1">{ar ? 'سبب الإلغاء (إجباري)' : 'Void reason (required)'}</span>
              <input value={voidReason} onChange={(e) => setVoidReason(e.target.value)} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800" placeholder={ar ? 'مثال: طلب خاطئ / العميل غادر' : 'e.g. wrong order / guest left'} /></label>
            <div className="flex gap-2">
              <button onClick={saveVoid} className="flex-1 py-2 rounded-lg bg-red-600 text-white font-bold">{ar ? 'تأكيد الإلغاء' : 'Confirm Void'}</button>
              <button onClick={() => setVoidModal(null)} className="px-4 py-2 rounded-lg border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </div>
        </PopupModal>
      )}

      {cardModal && (
        <PopupModal
          title={cardModal.kind === 'close'
            ? (ar ? 'إغلاق بطاقة الغرفة' : 'Close Room Card')
            : (ar ? 'إعادة فتح بطاقة الغرفة' : 'Reopen Room Card')}
          onClose={() => setCardModal(null)}
        >
          <div>
            {ar ? 'غرفة' : 'Room'} {cardModal.card.rooms.join('، ')} • {cardModal.card.bookingNumber} — {cardModal.card.guestNameAr}
          </div>
          {cardModal.kind === 'close' ? (
            <>
              <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800 space-y-1">
                <div className="flex justify-between"><span>{ar ? 'إجمالي المطعم المفتوح' : 'Open F&B total'}</span><b>{fmtMoney(cardModal.card.openTotal, cur)}</b></div>
                <div className="flex justify-between"><span>{ar ? 'متبقي البوفيه على البطاقة' : 'Buffet due on the card'}</span><b className={buffetRemaining(cardModal.card) > 0 ? 'text-red-600' : 'text-emerald-600'}>{fmtMoney(buffetRemaining(cardModal.card), cur)}</b></div>
              </div>
              <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
                {ar
                  ? 'تأكد أن النزيل سدّد حسابه (الدفع يُسجَّل من صفحة الحجوزات). الإغلاق ينقل البطاقة إلى الأرشيف فقط — لا يُنشئ قيداً جديداً ولا يحذف أي طلب.'
                  : 'Make sure the guest has settled (payments are recorded from Reservations). Closing only moves the card to the archive — it posts no new entry and deletes nothing.'}
              </p>
              <div className="flex gap-2">
                <button onClick={confirmCardAction} className="flex-1 py-2 rounded-lg bg-amber-500 text-slate-950 font-bold flex items-center justify-center gap-1">
                  <Check className="w-4 h-4" /> {ar ? 'تأكيد الإغلاق ونقلها للأرشيف' : 'Confirm Close to Archive'}
                </button>
                <button onClick={() => setCardModal(null)} className="px-4 py-2 rounded-lg border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              </div>
            </>
          ) : (
            <>
              <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
                {ar ? 'ستعود البطاقة إلى البطاقات المفتوحة بكل طلباتها المؤرشفة.' : 'The card returns to the open cards with all its archived orders.'}
              </p>
              <div className="flex gap-2">
                <button onClick={confirmCardAction} className="flex-1 py-2 rounded-lg bg-amber-500 text-slate-950 font-bold">{ar ? 'تأكيد إعادة الفتح' : 'Confirm Reopen'}</button>
                <button onClick={() => setCardModal(null)} className="px-4 py-2 rounded-lg border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              </div>
            </>
          )}
        </PopupModal>
      )}

      {/* ===== Credit-customer modals (migration 013) ===== */}
      {creditModal && (
        <PopupModal title={ar ? 'فتح كارت عميل آجل' : 'Open Credit-Customer Card'} onClose={() => setCreditModal(false)}>
          <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
            {ar
              ? 'عميل جالس في الريسبشن: افتح له كارتاً باسمه، وسجّل طلباته على الكارت من الكاشير، ويدفع عند المغادرة (دفع جزئي مسموح).'
              : 'A customer sitting in reception: open a card in his name, record his orders on the card from the cashier, and he pays when leaving (partial payment allowed).'}
          </p>
          <label className="block">
            <span className="font-bold block mb-1">{ar ? 'اسم العميل *' : 'Customer name *'}</span>
            <input
              value={creditForm.name}
              onChange={(e) => setCreditForm({ ...creditForm, name: e.target.value })}
              placeholder={ar ? 'مثال: أحمد محمد' : 'e.g. Ahmed Mohamed'}
              className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800"
            />
          </label>
          <label className="block">
            <span className="font-bold block mb-1">{ar ? 'الهاتف (اختياري)' : 'Phone (optional)'}</span>
            <input
              value={creditForm.phone}
              onChange={(e) => setCreditForm({ ...creditForm, phone: e.target.value })}
              placeholder="01xxxxxxxxx"
              dir="ltr"
              className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800"
            />
          </label>
          <label className="block">
            <span className="font-bold block mb-1">{ar ? 'ملاحظات (اختياري)' : 'Notes (optional)'}</span>
            <input
              value={creditForm.notes}
              onChange={(e) => setCreditForm({ ...creditForm, notes: e.target.value })}
              placeholder={ar ? 'مثال: جالس في الريسبشن بانتظار نزيل' : 'e.g. waiting in reception'}
              className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800"
            />
          </label>
          <label className="block">
            <span className="font-bold block mb-1">{ar ? 'حد الائتمان (اختياري — 0 يعني بلا حد)' : 'Credit limit (optional — 0 means unlimited)'}</span>
            <input
              type="number"
              min="0"
              value={creditForm.creditLimit}
              onChange={(e) => setCreditForm({ ...creditForm, creditLimit: e.target.value })}
              placeholder="0"
              dir="ltr"
              className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800"
            />
            <span className="text-slate-500">{ar ? 'عند تجاوز الحد يرفض النظام الطلب الجديد ويطلب من المدير رفع الحد أولاً.' : 'New orders beyond the limit are refused until a manager raises the limit.'}</span>
          </label>
          <div className="flex gap-2">
            <button
              onClick={openCreditCard}
              disabled={!creditForm.name.trim()}
              className="flex-1 py-2 rounded-lg bg-teal-600 text-white font-bold disabled:opacity-40"
            >
              {ar ? 'فتح الكارت' : 'Open Card'}
            </button>
            <button onClick={() => setCreditModal(false)} className="px-4 py-2 rounded-lg border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
          </div>
        </PopupModal>
      )}

      {creditPayModal && (
        <SofPaymentModal
          title={ar ? 'إتمام الدفع وإصدار الفاتورة' : 'Complete Payment & Issue Invoice'}
          subtitle={`${creditPayModal.card.nameAr} • ${creditPayModal.card.phone} — ${ar ? 'كارت عميل آجل' : 'Credit customer card'}${creditPayModal.order ? ` • ${creditPayModal.order.order_number}` : ''}`}
          totalDue={creditPayModal.order ? orderRemaining(creditPayModal.order) : creditPayModal.card.remaining}
          currency={cur}
          summary={creditPayModal.card.orders.map((o) => ({
            label: `${o.order_number} — ${o.lines.map((l) => `${ar ? l.name_ar : l.name_en} × ${l.quantity}`).join('، ')}`,
            value: fmtMoney(o.total_amount, cur)
          }))}
          ar={ar}
          note={ar ? 'الدفع جزئي مسموح. عند سداد المتبقي كاملاً يُغلق الكارت تلقائياً ويُنقل إلى الأرشيف.' : 'Partial payment allowed. When the remaining is fully paid the card closes automatically and moves to the archive.'}
          onClose={() => setCreditPayModal(null)}
          onConfirm={submitCreditPay}
        />
      )}

      {orderPayModal && (
        <SofPaymentModal
          title={ar ? 'إتمام الدفع وإصدار الفاتورة' : 'Complete Payment & Issue Invoice'}
          subtitle={`${orderPayModal.card.guestNameAr} • ${orderPayModal.card.rooms.join('، ')} — ${ar ? 'طلب بوفيه' : 'Buffet order'} ${orderPayModal.order.order_number} (${orderPayModal.order.lines.map((l) => `${ar ? l.name_ar : l.name_en} × ${l.quantity}`).join('، ')})`}
          totalDue={orderRemaining(orderPayModal.order)}
          currency={cur}
          summary={orderPayModal.order.lines.map((l) => ({
            label: `${ar ? l.name_ar : l.name_en} × ${l.quantity}`,
            value: fmtMoney(l.line_total, cur)
          }))}
          ar={ar}
          note={ar ? 'الدفعة تُسجَّل على فاتورة النزيل بانتظار اعتماد المدير — المتبقي على الطلب ينقص بعد الاعتماد. الطلبات غير المدفوعة تبقى في المتبقي ويمكن دفعها لاحقاً.' : 'The payment is recorded on the guest folio pending manager approval — the order remaining drops after approval. Unpaid orders stay in the remaining and can be paid later.'}
          enableGuestCredit
          guestCreditAvailable={orderGuestCredit?.available ?? 0}
          onClose={() => setOrderPayModal(null)}
          onConfirm={submitOrderPay}
        />
      )}

      {/* P2-1 allocation editor: pick which orders this card payment
          covers before the Sof window opens. */}
      {allocEditor && (
        <PopupModal title={`${ar ? 'توزيع الدفع على طلبات البطاقة' : 'Split this payment over the card orders'} — ${allocEditor.card.bookingNumber}`} onClose={() => setAllocEditor(null)}>
          <p className="text-slate-500">{ar ? 'الافتراضي: كل الطلبات المفتوحة بالكامل (الأقدم أولاً). ألغِ تحديد طلب متنازَع عليه أو عدّل مبلغه ليدفع النزيل باقي الطلبات فقط.' : 'Default: every open order in full (oldest first). Uncheck a disputed order or edit its amount so the guest pays only the other orders.'}</p>
          <div className="space-y-2">
            {allocEditor.rows.map((row, i) => (
              <div key={row.orderId} className="flex items-center gap-2 p-2 rounded-lg bg-slate-50 dark:bg-slate-800">
                <input
                  type="checkbox"
                  checked={row.checked}
                  onChange={(e) => setAllocEditor({ ...allocEditor, rows: allocEditor.rows.map((r, j) => (j === i ? { ...r, checked: e.target.checked } : r)) })}
                  className="w-4 h-4"
                  aria-label={row.orderNumber}
                />
                <span className="flex-1 font-bold">{row.orderNumber}</span>
                <span className="text-slate-500">{ar ? 'المتبقي' : 'Remaining'} {fmtMoney(row.remaining, cur)}</span>
                <input
                  type="number"
                  min="0"
                  max={row.remaining}
                  step="0.01"
                  value={row.amount}
                  disabled={!row.checked}
                  onChange={(e) => setAllocEditor({ ...allocEditor, rows: allocEditor.rows.map((r, j) => (j === i ? { ...r, amount: Math.max(0, Math.min(row.remaining, Number(e.target.value || 0))) } : r)) })}
                  className="w-24 px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 disabled:opacity-40"
                  aria-label={`${row.orderNumber} amount`}
                />
              </div>
            ))}
          </div>
          <div className="flex justify-between border-t pt-2">
            <span className="font-extrabold">{ar ? 'إجمالي المحدد' : 'Selected total'}</span>
            <b>{fmtMoney(allocEditor.rows.filter((r) => r.checked).reduce((s, r) => s + r.amount, 0), cur)}</b>
          </div>
          <div className="flex gap-2">
            <button
              onClick={() => {
                const chosen = allocEditor.rows.filter((r) => r.checked && r.amount > 0).map((r) => ({ orderId: r.orderId, amount: r.amount }));
                if (chosen.length === 0) { setMsg(ar ? 'اختر طلباً واحداً على الأقل' : 'Choose at least one order'); return; }
                setCardPayModal({ card: allocEditor.card, allocations: chosen });
                setAllocEditor(null);
              }}
              disabled={allocEditor.rows.filter((r) => r.checked && r.amount > 0).length === 0}
              className="flex-1 py-2 rounded-lg bg-emerald-600 text-white font-bold disabled:opacity-40"
            >
              {ar ? 'دفع المحدد' : 'Pay selected'}
            </button>
            <button
              onClick={() => { setCardPayModal({ card: allocEditor.card, allocations: null }); setAllocEditor(null); }}
              className="px-4 py-2 rounded-lg border font-bold"
            >
              {ar ? 'دفع الكل (الأقدم أولاً)' : 'Pay all (oldest first)'}
            </button>
          </div>
        </PopupModal>
      )}

      {cardPayModal && (
        <SofPaymentModal
          title={ar ? 'إتمام الدفع وإصدار الفاتورة' : 'Complete Payment & Issue Invoice'}
          subtitle={`${cardPayModal.card.guestNameAr} • ${cardPayModal.card.rooms.join('، ')} — ${ar ? 'بطاقة بوفيه' : 'Buffet card'} ${cardPayModal.card.bookingNumber}`}
          totalDue={cardPayModal.allocations ? cardPayModal.allocations.reduce((s, a) => s + a.amount, 0) : buffetRemaining(cardPayModal.card)}
          currency={cur}
          summary={cardPayModal.card.openOrders.map((o) => ({
            label: `${o.order_number} — ${o.lines.map((l) => `${ar ? l.name_ar : l.name_en} × ${l.quantity}`).join('، ')}`,
            value: fmtMoney(orderRemaining(o), cur)
          }))}
          ar={ar}
          note={cardPayModal.allocations
            ? (ar ? 'الدفع موزَّع على الطلبات المحددة فقط — كل طلب يُسجَّل بانتظار اعتماد المدير.' : 'The payment covers only the selected orders — each order is recorded pending manager approval.')
            : (ar ? 'المبلغ يُوزَّع على طلبات البطاقة المفتوحة من الأقدم — كل طلب يُسجَّل بانتظار اعتماد المدير.' : 'The amount is split over the card\'s open orders, oldest first — each order is recorded pending manager approval.')}
          onClose={() => setCardPayModal(null)}
          onConfirm={submitCardPay}
        />
      )}

      {creditDetails && (
        <PopupModal title={`${ar ? 'تفاصيل كارت العميل الآجل' : 'Credit Card Details'} — ${creditDetails.nameAr}`} onClose={() => setCreditDetails(null)}>
          <div className="space-y-3">
            <div className="text-slate-500">
              {creditDetails.phone ? <span dir="ltr">{creditDetails.phone}</span> : (ar ? 'بدون هاتف' : 'No phone')} • {ar ? 'فتح' : 'Opened'} {creditDetails.openedAt}
              {creditDetails.status === 'CLOSED' && creditDetails.closedAt ? ` • ${ar ? 'أُغلق' : 'Closed'} ${creditDetails.closedAt}` : ''}
            </div>
            <div className="p-2.5 rounded-lg bg-teal-50 dark:bg-teal-900/20 space-y-1">
              <div className="font-extrabold">{ar ? 'سطور البوفيه على الكارت' : 'Buffet lines on the card'}</div>
              {creditDetails.orders.length === 0 && <div className="text-slate-500">{ar ? 'لا توجد طلبات على هذا الكارت بعد' : 'No orders on this card yet'}</div>}
              {creditDetails.orders.map((o) => (
                <div key={o.id} className="space-y-0.5">
                  <div className="flex justify-between font-bold">
                    <span>{o.order_number} • {o.created_at}</span>
                    <span className="flex items-center gap-2">
                      <span>{fmtMoney(o.total_amount, cur)}</span>
                      {!o.is_archived && creditDetails.status === 'OPEN' && (
                        <button onClick={() => { setCreditDetails(null); setCreditPayModal({ card: creditDetails, order: o }); }} className="px-2 py-0.5 rounded border text-emerald-600 font-bold text-xs">{ar ? 'ادفع' : 'Pay'}</button>
                      )}
                      <button onClick={() => reprintOrder(o.id)} className="px-2 py-0.5 rounded border font-bold text-xs">{ar ? 'إعادة طباعة' : 'Reprint'}</button>
                    </span>
                  </div>
                  {o.lines.map((l) => (
                    <div key={l.menu_item_id} className="flex justify-between">
                      <span>{ar ? l.name_ar : l.name_en} × {l.quantity}</span>
                      <b>{fmtMoney(l.line_total, cur)}</b>
                    </div>
                  ))}
                </div>
              ))}
              <div className="flex justify-between pt-1 border-t"><span>{ar ? 'إجمالي الكارت' : 'Card total'}</span><b>{fmtMoney(creditDetails.total, cur)}</b></div>
              <div className="flex justify-between"><span>{ar ? 'مدفوع' : 'Paid'}</span><b className="text-emerald-600">{fmtMoney(creditDetails.paid, cur)}</b></div>
              <div className="flex justify-between"><span>{ar ? 'المتبقي' : 'Remaining'}</span><b className="text-red-600">{fmtMoney(creditDetails.remaining, cur)}</b></div>
            </div>
            {creditDetails.payments.length > 0 && (
              <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-900/20 space-y-1">
                <div className="font-extrabold">{ar ? 'الدفعات' : 'Payments'}</div>
                {creditDetails.payments.map((p) => (
                  <div key={p.id} className="flex justify-between">
                    <span>{p.created_at}</span>
                    <b>{fmtMoney(p.amount, cur)}</b>
                  </div>
                ))}
              </div>
            )}
          </div>
        </PopupModal>
      )}

      {/* Shift Z-report (P1-8) — printable per closed shift. */}
      {zReport && (
        <PrintModal open onClose={() => setZReport(null)} title={ar ? `تقرير Z — وردية #${zReport.id}` : `Z-report — Shift #${zReport.id}`} lang={lang} property={property}>
          <div className="space-y-1.5">
            <div className="flex justify-between"><span className="text-slate-600">{ar ? 'فتحت' : 'Opened'}</span><b>{zReport.opened_at} • {zReport.opened_by_name || ''}</b></div>
            <div className="flex justify-between"><span className="text-slate-600">{ar ? 'أُغلقت' : 'Closed'}</span><b>{zReport.closed_at || '—'} • {zReport.closed_by_name || ''}</b></div>
            <div className="flex justify-between"><span className="text-slate-600">{ar ? 'نقدية الافتتاح' : 'Opening cash'}</span><b>{fmtMoney(zReport.opening_cash, cur)}</b></div>
            <div className="flex justify-between"><span className="text-slate-600">{ar ? 'المتوقع نقداً' : 'Expected cash'}</span><b>{zReport.expected_cash !== null ? fmtMoney(zReport.expected_cash, cur) : '—'}</b></div>
            <div className="flex justify-between"><span className="text-slate-600">{ar ? 'المعدود' : 'Counted'}</span><b>{zReport.counted_cash !== null ? fmtMoney(zReport.counted_cash, cur) : '—'}</b></div>
            <div className="flex justify-between"><span className="text-slate-600">{ar ? 'الفرق' : 'Difference'}</span><b className={Number(zReport.difference || 0) < 0 ? 'text-red-600' : 'text-emerald-700'}>{zReport.difference !== null ? fmtMoney(zReport.difference, cur) : '—'}</b></div>
            {zReport.methodBreakdown && (
              <>
                <div className="flex justify-between border-t pt-1.5"><span className="text-slate-600">{ar ? 'نقدي داخل' : 'Cash in'}</span><b>{fmtMoney(zReport.methodBreakdown.cash?.in || 0, cur)}</b></div>
                <div className="flex justify-between"><span className="text-slate-600">{ar ? 'بطاقات داخل' : 'Card in'}</span><b>{fmtMoney(zReport.methodBreakdown.card?.in || 0, cur)}</b></div>
                <div className="flex justify-between"><span className="text-slate-600">{ar ? 'محافظ داخل' : 'Wallet in'}</span><b>{fmtMoney(zReport.methodBreakdown.wallet?.in || 0, cur)}</b></div>
              </>
            )}
          </div>
        </PrintModal>
      )}

      {/* Partial refund (P2-10) — amount + mandatory reason + the
          container the cash comes out of. The refund is recorded
          pending manager approval; cash moves only on approval. */}
      {refundModal && (
        <PopupModal title={`${ar ? 'استرداد جزئي' : 'Partial refund'} — ${refundModal.order.order_number}`} onClose={() => setRefundModal(null)}>
          <div className="space-y-2">
            <p className="text-slate-500">
              {ar
                ? `إجمالي الطلب ${fmtMoney(refundModal.order.total_amount, cur)} — القابل للاسترداد ${fmtMoney(refundModal.max, cur)}. الاسترداد يُسجَّل بانتظار اعتماد المدير، ويخرج النقد من خزينة البوفيه عند الاعتماد، ويرجع المبلغ المسترد ديناً على النزيل.`
                : `Order total ${fmtMoney(refundModal.order.total_amount, cur)} — refundable ${fmtMoney(refundModal.max, cur)}. The refund is recorded pending manager approval; cash leaves the buffet box on approval, and the refunded amount becomes due from the guest again.`}
            </p>
            <label className="block">
              <span className="font-bold block mb-1">{ar ? 'مبلغ الاسترداد' : 'Refund amount'}</span>
              <input
                type="number" min="0" max={refundModal.max} step="0.01"
                value={refundForm.amount}
                onChange={(e) => setRefundForm({ ...refundForm, amount: e.target.value })}
                className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800"
              />
            </label>
            <label className="block">
              <span className="font-bold block mb-1">{ar ? 'سبب الاسترداد *' : 'Refund reason *'}</span>
              <input
                value={refundForm.reason}
                onChange={(e) => setRefundForm({ ...refundForm, reason: e.target.value })}
                placeholder={ar ? 'مثال: طبق خاطئ — شكوى النزيل' : 'e.g. wrong dish — guest complaint'}
                className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800"
              />
            </label>
            <div>
              <span className="font-bold block mb-1">{ar ? 'طريقة الاسترداد' : 'Refund method'}</span>
              <MethodButtons
                value={{ key: refundMethodKey as MethodChoice['key'], method: (METHOD_OPTIONS.find((o) => o.key === refundMethodKey)?.method || 'CASH') as MethodChoice['method'], containerKind: null }}
                onPick={(c) => { setRefundMethodKey(c.key || 'CASH'); setRefundChosenAccount(null); }}
                ar={ar}
                options={payMethods ? fbMethodOptions : ['CASH']}
              />
              <AccountChoice methodKey={refundMethodKey} accounts={accountsFor(payMethods, refundMethodKey, cur)}
                value={refundContainerId} onChange={setRefundChosenAccount} ar={ar} className="mt-2" />
              {payMethods && !refundContainerId && (
                <span className="block mt-1 text-[11px] font-bold text-rose-600">{ar ? `طريقة الاسترداد دي مش متاحة بعملة ${cur} في البوفيه — اختر طريقة تانية.` : `This refund method is not available in ${cur} at the buffet.`}</span>
              )}
            </div>
            <div className="flex gap-2">
              <button
                onClick={saveRefund}
                disabled={!refundForm.amount || Number(refundForm.amount) <= 0 || Number(refundForm.amount) > refundModal.max || !refundForm.reason.trim() || !refundContainerId}
                className="flex-1 py-2 rounded-lg bg-orange-600 text-white font-bold disabled:opacity-40"
              >
                {ar ? 'تسجيل الاسترداد (بانتظار اعتماد المدير)' : 'Record refund (pending manager approval)'}
              </button>
              <button onClick={() => setRefundModal(null)} className="px-4 py-2 rounded-lg border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </div>
        </PopupModal>
      )}

      {/* Kitchen ticket (KOT, P1-2) — items + room/guest + time + order
          number + status; print it for the kitchen, or start prep. */}
      {kotModal && (
        <PrintModal open onClose={() => setKotModal(null)} title={ar ? `تذكرة مطبخ — ${kotModal.orderNumber}` : `Kitchen ticket — ${kotModal.orderNumber}`} lang={lang} property={property}>
          <div className="space-y-2">
            <div className="flex justify-between"><span className="text-slate-600">{ar ? 'الطلب' : 'Order'}</span><b>{kotModal.orderNumber}</b></div>
            <div className="flex justify-between"><span className="text-slate-600">{ar ? 'العميل / الغرفة' : 'Customer / Room'}</span><b>{kotModal.label}</b></div>
            <div className="flex justify-between"><span className="text-slate-600">{ar ? 'الوقت' : 'Time'}</span><b>{new Date().toLocaleString()}</b></div>
            <div className="border-t pt-2 space-y-1">
              {kotModal.lines.map((l, i) => (
                <div key={i} className="flex justify-between"><span>{l.name} × {l.qty}</span><b>{fmtMoney(l.total, cur)}</b></div>
              ))}
            </div>
            <div className="flex justify-between border-t pt-2"><span className="text-slate-600">{ar ? 'الحالة' : 'Status'}</span><b>{ar ? 'جديد — بانتظار المطبخ' : 'New — awaiting kitchen'}</b></div>
            <div className="flex gap-2 pt-2 no-print">
              <button onClick={startKotPrep} className="flex-1 py-2 rounded-lg bg-emerald-600 text-white font-bold">{ar ? 'بدء التحضير' : 'Start preparing'}</button>
              <button onClick={() => setKotModal(null)} className="px-4 py-2 rounded-lg border font-bold">{ar ? 'إغلاق' : 'Close'}</button>
            </div>
          </div>
        </PrintModal>
      )}

      {/* Edit a posted order (P1-2) — quantities only; the server
          re-prices, re-deducts stock and replaces journal + folio. */}
      {editOrderModal && (
        <PopupModal title={`${ar ? 'تعديل الطلب' : 'Edit order'} — ${editOrderModal.order.order_number}`} onClose={() => setEditOrderModal(null)}>
          <div className="space-y-2">
            <p className="text-slate-500">{ar ? 'غيّر الكميات أو احذف سطراً (الكمية صفر). التعديل متاح قبل أي دفع على الطلب؛ زيادة الإجمالي تحتاج مديراً.' : 'Change quantities or remove a line (quantity 0). Editing is available before any payment on the order; raising the total needs a manager.'}</p>
            {editOrderModal.order.lines.map((l) => (
              <div key={l.menu_item_id} className="flex items-center justify-between gap-2">
                <span className="font-semibold">{ar ? l.name_ar : l.name_en}</span>
                <span className="flex items-center gap-1.5">
                  <button onClick={() => setEditLines({ ...editLines, [l.menu_item_id]: Math.max(0, (editLines[l.menu_item_id] || 0) - 1) })} className="w-6 h-6 rounded border">-</button>
                  <span className="w-5 text-center font-bold">{editLines[l.menu_item_id] || 0}</span>
                  <button onClick={() => setEditLines({ ...editLines, [l.menu_item_id]: (editLines[l.menu_item_id] || 0) + 1 })} className="w-6 h-6 rounded bg-amber-500 text-slate-950 font-bold">+</button>
                  <span className="w-16 text-end font-bold">{fmtMoney(l.unit_price * (editLines[l.menu_item_id] || 0), cur)}</span>
                </span>
              </div>
            ))}
            <div className="flex justify-between border-t pt-2"><span className="font-extrabold">{ar ? 'الإجمالي الجديد (تقديري)' : 'New total (estimate)'}</span><b>{fmtMoney(editOrderModal.order.lines.reduce((s, l) => s + l.unit_price * (editLines[l.menu_item_id] || 0), 0), cur)}</b></div>
            <div className="flex gap-2">
              <button onClick={saveEditOrder} className="flex-1 py-2 rounded-lg bg-emerald-600 text-white font-bold">{ar ? 'حفظ التعديل' : 'Save changes'}</button>
              <button onClick={() => setEditOrderModal(null)} className="px-4 py-2 rounded-lg border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </div>
        </PopupModal>
      )}

      {/* Kelany receipt after "confirm & print" (Sof window) */}
      {receipt && (
        <PrintModal open onClose={() => setReceipt(null)} title={receipt.title} lang={lang} property={property}>
          <div className="space-y-1.5">
            {receipt.lines.map((l, i) => (
              <div key={i} className="flex justify-between"><span className="text-slate-600">{l.label}</span><b>{l.value}</b></div>
            ))}
            <div className="border-t pt-1.5 flex justify-between"><span className="text-slate-600">{ar ? 'المستحق' : 'Amount due'}</span><b>{fmtMoney(receipt.total, cur)}</b></div>
            <div className="flex justify-between"><span className="text-slate-600">{ar ? 'المحصَّل الآن' : 'Collected now'}</span><b className="text-emerald-700">{fmtMoney(receipt.paid, cur)}</b></div>
            {receipt.change > 0 && (
              <div className="flex justify-between"><span className="text-slate-600">{ar ? 'الباقي للعميل' : 'Change to customer'}</span><b className="text-amber-700">{fmtMoney(receipt.change, cur)}</b></div>
            )}
            <div className="flex justify-between"><span className="text-slate-600">{ar ? 'المتبقي بعد الدفع' : 'Remaining after payment'}</span><b className={receipt.remainingAfter > 0 ? 'text-red-600' : 'text-emerald-700'}>{fmtMoney(receipt.remainingAfter, cur)}</b></div>
          </div>
        </PrintModal>
      )}
    </div>
  );
};
