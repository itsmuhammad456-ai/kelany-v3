import React, { useEffect, useMemo, useRef, useState } from 'react';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import { Wallet, ArrowLeftRight, ArrowUpDown, ChevronDown, Scale, X, Plus, Eye, Download, Landmark, Banknote, CreditCard, Pencil, Smartphone, Boxes, TrendingDown, Link2, Unlink, AlertTriangle, CheckCircle2, Loader2 } from 'lucide-react';
import type { HotelProperty, Lang } from '../types';
import { apiFetch, ApiError } from '../lib/api';
import { fmtMoney } from '../i18n';
import { Pagination, paginate, usePagination, useViewportPerPage } from '../components/Pagination';
import { downloadCsv } from '../lib/csv';
import { errMessage } from '../lib/errors';

// ===== Cash & Banks — treasury hierarchy (هرمية الخزينة) =====
// Muhammad 2026-12-29: the main treasury (CB-MAIN) is a MOTHER —
// aggregate + display ONLY. No collection, deposit, withdrawal,
// transfer, reconciliation or new container ever targets the mother;
// a movement is recorded once in its container's portion inside a
// department safe and only REFLECTS in the mother's total. Inside
// the mother sit the department safes (استقبال/بوفيه/لاندري/رحلات/
// إدارة…); each safe holds its containers grouped by payment method
// + currency (نقدي EGP, تحويل بنكي/إنستاباي EGP, محفظة EGP…), a bank
// container carries its account number and a wallet its wallet
// number. A shared container is ONE row: each safe shows only its
// own PORTION, the container total is the sum of portions, counted
// exactly once in the mother. An extra container choice at payment
// time appears ONLY when several containers share method+currency.
// Currencies are never mixed. Everything is managed through popups.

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
// Container kind -> the payment METHOD it collects for. Bank and
// InstaPay are ONE method («تحويل بنكي / إنستاباي»); Fawry is its
// own; the e-wallet is one method whose linked wallets are chosen
// inside it only when there is more than one.
const METHOD_AR: Record<string, string> = {
  CASH: 'سداد نقدي', BANK: 'تحويل بنكي / إنستاباي', INSTAPAY: 'تحويل بنكي / إنستاباي',
  WALLET: 'محفظة إلكترونية', FAWRY: 'فوري', OTHER: 'أخرى'
};
const methodLabel = (kind: string, provider?: string) =>
  kind === 'WALLET' && provider ? `${METHOD_AR.WALLET} (${PROVIDER_AR[provider] || provider})` : (METHOD_AR[kind] || KIND_AR[kind] || kind);
const accountRefLabel = (kind: string, ar: boolean) =>
  kind === 'BANK' ? (ar ? 'رقم الحساب البنكي *' : 'Bank account number *')
    : kind === 'WALLET' || kind === 'INSTAPAY' ? (ar ? 'رقم المحفظة *' : 'Wallet number *')
      : (ar ? 'رقم الحساب / المحفظة' : 'Account / wallet number');
const needsAccountRef = (kind: string) => kind === 'BANK' || kind === 'WALLET' || kind === 'INSTAPAY';
const TX_AR: Record<string, string> = {
  OPENING: 'رصيد افتتاحي', DEPOSIT: 'إيداع', WITHDRAWAL: 'سحب', TRANSFER_IN: 'تحويل وارد', TRANSFER_OUT: 'تحويل صادر', PROFIT_WITHDRAWAL: 'سحب أرباح', ADJUSTMENT: 'تسوية'
};

const inputCls = 'w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800';
const labelCls = 'block font-bold mb-1 text-slate-600 dark:text-slate-300';

