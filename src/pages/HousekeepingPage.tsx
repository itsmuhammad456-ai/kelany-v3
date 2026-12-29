import React, { useEffect, useMemo, useState } from 'react';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import { Sparkles, Wrench, Trophy, Users, Package, ClipboardList, Plus, UserCheck, Search, X, Check, AlertTriangle, Clock, BedDouble, Star, Eye, Medal } from 'lucide-react';
import type { Lang, RouteKey, UserSession } from '../types';
import { apiFetch, ApiError, apiUrl, getStoredToken } from '../lib/api';
import { usePagination, paginate, useViewportPerPage } from '../components/Pagination';
import { errMessage } from '../lib/errors';
import { statusLabel } from '../lib/statusAr';
import { cairoToday } from '../lib/dates';

// ===== HOUSEKEEPING OPERATIONS CENTER (migration 029) =====
// One route /housekeeping, tabbed — one calm screen per job (no-crowd
// rule): Today board | Team & Points | My rooms | Lost & Found |
// Maintenance. Create / assign / coverage / inspect are popup modals.
// Layout budget mirrors FrontDeskPage: fixed header + KPI strip +
// tiles + filters, then a flex-1 list (8 rows/page, rows stretch),
// then pagination — no scrolling at 1366x768 and up.

export interface ChecklistItem {
  id: string;
  label_ar: string;
  label_en: string;
  done: boolean;
  done_at: string | null;
  done_by: number | null;
  required: boolean;
}

export interface HkTask {
  id: number;
  room_id: number;
  room_number: string;
  floor_id: number;
  hk_status: string;
  room_status: string;
  task_type: string;
  status: string;
  priority: string;
  due_at: string | null;
  work_date: string | null;
  assigned_to: number | null;
  assigned_name: string | null;
  arrival_guest: string | null;
  early_requested: number | null;
  stay_id: number | null;
  checklist: ChecklistItem[];
  checklist_done: number;
  checklist_total: number;
  checklist_required_done: number;
  checklist_required_total: number;
  checklist_complete: boolean;
  blocking: boolean;
  notes: string;
  lost_found_notes: string;
  started_at: string | null;
  completed_at: string | null;
  inspection_score: number | null;
  inspection_notes: string;
  reclean_count: number;
  coverage_of: number | null;
  created_at: string;
}

interface BoardKpis {
  totalRooms: number; clean: number; ready: number; dirty: number; cleaning: number;
  inspectedPending: number; outOfService: number; vacantClean: number; vacantDirty: number;
  vipArrivals: number; blockingArrivals: number; earlyCheckinsWaiting: number; checkoutsPending: number;
  slaDueNow: number; tasksToday: number; tasksReadyToday: number; todayProgressPct: number; avgCleaningMinutes: number | null;
}
interface BlockingRow {
  stay_id: number; room_id: number; room_number: string; hk_status: string; guest_name: string;
  early_check_in_requested: number; early_check_in_time: string | null;
  task_id: number | null; task_status: string | null; assigned_name: string | null; due_at: string | null;
}
interface HeatFloor { floor_id: number; floor_name: string; rooms: Array<{ room_id: number; room_number: string; hk_status: string; status: string }>; }
interface BoardData { workDate: string; kpis: BoardKpis; blocking: BlockingRow[]; heatMap: HeatFloor[]; }
interface TeamMember {
  employee_id: number | null; user_id: number | null; full_name: string; shift_name: string;
  attendance: string; open_tasks: number; done_tasks: number; points_today: number; avg_score: number | null;
}
interface LeaderRow { employee_id: number; user_id: number | null; full_name: string; points: number; rooms_completed: number; avg_score: number | null; breakdown: Record<string, number>; }
interface LostItem {
  id: number; room_id: number | null; room_number: string | null; stay_id: number | null; task_id: number | null;
  item_name: string; description: string; found_by_name: string | null; found_at: string; status: string;
  claimed_by_name: string; claimed_at: string | null; handed_to: string; notes: string;
}
interface Ticket {
  id: number; ticket_number: string; room_id?: number | null; room_number?: string;
  category?: string; priority: string; title: string; description?: string; status: string;
  stop_sale_room: number | boolean; photo_path?: string | null;
  assigned_employee_id?: number | null; assigned_employee_name?: string | null;
  assigned_name?: string | null; reported_by_name?: string | null;
  ooo_from?: string | null; ooo_until?: string | null;
  resolution_notes?: string; created_at?: string; completed_at?: string | null;
}
interface MaintStaff { id: number; full_name: string; department: string; job_title: string; }
interface MaintSummary { open: number; urgent: number; unassigned: number; outOfOrderRooms: number; inProgress: number; }
interface RoomHistory { room: { id: number; room_number: string; status: string }; tickets: Ticket[]; events: Array<{ id: number; ticket_number: string; event_type: string; from_status?: string | null; to_status?: string | null; actor_name?: string | null; notes?: string; created_at: string }>; }
export const FAULT_CATEGORY_AR: Record<string, string> = {
  PLUMBING: 'سباكة', ELECTRICAL: 'كهرباء', AC: 'تكييف', FURNITURE: 'أثاث',
  APPLIANCE: 'أجهزة', PAINT: 'دهان وحوائط', DOOR_LOCK: 'باب وقفل', GENERAL: 'عام', OTHER: 'أخرى'
};
export const FAULT_STATUS_AR: Record<string, string> = {
  OPEN: 'جديد', IN_PROGRESS: 'قيد الإصلاح', COMPLETED: 'تم الإصلاح', CANCELLED: 'ملغي'
};
export const FAULT_PRIORITY_AR: Record<string, string> = {
  LOW: 'منخفضة', MEDIUM: 'متوسطة', HIGH: 'عالية', URGENT: 'عاجلة'
};
const FAULT_EVENT_AR: Record<string, string> = {
  CREATED: 'تم الإبلاغ', ASSIGNED: 'تم التعيين', STATUS_CHANGED: 'تغيّرت الحالة',
  RESOLVED: 'تم الإصلاح', CANCELLED: 'أُلغي البلاغ', OUT_OF_ORDER: 'أُخرجت الغرفة من الخدمة',
  ROOM_RETURNED: 'رجعت الغرفة للخدمة', ROOM_STILL_OUT: 'الغرفة ما زالت خارج الخدمة'
};
interface RoomOpt { id: number; room_number: string; hk_status: string; status: string; floor_id: number; }

export const TASK_TYPE_AR: Record<string, string> = {
  CHECKOUT_CLEAN: 'تنظيف مغادرة', STAYOVER: 'خدمة إقامة', DEEP_CLEAN: 'تنظيف عميق',
  INSPECTION: 'فحص', TURNOVER: 'تسليم سريع', TOUCH_UP: 'لمسات أخيرة'
};
export const TASK_STATUS_AR: Record<string, string> = {
  PENDING: 'بانتظار', IN_PROGRESS: 'قيد التنظيف', SUBMITTED: 'بانتظار الفحص', INSPECTED: 'تم الفحص',
  READY: 'جاهزة', NEEDS_RECLEAN: 'إعادة تنظيف', CANCELLED: 'ملغاة', ON_HOLD: 'متوقفة'
};
export const HK_AR: Record<string, string> = {
  CLEAN: 'نظيفة', DIRTY: 'متسخة', CLEANING: 'قيد التنظيف', INSPECTED: 'بانتظار الفحص', READY: 'جاهزة'
};
export const PRIORITY_AR: Record<string, string> = { HIGH: 'عالية', MEDIUM: 'متوسطة', LOW: 'منخفضة' };
const HK_CLS: Record<string, string> = {
  CLEAN: 'bg-emerald-100 text-emerald-800 border-emerald-200',
  DIRTY: 'bg-rose-100 text-rose-800 border-rose-200',
  CLEANING: 'bg-amber-100 text-amber-800 border-amber-200',
  INSPECTED: 'bg-sky-100 text-sky-800 border-sky-200',
  READY: 'bg-emerald-100 text-emerald-800 border-emerald-200'
};
const STATUS_CLS: Record<string, string> = {
  PENDING: 'bg-slate-100 text-slate-700 border-slate-200',
  IN_PROGRESS: 'bg-amber-100 text-amber-800 border-amber-200',
  SUBMITTED: 'bg-sky-100 text-sky-800 border-sky-200',
  INSPECTED: 'bg-violet-100 text-violet-800 border-violet-200',
  READY: 'bg-emerald-100 text-emerald-800 border-emerald-200',
  NEEDS_RECLEAN: 'bg-rose-100 text-rose-800 border-rose-200',
  CANCELLED: 'bg-slate-100 text-slate-500 border-slate-200',
  ON_HOLD: 'bg-orange-100 text-orange-800 border-orange-200'
};
const PRIO_CLS: Record<string, string> = {
  HIGH: 'bg-rose-600', MEDIUM: 'bg-amber-500', LOW: 'bg-emerald-500'
};

function ModalShell({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4" onClick={onClose}>
      <div className={`bg-white dark:bg-slate-900 rounded-2xl shadow-2xl ${wide ? 'max-w-3xl' : 'max-w-lg'} w-full max-h-[88dvh] flex flex-col overflow-hidden`} onClick={(e) => e.stopPropagation()}>
        <div className="px-4 py-3 border-b flex items-center justify-between bg-[#0d2a45] text-white">
          <span className="font-extrabold text-sm">{title}</span>
          <button onClick={onClose} className="p-1 rounded hover:bg-white/20"><X className="w-4 h-4" /></button>
        </div>
        <div className="p-4 overflow-y-auto text-sm space-y-3">{children}</div>
      </div>
    </div>
  );
}

const inputCls = 'w-full px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-sm';
const btnNavy = 'px-3 py-1.5 rounded-lg bg-[#0d2a45] text-white text-xs font-bold hover:bg-[#143a5e] disabled:opacity-40';
const btnGold = 'px-3 py-1.5 rounded-lg bg-[#c9a227] text-slate-950 text-xs font-bold hover:bg-[#d9b23a] disabled:opacity-40';
const btnGhost = 'px-3 py-1.5 rounded-lg border text-xs font-bold hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40';

type TabKey = 'today' | 'team' | 'points' | 'mine' | 'lost' | 'maintenance';
type LeaderPeriod = 'day' | 'week' | 'month' | 'all';

