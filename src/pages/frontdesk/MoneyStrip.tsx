import { CheckCircle2, Hourglass, Wallet, ReceiptText } from 'lucide-react';
import { fmtMoney } from '../../i18n';
import type { Lang } from '../../types';
import type { BoardKpis, CollectedByMethod } from './types';

export interface MoneyStripProps {
  byMethod: CollectedByMethod[];
  kpis: BoardKpis;
  baseCurrency: string;
  lang: Lang;
}

const METHOD_LABEL_EN: Record<string, string> = {
  CASH: 'Cash',
  INSTAPAY: 'InstaPay',
  CARD: 'Card',
  BANK: 'Bank',
  WALLET: 'Wallet',
  OTHER: 'Other',
};

/**
 * Money strip — ONE compact row for the reception dashboard.
 *
 * The three payment states are kept VISIBLY separate on purpose:
 * emerald = collected today, APPROVED payments only (real money);
 * amber   = PENDING approval — shown for awareness, it does NOT reduce
 *           any amount due and must never be read as paid;
 * slate   = what guests still owe + today's posted expenses.
 *
 * Renders props only — no totals are computed here from raw payments.
 */
export default function MoneyStrip({ byMethod, kpis, baseCurrency, lang }: MoneyStripProps) {
  const ar = lang === 'ar';
  const methods = (byMethod ?? []).filter((m) => m.count > 0 || m.amount > 0);

  return (
    <div className="shrink-0 flex gap-2" dir={ar ? 'rtl' : 'ltr'}>
      {/* ===== محصّل اليوم — معتمد فقط (emerald) ===== */}
      <div className="flex-[2] min-w-0 rounded-2xl border-2 border-emerald-500 dark:border-emerald-600 bg-emerald-50/60 dark:bg-emerald-950/40 px-3 py-1.5 shadow-sm">
        <div className="flex items-center gap-1.5">
          <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-700 dark:text-emerald-400" />
          <span className="text-[11px] font-bold text-emerald-700 dark:text-emerald-400">
            {ar ? 'محصّل اليوم — معتمد فقط ✓' : 'Collected today — approved only ✓'}
          </span>
          <span className="text-lg font-black leading-none text-emerald-700 dark:text-emerald-400">
            {fmtMoney(kpis.collectedToday, baseCurrency)}
          </span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1">
          {methods.length === 0 ? (
            <span className="text-[11px] font-semibold text-slate-400 dark:text-slate-500">
              {ar ? 'لا يوجد تحصيل معتمد اليوم' : 'No approved collection today'}
            </span>
          ) : (
            methods.map((m) => (
              <span
                key={m.method}
                className="text-[11px] font-bold bg-white dark:bg-slate-900 text-emerald-800 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-700 rounded-lg px-1.5 py-0.5 whitespace-nowrap"
              >
                {ar ? m.label_ar : (METHOD_LABEL_EN[m.method] ?? m.label_ar)} {fmtMoney(m.amount, baseCurrency)} ({m.count})
              </span>
            ))
          )}
        </div>
      </div>

      {/* ===== معلّق — بانتظار الاعتماد (amber) ===== */}
      <div className="flex-1 min-w-0 rounded-2xl border-2 border-amber-400 dark:border-amber-500 bg-amber-50/60 dark:bg-amber-950/40 px-3 py-1.5 shadow-sm">
        <div className="flex items-center gap-1.5">
          <Hourglass className="w-4 h-4 shrink-0 text-amber-700 dark:text-amber-400" />
          <span className="text-[11px] font-bold text-amber-700 dark:text-amber-400">
            {ar ? 'معلّق — بانتظار الاعتماد ⏳' : 'Pending — awaiting approval ⏳'}
          </span>
        </div>
        <div className="flex items-baseline gap-2">
          <span className="text-lg font-black leading-none text-amber-700 dark:text-amber-400">
            {fmtMoney(kpis.pendingAmount, baseCurrency)}
          </span>
          <span className="text-[11px] font-bold text-amber-700 dark:text-amber-400">
            {kpis.pendingCount} {ar ? 'دفعة' : kpis.pendingCount === 1 ? 'payment' : 'payments'}
          </span>
        </div>
        <div className="text-[11px] font-semibold text-amber-600/80 dark:text-amber-400/80">
          {ar ? 'المعلّق لا يقلّل أي مستحق — ليس تحصيلًا بعد' : 'Pending does NOT reduce any due — not collected yet'}
        </div>
      </div>

      {/* ===== مستحق على النزلاء + مصروفات اليوم (slate/blue) ===== */}
      <div className="flex-1 min-w-0 rounded-2xl border-2 border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 px-3 py-1.5 shadow-sm">
        <div className="flex items-center gap-1.5">
          <Wallet className="w-4 h-4 shrink-0 text-slate-600 dark:text-slate-300" />
          <span className="text-[11px] font-bold text-slate-600 dark:text-slate-300">
            {ar ? 'مستحق على النزلاء' : 'Due from guests'}
          </span>
          <span className="text-lg font-black leading-none text-slate-800 dark:text-slate-100">
            {fmtMoney(kpis.receivablesBase, baseCurrency)}
          </span>
        </div>
        {kpis.expensesToday != null && (
        <div className="mt-1 flex items-center gap-1.5 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
          <ReceiptText className="w-3.5 h-3.5 shrink-0" />
          <span>{ar ? 'مصروفات اليوم' : "Today's expenses"}: {fmtMoney(kpis.expensesToday, baseCurrency)}</span>
        </div>
        )}
      </div>
    </div>
  );
}