function ModalShell({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className="fixed inset-0 bg-black/55 backdrop-blur-xs z-50 flex items-center justify-center p-4">
      <div className={`bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full ${wide ? 'max-w-2xl' : 'max-w-lg'} max-h-[94dvh] flex flex-col shadow-2xl`}>
        <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h3 className="font-extrabold text-base text-slate-900 dark:text-white">{title}</h3>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-5 h-5" /></button>
        </div>
        <div className="p-4 overflow-y-auto space-y-2 text-xs flex-1">{children}</div>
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

// ===== Transfer between containers — two-column popup =====
// "مسار التحويل" (route) on one side, live "معاينة التنفيذ" (execution
// preview) on the other. The preview endpoint
// POST /api/cash/containers/transfer/preview is the authority; while it
// is not deployed yet the same preview is computed locally from the
// page's own portion balances + stored FX rates (flagged `local`) so
// the window stays fully usable and testable. Balances shown are always
// the PORTION in the chosen box — never the container's full total.
type TransferPreviewIssue = { code: string; message: string; maxAvailable?: number };
type TransferPreviewSide = {
  containerId: number; containerCode: string; nameAr: string; currency: string;
  boxId: number; boxCode: string; boxName: string; balanceBefore: number; balanceAfter: number;
};
type TransferCover = { needed: number; legs: Array<{ boxId: number; boxCode: string; boxName: string; amount: number }> };
type TransferPreview = {
  from: TransferPreviewSide; to: TransferPreviewSide;
  amount: number; amountConverted: number; fxRate: number | null; fxSource: string; fxRateAt: string | null;
  boxTotalsBefore: Array<{ boxCode: string; total: number }>;
  boxTotalsAfter: Array<{ boxCode: string; total: number }>;
  grandTotalUnchanged: boolean;
  cover: TransferCover | null;
  issues: TransferPreviewIssue[]; warnings: TransferPreviewIssue[]; canExecute: boolean;
  local?: boolean;
};
type TransferSuccess = {
  journalNumber: number | string; fromName: string; fromBoxName: string; fromAfter: number; fromCurrency: string;
  toName: string; toBoxName: string; toAfter: number; toCurrency: string; converted: number | null;
  cover: TransferCover | null;
};

const QUICK_AMOUNTS = [5, 10, 20, 50, 100, 200, 500];
const round2 = (v: number) => Math.round(v * 100) / 100;
// FX rates below 1 need more decimals — round2 would show 0.0037 as 0.
const fmtRate = (v: number) => (v >= 1 ? String(round2(v)) : v.toFixed(4).replace(/0+$/, '').replace(/\.$/, '') || '0');

function TransferModal({ initial, containers, boxes, totals, fxRates, baseCurrency, ar, onClose, onDone, flash, portionOf, boxTotalBase }: {
  initial: { from: string; to: string; amount: string; fxRate: string; notes: string; fromCashBoxId: number | null; toCashBoxId: number | null; autoCover: boolean };
  containers: CashContainer[]; boxes: CashBox[]; totals: ContainerTotals | null;
  fxRates: FxRateRow[]; baseCurrency: string; ar: boolean;
  onClose: () => void; onDone: () => void; flash: (text: string, kind?: 'ok' | 'err') => void;
  portionOf: (c: CashContainer, boxId: number) => number;
  boxTotalBase: (boxId: number) => number;
}) {
  const activeContainers = useMemo(() => containers.filter((c) => c.is_active === 1), [containers]);
  const containerById = (id: string) => activeContainers.find((c) => c.id === Number(id));
  const boxById = (id: number | null | undefined) => boxes.find((b) => b.id === id);
  // A container's box defaults to the box the user acted in (when it is
  // linked there), else its primary box, else its first linked box.
  const defaultBoxId = (c: CashContainer | undefined, preferred: number | null): number | null => {
    if (!c) return null;
    if (preferred && c.boxes.some((b) => b.box_id === preferred)) return preferred;
    const prim = c.boxes.find((b) => b.is_primary === 1);
    return prim ? prim.box_id : (c.boxes[0]?.box_id ?? c.primary_box_id ?? null);
  };
  const [fromId, setFromId] = useState(initial.from);
  const [toId, setToId] = useState(initial.to);
  const [fromBoxId, setFromBoxId] = useState<number | null>(() => defaultBoxId(containerById(initial.from), initial.fromCashBoxId));
  const [toBoxId, setToBoxId] = useState<number | null>(() => defaultBoxId(containerById(initial.to), initial.toCashBoxId));
  const [amount, setAmount] = useState(initial.amount);
  const [fxRate, setFxRate] = useState(initial.fxRate);
  const [notes, setNotes] = useState(initial.notes);
  const [autoCover, setAutoCover] = useState(initial.autoCover);
  const [preview, setPreview] = useState<TransferPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  // On mobile the preview details collapse behind a toggle so the whole
  // window fits without internal scrolling; the summary stays visible.
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [execError, setExecError] = useState<string | null>(null);
  const [success, setSuccess] = useState<TransferSuccess | null>(null);

  const fromC = containerById(fromId);
  const toC = containerById(toId);
  const crossCurrency = !!fromC && !!toC && fromC.currency !== toC.currency;
  const fromPortion = fromC && fromBoxId ? portionOf(fromC, fromBoxId) : 0;

  // Stored FX rate for a pair (rows are stored vs the base currency, so
  // the inverse row is used when the direct pair is not stored).
  const storedRate = (fromCur: string, toCur: string): { rate: number; at: string | null; manual: boolean } | null => {
    if (fromCur === toCur) return { rate: 1, at: null, manual: false };
    const direct = fxRates.find((r) => r.from === fromCur && r.to === toCur && r.rate);
    if (direct?.rate) return { rate: direct.rate, at: direct.fetchedAt, manual: !!direct.isManual };
    const inv = fxRates.find((r) => r.from === toCur && r.to === fromCur && r.rate);
    if (inv?.rate) return { rate: 1 / inv.rate, at: inv.fetchedAt, manual: !!inv.isManual };
    return null;
  };
  const storedPair = crossCurrency && fromC && toC ? storedRate(fromC.currency, toC.currency) : null;
  const fxBounds = storedPair ? { min: fmtRate(0.2 * storedPair.rate), max: fmtRate(5 * storedPair.rate) } : null;

  // Local preview — same shape/rules as the server contract, computed
  // from the page's own data. Used while the preview endpoint is not
  // deployed yet (404) and as a fallback if the preview call fails.
  const buildLocalPreview = (): TransferPreview | null => {
    if (!fromC || !toC) return null;
    const issues: TransferPreviewIssue[] = [];
    const amt = Number(amount);
    const fromBox = fromBoxId ?? defaultBoxId(fromC, null);
    const toBox = toBoxId ?? defaultBoxId(toC, null);
    const fromBal = fromBox ? portionOf(fromC, fromBox) : 0;
    const toBal = toBox ? portionOf(toC, toBox) : 0;
    const side = (c: CashContainer, boxId: number | null, before: number, after: number): TransferPreviewSide => ({
      containerId: c.id, containerCode: c.code, nameAr: c.name_ar, currency: c.currency,
      boxId: boxId ?? 0, boxCode: boxById(boxId)?.code ?? '', boxName: boxById(boxId)?.name_ar ?? '',
      balanceBefore: before, balanceAfter: after
    });
    if (!Number.isFinite(amt) || amt <= 0) {
      issues.push({ code: 'AMOUNT_INVALID', message: ar ? 'أدخل مبلغًا أكبر من صفر' : 'Enter an amount greater than zero' });
    }
    if (fromId === toId) {
      issues.push({ code: 'SAME_CONTAINER', message: ar ? 'حاويتا المصدر والوجهة متطابقتان — اختر حاويتين مختلفتين' : 'Source and destination containers are the same' });
    }
    const cross = fromC.currency !== toC.currency;
    let rate: number | null = null;
    let source = 'same-currency';
    let rateAt: string | null = null;
    let converted = amt;
    if (cross) {
      const stored = storedRate(fromC.currency, toC.currency);
      const manual = fxRate.trim() ? Number(fxRate) : NaN;
      if (Number.isFinite(manual) && manual > 0) {
        rate = manual;
        source = 'manual';
        if (stored && (manual < 0.2 * stored.rate || manual > 5 * stored.rate)) {
          issues.push({
            code: 'FX_RATE_OUT_OF_RANGE',
            message: ar
              ? `السعر اليدوي خارج الحدود المسموح بها (${fmtRate(0.2 * stored.rate)} – ${fmtRate(5 * stored.rate)} ${toC.currency} لكل 1 ${fromC.currency})`
              : `Manual rate is outside the allowed range`
          });
        }
      } else if (stored) {
        rate = stored.rate;
        source = stored.manual ? 'manual' : 'stored';
        rateAt = stored.at;
      } else {
        issues.push({
          code: 'FX_RATE_UNKNOWN',
          message: ar ? `لا يوجد سعر صرف معروف من ${fromC.currency} إلى ${toC.currency} — حدّث الأسعار أو أدخل سعرًا يدويًا` : `No known FX rate from ${fromC.currency} to ${toC.currency}`
        });
      }
      if (rate) converted = round2(amt * rate);
    } else {
      rate = 1;
    }
    // Auto-cover: draw the shortfall from the same container in other boxes.
    let cover: TransferCover | null = null;
    const shortfall = round2(amt - fromBal);
    if (amt > 0 && shortfall > 0) {
      if (autoCover) {
        const legs: TransferCover['legs'] = [];
        let remaining = shortfall;
        (fromC.portions || [])
          .filter((p) => p.box_id !== fromBox && p.balance > 0)
          .sort((a, b) => a.box_code.localeCompare(b.box_code))
          .forEach((p) => {
            if (remaining <= 0) return;
            const take = Math.min(round2(p.balance), remaining);
            legs.push({ boxId: p.box_id, boxCode: p.box_code, boxName: p.box_name_ar, amount: take });
            remaining = round2(remaining - take);
          });
        const covered = legs.reduce((s, l) => s + l.amount, 0);
        if (remaining <= 0) {
          cover = { needed: shortfall, legs };
        } else {
          issues.push({
            code: 'INSUFFICIENT_PORTION',
            message: ar
              ? `الرصيد المتاح في ${boxById(fromBox)?.name_ar ?? ''} هو ${fmtMoney(fromBal, fromC.currency)} فقط، وحتى مع التغطية من الخزن الأخرى المتاح ${fmtMoney(round2(fromBal + covered), fromC.currency)}`
              : 'Insufficient portion balance, even with auto-cover',
            maxAvailable: round2(fromBal + covered)
          });
        }
      } else {
        issues.push({
          code: 'INSUFFICIENT_PORTION',
          message: ar
            ? `الرصيد المتاح في ${boxById(fromBox)?.name_ar ?? ''} هو ${fmtMoney(fromBal, fromC.currency)} فقط`
            : 'Insufficient portion balance',
          maxAvailable: fromBal
        });
      }
    }
    // Box totals in base currency, valued the way the Cash page values
    // them: foreign balances at the latest STORED rate only — never at
    // the transfer rate. A manual rate decides how much destination
    // currency arrives, not the value of the balances.
    const baseValue = (v: number, ccy: string): number | null => {
      if (ccy === baseCurrency) return v;
      const s = storedRate(ccy, baseCurrency);
      return s ? round2(v * s.rate) : null;
    };
    const takenFromMain = Math.min(Math.max(amt, 0), fromBal);
    const affectedBoxIds = [...new Set([fromBox, toBox, ...(cover?.legs.map((l) => l.boxId) || [])].filter((x): x is number => x != null))];
    const boxTotalsBefore = affectedBoxIds.map((id) => ({ boxCode: boxById(id)?.code ?? '', total: round2(boxTotalBase(id)) }));
    const boxTotalsAfter = affectedBoxIds.map((id) => {
      let after = boxTotalBase(id);
      if (id === fromBox) {
        const out = baseValue(takenFromMain, fromC.currency);
        if (out !== null) after -= out;
      }
      if (cover) {
        cover.legs.forEach((l) => {
          if (l.boxId === id) {
            const out = baseValue(l.amount, fromC.currency);
            if (out !== null) after -= out;
          }
        });
      }
      if (id === toBox) {
        const inn = baseValue(converted, toC.currency);
        if (inn !== null) after += inn;
      }
      return { boxCode: boxById(id)?.code ?? '', total: round2(after) };
    });
    const totalBefore = round2(boxTotalsBefore.reduce((s, t) => s + t.total, 0));
    const totalAfter = round2(boxTotalsAfter.reduce((s, t) => s + t.total, 0));
    const warnings: TransferPreviewIssue[] = [];
    if (cross && source === 'manual' && storedPair && rate !== null && rate !== storedPair.rate && totalAfter !== totalBefore) {
      warnings.push({
        code: 'MANUAL_RATE_TOTAL_SHIFT',
        message: ar
          ? `السعر اليدوي (${rate}) يختلف عن آخر سعر مخزّن (${storedPair.rate}) — إجمالي صفحة الخزائن سيتغير بمقدار ${totalAfter - totalBefore > 0 ? '+' : ''}${round2(totalAfter - totalBefore)} ${baseCurrency} بعد التنفيذ`
          : `Manual rate (${rate}) differs from the last stored rate (${storedPair.rate}) — the Cash page total will move by ${round2(totalAfter - totalBefore)} ${baseCurrency}`
      });
    }
    return {
      from: side(fromC, fromBox, fromBal, round2(Math.max(fromBal - amt, 0))),
      to: side(toC, toBox, toBal, round2(toBal + (Number.isFinite(converted) ? converted : 0))),
      amount: amt, amountConverted: Number.isFinite(converted) ? converted : amt,
      fxRate: rate, fxSource: source, fxRateAt: rateAt,
      boxTotalsBefore, boxTotalsAfter,
      grandTotalUnchanged: totalBefore === totalAfter,
      cover, issues, warnings, canExecute: issues.length === 0, local: true
    };
  };

  // Live preview: debounce ~400ms on every change; the server endpoint
  // is the authority, the local preview is the fallback.
  const localPreviewRef = useRef(buildLocalPreview);
  localPreviewRef.current = buildLocalPreview;
  const reqSeq = useRef(0);
  useEffect(() => {
    const amt = Number(amount);
    if (!fromC || !toC) {
      setPreview(null);
      setPreviewLoading(false);
      return;
    }
    if (!Number.isFinite(amt) || amt <= 0 || fromId === toId) {
      const lp = localPreviewRef.current();
      if (lp) setPreview(lp);
      setPreviewLoading(false);
      setPreviewError(null);
      return;
    }
    setPreviewLoading(true);
    const mySeq = ++reqSeq.current;
    const t = setTimeout(() => {
      apiFetch<TransferPreview>('/api/cash/containers/transfer/preview', {
        method: 'POST',
        body: JSON.stringify({
          fromContainerId: Number(fromId),
          toContainerId: Number(toId),
          amount: amt,
          fromCashBoxId: fromBoxId ?? undefined,
          toCashBoxId: toBoxId ?? undefined,
          fxRate: fxRate.trim() ? Number(fxRate) : undefined,
          autoCover
        })
      }).then((p) => {
        if (reqSeq.current !== mySeq) return;
        setPreview({ ...p, local: false });
        setPreviewError(null);
        setPreviewLoading(false);
      }).catch((err) => {
        if (reqSeq.current !== mySeq) return;
        const lp = localPreviewRef.current();
        if (lp) setPreview(lp);
        // 404 = the preview endpoint is not deployed yet: the local
        // preview is expected. Any other failure is shown as a note.
        setPreviewError((err as ApiError).status === 404 ? null : errMessage(err));
        setPreviewLoading(false);
      });
    }, 400);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fromId, toId, fromBoxId, toBoxId, amount, fxRate, autoCover]);

  const changeFrom = (id: string) => {
    setFromId(id);
    setFromBoxId(defaultBoxId(containerById(id), null));
  };
  const changeTo = (id: string) => {
    setToId(id);
    setToBoxId(defaultBoxId(containerById(id), null));
  };
  const swapDirection = () => {
    setFromId(toId);
    setToId(fromId);
    setFromBoxId(toBoxId);
    setToBoxId(fromBoxId);
    setFxRate(''); // a manual rate is directional — it does not survive a swap
  };

  const canExecuteNow = !!preview && preview.canExecute && !previewLoading && !executing && Number(amount) > 0 && fromId !== toId;

  const execute = async () => {
    if (!canExecuteNow || !preview) return;
    setExecuting(true);
    setExecError(null);
    try {
      const out = await apiFetch<{ fromBalance: number; toBalance: number; converted: number; fxRate: number | null; journalEntryId?: number; journalNumber?: number | string; cover?: TransferCover }>('/api/cash/containers/transfer', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({
          fromContainerId: Number(fromId),
          toContainerId: Number(toId),
          amount: Number(amount),
          fxRate: fxRate.trim() ? Number(fxRate) : undefined,
          fromCashBoxId: fromBoxId ?? undefined,
          toCashBoxId: toBoxId ?? undefined,
          autoCover,
          notes: notes.trim() || undefined
        })
      });
      const journalNumber = out.journalNumber ?? out.journalEntryId ?? 0;
      setSuccess({
        journalNumber,
        fromName: preview.from.nameAr, fromBoxName: preview.from.boxName,
        fromAfter: out.fromBalance, fromCurrency: preview.from.currency,
        toName: preview.to.nameAr, toBoxName: preview.to.boxName,
        toAfter: out.toBalance, toCurrency: preview.to.currency,
        converted: out.converted, cover: out.cover ?? preview.cover ?? null
      });
      flash(ar ? `تم التحويل — قيد رقم ${journalNumber}` : `Transfer posted (journal ${journalNumber})`);
      onDone();
    } catch (err) {
      const m = errMessage(err);
      setExecError(m);
      flash(m, 'err');
    } finally {
      setExecuting(false);
    }
  };

  const fxSourceLabel = (s: string) => s === 'manual' ? (ar ? 'يدوي' : 'Manual') : s === 'stored' ? (ar ? 'مخزّن' : 'Stored') : (ar ? 'نفس العملة' : 'Same currency');

  // One from/to card: container + kind + currency + its PORTION in the
  // chosen box, with a box picker when the container is shared.
  const sideCard = (side: 'from' | 'to') => {
    const c = side === 'from' ? fromC : toC;
    const id = side === 'from' ? fromId : toId;
    const boxId = side === 'from' ? fromBoxId : toBoxId;
    const setId = side === 'from' ? changeFrom : changeTo;
    const setBox = side === 'from' ? setFromBoxId : setToBoxId;
    const theme = c ? kindTheme(c.kind) : null;
    const portion = c && boxId ? portionOf(c, boxId) : 0;
    const border = side === 'from' ? 'border-rose-200 dark:border-rose-900' : 'border-emerald-200 dark:border-emerald-900';
    return (
      <div className={`rounded-xl border-2 ${border} bg-slate-50/60 dark:bg-slate-800/40 p-2 sm:p-2.5 space-y-2`}>
        <div className="flex items-center gap-2">
          <span className={`text-[11px] font-extrabold px-2 py-0.5 rounded-full ${side === 'from' ? 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300' : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'}`}>
            {side === 'from' ? (ar ? 'من' : 'From') : (ar ? 'إلى' : 'To')}
          </span>
          <select value={id} onChange={(e) => setId(e.target.value)} className={`${inputCls} flex-1 !py-1 font-bold`}>
            {activeContainers.map((x) => <option key={x.id} value={x.id}>{ar ? x.name_ar : x.name_en} ({x.currency})</option>)}
          </select>
        </div>
        {c && theme && (
          <div className="flex items-center gap-2">
            <span className="w-8 h-8 sm:w-9 sm:h-9 rounded-lg flex items-center justify-center shrink-0" style={{ background: theme.bg, color: theme.fg }}>{kindBigIcon(c.kind)}</span>
            <div className="min-w-0">
              <div className="font-extrabold text-xs sm:text-[13px] truncate">{ar ? c.name_ar : c.name_en}</div>
              <div className="text-[11px] text-slate-500 hidden sm:block">{KIND_AR[c.kind] || c.kind}{c.provider ? ` • ${PROVIDER_AR[c.provider] || c.provider}` : ''} • {c.currency}</div>
            </div>
            <span className="ms-auto font-mono font-black text-[13px] text-slate-900 dark:text-white whitespace-nowrap">{fmtMoney(portion, c.currency)}</span>
          </div>
        )}
        {c && (
          <div className="flex items-center gap-2 text-[11px]">
            <span className="text-slate-500 shrink-0">{ar ? 'الحصة في خزنة:' : 'Portion in box:'}</span>
            {c.boxes.length > 1 ? (
              <select value={boxId ?? ''} onChange={(e) => setBox(Number(e.target.value))} className={`${inputCls} flex-1 !py-1`}>
                {c.boxes.map((b) => (
                  <option key={b.box_id} value={b.box_id}>{b.box_name_ar} — {fmtMoney(portionOf(c, b.box_id), c.currency)}</option>
                ))}
              </select>
            ) : (
              <strong>{boxById(boxId)?.name_ar ?? '—'}</strong>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="fixed inset-0 bg-black/55 backdrop-blur-xs z-50 flex items-center justify-center p-2 sm:p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-4xl max-h-[94dvh] flex flex-col shadow-2xl">
        <div className="px-4 py-2.5 sm:py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between shrink-0">
          <h3 className="font-extrabold text-base text-slate-900 dark:text-white">{ar ? 'تحويل بين حاويتين' : 'Transfer Between Containers'}</h3>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-5 h-5" /></button>
        </div>

        {success ? (
          <>
            <div className="p-4 sm:p-5 overflow-y-auto flex-1 space-y-3 text-xs">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-8 h-8 text-emerald-600 shrink-0" />
                <div>
                  <div className="font-extrabold text-base">{ar ? 'تم التحويل بنجاح' : 'Transfer completed'}</div>
                  <div className="text-slate-500">{ar ? 'قيد اليومية رقم' : 'Journal entry'} <span className="font-mono font-black text-amber-600 text-sm">{success.journalNumber}</span></div>
                </div>
              </div>
              <div className="rounded-xl border p-3 space-y-2 bg-slate-50 dark:bg-slate-800/50">
                <div className="flex justify-between gap-2"><span>{ar ? 'من:' : 'From:'} {success.fromName} • {success.fromBoxName}</span><strong className="font-mono">{fmtMoney(success.fromAfter, success.fromCurrency)}</strong></div>
                <div className="flex justify-between gap-2"><span>{ar ? 'إلى:' : 'To:'} {success.toName} • {success.toBoxName}</span><strong className="font-mono">{fmtMoney(success.toAfter, success.toCurrency)}</strong></div>
                <p className="text-[11px] text-slate-500">{ar ? 'الأرصدة أعلاه هي إجمالي كل حاوية (مجموع حصصها) بعد التحويل.' : 'Balances above are each container’s total (sum of its portions) after the transfer.'}</p>
                {success.converted !== null && <div className="flex justify-between gap-2 text-slate-500"><span>{ar ? 'قيمة الحركة الواصلة' : 'Amount received'}</span><strong className="font-mono">{fmtMoney(success.converted, success.toCurrency)}</strong></div>}
                {success.cover && success.cover.legs.length > 0 && (
                  <div className="border-t pt-2">
                    <div className="font-bold mb-1">{ar ? 'تغطية النقص:' : 'Auto-cover:'}</div>
                    {success.cover.legs.map((l) => (
                      <div key={l.boxId} className="flex justify-between gap-2 text-slate-600 dark:text-slate-300"><span>{l.boxName} ({l.boxCode})</span><strong className="font-mono">{fmtMoney(l.amount, success.fromCurrency)}</strong></div>
                    ))}
                  </div>
                )}
              </div>
              <p className="text-[11px] text-slate-500">{ar ? 'تم تحديث أرصدة الصفحة فورًا.' : 'Page balances were refreshed.'}</p>
            </div>
            <div className="px-4 py-3 border-t border-slate-200 dark:border-slate-800 flex justify-end shrink-0">
              <button onClick={onClose} className="px-5 py-2 rounded bg-[#0d2a45] text-white dark:bg-amber-500 dark:text-slate-950 font-bold">{ar ? 'إغلاق' : 'Close'}</button>
            </div>
          </>
        ) : (
          <>
            <div className="p-2.5 sm:p-4 overflow-y-auto flex-1">
              <div className="grid gap-2 sm:gap-3 md:grid-cols-[1.05fr_1fr]">
                {/* ===== Column 1: transfer route ===== */}
                <div className="space-y-2 sm:space-y-2.5">
                  <h4 className="font-extrabold text-[13px] text-slate-700 dark:text-slate-200 hidden md:block">{ar ? 'مسار التحويل' : 'Transfer route'}</h4>
                  {sideCard('from')}
                  <div className="flex justify-center -my-0.5">
                    <button type="button" onClick={swapDirection} title={ar ? 'تبديل الاتجاه' : 'Swap direction'} className="w-7 h-7 sm:w-8 sm:h-8 rounded-full border-2 flex items-center justify-center cursor-pointer hover:bg-amber-50 dark:hover:bg-amber-900/30" style={{ borderColor: '#c9a227', color: '#c9a227' }}>
                      <ArrowUpDown className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                    </button>
                  </div>
                  {sideCard('to')}
                  <div>
                    <label className={labelCls}>{ar ? 'المبلغ' : 'Amount'}</label>
                    <div className="flex items-center gap-2">
                      <input type="number" step="0.01" min="0" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} className={`${inputCls} !py-1.5 sm:!py-2 !text-base sm:!text-lg font-black text-center`} placeholder="0.00" autoFocus />
                      {fromC && <span className="font-bold text-slate-500 shrink-0">{fromC.currency}</span>}
                    </div>
                    <div className="flex flex-wrap gap-1 mt-1.5">
                      {QUICK_AMOUNTS.map((q) => (
                        <button key={q} type="button" onClick={() => setAmount(String(q))} className="px-1.5 py-0.5 sm:px-2 sm:py-1 rounded-md border border-slate-300 dark:border-slate-600 text-[10px] sm:text-[11px] font-bold hover:border-amber-500 hover:text-amber-700 dark:hover:text-amber-400 cursor-pointer">{q}</button>
                      ))}
                      <button type="button" disabled={fromPortion <= 0} onClick={() => setAmount(String(round2(fromPortion)))} className="px-1.5 py-0.5 sm:px-2 sm:py-1 rounded-md text-[10px] sm:text-[11px] font-extrabold text-slate-950 disabled:opacity-40 cursor-pointer" style={{ background: '#c9a227' }}>
                        {ar ? 'تحويل كل الرصيد' : 'Transfer full balance'}
                      </button>
                    </div>
                  </div>
                  {crossCurrency && fromC && toC && (
                    <div>
                      <label className={labelCls}>{ar ? `سعر الصرف اليدوي (${fromC.currency} ← ${toC.currency}) — اختياري` : `Manual FX rate (${fromC.currency} → ${toC.currency}) — optional`}</label>
                      <input type="number" step="0.000001" min="0" value={fxRate} onChange={(e) => setFxRate(e.target.value)} className={inputCls} placeholder={storedPair ? (ar ? `آخر سعر مخزّن: ${fmtRate(storedPair.rate)}` : `Last stored rate: ${fmtRate(storedPair.rate)}`) : (ar ? 'لا يوجد سعر مخزّن — أدخل سعرًا' : 'No stored rate — enter one')} />
                      <p className="text-[11px] text-slate-500 mt-1">
                        {storedPair
                          ? (ar ? `آخر سعر معروف: ${fmtRate(storedPair.rate)} — النطاق المقبول ${fxBounds!.min} – ${fxBounds!.max}. السعر اليدوي يحتاج صلاحية، وإلا يُستخدم آخر سعر مخزّن.` : `Last known rate: ${fmtRate(storedPair.rate)} — accepted range ${fxBounds!.min} – ${fxBounds!.max}. A manual rate needs permission; otherwise the last stored rate is used.`)
                          : (ar ? 'لا يوجد سعر صرف مخزّن لهذا الزوج — أدخل سعرًا يدويًا (يحتاج صلاحية).' : 'No stored rate for this pair — enter a manual rate (needs permission).')}
                      </p>
                    </div>
                  )}
                  <label className="flex items-start gap-2 rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/60 dark:bg-amber-900/10 px-2.5 py-2 cursor-pointer">
                    <input type="checkbox" checked={autoCover} onChange={(e) => setAutoCover(e.target.checked)} className="mt-0.5 w-4 h-4 accent-amber-600 shrink-0" />
                    <span className="text-[11px] leading-snug">
                      <strong>{ar ? 'تغطية النقص تلقائيًا من نفس الحاوية في خزنة أخرى' : 'Auto-cover a shortfall from the same container in another box'}</strong>
                      <span className="hidden sm:block text-slate-500">{ar ? 'إن لم تكفِ حصة خزنة المصدر، يُكمَّل المبلغ من حصص الحاوية نفسها في الخزن الأخرى.' : 'If the source box portion is not enough, the rest is taken from the same container’s portions in other boxes.'}</span>
                    </span>
                  </label>
                  {/* Notes stay on tablet/desktop — on phones the window
                      must fit without scrolling, so they are hidden there. */}
                  <div className="hidden sm:block">
                    <label className={labelCls}>{ar ? 'ملاحظات' : 'Notes'}</label>
                    <input value={notes} onChange={(e) => setNotes(e.target.value)} className={inputCls} />
                  </div>
                </div>

                {/* ===== Column 2: live execution preview ===== */}
                <div className="space-y-2 sm:space-y-2.5">
                  <h4 className="font-extrabold text-[13px] text-slate-700 dark:text-slate-200 hidden md:flex items-center gap-2">
                    {ar ? 'معاينة التنفيذ' : 'Execution preview'}
                    {previewLoading && <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-600" />}
                    {preview?.local && <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-500">{ar ? 'محلية' : 'Local'}</span>}
                  </h4>
                  {previewError && (
                    <p className="text-[11px] rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-900/60 text-amber-800 dark:text-amber-200 px-2.5 py-2">
                      {ar ? 'تعذّر جلب المعاينة من الخادم — تُعرض معاينة محلية تقديرية: ' : 'Server preview failed — showing a local estimate: '}{previewError}
                    </p>
                  )}
                  {!preview && (
                    <p className="text-slate-500 text-xs">{ar ? 'اختر حاويتين ومبلغًا لعرض المعاينة.' : 'Pick two containers and an amount to see the preview.'}</p>
                  )}
                  {preview && (
                    <div className="space-y-2 text-xs">
                      {/* Summary — always visible on every screen */}
                      <div className="rounded-xl border border-slate-200 dark:border-slate-700 p-2.5 space-y-1.5">
                        <div className="flex justify-between gap-2">
                          <span className="text-slate-500">{ar ? 'سيتم الخصم من' : 'Will be deducted from'}</span>
                          <strong className="text-end">{preview.from.nameAr} • {preview.from.boxName}</strong>
                        </div>
                        <div className="flex justify-between gap-2 font-mono">
                          <span className="text-rose-600 font-bold">− {fmtMoney(preview.amount, preview.from.currency)}</span>
                          <span>{fmtMoney(preview.from.balanceBefore, preview.from.currency)} ← {fmtMoney(preview.from.balanceAfter, preview.from.currency)}</span>
                        </div>
                        <div className="flex justify-between gap-2 border-t border-slate-100 dark:border-slate-800 pt-1.5">
                          <span className="text-slate-500">{ar ? 'سيتم الإضافة إلى' : 'Will be added to'}</span>
                          <strong className="text-end">{preview.to.nameAr} • {preview.to.boxName}</strong>
                        </div>
                        <div className="flex justify-between gap-2 font-mono">
                          <span className="text-emerald-600 font-bold">+ {fmtMoney(preview.amountConverted, preview.to.currency)}</span>
                          <span>{fmtMoney(preview.to.balanceBefore, preview.to.currency)} ← {fmtMoney(preview.to.balanceAfter, preview.to.currency)}</span>
                        </div>
                      </div>
                      <div className="rounded-xl border-2 px-2.5 py-2 flex items-center gap-1.5 font-extrabold text-[13px]" style={{ borderColor: '#c9a227', background: '#fffbeb', color: '#8a6d1a' }}>
                        <CheckCircle2 className="w-4 h-4 shrink-0" />
                        {preview.grandTotalUnchanged
                          ? (ar ? 'لا يغيّر الإجمالي العام' : 'Does not change the grand total')
                          : (ar ? 'قد يتغيّر الإجمالي العام بسبب فرق سعر الصرف' : 'Grand total may change due to FX difference')}
                      </div>
                      {preview.warnings && preview.warnings.length > 0 && (
                        <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 px-2.5 py-2 space-y-1">
                          {preview.warnings.map((w, i) => (
                            <p key={`${w.code}-${i}`} className="flex items-start gap-1.5 text-amber-800 dark:text-amber-200 font-bold text-[11px]">
                              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />{w.message}
                            </p>
                          ))}
                        </div>
                      )}
                      {/* Mobile verdict + details toggle in one row (desktop
                          shows the full review list in the details below) */}
                      <button type="button" onClick={() => setPreviewExpanded(!previewExpanded)} className="md:hidden w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-600 font-bold flex items-center gap-1.5 cursor-pointer text-start">
                        {preview.issues.length === 0 ? (
                          <><CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" /><span className="text-emerald-600">{ar ? 'كل البيانات سليمة — جاهز للتنفيذ' : 'Everything checks out — ready to execute'}</span></>
                        ) : (
                          <><AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" /><span className="text-rose-600">{ar ? `${preview.issues.length} ${preview.issues.length === 1 ? 'مشكلة' : 'مشاكل'} — تمنع التنفيذ` : `${preview.issues.length} issue(s) — blocking`}</span></>
                        )}
                        <span className="ms-auto text-slate-500 shrink-0">{previewExpanded ? (ar ? 'إخفاء التفاصيل' : 'Hide details') : (ar ? 'عرض التفاصيل' : 'Show details')}</span>
                        <ChevronDown className={`w-4 h-4 shrink-0 transition-transform ${previewExpanded ? 'rotate-180' : ''}`} />
                      </button>
                      {/* Details — always open on desktop, toggled on mobile.
                          On mobile the FX + box-totals panels stay desktop-only:
                          the summary above already carries the amounts, and the
                          window must fit a phone screen with no internal scroll. */}
                      <div className={`${previewExpanded ? '' : 'hidden md:block'} space-y-1.5 md:space-y-2`}>
                        <div className="hidden md:block rounded-xl border border-slate-200 dark:border-slate-700 p-2.5 space-y-1">
                          <div className="flex justify-between gap-2">
                            <span className="text-slate-500">{ar ? 'قيمة الحركة' : 'Movement value'}</span>
                            <strong className="font-mono">{fmtMoney(preview.amountConverted, preview.to.currency)}</strong>
                          </div>
                          <div className="flex justify-between gap-2">
                            <span className="text-slate-500">{ar ? 'سعر الصرف' : 'FX rate'}</span>
                            <strong>{preview.fxRate !== null ? fmtRate(preview.fxRate) : '—'} <span className="text-slate-500 font-normal">({fxSourceLabel(preview.fxSource)})</span></strong>
                          </div>
                          {preview.fxRateAt && (
                            <div className="flex justify-between gap-2">
                              <span className="text-slate-500">{ar ? 'وقت السعر' : 'Rate time'}</span>
                              <span>{new Date(preview.fxRateAt).toLocaleString(ar ? 'ar-EG' : 'en-GB')}</span>
                            </div>
                          )}
                        </div>
                        {preview.cover && preview.cover.legs.length > 0 && (
                          <div className="rounded-xl border border-violet-200 dark:border-violet-900/60 bg-violet-50/60 dark:bg-violet-900/10 p-2.5 space-y-1">
                            <div className="font-extrabold">{ar ? `تغطية النقص (${fmtMoney(preview.cover.needed, preview.from.currency)})` : `Auto-cover (${fmtMoney(preview.cover.needed, preview.from.currency)})`}</div>
                            {preview.cover.legs.map((l) => (
                              <div key={l.boxId} className="flex justify-between gap-2"><span>{l.boxName} ({l.boxCode})</span><strong className="font-mono">{fmtMoney(l.amount, preview.from.currency)}</strong></div>
                            ))}
                          </div>
                        )}
                        {(() => {
                          // Only the boxes whose totals actually move — the
                          // rest are unchanged by definition of a transfer.
                          const changed = preview.boxTotalsBefore
                            .map((b, i) => ({ code: b.boxCode, before: b.total, after: preview.boxTotalsAfter[i]?.total ?? b.total }))
                            .filter((x) => Math.abs(x.after - x.before) > 0.005);
                          if (changed.length === 0) return null;
                          return (
                            <div className="hidden md:block rounded-xl border border-amber-200 dark:border-amber-900/60 p-2.5 space-y-1">
                              <div className="font-extrabold text-[11px] text-slate-500">{ar ? 'إجمالي الخزن المتأثرة' : 'Affected box totals'}</div>
                              {changed.map((x) => (
                                <div key={x.code} className="flex justify-between gap-2 text-[11px]">
                                  <span className="text-slate-600">{x.code}</span>
                                  <span className="font-mono">{fmtMoney(x.before, baseCurrency)} ← {fmtMoney(x.after, baseCurrency)}</span>
                                </div>
                              ))}
                            </div>
                          );
                        })()}
                        {/* When clean, the mobile toggle button above already says
                            "ready to execute" — this duplicate line is desktop-only
                            so the window still fits a phone with no scroll. Issues
                            always stay visible on every screen. */}
                        <div className={preview.issues.length === 0 ? 'hidden md:block' : ''}>
                          <div className="font-extrabold mb-1">{ar ? 'راجع بيانات التحويل' : 'Review transfer details'}</div>
                        {preview.issues.length === 0 ? (
                          <p className="flex items-center gap-1.5 text-emerald-600 font-bold"><CheckCircle2 className="w-4 h-4" />{ar ? 'كل البيانات سليمة — جاهز للتنفيذ' : 'Everything checks out — ready to execute'}</p>
                        ) : (
                          <ul className="space-y-1">
                            {preview.issues.map((iss, i) => (
                              <li key={`${iss.code}-${i}`} className="flex items-start gap-1.5 text-rose-600 font-bold bg-rose-50 dark:bg-rose-900/20 rounded-lg px-2 py-1.5">
                                <AlertTriangle className="w-4 h-4 shrink-0 mt-px" />
                                <span>
                                  {iss.message}
                                  {iss.maxAvailable !== undefined && (
                                    <span className="block text-slate-600 dark:text-slate-300 font-normal">{ar ? 'المتاح: ' : 'Available: '}{fmtMoney(iss.maxAvailable, preview.from.currency)}</span>
                                  )}
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
            <div className="px-4 py-2 sm:py-3 border-t border-slate-200 dark:border-slate-800 shrink-0">
              {execError && (
                <p className="text-[11px] text-rose-600 font-bold mb-2">{execError}</p>
              )}
              <p className="text-[11px] text-slate-500 mb-2 hidden sm:block">
                {ar
                  ? 'يُرحَّل قيد يومية متوازن تلقائيًا، وتُسجَّل حركتان في سجل الحاويتين (من فين / رايحة فين). التحويل بين عملتين مختلفتين يستخدم آخر سعر صرف مخزّن ويُسجَّل السعر في الحركة.'
                  : 'A balanced journal entry is posted automatically and both container logs are updated. Cross-currency transfers use the last stored FX rate, recorded on the movement.'}
              </p>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={onClose} className="px-4 py-2 rounded border font-bold text-xs">{ar ? 'إلغاء' : 'Cancel'}</button>
                <button
                  type="button"
                  onClick={execute}
                  disabled={!canExecuteNow}
                  className="px-5 py-2 rounded bg-[#0d2a45] text-white dark:bg-amber-500 dark:text-slate-950 font-bold text-xs disabled:opacity-40 flex items-center gap-1.5"
                >
                  {executing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  {executing ? (ar ? 'جارٍ التنفيذ…' : 'Executing…') : (ar ? 'تنفيذ التحويل' : 'Transfer')}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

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
  const [transferModal, setTransferModal] = useState<{ from: string; to: string; amount: string; fxRate: string; notes: string; fromCashBoxId: number | null; toCashBoxId: number | null; autoCover: boolean } | null>(null);
  const [profitModal, setProfitModal] = useState<{ containerId: string; amount: string; recipient: string; reason: string; cashBoxId: number | null } | null>(null);
  const [moveModal, setMoveModal] = useState<{ containerId: string; kind: 'deposit' | 'withdraw'; amount: string; counterAccountId: string; notes: string; cashBoxId: number | null } | null>(null);
  const [linkModal, setLinkModal] = useState<{ containerId: string; boxId: string } | null>(null);
  const [recModal, setRecModal] = useState<{ boxId: string; type: string; actual: string; ref: string; notes: string; containerId: string } | null>(null);
  const [boxForm, setBoxForm] = useState<{ code: string; nameAr: string; nameEn: string; kind: 'CASH' | 'BANK' | 'WALLET' | 'POS_SETTLEMENT'; department: string; provider: string; accountRef: string; currency: string } | null>(null);
  const [boxAdmin, setBoxAdmin] = useState<{ id: number; code: string; nameAr: string; nameEn: string; department: string; accountRef: string; isActive: boolean } | null>(null);
  const [boxAdminErr, setBoxAdminErr] = useState('');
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
  // Hierarchy: CB-MAIN is the mother (aggregate/display only) — it is
  // never a department safe, never a container's home and never a
  // reconciliation target. Department safes live inside her.
  const mainBox = boxes.find((b) => b.code === 'CB-MAIN');
  const departmentBoxes = useMemo(() => boxes.filter((b) => b.code !== 'CB-MAIN'), [boxes]);
  const activeDepartmentBoxes = departmentBoxes.filter((b) => b.is_active === 1);
  const currencyOptions = useMemo(() => [...new Set([cur, ...fxRates.map((r) => r.from), ...containers.map((c) => c.currency)].filter(Boolean))], [cur, fxRates, containers]);
  // Extra choice only when several containers share method+currency
  // in the same safe(s): one container is taken automatically.
  const sameMethodCurrencyCount = (kind: string, currency: string, boxIds: number[], exceptId?: number) =>
    activeContainers.filter((c) => c.id !== exceptId && METHOD_AR[c.kind] === METHOD_AR[kind] && c.currency === currency && c.boxes.some((b) => boxIds.includes(b.box_id))).length;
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
    const entries: Array<[string, number]> = fromServer
      ? fromServer.totals_by_currency.map((t) => [t.currency, t.total] as [string, number])
      : (() => {
          const byCur = new Map<string, number>();
          boxContainers(boxId).forEach((c) => byCur.set(c.currency, (byCur.get(c.currency) || 0) + portionOf(c, boxId)));
          return [...byCur.entries()];
        })();
    // Zero foreign balances are noise (e.g. "0.00 USD + 0.00 EUR");
    // show only non-zero currencies, falling back to the first entry
    // when everything is zero so a total never reads empty.
    const nonZero = entries.filter(([, v]) => Math.abs(v) > 0.005);
    const show = nonZero.length > 0 ? nonZero : entries.slice(0, 1);
    return show.map(([cc, v]) => fmtMoney(v, cc)).join(' + ') || fmtMoney(0, cur);
  };
  // Same non-zero rule for a raw per-currency list (popup heroes).
  const boxTotalsText = (list: Array<{ currency: string; total: number }>) => {
    const nz = list.filter((t) => Math.abs(t.total) > 0.005);
    const show = nz.length > 0 ? nz : list.slice(0, 1);
    return show.map((t) => fmtMoney(t.total, t.currency)).join(' + ');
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
    () => [...departmentBoxes].sort((a, b) => boxTotalBase(b.id) - boxTotalBase(a.id)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [departmentBoxes, totals, containers]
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
    if (containerForm.boxIds.length === 0 || containerForm.boxIds.some((id) => boxOf(id)?.code === 'CB-MAIN')) {
      flash(ar ? 'اختر خزنة قسم واحدة على الأقل — الخزنة الرئيسية أم تجميع وعرض فقط، الحاوية ما تسكنش فيها' : 'Pick at least one department safe — the main treasury is aggregate/display only', 'err');
      return;
    }
    if (needsAccountRef(containerForm.kind) && !containerForm.accountRef.trim()) {
      flash(ar ? (containerForm.kind === 'BANK' ? 'حساب البنك لازم برقمه — اكتب رقم الحساب البنكي' : 'المحفظة لازم برقمها — اكتب رقم المحفظة') : 'A bank account / wallet must carry its number', 'err');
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
      flash(ar ? `تم إنشاء حاوية ${out.container.name_ar} (${out.container.code}) وربطها بطريقة «${methodLabel(containerForm.kind, containerForm.provider)}» بعملة ${containerForm.currency} — وظهرت في خزنة قسمها وانعكست في الأم` : `Created container ${out.container.code} linked to its method+currency`);
      setContainerForm(null);
      load();
    } catch (err) {
      flash(errMessage(err), 'err');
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
      flash(errMessage(err), 'err');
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
      flash(errMessage(err), 'err');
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
      flash(errMessage(err), 'err');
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
      flash(errMessage(err), 'err');
    }
  };

  const doReconcile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!recModal) return;
    try {
      const out = await apiFetch<{ id: number; systemBalance: number; actualBalance: number; variance: number; journalEntryId?: number | null; journalNumber?: string | null; containerId?: number | null; containerNameAr?: string | null }>('/api/cash/reconcile', {
        method: 'POST',
        body: JSON.stringify({
          cashBoxId: Number(recModal.boxId),
          reconcileType: recModal.type,
          actualBalance: Number(recModal.actual),
          statementRef: recModal.ref,
          notes: recModal.notes,
          containerId: recModal.containerId ? Number(recModal.containerId) : undefined
        })
      });
      flash(
        out.variance === 0
          ? (ar ? 'تم تسجيل المطابقة — الرصيد مطابق تمامًا ✓' : 'Reconciliation saved — balances match ✓')
          : (ar
            ? `تم ترحيل قيد الفرق ${out.journalNumber || ''} — ${out.variance > 0 ? 'زيادة' : 'عجز'} ${fmtMoney(Math.abs(out.variance), cur)}${out.containerNameAr ? ` على حاوية ${out.containerNameAr}` : ''} ✓`
            : `Variance journal ${out.journalNumber || ''} posted — ${out.variance > 0 ? 'surplus' : 'shortage'} ${fmtMoney(Math.abs(out.variance), cur)} ✓`),
        out.variance === 0 ? 'ok' : 'ok'
      );
      setRecModal(null);
      load();
    } catch (err) {
      flash(errMessage(err), 'err');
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
    if (!boxForm.department) {
      flash(ar ? 'خزنة القسم لازم بقسمها — اختر القسم (استقبال/بوفيه/لاندري/رحلات/إدارة)' : 'A department safe needs its department', 'err');
      return;
    }
    if ((boxForm.kind === 'BANK' || isWallet) && !boxForm.accountRef.trim()) {
      flash(ar ? (boxForm.kind === 'BANK' ? 'حساب البنك لازم برقمه — اكتب رقم الحساب' : 'المحفظة لازم برقمها — اكتب رقم المحفظة') : 'A bank account / wallet must carry its number', 'err');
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
          // Inside the mother automatically (when currencies match);
          // the mother herself only aggregates and displays.
          parentBoxId: mainBox && mainBox.currency === boxForm.currency ? mainBox.id : null,
          department: boxForm.department,
          departments: [boxForm.department],
          provider: boxForm.provider,
          accountRef: boxForm.accountRef,
          currency: boxForm.currency,
          // Money lives in containers, never loose in a safe.
          openingBalance: 0,
          accountId: null,
          isShared: false
        })
      });
      flash(ar ? `تم إنشاء خزنة قسم ${out.box.name_ar} جوّه الخزنة الرئيسية الأم — أضف لها حاوياتها بطريقة+عملة من زر «حاوية جديدة»` : `Created department safe ${out.box.code} inside the main treasury`);
      setBoxForm(null);
      load();
    } catch (err) {
      flash(errMessage(err), 'err');
    }
  };

  // Manager stops/reactivates a department safe (server refuses a
  // nonzero safe or one with active children — reason shown in the
  // popup beside the button, never silent).
  const doBoxAdmin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!boxAdmin) return;
    setBoxAdminErr('');
    try {
      await apiFetch(`/api/cash/boxes/${boxAdmin.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ nameAr: boxAdmin.nameAr, nameEn: boxAdmin.nameEn, department: boxAdmin.department, accountRef: boxAdmin.accountRef, isActive: boxAdmin.isActive })
      });
      flash(ar ? (boxAdmin.isActive ? `تم حفظ خزنة ${boxAdmin.nameAr}` : `تم إيقاف خزنة ${boxAdmin.nameAr} — رصيدها وتاريخها محفوظين، وما تظهرش في التحصيل`) : `Safe ${boxAdmin.code} saved`);
      setBoxAdmin(null);
      setBoxDetail(null);
      load();
    } catch (err) {
      setBoxAdminErr(errMessage(err));
    }
  };

  // Manager stops/reactivates a container (server refuses stopping a
  // nonzero container — reason shown, popup stays open).
  const doToggleContainer = async (c: CashContainer) => {
    try {
      await apiFetch(`/api/cash/containers/${c.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: c.is_active !== 1 })
      });
      flash(ar ? (c.is_active === 1 ? `تم إيقاف حاوية ${c.name_ar} — ما تظهرش في التحصيل وتاريخها محفوظ` : `تم تفعيل حاوية ${c.name_ar}`) : `Container ${c.code} updated`);
      setContainerDetail(null);
      load();
    } catch (err) {
      flash(errMessage(err), 'err');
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
      flash(errMessage(err), 'err');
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
      flash(errMessage(err), 'err');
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
      flash(errMessage(err), 'err');
    } finally {
      setSnapshotLoading(false);
    }
  };

  const exportCtxCsv = (list: ContainerTx[] = ctxs) => {
    downloadCsv('container-transactions.csv', ['Date', 'Container', 'Type', 'Description', 'From/To', 'Amount', 'Balance After'],
      list.map((t) => [t.created_at, t.container_name_ar, t.tx_type, t.description, t.counter_name_ar || '', t.signed_amount, t.balance_after]));
  };

  const recBox = recModal ? boxOf(Number(recModal.boxId)) : undefined;
  const recVariance = recModal && recBox ? Math.round((Number(recModal.actual || 0) - recBox.current_balance) * 100) / 100 : 0;
  const profitContainer = profitModal ? containerOf(Number(profitModal.containerId)) : undefined;
  const moveContainer = moveModal ? containerOf(Number(moveModal.containerId)) : undefined;
  const detailBoxTotals = boxDetail ? totals?.by_box.find((b) => b.box_id === boxDetail.id) : undefined;
  // CB-MAIN is the MOTHER: aggregate + display only. Opening her
  // lists the department safes inside her and every container at its
  // full total grouped by method+currency — with NO money action.
  // A department safe shows only its own containers at their PORTION
  // in that safe, grouped the same way.
  const isMainBox = boxDetail?.code === 'CB-MAIN';
  const popupContainers = boxDetail ? (isMainBox ? activeContainers : boxContainers(boxDetail.id)) : [];
  const popupDenomBase = boxDetail
    ? (isMainBox ? grandBase : (detailBoxTotals ? detailBoxTotals.total_base : popupContainers.reduce((s, c) => s + portionBaseOf(c, boxDetail.id), 0)))
    : 0;
  // First container of the open box — all box-popup actions prefill
  // with it (deposit/withdraw/profit/transfer-from).
  const detailFirstContainer = popupContainers[0];

  return (
    <div className="h-full flex flex-col gap-2 overflow-x-hidden overflow-y-auto lg:overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Boxes className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{ar ? 'الخزائن والحاويات' : 'Cash Boxes & Containers'}</h2>
          <HelpTip text={HELP.cash} />
        </div>
        <div className="flex gap-2 text-xs flex-wrap">
          <button
            onClick={() => setContainerForm({ nameAr: '', nameEn: '', kind: 'CASH', provider: '', accountRef: '', currency: cur, openingBalance: '0', boxIds: activeDepartmentBoxes.length === 1 ? [activeDepartmentBoxes[0].id] : [] })}
            className="px-3 py-1.5 rounded bg-amber-500 text-slate-950 font-bold flex items-center gap-1"
          >
            <Plus className="w-3.5 h-3.5" /> {ar ? 'حاوية جديدة' : 'New Container'}
          </button>
          <button
            onClick={() => setTransferModal({ from: activeContainers[0] ? String(activeContainers[0].id) : '', to: activeContainers[1] ? String(activeContainers[1].id) : '', amount: '', fxRate: '', notes: '', fromCashBoxId: null, toCashBoxId: null, autoCover: false })}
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
            onClick={() => setBoxForm({ code: '', nameAr: '', nameEn: '', kind: 'CASH', department: '', provider: '', accountRef: '', currency: cur })}
            className="px-3 py-1.5 rounded border font-bold flex items-center gap-1"
          >
            <Plus className="w-3.5 h-3.5" /> {ar ? 'خزنة قسم جديدة' : 'New Department Safe'}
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
      <div className="shrink-0 rounded-2xl border-2 bg-white dark:bg-slate-900 px-4 py-2 flex flex-wrap items-center gap-x-5 gap-y-2 shadow-sm" style={{ borderColor: '#c9a227' }}>
        <div>
          <div className="text-[11px] font-bold text-emerald-700 dark:text-emerald-400">{ar ? '✓ الخزنة الرئيسية الأم — تجميع وعرض فقط: لا تحصيل ولا إيداع ولا سحب منها، الحركة تتسجل مرة واحدة في حاوية خزنة القسم وتنعكس هنا' : '✓ Main treasury (mother) — aggregate & display only: no collection/deposit/withdrawal from her; each movement is recorded once in its department-safe container and reflects here'}</div>
          <div className="text-xl font-black leading-tight text-emerald-700 dark:text-emerald-400">{fmtMoney(grandBase, totals?.totals_currency || cur)}</div>
        </div>
        <div className="border-s-2 border-dashed border-amber-300 ps-5">
          <div className="text-[11px] font-bold text-amber-700 dark:text-amber-400">{ar ? '⏳ معلَّق — دفعات بانتظار اعتماد المدير' : '⏳ Pending — payments awaiting manager approval'}</div>
          <div className="text-xl font-black leading-tight text-amber-600">{pendingSummary ? fmtMoney(pendingSummary.total_pending, pendingSummary.baseCurrency || cur) : '…'}</div>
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

      {/* جوّه الأم: خزن الأقسام — كل واحدة بإجمالي حصص حاوياتها، والضغطة تفتحها */}
      <div className="shrink-0 flex flex-wrap items-center gap-1.5 text-[11px] font-bold">
        <span className="text-slate-500">{ar ? 'جوّه الأم ← خزن الأقسام:' : 'Inside the mother → department safes:'}</span>
        {sortedBoxes.map((b) => (
          <button key={b.id} onClick={() => setBoxDetail(b)} className={`px-2 py-1 rounded-lg border bg-white dark:bg-slate-900 hover:border-amber-400 ${b.is_active === 0 ? 'opacity-55' : ''}`}>
            {ar ? b.name_ar : b.name_en}{b.department ? ` (${DEPT_AR[b.department] || b.department})` : ''}: <span className="font-mono">{boxTotalText(b.id)}</span>{b.is_active === 0 ? (ar ? ' • موقوفة' : ' • stopped') : ''}
          </button>
        ))}
        {mainBox && (
          <button onClick={() => setBoxDetail(mainBox)} className="ms-auto px-2.5 py-1 rounded-lg font-extrabold text-white" style={{ background: '#0d2a45', border: '1px solid #c9a227' }}>
            {ar ? 'عرض الأم (تجميع فقط)' : 'View mother (aggregate only)'}
          </button>
        )}
      </div>

      {/* ===== شريط الإجماليات الملوّن (دمج ب) — نفس إجماليات السيرفر، المشترك مرة واحدة ===== */}
      <div className="shrink-0 rounded-2xl text-white px-4 py-2 flex flex-wrap items-center gap-4 shadow-md" style={{ background: 'linear-gradient(135deg, #0d2a45 0%, #14486f 60%, #0d2a45 100%)' }}>
        <div>
          <div className="text-[11px] font-bold" style={{ color: '#c9a227' }}>{ar ? 'الإجمالي العام — كل الحاويات (المشترك مرة واحدة)' : 'Grand Total — all containers (shared counted once)'}</div>
          <div className="text-2xl font-black leading-tight">{fmtMoney(grandBase, totals?.totals_currency || cur)}</div>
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
            <div key={t.key} className="rounded-xl px-3 py-1 min-w-[150px] border border-white/25" style={{ background: t.bg }}>
              <div className="flex justify-between text-[11px] font-bold"><span>{t.label}</span><span>{typePct(t.val).toFixed(1)}%</span></div>
              <div className="text-base font-black leading-tight">{fmtMoney(t.val, totals?.totals_currency || cur)}</div>
              <div className="h-1.5 rounded-full bg-white/30 overflow-hidden mt-1"><div className="h-full bg-white rounded-full" style={{ width: `${Math.min(100, typePct(t.val))}%` }} /></div>
            </div>
          ))}
        </div>
        <div className="flex flex-col gap-1 text-[11px] font-bold">
          <span className="px-2 py-0.5 rounded-lg bg-white/10 border border-[#c9a227]/50 text-center"><b style={{ color: '#c9a227' }}>{departmentBoxes.length}</b> {ar ? 'خزنة قسم' : 'department safes'}</span>
          <span className="px-2 py-0.5 rounded-lg bg-white/10 border border-[#c9a227]/50 text-center"><b style={{ color: '#c9a227' }}>{activeContainers.length}</b> {ar ? 'حاوية' : 'containers'}</span>
          <span className="px-2 py-0.5 rounded-lg bg-white/10 border border-[#c9a227]/50 text-center"><b style={{ color: '#c9a227' }}>{sharedContainers.length}</b> {ar ? 'مشترك' : 'shared'}</span>
        </div>
      </div>
      {/* ===== شريط أسعار الصرف — صف واحد مضغوط: السعر المخزّن فقط.
          التفاصيل (المصدر/العمر) في التلميح، وقواعد التعديل اليدوي في
          نافذة التعديل نفسها — عشان الصفحة تدخل في شاشة واحدة بلا سكرول. ===== */}
      <div className="shrink-0 bg-white dark:bg-slate-900 rounded-xl border px-3 py-1.5 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-extrabold text-sm">{ar ? 'أسعار الصرف' : 'Exchange Rates'}</span>
          <span className="text-[11px] font-bold text-slate-500">{ar ? `مقابل ${fxBase || cur} — مخزّنة فقط` : `vs ${fxBase || cur} — stored only`}</span>
          {totals && totals.fx_unconverted_container_ids.length > 0 && (
            <span
              className="font-bold text-amber-700 bg-amber-100 dark:bg-amber-950 border border-amber-300 rounded-full px-2 py-0.5"
              title={ar ? `${totals.fx_unconverted_container_ids.length} حاوية بعملة أجنبية بلا سعر صرف مخزّن — إجماليها بالعملة الأساسية غير محسوب بدقة، حدّث الأسعار أولًا.` : `${totals.fx_unconverted_container_ids.length} foreign-currency containers have no stored FX rate — their base-currency total is not exact, refresh rates first.`}
            >
              {ar ? `⚠ ${totals.fx_unconverted_container_ids.length} بلا سعر صرف` : `⚠ ${totals.fx_unconverted_container_ids.length} no FX rate`}
            </span>
          )}
          {fxRates.map((r) => (
            <div
              key={r.from}
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 px-2 py-1 flex items-center gap-x-1.5"
              title={r.unknown ? (ar ? 'لا يوجد سعر مخزّن' : 'No stored rate') : `${r.source}${r.isManual ? (ar ? ' • يدوي' : ' • manual') : ''}${r.fetchedAt ? (r.staleHours !== null ? (ar ? ` • منذ ${r.staleHours} ساعة` : ` • ${r.staleHours}h ago`) : ` • ${r.fetchedAt}`) : ''}`}
            >
              <span className="font-extrabold text-[13px]">{r.from} {r.rate !== null ? Number(r.rate).toFixed(4) : '—'}</span>
              {r.unknown ? (
                <span className="font-bold text-rose-600">{ar ? 'لا يوجد سعر مخزّن' : 'No stored rate'}</span>
              ) : r.stale ? (
                <span className="font-extrabold text-amber-700" title={ar ? 'قديم — أكثر من 24 ساعة' : 'Stale — over 24h'}>⚠</span>
              ) : null}
              <button onClick={() => setFxEdit({ from: r.from, rate: r.rate !== null ? String(r.rate) : '', lastKnown: r.rate })} className="px-1.5 py-0.5 rounded bg-white dark:bg-slate-900 border font-bold flex items-center gap-1">
                <Pencil className="w-3 h-3" /> {ar ? 'تعديل' : 'Edit'}
              </button>
            </div>
          ))}
          {fxRates.length === 0 && <span className="text-slate-500">{ar ? 'لا توجد عملات أجنبية مفعّلة، أو تعذر تحميل الأسعار المخزّنة.' : 'No foreign currencies enabled, or stored rates could not be loaded.'}</span>}
          <button onClick={doRefreshFx} disabled={fxRefreshing} className="ms-auto px-2.5 py-1 rounded bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold disabled:opacity-40">
            {fxRefreshing ? (ar ? 'جارٍ التحديث…' : 'Refreshing…') : (ar ? '↻ تحديث الأسعار' : '↻ Refresh rates')}
          </button>
        </div>
      </div>

      {/* ===== اللقطة التاريخية — أرصدة لحظة سابقة من سجل الحركات (قراءة فقط) ===== */}
      <div className="shrink-0 bg-white dark:bg-slate-900 rounded-xl border px-3 py-1.5 text-xs">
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
          {/* Per-currency totals live in this row now (was a separate row) — currencies are never mixed. */}
          {(totals?.by_currency?.length ?? 0) > 1 && (
            <span className="ms-auto flex flex-wrap gap-2">
              {totals!.by_currency.map((c) => (
                <span key={c.currency} className="bg-slate-50 dark:bg-slate-800/60 rounded-lg border px-2 py-0.5 font-bold text-slate-600 dark:text-slate-300">
                  {ar ? `إجمالي ${c.currency}: ` : `Total ${c.currency}: `}<span className="text-slate-900 dark:text-white">{fmtMoney(c.total, c.currency)}</span>
                </span>
              ))}
            </span>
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

      {/* The no-FX-rate warning now lives as a compact badge in the FX strip above. */}

      {/* ===== دمج ب: قايمة بنكية للخزن | خريطة مصغّرة + آخر الحركات ===== */}
      <div className="flex-1 min-h-0 grid lg:grid-cols-[1.55fr_1fr] gap-2.5">
        {/* ----- الخزن — قايمة بنكية مرتبة حسب الرصيد، والضغطة تفتح نافذة الخزنة ----- */}
        {/* ----- الخزن — شبكة أيقونات: الخزن فقط، والحاويات جوّه نافذة الخزنة ----- */}
        <div className="bg-white dark:bg-slate-900 rounded-xl border p-3 text-xs flex flex-col min-h-0">
          <div className="flex items-center justify-between gap-2 mb-2 shrink-0">
            <h3 className="font-extrabold text-sm">{ar ? 'خزن الأقسام جوّه الأم — اضغط أي خزنة لفتح حاوياتها' : 'Department safes inside the mother — tap a safe for its containers'}</h3>
            <span className="text-[11px] text-slate-400">{ar ? 'مرتبة حسب الرصيد • كل خزنة حاوياتها بطريقة+عملة وحصصها' : 'Sorted by balance • each safe: containers by method+currency with portions'}</span>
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
                  <button key={b.id} onClick={() => setBoxDetail(b)} className={`text-start rounded-2xl border-2 border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 hover:border-amber-400 dark:hover:border-amber-500 hover:shadow-md transition-shadow ${b.is_active === 0 ? 'opacity-55' : ''}`}>
                    <span className="w-11 h-11 rounded-2xl flex items-center justify-center" style={{ background: theme.bg, color: theme.fg }}>{boxBigIcon(b)}</span>
                    <span className="block mt-2 font-extrabold text-sm truncate">{ar ? b.name_ar : b.name_en}</span>
                    <span className="block text-[11px] text-slate-500 font-bold truncate">{b.code} • {typeLabel}{b.department ? ` • ${DEPT_AR[b.department] || b.department}` : ''}</span>
                    <span className="block mt-1.5 text-xl font-black font-mono leading-tight text-slate-900 dark:text-white">
                      {boxTotalText(b.id)}
                    </span>
                    {bt && bt.totals_by_currency.some((t) => t.currency !== (totals?.totals_currency || cur) && Math.abs(t.total) > 0.005) && (
                      <span className="block text-[11px] font-bold text-slate-500">{ar ? 'بالعملة الأساسية: ' : 'In base currency: '}{fmtMoney(bt.total_base, totals?.totals_currency || cur)}</span>
                    )}
                    <span className="flex items-center gap-1.5 mt-2 flex-wrap">
                      <span className="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">{conts.length} {ar ? 'حاوية' : 'containers'}</span>
                      {boxHasShared(b.id) && <span className="text-[10px] font-extrabold px-2 py-0.5 rounded-full text-amber-700 bg-amber-100 dark:bg-amber-950 border border-amber-300">{ar ? 'مشترك' : 'shared'}</span>}
                      {b.is_active === 0 && <span className="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-200 dark:bg-slate-800 text-slate-500">{ar ? 'موقوفة' : 'stopped'}</span>}
                      {b.account_ref && <span className="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-sky-50 dark:bg-sky-950 text-sky-700 dark:text-sky-300" dir="ltr">{b.account_ref}</span>}
                    </span>
                    {conts.slice(0, 3).map((c) => (
                      <span key={c.id} className="flex justify-between gap-2 mt-1 text-[11px] font-bold text-slate-500">
                        <span className="truncate">{methodLabel(c.kind, c.provider)} • {c.currency}</span>
                        <span className="font-mono whitespace-nowrap">{fmtMoney(portionOf(c, b.id), c.currency)}</span>
                      </span>
                    ))}
                  </button>
                );
              })}
            </div>
            {departmentBoxes.length === 0 && <p className="text-slate-500 text-center py-4">{ar ? 'لا توجد خزن أقسام بعد — المدير يضيف أول خزنة قسم من زر «خزنة قسم جديدة»' : 'No department safes yet — a manager adds the first one'}</p>}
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
                  <div key={t.id} className="flex-1 min-h-[48px] flex items-center gap-3 px-1 py-0.5 border-b border-slate-100 dark:border-slate-800 last:border-b-0">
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
          <div className="rounded-2xl text-white px-4 py-2 shadow-md" style={{ background: 'linear-gradient(135deg, #0d2a45 0%, #14486f 60%, #0d2a45 100%)' }}>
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
                    {detailBoxTotals ? boxTotalsText(detailBoxTotals.totals_by_currency) : fmtMoney(boxDetail.current_balance, boxDetail.currency)}
                  </div>
                )}
                {!isMainBox && detailBoxTotals && detailBoxTotals.totals_by_currency.some((t) => t.currency !== cur && Math.abs(t.total) > 0.005) && (
                  <div className="text-[11px] font-bold text-white/70">{ar ? 'بالعملة الأساسية: ' : 'In base currency: '}{fmtMoney(detailBoxTotals.total_base, cur)}</div>
                )}
                {isMainBox && (totals?.by_currency?.length ?? 0) > 1 && (
                  <div className="text-[11px] font-bold text-white/70">{boxTotalsText(totals!.by_currency)}</div>
                )}
              </div>
            </div>
            {isMainBox && (
              <p className="mt-2.5 rounded-lg px-2.5 py-1.5 text-[11px] font-extrabold" style={{ background: 'rgba(201,162,39,0.15)', border: '1px solid rgba(201,162,39,0.6)', color: '#c9a227' }}>
                {ar ? 'الأم تجميع وعرض فقط — مفيش تحصيل ولا إيداع ولا سحب ولا جرد منها. افتح خزنة القسم جوّاها واشتغل على حاوياتها، والحركة هتنعكس هنا لوحدها.' : 'The mother is aggregate/display only — no collection, deposit, withdrawal or count from her. Open a department safe inside her; movements reflect here automatically.'}
              </p>
            )}
            <div className="flex flex-wrap gap-1.5 mt-2.5 text-[11px] font-bold">
              <span className="px-2 py-0.5 rounded-lg bg-white/10 border border-white/20">{popupContainers.length} {ar ? 'حاوية' : 'containers'}</span>
              <span className="px-2 py-0.5 rounded-lg bg-white/10 border border-white/20">{ar ? 'الحساب المحاسبي: ' : 'GL: '}{boxDetail.account_code}</span>
              {boxDetail.pending_amount > 0 && <span className="px-2 py-0.5 rounded-lg bg-amber-500/20 border border-amber-400/50 text-amber-200">{ar ? '⏳ معلق غير معتمد: ' : '⏳ Pending: '}{fmtMoney(boxDetail.pending_amount, cur)}</span>}
              {popupContainers.some((c) => c.is_shared === 1) && <span className="px-2 py-0.5 rounded-lg bg-white/10 border border-[#c9a227]/60" style={{ color: '#c9a227' }}>{ar ? 'فيها حاوية مشتركة' : 'Has a shared container'}</span>}
            </div>
          </div>

          {/* Mother: department safes inside her (display only).
              Department safe: its containers grouped by method+currency,
              each card its PORTION in this safe (+ full total and the
              other portions when shared). */}
          {isMainBox && (
            <div>
              <h4 className="font-extrabold text-sm">{ar ? 'خزن الأقسام جوّه الأم — اضغط خزنة القسم للشغل على حاوياتها' : 'Department safes inside the mother — tap one to work on its containers'}</h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 mt-2">
                {sortedBoxes.map((b) => (
                  <button key={b.id} onClick={() => setBoxDetail(b)} className={`text-start rounded-2xl border-2 border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 hover:border-amber-400 ${b.is_active === 0 ? 'opacity-55' : ''}`}>
                    <span className="block font-extrabold text-sm">{ar ? b.name_ar : b.name_en}</span>
                    <span className="block text-[11px] text-slate-500 font-bold">{b.code}{b.department ? ` • ${DEPT_AR[b.department] || b.department}` : ''} • {boxContainers(b.id).length} {ar ? 'حاوية' : 'containers'}{b.is_active === 0 ? (ar ? ' • موقوفة' : ' • stopped') : ''}</span>
                    <span className="block mt-1 text-lg font-black font-mono">{boxTotalText(b.id)}</span>
                  </button>
                ))}
              </div>
              {sortedBoxes.length === 0 && <p className="text-slate-500 font-bold mt-2">{ar ? 'لا توجد خزن أقسام بعد — المدير يضيفها من زر «خزنة قسم جديدة».' : 'No department safes yet.'}</p>}
            </div>
          )}
          <h4 className="font-extrabold text-sm">{isMainBox ? (ar ? 'كل الحاويات بإجماليها الكامل (عرض فقط) — مجمعة بطريقة+عملة' : 'All containers at full totals (display only) — grouped by method+currency') : (ar ? 'حاويات الخزنة بطريقة+عملة — الرقم الكبير حصة الخزنة دي' : 'Safe containers by method+currency — the big figure is this safe’s portion')}</h4>
          {popupContainers.length === 0 && !isMainBox && (
            <div className="rounded-2xl border-2 border-dashed border-slate-300 dark:border-slate-700 px-4 py-6 text-center">
              <Wallet className="w-8 h-8 mx-auto text-slate-400" />
              <p className="text-slate-500 font-bold mt-2">{ar ? 'لا توجد حاويات في خزنة القسم دي بعد' : 'No containers in this department safe yet'}</p>
              <button
                onClick={() => { setBoxDetail(null); setContainerForm({ nameAr: '', nameEn: '', kind: 'CASH', provider: '', accountRef: '', currency: boxDetail.currency, openingBalance: '0', boxIds: [boxDetail.id] }); }}
                className="mt-3 px-3 py-1.5 rounded bg-amber-500 text-slate-950 font-bold inline-flex items-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" /> {ar ? 'أضف أول حاوية بطريقة+عملة' : 'Add the first container (method+currency)'}
              </button>
            </div>
          )}
          {[...new Map(popupContainers.map((c) => [`${METHOD_AR[c.kind] || c.kind}|${c.currency}`, popupContainers.filter((x) => (METHOD_AR[x.kind] || x.kind) === (METHOD_AR[c.kind] || c.kind) && x.currency === c.currency)])).entries()].map(([groupKey, group]) => {
            const [groupMethod, groupCurrency] = groupKey.split('|');
            const groupShown = group.reduce((sum, c) => sum + (isMainBox ? c.balance : portionOf(c, boxDetail.id)), 0);
            return (
              <div key={groupKey}>
                <div className="flex flex-wrap items-center gap-2 mt-1">
                  <span className="font-extrabold text-[12px] px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-slate-800">{groupMethod} • {groupCurrency}</span>
                  <span className="font-mono font-black">{fmtMoney(groupShown, groupCurrency)}</span>
                  {group.length > 1
                    ? <span className="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950 text-amber-700 border border-amber-300">{ar ? `${group.length} حاويات — اختيار إضافي عند التحصيل` : `${group.length} containers — extra choice at payment`}</span>
                    : <span className="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950 text-emerald-700 border border-emerald-200">{ar ? 'حاوية واحدة — تتاخد تلقائيًا بلا اختيار إضافي' : 'One container — taken automatically, no extra choice'}</span>}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 mt-1.5">
                  {group.map((c) => {
                    const theme = kindTheme(c.kind);
                    const shown = isMainBox ? c.balance : portionOf(c, boxDetail.id);
                    const shownBase = isMainBox ? (c.balance_base || c.balance) : portionBaseOf(c, boxDetail.id);
                    const share = popupDenomBase > 0 ? Math.round((shownBase / popupDenomBase) * 100) : 0;
                    const isPrimary = (c.boxes || []).some((b) => b.box_id === boxDetail.id && b.is_primary === 1);
                    const card = (
                      <>
                        <div className="flex items-center gap-2.5">
                          <div className="w-8 h-8 rounded-full flex items-center justify-center shrink-0" style={{ background: theme.bg, color: theme.fg }}>{kindBigIcon(c.kind)}</div>
                          <div className="min-w-0">
                            <div className="font-extrabold text-sm truncate">{ar ? c.name_ar : c.name_en}</div>
                            <div className="text-[11px] text-slate-500 font-bold truncate">{methodLabel(c.kind, c.provider)} • {c.currency} • {c.code}</div>
                            {c.account_ref && <div className="text-[11px] font-bold text-sky-700 dark:text-sky-300 truncate">{c.kind === 'BANK' ? (ar ? 'رقم الحساب: ' : 'Account: ') : (ar ? 'رقم المحفظة: ' : 'Wallet: ')}<span dir="ltr">{c.account_ref}</span></div>}
                          </div>
                        </div>
                        <div className="mt-2 text-lg font-black leading-tight">{fmtMoney(shown, c.currency)}</div>
                        <div className="text-[11px] font-bold text-slate-500">
                          {isMainBox
                            ? (ar ? 'إجمالي الحاوية (مجموع حصصها)' : 'Container total (sum of portions)')
                            : `${ar ? 'حصة الخزنة دي' : 'This safe’s portion'}${c.is_shared === 1 ? ` — ${ar ? 'من إجمالي' : 'of total'} ${fmtMoney(c.balance, c.currency)}` : ''}`}
                        </div>
                        {(c.portions || []).length > 1 && (
                          <div className="text-[11px] font-bold text-slate-500 mt-0.5">
                            {(c.portions || []).map((pt) => `${pt.box_name_ar}: ${fmtMoney(pt.balance, '')}`).join(' • ')}
                          </div>
                        )}
                        {c.currency !== cur && Math.abs(shownBase) > 0.005 && <div className="text-[11px] font-bold text-slate-500">≈ {fmtMoney(shownBase, cur)}</div>}
                        <div className="mt-2 h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                          <div className="h-full rounded-full" style={{ width: `${Math.min(100, Math.max(0, share))}%`, background: theme.bar }} />
                        </div>
                        <div className="flex items-center justify-between gap-1 mt-1.5">
                          <span className="text-[11px] font-bold text-slate-500">{share}% {isMainBox ? (ar ? 'من إجمالي الأم' : 'of the mother') : (ar ? 'من الخزنة' : 'of the safe')}</span>
                          <span className="flex gap-1">
                            {c.is_shared === 1 && <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-violet-100 dark:bg-violet-950 text-violet-700 dark:text-violet-300">{ar ? 'مشتركة' : 'shared'}</span>}
                            {isPrimary && !isMainBox && <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300">{ar ? 'أساسية' : 'primary'}</span>}
                          </span>
                        </div>
                      </>
                    );
                    // Mother = display only: her cards are not buttons and
                    // open no money action. Work happens in the safe.
                    return isMainBox ? (
                      <div key={c.id} className="text-start rounded-2xl border-2 border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/60 p-2">{card}</div>
                    ) : (
                      <button key={c.id} onClick={() => { setContainerDetailBoxId(boxDetail.id); setBoxDetail(null); setContainerDetail(c); }} className="text-start rounded-2xl border-2 border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-2 hover:border-amber-400 dark:hover:border-amber-500 hover:shadow-md transition-shadow">{card}</button>
                    );
                  })}
                </div>
              </div>
            );
          })}
          {!isMainBox && popupContainers.length > 0 && (
            <div className="flex gap-2 flex-wrap">
              <button
                onClick={() => { setBoxDetail(null); setContainerForm({ nameAr: '', nameEn: '', kind: 'CASH', provider: '', accountRef: '', currency: boxDetail.currency, openingBalance: '0', boxIds: [boxDetail.id] }); }}
                className="px-3 py-1.5 rounded bg-amber-500 text-slate-950 font-bold flex items-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" /> {ar ? 'أضف حاوية لهذه الخزنة' : 'Add container to this box'}
              </button>
              <button
                onClick={() => { setBoxDetail(null); setRecModal({ boxId: String(boxDetail.id), type: boxDetail.box_type === 'BANK' ? 'BANK_STATEMENT' : 'CASH_COUNT', actual: '', ref: '', notes: '', containerId: '' }); }}
                className="px-3 py-1.5 rounded bg-emerald-600 text-white font-bold flex items-center gap-1"
              >
                <Scale className="w-3.5 h-3.5" /> {ar ? 'جرد / مطابقة هذه الخزنة' : 'Count / reconcile this box'}
              </button>
            </div>
          )}
          {/* كل إجراءات خزنة القسم جوّه نافذتها — الأم بلا أي إجراء */}
          {!isMainBox && (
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
              onClick={() => { setBoxDetail(null); setTransferModal({ from: String(detailFirstContainer!.id), to: activeContainers.find((c) => c.id !== detailFirstContainer!.id) ? String(activeContainers.find((c) => c.id !== detailFirstContainer!.id)!.id) : '', amount: '', fxRate: '', notes: '', fromCashBoxId: boxDetail.id, toCashBoxId: null, autoCover: false }); }}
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
            <button
              onClick={() => { setBoxAdminErr(''); setBoxAdmin({ id: boxDetail.id, code: boxDetail.code, nameAr: boxDetail.name_ar, nameEn: boxDetail.name_en, department: boxDetail.department || '', accountRef: boxDetail.account_ref || '', isActive: boxDetail.is_active === 1 }); }}
              className="px-3 py-1.5 rounded border font-bold flex items-center gap-1"
            >
              <Pencil className="w-3.5 h-3.5" /> {ar ? 'تعديل / إيقاف الخزنة (مدير)' : 'Edit / stop safe (manager)'}
            </button>
          </div>
          )}
          {!isMainBox && !detailFirstContainer && <p className="text-slate-500">{ar ? 'أضف حاوية أولًا لتفعيل أزرار الإيداع والسحب والتحويل وسحب الأرباح.' : 'Add a container first to enable deposit, withdraw, transfer and profit buttons.'}</p>}
          {!isMainBox && (
          <details>
            <summary className="font-extrabold text-sm border-t pt-2 cursor-pointer">
              {ar ? 'سجل الجرد والمطابقات لهذه الخزنة' : 'Reconciliations for this box'} ({recs.filter((r) => r.cash_box_id === boxDetail.id).length})
            </summary>
            <div className="space-y-1.5 mt-2">
              {recs.filter((r) => r.cash_box_id === boxDetail.id).slice(0, 10).map((r) => (
                <div key={r.id} className="flex justify-between gap-2 text-[11px] bg-slate-50 dark:bg-slate-800/60 rounded-lg px-3 py-2">
                  <span>{r.reconcile_date} • {r.reconcile_type === 'BANK_STATEMENT' ? (ar ? 'مطابقة بنكية' : 'Bank statement') : (ar ? 'جرد نقدي' : 'Cash count')}</span>
                  <span className={`font-bold ${r.variance !== 0 ? 'text-rose-600' : 'text-emerald-600'}`}>{ar ? 'الفرق' : 'Var'}: {fmtMoney(r.variance, cur)}</span>
                </div>
              ))}
              {recs.filter((r) => r.cash_box_id === boxDetail.id).length === 0 && <p className="text-slate-500">{ar ? 'لا توجد مطابقات مسجلة بعد' : 'No reconciliations recorded yet'}</p>}
            </div>
          </details>
          )}
        </ModalShell>
      )}

      {/* --- Container detail popup: movements + actions --- */}
      {containerDetail && (
        <ModalShell title={`${containerDetail.code} — ${ar ? containerDetail.name_ar : containerDetail.name_en}`} onClose={() => setContainerDetail(null)} wide>
          <div className="grid grid-cols-2 gap-2">
            <div><span className="text-slate-500">{ar ? 'الطريقة + العملة: ' : 'Method + currency: '}</span><strong>{methodLabel(containerDetail.kind, containerDetail.provider)} • {containerDetail.currency}</strong></div>
            <div><span className="text-slate-500">{containerDetail.kind === 'BANK' ? (ar ? 'رقم الحساب البنكي: ' : 'Bank account: ') : (ar ? 'رقم المحفظة: ' : 'Wallet number: ')}</span><strong dir="ltr">{containerDetail.account_ref || '—'}</strong></div>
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
            <button onClick={() => { setContainerDetail(null); setTransferModal({ from: String(containerDetail.id), to: activeContainers.find((c) => c.id !== containerDetail.id) ? String(activeContainers.find((c) => c.id !== containerDetail.id)!.id) : '', amount: '', fxRate: '', notes: '', fromCashBoxId: containerDetailBoxId ?? containerDetail.primary_box_id ?? null, toCashBoxId: null, autoCover: false }); }} className="px-3 py-1.5 rounded border font-bold flex items-center gap-1"><ArrowLeftRight className="w-3.5 h-3.5" /> {ar ? 'تحويل منها' : 'Transfer from'}</button>
            <button onClick={() => { setContainerDetail(null); setLinkModal({ containerId: String(containerDetail.id), boxId: activeDepartmentBoxes[0] ? String(activeDepartmentBoxes[0].id) : '' }); }} className="px-3 py-1.5 rounded border font-bold flex items-center gap-1"><Link2 className="w-3.5 h-3.5" /> {ar ? 'ربط بخزنة قسم أخرى' : 'Link to another department safe'}</button>
            <button onClick={() => doToggleContainer(containerDetail)} className="px-3 py-1.5 rounded border border-rose-300 text-rose-700 font-bold">{containerDetail.is_active === 1 ? (ar ? 'إيقاف الحاوية (مدير)' : 'Stop container (manager)') : (ar ? 'تفعيل الحاوية (مدير)' : 'Reactivate container (manager)')}</button>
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
                <label className={labelCls}>{ar ? 'طريقة الدفع (نوع الحاوية) *' : 'Payment method (container kind) *'}</label>
                <select value={containerForm.kind} onChange={(e) => setContainerForm({ ...containerForm, kind: e.target.value, provider: e.target.value === 'INSTAPAY' ? 'INSTAPAY' : e.target.value === 'WALLET' ? containerForm.provider : '' })} className={inputCls}>
                  {CONTAINER_KINDS.map((k) => <option key={k} value={k}>{KIND_AR[k]}</option>)}
                </select>
              </div>
              <div>
                <label className={labelCls}>{ar ? 'العملة *' : 'Currency *'}</label>
                <select value={containerForm.currency} onChange={(e) => setContainerForm({ ...containerForm, currency: e.target.value })} className={inputCls}>
                  {currencyOptions.map((cc) => <option key={cc} value={cc}>{cc}</option>)}
                </select>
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
                <label className={labelCls}>{accountRefLabel(containerForm.kind, ar)}</label>
                <input value={containerForm.accountRef} onChange={(e) => setContainerForm({ ...containerForm, accountRef: e.target.value })} className={inputCls} placeholder="0100xxxxxxx" dir="ltr" />
                {needsAccountRef(containerForm.kind) && <p className="text-[11px] text-slate-500 mt-1">{ar ? 'الرقم بيظهر على بطاقة الحاوية عشان الاستقبال يميز الحساب/المحفظة الصح، خصوصًا لو فيه أكثر من واحدة.' : 'Shown on the container card so staff pick the right account/wallet when there are several.'}</p>}
              </div>
              <div>
                <label className={labelCls}>{ar ? 'الرصيد الافتتاحي' : 'Opening balance'}</label>
                <input type="number" step="0.01" min="0" value={containerForm.openingBalance} onChange={(e) => setContainerForm({ ...containerForm, openingBalance: e.target.value })} className={inputCls} />
                <p className="text-[11px] text-slate-500 mt-1">{ar ? 'إذا كان أكبر من صفر يُرحَّل قيد افتتاحي متوازن (مدين حساب الحاوية / دائن رأس المال).' : 'If above zero, a balanced opening journal is posted.'}</p>
              </div>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'خزنة القسم التي تسكن فيها * (الأم عرض فقط)' : 'Department safe it lives in * (mother is display only)'}</label>
              <div className="flex flex-wrap gap-2">
                {activeDepartmentBoxes.map((b) => {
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
                  ? 'اختر خزنة قسم واحدة لحاوية عادية، أو أكثر لحاوية مشتركة (مثل إنستا باي) — لكل خزنة حصتها، والإجمالي مجموع الحصص ويُحسب مرة واحدة في الأم.'
                  : 'One department safe for a normal container, several for a shared one — each safe holds its portion; the total is the sum, counted once in the mother.'}
              </p>
              {activeDepartmentBoxes.length === 0 && <p className="text-[11px] font-bold text-rose-600 mt-1">{ar ? 'لا توجد خزنة قسم نشطة — المدير يضيف خزنة قسم أولًا، الحاوية ما تسكنش في الأم.' : 'No active department safe — add one first; a container never lives in the mother.'}</p>}
              <div className="mt-2 rounded-lg border border-[#c9a227]/60 bg-amber-50/60 dark:bg-amber-950/30 px-3 py-2 font-bold">
                {ar
                  ? `الربط: «${methodLabel(containerForm.kind, containerForm.provider)} • ${containerForm.currency}»${containerForm.boxIds.length ? ` في ${containerForm.boxIds.map((id) => boxOf(id)?.name_ar || '').filter(Boolean).join('، ')}` : ''} — ${sameMethodCurrencyCount(containerForm.kind, containerForm.currency, containerForm.boxIds) > 0 ? 'فيه حاوية تانية بنفس الطريقة+العملة، فعند التحصيل هيظهر اختيار إضافي بينهم برقم الحساب/المحفظة' : 'دي الحاوية الوحيدة للطريقة+العملة دي، فهتتاخد تلقائيًا عند التحصيل من غير اختيار إضافي'}.`
                  : `Link: “${methodLabel(containerForm.kind, containerForm.provider)} • ${containerForm.currency}” — ${sameMethodCurrencyCount(containerForm.kind, containerForm.currency, containerForm.boxIds) > 0 ? 'another container shares method+currency, so payment will show an extra choice' : 'the only container for this method+currency, taken automatically with no extra choice'}.`}
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setContainerForm(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button className="px-4 py-2 rounded bg-amber-500 text-slate-950 font-bold">{ar ? 'إنشاء الحاوية' : 'Create Container'}</button>
            </div>
          </form>
        </ModalShell>
      )}

      {/* --- Transfer between containers popup (two-column: route + live preview) --- */}
      {transferModal && (
        <TransferModal
          initial={transferModal}
          containers={containers}
          boxes={boxes}
          totals={totals}
          fxRates={fxRates}
          baseCurrency={fxBase || cur}
          ar={ar}
          onClose={() => setTransferModal(null)}
          onDone={load}
          flash={flash}
          portionOf={portionOf}
          boxTotalBase={boxTotalBase}
        />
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
                {activeDepartmentBoxes.map((b) => <option key={b.id} value={b.id}>{ar ? b.name_ar : b.name_en} ({b.code})</option>)}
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
                {departmentBoxes.map((b) => <option key={b.id} value={b.id}>{b.name_ar} — {fmtMoney(b.current_balance, b.currency)}</option>)}
              </select>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'نوع المطابقة' : 'Reconciliation type'}</label>
              <select value={recModal.type} onChange={(e) => setRecModal({ ...recModal, type: e.target.value })} className={inputCls}>
                <option value="CASH_COUNT">{ar ? 'جرد نقدي (عدّ النقدية الفعلية)' : 'Cash count'}</option>
                <option value="BANK_STATEMENT">{ar ? 'مطابقة كشف بنكي' : 'Bank statement'}</option>
              </select>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'الحاوية التي يُرحَّل عليها الفرق (اختياري)' : 'Container the variance posts to (optional)'}</label>
              <select value={recModal.containerId} onChange={(e) => setRecModal({ ...recModal, containerId: e.target.value })} className={inputCls}>
                <option value="">{ar ? 'تلقائي — أكبر حصة نقدية في هذه الخزينة' : 'Automatic — largest cash portion in this box'}</option>
                {(totals?.by_box.find((x) => x.box_id === Number(recModal.boxId))?.containers || [])
                  .filter((c) => !recBox || c.currency === recBox.currency)
                  .map((c) => <option key={c.container_id} value={c.container_id}>{c.name_ar} ({c.currency}) — {fmtMoney(c.balance, '')}</option>)}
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
            <p className="text-[11px] text-slate-500">{ar ? 'أي فرق يُرحَّل تلقائيًا بقيد متوازن إلى الأستاذ العام: العجز إلى مصروف الهالك (5401) والزيادة إلى إيراد زيادة الجرد (4911)، مع تعديل رصيد الحاوية والخزينة بنفس المبلغ.' : 'Any variance posts automatically as a balanced journal: shortage to waste expense (5401), surplus to count-overage gain (4911), adjusting the container and box by the same amount.'}</p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setRecModal(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button className="px-4 py-2 rounded bg-emerald-600 text-white font-bold">{ar ? 'تسجيل المطابقة' : 'Record Reconciliation'}</button>
            </div>
          </form>
        </ModalShell>
      )}

      {/* --- Create box popup (simple) --- */}
      {boxForm && (
        <ModalShell title={ar ? 'إضافة خزنة قسم جديدة جوّه الأم' : 'Add Department Safe inside the Mother'} onClose={() => setBoxForm(null)} wide>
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
                <label className={labelCls}>{ar ? 'الأم' : 'Mother'}</label>
                <p className="px-2.5 py-1.5 rounded border border-[#c9a227]/60 bg-amber-50/60 dark:bg-amber-950/30 font-bold">{ar ? 'الخزنة الرئيسية الأم — تجميع وعرض فقط، وخزنة القسم دي هتسكن جوّاها' : 'Main treasury (mother) — aggregate/display only; this safe lives inside her'}</p>
              </div>
              <div>
                <label className={labelCls}>{ar ? 'القسم *' : 'Department *'}</label>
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
              {(boxForm.kind === 'BANK' || boxForm.kind === 'WALLET') && (
                <div>
                  <label className={labelCls}>{boxForm.kind === 'BANK' ? (ar ? 'رقم الحساب البنكي *' : 'Bank account number *') : (ar ? 'رقم المحفظة *' : 'Wallet number *')}</label>
                  <input value={boxForm.accountRef} onChange={(e) => setBoxForm({ ...boxForm, accountRef: e.target.value })} className={inputCls} placeholder="0100xxxxxxx" dir="ltr" />
                </div>
              )}
              <div>
                <label className={labelCls}>{ar ? 'العملة' : 'Currency'}</label>
                <select value={boxForm.currency} onChange={(e) => setBoxForm({ ...boxForm, currency: e.target.value })} className={inputCls}>
                  {currencyOptions.map((cc) => <option key={cc} value={cc}>{cc}</option>)}
                </select>
              </div>
            </div>
            <p className="text-[11px] text-slate-500">{ar ? 'الخزنة نفسها ما فيهاش فلوس سايبة — الفلوس قاعدة في حاوياتها بطريقة+عملة. بعد الإنشاء أضف حاوياتها من زر «حاوية جديدة» برصيدها الافتتاحي إن وجد.' : 'A safe holds no loose money — money sits in its method+currency containers. Add them next from “New Container”.'}</p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setBoxForm(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button className="px-4 py-2 rounded bg-amber-500 text-slate-950 font-bold">{ar ? 'إنشاء خزنة القسم' : 'Create Department Safe'}</button>
            </div>
          </form>
        </ModalShell>
      )}

      {/* --- Manager: edit / stop a department safe --- */}
      {boxAdmin && (
        <ModalShell title={`${ar ? 'تعديل / إيقاف خزنة قسم' : 'Edit / stop department safe'} — ${boxAdmin.code}`} onClose={() => setBoxAdmin(null)}>
          <form onSubmit={doBoxAdmin} className="space-y-3">
            {boxAdminErr && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-900 dark:bg-rose-950 dark:text-rose-200 text-xs font-semibold">{boxAdminErr}</div>}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>{ar ? 'الاسم بالعربية *' : 'Arabic name *'}</label>
                <input value={boxAdmin.nameAr} onChange={(e) => setBoxAdmin({ ...boxAdmin, nameAr: e.target.value })} className={inputCls} required />
              </div>
              <div>
                <label className={labelCls}>{ar ? 'الاسم بالإنجليزية' : 'English name'}</label>
                <input value={boxAdmin.nameEn} onChange={(e) => setBoxAdmin({ ...boxAdmin, nameEn: e.target.value })} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>{ar ? 'القسم *' : 'Department *'}</label>
                <select value={boxAdmin.department} onChange={(e) => setBoxAdmin({ ...boxAdmin, department: e.target.value })} className={inputCls} required>
                  <option value="">{ar ? '— اختر القسم' : '— Select department'}</option>
                  {DEPARTMENTS.map((d) => <option key={d} value={d}>{DEPT_AR[d]}</option>)}
                </select>
              </div>
              <div>
                <label className={labelCls}>{ar ? 'رقم الحساب / المحفظة' : 'Account / wallet number'}</label>
                <input value={boxAdmin.accountRef} onChange={(e) => setBoxAdmin({ ...boxAdmin, accountRef: e.target.value })} className={inputCls} dir="ltr" />
              </div>
              <div>
                <label className={labelCls}>{ar ? 'الحالة' : 'Status'}</label>
                <label className="flex items-center gap-2 px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 font-bold cursor-pointer">
                  <input type="checkbox" checked={boxAdmin.isActive} onChange={(e) => setBoxAdmin({ ...boxAdmin, isActive: e.target.checked })} />
                  {ar ? 'نشطة' : 'Active'}
                </label>
              </div>
            </div>
            <p className="text-[11px] text-slate-500">{ar ? 'إيقاف خزنة برصيد غير صفر أو فيها خزن فرعية نشطة مرفوض من النظام وهيظهر السبب هنا — حوّل الرصيد من حاوياتها الأول. الموقوفة ما تظهرش في التحصيل وتاريخها محفوظ، والأم ما بتتوقفش لأنها تجميع وعرض فقط.' : 'Stopping a nonzero safe (or one with active children) is refused with the reason shown here. A stopped safe leaves payment choices; its history stays. The mother is never stopped — she is aggregate/display only.'}</p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setBoxAdmin(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button className="px-4 py-2 rounded bg-amber-500 text-slate-950 font-bold">{boxAdmin.isActive ? (ar ? 'حفظ التعديل' : 'Save') : (ar ? 'إيقاف الخزنة' : 'Stop safe')}</button>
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
