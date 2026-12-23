import { useSyncExternalStore } from 'react';
import { apiFetch } from './api';

/**
 * Notifications store (notifications v2) — ONE shared store for the
 * bell dropdown and the Notification Center page. The bell reads the
 * latest rows + unread count; the center page fetches its own
 * server-paginated, filtered list but calls resync() after every
 * mutation so the bell never disagrees with it.
 *
 * The WebSocket lives in App.tsx: on NOTIFICATION_CREATED it calls
 * prepend() (badge updates with no navigation); on CONNECTED it calls
 * resync() (missed-event resync after a reconnect).
 */

export interface NotificationItem {
  id: number;
  property_id: number;
  user_id: number | null;
  target_role_code: string | null;
  category: string;
  severity: string;
  title_ar: string;
  title_en: string;
  body_ar: string;
  body_en: string;
  link_route: string;
  entity_type: string;
  entity_id: string;
  is_read: number;
  read_at: string | null;
  dedup_key: string | null;
  data_json: string;
  expires_at: string | null;
  action_label_ar: string;
  action_label_en: string;
  created_at: string;
}

export type NotificationSeverity = 'info' | 'warning' | 'error' | 'success';

export const SEVERITY_META: Record<string, { dot: string; labelAr: string; labelEn: string }> = {
  error: { dot: 'bg-rose-500', labelAr: 'عاجل', labelEn: 'Urgent' },
  warning: { dot: 'bg-amber-500', labelAr: 'تنبيه', labelEn: 'Attention' },
  info: { dot: 'bg-sky-500', labelAr: 'معلومة', labelEn: 'Info' },
  success: { dot: 'bg-emerald-500', labelAr: 'تم', labelEn: 'Done' }
};

export function severityMeta(severity: string) {
  return SEVERITY_META[severity] || SEVERITY_META.info;
}

/** Category groups for the center-page filter (one slim select). */
export const CATEGORY_GROUPS: Record<string, { labelAr: string; labelEn: string; categories: string[] }> = {
  APPROVALS: {
    labelAr: 'الاعتمادات',
    labelEn: 'Approvals',
    categories: ['APPROVAL', 'APPROVAL_PENDING', 'APPROVAL_DECIDED', 'EXCHANGE_AWAITING_APPROVAL', 'EXPENSE_AWAITING_APPROVAL', 'PENDING_AGING_TIER1', 'PENDING_AGING_TIER2']
  },
  MONEY: {
    labelAr: 'المال',
    labelEn: 'Money',
    categories: ['CHECKED_OUT_WITH_BALANCE', 'CASH_SHORTAGE', 'DEPOSIT_UNPAID', 'FX_STALE', 'COLLECTION_DUE_TODAY', 'COLLECTION_OVERDUE']
  },
  ROOMS: {
    labelAr: 'الغرف والحجوزات',
    labelEn: 'Rooms',
    categories: ['NEW_BOOKING', 'ARRIVALS_TODAY', 'DEPARTURES_TODAY', 'OVERDUE_CHECKOUT', 'NO_SHOW', 'ROOM_READY_CLEANING', 'RESERVATION', 'HOUSEKEEPING', 'TENTATIVE_DEADLINE_WARNING', 'TENTATIVE_EXPIRED']
  },
  STOCK: {
    labelAr: 'المخزون',
    labelEn: 'Stock',
    categories: ['LOW_STOCK', 'INVENTORY', 'PURCHASE_REQUESTED', 'PURCHASE_DECIDED']
  },
  SYSTEM: {
    labelAr: 'النظام والورديات',
    labelEn: 'System & Shifts',
    categories: ['SYSTEM', 'SHIFT_HANDOVER_SUBMITTED']
  }
};

export function groupOfCategory(category: string): string {
  for (const [key, g] of Object.entries(CATEGORY_GROUPS)) {
    if (g.categories.includes(category)) return key;
  }
  return 'SYSTEM';
}

