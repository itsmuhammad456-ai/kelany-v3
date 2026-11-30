import React, { useEffect, useMemo, useState } from 'react';
import { Calculator, RotateCcw, Plus, Lock, X, Eye, Pencil, Trash2, Download, Printer, Search, Landmark, Scale, FileText, ChevronDown, ChevronRight, AlertTriangle } from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';
import { downloadCsv } from '../lib/csv';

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
  lines: JournalLine[];
};

type TbAccount = {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  account_type: string;
  total_debit: number;
  total_credit: number;
  net_balance: number;
  debit_balance: number;
  credit_balance: number;
};

type Tb = { accounts: TbAccount[]; totals: { total_debit: number; total_credit: number; is_balanced: boolean } };

type Statements = {
  incomeStatement: { revenues: TbAccount[]; expenses: TbAccount[]; totalRevenue: number; totalExpense: number; netIncome: number };
  balanceSheet: { assets: TbAccount[]; liabilities: TbAccount[]; equity: TbAccount[]; totalAssets: number; totalLiabilities: number; totalEquityBase: number; netIncome: number; totalLiabilitiesAndEquity: number };
  cashFlow: { cashInflows: number; cashOutflows: number; netCashFlow: number; fxUnconvertedCurrencies?: string[] };
};

type Period = { id: number; period_name: string; start_date: string; end_date: string; status: string };
type Invoice = { id: number; invoice_number: string; guest_name_ar: string; booking_number: string; issue_date: string; total_amount: number; paid_amount: number; status: string };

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
      <div className={`bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full ${wide ? 'max-w-2xl' : 'max-w-lg'} max-h-[90vh] flex flex-col shadow-2xl`}>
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

