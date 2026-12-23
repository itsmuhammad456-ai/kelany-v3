import React, { useEffect, useState } from 'react';
import {
  X, LogIn, LogOut, CreditCard, Printer, XCircle, BedDouble, Calendar, Users,
  CheckCircle2, AlertTriangle, Clock
} from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../../types';
import { apiFetch } from '../../lib/api';
import { fmtMoney } from '../../i18n';
import { BOOKING_STATUS_META, STAY_STATUS_META, type BookingRow } from './BookingCard';
import { GroupPaymentModal } from './GroupPaymentModal';
import { PrintModal } from '../PrintModal';
import type { ContainerOption } from '../../lib/containers';
import { errMessage } from '../../lib/errors';

export interface GroupSummary {
  groupId: number;
  groupCode: string;
  groupName: string;
  status: string;
  derivedStatus: string;
  baseCurrency: string;
  bookings: Array<{
    bookingId: number;
    bookingNumber: string;
    guestName: string;
    currency: string;
    status: string;
    checkInDate: string;
    checkOutDate: string;
    rooms: Array<{ stayId: number; roomNumber: string; status: string; checkInDate: string; checkOutDate: string }>;
    totalAmount: number;
    netCollected: number;
    balanceDue: number;
    pendingApprovalAmount: number;
    overpayment: number;
  }>;
  counts: { bookings: number; stays: number; guests: number; confirmedStays: number; checkedInStays: number; checkedOutStays: number };
  totalsBase: { total: number; paid: number; due: number; pending: number; overpayment: number };
  fxUnconvertedCurrencies: string[];
}

interface GroupFolioModalProps {
  lang: Lang;
  currency: string;
  property: HotelProperty | null;
  groupId: number;
  user: UserSession;
  containers: ContainerOption[];
  onClose: () => void;
  onOpenBooking: (bookingId: number) => void;
  onRefresh: () => void;
}

interface BulkResult {
  stayId: number;
  bookingId: number;
  bookingNumber: string;
  roomNumber: string;
  ok: boolean;
  error?: string;
}

/**
 * The group folio (master bill): ONE balance for the whole group, the
 * rooming matrix (guest → rooms → dates → status → due), the master
 * payment history with per-booking allocations, and the group operations
 * — pay once, bulk check-in/out, cancel the group — in one calm popup.
 * Money is the server's group summary: total = sum of stays, paid =
 * APPROVED only, pending shown separately and never reducing the due.
 */
