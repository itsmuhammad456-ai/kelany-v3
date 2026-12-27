import { Router } from 'express';
import * as XLSX from 'xlsx';
import { getDb } from '../db/database.ts';
import { safeSpreadsheetText } from '../utils/spreadsheet.ts';
import { type AuthedRequest, requireAuth, requirePermission, runIdempotent } from '../middleware/auth.ts';
import {
  OwnerReportError,
  getOwnerReport,
  getOwnerSnapshot,
  listOwnerSnapshots,
  parseOwnerPeriod,
  saveOwnerSnapshot,
  type OwnerReport
} from '../services/ownerReportService.ts';

/**
 * Owner/partner periodic reports (migration 065) — owner/manager only
 * (`owner_reports.view`, granted to SYSTEM_ADMIN + HOTEL_MANAGER).
 * Read-only over money; the only write stores a report snapshot.
 * Excel is a real .xlsx workbook built from the same report object
 * the page shows, so exported numbers equal on-screen numbers.
 */
export const ownerReportRouter = Router();

const VIEW = requirePermission('owner_reports.view');

function periodFromQuery(req: AuthedRequest) {
  return parseOwnerPeriod(req.query as Record<string, unknown>);
}

ownerReportRouter.get('/owner-reports', requireAuth, VIEW, async (req: AuthedRequest, res) => {
  const report = await getOwnerReport(getDb(), req.user!.propertyId, periodFromQuery(req));
  res.json(report);
});

ownerReportRouter.get('/owner-reports/snapshots', requireAuth, VIEW, async (req: AuthedRequest, res) => {
  res.json({ snapshots: await listOwnerSnapshots(getDb(), req.user!.propertyId) });
});

ownerReportRouter.post('/owner-reports/snapshots', requireAuth, VIEW, async (req: AuthedRequest, res) => {
  // QA 2026-12-24: OWNER is view-only — storing/refreshing a snapshot
  // is a write and stays with admin/manager.
  if (!['SYSTEM_ADMIN', 'HOTEL_MANAGER'].includes(req.user!.roleCode)) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'حفظ ملخص تقرير المالك لمدير النظام أو مدير الفندق فقط — دور المالك للعرض فقط' });
    return;
  }
  await runIdempotent(req, res, async (db) => {
    const b = (req.body || {}) as Record<string, unknown>;
    const period = parseOwnerPeriod(b);
    const { snapshot, alreadyExisted } = await saveOwnerSnapshot(db, req.user!.propertyId, period, 'MANUAL', req.user!.id);
    return { statusCode: alreadyExisted ? 200 : 201, body: { snapshot, alreadyExisted } };
  });
});

ownerReportRouter.get('/owner-reports/snapshots/:id', requireAuth, VIEW, async (req: AuthedRequest, res) => {
  res.json(await getOwnerSnapshot(getDb(), req.user!.propertyId, Number(req.params.id)));
});

/** Neutralise spreadsheet formula injection in text cells (partner /
 * account names are user-entered): a leading = + - @ (after spaces)
 * is prefixed with an apostrophe so Excel shows text, never a formula. */
function safeCell(v: string | number): string | number {
  // QA 2026-12-27: shared rule — also %/bidi (spreadsheet.ts).
  return typeof v !== 'string' ? v : safeSpreadsheetText(v);
}
function safeSheet(rows: Array<Array<string | number>>) {
  return XLSX.utils.aoa_to_sheet(rows.map((r) => r.map(safeCell)));
}