export const AccountingPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({
  lang,
  property,
  refreshSignal
}) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const [tab, setTab] = useState<'journals' | 'tb' | 'statements' | 'coa' | 'invoices'>('journals');
  const [me, setMe] = useState<UserSession | null>(null);
  const isAdmin = me?.roleCode === 'SYSTEM_ADMIN' || me?.roleCode === 'HOTEL_MANAGER';

  const [coa, setCoa] = useState<CoaAccount[]>([]);
  const [periods, setPeriods] = useState<Period[]>([]);
  const [journals, setJournals] = useState<Journal[]>([]);
  const [tb, setTb] = useState<Tb | null>(null);
  const [statements, setStatements] = useState<Statements | null>(null);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [msg, setMsg] = useState('');
  const [msgKind, setMsgKind] = useState<'ok' | 'err'>('ok');

  // Journal filters
  const [fFrom, setFFrom] = useState('');
  const [fTo, setFTo] = useState('');
  const [fAccount, setFAccount] = useState('');
  const [fSource, setFSource] = useState('');
  const [fStatus, setFStatus] = useState('');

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
    lines: Array<{ accountId: string; debit: string; credit: string; description: string }>;
  }>(null);

  const flash = (text: string, kind: 'ok' | 'err' = 'ok') => {
    setMsg(text);
    setMsgKind(kind);
  };

  const loadBase = async () => {
    const [cRes, tRes, sRes, iRes, meRes] = await Promise.all([
      apiFetch<{ accounts: CoaAccount[]; periods: Period[] }>('/api/accounting/coa'),
      apiFetch<Tb>(`/api/accounting/trial-balance${tbFrom || tbTo ? `?startDate=${tbFrom}&endDate=${tbTo}` : ''}`),
      apiFetch<Statements>(`/api/accounting/statements${stFrom || stTo ? `?startDate=${stFrom}&endDate=${stTo}` : ''}`),
      apiFetch<{ invoices: Invoice[] }>('/api/invoices'),
      apiFetch<{ user: UserSession }>('/api/auth/me').catch(() => ({ user: null as unknown as UserSession }))
    ]);
    setCoa(cRes.accounts);
    setPeriods(cRes.periods);
    setTb(tRes);
    setStatements(sRes);
    setInvoices(iRes.invoices);
    if (meRes.user) setMe(meRes.user);
  };

  const loadJournals = async () => {
    const q = new URLSearchParams();
    if (fFrom) q.set('startDate', fFrom);
    if (fTo) q.set('endDate', fTo);
    if (fAccount) q.set('accountId', fAccount);
    if (fSource) q.set('sourceModule', fSource);
    if (fStatus) q.set('status', fStatus);
    const res = await apiFetch<{ journals: Journal[] }>(`/api/accounting/journals?${q.toString()}`);
    setJournals(res.journals);
  };

  useEffect(() => {
    loadBase();
  }, [refreshSignal]);

  useEffect(() => {
    loadJournals();
  }, [refreshSignal, fFrom, fTo, fAccount, fSource, fStatus]);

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
      flash((err as Error).message, 'err');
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
      flash((err as Error).message, 'err');
      setCoaDelete(null);
    }
  };

  const closePeriod = async (id: number) => {
    await apiFetch(`/api/accounting/periods/${id}/close`, { method: 'POST', body: '{}' });
    loadBase();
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
      await apiFetch('/api/accounting/journals', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({
          entryDate: jeNew.entryDate || undefined,
          description: jeNew.description,
          referenceNumber: jeNew.referenceNumber,
          lines: jeNew.lines.map((l) => ({
            accountId: Number(l.accountId),
            debit: Number(l.debit || 0),
            credit: Number(l.credit || 0),
            description: l.description || jeNew.description
          }))
        })
      });
      flash(ar ? 'تم ترحيل القيد المتوازن بنجاح' : 'Balanced journal posted');
      setJeNew(null);
      loadJournals();
      loadBase();
    } catch (err) {
      flash((err as Error).message, 'err');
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
      flash((err as Error).message, 'err');
    }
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
          <Calculator className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{ar ? 'النظام المحاسبي العام (GL)' : 'Double-Entry Accounting & General Ledger'}</h2>
        </div>
        <div className="flex flex-wrap gap-1.5 text-xs">
          {(
            [
              ['journals', ar ? 'القيود اليومية' : 'Journals'],
              ['tb', ar ? 'ميزان المراجعة' : 'Trial Balance'],
              ['statements', ar ? 'القوائم المالية' : 'Statements'],
              ['coa', ar ? 'دليل الحسابات والفترات' : 'COA & Periods'],
              ['invoices', ar ? 'الفواتير' : 'Invoices']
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

      {msg && (
        <div className={`p-2.5 rounded-lg text-xs font-semibold ${msgKind === 'ok' ? 'bg-emerald-50 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200' : 'bg-rose-50 text-rose-900 dark:bg-rose-950 dark:text-rose-200'}`}>{msg}</div>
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
            <button onClick={() => { setFFrom(''); setFTo(''); setFAccount(''); setFSource(''); setFStatus(''); }} className="px-3 py-1.5 rounded border font-bold">{ar ? 'مسح الفلاتر' : 'Clear'}</button>
            <div className="flex gap-2 ms-auto">
              <button onClick={exportJournalsCsv} className="px-3 py-1.5 rounded border font-bold flex items-center gap-1"><Download className="w-3.5 h-3.5" /> CSV</button>
              <button onClick={() => window.print()} className="px-3 py-1.5 rounded border font-bold flex items-center gap-1"><Printer className="w-3.5 h-3.5" /> {ar ? 'طباعة' : 'Print'}</button>
              <button
                onClick={() => setJeNew({ entryDate: new Date().toISOString().slice(0, 10), description: '', referenceNumber: '', lines: [{ accountId: '', debit: '', credit: '', description: '' }, { accountId: '', debit: '', credit: '', description: '' }] })}
                className="px-3 py-1.5 rounded bg-amber-500 text-slate-950 font-bold flex items-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" /> {ar ? 'قيد يدوي جديد' : 'New Manual Journal'}
              </button>
            </div>
          </div>

          <div className="text-xs text-slate-500 font-semibold">
            {ar ? `عدد القيود المعروضة: ${journals.length}` : `Showing ${journals.length} entries`}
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
                    <div className="text-slate-600 dark:text-slate-300 mt-0.5">{je.description}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="font-bold">{fmtMoney(je.total_debit, cur)}</span>
                    <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${je.status === 'REVERSED' ? 'bg-rose-100 text-rose-700' : 'bg-emerald-100 text-emerald-700'}`}>
                      {je.status}
                    </span>
                    <Eye className="w-4 h-4 text-slate-400" />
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
            <div className="flex gap-2 ms-auto">
              <button onClick={exportTbCsv} className="px-3 py-1.5 rounded border font-bold flex items-center gap-1"><Download className="w-3.5 h-3.5" /> CSV</button>
              <button onClick={() => window.print()} className="px-3 py-1.5 rounded border font-bold flex items-center gap-1"><Printer className="w-3.5 h-3.5" /> {ar ? 'طباعة' : 'Print'}</button>
            </div>
          </div>
          <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-x-auto">
            <div className="p-3 border-b flex justify-between text-xs font-bold">
              <span>{ar ? 'ميزان المراجعة' : 'Trial Balance'}</span>
              <span className={tb.totals.is_balanced ? 'text-emerald-600' : 'text-rose-600'}>
                {tb.totals.is_balanced ? (ar ? 'متوازن ✓' : 'Balanced ✓') : (ar ? 'غير متوازن!' : 'Unbalanced!')}
              </span>
            </div>
            <table className="w-full text-xs">
              <thead className="bg-slate-50 dark:bg-slate-800/70">
                <tr>
                  <th className="p-2.5 text-start">{ar ? 'الكود' : 'Code'}</th>
                  <th className="p-2.5 text-start">{ar ? 'الحساب' : 'Account'}</th>
                  <th className="p-2.5 text-end">{ar ? 'إجمالي مدين' : 'Total Debit'}</th>
                  <th className="p-2.5 text-end">{ar ? 'إجمالي دائن' : 'Total Credit'}</th>
                  <th className="p-2.5 text-end">{ar ? 'رصيد مدين' : 'Dr Bal'}</th>
                  <th className="p-2.5 text-end">{ar ? 'رصيد دائن' : 'Cr Bal'}</th>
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
                  <td colSpan={2} className="p-2.5">{ar ? 'الإجمالي' : 'Totals'}</td>
                  <td className="p-2.5 text-end font-mono">{fmtMoney(tb.totals.total_debit, cur)}</td>
                  <td className="p-2.5 text-end font-mono">{fmtMoney(tb.totals.total_credit, cur)}</td>
                  <td colSpan={2} className="p-2.5 text-center">
                    {tb.totals.is_balanced ? (ar ? 'المدين = الدائن ✓' : 'Debit = Credit ✓') : (ar ? 'فرق!' : 'Difference!')}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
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
            <button onClick={() => window.print()} className="px-3 py-1.5 rounded border font-bold flex items-center gap-1 ms-auto"><Printer className="w-3.5 h-3.5" /> {ar ? 'طباعة' : 'Print'}</button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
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
                                <button onClick={() => setCoaDelete(a)} className="p-1 rounded hover:bg-rose-50 text-rose-600">
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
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
                          <button onClick={() => setCoaDelete(a)} className="p-1 rounded hover:bg-rose-50 text-rose-600">
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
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
                  <button onClick={() => closePeriod(p.id)} className="px-2.5 py-1 rounded bg-rose-600 text-white font-bold flex items-center gap-1">
                    <Lock className="w-3 h-3" /> {ar ? 'إقفال' : 'Close'}
                  </button>
                ) : (
                  <span className="px-2 py-0.5 rounded bg-slate-200 text-slate-700 font-bold">CLOSED</span>
                )}
              </div>
            ))}
            <p className="text-[11px] text-slate-500 pt-1">
              {ar ? 'الحسابات المميزة بشارة صفراء هي حسابات نظام يستخدمها محرك الترحيل ولا يمكن حذفها أو إيقافها.' : 'Accounts with a yellow badge are system accounts used by the posting engine and cannot be deleted or deactivated.'}
            </p>
          </div>
        </div>
      )}

      {tab === 'invoices' && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 dark:bg-slate-800">
              <tr>
                <th className="p-2.5 text-start">{ar ? 'رقم الفاتورة' : 'Invoice #'}</th>
                <th className="p-2.5 text-start">{ar ? 'النزيل / الحجز' : 'Guest / Booking'}</th>
                <th className="p-2.5 text-start">{ar ? 'التاريخ' : 'Date'}</th>
                <th className="p-2.5 text-end">{ar ? 'الإجمالي' : 'Total'}</th>
                <th className="p-2.5 text-end">{ar ? 'المدفوع' : 'Paid'}</th>
                <th className="p-2.5 text-start">{ar ? 'الحالة' : 'Status'}</th>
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
            <div className="col-span-2"><span className="text-slate-500">{ar ? 'البيان: ' : 'Description: '}</span><strong>{jeDetail.description}</strong></div>
            <div>
              <span className="text-slate-500">{ar ? 'الحالة: ' : 'Status: '}</span>
              <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${jeDetail.status === 'REVERSED' ? 'bg-rose-100 text-rose-700' : 'bg-emerald-100 text-emerald-700'}`}>{jeDetail.status}</span>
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
                  <td className="p-2 font-semibold">{l.account_code} — {l.account_name_ar}</td>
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
                <div key={i} className="grid grid-cols-12 gap-2 items-center bg-slate-50 dark:bg-slate-800/50 p-2 rounded-lg">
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
              ))}
              <button
                type="button"
                onClick={() => setJeNew({ ...jeNew, lines: [...jeNew.lines, { accountId: '', debit: '', credit: '', description: '' }] })}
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

            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setJeNew(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button disabled={!!jeValidation} className="px-4 py-2 rounded bg-amber-500 text-slate-950 font-bold disabled:opacity-40">
                {ar ? 'ترحيل القيد' : 'Post Journal'}
              </button>
            </div>
          </form>
        </ModalShell>
      )}
    </div>
  );
};
