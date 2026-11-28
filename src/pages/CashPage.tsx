import React, { useEffect, useMemo, useState } from 'react';
import { Wallet, ArrowLeftRight, Scale, X, Plus, Eye, Download, Printer, Landmark, Banknote, CreditCard, Pencil, FolderTree, Smartphone } from 'lucide-react';
import type { HotelProperty, Lang } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';
import { downloadCsv } from '../lib/csv';

// ===== Cash & Banks — hierarchy tree =====
// A wallet is NOT a box_type: box_type stays ('CASH','BANK',
// 'POS_SETTLEMENT'). A wallet is a cash_boxes row with box_type='BANK'
// and provider set; kind = provider ? 'WALLET' : box_type (computed by
// the server, mirrored here for rows the server has not enriched).
// Totals come from the server and never double-count: grand_total sums
// every active box exactly once; a shared wallet counts only under its
// default department in department totals (it is still LISTED under
// every linked department, flagged مشترك).

type CashBox = {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  box_type: 'CASH' | 'BANK' | 'POS_SETTLEMENT';
  kind?: string;
  currency: string;
  account_id: number;
  account_code: string;
  account_name_ar: string;
  opening_balance: number;
  current_balance: number;
  pending_amount: number;
  is_active: number;
  parent_box_id: number | null;
  department: string;
  provider: string;
  account_ref: string;
  is_shared: number;
  departments?: Array<{ department: string; is_default: number }>;
};

type CashTotals = {
  grand_total: number;
  total_cash: number;
  total_banks: number;
  total_wallets: number;
  total_pos: number;
  total_pending: number;
  group_totals: Array<{ parent_box_id: number; parent_code: string; parent_name_ar: string; kind: string; total: number; box_ids: number[] }>;
  department_totals: Array<{ department: string; total: number; shared_total: number; box_ids: number[]; counted_box_ids: number[]; shared_box_ids: number[] }>;
  unassigned_total: number;
  unassigned_box_ids: number[];
};

type CashTx = {
  id: number;
  cash_box_id: number;
  cash_box_name_ar: string;
  tx_type: string;
  amount: number;
  signed_amount: number;
  balance_after: number;
  payment_method: string;
  reference_type: string;
  reference_id: string;
  description: string;
  journal_entry_id: number | null;
  user_name: string;
  created_at: string;
};

type Reconciliation = {
  id: number;
  cash_box_id: number;
  cash_box_name_ar: string;
  reconcile_date: string;
  reconcile_type: string;
  system_balance: number;
  actual_balance: number;
  variance: number;
  statement_ref: string;
  notes: string;
  status: string;
  performed_by_name: string;
  created_at: string;
};

type CoaAccount = { id: number; code: string; name_ar: string; account_type: string; is_postable: number; is_active: number };

const DEPARTMENTS = ['FRONT_DESK', 'FB', 'LAUNDRY', 'ROOMS', 'TOURS', 'ADMIN'] as const;
const DEPT_AR: Record<string, string> = {
  FRONT_DESK: 'الاستقبال', FB: 'البوفيه والمطعم', LAUNDRY: 'اللاندري', ROOMS: 'الغرف', TOURS: 'الرحلات', ADMIN: 'الإدارة'
};
const PROVIDERS = ['', 'INSTAPAY', 'VODAFONE_CASH', 'ORANGE_CASH', 'BANK'] as const;
const PROVIDER_AR: Record<string, string> = {
  INSTAPAY: 'إنستا باي', VODAFONE_CASH: 'فودافون كاش', ORANGE_CASH: 'أورنج كاش', BANK: 'بنك'
};

const inputCls = 'w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800';
const labelCls = 'block font-bold mb-1 text-slate-600 dark:text-slate-300';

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

type BoxForm = {
  id: number | null;
  code: string;
  nameAr: string;
  nameEn: string;
  kind: 'CASH' | 'BANK' | 'WALLET' | 'POS_SETTLEMENT';
  parentBoxId: string;
  department: string;
  departments: string[];
  provider: string;
  accountRef: string;
  currency: string;
  openingBalance: string;
  accountId: string;
  isActive: boolean;
};

const emptyForm = (currency: string): BoxForm => ({
  id: null, code: '', nameAr: '', nameEn: '', kind: 'CASH', parentBoxId: '', department: '',
  departments: [], provider: '', accountRef: '', currency, openingBalance: '0', accountId: 'auto', isActive: true
});

