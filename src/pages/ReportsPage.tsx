import React, { useEffect, useMemo, useState } from 'react';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import { BarChart3, Download, Printer, FileSpreadsheet } from 'lucide-react';
import type { HotelProperty, Lang } from '../types';
import { apiFetch, apiUrl, getStoredToken } from '../lib/api';
import { fmtMoney } from '../i18n';
import { PrintModal } from '../components/PrintModal';
import { errMessage } from '../lib/errors';

// ===== PROFESSIONAL REPORTS CENTER (comparison program item 1) =====
// 9 V1-style tabs (NO electricity tab) + ready-made period presets
// (7/30 days, 3/12 months, custom) + one CSV export per tab + print.
// READ-ONLY: every figure comes from GET /api/reports/summary, whose
// money figures are the GL page's own functions over the same range —
// so report money matches the GL page number-for-number.
// No page scroll: every table is numbered-paginated (10 rows/page).

type TabId =
  | 'overview'
  | 'financial'
  | 'expenses'
  | 'payments'
  | 'staff'
  | 'transfers'
  | 'rooms'
  | 'occupancy'
  | 'room-performance';

const TABS: Array<{ id: TabId; ar: string; en: string }> = [
  { id: 'overview', ar: 'ملخص عام', en: 'Overview' },
  { id: 'financial', ar: 'ملخص مالي', en: 'Financial Summary' },
  { id: 'expenses', ar: 'المصروفات', en: 'Expenses' },
  { id: 'payments', ar: 'طرق الدفع', en: 'Payment Methods' },
  { id: 'staff', ar: 'الموظفون', en: 'Staff' },
  { id: 'transfers', ar: 'تحويلات المحافظ', en: 'Cashbox Transfers' },
  { id: 'rooms', ar: 'حالة الغرف', en: 'Room Status' },
  { id: 'occupancy', ar: 'الإشغال', en: 'Occupancy' },
  { id: 'room-performance', ar: 'أداء الغرف', en: 'Room Performance' }
];

type Preset = '7d' | '30d' | '90d' | '365d' | 'custom';
const PRESETS: Array<{ id: Preset; ar: string; en: string }> = [
  { id: '7d', ar: 'آخر 7 أيام', en: 'Last 7 days' },
  { id: '30d', ar: 'آخر 30 يومًا', en: 'Last 30 days' },
  { id: '90d', ar: 'آخر 3 أشهر', en: 'Last 3 months' },
  { id: '365d', ar: 'آخر 12 شهرًا', en: 'Last 12 months' },
  { id: 'custom', ar: 'تواريخ مخصصة', en: 'Custom dates' }
];

interface ReportData {
  period: { preset: string; startDate: string; endDate: string; days: number };
  today: {
    date: string;
    roomRevenue: number;
    collectedIn: number;
    expensesApproved: number;
    occupancyPct: number;
    arrivals: number;
    departures: number;
    occupiedRooms: number;
    totalRooms: number;
  };
  hotelKpis: {
    totalRooms: number;
    staysCount: number;
    roomNights: number;
    occupancyPct: number;
    adr: number;
    revPar: number;
    totalRoomRevenue: number;
  };
  revenueByRoom: Array<{ roomId: number; roomNumber: string; roomType: string; nights: number; revenue: number; adr: number }>;
  roomPerformance: Array<{ roomTypeId: number; roomType: string; rooms: number; nights: number; revenue: number; occupancyPct: number; adr: number; revPar: number }>;
  occupancyDaily: Array<{ date: string; occupied: number; totalRooms: number; occupancyPct: number }>;
  financial: {
    totalRevenue: number;
    totalExpense: number;
    netIncome: number;
    trialBalance: {
      accounts: Array<{ code: string; name_ar: string; account_type: string; period_debit: number; period_credit: number; period_net_balance: number }>;
      totals: { period_debit: number; period_credit: number; period_is_balanced: boolean };
    };
    cashFlow: { cashInflows: number; cashOutflows: number; netCashFlow: number; fxUnconvertedCurrencies: string[] };
  };
  expenses: {
    byCategory: Array<{ section: string; category: string; currency: string; count: number; total: number }>;
    bySection: Array<{ section: string; currency: string; count: number; total: number }>;
    pending: { count: number; total: number };
    glExpenseTotal: number;
  };
  payments: {
    byMethod: Array<{ paymentMethod: string; direction: string; currency: string; count: number; total: number }>;
    byStatus: Array<{ status: string; count: number; total: number }>;
    pending: { count: number; total: number };
  };
  transfers: {
    byBox: Array<{ boxCode: string; boxName: string; currency: string; inCount: number; inTotal: number; outCount: number; outTotal: number }>;
    rows: Array<{ id: number; date: string; boxCode: string; boxName: string; txType: string; amount: number; description: string }>;
  };
  cashBoxes: Array<{ code: string; nameAr: string; currency: string; currentBalance: number }>;
  roomStatus: { byStatus: Array<{ status: string; count: number }>; totalRooms: number };
  staff: {
    attendance: Array<{ employeeId: number; fullName: string; department: string; presentDays: number; inEvents: number; missingCheckoutDays: number }>;
    payrollRuns: Array<{ periodMonth: string; voucherNumber: string; status: string; employeeCount: number; grossTotal: number; netTotal: number }>;
    openAdvances: { count: number; remainingTotal: number };
  };
  fbRange: { orders_count: number; total_sales: number; total_cost: number };
  laundryRange: { orders_count: number; total_sales: number; total_cost: number };
  toursRange: { bookings_count: number; participants: number; total_sales: number; total_cost: number; total_commission: number };
}