export const GroupFolioModal: React.FC<GroupFolioModalProps> = ({
  lang, currency, property, groupId, user, containers, onClose, onOpenBooking, onRefresh
}) => {
  const ar = lang === 'ar';
  const canOperate = user.permissions.includes('frontdesk.operate');
  const canPay = user.permissions.includes('payments.record');
  const canCancel = user.permissions.includes('reservations.cancel');

  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [group, setGroup] = useState<Record<string, unknown> | null>(null);
  const [summary, setSummary] = useState<GroupSummary | null>(null);
  const [groupPayments, setGroupPayments] = useState<Array<Record<string, unknown> & { allocations: Array<{ booking_number: string; payment_number: string; amount_base: number; amount_booking_currency: number; booking_currency: string }> }>>([]);
  const [payOpen, setPayOpen] = useState(false);
  const [bulkBusy, setBulkBusy] = useState<'in' | 'out' | null>(null);
  const [bulkResult, setBulkResult] = useState<{ kind: 'in' | 'out'; checkedIn?: number; checkedOut?: number; failed: number; results: BulkResult[] } | null>(null);
  const [cancelConfirm, setCancelConfirm] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelResult, setCancelResult] = useState<{ cancelled: number; skipped: number; results: BulkResult[] } | null>(null);
  const [printOpen, setPrintOpen] = useState(false);

  const load = async () => {
    setLoading(true);
    setErr('');
    try {
      const r = await apiFetch<{ group: Record<string, unknown>; bookings: BookingRow[]; summary: GroupSummary; groupPayments: typeof groupPayments }>(`/api/reservations/groups/${groupId}`);
      setGroup(r.group);
      setSummary(r.summary);
      setGroupPayments(r.groupPayments || []);
    } catch (e: unknown) {
      setErr(errMessage(e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, [groupId]);

  const bulk = async (kind: 'in' | 'out') => {
    setBulkBusy(kind);
    setBulkResult(null);
    try {
      const r = await apiFetch<{ checkedIn?: number; checkedOut?: number; failed: number; results: BulkResult[] }>(
        `/api/reservations/groups/${groupId}/${kind === 'in' ? 'check-in' : 'check-out'}`, { method: 'POST', body: '{}' }
      );
      setBulkResult({ kind, ...r });
      await load();
      onRefresh();
    } catch (e: unknown) {
      setErr(errMessage(e));
    } finally {
      setBulkBusy(null);
    }
  };

  const cancelGroup = async () => {
    setCancelBusy(true);
    try {
      const r = await apiFetch<{ cancelled: number; skipped: number; results: BulkResult[] }>(`/api/reservations/groups/${groupId}/cancel`, {
        method: 'POST', body: JSON.stringify({ reason: 'Group cancelled from folio' })
      });
      setCancelResult(r);
      setCancelConfirm(false);
      await load();
      onRefresh();
    } catch (e: unknown) {
      setErr(errMessage(e));
    } finally {
      setCancelBusy(false);
    }
  };

  const t = summary?.totalsBase;
  const base = summary?.baseCurrency || currency;

  return (
    <div className="fixed inset-0 bg-black/55 z-50 flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 w-full max-w-3xl max-h-[92dvh] flex flex-col shadow-2xl rounded-2xl border border-slate-200 dark:border-slate-700">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-3">
          <div>
            <h3 className="font-bold text-base">{summary?.groupName || (group?.group_name as string) || '...'}</h3>
            <div className="text-xs text-slate-500 font-mono mt-0.5">{summary?.groupCode}</div>
            {summary && (
              <div className="text-xs text-slate-500 mt-1">
                {summary.counts.bookings} {ar ? 'حجوزات' : 'bookings'} • {summary.counts.stays} {ar ? 'غرف' : 'rooms'} • {summary.counts.guests} {ar ? 'نزلاء' : 'guests'}
                {summary.bookings[0]?.checkInDate && ` • ${summary.bookings[0].checkInDate} → ${summary.bookings[summary.bookings.length - 1]?.checkOutDate || ''}`}
              </div>
            )}
          </div>
          <div className="flex items-center gap-2">
            {summary && (
              <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold bg-indigo-50 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300`}>
                {summary.derivedStatus}
              </span>
            )}
            <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-5 h-5" /></button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          {loading ? (
            <div className="text-center text-slate-500 py-8">{ar ? 'جاري التحميل...' : 'Loading...'}</div>
          ) : err ? (
            <div className="p-3 rounded-lg bg-rose-50 text-rose-700 font-semibold">{err}</div>
          ) : summary && t ? (
            <>
              {/* Money hero: one balance for the group */}
              <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-800 p-4">
                <div className="flex items-baseline justify-between">
                  <span className="text-slate-500 font-medium">{ar ? 'رصيد المجموعة المستحق' : 'Group balance due'}</span>
                  <span className={`text-2xl font-black ${t.due > 0.01 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                    {fmtMoney(t.due, base)}
                  </span>
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-slate-600 dark:text-slate-300">
                  <span>{ar ? 'الإجمالي' : 'Total'} <b className="text-slate-900 dark:text-white">{fmtMoney(t.total, base)}</b></span>
                  <span>{ar ? 'المدفوع (المعتمد فقط)' : 'Paid (approved only)'} <b className="text-emerald-600">{fmtMoney(t.paid, base)}</b></span>
                  {t.pending > 0 && <span className="text-amber-600 font-bold">{ar ? 'بانتظار موافقة' : 'Pending approval'} {fmtMoney(t.pending, base)}</span>}
                  {t.overpayment > 0 && <span className="text-emerald-600 font-bold">{ar ? 'مدفوع زيادة' : 'Overpaid'} {fmtMoney(t.overpayment, base)}</span>}
                </div>
                {summary.fxUnconvertedCurrencies.length > 0 && (
                  <div className="mt-2 p-2 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 font-bold">
                    {ar ? `تنبيه: لا يوجد سعر صرف لـ ${summary.fxUnconvertedCurrencies.join('، ')} — حجوزات هذه العملات غير مشمولة في الإجمالي أعلاه` : `Warning: no FX rate for ${summary.fxUnconvertedCurrencies.join(', ')} — bookings in those currencies are excluded from the totals above`}
                  </div>
                )}
                <div className="text-[11px] text-slate-500 mt-2">
                  {ar ? 'الدفعات بانتظار الاعتماد لا تقلل المتبقي أبداً — تظهر هنا فقط.' : 'Pending-approval payments never reduce the due — they only show here.'}
                </div>
              </div>

              {/* Actions: one primary per row, calm */}
              <div className="flex flex-wrap gap-2">
                {canPay && t.due > 0.01 && (
                  <button onClick={() => setPayOpen(true)} className="btn-primary text-xs flex items-center gap-1.5">
                    <CreditCard className="w-4 h-4" /> {ar ? `دفع جماعي (${fmtMoney(t.due, base)})` : `Group Payment (${fmtMoney(t.due, base)})`}
                  </button>
                )}
                {canOperate && summary.counts.confirmedStays > 0 && (
                  <button onClick={() => bulk('in')} disabled={bulkBusy !== null} className="btn-green text-xs flex items-center gap-1.5">
                    <LogIn className="w-4 h-4" /> {bulkBusy === 'in' ? '…' : (ar ? `تسجيل وصول جماعي (${summary.counts.confirmedStays})` : `Bulk Check-in (${summary.counts.confirmedStays})`)}
                  </button>
                )}
                {canOperate && summary.counts.checkedInStays > 0 && (
                  <button onClick={() => bulk('out')} disabled={bulkBusy !== null} className="bg-blue-600 hover:bg-blue-700 text-white rounded-lg px-3 py-2 text-xs font-bold flex items-center gap-1.5 cursor-pointer">
                    <LogOut className="w-4 h-4" /> {bulkBusy === 'out' ? '…' : (ar ? `تسجيل مغادرة جماعي (${summary.counts.checkedInStays})` : `Bulk Check-out (${summary.counts.checkedInStays})`)}
                  </button>
                )}
                <button onClick={() => setPrintOpen(true)} className="btn-secondary text-xs flex items-center gap-1.5">
                  <Printer className="w-4 h-4" /> {ar ? 'قائمة الغرف (طباعة)' : 'Rooming List (Print)'}
                </button>
                {canCancel && summary.derivedStatus !== 'CANCELLED' && (
                  <button onClick={() => setCancelConfirm(true)} className="text-xs font-bold text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-900/30 rounded-lg px-3 py-2 flex items-center gap-1.5 cursor-pointer">
                    <XCircle className="w-4 h-4" /> {ar ? 'إلغاء المجموعة' : 'Cancel Group'}
                  </button>
                )}
              </div>

              {cancelConfirm && (
                <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 space-y-2">
                  <div className="font-bold text-rose-700 dark:text-rose-300">
                    {ar ? 'إلغاء كل حجوزات المجموعة؟ تُحسب رسوم الإلغاء حسب السياسة لكل غرفة مؤكدة، والنزلاء المقيمون لا يُلغون — يجب تسجيل مغادرتهم أولاً.' : 'Cancel every booking in the group? The policy fee applies per confirmed room; checked-in guests are not cancelled — check them out first.'}
                  </div>
                  <div className="flex gap-2">
                    <button onClick={() => setCancelConfirm(false)} className="btn-secondary text-xs">{ar ? 'تراجع' : 'Back'}</button>
                    <button onClick={cancelGroup} disabled={cancelBusy} className="bg-rose-600 hover:bg-rose-700 text-white rounded-lg px-3 py-2 text-xs font-bold cursor-pointer">{cancelBusy ? '…' : (ar ? 'تأكيد إلغاء المجموعة' : 'Confirm Group Cancel')}</button>
                  </div>
                </div>
              )}

              {bulkResult && (
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 space-y-1.5">
                  <div className="font-bold flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                    {bulkResult.kind === 'in'
                      ? (ar ? `تسجيل وصول جماعي: ${bulkResult.checkedIn} نجحت، ${bulkResult.failed} فشلت` : `Bulk check-in: ${bulkResult.checkedIn} succeeded, ${bulkResult.failed} failed`)
                      : (ar ? `تسجيل مغادرة جماعي: ${bulkResult.checkedOut} نجحت، ${bulkResult.failed} فشلت` : `Bulk check-out: ${bulkResult.checkedOut} succeeded, ${bulkResult.failed} failed`)}
                  </div>
                  {bulkResult.results.filter(r => !r.ok).map(r => (
                    <div key={r.stayId} className="flex items-start gap-1.5 text-rose-700 dark:text-rose-300">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span>#{r.roomNumber} ({r.bookingNumber}) — {r.error}</span>
                    </div>
                  ))}
                  <button onClick={() => setBulkResult(null)} className="text-[11px] font-bold text-slate-500 hover:underline cursor-pointer">{ar ? 'إخفاء' : 'Dismiss'}</button>
                </div>
              )}

              {cancelResult && (
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700">
                  <div className="font-bold">{ar ? `تم إلغاء ${cancelResult.cancelled} غرفة، وتخطي ${cancelResult.skipped} (مقيمون أو ملغاة سابقاً)` : `${cancelResult.cancelled} rooms cancelled, ${cancelResult.skipped} skipped (in-house or already cancelled)`}</div>
                </div>
              )}

              {/* Rooming matrix */}
              <div>
                <div className="font-bold text-sm mb-2 flex items-center gap-1.5"><BedDouble className="w-4 h-4 text-slate-400" /> {ar ? 'قائمة الغرف — نزيل → غرفة → تواريخ → رصيد' : 'Rooming list — guest → room → dates → due'}</div>
                <div className="space-y-2">
                  {summary.bookings.map(b => {
                    const sm = BOOKING_STATUS_META[b.status] || BOOKING_STATUS_META.CONFIRMED;
                    return (
                      <div key={b.bookingId} className="rounded-xl border border-slate-200 dark:border-slate-800 p-3">
                        <div className="flex items-center justify-between gap-2">
                          <button onClick={() => onOpenBooking(b.bookingId)} className="font-bold hover:text-blue-600 dark:hover:text-blue-400 cursor-pointer text-start">
                            {b.guestName} <span className="font-mono font-normal text-slate-500 text-[11px]">{b.bookingNumber}</span>
                          </button>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${sm.cls}`}>{ar ? sm.ar : sm.en}</span>
                            <span className={`font-bold ${b.balanceDue > 0.01 ? 'text-rose-600' : 'text-emerald-600'}`}>{fmtMoney(b.balanceDue, b.currency)}</span>
                          </div>
                        </div>
                        <div className="mt-1.5 space-y-1">
                          {b.rooms.map(rm => {
                            const rsm = STAY_STATUS_META[rm.status] || STAY_STATUS_META.CONFIRMED;
                            return (
                              <div key={rm.stayId} className="flex items-center justify-between gap-2 text-slate-600 dark:text-slate-300">
                                <span className="flex items-center gap-1.5">
                                  <BedDouble className="w-3.5 h-3.5 text-slate-400" /> #{rm.roomNumber}
                                  <span className="flex items-center gap-1 text-[11px]"><Calendar className="w-3 h-3 text-slate-400" />{rm.checkInDate} → {rm.checkOutDate}</span>
                                </span>
                                <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${rsm.cls}`}>{ar ? rsm.ar : rsm.en}</span>
                              </div>
                            );
                          })}
                        </div>
                        <div className="mt-1.5 text-[11px] text-slate-500">
                          {ar ? 'الإجمالي' : 'Total'} {fmtMoney(b.totalAmount, b.currency)} • {ar ? 'المدفوع' : 'Paid'} {fmtMoney(b.netCollected, b.currency)}
                          {b.pendingApprovalAmount > 0 && <span className="text-amber-600 font-bold"> • {ar ? 'بانتظار موافقة' : 'Pending'} {fmtMoney(b.pendingApprovalAmount, b.currency)}</span>}
                          {b.overpayment > 0 && <span className="text-emerald-600 font-bold"> • {ar ? 'مدفوع زيادة' : 'Overpaid'} {fmtMoney(b.overpayment, b.currency)}</span>}
                        </div>
                      </div>
                    );
                  })}
                  {summary.bookings.length === 0 && (
                    <div className="text-center text-slate-500 py-6">{ar ? 'لا توجد حجوزات داخل هذه المجموعة بعد' : 'No bookings in this group yet'}</div>
                  )}
                </div>
              </div>

              {/* Master payment history */}
              {groupPayments.length > 0 && (
                <div>
                  <div className="font-bold text-sm mb-2 flex items-center gap-1.5"><CreditCard className="w-4 h-4 text-slate-400" /> {ar ? 'سجل الدفعات الجماعية' : 'Group payment history'}</div>
                  <div className="space-y-2">
                    {groupPayments.map(gp => (
                      <div key={gp.id as number} className="rounded-xl border border-slate-200 dark:border-slate-800 p-3">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-bold">{String(gp.payment_number)}</span>
                          <span className="font-bold">{fmtMoney(Number(gp.total_base), base)}</span>
                        </div>
                        <div className="text-[11px] text-slate-500 mt-0.5">
                          {String(gp.container_name_ar || '')} • {String(gp.payment_method)} • {String(gp.recorded_by_name || '')} • {String(gp.created_at)}
                        </div>
                        <div className="mt-1.5 space-y-0.5">
                          {gp.allocations.map(a => (
                            <div key={a.payment_number} className="flex justify-between text-[11px] text-slate-600 dark:text-slate-300">
                              <span>{a.booking_number} <span className="font-mono text-slate-400">{a.payment_number}</span></span>
                              <span className="font-bold">{fmtMoney(a.amount_booking_currency, a.booking_currency)}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : null}
        </div>

        <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-[11px] text-slate-500">
          <span className="flex items-center gap-1"><Clock className="w-3.5 h-3.5" />{ar ? 'الدفعات الجماعية بانتظار اعتماد المدير مثل أي دفعة — لا تقلل المتبقي قبل الاعتماد.' : 'Group payments wait for manager approval like any payment — they do not reduce the due before approval.'}</span>
          <Users className="w-4 h-4 text-slate-300" />
        </div>
      </div>

      {payOpen && summary && t && (
        <GroupPaymentModal
          lang={lang}
          currency={base}
          groupId={groupId}
          groupCode={summary.groupCode}
          groupName={summary.groupName}
          due={t.due}
          containers={containers}
          onClose={() => setPayOpen(false)}
          onPaid={() => { load(); onRefresh(); }}
        />
      )}

      {printOpen && property && summary && (
        <PrintModal
          open={true}
          lang={lang}
          property={property}
          title={ar ? `قائمة غرف المجموعة ${summary.groupCode}` : `Group Rooming List ${summary.groupCode}`}
          onClose={() => setPrintOpen(false)}
        >
          <div className="space-y-3 text-sm">
            <div><strong>{ar ? 'المجموعة:' : 'Group:'}</strong> {summary.groupName} ({summary.groupCode})</div>
            <table className="w-full text-sm border-collapse">
              <thead>
                <tr className="bg-slate-100">
                  <th className="border p-2 text-start">{ar ? 'النزيل' : 'Guest'}</th>
                  <th className="border p-2 text-start">{ar ? 'الحجز' : 'Booking'}</th>
                  <th className="border p-2 text-start">{ar ? 'الغرفة' : 'Room'}</th>
                  <th className="border p-2 text-start">{ar ? 'الوصول' : 'In'}</th>
                  <th className="border p-2 text-start">{ar ? 'المغادرة' : 'Out'}</th>
                  <th className="border p-2 text-end">{ar ? 'المتبقي' : 'Due'}</th>
                </tr>
              </thead>
              <tbody>
                {summary.bookings.flatMap(b => b.rooms.map(rm => (
                  <tr key={rm.stayId}>
                    <td className="border p-2">{b.guestName}</td>
                    <td className="border p-2 font-mono">{b.bookingNumber}</td>
                    <td className="border p-2">#{rm.roomNumber}</td>
                    <td className="border p-2">{rm.checkInDate}</td>
                    <td className="border p-2">{rm.checkOutDate}</td>
                    <td className="border p-2 text-end">{fmtMoney(b.balanceDue, b.currency)}</td>
                  </tr>
                )))}
              </tbody>
              <tfoot>
                <tr className="font-bold">
                  <td colSpan={5} className="border p-2 text-end">{ar ? 'إجمالي المتبقي (بالعملة الأساسية)' : 'Total due (base currency)'}</td>
                  <td className="border p-2 text-end text-rose-600">{fmtMoney(summary.totalsBase.due, base)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </PrintModal>
      )}
    </div>
  );
};
