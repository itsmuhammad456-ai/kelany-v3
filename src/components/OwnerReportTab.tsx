import React, { useEffect, useMemo, useState } from 'react';
import { Download, Printer, Save, Eye, RefreshCw } from 'lucide-react';
import type { HotelProperty, Lang } from '../types';
import { fmtMoney } from '../i18n';
import { HelpTip } from './HelpTip';
import { HELP } from '../lib/helpTexts';
import { PrintModal } from './PrintModal';
import { ModalShell, btnNavy, btnGold, btnGhost, errMessage } from './HrShared';
import {
  downloadOwnerExcel, fetchOwnerReport, fetchOwnerSnapshot, fetchOwnerSnapshots,
  saveOwnerSnapshotApi,
  type OwnerPeriodKind, type OwnerReportData, type OwnerSnapshot
} from '../lib/ownerReport';

/**
 * Owner/partner periodic report tab (migration 065) — inside the
 * profit-distribution page, visible only with owner_reports.view
 * (owner/manager). Every total shows its breakdown equation beneath
 * it; the reconciliation strip proves the numbers against the GL
 * (breakdowns, trial balance, closed-period 3102, partner 2305).
 */

function monthRangeOf(ym: string): { start: string; end: string } {
  const [y, m] = ym.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { start: `${ym}-01`, end: `${ym}-${String(last).padStart(2, '0')}` };
}
function quarterRangeOf(yq: string): { start: string; end: string } {
  const [y, q] = yq.split('-Q').map(Number);
  const first = (q - 1) * 3 + 1;
  const start = monthRangeOf(`${y}-${String(first).padStart(2, '0')}`).start;
  const end = monthRangeOf(`${y}-${String(first + 2).padStart(2, '0')}`).end;
  return { start, end };
}
function currentMonth(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
function currentQuarter(): string {
  const d = new Date();
  return `${d.getFullYear()}-Q${Math.floor(d.getMonth() / 3) + 1}`;
}

const deltaText = (d: { amount: number; pct: number | null }, money: (n: number) => string): string => {
  const sign = d.amount > 0 ? '+' : '';
  const pct = d.pct === null ? ' (السابقة صفر)' : ` (${sign}${d.pct}٪)`;
  return `${sign}${money(d.amount)}${pct}`;
};

export const OwnerReportTab: React.FC<{
  lang: Lang;
  property: HotelProperty | null;
  currency: string;
}> = ({ lang, property, currency }) => {
  const ar = lang === 'ar';
  const [kind, setKind] = useState<OwnerPeriodKind>('month');
  const [month, setMonth] = useState(currentMonth());
  const [quarter, setQuarter] = useState(currentQuarter());
  const [customStart, setCustomStart] = useState(monthRangeOf(currentMonth()).start);
  const [customEnd, setCustomEnd] = useState(monthRangeOf(currentMonth()).end);
  const [report, setReport] = useState<OwnerReportData | null>(null);
  const [storedLabel, setStoredLabel] = useState('');
  const [snapshots, setSnapshots] = useState<OwnerSnapshot[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [printOpen, setPrintOpen] = useState(false);
  const [snapshotsOpen, setSnapshotsOpen] = useState(false);

  const range = useMemo(() => {
    if (kind === 'month') return monthRangeOf(month);
    if (kind === 'quarter') return quarterRangeOf(quarter);
    return { start: customStart, end: customEnd };
  }, [kind, month, quarter, customStart, customEnd]);

  const money = (n: number) => fmtMoney(n, report?.currency || currency);

  const load = async () => {
    if (!range.start || !range.end) return;
    setLoading(true);
    setError('');
    try {
      const [rep, snaps] = await Promise.all([
        fetchOwnerReport(kind, range.start, range.end),
        fetchOwnerSnapshots().catch(() => ({ snapshots: [] as OwnerSnapshot[] }))
      ]);
      setReport(rep);
      setStoredLabel('');
      setSnapshots(snaps.snapshots || []);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, [kind, range.start, range.end]);

  const saveSnapshot = async () => {
    setBusy(true); setMsg(''); setError('');
    try {
      const r = await saveOwnerSnapshotApi(kind, range.start, range.end);
      setMsg(ar
        ? `اتحفظ ملخص «${r.snapshot.label_ar}»${r.alreadyExisted ? ' (اتحدّث بأرقام اليوم)' : ''} — هتلاقيه في «الملخصات المحفوظة». والملخص الشهري بيتحفظ تلقائيًا أول كل شهر عن الشهر اللي فات.`
        : `Saved summary “${r.snapshot.label_ar}”.`);
      const snaps = await fetchOwnerSnapshots();
      setSnapshots(snaps.snapshots || []);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const openSnapshot = async (id: number) => {
    setBusy(true); setError('');
    try {
      const r = await fetchOwnerSnapshot(id);
      setReport(r.report);
      setStoredLabel(r.snapshot.label_ar);
      setSnapshotsOpen(false);
      setMsg(ar
        ? `ده ملخص محفوظ «${r.snapshot.label_ar}» (${r.snapshot.source === 'SCHEDULED' ? 'تلقائي شهري' : 'حفظ يدوي'}) — أرقامه ثابتة كما حُسبت وقت الحفظ، مش أرقام القيود دلوقتي.`
        : 'Stored snapshot — figures as computed when saved.');
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const exportExcel = async () => {
    setBusy(true); setError('');
    try {
      await downloadOwnerExcel(kind, range.start, range.end);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const years = useMemo(() => {
    const y = new Date().getFullYear();
    return [y + 1, y, y - 1, y - 2];
  }, []);

  const check = (ok: boolean | null) => (ok === null ? '—' : ok ? 'مطابق ✓' : 'فرق ⚠');
  const checkCls = (ok: boolean | null) =>
    ok === null ? 'text-slate-500' : ok ? 'text-emerald-700 font-black' : 'text-rose-600 font-black';

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 shrink-0 text-xs">
        <span className="flex items-center gap-1.5 font-extrabold text-sm">
          {ar ? 'تقرير مالك/شريك' : 'Owner/Partner Report'}
          <HelpTip text={HELP.ownerReport} />
        </span>
        {(['month', 'quarter', 'custom'] as OwnerPeriodKind[]).map((k) => (
          <button
            key={k}
            onClick={() => setKind(k)}
            className={`px-3 py-1.5 rounded-lg font-bold border ${kind === k ? 'bg-[#0d2a45] text-white border-[#0d2a45]' : 'bg-white dark:bg-slate-900'}`}
          >
            {k === 'month' ? (ar ? 'شهر' : 'Month') : k === 'quarter' ? (ar ? 'ربع سنة' : 'Quarter') : (ar ? 'فترة مخصصة' : 'Custom')}
          </button>
        ))}
        {kind === 'month' && (
          <input type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)}
            className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-900 font-bold" />
        )}
        {kind === 'quarter' && (
          <select value={quarter} onChange={(e) => setQuarter(e.target.value)}
            className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-900 font-bold">
            {years.flatMap((y) => [1, 2, 3, 4].map((q) => (
              <option key={`${y}-Q${q}`} value={`${y}-Q${q}`}>{ar ? `الربع ${q} — ${y}` : `Q${q} ${y}`}</option>
            )))}
          </select>
        )}
        {kind === 'custom' && (
          <>
            <input type="date" value={customStart} onChange={(e) => setCustomStart(e.target.value)}
              className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-900" />
            <span className="text-slate-500">{ar ? 'إلى' : 'to'}</span>
            <input type="date" value={customEnd} onChange={(e) => setCustomEnd(e.target.value)}
              className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-900" />
          </>
        )}
        <span className="ms-auto flex gap-1.5 flex-wrap">
          <button onClick={load} disabled={busy} className={btnGhost + ' flex items-center gap-1'}>
            <RefreshCw className="w-3.5 h-3.5" />{ar ? 'تحديث' : 'Refresh'}
          </button>
          <button onClick={() => setSnapshotsOpen(true)} className={btnGhost + ' flex items-center gap-1'}>
            <Eye className="w-3.5 h-3.5" />{ar ? `الملخصات المحفوظة (${snapshots.length})` : `Saved (${snapshots.length})`}
          </button>
          <button onClick={saveSnapshot} disabled={busy || !report} className={btnGold + ' flex items-center gap-1'}>
            <Save className="w-3.5 h-3.5" />{ar ? 'حفظ ملخص الفترة' : 'Save summary'}
          </button>
          <button onClick={exportExcel} disabled={busy || !report} className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white font-bold flex items-center gap-1 disabled:opacity-50">
            <Download className="w-3.5 h-3.5" />Excel
          </button>
          <button onClick={() => setPrintOpen(true)} disabled={!report} className={btnNavy + ' flex items-center gap-1'}>
            <Printer className="w-3.5 h-3.5" />{ar ? 'طباعة' : 'Print'}
          </button>
        </span>
      </div>

      {msg && <div className="shrink-0 px-3 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 text-xs font-semibold">{msg}</div>}
      {error && <div className="shrink-0 px-3 py-1.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-200 text-xs font-bold">{error}</div>}
      {loading && <div className="p-4 text-xs text-slate-500">{ar ? 'جاري حساب التقرير من القيود…' : 'Computing from the ledger…'}</div>}

      {!loading && report && (
        <div className="flex-1 min-h-0 overflow-y-auto space-y-2 pe-0.5">
          <div className="text-xs font-bold text-slate-600 dark:text-slate-300">
            {report.period.labelAr} — {report.period.startDate} ← {report.period.endDate} ({report.period.days} {ar ? 'يوم' : 'days'})
            {storedLabel && <span className="text-amber-700"> • {ar ? 'ملخص محفوظ' : 'stored snapshot'}</span>}
            <span className="text-slate-500"> • {ar ? `المقارنة مع: ${report.previous.period.labelAr}` : `vs ${report.previous.period.labelAr}`}</span>
          </div>

          {report.sharesWarning && (
            <div className="px-3 py-2 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-300 text-rose-700 dark:text-rose-200 text-xs font-bold">
              ⚠ {report.sharesWarning}
            </div>
          )}
          {report.isZero && (
            <div className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border text-xs font-bold text-slate-600 dark:text-slate-300">
              {ar ? 'فترة صفرية: لا إيرادات ولا مصروفات مرحّلة في القيود داخل هذه الفترة — الصافي صفر، ولا شيء قابل للتوزيع.' : 'Zero period: no posted revenue or expense.'}
            </div>
          )}
          {report.isLoss && (
            <div className="px-3 py-2 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-300 text-rose-700 dark:text-rose-200 text-xs font-bold">
              {ar ? `فترة خسارة: المصروفات أكبر من الإيرادات بـ ${money(Math.abs(report.netProfit))} — لا توزيع أرباح من هذه الفترة، وحصة كل شريك تحت هي نصيبه من الخسارة للعلم فقط.` : 'Loss period — nothing distributable.'}
            </div>
          )}

          {/* Headline totals, each with its breakdown equation */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-center">
            <div className="rounded-xl border bg-white dark:bg-slate-900 px-2 py-2">
              <div className="text-[11px] font-bold text-slate-500">{ar ? 'إجمالي الإيرادات' : 'Total revenue'}</div>
              <div className="text-lg font-black text-emerald-700">{money(report.totalRevenue)}</div>
              <div className="text-[11px] text-slate-500">
                {report.revenueBySource.map((s) => `${s.labelAr.split(' (')[0]} ${money(s.amount)}`).join(' + ')}
              </div>
              <div className="text-[11px] font-bold">{ar ? 'مقابل السابقة:' : 'vs prev:'} {deltaText(report.previous.deltas.totalRevenue, money)}</div>
            </div>
            <div className="rounded-xl border bg-white dark:bg-slate-900 px-2 py-2">
              <div className="text-[11px] font-bold text-slate-500">{ar ? 'إجمالي المصروفات' : 'Total expenses'}</div>
              <div className="text-lg font-black text-rose-600">{money(report.totalExpense)}</div>
              <div className="text-[11px] text-slate-500">
                {report.expenseAccounts.length === 0
                  ? (ar ? 'لا مصروفات مرحّلة' : 'none posted')
                  : report.expenseAccounts.slice(0, 3).map((a) => `${a.nameAr} ${money(a.amount)}`).join(' + ') + (report.expenseAccounts.length > 3 ? ` + ${ar ? 'باقي الفئات تحت' : 'more below'}` : '')}
              </div>
              <div className="text-[11px] font-bold">{ar ? 'مقابل السابقة:' : 'vs prev:'} {deltaText(report.previous.deltas.totalExpense, money)}</div>
            </div>
            <div className={`rounded-xl border px-2 py-2 ${report.netProfit >= 0 ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-300' : 'bg-rose-50 dark:bg-rose-950/40 border-rose-300'}`}>
              <div className="text-[11px] font-bold text-slate-500">{report.netProfit >= 0 ? (ar ? 'صافي الربح' : 'Net profit') : (ar ? 'صافي الخسارة' : 'Net loss')}</div>
              <div className={`text-lg font-black ${report.netProfit >= 0 ? 'text-emerald-700' : 'text-rose-600'}`}>{money(report.netProfit)}</div>
              <div className="text-[11px] text-slate-600 dark:text-slate-300 font-semibold">
                {money(report.totalRevenue)} − {money(report.totalExpense)} = {money(report.netProfit)}
              </div>
              <div className="text-[11px] font-bold">{ar ? 'مقابل السابقة:' : 'vs prev:'} {deltaText(report.previous.deltas.netProfit, money)}</div>
            </div>
          </div>

          {/* KPIs */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center text-xs">
            {[
              [ar ? 'نسبة الإشغال' : 'Occupancy', `${report.kpis.occupancyPct}٪`,
                `${report.kpis.roomNightsSold} ÷ ${report.kpis.roomNightsAvailable} ${ar ? 'ليلة (غرف × أيام)' : 'nights'} • ${ar ? 'السابقة' : 'prev'} ${report.previous.kpis.occupancyPct}٪`],
              [ar ? 'متوسط سعر الليلة ADR' : 'ADR', money(report.kpis.adr),
                `${ar ? 'إيراد غرف القيود ÷ الليالي المباعة' : 'GL room revenue ÷ nights sold'} • ${ar ? 'السابقة' : 'prev'} ${money(report.previous.kpis.adr)}`],
              ['RevPAR', money(report.kpis.revPar),
                `${ar ? 'إيراد غرف القيود ÷ الليالي المتاحة' : 'GL room revenue ÷ nights available'} • ${ar ? 'السابقة' : 'prev'} ${money(report.previous.kpis.revPar)}`],
              [ar ? 'الليالي المباعة / المتاحة' : 'Nights sold / available', `${report.kpis.roomNightsSold} / ${report.kpis.roomNightsAvailable}`,
                `${report.kpis.totalRooms} ${ar ? 'غرفة ×' : 'rooms ×'} ${report.period.days} ${ar ? 'يوم' : 'days'}`]
            ].map(([label, value, sub]) => (
              <div key={label} className="rounded-xl border bg-white dark:bg-slate-900 px-2 py-2">
                <div className="text-[11px] font-bold text-slate-500">{label}</div>
                <div className="text-base font-black">{value}</div>
                <div className="text-[10px] text-slate-500">{sub}</div>
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-2">
            {/* Revenue by source with GL account breakdown */}
            <div className="rounded-xl border bg-white dark:bg-slate-900 p-3">
              <h3 className="font-extrabold text-sm mb-1.5">{ar ? 'الإيرادات حسب المصدر (من القيود)' : 'Revenue by source (GL)'}</h3>
              <table className="w-full text-xs">
                <thead><tr className="text-slate-500 border-b">
                  <th className="text-start p-1.5">{ar ? 'المصدر / الحساب' : 'Source / account'}</th>
                  <th className="text-end p-1.5">{ar ? 'المبلغ' : 'Amount'}</th>
                  <th className="text-end p-1.5">%</th>
                  <th className="text-end p-1.5">{ar ? 'مقابل السابقة' : 'vs prev'}</th>
                </tr></thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {report.revenueBySource.flatMap((src) => {
                    const d = report.previous.deltas.revenueBySource.find((x) => x.key === src.key);
                    return [
                      <tr key={src.key} className="font-extrabold bg-slate-50 dark:bg-slate-800/50">
                        <td className="p-1.5">{src.labelAr}</td>
                        <td className="p-1.5 text-end">{money(src.amount)}</td>
                        <td className="p-1.5 text-end">{src.pctOfTotal}٪</td>
                        <td className="p-1.5 text-end">{d ? deltaText(d, money) : '—'}</td>
                      </tr>,
                      ...src.accounts.map((a) => (
                        <tr key={`${src.key}-${a.code}`} className="text-slate-600 dark:text-slate-300">
                          <td className="p-1.5 ps-4">{a.nameAr} <span className="font-mono text-[10px]">({a.code})</span>
                            <span className="block text-[10px] text-slate-400">{ar ? 'دائن' : 'Cr'} {money(a.credit)} − {ar ? 'مدين' : 'Dr'} {money(a.debit)}</span>
                          </td>
                          <td className="p-1.5 text-end">{money(a.amount)}</td>
                          <td className="p-1.5 text-end">{a.pctOfTotal}٪</td>
                          <td className="p-1.5 text-end">—</td>
                        </tr>
                      ))
                    ];
                  })}
                  <tr className="font-black border-t-2">
                    <td className="p-1.5">{ar ? 'إجمالي الإيرادات' : 'Total revenue'}</td>
                    <td className="p-1.5 text-end">{money(report.totalRevenue)}</td>
                    <td className="p-1.5 text-end">100٪</td>
                    <td className="p-1.5 text-end">{deltaText(report.previous.deltas.totalRevenue, money)}</td>
                  </tr>
                </tbody>
              </table>
            </div>

            {/* Expenses by GL category */}
            <div className="rounded-xl border bg-white dark:bg-slate-900 p-3">
              <h3 className="font-extrabold text-sm mb-1.5">{ar ? 'المصروفات حسب الفئة (حسابات القيود)' : 'Expenses by category (GL)'}</h3>
              <table className="w-full text-xs">
                <thead><tr className="text-slate-500 border-b">
                  <th className="text-start p-1.5">{ar ? 'الفئة' : 'Category'}</th>
                  <th className="text-end p-1.5">{ar ? 'المبلغ' : 'Amount'}</th>
                  <th className="text-end p-1.5">%</th>
                </tr></thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {report.expenseAccounts.length === 0 && (
                    <tr><td colSpan={3} className="p-2 text-center text-slate-500">{ar ? 'لا مصروفات مرحّلة في هذه الفترة' : 'No posted expenses'}</td></tr>
                  )}
                  {report.expenseAccounts.map((a) => (
                    <tr key={a.code}>
                      <td className="p-1.5">{a.nameAr} <span className="font-mono text-[10px] text-slate-400">({a.code})</span>
                        <span className="block text-[10px] text-slate-400">{ar ? 'مدين' : 'Dr'} {money(a.debit)} − {ar ? 'دائن' : 'Cr'} {money(a.credit)}</span>
                      </td>
                      <td className="p-1.5 text-end font-bold">{money(a.amount)}</td>
                      <td className="p-1.5 text-end">{a.pctOfTotal}٪</td>
                    </tr>
                  ))}
                  <tr className="font-black border-t-2">
                    <td className="p-1.5">{ar ? 'إجمالي المصروفات' : 'Total expenses'}</td>
                    <td className="p-1.5 text-end">{money(report.totalExpense)}</td>
                    <td className="p-1.5 text-end">100٪</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          {/* Partners */}
          <div className="rounded-xl border bg-white dark:bg-slate-900 p-3 overflow-x-auto">
            <h3 className="font-extrabold text-sm mb-1">
              {ar ? 'الشركاء: النسبة والحصة والسحوبات والمتبقي المستحق' : 'Partners: share, entitlement, withdrawals, remaining'}
              <span className={`ms-2 text-xs ${report.sharesOk ? 'text-emerald-700' : 'text-rose-600'}`}>
                {ar ? 'مجموع النسب' : 'Shares total'} {report.sharesSum}٪ {report.sharesOk ? '✓' : '⚠'}
              </span>
            </h3>
            <p className="text-[11px] text-slate-500 mb-1.5">
              {ar
                ? '«حصة صافي الفترة» = النسبة × صافي الفترة (توزيع فعلي لا يتم إلا من فترة مقفلة وباعتماد). «وُزّع/سحب في الفترة» من حركة حساب 2305 داخل الفترة، و«المتبقي» رصيد 2305 للشريك حتى نهاية الفترة.'
                : 'Entitlement = share × period net; distributed/withdrawn are 2305 movement in the period; remaining is the 2305 balance at period end.'}
            </p>
            <table className="w-full text-xs min-w-[640px]">
              <thead><tr className="text-slate-500 border-b">
                <th className="text-start p-1.5">{ar ? 'الشريك' : 'Partner'}</th>
                <th className="text-end p-1.5">{ar ? 'النسبة' : 'Share'}</th>
                <th className="text-end p-1.5">{ar ? 'حصة صافي الفترة' : 'Period entitlement'}</th>
                <th className="text-end p-1.5">{ar ? 'وُزّع له في الفترة' : 'Distributed'}</th>
                <th className="text-end p-1.5">{ar ? 'سحب في الفترة' : 'Withdrawn'}</th>
                <th className="text-end p-1.5">{ar ? 'المتبقي المستحق' : 'Remaining payable'}</th>
                <th className="text-end p-1.5">{ar ? 'سحوبات معلقة الآن' : 'Pending now'}</th>
              </tr></thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {report.partners.length === 0 && (
                  <tr><td colSpan={7} className="p-2 text-center text-slate-500">{ar ? 'لا شركاء مسجلين بعد — أضفهم من تبويب «الشركاء».' : 'No partners yet.'}</td></tr>
                )}
                {report.partners.map((p) => (
                  <tr key={p.partnerId} className={p.isActive ? '' : 'opacity-50'}>
                    <td className="p-1.5 font-bold">{p.nameAr}{!p.isActive && (ar ? ' (غير نشط)' : ' (inactive)')}</td>
                    <td className="p-1.5 text-end">{p.sharePercent}٪</td>
                    <td className="p-1.5 text-end font-bold">
                      {p.entitlementFromPeriod === null
                        ? <span className="text-rose-600">{ar ? 'محجوب ⚠' : 'Blocked'}</span>
                        : money(p.entitlementFromPeriod)}
                    </td>
                    <td className="p-1.5 text-end">{money(p.distributedInPeriod)}</td>
                    <td className="p-1.5 text-end">{money(p.withdrawnInPeriod)}</td>
                    <td className="p-1.5 text-end font-black text-amber-700">{money(p.remainingPayable)}</td>
                    <td className="p-1.5 text-end">{money(p.pendingWithdrawalNow)}</td>
                  </tr>
                ))}
                {report.partners.length > 0 && (
                  <tr className="font-black border-t-2">
                    <td className="p-1.5">{ar ? 'الإجمالي' : 'Total'}</td>
                    <td className="p-1.5 text-end">{report.sharesSum}٪</td>
                    <td className="p-1.5 text-end">{report.reconciliation.entitlementSum === null ? '—' : money(report.reconciliation.entitlementSum)}</td>
                    <td className="p-1.5 text-end">{money(report.partnerTotals.distributedInPeriod)}</td>
                    <td className="p-1.5 text-end">{money(report.partnerTotals.withdrawnInPeriod)}</td>
                    <td className="p-1.5 text-end">{money(report.partnerTotals.remainingPayable)}</td>
                    <td className="p-1.5 text-end">{money(report.partnerTotals.pendingWithdrawalNow)}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {/* Reconciliation strip */}
          <div className={`rounded-xl border p-3 text-xs ${report.allChecksPass ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-300' : 'bg-rose-50 dark:bg-rose-950/40 border-rose-300'}`}>
            <h3 className="font-extrabold text-sm mb-1.5">
              {ar ? 'مطابقة القيود' : 'GL reconciliation'} — {report.allChecksPass ? (ar ? 'كل الأرقام مطابقة ✓' : 'all checks pass ✓') : (ar ? 'يوجد فرق ⚠ راجع البنود تحت' : 'difference ⚠')}
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1">
              <span>{ar ? 'تفصيل الإيرادات (مصادر + حسابات) = الإجمالي' : 'Revenue breakdown = total'}: <span className={checkCls(report.reconciliation.revenueBreakdownEqualsTotal)}>{check(report.reconciliation.revenueBreakdownEqualsTotal)}</span></span>
              <span>{ar ? 'تفصيل المصروفات = الإجمالي' : 'Expense breakdown = total'}: <span className={checkCls(report.reconciliation.expenseBreakdownEqualsTotal)}>{check(report.reconciliation.expenseBreakdownEqualsTotal)}</span></span>
              <span>{ar ? 'الصافي = الإيرادات − المصروفات' : 'Net = revenue − expense'}: <span className={checkCls(report.reconciliation.netEqualsRevenueMinusExpense)}>{check(report.reconciliation.netEqualsRevenueMinusExpense)}</span></span>
              <span>{ar ? 'ميزان مراجعة الفترة' : 'Period trial balance'}: {ar ? 'مدين' : 'Dr'} {money(report.reconciliation.trialBalancePeriodDebit)} = {ar ? 'دائن' : 'Cr'} {money(report.reconciliation.trialBalancePeriodCredit)} <span className={checkCls(report.reconciliation.trialBalancePeriodBalanced)}>{report.reconciliation.trialBalancePeriodBalanced ? 'متوازن ✓' : 'فرق ⚠'}</span></span>
              <span>
                {ar ? 'صافي الإقفال (3102)' : 'Closed-period net (3102)'}:{' '}
                {report.reconciliation.closedPeriodNet === null
                  ? (ar ? 'الفترة غير مقفلة بالكامل — لا ينطبق' : 'not fully closed')
                  : <>{money(report.reconciliation.closedPeriodNet)} ({report.reconciliation.closedPeriodNames.join(' + ')}) <span className={checkCls(report.reconciliation.netEqualsClosedPeriodNet)}>{check(report.reconciliation.netEqualsClosedPeriodNet)}</span></>}
              </span>
              <span>{ar ? 'مجموع متبقي الشركاء' : 'Partner remaining sum'} {money(report.reconciliation.partnerRemainingSum)} = {ar ? 'حساب 2305 نهاية الفترة' : '2305 at period end'} {money(report.reconciliation.payable2305AsOfEnd)}: <span className={checkCls(report.reconciliation.partnerRemainingEquals2305)}>{check(report.reconciliation.partnerRemainingEquals2305)}</span></span>
              <span>{ar ? 'مجموع حصص الشركاء = صافي الفترة' : 'Entitlements sum = net'}: <span className={checkCls(report.reconciliation.entitlementEqualsNet)}>{report.reconciliation.entitlementEqualsNet === null ? (ar ? 'محجوب — النسب لا تساوي 100٪' : 'blocked') : check(report.reconciliation.entitlementEqualsNet)}</span></span>
            </div>
          </div>
        </div>
      )}

      {/* Stored snapshots popup */}
      {snapshotsOpen && (
        <ModalShell wide onClose={() => setSnapshotsOpen(false)} title={ar ? 'الملخصات المحفوظة (يدوي + شهري تلقائي)' : 'Saved summaries'}>
          <div className="space-y-1.5 text-xs max-h-[60vh] overflow-y-auto">
            {snapshots.length === 0 && (
              <div className="p-3 text-center text-slate-500">
                {ar ? 'لا ملخصات محفوظة بعد — احفظ ملخص الفترة من الزر فوق، والشهري بيتحفظ تلقائيًا عن الشهر اللي فات.' : 'No saved summaries yet.'}
              </div>
            )}
            {snapshots.map((s) => (
              <div key={s.id} className="flex items-center gap-2 px-3 py-2 rounded-xl border">
                <div className="flex-1 min-w-0">
                  <div className="font-extrabold truncate">{s.label_ar}
                    <span className="ms-2 text-[10px] font-bold text-slate-500">{s.source === 'SCHEDULED' ? (ar ? 'تلقائي شهري' : 'scheduled') : (ar ? 'يدوي' : 'manual')}</span>
                  </div>
                  <div className="text-[11px] text-slate-500">{s.period_start} ← {s.period_end}</div>
                </div>
                <div className="text-end shrink-0">
                  <div className={`font-black ${s.net_profit >= 0 ? 'text-emerald-700' : 'text-rose-600'}`}>{fmtMoney(s.net_profit, s.currency || currency)}</div>
                  <div className="text-[10px] text-slate-500">{ar ? 'صافي' : 'net'} • {ar ? 'إيراد' : 'rev'} {fmtMoney(s.total_revenue, s.currency || currency)} − {ar ? 'مصروف' : 'exp'} {fmtMoney(s.total_expense, s.currency || currency)}</div>
                </div>
                <button onClick={() => openSnapshot(s.id)} disabled={busy} className={btnNavy + ' flex items-center gap-1 shrink-0'}>
                  <Eye className="w-3.5 h-3.5" />{ar ? 'فتح' : 'Open'}
                </button>
              </div>
            ))}
          </div>
        </ModalShell>
      )}

      {/* Print popup */}
      {report && (
        <PrintModal
          open={printOpen}
          onClose={() => setPrintOpen(false)}
          title={ar ? `تقرير مالك/شريك — ${report.period.labelAr}` : `Owner/Partner Report — ${report.period.labelAr}`}
          lang={lang}
          property={property}
        >
          <div className="space-y-3 text-sm">
            <div>{report.period.startDate} ← {report.period.endDate} ({report.period.days} {ar ? 'يوم' : 'days'}) • {ar ? 'العملة' : 'Currency'}: {report.currency}</div>
            <table className="w-full text-xs border-collapse">
              <tbody>
                {report.revenueBySource.map((s) => (
                  <tr key={s.key} className="border-b"><td className="p-1.5">{s.labelAr}</td><td className="p-1.5 text-end font-bold">{money(s.amount)}</td></tr>
                ))}
                <tr className="border-b-2 font-black"><td className="p-1.5">{ar ? 'إجمالي الإيرادات' : 'Total revenue'}</td><td className="p-1.5 text-end">{money(report.totalRevenue)}</td></tr>
                {report.expenseAccounts.map((a) => (
                  <tr key={a.code} className="border-b"><td className="p-1.5">{a.nameAr} ({a.code})</td><td className="p-1.5 text-end">{money(a.amount)}</td></tr>
                ))}
                <tr className="border-b-2 font-black"><td className="p-1.5">{ar ? 'إجمالي المصروفات' : 'Total expenses'}</td><td className="p-1.5 text-end">{money(report.totalExpense)}</td></tr>
                <tr className="font-black text-base"><td className="p-1.5">{ar ? 'صافي الربح' : 'Net profit'} ({money(report.totalRevenue)} − {money(report.totalExpense)})</td><td className="p-1.5 text-end">{money(report.netProfit)}</td></tr>
              </tbody>
            </table>
            <div className="text-xs">
              {ar ? 'الإشغال' : 'Occupancy'} {report.kpis.occupancyPct}٪ ({report.kpis.roomNightsSold}/{report.kpis.roomNightsAvailable}) •
              ADR {money(report.kpis.adr)} • RevPAR {money(report.kpis.revPar)}
            </div>
            <table className="w-full text-xs border-collapse">
              <thead><tr className="border-b font-bold">
                <td className="p-1.5">{ar ? 'الشريك' : 'Partner'}</td>
                <td className="p-1.5 text-end">{ar ? 'النسبة' : 'Share'}</td>
                <td className="p-1.5 text-end">{ar ? 'حصة الفترة' : 'Entitlement'}</td>
                <td className="p-1.5 text-end">{ar ? 'وُزّع' : 'Distributed'}</td>
                <td className="p-1.5 text-end">{ar ? 'سحب' : 'Withdrawn'}</td>
                <td className="p-1.5 text-end">{ar ? 'المتبقي المستحق' : 'Remaining'}</td>
              </tr></thead>
              <tbody>
                {report.partners.map((p) => (
                  <tr key={p.partnerId} className="border-b">
                    <td className="p-1.5 font-bold">{p.nameAr}</td>
                    <td className="p-1.5 text-end">{p.sharePercent}٪</td>
                    <td className="p-1.5 text-end">{p.entitlementFromPeriod === null ? '—' : money(p.entitlementFromPeriod)}</td>
                    <td className="p-1.5 text-end">{money(p.distributedInPeriod)}</td>
                    <td className="p-1.5 text-end">{money(p.withdrawnInPeriod)}</td>
                    <td className="p-1.5 text-end font-black">{money(p.remainingPayable)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {report.sharesWarning && <div className="text-xs font-bold text-rose-600">⚠ {report.sharesWarning}</div>}
            <div className="text-xs font-bold">
              {ar ? 'مطابقة القيود' : 'GL reconciliation'}: {report.allChecksPass ? (ar ? 'كل الأرقام مطابقة ✓' : 'all checks pass ✓') : (ar ? 'يوجد فرق ⚠' : 'difference ⚠')}
              {' • '}{ar ? 'مستحق الشركاء 2305' : 'Partner payable 2305'} {money(report.reconciliation.payable2305AsOfEnd)}
              {report.reconciliation.closedPeriodNet !== null && <> • {ar ? 'صافي الإقفال 3102' : 'Closed net 3102'} {money(report.reconciliation.closedPeriodNet)}</>}
            </div>
          </div>
        </PrintModal>
      )}
    </div>
  );
};