const PAGE_SIZE = 10;

function PagedTable<T>({ columns, rows, renderRow, rowKey, emptyText }: {
  columns: string[];
  rows: T[];
  renderRow: (row: T) => React.ReactNode;
  rowKey: (row: T, i: number) => string | number;
  emptyText: string;
}) {
  const [page, setPage] = useState(1);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const safePage = Math.min(page, pages);
  const slice = rows.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);
  return (
    <div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="text-slate-500 border-b">
              {columns.map((c) => (
                <th key={c} className="text-start p-2 font-bold">{c}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {slice.map((r, i) => (
              <tr key={rowKey(r, i)}>{renderRow(r)}</tr>
            ))}
            {slice.length === 0 && (
              <tr>
                <td colSpan={columns.length} className="p-3 text-center text-slate-500">{emptyText}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {pages > 1 && (
        <div className="flex items-center justify-center gap-1 pt-2">
          {Array.from({ length: pages }, (_, i) => i + 1).map((p) => (
            <button
              key={p}
              onClick={() => setPage(p)}
              className={`w-7 h-7 rounded-lg text-xs font-bold ${p === safePage ? 'bg-slate-900 text-white' : 'bg-slate-100 dark:bg-slate-800 hover:bg-slate-200'}`}
            >
              {p}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function Kpi({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="bg-white dark:bg-slate-900 rounded-xl border p-3.5">
      <div className="text-slate-500">{label}</div>
      <div className="text-base font-extrabold mt-1">{value}</div>
      {sub && <div className="text-[11px] text-slate-500">{sub}</div>}
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-2">
      <h3 className="font-bold text-sm">{title}</h3>
      {children}
    </div>
  );
}

export const ReportsPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({
  lang,
  property,
  refreshSignal
}) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const [preset, setPreset] = useState<Preset>('30d');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [tab, setTab] = useState<TabId>('overview');
  const [rep, setRep] = useState<ReportData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [printOpen, setPrintOpen] = useState(false);
  const [payMethod, setPayMethod] = useState('ALL');
  const [payStatus, setPayStatus] = useState('ALL');
  const [expSection, setExpSection] = useState('ALL');

  const query = useMemo(() => {
    if (preset === 'custom' && startDate && endDate) {
      return `startDate=${encodeURIComponent(startDate)}&endDate=${encodeURIComponent(endDate)}`;
    }
    return `preset=${preset}`;
  }, [preset, startDate, endDate]);

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const data = await apiFetch<ReportData>(`/api/reports/summary?${query}`);
      setRep(data);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (preset === 'custom' && (!startDate || !endDate)) {
      setLoading(false);
      return;
    }
    load();
  }, [query, refreshSignal]);

  // QA 2026-12-25: authenticated blob download — the session token
  // never rides in a URL (history/logs/referrer leak; the server only
  // accepts the Authorization header anyway, so the old link 401'd).
  const downloadFile = async (path: string, filename: string) => {
    try {
      const res = await fetch(apiUrl(path), {
        headers: { Authorization: `Bearer ${getStoredToken() || ''}` },
      });
      if (!res.ok) {
        let message = 'تعذّر تنزيل التقرير — حاول تاني.';
        try {
          const j = (await res.json()) as { message?: string };
          if (j.message) message = j.message;
        } catch { /* keep Arabic fallback */ }
        throw new Error(message);
      }
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(errMessage(e));
    }
  };
  const downloadCsv = () => void downloadFile(`/api/reports/${tab}/csv?${query}`, `kelany-report-${tab}.csv`);
  const downloadExcel = () => void downloadFile('/api/reports/export', 'kelany-hms-report.xlsx');

  const activeTab = TABS.find((t) => t.id === tab)!;
  const money = (n: number) => fmtMoney(n, cur);

  if (loading) return <div className="p-4 text-xs text-slate-500">{ar ? 'جارٍ تحميل التقارير…' : 'Loading reports…'}</div>;
  if (error) {
    return (
      <div className="p-4 text-xs space-y-2">
        <div className="p-3 rounded-lg bg-rose-50 text-rose-800 font-bold">{error}</div>
        <button onClick={load} className="px-3 py-1.5 rounded-lg bg-slate-900 text-white font-bold">
          {ar ? 'إعادة المحاولة' : 'Retry'}
        </button>
      </div>
    );
  }
  if (!rep) {
    return (
      <div className="p-4 text-xs text-slate-500">
        {ar ? 'اختر تاريخي البداية والنهاية لعرض التقارير.' : 'Pick a start and end date to view the reports.'}
      </div>
    );
  }

  const payMethods = [...new Set(rep.payments.byMethod.map((r) => r.paymentMethod))];
  const payStatuses = [...new Set(rep.payments.byStatus.map((r) => r.status))];
  const expSections = [...new Set(rep.expenses.byCategory.map((r) => r.section))];
  // Method filter applies to the approved-payments table; the status
  // filter shows the matching status summary (approved-only rows have
  // one status by construction — see the byStatus cards below).
  const filteredPayments = rep.payments.byMethod.filter(
    (r) => payMethod === 'ALL' || r.paymentMethod === payMethod
  );
  const filteredExpenses = rep.expenses.byCategory.filter((r) => expSection === 'ALL' || r.section === expSection);
  const approvedPayTotal = rep.payments.byMethod.reduce((s, r) => s + Number(r.total || 0), 0);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <BarChart3 className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{ar ? 'مركز التقارير والتحليلات الشامل' : 'Comprehensive Reports Center'}</h2>
          <HelpTip text={HELP.reports} />
        </div>
        <div className="flex gap-2 text-xs">
          <button onClick={() => setPrintOpen(true)} className="px-3 py-1.5 rounded-lg bg-slate-900 text-white font-bold flex items-center gap-1">
            <Printer className="w-3.5 h-3.5" /> {ar ? 'طباعة / PDF' : 'Print / PDF'}
          </button>
          <button onClick={downloadCsv} className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white font-bold flex items-center gap-1">
            <FileSpreadsheet className="w-3.5 h-3.5" /> {ar ? `تصدير CSV — ${activeTab.ar}` : `Export CSV — ${activeTab.en}`}
          </button>
          <button onClick={downloadExcel} className="px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border font-bold flex items-center gap-1">
            <Download className="w-3.5 h-3.5" /> {ar ? 'تصدير Excel' : 'Export Excel (.xlsx)'}
          </button>
        </div>
      </div>

      {/* Period presets + custom dates */}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        {PRESETS.map((p) => (
          <button
            key={p.id}
            onClick={() => setPreset(p.id)}
            className={`px-3 py-1.5 rounded-lg font-bold border ${preset === p.id ? 'bg-slate-900 text-white border-slate-900' : 'bg-white dark:bg-slate-900 hover:border-amber-400'}`}
          >
            {ar ? p.ar : p.en}
          </button>
        ))}
        {preset === 'custom' && (
          <>
            <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-900" />
            <span className="text-slate-500">{ar ? 'إلى' : 'to'}</span>
            <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-900" />
          </>
        )}
        <span className="text-slate-500 font-bold">
          {rep.period.startDate} ← {rep.period.endDate} ({rep.period.days} {ar ? 'يوم' : 'days'})
        </span>
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap gap-1.5 text-xs">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`px-3 py-1.5 rounded-lg font-bold border ${tab === t.id ? 'bg-[#0d2a45] text-white border-[#0d2a45]' : 'bg-white dark:bg-slate-900 hover:border-amber-400'}`}
          >
            {ar ? t.ar : t.en}
          </button>
        ))}
      </div>

      {tab === 'overview' && (
        <div className="space-y-4">
          {/* Owner daily report strip */}
          <Section title={ar ? `تقرير المالك اليومي — ${rep.today.date}` : `Owner daily report — ${rep.today.date}`}>
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 text-xs text-center">
              {([
                [ar ? 'إيراد غرف اليوم' : 'Room revenue today', money(rep.today.roomRevenue)],
                [ar ? 'محصّل اليوم' : 'Collected today', money(rep.today.collectedIn)],
                [ar ? 'مصروفات اليوم' : 'Expenses today', money(rep.today.expensesApproved)],
                [ar ? 'إشغال اليوم' : 'Occupancy today', `${rep.today.occupancyPct}%`],
                [ar ? 'وصول اليوم' : 'Arrivals today', String(rep.today.arrivals)],
                [ar ? 'مغادرة اليوم' : 'Departures today', String(rep.today.departures)]
              ] as Array<[string, string]>).map(([label, v]) => (
                <div key={label} className="rounded-xl border bg-slate-50 dark:bg-slate-800 px-2 py-2">
                  <div className="text-[11px] font-bold text-slate-500">{label}</div>
                  <div className="text-base font-black leading-tight">{v}</div>
                </div>
              ))}
            </div>
          </Section>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            <Kpi label="ADR / RevPAR" value={`${money(rep.hotelKpis.adr)} / ${money(rep.hotelKpis.revPar)}`} sub={`${rep.hotelKpis.roomNights} ${ar ? 'ليلة مباعة' : 'room-nights sold'}`} />
            <Kpi label={ar ? 'إيراد الغرف (الفترة)' : 'Room revenue (period)'} value={money(rep.hotelKpis.totalRoomRevenue)} sub={`${rep.hotelKpis.staysCount} ${ar ? 'إقامة' : 'stays'} • ${ar ? 'إشغال' : 'occupancy'} ${rep.hotelKpis.occupancyPct}%`} />
            <Kpi label={ar ? 'مبيعات البوفيه' : 'F&B Sales'} value={money(rep.fbRange.total_sales)} sub={`${ar ? 'تكلفة' : 'Cost'}: ${money(rep.fbRange.total_cost)}`} />
            <Kpi label={ar ? 'اللاندري / الرحلات' : 'Laundry / Tours'} value={`${money(rep.laundryRange.total_sales)} / ${money(rep.toursRange.total_sales)}`} sub={`${ar ? 'عمولات الرحلات' : 'Tour commissions'}: ${money(rep.toursRange.total_commission)}`} />
          </div>
        </div>
      )}

      {tab === 'financial' && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
            <Kpi label={ar ? 'إجمالي الإيراد' : 'Total revenue'} value={money(rep.financial.totalRevenue)} />
            <Kpi label={ar ? 'إجمالي المصروف' : 'Total expense'} value={money(rep.financial.totalExpense)} />
            <Kpi label={ar ? 'صافي الدخل' : 'Net income'} value={money(rep.financial.netIncome)} sub={ar ? 'من الدفتر — يطابق صفحة المحاسبة تمامًا' : 'From the ledger — matches the Accounting page exactly'} />
          </div>
          <Section title={ar ? 'ميزان المراجعة (الفترة)' : 'Trial balance (period)'}>
            <div className="flex items-center gap-2 text-xs">
              <span className={`px-2 py-1 rounded-lg font-black ${rep.financial.trialBalance.totals.period_is_balanced ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
                {rep.financial.trialBalance.totals.period_is_balanced ? (ar ? 'متوازن ✓' : 'Balanced ✓') : (ar ? 'فرق ⚠' : 'Difference ⚠')}
              </span>
              <span className="text-slate-500">
                {ar ? 'مدين' : 'Debit'} {money(rep.financial.trialBalance.totals.period_debit)} • {ar ? 'دائن' : 'Credit'} {money(rep.financial.trialBalance.totals.period_credit)}
              </span>
            </div>
            <PagedTable
              columns={[ar ? 'الحساب' : 'Account', ar ? 'الكود' : 'Code', ar ? 'النوع' : 'Type', ar ? 'مدين' : 'Debit', ar ? 'دائن' : 'Credit', ar ? 'الصافي' : 'Net']}
              rows={rep.financial.trialBalance.accounts}
              rowKey={(a) => a.code}
              emptyText={ar ? 'لا توجد قيود في الفترة' : 'No journal entries in this period'}
              renderRow={(a) => (
                <>
                  <td className="p-2 font-bold">{a.name_ar}</td>
                  <td className="p-2 font-mono">{a.code}</td>
                  <td className="p-2">{a.account_type}</td>
                  <td className="p-2">{money(a.period_debit)}</td>
                  <td className="p-2">{money(a.period_credit)}</td>
                  <td className="p-2 font-bold">{money(a.period_net_balance)}</td>
                </>
              )}
            />
          </Section>
          {/* Cash flow (same source as the GL page) */}
          <Section title={ar ? 'تدفق نقدي' : 'Cash flow'}>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs text-center">
              {([
                [ar ? 'تدفقات داخلة' : 'Cash inflows', money(rep.financial.cashFlow.cashInflows)],
                [ar ? 'تدفقات خارجة' : 'Cash outflows', money(rep.financial.cashFlow.cashOutflows)],
                [ar ? 'صافي التدفق النقدي' : 'Net cash flow', money(rep.financial.cashFlow.netCashFlow)]
              ] as Array<[string, string]>).map(([label, v]) => (
                <div key={label} className="rounded-xl border bg-slate-50 dark:bg-slate-800 px-2 py-2">
                  <div className="text-[11px] font-bold text-slate-500">{label}</div>
                  <div className="text-base font-black leading-tight">{v}</div>
                </div>
              ))}
            </div>
            {rep.financial.cashFlow.fxUnconvertedCurrencies.length > 0 && (
              <p className="text-[11px] text-amber-600 font-bold">
                {ar ? 'عملات مستبعدة من الإجمالي لعدم وجود سعر صرف مخزّن: ' : 'Currencies excluded from totals (no stored FX rate): '}
                {rep.financial.cashFlow.fxUnconvertedCurrencies.join('، ')}
              </p>
            )}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
              {rep.cashBoxes.map((b) => (
                <div key={b.code} className="rounded-lg border p-2">
                  <div className="text-slate-500">{b.nameAr} ({b.code})</div>
                  <div className="font-black">{money(b.currentBalance)} {b.currency}</div>
                </div>
              ))}
            </div>
          </Section>
        </div>
      )}

      {tab === 'expenses' && (
        <Section title={ar ? 'المصروفات المعتمدة (الفترة)' : 'Approved expenses (period)'}>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select value={expSection} onChange={(e) => setExpSection(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-900">
              <option value="ALL">{ar ? 'كل الأقسام' : 'All sections'}</option>
              {expSections.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
            <span className="text-slate-500">
              {ar ? 'معلّقة بانتظار الاعتماد:' : 'Pending approval:'} {rep.expenses.pending.count} — {money(rep.expenses.pending.total)}
            </span>
            <span className="text-slate-500">
              {ar ? 'إجمالي مصروف الدفتر GL:' : 'GL expense total:'} {money(rep.expenses.glExpenseTotal)}
            </span>
          </div>
          <PagedTable
            columns={[ar ? 'القسم' : 'Section', ar ? 'الفئة' : 'Category', ar ? 'العملة' : 'Currency', ar ? 'عدد السندات' : 'Vouchers', ar ? 'الإجمالي' : 'Total']}
            rows={filteredExpenses}
            rowKey={(r, i) => `${r.section}-${r.category}-${r.currency}-${i}`}
            emptyText={ar ? 'لا توجد مصروفات معتمدة في الفترة' : 'No approved expenses in this period'}
            renderRow={(r) => (
              <>
                <td className="p-2 font-bold">{r.section}</td>
                <td className="p-2">{r.category || '—'}</td>
                <td className="p-2">{r.currency}</td>
                <td className="p-2">{r.count}</td>
                <td className="p-2 font-bold">{money(r.total)}</td>
              </>
            )}
          />
        </Section>
      )}

      {tab === 'payments' && (
        <Section title={ar ? 'طرق الدفع — مدفوعات معتمدة (الفترة)' : 'Payment methods — approved payments (period)'}>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select value={payMethod} onChange={(e) => setPayMethod(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-900">
              <option value="ALL">{ar ? 'كل الطرق' : 'All methods'}</option>
              {payMethods.map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
            <select value={payStatus} onChange={(e) => setPayStatus(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-900">
              <option value="ALL">{ar ? 'كل الحالات' : 'All statuses'}</option>
              {payStatuses.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
            <span className="text-slate-500">
              {ar ? 'معلّقة بانتظار الاعتماد:' : 'Pending approval:'} {rep.payments.pending.count} — {money(rep.payments.pending.total)}
            </span>
          </div>
          {payStatus !== 'ALL' && (
            <div className="text-xs">
              {rep.payments.byStatus
                .filter((s) => s.status === payStatus)
                .map((s) => (
                  <div key={s.status} className="p-2 rounded bg-slate-50 dark:bg-slate-800">
                    <strong>{s.status}</strong>: {s.count} — {money(s.total)}
                  </div>
                ))}
            </div>
          )}
          <PagedTable
            columns={[ar ? 'طريقة الدفع' : 'Method', ar ? 'الاتجاه' : 'Direction', ar ? 'العملة' : 'Currency', ar ? 'العدد' : 'Count', ar ? 'الإجمالي' : 'Total']}
            rows={filteredPayments}
            rowKey={(r, i) => `${r.paymentMethod}-${r.direction}-${r.currency}-${i}`}
            emptyText={ar ? 'لا توجد مدفوعات معتمدة في الفترة' : 'No approved payments in this period'}
            renderRow={(r) => (
              <>
                <td className="p-2 font-bold">{r.paymentMethod}</td>
                <td className="p-2">{r.direction}</td>
                <td className="p-2">{r.currency}</td>
                <td className="p-2">{r.count}</td>
                <td className="p-2 font-bold">{money(r.total)}</td>
              </>
            )}
          />
          <div className="text-xs text-slate-500 font-bold">
            {ar ? 'إجمالي المعتمد في الفترة:' : 'Approved total in period:'} {money(approvedPayTotal)}
          </div>
        </Section>
      )}

      {tab === 'staff' && (
        <div className="space-y-4">
          <Section title={ar ? 'الحضور (الفترة)' : 'Attendance (period)'}>
            <PagedTable
              columns={[ar ? 'الموظف' : 'Employee', ar ? 'القسم' : 'Department', ar ? 'أيام الحضور' : 'Present days', ar ? 'أحداث دخول' : 'Check-ins', ar ? 'أيام بلا خروج' : 'Missing check-outs']}
              rows={rep.staff.attendance}
              rowKey={(r) => r.employeeId}
              emptyText={ar ? 'لا يوجد موظفون' : 'No employees'}
              renderRow={(r) => (
                <>
                  <td className="p-2 font-bold">{r.fullName}</td>
                  <td className="p-2">{r.department}</td>
                  <td className="p-2">{r.presentDays}</td>
                  <td className="p-2">{r.inEvents}</td>
                  <td className="p-2">{Math.max(0, r.missingCheckoutDays)}</td>
                </>
              )}
            />
            <p className="text-[11px] text-slate-500">
              {ar ? 'لا تُعرض رواتب أفراد هنا — كل موظف يرى راتبه هو فقط من لوحته.' : 'No per-employee pay shown here — each employee sees only their own salary on their board.'}
            </p>
          </Section>
          <Section title={ar ? 'مسيرات الرواتب والسلف' : 'Payroll runs & advances'}>
            {rep.staff.payrollRuns.length === 0 && <div className="text-xs text-slate-500">{ar ? 'لا توجد مسيرات رواتب في الفترة' : 'No payroll runs in this period'}</div>}
            {rep.staff.payrollRuns.map((r) => (
              <div key={r.voucherNumber} className="flex justify-between p-2 rounded bg-slate-50 dark:bg-slate-800 text-xs">
                <span className="font-bold">{r.periodMonth} ({r.voucherNumber}) — {r.status} • {r.employeeCount} {ar ? 'موظف' : 'employees'}</span>
                <span>{ar ? 'إجمالي' : 'Gross'} {money(r.grossTotal)} • {ar ? 'صافي' : 'Net'} {money(r.netTotal)}</span>
              </div>
            ))}
            <div className="flex justify-between p-2 rounded border text-xs">
              <span className="font-bold">{ar ? 'سلف مفتوحة (متبقٍ)' : 'Open advances (remaining)'}</span>
              <span className="font-black text-amber-600">{rep.staff.openAdvances.count} — {money(rep.staff.openAdvances.remainingTotal)}</span>
            </div>
          </Section>
        </div>
      )}

      {tab === 'transfers' && (
        <Section title={ar ? 'تحويلات المحافظ (الفترة)' : 'Cashbox transfers (period)'}>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
            {rep.transfers.byBox.map((b) => (
              <div key={b.boxCode} className="rounded-lg border p-2 flex justify-between">
                <span className="font-bold">{b.boxName} ({b.boxCode})</span>
                <span>{ar ? 'وارد' : 'In'} {b.inCount} / {money(b.inTotal)} • {ar ? 'صادر' : 'Out'} {b.outCount} / {money(b.outTotal)} {b.currency}</span>
              </div>
            ))}
            {rep.transfers.byBox.length === 0 && <div className="text-slate-500">{ar ? 'لا توجد تحويلات في الفترة' : 'No transfers in this period'}</div>}
          </div>
          <PagedTable
            columns={[ar ? 'التاريخ' : 'Date', ar ? 'الخزينة' : 'Cashbox', ar ? 'النوع' : 'Type', ar ? 'المبلغ' : 'Amount', ar ? 'البيان' : 'Description']}
            rows={rep.transfers.rows}
            rowKey={(r) => r.id}
            emptyText={ar ? 'لا توجد تحويلات في الفترة' : 'No transfers in this period'}
            renderRow={(r) => (
              <>
                <td className="p-2">{r.date}</td>
                <td className="p-2 font-bold">{r.boxName} ({r.boxCode})</td>
                <td className="p-2">{r.txType}</td>
                <td className="p-2 font-bold">{money(r.amount)}</td>
                <td className="p-2">{r.description || '—'}</td>
              </>
            )}
          />
        </Section>
      )}

      {tab === 'rooms' && (
        <Section title={ar ? 'حالة الغرف الآن' : 'Room status now'}>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs text-center">
            {rep.roomStatus.byStatus.map((r) => (
              <div key={r.status} className="rounded-xl border bg-slate-50 dark:bg-slate-800 px-2 py-2">
                <div className="text-[11px] font-bold text-slate-500">{r.status}</div>
                <div className="text-base font-black leading-tight">{r.count}</div>
              </div>
            ))}
          </div>
          <div className="text-xs text-slate-500 font-bold">
            {ar ? 'إجمالي الغرف:' : 'Total rooms:'} {rep.roomStatus.totalRooms} • {ar ? 'مشغولة اليوم:' : 'Occupied today:'} {rep.today.occupiedRooms} ({rep.today.occupancyPct}%)
          </div>
        </Section>
      )}

      {tab === 'occupancy' && (
        <Section title={ar ? 'الإشغال اليومي (الفترة)' : 'Daily occupancy (period)'}>
          <PagedTable
            columns={[ar ? 'التاريخ' : 'Date', ar ? 'غرف مشغولة' : 'Occupied', ar ? 'إجمالي الغرف' : 'Total rooms', ar ? 'نسبة الإشغال %' : 'Occupancy %']}
            rows={rep.occupancyDaily}
            rowKey={(r) => r.date}
            emptyText={ar ? 'لا توجد بيانات إشغال' : 'No occupancy data'}
            renderRow={(r) => (
              <>
                <td className="p-2 font-bold">{r.date}</td>
                <td className="p-2">{r.occupied}</td>
                <td className="p-2">{r.totalRooms}</td>
                <td className="p-2 font-bold">{r.occupancyPct}%</td>
              </>
            )}
          />
        </Section>
      )}

      {tab === 'room-performance' && (
        <div className="space-y-4">
          <Section title={ar ? 'أداء الغرف حسب النوع' : 'Room performance by type'}>
            <PagedTable
              columns={[ar ? 'نوع الغرفة' : 'Room type', ar ? 'الغرف' : 'Rooms', ar ? 'الليالي' : 'Nights', ar ? 'الإيراد' : 'Revenue', ar ? 'إشغال %' : 'Occ %', 'ADR', 'RevPAR']}
              rows={rep.roomPerformance}
              rowKey={(r) => r.roomTypeId}
              emptyText={ar ? 'لا توجد أنواع غرف' : 'No room types'}
              renderRow={(r) => (
                <>
                  <td className="p-2 font-bold">{r.roomType}</td>
                  <td className="p-2">{r.rooms}</td>
                  <td className="p-2">{r.nights}</td>
                  <td className="p-2 font-bold">{money(r.revenue)}</td>
                  <td className="p-2">{r.occupancyPct}%</td>
                  <td className="p-2">{money(r.adr)}</td>
                  <td className="p-2">{money(r.revPar)}</td>
                </>
              )}
            />
          </Section>
          <Section title={ar ? 'إيرادات حسب الغرفة' : 'Revenue by room'}>
            <p className="text-[11px] text-slate-500">
              {ar
                ? 'إيراد كل إقامة يُنسب كاملًا للغرفة عن أي مدى تتداخل معه — مجموع هذا الجدول يساوي إجمالي إيراد الغرف في الملخص العام.'
                : 'Each stay’s full revenue is attributed to its room for any range it overlaps — this table sums exactly to total room revenue in the overview.'}
            </p>
            <PagedTable
              columns={[ar ? 'الغرفة' : 'Room', ar ? 'نوع الغرفة' : 'Room type', ar ? 'الليالي المباعة' : 'Nights sold', ar ? 'الإيراد' : 'Revenue', 'ADR']}
              rows={rep.revenueByRoom}
              rowKey={(r) => r.roomId}
              emptyText={ar ? 'لا توجد إقامات في الفترة' : 'No stays in this period'}
              renderRow={(r) => (
                <>
                  <td className="p-2 font-bold">{r.roomNumber}</td>
                  <td className="p-2">{r.roomType}</td>
                  <td className="p-2">{r.nights}</td>
                  <td className="p-2 font-bold">{money(r.revenue)}</td>
                  <td className="p-2">{money(r.adr)}</td>
                </>
              )}
            />
            <div className="text-xs font-bold">
              {ar ? 'الإجمالي:' : 'Total:'} {money(rep.revenueByRoom.reduce((s, r) => s + Number(r.revenue || 0), 0))} — {ar ? 'يطابق إجمالي إيراد الغرف' : 'matches total room revenue'} ({money(rep.hotelKpis.totalRoomRevenue)})
            </div>
          </Section>
        </div>
      )}

      <PrintModal open={printOpen} onClose={() => setPrintOpen(false)} title={ar ? `تقرير ${activeTab.ar} — ${property?.name_ar || 'الفندق'}` : `${property?.name_en || property?.name_ar || 'Hotel'} ${activeTab.en} Report`} lang={lang} property={property}>
        <div className="space-y-2 text-xs">
          <div>{ar ? 'الفترة:' : 'Period:'} {rep.period.startDate} ← {rep.period.endDate}</div>
          <div>ADR: {money(rep.hotelKpis.adr)} | RevPAR: {money(rep.hotelKpis.revPar)} | {ar ? 'إشغال' : 'Occupancy'}: {rep.hotelKpis.occupancyPct}%</div>
          <div>{ar ? 'إيراد الغرف:' : 'Room revenue:'} {money(rep.hotelKpis.totalRoomRevenue)}</div>
          <div>{ar ? 'إجمالي الإيراد:' : 'Total revenue:'} {money(rep.financial.totalRevenue)} | {ar ? 'إجمالي المصروف:' : 'Total expense:'} {money(rep.financial.totalExpense)} | {ar ? 'صافي الدخل:' : 'Net income:'} {money(rep.financial.netIncome)}</div>
          <div>{ar ? 'صافي التدفق النقدي:' : 'Net cash flow:'} {money(rep.financial.cashFlow.netCashFlow)}</div>
          <div>{ar ? 'الميزان:' : 'Trial balance:'} {rep.financial.trialBalance.totals.period_is_balanced ? (ar ? 'متوازن ✓' : 'Balanced ✓') : (ar ? 'فرق ⚠' : 'Difference ⚠')}</div>
        </div>
      </PrintModal>
    </div>
  );
};
