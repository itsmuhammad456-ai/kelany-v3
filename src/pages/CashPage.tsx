import React, { useEffect, useMemo, useState } from 'react';
import { Wallet, ArrowLeftRight, Scale, X, Plus, Eye, Download, Landmark, Banknote, CreditCard, Pencil, Smartphone, Boxes, TrendingDown, Link2, Unlink } from 'lucide-react';
import type { HotelProperty, Lang } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';
import { Pagination, paginate, usePagination, useViewportPerPage } from '../components/Pagination';
import { downloadCsv } from '../lib/csv';

// ===== Cash & Banks — containers (الحاويات) =====
// A cash box is a GROUP of containers. Each container has its own
// kind (cash / InstaPay / wallet / Fawry / bank / other), currency
// and balance. A shared container (e.g. one InstaPay wallet used by
// the front-desk, buffet and tours boxes) is ONE row with ONE balance —
// it shows under every linked box but is counted EXACTLY ONCE in
// totals. Currencies are never mixed: totals are shown per currency
// (EGP total, USD total, EUR total separately) plus a base-converted
// grand total. Everything is managed through popups.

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

type ContainerBoxLink = { box_id: number; box_code: string; box_name_ar: string; is_primary: number };

// Per-box portion of a container (migration 023): the money of this
// container that physically sits in one linked box. The container
// total is the SUM of its portions — never the amount in any one box.
type ContainerPortion = { box_id: number; box_code: string; box_name_ar: string; balance: number };

type CashContainer = {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  kind: string;
  currency: string;
  account_id: number;
  account_code: string;
  account_name_ar: string;
  opening_balance: number;
  current_balance: number;
  balance: number;
  balance_base: number;
  fx_unconverted: number;
  primary_box_id: number | null;
  provider: string;
  account_ref: string;
  is_shared: number;
  is_mirror: number;
  is_active: number;
  boxes: ContainerBoxLink[];
  portions: ContainerPortion[];
};

type ContainerTotals = {
  grand_total_base: number;
  totals_currency: string;
  fx_unconverted_container_ids: number[];
  by_container: Array<{ container_id: number; code: string; name_ar: string; kind: string; currency: string; balance: number; balance_base: number; is_shared: number; is_mirror: number; boxes: ContainerBoxLink[]; portions: ContainerPortion[] }>;
  by_kind: Array<{ kind: string; currency: string; total: number; container_ids: number[] }>;
  by_currency: Array<{ currency: string; total: number }>;
  by_box: Array<{ box_id: number; box_code: string; box_name_ar: string; containers: Array<{ container_id: number; code: string; name_ar: string; kind: string; currency: string; balance: number; is_shared: number }>; totals_by_currency: Array<{ currency: string; total: number }>; total_base: number }>;
};

