import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle, CalendarClock, CheckCircle2, Loader2, Pencil, Plus,
  Receipt, Undo2, Wallet, X, Zap
} from 'lucide-react';
import type { Lang, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';
import { errMessage } from '../lib/errors';
import { cairoToday } from '../lib/dates';
import { HelpTip } from './HelpTip';
import { MethodButtons, METHOD_OPTIONS, type MethodChoice } from './payments/MethodButtons';
import {
  AccountChoice, accountsFor, currenciesFor, offeredKeys,
  resolveContainerId, usePaymentMethods
} from './payments/paymentHierarchy';

/**
 * Monthly essentials (المصروفات الأساسية الشهرية) — manager board:
 * «فاضل عليك كام الشهر ده» as the big number, per-item expected /
 * actual bill / paid / remaining, due-soon + overdue alerts, and a
 * confirmed-liquidity comparison. Cards only, no dropdowns.
 * Server enforces monthly_essentials.manage on every route; this
 * panel is only rendered for holders of that permission.
 */

type Entry = {
  entryId: number; itemId: number; nameAr: string; kind: string; currency: string;
  department: string; note: string; categoryId: number | null; categoryNameAr: string | null;
  dueDate: string; expectedAmount: number; actualAmount: number | null; difference: number | null;
  dueAmount: number; paidAmount: number; pendingAmount: number; remainingAmount: number;
  status: string; statusAr: string; daysToDue: number; dueSoon: boolean; overdue: boolean;
  payroll: { voucherNumber: string; status: string; netTotal: number } | null;
  payments: Array<{ id: number; voucherNumber: string; amount: number; containerNameAr: string; expenseStatus: string; status: string }>;
};

type MonthView = {
  month: string; baseCurrency: string; entries: Entry[];
  totals: { totalDue: number; totalPaid: number; totalRemaining: number; totalExpected: number };
  alerts: {
    overdue: Array<{ entryId: number; nameAr: string; dueDate: string; remainingAmount: number; currency: string }>;
    dueSoon: Array<{ entryId: number; nameAr: string; dueDate: string; remainingAmount: number; currency: string; daysToDue: number }>;
  };
  liquidity: { confirmedLiquidity: number; remainingAfterEssentials: number; coversRemaining: boolean };
};

type Item = {
  id: number; name_ar: string; kind: string; expected_amount: number; due_day: number;
  currency: string; category_id: number | null; category_name_ar: string | null;
  department: string; note: string; is_active: number | boolean;
};

type Category = { id: number; section: string; name_ar: string };

const STATUS_CLS: Record<string, string> = {
  PAID: 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300',
  PARTIAL: 'bg-sky-100 dark:bg-sky-900/40 text-sky-700 dark:text-sky-300',
  NOT_SET: 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300',
  OVERDUE: 'bg-rose-100 dark:bg-rose-900/40 text-rose-700 dark:text-rose-300',
  DUE: 'bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300',
  UPCOMING: 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
};

const inputCls = 'rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5 text-sm font-bold text-slate-900 dark:text-white w-full';

export const MonthlyEssentialsPanel: React.FC<{
  lang: Lang;
  user: UserSession;
  refreshSignal: number;
}> = ({ lang, user, refreshSignal }) => {
  const ar = lang === 'ar';
  const [month, setMonth] = useState(cairoToday().slice(0, 7));
  const [view, setView] = useState<MonthView | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [loading, setLoading] = useState(false);
  const [msg, setMsg] = useState('');
  const [msgKind, setMsgKind] = useState<'ok' | 'err'>('ok');
  const [payEntry, setPayEntry] = useState<Entry | null>(null);
  const [actualEntry, setActualEntry] = useState<Entry | null>(null);
  const [editItem, setEditItem] = useState<Item | 'new' | null>(null);
  const [showItems, setShowItems] = useState(false);
  const [report, setReport] = useState<Array<{ month: string; totalDue: number; totalPaid: number; totalRemaining: number }> | null>(null);
  const submitGuard = useRef(false);
  const isManager = user.roleCode === 'HOTEL_MANAGER' || user.roleCode === 'SYSTEM_ADMIN';

  const flash = (text: string, kind: 'ok' | 'err' = 'ok') => { setMsg(text); setMsgKind(kind); };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [v, it] = await Promise.all([
        apiFetch<MonthView>(`/api/monthly-essentials?month=${month}`),
        apiFetch<{ items: Item[] }>('/api/monthly-essentials/items')
      ]);
      setView(v);
      setItems(it.items || []);
    } catch (err) {
      flash(errMessage(err), 'err');
    } finally {
      setLoading(false);
    }
  }, [month]);

  useEffect(() => { load(); }, [load, refreshSignal]);

  useEffect(() => {
    apiFetch<{ categories: Category[] }>('/api/expenses/categories')
      .then((r) => setCategories(r.categories || []))
      .catch(() => setCategories([]));
  }, []);

  const baseCur = view?.baseCurrency || 'EGP';

  const reversePayment = async (entry: Entry, paymentId: number) => {
    const reason = window.prompt(ar ? 'سبب عكس الدفعة (10 أحرف على الأقل):' : 'Reversal reason (min 10 chars):');
    if (!reason) return;
    if (submitGuard.current) return;
    submitGuard.current = true;
    try {
      const r = await apiFetch<{ view: MonthView }>(`/api/monthly-essentials/payments/${paymentId}/reverse`, {
        method: 'POST', body: JSON.stringify({ reason }), idempotent: true
      });
      setView(r.view);
      flash(ar ? `اتعكست دفعة «${entry.nameAr}» ورجعت الفلوس لمصدرها` : 'Payment reversed');
    } catch (err) {
      flash(errMessage(err), 'err');
    } finally {
      submitGuard.current = false;
    }
  };

  const loadReport = async () => {
    try {
      const year = month.slice(0, 4);
      const r = await apiFetch<{ months: typeof report }>(`/api/monthly-essentials/report?year=${year}`);
      setReport(r.months || []);
    } catch (err) {
      flash(errMessage(err), 'err');
    }
  };

  return (
    <div className="flex flex-col gap-2 min-h-0">
      <div className="flex items-center gap-2 flex-wrap">
        <h3 className="font-extrabold text-base text-slate-900 dark:text-white flex items-center gap-2">
          <Wallet className="w-5 h-5" style={{ color: '#c9a227' }} />
          {ar ? 'الأساسيات الشهرية' : 'Monthly essentials'}
        </h3>
        <HelpTip
          label="شرح الأساسيات الشهرية"
          text={'بنودك الثابتة كل شهر: إيجار وكهرباء ومرتبات...\nحط لكل بند مبلغه المتوقع ويوم استحقاقه، واللوحة تقولك «فاضل عليك كام».\nالكهرباء: حط تقديري أول الشهر، ولما يوصلك الإيصال دوس «الإيصال الفعلي» وعدّله — الفرق هيظهر.\nالدفع بيتسجل مصروف حقيقي بطريقة الدفع اللي تختارها، والمرتبات بتتاخد من مسير الرواتب المعتمد لوحدها.'}
        />
        <div className="ms-auto flex items-center gap-2 flex-wrap">
          <label className="flex items-center gap-1 text-xs font-bold text-slate-500">
            <CalendarClock className="w-4 h-4" />
            <input type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} className={inputCls} style={{ width: 'auto' }} />
          </label>
          <button onClick={() => setShowItems((v) => !v)} className="px-3 py-1.5 rounded-lg border font-bold text-xs cursor-pointer" style={{ borderColor: '#c9a227', color: '#8a6d1a' }}>
            {ar ? 'بنودي الأساسية' : 'My items'}
          </button>
          <button onClick={() => (report ? setReport(null) : loadReport())} className="px-3 py-1.5 rounded-lg border font-bold text-xs cursor-pointer border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200">
            {ar ? `تقرير ${month.slice(0, 4)}` : 'Year report'}
          </button>
        </div>
      </div>

      {msg && (
        <div className={`rounded-lg px-3 py-1.5 text-xs font-bold flex items-center gap-2 ${msgKind === 'err' ? 'bg-rose-50 dark:bg-rose-900/20 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-900' : 'bg-emerald-50 dark:bg-emerald-900/20 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-900'}`}>
          {msgKind === 'err' ? <AlertTriangle className="w-4 h-4 shrink-0" /> : <CheckCircle2 className="w-4 h-4 shrink-0" />}
          <span className="flex-1">{msg}</span>
          <button onClick={() => setMsg('')} className="cursor-pointer shrink-0"><X className="w-4 h-4" /></button>
        </div>
      )}

      {loading && !view ? (
        <div className="flex items-center gap-2 text-sm font-bold text-slate-500 py-6 justify-center">
          <Loader2 className="w-5 h-5 animate-spin" /> {ar ? 'بنجهّز أساسيات الشهر...' : 'Loading...'}
        </div>
      ) : view && (
        <>
          {/* ===== «فاضل عليك كام الشهر ده» ===== */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
            <div className="rounded-2xl px-4 py-3 text-white col-span-2 lg:col-span-1" style={{ background: '#0d2a45' }}>
              <div className="text-xs font-bold opacity-80">{ar ? 'فاضل عليك كام الشهر ده؟' : 'Still owed this month'}</div>
              <div className="font-mono font-black text-3xl leading-tight">{fmtMoney(view.totals.totalRemaining, baseCur)}</div>
            </div>
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-3">
              <div className="text-xs font-bold text-slate-500">{ar ? 'إجمالي الأساسيات' : 'Total essentials'}</div>
              <div className="font-mono font-black text-xl text-slate-900 dark:text-white">{fmtMoney(view.totals.totalDue, baseCur)}</div>
              <div className="text-[11px] font-bold text-slate-400">{ar ? `المتوقع: ${fmtMoney(view.totals.totalExpected, baseCur)}` : ''}</div>
            </div>
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-3">
              <div className="text-xs font-bold text-slate-500">{ar ? 'المدفوع' : 'Paid'}</div>
              <div className="font-mono font-black text-xl text-emerald-600 dark:text-emerald-400">{fmtMoney(view.totals.totalPaid, baseCur)}</div>
            </div>
            <div className="rounded-2xl border px-4 py-3 bg-white dark:bg-slate-900" style={{ borderColor: view.liquidity.coversRemaining ? '#a7f3d0' : '#fecdd3' }}>
              <div className="text-xs font-bold text-slate-500">{ar ? 'السيولة المؤكدة' : 'Confirmed liquidity'}</div>
              <div className="font-mono font-black text-xl text-slate-900 dark:text-white">{fmtMoney(view.liquidity.confirmedLiquidity, baseCur)}</div>
              <div className={`text-[11px] font-bold ${view.liquidity.coversRemaining ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                {view.totals.totalRemaining <= 0
                  ? (ar ? 'لسه مفيش مبالغ مدخلة أو مفيش فاضل — دخّل بنودك عشان الرقم يبقى حقيقي' : 'No amounts entered yet, or nothing remaining')
                  : view.liquidity.coversRemaining
                    ? (ar ? `تكفي الفاضل ويتبقى ${fmtMoney(view.liquidity.remainingAfterEssentials, baseCur)}` : 'Covers the remainder')
                    : (ar ? `لا تكفي الفاضل — ناقص ${fmtMoney(-view.liquidity.remainingAfterEssentials, baseCur)}` : 'Does not cover the remainder')}
              </div>
            </div>
          </div>

          {(view.alerts.overdue.length > 0 || view.alerts.dueSoon.length > 0) && (
            <div className="flex flex-col gap-1">
              {view.alerts.overdue.map((a) => (
                <div key={`o-${a.entryId}`} className="rounded-lg px-3 py-1.5 text-xs font-bold bg-rose-50 dark:bg-rose-900/20 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-900 flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  {ar ? `متأخر: «${a.nameAr}» كان استحقاقه ${a.dueDate} وفاضل عليه ${fmtMoney(a.remainingAmount, a.currency)}` : `Overdue: ${a.nameAr}`}
                </div>
              ))}
              {view.alerts.dueSoon.map((a) => (
                <div key={`s-${a.entryId}`} className="rounded-lg px-3 py-1.5 text-xs font-bold bg-amber-50 dark:bg-amber-900/20 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-900 flex items-center gap-2">
                  <CalendarClock className="w-4 h-4 shrink-0" />
                  {ar ? `قرب الاستحقاق: «${a.nameAr}» يوم ${a.dueDate} (${a.daysToDue === 0 ? 'النهاردة' : `بعد ${a.daysToDue} يوم`}) — فاضل ${fmtMoney(a.remainingAmount, a.currency)}` : `Due soon: ${a.nameAr}`}
                </div>
              ))}
            </div>
          )}

          {report && (
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3">
              <div className="font-extrabold text-sm text-slate-900 dark:text-white mb-2">{ar ? `تقرير سنة ${month.slice(0, 4)} — أساسيات/مدفوع/فاضل` : 'Year report'}</div>
              {report.length === 0 ? (
                <div className="text-xs font-bold text-slate-500">{ar ? 'لسه مفيش شهور مفتوحة السنة دي' : 'No months yet'}</div>
              ) : (
                <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-2">
                  {report.map((m) => (
                    <button key={m.month} onClick={() => setMonth(m.month)} className="rounded-xl border border-slate-200 dark:border-slate-800 px-3 py-2 text-start cursor-pointer hover:border-amber-400">
                      <div className="font-black text-sm text-slate-900 dark:text-white">{m.month}</div>
                      <div className="text-[11px] font-bold text-slate-500">{ar ? 'أساسيات' : 'Due'}: {fmtMoney(m.totalDue, baseCur)}</div>
                      <div className="text-[11px] font-bold text-emerald-600 dark:text-emerald-400">{ar ? 'مدفوع' : 'Paid'}: {fmtMoney(m.totalPaid, baseCur)}</div>
                      <div className="text-[11px] font-bold text-rose-600 dark:text-rose-400">{ar ? 'فاضل' : 'Left'}: {fmtMoney(m.totalRemaining, baseCur)}</div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {showItems && (
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3 flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <div className="font-extrabold text-sm text-slate-900 dark:text-white">{ar ? 'بنودي الأساسية (تتكرر كل شهر)' : 'Recurring items'}</div>
                <button onClick={() => setEditItem('new')} className="ms-auto px-3 py-1.5 rounded-lg font-bold text-xs text-white flex items-center gap-1 cursor-pointer" style={{ background: '#0d2a45' }}>
                  <Plus className="w-4 h-4" /> {ar ? 'بند جديد' : 'New item'}
                </button>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
                {items.map((i) => (
                  <div key={i.id} className={`rounded-xl border px-3 py-2 ${i.is_active ? 'border-slate-200 dark:border-slate-800' : 'border-slate-200 dark:border-slate-800 opacity-50'}`}>
                    <div className="flex items-center gap-2">
                      <span className="font-black text-sm text-slate-900 dark:text-white">{i.name_ar}</span>
                      {!i.is_active && <span className="text-[10px] font-black px-1.5 py-0.5 rounded bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300">{ar ? 'موقوف' : 'Off'}</span>}
                      <button onClick={() => setEditItem(i)} className="ms-auto p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer" aria-label={ar ? `تعديل ${i.name_ar}` : 'Edit'}>
                        <Pencil className="w-4 h-4 text-slate-500" />
                      </button>
                    </div>
                    <div className="text-[11px] font-bold text-slate-500">
                      {ar ? 'متوقع' : 'Expected'}: {fmtMoney(Number(i.expected_amount), i.currency)} — {ar ? `استحقاق يوم ${i.due_day}` : `due day ${i.due_day}`}
                      {i.category_name_ar ? ` — ${i.category_name_ar}` : (ar ? ' — من غير فئة مصروف' : '')}
                    </div>
                    {Number(i.expected_amount) === 0 && (
                      <div className="text-[11px] font-bold text-amber-600 dark:text-amber-400">{ar ? 'لسه من غير مبلغ — دوس القلم وحط مبلغك' : 'No amount yet'}</div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* ===== Entry cards ===== */}
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2">
            {view.entries.map((e) => {
              const pct = e.dueAmount > 0 ? Math.min(100, Math.round((e.paidAmount / e.dueAmount) * 100)) : 0;
              return (
                <div key={e.entryId} className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3 flex flex-col gap-1.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-black text-slate-900 dark:text-white flex items-center gap-1">
                      {e.kind === 'ELECTRICITY' && <Zap className="w-4 h-4 text-amber-500" />}
                      {e.nameAr}
                    </span>
                    <span className={`text-[10px] font-black px-1.5 py-0.5 rounded ${STATUS_CLS[e.status] || STATUS_CLS.UPCOMING}`}>{e.statusAr}</span>
                    <span className="ms-auto text-[11px] font-bold text-slate-500">{ar ? 'الاستحقاق' : 'Due'}: {e.dueDate}</span>
                  </div>
                  <div className="text-xs font-bold text-slate-600 dark:text-slate-300 flex flex-col gap-0.5">
                    <span>{ar ? 'المتوقع' : 'Expected'}: {fmtMoney(e.expectedAmount, e.currency)}
                      {e.actualAmount !== null && (
                        <> — {ar ? 'الفعلي (الإيصال)' : 'Actual'}: <b>{fmtMoney(e.actualAmount, e.currency)}</b>
                          {e.difference !== null && e.difference !== 0 && (
                            <span className={e.difference > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}>
                              {' '}({e.difference > 0 ? '+' : ''}{fmtMoney(e.difference, e.currency)})
                            </span>
                          )}
                        </>
                      )}
                    </span>
                    <span>{ar ? 'المدفوع' : 'Paid'}: <b className="text-emerald-600 dark:text-emerald-400">{fmtMoney(e.paidAmount, e.currency)}</b>
                      {e.pendingAmount > 0 && <span className="text-amber-600 dark:text-amber-400"> — {ar ? `معلّق بانتظار الاعتماد: ${fmtMoney(e.pendingAmount, e.currency)}` : ''}</span>}
                    </span>
                    <span className="text-sm">{ar ? 'فاضل' : 'Left'}: <b className={e.remainingAmount > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}>{fmtMoney(e.remainingAmount, e.currency)}</b></span>
                    {e.kind === 'PAYROLL' && (
                      <span className="text-[11px] text-slate-500">
                        {e.payroll
                          ? (ar ? `من مسير الرواتب ${e.payroll.voucherNumber} (${e.payroll.status === 'PAID' ? 'اتصرف' : 'معتمد — لسه ما اتصرفش'})` : e.payroll.voucherNumber)
                          : (ar ? 'لسه مفيش مسير رواتب معتمد للشهر ده — أول ما يتعتمد هيظهر هنا لوحده' : 'No approved payroll run yet')}
                      </span>
                    )}
                    {e.note && <span className="text-[11px] text-slate-400">{e.note}</span>}
                  </div>
                  <div className="h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                    <div className="h-full rounded-full" style={{ width: `${pct}%`, background: pct >= 100 ? '#059669' : '#c9a227' }} />
                  </div>
                  {e.payments.filter((p) => p.status === 'PAID').map((p) => (
                    <div key={p.id} className="flex items-center gap-2 text-[11px] font-bold text-slate-500">
                      <Receipt className="w-3.5 h-3.5" />
                      <span>{p.voucherNumber} — {fmtMoney(p.amount, e.currency)} — {p.containerNameAr}{p.expenseStatus === 'PENDING_APPROVAL' ? (ar ? ' (بانتظار الاعتماد)' : '') : ''}</span>
                      {isManager && p.expenseStatus === 'APPROVED' && (
                        <button onClick={() => reversePayment(e, p.id)} className="ms-auto flex items-center gap-1 text-rose-600 dark:text-rose-400 cursor-pointer hover:underline">
                          <Undo2 className="w-3.5 h-3.5" /> {ar ? 'عكس' : 'Reverse'}
                        </button>
                      )}
                    </div>
                  ))}
                  {e.kind !== 'PAYROLL' && (
                    <div className="flex gap-2 mt-auto pt-1">
                      <button
                        onClick={() => setPayEntry(e)}
                        disabled={e.remainingAmount <= 0}
                        className="flex-1 px-3 py-2 rounded-xl font-black text-sm text-white cursor-pointer disabled:opacity-40"
                        style={{ background: '#0d2a45' }}
                      >
                        {ar ? 'ادفع' : 'Pay'}
                      </button>
                      <button
                        onClick={() => setActualEntry(e)}
                        className="flex-1 px-3 py-2 rounded-xl font-black text-sm border cursor-pointer"
                        style={{ borderColor: '#c9a227', color: '#8a6d1a' }}
                      >
                        {e.kind === 'ELECTRICITY' ? (ar ? 'الإيصال الفعلي' : 'Actual bill') : (ar ? 'المبلغ الفعلي' : 'Actual amount')}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {view.entries.length === 0 && (
            <div className="text-sm font-bold text-slate-500 text-center py-6">
              {ar ? 'مفيش بنود مفعلة — افتح «بنودي الأساسية» وفعّل بنودك وحط مبالغها' : 'No active items'}
            </div>
          )}
        </>
      )}

      {payEntry && (
        <PayModal
          ar={ar} entry={payEntry}
          onClose={() => setPayEntry(null)}
          onDone={(v, text) => { setView(v); setPayEntry(null); flash(text); }}
          onError={(text) => flash(text, 'err')}
        />
      )}
      {actualEntry && (
        <ActualModal
          ar={ar} entry={actualEntry}
          onClose={() => setActualEntry(null)}
          onDone={(v, text) => { setView(v); setActualEntry(null); flash(text); }}
          onError={(text) => flash(text, 'err')}
        />
      )}
      {editItem && (
        <ItemModal
          ar={ar} item={editItem === 'new' ? null : editItem} categories={categories} baseCur={baseCur}
          onClose={() => setEditItem(null)}
          onDone={async (text) => { setEditItem(null); flash(text); await load(); }}
          onError={(text) => flash(text, 'err')}
        />
      )}
    </div>
  );
};

const ModalShell: React.FC<{ title: string; onClose: () => void; children: React.ReactNode }> = ({ title, onClose, children }) => (
  <div className="fixed inset-0 z-50 bg-black/50 flex items-end sm:items-center justify-center p-2" onClick={onClose}>
    <div
      className="bg-white dark:bg-slate-900 rounded-2xl w-full max-w-md max-h-[92vh] overflow-y-auto p-4 flex flex-col gap-3"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-center gap-2">
        <h4 className="font-black text-slate-900 dark:text-white">{title}</h4>
        <button onClick={onClose} className="ms-auto p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer" aria-label="إغلاق">
          <X className="w-5 h-5 text-slate-500" />
        </button>
      </div>
      {children}
    </div>
  </div>
);

const PayModal: React.FC<{
  ar: boolean; entry: Entry;
  onClose: () => void; onDone: (v: MonthView, text: string) => void; onError: (t: string) => void;
}> = ({ ar, entry, onClose, onDone, onError }) => {
  const collectable = Math.max(0, entry.remainingAmount - entry.pendingAmount);
  const [amount, setAmount] = useState(String(collectable || ''));
  // Payment hierarchy: طريقة الدفع only (نقدي first/default) in the
  // entry currency; account resolves internally from the endpoint.
  const { methods: payMethods, error: payMethodsError } = usePaymentMethods('GENERAL');
  const [methodKey, setMethodKey] = useState('CASH');
  const [chosenAccountId, setChosenAccountId] = useState<number | null>(null);
  const containerId = resolveContainerId(payMethods, methodKey, entry.currency, chosenAccountId);
  const methodOptions = offeredKeys(payMethods)
    .filter((k) => k !== 'CARD' && k !== 'CORPORATE_AR'
      && currenciesFor(payMethods, k).includes(entry.currency.toUpperCase()));
  const [busy, setBusy] = useState(false);
  const guard = useRef(false);

  const submit = async () => {
    if (guard.current) return;
    const amt = Number(amount);
    if (!amt || amt <= 0) { onError(ar ? 'حط مبلغ الدفع الأول' : 'Enter the amount'); return; }
    if (!containerId) { onError(ar ? `طريقة الدفع دي مش متاحة بعملة ${entry.currency} — اختر طريقة تانية` : 'This method is not available in this currency'); return; }
    guard.current = true;
    setBusy(true);
    try {
      const r = await apiFetch<{ payment: { voucherNumber: string; journalNumber: string | null }; view: MonthView }>(
        `/api/monthly-essentials/entries/${entry.entryId}/pay`,
        { method: 'POST', body: JSON.stringify({ amount: amt, containerId }), idempotent: true }
      );
      onDone(r.view, r.payment.journalNumber
        ? (ar ? `اتدفع ${fmtMoney(amt, entry.currency)} من «${entry.nameAr}» — سند ${r.payment.voucherNumber}` : 'Paid')
        : (ar ? `اتسجل الدفع بسند ${r.payment.voucherNumber} وبانتظار اعتماد المدير` : 'Recorded, awaiting approval'));
    } catch (err) {
      onError(errMessage(err));
    } finally {
      guard.current = false;
      setBusy(false);
    }
  };

  return (
    <ModalShell title={ar ? `دفع «${entry.nameAr}» — فاضل ${fmtMoney(entry.remainingAmount, entry.currency)}` : `Pay ${entry.nameAr}`} onClose={onClose}>
      <label className="flex flex-col gap-1 text-xs font-black text-slate-600 dark:text-slate-300">
        {ar ? 'مبلغ الدفع (ممكن جزئي)' : 'Amount (partial allowed)'}
        <input type="number" inputMode="decimal" min="0" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} className={inputCls} />
      </label>
      <div className="flex flex-col gap-1">
        <span className="text-xs font-black text-slate-600 dark:text-slate-300">{ar ? 'طريقة الدفع' : 'Payment method'}</span>
        <MethodButtons
          value={{ key: methodKey as MethodChoice['key'], method: (METHOD_OPTIONS.find((o) => o.key === methodKey)?.method || 'CASH') as MethodChoice['method'], containerKind: null }}
          onPick={(c) => { setMethodKey(c.key || 'CASH'); setChosenAccountId(null); }}
          ar={ar}
          options={payMethods ? methodOptions : ['CASH']}
        />
        <AccountChoice methodKey={methodKey} accounts={accountsFor(payMethods, methodKey, entry.currency)}
          value={containerId} onChange={setChosenAccountId} ar={ar} className="mt-1" />
        {payMethodsError && <span className="text-xs font-bold text-rose-600">{ar ? 'تعذّر تحميل طرق الدفع — اقفل النافذة وافتحها تاني.' : 'Could not load payment methods.'}</span>}
        {payMethods && !containerId && <span className="text-xs font-bold text-rose-600">{ar ? `طريقة الدفع دي مش متاحة بعملة ${entry.currency} — اختر طريقة تانية، أو خلّي المدير يربط حساب بيها من الإعدادات.` : 'This method is not available in this currency.'}</span>}
      </div>
      <button onClick={submit} disabled={busy || !containerId} className="px-4 py-2.5 rounded-xl font-black text-white cursor-pointer disabled:opacity-50 flex items-center justify-center gap-2" style={{ background: '#0d2a45' }}>
        {busy && <Loader2 className="w-4 h-4 animate-spin" />}
        {ar ? 'تأكيد الدفع' : 'Confirm payment'}
      </button>
    </ModalShell>
  );
};

const ActualModal: React.FC<{
  ar: boolean; entry: Entry;
  onClose: () => void; onDone: (v: MonthView, text: string) => void; onError: (t: string) => void;
}> = ({ ar, entry, onClose, onDone, onError }) => {
  const [amount, setAmount] = useState(entry.actualAmount !== null ? String(entry.actualAmount) : '');
  const [busy, setBusy] = useState(false);
  const guard = useRef(false);

  const submit = async (clear: boolean) => {
    if (guard.current) return;
    guard.current = true;
    setBusy(true);
    try {
      const r = await apiFetch<{ view: MonthView }>(`/api/monthly-essentials/entries/${entry.entryId}/actual`, {
        method: 'PUT',
        body: JSON.stringify({ actualAmount: clear ? null : Number(amount) })
      });
      onDone(r.view, clear
        ? (ar ? `رجع «${entry.nameAr}» للمبلغ التقديري` : 'Back to estimate')
        : (ar ? `اتسجل الفعلي لبند «${entry.nameAr}»: ${fmtMoney(Number(amount), entry.currency)}` : 'Actual saved'));
    } catch (err) {
      onError(errMessage(err));
    } finally {
      guard.current = false;
      setBusy(false);
    }
  };

  return (
    <ModalShell title={ar ? `المبلغ الفعلي — «${entry.nameAr}»` : `Actual — ${entry.nameAr}`} onClose={onClose}>
      <div className="text-xs font-bold text-slate-500">
        {ar ? `التقديري أول الشهر كان ${fmtMoney(entry.expectedAmount, entry.currency)} — حط مبلغ الإيصال الحقيقي والفرق هيظهر في الكارت.` : `Estimate was ${fmtMoney(entry.expectedAmount, entry.currency)}`}
      </div>
      <label className="flex flex-col gap-1 text-xs font-black text-slate-600 dark:text-slate-300">
        {ar ? 'مبلغ الإيصال الفعلي' : 'Actual bill amount'}
        <input type="number" inputMode="decimal" min="0" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} className={inputCls} />
      </label>
      <button onClick={() => submit(false)} disabled={busy || amount === ''} className="px-4 py-2.5 rounded-xl font-black text-white cursor-pointer disabled:opacity-50" style={{ background: '#0d2a45' }}>
        {ar ? 'حفظ الفعلي' : 'Save actual'}
      </button>
      {entry.actualAmount !== null && (
        <button onClick={() => submit(true)} disabled={busy} className="px-4 py-2 rounded-xl font-black text-sm border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 cursor-pointer disabled:opacity-50">
          {ar ? 'مسح الفعلي والرجوع للتقديري' : 'Clear actual'}
        </button>
      )}
    </ModalShell>
  );
};

const ItemModal: React.FC<{
  ar: boolean; item: Item | null; categories: Category[]; baseCur: string;
  onClose: () => void; onDone: (text: string) => void; onError: (t: string) => void;
}> = ({ ar, item, categories, baseCur, onClose, onDone, onError }) => {
  const [nameAr, setNameAr] = useState(item?.name_ar || '');
  const [kind, setKind] = useState(item?.kind || 'GENERAL');
  const [expected, setExpected] = useState(item ? String(Number(item.expected_amount)) : '');
  const [dueDay, setDueDay] = useState(item?.due_day || 1);
  const [currency, setCurrency] = useState(item?.currency || baseCur);
  const [categoryId, setCategoryId] = useState<number | null>(item?.category_id ?? null);
  const [department, setDepartment] = useState(item?.department || '');
  const [note, setNote] = useState(item?.note || '');
  const [isActive, setIsActive] = useState(item ? Boolean(item.is_active) : true);
  const [busy, setBusy] = useState(false);
  const guard = useRef(false);

  const submit = async () => {
    if (guard.current) return;
    if (!nameAr.trim()) { onError(ar ? 'اسم البند مطلوب' : 'Name required'); return; }
    guard.current = true;
    setBusy(true);
    try {
      const body = {
        nameAr: nameAr.trim(), kind, expectedAmount: Number(expected || 0), dueDay,
        currency, categoryId, department, note, isActive
      };
      if (item) {
        await apiFetch(`/api/monthly-essentials/items/${item.id}`, { method: 'PUT', body: JSON.stringify(body) });
        onDone(ar ? `اتعدّل بند «${nameAr.trim()}» — بيُطبق من الشهر الجديد` : 'Item updated');
      } else {
        await apiFetch('/api/monthly-essentials/items', { method: 'POST', body: JSON.stringify(body), idempotent: true });
        onDone(ar ? `اتضاف بند «${nameAr.trim()}» لأساسياتك الشهرية` : 'Item added');
      }
    } catch (err) {
      onError(errMessage(err));
    } finally {
      guard.current = false;
      setBusy(false);
    }
  };

  const cardBtn = (active: boolean) =>
    `rounded-xl border-2 px-3 py-2 text-sm font-black cursor-pointer ${active ? 'border-amber-500 bg-amber-50 dark:bg-amber-900/20 text-slate-900 dark:text-white' : 'border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300'}`;

  return (
    <ModalShell title={item ? (ar ? `تعديل بند «${item.name_ar}»` : 'Edit item') : (ar ? 'بند أساسي جديد' : 'New item')} onClose={onClose}>
      <label className="flex flex-col gap-1 text-xs font-black text-slate-600 dark:text-slate-300">
        {ar ? 'اسم البند' : 'Name'}
        <input value={nameAr} onChange={(e) => setNameAr(e.target.value)} className={inputCls} placeholder={ar ? 'مثال: إيجار' : 'e.g. Rent'} />
      </label>
      <div className="flex flex-col gap-1">
        <span className="text-xs font-black text-slate-600 dark:text-slate-300">{ar ? 'نوع البند' : 'Kind'}</span>
        <div className="grid grid-cols-3 gap-2">
          <button onClick={() => setKind('GENERAL')} className={cardBtn(kind === 'GENERAL')}>{ar ? 'عادي' : 'General'}</button>
          <button onClick={() => setKind('ELECTRICITY')} className={cardBtn(kind === 'ELECTRICITY')}>{ar ? 'كهرباء' : 'Electricity'}</button>
          <button onClick={() => setKind('PAYROLL')} className={cardBtn(kind === 'PAYROLL')}>{ar ? 'مرتبات' : 'Salaries'}</button>
        </div>
        {kind === 'PAYROLL' && <span className="text-[11px] font-bold text-slate-500">{ar ? 'المرتبات بتتاخد من مسير رواتب الشهر المعتمد — مش هتدفعها من هنا' : ''}</span>}
        {kind === 'ELECTRICITY' && <span className="text-[11px] font-bold text-slate-500">{ar ? 'المبلغ المتوقع تقديري، وبتعدّله بمبلغ الإيصال كل شهر' : ''}</span>}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <label className="flex flex-col gap-1 text-xs font-black text-slate-600 dark:text-slate-300">
          {ar ? 'المبلغ المتوقع شهريًا' : 'Expected monthly'}
          <input type="number" inputMode="decimal" min="0" step="0.01" value={expected} onChange={(e) => setExpected(e.target.value)} className={inputCls} />
        </label>
        <label className="flex flex-col gap-1 text-xs font-black text-slate-600 dark:text-slate-300">
          {ar ? 'يوم الاستحقاق (1-31)' : 'Due day'}
          <input type="number" min="1" max="31" value={dueDay} onChange={(e) => setDueDay(Number(e.target.value))} className={inputCls} />
        </label>
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-xs font-black text-slate-600 dark:text-slate-300">{ar ? 'العملة' : 'Currency'}</span>
        <div className="flex gap-2 flex-wrap">
          {[baseCur, 'USD', 'EUR', 'SAR', 'AED', 'GBP'].filter((c, i, a) => a.indexOf(c) === i).map((c) => (
            <button key={c} onClick={() => setCurrency(c)} className={cardBtn(currency === c)}>{c}</button>
          ))}
        </div>
        {currency !== baseCur && <span className="text-[11px] font-bold text-amber-600 dark:text-amber-400">{ar ? `تنبيه: الدفع من اللوحة بالعملة الأساسية (${baseCur}) فقط — البند ده للمتابعة بس` : ''}</span>}
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-xs font-black text-slate-600 dark:text-slate-300">{ar ? 'فئة المصروف (الحساب اللي بيترحّل عليه الدفع)' : 'Expense category'}</span>
        <div className="grid grid-cols-2 gap-2 max-h-40 overflow-y-auto">
          <button onClick={() => setCategoryId(null)} className={cardBtn(categoryId === null)}>{ar ? 'من غير فئة (لاحقًا)' : 'None yet'}</button>
          {categories.map((c) => (
            <button key={c.id} onClick={() => setCategoryId(c.id)} className={cardBtn(categoryId === c.id)}>{c.name_ar}</button>
          ))}
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <label className="flex flex-col gap-1 text-xs font-black text-slate-600 dark:text-slate-300">
          {ar ? 'القسم (اختياري)' : 'Department'}
          <input value={department} onChange={(e) => setDepartment(e.target.value)} className={inputCls} />
        </label>
        <label className="flex flex-col gap-1 text-xs font-black text-slate-600 dark:text-slate-300">
          {ar ? 'ملحوظة' : 'Note'}
          <input value={note} onChange={(e) => setNote(e.target.value)} className={inputCls} />
        </label>
      </div>
      <button onClick={() => setIsActive((v) => !v)} className={cardBtn(isActive)}>
        {isActive ? (ar ? 'البند مفعّل — دوس للإيقاف' : 'Active') : (ar ? 'البند موقوف — دوس للتفعيل' : 'Off')}
      </button>
      <button onClick={submit} disabled={busy} className="px-4 py-2.5 rounded-xl font-black text-white cursor-pointer disabled:opacity-50 flex items-center justify-center gap-2" style={{ background: '#0d2a45' }}>
        {busy && <Loader2 className="w-4 h-4 animate-spin" />}
        {item ? (ar ? 'حفظ التعديل' : 'Save') : (ar ? 'إضافة البند' : 'Add item')}
      </button>
    </ModalShell>
  );
};
