import React, { useEffect, useState } from 'react';
import { Layers, Plus, BedDouble, Calendar, Building2, X, FolderOpen, Search, Pencil, Wallet, Zap, Users } from 'lucide-react';
import type { HotelProperty, Lang, UserSession } from '../../types';
import { apiFetch } from '../../lib/api';
import { fmtMoney } from '../../i18n';
import { GroupFolioModal } from './GroupFolioModal';
import { QuickGroupBookingModal } from './QuickGroupBookingModal';
import type { ContainerOption } from '../../lib/containers';
import { errMessage } from '../../lib/errors';

export interface GroupRow {
  id: number;
  group_code: string;
  group_name: string;
  status: string;
  corporate_name?: string;
  leader_name?: string;
  contact_phone?: string;
  contact_email?: string;
  bookings_count: number;
  stays_count: number;
  total_guests?: number;
  min_check_in?: string;
  max_check_out?: string;
  total_amount?: number;
  paid_amount?: number;
  /** Group balance due in the base currency (server-computed, FX-safe). */
  due_amount?: number;
  /** Pending-approval money in the base currency — never reduces the due. */
  pending_amount?: number;
  overpayment_amount?: number;
  totals_currency?: string;
  /** Bookings in these currencies were excluded from the totals above — no stored FX rate. */
  fx_unconverted?: number;
  fx_unconverted_currencies?: string[];
  notes?: string;
  created_at: string;
}

