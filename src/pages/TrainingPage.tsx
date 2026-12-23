import React, { useCallback, useEffect, useState } from 'react';
import { GraduationCap, RotateCcw, LogOut, BedDouble, Wallet, UtensilsCrossed, HandCoins, DoorOpen, DoorClosed, Sparkles } from 'lucide-react';
import { apiFetch } from '../lib/api';
import type { Lang, UserSession } from '../types';

/**
 * وضع التدريب — شاشة واحدة ببيانات وهمية معزولة.
 * المدير يفتح التدريب لأي مستخدم من هنا؛ المتدرب نفسه بيشوف الشاشة
 * دي بس (App بيقفل باقي النظام طول ما التدريب شغال) وبيتمرن على:
 * حجز، تحصيل، دخول، خروج، بوفيه، سلفة، نظافة — كلها وهمية.
 * أي مبلغ هنا لا يلمس الخزنة ولا الحسابات الحقيقية إطلاقًا.
 */

interface TRoom { id: number; number: string; typeAr: string; price: number; status: string }
interface TBooking { id: number; code: string; guestName: string; roomId: number; checkIn: string; checkOut: string; nights: number; roomTotal: number; buffetTotal: number; paid: number; status: string }
interface TEmployee { id: number; name: string; roleAr: string; salary: number; advances: number }
interface TState {
  rooms: TRoom[]; bookings: TBooking[]; employees: TEmployee[];
  menu: { id: number; nameAr: string; price: number }[];
  cashbox: { nameAr: string; balance: number };
  ledger: { id: number; labelAr: string; debit: number; credit: number }[];
  log: string[];
}
interface TUser { id: number; username: string; full_name: string; role_name_ar: string; training_status: string }

const ROOM_STATUS: Record<string, { ar: string; cls: string }> = {
  AVAILABLE: { ar: 'متاحة', cls: 'bg-emerald-100 text-emerald-800' },
  RESERVED: { ar: 'محجوزة', cls: 'bg-amber-100 text-amber-800' },
  OCCUPIED: { ar: 'مقيم فيها', cls: 'bg-rose-100 text-rose-800' },
  DIRTY: { ar: 'محتاجة نظافة', cls: 'bg-slate-200 text-slate-700' }
};
const BOOKING_STATUS: Record<string, string> = {
  CONFIRMED: 'مؤكد — لسه ما دخلش', CHECKED_IN: 'مقيم', CHECKED_OUT: 'خرج', CANCELLED: 'ملغي'
};
const fmt = (n: number) => n.toLocaleString('ar-EG');

