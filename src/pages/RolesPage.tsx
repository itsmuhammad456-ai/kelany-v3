import React, { useEffect, useMemo, useState } from 'react';
import { KeyRound, Plus, Trash2, History, ShieldAlert } from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import { usePagination, paginate, useViewportPerPage, Pagination } from '../components/Pagination';
import { canRolesView, canRolesManage, type RoleRow, type PermRow, type RoleChangeLog, type AppUser } from '../lib/hr';
import {
  ModalShell, inputCls, btnNavy, btnGold, btnGhost, btnDanger, field,
  BlockedState, LoadError, errMessage, Chip, PageSkeleton
} from '../components/HrShared';

type SubTab = 'roles' | 'changes';

export const RolesPage: React.FC<{
  lang: Lang;
  property: HotelProperty | null;
  refreshSignal: number;
  user: UserSession;
}> = ({ lang, property, refreshSignal, user }) => {
  const ar = lang === 'ar';
  const perms = user.permissions || [];
  const canView = canRolesView(perms);
  const canManage = canRolesManage(perms);
  const [subTab, setSubTab] = useState<SubTab>('roles');
  const [roles, setRoles] = useState<RoleRow[]>([]);
  const [permissions, setPermissions] = useState<PermRow[]>([]);
  const [changes, setChanges] = useState<RoleChangeLog[]>([]);
  const [users, setUsers] = useState<AppUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [blocked, setBlocked] = useState(false);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [matrixRole, setMatrixRole] = useState<RoleRow | null>(null);
  const [roleForm, setRoleForm] = useState<RoleRow | null | 'new'>(null);
  const [changeFilter, setChangeFilter] = useState('');

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const [rRes, pRes] = await Promise.all([
        apiFetch<{ roles: RoleRow[]; permissions?: PermRow[] }>('/api/admin/roles'),
        apiFetch<{ permissions: PermRow[] }>('/api/admin/permissions').catch(() => ({ permissions: [] as PermRow[] }))
      ]);
      setRoles(rRes.roles || []);
      setPermissions(pRes.permissions?.length ? pRes.permissions : (rRes.permissions || []));
      setBlocked(false);
    } catch (e) {
      const err = e as { status?: number };
      if (err.status === 403) setBlocked(true);
      else setError(errMessage(e));
    } finally {
      setLoading(false);
    }
    apiFetch<{ changes: RoleChangeLog[] }>('/api/admin/roles/changes').then((r) => setChanges(r.changes || [])).catch(() => setChanges([]));
    apiFetch<{ users: AppUser[] }>('/api/admin/users').then((r) => setUsers(r.users || [])).catch(() => setUsers([]));
  };
  useEffect(() => { load(); }, [refreshSignal]);

  const modules = useMemo(() => [...new Set(permissions.map((p) => p.module))], [permissions]);
  const membersOf = (roleId: number) => users.filter((u) => u.role_id === roleId);

  const deleteRole = async (role: RoleRow) => {
    const members = membersOf(role.id);
    if (members.length > 0) {
      setMsg(ar ? `لا يمكن حذف الدور — به ${members.length} عضو: ${members.map((m) => m.full_name).join('، ')}. انقلهم لدور آخر أولاً.` : `Cannot delete — ${members.length} members: ${members.map((m) => m.full_name).join(', ')}. Move them to another role first.`);
      return;
    }
    if (!window.confirm(ar ? `حذف الدور «${role.name_ar}» نهائياً؟` : `Delete role "${role.name_en}" permanently?`)) return;
    try {
      await apiFetch(`/api/admin/roles/${role.id}`, { method: 'DELETE' });
      setMsg(ar ? 'تم حذف الدور.' : 'Role deleted.');
      load();
    } catch (err) {
      setMsg(errMessage(err));
    }
  };

  const filteredChanges = useMemo(() => {
    if (!changeFilter) return changes;
    return changes.filter((c) => (c.target_label || '').includes(changeFilter) || (c.actor_name || '').includes(changeFilter) || (c.detail_ar || '').includes(changeFilter));
  }, [changes, changeFilter]);
  const perPage = useViewportPerPage(8, 6, 5);
  const { page, setPage, totalPages } = usePagination(filteredChanges.length, perPage, changeFilter);
  const pageChanges = paginate(filteredChanges, page, perPage);

  if (!canView) return <BlockedState lang={lang} />;
  if (loading) return <PageSkeleton title={ar ? 'الأدوار والصلاحيات' : 'Roles & Permissions'} />;
  if (blocked) return <BlockedState lang={lang} />;
  if (error) return <LoadError lang={lang} message={error} onRetry={load} />;

  return (
    <div className="h-full flex flex-col gap-2 text-slate-900 dark:text-slate-100">
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2">
          <KeyRound className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{ar ? 'الأدوار والصلاحيات' : 'Roles & Permissions'}</h2>
          <HelpTip text={HELP.roles} label="شرح: الأدوار والصلاحيات" />
          <span className="text-xs text-slate-500">{roles.length} {ar ? 'دور' : 'roles'}</span>
        </div>
        {canManage && (
          <button onClick={() => setRoleForm('new')} className={btnGold + ' flex items-center gap-1'}>
            <Plus className="w-3.5 h-3.5" /> {ar ? 'دور مخصص جديد' : 'New custom role'}
          </button>
        )}
      </div>
      {msg && <div className="shrink-0 px-3 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 text-xs font-semibold">{msg}</div>}

      <div className="flex gap-1.5 shrink-0">
        <button onClick={() => setSubTab('roles')} className={`px-3 py-1.5 rounded-lg text-xs font-bold ${subTab === 'roles' ? 'bg-[#0d2a45] text-white' : 'bg-white dark:bg-slate-900 border'}`}>{ar ? 'الأدوار' : 'Roles'}</button>
        <button onClick={() => setSubTab('changes')} className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1 ${subTab === 'changes' ? 'bg-[#0d2a45] text-white' : 'bg-white dark:bg-slate-900 border'}`}><History className="w-3.5 h-3.5" />{ar ? 'سجل التغييرات' : 'Change log'}</button>
      </div>

      {subTab === 'roles' && (
        <>
          <p className="text-[11px] text-slate-500 shrink-0">
            {ar ? 'الأدوار النظامية محمية: اسمها ووصفها قابلان للتعديل وكودها مقفل ولا تُحذف. الدور المخصص يُحذف فقط إذا كان بلا أعضاء. الخادم يرفض دائماً سحب إدارة الأدوار من آخر دور يملكها أو من دورك أنت — حتى لا يُقفل النظام على الجميع.' : 'System roles are protected: name/description editable, code locked, never deletable. A custom role deletes only with zero members. The server always refuses removing role-management from the last role that holds it or from your own role — the system can never lock everyone out.'}
          </p>
          <div className="flex-1 min-h-0 flex flex-col gap-1.5 overflow-y-auto">
            {roles.map((r) => {
              const members = membersOf(r.id);
              return (
                <div key={r.id} className="flex items-center gap-2 px-3 py-2 rounded-xl border bg-white dark:bg-slate-900 shrink-0">
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-extrabold truncate">
                      {ar ? r.name_ar : r.name_en}
                      <span className="ms-2 text-[11px] font-mono text-slate-500">{r.code}</span>
                      {r.is_system === 1 && <span className="ms-2 text-[10px] px-1.5 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 font-bold">{ar ? 'دور نظامي' : 'System role'}</span>}
                    </div>
                    <div className="text-[11px] text-slate-500 truncate">
                      {r.description || ''}
                      {` • ${members.length} ${ar ? 'عضو' : 'members'} • ${r.permissionIds.length} ${ar ? 'صلاحية' : 'permissions'}`}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0 flex-wrap">
                    {canManage && <button onClick={() => setRoleForm(r)} className={btnNavy}>{ar ? 'تعديل الاسم' : 'Rename'}</button>}
                    <button onClick={() => setMatrixRole(r)} className={btnGhost}>{ar ? 'مصفوفة الصلاحيات' : 'Permission matrix'}</button>
                    {canManage && r.is_system !== 1 && (
                      <button onClick={() => deleteRole(r)} disabled={members.length > 0} className={btnDanger + ' flex items-center gap-1'} title={members.length > 0 ? (ar ? 'به أعضاء — لا يمكن حذفه' : 'Has members — cannot delete') : ''}>
                        <Trash2 className="w-3.5 h-3.5" />{ar ? 'حذف' : 'Delete'}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
            {roles.length === 0 && (
              <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">{ar ? 'لا توجد أدوار.' : 'No roles.'}</div>
            )}
          </div>
        </>
      )}

      {subTab === 'changes' && (
        <>
          <div className="shrink-0 flex items-center gap-2">
            <input value={changeFilter} onChange={(e) => setChangeFilter(e.target.value)} placeholder={ar ? 'بحث بالدور أو الفاعل أو التفاصيل…' : 'Search by role, actor or detail…'} className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-xs flex-1 min-w-[180px] max-w-xs" />
          </div>
          <div className="flex-1 min-h-0 flex flex-col gap-1.5">
            {pageChanges.length === 0 && (
              <div className="flex-1 flex items-center justify-center rounded-xl border bg-white dark:bg-slate-900 text-sm text-slate-500">{ar ? 'لا توجد تغييرات مسجلة بعد.' : 'No changes recorded yet.'}</div>
            )}
            {pageChanges.map((c) => (
              <div key={c.id} className="flex-1 min-h-0 flex items-center gap-2 px-3 rounded-xl border bg-white dark:bg-slate-900">
                <History className="w-4 h-4 text-slate-400 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-bold truncate">{c.detail_ar || c.change_kind}</div>
                  <div className="text-[11px] text-slate-500">
                    {c.actor_name || `#${c.actor_id || ''}`} • {c.target_type} {c.target_label || `#${c.target_id}`} • {String(c.created_at || '').slice(0, 16).replace('T', ' ')}
                  </div>
                </div>
                <Chip cls="bg-slate-100 text-slate-600 border-slate-200">{c.change_kind}</Chip>
              </div>
            ))}
            {pageChanges.length > 0 && pageChanges.length < perPage && <div className="flex-1" />}
          </div>
          <div className="shrink-0">
            <Pagination page={page} totalPages={totalPages} onPage={setPage} total={filteredChanges.length} perPage={perPage} lang={lang} />
          </div>
        </>
      )}

      {matrixRole && (
        <PermissionMatrixModal
          lang={lang} role={matrixRole} permissions={permissions} modules={modules} canManage={canManage} currentUserRoleCode={user.roleCode}
          onClose={() => setMatrixRole(null)}
          onDone={(m) => { setMsg(m); setMatrixRole(null); load(); }}
        />
      )}
      {roleForm && (
        <RoleFormModal
          lang={lang} role={roleForm === 'new' ? null : roleForm}
          onClose={() => setRoleForm(null)}
          onDone={(m) => { setMsg(m); setRoleForm(null); load(); }}
        />
      )}
    </div>
  );
}

