// Today board — the reception shift view on the Reservations page.
// Reuses the Front Desk board API data (passed in as a prop — no
// duplicate computation). The four panels are calm by design: max 5
// rows each, quiet empty states, "view all" links instead of long lists.
//   1. Front Office Queue — waiting check-in / pending check-out /
//      checked-out guests still owing money (board data).
//   2. Housekeeping Summary — counts + the blocking-arrivals list from
//      the board's housekeeping object (the blocking strip already
//      exists on the housekeeping page; this is only a summary here).
//   3. Tasks & Work Orders — open housekeeping tasks today + open
//      maintenance tickets (their own endpoints, read-only here).
//   4. Recent Activities — latest audit-log rows.
// Quick Actions row: New Reservation, Room Rack (calendar), Housekeeping
// Dashboard — the three things a receptionist reaches for first.
import React, { useEffect, useState } from 'react';
import {
  Plus, CalendarDays, BedDouble, LogIn, LogOut, ClipboardList,
  Wrench, Activity, Clock, AlertTriangle, ArrowLeft, CheckCircle2
} from 'lucide-react';
import type { Lang, RouteKey } from '../../types';
import { apiFetch } from '../../lib/api';
import { fmtMoney } from '../../i18n';
import type { BoardData, FrontDeskStay } from '../../pages/frontdesk/types';
import type { BookingRow } from './BookingCard';
import { tentativeDeadlineLabel } from '../../lib/bookingConfirmation';

interface TodayBoardProps {
  lang: Lang;
  currency: string;
  board: BoardData | null;
  bookings: BookingRow[];
  refreshSignal: number;
  onNavigate?: (route: RouteKey) => void;
  onNewReservation: () => void;
  onOpenBooking: (bookingId: number) => void;
  onQueueFilter: (f: 'ARRIVALS' | 'DEPARTURES') => void;
}

interface HkTaskRow {
  id: number;
  room_number: string;
  task_type: string;
  status: string;
  priority: string;
  assigned_name: string | null;
  due_at: string | null;
}

interface TicketRow {
  id: number;
  ticket_number: string;
  room_number: string | null;
  category: string;
  priority: string;
  title: string;
  status: string;
  assigned_name: string | null;
}

interface ActivityRow {
  id: number;
  username: string;
  action: string;
  message_ar: string;
  entity_label: string | null;
  created_at: string;
}

const TASK_TYPE_AR: Record<string, string> = {
  CHECKOUT_CLEAN: 'تنظيف خروج', STAYOVER: 'تنظيف مقيم', DEEP_CLEAN: 'تنظيف عميق', INSPECTION: 'فحص', TURNOVER: 'تجهيز', TOUCH_UP: 'لمسات'
};
const TASK_STATUS_AR: Record<string, string> = {
  PENDING: 'بانتظار', IN_PROGRESS: 'قيد التنفيذ', SUBMITTED: 'مُرسلة', INSPECTED: 'مفحوصة', READY: 'جاهزة', NEEDS_RECLEAN: 'تحتاج إعادة تنظيف', ON_HOLD: 'معلقة', CANCELLED: 'ملغاة'
};
const TICKET_STATUS_AR: Record<string, string> = {
  OPEN: 'مفتوحة', IN_PROGRESS: 'قيد التنفيذ', COMPLETED: 'مكتملة', CANCELLED: 'ملغاة'
};

function Panel({
  title, icon, count, onViewAll, viewAllLabel, children
}: {
  title: string; icon: React.ReactNode; count?: number;
  onViewAll?: () => void; viewAllLabel?: string; children: React.ReactNode;
}) {
  return (
    <section className="min-h-0 flex flex-col bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden">
      <header className="flex items-center justify-between gap-2 px-3.5 py-2 border-b border-slate-100 dark:border-slate-800 shrink-0">
        <h3 className="text-[13px] font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
          {icon}
          {title}
          {typeof count === 'number' && (
            <span className="px-1.5 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-[10px] font-black">{count}</span>
          )}
        </h3>
        {onViewAll && (
          <button onClick={onViewAll} className="text-[11px] font-bold text-blue-600 hover:underline flex items-center gap-0.5 cursor-pointer">
            {viewAllLabel || 'عرض الكل'} <ArrowLeft className="w-3 h-3" />
          </button>
        )}
      </header>
      <div className="flex-1 min-h-0 overflow-hidden p-2 space-y-1.5">{children}</div>
    </section>
  );
}

