import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Bell, Check, Monitor, RotateCcw, Smartphone } from 'lucide-react';
import type { Lang } from '../types';
import { btnGhost, btnNavy, errMessage } from './HrShared';
import { Pagination, paginate, usePagination } from './Pagination';
import { relativeTime } from '../lib/notifications';
import {
  CHANNEL_LABELS,
  getRoutingRules,
  listAdminDevices,
  saveRoutingRules,
  type AdminDevice,
  type RoutingChannel,
  type RoutingRule
} from '../lib/pushClient';

/**
 * Notification routing panel — Settings → Notifications tab
 * (notifications.manage only; the tab itself is hidden otherwise).
 *
 * Matrix: rows = notification types (Arabic label from GET /routing,
 * local fallback labels below), columns = the four routable roles,
 * each cell a select (bell only / phone push / both). Grouped by
 * category with a category filter so the page stays calm, paginated
 * at 8 rows per page so the tab fits one screen with no scrolling.
 * Save + reset-to-saved (re-fetch) + success message. The read-only
 * "user devices" table lives on a second sub-tab, not below the
 * matrix.
 *
 * The channel enum ('bell' | 'push' | 'both') comes from the backend
 * migration 038 CHECK constraint; a (type, role) pair the server
 * does not return defaults to 'bell' (the backend's own fallback).
 */

const ROLES: Array<{ code: string; labelAr: string; labelEn: string }> = [
  { code: 'SYSTEM_ADMIN', labelAr: 'مدير النظام', labelEn: 'System admin' },
  { code: 'HOTEL_MANAGER', labelAr: 'مدير الفندق', labelEn: 'Hotel manager' },
  { code: 'FRONT_DESK_MANAGER', labelAr: 'مدير الاستقبال', labelEn: 'Front desk manager' },
  { code: 'RECEPTIONIST', labelAr: 'موظف استقبال', labelEn: 'Receptionist' }
];

