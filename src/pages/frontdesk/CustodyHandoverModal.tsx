import React, { useEffect, useState } from 'react';
import { HandCoins, X } from 'lucide-react';
import type { Lang } from '../../types';
import { apiFetch } from '../../lib/api';
import { fmtMoney } from '../../i18n';
import { errMessage } from '../../lib/errors';

// ===== Custody handover modal (تسليم عهدة) — migration 045 =====
// Explicit handover to a NAMED employee: container + amount + note,
// status PENDING until the named recipient accepts (or a manager
// confirms). Operational custody record only — no journal, no balance
// change; the server enforces amount ≤ the container's portion in
// the shift's box (409 otherwise). Centered popup, no drawer, no
// scroll at 1366×768 / 1920×1080 (4 fields only).

interface EmployeeRow {
  id: number;
  username: string;
  full_name: string;
  role_code: string;
  department: string;
}

interface ContainerRow {
  id: number;
  code: string;
  name_ar: string;
  kind: string;
  currency: string;
  is_active: number;
  portions?: Array<{ box_id: number; box_code: string; box_name_ar: string; balance: number }>;
}

interface CustodyHandoverModalProps {
  lang: Lang;
  currentUserId: number;
  shiftId: number;
  shiftNumber: string;
  fdBoxCode: string;
  baseCurrency: string;
  onClose: () => void;
  onDone: () => void;
}

export const CustodyHandoverModal: React.FC<CustodyHandoverModalProps> = ({
  lang,
  currentUserId,
  shiftId,
  shiftNumber,
  fdBoxCode,
  baseCurrency,
  onClose,
  onDone
}) => {
  const ar = lang === 'ar';
  const [employees, setEmployees] = useState<EmployeeRow[]>([]);
  const [containers, setContainers] = useState<ContainerRow[]>([]);
  const [toUserId, setToUserId] = useState('');
  const [containerId, setContainerId] = useState('');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [empRes, contRes] = await Promise.all([
          apiFetch<{ employees: EmployeeRow[] }>('/api/shifts/employees'),
          apiFetch<{ containers: ContainerRow[] }>('/api/cash/containers/picker')
        ]);
        if (cancelled) return;
        setEmployees((empRes.employees || []).filter((e) => e.id !== currentUserId));
        setContainers((contRes.containers || []).filter((c) => c.is_active === 1));
      } catch (e: unknown) {
        if (!cancelled) setError(errMessage(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [currentUserId]);

  const selectedContainer = containers.find((c) => String(c.id) === containerId);
  const fdPortion = selectedContainer?.portions?.find((p) => p.box_code === fdBoxCode)?.balance ?? null;
  const amountNum = Number(amount);
  const amountValid = Number.isFinite(amountNum) && amountNum > 0;
  const exceeds = amountValid && fdPortion !== null && amountNum > fdPortion;

  const submit = async () => {
    if (!toUserId || !containerId || !amountValid) {
      setError(ar ? 'اختر الموظف المستلم والحاوية وأدخل مبلغاً صحيحاً أكبر من صفر' : 'Pick the recipient and the container and enter an amount greater than zero');
      return;
    }
    if (exceeds) {
      setError(ar ? 'المبلغ يتجاوز رصيد حصة الحاوية في صندوق الوردية' : 'The amount exceeds the container portion balance in the shift box');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await apiFetch(`/api/shifts/${shiftId}/handovers`, {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({
          toUserId: Number(toUserId),
          containerId: Number(containerId),
          amount: amountNum,
          note: note.trim() || undefined
        })
      });
      onDone();
      onClose();
    } catch (e: unknown) {
      setError(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/55 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div
        className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-md p-5 space-y-3 shadow-2xl text-xs"
        onClick={(e) => e.stopPropagation()}
        dir={ar ? 'rtl' : 'ltr'}
      >
        <div className="flex items-center justify-between">
          <h3 className="font-bold text-sm flex items-center gap-2">
            <span className="p-1.5 rounded-lg bg-[#0d2a45] text-amber-400"><HandCoins className="w-4 h-4" /></span>
            {ar ? `تسليم عهدة — وردية ${shiftNumber}` : `Custody handover — shift ${shiftNumber}`}
          </h3>
          <button onClick={onClose} className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-4 h-4" /></button>
        </div>
        <p className="text-[11px] text-slate-500">
          {ar
            ? 'تسلّم العهدة لموظف محدد بحاوية ومبلغ — تبقى معلّقة في سجل العهدة حتى يقبلها المستلم أو يؤكدها مدير. تسليم تشغيلي فقط: لا ينشئ قيداً محاسبياً ولا يغيّر أي رصيد.'
            : 'Hand custody to a named employee with a container and an amount — it stays pending in the custody ledger until the recipient accepts it or a manager confirms it. Operational only: no journal entry, no balance change.'}
        </p>
        {loading && <div className="text-slate-500 font-bold">{ar ? 'جاري التحميل...' : 'Loading...'}</div>}
        {error && <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 font-semibold">{error}</div>}
        {!loading && (
          <>
            <div>
              <label className="label">{ar ? 'إلى موظف' : 'To employee'}</label>
              <select value={toUserId} onChange={(e) => setToUserId(e.target.value)} className="input">
                <option value="">{ar ? '— اختر الموظف المستلم —' : '— Pick the recipient —'}</option>
                {employees.map((e) => (
                  <option key={e.id} value={e.id}>{e.full_name} ({e.username})</option>
                ))}
              </select>
            </div>
            <div>
              <label className="label">{ar ? 'الحاوية' : 'Container'}</label>
              <select value={containerId} onChange={(e) => setContainerId(e.target.value)} className="input">
                <option value="">{ar ? '— اختر الحاوية —' : '— Pick the container —'}</option>
                {containers.map((c) => (
                  <option key={c.id} value={c.id}>{c.name_ar} ({c.code}) — {c.currency}</option>
                ))}
              </select>
              {selectedContainer && (
                <div className="text-[11px] text-slate-500 mt-1">
                  {fdPortion !== null
                    ? (ar ? `رصيد حصة الحاوية في صندوق الوردية (${fdBoxCode}): ` : `Container portion in the shift box (${fdBoxCode}): `) + fmtMoney(fdPortion, selectedContainer.currency)
                    : (ar ? 'لا توجد حصة لهذه الحاوية في صندوق الوردية.' : 'This container has no portion in the shift box.')}
                </div>
              )}
            </div>
            <div>
              <label className="label">{ar ? `المبلغ (${selectedContainer?.currency || baseCurrency})` : `Amount (${selectedContainer?.currency || baseCurrency})`}</label>
              <input
                type="number"
                min={0}
                step="0.01"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                className="input font-bold"
                placeholder="0.00"
              />
              {exceeds && (
                <div className="text-[11px] text-rose-600 font-bold mt-1">
                  {ar ? 'المبلغ أكبر من رصيد الحصة في صندوق الوردية — لن يُقبل التسليم.' : 'The amount is larger than the portion balance in the shift box — the handover will be refused.'}
                </div>
              )}
            </div>
            <div>
              <label className="label">{ar ? 'ملاحظة (اختياري)' : 'Note (optional)'}</label>
              <input type="text" value={note} onChange={(e) => setNote(e.target.value)} className="input" placeholder={ar ? 'مثال: عهدة درج الاستقبال لوردية المساء' : 'e.g. Front-desk drawer custody for the evening shift'} />
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={onClose} className="btn-secondary text-xs">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button onClick={submit} disabled={busy || loading} className="btn-primary text-xs disabled:opacity-40">
                {busy ? '…' : (ar ? 'تسليم العهدة' : 'Hand Over Custody')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
