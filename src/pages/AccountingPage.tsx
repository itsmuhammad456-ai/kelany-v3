import React, { useEffect, useState } from 'react';
import { Calculator, RotateCcw, Plus, Lock } from 'lucide-react';
import type { HotelProperty, Lang } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';

export const AccountingPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({
  lang,
  property,
  refreshSignal
}) => {
  const cur = property?.currency || 'EGP';
  const [tab, setTab] = useState<'journals' | 'tb' | 'statements' | 'coa' | 'invoices'>('journals');
  const [coa, setCoa] = useState<Array<{ id: number; code: string; name_ar: string; name_en: string; account_type: string; is_postable: number }>>([]);
  const [periods, setPeriods] = useState<Array<{ id: number; period_name: string; start_date: string; end_date: string; status: string }>>([]);
  const [journals, setJournals] = useState<Array<{ id: number; entry_number: string; entry_date: string; source_module: string; description: string; status: string; total_debit: number; total_credit: number; lines: Array<{ id: number; account_code: string; account_name_ar: string; debit: number; credit: number }> }>>([]);
  const [tb, setTb] = useState<{ accounts: Array<{ id: number; code: string; name_ar: string; account_type: string; total_debit: number; total_credit: number; debit_balance: number; credit_balance: number }>; totals: { total_debit: number; total_credit: number; is_balanced: boolean } } | null>(null);
  const [statements, setStatements] = useState<{ incomeStatement: { totalRevenue: number; totalExpense: number; netIncome: number }; balanceSheet: { totalAssets: number; totalLiabilities: number; totalLiabilitiesAndEquity: number }; cashFlow: { cashInflows: number; cashOutflows: number; netCashFlow: number } } | null>(null);
  const [invoices, setInvoices] = useState<Array<{ id: number; invoice_number: string; guest_name_ar: string; booking_number: string; issue_date: string; total_amount: number; paid_amount: number; status: string }>>([]);

  // Manual Journal form
  const [jeDesc, setJeDesc] = useState('');
  const [jeAcc1, setJeAcc1] = useState<number>(0);
  const [jeAcc2, setJeAcc2] = useState<number>(0);
  const [jeAmt, setJeAmt] = useState('');
  const [msg, setMsg] = useState('');

  const load = async () => {
    const [cRes, jRes, tRes, sRes, iRes] = await Promise.all([
      apiFetch<{ accounts: typeof coa; periods: typeof periods }>('/api/accounting/coa'),
      apiFetch<{ journals: typeof journals }>('/api/accounting/journals'),
      apiFetch<NonNullable<typeof tb>>('/api/accounting/trial-balance'),
      apiFetch<NonNullable<typeof statements>>('/api/accounting/statements'),
      apiFetch<{ invoices: typeof invoices }>('/api/invoices')
    ]);
    setCoa(cRes.accounts);
    setPeriods(cRes.periods);
    const postable = cRes.accounts.filter((a) => a.is_postable);
    if (postable[0] && !jeAcc1) setJeAcc1(postable[0].id);
    if (postable[1] && !jeAcc2) setJeAcc2(postable[1].id);
    setJournals(jRes.journals);
    setTb(tRes);
    setStatements(sRes);
    setInvoices(iRes.invoices);
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const submitManualJournal = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
    try {
      const amt = Number(jeAmt);
      await apiFetch('/api/accounting/journals', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({
          description: jeDesc,
          lines: [
            { accountId: jeAcc1, debit: amt, credit: 0 },
            { accountId: jeAcc2, debit: 0, credit: amt }
          ]
        })
      });
      setJeDesc('');
      setJeAmt('');
      setMsg(lang === 'ar' ? 'تم ترحيل القيد المتوازن بنجاح' : 'Balanced journal posted');
      load();
    } catch (err) {
      setMsg((err as Error).message);
    }
  };

  const reverseEntry = async (id: number) => {
    const reason = prompt(lang === 'ar' ? 'أدخل سبب العكس المحاسبي:' : 'Enter reversal reason:');
    if (!reason) return;
    try {
      await apiFetch(`/api/accounting/journals/${id}/reverse`, {
        method: 'POST',
        body: JSON.stringify({ reason })
      });
      load();
    } catch (err) {
      setMsg((err as Error).message);
    }
  };

  const closePeriod = async (id: number) => {
    await apiFetch(`/api/accounting/periods/${id}/close`, { method: 'POST', body: '{}' });
    load();
  };

  const postableAccounts = coa.filter((a) => a.is_postable);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Calculator className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{lang === 'ar' ? 'النظام المحاسبي العام (GL)' : 'Double-Entry Accounting & General Ledger'}</h2>
        </div>
        <div className="flex flex-wrap gap-1.5 text-xs">
          {(
            [
              ['journals', lang === 'ar' ? 'القيود اليومية' : 'Journals'],
              ['tb', lang === 'ar' ? 'ميزان المراجعة' : 'Trial Balance'],
              ['statements', lang === 'ar' ? 'القوائم المالية' : 'Statements'],
              ['coa', lang === 'ar' ? 'دليل الحسابات والفترات' : 'COA & Periods'],
              ['invoices', lang === 'ar' ? 'الفواتير' : 'Invoices']
            ] as const
          ).map(([k, lbl]) => (
            <button
              key={k}
              onClick={() => setTab(k)}
              className={`px-3 py-1.5 rounded-lg font-bold ${tab === k ? 'bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950' : 'border'}`}
            >
              {lbl}
            </button>
          ))}
        </div>
      </div>

      {msg && <div className="p-2.5 rounded-lg bg-amber-50 text-amber-900 text-xs font-semibold">{msg}</div>}

      {tab === 'journals' && (
        <div className="space-y-4">
          <form onSubmit={submitManualJournal} className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3 grid grid-cols-1 sm:grid-cols-5 gap-2 text-xs">
            <select value={jeAcc1} onChange={(e) => setJeAcc1(Number(e.target.value))} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
              {postableAccounts.map((a) => <option key={a.id} value={a.id}>{lang === 'ar' ? 'مدين:' : 'Dr:'} {a.code} {a.name_ar}</option>)}
            </select>
            <select value={jeAcc2} onChange={(e) => setJeAcc2(Number(e.target.value))} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
              {postableAccounts.map((a) => <option key={a.id} value={a.id}>{lang === 'ar' ? 'دائن:' : 'Cr:'} {a.code} {a.name_ar}</option>)}
            </select>
            <input type="number" step="0.01" min="0.01" value={jeAmt} onChange={(e) => setJeAmt(e.target.value)} placeholder={lang === 'ar' ? 'المبلغ' : 'Amount'} className="px-2.5 py-1.5 rounded border bg-white dark:bg-slate-800" required />
            <input type="text" value={jeDesc} onChange={(e) => setJeDesc(e.target.value)} placeholder={lang === 'ar' ? 'شرح القيد...' : 'Description...'} className="px-2.5 py-1.5 rounded border bg-white dark:bg-slate-800" required />
            <button className="px-3 py-1.5 rounded bg-amber-500 text-slate-950 font-bold flex items-center justify-center gap-1">
              <Plus className="w-3.5 h-3.5" /> {lang === 'ar' ? 'قيد يدوي متوازن' : 'Post Journal'}
            </button>
          </form>

          <div className="space-y-2">
            {journals.map((je) => (
              <div key={je.id} className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3 text-xs space-y-2">
                <div className="flex flex-wrap justify-between items-center">
                  <div>
                    <span className="font-mono font-bold">{je.entry_number}</span> • {je.entry_date} • <span className="text-amber-600">{je.source_module}</span>
                    <div className="text-slate-600 dark:text-slate-300 mt-0.5">{je.description}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="font-bold">{fmtMoney(je.total_debit, cur)}</span>
                    <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${je.status === 'REVERSED' ? 'bg-rose-100 text-rose-700' : 'bg-emerald-100 text-emerald-700'}`}>
                      {je.status}
                    </span>
                    {je.status === 'POSTED' && (
                      <button onClick={() => reverseEntry(je.id)} className="px-2 py-1 rounded border text-[11px] flex items-center gap-1 hover:bg-rose-50">
                        <RotateCcw className="w-3 h-3" /> {lang === 'ar' ? 'عكس القيد' : 'Reverse'}
                      </button>
                    )}
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1 bg-slate-50 dark:bg-slate-800/50 p-2 rounded">
                  {je.lines.map((l) => (
                    <div key={l.id} className="flex justify-between text-[11px]">
                      <span>{l.account_code} — {l.account_name_ar}</span>
                      <span className="font-mono">{l.debit > 0 ? `Dr ${fmtMoney(l.debit, '')}` : `Cr ${fmtMoney(l.credit, '')}`}</span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === 'tb' && tb && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-x-auto">
          <div className="p-3 border-b flex justify-between text-xs font-bold">
            <span>{lang === 'ar' ? 'ميزان المراجعة' : 'Trial Balance'}</span>
            <span className={tb.totals.is_balanced ? 'text-emerald-600' : 'text-rose-600'}>
              {tb.totals.is_balanced ? (lang === 'ar' ? 'متوازن ✓' : 'Balanced ✓') : 'Unbalanced!'}
            </span>
          </div>
          <table className="w-full text-xs">
            <thead className="bg-slate-50 dark:bg-slate-800/70">
              <tr>
                <th className="p-2.5 text-start">{lang === 'ar' ? 'الكود' : 'Code'}</th>
                <th className="p-2.5 text-start">{lang === 'ar' ? 'الحساب' : 'Account'}</th>
                <th className="p-2.5 text-end">{lang === 'ar' ? 'إجمالي مدين' : 'Total Debit'}</th>
                <th className="p-2.5 text-end">{lang === 'ar' ? 'إجمالي دائن' : 'Total Credit'}</th>
                <th className="p-2.5 text-end">{lang === 'ar' ? 'رصيد مدين' : 'Dr Bal'}</th>
                <th className="p-2.5 text-end">{lang === 'ar' ? 'رصيد دائن' : 'Cr Bal'}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {tb.accounts.map((a) => (
                <tr key={a.id}>
                  <td className="p-2.5 font-mono">{a.code}</td>
                  <td className="p-2.5 font-semibold">{a.name_ar}</td>
                  <td className="p-2.5 text-end font-mono">{fmtMoney(a.total_debit, '')}</td>
                  <td className="p-2.5 text-end font-mono">{fmtMoney(a.total_credit, '')}</td>
                  <td className="p-2.5 text-end font-mono">{fmtMoney(a.debit_balance, '')}</td>
                  <td className="p-2.5 text-end font-mono">{fmtMoney(a.credit_balance, '')}</td>
                </tr>
              ))}
            </tbody>
            <tfoot className="bg-slate-100 dark:bg-slate-800 font-extrabold">
              <tr>
                <td colSpan={2} className="p-2.5">{lang === 'ar' ? 'الإجمالي' : 'Totals'}</td>
                <td className="p-2.5 text-end font-mono">{fmtMoney(tb.totals.total_debit, cur)}</td>
                <td className="p-2.5 text-end font-mono">{fmtMoney(tb.totals.total_credit, cur)}</td>
                <td colSpan={2} />
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      {tab === 'statements' && statements && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
          <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-2">
            <h3 className="font-extrabold text-sm border-b pb-2">{lang === 'ar' ? 'قائمة الدخل (الأرباح والخسائر)' : 'Income Statement'}</h3>
            <div className="flex justify-between"><span>{lang === 'ar' ? 'إجمالي الإيرادات' : 'Total Revenue'}</span><strong>{fmtMoney(statements.incomeStatement.totalRevenue, cur)}</strong></div>
            <div className="flex justify-between"><span>{lang === 'ar' ? 'إجمالي المصروفات' : 'Total Expense'}</span><strong>{fmtMoney(statements.incomeStatement.totalExpense, cur)}</strong></div>
            <div className="flex justify-between border-t pt-2 text-sm text-emerald-600"><span>{lang === 'ar' ? 'صافي الدخل' : 'Net Income'}</span><strong>{fmtMoney(statements.incomeStatement.netIncome, cur)}</strong></div>
          </div>
          <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-2">
            <h3 className="font-extrabold text-sm border-b pb-2">{lang === 'ar' ? 'الميزانية العمومية' : 'Balance Sheet'}</h3>
            <div className="flex justify-between"><span>{lang === 'ar' ? 'إجمالي الأصول' : 'Total Assets'}</span><strong>{fmtMoney(statements.balanceSheet.totalAssets, cur)}</strong></div>
            <div className="flex justify-between"><span>{lang === 'ar' ? 'الالتزامات' : 'Liabilities'}</span><strong>{fmtMoney(statements.balanceSheet.totalLiabilities, cur)}</strong></div>
            <div className="flex justify-between border-t pt-2 text-sm"><span>{lang === 'ar' ? 'الالتزامات + حقوق الملكية' : 'Liab. + Equity'}</span><strong>{fmtMoney(statements.balanceSheet.totalLiabilitiesAndEquity, cur)}</strong></div>
          </div>
          <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-2">
            <h3 className="font-extrabold text-sm border-b pb-2">{lang === 'ar' ? 'التدفقات النقدية' : 'Cash Flow'}</h3>
            <div className="flex justify-between text-emerald-600"><span>{lang === 'ar' ? 'التدفقات الداخلة' : 'Inflows'}</span><strong>{fmtMoney(statements.cashFlow.cashInflows, cur)}</strong></div>
            <div className="flex justify-between text-rose-600"><span>{lang === 'ar' ? 'التدفقات الخارجة' : 'Outflows'}</span><strong>{fmtMoney(statements.cashFlow.cashOutflows, cur)}</strong></div>
            <div className="flex justify-between border-t pt-2 text-sm"><span>{lang === 'ar' ? 'صافي التدفق النقدي' : 'Net Cash Flow'}</span><strong>{fmtMoney(statements.cashFlow.netCashFlow, cur)}</strong></div>
          </div>
        </div>
      )}

      {tab === 'coa' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div className="lg:col-span-2 bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 dark:bg-slate-800">
                <tr>
                  <th className="p-2 text-start">{lang === 'ar' ? 'الكود' : 'Code'}</th>
                  <th className="p-2 text-start">{lang === 'ar' ? 'الاسم' : 'Name'}</th>
                  <th className="p-2 text-start">{lang === 'ar' ? 'النوع' : 'Type'}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {coa.map((a) => (
                  <tr key={a.id} className={!a.is_postable ? 'font-bold bg-slate-50/70 dark:bg-slate-800/30' : ''}>
                    <td className="p-2 font-mono">{a.code}</td>
                    <td className="p-2">{lang === 'ar' ? a.name_ar : a.name_en}</td>
                    <td className="p-2">{a.account_type}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-2 text-xs h-fit">
            <h3 className="font-bold text-sm">{lang === 'ar' ? 'الفترات المحاسبية' : 'Fiscal Periods'}</h3>
            {periods.map((p) => (
              <div key={p.id} className="p-2.5 rounded border flex items-center justify-between">
                <div>
                  <div className="font-bold">{p.period_name}</div>
                  <div className="text-[11px] text-slate-500">{p.start_date} → {p.end_date}</div>
                </div>
                {p.status === 'OPEN' ? (
                  <button onClick={() => closePeriod(p.id)} className="px-2.5 py-1 rounded bg-rose-600 text-white font-bold flex items-center gap-1">
                    <Lock className="w-3 h-3" /> {lang === 'ar' ? 'إقفال' : 'Close'}
                  </button>
                ) : (
                  <span className="px-2 py-0.5 rounded bg-slate-200 text-slate-700 font-bold">CLOSED</span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === 'invoices' && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 dark:bg-slate-800">
              <tr>
                <th className="p-2.5 text-start">{lang === 'ar' ? 'رقم الفاتورة' : 'Invoice #'}</th>
                <th className="p-2.5 text-start">{lang === 'ar' ? 'النزيل / الحجز' : 'Guest / Booking'}</th>
                <th className="p-2.5 text-start">{lang === 'ar' ? 'التاريخ' : 'Date'}</th>
                <th className="p-2.5 text-end">{lang === 'ar' ? 'الإجمالي' : 'Total'}</th>
                <th className="p-2.5 text-end">{lang === 'ar' ? 'المدفوع' : 'Paid'}</th>
                <th className="p-2.5 text-start">{lang === 'ar' ? 'الحالة' : 'Status'}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {invoices.map((inv) => (
                <tr key={inv.id}>
                  <td className="p-2.5 font-mono font-bold">{inv.invoice_number}</td>
                  <td className="p-2.5">{inv.guest_name_ar} ({inv.booking_number})</td>
                  <td className="p-2.5">{inv.issue_date}</td>
                  <td className="p-2.5 text-end font-bold">{fmtMoney(inv.total_amount, cur)}</td>
                  <td className="p-2.5 text-end text-emerald-600">{fmtMoney(inv.paid_amount, cur)}</td>
                  <td className="p-2.5 font-bold">{inv.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
