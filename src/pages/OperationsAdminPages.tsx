import React, { useEffect, useState } from 'react';
import { UserCog, BarChart3, Shield, Download, Printer, Database, ArrowLeft, CalendarDays, HandCoins, Trophy } from 'lucide-react';
import type { HotelProperty, Lang, RouteKey, UserSession } from '../types';
import { apiFetch, getStoredToken } from '../lib/api';
import { fmtMoney } from '../i18n';
import { PrintModal } from '../components/PrintModal';
import { canHrView, canPayrollPrepare, canUsersView, canRolesView, normalizePointsRow, RUN_STATUS_AR, type HrOverview, type PointsRow } from '../lib/hr';
import { BlockedState, LoadError, errMessage } from '../components/HrShared';

// ===== HR OVERVIEW (replaces the old one-employee payroll calculator,
// deleted 2026-12-03 — one payroll path only: /hr/payroll) =====
// Today strip + pay-day countdown + open advances + points top 5 +
// pending counts. Links out to the HR pages — no duplicated
// functionality lives here.
export const HrPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number; user: UserSession; onNavigate?: (r: RouteKey) => void }> = ({
  lang,
  property,
  refreshSignal,
  user,
  onNavigate
}) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const perms = user.permissions || [];
  const [data, setData] = useState<HrOverview | null>(null);
  const [points, setPoints] = useState<PointsRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [blocked, setBlocked] = useState(false);
  const [error, setError] = useState('');

  const load = async () => {
    setLoading(true);
    try {
      const res = await apiFetch<HrOverview>('/api/hr/overview');
      setData(res);
      // pointsTop5 rows are camelCase ({ employeeId, fullName, byType })
      // — normalize to the shared PointsRow shape.
      if (res.pointsTop5?.length) {
        setPoints(res.pointsTop5.map((r) => normalizePointsRow(r)));
      } else {
        // Fallback: the HR leaderboard endpoint (design §9).
        apiFetch<{ leaderboard: Array<Record<string, unknown>> }>('/api/hr/points/leaderboard?period=month')
          .then((r) => setPoints((r.leaderboard || []).slice(0, 5).map((x) => normalizePointsRow(x))))
          .catch(() => setPoints([]));
      }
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

  useEffect(() => {
    load();
  }, [refreshSignal]);

  if (!canHrView(perms)) return <BlockedState lang={lang} />;
  if (loading) return <div className="p-4 text-xs text-slate-500">Loading...</div>;
  if (blocked) return <BlockedState lang={lang} />;
  if (error) return <LoadError lang={lang} message={error} onRetry={load} />;

  // Real overview shape: today = { date, counts: { present, late,
  // absent, onLeave, missingCheckout }, rows }; payDay is a NUMBER;
  // currentRun carries the month run; openAdvances is an ARRAY of
  // advance rows; leaves is an array (pending = status PENDING).
  const today = data?.today?.counts || {};
  const payDay = data?.payDay ?? 28;
  const now = new Date();
  const daysLeft = (() => {
    const d = payDay - now.getDate();
    return d >= 0 ? d : d + new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  })();
  const runStatus = data?.currentRun?.status;
  const empCount = data?.employees?.length ?? 0;
  const openAdvList = data?.openAdvances || [];
  const openAdvTotal = openAdvList.reduce((s, a) => s + Number(a.remaining || 0), 0);
  const pendingLeaves = (data?.leaves || []).filter((l) => l.status === 'PENDING').length;
  const pendingAdvances = openAdvList.filter((a) => a.status === 'PENDING_APPROVAL').length;

  const go = (r: RouteKey) => {
    if (onNavigate) onNavigate(r);
  };
  const linkBtn = (r: RouteKey, label: string, show: boolean) =>
    show ? (
      <button onClick={() => go(r)} className="px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border text-xs font-bold flex items-center gap-1 hover:border-amber-400">
        {label} <ArrowLeft className="w-3.5 h-3.5" />
      </button>
    ) : null;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <UserCog className="w-5 h-5 text-amber-500" />
        <h2 className="text-lg font-extrabold">{lang === 'ar' ? 'الموارد البشرية' : 'Human Resources'}</h2>
        <span className="text-xs text-slate-500">{empCount} {lang === 'ar' ? 'موظف' : 'employees'}</span>
      </div>

      {/* Today strip */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-center">
        {([
          [lang === 'ar' ? 'حاضر' : 'Present', today.present ?? 0, 'text-emerald-600'],
          [lang === 'ar' ? 'متأخر' : 'Late', today.late ?? 0, 'text-amber-600'],
          [lang === 'ar' ? 'غائب' : 'Absent', today.absent ?? 0, 'text-rose-600'],
          [lang === 'ar' ? 'إجازة' : 'On leave', today.onLeave ?? 0, 'text-sky-600'],
          [lang === 'ar' ? 'لم يسجلوا خروجًا' : 'No check-out', today.missingCheckout ?? 0, 'text-violet-600']
        ] as Array<[string, number, string]>).map(([label, v, cls]) => (
          <div key={label} className="rounded-xl border bg-white dark:bg-slate-900 px-2 py-2">
            <div className="text-[11px] font-bold text-slate-500">{label}</div>
            <div className={`text-lg font-black leading-tight ${cls}`}>{v}</div>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Pay day + run status */}
        <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-2 text-xs">
          <div className="flex items-center gap-2 font-extrabold text-sm">
            <CalendarDays className="w-4 h-4 text-amber-500" />
            {lang === 'ar' ? 'يوم صرف الراتب' : 'Pay day'}
          </div>
          <div className="flex items-center justify-between">
            <span className="text-slate-500">{lang === 'ar' ? 'المتبقي على الصرف' : 'Days left to pay day'}</span>
            <span className="font-black text-base">{daysLeft === 0 ? (lang === 'ar' ? 'اليوم' : 'Today') : `${daysLeft} ${lang === 'ar' ? 'يوم' : 'days'}`}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-slate-500">{lang === 'ar' ? 'حالة مسير الشهر' : 'This month run'}</span>
            <span className="font-bold">{runStatus ? (RUN_STATUS_AR[runStatus] || runStatus) : (lang === 'ar' ? 'لا يوجد مسير بعد' : 'No run yet')}</span>
          </div>
          <p className="text-[11px] text-slate-500">
            {lang === 'ar' ? 'يوم الصرف من إعدادات الموارد البشرية (الإعدادات ← الموارد البشرية).' : 'Pay day comes from HR settings (Settings → Human Resources).'}
          </p>
          {linkBtn('hr_payroll', lang === 'ar' ? 'فتح مسير الرواتب' : 'Open payroll runs', canPayrollPrepare(perms) || canHrView(perms))}
        </div>

        {/* Open advances + pending */}
        <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-2 text-xs">
          <div className="flex items-center gap-2 font-extrabold text-sm">
            <HandCoins className="w-4 h-4 text-amber-500" />
            {lang === 'ar' ? 'السلف والإجازات المعلقة' : 'Advances & pending leaves'}
          </div>
          <div className="flex items-center justify-between">
            <span className="text-slate-500">{lang === 'ar' ? 'سلف مفتوحة (متبقٍ)' : 'Open advances (remaining)'}</span>
            <span className="font-black text-base text-amber-600">{fmtMoney(openAdvTotal, cur)}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-slate-500">{lang === 'ar' ? 'طلبات إجازة بانتظار القرار' : 'Leave requests pending'}</span>
            <span className="font-bold">{pendingLeaves}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-slate-500">{lang === 'ar' ? 'سلف بانتظار الاعتماد' : 'Advances awaiting approval'}</span>
            <span className="font-bold">{pendingAdvances}</span>
          </div>
          <div className="flex gap-2 pt-1 flex-wrap">
            {linkBtn('hr_advances', lang === 'ar' ? 'فتح السلف' : 'Open advances', true)}
            {linkBtn('hr_attendance', lang === 'ar' ? 'فتح الحضور والإجازات' : 'Open attendance & leaves', true)}
          </div>
        </div>

        {/* Points top 5 */}
        <div className="bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-2 text-xs lg:col-span-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 font-extrabold text-sm">
              <Trophy className="w-4 h-4 text-[#c9a227]" />
              {lang === 'ar' ? 'أصعب الموظفين عملًا هذا الشهر' : 'Hardest-working employees this month'}
            </div>
            {onNavigate && (
              <button onClick={() => go('housekeeping')} className="text-amber-600 font-bold hover:underline">
                {lang === 'ar' ? 'الترتيب الكامل ←' : 'Full ranking →'}
              </button>
            )}
          </div>
          {points.length === 0 && <div className="text-slate-500">{lang === 'ar' ? 'لا توجد نقاط بعد هذا الشهر — النقاط تُحتسب عند اعتماد غرفة جاهزة بعد فحص ناجح.' : 'No points yet this month — points are awarded when a room is marked Ready after a passed inspection.'}</div>}
          {points.map((p, i) => (
            <div key={p.employee_id} className="flex items-center justify-between p-2 rounded-lg bg-slate-50 dark:bg-slate-800">
              <span className="font-bold"><span className="text-[#c9a227] font-black">{i + 1}.</span> {p.full_name}</span>
              <span className="font-black text-[#c9a227]">{p.points} {lang === 'ar' ? 'نقطة' : 'pts'}</span>
            </div>
          ))}
          <p className="text-[11px] text-slate-500">{lang === 'ar' ? 'النقاط تقدير فقط — لا تدخل في الراتب.' : 'Points are recognition only — they do not enter salary.'}</p>
        </div>
      </div>

      {/* Quick links out — no duplicated functionality here */}
      <div className="flex flex-wrap gap-2">
        {linkBtn('hr_employees', lang === 'ar' ? 'الموظفون' : 'Employees', true)}
        {linkBtn('hr_attendance', lang === 'ar' ? 'الحضور والانصراف' : 'Attendance', true)}
        {linkBtn('hr_advances', lang === 'ar' ? 'السلف' : 'Advances', true)}
        {linkBtn('hr_payroll', lang === 'ar' ? 'مسير الرواتب' : 'Payroll runs', true)}
        {linkBtn('users', lang === 'ar' ? 'المستخدمون' : 'Users', canUsersView(perms))}
        {linkBtn('roles', lang === 'ar' ? 'الأدوار والصلاحيات' : 'Roles & permissions', canRolesView(perms))}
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
