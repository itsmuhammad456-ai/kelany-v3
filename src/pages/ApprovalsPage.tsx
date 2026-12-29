import React, { useEffect, useMemo, useState } from 'react';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import {
  CheckCircle2, XCircle, ShieldCheck, CreditCard, Search, Clock, User,
  CalendarDays, Wallet, Percent, RotateCcw, Ban, Tag, Layers, History,
  Inbox, AlertTriangle, CheckCheck, RefreshCw, Users, SlidersHorizontal
} from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';
import { ApprovalDetailModal } from '../components/ApprovalDetailModal';
import { policyFromSettings, SENSITIVE_BUTTONS_OFF, type SensitiveButtonPolicy } from '../lib/sensitiveButtons';
import { EmployeePickerModal } from '../components/EmployeePickerModal';
import type { Requester } from '../components/EmployeePickerModal';
import { errMessage } from '../lib/errors';
import { cairoToday as cairoTodayStr } from '../lib/dates';

/* ------------------------------------------------------------------ */
/* Types — same payload the server already returns (GET /api/approvals) */
/* ------------------------------------------------------------------ */
interface DecisionRow {
  id: number;
  level: number;
  decision: 'APPROVED' | 'REJECTED';
  reason: string;
  decided_by: number;
  decider_name: string;
  decided_at: string;
}

interface ApprovalRow {
  id: number;
  request_number: string;
  operation_type: string;
  booking_number?: string;
  guest_name_ar?: string;
  guest_name_en?: string;
  cash_box_name_ar?: string;
  payment_method: string;
  method_display?: string;
  amount: number;
  currency?: string;
  reason: string;
  status: string;
  source?: string;
  current_level: number;
  required_levels: number;
  requested_by: number;
  requester_name: string;
  requester_username?: string;
  decider_name?: string;
  rejection_reason?: string;
  requested_at: string;
  final_decision_at?: string;
  decisions?: DecisionRow[];
}

interface PaymentRow {
  id: number;
  payment_number: string;
  payment_method: string;
  amount: number;
  status: string;
  gateway_status: string;
  booking_number?: string;
  guest_name_ar?: string;
  cash_box_name_ar?: string;
  recorded_by_name: string;
}

/* ------------------------------------------------------------------ */
/* Queues by operation type — presentation only, rules untouched       */
/* ------------------------------------------------------------------ */
type QueueKey = 'all' | 'payments' | 'discounts' | 'refunds' | 'cancellations' | 'rate' | 'other';

const QUEUE_OF: Record<string, Exclude<QueueKey, 'all'>> = {
  PAYMENT_RECEIPT: 'payments',
  EXPENSE_PAYMENT: 'payments',
  CURRENCY_EXCHANGE: 'payments',
  GUEST_CREDIT_REFUND: 'refunds',
  GUEST_CREDIT_SPEND: 'payments',
  EXCEPTIONAL_DISCOUNT: 'discounts',
  REFUND: 'refunds',
  BOOKING_CANCEL_FEE: 'cancellations',
  INVOICE_VOID: 'cancellations',
  RATE_OVERRIDE: 'rate',
  CASH_ADJUSTMENT: 'other',
  INVENTORY_ADJUSTMENT: 'other',
  MANUAL_JOURNAL: 'other'
};

const QUEUE_META: { key: QueueKey; icon: React.ReactNode; ar: string; en: string }[] = [
  { key: 'all', icon: <Layers className="w-3.5 h-3.5" />, ar: 'الكل', en: 'All' },
  { key: 'payments', icon: <Wallet className="w-3.5 h-3.5" />, ar: 'مدفوعات', en: 'Payments' },
  { key: 'discounts', icon: <Percent className="w-3.5 h-3.5" />, ar: 'خصومات', en: 'Discounts' },
  { key: 'refunds', icon: <RotateCcw className="w-3.5 h-3.5" />, ar: 'مبالغ مستردة', en: 'Refunds' },
  { key: 'cancellations', icon: <Ban className="w-3.5 h-3.5" />, ar: 'إلغاءات', en: 'Cancellations' },
  { key: 'rate', icon: <Tag className="w-3.5 h-3.5" />, ar: 'تجاوز أسعار', en: 'Rate overrides' },
  { key: 'other', icon: <Inbox className="w-3.5 h-3.5" />, ar: 'أخرى', en: 'Other' }
];

const TYPE_LABEL: Record<string, { ar: string; en: string }> = {
  PAYMENT_RECEIPT: { ar: 'سند قبض', en: 'Payment receipt' },
  EXPENSE_PAYMENT: { ar: 'سند صرف', en: 'Expense payment' },
  CURRENCY_EXCHANGE: { ar: 'تحويل عملة (صرافة)', en: 'Currency exchange' },
  GUEST_CREDIT_SPEND: { ar: 'صرف من رصيد ضيف', en: 'Guest credit spend' },
  GUEST_CREDIT_REFUND: { ar: 'استرداد رصيد ضيف', en: 'Guest credit refund' },
  REFUND: { ar: 'رد مبلغ للنزيل', en: 'Guest refund' },
  EXCEPTIONAL_DISCOUNT: { ar: 'خصم استثنائي', en: 'Exceptional discount' },
  INVOICE_VOID: { ar: 'إلغاء فاتورة', en: 'Invoice void' },
  RATE_OVERRIDE: { ar: 'تجاوز سعر الغرفة', en: 'Room rate override' },
  CASH_ADJUSTMENT: { ar: 'تسوية خزنة', en: 'Cash box adjustment' },
  INVENTORY_ADJUSTMENT: { ar: 'تسوية مخزون', en: 'Inventory adjustment' },
  BOOKING_CANCEL_FEE: { ar: 'رسوم إلغاء حجز', en: 'Booking cancellation fee' },
  MANUAL_JOURNAL: { ar: 'قيد يومية يدوي', en: 'Manual journal' }
};

const METHOD_LABEL: Record<string, string> = {
  CASH: 'نقدي', CARD: 'بطاقة', BANK_TRANSFER: 'تحويل بنكي', CHEQUE: 'شيك', CORPORATE_AR: 'حساب شركة',
  WALLET: 'محفظة إلكترونية', INSTAPAY: 'إنستا باي', VODAFONE: 'فودافون كاش', FAWRY: 'فوري', BANK: 'بنكي'
};

