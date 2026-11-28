import React, { useEffect, useState } from 'react';
import { CheckCircle2, XCircle, ShieldCheck, CreditCard } from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';

interface ApprovalRow {
  id: number;
  request_number: string;
  operation_type: string;
  booking_number?: string;
  guest_name_ar?: string;
  cash_box_name_ar?: string;
  payment_method: string;
  amount: number;
  reason: string;
  status: string;
  current_level: number;
  required_levels: number;
  requested_by: number;
  requester_name: string;
  decider_name?: string;
  rejection_reason?: string;
  requested_at: string;
}

interface PaymentRow {
  id: number;
  payment_number: string;
  payment_method: string;
  amount: number;
  status: string;
  gateway_status: string;
  booking_number?: string;
  guest_name_ar?: string;
  cash_box_name_ar?: string;
  recorded_by_name: string;
}

export const ApprovalsPage: React.FC<{
  lang: Lang;
  user: UserSession;
  property: HotelProperty | null;
  refreshSignal: number;
}> = ({ lang, user, property, refreshSignal }) => {
  const cur = property?.currency || 'EGP';
  const [tab, setTab] = useState<'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'GATEWAY'>('PENDING_APPROVAL');
  const [approvals, setApprovals] = useState<ApprovalRow[]>([]);
  const [payments, setPayments] = useState<PaymentRow[]>([]);
  const [rejectReasons, setRejectReasons] = useState<Record<number, string>>({});
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const canDecide = user.permissions.includes('approvals.decide');
  const canSettleGateway = user.permissions.includes('payments.gateway_settle');

  const load = async () => {
    const [aRes, pRes] = await Promise.all([
      apiFetch<{ approvals: ApprovalRow[] }>('/api/approvals'),
      apiFetch<{ payments: PaymentRow[] }>('/api/payments')
    ]);
    setApprovals(aRes.approvals);
    setPayments(pRes.payments);
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const decide = async (id: number, decision: 'APPROVED' | 'REJECTED') => {
    setMsg(null);
    const reason = rejectReasons[id] || '';
    if (decision === 'REJECTED' && !reason.trim()) {
      setMsg({ type: 'err', text: lang === 'ar' ? 'يجب إدخال سبب الرفض إلزامياً' : 'Rejection reason is mandatory' });
      return;
    }
    try {
      await apiFetch(`/api/approvals/${id}/decide`, {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({ decision, reason: reason || 'Approved' })
      });
      setMsg({
        type: 'ok',
        text: decision === 'APPROVED' ? (lang === 'ar' ? 'تم اعتماد العملية وتنفيذها ذرياً' : 'Approved and executed atomically') : lang === 'ar' ? 'تم رفض العملية' : 'Request rejected'
      });
      load();
    } catch (err) {
      setMsg({ type: 'err', text: (err as Error).message });
    }
  };

  const settleGateway = async (paymentId: number) => {
    setMsg(null);
    try {
      await apiFetch(`/api/payments/${paymentId}/gateway-settle`, {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({ targetBankCashBoxId: 3, gatewayReference: `GW-${Date.now()}` })
      });
      setMsg({ type: 'ok', text: lang === 'ar' ? 'تم تأكيد التسوية البنكية للبطاقة وترحيلها للبنك' : 'Card gateway settled to bank account' });
      load();
    } catch (err) {
      setMsg({ type: 'err', text: (err as Error).message });
    }
  };

  const filteredApprovals = approvals.filter((a) => a.status === tab);
  const pendingGatewayPayments = payments.filter((p) => p.status === 'APPROVED' && p.gateway_status === 'PENDING_GATEWAY');

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ShieldCheck className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{lang === 'ar' ? 'مركز الموافقات والعمليات المعلقة' : 'Approval Center & Pending Operations'}</h2>
        </div>

        <div className="flex flex-wrap gap-1.5 text-xs">
          <button onClick={() => setTab('PENDING_APPROVAL')} className={`px-3 py-1.5 rounded-lg font-bold ${tab === 'PENDING_APPROVAL' ? 'bg-amber-500 text-slate-950' : 'border'}`}>
            {lang === 'ar' ? 'معلقة' : 'Pending'} ({approvals.filter((a) => a.status === 'PENDING_APPROVAL').length})
          </button>
          <button onClick={() => setTab('APPROVED')} className={`px-3 py-1.5 rounded-lg font-bold ${tab === 'APPROVED' ? 'bg-emerald-600 text-white' : 'border'}`}>
            {lang === 'ar' ? 'معتمدة' : 'Approved'} ({approvals.filter((a) => a.status === 'APPROVED').length})
          </button>
          <button onClick={() => setTab('REJECTED')} className={`px-3 py-1.5 rounded-lg font-bold ${tab === 'REJECTED' ? 'bg-rose-600 text-white' : 'border'}`}>
            {lang === 'ar' ? 'مرفوضة' : 'Rejected'} ({approvals.filter((a) => a.status === 'REJECTED').length})
          </button>
          <button onClick={() => setTab('GATEWAY')} className={`px-3 py-1.5 rounded-lg font-bold flex items-center gap-1 ${tab === 'GATEWAY' ? 'bg-indigo-600 text-white' : 'border'}`}>
            <CreditCard className="w-3.5 h-3.5" /> {lang === 'ar' ? 'تسوية البطاقات' : 'Card Gateway'} ({pendingGatewayPayments.length})
          </button>
        </div>
      </div>

      {msg && (
        <div className={`p-3 rounded-xl text-xs font-semibold ${msg.type === 'ok' ? 'bg-emerald-50 text-emerald-800 border border-emerald-200' : 'bg-rose-50 text-rose-800 border border-rose-200'}`}>
          {msg.text}
        </div>
      )}

      {tab === 'GATEWAY' ? (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-3">
          <div className="p-2.5 rounded-lg bg-indigo-50 dark:bg-indigo-950/40 text-xs text-indigo-800 dark:text-indigo-200 font-semibold">
            {lang === 'ar'
              ? 'ملاحظة: موافقة المدير وحدها لا تثبت تحصيل البنك لمبلغ البطاقة. تبقى الدفعة في حساب تسوية البطاقات حتى يتم تأكيد بوابة الدفع / التسوية البنكية هنا.'
              : 'Manager approval alone does not confirm bank collection. Card payments stay in Card Clearing until gateway settlement is confirmed.'}
          </div>
          {pendingGatewayPayments.length === 0 ? (
            <div className="text-xs text-slate-500 text-center py-4">{lang === 'ar' ? 'لا توجد بطاقات بانتظار التسوية' : 'No card payments awaiting gateway settlement'}</div>
          ) : (
            pendingGatewayPayments.map((p) => (
              <div key={p.id} className="p-3 rounded-lg border border-slate-200 dark:border-slate-700 flex items-center justify-between text-xs">
                <div>
                  <div className="font-bold">{p.payment_number} — {p.guest_name_ar || ''} ({p.booking_number || ''})</div>
                  <div className="text-slate-500">{fmtMoney(p.amount, cur)} • {p.cash_box_name_ar}</div>
                </div>
                {canSettleGateway && (
                  <button onClick={() => settleGateway(p.id)} className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white font-bold">
                    {lang === 'ar' ? 'تأكيد التسوية البنكية' : 'Confirm Bank Settlement'}
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {filteredApprovals.length === 0 ? (
            <div className="bg-white dark:bg-slate-900 rounded-xl border p-6 text-center text-xs text-slate-500">{lang === 'ar' ? 'لا توجد طلبات في هذا القسم' : 'No requests in this view'}</div>
          ) : (
            filteredApprovals.map((a) => (
              <div key={a.id} className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-mono font-extrabold text-sm">{a.request_number}</span>
                    <span className="mx-2 px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 font-bold">{a.operation_type}</span>
                    <span className="text-slate-500">{a.requested_at}</span>
                  </div>
                  <div className="font-extrabold text-base text-amber-600">{fmtMoney(a.amount, cur)}</div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] text-slate-600 dark:text-slate-300">
                  <div><strong>{lang === 'ar' ? 'الموظف:' : 'Requester:'}</strong> {a.requester_name}</div>
                  <div><strong>{lang === 'ar' ? 'النزيل / الحجز:' : 'Guest / Booking:'}</strong> {a.guest_name_ar || '—'} {a.booking_number ? `(${a.booking_number})` : ''}</div>
                  <div><strong>{lang === 'ar' ? 'الخزنة / الطريقة:' : 'Cash Box / Method:'}</strong> {a.cash_box_name_ar || '—'} ({a.payment_method || '—'})</div>
                  <div><strong>{lang === 'ar' ? 'المستوى:' : 'Level:'}</strong> {a.current_level}/{a.required_levels}</div>
                </div>

                <div className="p-2 rounded bg-slate-50 dark:bg-slate-800/60">
                  <strong>{lang === 'ar' ? 'السبب / البيان:' : 'Reason:'}</strong> {a.reason}
                </div>

                {a.status === 'REJECTED' && (
                  <div className="p-2 rounded bg-rose-50 text-rose-700 font-semibold">
                    {lang === 'ar' ? 'سبب الرفض:' : 'Rejection Reason:'} {a.rejection_reason} ({a.decider_name})
                  </div>
                )}

                {a.status === 'PENDING_APPROVAL' && canDecide && (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    {a.requested_by === user.id && property?.enable_separation_of_duties ? (
                      <span className="text-rose-600 font-semibold">
                        {lang === 'ar' ? 'فصل المهام: لا يمكن للموظف اعتماد طلبه الشخصي' : 'Separation of Duties: cannot approve your own request'}
                      </span>
                    ) : (
                      <>
                        <button onClick={() => decide(a.id, 'APPROVED')} className="px-3.5 py-1.5 rounded-lg bg-emerald-600 text-white font-bold flex items-center gap-1 hover:bg-emerald-500">
                          <CheckCircle2 className="w-3.5 h-3.5" /> {lang === 'ar' ? 'اعتماد وتنفيذ' : 'Approve & Execute'}
                        </button>
                        <input
                          type="text"
                          value={rejectReasons[a.id] || ''}
                          onChange={(e) => setRejectReasons({ ...rejectReasons, [a.id]: e.target.value })}
                          placeholder={lang === 'ar' ? 'سبب الرفض (إلزامي عند الرفض)...' : 'Mandatory rejection reason...'}
                          className="flex-1 min-w-[200px] px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800"
                        />
                        <button onClick={() => decide(a.id, 'REJECTED')} className="px-3.5 py-1.5 rounded-lg bg-rose-600 text-white font-bold flex items-center gap-1 hover:bg-rose-500">
                          <XCircle className="w-3.5 h-3.5" /> {lang === 'ar' ? 'رفض' : 'Reject'}
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
};
