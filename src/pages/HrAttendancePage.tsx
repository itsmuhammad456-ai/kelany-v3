import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Clock3, ScanLine, CalendarDays, Plus, Camera, Keyboard } from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../types';
import { apiFetch, apiUrl, getStoredToken } from '../lib/api';
import { usePagination, paginate, useViewportPerPage, Pagination } from '../components/Pagination';
import {
  canAttendanceView, canAttendanceManage, canAttendanceScan, canDevicesManage, canDecideApprovals, canCorrectAttendance,
  normalizeTodayRow, normalizeMonthDay,
  ATT_STATUS_AR, ATT_STATUS_CLS, attStatusLabel, leaveTypeLabel, LEAVE_TYPE_AR,
  MATRIX_CELL_AR, MATRIX_CELL_CLS, MATRIX_CELL_LETTER_AR, riskKindLabel, RISK_SEVERITY_CLS, MONTH_AR, moneyOrHidden,
  SHIFT_LABEL_AR, shiftLabel, methodLabel, guardrailLabel,
  cairoTodayStr, cairoNowTime, cairoWallTimeToIso,
  type AttendanceRow, type AttendanceCounts, type MonthDay, type LeaveRequest, type Employee,
  type TeamMatrix, type RiskItem, type PendingHrApproval, type ExtraShift, fmtTime
} from '../lib/hr';
import {
  ModalShell, inputCls, btnNavy, btnGold, btnGhost, btnDanger, btnGreen, field,
  BlockedState, LoadError, errMessage, Chip
} from '../components/HrShared';
import { fetchGeofenceAttempts, pick, friendlyErrorMessage } from '../lib/board';