/** Fallback Arabic labels / categories if the server sends none. */
const TYPE_FALLBACK: Record<string, { ar: string; en: string; cat: string }> = {
  APPROVAL_PENDING: { ar: 'اعتماد معلّق', en: 'Approval pending', cat: 'approvals' },
  APPROVAL_DECIDED: { ar: 'قرار اعتماد', en: 'Approval decided', cat: 'approvals' },
  APPROVAL: { ar: 'اعتماد', en: 'Approval', cat: 'approvals' },
  EXCHANGE_AWAITING_APPROVAL: { ar: 'صرافة بانتظار الاعتماد', en: 'Exchange awaiting approval', cat: 'approvals' },
  EXPENSE_AWAITING_APPROVAL: { ar: 'مصروف بانتظار الاعتماد', en: 'Expense awaiting approval', cat: 'approvals' },
  COLLECTION_DUE_TODAY: { ar: 'تحصيل مستحق اليوم', en: 'Collection due today', cat: 'collection' },
  COLLECTION_OVERDUE: { ar: 'تحصيل متأخر', en: 'Collection overdue', cat: 'collection' },
  DEPOSIT_UNPAID: { ar: 'عربون غير مدفوع', en: 'Deposit unpaid', cat: 'collection' },
  CHECKED_OUT_WITH_BALANCE: { ar: 'غادر وعليه رصيد', en: 'Checked out with balance', cat: 'collection' },
  OVERDUE_CHECKOUT: { ar: 'تأخر في المغادرة', en: 'Overdue checkout', cat: 'collection' },
  SHIFT_HANDOVER_SUBMITTED: { ar: 'تسليم وردية', en: 'Shift handover submitted', cat: 'shifts' },
  SHIFT_OPENED: { ar: 'فتح وردية', en: 'Shift opened', cat: 'shifts' },
  SHIFT_CLOSED: { ar: 'إغلاق وردية', en: 'Shift closed', cat: 'shifts' },
  SHIFT_RECEIVED: { ar: 'استلام وردية', en: 'Shift received', cat: 'shifts' },
  CASH_SHORTAGE: { ar: 'عجز في الصندوق', en: 'Cash shortage', cat: 'money' },
  FX_STALE: { ar: 'سعر صرف قديم', en: 'Stale FX rate', cat: 'money' },
  ARRIVALS_TODAY: { ar: 'وصول اليوم', en: 'Arrivals today', cat: 'rooms' },
  DEPARTURES_TODAY: { ar: 'مغادرة اليوم', en: 'Departures today', cat: 'rooms' },
  NEW_BOOKING: { ar: 'حجز جديد', en: 'New booking', cat: 'rooms' },
  ROOM_READY_CLEANING: { ar: 'غرفة جاهزة بعد التنظيف', en: 'Room ready after cleaning', cat: 'rooms' },
  NO_SHOW: { ar: 'عدم حضور', en: 'No-show', cat: 'rooms' },
  RESERVATION: { ar: 'حجز', en: 'Reservation', cat: 'rooms' },
  HOUSEKEEPING: { ar: 'نظافة', en: 'Housekeeping', cat: 'rooms' },
  ADVANCE_REQUESTED: { ar: 'طلب سلفة', en: 'Advance requested', cat: 'hr' },
  ADVANCE_DECIDED: { ar: 'قرار سلفة', en: 'Advance decided', cat: 'hr' },
  PAYROLL_AWAITING_APPROVAL: { ar: 'مسير راتب بانتظار الاعتماد', en: 'Payroll awaiting approval', cat: 'hr' },
  PAYROLL_APPROVED: { ar: 'اعتماد مسير راتب', en: 'Payroll approved', cat: 'hr' },
  PAYROLL_PAID: { ar: 'صرف راتب', en: 'Payroll paid', cat: 'hr' },
  PAYROLL_REJECTED: { ar: 'رفض مسير راتب', en: 'Payroll rejected', cat: 'hr' },
  LEAVE_REQUESTED: { ar: 'طلب إجازة', en: 'Leave requested', cat: 'hr' },
  LEAVE_DECIDED: { ar: 'قرار إجازة', en: 'Leave decided', cat: 'hr' },
  HR_ATTENDANCE_MISSING_CHECKOUT: { ar: 'انصراف ناقص', en: 'Missing checkout', cat: 'hr' },
  PENDING_AGING_TIER1: { ar: 'تذكير بمعاملة معلّقة', en: 'Pending transaction reminder', cat: 'approvals' },
  PENDING_AGING_TIER2: { ar: 'تصعيد معاملة معلّقة', en: 'Pending transaction escalation', cat: 'approvals' },
  TENTATIVE_DEADLINE_WARNING: { ar: 'تحذير انتهاء مهلة تأكيد حجز قيد الانتظار', en: 'Tentative booking deadline warning', cat: 'rooms' },
  TENTATIVE_EXPIRED: { ar: 'انتهاء مهلة تأكيد حجز قيد الانتظار', en: 'Tentative booking deadline expired', cat: 'rooms' },
  LOW_STOCK: { ar: 'مخزون منخفض', en: 'Low stock', cat: 'stock' },
  INVENTORY: { ar: 'مخزون', en: 'Inventory', cat: 'stock' },
  SYSTEM: { ar: 'النظام', en: 'System', cat: 'system' }
};

const CATEGORY_LABELS: Record<string, { ar: string; en: string }> = {
  approvals: { ar: 'الموافقات', en: 'Approvals' },
  collection: { ar: 'التحصيل', en: 'Collection' },
  shifts: { ar: 'الورديات', en: 'Shifts' },
  money: { ar: 'المال', en: 'Money' },
  rooms: { ar: 'الغرف والحجوزات', en: 'Rooms & bookings' },
  hr: { ar: 'الموارد البشرية', en: 'Human resources' },
  stock: { ar: 'المخزون', en: 'Stock' },
  system: { ar: 'النظام', en: 'System' }
};

interface TypeRow {
  type: string;
  labelAr: string;
  labelEn: string;
  category: string;
  categoryAr: string;
}

function buildTypeRows(rules: RoutingRule[]): TypeRow[] {
  const byType = new Map<string, TypeRow>();
  for (const r of rules) {
    if (!r.type || byType.has(r.type)) continue;
    const fb = TYPE_FALLBACK[r.type];
    const category = r.category || fb?.cat || 'system';
    byType.set(r.type, {
      type: r.type,
      labelAr: r.labelAr && r.labelAr !== r.type ? r.labelAr : fb?.ar || r.type,
      labelEn: r.labelEn && r.labelEn !== r.type ? r.labelEn : fb?.en || r.type,
      category,
      categoryAr: r.categoryAr || CATEGORY_LABELS[category]?.ar || category
    });
  }
  return [...byType.values()];
}

function buildChannelMap(rules: RoutingRule[]): Record<string, RoutingChannel> {
  const map: Record<string, RoutingChannel> = {};
  for (const r of rules) {
    if (r.type && r.roleCode) map[`${r.type}|${r.roleCode}`] = r.channel;
  }
  return map;
}

