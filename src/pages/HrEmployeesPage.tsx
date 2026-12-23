import React, { useEffect, useMemo, useState } from 'react';
import { UserCog, Plus, Search, Link2, Ban, RotateCcw, Eye, X, Sparkles, Send, Users, LogIn, UserX, Clock3, DoorOpen, Wallet } from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { fmtHrMoney as fmtMoney } from '../lib/hr';
import { usePagination, paginate, useViewportPerPage, Pagination } from '../components/Pagination';
import {
  canEmployeesManage, canHrView, canCorrectAttendance, canAdvancesRequest, parseAllowances, salaryHidden, moneyOrHidden, normalizeMonthDay, normalizeTodayRow, ATT_STATUS_CLS,
  empStatusLabel, advStatusLabel, shiftLabel, attStatusLabel, fmtTime,
  type Employee, type Allowance, type MonthDay, type EmployeeDetail
} from '../lib/hr';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import {
  ModalShell, PageSkeleton, inputCls, btnNavy, btnGold, btnGhost, btnDanger, field,
  BlockedState, LoadError, errMessage, ContainerSelect, Chip
} from '../components/HrShared';
import { cairoToday } from '../lib/dates';

interface ManagerSummaryRow {
  employeeId: number; todayStatus: string; insideNow: boolean; missingCheckout: boolean;
  lateMinutes: number; checkInAt?: string | null; checkOutAt?: string | null;
  presentDays: number; workedDays?: number; paidLeaveDays?: number; absentDays: number; lateDaysCount: number; lateMinutesMonth: number;
  leavePolicy: string; leaveAllowance: number; leaveUsed: number; leaveRemaining: number; restDays: number;
  advancesThisMonth: number | null; advanceCapRemaining: number | null; advanceEarned: number | null;
}
interface ManagerSummary {
  date: string; month: string;
  counts: { active: number; present: number; late: number; absent: number; onLeave: number; rest: number; notStarted: number; insideNow: number; missingCheckout: number };
  advancesThisMonthTotal: number | null; rows: ManagerSummaryRow[];
}
const DEPARTMENTS = ['الاستقبال', 'النظافة', 'المطعم والبوفيه', 'الصيانة', 'المغسلة', 'الرحلات', 'المحاسبة', 'الإدارة', 'المخزن', 'أخرى'];