/** Relative time, Arabic-first ("منذ ٥ دقائق" style, western digits kept for clarity). */
export function relativeTime(createdAt: string, lang: 'ar' | 'en'): string {
  const ts = Date.parse(createdAt.replace(' ', 'T') + 'Z');
  if (Number.isNaN(ts)) return createdAt;
  const diffMs = Date.now() - ts;
  const mins = Math.max(0, Math.floor(diffMs / 60000));
  if (mins < 1) return lang === 'ar' ? 'الآن' : 'Just now';
  if (mins < 60) return lang === 'ar' ? `منذ ${mins} دقيقة` : `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return lang === 'ar' ? `منذ ${hours} ساعة` : `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return lang === 'ar' ? 'أمس' : 'Yesterday';
  if (days < 7) return lang === 'ar' ? `منذ ${days} أيام` : `${days}d ago`;
  const d = new Date(ts);
  return d.toLocaleDateString(lang === 'ar' ? 'ar-EG' : 'en-GB', { day: 'numeric', month: 'short' });
}

interface NotificationsState {
  list: NotificationItem[];
  unreadCount: number;
  loaded: boolean;
}

const initialState: NotificationsState = { list: [], unreadCount: 0, loaded: false };
let state: NotificationsState = initialState;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

function setState(next: NotificationsState) {
  state = next;
  emit();
}

export const notificationsStore = {
  getSnapshot(): NotificationsState {
    return state;
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  /** Full reload from the server (bell list: latest 40). */
  async resync(): Promise<void> {
    try {
      const data = await apiFetch<{ notifications: NotificationItem[]; unreadCount: number }>(
        '/api/notifications?limit=40'
      );
      setState({ list: data.notifications || [], unreadCount: data.unreadCount ?? 0, loaded: true });
    } catch {
      // Bell stays on its last good state; a failed resync never blanks it.
    }
  },

  /** A live row arrived over WS: prepend it (dedup by id), bump unread. */
  prepend(row: NotificationItem): void {
    if (state.list.some((n) => n.id === row.id)) return;
    const list = [row, ...state.list].slice(0, 40);
    setState({
      list,
      unreadCount: state.unreadCount + (row.is_read ? 0 : 1),
      loaded: true
    });
  },

  markReadLocal(id: number): void {
    const list = state.list.map((n) => (n.id === id ? { ...n, is_read: 1, read_at: new Date().toISOString() } : n));
    setState({ list, unreadCount: Math.max(0, state.unreadCount - 1), loaded: state.loaded });
  },

  markUnreadLocal(id: number): void {
    const list = state.list.map((n) => (n.id === id ? { ...n, is_read: 0, read_at: null } : n));
    setState({ list, unreadCount: state.unreadCount + 1, loaded: state.loaded });
  },

  markAllReadLocal(): void {
    const list = state.list.map((n) => ({ ...n, is_read: 1, read_at: n.read_at || new Date().toISOString() }));
    setState({ list, unreadCount: 0, loaded: state.loaded });
  }
};

export function useNotifications(): NotificationsState {
  return useSyncExternalStore(notificationsStore.subscribe, notificationsStore.getSnapshot);
}

/** Mark one row read on the server (and in the store). */
export async function markNotificationRead(id: number): Promise<void> {
  await apiFetch('/api/notifications/read', { method: 'POST', body: JSON.stringify({ id }) });
  notificationsStore.markReadLocal(id);
}

/** Mark one row unread again on the server (and in the store). */
export async function markNotificationUnread(id: number): Promise<void> {
  await apiFetch(`/api/notifications/${id}/unread`, { method: 'POST', body: '{}' });
  notificationsStore.markUnreadLocal(id);
}

/** Mark every visible row read on the server (and in the store). */
export async function markAllNotificationsRead(): Promise<void> {
  await apiFetch('/api/notifications/read', { method: 'POST', body: JSON.stringify({}) });
  notificationsStore.markAllReadLocal();
}

/** Run the idempotent digest checks (login / front-desk open). */
export async function runNotificationDigests(): Promise<string[]> {
  try {
    const data = await apiFetch<{ created: string[] }>('/api/notifications/digests', {
      method: 'POST',
      body: '{}'
    });
    return data.created || [];
  } catch {
    return [];
  }
}