function buildWorkbook(report: OwnerReport): Buffer {
  const wb = XLSX.utils.book_new();
  const cur = report.currency;
  const summary: Array<Array<string | number>> = [
    ['تقرير مالك/شريك', report.period.labelAr],
    ['الفترة من', report.period.startDate],
    ['الفترة إلى', report.period.endDate],
    ['عدد الأيام', report.period.days],
    ['العملة الأساسية', cur],
    [],
    ['البند', `المبلغ (${cur})`, 'الفترة السابقة', 'الفرق', 'الفرق %'],
    ['إجمالي الإيرادات', report.totalRevenue, report.previous.totalRevenue, report.previous.deltas.totalRevenue.amount, report.previous.deltas.totalRevenue.pct ?? '—'],
    ['إجمالي المصروفات', report.totalExpense, report.previous.totalExpense, report.previous.deltas.totalExpense.amount, report.previous.deltas.totalExpense.pct ?? '—'],
    ['صافي الربح (الإيرادات − المصروفات)', report.netProfit, report.previous.netProfit, report.previous.deltas.netProfit.amount, report.previous.deltas.netProfit.pct ?? '—'],
    [],
    ['مؤشرات التشغيل', 'القيمة', 'الفترة السابقة'],
    ['عدد الغرف', report.kpis.totalRooms, report.previous.kpis.totalRooms],
    ['الليالي المباعة', report.kpis.roomNightsSold, report.previous.kpis.roomNightsSold],
    ['الليالي المتاحة (غرف × أيام)', report.kpis.roomNightsAvailable, report.previous.kpis.roomNightsAvailable],
    ['نسبة الإشغال %', report.kpis.occupancyPct, report.previous.kpis.occupancyPct],
    ['متوسط سعر الليلة ADR (إيراد غرف القيود ÷ الليالي المباعة)', report.kpis.adr, report.previous.kpis.adr],
    ['RevPAR (إيراد غرف القيود ÷ الليالي المتاحة)', report.kpis.revPar, report.previous.kpis.revPar],
    [],
    ['مطابقة القيود', 'النتيجة'],
    ['تفصيل الإيرادات = إجمالي الإيرادات', report.reconciliation.revenueBreakdownEqualsTotal ? 'مطابق ✓' : 'فرق ⚠'],
    ['تفصيل المصروفات = إجمالي المصروفات', report.reconciliation.expenseBreakdownEqualsTotal ? 'مطابق ✓' : 'فرق ⚠'],
    ['الصافي = الإيرادات − المصروفات', report.reconciliation.netEqualsRevenueMinusExpense ? 'مطابق ✓' : 'فرق ⚠'],
    ['ميزان مراجعة الفترة متوازن (مدين = دائن)', report.reconciliation.trialBalancePeriodBalanced ? 'متوازن ✓' : 'فرق ⚠'],
    ['صافي الفترة المقفلة (3102)', report.reconciliation.closedPeriodNet ?? 'الفترة غير مقفلة بالكامل'],
    ['الصافي = صافي الإقفال 3102', report.reconciliation.netEqualsClosedPeriodNet === null ? 'لا ينطبق' : report.reconciliation.netEqualsClosedPeriodNet ? 'مطابق ✓' : 'فرق ⚠'],
    ['مستحق الشركاء 2305 نهاية الفترة', report.reconciliation.payable2305AsOfEnd],
    ['مجموع متبقي الشركاء = 2305', report.reconciliation.partnerRemainingEquals2305 ? 'مطابق ✓' : 'فرق ⚠']
  ];
  XLSX.utils.book_append_sheet(wb, safeSheet(summary), 'ملخص');

  const revenue: Array<Array<string | number>> = [['المصدر', 'الحساب', 'الكود', `مدين (${cur})`, `دائن (${cur})`, `المبلغ (${cur})`, '% من الإيرادات']];
  for (const src of report.revenueBySource) {
    revenue.push([src.labelAr, '', '', '', '', src.amount, src.pctOfTotal]);
    for (const a of src.accounts) revenue.push(['', a.nameAr, a.code, a.debit, a.credit, a.amount, a.pctOfTotal]);
  }
  revenue.push(['إجمالي الإيرادات', '', '', '', '', report.totalRevenue, 100]);
  XLSX.utils.book_append_sheet(wb, safeSheet(revenue), 'إيرادات');

  const expenses: Array<Array<string | number>> = [['فئة المصروف (حساب القيود)', 'الكود', `مدين (${cur})`, `دائن (${cur})`, `المبلغ (${cur})`, '% من المصروفات']];
  for (const a of report.expenseAccounts) expenses.push([a.nameAr, a.code, a.debit, a.credit, a.amount, a.pctOfTotal]);
  expenses.push(['إجمالي المصروفات', '', '', '', report.totalExpense, 100]);
  XLSX.utils.book_append_sheet(wb, safeSheet(expenses), 'مصروفات');

  const partners: Array<Array<string | number>> = [[
    'الشريك', 'النسبة %', `حصة صافي الفترة (${cur})`, `وُزّع له في الفترة (${cur})`,
    `سحب في الفترة (${cur})`, `المتبقي المستحق نهاية الفترة (${cur})`, `سحوبات معلقة الآن (${cur})`
  ]];
  for (const p of report.partners) {
    partners.push([
      p.nameAr, p.sharePercent,
      p.entitlementFromPeriod ?? 'محجوب — النسب لا تساوي 100%',
      p.distributedInPeriod, p.withdrawnInPeriod, p.remainingPayable, p.pendingWithdrawalNow
    ]);
  }
  partners.push([
    'الإجمالي', report.sharesSum,
    report.reconciliation.entitlementSum ?? '—',
    report.partnerTotals.distributedInPeriod,
    report.partnerTotals.withdrawnInPeriod,
    report.partnerTotals.remainingPayable,
    report.partnerTotals.pendingWithdrawalNow
  ]);
  if (report.sharesWarning) partners.push([report.sharesWarning]);
  XLSX.utils.book_append_sheet(wb, safeSheet(partners), 'شركاء');

  const comparison: Array<Array<string | number>> = [['المصدر', `الفترة (${cur})`, `السابقة (${cur})`, 'الفرق', 'الفرق %']];
  for (const s of report.revenueBySource) {
    const d = report.previous.deltas.revenueBySource.find((x) => x.key === s.key);
    const prevAmt = report.previous.revenueBySource.find((x) => x.key === s.key)?.amount || 0;
    comparison.push([s.labelAr, s.amount, prevAmt, d?.amount ?? 0, d?.pct ?? '—']);
  }
  comparison.push(['إجمالي الإيرادات', report.totalRevenue, report.previous.totalRevenue, report.previous.deltas.totalRevenue.amount, report.previous.deltas.totalRevenue.pct ?? '—']);
  comparison.push(['إجمالي المصروفات', report.totalExpense, report.previous.totalExpense, report.previous.deltas.totalExpense.amount, report.previous.deltas.totalExpense.pct ?? '—']);
  comparison.push(['صافي الربح', report.netProfit, report.previous.netProfit, report.previous.deltas.netProfit.amount, report.previous.deltas.netProfit.pct ?? '—']);
  XLSX.utils.book_append_sheet(wb, safeSheet(comparison), 'مقارنة');

  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

ownerReportRouter.get('/owner-reports/export.xlsx', requireAuth, VIEW, async (req: AuthedRequest, res) => {
  const period = periodFromQuery(req);
  const report = await getOwnerReport(getDb(), req.user!.propertyId, period);
  const buf = buildWorkbook(report);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="kelany-owner-report-${period.startDate}_${period.endDate}.xlsx"`
  );
  res.send(buf);
});

// Arabic validation errors instead of a generic 500.
ownerReportRouter.use((err: unknown, _req: AuthedRequest, res: any, next: any) => {
  if (err instanceof OwnerReportError) {
    return res.status(err.statusCode).json({ error: err.code, message: err.message });
  }
  return next(err);
});
