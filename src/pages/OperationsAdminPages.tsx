import React, { useEffect, useState } from 'react';
import { Sparkles, Wrench, UserCog, BarChart3, Shield, Download, Printer, Database } from 'lucide-react';
import type { HotelProperty, Lang } from '../types';
import { apiFetch, getStoredToken } from '../lib/api';
import { fmtMoney } from '../i18n';
import { PrintModal } from '../components/PrintModal';

// ===== HOUSEKEEPING & MAINTENANCE =====
export const HousekeepingPage: React.FC<{ lang: Lang; refreshSignal: number }> = ({ lang, refreshSignal }) => {
  const [tasks, setTasks] = useState<Array<{ id: number; room_number: string; room_status: string; task_type: string; status: string; notes: string }>>([]);
  const [tickets, setTickets] = useState<Array<{ id: number; ticket_number: string; room_number?: string; priority: string; title: string; status: string; stop_sale_room: number }>>([]);
  const [rooms, setRooms] = useState<Array<{ id: number; room_number: string }>>([]);

  const [mRoomId, setMRoomId] = useState('');
  const [mTitle, setMTitle] = useState('');
  const [mPriority, setMPriority] = useState('HIGH');
  const [mStopSale, setMStopSale] = useState(false);

  const load = async () => {
    const [hk, mnt, rm] = await Promise.all([
      apiFetch<{ tasks: typeof tasks }>('/api/housekeeping/tasks').catch(() => ({ tasks: [] })),
      apiFetch<{ tickets: typeof tickets }>('/api/maintenance/tickets').catch(() => ({ tickets: [] })),
      apiFetch<{ rooms: typeof rooms }>('/api/rooms').catch(() => ({ rooms: [] }))
    ]);
    setTasks(hk.tasks);
    setTickets(mnt.tickets);
    setRooms(rm.rooms);
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const updateTask = async (id: number, status: string) => {
    await apiFetch(`/api/housekeeping/tasks/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
    load();
  };

  const createTicket = async (e: React.FormEvent) => {
    e.preventDefault();
    await apiFetch('/api/maintenance/tickets', {
      method: 'POST',
      body: JSON.stringify({ roomId: mRoomId ? Number(mRoomId) : null, title: mTitle, priority: mPriority, stopSaleRoom: mStopSale })
    });
    setMTitle('');
    load();
  };

  const updateTicket = async (id: number, status: string) => {
    await apiFetch(`/api/maintenance/tickets/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
    load();
  };

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Housekeeping */}
        <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-3">
          <div className="font-extrabold text-sm flex items-center gap-2"><Sparkles className="w-4 h-4 text-amber-500" /> {lang === 'ar' ? 'لوحة النظافة وتجهيز الغرف' : 'Housekeeping Tasks'}</div>
          <div className="space-y-2 text-xs">
            {tasks.map((t) => (
              <div key={t.id} className="p-2.5 rounded-lg border flex items-center justify-between gap-2">
                <div>
                  <div className="font-bold">#{t.room_number} ({t.room_status}) — {t.task_type}</div>
                  <div className="text-[11px] text-slate-500">{t.notes}</div>
                </div>
                <select value={t.status} onChange={(e) => updateTask(t.id, e.target.value)} className="px-2 py-1 rounded border bg-white dark:bg-slate-800">
                  {['PENDING', 'IN_PROGRESS', 'INSPECTED', 'READY'].map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </div>
            ))}
          </div>
        </div>

        {/* Maintenance */}
        <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-3">
          <div className="font-extrabold text-sm flex items-center gap-2"><Wrench className="w-4 h-4 text-rose-500" /> {lang === 'ar' ? 'طلبات الصيانة والأعطال' : 'Maintenance Tickets'}</div>
          <form onSubmit={createTicket} className="grid grid-cols-2 gap-2 text-xs">
            <select value={mRoomId} onChange={(e) => setMRoomId(e.target.value)} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
              <option value="">{lang === 'ar' ? 'مرافق عامة' : 'General Facility'}</option>
              {rooms.map((r) => <option key={r.id} value={r.id}>#{r.room_number}</option>)}
            </select>
            <select value={mPriority} onChange={(e) => setMPriority(e.target.value)} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
              <option value="LOW">LOW</option>
              <option value="MEDIUM">MEDIUM</option>
              <option value="HIGH">HIGH</option>
              <option value="URGENT">URGENT</option>
            </select>
            <input type="text" value={mTitle} onChange={(e) => setMTitle(e.target.value)} placeholder={lang === 'ar' ? 'وصف العطل...' : 'Issue title...'} className="col-span-2 px-2.5 py-1.5 rounded border bg-white dark:bg-slate-800" required />
            <label className="flex items-center gap-1.5 col-span-1">
              <input type="checkbox" checked={mStopSale} onChange={(e) => setMStopSale(e.target.checked)} />
              <span>{lang === 'ar' ? 'إيقاف الغرفة عن البيع' : 'Stop-Sale Room'}</span>
            </label>
            <button className="px-3 py-1.5 rounded bg-rose-600 text-white font-bold">{lang === 'ar' ? 'إنشاء بلاغ' : 'Report Issue'}</button>
          </form>

          <div className="space-y-2 text-xs">
            {tickets.map((tk) => (
              <div key={tk.id} className="p-2.5 rounded-lg border flex items-center justify-between gap-2">
                <div>
                  <div className="font-bold">{tk.ticket_number} {tk.room_number ? `(#${tk.room_number})` : ''} — {tk.priority}</div>
                  <div>{tk.title}</div>
                </div>
                <select value={tk.status} onChange={(e) => updateTicket(tk.id, e.target.value)} className="px-2 py-1 rounded border bg-white dark:bg-slate-800">
                  {['OPEN', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'].map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};

// ===== HR & PAYROLL =====
export const HrPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({
  lang,
  property,
  refreshSignal
}) => {
  const cur = property?.currency || 'EGP';
  const [data, setData] = useState<{
    employees: Array<{ id: number; employee_code: string; full_name: string; department: string; job_title: string; base_salary: number; shift_name: string }>;
    payroll: Array<{ id: number; full_name: string; period_month: string; base_salary: number; bonuses: number; deductions: number; net_salary: number; status: string }>;
  } | null>(null);

  const [empId, setEmpId] = useState<number>(1);
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [bonuses, setBonuses] = useState('0');
  const [deductions, setDeductions] = useState('0');
  const [msg, setMsg] = useState('');

  const load = async () => {
    const res = await apiFetch<NonNullable<typeof data>>('/api/hr/overview');
    setData(res);
    if (res.employees[0]) setEmpId(res.employees[0].id);
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const paySalary = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
    try {
      const r = await apiFetch<{ netSalary: number }>('/api/hr/payroll', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({ employeeId: empId, periodMonth: month, bonuses: Number(bonuses), deductions: Number(deductions) })
      });
      setMsg(`${lang === 'ar' ? 'تم صرف الراتب وترحيل القيد المحاسبي:' : 'Payroll posted:'} ${fmtMoney(r.netSalary, cur)}`);
      load();
    } catch (err) {
      setMsg((err as Error).message);
    }
  };

  if (!data) return <div className="p-4 text-xs text-slate-500">Loading...</div>;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <UserCog className="w-5 h-5 text-amber-500" />
        <h2 className="text-lg font-extrabold">{lang === 'ar' ? 'الموظفون والورديات والرواتب' : 'HR, Shifts & Payroll'}</h2>
      </div>
      {msg && <div className="p-2.5 rounded-lg bg-emerald-50 text-emerald-800 text-xs font-semibold">{msg}</div>}

      <form onSubmit={paySalary} className="bg-white dark:bg-slate-900 rounded-xl border p-3 grid grid-cols-1 sm:grid-cols-5 gap-2 text-xs">
        <select value={empId} onChange={(e) => setEmpId(Number(e.target.value))} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
          {data.employees.map((e) => <option key={e.id} value={e.id}>{e.full_name} ({fmtMoney(e.base_salary, cur)})</option>)}
        </select>
        <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800" required />
        <input type="number" value={bonuses} onChange={(e) => setBonuses(e.target.value)} placeholder={lang === 'ar' ? 'مكافآت' : 'Bonuses'} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800" />
        <input type="number" value={deductions} onChange={(e) => setDeductions(e.target.value)} placeholder={lang === 'ar' ? 'خصومات' : 'Deductions'} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800" />
        <button className="px-3 py-1.5 rounded bg-amber-500 text-slate-950 font-bold">{lang === 'ar' ? 'اعتماد وصرف راتب' : 'Run Payroll'}</button>
      </form>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
          <div className="p-3 border-b font-bold text-xs">{lang === 'ar' ? 'قائمة الموظفين' : 'Employees'}</div>
          <table className="w-full text-xs">
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {data.employees.map((e) => (
                <tr key={e.id}>
                  <td className="p-2 font-mono">{e.employee_code}</td>
                  <td className="p-2 font-semibold">{e.full_name}</td>
                  <td className="p-2">{e.department} — {e.job_title}</td>
                  <td className="p-2 text-end font-bold">{fmtMoney(e.base_salary, cur)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
          <div className="p-3 border-b font-bold text-xs">{lang === 'ar' ? 'مسير الرواتب' : 'Payroll History'}</div>
          <table className="w-full text-xs">
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {data.payroll.map((p) => (
                <tr key={p.id}>
                  <td className="p-2 font-semibold">{p.full_name}</td>
                  <td className="p-2">{p.period_month}</td>
                  <td className="p-2 text-end font-bold">{fmtMoney(p.net_salary, cur)}</td>
                  <td className="p-2 font-bold text-emerald-600">{p.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

// ===== REPORTS CENTER =====
export const ReportsPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({
  lang,
  property,
  refreshSignal
}) => {
  const cur = property?.currency || 'EGP';
  const [rep, setRep] = useState<{
    hotelKpis: { totalRooms: number; staysCount: number; adr: number; revPar: number; totalRoomRevenue: number };
    fbSummary: { orders_count: number; total_sales: number; total_cost: number };
    laundrySummary: { orders_count: number; total_sales: number; total_cost: number };
    toursSummary: { bookings_count: number; participants: number; total_sales: number; total_commission: number };
    approvalStats: Array<{ status: string; count: number; total_amount: number; avg_hours: number }>;
    rejections: Array<{ request_number: string; operation_type: string; amount: number; rejection_reason: string }>;
  } | null>(null);
  const [printOpen, setPrintOpen] = useState(false);

  useEffect(() => {
    apiFetch<NonNullable<typeof rep>>('/api/reports/summary').then(setRep);
  }, [refreshSignal]);

  const downloadExcel = () => {
    const token = getStoredToken() || '';
    window.open(`/api/reports/export?token=${encodeURIComponent(token)}`, '_blank');
  };

  if (!rep) return <div className="p-4 text-xs text-slate-500">Loading...</div>;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <BarChart3 className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{lang === 'ar' ? 'مركز التقارير والتحليلات الشامل' : 'Comprehensive Reports Center'}</h2>
        </div>
        <div className="flex gap-2 text-xs">
          <button onClick={() => setPrintOpen(true)} className="px-3 py-1.5 rounded-lg bg-slate-900 text-white font-bold flex items-center gap-1">
            <Printer className="w-3.5 h-3.5" /> {lang === 'ar' ? 'طباعة / PDF' : 'Print / PDF'}
          </button>
          <button onClick={downloadExcel} className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white font-bold flex items-center gap-1">
            <Download className="w-3.5 h-3.5" /> {lang === 'ar' ? 'تصدير Excel' : 'Export Excel (.xlsx)'}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
        <div className="bg-white dark:bg-slate-900 rounded-xl border p-3.5">
          <div className="text-slate-500">ADR / RevPAR</div>
          <div className="text-base font-extrabold mt-1">{fmtMoney(rep.hotelKpis.adr, cur)} / {fmtMoney(rep.hotelKpis.revPar, cur)}</div>
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border p-3.5">
          <div className="text-slate-500">{lang === 'ar' ? 'مبيعات وأرباح البوفيه' : 'F&B Sales / Cost'}</div>
          <div className="text-base font-extrabold mt-1">{fmtMoney(rep.fbSummary.total_sales, cur)}</div>
          <div className="text-[11px] text-slate-500">Cost: {fmtMoney(rep.fbSummary.total_cost, cur)}</div>
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border p-3.5">
          <div className="text-slate-500">{lang === 'ar' ? 'اللاندري' : 'Laundry Sales'}</div>
          <div className="text-base font-extrabold mt-1">{fmtMoney(rep.laundrySummary.total_sales, cur)}</div>
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border p-3.5">
          <div className="text-slate-500">{lang === 'ar' ? 'الرحلات والعمولات' : 'Tours & Commissions'}</div>
          <div className="text-base font-extrabold mt-1">{fmtMoney(rep.toursSummary.total_sales, cur)}</div>
          <div className="text-[11px] text-emerald-600">Comm: {fmtMoney(rep.toursSummary.total_commission, cur)}</div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
        <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-2">
          <h3 className="font-bold text-sm">{lang === 'ar' ? 'تحليلات الموافقات وزمن الاعتماد' : 'Approvals Performance'}</h3>
          {rep.approvalStats.map((s) => (
            <div key={s.status} className="flex justify-between p-2 rounded bg-slate-50 dark:bg-slate-800">
              <span className="font-bold">{s.status} ({s.count})</span>
              <span>{fmtMoney(s.total_amount, cur)} • Avg {(s.avg_hours || 0).toFixed(1)}h</span>
            </div>
          ))}
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-2">
          <h3 className="font-bold text-sm">{lang === 'ar' ? 'أسباب الرفض المسجلة' : 'Recorded Rejections'}</h3>
          {rep.rejections.map((r) => (
            <div key={r.request_number} className="p-2 rounded border border-rose-200 bg-rose-50/40">
              <strong>{r.request_number}</strong> ({fmtMoney(r.amount, cur)}): {r.rejection_reason}
            </div>
          ))}
        </div>
      </div>

      <PrintModal open={printOpen} onClose={() => setPrintOpen(false)} title={lang === 'ar' ? 'التقرير التنفيذي لفندق كيلاني' : 'Kelany Executive Report'} lang={lang} property={property}>
        <div className="space-y-2 text-xs">
          <div>ADR: {fmtMoney(rep.hotelKpis.adr, cur)} | RevPAR: {fmtMoney(rep.hotelKpis.revPar, cur)}</div>
          <div>Room Revenue: {fmtMoney(rep.hotelKpis.totalRoomRevenue, cur)}</div>
          <div>F&B Sales: {fmtMoney(rep.fbSummary.total_sales, cur)} | Laundry: {fmtMoney(rep.laundrySummary.total_sales, cur)} | Tours: {fmtMoney(rep.toursSummary.total_sales, cur)}</div>
        </div>
      </PrintModal>
    </div>
  );
};

// ===== ADMIN, RBAC, AUDIT & BACKUPS =====
export const AdminPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({
  lang,
  refreshSignal
}) => {
  const [users, setUsers] = useState<Array<{ id: number; username: string; full_name: string; role_name_ar: string; is_active: number }>>([]);
  const [auditLogs, setAuditLogs] = useState<Array<{ id: number; username: string; action: string; entity_type: string; entity_id: string; created_at: string }>>([]);
  const [backups, setBackups] = useState<Array<{ id: number; file_name: string; size_bytes: number; created_at: string }>>([]);
  const [msg, setMsg] = useState('');
  // ===== Editable roles & permissions (migration 012): the MANAGER
  // decides who can do what — permissions are NOT hard-coded. The
  // manager role (HOTEL_MANAGER) has ALL permissions open by default.
  type RolePerm = { id: number; code: string; name_ar: string; name_en: string; permissionIds: number[] };
  type PermRow = { id: number; code: string; name_ar: string; name_en: string; module: string };
  const [roles, setRoles] = useState<RolePerm[]>([]);
  const [permissions, setPermissions] = useState<PermRow[]>([]);
  const [permEdits, setPermEdits] = useState<Record<number, number[]>>({});
  const [savingRole, setSavingRole] = useState<number | null>(null);

  const load = async () => {
    const [uRes, aRes, bRes, rRes] = await Promise.all([
      apiFetch<{ users: typeof users }>('/api/admin/users').catch(() => ({ users: [] })),
      apiFetch<{ logs: typeof auditLogs }>('/api/admin/audit-logs').catch(() => ({ logs: [] })),
      apiFetch<{ backups: typeof backups }>('/api/admin/backups').catch(() => ({ backups: [] })),
      apiFetch<{ roles: RolePerm[]; permissions: PermRow[] }>('/api/admin/roles').catch(() => ({ roles: [], permissions: [] }))
    ]);
    setUsers(uRes.users);
    setAuditLogs(aRes.logs);
    setBackups(bRes.backups);
    setRoles(rRes.roles);
    setPermissions(rRes.permissions);
    setPermEdits(Object.fromEntries(rRes.roles.map((r) => [r.id, [...r.permissionIds]])));
  };

  const togglePerm = (roleId: number, permId: number) => {
    setPermEdits((prev) => {
      const cur = prev[roleId] || [];
      return { ...prev, [roleId]: cur.includes(permId) ? cur.filter((x) => x !== permId) : [...cur, permId] };
    });
  };
  const saveRolePerms = async (roleId: number) => {
    setSavingRole(roleId);
    try {
      const r = await apiFetch<{ permissionCount: number }>(`/api/admin/roles/${roleId}/permissions`, {
        method: 'PUT',
        body: JSON.stringify({ permissionIds: permEdits[roleId] || [] })
      });
      setMsg(`${lang === 'ar' ? 'تم حفظ صلاحيات الدور — عدد الصلاحيات:' : 'Role permissions saved — count:'} ${r.permissionCount}`);
      await load();
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setSavingRole(null);
    }
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const createBackup = async () => {
    const r = await apiFetch<{ fileName: string }>('/api/admin/backups', { method: 'POST', body: '{}' });
    setMsg(`${lang === 'ar' ? 'تم إنشاء نسخة احتياطية آمنة:' : 'Backup created:'} ${r.fileName}`);
    load();
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Shield className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{lang === 'ar' ? 'الإدارة والصلاحيات والنسخ الاحتياطي' : 'Admin, RBAC, Audit & Backups'}</h2>
        </div>
        <button onClick={createBackup} className="px-3 py-1.5 rounded-lg bg-slate-900 text-white text-xs font-bold flex items-center gap-1.5">
          <Database className="w-3.5 h-3.5" /> {lang === 'ar' ? 'إنشاء نسخة احتياطية الآن' : 'Create Backup Now'}
        </button>
      </div>
      {msg && <div className="p-2.5 rounded-lg bg-emerald-50 text-emerald-800 text-xs font-semibold">{msg}</div>}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
          <div className="p-3 border-b font-bold text-xs">{lang === 'ar' ? 'المستخدمون والأدوار (RBAC)' : 'Users & Roles'}</div>
          <table className="w-full text-xs">
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {users.map((u) => (
                <tr key={u.id}>
                  <td className="p-2 font-mono font-bold">{u.username}</td>
                  <td className="p-2">{u.full_name}</td>
                  <td className="p-2 text-amber-600 font-semibold">{u.role_name_ar}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* ===== Roles & permissions editor (manager decides) ===== */}
        {roles.length > 0 && (
          <div className="bg-white dark:bg-slate-900 rounded-xl border p-3 space-y-3 lg:col-span-2">
            <div className="font-bold text-xs">
              {lang === 'ar' ? 'صلاحيات الأدوار — يحددها المدير (مدير الفندق لديه كل الصلاحيات افتراضياً)' : 'Role Permissions — decided by the manager (Hotel Manager has all permissions by default)'}
            </div>
            {roles.map((role) => {
              const edited = permEdits[role.id] || [];
              const dirty = JSON.stringify([...edited].sort((a, b) => a - b)) !== JSON.stringify([...role.permissionIds].sort((a, b) => a - b));
              const modules = [...new Set(permissions.map((p) => p.module))];
              return (
                <div key={role.id} className="border rounded-xl p-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-extrabold text-sm">
                      {lang === 'ar' ? role.name_ar : role.name_en} <span className="text-slate-500 font-normal">({role.code}) — {edited.length} {lang === 'ar' ? 'صلاحية' : 'permissions'}</span>
                    </div>
                    <button
                      onClick={() => saveRolePerms(role.id)}
                      disabled={!dirty || savingRole === role.id}
                      className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 text-xs font-bold disabled:opacity-40"
                    >
                      {savingRole === role.id ? (lang === 'ar' ? 'جاري الحفظ…' : 'Saving…') : (lang === 'ar' ? 'حفظ صلاحيات الدور' : 'Save Role Permissions')}
                    </button>
                  </div>
                  <div className="grid md:grid-cols-2 xl:grid-cols-3 gap-2 text-xs">
                    {modules.map((mod) => (
                      <div key={mod} className="rounded-lg bg-slate-50 dark:bg-slate-800 p-2 space-y-1">
                        <div className="font-bold text-slate-500">{mod}</div>
                        {permissions
                          .filter((p) => p.module === mod)
                          .map((p) => (
                            <label key={p.id} className="flex items-center gap-1.5 cursor-pointer">
                              <input type="checkbox" checked={edited.includes(p.id)} onChange={() => togglePerm(role.id, p.id)} className="w-4 h-4" />
                              <span>{lang === 'ar' ? p.name_ar : p.name_en} <span className="text-slate-400">({p.code})</span></span>
                            </label>
                          ))}
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
          <div className="p-3 border-b font-bold text-xs">{lang === 'ar' ? 'سجل التدقيق (Audit Log) والنسخ الاحتياطية' : 'Audit Log & Backups'}</div>
          <div className="p-2 space-y-1 text-[11px] border-b">
            {backups.map((b) => (
              <div key={b.id} className="flex justify-between px-2 py-1 rounded bg-slate-50 dark:bg-slate-800">
                <span className="font-mono">{b.file_name}</span>
                <span>{Math.round(b.size_bytes / 1024)} KB</span>
              </div>
            ))}
          </div>
          <div className="max-h-64 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 text-[11px]">
            {auditLogs.slice(0, 30).map((l) => (
              <div key={l.id} className="p-2 flex justify-between">
                <span><strong>{l.username}</strong>: {l.action} ({l.entity_type} #{l.entity_id})</span>
                <span className="text-slate-400">{l.created_at}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