type ContainerTx = {
  id: number;
  container_id: number;
  container_name_ar: string;
  container_code: string;
  counter_name_ar: string | null;
  cash_box_id: number | null;
  tx_type: string;
  amount: number;
  signed_amount: number;
  balance_after: number;
  currency: string;
  fx_rate: number | null;
  fx_source: string;
  amount_converted: number | null;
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

// ===== Confirmed vs pending / FX rates / historical snapshot =====
// Pending = payments PENDING_APPROVAL (base-currency amounts); confirmed
// = current container balances (approved/settled only, shared counted
// once) — pending is NEVER added into confirmed.
type PendingSummary = {
  baseCurrency: string;
  total_pending: number;
  pending_count: number;
  boxes_with_pending: number;
  by_box: Array<{ box_id: number | null; box_code: string; box_name_ar: string; pending: number; count: number }>;
};

type FxRateRow = {
  from: string;
  to: string;
  rate: number | null;
  source: string;
  fetchedAt: string | null;
  stale: boolean;
  staleHours: number | null;
  unknown: boolean;
  isManual?: boolean;
};

type SnapshotData = {
  at: string;
  baseCurrency: string;
  grand_total_base: number;
  by_currency: Array<{ currency: string; total: number }>;
  by_container: Array<{ container_id: number; code: string; name_ar: string; kind: string; currency: string; balance: number; balance_base: number; is_shared: number; fx_note: string; portions: Array<{ box_id: number; box_code: string; box_name_ar: string; balance: number; balance_base: number }> }>;
  by_box: Array<{ box_id: number; box_code: string; box_name_ar: string; totals_by_currency: Array<{ currency: string; total: number }>; total_base: number }>;
  fx_unconverted_container_ids: number[];
  fx_rate_asof: string;
  current_grand_total_base: number;
};

const DEPARTMENTS = ['FRONT_DESK', 'FB', 'LAUNDRY', 'ROOMS', 'TOURS', 'ADMIN'] as const;
const DEPT_AR: Record<string, string> = {
  FRONT_DESK: 'الاستقبال', FB: 'البوفيه والمطعم', LAUNDRY: 'اللاندري', ROOMS: 'الغرف', TOURS: 'الرحلات', ADMIN: 'الإدارة'
};
const KIND_AR: Record<string, string> = {
  CASH: 'نقدي', INSTAPAY: 'إنستا باي', WALLET: 'محفظة إلكترونية', FAWRY: 'ماكينة فوري', BANK: 'حساب بنكي', OTHER: 'أخرى'
};
const CONTAINER_KINDS = ['CASH', 'INSTAPAY', 'WALLET', 'FAWRY', 'BANK', 'OTHER'] as const;
const PROVIDERS = ['', 'INSTAPAY', 'VODAFONE_CASH', 'ORANGE_CASH', 'BANK'] as const;
const PROVIDER_AR: Record<string, string> = {
  INSTAPAY: 'إنستا باي', VODAFONE_CASH: 'فودافون كاش', ORANGE_CASH: 'أورنج كاش', BANK: 'بنك'
};
const TX_AR: Record<string, string> = {
  OPENING: 'رصيد افتتاحي', DEPOSIT: 'إيداع', WITHDRAWAL: 'سحب', TRANSFER_IN: 'تحويل وارد', TRANSFER_OUT: 'تحويل صادر', PROFIT_WITHDRAWAL: 'سحب أرباح', ADJUSTMENT: 'تسوية'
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

const kindIcon = (kind: string) => {
  if (kind === 'INSTAPAY' || kind === 'WALLET') return <Smartphone className="w-4 h-4 text-violet-500" />;
  if (kind === 'BANK') return <Landmark className="w-4 h-4 text-sky-500" />;
  if (kind === 'FAWRY') return <CreditCard className="w-4 h-4 text-amber-500" />;
  return <Banknote className="w-4 h-4 text-emerald-500" />;
};

// Big icon + colors for the box-popup container cards (one color per kind).
const kindTheme = (kind: string): { bg: string; fg: string; bar: string } => {
  if (kind === 'INSTAPAY' || kind === 'WALLET') return { bg: '#ede9fe', fg: '#7c3aed', bar: '#8b5cf6' };
  if (kind === 'BANK') return { bg: '#e0f2fe', fg: '#0284c7', bar: '#38bdf8' };
  if (kind === 'FAWRY') return { bg: '#fef3c7', fg: '#d97706', bar: '#f59e0b' };
  if (kind === 'POS_SETTLEMENT') return { bg: '#f1f5f9', fg: '#475569', bar: '#94a3b8' };
  return { bg: '#d1fae5', fg: '#059669', bar: '#10b981' };
};

const kindBigIcon = (kind: string) => {
  if (kind === 'INSTAPAY' || kind === 'WALLET') return <Smartphone className="w-6 h-6" />;
  if (kind === 'BANK') return <Landmark className="w-6 h-6" />;
  if (kind === 'FAWRY') return <CreditCard className="w-6 h-6" />;
  return <Banknote className="w-6 h-6" />;
};

export const CashPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({
  lang,
  property,
  refreshSignal
}) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const [boxes, setBoxes] = useState<CashBox[]>([]);
  const [containers, setContainers] = useState<CashContainer[]>([]);
  const [totals, setTotals] = useState<ContainerTotals | null>(null);
  const [ctxs, setCtxs] = useState<ContainerTx[]>([]);
  const [recs, setRecs] = useState<Reconciliation[]>([]);
  const [accounts, setAccounts] = useState<CoaAccount[]>([]);
  const [msg, setMsg] = useState('');
  const [msgKind, setMsgKind] = useState<'ok' | 'err'>('ok');

  // Popups
  const [boxDetail, setBoxDetail] = useState<CashBox | null>(null);
  const [containerDetail, setContainerDetail] = useState<CashContainer | null>(null);
  // The box the user came from when opening a container detail from a
  // box popup — cash moves opened from there land in THIS box's portion.
  const [containerDetailBoxId, setContainerDetailBoxId] = useState<number | null>(null);
  const [containerForm, setContainerForm] = useState<{ nameAr: string; nameEn: string; kind: string; provider: string; accountRef: string; currency: string; openingBalance: string; boxIds: number[] } | null>(null);
  const [transferModal, setTransferModal] = useState<{ from: string; to: string; amount: string; fxRate: string; notes: string; fromCashBoxId: number | null } | null>(null);
  const [profitModal, setProfitModal] = useState<{ containerId: string; amount: string; recipient: string; reason: string; cashBoxId: number | null } | null>(null);
  const [moveModal, setMoveModal] = useState<{ containerId: string; kind: 'deposit' | 'withdraw'; amount: string; counterAccountId: string; notes: string; cashBoxId: number | null } | null>(null);
  const [linkModal, setLinkModal] = useState<{ containerId: string; boxId: string } | null>(null);
  const [recModal, setRecModal] = useState<{ boxId: string; type: string; actual: string; ref: string; notes: string } | null>(null);
  const [boxForm, setBoxForm] = useState<{ code: string; nameAr: string; nameEn: string; kind: 'CASH' | 'BANK' | 'WALLET' | 'POS_SETTLEMENT'; parentBoxId: string; department: string; provider: string; currency: string; openingBalance: string } | null>(null);
  // Confirmed vs pending / FX strip / historical snapshot
  const [pendingSummary, setPendingSummary] = useState<PendingSummary | null>(null);
  const [fxRates, setFxRates] = useState<FxRateRow[]>([]);
  const [fxBase, setFxBase] = useState('');
  const [fxRefreshing, setFxRefreshing] = useState(false);
  const [fxEdit, setFxEdit] = useState<{ from: string; rate: string; lastKnown: number | null } | null>(null);
  const [snapshotAt, setSnapshotAt] = useState('');
  const [snapshot, setSnapshot] = useState<SnapshotData | null>(null);
  const [snapshotLoading, setSnapshotLoading] = useState(false);
  // Full movements log lives in its own popup (numbered pages + filters);
  // the page itself shows only the latest 5.
  const [showAllTx, setShowAllTx] = useState(false);
  const [txFilterContainer, setTxFilterContainer] = useState('');
  const [txFilterType, setTxFilterType] = useState('');

  const flash = (text: string, kind: 'ok' | 'err' = 'ok') => {
    setMsg(text);
    setMsgKind(kind);
  };

  const load = async () => {
    const [boxRes, contRes, pendRes] = await Promise.all([
      apiFetch<{ boxes: CashBox[]; reconciliations: Reconciliation[] }>('/api/cash/boxes'),
      apiFetch<{ containers: CashContainer[]; transactions: ContainerTx[]; totals: ContainerTotals }>('/api/cash/containers'),
      apiFetch<PendingSummary>('/api/finance/cash/pending-summary').catch(() => null)
    ]);
    setBoxes(boxRes.boxes);
    setRecs(boxRes.reconciliations);
    setContainers(contRes.containers);
    setCtxs(contRes.transactions);
    setTotals(contRes.totals);
    if (pendRes) setPendingSummary(pendRes);
    try {
      // Stored rates only (?stored=1) — opening the page must never
      // trigger a live FX fetch; refresh is an explicit button.
      const fx = await apiFetch<{ baseCurrency: string; rates: FxRateRow[] }>('/api/fx/rates/all?stored=1');
      setFxRates(fx.rates);
      setFxBase(fx.baseCurrency);
    } catch { /* FX strip stays empty; cash data above still loaded */ }
    try {
      const coa = await apiFetch<{ accounts: CoaAccount[] }>('/api/accounting/coa');
      setAccounts((coa.accounts || []).filter((a) => a.is_postable === 1 && a.is_active === 1));
    } catch { /* COA list is optional */ }
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const activeContainers = useMemo(() => containers.filter((c) => c.is_active === 1), [containers]);
  const boxContainers = (boxId: number) => activeContainers.filter((c) => c.boxes.some((b) => b.box_id === boxId));
  const containerTxs = (containerId: number) => ctxs.filter((t) => t.container_id === containerId).slice(0, 20);
  // Latest 5 movements live on the page; the full log lives in the
  // "show all" popup with numbered pages + filters.
  const latestCtxs = ctxs.slice(0, 5);
  const filteredCtxs = useMemo(() => ctxs.filter((t) =>
    (txFilterContainer === '' || t.container_id === Number(txFilterContainer)) &&
    (txFilterType === '' || t.tx_type === txFilterType)
  ), [ctxs, txFilterContainer, txFilterType]);
  const ctxPerPage = useViewportPerPage(10, 8, 6);
  const allTxPager = usePagination(filteredCtxs.length, ctxPerPage, `${txFilterContainer}|${txFilterType}|${ctxs.length}`);
  const pageCtxs = paginate(filteredCtxs, allTxPager.page, ctxPerPage);
  // Per-box portion of a container (migration 023): the money of this
  // container that sits in ONE box. The FULL container balance is
  // NEVER a box amount — a shared container's 23,000 is not 23,000
  // in the buffet box, it is the buffet's 5,000 portion of it.
  const portionOf = (c: CashContainer, boxId: number) => {
    const p = (c.portions || []).find((x) => x.box_id === boxId);
    if (p) return p.balance;
    // No portions data (old response): a single-box container's portion
    // is its whole balance; a shared one is unknown — never guess full.
    if (!c.portions) return c.boxes.some((b) => b.box_id === boxId) && c.boxes.length <= 1 ? c.balance : 0;
    return 0;
  };
  // Base-converted portion, at the container's own FX rate (never 1:1).
  const portionBaseOf = (c: CashContainer, boxId: number) => {
    const portion = portionOf(c, boxId);
    if (c.balance === 0) return portion;
    return Math.round(((c.balance_base || 0) / c.balance) * portion * 100) / 100;
  };
  // Dense box card lines, computed from the box's own containers'
  // PORTIONS (same numbers the server totals report, never
  // double-counting a shared container — its portion belongs to the
  // box, the rest of its total belongs to other boxes).
  const boxTotalText = (boxId: number) => {
    const fromServer = totals?.by_box.find((x) => x.box_id === boxId);
    if (fromServer) return fromServer.totals_by_currency.map((t) => fmtMoney(t.total, t.currency)).join(' + ');
    const byCur = new Map<string, number>();
    boxContainers(boxId).forEach((c) => byCur.set(c.currency, (byCur.get(c.currency) || 0) + portionOf(c, boxId)));
    return [...byCur.entries()].map(([cc, v]) => fmtMoney(v, cc)).join(' + ') || fmtMoney(0, cur);
  };
  const boxOf = (boxId: number) => boxes.find((b) => b.id === boxId);
  const containerOf = (id: number) => containers.find((c) => c.id === id);

  // ===== Merge-B layout helpers (display only — same server totals) =====
  // Box total in base currency (server totals; a shared container
  // contributes only its PORTION in this box, never its full total).
  const boxTotalBase = (boxId: number) => {
    const fromServer = totals?.by_box.find((x) => x.box_id === boxId);
    if (fromServer) return fromServer.total_base;
    return boxContainers(boxId).reduce((s, c) => s + portionBaseOf(c, boxId), 0);
  };
  // Bank list, biggest balance first.
  const sortedBoxes = useMemo(
    () => [...boxes].sort((a, b) => boxTotalBase(b.id) - boxTotalBase(a.id)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [boxes, totals, containers]
  );
  // Type totals from the server container totals (each container
  // counted exactly once): cash / bank / wallets (InstaPay, wallets,
  // Fawry and other electronic money). Amounts are base-converted so
  // the three cards always add up to the grand total.
  const typeGroups = useMemo(() => {
    const g = { cash: 0, bank: 0, wallet: 0 };
    (totals?.by_container || []).forEach((c) => {
      const v = c.balance_base || 0;
      if (c.kind === 'CASH') g.cash += v;
      else if (c.kind === 'BANK') g.bank += v;
      else g.wallet += v;
    });
    return g;
  }, [totals]);
  const grandBase = totals?.grand_total_base ?? 0;
  const typePct = (v: number) => (grandBase > 0 ? (v / grandBase) * 100 : 0);
  // Shared containers only — built from real data (a container linked
  // to more than one box). Feeds the shared count chip in the totals
  // strip above (the mini-map was removed: containers live only
  // inside their boxes now).
  const sharedContainers = useMemo(() => activeContainers.filter((c) => c.boxes.length > 1), [activeContainers]);
  // Box → container kind, so the box icon cards use the SAME color
  // palette as the container cards inside the box popup (kindTheme):
  // cash green, bank sky, InstaPay/wallet violet, Fawry amber, card
  // settlement slate.
  const boxKind = (b: CashBox): string => {
    if (b.provider === 'FAWRY') return 'FAWRY';
    if (b.kind === 'WALLET' || b.provider === 'INSTAPAY' || b.provider === 'VODAFONE_CASH' || b.provider === 'ORANGE_CASH') return 'WALLET';
    if (b.box_type === 'BANK') return 'BANK';
    if (b.box_type === 'POS_SETTLEMENT') return 'POS_SETTLEMENT';
    return 'CASH';
  };
  const boxTheme = (b: CashBox) => kindTheme(boxKind(b));
  const boxBigIcon = (b: CashBox) => kindBigIcon(boxKind(b));
  const boxHasShared = (boxId: number) => boxContainers(boxId).some((c) => c.is_shared === 1);

  const doCreateContainer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!containerForm) return;
    if (containerForm.boxIds.length === 0) {
      flash(ar ? 'اختر الخزنة التي تنتمي إليها الحاوية' : 'Select at least one cash box', 'err');
      return;
    }
    if (containerForm.kind === 'WALLET' && !containerForm.provider) {
      flash(ar ? 'المحفظة تتطلب تحديد مزود الخدمة' : 'A wallet requires a provider', 'err');
      return;
    }
    try {
      const out = await apiFetch<{ container: CashContainer }>('/api/cash/containers', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({
          nameAr: containerForm.nameAr,
          nameEn: containerForm.nameEn,
          kind: containerForm.kind,
          provider: containerForm.provider,
          accountRef: containerForm.accountRef,
          currency: containerForm.currency,
          openingBalance: Number(containerForm.openingBalance || 0),
          boxIds: containerForm.boxIds,
          isShared: containerForm.boxIds.length > 1
        })
      });
      flash(ar ? `تم إنشاء حاوية ${out.container.name_ar} (${out.container.code}) — وظهرت فورًا في الإجماليات` : `Created container ${out.container.code}`);
      setContainerForm(null);
      load();
    } catch (err) {
      flash((err as Error).message, 'err');
    }
  };

  const doTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!transferModal) return;
    const amt = Number(transferModal.amount);
    const from = containerOf(Number(transferModal.from));
    if (!from || amt <= 0) return;
    if (amt > from.balance) {
      flash(ar ? `المبلغ أكبر من رصيد ${from.name_ar} (${fmtMoney(from.balance, from.currency)})` : 'Amount exceeds source balance', 'err');
      return;
    }
    try {
      const out = await apiFetch<{ fromBalance: number; toBalance: number; converted: number; fxRate: number | null; journalEntryId: number }>('/api/cash/containers/transfer', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({
          fromContainerId: Number(transferModal.from),
          toContainerId: Number(transferModal.to),
          amount: amt,
          fxRate: transferModal.fxRate ? Number(transferModal.fxRate) : undefined,
          // The money leaves the SOURCE container from the box the user
          // acted in; the destination defaults to its primary box.
          fromCashBoxId: transferModal.fromCashBoxId ?? undefined,
          notes: transferModal.notes
        })
      });
      flash(ar ? `تم التحويل — قيد رقم ${out.journalEntryId}${out.fxRate ? ` بسعر ${out.fxRate}` : ''}` : `Transfer posted (journal ${out.journalEntryId})`);
      setTransferModal(null);
      load();
    } catch (err) {
      flash((err as Error).message, 'err');
    }
  };

  const doProfit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!profitModal) return;
    const c = containerOf(Number(profitModal.containerId));
    if (!c) return;
    const amt = Number(profitModal.amount);
    if (amt <= 0 || amt > c.balance) {
      flash(ar ? `المبلغ غير صحيح أو أكبر من رصيد ${c.name_ar} (${fmtMoney(c.balance, c.currency)})` : 'Invalid amount or exceeds balance', 'err');
      return;
    }
    try {
      const out = await apiFetch<{ balance: number; journalEntryId: number }>('/api/cash/containers/' + profitModal.containerId + '/profit-withdrawal', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({ amount: amt, recipient: profitModal.recipient, reason: profitModal.reason, cashBoxId: profitModal.cashBoxId ?? undefined })
      });
      flash(ar ? `تم سحب أرباح ${fmtMoney(amt, c.currency)} للمالك ${profitModal.recipient} — الرصيد الآن ${fmtMoney(out.balance, c.currency)} (قيد ${out.journalEntryId})` : `Profit withdrawal posted (journal ${out.journalEntryId})`);
      setProfitModal(null);
      load();
    } catch (err) {
      flash((err as Error).message, 'err');
    }
  };

  const doMove = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!moveModal) return;
    const c = containerOf(Number(moveModal.containerId));
    if (!c) return;
    const amt = Number(moveModal.amount);
    if (amt <= 0) return;
    try {
      if (moveModal.kind === 'deposit') {
        const out = await apiFetch<{ balance: number; journalEntryId: number }>('/api/cash/containers/' + moveModal.containerId + '/deposit', {
          method: 'POST',
          idempotent: true,
          body: JSON.stringify({ amount: amt, notes: moveModal.notes, cashBoxId: moveModal.cashBoxId ?? undefined })
        });
        flash(ar ? `تم الإيداع — الرصيد الآن ${fmtMoney(out.balance, c.currency)} (قيد ${out.journalEntryId})` : `Deposit posted (journal ${out.journalEntryId})`);
      } else {
        if (!moveModal.counterAccountId) {
          flash(ar ? 'اختر الحساب المقابل للسحب' : 'Select the counter account', 'err');
          return;
        }
        const out = await apiFetch<{ balance: number; journalEntryId: number }>('/api/cash/containers/' + moveModal.containerId + '/withdraw', {
          method: 'POST',
          idempotent: true,
          body: JSON.stringify({ amount: amt, counterAccountId: Number(moveModal.counterAccountId), notes: moveModal.notes, cashBoxId: moveModal.cashBoxId ?? undefined })
        });
        flash(ar ? `تم السحب — الرصيد الآن ${fmtMoney(out.balance, c.currency)} (قيد ${out.journalEntryId})` : `Withdrawal posted (journal ${out.journalEntryId})`);
      }
      setMoveModal(null);
      load();
    } catch (err) {
      flash((err as Error).message, 'err');
    }
  };

  const doLink = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!linkModal) return;
    try {
      await apiFetch<{ container: CashContainer }>('/api/cash/containers/' + linkModal.containerId + '/link', {
        method: 'POST',
        body: JSON.stringify({ boxId: Number(linkModal.boxId) })
      });
      flash(ar ? 'تم ربط الحاوية بالخزنة — ستظهر تحتها فورًا وتُحسب مرة واحدة في الإجمالي' : 'Container linked');
      setLinkModal(null);
      load();
    } catch (err) {
      flash((err as Error).message, 'err');
    }
  };

  const doUnlink = async (containerId: number, boxId: number) => {
    try {
      await apiFetch<{ container: CashContainer }>('/api/cash/containers/' + containerId + '/unlink', {
        method: 'POST',
        body: JSON.stringify({ boxId })
      });
      flash(ar ? 'تم فك الربط' : 'Unlinked');
      load();
    } catch (err) {
      flash((err as Error).message, 'err');
    }
  };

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

  const doCreateBox = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!boxForm) return;
    const isWallet = boxForm.kind === 'WALLET';
    if (isWallet && !boxForm.provider) {
      flash(ar ? 'المحفظة تتطلب تحديد مزود الخدمة' : 'A wallet requires a provider', 'err');
      return;
    }
    try {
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
          department: boxForm.department || '',
          departments: boxForm.department ? [boxForm.department] : [],
          provider: boxForm.provider,
          currency: boxForm.currency,
          openingBalance: Number(boxForm.openingBalance || 0),
          accountId: null,
          isShared: false
        })
      });
      flash(ar ? `تم إنشاء خزنة ${out.box.name_ar} — أضف لها حاويات من زر «حاوية جديدة»` : `Created box ${out.box.code}`);
      setBoxForm(null);
      load();
    } catch (err) {
      flash((err as Error).message, 'err');
    }
  };

  // ===== FX strip: refresh (live) + manual edit (permission-gated on the server) =====
  const reloadFxRates = async () => {
    const fx = await apiFetch<{ baseCurrency: string; rates: FxRateRow[] }>('/api/fx/rates/all?stored=1');
    setFxRates(fx.rates);
    setFxBase(fx.baseCurrency);
  };

  const doRefreshFx = async () => {
    setFxRefreshing(true);
    try {
      const out = await apiFetch<{ results: unknown[]; offline: boolean }>('/api/fx/refresh', { method: 'POST' });
      await reloadFxRates();
      flash(out.offline
        ? (ar ? 'تعذر الوصول لمصدر الأسعار المباشر — تُعرض آخر الأسعار المخزّنة' : 'Live FX source unreachable — showing last stored rates')
        : (ar ? 'تم تحديث أسعار الصرف من المصدر المباشر' : 'FX rates refreshed from the live source'), out.offline ? 'err' : 'ok');
    } catch (err) {
      flash((err as Error).message, 'err');
    } finally {
      setFxRefreshing(false);
    }
  };

  const doSaveFxRate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fxEdit) return;
    const rate = Number(fxEdit.rate);
    if (!Number.isFinite(rate) || rate <= 0) {
      flash(ar ? 'سعر الصرف يجب أن يكون رقمًا موجبًا' : 'The rate must be a positive number', 'err');
      return;
    }
    try {
      await apiFetch('/api/fx/rates', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({ from: fxEdit.from, to: fxBase || cur, rate })
      });
      flash(ar ? `تم تعديل سعر ${fxEdit.from} يدويًا إلى ${rate} (يُحفظ كمعدل يدوي ولا يغيّر أي دفعة قديمة)` : `Manual rate for ${fxEdit.from} set to ${rate}`);
      setFxEdit(null);
      await reloadFxRates();
    } catch (err) {
      flash((err as Error).message, 'err');
    }
  };

  // ===== Historical snapshot (read-only) =====
  const doLoadSnapshot = async () => {
    if (!snapshotAt) return;
    setSnapshotLoading(true);
    try {
      const atIso = new Date(snapshotAt).toISOString();
      const data = await apiFetch<SnapshotData>(`/api/finance/cash/snapshot?at=${encodeURIComponent(atIso)}`);
      setSnapshot(data);
    } catch (err) {
      flash((err as Error).message, 'err');
    } finally {
      setSnapshotLoading(false);
    }
  };

  const exportCtxCsv = (list: ContainerTx[] = ctxs) => {
    downloadCsv('container-transactions.csv', ['Date', 'Container', 'Type', 'Description', 'From/To', 'Amount', 'Balance After'],
      list.map((t) => [t.created_at, t.container_name_ar, t.tx_type, t.description, t.counter_name_ar || '', t.signed_amount, t.balance_after]));
  };

  const transferFrom = transferModal ? containerOf(Number(transferModal.from)) : undefined;
  const transferTo = transferModal ? containerOf(Number(transferModal.to)) : undefined;
  const crossCurrency = transferFrom && transferTo && transferFrom.currency !== transferTo.currency;
  const recBox = recModal ? boxOf(Number(recModal.boxId)) : undefined;
  const recVariance = recModal && recBox ? Math.round((Number(recModal.actual || 0) - recBox.current_balance) * 100) / 100 : 0;
  const profitContainer = profitModal ? containerOf(Number(profitModal.containerId)) : undefined;
  const moveContainer = moveModal ? containerOf(Number(moveModal.containerId)) : undefined;
  const detailBoxTotals = boxDetail ? totals?.by_box.find((b) => b.box_id === boxDetail.id) : undefined;
  // CB-MAIN is the GENERAL box: opening it shows EVERY active
  // container at its FULL total, and its total is the grand total of
  // all cashboxes. Any other box shows only its own containers at
  // their PORTION in that box.
  const isMainBox = boxDetail?.code === 'CB-MAIN';
  const popupContainers = boxDetail ? (isMainBox ? activeContainers : boxContainers(boxDetail.id)) : [];
  const popupDenomBase = boxDetail
    ? (isMainBox ? grandBase : (detailBoxTotals ? detailBoxTotals.total_base : popupContainers.reduce((s, c) => s + portionBaseOf(c, boxDetail.id), 0)))
    : 0;
  // First container of the open box — all box-popup actions prefill
  // with it (deposit/withdraw/profit/transfer-from).
  const detailFirstContainer = popupContainers[0];

  return (
    <div className="h-full flex flex-col gap-2.5 overflow-x-hidden overflow-y-auto lg:overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Boxes className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{ar ? 'الخزائن والحاويات' : 'Cash Boxes & Containers'}</h2>
        </div>
        <div className="flex gap-2 text-xs flex-wrap">
          <button
            onClick={() => setContainerForm({ nameAr: '', nameEn: '', kind: 'CASH', provider: '', accountRef: '', currency: cur, openingBalance: '0', boxIds: boxes.length === 1 ? [boxes[0].id] : [] })}
            className="px-3 py-1.5 rounded bg-amber-500 text-slate-950 font-bold flex items-center gap-1"
          >
            <Plus className="w-3.5 h-3.5" /> {ar ? 'حاوية جديدة' : 'New Container'}
          </button>
          <button
            onClick={() => setTransferModal({ from: activeContainers[0] ? String(activeContainers[0].id) : '', to: activeContainers[1] ? String(activeContainers[1].id) : '', amount: '', fxRate: '', notes: '', fromCashBoxId: null })}
            className="px-3 py-1.5 rounded bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold flex items-center gap-1"
          >
            <ArrowLeftRight className="w-3.5 h-3.5" /> {ar ? 'تحويل بين حاويتين' : 'Transfer'}
          </button>
          <button
            onClick={() => setProfitModal({ containerId: activeContainers[0] ? String(activeContainers[0].id) : '', amount: '', recipient: '', reason: '', cashBoxId: null })}
            className="px-3 py-1.5 rounded bg-rose-600 text-white font-bold flex items-center gap-1"
          >
            <TrendingDown className="w-3.5 h-3.5" /> {ar ? 'سحب أرباح' : 'Profit Withdrawal'}
          </button>
          <button
            onClick={() => setBoxForm({ code: '', nameAr: '', nameEn: '', kind: 'CASH', parentBoxId: '', department: '', provider: '', currency: cur, openingBalance: '0' })}
            className="px-3 py-1.5 rounded border font-bold flex items-center gap-1"
          >
            <Plus className="w-3.5 h-3.5" /> {ar ? 'خزنة جديدة' : 'New Box'}
          </button>
        </div>
      </div>

      {msg && (
        <div className={`p-2.5 rounded-lg text-xs font-semibold ${msgKind === 'ok' ? 'bg-emerald-50 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200' : 'bg-rose-50 text-rose-900 dark:bg-rose-950 dark:text-rose-200'}`}>{msg}</div>
      )}

      {/* ===== بطاقة المؤكد / المعلق — فوق شريط الإجماليات =====
          المؤكد = رصيد الحاويات الحالي (معتمد/مسوّى فقط، المشترك مرة
          واحدة). المعلق = دفعات بانتظار اعتماد المدير — غير داخل أبدًا
          في المؤكد، ولا في إجمالي الخزائن. */}
      <div className="shrink-0 rounded-2xl border-2 bg-white dark:bg-slate-900 px-4 py-3 flex flex-wrap items-center gap-x-5 gap-y-2 shadow-sm" style={{ borderColor: '#c9a227' }}>
        <div>
          <div className="text-[11px] font-bold text-emerald-700 dark:text-emerald-400">{ar ? '✓ مؤكَّد — فلوس فعلية معتمدة/مسوّاة (المعلق غير داخل فيه)' : '✓ Confirmed — approved / settled money (pending NOT included)'}</div>
          <div className="text-2xl font-black leading-tight text-emerald-700 dark:text-emerald-400">{fmtMoney(grandBase, totals?.totals_currency || cur)}</div>
        </div>
        <div className="border-s-2 border-dashed border-amber-300 ps-5">
          <div className="text-[11px] font-bold text-amber-700 dark:text-amber-400">{ar ? '⏳ معلَّق — دفعات بانتظار اعتماد المدير' : '⏳ Pending — payments awaiting manager approval'}</div>
          <div className="text-2xl font-black leading-tight text-amber-600">{pendingSummary ? fmtMoney(pendingSummary.total_pending, pendingSummary.baseCurrency || cur) : '…'}</div>
          <div className="text-[11px] font-bold text-slate-500">
            {pendingSummary
              ? (ar ? `${pendingSummary.pending_count} دفعة معلقة • في ${pendingSummary.boxes_with_pending} ${pendingSummary.boxes_with_pending === 1 ? 'خزنة' : 'خزن'}` : `${pendingSummary.pending_count} pending payments • in ${pendingSummary.boxes_with_pending} boxes`)
              : (ar ? 'جارٍ التحميل…' : 'Loading…')}
          </div>
        </div>
        {pendingSummary && pendingSummary.by_box.filter((b) => b.pending > 0).map((b) => (
          <span key={b.box_id ?? 'none'} className="text-[11px] font-bold bg-amber-50 dark:bg-amber-950 text-amber-800 dark:text-amber-200 border border-amber-200 dark:border-amber-800 rounded-lg px-2 py-1">
            {b.box_name_ar}: {fmtMoney(b.pending, pendingSummary.baseCurrency || cur)} ({b.count} {ar ? 'دفعة' : 'payments'})
          </span>
        ))}
        {pendingSummary && pendingSummary.total_pending === 0 && (
          <span className="text-[11px] font-bold text-emerald-700 dark:text-emerald-400">{ar ? 'لا توجد دفعات معلقة الآن ✓' : 'No pending payments right now ✓'}</span>
        )}
      </div>

      {/* ===== شريط الإجماليات الملوّن (دمج ب) — نفس إجماليات السيرفر، المشترك مرة واحدة ===== */}
      <div className="shrink-0 rounded-2xl text-white px-4 py-3 flex flex-wrap items-center gap-4 shadow-md" style={{ background: 'linear-gradient(135deg, #0d2a45 0%, #14486f 60%, #0d2a45 100%)' }}>
        <div>
          <div className="text-[11px] font-bold" style={{ color: '#c9a227' }}>{ar ? 'الإجمالي العام — كل الحاويات (المشترك مرة واحدة)' : 'Grand Total — all containers (shared counted once)'}</div>
          <div className="text-3xl font-black leading-tight">{fmtMoney(grandBase, totals?.totals_currency || cur)}</div>
        </div>
        <div className="text-[11px] text-slate-300 max-w-[210px] leading-relaxed hidden xl:block">
          {ar ? 'الحاوية المشتركة (مثل إنستاباي) تُحسب مرة واحدة في الإجمالي، مهما ارتبطت بعدة خزن.' : 'A shared container is counted once in the total, however many boxes link to it.'}
        </div>
        <div className="flex gap-2 ms-auto flex-wrap">
          {[
            { key: 'cash', label: ar ? 'نقدي' : 'Cash', val: typeGroups.cash, bg: 'linear-gradient(135deg,#15803d,#22c55e)' },
            { key: 'bank', label: ar ? 'بنكي' : 'Bank', val: typeGroups.bank, bg: 'linear-gradient(135deg,#1d4ed8,#38bdf8)' },
            { key: 'wallet', label: ar ? 'محافظ' : 'Wallets', val: typeGroups.wallet, bg: 'linear-gradient(135deg,#7e22ce,#c084fc)' }
          ].map((t) => (
            <div key={t.key} className="rounded-xl px-3 py-2 min-w-[170px] border border-white/25" style={{ background: t.bg }}>
              <div className="flex justify-between text-[11px] font-bold"><span>{t.label}</span><span>{typePct(t.val).toFixed(1)}%</span></div>
              <div className="text-lg font-black leading-tight">{fmtMoney(t.val, totals?.totals_currency || cur)}</div>
              <div className="h-1.5 rounded-full bg-white/30 overflow-hidden mt-1"><div className="h-full bg-white rounded-full" style={{ width: `${Math.min(100, typePct(t.val))}%` }} /></div>
            </div>
          ))}
        </div>
        <div className="flex flex-col gap-1 text-[11px] font-bold">
          <span className="px-2 py-0.5 rounded-lg bg-white/10 border border-[#c9a227]/50 text-center"><b style={{ color: '#c9a227' }}>{boxes.length}</b> {ar ? 'خزنة' : 'boxes'}</span>
          <span className="px-2 py-0.5 rounded-lg bg-white/10 border border-[#c9a227]/50 text-center"><b style={{ color: '#c9a227' }}>{activeContainers.length}</b> {ar ? 'حاوية' : 'containers'}</span>
          <span className="px-2 py-0.5 rounded-lg bg-white/10 border border-[#c9a227]/50 text-center"><b style={{ color: '#c9a227' }}>{sharedContainers.length}</b> {ar ? 'مشترك' : 'shared'}</span>
        </div>
      </div>
      {/* ===== شريط أسعار الصرف — مخزّنة فقط، والتعديل اليدوي بنفس قواعد الدفعات ===== */}
      <div className="shrink-0 bg-white dark:bg-slate-900 rounded-xl border px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-extrabold text-sm">{ar ? 'أسعار الصرف' : 'Exchange Rates'}</span>
          <span className="text-[11px] font-bold text-slate-500">{ar ? `مقابل العملة الأساسية (${fxBase || cur}) — الأسعار المخزّنة فقط` : `vs base currency (${fxBase || cur}) — stored rates only`}</span>
          <button onClick={doRefreshFx} disabled={fxRefreshing} className="ms-auto px-2.5 py-1 rounded bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold disabled:opacity-40">
            {fxRefreshing ? (ar ? 'جارٍ التحديث…' : 'Refreshing…') : (ar ? '↻ تحديث الأسعار' : '↻ Refresh rates')}
          </button>
        </div>
        <div className="flex flex-wrap gap-2 mt-2">
          {fxRates.map((r) => (
            <div key={r.from} className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 px-2.5 py-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="font-extrabold text-[13px]">1 {r.from} = {r.rate !== null ? Number(r.rate).toFixed(4) : '—'} {r.to}</span>
              {r.unknown ? (
                <span className="font-bold text-rose-600">{ar ? 'لا يوجد سعر مخزّن' : 'No stored rate'}</span>
              ) : (
                <>
                  <span className="text-slate-500 font-bold">{r.source}{r.isManual ? (ar ? ' • يدوي' : ' • manual') : ''}</span>
                  {r.fetchedAt && <span className="text-slate-500">{r.staleHours !== null ? (ar ? `منذ ${r.staleHours} ساعة` : `${r.staleHours}h ago`) : r.fetchedAt}</span>}
                  {r.stale && <span className="font-extrabold text-amber-700 bg-amber-100 dark:bg-amber-950 border border-amber-300 rounded-full px-2 py-0.5">{ar ? '⚠ قديم — أكثر من 24 ساعة' : '⚠ Stale — over 24h'}</span>}
                </>
              )}
              <button onClick={() => setFxEdit({ from: r.from, rate: r.rate !== null ? String(r.rate) : '', lastKnown: r.rate })} className="px-2 py-0.5 rounded bg-white dark:bg-slate-900 border font-bold flex items-center gap-1">
                <Pencil className="w-3 h-3" /> {ar ? 'تعديل' : 'Edit'}
              </button>
            </div>
          ))}
          {fxRates.length === 0 && <span className="text-slate-500">{ar ? 'لا توجد عملات أجنبية مفعّلة، أو تعذر تحميل الأسعار المخزّنة.' : 'No foreign currencies enabled, or stored rates could not be loaded.'}</span>}
        </div>
        <p className="text-[11px] text-slate-400 mt-1.5">{ar ? 'التعديل اليدوي يتطلب صلاحية «تعديل سعر الصرف»، ويُقبل فقط ضمن نطاق معقول من آخر سعر معروف (0.2× إلى 5×)، ويُحفظ كمعدل يدوي — ولا يغيّر أي دفعة قديمة.' : 'Manual edits need the FX-override permission, are accepted only within 0.2×–5× of the last known rate, and never change old payments.'}</p>
      </div>

      {/* ===== اللقطة التاريخية — أرصدة لحظة سابقة من سجل الحركات (قراءة فقط) ===== */}
      <div className="shrink-0 bg-white dark:bg-slate-900 rounded-xl border px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-extrabold text-sm">{ar ? 'لقطة تاريخية' : 'Historical Snapshot'}</span>
          <span className="text-[11px] font-bold text-slate-500">{ar ? 'أرصدة لحظة سابقة من سجل الحركات — قراءة فقط، وليست الأرصدة الحالية' : 'Balances at a past moment, from the movement history — read-only, not current balances'}</span>
          <input
            type="datetime-local"
            value={snapshotAt}
            onChange={(e) => setSnapshotAt(e.target.value)}
            className={inputCls}
            style={{ width: 'auto' }}
            aria-label={ar ? 'تاريخ ووقت اللقطة' : 'Snapshot date and time'}
          />
          <button onClick={doLoadSnapshot} disabled={!snapshotAt || snapshotLoading} className="px-3 py-1.5 rounded bg-amber-500 text-slate-950 font-bold disabled:opacity-40">
            {snapshotLoading ? (ar ? 'جارٍ التحميل…' : 'Loading…') : (ar ? 'عرض اللقطة' : 'Show snapshot')}
          </button>
          {snapshot && (
            <button onClick={() => { setSnapshot(null); setSnapshotAt(''); }} className="px-2.5 py-1.5 rounded border font-bold">{ar ? 'مسح' : 'Clear'}</button>
          )}
        </div>
        {snapshot && (
          <div className="mt-2 rounded-lg border border-[#c9a227]/60 bg-amber-50/50 dark:bg-amber-950/30 px-3 py-2">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <span className="font-extrabold text-[13px]" style={{ color: '#8a6d1b' }}>
                {ar ? `لقطة ${new Date(snapshot.at).toLocaleString()} — الإجمالي وقتها: ` : `Snapshot ${new Date(snapshot.at).toLocaleString()} — total then: `}
                {fmtMoney(snapshot.grand_total_base, snapshot.baseCurrency)}
              </span>
              <span className={`font-bold ${snapshot.grand_total_base - snapshot.current_grand_total_base === 0 ? 'text-slate-500' : snapshot.grand_total_base < snapshot.current_grand_total_base ? 'text-emerald-600' : 'text-rose-600'}`}>
                {ar ? `مقابل الآن ${fmtMoney(snapshot.current_grand_total_base, snapshot.baseCurrency)} (الفرق ${fmtMoney(snapshot.grand_total_base - snapshot.current_grand_total_base, snapshot.baseCurrency)})` : `vs now ${fmtMoney(snapshot.current_grand_total_base, snapshot.baseCurrency)} (diff ${fmtMoney(snapshot.grand_total_base - snapshot.current_grand_total_base, snapshot.baseCurrency)})`}
              </span>
              {snapshot.fx_rate_asof === 'latest' && <span className="font-bold text-amber-700">{ar ? 'تنبيه: لم يكن هناك سعر صرف مخزّن في تلك اللحظة — استُخدم أحدث سعر متاح للتحويل.' : 'Note: no stored FX rate existed at that moment — the latest available rate was used for conversion.'}</span>}
              {snapshot.fx_unconverted_container_ids.length > 0 && <span className="font-bold text-rose-600">{ar ? `${snapshot.fx_unconverted_container_ids.length} حاوية بلا سعر صرف — غير محسوبة في إجمالي اللقطة بالعملة الأساسية.` : `${snapshot.fx_unconverted_container_ids.length} containers have no FX rate — excluded from the snapshot base total.`}</span>}
            </div>
            <div className="flex flex-wrap gap-2 mt-1.5">
              {snapshot.by_currency.map((c) => (
                <span key={c.currency} className="font-bold bg-white dark:bg-slate-900 border rounded-lg px-2 py-0.5">{ar ? `إجمالي ${c.currency}: ` : `Total ${c.currency}: `}{fmtMoney(c.total, c.currency)}</span>
              ))}
            </div>
            <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-x-4 gap-y-0.5 mt-1.5">
              {snapshot.by_container.map((c) => (
                <div key={c.container_id}>
                  <span className="flex justify-between gap-2">
                    <span className="font-bold truncate">{c.name_ar}{c.is_shared === 1 ? ' ★' : ''}</span>
                    <span className="font-mono font-bold whitespace-nowrap">{fmtMoney(c.balance, c.currency)}{c.currency !== snapshot.baseCurrency && c.fx_note !== 'no-rate' ? ` = ${fmtMoney(c.balance_base, snapshot.baseCurrency)}` : ''}</span>
                  </span>
                  {(c.portions || []).length > 0 && (
                    <span className="block text-[11px] text-slate-500 ps-2 truncate">
                      {(c.portions || []).map((p) => `${p.box_name_ar}: ${fmtMoney(p.balance, c.currency)}`).join(' • ')}
                    </span>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* With more than one currency the per-currency totals stay visible
          as small chips — currencies are never mixed. */}
      {(totals?.by_currency?.length ?? 0) > 1 && (
        <div className="flex flex-wrap gap-2 text-xs shrink-0">
          {totals!.by_currency.map((c) => (
            <div key={c.currency} className="bg-white dark:bg-slate-900 rounded-xl border px-3 py-1.5 font-bold text-slate-600 dark:text-slate-300">
              {ar ? `إجمالي ${c.currency}: ` : `Total ${c.currency}: `}<span className="text-slate-900 dark:text-white">{fmtMoney(c.total, c.currency)}</span>
            </div>
          ))}
        </div>
      )}
      {totals && totals.fx_unconverted_container_ids.length > 0 && (
        <div className="p-2.5 rounded-lg text-xs font-semibold bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-200">
          {ar ? `تنبيه: ${totals.fx_unconverted_container_ids.length} حاوية بعملة أجنبية بلا سعر صرف مخزّن — إجماليها بالعملة الأساسية غير محسوب بدقة، حدّث الأسعار أولًا.` : `Warning: ${totals.fx_unconverted_container_ids.length} foreign-currency containers have no stored FX rate.`}
        </div>
      )}

      {/* ===== دمج ب: قايمة بنكية للخزن | خريطة مصغّرة + آخر الحركات ===== */}
      <div className="flex-1 min-h-0 grid lg:grid-cols-[1.55fr_1fr] gap-2.5">
        {/* ----- الخزن — قايمة بنكية مرتبة حسب الرصيد، والضغطة تفتح نافذة الخزنة ----- */}
        {/* ----- الخزن — شبكة أيقونات: الخزن فقط، والحاويات جوّه نافذة الخزنة ----- */}
        <div className="bg-white dark:bg-slate-900 rounded-xl border p-3 text-xs flex flex-col min-h-0">
          <div className="flex items-center justify-between gap-2 mb-2 shrink-0">
            <h3 className="font-extrabold text-sm">{ar ? 'الخزن — اضغط أي خزنة لفتح نافذتها' : 'Cash Boxes — tap any box to open its window'}</h3>
            <span className="text-[11px] text-slate-400">{ar ? 'مرتبة حسب الرصيد • الحاويات جوّه النافذة' : 'Sorted by balance • containers inside the window'}</span>
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto">
            <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-2.5">
              {sortedBoxes.map((b) => {
                const conts = boxContainers(b.id);
                const theme = boxTheme(b);
                // Card total = the box's own total from its containers'
                // portions (same logic as the box popup's detailBoxTotals:
                // per-currency totals, plus the base total when
                // multi-currency). CB-MAIN's card shows its own 480,000
                // (fresh 024 seed) — its popup hero is the one that shows
                // the grand total (503,000).
                const bt = totals?.by_box.find((x) => x.box_id === b.id);
                const typeLabel = b.box_type === 'BANK' ? (ar ? 'حساب بنكي' : 'Bank account') : b.box_type === 'POS_SETTLEMENT' ? (ar ? 'تسوية بطاقات' : 'Card settlement') : (ar ? 'خزينة نقدية' : 'Cash box');
                return (
                  <button key={b.id} onClick={() => setBoxDetail(b)} className={`text-start rounded-2xl border-2 border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3.5 hover:border-amber-400 dark:hover:border-amber-500 hover:shadow-md transition-shadow ${b.is_active === 0 ? 'opacity-55' : ''}`}>
                    <span className="w-14 h-14 rounded-2xl flex items-center justify-center" style={{ background: theme.bg, color: theme.fg }}>{boxBigIcon(b)}</span>
                    <span className="block mt-2 font-extrabold text-sm truncate">{ar ? b.name_ar : b.name_en}</span>
                    <span className="block text-[11px] text-slate-500 font-bold truncate">{b.code} • {typeLabel}{b.department ? ` • ${DEPT_AR[b.department] || b.department}` : ''}</span>
                    <span className="block mt-1.5 text-xl font-black font-mono leading-tight text-slate-900 dark:text-white">
                      {boxTotalText(b.id)}
                    </span>
                    {bt && bt.totals_by_currency.length > 1 && (
                      <span className="block text-[11px] font-bold text-slate-500">{ar ? 'بالعملة الأساسية: ' : 'In base currency: '}{fmtMoney(bt.total_base, totals?.totals_currency || cur)}</span>
                    )}
                    <span className="flex items-center gap-1.5 mt-2">
                      <span className="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">{conts.length} {ar ? 'حاوية' : 'containers'}</span>
                      {boxHasShared(b.id) && <span className="text-[10px] font-extrabold px-2 py-0.5 rounded-full text-amber-700 bg-amber-100 dark:bg-amber-950 border border-amber-300">{ar ? 'مشترك' : 'shared'}</span>}
                    </span>
                  </button>
                );
              })}
            </div>
            {boxes.length === 0 && <p className="text-slate-500 text-center py-4">{ar ? 'لا توجد خزن بعد' : 'No boxes yet'}</p>}
          </div>
        </div>

        {/* ----- العمود الجانبي: آخر الحركات (الحاويات تظهر داخل الخزن فقط) ----- */}
        <div className="flex flex-col gap-2.5 min-h-0">
          {/* آخر الحركات — صفوف بنكية، والباقي في نافذة "عرض الكل" */}
          <div className="bg-white dark:bg-slate-900 rounded-xl border p-3 text-xs flex-1 min-h-0 flex flex-col">
            <div className="flex flex-wrap items-center gap-2 mb-1 shrink-0">
              <span className="font-extrabold text-sm">{ar ? 'آخر الحركات' : 'Latest Movements'}</span>
              <span className="ms-auto flex gap-2">
                <button onClick={() => exportCtxCsv()} className="px-2.5 py-1 rounded border font-bold flex items-center gap-1"><Download className="w-3 h-3" /> CSV</button>
                <button onClick={() => setShowAllTx(true)} className="px-2.5 py-1 rounded bg-amber-500 text-slate-950 font-bold">{ar ? 'عرض الكل' : 'Show All'}</button>
              </span>
            </div>
            <div className="flex-1 min-h-0 flex flex-col overflow-y-auto">
              {latestCtxs.map((t) => {
                const isSwap = t.tx_type === 'TRANSFER_IN' || t.tx_type === 'TRANSFER_OUT';
                const isIn = t.signed_amount >= 0;
                return (
                  <div key={t.id} className="flex-1 min-h-[52px] flex items-center gap-3 px-1 py-0.5 border-b border-slate-100 dark:border-slate-800 last:border-b-0">
                    <span className={`w-9 h-9 shrink-0 rounded-full flex items-center justify-center text-base font-black ${isSwap ? 'bg-sky-100 text-sky-700 dark:bg-sky-950' : isIn ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950' : 'bg-rose-100 text-rose-700 dark:bg-rose-950'}`}>
                      {isSwap ? '⇄' : isIn ? '↓' : '↑'}
                    </span>
                    <span className="flex-1 min-w-0">
                      <span className="block font-bold truncate">{t.description || (TX_AR[t.tx_type] || t.tx_type)}</span>
                      <span className="block text-[11px] text-slate-500 truncate">{t.container_name_ar}{t.counter_name_ar ? ` ⇄ ${t.counter_name_ar}` : ''} • {t.created_at}</span>
                    </span>
                    <span className={`font-mono font-extrabold whitespace-nowrap ${isSwap ? 'text-sky-600' : isIn ? 'text-emerald-600' : 'text-rose-600'}`}>{fmtMoney(t.signed_amount, t.currency)}</span>
                  </div>
                );
              })}
              {ctxs.length === 0 && <p className="text-slate-500 text-center py-2">{ar ? 'لا توجد حركات بعد' : 'No movements yet'}</p>}
            </div>
          </div>
        </div>
      </div>

      {/* --- Box detail popup: hero total + container icon cards + actions --- */}
      {boxDetail && (
        <ModalShell title={`${boxDetail.code} — ${ar ? boxDetail.name_ar : boxDetail.name_en}`} onClose={() => setBoxDetail(null)} wide>
          {/* Hero: box identity + big total */}
          <div className="rounded-2xl text-white px-4 py-3.5 shadow-md" style={{ background: 'linear-gradient(135deg, #0d2a45 0%, #14486f 60%, #0d2a45 100%)' }}>
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-3">
                <div className="w-12 h-12 rounded-2xl flex items-center justify-center shrink-0" style={{ background: '#c9a227' }}>
                  {boxDetail.box_type === 'BANK' ? <Landmark className="w-6 h-6 text-white" /> : boxDetail.box_type === 'POS_SETTLEMENT' ? <CreditCard className="w-6 h-6 text-white" /> : <Banknote className="w-6 h-6 text-white" />}
                </div>
                <div>
                  <div className="text-base font-black leading-tight">{ar ? boxDetail.name_ar : boxDetail.name_en}</div>
                  <div className="text-[11px] text-white/70 font-bold">{boxDetail.code} • {boxDetail.box_type === 'BANK' ? (ar ? 'حساب بنكي' : 'Bank account') : boxDetail.box_type === 'POS_SETTLEMENT' ? (ar ? 'تسوية بطاقات' : 'Card settlement') : (ar ? 'خزينة نقدية' : 'Cash box')} • {boxDetail.currency}{boxDetail.department ? ` • ${DEPT_AR[boxDetail.department] || boxDetail.department}` : ''}</div>
                </div>
              </div>
              <div className="text-end">
                <div className="text-[11px] font-bold text-white/70">{isMainBox ? (ar ? 'الإجمالي العام — كل الخزن' : 'Grand total — all boxes') : (ar ? 'إجمالي الخزنة' : 'Box total')}</div>
                {isMainBox ? (
                  <div className="text-2xl font-black leading-tight" style={{ color: '#c9a227' }}>
                    {fmtMoney(grandBase, totals?.totals_currency || cur)}
                  </div>
                ) : (
                  <div className="text-2xl font-black leading-tight" style={{ color: '#c9a227' }}>
                    {detailBoxTotals ? detailBoxTotals.totals_by_currency.map((t) => fmtMoney(t.total, t.currency)).join(' + ') : fmtMoney(boxDetail.current_balance, boxDetail.currency)}
                  </div>
                )}
                {!isMainBox && detailBoxTotals && detailBoxTotals.totals_by_currency.length > 1 && (
                  <div className="text-[11px] font-bold text-white/70">{ar ? 'بالعملة الأساسية: ' : 'In base currency: '}{fmtMoney(detailBoxTotals.total_base, cur)}</div>
                )}
                {isMainBox && (totals?.by_currency?.length ?? 0) > 1 && (
                  <div className="text-[11px] font-bold text-white/70">{totals!.by_currency.map((t) => fmtMoney(t.total, t.currency)).join(' + ')}</div>
                )}
              </div>
            </div>
            {isMainBox && (
              <p className="mt-2.5 rounded-lg px-2.5 py-1.5 text-[11px] font-extrabold" style={{ background: 'rgba(201,162,39,0.15)', border: '1px solid rgba(201,162,39,0.6)', color: '#c9a227' }}>
                {ar ? 'الخزينة الرئيسية — عرض عام: كل الحاويات بإجماليها الكامل، والإجمالي هو الإجمالي العام لكل الخزن.' : 'Main treasury — general view: every container at its full total; the total is the grand total of all boxes.'}
              </p>
            )}
            <div className="flex flex-wrap gap-1.5 mt-2.5 text-[11px] font-bold">
              <span className="px-2 py-0.5 rounded-lg bg-white/10 border border-white/20">{popupContainers.length} {ar ? 'حاوية' : 'containers'}</span>
              <span className="px-2 py-0.5 rounded-lg bg-white/10 border border-white/20">{ar ? 'الحساب المحاسبي: ' : 'GL: '}{boxDetail.account_code}</span>
              {boxDetail.pending_amount > 0 && <span className="px-2 py-0.5 rounded-lg bg-amber-500/20 border border-amber-400/50 text-amber-200">{ar ? '⏳ معلق غير معتمد: ' : '⏳ Pending: '}{fmtMoney(boxDetail.pending_amount, cur)}</span>}
              {popupContainers.some((c) => c.is_shared === 1) && <span className="px-2 py-0.5 rounded-lg bg-white/10 border border-[#c9a227]/60" style={{ color: '#c9a227' }}>{ar ? 'فيها حاوية مشتركة' : 'Has a shared container'}</span>}
            </div>
          </div>

          {/* Containers as icon cards — click any card for its details.
              A card shows the PORTION in this box (for CB-MAIN, the full
              total — it is the general view); a shared container also
              notes its full total underneath. */}
          <h4 className="font-extrabold text-sm">{isMainBox ? (ar ? 'كل الحاويات بإجماليها الكامل — اضغط أي حاوية لفتح تفاصيلها' : 'All containers at their full totals — tap any container for its details') : (ar ? 'حاويات الخزنة — اضغط أي حاوية لفتح تفاصيلها' : 'Box Containers — tap any container for its details')}</h4>
          {popupContainers.length === 0 && (
            <div className="rounded-2xl border-2 border-dashed border-slate-300 dark:border-slate-700 px-4 py-6 text-center">
              <Wallet className="w-8 h-8 mx-auto text-slate-400" />
              <p className="text-slate-500 font-bold mt-2">{ar ? 'لا توجد حاويات في هذه الخزنة بعد' : 'No containers in this box yet'}</p>
              <button
                onClick={() => { setBoxDetail(null); setContainerForm({ nameAr: '', nameEn: '', kind: 'CASH', provider: '', accountRef: '', currency: boxDetail.currency, openingBalance: '0', boxIds: [boxDetail.id] }); }}
                className="mt-3 px-3 py-1.5 rounded bg-amber-500 text-slate-950 font-bold inline-flex items-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" /> {ar ? 'أضف أول حاوية' : 'Add the first container'}
              </button>
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {popupContainers.map((c) => {
              const theme = kindTheme(c.kind);
              // CB-MAIN shows the full total; any other box shows only
              // its portion of the container.
              const shown = isMainBox ? c.balance : portionOf(c, boxDetail.id);
              const shownBase = isMainBox ? (c.balance_base || c.balance) : portionBaseOf(c, boxDetail.id);
              const share = popupDenomBase > 0 ? Math.round((shownBase / popupDenomBase) * 100) : 0;
              const isPrimary = (c.boxes || []).some((b) => b.box_id === boxDetail.id && b.is_primary === 1);
              return (
                <button
                  key={c.id}
                  onClick={() => { setContainerDetailBoxId(boxDetail.id); setBoxDetail(null); setContainerDetail(c); }}
                  className="text-start rounded-2xl border-2 border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 hover:border-amber-400 dark:hover:border-amber-500 hover:shadow-md transition-shadow"
                >
                  <div className="flex items-center gap-2.5">
                    <div className="w-11 h-11 rounded-full flex items-center justify-center shrink-0" style={{ background: theme.bg, color: theme.fg }}>
                      {kindBigIcon(c.kind)}
                    </div>
                    <div className="min-w-0">
                      <div className="font-extrabold text-sm truncate">{ar ? c.name_ar : c.name_en}</div>
                      <div className="text-[11px] text-slate-500 font-bold truncate">{KIND_AR[c.kind] || c.kind}{c.provider && (PROVIDER_AR[c.provider] || c.provider) !== (KIND_AR[c.kind] || c.kind) ? ` • ${PROVIDER_AR[c.provider] || c.provider}` : ''} • {c.code}</div>
                    </div>
                  </div>
                  <div className="mt-2 text-xl font-black leading-tight">{fmtMoney(shown, c.currency)}</div>
                  {!isMainBox && c.is_shared === 1 && (
                    <div className="text-[11px] font-bold text-slate-500">{ar ? 'من إجمالي ' : 'of total '}{fmtMoney(c.balance, c.currency)}</div>
                  )}
                  {c.currency !== cur && <div className="text-[11px] font-bold text-slate-500">≈ {fmtMoney(shownBase, cur)}</div>}
                  <div className="mt-2 h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                    <div className="h-full rounded-full" style={{ width: `${Math.min(100, Math.max(0, share))}%`, background: theme.bar }} />
                  </div>
                  <div className="flex items-center justify-between gap-1 mt-1.5">
                    <span className="text-[11px] font-bold text-slate-500">{share}% {isMainBox ? (ar ? 'من الإجمالي العام' : 'of the grand total') : (ar ? 'من الخزنة' : 'of the box')}</span>
                    <span className="flex gap-1">
                      {c.is_shared === 1 && <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-violet-100 dark:bg-violet-950 text-violet-700 dark:text-violet-300">{ar ? 'مشترك' : 'shared'}</span>}
                      {isPrimary && <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300">{ar ? 'أساسية' : 'primary'}</span>}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
          {popupContainers.length > 0 && (
            <div className="flex gap-2 flex-wrap">
              <button
                onClick={() => { setBoxDetail(null); setContainerForm({ nameAr: '', nameEn: '', kind: 'CASH', provider: '', accountRef: '', currency: boxDetail.currency, openingBalance: '0', boxIds: [boxDetail.id] }); }}
                className="px-3 py-1.5 rounded bg-amber-500 text-slate-950 font-bold flex items-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" /> {ar ? 'أضف حاوية لهذه الخزنة' : 'Add container to this box'}
              </button>
              <button
                onClick={() => { setBoxDetail(null); setRecModal({ boxId: String(boxDetail.id), type: boxDetail.box_type === 'BANK' ? 'BANK_STATEMENT' : 'CASH_COUNT', actual: '', ref: '', notes: '' }); }}
                className="px-3 py-1.5 rounded bg-emerald-600 text-white font-bold flex items-center gap-1"
              >
                <Scale className="w-3.5 h-3.5" /> {ar ? 'جرد / مطابقة هذه الخزنة' : 'Count / reconcile this box'}
              </button>
            </div>
          )}
          {/* كل إجراءات الخزنة جوّه نافذتها — مفيش خروج لبرّه */}
          <div className="flex gap-2 flex-wrap">
            <button
              disabled={!detailFirstContainer}
              onClick={() => { setBoxDetail(null); setMoveModal({ containerId: String(detailFirstContainer!.id), kind: 'deposit', amount: '', counterAccountId: '', notes: '', cashBoxId: boxDetail.id }); }}
              className="px-3 py-1.5 rounded bg-emerald-600 text-white font-bold disabled:opacity-40"
            >
              {ar ? 'إيداع في حاوية' : 'Deposit'}
            </button>
            <button
              disabled={!detailFirstContainer}
              onClick={() => { setBoxDetail(null); setMoveModal({ containerId: String(detailFirstContainer!.id), kind: 'withdraw', amount: '', counterAccountId: '', notes: '', cashBoxId: boxDetail.id }); }}
              className="px-3 py-1.5 rounded bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold disabled:opacity-40"
            >
              {ar ? 'سحب من حاوية' : 'Withdraw'}
            </button>
            <button
              disabled={!detailFirstContainer}
              onClick={() => { setBoxDetail(null); setTransferModal({ from: String(detailFirstContainer!.id), to: activeContainers.find((c) => c.id !== detailFirstContainer!.id) ? String(activeContainers.find((c) => c.id !== detailFirstContainer!.id)!.id) : '', amount: '', fxRate: '', notes: '', fromCashBoxId: boxDetail.id }); }}
              className="px-3 py-1.5 rounded border font-bold flex items-center gap-1 disabled:opacity-40"
            >
              <ArrowLeftRight className="w-3.5 h-3.5" /> {ar ? 'تحويل بين حاويتين' : 'Transfer'}
            </button>
            <button
              disabled={!detailFirstContainer}
              onClick={() => { setBoxDetail(null); setProfitModal({ containerId: String(detailFirstContainer!.id), amount: '', recipient: '', reason: '', cashBoxId: boxDetail.id }); }}
              className="px-3 py-1.5 rounded bg-rose-600 text-white font-bold disabled:opacity-40"
            >
              {ar ? 'سحب أرباح' : 'Profit Withdrawal'}
            </button>
          </div>
          {!detailFirstContainer && <p className="text-slate-500">{ar ? 'أضف حاوية أولًا لتفعيل أزرار الإيداع والسحب والتحويل وسحب الأرباح.' : 'Add a container first to enable deposit, withdraw, transfer and profit buttons.'}</p>}
          <h4 className="font-extrabold text-sm border-t pt-3">{ar ? 'سجل الجرد والمطابقات لهذه الخزنة' : 'Reconciliations for this box'}</h4>
          {recs.filter((r) => r.cash_box_id === boxDetail.id).slice(0, 10).map((r) => (
            <div key={r.id} className="flex justify-between gap-2 text-[11px] bg-slate-50 dark:bg-slate-800/60 rounded-lg px-3 py-2">
              <span>{r.reconcile_date} • {r.reconcile_type === 'BANK_STATEMENT' ? (ar ? 'مطابقة بنكية' : 'Bank statement') : (ar ? 'جرد نقدي' : 'Cash count')}</span>
              <span className={`font-bold ${r.variance !== 0 ? 'text-rose-600' : 'text-emerald-600'}`}>{ar ? 'الفرق' : 'Var'}: {fmtMoney(r.variance, cur)}</span>
            </div>
          ))}
          {recs.filter((r) => r.cash_box_id === boxDetail.id).length === 0 && <p className="text-slate-500">{ar ? 'لا توجد مطابقات مسجلة بعد' : 'No reconciliations recorded yet'}</p>}
        </ModalShell>
      )}

      {/* --- Container detail popup: movements + actions --- */}
      {containerDetail && (
        <ModalShell title={`${containerDetail.code} — ${ar ? containerDetail.name_ar : containerDetail.name_en}`} onClose={() => setContainerDetail(null)} wide>
          <div className="grid grid-cols-2 gap-2">
            <div><span className="text-slate-500">{ar ? 'النوع: ' : 'Kind: '}</span><strong>{KIND_AR[containerDetail.kind] || containerDetail.kind}{containerDetail.provider ? ` (${PROVIDER_AR[containerDetail.provider] || containerDetail.provider})` : ''}</strong></div>
            <div><span className="text-slate-500">{ar ? 'العملة: ' : 'Currency: '}</span><strong>{containerDetail.currency}</strong></div>
            <div><span className="text-slate-500">{ar ? 'الرصيد الحالي: ' : 'Current balance: '}</span><strong className="text-emerald-600">{fmtMoney(containerDetail.balance, containerDetail.currency)}</strong></div>
            <div><span className="text-slate-500">{ar ? 'الحساب المحاسبي: ' : 'GL account: '}</span><strong>{containerDetail.account_code} — {containerDetail.account_name_ar}</strong></div>
            <div className="col-span-2"><span className="text-slate-500">{ar ? 'مرتبطة بخزن: ' : 'Linked to boxes: '}</span><strong>{containerDetail.boxes.map((b) => `${b.box_name_ar}${b.is_primary ? ' ★' : ''}`).join('، ') || '—'}</strong></div>
            {containerDetail.is_shared === 1 && <p className="col-span-2 text-violet-600 font-bold">{ar ? 'حاوية مشتركة — تظهر تحت كل خزنة مرتبطة بها، ولكل خزنة حصتها الخاصة من الرصيد؛ الإجمالي هو مجموع الحصص، ويُحسب مرة واحدة فقط في الإجمالي العام.' : 'Shared container — listed under every linked box, each box holding its own portion; the total is the sum of the portions, counted once in the grand total.'}</p>}
          </div>
          {/* Total = sum of per-box portions (migration 023) */}
          <div className="rounded-xl border-2 px-3 py-2.5" style={{ borderColor: '#c9a227', background: '#fffbeb' }}>
            <div className="flex justify-between gap-2">
              <span className="font-extrabold text-sm">{ar ? 'إجمالي الحاوية (مجموع الحصص)' : 'Container total (sum of portions)'}</span>
              <span className="font-mono font-black text-base text-emerald-700">{fmtMoney(containerDetail.balance, containerDetail.currency)}</span>
            </div>
            {(containerDetail.portions || []).map((p) => (
              <div key={p.box_id} className="flex justify-between gap-2 text-[12px] border-t border-amber-200/70 pt-1 mt-1">
                <span className="font-bold text-slate-700">{p.box_name_ar} <span className="text-slate-400">({p.box_code})</span></span>
                <span className="font-mono font-bold text-slate-900">{fmtMoney(p.balance, containerDetail.currency)}</span>
              </div>
            ))}
            {(containerDetail.portions || []).length === 0 && (
              <p className="text-slate-500 text-[11px] mt-1">{ar ? 'لا توجد حصص مسجلة لهذه الحاوية بعد.' : 'No portions recorded for this container yet.'}</p>
            )}
          </div>
          <div className="flex gap-2 flex-wrap">
            <button onClick={() => { setContainerDetail(null); setMoveModal({ containerId: String(containerDetail.id), kind: 'deposit', amount: '', counterAccountId: '', notes: '', cashBoxId: containerDetailBoxId ?? containerDetail.primary_box_id ?? null }); }} className="px-3 py-1.5 rounded bg-emerald-600 text-white font-bold">{ar ? 'إيداع' : 'Deposit'}</button>
            <button onClick={() => { setContainerDetail(null); setMoveModal({ containerId: String(containerDetail.id), kind: 'withdraw', amount: '', counterAccountId: '', notes: '', cashBoxId: containerDetailBoxId ?? containerDetail.primary_box_id ?? null }); }} className="px-3 py-1.5 rounded bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold">{ar ? 'سحب' : 'Withdraw'}</button>
            <button onClick={() => { setContainerDetail(null); setProfitModal({ containerId: String(containerDetail.id), amount: '', recipient: '', reason: '', cashBoxId: containerDetailBoxId ?? containerDetail.primary_box_id ?? null }); }} className="px-3 py-1.5 rounded bg-rose-600 text-white font-bold">{ar ? 'سحب أرباح' : 'Profit Withdrawal'}</button>
            <button onClick={() => { setContainerDetail(null); setTransferModal({ from: String(containerDetail.id), to: activeContainers.find((c) => c.id !== containerDetail.id) ? String(activeContainers.find((c) => c.id !== containerDetail.id)!.id) : '', amount: '', fxRate: '', notes: '', fromCashBoxId: containerDetailBoxId ?? containerDetail.primary_box_id ?? null }); }} className="px-3 py-1.5 rounded border font-bold flex items-center gap-1"><ArrowLeftRight className="w-3.5 h-3.5" /> {ar ? 'تحويل منها' : 'Transfer from'}</button>
            <button onClick={() => { setContainerDetail(null); setLinkModal({ containerId: String(containerDetail.id), boxId: boxes[0] ? String(boxes[0].id) : '' }); }} className="px-3 py-1.5 rounded border font-bold flex items-center gap-1"><Link2 className="w-3.5 h-3.5" /> {ar ? 'ربط بخزنة أخرى' : 'Link to another box'}</button>
          </div>
          <h4 className="font-extrabold text-sm border-t pt-3">{ar ? 'حركات الحاوية — جاية من فين ورايحة فين (20)' : 'Container Movements — from where / to where (20)'}</h4>
          <table className="w-full text-xs">
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {containerTxs(containerDetail.id).map((t) => (
                <tr key={t.id}>
                  <td className="p-2">
                    {TX_AR[t.tx_type] || t.tx_type} — {t.description}
                    {t.counter_name_ar && <span className="text-violet-600"> ⇄ {t.counter_name_ar}</span>}
                    <div className="text-[10px] text-slate-400">{t.created_at}{t.fx_rate ? ` • سعر ${t.fx_rate} (${t.fx_source})` : ''}</div>
                  </td>
                  <td className={`p-2 text-end font-mono font-bold ${t.signed_amount >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>{fmtMoney(t.signed_amount, t.currency)}</td>
                  <td className="p-2 text-end font-mono text-slate-500">{fmtMoney(t.balance_after, '')}</td>
                </tr>
              ))}
              {containerTxs(containerDetail.id).length === 0 && (
                <tr><td className="p-3 text-center text-slate-500">{ar ? 'لا توجد حركات بعد' : 'No movements yet'}</td></tr>
              )}
            </tbody>
          </table>
          <h4 className="font-extrabold text-sm border-t pt-3">{ar ? 'فك ربط عن خزنة' : 'Unlink from a box'}</h4>
          {containerDetail.boxes.filter((b) => !b.is_primary).map((b) => (
            <div key={b.box_id} className="flex justify-between items-center gap-2 bg-slate-50 dark:bg-slate-800/60 rounded-lg px-3 py-2">
              <span className="font-bold">{b.box_name_ar}</span>
              <button onClick={() => doUnlink(containerDetail.id, b.box_id)} className="px-2.5 py-1 rounded border font-bold flex items-center gap-1"><Unlink className="w-3.5 h-3.5" /> {ar ? 'فك الربط' : 'Unlink'}</button>
            </div>
          ))}
          {containerDetail.boxes.filter((b) => !b.is_primary).length === 0 && (
            <p className="text-slate-500">{ar ? 'لا توجد خزن إضافية لفك ربطها — الخزنة الأساسية (★) لا يمكن فك ربطها.' : 'No extra boxes to unlink — the primary box (★) cannot be unlinked.'}</p>
          )}
        </ModalShell>
      )}

      {/* --- Create container popup --- */}
      {containerForm && (
        <ModalShell title={ar ? 'إضافة حاوية جديدة' : 'Add New Container'} onClose={() => setContainerForm(null)} wide>
          <form onSubmit={doCreateContainer} className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>{ar ? 'الاسم بالعربية *' : 'Arabic name *'}</label>
                <input value={containerForm.nameAr} onChange={(e) => setContainerForm({ ...containerForm, nameAr: e.target.value })} className={inputCls} required placeholder={ar ? 'مثال: ماكينة فوري البوفيه' : 'e.g. Buffet Fawry Machine'} />
              </div>
              <div>
                <label className={labelCls}>{ar ? 'الاسم بالإنجليزية' : 'English name'}</label>
                <input value={containerForm.nameEn} onChange={(e) => setContainerForm({ ...containerForm, nameEn: e.target.value })} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>{ar ? 'نوع الحاوية *' : 'Container kind *'}</label>
                <select value={containerForm.kind} onChange={(e) => setContainerForm({ ...containerForm, kind: e.target.value, provider: e.target.value === 'INSTAPAY' ? 'INSTAPAY' : e.target.value === 'WALLET' ? containerForm.provider : '' })} className={inputCls}>
                  {CONTAINER_KINDS.map((k) => <option key={k} value={k}>{KIND_AR[k]}</option>)}
                </select>
              </div>
              <div>
                <label className={labelCls}>{ar ? 'العملة' : 'Currency'}</label>
                <input value={containerForm.currency} onChange={(e) => setContainerForm({ ...containerForm, currency: e.target.value.toUpperCase() })} className={inputCls} />
              </div>
              {(containerForm.kind === 'WALLET' || containerForm.kind === 'INSTAPAY') && (
                <div>
                  <label className={labelCls}>{ar ? 'مزود المحفظة *' : 'Wallet provider *'}</label>
                  <select value={containerForm.provider} onChange={(e) => setContainerForm({ ...containerForm, provider: e.target.value })} className={inputCls}>
                    {PROVIDERS.map((p) => <option key={p} value={p}>{p === '' ? (ar ? '— اختر المزود' : '— Select provider') : (PROVIDER_AR[p] || p)}</option>)}
                  </select>
                </div>
              )}
              <div>
                <label className={labelCls}>{ar ? 'رقم الحساب / المحفظة' : 'Account / wallet number'}</label>
                <input value={containerForm.accountRef} onChange={(e) => setContainerForm({ ...containerForm, accountRef: e.target.value })} className={inputCls} placeholder="0100xxxxxxx" />
              </div>
              <div>
                <label className={labelCls}>{ar ? 'الرصيد الافتتاحي' : 'Opening balance'}</label>
                <input type="number" step="0.01" min="0" value={containerForm.openingBalance} onChange={(e) => setContainerForm({ ...containerForm, openingBalance: e.target.value })} className={inputCls} />
                <p className="text-[11px] text-slate-500 mt-1">{ar ? 'إذا كان أكبر من صفر يُرحَّل قيد افتتاحي متوازن (مدين حساب الحاوية / دائن رأس المال).' : 'If above zero, a balanced opening journal is posted.'}</p>
              </div>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'الخزنة / الخزن التي تنتمي إليها *' : 'Box(es) it belongs to *'}</label>
              <div className="flex flex-wrap gap-2">
                {boxes.map((b) => {
                  const has = containerForm.boxIds.includes(b.id);
                  return (
                    <label key={b.id} className={`px-2.5 py-1.5 rounded-lg border cursor-pointer font-bold ${has ? 'bg-amber-500 text-slate-950 border-amber-500' : 'bg-white dark:bg-slate-800'}`}>
                      <input
                        type="checkbox"
                        checked={has}
                        onChange={() => setContainerForm({ ...containerForm, boxIds: has ? containerForm.boxIds.filter((x) => x !== b.id) : [...containerForm.boxIds, b.id] })}
                        className="hidden"
                      />
                      {ar ? b.name_ar : b.name_en}
                    </label>
                  );
                })}
              </div>
              <p className="text-[11px] text-slate-500 mt-1">
                {ar
                  ? 'اختر خزنة واحدة لحاوية عادية، أو أكثر لحاوية مشتركة (مثل إنستا باي) — الحاوية المشتركة تظهر تحت كل خزنة مرتبطة بها لكنها تُحسب مرة واحدة فقط في الإجمالي.'
                  : 'One box for a normal container, several for a shared one (e.g. InstaPay) — a shared container is listed under every linked box but counted once in totals.'}
              </p>
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setContainerForm(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button className="px-4 py-2 rounded bg-amber-500 text-slate-950 font-bold">{ar ? 'إنشاء الحاوية' : 'Create Container'}</button>
            </div>
          </form>
        </ModalShell>
      )}

      {/* --- Transfer between containers popup --- */}
      {transferModal && (
        <ModalShell title={ar ? 'تحويل بين حاويتين' : 'Transfer Between Containers'} onClose={() => setTransferModal(null)}>
          <form onSubmit={doTransfer} className="space-y-3">
            <div>
              <label className={labelCls}>{ar ? 'من حاوية' : 'From container'}</label>
              <select value={transferModal.from} onChange={(e) => setTransferModal({ ...transferModal, from: e.target.value })} className={inputCls}>
                {activeContainers.map((c) => <option key={c.id} value={c.id}>{ar ? c.name_ar : c.name_en} — {fmtMoney(c.balance, c.currency)}</option>)}
              </select>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'إلى حاوية' : 'To container'}</label>
              <select value={transferModal.to} onChange={(e) => setTransferModal({ ...transferModal, to: e.target.value })} className={inputCls}>
                {activeContainers.map((c) => <option key={c.id} value={c.id}>{ar ? c.name_ar : c.name_en} — {fmtMoney(c.balance, c.currency)}</option>)}
              </select>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'المبلغ' : 'Amount'}</label>
              <input type="number" step="0.01" min="0.01" value={transferModal.amount} onChange={(e) => setTransferModal({ ...transferModal, amount: e.target.value })} className={inputCls} required />
              {transferFrom && Number(transferModal.amount) > 0 && (
                <p className={`text-[11px] mt-1 font-bold ${Number(transferModal.amount) > transferFrom.balance ? 'text-rose-600' : 'text-emerald-600'}`}>
                  {Number(transferModal.amount) > transferFrom.balance
                    ? (ar ? 'المبلغ أكبر من الرصيد المتاح — لن يتم تنفيذ التحويل' : 'Amount exceeds available balance')
                    : (ar ? 'الرصيد بعد التحويل: ' : 'Balance after transfer: ') + fmtMoney(transferFrom.balance - Number(transferModal.amount), transferFrom.currency)}
                </p>
              )}
            </div>
            {crossCurrency && (
              <div>
                <label className={labelCls}>{ar ? `سعر الصرف اليدوي (${transferFrom.currency} ← ${transferTo!.currency}) — اختياري، وإلا يُستخدم آخر سعر مخزّن` : `Manual FX rate (${transferFrom.currency} → ${transferTo!.currency}) — optional, otherwise the last stored rate is used`}</label>
                <input type="number" step="0.000001" min="0" value={transferModal.fxRate} onChange={(e) => setTransferModal({ ...transferModal, fxRate: e.target.value })} className={inputCls} placeholder={ar ? 'اتركه فارغًا لاستخدام آخر سعر معروف' : 'Leave empty to use the last known rate'} />
              </div>
            )}
            <div>
              <label className={labelCls}>{ar ? 'ملاحظات' : 'Notes'}</label>
              <input value={transferModal.notes} onChange={(e) => setTransferModal({ ...transferModal, notes: e.target.value })} className={inputCls} />
            </div>
            <p className="text-[11px] text-slate-500">
              {ar
                ? 'يُرحَّل قيد يومية متوازن تلقائيًا، وتُسجَّل حركتان في سجل الحاويتين (من فين / رايحة فين). التحويل بين عملتين مختلفتين يستخدم آخر سعر صرف مخزّن ويُسجَّل السعر في الحركة.'
                : 'A balanced journal entry is posted automatically and both container logs are updated. Cross-currency transfers use the last stored FX rate, recorded on the movement.'}
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setTransferModal(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button disabled={!transferModal.amount || Number(transferModal.amount) <= 0 || transferModal.from === transferModal.to} className="px-4 py-2 rounded bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold disabled:opacity-40">{ar ? 'تنفيذ التحويل' : 'Transfer'}</button>
            </div>
          </form>
        </ModalShell>
      )}

      {/* --- Profit withdrawal popup --- */}
      {profitModal && (
        <ModalShell title={ar ? 'سحب أرباح' : 'Profit Withdrawal'} onClose={() => setProfitModal(null)}>
          <form onSubmit={doProfit} className="space-y-3">
            <div>
              <label className={labelCls}>{ar ? 'من حاوية' : 'From container'}</label>
              <select value={profitModal.containerId} onChange={(e) => setProfitModal({ ...profitModal, containerId: e.target.value })} className={inputCls}>
                {activeContainers.map((c) => <option key={c.id} value={c.id}>{ar ? c.name_ar : c.name_en} — {fmtMoney(c.balance, c.currency)}</option>)}
              </select>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'المبلغ' : 'Amount'}</label>
              <input type="number" step="0.01" min="0.01" value={profitModal.amount} onChange={(e) => setProfitModal({ ...profitModal, amount: e.target.value })} className={inputCls} required />
              {profitContainer && Number(profitModal.amount) > 0 && (
                <p className={`text-[11px] mt-1 font-bold ${Number(profitModal.amount) > profitContainer.balance ? 'text-rose-600' : 'text-emerald-600'}`}>
                  {Number(profitModal.amount) > profitContainer.balance
                    ? (ar ? 'المبلغ أكبر من رصيد الحاوية' : 'Amount exceeds container balance')
                    : (ar ? 'الرصيد بعد السحب: ' : 'Balance after withdrawal: ') + fmtMoney(profitContainer.balance - Number(profitModal.amount), profitContainer.currency)}
                </p>
              )}
            </div>
            <div>
              <label className={labelCls}>{ar ? 'المستلم (المالك) *' : 'Recipient (owner) *'}</label>
              <input value={profitModal.recipient} onChange={(e) => setProfitModal({ ...profitModal, recipient: e.target.value })} className={inputCls} required placeholder={ar ? 'اسم المالك' : 'Owner name'} />
            </div>
            <div>
              <label className={labelCls}>{ar ? 'السبب *' : 'Reason *'}</label>
              <input value={profitModal.reason} onChange={(e) => setProfitModal({ ...profitModal, reason: e.target.value })} className={inputCls} required placeholder={ar ? 'مثال: سحب أرباح شهر نوفمبر' : 'e.g. November profit withdrawal'} />
            </div>
            <p className="text-[11px] text-slate-500">
              {ar
                ? 'يُرحَّل قيد متوازن: مدين مسحوبات الأرباح (3201) / دائن حساب الحاوية، ويقل رصيد الحاوية فورًا ويظهر في السجل والإجمالي.'
                : 'A balanced entry is posted: debit Owner Drawings (3201) / credit the container account; the container balance drops immediately and shows in the log and totals.'}
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setProfitModal(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button className="px-4 py-2 rounded bg-rose-600 text-white font-bold">{ar ? 'تنفيذ سحب الأرباح' : 'Withdraw Profit'}</button>
            </div>
          </form>
        </ModalShell>
      )}

      {/* --- Deposit / withdraw popup --- */}
      {moveModal && (
        <ModalShell title={moveModal.kind === 'deposit' ? (ar ? 'إيداع في حاوية' : 'Deposit into Container') : (ar ? 'سحب من حاوية' : 'Withdraw from Container')} onClose={() => setMoveModal(null)}>
          <form onSubmit={doMove} className="space-y-3">
            <div>
              <label className={labelCls}>{ar ? 'الحاوية' : 'Container'}</label>
              <select value={moveModal.containerId} onChange={(e) => setMoveModal({ ...moveModal, containerId: e.target.value })} className={inputCls}>
                {activeContainers.map((c) => <option key={c.id} value={c.id}>{ar ? c.name_ar : c.name_en} — {fmtMoney(c.balance, c.currency)}</option>)}
              </select>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'المبلغ' : 'Amount'}</label>
              <input type="number" step="0.01" min="0.01" value={moveModal.amount} onChange={(e) => setMoveModal({ ...moveModal, amount: e.target.value })} className={inputCls} required />
            </div>
            {moveModal.kind === 'withdraw' && (
              <div>
                <label className={labelCls}>{ar ? 'الحساب المقابل (إلى أين تذهب الفلوس؟) *' : 'Counter account (where does the money go?) *'}</label>
                <select value={moveModal.counterAccountId} onChange={(e) => setMoveModal({ ...moveModal, counterAccountId: e.target.value })} className={inputCls}>
                  <option value="">{ar ? '— اختر الحساب' : '— Select account'}</option>
                  {accounts.map((a) => <option key={a.id} value={a.id}>{a.code} — {a.name_ar} ({a.account_type})</option>)}
                </select>
              </div>
            )}
            <div>
              <label className={labelCls}>{ar ? 'ملاحظات' : 'Notes'}</label>
              <input value={moveModal.notes} onChange={(e) => setMoveModal({ ...moveModal, notes: e.target.value })} className={inputCls} />
            </div>
            <p className="text-[11px] text-slate-500">
              {moveModal.kind === 'deposit'
                ? (ar ? 'الإيداع قيد متوازن: مدين حساب الحاوية / دائن رأس المال (إيداع من المالك).' : 'Deposit posts: debit container account / credit capital (owner injection).')
                : (ar ? 'السحب قيد متوازن: مدين الحساب المقابل الذي تختاره / دائن حساب الحاوية.' : 'Withdrawal posts: debit the counter account you choose / credit the container account.')}
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setMoveModal(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button className={`px-4 py-2 rounded font-bold ${moveModal.kind === 'deposit' ? 'bg-emerald-600 text-white' : 'bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950'}`}>{moveModal.kind === 'deposit' ? (ar ? 'تنفيذ الإيداع' : 'Deposit') : (ar ? 'تنفيذ السحب' : 'Withdraw')}</button>
            </div>
          </form>
        </ModalShell>
      )}

      {/* --- Link container to another box popup --- */}
      {linkModal && (
        <ModalShell title={ar ? 'ربط الحاوية بخزنة أخرى' : 'Link Container to Another Box'} onClose={() => setLinkModal(null)}>
          <form onSubmit={doLink} className="space-y-3">
            <div>
              <label className={labelCls}>{ar ? 'الخزنة' : 'Box'}</label>
              <select value={linkModal.boxId} onChange={(e) => setLinkModal({ ...linkModal, boxId: e.target.value })} className={inputCls}>
                {boxes.map((b) => <option key={b.id} value={b.id}>{ar ? b.name_ar : b.name_en} ({b.code})</option>)}
              </select>
            </div>
            <p className="text-[11px] text-slate-500">
              {ar
                ? 'بعد الربط تظهر الحاوية تحت هذه الخزنة أيضًا، وتصبح مشتركة — لكنها تُحسب مرة واحدة فقط في الإجمالي مهما ارتبطت بعدة خزن.'
                : 'After linking, the container appears under this box too and becomes shared — but it is still counted once in totals.'}
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setLinkModal(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button className="px-4 py-2 rounded bg-amber-500 text-slate-950 font-bold">{ar ? 'ربط الحاوية' : 'Link Container'}</button>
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
            <p className="text-[11px] text-slate-500">{ar ? 'يتم حفظ المطابقة بسجلها — ولا يتم تعديل رصيد الخزينة تلقائيًا؛ أي فرق يُعالج بقيد تسوية من المحاسب.' : 'The reconciliation is saved — the box balance is not changed automatically.'}</p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setRecModal(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button className="px-4 py-2 rounded bg-emerald-600 text-white font-bold">{ar ? 'تسجيل المطابقة' : 'Record Reconciliation'}</button>
            </div>
          </form>
        </ModalShell>
      )}

      {/* --- Create box popup (simple) --- */}
      {boxForm && (
        <ModalShell title={ar ? 'إضافة خزنة جديدة' : 'Add New Cash Box'} onClose={() => setBoxForm(null)} wide>
          <form onSubmit={doCreateBox} className="space-y-3">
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
                <input value={boxForm.code} onChange={(e) => setBoxForm({ ...boxForm, code: e.target.value.toUpperCase() })} className={inputCls} required placeholder="CB-..." />
              </div>
              <div>
                <label className={labelCls}>{ar ? 'النوع *' : 'Kind *'}</label>
                <select value={boxForm.kind} onChange={(e) => setBoxForm({ ...boxForm, kind: e.target.value as typeof boxForm.kind, provider: e.target.value === 'WALLET' ? boxForm.provider : '' })} className={inputCls}>
                  <option value="CASH">{ar ? 'خزينة نقدية' : 'Cash box'}</option>
                  <option value="BANK">{ar ? 'حساب بنكي' : 'Bank account'}</option>
                  <option value="WALLET">{ar ? 'محفظة إلكترونية' : 'E-wallet'}</option>
                  <option value="POS_SETTLEMENT">{ar ? 'تسوية بطاقات' : 'Card settlement'}</option>
                </select>
              </div>
              <div>
                <label className={labelCls}>{ar ? 'الخزينة الأب (للخزينة الفرعية)' : 'Parent box (for a sub-box)'}</label>
                <select value={boxForm.parentBoxId} onChange={(e) => setBoxForm({ ...boxForm, parentBoxId: e.target.value })} className={inputCls}>
                  <option value="">{ar ? '— بدون أب (خزينة رئيسية)' : '— No parent (main box)'}</option>
                  {boxes.filter((r) => r.parent_box_id === null).map((r) => <option key={r.id} value={r.id}>{r.name_ar} ({r.code})</option>)}
                </select>
              </div>
              <div>
                <label className={labelCls}>{ar ? 'القسم' : 'Department'}</label>
                <select value={boxForm.department} onChange={(e) => setBoxForm({ ...boxForm, department: e.target.value })} className={inputCls}>
                  <option value="">{ar ? '— بدون قسم' : '— No department'}</option>
                  {DEPARTMENTS.map((d) => <option key={d} value={d}>{DEPT_AR[d]}</option>)}
                </select>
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
                <label className={labelCls}>{ar ? 'العملة' : 'Currency'}</label>
                <input value={boxForm.currency} onChange={(e) => setBoxForm({ ...boxForm, currency: e.target.value.toUpperCase() })} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>{ar ? 'الرصيد الافتتاحي' : 'Opening balance'}</label>
                <input type="number" step="0.01" min="0" value={boxForm.openingBalance} onChange={(e) => setBoxForm({ ...boxForm, openingBalance: e.target.value })} className={inputCls} />
              </div>
            </div>
            <p className="text-[11px] text-slate-500">{ar ? 'بعد إنشاء الخزنة، أضف لها حاويات من زر «حاوية جديدة» — الخزنة نفسها مجموعة حاويات.' : 'After creating the box, add containers to it from “New Container” — a box is a group of containers.'}</p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setBoxForm(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button className="px-4 py-2 rounded bg-amber-500 text-slate-950 font-bold">{ar ? 'إنشاء الخزنة' : 'Create Box'}</button>
            </div>
          </form>
        </ModalShell>
      )}

      {/* --- FX manual edit popup (same rules as payment FX override) --- */}
      {fxEdit && (
        <ModalShell title={ar ? `تعديل سعر صرف ${fxEdit.from} مقابل ${fxBase || cur}` : `Edit ${fxEdit.from} → ${fxBase || cur} rate`} onClose={() => setFxEdit(null)}>
          <form onSubmit={doSaveFxRate} className="space-y-3">
            <div>
              <label className={labelCls}>{ar ? `السعر الجديد — 1 ${fxEdit.from} = ؟ ${fxBase || cur}` : `New rate — 1 ${fxEdit.from} = ? ${fxBase || cur}`}</label>
              <input type="number" step="0.000001" min="0" value={fxEdit.rate} onChange={(e) => setFxEdit({ ...fxEdit, rate: e.target.value })} className={inputCls} required autoFocus placeholder={fxEdit.lastKnown !== null ? String(fxEdit.lastKnown) : ''} />
            </div>
            {fxEdit.lastKnown !== null ? (
              <p className="text-[11px] text-slate-500">
                {ar ? `آخر سعر معروف: ${fxEdit.lastKnown} — النطاق المقبول من ${(fxEdit.lastKnown * 0.2).toFixed(4)} إلى ${(fxEdit.lastKnown * 5).toFixed(4)}. خارج النطاق يُرفض.` : `Last known rate: ${fxEdit.lastKnown} — accepted range ${(fxEdit.lastKnown * 0.2).toFixed(4)} to ${(fxEdit.lastKnown * 5).toFixed(4)}. Outside it is refused.`}
              </p>
            ) : (
              <p className="text-[11px] text-slate-500">{ar ? 'لا يوجد سعر مرجعي مخزّن — سيحاول السيرفر جلب سعر مباشر كمرجع، وإن تعذّر سيرفض التعديل حتى تُحدَّث الأسعار.' : 'No stored reference rate — the server will try a live rate as reference, and refuse the edit if that fails until rates are refreshed.'}</p>
            )}
            <p className="text-[11px] text-slate-500">{ar ? 'يُحفظ كمعدل يدوي (MANUAL) ويُستخدم في التحويلات والدفعات الجديدة فقط — الدفعات القديمة تحتفظ بالسعر المجمّد وقتها.' : 'Saved as a manual (MANUAL) rate, used only for new conversions and payments — old payments keep the rate frozen at their time.'}</p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setFxEdit(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button className="px-4 py-2 rounded bg-amber-500 text-slate-950 font-bold">{ar ? 'حفظ السعر اليدوي' : 'Save manual rate'}</button>
            </div>
          </form>
        </ModalShell>
      )}

      {/* --- All container movements popup: filters + numbered pages + CSV --- */}
      {showAllTx && (
        <ModalShell title={ar ? 'كل حركات الحاويات — جاية من فين ورايحة فين' : 'All Container Movements — where money came from and went to'} onClose={() => setShowAllTx(false)} wide>
          <div className="flex flex-wrap gap-2">
            <select value={txFilterContainer} onChange={(e) => setTxFilterContainer(e.target.value)} className={inputCls} style={{ width: 'auto' }}>
              <option value="">{ar ? 'كل الحاويات' : 'All containers'}</option>
              {activeContainers.map((c) => <option key={c.id} value={c.id}>{ar ? c.name_ar : c.name_en} ({c.code})</option>)}
            </select>
            <select value={txFilterType} onChange={(e) => setTxFilterType(e.target.value)} className={inputCls} style={{ width: 'auto' }}>
              <option value="">{ar ? 'كل الأنواع' : 'All types'}</option>
              {Object.keys(TX_AR).map((k) => <option key={k} value={k}>{TX_AR[k]}</option>)}
            </select>
            <button onClick={() => exportCtxCsv(filteredCtxs)} className="ms-auto px-2.5 py-1.5 rounded border font-bold flex items-center gap-1"><Download className="w-3.5 h-3.5" /> CSV</button>
          </div>
          <table className="w-full text-xs">
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {pageCtxs.map((t) => (
                <tr key={t.id}>
                  <td className="p-2 font-semibold">{t.container_name_ar}</td>
                  <td className="p-2">
                    {TX_AR[t.tx_type] || t.tx_type} — {t.description}
                    {t.counter_name_ar && <span className="text-violet-600"> ⇄ {t.counter_name_ar}</span>}
                    <div className="text-[10px] text-slate-400">{t.created_at}{t.user_name ? ` • ${t.user_name}` : ''}{t.fx_rate ? ` • سعر ${t.fx_rate} (${t.fx_source})` : ''}</div>
                  </td>
                  <td className={`p-2 text-end font-mono font-bold ${t.signed_amount >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>{fmtMoney(t.signed_amount, t.currency)}</td>
                </tr>
              ))}
              {filteredCtxs.length === 0 && (
                <tr><td className="p-4 text-center text-slate-500" colSpan={3}>{ar ? 'لا توجد حركات مطابقة للفلاتر' : 'No movements match the filters'}</td></tr>
              )}
            </tbody>
          </table>
          <Pagination page={allTxPager.page} totalPages={allTxPager.totalPages} onPage={allTxPager.setPage} total={filteredCtxs.length} perPage={ctxPerPage} lang={lang} />
        </ModalShell>
      )}
    </div>
  );
};
