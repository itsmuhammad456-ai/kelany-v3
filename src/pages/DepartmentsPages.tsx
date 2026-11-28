import React, { useEffect, useState } from 'react';
import { UtensilsCrossed, Shirt, Compass, ShoppingCart } from 'lucide-react';
import type { HotelProperty, Lang } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';

// ===== RESTAURANT & BUFFET (F&B) =====
export const FbPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({
  lang,
  property,
  refreshSignal
}) => {
  const cur = property?.currency || 'EGP';
  const [menu, setMenu] = useState<Array<{ id: number; name_ar: string; name_en: string; meal_period: string; sale_price: number; cost_price: number }>>([]);
  const [bookings, setBookings] = useState<Array<{ id: number; booking_number: string; full_name_ar: string }>>([]);
  const [orders, setOrders] = useState<Array<{ id: number; order_number: string; order_type: string; booking_number?: string; total_amount: number; total_cost: number; payment_status: string }>>([]);
  const [cart, setCart] = useState<Record<number, number>>({});
  const [orderType, setOrderType] = useState<'ROOM_CHARGE' | 'WALK_IN'>('ROOM_CHARGE');
  const [bookingId, setBookingId] = useState<number>(0);
  const [msg, setMsg] = useState('');

  const load = async () => {
    const [mRes, oRes, bRes] = await Promise.all([
      apiFetch<{ items: typeof menu }>('/api/fb/menu'),
      apiFetch<{ orders: typeof orders }>('/api/fb/orders'),
      apiFetch<{ bookings: typeof bookings }>('/api/reservations/bookings').catch(() => ({ bookings: [] }))
    ]);
    setMenu(mRes.items);
    setOrders(oRes.orders);
    const active = bRes.bookings || [];
    setBookings(active);
    if (active[0] && !bookingId) setBookingId(active[0].id);
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const submitOrder = async () => {
    const items = Object.entries(cart)
      .filter(([, q]) => q > 0)
      .map(([id, quantity]) => ({ menuItemId: Number(id), quantity }));
    if (items.length === 0) return;
    setMsg('');
    try {
      const r = await apiFetch<{ orderNumber: string; totalAmount: number }>('/api/fb/orders', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({
          orderType,
          bookingId: orderType === 'ROOM_CHARGE' ? bookingId : null,
          cashBoxId: 2,
          items
        })
      });
      setCart({});
      setMsg(`${lang === 'ar' ? 'تم تسجيل طلب البوفيه وخصم مكونات الوصفة من المخزن:' : 'Order posted & inventory deducted:'} ${r.orderNumber}`);
      load();
    } catch (err) {
      setMsg((err as Error).message);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <UtensilsCrossed className="w-5 h-5 text-amber-500" />
        <h2 className="text-lg font-extrabold">{lang === 'ar' ? 'البوفيه والمطعم ونقطة البيع (POS)' : 'Restaurant, Buffet & POS'}</h2>
      </div>
      {msg && <div className="p-2.5 rounded-lg bg-emerald-50 text-emerald-800 text-xs font-semibold">{msg}</div>}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-7 grid grid-cols-1 sm:grid-cols-2 gap-2.5 h-fit">
          {menu.map((it) => (
            <div key={it.id} className="bg-white dark:bg-slate-900 rounded-xl border p-3 text-xs flex justify-between items-center">
              <div>
                <div className="font-bold">{lang === 'ar' ? it.name_ar : it.name_en}</div>
                <div className="text-[11px] text-slate-500">{it.meal_period} • {fmtMoney(it.sale_price, cur)}</div>
              </div>
              <div className="flex items-center gap-1.5">
                <button onClick={() => setCart({ ...cart, [it.id]: Math.max(0, (cart[it.id] || 0) - 1) })} className="w-6 h-6 rounded border">-</button>
                <span className="w-5 text-center font-bold">{cart[it.id] || 0}</span>
                <button onClick={() => setCart({ ...cart, [it.id]: (cart[it.id] || 0) + 1 })} className="w-6 h-6 rounded bg-amber-500 text-slate-950 font-bold">+</button>
              </div>
            </div>
          ))}
        </div>

        <div className="lg:col-span-5 bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-3 text-xs h-fit">
          <div className="font-bold flex items-center gap-1.5"><ShoppingCart className="w-4 h-4 text-amber-500" /> {lang === 'ar' ? 'فاتورة POS' : 'POS Checkout'}</div>
          <select value={orderType} onChange={(e) => setOrderType(e.target.value as 'ROOM_CHARGE' | 'WALK_IN')} className="w-full px-2.5 py-1.5 rounded border bg-white dark:bg-slate-800">
            <option value="ROOM_CHARGE">{lang === 'ar' ? 'إضافة على حساب النزيل/الغرفة' : 'Charge to Guest Room Folio'}</option>
            <option value="WALK_IN">{lang === 'ar' ? 'دفع مباشر (عميل خارجي)' : 'Direct Cash Sale (Walk-in)'}</option>
          </select>
          {orderType === 'ROOM_CHARGE' && (
            <select value={bookingId} onChange={(e) => setBookingId(Number(e.target.value))} className="w-full px-2.5 py-1.5 rounded border bg-white dark:bg-slate-800">
              {bookings.map((b) => <option key={b.id} value={b.id}>{b.booking_number} — {b.full_name_ar}</option>)}
            </select>
          )}
          <button onClick={submitOrder} className="w-full py-2 rounded-lg bg-emerald-600 text-white font-bold">
            {lang === 'ar' ? 'ترحيل الطلب وخصم المخزون' : 'Post Order & Deduct Stock'}
          </button>

          <div className="pt-2 border-t space-y-1.5">
            <div className="font-bold">{lang === 'ar' ? 'آخر الطلبات:' : 'Recent Orders:'}</div>
            {orders.slice(0, 8).map((o) => (
              <div key={o.id} className="flex justify-between p-1.5 rounded bg-slate-50 dark:bg-slate-800">
                <span>{o.order_number} ({o.booking_number || o.order_type})</span>
                <span className="font-bold">{fmtMoney(o.total_amount, cur)}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};

// ===== LAUNDRY =====
export const LaundryPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({
  lang,
  property,
  refreshSignal
}) => {
  const cur = property?.currency || 'EGP';
  const [services, setServices] = useState<Array<{ id: number; name_ar: string; price: number }>>([]);
  const [orders, setOrders] = useState<Array<{ id: number; order_number: string; room_number?: string; booking_number?: string; status: string; total_amount: number }>>([]);
  const [bookings, setBookings] = useState<Array<{ id: number; booking_number: string; full_name_ar: string; primary_guest_id?: number }>>([]);
  const [bookingId, setBookingId] = useState<number>(0);
  const [serviceId, setServiceId] = useState<number>(1);
  const [qty, setQty] = useState('2');
  const [msg, setMsg] = useState('');

  const load = async () => {
    const [s, o, b] = await Promise.all([
      apiFetch<{ services: typeof services }>('/api/laundry/services'),
      apiFetch<{ orders: typeof orders }>('/api/laundry/orders'),
      apiFetch<{ bookings: typeof bookings }>('/api/reservations/bookings').catch(() => ({ bookings: [] }))
    ]);
    setServices(s.services);
    if (s.services[0]) setServiceId(s.services[0].id);
    setOrders(o.orders);
    setBookings(b.bookings || []);
    if (b.bookings?.[0] && !bookingId) setBookingId(b.bookings[0].id);
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const createOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await apiFetch<{ orderNumber: string }>('/api/laundry/orders', {
      method: 'POST',
      idempotent: true,
      body: JSON.stringify({
        bookingId: bookingId || null,
        billingMode: bookingId ? 'ROOM_CHARGE' : 'DIRECT_PAYMENT',
        items: [{ serviceId, quantity: Number(qty) }]
      })
    });
    setMsg(`${lang === 'ar' ? 'تم إنشاء طلب اللاندري وإضافته لحساب النزيل:' : 'Created laundry order:'} ${res.orderNumber}`);
    load();
  };

  const nextStatus = async (id: number, status: string) => {
    await apiFetch(`/api/laundry/orders/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) });
    load();
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Shirt className="w-5 h-5 text-amber-500" />
        <h2 className="text-lg font-extrabold">{lang === 'ar' ? 'إدارة اللاندري' : 'Laundry Operations'}</h2>
      </div>
      {msg && <div className="p-2.5 rounded-lg bg-emerald-50 text-emerald-800 text-xs font-semibold">{msg}</div>}

      <form onSubmit={createOrder} className="bg-white dark:bg-slate-900 rounded-xl border p-3 grid grid-cols-1 sm:grid-cols-4 gap-2 text-xs">
        <select value={bookingId} onChange={(e) => setBookingId(Number(e.target.value))} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
          {bookings.map((b) => <option key={b.id} value={b.id}>{b.booking_number} — {b.full_name_ar}</option>)}
        </select>
        <select value={serviceId} onChange={(e) => setServiceId(Number(e.target.value))} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
          {services.map((s) => <option key={s.id} value={s.id}>{s.name_ar} ({fmtMoney(s.price, cur)})</option>)}
        </select>
        <input type="number" min="1" value={qty} onChange={(e) => setQty(e.target.value)} className="px-2.5 py-1.5 rounded border bg-white dark:bg-slate-800" required />
        <button className="px-3 py-1.5 rounded bg-amber-500 text-slate-950 font-bold">{lang === 'ar' ? 'تسجيل طلب لاندري' : 'Create Order'}</button>
      </form>

      <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 dark:bg-slate-800">
            <tr>
              <th className="p-2.5 text-start">#</th>
              <th className="p-2.5 text-start">{lang === 'ar' ? 'الحجز' : 'Booking'}</th>
              <th className="p-2.5 text-end">{lang === 'ar' ? 'المبلغ' : 'Amount'}</th>
              <th className="p-2.5 text-start">{lang === 'ar' ? 'الحالة' : 'Status'}</th>
              <th className="p-2.5 text-start">{lang === 'ar' ? 'تحديث' : 'Update'}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {orders.map((o) => (
              <tr key={o.id}>
                <td className="p-2.5 font-mono font-bold">{o.order_number}</td>
                <td className="p-2.5">{o.booking_number || 'Direct'}</td>
                <td className="p-2.5 text-end font-bold">{fmtMoney(o.total_amount, cur)}</td>
                <td className="p-2.5 font-bold">{o.status}</td>
                <td className="p-2.5">
                  <select value={o.status} onChange={(e) => nextStatus(o.id, e.target.value)} className="px-2 py-1 rounded border bg-white dark:bg-slate-800">
                    {['RECEIVED', 'PROCESSING', 'READY', 'DELIVERED', 'CANCELLED'].map((st) => (
                      <option key={st} value={st}>{st}</option>
                    ))}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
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