export const HousekeepingPage: React.FC<{ lang: Lang; refreshSignal: number; onNavigate?: (r: RouteKey) => void }> = ({ lang, refreshSignal, onNavigate }) => {
  const ar = lang === 'ar';
  const [me, setMe] = useState<UserSession | null>(null);
  const [tab, setTab] = useState<TabKey>('today');
  const [tasks, setTasks] = useState<HkTask[]>([]);
  const [board, setBoard] = useState<BoardData | null>(null);
  const [team, setTeam] = useState<TeamMember[]>([]);
  const [leader, setLeader] = useState<LeaderRow[]>([]);
  const [leaderPeriod, setLeaderPeriod] = useState<LeaderPeriod>('day');
  const [leaderAllFallback, setLeaderAllFallback] = useState(false);
  const [pointsEnabled, setPointsEnabled] = useState(true);
  const [lostItems, setLostItems] = useState<LostItem[]>([]);
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [maintStaff, setMaintStaff] = useState<MaintStaff[]>([]);
  const [maintSummary, setMaintSummary] = useState<MaintSummary | null>(null);
  const [faultOpen, setFaultOpen] = useState(false);
  const [faultHelpOpen, setFaultHelpOpen] = useState(false);
  const [historyRoomId, setHistoryRoomId] = useState<number | null>(null);
  const [ticketFilter, setTicketFilter] = useState('OPEN_ALL');
  const [rooms, setRooms] = useState<RoomOpt[]>([]);
  const [msg, setMsg] = useState('');
  const [taskError, setTaskError] = useState<{ id: number; text: string } | null>(null);
  const [faultRoomId, setFaultRoomId] = useState<number | null>(null);
  const [workDate] = useState(() => cairoToday());

  // Today-board filters
  const [filter, setFilter] = useState<'all' | 'due' | 'high' | 'checkout' | 'dirty' | 'inspect' | 'unassigned' | 'blocking'>('all');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<number[]>([]);

  // Modals
  const [createOpen, setCreateOpen] = useState(false);
  const [assignOpen, setAssignOpen] = useState(false);
  const [coverageOpen, setCoverageOpen] = useState(false);
  const [detailTask, setDetailTask] = useState<HkTask | null>(null);
  const [inspectTask, setInspectTask] = useState<HkTask | null>(null);
  const [lostNewOpen, setLostNewOpen] = useState(false);
  const [claimItem, setClaimItem] = useState<LostItem | null>(null);
  const [pointsOpen, setPointsOpen] = useState(false);
  const [lostFilter, setLostFilter] = useState('');

  const perPage = useViewportPerPage(8, 6, 5);
  const canAssign = (me?.permissions || []).includes('housekeeping.assign');
  const canInspect = (me?.permissions || []).includes('housekeeping.inspect');
  const canPoints = (me?.permissions || []).includes('housekeeping.points_manage');
  const isCleaner = (me?.permissions || []).includes('housekeeping.operate') && !canAssign;

  const load = async () => {
    const [t, b, tm, lf, tk, staff, summ, rm, m] = await Promise.all([
      apiFetch<{ tasks: HkTask[] }>(`/api/housekeeping/tasks?workDate=${workDate}`).catch(() => ({ tasks: [] })),
      apiFetch<BoardData>(`/api/housekeeping/board?workDate=${workDate}`).catch(() => null),
      apiFetch<{ team: TeamMember[] }>(`/api/housekeeping/team?workDate=${workDate}`).catch(() => ({ team: [] })),
      apiFetch<{ items: LostItem[] }>('/api/housekeeping/lost-found').catch(() => ({ items: [] })),
      apiFetch<{ tickets: Ticket[] }>('/api/maintenance/tickets').catch(() => ({ tickets: [] })),
      apiFetch<{ staff: MaintStaff[] }>('/api/maintenance/staff').catch(() => ({ staff: [] })),
      apiFetch<{ summary: MaintSummary }>('/api/maintenance/summary').catch(() => ({ summary: null as unknown as MaintSummary })),
      apiFetch<{ rooms: RoomOpt[] }>('/api/rooms').catch(() => ({ rooms: [] })),
      apiFetch<{ user: UserSession }>('/api/auth/me').catch(() => ({ user: null as unknown as UserSession }))
    ]);
    setTasks(t.tasks);
    setBoard(b);
    setTeam(tm.team);
    setLostItems(lf.items);
    setTickets(tk.tickets);
    setMaintStaff(staff.staff);
    setMaintSummary(summ.summary);
    setRooms(rm.rooms);
    if (m.user) setMe(m.user);
  };
  const loadLeader = async (period: LeaderPeriod) => {
    setLeaderAllFallback(false);
    try {
      const r = await apiFetch<{ leaderboard: LeaderRow[]; pointsEnabled: boolean }>(`/api/housekeeping/leaderboard?period=${period}&date=${workDate}`);
      setLeader(r.leaderboard);
      setPointsEnabled(r.pointsEnabled);
    } catch {
      // 'all-time' may not exist on older backends yet — fall back to
      // the month view and say so, instead of showing an empty board.
      if (period === 'all') {
        setLeaderAllFallback(true);
        const r = await apiFetch<{ leaderboard: LeaderRow[]; pointsEnabled: boolean }>(`/api/housekeeping/leaderboard?period=month&date=${workDate}`).catch(() => ({ leaderboard: [], pointsEnabled: true }));
        setLeader(r.leaderboard);
        setPointsEnabled(r.pointsEnabled);
      } else {
        setLeader([]);
        setPointsEnabled(true);
      }
    }
  };

  useEffect(() => { load(); }, [refreshSignal, workDate]);
  // A cleaner with no program experience lands on her own rooms only,
  // never on the supervisor's KPI/filter board.
  useEffect(() => { if (isCleaner) setTab('mine'); }, [isCleaner]);
  useEffect(() => { loadLeader(leaderPeriod); }, [leaderPeriod, refreshSignal, workDate]);

  const filtered = useMemo(() => {
    let list = tasks;
    if (filter === 'due') list = list.filter((t) => t.due_at && t.due_at <= new Date().toISOString().slice(0, 16).replace('T', ' ') && ['PENDING', 'IN_PROGRESS', 'SUBMITTED', 'NEEDS_RECLEAN', 'ON_HOLD'].includes(t.status));
    if (filter === 'high') list = list.filter((t) => t.priority === 'HIGH');
    if (filter === 'checkout') list = list.filter((t) => t.task_type === 'CHECKOUT_CLEAN' || t.task_type === 'TURNOVER');
    if (filter === 'dirty') list = list.filter((t) => t.hk_status === 'DIRTY');
    if (filter === 'inspect') list = list.filter((t) => t.status === 'SUBMITTED' || t.status === 'INSPECTED');
    if (filter === 'unassigned') list = list.filter((t) => !t.assigned_to);
    if (filter === 'blocking') list = list.filter((t) => t.blocking);
    if (search.trim()) {
      const q = search.trim();
      list = list.filter((t) => t.room_number.includes(q) || (t.assigned_name || '').includes(q) || (t.arrival_guest || '').includes(q));
    }
    return list;
  }, [tasks, filter, search]);
  const { page, setPage, totalPages } = usePagination(filtered.length, perPage, `${filter}|${search}`);
  const pageTasks = paginate(filtered, page, perPage);
  const mineTasks = useMemo(() => tasks.filter((t) => t.assigned_to === me?.id || (!t.assigned_to && ['PENDING','NEEDS_RECLEAN','ON_HOLD'].includes(t.status))), [tasks, me]);
  const { page: minePage, setPage: setMinePage, totalPages: mineTotal } = usePagination(mineTasks.length, perPage, 'mine');
  const minePageTasks = paginate(mineTasks, minePage, perPage);
  const lostFiltered = useMemo(() => (lostFilter ? lostItems.filter((i) => i.status === lostFilter) : lostItems), [lostItems, lostFilter]);
  const { page: lostPage, setPage: setLostPage, totalPages: lostTotal } = usePagination(lostFiltered.length, perPage, lostFilter);
  const lostPageItems = paginate(lostFiltered, lostPage, perPage);
  const ticketsFiltered = ticketFilter === 'ALL' ? tickets
    : ticketFilter === 'OPEN_ALL' ? tickets.filter((t) => ['OPEN', 'IN_PROGRESS'].includes(t.status))
    : tickets.filter((t) => t.status === ticketFilter);
  const { page: tkPage, setPage: setTkPage, totalPages: tkTotal } = usePagination(ticketsFiltered.length, perPage, `tk|${ticketFilter}`);
  const tkPageItems = paginate(ticketsFiltered, tkPage, perPage);
  const canReportFault = (me?.permissions || []).some((x) => ['maintenance.report', 'maintenance.operate'].includes(x));
  const canOperateFault = (me?.permissions || []).includes('maintenance.operate');
  const canAssignFault = (me?.permissions || []).some((x) => ['maintenance.assign', 'maintenance.operate'].includes(x));
  // Points-ranking tab (HR track): ranked list, medals for top 3,
  // breakdown by event type, period day/week/month/all-time.
  const { page: ptsPage, setPage: setPtsPage, totalPages: ptsTotal } = usePagination(leader.length, perPage, leaderPeriod);
  const ptsPageRows = paginate(leader, ptsPage, perPage);
  // Users with no employee link: their points never reach the ranking.
  const unlinked = team.filter((m) => m.user_id !== null && m.employee_id === null);

  const act = async (fn: () => Promise<unknown>, okMsg?: string, taskId?: number) => {
    setMsg('');
    if (taskId) setTaskError(null);
    try {
      await fn();
      if (okMsg) setMsg(okMsg);
      await load();
      await loadLeader(leaderPeriod);
    } catch (e) {
      // The error sits beside the button that failed, in plain words —
      // a cleaner must not hunt the top of the screen for it.
      if (taskId) setTaskError({ id: taskId, text: errMessage(e) });
      else setMsg(errMessage(e));
    }
  };

  const transition = (task: HkTask, status: string, extra?: Record<string, unknown>) =>
    act(() => apiFetch(`/api/housekeeping/tasks/${task.id}`, { method: 'PATCH', body: JSON.stringify({ status, ...(extra || {}) }) }), ar ? 'تمام، اتسجلت' : 'Saved', task.id);

  const toggleAllChecklist = async (task: HkTask) => {
    const items = task.checklist.map((it) => ({ ...it, done: true }));
    await act(async () => {
      const r = await apiFetch<{ task: HkTask }>(`/api/housekeeping/tasks/${task.id}`, { method: 'PATCH', body: JSON.stringify({ checklistJson: JSON.stringify(items) }) });
      setDetailTask(r.task);
    }, ar ? 'تمام، علّمت الكل' : 'All marked', task.id);
  };
  const toggleChecklist = async (task: HkTask, itemId: string) => {
    const items = task.checklist.map((it) => (it.id === itemId ? { ...it, done: !it.done } : it));
    await act(async () => {
      const r = await apiFetch<{ task: HkTask }>(`/api/housekeeping/tasks/${task.id}`, { method: 'PATCH', body: JSON.stringify({ checklistJson: JSON.stringify(items) }) });
      setDetailTask(r.task);
    });
  };

  const k = board?.kpis;
  const allTabs: Array<{ key: TabKey; label: string; icon: React.ReactNode }> = [
    { key: 'today', label: ar ? 'لوحة اليوم' : 'Today Board', icon: <ClipboardList className="w-4 h-4" /> },
    { key: 'team', label: ar ? 'الفريق والنقاط' : 'Team & Points', icon: <Trophy className="w-4 h-4" /> },
    { key: 'points', label: ar ? 'ترتيب النقاط' : 'Points Ranking', icon: <Trophy className="w-4 h-4" /> },
    { key: 'mine', label: ar ? 'غرفي' : 'My Rooms', icon: <UserCheck className="w-4 h-4" /> },
    { key: 'lost', label: ar ? 'المفقودات' : 'Lost & Found', icon: <Package className="w-4 h-4" /> },
    { key: 'maintenance', label: ar ? 'الصيانة' : 'Maintenance', icon: <Wrench className="w-4 h-4" /> }
  ];
  const tabs = isCleaner
    ? allTabs.filter((t) => ['mine', 'lost', 'maintenance'].includes(t.key)).map((t) => ({
        ...t,
        label: !ar ? t.label : t.key === 'mine' ? 'غرفي' : t.key === 'lost' ? 'لقيت حاجة' : 'عطل في غرفة'
      }))
    : allTabs;

  const primaryAction = (t: HkTask): { label: string; fn: () => void; cls: string } | null => {
    if (t.status === 'PENDING') return { label: ar ? (isCleaner ? 'ابدأ تنضيف الغرفة' : 'ابدأ التنظيف') : 'Start Cleaning', fn: () => transition(t, 'IN_PROGRESS'), cls: btnGold };
    if (t.status === 'IN_PROGRESS') {
      return {
        label: ar ? (isCleaner ? 'خلصت — ابعت للمشرف' : 'إرسال للفحص') : 'Submit for Inspection',
        fn: () => (t.checklist_complete ? transition(t, 'SUBMITTED') : setDetailTask(t)),
        cls: btnNavy
      };
    }
    if (t.status === 'SUBMITTED' && canInspect) return { label: ar ? 'فحص الغرفة' : 'Inspect', fn: () => setInspectTask(t), cls: btnNavy };
    if (t.status === 'INSPECTED' && canInspect) return { label: ar ? 'اعتماد جاهزة' : 'Mark Ready', fn: () => transition(t, 'READY'), cls: btnGold };
    if (t.status === 'NEEDS_RECLEAN') return { label: ar ? (isCleaner ? 'نضّف الغرفة تاني' : 'ابدأ إعادة التنظيف') : 'Start Re-clean', fn: () => transition(t, 'IN_PROGRESS'), cls: btnGold };
    if (t.status === 'ON_HOLD') return { label: ar ? 'استئناف' : 'Resume', fn: () => transition(t, 'PENDING'), cls: btnGhost };
    return null;
  };

  const taskRow = (t: HkTask, big: boolean) => {
    const pa = primaryAction(t);
    if (big && isCleaner) {
      const simpleStatus = !ar ? t.status : t.status === 'PENDING' ? 'لسه ما بدأتش' : t.status === 'IN_PROGRESS' ? 'بتنضف دلوقتي' : t.status === 'SUBMITTED' ? 'مستنية المشرف يشوفها' : t.status === 'READY' ? 'جاهزة ✓' : t.status === 'NEEDS_RECLEAN' ? 'المشرف قال نضّف تاني' : 'متوقفة — اسأل المشرف';
      return (
        <div key={t.id} className="rounded-2xl border-2 bg-white dark:bg-slate-900 p-4 flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <BedDouble className="w-8 h-8 text-[#0d2a45] dark:text-amber-300" />
              <span className="font-black text-3xl">{ar ? 'غرفة' : 'Room'} {t.room_number}</span>
            </div>
            <span className="px-3 py-1.5 rounded-full bg-amber-100 text-amber-900 text-sm font-extrabold">{simpleStatus}</span>
          </div>
          <div className="text-base font-bold text-slate-600 dark:text-slate-300">
            {ar ? TASK_TYPE_AR[t.task_type] : t.task_type}
            {t.due_at ? ` • ${ar ? 'قبل الساعة' : 'by'} ${t.due_at.slice(11)}` : ''}
            {t.checklist_total > 0 ? ` • ${ar ? 'عملت' : 'done'} ${t.checklist_done} ${ar ? 'من' : 'of'} ${t.checklist_total}` : ''}
          </div>
          {taskError?.id === t.id && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-300 text-rose-800 text-base font-bold">{taskError.text}</div>
          )}
          {pa ? (
            <button onClick={() => {
              if (!t.assigned_to && me) {
                void act(async () => {
                  await apiFetch(`/api/housekeeping/tasks/${t.id}`, { method: 'PATCH', body: JSON.stringify({ assignedTo: me.id }) });
                  await apiFetch(`/api/housekeeping/tasks/${t.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'IN_PROGRESS' }) });
                }, ar ? 'تمام، الغرفة بقت عليك وبدأت' : 'Claimed and started', t.id);
              } else pa.fn();
            }} className="w-full min-h-16 rounded-2xl bg-[#c9a227] text-slate-950 text-xl font-black active:scale-[0.99]">{!t.assigned_to && ar ? 'دي غرفتي — ابدأ تنضيف' : pa.label}</button>
          ) : (
            <div className="w-full min-h-16 rounded-2xl bg-emerald-50 border border-emerald-300 text-emerald-800 text-lg font-black flex items-center justify-center">{ar ? 'مفيش حاجة تعملها هنا دلوقتي' : 'Nothing to do here now'}</div>
          )}
          <div className="grid grid-cols-2 gap-2">
            <button onClick={() => setDetailTask(t)} className="min-h-14 rounded-2xl border-2 text-base font-extrabold flex items-center justify-center gap-2"><Check className="w-5 h-5" />{ar ? 'شوف المطلوب' : 'Checklist'}</button>
            <button onClick={() => { setFaultRoomId(t.room_id); setFaultOpen(true); }} className="min-h-14 rounded-2xl border-2 border-rose-300 text-rose-700 text-base font-extrabold flex items-center justify-center gap-2"><Wrench className="w-5 h-5" />{ar ? 'في عطل' : 'Fault'}</button>
          </div>
        </div>
      );
    }
    return (
      <div key={t.id} className="flex-1 min-h-0 flex items-center gap-2 px-3 rounded-xl border bg-white dark:bg-slate-900">
        {canAssign && (
          <input type="checkbox" checked={selected.includes(t.id)} onChange={(e) => setSelected((s) => (e.target.checked ? [...s, t.id] : s.filter((x) => x !== t.id)))} className="w-4 h-4 shrink-0" />
        )}
        <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${PRIO_CLS[t.priority] || 'bg-slate-400'}`} title={ar ? PRIORITY_AR[t.priority] : t.priority} />
        <div className="shrink-0 flex items-center gap-1.5">
          <BedDouble className="w-4 h-4 text-[#0d2a45] dark:text-slate-300" />
          <span className="font-black text-base">#{t.room_number}</span>
          {t.blocking && <span className="px-1.5 py-0.5 rounded-full bg-rose-600 text-white text-[10px] font-bold">{ar ? 'تعيق وصولاً' : 'BLOCKING'}</span>}
          {t.early_requested === 1 && <span className="px-1.5 py-0.5 rounded-full bg-violet-100 text-violet-800 text-[10px] font-bold">{ar ? 'وصول مبكر' : 'EARLY'}</span>}
          {t.coverage_of !== null && <span className="px-1.5 py-0.5 rounded-full bg-sky-100 text-sky-800 text-[10px] font-bold">{ar ? 'تغطية' : 'COVER'}</span>}
        </div>
        <span className={`shrink-0 px-2 py-0.5 rounded-full text-[10px] font-bold border ${HK_CLS[t.hk_status] || ''}`}>{ar ? (HK_AR[t.hk_status] || 'حالة غير معروفة') : t.hk_status}</span>
        <span className={`shrink-0 px-2 py-0.5 rounded-full text-[10px] font-bold border ${STATUS_CLS[t.status] || ''}`}>{ar ? (TASK_STATUS_AR[t.status] || 'حالة غير معروفة') : t.status}</span>
        <div className="min-w-0 flex-1">
          <div className="text-xs font-bold truncate">{ar ? TASK_TYPE_AR[t.task_type] : t.task_type}{t.arrival_guest ? ` — ${t.arrival_guest}` : ''}</div>
          <div className="text-[11px] text-slate-500 truncate">
            {t.assigned_name || (ar ? 'بلا عامل نظافة' : 'Unassigned')}
            {t.due_at ? ` • ${ar ? 'الموعد' : 'Due'} ${t.due_at.slice(11)}` : ''}
            {t.inspection_score !== null ? ` • ${ar ? 'الدرجة' : 'Score'} ${t.inspection_score}` : ''}
            {t.reclean_count > 0 ? ` • ${ar ? 'إعادة' : 'Re-clean'} ×${t.reclean_count}` : ''}
          </div>
        </div>
        <div className="shrink-0 flex items-center gap-1.5">
          <span className="text-[11px] font-bold text-slate-600 dark:text-slate-300">{t.checklist_done}/{t.checklist_total}</span>
          <div className="w-14 h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
            <div className="h-full bg-[#c9a227]" style={{ width: `${t.checklist_total ? Math.round((t.checklist_done / t.checklist_total) * 100) : 0}%` }} />
          </div>
        </div>
        <button onClick={() => setDetailTask(t)} className={`${btnGhost} shrink-0 flex items-center gap-1`}><Eye className="w-3.5 h-3.5" />{ar ? 'التفاصيل' : 'Details'}</button>
        {pa && <button onClick={pa.fn} className={`${pa.cls} shrink-0 ${big ? 'px-4 py-2 text-sm' : ''}`}>{pa.label}</button>}
      </div>
    );
  };

  return (
    <div className="h-full flex flex-col gap-2 text-slate-900 dark:text-slate-100">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2">
          <Sparkles className="w-5 h-5 text-[#c9a227]" />
          <h2 className="text-lg font-extrabold">{ar ? (isCleaner ? 'غرفي النهاردة' : 'النظافة وتجهيز الغرف') : 'Housekeeping'}</h2>
          <HelpTip text={HELP.housekeeping} />
          <span className="text-xs text-slate-500">{workDate}</span>
          {isCleaner && <span className="px-2 py-0.5 rounded-full bg-sky-100 text-sky-800 text-[11px] font-bold">{ar ? 'عرض غرفي فقط' : 'My rooms only'}</span>}
        </div>
        <div className="flex gap-2 text-xs">
          {canAssign && <button onClick={async () => { await act(() => apiFetch('/api/housekeeping/tasks/day-board', { method: 'POST', body: JSON.stringify({ workDate }) }), ar ? 'تم تجهيز وردية اليوم' : 'Day board built'); }} className={btnGold}>{ar ? 'تجهيز وردية اليوم' : 'Build Day Board'}</button>}
          {canAssign && <button onClick={() => setAssignOpen(true)} className={btnNavy}>{ar ? 'توزيع اليوم' : 'Assign Day'}</button>}
          {!isCleaner && <button onClick={() => setCreateOpen(true)} className={btnNavy + ' flex items-center gap-1'}><Plus className="w-3.5 h-3.5" />{ar ? 'مهمة جديدة' : 'New Task'}</button>}
        </div>
      </div>
      {msg && <div className="shrink-0 px-3 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 text-xs font-semibold">{msg}</div>}

      {/* Tabs */}
      <div className="flex gap-1.5 shrink-0 overflow-x-auto">
        {tabs.map((tb) => (
          <button key={tb.key} onClick={() => setTab(tb.key)} className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 whitespace-nowrap ${tab === tb.key ? 'bg-[#0d2a45] text-white' : 'bg-white dark:bg-slate-900 border'}`}>
            {tb.icon}{tb.label}
            {tb.key === 'lost' && lostItems.filter((i) => i.status === 'HELD').length > 0 && <span className="px-1.5 rounded-full bg-rose-600 text-white text-[10px]">{lostItems.filter((i) => i.status === 'HELD').length}</span>}
          </button>
        ))}
      </div>

      {/* ===== TAB 1 — TODAY BOARD ===== */}
      {tab === 'today' && (
        <>
          {/* KPI strip */}
          {k && (
            <div className="grid grid-cols-4 lg:grid-cols-8 gap-2 shrink-0 text-center">
              {[
                { label: ar ? 'إجمالي الغرف' : 'Total Rooms', v: k.totalRooms, cls: 'text-slate-900 dark:text-slate-100' },
                { label: ar ? 'جاهزة' : 'Ready', v: k.ready, cls: 'text-emerald-600' },
                { label: ar ? 'نظيفة' : 'Clean', v: k.clean, cls: 'text-emerald-600' },
                { label: ar ? 'متسخة' : 'Dirty', v: k.dirty, cls: 'text-rose-600' },
                { label: ar ? 'قيد التنظيف' : 'Cleaning', v: k.cleaning, cls: 'text-amber-600' },
                { label: ar ? 'بانتظار الفحص' : 'Awaiting Inspection', v: k.inspectedPending, cls: 'text-sky-600' },
                { label: ar ? 'خارج الخدمة' : 'Out of Service', v: k.outOfService, cls: 'text-slate-500' },
                { label: ar ? 'تعيق وصولاً' : 'Blocking Arrivals', v: k.blockingArrivals, cls: k.blockingArrivals > 0 ? 'text-rose-600' : 'text-emerald-600' }
              ].map((c) => (
                <div key={c.label} className="rounded-xl border bg-white dark:bg-slate-900 px-2 py-1.5">
                  <div className="text-[11px] font-bold text-slate-500 truncate">{c.label}</div>
                  <div className={`text-lg font-black leading-tight ${c.cls}`}>{c.v}</div>
                </div>
              ))}
            </div>
          )}
          {/* Alert tiles — each is a filter */}
          {k && (
            <div className="flex flex-wrap gap-2 shrink-0 text-xs">
              {[
                { label: ar ? `مستحقة الآن: ${k.slaDueNow}` : `SLA Due Now: ${k.slaDueNow}`, f: 'due' as const, hot: k.slaDueNow > 0 },
                { label: ar ? `وصول محظور: ${k.blockingArrivals}` : `Blocking: ${k.blockingArrivals}`, f: 'blocking' as const, hot: k.blockingArrivals > 0 },
                { label: ar ? `وصول مبكر بانتظار: ${k.earlyCheckinsWaiting}` : `Early Check-ins: ${k.earlyCheckinsWaiting}`, f: 'high' as const, hot: false },
                { label: ar ? `مغادرات معلقة: ${k.checkoutsPending}` : `Checkouts Pending: ${k.checkoutsPending}`, f: 'checkout' as const, hot: false },
                { label: ar ? `متوسط التنظيف: ${k.avgCleaningMinutes !== null ? `${k.avgCleaningMinutes} د` : '—'}` : `Avg Cleaning: ${k.avgCleaningMinutes !== null ? `${k.avgCleaningMinutes} min` : '—'}`, f: 'all' as const, hot: false },
                { label: ar ? `إنجاز اليوم: ${k.todayProgressPct}% (${k.tasksReadyToday}/${k.tasksToday})` : `Today: ${k.todayProgressPct}% (${k.tasksReadyToday}/${k.tasksToday})`, f: 'all' as const, hot: false }
              ].map((t) => (
                <button key={t.label} onClick={() => setFilter(t.f)} className={`px-2.5 py-1.5 rounded-lg border font-bold ${filter === t.f ? 'bg-[#0d2a45] text-white border-[#0d2a45]' : t.hot ? 'bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 border-rose-200' : 'bg-white dark:bg-slate-900'}`}>
                  {t.label}
                </button>
              ))}
            </div>
          )}
          {/* Filters + search + bulk bar */}
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <div className="flex gap-1 text-xs">
              {([['all', ar ? 'الكل' : 'All'], ['high', ar ? 'عالية' : 'High'], ['checkout', ar ? 'مغادرة اليوم' : 'Checkout'], ['dirty', ar ? 'متسخة' : 'Dirty'], ['inspect', ar ? 'فحص' : 'Inspection'], ['unassigned', ar ? 'بلا تعيين' : 'Unassigned']] as const).map(([f, label]) => (
                <button key={f} onClick={() => setFilter(f)} className={`px-2.5 py-1.5 rounded-lg font-bold ${filter === f ? 'bg-[#c9a227] text-slate-950' : 'bg-white dark:bg-slate-900 border'}`}>{label}</button>
              ))}
            </div>
            <div className="relative flex-1 min-w-[160px] max-w-xs">
              <Search className="w-3.5 h-3.5 absolute top-2.5 start-2.5 text-slate-400" />
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={ar ? 'بحث برقم الغرفة أو الاسم…' : 'Search room or name…'} className="w-full ps-8 pe-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs" />
            </div>
            {selected.length > 0 && canAssign && (
              <span className="text-xs font-bold text-[#0d2a45] dark:text-amber-300">{ar ? `${selected.length} محددة — استخدم «توزيع اليوم» لتعيينها` : `${selected.length} selected — use Assign Day`}</span>
            )}
          </div>
          {/* Task list */}
          <div className="flex-1 min-h-0 flex flex-col gap-1.5">
            {pageTasks.length === 0 && <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">{ar ? 'لا توجد مهام مطابقة — جرّب «تجهيز وردية اليوم»' : 'No matching tasks — try Build Day Board'}</div>}
            {pageTasks.map((t) => taskRow(t, false))}
            {pageTasks.length > 0 && pageTasks.length < perPage && <div className="flex-1" />}
          </div>
          <div className="shrink-0 flex items-center justify-center gap-1 text-xs">
            <button disabled={page <= 1} onClick={() => setPage(page - 1)} className={btnGhost}>‹</button>
            {Array.from({ length: totalPages }, (_, i) => i + 1).map((p) => (
              <button key={p} onClick={() => setPage(p)} className={`w-7 h-7 rounded-lg font-bold ${p === page ? 'bg-[#0d2a45] text-white' : 'border bg-white dark:bg-slate-900'}`}>{p}</button>
            ))}
            <button disabled={page >= totalPages} onClick={() => setPage(page + 1)} className={btnGhost}>›</button>
            <span className="text-slate-500 ms-2">{filtered.length} {ar ? 'مهمة' : 'tasks'}</span>
          </div>
        </>
      )}

      {/* ===== TAB 2 — TEAM & POINTS ===== */}
      {tab === 'team' && (
        <div className="flex-1 min-h-0 flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <div className="flex gap-1 text-xs">
              {(['day', 'week', 'month'] as const).map((p) => (
                <button key={p} onClick={() => setLeaderPeriod(p)} className={`px-3 py-1.5 rounded-lg font-bold ${leaderPeriod === p ? 'bg-[#0d2a45] text-white' : 'bg-white dark:bg-slate-900 border'}`}>
                  {p === 'day' ? (ar ? 'اليوم' : 'Day') : p === 'week' ? (ar ? 'الأسبوع' : 'Week') : (ar ? 'الشهر' : 'Month')}
                </button>
              ))}
            </div>
            {canAssign && <button onClick={() => setCoverageOpen(true)} className={btnGold}>{ar ? 'تغطية غياب' : 'Cover Absence'}</button>}
            {canPoints && <button onClick={() => setPointsOpen(true)} className={btnNavy}>{ar ? 'إعدادات النقاط' : 'Points Settings'}</button>}
            {!pointsEnabled && <span className="text-xs font-bold text-amber-600">{ar ? 'النقاط متوقفة من الإعدادات' : 'Points are disabled in settings'}</span>}
          </div>
          {/* Attendance strip */}
          <div className="flex flex-wrap gap-1.5 shrink-0 text-xs">
            {team.map((m) => (
              <span key={m.user_id ?? m.full_name} className={`px-2.5 py-1.5 rounded-lg border font-bold ${m.attendance === 'ABSENT' || m.attendance === 'LEAVE' ? 'bg-rose-50 text-rose-700 border-rose-200' : m.attendance === 'LATE' ? 'bg-amber-50 text-amber-700 border-amber-200' : 'bg-emerald-50 text-emerald-700 border-emerald-200'}`}>
                {m.full_name} — {m.attendance === 'PRESENT' ? (ar ? 'حاضر' : 'Present') : m.attendance === 'LATE' ? (ar ? 'متأخر' : 'Late') : m.attendance === 'ABSENT' ? (ar ? 'غائب' : 'Absent') : (ar ? 'إجازة' : 'On leave')}
              </span>
            ))}
            {team.length === 0 && <span className="text-xs text-slate-500">{ar ? 'لا يوجد فريق نظافة مسجل' : 'No housekeeping team registered'}</span>}
          </div>
          <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-2 gap-2">
            {/* Workload cards */}
            <div className="rounded-xl border bg-white dark:bg-slate-900 p-3 space-y-2 overflow-hidden">
              <div className="font-extrabold text-sm flex items-center gap-2"><Users className="w-4 h-4 text-[#c9a227]" />{ar ? 'عبء العمل اليوم' : 'Today’s Workload'}</div>
              {team.map((m) => (
                <div key={m.user_id ?? m.full_name} className="flex items-center justify-between gap-2 p-2 rounded-lg border text-xs">
                  <div><div className="font-bold">{m.full_name}</div><div className="text-slate-500">{m.shift_name}</div>{m.user_id !== null && m.employee_id === null && <div className="text-amber-700 font-bold">{ar ? 'غير مربوط بموظف — النقاط لن تظهر في الترتيب' : 'Not linked to an employee — points will not appear in the ranking'}</div>}</div>
                  <div className="text-center"><div className="font-black text-base">{m.open_tasks}</div><div className="text-slate-500 text-[10px]">{ar ? 'مفتوحة' : 'open'}</div></div>
                  <div className="text-center"><div className="font-black text-base text-emerald-600">{m.done_tasks}</div><div className="text-slate-500 text-[10px]">{ar ? 'منجزة' : 'done'}</div></div>
                  <div className="text-center"><div className="font-black text-base text-[#c9a227]">{m.points_today}</div><div className="text-slate-500 text-[10px]">{ar ? 'نقاط اليوم' : 'pts today'}</div></div>
                  <div className="text-center"><div className="font-black text-base">{m.avg_score !== null ? m.avg_score : '—'}</div><div className="text-slate-500 text-[10px]">{ar ? 'متوسط الفحص' : 'avg score'}</div></div>
                </div>
              ))}
              {team.length === 0 && <div className="text-xs text-slate-500">{ar ? 'لا يوجد فريق بعد' : 'No team yet'}</div>}
              {/* Floor heat map */}
              <div className="pt-1">
                <div className="font-bold text-xs mb-1">{ar ? 'خريطة الأدوار — حالة الغرف' : 'Floor Map — Room States'}</div>
                {(board?.heatMap || []).map((f) => (
                  <div key={f.floor_id} className="flex items-center gap-1.5 py-0.5 text-xs">
                    <span className="w-16 shrink-0 font-bold text-slate-500 truncate">{f.floor_name}</span>
                    <div className="flex flex-wrap gap-1">
                      {f.rooms.map((r) => (
                        <span key={r.room_id} title={`#${r.room_number} — ${HK_AR[r.hk_status] || r.hk_status}`} className={`w-7 h-6 rounded flex items-center justify-center text-[10px] font-black border ${HK_CLS[r.hk_status] || ''}`}>{r.room_number}</span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
            {/* Leaderboard */}
            <div className="rounded-xl border bg-white dark:bg-slate-900 p-3 space-y-2 overflow-hidden">
              <div className="font-extrabold text-sm flex items-center gap-2"><Trophy className="w-4 h-4 text-[#c9a227]" />{ar ? 'لوحة النقاط' : 'Leaderboard'} <span className="text-slate-400 font-normal text-xs">({leaderPeriod === 'day' ? (ar ? 'اليوم' : 'Day') : leaderPeriod === 'week' ? (ar ? 'الأسبوع' : 'Week') : (ar ? 'الشهر' : 'Month')})</span></div>
              {leader.length === 0 && <div className="text-xs text-slate-500">{ar ? 'لا توجد نقاط بعد في هذه الفترة — النقاط تُحتسب عند اعتماد غرفة جاهزة بعد فحص ناجح' : 'No points yet in this period — points are awarded when a room is marked Ready after a passed inspection'}</div>}
              {leader.map((r, i) => (
                <div key={r.employee_id} className={`p-2 rounded-lg border text-xs ${i === 0 ? 'bg-amber-50 dark:bg-amber-900/20 border-amber-300' : ''}`}>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-black text-base w-6 text-center">{i + 1}</span>
                      {i === 0 && <Star className="w-4 h-4 text-[#c9a227]" />}
                      <span className="font-bold">{r.full_name}</span>
                    </div>
                    <div className="flex items-center gap-3">
                      <span>{r.rooms_completed} {ar ? 'غرفة' : 'rooms'}</span>
                      <span>{ar ? 'متوسط' : 'avg'} {r.avg_score !== null ? r.avg_score : '—'}</span>
                      <span className="font-black text-base text-[#c9a227]">{r.points} {ar ? 'نقطة' : 'pts'}</span>
                    </div>
                  </div>
                  <div className="text-[11px] text-slate-500 mt-1">
                    {Object.entries(r.breakdown).map(([k2, v]) => `${k2}: ${v > 0 ? '+' : ''}${v}`).join(' • ')}
                  </div>
                </div>
              ))}
              <div className="text-[11px] text-slate-500 pt-1">
                {ar ? 'القاعدة: مغادرة 10 • إقامة 4 • عميق 20 • تسليم 15 • لمسات 3 • حظر وصول +5 • مبكر +2 • درجة عالية +3 • تغطية +3 • فشل −5 • تأخير −2 — كل القيم من الإعدادات' : 'Base: checkout 10 • stayover 4 • deep 20 • turnover 15 • touch-up 3 • blocking +5 • early +2 • high score +3 • cover +3 • fail −5 • late −2 — all values from settings'}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ===== TAB — POINTS RANKING (ترتيب النقاط) ===== */}
      {tab === 'points' && (
        <div className="flex-1 min-h-0 flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <div className="flex gap-1 text-xs">
              {(['day', 'week', 'month', 'all'] as const).map((p) => (
                <button key={p} onClick={() => setLeaderPeriod(p)} className={`px-3 py-1.5 rounded-lg font-bold ${leaderPeriod === p ? 'bg-[#0d2a45] text-white' : 'bg-white dark:bg-slate-900 border'}`}>
                  {p === 'day' ? (ar ? 'اليوم' : 'Day') : p === 'week' ? (ar ? 'الأسبوع' : 'Week') : p === 'month' ? (ar ? 'الشهر' : 'Month') : (ar ? 'كل الأوقات' : 'All-time')}
                </button>
              ))}
            </div>
            {leaderAllFallback && <span className="text-[11px] text-amber-700 font-bold">{ar ? 'عرض الشهر بدلاً من كل الأوقات (الخادم لا يدعمها بعد)' : 'Showing month instead of all-time (server does not support it yet)'}</span>}
            {!pointsEnabled && <span className="text-xs font-bold text-amber-600">{ar ? 'النقاط متوقفة من الإعدادات' : 'Points are disabled in settings'}</span>}
          </div>
          {/* Unlinked-user warning: a task assigned to a user with no
              employee link earns points that never appear in the ranking. */}
          {unlinked.length > 0 && (
            <div className="shrink-0 p-3 rounded-xl border border-amber-300 bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-200 text-xs space-y-1">
              <div className="font-extrabold flex items-center gap-1.5"><AlertTriangle className="w-4 h-4" />{ar ? 'المهمة مسندة لمستخدم غير مربوط بموظف — النقاط لن تظهر في الترتيب' : 'A task is assigned to a user with no linked employee — the points will not appear in the ranking'}</div>
              <div>{unlinked.map((m) => m.full_name).join('، ')}</div>
              <div>{ar ? 'اربط كل مستخدم بموظف من صفحة الموظفون (زر «تعديل» ثم «ربط بحساب دخول») لتظهر نقاطه من المهام القادمة.' : 'Link each user to an employee from the Employees page (Edit → link to a login account) so future points appear.'}</div>
              {onNavigate && <button onClick={() => onNavigate('hr_employees')} className={btnGold + ' mt-1'}>{ar ? 'فتح الموظفون للربط' : 'Open Employees to link'}</button>}
            </div>
          )}
          {/* Medals — top 3 */}
          {ptsPageRows.length > 0 && ptsPage === 1 && (
            <div className="grid grid-cols-3 gap-2 shrink-0 text-center">
              {ptsPageRows.slice(0, 3).map((r, i) => (
                <div key={r.employee_id} className={`rounded-xl border p-3 ${i === 0 ? 'bg-amber-50 dark:bg-amber-900/20 border-amber-300' : i === 1 ? 'bg-slate-50 dark:bg-slate-800 border-slate-300' : 'bg-orange-50 dark:bg-orange-900/20 border-orange-300'}`}>
                  <Medal className={`w-7 h-7 mx-auto ${i === 0 ? 'text-[#c9a227]' : i === 1 ? 'text-slate-400' : 'text-orange-400'}`} />
                  <div className="font-extrabold text-sm truncate">{r.full_name}</div>
                  <div className="font-black text-lg text-[#c9a227]">{r.points} {ar ? 'نقطة' : 'pts'}</div>
                  <div className="text-[11px] text-slate-500">{r.rooms_completed} {ar ? 'غرفة' : 'rooms'}{r.avg_score !== null ? ` • ${ar ? 'متوسط' : 'avg'} ${r.avg_score}` : ''}</div>
                </div>
              ))}
            </div>
          )}
          {/* Ranked list with breakdown by event type */}
          <div className="flex-1 min-h-0 flex flex-col gap-1.5">
            {ptsPageRows.length === 0 && <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">{ar ? 'لا توجد نقاط بعد في هذه الفترة — النقاط تُحتسب عند اعتماد غرفة جاهزة بعد فحص ناجح' : 'No points yet in this period — points are awarded when a room is marked Ready after a passed inspection'}</div>}
            {ptsPageRows.map((r, i) => {
              const rank = (ptsPage - 1) * perPage + i + 1;
              return (
                <div key={r.employee_id} className={`flex-1 min-h-0 flex items-center gap-2 px-3 rounded-xl border bg-white dark:bg-slate-900 ${rank === 1 ? 'border-amber-300' : ''}`}>
                  <span className={`w-7 h-7 rounded-full flex items-center justify-center font-black text-sm shrink-0 ${rank === 1 ? 'bg-[#c9a227] text-slate-950' : rank === 2 ? 'bg-slate-300 text-slate-800' : rank === 3 ? 'bg-orange-300 text-slate-800' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'}`}>{rank}</span>
                  {rank === 1 && <Star className="w-4 h-4 text-[#c9a227] shrink-0" />}
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-bold truncate">{r.full_name}</div>
                    <div className="text-[11px] text-slate-500 truncate">
                      {Object.entries(r.breakdown).map(([k2, v]) => `${k2}: ${v > 0 ? '+' : ''}${v}`).join(' • ') || (ar ? 'لا توجد تفاصيل' : 'No breakdown')}
                    </div>
                  </div>
                  <span className="text-[11px] text-slate-500 shrink-0">{r.rooms_completed} {ar ? 'غرفة' : 'rooms'}</span>
                  <span className="text-[11px] text-slate-500 shrink-0">{ar ? 'متوسط' : 'avg'} {r.avg_score !== null ? r.avg_score : '—'}</span>
                  <span className="font-black text-base text-[#c9a227] shrink-0">{r.points} {ar ? 'نقطة' : 'pts'}</span>
                </div>
              );
            })}
            {ptsPageRows.length > 0 && ptsPageRows.length < perPage && <div className="flex-1" />}
          </div>
          <div className="shrink-0 flex items-center justify-center gap-1 text-xs">
            <button disabled={ptsPage <= 1} onClick={() => setPtsPage(ptsPage - 1)} className={btnGhost}>‹</button>
            {Array.from({ length: ptsTotal }, (_, i) => i + 1).map((p) => (
              <button key={p} onClick={() => setPtsPage(p)} className={`w-7 h-7 rounded-lg font-bold ${p === ptsPage ? 'bg-[#0d2a45] text-white' : 'border bg-white dark:bg-slate-900'}`}>{p}</button>
            ))}
            <button disabled={ptsPage >= ptsTotal} onClick={() => setPtsPage(ptsPage + 1)} className={btnGhost}>›</button>
            <span className="text-slate-500 ms-2">{leader.length} {ar ? 'موظف في الترتيب' : 'employees ranked'}</span>
          </div>
          <div className="text-[11px] text-slate-500 shrink-0">
            {ar ? 'النقاط تقدير فقط — لا تدخل في الراتب. الدفتر لا يُعدَّل: الترتيب مجموع فوق دفتر النقاط، لا رقم مخزّن.' : 'Points are recognition only — they do not enter salary. The ledger is append-only: the ranking is a SUM over the ledger, never a stored total.'}
          </div>
        </div>
      )}

      {/* ===== TAB 3 — MY ROOMS ===== */}
      {tab === 'mine' && (
        <div className="flex-1 min-h-0 flex flex-col gap-1.5">
          <div className="shrink-0 text-xs text-slate-500 font-bold">
            {me ? `${ar ? 'غرف' : 'Rooms of'} ${me.fullName} — ${mineTasks.length} ${ar ? 'مهمة اليوم' : 'tasks today'}` : ''}
          </div>
          {minePageTasks.length === 0 && <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">{ar ? 'مفيش غرف عليك النهاردة — اسأل المشرف لو مستني شغل' : 'No rooms assigned to you today'}</div>}
          {minePageTasks.map((t) => taskRow(t, true))}
          {minePageTasks.length > 0 && minePageTasks.length < perPage && <div className="flex-1" />}
          <div className="shrink-0 flex items-center justify-center gap-1 text-xs">
            <button disabled={minePage <= 1} onClick={() => setMinePage(minePage - 1)} className={btnGhost}>‹</button>
            {Array.from({ length: mineTotal }, (_, i) => i + 1).map((p) => (
              <button key={p} onClick={() => setMinePage(p)} className={`w-7 h-7 rounded-lg font-bold ${p === minePage ? 'bg-[#0d2a45] text-white' : 'border bg-white dark:bg-slate-900'}`}>{p}</button>
            ))}
            <button disabled={minePage >= mineTotal} onClick={() => setMinePage(minePage + 1)} className={btnGhost}>›</button>
          </div>
        </div>
      )}

      {/* ===== TAB 4 — LOST & FOUND ===== */}
      {tab === 'lost' && (
        <div className="flex-1 min-h-0 flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <div className="flex gap-1 text-xs">
              {([['', ar ? 'الكل' : 'All'], ['HELD', ar ? 'محفوظة' : 'Held'], ['CLAIMED', ar ? 'مُستلمة' : 'Claimed'], ['HANDED_TO_GUEST', ar ? 'سُلّمت للضيف' : 'Handed to Guest'], ['DISPOSED', ar ? 'أُتلفت' : 'Disposed']] as const).map(([s, label]) => (
                <button key={s} onClick={() => setLostFilter(s)} className={`px-2.5 py-1.5 rounded-lg font-bold ${lostFilter === s ? 'bg-[#0d2a45] text-white' : 'bg-white dark:bg-slate-900 border'}`}>{label}</button>
              ))}
            </div>
            <button onClick={() => setLostNewOpen(true)} className={btnGold + ' flex items-center gap-1'}><Plus className="w-3.5 h-3.5" />{ar ? 'تسجيل مفقود' : 'Record Found Item'}</button>
          </div>
          <div className="flex-1 min-h-0 flex flex-col gap-1.5">
            {lostPageItems.length === 0 && <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">{ar ? 'لا توجد مفقودات مسجلة' : 'No lost & found items recorded'}</div>}
            {lostPageItems.map((it) => (
              <div key={it.id} className="flex-1 min-h-0 flex items-center gap-2 px-3 rounded-xl border bg-white dark:bg-slate-900">
                <Package className="w-4 h-4 text-[#c9a227] shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-bold truncate">{it.item_name}{it.room_number ? ` — #${it.room_number}` : ''}</div>
                  <div className="text-[11px] text-slate-500 truncate">{it.description}{it.found_by_name ? ` • ${ar ? 'وجدها' : 'Found by'} ${it.found_by_name}` : ''} • {it.found_at.slice(0, 10)}</div>
                </div>
                <span className={`shrink-0 px-2 py-0.5 rounded-full text-[10px] font-bold border ${it.status === 'HELD' ? 'bg-amber-100 text-amber-800 border-amber-200' : it.status === 'DISPOSED' ? 'bg-slate-100 text-slate-500' : 'bg-emerald-100 text-emerald-800 border-emerald-200'}`}>{statusLabel(it.status, ar)}</span>
                {it.status === 'HELD' && (
                  <>
                    <button onClick={() => setClaimItem(it)} className={btnNavy + ' shrink-0'}>{ar ? 'تسليم / استلام' : 'Hand Over'}</button>
                    <button onClick={() => act(() => apiFetch(`/api/housekeeping/lost-found/${it.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'DISPOSED' }) }), ar ? 'تم إتلاف العنصر' : 'Item disposed')} className={btnGhost + ' shrink-0'}>{ar ? 'إتلاف' : 'Dispose'}</button>
                  </>
                )}
              </div>
            ))}
            {lostPageItems.length > 0 && lostPageItems.length < perPage && <div className="flex-1" />}
          </div>
          <div className="shrink-0 flex items-center justify-center gap-1 text-xs">
            <button disabled={lostPage <= 1} onClick={() => setLostPage(lostPage - 1)} className={btnGhost}>‹</button>
            {Array.from({ length: lostTotal }, (_, i) => i + 1).map((p) => (
              <button key={p} onClick={() => setLostPage(p)} className={`w-7 h-7 rounded-lg font-bold ${p === lostPage ? 'bg-[#0d2a45] text-white' : 'border bg-white dark:bg-slate-900'}`}>{p}</button>
            ))}
            <button disabled={lostPage >= lostTotal} onClick={() => setLostPage(lostPage + 1)} className={btnGhost}>›</button>
          </div>
        </div>
      )}

      {/* ===== TAB 5 — MAINTENANCE (صيانة وأعطال الغرف) ===== */}
      {tab === 'maintenance' && (
        <div className="flex-1 min-h-0 flex flex-col gap-2">
          <div className="rounded-xl border bg-white dark:bg-slate-900 p-3 shrink-0">
            <div className="flex flex-wrap items-center gap-2">
              <div className="font-extrabold text-sm flex items-center gap-2">
                <Wrench className="w-4 h-4 text-rose-500" />{ar ? 'صيانة وأعطال الغرف' : 'Room Maintenance & Faults'}
                <button
                  onClick={() => setFaultHelpOpen(true)}
                  title={ar ? 'إيه دي؟ شرح الصيانة والأعطال' : 'What is this?'}
                  aria-label={ar ? 'شرح الصيانة والأعطال' : 'Maintenance help'}
                  className="w-5 h-5 rounded-full bg-amber-400 text-slate-950 text-[11px] font-extrabold leading-none hover:bg-amber-300"
                >!</button>
              </div>
              {maintSummary && (
                <div className="flex flex-wrap gap-1.5 text-[11px] font-bold">
                  <span className="px-2 py-0.5 rounded-full bg-rose-100 text-rose-800">{ar ? 'أعطال مفتوحة' : 'Open'}: {maintSummary.open}</span>
                  <span className="px-2 py-0.5 rounded-full bg-red-600 text-white">{ar ? 'عاجلة' : 'Urgent'}: {maintSummary.urgent}</span>
                  <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800">{ar ? 'بدون تعيين' : 'Unassigned'}: {maintSummary.unassigned}</span>
                  <span className="px-2 py-0.5 rounded-full bg-slate-700 text-white">{ar ? 'غرف خارج الخدمة' : 'Out of order'}: {maintSummary.outOfOrderRooms}</span>
                </div>
              )}
              <div className="ms-auto flex items-center gap-2">
                <select value={ticketFilter} onChange={(e) => setTicketFilter(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs font-bold">
                  <option value="OPEN_ALL">{ar ? 'المفتوحة' : 'Open'}</option>
                  <option value="ALL">{ar ? 'الكل' : 'All'}</option>
                  {Object.entries(FAULT_STATUS_AR).map(([k, v]) => <option key={k} value={k}>{ar ? v : k}</option>)}
                </select>
                {canReportFault && (
                  <button onClick={() => setFaultOpen(true)} className="px-3 py-1.5 rounded-lg bg-rose-600 text-white text-xs font-bold hover:bg-rose-700">
                    {ar ? '+ الإبلاغ عن عطل' : '+ Report Fault'}
                  </button>
                )}
              </div>
            </div>
          </div>
          <div className="flex-1 min-h-0 flex flex-col gap-1.5">
            {tkPageItems.map((tk) => {
              const terminal = ['COMPLETED', 'CANCELLED'].includes(tk.status);
              const ooo = tk.stop_sale_room === true || Number(tk.stop_sale_room) === 1;
              return (
                <div key={tk.id} className="flex-1 min-h-0 flex items-center gap-2 px-3 rounded-xl border bg-white dark:bg-slate-900">
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-bold truncate">
                      {tk.ticket_number}{tk.room_number ? ` • ${ar ? 'غرفة' : 'Room'} ${tk.room_number}` : ` • ${ar ? 'مرافق عامة' : 'General'}`}
                      {' • '}{ar ? (FAULT_CATEGORY_AR[tk.category || 'GENERAL'] || tk.category) : tk.category}
                      {' • '}<span className={tk.priority === 'URGENT' ? 'text-red-600' : tk.priority === 'HIGH' ? 'text-rose-500' : 'text-slate-500'}>{ar ? (FAULT_PRIORITY_AR[tk.priority] || tk.priority) : tk.priority}</span>
                      {ooo && !terminal && <span className="ms-1 px-1.5 py-0.5 rounded-full bg-slate-700 text-white text-[10px]">{ar ? 'خارج الخدمة — محظورة من الحجز' : 'Out of order'}</span>}
                    </div>
                    <div className="text-[11px] text-slate-500 truncate">
                      {tk.title}
                      {tk.assigned_employee_name || tk.assigned_name
                        ? ` • ${ar ? 'المسؤول' : 'Assigned'}: ${tk.assigned_employee_name || tk.assigned_name}`
                        : ` • ${ar ? 'بدون تعيين' : 'Unassigned'}`}
                      {tk.reported_by_name ? ` • ${ar ? 'بلّغ' : 'By'}: ${tk.reported_by_name}` : ''}
                      {tk.resolution_notes ? ` • ${tk.resolution_notes}` : ''}
                    </div>
                  </div>
                  {tk.photo_path && (
                    <button
                      className="text-[11px] font-bold text-sky-700 underline shrink-0"
                      onClick={async () => {
                        const r = await fetch(apiUrl(`/api/maintenance/tickets/${tk.id}/photo`), { headers: { Authorization: `Bearer ${getStoredToken() || ''}` } });
                        if (r.ok) window.open(URL.createObjectURL(await r.blob()), '_blank');
                      }}
                    >{ar ? 'الصورة' : 'Photo'}</button>
                  )}
                  {tk.room_id && (
                    <button onClick={() => setHistoryRoomId(Number(tk.room_id))} className={btnGhost + ' shrink-0'}>
                      {ar ? 'تاريخ الغرفة' : 'Room History'}
                    </button>
                  )}
                  {canAssignFault && !terminal && (
                    <select
                      value={tk.assigned_employee_id || ''}
                      title={ar ? 'تعيين لموظف' : 'Assign to staff'}
                      onChange={(e) => act(
                        () => apiFetch(`/api/maintenance/tickets/${tk.id}`, { method: 'PATCH', body: JSON.stringify({ assignedEmployeeId: e.target.value ? Number(e.target.value) : null }) }),
                        ar ? 'تم تعيين البلاغ' : 'Fault assigned'
                      )}
                      className="px-2 py-1 rounded-lg border bg-white dark:bg-slate-800 text-xs max-w-[150px]"
                    >
                      <option value="">{ar ? 'تعيين لموظف…' : 'Assign…'}</option>
                      {maintStaff.map((m) => <option key={m.id} value={m.id}>{m.full_name}</option>)}
                    </select>
                  )}
                  {canOperateFault && !terminal ? (
                    <select
                      value={tk.status}
                      onChange={(e) => {
                        const st = e.target.value;
                        const notes = st === 'COMPLETED' ? (window.prompt(ar ? 'ملاحظات الإصلاح (اختياري):' : 'Resolution notes (optional):') || '') : '';
                        act(
                          () => apiFetch(`/api/maintenance/tickets/${tk.id}`, { method: 'PATCH', body: JSON.stringify({ status: st, resolutionNotes: notes }) }),
                          st === 'COMPLETED' ? (ar ? 'تم الإصلاح — لو ده آخر بلاغ إيقاف، الغرفة رجعت للخدمة (تحتاج تنظيف)' : 'Resolved') : (ar ? 'تم تحديث حالة البلاغ' : 'Status updated')
                        );
                      }}
                      className="px-2 py-1 rounded-lg border bg-white dark:bg-slate-800 text-xs font-bold"
                    >
                      {Object.entries(FAULT_STATUS_AR).map(([k2, v]) => <option key={k2} value={k2}>{ar ? v : k2}</option>)}
                    </select>
                  ) : (
                    <span className="px-2 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-xs font-bold shrink-0">
                      {ar ? (FAULT_STATUS_AR[tk.status] || tk.status) : tk.status}
                    </span>
                  )}
                </div>
              );
            })}
            {tkPageItems.length === 0 && <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">{ar ? 'لا توجد أعطال في هذا العرض — الغرف سليمة' : 'No faults in this view'}</div>}
            {tkPageItems.length > 0 && tkPageItems.length < perPage && <div className="flex-1" />}
          </div>
          <div className="shrink-0 flex items-center justify-center gap-1 text-xs">
            <button disabled={tkPage <= 1} onClick={() => setTkPage(tkPage - 1)} className={btnGhost}>‹</button>
            {Array.from({ length: tkTotal }, (_, i) => i + 1).map((p) => (
              <button key={p} onClick={() => setTkPage(p)} className={`w-7 h-7 rounded-lg font-bold ${p === tkPage ? 'bg-[#0d2a45] text-white' : 'border bg-white dark:bg-slate-900'}`}>{p}</button>
            ))}
            <button disabled={tkPage >= tkTotal} onClick={() => setTkPage(tkPage + 1)} className={btnGhost}>›</button>
          </div>
        </div>
      )}

      {faultOpen && (
        <FaultReportModal
          lang={lang} rooms={rooms} staff={maintStaff} simple={isCleaner} initialRoomId={faultRoomId}
          onClose={() => { setFaultOpen(false); setFaultRoomId(null); }}
          onDone={async () => { setFaultOpen(false); setFaultRoomId(null); setMsg(ar ? 'تمام، العطل اتبلغ للمشرف' : 'Fault reported'); await load(); }}
        />
      )}
      {faultHelpOpen && (
        <ModalShell title={ar ? 'إيه دي؟ — صيانة وأعطال الغرف' : 'What is this? — Room faults'} onClose={() => setFaultHelpOpen(false)}>
          <div className="space-y-2 text-sm leading-relaxed">
            <p>{ar ? 'هنا بتبلّغ عن أي عطل في غرفة (سباكة، كهرباء، تكييف…) وتعيّنه لموظف مسؤول، وتتابع حالته: جديد ← قيد الإصلاح ← تم الإصلاح.' : 'Report a room fault, assign it to a staff member, and track it: New → In progress → Resolved.'}</p>
            <p>{ar ? 'لو العطل يمنع بيع الغرفة، فعّل «إخراج الغرفة من الخدمة»: الغرفة هتتحظر فورًا من الحجز ومن معالج الحجز وتظهر «خارج الخدمة» في كروكي الغرف، ومش هترجع للبيع غير لما آخر بلاغ إيقاف عليها يتقفل (وبعدها تحتاج تنظيف).' : 'Out-of-order rooms are blocked from booking and the wizard, and badged on the room map, until the last blocking fault is resolved.'}</p>
            <p>{ar ? 'لو الغرفة عليها حجز حالي أو قادم، السيستم هيحذّرك ويوريك الحجوزات قبل ما يخرجها من الخدمة — الحجوزات الحالية مش بتتلغي لوحدها.' : 'If the room has current/future bookings you get a warning listing them first; existing bookings are never auto-cancelled.'}</p>
            <p>{ar ? 'الصورة اختيارية. «تاريخ الغرفة» بيوريك كل أعطال الغرفة دي قبل كده ومين صلّحها وإمتى.' : 'Photo is optional. Room History shows every past fault for that room.'}</p>
          </div>
        </ModalShell>
      )}
      {historyRoomId && (
        <RoomFaultHistoryModal lang={lang} roomId={historyRoomId} onClose={() => setHistoryRoomId(null)} />
      )}

      {createOpen && <CreateTaskModal lang={lang} rooms={rooms} team={team} workDate={workDate} onClose={() => setCreateOpen(false)} onDone={async () => { setCreateOpen(false); await load(); }} />}
      {assignOpen && <AssignModal lang={lang} tasks={tasks.filter((t) => t.status === 'PENDING')} team={team} workDate={workDate} onClose={() => setAssignOpen(false)} onDone={async () => { setAssignOpen(false); await load(); }} />}
      {coverageOpen && <CoverageModal lang={lang} team={team} workDate={workDate} onClose={() => setCoverageOpen(false)} onDone={async () => { setCoverageOpen(false); await load(); }} />}
      {detailTask && <TaskDetailModal lang={lang} task={detailTask} canInspect={canInspect} onClose={() => setDetailTask(null)} onTick={(itemId) => toggleChecklist(detailTask, itemId)} onTickAll={() => toggleAllChecklist(detailTask)} onTransition={async (status, extra) => { await transition(detailTask, status, extra); setDetailTask(null); }} onInspect={() => { setInspectTask(detailTask); setDetailTask(null); }} />}
      {inspectTask && <InspectModal lang={lang} task={inspectTask} onClose={() => setInspectTask(null)} onDone={async () => { setInspectTask(null); await load(); await loadLeader(leaderPeriod); }} />}
      {lostNewOpen && <LostNewModal lang={lang} rooms={rooms} tasks={tasks} onClose={() => setLostNewOpen(false)} onDone={async () => { setLostNewOpen(false); await load(); }} />}
      {claimItem && <ClaimModal lang={lang} item={claimItem} onClose={() => setClaimItem(null)} onDone={async () => { setClaimItem(null); await load(); }} />}
      {pointsOpen && <PointsSettingsModal lang={lang} onClose={() => setPointsOpen(false)} onDone={async () => { setPointsOpen(false); await load(); await loadLeader(leaderPeriod); }} />}
    </div>
  );
};

// ===== Fault report popup (بلاغ عطل) =====
function FaultReportModal({ lang, rooms, staff, simple, initialRoomId, onClose, onDone }: {
  lang: Lang; rooms: RoomOpt[]; staff: MaintStaff[]; simple?: boolean; initialRoomId?: number | null; onClose: () => void; onDone: () => void;
}) {
  const ar = lang === 'ar';
  const [roomId, setRoomId] = useState(initialRoomId ? String(initialRoomId) : '');
  const [category, setCategory] = useState('GENERAL');
  const [priority, setPriority] = useState('MEDIUM');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [assignedEmployeeId, setAssignedEmployeeId] = useState('');
  const [stopSale, setStopSale] = useState(false);
  const [oooFrom, setOooFrom] = useState('');
  const [oooUntil, setOooUntil] = useState('');
  const [photoDataUrl, setPhotoDataUrl] = useState('');
  const [err, setErr] = useState('');
  const [conflicts, setConflicts] = useState<Array<{ bookingNumber: string; guestName: string; checkInDate: string; checkOutDate: string }> | null>(null);
  const [busy, setBusy] = useState(false);

  const onPhoto = (f: File | undefined) => {
    if (!f) { setPhotoDataUrl(''); return; }
    if (f.size > 3 * 1024 * 1024) { setErr(ar ? 'حجم الصورة أكبر من 3 ميجا — صغّرها وحاول تاني' : 'Photo over 3 MB'); return; }
    const reader = new FileReader();
    reader.onload = () => setPhotoDataUrl(String(reader.result || ''));
    reader.readAsDataURL(f);
  };

  const submit = async (confirmOutOfOrder: boolean, titleOverride?: string) => {
    setBusy(true); setErr('');
    try {
      await apiFetch('/api/maintenance/tickets', {
        method: 'POST',
        body: JSON.stringify({
          roomId: roomId ? Number(roomId) : null, category, priority, title: titleOverride || title, description,
          assignedEmployeeId: assignedEmployeeId ? Number(assignedEmployeeId) : null,
          stopSaleRoom: stopSale, confirmOutOfOrder,
          oooFrom: oooFrom || null, oooUntil: oooUntil || null,
          photoDataUrl: photoDataUrl || undefined
        })
      });
      onDone();
    } catch (e) {
      const ae = e as ApiError;
      const data = ae.data as { conflicts?: typeof conflicts } | undefined;
      if (ae.code === 'OOO_CONFLICT' && data?.conflicts) {
        setConflicts(data.conflicts);
        setErr(ae.message);
      } else {
        setErr(ae.message || (ar ? 'تعذر تسجيل البلاغ' : 'Could not report fault'));
      }
    } finally { setBusy(false); }
  };

  if (simple) {
    const room = rooms.find((r) => String(r.id) === roomId);
    const cats: Array<[string, string]> = [['PLUMBING', 'سباكة / مياه'], ['ELECTRICAL', 'كهرباء / نور'], ['AC', 'تكييف'], ['GENERAL', 'حاجة تانية']];
    return (
      <ModalShell title={ar ? `عطل في غرفة ${room?.room_number || ''}` : 'Room fault'} onClose={onClose}>
        <div className="space-y-3">
          <div className="text-base font-extrabold">{ar ? 'إيه اللي بايظ؟ دوس على واحدة' : 'What is broken?'}</div>
          <div className="grid grid-cols-2 gap-2">
            {cats.map(([k, label]) => (
              <button key={k} onClick={() => setCategory(k)} className={`min-h-16 rounded-2xl border-2 text-lg font-black ${category === k ? 'bg-[#0d2a45] text-white border-[#0d2a45]' : 'bg-white dark:bg-slate-800'}`}>{ar ? label : k}</button>
            ))}
          </div>
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={ar ? 'اكتب كلمتين لو تقدر (مش لازم)' : 'A few words (optional)'} className="w-full px-4 py-4 rounded-2xl border-2 text-base" />
          {err && <div className="p-3 rounded-xl bg-rose-50 border border-rose-300 text-rose-800 text-base font-bold">{err}</div>}
          <button disabled={busy} onClick={() => submit(false, title.trim() || FAULT_CATEGORY_AR[category] || 'عطل')} className="w-full min-h-16 rounded-2xl bg-rose-600 text-white text-xl font-black disabled:opacity-40">
            {busy ? (ar ? 'بيتبعت…' : 'Sending…') : (ar ? 'ابعت العطل للمشرف' : 'Send fault')}
          </button>
          <button onClick={onClose} className="w-full min-h-12 rounded-2xl border text-base font-bold">{ar ? 'رجوع' : 'Back'}</button>
        </div>
      </ModalShell>
    );
  }
  return (
    <ModalShell title={ar ? 'الإبلاغ عن عطل' : 'Report a Fault'} onClose={onClose} wide>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {err && <div className="md:col-span-2 p-2 rounded bg-rose-50 text-rose-700 text-xs font-bold">{err}</div>}
        {conflicts && conflicts.length > 0 && (
          <div className="md:col-span-2 p-2 rounded bg-amber-50 border border-amber-300 text-amber-900 text-xs space-y-1">
            <div className="font-extrabold">{ar ? 'حجوزات حالية/قادمة على الغرفة:' : 'Current/future bookings on this room:'}</div>
            {conflicts.map((c, i) => (
              <div key={i}>{c.bookingNumber} — {c.guestName} ({c.checkInDate} ← {c.checkOutDate})</div>
            ))}
            <div>{ar ? 'الحجوزات دي مش هتتلغي لوحدها — رتّب نقل النزلاء الأول لو لازم.' : 'These bookings are not auto-cancelled.'}</div>
          </div>
        )}
        <div><label className="text-xs font-bold">{ar ? 'الغرفة' : 'Room'}</label>
          <select value={roomId} onChange={(e) => { setRoomId(e.target.value); setConflicts(null); }} className={inputCls}>
            <option value="">{ar ? 'مرافق عامة (بدون غرفة)' : 'General facility'}</option>
            {rooms.map((r) => <option key={r.id} value={r.id}>{ar ? 'غرفة' : 'Room'} {r.room_number}</option>)}
          </select></div>
        <div><label className="text-xs font-bold">{ar ? 'تصنيف العطل' : 'Category'}</label>
          <select value={category} onChange={(e) => setCategory(e.target.value)} className={inputCls}>
            {Object.entries(FAULT_CATEGORY_AR).map(([k, v]) => <option key={k} value={k}>{ar ? v : k}</option>)}
          </select></div>
        <div><label className="text-xs font-bold">{ar ? 'الأولوية' : 'Priority'}</label>
          <select value={priority} onChange={(e) => setPriority(e.target.value)} className={inputCls}>
            {Object.entries(FAULT_PRIORITY_AR).map(([k, v]) => <option key={k} value={k}>{ar ? v : k}</option>)}
          </select></div>
        <div><label className="text-xs font-bold">{ar ? 'تعيين لموظف (اختياري)' : 'Assign to staff (optional)'}</label>
          <select value={assignedEmployeeId} onChange={(e) => setAssignedEmployeeId(e.target.value)} className={inputCls}>
            <option value="">{ar ? 'بدون تعيين دلوقتي' : 'Unassigned for now'}</option>
            {staff.map((m) => <option key={m.id} value={m.id}>{m.full_name}{m.department ? ` — ${m.department}` : ''}</option>)}
          </select></div>
        <div className="md:col-span-2"><label className="text-xs font-bold">{ar ? 'وصف العطل *' : 'Fault title *'}</label>
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={ar ? 'مثال: التكييف مش بيبرّد' : 'e.g. AC not cooling'} className={inputCls} /></div>
        <div className="md:col-span-2"><label className="text-xs font-bold">{ar ? 'تفاصيل إضافية' : 'Details'}</label>
          <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} className={inputCls} /></div>
        <div><label className="text-xs font-bold">{ar ? 'صورة العطل (اختياري)' : 'Photo (optional)'}</label>
          <input type="file" accept="image/jpeg,image/png,image/webp" onChange={(e) => onPhoto(e.target.files?.[0])} className={inputCls} />
          {photoDataUrl && <img src={photoDataUrl} alt="" className="mt-1 h-20 rounded-lg border object-cover" />}</div>
        <div className="space-y-2">
          <label className="flex items-center gap-2 text-xs font-bold">
            <input type="checkbox" checked={stopSale} onChange={(e) => { setStopSale(e.target.checked); setConflicts(null); }} />
            <span>{ar ? 'إخراج الغرفة من الخدمة (حظرها من الحجز)' : 'Out of order (block from booking)'}</span>
          </label>
          {stopSale && (
            <div className="grid grid-cols-2 gap-2">
              <div><label className="text-[11px] font-bold">{ar ? 'من' : 'From'}</label>
                <input type="date" value={oooFrom} onChange={(e) => setOooFrom(e.target.value)} className={inputCls} /></div>
              <div><label className="text-[11px] font-bold">{ar ? 'حتى (متوقع)' : 'Until (expected)'}</label>
                <input type="date" value={oooUntil} onChange={(e) => setOooUntil(e.target.value)} className={inputCls} /></div>
            </div>
          )}
        </div>
      </div>
      <div className="flex gap-2 pt-1">
        {conflicts ? (
          <button disabled={busy} onClick={() => submit(true)} className="flex-1 px-3 py-2 rounded-lg bg-amber-500 text-slate-950 text-xs font-extrabold disabled:opacity-40">
            {ar ? 'أكّد: أخرج الغرفة من الخدمة رغم الحجوزات' : 'Confirm out of order despite bookings'}
          </button>
        ) : (
          <button disabled={busy || !title.trim()} onClick={() => submit(false)} className="flex-1 px-3 py-2 rounded-lg bg-rose-600 text-white text-xs font-extrabold disabled:opacity-40">
            {busy ? (ar ? 'جاري التسجيل…' : 'Saving…') : (ar ? 'تسجيل البلاغ' : 'Report Fault')}
          </button>
        )}
        <button onClick={onClose} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
      </div>
    </ModalShell>
  );
}

// ===== Room fault history popup (تاريخ أعطال الغرفة) =====
function RoomFaultHistoryModal({ lang, roomId, onClose }: { lang: Lang; roomId: number; onClose: () => void }) {
  const ar = lang === 'ar';
  const [data, setData] = useState<RoomHistory | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    apiFetch<RoomHistory>(`/api/maintenance/rooms/${roomId}/history`)
      .then(setData)
      .catch((e) => setErr((e as Error).message));
  }, [roomId]);
  return (
    <ModalShell title={ar ? `تاريخ أعطال غرفة ${data?.room.room_number || ''}` : `Room ${data?.room.room_number || ''} fault history`} onClose={onClose} wide>
      {err && <div className="p-2 rounded bg-rose-50 text-rose-700 text-xs font-bold">{err}</div>}
      {!data && !err && <div className="text-xs text-slate-500">{ar ? 'جاري التحميل…' : 'Loading…'}</div>}
      {data && data.tickets.length === 0 && <div className="text-sm text-slate-500">{ar ? 'لا أعطال مسجلة على الغرفة دي قبل كده.' : 'No faults recorded for this room.'}</div>}
      {data && data.tickets.length > 0 && (
        <div className="space-y-2">
          {data.tickets.map((tk) => (
            <div key={tk.id} className="p-2 rounded-lg border text-xs">
              <div className="font-bold">
                {tk.ticket_number} • {ar ? (FAULT_CATEGORY_AR[tk.category || 'GENERAL'] || tk.category) : tk.category}
                {' • '}{ar ? (FAULT_STATUS_AR[tk.status] || tk.status) : tk.status}
                {' • '}{ar ? (FAULT_PRIORITY_AR[tk.priority] || tk.priority) : tk.priority}
              </div>
              <div>{tk.title}{tk.assigned_employee_name ? ` — ${ar ? 'المسؤول' : 'Assigned'}: ${tk.assigned_employee_name}` : ''}</div>
              <div className="text-slate-500">
                {String(tk.created_at || '').slice(0, 16)}
                {tk.completed_at ? ` ← ${String(tk.completed_at).slice(0, 16)}` : ''}
                {tk.resolution_notes ? ` • ${tk.resolution_notes}` : ''}
              </div>
            </div>
          ))}
          {data.events.length > 0 && (
            <>
              <div className="font-extrabold text-xs pt-1">{ar ? 'سجل الأحداث' : 'Event trail'}</div>
              {data.events.map((ev) => (
                <div key={ev.id} className="text-[11px] text-slate-600 dark:text-slate-300">
                  {String(ev.created_at).slice(0, 16)} — {ev.ticket_number}: {ar ? (FAULT_EVENT_AR[ev.event_type] || ev.event_type) : ev.event_type}
                  {ev.actor_name ? ` (${ev.actor_name})` : ''}{ev.notes ? ` — ${ev.notes}` : ''}
                </div>
              ))}
            </>
          )}
        </div>
      )}
    </ModalShell>
  );
}

// ===== Create task modal =====
function CreateTaskModal({ lang, rooms, team, workDate, onClose, onDone }: { lang: Lang; rooms: RoomOpt[]; team: TeamMember[]; workDate: string; onClose: () => void; onDone: () => void }) {
  const ar = lang === 'ar';
  const [roomId, setRoomId] = useState('');
  const [taskType, setTaskType] = useState('CHECKOUT_CLEAN');
  const [assignedTo, setAssignedTo] = useState('');
  const [notes, setNotes] = useState('');
  const [err, setErr] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    try {
      await apiFetch('/api/housekeeping/tasks', { method: 'POST', body: JSON.stringify({ roomId: Number(roomId), taskType, assignedTo: assignedTo ? Number(assignedTo) : null, workDate, notes }) });
      onDone();
    } catch (e2) { setErr(errMessage(e2)); }
  };
  return (
    <ModalShell title={ar ? 'مهمة نظافة جديدة' : 'New Housekeeping Task'} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        {err && <div className="p-2 rounded bg-rose-50 text-rose-700 text-xs font-bold">{err}</div>}
        <div><label className="text-xs font-bold">{ar ? 'الغرفة' : 'Room'}</label>
          <select value={roomId} onChange={(e) => setRoomId(e.target.value)} className={inputCls} required>
            <option value="">{ar ? 'اختر الغرفة…' : 'Choose room…'}</option>
            {rooms.map((r) => <option key={r.id} value={r.id}>#{r.room_number} — {HK_AR[r.hk_status] || r.hk_status}</option>)}
          </select></div>
        <div><label className="text-xs font-bold">{ar ? 'نوع المهمة' : 'Task Type'}</label>
          <select value={taskType} onChange={(e) => setTaskType(e.target.value)} className={inputCls}>
            {Object.keys(TASK_TYPE_AR).map((t) => <option key={t} value={t}>{ar ? TASK_TYPE_AR[t] : t}</option>)}
          </select></div>
        <div><label className="text-xs font-bold">{ar ? 'عامل النظافة (اختياري)' : 'Housekeeper (optional)'}</label>
          <select value={assignedTo} onChange={(e) => setAssignedTo(e.target.value)} className={inputCls}>
            <option value="">{ar ? 'بلا تعيين — في حوض المهام' : 'Unassigned — in the pool'}</option>
            {team.map((m) => <option key={m.user_id ?? m.full_name} value={m.user_id ?? ''}>{m.full_name} ({m.open_tasks} {ar ? 'مفتوحة' : 'open'})</option>)}
          </select></div>
        <div><label className="text-xs font-bold">{ar ? 'ملاحظات' : 'Notes'}</label>
          <input value={notes} onChange={(e) => setNotes(e.target.value)} className={inputCls} /></div>
        <div className="text-[11px] text-slate-500">{ar ? 'إذا كانت الغرفة لديها مهمة مفتوحة، تُرفع أولويتها وتُضاف ملاحظة بدلاً من إنشاء مهمة مكررة.' : 'If the room already has an open task, its priority is raised and a note attached instead of duplicating.'}</div>
        <button className={btnGold + ' w-full py-2'}>{ar ? 'إنشاء المهمة' : 'Create Task'}</button>
      </form>
    </ModalShell>
  );
}

// ===== Assign day modal =====
function AssignModal({ lang, tasks, team, workDate, onClose, onDone }: { lang: Lang; tasks: HkTask[]; team: TeamMember[]; workDate: string; onClose: () => void; onDone: () => void }) {
  const ar = lang === 'ar';
  const [picks, setPicks] = useState<Record<number, number>>({});
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const unassigned = tasks.filter((t) => !t.assigned_to);
  const autoSuggest = async () => {
    setErr(''); setMsg('');
    try {
      const r = await apiFetch<{ applied: Array<{ taskId: number; userId: number }>; unassigned: Array<{ taskId: number; roomNumber: string; reason: string }> }>(
        '/api/housekeeping/tasks/assign', { method: 'POST', body: JSON.stringify({ taskIds: unassigned.map((t) => t.id), auto: true, workDate }) });
      if (r.unassigned.length > 0) setErr(r.unassigned.map((u) => `#${u.roomNumber}: ${u.reason}`).join(' — '));
      setMsg(`${ar ? 'تم توزيع' : 'Assigned'} ${r.applied.length} ${ar ? 'غرفة (نفس الدور أولاً، ثم الأقل عبئاً)' : 'rooms (same floor first, then least loaded)'}`);
      await onDone();
    } catch (e2) { setErr(errMessage(e2)); }
  };
  const confirm = async () => {
    setErr('');
    const assignments = Object.entries(picks).filter(([, u]) => u).map(([taskId, userId]) => ({ taskId: Number(taskId), userId }));
    if (assignments.length === 0) { setErr(ar ? 'اختر عامل نظافة لغرفة واحدة على الأقل' : 'Pick a housekeeper for at least one room'); return; }
    try {
      await apiFetch('/api/housekeeping/tasks/assign', { method: 'POST', body: JSON.stringify({ assignments, workDate }) });
      onDone();
    } catch (e2) { setErr(errMessage(e2)); }
  };
  return (
    <ModalShell title={ar ? 'توزيع اليوم — تعيين الغرف' : 'Assign Day — Room Distribution'} onClose={onClose} wide>
      {err && <div className="p-2 rounded bg-rose-50 text-rose-700 text-xs font-bold">{err}</div>}
      {msg && <div className="p-2 rounded bg-emerald-50 text-emerald-700 text-xs font-bold">{msg}</div>}
      <div className="text-xs text-slate-500">{ar ? 'الاقتراح التلقائي: يستبعد الغائب/في إجازة، يرتّب الغرف حسب الأولوية، ويعطي كل غرفة لصاحب أقل عبء — مفضّلاً من يملك نفس الدور أصلاً. يمكنك تعديل أي تعيين بعد الاقتراح.' : 'Auto-suggest excludes absent/on-leave staff, sorts rooms by priority, and deals each room to the least-loaded housekeeper — preferring whoever already owns that floor. You can override any single assignment afterwards.'}</div>
      <button onClick={autoSuggest} className={btnGold}>{ar ? 'اقتراح توزيع تلقائي' : 'Auto-Suggest Distribution'}</button>
      <div className="space-y-1.5 max-h-72 overflow-y-auto pe-1">
        {unassigned.length === 0 && <div className="text-xs text-slate-500">{ar ? 'لا توجد غرف بلا تعيين اليوم' : 'No unassigned rooms today'}</div>}
        {unassigned.map((t) => (
          <div key={t.id} className="flex items-center gap-2 p-2 rounded-lg border text-xs">
            <span className={`w-2 h-2 rounded-full ${PRIO_CLS[t.priority] || 'bg-slate-400'}`} />
            <span className="font-black">#{t.room_number}</span>
            <span className="text-slate-500">{ar ? TASK_TYPE_AR[t.task_type] : t.task_type}{t.due_at ? ` • ${t.due_at.slice(11)}` : ''}</span>
            <select value={picks[t.id] || ''} onChange={(e) => setPicks((p) => ({ ...p, [t.id]: Number(e.target.value) }))} className="ms-auto px-2 py-1 rounded border bg-white dark:bg-slate-800">
              <option value="">{ar ? 'اختر…' : 'Pick…'}</option>
              {team.filter((m) => m.user_id && m.attendance !== 'ABSENT' && m.attendance !== 'LEAVE').map((m) => (
                <option key={m.user_id ?? m.full_name} value={m.user_id ?? ''}>{m.full_name} ({m.open_tasks})</option>
              ))}
            </select>
          </div>
        ))}
      </div>
      <button onClick={confirm} className={btnNavy + ' w-full py-2'}>{ar ? 'تأكيد التعيين' : 'Confirm Assignment'}</button>
    </ModalShell>
  );
}

// ===== Coverage modal =====
function CoverageModal({ lang, team, workDate, onClose, onDone }: { lang: Lang; team: TeamMember[]; workDate: string; onClose: () => void; onDone: () => void }) {
  const ar = lang === 'ar';
  const [absentId, setAbsentId] = useState('');
  const [suggestion, setSuggestion] = useState<{ absentName: string; suggestions: Array<{ taskId: number; roomNumber: string; userId: number; userName: string; newLoad: number; reason: string }>; uncovered: Array<{ taskId: number; roomNumber: string; reason: string }> } | null>(null);
  const [err, setErr] = useState('');
  const suggest = async () => {
    setErr(''); setSuggestion(null);
    try {
      const r = await apiFetch<typeof suggestion>('/api/housekeeping/tasks/coverage-suggest', { method: 'POST', body: JSON.stringify({ absentUserId: Number(absentId), workDate }) });
      setSuggestion(r);
    } catch (e2) { setErr(errMessage(e2)); }
  };
  const confirm = async () => {
    if (!suggestion) return;
    try {
      await apiFetch('/api/housekeeping/tasks/assign', { method: 'POST', body: JSON.stringify({ assignments: suggestion.suggestions.map((s) => ({ taskId: s.taskId, userId: s.userId })), workDate }) });
      onDone();
    } catch (e2) { setErr(errMessage(e2)); }
  };
  return (
    <ModalShell title={ar ? 'تغطية غياب — من يغطي غرف الغائب؟' : 'Cover Absence — Who Covers the Rooms?'} onClose={onClose} wide>
      {err && <div className="p-2 rounded bg-rose-50 text-rose-700 text-xs font-bold">{err}</div>}
      <div className="flex gap-2">
        <select value={absentId} onChange={(e) => setAbsentId(e.target.value)} className={inputCls + ' flex-1'}>
          <option value="">{ar ? 'اختر الغائب / صاحب الإجازة…' : 'Choose the absent / on-leave person…'}</option>
          {team.map((m) => <option key={m.user_id ?? m.full_name} value={m.user_id ?? ''}>{m.full_name} — {m.attendance} ({m.open_tasks} {ar ? 'غرفة' : 'rooms'})</option>)}
        </select>
        <button onClick={suggest} disabled={!absentId} className={btnGold}>{ar ? 'اقتراح تغطية' : 'Suggest Coverage'}</button>
      </div>
      <div className="text-xs text-slate-500">{ar ? 'القاعدة: نفس الدور أولاً (بلا مشي إضافي)، ثم الأقل غرفاً، ثم الأقل نقاطاً هذا الأسبوع. الغرف التي لا يغطيها أحد تظهر صراحة ولا تُسقط بصمت.' : 'Rule: same floor first (no extra walking), then fewest rooms, then fewest points this week. Rooms nobody can cover are shown explicitly, never silently dropped.'}</div>
      {suggestion && (
        <div className="space-y-1.5 max-h-72 overflow-y-auto pe-1">
          <div className="text-xs font-bold">{ar ? `غرف ${suggestion.absentName}:` : `Rooms of ${suggestion.absentName}:`}</div>
          {suggestion.suggestions.map((s) => (
            <div key={s.taskId} className="flex items-center gap-2 p-2 rounded-lg border text-xs">
              <span className="font-black">#{s.roomNumber}</span>
              <span>←</span>
              <span className="font-bold">{s.userName}</span>
              <span className="text-slate-500">({ar ? 'يصبح لديه' : 'new load'} {s.newLoad} • {s.reason})</span>
            </div>
          ))}
          {suggestion.uncovered.map((u) => (
            <div key={u.taskId} className="p-2 rounded-lg border border-rose-300 bg-rose-50 text-rose-700 text-xs font-bold">#{u.roomNumber} — {ar ? 'بلا تغطية' : 'Uncovered'}: {u.reason}</div>
          ))}
          {suggestion.suggestions.length === 0 && suggestion.uncovered.length === 0 && <div className="text-xs text-slate-500">{ar ? 'لا توجد غرف مفتوحة لهذا الشخص اليوم' : 'No open rooms for this person today'}</div>}
        </div>
      )}
      {suggestion && suggestion.suggestions.length > 0 && <button onClick={confirm} className={btnNavy + ' w-full py-2'}>{ar ? 'تأكيد التغطية وإشعار المغطّين' : 'Confirm Coverage & Notify Covers'}</button>}
    </ModalShell>
  );
}

// ===== Task detail modal (checklist ticking) =====
function TaskDetailModal({ lang, task, canInspect, onClose, onTick, onTickAll, onTransition, onInspect }: {
  lang: Lang; task: HkTask; canInspect: boolean;
  onClose: () => void; onTick: (itemId: string) => void; onTickAll?: () => void;
  onTransition: (status: string, extra?: Record<string, unknown>) => void;
  onInspect: () => void;
}) {
  const ar = lang === 'ar';
  const [notes, setNotes] = useState(task.notes || '');
  const [lostNotes, setLostNotes] = useState(task.lost_found_notes || '');
  const saveNotes = async () => {
    await apiFetch(`/api/housekeeping/tasks/${task.id}`, { method: 'PATCH', body: JSON.stringify({ notes, lostFoundNotes: lostNotes }) });
    onClose();
  };
  return (
    <ModalShell title={`${ar ? 'غرفة' : 'Room'} #${task.room_number} — ${ar ? TASK_TYPE_AR[task.task_type] : task.task_type}`} onClose={onClose}>
      <div className="flex flex-wrap gap-1.5 text-xs">
        <span className={`px-2 py-0.5 rounded-full font-bold border ${HK_CLS[task.hk_status] || ''}`}>{ar ? (HK_AR[task.hk_status] || 'حالة غير معروفة') : task.hk_status}</span>
        <span className={`px-2 py-0.5 rounded-full font-bold border ${STATUS_CLS[task.status] || ''}`}>{ar ? (TASK_STATUS_AR[task.status] || 'حالة غير معروفة') : task.status}</span>
        <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 font-bold">{ar ? 'الأولوية' : 'Priority'}: {ar ? PRIORITY_AR[task.priority] : task.priority}</span>
        {task.due_at && <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 font-bold">{ar ? 'الموعد' : 'Due'} {task.due_at}</span>}
        {task.blocking && <span className="px-2 py-0.5 rounded-full bg-rose-600 text-white font-bold">{ar ? 'تعيق وصولاً اليوم' : 'Blocking an arrival today'}</span>}
      </div>
      <div className="text-xs text-slate-500">
        {ar ? 'المسند إليه' : 'Assigned to'}: {task.assigned_name || (ar ? 'بلا تعيين' : 'Unassigned')}
        {task.arrival_guest ? ` • ${ar ? 'الضيف القادم' : 'Arriving guest'}: ${task.arrival_guest}` : ''}
        {task.inspection_score !== null ? ` • ${ar ? 'درجة الفحص' : 'Score'}: ${task.inspection_score}` : ''}
        {task.reclean_count > 0 ? ` • ${ar ? 'مرات إعادة التنظيف' : 'Re-cleans'}: ${task.reclean_count}` : ''}
      </div>
      {task.inspection_notes && <div className="p-2 rounded bg-sky-50 dark:bg-sky-900/20 text-sky-800 dark:text-sky-200 text-xs">{ar ? 'ملاحظات الفحص: ' : 'Inspection notes: '}{task.inspection_notes}</div>}
      <div>
        <div className="font-bold text-xs mb-1">{ar ? `قائمة التحقق (${task.checklist_done}/${task.checklist_total})` : `Checklist (${task.checklist_done}/${task.checklist_total})`}</div>
        {onTickAll && !task.checklist_complete && <button onClick={onTickAll} className="w-full min-h-12 rounded-xl bg-[#c9a227] text-slate-950 text-base font-black mb-2">{ar ? 'علّم الكل — خلصتهم' : 'Mark all done'}</button>}
        <div className="space-y-1">
          {task.checklist.map((it) => (
            <label key={it.id} className="flex items-center gap-2 p-3 rounded-lg border text-sm cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800">
              <input type="checkbox" checked={it.done} onChange={() => onTick(it.id)} className="w-6 h-6" />
              <span className={it.done ? 'line-through text-slate-400' : 'font-bold'}>{it.label_ar}</span>
              {it.required && <span className="text-[10px] text-rose-600 font-bold">({ar ? 'إلزامي' : 'required'})</span>}
            </label>
          ))}
          {task.checklist.length === 0 && <div className="text-xs text-slate-500">{ar ? 'لا توجد بنود' : 'No items'}</div>}
        </div>
        {!task.checklist_complete && <div className="text-[11px] text-amber-600 font-bold mt-1">{ar ? 'لا يمكن الإرسال للفحص قبل إكمال البنود الإلزامية' : 'Cannot submit for inspection until required items are done'}</div>}
      </div>
      <div><label className="text-xs font-bold">{ar ? 'ملاحظات المهمة' : 'Task Notes'}</label>
        <input value={notes} onChange={(e) => setNotes(e.target.value)} className={inputCls} /></div>
      <div><label className="text-xs font-bold">{ar ? 'ملاحظات المفقودات (نص حر)' : 'Lost & Found Notes (free text)'}</label>
        <input value={lostNotes} onChange={(e) => setLostNotes(e.target.value)} className={inputCls} /></div>
      <div className="flex flex-wrap gap-2">
        <button onClick={saveNotes} className={btnGhost}>{ar ? 'حفظ الملاحظات' : 'Save Notes'}</button>
        {task.status === 'PENDING' && <button onClick={() => onTransition('IN_PROGRESS')} className={btnGold}>{ar ? 'ابدأ التنظيف' : 'Start Cleaning'}</button>}
        {task.status === 'IN_PROGRESS' && <button onClick={() => onTransition('SUBMITTED')} disabled={!task.checklist_complete} className={btnNavy}>{ar ? 'إرسال للفحص' : 'Submit for Inspection'}</button>}
        {task.status === 'SUBMITTED' && canInspect && <button onClick={onInspect} className={btnNavy}>{ar ? 'فحص الغرفة' : 'Inspect Room'}</button>}
        {task.status === 'INSPECTED' && canInspect && <button onClick={() => onTransition('READY')} className={btnGold}>{ar ? 'اعتماد جاهزة' : 'Mark Ready'}</button>}
        {task.status === 'NEEDS_RECLEAN' && <button onClick={() => onTransition('IN_PROGRESS')} className={btnGold}>{ar ? 'ابدأ إعادة التنظيف' : 'Start Re-clean'}</button>}
      </div>
    </ModalShell>
  );
}

// ===== Inspect modal (score + pass/fail — never the assignee) =====
function InspectModal({ lang, task, onClose, onDone }: { lang: Lang; task: HkTask; onClose: () => void; onDone: () => void }) {
  const ar = lang === 'ar';
  const [score, setScore] = useState('90');
  const [note, setNote] = useState('');
  const [err, setErr] = useState('');
  const [failedItems, setFailedItems] = useState<string[]>([]);
  const submit = async (pass: boolean) => {
    setErr('');
    try {
      const fullNote = [note, failedItems.length > 0 ? `${ar ? 'بنود فاشلة: ' : 'Failed items: '}${failedItems.join('، ')}` : ''].filter(Boolean).join(' — ');
      await apiFetch(`/api/housekeeping/tasks/${task.id}/inspect`, { method: 'POST', body: JSON.stringify({ score: pass ? Math.max(70, Number(score) || 90) : Math.min(69, Number(score) || 60), note: fullNote, pass }) });
      onDone();
    } catch (e2) { setErr(errMessage(e2)); }
  };
  return (
    <ModalShell title={`${ar ? 'فحص غرفة' : 'Inspect Room'} #${task.room_number}`} onClose={onClose}>
      {err && <div className="p-2 rounded bg-rose-50 text-rose-700 text-xs font-bold">{err}</div>}
      <div className="text-xs text-slate-500">{ar ? 'الفحص دور منفصل: لا يمكن لعامل النظافة اعتماد عمله بنفسه. الدرجة أقل من 70 تعني إعادة تنظيف.' : 'Inspection is a separate role: the cleaner can never approve their own work. A score below 70 means re-clean.'}</div>
      <div><label className="text-xs font-bold">{ar ? 'الدرجة (0–100)' : 'Score (0–100)'}</label>
        <input type="number" min={0} max={100} value={score} onChange={(e) => setScore(e.target.value)} className={inputCls} /></div>
      <div><label className="text-xs font-bold">{ar ? 'البنود الفاشلة (إن وجدت)' : 'Failed Items (if any)'}</label>
        <div className="space-y-1">
          {task.checklist.map((it) => (
            <label key={it.id} className="flex items-center gap-2 text-xs cursor-pointer">
              <input type="checkbox" checked={failedItems.includes(it.label_ar)} onChange={(e) => setFailedItems((f) => (e.target.checked ? [...f, it.label_ar] : f.filter((x) => x !== it.label_ar)))} className="w-4 h-4" />
              <span>{it.label_ar}</span>
            </label>
          ))}
        </div></div>
      <div><label className="text-xs font-bold">{ar ? 'ملاحظات الفحص' : 'Inspection Notes'}</label>
        <input value={note} onChange={(e) => setNote(e.target.value)} className={inputCls} placeholder={ar ? 'مثال: الحمام يحتاج إعادة تعقيم' : 'e.g. Bathroom needs re-sanitising'} /></div>
      <div className="flex gap-2">
        <button onClick={() => submit(true)} className={btnGold + ' flex-1 py-2 flex items-center justify-center gap-1'}><Check className="w-4 h-4" />{ar ? 'اجتياز — اعتماد' : 'Pass — Approve'}</button>
        <button onClick={() => submit(false)} className="flex-1 py-2 rounded-lg bg-rose-600 text-white text-xs font-bold flex items-center justify-center gap-1"><AlertTriangle className="w-4 h-4" />{ar ? 'فشل — إعادة تنظيف' : 'Fail — Re-clean'}</button>
      </div>
      {task.reclean_count >= 2 && <div className="p-2 rounded bg-rose-50 text-rose-700 text-xs font-bold">{ar ? 'تحذير: هذه ثالث مرة فشل — سيتم التصعيد للمدير بدلاً من حلقة إعادة تنظيف جديدة.' : 'Warning: this would be a 3rd fail — it escalates to the supervisor instead of another re-clean loop.'}</div>}
    </ModalShell>
  );
}

// ===== Lost & found: new item + claim modals =====
function LostNewModal({ lang, rooms, tasks, onClose, onDone }: { lang: Lang; rooms: RoomOpt[]; tasks: HkTask[]; onClose: () => void; onDone: () => void }) {
  const ar = lang === 'ar';
  const [roomId, setRoomId] = useState('');
  const [taskId, setTaskId] = useState('');
  const [itemName, setItemName] = useState('');
  const [description, setDescription] = useState('');
  const [err, setErr] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    try {
      await apiFetch('/api/housekeeping/lost-found', { method: 'POST', body: JSON.stringify({ roomId: roomId ? Number(roomId) : null, taskId: taskId ? Number(taskId) : null, itemName, description }) });
      onDone();
    } catch (e2) { setErr(errMessage(e2)); }
  };
  return (
    <ModalShell title={ar ? 'تسجيل شيء مفقود وُجد في غرفة' : 'Record a Found Item'} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        {err && <div className="p-2 rounded bg-rose-50 text-rose-700 text-xs font-bold">{err}</div>}
        <div><label className="text-xs font-bold">{ar ? 'الغرفة' : 'Room'}</label>
          <select value={roomId} onChange={(e) => setRoomId(e.target.value)} className={inputCls}>
            <option value="">{ar ? 'غير معروفة' : 'Unknown'}</option>
            {rooms.map((r) => <option key={r.id} value={r.id}>#{r.room_number}</option>)}
          </select></div>
        <div><label className="text-xs font-bold">{ar ? 'المهمة المرتبطة (اختياري)' : 'Linked Task (optional)'}</label>
          <select value={taskId} onChange={(e) => setTaskId(e.target.value)} className={inputCls}>
            <option value="">{ar ? 'بلا ربط' : 'No link'}</option>
            {tasks.map((t) => <option key={t.id} value={t.id}>#{t.room_number} — {ar ? TASK_TYPE_AR[t.task_type] : t.task_type}</option>)}
          </select></div>
        <div><label className="text-xs font-bold">{ar ? 'الشيء' : 'Item'}</label>
          <input value={itemName} onChange={(e) => setItemName(e.target.value)} className={inputCls} placeholder={ar ? 'مثال: محفظة جلدية سوداء' : 'e.g. Black leather wallet'} required /></div>
        <div><label className="text-xs font-bold">{ar ? 'وصف / أين وُجد' : 'Description / Where Found'}</label>
          <input value={description} onChange={(e) => setDescription(e.target.value)} className={inputCls} placeholder={ar ? 'مثال: تحت الوسادة في غرفة 103' : 'e.g. Under the pillow in room 103'} /></div>
        <button className={btnGold + ' w-full py-2'}>{ar ? 'تسجيل' : 'Record'}</button>
      </form>
    </ModalShell>
  );
}

function ClaimModal({ lang, item, onClose, onDone }: { lang: Lang; item: LostItem; onClose: () => void; onDone: () => void }) {
  const ar = lang === 'ar';
  const [claimedBy, setClaimedBy] = useState('');
  const [handedTo, setHandedTo] = useState('');
  const [err, setErr] = useState('');
  const submit = async (status: 'CLAIMED' | 'HANDED_TO_GUEST') => {
    setErr('');
    try {
      await apiFetch(`/api/housekeeping/lost-found/${item.id}`, { method: 'PATCH', body: JSON.stringify({ status, claimedByName: claimedBy, handedTo }) });
      onDone();
    } catch (e2) { setErr(errMessage(e2)); }
  };
  return (
    <ModalShell title={`${ar ? 'تسليم' : 'Hand Over'}: ${item.item_name}`} onClose={onClose}>
      {err && <div className="p-2 rounded bg-rose-50 text-rose-700 text-xs font-bold">{err}</div>}
      <div><label className="text-xs font-bold">{ar ? 'اسم صاحب الشيء' : 'Owner Name'}</label>
        <input value={claimedBy} onChange={(e) => setClaimedBy(e.target.value)} className={inputCls} required /></div>
      <div><label className="text-xs font-bold">{ar ? 'سُلّم إلى (اسم المستلم / التوقيع)' : 'Handed To (recipient name / signature)'}</label>
        <input value={handedTo} onChange={(e) => setHandedTo(e.target.value)} className={inputCls} /></div>
      <div className="flex gap-2">
        <button onClick={() => submit('CLAIMED')} className={btnNavy + ' flex-1 py-2'}>{ar ? 'تسجيل استلام الضيف' : 'Record Guest Claim'}</button>
        <button onClick={() => submit('HANDED_TO_GUEST')} className={btnGold + ' flex-1 py-2'}>{ar ? 'سُلّم للضيف' : 'Handed to Guest'}</button>
      </div>
    </ModalShell>
  );
}

// ===== Points settings modal (manager only; values live in hotel_settings) =====
const POINTS_FIELDS: Array<{ key: string; labelAr: string; labelEn: string }> = [
  { key: 'hk_points_checkout_clean', labelAr: 'تنظيف مغادرة', labelEn: 'Checkout clean' },
  { key: 'hk_points_stayover', labelAr: 'خدمة إقامة', labelEn: 'Stayover' },
  { key: 'hk_points_deep_clean', labelAr: 'تنظيف عميق', labelEn: 'Deep clean' },
  { key: 'hk_points_turnover', labelAr: 'تسليم سريع', labelEn: 'Turnover' },
  { key: 'hk_points_touch_up', labelAr: 'لمسات أخيرة', labelEn: 'Touch-up' },
  { key: 'hk_points_blocking_bonus', labelAr: 'مكافأة حظر وصول', labelEn: 'Blocking bonus' },
  { key: 'hk_points_early_bonus', labelAr: 'مكافأة الإنهاء المبكر', labelEn: 'Early bonus' },
  { key: 'hk_points_early_minutes', labelAr: 'دقائق المبكر (قبل الموعد)', labelEn: 'Early minutes' },
  { key: 'hk_points_score_bonus', labelAr: 'مكافأة الدرجة العالية', labelEn: 'High-score bonus' },
  { key: 'hk_points_score_threshold', labelAr: 'حد الدرجة العالية', labelEn: 'High-score threshold' },
  { key: 'hk_points_fail_penalty', labelAr: 'خصم الفشل', labelEn: 'Fail penalty' },
  { key: 'hk_points_late_penalty', labelAr: 'خصم التأخير', labelEn: 'Late penalty' },
  { key: 'hk_points_cover_bonus', labelAr: 'مكافأة التغطية', labelEn: 'Cover bonus' },
  { key: 'hk_inspection_pass_score', labelAr: 'درجة النجاح في الفحص', labelEn: 'Inspection pass score' },
  { key: 'hk_max_rooms_per_housekeeper_per_shift', labelAr: 'أقصى غرف لكل عامل في الوردية', labelEn: 'Max rooms per shift' },
  { key: 'hk_sla_minutes_turnover', labelAr: 'مهلة التسليم قبل الوصول (دقيقة)', labelEn: 'Turnover SLA minutes' }
];

function PointsSettingsModal({ lang, onClose, onDone }: { lang: Lang; onClose: () => void; onDone: () => void }) {
  const ar = lang === 'ar';
  const [vals, setVals] = useState<Record<string, string>>({});
  const [enabled, setEnabled] = useState(true);
  const [inspectionRequired, setInspectionRequired] = useState(true);
  const [requireClean, setRequireClean] = useState(true);
  const [deadline, setDeadline] = useState('14:00');
  const [err, setErr] = useState('');
  useEffect(() => {
    apiFetch<{ settings: Record<string, string> }>('/api/housekeeping/points-settings').then((r) => {
      setVals(r.settings);
      setEnabled(r.settings.hk_points_enabled === '1');
      setInspectionRequired(r.settings.hk_inspection_required === '1');
      setRequireClean(r.settings.hk_require_clean_for_checkin === '1');
      setDeadline(r.settings.hk_default_deadline_time || '14:00');
    }).catch(() => undefined);
  }, []);
  const save = async () => {
    setErr('');
    try {
      await apiFetch('/api/settings', { method: 'PUT', body: JSON.stringify({ settings: { ...vals, hk_points_enabled: enabled ? '1' : '0', hk_inspection_required: inspectionRequired ? '1' : '0', hk_require_clean_for_checkin: requireClean ? '1' : '0', hk_default_deadline_time: deadline } }) });
      onDone();
    } catch (e2) { setErr(errMessage(e2)); }
  };
  return (
    <ModalShell title={ar ? 'إعدادات النقاط والنظافة' : 'Points & Housekeeping Settings'} onClose={onClose} wide>
      {err && <div className="p-2 rounded bg-rose-50 text-rose-700 text-xs font-bold">{err}</div>}
      <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
        {POINTS_FIELDS.map((f) => (
          <div key={f.key}>
            <label className="text-[11px] font-bold">{ar ? f.labelAr : f.labelEn}</label>
            <input type="number" value={vals[f.key] ?? ''} onChange={(e) => setVals((v) => ({ ...v, [f.key]: e.target.value }))} className={inputCls} />
          </div>
        ))}
        <div>
          <label className="text-[11px] font-bold">{ar ? 'موعد المغادرة الافتراضي' : 'Default deadline time'}</label>
          <input type="time" value={deadline} onChange={(e) => setDeadline(e.target.value)} className={inputCls} />
        </div>
      </div>
      <div className="flex flex-wrap gap-4 text-xs font-bold">
        <label className="flex items-center gap-1.5"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="w-4 h-4" />{ar ? 'النقاط مفعّلة' : 'Points enabled'}</label>
        <label className="flex items-center gap-1.5"><input type="checkbox" checked={inspectionRequired} onChange={(e) => setInspectionRequired(e.target.checked)} className="w-4 h-4" />{ar ? 'الفحص مطلوب قبل الجاهزية' : 'Inspection required before Ready'}</label>
        <label className="flex items-center gap-1.5"><input type="checkbox" checked={requireClean} onChange={(e) => setRequireClean(e.target.checked)} className="w-4 h-4" />{ar ? 'منع تسجيل الدخول في غرفة متسخة' : 'Block check-in into dirty rooms'}</label>
      </div>
      <div className="text-[11px] text-slate-500">{ar ? 'النقاط تُحتسب فقط عند اعتماد غرفة جاهزة بعد فحص ناجح، وتُسجَّل في دفتر لا يُعدَّل — لوحة الصدارة مجموعٌ فوق الدفتر، لا رقم مخزّن.' : 'Points are awarded only when a room is marked Ready after a passed inspection, recorded in an append-only ledger — the leaderboard is a SUM over the ledger, never a stored total.'}</div>
      <button onClick={save} className={btnGold + ' w-full py-2'}>{ar ? 'حفظ الإعدادات' : 'Save Settings'}</button>
    </ModalShell>
  );
}
