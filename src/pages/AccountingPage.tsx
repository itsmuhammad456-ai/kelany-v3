import React, { useEffect, useMemo, useState } from 'react';
import { HelpTip } from '../components/HelpTip';
import { PrintModal } from '../components/PrintModal';
import { HELP } from '../lib/helpTexts';
import { Calculator, RotateCcw, Plus, Lock, X, Eye, Pencil, Trash2, Download, Printer, Search, Landmark, Scale, FileText, ChevronDown, ChevronRight, AlertTriangle } from 'lucide-react';
import type { HotelProperty, Lang, RouteKey, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { policyFromSettings, SENSITIVE_BUTTONS_OFF, type SensitiveButtonPolicy } from '../lib/sensitiveButtons';
import { fmtMoney } from '../i18n';
import { downloadCsv } from '../lib/csv';
import { errMessage } from '../lib/errors';
import { statusLabel } from '../lib/statusAr';
import { cairoToday } from '../lib/dates';

type CoaAccount = {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  account_type: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'EXPENSE';
  parent_id: number | null;
  is_postable: number;
  system_role: string;
  is_active: number;
};

type JournalLine = {
  id: number;
  account_id: number;
  account_code: string;
  account_name_ar: string;
  account_name_en: string;
  debit: number;
  credit: number;
  description: string;
  cost_center_code?: string | null;
  cost_center_name_ar?: string | null;
};

type Journal = {
  id: number;
  entry_number: string;
  entry_date: string;
  source_module: string;
  source_id: string;
  reference_number: string;
  description: string;
  status: string;
  is_manual: number;
  reversal_of_entry_id: number | null;
  reversed_by_entry_id: number | null;
  total_debit: number;
  total_credit: number;
  created_by_name: string;
  created_at?: string;
  approved_by_name?: string | null;
  approval_request_number?: string | null;
  approval_status?: string | null;
  lines: JournalLine[];
};

type TxRow = Journal & {
  activity: string;
  cash_boxes: Array<{ id: number; code: string; name_ar: string }>;
  pending_age_days: number | null;
};
type TxData = { transactions: TxRow[]; total: number; page: number; pages: number; limit: number; cashBoxes: Array<{ id: number; code: string; name_ar: string }> };

// Item 5 — Transactions Center activity labels (must match
// server/services/transactionsCenterService.ts).
const TX_ACTIVITY_AR: Record<string, string> = {
  ROOMS: 'غرف',
  BUFFET: 'بوفيه',
  LAUNDRY: 'لاندري',
  TOURS: 'رحلات',
  EXPENSES: 'مصروفات',
  HR: 'موارد بشرية',
  CASH: 'خزينة ونقدية',
  INVENTORY: 'مخزون وصيانة',
  OTHER: 'أخرى'
};
const TX_ACTIVITY_EN: Record<string, string> = {
  ROOMS: 'Rooms',
  BUFFET: 'Buffet',
  LAUNDRY: 'Laundry',
  TOURS: 'Tours',
  EXPENSES: 'Expenses',
  HR: 'HR',
  CASH: 'Cash & treasury',
  INVENTORY: 'Inventory & maintenance',
  OTHER: 'Other'
};

type TbAccount = {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  account_type: string;
  total_debit: number;
  total_credit: number;
  period_debit: number;
  period_credit: number;
  opening_debit: number;
  opening_credit: number;
  opening_balance: number;
  period_net_balance: number;
  net_balance: number;
  debit_balance: number;
  credit_balance: number;
};

type Tb = { accounts: TbAccount[]; totals: { total_debit: number; total_credit: number; is_balanced: boolean; period_debit: number; period_credit: number; period_is_balanced: boolean } };

type CostCenter = { id: number; code: string; name_ar: string; name_en: string };
type LedgerLine = { id: number; journal_entry_id: number; entry_number: string; entry_date: string; entry_description: string; source_module: string; status: string; account_code: string; account_name_ar: string; debit: number; credit: number; running_balance: number };
type LedgerData = { lines: LedgerLine[]; openingBalance: number; total: number; page: number; pages: number; limit: number };
type MonthlyPnl = { months: Array<{ month: string; revenue: number; expense: number; netIncome: number }>; accounts: Array<{ id: number; code: string; name_ar: string; account_type: string; monthly: Record<string, number> }> };
type ArAging = { rows: Array<{ accountId: number; accountCode: string; accountNameAr: string; partyType: string; partyId: number | null; partyName: string; current: number; d31: number; d61: number; d91: number; total: number; checkedOutWithBalance: boolean }>; totals: { current: number; d31: number; d61: number; d91: number; total: number } };
type DeptPnl = { centers: Array<{ id: number | null; code: string; name_ar: string; revenue: number; expense: number; netIncome: number; accounts: Array<{ id: number; code: string; name_ar: string; account_type: string; net: number }> }>; totals: { revenue: number; expense: number; netIncome: number } };
type CashDrift = { rows: Array<{ containerId: number; containerCode: string; containerNameAr: string; currency: string; kind: string; containerTotalNative: number; containerTotalBase: number; glBalance: number; glCombined: number; difference: number; status: 'OK' | 'DRIFT' | 'FX_REVALUATION'; note: string; fxUnconverted: boolean }>; grandGlTotal: number; grandContainerTotalBase: number; grandDifference: number; isBalanced: boolean; fxUnconvertedCurrencies: string[] };
// Item 10 (GAP §10) — owner view: liquidity distribution + financial
// tasks. Same payload as GET /api/accounting/owner-tasks.
type LiquidityContainer = { id: number; code: string; nameAr: string; currency: string; totalNative: number; totalBase: number | null; fxUnconverted: boolean };
type LiquidityGroup = { key: 'cash' | 'wallets' | 'banks' | 'other'; labelAr: string; labelEn: string; totalBase: number; containers: LiquidityContainer[] };
type LiquidityBox = { id: number; code: string; nameAr: string; nameEn: string; totalBase: number };
type OwnerTaskItem = { kind: 'APPROVAL' | 'SHIFT_VARIANCE' | 'CHANNEL_SETTLEMENT'; id: number; ref: string; titleAr: string; titleEn: string; detailAr: string; detailEn: string; amount: number; currency: string; ageDays: number; createdAt: string; route: 'approvals' | 'shifts' | 'channels' };
type OwnerTasksData = {
  liquidity: { currency: string; grandTotalBase: number; groups: LiquidityGroup[]; boxes: LiquidityBox[]; fxUnconvertedCurrencies: string[] };
  tasks: { counts: { approvals: number; shifts: number; settlements: number; total: number }; items: OwnerTaskItem[] };
};
type ClosePreview = { period: Period; trialBalanceBalanced: boolean; trialBalanceTotalDebit: number; trialBalanceTotalCredit: number; draftJournalsInPeriod: number; pendingApprovals: number; netIncome: number; closingLines: Array<{ accountId: number; code: string; name_ar: string; debit: number; credit: number }>; retainedEarningsAccount: { id: number; code: string; name_ar: string } | null };
type CashContainer = { id: number; code: string; name_ar: string; currency: string; balance: number; is_active: number };

type Statements = {
  incomeStatement: { revenues: TbAccount[]; expenses: TbAccount[]; totalRevenue: number; totalExpense: number; netIncome: number };
  balanceSheet: { assets: TbAccount[]; liabilities: TbAccount[]; equity: TbAccount[]; totalAssets: number; totalLiabilities: number; totalEquityBase: number; netIncome: number; totalLiabilitiesAndEquity: number };
  cashFlow: { cashInflows: number; cashOutflows: number; netCashFlow: number; fxUnconvertedCurrencies?: string[] };
};

type Period = { id: number; period_name: string; start_date: string; end_date: string; status: string };
type Invoice = {
  id: number; invoice_number: string; guest_name_ar: string; booking_number: string; issue_date: string;
  total_amount: number; paid_amount: number; status: string;
  document_type?: string; currency?: string; receiver_name?: string; receiver_type?: string; receiver_tax_id?: string;
  related_invoice_number?: string | null; subtotal?: number; discount_amount?: number; tax_amount?: number;
  service_charge_amount?: number; issuer_name?: string; issuer_tax_number?: string; amount_in_words?: string;
  internal_uuid?: string; issued_at?: string; credit_reason?: string; fx_rate?: number;
};
type InvoiceLine = { id: number; description: string; quantity: number; unit_price: number; tax_amount: number; line_total: number; discount_amount?: number; service_amount?: number; tax_rate?: number };
type InvoiceDetail = { invoice: Invoice; lines: InvoiceLine[]; creditNotes: Array<{ id: number; invoice_number: string; total_amount: number; credit_reason: string }>; etaWarnings: string[]; disclaimerAr: string };
const ETA_DISCLAIMER = 'تنسيق متوافق للتصدير، الربط الرسمي بمنظومة الفاتورة الإلكترونية خطوة منفصلة — الفاتورة لم تُرسل لمصلحة الضرائب ولم تحصل على UUID رسمي منها.';
const DOC_TYPE_AR: Record<string, string> = { i: 'فاتورة', c: 'إشعار دائن', d: 'إشعار مدين' };

const ACCOUNT_TYPES = ['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE'] as const;
const TYPE_AR: Record<string, string> = {
  ASSET: 'الأصول',
  LIABILITY: 'الالتزامات',
  EQUITY: 'حقوق الملكية',
  REVENUE: 'الإيرادات',
  EXPENSE: 'المصروفات'
};
const TYPE_EN: Record<string, string> = {
  ASSET: 'Assets',
  LIABILITY: 'Liabilities',
  EQUITY: 'Equity',
  REVENUE: 'Revenue',
  EXPENSE: 'Expenses'
};

function ModalShell({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className="fixed inset-0 bg-black/55 backdrop-blur-xs z-50 flex items-center justify-center p-4">
      <div className={`bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full ${wide ? 'max-w-2xl' : 'max-w-lg'} max-h-[90dvh] flex flex-col shadow-2xl`}>
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h3 className="font-extrabold text-base text-slate-900 dark:text-white">{title}</h3>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-5 h-5" /></button>
        </div>
        <div className="p-5 overflow-y-auto space-y-3 text-xs flex-1">{children}</div>
      </div>
    </div>
  );
}

const inputCls = 'w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800';
const labelCls = 'block font-bold mb-1 text-slate-600 dark:text-slate-300';

const AR_MONTH_NAMES = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];

// --- Owner-first card: one plain-Arabic number, clickable to its detail. ---
function OwnerCard({ testId, label, sub, value, hint, tone, onClick }: {
  testId: string;
  label: string;
  sub: string;
  value: string;
  hint: string;
  tone: 'in' | 'out' | 'profit' | 'cash' | 'due';
  onClick: () => void;
}) {
  const toneCls = {
    in: 'text-emerald-600',
    out: 'text-rose-600',
    profit: 'text-[#0d2a45] dark:text-[#c9a227]',
    cash: 'text-[#0d2a45] dark:text-white',
    due: 'text-amber-600'
  }[tone];
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className="text-start bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 space-y-1 cursor-pointer hover:border-[#c9a227] hover:shadow-md transition-shadow"
    >
      <div className="text-[11px] font-bold text-slate-500">{label}</div>
      <div className={`text-[22px] leading-7 font-extrabold ${toneCls}`} dir="ltr" style={{ textAlign: 'right' }}>{value}</div>
      <div className="text-[11px] text-slate-400">{sub}</div>
      <div className="text-[11px] font-bold text-amber-600 pt-0.5">{hint} ←</div>
    </button>
  );
}

