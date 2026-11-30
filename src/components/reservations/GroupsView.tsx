import React, { useState } from 'react';
import { Layers, Plus, Users, BedDouble, Calendar, Building2, Eye, X, FolderOpen } from 'lucide-react';
import type { Lang, UserSession } from '../../types';
import { apiFetch } from '../../lib/api';
import { fmtMoney } from '../../i18n';
import { BOOKING_STATUS_META, type BookingRow } from './BookingCard';

export interface GroupRow {
  id: number;
  group_code: string;
  group_name: string;
  status: string;
  corporate_name?: string;
  leader_name?: string;
  bookings_count: number;
  stays_count: number;
  total_guests?: number;
  min_check_in?: string;
  max_check_out?: string;
  total_amount?: number;
  paid_amount?: number;
  /** Bookings in these currencies were excluded from the totals above — no stored FX rate. */
  fx_unconverted?: number;
  fx_unconverted_currencies?: string[];
  notes?: string;
  created_at: string;
}

interface GroupsViewProps {
  lang: Lang;
  currency: string;
  groups: GroupRow[];
  corporateAccounts: Array<{ id: number; name: string }>;
  user: UserSession;
  onRefresh: () => void;
  onOpenBooking: (bookingId: number) => void;
  onCreateBookingForGroup: (groupId: number) => void;
}