type SubTab = 'today' | 'month' | 'leaves' | 'extra' | 'geofence' | 'matrix' | 'risks' | 'bulk' | 'devices';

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
  const canDevices = canDevicesManage(perms);
  const canScan = canAttendanceScan(perms);
  const [subTab, setSubTab] = useState<SubTab>('today');
  const [rows, setRows] = useState<AttendanceRow[]>([]);
  const [counts, setCounts] = useState<AttendanceCounts | null>(null);
  const [workDate, setWorkDate] = useState(() => cairoTodayStr());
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
  const [extraShifts, setExtraShifts] = useState<ExtraShift[]>([]);
  const [extraFormOpen, setExtraFormOpen] = useState(false);
  const [extraMonth, setExtraMonth] = useState(() => cairoTodayStr().slice(0, 7));
  const [employees, setEmployees] = useState<Employee[]>([]);

  const loadToday = async () => {
    try {
      // Real shape: { date, counts: { present, late, absent, onLeave,
      // missingCheckout }, rows: [{ employeeId, fullName, employeeCode,
      // department, shiftName, status, checkInAt, checkOutAt,
      // lateMinutes, missingCheckout, method }] } — camelCase rows.
      const res = await apiFetch<{
        date: string;
        counts: { present?: number; late?: number; absent?: number; onLeave?: number; rest?: number; notStarted?: number; insideNow?: number; missingCheckout?: number };
        rows: Array<Record<string, unknown>>;
      }>('/api/hr/attendance/today');
      const rows = (res.rows || []).map((r) => normalizeTodayRow(r));
      setRows(rows);
      setCounts({
        present: res.counts?.present || 0,
        late: res.counts?.late || 0,
        absent: res.counts?.absent || 0,
        onLeave: res.counts?.onLeave || 0,
        rest: res.counts?.rest || 0,
        notStarted: res.counts?.notStarted || 0,
        insideNow: res.counts?.insideNow || 0,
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
  const loadExtraShifts = async (month = extraMonth) => {
    try {
      const res = await apiFetch<{ extraShifts: ExtraShift[] }>(`/api/hr/extra-shifts?month=${month}`);
      setExtraShifts(res.extraShifts || []);
    } catch {
      setExtraShifts([]);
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
    loadExtraShifts();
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
  const pendingExtra = extraShifts.filter((x) => x.status === 'PENDING');

  const decideExtra = async (row: ExtraShift, approve: boolean) => {
    const reason = approve ? '' : window.prompt(ar ? 'سبب الرفض:' : 'Rejection reason:') || '';
    if (!approve && !reason) return;
    try {
      await apiFetch(`/api/hr/extra-shifts/${row.id}/decide`, {
        method: 'POST', idempotent: true,
        body: JSON.stringify({ decision: approve ? 'APPROVED' : 'REJECTED', reason })
      });
      setMsg(approve
        ? (ar ? 'تم اعتماد الوردية الإضافية — ستظهر سطرًا مستقلًا في قسيمة الراتب.' : 'Extra shift approved — it will appear as its own payslip line.')
        : (ar ? 'تم رفض الوردية الإضافية.' : 'Extra shift rejected.'));
      loadExtraShifts();
    } catch (err) {
      setMsg(errMessage(err));
    }
  };

  const detectExtra = async () => {
    try {
      const res = await apiFetch<{ created: number }>('/api/hr/extra-shifts/detect', {
        method: 'POST', idempotent: true, body: JSON.stringify({ month: extraMonth })
      });
      setMsg(res.created > 0
        ? (ar ? `تم اكتشاف ${res.created} وردية إضافية محتملة من البصمات — راجعها واعتمد أو ارفض، لا تُصرف تلقائياً.` : `Detected ${res.created} possible extra shifts — review before paying.`)
        : (ar ? 'لا توجد ورديات إضافية جديدة في بصمات هذا الشهر.' : 'No new extra shifts in this month\'s punches.'));
      loadExtraShifts();
    } catch (err) {
      setMsg(errMessage(err));
    }
  };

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
            {clock.toLocaleTimeString('en-GB', { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}
          </span>
          {canScan && (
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
          ['matrix', ar ? 'المصفوفة اليومية' : 'Team matrix'],
          ['risks', ar ? 'قائمة المخاطر' : 'Risk list'],
          ['month', ar ? 'شهر موظف' : 'Employee month'],
          ['leaves', ar ? `الإجازات${pendingLeaves.length > 0 ? ` (${pendingLeaves.length})` : ''}` : `Leaves${pendingLeaves.length > 0 ? ` (${pendingLeaves.length})` : ''}`],
          ['extra', ar ? `ورديات إضافية${pendingExtra.length > 0 ? ` (${pendingExtra.length})` : ''}` : `Extra shifts${pendingExtra.length > 0 ? ` (${pendingExtra.length})` : ''}`],
          // Bulk HR approval (GAP item 2): the manager decides every
          // pending payroll run / advance / leave in one action — each
          // item still goes through the Approvals Center rules (SoD,
          // role) and reports its own result.
          ...(canDecide ? [['bulk', ar ? 'اعتماد جماعي' : 'Bulk approval'] as [SubTab, string]] : []),
          // Geofence attempts (migration 039 track) — manager/HR only:
          // every check-in/out refused for being outside the hotel
          // radius, so a fake "I was at the hotel" claim is checkable.
          ...(canCorrect ? [['geofence', ar ? 'محاولات خارج النطاق' : 'Out-of-range attempts'] as [SubTab, string]] : []),
          ...(canDevices ? [['devices', ar ? 'أجهزة الحضور' : 'Attendance devices'] as [SubTab, string]] : [])
        ] as Array<[SubTab, string]>).map(([k, label]) => (
          <button key={k} onClick={() => setSubTab(k)} className={`px-3 py-1.5 rounded-lg text-xs font-bold ${subTab === k ? 'bg-[#0d2a45] text-white' : 'bg-white dark:bg-slate-900 border'}`}>{label}</button>
        ))}
        <span className="ms-auto text-[11px] text-slate-500 self-center">{ar ? 'تتحدث اللوحة تلقائياً كل 60 ثانية' : 'Board auto-refreshes every 60 seconds'}</span>
      </div>

      {subTab === 'today' && (
        <>
          {/* Counts strip */}
          {counts && (
            <div className="grid grid-cols-4 sm:grid-cols-8 gap-2 shrink-0 text-center">
              {([
                [ar ? 'حاضر' : 'Present', counts.present, 'text-emerald-600'],
                [ar ? 'داخل الآن' : 'Inside now', counts.insideNow, 'text-emerald-700'],
                [ar ? 'متأخر' : 'Late', counts.late, 'text-amber-600'],
                [ar ? 'غائب' : 'Absent', counts.absent, 'text-rose-600'],
                [ar ? 'لسه ما بدأش' : 'Not started', counts.notStarted, 'text-slate-500'],
                [ar ? 'راحة أسبوعية' : 'Weekly rest', counts.rest, 'text-teal-600'],
                [ar ? 'إجازة' : 'On leave', counts.onLeave, 'text-sky-600'],
                [ar ? 'نسي الخروج' : 'Forgot check-out', counts.notCheckedOut, 'text-violet-600']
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
              {Object.keys(ATT_STATUS_AR).filter((s) => s !== 'NOT_CHECKED_OUT').map((s) => <option key={s} value={s}>{attStatusLabel(s, ar)}</option>)}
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
                  <div className="text-[11px] text-slate-500 truncate">{r.department || ''}{r.shift_name ? ` • ${ar ? 'وردية' : 'Shift'} ${shiftLabel(r.shift_name, ar)}` : ''}{r.scheduled_start ? ` • ${ar ? 'يبدأ' : 'starts'} ${r.scheduled_start}` : ''}</div>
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
                  {r.method ? methodLabel(r.method, ar) : '—'}
                </div>
                <span className="flex flex-wrap gap-1 shrink-0">
                  <Chip cls={ATT_STATUS_CLS[r.status] || 'bg-slate-100 text-slate-600 border-slate-200'}>
                    {attStatusLabel(r.status, ar)}
                    {r.status === 'LATE' && r.late_minutes ? ` ${r.late_minutes} ${ar ? 'دقيقة' : 'min'}` : ''}
                  </Chip>
                  {r.inside_now && (
                    <Chip cls="bg-emerald-600 text-white border-emerald-600">{ar ? 'داخل الآن' : 'Inside now'}</Chip>
                  )}
                  {r.missing_checkout && (
                    <Chip cls={ATT_STATUS_CLS.NOT_CHECKED_OUT}>{ar ? 'نسي الخروج' : 'Forgot check-out'}</Chip>
                  )}
                </span>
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

      {subTab === 'matrix' && <TeamMatrixView lang={lang} />}

      {subTab === 'risks' && <RisksView lang={lang} />}

      {subTab === 'bulk' && <BulkApprovalView lang={lang} />}

      {subTab === 'month' && <MonthView lang={lang} employees={employees} canCorrect={canCorrect} onCorrect={(row) => setCorrectOpen(row)} />}

      {subTab === 'geofence' && <GeofenceAttemptsView lang={lang} />}

      {subTab === 'devices' && <DevicesView lang={lang} employees={employees} onMapped={loadToday} />}

      {subTab === 'extra' && (
        <div className="flex-1 min-h-0 flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <span className="text-xs font-bold text-slate-500 flex-1 min-w-[220px]">
              {ar
                ? 'موظف غطّى وردية زميل غائب = وردية إضافية تُصرف له بعد الاعتماد. الغائب يظل غائبًا (إلا لو يوم راحته/إجازته المعتمدة) — التغطية لا تمسح الغياب.'
                : 'Covering an absent colleague = an extra shift, paid after approval. The absent colleague still counts absent unless it is his rest/approved leave.'}
            </span>
            <input type="month" value={extraMonth} onChange={(e) => { setExtraMonth(e.target.value); loadExtraShifts(e.target.value); }} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs" />
            {canManage && <button onClick={detectExtra} className={btnGhost}>{ar ? 'اكتشاف من البصمات' : 'Detect from punches'}</button>}
            {canManage && <button onClick={() => setExtraFormOpen(true)} className={btnGold + ' flex items-center gap-1'}><Plus className="w-3.5 h-3.5" />{ar ? 'تغطية يدوية' : 'Manual coverage'}</button>}
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-1.5">
            {extraShifts.length === 0 && <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">{ar ? 'لا توجد ورديات إضافية في هذا الشهر. جرّب «اكتشاف من البصمات» أو سجّل تغطية يدوية.' : 'No extra shifts this month.'}</div>}
            {extraShifts.map((x) => (
              <div key={x.id} className="flex items-center gap-2 px-3 py-2 rounded-xl border bg-white dark:bg-slate-900">
                <CalendarDays className="w-4 h-4 text-amber-600 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-extrabold truncate">
                    {x.employee_name || `#${x.employee_id}`} — {ar ? 'غطّى' : 'covered'} {shiftLabel(x.shift_code, ar)}
                    {x.covered_for_name ? ` ${ar ? 'بدل' : 'for'} ${x.covered_for_name}` : ''}
                  </div>
                  <div className="text-[11px] text-slate-500 truncate">
                    <span dir="ltr">{String(x.work_date).slice(0, 10)}</span>
                    {' • '}{x.source === 'AUTO' ? (ar ? 'اكتشاف من البصمات' : 'Auto-detected') : (ar ? 'تغطية يدوية' : 'Manual')}
                    {x.hours ? ` • ${x.hours} ${ar ? 'ساعة' : 'h'}` : ''}
                    {x.reason ? ` • ${x.reason}` : ''}
                  </div>
                  {(x.flags || []).length > 0 && (
                    <div className="text-[11px] font-bold text-rose-600 truncate">
                      ⚠ {(x.flags || []).map((f) => guardrailLabel(f, ar)).join(' • ')}
                    </div>
                  )}
                  {x.status === 'REJECTED' && x.decision_reason && (
                    <div className="text-[11px] text-slate-500 truncate">{ar ? 'سبب الرفض' : 'Rejected'}: {x.decision_reason}</div>
                  )}
                </div>
                <div className="text-center shrink-0">
                  <div className="font-black text-sm">{x.pay_amount === null || x.pay_amount === undefined ? '—' : x.pay_amount}</div>
                  <div className="text-[10px] text-slate-500">{ar ? 'التكلفة قبل الاعتماد' : 'Cost'}</div>
                </div>
                <Chip cls={x.status === 'APPROVED' ? 'bg-emerald-100 text-emerald-800 border-emerald-200' : x.status === 'REJECTED' ? 'bg-rose-100 text-rose-800 border-rose-200' : 'bg-amber-100 text-amber-800 border-amber-200'}>
                  {x.status === 'APPROVED' ? (ar ? 'معتمدة' : 'Approved') : x.status === 'REJECTED' ? (ar ? 'مرفوضة' : 'Rejected') : (ar ? 'بانتظار الاعتماد' : 'Pending')}
                </Chip>
                {canDecide && x.status === 'PENDING' && (
                  <div className="flex gap-1 shrink-0">
                    <button onClick={() => decideExtra(x, true)} className={btnGreen}>{ar ? 'اعتماد' : 'Approve'}</button>
                    <button onClick={() => decideExtra(x, false)} className={btnDanger}>{ar ? 'رفض' : 'Reject'}</button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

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
                  <div className="text-sm font-extrabold truncate">{l.full_name || `#${l.employee_id}`} — {leaveTypeLabel(l.leave_type, ar)}</div>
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
      {extraFormOpen && (
        <ExtraShiftFormModal lang={lang} employees={employees} onClose={() => setExtraFormOpen(false)} onDone={(m) => { setMsg(m); setExtraFormOpen(false); loadExtraShifts(); }} />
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
              <span className="text-slate-500 shrink-0" dir="ltr">{at ? `${String(at).slice(0, 10)} ${fmtTime(String(at))}` : '—'}</span>
              <span className="font-black text-rose-600 shrink-0" dir="ltr">{dist !== undefined && dist !== null ? `${Math.round(Number(dist)).toLocaleString('en-US')} ${ar ? 'م' : 'm'}` : '—'}</span>
              {reason === 'NOT_CONFIGURED'
                ? <span className="font-bold text-amber-600 shrink-0">{ar ? 'الموقع غير مضبوط' : 'Not configured'}</span>
                : reason ? <span className="font-bold text-amber-600 shrink-0">{ar ? 'خارج النطاق' : 'Out of range'}</span> : null}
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
  const [month, setMonth] = useState(() => cairoTodayStr().slice(0, 7));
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
  const [exporting, setExporting] = useState(false);
  // Monthly attendance Excel (summary + daily detail) from the same
  // computation payroll uses — selected employee, or everyone when
  // none is selected. Attendance only, no money columns.
  const exportExcel = async () => {
    setExporting(true);
    setErr('');
    try {
      const qs = empId ? `month=${month}&employeeId=${empId}` : `month=${month}`;
      const res = await fetch(apiUrl(`/api/hr/attendance/month-report/export?${qs}`), {
        headers: { Authorization: `Bearer ${getStoredToken() || ''}` }
      });
      if (!res.ok) throw new Error(ar ? 'تعذر تصدير الملف — حاول تاني' : `Export failed (HTTP ${res.status})`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = ar ? `حضور-${month}.xlsx` : `attendance-${month}.xlsx`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setExporting(false);
    }
  };
  // The server fills the whole month — future days are not absences.
  const todayStr = cairoTodayStr();
  const pastDays = days.filter((d) => d.date <= todayStr);
  const present = pastDays.filter((d) => d.status === 'PRESENT' || d.status === 'LATE').length;
  const late = pastDays.filter((d) => d.status === 'LATE').length;
  const absent = pastDays.filter((d) => d.status === 'ABSENT').length;
  const leave = pastDays.filter((d) => d.status === 'LEAVE').length;
  const rest = pastDays.filter((d) => d.status === 'REST').length;
  return (
    <div className="flex-1 min-h-0 flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <select value={empId} onChange={(e) => setEmpId(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs">
          <option value="">{ar ? '— اختر الموظف —' : '— Choose employee —'}</option>
          {employees.map((e) => <option key={e.id} value={e.id}>{e.full_name} ({e.employee_code})</option>)}
        </select>
        <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs" />
        {emp && <span className="text-xs font-bold text-slate-500">{ar ? 'حاضر' : 'Present'} {present} • {ar ? 'متأخر' : 'Late'} {late} • {ar ? 'غائب' : 'Absent'} {absent} • {ar ? 'إجازة' : 'Leave'} {leave} • {ar ? 'راحة أسبوعية' : 'Weekly rest'} {rest}</span>}
        <button onClick={exportExcel} disabled={exporting} className={btnGhost + ' ms-auto'}>
          {exporting ? '…' : ar ? (empId ? 'تصدير Excel — الموظف ده' : 'تصدير Excel — كل الموظفين') : (empId ? 'Export Excel — this employee' : 'Export Excel — all employees')}
        </button>
      </div>
      {loading && <div className="text-xs text-slate-500">{ar ? 'جاري التحميل…' : 'Loading…'}</div>}
      {err && <div className="text-xs text-rose-600">{err}</div>}
      {!empId && <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">{ar ? 'اختر موظفاً وشهراً لعرض أيام الحضور.' : 'Choose an employee and a month to see attendance days.'}</div>}
      {empId && days.length > 0 && (
        <div className="grid grid-cols-7 gap-1.5 text-[11px] overflow-y-auto">
          {days.map((d) => {
            const future = d.date > todayStr;
            return (
            <div key={d.date} className={`p-2 rounded-lg border ${future ? 'bg-slate-50 dark:bg-slate-800/50 border-slate-200 text-slate-400' : d.status === 'PRESENT' ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200' : d.status === 'LATE' ? 'bg-amber-50 dark:bg-amber-950/30 border-amber-200' : d.status === 'LEAVE' ? 'bg-sky-50 dark:bg-sky-950/30 border-sky-200' : d.status === 'REST' ? 'bg-teal-50 dark:bg-teal-950/30 border-teal-200' : 'bg-rose-50 dark:bg-rose-950/30 border-rose-200'}`}>
              <div className="font-bold">{d.date.slice(8)} <span className="text-slate-400 font-normal">{d.date.slice(0, 7)}</span></div>
              <div className="font-bold">{future ? '—' : d.status === 'LATE' ? `${attStatusLabel(d.status, ar)} ${d.late_minutes || 0}${ar ? 'د' : 'm'}` : attStatusLabel(d.status, ar)}{!future && d.missing_checkout ? ` • ${ar ? 'نسي الخروج' : 'forgot check-out'}` : ''}{!future && d.inside_now ? ` • ${ar ? 'داخل الآن' : 'inside now'}` : ''}</div>
              <div className="text-slate-500" dir="ltr">{d.in_at ? fmtTime(d.in_at) : '—'}{d.out_at ? ` – ${fmtTime(d.out_at)}` : ''}</div>
              <div className="text-slate-500">{d.method ? methodLabel(d.method, ar) : ''}{d.is_correction ? ` • ${ar ? 'تصحيح' : 'correction'}` : ''}</div>
              {!future && (d.flags || []).length > 0 && (
                <div className="text-rose-600 font-bold">⚠ {(d.flags || []).map((f) => guardrailLabel(f, ar)).join(' • ')}</div>
              )}
              {canCorrect && !future && (
                <button
                  onClick={() => onCorrect({ employee_id: emp!.id, full_name: emp!.full_name, status: d.status, in_at: d.in_at, out_at: d.out_at, date: d.date })}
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
      const time = fmtTime(r.event?.event_at);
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
      const today = cairoTodayStr();
      const now = cairoNowTime();
      await apiFetch('/api/hr/attendance/correct', {
        method: 'POST', idempotent: true,
        body: JSON.stringify({ employeeId: emp.id, eventDate: today, eventType: codeType, eventAt: cairoWallTimeToIso(today, now), reason: codeReason.trim() })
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
  // Prefill the clicked day (month view), not today; times are Cairo.
  const [date, setDate] = useState(() => row.date || cairoTodayStr());
  const [time, setTime] = useState(() => (row.in_at ? fmtTime(row.in_at) : cairoNowTime()));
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
      await apiFetch('/api/hr/attendance/correct', { method: 'POST', idempotent: true, body: JSON.stringify({ employeeId: row.employee_id, eventDate: date, eventType, eventAt: cairoWallTimeToIso(date, time), reason: reason.trim() }) });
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
          {ar ? 'التصحيح حدث جديد يُضاف للسجل ويُعتمد باسمك — لا يمحو الحدث الأصلي أبداً. الاستقبال لا يستطيع إسقاط التأخير؛ التصحيح للمدير/الموارد البشرية فقط.' : 'A correction is a new appended event verified under your name — it never overwrites the original. Reception cannot waive lateness; corrections are manager/HR only.'}
        </p>
        <div className="grid grid-cols-3 gap-3">
          {field(ar ? 'التاريخ' : 'Date', <input type="date" className={inputCls} value={date} max={cairoTodayStr()} onChange={(e) => setDate(e.target.value)} />)}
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
function ExtraShiftFormModal({ lang, employees, onClose, onDone }: {
  lang: Lang; employees: Employee[]; onClose: () => void; onDone: (m: string) => void;
}) {
  const ar = lang === 'ar';
  const [empId, setEmpId] = useState('');
  const [coveredForId, setCoveredForId] = useState('');
  const [date, setDate] = useState(() => cairoTodayStr());
  const [shiftCode, setShiftCode] = useState('EVENING');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!empId) { setErr(ar ? 'اختر الموظف الذي غطّى الوردية.' : 'Choose the covering employee.'); return; }
    if (!reason.trim()) { setErr(ar ? 'اكتب السبب: مين غاب وليه.' : 'Reason is required.'); return; }
    setBusy(true);
    try {
      await apiFetch('/api/hr/extra-shifts', {
        method: 'POST', idempotent: true,
        body: JSON.stringify({
          employeeId: Number(empId),
          coveredForEmployeeId: coveredForId ? Number(coveredForId) : null,
          workDate: date, shiftCode, reason: reason.trim()
        })
      });
      onDone(ar ? 'تم تسجيل التغطية — بانتظار الاعتماد قبل الصرف في الراتب.' : 'Coverage recorded — pending approval before payroll.');
    } catch (e2) {
      setErr(errMessage(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ModalShell title={ar ? 'تغطية وردية (وردية إضافية)' : 'Shift coverage (extra shift)'} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
        {field(ar ? 'الموظف الذي غطّى' : 'Covering employee', (
          <select className={inputCls} value={empId} onChange={(e) => setEmpId(e.target.value)}>
            <option value="">{ar ? '— اختر —' : '— Choose —'}</option>
            {employees.map((e) => <option key={e.id} value={e.id}>{e.full_name} ({e.employee_code})</option>)}
          </select>
        ))}
        {field(ar ? 'غطّى بدل مين؟ (اختياري)' : 'Covered for (optional)', (
          <select className={inputCls} value={coveredForId} onChange={(e) => setCoveredForId(e.target.value)}>
            <option value="">{ar ? '— بدون تحديد —' : '— Not specified —'}</option>
            {employees.filter((e) => String(e.id) !== empId).map((e) => <option key={e.id} value={e.id}>{e.full_name} ({e.employee_code})</option>)}
          </select>
        ))}
        <div className="grid grid-cols-2 gap-3">
          {field(ar ? 'اليوم' : 'Date', (
            <input type="date" className={inputCls} value={date} onChange={(e) => setDate(e.target.value)} />
          ))}
          {field(ar ? 'الوردية المغطاة' : 'Covered shift', (
            <select className={inputCls} value={shiftCode} onChange={(e) => setShiftCode(e.target.value)}>
              {Object.entries(SHIFT_LABEL_AR).filter(([k]) => k !== 'FLEXIBLE').map(([k, label]) => (
                <option key={k} value={k}>{label}</option>
              ))}
            </select>
          ))}
        </div>
        {field(ar ? 'السبب (مين غاب وليه)' : 'Reason', (
          <input className={inputCls} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={ar ? 'مثال: غياب موظف المسائي' : 'e.g. evening employee absent'} />
        ))}
        <div className="text-[11px] text-slate-500">
          {ar
            ? 'القيمة تُحسب من الإعدادات (افتراضي: أجر يوم كامل = الأساسي ÷ 30) وتظهر قبل الاعتماد. الغائب يظل غائبًا ما لم يكن يوم راحته أو إجازته المعتمدة.'
            : 'Pay comes from settings (default: one day rate = base ÷ 30) and shows before approval.'}
        </div>
        <div className="flex gap-2 justify-end">
          <button type="button" onClick={onClose} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
          <button type="submit" disabled={busy} className={btnNavy}>{busy ? '…' : (ar ? 'تسجيل التغطية' : 'Record coverage')}</button>
        </div>
      </form>
    </ModalShell>
  );
}

function LeaveFormModal({ lang, employees, onClose, onDone }: {
  lang: Lang; employees: Employee[]; onClose: () => void; onDone: (m: string) => void;
}) {
  const ar = lang === 'ar';
  const [empId, setEmpId] = useState('');
  const [type, setType] = useState('ANNUAL');
  const [start, setStart] = useState(() => cairoTodayStr());
  const [end, setEnd] = useState(() => cairoTodayStr());
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [balance, setBalance] = useState<{ leavePolicy: string; allowance: number; used: number; remaining: number; restDays: number } | null>(null);
  const pickEmployee = async (id: string) => {
    setEmpId(id);
    setBalance(null);
    if (!id) return;
    try {
      const b = await apiFetch<{ leavePolicy: string; allowance: number; used: number; remaining: number; restDays: number }>(
        `/api/hr/employees/${id}/leave-balance?month=${start.slice(0, 7)}`
      );
      setBalance(b);
    } catch { setBalance(null); }
  };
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
          <select className={inputCls} value={empId} onChange={(e) => pickEmployee(e.target.value)}>
            <option value="">{ar ? '— اختر —' : '— Choose —'}</option>
            {employees.map((e) => <option key={e.id} value={e.id}>{e.full_name} ({e.employee_code})</option>)}
          </select>
        ))}
        {balance && (
          <div className="p-2.5 rounded-lg bg-sky-50 text-sky-800 text-xs font-semibold">
            {balance.leavePolicy === 'MONTHLY_DAYS'
              ? (ar ? `نظام الموظف: ${balance.allowance} يوم إجازة في الشهر — مستخدم ${balance.used}، متبقي ${balance.remaining}. ما زاد عن العدد يُحسب غيابًا.` : `Monthly allowance ${balance.allowance}, used ${balance.used}, remaining ${balance.remaining}.`)
              : balance.leavePolicy === 'WEEKLY'
                ? (ar ? `نظام الموظف: إجازة أسبوعية — أيام الراحة هذا الشهر ${balance.restDays}، لا تُحسب غيابًا.` : `Weekly rest — ${balance.restDays} rest days this month.`)
                : (ar ? 'نظام الموظف: بدون إجازة — يوم عدم الحضور يُحسب غيابًا ما لم تُعتمد إجازة مدفوعة.' : 'No leave system.')}
          </div>
        )}
        {field(ar ? 'نوع الإجازة' : 'Leave type', (
          <select className={inputCls} value={type} onChange={(e) => setType(e.target.value)}>
            {Object.keys(LEAVE_TYPE_AR).map((t) => <option key={t} value={t}>{leaveTypeLabel(t, ar)}</option>)}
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

// ===== Team month matrix (GAP item 2) =====
// One screen, whole team: rows = employees, columns = days. Cells
// are the same statuses as the per-employee month view (same event
// log, same computation — no second source of truth). Compact cells
// so a 31-day month fits 1366px without horizontal scrolling;
// employee rows are paginated so the page never scrolls either.
// Arabic letters: ح حاضر / م متأخر / غ غائب / إ إجازة مدفوعة /
// ب إجازة بدون أجر / ر راحة أسبوعية / ل لسه ما بدأش / · يوم قادم.
function TeamMatrixView({ lang }: { lang: Lang }) {
  const ar = lang === 'ar';
  const [month, setMonth] = useState(() => cairoTodayStr().slice(0, 7));
  const [matrix, setMatrix] = useState<TeamMatrix | null>(null);
  const [dept, setDept] = useState('');
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const load = async (m: string) => {
    setLoading(true);
    setErr('');
    try {
      const res = await apiFetch<TeamMatrix>(`/api/hr/attendance/matrix?month=${m}`);
      setMatrix(res);
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(month); }, [month]);
  const rows = useMemo(() => {
    if (!matrix) return [];
    return dept ? matrix.employees.filter((r) => r.department === dept) : matrix.employees;
  }, [matrix, dept, month]);
  const departments = useMemo(() => [...new Set((matrix?.employees || []).map((r) => r.department).filter(Boolean) as string[])], [matrix]);
  const perPage = useViewportPerPage(12, 9, 6);
  const { page, setPage, totalPages } = usePagination(rows.length, perPage, `${month}|${dept}`);
  const pageItems = paginate(rows, page, perPage);
  const days = matrix ? Array.from({ length: matrix.daysInMonth }, (_, i) => i + 1) : [];
  const cols = `minmax(140px, 1.5fr) repeat(${days.length}, minmax(20px, 1fr)) repeat(4, 30px)`;
  const cellTitle = (r: { fullName: string }, c: { date: string; code: string; lateMinutes: number; missingCheckout: boolean }) =>
    `${r.fullName} — ${c.date} — ${ar ? (MATRIX_CELL_AR[c.code as keyof typeof MATRIX_CELL_AR] || 'حالة أخرى') : c.code}${c.lateMinutes ? ` — ${ar ? 'تأخير' : 'late'} ${c.lateMinutes} ${ar ? 'دقيقة' : 'min'}` : ''}${c.missingCheckout ? ` — ${ar ? 'نسي الخروج' : 'forgot check-out'}` : ''}`;
  return (
    <div className="flex-1 min-h-0 flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs" />
        <select value={dept} onChange={(e) => setDept(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs">
          <option value="">{ar ? 'كل الأقسام' : 'All departments'}</option>
          {departments.map((d) => <option key={d} value={d}>{d}</option>)}
        </select>
        <span className="text-[11px] text-slate-500">{ar ? 'المصفوفة عرض تشغيلي فوق نفس سجل الحضور — أرقامها تطابق «شهر موظف» تمامًا. يوم الراحة الأسبوعية لا يُحسب غيابًا، ووردية اليوم اللي لسه ما بدأتش لا تُحسب غيابًا.' : 'The matrix is an operational view over the same attendance log — its numbers match the per-employee month view exactly. Weekly rest and a shift that has not started yet never count as absence.'}</span>
        <button onClick={() => load(month)} className={btnGhost}>{ar ? 'تحديث' : 'Refresh'}</button>
      </div>
      {loading && <div className="text-xs text-slate-500">{ar ? 'جاري التحميل…' : 'Loading…'}</div>}
      {err && <div className="text-xs text-rose-600">{err}</div>}
      {!loading && !err && matrix && (
        <>
          <div className="rounded-xl border bg-white dark:bg-slate-900 px-2 py-1.5 shrink-0">
            <div className="grid items-center text-center text-[10px] font-bold" style={{ gridTemplateColumns: cols }}>
              <div className="text-start text-xs">{ar ? 'الموظف' : 'Employee'}</div>
              {days.map((d) => <div key={d} className={d > 28 ? 'text-slate-400' : ''}>{d}</div>)}
              <div className="text-emerald-700" title={ar ? 'حاضر' : 'Present'}>ح</div>
              <div className="text-amber-700" title={ar ? 'متأخر' : 'Late'}>م</div>
              <div className="text-rose-700" title={ar ? 'غائب' : 'Absent'}>غ</div>
              <div className="text-sky-700" title={ar ? 'إجازة' : 'Leave'}>إ</div>
            </div>
            {pageItems.map((r) => (
              <div key={r.employeeId} className="grid items-center text-center border-t border-slate-100 dark:border-slate-800" style={{ gridTemplateColumns: cols }}>
                <div className="text-start text-xs font-extrabold truncate py-1" title={`${r.fullName} (${r.employeeCode}) — ${r.department || ''}`}>
                  {r.fullName} <span className="font-mono font-normal text-slate-400 text-[10px]">{r.employeeCode}</span>
                </div>
                {r.days.map((c) => (
                  <div key={c.date} title={cellTitle(r, c)} className={`mx-px my-0.5 h-5 leading-5 rounded text-[10px] font-black ${MATRIX_CELL_CLS[c.code]}${c.missingCheckout ? ' ring-1 ring-violet-500' : ''}`}>
                    {ar ? MATRIX_CELL_LETTER_AR[c.code] : (c.code === 'F' ? '·' : c.code)}
                  </div>
                ))}
                <div className="text-[11px] font-black text-emerald-700">{r.presentDays}</div>
                <div className="text-[11px] font-black text-amber-700">{r.lateDays}</div>
                <div className="text-[11px] font-black text-rose-700">{r.absentDays}</div>
                <div className="text-[11px] font-black text-sky-700">{r.paidLeaveDays + r.unpaidLeaveDays}</div>
              </div>
            ))}
            <div className="grid items-center text-center text-[10px] font-bold border-t border-slate-200 dark:border-slate-700 pt-1" style={{ gridTemplateColumns: cols }}>
              <div className="text-start text-xs">{ar ? 'حاضرون في اليوم' : 'Present per day'}</div>
              {matrix.dayTotals.map((t) => <div key={t.date} className="text-emerald-700">{t.present + t.late}</div>)}
              <div className="text-emerald-700">{matrix.employees.reduce((s, r) => s + r.presentDays, 0)}</div>
              <div className="text-amber-700">{matrix.employees.reduce((s, r) => s + r.lateDays, 0)}</div>
              <div className="text-rose-700">{matrix.employees.reduce((s, r) => s + r.absentDays, 0)}</div>
              <div className="text-sky-700">{matrix.employees.reduce((s, r) => s + r.paidLeaveDays + r.unpaidLeaveDays, 0)}</div>
            </div>
          </div>
          <div className="flex flex-wrap gap-2 shrink-0 text-[11px] font-bold text-slate-500">
            {(['P', 'L', 'A', 'V', 'U', 'R', 'N'] as const).map((c) => (
              <span key={c} className="flex items-center gap-1"><span className={`inline-block w-4 h-4 leading-4 text-center rounded text-[10px] font-black ${MATRIX_CELL_CLS[c]}`}>{ar ? MATRIX_CELL_LETTER_AR[c] : c}</span> {ar ? MATRIX_CELL_AR[c] : c}</span>
            ))}
            <span className="flex items-center gap-1"><span className="inline-block w-4 h-4 leading-4 text-center rounded text-[10px] font-black ring-1 ring-violet-500 bg-white">·</span> {ar ? 'حلقة بنفسجية = نسي الخروج' : 'violet ring = forgot check-out'}</span>
          </div>
          <div className="shrink-0">
            <Pagination page={page} totalPages={totalPages} onPage={setPage} total={rows.length} perPage={perPage} lang={lang} />
          </div>
        </>
      )}
    </div>
  );
}

// ===== Risk list (GAP item 2) =====
// Live from the same matrix + leave/approval tables — no stored
// rows to go stale. Ordered high → warning → info.
function RisksView({ lang }: { lang: Lang }) {
  const ar = lang === 'ar';
  const [month, setMonth] = useState(() => cairoTodayStr().slice(0, 7));
  const [items, setItems] = useState<RiskItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const load = async (m: string) => {
    setLoading(true);
    setErr('');
    try {
      const res = await apiFetch<{ items: RiskItem[] }>(`/api/hr/attendance/risks?month=${m}`);
      setItems(res.items || []);
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(month); }, [month]);
  const perPage = useViewportPerPage(8, 6, 5);
  const { page, setPage, totalPages } = usePagination(items.length, perPage, month);
  const pageItems = paginate(items, page, perPage);
  const high = items.filter((i) => i.severity === 'high').length;
  const warn = items.filter((i) => i.severity === 'warning').length;
  return (
    <div className="flex-1 min-h-0 flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs" />
        <span className="text-xs font-bold text-slate-500">
          {ar ? `مخاطر ${MONTH_AR(month)}: ` : `Risks for ${MONTH_AR(month)}: `}
          <span className="text-rose-600">{high} {ar ? 'عالية' : 'high'}</span>
          {' • '}
          <span className="text-amber-600">{warn} {ar ? 'تحذير' : 'warning'}</span>
          {' • '}
          <span className="text-sky-600">{items.length - high - warn} {ar ? 'معلومة' : 'info'}</span>
        </span>
        <span className="text-[11px] text-slate-500">{ar ? 'غياب متكرر = 3 أيام فأكثر في الشهر، تأخير متكرر = 3 مرات فأكثر. «يوم بلا تسجيل» يعني أن الفندق كله لم يسجل فيه أحد — تحقق من جهاز المسح.' : 'Repeated absence = 3+ days in the month, repeated lateness = 3+ times. A "day with no registration" means nobody in the whole hotel clocked in that day — check the scanner.'}</span>
        <button onClick={() => load(month)} className={btnGhost}>{ar ? 'تحديث' : 'Refresh'}</button>
      </div>
      {loading && <div className="text-xs text-slate-500">{ar ? 'جاري التحميل…' : 'Loading…'}</div>}
      {err && <div className="text-xs text-rose-600">{err}</div>}
      {!loading && !err && pageItems.length === 0 && (
        <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">
          {ar ? 'لا توجد مخاطر هذا الشهر — لا غياب متكرر ولا تأخير متكرر ولا أيام بلا تسجيل.' : 'No risks this month — no repeated absence, no repeated lateness, no days without registration.'}
        </div>
      )}
      <div className="flex-1 min-h-0 flex flex-col gap-1.5">
        {pageItems.map((it, i) => (
          <div key={i} className="flex items-center gap-2 px-3 py-2 rounded-xl border bg-white dark:bg-slate-900">
            <Chip cls={RISK_SEVERITY_CLS[it.severity] || 'bg-slate-100 text-slate-600 border-slate-200'}>
              {it.severity === 'high' ? (ar ? 'عالية' : 'High') : it.severity === 'warning' ? (ar ? 'تحذير' : 'Warning') : (ar ? 'معلومة' : 'Info')}
            </Chip>
            <span className="text-xs font-extrabold shrink-0">{riskKindLabel(it.kind, ar)}</span>
            <span className="text-xs flex-1 min-w-0">{it.detailAr}</span>
            {it.employeeCode && <span className="text-[11px] font-mono text-slate-500 shrink-0">{it.employeeCode}</span>}
          </div>
        ))}
        {pageItems.length > 0 && pageItems.length < perPage && <div className="flex-1" />}
      </div>
      {items.length > 0 && (
        <div className="shrink-0">
          <Pagination page={page} totalPages={totalPages} onPage={setPage} total={items.length} perPage={perPage} lang={lang} />
        </div>
      )}
    </div>
  );
}

// ===== Bulk HR approval (GAP item 2 — اعتماد جماعي) =====
function BulkApprovalView({ lang }: { lang: Lang }) {
  const ar = lang === 'ar';
  const [items, setItems] = useState<PendingHrApproval[]>([]);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [results, setResults] = useState<Array<{ approvalId: number; requestNumber: string | null; ok: boolean; error?: string; message?: string }> | null>(null);
  const load = async () => {
    setLoading(true);
    setErr('');
    try {
      const res = await apiFetch<{ approvals: PendingHrApproval[] }>('/api/hr/approvals/pending');
      setItems(res.approvals || []);
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, []);
  const toggle = (id: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const toggleAll = () => {
    setSelected(selected.size === items.length ? new Set() : new Set(items.map((i) => i.id)));
  };
  const decide = async (decision: 'APPROVED' | 'REJECTED') => {
    let reason = '';
    if (decision === 'REJECTED') {
      reason = window.prompt(ar ? 'سبب الرفض الجماعي (يظهر في سجل كل طلب):' : 'Bulk rejection reason (shown on every request):') || '';
      if (!reason) return;
    }
    if (selected.size === 0) return;
    setBusy(true);
    setMsg('');
    setResults(null);
    try {
      const r = await apiFetch<{ results: Array<{ approvalId: number; requestNumber: string | null; ok: boolean; error?: string; message?: string }>; decided: number; failed: number }>(
        '/api/hr/approvals/bulk-decide',
        { method: 'POST', idempotent: true, body: JSON.stringify({ approvalIds: [...selected], decision, reason }) }
      );
      setResults(r.results || []);
      setMsg(decision === 'APPROVED'
        ? (ar ? `تم اعتماد ${r.decided} — فشل ${r.failed} (كل فشل بسبب قاعدة: فصل واجبات أو صلاحية — راجع التفاصيل أدناه).` : `Approved ${r.decided} — ${r.failed} failed (each failure is a rule: SoD or role — see details below).`)
        : (ar ? `تم رفض ${r.decided} — فشل ${r.failed}.` : `Rejected ${r.decided} — ${r.failed} failed.`));
      setSelected(new Set());
      load();
    } catch (e) {
      setMsg(errMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const opAr: Record<string, string> = { PAYROLL_RUN: ar ? 'مسير رواتب' : 'Payroll run', SALARY_ADVANCE: ar ? 'سلفة' : 'Advance', LEAVE_REQUEST: ar ? 'إجازة' : 'Leave' };
  return (
    <div className="flex-1 min-h-0 flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <span className="text-xs font-bold text-slate-500">
          {ar ? 'كل طلبات الاعتماد المعلقة للموارد البشرية (مسير رواتب / سلفة / إجازة) — حدّد واعتمد أو ارفض دفعة واحدة. فصل الواجبات والصلاحيات يُطبَّقان على كل طلب على حدة؛ طلبك أنت لا يعتمده غيرك (إلا مسؤول النظام).' : 'Every pending HR approval (payroll run / advance / leave) — select and approve or reject in one go. SoD and role rules still apply per request; your own request is never approved by you (except System Admin).'}
        </span>
        <button onClick={load} className={btnGhost}>{ar ? 'تحديث' : 'Refresh'}</button>
      </div>
      {msg && <div className="shrink-0 px-3 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 text-xs font-semibold">{msg}</div>}
      {loading && <div className="text-xs text-slate-500">{ar ? 'جاري التحميل…' : 'Loading…'}</div>}
      {err && <div className="text-xs text-rose-600">{err}</div>}
      {!loading && !err && items.length === 0 && !results && (
        <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">
          {ar ? 'لا توجد طلبات اعتماد معلقة للموارد البشرية.' : 'No pending HR approvals.'}
        </div>
      )}
      {results && results.filter((r) => !r.ok).length > 0 && (
        <div className="shrink-0 p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold space-y-0.5">
          {results.filter((r) => !r.ok).map((r) => (
            <div key={r.approvalId}>{r.requestNumber || `#${r.approvalId}`} — {ar ? (r.message && /[\u0600-\u06FF]/.test(r.message) ? r.message : 'تعذّر تنفيذ القرار على هذا الطلب — راجع الصلاحيات وفصل الواجبات.') : (r.message || r.error || 'Failed')}</div>
          ))}
        </div>
      )}
      {items.length > 0 && (
        <>
          <div className="flex items-center gap-2 shrink-0">
            <label className="flex items-center gap-1.5 text-xs font-bold cursor-pointer">
              <input type="checkbox" checked={selected.size === items.length && items.length > 0} onChange={toggleAll} />
              {ar ? `تحديد الكل (${items.length})` : `Select all (${items.length})`}
            </label>
            <span className="text-xs text-slate-500">{ar ? `محدد: ${selected.size}` : `Selected: ${selected.size}`}</span>
            <div className="flex gap-1.5 ms-auto">
              <button disabled={busy || selected.size === 0} onClick={() => decide('APPROVED')} className={btnGreen}>{busy ? '…' : ar ? 'اعتماد المحدد' : 'Approve selected'}</button>
              <button disabled={busy || selected.size === 0} onClick={() => decide('REJECTED')} className={btnDanger}>{busy ? '…' : ar ? 'رفض المحدد' : 'Reject selected'}</button>
            </div>
          </div>
          <div className="flex-1 min-h-0 flex flex-col gap-1.5">
            {items.map((it) => (
              <label key={it.id} className={`flex items-center gap-2 px-3 py-2 rounded-xl border cursor-pointer ${selected.has(it.id) ? 'bg-amber-50 dark:bg-amber-900/20 border-amber-300' : 'bg-white dark:bg-slate-900'}`}>
                <input type="checkbox" checked={selected.has(it.id)} onChange={() => toggle(it.id)} />
                <span className="text-xs font-extrabold shrink-0">{opAr[it.operationType] || (ar ? 'طلب آخر' : it.operationType)}</span>
                <span className="text-xs flex-1 min-w-0 truncate">{it.summaryAr}</span>
                <span className="text-xs font-black shrink-0">{moneyOrHidden(it.amount, it.currency, ar)}</span>
                <span className="text-[11px] text-slate-500 shrink-0">{it.requesterName}</span>
                <span className="text-[11px] font-mono text-slate-500 shrink-0">{it.requestNumber}</span>
              </label>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

// ===== Attendance devices (Hikvision terminal, migration 056) =====
// Manager-only tab: registered terminals (name/model/serial/last
// seen), add-device popup (token shown ONCE with copy + warning),
// token regeneration, and «بصمات غير مرتبطة» — person numbers whose
// punches arrived before they were linked to an employee. Mapping
// backfills those punches into the attendance log.
interface AttendanceDevice {
  id: number; name: string; model: string; serial: string;
  lastSeenAt: string | null; createdAt: string;
}
interface UnmappedPunch { personId: string; count: number; lastAt: string }

function DevicesView({ lang, employees, onMapped }: {
  lang: Lang; employees: Employee[]; onMapped: () => void;
}) {
  const ar = lang === 'ar';
  const [devices, setDevices] = useState<AttendanceDevice[]>([]);
  const [unmapped, setUnmapped] = useState<UnmappedPunch[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [tokenOnce, setTokenOnce] = useState<{ deviceName: string; token: string } | null>(null);
  const [mapChoice, setMapChoice] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setLoading(true);
    setErr('');
    try {
      const [d, u] = await Promise.all([
        apiFetch<{ devices: AttendanceDevice[] }>('/api/hr/attendance-devices'),
        apiFetch<{ unmapped: UnmappedPunch[] }>('/api/hr/device-punches/unmapped')
      ]);
      setDevices(d.devices || []);
      setUnmapped(u.unmapped || []);
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, []);

  const regenerate = async (device: AttendanceDevice) => {
    if (!window.confirm(ar
      ? `تجديد رمز «${device.name}»؟ الرمز القديم سيتوقف فورًا ولازم تحدّثه في ملف .env على كمبيوتر الفندق.`
      : `Regenerate the token for "${device.name}"? The old token stops immediately and must be updated in .env on the hotel PC.`)) return;
    setBusy(true);
    setErr('');
    try {
      const r = await apiFetch<{ token: string }>(`/api/hr/attendance-devices/${device.id}/regenerate-token`, { method: 'POST', body: JSON.stringify({}) });
      setTokenOnce({ deviceName: device.name, token: r.token });
      load();
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const mapPerson = async (personId: string) => {
    const employeeId = Number(mapChoice[personId] || 0);
    if (!employeeId) { setErr(ar ? 'اختر الموظف أولًا قبل الربط.' : 'Choose the employee before mapping.'); return; }
    setBusy(true);
    setErr('');
    setMsg('');
    try {
      const r = await apiFetch<{ backfilled: number; duplicates: number }>('/api/hr/device-punches/map', {
        method: 'POST', idempotent: true,
        body: JSON.stringify({ personId, employeeId })
      });
      setMsg(ar
        ? `تم الربط — دخلت ${r.backfilled} بصمة سابقة في سجل الحضور${r.duplicates ? ` (${r.duplicates} مكررة داخل نافذة التكرار لم تُنشئ حدثًا جديدًا)` : ''}.`
        : `Mapped — ${r.backfilled} earlier punches entered the attendance log${r.duplicates ? ` (${r.duplicates} duplicates inside the duplicate window created no new event)` : ''}.`);
      load();
      onMapped();
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-2 overflow-y-auto">
      <div className="flex items-center justify-between shrink-0">
        <span className="text-xs font-bold text-slate-500">
          {ar
            ? 'جهاز البصمة على شبكة الفندق، ووكيل مزامنة صغير على كمبيوتر الفندق يرسل البصمات إلى كيلاني — تظهر هنا وفي حضور اليوم تلقائيًا.'
            : 'The fingerprint terminal sits on the hotel network; a small sync agent on the hotel PC sends punches to Kelany — they appear here and in Today automatically.'}
        </span>
        <div className="flex gap-1.5 shrink-0">
          <button onClick={load} className={btnGhost}>{ar ? 'تحديث' : 'Refresh'}</button>
          <button onClick={() => setAddOpen(true)} className={btnGold + ' flex items-center gap-1'}><Plus className="w-3.5 h-3.5" />{ar ? 'إضافة جهاز' : 'Add device'}</button>
        </div>
      </div>
      {msg && <div className="shrink-0 px-3 py-1.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200 text-xs font-semibold">{msg}</div>}
      {err && <div className="shrink-0 px-3 py-1.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
      {loading && <div className="text-xs text-slate-500">{ar ? 'جاري التحميل…' : 'Loading…'}</div>}

      {!loading && devices.length === 0 && (
        <div className="rounded-xl border bg-white dark:bg-slate-900 px-3 py-3 text-sm text-slate-500">
          {ar ? 'لا توجد أجهزة مسجلة بعد — اضغط «إضافة جهاز» وسجّل جهاز البصمة، وانسخ الرمز الذي سيظهر مرة واحدة إلى وكيل المزامنة على كمبيوتر الفندق.' : 'No devices registered yet — press "Add device", register the terminal, and copy the one-time token into the sync agent on the hotel PC.'}
        </div>
      )}
      {devices.map((d) => (
        <div key={d.id} className="flex items-center gap-2 px-3 py-2 rounded-xl border bg-white dark:bg-slate-900 shrink-0">
          <ScanLine className="w-4 h-4 text-amber-500 shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-extrabold truncate">{d.name}</div>
            <div className="text-[11px] text-slate-500 truncate" dir="ltr">{[d.model, d.serial].filter(Boolean).join(' • ') || '—'}</div>
          </div>
          <div className="text-center shrink-0">
            <div className="text-[11px] font-bold" dir="ltr">{d.lastSeenAt ? `${String(d.lastSeenAt).slice(0, 10)} ${fmtTime(d.lastSeenAt)}` : '—'}</div>
            <div className="text-[10px] text-slate-500">{ar ? 'آخر اتصال' : 'Last seen'}</div>
          </div>
          <Chip cls={d.lastSeenAt ? 'bg-emerald-100 text-emerald-800 border-emerald-200' : 'bg-amber-100 text-amber-800 border-amber-200'}>
            {d.lastSeenAt ? (ar ? 'متصل' : 'Connected') : (ar ? 'لم يتصل بعد' : 'Never connected')}
          </Chip>
          <button disabled={busy} onClick={() => regenerate(d)} className={btnGhost}>{ar ? 'تجديد الرمز' : 'Regenerate token'}</button>
        </div>
      ))}

      <div className="shrink-0 pt-1">
        <div className="text-sm font-extrabold">{ar ? 'بصمات غير مرتبطة' : 'Unmapped punches'}{unmapped.length > 0 ? ` (${unmapped.length})` : ''}</div>
        <div className="text-[11px] text-slate-500">
          {ar
            ? 'أرقام أشخاص على الجهاز بصماتهم وصلت لكنهم غير مربوطين بموظف بعد — البصمات محفوظة ولا تضيع، وعند الربط تدخل كلها في سجل حضور الموظف.'
            : 'Device person numbers whose punches arrived before being linked to an employee — punches are kept, never lost, and all enter the employee record once mapped.'}
        </div>
      </div>
      {!loading && unmapped.length === 0 && (
        <div className="rounded-xl border bg-white dark:bg-slate-900 px-3 py-3 text-sm text-slate-500">
          {ar ? 'لا توجد بصمات غير مرتبطة — كل من بصم على الجهاز مربوط بموظف.' : 'No unmapped punches — everyone who punched is linked to an employee.'}
        </div>
      )}
      {unmapped.map((u) => (
        <div key={u.personId} className="flex flex-wrap items-center gap-2 px-3 py-2 rounded-xl border bg-white dark:bg-slate-900 shrink-0">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-extrabold">{ar ? 'رقم الشخص على الجهاز' : 'Device person'} <span className="font-mono" dir="ltr">{u.personId}</span></div>
            <div className="text-[11px] text-slate-500">
              {u.count} {ar ? 'بصمة' : 'punches'} • {ar ? 'آخرها' : 'last'} <span dir="ltr">{String(u.lastAt).slice(0, 10)} {fmtTime(u.lastAt)}</span>
            </div>
          </div>
          <select
            value={mapChoice[u.personId] || ''}
            onChange={(e) => setMapChoice((c) => ({ ...c, [u.personId]: e.target.value }))}
            className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs"
          >
            <option value="">{ar ? '— اختر الموظف —' : '— Choose employee —'}</option>
            {employees.map((e) => <option key={e.id} value={e.id}>{e.full_name} ({e.employee_code})</option>)}
          </select>
          <button disabled={busy} onClick={() => mapPerson(u.personId)} className={btnGold}>{busy ? '…' : ar ? 'ربط وإدخال البصمات' : 'Map + backfill'}</button>
        </div>
      ))}

      {addOpen && (
        <AddDeviceModal
          lang={lang}
          onClose={() => setAddOpen(false)}
          onCreated={(deviceName, token) => { setAddOpen(false); setTokenOnce({ deviceName, token }); load(); }}
        />
      )}
      {tokenOnce && (
        <ModalShell title={ar ? `رمز الجهاز — ${tokenOnce.deviceName}` : `Device token — ${tokenOnce.deviceName}`} onClose={() => setTokenOnce(null)}>
          <div className="space-y-3">
            <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 text-xs font-bold">
              {ar
                ? 'الرمز ده بيظهر مرة واحدة بس — انسخه دلوقتي وحطه في ملف .env عند وكيل المزامنة على كمبيوتر الفندق (DEVICE_TOKEN). لو ضاع، جدّده من زر «تجديد الرمز». متبعتوش لحد.'
                : 'This token is shown only once — copy it now into the sync agent .env on the hotel PC (DEVICE_TOKEN). If lost, regenerate it. Do not share it.'}
            </div>
            <div className="flex gap-2">
              <input readOnly value={tokenOnce.token} dir="ltr" className={inputCls + ' font-mono text-xs'} onFocus={(e) => e.target.select()} />
              <button
                className={btnGold}
                onClick={async () => {
                  try { await navigator.clipboard.writeText(tokenOnce.token); setMsg(ar ? 'تم نسخ الرمز.' : 'Token copied.'); }
                  catch { setErr(ar ? 'تعذر النسخ التلقائي — حدّد الرمز وانسخه يدويًا.' : 'Copy failed — select and copy manually.'); }
                }}
              >{ar ? 'نسخ' : 'Copy'}</button>
            </div>
            <div className="flex justify-end">
              <button onClick={() => setTokenOnce(null)} className={btnGhost}>{ar ? 'نسخته — إغلاق' : 'Copied — close'}</button>
            </div>
          </div>
        </ModalShell>
      )}
    </div>
  );
}

function AddDeviceModal({ lang, onClose, onCreated }: {
  lang: Lang; onClose: () => void; onCreated: (deviceName: string, token: string) => void;
}) {
  const ar = lang === 'ar';
  const [name, setName] = useState(ar ? 'جهاز بصمة الاستقبال' : 'Reception fingerprint terminal');
  const [model, setModel] = useState('DS-K1T321EFWX-B');
  const [serial, setSerial] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) { setErr(ar ? 'اسم الجهاز مطلوب.' : 'Device name is required.'); return; }
    setBusy(true);
    setErr('');
    try {
      // No idempotent flag on purpose: the response carries the
      // one-time token and must never be cached anywhere.
      const r = await apiFetch<{ device: AttendanceDevice; token: string }>('/api/hr/attendance-devices', {
        method: 'POST',
        body: JSON.stringify({ name: name.trim(), model: model.trim(), serial: serial.trim() })
      });
      onCreated(r.device.name, r.token);
    } catch (e2) {
      setErr(errMessage(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ModalShell title={ar ? 'إضافة جهاز حضور' : 'Add attendance device'} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
        {field(ar ? 'اسم الجهاز' : 'Device name', <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} required />)}
        <div className="grid grid-cols-2 gap-3">
          {field(ar ? 'الموديل' : 'Model', <input className={inputCls} value={model} onChange={(e) => setModel(e.target.value)} dir="ltr" />)}
          {field(ar ? 'الرقم التسلسلي (اختياري)' : 'Serial (optional)', <input className={inputCls} value={serial} onChange={(e) => setSerial(e.target.value)} dir="ltr" />)}
        </div>
        <p className="text-[11px] text-slate-500">
          {ar
            ? 'بعد الحفظ هيظهر رمز الجهاز مرة واحدة — انسخه إلى وكيل المزامنة على كمبيوتر الفندق. كيلاني بيحفظ بصمة الرمز بس، مش الرمز نفسه.'
            : 'After saving, the device token is shown once — copy it into the sync agent on the hotel PC. Kelany stores only the token hash, never the token itself.'}
        </p>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
          <button type="submit" disabled={busy} className={btnGold}>{busy ? '…' : ar ? 'حفظ وإظهار الرمز' : 'Save + show token'}</button>
        </div>
      </form>
    </ModalShell>
  );
}