export const HrEmployeesPage: React.FC<{
  lang: Lang;
  property: HotelProperty | null;
  refreshSignal: number;
  user: UserSession;
}> = ({ lang, property, refreshSignal, user }) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const perms = user.permissions || [];
  const canManage = canEmployeesManage(perms);
  const canView = canHrView(perms);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [users, setUsers] = useState<Array<{ id: number; username: string; full_name: string; employee_id?: number | null }>>([]);
  const [loading, setLoading] = useState(true);
  const [blocked, setBlocked] = useState(false);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [search, setSearch] = useState('');
  const [dept, setDept] = useState('');
  const [status, setStatus] = useState('');
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Employee | null>(null);
  const [detail, setDetail] = useState<Employee | null>(null);
  const [summary, setSummary] = useState<ManagerSummary | null>(null);
  const [shiftFilter, setShiftFilter] = useState('');
  const [todayFilter, setTodayFilter] = useState('');
  const [saving, setSaving] = useState(false);

  const usersLoadedRef = { current: false };
  const ensureUsers = () => {
    if (usersLoadedRef.current) return;
    usersLoadedRef.current = true;
    apiFetch<{ users: typeof users }>('/api/admin/users').then((r) => setUsers(r.users || [])).catch(() => setUsers([]));
  };
  const load = async () => {
    setLoading(true);
    setError('');
    setBlocked(false);
    try {
      const [res, sum] = await Promise.all([
        apiFetch<{ employees: Employee[] }>('/api/hr/employees'),
        apiFetch<ManagerSummary>('/api/hr/employees/manager-summary').catch(() => null)
      ]);
      setEmployees(res.employees || []);
      setSummary(sum);
    } catch (e) {
      const err = e as { status?: number };
      if (err.status === 403) setBlocked(true);
      else setError(errMessage(e));
    } finally {
      setLoading(false);
    }
    // Users list loads only when the employee form opens (link
    // dropdown) — not on every page open.
  };
  useEffect(() => { load(); }, [refreshSignal]);

  const summaryBy = useMemo(() => new Map((summary?.rows || []).map((r) => [r.employeeId, r])), [summary]);
  const filtered = useMemo(() => {
    let list = employees;
    if (search.trim()) {
      const q = search.trim();
      list = list.filter((e) => e.full_name.includes(q) || e.employee_code.includes(q) || (e.phone || '').includes(q));
    }
    if (dept) list = list.filter((e) => e.department === dept);
    if (status === 'active') list = list.filter((e) => (e.employment_status || 'ACTIVE') === 'ACTIVE' && e.is_active !== 0);
    if (status === 'terminated') list = list.filter((e) => e.employment_status === 'TERMINATED');
    if (status === 'unlinked') list = list.filter((e) => !e.user_id);
    if (shiftFilter) list = list.filter((e) => (e.shift_name || '') === shiftFilter);
    if (todayFilter) list = list.filter((e) => {
      const r = summaryBy.get(e.id);
      if (!r) return false;
      if (todayFilter === 'INSIDE') return r.insideNow;
      if (todayFilter === 'MISSING') return r.missingCheckout;
      return r.todayStatus === todayFilter;
    });
    return list;
  }, [employees, search, dept, status, shiftFilter, todayFilter, summaryBy]);
  const perPage = useViewportPerPage(8, 6, 5);
  const { page, setPage, totalPages } = usePagination(filtered.length, perPage, `${search}|${dept}|${status}|${shiftFilter}|${todayFilter}`);
  const pageItems = paginate(filtered, page, perPage);
  const departments = useMemo(() => [...new Set(employees.map((e) => e.department).filter(Boolean))], [employees]);

  const terminate = async (e: Employee) => {
    if (!window.confirm(ar ? `إنهاء خدمة ${e.full_name}؟ يبقى سجله (رواتب/سلف/نقاط) قابلاً للقراءة، ولا يتعطل حساب دخوله تلقائياً.` : `Terminate ${e.full_name}? History stays readable; login is NOT deactivated automatically.`)) return;
    try {
      await apiFetch(`/api/hr/employees/${e.id}/terminate`, { method: 'POST', idempotent: true, body: JSON.stringify({ reason: ar ? 'إنهاء خدمة' : 'Terminated' }) });
      setMsg(ar ? 'تم إنهاء الخدمة.' : 'Employee terminated.');
      load();
    } catch (err) {
      setMsg(errMessage(err));
    }
  };
  const reactivate = async (e: Employee) => {
    try {
      await apiFetch(`/api/hr/employees/${e.id}/reactivate`, { method: 'POST', idempotent: true, body: '{}' });
      setMsg(ar ? 'تمت إعادة التفعيل.' : 'Employee reactivated.');
      load();
    } catch (err) {
      setMsg(errMessage(err));
    }
  };

  if (!canView) return <BlockedState lang={lang} />;
  if (loading) return <PageSkeleton title={ar ? 'الموظفون' : 'Employees'} />;
  if (blocked) return <BlockedState lang={lang} />;
  if (error) return <LoadError lang={lang} message={error} onRetry={load} />;

  const counts = summary?.counts;
  const cards = [
    { label: 'الموجودون', value: counts?.active ?? employees.filter((e) => e.employment_status === 'ACTIVE').length, icon: Users, cls: 'from-[#0d2a45] to-[#174a73] text-white', filter: '' },
    { label: 'داخل الآن', value: counts?.insideNow ?? 0, icon: LogIn, cls: 'bg-emerald-50 text-emerald-800 border-emerald-200', filter: 'INSIDE' },
    { label: 'غائب اليوم', value: counts?.absent ?? 0, icon: UserX, cls: 'bg-rose-50 text-rose-800 border-rose-200', filter: 'ABSENT' },
    { label: 'متأخر', value: counts?.late ?? 0, icon: Clock3, cls: 'bg-amber-50 text-amber-800 border-amber-200', filter: 'LATE' },
    { label: 'نسي الخروج', value: counts?.missingCheckout ?? 0, icon: DoorOpen, cls: 'bg-violet-50 text-violet-800 border-violet-200', filter: 'MISSING' },
    { label: 'سلف هذا الشهر', value: summary?.advancesThisMonthTotal == null ? 'مخفي' : fmtMoney(summary.advancesThisMonthTotal, cur), icon: Wallet, cls: 'bg-sky-50 text-sky-800 border-sky-200', filter: '' }
  ];
  return (
    <div className="h-full flex flex-col gap-2 text-slate-900 dark:text-slate-100">
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2">
          <span className="w-9 h-9 rounded-xl bg-[#0d2a45] flex items-center justify-center"><UserCog className="w-5 h-5 text-amber-400" /></span>
          <div>
            <h2 className="text-lg font-extrabold leading-5">الموظفون</h2>
            <HelpTip text={HELP.hrEmployees} label="شرح: الموظفون" />
            <span className="text-[11px] text-slate-500">لوحة المدير — الحضور والسلف والإجازات في مكان واحد</span>
          </div>
        </div>
        {canManage && (
          <button onClick={() => { ensureUsers(); setEditing(null); setFormOpen(true); }} className={btnGold + ' flex items-center gap-1'}>
            <Plus className="w-3.5 h-3.5" /> موظف جديد
          </button>
        )}
      </div>
      {msg && <div className="shrink-0 px-3 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 text-xs font-semibold">{msg}</div>}

      <div className="grid grid-cols-3 lg:grid-cols-6 gap-2 shrink-0">
        {cards.map((c) => (
          <button key={c.label} onClick={() => setTodayFilter(c.filter)} className={`rounded-2xl border bg-gradient-to-br p-2.5 text-start shadow-sm hover:shadow transition ${c.cls} ${todayFilter === c.filter && c.filter ? 'ring-2 ring-amber-400' : ''}`}>
            <c.icon className="w-4 h-4 mb-1 opacity-80" />
            <div className="text-lg font-black leading-5 truncate">{c.value}</div>
            <div className="text-[11px] font-bold opacity-80">{c.label}</div>
          </button>
        ))}
      </div>

      <AiEmployeesPanel summary={summary} employees={employees} currency={cur} />

      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <div className="relative flex-1 min-w-[180px] max-w-xs">
          <Search className="w-3.5 h-3.5 absolute top-2.5 start-2.5 text-slate-400" />
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="بحث بالاسم أو الكود أو الهاتف…" className="w-full ps-8 pe-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs" />
        </div>
        <select value={dept} onChange={(e) => setDept(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs">
          <option value="">كل الأقسام</option>
          {departments.map((d) => <option key={d} value={d}>{d}</option>)}
        </select>
        <select value={shiftFilter} onChange={(e) => setShiftFilter(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs">
          <option value="">كل الورديات</option>
          {['MORNING', 'DAY', 'EVENING', 'NIGHT', 'SAHAR', 'SPLIT', 'FLEXIBLE'].map((sh) => <option key={sh} value={sh}>{shiftLabel(sh, true)}</option>)}
        </select>
        <select value={todayFilter} onChange={(e) => setTodayFilter(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs">
          <option value="">حالة اليوم: الكل</option>
          <option value="PRESENT">حاضر</option><option value="INSIDE">داخل الآن</option>
          <option value="LATE">متأخر</option><option value="ABSENT">غائب</option>
          <option value="MISSING">نسي الخروج</option><option value="LEAVE">إجازة</option>
          <option value="REST">راحة أسبوعية</option><option value="NOT_STARTED">لسه ما بدأش</option>
        </select>
        <select value={status} onChange={(e) => setStatus(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs">
          <option value="">كل الحالات</option>
          <option value="active">نشط</option>
          <option value="terminated">منتهي</option>
          <option value="unlinked">بدون حساب دخول</option>
        </select>
        <span className="text-xs text-slate-500">{filtered.length} موظف</span>
      </div>

      <div className="flex-1 min-h-0 grid sm:grid-cols-2 xl:grid-cols-3 gap-2 content-start overflow-y-auto lg:overflow-hidden">
        {pageItems.length === 0 && (
          <div className="sm:col-span-2 xl:col-span-3 flex items-center justify-center rounded-2xl border bg-white dark:bg-slate-900 text-sm text-slate-500 py-10">
            لا يوجد موظفون مطابقون.
          </div>
        )}
        {pageItems.map((e) => {
          const terminated = e.employment_status === 'TERMINATED';
          const r = summaryBy.get(e.id);
          const initials = e.full_name.trim().split(/\s+/).slice(0, 2).map((w) => w.charAt(0)).join('');
          return (
            <div key={e.id} onClick={() => setDetail(e)} className="cursor-pointer rounded-2xl border bg-white dark:bg-slate-900 p-3 shadow-sm hover:shadow-md hover:border-amber-300 transition">
              <div className="flex items-start gap-2.5">
                <span className="w-11 h-11 rounded-2xl bg-gradient-to-br from-[#0d2a45] to-[#1d5b8a] text-amber-300 font-black flex items-center justify-center text-base shrink-0">{initials}</span>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-extrabold truncate">{e.full_name}</div>
                  <div className="text-[11px] text-slate-500 truncate">{e.department} — {e.job_title}{e.shift_name ? ` • ${shiftLabel(e.shift_name, true)}` : ''}</div>
                  <div className="text-[10px] text-slate-400 font-mono">{e.employee_code}{e.device_person_id ? ` • جهاز ${e.device_person_id}` : ''}</div>
                </div>
                {r && !terminated ? (
                  <Chip cls={r.missingCheckout ? 'bg-violet-100 text-violet-800 border-violet-200' : ATT_STATUS_CLS[r.todayStatus] || 'bg-slate-100 text-slate-600 border-slate-200'}>
                    {r.missingCheckout ? 'نسي الخروج' : r.insideNow ? 'داخل الآن' : attStatusLabel(r.todayStatus, true)}
                  </Chip>
                ) : (
                  <Chip cls={terminated ? 'bg-slate-100 text-slate-500 border-slate-200' : 'bg-emerald-100 text-emerald-800 border-emerald-200'}>{empStatusLabel(e.employment_status, true)}</Chip>
                )}
              </div>
              <div className="grid grid-cols-3 gap-1.5 mt-2.5 text-center">
                <div className="rounded-lg bg-slate-50 dark:bg-slate-800 py-1.5">
                  <div className="text-[10px] text-slate-500">حضور فعلي / مدفوع</div>
                  <div className="text-xs font-black">{r ? `${r.workedDays ?? r.presentDays} / ${r.presentDays} يوم` : '—'}</div>
                </div>
                <div className="rounded-lg bg-slate-50 dark:bg-slate-800 py-1.5">
                  <div className="text-[10px] text-slate-500">رصيد الإجازة</div>
                  <div className="text-xs font-black">{r ? (r.leavePolicy === 'MONTHLY_DAYS' ? `${r.leaveRemaining} يوم` : r.leavePolicy === 'WEEKLY' ? 'أسبوعية' : 'بدون') : '—'}</div>
                </div>
                <div className="rounded-lg bg-slate-50 dark:bg-slate-800 py-1.5">
                  <div className="text-[10px] text-slate-500">متاح سلفة</div>
                  <div className="text-xs font-black truncate">{r?.advanceCapRemaining == null ? 'مخفي' : fmtMoney(r.advanceCapRemaining, cur)}</div>
                </div>
              </div>
              <div className="flex items-center gap-1 mt-2.5" onClick={(ev) => ev.stopPropagation()}>
                <button onClick={() => setDetail(e)} className={btnGhost + ' flex items-center gap-1'}><Eye className="w-3.5 h-3.5" />الملف</button>
                {canManage && <button onClick={() => { ensureUsers(); setEditing(e); setFormOpen(true); }} className={btnNavy}>تعديل</button>}
                {canManage && (terminated
                  ? <button onClick={() => reactivate(e)} className={btnGhost + ' flex items-center gap-1'}><RotateCcw className="w-3.5 h-3.5" />إعادة تفعيل</button>
                  : <button onClick={() => terminate(e)} className={btnDanger + ' flex items-center gap-1'}><Ban className="w-3.5 h-3.5" />إنهاء</button>)}
                <span className="ms-auto text-[11px] font-bold text-slate-500">{salaryHidden(e.base_salary) ? 'الراتب مخفي' : fmtMoney(e.base_salary, cur)}</span>
              </div>
            </div>
          );
        })}
      </div>
      <div className="shrink-0">
        <Pagination page={page} totalPages={totalPages} onPage={setPage} total={filtered.length} perPage={perPage} lang={lang} />
      </div>

      {formOpen && (
        <EmployeeFormModal
          lang={lang} currency={cur} editing={editing} users={users} saving={saving}
          linkedUserIds={new Set(employees.filter((x) => x.user_id && x.id !== editing?.id).map((x) => x.user_id!))}
          onClose={() => setFormOpen(false)}
          onSave={async (body) => {
            setSaving(true);
            try {
              if (editing) {
                await apiFetch(`/api/hr/employees/${editing.id}`, { method: 'PUT', body: JSON.stringify(body) });
                setMsg(ar ? 'تم حفظ بيانات الموظف.' : 'Employee saved.');
              } else {
                await apiFetch('/api/hr/employees', { method: 'POST', idempotent: true, body: JSON.stringify(body) });
                setMsg(ar ? 'تم إنشاء الموظف.' : 'Employee created.');
              }
              setFormOpen(false);
              load();
            } catch (err) {
              setMsg(errMessage(err));
              throw err;
            } finally {
              setSaving(false);
            }
          }}
        />
      )}
      {detail && (
        <EmployeeDetailModal lang={lang} currency={cur} employee={detail} user={user} employees={employees} summaryRow={summaryBy.get(detail.id)} canManage={canManage} onClose={() => setDetail(null)} onChanged={load} />
      )}
    </div>
  );
};


// ===== AI assistant strip: suggested questions, read-only answers =====
function AiEmployeesPanel({ summary, employees, currency }: { summary: ManagerSummary | null; employees: Employee[]; currency: string }) {
  const [q, setQ] = useState('');
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const nameOf = (id: number) => employees.find((e) => e.id === id)?.full_name || '';
  const ask = async (question: string) => {
    const text = question.trim();
    if (!text || busy) return;
    setBusy(true); setAnswer('');
    try {
      // Advance-cap question answered from the live summary rows
      // (manager money fields are null for non-managers, so nothing
      // salary-derived can leak through this strip).
      if (/سلف/.test(text) && summary) {
        const near = summary.rows
          .filter((r) => r.advanceCapRemaining != null && r.advanceEarned != null && r.advanceEarned > 0)
          .map((r) => ({ name: nameOf(r.employeeId), remaining: r.advanceCapRemaining!, taken: r.advancesThisMonth || 0, earned: r.advanceEarned! }))
          .filter((r) => r.taken > 0)
          .sort((a, b) => a.remaining - b.remaining)
          .slice(0, 5);
        setAnswer(near.length
          ? 'الأقرب لحد سلفته هذا الشهر: ' + near.map((r) => `${r.name} (سحب ${fmtMoney(r.taken, currency)} من مستحق ${fmtMoney(r.earned, currency)}، متبقي له ${fmtMoney(r.remaining, currency)})`).join('، ') + '.'
          : 'لا يوجد موظف سحب سلفة هذا الشهر لسه، فمفيش حد قرب يخلص حد سلفته.');
        return;
      }
      const { askAssistant } = await import('../lib/assistant');
      const r = await askAssistant(text, null, 'hr-employees');
      setAnswer((r as { answer?: string }).answer || 'مش قادر أجاوب على دي من بيانات الموظفين الحالية.');
    } catch {
      setAnswer('حصلت مشكلة وأنا بجيب الإجابة، جرّب تاني.');
    } finally { setBusy(false); }
  };
  const chips = ['مين غايب النهاردة؟', 'مين قرب يخلص حد سلفته؟', 'مين متأخر كتير الشهر ده؟'];
  return (
    <div className="shrink-0 rounded-2xl border border-amber-200 bg-gradient-to-l from-amber-50 to-white dark:from-amber-900/20 dark:to-slate-900 p-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex items-center gap-1.5 text-xs font-black text-[#0d2a45] dark:text-amber-300"><Sparkles className="w-4 h-4 text-amber-500" />اسأل أسترو عن فريقك</span>
        {chips.map((c) => (
          <button key={c} onClick={() => ask(c)} disabled={busy} className="px-2.5 py-1 rounded-full bg-white dark:bg-slate-800 border border-amber-200 text-[11px] font-bold hover:border-amber-400 disabled:opacity-50">{c}</button>
        ))}
        <div className="flex items-center gap-1 flex-1 min-w-[200px]">
          <input value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') ask(q); }} placeholder="أو اكتب سؤالك عن الموظفين…" className="flex-1 px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs" />
          <button onClick={() => ask(q)} disabled={busy || !q.trim()} className={btnNavy + ' flex items-center gap-1 disabled:opacity-50'}><Send className="w-3.5 h-3.5" />{busy ? '…' : 'اسأل'}</button>
        </div>
      </div>
      {answer && <div className="mt-2 text-xs leading-6 bg-white/70 dark:bg-slate-800/70 rounded-xl px-3 py-2">{answer}</div>}
    </div>
  );
}

// ===== Create / edit employee popup =====
function EmployeeFormModal({ lang, currency, editing, users, saving, linkedUserIds, onClose, onSave }: {
  lang: Lang; currency: string; editing: Employee | null;
  users: Array<{ id: number; username: string; full_name: string; employee_id?: number | null }>;
  saving: boolean; linkedUserIds: Set<number>; onClose: () => void;
  onSave: (body: Record<string, unknown>) => Promise<void>;
}) {
  const ar = lang === 'ar';
  const [fullName, setFullName] = useState(editing?.full_name || '');
  const [code, setCode] = useState(editing?.employee_code || '');
  const [department, setDepartment] = useState(editing?.department || DEPARTMENTS[0]);
  const [jobTitle, setJobTitle] = useState(editing?.job_title || '');
  const [phone, setPhone] = useState(editing?.phone || '');
  const [nationalId, setNationalId] = useState(editing?.national_id || '');
  const [devicePersonId, setDevicePersonId] = useState(editing?.device_person_id || '');
  const [hireDate, setHireDate] = useState(editing?.hire_date ? String(editing.hire_date).slice(0, 10) : cairoToday());
  const [baseSalary, setBaseSalary] = useState(editing?.base_salary != null ? String(editing.base_salary) : '');
  const [shiftName, setShiftName] = useState(editing?.shift_name || 'MORNING');
  const [leavePolicy, setLeavePolicy] = useState(editing?.leave_policy || 'WEEKLY');
  const [weeklyRestDays, setWeeklyRestDays] = useState(String(editing?.leave_weekly_rest_days ?? 1));
  const [restWeekday, setRestWeekday] = useState(String(editing?.leave_rest_weekday ?? 5));
  const [restRotating, setRestRotating] = useState(!!editing?.leave_rest_rotating);
  const [monthlyLeaveDays, setMonthlyLeaveDays] = useState(String(editing?.leave_monthly_days ?? 4));
  const [userId, setUserId] = useState<string>(editing?.user_id ? String(editing.user_id) : '');
  const [effectiveFrom, setEffectiveFrom] = useState(editing?.salary_effective_from ? String(editing.salary_effective_from).slice(0, 10) : cairoToday());
  const [defaultContainerId, setDefaultContainerId] = useState<number | null>(editing?.default_container_id ?? null);
  const [allowances, setAllowances] = useState<Allowance[]>(editing ? parseAllowances(editing) : []);
  // GET /api/admin/users returns NO employee_id — the "already linked"
  // set comes from the employees list itself (passed in as a prop).
  const [err, setErr] = useState('');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    if (!fullName.trim()) { setErr(ar ? 'اسم الموظف مطلوب.' : 'Full name is required.'); return; }
    if (!code.trim()) { setErr(ar ? 'كود الموظف مطلوب ويجب أن يكون فريداً.' : 'Employee code is required and must be unique.'); return; }
    try {
      await onSave({
        employeeCode: code.trim(), fullName: fullName.trim(), department, jobTitle: jobTitle.trim(),
        phone: phone.trim(), nationalId: nationalId.trim(), devicePersonId: devicePersonId.trim(), hireDate,
        baseSalary: baseSalary === '' ? 0 : Number(baseSalary), shiftName,
        leavePolicy, leaveWeeklyRestDays: Number(weeklyRestDays) || 0,
        leaveRestWeekday: Number(restWeekday), leaveRestRotating: restRotating,
        leaveMonthlyDays: Number(monthlyLeaveDays) || 0,
        userId: userId ? Number(userId) : null,
        salaryEffectiveFrom: effectiveFrom,
        allowances: allowances.filter((a) => a.label_ar.trim() && Number(a.amount) > 0),
        defaultContainerId
      });
    } catch (e2) {
      setErr(errMessage(e2));
    }
  };
  const totalAllowances = allowances.reduce((s, a) => s + (Number(a.amount) || 0), 0);
  return (
    <ModalShell title={editing ? (ar ? `تعديل موظف — ${editing.full_name}` : `Edit employee — ${editing.full_name}`) : (ar ? 'موظف جديد' : 'New Employee')} onClose={onClose} wide>
      <form onSubmit={submit} className="space-y-3">
        {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
        <div className="grid grid-cols-2 gap-3">
          {field(ar ? 'الاسم الكامل' : 'Full name', <input className={inputCls} value={fullName} onChange={(e) => setFullName(e.target.value)} required />)}
          {field(ar ? 'كود الموظف (فريد)' : 'Employee code (unique)', <input className={inputCls} value={code} onChange={(e) => setCode(e.target.value)} required disabled={!!editing} dir="ltr" />)}
          {field(ar ? 'القسم' : 'Department', (
            <select className={inputCls} value={department} onChange={(e) => setDepartment(e.target.value)}>
              {DEPARTMENTS.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          ))}
          {field(ar ? 'المسمى الوظيفي' : 'Job title', <input className={inputCls} value={jobTitle} onChange={(e) => setJobTitle(e.target.value)} />)}
          {field(ar ? 'الهاتف' : 'Phone', <input className={inputCls} value={phone} onChange={(e) => setPhone(e.target.value)} dir="ltr" />)}
          {field(ar ? 'الرقم القومي' : 'National ID', <input className={inputCls} value={nationalId} onChange={(e) => setNationalId(e.target.value)} dir="ltr" />)}
          {field(ar ? 'رقم الشخص على جهاز البصمة (اختياري)' : 'Person number on fingerprint device (optional)', <input className={inputCls} value={devicePersonId} onChange={(e) => setDevicePersonId(e.target.value)} dir="ltr" placeholder={ar ? 'مثال: 1' : 'e.g. 1'} />)}
          {field(ar ? 'تاريخ التعيين' : 'Hire date', <input type="date" className={inputCls} value={hireDate} onChange={(e) => setHireDate(e.target.value)} />)}
          {field(ar ? 'الوردية' : 'Shift', (
            <select className={inputCls} value={shiftName} onChange={(e) => setShiftName(e.target.value)}>
              <option value="MORNING">{ar ? 'صباحي' : 'Morning'}</option>
              <option value="DAY">{ar ? 'نهاري' : 'Day'}</option>
              <option value="EVENING">{ar ? 'مسائي' : 'Evening'}</option>
              <option value="NIGHT">{ar ? 'ليلي' : 'Night'}</option>
              <option value="SAHAR">{ar ? 'سهر' : 'Sahar (00-08)'}</option>
              <option value="SPLIT">{ar ? 'بيني (مقسوم فترتين)' : 'Split'}</option>
              <option value="FLEXIBLE">{ar ? 'غير محدد (ساعات فقط)' : 'Flexible'}</option>
            </select>
          ))}
          {field(ar ? 'نظام الإجازة' : 'Leave system', (
            <select className={inputCls} value={leavePolicy} onChange={(e) => setLeavePolicy(e.target.value)}>
              <option value="WEEKLY">{ar ? 'إجازة أسبوعية' : 'Weekly rest'}</option>
              <option value="MONTHLY_DAYS">{ar ? 'عدد أيام في الشهر' : 'Days per month'}</option>
              <option value="NONE">{ar ? 'بدون إجازة' : 'No leave'}</option>
            </select>
          ))}
          {leavePolicy === 'WEEKLY' && field(ar ? 'أيام الراحة أسبوعيًا' : 'Rest days / week', (
            <input type="number" min={0} max={6} className={inputCls} value={weeklyRestDays} onChange={(e) => setWeeklyRestDays(e.target.value)} />
          ))}
          {leavePolicy === 'WEEKLY' && field(ar ? 'يوم الراحة' : 'Rest weekday', (
            <select className={inputCls} value={restWeekday} onChange={(e) => setRestWeekday(e.target.value)}>
              {(ar ? ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'] : ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']).map((d, i) => <option key={i} value={i}>{d}</option>)}
            </select>
          ))}
          {leavePolicy === 'WEEKLY' && field(ar ? 'راحة متناوبة (تتلف كل أسبوع)' : 'Rotating rest', (
            <input type="checkbox" checked={restRotating} onChange={(e) => setRestRotating(e.target.checked)} />
          ))}
          {leavePolicy === 'MONTHLY_DAYS' && field(ar ? 'أيام الإجازة في الشهر (لهذا الموظف)' : 'Leave days / month (this employee)', (
            <input type="number" min={0} max={31} className={inputCls} value={monthlyLeaveDays} onChange={(e) => setMonthlyLeaveDays(e.target.value)} placeholder={ar ? 'مثال: 4 أو 8' : 'e.g. 4 or 8'} />
          ))}
          {field(ar ? `الراتب الأساسي الشهري (${currency})` : `Monthly base salary (${currency})`, (
            <input type="number" min={0} step="0.01" className={inputCls} value={baseSalary} onChange={(e) => setBaseSalary(e.target.value)} />
          ))}
          {field(ar ? 'سريان الراتب من' : 'Salary effective from', <input type="date" className={inputCls} value={effectiveFrom} onChange={(e) => setEffectiveFrom(e.target.value)} />)}
        </div>
        <p className="text-[11px] text-slate-500">
          {ar ? 'تغيير الراتب يُسجَّل في سجل الرواتب بتاريخ السريان — مسير الشهر الحالي يستخدم الراتب الساري في أول الشهر، والشهر التالي يستخدم الجديد.' : 'Salary changes are recorded in salary history with the effective date — the current month run uses the salary effective on the 1st, next month uses the new one.'}
        </p>
        {/* Allowances editor */}
        <div>
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold">{ar ? 'البدلات الشهرية' : 'Monthly allowances'}</span>
            <button type="button" onClick={() => setAllowances((a) => [...a, { key: `allow_${Date.now()}`, label_ar: '', amount: 0 }])} className={btnGhost}>{ar ? '+ بدل' : '+ Allowance'}</button>
          </div>
          <div className="space-y-1.5 mt-1.5">
            {allowances.map((a, i) => (
              <div key={a.key + i} className="flex items-center gap-2">
                <input className={inputCls} placeholder={ar ? 'اسم البدل (مثال: بدل انتقال)' : 'Allowance name'} value={a.label_ar} onChange={(e) => setAllowances((arr) => arr.map((x, j) => (j === i ? { ...x, label_ar: e.target.value } : x)))} />
                <input type="number" min={0} step="0.01" className={inputCls + ' !w-32'} placeholder="0" value={a.amount || ''} onChange={(e) => setAllowances((arr) => arr.map((x, j) => (j === i ? { ...x, amount: Number(e.target.value) } : x)))} />
                <span className="text-[11px] text-slate-500 shrink-0">{currency}</span>
                <button type="button" onClick={() => setAllowances((arr) => arr.filter((_, j) => j !== i))} className="p-1.5 rounded-lg hover:bg-rose-50 text-rose-600"><X className="w-4 h-4" /></button>
              </div>
            ))}
            {allowances.length === 0 && <div className="text-[11px] text-slate-500">{ar ? 'لا توجد بدلات — تُضاف البدلات هنا وتظهر مفصلة في مسير الراتب وكشف الراتب.' : 'No allowances — add them here; they appear itemised on the payroll run and payslip.'}</div>}
            {allowances.length > 0 && <div className="text-[11px] font-bold">{ar ? 'إجمالي البدلات:' : 'Total allowances:'} {fmtMoney(totalAllowances, currency)}</div>}
          </div>
        </div>
        {field(ar ? 'ربط بحساب دخول (اختياري — موظف واحد لكل حساب)' : 'Link to a login account (optional — one employee per account)', (
          <select className={inputCls} value={userId} onChange={(e) => setUserId(e.target.value)}>
            <option value="">{ar ? 'بدون حساب دخول' : 'No login account'}</option>
            {users.filter((u) => !linkedUserIds.has(u.id) || String(u.id) === userId).map((u) => (
              <option key={u.id} value={u.id}>{u.full_name} ({u.username})</option>
            ))}
          </select>
        ))}
        <ContainerSelect lang={lang} currency={currency} value={defaultContainerId} onChange={setDefaultContainerId} optional label={ar ? 'الحاوية الافتراضية لصرف الراتب' : 'Default container for salary payment'} />
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
          <button type="submit" disabled={saving} className={btnGold}>{saving ? '…' : ar ? 'حفظ الموظف' : 'Save employee'}</button>
        </div>
      </form>
    </ModalShell>
  );
}

// ===== Employee detail popup: attendance / advances / payroll / points / buffet =====
function EmployeeDetailModal({ lang, currency, employee, user, employees, summaryRow, canManage, onClose, onChanged }: {
  lang: Lang; currency: string; employee: Employee; user: UserSession; employees: Employee[];
  summaryRow?: ManagerSummaryRow; canManage: boolean; onClose: () => void; onChanged: () => void;
}) {
  const ar = lang === 'ar';
  const [tab, setTab] = useState<'info' | 'att' | 'adv' | 'pay' | 'leave'>('info');
  const [action, setAction] = useState<'advance' | 'leave' | 'correct' | 'extra' | null>(null);
  const [leaves, setLeaves] = useState<Array<Record<string, unknown>>>([]);
  const [detail, setDetail] = useState<EmployeeDetail | null>(null);
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [monthDays, setMonthDays] = useState<MonthDay[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');

  useEffect(() => {
    let alive = true;
    setLoading(true);
    // Real shape: { employee: detail } where detail IS the employee row
    // plus { user, buffetBalance: { total, paid, remaining }, pointsTotal,
    // openAdvances, advances, salaryHistory }. No attendance/payroll
    // arrays — attendance comes from the month endpoint below.
    apiFetch<{ leaves: Array<Record<string, unknown>> }>(`/api/hr/leaves?employeeId=${employee.id}`).then((r) => { if (alive) setLeaves(r.leaves || []); }).catch(() => {});
    apiFetch<{ employee: EmployeeDetail }>(`/api/hr/employees/${employee.id}`)
      .then((d) => { if (alive) { setDetail(d.employee); loadMonth(month); } })
      .catch((e) => { if (alive) setErr(errMessage(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [employee.id]);

  const loadMonth = async (m: string) => {
    try {
      const r = await apiFetch<{
        attendance?: { days?: Array<Record<string, unknown>> };
        days?: Array<Record<string, unknown>>;
        events?: Array<{ event_date?: string; is_correction?: number }>;
      }>(`/api/hr/attendance/month?employeeId=${employee.id}&month=${m}`);
      const rawDays = r.attendance?.days || r.days || [];
      const correctedDates = new Set(
        (r.events || []).filter((e) => e.is_correction).map((e) => String(e.event_date || '').slice(0, 10))
      );
      setMonthDays(rawDays.map((d) => {
        const md = normalizeMonthDay(d);
        if (correctedDates.has(md.date)) md.is_correction = true;
        return md;
      }));
    } catch {
      // keep the previous month's days on failure
    }
  };
  useEffect(() => { if (detail) loadMonth(month); }, [month]); // eslint-disable-line react-hooks/exhaustive-deps

  const tabs: Array<{ key: typeof tab; label: string }> = [
    { key: 'info', label: 'بيانات' },
    { key: 'att', label: 'حضور الشهر' },
    { key: 'adv', label: 'سلف' },
    { key: 'pay', label: 'مرتب' },
    { key: 'leave', label: 'إجازات' }
  ];
  const allowances = parseAllowances(employee);
  return (
    <ModalShell title={`${employee.full_name} — ${employee.employee_code}`} onClose={onClose} wide>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-bold">{employee.department} — {employee.job_title}</span>
        <Chip cls={employee.employment_status === 'TERMINATED' ? 'bg-slate-100 text-slate-500 border-slate-200' : 'bg-emerald-100 text-emerald-800 border-emerald-200'}>
          {empStatusLabel(employee.employment_status, ar)}
        </Chip>
        {employee.user_id || detail?.user
          ? <span className="px-2 py-0.5 rounded-full bg-sky-100 text-sky-800 text-[10px] font-bold flex items-center gap-1"><Link2 className="w-3 h-3" />{ar ? 'مرتبط بحساب' : 'Linked'}: {detail?.user?.username || employee.username || employee.user_name || ''}</span>
          : <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10px] font-bold">{ar ? 'بدون حساب دخول' : 'No login account'}</span>}
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center text-xs">
        <div className="rounded-lg border p-2">
          <div className="text-slate-500">{ar ? 'الراتب الأساسي' : 'Base salary'}</div>
          <div className="font-black">{salaryHidden(employee.base_salary) ? (ar ? 'مخفي' : 'Hidden') : fmtMoney(employee.base_salary, currency)}</div>
        </div>
        <div className="rounded-lg border p-2">
          <div className="text-slate-500">{ar ? 'البدلات' : 'Allowances'}</div>
          <div className="font-black">{fmtMoney(allowances.reduce((s, a) => s + (Number(a.amount) || 0), 0), currency)}</div>
        </div>
        <div className="rounded-lg border p-2">
          <div className="text-slate-500">{ar ? 'رصيد البوفيه' : 'Buffet balance'}</div>
          <div className="font-black">{detail?.buffetBalance ? fmtMoney(detail.buffetBalance.remaining, currency) : '—'}</div>
        </div>
        <div className="rounded-lg border p-2">
          <div className="text-slate-500">{ar ? 'نقاط النظافة' : 'Points'}</div>
          <div className="font-black">{detail?.pointsTotal ?? (employee.points_total ?? '—')}</div>
        </div>
      </div>
      <div className="flex gap-1.5 flex-wrap">
        {tabs.map((t) => (
          <button key={t.key} onClick={() => setTab(t.key)} className={`px-3 py-1.5 rounded-lg text-xs font-bold ${tab === t.key ? 'bg-[#0d2a45] text-white' : 'bg-white dark:bg-slate-800 border'}`}>{t.label}</button>
        ))}
      </div>
      {(canManage || canCorrectAttendance(user) || canAdvancesRequest(user.permissions)) && (
        <div className="flex flex-wrap gap-1.5">
          {canAdvancesRequest(user.permissions) && <button onClick={() => setAction('advance')} className={btnGold}>سلفة جديدة</button>}
          {canManage && <button onClick={() => setAction('leave')} className={btnGhost}>تسجيل إجازة</button>}
          {canCorrectAttendance(user) && <button onClick={() => setAction('correct')} className={btnGhost}>تصحيح حضور</button>}
          {canManage && <button onClick={() => setAction('extra')} className={btnGhost}>وردية إضافية</button>}
        </div>
      )}
      {action && (
        <QuickActionModal kind={action} employee={employee} employees={employees} currency={currency}
          summaryRow={summaryRow} onClose={() => setAction(null)}
          onDone={() => { setAction(null); onChanged(); }} />
      )}
      {loading && <div className="text-xs text-slate-500">{ar ? 'جاري التحميل…' : 'Loading…'}</div>}
      {err && <div className="text-xs text-rose-600">{err}</div>}
      {!loading && !err && (
        <>
          {tab === 'info' && (
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
              {[
                ['القسم', employee.department], ['المسمى', employee.job_title],
                ['الوردية', employee.shift_name ? shiftLabel(employee.shift_name, true) : '—'],
                ['رقم جهاز البصمة', employee.device_person_id || 'غير مربوط'],
                ['الهاتف', employee.phone || '—'],
                ['تاريخ التعيين', employee.hire_date ? String(employee.hire_date).slice(0, 10) : '—'],
                ['حضور فعلي / أيام مدفوعة (شاملة الراحة والإجازة المدفوعة)', summaryRow ? `${summaryRow.workedDays ?? summaryRow.presentDays} / ${summaryRow.presentDays} يوم` : '—'],
                ['غياب الشهر', summaryRow ? `${summaryRow.absentDays} يوم` : '—'],
                ['تأخير الشهر', summaryRow ? `${summaryRow.lateDaysCount} مرة (${summaryRow.lateMinutesMonth} دقيقة)` : '—'],
                ['رصيد الإجازة', summaryRow ? (summaryRow.leavePolicy === 'MONTHLY_DAYS' ? `متبقي ${summaryRow.leaveRemaining} من ${summaryRow.leaveAllowance}` : summaryRow.leavePolicy === 'WEEKLY' ? 'إجازة أسبوعية' : 'بدون إجازة') : '—'],
                ['متاح سلفة الآن', summaryRow?.advanceCapRemaining == null ? 'مخفي' : fmtMoney(summaryRow.advanceCapRemaining, currency)],
                ['سلف هذا الشهر', summaryRow?.advancesThisMonth == null ? 'مخفي' : fmtMoney(summaryRow.advancesThisMonth, currency)]
              ].map(([k, v]) => (
                <div key={k} className="rounded-xl border bg-slate-50 dark:bg-slate-800 p-2.5">
                  <div className="text-slate-500 text-[11px]">{k}</div>
                  <div className="font-extrabold mt-0.5">{v}</div>
                </div>
              ))}
            </div>
          )}
          {tab === 'leave' && (
            <div className="space-y-1.5 text-xs">
              <div className="rounded-xl border bg-sky-50 dark:bg-sky-900/20 p-2.5 font-bold">
                {summaryRow
                  ? summaryRow.leavePolicy === 'MONTHLY_DAYS'
                    ? `نظام الموظف: ${summaryRow.leaveAllowance} يوم إجازة في الشهر — مستخدم ${summaryRow.leaveUsed}، متبقي ${summaryRow.leaveRemaining}.`
                    : summaryRow.leavePolicy === 'WEEKLY'
                      ? `نظام الموظف: إجازة أسبوعية — أيام الراحة هذا الشهر ${summaryRow.restDays}، لا تُحسب غيابًا.`
                      : 'نظام الموظف: بدون إجازة — يوم بلا بصمة يُحسب غيابًا.'
                  : 'رصيد الإجازة غير متاح الآن.'}
              </div>
              {leaves.length === 0 && <div className="text-slate-500">لا توجد طلبات إجازة مسجلة.</div>}
              {leaves.map((l, i) => (
                <div key={i} className="p-2 rounded-lg border flex items-center justify-between gap-2">
                  <span>{String(l.start_date || '').slice(0, 10)} — {String(l.end_date || '').slice(0, 10)}</span>
                  <Chip cls="bg-slate-100 text-slate-600 border-slate-200">{String(l.status || '') === 'APPROVED' ? 'معتمدة' : String(l.status || '') === 'PENDING' ? 'بانتظار الاعتماد' : String(l.status || '') === 'REJECTED' ? 'مرفوضة' : 'حالة أخرى'}</Chip>
                </div>
              ))}
            </div>
          )}
          {tab === 'att' && (
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className={inputCls + ' !w-auto'} />
                <span className="text-[11px] text-slate-500">{ar ? 'أيام الحضور في الشهر — تطابق لوحة الحضور' : 'Attendance days this month — matches the attendance board'}</span>
              </div>
              <div className="grid grid-cols-4 sm:grid-cols-7 gap-1 text-[11px]">
                {monthDays.map((d) => (
                  <div key={d.date} className={`p-1.5 rounded-lg border text-center ${d.status === 'PRESENT' ? 'bg-emerald-50 border-emerald-200' : d.status === 'LATE' ? 'bg-amber-50 border-amber-200' : d.status === 'LEAVE' ? 'bg-sky-50 border-sky-200' : d.status === 'REST' ? 'bg-teal-50 border-teal-200' : 'bg-rose-50 border-rose-200'}`}>
                    <div className="font-bold">{d.date.slice(8)}</div>
                    <div className="truncate">{d.status === 'LATE' ? `${attStatusLabel(d.status, ar)} ${d.late_minutes || 0}${ar ? 'د' : 'm'}` : attStatusLabel(d.status, ar)}</div>
                    <div className="text-slate-500" dir="ltr">{d.in_at ? fmtTime(d.in_at) : '—'}{d.out_at ? `–${fmtTime(d.out_at)}` : ''}</div>
                  </div>
                ))}
                {monthDays.length === 0 && <div className="col-span-4 sm:col-span-7 text-slate-500">{ar ? 'لا توجد بيانات حضور لهذا الشهر بعد.' : 'No attendance data for this month yet.'}</div>}
              </div>
            </div>
          )}
          {tab === 'adv' && (
            <div className="space-y-1.5">
              {(detail?.advances || []).length === 0 && <div className="text-xs text-slate-500">{ar ? 'لا توجد سلف لهذا الموظف.' : 'No advances for this employee.'}</div>}
              {(detail?.advances || []).map((a) => (
                <div key={a.id} className="p-2 rounded-lg border text-xs flex items-center justify-between gap-2">
                  <div><span className="font-mono font-bold">{a.voucher_number}</span> — {fmtMoney(a.amount, currency)} • {ar ? `أقساط ${a.installments_paid}/${a.installments}` : `${a.installments_paid}/${a.installments} installments`}</div>
                  <div className="text-end"><div className="font-bold">{ar ? 'متبقٍ' : 'Remaining'}: {fmtMoney(a.remaining, currency)}</div><Chip cls="bg-slate-100 text-slate-600 border-slate-200">{advStatusLabel(a.status, ar)}</Chip></div>
                </div>
              ))}
            </div>
          )}
          {tab === 'pay' && (
            <div className="space-y-1.5">
              {/* The detail endpoint carries salary history, not run
              lines — run history lives on /hr/payroll. For a caller
              who cannot see salaries the server deletes salaryHistory. */}
              {(detail?.salaryHistory || []).length === 0 && !salaryHidden(employee.base_salary) && <div className="text-xs text-slate-500">{ar ? 'لا يوجد سجل رواتب لهذا الموظف بعد.' : 'No salary history for this employee yet.'}</div>}
              {salaryHidden(employee.base_salary) && <div className="text-xs text-slate-500">{ar ? 'سجل الرواتب مخفي عنك — التعديل بصلاحية إدارة الموظفين أو إعداد الرواتب.' : 'Salary history is hidden from you — editing needs employee-management or payroll-preparation permission.'}</div>}
              {(detail?.salaryHistory || []).map((h) => (
                <div key={h.id} className="p-2 rounded-lg border text-xs flex items-center justify-between gap-2">
                  <div><span className="font-bold">{ar ? 'سارٍ من' : 'Effective'} {String(h.effective_from || '').slice(0, 10)}</span></div>
                  <div className="font-black">{fmtMoney(h.base_salary, currency)}</div>
                </div>
              ))}
              <p className="text-[11px] text-slate-500">{ar ? 'سطور مسير الشهر (إجمالي/صافي/بوفيه/سلف) في صفحة مسير الرواتب.' : 'Monthly run lines (gross/net/buffet/advance) live on the payroll runs page.'}</p>
            </div>
          )}
        </>
      )}
    </ModalShell>
  );
};

// ===== Manager quick actions from the employee file =====
function QuickActionModal({ kind, employee, employees, currency, summaryRow, onClose, onDone }: {
  kind: 'advance' | 'leave' | 'correct' | 'extra';
  employee: Employee; employees: Employee[]; currency: string;
  summaryRow?: ManagerSummaryRow; onClose: () => void; onDone: () => void;
}) {
  const today = cairoToday();
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [startDate, setStartDate] = useState(today);
  const [endDate, setEndDate] = useState(today);
  const [leaveType, setLeaveType] = useState('ANNUAL');
  const [eventType, setEventType] = useState('IN');
  const [eventTime, setEventTime] = useState('08:00');
  const [coveredFor, setCoveredFor] = useState('');
  const [shiftCode, setShiftCode] = useState('EVENING');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const titles = { advance: 'سلفة جديدة', leave: 'تسجيل إجازة', correct: 'تصحيح حضور', extra: 'وردية إضافية' } as const;
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setErr(''); setBusy(true);
    try {
      if (kind === 'advance') {
        await apiFetch('/api/hr/advances', { method: 'POST', idempotent: true, body: JSON.stringify({ employeeId: employee.id, amount: Number(amount), installments: 1, reason }) });
      } else if (kind === 'leave') {
        await apiFetch('/api/hr/leaves', { method: 'POST', idempotent: true, body: JSON.stringify({ employeeId: employee.id, leaveType, startDate, endDate, reason }) });
      } else if (kind === 'correct') {
        await apiFetch('/api/hr/attendance/correct', { method: 'POST', idempotent: true, body: JSON.stringify({ employeeId: employee.id, eventDate: startDate, eventType, eventAt: `${startDate}T${eventTime}:00`, reason }) });
      } else {
        await apiFetch('/api/hr/extra-shifts', { method: 'POST', idempotent: true, body: JSON.stringify({ employeeId: employee.id, coveredForEmployeeId: coveredFor ? Number(coveredFor) : null, workDate: startDate, shiftCode, reason }) });
      }
      onDone();
    } catch (e2) { setErr(errMessage(e2)); } finally { setBusy(false); }
  };
  return (
    <ModalShell title={`${titles[kind]} — ${employee.full_name}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
        {kind === 'advance' && (
          <>
            {summaryRow?.advanceCapRemaining != null && (
              <div className="p-2.5 rounded-lg bg-amber-50 text-amber-800 text-xs font-bold">
                المتاح له الآن حسب أيام حضوره: {fmtMoney(summaryRow.advanceCapRemaining, currency)}
                {summaryRow.advancesThisMonth ? ` — سحب هذا الشهر ${fmtMoney(summaryRow.advancesThisMonth, currency)}` : ''}
              </div>
            )}
            {field(`المبلغ (${currency})`, <input type="number" min={1} step="0.01" required className={inputCls} value={amount} onChange={(e) => setAmount(e.target.value)} />)}
          </>
        )}
        {kind === 'leave' && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {field('نوع الإجازة', (
              <select className={inputCls} value={leaveType} onChange={(e) => setLeaveType(e.target.value)}>
                <option value="ANNUAL">سنوية</option><option value="SICK">مرضية</option>
                <option value="EMERGENCY">طارئة</option><option value="UNPAID">بدون أجر</option>
              </select>
            ))}
            {field('من', <input type="date" required className={inputCls} value={startDate} onChange={(e) => setStartDate(e.target.value)} />)}
            {field('إلى', <input type="date" required className={inputCls} value={endDate} onChange={(e) => setEndDate(e.target.value)} />)}
          </div>
        )}
        {kind === 'correct' && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {field('اليوم', <input type="date" required className={inputCls} value={startDate} onChange={(e) => setStartDate(e.target.value)} />)}
            {field('النوع', (
              <select className={inputCls} value={eventType} onChange={(e) => setEventType(e.target.value)}>
                <option value="IN">دخول</option><option value="OUT">خروج</option>
              </select>
            ))}
            {field('الوقت', <input type="time" required className={inputCls} value={eventTime} onChange={(e) => setEventTime(e.target.value)} />)}
          </div>
        )}
        {kind === 'extra' && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {field('اليوم', <input type="date" required className={inputCls} value={startDate} onChange={(e) => setStartDate(e.target.value)} />)}
            {field('الوردية المغطاة', (
              <select className={inputCls} value={shiftCode} onChange={(e) => setShiftCode(e.target.value)}>
                {['MORNING', 'DAY', 'EVENING', 'NIGHT', 'SAHAR', 'SPLIT'].map((sh) => <option key={sh} value={sh}>{shiftLabel(sh, true)}</option>)}
              </select>
            ))}
            {field('غطى بدل', (
              <select className={inputCls} value={coveredFor} onChange={(e) => setCoveredFor(e.target.value)}>
                <option value="">بدون تحديد</option>
                {employees.filter((x) => x.id !== employee.id && x.employment_status === 'ACTIVE').map((x) => <option key={x.id} value={x.id}>{x.full_name}</option>)}
              </select>
            ))}
          </div>
        )}
        {field('السبب', <input className={inputCls} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="اكتب السبب باختصار" />)}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btnGhost}>إلغاء</button>
          <button type="submit" disabled={busy} className={btnGold}>{busy ? '…' : 'حفظ'}</button>
        </div>
      </form>
    </ModalShell>
  );
}
