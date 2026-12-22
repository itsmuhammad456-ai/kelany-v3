import React, { useEffect, useMemo, useState } from 'react';
import { UserCog, Plus, Search, QrCode, Printer, Link2, Ban, RotateCcw, Eye, X } from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { fmtHrMoney as fmtMoney } from '../lib/hr';
import { usePagination, paginate, useViewportPerPage, Pagination } from '../components/Pagination';
import { PrintModal } from '../components/PrintModal';
import {
  canEmployeesManage, canHrView, parseAllowances, salaryHidden, moneyOrHidden, normalizeMonthDay,
  empStatusLabel, advStatusLabel, shiftLabel, attStatusLabel, fmtTime,
  type Employee, type Allowance, type MonthDay, type EmployeeDetail
} from '../lib/hr';
import {
  ModalShell, inputCls, btnNavy, btnGold, btnGhost, btnDanger, field,
  BlockedState, LoadError, errMessage, ContainerSelect, Chip
} from '../components/HrShared';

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
  const [qrCard, setQrCard] = useState<{ employee: Employee; token: string; qrImage?: string; expiresAt?: string } | null>(null);
  const [qrPrintOpen, setQrPrintOpen] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const [saving, setSaving] = useState(false);

  const load = async () => {
    setLoading(true);
    setError('');
    setBlocked(false);
    try {
      const res = await apiFetch<{ employees: Employee[] }>('/api/hr/employees');
      setEmployees(res.employees || []);
    } catch (e) {
      const err = e as { status?: number };
      if (err.status === 403) setBlocked(true);
      else setError(errMessage(e));
    } finally {
      setLoading(false);
    }
    // Users list for the link dropdown — may 403 for HR-only callers; that is fine.
    apiFetch<{ users: typeof users }>('/api/admin/users')
      .then((r) => setUsers(r.users || []))
      .catch(() => setUsers([]));
  };
  useEffect(() => { load(); }, [refreshSignal]);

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
    return list;
  }, [employees, search, dept, status]);
  const perPage = useViewportPerPage(8, 6, 5);
  const { page, setPage, totalPages } = usePagination(filtered.length, perPage, `${search}|${dept}|${status}`);
  const pageItems = paginate(filtered, page, perPage);
  const departments = useMemo(() => [...new Set(employees.map((e) => e.department).filter(Boolean))], [employees]);

  const issueQr = async (e: Employee) => {
    setMsg('');
    try {
      const r = await apiFetch<{ token: string; qrImage?: string; expiresAt?: string }>(`/api/hr/employees/${e.id}/qr-issue`, { method: 'POST', idempotent: true, body: '{}' });
      setQrCard({ employee: e, token: r.token, qrImage: r.qrImage, expiresAt: r.expiresAt });
    } catch (err) {
      setMsg(errMessage(err));
    }
  };
  // "نسخ رابط التسجيل" (migration 039 track): builds the public
  // /check-in?token=<the employee's CURRENT QR token> link from the
  // token already shown on this card (qrCard.token) and copies it, so
  // reception can send it to the employee (e.g. on WhatsApp). The
  // token itself is never logged anywhere.
  const copyCheckInLink = async () => {
    if (!qrCard) return;
    const url = `${window.location.origin}/check-in?token=${encodeURIComponent(qrCard.token)}`;
    try {
      await navigator.clipboard.writeText(url);
      setLinkCopied(true);
      setTimeout(() => setLinkCopied(false), 3000);
    } catch {
      // Clipboard API unavailable (non-secure context): fall back to a
      // selectable prompt so the link can still be copied by hand.
      window.prompt(ar ? 'انسخ رابط التسجيل:' : 'Copy the check-in link:', url);
    }
  };
  const revokeQr = async (e: Employee) => {
    setMsg('');
    try {
      await apiFetch(`/api/hr/employees/${e.id}/qr-revoke`, { method: 'POST', idempotent: true, body: '{}' });
      setMsg(ar ? 'تم إلغاء رمز QR الحالي — أعد إصداره من بطاقة الموظف.' : 'Current QR revoked — re-issue from the employee card.');
    } catch (err) {
      setMsg(errMessage(err));
    }
  };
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
  if (loading) return <div className="p-4 text-xs text-slate-500">{ar ? 'جاري التحميل…' : 'Loading…'}</div>;
  if (blocked) return <BlockedState lang={lang} />;
  if (error) return <LoadError lang={lang} message={error} onRetry={load} />;

  return (
    <div className="h-full flex flex-col gap-2 text-slate-900 dark:text-slate-100">
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2">
          <UserCog className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{ar ? 'الموظفون' : 'Employees'}</h2>
          <span className="text-xs text-slate-500">{filtered.length} {ar ? 'موظف' : 'employees'}</span>
        </div>
        {canManage && (
          <button onClick={() => { setEditing(null); setFormOpen(true); }} className={btnGold + ' flex items-center gap-1'}>
            <Plus className="w-3.5 h-3.5" /> {ar ? 'موظف جديد' : 'New Employee'}
          </button>
        )}
      </div>
      {msg && <div className="shrink-0 px-3 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 text-xs font-semibold">{msg}</div>}
      {!canManage && (
        <div className="shrink-0 px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-xs font-semibold">
          {ar ? 'عرض فقط — الرواتب مخفية ولا يمكنك التعديل. التعديل بصلاحية إدارة الموظفين.' : 'Read-only — salaries are hidden and editing is disabled. Editing needs the employee-management permission.'}
        </div>
      )}

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <div className="relative flex-1 min-w-[180px] max-w-xs">
          <Search className="w-3.5 h-3.5 absolute top-2.5 start-2.5 text-slate-400" />
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={ar ? 'بحث بالاسم أو الكود أو الهاتف…' : 'Search name, code or phone…'} className="w-full ps-8 pe-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs" />
        </div>
        <select value={dept} onChange={(e) => setDept(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs">
          <option value="">{ar ? 'كل الأقسام' : 'All departments'}</option>
          {departments.map((d) => <option key={d} value={d}>{d}</option>)}
        </select>
        <select value={status} onChange={(e) => setStatus(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs">
          <option value="">{ar ? 'كل الحالات' : 'All statuses'}</option>
          <option value="active">{ar ? 'نشط' : 'Active'}</option>
          <option value="terminated">{ar ? 'منتهي' : 'Terminated'}</option>
          <option value="unlinked">{ar ? 'بدون حساب دخول' : 'No login account'}</option>
        </select>
      </div>

      {/* List */}
      <div className="flex-1 min-h-0 flex flex-col gap-1.5">
        {pageItems.length === 0 && (
          <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">
            {ar ? 'لا يوجد موظفون مطابقون — أضف موظفاً جديداً.' : 'No matching employees — add a new one.'}
          </div>
        )}
        {pageItems.map((e) => {
          const terminated = e.employment_status === 'TERMINATED';
          return (
            <div key={e.id} className="flex-1 min-h-0 flex items-center gap-2 px-3 rounded-xl border bg-white dark:bg-slate-900">
              <span className="w-9 h-9 rounded-full bg-[#0d2a45] text-amber-400 font-black flex items-center justify-center text-sm shrink-0">
                {e.full_name.trim().charAt(0)}
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-extrabold truncate">
                  {e.full_name}
                  <span className="ms-2 text-[11px] font-mono text-slate-500">{e.employee_code}</span>
                </div>
                <div className="text-[11px] text-slate-500 truncate">
                  {e.department} — {e.job_title}{e.shift_name ? ` • ${ar ? 'وردية' : 'Shift'} ${shiftLabel(e.shift_name, ar)}` : ''}
                  {e.user_id ? ` • ${ar ? 'مرتبط بحساب' : 'Linked'}: ${e.username || e.user_name || ''}` : ` • ${ar ? 'بدون حساب دخول' : 'No login account'}`}
                </div>
              </div>
              <div className="text-center shrink-0 hidden sm:block">
                <div className="font-black text-sm">
                  {salaryHidden(e.base_salary) ? <span className="text-slate-400 text-xs">{ar ? 'الراتب مخفي' : 'Salary hidden'}</span> : fmtMoney(e.base_salary, cur)}
                </div>
                <div className="text-[10px] text-slate-500">{ar ? 'راتب أساسي' : 'base salary'}</div>
              </div>
              {(e.open_advances_total ?? 0) > 0 && (
                <span className="shrink-0 px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10px] font-bold">
                  {ar ? `سلف مفتوحة: ${fmtMoney(e.open_advances_total, cur)}` : `Open advances: ${fmtMoney(e.open_advances_total, cur)}`}
                </span>
              )}
              <Chip cls={terminated ? 'bg-slate-100 text-slate-500 border-slate-200' : 'bg-emerald-100 text-emerald-800 border-emerald-200'}>
                {empStatusLabel(e.employment_status, ar)}
              </Chip>
              <div className="flex items-center gap-1 shrink-0">
                <button onClick={() => setDetail(e)} className={btnGhost + ' flex items-center gap-1'}><Eye className="w-3.5 h-3.5" />{ar ? 'البطاقة' : 'Card'}</button>
                {canManage && (
                  <>
                    <button onClick={() => { setEditing(e); setFormOpen(true); }} className={btnNavy}>{ar ? 'تعديل' : 'Edit'}</button>
                    <button onClick={() => issueQr(e)} className={btnGhost + ' flex items-center gap-1'} title={ar ? 'إصدار بطاقة QR للحضور' : 'Issue attendance QR card'}>
                      <QrCode className="w-3.5 h-3.5" /> QR
                    </button>
                    {terminated ? (
                      <button onClick={() => reactivate(e)} className={btnGhost + ' flex items-center gap-1'}><RotateCcw className="w-3.5 h-3.5" />{ar ? 'إعادة تفعيل' : 'Reactivate'}</button>
                    ) : (
                      <button onClick={() => terminate(e)} className={btnDanger + ' flex items-center gap-1'}><Ban className="w-3.5 h-3.5" />{ar ? 'إنهاء' : 'Terminate'}</button>
                    )}
                  </>
                )}
              </div>
            </div>
          );
        })}
        {pageItems.length > 0 && pageItems.length < perPage && <div className="flex-1" />}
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
        <EmployeeDetailModal lang={lang} currency={cur} employee={detail} canManage={canManage} onClose={() => setDetail(null)} onIssueQr={issueQr} onRevokeQr={revokeQr} />
      )}
      {qrCard && (
        <ModalShell title={ar ? 'بطاقة حضور QR' : 'Attendance QR Card'} onClose={() => setQrCard(null)}>
          <div className="text-center space-y-2">
            <div className="font-extrabold text-base">{qrCard.employee.full_name}</div>
            <div className="text-xs text-slate-500">{qrCard.employee.employee_code} • {qrCard.employee.department} — {qrCard.employee.job_title}</div>
            {qrCard.qrImage ? (
              <img src={qrCard.qrImage} alt="QR" className="w-56 h-56 mx-auto border rounded-xl bg-white p-2" />
            ) : (
              <div className="mx-auto max-w-sm p-3 rounded-xl border bg-slate-50 dark:bg-slate-800 font-mono text-[11px] break-all text-start" dir="ltr">
                {qrCard.token}
              </div>
            )}
            <p className="text-[11px] text-slate-500">
              {ar ? 'امسح الرمز عند الاستقبال لتسجيل الحضور/الانصراف. الرمز موقع ومحدود الصلاحية — فقدان البطاقة يعني إعادة إصدارها فوراً من بطاقة الموظف.' : 'Scan at reception to clock in/out. The code is signed and time-limited — if the card is lost, re-issue it immediately from the employee card.'}
              {qrCard.expiresAt ? ` ${ar ? 'صالح حتى' : 'Valid until'} ${qrCard.expiresAt.slice(0, 10)}.` : ''}
            </p>
            <div className="flex flex-wrap justify-center gap-2 pt-1">
              <button onClick={copyCheckInLink} className={btnGold + ' flex items-center gap-1'}><Link2 className="w-3.5 h-3.5" />{linkCopied ? (ar ? 'تم النسخ ✓' : 'Copied ✓') : (ar ? 'نسخ رابط التسجيل' : 'Copy check-in link')}</button>
              <button onClick={() => setQrPrintOpen(true)} className={btnNavy + ' flex items-center gap-1'}><Printer className="w-3.5 h-3.5" />{ar ? 'طباعة البطاقة' : 'Print card'}</button>
              <button onClick={() => { revokeQr(qrCard.employee); setQrCard(null); }} className={btnDanger}>{ar ? 'إلغاء الرمز الحالي' : 'Revoke current code'}</button>
            </div>
          </div>
        </ModalShell>
      )}
      {qrCard && (
        <PrintModal open={qrPrintOpen} onClose={() => setQrPrintOpen(false)} title={ar ? 'بطاقة حضور الموظف' : 'Employee Attendance Card'} lang={lang} property={property}>
          <div className="text-center space-y-3">
            <div className="font-extrabold text-lg">{qrCard.employee.full_name}</div>
            <div className="text-sm text-slate-600">{qrCard.employee.employee_code} • {qrCard.employee.department} — {qrCard.employee.job_title}</div>
            {qrCard.qrImage ? (
              <img src={qrCard.qrImage} alt="QR" className="w-64 h-64 mx-auto border rounded-xl bg-white p-2" />
            ) : (
              <div className="mx-auto max-w-md p-4 rounded-xl border font-mono text-xs break-all text-start" dir="ltr">{qrCard.token}</div>
            )}
            <div className="text-xs text-slate-500">{ar ? 'بطاقة حضور — تُمسح عند الاستقبال' : 'Attendance card — scan at reception'}</div>
          </div>
        </PrintModal>
      )}
    </div>
  );
};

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
  const [hireDate, setHireDate] = useState(editing?.hire_date ? String(editing.hire_date).slice(0, 10) : new Date().toISOString().slice(0, 10));
  const [baseSalary, setBaseSalary] = useState(editing?.base_salary != null ? String(editing.base_salary) : '');
  const [shiftName, setShiftName] = useState(editing?.shift_name || 'MORNING');
  const [leavePolicy, setLeavePolicy] = useState(editing?.leave_policy || 'WEEKLY');
  const [weeklyRestDays, setWeeklyRestDays] = useState(String(editing?.leave_weekly_rest_days ?? 1));
  const [restWeekday, setRestWeekday] = useState(String(editing?.leave_rest_weekday ?? 5));
  const [restRotating, setRestRotating] = useState(!!editing?.leave_rest_rotating);
  const [monthlyLeaveDays, setMonthlyLeaveDays] = useState(String(editing?.leave_monthly_days ?? 4));
  const [userId, setUserId] = useState<string>(editing?.user_id ? String(editing.user_id) : '');
  const [effectiveFrom, setEffectiveFrom] = useState(editing?.salary_effective_from ? String(editing.salary_effective_from).slice(0, 10) : new Date().toISOString().slice(0, 10));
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
function EmployeeDetailModal({ lang, currency, employee, canManage, onClose, onIssueQr, onRevokeQr }: {
  lang: Lang; currency: string; employee: Employee; canManage: boolean;
  onClose: () => void; onIssueQr: (e: Employee) => void; onRevokeQr: (e: Employee) => void;
}) {
  const ar = lang === 'ar';
  const [tab, setTab] = useState<'att' | 'adv' | 'pay' | 'points' | 'buffet'>('att');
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
    { key: 'att', label: ar ? 'الحضور' : 'Attendance' },
    { key: 'adv', label: ar ? 'السلف' : 'Advances' },
    { key: 'pay', label: ar ? 'الراتب' : 'Payroll' },
    { key: 'points', label: ar ? 'النقاط' : 'Points' },
    { key: 'buffet', label: ar ? 'البوفيه' : 'Buffet' }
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
        {canManage && (
          <button onClick={() => onIssueQr(employee)} className={btnGhost + ' flex items-center gap-1 ms-auto'}><QrCode className="w-3.5 h-3.5" />{ar ? 'إصدار QR' : 'Issue QR'}</button>
        )}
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
      {loading && <div className="text-xs text-slate-500">{ar ? 'جاري التحميل…' : 'Loading…'}</div>}
      {err && <div className="text-xs text-rose-600">{err}</div>}
      {!loading && !err && (
        <>
          {tab === 'att' && (
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className={inputCls + ' !w-auto'} />
                <span className="text-[11px] text-slate-500">{ar ? 'أيام الحضور في الشهر — تطابق لوحة الحضور' : 'Attendance days this month — matches the attendance board'}</span>
              </div>
              <div className="grid grid-cols-7 gap-1 text-[11px]">
                {monthDays.map((d) => (
                  <div key={d.date} className={`p-1.5 rounded-lg border text-center ${d.status === 'PRESENT' ? 'bg-emerald-50 border-emerald-200' : d.status === 'LATE' ? 'bg-amber-50 border-amber-200' : d.status === 'LEAVE' ? 'bg-sky-50 border-sky-200' : d.status === 'REST' ? 'bg-teal-50 border-teal-200' : 'bg-rose-50 border-rose-200'}`}>
                    <div className="font-bold">{d.date.slice(8)}</div>
                    <div className="truncate">{d.status === 'LATE' ? `${attStatusLabel(d.status, ar)} ${d.late_minutes || 0}${ar ? 'د' : 'm'}` : attStatusLabel(d.status, ar)}</div>
                    <div className="text-slate-500" dir="ltr">{d.in_at ? fmtTime(d.in_at) : '—'}{d.out_at ? `–${fmtTime(d.out_at)}` : ''}</div>
                  </div>
                ))}
                {monthDays.length === 0 && <div className="col-span-7 text-slate-500">{ar ? 'لا توجد بيانات حضور لهذا الشهر بعد.' : 'No attendance data for this month yet.'}</div>}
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
          {tab === 'points' && (
            <div className="space-y-2 text-xs">
              <div className="font-extrabold">{ar ? 'إجمالي النقاط:' : 'Total points:'} {detail?.pointsTotal ?? (employee.points_total ?? '—')}</div>
              <p className="text-[11px] text-slate-500">{ar ? 'النقاط تقدير فقط — لا تدخل في الراتب حتى يطلب المدير ربطها بمكافأة. التفصيل حسب النوع في ترتيب النقاط (النظافة ← ترتيب النقاط).' : 'Points are recognition only — they do not enter salary until the manager asks to link them to a bonus. Breakdown by type is in the points ranking (Housekeeping → Points ranking).'}</p>
            </div>
          )}
          {tab === 'buffet' && (
            <div className="space-y-2 text-xs">
              <div className="flex justify-between"><span>{ar ? 'رصيد البوفيه المستحق (على الحساب)' : 'Buffet balance due (on account)'}</span><b>{detail?.buffetBalance ? fmtMoney(detail.buffetBalance.remaining, currency) : '—'}</b></div>
              {detail?.buffetBalance?.total != null && <div className="flex justify-between"><span>{ar ? 'إجمالي طلبات الموظف' : 'Total staff orders'}</span><b>{fmtMoney(detail.buffetBalance.total, currency)}</b></div>}
              {detail?.buffetBalance?.paid != null && <div className="flex justify-between"><span>{ar ? 'مسدد' : 'Paid'}</span><b>{fmtMoney(detail.buffetBalance.paid, currency)}</b></div>}
              <p className="text-[11px] text-slate-500">{ar ? 'رصيد البوفيه يظهر هنا كسطر مستقل دائماً — يُسوَّى نقداً أو يُخصم من الراتب في مسير الشهر، ولا يُدمج أبداً داخل رقم آخر.' : 'The buffet balance always shows here as its own line — settled in cash or deducted in the monthly payroll run, never merged into another figure.'}</p>
            </div>
          )}
        </>
      )}
      {canManage && (
        <div className="flex justify-end">
          <button onClick={() => onRevokeQr(employee)} className={btnGhost}>{ar ? 'إلغاء رمز QR الحالي' : 'Revoke current QR'}</button>
        </div>
      )}
    </ModalShell>
  );
};
