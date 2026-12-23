import React, { useEffect, useState } from 'react';
import { X, Users, BedDouble, Calendar, CheckCircle2, AlertTriangle, Search } from 'lucide-react';
import type { Lang } from '../../types';
import { apiFetch } from '../../lib/api';
import { fmtMoney } from '../../i18n';
import { errMessage } from '../../lib/errors';
import { cairoToday, cairoDatePlus } from '../../lib/dates';

interface GuestOption {
  id: number;
  guest_code: string;
  full_name: string;
  full_name_ar: string;
  phone: string;
  id_number: string;
}

interface QuickGroupBookingModalProps {
  lang: Lang;
  currency: string;
  /** When set, the booking is added to this existing group (name hidden). */
  groupId?: number | null;
  groupName?: string;
  roomTypes: Array<{ id: number; name_ar: string; name_en: string; base_rate?: number }>;
  ratePlans: Array<{ id: number; name_ar: string; name_en: string; meal_plan: string }>;
  bookingSources: Array<{ id: number; name_ar: string; name_en: string }>;
  corporateAccounts: Array<{ id: number; name: string }>;
  onClose: () => void;
  onCreated: (groupId: number) => void;
}

/**
 * Quick Group Booking (audit P1-6): create the group AND its rooms in one
 * flow — "6 rooms, 3 nights, one rate". The server picks the first N free
 * rooms of the chosen type for the dates and creates ONE booking with one
 * stay per room under the group, leader as the primary guest. If fewer
 * rooms are free, the server refuses naming the available count.
 */