// ===== Permission matrix: grouped by module, one-transaction save =====
function PermissionMatrixModal({ lang, role, permissions, modules, canManage, currentUserRoleCode, onClose, onDone }: {
  lang: Lang; role: RoleRow; permissions: PermRow[]; modules: string[]; canManage: boolean; currentUserRoleCode: string;
  onClose: () => void; onDone: (m: string) => void;
}) {
  const ar = lang === 'ar';
  const [selected, setSelected] = useState<number[]>([...role.permissionIds]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const dirty = JSON.stringify([...selected].sort((a, b) => a - b)) !== JSON.stringify([...role.permissionIds].sort((a, b) => a - b));
  const toggle = (id: number) => setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  const save = async () => {
    setBusy(true);
    setErr('');
    try {
      const r = await apiFetch<{ permissionCount: number }>(`/api/admin/roles/${role.id}/permissions`, {
        method: 'PUT', idempotent: true, body: JSON.stringify({ permissionIds: selected })
      });
      onDone(ar ? `تم حفظ صلاحيات دور ${role.name_ar} — ${r.permissionCount} صلاحية. كل تغيير مسجل في سجل التغييرات.` : `Permissions for ${role.name_en} saved — ${r.permissionCount} permissions. Every change is in the change log.`);
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ModalShell title={`${ar ? 'صلاحيات دور — ' : 'Permissions — '}${ar ? role.name_ar : role.name_en} (${role.code})`} onClose={onClose} wide>
      <div className="space-y-3">
        {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
        {role.code === currentUserRoleCode && (
          <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 text-[11px] font-semibold">
            {ar ? 'هذا دورك أنت — الخادم يرفض سحب «إدارة الأدوار» أو «إدارة المستخدمين» منه حتى لا تحبس نفسك خارج الإدارة.' : 'This is your own role — the server refuses removing role/user management from it so you cannot lock yourself out.'}
          </div>
        )}
        <div className="flex items-start gap-2 p-2.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 text-[11px] font-semibold">
          <ShieldAlert className="w-4 h-4 shrink-0" />
          <span>{ar ? 'الحفظ معاملة واحدة: إما تُحفظ كل الصلاحيات أو لا شيء. سحب «إدارة الأدوار» من آخر دور أو من دورك مرفوض من الخادم — لا قفل جماعي.' : 'Save is one transaction: either all permissions save or none. Removing role-management from the last role or your own role is refused by the server — no lockout.'}</span>
        </div>
        {!canManage && <div className="text-xs text-slate-500">{ar ? 'عرض فقط — التعديل بصلاحية إدارة الأدوار.' : 'Read-only — editing needs the roles.manage permission.'}</div>}
        <div className="grid md:grid-cols-2 gap-2">
          {modules.map((mod) => (
            <div key={mod} className="rounded-lg bg-slate-50 dark:bg-slate-800 p-2 space-y-1">
              <div className="font-bold text-slate-500 text-xs flex justify-between">
                <span>{mod}</span>
                <span>{selected.filter((id) => permissions.find((p) => p.id === id)?.module === mod).length}/{permissions.filter((p) => p.module === mod).length}</span>
              </div>
              {permissions.filter((p) => p.module === mod).map((p) => (
                <label key={p.id} className="flex items-center gap-1.5 cursor-pointer text-xs">
                  <input type="checkbox" checked={selected.includes(p.id)} disabled={!canManage} onChange={() => toggle(p.id)} className="w-4 h-4" />
                  <span>{ar ? p.name_ar : p.name_en} <span className="text-slate-400">({p.code})</span></span>
                </label>
              ))}
            </div>
          ))}
        </div>
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className={btnGhost}>{ar ? 'إغلاق' : 'Close'}</button>
          {canManage && <button onClick={save} disabled={!dirty || busy} className={btnGold}>{busy ? '…' : ar ? 'حفظ صلاحيات الدور' : 'Save role permissions'}</button>}
        </div>
      </div>
    </ModalShell>
  );
}

// ===== Create / rename role popup =====
function RoleFormModal({ lang, role, onClose, onDone }: {
  lang: Lang; role: RoleRow | null; onClose: () => void; onDone: (m: string) => void;
}) {
  const ar = lang === 'ar';
  const [code, setCode] = useState(role?.code || '');
  const [nameAr, setNameAr] = useState(role?.name_ar || '');
  const [nameEn, setNameEn] = useState(role?.name_en || '');
  const [description, setDescription] = useState(role?.description || '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!role) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(code.trim())) { setErr(ar ? 'الكود بأحرف إنجليزية كبيرة وأرقام وشرطة سفلية فقط (مثال: NIGHT_SHIFT_LEAD).' : 'Code must be UPPER_SNAKE (e.g. NIGHT_SHIFT_LEAD).'); return; }
    }
    if (!nameAr.trim() || !nameEn.trim()) { setErr(ar ? 'الاسم العربي والإنجليزي مطلوبان.' : 'Arabic and English names are required.'); return; }
    setBusy(true);
    try {
      if (role) {
        await apiFetch(`/api/admin/roles/${role.id}`, { method: 'PUT', body: JSON.stringify({ nameAr: nameAr.trim(), nameEn: nameEn.trim(), description: description.trim() }) });
        onDone(ar ? 'تم حفظ اسم الدور ووصفه — الكود مقفل ولا يتغير.' : 'Role name and description saved — the code is locked and unchanged.');
      } else {
        await apiFetch('/api/admin/roles', { method: 'POST', idempotent: true, body: JSON.stringify({ code: code.trim(), nameAr: nameAr.trim(), nameEn: nameEn.trim(), description: description.trim() }) });
        onDone(ar ? `تم إنشاء الدور «${nameAr.trim()}» — امنحه الصلاحيات من المصفوفة.` : `Role "${nameEn.trim()}" created — grant permissions from the matrix.`);
      }
    } catch (e2) {
      setErr(errMessage(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ModalShell title={role ? (ar ? `تعديل دور — ${role.name_ar}` : `Edit role — ${role.name_en}`) : (ar ? 'دور مخصص جديد' : 'New custom role')} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">{err}</div>}
        {field(ar ? 'كود الدور (UPPER_SNAKE — فريد)' : 'Role code (UPPER_SNAKE — unique)', (
          <input className={inputCls} value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} disabled={!!role} dir="ltr" placeholder="NIGHT_SHIFT_LEAD" />
        ))}
        {role && <p className="text-[11px] text-slate-500">{ar ? 'كود الدور النظامي أو المخصص مقفل بعد الإنشاء — لا يتغير.' : 'The role code is locked after creation — it never changes.'}</p>}
        {field(ar ? 'الاسم (عربي)' : 'Name (AR)', <input className={inputCls} value={nameAr} onChange={(e) => setNameAr(e.target.value)} required />)}
        {field(ar ? 'الاسم (إنجليزي)' : 'Name (EN)', <input className={inputCls} value={nameEn} onChange={(e) => setNameEn(e.target.value)} required dir="ltr" />)}
        {field(ar ? 'الوصف' : 'Description', <textarea rows={2} className={inputCls} value={description} onChange={(e) => setDescription(e.target.value)} />)}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btnGhost}>{ar ? 'إلغاء' : 'Cancel'}</button>
          <button type="submit" disabled={busy} className={btnGold}>{busy ? '…' : role ? (ar ? 'حفظ' : 'Save') : (ar ? 'إنشاء الدور' : 'Create role')}</button>
        </div>
      </form>
    </ModalShell>
  );
}
