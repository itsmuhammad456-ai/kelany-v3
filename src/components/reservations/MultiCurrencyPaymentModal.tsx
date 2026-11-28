import React, { useState } from 'react';
import { CreditCard, Plus, Trash2, X, Banknote } from 'lucide-react';
import type { Lang } from '../../types';
import { apiFetch } from '../../lib/api';
import { fmtMoney } from '../../i18n';

export interface CashBoxOption {
  id: number;
  name_ar: string;
  name_en: string;
  box_type: string;
  currency?: string;
}

interface PaymentPart {
  key: number;
  currency: string;
  originalAmount: string;
  exchangeRate: string;
  paymentMethod: string;
  cashBoxId: number;
  paymentDate: string;
  reference: string;
  notes: string;
}

const CURRENCIES = ['EGP', 'USD', 'EUR', 'SAR', 'AED', 'GBP'];

interface MultiCurrencyPaymentModalProps {
  open: boolean;
  lang: Lang;
  baseCurrency: string;
  bookingId: number;
  bookingNumber: string;
  guestId?: number;
  stayId?: number;
  balanceDue: number;
  cashBoxes: CashBoxOption[];
  onClose: () => void;
  onSuccess: () => void;
}

export const MultiCurrencyPaymentModal: React.FC<MultiCurrencyPaymentModalProps> = ({
  open, lang, baseCurrency, bookingId, bookingNumber, guestId, stayId, balanceDue, cashBoxes, onClose, onSuccess
}) => {
  const ar = lang === 'ar';
  const todayStr = new Date().toISOString().slice(0, 10);
  const defaultBoxId = cashBoxes[0]?.id || 0;

  const [parts, setParts] = useState<PaymentPart[]>([
    {
      key: 1,
      currency: baseCurrency,
      originalAmount: balanceDue > 0 ? String(balanceDue) : '',
      exchangeRate: '1',
      paymentMethod: 'CASH',
      cashBoxId: defaultBoxId,
      paymentDate: todayStr,
      reference: '',
      notes: ''
    }
  ]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  if (!open) return null;

  const addPart = () => {
    setParts(prev => [
      ...prev,
      {
        key: Date.now(),
        currency: baseCurrency,
        originalAmount: '',
        exchangeRate: '1',
        paymentMethod: 'CASH',
        cashBoxId: defaultBoxId,
        paymentDate: todayStr,
        reference: '',
        notes: ''
      }
    ]);
  };

  const removePart = (key: number) => {
    setParts(prev => (prev.length > 1 ? prev.filter(p => p.key !== key) : prev));
  };

  const updatePart = (key: number, field: keyof PaymentPart, value: string | number) => {
    setParts(prev =>
      prev.map(p => {
        if (p.key !== key) return p;
        const next = { ...p, [field]: value };
        if (field === 'currency' && value === baseCurrency) {
          next.exchangeRate = '1';
        }
        return next;
      })
    );
  };

  const partAccountingAmount = (p: PaymentPart) => {
    const orig = parseFloat(p.originalAmount) || 0;
    const rate = parseFloat(p.exchangeRate) || 1;
    return Math.round(orig * rate * 100) / 100;
  };

  const totalPaying = parts.reduce((s, p) => s + partAccountingAmount(p), 0);
  const remaining = Math.max(0, Math.round((balanceDue - totalPaying) * 100) / 100);
  const overpayment = Math.max(0, Math.round((totalPaying - balanceDue) * 100) / 100);

  const handleSubmit = async () => {
    setError('');
    for (const p of parts) {
      if (!p.cashBoxId) { setError(ar ? 'اختر الصندوق لكل دفعة' : 'Select cash box for each part'); return; }
      if (partAccountingAmount(p) <= 0) { setError(ar ? 'أدخل مبلغاً صحيحاً لكل جزء' : 'Enter valid amount for each part'); return; }
    }
    setSubmitting(true);
    try {
      for (const p of parts) {
        const acctAmt = partAccountingAmount(p);
        const origAmt = parseFloat(p.originalAmount) || 0;
        const rate = parseFloat(p.exchangeRate) || 1;
        const fxTag = p.currency !== baseCurrency ? `[${origAmt} ${p.currency} @ ${rate}] ` : '';
        const dateTag = `[${p.paymentDate}] `;
        await apiFetch('/api/payments', {
          method: 'POST',
          idempotent: true,
          body: JSON.stringify({
            bookingId,
            stayId,
            guestId,
            cashBoxId: p.cashBoxId,
            paymentMethod: p.paymentMethod,
            amount: acctAmt,
            currency: p.currency,
            gatewayReference: p.reference,
            notes: `${dateTag}${fxTag}${p.notes || (ar ? 'دفعة حجز' : 'Booking payment')}`.trim()
          })
        });
      }
      onSuccess();
      onClose();
    } catch (e: unknown) {
      setError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/55 backdrop-blur-xs z-50 flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-3xl max-h-[90vh] flex flex-col shadow-2xl">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300">
              <Banknote className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-bold text-base text-slate-900 dark:text-white">
                {ar ? 'تسجيل دفعة متعددة العملات' : 'Multi-Currency Split Payment'}
              </h3>
              <p className="text-xs text-slate-500">{bookingNumber} • {ar ? 'المستحق:' : 'Balance Due:'} <strong>{fmtMoney(balanceDue, baseCurrency)}</strong></p>
            </div>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-5 h-5" /></button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-3 flex-1">
          {error && <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 text-xs font-semibold">{error}</div>}

          {parts.map((p, idx) => {
            const acctAmt = partAccountingAmount(p);
            return (
              <div key={p.key} className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/40 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-700 dark:text-slate-300">
                    {ar ? `جزء الدفع #${idx + 1}` : `Payment Part #${idx + 1}`}
                  </span>
                  <div className="flex items-center gap-3">
                    <span className="text-xs font-semibold text-blue-600 dark:text-blue-400">
                      {ar ? 'القيمة المحاسبية:' : 'Accounting:'} {fmtMoney(acctAmt, baseCurrency)}
                    </span>
                    {parts.length > 1 && (
                      <button onClick={() => removePart(p.key)} className="text-rose-500 hover:text-rose-700 cursor-pointer">
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                  <div>
                    <label className="text-[11px] font-medium text-slate-500 block mb-1">{ar ? 'العملة' : 'Currency'}</label>
                    <select value={p.currency} onChange={e => updatePart(p.key, 'currency', e.target.value)} className="input py-1.5 text-xs">
                      {CURRENCIES.map(c => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] font-medium text-slate-500 block mb-1">{ar ? 'المبلغ الأصلي' : 'Original Amount'}</label>
                    <input type="number" step="0.01" value={p.originalAmount} onChange={e => updatePart(p.key, 'originalAmount', e.target.value)} className="input py-1.5 text-xs" placeholder="0.00" />
                  </div>
                  <div>
                    <label className="text-[11px] font-medium text-slate-500 block mb-1">{ar ? 'سعر الصرف' : 'Exchange Rate'}</label>
                    <input type="number" step="0.0001" value={p.exchangeRate} disabled={p.currency === baseCurrency} onChange={e => updatePart(p.key, 'exchangeRate', e.target.value)} className="input py-1.5 text-xs disabled:opacity-60" />
                  </div>
                  <div>
                    <label className="text-[11px] font-medium text-slate-500 block mb-1">{ar ? 'تاريخ الدفع' : 'Payment Date'}</label>
                    <input type="date" value={p.paymentDate} onChange={e => updatePart(p.key, 'paymentDate', e.target.value)} className="input py-1.5 text-xs" />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5">
                  <div>
                    <label className="text-[11px] font-medium text-slate-500 block mb-1">{ar ? 'طريقة الدفع' : 'Method'}</label>
                    <select value={p.paymentMethod} onChange={e => updatePart(p.key, 'paymentMethod', e.target.value)} className="input py-1.5 text-xs">
                      <option value="CASH">{ar ? 'نقدي' : 'Cash'}</option>
                      <option value="CARD">{ar ? 'بطاقة ائتمان' : 'Card'}</option>
                      <option value="BANK_TRANSFER">{ar ? 'تحويل بنكي' : 'Bank Transfer'}</option>
                      <option value="CHEQUE">{ar ? 'شيك' : 'Cheque'}</option>
                      <option value="CORPORATE_AR">{ar ? 'آجل شركات' : 'Corporate AR'}</option>
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] font-medium text-slate-500 block mb-1">{ar ? 'الصندوق / الخزينة' : 'Cash Box'}</label>
                    <select value={p.cashBoxId} onChange={e => updatePart(p.key, 'cashBoxId', Number(e.target.value))} className="input py-1.5 text-xs">
                      {cashBoxes.map(cb => <option key={cb.id} value={cb.id}>{ar ? cb.name_ar : cb.name_en}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] font-medium text-slate-500 block mb-1">{ar ? 'مرجع العملية' : 'Reference'}</label>
                    <input type="text" value={p.reference} onChange={e => updatePart(p.key, 'reference', e.target.value)} className="input py-1.5 text-xs" placeholder={ar ? 'رقم الإيصال / POS' : 'Ref #'} />
                  </div>
                  <div>
                    <label className="text-[11px] font-medium text-slate-500 block mb-1">{ar ? 'ملاحظات' : 'Notes'}</label>
                    <input type="text" value={p.notes} onChange={e => updatePart(p.key, 'notes', e.target.value)} className="input py-1.5 text-xs" placeholder={ar ? 'ملاحظة...' : 'Note...'} />
                  </div>
                </div>
              </div>
            );
          })}

          <button onClick={addPart} className="btn-secondary text-xs flex items-center gap-1.5">
            <Plus className="w-4 h-4" /> {ar ? 'إضافة جزء دفع آخر (عملة / طريقة أخرى)' : 'Add Another Payment Part'}
          </button>
        </div>

        {/* Summary Footer */}
        <div className="px-5 py-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-center text-xs">
            <div className="p-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
              <div className="text-slate-500 text-[11px]">{ar ? 'المستحق' : 'Balance Due'}</div>
              <div className="font-bold text-slate-900 dark:text-white">{fmtMoney(balanceDue, baseCurrency)}</div>
            </div>
            <div className="p-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
              <div className="text-slate-500 text-[11px]">{ar ? 'إجمالي المدفوع الآن' : 'Paying Now'}</div>
              <div className="font-bold text-emerald-600">{fmtMoney(totalPaying, baseCurrency)}</div>
            </div>
            <div className="p-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
              <div className="text-slate-500 text-[11px]">{ar ? 'المتبقي بعد السداد' : 'Remaining'}</div>
              <div className={`font-bold ${remaining > 0 ? 'text-rose-600' : 'text-emerald-600'}`}>{fmtMoney(remaining, baseCurrency)}</div>
            </div>
            <div className="p-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
              <div className="text-slate-500 text-[11px]">{ar ? 'الزيادة / الرصيد الدائن' : 'Overpayment'}</div>
              <div className={`font-bold ${overpayment > 0 ? 'text-amber-600' : 'text-slate-400'}`}>{fmtMoney(overpayment, baseCurrency)}</div>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-slate-500">
              {ar ? 'تُرسل الدفعات إلى قائمة الموافقات المالية قبل الترحيل للخزينة' : 'Payments are submitted for financial approval before posting'}
            </span>
            <div className="flex items-center gap-2">
              <button onClick={onClose} className="btn-secondary text-xs">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button onClick={handleSubmit} disabled={submitting || totalPaying <= 0} className="btn-primary text-xs flex items-center gap-1.5">
                <CreditCard className="w-4 h-4" />
                {submitting ? (ar ? 'جاري الإرسال...' : 'Submitting...') : (ar ? 'إرسال للموافقة' : 'Submit for Approval')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
