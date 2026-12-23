import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Camera, Check, CheckCircle2, Clock, Wallet, X } from 'lucide-react';
import type { Lang, UserSession } from '../../types';
import { apiFetch, apiUrl, getStoredToken } from '../../lib/api';
import { fmtMoney } from '../../i18n';
import { fetchContainers, type ContainerOption } from '../../lib/containers';
import { MethodButtons, type MethodChoice } from '../../components/payments/MethodButtons';
import { Pagination, paginate, usePagination } from '../../components/Pagination';
import { errMessage } from '../../lib/errors';

// ===== Digital envelope (ظرف رقمي) — the manager's receive screen =====
// One shift's pending operations grouped by payment method, expected
// vs actually-counted cash with the difference, the system pending
// list for matching against the paper دفتر, per-operation review
// (approve / reject via the existing Approvals decide endpoint —
// nothing rebuilt), method correction at acceptance (the photo shows
// which app it really was), and one "استلام الوردية" button that
// accepts everything at once. Bulk receive REUSES decideApprovalRequest
// per operation server-side, so SoD, levels, journals and receipt
// numbers stay intact.

export interface EnvelopeOp {
  id: number;
  shift_id: number;
  operation_type: 'PAYMENT' | 'EXPENSE';
  entity_type: string;
  entity_id: number;
  approval_request_id: number | null;
  payment_number: string;
  payment_method: string;
  container_id: number | null;
  direction: string;
  amount: number;
  currency: string;
  recorded_by: number | null;
  recorded_at: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'SKIPPED' | 'FAILED';
  decision_note: string;
  ledger_matched: number;
  matched_by: number | null;
  matched_at: string | null;
  recorded_by_name?: string;
  booking_number?: string | null;
  room_number?: string | null;
  guest_name?: string | null;
  container_name_ar?: string | null;
  container_kind?: string | null;
  gateway_reference?: string;
  proof_photo_path?: string | null;
  receipt_number?: string;
  payment_status?: string;
  payee?: string | null;
  cross_box_note?: string | null;
}

export interface EnvelopeBucket {
  key: string;
  labelAr: string;
  labelEn: string;
  currency: string;
  rate: number | null;
  in: number;
  out: number;
  net: number;
  count: number;
  pending: number;
  approved: number;
}

export interface EnvelopeData {
  shift: {
    id: number;
    shift_number: string;
    shift_name: string;
    shift_date: string;
    status: string;
    opened_by_name?: string;
    opened_at: string;
    opening_cash_counted: number;
    opening_cash_system: number;
    closed_by_name?: string;
    closed_at: string | null;
    counted_cash: number | null;
    expected_cash: number | null;
    variance: number | null;
    variance_reason: string;
    ledger_notes: string;
    ledger_unmatched_count: number;
    received_by_name?: string;
    received_at: string | null;
  };
  breakdown: { buckets: EnvelopeBucket[]; baseCurrency: string };
  operations: EnvelopeOp[];
  ledgerUnmatched: number;
  paySequenceGap: { hasGap: boolean; missing: string[] };
  fdBoxCode: string;
  mainBoxCode: string;
}

interface ReceiveResult {
  received: boolean;
  shift: { status: string };
  summary: { approved: number; rejected: number; skipped: number; failed: number; stillPending: number };
  transfers: Array<{ containerCode: string; containerNameAr: string; transferAmount: number; currency: string; crossBoxCorrection: number; fxUnconverted: boolean }>;
  ledgerUnmatchedCount: number;
}

/** A proof photo thumbnail: the file endpoint is auth-gated (Bearer
 *  token), so the image is fetched as a blob, never a bare <img src>. */
const ProofThumb: React.FC<{ path: string; ar: boolean; onOpen: (url: string) => void }> = ({ path, ar, onOpen }) => {
  const [url, setUrl] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    let objectUrl = '';
    (async () => {
      try {
        const token = getStoredToken();
        const res = await fetch(apiUrl(`/api/files/${path}`), { headers: token ? { Authorization: `Bearer ${token}` } : {} });
        if (!res.ok) throw new Error('load failed');
        objectUrl = URL.createObjectURL(await res.blob());
        if (alive) setUrl(objectUrl);
      } catch {
        if (alive) setFailed(true);
      }
    })();
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [path]);
  if (failed) {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] font-bold text-rose-600">
        <Camera className="w-3.5 h-3.5" />
        {ar ? 'تعذّر تحميل الصورة' : 'Photo failed to load'}
      </span>
    );
  }
  if (!url) return <span className="text-[10px] text-slate-400">{ar ? 'جاري تحميل الصورة...' : 'Loading photo...'}</span>;
  return (
    <button
      type="button"
      onClick={() => onOpen(url)}
      className="shrink-0 cursor-pointer"
      title={ar ? 'اضغط لعرض الصورة كاملة' : 'Tap to view the full photo'}
    >
      <img src={url} alt={ar ? 'صورة إثبات التحويل' : 'Transfer proof photo'} className="w-12 h-12 rounded-lg object-cover border border-slate-200 dark:border-slate-700" />
    </button>
  );
};