const DEVICES_PER_PAGE = 8;
// Routing matrix rows per page: 8 rows fit the 1366×768 viewport
// with the card header + filter + pagination and no scrolling.
const TYPES_PER_PAGE = 8;

export const NotificationRoutingPanel: React.FC<{ lang: Lang }> = ({ lang }) => {
  const ar = lang === 'ar';
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);
  const [typeRows, setTypeRows] = useState<TypeRow[]>([]);
  const [channels, setChannels] = useState<Record<string, RoutingChannel>>({});
  const [savedChannels, setSavedChannels] = useState<Record<string, RoutingChannel>>({});
  // Every role the server returns for the matrix (the 4 displayed
  // ones first, then any others). PUT replaces the whole property
  // matrix server-side, so saving must send the other roles' loaded
  // values too — otherwise their rows would be wiped.
  const [allRoleCodes, setAllRoleCodes] = useState<string[]>(ROLES.map((r) => r.code));
  const [category, setCategory] = useState('ALL');
  const [adminDevices, setAdminDevices] = useState<AdminDevice[]>([]);
  // Sub-tabs inside the Notifications settings tab: the devices
  // table used to sit below the matrix and pushed the page past one
  // screen — it now lives on its own sub-tab.
  const [subTab, setSubTab] = useState<'routing' | 'devices'>('routing');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [rules, devices] = await Promise.all([getRoutingRules(), listAdminDevices()]);
      setTypeRows(buildTypeRows(rules));
      const map = buildChannelMap(rules);
      setChannels(map);
      setSavedChannels(map);
      const seenRoles = [...new Set(rules.map((r) => r.roleCode).filter(Boolean))];
      const ordered = [
        ...ROLES.map((r) => r.code).filter((c) => seenRoles.includes(c)),
        ...seenRoles.filter((c) => !ROLES.some((r) => r.code === c))
      ];
      setAllRoleCodes(ordered.length > 0 ? ordered : ROLES.map((r) => r.code));
      setAdminDevices(devices);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const dirty = useMemo(() => JSON.stringify(channels) !== JSON.stringify(savedChannels), [channels, savedChannels]);

  const categories = useMemo(() => {
    const seen = new Map<string, string>();
    for (const t of typeRows) if (!seen.has(t.category)) seen.set(t.category, t.categoryAr);
    return [...seen.entries()];
  }, [typeRows]);

  const visibleTypes = category === 'ALL' ? typeRows : typeRows.filter((t) => t.category === category);
  const typePager = usePagination(visibleTypes.length, TYPES_PER_PAGE, `${category}-${typeRows.length}`);
  const pageTypes = paginate(visibleTypes, typePager.page, TYPES_PER_PAGE);

  const setChannel = (type: string, roleCode: string, channel: RoutingChannel) => {
    setChannels((prev) => ({ ...prev, [`${type}|${roleCode}`]: channel }));
  };

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      // All loaded roles (not just the 4 displayed): PUT replaces the
      // whole matrix, so the undisplayed roles keep their loaded values.
      const rules = typeRows.flatMap((t) =>
        allRoleCodes.map((roleCode) => ({ type: t.type, roleCode, channel: channels[`${t.type}|${roleCode}`] || 'bell' as RoutingChannel }))
      );
      await saveRoutingRules(rules);
      setSavedChannels({ ...channels });
      setNotice(ar ? 'تم حفظ قواعد التوجيه — تسري فورًا على الإشعارات الجديدة.' : 'Routing rules saved — they apply to new notifications immediately.');
      setTimeout(() => setNotice(''), 6000);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setSaving(false);
    }
  };

  // Reset = discard unsaved edits and reload the saved matrix from
  // the server. (There is no server "restore factory defaults"
  // endpoint in the contract; the saved matrix IS the default matrix
  // seeded by migration 038 unless someone changed it.)
  const reset = async () => {
    await load();
    setNotice(ar ? 'تمت إعادة تحميل القواعد المحفوظة — أي تعديل غير محفوظ أُلغي.' : 'Saved rules reloaded — unsaved edits discarded.');
    setTimeout(() => setNotice(''), 6000);
  };

  const devPager = usePagination(adminDevices.length, DEVICES_PER_PAGE, adminDevices.length);
  const pageDevices = paginate(adminDevices, devPager.page, DEVICES_PER_PAGE);

  if (loading) return <div className="text-sm text-slate-500">{ar ? 'جاري تحميل قواعد التوجيه...' : 'Loading routing rules...'}</div>;

  return (
    <div className="space-y-4">
      {notice && (
        <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300 text-xs font-semibold flex items-center gap-2">
          <Check className="w-4 h-4" /> {notice}
        </div>
      )}
      {error && <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 text-xs font-semibold">{error}</div>}

      {/* Sub-tabs: routing matrix | user devices */}
      <div className="flex items-center gap-1 shrink-0">
        <button
          onClick={() => setSubTab('routing')}
          className={`px-3 py-1.5 rounded-lg text-xs font-bold ${subTab === 'routing' ? 'bg-[#0d2a45] text-amber-400' : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'}`}
        >
          {ar ? 'التوجيه' : 'Routing'}
        </button>
        <button
          onClick={() => setSubTab('devices')}
          className={`px-3 py-1.5 rounded-lg text-xs font-bold ${subTab === 'devices' ? 'bg-[#0d2a45] text-amber-400' : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'}`}
        >
          {ar ? 'أجهزة المستخدمين' : 'User devices'}
          {adminDevices.length > 0 && <span className="ms-1 text-[10px] opacity-70">({adminDevices.length})</span>}
        </button>
      </div>

      {/* Routing matrix */}
      {subTab === 'routing' && (
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
          <h2 className="font-extrabold text-sm flex items-center gap-2">
            <Bell className="w-4 h-4 text-amber-500" />
            {ar ? 'توجيه الإشعارات — من يصله ماذا، وعلى الهاتف أم الجرس؟' : 'Notification routing — who gets what, bell or phone?'}
          </h2>
          <div className="flex items-center gap-1.5">
            <button onClick={reset} className={`${btnGhost} flex items-center gap-1`}>
              <RotateCcw className="w-3.5 h-3.5" />
              {ar ? 'إعادة للافتراضي' : 'Reset to default'}
            </button>
            <button onClick={save} disabled={saving || !dirty} className={btnNavy}>
              {saving ? '...' : ar ? 'حفظ القواعد' : 'Save rules'}
            </button>
          </div>
        </div>
        <p className="text-[11px] text-slate-500 mb-2">
          {ar
            ? '«جرس فقط» يظهر الإشعار داخل النظام، «دفع للهاتف» يرسله لهاتف الموظف فقط، «كلاهما» يظهره في المكانين. التوجيه حسب الدور: كل موظف تصله إشعارات دوره فقط، وعلى أجهزته المفعّلة.'
            : '“Bell only” shows the notification inside the system, “Phone push” sends it to the employee’s phone only, “Both” does both. Routing is per role: each employee gets only their role’s notifications, on their enabled devices.'}
        </p>
        <div className="flex flex-wrap items-center gap-1.5 mb-2">
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-bold text-slate-600 dark:text-slate-300"
          >
            <option value="ALL">{ar ? 'كل الفئات' : 'All categories'}</option>
            {categories.map(([key, label]) => (
              <option key={key} value={key}>
                {ar ? label : CATEGORY_LABELS[key]?.en || key}
              </option>
            ))}
          </select>
          <span className="text-[11px] text-slate-400 font-semibold">
            {ar ? `${visibleTypes.length} نوع إشعار` : `${visibleTypes.length} notification type(s)`}
            {dirty ? ` • ${ar ? 'توجد تعديلات غير محفوظة' : 'unsaved changes'}` : ''}
          </span>
        </div>

        {visibleTypes.length === 0 ? (
          <p className="text-xs text-slate-500 py-4 text-center">{ar ? 'لا توجد أنواع إشعارات في هذه الفئة.' : 'No notification types in this category.'}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-700 text-slate-500">
                  <th className="text-start py-1.5 pe-2 font-bold">{ar ? 'نوع الإشعار' : 'Notification type'}</th>
                  {ROLES.map((r) => (
                    <th key={r.code} className="text-start py-1.5 px-2 font-bold whitespace-nowrap">
                      {ar ? r.labelAr : r.labelEn}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {pageTypes.map((t) => (
                  <tr key={t.type} className="border-b border-slate-100 dark:border-slate-800 last:border-0">
                    <td className="py-1 pe-2 font-bold whitespace-nowrap">{ar ? t.labelAr : t.labelEn}</td>
                    {ROLES.map((r) => (
                      <td key={r.code} className="py-1 px-2">
                        <select
                          value={channels[`${t.type}|${r.code}`] || 'bell'}
                          onChange={(e) => setChannel(t.type, r.code, e.target.value as RoutingChannel)}
                          className="w-full min-w-28 px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-bold"
                          aria-label={`${t.labelAr} — ${r.labelAr}`}
                        >
                          {(Object.keys(CHANNEL_LABELS) as RoutingChannel[]).map((c) => (
                            <option key={c} value={c}>
                              {ar ? CHANNEL_LABELS[c].ar : CHANNEL_LABELS[c].en}
                            </option>
                          ))}
                        </select>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {visibleTypes.length > 0 && (
          <Pagination page={typePager.page} totalPages={typePager.totalPages} onPage={typePager.setPage} total={visibleTypes.length} perPage={TYPES_PER_PAGE} lang={lang} />
        )}
      </div>
      )}

      {/* User devices — read-only */}
      {subTab === 'devices' && (
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3">
        <h2 className="font-extrabold text-sm mb-1">{ar ? 'أجهزة المستخدمين' : 'User devices'}</h2>
        <p className="text-[11px] text-slate-500 mb-2">
          {ar
            ? 'عرض فقط — لمعرفة أي هاتف أو كمبيوتر يستقبل إشعارات كل مستخدم. التفعيل والإيقاف والحذف من صفحة «أجهزتي» الخاصة بكل مستخدم.'
            : 'Read-only — see which phone or computer receives each user’s notifications. Enabling, disabling and deleting happen on each user’s own “My devices” page.'}
        </p>
        {adminDevices.length === 0 ? (
          <p className="text-xs text-slate-500 py-4 text-center">{ar ? 'لا توجد أجهزة مسجلة بعد — لم يفعّل أي مستخدم إشعارات الهاتف.' : 'No devices registered yet — no user has enabled phone notifications.'}</p>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-700 text-slate-500">
                    <th className="text-start py-1.5 pe-2 font-bold">{ar ? 'المستخدم' : 'User'}</th>
                    <th className="text-start py-1.5 px-2 font-bold">{ar ? 'الجهاز' : 'Device'}</th>
                    <th className="text-start py-1.5 px-2 font-bold">{ar ? 'النوع' : 'Type'}</th>
                    <th className="text-start py-1.5 px-2 font-bold">{ar ? 'المتصفح' : 'Browser'}</th>
                    <th className="text-start py-1.5 px-2 font-bold">{ar ? 'مفعّل' : 'Enabled'}</th>
                    <th className="text-start py-1.5 px-2 font-bold">{ar ? 'آخر نشاط' : 'Last active'}</th>
                  </tr>
                </thead>
                <tbody>
                  {pageDevices.map((d) => (
                    <tr key={d.id} className="border-b border-slate-100 dark:border-slate-800 last:border-0">
                      <td className="py-1 pe-2 font-bold whitespace-nowrap">{d.userName || d.username || '—'}</td>
                      <td className="py-1 px-2 font-semibold flex items-center gap-1.5 whitespace-nowrap">
                        {d.deviceType === 'phone' ? <Smartphone className="w-3.5 h-3.5 text-slate-400" /> : <Monitor className="w-3.5 h-3.5 text-slate-400" />}
                        {d.deviceName || '—'}
                      </td>
                      <td className="py-1 px-2 text-slate-500 whitespace-nowrap">
                        {d.deviceType === 'phone' ? (ar ? 'تليفون' : 'Phone') : d.deviceType === 'computer' ? (ar ? 'كمبيوتر' : 'Computer') : '—'}
                      </td>
                      <td className="py-1 px-2 text-slate-500 whitespace-nowrap">{d.browser || '—'}</td>
                      <td className="py-1 px-2">
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${d.enabled ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300' : 'bg-slate-100 text-slate-500 dark:bg-slate-800'}`}>
                          {d.enabled ? (ar ? 'مفعّل' : 'Enabled') : (ar ? 'متوقف' : 'Disabled')}
                        </span>
                      </td>
                      <td className="py-1 px-2 text-slate-500 whitespace-nowrap">{d.lastUsedAt ? relativeTime(d.lastUsedAt, lang) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pagination page={devPager.page} totalPages={devPager.totalPages} onPage={devPager.setPage} total={adminDevices.length} perPage={DEVICES_PER_PAGE} lang={lang} />
          </>
        )}
      </div>
      )}
    </div>
  );
};