// Guest-account rule (mirrors ExceptionsPanel / WorkLists): pending
// payments count as collected on the guest — never show balance_due as
// the guest's remaining. Server sends snake_case first, camelCase as a
// fallback; without the fields, guestDue falls back to
// max(0, balance_due − pending_amount).
interface DueFields {
  balance_due?: number;
  guest_due?: number;
  guestDue?: number;
  pending_amount?: number;
  pendingAmount?: number;
  pending_covered_due?: number;
  pendingCoveredDue?: number;
}

function guestDueOfRow(r: DueFields): { guestDue: number; pending: number } {
  const pendingTotal = r.pending_amount ?? r.pendingAmount ?? 0;
  const guestDue = typeof (r.guest_due ?? r.guestDue) === 'number'
    ? Math.max(0, (r.guest_due ?? r.guestDue) as number)
    : Math.max(0, (r.balance_due ?? 0) - pendingTotal);
  // What awaits confirmation is the COVERED part, not the raw pending
  // total — prefer pending_covered_due when the server sends it.
  const pending = (r.pending_covered_due ?? r.pendingCoveredDue ?? pendingTotal) > 0
    ? (r.pending_covered_due ?? r.pendingCoveredDue ?? pendingTotal)
    : Math.max(0, (r.balance_due ?? 0) - guestDue);
  return { guestDue, pending };
}

function QueueRow({
  room, guest, due, pending, pendingLabel, currency, onOpen
}: {
  room: string; guest: string; due?: number; pending?: number; pendingLabel?: string; currency?: string; onOpen: () => void;
}) {
  return (
    <button onClick={onOpen} className="w-full flex items-center justify-between gap-2 px-2 py-1 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800/60 text-start cursor-pointer">
      <span className="flex items-center gap-2 min-w-0">
        <span className="font-black text-slate-800 dark:text-slate-100">#{room}</span>
        <span className="text-xs text-slate-600 dark:text-slate-300 truncate">{guest}</span>
      </span>
      <span className="flex items-center gap-1 shrink-0">
        {typeof pending === 'number' && pending > 0.01 && (
          <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-100 dark:bg-amber-950 px-1.5 py-0.5 text-[10px] font-bold text-amber-700 dark:text-amber-300" title={pendingLabel}>
            <Clock className="w-3 h-3" /> {pendingLabel ? `${pendingLabel} ` : ''}{fmtMoney(pending, currency || 'EGP')}
          </span>
        )}
        {typeof due === 'number' && due > 0.01 && (
          <span className="text-[11px] font-bold text-rose-600 shrink-0">{fmtMoney(due, currency || 'EGP')}</span>
        )}
      </span>
    </button>
  );
}