const STATUS_CHIP: Record<string, string> = {
  OPEN: 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300',
  CLOSED: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300',
  RECEIVED: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300',
  PARTIALLY_RECEIVED: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300',
  RECEIVED_WITH_SHORTAGE: 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300',
  RECEIVED_WITH_OVERAGE: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
};

const STATUS_AR: Record<string, string> = {
  OPEN: 'مفتوحة', CLOSED: 'مغلقة — بانتظار الاستلام', RECEIVED: 'مُستلَمة',
  PARTIALLY_RECEIVED: 'مُستلَمة جزئياً', RECEIVED_WITH_SHORTAGE: 'مُستلَمة بعجز', RECEIVED_WITH_OVERAGE: 'مُستلَمة بزيادة'
};

const OP_STATUS_AR: Record<string, string> = {
  PENDING: 'معلّق', APPROVED: 'معتمد', REJECTED: 'مرفوض', SKIPPED: 'مُتخطَّى', FAILED: 'فشل'
};

interface EnvelopeModalProps {
  lang: Lang;
  user: UserSession;
  shiftId: number;
  onClose: () => void;
  onDone: () => void;
  onNavigate: (route: 'frontdesk' | 'approvals') => void;
}

export const EnvelopeModal: React.FC<EnvelopeModalProps> = ({ lang, user, shiftId, onClose, onDone, onNavigate }) => {
  const ar = lang === 'ar';
  const perms = new Set(user.permissions);
  const canReceive = perms.has('shifts.receive');
  const canDecide = perms.has('approvals.decide');
  const [env, setEnv] = useState<EnvelopeData | null>(null);
  const [containers, setContainers] = useState<ContainerOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [lightbox, setLightbox] = useState('');
  const [varianceReason, setVarianceReason] = useState('');
  const [receiving, setReceiving] = useState(false);
  const [receiveResult, setReceiveResult] = useState<ReceiveResult | null>(null);
  const [rejectFor, setRejectFor] = useState<number | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [correctFor, setCorrectFor] = useState<number | null>(null);
  const [correctChoice, setCorrectChoice] = useState<MethodChoice | null>(null);
  const [correctReason, setCorrectReason] = useState('');
  const [busyOp, setBusyOp] = useState<number | null>(null);

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const [e, cs] = await Promise.all([
        apiFetch<EnvelopeData>(`/api/shifts/${shiftId}`),
        fetchContainers().catch(() => [] as ContainerOption[])
      ]);
      setEnv(e);
      setContainers(cs);
    } catch (e: unknown) {
      setError(errMessage(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shiftId]);

  const ops = env?.operations || [];
  const perPage = 8;
  const { page, setPage, totalPages } = usePagination(ops.length, perPage, shiftId);
  const pageOps = useMemo(() => paginate(ops, page, perPage), [ops, page]);

  const shift = env?.shift;
  const variance = Number(shift?.variance || 0);
  const isClosed = shift?.status === 'CLOSED';
  const isReceived = !!shift && ['RECEIVED', 'PARTIALLY_RECEIVED', 'RECEIVED_WITH_SHORTAGE', 'RECEIVED_WITH_OVERAGE'].includes(shift.status);

  const tickLedger = async (op: EnvelopeOp, matched: boolean) => {
    setBusyOp(op.id);
    try {
      await apiFetch(`/api/shifts/${shiftId}/operations/${op.id}/ledger`, { method: 'POST', body: JSON.stringify({ matched }) });
      await load();
    } catch (e: unknown) {
      setMsg(errMessage(e));
    } finally {
      setBusyOp(null);
    }
  };

  const tickAllLedger = async () => {
    const unmatched = ops.filter((o) => !o.ledger_matched);
    for (const op of unmatched) {
      try {
        await apiFetch(`/api/shifts/${shiftId}/operations/${op.id}/ledger`, { method: 'POST', body: JSON.stringify({ matched: true }) });
      } catch {
        // Keep going — the reload shows which rows are still unmatched.
      }
    }
    await load();
  };

  const decideOp = async (op: EnvelopeOp, decision: 'APPROVED' | 'REJECTED', reason: string) => {
    if (!op.approval_request_id) return;
    setBusyOp(op.id);
    try {
      await apiFetch(`/api/approvals/${op.approval_request_id}/decide`, {
        method: 'POST',
        body: JSON.stringify({ decision, reason })
      });
      setRejectFor(null);
      setRejectReason('');
      setMsg(ar ? 'تم تسجيل القرار على العملية' : 'Decision recorded for the operation');
      await load();
    } catch (e: unknown) {
      setMsg(errMessage(e));
    } finally {
      setBusyOp(null);
    }
  };

  const correctOp = async (op: EnvelopeOp) => {
    if (!correctChoice?.containerKind) return;
    const container = containers.find(
      (c) => c.kind === correctChoice.containerKind && (c.currency || '').toUpperCase() === (op.currency || '').toUpperCase()
    );
    if (!container) {
      setMsg(ar ? 'لا توجد حاوية بهذا النوع وهذه العملة' : 'No container of this kind in this currency');
      return;
    }
    if (correctReason.trim().length < 3) {
      setMsg(ar ? 'اكتب سبب التصحيح (3 أحرف على الأقل)' : 'Write the correction reason (at least 3 characters)');
      return;
    }
    setBusyOp(op.id);
    try {
      await apiFetch(`/api/shifts/operations/${op.id}/correct-method`, {
        method: 'POST',
        body: JSON.stringify({ containerId: container.id, reason: correctReason.trim() })
      });
      setCorrectFor(null);
      setCorrectChoice(null);
      setCorrectReason('');
      setMsg(ar ? 'تم تصحيح الطريقة ونُقل المبلغ إلى الحاوية الصحيحة' : 'Method corrected — the money moved to the right container');
      await load();
    } catch (e: unknown) {
      setMsg(errMessage(e));
    } finally {
      setBusyOp(null);
    }
  };

  const receive = async () => {
    if (variance !== 0 && varianceReason.trim().length < 10) {
      setMsg(ar ? 'الفرق غير صفر — اكتب سبب العجز/الزيادة (10 أحرف على الأقل) قبل الاستلام' : 'The difference is not zero — write the shortage/overage reason (at least 10 characters) first');
      return;
    }
    setReceiving(true);
    setMsg('');
    try {
      const res = await apiFetch<ReceiveResult>(`/api/shifts/${shiftId}/receive`, {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify(variance !== 0 ? { varianceReason: varianceReason.trim() } : {})
      });
      setReceiveResult(res);
      await load();
      onDone();
    } catch (e: unknown) {
      setMsg(errMessage(e));
    } finally {
      setReceiving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/55 backdrop-blur-xs z-50 flex items-center justify-center p-3 md:p-4" onClick={onClose}>
      <div
        className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-5xl max-h-[94dvh] flex flex-col shadow-2xl text-xs"
        onClick={(e) => e.stopPropagation()}
        dir={ar ? 'rtl' : 'ltr'}
      >
        {/* Header */}
        <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="p-2 rounded-xl bg-[#0d2a45] text-amber-400">
              <Wallet className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h3 className="font-bold text-sm text-slate-900 dark:text-white truncate">
                {ar ? `ظرف الوردية — ${shift?.shift_number || ''}` : `Shift Envelope — ${shift?.shift_number || ''}`}
                {shift && <span className={`ms-2 px-2 py-0.5 rounded-full text-[11px] font-bold ${STATUS_CHIP[shift.status] || ''}`}>{ar ? STATUS_AR[shift.status] || shift.status : shift.status}</span>}
              </h3>
              <p className="text-[11px] text-slate-500 truncate">
                {shift && (
                  <>
                    {ar ? (shift.shift_name === 'MORNING' ? 'صباحية' : shift.shift_name === 'EVENING' ? 'مسائية' : 'ليلية') : shift.shift_name}
                    {' • '}{shift.shift_date}
                    {shift.opened_by_name ? ` • ${ar ? 'فتحها' : 'Opened by'} ${shift.opened_by_name}` : ''}
                    {shift.closed_at ? ` • ${ar ? 'أُغلقت' : 'Closed'} ${String(shift.closed_at).slice(0, 16).replace('T', ' ')}` : ''}
                  </>
                )}
              </p>
            </div>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer shrink-0" aria-label="close">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-4 overflow-y-auto space-y-3 flex-1">
          {loading && <div className="text-slate-500 font-bold">{ar ? 'جاري تحميل الظرف...' : 'Loading envelope...'}</div>}
          {error && <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 font-semibold">{error}</div>}
          {msg && (
            <div className="p-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 font-semibold flex items-center justify-between gap-2">
              <span>{msg}</span>
              <button onClick={() => setMsg('')} className="cursor-pointer text-slate-400"><X className="w-4 h-4" /></button>
            </div>
          )}

          {env && shift && (
            <>
              {/* Expected vs counted */}
              <div className={`p-3 rounded-xl border-2 flex flex-wrap items-center gap-x-6 gap-y-2 ${variance === 0 ? 'border-emerald-300 bg-emerald-50 dark:bg-emerald-900/20' : variance < 0 ? 'border-rose-300 bg-rose-50 dark:bg-rose-900/20' : 'border-amber-300 bg-amber-50 dark:bg-amber-900/20'}`}>
                <div>
                  <div className="text-slate-500 font-bold text-[11px]">{ar ? 'المتوقع في الدرج (من النظام)' : 'Expected in drawer (system)'}</div>
                  <div className="font-black text-base">{fmtMoney(shift.expected_cash ?? 0, env.breakdown.baseCurrency)}</div>
                </div>
                <div>
                  <div className="text-slate-500 font-bold text-[11px]">{ar ? 'المعدود فعلياً' : 'Actually counted'}</div>
                  <div className="font-black text-base">{fmtMoney(shift.counted_cash ?? 0, env.breakdown.baseCurrency)}</div>
                </div>
                <div>
                  <div className="text-slate-500 font-bold text-[11px]">{ar ? 'الفرق' : 'Difference'}</div>
                  <div className={`font-black text-base ${variance === 0 ? 'text-emerald-700 dark:text-emerald-300' : variance < 0 ? 'text-rose-700 dark:text-rose-300' : 'text-amber-700 dark:text-amber-300'}`}>
                    {variance === 0 ? (ar ? 'مطابق ✓' : 'Balanced ✓') : `${variance > 0 ? '+' : ''}${fmtMoney(variance, env.breakdown.baseCurrency)}`}
                  </div>
                </div>
                <div className="text-[11px] text-slate-500 font-semibold">
                  {ar ? `نقدية الفتح: ${fmtMoney(shift.opening_cash_counted, env.breakdown.baseCurrency)} (النظام: ${fmtMoney(shift.opening_cash_system, env.breakdown.baseCurrency)})` : `Opening cash: ${fmtMoney(shift.opening_cash_counted, env.breakdown.baseCurrency)} (system: ${fmtMoney(shift.opening_cash_system, env.breakdown.baseCurrency)})`}
                  {shift.ledger_notes ? <span className="block mt-0.5">{ar ? 'ملاحظات الدفتر: ' : 'Ledger notes: '}{shift.ledger_notes}</span> : null}
                </div>
              </div>

              {/* Per-method buckets */}
              <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-2">
                {env.breakdown.buckets.map((b) => (
                  <div key={b.key} className="p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/40">
                    <div className="font-extrabold text-slate-700 dark:text-slate-200">{ar ? b.labelAr : b.labelEn}</div>
                    <div className="mt-1 space-y-0.5 text-[11px]">
                      <div className="flex justify-between"><span className="text-slate-500">{ar ? 'تحصيل' : 'In'}</span><b className="text-emerald-600">{fmtMoney(b.in, b.currency)}</b></div>
                      <div className="flex justify-between"><span className="text-slate-500">{ar ? 'مصروف' : 'Out'}</span><b className="text-rose-600">{fmtMoney(b.out, b.currency)}</b></div>
                      <div className="flex justify-between border-t border-slate-200 dark:border-slate-700 pt-0.5"><span className="text-slate-500">{ar ? 'الصافي' : 'Net'}</span><b>{fmtMoney(b.net, b.currency)}</b></div>
                      <div className="flex justify-between text-slate-400"><span>{b.count} {ar ? 'عملية' : 'ops'}</span><span>{ar ? 'معلّق' : 'Pending'} {fmtMoney(b.pending, b.currency)}</span></div>
                    </div>
                  </div>
                ))}
                {env.breakdown.buckets.length === 0 && (
                  <div className="col-span-full text-slate-500 font-semibold">{ar ? 'لا توجد عمليات في هذه الوردية بعد' : 'No operations in this shift yet'}</div>
                )}
              </div>

              {/* Gap + ledger warnings */}
              {env.paySequenceGap.hasGap && (
                <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 font-semibold flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>
                    {ar ? 'فجوة في تسلسل الإيصالات — تحقق: ' : 'Sequence gap — verify: '}
                    {env.paySequenceGap.missing.join('، ')}
                    {ar ? ' (قد يكون حذفاً، وليست بالضرورة سرقة — تحقق من الدفتر)' : ' (may be a deletion, not necessarily theft — check the ledger)'}
                  </span>
                </div>
              )}
              {env.ledgerUnmatched > 0 && (
                <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 font-semibold flex items-center justify-between gap-2">
                  <span className="flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                    {ar ? `${env.ledgerUnmatched} ${env.ledgerUnmatched === 1 ? 'عملية بلا' : 'عمليات بلا'} مطابقة دفتر — طابق الدفتر الورقي مع القائمة أدناه قبل الاستلام` : `${env.ledgerUnmatched} operation(s) without ledger match — match the paper ledger against the list below before receiving`}
                  </span>
                  {isClosed && canReceive && (
                    <button onClick={tickAllLedger} className="shrink-0 px-2.5 py-1.5 rounded-lg bg-amber-600 text-white font-bold cursor-pointer">
                      {ar ? 'تأكيد الكل ✓' : 'Confirm all ✓'}
                    </button>
                  )}
                </div>
              )}

              {/* Operations list */}
              <div>
                <div className="font-extrabold mb-1.5 flex items-center gap-2">
                  {ar ? `قائمة عمليات الوردية (${ops.length}) — طابقها مع الدفتر الورقي` : `Shift operations (${ops.length}) — match against the paper ledger`}
                  <span className="text-[11px] font-semibold text-slate-400">{ar ? 'كل عملية تُظهر من سجّلها ومتى والضيف/الغرفة والمبلغ والطريقة' : 'Every operation shows who recorded it, when, guest/room, amount, method'}</span>
                </div>
                {ops.length === 0 ? (
                  <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-500 font-semibold">{ar ? 'لا توجد عمليات بعد في هذه الوردية.' : 'No operations in this shift yet.'}</div>
                ) : (
                  <div className="space-y-2">
                    {pageOps.map((op) => {
                      const isExpense = op.operation_type === 'EXPENSE';
                      const pending = op.status === 'PENDING';
                      const correcting = correctFor === op.id;
                      const rejecting = rejectFor === op.id;
                      return (
                        <div key={op.id} className={`p-2.5 rounded-xl border ${pending ? 'border-amber-300 dark:border-amber-700 bg-amber-50/40 dark:bg-amber-900/10' : 'border-slate-200 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-800/30'}`}>
                          <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
                            <div className="min-w-[110px]">
                              <div className="font-mono font-bold">{op.payment_number}</div>
                              <div className="text-[11px] text-slate-500">{isExpense ? (ar ? 'مصروف' : 'Expense') : (ar ? 'دفعة' : 'Payment')} • {op.direction === 'OUTBOUND' ? (ar ? 'خارج' : 'Out') : (ar ? 'داخل' : 'In')}</div>
                              {op.receipt_number && <div className="text-[11px] font-bold text-emerald-600">{ar ? 'إيصال' : 'Receipt'} {op.receipt_number}</div>}
                            </div>
                            <div className="flex-1 min-w-[140px]">
                              <div className="font-bold">
                                {op.guest_name || op.payee || (op.booking_number ? `${ar ? 'حجز' : 'Booking'} ${op.booking_number}` : '—')}
                                {op.room_number ? ` • ${ar ? 'غرفة' : 'Room'} ${op.room_number}` : ''}
                              </div>
                              <div className="text-[11px] text-slate-500">
                                {op.recorded_by_name} • {String(op.recorded_at || '').slice(0, 16).replace('T', ' ')}
                              </div>
                              {op.gateway_reference && <div className="text-[11px] text-slate-500">{ar ? 'مرجع:' : 'Ref:'} <span className="font-mono font-bold">{op.gateway_reference}</span></div>}
                              {op.cross_box_note && <div className="text-[11px] text-amber-600 font-semibold">{op.cross_box_note}</div>}
                              {op.decision_note && <div className="text-[11px] text-slate-500">{ar ? 'ملاحظة القرار: ' : 'Decision note: '}{op.decision_note}</div>}
                            </div>
                            <div className="text-end shrink-0">
                              <div className="font-black text-sm">{fmtMoney(op.amount, op.currency)}</div>
                              <div className="text-[11px] text-slate-500">{op.container_name_ar || ''}</div>
                              <span className={`inline-block mt-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-bold ${pending ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300' : op.status === 'APPROVED' ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300' : op.status === 'REJECTED' ? 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'}`}>
                                {ar ? OP_STATUS_AR[op.status] || op.status : op.status}
                              </span>
                            </div>
                            {op.proof_photo_path && (
                              <ProofThumb path={op.proof_photo_path} ar={ar} onOpen={setLightbox} />
                            )}
                          </div>

                          {/* Row actions */}
                          <div className="mt-2 flex flex-wrap items-center gap-1.5">
                            <button
                              onClick={() => tickLedger(op, !op.ledger_matched)}
                              disabled={busyOp === op.id || !isClosed}
                              className={`px-2 py-1 rounded-lg border font-bold text-[11px] cursor-pointer disabled:opacity-40 ${op.ledger_matched ? 'border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300' : 'border-slate-300 dark:border-slate-600'}`}
                              title={isClosed ? (ar ? 'مطابقة مع الدفتر الورقي' : 'Match with the paper ledger') : (ar ? 'متاح بعد إغلاق الوردية' : 'Available after the shift closes')}
                            >
                              {op.ledger_matched ? '✓ دفتر' : '✓ دفتر'}
                            </button>
                            {pending && canDecide && op.approval_request_id && (
                              <>
                                <button
                                  onClick={() => void decideOp(op, 'APPROVED', 'اعتماد من ظرف الوردية')}
                                  disabled={busyOp === op.id}
                                  className="px-2 py-1 rounded-lg bg-emerald-600 text-white font-bold text-[11px] cursor-pointer disabled:opacity-40"
                                >
                                  {ar ? 'اعتماد' : 'Approve'}
                                </button>
                                <button
                                  onClick={() => { setRejectFor(rejecting ? null : op.id); setRejectReason(''); }}
                                  disabled={busyOp === op.id}
                                  className="px-2 py-1 rounded-lg bg-rose-600 text-white font-bold text-[11px] cursor-pointer disabled:opacity-40"
                                >
                                  {ar ? 'رفض' : 'Reject'}
                                </button>
                              </>
                            )}
                            {pending && !isExpense && canReceive && (
                              <button
                                onClick={() => { setCorrectFor(correcting ? null : op.id); setCorrectChoice(null); setCorrectReason(''); }}
                                disabled={busyOp === op.id}
                                className="px-2 py-1 rounded-lg border border-violet-400 text-violet-700 dark:text-violet-300 font-bold text-[11px] cursor-pointer disabled:opacity-40"
                              >
                                {ar ? 'تصحيح الطريقة' : 'Correct method'}
                              </button>
                            )}
                            {pending && !canDecide && (
                              <button
                                onClick={() => onNavigate('approvals')}
                                className="px-2 py-1 rounded-lg border font-bold text-[11px] cursor-pointer"
                              >
                                {ar ? 'مراجعة في مركز الموافقات' : 'Review in Approval Center'}
                              </button>
                            )}
                          </div>

                          {rejecting && (
                            <div className="mt-2 flex gap-1.5">
                              <input
                                type="text"
                                value={rejectReason}
                                onChange={(e) => setRejectReason(e.target.value)}
                                placeholder={ar ? 'سبب الرفض (إجباري)...' : 'Rejection reason (required)...'}
                                className="flex-1 px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs"
                              />
                              <button
                                onClick={() => rejectReason.trim().length >= 3 && void decideOp(op, 'REJECTED', rejectReason.trim())}
                                disabled={busyOp === op.id || rejectReason.trim().length < 3}
                                className="px-3 py-1.5 rounded-lg bg-rose-600 text-white font-bold text-[11px] cursor-pointer disabled:opacity-40"
                              >
                                {ar ? 'تأكيد الرفض' : 'Confirm rejection'}
                              </button>
                            </div>
                          )}

                          {correcting && (
                            <div className="mt-2 p-2.5 rounded-xl bg-violet-50 dark:bg-violet-900/20 border border-violet-200 dark:border-violet-800 space-y-2">
                              <div className="font-bold text-violet-800 dark:text-violet-200">
                                {ar ? 'تصحيح الطريقة — الصورة تُظهر التطبيق الحقيقي، اضغط التطبيق الصحيح:' : 'Correct the method — the photo shows the real app, tap the right one:'}
                              </div>
                              <div className="flex flex-wrap items-start gap-2">
                                {op.proof_photo_path && <ProofThumb path={op.proof_photo_path} ar={ar} onOpen={setLightbox} />}
                                <div className="flex-1 min-w-[220px]">
                                  <MethodButtons
                                    value={correctChoice}
                                    onPick={setCorrectChoice}
                                    ar={ar}
                                    options={['INSTAPAY', 'VODAFONE', 'FAWRY', 'BANK_TRANSFER']}
                                  />
                                  <div className="mt-1.5 text-[11px] text-slate-500 font-semibold">
                                    {ar ? `المسجَّل الآن: ${op.container_name_ar || ''} (${op.payment_method}) — التصحيح ينقل المبلغ إلى حاوية التطبيق الصحيح بنفس العملة والمبلغ، دون تغيير المبلغ أو المرجع.` : `Currently recorded: ${op.container_name_ar || ''} (${op.payment_method}) — correction moves the money to the right app container, same currency and amount, without changing the amount or reference.`}
                                  </div>
                                </div>
                              </div>
                              <div className="flex gap-1.5">
                                <input
                                  type="text"
                                  value={correctReason}
                                  onChange={(e) => setCorrectReason(e.target.value)}
                                  placeholder={ar ? 'سبب التصحيح... مثال: الصورة إنستا باي مش فودافون' : 'Correction reason...'}
                                  className="flex-1 px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs"
                                />
                                <button
                                  onClick={() => void correctOp(op)}
                                  disabled={busyOp === op.id || !correctChoice || correctReason.trim().length < 3}
                                  className="px-3 py-1.5 rounded-lg bg-violet-600 text-white font-bold text-[11px] cursor-pointer disabled:opacity-40"
                                >
                                  {ar ? 'حفظ التصحيح' : 'Save correction'}
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
                {ops.length > perPage && (
                  <div className="mt-2">
                    <Pagination page={page} totalPages={totalPages} onPage={setPage} total={ops.length} perPage={perPage} lang={lang} />
                  </div>
                )}
              </div>

              {/* Receive result */}
              {receiveResult && (
                <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-800 font-semibold space-y-1">
                  <div className="font-bold text-emerald-700 dark:text-emerald-300 flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4" />
                    {ar ? `تم استلام الوردية — الحالة: ${STATUS_AR[receiveResult.shift.status] || receiveResult.shift.status}` : `Shift received — status: ${receiveResult.shift.status}`}
                  </div>
                  <div className="text-[11px]">
                    {ar ? `اعتُمد: ${receiveResult.summary.approved} • مرفوض: ${receiveResult.summary.rejected} • مُتخطَّى: ${receiveResult.summary.skipped} • فشل: ${receiveResult.summary.failed} • ما زال معلّقاً: ${receiveResult.summary.stillPending}` : `Approved: ${receiveResult.summary.approved} • Rejected: ${receiveResult.summary.rejected} • Skipped: ${receiveResult.summary.skipped} • Failed: ${receiveResult.summary.failed} • Still pending: ${receiveResult.summary.stillPending}`}
                  </div>
                  {receiveResult.transfers.map((t) => (
                    <div key={t.containerCode} className="text-[11px]">
                      {ar ? `نُقل ${fmtMoney(t.transferAmount, t.currency)} من درج الاستقبال إلى الخزينة الرئيسية (${t.containerNameAr})` : `Moved ${fmtMoney(t.transferAmount, t.currency)} from the front-desk drawer to the main treasury (${t.containerNameAr})`}
                      {t.crossBoxCorrection > 0 ? (ar ? ` — تصحيح حصة مصروف: ${fmtMoney(t.crossBoxCorrection, t.currency)}` : ` — expense portion correction: ${fmtMoney(t.crossBoxCorrection, t.currency)}`) : ''}
                      {t.fxUnconverted ? (ar ? ' — بلا قيد محاسبي (لا يوجد سعر صرف مخزّن)' : ' — moved without a journal (no stored FX rate)') : ''}
                    </div>
                  ))}
                  {receiveResult.ledgerUnmatchedCount > 0 && (
                    <div className="text-[11px] text-amber-700 dark:text-amber-300">
                      {ar ? `تنبيه: ${receiveResult.ledgerUnmatchedCount} عملية استُلمت بلا مطابقة دفتر — مسجَّلة في سجل التدقيق.` : `Warning: ${receiveResult.ledgerUnmatchedCount} operation(s) received without ledger match — recorded in the audit log.`}
                    </div>
                  )}
                </div>
              )}

              {/* Checked-out-with-balance link (the fraud net for
                  unrecorded payments: the booking still shows due). */}
              <button
                onClick={() => onNavigate('frontdesk')}
                className="w-full text-start p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 hover:border-amber-400 font-semibold text-[11px] cursor-pointer"
              >
                {ar ? 'نزلاء غادروا وباقٍ عليهم رصيد؟ — راجع لوحة الاستثناءات في الاستقبال (دفعة غير مسجلة تترك الحجز مديناً)' : 'Guests who checked out with a balance due? — see the Exceptions panel on the Front Desk (an unrecorded payment leaves the booking in debt)'}
              </button>
            </>
          )}
        </div>

        {/* Footer — bulk receive */}
        {env && shift && (
          <div className="px-4 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 space-y-2">
            {isClosed && canReceive && !receiveResult && (
              <>
                {variance !== 0 && (
                  <label className="block">
                    <span className="font-bold text-[11px] block mb-1">
                      {variance < 0
                        ? (ar ? 'سبب العجز (إجباري — 10 أحرف على الأقل):' : 'Shortage reason (required — at least 10 characters):')
                        : (ar ? 'سبب الزيادة (إجباري — 10 أحرف على الأقل):' : 'Overage reason (required — at least 10 characters):')}
                    </span>
                    <input
                      type="text"
                      value={varianceReason}
                      onChange={(e) => setVarianceReason(e.target.value)}
                      placeholder={ar ? 'مثال: عجز 500 — جاري المراجعة مع الاستقبال' : 'e.g. Shortage 500 — under review with reception'}
                      className="w-full px-2.5 py-2 rounded-xl border bg-white dark:bg-slate-800 text-xs"
                    />
                  </label>
                )}
                {env.ledgerUnmatched > 0 && (
                  <div className="text-[11px] font-semibold text-amber-700 dark:text-amber-300 flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5 shrink-0" />
                    {ar ? `تحذير: الاستلام مسموح مع ${env.ledgerUnmatched} عملية بلا مطابقة دفتر — تُسجَّل في التدقيق.` : `Warning: receiving is allowed with ${env.ledgerUnmatched} operation(s) without ledger match — recorded in the audit log.`}
                  </div>
                )}
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-slate-500">
                    {ar ? 'الاستلام يعتمد كل عملية معلّقة (مع فصل الصلاحيات)، ثم يرحّل الفرق، ثم ينقل كل حاوية من درج الاستقبال إلى الخزينة الرئيسية.' : 'Receiving approves every pending operation (with separation of duties), then posts the variance, then moves every container from the front-desk drawer to the main treasury.'}
                  </span>
                  <button
                    onClick={receive}
                    disabled={receiving}
                    className="shrink-0 px-4 py-2.5 rounded-xl bg-[#0d2a45] text-white font-extrabold text-xs md:text-sm cursor-pointer disabled:opacity-40 flex items-center gap-1.5"
                  >
                    <Check className="w-4 h-4" />
                    {receiving ? (ar ? 'جاري الاستلام...' : 'Receiving...') : (ar ? 'استلام الوردية' : 'Receive Shift')}
                  </button>
                </div>
              </>
            )}
            {isClosed && !canReceive && (
              <div className="text-[11px] font-semibold text-slate-500">{ar ? 'استلام الوردية للمدير فقط (صلاحية shifts.receive).' : 'Only a manager can receive a shift (shifts.receive permission).'}</div>
            )}
            {isReceived && (
              <div className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                {ar ? `استُلمت هذه الوردية${shift.received_by_name ? ` بواسطة ${shift.received_by_name}` : ''}${shift.received_at ? ` — ${String(shift.received_at).slice(0, 16).replace('T', ' ')}` : ''}.` : `This shift was received${shift.received_by_name ? ` by ${shift.received_by_name}` : ''}${shift.received_at ? ` — ${String(shift.received_at).slice(0, 16).replace('T', ' ')}` : ''}.`}
              </div>
            )}
            {shift.status === 'OPEN' && (
              <div className="text-[11px] font-semibold text-slate-500">{ar ? 'الوردية ما زالت مفتوحة — أغلقها أولاً من صفحة الورديات (عدّ الدرج) ثم استلمها من هنا.' : 'The shift is still open — close it first from the Shifts page (count the drawer), then receive it here.'}</div>
            )}
          </div>
        )}
      </div>

      {/* Photo lightbox */}
      {lightbox && (
        <div className="fixed inset-0 z-[60] bg-black/80 flex items-center justify-center p-4" onClick={() => setLightbox('')}>
          <img src={lightbox} alt={ar ? 'صورة إثبات التحويل' : 'Transfer proof photo'} className="max-w-full max-h-full rounded-xl object-contain" />
          <button onClick={() => setLightbox('')} className="absolute top-3 end-3 p-2 rounded-full bg-white/20 text-white cursor-pointer" aria-label="close">
            <X className="w-5 h-5" />
          </button>
        </div>
      )}
    </div>
  );
};
