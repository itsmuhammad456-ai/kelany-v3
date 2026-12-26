import React, { useCallback, useEffect, useState } from 'react';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import { AlertTriangle, CheckCircle2, Clock3, HandCoins, Wallet, X } from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';
import { Pagination } from '../components/Pagination';
import { EnvelopeModal, type EnvelopeData } from './frontdesk/EnvelopeModal';
import { CustodyHandoverModal } from './frontdesk/CustodyHandoverModal';
import { ShiftHandoverModal, HandoverSnapshotView, type HandoverSnapshot } from './frontdesk/ShiftHandoverModal';
import { errMessage } from '../lib/errors';
import { cairoToday } from '../lib/dates';

// Custody ledger row (migration 045).
interface HandoverRow {
  id: number;
  shift_id: number;
  shift_number: string;
  from_user_id: number;
  from_user_name: string;
  to_user_id: number;
  to_user_name: string;
  container_id: number;
  container_code: string;
  container_name_ar: string;
  amount: number;
  currency: string;
  note: string;
  status: 'PENDING' | 'COMPLETED';
  accepted_by_name: string | null;
  accepted_at: string | null;
  created_at: string;
}

// ===== Shifts page (الورديات) =====
// The reception drawer (CB-FD) → main treasury (CB-MAIN) flow: every
// operation stays PENDING until the manager accepts it into the
// treasury. One OPEN shift per property; closing counts the drawer
// (expected vs counted, variance never silently absorbed); receiving
// happens from the digital envelope — one button, per-method buckets,
// ledger matching, method correction, per-operation review.
// No-scroll layout: the list is numbered pages + filters.

interface ShiftListRow {
  id: number;
  shift_number: string;
  shift_name: string;
  shift_date: string;
  status: string;
  opened_by_name?: string;
  opened_at: string;
  opening_cash_counted: number;
  opening_cash_system: number;
  closed_by_name?: string;
  closed_at: string | null;
  counted_cash: number | null;
  expected_cash: number | null;
  variance: number | null;
  received_by_name?: string;
  received_at: string | null;
}

interface ReconBucket {
  key: string;
  labelAr: string;
  labelEn: string;
  currency: string;
  in: number;
  out: number;
  net: number;
  count: number;
  posted: number;
  pending: number;
  containerPortionFd: number;
  containerPortionMain: number;
}

interface ReconData {
  date: string;
  baseCurrency: string;
  buckets: ReconBucket[];
  mismatches: Array<{ code: string; messageAr: string; messageEn: string; paymentNumber?: string; containerCode?: string }>;
}

const SHIFT_NAME_AR: Record<string, string> = { MORNING: 'صباحية', EVENING: 'مسائية', NIGHT: 'ليلية' };
const STATUS_AR: Record<string, string> = {
  OPEN: 'مفتوحة', CLOSED: 'مغلقة — بانتظار الاستلام', RECEIVED: 'مُستلَمة',
  PARTIALLY_RECEIVED: 'مُستلَمة جزئياً', RECEIVED_WITH_SHORTAGE: 'مُستلَمة بعجز', RECEIVED_WITH_OVERAGE: 'مُستلَمة بزيادة'
};
const STATUS_CHIP: Record<string, string> = {
  OPEN: 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300',
  CLOSED: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300',
  RECEIVED: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300',
  PARTIALLY_RECEIVED: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300',
  RECEIVED_WITH_SHORTAGE: 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300',
  RECEIVED_WITH_OVERAGE: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
};
const HANDOVER_STATUS_AR: Record<string, string> = { PENDING: 'معلّق — بانتظار القبول', COMPLETED: 'مكتمل ✓' };
const HANDOVER_STATUS_CHIP: Record<string, string> = {
  PENDING: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300',
  COMPLETED: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
};

interface FullHandoverRow {
  id: number;
  shiftNumber: string;
  shiftName: string;
  handoverNumber: string;
  handoverDate: string;
  outgoingName: string;
  incomingName: string | null;
  managerApproverName: string | null;
  signoffMode: string;
  baseCurrency: string;
  totalExpected: number;
  totalCounted: number;
  totalDiscrepancy: number;
  hasDiscrepancy: boolean;
  discrepancyReason: string;
  createdAt: string;
}

interface ShiftsPageProps {
  lang: Lang;
  user: UserSession;
  property: HotelProperty | null;
  refreshSignal: number;
  onNavigate: (route: 'frontdesk' | 'approvals' | 'dashboard') => void;
}

