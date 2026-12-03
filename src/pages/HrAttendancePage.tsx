import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Clock3, ScanLine, CalendarDays, Plus, Camera, Keyboard } from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { usePagination, paginate, useViewportPerPage, Pagination } from '../components/Pagination';
import {
  canAttendanceView, canAttendanceManage, canDecideApprovals, canCorrectAttendance,
  normalizeTodayRow, normalizeMonthDay,
  ATT_STATUS_AR, ATT_STATUS_CLS, LEAVE_TYPE_AR,
  type AttendanceRow, type AttendanceCounts, type MonthDay, type LeaveRequest, type Employee, fmtTime
} from '../lib/hr';
import {
  ModalShell, inputCls, btnNavy, btnGold, btnGhost, btnDanger, btnGreen, field,
  BlockedState, LoadError, errMessage, Chip
} from '../components/HrShared';
import { fetchGeofenceAttempts, pick, friendlyErrorMessage } from '../lib/board';

type SubTab = 'today' | 'month' | 'leaves' | 'geofence';

export const HrAttendancePage: React.FC<{
  lang: Lang;
  property: HotelProperty | null;
  refreshSignal: number;
  user: UserSession;
}> = ({ lang, property, refreshSignal, user }) => {
  const ar = lang === 'ar';
  const perms = user.permissions || [];
  const canView = canAttendanceView(perms);
  const canManage = canAttendanceManage(perms);
  // Leave decisions go through the Approvals Center (approvals.decide);
  // manual corrections are manager/HR only — the server 403s a
  // receptionist even though he holds hr.attendance.manage (scan).
  const canDecide = canDecideApprovals(perms);
  const canCorrect = canCorrectAttendance(user);
  const [subTab, setSubTab] = useState<SubTab>('today');
  const [rows, setRows] = useState<AttendanceRow[]>([]);
  const [counts, setCounts] = useState<AttendanceCounts | null>(null);
  const [workDate, setWorkDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [clock, setClock] = useState(() => new Date());
  const [loading, setLoading] = useState(true);
  const [blocked, setBlocked] = useState(false);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [dept, setDept] = useState('');
  const [statusF, setStatusF] = useState('');
  const [scanOpen, setScanOpen] = useState(false);
  const [correctOpen, setCorrectOpen] = useState<AttendanceRow | null>(null);
  const [leaves, setLeaves] = useState<LeaveRequest[]>([]);
  const [leaveFormOpen, setLeaveFormOpen] = useState(false);
  const [employees, setEmployees] = useState<Employee[]>([]);

  const loadToday = async () => {
    try {
      // Real shape: { date, counts: { present, late, absent, onLeave,
      // missingCheckout }, rows: [{ employeeId, fullName, employeeCode,
      // department, shiftName, status, checkInAt, checkOutAt,
      // lateMinutes, missingCheckout, method }] } — camelCase rows.
      const res = await apiFetch<{
        date: string;
        counts: { present?: number; late?: number; absent?: number; onLeave?: number; missingCheckout?: number };
        rows: Array<Record<string, unknown>>;
      }>('/api/hr/attendance/today');
      const rows = (res.rows || []).map((r) => normalizeTodayRow(r));
      setRows(rows);
      setCounts({
        present: res.counts?.present || 0,
        late: res.counts?.late || 0,
        absent: res.counts?.absent || 0,
        onLeave: res.counts?.onLeave || 0,
        notCheckedOut: res.counts?.missingCheckout || 0,
        total: rows.length
      });
      if (res.date) setWorkDate(res.date);
      setBlocked(false);
      setError('');
    } catch (e) {
      const err = e as { status?: number };
      if (err.status === 403) setBlocked(true);
      else setError(errMessage(e));
    } finally {
      setLoading(false);
    }
  };
  const loadLeaves = async () => {
    try {
      const res = await apiFetch<{ leaves: LeaveRequest[] }>('/api/hr/leaves');
      setLeaves(res.leaves || []);
    } catch {
      setLeaves([]);
    }
  };
  const loadEmployees = async () => {
    try {
      const res = await apiFetch<{ employees: Employee[] }>('/api/hr/employees');
      setEmployees(res.employees || []);
    } catch {
      setEmployees([]);
    }
  };

  useEffect(() => {
    setLoading(true);
    loadToday();
    loadLeaves();
    loadEmployees();
  }, [refreshSignal]);
  // Live clock (1s) + board auto-refresh every 60s while open.
  useEffect(() => {
    const t1 = setInterval(() => setClock(new Date()), 1000);
    const t2 = setInterval(() => { loadToday(); }, 60000);
    return () => { clearInterval(t1); clearInterval(t2); };
  }, []);

  const filtered = useMemo(() => {
    let list = rows;
    if (dept) list = list.filter((r) => r.department === dept);
    if (statusF) list = list.filter((r) => r.status === statusF);
    return list;
  }, [rows, dept, statusF]);
  const perPage = useViewportPerPage(8, 6, 5);
  const { page, setPage, totalPages } = usePagination(filtered.length, perPage, `${dept}|${statusF}`);
  const pageItems = paginate(filtered, page, perPage);
  const departments = useMemo(() => [...new Set(rows.map((r) => r.department).filter(Boolean) as string[])], [rows]);

  const decideLeave = async (leave: LeaveRequest, approve: boolean) => {
    const reason = approve ? '' : window.prompt(ar ? 'سبب الرفض (يظهر للموظف):' : 'Rejection reason (shown to the employee):') || '';
    if (!approve && !reason) return;
    try {
      // Server body: { decision: 'APPROVED' | 'REJECTED', reason } —
      // it decides the pending LEAVE_REQUEST approval in the Approvals
      // Center, not on the leave row directly.
      await apiFetch(`/api/hr/leaves/${leave.id}/decide`, { method: 'POST', idempotent: true, body: JSON.stringify({ decision: approve ? 'APPROVED' : 'REJECTED', reason }) });
      setMsg(approve ? (ar ? 'تم اعتماد الإجازة — اليوم يصبح إجازة بلا خصم.' : 'Leave approved — the day becomes LEAVE with no deduction.') : (ar ? 'تم رفض الإجازة.' : 'Leave rejected.'));
      loadLeaves();
      loadToday();
    } catch (err) {
      setMsg(errMessage(err));
    }
  };

  if (!canView) return <BlockedState lang={lang} />;
  if (loading) return <div className="p-4 text-xs text-slate-500">{ar ? 'جاري التحميل…' : 'Loading…'}</div>;
  if (blocked) return <BlockedState lang={lang} />;
  if (error) return <LoadError lang={lang} message={error} onRetry={loadToday} />;

  const pendingLeaves = leaves.filter((l) => l.status === 'PENDING');

  return (
    <div className="h-full flex flex-col gap-2 text-slate-900 dark:text-slate-100">
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2">
          <Clock3 className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{ar ? 'الحضور والانصراف' : 'Attendance'}</h2>
          <span className="text-xs text-slate-500">{workDate}</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="px-3 py-1.5 rounded-lg bg-[#0d2a45] text-white text-sm font-black font-mono" dir="ltr">
            {clock.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
          </span>
          {canManage && (
            <button onClick={() => setScanOpen(true)} className={btnGold + ' flex items-center gap-1 !py-2 !px-4 !text-sm'}>
              <ScanLine className="w-4 h-4" /> {ar ? 'مسح حضور' : 'Scan attendance'}
            </button>
          )}
        </div>
      </div>
      {msg && <div className="shrink-0 px-3 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 text-xs font-semibold">{msg}</div>}

      {/* Sub-tabs */}
      <div className="flex gap-1.5 shrink-0 flex-wrap">
        {([
          ['today', ar ? 'حضور اليوم' : 'Today'],
          ['month', ar ? 'شهر موظف' : 'Employee month'],
          ['leaves', ar ? `الإجازات${pendingLeaves.length > 0 ? ` (${pendingLeaves.length})` : ''}` : `Leaves${pendingLeaves.length > 0 ? ` (${pendingLeaves.length})` : ''}`],
          // Geofence attempts (migration 039 track) — manager/HR only:
          // every check-in/out refused for being outside the hotel
          // radius, so a fake "I was at the hotel" claim is checkable.
          ...(canCorrect ? [['geofence', ar ? 'محاولات خارج النطاق' : 'Out-of-range attempts'] as [SubTab, string]] : [])
        ] as Array<[SubTab, string]>).map(([k, label]) => (
          <button key={k} onClick={() => setSubTab(k)} className={`px-3 py-1.5 rounded-lg text-xs font-bold ${subTab === k ? 'bg-[#0d2a45] text-white' : 'bg-white dark:bg-slate-900 border'}`}>{label}</button>
        ))}
        <span className="ms-auto text-[11px] text-slate-500 self-center">{ar ? 'تتحدث اللوحة تلقائياً كل 60 ثانية' : 'Board auto-refreshes every 60 seconds'}</span>
      </div>

      {subTab === 'today' && (
        <>
          {/* Counts strip */}
          {counts && (
            <div className="grid grid-cols-3 sm:grid-cols-6 gap-2 shrink-0 text-center">
              {([
                [ar ? 'حاضر' : 'Present', counts.present, 'text-emerald-600'],
                [ar ? 'متأخر' : 'Late', counts.late, 'text-amber-600'],
                [ar ? 'غائب' : 'Absent', counts.absent, 'text-rose-600'],
                [ar ? 'إجازة' : 'On leave', counts.onLeave, 'text-sky-600'],
                [ar ? 'لم يسجلوا خروجًا' : 'No check-out', counts.notCheckedOut, 'text-violet-600'],
                [ar ? 'الإجمالي' : 'Total', counts.total, 'text-slate-900 dark:text-slate-100']
              ] as Array<[string, number, string]>).map(([label, v, cls]) => (
                <div key={label} className="rounded-xl border bg-white dark:bg-slate-900 px-2 py-1.5">
                  <div className="text-[11px] font-bold text-slate-500 truncate">{label}</div>
                  <div className={`text-lg font-black leading-tight ${cls}`}>{v}</div>
                </div>
              ))}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <select value={dept} onChange={(e) => setDept(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs">
              <option value="">{ar ? 'كل الأقسام' : 'All departments'}</option>
              {departments.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
            <select value={statusF} onChange={(e) => setStatusF(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs">
              <option value="">{ar ? 'كل الحالات' : 'All statuses'}</option>
              {Object.keys(ATT_STATUS_AR).map((s) => <option key={s} value={s}>{ATT_STATUS_AR[s]}</option>)}
            </select>
            <button onClick={loadToday} className={btnGhost}>{ar ? 'تحديث الآن' : 'Refresh now'}</button>
            {!canCorrect && <span className="text-[11px] text-slate-500">{ar ? 'التصحيح اليدوي للمدير/الموارد البشرية فقط.' : 'Manual corrections are manager/HR only.'}</span>}
          </div>
          <div className="flex-1 min-h-0 flex flex-col gap-1.5">
            {pageItems.length === 0 && (
              <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">
                {ar ? 'لا توجد صفوف مطابقة.' : 'No matching rows.'}
              </div>
            )}
            {pageItems.map((r) => (
              <div key={r.employee_id} className="flex-1 min-h-0 flex items-center gap-2 px-3 rounded-xl border bg-white dark:bg-slate-900">
                <span className="w-9 h-9 rounded-full bg-[#0d2a45] text-amber-400 font-black flex items-center justify-center text-sm shrink-0">
                  {r.full_name.trim().charAt(0)}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-extrabold truncate">{r.full_name} <span className="text-[11px] font-mono text-slate-500">{r.employee_code || ''}</span></div>
                  <div className="text-[11px] text-slate-500 truncate">{r.department || ''}{r.shift_name ? ` • ${r.shift_name}` : ''}{r.scheduled_start ? ` • ${ar ? 'يبدأ' : 'starts'} ${r.scheduled_start}` : ''}</div>
                </div>
                <div className="text-center shrink-0">
                  <div className="font-black text-sm" dir="ltr">{fmtTime(r.in_at)}</div>
                  <div className="text-[10px] text-slate-500">{ar ? 'دخول' : 'IN'}</div>
                </div>
                <div className="text-center shrink-0">
                  <div className="font-black text-sm" dir="ltr">{fmtTime(r.out_at)}</div>
                  <div className="text-[10px] text-slate-500">{ar ? 'خروج' : 'OUT'}</div>
                </div>
                <div className="shrink-0 hidden sm:block text-[11px] text-slate-500">
                  {r.method ? (r.method === 'QR' ? 'QR' : r.method === 'FINGERPRINT' ? (ar ? 'بصمة' : 'Fingerprint') : r.method === 'KIOSK_PIN' ? (ar ? 'لوحة أرقام' : 'Kiosk PIN') : r.method === 'MANUAL' ? (ar ? 'يدوي' : 'Manual') : r.method) : '—'}
                </div>
                <Chip cls={ATT_STATUS_CLS[r.status] || 'bg-slate-100 text-slate-600 border-slate-200'}>
                  {ATT_STATUS_AR[r.status] || r.status}
                  {r.status === 'LATE' && r.late_minutes ? ` ${r.late_minutes} ${ar ? 'دقيقة' : 'min'}` : ''}
                </Chip>
                {canCorrect && (
                  <button onClick={() => setCorrectOpen(r)} className={btnGhost}>{ar ? 'تصحيح' : 'Correct'}</button>
                )}
              </div>
            ))}
            {pageItems.length > 0 && pageItems.length < perPage && <div className="flex-1" />}
          </div>
          <div className="shrink-0">
            <Pagination page={page} totalPages={totalPages} onPage={setPage} total={filtered.length} perPage={perPage} lang={lang} />
          </div>
        </>
      )}

      {subTab === 'month' && <MonthView lang={lang} employees={employees} canCorrect={canCorrect} onCorrect={(row) => setCorrectOpen(row)} />}

      {subTab === 'geofence' && <GeofenceAttemptsView lang={lang} />}

      {subTab === 'leaves' && (
        <div className="flex-1 min-h-0 flex flex-col gap-2">
          <div className="flex items-center justify-between shrink-0">
            <span className="text-xs font-bold text-slate-500">{ar ? 'طلبات الإجازة — الإجازة المعتمدة تقلب اليوم إلى «إجازة» بلا خصم؛ غير المعتمدة تبقى غياباً.' : 'Leave requests — an approved leave flips the day to LEAVE with no deduction; unapproved stays absence.'}</span>
            {canManage && <button onClick={() => setLeaveFormOpen(true)} className={btnGold + ' flex items-center gap-1'}><Plus className="w-3.5 h-3.5" />{ar ? 'طلب إجازة' : 'New leave'}</button>}
          </div>
          <div className="flex-1 min-h-0 flex flex-col gap-1.5">
            {leaves.length === 0 && <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">{ar ? 'لا توجد طلبات إجازة.' : 'No leave requests.'}</div>}
            {leaves.map((l) => (
              <div key={l.id} className="flex-1 min-h-0 flex items-center gap-2 px-3 rounded-xl border bg-white dark:bg-slate-900">
                <CalendarDays className="w-4 h-4 text-sky-600 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-extrabold truncate">{l.full_name || `#${l.employee_id}`} — {LEAVE_TYPE_AR[l.leave_type] || l.leave_type}</div>
                  <div className="text-[11px] text-slate-500 truncate" dir="ltr">{l.start_date.slice(0, 10)} → {l.end_date.slice(0, 10)}</div>
                  {l.reason && <div className="text-[11px] text-slate-500 truncate">{l.reason}</div>}
                </div>
                <Chip cls={l.status === 'APPROVED' ? 'bg-emerald-100 text-emerald-800 border-emerald-200' : l.status === 'REJECTED' ? 'bg-rose-100 text-rose-800 border-rose-200' : 'bg-amber-100 text-amber-800 border-amber-200'}>
                  {l.status === 'APPROVED' ? (ar ? 'معتمدة' : 'Approved') : l.status === 'REJECTED' ? (ar ? 'مرفوضة' : 'Rejected') : (ar ? 'بانتظار' : 'Pending')}
                </Chip>
                {canDecide && l.status === 'PENDING' && (
                  <div className="flex gap-1 shrink-0">
                    <button onClick={() => decideLeave(l, true)} className={btnGreen}>{ar ? 'اعتماد' : 'Approve'}</button>
                    <button onClick={() => decideLeave(l, false)} className={btnDanger}>{ar ? 'رفض' : 'Reject'}</button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {scanOpen && (
        <ScanModal lang={lang} employees={employees} canCorrect={canCorrect} onClose={() => setScanOpen(false)} onRecorded={() => { loadToday(); }} />
      )}
      {correctOpen && (
        <CorrectionModal lang={lang} row={correctOpen} onClose={() => setCorrectOpen(null)} onDone={(m) => { setMsg(m); setCorrectOpen(null); loadToday(); }} />
      )}
      {leaveFormOpen && (
        <LeaveFormModal lang={lang} employees={employees} onClose={() => setLeaveFormOpen(false)} onDone={(m) => { setMsg(m); setLeaveFormOpen(false); loadLeaves(); }} />
      )}
    </div>
  );
};

// ===== Out-of-range attempts (migration 039 track, manager/HR only) =====
// DENIED geofenced check-in/out attempts land here
// (GET /api/hr/attendance/geofence-attempts?result=DENIED — rows are the
// raw geofence_attempts rows, snake_case: full_name, attempted_at,
// distance_m, reason, device_label): who, when, how far away, why, from
// which device. NOTE: the backend logs EVERY evaluated attempt
// (ALLOWED and DENIED, with coordinates) in geofence_attempts for
// audit; this tab lists the DENIED ones only.
function GeofenceAttemptsView({ lang }: { lang: Lang }) {
  const ar = lang === 'ar';
  const [attempts, setAttempts] = useState<Array<Record<string, unknown>>>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const load = async () => {
    setLoading(true);
    setErr('');
    try {
      const list = await fetchGeofenceAttempts();
      setAttempts(list as unknown as Array<Record<string, unknown>>);
    } catch (e) {
      const err = e as { status?: number };
      setErr(err.status === 404
        ? (ar ? 'سجل المحاولات غير متاح بعد على الخادم — يظهر هنا فور توفره.' : 'The attempts log is not available on the server yet — it will appear here once available.')
        : friendlyErrorMessage(e, ar ? 'تعذّر تحميل سجل المحاولات — حاول مجددًا.' : 'Could not load the attempts log — retry.'));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, []);
  const perPage = useViewportPerPage(8, 6, 5);
  const { page, setPage, totalPages } = usePagination(attempts.length, perPage, 'geofence');
  const pageItems = paginate(attempts, page, perPage);
  return (
    <div className="flex-1 min-h-0 flex flex-col gap-2">
      <div className="flex items-center justify-between shrink-0">
        <span className="text-xs font-bold text-slate-500">
          {ar
            ? 'محاولات تسجيل حضور/انصراف رُفضت لأن الموظف كان خارج نطاق الفندق أو لأن موقع الفندق غير مضبوط — مع المسافة والسبب والجهاز.'
            : 'Check-in/out attempts refused because the employee was outside the hotel radius or the hotel location is not configured — with distance, reason and device.'}
        </span>
        <button onClick={load} className={btnGhost}>{ar ? 'تحديث' : 'Refresh'}</button>
      </div>
      {loading && <div className="text-xs text-slate-500">{ar ? 'جاري التحميل…' : 'Loading…'}</div>}
      {err && <div className="text-xs text-rose-600">{err}</div>}
      {!loading && !err && pageItems.length === 0 && (
        <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">
          {ar ? 'لا توجد محاولات خارج النطاق — كل التسجيلات كانت داخل الفندق.' : 'No out-of-range attempts — every record was inside the hotel.'}
        </div>
      )}
      <div className="flex-1 min-h-0 flex flex-col gap-1.5">
        {pageItems.map((a, i) => {
          const name = pick(a.employeeName as string, a.fullName as string, a.full_name as string, a.name as string) || '—';
          const at = pick(a.attemptedAt as string, a.attempted_at as string, a.createdAt as string, a.created_at as string, a.at as string) || '';
          const dist = pick(a.distanceM as number, a.distance_m as number, a.distance as number);
          const device = pick(a.deviceLabel as string, a.device_label as string, a.device as string) || '—';
          const reason = (a.reason as string) || '';
          return (
            <div key={i} className="flex items-center gap-2 px-3 py-2 rounded-xl border bg-white dark:bg-slate-900 text-xs">
              <span className="font-extrabold text-sm flex-1 min-w-0 truncate">{name}</span>
              <span className="text-slate-500 shrink-0" dir="ltr">{at ? String(at).slice(0, 16).replace('T', ' ') : '—'}</span>
              <span className="font-black text-rose-600 shrink-0" dir="ltr">{dist !== undefined && dist !== null ? `${Math.round(Number(dist)).toLocaleString('en-US')} m` : '—'}</span>
              {reason === 'NOT_CONFIGURED' && <span className="font-bold text-amber-600 shrink-0">{ar ? 'الموقع غير مضبوط' : 'Not configured'}</span>}
              <span className="text-slate-500 shrink-0 truncate max-w-32" dir="ltr">{device}</span>
            </div>
          );
        })}
      </div>
      {attempts.length > 0 && (
        <div className="shrink-0">
          <Pagination page={page} totalPages={totalPages} onPage={setPage} total={attempts.length} perPage={perPage} lang={lang} />
        </div>
      )}
    </div>
  );
}

// ===== Month view per employee =====
function MonthView({ lang, employees, canCorrect, onCorrect }: {
  lang: Lang; employees: Employee[]; canCorrect: boolean;
  onCorrect: (row: AttendanceRow) => void;
}) {
  const ar = lang === 'ar';
  const [empId, setEmpId] = useState<string>('');
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [days, setDays] = useState<MonthDay[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => {
    if (!empId) { setDays([]); return; }
    setLoading(true);
    setErr('');
    // Real shape: { employee, attendance: { days: DayAttendance[],
    // presentDays, absentDays, ... }, events: [...] } — days are
    // camelCase and cover the WHOLE month (future days read ABSENT).
    apiFetch<{
      attendance?: { days?: Array<Record<string, unknown>> };
      days?: Array<Record<string, unknown>>;
      events?: Array<{ event_date?: string; is_correction?: number }>;
    }>(`/api/hr/attendance/month?employeeId=${empId}&month=${month}`)
      .then((r) => {
        const rawDays = r.attendance?.days || r.days || [];
        const correctedDates = new Set(
          (r.events || []).filter((e) => e.is_correction).map((e) => String(e.event_date || '').slice(0, 10))
        );
        setDays(rawDays.map((d) => {
          const m = normalizeMonthDay(d);
          if (correctedDates.has(m.date)) m.is_correction = true;
          return m;
        }));
      })
      .catch((e) => setErr(errMessage(e)))
      .finally(() => setLoading(false));
  }, [empId, month]);
  const emp = employees.find((e) => String(e.id) === empId);
  // The server fills the whole month — future days are not absences.
  const todayStr = new Date().toISOString().slice(0, 10);
  const pastDays = days.filter((d) => d.date <= todayStr);
  const present = pastDays.filter((d) => d.status === 'PRESENT' || d.status === 'LATE').length;
  const late = pastDays.filter((d) => d.status === 'LATE').length;
  const absent = pastDays.filter((d) => d.status === 'ABSENT').length;
  const leave = pastDays.filter((d) => d.status === 'LEAVE').length;
  return (
    <div className="flex-1 min-h-0 flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <select value={empId} onChange={(e) => setEmpId(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs">
          <option value="">{ar ? '— اختر الموظف —' : '— Choose employee —'}</option>
          {employees.map((e) => <option key={e.id} value={e.id}>{e.full_name} ({e.employee_code})</option>)}
        </select>
        <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs" />
        {emp && <span className="text-xs font-bold text-slate-500">{ar ? 'حاضر' : 'Present'} {present} • {ar ? 'متأخر' : 'Late'} {late} • {ar ? 'غائب' : 'Absent'} {absent} • {ar ? 'إجازة' : 'Leave'} {leave}</span>}
      </div>
      {loading && <div className="text-xs text-slate-500">{ar ? 'جاري التحميل…' : 'Loading…'}</div>}
      {err && <div className="text-xs text-rose-600">{err}</div>}
      {!empId && <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">{ar ? 'اختر موظفاً وشهراً لعرض أيام الحضور.' : 'Choose an employee and a month to see attendance days.'}</div>}
      {empId && days.length > 0 && (
        <div className="grid grid-cols-7 gap-1.5 text-[11px] overflow-y-auto">
          {days.map((d) => {
            const future = d.date > todayStr;
            return (
            <div key={d.date} className={`p-2 rounded-lg border ${future ? 'bg-slate-50 dark:bg-slate-800/50 border-slate-200 text-slate-400' : d.status === 'PRESENT' ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200' : d.status === 'LATE' ? 'bg-amber-50 dark:bg-amber-950/30 border-amber-200' : d.status === 'LEAVE' ? 'bg-sky-50 dark:bg-sky-950/30 border-sky-200' : 'bg-rose-50 dark:bg-rose-950/30 border-rose-200'}`}>
              <div className="font-bold">{d.date.slice(8)} <span className="text-slate-400 font-normal">{d.date.slice(0, 7)}</span></div>
              <div className="font-bold">{future ? '—' : d.status === 'PRESENT' ? 'حاضر' : d.status === 'LATE' ? `متأخر ${d.late_minutes || 0}د` : d.status === 'LEAVE' ? 'إجازة' : 'غائب'}</div>
              <div className="text-slate-500" dir="ltr">{d.in_at ? String(d.in_at).slice(11, 16) : '—'}{d.out_at ? ` – ${String(d.out_at).slice(11, 16)}` : ''}</div>
              <div className="text-slate-500">{d.method ? (d.method === 'QR' ? 'QR' : d.method === 'FINGERPRINT' ? 'بصمة' : d.method === 'KIOSK_PIN' ? 'لوحة أرقام' : d.method === 'MANUAL' ? 'يدوي' : d.method) : ''}{d.is_correction ? ` • ${ar ? 'تصحيح' : 'correction'}` : ''}</div>
              {canCorrect && !future && (
                <button
                  onClick={() => onCorrect({ employee_id: emp!.id, full_name: emp!.full_name, status: d.status, in_at: d.in_at, out_at: d.out_at })}
                  className="mt-1 px-2 py-0.5 rounded bg-white dark:bg-slate-800 border text-[10px] font-bold"
                >{ar ? 'تصحيح' : 'Correct'}</button>
              )}
            </div>
            );
          })}
        </div>
      )}
      {empId && !loading && days.length === 0 && !err && (
        <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">{ar ? 'لا توجد بيانات حضور لهذا الشهر.' : 'No attendance data for this month.'}</div>
      )}
    </div>
  );
}

// ===== Scan popup: camera preview + token entry + manual code fallback =====
// The popup STAYS OPEN after each successful scan (reception scans many
// employees in a row) — the last result shows inside, the board refreshes.
// Manual code: the backend has NO receptionist manual check-in endpoint
// (scan accepts only a QR token or a FINGERPRINT/KIOSK_PIN device), so
// the manual tab records a correction event (manager/HR only, reason
// required) — for the receptionist it explains to use QR or call a
// manager. Backend gap, flagged for the parent: a POST
// /api/hr/attendance/manual for the receptionist would close it.
function ScanModal({ lang, employees, canCorrect, onClose, onRecorded }: {
  lang: Lang; employees: Employee[]; canCorrect: boolean; onClose: () => void; onRecorded: () => void;
}) {
  const ar = lang === 'ar';
  const [mode, setMode] = useState<'token' | 'code'>('token');
  const [token, setToken] = useState('');
  const [code, setCode] = useState('');
  const [codeType, setCodeType] = useState<'IN' | 'OUT'>('IN');
  const [codeReason, setCodeReason] = useState(ar ? 'تسجيل يدوي — الكاميرا/الماسح معطّل' : 'Manual entry — camera/scanner down');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [last, setLast] = useState<{ name: string; type: string; time: string; late?: boolean; lateMinutes?: number; dup?: boolean } | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [cameraOn, setCameraOn] = useState(false);

  const startCamera = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
        setCameraOn(true);
      }
    } catch {
      setErr(ar ? 'تعذر فتح الكاميرا — استخدم الإدخال اليدوي.' : 'Could not open the camera — use manual entry.');
    }
  };
  useEffect(() => {
    return () => {
      const v = videoRef.current;
      if (v?.srcObject) (v.srcObject as MediaStream).getTracks().forEach((t) => t.stop());
    };
  }, []);

  const submitToken = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!token.trim()) return;
    setBusy(true);
    setErr('');
    try {
      // Real response: { event: { event_type, event_at, ... },
      // employee: { id, fullName, employeeCode }, eventType, lateMinutes,
      // isDuplicate } — camelCase employee, no `late` boolean.
      const r = await apiFetch<{
        event?: { event_type?: string; event_at?: string };
        employee?: { fullName?: string; full_name?: string };
        eventType?: string; lateMinutes?: number; isDuplicate?: boolean;
      }>(
        '/api/hr/attendance/scan',
        { method: 'POST', idempotent: true, body: JSON.stringify({ token: token.trim(), deviceId: 'DESK-WEB' }) }
      );
      const type = r.eventType || r.event?.event_type || 'IN';
      const time = String(r.event?.event_at || '').slice(11, 16);
      const lateMinutes = Number(r.lateMinutes || 0);
      setLast({ name: r.employee?.fullName || r.employee?.full_name || '', type, time, late: lateMinutes > 0, lateMinutes, dup: r.isDuplicate });
      setToken('');
      onRecorded();
    } catch (e2) {
      setErr(errMessage(e2));
    } finally {
      setBusy(false);
    }
  };
  const submitCode = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const emp = employees.find((x) => x.employee_code.trim() === code.trim() || x.full_name.includes(code.trim()));
    if (!emp) {
      setErr(ar ? 'لم يتم العثور على موظف بهذا الكود أو الاسم.' : 'No employee found with this code or name.');
      return;
    }
    if (!codeReason.trim()) {
      setErr(ar ? 'سبب التسجيل اليدوي مطلوب — يُسجَّل باسمك في السجل.' : 'A reason for the manual entry is required — it is recorded under your name.');
      return;
    }
    setBusy(true);
    setErr('');
    try {
      // Manual entry = a correction event (manager/HR only): the scan
      // endpoint rejects method MANUAL with 400, so it cannot go there.
      const today = new Date().toISOString().slice(0, 10);
      const now = new Date().toTimeString().slice(0, 5);
      await apiFetch('/api/hr/attendance/correct', {
        method: 'POST', idempotent: true,
        body: JSON.stringify({ employeeId: emp.id, eventDate: today, eventType: codeType, eventAt: `${today}T${now}:00`, reason: codeReason.trim() })
      });
      setLast({ name: emp.full_name, type: codeType, time: now, late: false });
      setCode('');
      onRecorded();
    } catch (e2) {
      setErr(errMessage(e2));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell title={ar ? 'مسح حضور' : 'Scan attendance'} onClose={onClose}>
      <div className="flex gap-1.5">
        <button onClick={() => setMode('token')} className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1 ${mode === 'token' ? 'bg-[#0d2a45] text-white' : 'border bg-white dark:bg-slate-800'}`}><ScanLine className="w-3.5 h-3.5" />{ar ? 'رمز QR' : 'QR token'}</button>
        <button onClick={() => setMode('code')} className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1 ${mode === 'code' ? 'bg-[#0d2a45] text-white' : 'border bg-white dark:bg-slate-800'}`}><Keyboard className="w-3.5 h-3.5" />{ar ? 'كود الموظف يدوياً' : 'Employee code'}</button>
      </div>
      <div className="rounded-xl border bg-slate-950 overflow-hidden">
        <video ref={videoRef} className="w-full h-40 object-cover" muted playsInline />
        {!cameraOn && (
          <button onClick={startCamera} className="w-full py-2 text-xs font-bold text-white flex items-center justify-center gap-1">
            <Camera className="w-4 h-4" /> {ar ? 'تشغيل الكاميرا (للتحقق البصري من الموظف)' : 'Turn on camera (visual check)'}
          </button>
        )}
      </div>
      <p className="text-[11px] text-slate-500">
        {ar ? 'تأكد بصرياً من اسم الموظف وصورته قبل التسجيل — الرمز وحده إثبات حيازة وليس هوية. ماسح الباركود USB يكتب الرمز في الحقل تلقائياً؛ اضغط Enter للتسجيل.' : 'Visually confirm the employee name/photo before recording — the code alone proves possession, not identity. A USB barcode scanner types the token into the field automatically; press Enter to record.'}
      </p>
      {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
      {last && (
        <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200 text-xs font-bold">
          {last.name} — {last.type === 'IN' ? (ar ? 'دخول' : 'IN') : (ar ? 'خروج' : 'OUT')} {last.time}
          {last.late ? ` • ${ar ? 'متأخر' : 'Late'} ${last.lateMinutes || 0} ${ar ? 'دقيقة' : 'min'}` : ''}
          {last.dup ? ` • ${ar ? 'مُسجَّل من قبل داخل نافذة التكرار — لم يُنشأ حدث جديد' : 'already recorded inside the duplicate window — no new event created'}` : ''}
        </div>
      )}
      {mode === 'token' ? (
        <form onSubmit={submitToken} className="flex gap-2">
          <input autoFocus value={token} onChange={(e) => setToken(e.target.value)} placeholder={ar ? 'الصق الرمز أو امسحه بالماسح…' : 'Paste or scan the token…'} className={inputCls} dir="ltr" />
          <button type="submit" disabled={busy || !token.trim()} className={btnGold}>{busy ? '…' : ar ? 'تسجيل' : 'Record'}</button>
        </form>
      ) : !canCorrect ? (
        <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 text-xs font-semibold">
          {ar ? 'التسجيل اليدوي بالكود للمدير/الموارد البشرية فقط — امسح رمز QR للموظف، أو اطلب من المدير تسجيله من هنا.' : 'Manual code entry is manager/HR only — scan the employee QR code, or ask a manager to record it from here.'}
        </div>
      ) : (
        <form onSubmit={submitCode} className="space-y-2">
          <div className="flex gap-2">
            <input autoFocus value={code} onChange={(e) => setCode(e.target.value)} placeholder={ar ? 'كود الموظف (مثال: EMP-001) أو الاسم…' : 'Employee code (e.g. EMP-001) or name…'} className={inputCls} />
            <select value={codeType} onChange={(e) => setCodeType(e.target.value as 'IN' | 'OUT')} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs">
              <option value="IN">{ar ? 'دخول' : 'Check-in'}</option>
              <option value="OUT">{ar ? 'خروج' : 'Check-out'}</option>
            </select>
            <button type="submit" disabled={busy || !code.trim()} className={btnGold}>{busy ? '…' : ar ? 'تسجيل' : 'Record'}</button>
          </div>
          <input value={codeReason} onChange={(e) => setCodeReason(e.target.value)} placeholder={ar ? 'سبب التسجيل اليدوي (إجباري)…' : 'Reason for manual entry (required)…'} className={inputCls} />
          <p className="text-[11px] text-slate-500">{ar ? 'يُسجَّل كحدث تصحيح يدوي باسمك — لا يمحو الحدث الأصلي.' : 'Recorded as a manual correction event under your name — it never overwrites the original.'}</p>
        </form>
      )}
      <div className="flex justify-end">
        <button onClick={onClose} className={btnGhost}>{ar ? 'إغلاق' : 'Close'}</button>
      </div>
    </ModalShell>
  );
}

// ===== Manual correction popup (manager/HR only) =====
function CorrectionModal({ lang, row, onClose, onDone }: {
  lang: Lang; row: AttendanceRow; onClose: () => void; onDone: (m: string) => void;
}) {
  const ar = lang === 'ar';
  const [eventType, setEventType] = useState<'IN' | 'OUT'>('IN');
  const [time, setTime] = useState(() => new Date().toTimeString().slice(0, 5));
  const [date, setDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reason.trim()) { setErr(ar ? 'سبب التصحيح مطلوب — يُسجَّل باسمك في السجل.' : 'A correction reason is required — it is recorded under your name.'); return; }
    setBusy(true);
    try {
      // Server body: { employeeId, eventDate, eventType, eventAt, reason,
      // correctsEventId? } — eventAt is a timestamp, eventDate YYYY-MM-DD.
      await apiFetch('/api/hr/attendance/correct', { method: 'POST', idempotent: true, body: JSON.stringify({ employeeId: row.employee_id, eventDate: date, eventType, eventAt: `${date}T${time}:00`, reason: reason.trim() }) });
      onDone(ar ? 'تم تسجيل التصحيح — يظهر كحدث تصحيح ولا يمحو الحدث الأصلي.' : 'Correction recorded — it shows as a correction event and never overwrites the original.');
    } catch (e2) {
      setErr(errMessage(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ModalShell title={`${ar ? 'تصحيح حضور — ' : 'Correct attendance — '}${row.full_name}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
        <p className="text-[11px] text-slate-500">
          {ar ? 'التصحيح حدث جديد يُضاف للسجل (is_correction) ويُعتمد باسمك — لا يمحو الحدث الأصلي أبداً. الاستقبال لا يستطيع إسقاط التأخير؛ التصحيح للمدير/الموارد البشرية فقط.' : 'A correction is a new appended event (is_correction) verified under your name — it never overwrites the original. Reception cannot waive lateness; corrections are manager/HR only.'}
        </p>
        <div className="grid grid-cols-3 gap-3">
          {field(ar ? 'التاريخ' : 'Date', <input type="date" className={inputCls} value={date} onChange={(e) => setDate(e.target.value)} />)}
          {field(ar ? 'النوع' : 'Type', (
            <select className={inputCls} value={eventType} onChange={(e) => setEventType(e.target.value as 'IN' | 'OUT')}>
              <option value="IN">{ar ? 'دخول' : 'Check-in'}</option>
              <option value="OUT">{ar ? 'خروج' : 'Check-out'}</option>
            </select>
          ))}
          {field(ar ? 'الوقت' : 'Time', <input type="time" className={inputCls} value={time} onChange={(e) => setTime(e.target.value)} />)}
        </div>
        {field(ar ? 'سبب التصحيح (إجباري)' : 'Correction reason (required)', (
          <textarea rows={2} className={inputCls} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={ar ? 'مثال: بصمة غير مقروءة — تحقق بالبطاقة / نسي البصمة' : 'e.g. fingerprint unreadable — verified by ID card'} />
        ))}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
          <button type="submit" disabled={busy} className={btnNavy}>{busy ? '…' : ar ? 'حفظ التصحيح' : 'Save correction'}</button>
        </div>
      </form>
    </ModalShell>
  );
}

// ===== Leave request popup =====
function LeaveFormModal({ lang, employees, onClose, onDone }: {
  lang: Lang; employees: Employee[]; onClose: () => void; onDone: (m: string) => void;
}) {
  const ar = lang === 'ar';
  const [empId, setEmpId] = useState('');
  const [type, setType] = useState('ANNUAL');
  const [start, setStart] = useState(() => new Date().toISOString().slice(0, 10));
  const [end, setEnd] = useState(() => new Date().toISOString().slice(0, 10));
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!empId) { setErr(ar ? 'اختر الموظف.' : 'Choose the employee.'); return; }
    setBusy(true);
    try {
      await apiFetch('/api/hr/leaves', { method: 'POST', idempotent: true, body: JSON.stringify({ employeeId: Number(empId), leaveType: type, startDate: start, endDate: end, reason: reason.trim() }) });
      onDone(ar ? 'تم إرسال طلب الإجازة للاعتماد.' : 'Leave request submitted for approval.');
    } catch (e2) {
      setErr(errMessage(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ModalShell title={ar ? 'طلب إجازة جديد' : 'New leave request'} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
        {field(ar ? 'الموظف' : 'Employee', (
          <select className={inputCls} value={empId} onChange={(e) => setEmpId(e.target.value)}>
            <option value="">{ar ? '— اختر —' : '— Choose —'}</option>
            {employees.map((e) => <option key={e.id} value={e.id}>{e.full_name} ({e.employee_code})</option>)}
          </select>
        ))}
        {field(ar ? 'نوع الإجازة' : 'Leave type', (
          <select className={inputCls} value={type} onChange={(e) => setType(e.target.value)}>
            {Object.keys(LEAVE_TYPE_AR).map((t) => <option key={t} value={t}>{LEAVE_TYPE_AR[t]}</option>)}
          </select>
        ))}
        <div className="grid grid-cols-2 gap-3">
          {field(ar ? 'من' : 'From', <input type="date" className={inputCls} value={start} onChange={(e) => setStart(e.target.value)} />)}
          {field(ar ? 'إلى' : 'To', <input type="date" className={inputCls} value={end} onChange={(e) => setEnd(e.target.value)} />)}
        </div>
        <p className="text-[11px] text-slate-500">{ar ? 'سنوية/مرضية = إجازة مدفوعة بلا خصم. بدون أجر = خصم أيامها (الراتب ÷ 30 لليوم).' : 'Annual/sick = paid leave, no deduction. Unpaid = those days are deducted (base ÷ 30 per day).'}</p>
        {field(ar ? 'السبب' : 'Reason', <textarea rows={2} className={inputCls} value={reason} onChange={(e) => setReason(e.target.value)} />)}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
          <button type="submit" disabled={busy} className={btnGold}>{busy ? '…' : ar ? 'إرسال الطلب' : 'Submit request'}</button>
        </div>
      </form>
    </ModalShell>
  );
}