export const AccountingPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number; onNavigate?: (r: RouteKey) => void }> = ({
  lang,
  property,
  refreshSignal,
  onNavigate
}) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const [tab, setTab] = useState<'owner' | 'journals' | 'transactions' | 'tb' | 'statements' | 'coa' | 'invoices' | 'ledger' | 'reports'>('owner');
  const [me, setMe] = useState<UserSession | null>(null);
  // Sensitive-button policy (GAP §8, item 8) — the CoA hard-delete
  // button shows only when its switch is ON (and the user is a
  // manager/admin, checked below). Defaults to ALL OFF while settings
  // load, so the button stays hidden rather than flashing visible.
  const [policy, setPolicy] = useState<SensitiveButtonPolicy>(SENSITIVE_BUTTONS_OFF);
  const isAdmin = me?.roleCode === 'SYSTEM_ADMIN' || me?.roleCode === 'HOTEL_MANAGER';

  const [coa, setCoa] = useState<CoaAccount[]>([]);
  const [costCenters, setCostCenters] = useState<CostCenter[]>([]);
  const [periods, setPeriods] = useState<Period[]>([]);
  const [journals, setJournals] = useState<Journal[]>([]);
  const [jTotal, setJTotal] = useState(0);
  const [jPage, setJPage] = useState(1);
  const [jPages, setJPages] = useState(1);
  const [tb, setTb] = useState<Tb | null>(null);
  const [statements, setStatements] = useState<Statements | null>(null);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [invQ, setInvQ] = useState('');
  const [invType, setInvType] = useState('');
  const [invDetail, setInvDetail] = useState<InvoiceDetail | null>(null);
  const [invPrint, setInvPrint] = useState(false);
  const [genModal, setGenModal] = useState<null | { bookingNumber: string; receiverType: string; receiverName: string; receiverTaxId: string; receiverAddress: string }>(null);
  const [creditModal, setCreditModal] = useState<null | { invoice: Invoice; amount: string; reason: string }>(null);
  // Ledger tab
  const [ledgerAccountId, setLedgerAccountId] = useState('');
  const [ledgerFrom, setLedgerFrom] = useState('');
  const [ledgerTo, setLedgerTo] = useState('');
  const [ledgerPage, setLedgerPage] = useState(1);
  const [ledger, setLedger] = useState<LedgerData | null>(null);
  // Reports tab
  const [reportSub, setReportSub] = useState<'monthly' | 'departments' | 'ar' | 'drift'>('monthly');
  const [monthlyPnl, setMonthlyPnl] = useState<MonthlyPnl | null>(null);
  const [arAging, setArAging] = useState<ArAging | null>(null);
  const [deptPnl, setDeptPnl] = useState<DeptPnl | null>(null);
  const [cashDrift, setCashDrift] = useState<CashDrift | null>(null);
  // Item 10 (GAP §10) — owner liquidity distribution + financial tasks.
  const [ownerTasks, setOwnerTasks] = useState<OwnerTasksData | null>(null);
  // Close preview + commission settle modals
  const [closePreview, setClosePreview] = useState<ClosePreview | null>(null);
  const [settleModal, setSettleModal] = useState<{ amount: string; containerId: string; reference: string; notes: string } | null>(null);
  const [containers, setContainers] = useState<CashContainer[]>([]);
  const [msg, setMsg] = useState('');
  const [msgKind, setMsgKind] = useState<'ok' | 'err'>('ok');

  // Transactions Center (item 5) — read-only unified view over journals.
  const [txRows, setTxRows] = useState<TxRow[]>([]);
  const [txTotal, setTxTotal] = useState(0);
  const [txPage, setTxPage] = useState(1);
  const [txPages, setTxPages] = useState(1);
  const [txCashBoxes, setTxCashBoxes] = useState<Array<{ id: number; code: string; name_ar: string }>>([]);
  const [txDetail, setTxDetail] = useState<TxRow | null>(null);
  const [txFrom, setTxFrom] = useState('');
  const [txTo, setTxTo] = useState('');
  const [txStatus, setTxStatus] = useState('');
  const [txType, setTxType] = useState('');
  const [txCashBox, setTxCashBox] = useState('');
  const [txActivity, setTxActivity] = useState('');
  const [txAge, setTxAge] = useState('');
  const [txQ, setTxQ] = useState('');

  // Journal filters
  const [fFrom, setFFrom] = useState('');
  const [fTo, setFTo] = useState('');
  const [fAccount, setFAccount] = useState('');
  const [fSource, setFSource] = useState('');
  const [fStatus, setFStatus] = useState('');
  const [fQ, setFQ] = useState('');
  // TB: hide zero-balance rows (default on — the COA tab is the model)
  const [hideZero, setHideZero] = useState(true);

  // TB / statements date range
  const [tbFrom, setTbFrom] = useState('');
  const [tbTo, setTbTo] = useState('');
  const [stFrom, setStFrom] = useState('');
  const [stTo, setStTo] = useState('');

  // COA tree expand state
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  // Modals
  const [coaModal, setCoaModal] = useState<{ id?: number; code: string; name_ar: string; name_en: string; account_type: string; parent_id: string; is_postable: boolean; is_active: boolean } | null>(null);
  const [coaDelete, setCoaDelete] = useState<CoaAccount | null>(null);
  const [jeDetail, setJeDetail] = useState<Journal | null>(null);
  const [jeReverseReason, setJeReverseReason] = useState('');
  const [jeNew, setJeNew] = useState<null | {
    entryDate: string;
    description: string;
    referenceNumber: string;
    lines: Array<{ accountId: string; debit: string; credit: string; description: string; costCenterId: string }>;
  }>(null);

  const flash = (text: string, kind: 'ok' | 'err' = 'ok') => {
    setMsg(text);
    setMsgKind(kind);
  };

  const loadInvoices = async (q = invQ, type = invType) => {
    const params = new URLSearchParams();
    if (q.trim()) params.set('q', q.trim());
    if (type) params.set('type', type);
    const res = await apiFetch<{ invoices: Invoice[] }>(`/api/invoices${params.toString() ? `?${params}` : ''}`);
    setInvoices(res.invoices);
  };
  const openInvoice = async (id: number) => {
    try { setInvDetail(await apiFetch<InvoiceDetail>(`/api/invoices/${id}`)); }
    catch (e) { flash(errMessage(e), 'err'); }
  };
  const downloadEtaJson = async (inv: Invoice) => {
    try {
      const res = await apiFetch<unknown>(`/api/invoices/${inv.id}/eta-json`);
      const blob = new Blob([JSON.stringify(res, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `${inv.invoice_number}-eta.json`; a.click();
      URL.revokeObjectURL(url);
      flash(ar ? 'تم تصدير ملف JSON بتنسيق مصلحة الضرائب (تصدير فقط — لم يُرسل للمصلحة).' : 'ETA-format JSON exported (export only — not submitted).');
    } catch (e) { flash(errMessage(e), 'err'); }
  };
  const submitGenerate = async () => {
    if (!genModal) return;
    try {
      const res = await apiFetch<{ invoiceId: number; invoiceNumber: string }>('/api/invoices/generate', {
        method: 'POST',
        body: JSON.stringify({ bookingNumber: genModal.bookingNumber.trim(), receiverType: genModal.receiverType, receiverName: genModal.receiverName.trim(), receiverTaxId: genModal.receiverTaxId.trim(), receiverAddress: genModal.receiverAddress.trim() })
      });
      setGenModal(null);
      flash(ar ? `تم إصدار الفاتورة ${res.invoiceNumber} برقم مسلسل.` : `Invoice ${res.invoiceNumber} issued.`);
      await loadInvoices();
      await openInvoice(res.invoiceId);
    } catch (e) { flash(errMessage(e), 'err'); }
  };
  const submitCredit = async () => {
    if (!creditModal) return;
    try {
      const res = await apiFetch<{ creditNoteNumber: string; remainingAfter: number }>(`/api/invoices/${creditModal.invoice.id}/credit-note`, {
        method: 'POST',
        body: JSON.stringify({ amount: creditModal.amount === '' ? undefined : Number(creditModal.amount), reason: creditModal.reason.trim() })
      });
      setCreditModal(null);
      flash(ar ? `تم إصدار الإشعار الدائن ${res.creditNoteNumber} مرتبطًا بالفاتورة الأصلية (لم تُحذف ولم تُعدَّل). المتبقي من الفاتورة: ${res.remainingAfter}` : `Credit note ${res.creditNoteNumber} issued, linked to the original.`);
      await loadInvoices();
      if (invDetail) await openInvoice(invDetail.invoice.id);
    } catch (e) { flash(errMessage(e), 'err'); }
  };

  const loadBase = async () => {
    const [cRes, tRes, sRes, iRes, meRes, contRes, setRes] = await Promise.all([
      apiFetch<{ accounts: CoaAccount[]; periods: Period[]; costCenters?: CostCenter[] }>('/api/accounting/coa'),
      apiFetch<Tb>(`/api/accounting/trial-balance${tbFrom || tbTo ? `?startDate=${tbFrom}&endDate=${tbTo}` : ''}`),
      apiFetch<Statements>(`/api/accounting/statements${stFrom || stTo ? `?startDate=${stFrom}&endDate=${stTo}` : ''}`),
      apiFetch<{ invoices: Invoice[] }>('/api/invoices'),
      apiFetch<{ user: UserSession }>('/api/auth/me').catch(() => ({ user: null as unknown as UserSession })),
      apiFetch<{ containers: CashContainer[] }>('/api/cash/containers').catch(() => ({ containers: [] as CashContainer[] })),
      apiFetch<{ settings: Record<string, string> }>('/api/settings').catch(() => ({ settings: {} as Record<string, string> }))
    ]);
    setCoa(cRes.accounts);
    setCostCenters(cRes.costCenters || []);
    setContainers(contRes.containers);
    setPeriods(cRes.periods);
    setTb(tRes);
    setStatements(sRes);
    setInvoices(iRes.invoices);
    if (meRes.user) setMe(meRes.user);
    setPolicy(policyFromSettings(setRes.settings));
  };

  const loadTransactions = async () => {
    const q = new URLSearchParams();
    if (txFrom) q.set('startDate', txFrom);
    if (txTo) q.set('endDate', txTo);
    if (txStatus) q.set('status', txStatus);
    if (txType) q.set('type', txType);
    if (txCashBox) q.set('cashBoxId', txCashBox);
    if (txActivity) q.set('activity', txActivity);
    if (txAge) q.set('pendingAge', txAge);
    if (txQ.trim()) q.set('q', txQ.trim());
    q.set('page', String(txPage));
    q.set('limit', '15');
    const res = await apiFetch<TxData>(`/api/accounting/transactions?${q.toString()}`);
    setTxRows(res.transactions);
    setTxTotal(res.total);
    setTxPages(res.pages);
    setTxCashBoxes(res.cashBoxes);
  };

  useEffect(() => {
    if (tab === 'transactions') loadTransactions();
  }, [tab, refreshSignal, txFrom, txTo, txStatus, txType, txCashBox, txActivity, txAge, txQ, txPage]);

  const clearTxFilters = () => {
    setTxFrom(''); setTxTo(''); setTxStatus(''); setTxType(''); setTxCashBox('');
    setTxActivity(''); setTxAge(''); setTxQ(''); setTxPage(1);
  };

  const exportTxCsv = () => {
    downloadCsv('transactions.csv', ['Entry', 'Date', 'Status', 'Amount', 'Cash Box', 'Activity', 'Reference', 'Employee'],
      txRows.map((t) => [t.entry_number, t.entry_date, t.status, t.total_debit, t.cash_boxes.map((b) => b.name_ar).join(' + ') || '—', t.activity, t.reference_number || t.entry_number, t.created_by_name || '—']));
  };

  const loadJournals = async () => {
    const q = new URLSearchParams();
    if (fFrom) q.set('startDate', fFrom);
    if (fTo) q.set('endDate', fTo);
    if (fAccount) q.set('accountId', fAccount);
    if (fSource) q.set('sourceModule', fSource);
    if (fStatus) q.set('status', fStatus);
    if (fQ.trim()) q.set('q', fQ.trim());
    q.set('page', String(jPage));
    q.set('limit', '25');
    const res = await apiFetch<{ journals: Journal[]; total: number; page: number; pages: number }>(`/api/accounting/journals?${q.toString()}`);
    setJournals(res.journals);
    setJTotal(res.total);
    setJPages(res.pages);
  };

  useEffect(() => {
    loadBase();
  }, [refreshSignal]);

  useEffect(() => {
    loadJournals();
  }, [refreshSignal, fFrom, fTo, fAccount, fSource, fStatus, fQ, jPage]);

  const loadLedger = async () => {
    if (!ledgerAccountId) return;
    const q = new URLSearchParams();
    q.set('accountId', ledgerAccountId);
    if (ledgerFrom) q.set('startDate', ledgerFrom);
    if (ledgerTo) q.set('endDate', ledgerTo);
    q.set('page', String(ledgerPage));
    q.set('limit', '50');
    const res = await apiFetch<LedgerData>(`/api/accounting/ledger?${q.toString()}`);
    setLedger(res);
  };

  useEffect(() => {
    loadLedger();
  }, [ledgerAccountId, ledgerFrom, ledgerTo, ledgerPage]);

  const loadReports = async () => {
    const [m, a, d, c] = await Promise.all([
      apiFetch<MonthlyPnl>('/api/accounting/monthly-pnl?months=6'),
      apiFetch<ArAging>('/api/accounting/ar-aging'),
      apiFetch<DeptPnl>('/api/accounting/department-pnl'),
      apiFetch<CashDrift>('/api/accounting/cash-drift')
    ]);
    setMonthlyPnl(m);
    setArAging(a);
    setDeptPnl(d);
    setCashDrift(c);
  };

  useEffect(() => {
    if (tab === 'reports' || tab === 'owner') loadReports();
  }, [tab, refreshSignal]);

  // Item 10 — owner liquidity + tasks load with the owner view only.
  const loadOwnerTasks = async () => {
    try {
      const res = await apiFetch<OwnerTasksData>('/api/accounting/owner-tasks');
      setOwnerTasks(res);
    } catch {
      setOwnerTasks(null);
    }
  };

  useEffect(() => {
    if (tab === 'owner') loadOwnerTasks();
  }, [tab, refreshSignal]);

  const postableAccounts = useMemo(() => coa.filter((a) => a.is_postable), [coa]);
  const headerAccounts = useMemo(() => coa.filter((a) => !a.is_postable), [coa]);
  const tbById = useMemo(() => {
    const m = new Map<number, TbAccount>();
    (tb?.accounts || []).forEach((a) => m.set(a.id, a));
    return m;
  }, [tb]);

  const sourceModules = useMemo(() => {
    const s = new Set<string>();
    journals.forEach((j) => s.add(j.source_module));
    return [...s].sort();
  }, [journals]);

  // TB: visible rows (hide-zero) grouped by account type with subtotals.
  const tbVisible = useMemo(() => {
    const all = tb?.accounts || [];
    if (!hideZero) return all;
    return all.filter((a) => !(a.net_balance === 0 && a.total_debit === 0 && a.total_credit === 0));
  }, [tb, hideZero]);
  const tbGrouped = useMemo(() => {
    return ACCOUNT_TYPES.map((type) => {
      const rows = tbVisible.filter((a) => a.account_type === type);
      const dr = rows.reduce((sum, a) => sum + a.debit_balance, 0);
      const cr = rows.reduce((sum, a) => sum + a.credit_balance, 0);
      return { type, rows, dr, cr };
    }).filter((g) => g.rows.length > 0);
  }, [tbVisible]);
  const tbRanged = Boolean(tbFrom || tbTo);
  const openLedgerFor = (a: TbAccount) => {
    setLedgerAccountId(String(a.id));
    setLedgerPage(1);
    setLedgerFrom(tbFrom);
    setLedgerTo(tbTo);
    setTab('ledger');
  };

  // --- COA tree: group by type; inside each type, headers (non-postable)
  // own their children (explicit parent_id, else same-type account whose
  // code starts with the header's first digit — the seed convention).
  const coaTree = useMemo(() => {
    return ACCOUNT_TYPES.map((type) => {
      const headers = headerAccounts.filter((h) => h.account_type === type);
      const postables = postableAccounts.filter((a) => a.account_type === type);
      const groups = headers.map((h) => ({
        header: h,
        children: postables.filter(
          (a) => a.parent_id === h.id || (a.parent_id === null && a.code.startsWith(h.code.slice(0, 1)))
        )
      }));
      const groupedIds = new Set(groups.flatMap((g) => g.children.map((c) => c.id)));
      const orphans = postables.filter((a) => !groupedIds.has(a.id));
      return { type, groups, orphans };
    });
  }, [headerAccounts, postableAccounts]);

  const netOf = (acc: CoaAccount): number => {
    const t = tbById.get(acc.id);
    return t ? t.net_balance : 0;
  };
  const headerNet = (children: CoaAccount[]): number => children.reduce((s, c) => s + netOf(c), 0);

  const balanceLabel = (net: number, type: string) => {
    if (net === 0) return '—';
    const isCreditNature = type === 'LIABILITY' || type === 'EQUITY' || type === 'REVENUE';
    const dr = isCreditNature ? net < 0 : net > 0;
    return `${fmtMoney(Math.abs(net), '')} ${dr ? (ar ? 'مدين' : 'Dr') : (ar ? 'دائن' : 'Cr')}`;
  };

  // --- COA save / delete ---
  const saveCoa = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!coaModal) return;
    try {
      if (coaModal.id) {
        await apiFetch(`/api/accounting/coa/${coaModal.id}`, {
          method: 'PUT',
          body: JSON.stringify({
            nameAr: coaModal.name_ar,
            nameEn: coaModal.name_en,
            accountType: coaModal.account_type,
            isPostable: coaModal.is_postable,
            parentId: coaModal.parent_id ? Number(coaModal.parent_id) : null,
            isActive: coaModal.is_active
          })
        });
        flash(ar ? 'تم تحديث الحساب بنجاح' : 'Account updated');
      } else {
        await apiFetch('/api/accounting/coa', {
          method: 'POST',
          body: JSON.stringify({
            code: coaModal.code,
            nameAr: coaModal.name_ar,
            nameEn: coaModal.name_en,
            accountType: coaModal.account_type,
            isPostable: coaModal.is_postable,
            parentId: coaModal.parent_id ? Number(coaModal.parent_id) : null
          })
        });
        flash(ar ? 'تم إضافة الحساب بنجاح' : 'Account created');
      }
      setCoaModal(null);
      loadBase();
    } catch (err) {
      flash(errMessage(err), 'err');
    }
  };

  const deleteCoa = async () => {
    if (!coaDelete) return;
    try {
      await apiFetch(`/api/accounting/coa/${coaDelete.id}`, { method: 'DELETE' });
      flash(ar ? 'تم حذف الحساب' : 'Account deleted');
      setCoaDelete(null);
      loadBase();
    } catch (err) {
      flash(errMessage(err), 'err');
      setCoaDelete(null);
    }
  };

  const openClosePreview = async (id: number) => {
    try {
      const res = await apiFetch<ClosePreview>(`/api/accounting/close-preview/${id}`);
      setClosePreview(res);
    } catch (err) {
      flash(errMessage(err), 'err');
    }
  };

  const confirmClosePeriod = async () => {
    if (!closePreview) return;
    try {
      const out = await apiFetch<{ ok: boolean; journalNumber?: string | null; netIncome: number }>(`/api/accounting/periods/${closePreview.period.id}/close`, { method: 'POST', body: '{}' });
      flash(ar ? `تم إقفال الفترة ${closePreview.period.period_name} — صافي الدخل ${fmtMoney(out.netIncome, cur)} رُحِّل إلى الأرباح المحتجزة${out.journalNumber ? ` (قيد ${out.journalNumber})` : ''}` : `Period ${closePreview.period.period_name} closed — net income ${fmtMoney(out.netIncome, cur)} moved to retained earnings${out.journalNumber ? ` (${out.journalNumber})` : ''}`);
      setClosePreview(null);
      loadBase();
    } catch (err) {
      flash(errMessage(err), 'err');
    }
  };

  const reopenPeriod = async (id: number) => {
    const reason = window.prompt(ar ? 'سبب إعادة فتح الفترة المحاسبية (يُسجَّل في التدقيق):' : 'Reason for reopening the fiscal period (audit-logged):');
    if (!reason || reason.trim().length < 3) return;
    try {
      await apiFetch(`/api/accounting/periods/${id}/reopen`, { method: 'POST', body: JSON.stringify({ reason: reason.trim() }) });
      flash(ar ? 'تمت إعادة فتح الفترة — قيد الإقفال يبقى كما هو في السجلات' : 'Period reopened — the closing journal stays in the books');
      loadBase();
    } catch (err) {
      flash(errMessage(err), 'err');
    }
  };

  // --- Manual journal (balanced by construction) ---
  const jeTotals = useMemo(() => {
    if (!jeNew) return { debit: 0, credit: 0 };
    let d = 0;
    let c = 0;
    jeNew.lines.forEach((l) => {
      d += Number(l.debit || 0);
      c += Number(l.credit || 0);
    });
    return { debit: Math.round(d * 100) / 100, credit: Math.round(c * 100) / 100 };
  }, [jeNew]);

  const jeValidation = useMemo((): string | null => {
    if (!jeNew) return null;
    if (!jeNew.description.trim()) return ar ? 'شرح القيد مطلوب' : 'Description is required';
    if (jeNew.lines.length < 2) return ar ? 'القيد يحتاج سطرين على الأقل' : 'At least 2 lines are required';
    for (let i = 0; i < jeNew.lines.length; i++) {
      const l = jeNew.lines[i];
      if (!l.accountId) return ar ? `اختر الحساب في السطر ${i + 1}` : `Choose an account on line ${i + 1}`;
      const d = Number(l.debit || 0);
      const c = Number(l.credit || 0);
      if (d < 0 || c < 0) return ar ? 'المبالغ لا يمكن أن تكون سالبة' : 'Amounts cannot be negative';
      if ((d > 0 && c > 0) || (d === 0 && c === 0)) {
        return ar ? `السطر ${i + 1}: يجب أن يكون مدينًا أو دائنًا فقط (مبلغ واحد أكبر من صفر)` : `Line ${i + 1}: must be debit OR credit only`;
      }
    }
    if (jeTotals.debit <= 0) return ar ? 'إجمالي القيد يجب أن يكون أكبر من صفر' : 'Total must be greater than zero';
    if (jeTotals.debit !== jeTotals.credit) {
      return ar ? `القيد غير متوازن — مدين ${fmtMoney(jeTotals.debit, '')} ≠ دائن ${fmtMoney(jeTotals.credit, '')}` : `Unbalanced — debit ${jeTotals.debit} ≠ credit ${jeTotals.credit}`;
    }
    return null;
  }, [jeNew, jeTotals, ar]);

  const submitManualJournal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!jeNew || jeValidation) return;
    try {
      const res = await apiFetch<{ entryNumber: string; approvalRequestNumber: string }>('/api/accounting/journals', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({
          entryDate: jeNew.entryDate || undefined,
          description: jeNew.description,
          referenceNumber: jeNew.referenceNumber,
          lines: jeNew.lines.map((l) => ({
            accountId: Number(l.accountId),
            costCenterId: l.costCenterId ? Number(l.costCenterId) : null,
            debit: Number(l.debit || 0),
            credit: Number(l.credit || 0),
            description: l.description || jeNew.description
          }))
        })
      });
      flash(ar ? `تم إنشاء القيد ${res.entryNumber} كمسودة وأُرسل للاعتماد (طلب ${res.approvalRequestNumber}) — لن يُرحَّل إلا بعد اعتماد مدير آخر` : `Draft journal ${res.entryNumber} created and sent for approval (${res.approvalRequestNumber}) — it posts only after another manager approves`);
      setJeNew(null);
      loadJournals();
      loadBase();
    } catch (err) {
      flash(errMessage(err), 'err');
    }
  };

  const reverseEntry = async () => {
    if (!jeDetail || jeReverseReason.trim().length < 3) {
      flash(ar ? 'أدخل سبب العكس (3 أحرف على الأقل)' : 'Enter a reversal reason (min 3 chars)', 'err');
      return;
    }
    try {
      await apiFetch(`/api/accounting/journals/${jeDetail.id}/reverse`, {
        method: 'POST',
        body: JSON.stringify({ reason: jeReverseReason })
      });
      flash(ar ? 'تم عكس القيد بقيد معاكس' : 'Journal reversed');
      setJeDetail(null);
      setJeReverseReason('');
      loadJournals();
      loadBase();
    } catch (err) {
      flash(errMessage(err), 'err');
    }
  };

  const commissionPayable = useMemo(() => {
    const a = tb?.accounts.find((x) => x.code === '2110');
    return a ? Math.abs(a.net_balance) : 0;
  }, [tb]);

  // --- Owner view (plain Arabic, no accounting jargon) ---
  // All figures come from existing endpoints only: monthly P&L
  // (revenue / expense / net for the current month), cash-drift
  // (cash position = all containers in base currency), AR aging
  // (money owed to us), trial balance (balanced or not).
  // There is no "today revenue" endpoint, so the owner view shows
  // the current month — labelled as such.
  const currentMonthRow = monthlyPnl?.months?.[monthlyPnl.months.length - 1] ?? null;
  const currentMonthLabel = currentMonthRow
    ? (() => {
        const [y, m] = currentMonthRow.month.split('-');
        return `${AR_MONTH_NAMES[Number(m) - 1] || ''} ${y}`;
      })()
    : '';
  const cashPosition = cashDrift?.grandContainerTotalBase ?? null;
  const arTotal = arAging?.totals.total ?? null;
  const openReport = (sub: 'monthly' | 'departments' | 'ar' | 'drift') => {
    setReportSub(sub);
    setTab('reports');
  };

  const submitSettle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!settleModal) return;
    try {
      const out = await apiFetch<{ journalNumber: string; remainingPayable: number }>('/api/accounting/commission-payable/settle', {
        method: 'POST',
        body: JSON.stringify({
          amount: Number(settleModal.amount),
          containerId: Number(settleModal.containerId),
          reference: settleModal.reference,
          notes: settleModal.notes
        })
      });
      flash(ar ? `تمت تسوية العمولات بقيد ${out.journalNumber} — المتبقي المستحق ${fmtMoney(out.remainingPayable, cur)}` : `Commission settled (${out.journalNumber}) — remaining payable ${fmtMoney(out.remainingPayable, cur)}`);
      setSettleModal(null);
      loadBase();
    } catch (err) {
      flash(errMessage(err), 'err');
    }
  };

  const exportStatementsCsv = () => {
    if (!statements) return;
    const rows: (string | number)[][] = [['Section', 'Code', 'Account', 'Amount']];
    statements.incomeStatement.revenues.forEach((a) => rows.push(['Revenue', a.code, ar ? a.name_ar : a.name_en, a.total_credit - a.total_debit]));
    rows.push(['Revenue total', '', '', statements.incomeStatement.totalRevenue]);
    statements.incomeStatement.expenses.forEach((a) => rows.push(['Expense', a.code, ar ? a.name_ar : a.name_en, a.total_debit - a.total_credit]));
    rows.push(['Expense total', '', '', statements.incomeStatement.totalExpense]);
    rows.push(['Net income', '', '', statements.incomeStatement.netIncome]);
    statements.balanceSheet.assets.forEach((a) => rows.push(['Asset', a.code, ar ? a.name_ar : a.name_en, a.total_debit - a.total_credit]));
    rows.push(['Total assets', '', '', statements.balanceSheet.totalAssets]);
    statements.balanceSheet.liabilities.forEach((a) => rows.push(['Liability', a.code, ar ? a.name_ar : a.name_en, a.total_credit - a.total_debit]));
    statements.balanceSheet.equity.forEach((a) => rows.push(['Equity', a.code, ar ? a.name_ar : a.name_en, a.total_credit - a.total_debit]));
    rows.push(['Liab + Equity', '', '', statements.balanceSheet.totalLiabilitiesAndEquity]);
    downloadCsv('statements.csv', rows[0] as string[], rows.slice(1));
  };

  const exportLedgerCsv = () => {
    if (!ledger) return;
    downloadCsv('ledger.csv', ['Date', 'Entry', 'Description', 'Debit', 'Credit', 'Running Balance'],
      ledger.lines.map((l) => [l.entry_date, l.entry_number, l.entry_description, l.debit, l.credit, l.running_balance]));
  };

  const exportTbCsv = () => {
    if (!tb) return;
    downloadCsv('trial-balance.csv', ['Code', 'Account', 'Type', 'Total Debit', 'Total Credit', 'Dr Balance', 'Cr Balance'],
      tb.accounts.map((a) => [a.code, ar ? a.name_ar : a.name_en, a.account_type, a.total_debit, a.total_credit, a.debit_balance, a.credit_balance]));
  };

  const exportJournalsCsv = () => {
    downloadCsv('journals.csv', ['Entry', 'Date', 'Source', 'Description', 'Status', 'Total Debit', 'Total Credit'],
      journals.map((j) => [j.entry_number, j.entry_date, j.source_module, j.description, j.status, j.total_debit, j.total_credit]));
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="w-9 h-9 rounded-xl bg-[#0d2a45] text-[#c9a227] flex items-center justify-center shrink-0"><Calculator className="w-5 h-5" /></span>
          <div>
            <h2 className="text-lg font-extrabold">{ar ? 'دفتر حسابات الفندق' : 'Hotel Ledger'}</h2>
          <HelpTip text={HELP.accounting} />
            <p className="text-[11px] text-slate-500">{ar ? 'أرقامك ببساطة: دخل كام، خرج كام، كسبنا كام — من غير مصطلحات محاسبية' : 'Your numbers, plainly: money in, money out, profit — no accounting jargon'}</p>
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5 text-xs">
          {(
            [
              ['owner', ar ? 'نظرة المالك' : 'Owner View'],
              ['journals', ar ? 'القيود اليومية' : 'Journals'],
              ['transactions', ar ? 'مركز المعاملات' : 'Transactions'],
              ['tb', ar ? 'ميزان المراجعة' : 'Trial Balance'],
              ['ledger', ar ? 'دفتر الأستاذ' : 'Ledger'],
              ['reports', ar ? 'التقارير' : 'Reports'],
              ['statements', ar ? 'القوائم المالية' : 'Statements'],
              ['coa', ar ? 'دليل الحسابات والفترات' : 'COA & Periods'],
              ['invoices', ar ? 'الفواتير' : 'Invoices']
            ] as const
          ).map(([k, lbl]) => (
            <button
              key={k}
              data-testid={k === 'owner' ? 'tab-owner' : undefined}
              onClick={() => setTab(k)}
              className={`px-3 py-1.5 rounded-lg font-bold ${tab === k ? (k === 'owner' ? 'bg-[#c9a227] text-slate-950' : 'bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950') : 'border'}`}
            >
              {lbl}
            </button>
          ))}
        </div>
      </div>

      <div data-testid="gl-explainer" className="rounded-xl border border-[#c9a227]/50 bg-amber-50 dark:bg-amber-950/30 px-3.5 py-2.5 text-xs font-bold text-slate-700 dark:text-amber-100 leading-6">
        {ar
          ? 'النظام المحاسبي = الدفتر اللي بيسجّل كل حاجة حصلت بالفعل (بعد الموافقة). مركز الموافقات = البوابة اللي بتقرر فيها إيه يعدّي قبل ما يحصل.'
          : 'The ledger is the book that records everything that already happened (after approval). The Approval Center is the gate that decides what passes before it happens.'}
      </div>

      {msg && (
        <div className={`p-2.5 rounded-lg text-xs font-semibold ${msgKind === 'ok' ? 'bg-emerald-50 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200' : 'bg-rose-50 text-rose-900 dark:bg-rose-950 dark:text-rose-200'}`}>{msg}</div>
      )}

      {tab === 'owner' && (
        <div className="space-y-3" data-testid="owner-view">
          <div className="text-sm font-extrabold text-[#0d2a45] dark:text-white">
            {ar ? `أرقام شهر ${currentMonthLabel || '…'}` : `This month ${currentMonthLabel || '…'}`}
            <span className="block text-[11px] font-bold text-slate-500 mt-0.5">{ar ? 'كل رقم تحت اضغط عليه يفتح لك التفصيل وراه' : 'Tap any number to open its detail'}</span>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-2.5">
            <OwnerCard
              testId="owner-income"
              label={ar ? 'دخل الشهر' : 'Money in this month'}
              sub={ar ? `إيرادات ${currentMonthLabel}` : `Revenue — ${currentMonthLabel}`}
              value={currentMonthRow ? fmtMoney(currentMonthRow.revenue, cur) : '…'}
              hint={ar ? 'تفصيل الإيرادات' : 'Revenue detail'}
              tone="in"
              onClick={() => openReport('monthly')}
            />
            <OwnerCard
              testId="owner-expense"
              label={ar ? 'خرج الشهر' : 'Money out this month'}
              sub={ar ? `مصروفات ${currentMonthLabel}` : `Expenses — ${currentMonthLabel}`}
              value={currentMonthRow ? fmtMoney(currentMonthRow.expense, cur) : '…'}
              hint={ar ? 'تفصيل المصروفات' : 'Expense detail'}
              tone="out"
              onClick={() => openReport('monthly')}
            />
            <OwnerCard
              testId="owner-profit"
              label={ar ? 'كسبنا كام؟' : 'Profit this month'}
              sub={ar ? 'دخل الشهر − مصروف الشهر' : 'Money in − money out'}
              value={currentMonthRow ? fmtMoney(currentMonthRow.netIncome, cur) : '…'}
              hint={ar ? 'قائمة الدخل' : 'Income statement'}
              tone="profit"
              onClick={() => setTab('statements')}
            />
            <OwnerCard
              testId="owner-cash"
              label={ar ? 'فلوسنا المتاحة' : 'Cash on hand'}
              sub={ar ? 'مجموع الخزائن والحسابات' : 'All cash boxes & accounts'}
              value={cashPosition !== null ? fmtMoney(cashPosition, cur) : '…'}
              hint={ar ? 'مطابقة النقدية' : 'Cash reconciliation'}
              tone="cash"
              onClick={() => openReport('drift')}
            />
            <OwnerCard
              testId="owner-ar"
              label={ar ? 'فلوس لينا عند الناس' : 'Money owed to us'}
              sub={ar ? 'مستحقات عند النزلاء والعملاء' : 'Due from guests & customers'}
              value={arTotal !== null ? fmtMoney(arTotal, cur) : '…'}
              hint={ar ? 'مين عليه كام؟' : 'Who owes what?'}
              tone="due"
              onClick={() => openReport('ar')}
            />
            <OwnerCard
              testId="owner-partner-payable"
              label={ar ? 'مستحقات الشركاء' : 'Partner payables'}
              sub={ar ? 'أرباح موزّعة لم تُسحب بعد (2305)' : 'Distributed profit not yet withdrawn (2305)'}
              value={tb ? fmtMoney(tb.accounts.find((a) => a.code === '2305')?.credit_balance ?? 0, cur) : '…'}
              hint={ar ? 'توزيع الأرباح' : 'Profit distribution'}
              tone="due"
              onClick={() => setTab('tb')}
            />
          </div>
          {/* Item 10 (GAP §10) — liquidity distribution + financial tasks.
              Compact by design: the owner view must fit 1366×768 with
              zero scroll inside MAIN, so both cards are single-line rows. */}
          <div className="grid md:grid-cols-2 gap-2.5">
            <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-2.5" data-testid="owner-liquidity">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-extrabold text-[#0d2a45] dark:text-white">{ar ? 'توزيع السيولة — فلوسنا فين؟' : 'Liquidity — where is our money?'}</div>
                <button type="button" onClick={() => onNavigate?.('cash')} className="text-[11px] font-bold text-amber-600 cursor-pointer shrink-0">{ar ? 'الخزينة ←' : 'Cash →'}</button>
              </div>
              <div className="text-[11px] text-slate-500 font-bold mt-0.5">
                {ar ? `الإجمالي ${ownerTasks ? fmtMoney(ownerTasks.liquidity.grandTotalBase, cur) : '…'}` : `Total ${ownerTasks ? fmtMoney(ownerTasks.liquidity.grandTotalBase, cur) : '…'}`}
                {ownerTasks && ownerTasks.liquidity.fxUnconvertedCurrencies.length > 0 && (
                  <span className="text-amber-600"> • {ar ? `بدون سعر صرف: ${ownerTasks.liquidity.fxUnconvertedCurrencies.join('، ')}` : `No FX rate: ${ownerTasks.liquidity.fxUnconvertedCurrencies.join(', ')}`}</span>
                )}
              </div>
              <div className="grid grid-cols-4 gap-2 mt-2">
                {(ownerTasks?.liquidity.groups || []).map((g) => {
                  const pct = ownerTasks && ownerTasks.liquidity.grandTotalBase > 0 ? (g.totalBase / ownerTasks.liquidity.grandTotalBase) * 100 : 0;
                  return (
                    <div key={g.key} className="text-center min-w-0">
                      <div className="text-[11px] font-bold text-slate-500 truncate">{ar ? g.labelAr : g.labelEn}</div>
                      <div className="text-sm font-extrabold truncate" dir="ltr">{fmtMoney(g.totalBase, cur)}</div>
                      <div className="h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden mt-1"><div className="h-full bg-[#c9a227] rounded-full" style={{ width: `${Math.min(100, pct)}%` }} /></div>
                      <div className="text-[10px] text-slate-400 font-bold">{pct.toFixed(0)}%</div>
                    </div>
                  );
                })}
              </div>
              <div className="text-[11px] text-slate-500 font-bold mt-1.5 pt-1.5 border-t border-slate-100 dark:border-slate-800 truncate">
                {ar ? 'حسب الخزنة: ' : 'By cash box: '}
                {ownerTasks ? ownerTasks.liquidity.boxes.map((b) => `${ar ? b.nameAr.replace(/^الخزينة /, '').replace(/^خزينة /, '') : b.nameEn.replace(' Cash Box', '').replace(' Cash Drawer', '').replace(' Treasury', '')} ${fmtMoney(b.totalBase, cur)}`).join(' • ') : '…'}
              </div>
            </div>
            <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-2.5" data-testid="owner-tasks">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-extrabold text-[#0d2a45] dark:text-white">
                  {ar ? 'مهام مالية — حاجات مستنية قرار' : 'Financial tasks — awaiting a decision'}
                  <span className="text-[10px] font-bold text-slate-400"> {ar ? '• بتتقفل لوحدها لما أصلها يخلص' : '• they close themselves once done'}</span>
                </div>
                {ownerTasks && ownerTasks.tasks.counts.total > 0 && (
                  <span className="px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-200 text-[11px] font-extrabold shrink-0">{ownerTasks.tasks.counts.total}</span>
                )}
              </div>
              {!ownerTasks ? (
                <p className="text-[11px] text-slate-500 font-bold mt-2">…</p>
              ) : ownerTasks.tasks.items.length === 0 ? (
                <p className="text-[11px] font-bold text-emerald-700 dark:text-emerald-400 mt-2">{ar ? 'مفيش مهام مالية مستنية ✓ — كل حاجة متسوية' : 'No financial tasks waiting ✓ — everything is settled'}</p>
              ) : (
                <div className="mt-1.5 space-y-1">
                  {ownerTasks.tasks.items.slice(0, 3).map((t) => (
                    <button
                      key={`${t.kind}-${t.id}`}
                      type="button"
                      data-testid={`owner-task-${t.kind.toLowerCase()}-${t.id}`}
                      title={ar ? t.detailAr : t.detailEn}
                      onClick={() => onNavigate?.(t.route)}
                      className="w-full flex items-center gap-2 text-start rounded-lg border border-slate-100 dark:border-slate-800 px-2 py-1 hover:border-[#c9a227] cursor-pointer"
                    >
                      <span className={`px-1.5 py-0.5 rounded text-[10px] font-extrabold shrink-0 ${t.kind === 'APPROVAL' ? 'bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-200' : t.kind === 'SHIFT_VARIANCE' ? 'bg-rose-100 dark:bg-rose-900/50 text-rose-800 dark:text-rose-200' : 'bg-sky-100 dark:bg-sky-900/50 text-sky-800 dark:text-sky-200'}`}>
                        {t.kind === 'APPROVAL' ? (ar ? 'اعتماد' : 'Approval') : t.kind === 'SHIFT_VARIANCE' ? (ar ? 'وردية' : 'Shift') : (ar ? 'قناة' : 'Channel')}
                      </span>
                      <span className="flex-1 min-w-0 text-[11px] font-extrabold truncate">
                        {ar ? t.titleAr : t.titleEn}{t.kind === 'APPROVAL' ? ` • ${t.ref}` : ''}
                      </span>
                      <span className="text-[11px] font-extrabold shrink-0" dir="ltr">{fmtMoney(t.amount, t.currency)}</span>
                      <span className="text-[10px] text-slate-400 font-bold shrink-0">{t.ageDays > 0 ? (ar ? `منذ ${t.ageDays} يوم` : `${t.ageDays}d ago`) : (ar ? 'اليوم' : 'today')}</span>
                    </button>
                  ))}
                  {ownerTasks.tasks.counts.total > 3 && (
                    <p className="text-[11px] font-bold text-amber-600 pt-0.5">{ar ? `و ${ownerTasks.tasks.counts.total - 3} مهمة كمان — افتح صفحة الاعتمادات أو الورديات أو القنوات` : `And ${ownerTasks.tasks.counts.total - 3} more — open Approvals, Shifts or Channels`}</p>
                  )}
                </div>
              )}
            </div>
          </div>
          <button
            type="button"
            data-testid="owner-balance"
            onClick={() => setTab('tb')}
            className={`w-full rounded-xl border p-3.5 text-sm font-extrabold cursor-pointer hover:shadow-md transition-shadow ${tb && !tb.totals.is_balanced ? 'bg-rose-50 dark:bg-rose-950/40 border-rose-300 text-rose-700 dark:text-rose-200' : 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-300 text-emerald-700 dark:text-emerald-200'}`}
          >
            {!tb
              ? '…'
              : tb.totals.is_balanced
                ? (ar ? 'الميزان متوازن ✓ — كل الأرقام مظبوطة (اضغط لعرض ميزان المراجعة)' : 'Balanced ✓ — every figure checks out (tap to open the trial balance)')
                : (ar ? `فيه فرق ⚠ — المدين ${fmtMoney(tb.totals.total_debit, cur)} والدائن ${fmtMoney(tb.totals.total_credit, cur)}، الفرق ${fmtMoney(Math.abs(tb.totals.total_debit - tb.totals.total_credit), cur)} (اضغط لعرض ميزان المراجعة)` : `Difference ⚠ — debit ${fmtMoney(tb.totals.total_debit, cur)} vs credit ${fmtMoney(tb.totals.total_credit, cur)} (tap to open the trial balance)`)}
          </button>
          <p className="text-[11px] text-slate-500 text-center">{ar ? 'التفاصيل الكاملة موجودة في تبويبات المحاسب تحت — دي نظرة المالك بس.' : 'Full detail lives in the accountant tabs — this is the owner view only.'}</p>
        </div>
      )}

      {tab === 'journals' && (
        <div className="space-y-3">
          <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3 flex flex-wrap items-end gap-2 text-xs">
            <div>
              <label className={labelCls}>{ar ? 'من تاريخ' : 'From'}</label>
              <input type="date" value={fFrom} onChange={(e) => setFFrom(e.target.value)} className={inputCls} />
            </div>
            <div>
              <label className={labelCls}>{ar ? 'إلى تاريخ' : 'To'}</label>
              <input type="date" value={fTo} onChange={(e) => setFTo(e.target.value)} className={inputCls} />
            </div>
            <div className="min-w-44 flex-1">
              <label className={labelCls}>{ar ? 'الحساب' : 'Account'}</label>
              <select value={fAccount} onChange={(e) => setFAccount(e.target.value)} className={inputCls}>
                <option value="">{ar ? 'كل الحسابات' : 'All accounts'}</option>
                {postableAccounts.map((a) => <option key={a.id} value={a.id}>{a.code} — {a.name_ar}</option>)}
              </select>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'المصدر' : 'Source'}</label>
              <select value={fSource} onChange={(e) => setFSource(e.target.value)} className={inputCls}>
                <option value="">{ar ? 'كل المصادر' : 'All sources'}</option>
                {sourceModules.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'الحالة' : 'Status'}</label>
              <select value={fStatus} onChange={(e) => setFStatus(e.target.value)} className={inputCls}>
                <option value="">{ar ? 'الكل' : 'All'}</option>
                <option value="POSTED">POSTED</option>
                <option value="REVERSED">REVERSED</option>
                <option value="DRAFT">DRAFT</option>
              </select>
            </div>
            <div className="min-w-40 flex-1">
              <label className={labelCls}>{ar ? 'بحث' : 'Search'}</label>
              <input value={fQ} onChange={(e) => { setFQ(e.target.value); setJPage(1); }} className={inputCls} placeholder={ar ? 'رقم قيد / وصف / مرجع...' : 'Entry # / description / reference...'} />
            </div>
            <button onClick={() => { setFFrom(''); setFTo(''); setFAccount(''); setFSource(''); setFStatus(''); setFQ(''); setJPage(1); }} className="px-3 py-1.5 rounded border font-bold">{ar ? 'مسح الفلاتر' : 'Clear'}</button>
            <div className="flex gap-2 ms-auto">
              <button onClick={exportJournalsCsv} className="px-3 py-1.5 rounded border font-bold flex items-center gap-1"><Download className="w-3.5 h-3.5" /> CSV</button>
              <button onClick={() => window.print()} className="px-3 py-1.5 rounded border font-bold flex items-center gap-1"><Printer className="w-3.5 h-3.5" /> {ar ? 'طباعة' : 'Print'}</button>
              <button
                onClick={() => setJeNew({ entryDate: cairoToday(), description: '', referenceNumber: '', lines: [{ accountId: '', debit: '', credit: '', description: '', costCenterId: '' }, { accountId: '', debit: '', credit: '', description: '', costCenterId: '' }] })}
                className="px-3 py-1.5 rounded bg-amber-500 text-slate-950 font-bold flex items-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" /> {ar ? 'قيد يدوي جديد' : 'New Manual Journal'}
              </button>
            </div>
          </div>

          <div className="text-xs text-slate-500 font-semibold">
            {ar ? `عدد القيود: ${jTotal} — صفحة ${jPage} من ${jPages}` : `${jTotal} entries — page ${jPage} of ${jPages}`}
          </div>

          <div className="space-y-2">
            {journals.length === 0 && (
              <div className="bg-white dark:bg-slate-900 rounded-xl border p-6 text-center text-xs text-slate-500">{ar ? 'لا توجد قيود مطابقة للفلاتر' : 'No journals match the filters'}</div>
            )}
            {journals.map((je) => (
              <div key={je.id} onClick={() => { setJeDetail(je); setJeReverseReason(''); }} className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3 text-xs space-y-2 cursor-pointer hover:border-amber-400">
                <div className="flex flex-wrap justify-between items-center gap-2">
                  <div>
                    <span className="font-mono font-bold">{je.entry_number}</span> • {je.entry_date} • <span className="text-amber-600 font-bold">{je.source_module}</span>
                    {je.is_manual ? <span className="ms-2 px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px] font-bold">{ar ? 'يدوي' : 'Manual'}</span> : null}
                    {je.status === 'DRAFT' && je.approval_request_number && (
                      <span className="ms-2 px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-bold">{ar ? 'بانتظار الاعتماد' : 'Awaiting approval'} {je.approval_request_number}</span>
                    )}
                    <div className="text-slate-600 dark:text-slate-300 mt-0.5">{je.description}</div>
                    <div className="text-[11px] text-slate-400 mt-0.5">{ar ? 'أنشئ بواسطة' : 'Created by'} {je.created_by_name || '—'}{je.approved_by_name ? ` • ${ar ? 'اعتمد بواسطة' : 'Approved by'} ${je.approved_by_name}` : ''}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="font-bold">{fmtMoney(je.total_debit, cur)}</span>
                    <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${je.status === 'REVERSED' ? 'bg-rose-100 text-rose-700' : je.status === 'DRAFT' ? 'bg-amber-100 text-amber-800' : 'bg-emerald-100 text-emerald-700'}`}>
                      {statusLabel(je.status, ar)}
                    </span>
                    <Eye className="w-4 h-4 text-slate-400" />
                  </div>
                </div>
              </div>
            ))}
          </div>
          {jPages > 1 && (
            <div className="flex items-center justify-center gap-1 text-xs pt-1">
              <button disabled={jPage <= 1} onClick={() => setJPage(jPage - 1)} className="px-2.5 py-1.5 rounded border font-bold disabled:opacity-40">‹</button>
              {Array.from({ length: jPages }, (_, i) => i + 1)
                .filter((p) => p === 1 || p === jPages || Math.abs(p - jPage) <= 2)
                .map((p) => (
                  <button key={p} onClick={() => setJPage(p)} className={`px-2.5 py-1.5 rounded font-bold ${p === jPage ? 'bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950' : 'border'}`}>{p}</button>
                ))}
              <button disabled={jPage >= jPages} onClick={() => setJPage(jPage + 1)} className="px-2.5 py-1.5 rounded border font-bold disabled:opacity-40">›</button>
            </div>
          )}
        </div>
      )}

      {tab === 'transactions' && (
        <div className="space-y-3" data-testid="transactions-center">
          <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3 flex flex-wrap items-end gap-2 text-xs">
            <div>
              <label className={labelCls}>{ar ? 'من تاريخ' : 'From'}</label>
              <input type="date" value={txFrom} onChange={(e) => { setTxFrom(e.target.value); setTxPage(1); }} className={inputCls} />
            </div>
            <div>
              <label className={labelCls}>{ar ? 'إلى تاريخ' : 'To'}</label>
              <input type="date" value={txTo} onChange={(e) => { setTxTo(e.target.value); setTxPage(1); }} className={inputCls} />
            </div>
            <div>
              <label className={labelCls}>{ar ? 'الحالة' : 'Status'}</label>
              <select value={txStatus} onChange={(e) => { setTxStatus(e.target.value); setTxPage(1); }} className={inputCls}>
                <option value="">{ar ? 'الكل' : 'All'}</option>
                <option value="POSTED">{ar ? 'مؤكد' : 'Confirmed'}</option>
                <option value="DRAFT">{ar ? 'معلق' : 'Pending'}</option>
                <option value="REVERSED">{ar ? 'معكوس' : 'Reversed'}</option>
              </select>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'النوع' : 'Type'}</label>
              <select value={txType} onChange={(e) => { setTxType(e.target.value); setTxPage(1); }} className={inputCls}>
                <option value="">{ar ? 'الكل' : 'All'}</option>
                <option value="system">{ar ? 'تلقائي' : 'Automatic'}</option>
                <option value="manual">{ar ? 'يدوي' : 'Manual'}</option>
              </select>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'الخزينة' : 'Cash box'}</label>
              <select value={txCashBox} onChange={(e) => { setTxCashBox(e.target.value); setTxPage(1); }} className={inputCls}>
                <option value="">{ar ? 'كل الخزائن' : 'All boxes'}</option>
                {txCashBoxes.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name_ar}</option>)}
              </select>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'النشاط' : 'Activity'}</label>
              <select value={txActivity} onChange={(e) => { setTxActivity(e.target.value); setTxPage(1); }} className={inputCls}>
                <option value="">{ar ? 'كل الأنشطة' : 'All activities'}</option>
                {Object.keys(TX_ACTIVITY_AR).map((a) => <option key={a} value={a}>{ar ? TX_ACTIVITY_AR[a] : TX_ACTIVITY_EN[a]}</option>)}
              </select>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'عمر المعلق' : 'Pending age'}</label>
              <select value={txAge} onChange={(e) => { setTxAge(e.target.value); setTxPage(1); }} className={inputCls}>
                <option value="">{ar ? 'الكل' : 'All'}</option>
                <option value="lt2">{ar ? 'أقل من يومين' : 'Under 2 days'}</option>
                <option value="2-5">{ar ? '2–5 أيام' : '2–5 days'}</option>
                <option value="gt5">{ar ? 'أكثر من 5 أيام' : 'Over 5 days'}</option>
              </select>
            </div>
            <div className="min-w-40 flex-1">
              <label className={labelCls}>{ar ? 'بحث' : 'Search'}</label>
              <input value={txQ} onChange={(e) => { setTxQ(e.target.value); setTxPage(1); }} className={inputCls} placeholder={ar ? 'مرجع / قيد / موظف...' : 'Reference / entry / employee...'} />
            </div>
            <button onClick={clearTxFilters} className="px-3 py-1.5 rounded border font-bold">{ar ? 'مسح الفلاتر' : 'Clear'}</button>
            <button onClick={exportTxCsv} className="px-3 py-1.5 rounded border font-bold flex items-center gap-1"><Download className="w-3.5 h-3.5" /> CSV</button>
          </div>

          <p className="text-[11px] text-slate-500 font-semibold">
            {ar
              ? 'عرض قراءة فقط فوق قيود الدفتر — لا إنشاء ولا تعديل ولا اعتماد هنا: الاعتماد في مركز الاعتمادات، والمصروفات في صفحتها المستقلة.'
              : 'Read-only view over the ledger — no create, edit or approve here: approvals live in the Approvals Center, expenses on their own page.'}
          </p>

          <div className="text-xs text-slate-500 font-semibold">
            {ar ? `عدد المعاملات: ${txTotal} — صفحة ${txPage} من ${txPages}` : `${txTotal} transactions — page ${txPage} of ${txPages}`}
          </div>

          <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden">
            <table className="w-full text-xs" data-testid="tx-table">
              <thead className="bg-slate-50 dark:bg-slate-800/70">
                <tr>
                  <th className="p-2 text-start">{ar ? 'التاريخ' : 'Date'}</th>
                  <th className="p-2 text-start">{ar ? 'الحالة' : 'Status'}</th>
                  <th className="p-2 text-end">{ar ? 'المبلغ' : 'Amount'}</th>
                  <th className="p-2 text-start">{ar ? 'الخزينة' : 'Cash box'}</th>
                  <th className="p-2 text-start">{ar ? 'النشاط' : 'Activity'}</th>
                  <th className="p-2 text-start">{ar ? 'المرجع' : 'Reference'}</th>
                  <th className="p-2 text-start">{ar ? 'الموظف' : 'Employee'}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {txRows.length === 0 && (
                  <tr><td colSpan={7} className="p-6 text-center text-slate-500">{ar ? 'لا توجد معاملات مطابقة للفلاتر' : 'No transactions match the filters'}</td></tr>
                )}
                {txRows.map((t) => (
                  <tr key={t.id} data-testid={`tx-row-${t.id}`} onClick={() => setTxDetail(t)} className="cursor-pointer hover:bg-amber-50/60 dark:hover:bg-slate-800/60">
                    <td className="p-2 font-semibold whitespace-nowrap">{t.entry_date}</td>
                    <td className="p-2 whitespace-nowrap">
                      <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${t.status === 'REVERSED' ? 'bg-rose-100 text-rose-700' : t.status === 'DRAFT' ? 'bg-amber-100 text-amber-800' : 'bg-emerald-100 text-emerald-700'}`}>
                        {statusLabel(t.status, ar)}
                      </span>
                      {t.status === 'DRAFT' && t.pending_age_days !== null && (
                        <span className="ms-1 text-[10px] font-bold text-amber-700 dark:text-amber-300">{ar ? `منذ ${t.pending_age_days} يوم` : `${t.pending_age_days}d ago`}</span>
                      )}
                    </td>
                    <td className="p-2 text-end font-mono font-bold whitespace-nowrap">{fmtMoney(t.total_debit, cur)}</td>
                    <td className="p-2">{t.cash_boxes.length > 0 ? t.cash_boxes.map((b) => b.name_ar).join(' + ') : '—'}</td>
                    <td className="p-2 whitespace-nowrap">
                      <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px] font-bold">{ar ? TX_ACTIVITY_AR[t.activity] || t.activity : TX_ACTIVITY_EN[t.activity] || t.activity}</span>
                    </td>
                    <td className="p-2">
                      <span className="font-mono font-bold">{t.entry_number}</span>
                      {t.reference_number && <div className="text-[11px] text-slate-500">{t.reference_number}</div>}
                    </td>
                    <td className="p-2">{t.created_by_name || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {txPages > 1 && (
            <div className="flex items-center justify-center gap-1 text-xs pt-1">
              <button disabled={txPage <= 1} onClick={() => setTxPage(txPage - 1)} className="px-2.5 py-1.5 rounded border font-bold disabled:opacity-40">‹</button>
              {Array.from({ length: txPages }, (_, i) => i + 1)
                .filter((p) => p === 1 || p === txPages || Math.abs(p - txPage) <= 2)
                .map((p) => (
                  <button key={p} onClick={() => setTxPage(p)} className={`px-2.5 py-1.5 rounded font-bold ${p === txPage ? 'bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950' : 'border'}`}>{p}</button>
                ))}
              <button disabled={txPage >= txPages} onClick={() => setTxPage(txPage + 1)} className="px-2.5 py-1.5 rounded border font-bold disabled:opacity-40">›</button>
            </div>
          )}
        </div>
      )}

      {tab === 'transactions' && txDetail && (
        <ModalShell title={`${txDetail.entry_number} — ${ar ? 'تفاصيل المعاملة (قراءة فقط)' : 'Transaction Detail (read-only)'}`} onClose={() => setTxDetail(null)} wide>
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div><span className="text-slate-500">{ar ? 'التاريخ: ' : 'Date: '}</span><strong>{txDetail.entry_date}</strong></div>
            <div><span className="text-slate-500">{ar ? 'النشاط: ' : 'Activity: '}</span><strong>{ar ? TX_ACTIVITY_AR[txDetail.activity] || txDetail.activity : TX_ACTIVITY_EN[txDetail.activity] || txDetail.activity}</strong></div>
            <div><span className="text-slate-500">{ar ? 'الخزينة: ' : 'Cash box: '}</span><strong>{txDetail.cash_boxes.length > 0 ? txDetail.cash_boxes.map((b) => b.name_ar).join(' + ') : '—'}</strong></div>
            <div><span className="text-slate-500">{ar ? 'المصدر: ' : 'Source: '}</span><strong>{txDetail.source_module}</strong></div>
            <div><span className="text-slate-500">{ar ? 'المرجع: ' : 'Reference: '}</span><strong>{txDetail.reference_number || '—'}</strong></div>
            <div><span className="text-slate-500">{ar ? 'النوع: ' : 'Type: '}</span><strong>{txDetail.is_manual ? (ar ? 'يدوي' : 'Manual') : (ar ? 'تلقائي' : 'Automatic')}</strong></div>
            <div><span className="text-slate-500">{ar ? 'أنشئ بواسطة: ' : 'Created by: '}</span><strong>{txDetail.created_by_name || '—'}</strong></div>
            {txDetail.approved_by_name && <div><span className="text-slate-500">{ar ? 'اعتمد بواسطة: ' : 'Approved by: '}</span><strong>{txDetail.approved_by_name}</strong></div>}
            {txDetail.created_at && <div><span className="text-slate-500">{ar ? 'أُنشئ: ' : 'Created: '}</span><strong>{txDetail.created_at}</strong></div>}
            {txDetail.status === 'DRAFT' && txDetail.pending_age_days !== null && (
              <div><span className="text-slate-500">{ar ? 'عمر المعلق: ' : 'Pending age: '}</span><strong>{ar ? `${txDetail.pending_age_days} يوم` : `${txDetail.pending_age_days} days`}</strong></div>
            )}
            <div className="col-span-2"><span className="text-slate-500">{ar ? 'البيان: ' : 'Description: '}</span><strong>{txDetail.description}</strong></div>
            <div>
              <span className="text-slate-500">{ar ? 'الحالة: ' : 'Status: '}</span>
              <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${txDetail.status === 'REVERSED' ? 'bg-rose-100 text-rose-700' : txDetail.status === 'DRAFT' ? 'bg-amber-100 text-amber-800' : 'bg-emerald-100 text-emerald-700'}`}>{statusLabel(txDetail.status, ar)}</span>
            </div>
            {txDetail.reversal_of_entry_id && <div><span className="text-slate-500">{ar ? 'عكس للقيد رقم: ' : 'Reverses entry: '}</span><strong>#{txDetail.reversal_of_entry_id}</strong></div>}
          </div>
          <table className="w-full text-xs">
            <thead className="bg-slate-50 dark:bg-slate-800/70">
              <tr>
                <th className="p-2 text-start">{ar ? 'الحساب' : 'Account'}</th>
                <th className="p-2 text-start">{ar ? 'البيان' : 'Line note'}</th>
                <th className="p-2 text-end">{ar ? 'مدين' : 'Debit'}</th>
                <th className="p-2 text-end">{ar ? 'دائن' : 'Credit'}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {txDetail.lines.map((l) => (
                <tr key={l.id}>
                  <td className="p-2 font-semibold">{l.account_code} — {l.account_name_ar}{l.cost_center_name_ar && <div className="text-[10px] text-amber-600 font-bold">{l.cost_center_code} — {l.cost_center_name_ar}</div>}</td>
                  <td className="p-2 text-slate-500">{l.description}</td>
                  <td className="p-2 text-end font-mono">{l.debit > 0 ? fmtMoney(l.debit, '') : '—'}</td>
                  <td className="p-2 text-end font-mono">{l.credit > 0 ? fmtMoney(l.credit, '') : '—'}</td>
                </tr>
              ))}
            </tbody>
            <tfoot className="bg-slate-100 dark:bg-slate-800 font-extrabold">
              <tr>
                <td colSpan={2} className="p-2">{ar ? 'الإجمالي (متوازن)' : 'Totals (balanced)'}</td>
                <td className="p-2 text-end font-mono">{fmtMoney(txDetail.total_debit, cur)}</td>
                <td className="p-2 text-end font-mono">{fmtMoney(txDetail.total_credit, cur)}</td>
              </tr>
            </tfoot>
          </table>
          <p className="text-[11px] text-slate-500">{ar ? 'هذه النافذة للعرض فقط — أي تصحيح أو عكس يتم من تبويب القيود أو مركز الاعتمادات.' : 'Read-only — any correction or reversal happens from the Journals tab or the Approvals Center.'}</p>
        </ModalShell>
      )}

            {tab === 'tb' && tb && (
        <div className="space-y-3">
          <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3 flex flex-wrap items-end gap-2 text-xs">
            <div>
              <label className={labelCls}>{ar ? 'من تاريخ' : 'From'}</label>
              <input type="date" value={tbFrom} onChange={(e) => setTbFrom(e.target.value)} className={inputCls} />
            </div>
            <div>
              <label className={labelCls}>{ar ? 'إلى تاريخ' : 'To'}</label>
              <input type="date" value={tbTo} onChange={(e) => setTbTo(e.target.value)} className={inputCls} />
            </div>
            <button onClick={loadBase} className="px-3 py-1.5 rounded bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold flex items-center gap-1"><Search className="w-3.5 h-3.5" /> {ar ? 'عرض' : 'Show'}</button>
            <label className="flex items-center gap-1.5 font-bold px-2">
              <input type="checkbox" checked={hideZero} onChange={(e) => setHideZero(e.target.checked)} />
              {ar ? 'إخفاء الأرصدة الصفرية' : 'Hide zero balances'}
            </label>
            <div className="flex gap-2 ms-auto">
              <button onClick={exportTbCsv} className="px-3 py-1.5 rounded border font-bold flex items-center gap-1"><Download className="w-3.5 h-3.5" /> CSV</button>
              <button onClick={() => window.print()} className="px-3 py-1.5 rounded border font-bold flex items-center gap-1"><Printer className="w-3.5 h-3.5" /> {ar ? 'طباعة' : 'Print'}</button>
            </div>
          </div>
          <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-x-auto">
            <div className="p-3 border-b flex justify-between text-xs font-bold">
              <span>{ar ? 'ميزان المراجعة — تراكمي (الأرصدة الافتتاحية + الحركة)' : 'Trial Balance — cumulative (opening + movements)'}</span>
              <span className={tb.totals.is_balanced ? 'text-emerald-600' : 'text-rose-600'}>
                {tb.totals.is_balanced ? (ar ? 'متوازن ✓' : 'Balanced ✓') : (ar ? 'غير متوازن!' : 'Unbalanced!')}
              </span>
            </div>
            <table className="w-full text-xs">
              <thead className="bg-slate-50 dark:bg-slate-800/70">
                <tr>
                  <th className="p-2.5 text-start">{ar ? 'الكود' : 'Code'}</th>
                  <th className="p-2.5 text-start">{ar ? 'الحساب' : 'Account'}</th>
                  {tbRanged && <th className="p-2.5 text-end">{ar ? 'رصيد افتتاحي' : 'Opening'}</th>}
                  {tbRanged && <th className="p-2.5 text-end">{ar ? 'حركة مدين' : 'Period Dr'}</th>}
                  {tbRanged && <th className="p-2.5 text-end">{ar ? 'حركة دائن' : 'Period Cr'}</th>}
                  <th className="p-2.5 text-end">{ar ? 'إجمالي مدين' : 'Total Debit'}</th>
                  <th className="p-2.5 text-end">{ar ? 'إجمالي دائن' : 'Total Credit'}</th>
                  <th className="p-2.5 text-end">{ar ? 'رصيد مدين' : 'Dr Bal'}</th>
                  <th className="p-2.5 text-end">{ar ? 'رصيد دائن' : 'Cr Bal'}</th>
                </tr>
              </thead>
              {tbGrouped.map((g) => (
                <tbody key={g.type} className="divide-y divide-slate-100 dark:divide-slate-800">
                  <tr className="bg-slate-50 dark:bg-slate-800/50">
                    <td colSpan={tbRanged ? 9 : 6} className="p-2 font-extrabold">{ar ? TYPE_AR[g.type] : TYPE_EN[g.type]}</td>
                  </tr>
                  {g.rows.map((a) => (
                    <tr key={a.id} onClick={() => openLedgerFor(a)} className="cursor-pointer hover:bg-amber-50 dark:hover:bg-slate-800/60" title={ar ? 'اضغط لعرض دفتر الأستاذ' : 'Click to open the ledger'}>
                      <td className="p-2.5 font-mono">{a.code}</td>
                      <td className="p-2.5 font-semibold">{a.name_ar}</td>
                      {tbRanged && <td className="p-2.5 text-end font-mono">{a.opening_balance !== 0 ? fmtMoney(a.opening_balance, '') : '—'}</td>}
                      {tbRanged && <td className="p-2.5 text-end font-mono">{fmtMoney(a.period_debit, '')}</td>}
                      {tbRanged && <td className="p-2.5 text-end font-mono">{fmtMoney(a.period_credit, '')}</td>}
                      <td className="p-2.5 text-end font-mono">{fmtMoney(a.total_debit, '')}</td>
                      <td className="p-2.5 text-end font-mono">{fmtMoney(a.total_credit, '')}</td>
                      <td className="p-2.5 text-end font-mono">{fmtMoney(a.debit_balance, '')}</td>
                      <td className="p-2.5 text-end font-mono">{fmtMoney(a.credit_balance, '')}</td>
                    </tr>
                  ))}
                  <tr className="bg-slate-50 dark:bg-slate-800/40 font-bold">
                    <td colSpan={2} className="p-2">{ar ? `إجمالي ${TYPE_AR[g.type]}` : `${TYPE_EN[g.type]} total`}</td>
                    {tbRanged && <td colSpan={3} className="p-2" />}
                    <td colSpan={2} className="p-2" />
                    <td className="p-2 text-end font-mono">{fmtMoney(g.dr, '')}</td>
                    <td className="p-2 text-end font-mono">{fmtMoney(g.cr, '')}</td>
                  </tr>
                </tbody>
              ))}
              <tfoot className="bg-slate-100 dark:bg-slate-800 font-extrabold">
                <tr>
                  <td colSpan={2} className="p-2.5">{ar ? 'الإجمالي' : 'Totals'}</td>
                  {tbRanged && <td className="p-2.5 text-end font-mono">{fmtMoney((tb.totals.total_debit - tb.totals.period_debit) - (tb.totals.total_credit - tb.totals.period_credit), '')}</td>}
                  {tbRanged && <td className="p-2.5 text-end font-mono">{fmtMoney(tb.totals.period_debit, cur)}</td>}
                  {tbRanged && <td className="p-2.5 text-end font-mono">{fmtMoney(tb.totals.period_credit, cur)}</td>}
                  <td className="p-2.5 text-end font-mono">{fmtMoney(tb.totals.total_debit, cur)}</td>
                  <td className="p-2.5 text-end font-mono">{fmtMoney(tb.totals.total_credit, cur)}</td>
                  <td colSpan={2} className="p-2.5 text-center">
                    {tb.totals.is_balanced ? (ar ? 'المدين = الدائن ✓' : 'Debit = Credit ✓') : (ar ? 'فرق!' : 'Difference!')}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
          <p className="text-[11px] text-slate-500">{ar ? 'الأرصدة تراكمية حتى تاريخ النهاية — اختر نطاقًا لعرض الافتتاحي وحركة الفترة. اضغط على أي حساب لفتح دفتر أستاذه.' : 'Balances are cumulative to the end date — pick a range to show opening and period movements. Click any account to open its ledger.'}</p>
        </div>
      )}

      {tab === 'ledger' && (
        <div className="space-y-3">
          <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3 flex flex-wrap items-end gap-2 text-xs">
            <div className="min-w-56 flex-1">
              <label className={labelCls}>{ar ? 'الحساب' : 'Account'}</label>
              <select value={ledgerAccountId} onChange={(e) => { setLedgerAccountId(e.target.value); setLedgerPage(1); }} className={inputCls}>
                <option value="">{ar ? '— اختر حسابًا —' : '— Choose an account —'}</option>
                {postableAccounts.map((a) => <option key={a.id} value={a.id}>{a.code} — {a.name_ar}</option>)}
              </select>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'من تاريخ' : 'From'}</label>
              <input type="date" value={ledgerFrom} onChange={(e) => { setLedgerFrom(e.target.value); setLedgerPage(1); }} className={inputCls} />
            </div>
            <div>
              <label className={labelCls}>{ar ? 'إلى تاريخ' : 'To'}</label>
              <input type="date" value={ledgerTo} onChange={(e) => { setLedgerTo(e.target.value); setLedgerPage(1); }} className={inputCls} />
            </div>
            <button onClick={loadLedger} className="px-3 py-1.5 rounded bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold flex items-center gap-1"><Search className="w-3.5 h-3.5" /> {ar ? 'عرض' : 'Show'}</button>
            <button onClick={exportLedgerCsv} disabled={!ledger} className="px-3 py-1.5 rounded border font-bold flex items-center gap-1 ms-auto disabled:opacity-40"><Download className="w-3.5 h-3.5" /> CSV</button>
          </div>
          {!ledgerAccountId && (
            <div className="bg-white dark:bg-slate-900 rounded-xl border p-6 text-center text-xs text-slate-500">{ar ? 'اختر حسابًا من الأعلى — أو اضغط على أي حساب في ميزان المراجعة لفتح دفتره هنا.' : 'Choose an account above — or click any account in the trial balance to open its ledger here.'}</div>
          )}
          {ledger && ledgerAccountId && (
            <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-x-auto">
              <div className="p-3 border-b flex flex-wrap justify-between gap-2 text-xs font-bold">
                <span>{ar ? 'دفتر الأستاذ' : 'General Ledger'} — {postableAccounts.find((a) => String(a.id) === ledgerAccountId)?.code} {postableAccounts.find((a) => String(a.id) === ledgerAccountId)?.name_ar}</span>
                <span>{ar ? 'الرصيد الافتتاحي' : 'Opening balance'}: <span className="font-mono">{fmtMoney(ledger.openingBalance, cur)}</span></span>
              </div>
              <table className="w-full text-xs">
                <thead className="bg-slate-50 dark:bg-slate-800/70">
                  <tr>
                    <th className="p-2.5 text-start">{ar ? 'التاريخ' : 'Date'}</th>
                    <th className="p-2.5 text-start">{ar ? 'القيد' : 'Entry'}</th>
                    <th className="p-2.5 text-start">{ar ? 'البيان' : 'Description'}</th>
                    <th className="p-2.5 text-end">{ar ? 'مدين' : 'Debit'}</th>
                    <th className="p-2.5 text-end">{ar ? 'دائن' : 'Credit'}</th>
                    <th className="p-2.5 text-end">{ar ? 'الرصيد الجاري' : 'Running balance'}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {ledger.lines.map((l) => (
                    <tr key={l.id}>
                      <td className="p-2.5">{l.entry_date}</td>
                      <td className="p-2.5 font-mono font-bold">{l.entry_number}</td>
                      <td className="p-2.5">{l.entry_description}</td>
                      <td className="p-2.5 text-end font-mono">{l.debit > 0 ? fmtMoney(l.debit, '') : '—'}</td>
                      <td className="p-2.5 text-end font-mono">{l.credit > 0 ? fmtMoney(l.credit, '') : '—'}</td>
                      <td className="p-2.5 text-end font-mono font-bold">{fmtMoney(l.running_balance, '')}</td>
                    </tr>
                  ))}
                  {ledger.lines.length === 0 && (
                    <tr><td colSpan={6} className="p-6 text-center text-slate-500">{ar ? 'لا توجد حركات في النطاق المحدد' : 'No movements in the selected range'}</td></tr>
                  )}
                </tbody>
              </table>
              {ledger.pages > 1 && (
                <div className="flex items-center justify-center gap-1 text-xs p-3">
                  <button disabled={ledgerPage <= 1} onClick={() => setLedgerPage(ledgerPage - 1)} className="px-2.5 py-1.5 rounded border font-bold disabled:opacity-40">‹</button>
                  {Array.from({ length: ledger.pages }, (_, i) => i + 1).filter((p) => p === 1 || p === ledger.pages || Math.abs(p - ledgerPage) <= 2).map((p) => (
                    <button key={p} onClick={() => setLedgerPage(p)} className={`px-2.5 py-1.5 rounded font-bold ${p === ledgerPage ? 'bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950' : 'border'}`}>{p}</button>
                  ))}
                  <button disabled={ledgerPage >= ledger.pages} onClick={() => setLedgerPage(ledgerPage + 1)} className="px-2.5 py-1.5 rounded border font-bold disabled:opacity-40">›</button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {tab === 'reports' && (
        <div className="space-y-3">
          <div className="flex flex-wrap gap-1.5 text-xs">
            {([['monthly', ar ? 'قائمة الدخل الشهرية' : 'Monthly P&L'], ['departments', ar ? 'أرباح الأقسام' : 'Department P&L'], ['ar', ar ? 'أعمار الذمم (AR)' : 'AR Aging'], ['drift', ar ? 'مطابقة النقدية (GL مقابل الحاويات)' : 'Cash Drift']] as const).map(([k, lbl]) => (
              <button key={k} onClick={() => setReportSub(k)} className={`px-3 py-1.5 rounded-lg font-bold ${reportSub === k ? 'bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950' : 'border'}`}>{lbl}</button>
            ))}
            <button onClick={loadReports} className="px-3 py-1.5 rounded border font-bold ms-auto">{ar ? 'تحديث' : 'Refresh'}</button>
          </div>

          {reportSub === 'monthly' && monthlyPnl && (
            <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 dark:bg-slate-800/70">
                  <tr>
                    <th className="p-2.5 text-start">{ar ? 'الشهر' : 'Month'}</th>
                    <th className="p-2.5 text-end">{ar ? 'الإيرادات' : 'Revenue'}</th>
                    <th className="p-2.5 text-end">{ar ? 'المصروفات' : 'Expenses'}</th>
                    <th className="p-2.5 text-end">{ar ? 'صافي الدخل' : 'Net income'}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {monthlyPnl.months.map((m) => (
                    <tr key={m.month}>
                      <td className="p-2.5 font-mono font-bold">{m.month}</td>
                      <td className="p-2.5 text-end font-mono text-emerald-600">{fmtMoney(m.revenue, '')}</td>
                      <td className="p-2.5 text-end font-mono text-rose-600">{fmtMoney(m.expense, '')}</td>
                      <td className={`p-2.5 text-end font-mono font-bold ${m.netIncome >= 0 ? 'text-emerald-700' : 'text-rose-700'}`}>{fmtMoney(m.netIncome, cur)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {monthlyPnl.accounts.length > 0 && (
                <div className="border-t p-3">
                  <h4 className="font-bold text-xs mb-2">{ar ? 'تفصيل الحسابات حسب الشهر' : 'Accounts by month'}</h4>
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50 dark:bg-slate-800/70">
                      <tr>
                        <th className="p-2 text-start">{ar ? 'الحساب' : 'Account'}</th>
                        {monthlyPnl.months.map((m) => <th key={m.month} className="p-2 text-end font-mono">{m.month}</th>)}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {monthlyPnl.accounts.map((a) => (
                        <tr key={a.id}>
                          <td className="p-2 font-semibold">{a.code} — {a.name_ar}</td>
                          {monthlyPnl.months.map((m) => <td key={m.month} className="p-2 text-end font-mono">{fmtMoney(a.monthly[m.month] || 0, '')}</td>)}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {reportSub === 'departments' && deptPnl && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {deptPnl.centers.map((c) => (
                <div key={c.code} className="bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-2 text-xs">
                  <div className="flex justify-between items-center">
                    <h4 className="font-extrabold text-sm">{c.code} — {c.name_ar}</h4>
                    <span className={`font-extrabold ${c.netIncome >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>{fmtMoney(c.netIncome, cur)}</span>
                  </div>
                  <div className="flex justify-between"><span>{ar ? 'الإيرادات' : 'Revenue'}</span><strong className="text-emerald-600">{fmtMoney(c.revenue, cur)}</strong></div>
                  <div className="flex justify-between"><span>{ar ? 'المصروفات' : 'Expenses'}</span><strong className="text-rose-600">{fmtMoney(c.expense, cur)}</strong></div>
                  {c.accounts.map((a) => (
                    <div key={a.id} className="flex justify-between border-t border-slate-100 dark:border-slate-800 pt-1">
                      <span>{a.code} — {a.name_ar}</span><span className="font-mono">{fmtMoney(a.net, '')}</span>
                    </div>
                  ))}
                </div>
              ))}
              <div className="bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 rounded-xl p-4 space-y-2 text-xs">
                <h4 className="font-extrabold text-sm">{ar ? 'الإجمالي' : 'Totals'}</h4>
                <div className="flex justify-between"><span>{ar ? 'الإيرادات' : 'Revenue'}</span><strong>{fmtMoney(deptPnl.totals.revenue, cur)}</strong></div>
                <div className="flex justify-between"><span>{ar ? 'المصروفات' : 'Expenses'}</span><strong>{fmtMoney(deptPnl.totals.expense, cur)}</strong></div>
                <div className="flex justify-between border-t border-white/20 pt-2 text-sm"><span>{ar ? 'صافي الدخل' : 'Net income'}</span><strong>{fmtMoney(deptPnl.totals.netIncome, cur)}</strong></div>
              </div>
            </div>
          )}

          {reportSub === 'ar' && arAging && (
            <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 dark:bg-slate-800/70">
                  <tr>
                    <th className="p-2.5 text-start">{ar ? 'الطرف' : 'Party'}</th>
                    <th className="p-2.5 text-start">{ar ? 'الحساب' : 'Account'}</th>
                    <th className="p-2.5 text-end">{ar ? 'جاري' : 'Current'}</th>
                    <th className="p-2.5 text-end">31–60</th>
                    <th className="p-2.5 text-end">61–90</th>
                    <th className="p-2.5 text-end">90+</th>
                    <th className="p-2.5 text-end">{ar ? 'الإجمالي' : 'Total'}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {arAging.rows.map((r, i) => (
                    <tr key={`${r.accountId}-${r.partyType}-${r.partyId ?? 'x'}-${i}`}>
                      <td className="p-2.5 font-semibold">{r.partyName}{r.checkedOutWithBalance && <span className="ms-1.5 px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 text-[10px] font-bold">{ar ? 'غادر وله رصيد!' : 'Checked out with balance!'}</span>}</td>
                      <td className="p-2.5 font-mono">{r.accountCode}</td>
                      <td className="p-2.5 text-end font-mono">{fmtMoney(r.current, '')}</td>
                      <td className="p-2.5 text-end font-mono">{fmtMoney(r.d31, '')}</td>
                      <td className="p-2.5 text-end font-mono">{fmtMoney(r.d61, '')}</td>
                      <td className="p-2.5 text-end font-mono">{fmtMoney(r.d91, '')}</td>
                      <td className="p-2.5 text-end font-mono font-bold">{fmtMoney(r.total, cur)}</td>
                    </tr>
                  ))}
                  {arAging.rows.length === 0 && (
                    <tr><td colSpan={7} className="p-6 text-center text-slate-500">{ar ? 'لا توجد ذمم مدينة مفتوحة' : 'No open receivables'}</td></tr>
                  )}
                </tbody>
                <tfoot className="bg-slate-100 dark:bg-slate-800 font-extrabold">
                  <tr>
                    <td colSpan={2} className="p-2.5">{ar ? 'الإجمالي' : 'Totals'}</td>
                    <td className="p-2.5 text-end font-mono">{fmtMoney(arAging.totals.current, '')}</td>
                    <td className="p-2.5 text-end font-mono">{fmtMoney(arAging.totals.d31, '')}</td>
                    <td className="p-2.5 text-end font-mono">{fmtMoney(arAging.totals.d61, '')}</td>
                    <td className="p-2.5 text-end font-mono">{fmtMoney(arAging.totals.d91, '')}</td>
                    <td className="p-2.5 text-end font-mono">{fmtMoney(arAging.totals.total, cur)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )}

          {reportSub === 'drift' && cashDrift && (
            <div className="space-y-3">
              <div className={`p-3 rounded-xl text-xs font-extrabold ${cashDrift.isBalanced ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950' : 'bg-rose-50 text-rose-700 dark:bg-rose-950'}`}>
                {cashDrift.isBalanced
                  ? (ar ? '✓ الأستاذ العام يطابق الحاويات تمامًا — لا يوجد انحراف' : '✓ GL matches the containers exactly — no drift')
                  : (ar ? `⚠ انحراف إجمالي ${fmtMoney(cashDrift.grandDifference, cur)} — راجع الحاويات المميزة أدناه` : `⚠ Total drift ${fmtMoney(cashDrift.grandDifference, cur)} — see flagged containers below`)}
              </div>
              <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 dark:bg-slate-800/70">
                    <tr>
                      <th className="p-2.5 text-start">{ar ? 'الحاوية' : 'Container'}</th>
                      <th className="p-2.5 text-start">{ar ? 'العملة' : 'Currency'}</th>
                      <th className="p-2.5 text-end">{ar ? 'رصيد GL' : 'GL balance'}</th>
                      <th className="p-2.5 text-end">{ar ? 'رصيد الحاوية (بالأساسية)' : 'Container (base)'}</th>
                      <th className="p-2.5 text-end">{ar ? 'الفرق' : 'Difference'}</th>
                      <th className="p-2.5 text-start">{ar ? 'الحالة' : 'Status'}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {cashDrift.rows.map((r) => (
                      <tr key={r.containerId}>
                        <td className="p-2.5 font-semibold">{r.containerCode} — {r.containerNameAr}{r.note && <div className="text-[10px] text-slate-500 font-normal">{r.note}</div>}</td>
                        <td className="p-2.5 font-mono">{r.currency}</td>
                        <td className="p-2.5 text-end font-mono">{fmtMoney(r.glCombined, '')}</td>
                        <td className="p-2.5 text-end font-mono">{fmtMoney(r.containerTotalBase, '')}</td>
                        <td className={`p-2.5 text-end font-mono font-bold ${r.difference !== 0 ? 'text-rose-600' : ''}`}>{fmtMoney(r.difference, '')}</td>
                        <td className="p-2.5">
                          <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${r.status === 'OK' ? 'bg-emerald-100 text-emerald-700' : r.status === 'FX_REVALUATION' ? 'bg-amber-100 text-amber-800' : 'bg-rose-100 text-rose-700'}`}>
                            {r.status === 'OK' ? (ar ? 'مطابق' : 'OK') : r.status === 'FX_REVALUATION' ? (ar ? 'فرق سعر صرف' : 'FX revaluation') : (ar ? 'انحراف!' : 'DRIFT')}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="bg-slate-100 dark:bg-slate-800 font-extrabold">
                    <tr>
                      <td colSpan={2} className="p-2.5">{ar ? 'الإجمالي' : 'Totals'}</td>
                      <td className="p-2.5 text-end font-mono">{fmtMoney(cashDrift.grandGlTotal, cur)}</td>
                      <td className="p-2.5 text-end font-mono">{fmtMoney(cashDrift.grandContainerTotalBase, cur)}</td>
                      <td className="p-2.5 text-end font-mono">{fmtMoney(cashDrift.grandDifference, cur)}</td>
                      <td />
                    </tr>
                  </tfoot>
                </table>
              </div>
              {cashDrift.fxUnconvertedCurrencies.length > 0 && (
                <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 text-xs font-semibold">
                  {ar ? `تنبيه: لا يوجد سعر صرف مخزّن لـ ${cashDrift.fxUnconvertedCurrencies.join('، ')} — هذه الحاويات غير مشمولة في الإجمالي بالعملة الأساسية.` : `Warning: no stored FX rate for ${cashDrift.fxUnconvertedCurrencies.join(', ')} — those containers are excluded from the base-currency total.`}
                </div>
              )}
            </div>
          )}
        </div>
      )}

{tab === 'statements' && statements && (
        <div className="space-y-3">
          <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3 flex flex-wrap items-end gap-2 text-xs">
            <div>
              <label className={labelCls}>{ar ? 'من تاريخ' : 'From'}</label>
              <input type="date" value={stFrom} onChange={(e) => setStFrom(e.target.value)} className={inputCls} />
            </div>
            <div>
              <label className={labelCls}>{ar ? 'إلى تاريخ' : 'To'}</label>
              <input type="date" value={stTo} onChange={(e) => setStTo(e.target.value)} className={inputCls} />
            </div>
            <button onClick={loadBase} className="px-3 py-1.5 rounded bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold flex items-center gap-1"><Search className="w-3.5 h-3.5" /> {ar ? 'عرض' : 'Show'}</button>
            <button onClick={exportStatementsCsv} className="px-3 py-1.5 rounded border font-bold flex items-center gap-1"><Download className="w-3.5 h-3.5" /> CSV</button>
            <button onClick={() => window.print()} className="px-3 py-1.5 rounded border font-bold flex items-center gap-1 ms-auto"><Printer className="w-3.5 h-3.5" /> {ar ? 'طباعة' : 'Print'}</button>
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 text-xs">
            <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-2">
              <h3 className="font-extrabold text-sm border-b pb-2 flex items-center gap-1.5"><FileText className="w-4 h-4 text-amber-500" /> {ar ? 'قائمة الدخل (الأرباح والخسائر)' : 'Income Statement'}</h3>
              <div className="font-bold text-slate-500">{ar ? 'الإيرادات' : 'Revenues'}</div>
              {statements.incomeStatement.revenues.filter((a) => a.total_credit - a.total_debit !== 0).map((a) => (
                <div key={a.id} className="flex justify-between"><span>{a.code} — {a.name_ar}</span><strong>{fmtMoney(a.total_credit - a.total_debit, cur)}</strong></div>
              ))}
              <div className="flex justify-between border-t pt-1"><span>{ar ? 'إجمالي الإيرادات' : 'Total Revenue'}</span><strong>{fmtMoney(statements.incomeStatement.totalRevenue, cur)}</strong></div>
              <div className="font-bold text-slate-500 pt-1">{ar ? 'المصروفات' : 'Expenses'}</div>
              {statements.incomeStatement.expenses.filter((a) => a.total_debit - a.total_credit !== 0).map((a) => (
                <div key={a.id} className="flex justify-between"><span>{a.code} — {a.name_ar}</span><strong>{fmtMoney(a.total_debit - a.total_credit, cur)}</strong></div>
              ))}
              <div className="flex justify-between border-t pt-1"><span>{ar ? 'إجمالي المصروفات' : 'Total Expense'}</span><strong>{fmtMoney(statements.incomeStatement.totalExpense, cur)}</strong></div>
              <div className="flex justify-between border-t pt-2 text-sm text-emerald-600"><span>{ar ? 'صافي الدخل' : 'Net Income'}</span><strong>{fmtMoney(statements.incomeStatement.netIncome, cur)}</strong></div>
            </div>
            <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-2">
              <h3 className="font-extrabold text-sm border-b pb-2 flex items-center gap-1.5"><Scale className="w-4 h-4 text-amber-500" /> {ar ? 'الميزانية العمومية' : 'Balance Sheet'}</h3>
              <div className="font-bold text-slate-500">{ar ? 'الأصول' : 'Assets'}</div>
              {statements.balanceSheet.assets.filter((a) => a.total_debit - a.total_credit !== 0).map((a) => (
                <div key={a.id} className="flex justify-between"><span>{a.code} — {a.name_ar}</span><strong>{fmtMoney(a.total_debit - a.total_credit, cur)}</strong></div>
              ))}
              <div className="flex justify-between border-t pt-1"><span>{ar ? 'إجمالي الأصول' : 'Total Assets'}</span><strong>{fmtMoney(statements.balanceSheet.totalAssets, cur)}</strong></div>
              <div className="font-bold text-slate-500 pt-1">{ar ? 'الالتزامات' : 'Liabilities'}</div>
              {statements.balanceSheet.liabilities.filter((a) => a.total_credit - a.total_debit !== 0).map((a) => (
                <div key={a.id} className="flex justify-between"><span>{a.code} — {a.name_ar}</span><strong>{fmtMoney(a.total_credit - a.total_debit, cur)}</strong></div>
              ))}
              <div className="flex justify-between border-t pt-1"><span>{ar ? 'الالتزامات' : 'Liabilities'}</span><strong>{fmtMoney(statements.balanceSheet.totalLiabilities, cur)}</strong></div>
              <div className="font-bold text-slate-500 pt-1">{ar ? 'حقوق الملكية' : 'Equity'}</div>
              {statements.balanceSheet.equity.filter((a) => a.total_credit - a.total_debit !== 0).map((a) => (
                <div key={a.id} className="flex justify-between"><span>{a.code} — {a.name_ar}</span><strong>{fmtMoney(a.total_credit - a.total_debit, cur)}</strong></div>
              ))}
              <div className="flex justify-between"><span>{ar ? 'صافي الدخل (الفترة)' : 'Net Income (period)'}</span><strong>{fmtMoney(statements.balanceSheet.netIncome, cur)}</strong></div>
              <div className="flex justify-between border-t pt-2 text-sm"><span>{ar ? 'الالتزامات + حقوق الملكية' : 'Liab. + Equity'}</span><strong>{fmtMoney(statements.balanceSheet.totalLiabilitiesAndEquity, cur)}</strong></div>
              <div className={`text-[11px] font-bold ${Math.abs(statements.balanceSheet.totalAssets - statements.balanceSheet.totalLiabilitiesAndEquity) < 0.01 ? 'text-emerald-600' : 'text-rose-600'}`}>
                {Math.abs(statements.balanceSheet.totalAssets - statements.balanceSheet.totalLiabilitiesAndEquity) < 0.01
                  ? (ar ? 'الميزانية متوازنة ✓ (الأصول = الالتزامات + حقوق الملكية)' : 'Balance sheet balances ✓')
                  : (ar ? `فرق: ${fmtMoney(statements.balanceSheet.totalAssets - statements.balanceSheet.totalLiabilitiesAndEquity, cur)}` : 'Out of balance')}
              </div>
            </div>
            <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-2">
              <h3 className="font-extrabold text-sm border-b pb-2 flex items-center gap-1.5"><Landmark className="w-4 h-4 text-amber-500" /> {ar ? 'التدفقات النقدية' : 'Cash Flow'}</h3>
              <div className="flex justify-between text-emerald-600"><span>{ar ? 'التدفقات الداخلة' : 'Inflows'}</span><strong>{fmtMoney(statements.cashFlow.cashInflows, cur)}</strong></div>
              <div className="flex justify-between text-rose-600"><span>{ar ? 'التدفقات الخارجة' : 'Outflows'}</span><strong>{fmtMoney(statements.cashFlow.cashOutflows, cur)}</strong></div>
              <div className="flex justify-between border-t pt-2 text-sm"><span>{ar ? 'صافي التدفق النقدي' : 'Net Cash Flow'}</span><strong>{fmtMoney(statements.cashFlow.netCashFlow, cur)}</strong></div>
              {(statements.cashFlow.fxUnconvertedCurrencies?.length || 0) > 0 && (
                <div className="p-2 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 text-[11px] font-semibold">
                  {ar ? `تنبيه: لا يوجد سعر صرف مخزّن لـ ${statements.cashFlow.fxUnconvertedCurrencies!.join('، ')} — التدفقات بهذه العملات غير مشمولة في الأرقام أعلاه، حدّث الأسعار أولاً.` : `Warning: no stored FX rate for ${statements.cashFlow.fxUnconvertedCurrencies!.join(', ')} — cash flows in those currencies are excluded above; update rates first.`}
                </div>
              )}
              <p className="text-[11px] text-slate-500 pt-2">{ar ? 'التدفقات محسوبة من حركات الخزائن والبنوك المعتمدة (بدون التحويلات الداخلية بين الخزائن).' : 'Cash flow is computed from approved cash-box movements (excluding internal transfers).'}</p>
            </div>
          </div>
        </div>
      )}

      {tab === 'coa' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div className="lg:col-span-2 space-y-4">
            <div className="flex justify-between items-center">
              <h3 className="font-extrabold text-sm">{ar ? 'دليل الحسابات — عرض شجري مع الأرصدة' : 'Chart of Accounts — Tree View with Balances'}</h3>
              {isAdmin && (
                <button
                  onClick={() => setCoaModal({ code: '', name_ar: '', name_en: '', account_type: 'ASSET', parent_id: '', is_postable: true, is_active: true })}
                  className="px-3 py-1.5 rounded bg-amber-500 text-slate-950 text-xs font-bold flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" /> {ar ? 'إضافة حساب' : 'Add Account'}
                </button>
              )}
            </div>
            {!isAdmin && (
              <div className="text-[11px] text-slate-500 flex items-center gap-1"><Lock className="w-3 h-3" /> {ar ? 'إضافة/تعديل/حذف الحسابات مقصور على مدير النظام ومدير الفندق.' : 'Adding/editing/deleting accounts is restricted to System Admin and Hotel Manager.'}</div>
            )}
            {coaTree.map(({ type, groups, orphans }) => (
              <div key={type} className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden">
                <div className="px-3 py-2.5 bg-slate-50 dark:bg-slate-800/70 font-extrabold text-xs flex justify-between">
                  <span>{ar ? TYPE_AR[type] : TYPE_EN[type]}</span>
                  <span className="text-slate-500">{ar ? 'الرصيد' : 'Balance'}</span>
                </div>
                {groups.map(({ header, children }) => {
                  const key = `h-${header.id}`;
                  const isCollapsed = collapsed[key];
                  const net = headerNet(children);
                  return (
                    <div key={header.id} className="border-t border-slate-100 dark:border-slate-800">
                      <div className="flex items-center justify-between px-3 py-2 text-xs">
                        <button onClick={() => setCollapsed((c) => ({ ...c, [key]: !c[key] }))} className="flex items-center gap-1.5 font-extrabold">
                          {isCollapsed ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                          <span className="font-mono">{header.code}</span> {ar ? header.name_ar : header.name_en}
                          <span className="text-[10px] text-slate-400 font-normal">{ar ? 'حساب رئيسي' : 'Header'}</span>
                        </button>
                        <span className="flex items-center gap-2">
                          <span className="font-mono font-bold">{balanceLabel(net, type)}</span>
                          {isAdmin && (
                            <button
                              onClick={() => setCoaModal({ id: header.id, code: header.code, name_ar: header.name_ar, name_en: header.name_en, account_type: header.account_type, parent_id: header.parent_id ? String(header.parent_id) : '', is_postable: false, is_active: header.is_active === 1 })}
                              className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </span>
                      </div>
                      {!isCollapsed && children.map((a) => (
                        <div key={a.id} className="flex items-center justify-between ps-8 pe-3 py-1.5 text-xs border-t border-slate-50 dark:border-slate-800/50">
                          <span>
                            <span className="font-mono text-slate-500">{a.code}</span> {ar ? a.name_ar : a.name_en}
                            {a.system_role && <span className="ms-1.5 px-1 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-bold">{a.system_role}</span>}
                            {a.is_active !== 1 && <span className="ms-1.5 px-1 py-0.5 rounded bg-slate-200 text-slate-600 text-[10px] font-bold">{ar ? 'موقوف' : 'Inactive'}</span>}
                          </span>
                          <span className="flex items-center gap-2">
                            <span className="font-mono">{balanceLabel(netOf(a), type)}</span>
                            {isAdmin && (
                              <>
                                <button
                                  onClick={() => setCoaModal({ id: a.id, code: a.code, name_ar: a.name_ar, name_en: a.name_en, account_type: a.account_type, parent_id: a.parent_id ? String(a.parent_id) : '', is_postable: a.is_postable === 1, is_active: a.is_active === 1 })}
                                  className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800"
                                >
                                  <Pencil className="w-3.5 h-3.5" />
                                </button>
                                {/* Hard delete (GAP §8, item 8): hidden unless its
                                    switch is ON — even for a manager/admin. */}
                                {policy.showHardDelete && (
                                  <button onClick={() => setCoaDelete(a)} className="p-1 rounded hover:bg-rose-50 text-rose-600" title={ar ? 'حذف نهائي' : 'Delete'}>
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                )}
                              </>
                            )}
                          </span>
                        </div>
                      ))}
                    </div>
                  );
                })}
                {orphans.map((a) => (
                  <div key={a.id} className="flex items-center justify-between px-3 py-1.5 text-xs border-t border-slate-100 dark:border-slate-800">
                    <span>
                      <span className="font-mono text-slate-500">{a.code}</span> {ar ? a.name_ar : a.name_en}
                      {a.system_role && <span className="ms-1.5 px-1 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-bold">{a.system_role}</span>}
                    </span>
                    <span className="flex items-center gap-2">
                      <span className="font-mono">{balanceLabel(netOf(a), type)}</span>
                      {isAdmin && (
                        <>
                          <button
                            onClick={() => setCoaModal({ id: a.id, code: a.code, name_ar: a.name_ar, name_en: a.name_en, account_type: a.account_type, parent_id: a.parent_id ? String(a.parent_id) : '', is_postable: a.is_postable === 1, is_active: a.is_active === 1 })}
                            className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          {/* Hard delete (GAP §8, item 8): hidden unless its
                              switch is ON — even for a manager/admin. */}
                          {policy.showHardDelete && (
                            <button onClick={() => setCoaDelete(a)} className="p-1 rounded hover:bg-rose-50 text-rose-600" title={ar ? 'حذف نهائي' : 'Delete'}>
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </>
                      )}
                    </span>
                  </div>
                ))}
              </div>
            ))}
          </div>
          <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-2 text-xs h-fit">
            <h3 className="font-bold text-sm">{ar ? 'الفترات المحاسبية' : 'Fiscal Periods'}</h3>
            {periods.map((p) => (
              <div key={p.id} className="p-2.5 rounded border flex items-center justify-between">
                <div>
                  <div className="font-bold">{p.period_name}</div>
                  <div className="text-[11px] text-slate-500">{p.start_date} → {p.end_date}</div>
                </div>
                {p.status === 'OPEN' ? (
                  <button onClick={() => openClosePreview(p.id)} className="px-2.5 py-1 rounded bg-rose-600 text-white font-bold flex items-center gap-1">
                    <Lock className="w-3 h-3" /> {ar ? 'معاينة الإقفال' : 'Close preview'}
                  </button>
                ) : (
                  <span className="flex items-center gap-2">
                    <span className="px-2 py-0.5 rounded bg-slate-200 text-slate-700 font-bold">CLOSED</span>
                    <button onClick={() => reopenPeriod(p.id)} className="px-2.5 py-1 rounded border font-bold">{ar ? 'إعادة فتح' : 'Reopen'}</button>
                  </span>
                )}
              </div>
            ))}
            <p className="text-[11px] text-slate-500 pt-1">
              {ar ? 'الحسابات المميزة بشارة صفراء هي حسابات نظام يستخدمها محرك الترحيل ولا يمكن حذفها أو إيقافها.' : 'Accounts with a yellow badge are system accounts used by the posting engine and cannot be deleted or deactivated.'}
            </p>
            <div className="border-t pt-3 space-y-2">
              <h4 className="font-bold text-sm">{ar ? 'عمولات القنوات المستحقة (2110)' : 'Channel commission payable (2110)'}</h4>
              <div className="flex justify-between"><span>{ar ? 'المستحق حاليًا' : 'Currently payable'}</span><strong>{fmtMoney(commissionPayable, cur)}</strong></div>
              <button disabled={commissionPayable <= 0} onClick={() => setSettleModal({ amount: '', containerId: '', reference: '', notes: '' })} className="w-full px-3 py-1.5 rounded bg-amber-500 text-slate-950 font-bold disabled:opacity-40">
                {ar ? 'تسوية عمولات' : 'Settle commissions'}
              </button>
              <p className="text-[11px] text-slate-500">{ar ? 'تُدفع العمولات المستحقة من حاوية بالعملة الأساسية مقابل مرجع كشف القناة.' : 'Pay the outstanding commission from a base-currency container against the channel statement reference.'}</p>
            </div>
          </div>
        </div>
      )}

      {tab === 'invoices' && (
        <div className="space-y-3">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="font-extrabold text-sm">{ar ? 'الفواتير الإلكترونية (تنسيق مصلحة الضرائب)' : 'E-Invoices (ETA format)'}</h3>
            <HelpTip text={ar ? 'فاتورة برقم مسلسل من الحجز: بيانات المُصدِر من الإعدادات (الاسم والرقم الضريبي وكود النشاط)، والمستلم نزيل أو شركة برقمها الضريبي، والبنود والضريبة والخدمة والخصم منفصلة، والمبلغ بالحروف، وطباعة A4 وتصدير JSON بشكل منظومة المصلحة. الإلغاء لا يحذف الفاتورة: يصدر إشعار دائن مرتبط بها. تنبيه صادق: هذا تنسيق متوافق للتصدير فقط — الربط الرسمي بمنظومة الفاتورة الإلكترونية (توقيع إلكتروني وإرسال وUUID رسمي) خطوة منفصلة لم تتم بعد.' : 'Sequential invoice from a booking, ETA-shaped export. Official ETA submission is a separate step.'} />
            <span className="flex-1" />
            <button onClick={() => setGenModal({ bookingNumber: '', receiverType: 'P', receiverName: '', receiverTaxId: '', receiverAddress: '' })} className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-bold text-xs flex items-center gap-1"><Plus className="w-3.5 h-3.5" />{ar ? 'إصدار فاتورة من حجز' : 'Issue from booking'}</button>
          </div>
          <div className="rounded-xl border border-amber-300 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-900 px-3.5 py-2.5 text-xs font-bold text-amber-900 dark:text-amber-100 leading-6">
            {ar ? ETA_DISCLAIMER : 'Export-compatible format only — official ETA integration is a separate step; nothing was submitted and no official UUID exists.'}
          </div>
          <div className="flex flex-wrap gap-2 items-center">
            <div className="relative flex-1 min-w-52">
              <Search className="w-4 h-4 absolute top-2 start-2 text-slate-400" />
              <input value={invQ} onChange={(e) => { setInvQ(e.target.value); }} onKeyDown={(e) => { if (e.key === 'Enter') void loadInvoices(e.currentTarget.value, invType); }} placeholder={ar ? 'بحث برقم الفاتورة أو المستلم أو الرقم الضريبي أو رقم الحجز…' : 'Search…'} className={`${inputCls} ps-8`} />
            </div>
            <select value={invType} onChange={(e) => { setInvType(e.target.value); void loadInvoices(invQ, e.target.value); }} className="px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-bold">
              <option value="">{ar ? 'كل المستندات' : 'All documents'}</option>
              <option value="i">{ar ? 'فواتير' : 'Invoices'}</option>
              <option value="c">{ar ? 'إشعارات دائنة' : 'Credit notes'}</option>
            </select>
            <button onClick={() => void loadInvoices()} className="px-3 py-1.5 rounded-lg border font-bold text-xs">{ar ? 'بحث' : 'Search'}</button>
          </div>
          <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 dark:bg-slate-800">
                <tr>
                  <th className="p-2.5 text-start">{ar ? 'الرقم المسلسل' : 'Number'}</th>
                  <th className="p-2.5 text-start">{ar ? 'النوع' : 'Type'}</th>
                  <th className="p-2.5 text-start">{ar ? 'المستلم / الحجز' : 'Receiver / Booking'}</th>
                  <th className="p-2.5 text-start">{ar ? 'التاريخ' : 'Date'}</th>
                  <th className="p-2.5 text-end">{ar ? 'الإجمالي' : 'Total'}</th>
                  <th className="p-2.5 text-end">{ar ? 'المدفوع' : 'Paid'}</th>
                  <th className="p-2.5 text-start">{ar ? 'الحالة' : 'Status'}</th>
                  <th className="p-2.5 text-start">{ar ? 'إجراءات' : 'Actions'}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {invoices.length === 0 && (
                  <tr><td colSpan={8} className="p-4 text-center text-slate-500 font-bold">{ar ? 'لا توجد فواتير بعد — اصدر أول فاتورة من حجز عليه بنود منشورة.' : 'No invoices yet.'}</td></tr>
                )}
                {invoices.map((inv) => (
                  <tr key={inv.id}>
                    <td className="p-2.5 font-mono font-bold" dir="ltr">{inv.invoice_number}</td>
                    <td className="p-2.5 font-bold">{ar ? DOC_TYPE_AR[inv.document_type || 'i'] || 'فاتورة' : inv.document_type || 'i'}{inv.related_invoice_number ? <span className="block text-[10px] text-slate-500" dir="ltr">↩ {inv.related_invoice_number}</span> : null}</td>
                    <td className="p-2.5">{inv.receiver_name || inv.guest_name_ar || '—'}{inv.booking_number ? <span className="text-slate-500"> ({inv.booking_number})</span> : null}{inv.receiver_tax_id ? <span className="block text-[10px] text-slate-500">{ar ? 'رقم ضريبي: ' : 'Tax ID: '}{inv.receiver_tax_id}</span> : null}</td>
                    <td className="p-2.5">{inv.issue_date}</td>
                    <td className="p-2.5 text-end font-bold">{fmtMoney(inv.total_amount, inv.currency || cur)}</td>
                    <td className="p-2.5 text-end text-emerald-600">{fmtMoney(inv.paid_amount, inv.currency || cur)}</td>
                    <td className="p-2.5 font-bold">{statusLabel(inv.status, ar)}</td>
                    <td className="p-2.5">
                      <div className="flex gap-1">
                        <button title={ar ? 'عرض وطباعة' : 'View/print'} onClick={() => void openInvoice(inv.id)} className="p-1.5 rounded border hover:bg-slate-50 dark:hover:bg-slate-800"><Eye className="w-3.5 h-3.5" /></button>
                        <button title={ar ? 'تصدير JSON بتنسيق المصلحة' : 'ETA JSON'} onClick={() => void downloadEtaJson(inv)} className="p-1.5 rounded border hover:bg-slate-50 dark:hover:bg-slate-800"><Download className="w-3.5 h-3.5" /></button>
                        {(inv.document_type || 'i') === 'i' && inv.status !== 'VOIDED' && (
                          <button title={ar ? 'إشعار دائن (بدل الحذف)' : 'Credit note'} onClick={() => setCreditModal({ invoice: inv, amount: '', reason: '' })} className="p-1.5 rounded border hover:bg-slate-50 dark:hover:bg-slate-800"><RotateCcw className="w-3.5 h-3.5" /></button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* --- Issue invoice popup --- */}
      {genModal && (
        <ModalShell title={ar ? 'إصدار فاتورة من حجز' : 'Issue invoice from booking'} onClose={() => setGenModal(null)}>
          <div className="space-y-3">
            <p className="text-[11px] text-slate-500 leading-5">{ar ? 'البنود والضريبة والخدمة والخصم تُؤخذ من بنود الحجز المنشورة، وبيانات المُصدِر من الإعدادات. الضريبة تظهر فقط لو كانت محسوبة فعلًا على الحجز (اختيارية دائمًا).' : 'Lines/tax/service/discount come from the booking folio; issuer data from Settings.'}</p>
            <div><label className={labelCls}>{ar ? 'رقم الحجز' : 'Booking number'}</label><input value={genModal.bookingNumber} onChange={(e) => setGenModal({ ...genModal, bookingNumber: e.target.value })} className={inputCls} placeholder="BK-2026-0001" dir="ltr" /></div>
            <div><label className={labelCls}>{ar ? 'نوع المستلم' : 'Receiver type'}</label>
              <select value={genModal.receiverType} onChange={(e) => setGenModal({ ...genModal, receiverType: e.target.value })} className={inputCls}>
                <option value="P">{ar ? 'فرد (نزيل)' : 'Person (guest)'}</option>
                <option value="B">{ar ? 'شركة (برقم ضريبي)' : 'Business (tax ID)'}</option>
                <option value="F">{ar ? 'أجنبي' : 'Foreigner'}</option>
              </select></div>
            <div><label className={labelCls}>{ar ? 'اسم المستلم (اختياري — الافتراضي النزيل/الشركة)' : 'Receiver name (optional)'}</label><input value={genModal.receiverName} onChange={(e) => setGenModal({ ...genModal, receiverName: e.target.value })} className={inputCls} /></div>
            {genModal.receiverType === 'B' && (
              <div><label className={labelCls}>{ar ? 'الرقم الضريبي للمستلم' : 'Receiver tax ID'}</label><input value={genModal.receiverTaxId} onChange={(e) => setGenModal({ ...genModal, receiverTaxId: e.target.value })} className={inputCls} dir="ltr" /></div>
            )}
            <div><label className={labelCls}>{ar ? 'عنوان المستلم (اختياري)' : 'Receiver address (optional)'}</label><input value={genModal.receiverAddress} onChange={(e) => setGenModal({ ...genModal, receiverAddress: e.target.value })} className={inputCls} /></div>
            <div className="flex justify-end gap-2 pt-1">
              <button onClick={() => setGenModal(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button disabled={!genModal.bookingNumber.trim()} onClick={() => void submitGenerate()} className="px-4 py-2 rounded bg-amber-500 text-slate-950 font-bold disabled:opacity-40">{ar ? 'إصدار الفاتورة' : 'Issue'}</button>
            </div>
          </div>
        </ModalShell>
      )}

      {/* --- Credit note popup --- */}
      {creditModal && (
        <ModalShell title={ar ? `إشعار دائن على الفاتورة ${creditModal.invoice.invoice_number}` : 'Credit note'} onClose={() => setCreditModal(null)}>
          <div className="space-y-3">
            <p className="text-[11px] text-slate-500 leading-5">{ar ? 'الفاتورة الأصلية لا تُحذف ولا تُعدَّل أبدًا — يصدر مستند جديد برقم مسلسل مرتبط بها (نفس قاعدة منظومة المصلحة). اترك القيمة فارغة للإشعار بكامل المتبقي.' : 'The original is never deleted; a linked document is issued.'}</p>
            <div><label className={labelCls}>{ar ? `القيمة (${creditModal.invoice.currency || cur}) — إجمالي الفاتورة ${creditModal.invoice.total_amount}` : 'Amount'}</label><input type="number" step="0.01" min={0} value={creditModal.amount} onChange={(e) => setCreditModal({ ...creditModal, amount: e.target.value })} className={inputCls} placeholder={String(creditModal.invoice.total_amount)} /></div>
            <div><label className={labelCls}>{ar ? 'السبب (إجباري)' : 'Reason (required)'}</label><input value={creditModal.reason} onChange={(e) => setCreditModal({ ...creditModal, reason: e.target.value })} className={inputCls} placeholder={ar ? 'مثال: تصحيح سعر ليلة / إلغاء خدمة' : ''} /></div>
            <div className="flex justify-end gap-2 pt-1">
              <button onClick={() => setCreditModal(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button disabled={!creditModal.reason.trim()} onClick={() => void submitCredit()} className="px-4 py-2 rounded bg-amber-500 text-slate-950 font-bold disabled:opacity-40">{ar ? 'إصدار الإشعار الدائن' : 'Issue credit note'}</button>
            </div>
          </div>
        </ModalShell>
      )}

      {/* --- Invoice detail popup --- */}
      {invDetail && !invPrint && (
        <ModalShell title={`${ar ? DOC_TYPE_AR[invDetail.invoice.document_type || 'i'] : 'Invoice'} ${invDetail.invoice.invoice_number}`} onClose={() => setInvDetail(null)} wide>
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-lg border p-2.5"><div className="font-extrabold mb-1">{ar ? 'المُصدِر' : 'Issuer'}</div><div>{invDetail.invoice.issuer_name || property?.name_ar || '—'}</div>{invDetail.invoice.issuer_tax_number ? <div className="text-slate-500">{ar ? 'رقم ضريبي: ' : 'Tax ID: '}{invDetail.invoice.issuer_tax_number}</div> : <div className="text-amber-600 font-bold">{ar ? 'الرقم الضريبي غير مسجل في الإعدادات' : 'Tax ID not set'}</div>}</div>
              <div className="rounded-lg border p-2.5"><div className="font-extrabold mb-1">{ar ? 'المستلم' : 'Receiver'}</div><div>{invDetail.invoice.receiver_name || invDetail.invoice.guest_name_ar || '—'}</div>{invDetail.invoice.receiver_tax_id ? <div className="text-slate-500">{ar ? 'رقم ضريبي: ' : 'Tax ID: '}{invDetail.invoice.receiver_tax_id}</div> : null}{invDetail.invoice.booking_number ? <div className="text-slate-500">{ar ? 'حجز: ' : 'Booking: '}{invDetail.invoice.booking_number}</div> : null}</div>
            </div>
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 dark:bg-slate-800"><tr><th className="p-2 text-start">{ar ? 'البند' : 'Item'}</th><th className="p-2 text-end">{ar ? 'الكمية' : 'Qty'}</th><th className="p-2 text-end">{ar ? 'سعر الوحدة' : 'Unit'}</th>{(invDetail.invoice.tax_amount || 0) > 0 && <th className="p-2 text-end">{ar ? 'الضريبة' : 'Tax'}</th>}<th className="p-2 text-end">{ar ? 'الإجمالي' : 'Total'}</th></tr></thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {invDetail.lines.map((l) => (
                    <tr key={l.id}><td className="p-2">{l.description}</td><td className="p-2 text-end">{l.quantity}</td><td className="p-2 text-end">{fmtMoney(l.unit_price, invDetail.invoice.currency || cur)}</td>{(invDetail.invoice.tax_amount || 0) > 0 && <td className="p-2 text-end">{fmtMoney(l.tax_amount, invDetail.invoice.currency || cur)}</td>}<td className="p-2 text-end font-bold">{fmtMoney(l.line_total, invDetail.invoice.currency || cur)}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="space-y-1 text-xs font-bold">
              <div className="flex justify-between"><span>{ar ? 'الصافي قبل الضريبة' : 'Net'}</span><span>{fmtMoney(invDetail.invoice.subtotal || 0, invDetail.invoice.currency || cur)}</span></div>
              {(invDetail.invoice.discount_amount || 0) > 0 && <div className="flex justify-between text-emerald-600"><span>{ar ? 'منه خصم' : 'Discount included'}</span><span>{fmtMoney(invDetail.invoice.discount_amount || 0, invDetail.invoice.currency || cur)}</span></div>}
              {(invDetail.invoice.service_charge_amount || 0) > 0 && <div className="flex justify-between"><span>{ar ? 'منه رسم خدمة' : 'Service included'}</span><span>{fmtMoney(invDetail.invoice.service_charge_amount || 0, invDetail.invoice.currency || cur)}</span></div>}
              {(invDetail.invoice.tax_amount || 0) > 0 && <div className="flex justify-between"><span>{ar ? 'ضريبة القيمة المضافة' : 'VAT'}</span><span>{fmtMoney(invDetail.invoice.tax_amount || 0, invDetail.invoice.currency || cur)}</span></div>}
              <div className="flex justify-between text-sm border-t pt-1"><span>{ar ? 'الإجمالي المستحق' : 'Total due'}</span><span>{fmtMoney(invDetail.invoice.total_amount, invDetail.invoice.currency || cur)}</span></div>
              {invDetail.invoice.amount_in_words ? <div className="text-slate-600 dark:text-slate-300">{invDetail.invoice.amount_in_words}</div> : null}
              <div className="flex justify-between text-slate-500"><span>{ar ? 'المدفوع' : 'Paid'}</span><span>{fmtMoney(invDetail.invoice.paid_amount, invDetail.invoice.currency || cur)}</span></div>
            </div>
            {invDetail.creditNotes.length > 0 && (
              <div className="rounded-lg border border-rose-200 bg-rose-50 dark:bg-rose-950/30 p-2.5 space-y-1">
                <div className="font-extrabold">{ar ? 'إشعارات دائنة مرتبطة' : 'Linked credit notes'}</div>
                {invDetail.creditNotes.map((cn) => <div key={cn.id} className="flex justify-between"><span dir="ltr" className="font-mono">{cn.invoice_number}</span><span>{cn.credit_reason}</span><span className="font-bold">{fmtMoney(cn.total_amount, invDetail.invoice.currency || cur)}</span></div>)}
              </div>
            )}
            <div className="rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-950/30 p-2.5 space-y-1">
              <div className="font-extrabold text-amber-900 dark:text-amber-100">{ar ? ETA_DISCLAIMER : invDetail.disclaimerAr}</div>
              {invDetail.etaWarnings.map((w) => <div key={w} className="text-amber-800 dark:text-amber-200">• {w}</div>)}
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <button onClick={() => void downloadEtaJson(invDetail.invoice)} className="px-3 py-2 rounded border font-bold flex items-center gap-1"><Download className="w-3.5 h-3.5" />{ar ? 'تصدير JSON (تنسيق المصلحة)' : 'ETA JSON'}</button>
              {(invDetail.invoice.document_type || 'i') === 'i' && invDetail.invoice.status !== 'VOIDED' && (
                <button onClick={() => setCreditModal({ invoice: invDetail.invoice, amount: '', reason: '' })} className="px-3 py-2 rounded border font-bold flex items-center gap-1"><RotateCcw className="w-3.5 h-3.5" />{ar ? 'إشعار دائن' : 'Credit note'}</button>
              )}
              <button onClick={() => setInvPrint(true)} className="px-3 py-2 rounded bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold flex items-center gap-1"><Printer className="w-3.5 h-3.5" />{ar ? 'طباعة A4' : 'Print A4'}</button>
            </div>
          </div>
        </ModalShell>
      )}

      {/* --- A4 print sheet --- */}
      {invDetail && invPrint && (
        <PrintModal open onClose={() => setInvPrint(false)} title={`${ar ? DOC_TYPE_AR[invDetail.invoice.document_type || 'i'] : 'Invoice'} ${invDetail.invoice.invoice_number}`} lang={lang} property={property}>
          <div className="space-y-4 text-slate-900" dir={ar ? 'rtl' : 'ltr'}>
            <div className="grid grid-cols-2 gap-4 text-xs">
              <div><div className="font-extrabold">{ar ? 'المُصدِر (البائع)' : 'Issuer'}</div><div className="font-bold">{invDetail.invoice.issuer_name || property?.name_ar}</div>{invDetail.invoice.issuer_tax_number ? <div>{ar ? 'رقم التسجيل الضريبي: ' : 'Tax ID: '}{invDetail.invoice.issuer_tax_number}</div> : null}<div>{property?.address || ''}</div></div>
              <div><div className="font-extrabold">{ar ? 'المستلم (المشتري)' : 'Receiver'}</div><div className="font-bold">{invDetail.invoice.receiver_name || invDetail.invoice.guest_name_ar || '—'}</div>{invDetail.invoice.receiver_tax_id ? <div>{ar ? 'رقم التسجيل الضريبي: ' : 'Tax ID: '}{invDetail.invoice.receiver_tax_id}</div> : null}{invDetail.invoice.booking_number ? <div>{ar ? 'رقم الحجز: ' : 'Booking: '}{invDetail.invoice.booking_number}</div> : null}</div>
            </div>
            <div className="flex justify-between text-xs border-y py-2">
              <span>{ar ? 'الرقم المسلسل الداخلي: ' : 'Internal ID: '}<b dir="ltr">{invDetail.invoice.invoice_number}</b></span>
              <span>{ar ? 'تاريخ الإصدار: ' : 'Issued: '}{invDetail.invoice.issue_date}</span>
              {invDetail.invoice.related_invoice_number ? <span>{ar ? 'مرتبط بالفاتورة: ' : 'Ref: '}<b dir="ltr">{invDetail.invoice.related_invoice_number}</b></span> : null}
            </div>
            <table className="w-full text-xs border">
              <thead><tr className="bg-slate-100"><th className="p-2 text-start border">{ar ? 'البند' : 'Item'}</th><th className="p-2 text-end border">{ar ? 'الكمية' : 'Qty'}</th><th className="p-2 text-end border">{ar ? 'سعر الوحدة' : 'Unit price'}</th>{(invDetail.invoice.tax_amount || 0) > 0 && <th className="p-2 text-end border">{ar ? 'الضريبة' : 'Tax'}</th>}<th className="p-2 text-end border">{ar ? 'الإجمالي' : 'Total'}</th></tr></thead>
              <tbody>
                {invDetail.lines.map((l) => (
                  <tr key={l.id}><td className="p-2 border">{l.description}</td><td className="p-2 text-end border">{l.quantity}</td><td className="p-2 text-end border">{fmtMoney(l.unit_price, invDetail.invoice.currency || cur)}</td>{(invDetail.invoice.tax_amount || 0) > 0 && <td className="p-2 text-end border">{fmtMoney(l.tax_amount, invDetail.invoice.currency || cur)}</td>}<td className="p-2 text-end border font-bold">{fmtMoney(l.line_total, invDetail.invoice.currency || cur)}</td></tr>
                ))}
              </tbody>
            </table>
            <div className="ms-auto w-72 space-y-1 text-xs font-bold">
              <div className="flex justify-between"><span>{ar ? 'الصافي قبل الضريبة' : 'Net'}</span><span>{fmtMoney(invDetail.invoice.subtotal || 0, invDetail.invoice.currency || cur)}</span></div>
              {(invDetail.invoice.discount_amount || 0) > 0 && <div className="flex justify-between"><span>{ar ? 'منه خصم' : 'Discount included'}</span><span>{fmtMoney(invDetail.invoice.discount_amount || 0, invDetail.invoice.currency || cur)}</span></div>}
              {(invDetail.invoice.service_charge_amount || 0) > 0 && <div className="flex justify-between"><span>{ar ? 'منه رسم خدمة' : 'Service included'}</span><span>{fmtMoney(invDetail.invoice.service_charge_amount || 0, invDetail.invoice.currency || cur)}</span></div>}
              {(invDetail.invoice.tax_amount || 0) > 0 && <div className="flex justify-between"><span>{ar ? 'ضريبة القيمة المضافة' : 'VAT'}</span><span>{fmtMoney(invDetail.invoice.tax_amount || 0, invDetail.invoice.currency || cur)}</span></div>}
              <div className="flex justify-between text-sm border-t-2 border-slate-900 pt-1"><span>{ar ? 'الإجمالي المستحق' : 'Total due'}</span><span>{fmtMoney(invDetail.invoice.total_amount, invDetail.invoice.currency || cur)}</span></div>
            </div>
            {invDetail.invoice.amount_in_words ? <div className="text-xs font-bold border rounded p-2">{invDetail.invoice.amount_in_words}</div> : null}
            <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded p-2 font-bold">{ar ? ETA_DISCLAIMER : 'Export-compatible format only; official ETA submission is a separate step.'}</div>
          </div>
        </PrintModal>
      )}

      {/* --- COA add/edit popup (admin only) --- */}
      {coaModal && (
        <ModalShell title={coaModal.id ? (ar ? 'تعديل حساب' : 'Edit Account') : (ar ? 'إضافة حساب جديد' : 'Add Account')} onClose={() => setCoaModal(null)}>
          <form onSubmit={saveCoa} className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>{ar ? 'الكود' : 'Code'}</label>
                <input value={coaModal.code} onChange={(e) => setCoaModal({ ...coaModal, code: e.target.value })} className={inputCls} required disabled={!!coaModal.id} placeholder="6101" />
                {coaModal.id && <p className="text-[11px] text-slate-500 mt-1">{ar ? 'الكود لا يمكن تغييره بعد الإنشاء' : 'Code cannot be changed after creation'}</p>}
              </div>
              <div>
                <label className={labelCls}>{ar ? 'النوع' : 'Type'}</label>
                <select value={coaModal.account_type} onChange={(e) => setCoaModal({ ...coaModal, account_type: e.target.value })} className={inputCls}>
                  {ACCOUNT_TYPES.map((t) => <option key={t} value={t}>{ar ? TYPE_AR[t] : TYPE_EN[t]}</option>)}
                </select>
              </div>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'الاسم بالعربية' : 'Arabic name'}</label>
              <input value={coaModal.name_ar} onChange={(e) => setCoaModal({ ...coaModal, name_ar: e.target.value })} className={inputCls} required />
            </div>
            <div>
              <label className={labelCls}>{ar ? 'الاسم بالإنجليزية' : 'English name'}</label>
              <input value={coaModal.name_en} onChange={(e) => setCoaModal({ ...coaModal, name_en: e.target.value })} className={inputCls} required />
            </div>
            <div>
              <label className={labelCls}>{ar ? 'الحساب الأب (رئيسي)' : 'Parent (header) account'}</label>
              <select value={coaModal.parent_id} onChange={(e) => setCoaModal({ ...coaModal, parent_id: e.target.value })} className={inputCls}>
                <option value="">{ar ? 'بلا أب — تحت نوع الحساب مباشرة' : 'No parent — directly under the type'}</option>
                {headerAccounts.filter((h) => h.account_type === coaModal.account_type && h.id !== coaModal.id).map((h) => (
                  <option key={h.id} value={h.id}>{h.code} — {h.name_ar}</option>
                ))}
              </select>
            </div>
            <div className="flex flex-wrap gap-4">
              <label className="flex items-center gap-1.5 font-bold">
                <input type="checkbox" checked={coaModal.is_postable} onChange={(e) => setCoaModal({ ...coaModal, is_postable: e.target.checked })} />
                {ar ? 'قابل للترحيل عليه مباشرة' : 'Postable (can receive journal lines)'}
              </label>
              {coaModal.id && (
                <label className="flex items-center gap-1.5 font-bold">
                  <input type="checkbox" checked={coaModal.is_active} onChange={(e) => setCoaModal({ ...coaModal, is_active: e.target.checked })} />
                  {ar ? 'نشط' : 'Active'}
                </label>
              )}
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={() => setCoaModal(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button className="px-4 py-2 rounded bg-amber-500 text-slate-950 font-bold">{ar ? 'حفظ الحساب' : 'Save Account'}</button>
            </div>
          </form>
        </ModalShell>
      )}

      {/* --- COA delete confirm --- */}
      {coaDelete && (
        <ModalShell title={ar ? 'حذف حساب' : 'Delete Account'} onClose={() => setCoaDelete(null)}>
          <div className="flex items-start gap-2 bg-rose-50 dark:bg-rose-950 p-3 rounded-lg">
            <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0" />
            <p className="font-semibold">
              {ar
                ? `هل أنت متأكد من حذف الحساب ${coaDelete.code} — ${coaDelete.name_ar}؟ لا يمكن حذف حساب لديه قيود محاسبية أو حسابات فرعية أو خزينة مرتبطة.`
                : `Delete account ${coaDelete.code} — ${coaDelete.name_en}? Accounts with journal entries, child accounts, or a linked cash box cannot be deleted.`}
            </p>
          </div>
          <div className="flex justify-end gap-2">
            <button onClick={() => setCoaDelete(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
            <button onClick={deleteCoa} className="px-4 py-2 rounded bg-rose-600 text-white font-bold">{ar ? 'حذف نهائي' : 'Delete'}</button>
          </div>
        </ModalShell>
      )}

      {/* --- Journal detail popup --- */}
      {jeDetail && (
        <ModalShell title={`${jeDetail.entry_number} — ${ar ? 'تفاصيل القيد' : 'Journal Detail'}`} onClose={() => setJeDetail(null)} wide>
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div><span className="text-slate-500">{ar ? 'التاريخ: ' : 'Date: '}</span><strong>{jeDetail.entry_date}</strong></div>
            <div><span className="text-slate-500">{ar ? 'المصدر: ' : 'Source: '}</span><strong>{jeDetail.source_module}</strong></div>
            <div><span className="text-slate-500">{ar ? 'المرجع: ' : 'Reference: '}</span><strong>{jeDetail.reference_number || '—'}</strong></div>
            <div><span className="text-slate-500">{ar ? 'أنشئ بواسطة: ' : 'Created by: '}</span><strong>{jeDetail.created_by_name || '—'}</strong></div>
            {jeDetail.created_at && <div><span className="text-slate-500">{ar ? 'أُنشئ: ' : 'Created: '}</span><strong>{jeDetail.created_at}</strong></div>}
            {jeDetail.approved_by_name && <div><span className="text-slate-500">{ar ? 'اعتمد بواسطة: ' : 'Approved by: '}</span><strong>{jeDetail.approved_by_name}</strong></div>}
            {jeDetail.approval_request_number && <div><span className="text-slate-500">{ar ? 'طلب الاعتماد: ' : 'Approval request: '}</span><strong>{jeDetail.approval_request_number}{jeDetail.approval_status ? ` (${statusLabel(jeDetail.approval_status, ar)})` : ''}</strong></div>}
            <div className="col-span-2"><span className="text-slate-500">{ar ? 'البيان: ' : 'Description: '}</span><strong>{jeDetail.description}</strong></div>
            <div>
              <span className="text-slate-500">{ar ? 'الحالة: ' : 'Status: '}</span>
              <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${jeDetail.status === 'REVERSED' ? 'bg-rose-100 text-rose-700' : 'bg-emerald-100 text-emerald-700'}`}>{statusLabel(jeDetail.status, ar)}</span>
            </div>
            {jeDetail.reversal_of_entry_id && <div><span className="text-slate-500">{ar ? 'عكس للقيد رقم: ' : 'Reverses entry: '}</span><strong>#{jeDetail.reversal_of_entry_id}</strong></div>}
          </div>
          <table className="w-full text-xs">
            <thead className="bg-slate-50 dark:bg-slate-800/70">
              <tr>
                <th className="p-2 text-start">{ar ? 'الحساب' : 'Account'}</th>
                <th className="p-2 text-start">{ar ? 'البيان' : 'Line note'}</th>
                <th className="p-2 text-end">{ar ? 'مدين' : 'Debit'}</th>
                <th className="p-2 text-end">{ar ? 'دائن' : 'Credit'}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {jeDetail.lines.map((l) => (
                <tr key={l.id}>
                  <td className="p-2 font-semibold">{l.account_code} — {l.account_name_ar}{l.cost_center_name_ar && <div className="text-[10px] text-amber-600 font-bold">{l.cost_center_code} — {l.cost_center_name_ar}</div>}</td>
                  <td className="p-2 text-slate-500">{l.description}</td>
                  <td className="p-2 text-end font-mono">{l.debit > 0 ? fmtMoney(l.debit, '') : '—'}</td>
                  <td className="p-2 text-end font-mono">{l.credit > 0 ? fmtMoney(l.credit, '') : '—'}</td>
                </tr>
              ))}
            </tbody>
            <tfoot className="bg-slate-100 dark:bg-slate-800 font-extrabold">
              <tr>
                <td colSpan={2} className="p-2">{ar ? 'الإجمالي (متوازن)' : 'Totals (balanced)'}</td>
                <td className="p-2 text-end font-mono">{fmtMoney(jeDetail.total_debit, cur)}</td>
                <td className="p-2 text-end font-mono">{fmtMoney(jeDetail.total_credit, cur)}</td>
              </tr>
            </tfoot>
          </table>
          {jeDetail.status === 'POSTED' && (
            <div className="border-t pt-3 space-y-2">
              <label className={labelCls}>{ar ? 'سبب العكس المحاسبي' : 'Reversal reason'}</label>
              <input value={jeReverseReason} onChange={(e) => setJeReverseReason(e.target.value)} className={inputCls} placeholder={ar ? 'مثال: قيد خاطئ — تصحيح...' : 'e.g. wrong entry — correction...'} />
              <button onClick={reverseEntry} className="px-4 py-2 rounded bg-rose-600 text-white font-bold flex items-center gap-1">
                <RotateCcw className="w-3.5 h-3.5" /> {ar ? 'عكس القيد (قيد معاكس)' : 'Reverse Entry'}
              </button>
            </div>
          )}
        </ModalShell>
      )}

      {/* --- Manual journal popup (balanced by construction) --- */}
      {jeNew && (
        <ModalShell title={ar ? 'قيد يومية يدوي جديد' : 'New Manual Journal Entry'} onClose={() => setJeNew(null)} wide>
          <form onSubmit={submitManualJournal} className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>{ar ? 'تاريخ القيد' : 'Entry date'}</label>
                <input type="date" value={jeNew.entryDate} onChange={(e) => setJeNew({ ...jeNew, entryDate: e.target.value })} className={inputCls} required />
              </div>
              <div>
                <label className={labelCls}>{ar ? 'رقم مرجعي (اختياري)' : 'Reference (optional)'}</label>
                <input value={jeNew.referenceNumber} onChange={(e) => setJeNew({ ...jeNew, referenceNumber: e.target.value })} className={inputCls} />
              </div>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'شرح القيد' : 'Description'}</label>
              <input value={jeNew.description} onChange={(e) => setJeNew({ ...jeNew, description: e.target.value })} className={inputCls} required placeholder={ar ? 'مثال: قيد تسوية...' : 'e.g. adjustment entry...'} />
            </div>

            <div className="space-y-2">
              {jeNew.lines.map((l, i) => (
                <div key={i} className="space-y-1 bg-slate-50 dark:bg-slate-800/50 p-2 rounded-lg">
                  <div className="grid grid-cols-12 gap-2 items-center">
                    <select value={l.accountId} onChange={(e) => setJeNew({ ...jeNew, lines: jeNew.lines.map((x, xi) => (xi === i ? { ...x, accountId: e.target.value } : x)) })} className="col-span-5 px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
                      <option value="">{ar ? '— اختر الحساب —' : '— Choose account —'}</option>
                      {postableAccounts.map((a) => <option key={a.id} value={a.id}>{a.code} — {a.name_ar}</option>)}
                    </select>
                    <input type="number" step="0.01" min="0" value={l.debit} onChange={(e) => setJeNew({ ...jeNew, lines: jeNew.lines.map((x, xi) => (xi === i ? { ...x, debit: e.target.value, credit: Number(e.target.value) > 0 ? '' : x.credit } : x)) })} placeholder={ar ? 'مدين' : 'Debit'} className="col-span-2 px-2 py-1.5 rounded border bg-white dark:bg-slate-800" />
                    <input type="number" step="0.01" min="0" value={l.credit} onChange={(e) => setJeNew({ ...jeNew, lines: jeNew.lines.map((x, xi) => (xi === i ? { ...x, credit: e.target.value, debit: Number(e.target.value) > 0 ? '' : x.debit } : x)) })} placeholder={ar ? 'دائن' : 'Credit'} className="col-span-2 px-2 py-1.5 rounded border bg-white dark:bg-slate-800" />
                    <input value={l.description} onChange={(e) => setJeNew({ ...jeNew, lines: jeNew.lines.map((x, xi) => (xi === i ? { ...x, description: e.target.value } : x)) })} placeholder={ar ? 'بيان السطر' : 'Line note'} className="col-span-2 px-2 py-1.5 rounded border bg-white dark:bg-slate-800" />
                    <button
                      type="button"
                      disabled={jeNew.lines.length <= 2}
                      onClick={() => setJeNew({ ...jeNew, lines: jeNew.lines.filter((_, xi) => xi !== i) })}
                      className="col-span-1 p-1.5 rounded hover:bg-rose-50 text-rose-600 disabled:opacity-30"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                  <div className="grid grid-cols-12 gap-2">
                    <select value={l.costCenterId} onChange={(e) => setJeNew({ ...jeNew, lines: jeNew.lines.map((x, xi) => (xi === i ? { ...x, costCenterId: e.target.value } : x)) })} className="col-span-5 px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
                      <option value="">{ar ? '— مركز التكلفة (اختياري) —' : '— Cost center (optional) —'}</option>
                      {costCenters.map((c) => <option key={c.id} value={c.id}>{c.code} — {c.name_ar}</option>)}
                    </select>
                  </div>
                </div>
              ))}
              <button
                type="button"
                onClick={() => setJeNew({ ...jeNew, lines: [...jeNew.lines, { accountId: '', debit: '', credit: '', description: '', costCenterId: '' }] })}
                className="px-3 py-1.5 rounded border font-bold flex items-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" /> {ar ? 'إضافة سطر' : 'Add line'}
              </button>
            </div>

            <div className={`flex justify-between items-center p-3 rounded-lg font-extrabold ${jeValidation ? 'bg-rose-50 text-rose-700 dark:bg-rose-950' : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950'}`}>
              <span>{ar ? 'إجمالي مدين' : 'Total debit'}: {fmtMoney(jeTotals.debit, cur)}</span>
              <span>{jeValidation ? `⚠ ${jeValidation}` : (ar ? 'القيد متوازن ✓' : 'Balanced ✓')}</span>
              <span>{ar ? 'إجمالي دائن' : 'Total credit'}: {fmtMoney(jeTotals.credit, cur)}</span>
            </div>

            <p className="text-[11px] text-slate-500">{ar ? 'القيد يُنشأ كمسودة ويُرسل للاعتماد — لا يُرحَّل إلا بعد أن يعتمده مدير آخر (فصل المهام).' : 'The journal is created as a draft and sent for approval — it posts only after another manager approves it (separation of duties).'}</p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setJeNew(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button disabled={!!jeValidation} className="px-4 py-2 rounded bg-amber-500 text-slate-950 font-bold disabled:opacity-40">
                {ar ? 'إرسال للاعتماد' : 'Send for Approval'}
              </button>
            </div>
          </form>
        </ModalShell>
      )}

      {/* --- Close preview popup --- */}
      {closePreview && (
        <ModalShell title={`${ar ? 'معاينة إقفال الفترة' : 'Period close preview'} — ${closePreview.period.period_name}`} onClose={() => setClosePreview(null)} wide>
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div><span className="text-slate-500">{ar ? 'الفترة: ' : 'Period: '}</span><strong>{closePreview.period.start_date} → {closePreview.period.end_date}</strong></div>
            <div><span className="text-slate-500">{ar ? 'صافي دخل الفترة: ' : 'Period net income: '}</span><strong className={closePreview.netIncome >= 0 ? 'text-emerald-600' : 'text-rose-600'}>{fmtMoney(closePreview.netIncome, cur)}</strong></div>
            <div><span className="text-slate-500">{ar ? 'ميزان المراجعة: ' : 'Trial balance: '}</span><strong className={closePreview.trialBalanceBalanced ? 'text-emerald-600' : 'text-rose-600'}>{closePreview.trialBalanceBalanced ? (ar ? 'متوازن ✓' : 'Balanced ✓') : (ar ? 'غير متوازن!' : 'Unbalanced!')}</strong></div>
            <div><span className="text-slate-500">{ar ? 'قيود مسودة في الفترة: ' : 'Draft journals in period: '}</span><strong>{closePreview.draftJournalsInPeriod}</strong></div>
            <div><span className="text-slate-500">{ar ? 'طلبات اعتماد معلقة: ' : 'Pending approvals: '}</span><strong>{closePreview.pendingApprovals}</strong></div>
            <div><span className="text-slate-500">{ar ? 'الأرباح المحتجزة: ' : 'Retained earnings: '}</span><strong>{closePreview.retainedEarningsAccount ? `${closePreview.retainedEarningsAccount.code} — ${closePreview.retainedEarningsAccount.name_ar}` : '—'}</strong></div>
          </div>
          {closePreview.closingLines.length > 0 && (
            <div>
              <h4 className="font-bold text-xs mb-1">{ar ? 'قيد الإقفال (الإيرادات والمصروفات ← الأرباح المحتجزة)' : 'Closing journal (revenue & expenses → retained earnings)'}</h4>
              <table className="w-full text-xs">
                <thead className="bg-slate-50 dark:bg-slate-800/70">
                  <tr>
                    <th className="p-2 text-start">{ar ? 'الحساب' : 'Account'}</th>
                    <th className="p-2 text-end">{ar ? 'مدين' : 'Debit'}</th>
                    <th className="p-2 text-end">{ar ? 'دائن' : 'Credit'}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {closePreview.closingLines.map((l) => (
                    <tr key={l.accountId}>
                      <td className="p-2 font-semibold">{l.code} — {l.name_ar}</td>
                      <td className="p-2 text-end font-mono">{l.debit > 0 ? fmtMoney(l.debit, '') : '—'}</td>
                      <td className="p-2 text-end font-mono">{l.credit > 0 ? fmtMoney(l.credit, '') : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {closePreview.closingLines.length === 0 && (
            <p className="text-xs text-slate-500">{ar ? 'لا توجد حركة إيرادات/مصروفات في هذه الفترة — الإقفال يقفل الفترة فقط دون قيد.' : 'No revenue/expense movement in this period — closing only locks the period, no journal.'}</p>
          )}
          {closePreview.draftJournalsInPeriod > 0 && (
            <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 text-xs font-semibold">
              {ar ? `لا يمكن الإقفال — توجد ${closePreview.draftJournalsInPeriod} قيود مسودة في هذه الفترة. اعتمدها أو ارفضها من مركز الاعتماد أولاً.` : `Cannot close — ${closePreview.draftJournalsInPeriod} draft journals exist in this period. Approve or reject them in the Approvals Center first.`}
            </div>
          )}
          {!closePreview.trialBalanceBalanced && (
            <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950 text-rose-700 dark:text-rose-300 text-xs font-semibold">
              {ar ? 'لا يمكن الإقفال — ميزان المراجعة غير متوازن.' : 'Cannot close — the trial balance is unbalanced.'}
            </div>
          )}
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={() => setClosePreview(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
            <button
              disabled={closePreview.draftJournalsInPeriod > 0 || !closePreview.trialBalanceBalanced}
              onClick={confirmClosePeriod}
              className="px-4 py-2 rounded bg-rose-600 text-white font-bold disabled:opacity-40"
            >
              {ar ? 'تأكيد الإقفال' : 'Confirm Close'}
            </button>
          </div>
        </ModalShell>
      )}

      {/* --- Commission settle popup --- */}
      {settleModal && (
        <ModalShell title={ar ? 'تسوية عمولات مستحقة (2110)' : 'Settle commission payable (2110)'} onClose={() => setSettleModal(null)}>
          <form onSubmit={submitSettle} className="space-y-3">
            <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50 flex justify-between font-extrabold">
              <span>{ar ? 'المستحق حاليًا' : 'Currently payable'}</span>
              <span>{fmtMoney(commissionPayable, cur)}</span>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'مبلغ التسوية *' : 'Settlement amount *'}</label>
              <input type="number" step="0.01" min="0.01" max={commissionPayable} value={settleModal.amount} onChange={(e) => setSettleModal({ ...settleModal, amount: e.target.value })} className={inputCls} required />
            </div>
            <div>
              <label className={labelCls}>{ar ? 'الحاوية (بالعملة الأساسية) *' : 'Container (base currency) *'}</label>
              <select value={settleModal.containerId} onChange={(e) => setSettleModal({ ...settleModal, containerId: e.target.value })} className={inputCls} required>
                <option value="">{ar ? '— اختر الحاوية —' : '— Choose container —'}</option>
                {containers.filter((c) => c.currency === cur && c.is_active === 1).map((c) => <option key={c.id} value={c.id}>{c.name_ar} ({c.currency}) — {fmtMoney(c.balance, '')}</option>)}
              </select>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'المرجع (رقم كشف القناة / التحويل) *' : 'Reference (channel statement / transfer #) *'}</label>
              <input value={settleModal.reference} onChange={(e) => setSettleModal({ ...settleModal, reference: e.target.value })} className={inputCls} required />
            </div>
            <div>
              <label className={labelCls}>{ar ? 'ملاحظات' : 'Notes'}</label>
              <input value={settleModal.notes} onChange={(e) => setSettleModal({ ...settleModal, notes: e.target.value })} className={inputCls} />
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setSettleModal(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button className="px-4 py-2 rounded bg-amber-500 text-slate-950 font-bold">{ar ? 'تسوية' : 'Settle'}</button>
            </div>
          </form>
        </ModalShell>
      )}
    </div>
  );
};
