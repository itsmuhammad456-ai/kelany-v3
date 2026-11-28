import React, { useEffect, useState } from 'react';
import { UtensilsCrossed, Shirt, Compass, ShoppingCart, Search, Archive, X, Plus, Check, Clock, Receipt, RotateCcw, Trash2 } from 'lucide-react';
import type { HotelProperty, Lang } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';

// Popup modal (the house style: management screens use popups, not inline forms).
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

export const FbPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({
  lang,
  property,
  refreshSignal
}) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  // POS tax is opt-in only: the server charges it only when the hotel
  // enabled pos_tax_enabled in Settings — the UI mirrors that exactly.
  const posTaxEnabled = property?.pos_tax_enabled === 1;
  const taxRate = property?.tax_rate || 0;

  const [menu, setMenu] = useState<MenuItem[]>([]);
  const [cards, setCards] = useState<PosCard[]>([]);
  const [walkInOrders, setWalkInOrders] = useState<PosOrder[]>([]);
  const [search, setSearch] = useState('');
  const [mealFilter, setMealFilter] = useState('ALL');
  const [tab, setTab] = useState<'open' | 'archive'>('open');
  const [activeKey, setActiveKey] = useState('walkin');
  const [carts, setCarts] = useState<Record<string, Record<number, number>>>({});
  const [discounts, setDiscounts] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState('');
  const [cardModal, setCardModal] = useState<null | { kind: 'close' | 'reopen'; card: PosCard }>(null);
  const didInit = React.useRef(false);

  const load = async () => {
    const [mRes, cRes] = await Promise.all([
      apiFetch<{ items: MenuItem[] }>('/api/fb/menu'),
      apiFetch<{ cards: PosCard[]; walkInOrders: PosOrder[] }>('/api/fb/cards')
    ]);
    setMenu(mRes.items);
    setCards(cRes.cards);
    setWalkInOrders(cRes.walkInOrders);
    if (!didInit.current) {
      didInit.current = true;
      const firstOpen = cRes.cards.find((c) => c.openOrders.length > 0 || c.inHouse);
      if (firstOpen) setActiveKey(`booking:${firstOpen.bookingId}`);
    }
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const openCards = cards.filter((c) => c.openOrders.length > 0 || c.inHouse);
  const archivedCards = cards.filter((c) => c.archivedOrders.length > 0 && c.openOrders.length === 0);
  const isWalkIn = activeKey === 'walkin';
  const activeCard = !isWalkIn ? cards.find((c) => `booking:${c.bookingId}` === activeKey) : undefined;
  const cart = carts[activeKey] || {};
  const cartEntries = Object.entries(cart).filter(([, q]) => q > 0);

  const draftSubtotal = cartEntries.reduce((s, [id, q]) => {
    const it = menu.find((m) => m.id === Number(id));
    return s + (it ? it.sale_price * q : 0);
  }, 0);
  const draftDiscount = Math.min(Math.max(0, Number(discounts[activeKey] || 0) || 0), draftSubtotal);
  const draftTax = posTaxEnabled ? Math.round(((draftSubtotal - draftDiscount) * taxRate) / 100 * 100) / 100 : 0;
  const draftTotal = Math.round((draftSubtotal - draftDiscount + draftTax) * 100) / 100;

  const filteredMenu = menu.filter((it) => {
    if (mealFilter !== 'ALL' && it.meal_period !== 'ALL' && it.meal_period !== mealFilter) return false;
    if (!search.trim()) return true;
    const q = search.trim().toLowerCase();
    return it.name_ar.includes(search.trim()) || it.name_en.toLowerCase().includes(q);
  });

  const setQty = (menuId: number, qty: number) => {
    setCarts({ ...carts, [activeKey]: { ...cart, [menuId]: Math.max(0, qty) } });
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
          customerName: isWalkIn ? 'عميل خارجي' : '',
          cashBoxId: 2,
          items,
          discountAmount: draftDiscount
        })
      });
      setCarts({ ...carts, [activeKey]: {} });
      setDiscounts({ ...discounts, [activeKey]: '' });
      setMsg(
        isWalkIn
          ? `${ar ? 'تم تسجيل طلب العميل الخارجي والدفع مباشرة:' : 'Walk-in order paid:'} ${r.orderNumber} — ${fmtMoney(r.totalAmount, cur)}`
          : `${ar ? 'تم ترحيل الطلب على حساب الغرفة وخصم مكونات الوصفة من المخزن:' : 'Order posted to room folio & inventory deducted:'} ${r.orderNumber} — ${fmtMoney(r.totalAmount, cur)}`
      );
      load();
    } catch (err) {
      setMsg((err as Error).message);
    }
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

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <UtensilsCrossed className="w-5 h-5 text-amber-500" />
        <h2 className="text-lg font-extrabold">{ar ? 'البوفيه والمطعم ونقطة البيع (POS)' : 'Restaurant, Buffet & POS'}</h2>
      </div>
      {msg && <div className="p-2.5 rounded-lg bg-emerald-50 text-emerald-800 text-xs font-semibold">{msg}</div>}

      {/* Open / Archive tabs */}
      <div className="flex gap-2 text-xs font-bold">
        <button
          onClick={() => setTab('open')}
          className={`px-3 py-1.5 rounded-full border ${tab === 'open' ? 'bg-amber-500 text-slate-950 border-amber-500' : 'bg-white dark:bg-slate-900'}`}
        >
          {ar ? 'البطاقات المفتوحة' : 'Open Cards'} ({openCards.length})
        </button>
        <button
          onClick={() => setTab('archive')}
          className={`px-3 py-1.5 rounded-full border flex items-center gap-1 ${tab === 'archive' ? 'bg-amber-500 text-slate-950 border-amber-500' : 'bg-white dark:bg-slate-900'}`}
        >
          <Archive className="w-3.5 h-3.5" /> {ar ? 'الأرشيف' : 'Archive'} ({archivedCards.length + walkInOrders.length})
        </button>
      </div>

      {tab === 'open' ? (
        <>
          {/* Room cards (tabs): one per occupied room/guest */}
          <div className="flex gap-2 overflow-x-auto pb-1">
            {openCards.map((c) => (
              <button
                key={c.bookingId}
                onClick={() => setActiveKey(`booking:${c.bookingId}`)}
                className={`shrink-0 px-3 py-2 rounded-xl border text-start text-xs ${
                  activeKey === `booking:${c.bookingId}`
                    ? 'bg-amber-500 text-slate-950 border-amber-500 font-extrabold'
                    : 'bg-white dark:bg-slate-900'
                }`}
              >
                <div className="font-extrabold">
                  {ar ? 'غرفة' : 'Room'} {c.rooms.join('، ') || '—'} • {c.bookingNumber}
                </div>
                <div className="opacity-80">{c.guestNameAr}</div>
                <div className="font-bold">{ar ? 'المفتوح:' : 'Open:'} {fmtMoney(c.openTotal, cur)}</div>
              </button>
            ))}
            <button
              onClick={() => setActiveKey('walkin')}
              className={`shrink-0 px-3 py-2 rounded-xl border text-start text-xs ${
                isWalkIn ? 'bg-amber-500 text-slate-950 border-amber-500 font-extrabold' : 'bg-white dark:bg-slate-900'
              }`}
            >
              <div className="font-extrabold">{ar ? 'عميل خارجي' : 'Walk-in'}</div>
              <div className="opacity-80">{ar ? 'دفع مباشر' : 'Direct payment'}</div>
            </button>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            {/* Menu grid with search — one tap adds */}
            <div className="lg:col-span-7 space-y-2.5 h-fit">
              <div className="flex gap-2">
                <div className="relative flex-1">
                  <Search className="w-4 h-4 absolute top-1/2 -translate-y-1/2 start-2.5 text-slate-400" />
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder={ar ? 'ابحث باسم الصنف…' : 'Search menu…'}
                    className="w-full ps-8 pe-2.5 py-2 rounded-lg border bg-white dark:bg-slate-900 text-xs"
                  />
                </div>
                <select value={mealFilter} onChange={(e) => setMealFilter(e.target.value)} className="px-2 py-2 rounded-lg border bg-white dark:bg-slate-900 text-xs">
                  <option value="ALL">{ar ? 'كل الوجبات' : 'All meals'}</option>
                  {['BREAKFAST', 'LUNCH', 'DINNER', 'DRINKS'].map((m) => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {filteredMenu.map((it) => (
                  <button
                    key={it.id}
                    onClick={() => setQty(it.id, (cart[it.id] || 0) + 1)}
                    className="bg-white dark:bg-slate-900 rounded-xl border p-3 text-xs flex justify-between items-center text-start hover:border-amber-500"
                  >
                    <span>
                      <span className="font-bold block">{ar ? it.name_ar : it.name_en}</span>
                      <span className="text-[11px] text-slate-500">{it.meal_period} • {fmtMoney(it.sale_price, cur)}</span>
                    </span>
                    <span className="flex items-center gap-1.5">
                      {cart[it.id] ? <span className="w-6 h-6 rounded-full bg-amber-500 text-slate-950 font-bold flex items-center justify-center">{cart[it.id]}</span> : null}
                      <span className="w-7 h-7 rounded-lg bg-amber-500 text-slate-950 font-bold flex items-center justify-center text-base">+</span>
                    </span>
                  </button>
                ))}
                {filteredMenu.length === 0 && (
                  <div className="col-span-2 p-4 text-center text-slate-500 text-xs">{ar ? 'لا توجد أصناف مطابقة للبحث' : 'No matching menu items'}</div>
                )}
              </div>
            </div>

            {/* Selected card: guest, posted orders, draft with live totals */}
            <div className="lg:col-span-5 bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-3 text-xs h-fit">
              <div className="font-bold flex items-center gap-1.5">
                <ShoppingCart className="w-4 h-4 text-amber-500" />
                {isWalkIn
                  ? ar ? 'طلب عميل خارجي — دفع مباشر' : 'Walk-in order — direct payment'
                  : `${ar ? 'بطاقة الغرفة' : 'Room card'} ${activeCard?.rooms.join('، ') || ''} • ${activeCard?.bookingNumber || ''}`}
              </div>
              {activeCard && (
                <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800 space-y-1">
                  <div className="flex justify-between"><span>{ar ? 'النزيل' : 'Guest'}</span><b>{activeCard.guestNameAr}</b></div>
                  <div className="flex justify-between"><span>{ar ? 'إجمالي المطعم المفتوح' : 'Open F&B total'}</span><b>{fmtMoney(activeCard.openTotal, cur)}</b></div>
                  <div className="flex justify-between"><span>{ar ? 'المتبقي على حساب النزيل (فوليو)' : 'Folio balance due'}</span><b className={activeCard.folioDue > 0 ? 'text-red-600' : 'text-emerald-600'}>{fmtMoney(activeCard.folioDue, cur)}</b></div>
                  <div className="text-[11px] text-slate-500">
                    {ar
                      ? 'أغلق البطاقة فقط بعد التأكد من سداد النزيل (الدفع يُسجَّل من الحجوزات). الإغلاق ينقل البطاقة للأرشيف ولا يحذفها.'
                      : 'Close the card only after the guest has settled (payments are recorded from Reservations). Closing archives the card; nothing is deleted.'}
                  </div>
                </div>
              )}

              {/* Posted orders on this card */}
              {activeCard && activeCard.openOrders.length > 0 && (
                <div className="space-y-2">
                  <div className="font-bold">{ar ? 'طلبات البطاقة:' : 'Card orders:'}</div>
                  {activeCard.openOrders.map((o) => (
                    <div key={o.id} className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800 space-y-1">
                      <div className="flex justify-between font-bold">
                        <span>{o.order_number}</span>
                        <span>{fmtMoney(o.total_amount, cur)}</span>
                      </div>
                      {orderLines(o)}
                      <div className="text-[11px] text-slate-500 flex justify-between">
                        <span>{ar ? 'خصم' : 'Discount'}: {fmtMoney(o.discount_amount, cur)}</span>
                        {o.tax_amount > 0 && <span>{ar ? 'ضريبة' : 'Tax'}: {fmtMoney(o.tax_amount, cur)}</span>}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Draft cart with live totals */}
              <div className="pt-2 border-t space-y-1.5">
                <div className="font-bold">{ar ? 'الطلب الحالي (مسودة):' : 'Current draft:'}</div>
                {cartEntries.length === 0 && <div className="text-slate-500">{ar ? 'اضغط على صنف من القائمة لإضافته' : 'Tap a menu item to add it'}</div>}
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
                        <span className="w-16 text-end font-bold">{fmtMoney(it.sale_price * q, cur)}</span>
                      </span>
                    </div>
                  );
                })}
                <div className="flex justify-between pt-1"><span>{ar ? 'المجموع الفرعي' : 'Subtotal'}</span><b>{fmtMoney(draftSubtotal, cur)}</b></div>
                <label className="flex justify-between items-center gap-2">
                  <span>{ar ? 'خصم' : 'Discount'}</span>
                  <input
                    type="number" min="0" value={discounts[activeKey] || ''}
                    onChange={(e) => setDiscounts({ ...discounts, [activeKey]: e.target.value })}
                    className="w-24 px-2 py-1 rounded border bg-white dark:bg-slate-800 text-end"
                    placeholder="0"
                  />
                </label>
                {posTaxEnabled ? (
                  <div className="flex justify-between"><span>{ar ? `ضريبة (${taxRate}٪)` : `Tax (${taxRate}%)`}</span><b>{fmtMoney(draftTax, cur)}</b></div>
                ) : (
                  <div className="text-[11px] text-slate-500">{ar ? 'بدون ضريبة — ضريبة المطعم غير مفعّلة في الإعدادات' : 'No tax — POS tax is not enabled in Settings'}</div>
                )}
                <div className="flex justify-between text-sm"><span className="font-bold">{ar ? 'الإجمالي' : 'Total'}</span><b>{fmtMoney(draftTotal, cur)}</b></div>
                <button
                  onClick={submitOrder}
                  disabled={cartEntries.length === 0}
                  className="w-full py-2 rounded-lg bg-emerald-600 text-white font-bold disabled:opacity-40"
                >
                  {isWalkIn
                    ? ar ? 'تسجيل ودفع مباشر' : 'Post & Pay Direct'
                    : ar ? 'ترحيل الطلب على حساب الغرفة' : 'Post Order to Room Folio'}
                </button>
                {activeCard && activeCard.openOrders.length > 0 && (
                  <button
                    onClick={() => setCardModal({ kind: 'close', card: activeCard })}
                    className="w-full py-2 rounded-lg bg-slate-800 text-white font-bold flex items-center justify-center gap-1.5"
                  >
                    <Archive className="w-4 h-4" /> {ar ? 'إغلاق البطاقة ونقلها للأرشيف (بعد السداد)' : 'Close Card to Archive (after payment)'}
                  </button>
                )}
              </div>
            </div>
          </div>
        </>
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
              <div className="font-bold flex items-center gap-1.5"><Receipt className="w-4 h-4 text-amber-500" /> {ar ? 'طلبات العملاء الخارجيين (مدفوعة مباشرة)' : 'Walk-in orders (paid direct)'}</div>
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
  READY: 'جاهز للتسليم',
  DELIVERED: 'تم التسليم',
  CANCELLED: 'ملغي'
};
const LAUNDRY_NEXT: Record<string, string> = { RECEIVED: 'PROCESSING', PROCESSING: 'READY', READY: 'DELIVERED' };
const LAUNDRY_STEPS = ['RECEIVED', 'PROCESSING', 'READY', 'DELIVERED'];

type LaundryService = { id: number; name_ar: string; name_en: string; price: number };
type LaundryItem = { laundry_service_id: number; item_description: string; quantity: number; unit_price: number; line_total: number };
type LaundryOrder = {
  id: number; order_number: string; booking_id: number | null; booking_number?: string; room_number?: string;
  guest_name_ar?: string; status: string; billing_mode: string; total_amount: number;
  received_date: string; expected_delivery_date: string; created_at: string;
  processing_at: string | null; ready_at: string | null; delivered_at: string | null;
  incident_notes?: string; has_incident?: number; items: LaundryItem[];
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
  const [bookings, setBookings] = useState<Array<{ id: number; booking_number: string; full_name_ar: string }>>([]);
  const [msg, setMsg] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [newModal, setNewModal] = useState(false);
  const [newBookingId, setNewBookingId] = useState(0);
  const [newExpected, setNewExpected] = useState(() => new Date().toISOString().slice(0, 10));
  const [newRows, setNewRows] = useState<Array<{ serviceId: number; qty: string }>>([{ serviceId: 0, qty: '1' }]);
  const [stepModal, setStepModal] = useState<null | { order: LaundryOrder; next: string }>(null);
  const [cancelModal, setCancelModal] = useState<null | { order: LaundryOrder }>(null);
  const [incidentNotes, setIncidentNotes] = useState('');

  const load = async () => {
    const [s, o, b] = await Promise.all([
      apiFetch<{ services: LaundryService[] }>('/api/laundry/services'),
      apiFetch<{ orders: LaundryOrder[] }>('/api/laundry/orders'),
      apiFetch<{ bookings: typeof bookings }>('/api/reservations/bookings').catch(() => ({ bookings: [] }))
    ]);
    setServices(s.services);
    setOrders(o.orders);
    setBookings(b.bookings || []);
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
      const res = await apiFetch<{ orderNumber: string; totalAmount: number }>('/api/laundry/orders', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({
          bookingId: newBookingId || null,
          billingMode: newBookingId ? 'ROOM_CHARGE' : 'DIRECT_PAYMENT',
          expectedDeliveryDate: newExpected,
          items
        })
      });
      setNewModal(false);
      setNewRows([{ serviceId: services[0]?.id || 0, qty: '1' }]);
      setMsg(
        newBookingId
          ? `${ar ? 'تم إنشاء طلب اللاندري وإضافته على حساب النزيل (فوليو) عند الإنشاء:' : 'Laundry order created and charged to the guest folio:'} ${res.orderNumber} — ${fmtMoney(res.totalAmount, cur)}`
          : `${ar ? 'تم إنشاء طلب لاندري (دفع مباشر):' : 'Laundry order created (direct payment):'} ${res.orderNumber} — ${fmtMoney(res.totalAmount, cur)}`
      );
      load();
    } catch (err) {
      setMsg((err as Error).message);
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
      setMsg((err as Error).message);
    }
  };

  const filtered = statusFilter === 'ALL' ? orders : orders.filter((o) => o.status === statusFilter);

  // Group by booking/guest — one block per guest with its totals.
  const groups = new Map<string, { key: string; title: string; sub: string; orders: LaundryOrder[] }>();
  for (const o of filtered) {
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
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Shirt className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{ar ? 'إدارة اللاندري' : 'Laundry Operations'}</h2>
        </div>
        <button onClick={() => setNewModal(true)} className="px-3 py-2 rounded-lg bg-amber-500 text-slate-950 text-xs font-bold flex items-center gap-1">
          <Plus className="w-4 h-4" /> {ar ? 'تسجيل طلب لاندري' : 'New Laundry Order'}
        </button>
      </div>
      {msg && <div className="p-2.5 rounded-lg bg-emerald-50 text-emerald-800 text-xs font-semibold">{msg}</div>}

      <div className="flex gap-2 overflow-x-auto pb-1 text-xs font-bold">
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

      {groups.size === 0 && (
        <div className="p-4 text-center text-slate-500 text-xs bg-white dark:bg-slate-900 rounded-xl border">
          {ar ? 'لا توجد طلبات لاندري مطابقة' : 'No matching laundry orders'}
        </div>
      )}

      {[...groups.values()].map((g) => {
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
                      <span className="ms-2 font-normal text-slate-500">
                        {o.billing_mode === 'ROOM_CHARGE'
                          ? ar ? '• على حساب النزيل (أُضيف للفوليو عند الإنشاء)' : '• Room charge (posted to folio at creation)'
                          : ar ? '• دفع مباشر' : '• Direct payment'}
                      </span>
                    </div>
                    <div className="font-extrabold">{fmtMoney(o.total_amount, cur)}</div>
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

      {/* New laundry order — popup modal, multiple service rows */}
      {newModal && (
        <PopupModal title={ar ? 'تسجيل طلب لاندري جديد' : 'New Laundry Order'} onClose={() => setNewModal(false)}>
          <form onSubmit={createOrder} className="space-y-3">
            <label className="block">
              <span className="font-bold block mb-1">{ar ? 'الحجز / النزيل' : 'Booking / Guest'}</span>
              <select value={newBookingId} onChange={(e) => setNewBookingId(Number(e.target.value))} className="w-full px-2.5 py-2 rounded-lg border bg-white dark:bg-slate-800">
                <option value={0}>{ar ? 'عميل مباشر — دفع مباشر' : 'Walk-in — direct payment'}</option>
                {bookings.map((b) => <option key={b.id} value={b.id}>{b.booking_number} — {b.full_name_ar}</option>)}
              </select>
            </label>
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
                {newBookingId
                  ? ar
                    ? 'ستُضاف القيمة على حساب النزيل (الفوليو) فور إنشاء الطلب — القاعدة الحالية في النظام — وتظهر في بطاقة الحجز والتفاصيل والفاتورة.'
                    : 'The amount is charged to the guest folio at creation — the current system rule — and shows on the booking card, details and invoice.'
                  : ar ? 'دفع مباشر من العميل بدون حجز.' : 'Direct payment from the customer, no booking.'}
              </div>
            </div>
            <div className="flex gap-2">
              <button className="flex-1 py-2 rounded-lg bg-amber-500 text-slate-950 font-bold">{ar ? 'تسجيل الطلب' : 'Create Order'}</button>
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
    </div>
  );
};

// ===== TOURS & ACTIVITIES =====
export const ToursPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({
  lang,
  property,
  refreshSignal
}) => {
  const cur = property?.currency || 'EGP';
  const [tours, setTours] = useState<Array<{ id: number; name_ar: string; guide_name: string; capacity: number; adult_price: number; child_price: number }>>([]);
  const [bookings, setBookings] = useState<Array<{ id: number; tour_booking_number: string; tour_name_ar: string; tour_date: string; customer_name: string; adults: number; children: number; total_amount: number; commission_amount: number }>>([]);
  const [resBookings, setResBookings] = useState<Array<{ id: number; booking_number: string; full_name_ar: string }>>([]);

  const [tourId, setTourId] = useState<number>(1);
  const [bookingId, setBookingId] = useState<string>('');
  const [customerName, setCustomerName] = useState('');
  const [tourDate, setTourDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [adults, setAdults] = useState('2');
  const [children, setChildren] = useState('0');
  const [msg, setMsg] = useState('');

  const load = async () => {
    const [tRes, tbRes, rbRes] = await Promise.all([
      apiFetch<{ tours: typeof tours }>('/api/tours'),
      apiFetch<{ bookings: typeof bookings }>('/api/tours/bookings'),
      apiFetch<{ bookings: typeof resBookings }>('/api/reservations/bookings').catch(() => ({ bookings: [] }))
    ]);
    setTours(tRes.tours);
    if (tRes.tours[0]) setTourId(tRes.tours[0].id);
    setBookings(tbRes.bookings);
    setResBookings(rbRes.bookings || []);
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const bookTour = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
    try {
      const r = await apiFetch<{ tourBookingNumber: string; totalAmount: number }>('/api/tours/bookings', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({
          tourId,
          tourDate,
          bookingId: bookingId ? Number(bookingId) : null,
          customerName: customerName || 'Guest',
          adults: Number(adults),
          children: Number(children),
          billingMode: bookingId ? 'ROOM_CHARGE' : 'DIRECT_PAYMENT',
          cashBoxId: 2
        })
      });
      setMsg(`${lang === 'ar' ? 'تم حجز الرحلة بنجاح:' : 'Booked tour:'} ${r.tourBookingNumber}`);
      load();
    } catch (err) {
      setMsg((err as Error).message);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Compass className="w-5 h-5 text-amber-500" />
        <h2 className="text-lg font-extrabold">{lang === 'ar' ? 'الرحلات والأنشطة السياحية' : 'Tours & Excursions'}</h2>
      </div>
      {msg && <div className="p-2.5 rounded-lg bg-emerald-50 text-emerald-800 text-xs font-semibold">{msg}</div>}

      <form onSubmit={bookTour} className="bg-white dark:bg-slate-900 rounded-xl border p-3 grid grid-cols-1 sm:grid-cols-6 gap-2 text-xs">
        <select value={tourId} onChange={(e) => setTourId(Number(e.target.value))} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
          {tours.map((t) => <option key={t.id} value={t.id}>{t.name_ar} ({fmtMoney(t.adult_price, cur)})</option>)}
        </select>
        <select value={bookingId} onChange={(e) => setBookingId(e.target.value)} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
          <option value="">{lang === 'ar' ? 'دفع مباشر' : 'Direct Pay'}</option>
          {resBookings.map((b) => <option key={b.id} value={b.id}>{b.booking_number} — {b.full_name_ar}</option>)}
        </select>
        <input type="text" value={customerName} onChange={(e) => setCustomerName(e.target.value)} placeholder={lang === 'ar' ? 'اسم المشارك' : 'Participant'} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800" required />
        <input type="date" value={tourDate} onChange={(e) => setTourDate(e.target.value)} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800" required />
        <div className="flex gap-1">
          <input type="number" min="1" value={adults} onChange={(e) => setAdults(e.target.value)} className="w-1/2 px-2 py-1.5 rounded border bg-white dark:bg-slate-800" title="Adults" />
          <input type="number" min="0" value={children} onChange={(e) => setChildren(e.target.value)} className="w-1/2 px-2 py-1.5 rounded border bg-white dark:bg-slate-800" title="Children" />
        </div>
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
            {bookings.map((b) => (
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
    </div>
  );
};
