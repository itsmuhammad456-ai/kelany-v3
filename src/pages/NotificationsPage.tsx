import React, { useCallback, useEffect, useState } from 'react';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import { Bell, Check, MailOpen, RefreshCw, ChevronDown, ChevronUp, ArrowUpLeft, Smartphone } from 'lucide-react';
import type { Lang, RouteKey, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import {
  CATEGORY_GROUPS,
  groupOfCategory,
  markAllNotificationsRead,
  markNotificationRead,
  markNotificationUnread,
  notificationsStore,
  relativeTime,
  runNotificationDigests,
  severityMeta,
  type NotificationItem
} from '../lib/notifications';
import { Pagination, usePagination, useViewportPerPage } from '../components/Pagination';
import { openAssistantWithQuestion } from '../lib/assistant';

/**
 * Notification Center (/notifications) — the calm list.
 * One slim filter bar (All / Unread / Needs action + category group),
 * sections in order Needs action → Today → Earlier (Needs action
 * expanded by default; Today expands when there is nothing needing
 * action; Earlier starts collapsed), numbered pagination, one primary
 * action per row (Open) and one bulk action (Mark all read).
 * No per-row delete in v1 — money events keep their audit trail.
 * No scrolling: a fixed number of rows per page, sized to the viewport.
 */

type FilterTab = 'ALL' | 'UNREAD' | 'NEEDS_ACTION';

const TABS: Array<{ key: FilterTab; labelAr: string; labelEn: string }> = [
  { key: 'ALL', labelAr: 'الكل', labelEn: 'All' },
  { key: 'UNREAD', labelAr: 'غير المقروء', labelEn: 'Unread' },
  { key: 'NEEDS_ACTION', labelAr: 'يحتاج إجراءً', labelEn: 'Needs action' }
];

function hotelToday(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export const NotificationsPage: React.FC<{
  lang: Lang;
  user: UserSession;
  onNavigate: (r: RouteKey) => void;
}> = ({ lang, user: _user, onNavigate }) => {
  const ar = lang === 'ar';
  const [tab, setTab] = useState<FilterTab>('ALL');
  const [group, setGroup] = useState<string>('ALL');
  const [rows, setRows] = useState<NotificationItem[]>([]);
  const [total, setTotal] = useState(0);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const perPage = useViewportPerPage(5, 6, 4);
  const resetKey = `${tab}|${group}|${perPage}`;
  const pager = usePagination(total, perPage, resetKey);
  const [needsOpen, setNeedsOpen] = useState(true);
  const [todayOpen, setTodayOpen] = useState(false);
  const [earlierOpen, setEarlierOpen] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const q = new URLSearchParams();
      q.set('limit', String(perPage));
      q.set('offset', String((pager.page - 1) * perPage));
      if (tab === 'UNREAD') q.set('unreadOnly', '1');
      if (tab === 'NEEDS_ACTION') {
        q.set('unreadOnly', '1');
        q.set('severity', 'error,warning');
      }
      if (group !== 'ALL') q.set('category', CATEGORY_GROUPS[group].categories.join(','));
      const data = await apiFetch<{ notifications: NotificationItem[]; total: number; unreadCount: number }>(
        `/api/notifications?${q.toString()}`
      );
      setRows(data.notifications || []);
      setTotal(data.total ?? 0);
      setUnreadCount(data.unreadCount ?? 0);
      // Section defaults follow the content: Needs action expanded by
      // default; Today expands when nothing needs action.
      const needs = (data.notifications || []).filter((n) => !n.is_read && (n.severity === 'error' || n.severity === 'warning'));
      setTodayOpen(needs.length === 0);
    } catch {
      setRows([]);
    } finally {
      setLoading(false);
    }
  }, [tab, group, pager.page, perPage]);

  useEffect(() => {
    load();
  }, [load]);

  // Running the digest checks when the center opens keeps the list
  // fresh without a scheduler (idempotent — no duplicate rows).
  useEffect(() => {
    let cancelled = false;
    runNotificationDigests().then((created) => {
      if (!cancelled && created.length > 0) {
        notificationsStore.resync();
        load();
      }
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refresh = async () => {
    setRefreshing(true);
    await runNotificationDigests();
    await load();
    await notificationsStore.resync();
    setRefreshing(false);
  };

  const markAllRead = async () => {
    await markAllNotificationsRead();
    await load();
  };

  const openRow = async (n: NotificationItem) => {
    if (!n.is_read) {
      try {
        await markNotificationRead(n.id);
      } catch {
        // ignore — navigation still happens
      }
    }
    if (n.link_route === '/assistant') {
      // Morning briefing: open the assistant and ask the briefing
      // question once, instead of navigating.
      openAssistantWithQuestion('إيه أخبار النهاردة؟');
      load();
      return;
    }
    if (n.link_route) {
      const route = n.link_route.replace('/', '') as RouteKey;
      if (route) onNavigate(route);
    }
    load();
  };

  const toggleRead = async (n: NotificationItem) => {
    try {
      if (n.is_read) await markNotificationUnread(n.id);
      else await markNotificationRead(n.id);
    } catch {
      // ignore
    }
    load();
  };

  const today = hotelToday();
  const needsAction = rows.filter((n) => !n.is_read && (n.severity === 'error' || n.severity === 'warning'));
  const todayRows = rows.filter((n) => n.created_at.slice(0, 10) === today && !needsAction.includes(n));
  const earlierRows = rows.filter((n) => n.created_at.slice(0, 10) !== today && !needsAction.includes(n));
  const sections: Array<{ key: string; titleAr: string; titleEn: string; items: NotificationItem[]; open: boolean; setOpen: (v: boolean) => void }> = [
    { key: 'needs', titleAr: 'يحتاج إجراءً', titleEn: 'Needs action', items: needsAction, open: needsOpen, setOpen: setNeedsOpen },
    { key: 'today', titleAr: 'اليوم', titleEn: 'Today', items: todayRows, open: todayOpen, setOpen: setTodayOpen },
    { key: 'earlier', titleAr: 'سابقاً', titleEn: 'Earlier', items: earlierRows, open: earlierOpen, setOpen: setEarlierOpen }
  ];

  const renderRow = (n: NotificationItem) => {
    const sev = severityMeta(n.severity);
    const groupKey = groupOfCategory(n.category);
    return (
      <div
        key={n.id}
        className={`flex items-start gap-2.5 px-3 py-1.5 rounded-xl border ${
          !n.is_read
            ? 'bg-amber-50/50 dark:bg-amber-950/20 border-amber-200/60 dark:border-amber-900/40'
            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800'
        }`}
      >
        <span className={`mt-1.5 w-2.5 h-2.5 rounded-full shrink-0 ${sev.dot}`} title={ar ? sev.labelAr : sev.labelEn} />
        <div className="flex-1 min-w-0">
          <div className="flex items-baseline gap-2">
            <span className={`text-xs font-bold truncate ${!n.is_read ? '' : 'text-slate-700 dark:text-slate-200'}`}>
              {ar ? n.title_ar : n.title_en}
            </span>
            <span className="shrink-0 text-[10px] font-semibold text-slate-400">{relativeTime(n.created_at, lang)}</span>
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 line-clamp-1">{ar ? n.body_ar : n.body_en}</div>
          <div className="flex items-center gap-1.5 mt-1">
            <span className="text-[10px] font-bold text-slate-500">{ar ? sev.labelAr : sev.labelEn}</span>
            <span className="text-slate-300 dark:text-slate-700">•</span>
            <span className="text-[10px] text-slate-400">{ar ? CATEGORY_GROUPS[groupKey].labelAr : CATEGORY_GROUPS[groupKey].labelEn}</span>
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            onClick={() => toggleRead(n)}
            className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
            title={n.is_read ? (ar ? 'إعادة كغير مقروء' : 'Mark unread') : ar ? 'تحديد كمقروء' : 'Mark read'}
          >
            {n.is_read ? <MailOpen className="w-3.5 h-3.5" /> : <Check className="w-3.5 h-3.5" />}
          </button>
          <button
            onClick={() => openRow(n)}
            className="px-2.5 py-1.5 rounded-lg bg-[#0d2a45] text-white text-[11px] font-bold hover:bg-[#123a5e] flex items-center gap-1"
          >
            <ArrowUpLeft className="w-3.5 h-3.5" />
            {ar ? 'فتح' : 'Open'}
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="h-full min-h-0 flex flex-col gap-2">
      {/* Header: title + unread chip + one bulk action + refresh */}
      <div className="shrink-0 flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-2">
          <span className="w-8 h-8 rounded-lg bg-[#0d2a45] text-amber-400 flex items-center justify-center">
            <Bell className="w-4 h-4" />
          </span>
          <h1 className="text-base font-extrabold">{ar ? 'الإشعارات' : 'Notifications'}</h1>
          <HelpTip text={HELP.notifications} />
          {unreadCount > 0 && (
            <span className="px-2 py-0.5 rounded-full bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300 text-[11px] font-bold">
              {unreadCount > 99 ? '99+' : unreadCount} {ar ? 'غير مقروء' : 'unread'}
            </span>
          )}
        </div>
        <div className="ms-auto flex items-center gap-1.5">
          <button
            onClick={() => onNavigate('my_devices')}
            className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-1"
          >
            <Smartphone className="w-3.5 h-3.5" />
            {ar ? 'أجهزتي وإشعارات الهاتف' : 'My devices & phone notifications'}
          </button>
          <button
            onClick={refresh}
            disabled={refreshing}
            className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 flex items-center gap-1"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            {ar ? 'تحديث' : 'Refresh'}
          </button>
          <button
            onClick={markAllRead}
            className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 text-xs font-bold hover:bg-amber-400"
          >
            {ar ? 'تحديد الكل كمقروء' : 'Mark all read'}
          </button>
        </div>
      </div>

      {/* One slim filter bar */}
      <div className="shrink-0 flex flex-wrap items-center gap-1.5">
        <div className="flex items-center gap-1 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-0.5">
          {TABS.map((tb) => (
            <button
              key={tb.key}
              onClick={() => setTab(tb.key)}
              className={`px-2.5 py-1.5 rounded-md text-xs font-bold ${
                tab === tb.key ? 'bg-[#0d2a45] text-white' : 'text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              {ar ? tb.labelAr : tb.labelEn}
            </button>
          ))}
        </div>
        <select
          value={group}
          onChange={(e) => setGroup(e.target.value)}
          className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-bold text-slate-600 dark:text-slate-300"
        >
          <option value="ALL">{ar ? 'كل الفئات' : 'All categories'}</option>
          {Object.entries(CATEGORY_GROUPS).map(([key, g]) => (
            <option key={key} value={key}>
              {ar ? g.labelAr : g.labelEn}
            </option>
          ))}
        </select>
        <span className="text-[11px] text-slate-400 font-semibold">
          {ar ? `${total} إشعار` : `${total} notification(s)`}
        </span>
      </div>

      {/* Calm sections, newest first */}
      {loading ? (
        <div className="text-center text-xs text-slate-500 py-8">{ar ? 'جاري التحميل...' : 'Loading...'}</div>
      ) : rows.length === 0 ? (
        <div className="flex-1 flex items-center justify-center">
          <div className="text-center">
            <Bell className="w-8 h-8 mx-auto text-slate-300 dark:text-slate-600" />
            <p className="text-sm font-bold mt-2">
              {tab === 'NEEDS_ACTION'
                ? ar
                  ? 'لا توجد إشعارات تحتاج إجراءً — كل شيء هادئ'
                  : 'All clear — nothing needs action.'
                : tab === 'UNREAD'
                  ? ar
                    ? 'لا توجد إشعارات غير مقروءة'
                    : 'No unread notifications.'
                  : ar
                    ? 'لا توجد إشعارات بعد'
                    : 'No notifications yet.'}
            </p>
          </div>
        </div>
      ) : (
        <div className="flex-1 min-h-0 flex flex-col gap-1.5">
          {sections.map((s) =>
            s.items.length === 0 ? null : (
              <div key={s.key} className="shrink-0">
                <button
                  onClick={() => s.setOpen(!s.open)}
                  className="w-full flex items-center gap-1.5 text-xs font-extrabold text-[#0d2a45] dark:text-amber-300 pb-1"
                >
                  {s.open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
                  {ar ? s.titleAr : s.titleEn}
                  <span className="text-slate-400 font-bold">({s.items.length})</span>
                </button>
                {s.open && <div className="flex flex-col gap-1">{s.items.map(renderRow)}</div>}
              </div>
            )
          )}
        </div>
      )}

      <div className="shrink-0">
        <Pagination page={pager.page} totalPages={pager.totalPages} onPage={pager.setPage} total={total} perPage={perPage} lang={lang} />
      </div>
    </div>
  );
};