export const TrainingPage: React.FC<{
  lang: Lang;
  user: UserSession;
  /** True when App forced this screen because training is active for me. */
  forced?: boolean;
  onExitTraining?: () => void;
  onTrainingActivated?: () => void;
}> = ({ user, forced, onExitTraining, onTrainingActivated }) => {
  const [state, setState] = useState<TState | null>(null);
  const [active, setActive] = useState<boolean>(!!forced);
  const [canManage, setCanManage] = useState(false);
  const [users, setUsers] = useState<TUser[]>([]);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [guestName, setGuestName] = useState('');
  const [roomId, setRoomId] = useState<number>(0);
  const [nights, setNights] = useState(2);
  const [payAmounts, setPayAmounts] = useState<Record<number, string>>({});
  const [buffetSel, setBuffetSel] = useState<Record<number, string>>({});
  const [advanceAmounts, setAdvanceAmounts] = useState<Record<number, string>>({});

  const load = useCallback(async () => {
    try {
      const me = await apiFetch<{ active: boolean; canManage: boolean; state: TState | null }>('/api/training/me');
      setActive(me.active); setCanManage(me.canManage); setState(me.state);
      if (me.canManage && !me.active) {
        const u = await apiFetch<{ users: TUser[] }>('/api/training/users');
        setUsers(u.users);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'حصلت مشكلة في تحميل وضع التدريب');
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const call = async (path: string, body: unknown, after?: (r: { message?: string; state?: TState }) => void) => {
    setBusy(true); setErr(''); setMsg('');
    try {
      const r = await apiFetch<{ message?: string; state?: TState }>(path, { method: 'POST', body: JSON.stringify(body) });
      if (r.message) setMsg(r.message);
      if (r.state) setState(r.state);
      after?.(r);
      if (!r.state) await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'العملية ما تمتش — حاول تاني');
    } finally { setBusy(false); }
  };

  const op = (body: unknown) => call('/api/training/op', body);
  const due = (b: TBooking) => Math.round((b.roomTotal + b.buffetTotal - b.paid) * 100) / 100;
  const roomNumber = (id: number) => state?.rooms.find((r) => r.id === id)?.number || id;

  return (
    <div className="h-full overflow-y-auto p-3 sm:p-4" dir="rtl">
      <div className="max-w-5xl mx-auto flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <GraduationCap className="w-6 h-6 text-amber-600" />
          <h1 className="text-lg font-extrabold">وضع التدريب — بيانات وهمية</h1>
          <span className="text-xs font-bold bg-amber-100 text-amber-900 px-2 py-1 rounded-full">
            كل اللي هنا وهمي ومعزول — لا يلمس الفلوس ولا الحسابات الحقيقية
          </span>
        </div>

        {msg && <div className="rounded-xl bg-emerald-50 border border-emerald-300 text-emerald-900 text-sm font-bold px-3 py-2">{msg}</div>}
        {err && <div className="rounded-xl bg-rose-50 border border-rose-300 text-rose-900 text-sm font-bold px-3 py-2">{err}</div>}

        {/* Manager panel: open training for anyone (only when I'm not training myself) */}
        {canManage && !active && (
          <section className="rounded-2xl bg-white dark:bg-slate-900 border p-3">
            <h2 className="font-extrabold text-sm mb-1">فتح التدريب لموظف جديد</h2>
            <p className="text-xs text-slate-500 mb-2">
              لما تفتح التدريب لموظف، حسابه هيتقفل على شاشة التدريب الوهمية بس لحد ما يخرج أو تقفله إنت —
              ومش هيقدر يعمل أي عملية حقيقية طول التدريب.
            </p>
            <div className="flex flex-col divide-y">
              {users.map((u) => (
                <div key={u.id} className="flex flex-wrap items-center gap-2 py-2">
                  <span className="font-bold text-sm">{u.full_name}</span>
                  <span className="text-xs text-slate-500">{u.role_name_ar}</span>
                  {u.training_status === 'ACTIVE'
                    ? <span className="text-xs font-extrabold bg-amber-100 text-amber-900 px-2 py-0.5 rounded-full">في التدريب دلوقتي</span>
                    : <span className="text-xs text-slate-400">مش في التدريب</span>}
                  <span className="flex-1" />
                  {u.training_status === 'ACTIVE' ? (
                    <>
                      <button disabled={busy} className="px-3 py-1.5 rounded-lg bg-slate-100 text-xs font-extrabold flex items-center gap-1"
                        onClick={() => { if (window.confirm(`تصفير بيانات تدريب ${u.full_name} والبدء من جديد؟`)) void call('/api/training/reset', { userId: u.id }); }}>
                        <RotateCcw className="w-3.5 h-3.5" /> تصفير تدريبه
                      </button>
                      <button disabled={busy} className="px-3 py-1.5 rounded-lg bg-rose-600 text-white text-xs font-extrabold"
                        onClick={() => void call('/api/training/exit', { userId: u.id })}>
                        قفل التدريب عنه
                      </button>
                    </>
                  ) : (
                    <button disabled={busy} className="px-3 py-1.5 rounded-lg bg-amber-500 text-white text-xs font-extrabold"
                      onClick={() => void call('/api/training/enable', { userId: u.id }, () => { if (u.id === user.id) onTrainingActivated?.(); })}>
                      {u.id === user.id ? 'افتح التدريب لنفسي' : 'افتح له التدريب'}
                    </button>
                  )}
                </div>
              ))}
            </div>
          </section>
        )}

        {!active && !canManage && (
          <div className="rounded-2xl bg-white dark:bg-slate-900 border p-4 text-sm font-bold">
            وضع التدريب مش مفعّل ليك دلوقتي — اطلب من مدير الفندق يفعّله عشان تتمرن على بيانات وهمية بأمان.
          </div>
        )}

        {active && state && (
          <>
            <div className="flex flex-wrap gap-2">
              <span className="rounded-xl bg-amber-500 text-white px-3 py-2 text-sm font-extrabold flex items-center gap-1.5">
                <Wallet className="w-4 h-4" /> {state.cashbox.nameAr}: {fmt(state.cashbox.balance)} (وهمي)
              </span>
              <span className="flex-1" />
              <button disabled={busy} className="px-3 py-2 rounded-xl bg-white border text-sm font-extrabold flex items-center gap-1.5"
                onClick={() => { if (window.confirm('تصفير بيانات التدريب كلها والبدء من جديد ببيانات وهمية نظيفة؟')) void call('/api/training/reset', {}); }}>
                <RotateCcw className="w-4 h-4" /> تصفير بيانات التدريب
              </button>
              <button disabled={busy} className="px-3 py-2 rounded-xl bg-rose-600 text-white text-sm font-extrabold flex items-center gap-1.5"
                onClick={() => void call('/api/training/exit', {}, () => onExitTraining?.())}>
                <LogOut className="w-4 h-4" /> خروج من التدريب — رجوع للنظام الحقيقي
              </button>
            </div>

            {/* Rooms */}
            <section className="rounded-2xl bg-white dark:bg-slate-900 border p-3">
              <h2 className="font-extrabold text-sm mb-2 flex items-center gap-1.5"><BedDouble className="w-4 h-4" /> غرف التدريب الوهمية</h2>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {state.rooms.map((r) => (
                  <div key={r.id} className="rounded-xl border p-2.5">
                    <div className="flex items-center justify-between">
                      <b dir="ltr">{r.number}</b>
                      <span className={`text-[11px] font-extrabold px-2 py-0.5 rounded-full ${ROOM_STATUS[r.status]?.cls || ''}`}>{ROOM_STATUS[r.status]?.ar || r.status}</span>
                    </div>
                    <div className="text-xs text-slate-500">{r.typeAr} • {fmt(r.price)} / ليلة (وهمي)</div>
                    {r.status === 'DIRTY' && (
                      <button disabled={busy} className="mt-1.5 px-2.5 py-1 rounded-lg bg-teal-600 text-white text-xs font-extrabold flex items-center gap-1"
                        onClick={() => void op({ op: 'clean', roomId: r.id })}>
                        <Sparkles className="w-3.5 h-3.5" /> اتنضفت
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </section>

            {/* New booking */}
            <section className="rounded-2xl bg-white dark:bg-slate-900 border p-3">
              <h2 className="font-extrabold text-sm mb-2">حجز تدريبي جديد</h2>
              <div className="flex flex-wrap gap-2 items-end">
                <label className="text-xs font-bold">اسم النزيل الوهمي
                  <input value={guestName} onChange={(e) => setGuestName(e.target.value)} placeholder="مثال: محمد الوهمي"
                    className="block mt-1 border rounded-lg px-2.5 py-2 text-sm w-48 bg-transparent" />
                </label>
                <label className="text-xs font-bold">الغرفة المتاحة
                  <select value={roomId} onChange={(e) => setRoomId(Number(e.target.value))}
                    className="block mt-1 border rounded-lg px-2.5 py-2 text-sm bg-transparent">
                    <option value={0}>اختر غرفة…</option>
                    {state.rooms.filter((r) => r.status === 'AVAILABLE').map((r) => (
                      <option key={r.id} value={r.id}>{r.number} — {r.typeAr} ({fmt(r.price)}/ليلة)</option>
                    ))}
                  </select>
                </label>
                <label className="text-xs font-bold">الليالي
                  <input type="number" min={1} max={30} value={nights} onChange={(e) => setNights(Number(e.target.value))}
                    className="block mt-1 border rounded-lg px-2.5 py-2 text-sm w-20 bg-transparent" />
                </label>
                <button disabled={busy} className="px-4 py-2 rounded-xl bg-[#0d2a45] text-white text-sm font-extrabold"
                  onClick={() => void op({ op: 'book', guestName, roomId, nights })}>
                  اعمل الحجز الوهمي
                </button>
              </div>
            </section>

            {/* Bookings */}
            <section className="rounded-2xl bg-white dark:bg-slate-900 border p-3">
              <h2 className="font-extrabold text-sm mb-2">حجوزات التدريب</h2>
              <div className="flex flex-col gap-2">
                {state.bookings.map((b) => (
                  <div key={b.id} className="rounded-xl border p-2.5">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <b>{b.guestName}</b>
                      <span className="text-xs text-slate-500" dir="ltr">{b.code}</span>
                      <span className="text-xs">غرفة <b dir="ltr">{roomNumber(b.roomId)}</b></span>
                      <span className="text-xs font-extrabold bg-slate-100 dark:bg-slate-800 px-2 py-0.5 rounded-full">{BOOKING_STATUS[b.status] || b.status}</span>
                      <span className="flex-1" />
                      <span className="text-xs">الإجمالي الوهمي <b>{fmt(b.roomTotal + b.buffetTotal)}</b> • اتدفع <b>{fmt(b.paid)}</b> • الباقي <b className={due(b) > 0 ? 'text-rose-600' : 'text-emerald-600'}>{fmt(due(b))}</b></span>
                    </div>
                    {b.status !== 'CHECKED_OUT' && b.status !== 'CANCELLED' && (
                      <div className="flex flex-wrap gap-2 mt-2 items-center">
                        {b.status === 'CONFIRMED' && (
                          <button disabled={busy} className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-extrabold flex items-center gap-1"
                            onClick={() => void op({ op: 'checkin', bookingId: b.id })}>
                            <DoorOpen className="w-3.5 h-3.5" /> تسجيل دخول
                          </button>
                        )}
                        {b.status === 'CHECKED_IN' && (
                          <button disabled={busy} className="px-3 py-1.5 rounded-lg bg-slate-700 text-white text-xs font-extrabold flex items-center gap-1"
                            onClick={() => void op({ op: 'checkout', bookingId: b.id })}>
                            <DoorClosed className="w-3.5 h-3.5" /> تسجيل خروج
                          </button>
                        )}
                        <span className="flex items-center gap-1">
                          <input type="number" min={0} placeholder={String(due(b))} value={payAmounts[b.id] || ''}
                            onChange={(e) => setPayAmounts((s) => ({ ...s, [b.id]: e.target.value }))}
                            className="border rounded-lg px-2 py-1.5 text-sm w-24 bg-transparent" />
                          <button disabled={busy} className="px-3 py-1.5 rounded-lg bg-amber-500 text-white text-xs font-extrabold"
                            onClick={() => void op({ op: 'pay', bookingId: b.id, amount: Number(payAmounts[b.id]) })}>
                            تحصيل وهمي
                          </button>
                        </span>
                        {b.status === 'CHECKED_IN' && (
                          <span className="flex items-center gap-1">
                            <select value={buffetSel[b.id] || ''} onChange={(e) => setBuffetSel((s) => ({ ...s, [b.id]: e.target.value }))}
                              className="border rounded-lg px-2 py-1.5 text-sm bg-transparent">
                              <option value="">صنف بوفيه…</option>
                              {state.menu.map((m) => <option key={m.id} value={m.id}>{m.nameAr} — {fmt(m.price)}</option>)}
                            </select>
                            <button disabled={busy} className="px-3 py-1.5 rounded-lg bg-orange-500 text-white text-xs font-extrabold flex items-center gap-1"
                              onClick={() => void op({ op: 'buffet', bookingId: b.id, itemId: Number(buffetSel[b.id]), qty: 1 })}>
                              <UtensilsCrossed className="w-3.5 h-3.5" /> ضيف على الحساب
                            </button>
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </section>

            {/* Employees / advances */}
            <section className="rounded-2xl bg-white dark:bg-slate-900 border p-3">
              <h2 className="font-extrabold text-sm mb-2 flex items-center gap-1.5"><HandCoins className="w-4 h-4" /> موظفو التدريب والسلف الوهمية</h2>
              <div className="flex flex-col divide-y">
                {state.employees.map((e) => (
                  <div key={e.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
                    <b>{e.name}</b>
                    <span className="text-xs text-slate-500">{e.roleAr} • مرتب وهمي {fmt(e.salary)} • سلف وهمية {fmt(e.advances)}</span>
                    <span className="flex-1" />
                    <input type="number" min={0} placeholder="المبلغ" value={advanceAmounts[e.id] || ''}
                      onChange={(ev) => setAdvanceAmounts((s) => ({ ...s, [e.id]: ev.target.value }))}
                      className="border rounded-lg px-2 py-1.5 text-sm w-24 bg-transparent" />
                    <button disabled={busy} className="px-3 py-1.5 rounded-lg bg-rose-500 text-white text-xs font-extrabold"
                      onClick={() => void op({ op: 'advance', employeeId: e.id, amount: Number(advanceAmounts[e.id]) })}>
                      صرف سلفة وهمية
                    </button>
                  </div>
                ))}
              </div>
            </section>

            {/* Fake ledger + log */}
            <section className="rounded-2xl bg-white dark:bg-slate-900 border p-3">
              <h2 className="font-extrabold text-sm mb-2">دفتر التدريب الوهمي (مش الحسابات الحقيقية)</h2>
              <div className="text-xs flex flex-col gap-1">
                {state.ledger.slice(-8).reverse().map((l) => (
                  <div key={l.id} className="flex justify-between gap-2"><span>{l.labelAr}</span><b>{fmt(l.debit)}</b></div>
                ))}
              </div>
              <h3 className="font-extrabold text-xs mt-3 mb-1">آخر اللي عملته في التدريب</h3>
              <ul className="text-xs text-slate-600 dark:text-slate-300 list-disc ps-4">
                {state.log.slice(0, 6).map((line, i) => <li key={i}>{line}</li>)}
              </ul>
            </section>
          </>
        )}
      </div>
    </div>
  );
};
