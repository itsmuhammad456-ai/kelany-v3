import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle, ArrowLeftRight, Banknote, BedDouble, Calculator, CalendarDays, Check, CheckCircle2,
  ChevronDown, ChevronUp, Clock, CreditCard, Receipt, RotateCcw, User,
  Wallet, X, XCircle
} from 'lucide-react';
import type { Lang, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { openStoredFile } from '../lib/storedFile';
import { fmtMoney } from '../i18n';
import { SENSITIVE_BUTTONS_OFF, type SensitiveButtonPolicy } from '../lib/sensitiveButtons';
import { errMessage } from '../lib/errors';

/* ------------------------------------------------------------------ */
/* Types — §3 contract (live in this file; src/types.ts untouched)     */
/* The backend builds GET /api/approvals/:id/detail on the same        */
/* contract in parallel. Optional fields below cover §7.1/§7.2:        */
/* last_correction + reversal fields are NOT in §3 — their names are   */
/* the contract's own words (reversed_at / reversed_by /               */
/* reversal_reason / reversal_journal_entry_id) and must be confirmed  */
/* with the backend track (see report).                                */
/* ------------------------------------------------------------------ */
export interface ApprovalDetailDecision {
  level: number;
  decision: 'APPROVED' | 'REJECTED';
  reason: string;
  decider_name: string;
  decided_at: string;
}

export interface LastCorrection {
  from_method: string;
  to_method: string;
  corrected_by_name: string;
  corrected_at: string;
  reason?: string;
}

export interface ApprovalDetailRequest {
  id: number;
  request_number: string;
  operation_type: string;
  entity_type: string;
  amount: number;
  currency: string;
  payment_method: string;
  method_display?: string;
  cash_box_name?: string;
  status: string;
  reason: string;
  requested_by_name: string;
  requested_at: string;
  final_decision_by_name?: string;
  final_decision_at?: string;
  rejection_reason?: string;
  decisions: ApprovalDetailDecision[];
  journal_entry_id?: number | null;
  last_correction?: LastCorrection | null;
  reversed_at?: string;
  reversed_by?: number;
  reversed_by_name?: string;
  reversal_reason?: string;
  reversal_journal_entry_id?: number | null;
  reversed_amount?: number;
}

export type ApprovalDetailKind =
  | 'BOOKING_PAYMENT' | 'BUFFET_COLLECTION' | 'EXPENSE' | 'EXCHANGE' | 'ADVANCE'
  | 'PAYROLL_RUN' | 'PROFIT_DISTRIBUTION' | 'PARTNER_WITHDRAWAL' | 'SHIFT_RECEIVE' | 'DISCOUNT' | 'REFUND' | 'CANCEL_FEE'
  | 'MANUAL_JOURNAL' | 'RATE_OVERRIDE' | 'GENERIC';

export interface BuffetOrderItem { name: string; qty: number; unit_price: number; total: number }
export interface BuffetOrder {
  order_number: string;
  guest_name: string;
  room_number?: string;
  items: BuffetOrderItem[];
  order_total: number;
}
export interface PayrollEmployee {
  name: string; base: number; allowances: number; deductions: number;
  advance_installment: number; buffet: number; net: number;
}
export interface ShiftLine { method: string; expected: number; counted: number; difference: number }
export interface JournalLine { account_code: string; account_name: string; debit: number; credit: number }

export interface ApprovalDetail {
  kind: ApprovalDetailKind;
  unresolved_note?: string;
  booking?: {
    number: string; guest_name: string; room_number?: string; check_in?: string; check_out?: string;
    total: number; approved_paid: number; pending: number; due: number;
  };
  payment?: {
    number?: string; method: string; method_display?: string; container_name?: string; currency: string; amount: number;
    fx_rate?: number; fx_source?: string; fx_at?: string; reference?: string; direction?: string;
  };
  buffet?: {
    collection_number?: string; orders: BuffetOrder[]; orders_total: number; orders_count: number;
  };
  expense?: {
    category: string; payee?: string; receipt_url?: string | null;
    no_receipt_reason?: string; recorded_by?: string;
  };
  exchange?: {
    direction: string; from_amount: number; from_currency: string; to_amount: number; to_currency: string;
    rate: number; rate_source?: string; rate_at?: string; voucher_number?: string;
  };
  advance?: {
    employee_name: string; amount: number; installments?: number; remaining?: number; voucher_number?: string;
  };
  payroll?: {
    run_number?: string; period?: string; employees: PayrollEmployee[]; total_net: number;
  };
  /** Profit distribution detail (migration 043): period profit, lines
      per partner with withdrawn/remaining, distribution status. */
  profitDistribution?: {
    distribution_number: string; period_name: string; period_start: string; period_end: string;
    total_profit: number; total_distributed: number; status: string;
    lines: Array<{ partner_name: string; share_percent: number; amount: number; withdrawn: number; remaining: number }>;
  };
  /** Partner withdrawal detail (migration 043). */
  partnerWithdrawal?: {
    withdrawal_number: string; partner_name: string; amount: number; currency: string;
    container_name: string; status: string; notes?: string;
  };
  shift?: {
    shift_name?: string; lines: ShiftLine[];
    total_expected: number; total_counted: number; total_difference: number;
  };
  discount?: { booking_number?: string; guest_name?: string; original?: number; discount?: number; final?: number };
  refund?: { booking_number?: string; guest_name?: string; amount?: number; reason?: string };
  cancelFee?: { booking_number?: string; guest_name?: string; fee?: number };
  /** RATE_OVERRIDE detail (design §5.4 / §10.2): standard vs current vs
      requested nightly rate, the difference, nights, half-day effect and
      the original reason. All fields optional — older servers send none. */
  rateChange?: {
    booking_number?: string; guest_name?: string; room_number?: string;
    stay_id?: number; nights?: number;
    base_nightly_rate?: number; old_nightly_rate?: number; requested_nightly_rate?: number;
    nightly_diff?: number; total_diff?: number; half_day_effect?: number;
    currency?: string; reason?: string;
  };
  journal?: { lines: JournalLine[] };
}

export interface ApprovalDetailResponse {
  ok: true;
  request: ApprovalDetailRequest;
  detail: ApprovalDetail;
}

/** Minimal row shape the page passes in (its ApprovalRow satisfies this). */
export interface ApprovalSummary {
  id: number;
  request_number: string;
  operation_type: string;
  amount: number;
  currency?: string;
  requested_by: number;
  reason: string;
}

export interface ApprovalDetailModalProps {
  lang: Lang;
  user: UserSession;
  currency: string;
  row: ApprovalSummary;
  initialDecision?: 'APPROVED' | 'REJECTED';
  canDecide: boolean;
  sodOn: boolean;
  /**
   * Sensitive-button policy (GAP §8, item 8) — passed by ApprovalsPage
   * from GET /api/settings. Defaults to ALL OFF: while the policy is
   * loading, the void/correct buttons stay hidden. The switches are a
   * display layer only — the reverse/correct endpoints still enforce
   * manager-only + SoD + audit server-side.
   */
  policy?: SensitiveButtonPolicy;
  onClose: () => void;
  onDecided: (decision: 'APPROVED' | 'REJECTED', requestNumber: string) => void;
  onChanged: () => void;
}

/* ------------------------------------------------------------------ */
/* Labels                                                              */
/* ------------------------------------------------------------------ */
const TYPE_LABEL: Record<string, { ar: string; en: string }> = {
  PAYMENT_RECEIPT: { ar: 'سند قبض', en: 'Payment receipt' },
  EXPENSE_PAYMENT: { ar: 'سند صرف', en: 'Expense payment' },
  CURRENCY_EXCHANGE: { ar: 'تحويل عملة (صرافة)', en: 'Currency exchange' },
  REFUND: { ar: 'رد مبلغ للنزيل', en: 'Guest refund' },
  EXCEPTIONAL_DISCOUNT: { ar: 'خصم استثنائي', en: 'Exceptional discount' },
  FB_ORDER_DISCOUNT: { ar: 'خصم طلب بوفيه', en: 'Buffet order discount' },
  INVOICE_VOID: { ar: 'إلغاء فاتورة', en: 'Invoice void' },
  RATE_OVERRIDE: { ar: 'تجاوز سعر الغرفة', en: 'Room rate override' },
  CASH_ADJUSTMENT: { ar: 'تسوية خزنة', en: 'Cash box adjustment' },
  INVENTORY_ADJUSTMENT: { ar: 'تسوية مخزون', en: 'Inventory adjustment' },
  BOOKING_CANCEL_FEE: { ar: 'رسوم إلغاء حجز', en: 'Booking cancellation fee' },
  MANUAL_JOURNAL: { ar: 'قيد يومية يدوي', en: 'Manual journal' },
  SALARY_ADVANCE: { ar: 'سلفة مرتب', en: 'Salary advance' },
  PAYROLL_RUN: { ar: 'تشغيل مرتبات', en: 'Payroll run' }
};

const KIND_LABEL: Record<ApprovalDetailKind, string> = {
  BOOKING_PAYMENT: 'دفع حجز',
  BUFFET_COLLECTION: 'تحصيل بوفيه جماعي',
  EXPENSE: 'مصروف',
  EXCHANGE: 'صرافة',
  ADVANCE: 'سلفة',
  PAYROLL_RUN: 'تشغيل مرتبات',
  PROFIT_DISTRIBUTION: 'توزيع أرباح',
  PARTNER_WITHDRAWAL: 'سحب أرباح شريك',
  SHIFT_RECEIVE: 'استلام وردية',
  DISCOUNT: 'خصم',
  REFUND: 'رد مبلغ',
  CANCEL_FEE: 'رسوم إلغاء',
  MANUAL_JOURNAL: 'قيد يدوي',
  RATE_OVERRIDE: 'تجاوز سعر الغرفة',
  GENERIC: 'طلب عام'
};

export const METHOD_LABEL: Record<string, string> = {
  CASH: 'نقدي', CARD: 'بطاقة', BANK_TRANSFER: 'تحويل بنكي', WALLET: 'محفظة إلكترونية',
  CHEQUE: 'شيك', CORPORATE_AR: 'حساب شركة', INSTAPAY: 'إنستا باي', VODAFONE: 'فودافون كاش', FAWRY: 'فوري', BANK: 'بنكي'
};

function methodLabel(m?: string): string {
  if (!m) return '—';
  return METHOD_LABEL[m] || m;
}

function statusLabel(s: string, ar: boolean): { text: string; cls: string } {
  switch (s) {
    case 'PENDING_APPROVAL':
    case 'PENDING':
      return { text: ar ? 'معلّقة' : 'Pending', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-200' };
    case 'APPROVED':
      return { text: ar ? 'معتمدة' : 'Approved', cls: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-200' };
    case 'REJECTED':
      return { text: ar ? 'مرفوضة' : 'Rejected', cls: 'bg-rose-100 text-rose-700 dark:bg-rose-900/50 dark:text-rose-200' };
    case 'REVERSED':
      return { text: ar ? 'معكوسة' : 'Reversed', cls: 'bg-violet-100 text-violet-700 dark:bg-violet-900/50 dark:text-violet-200' };
    default:
      return { text: s, cls: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200' };
  }
}

/** requested_at comes from SQLite as "YYYY-MM-DD HH:MM:SS" (UTC). */
function parseTs(s?: string): number {
  if (!s) return 0;
  const t = Date.parse(s.replace(' ', 'T') + 'Z');
  return Number.isNaN(t) ? Date.parse(s) : t;
}

function fmtDateTime(s?: string): string {
  if (!s) return '—';
  const d = new Date(parseTs(s));
  return Number.isNaN(d.getTime()) ? s : d.toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function fmtDate(s?: string): string {
  if (!s) return '—';
  const d = new Date(parseTs(s));
  return Number.isNaN(d.getTime()) ? s : d.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

/* Payment methods the system actually stores (payments CHECK, mig. 003 + 018),
   plus the wallet providers, which v3 distinguishes by CONTAINER type, not by
   stored method (all three store as WALLET). The backend correct-method and
   filter endpoints accept these display keys (§8): INSTAPAY = WALLET +
   InstaPay container, VODAFONE = WALLET + Vodafone container, FAWRY = WALLET
   + Fawry container. There is deliberately NO generic "wallet" button — the
   old one silently resolved to the only WALLET-kind container (Vodafone).
   Big coloured buttons, like the payment window. */
const METHOD_OPTIONS: { code: string; ar: string; btn: string }[] = [
  { code: 'CASH', ar: 'نقدي', btn: 'bg-emerald-600 hover:bg-emerald-500 text-white' },
  { code: 'CARD', ar: 'بطاقة', btn: 'bg-indigo-600 hover:bg-indigo-500 text-white' },
  { code: 'BANK_TRANSFER', ar: 'تحويل بنكي', btn: 'bg-sky-600 hover:bg-sky-500 text-white' },
  { code: 'INSTAPAY', ar: 'إنستا باي', btn: 'bg-rose-600 hover:bg-rose-500 text-white' },
  { code: 'VODAFONE', ar: 'فودافون كاش', btn: 'bg-red-600 hover:bg-red-500 text-white' },
  { code: 'FAWRY', ar: 'فوري', btn: 'bg-orange-600 hover:bg-orange-500 text-white' },
  { code: 'CHEQUE', ar: 'شيك', btn: 'bg-slate-600 hover:bg-slate-500 text-white' },
  { code: 'CORPORATE_AR', ar: 'حساب شركة', btn: 'bg-amber-600 hover:bg-amber-500 text-white' }
];

const PAGE_SIZE = 8;

/* ------------------------------------------------------------------ */
/* Small building blocks                                               */
/* ------------------------------------------------------------------ */
function KV({ label, value, bold }: { label: string; value: React.ReactNode; bold?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-2 py-0.5">
      <span className="text-slate-500 shrink-0">{label}</span>
      <span className={bold ? 'font-extrabold' : 'font-bold text-end'}>{value}</span>
    </div>
  );
}

function Section({ title, icon, defaultOpen, children }: {
  title: string; icon?: React.ReactNode; defaultOpen?: boolean; children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen ?? true);
  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
      <button type="button" onClick={() => setOpen(!open)} className="w-full flex items-center justify-between px-3 py-2 bg-slate-50 dark:bg-slate-800/70 text-xs font-extrabold">
        <span className="flex items-center gap-1.5">{icon}{title}</span>
        {open ? <ChevronUp className="w-4 h-4 text-slate-400" /> : <ChevronDown className="w-4 h-4 text-slate-400" />}
      </button>
      {open && <div className="px-3 py-2 text-xs space-y-0.5">{children}</div>}
    </div>
  );
}

function Pager({ page, pages, onPage }: { page: number; pages: number; onPage: (p: number) => void }) {
  if (pages <= 1) return null;
  return (
    <div className="flex items-center justify-center gap-1 pt-1.5" dir="ltr">
      {Array.from({ length: pages }, (_, i) => i + 1).map((p) => (
        <button
          key={p}
          type="button"
          onClick={() => onPage(p)}
          className={`w-6 h-6 rounded-md text-[11px] font-bold ${p === page ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900' : 'border border-slate-300 dark:border-slate-700'}`}
        >
          {p}
        </button>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* The modal — two-column body (kind sections | meta + decision) so   */
/* the full detail fits at 1366×768 with NO scrolling: long lists     */
/* paginate 8/page and only the kind's primary section starts open.   */
/* Below lg the columns stack and the body may scroll (small screens). */
/* ------------------------------------------------------------------ */
export const ApprovalDetailModal: React.FC<ApprovalDetailModalProps> = ({
  lang, user, currency, row, initialDecision, canDecide, sodOn, policy = SENSITIVE_BUTTONS_OFF, onClose, onDecided, onChanged
}) => {
  const ar = lang === 'ar';
  const cur = row.currency || currency;
  const isManager = user.roleCode === 'SYSTEM_ADMIN' || user.roleCode === 'HOTEL_MANAGER';

  const [detail, setDetail] = useState<ApprovalDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState('');

  // Decision section (moved from ApprovalsPage — same rules, same mapping)
  const [decision, setDecision] = useState<'APPROVED' | 'REJECTED'>(initialDecision || 'APPROVED');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [receiptErr, setReceiptErr] = useState('');

  // Sub-modals (§7.1 correct method / §7.2 reversal)
  const [correctOpen, setCorrectOpen] = useState(false);
  const [correctMethod, setCorrectMethod] = useState('');
  const [correctReason, setCorrectReason] = useState('');
  const [correctBusy, setCorrectBusy] = useState(false);
  const [correctErr, setCorrectErr] = useState('');
  const [reverseOpen, setReverseOpen] = useState(false);
  const [reverseReason, setReverseReason] = useState('');
  const [reverseBusy, setReverseBusy] = useState(false);
  const [reverseErr, setReverseErr] = useState('');

  // Pagination inside the modal (no scrolling — 8/page)
  const [buffetPage, setBuffetPage] = useState(1);
  const [payrollPage, setPayrollPage] = useState(1);

  const loadDetail = async () => {
    setLoading(true);
    setLoadErr('');
    try {
      const res = await apiFetch<ApprovalDetailResponse>(`/api/approvals/${row.id}/detail`);
      setDetail(res);
    } catch (e) {
      const code = (e as { code?: string }).code || '';
      const status = (e as { status?: number }).status;
      if (status === 403 || code === 'FORBIDDEN') {
        setLoadErr(ar
          ? 'لا يمكنك عرض تفاصيل هذا الطلب — غير المدير يرى معاملاته هو فقط.'
          : 'You cannot view this request — non-managers only see their own requests.');
      } else if (status === 404) {
        setLoadErr(ar ? 'هذا الطلب غير موجود.' : 'This request was not found.');
      } else {
        setLoadErr(errMessage(e));
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { loadDetail(); }, [row.id]);

  const req = detail?.request;
  const det = detail?.detail;
  const isPending = req ? req.status === 'PENDING_APPROVAL' || req.status === 'PENDING' : false;
  const isReversed = req?.status === 'REVERSED';
  const isApproved = req?.status === 'APPROVED';

  // SoD guards — unchanged from ApprovalsPage
  const isOwn = sodOn && row.requested_by === user.id && user.roleCode !== 'SYSTEM_ADMIN';
  const isSystemAdminOwn = row.requested_by === user.id && user.roleCode === 'SYSTEM_ADMIN';

  const submitDecision = async () => {
    if (!req) return;
    if (isOwn) {
      setErr(ar ? 'فصل المهام: لا يمكنك اعتماد أو رفض طلبك الشخصي — يجب أن يقرره موظف آخر مخوّل.' : 'Separation of duties: you cannot decide your own request — another authorized user must decide it.');
      return;
    }
    if (decision === 'REJECTED' && !reason.trim()) {
      setErr(ar ? 'سبب الرفض إلزامي — اكتب سبباً واضحاً قبل تأكيد الرفض.' : 'A rejection reason is required before confirming.');
      return;
    }
    setBusy(true);
    setErr('');
    try {
      await apiFetch(`/api/approvals/${row.id}/decide`, {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({ decision, reason: reason.trim() || (decision === 'APPROVED' ? 'Approved' : '') })
      });
      onDecided(decision, row.request_number);
    } catch (e) {
      const code = (e as { code?: string }).code || '';
      setErr(
        code === 'SOD_VIOLATION'
          ? ar ? 'فصل المهام: لا يمكنك اعتماد أو رفض طلبك الشخصي — يجب أن يقرره موظف آخر مخوّل.' : 'Separation of duties: you cannot decide your own request.'
          : code === 'ALREADY_DECIDED'
            ? ar ? 'تم البت في هذا الطلب مسبقاً ولا يمكن تعديله.' : 'This request was already decided.'
            : errMessage(e)
      );
    } finally {
      setBusy(false);
    }
  };

  const currentMethod = det?.payment?.method_display || det?.payment?.method || req?.method_display || req?.payment_method || '';

  const submitCorrectMethod = async () => {
    if (!req || !correctMethod || correctMethod === currentMethod) return;
    setCorrectBusy(true);
    setCorrectErr('');
    try {
      await apiFetch(`/api/approvals/${row.id}/correct-method`, {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({ payment_method: correctMethod, reason: correctReason.trim() || undefined })
      });
      setCorrectOpen(false);
      setCorrectReason('');
      onChanged();
      loadDetail();
    } catch (e) {
      setCorrectErr(errMessage(e));
    } finally {
      setCorrectBusy(false);
    }
  };

  const submitReverse = async () => {
    if (!req) return;
    if (reverseReason.trim().length < 10) {
      setReverseErr(ar ? 'سبب العكس إلزامي — 10 أحرف على الأقل.' : 'A reversal reason is required — at least 10 characters.');
      return;
    }
    setReverseBusy(true);
    setReverseErr('');
    try {
      await apiFetch(`/api/approvals/${row.id}/reverse`, {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({ reason: reverseReason.trim() })
      });
      setReverseOpen(false);
      setReverseReason('');
      onChanged();
      loadDetail();
    } catch (e) {
      const code = (e as { code?: string }).code || '';
      setReverseErr(
        code === 'ALREADY_REVERSED'
          ? ar ? 'هذا الطلب معكوس أصلاً — لا يمكن عكسه مرة أخرى.' : 'This request is already reversed.'
          : errMessage(e)
      );
    } finally {
      setReverseBusy(false);
    }
  };

  const kind = det?.kind || 'GENERIC';

  const buffetOrders = det?.buffet?.orders || [];
  const buffetPages = Math.max(1, Math.ceil(buffetOrders.length / PAGE_SIZE));
  const buffetSlice = useMemo(
    () => buffetOrders.slice((buffetPage - 1) * PAGE_SIZE, buffetPage * PAGE_SIZE),
    [buffetOrders, buffetPage]
  );
  const buffetShownSum = useMemo(() => buffetSlice.reduce((s, o) => s + (Number(o.order_total) || 0), 0), [buffetSlice]);
  const buffetAllSum = useMemo(() => buffetOrders.reduce((s, o) => s + (Number(o.order_total) || 0), 0), [buffetOrders]);

  const payrollEmps = det?.payroll?.employees || [];
  const payrollPages = Math.max(1, Math.ceil(payrollEmps.length / PAGE_SIZE));
  const payrollSlice = useMemo(
    () => payrollEmps.slice((payrollPage - 1) * PAGE_SIZE, payrollPage * PAGE_SIZE),
    [payrollEmps, payrollPage]
  );

  const typeText = TYPE_LABEL[row.operation_type]
    ? (ar ? TYPE_LABEL[row.operation_type].ar : TYPE_LABEL[row.operation_type].en)
    : row.operation_type;
  const st = req ? statusLabel(req.status, ar) : statusLabel('PENDING_APPROVAL', ar);
  const canReverse = isManager && isApproved && kind !== 'SHIFT_RECEIVE';
  // Only the kind's primary section starts open; the rest collapse.
  const openFor = (k: ApprovalDetailKind) => kind === k;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={() => !busy && onClose()}>
      <div
        className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-4xl max-h-[94dvh] overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-2 px-5 pt-3 pb-2.5 border-b border-slate-200 dark:border-slate-800">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-mono font-extrabold text-base">{req?.request_number || row.request_number}</span>
              <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-[11px] font-bold">{typeText}</span>
              <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${st.cls}`}>{st.text}</span>
              {det && <span className="px-2 py-0.5 rounded-full bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 text-[11px] font-bold">{KIND_LABEL[kind]}</span>}
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              {ar ? 'السبب / البيان:' : 'Reason:'} {req?.reason || row.reason}
            </div>
          </div>
          <div className="text-end shrink-0">
            <div className="font-extrabold text-xl text-amber-600">{fmtMoney(req?.amount ?? row.amount, req?.currency || cur)}</div>
            {isReversed && (
              <div className="text-[11px] font-bold text-violet-600">{ar ? 'المبلغ المعكوس: ' : 'Reversed amount: '}{fmtMoney(req?.reversed_amount ?? req?.amount ?? row.amount, req?.currency || cur)}</div>
            )}
            <button onClick={onClose} className="text-slate-400 font-bold text-lg leading-none mt-0.5" aria-label={ar ? 'إغلاق' : 'Close'}>✕</button>
          </div>
        </div>

        {/* Body */}
        <div className="px-5 py-3 text-xs overflow-y-auto lg:overflow-hidden">
          {loading ? (
            <div className="py-10 text-center text-slate-500">{ar ? 'جارٍ تحميل التفاصيل الكاملة...' : 'Loading full details...'}</div>
          ) : loadErr || !detail || !req || !det ? (
            <div className="p-4 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-rose-700 dark:text-rose-300 font-semibold text-center">
              {loadErr || (ar ? 'تعذّر تحميل التفاصيل.' : 'Could not load details.')}
            </div>
          ) : (
            <div className="space-y-2.5">
              {/* Reversed banner (full width) */}
              {isReversed && (
                <div className="p-3 rounded-xl bg-violet-50 dark:bg-violet-950/40 border border-violet-200 dark:border-violet-900 text-violet-800 dark:text-violet-200 font-semibold space-y-1">
                  <div className="flex items-center gap-1.5 font-extrabold"><RotateCcw className="w-4 h-4" /> {ar ? 'تم عكس هذه المعاملة' : 'This transaction was reversed'}</div>
                  <div>{ar ? 'عكسها:' : 'Reversed by:'} {req.reversed_by_name || req.reversed_by || '—'}{req.reversed_at ? ` • ${fmtDateTime(req.reversed_at)}` : ''}</div>
                  {req.reversal_reason && <div>{ar ? 'سبب العكس:' : 'Reversal reason:'} {req.reversal_reason}</div>}
                  {req.reversal_journal_entry_id != null && <div>{ar ? 'القيد العكسي:' : 'Reversal journal:'} #{req.reversal_journal_entry_id}</div>}
                </div>
              )}

              {det.unresolved_note && (
                <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 text-amber-700 dark:text-amber-300 font-semibold">
                  {det.unresolved_note}
                </div>
              )}

              <div className="grid gap-2.5 lg:grid-cols-[1.45fr_1fr]">
                {/* ======== Left: per-kind sections ======== */}
                <div className="space-y-2.5 min-w-0">
                  {det.booking && (
                    <Section title={ar ? 'الحجز' : 'Booking'} icon={<CalendarDays className="w-4 h-4 text-slate-400" />} defaultOpen={openFor('BOOKING_PAYMENT')}>
                      <KV label={ar ? 'رقم الحجز' : 'Booking'} value={det.booking.number} bold />
                      <KV label={ar ? 'النزيل' : 'Guest'} value={det.booking.guest_name} />
                      {det.booking.room_number && <KV label={ar ? 'الغرفة' : 'Room'} value={det.booking.room_number} />}
                      {(det.booking.check_in || det.booking.check_out) && (
                        <KV label={ar ? 'الفترة' : 'Stay'} value={`${fmtDate(det.booking.check_in)} ← ${fmtDate(det.booking.check_out)}`} />
                      )}
                      <div className="border-t border-slate-200 dark:border-slate-700 pt-1 mt-1">
                        <KV label={ar ? 'إجمالي الحجز' : 'Booking total'} value={fmtMoney(det.booking.total, req.currency || cur)} />
                        <KV label={ar ? 'المدفوع المعتمد' : 'Approved paid'} value={fmtMoney(det.booking.approved_paid, req.currency || cur)} />
                        <KV label={ar ? 'معلّق بانتظار القرار' : 'Pending approval'} value={fmtMoney(det.booking.pending, req.currency || cur)} />
                        <KV label={ar ? 'المستحق على الحجز' : 'Due on booking'} value={<span className="text-amber-600">{fmtMoney(det.booking.due, req.currency || cur)}</span>} bold />
                        <div className="text-[11px] text-slate-400">
                          {fmtMoney(det.booking.total, req.currency || cur)} − {fmtMoney(det.booking.approved_paid, req.currency || cur)} − {fmtMoney(det.booking.pending, req.currency || cur)} = {fmtMoney(det.booking.due, req.currency || cur)}
                        </div>
                      </div>
                    </Section>
                  )}

                  {(det.payment || currentMethod) && (
                    <Section title={ar ? 'الدفع' : 'Payment'} icon={<Wallet className="w-4 h-4 text-slate-400" />} defaultOpen={openFor('BOOKING_PAYMENT')}>
                      {det.payment?.number && <KV label={ar ? 'رقم الدفعة' : 'Payment no.'} value={det.payment.number} />}
                      <KV label={ar ? 'طريقة الدفع' : 'Method'} value={<span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800">{methodLabel(currentMethod)}</span>} bold />
                      {det.payment?.container_name && <KV label={ar ? 'الحاوية' : 'Container'} value={det.payment.container_name} />}
                      {req.cash_box_name && <KV label={ar ? 'الخزنة' : 'Cash box'} value={req.cash_box_name} />}
                      <KV label={ar ? 'المبلغ' : 'Amount'} value={fmtMoney(det.payment?.amount ?? req.amount, det.payment?.currency || req.currency || cur)} bold />
                      {det.payment?.direction && <KV label={ar ? 'الاتجاه' : 'Direction'} value={det.payment.direction === 'INBOUND' ? (ar ? 'إيراد (داخل)' : 'Inbound') : det.payment.direction === 'OUTBOUND' ? (ar ? 'مصروف (خارج)' : 'Outbound') : det.payment.direction} />}
                      {det.payment?.reference && <KV label={ar ? 'المرجع' : 'Reference'} value={det.payment.reference} />}
                      {det.payment?.fx_rate != null && (
                        <div className="mt-1 p-2 rounded-lg bg-slate-50 dark:bg-slate-800/60 space-y-0.5">
                          <div className="font-extrabold">{ar ? 'سعر الصرف' : 'FX rate'}: {det.payment.fx_rate}</div>
                          {det.payment.fx_source && <div>{ar ? 'المصدر:' : 'Source:'} {det.payment.fx_source}</div>}
                          {det.payment.fx_at && <div>{ar ? 'وقت السعر:' : 'Rate time:'} {fmtDateTime(det.payment.fx_at)}</div>}
                        </div>
                      )}
                      {isManager && policy.showCorrectPaymentMethod && (
                        <div className="pt-1">
                          <button type="button" onClick={() => { setCorrectMethod(currentMethod); setCorrectErr(''); setCorrectOpen(true); }} className="px-3 py-1.5 rounded-lg border border-sky-300 dark:border-sky-800 text-sky-700 dark:text-sky-300 font-bold flex items-center gap-1">
                            <ArrowLeftRight className="w-3.5 h-3.5" /> {ar ? 'تصحيح طريقة الدفع' : 'Correct payment method'}
                          </button>
                        </div>
                      )}
                    </Section>
                  )}

                  {det.buffet && (
                    <Section title={`${ar ? 'أوامر البوفيه' : 'Buffet orders'} (${det.buffet.orders_count})`} icon={<Receipt className="w-4 h-4 text-slate-400" />} defaultOpen={openFor('BUFFET_COLLECTION')}>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        {buffetSlice.map((o) => (
                          <div key={o.order_number} className="rounded-lg border border-slate-200 dark:border-slate-700 p-2 space-y-1">
                            <div className="flex items-center justify-between gap-2 font-bold">
                              <span className="font-mono">{o.order_number}</span>
                              <span className="text-amber-600">{fmtMoney(o.order_total, req.currency || cur)}</span>
                            </div>
                            <div className="text-slate-500">{o.guest_name}{o.room_number ? ` • ${ar ? 'غرفة' : 'Room'} ${o.room_number}` : ''}</div>
                            <div className="border-t border-slate-100 dark:border-slate-800 pt-1 space-y-0.5">
                              {o.items.map((it, i) => (
                                <div key={i} className="grid grid-cols-[1fr_auto_auto_auto] gap-2 text-[11px]">
                                  <span className="truncate">{it.name}</span>
                                  <span className="text-slate-500">×{it.qty}</span>
                                  <span className="text-slate-500">{fmtMoney(it.unit_price, req.currency || cur)}</span>
                                  <span className="font-bold">{fmtMoney(it.total, req.currency || cur)}</span>
                                </div>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                      <Pager page={buffetPage} pages={buffetPages} onPage={setBuffetPage} />
                      <div className="border-t border-slate-200 dark:border-slate-700 pt-1.5 mt-1">
                        <KV label={ar ? 'إجمالي الطلبات الظاهرة' : 'Shown orders total'} value={fmtMoney(buffetShownSum, req.currency || cur)} />
                        <KV label={ar ? 'إجمالي التحصيل الجماعي' : 'Collective collection total'} value={<span className="text-emerald-600 text-sm">{fmtMoney(det.buffet.orders_total, req.currency || cur)}</span>} bold />
                        <div className="text-[11px] text-slate-400">
                          {ar ? `مجموع كل الطلبات (${det.buffet.orders_count}): ` : `Sum of all orders (${det.buffet.orders_count}): `}{fmtMoney(buffetAllSum, req.currency || cur)}
                          {Math.abs(buffetAllSum - det.buffet.orders_total) > 0.009 && (
                            <span className="text-rose-600 font-bold"> • {ar ? 'تنبيه: مجموع الطلبات لا يساوي إجمالي التحصيل!' : 'Warning: order sum does not match the collection total!'}</span>
                          )}
                        </div>
                      </div>
                    </Section>
                  )}

                  {det.expense && (
                    <Section title={ar ? 'المصروف' : 'Expense'} icon={<Banknote className="w-4 h-4 text-slate-400" />} defaultOpen={openFor('EXPENSE')}>
                      <KV label={ar ? 'الفئة' : 'Category'} value={det.expense.category} bold />
                      {det.expense.payee && <KV label={ar ? 'المستفيد' : 'Payee'} value={det.expense.payee} />}
                      {det.expense.recorded_by && <KV label={ar ? 'سجّلها' : 'Recorded by'} value={det.expense.recorded_by} />}
                      {det.expense.receipt_url ? (
                        <div className="pt-1">
                          <button type="button" onClick={() => { setReceiptErr(''); void openStoredFile(det.expense!.receipt_url!).catch((e) => setReceiptErr(ar ? `تعذّر فتح الإيصال — ${errMessage(e)}` : `Could not open the receipt — ${errMessage(e)}`)); }} className="px-3 py-1.5 rounded-lg bg-sky-600 text-white font-bold inline-flex items-center gap-1">
                            <Receipt className="w-3.5 h-3.5" /> {ar ? 'عرض الإيصال' : 'View receipt'}
                          </button>
                          {receiptErr && <div className="mt-1.5 p-2 rounded-lg bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 font-semibold">{receiptErr}</div>}
                        </div>
                      ) : (
                        <div className="p-2 rounded-lg bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 font-semibold">
                          {ar ? 'بلا إيصال — ' : 'No receipt — '}{det.expense.no_receipt_reason || (ar ? 'لم يُذكر سبب.' : 'No reason given.')}
                        </div>
                      )}
                    </Section>
                  )}

                  {det.exchange && (
                    <Section title={ar ? 'الصرافة' : 'Exchange'} icon={<ArrowLeftRight className="w-4 h-4 text-slate-400" />} defaultOpen={openFor('EXCHANGE')}>
                      <KV label={ar ? 'الاتجاه' : 'Direction'} value={det.exchange.direction} bold />
                      <KV label={ar ? 'من' : 'From'} value={fmtMoney(det.exchange.from_amount, det.exchange.from_currency)} />
                      <KV label={ar ? 'إلى' : 'To'} value={fmtMoney(det.exchange.to_amount, det.exchange.to_currency)} bold />
                      <KV label={ar ? 'السعر' : 'Rate'} value={String(det.exchange.rate)} />
                      {det.exchange.rate_source && <KV label={ar ? 'مصدر السعر' : 'Rate source'} value={det.exchange.rate_source} />}
                      {det.exchange.rate_at && <KV label={ar ? 'وقت السعر' : 'Rate time'} value={fmtDateTime(det.exchange.rate_at)} />}
                      {det.exchange.voucher_number && <KV label={ar ? 'رقم السند' : 'Voucher'} value={det.exchange.voucher_number} />}
                    </Section>
                  )}

                  {det.advance && (
                    <Section title={ar ? 'السلفة' : 'Advance'} icon={<User className="w-4 h-4 text-slate-400" />} defaultOpen={openFor('ADVANCE')}>
                      <KV label={ar ? 'الموظف' : 'Employee'} value={det.advance.employee_name} bold />
                      <KV label={ar ? 'المبلغ' : 'Amount'} value={fmtMoney(det.advance.amount, req.currency || cur)} bold />
                      {det.advance.installments != null && <KV label={ar ? 'عدد الأقساط' : 'Installments'} value={String(det.advance.installments)} />}
                      {det.advance.remaining != null && <KV label={ar ? 'المتبقي' : 'Remaining'} value={fmtMoney(det.advance.remaining, req.currency || cur)} />}
                      {det.advance.voucher_number && <KV label={ar ? 'رقم السند' : 'Voucher'} value={det.advance.voucher_number} />}
                    </Section>
                  )}

                  {det.payroll && (
                    <Section title={`${ar ? 'المرتبات' : 'Payroll'}${det.payroll.run_number ? ` — ${det.payroll.run_number}` : ''}`} icon={<User className="w-4 h-4 text-slate-400" />} defaultOpen={openFor('PAYROLL_RUN')}>
                      {det.payroll.period && <KV label={ar ? 'الفترة' : 'Period'} value={det.payroll.period} />}
                      <div className="space-y-1 pt-1">
                        {payrollSlice.map((e, i) => (
                          <div key={i} className="rounded-lg border border-slate-200 dark:border-slate-700 p-2">
                            <div className="flex items-center justify-between font-bold">
                              <span>{e.name}</span>
                              <span className="text-emerald-600">{fmtMoney(e.net, req.currency || cur)}</span>
                            </div>
                            <div className="text-[11px] text-slate-500 mt-0.5">
                              {ar ? 'أساسي' : 'Base'} {fmtMoney(e.base, req.currency || cur)} + {ar ? 'بدلات' : 'Allow.'} {fmtMoney(e.allowances, req.currency || cur)} − {ar ? 'خصومات' : 'Deduct.'} {fmtMoney(e.deductions, req.currency || cur)} − {ar ? 'قسط سلفة' : 'Adv.'} {fmtMoney(e.advance_installment, req.currency || cur)} − {ar ? 'بوفيه' : 'Buffet'} {fmtMoney(e.buffet, req.currency || cur)}
                            </div>
                          </div>
                        ))}
                      </div>
                      <Pager page={payrollPage} pages={payrollPages} onPage={setPayrollPage} />
                      <div className="border-t border-slate-200 dark:border-slate-700 pt-1.5">
                        <KV label={ar ? 'إجمالي الصافي' : 'Total net'} value={<span className="text-emerald-600 text-sm">{fmtMoney(det.payroll.total_net, req.currency || cur)}</span>} bold />
                      </div>
                    </Section>
                  )}

                  {det.profitDistribution && (
                    <Section title={`${ar ? 'توزيع الأرباح' : 'Profit distribution'}${det.profitDistribution.distribution_number ? ` — ${det.profitDistribution.distribution_number}` : ''}`} icon={<Calculator className="w-4 h-4 text-slate-400" />} defaultOpen={openFor('PROFIT_DISTRIBUTION')}>
                      <KV label={ar ? 'الفترة' : 'Period'} value={`${det.profitDistribution.period_name} (${fmtDate(det.profitDistribution.period_start)} ← ${fmtDate(det.profitDistribution.period_end)})`} bold />
                      <KV label={ar ? 'ربح الفترة' : 'Period profit'} value={fmtMoney(det.profitDistribution.total_profit, req.currency || cur)} />
                      <KV label={ar ? 'إجمالي الموزَّع' : 'Total distributed'} value={<span className="text-emerald-600 text-sm">{fmtMoney(det.profitDistribution.total_distributed, req.currency || cur)}</span>} bold />
                      <div className="space-y-1 pt-1">
                        {det.profitDistribution.lines.map((l, i) => (
                          <div key={i} className="rounded-lg border border-slate-200 dark:border-slate-700 p-2">
                            <div className="flex items-center justify-between font-bold">
                              <span>{l.partner_name} <span className="text-[11px] font-mono text-slate-500">{l.share_percent}٪</span></span>
                              <span className="text-emerald-600">{fmtMoney(l.amount, req.currency || cur)}</span>
                            </div>
                            <div className="text-[11px] text-slate-500 mt-0.5">
                              {ar ? 'مسحوب' : 'Withdrawn'} {fmtMoney(l.withdrawn, req.currency || cur)} • {ar ? 'متبقٍّ' : 'Remaining'} {fmtMoney(l.remaining, req.currency || cur)}
                            </div>
                          </div>
                        ))}
                      </div>
                      <p className="text-[11px] text-slate-500 pt-1">{ar ? 'القيد عند الاعتماد: مدين 3102 أرباح محتجزة / دائن 2305 مستحقات شركاء — لا نقد يتحرك بالتوزيع.' : 'Journal on approval: Dr 3102 retained earnings / Cr 2305 partner payables — no cash moves on distribution.'}</p>
                    </Section>
                  )}

                  {det.partnerWithdrawal && (
                    <Section title={`${ar ? 'سحب أرباح شريك' : 'Partner withdrawal'}${det.partnerWithdrawal.withdrawal_number ? ` — ${det.partnerWithdrawal.withdrawal_number}` : ''}`} icon={<Banknote className="w-4 h-4 text-slate-400" />} defaultOpen={openFor('PARTNER_WITHDRAWAL')}>
                      <KV label={ar ? 'الشريك' : 'Partner'} value={det.partnerWithdrawal.partner_name} bold />
                      <KV label={ar ? 'المبلغ' : 'Amount'} value={<span className="text-rose-600 text-sm">{fmtMoney(det.partnerWithdrawal.amount, det.partnerWithdrawal.currency || req.currency || cur)}</span>} bold />
                      <KV label={ar ? 'الحاوية' : 'Container'} value={det.partnerWithdrawal.container_name} />
                      {det.partnerWithdrawal.notes && <KV label={ar ? 'ملاحظات' : 'Notes'} value={det.partnerWithdrawal.notes} />}
                      <p className="text-[11px] text-slate-500 pt-1">{ar ? 'القيد عند الاعتماد: مدين 2305 مستحقات شركاء / دائن حساب الحاوية — النقد يخرج من حصة الحاوية في الخزينة الرئيسية (CB-MAIN).' : 'Journal on approval: Dr 2305 partner payables / Cr container account — cash leaves the container’s CB-MAIN portion.'}</p>
                    </Section>
                  )}

                  {det.shift && (
                    <Section title={`${ar ? 'ظرف الوردية' : 'Shift envelope'}${det.shift.shift_name ? ` — ${det.shift.shift_name}` : ''}`} icon={<Wallet className="w-4 h-4 text-slate-400" />} defaultOpen={openFor('SHIFT_RECEIVE')}>
                      <div className="space-y-1">
                        {det.shift.lines.map((l, i) => (
                          <div key={i} className="grid grid-cols-4 gap-2 py-1 border-b border-slate-100 dark:border-slate-800 last:border-0">
                            <span className="font-bold">{methodLabel(l.method)}</span>
                            <span>{ar ? 'المتوقع' : 'Expected'}: {fmtMoney(l.expected, req.currency || cur)}</span>
                            <span>{ar ? 'المعدود' : 'Counted'}: {fmtMoney(l.counted, req.currency || cur)}</span>
                            <span className={`font-bold ${l.difference === 0 ? 'text-emerald-600' : l.difference < 0 ? 'text-rose-600' : 'text-amber-600'}`}>
                              {ar ? 'الفرق' : 'Diff'}: {fmtMoney(l.difference, req.currency || cur)}
                            </span>
                          </div>
                        ))}
                      </div>
                      <div className="border-t border-slate-200 dark:border-slate-700 pt-1.5">
                        <KV label={ar ? 'إجمالي المتوقع' : 'Total expected'} value={fmtMoney(det.shift.total_expected, req.currency || cur)} />
                        <KV label={ar ? 'إجمالي المعدود' : 'Total counted'} value={fmtMoney(det.shift.total_counted, req.currency || cur)} />
                        <KV label={ar ? 'إجمالي الفرق' : 'Total difference'} value={<span className={det.shift.total_difference === 0 ? 'text-emerald-600' : 'text-rose-600'}>{fmtMoney(det.shift.total_difference, req.currency || cur)}</span>} bold />
                      </div>
                    </Section>
                  )}

                  {det.discount && (
                    <Section title={ar ? 'الخصم' : 'Discount'} icon={<Receipt className="w-4 h-4 text-slate-400" />} defaultOpen={openFor('DISCOUNT')}>
                      {det.discount.booking_number && <KV label={ar ? 'رقم الحجز' : 'Booking'} value={det.discount.booking_number} />}
                      {det.discount.guest_name && <KV label={ar ? 'النزيل' : 'Guest'} value={det.discount.guest_name} />}
                      {det.discount.original != null && <KV label={ar ? 'الأصل' : 'Original'} value={fmtMoney(det.discount.original, req.currency || cur)} />}
                      {det.discount.discount != null && <KV label={ar ? 'الخصم' : 'Discount'} value={fmtMoney(det.discount.discount, req.currency || cur)} />}
                      {det.discount.final != null && <KV label={ar ? 'بعد الخصم' : 'Final'} value={fmtMoney(det.discount.final, req.currency || cur)} bold />}
                    </Section>
                  )}

                  {det.refund && (
                    <Section title={ar ? 'رد المبلغ' : 'Refund'} icon={<RotateCcw className="w-4 h-4 text-slate-400" />} defaultOpen={openFor('REFUND')}>
                      {det.refund.booking_number && <KV label={ar ? 'رقم الحجز' : 'Booking'} value={det.refund.booking_number} />}
                      {det.refund.guest_name && <KV label={ar ? 'النزيل' : 'Guest'} value={det.refund.guest_name} />}
                      {det.refund.amount != null && <KV label={ar ? 'المبلغ' : 'Amount'} value={fmtMoney(det.refund.amount, req.currency || cur)} bold />}
                      {det.refund.reason && <KV label={ar ? 'السبب' : 'Reason'} value={det.refund.reason} />}
                    </Section>
                  )}

                  {det.cancelFee && (
                    <Section title={ar ? 'رسوم الإلغاء' : 'Cancellation fee'} icon={<XCircle className="w-4 h-4 text-slate-400" />} defaultOpen={openFor('CANCEL_FEE')}>
                      {det.cancelFee.booking_number && <KV label={ar ? 'رقم الحجز' : 'Booking'} value={det.cancelFee.booking_number} />}
                      {det.cancelFee.guest_name && <KV label={ar ? 'النزيل' : 'Guest'} value={det.cancelFee.guest_name} />}
                      {det.cancelFee.fee != null && <KV label={ar ? 'الرسوم' : 'Fee'} value={fmtMoney(det.cancelFee.fee, req.currency || cur)} bold />}
                    </Section>
                  )}

                  {/* RATE_OVERRIDE (§5.4): who asked, who decided (names +
                      times — the right column + decision trail), old ← new,
                      the difference, nights, half-day effect, reason. The
                      section also renders from the request header alone
                      when the server sends no rateChange block yet. */}
                  {(det.rateChange || row.operation_type === 'RATE_OVERRIDE') && (
                    <Section title={ar ? 'تجاوز سعر الغرفة' : 'Room rate override'} icon={<BedDouble className="w-4 h-4 text-slate-400" />} defaultOpen={openFor('RATE_OVERRIDE') || row.operation_type === 'RATE_OVERRIDE'}>
                      {(() => {
                        const rc = det.rateChange;
                        const rCur = rc?.currency || req.currency || cur;
                        const base = rc?.base_nightly_rate;
                        const oldR = rc?.old_nightly_rate;
                        const reqR = rc?.requested_nightly_rate;
                        const diff = rc?.nightly_diff ?? (oldR != null && reqR != null ? Math.round((reqR - oldR) * 100) / 100 : undefined);
                        const pct = base != null && base > 0 && diff != null ? Math.round((diff / base) * 1000) / 10 : undefined;
                        return (
                          <>
                            {rc?.booking_number && <KV label={ar ? 'رقم الحجز' : 'Booking'} value={rc.booking_number} />}
                            {rc?.guest_name && <KV label={ar ? 'النزيل' : 'Guest'} value={rc.guest_name} />}
                            {rc?.room_number && <KV label={ar ? 'الغرفة' : 'Room'} value={`#${rc.room_number}`} />}
                            {rc?.nights != null && <KV label={ar ? 'عدد الليالي' : 'Nights'} value={String(rc.nights)} />}
                            {base != null && <KV label={ar ? 'السعر الأساسي' : 'Standard rate'} value={`${fmtMoney(base, rCur)}${ar ? ' /ليلة' : ' /night'}`} />}
                            {oldR != null && <KV label={ar ? 'السعر الحالي' : 'Current rate'} value={`${fmtMoney(oldR, rCur)}${ar ? ' /ليلة' : ' /night'}`} />}
                            {reqR != null && (
                              <KV
                                label={ar ? 'السعر المطلوب' : 'Requested rate'}
                                value={<span className="text-amber-600">{fmtMoney(reqR, rCur)}{ar ? ' /ليلة' : ' /night'}</span>}
                                bold
                              />
                            )}
                            {oldR != null && reqR != null && (
                              <div className="py-0.5 text-center font-extrabold text-sm">
                                {fmtMoney(oldR, rCur)} ← {fmtMoney(reqR, rCur)}
                              </div>
                            )}
                            {diff != null && (
                              <KV
                                label={ar ? 'الفرق /ليلة' : 'Difference /night'}
                                value={<span className={diff < 0 ? 'text-amber-600' : 'text-emerald-600'}>{diff > 0 ? '+' : ''}{fmtMoney(diff, rCur)}{pct != null ? ` (${pct}%)` : ''}</span>}
                                bold
                              />
                            )}
                            {rc?.total_diff != null && <KV label={ar ? 'الأثر الكلي على الحجز' : 'Total effect on booking'} value={fmtMoney(rc.total_diff, rCur)} bold />}
                            {rc?.half_day_effect != null && rc.half_day_effect !== 0 && <KV label={ar ? 'أثر نصف اليوم' : 'Half-day effect'} value={fmtMoney(rc.half_day_effect, rCur)} />}
                            {(rc?.reason || req.reason) && <KV label={ar ? 'سبب الطلب' : 'Request reason'} value={rc?.reason || req.reason} />}
                            {!rc && (
                              <div className="text-slate-500">
                                {ar
                                  ? 'تفاصيل السعر الكاملة (الأساسي/الحالي/المطلوب) غير متوفرة من الخادم بعد — المبلغ أعلاه هو الأثر المالي الكلي للخفض.'
                                  : 'Full rate details (standard/current/requested) are not available from the server yet — the amount above is the total financial effect of the reduction.'}
                              </div>
                            )}
                            <div className="text-[11px] text-slate-400 pt-0.5">
                              {ar
                                ? 'السعر الحالي يبقى ساريًا حتى الاعتماد؛ الرفض يبقيه كما هو. تغيير السعر المعتمَد لا يُعكس من هنا — يُصحَّح بتغيير سعر جديد يمرّ بنفس البوابة.'
                                : 'The current rate stays in force until approval; rejection leaves it unchanged. An approved rate change is not reversed here — it is corrected by a new rate change through the same gate.'}
                            </div>
                          </>
                        );
                      })()}
                    </Section>
                  )}

                  {det.journal && det.journal.lines.length > 0 && (
                    <Section title={ar ? 'سطور القيد اليدوي' : 'Journal lines'} icon={<Receipt className="w-4 h-4 text-slate-400" />} defaultOpen={openFor('MANUAL_JOURNAL')}>
                      <div className="space-y-1">
                        {det.journal.lines.map((l, i) => (
                          <div key={i} className="grid grid-cols-[1fr_auto_auto] gap-2 py-1 border-b border-slate-100 dark:border-slate-800 last:border-0">
                            <span>{l.account_code} — {l.account_name}</span>
                            <span className="text-slate-500">{ar ? 'مدين' : 'Debit'}: {fmtMoney(l.debit, req.currency || cur)}</span>
                            <span className="text-slate-500">{ar ? 'دائن' : 'Credit'}: {fmtMoney(l.credit, req.currency || cur)}</span>
                          </div>
                        ))}
                      </div>
                      <div className="border-t border-slate-200 dark:border-slate-700 pt-1.5">
                        <KV label={ar ? 'إجمالي المدين' : 'Total debit'} value={fmtMoney(det.journal.lines.reduce((s, l) => s + (Number(l.debit) || 0), 0), req.currency || cur)} />
                        <KV label={ar ? 'إجمالي الدائن' : 'Total credit'} value={fmtMoney(det.journal.lines.reduce((s, l) => s + (Number(l.credit) || 0), 0), req.currency || cur)} />
                      </div>
                    </Section>
                  )}
                </div>

                {/* ======== Right: who/when + decision ======== */}
                <div className="space-y-2.5 min-w-0">
                  <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 space-y-1">
                    <div className="flex flex-wrap gap-x-3 gap-y-1">
                      <span className="flex items-center gap-1"><User className="w-3.5 h-3.5 text-slate-400" /><strong>{ar ? 'سجّلها:' : 'Recorded by:'}</strong> {req.requested_by_name}</span>
                      <span className="flex items-center gap-1"><Clock className="w-3.5 h-3.5 text-slate-400" />{fmtDateTime(req.requested_at)}</span>
                    </div>
                    {req.final_decision_by_name && (
                      <div className="flex items-center gap-1"><CheckCircle2 className="w-3.5 h-3.5 text-emerald-500" /><strong>{ar ? 'قررها:' : 'Decided by:'}</strong> {req.final_decision_by_name}{req.final_decision_at ? ` • ${fmtDateTime(req.final_decision_at)}` : ''}</div>
                    )}
                    {currentMethod && (
                      <div>{ar ? 'طريقة الدفع:' : 'Method:'} <strong>{methodLabel(currentMethod)}</strong>{det.payment?.container_name ? ` • ${det.payment.container_name}` : ''}{req.cash_box_name ? ` • ${req.cash_box_name}` : ''}</div>
                    )}
                    {req.status === 'REJECTED' && req.rejection_reason && (
                      <div className="text-rose-700 dark:text-rose-300 font-semibold">{ar ? 'سبب الرفض:' : 'Rejection reason:'} {req.rejection_reason}</div>
                    )}
                  </div>

                  {(req.journal_entry_id != null || det.payment?.number || det.buffet?.collection_number) && (
                    <div className="flex flex-wrap gap-1.5 items-center">
                      <span className="font-extrabold text-slate-500">{ar ? 'الربط المحاسبي:' : 'Accounting linkage:'}</span>
                      {req.journal_entry_id != null && <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 font-bold">{ar ? 'القيد' : 'Journal'} #{req.journal_entry_id}</span>}
                      {det.payment?.number && <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 font-bold">{ar ? 'الدفعة' : 'Payment'} {det.payment.number}</span>}
                      {det.buffet?.collection_number && <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 font-bold">{ar ? 'التحصيل' : 'Collection'} {det.buffet.collection_number}</span>}
                    </div>
                  )}

                  {req.last_correction && (
                    <div className="p-2.5 rounded-lg bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-900 text-sky-800 dark:text-sky-200 font-semibold">
                      {ar ? 'آخر تصحيح: ' : 'Last correction: '}
                      {methodLabel(req.last_correction.from_method)} ← {methodLabel(req.last_correction.to_method)}
                      {' • '}{req.last_correction.corrected_by_name} • {fmtDateTime(req.last_correction.corrected_at)}
                      {req.last_correction.reason ? ` • ${req.last_correction.reason}` : ''}
                    </div>
                  )}

                  {/* Decision section (pending + canDecide) */}
                  {isPending && (
                    <div className="rounded-xl border border-amber-200 dark:border-amber-900 bg-amber-50/60 dark:bg-amber-950/20 p-3 space-y-2.5">
                      <div className="font-extrabold text-sm flex items-center gap-1.5">
                        <CheckCircle2 className="w-4 h-4 text-amber-600" /> {ar ? 'القرار' : 'Decision'}
                      </div>
                      {isOwn ? (
                        <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-rose-700 dark:text-rose-300 font-semibold flex items-start gap-2">
                          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                          {ar
                            ? 'فصل المهام: هذا طلبك الشخصي، ولا يمكنك اعتماده أو رفضه بنفسك. يجب أن يقرره موظف آخر مخوّل، وسيتحقق الخادم من ذلك أيضاً.'
                            : 'Separation of duties: this is your own request — you cannot approve or reject it yourself. Another authorized user must decide it; the server enforces this too.'}
                        </div>
                      ) : !canDecide ? (
                        <div className="text-slate-500 font-semibold">{ar ? 'ليس لديك صلاحية البت في الطلبات' : 'You do not have permission to decide requests'}</div>
                      ) : (
                        <>
                          {isSystemAdminOwn && (
                            <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 text-amber-700 dark:text-amber-300 font-semibold flex items-start gap-2">
                              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                              {ar
                                ? 'اعتماد ذاتي كمدير نظام — مسموح لك بقرار المالك، وسيُسجَّل في سجل التدقيق بعلامة مميزة (SELF_APPROVAL_BY_SYSTEM_ADMIN).'
                                : 'Self-decision as System Admin — allowed by owner decision, and flagged in the audit log (SELF_APPROVAL_BY_SYSTEM_ADMIN).'}
                            </div>
                          )}
                          <div className="flex gap-2">
                            <button
                              type="button"
                              onClick={() => setDecision('APPROVED')}
                              className={`flex-1 px-3 py-2 rounded-lg font-bold flex items-center justify-center gap-1 ${decision === 'APPROVED' ? 'bg-emerald-600 text-white' : 'border border-slate-300 dark:border-slate-700'}`}
                            >
                              <CheckCircle2 className="w-4 h-4" /> {ar ? 'اعتماد' : 'Approve'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setDecision('REJECTED')}
                              className={`flex-1 px-3 py-2 rounded-lg font-bold flex items-center justify-center gap-1 ${decision === 'REJECTED' ? 'bg-rose-600 text-white' : 'border border-slate-300 dark:border-slate-700'}`}
                            >
                              <XCircle className="w-4 h-4" /> {ar ? 'رفض' : 'Reject'}
                            </button>
                          </div>
                          <label className="font-bold block">
                            {decision === 'REJECTED'
                              ? ar ? 'سبب الرفض (إلزامي) *' : 'Rejection reason (required) *'
                              : ar ? 'ملاحظة (اختياري)' : 'Note (optional)'}
                          </label>
                          <textarea
                            value={reason}
                            onChange={(e) => setReason(e.target.value)}
                            rows={2}
                            placeholder={decision === 'REJECTED'
                              ? (ar ? 'اكتب سبب الرفض بوضوح — سيظهر للموظف في السجل...' : 'Write a clear rejection reason — it will appear in the history...')
                              : (ar ? 'ملاحظة تظهر في سجل القرارات...' : 'A note for the decision history...')}
                            className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800"
                          />
                          {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 font-semibold">{err}</div>}
                          <div className="flex gap-2 justify-end">
                            <button type="button" onClick={onClose} className="px-4 py-2 rounded-lg border font-bold">
                              {ar ? 'إلغاء' : 'Cancel'}
                            </button>
                            <button
                              type="button"
                              onClick={submitDecision}
                              disabled={busy}
                              className={`px-4 py-2 rounded-lg text-white font-bold disabled:opacity-50 ${decision === 'APPROVED' ? 'bg-emerald-600 hover:bg-emerald-500' : 'bg-rose-600 hover:bg-rose-500'}`}
                            >
                              {busy
                                ? (ar ? 'جارٍ التنفيذ...' : 'Processing...')
                                : decision === 'APPROVED'
                                  ? (ar ? 'تأكيد الاعتماد والتنفيذ' : 'Confirm approval & execution')
                                  : (ar ? 'تأكيد الرفض' : 'Confirm rejection')}
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  )}

                  {/* Read-only note for decided requests + reverse action */}
                  {!isPending && (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-slate-500 font-semibold">{ar ? 'هذا الطلب محسوم — العرض للقراءة فقط.' : 'This request is decided — read-only view.'}</span>
                      {canReverse && policy.showVoid && (
                        <button type="button" onClick={() => { setReverseErr(''); setReverseOpen(true); }} className="px-3 py-1.5 rounded-lg border border-violet-300 dark:border-violet-800 text-violet-700 dark:text-violet-300 font-bold flex items-center gap-1">
                          <RotateCcw className="w-3.5 h-3.5" /> {ar ? 'عكس المعاملة' : 'Reverse transaction'}
                        </button>
                      )}
                      {isManager && isApproved && kind === 'SHIFT_RECEIVE' && (
                        <span className="text-[11px] text-slate-400">{ar ? 'استلام الوردية الجماعي لا يُعكس هنا — يُصحَّح عبر تدفقات الورديات.' : 'Shift receive is corrected via the shift flows, not reversed here.'}</span>
                      )}
                    </div>
                  )}

                  {/* Decision trail (decided requests) */}
                  {req.decisions && req.decisions.length > 0 && (
                    <Section title={`${ar ? 'سجل مستويات الاعتماد' : 'Approval trail'} (${req.decisions.length})`} defaultOpen={false}>
                      <div className="space-y-1.5 border-s-2 border-slate-200 dark:border-slate-700 ps-3">
                        {req.decisions.map((d, i) => (
                          <div key={i} className="flex flex-wrap gap-2 items-center text-[11px]">
                            <span className="font-bold">{ar ? `المستوى ${d.level}` : `Level ${d.level}`}</span>
                            <span className={`px-2 py-0.5 rounded-full font-bold ${d.decision === 'APPROVED' ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700'}`}>
                              {d.decision === 'APPROVED' ? (ar ? 'اعتماد' : 'Approved') : (ar ? 'رفض' : 'Rejected')}
                            </span>
                            <span>{d.decider_name}</span>
                            <span className="text-slate-400">{fmtDateTime(d.decided_at)}</span>
                            {d.reason && <span className="text-slate-500">— {d.reason}</span>}
                          </div>
                        ))}
                      </div>
                    </Section>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* ======== §7.1 Correct-method sub-modal ======== */}
        {correctOpen && (
          <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" onClick={() => !correctBusy && setCorrectOpen(false)}>
            <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-md p-5 space-y-4" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-extrabold flex items-center gap-2">
                  <CreditCard className="w-5 h-5 text-sky-600" /> {ar ? 'تصحيح طريقة الدفع' : 'Correct payment method'}
                </h3>
                <button onClick={() => !correctBusy && setCorrectOpen(false)} className="text-slate-400 font-bold text-lg leading-none">✕</button>
              </div>
              <div className="text-xs text-slate-500">
                {ar ? 'الطريقة الحالية:' : 'Current method:'} <strong className="text-slate-800 dark:text-slate-100">{methodLabel(currentMethod)}</strong>
                {' • '}{ar ? 'المبلغ:' : 'Amount:'} <strong>{fmtMoney(req?.amount ?? row.amount, req?.currency || cur)}</strong>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {METHOD_OPTIONS.map((m) => (
                  <button
                    key={m.code}
                    type="button"
                    disabled={correctBusy}
                    onClick={() => setCorrectMethod(m.code)}
                    className={`px-3 py-2.5 rounded-xl font-extrabold text-sm flex items-center justify-between ${m.code === currentMethod ? 'bg-slate-100 dark:bg-slate-800 text-slate-400 line-through' : correctMethod === m.code ? `${m.btn} ring-2 ring-offset-2 ring-slate-900 dark:ring-white` : m.btn} disabled:opacity-60`}
                  >
                    {m.ar}
                    {correctMethod === m.code && <Check className="w-4 h-4" />}
                  </button>
                ))}
              </div>
              <div>
                <label className="text-xs font-bold block mb-1">{ar ? 'سبب التصحيح (اختياري)' : 'Correction reason (optional)'}</label>
                <input
                  value={correctReason}
                  onChange={(e) => setCorrectReason(e.target.value)}
                  placeholder={ar ? 'مثال: سُجّلت نقدي وهي إنستا باي...' : 'e.g. recorded as cash but it was InstaPay...'}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs"
                />
              </div>
              {correctErr && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{correctErr}</div>}
              <div className="flex gap-2 justify-end">
                <button type="button" onClick={() => !correctBusy && setCorrectOpen(false)} className="px-4 py-2 rounded-lg border text-xs font-bold">
                  {ar ? 'إلغاء' : 'Cancel'}
                </button>
                <button
                  type="button"
                  onClick={submitCorrectMethod}
                  disabled={correctBusy || !correctMethod || correctMethod === currentMethod}
                  className="px-4 py-2 rounded-lg bg-sky-600 text-white text-xs font-bold disabled:opacity-50"
                >
                  {correctBusy ? (ar ? 'جارٍ التصحيح...' : 'Correcting...') : (ar ? 'تأكيد التصحيح' : 'Confirm correction')}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ======== §7.2 Reverse sub-modal ======== */}
        {reverseOpen && (
          <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" onClick={() => !reverseBusy && setReverseOpen(false)}>
            <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-md p-5 space-y-4" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-extrabold flex items-center gap-2">
                  <RotateCcw className="w-5 h-5 text-violet-600" /> {ar ? 'عكس المعاملة' : 'Reverse transaction'}
                </h3>
                <button onClick={() => !reverseBusy && setReverseOpen(false)} className="text-slate-400 font-bold text-lg leading-none">✕</button>
              </div>
              <div className="p-3 rounded-xl bg-violet-50 dark:bg-violet-950/40 border border-violet-200 dark:border-violet-900 text-violet-800 dark:text-violet-200 text-xs font-semibold space-y-1">
                <div className="font-extrabold flex items-center gap-1.5"><AlertTriangle className="w-4 h-4" /> {ar ? 'سيحدث ما يلي — ولا يمكن التراجع عنه:' : 'This will happen — and cannot be undone:'}</div>
                <div>• {ar ? 'يُنشأ قيد عكسي متوازن يعكس قيد التنفيذ الأصلي.' : 'A balanced reversal journal is created, mirroring the original execution journal.'}</div>
                <div>• {ar ? 'يرجع المستحق على الحجز بقيمة الدفعة، وترجع أرصدة الحاويات كما كانت.' : 'The booking due returns by the payment amount, and container balances return as they were.'}</div>
                <div>• {ar ? 'لا يُحذف أي سجل — تبقى المعاملة الأصلية ظاهرة بحالة «معكوسة».' : 'Nothing is deleted — the original transaction stays visible as REVERSED.'}</div>
              </div>
              <div className="text-xs text-slate-500">
                {ar ? 'الطلب:' : 'Request:'} <strong className="font-mono">{row.request_number}</strong>
                {' • '}{ar ? 'المبلغ:' : 'Amount:'} <strong>{fmtMoney(req?.amount ?? row.amount, req?.currency || cur)}</strong>
              </div>
              <div>
                <label className="text-xs font-bold block mb-1">{ar ? 'سبب العكس (إلزامي — 10 أحرف على الأقل) *' : 'Reversal reason (required — at least 10 characters) *'}</label>
                <textarea
                  value={reverseReason}
                  onChange={(e) => setReverseReason(e.target.value)}
                  rows={3}
                  placeholder={ar ? 'مثال: تم الاستلام بالخطأ — الدفعة لم تصل فعلياً...' : 'e.g. received by mistake — the payment never actually arrived...'}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs"
                />
                <div className="text-[11px] text-slate-400 mt-1">{reverseReason.trim().length}/10 {ar ? 'أحرف على الأقل' : 'characters minimum'}</div>
              </div>
              {reverseErr && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{reverseErr}</div>}
              <div className="flex gap-2 justify-end">
                <button type="button" onClick={() => !reverseBusy && setReverseOpen(false)} className="px-4 py-2 rounded-lg border text-xs font-bold">
                  {ar ? 'إلغاء' : 'Cancel'}
                </button>
                <button
                  type="button"
                  onClick={submitReverse}
                  disabled={reverseBusy || reverseReason.trim().length < 10}
                  className="px-4 py-2 rounded-lg bg-violet-600 text-white text-xs font-bold disabled:opacity-50"
                >
                  {reverseBusy ? (ar ? 'جارٍ العكس...' : 'Reversing...') : (ar ? 'تأكيد العكس' : 'Confirm reversal')}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