export const ShiftsPage: React.FC<ShiftsPageProps> = ({ lang, user, property, refreshSignal, onNavigate }) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const perms = new Set(user.permissions);
  const canOpen = perms.has('shifts.open');
  const canReceive = perms.has('shifts.receive');
  const todayStr = cairoToday();

  const [current, setCurrent] = useState<ShiftListRow | null>(null);
  const [currentEnv, setCurrentEnv] = useState<EnvelopeData | null>(null);
  const [shifts, setShifts] = useState<ShiftListRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const pageSize = 10;
  const [statusFilter, setStatusFilter] = useState('');
  const [dateFilter, setDateFilter] = useState('');
  const [nameFilter, setNameFilter] = useState('');
  const [recon, setRecon] = useState<ReconData | null>(null);
  const [reconDate, setReconDate] = useState(todayStr);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [envelopeShiftId, setEnvelopeShiftId] = useState<number | null>(null);
  const [openForm, setOpenForm] = useState(false);
  const [openName, setOpenName] = useState('MORNING');
  const [openCash, setOpenCash] = useState('');
  const [closeForm, setCloseForm] = useState(false);
  const [closeCash, setCloseCash] = useState('');
  const [closeNotes, setCloseNotes] = useState('');
  // Old OPEN shifts (program item 20, GAP §20): shifts from earlier
  // days left open — at most one can exist (openShift refuses while
  // ANY shift is OPEN), but the list form keeps the endpoint honest.
  const [oldOpen, setOldOpen] = useState<ShiftListRow[]>([]);
  const [closeOldForm, setCloseOldForm] = useState(false);
  const [closeOldCash, setCloseOldCash] = useState<Record<number, string>>({});
  const [closeOldNotes, setCloseOldNotes] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  // Custody handover ledger (migration 045).
  const [handovers, setHandovers] = useState<HandoverRow[]>([]);
  const [handoverForm, setHandoverForm] = useState(false);
  // Complete shift handover (migration 067): modal + manager history.
  const [fullHandoverForm, setFullHandoverForm] = useState(false);
  const [fullHandovers, setFullHandovers] = useState<FullHandoverRow[]>([]);
  const [fullTotal, setFullTotal] = useState(0);
  const [fullPage, setFullPage] = useState(1);
  const [fullDate, setFullDate] = useState('');
  const [fullUserId, setFullUserId] = useState('');
  const [fullOnlyDisc, setFullOnlyDisc] = useState(false);
  const [fullEmployees, setFullEmployees] = useState<Array<{ id: number; full_name: string }>>([]);
  const [snapshotView, setSnapshotView] = useState<HandoverSnapshot | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [curRes, listRes, recRes, openRes] = await Promise.all([
        apiFetch<{ shift: ShiftListRow | null }>('/api/shifts/current'),
        apiFetch<{ shifts: ShiftListRow[]; total: number; page: number; pageSize: number }>(
          `/api/shifts?page=${page}&pageSize=${pageSize}${statusFilter ? `&status=${statusFilter}` : ''}${dateFilter ? `&date=${dateFilter}` : ''}${nameFilter ? `&shiftName=${nameFilter}` : ''}`
        ),
        apiFetch<ReconData>(`/api/shifts/reconciliation?date=${reconDate}`),
        apiFetch<{ shifts: ShiftListRow[] }>('/api/shifts?status=OPEN&pageSize=50')
      ]);
      setCurrent(curRes.shift);
      setShifts(listRes.shifts || []);
      setTotal(listRes.total || 0);
      setRecon(recRes);
      // Old OPEN shifts = open shifts whose date is before today.
      // Today's OPEN shift is never closed from here.
      setOldOpen((openRes.shifts || []).filter((s) => s.shift_date < todayStr));
      // Live pending totals for the current shift (envelope, if any).
      if (curRes.shift) {
        try {
          const env = await apiFetch<EnvelopeData>(`/api/shifts/${curRes.shift.id}`);
          setCurrentEnv(env);
        } catch {
          setCurrentEnv(null);
        }
      } else {
        setCurrentEnv(null);
      }
    } catch (e: unknown) {
      setError(errMessage(e));
    } finally {
      setLoading(false);
    }
  }, [page, statusFilter, dateFilter, nameFilter, reconDate]);

  useEffect(() => {
    void load();
  }, [load, refreshSignal]);

  const loadHandovers = useCallback(async () => {
    try {
      const res = await apiFetch<{ handovers: HandoverRow[]; total: number }>(
        current ? `/api/shifts/handovers?shiftId=${current.id}&pageSize=10` : '/api/shifts/handovers?pageSize=10'
      );
      setHandovers(res.handovers || []);
    } catch {
      setHandovers([]);
    }
  }, [current]);

  useEffect(() => {
    void loadHandovers();
  }, [loadHandovers, refreshSignal]);

  const loadFullHandovers = useCallback(async () => {
    try {
      const qs = new URLSearchParams({ page: String(fullPage), pageSize: '10' });
      if (fullDate) qs.set('date', fullDate);
      if (fullUserId) qs.set('userId', fullUserId);
      if (fullOnlyDisc) qs.set('onlyDiscrepancy', '1');
      const res = await apiFetch<{ handovers: FullHandoverRow[]; total: number }>(
        `/api/shifts/full-handovers?${qs.toString()}`
      );
      setFullHandovers(res.handovers || []);
      setFullTotal(res.total || 0);
    } catch {
      setFullHandovers([]);
      setFullTotal(0);
    }
  }, [fullPage, fullDate, fullUserId, fullOnlyDisc]);

  useEffect(() => {
    void loadFullHandovers();
  }, [loadFullHandovers, refreshSignal]);

  useEffect(() => {
    apiFetch<{ employees: Array<{ id: number; full_name: string }> }>('/api/shifts/employees')
      .then((res) => setFullEmployees(res.employees || []))
      .catch(() => setFullEmployees([]));
  }, []);

  const openSnapshot = async (id: number) => {
    try {
      const res = await apiFetch<{ snapshot: HandoverSnapshot }>(`/api/shifts/full-handovers/${id}`);
      setSnapshotView(res.snapshot);
    } catch (e: unknown) {
      setMsg(errMessage(e));
    }
  };

  const acceptHandover = async (handoverId: number) => {
    setBusy(true);
    try {
      await apiFetch(`/api/shifts/handovers/${handoverId}/accept`, { method: 'POST', idempotent: true, body: JSON.stringify({}) });
      setMsg(ar ? 'تم قبول تسليم العهدة — العهدة الآن باسم المستلم' : 'Custody handover accepted — the custody is now in the recipient’s name');
      await loadHandovers();
    } catch (e: unknown) {
      setMsg(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  const submitOpen = async () => {
    const counted = Number(openCash);
    if (!Number.isFinite(counted) || counted < 0) {
      setMsg(ar ? 'أدخل النقدية المعدودة عند الفتح (رقم صحيح)' : 'Enter the counted opening cash (a number)');
      return;
    }
    setBusy(true);
    try {
      await apiFetch('/api/shifts/open', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({ shiftName: openName, openingCashCounted: counted })
      });
      setOpenForm(false);
      setOpenCash('');
      setMsg(ar ? 'تم فتح الوردية — كل عملية تُسجَّل الآن تبقى معلّقة حتى يستلمها المدير' : 'Shift opened — every operation recorded now stays pending until the manager receives it');
      await load();
    } catch (e: unknown) {
      setMsg(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const submitClose = async () => {
    if (!current) return;
    const counted = Number(closeCash);
    if (!Number.isFinite(counted) || counted < 0) {
      setMsg(ar ? 'أدخل النقدية المعدودة عند الإغلاق (رقم صحيح)' : 'Enter the counted closing cash (a number)');
      return;
    }
    setBusy(true);
    try {
      await apiFetch(`/api/shifts/${current.id}/close`, {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({ countedCash: counted, ledgerNotes: closeNotes.trim() || undefined })
      });
      setCloseForm(false);
      setCloseCash('');
      setCloseNotes('');
      setMsg(ar ? 'أُغلقت الوردية — افتح الظرف لمراجعة العمليات واستلامها' : 'Shift closed — open the envelope to review and receive the operations');
      await load();
    } catch (e: unknown) {
      setMsg(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const pendingOps = currentEnv?.operations.filter((o) => o.status === 'PENDING') || [];
  const pendingTotal = pendingOps.reduce((s, o) => s + (o.direction === 'OUTBOUND' ? -Number(o.amount || 0) : Number(o.amount || 0)), 0);

  // Close old shifts (program item 20): each old OPEN shift goes
  // through the SAME close path as the single close button — counted
  // drawer cash per shift, envelope snapshot, variance, audit.
  const submitCloseOld = async () => {
    if (oldOpen.length === 0) return;
    const closes: Array<{ shiftId: number; countedCash: number; ledgerNotes?: string }> = [];
    for (const s of oldOpen) {
      const counted = Number(closeOldCash[s.id] ?? '');
      if (!Number.isFinite(counted) || counted < 0) {
        setMsg(ar ? `أدخل النقدية المعدودة لوردية ${s.shift_number} (رقم صحيح)` : `Enter the counted cash for shift ${s.shift_number} (a number)`);
        return;
      }
      const notes = (closeOldNotes[s.id] || '').trim();
      closes.push({ shiftId: s.id, countedCash: counted, ...(notes ? { ledgerNotes: notes } : {}) });
    }
    setBusy(true);
    try {
      const res = await apiFetch<{ ok: boolean; closed: Array<{ shiftNumber: string; expectedCash: number; countedCash: number; variance: number }> }>(
        '/api/shifts/close-old',
        { method: 'POST', body: JSON.stringify({ closes }) }
      );
      setCloseOldForm(false);
      setCloseOldCash({});
      setCloseOldNotes({});
      const summary = res.closed.map((c) => `${c.shiftNumber}: ${ar ? 'المتوقع' : 'exp.'} ${fmtMoney(c.expectedCash, cur)} / ${ar ? 'المعدود' : 'counted'} ${fmtMoney(c.countedCash, cur)}${Number(c.variance) !== 0 ? ` / ${ar ? 'الفرق' : 'diff.'} ${fmtMoney(c.variance, cur)}` : ''}`).join(' • ');
      setMsg(ar ? `أُغلقت ${res.closed.length} وردية قديمة — ${summary}` : `Closed ${res.closed.length} old shift(s) — ${summary}`);
      await load();
    } catch (e: unknown) {
      setMsg(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="h-full flex flex-col gap-2 p-2 md:p-3 text-xs overflow-y-auto lg:overflow-hidden">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <div className="p-2 rounded-xl bg-[#0d2a45] text-amber-400">
            <Clock3 className="w-5 h-5" />
          </div>
          <div>
            <h2 className="font-black text-base text-slate-900 dark:text-white">{ar ? 'الورديات — درج الاستقبال ← الخزينة الرئيسية' : 'Shifts — Front-Desk Drawer → Main Treasury'}</h2>
          <HelpTip text={HELP.shifts} />
            <p className="text-[11px] text-slate-500">
              {ar ? 'كل عملية تبقى معلّقة حتى يستلمها المدير في الظرف الرقمي — العجز لا يُمتص أبداً، بل يُرحَّل قيداً.' : 'Every operation stays pending until the manager receives it in the digital envelope — a shortage is never absorbed, it is posted as a journal.'}
            </p>
          </div>
        </div>
        <div className="flex gap-2">
          {canOpen && oldOpen.length > 0 && (
            <button onClick={() => setCloseOldForm(true)} className="px-3 py-2 rounded-xl bg-amber-500 text-slate-950 font-extrabold cursor-pointer">
              {ar ? `إغلاق ورديات قديمة (${oldOpen.length})` : `Close Old Shifts (${oldOpen.length})`}
            </button>
          )}
          {canOpen && (!current || current.status !== 'OPEN') && (
            <button onClick={() => setOpenForm(true)} className="px-3 py-2 rounded-xl bg-[#0d2a45] text-white font-extrabold cursor-pointer">
              {ar ? '＋ فتح وردية' : '+ Open Shift'}
            </button>
          )}
        </div>
      </div>

      {error && <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 font-semibold">{error}</div>}
      {msg && (
        <div className="p-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 font-semibold flex items-center justify-between gap-2">
          <span>{msg}</span>
          <button onClick={() => setMsg('')} className="cursor-pointer text-slate-400"><X className="w-4 h-4" /></button>
        </div>
      )}

      {loading && !current && <div className="text-slate-500 font-bold">{ar ? 'جاري التحميل...' : 'Loading...'}</div>}

      {/* Current shift card */}
      {current && (
        <div className="p-3 rounded-xl border-2 border-[#0d2a45]/20 bg-white dark:bg-slate-900 shadow-sm flex flex-wrap items-center gap-x-6 gap-y-2">
          <div>
            <div className="text-slate-500 font-bold text-[11px]">{ar ? 'الوردية الحالية' : 'Current shift'}</div>
            <div className="font-black text-sm">
              {current.shift_number} • {ar ? SHIFT_NAME_AR[current.shift_name] || current.shift_name : current.shift_name} • {current.shift_date}
              <span className={`ms-2 px-2 py-0.5 rounded-full text-[11px] font-bold ${STATUS_CHIP[current.status] || ''}`}>
                {ar ? STATUS_AR[current.status] || current.status : current.status}
              </span>
            </div>
            <div className="text-[11px] text-slate-500">
              {current.opened_by_name ? `${ar ? 'فتحها' : 'Opened by'} ${current.opened_by_name} • ${String(current.opened_at).slice(0, 16).replace('T', ' ')}` : ''}
              {current.closed_at ? ` • ${ar ? 'أُغلقت' : 'Closed'} ${String(current.closed_at).slice(0, 16).replace('T', ' ')}` : ''}
            </div>
          </div>
          <div>
            <div className="text-slate-500 font-bold text-[11px]">{ar ? 'نقدية الفتح' : 'Opening cash'}</div>
            <div className="font-black text-sm">{fmtMoney(current.opening_cash_counted, cur)}</div>
            <div className="text-[11px] text-slate-400">{ar ? 'النظام:' : 'System:'} {fmtMoney(current.opening_cash_system, cur)}</div>
          </div>
          {current.status === 'CLOSED' && (
            <>
              <div>
                <div className="text-slate-500 font-bold text-[11px]">{ar ? 'المتوقع / المعدود' : 'Expected / counted'}</div>
                <div className="font-black text-sm">{fmtMoney(current.expected_cash ?? 0, cur)} / {fmtMoney(current.counted_cash ?? 0, cur)}</div>
                <div className={`text-[11px] font-bold ${Number(current.variance || 0) === 0 ? 'text-emerald-600' : Number(current.variance || 0) < 0 ? 'text-rose-600' : 'text-amber-600'}`}>
                  {Number(current.variance || 0) === 0
                    ? (ar ? 'مطابق ✓' : 'Balanced ✓')
                    : (ar ? `الفرق: ${Number(current.variance || 0) > 0 ? '+' : ''}${fmtMoney(current.variance || 0, cur)}` : `Difference: ${fmtMoney(current.variance || 0, cur)}`)}
                </div>
              </div>
              {canOpen && (
                <button
                  onClick={() => setFullHandoverForm(true)}
                  className="px-4 py-2.5 rounded-xl bg-amber-500 text-slate-950 font-extrabold cursor-pointer"
                >
                  تسليم الوردية الكامل
                </button>
              )}
              {canReceive && (
                <button
                  onClick={() => setEnvelopeShiftId(current.id)}
                  className="px-4 py-2.5 rounded-xl bg-[#0d2a45] text-white font-extrabold cursor-pointer"
                >
                  {ar ? 'فتح الظرف واستلام الوردية' : 'Open Envelope & Receive Shift'}
                </button>
              )}
            </>
          )}
          {current.status === 'OPEN' && (
            <>
              <div>
                <div className="text-slate-500 font-bold text-[11px]">{ar ? 'عمليات معلّقة الآن' : 'Pending now'}</div>
                <div className="font-black text-sm">{pendingOps.length} {ar ? 'عملية' : 'ops'} • {fmtMoney(pendingTotal, cur)}</div>
                <div className="text-[11px] text-slate-400">
                  {currentEnv ? currentEnv.breakdown.buckets.map((b) => `${ar ? b.labelAr : b.labelEn}: ${fmtMoney(b.pending, b.currency)}`).join(' • ') : '—'}
                </div>
              </div>
              <div className="flex gap-1.5">
                <button onClick={() => setEnvelopeShiftId(current.id)} className="px-3 py-2 rounded-xl border-2 border-[#0d2a45] font-extrabold cursor-pointer">
                  {ar ? 'عرض الظرف' : 'View Envelope'}
                </button>
                {canOpen && (
                  <button onClick={() => setHandoverForm(true)} className="px-3 py-2 rounded-xl bg-[#0d2a45] text-white font-extrabold cursor-pointer flex items-center gap-1">
                    <HandCoins className="w-4 h-4" />
                    {ar ? 'تسليم عهدة' : 'Hand Over Custody'}
                  </button>
                )}
                {canOpen && (
                  <button onClick={() => setFullHandoverForm(true)} className="px-3 py-2 rounded-xl bg-amber-500 text-slate-950 font-extrabold cursor-pointer flex items-center gap-1">
                    <HandCoins className="w-4 h-4" />
                    تسليم الوردية الكامل
                  </button>
                )}
                {canOpen && (
                  <button onClick={() => setCloseForm(true)} className="px-3 py-2 rounded-xl border-2 border-amber-500 font-extrabold cursor-pointer">
                    {ar ? 'إغلاق الوردية (عدّ الدرج)' : 'Close Shift (count drawer)'}
                  </button>
                )}
              </div>
            </>
          )}
          {['RECEIVED', 'PARTIALLY_RECEIVED', 'RECEIVED_WITH_SHORTAGE', 'RECEIVED_WITH_OVERAGE'].includes(current.status) && (
            <>
              <div className="text-[11px] text-slate-500">
                {current.received_by_name ? `${ar ? 'استلمها' : 'Received by'} ${current.received_by_name}` : ''}
                {current.received_at ? ` • ${String(current.received_at).slice(0, 16).replace('T', ' ')}` : ''}
              </div>
              <button onClick={() => setEnvelopeShiftId(current.id)} className="px-3 py-2 rounded-xl border-2 font-extrabold cursor-pointer">
                {ar ? 'عرض الظرف (للمراجعة)' : 'View Envelope (review)'}
              </button>
            </>
          )}
        </div>
      )}
      {!current && !loading && (
        <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-500 font-semibold">
          {ar ? 'لا توجد وردية بعد — افتح أول وردية لتبدأ تسجيل عمليات الاستقبال.' : 'No shift yet — open the first shift to start recording front-desk operations.'}
        </div>
      )}

      {/* Daily per-method reconciliation strip */}
      <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
          <div className="font-extrabold">{ar ? 'مطابقة يومية حسب طريقة الدفع' : 'Daily reconciliation by payment method'}</div>
          <input
            type="date"
            value={reconDate}
            onChange={(e) => setReconDate(e.target.value || todayStr)}
            className="px-2 py-1 rounded-lg border bg-white dark:bg-slate-800 text-xs"
          />
        </div>
        {recon && recon.mismatches.length > 0 && (
          <div className="mb-2 p-2.5 rounded-xl bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 font-semibold space-y-1">
            {recon.mismatches.map((m, i) => (
              <div key={i} className="flex items-start gap-1.5">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{ar ? m.messageAr : m.messageEn}</span>
              </div>
            ))}
          </div>
        )}
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-2">
          {(recon?.buckets || []).map((b) => (
            <div key={b.key} className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/60">
              <div className="font-extrabold">{ar ? b.labelAr : b.labelEn}</div>
              <div className="text-[11px] space-y-0.5">
                <div className="flex justify-between"><span className="text-slate-500">{ar ? 'تحصيل' : 'In'}</span><b className="text-emerald-600">{fmtMoney(b.in, b.currency)}</b></div>
                <div className="flex justify-between"><span className="text-slate-500">{ar ? 'مصروف' : 'Out'}</span><b className="text-rose-600">{fmtMoney(b.out, b.currency)}</b></div>
                <div className="flex justify-between"><span className="text-slate-500">{ar ? 'الصافي' : 'Net'}</span><b>{fmtMoney(b.net, b.currency)}</b></div>
                <div className="flex justify-between text-slate-400"><span>{ar ? 'مُرحَّل' : 'Posted'} {fmtMoney(b.posted, b.currency)}</span><span>{ar ? 'معلّق' : 'Pending'} {fmtMoney(b.pending, b.currency)}</span></div>
              </div>
            </div>
          ))}
          {(!recon || recon.buckets.length === 0) && (
            <div className="col-span-full text-slate-500 font-semibold">{ar ? 'لا توجد حركات في هذا اليوم بعد.' : 'No movements on this day yet.'}</div>
          )}
        </div>
        {recon && recon.mismatches.length === 0 && recon.buckets.length > 0 && (
          <div className="mt-2 text-[11px] font-semibold text-emerald-600 flex items-center gap-1">
            <CheckCircle2 className="w-3.5 h-3.5" />
            {ar ? 'لا توجد فروقات: كل طريقة مطابقة لحاويتها.' : 'No mismatches: every method matches its container.'}
          </div>
        )}
      </div>

      {/* Custody ledger (سجل العهدة) — migration 045 */}
      <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
          <div className="font-extrabold flex items-center gap-1.5">
            <HandCoins className="w-4 h-4 text-amber-500" />
            {ar ? 'سجل العهدة — تسليم صريح لموظف محدد' : 'Custody ledger — explicit handover to a named employee'}
          </div>
          <div className="text-[11px] text-slate-500 font-semibold">
            {ar ? 'تسليم تشغيلي فقط: لا ينشئ قيداً محاسبياً ولا يغيّر أي رصيد — والقبول من المستلم المسمّى أو تأكيد مدير.' : 'Operational only: no journal entry, no balance change — acceptance by the named recipient or a manager confirm.'}
          </div>
        </div>
        {handovers.length === 0 ? (
          <div className="text-slate-500 font-semibold">{ar ? 'لا توجد تسليمات عهدة بعد — سلّم العهدة من بطاقة الوردية المفتوحة.' : 'No custody handovers yet — hand over custody from the open shift card.'}</div>
        ) : (
          <div className="space-y-1.5">
            {handovers.map((h) => (
              <div key={h.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 p-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-800/30">
                <div className="min-w-[220px]">
                  <div className="font-bold">{ar ? `من ${h.from_user_name} إلى ${h.to_user_name}` : `${h.from_user_name} → ${h.to_user_name}`}</div>
                  <div className="text-[11px] text-slate-500">{h.shift_number} • {String(h.created_at).slice(0, 16).replace('T', ' ')}{h.note ? ` • ${h.note}` : ''}</div>
                </div>
                <div className="font-black text-sm">{fmtMoney(h.amount, h.currency)} <span className="text-[11px] font-semibold text-slate-500">{h.container_name_ar} ({h.container_code})</span></div>
                <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${HANDOVER_STATUS_CHIP[h.status] || ''}`}>
                  {ar ? HANDOVER_STATUS_AR[h.status] || h.status : h.status}
                </span>
                {h.status === 'COMPLETED' && h.accepted_by_name && (
                  <div className="text-[11px] text-slate-500">{ar ? 'قبلها' : 'Accepted by'} {h.accepted_by_name}{h.accepted_at ? ` • ${String(h.accepted_at).slice(0, 16).replace('T', ' ')}` : ''}</div>
                )}
                {h.status === 'PENDING' && (user.id === h.to_user_id || canReceive) && (
                  <button
                    onClick={() => acceptHandover(h.id)}
                    disabled={busy}
                    className="ms-auto px-3 py-1.5 rounded-lg bg-emerald-600 text-white font-bold text-[11px] cursor-pointer disabled:opacity-40"
                  >
                    {user.id === h.to_user_id
                      ? (ar ? 'قبول العهدة' : 'Accept Custody')
                      : (ar ? 'تأكيد مدير — قبول نيابةً عنه' : 'Manager confirm — accept on their behalf')}
                  </button>
                )}
                {h.status === 'PENDING' && user.id !== h.to_user_id && !canReceive && (
                  <div className="ms-auto text-[11px] text-slate-400 font-semibold">{ar ? 'بانتظار قبول المستلم' : 'Awaiting the recipient’s acceptance'}</div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>


      {/* Complete shift handover history (سجل تسليمات الورديات) — 067.
          Manager (shifts.receive) sees all; reception sees own only
          (server-scoped). Discrepancy rows are highlighted. */}
      <div className="p-3 rounded-xl border-2 border-[#0d2a45]/20 bg-white dark:bg-slate-900">
        <div className="flex flex-wrap items-center gap-2 mb-2">
          <div className="font-extrabold flex items-center gap-1.5">
            <HandCoins className="w-4 h-4 text-amber-500" />
            سجل تسليمات الورديات
            <HelpTip text={HELP.shiftHandover} />
          </div>
          <input
            type="date"
            value={fullDate}
            onChange={(e) => { setFullDate(e.target.value); setFullPage(1); }}
            className="px-2 py-1 rounded-lg border bg-white dark:bg-slate-800 text-xs"
          />
          <select
            value={fullUserId}
            onChange={(e) => { setFullUserId(e.target.value); setFullPage(1); }}
            className="px-2 py-1 rounded-lg border bg-white dark:bg-slate-800 text-xs"
          >
            <option value="">كل الموظفين</option>
            {fullEmployees.map((e) => (
              <option key={e.id} value={e.id}>{e.full_name}</option>
            ))}
          </select>
          <label className="flex items-center gap-1 font-bold cursor-pointer">
            <input
              type="checkbox"
              checked={fullOnlyDisc}
              onChange={(e) => { setFullOnlyDisc(e.target.checked); setFullPage(1); }}
            />
            اللي فيها فرق بس
          </label>
          <span className="text-[11px] text-slate-500 font-semibold">
            {canReceive ? 'أنت شايف كل التسليمات' : 'أنت شايف تسليماتك بس'}
          </span>
        </div>
        {fullHandovers.length === 0 ? (
          <div className="text-slate-500 font-semibold">لا توجد تسليمات ورديات مطابقة — التسليم الكامل من بطاقة الوردية المفتوحة فوق.</div>
        ) : (
          <div className="space-y-1.5">
            {fullHandovers.map((h) => (
              <div
                key={h.id}
                className={`flex flex-wrap items-center gap-x-4 gap-y-1 p-2 rounded-xl border ${
                  h.hasDiscrepancy
                    ? 'border-rose-300 bg-rose-50 dark:bg-rose-900/20'
                    : 'border-slate-200 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-800/30'
                }`}
              >
                <div className="min-w-[210px]">
                  <div className="font-bold">
                    {h.handoverNumber} • {SHIFT_NAME_AR[h.shiftName] || h.shiftName} ({h.shiftNumber}) • {h.handoverDate}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    من {h.outgoingName} ← إلى {h.incomingName || `اعتماد مدير: ${h.managerApproverName || '—'}`}
                  </div>
                </div>
                <div className="text-[11px] font-semibold">
                  المتوقع {fmtMoney(h.totalExpected, h.baseCurrency)} • المعدود {fmtMoney(h.totalCounted, h.baseCurrency)}
                </div>
                {h.hasDiscrepancy ? (
                  <span className="px-2 py-0.5 rounded-full bg-rose-100 text-rose-700 font-extrabold text-[11px]">
                    ⚠ فرق {fmtMoney(h.totalDiscrepancy, h.baseCurrency)}
                    {h.discrepancyReason ? ` — ${h.discrepancyReason}` : ''}
                  </span>
                ) : (
                  <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700 font-extrabold text-[11px]">مطابق ✓</span>
                )}
                <button
                  onClick={() => openSnapshot(h.id)}
                  className="ms-auto px-2.5 py-1.5 rounded-lg bg-[#0d2a45] text-white font-bold text-[11px] cursor-pointer"
                >
                  عرض اللقطة
                </button>
              </div>
            ))}
          </div>
        )}
        {fullTotal > 10 && (
          <div className="mt-2">
            <Pagination
              page={fullPage}
              totalPages={Math.max(1, Math.ceil(fullTotal / 10))}
              onPage={setFullPage}
              total={fullTotal}
              perPage={10}
              lang={lang}
            />
          </div>
        )}
      </div>

      {/* Shifts list */}
      <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 flex-1 flex flex-col min-h-0">
        <div className="flex flex-wrap items-center gap-2 mb-2">
          <div className="font-extrabold">{ar ? 'سجل الورديات' : 'Shift history'}</div>
          <select value={statusFilter} onChange={(e) => { setStatusFilter(e.target.value); setPage(1); }} className="px-2 py-1 rounded-lg border bg-white dark:bg-slate-800 text-xs">
            <option value="">{ar ? 'كل الحالات' : 'All statuses'}</option>
            {Object.keys(STATUS_AR).map((s) => (
              <option key={s} value={s}>{ar ? STATUS_AR[s] : s}</option>
            ))}
          </select>
          <select value={nameFilter} onChange={(e) => { setNameFilter(e.target.value); setPage(1); }} className="px-2 py-1 rounded-lg border bg-white dark:bg-slate-800 text-xs">
            <option value="">{ar ? 'كل الورديات' : 'All shifts'}</option>
            {Object.keys(SHIFT_NAME_AR).map((s) => (
              <option key={s} value={s}>{ar ? SHIFT_NAME_AR[s] : s}</option>
            ))}
          </select>
          <input
            type="date"
            value={dateFilter}
            onChange={(e) => { setDateFilter(e.target.value); setPage(1); }}
            className="px-2 py-1 rounded-lg border bg-white dark:bg-slate-800 text-xs"
          />
          {(statusFilter || dateFilter || nameFilter) && (
            <button onClick={() => { setStatusFilter(''); setDateFilter(''); setNameFilter(''); setPage(1); }} className="text-[11px] font-bold text-blue-600 hover:underline cursor-pointer">
              {ar ? 'مسح الفلاتر' : 'Clear filters'}
            </button>
          )}
        </div>
        {shifts.length === 0 ? (
          <div className="text-slate-500 font-semibold">{ar ? 'لا توجد ورديات مطابقة للفلاتر.' : 'No shifts match the filters.'}</div>
        ) : (
          <div className="space-y-1.5 overflow-y-auto">
            {shifts.map((s) => (
              <div key={s.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 p-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-800/30">
                <div className="min-w-[150px]">
                  <div className="font-mono font-bold">{s.shift_number}</div>
                  <div className="text-[11px] text-slate-500">{ar ? SHIFT_NAME_AR[s.shift_name] || s.shift_name : s.shift_name} • {s.shift_date}</div>
                </div>
                <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${STATUS_CHIP[s.status] || ''}`}>
                  {ar ? STATUS_AR[s.status] || s.status : s.status}
                </span>
                <div className="text-[11px] text-slate-500">
                  {ar ? 'فتح:' : 'Opened:'} {fmtMoney(s.opening_cash_counted, cur)}
                  {s.counted_cash !== null && <> • {ar ? 'المتوقع:' : 'Expected:'} {fmtMoney(s.expected_cash ?? 0, cur)} • {ar ? 'المعدود:' : 'Counted:'} {fmtMoney(s.counted_cash, cur)}</>}
                  {s.variance !== null && Number(s.variance) !== 0 && (
                    <span className={`font-bold ${Number(s.variance) < 0 ? 'text-rose-600' : 'text-amber-600'}`}>
                      {' • '}{ar ? 'الفرق:' : 'Diff:'} {fmtMoney(s.variance, cur)}
                    </span>
                  )}
                </div>
                <div className="ms-auto flex gap-1.5">
                  <button onClick={() => setEnvelopeShiftId(s.id)} className="px-2.5 py-1.5 rounded-lg bg-[#0d2a45] text-white font-bold text-[11px] cursor-pointer">
                    {ar ? 'فتح الظرف' : 'Open Envelope'}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
        {totalPages > 1 && (
          <div className="mt-2">
            <Pagination page={page} totalPages={totalPages} onPage={setPage} total={total} perPage={pageSize} lang={lang} />
          </div>
        )}
      </div>

      {/* Open shift popup */}
      {openForm && (
        <div className="fixed inset-0 bg-black/55 z-50 flex items-center justify-center p-4" onClick={() => setOpenForm(false)}>
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-sm p-5 space-y-3 shadow-2xl text-xs" onClick={(e) => e.stopPropagation()} dir={ar ? 'rtl' : 'ltr'}>
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-sm">{ar ? 'فتح وردية جديدة' : 'Open a new shift'}</h3>
              <button onClick={() => setOpenForm(false)} className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <div>
              <label className="label">{ar ? 'الوردية' : 'Shift'}</label>
              <select value={openName} onChange={(e) => setOpenName(e.target.value)} className="input">
                {Object.keys(SHIFT_NAME_AR).map((s) => (
                  <option key={s} value={s}>{ar ? SHIFT_NAME_AR[s] : s}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="label">{ar ? `النقدية المعدودة في الدرج عند الفتح (${cur})` : `Counted cash in the drawer at opening (${cur})`}</label>
              <input type="number" min={0} step="0.01" value={openCash} onChange={(e) => setOpenCash(e.target.value)} className="input font-bold" placeholder="0.00" />
              <div className="text-[11px] text-slate-500 mt-1">{ar ? 'قارنها مع نقدية النظام — أي فرق عند الفتح يظهر في الظرف.' : 'Compare it with the system cash — any opening difference shows in the envelope.'}</div>
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={() => setOpenForm(false)} className="btn-secondary text-xs">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button onClick={submitOpen} disabled={busy} className="btn-primary text-xs disabled:opacity-40">{busy ? '…' : (ar ? 'فتح الوردية' : 'Open Shift')}</button>
            </div>
          </div>
        </div>
      )}

      {/* Close old shifts popup (program item 20) */}
      {closeOldForm && oldOpen.length > 0 && (
        <div className="fixed inset-0 bg-black/55 z-50 flex items-center justify-center p-4" onClick={() => setCloseOldForm(false)}>
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-md p-5 space-y-3 shadow-2xl text-xs" onClick={(e) => e.stopPropagation()} dir={ar ? 'rtl' : 'ltr'}>
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-sm">{ar ? `إغلاق ورديات قديمة (${oldOpen.length}) — عدّ الدرج لكل وردية` : `Close old shifts (${oldOpen.length}) — count the drawer per shift`}</h3>
              <button onClick={() => setCloseOldForm(false)} className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <div className="text-[11px] text-slate-500 font-semibold">
              {ar
                ? 'كل وردية تُغلق بنفس مسار إغلاق الوردية العادي (ظرف رقمي + المتوقع مقابل المعدود + الفرق يُرحَّل عند الاستلام) — لا إغلاق صامت. وردية اليوم لا تُمسّ. إغلاق القديمة يفتح المجال لفتح وردية جديدة.'
                : 'Each shift closes through the same close path (digital envelope + expected vs counted + variance posted at receive) — never a silent close. Today’s shift is untouched. Closing the old ones unblocks opening a new shift.'}
            </div>
            <div className="space-y-2">
              {oldOpen.map((s) => (
                <div key={s.id} className="p-3 rounded-xl border border-slate-200 dark:border-slate-700 space-y-2">
                  <div className="font-extrabold">
                    {s.shift_number} • {ar ? SHIFT_NAME_AR[s.shift_name] || s.shift_name : s.shift_name} • {s.shift_date}
                    <span className="ms-2 text-[11px] font-semibold text-slate-500">
                      {s.opened_by_name ? `${ar ? 'فتحها' : 'Opened by'} ${s.opened_by_name}` : ''}
                    </span>
                  </div>
                  <div>
                    <label className="label">{ar ? `النقدية المعدودة فعلياً في الدرج (${cur})` : `Cash actually counted in the drawer (${cur})`}</label>
                    <input
                      type="number" min={0} step="0.01"
                      value={closeOldCash[s.id] ?? ''}
                      onChange={(e) => setCloseOldCash({ ...closeOldCash, [s.id]: e.target.value })}
                      className="input font-bold" placeholder="0.00"
                    />
                  </div>
                  <div>
                    <label className="label">{ar ? 'ملاحظات الدفتر (اختياري)' : 'Ledger notes (optional)'}</label>
                    <input
                      type="text"
                      value={closeOldNotes[s.id] ?? ''}
                      onChange={(e) => setCloseOldNotes({ ...closeOldNotes, [s.id]: e.target.value })}
                      className="input" placeholder={ar ? 'مثال: الدفتر: 20,450 نقدي' : 'e.g. Ledger: 20,450 cash'}
                    />
                  </div>
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={() => setCloseOldForm(false)} className="btn-secondary text-xs">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button onClick={submitCloseOld} disabled={busy} className="px-3 py-2 rounded-xl bg-amber-500 text-slate-950 font-extrabold text-xs disabled:opacity-40 cursor-pointer">
                {busy ? '…' : (ar ? `تأكيد — إغلاق ${oldOpen.length} وردية قديمة` : `Confirm — close ${oldOpen.length} old shift(s)`)}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Close shift popup */}
      {closeForm && current && (
        <div className="fixed inset-0 bg-black/55 z-50 flex items-center justify-center p-4" onClick={() => setCloseForm(false)}>
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-sm p-5 space-y-3 shadow-2xl text-xs" onClick={(e) => e.stopPropagation()} dir={ar ? 'rtl' : 'ltr'}>
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-sm">{ar ? `إغلاق وردية ${current.shift_number} — عدّ الدرج` : `Close shift ${current.shift_number} — count the drawer`}</h3>
              <button onClick={() => setCloseForm(false)} className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <div>
              <label className="label">{ar ? `النقدية المعدودة فعلياً في الدرج (${cur})` : `Cash actually counted in the drawer (${cur})`}</label>
              <input type="number" min={0} step="0.01" value={closeCash} onChange={(e) => setCloseCash(e.target.value)} className="input font-bold" placeholder="0.00" />
              <div className="text-[11px] text-slate-500 mt-1">{ar ? 'الفرق عن المتوقع يُرحَّل قيد عجز/زيادة عند الاستلام — لا يُمتص أبداً.' : 'The difference from expected posts as a shortage/overage journal at receive — never absorbed.'}</div>
              <div className="text-[11px] font-bold text-amber-600 dark:text-amber-400 mt-1">
                {ar ? '⚠ إغلاق الوردية لا يرحّل المعلق تلقائيًا — أي تسليم عهدة معلّق يبقى معلقًا في سجل العهدة حتى يقبله الموظف المستلم.' : '⚠ Closing the shift does not auto-carry pending items — any pending custody handover stays pending in the custody ledger until the recipient accepts it.'}
              </div>
            </div>
            <div>
              <label className="label">{ar ? 'ملاحظات الدفتر (اختياري)' : 'Ledger notes (optional)'}</label>
              <input type="text" value={closeNotes} onChange={(e) => setCloseNotes(e.target.value)} className="input" placeholder={ar ? 'مثال: الدفتر: 20,450 نقدي' : 'e.g. Ledger: 20,450 cash'} />
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={() => setCloseForm(false)} className="btn-secondary text-xs">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button onClick={submitClose} disabled={busy} className="btn-primary text-xs disabled:opacity-40">{busy ? '…' : (ar ? 'إغلاق الوردية' : 'Close Shift')}</button>
            </div>
          </div>
        </div>
      )}

      {/* Custody handover popup */}
      {handoverForm && current && (
        <CustodyHandoverModal
          lang={lang}
          currentUserId={user.id}
          shiftId={current.id}
          shiftNumber={current.shift_number}
          fdBoxCode={currentEnv?.fdBoxCode || 'CB-FD'}
          baseCurrency={cur}
          onClose={() => setHandoverForm(false)}
          onDone={() => {
            setMsg(ar ? 'تم تسليم العهدة — بانتظار قبول الموظف المستلم' : 'Custody handed over — awaiting the recipient’s acceptance');
            void loadHandovers();
          }}
        />
      )}


      {/* Complete shift handover popup (migration 067) */}
      {fullHandoverForm && current && (
        <ShiftHandoverModal
          currentUserId={user.id}
          shiftId={current.id}
          onClose={() => setFullHandoverForm(false)}
          onDone={() => {
            setMsg('تم تسليم الوردية الكامل وحفظ اللقطة في سجل تسليمات الورديات');
            void loadFullHandovers();
          }}
        />
      )}

      {/* Frozen handover snapshot popup */}
      {snapshotView && (
        <div className="fixed inset-0 bg-black/55 z-50 flex items-center justify-center p-3" onClick={() => setSnapshotView(null)}>
          <div
            className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-3xl p-4 shadow-2xl text-xs max-h-[94vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
            dir="rtl"
          >
            <div className="flex items-center justify-between mb-2 no-print">
              <div className="font-black text-sm">لقطة تسليم الوردية — ثابتة ما تتعدلش</div>
              <button onClick={() => setSnapshotView(null)} className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <HandoverSnapshotView snapshot={snapshotView} />
          </div>
        </div>
      )}

      {/* Envelope */}
      {envelopeShiftId !== null && (
        <EnvelopeModal
          lang={lang}
          user={user}
          shiftId={envelopeShiftId}
          onClose={() => setEnvelopeShiftId(null)}
          onDone={() => { void load(); }}
          onNavigate={(r) => { setEnvelopeShiftId(null); onNavigate(r); }}
        />
      )}
    </div>
  );
};