/* Payment methods the system actually stores (payments CHECK, mig. 003 + 018),
   plus the wallet provider display keys (§8): INSTAPAY / VODAFONE / FAWRY map
   to stored WALLET + the matching container type. The generic "محفظة" option
   matches all wallet rows; the three provider options narrow to one. */
const METHOD_FILTER_OPTIONS: { code: string; ar: string }[] = [
  { code: 'CASH', ar: 'نقدي' },
  { code: 'CARD', ar: 'بطاقة' },
  { code: 'BANK_TRANSFER', ar: 'تحويل بنكي' },
  { code: 'WALLET', ar: 'محفظة إلكترونية' },
  { code: 'INSTAPAY', ar: 'إنستا باي' },
  { code: 'VODAFONE', ar: 'فودافون كاش' },
  { code: 'FAWRY', ar: 'فوري' },
  { code: 'CHEQUE', ar: 'شيك' },
  { code: 'CORPORATE_AR', ar: 'حساب شركة' }
];

const SOURCE_FILTER_OPTIONS: { code: string; ar: string }[] = [
  { code: 'bookings', ar: 'حجوزات' },
  { code: 'buffet', ar: 'بوفيه' },
  { code: 'laundry', ar: 'لاندري' },
  { code: 'tours', ar: 'رحلات' },
  { code: 'manual', ar: 'يدوي' },
  { code: 'transfer', ar: 'تحويل' }
];

function typeLabel(op: string, lang: Lang): string {
  const l = TYPE_LABEL[op];
  return l ? (lang === 'ar' ? l.ar : l.en) : op;
}

function queueOf(a: ApprovalRow): Exclude<QueueKey, 'all'> {
  return QUEUE_OF[a.operation_type] || 'other';
}

/** requested_at comes from SQLite as "YYYY-MM-DD HH:MM:SS" (UTC). */
function parseTs(s?: string): number {
  if (!s) return 0;
  const t = Date.parse(s.replace(' ', 'T') + 'Z');
  return Number.isNaN(t) ? Date.parse(s) : t;
}

function ageLabel(requestedAt: string, lang: Lang): { text: string; urgent: boolean; stale: boolean } {
  const mins = Math.max(0, Math.floor((Date.now() - parseTs(requestedAt)) / 60000));
  let text: string;
  if (mins < 60) text = lang === 'ar' ? `منذ ${mins} دقيقة` : `${mins}m ago`;
  else if (mins < 1440) {
    const h = Math.floor(mins / 60);
    text = lang === 'ar' ? `منذ ${h} ساعة` : `${h}h ago`;
  } else {
    const d = Math.floor(mins / 1440);
    text = lang === 'ar' ? `منذ ${d} يوم` : `${d}d ago`;
  }
  return { text, urgent: mins >= 1440, stale: mins >= 60 };
}

function fmtDateTime(s?: string): string {
  if (!s) return '—';
  const d = new Date(parseTs(s));
  return Number.isNaN(d.getTime()) ? s : d.toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/* ------------------------------------------------------------------ */
/* Period presets — computed in Africa/Cairo, sent as from/to (ISO     */
/* date) to GET /api/approvals. The server holds no preset logic.      */
/* ------------------------------------------------------------------ */
function cairoToday(): { y: number; m: number; d: number } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value || 0);
  return { y: get('year'), m: get('month'), d: get('day') };
}