export const QuickGroupBookingModal: React.FC<QuickGroupBookingModalProps> = ({
  lang, currency, groupId, groupName, roomTypes, ratePlans, bookingSources, corporateAccounts, onClose, onCreated
}) => {
  const ar = lang === 'ar';
  const todayStr = cairoToday();
  const plus = (n: number) => cairoDatePlus(n);

  const [name, setName] = useState(groupName || '');
  const [leaderSearch, setLeaderSearch] = useState('');
  const [leaderOptions, setLeaderOptions] = useState<GuestOption[]>([]);
  const [leaderId, setLeaderId] = useState<number | null>(null);
  const [leaderLabel, setLeaderLabel] = useState('');
  const [roomTypeId, setRoomTypeId] = useState<number | ''>(roomTypes[0]?.id ?? '');
  const [roomsCount, setRoomsCount] = useState(3);
  const [checkIn, setCheckIn] = useState(todayStr);
  const [checkOut, setCheckOut] = useState(plus(2));
  const [nightlyRate, setNightlyRate] = useState('');
  const [adults, setAdults] = useState(2);
  const [ratePlanId, setRatePlanId] = useState<number | ''>('');
  const [sourceId, setSourceId] = useState<number | ''>('');
  const [corpId, setCorpId] = useState<number | ''>('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [result, setResult] = useState<{ groupId: number; groupCode: string; bookingNumber: string; rooms: string[]; approvalRequired?: boolean; rateApprovals?: Array<{ roomNumber?: string; approvalRequestNumber?: string }>; message?: string } | null>(null);

  // Standard rate of the chosen room type (from /rooms/meta, rt.*) — the
  // comparison base for the nightly-rate warning below.
  const typeBaseRate = roomTypes.find(rt => rt.id === roomTypeId)?.base_rate;
  const enteredRate = nightlyRate !== '' ? Number(nightlyRate) : null;
  const rateBelowBase = typeBaseRate != null && enteredRate != null && enteredRate < typeBaseRate;

  useEffect(() => {
    if (!leaderSearch.trim()) { setLeaderOptions([]); return; }
    const t = setTimeout(() => {
      apiFetch<{ guests: GuestOption[] }>(`/api/guests?q=${encodeURIComponent(leaderSearch.trim())}`)
        .then(d => setLeaderOptions(d.guests || []))
        .catch(() => {});
    }, 250);
    return () => clearTimeout(t);
  }, [leaderSearch]);

  const submit = async () => {
    setErr('');
    if (!groupId && !name.trim()) { setErr(ar ? 'أدخل اسم المجموعة' : 'Enter the group name'); return; }
    if (!leaderId) { setErr(ar ? 'اختر قائد المجموعة من البحث' : 'Pick the group leader from the search'); return; }
    if (!roomTypeId) { setErr(ar ? 'اختر نوع الغرفة' : 'Pick the room type'); return; }
    if (!(roomsCount >= 1 && roomsCount <= 20)) { setErr(ar ? 'عدد الغرف بين 1 و 20' : 'Rooms must be between 1 and 20'); return; }
    if (!checkIn || !checkOut || checkOut <= checkIn) { setErr(ar ? 'تواريخ غير صحيحة' : 'Invalid dates'); return; }
    setBusy(true);
    try {
      const r = await apiFetch<{ groupId: number; groupCode: string; bookingNumber: string; rooms: string[]; approvalRequired?: boolean; rateApprovals?: Array<{ roomNumber?: string; approvalRequestNumber?: string }>; message?: string }>('/api/reservations/groups/quick-booking', {
        method: 'POST',
        body: JSON.stringify({
          groupId: groupId ?? undefined,
          groupName: groupId ? undefined : name.trim(),
          corporateAccountId: corpId || undefined,
          leaderGuestId: leaderId,
          roomTypeId,
          roomsCount,
          checkInDate: checkIn,
          checkOutDate: checkOut,
          nightlyRate: nightlyRate !== '' ? Number(nightlyRate) : undefined,
          adults,
          ratePlanId: ratePlanId || undefined,
          bookingSourceId: sourceId || undefined,
          currency,
          notes
        })
      });
      setResult(r);
    } catch (e: unknown) {
      setErr(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-lg p-5 space-y-4 shadow-xl text-xs max-h-[92dvh] overflow-y-auto">
        <div className="flex items-center justify-between">
          <h3 className="font-bold text-sm">
            {groupId
              ? (ar ? `حجز جماعي سريع — ${groupName || ''}` : `Quick Group Booking — ${groupName || ''}`)
              : (ar ? 'حجز جماعي سريع — مجموعة وغرف في خطوة واحدة' : 'Quick Group Booking — group + rooms in one step')}
          </h3>
          <button onClick={onClose} className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-4 h-4" /></button>
        </div>

        {result ? (
          <div className="space-y-3">
            <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-900/30 border border-emerald-200 dark:border-emerald-800 flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              <div className="font-bold text-emerald-700 dark:text-emerald-300">
                {ar
                  ? `تم إنشاء المجموعة ${result.groupCode} والحجز ${result.bookingNumber} — الغرف: ${result.rooms.map(r => `#${r}`).join('، ')}`
                  : `Group ${result.groupCode} and booking ${result.bookingNumber} created — rooms: ${result.rooms.map(r => `#${r}`).join(', ')}`}
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={onClose} className="btn-secondary text-xs">{ar ? 'إغلاق' : 'Close'}</button>
              <button onClick={() => onCreated(result.groupId)} className="btn-primary text-xs">{ar ? 'فتح المجموعة' : 'Open Group'}</button>
            </div>
            {result.approvalRequired && (
              <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-200 space-y-1">
                <div className="font-bold">{ar ? 'طلب خفض سعر معلّق بانتظار اعتماد المدير' : 'Rate-reduction request awaiting manager approval'}</div>
                <div>{result.message || (ar ? 'تم إنشاء الحجز بالسعر الأساسي — السعر المخفّض لن يسري قبل اعتماد المدير.' : 'The booking was created at the standard rate — the reduced rate does not apply before manager approval.')}</div>
                {(result.rateApprovals || []).length > 0 && (
                  <div className="font-mono font-bold">
                    {(result.rateApprovals || []).map(a => `${a.roomNumber ? `#${a.roomNumber} ` : ''}${a.approvalRequestNumber || ''}`).filter(s => s.trim()).join(' • ')}
                  </div>
                )}
              </div>
            )}
          </div>
        ) : (
          <>
            {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 font-semibold flex items-start gap-1.5"><AlertTriangle className="w-4 h-4 shrink-0" />{err}</div>}

            {!groupId && (
              <div>
                <label className="label">{ar ? 'اسم المجموعة *' : 'Group name *'}</label>
                <input type="text" value={name} onChange={e => setName(e.target.value)} className="input" placeholder={ar ? 'مثال: وفد شركة النيل' : 'e.g. Nile Corp Delegation'} />
              </div>
            )}

            <div>
              <label className="label">{ar ? 'قائد المجموعة (النزيل الرئيسي) *' : 'Group leader (primary guest) *'}</label>
              <div className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute top-2.5 start-3" />
                <input
                  type="text"
                  value={leaderLabel || leaderSearch}
                  onChange={e => { setLeaderLabel(''); setLeaderId(null); setLeaderSearch(e.target.value); }}
                  placeholder={ar ? 'ابحث بالاسم أو الهاتف...' : 'Search by name or phone...'}
                  className="input ps-9"
                />
              </div>
              {leaderOptions.length > 0 && !leaderId && (
                <div className="mt-1 rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
                  {leaderOptions.slice(0, 5).map(g => (
                    <button key={g.id} onClick={() => { setLeaderId(g.id); setLeaderLabel(g.full_name_ar || g.full_name); setLeaderOptions([]); }}
                      className="w-full text-start px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer">
                      <span className="font-bold">{g.full_name_ar || g.full_name}</span>
                      <span className="text-slate-500"> • {g.phone || ''}</span>
                    </button>
                  ))}
                </div>
              )}
              {leaderId && <div className="text-[11px] font-bold text-emerald-600 mt-1">{ar ? `القائد: ${leaderLabel}` : `Leader: ${leaderLabel}`}</div>}
              <p className="text-[11px] text-slate-500 mt-1">{ar ? 'القائد يجب أن يكون نزيلاً مسجلاً — أنشئ النزيل من صفحة النزلاء أولاً إن لم يكن موجوداً.' : 'The leader must be a registered guest — create the guest from the Guests page first if needed.'}</p>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="label">{ar ? 'نوع الغرفة *' : 'Room type *'}</label>
                <select value={roomTypeId} onChange={e => setRoomTypeId(Number(e.target.value))} className="input">
                  {roomTypes.map(rt => <option key={rt.id} value={rt.id}>{ar ? rt.name_ar : rt.name_en}</option>)}
                </select>
              </div>
              <div>
                <label className="label">{ar ? 'عدد الغرف *' : 'Rooms *'}</label>
                <div className="flex items-center gap-2">
                  <BedDouble className="w-4 h-4 text-slate-400 shrink-0" />
                  <input type="number" min={1} max={20} value={roomsCount} onChange={e => setRoomsCount(Number(e.target.value))} className="input" />
                </div>
              </div>
              <div>
                <label className="label">{ar ? 'تاريخ الوصول' : 'Check-in'}</label>
                <input type="date" value={checkIn} onChange={e => setCheckIn(e.target.value)} className="input" />
              </div>
              <div>
                <label className="label">{ar ? 'تاريخ المغادرة' : 'Check-out'}</label>
                <input type="date" value={checkOut} onChange={e => setCheckOut(e.target.value)} className="input" />
              </div>
              <div>
                <label className="label">{ar ? `سعر الليلة (${currency}) — فارغ = سعر النوع` : `Nightly rate (${currency}) — empty = type rate`}</label>
                <input type="number" min={0} step="0.01" value={nightlyRate} onChange={e => setNightlyRate(e.target.value)} className="input" placeholder={ar ? 'اختياري' : 'Optional'} />
                {typeBaseRate != null && (
                  <p className="text-[11px] text-slate-500 mt-1">
                    {ar ? `سعر النوع الأساسي: ${fmtMoney(typeBaseRate, currency)} /ليلة` : `Type standard rate: ${fmtMoney(typeBaseRate, currency)} /night`}
                  </p>
                )}
                {rateBelowBase && (
                  <p className="text-[11px] text-amber-700 dark:text-amber-300 font-bold mt-1 px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-900/30">
                    {ar
                      ? `أقل من سعر النوع بفرق ${fmtMoney(typeBaseRate! - enteredRate!, currency)} /ليلة — سيُنشأ الحجز بالسعر الأساسي ويُرسل طلب اعتماد مستقل لكل غرفة مخفّضة.`
                      : `Below the type rate by ${fmtMoney(typeBaseRate! - enteredRate!, currency)} /night — the booking is created at the standard rate with a separate approval request per reduced room.`}
                  </p>
                )}
              </div>
              <div>
                <label className="label">{ar ? 'بالغون في الغرفة' : 'Adults per room'}</label>
                <div className="flex items-center gap-2">
                  <Users className="w-4 h-4 text-slate-400 shrink-0" />
                  <input type="number" min={1} max={6} value={adults} onChange={e => setAdults(Number(e.target.value))} className="input" />
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="label">{ar ? 'خطة الأسعار' : 'Rate plan'}</label>
                <select value={ratePlanId} onChange={e => setRatePlanId(e.target.value ? Number(e.target.value) : '')} className="input">
                  <option value="">{ar ? 'الافتراضية' : 'Default'}</option>
                  {ratePlans.map(rp => <option key={rp.id} value={rp.id}>{ar ? rp.name_ar : rp.name_en}</option>)}
                </select>
              </div>
              <div>
                <label className="label">{ar ? 'مصدر الحجز' : 'Booking source'}</label>
                <select value={sourceId} onChange={e => setSourceId(e.target.value ? Number(e.target.value) : '')} className="input">
                  <option value="">{ar ? 'بدون' : 'None'}</option>
                  {bookingSources.map(s => <option key={s.id} value={s.id}>{ar ? s.name_ar : s.name_en}</option>)}
                </select>
              </div>
            </div>

            {!groupId && (
              <div>
                <label className="label">{ar ? 'الشركة / الجهة' : 'Corporate / Agency'}</label>
                <select value={corpId} onChange={e => setCorpId(e.target.value ? Number(e.target.value) : '')} className="input">
                  <option value="">{ar ? 'بدون شركة' : 'None'}</option>
                  {corporateAccounts.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
            )}

            <div>
              <label className="label">{ar ? 'ملاحظات' : 'Notes'}</label>
              <input type="text" value={notes} onChange={e => setNotes(e.target.value)} className="input" />
            </div>

            <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60 text-slate-600 dark:text-slate-300 flex items-start gap-2">
              <Calendar className="w-4 h-4 shrink-0 mt-0.5 text-slate-400" />
              <span>
                {ar
                  ? `سيتم حجز ${roomsCount} غرفة من ${checkIn} إلى ${checkOut} (${Math.max(1, Math.round((new Date(checkOut).getTime() - new Date(checkIn).getTime()) / 86400000))} ليالٍ)${nightlyRate ? ` بسعر ${fmtMoney(Number(nightlyRate), currency)} لليلة` : ' بسعر نوع الغرفة'} — والغرف تُختار تلقائياً من المتاح.`
                  : `${roomsCount} rooms from ${checkIn} to ${checkOut} (${Math.max(1, Math.round((new Date(checkOut).getTime() - new Date(checkIn).getTime()) / 86400000))} nights)${nightlyRate ? ` at ${fmtMoney(Number(nightlyRate), currency)} per night` : ' at the room-type rate'} — rooms are picked automatically from availability.`}
              </span>
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <button onClick={onClose} className="btn-secondary text-xs">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button onClick={submit} disabled={busy} className="btn-primary text-xs">{busy ? '…' : (ar ? 'إنشاء المجموعة والحجز' : 'Create Group & Booking')}</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
