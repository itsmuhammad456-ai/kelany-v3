import React, { useEffect, useRef, useState } from 'react';
import { UtensilsCrossed, Search, Archive, X, Check, Clock, Receipt, RotateCcw, Plus, Pause, CreditCard, User, BedDouble, ShoppingBag, AlertTriangle, Volume2, VolumeX, LayoutGrid } from 'lucide-react';
import type { HotelProperty, Lang } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';

// ===== HOTEL BUFFET / RESTAURANT CASHIER =====
// Layout copied from the "سيوف POS" cashier screenshot Muhammad sent,
// adapted to a HOTEL (not a restaurant):
// - Top bar: big search by name/code (Ctrl+K), new order, hold, open cards.
// - Right sidebar: real menu_categories from the DB (الكل + each category),
//   plus meal-period chips. No invented categories.
// - Center: item grid cards with price and stock (الرصيد) + low-stock ⚠.
// - Left order panel: a ROOM/GUEST card (room + guest + folio due) or a
//   "عميل عام" walk-in card; order type (غرفة / صالة البوفيه / تيك أواي);
//   draft lines with +/-, subtotal, discount, cost, profit, VAT checkbox
//   (opt-in only, default off), big grand total, Hold (F9) and big green
//   Pay button (F10). Closed cards go to the archive, never deleted.
// Backend is unchanged: pos_orders, ROOM_CHARGE folio posting, journals,
// recipe deduction and /api/fb/cards are reused as-is. The server computes
// every total; the draft numbers here are only a live preview.

const PopupModal: React.FC<{ title: string; onClose: () => void; children: React.ReactNode }> = ({ title, onClose, children }) => (
  <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
    <div
      className="w-full max-w-lg bg-white dark:bg-slate-900 rounded-2xl border shadow-2xl p-4 space-y-3 text-xs max-h-[90vh] overflow-y-auto"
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
};
type PosCard = {
  bookingId: number; bookingNumber: string; guestNameAr: string; rooms: string[]; inHouse: boolean;
  orders: PosOrder[]; openOrders: PosOrder[]; archivedOrders: PosOrder[];
  openSubtotal: number; openDiscount: number; openTax: number; openTotal: number;
  archivedTotal: number; fbTotal: number; paid: number; folioDue: number; folioServicesTotal: number;
};
type MenuCategory = { id: number; name_ar: string; name_en: string; sort_order: number };
type MenuItem = {
  id: number; code: string; category_id: number | null; name_ar: string; name_en: string;
  meal_period: string; sale_price: number; cost_price: number;
  stock_available: number | null; low_stock?: boolean;
};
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
type CashBoxLite = { id: number; code: string; name_ar: string; name_en: string; box_type: string; provider?: string; kind?: string; parent_box_id?: number | null; department?: string };

const MEAL_PERIODS = ['ALL', 'BREAKFAST', 'LUNCH', 'DINNER', 'DRINKS'] as const;
const MEAL_AR: Record<string, string> = { ALL: 'كل الوجبات', BREAKFAST: 'فطار', LUNCH: 'غداء', DINNER: 'عشاء', DRINKS: 'مشروبات' };

