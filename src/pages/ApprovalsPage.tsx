import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2, XCircle, ShieldCheck, CreditCard, Search, Clock, User,
  CalendarDays, Wallet, Percent, RotateCcw, Ban, Tag, Layers, History,
  Inbox, AlertTriangle, CheckCheck, ChevronDown, ChevronUp, RefreshCw
} from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';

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
  amount: number;
  currency?: string;
  reason: string;
  status: string;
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
  CASH: 'نقدي', CARD: 'بطاقة', BANK_TRANSFER: 'تحويل بنكي', CHEQUE: 'شيك', CORPORATE_AR: 'حساب شركة'
};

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
  const [histStatus, setHistStatus] = useState<'ALL' | 'APPROVED' | 'REJECTED'>('ALL');
  const [histType, setHistType] = useState<string>('ALL');
  const [histDate, setHistDate] = useState('');
  const [histSearch, setHistSearch] = useState('');
  const [expanded, setExpanded] = useState<Set<number>>(new Set());

  // decision modal
  const [modal, setModal] = useState<{ row: ApprovalRow; decision: 'APPROVED' | 'REJECTED' } | null>(null);
  const [modalReason, setModalReason] = useState('');
  const [modalBusy, setModalBusy] = useState(false);
  const [modalErr, setModalErr] = useState('');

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

  const load = async () => {
    setLoading(true);
    try {
      const [aRes, pRes] = await Promise.all([
        apiFetch<{ approvals: ApprovalRow[] }>('/api/approvals'),
        apiFetch<{ payments: PaymentRow[] }>('/api/payments')
      ]);
      setApprovals(aRes.approvals);
      setPayments(pRes.payments);
    } catch (err) {
      setMsg({ type: 'err', text: (err as Error).message });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const pending = useMemo(() => approvals.filter((a) => a.status === 'PENDING_APPROVAL'), [approvals]);
  const decided = useMemo(
    () => approvals.filter((a) => a.status === 'APPROVED' || a.status === 'REJECTED'),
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
    const today = new Date().toISOString().slice(0, 10);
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

  const openModal = (row: ApprovalRow, decision: 'APPROVED' | 'REJECTED') => {
    setModal({ row, decision });
    setModalReason('');
    setModalErr('');
  };

  const submitDecision = async () => {
    if (!modal) return;
    const { row, decision } = modal;
    if (isOwn(row)) {
      setModalErr(ar ? 'فصل المهام: لا يمكنك اعتماد أو رفض طلبك الشخصي — يجب أن يقرره موظف آخر مخوّل.' : 'Separation of duties: you cannot decide your own request — another authorized user must decide it.');
      return;
    }
    if (decision === 'REJECTED' && !modalReason.trim()) {
      setModalErr(ar ? 'سبب الرفض إلزامي — اكتب سبباً واضحاً قبل تأكيد الرفض.' : 'A rejection reason is required before confirming.');
      return;
    }
    setModalBusy(true);
    setModalErr('');
    try {
      await apiFetch(`/api/approvals/${row.id}/decide`, {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({ decision, reason: modalReason.trim() || (decision === 'APPROVED' ? 'Approved' : '') })
      });
      setMsg({
        type: 'ok',
        text: decision === 'APPROVED'
          ? ar ? `تم اعتماد ${row.request_number} وتنفيذه` : `${row.request_number} approved and executed`
          : ar ? `تم رفض ${row.request_number}` : `${row.request_number} rejected`
      });
      setModal(null);
      setSelected((prev) => {
        const next = new Set(prev);
        next.delete(row.id);
        return next;
      });
      load();
    } catch (err) {
      const code = (err as { code?: string }).code || '';
      setModalErr(
        code === 'SOD_VIOLATION'
          ? ar ? 'فصل المهام: لا يمكنك اعتماد أو رفض طلبك الشخصي — يجب أن يقرره موظف آخر مخوّل.' : 'Separation of duties: you cannot decide your own request.'
          : code === 'ALREADY_DECIDED'
            ? ar ? 'تم البت في هذا الطلب مسبقاً ولا يمكن تعديله.' : 'This request was already decided.'
            : (err as Error).message
      );
    } finally {
      setModalBusy(false);
    }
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
        failed.push(`${a.request_number}: ${(err as Error).message}`);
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
      setMsg({ type: 'err', text: (err as Error).message });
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

  const toggleExpand = (id: number) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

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
                <div key={a.id} className={`bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-2.5 text-xs ${age.urgent ? 'border-rose-300 dark:border-rose-800' : 'border-slate-200 dark:border-slate-800'}`}>
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      {canDecide && (
                        <input type="checkbox" checked={selected.has(a.id)} onChange={() => toggleSelect(a.id)} className="w-4 h-4 accent-emerald-600" aria-label={a.request_number} />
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
                    <div><strong>{ar ? 'الخزنة / الطريقة:' : 'Cash box / Method:'}</strong> {a.cash_box_name_ar || '—'} {a.payment_method ? `(${METHOD_LABEL[a.payment_method] || a.payment_method})` : ''}</div>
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
                      <button onClick={() => openModal(a, 'APPROVED')} className="px-3.5 py-1.5 rounded-lg bg-emerald-600 text-white font-bold flex items-center gap-1 hover:bg-emerald-500">
                        <CheckCircle2 className="w-3.5 h-3.5" /> {ar ? 'اعتماد' : 'Approve'}
                      </button>
                      <button onClick={() => openModal(a, 'REJECTED')} className="px-3.5 py-1.5 rounded-lg bg-rose-600 text-white font-bold flex items-center gap-1 hover:bg-rose-500">
                        <XCircle className="w-3.5 h-3.5" /> {ar ? 'رفض' : 'Reject'}
                      </button>
                    </div>
                  ) : (
                    <div className="text-slate-500 font-semibold">{ar ? 'ليس لديك صلاحية البت في الطلبات' : 'You do not have permission to decide requests'}</div>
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
              const open = expanded.has(a.id);
              return (
                <div key={a.id} className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-mono font-extrabold text-sm">{a.request_number}</span>
                      <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 font-bold">{typeLabel(a.operation_type, lang)}</span>
                      <span className={`px-2 py-0.5 rounded-full font-bold flex items-center gap-1 ${approved ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700'}`}>
                        {approved ? <CheckCircle2 className="w-3 h-3" /> : <XCircle className="w-3 h-3" />}
                        {approved ? (ar ? 'معتمدة' : 'Approved') : (ar ? 'مرفوضة' : 'Rejected')}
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
                  {!approved && a.rejection_reason && (
                    <div className="p-2 rounded bg-rose-50 text-rose-700 font-semibold">
                      {ar ? 'سبب الرفض:' : 'Rejection reason:'} {a.rejection_reason}
                    </div>
                  )}
                  {a.decisions && a.decisions.length > 0 && (
                    <div>
                      <button onClick={() => toggleExpand(a.id)} className="font-bold text-slate-600 dark:text-slate-300 flex items-center gap-1">
                        {open ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                        {ar ? `سجل مستويات الاعتماد (${a.decisions.length})` : `Approval trail (${a.decisions.length})`}
                      </button>
                      {open && (
                        <div className="mt-2 space-y-1.5 border-s-2 border-slate-200 dark:border-slate-700 ps-3">
                          {a.decisions.map((d) => (
                            <div key={d.id} className="flex flex-wrap gap-2 items-center text-[11px]">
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
                      )}
                    </div>
                  )}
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

      {/* ================= DECISION MODAL ================= */}
      {modal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={() => !modalBusy && setModal(null)}>
          <div
            className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-md p-5 space-y-4"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-extrabold flex items-center gap-2">
                {modal.decision === 'APPROVED'
                  ? <><CheckCircle2 className="w-5 h-5 text-emerald-600" /> {ar ? 'اعتماد الطلب' : 'Approve request'}</>
                  : <><XCircle className="w-5 h-5 text-rose-600" /> {ar ? 'رفض الطلب' : 'Reject request'}</>}
              </h3>
              <button onClick={() => !modalBusy && setModal(null)} className="text-slate-400 font-bold text-lg leading-none">✕</button>
            </div>

            {/* Summary */}
            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 text-xs space-y-1.5">
              <div className="flex justify-between"><span className="text-slate-500">{ar ? 'رقم الطلب' : 'Request'}</span><span className="font-mono font-bold">{modal.row.request_number}</span></div>
              <div className="flex justify-between"><span className="text-slate-500">{ar ? 'النوع' : 'Type'}</span><span className="font-bold">{typeLabel(modal.row.operation_type, lang)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500">{ar ? 'المبلغ' : 'Amount'}</span><span className="font-extrabold text-base text-amber-600">{fmtMoney(modal.row.amount, modal.row.currency || cur)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500">{ar ? 'الموظف' : 'Requester'}</span><span className="font-bold">{modal.row.requester_name}</span></div>
              <div className="flex justify-between"><span className="text-slate-500">{ar ? 'النزيل / الحجز' : 'Guest / Booking'}</span><span>{modal.row.guest_name_ar || '—'} {modal.row.booking_number ? `(${modal.row.booking_number})` : ''}</span></div>
              <div className="flex justify-between"><span className="text-slate-500">{ar ? 'المستوى' : 'Level'}</span><span className="font-bold">{modal.row.current_level}/{modal.row.required_levels}</span></div>
              <div><span className="text-slate-500">{ar ? 'السبب:' : 'Reason:'}</span> {modal.row.reason}</div>
            </div>

            {isOwn(modal.row) ? (
              <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-rose-700 dark:text-rose-300 text-xs font-semibold flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                {ar
                  ? 'فصل المهام: هذا طلبك الشخصي، ولا يمكنك اعتماده أو رفضه بنفسك. يجب أن يقرره موظف آخر مخوّل، وسيتحقق الخادم من ذلك أيضاً.'
                  : 'Separation of duties: this is your own request — you cannot approve or reject it yourself. Another authorized user must decide it; the server enforces this too.'}
              </div>
            ) : (
              <div>
                {isSystemAdminOwn(modal.row) && (
                  <div className="mb-2 p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 text-amber-700 dark:text-amber-300 text-xs font-semibold flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                    {ar
                      ? 'اعتماد ذاتي كمدير نظام — مسموح لك بقرار المالك، وسيُسجَّل في سجل التدقيق بعلامة مميزة (SELF_APPROVAL_BY_SYSTEM_ADMIN).'
                      : 'Self-decision as System Admin — allowed by owner decision, and flagged in the audit log (SELF_APPROVAL_BY_SYSTEM_ADMIN).'}
                  </div>
                )}
                <label className="text-xs font-bold block mb-1">
                  {modal.decision === 'REJECTED'
                    ? ar ? 'سبب الرفض (إلزامي) *' : 'Rejection reason (required) *'
                    : ar ? 'ملاحظة (اختياري)' : 'Note (optional)'}
                </label>
                <textarea
                  value={modalReason}
                  onChange={(e) => setModalReason(e.target.value)}
                  rows={3}
                  placeholder={modal.decision === 'REJECTED'
                    ? (ar ? 'اكتب سبب الرفض بوضوح — سيظهر للموظف في السجل...' : 'Write a clear rejection reason — it will appear in the history...')
                    : (ar ? 'ملاحظة تظهر في سجل القرارات...' : 'A note for the decision history...')}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs"
                />
              </div>
            )}

            {modalErr && (
              <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{modalErr}</div>
            )}

            <div className="flex gap-2 justify-end">
              <button onClick={() => !modalBusy && setModal(null)} className="px-4 py-2 rounded-lg border text-xs font-bold">
                {ar ? 'إلغاء' : 'Cancel'}
              </button>
              <button
                onClick={submitDecision}
                disabled={modalBusy || isOwn(modal.row)}
                className={`px-4 py-2 rounded-lg text-white text-xs font-bold disabled:opacity-50 ${modal.decision === 'APPROVED' ? 'bg-emerald-600 hover:bg-emerald-500' : 'bg-rose-600 hover:bg-rose-500'}`}
              >
                {modalBusy
                  ? (ar ? 'جارٍ التنفيذ...' : 'Processing...')
                  : modal.decision === 'APPROVED'
                    ? (ar ? 'تأكيد الاعتماد والتنفيذ' : 'Confirm approval & execution')
                    : (ar ? 'تأكيد الرفض' : 'Confirm rejection')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