function fmtYMD(y: number, m: number, d: number): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${y}-${p(m)}-${p(d)}`;
}

function addDaysYMD(ymd: string, n: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return fmtYMD(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

function lastDayOfMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

type PeriodKey = 'all' | 'today' | 'yesterday' | 'week' | 'last7' | 'last30' | 'month' | 'specificMonth' | 'custom';

const PERIOD_OPTIONS: { key: PeriodKey; ar: string }[] = [
  { key: 'all', ar: 'كل الفترات' },
  { key: 'today', ar: 'اليوم' },
  { key: 'yesterday', ar: 'أمس' },
  { key: 'week', ar: 'هذا الأسبوع' },
  { key: 'last7', ar: 'آخر 7 أيام' },
  { key: 'last30', ar: 'آخر 30 يوم' },
  { key: 'month', ar: 'هذا الشهر' },
  { key: 'specificMonth', ar: 'شهر معين' },
  { key: 'custom', ar: 'نطاق مخصص' }
];

function periodRange(period: PeriodKey, month: string, from: string, to: string): { from?: string; to?: string } {
  const t = cairoToday();
  const today = fmtYMD(t.y, t.m, t.d);
  switch (period) {
    case 'today':
      return { from: today, to: today };
    case 'yesterday': {
      const y = addDaysYMD(today, -1);
      return { from: y, to: y };
    }
    case 'week': {
      // Week starts Saturday.
      const dow = new Date(Date.UTC(t.y, t.m - 1, t.d)).getUTCDay();
      return { from: addDaysYMD(today, -((dow + 1) % 7)), to: today };
    }
    case 'last7':
      return { from: addDaysYMD(today, -6), to: today };
    case 'last30':
      return { from: addDaysYMD(today, -29), to: today };
    case 'month':
      return { from: fmtYMD(t.y, t.m, 1), to: fmtYMD(t.y, t.m, lastDayOfMonth(t.y, t.m)) };
    case 'specificMonth': {
      if (!month) return {};
      const [yy, mm] = month.split('-').map(Number);
      if (!yy || !mm) return {};
      return { from: fmtYMD(yy, mm, 1), to: fmtYMD(yy, mm, lastDayOfMonth(yy, mm)) };
    }
    case 'custom':
      return from && to ? { from, to } : {};
    default:
      return {};
  }
}

type View = 'pending' | 'history' | 'gateway';

export const ApprovalsPage: React.FC<{
  lang: Lang;
  user: UserSession;
  property: HotelProperty | null;
  refreshSignal: number;
}> = ({ lang, user, property, refreshSignal }) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const sodOn = (property?.enable_separation_of_duties ?? 1) === 1;

  const [view, setView] = useState<View>('pending');
  const [queue, setQueue] = useState<QueueKey>('all');
  const [approvals, setApprovals] = useState<ApprovalRow[]>([]);
  const [payments, setPayments] = useState<PaymentRow[]>([]);
  const [loading, setLoading] = useState(true);

  // pending filters
  const [search, setSearch] = useState('');
  const [sortOldest, setSortOldest] = useState(true);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [batchBusy, setBatchBusy] = useState(false);

  // history filters
  const [histStatus, setHistStatus] = useState<'ALL' | 'APPROVED' | 'REJECTED' | 'REVERSED'>('ALL');
  const [histType, setHistType] = useState<string>('ALL');
  const [histDate, setHistDate] = useState('');
  const [histSearch, setHistSearch] = useState('');

  // detail modal — clicking a card/row AND the row approve/reject buttons
  // all open the full detail modal FIRST (details before decision).
  // The old tiny reason-only modal is gone; its decision section lives
  // inside ApprovalDetailModal.
  const [detailRow, setDetailRow] = useState<ApprovalRow | null>(null);
  const [detailDecision, setDetailDecision] = useState<'APPROVED' | 'REJECTED' | undefined>(undefined);

  // filter bar (§7.3) — server-side, sent to GET /api/approvals
  const [fStatus, setFStatus] = useState<'ALL' | 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'REVERSED'>('PENDING_APPROVAL');
  const [fDirection, setFDirection] = useState<'ALL' | 'INBOUND' | 'OUTBOUND'>('ALL');
  const [fMethod, setFMethod] = useState<string>('ALL');
  const [fSource, setFSource] = useState<string>('ALL');
  const [fPeriod, setFPeriod] = useState<PeriodKey>('all');
  const [fMonth, setFMonth] = useState('');
  const [fFrom, setFFrom] = useState('');
  const [fTo, setFTo] = useState('');

  // employee filter (§7.5) — manager only
  const [fEmployeeIds, setFEmployeeIds] = useState<number[]>([]);
  const [empPickerOpen, setEmpPickerOpen] = useState(false);
  const [requesters, setRequesters] = useState<Requester[] | null>(null);
  const [requestersLoading, setRequestersLoading] = useState(false);
  const [requestersErr, setRequestersErr] = useState('');

  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // CB-MAIN id, resolved by code (never hardcoded): under the 024
  // model the old bank box (id 3) no longer exists — the bank account
  // is a container inside CB-MAIN, so card settlement targets CB-MAIN.
  // Fetched lazily on first settlement and cached for the session.
  const [mainBoxId, setMainBoxId] = useState<number | null>(null);

  const resolveMainBoxId = async (): Promise<number | null> => {
    if (mainBoxId !== null) return mainBoxId;
    try {
      const res = await apiFetch<{ boxes: Array<{ id: number; code: string }> }>('/api/cash/boxes');
      const main = res.boxes.find((b) => b.code === 'CB-MAIN');
      if (main) {
        setMainBoxId(main.id);
        return main.id;
      }
      return null;
    } catch {
      return null;
    }
  };

  const canDecide = user.permissions.includes('approvals.decide');
  const canSettleGateway = user.permissions.includes('payments.gateway_settle');
  // Manager-only surfaces (correct-method, reversal, employee filter):
  // SYSTEM_ADMIN or HOTEL_MANAGER. The server enforces the same rule.
  const isManager = user.roleCode === 'SYSTEM_ADMIN' || user.roleCode === 'HOTEL_MANAGER';

  // Server-side filter query (§7.3 + §7.5). No params = current behaviour.
  const filterQuery = useMemo(() => {
    const range = periodRange(fPeriod, fMonth, fFrom, fTo);
    const p = new URLSearchParams();
    if (fStatus !== 'ALL') p.set('status', fStatus);
    if (fDirection !== 'ALL') p.set('direction', fDirection);
    if (fMethod !== 'ALL') p.set('method', fMethod);
    if (fSource !== 'ALL') p.set('source', fSource);
    if (range.from) p.set('from', range.from);
    if (range.to) p.set('to', range.to);
    if (isManager && fEmployeeIds.length > 0) p.set('employee_ids', fEmployeeIds.join(','));
    const s = p.toString();
    return s ? `?${s}` : '';
  }, [fStatus, fDirection, fMethod, fSource, fPeriod, fMonth, fFrom, fTo, fEmployeeIds, isManager]);

  const hasActiveFilters =
    fStatus !== 'ALL' || fDirection !== 'ALL' || fMethod !== 'ALL' || fSource !== 'ALL' ||
    fPeriod !== 'all' || fEmployeeIds.length > 0;

  const clearFilters = () => {
    setFStatus('ALL');
    setFDirection('ALL');
    setFMethod('ALL');
    setFSource('ALL');
    setFPeriod('all');
    setFMonth('');
    setFFrom('');
    setFTo('');
    setFEmployeeIds([]);
  };

  // Sensitive-button policy (GAP §8, item 8) — the void (reverse) and
  // correct-method buttons in the detail modal show only when their
  // switch is ON (and the user is a manager, checked in the modal).
  // Defaults to ALL OFF while settings load, so the buttons stay
  // hidden rather than flashing visible.
  const [policy, setPolicy] = useState<SensitiveButtonPolicy>(SENSITIVE_BUTTONS_OFF);
  useEffect(() => {
    apiFetch<{ settings: Record<string, string> }>('/api/settings')
      .then((d) => setPolicy(policyFromSettings(d.settings)))
      .catch(() => setPolicy(SENSITIVE_BUTTONS_OFF));
  }, [refreshSignal]);

  const load = async () => {
    setLoading(true);
    try {
      const [aRes, pRes] = await Promise.all([
        apiFetch<{ approvals: ApprovalRow[] }>(`/api/approvals${filterQuery}`),
        apiFetch<{ payments: PaymentRow[] }>('/api/payments')
      ]);
      setApprovals(aRes.approvals);
      setPayments(pRes.payments);
    } catch (err) {
      setMsg({ type: 'err', text: errMessage(err) });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [refreshSignal, filterQuery]);

  const pending = useMemo(() => approvals.filter((a) => a.status === 'PENDING_APPROVAL'), [approvals]);
  const decided = useMemo(
    () => approvals.filter((a) => a.status === 'APPROVED' || a.status === 'REJECTED' || a.status === 'REVERSED'),
    [approvals]
  );
  const pendingGatewayPayments = useMemo(
    () => payments.filter((p) => p.status === 'APPROVED' && p.gateway_status === 'PENDING_GATEWAY'),
    [payments]
  );

  const queueCounts = useMemo(() => {
    const c: Record<QueueKey, number> = { all: pending.length, payments: 0, discounts: 0, refunds: 0, cancellations: 0, rate: 0, other: 0 };
    pending.forEach((a) => { c[queueOf(a)] += 1; });
    return c;
  }, [pending]);

  const pendingTotal = useMemo(() => pending.reduce((s, a) => s + (Number(a.amount) || 0), 0), [pending]);
  const oldestPending = useMemo(
    () => pending.reduce((old, a) => (!old || parseTs(a.requested_at) < parseTs(old.requested_at) ? a : old), null as ApprovalRow | null),
    [pending]
  );
  const decidedToday = useMemo(() => {
    const today = cairoTodayStr();
    return decided.filter((a) => (a.final_decision_at || '').slice(0, 10) === today).length;
  }, [decided]);

  const filteredPending = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = pending.filter((a) => {
      if (queue !== 'all' && queueOf(a) !== queue) return false;
      if (!q) return true;
      return [a.request_number, a.requester_name, a.guest_name_ar, a.guest_name_en, a.booking_number, a.reason, typeLabel(a.operation_type, lang)]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q));
    });
    return list.sort((x, y) => (sortOldest ? parseTs(x.requested_at) - parseTs(y.requested_at) : parseTs(y.requested_at) - parseTs(x.requested_at)));
  }, [pending, queue, search, sortOldest, lang]);

  const filteredHistory = useMemo(() => {
    const q = histSearch.trim().toLowerCase();
    return decided
      .filter((a) => {
        if (histStatus !== 'ALL' && a.status !== histStatus) return false;
        if (histType !== 'ALL' && a.operation_type !== histType) return false;
        if (histDate && (a.final_decision_at || a.requested_at || '').slice(0, 10) !== histDate) return false;
        if (!q) return true;
        return [a.request_number, a.requester_name, a.decider_name, a.guest_name_ar, a.booking_number, a.reason, a.rejection_reason]
          .filter(Boolean)
          .some((v) => String(v).toLowerCase().includes(q));
      })
      .sort((x, y) => parseTs(y.final_decision_at || y.requested_at) - parseTs(x.final_decision_at || x.requested_at));
  }, [decided, histStatus, histType, histDate, histSearch]);

  // SYSTEM_ADMIN SoD override (owner decision 2026-12-03): the System Admin
  // may decide their own requests too — the server enforces the same rule
  // and flags every self-decision in the audit log. All other roles keep SoD.
  const isOwn = (a: ApprovalRow) => sodOn && a.requested_by === user.id && user.roleCode !== 'SYSTEM_ADMIN';
  const isSystemAdminOwn = (a: ApprovalRow) => a.requested_by === user.id && user.roleCode === 'SYSTEM_ADMIN';

  /** Details before decision: every entry point opens the full detail modal. */
  const openDetail = (row: ApprovalRow, decision?: 'APPROVED' | 'REJECTED') => {
    setDetailRow(row);
    setDetailDecision(decision);
  };

  /** Lazy-load the requesters list the first time the manager opens the picker. */
  const openEmployeePicker = async () => {
    setEmpPickerOpen(true);
    if (requesters === null && !requestersLoading) {
      setRequestersLoading(true);
      setRequestersErr('');
      try {
        const res = await apiFetch<{ requesters: Requester[] } | Requester[]>('/api/approvals/requesters');
        setRequesters(Array.isArray(res) ? res : res.requesters || []);
      } catch (err) {
        setRequestersErr(errMessage(err));
      } finally {
        setRequestersLoading(false);
      }
    }
  };

  const employeeButtonLabel = (): string => {
    if (fEmployeeIds.length === 0) return ar ? 'الموظف: الكل' : 'Employee: All';
    const first = requesters?.find((r) => r.id === fEmployeeIds[0]);
    const firstName = first ? first.name : ar ? `${fEmployeeIds.length} محدد` : `${fEmployeeIds.length} selected`;
    return fEmployeeIds.length > 1 ? `${firstName} +${fEmployeeIds.length - 1}` : firstName;
  };

  /** Batch approve: each request is still decided individually on the server (SoD + permission per item). */
  const batchApprove = async () => {
    const targets = filteredPending.filter((a) => selected.has(a.id));
    if (targets.length === 0) return;
    setBatchBusy(true);
    setMsg(null);
    let ok = 0;
    const skipped: string[] = [];
    const failed: string[] = [];
    for (const a of targets) {
      if (isOwn(a)) { skipped.push(a.request_number); continue; }
      try {
        await apiFetch(`/api/approvals/${a.id}/decide`, {
          method: 'POST',
          idempotent: true,
          body: JSON.stringify({ decision: 'APPROVED', reason: 'Approved (batch)' })
        });
        ok += 1;
      } catch (err) {
        failed.push(`${a.request_number}: ${errMessage(err)}`);
      }
    }
    setSelected(new Set());
    setBatchBusy(false);
    load();
    if (failed.length === 0 && skipped.length === 0) {
      setMsg({ type: 'ok', text: ar ? `تم اعتماد ${ok} طلب بنجاح` : `${ok} request(s) approved` });
    } else {
      setMsg({
        type: 'err',
        text: [
          ok > 0 ? (ar ? `تم اعتماد ${ok} طلب` : `${ok} approved`) : '',
          skipped.length > 0 ? (ar ? `تخطي ${skipped.length} طلب خاص بك (فصل المهام): ${skipped.join('، ')}` : `Skipped ${skipped.length} own request(s) (SoD): ${skipped.join(', ')}`) : '',
          ...failed
        ].filter(Boolean).join(' — ')
      });
    }
  };

  const settleGateway = async (paymentId: number) => {
    setMsg(null);
    // Resolve the main treasury by code — the old hardcoded id 3 was
    // the abolished bank box; under the 024 model settlement goes to
    // CB-MAIN (the bank account lives there as a container). Refuse
    // rather than settle into a wrong box if CB-MAIN cannot be found.
    const boxId = await resolveMainBoxId();
    if (boxId === null) {
      setMsg({ type: 'err', text: ar ? 'تعذّر تحديد الخزينة الرئيسية (CB-MAIN) — تحقق من إعداد الخزن وحاول مجددًا' : 'Could not resolve the main treasury box (CB-MAIN) — check cash box setup and try again' });
      return;
    }
    try {
      await apiFetch(`/api/payments/${paymentId}/gateway-settle`, {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({ targetBankCashBoxId: boxId, gatewayReference: `GW-${Date.now()}` })
      });
      setMsg({ type: 'ok', text: ar ? 'تم تأكيد التسوية البنكية للبطاقة وترحيلها إلى الخزينة الرئيسية' : 'Card gateway settled to the main treasury' });
      load();
    } catch (err) {
      setMsg({ type: 'err', text: errMessage(err) });
    }
  };

  const toggleSelect = (id: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const resultCount = view === 'pending' ? filteredPending.length : view === 'history' ? filteredHistory.length : pendingGatewayPayments.length;

  const viewTab = (v: View, label: string, count: number, icon: React.ReactNode, activeCls: string) => (
    <button
      key={v}
      onClick={() => setView(v)}
      className={`px-3 py-1.5 rounded-lg font-bold flex items-center gap-1.5 ${view === v ? activeCls : 'border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300'}`}
    >
      {icon} {label} ({count})
    </button>
  );

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ShieldCheck className="w-5 h-5 text-amber-500" />
          <div>
            <h2 className="text-lg font-extrabold">{ar ? 'مركز الموافقات' : 'Approval Center'}</h2>
          <HelpTip text={HELP.approvals} />
            <p className="text-[11px] text-slate-500">{ar ? 'كل الطلبات التي تنتظر قراراً، والسجل الكامل للقرارات السابقة' : 'Every request awaiting a decision, plus the full decision history'}</p>
            <p className="text-[11px] font-bold text-amber-700 dark:text-amber-400">{ar ? 'مركز الموافقات = البوابة اللي بتقرر فيها إيه يعدّي قبل ما يحصل.' : 'The Approval Center is the gate that decides what passes — before it happens.'}</p>
          </div>
        </div>
        <button onClick={load} className="px-3 py-1.5 rounded-lg border text-xs font-bold flex items-center gap-1">
          <RefreshCw className="w-3.5 h-3.5" /> {ar ? 'تحديث' : 'Refresh'}
        </button>
      </div>

      {/* Summary strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3">
          <div className="text-[11px] text-slate-500 font-bold">{ar ? 'طلبات بانتظار القرار' : 'Awaiting decision'}</div>
          <div className="text-xl font-extrabold text-amber-600">{pending.length}</div>
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3">
          <div className="text-[11px] text-slate-500 font-bold">{ar ? 'إجمالي المبالغ المعلقة' : 'Total pending amount'}</div>
          <div className="text-xl font-extrabold">{fmtMoney(pendingTotal, cur)}</div>
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3">
          <div className="text-[11px] text-slate-500 font-bold">{ar ? 'أقدم طلب بانتظار القرار' : 'Oldest waiting request'}</div>
          <div className="text-sm font-extrabold">
            {oldestPending ? `${oldestPending.request_number} • ${ageLabel(oldestPending.requested_at, lang).text}` : '—'}
          </div>
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3">
          <div className="text-[11px] text-slate-500 font-bold">{ar ? 'قرارات اليوم' : 'Decisions today'}</div>
          <div className="text-xl font-extrabold text-emerald-600">{decidedToday}</div>
        </div>
      </div>

      {/* Main views */}
      <div className="flex flex-wrap gap-1.5 text-xs">
        {viewTab('pending', ar ? 'بانتظار القرار' : 'Pending', pending.length, <Clock className="w-3.5 h-3.5" />, 'bg-amber-500 text-slate-950')}
        {viewTab('history', ar ? 'سجل القرارات' : 'Decision history', decided.length, <History className="w-3.5 h-3.5" />, 'bg-slate-800 text-white')}
        {viewTab('gateway', ar ? 'تسوية البطاقات' : 'Card gateway', pendingGatewayPayments.length, <CreditCard className="w-3.5 h-3.5" />, 'bg-indigo-600 text-white')}
      </div>

      {msg && (
        <div className={`p-3 rounded-xl text-xs font-semibold ${msg.type === 'ok' ? 'bg-emerald-50 text-emerald-800 border border-emerald-200' : 'bg-rose-50 text-rose-800 border border-rose-200'}`}>
          {msg.text}
        </div>
      )}

      {/* ================= FILTER BAR (§7.3 + §7.5) ================= */}
      {/* Server-side filters for the pending + history lists; the gateway
          tab is unaffected. Compact — two rows max. */}
      {view !== 'gateway' && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3 space-y-2 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-extrabold text-slate-500 flex items-center gap-1"><SlidersHorizontal className="w-3.5 h-3.5" /> {ar ? 'الحالة:' : 'Status:'}</span>
            {([
              { k: 'ALL', ar: 'الكل' },
              { k: 'PENDING_APPROVAL', ar: 'معلّق' },
              { k: 'APPROVED', ar: 'مؤكد' },
              { k: 'REJECTED', ar: 'مرفوض' },
              { k: 'REVERSED', ar: 'معكوس' }
            ] as const).map((o) => (
              <button key={o.k} onClick={() => setFStatus(o.k)} className={`px-2.5 py-1 rounded-full font-bold ${fStatus === o.k ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900' : 'border border-slate-300 dark:border-slate-700'}`}>
                {o.ar}
              </button>
            ))}
            <span className="font-extrabold text-slate-500 ms-2">{ar ? 'النوع:' : 'Type:'}</span>
            {([
              { k: 'ALL', ar: 'الكل' },
              { k: 'INBOUND', ar: 'إيراد' },
              { k: 'OUTBOUND', ar: 'مصروف' }
            ] as const).map((o) => (
              <button key={o.k} onClick={() => setFDirection(o.k)} className={`px-2.5 py-1 rounded-full font-bold ${fDirection === o.k ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900' : 'border border-slate-300 dark:border-slate-700'}`}>
                {o.ar}
              </button>
            ))}
            <select
              value={fMethod}
              onChange={(e) => setFMethod(e.target.value)}
              className="px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-bold"
              aria-label={ar ? 'طريقة الدفع' : 'Payment method'}
            >
              <option value="ALL">{ar ? 'طريقة الدفع: الكل' : 'Method: All'}</option>
              {METHOD_FILTER_OPTIONS.map((m) => (
                <option key={m.code} value={m.code}>{m.ar}</option>
              ))}
            </select>
            <select
              value={fSource}
              onChange={(e) => setFSource(e.target.value)}
              className="px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-bold"
              aria-label={ar ? 'المصدر' : 'Source'}
            >
              <option value="ALL">{ar ? 'المصدر: الكل' : 'Source: All'}</option>
              {SOURCE_FILTER_OPTIONS.map((s) => (
                <option key={s.code} value={s.code}>{s.ar}</option>
              ))}
            </select>
            {isManager ? (
              <button onClick={openEmployeePicker} className={`px-2.5 py-1 rounded-lg border font-bold flex items-center gap-1 ${fEmployeeIds.length > 0 ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300' : 'border-slate-300 dark:border-slate-700'}`}>
                <Users className="w-3.5 h-3.5" /> {employeeButtonLabel()}
              </button>
            ) : (
              <span className="px-2 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-500 font-bold">{ar ? 'معاملاتي فقط' : 'My requests only'}</span>
            )}
            {hasActiveFilters && (
              <button onClick={clearFilters} className="px-2.5 py-1 rounded-full border border-rose-200 dark:border-rose-900 text-rose-600 font-bold">
                {ar ? 'مسح الفلاتر' : 'Clear filters'}
              </button>
            )}
            <span className="ms-auto font-extrabold text-slate-500">{ar ? 'النتائج:' : 'Results:'} {resultCount}</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-extrabold text-slate-500">{ar ? 'الفترة:' : 'Period:'}</span>
            {PERIOD_OPTIONS.map((o) => (
              <button key={o.key} onClick={() => setFPeriod(o.key)} className={`px-2.5 py-1 rounded-full font-bold ${fPeriod === o.key ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900' : 'border border-slate-300 dark:border-slate-700'}`}>
                {o.ar}
              </button>
            ))}
            {fPeriod === 'specificMonth' && (
              <input
                type="month"
                value={fMonth}
                onChange={(e) => setFMonth(e.target.value)}
                className="px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-bold"
                aria-label={ar ? 'اختر الشهر' : 'Choose month'}
              />
            )}
            {fPeriod === 'custom' && (
              <>
                <label className="font-bold text-slate-500">{ar ? 'من' : 'From'}</label>
                <input type="date" value={fFrom} onChange={(e) => setFFrom(e.target.value)} className="px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900" />
                <label className="font-bold text-slate-500">{ar ? 'إلى' : 'To'}</label>
                <input type="date" value={fTo} onChange={(e) => setFTo(e.target.value)} className="px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900" />
              </>
            )}
            {fPeriod !== 'all' && (
              <span className="text-slate-400">
                {(() => {
                  const r = periodRange(fPeriod, fMonth, fFrom, fTo);
                  return r.from ? `${r.from} ← ${r.to || ''}` : (ar ? 'اختر الفترة' : 'Choose the period');
                })()}
              </span>
            )}
          </div>
        </div>
      )}

      {/* ================= PENDING ================= */}
      {view === 'pending' && (
        <div className="space-y-3">
          {/* Queue chips */}
          <div className="flex flex-wrap gap-1.5 text-xs">
            {QUEUE_META.map((q) => (
              <button
                key={q.key}
                onClick={() => setQueue(q.key)}
                className={`px-3 py-1.5 rounded-full font-bold flex items-center gap-1.5 ${queue === q.key ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900' : 'border border-slate-300 dark:border-slate-700'}`}
              >
                {q.icon} {ar ? q.ar : q.en} ({queueCounts[q.key]})
              </button>
            ))}
          </div>

          {/* Search + sort */}
          <div className="flex flex-wrap gap-2">
            <div className="relative flex-1 min-w-[220px]">
              <Search className="w-4 h-4 absolute top-1/2 -translate-y-1/2 start-3 text-slate-400" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={ar ? 'ابحث برقم الطلب، الموظف، النزيل، رقم الحجز...' : 'Search by request no., requester, guest, booking...'}
                className="w-full ps-9 pe-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
              />
            </div>
            <button
              onClick={() => setSortOldest(!sortOldest)}
              className="px-3 py-2 rounded-lg border text-xs font-bold"
            >
              {sortOldest ? (ar ? 'الأقدم أولاً' : 'Oldest first') : (ar ? 'الأحدث أولاً' : 'Newest first')}
            </button>
          </div>

          {/* Batch bar */}
          {selected.size > 0 && canDecide && (
            <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 flex flex-wrap items-center gap-2 text-xs">
              <CheckCheck className="w-4 h-4 text-amber-600" />
              <span className="font-bold">{ar ? `تم تحديد ${selected.size} طلب` : `${selected.size} request(s) selected`}</span>
              <span className="text-slate-500">{ar ? 'يتم فحص فصل المهام والصلاحية لكل طلب على حدة في الخادم' : 'SoD and permission are still checked per request on the server'}</span>
              <button
                onClick={batchApprove}
                disabled={batchBusy}
                className="px-3.5 py-1.5 rounded-lg bg-emerald-600 text-white font-bold disabled:opacity-50"
              >
                {batchBusy ? (ar ? 'جارٍ الاعتماد...' : 'Approving...') : (ar ? `اعتماد المحدد (${selected.size})` : `Approve selected (${selected.size})`)}
              </button>
              <button onClick={() => setSelected(new Set())} className="px-3 py-1.5 rounded-lg border font-bold">
                {ar ? 'إلغاء التحديد' : 'Clear selection'}
              </button>
            </div>
          )}

          {loading ? (
            <div className="bg-white dark:bg-slate-900 rounded-xl border p-6 text-center text-xs text-slate-500">{ar ? 'جارٍ التحميل...' : 'Loading...'}</div>
          ) : filteredPending.length === 0 ? (
            <div className="bg-white dark:bg-slate-900 rounded-xl border p-8 text-center">
              <Inbox className="w-8 h-8 mx-auto text-slate-300 mb-2" />
              <div className="text-sm font-bold">{ar ? 'لا توجد طلبات معلقة هنا' : 'No pending requests here'}</div>
              <div className="text-xs text-slate-500 mt-1">{ar ? 'كل الطلبات في هذا القسم تم البت فيها — راجع سجل القرارات' : 'Everything in this queue has been decided — see the decision history'}</div>
            </div>
          ) : (
            filteredPending.map((a) => {
              const age = ageLabel(a.requested_at, lang);
              const own = isOwn(a);
              return (
                <div
                  key={a.id}
                  onClick={() => openDetail(a)}
                  className={`bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-2.5 text-xs cursor-pointer ${age.urgent ? 'border-rose-300 dark:border-rose-800' : 'border-slate-200 dark:border-slate-800'}`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      {canDecide && (
                        <input type="checkbox" checked={selected.has(a.id)} onChange={() => toggleSelect(a.id)} onClick={(e) => e.stopPropagation()} className="w-4 h-4 accent-emerald-600" aria-label={a.request_number} />
                      )}
                      <span className="font-mono font-extrabold text-sm">{a.request_number}</span>
                      <span className="px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-200 font-bold">{typeLabel(a.operation_type, lang)}</span>
                      <span className={`px-2 py-0.5 rounded-full font-bold flex items-center gap-1 ${age.urgent ? 'bg-rose-100 text-rose-700' : age.stale ? 'bg-amber-100 text-amber-700' : 'bg-emerald-100 text-emerald-700'}`}>
                        <Clock className="w-3 h-3" /> {age.text}
                      </span>
                    </div>
                    <div className="font-extrabold text-lg text-amber-600">{fmtMoney(a.amount, a.currency || cur)}</div>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] text-slate-600 dark:text-slate-300">
                    <div className="flex items-center gap-1"><User className="w-3.5 h-3.5 text-slate-400" /><span><strong>{ar ? 'الموظف:' : 'Requester:'}</strong> {a.requester_name}</span></div>
                    <div><strong>{ar ? 'النزيل / الحجز:' : 'Guest / Booking:'}</strong> {a.guest_name_ar || a.guest_name_en || '—'} {a.booking_number ? `(${a.booking_number})` : ''}</div>
                    <div><strong>{ar ? 'الخزنة / الطريقة:' : 'Cash box / Method:'}</strong> {a.cash_box_name_ar || '—'} {a.payment_method ? `(${METHOD_LABEL[a.method_display || a.payment_method] || a.method_display || a.payment_method})` : ''}</div>
                    <div className="flex items-center gap-1.5">
                      <strong>{ar ? 'المستوى:' : 'Level:'}</strong>
                      <span className="flex items-center gap-1">
                        {Array.from({ length: a.required_levels }, (_, i) => (
                          <span key={i} className={`w-2.5 h-2.5 rounded-full ${i < a.current_level ? 'bg-amber-500' : 'bg-slate-200 dark:bg-slate-700'}`} />
                        ))}
                      </span>
                      {a.current_level}/{a.required_levels}
                    </div>
                  </div>

                  <div className="p-2 rounded bg-slate-50 dark:bg-slate-800/60">
                    <strong>{ar ? 'السبب / البيان:' : 'Reason:'}</strong> {a.reason}
                    <span className="text-slate-400"> • {fmtDateTime(a.requested_at)}</span>
                  </div>

                  {own ? (
                    <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-rose-700 dark:text-rose-300 font-semibold flex items-center gap-2">
                      <AlertTriangle className="w-4 h-4 shrink-0" />
                      {ar ? 'هذا طلبك الشخصي — فصل المهام يمنعك من اعتماده أو رفضه، ويجب أن يقرره موظف آخر مخوّل.' : 'This is your own request — separation of duties prevents you from approving or rejecting it; another authorized user must decide.'}
                    </div>
                  ) : canDecide ? (
                    <div className="flex flex-wrap gap-2 pt-1">
                      <button onClick={(e) => { e.stopPropagation(); openDetail(a, 'APPROVED'); }} className="px-3.5 py-1.5 rounded-lg bg-emerald-600 text-white font-bold flex items-center gap-1 hover:bg-emerald-500">
                        <CheckCircle2 className="w-3.5 h-3.5" /> {ar ? 'اعتماد' : 'Approve'}
                      </button>
                      <button onClick={(e) => { e.stopPropagation(); openDetail(a, 'REJECTED'); }} className="px-3.5 py-1.5 rounded-lg bg-rose-600 text-white font-bold flex items-center gap-1 hover:bg-rose-500">
                        <XCircle className="w-3.5 h-3.5" /> {ar ? 'رفض' : 'Reject'}
                      </button>
                      <button onClick={(e) => { e.stopPropagation(); openDetail(a); }} className="px-3.5 py-1.5 rounded-lg border font-bold">
                        {ar ? 'التفاصيل الكاملة' : 'Full details'}
                      </button>
                    </div>
                  ) : (
                    <div className="flex flex-wrap gap-2 pt-1 items-center">
                      <span className="text-slate-500 font-semibold">{ar ? 'ليس لديك صلاحية البت في الطلبات' : 'You do not have permission to decide requests'}</span>
                      <button onClick={(e) => { e.stopPropagation(); openDetail(a); }} className="px-3.5 py-1.5 rounded-lg border font-bold">
                        {ar ? 'التفاصيل الكاملة' : 'Full details'}
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {/* ================= HISTORY ================= */}
      {view === 'history' && (
        <div className="space-y-3">
          <div className="flex flex-wrap gap-2 items-center">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-4 h-4 absolute top-1/2 -translate-y-1/2 start-3 text-slate-400" />
              <input
                value={histSearch}
                onChange={(e) => setHistSearch(e.target.value)}
                placeholder={ar ? 'ابحث برقم الطلب، الموظف، من قرر، النزيل...' : 'Search by request no., requester, decider, guest...'}
                className="w-full ps-9 pe-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
              />
            </div>
            <select value={histStatus} onChange={(e) => setHistStatus(e.target.value as typeof histStatus)} className="px-2.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-bold">
              <option value="ALL">{ar ? 'كل الحالات' : 'All statuses'}</option>
              <option value="APPROVED">{ar ? 'معتمدة' : 'Approved'}</option>
              <option value="REJECTED">{ar ? 'مرفوضة' : 'Rejected'}</option>
              <option value="REVERSED">{ar ? 'معكوسة' : 'Reversed'}</option>
            </select>
            <select value={histType} onChange={(e) => setHistType(e.target.value)} className="px-2.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-bold">
              <option value="ALL">{ar ? 'كل الأنواع' : 'All types'}</option>
              {Object.keys(TYPE_LABEL).map((t) => (
                <option key={t} value={t}>{typeLabel(t, lang)}</option>
              ))}
            </select>
            <input
              type="date"
              value={histDate}
              onChange={(e) => setHistDate(e.target.value)}
              className="px-2.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
              aria-label={ar ? 'تاريخ القرار' : 'Decision date'}
            />
          </div>

          {filteredHistory.length === 0 ? (
            <div className="bg-white dark:bg-slate-900 rounded-xl border p-8 text-center">
              <History className="w-8 h-8 mx-auto text-slate-300 mb-2" />
              <div className="text-sm font-bold">{ar ? 'لا توجد قرارات مطابقة' : 'No matching decisions'}</div>
              <div className="text-xs text-slate-500 mt-1">{ar ? 'جرّب تغيير عوامل التصفية' : 'Try changing the filters'}</div>
            </div>
          ) : (
            filteredHistory.map((a) => {
              const approved = a.status === 'APPROVED';
              const reversed = a.status === 'REVERSED';
              return (
                <div
                  key={a.id}
                  onClick={() => openDetail(a)}
                  className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-2.5 text-xs cursor-pointer"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-mono font-extrabold text-sm">{a.request_number}</span>
                      <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 font-bold">{typeLabel(a.operation_type, lang)}</span>
                      <span className={`px-2 py-0.5 rounded-full font-bold flex items-center gap-1 ${approved ? 'bg-emerald-100 text-emerald-700' : reversed ? 'bg-violet-100 text-violet-700' : 'bg-rose-100 text-rose-700'}`}>
                        {approved ? <CheckCircle2 className="w-3 h-3" /> : reversed ? <RotateCcw className="w-3 h-3" /> : <XCircle className="w-3 h-3" />}
                        {approved ? (ar ? 'معتمدة' : 'Approved') : reversed ? (ar ? 'معكوسة' : 'Reversed') : (ar ? 'مرفوضة' : 'Rejected')}
                      </span>
                    </div>
                    <div className="font-extrabold text-base">{fmtMoney(a.amount, a.currency || cur)}</div>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] text-slate-600 dark:text-slate-300">
                    <div><strong>{ar ? 'الموظف:' : 'Requester:'}</strong> {a.requester_name}</div>
                    <div><strong>{ar ? 'قررها:' : 'Decided by:'}</strong> {a.decider_name || '—'}</div>
                    <div className="flex items-center gap-1"><CalendarDays className="w-3.5 h-3.5 text-slate-400" />{fmtDateTime(a.final_decision_at)}</div>
                    <div><strong>{ar ? 'النزيل / الحجز:' : 'Guest / Booking:'}</strong> {a.guest_name_ar || a.guest_name_en || '—'} {a.booking_number ? `(${a.booking_number})` : ''}</div>
                  </div>
                  <div className="p-2 rounded bg-slate-50 dark:bg-slate-800/60">
                    <strong>{ar ? 'السبب:' : 'Reason:'}</strong> {a.reason}
                  </div>
                  {!approved && !reversed && a.rejection_reason && (
                    <div className="p-2 rounded bg-rose-50 text-rose-700 font-semibold">
                      {ar ? 'سبب الرفض:' : 'Rejection reason:'} {a.rejection_reason}
                    </div>
                  )}
                  <button
                    onClick={(e) => { e.stopPropagation(); openDetail(a); }}
                    className="font-bold text-indigo-600 dark:text-indigo-400"
                  >
                    {ar ? 'عرض التفاصيل الكاملة ←' : 'View full details →'}
                  </button>
                </div>
              );
            })
          )}
        </div>
      )}

      {/* ================= GATEWAY (reused as-is, restyled) ================= */}
      {view === 'gateway' && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-3">
          <div className="p-2.5 rounded-lg bg-indigo-50 dark:bg-indigo-950/40 text-xs text-indigo-800 dark:text-indigo-200 font-semibold">
            {ar
              ? 'ملاحظة: موافقة المدير وحدها لا تثبت تحصيل البنك لمبلغ البطاقة. تبقى الدفعة في حساب تسوية البطاقات حتى يتم تأكيد بوابة الدفع / التسوية البنكية هنا.'
              : 'Manager approval alone does not confirm bank collection. Card payments stay in Card Clearing until gateway settlement is confirmed.'}
          </div>
          {pendingGatewayPayments.length === 0 ? (
            <div className="text-xs text-slate-500 text-center py-4">{ar ? 'لا توجد بطاقات بانتظار التسوية' : 'No card payments awaiting gateway settlement'}</div>
          ) : (
            pendingGatewayPayments.map((p) => (
              <div key={p.id} className="p-3 rounded-lg border border-slate-200 dark:border-slate-700 flex items-center justify-between text-xs gap-2">
                <div>
                  <div className="font-bold">{p.payment_number} — {p.guest_name_ar || ''} ({p.booking_number || ''})</div>
                  <div className="text-slate-500">{fmtMoney(p.amount, cur)} • {p.cash_box_name_ar}</div>
                </div>
                {canSettleGateway && (
                  <button onClick={() => settleGateway(p.id)} className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white font-bold">
                    {ar ? 'تأكيد التسوية البنكية' : 'Confirm Bank Settlement'}
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {/* ================= DETAIL MODAL (§3–§7.2) ================= */}
      {detailRow && (
        <ApprovalDetailModal
          lang={lang}
          user={user}
          currency={cur}
          row={detailRow}
          initialDecision={detailDecision}
          canDecide={canDecide}
          sodOn={sodOn}
          policy={policy}
          onClose={() => setDetailRow(null)}
          onDecided={(decision, num) => {
            setMsg({
              type: 'ok',
              text: decision === 'APPROVED'
                ? ar ? `تم اعتماد ${num} وتنفيذه` : `${num} approved and executed`
                : ar ? `تم رفض ${num}` : `${num} rejected`
            });
            setSelected((prev) => {
              const next = new Set(prev);
              next.delete(detailRow.id);
              return next;
            });
            setDetailRow(null);
            load();
          }}
          onChanged={() => load()}
        />
      )}

      {/* ================= EMPLOYEE PICKER (§7.5) ================= */}
      {empPickerOpen && (
        <EmployeePickerModal
          lang={lang}
          requesters={requesters || []}
          loading={requestersLoading}
          error={requestersErr}
          appliedIds={fEmployeeIds}
          onApply={(ids) => {
            setFEmployeeIds(ids);
            setEmpPickerOpen(false);
          }}
          onClose={() => setEmpPickerOpen(false)}
        />
      )}
    </div>
  );
};