export const TodayBoard: React.FC<TodayBoardProps> = ({
  lang, currency, board, bookings, refreshSignal, onNavigate, onNewReservation, onOpenBooking, onQueueFilter
}) => {
  const ar = lang === 'ar';
  const [tasks, setTasks] = useState<HkTaskRow[]>([]);
  const [tickets, setTickets] = useState<TicketRow[]>([]);
  const [activities, setActivities] = useState<ActivityRow[]>([]);

  useEffect(() => {
    let alive = true;
    const today = new Date().toISOString().slice(0, 10);
    Promise.allSettled([
      apiFetch<{ tasks: HkTaskRow[] }>(`/api/housekeeping/tasks?workDate=${today}`),
      apiFetch<{ tickets: TicketRow[] }>('/api/maintenance/tickets'),
      apiFetch<{ activities: ActivityRow[] }>('/api/frontdesk/recent-activities?limit=8')
    ]).then(([t, k, a]) => {
      if (!alive) return;
      if (t.status === 'fulfilled') {
        setTasks((t.value.tasks || []).filter((x) => x.status !== 'DONE' && x.status !== 'CANCELLED').slice(0, 4));
      }
      if (k.status === 'fulfilled') {
        setTickets((k.value.tickets || []).filter((x) => !['COMPLETED', 'CANCELLED'].includes(x.status)).slice(0, 4));
      }
      if (a.status === 'fulfilled') setActivities(a.value.activities || []);
    });
    return () => { alive = false; };
  }, [refreshSignal]);

  const waitingCheckIn = (board?.arrivals || []).filter((s) => s.status === 'CONFIRMED');
  const tentativeArrivals = board?.tentativeArrivals || [];
  const pendingCheckOut = (board?.departures || []).filter((s) => s.status === 'CHECKED_IN');
  const withBalance = board?.checkedOutWithBalance || [];
  // Strip shows the FIRST checked-out row only — resolve its guest due
  // with the same rule as the rows below (pending counts as collected).
  const firstCheckedOut = withBalance.length > 0 ? guestDueOfRow(withBalance[0]) : null;
  const firstCheckedOutPendingOnly = firstCheckedOut !== null
    && firstCheckedOut.guestDue <= 0.01
    && (withBalance[0].balance_due > 0.01 || firstCheckedOut.pending > 0);
  const hk = board?.housekeeping;
  const blocking = hk?.blockingList || [];
  const queueTotal = waitingCheckIn.length + pendingCheckOut.length + withBalance.length;
  // Board stay rows carry only the booking number — resolve it to the
  // booking id through the list the parent already loaded.
  const openStayBooking = (s: FrontDeskStay) => {
    const b = bookings.find((x) => x.booking_number === s.booking_number);
    if (b) onOpenBooking(b.id);
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-3 overflow-hidden">
      {/* Quick Actions — the three things a receptionist reaches for first */}
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <button onClick={onNewReservation} className="btn-primary text-xs flex items-center gap-1.5 shadow-sm">
          <Plus className="w-4 h-4" /> {ar ? 'حجز جديد' : 'New Reservation'}
        </button>
        {onNavigate && (
          <>
            <button onClick={() => onNavigate('calendar')} className="btn-secondary text-xs flex items-center gap-1.5">
              <CalendarDays className="w-4 h-4 text-blue-500" /> {ar ? 'مخطط الغرف (Room Rack)' : 'Room Rack'}
            </button>
            <button onClick={() => onNavigate('housekeeping')} className="btn-secondary text-xs flex items-center gap-1.5">
              <BedDouble className="w-4 h-4 text-emerald-500" /> {ar ? 'لوحة التدبير المنزلي' : 'Housekeeping Dashboard'}
            </button>
          </>
        )}
        <span className="ms-auto text-[11px] text-slate-400 font-semibold">
          {board?.today || new Date().toISOString().slice(0, 10)}
        </span>
      </div>

      {/* 2x2 calm panels — max 5 rows each, no internal scroll */}
      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-2 gap-3 overflow-hidden">
        {/* Front Office Queue */}
        <Panel
          title={ar ? 'طابور الاستقبال' : 'Front Office Queue'}
          icon={<LogIn className="w-4 h-4 text-blue-600" />}
          count={queueTotal}
          onViewAll={() => onQueueFilter('ARRIVALS')}
          viewAllLabel={ar ? 'كل الوصول' : 'All arrivals'}
        >
          <div className="space-y-1">
            <div className="text-[11px] font-bold text-slate-500 flex items-center gap-1">
              <LogIn className="w-3 h-3 text-emerald-600" /> {ar ? 'بانتظار تسجيل الوصول' : 'Waiting check-in'} ({waitingCheckIn.length})
            </div>
            {waitingCheckIn.length === 0 ? (
              <p className="text-[11px] text-slate-400 px-2">{ar ? 'لا أحد بانتظار الوصول الآن.' : 'No arrivals waiting.'}</p>
            ) : waitingCheckIn.slice(0, 2).map((s) => {
              const d = guestDueOfRow(s);
              return <QueueRow key={s.id} room={s.room_number} guest={s.full_name_ar || s.full_name} due={d.guestDue} pending={d.pending} pendingLabel={ar ? 'معلّق' : 'Pending'} currency={s.balance_currency || currency} onOpen={() => openStayBooking(s)} />;
            })}
          </div>
          {tentativeArrivals.length > 0 && (
            <div className="space-y-1 border-t border-slate-100 dark:border-slate-800 pt-1.5">
              <div className="text-[11px] font-bold text-amber-700 dark:text-amber-300 flex items-center gap-1">
                <Clock className="w-3 h-3" /> {ar ? 'قيد الانتظار — يحتاج تأكيدًا' : 'Tentative — needs confirmation'} ({tentativeArrivals.length})
              </div>
              {tentativeArrivals.slice(0, 2).map((s) => (
                <button key={s.id} onClick={() => openStayBooking(s)} className="w-full flex items-center justify-between gap-2 px-2 py-1 rounded-lg bg-amber-50 dark:bg-amber-950/40 hover:bg-amber-100 dark:hover:bg-amber-900/40 text-start cursor-pointer">
                  <span className="flex items-center gap-2 min-w-0">
                    <span className="font-black text-slate-800 dark:text-slate-100">#{s.room_number}</span>
                    <span className="text-xs text-slate-600 dark:text-slate-300 truncate">{s.full_name_ar || s.full_name}</span>
                    <span className="px-1.5 py-0.5 rounded-full bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300 text-[10px] font-extrabold shrink-0">{ar ? 'قيد الانتظار' : 'Tentative'}</span>
                  </span>
                  {s.tentative_deadline_at && (
                    <span className="text-[10px] font-bold text-amber-700 dark:text-amber-300 shrink-0">
                      {ar ? `ينتهي التأكيد: ${tentativeDeadlineLabel(s.tentative_deadline_at)}` : `Confirm by: ${tentativeDeadlineLabel(s.tentative_deadline_at)}`}
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
          <div className="space-y-1 border-t border-slate-100 dark:border-slate-800 pt-1.5">
            <div className="text-[11px] font-bold text-slate-500 flex items-center gap-1">
              <LogOut className="w-3 h-3 text-amber-600" /> {ar ? 'بانتظار تسجيل المغادرة' : 'Pending check-out'} ({pendingCheckOut.length})
            </div>
            {pendingCheckOut.length === 0 ? (
              <p className="text-[11px] text-slate-400 px-2">{ar ? 'لا أحد بانتظار المغادرة الآن.' : 'No check-outs pending.'}</p>
            ) : pendingCheckOut.slice(0, 2).map((s) => {
              const d = guestDueOfRow(s);
              return <QueueRow key={s.id} room={s.room_number} guest={s.full_name_ar || s.full_name} due={d.guestDue} pending={d.pending} pendingLabel={ar ? 'معلّق' : 'Pending'} currency={s.balance_currency || currency} onOpen={() => openStayBooking(s)} />;
            })}
          </div>
          {withBalance.length > 0 && firstCheckedOut && (
            <div className={`rounded-lg px-2 py-1 flex items-center gap-2 ${firstCheckedOutPendingOnly ? 'bg-amber-50 dark:bg-amber-900/20 border border-amber-100 dark:border-amber-900/40' : 'bg-rose-50 dark:bg-rose-900/20 border border-rose-100 dark:border-rose-900/40'}`}>
              <AlertTriangle className={`w-3.5 h-3.5 shrink-0 ${firstCheckedOutPendingOnly ? 'text-amber-600' : 'text-rose-600'}`} />
              <span className={`text-[11px] font-bold truncate ${firstCheckedOutPendingOnly ? 'text-amber-700 dark:text-amber-300' : 'text-rose-700 dark:text-rose-300'}`}>
                {ar
                  ? firstCheckedOutPendingOnly
                    ? `${withBalance.length} غادروا ومدفوعاتهم معلّقة بانتظار التأكيد — أولهم: ${withBalance[0].guest_name} (${fmtMoney(firstCheckedOut.pending, withBalance[0].currency)})`
                    : `${withBalance.length} غادروا وما زال عليهم رصيد — أولهم: ${withBalance[0].guest_name} (${fmtMoney(firstCheckedOut.guestDue, withBalance[0].currency)})`
                  : firstCheckedOutPendingOnly
                    ? `${withBalance.length} checked out with payments pending confirmation — first: ${withBalance[0].guest_name} (${fmtMoney(firstCheckedOut.pending, withBalance[0].currency)})`
                    : `${withBalance.length} checked out with a balance due — first: ${withBalance[0].guest_name} (${fmtMoney(firstCheckedOut.guestDue, withBalance[0].currency)})`}
              </span>
            </div>
          )}
        </Panel>

        {/* Housekeeping Summary — counts + blocking arrivals only (the
            blocking strip itself already lives on the housekeeping page) */}
        <Panel
          title={ar ? 'ملخص التدبير المنزلي' : 'Housekeeping Summary'}
          icon={<BedDouble className="w-4 h-4 text-emerald-600" />}
          onViewAll={onNavigate ? () => onNavigate('housekeeping') : undefined}
          viewAllLabel={ar ? 'لوحة التدبير' : 'Housekeeping'}
        >
          {hk ? (
            <>
              <div className="grid grid-cols-4 gap-2 text-center">
                {[
                  { label: ar ? 'متسخة' : 'Dirty', value: hk.dirty, cls: 'text-rose-600' },
                  { label: ar ? 'قيد التنظيف' : 'Cleaning', value: hk.cleaning, cls: 'text-amber-600' },
                  { label: ar ? 'جاهزة' : 'Ready', value: hk.ready, cls: 'text-emerald-600' },
                  { label: ar ? 'بانتظار فحص' : 'To inspect', value: hk.inspectedPending, cls: 'text-blue-600' }
                ].map((c) => (
                  <div key={c.label} className="rounded-xl bg-slate-50 dark:bg-slate-800/60 py-1.5">
                    <div className={`text-lg font-black ${c.cls}`}>{c.value}</div>
                    <div className="text-[10px] text-slate-500 font-semibold">{c.label}</div>
                  </div>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 px-1">
                <span>{ar ? 'تقدم اليوم' : 'Today'}: <b className="text-slate-700 dark:text-slate-200">{hk.todayProgressPct}%</b></span>
                {hk.slaDueNow > 0 && <span className="font-bold text-amber-600">{ar ? `مهام تجاوزت وقتها: ${hk.slaDueNow}` : `SLA overdue: ${hk.slaDueNow}`}</span>}
                {hk.earlyCheckinsWaiting > 0 && <span>{ar ? `وصول مبكر بانتظار: ${hk.earlyCheckinsWaiting}` : `Early check-ins waiting: ${hk.earlyCheckinsWaiting}`}</span>}
              </div>
              <div className="space-y-1 border-t border-slate-100 dark:border-slate-800 pt-2">
                <div className="text-[11px] font-bold text-slate-500">
                  {ar ? `غرف متسخة تمنع وصولاً اليوم (${hk.blockingArrivals})` : `Dirty rooms blocking arrivals today (${hk.blockingArrivals})`}
                </div>
                {blocking.length === 0 ? (
                  <p className="text-[11px] text-emerald-600 flex items-center gap-1"><CheckCircle2 className="w-3.5 h-3.5" /> {ar ? 'لا توجد غرف متسخة تمنع وصولاً.' : 'No dirty room is blocking an arrival.'}</p>
                ) : blocking.slice(0, 3).map((b) => (
                  <div key={b.room_id} className="flex items-center justify-between gap-2 px-2 py-1 text-xs">
                    <span className="font-black text-slate-800 dark:text-slate-100">#{b.room_number}</span>
                    <span className="text-slate-600 dark:text-slate-300 truncate flex-1">{b.guest_name}</span>
                    <span className="text-[11px] text-slate-400">{b.assigned_name || (ar ? 'غير مُسندة' : 'Unassigned')}</span>
                  </div>
                ))}
                {blocking.length > 3 && <p className="text-[11px] text-slate-400 px-2">+{blocking.length - 3} {ar ? 'غرف أخرى' : 'more rooms'}</p>}
              </div>
            </>
          ) : (
            <p className="text-xs text-slate-400 p-2">{ar ? 'جاري تحميل ملخص التدبير...' : 'Loading housekeeping summary...'}</p>
          )}
        </Panel>

        {/* Tasks & Work Orders */}
        <Panel
          title={ar ? 'المهام وأوامر العمل' : 'Tasks & Work Orders'}
          icon={<ClipboardList className="w-4 h-4 text-violet-600" />}
          count={tasks.length + tickets.length}
          onViewAll={onNavigate ? () => onNavigate('housekeeping') : undefined}
          viewAllLabel={ar ? 'لوحة التدبير' : 'Housekeeping'}
        >
          <div className="space-y-1">
            <div className="text-[11px] font-bold text-slate-500 flex items-center gap-1">
              <ClipboardList className="w-3 h-3 text-violet-600" /> {ar ? 'مهام تدبير اليوم' : "Today's housekeeping tasks"} ({tasks.length})
            </div>
            {tasks.length === 0 ? (
              <p className="text-[11px] text-slate-400 px-2">{ar ? 'لا توجد مهام مفتوحة اليوم.' : 'No open tasks today.'}</p>
            ) : tasks.map((t) => (
              <div key={t.id} className="flex items-center justify-between gap-2 px-2 py-1 text-xs">
                <span className="font-black text-slate-800 dark:text-slate-100">#{t.room_number}</span>
                <span className="text-slate-600 dark:text-slate-300 flex-1 truncate">{TASK_TYPE_AR[t.task_type] || t.task_type}{t.assigned_name ? ` — ${t.assigned_name}` : ''}</span>
                <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold ${t.status === 'IN_PROGRESS' ? 'bg-amber-100 text-amber-700' : 'bg-slate-100 text-slate-600'}`}>
                  {TASK_STATUS_AR[t.status] || t.status}
                </span>
              </div>
            ))}
          </div>
          <div className="space-y-1 border-t border-slate-100 dark:border-slate-800 pt-2">
            <div className="text-[11px] font-bold text-slate-500 flex items-center gap-1">
              <Wrench className="w-3 h-3 text-rose-600" /> {ar ? 'أوامر صيانة مفتوحة' : 'Open maintenance tickets'} ({tickets.length})
            </div>
            {tickets.length === 0 ? (
              <p className="text-[11px] text-slate-400 px-2">{ar ? 'لا توجد أوامر صيانة مفتوحة.' : 'No open maintenance tickets.'}</p>
            ) : tickets.map((k) => (
              <div key={k.id} className="flex items-center justify-between gap-2 px-2 py-1 text-xs">
                <span className="font-mono font-bold text-slate-800 dark:text-slate-100">{k.ticket_number}</span>
                <span className="text-slate-600 dark:text-slate-300 flex-1 truncate">{k.title}{k.room_number ? ` — #${k.room_number}` : ''}</span>
                <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold ${k.priority === 'HIGH' ? 'bg-rose-100 text-rose-700' : 'bg-slate-100 text-slate-600'}`}>
                  {TICKET_STATUS_AR[k.status] || k.status}
                </span>
              </div>
            ))}
          </div>
        </Panel>

        {/* Recent Activities */}
        <Panel
          title={ar ? 'أحدث الأنشطة' : 'Recent Activities'}
          icon={<Activity className="w-4 h-4 text-slate-600" />}
          onViewAll={onNavigate ? () => onNavigate('frontdesk') : undefined}
          viewAllLabel={ar ? 'لوحة الاستقبال' : 'Front Desk'}
        >
          {activities.length === 0 ? (
            <p className="text-[11px] text-slate-400 p-2">{ar ? 'لا توجد أنشطة مسجلة بعد.' : 'No activity recorded yet.'}</p>
          ) : activities.slice(0, 6).map((a) => (
            <div key={a.id} className="flex items-start gap-2 px-2 py-1 text-xs">
              <Clock className="w-3 h-3 text-slate-400 mt-0.5 shrink-0" />
              <span className="text-slate-600 dark:text-slate-300 flex-1 leading-snug">
                {a.message_ar || a.entity_label || a.action}
                <span className="text-slate-400"> — {a.username}</span>
              </span>
              <span className="text-[10px] text-slate-400 shrink-0 font-mono">{a.created_at.slice(11, 16)}</span>
            </div>
          ))}
        </Panel>
      </div>
    </div>
  );
};
