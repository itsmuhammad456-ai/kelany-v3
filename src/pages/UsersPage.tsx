import React, { useEffect, useMemo, useState } from 'react';
import { Shield, Plus, Search, UserX, UserCheck, Link2 } from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import { usePagination, paginate, useViewportPerPage, Pagination } from '../components/Pagination';
import { canUsersView, canUsersManage, type AppUser, type RoleRow, type Employee } from '../lib/hr';
import {
  ModalShell, inputCls, btnNavy, btnGold, btnGhost, btnDanger, field,
  BlockedState, LoadError, errMessage, Chip
} from '../components/HrShared';

export const UsersPage: React.FC<{
  lang: Lang;
  property: HotelProperty | null;
  refreshSignal: number;
  user: UserSession;
}> = ({ lang, property, refreshSignal, user }) => {
  const ar = lang === 'ar';
  const perms = user.permissions || [];
  const canView = canUsersView(perms);
  const canManage = canUsersManage(perms);
  const [users, setUsers] = useState<AppUser[]>([]);
  const [roles, setRoles] = useState<RoleRow[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [loading, setLoading] = useState(true);
  const [blocked, setBlocked] = useState(false);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [search, setSearch] = useState('');
  const [roleF, setRoleF] = useState('');
  const [statusF, setStatusF] = useState('');
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<AppUser | null>(null);

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const [uRes, rRes] = await Promise.all([
        apiFetch<{ users: AppUser[] }>('/api/admin/users'),
        apiFetch<{ roles: RoleRow[] }>('/api/admin/roles').catch(() => ({ roles: [] }))
      ]);
      setUsers(uRes.users || []);
      setRoles(rRes.roles || []);
      setBlocked(false);
    } catch (e) {
      const err = e as { status?: number };
      if (err.status === 403) setBlocked(true);
      else setError(errMessage(e));
    } finally {
      setLoading(false);
    }
    apiFetch<{ employees: Employee[] }>('/api/hr/employees').then((r) => setEmployees(r.employees || [])).catch(() => setEmployees([]));
  };
  useEffect(() => { load(); }, [refreshSignal]);

  const filtered = useMemo(() => {
    let list = users;
    if (search.trim()) {
      const q = search.trim();
      list = list.filter((u) => u.full_name.includes(q) || u.username.includes(q) || (u.email || '').includes(q));
    }
    if (roleF) list = list.filter((u) => String(u.role_id) === roleF);
    if (statusF === 'active') list = list.filter((u) => u.is_active !== 0);
    if (statusF === 'inactive') list = list.filter((u) => u.is_active === 0);
    return list;
  }, [users, search, roleF, statusF]);
  const perPage = useViewportPerPage(8, 6, 5);
  const { page, setPage, totalPages } = usePagination(filtered.length, perPage, `${search}|${roleF}|${statusF}`);
  const pageItems = paginate(filtered, page, perPage);

  const toggleActive = async (u: AppUser) => {
    const activate = u.is_active === 0;
    const action = activate ? 'reactivate' : 'deactivate';
    if (!activate && u.id === user.id) {
      setMsg(ar ? 'لا يمكنك تعطيل حسابك بنفسك.' : 'You cannot deactivate your own account.');
      return;
    }
    try {
      // Design §9 endpoints; fall back to the existing PATCH if the
      // backend has not landed the dedicated deactivate/reactivate yet.
      try {
        await apiFetch(`/api/admin/users/${u.id}/${action}`, { method: 'POST', idempotent: true, body: '{}' });
      } catch (e) {
        if ((e as { status?: number }).status === 404) {
          await apiFetch(`/api/admin/users/${u.id}`, { method: 'PATCH', body: JSON.stringify({ isActive: activate ? 1 : 0 }) });
        } else throw e;
      }
      setMsg(activate
        ? (ar ? `تمت إعادة تفعيل ${u.username} — كلمة مروره القديمة ما زالت تعمل.` : `${u.username} reactivated — the old password still works.`)
        : (ar ? `تم تعطيل ${u.username} — توقف دخوله فوراً وبقي سجله.` : `${u.username} deactivated — login stops immediately, history stays.`));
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
          <Shield className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{ar ? 'المستخدمون' : 'Users'}</h2>
          <HelpTip text={HELP.users} label="شرح: المستخدمون" />
          <span className="text-xs text-slate-500">{filtered.length} {ar ? 'مستخدم' : 'users'}</span>
        </div>
        {canManage && (
          <button onClick={() => { setEditing(null); setFormOpen(true); }} className={btnGold + ' flex items-center gap-1'}>
            <Plus className="w-3.5 h-3.5" /> {ar ? 'مستخدم جديد' : 'New User'}
          </button>
        )}
      </div>
      {msg && <div className="shrink-0 px-3 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 text-xs font-semibold">{msg}</div>}
      <p className="text-[11px] text-slate-500 shrink-0">
        {ar ? 'إنشاء مستخدم لا ينشئ موظفاً — الربط بالموظف صريح ومنفصل. التعطيل لا يحذف أبداً: يتوقف الدخول فوراً ويبقى السجل. لا تظهر كلمة مرور لأحد على الشاشة.' : 'Creating a user does not create an employee — the employee link is explicit and separate. Deactivation never deletes: login stops at once and history stays. No password is ever shown on screen.'}
      </p>

      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <div className="relative flex-1 min-w-[180px] max-w-xs">
          <Search className="w-3.5 h-3.5 absolute top-2.5 start-2.5 text-slate-400" />
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={ar ? 'بحث بالاسم أو اسم المستخدم…' : 'Search name or username…'} className="w-full ps-8 pe-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs" />
        </div>
        <select value={roleF} onChange={(e) => setRoleF(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs">
          <option value="">{ar ? 'كل الأدوار' : 'All roles'}</option>
          {roles.map((r) => <option key={r.id} value={r.id}>{ar ? r.name_ar : r.name_en}</option>)}
        </select>
        <select value={statusF} onChange={(e) => setStatusF(e.target.value)} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs">
          <option value="">{ar ? 'كل الحالات' : 'All statuses'}</option>
          <option value="active">{ar ? 'نشط' : 'Active'}</option>
          <option value="inactive">{ar ? 'معطّل' : 'Deactivated'}</option>
        </select>
      </div>

      <div className="flex-1 min-h-0 flex flex-col gap-1.5">
        {pageItems.length === 0 && (
          <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">
            {ar ? 'لا يوجد مستخدمون مطابقون.' : 'No matching users.'}
          </div>
        )}
        {pageItems.map((u) => {
          // GET /api/admin/users returns NO employee_id — the link is
          // derived from the employees list (user_id per employee).
          const linked = employees.find((x) => x.user_id === u.id);
          return (
          <div key={u.id} className="flex-1 min-h-0 flex items-center gap-2 px-3 rounded-xl border bg-white dark:bg-slate-900">
            <span className="w-9 h-9 rounded-full bg-[#0d2a45] text-amber-400 font-black flex items-center justify-center text-sm shrink-0">
              {u.full_name.trim().charAt(0)}
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-extrabold truncate">
                {u.full_name}
                <span className="ms-2 text-[11px] font-mono text-slate-500">{u.username}</span>
                {u.id === user.id && <span className="ms-2 text-[10px] px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 font-bold">{ar ? 'أنت' : 'You'}</span>}
              </div>
              <div className="text-[11px] text-slate-500 truncate">
                {u.department || '—'}
                {linked ? (
                  <span className="ms-1 text-sky-700 dark:text-sky-300">• <Link2 className="w-3 h-3 inline" /> {ar ? 'مرتبط بموظف:' : 'Linked to employee:'} {linked.full_name}</span>
                ) : (
                  <span className="ms-1 text-slate-400">• {ar ? 'بدون موظف مرتبط' : 'No linked employee'}</span>
                )}
                {u.last_login_at ? ` • ${ar ? 'آخر دخول' : 'Last login'} ${String(u.last_login_at).slice(0, 10)}` : ''}
              </div>
            </div>
            <span className="shrink-0 px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10px] font-bold">
              {ar ? (u.role_name_ar || u.role_code || '') : (u.role_name_en || u.role_code || '')}
            </span>
            <Chip cls={u.is_active !== 0 ? 'bg-emerald-100 text-emerald-800 border-emerald-200' : 'bg-slate-100 text-slate-500 border-slate-200'}>
              {u.is_active !== 0 ? (ar ? 'نشط' : 'Active') : (ar ? 'معطّل' : 'Deactivated')}
            </Chip>
            {canManage && (
              <div className="flex items-center gap-1 shrink-0">
                <button onClick={() => { setEditing(u); setFormOpen(true); }} className={btnNavy}>{ar ? 'تعديل' : 'Edit'}</button>
                {u.is_active !== 0 ? (
                  <button onClick={() => toggleActive(u)} className={btnDanger + ' flex items-center gap-1'}><UserX className="w-3.5 h-3.5" />{ar ? 'تعطيل' : 'Deactivate'}</button>
                ) : (
                  <button onClick={() => toggleActive(u)} className={btnGhost + ' flex items-center gap-1'}><UserCheck className="w-3.5 h-3.5" />{ar ? 'إعادة تفعيل' : 'Reactivate'}</button>
                )}
              </div>
            )}
          </div>
          );
        })}
        {pageItems.length > 0 && pageItems.length < perPage && <div className="flex-1" />}
      </div>
      <div className="shrink-0">
        <Pagination page={page} totalPages={totalPages} onPage={setPage} total={filtered.length} perPage={perPage} lang={lang} />
      </div>

      {formOpen && (
        <UserFormModal
          lang={lang} editing={editing} roles={roles} employees={employees} currentUserId={user.id}
          onClose={() => setFormOpen(false)}
          onDone={(m) => { setMsg(m); setFormOpen(false); load(); }}
        />
      )}
    </div>
  );
};

// ===== Create / edit user popup — NO password field on edit =====
function UserFormModal({ lang, editing, roles, employees, currentUserId, onClose, onDone }: {
  lang: Lang; editing: AppUser | null; roles: RoleRow[]; employees: Employee[]; currentUserId: number;
  onClose: () => void; onDone: (m: string) => void;
}) {
  const ar = lang === 'ar';
  const [fullName, setFullName] = useState(editing?.full_name || '');
  const [username, setUsername] = useState(editing?.username || '');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [roleId, setRoleId] = useState(editing?.role_id ? String(editing.role_id) : (roles[0] ? String(roles[0].id) : ''));
  const [department, setDepartment] = useState(editing?.department || '');
  const [email, setEmail] = useState(editing?.email || '');
  const [phone, setPhone] = useState(editing?.phone || '');
  // The users endpoint carries no employee link — the initial selection
  // comes from the employees list (user_id per employee).
  const [employeeId, setEmployeeId] = useState(() => {
    const linked = editing ? employees.find((x) => x.user_id === editing.id) : undefined;
    return linked ? String(linked.id) : '';
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    if (!editing) {
      if (!username.trim()) { setErr(ar ? 'اسم المستخدم مطلوب ويجب أن يكون فريداً.' : 'Username is required and must be unique.'); return; }
      if (password.length < 6) { setErr(ar ? 'كلمة المرور 6 أحرف على الأقل.' : 'Password must be at least 6 characters.'); return; }
      if (password !== confirm) { setErr(ar ? 'كلمتا المرور غير متطابقتين.' : 'Passwords do not match.'); return; }
    }
    if (!fullName.trim()) { setErr(ar ? 'الاسم الكامل مطلوب.' : 'Full name is required.'); return; }
    if (!roleId) { setErr(ar ? 'اختر الدور.' : 'Choose a role.'); return; }
    setBusy(true);
    try {
      let userId = editing?.id;
      if (editing) {
        // PATCH accepts ONLY { isActive, roleId, password, fullName } —
        // department/email/phone sent here would be silently dropped.
        await apiFetch(`/api/admin/users/${editing.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ fullName: fullName.trim(), roleId: Number(roleId) })
        });
      } else {
        const r = await apiFetch<{ user?: { id: number }; id?: number }>(
          '/api/admin/users',
          { method: 'POST', idempotent: true, body: JSON.stringify({ username: username.trim(), password, fullName: fullName.trim(), roleId: Number(roleId), department: department.trim(), email: email.trim(), phone: phone.trim() }) }
        );
        userId = r.user?.id || r.id;
      }
      // Employee link is explicit and separate: link after the user exists.
      // Clearing the selection on edit unlinks the previously linked
      // employee (PUT { userId: null }).
      const prevLinked = editing ? employees.find((x) => x.user_id === editing.id) : undefined;
      if (employeeId && userId) {
        try {
          await apiFetch(`/api/hr/employees/${employeeId}`, { method: 'PUT', body: JSON.stringify({ userId: Number(userId) }) });
        } catch (linkErr) {
          onDone((editing ? (ar ? 'تم حفظ المستخدم، لكن الربط بالموظف فشل: ' : 'User saved, but employee linking failed: ') : (ar ? 'تم إنشاء المستخدم، لكن الربط بالموظف فشل: ' : 'User created, but employee linking failed: ')) + errMessage(linkErr));
          return;
        }
      } else if (editing && !employeeId && prevLinked) {
        try {
          await apiFetch(`/api/hr/employees/${prevLinked.id}`, { method: 'PUT', body: JSON.stringify({ userId: null }) });
        } catch (linkErr) {
          onDone((ar ? 'تم حفظ المستخدم، لكن فك الربط بالموظف فشل: ' : 'User saved, but unlinking the employee failed: ') + errMessage(linkErr));
          return;
        }
      }
      onDone(editing
        ? (ar ? 'تم حفظ المستخدم.' : 'User saved.')
        : (ar ? `تم إنشاء المستخدم ${username.trim()} — يستطيع الدخول فوراً.` : `User ${username.trim()} created — can sign in immediately.`));
    } catch (e2) {
      setErr(errMessage(e2));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell title={editing ? (ar ? `تعديل مستخدم — ${editing.username}` : `Edit user — ${editing.username}`) : (ar ? 'مستخدم جديد' : 'New User')} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
        {editing && (
          <p className="text-[11px] text-slate-500">{ar ? 'لا يوجد حقل كلمة مرور هنا — تغيير كلمة المرور خارج نطاق هذه الصفحة عمداً. القسم والبريد والهاتف تُحدد عند الإنشاء ولا يقبل الخادم تعديلها هنا.' : 'There is no password field here — password change is deliberately out of scope for this page. Department, email and phone are set at creation and the server does not accept editing them here.'}</p>
        )}
        <div className="grid grid-cols-2 gap-3">
          {field(ar ? 'الاسم الكامل' : 'Full name', <input className={inputCls} value={fullName} onChange={(e) => setFullName(e.target.value)} required />)}
          {field(ar ? 'اسم المستخدم (فريد)' : 'Username (unique)', <input className={inputCls} value={username} onChange={(e) => setUsername(e.target.value)} required disabled={!!editing} dir="ltr" />)}
          {!editing && (<>
            {field(ar ? 'كلمة المرور' : 'Password', <input type="password" className={inputCls} value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="new-password" dir="ltr" />)}
            {field(ar ? 'تأكيد كلمة المرور' : 'Confirm password', <input type="password" className={inputCls} value={confirm} onChange={(e) => setConfirm(e.target.value)} required autoComplete="new-password" dir="ltr" />)}
          </>)}
          {field(ar ? 'الدور' : 'Role', (
            <select className={inputCls} value={roleId} onChange={(e) => setRoleId(e.target.value)}>
              {roles.map((r) => <option key={r.id} value={r.id}>{ar ? r.name_ar : r.name_en} ({r.code})</option>)}
            </select>
          ))}
          {field(ar ? 'القسم' : 'Department', <input className={inputCls} value={department} onChange={(e) => setDepartment(e.target.value)} disabled={!!editing} />)}
          {field(ar ? 'البريد' : 'Email', <input type="email" className={inputCls} value={email} onChange={(e) => setEmail(e.target.value)} dir="ltr" disabled={!!editing} />)}
          {field(ar ? 'الهاتف' : 'Phone', <input className={inputCls} value={phone} onChange={(e) => setPhone(e.target.value)} dir="ltr" disabled={!!editing} />)}
        </div>
        {field(ar ? 'ربط بموظف (اختياري — موظف واحد لكل حساب)' : 'Link to an employee (optional — one employee per account)', (
          <select className={inputCls} value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}>
            <option value="">{ar ? 'بدون موظف مرتبط' : 'No linked employee'}</option>
            {employees.filter((x) => !x.user_id || x.user_id === editing?.id).map((x) => (
              <option key={x.id} value={x.id}>{x.full_name} ({x.employee_code})</option>
            ))}
          </select>
        ))}
        {editing && editing.id === currentUserId && (
          <p className="text-[11px] text-amber-700">{ar ? 'أنت تعدل حسابك — تغيير دورك قد يفقدك صلاحيات الإدارة؛ الخادم يرفض حظر نفسك من الإدارة.' : 'You are editing your own account — changing your role may lose admin access; the server refuses self-lockout.'}</p>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
          <button type="submit" disabled={busy} className={btnGold}>{busy ? '…' : editing ? (ar ? 'حفظ التعديلات' : 'Save changes') : (ar ? 'إنشاء المستخدم' : 'Create user')}</button>
        </div>
      </form>
    </ModalShell>
  );
}
