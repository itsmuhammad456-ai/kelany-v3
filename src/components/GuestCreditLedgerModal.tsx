import React, { useEffect, useState } from 'react';
import { Wallet, X } from 'lucide-react';
import type { Lang } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';
import { fetchContainers, type ContainerOption } from '../lib/containers';
import {
  fetchGuestCredit,
  refundGuestCredit,
  topUpGuestCredit,
  GUEST_CREDIT_SERVICE_AR,
  GUEST_CREDIT_STATUS_AR,
  GUEST_CREDIT_TYPE_AR,
  type GuestCreditData
} from '../lib/guestCredit';
import { errMessage } from '../lib/errors';

// ===== Guest credit ledger (migration 041) =====
// Popup modal, never a drawer. Shows the guest's credit balance with
// every figure behind it (balance / available / pending top-up /
// reserved), the full movement ledger (top-up / spend / refund: date,
// amount, service, who recorded it), a direct top-up form (cash into
// a container — same approval flow as any payment) and a refund
// request form (cash out — manager approval required, server-enforced).
// The credit is a LIABILITY (2304), never revenue: nothing here moves
// cash except an approved refund, and a pending top-up is shown
// separately and is never spendable.
export const GuestCreditLedgerModal: React.FC<{
  open: boolean;
  lang: Lang;
  guestId: number;
  guestName: string;
  baseCurrency: string;
  canTopUp: boolean;
  onClose: () => void;
  onChanged: () => void;
}> = ({ open, lang, guestId, guestName, baseCurrency, canTopUp, onClose, onChanged }) => {
  const ar = lang === 'ar';
  const [data, setData] = useState<GuestCreditData | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [containers, setContainers] = useState<ContainerOption[]>([]);
  const [mode, setMode] = useState<'none' | 'topup' | 'refund'>('none');
  const [amount, setAmount] = useState('');
  const [containerId, setContainerId] = useState('');
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setLoading(true);
    setErr('');
    try {
      const [d, c] = await Promise.all([
        fetchGuestCredit(guestId),
        fetchContainers().catch(() => [] as ContainerOption[])
      ]);
      setData(d);
      setContainers(c);
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      setMode('none');
      setAmount('');
      setMsg('');
      load();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, guestId]);

  if (!open) return null;
  const bal = data?.balance;
  const baseContainers = containers.filter((c) => (c.currency || baseCurrency) === baseCurrency && c.kind === 'CASH');

  const submit = async () => {
    const amt = Number(amount);
    if (!(amt > 0) || !containerId) return;
    setBusy(true);
    setMsg('');
    try {
      if (mode === 'topup') {
        const r = await topUpGuestCredit(guestId, { amount: amt, containerId: Number(containerId), paymentMethod: 'CASH' });
        setMsg(ar ? `تم تسجيل شحن ${fmtMoney(amt, baseCurrency)} — بانتظار اعتماد المدير، الشحن المعلّق لا يُصرف قبل الاعتماد (طلب ${r.approvalRequestId})` : `Top-up ${fmtMoney(amt, baseCurrency)} recorded — pending manager approval`);
      } else {
        const r = await refundGuestCredit(guestId, { amount: amt, containerId: Number(containerId) });
        setMsg(ar ? `تم تسجيل طلب استرداد ${fmtMoney(amt, baseCurrency)} — بانتظار اعتماد المدير، ولن يخرج نقد قبل الاعتماد (طلب ${r.approvalRequestId})` : `Refund ${fmtMoney(amt, baseCurrency)} requested — pending manager approval`);
      }
      setMode('none');
      setAmount('');
      await load();
      onChanged();
    } catch (e) {
      setMsg(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div
        className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-lg p-5 space-y-4 shadow-xl text-xs max-h-[92dvh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h3 className="font-bold text-sm flex items-center gap-1.5">
            <Wallet className="w-4 h-4 text-[#0d2a45]" />
            {ar ? `حساب الزبون — رصيد ${guestName}` : `Guest account — ${guestName} credit`}
          </h3>
          <button onClick={onClose} aria-label="close"><X className="w-4 h-4" /></button>
        </div>

        {loading && <p className="text-slate-500">{ar ? 'جاري تحميل الرصيد...' : 'Loading credit...'}</p>}
        {err && <p className="text-rose-600 font-bold">{err}</p>}
        {msg && <p className={`font-bold px-3 py-2 rounded-lg ${msg.includes('تم') ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>{msg}</p>}

        {bal && (
          <>
            <div className="text-center py-1">
              <div className="text-[11px] text-slate-500">{ar ? 'الرصيد المتاح للصرف الآن' : 'Available to spend now'}</div>
              <div className="text-2xl font-extrabold text-emerald-600">{fmtMoney(bal.available, bal.currency)}</div>
            </div>
            <div className="grid grid-cols-3 gap-2 text-xs">
              <div className="rounded-lg bg-slate-50 dark:bg-slate-800 p-2">
                <div className="text-slate-500">{ar ? 'الرصيد الكلي' : 'Balance'}</div>
                <div className="font-bold">{fmtMoney(bal.balance, bal.currency)}</div>
              </div>
              <div className="rounded-lg bg-amber-50 dark:bg-amber-900/20 p-2">
                <div className="text-slate-500">{ar ? 'شحن معلّق — لا يُصرف' : 'Pending top-up'}</div>
                <div className="font-bold text-amber-600">{fmtMoney(bal.pendingTopUp, bal.currency)}</div>
              </div>
              <div className="rounded-lg bg-slate-50 dark:bg-slate-800 p-2">
                <div className="text-slate-500">{ar ? 'محجوز (صرف/استرداد معلّق)' : 'Reserved'}</div>
                <div className="font-bold">{fmtMoney(bal.reserved, bal.currency)}</div>
              </div>
            </div>
            <p className="text-[11px] text-slate-500 leading-relaxed">
              {ar
                ? 'الرصيد التزام على الفندق للضيف (حساب 2304) — ليس إيرادًا ولا تحصيلًا، ولا يظهر في إجماليات النقدية. الزيادة المدفوعة عن مستحق الحجز تتحول هنا تلقائيًا عند اعتماد الدفعة.'
                : 'The credit is a liability of the hotel to the guest (account 2304) — never revenue or a collection, and never in cash totals. Overpayments convert here automatically on payment approval.'}
            </p>

            <div className="flex gap-2">
              {canTopUp && (
                <button onClick={() => { setMode(mode === 'topup' ? 'none' : 'topup'); setAmount(''); setContainerId(baseContainers[0] ? String(baseContainers[0].id) : ''); }}
                  className="flex-1 px-3 py-2 rounded-xl bg-[#0d2a45] text-white font-bold">
                  {ar ? 'شحن رصيد (نقدي)' : 'Top up (cash)'}
                </button>
              )}
              {canTopUp && (
                <button onClick={() => { setMode(mode === 'refund' ? 'none' : 'refund'); setAmount(''); setContainerId(baseContainers[0] ? String(baseContainers[0].id) : ''); }}
                  className="flex-1 px-3 py-2 rounded-xl border border-rose-300 text-rose-700 font-bold">
                  {ar ? 'طلب استرداد نقدي (بموافقة المدير)' : 'Request cash refund (manager approval)'}
                </button>
              )}
            </div>

            {mode !== 'none' && (
              <div className="rounded-xl border border-[#c9a227] bg-amber-50/60 dark:bg-amber-950/30 p-3 space-y-2">
                <div className="font-bold">{mode === 'topup' ? (ar ? 'شحن رصيد نقدي' : 'Cash top-up') : (ar ? 'استرداد نقدي من الرصيد' : 'Cash refund from credit')}</div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="label">{ar ? 'المبلغ' : 'Amount'} ({baseCurrency})</label>
                    <input type="number" min="0.01" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} className="input w-full" placeholder="0.00" />
                  </div>
                  <div>
                    <label className="label">{ar ? 'الحاوية النقدية' : 'Cash container'}</label>
                    <select value={containerId} onChange={(e) => setContainerId(e.target.value)} className="input w-full">
                      {baseContainers.length === 0 && <option value="">{ar ? 'لا توجد حاوية نقدية' : 'No cash container'}</option>}
                      {baseContainers.map((c) => <option key={c.id} value={c.id}>{c.name_ar || c.name_en} ({fmtMoney(c.balance ?? 0, baseCurrency)})</option>)}
                    </select>
                  </div>
                </div>
                {mode === 'refund' && Number(amount) > 0 && bal.available < Number(amount) && (
                  <p className="text-rose-600 font-bold">{ar ? `المبلغ أكبر من المتاح (${fmtMoney(bal.available, bal.currency)})` : `More than available (${fmtMoney(bal.available, bal.currency)})`}</p>
                )}
                {mode === 'topup' && (
                  <p className="text-[11px] text-slate-500">{ar ? 'يُسجَّل كدفعة عادية بانتظار اعتماد المدير — الشحن المعلّق يظهر هنا ولا يُصرف قبل الاعتماد.' : 'Recorded as a normal payment pending manager approval — a pending top-up shows here and is never spendable before approval.'}</p>
                )}
                {mode === 'refund' && (
                  <p className="text-[11px] text-slate-500">{ar ? 'لا يخرج نقد قبل اعتماد المدير — الطلب يُسجَّل هنا ويُنفَّذ من الاعتمادات.' : 'No cash leaves before manager approval — the request is recorded here and executed from Approvals.'}</p>
                )}
                <button disabled={busy || !(Number(amount) > 0) || !containerId || (mode === 'refund' && Number(amount) > bal.available)}
                  onClick={submit} className="w-full px-3 py-2 rounded-xl bg-[#c9a227] text-[#0d2a45] font-extrabold disabled:opacity-40">
                  {busy ? (ar ? 'جاري التسجيل...' : 'Recording...') : (ar ? 'تأكيد التسجيل' : 'Confirm')}
                </button>
              </div>
            )}

            <div>
              <h4 className="font-bold text-xs mb-1">{ar ? 'سجل الحركات' : 'Movement ledger'}</h4>
              {(!data?.transactions || data.transactions.length === 0) && (
                <p className="text-slate-500">{ar ? 'لا حركات بعد — أول زيادة مدفوعة أو شحن سيظهر هنا.' : 'No movements yet — the first overpayment or top-up will show here.'}</p>
              )}
              <ul className="space-y-1">
                {data?.transactions.slice(0, 10).map((t) => (
                  <li key={t.id} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-2 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-800">
                    <span className={`font-extrabold ${t.type === 'TOP_UP' ? 'text-emerald-600' : t.type === 'REFUND' ? 'text-rose-600' : 'text-slate-700 dark:text-slate-200'}`}>
                      {t.type === 'TOP_UP' ? '+' : '−'}{fmtMoney(t.amount, t.currency)}
                    </span>
                    <span className="font-bold">{ar ? GUEST_CREDIT_TYPE_AR[t.type] : t.type}</span>
                    {t.service_type && <span className="text-slate-500">{ar ? GUEST_CREDIT_SERVICE_AR[t.service_type] || t.service_type : t.service_type}{t.service_reference ? ` ${t.service_reference}` : ''}</span>}
                    <span className={`font-bold ${t.status === 'APPROVED' ? 'text-emerald-600' : t.status === 'REJECTED' ? 'text-rose-600' : 'text-amber-600'}`}>
                      {ar ? GUEST_CREDIT_STATUS_AR[t.status] : t.status}
                    </span>
                    <span className="text-slate-400">{String(t.created_at || '').slice(0, 16).replace('T', ' ')}</span>
                    {t.recorded_by_name && <span className="text-slate-500">{ar ? 'سجّلها: ' : 'By: '}{t.recorded_by_name}</span>}
                  </li>
                ))}
              </ul>
              {(data?.transactions.length || 0) > 10 && (
                <p className="text-[11px] text-slate-400 mt-1">{ar ? `يظهر آخر 10 حركات من أصل ${data?.transactions.length}` : `Showing latest 10 of ${data?.transactions.length}`}</p>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
};
