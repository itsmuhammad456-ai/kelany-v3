import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, LogIn, X } from 'lucide-react';
import type { Lang } from '../../types';
import { apiFetch } from '../../lib/api';
import { errMessage } from '../../lib/errors';

/**
 * «تسجيل وصول الآن» (batch C item 1) — opens the EXISTING check-in
 * flow for a just-created booking whose arrival is today. It posts
 * to the same endpoint as the reservations/calendar/rooming
 * check-in buttons, so every guard applies unchanged and is never
 * bypassed: tentative refusal (BOOKING_TENTATIVE), room not clean /
 * housekeeping (ROOM_NOT_CLEAN, manager force-clean override stays
 * in the existing flow), room maintenance/occupied. The blacklist
 * warning mirrors the reservations stay-action modal: shown before
 * confirming, with the reason — a warning the receptionist sees,
 * never a silent check-in.
 *
 * Multi-room: stays are checked in sequentially; a whole-suite
 * booking checks its siblings in together server-side, so ids the
 * server reports as already checked in are skipped. A failure
 * stops the sequence and shows the server's Arabic reason plus
 * which rooms already went in.
 */
export const CheckInNowModal: React.FC<{
  open: boolean;
  lang: Lang;
  bookingId: number;
  bookingNumber: string;
  guestName: string;
  stays: Array<{ stayId: number; roomNumber: string }>;
  onClose: () => void;
  onDone: () => void;
}> = ({ open, lang, bookingId, bookingNumber, guestName, stays, onClose, onDone }) => {
  const ar = lang === 'ar';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [doneRooms, setDoneRooms] = useState<string[]>([]);
  const [blacklist, setBlacklist] = useState<{ reason: string } | null>(null);
  const [armed, setArmed] = useState(false);

  // Blacklist flag from the booking detail (same source as the
  // reservations stay-action modal). Fail-open on the fetch only —
  // the server guards still decide the check-in itself.
  useEffect(() => {
    if (!open) return;
    setError('');
    setDoneRooms([]);
    setArmed(false);
    setBlacklist(null);
    apiFetch<{ booking?: { is_blacklisted?: number | boolean; blacklist_reason?: string } }>(
      `/api/reservations/bookings/${bookingId}`
    )
      .then((d) => {
        if (d.booking?.is_blacklisted) setBlacklist({ reason: d.booking.blacklist_reason || '' });
      })
      .catch(() => {});
  }, [open, bookingId]);

  if (!open) return null;

  const confirm = async () => {
    // Two-step for blacklisted guests (calendar pattern): first tap
    // arms, second tap posts. Never silent.
    if (blacklist && !armed) {
      setArmed(true);
      return;
    }
    setBusy(true);
    setError('');
    const done = new Set<number>();
    const doneLabels: string[] = [];
    try {
      for (const st of stays) {
        if (done.has(st.stayId)) continue;
        const res = await apiFetch<{ checkedInStayIds?: number[] }>(
          `/api/reservations/stays/${st.stayId}/check-in`,
          { method: 'POST', idempotent: true, body: '{}' }
        );
        (res.checkedInStayIds || [st.stayId]).forEach((id) => done.add(Number(id)));
        doneLabels.push(st.roomNumber);
        setDoneRooms([...doneLabels]);
      }
      onDone();
      onClose();
    } catch (e: unknown) {
      const msg = errMessage(e) || '';
      setError(
        doneLabels.length > 0
          ? (ar
              ? `تم تسجيل وصول غرفة ${doneLabels.join('، ')}، وتوقف الباقي: ${msg}`
              : `Room ${doneLabels.join(', ')} checked in; the rest stopped: ${msg}`)
          : msg
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-md p-5 space-y-4 text-xs">
        <div className="flex items-center justify-between">
          <h3 className="font-extrabold text-sm text-slate-900 dark:text-white flex items-center gap-2">
            <LogIn className="w-4 h-4 text-emerald-600" />
            {ar ? 'تسجيل وصول الآن' : 'Check in now'}
          </h3>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="text-slate-600 dark:text-slate-300 space-y-1">
          <div><strong className="text-slate-900 dark:text-white">{guestName}</strong> • <span className="font-mono">{bookingNumber}</span></div>
          <div>{ar ? 'الغرف:' : 'Rooms:'} <strong>{stays.map((s) => `#${s.roomNumber}`).join('، ')}</strong></div>
          <p className="text-[11px] text-slate-500">
            {ar
              ? 'نفس تسجيل الوصول المعتاد بكل تنبيهاته: لو الغرفة لسه ما اتنضفتش أو الحجز قيد الانتظار، النظام هيوقف ويقولك السبب.'
              : 'The usual check-in with all its warnings: if the room is not clean yet or the booking is tentative, the system stops and tells you why.'}
          </p>
        </div>
        {blacklist && (
          <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-900/30 border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-300 space-y-1">
            <div className="font-extrabold flex items-center gap-1.5">
              <AlertTriangle className="w-4 h-4" />
              {ar ? 'تحذير: هذا الضيف في القائمة السوداء' : 'Warning: this guest is blacklisted'}
            </div>
            <div>{ar ? 'السبب: ' : 'Reason: '}{blacklist.reason || (ar ? 'بدون سبب مسجل — راجع المدير' : 'No reason on file — check with the manager')}</div>
          </div>
        )}
        {doneRooms.length > 0 && (
          <div className="p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-900/30 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 font-bold flex items-center gap-1.5">
            <CheckCircle2 className="w-4 h-4" />
            {ar ? `تم تسجيل وصول: ${doneRooms.map((r) => `#${r}`).join('، ')}` : `Checked in: ${doneRooms.map((r) => `#${r}`).join(', ')}`}
          </div>
        )}
        {error && (
          <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 font-semibold flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" /> {error}
          </div>
        )}
        <div className="flex gap-2">
          <button
            onClick={confirm}
            disabled={busy || stays.length === 0}
            className={`flex-1 py-2.5 rounded-xl font-extrabold text-sm cursor-pointer disabled:opacity-50 ${blacklist && armed ? 'bg-red-600 hover:bg-red-700 text-white' : 'bg-emerald-600 hover:bg-emerald-700 text-white'}`}
          >
            {busy
              ? (ar ? 'جاري تسجيل الوصول...' : 'Checking in...')
              : blacklist && armed
                ? (ar ? 'تأكيد تسجيل الوصول رغم التحذير' : 'Confirm check-in despite warning')
                : blacklist
                  ? (ar ? 'تسجيل وصول — تحذير: قائمة سوداء' : 'Check-in — warning: blacklisted')
                  : (ar ? 'تأكيد تسجيل الوصول' : 'Confirm check-in')}
          </button>
          <button onClick={onClose} disabled={busy} className="px-4 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 font-bold cursor-pointer disabled:opacity-50">
            {ar ? 'إلغاء' : 'Cancel'}
          </button>
        </div>
      </div>
    </div>
  );
};