export const FbPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({
  lang,
  property,
  refreshSignal
}) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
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
  const [tab, setTab] = useState<'cards' | 'cashier' | 'archive'>('cards');
  const [cardFilter, setCardFilter] = useState<'ALL' | 'ACTIVE' | 'PAID' | 'UNCOLLECTED'>('ALL');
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
  const [orderMode, setOrderMode] = useState<'ROOM' | 'HALL' | 'TAKEAWAY' | 'DELIVERY'>('ROOM');
  const [customerName, setCustomerName] = useState('');
  // Cash destination for direct-pay / walk-in orders (migration 011):
  // defaults to the FB sub-box (CB-FB) when it exists, else the
  // front-desk box (CB-FD), else the first cash box. Room-charge orders
  // still post to the room card's folio — this selector only picks
  // where walk-in cash actually lands.
  const [cashBoxes, setCashBoxes] = useState<CashBoxLite[]>([]);
  const [cashBoxId, setCashBoxId] = useState<number | null>(null);
  const [msg, setMsg] = useState('');
  const [cardModal, setCardModal] = useState<null | { kind: 'close' | 'reopen'; card: PosCard }>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const discountRef = useRef<HTMLInputElement>(null);
  const didInit = React.useRef(false);

  const load = async () => {
    const [mRes, cRes, bRes] = await Promise.all([
      apiFetch<{ categories: MenuCategory[]; items: MenuItem[] }>('/api/fb/menu'),
      apiFetch<{ cards: PosCard[]; walkInOrders: PosOrder[] }>('/api/fb/cards'),
      apiFetch<{ boxes: CashBoxLite[] }>('/api/cash/boxes').catch(() => ({ boxes: [] as CashBoxLite[] }))
    ]);
    setMenu(mRes.items);
    setCategories(mRes.categories);
    setCards(cRes.cards);
    setWalkInOrders(cRes.walkInOrders);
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
  const cardStatus = (c: PosCard): 'ACTIVE' | 'PAID' | 'UNCOLLECTED' =>
    c.folioDue <= 0.01 && c.fbTotal > 0 ? 'PAID' : c.inHouse ? 'ACTIVE' : 'UNCOLLECTED';
  const filteredCards = cards.filter((c) => {
    if (cardFilter === 'ALL') return true;
    return cardStatus(c) === cardFilter;
  });
  const cardsTotal = cards.reduce((s, c) => s + c.fbTotal, 0);
  const cardsUncollected = cards.reduce((s, c) => s + Math.max(c.folioDue, 0), 0);
  // Card -> Order link: open the cashier tab with this room/guest already
  // selected and its remaining balance visible before adding items.
  const openOrderFor = (card: PosCard) => {
    setActiveKey(`booking:${card.bookingId}`);
    setOrderMode('ROOM');
    setTab('cashier');
    setMsg('');
  };
  const isWalkIn = activeKey === 'walkin';
  const activeCard = !isWalkIn ? cards.find((c) => `booking:${c.bookingId}` === activeKey) : undefined;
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
    try {
      const r = await apiFetch<{ orderNumber: string; totalAmount: number }>('/api/fb/orders', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({
          orderType: isWalkIn ? 'WALK_IN' : 'ROOM_CHARGE',
          bookingId: isWalkIn ? null : activeCard!.bookingId,
          customerName: isWalkIn ? (customerName.trim() || 'عميل عام') : '',
          cashBoxId: cashBoxId ?? undefined,
          items,
          discountAmount: draftDiscount,
          applyTax: posTaxEnabled && !!taxChecked[activeKey]
        })
      });
      setCarts({ ...carts, [activeKey]: {} });
      setDiscounts({ ...discounts, [activeKey]: '' });
      setTaxChecked({ ...taxChecked, [activeKey]: false });
      beep('success');
      setMsg(
        isWalkIn
          ? `${ar ? 'تم تسجيل طلب العميل العام والدفع مباشرة:' : 'Walk-in order paid:'} ${r.orderNumber} — ${fmtMoney(r.totalAmount, cur)}`
          : `${ar ? 'تم ترحيل الطلب على حساب الغرفة وخصم مكونات الوصفة من المخزن:' : 'Order posted to room folio & inventory deducted:'} ${r.orderNumber} — ${fmtMoney(r.totalAmount, cur)}`
      );
      // Back to the Cards tab so the cashier sees the card with its new
      // total / paid / remaining right after posting.
      await load();
      setTab(isWalkIn ? 'archive' : 'cards');
    } catch (err) {
      beep('warn');
      setMsg((err as Error).message);
    }
  };

  // Hold (F9): keep the draft aside under the active card/guest and start
  // a fresh draft. Held drafts are saved in this browser (see
  // HELD_DRAFTS_KEY) so a refresh no longer loses them; nothing is posted
  // to the folio or the accounts until the cashier resumes and submits it.
  const holdDraft = () => {
    if (cartEntries.length === 0) return;
    const label = isWalkIn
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
      setMsg((err as Error).message);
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
        if (tab === 'cashier') submitOrder();
      } else if (e.key === 'F9') {
        e.preventDefault();
        if (tab === 'cashier') holdDraft();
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

  const activeLabel = isWalkIn ? (ar ? 'عميل عام' : 'Walk-in') : `${activeCard?.rooms.join('، ') || ''} • ${activeCard?.guestNameAr || ''}`;

  return (
    <div className="space-y-3">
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
          onClick={() => { setActiveKey('walkin'); setOrderMode('TAKEAWAY'); setTab('cashier'); }}
          className="px-3 py-2 rounded-lg bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 text-xs font-bold flex items-center gap-1"
        >
          <Plus className="w-4 h-4" /> {ar ? 'طلب جديد' : 'New Order'}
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

      {/* Cards / Cashier / Archive tabs */}
      <div className="flex gap-2 text-xs font-bold">
        <button
          onClick={() => setTab('cards')}
          className={`px-3 py-1.5 rounded-full border flex items-center gap-1 ${tab === 'cards' ? 'bg-amber-500 text-slate-950 border-amber-500' : 'bg-white dark:bg-slate-900'}`}
        >
          <LayoutGrid className="w-3.5 h-3.5" /> {ar ? 'الكروت' : 'Cards'} ({cards.length})
        </button>
        <button
          onClick={() => setTab('cashier')}
          className={`px-3 py-1.5 rounded-full border ${tab === 'cashier' ? 'bg-amber-500 text-slate-950 border-amber-500' : 'bg-white dark:bg-slate-900'}`}
        >
          {ar ? 'الطلب / الكاشير' : 'Order / Cashier'}
        </button>
        <button
          onClick={() => setTab('archive')}
          className={`px-3 py-1.5 rounded-full border flex items-center gap-1 ${tab === 'archive' ? 'bg-amber-500 text-slate-950 border-amber-500' : 'bg-white dark:bg-slate-900'}`}
        >
          <Archive className="w-3.5 h-3.5" /> {ar ? 'الأرشيف' : 'Archive'} ({archivedCards.length + walkInOrders.length})
        </button>
      </div>

      {tab === 'cards' ? (
        /* ===== Cards tab: one card per room/guest, like Muhammad's live
           buffet page (kelany.vercel.app/buffet) ===== */
        <div className="space-y-3">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-xs">
            <div className="bg-white dark:bg-slate-900 rounded-xl border p-3">
              <div className="text-slate-500 font-bold">{ar ? 'سجل الطلبات (بطاقات)' : 'Cards'}</div>
              <div className="text-lg font-extrabold">{cards.length}</div>
            </div>
            <div className="bg-white dark:bg-slate-900 rounded-xl border p-3">
              <div className="text-slate-500 font-bold">{ar ? 'غرف مفتوحة' : 'Open rooms'}</div>
              <div className="text-lg font-extrabold">{openCards.length}</div>
            </div>
            <div className="bg-white dark:bg-slate-900 rounded-xl border p-3">
              <div className="text-slate-500 font-bold">{ar ? 'إجمالي الظاهر (بوفيه)' : 'Shown F&B total'}</div>
              <div className="text-lg font-extrabold">{fmtMoney(cardsTotal, cur)}</div>
            </div>
            <div className="bg-white dark:bg-slate-900 rounded-xl border p-3">
              <div className="text-slate-500 font-bold">{ar ? 'غير محصل (متبقي الفوليو)' : 'Uncollected (folio due)'}</div>
              <div className="text-lg font-extrabold text-red-600">{fmtMoney(cardsUncollected, cur)}</div>
            </div>
          </div>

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
          <div className="grid md:grid-cols-2 xl:grid-cols-3 gap-3">
            {filteredCards.map((c) => {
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
                  <div className="grid grid-cols-3 gap-2 text-center">
                    <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800">
                      <div className="text-slate-500">{ar ? 'إجمالي الفاتورة' : 'Invoice total'}</div>
                      <div className="font-extrabold text-sm">{fmtMoney(c.fbTotal, cur)}</div>
                    </div>
                    <div className="p-2 rounded-lg bg-emerald-50 dark:bg-emerald-900/20">
                      <div className="text-slate-500">{ar ? 'مدفوع' : 'Paid'}</div>
                      <div className="font-extrabold text-sm text-emerald-700 dark:text-emerald-300">{fmtMoney(c.paid, cur)}</div>
                    </div>
                    <div className="p-2 rounded-lg bg-amber-50 dark:bg-amber-900/20">
                      <div className="text-slate-500">{ar ? 'المتبقي' : 'Remaining'}</div>
                      <div className="font-extrabold text-sm text-amber-700 dark:text-amber-300">{fmtMoney(c.folioDue, cur)}</div>
                    </div>
                  </div>
                  {c.openOrders.length > 0 && (
                    <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800 space-y-1">
                      <div className="font-bold">{ar ? 'ملخص الأصناف:' : 'Items summary:'}</div>
                      {c.openOrders.map((o) => (
                        <div key={o.id} className="flex justify-between">
                          <span>{o.order_number} — {o.lines.map((l) => `${ar ? l.name_ar : l.name_en} × ${l.quantity}`).join('، ')}</span>
                          <b>{fmtMoney(o.total_amount, cur)}</b>
                        </div>
                      ))}
                    </div>
                  )}
                  {c.folioDue > 0 && (
                    <div className="p-2 rounded-lg bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-200">
                      {ar
                        ? `هذه الفاتورة عليها تحصيل جزئي — المتبقي الحالي على حساب النزيل هو ${fmtMoney(c.folioDue, cur)}.`
                        : `Partially collected — remaining on the guest folio is ${fmtMoney(c.folioDue, cur)}.`}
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
        </div>
      ) : tab === 'cashier' ? (
        <div className="flex flex-col lg:flex-row gap-3 items-start">
          {/* ===== Right sidebar (first in RTL): categories ===== */}
          <aside className="w-full lg:w-48 shrink-0 bg-white dark:bg-slate-900 rounded-xl border p-2.5 space-y-1.5 text-xs order-1">
            <div className="font-extrabold px-1">{ar ? 'التصنيفات' : 'Categories'}</div>
            <button
              onClick={() => setCategoryFilter('ALL')}
              className={`w-full text-start px-3 py-2 rounded-lg font-bold ${categoryFilter === 'ALL' ? 'bg-amber-500 text-slate-950' : 'hover:bg-slate-100 dark:hover:bg-slate-800'}`}
            >
              {ar ? 'الكل' : 'All'} ({menu.length})
            </button>
            {categories.map((c) => {
              const n = menu.filter((m) => m.category_id === c.id).length;
              return (
                <button
                  key={c.id}
                  onClick={() => setCategoryFilter(c.id)}
                  className={`w-full text-start px-3 py-2 rounded-lg font-bold ${categoryFilter === c.id ? 'bg-amber-500 text-slate-950' : 'hover:bg-slate-100 dark:hover:bg-slate-800'}`}
                >
                  {ar ? c.name_ar : c.name_en} ({n})
                </button>
              );
            })}
            <div className="pt-2 border-t">
              <div className="font-extrabold px-1 pb-1">{ar ? 'الوجبة' : 'Meal'}</div>
              <div className="flex flex-wrap gap-1">
                {MEAL_PERIODS.map((m) => (
                  <button
                    key={m}
                    onClick={() => setMealFilter(m)}
                    className={`px-2 py-1 rounded-full border font-bold ${mealFilter === m ? 'bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950' : 'bg-white dark:bg-slate-900'}`}
                  >
                    {MEAL_AR[m]}
                  </button>
                ))}
              </div>
            </div>
            <div className="pt-2 border-t text-[11px] text-slate-500 leading-relaxed">
              {ar ? 'اختصارات: Ctrl+K بحث • F10 دفع • F9 تعليق • F2 خصم' : 'Shortcuts: Ctrl+K search • F10 pay • F9 hold • F2 discount'}
            </div>
          </aside>

          {/* ===== Center: item grid ===== */}
          <div className="flex-1 min-w-0 order-2">
            <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-2.5">
              {filteredMenu.map((it) => {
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
            </div>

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

          {/* ===== Left order panel: the room/guest card ===== */}
          <div className="w-full lg:w-80 shrink-0 bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-3 text-xs h-fit order-3">
            <div className="font-extrabold text-sm flex items-center gap-1.5">
              <ShoppingBag className="w-4 h-4 text-amber-500" />
              {isWalkIn ? (ar ? 'بطاقة عميل عام' : 'Walk-in Card') : `${ar ? 'بطاقة الغرفة' : 'Room Card'} ${activeCard?.rooms.join('، ') || ''}`}
            </div>
            {/* Guest picker: ONLY checked-in guests + walk-in. A guest who
                is only CONFIRMED or already CHECKED_OUT is not listed. */}
            <label className="block">
              <span className="font-bold block mb-1">{ar ? 'اختر الغرفة / النزيل' : 'Choose room / guest'}</span>
              <select
                value={activeKey}
                onChange={(e) => {
                  const v = e.target.value;
                  setActiveKey(v);
                  setOrderMode(v === 'walkin' ? 'TAKEAWAY' : 'ROOM');
                }}
                className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800"
              >
                {eligibleCards.map((c) => (
                  <option key={c.bookingId} value={`booking:${c.bookingId}`}>
                    {ar ? 'غرفة' : 'Room'} {c.rooms.join('، ')} • {c.guestNameAr} ({c.bookingNumber}) — {ar ? 'متبقي' : 'Due'} {fmtMoney(c.folioDue, cur)}
                  </option>
                ))}
                <option value="walkin">{ar ? 'عميل عام (بدون غرفة)' : 'Walk-in (no room)'}</option>
              </select>
              <span className="text-[11px] text-slate-500 block mt-1">
                {ar ? 'يظهر فقط النزلاء المسجل دخولهم — الحاجز الذي لم يدخل بعد أو الذي غادر لا يظهر.' : 'Only checked-in guests appear — a guest who has not arrived or has checked out is not listed.'}
              </span>
            </label>
            {activeCard && (
              <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800 space-y-1">
                <div className="flex justify-between"><span>{ar ? 'النزيل' : 'Guest'}</span><b>{activeCard.guestNameAr}</b></div>
                <div className="flex justify-between"><span>{ar ? 'الحجز' : 'Booking'}</span><b>{activeCard.bookingNumber}</b></div>
                <div className="flex justify-between"><span>{ar ? 'المفتوح من المطعم' : 'Open F&B total'}</span><b>{fmtMoney(activeCard.openTotal, cur)}</b></div>
                <div className="flex justify-between"><span>{ar ? 'المتبقي على حساب النزيل (فوليو)' : 'Folio balance due'}</span><b className={activeCard.folioDue > 0 ? 'text-red-600' : 'text-emerald-600'}>{fmtMoney(activeCard.folioDue, cur)}</b></div>
              </div>
            )}

            {/* Order type: in-room / buffet hall / takeaway — hotel, not restaurant */}
            <div>
              <div className="font-bold mb-1">{ar ? 'نوع الطلب' : 'Order type'}</div>
              <div className="grid grid-cols-3 gap-1">
                {isWalkIn ? (
                  <>
                    <button onClick={() => setOrderMode('TAKEAWAY')} className={`py-1.5 rounded-lg border font-bold ${orderMode === 'TAKEAWAY' ? 'bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950' : ''}`}>{ar ? 'استلام من المحل' : 'Pickup'}</button>
                    <button onClick={() => setOrderMode('DELIVERY')} className={`py-1.5 rounded-lg border font-bold ${orderMode === 'DELIVERY' ? 'bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950' : ''}`}>{ar ? 'دليفري' : 'Delivery'}</button>
                    <span className="py-1.5 text-center text-slate-400">{ar ? 'دفع مباشر' : 'Direct pay'}</span>
                  </>
                ) : (
                  <>
                    <button onClick={() => setOrderMode('ROOM')} className={`py-1.5 rounded-lg border font-bold ${orderMode === 'ROOM' ? 'bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950' : ''}`}>{ar ? 'في الغرفة' : 'In-room'}</button>
                    <button onClick={() => setOrderMode('HALL')} className={`py-1.5 rounded-lg border font-bold ${orderMode === 'HALL' ? 'bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950' : ''}`}>{ar ? 'صالة البوفيه' : 'Buffet hall'}</button>
                    <span className="py-1.5 text-center text-slate-400">{ar ? 'يُرحَّل على الفوليو' : 'Charged to folio'}</span>
                  </>
                )}
              </div>
            </div>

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

            {/* Cash destination for direct-pay (walk-in) orders — defaults
                to the FB sub-box (CB-FB), else the front-desk box. Room
                charges post to the room folio; this only picks the till
                that receives walk-in cash. */}
            {isWalkIn && cashBoxes.length > 0 && (
              <label className="block">
                <span className="font-bold block mb-1">{ar ? 'خزينة التحصيل (الدفع المباشر)' : 'Cash destination (direct pay)'}</span>
                <select
                  value={cashBoxId ?? ''}
                  onChange={(e) => setCashBoxId(Number(e.target.value))}
                  className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800"
                >
                  {cashBoxes.map((b) => (
                    <option key={b.id} value={b.id}>
                      {ar ? b.name_ar : b.name_en} ({b.code}){b.provider ? ` — ${ar ? 'محفظة' : 'Wallet'}` : ''}{b.parent_box_id ? ` — ${ar ? 'فرعية' : 'sub-box'}` : ''}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {!isWalkIn && (
              <div className="text-[11px] text-slate-500">{ar ? 'طلب الغرفة يُرحَّل على حساب النزيل (الفوليو) — السداد يُسجَّل من الحجوزات.' : 'Room orders post to the guest folio — settlement is recorded from Reservations.'}</div>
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
              <div className="flex justify-between"><span>{ar ? 'تكلفة الفاتورة' : 'Cost'}</span><b>{fmtMoney(draftCost, cur)}</b></div>
              <div className="flex justify-between"><span>{ar ? 'ربح الفاتورة' : 'Profit'}</span><b className={draftProfit >= 0 ? 'text-emerald-600' : 'text-red-600'}>{fmtMoney(draftProfit, cur)}</b></div>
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
              disabled={cartEntries.length === 0}
              className="w-full py-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-white font-extrabold text-base flex items-center justify-center gap-2 disabled:opacity-40"
            >
              <CreditCard className="w-5 h-5" />
              {isWalkIn
                ? `${ar ? 'ادفع' : 'Pay'} • ${fmtMoney(draftTotal, cur)}`
                : `${ar ? 'ترحيل على حساب الغرفة' : 'Charge to Room'} • ${fmtMoney(draftTotal, cur)}`}
            </button>
            <div className="text-center text-[11px] text-slate-500">
              {isWalkIn
                ? (ar ? 'الدفع وإصدار الفاتورة (F10) — دفع مباشر' : 'Pay & issue invoice (F10) — direct payment')
                : (ar ? 'ترحيل على الفوليو (F10) — السداد يُسجَّل من الحجوزات' : 'Post to folio (F10) — settlement is recorded from Reservations')}
            </div>

            {/* Posted orders on this card + close */}
            {activeCard && activeCard.openOrders.length > 0 && (
              <div className="pt-2 border-t space-y-2">
                <div className="font-bold">{ar ? 'طلبات البطاقة:' : 'Card orders:'}</div>
                {activeCard.openOrders.map((o) => (
                  <div key={o.id} className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800 space-y-1">
                    <div className="flex justify-between font-bold">
                      <span>{o.order_number}</span>
                      <span>{fmtMoney(o.total_amount, cur)}</span>
                    </div>
                    {orderLines(o)}
                  </div>
                ))}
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
      ) : (
        /* Archive tab: closed room cards + paid walk-in orders. Never deleted. */
        <div className="space-y-3">
          {archivedCards.length === 0 && walkInOrders.length === 0 && (
            <div className="p-4 text-center text-slate-500 text-xs bg-white dark:bg-slate-900 rounded-xl border">
              {ar ? 'لا توجد بطاقات مؤرشفة بعد — البطاقات المغلقة والطلبات المدفوعة تظهر هنا' : 'No archived cards yet — closed cards and paid orders appear here'}
            </div>
          )}
          {archivedCards.map((c) => (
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
                    <span>{fmtMoney(o.total_amount, cur)}</span>
                  </div>
                  {orderLines(o)}
                </div>
              ))}
            </div>
          ))}
          {walkInOrders.length > 0 && (
            <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 text-xs space-y-2">
              <div className="font-bold flex items-center gap-1.5"><Receipt className="w-4 h-4 text-amber-500" /> {ar ? 'طلبات العملاء العامين (مدفوعة مباشرة)' : 'Walk-in orders (paid direct)'}</div>
              {walkInOrders.slice(0, 20).map((o) => (
                <div key={o.id} className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800 space-y-1">
                  <div className="flex justify-between font-bold">
                    <span>{o.order_number} • {o.created_at}</span>
                    <span>{fmtMoney(o.total_amount, cur)}</span>
                  </div>
                  {orderLines(o)}
                </div>
              ))}
            </div>
          )}
        </div>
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
                <div className="flex justify-between"><span>{ar ? 'المتبقي على حساب النزيل (فوليو)' : 'Folio balance due'}</span><b className={cardModal.card.folioDue > 0 ? 'text-red-600' : 'text-emerald-600'}>{fmtMoney(cardModal.card.folioDue, cur)}</b></div>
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
    </div>
  );
};