export const GroupsView: React.FC<GroupsViewProps> = ({
  lang, currency, groups, corporateAccounts, user, onRefresh, onOpenBooking, onCreateBookingForGroup
}) => {
  const ar = lang === 'ar';
  const canCreate = user.permissions.includes('reservations.create');

  const [newModal, setNewModal] = useState(false);
  const [name, setName] = useState('');
  const [corpId, setCorpId] = useState<number | null>(null);
  const [phone, setPhone] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);

  const [detailGroup, setDetailGroup] = useState<{ group: GroupRow; bookings: BookingRow[] } | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const openGroup = async (g: GroupRow) => {
    setDetailLoading(true);
    try {
      const res = await apiFetch<{ group: GroupRow; bookings: BookingRow[] }>(`/api/reservations/groups/${g.id}`);
      setDetailGroup(res);
    } catch { /* ignore */ } finally {
      setDetailLoading(false);
    }
  };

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
      onRefresh();
    } catch (e: unknown) {
      alert((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs text-slate-500">
          {ar ? `إجمالي المجموعات: ${groups.length}` : `Total Groups: ${groups.length}`}
        </div>
        {canCreate && (
          <button onClick={() => setNewModal(true)} className="btn-primary text-xs flex items-center gap-1.5">
            <Plus className="w-4 h-4" /> {ar ? 'مجموعة جديدة' : 'New Group'}
          </button>
        )}
      </div>

      {groups.length === 0 ? (
        <div className="card p-12 text-center text-xs text-slate-500">
          <FolderOpen className="w-10 h-10 mx-auto mb-2 text-slate-300" />
          {ar ? 'لا توجد مجموعات حجوزات حتى الآن' : 'No booking groups yet'}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {groups.map(g => {
            const total = g.total_amount || 0;
            const paid = g.paid_amount || 0;
            const due = Math.max(0, total - paid);
            return (
              <div key={g.id} className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 space-y-3 shadow-sm hover:shadow-md transition-all">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="font-bold text-sm text-slate-900 dark:text-white flex items-center gap-1.5">
                      <Layers className="w-4 h-4 text-indigo-500" /> {g.group_name}
                    </div>
                    <div className="text-[11px] font-mono text-slate-500 mt-0.5">{g.group_code}</div>
                  </div>
                  <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-indigo-50 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300">
                    {g.status}
                  </span>
                </div>

                {g.corporate_name && (
                  <div className="text-xs text-slate-600 dark:text-slate-300 flex items-center gap-1.5">
                    <Building2 className="w-3.5 h-3.5 text-slate-400" /> {g.corporate_name}
                  </div>
                )}

                <div className="grid grid-cols-3 gap-2 text-center text-[11px] bg-slate-50 dark:bg-slate-800/50 rounded-xl p-2">
                  <div><div className="text-slate-400">{ar ? 'الحجوزات' : 'Bookings'}</div><div className="font-bold">{g.bookings_count}</div></div>
                  <div><div className="text-slate-400">{ar ? 'الغرف' : 'Rooms'}</div><div className="font-bold flex items-center justify-center gap-1"><BedDouble className="w-3 h-3" /> {g.stays_count}</div></div>
                  <div><div className="text-slate-400">{ar ? 'النزلاء' : 'Guests'}</div><div className="font-bold flex items-center justify-center gap-1"><Users className="w-3 h-3" /> {g.total_guests || 0}</div></div>
                </div>

                {(g.min_check_in || g.max_check_out) && (
                  <div className="text-[11px] text-slate-500 flex items-center gap-1.5">
                    <Calendar className="w-3.5 h-3.5" /> {g.min_check_in || '—'} → {g.max_check_out || '—'}
                  </div>
                )}

                <div className="grid grid-cols-3 gap-1.5 text-center text-[11px] pt-2 border-t border-slate-100 dark:border-slate-800">
                  <div><div className="text-slate-400">{ar ? 'الإجمالي' : 'Total'}</div><div className="font-bold">{fmtMoney(total, currency)}</div></div>
                  <div><div className="text-slate-400">{ar ? 'المدفوع' : 'Paid'}</div><div className="font-bold text-emerald-600">{fmtMoney(paid, currency)}</div></div>
                  <div><div className="text-slate-400">{ar ? 'المتبقي' : 'Due'}</div><div className={`font-bold ${due > 0 ? 'text-rose-600' : 'text-emerald-600'}`}>{fmtMoney(due, currency)}</div></div>
                </div>
                {(g.fx_unconverted_currencies?.length || 0) > 0 && (
                  <div className="text-[11px] font-semibold text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/30 rounded-lg p-2">
                    {ar ? `تنبيه: لا يوجد سعر صرف لـ ${g.fx_unconverted_currencies!.join('، ')} — حجوزات هذه العملات غير مشمولة في الإجمالي أعلاه` : `Warning: no FX rate for ${g.fx_unconverted_currencies!.join(', ')} — bookings in those currencies are excluded from the totals above`}
                  </div>
                )}

                <div className="flex items-center justify-between gap-2 pt-1">
                  <button onClick={() => openGroup(g)} className="btn-secondary text-xs flex-1 flex items-center justify-center gap-1">
                    <Eye className="w-3.5 h-3.5" /> {ar ? 'عرض الحجوزات' : 'View Bookings'}
                  </button>
                  {canCreate && (
                    <button onClick={() => onCreateBookingForGroup(g.id)} className="btn-primary text-xs flex items-center gap-1">
                      <Plus className="w-3.5 h-3.5" /> {ar ? 'حجز' : 'Book'}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Create Group Modal */}
      {newModal && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-md p-5 space-y-3 shadow-xl">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-sm">{ar ? 'إنشاء مجموعة حجوزات' : 'Create Booking Group'}</h3>
              <button onClick={() => setNewModal(false)} className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800"><X className="w-4 h-4" /></button>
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

      {/* Group Details Drawer */}
      {(detailGroup || detailLoading) && (
        <div className="fixed inset-0 bg-black/50 z-50 flex justify-end">
          <div className="bg-white dark:bg-slate-900 w-full max-w-xl h-full flex flex-col shadow-2xl border-s border-slate-200 dark:border-slate-800">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <div>
                <h3 className="font-bold text-base">{detailGroup?.group.group_name || '...'}</h3>
                <div className="text-xs text-slate-500 font-mono">{detailGroup?.group.group_code}</div>
              </div>
              <button onClick={() => setDetailGroup(null)} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"><X className="w-5 h-5" /></button>
            </div>
            <div className="p-5 overflow-y-auto flex-1 space-y-3">
              {detailLoading ? (
                <div className="text-center text-xs text-slate-500 py-8">{ar ? 'جاري التحميل...' : 'Loading...'}</div>
              ) : detailGroup && detailGroup.bookings.length === 0 ? (
                <div className="text-center text-xs text-slate-500 py-8">{ar ? 'لا توجد حجوزات داخل هذه المجموعة' : 'No bookings in this group'}</div>
              ) : (
                detailGroup?.bookings.map(b => {
                  const sm = BOOKING_STATUS_META[b.status] || BOOKING_STATUS_META.CONFIRMED;
                  return (
                    <div key={b.id} className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 text-xs">
                      <div>
                        <div className="font-bold flex items-center gap-2">
                          <span>{b.full_name_ar || b.full_name}</span>
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${sm.cls}`}>{ar ? sm.ar : sm.en}</span>
                        </div>
                        <div className="text-slate-500 mt-0.5">
                          {b.booking_number} • {b.stays.map(s => `#${s.room_number}`).join(', ')}
                        </div>
                      </div>
                      <div className="flex items-center gap-3">
                        <div className="text-end">
                          <div className="font-bold">{fmtMoney(b.financials.balanceDue, currency)}</div>
                          <div className="text-[10px] text-slate-400">{ar ? 'المتبقي' : 'Due'}</div>
                        </div>
                        <button onClick={() => { setDetailGroup(null); onOpenBooking(b.id); }} className="btn-xs bg-blue-600 text-white">
                          {ar ? 'فتح' : 'Open'}
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