const GROUP_STATUS_META: Record<string, { ar: string; en: string; cls: string }> = {
  ACTIVE:      { ar: 'نشطة',        en: 'Active',      cls: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300' },
  CONFIRMED:   { ar: 'مؤكدة',       en: 'Confirmed',   cls: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300' },
  CHECKED_IN:  { ar: 'مقيمة',       en: 'Checked In',  cls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300' },
  CHECKED_OUT: { ar: 'غادرت',       en: 'Checked Out', cls: 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-300' },
  CANCELLED:   { ar: 'ملغاة',       en: 'Cancelled',   cls: 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300' },
};

interface GroupsViewProps {
  lang: Lang;
  currency: string;
  property: HotelProperty | null;
  corporateAccounts: Array<{ id: number; name: string }>;
  roomTypes: Array<{ id: number; name_ar: string; name_en: string }>;
  ratePlans: Array<{ id: number; name_ar: string; name_en: string; meal_plan: string }>;
  bookingSources: Array<{ id: number; name_ar: string; name_en: string }>;
  containers: ContainerOption[];
  user: UserSession;
  onRefresh: () => void;
  onOpenBooking: (bookingId: number) => void;
  onCreateBookingForGroup: (groupId: number) => void;
}

const PAGE_SIZE = 6; // 3-col grid x 2 rows — never an orphan card (D-5).

/**
 * Groups — Track 1 P1 redesign (D-4 / D-5 + group operations).
 *
 * The old card packed two near-identical 3-column grids plus dates plus
 * buttons, and the page size (4) orphaned a card on every 3-column page.
 * Now: one money row per card (Due large, Total/Paid small underneath —
 * no second grid), counts + dates as one quiet line, leader + corporate
 * on one line, and 6 per page. The card answers the real question —
 * "how much does this group still owe, and who's arriving?" — first.
 *
 * Operations live in the group folio (one balance, group pay, bulk
 * check-in/out, cancel, rooming-list print); Quick Group Booking creates
 * the group + its rooms in one flow.
 */
export const GroupsView: React.FC<GroupsViewProps> = ({
  lang, currency, property, corporateAccounts, roomTypes, ratePlans, bookingSources, containers, user, onRefresh, onOpenBooking, onCreateBookingForGroup
}) => {
  const ar = lang === 'ar';
  const canCreate = user.permissions.includes('reservations.create');
  const canEdit = user.permissions.includes('reservations.edit');

  const [groups, setGroups] = useState<GroupRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [page, setPage] = useState(1);

  const [newModal, setNewModal] = useState(false);
  const [quickModal, setQuickModal] = useState(false);
  const [name, setName] = useState('');
  const [corpId, setCorpId] = useState<number | null>(null);
  const [phone, setPhone] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);

  const [folioGroupId, setFolioGroupId] = useState<number | null>(null);
  const [editGroup, setEditGroup] = useState<GroupRow | null>(null);
  const [editName, setEditName] = useState('');
  const [editCorpId, setEditCorpId] = useState<number | ''>('');
  const [editPhone, setEditPhone] = useState('');
  const [editEmail, setEditEmail] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [editBusy, setEditBusy] = useState(false);
  const [editErr, setEditErr] = useState('');

  const loadGroups = async (q = search, st = statusFilter) => {
    setLoading(true);
    try {
      const p = new URLSearchParams();
      if (q.trim()) p.set('q', q.trim());
      if (st) p.set('status', st);
      const res = await apiFetch<{ groups: GroupRow[] }>(`/api/reservations/groups${p.toString() ? `?${p}` : ''}`);
      setGroups(res.groups || []);
    } catch { /* ignore */ } finally {
      setLoading(false);
    }
  };

  useEffect(() => { loadGroups(); }, []);
  useEffect(() => {
    const t = setTimeout(() => { setPage(1); loadGroups(); }, 300);
    return () => clearTimeout(t);
  }, [search, statusFilter]);

  const totalPages = Math.max(1, Math.ceil(groups.length / PAGE_SIZE));
  const pageGroups = groups.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const createGroup = async () => {
    if (!name.trim()) return;
    setSaving(true);
    try {
      await apiFetch('/api/reservations/groups', {
        method: 'POST',
        body: JSON.stringify({ groupName: name, corporateAccountId: corpId, contactPhone: phone, notes })
      });
      setNewModal(false);
      setName(''); setCorpId(null); setPhone(''); setNotes('');
      loadGroups();
      onRefresh();
    } catch (e: unknown) {
      alert(errMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const openEdit = (g: GroupRow) => {
    setEditGroup(g);
    setEditName(g.group_name);
    setEditCorpId((g as unknown as { corporate_account_id?: number }).corporate_account_id ?? '');
    setEditPhone(g.contact_phone || '');
    setEditEmail(g.contact_email || '');
    setEditNotes(g.notes || '');
    setEditErr('');
  };

  const saveEdit = async () => {
    if (!editGroup) return;
    if (!editName.trim()) { setEditErr(ar ? 'اسم المجموعة مطلوب' : 'Group name is required'); return; }
    setEditBusy(true);
    try {
      await apiFetch(`/api/reservations/groups/${editGroup.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          groupName: editName.trim(),
          corporateAccountId: editCorpId === '' ? null : editCorpId,
          contactPhone: editPhone,
          contactEmail: editEmail,
          notes: editNotes
        })
      });
      setEditGroup(null);
      loadGroups();
      onRefresh();
    } catch (e: unknown) {
      setEditErr(errMessage(e));
    } finally {
      setEditBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      {/* Header: search + status filter + the two prominent actions */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-4 h-4 text-slate-400 absolute top-2.5 start-3" />
          <input
            type="text"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder={ar ? 'بحث باسم المجموعة، الكود، أو الشركة...' : 'Search group name, code, or company...'}
            className="input ps-9 py-2 text-xs"
          />
        </div>
        <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)} className="input py-2 text-xs w-auto">
          <option value="">{ar ? 'كل الحالات' : 'All Statuses'}</option>
          {Object.entries(GROUP_STATUS_META).map(([k, v]) => <option key={k} value={k}>{ar ? v.ar : v.en}</option>)}
        </select>
        <span className="text-xs text-slate-500 font-semibold">
          {ar ? `${groups.length} مجموعة` : `${groups.length} groups`}
        </span>
        <div className="flex items-center gap-2 ms-auto">
          {canCreate && (
            <button onClick={() => setQuickModal(true)} className="btn-primary text-xs flex items-center gap-1.5 shadow-sm">
              <Zap className="w-4 h-4" /> {ar ? 'حجز جماعي سريع' : 'Quick Group Booking'}
            </button>
          )}
          {canCreate && (
            <button onClick={() => setNewModal(true)} className="btn-secondary text-xs flex items-center gap-1.5">
              <Plus className="w-4 h-4" /> {ar ? 'مجموعة جديدة' : 'New Group'}
            </button>
          )}
        </div>
      </div>

      {loading ? (
        <div className="py-12 text-center text-xs text-slate-500">{ar ? 'جاري تحميل المجموعات...' : 'Loading groups...'}</div>
      ) : groups.length === 0 ? (
        <div className="card p-12 text-center text-xs text-slate-500">
          <FolderOpen className="w-10 h-10 mx-auto mb-2 text-slate-300" />
          {search || statusFilter
            ? (ar ? 'لا توجد مجموعات مطابقة للبحث' : 'No groups match the search')
            : (ar ? 'لا توجد مجموعات حجوزات حتى الآن' : 'No booking groups yet')}
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {pageGroups.map(g => {
              const total = g.total_amount || 0;
              const paid = g.paid_amount || 0;
              const due = g.due_amount ?? Math.max(0, total - paid);
              const pending = g.pending_amount || 0;
              const over = g.overpayment_amount || 0;
              const sm = GROUP_STATUS_META[g.status] || GROUP_STATUS_META.ACTIVE;
              return (
                <div key={g.id} className="h-full bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 space-y-2.5 shadow-sm hover:shadow-md transition-all flex flex-col">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <button onClick={() => setFolioGroupId(g.id)} className="font-bold text-sm text-slate-900 dark:text-white hover:text-indigo-600 dark:hover:text-indigo-400 flex items-center gap-1.5 truncate cursor-pointer text-start">
                        <Layers className="w-4 h-4 text-indigo-500 shrink-0" /> <span className="truncate">{g.group_name}</span>
                      </button>
                      <div className="text-[11px] font-mono text-slate-500 mt-0.5">{g.group_code}</div>
                    </div>
                    <span className={`shrink-0 px-2 py-0.5 rounded-full text-[11px] font-bold ${sm.cls}`}>
                      {ar ? sm.ar : sm.en}
                    </span>
                  </div>

                  {/* Leader + corporate on one quiet line */}
                  {(g.leader_name || g.corporate_name) && (
                    <div className="text-xs text-slate-600 dark:text-slate-300 flex items-center gap-1.5">
                      {g.corporate_name && <><Building2 className="w-3.5 h-3.5 text-slate-400 shrink-0" /><span className="truncate">{g.corporate_name}</span></>}
                      {g.leader_name && <><Users className="w-3.5 h-3.5 text-slate-400 shrink-0" /><span className="truncate">{g.leader_name}</span></>}
                    </div>
                  )}

                  {/* Counts + dates as one quiet line (D-4) */}
                  <div className="text-[11px] text-slate-500 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="inline-flex items-center gap-1"><BedDouble className="w-3.5 h-3.5" />{g.stays_count} {ar ? 'غرف' : 'rooms'}</span>
                    <span>•</span>
                    <span>{g.bookings_count} {ar ? 'حجوزات' : 'bookings'}</span>
                    <span>•</span>
                    <span>{g.total_guests || 0} {ar ? 'نزلاء' : 'guests'}</span>
                    {(g.min_check_in || g.max_check_out) && (
                      <span className="inline-flex items-center gap-1"><Calendar className="w-3.5 h-3.5" />{g.min_check_in || '—'} → {g.max_check_out || '—'}</span>
                    )}
                  </div>

                  {/* One money row: Due big, Total/Paid small (D-4) */}
                  <div className="rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-100 dark:border-slate-800 px-3 py-2.5 mt-auto">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-[11px] font-medium text-slate-500">{ar ? 'المتبقي' : 'Due'}</span>
                      <span className={`text-lg font-black leading-none ${due > 0.01 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                        {fmtMoney(due, currency)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between mt-1 text-[11px] text-slate-500">
                      <span>{ar ? 'الإجمالي' : 'Total'} <b className="text-slate-700 dark:text-slate-200">{fmtMoney(total, currency)}</b></span>
                      <span>{ar ? 'المدفوع' : 'Paid'} <b className="text-slate-700 dark:text-slate-200">{fmtMoney(paid, currency)}</b></span>
                    </div>
                    {pending > 0 && (
                      <div className="text-[11px] text-amber-600 dark:text-amber-400 font-bold mt-1">
                        {ar ? `بانتظار موافقة: ${fmtMoney(pending, currency)} — لا يقلل المتبقي` : `Pending approval: ${fmtMoney(pending, currency)} — does not reduce due`}
                      </div>
                    )}
                    {over > 0 && (
                      <div className="text-[11px] text-emerald-600 dark:text-emerald-400 font-bold mt-0.5">
                        {ar ? `مدفوع زيادة: ${fmtMoney(over, currency)}` : `Overpaid: ${fmtMoney(over, currency)}`}
                      </div>
                    )}
                  </div>

                  {(g.fx_unconverted_currencies?.length || 0) > 0 && (
                    <div className="text-[11px] font-semibold text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/30 rounded-lg p-2">
                      {ar ? `تنبيه: لا يوجد سعر صرف لـ ${g.fx_unconverted_currencies!.join('، ')} — حجوزات هذه العملات غير مشمولة في الإجمالي أعلاه` : `Warning: no FX rate for ${g.fx_unconverted_currencies!.join(', ')} — bookings in those currencies are excluded from the totals above`}
                    </div>
                  )}

                  <div className="flex items-center gap-2 pt-0.5">
                    <button onClick={() => setFolioGroupId(g.id)} className="btn-primary text-xs flex-1 flex items-center justify-center gap-1">
                      <Wallet className="w-3.5 h-3.5" /> {ar ? 'الفوليو والدفع' : 'Folio & Pay'}
                    </button>
                    {canEdit && (
                      <button onClick={() => openEdit(g)} title={ar ? 'تعديل المجموعة' : 'Edit group'}
                        className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-blue-600 hover:border-blue-300 cursor-pointer">
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                    )}
                    {canCreate && (
                      <button onClick={() => onCreateBookingForGroup(g.id)} title={ar ? 'إضافة حجز للمجموعة' : 'Add a booking to this group'}
                        className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-emerald-600 hover:border-emerald-300 cursor-pointer">
                        <Plus className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {totalPages > 1 && (
            <div className="flex items-center justify-center gap-1 pt-1" dir="ltr">
              {Array.from({ length: totalPages }, (_, i) => i + 1).map(p => (
                <button key={p} onClick={() => setPage(p)}
                  className={`min-w-8 px-2 py-1.5 rounded-lg border text-xs font-bold cursor-pointer ${p === page ? 'bg-amber-500 text-slate-950 border-amber-500' : 'bg-white dark:bg-slate-900 hover:border-amber-400'}`}>
                  {p}
                </button>
              ))}
            </div>
          )}
        </>
      )}

      {/* Create Group Modal */}
      {newModal && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-md p-5 space-y-3 shadow-xl">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-sm">{ar ? 'إنشاء مجموعة حجوزات' : 'Create Booking Group'}</h3>
              <button onClick={() => setNewModal(false)} className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <div>
              <label className="label">{ar ? 'اسم المجموعة *' : 'Group Name *'}</label>
              <input type="text" value={name} onChange={e => setName(e.target.value)} className="input" placeholder={ar ? 'مثال: وفد شركة النيل' : 'e.g. Nile Corp Delegation'} />
            </div>
            <div>
              <label className="label">{ar ? 'الشركة / الجهة' : 'Corporate / Agency'}</label>
              <select value={corpId ?? ''} onChange={e => setCorpId(e.target.value ? Number(e.target.value) : null)} className="input">
                <option value="">{ar ? 'بدون شركة' : 'None'}</option>
                {corporateAccounts.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </div>
            <div>
              <label className="label">{ar ? 'هاتف التواصل' : 'Contact Phone'}</label>
              <input type="text" value={phone} onChange={e => setPhone(e.target.value)} className="input" />
            </div>
            <div>
              <label className="label">{ar ? 'ملاحظات' : 'Notes'}</label>
              <textarea value={notes} onChange={e => setNotes(e.target.value)} className="input" rows={2} />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button onClick={() => setNewModal(false)} className="btn-secondary text-xs">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button onClick={createGroup} disabled={saving || !name.trim()} className="btn-primary text-xs">{saving ? '…' : (ar ? 'حفظ' : 'Save')}</button>
            </div>
          </div>
        </div>
      )}

      {/* Edit Group Modal */}
      {editGroup && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-md p-5 space-y-3 shadow-xl text-xs">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-sm">{ar ? `تعديل المجموعة — ${editGroup.group_code}` : `Edit Group — ${editGroup.group_code}`}</h3>
              <button onClick={() => setEditGroup(null)} className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            {editErr && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 font-semibold">{editErr}</div>}
            <div>
              <label className="label">{ar ? 'اسم المجموعة *' : 'Group Name *'}</label>
              <input type="text" value={editName} onChange={e => setEditName(e.target.value)} className="input" />
            </div>
            <div>
              <label className="label">{ar ? 'الشركة / الجهة' : 'Corporate / Agency'}</label>
              <select value={editCorpId} onChange={e => setEditCorpId(e.target.value ? Number(e.target.value) : '')} className="input">
                <option value="">{ar ? 'بدون شركة' : 'None'}</option>
                {corporateAccounts.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="label">{ar ? 'هاتف التواصل' : 'Contact Phone'}</label>
                <input type="text" value={editPhone} onChange={e => setEditPhone(e.target.value)} className="input" />
              </div>
              <div>
                <label className="label">{ar ? 'البريد الإلكتروني' : 'Contact Email'}</label>
                <input type="text" value={editEmail} onChange={e => setEditEmail(e.target.value)} className="input" />
              </div>
            </div>
            <div>
              <label className="label">{ar ? 'ملاحظات' : 'Notes'}</label>
              <textarea value={editNotes} onChange={e => setEditNotes(e.target.value)} className="input" rows={2} />
            </div>
            <p className="text-[11px] text-slate-500">{ar ? 'حالة المجموعة تُحسب تلقائياً من حجوزاتها (مؤكدة → مقيمة → غادرت) ولا تُكتب يدوياً.' : 'The group status is derived automatically from its bookings (confirmed → checked in → checked out), never typed in by hand.'}</p>
            <div className="flex justify-end gap-2 pt-2">
              <button onClick={() => setEditGroup(null)} className="btn-secondary text-xs">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button onClick={saveEdit} disabled={editBusy} className="btn-primary text-xs">{editBusy ? '…' : (ar ? 'حفظ التعديلات' : 'Save Changes')}</button>
            </div>
          </div>
        </div>
      )}

      {/* Quick Group Booking */}
      {quickModal && (
        <QuickGroupBookingModal
          lang={lang}
          currency={currency}
          roomTypes={roomTypes}
          ratePlans={ratePlans}
          bookingSources={bookingSources}
          corporateAccounts={corporateAccounts}
          onClose={() => setQuickModal(false)}
          onCreated={(gid) => { setQuickModal(false); loadGroups(); onRefresh(); setFolioGroupId(gid); }}
        />
      )}

      {/* Group Folio (master bill + operations) */}
      {folioGroupId !== null && (
        <GroupFolioModal
          lang={lang}
          currency={currency}
          property={property}
          groupId={folioGroupId}
          user={user}
          containers={containers}
          onClose={() => setFolioGroupId(null)}
          onOpenBooking={onOpenBooking}
          onRefresh={() => { loadGroups(); onRefresh(); }}
        />
      )}
    </div>
  );
};