export const CashPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({
  lang,
  property,
  refreshSignal
}) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const [boxes, setBoxes] = useState<CashBox[]>([]);
  const [totals, setTotals] = useState<CashTotals | null>(null);
  const [txs, setTxs] = useState<CashTx[]>([]);
  const [recs, setRecs] = useState<Reconciliation[]>([]);
  const [accounts, setAccounts] = useState<CoaAccount[]>([]);
  const [msg, setMsg] = useState('');
  const [msgKind, setMsgKind] = useState<'ok' | 'err'>('ok');

  const [txBoxFilter, setTxBoxFilter] = useState('');
  const [txTypeFilter, setTxTypeFilter] = useState('');

  // Popups
  const [boxDetail, setBoxDetail] = useState<CashBox | null>(null);
  const [transferModal, setTransferModal] = useState<{ fromBox: string; toBox: string; amount: string; notes: string } | null>(null);
  const [recModal, setRecModal] = useState<{ boxId: string; type: string; actual: string; ref: string; notes: string } | null>(null);
  const [recDetail, setRecDetail] = useState<Reconciliation | null>(null);
  const [boxForm, setBoxForm] = useState<BoxForm | null>(null);

  const flash = (text: string, kind: 'ok' | 'err' = 'ok') => {
    setMsg(text);
    setMsgKind(kind);
  };

  const load = async () => {
    const res = await apiFetch<{ boxes: CashBox[]; transactions: CashTx[]; reconciliations: Reconciliation[]; totals?: CashTotals }>('/api/cash/boxes');
    setBoxes(res.boxes);
    setTxs(res.transactions);
    setRecs(res.reconciliations);
    if (res.totals) setTotals(res.totals);
    try {
      const coa = await apiFetch<{ accounts: CoaAccount[] }>('/api/accounting/coa');
      setAccounts((coa.accounts || []).filter((a) => a.account_type === 'ASSET' && a.is_postable === 1 && a.is_active === 1));
    } catch { /* COA list is optional — auto-create still works */ }
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const kindOf = (b: CashBox) => b.kind || (b.provider ? 'WALLET' : b.box_type);
  const kindLabel = (b: CashBox) => {
    const k = kindOf(b);
    if (k === 'WALLET') return ar ? `محفظة${b.provider ? ` (${PROVIDER_AR[b.provider] || b.provider})` : ''}` : 'Wallet';
    if (k === 'CASH') return ar ? 'خزينة نقدية' : 'Cash box';
    if (k === 'BANK') return ar ? 'حساب بنكي' : 'Bank account';
    return ar ? 'تسوية بطاقات' : 'Card settlement';
  };
  const boxLabel = (b: CashBox) => `${ar ? b.name_ar : b.name_en} (${b.code})`;
  const parentOf = (b: CashBox) => boxes.find((x) => x.id === b.parent_box_id);
  const childrenOf = (id: number) => boxes.filter((b) => b.parent_box_id === id);
  const roots = useMemo(() => boxes.filter((b) => b.parent_box_id === null || b.parent_box_id === undefined), [boxes]);
  const rootsByKind = (kind: string) => roots.filter((b) => kindOf(b) === kind);
  const sum = (list: CashBox[]) => list.reduce((s, b) => s + b.current_balance, 0);
  const activeBoxes = useMemo(() => boxes.filter((b) => b.is_active), [boxes]);
  const grandTotal = totals?.grand_total ?? sum(activeBoxes);
  const totalPending = useMemo(() => boxes.reduce((s, b) => s + b.pending_amount, 0), [boxes]);
  const lastTx = (boxId: number) => txs.find((t) => t.cash_box_id === boxId);

  const filteredTxs = useMemo(
    () => txs.filter((t) => (!txBoxFilter || t.cash_box_id === Number(txBoxFilter)) && (!txTypeFilter || t.tx_type === txTypeFilter)),
    [txs, txBoxFilter, txTypeFilter]
  );
  const txTypes = useMemo(() => [...new Set(txs.map((t) => t.tx_type))].sort(), [txs]);
  const boxTxs = (boxId: number) => txs.filter((t) => t.cash_box_id === boxId).slice(0, 20);

  // Grouped <select> options: root — its children, wallets separate.
  const boxOptionGroups = () => {
    const groups: Array<{ label: string; boxes: CashBox[] }> = [];
    for (const root of roots) {
      const kids = childrenOf(root.id);
      groups.push({
        label: kids.length > 0 ? `${boxLabel(root)} — ${kids.map((k) => (ar ? k.name_ar : k.name_en)).join('، ')}` : boxLabel(root),
        boxes: [root, ...kids]
      });
    }
    return groups;
  };

  const doTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!transferModal) return;
    const amt = Number(transferModal.amount);
    const from = boxes.find((b) => b.id === Number(transferModal.fromBox));
    if (!from || amt <= 0) return;
    if (amt > from.current_balance) {
      flash(ar ? `المبلغ أكبر من رصيد ${from.name_ar} (${fmtMoney(from.current_balance, cur)})` : 'Amount exceeds source balance', 'err');
      return;
    }
    try {
      const out = await apiFetch<{ fromBalance: number; toBalance: number; journalEntryId: number }>('/api/cash/transfer', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({ fromBoxId: Number(transferModal.fromBox), toBoxId: Number(transferModal.toBox), amount: amt, notes: transferModal.notes })
      });
      flash(ar ? `تم التحويل وترحيل القيد رقم ${out.journalEntryId} بنجاح` : `Transfer posted (journal ${out.journalEntryId})`);
      setTransferModal(null);
      load();
    } catch (err) {
      flash((err as Error).message, 'err');
    }
  };

  const recBox = recModal ? boxes.find((b) => b.id === Number(recModal.boxId)) : undefined;
  const recVariance = recModal && recBox ? Math.round((Number(recModal.actual || 0) - recBox.current_balance) * 100) / 100 : 0;

  const doReconcile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!recModal) return;
    try {
      const out = await apiFetch<{ id: number; systemBalance: number; actualBalance: number; variance: number }>('/api/cash/reconcile', {
        method: 'POST',
        body: JSON.stringify({
          cashBoxId: Number(recModal.boxId),
          reconcileType: recModal.type,
          actualBalance: Number(recModal.actual),
          statementRef: recModal.ref,
          notes: recModal.notes
        })
      });
      flash(
        out.variance === 0
          ? (ar ? 'تم تسجيل المطابقة — الرصيد مطابق تمامًا ✓' : 'Reconciliation saved — balances match ✓')
          : (ar ? `تم تسجيل المطابقة — فرق ${fmtMoney(out.variance, cur)} (${out.variance > 0 ? 'زيادة' : 'عجز'})` : `Reconciliation saved — variance ${fmtMoney(out.variance, cur)}`),
        out.variance === 0 ? 'ok' : 'err'
      );
      setRecModal(null);
      load();
    } catch (err) {
      flash((err as Error).message, 'err');
    }
  };

  const openCreateForm = () => setBoxForm(emptyForm(cur));
  const openEditForm = (b: CashBox) => setBoxForm({
    id: b.id,
    code: b.code,
    nameAr: b.name_ar,
    nameEn: b.name_en,
    kind: (kindOf(b) === 'WALLET' ? 'WALLET' : b.box_type) as BoxForm['kind'],
    parentBoxId: b.parent_box_id ? String(b.parent_box_id) : '',
    department: b.department || '',
    departments: (b.departments || []).map((d) => d.department),
    provider: b.provider || '',
    accountRef: b.account_ref || '',
    currency: b.currency,
    openingBalance: String(b.opening_balance),
    accountId: String(b.account_id),
    isActive: b.is_active === 1
  });

  const submitBoxForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!boxForm) return;
    const isWallet = boxForm.kind === 'WALLET';
    if (isWallet && !boxForm.provider) {
      flash(ar ? 'المحفظة تتطلب تحديد مزود الخدمة (إنستا باي / فودافون كاش / أورنج كاش)' : 'A wallet requires a provider', 'err');
      return;
    }
    if (boxForm.parentBoxId && !boxForm.department && boxForm.departments.length === 0) {
      flash(ar ? 'الخزينة الفرعية تتطلب تحديد القسم التابعة له' : 'A sub-box requires a department', 'err');
      return;
    }
    const departments = boxForm.departments.length > 0 ? boxForm.departments : boxForm.department ? [boxForm.department] : [];
    try {
      if (boxForm.id === null) {
        const out = await apiFetch<{ box: CashBox }>('/api/cash/boxes', {
          method: 'POST',
          idempotent: true,
          body: JSON.stringify({
            code: boxForm.code,
            nameAr: boxForm.nameAr,
            nameEn: boxForm.nameEn,
            kind: boxForm.kind,
            boxType: isWallet ? 'BANK' : boxForm.kind,
            parentBoxId: boxForm.parentBoxId ? Number(boxForm.parentBoxId) : null,
            department: boxForm.department || departments[0] || '',
            departments,
            provider: boxForm.provider,
            accountRef: boxForm.accountRef,
            currency: boxForm.currency,
            openingBalance: Number(boxForm.openingBalance || 0),
            accountId: boxForm.accountId === 'auto' ? null : Number(boxForm.accountId),
            isShared: departments.length > 1
          })
        });
        flash(ar ? `تم إنشاء ${out.box.name_ar} (${out.box.code}) بنجاح` : `Created ${out.box.code}`);
      } else {
        const out = await apiFetch<{ box: CashBox }>(`/api/cash/boxes/${boxForm.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            nameAr: boxForm.nameAr,
            nameEn: boxForm.nameEn,
            kind: boxForm.kind,
            parentBoxId: boxForm.parentBoxId ? Number(boxForm.parentBoxId) : null,
            department: boxForm.department || departments[0] || '',
            departments,
            provider: boxForm.provider,
            accountRef: boxForm.accountRef,
            currency: boxForm.currency,
            isShared: departments.length > 1,
            isActive: boxForm.isActive
          })
        });
        flash(ar ? `تم تعديل ${out.box.name_ar} بنجاح` : `Updated ${out.box.code}`);
      }
      setBoxForm(null);
      load();
    } catch (err) {
      flash((err as Error).message, 'err');
    }
  };

  const exportTxsCsv = () => {
    downloadCsv('cash-transactions.csv', ['Date', 'Box', 'Type', 'Description', 'Amount', 'Balance After'],
      filteredTxs.map((t) => [t.created_at, t.cash_box_name_ar, t.tx_type, t.description, t.signed_amount, t.balance_after]));
  };

  const exportRecsCsv = () => {
    downloadCsv('reconciliations.csv', ['Date', 'Box', 'Type', 'System Balance', 'Actual Balance', 'Variance', 'Reference', 'Performed By'],
      recs.map((r) => [r.reconcile_date, r.cash_box_name_ar, r.reconcile_type, r.system_balance, r.actual_balance, r.variance, r.statement_ref, r.performed_by_name]));
  };

  const toggleDept = (dept: string) => {
    if (!boxForm) return;
    const has = boxForm.departments.includes(dept);
    const departments = has ? boxForm.departments.filter((d) => d !== dept) : [...boxForm.departments, dept];
    setBoxForm({ ...boxForm, departments, department: departments[0] || boxForm.department });
  };

  const boxRow = (cb: CashBox, depth: number) => {
    const lt = lastTx(cb.id);
    const parent = parentOf(cb);
    return (
      <div key={cb.id} className={`${depth > 0 ? 'ms-6 border-s-2 border-amber-400' : ''}`}>
        <div className={`bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 text-xs space-y-1 ${cb.is_active === 0 ? 'opacity-55' : ''}`}>
          <div className="flex justify-between items-center gap-2 flex-wrap">
            <span className="font-mono text-[11px] text-slate-500">
              {depth > 0 ? '└ ' : ''}{cb.code} • {kindLabel(cb)}
              {parent ? ` • ${ar ? 'تابعة لـ' : 'child of'} ${parent.name_ar}` : ''}
              {cb.is_shared === 1 ? ` • ${ar ? 'مشترك — يُحسب مرة واحدة في الإجمالي' : 'shared — counted once in totals'}` : ''}
              {cb.is_active === 0 ? ` • ${ar ? 'موقوفة' : 'inactive'}` : ''}
            </span>
            <span className="flex gap-1">
              <button onClick={() => setBoxDetail(cb)} className="p-1.5 rounded-lg border hover:bg-slate-100 dark:hover:bg-slate-800" title={ar ? 'التفاصيل' : 'Details'}><Eye className="w-3.5 h-3.5" /></button>
              <button onClick={() => openEditForm(cb)} className="p-1.5 rounded-lg border hover:bg-slate-100 dark:hover:bg-slate-800" title={ar ? 'تعديل' : 'Edit'}><Pencil className="w-3.5 h-3.5" /></button>
              <button
                onClick={() => setTransferModal({ fromBox: String(cb.id), toBox: boxes.find((b) => b.id !== cb.id) ? String(boxes.find((b) => b.id !== cb.id)!.id) : '', amount: '', notes: '' })}
                className="p-1.5 rounded-lg border hover:bg-slate-100 dark:hover:bg-slate-800" title={ar ? 'تحويل' : 'Transfer'}
              >
                <ArrowLeftRight className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={() => setRecModal({ boxId: String(cb.id), type: cb.box_type === 'BANK' ? 'BANK_STATEMENT' : 'CASH_COUNT', actual: '', ref: '', notes: '' })}
                className="p-1.5 rounded-lg border hover:bg-slate-100 dark:hover:bg-slate-800" title={ar ? 'جرد / مطابقة' : 'Reconcile'}
              >
                <Scale className="w-3.5 h-3.5" />
              </button>
            </span>
          </div>
          <div className="flex justify-between items-center gap-2 flex-wrap">
            <span className="font-bold text-sm">{ar ? cb.name_ar : cb.name_en}</span>
            <span className="text-base font-extrabold text-emerald-600">{fmtMoney(cb.current_balance, cb.currency)}</span>
          </div>
          <div className="text-[11px] text-slate-500 flex flex-wrap gap-x-3 gap-y-0.5">
            <span>{ar ? 'القسم: ' : 'Dept: '}{(cb.departments && cb.departments.length > 0 ? cb.departments.map((d) => `${DEPT_AR[d.department] || d.department}${d.is_default === 1 ? ' ★' : ''}`).join('، ') : (DEPT_AR[cb.department] || cb.department || '—'))}</span>
            {cb.provider && <span>{ar ? 'المزود: ' : 'Provider: '}{PROVIDER_AR[cb.provider] || cb.provider}</span>}
            {cb.account_ref && <span>{ar ? 'رقم الحساب: ' : 'Account no: '}{cb.account_ref}</span>}
            <span>{ar ? 'الحساب المحاسبي: ' : 'GL: '}{cb.account_code} — {cb.account_name_ar}</span>
          </div>
          <div className="text-[11px] text-amber-600">
            {ar ? 'مبالغ معلقة غير معتمدة:' : 'Pending (Excluded):'} {fmtMoney(cb.pending_amount, cur)}
          </div>
          {lt && (
            <div className="text-[11px] text-slate-500 border-t border-slate-100 dark:border-slate-800 pt-1">
              {ar ? 'آخر حركة: ' : 'Last tx: '}{lt.tx_type} — {lt.description} • {fmtMoney(lt.signed_amount, cur)} • {lt.created_at}
            </div>
          )}
        </div>
        {childrenOf(cb.id).map((child) => boxRow(child, depth + 1))}
      </div>
    );
  };

  const treeSection = (title: string, icon: React.ReactNode, kind: string) => {
    const list = rootsByKind(kind);
    if (list.length === 0) return null;
    return (
      <div>
        <h3 className="font-extrabold text-sm mb-2 flex items-center gap-1.5">{icon} {title}</h3>
        <div className="space-y-2">{list.map((r) => boxRow(r, 0))}</div>
      </div>
    );
  };

  const groupTotal = (parentId: number) => totals?.group_totals.find((g) => g.parent_box_id === parentId)?.total;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Wallet className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{ar ? 'الخزائن والبنوك والمحافظ والمطابقة' : 'Cash Boxes, Banks, Wallets & Reconciliation'}</h2>
        </div>
        <div className="flex gap-2 text-xs">
          <button
            onClick={openCreateForm}
            className="px-3 py-1.5 rounded bg-amber-500 text-slate-950 font-bold flex items-center gap-1"
          >
            <Plus className="w-3.5 h-3.5" /> {ar ? 'إضافة خزينة / محفظة' : 'Add Box / Wallet'}
          </button>
          <button
            onClick={() => setTransferModal({ fromBox: boxes[0] ? String(boxes[0].id) : '', toBox: boxes[1] ? String(boxes[1].id) : '', amount: '', notes: '' })}
            className="px-3 py-1.5 rounded bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold flex items-center gap-1"
          >
            <ArrowLeftRight className="w-3.5 h-3.5" /> {ar ? 'تحويل بين الخزائن' : 'Transfer'}
          </button>
          <button
            onClick={() => setRecModal({ boxId: boxes[0] ? String(boxes[0].id) : '', type: 'CASH_COUNT', actual: '', ref: '', notes: '' })}
            className="px-3 py-1.5 rounded bg-emerald-600 text-white font-bold flex items-center gap-1"
          >
            <Scale className="w-3.5 h-3.5" /> {ar ? 'جرد / مطابقة' : 'Count / Reconcile'}
          </button>
        </div>
      </div>

      {msg && (
        <div className={`p-2.5 rounded-lg text-xs font-semibold ${msgKind === 'ok' ? 'bg-emerald-50 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200' : 'bg-rose-50 text-rose-900 dark:bg-rose-950 dark:text-rose-200'}`}>{msg}</div>
      )}

      {/* Summary strip — grand total across ALL boxes/wallets/banks */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
        <div className="bg-white dark:bg-slate-900 rounded-xl border p-3.5">
          <div className="flex items-center gap-1.5 text-slate-500 font-bold"><Banknote className="w-4 h-4 text-emerald-500" /> {ar ? 'إجمالي النقدية' : 'Total Cash'}</div>
          <div className="text-lg font-extrabold mt-1">{fmtMoney(totals?.total_cash ?? sum(rootsByKind('CASH')), cur)}</div>
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border p-3.5">
          <div className="flex items-center gap-1.5 text-slate-500 font-bold"><Landmark className="w-4 h-4 text-sky-500" /> {ar ? 'إجمالي البنوك' : 'Total Banks'}</div>
          <div className="text-lg font-extrabold mt-1">{fmtMoney(totals?.total_banks ?? 0, cur)}</div>
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border p-3.5">
          <div className="flex items-center gap-1.5 text-slate-500 font-bold"><Smartphone className="w-4 h-4 text-violet-500" /> {ar ? 'إجمالي المحافظ' : 'Total Wallets'}</div>
          <div className="text-lg font-extrabold mt-1">{fmtMoney(totals?.total_wallets ?? 0, cur)}</div>
          <div className="text-[11px] text-slate-500 mt-0.5">{ar ? 'تسوية البطاقات: ' : 'Card clearing: '}{fmtMoney(totals?.total_pos ?? 0, cur)}</div>
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border p-3.5">
          <div className="flex items-center gap-1.5 text-slate-500 font-bold"><Wallet className="w-4 h-4 text-amber-500" /> {ar ? 'الإجمالي العام (معتمد)' : 'Grand Total (approved)'}</div>
          <div className="text-lg font-extrabold mt-1">{fmtMoney(grandTotal, cur)}</div>
          <div className="text-[11px] text-amber-600 mt-0.5">{ar ? 'معلق غير معتمد:' : 'Pending:'} {fmtMoney(totalPending, cur)}</div>
        </div>
      </div>

      {/* Per-main-box group totals */}
      <div className="bg-white dark:bg-slate-900 rounded-xl border p-3.5 text-xs">
        <div className="font-extrabold mb-2 flex items-center gap-1.5"><FolderTree className="w-4 h-4 text-amber-500" /> {ar ? 'إجمالي كل خزينة رئيسية مع فروعها' : 'Group total per main box (with its sub-boxes)'}</div>
        <div className="flex flex-wrap gap-2">
          {(totals?.group_totals || roots.map((r) => ({ parent_box_id: r.id, parent_code: r.code, parent_name_ar: r.name_ar, kind: kindOf(r), total: sum([r, ...childrenOf(r.id)]), box_ids: [] })) ).map((g) => (
            <span key={g.parent_box_id} className="px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 font-bold">
              {g.parent_name_ar} ({g.parent_code}): {fmtMoney(g.total, cur)}
            </span>
          ))}
        </div>
        <p className="text-[11px] text-slate-500 mt-2">{ar ? 'إجمالي المجموعة = رصيد الخزينة الرئيسية + كل خزائنها الفرعية، وكل صندوق يُحسب مرة واحدة فقط.' : 'Group total = main box balance + all its sub-boxes, each counted once.'}</p>
      </div>

      {/* Per-department totals — shared wallets counted once */}
      <div className="bg-white dark:bg-slate-900 rounded-xl border p-3.5 text-xs">
        <div className="font-extrabold mb-2">{ar ? 'الإجمالي حسب القسم' : 'Totals by department'}</div>
        <div className="flex flex-wrap gap-2">
          {(totals?.department_totals || []).map((d) => (
            <span key={d.department} className="px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 font-bold">
              {DEPT_AR[d.department] || d.department}: {fmtMoney(d.total, cur)}
              {d.shared_box_ids.length > 0 && <span className="text-violet-600"> • {ar ? 'يشمل محفظة مشتركة' : 'incl. shared wallet'}</span>}
            </span>
          ))}
          {totals && totals.unassigned_total > 0 && (
            <span className="px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 font-bold">{ar ? 'بدون قسم: ' : 'Unassigned: '}{fmtMoney(totals.unassigned_total, cur)}</span>
          )}
        </div>
        <p className="text-[11px] text-slate-500 mt-2">
          {ar
            ? 'المحفظة المشتركة تظهر تحت كل قسم مرتبط بها، لكنها تُحسب مرة واحدة فقط في الإجمالي (تحت قسمها الافتراضي ★) — ومجموع إجماليات الأقسام يساوي الإجمالي العام.'
            : 'A shared wallet is listed under every linked department but counted only once in totals (under its default department ★) — department totals sum to the grand total.'}
        </p>
      </div>

      {/* Tree view */}
      {treeSection(ar ? 'الخزائن النقدية الرئيسية' : 'Main Cash Boxes', <Banknote className="w-4 h-4 text-emerald-500" />, 'CASH')}
      {treeSection(ar ? 'الحسابات البنكية' : 'Bank Accounts', <Landmark className="w-4 h-4 text-sky-500" />, 'BANK')}
      {treeSection(ar ? 'المحافظ الإلكترونية' : 'E-Wallets', <Smartphone className="w-4 h-4 text-violet-500" />, 'WALLET')}
      {treeSection(ar ? 'حسابات التسوية' : 'Settlement Accounts', <CreditCard className="w-4 h-4 text-violet-500" />, 'POS_SETTLEMENT')}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Transactions */}
        <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
          <div className="p-3 border-b flex flex-wrap items-center gap-2">
            <span className="font-bold text-xs">{ar ? 'حركات الخزائن والبنوك المعتمدة' : 'Approved Cash Transactions'}</span>
            <select value={txBoxFilter} onChange={(e) => setTxBoxFilter(e.target.value)} className="px-2 py-1 rounded border bg-white dark:bg-slate-800 text-xs">
              <option value="">{ar ? 'كل الخزائن' : 'All boxes'}</option>
              {boxes.map((b) => <option key={b.id} value={b.id}>{b.name_ar}</option>)}
            </select>
            <select value={txTypeFilter} onChange={(e) => setTxTypeFilter(e.target.value)} className="px-2 py-1 rounded border bg-white dark:bg-slate-800 text-xs">
              <option value="">{ar ? 'كل الأنواع' : 'All types'}</option>
              {txTypes.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
            <button onClick={exportTxsCsv} className="ms-auto px-2.5 py-1 rounded border text-xs font-bold flex items-center gap-1"><Download className="w-3 h-3" /> CSV</button>
          </div>
          <table className="w-full text-xs">
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {filteredTxs.slice(0, 50).map((t) => (
                <tr key={t.id}>
                  <td className="p-2 font-semibold">{t.cash_box_name_ar}</td>
                  <td className="p-2">{t.tx_type} — {t.description}<div className="text-[10px] text-slate-400">{t.created_at}{t.user_name ? ` • ${t.user_name}` : ''}</div></td>
                  <td className={`p-2 text-end font-mono font-bold ${t.signed_amount >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>{fmtMoney(t.signed_amount, cur)}</td>
                </tr>
              ))}
              {filteredTxs.length === 0 && (
                <tr><td className="p-4 text-center text-slate-500" colSpan={3}>{ar ? 'لا توجد حركات مطابقة' : 'No matching transactions'}</td></tr>
              )}
            </tbody>
          </table>
        </div>

        {/* Reconciliation history */}
        <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
          <div className="p-3 border-b flex flex-wrap items-center gap-2">
            <span className="font-bold text-xs">{ar ? 'سجل الجرد والمطابقات' : 'Reconciliation History'}</span>
            <button onClick={exportRecsCsv} className="ms-auto px-2.5 py-1 rounded border text-xs font-bold flex items-center gap-1"><Download className="w-3 h-3" /> CSV</button>
            <button onClick={() => window.print()} className="px-2.5 py-1 rounded border text-xs font-bold flex items-center gap-1"><Printer className="w-3 h-3" /> {ar ? 'طباعة' : 'Print'}</button>
          </div>
          <table className="w-full text-xs">
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {recs.map((r) => (
                <tr key={r.id} onClick={() => setRecDetail(r)} className="cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50">
                  <td className="p-2 font-semibold">{r.cash_box_name_ar} <span className="text-slate-400 font-normal">({r.reconcile_date})</span><div className="text-[10px] text-slate-400">{r.reconcile_type === 'BANK_STATEMENT' ? (ar ? 'مطابقة بنكية' : 'Bank statement') : (ar ? 'جرد نقدي' : 'Cash count')} • {r.performed_by_name || ''}</div></td>
                  <td className="p-2 text-end">
                    <div className="text-[11px] text-slate-500">{ar ? 'نظامي' : 'System'} {fmtMoney(r.system_balance, '')} / {ar ? 'فعلي' : 'Actual'} {fmtMoney(r.actual_balance, '')}</div>
                    <span className={`font-bold ${r.variance !== 0 ? 'text-rose-600' : 'text-emerald-600'}`}>
                      {ar ? 'الفرق' : 'Var'}: {fmtMoney(r.variance, cur)} {r.variance === 0 ? '✓' : r.variance > 0 ? (ar ? '(زيادة)' : '(surplus)') : (ar ? '(عجز)' : '(shortage)')}
                    </span>
                  </td>
                </tr>
              ))}
              {recs.length === 0 && (
                <tr><td className="p-4 text-center text-slate-500">{ar ? 'لا توجد مطابقات مسجلة بعد' : 'No reconciliations recorded yet'}</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* --- Box detail popup --- */}
      {boxDetail && (
        <ModalShell title={`${boxDetail.code} — ${ar ? boxDetail.name_ar : boxDetail.name_en}`} onClose={() => setBoxDetail(null)} wide>
          <div className="grid grid-cols-2 gap-2">
            <div><span className="text-slate-500">{ar ? 'النوع: ' : 'Type: '}</span><strong>{kindLabel(boxDetail)}</strong></div>
            <div><span className="text-slate-500">{ar ? 'العملة: ' : 'Currency: '}</span><strong>{boxDetail.currency}</strong></div>
            <div><span className="text-slate-500">{ar ? 'الخزينة الأب: ' : 'Parent box: '}</span><strong>{parentOf(boxDetail) ? parentOf(boxDetail)!.name_ar : (ar ? 'خزينة رئيسية' : 'Main box')}</strong></div>
            <div><span className="text-slate-500">{ar ? 'القسم: ' : 'Department: '}</span><strong>{(boxDetail.departments && boxDetail.departments.length > 0 ? boxDetail.departments.map((d) => `${DEPT_AR[d.department] || d.department}${d.is_default === 1 ? ' ★' : ''}`).join('، ') : (DEPT_AR[boxDetail.department] || boxDetail.department || '—'))}</strong></div>
            {boxDetail.provider && <div><span className="text-slate-500">{ar ? 'المزود: ' : 'Provider: '}</span><strong>{PROVIDER_AR[boxDetail.provider] || boxDetail.provider}</strong></div>}
            {boxDetail.account_ref && <div><span className="text-slate-500">{ar ? 'رقم الحساب/المحفظة: ' : 'Account no: '}</span><strong>{boxDetail.account_ref}</strong></div>}
            <div><span className="text-slate-500">{ar ? 'مشترك: ' : 'Shared: '}</span><strong>{boxDetail.is_shared === 1 ? (ar ? 'نعم — يُحسب مرة واحدة في الإجمالي' : 'Yes — counted once in totals') : (ar ? 'لا' : 'No')}</strong></div>
            <div><span className="text-slate-500">{ar ? 'الحساب المحاسبي: ' : 'GL account: '}</span><strong>{boxDetail.account_code} — {boxDetail.account_name_ar}</strong></div>
            <div><span className="text-slate-500">{ar ? 'الرصيد الافتتاحي: ' : 'Opening balance: '}</span><strong>{fmtMoney(boxDetail.opening_balance, boxDetail.currency)}</strong></div>
            <div><span className="text-slate-500">{ar ? 'الرصيد الحالي: ' : 'Current balance: '}</span><strong className="text-emerald-600">{fmtMoney(boxDetail.current_balance, boxDetail.currency)}</strong></div>
            <div><span className="text-slate-500">{ar ? 'معلق غير معتمد: ' : 'Pending: '}</span><strong className="text-amber-600">{fmtMoney(boxDetail.pending_amount, cur)}</strong></div>
            {boxDetail.parent_box_id === null && groupTotal(boxDetail.id) !== undefined && (
              <div><span className="text-slate-500">{ar ? 'إجمالي المجموعة (مع الفروع): ' : 'Group total (with children): '}</span><strong>{fmtMoney(groupTotal(boxDetail.id)!, boxDetail.currency)}</strong></div>
            )}
          </div>
          <div className="flex gap-2 flex-wrap">
            <button
              onClick={() => { setBoxDetail(null); openEditForm(boxDetail); }}
              className="px-3 py-1.5 rounded bg-amber-500 text-slate-950 font-bold flex items-center gap-1"
            >
              <Pencil className="w-3.5 h-3.5" /> {ar ? 'تعديل' : 'Edit'}
            </button>
            <button
              onClick={() => { setBoxDetail(null); setTransferModal({ fromBox: String(boxDetail.id), toBox: boxes.find((b) => b.id !== boxDetail.id) ? String(boxes.find((b) => b.id !== boxDetail.id)!.id) : '', amount: '', notes: '' }); }}
              className="px-3 py-1.5 rounded bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold flex items-center gap-1"
            >
              <ArrowLeftRight className="w-3.5 h-3.5" /> {ar ? 'تحويل من هذه الخزينة' : 'Transfer from this box'}
            </button>
            <button
              onClick={() => { setBoxDetail(null); setRecModal({ boxId: String(boxDetail.id), type: boxDetail.box_type === 'BANK' ? 'BANK_STATEMENT' : 'CASH_COUNT', actual: '', ref: '', notes: '' }); }}
              className="px-3 py-1.5 rounded bg-emerald-600 text-white font-bold flex items-center gap-1"
            >
              <Scale className="w-3.5 h-3.5" /> {ar ? 'جرد / مطابقة هذه الخزينة' : 'Count / reconcile this box'}
            </button>
          </div>
          <h4 className="font-extrabold text-sm border-t pt-3">{ar ? 'أحدث الحركات (20)' : 'Recent Transactions (20)'}</h4>
          <table className="w-full text-xs">
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {boxTxs(boxDetail.id).map((t) => (
                <tr key={t.id}>
                  <td className="p-2">{t.tx_type} — {t.description}<div className="text-[10px] text-slate-400">{t.created_at}</div></td>
                  <td className={`p-2 text-end font-mono font-bold ${t.signed_amount >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>{fmtMoney(t.signed_amount, cur)}</td>
                  <td className="p-2 text-end font-mono text-slate-500">{fmtMoney(t.balance_after, '')}</td>
                </tr>
              ))}
              {boxTxs(boxDetail.id).length === 0 && (
                <tr><td className="p-3 text-center text-slate-500">{ar ? 'لا توجد حركات بعد' : 'No transactions yet'}</td></tr>
              )}
            </tbody>
          </table>
        </ModalShell>
      )}

      {/* --- Create / edit box popup --- */}
      {boxForm && (
        <ModalShell title={boxForm.id === null ? (ar ? 'إضافة خزينة / محفظة جديدة' : 'Add Cash Box / Wallet') : `${ar ? 'تعديل' : 'Edit'} ${boxForm.code} — ${boxForm.nameAr}`} onClose={() => setBoxForm(null)} wide>
          <form onSubmit={submitBoxForm} className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>{ar ? 'الاسم بالعربية *' : 'Arabic name *'}</label>
                <input value={boxForm.nameAr} onChange={(e) => setBoxForm({ ...boxForm, nameAr: e.target.value })} className={inputCls} required />
              </div>
              <div>
                <label className={labelCls}>{ar ? 'الاسم بالإنجليزية' : 'English name'}</label>
                <input value={boxForm.nameEn} onChange={(e) => setBoxForm({ ...boxForm, nameEn: e.target.value })} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>{ar ? 'الكود *' : 'Code *'}</label>
                <input value={boxForm.code} onChange={(e) => setBoxForm({ ...boxForm, code: e.target.value.toUpperCase() })} className={inputCls} required disabled={boxForm.id !== null} placeholder="CB-..." />
              </div>
              <div>
                <label className={labelCls}>{ar ? 'النوع *' : 'Kind *'}</label>
                <select value={boxForm.kind} onChange={(e) => setBoxForm({ ...boxForm, kind: e.target.value as BoxForm['kind'], provider: e.target.value === 'WALLET' ? boxForm.provider : '' })} className={inputCls}>
                  <option value="CASH">{ar ? 'خزينة نقدية' : 'Cash box'}</option>
                  <option value="BANK">{ar ? 'حساب بنكي' : 'Bank account'}</option>
                  <option value="WALLET">{ar ? 'محفظة إلكترونية' : 'E-wallet'}</option>
                  <option value="POS_SETTLEMENT">{ar ? 'تسوية بطاقات' : 'Card settlement'}</option>
                </select>
                {boxForm.kind === 'WALLET' && <p className="text-[11px] text-slate-500 mt-1">{ar ? 'المحفظة تُحفظ كخزينة بنكية مع مزود خدمة — لا يوجد نوع WALLET منفصل في النظام.' : 'A wallet is stored as a bank box with a provider — there is no separate WALLET box type.'}</p>}
              </div>
              <div>
                <label className={labelCls}>{ar ? 'الخزينة الأب (للخزينة الفرعية)' : 'Parent box (for a sub-box)'}</label>
                <select value={boxForm.parentBoxId} onChange={(e) => setBoxForm({ ...boxForm, parentBoxId: e.target.value })} className={inputCls}>
                  <option value="">{ar ? '— بدون أب (خزينة رئيسية)' : '— No parent (main box)'}</option>
                  {roots.filter((r) => r.id !== boxForm.id).map((r) => <option key={r.id} value={r.id}>{boxLabel(r)}</option>)}
                </select>
                <p className="text-[11px] text-slate-500 mt-1">{ar ? 'الحد الأقصى مستويان: الأب يجب أن يكون خزينة رئيسية، وبنفس العملة.' : 'Max 2 levels: the parent must be a main box, same currency.'}</p>
              </div>
              <div>
                <label className={labelCls}>{ar ? 'العملة' : 'Currency'}</label>
                <input value={boxForm.currency} onChange={(e) => setBoxForm({ ...boxForm, currency: e.target.value.toUpperCase() })} className={inputCls} />
              </div>
              {boxForm.kind === 'WALLET' && (
                <div>
                  <label className={labelCls}>{ar ? 'مزود المحفظة *' : 'Wallet provider *'}</label>
                  <select value={boxForm.provider} onChange={(e) => setBoxForm({ ...boxForm, provider: e.target.value })} className={inputCls}>
                    {PROVIDERS.map((p) => <option key={p} value={p}>{p === '' ? (ar ? '— اختر المزود' : '— Select provider') : (PROVIDER_AR[p] || p)}</option>)}
                  </select>
                </div>
              )}
              <div>
                <label className={labelCls}>{ar ? 'رقم الحساب / المحفظة' : 'Account / wallet number'}</label>
                <input value={boxForm.accountRef} onChange={(e) => setBoxForm({ ...boxForm, accountRef: e.target.value })} className={inputCls} placeholder={ar ? 'مثال: 0100xxxxxxx' : 'e.g. 0100xxxxxxx'} />
              </div>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'القسم / الأقسام' : 'Department(s)'}</label>
              <div className="flex flex-wrap gap-2">
                {DEPARTMENTS.map((d) => (
                  <label key={d} className={`px-2.5 py-1.5 rounded-lg border cursor-pointer font-bold ${boxForm.departments.includes(d) ? 'bg-amber-500 text-slate-950 border-amber-500' : 'bg-white dark:bg-slate-800'}`}>
                    <input type="checkbox" checked={boxForm.departments.includes(d)} onChange={() => toggleDept(d)} className="hidden" />
                    {DEPT_AR[d]}
                  </label>
                ))}
              </div>
              <p className="text-[11px] text-slate-500 mt-1">
                {ar
                  ? 'اختر قسمًا واحدًا للخزينة العادية، أو أكثر لمحفظة مشتركة — القسم الأول المختار هو الافتراضي (★) الذي تُحسب تحته المحفظة في الإجمالي. الخزينة الفرعية تتطلب قسمًا.'
                  : 'One department for a normal box, several for a shared wallet — the first selected is the default (★) the wallet is counted under. A sub-box requires a department.'}
              </p>
            </div>
            {boxForm.id === null && (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={labelCls}>{ar ? 'الرصيد الافتتاحي' : 'Opening balance'}</label>
                  <input type="number" step="0.01" min="0" value={boxForm.openingBalance} onChange={(e) => setBoxForm({ ...boxForm, openingBalance: e.target.value })} className={inputCls} />
                  <p className="text-[11px] text-slate-500 mt-1">{ar ? 'إذا كان أكبر من صفر يُرحَّل قيد افتتاحي متوازن (مدين حساب الخزينة / دائن رأس المال).' : 'If above zero, a balanced opening journal is posted (debit box account / credit capital).'}</p>
                </div>
                <div>
                  <label className={labelCls}>{ar ? 'الحساب المحاسبي' : 'GL account'}</label>
                  <select value={boxForm.accountId} onChange={(e) => setBoxForm({ ...boxForm, accountId: e.target.value })} className={inputCls}>
                    <option value="auto">{ar ? 'تلقائي — إنشاء حساب أصول 11xx جديد' : 'Auto — create a new 11xx asset account'}</option>
                    {accounts.map((a) => <option key={a.id} value={a.id}>{a.code} — {a.name_ar}</option>)}
                  </select>
                </div>
              </div>
            )}
            {boxForm.id !== null && (
              <label className="flex items-center gap-2 font-bold cursor-pointer">
                <input type="checkbox" checked={boxForm.isActive} onChange={(e) => setBoxForm({ ...boxForm, isActive: e.target.checked })} />
                {ar ? 'الخزينة نشطة' : 'Box active'}
                <span className="text-[11px] text-slate-500 font-normal">{ar ? '(لا يمكن إيقاف خزينة لديها فروع نشطة أو رصيد غير صفر)' : '(cannot deactivate a box with active children or a non-zero balance)'}</span>
              </label>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setBoxForm(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button className="px-4 py-2 rounded bg-amber-500 text-slate-950 font-bold">{boxForm.id === null ? (ar ? 'إنشاء الخزينة' : 'Create Box') : (ar ? 'حفظ التعديلات' : 'Save Changes')}</button>
            </div>
          </form>
        </ModalShell>
      )}

      {/* --- Transfer popup --- */}
      {transferModal && (
        <ModalShell title={ar ? 'تحويل بين الخزائن والبنوك' : 'Cash / Bank Transfer'} onClose={() => setTransferModal(null)}>
          <form onSubmit={doTransfer} className="space-y-3">
            <div>
              <label className={labelCls}>{ar ? 'من' : 'From'}</label>
              <select value={transferModal.fromBox} onChange={(e) => setTransferModal({ ...transferModal, fromBox: e.target.value })} className={inputCls}>
                {boxOptionGroups().map((g) => (
                  <optgroup key={g.label} label={g.label}>
                    {g.boxes.map((b) => <option key={b.id} value={b.id}>{b.parent_box_id ? `— ${b.name_ar}` : b.name_ar} — {fmtMoney(b.current_balance, b.currency)}</option>)}
                  </optgroup>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'إلى' : 'To'}</label>
              <select value={transferModal.toBox} onChange={(e) => setTransferModal({ ...transferModal, toBox: e.target.value })} className={inputCls}>
                {boxOptionGroups().map((g) => (
                  <optgroup key={g.label} label={g.label}>
                    {g.boxes.map((b) => <option key={b.id} value={b.id}>{b.parent_box_id ? `— ${b.name_ar}` : b.name_ar} — {fmtMoney(b.current_balance, b.currency)}</option>)}
                  </optgroup>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'المبلغ' : 'Amount'}</label>
              <input type="number" step="0.01" min="0.01" value={transferModal.amount} onChange={(e) => setTransferModal({ ...transferModal, amount: e.target.value })} className={inputCls} required />
              {transferModal.fromBox && Number(transferModal.amount) > 0 && (
                <p className={`text-[11px] mt-1 font-bold ${Number(transferModal.amount) > (boxes.find((b) => b.id === Number(transferModal.fromBox))?.current_balance || 0) ? 'text-rose-600' : 'text-emerald-600'}`}>
                  {Number(transferModal.amount) > (boxes.find((b) => b.id === Number(transferModal.fromBox))?.current_balance || 0)
                    ? (ar ? 'المبلغ أكبر من الرصيد المتاح — لن يتم تنفيذ التحويل' : 'Amount exceeds available balance — transfer will be refused')
                    : (ar ? 'الرصيد بعد التحويل: ' : 'Balance after transfer: ') + fmtMoney((boxes.find((b) => b.id === Number(transferModal.fromBox))?.current_balance || 0) - Number(transferModal.amount), cur)}
                </p>
              )}
            </div>
            <div>
              <label className={labelCls}>{ar ? 'ملاحظات' : 'Notes'}</label>
              <input value={transferModal.notes} onChange={(e) => setTransferModal({ ...transferModal, notes: e.target.value })} className={inputCls} placeholder={ar ? 'ملاحظات التحويل...' : 'Notes...'} />
            </div>
            <p className="text-[11px] text-slate-500">{ar ? 'يتم ترحيل قيد يومية متوازن تلقائيًا (مدين الخزينة المستلمة / دائن الخزينة المحوِّلة) وتسجيل حركتي تحويل في سجل الخزائن. التحويل يكون بنفس العملة فقط — ويمكن التحويل من/إلى الخزائن الفرعية والمحافظ.' : 'A balanced journal entry is posted automatically. Transfers are same-currency only and work to/from sub-boxes and wallets.'}</p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setTransferModal(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button disabled={!transferModal.amount || Number(transferModal.amount) <= 0 || transferModal.fromBox === transferModal.toBox} className="px-4 py-2 rounded bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold disabled:opacity-40">{ar ? 'تنفيذ التحويل' : 'Transfer'}</button>
            </div>
          </form>
        </ModalShell>
      )}

      {/* --- Reconciliation popup --- */}
      {recModal && (
        <ModalShell title={ar ? 'جرد الخزنة والمطابقة البنكية' : 'Cash Count & Bank Reconciliation'} onClose={() => setRecModal(null)}>
          <form onSubmit={doReconcile} className="space-y-3">
            <div>
              <label className={labelCls}>{ar ? 'الخزينة / الحساب البنكي' : 'Cash box / bank account'}</label>
              <select value={recModal.boxId} onChange={(e) => setRecModal({ ...recModal, boxId: e.target.value })} className={inputCls}>
                {boxes.map((b) => <option key={b.id} value={b.id}>{b.name_ar} — {fmtMoney(b.current_balance, b.currency)}</option>)}
              </select>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'نوع المطابقة' : 'Reconciliation type'}</label>
              <select value={recModal.type} onChange={(e) => setRecModal({ ...recModal, type: e.target.value })} className={inputCls}>
                <option value="CASH_COUNT">{ar ? 'جرد نقدي (عدّ النقدية الفعلية)' : 'Cash count'}</option>
                <option value="BANK_STATEMENT">{ar ? 'مطابقة كشف بنكي' : 'Bank statement'}</option>
              </select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>{ar ? 'الرصيد النظامي' : 'System balance'}</label>
                <input value={recBox ? fmtMoney(recBox.current_balance, '') : ''} disabled className={`${inputCls} bg-slate-100 dark:bg-slate-800/60`} />
              </div>
              <div>
                <label className={labelCls}>{ar ? 'الرصيد الفعلي (المعدود / بالكشف)' : 'Actual balance (counted / per statement)'}</label>
                <input type="number" step="0.01" min="0" value={recModal.actual} onChange={(e) => setRecModal({ ...recModal, actual: e.target.value })} className={inputCls} required />
              </div>
            </div>
            {recModal.actual !== '' && recBox && (
              <div className={`p-3 rounded-lg font-extrabold flex justify-between ${recVariance === 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950' : 'bg-rose-50 text-rose-700 dark:bg-rose-950'}`}>
                <span>{ar ? 'الفرق (فعلي − نظامي)' : 'Variance (actual − system)'}</span>
                <span>{fmtMoney(recVariance, cur)} {recVariance === 0 ? '✓ ' + (ar ? 'مطابق' : 'match') : recVariance > 0 ? (ar ? '(زيادة)' : '(surplus)') : (ar ? '(عجز)' : '(shortage)')}</span>
              </div>
            )}
            <div>
              <label className={labelCls}>{ar ? 'مرجع كشف البنك / الجرد' : 'Statement / count reference'}</label>
              <input value={recModal.ref} onChange={(e) => setRecModal({ ...recModal, ref: e.target.value })} className={inputCls} />
            </div>
            <div>
              <label className={labelCls}>{ar ? 'ملاحظات' : 'Notes'}</label>
              <input value={recModal.notes} onChange={(e) => setRecModal({ ...recModal, notes: e.target.value })} className={inputCls} />
            </div>
            <p className="text-[11px] text-slate-500">{ar ? 'يتم حفظ المطابقة بسجلها (الرصيد النظامي والفعلي والفرق) في سجل المطابقات — ولا يتم تعديل رصيد الخزينة تلقائيًا؛ أي فرق يُعالج بقيد تسوية من المحاسب.' : 'The reconciliation is saved with system/actual/variance in the history — the box balance is not changed automatically; any variance is handled by an accountant adjustment entry.'}</p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setRecModal(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button className="px-4 py-2 rounded bg-emerald-600 text-white font-bold">{ar ? 'تسجيل المطابقة' : 'Record Reconciliation'}</button>
            </div>
          </form>
        </ModalShell>
      )}

      {/* --- Reconciliation detail popup --- */}
      {recDetail && (
        <ModalShell title={`${ar ? 'مطابقة' : 'Reconciliation'} #${recDetail.id} — ${recDetail.cash_box_name_ar}`} onClose={() => setRecDetail(null)}>
          <div className="grid grid-cols-2 gap-2">
            <div><span className="text-slate-500">{ar ? 'التاريخ: ' : 'Date: '}</span><strong>{recDetail.reconcile_date}</strong></div>
            <div><span className="text-slate-500">{ar ? 'النوع: ' : 'Type: '}</span><strong>{recDetail.reconcile_type === 'BANK_STATEMENT' ? (ar ? 'مطابقة بنكية' : 'Bank statement') : (ar ? 'جرد نقدي' : 'Cash count')}</strong></div>
            <div><span className="text-slate-500">{ar ? 'الرصيد النظامي: ' : 'System balance: '}</span><strong>{fmtMoney(recDetail.system_balance, cur)}</strong></div>
            <div><span className="text-slate-500">{ar ? 'الرصيد الفعلي: ' : 'Actual balance: '}</span><strong>{fmtMoney(recDetail.actual_balance, cur)}</strong></div>
            <div>
              <span className="text-slate-500">{ar ? 'الفرق: ' : 'Variance: '}</span>
              <strong className={recDetail.variance !== 0 ? 'text-rose-600' : 'text-emerald-600'}>
                {fmtMoney(recDetail.variance, cur)} {recDetail.variance === 0 ? '✓' : recDetail.variance > 0 ? (ar ? '(زيادة)' : '(surplus)') : (ar ? '(عجز)' : '(shortage)')}
              </strong>
            </div>
            <div><span className="text-slate-500">{ar ? 'الحالة: ' : 'Status: '}</span><strong>{recDetail.status}</strong></div>
            <div><span className="text-slate-500">{ar ? 'المرجع: ' : 'Reference: '}</span><strong>{recDetail.statement_ref || '—'}</strong></div>
            <div><span className="text-slate-500">{ar ? 'نفذها: ' : 'Performed by: '}</span><strong>{recDetail.performed_by_name || '—'}</strong></div>
            <div className="col-span-2"><span className="text-slate-500">{ar ? 'ملاحظات: ' : 'Notes: '}</span><strong>{recDetail.notes || '—'}</strong></div>
            <div className="col-span-2 text-[11px] text-slate-400">{ar ? 'سُجلت في: ' : 'Recorded at: '}{recDetail.created_at}</div>
          </div>
        </ModalShell>
      )}

      {/* --- Floating action (matches the user's popup-first habit) --- */}
      <div className="fixed bottom-5 end-5 z-40 flex flex-col gap-2">
        <button
          onClick={openCreateForm}
          className="w-12 h-12 rounded-full bg-amber-500 text-slate-950 shadow-lg flex items-center justify-center"
          title={ar ? 'إضافة خزينة / محفظة' : 'Add box / wallet'}
        >
          <Plus className="w-5 h-5" />
        </button>
        <button
          onClick={() => setRecModal({ boxId: boxes[0] ? String(boxes[0].id) : '', type: 'CASH_COUNT', actual: '', ref: '', notes: '' })}
          className="w-12 h-12 rounded-full bg-emerald-600 text-white shadow-lg flex items-center justify-center"
          title={ar ? 'جرد / مطابقة سريعة' : 'Quick count / reconcile'}
        >
          <Scale className="w-5 h-5" />
        </button>
        <button
          onClick={() => setTransferModal({ fromBox: boxes[0] ? String(boxes[0].id) : '', toBox: boxes[1] ? String(boxes[1].id) : '', amount: '', notes: '' })}
          className="w-12 h-12 rounded-full bg-slate-900 dark:bg-amber-500 dark:text-slate-950 text-white shadow-lg flex items-center justify-center"
          title={ar ? 'تحويل سريع' : 'Quick transfer'}
        >
          <ArrowLeftRight className="w-5 h-5" />
        </button>
      </div>
    </div>
  );
};
