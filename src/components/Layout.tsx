import React, { Suspense, lazy, useEffect, useState } from 'react';
import {
  Search,
  Bell,
  MessageCircle,
  Sun,
  Moon,
  Languages,
  LogOut,
  Wifi,
  WifiOff,
  Download,
  X,
  Home,
  LayoutDashboard,
  CalendarDays,
  BookOpen,
  DoorOpen,
  BedDouble,
  LayoutGrid,
  Users,
  ScanText,
  CheckCircle2,
  UtensilsCrossed,
  Shirt,
  Compass,
  Calculator,
  Receipt,
  Wallet,
  Boxes,
  Sparkles,
  UserCog,
  BarChart3,
  Settings,
  Shield,
  Clock3,
  Globe,
  KeyRound,
  HandCoins,
  Smartphone,
  GraduationCap,
  ClipboardList,
  PieChart,
  MoonStar,
  Star,
  ScrollText,
  ConciergeBell
} from 'lucide-react';
import type { HotelProperty, Lang, RouteKey, UserSession } from '../types';
import { t } from '../i18n';
import { apiFetch } from '../lib/api';
import { syncCurrentSubscription } from '../lib/pushClient';
import { OfflineQueueBanner } from './OfflineQueueBanner';
import { GuestRequestAlerts } from './GuestRequestAlerts';
import { GuestCallAlerts } from './GuestCallAlerts';
import { ShiftGateBanner } from './ShiftGateBanner';
import { useGuestAlerts } from '../lib/guestAlerts';
import {
  markAllNotificationsRead,
  markNotificationRead,
  notificationsStore,
  relativeTime,
  severityMeta,
  useNotifications
} from '../lib/notifications';
import { getAnomalyFlags, ASSISTANT_OPEN_EVENT, openAssistantWithQuestion } from '../lib/assistant';
import type { BookingDraftTarget } from './AssistantPanel';
// Lazy: the assistant panel is the single largest component in the app
// and is closed by default — it must not sit in the entry bundle that
// every tab switch and first paint pays for on the weak device.
const AssistantPanel = lazy(() => import('./AssistantPanel').then((m) => ({ default: m.AssistantPanel })));

interface LayoutProps {
  lang: Lang;
  setLang: (l: Lang) => void;
  dark: boolean;
  setDark: (d: boolean) => void;
  user: UserSession;
  property: HotelProperty | null;
  activeRoute: RouteKey;
  openTabs: RouteKey[];
  onNavigate: (r: RouteKey) => void;
  onCloseTab: (r: RouteKey) => void;
  onLogout: () => void;
  online: boolean;
  wsConnected: boolean;
  wsState: 'connected' | 'reconnecting' | 'polling' | 'failed';
  installPrompt: Event | null;
  onInstallPwa: () => void;
  /** Assistant group-draft handoff: open the booking wizard prefilled. */
  onOpenBookingDraft?: (draft: BookingDraftTarget) => void;
  /** Prefetch a page chunk on tab hover/touch, before the tap. */
  onPrefetchRoute?: (route: RouteKey) => void;
  children: React.ReactNode;
}

const ROUTE_ICONS: Record<RouteKey, React.ComponentType<{ className?: string }>> = {
  dashboard: LayoutDashboard,
  calendar: CalendarDays,
  reservations: BookOpen,
  frontdesk: DoorOpen,
  shifts: Clock3,
  night_audit: MoonStar,
  rooming: LayoutGrid,
  rooms: BedDouble,
  guests: Users,
  guest_register: ScrollText,
  ocr: ScanText,
  approvals: CheckCircle2,
  profit_distribution: PieChart,
  fb: UtensilsCrossed,
  laundry: Shirt,
  tours: Compass,
  accounting: Calculator,
  cash: Wallet,
  expenses: Receipt,
  containers: Boxes,
  inventory: Boxes,
  housekeeping: Sparkles,
  hr: UserCog,
  hr_employees: Users,
  hr_attendance: Clock3,
  hr_advances: HandCoins,
  hr_payroll: Calculator,
  users: Users,
  roles: KeyRound,
  reports: BarChart3,
  settings: Settings,
  admin: Shield,
  channels: Globe,
  notifications: Bell,
  my_devices: Smartphone,
  myboard: ClipboardList,
  training: GraduationCap,
  whatsapp: MessageCircle,
  reviews: Star,
  guest_requests: ConciergeBell
};

const routeLabel = (lang: Lang, key: RouteKey) =>
  key === 'dashboard' ? (lang === 'ar' ? 'الرئيسية' : 'Home') : t(lang, key);

export const Layout: React.FC<LayoutProps> = ({
  lang,
  setLang,
  dark,
  setDark,
  user,
  property,
  activeRoute,
  openTabs,
  onNavigate,
  onCloseTab,
  onLogout,
  online,
  wsConnected,
  wsState,
  installPrompt,
  onInstallPwa,
  onOpenBookingDraft,
  onPrefetchRoute,
  children
}) => {
  const [searchQ, setSearchQ] = useState('');
  const [searchResults, setSearchResults] = useState<Array<{ type: string; id: number; title: string; subtitle: string; route: string }>>([]);
  const [notifOpen, setNotifOpen] = useState(false);
  // «مساعد كيلاني» — popup chat window (NOT a drawer). Open state is
  // persisted in localStorage, DEFAULT CLOSED — the assistant never
  // imposes itself on entry.
  const [assistantOpen, setAssistantOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('kelany_assistant_open') === '1';
    } catch {
      return false;
    }
  });
  const [hasAnomalyFlags, setHasAnomalyFlags] = useState(false);
  const [assistantEverOpened, setAssistantEverOpened] = useState(assistantOpen);
  useEffect(() => { if (assistantOpen) setAssistantEverOpened(true); }, [assistantOpen]);
  // Pre-asked question for the assistant (wave 2, item 7): a
  // notification click (morning briefing) opens the panel and asks
  // the question once. Consumed per nonce by AssistantPanel.
  const [assistantInitialQuestion, setAssistantInitialQuestion] = useState<{ text: string; nonce: number } | null>(null);

  // Listen for 'kelany:open-assistant' (notification clicks, etc.).
  useEffect(() => {
    const onOpenAssistant = (e: Event) => {
      const detail = (e as CustomEvent<{ question: string; nonce: number }>).detail;
      if (!detail?.question) return;
      setAssistantInitialQuestion({ text: detail.question, nonce: detail.nonce || Date.now() });
      setAssistantOpen(true);
      try {
        localStorage.setItem('kelany_assistant_open', '1');
      } catch {
        // ignore
      }
    };
    window.addEventListener(ASSISTANT_OPEN_EVENT, onOpenAssistant);
    return () => window.removeEventListener(ASSISTANT_OPEN_EVENT, onOpenAssistant);
  }, []);

  const toggleAssistant = () => {
    setAssistantOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('kelany_assistant_open', next ? '1' : '0');
      } catch {
        // persistence is a nicety; the toggle still works
      }
      return next;
    });
  };
  // The bell reads the shared notifications store (live over WS) —
  // it no longer reloads only when the user navigates.
  const { list: notifications, unreadCount } = useNotifications();
  const { count: guestAlertCount, sosCount: guestSosCount } = useGuestAlerts();
  // FX pill is decorative; a pair with no known rate yet comes back
  // as rate: null from /api/fx/rates/all — render '—' instead of
  // crashing the whole app on r.rate.toFixed (fresh DBs have no rates
  // until the first successful fetch).
  const [fxRates, setFxRates] = useState<Array<{ from: string; to: string; rate: number | null }>>([]);
  const [shiftOpen, setShiftOpen] = useState<boolean | null>(null);

  const loadFx = async () => {
    try {
      const data = await apiFetch<{ baseCurrency: string; rates: Array<{ from: string; to: string; rate: number | null }> }>('/api/fx/rates/all?stored=1');
      setFxRates((data.rates || []).slice(0, 2));
    } catch {
      // FX pill is decorative; hide it on failure
    }
  };

  const loadShift = async () => {
    try {
      const data = await apiFetch<{ shift: { status: string } | null }>('/api/fb/shift/current');
      setShiftOpen(data.shift ? data.shift.status === 'OPEN' : false);
    } catch {
      setShiftOpen(null);
    }
  };

  // Shift pill: load once on mount. It used to refetch on EVERY tab
  // switch, adding a request to each navigation for a decorative pill.
  useEffect(() => {
    loadShift();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Bell list: one resync on mount; after that the WebSocket keeps it
  // live (App prepends NOTIFICATION_CREATED and resyncs on reconnect).
  useEffect(() => {
    notificationsStore.resync();
    // Push self-heal: re-register this browser's subscription once
    // per app open (rotated endpoint / shared reception browser).
    // Silent, no prompt, never re-enables a switched-off device.
    void syncCurrentSubscription();
  }, []);

  // Gold dot on the assistant button only when something is
  // attention-worthy. Fetch on mount only, and only for roles that may
  // see anomaly flags (reports.view or approvals.view). A 403 (or any
  // failure) means no dot and no error shown — silent by design.
  useEffect(() => {
    const perms = user.permissions || [];
    if (!perms.includes('reports.view') && !perms.includes('approvals.view')) return;
    let cancelled = false;
    getAnomalyFlags()
      .then((data) => {
        if (!cancelled) setHasAnomalyFlags((data.flags || []).length > 0);
      })
      .catch(() => {
        // silent — no dot, no error
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);


  useEffect(() => {
    loadFx();
  }, []);

  useEffect(() => {
    if (searchQ.trim().length < 2) {
      setSearchResults([]);
      return;
    }
    const timer = setTimeout(async () => {
      try {
        const res = await apiFetch<{ results: typeof searchResults }>(`/api/search?q=${encodeURIComponent(searchQ.trim())}`);
        setSearchResults(res.results || []);
      } catch {
        setSearchResults([]);
      }
    }, 220);
    return () => clearTimeout(timer);
  }, [searchQ]);

  const markAllRead = async () => {
    try {
      await markAllNotificationsRead();
    } catch {
      // ignore — the store keeps the last good state
    }
  };

  const openNotification = async (n: (typeof notifications)[number]) => {
    // Per-row read: clicking a row marks THAT row read, then navigates.
    if (!n.is_read) {
      try {
        await markNotificationRead(n.id);
      } catch {
        // ignore — navigation still happens
      }
    }
    setNotifOpen(false);
    if (n.link_route === '/assistant') {
      // Morning briefing (and similar): open the assistant and ask the
      // briefing question once, instead of navigating.
      openAssistantWithQuestion('إيه أخبار النهاردة؟');
      return;
    }
    if (n.link_route) {
      const route = n.link_route.replace('/', '') as RouteKey;
      if (route) onNavigate(route);
    }
  };

  const tabs: RouteKey[] = ['dashboard', ...openTabs.filter((r) => r !== 'dashboard')];

  return (
    <div className="h-dvh flex flex-col overflow-hidden bg-[#eef4f3] dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      {/* Offline mode: banner + saved-operations queue (booking/payment) */}
      <OfflineQueueBanner online={online} lang={lang} />
      {/* Guest-request alert window + sound, above every page */}
      <GuestRequestAlerts lang={lang} user={user} onNavigate={onNavigate} />
      {/* Incoming guest voice-call window + ringtone (reception) */}
      <GuestCallAlerts lang={lang} user={user} />
      {/* Receptionist read-only until his shift is open */}
      <ShiftGateBanner lang={lang} user={user} onNavigate={onNavigate} />

      {/* ===== Top bar (no sidebar anywhere in the system) ===== */}
      <header className="no-print shrink-0 h-14 bg-[#0d2a45] dark:bg-[#0a1e32] text-white border-b border-[#0d2a45] dark:border-[#0a1e32] px-3 sm:px-4 flex items-center gap-3">
        {/* Logo + hotel name */}
        <button onClick={() => onNavigate('dashboard')} className="flex items-center gap-2 shrink-0" title={lang === 'ar' ? 'الرئيسية' : 'Home'}>
          <span className="w-8 h-8 rounded-lg bg-amber-400 text-[#0d2a45] font-black flex items-center justify-center text-sm">K</span>
          <span className="hidden md:block text-start leading-tight">
            <span className="block text-sm font-extrabold truncate max-w-40 text-white">
              {lang === 'ar' ? property?.name_ar || 'فندق الكيلاني' : property?.name_en || 'Kelany Hotel'}
            </span>
            <span className="block text-[10px] text-amber-300/80 font-semibold">Kelany HMS</span>
          </span>
        </button>

        {/* Quick search */}
        <div className="relative flex-1 min-w-0 max-w-md">
          <Search className="w-4 h-4 text-white/60 absolute top-1/2 -translate-y-1/2 start-3" />
          <input
            type="text"
            value={searchQ}
            onChange={(e) => setSearchQ(e.target.value)}
            placeholder={t(lang, 'searchPlaceholder')}
            className="w-full ps-9 pe-3 py-1.5 text-xs rounded-lg border border-white/20 bg-white/10 text-white placeholder:text-white/50 focus:outline-none focus:ring-2 focus:ring-amber-400"
          />
          {searchResults.length > 0 && (
            <div className="absolute top-full mt-1 inset-x-0 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-xl z-50 max-h-72 overflow-y-auto">
              {searchResults.map((sr, i) => (
                <button
                  key={`${sr.type}-${sr.id}-${i}`}
                  onClick={() => {
                    const r = sr.route.replace('/', '') as RouteKey;
                    onNavigate(r || 'dashboard');
                    setSearchQ('');
                    setSearchResults([]);
                  }}
                  className="w-full text-start px-3 py-2 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-between text-xs border-b last:border-0 border-slate-100 dark:border-slate-800"
                >
                  <div>
                    <div className="font-semibold">{sr.title}</div>
                    <div className="text-[11px] text-slate-500">{sr.subtitle}</div>
                  </div>
                  <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px] font-mono">
                    {sr.type}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 ms-auto">
          {/* FX rates */}
          {fxRates.length > 0 && (
            <div className="hidden lg:flex items-center gap-2 px-2.5 py-1 rounded-full bg-white/10 text-amber-300 text-[11px] font-bold font-mono" dir="ltr" title={lang === 'ar' ? 'أسعار الصرف' : 'Exchange rates'}>
              {fxRates.map((r) => (
                <span key={r.from}>{r.from}/{r.to} {r.rate !== null && r.rate !== undefined ? r.rate.toFixed(2) : '—'}</span>
              ))}
            </div>
          )}

          {/* Shift status */}
          {shiftOpen !== null && (
            <button
              onClick={() => onNavigate('frontdesk')}
              className={`hidden md:flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold ${
                shiftOpen
                  ? 'bg-emerald-400/20 text-emerald-300'
                  : 'bg-white/10 text-white/60'
              }`}
              title={lang === 'ar' ? 'حالة الوردية' : 'Shift status'}
            >
              <Clock3 className="w-3.5 h-3.5" />
              <span>{shiftOpen ? (lang === 'ar' ? 'وردية مفتوحة' : 'Shift open') : (lang === 'ar' ? 'لا وردية' : 'No shift')}</span>
            </button>
          )}

          {/* Connection status — shows the live-sync state, including
              "reconnecting…" while the socket retries with back-off,
              «تحديث دوري» when there is no socket server (Vercel) and
              updates arrive by 45 s polling, and "session ended"
              after AUTH_FAILED (retrying is pointless). */}
          <div
            className={`hidden md:flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium ${
              online && wsConnected
                ? 'bg-emerald-400/20 text-emerald-300'
                : wsState === 'failed'
                  ? 'bg-rose-400/20 text-rose-300'
                  : online && wsState === 'polling'
                    ? 'bg-sky-400/20 text-sky-300'
                    : 'bg-amber-400/20 text-amber-300'
            }`}
          >
            {online ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
            <span>
              {!online
                ? 'Offline'
                : wsConnected
                  ? t(lang, 'online')
                  : wsState === 'failed'
                    ? lang === 'ar'
                      ? 'انتهت الجلسة — سجّل الدخول مجدداً'
                      : 'Session ended — sign in again'
                    : wsState === 'polling'
                      ? lang === 'ar'
                        ? 'تحديث دوري'
                        : 'Periodic updates'
                      : lang === 'ar'
                        ? 'إعادة الاتصال…'
                        : 'Reconnecting…'}
            </span>
          </div>

          {installPrompt && (
            <button
              onClick={onInstallPwa}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-amber-500 text-slate-950 text-xs font-bold hover:bg-amber-400"
            >
              <Download className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{t(lang, 'installApp')}</span>
            </button>
          )}

          <button
            onClick={() => setLang(lang === 'ar' ? 'en' : 'ar')}
            className="p-2 rounded-lg border border-white/25 hover:bg-white/10 text-xs font-semibold flex items-center gap-1 text-white"
            title="Switch Language"
          >
            <Languages className="w-4 h-4" />
            <span>{lang === 'ar' ? 'EN' : 'عربي'}</span>
          </button>

          {/* Day / night toggle — persisted in localStorage by App */}
          <button
            onClick={() => setDark(!dark)}
            className="p-2 rounded-lg border border-white/25 hover:bg-white/10 text-white"
            title={dark ? (lang === 'ar' ? 'وضع نهاري' : 'Day mode') : (lang === 'ar' ? 'وضع ليلي' : 'Night mode')}
          >
            {dark ? <Sun className="w-4 h-4 text-amber-400" /> : <Moon className="w-4 h-4" />}
          </button>

          {/* «مساعد كيلاني» — chat popup button, next to the bell, same style.
              Gold dot only when anomaly flags say something is
              attention-worthy. */}
          <button
            onClick={toggleAssistant}
            className="p-2 rounded-lg border border-white/25 hover:bg-white/10 relative text-white"
            title={lang === 'ar' ? 'مساعد كيلاني' : 'Kelany Assistant'}
            aria-label={lang === 'ar' ? 'مساعد كيلاني' : 'Kelany Assistant'}
            aria-expanded={assistantOpen}
          >
            <MessageCircle className="w-4 h-4" />
            {hasAnomalyFlags && (
              <span className="absolute -top-0.5 -end-0.5 w-2.5 h-2.5 rounded-full bg-amber-400 ring-2 ring-[#0d2a45]" />
            )}
          </button>

          {/* «لوحتي» — personal employee board (migration 039 track):
              visible to EVERY logged-in employee, so it gets its own
              top-bar button next to the bell (tabs alone would hide it
              until first opened). No permission gate in App either. */}
          <button
            onClick={() => onNavigate('myboard')}
            className="p-2 rounded-lg border border-white/25 hover:bg-white/10 relative text-white flex items-center gap-1.5"
            title={lang === 'ar' ? 'لوحتي — مهام ورديتي وحضوري ومرتبي' : 'My Board — my shift, attendance & salary'}
            aria-label={lang === 'ar' ? 'لوحتي' : 'My Board'}
          >
            <ClipboardList className="w-4 h-4" />
            <span className="hidden lg:inline text-xs font-bold">{lang === 'ar' ? 'لوحتي' : 'My Board'}</span>
          </button>

          {(user.permissions || []).includes('guest_portal.view') && (
            <button
              onClick={() => onNavigate('guest_requests')}
              className={`p-2 rounded-lg border relative text-white flex items-center gap-1.5 ${
                guestSosCount > 0
                  ? 'border-rose-400 bg-rose-600 animate-pulse'
                  : guestAlertCount > 0
                    ? 'border-amber-400 bg-amber-500/30'
                    : 'border-white/25 hover:bg-white/10'
              }`}
              title={lang === 'ar' ? 'طلبات النزلاء الجديدة' : 'New guest requests'}
              aria-label={lang === 'ar' ? 'طلبات النزلاء' : 'Guest requests'}
            >
              <ConciergeBell className="w-4 h-4" />
              <span className="hidden lg:inline text-xs font-bold">{lang === 'ar' ? 'طلبات النزلاء' : 'Guest requests'}</span>
              {guestAlertCount > 0 && (
                <span className="absolute -top-1 -end-1 min-w-4 h-4 px-0.5 rounded-full bg-rose-600 text-white text-[10px] font-bold flex items-center justify-center">
                  {guestAlertCount > 99 ? '99+' : guestAlertCount}
                </span>
              )}
            </button>
          )}

          <div className="relative">
            <button
              onClick={() => setNotifOpen(!notifOpen)}
              className="p-2 rounded-lg border border-white/25 hover:bg-white/10 relative text-white"
              title={t(lang, 'notifications')}
            >
              <Bell className="w-4 h-4" />
              {unreadCount > 0 && (
                <span className="absolute -top-1 -end-1 min-w-4 h-4 px-0.5 rounded-full bg-rose-600 text-white text-[10px] font-bold flex items-center justify-center">
                  {unreadCount > 99 ? '99+' : unreadCount}
                </span>
              )}
            </button>
            {notifOpen && (
              <div className="absolute end-0 top-full mt-2 w-80 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-2xl z-50 overflow-hidden">
                <div className="px-3 py-2 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs font-bold">
                  <span>
                    {t(lang, 'notifications')}
                    {unreadCount > 0 && (
                      <span className="ms-2 px-1.5 py-0.5 rounded-full bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300 text-[10px]">
                        {unreadCount > 99 ? '99+' : unreadCount}
                      </span>
                    )}
                  </span>
                  <button onClick={markAllRead} className="text-amber-600 hover:underline font-medium">
                    {t(lang, 'markAllRead')}
                  </button>
                </div>
                {/* Quick triage: max 5 rows, severity dot + label,
                    relative time, per-row read on click. The morning
                    briefing (wave 2, item 7) is pinned first when present:
                    the login digest refreshes the FX warnings to "now" on
                    every login, so without the pin the briefing would sit
                    below the 5 FX rows and never be seen in the bell. */}
                <div className="divide-y divide-slate-100 dark:divide-slate-800">
                  {notifications.length === 0 ? (
                    <div className="p-4 text-center text-xs text-slate-500">
                      {lang === 'ar' ? 'لا توجد إشعارات — كل شيء هادئ' : 'No notifications — all clear'}
                    </div>
                  ) : (
                    [
                      ...notifications.filter((n) => n.category === 'MORNING_BRIEFING'),
                      ...notifications.filter((n) => n.category !== 'MORNING_BRIEFING')
                    ]
                      .slice(0, 5)
                      .map((n) => {
                        const sev = severityMeta(n.severity);
                        return (
                        <div
                          key={n.id}
                          onClick={() => openNotification(n)}
                          className={`px-3 py-2.5 text-xs cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/60 ${
                            !n.is_read ? 'bg-amber-50/40 dark:bg-amber-950/20' : ''
                          }`}
                        >
                          <div className="flex items-center gap-1.5">
                            <span className={`w-2 h-2 rounded-full shrink-0 ${sev.dot}`} />
                            <span className="font-semibold truncate">{lang === 'ar' ? n.title_ar : n.title_en}</span>
                            <span className="ms-auto shrink-0 text-[10px] text-slate-400 font-medium">
                              {relativeTime(n.created_at, lang)}
                            </span>
                          </div>
                          <div className="text-slate-500 mt-0.5 ps-3.5 line-clamp-1">{lang === 'ar' ? n.body_ar : n.body_en}</div>
                        </div>
                      );
                    })
                  )}
                </div>
                <button
                  onClick={() => {
                    setNotifOpen(false);
                    onNavigate('notifications');
                  }}
                  className="w-full px-3 py-2.5 text-xs font-bold text-[#0d2a45] dark:text-amber-300 bg-amber-50/60 dark:bg-amber-950/20 hover:bg-amber-100 dark:hover:bg-amber-950/40 border-t border-slate-200 dark:border-slate-800"
                >
                  {lang === 'ar' ? 'عرض كل الإشعارات' : 'View all notifications'}
                </button>
              </div>
            )}
          </div>

          {/* User chip + logout */}
          <div className="hidden sm:flex items-center gap-2 ps-2 border-s border-white/20">
            <div className="text-end leading-tight">
              <div className="text-xs font-bold truncate max-w-28 text-white">{user.fullName}</div>
              <div className="text-[10px] text-amber-300 truncate max-w-28">
                {lang === 'ar' ? user.roleNameAr : user.roleNameEn}
              </div>
            </div>
            <button
              onClick={onLogout}
              className="p-2 rounded-lg text-rose-300 hover:bg-white/10"
              title={t(lang, 'logout')}
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
          <button
            onClick={onLogout}
            className="sm:hidden p-2 rounded-lg text-rose-300 hover:bg-white/10"
            title={t(lang, 'logout')}
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* ===== Open-pages tabs bar — wraps on small screens, never scrolls sideways ===== */}
      <div className="no-print shrink-0 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-2 sm:px-4 pt-1.5 flex flex-wrap items-end gap-1">
        {tabs.map((tabKey) => {
          const Icon = tabKey === 'dashboard' ? Home : ROUTE_ICONS[tabKey];
          const active = activeRoute === tabKey;
          return (
            <div
              key={tabKey}
              className={`flex items-center gap-1 sm:gap-1.5 px-2 py-1 sm:px-3 sm:py-1.5 rounded-t-lg text-[11px] sm:text-xs font-bold border-b-2 whitespace-nowrap ${
                active
                  ? 'bg-[#0d2a45]/5 dark:bg-amber-950/30 text-[#0d2a45] dark:text-amber-300 border-[#c9a227] dark:border-amber-400'
                  : 'text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 border-transparent'
              }`}
            >
              <button onClick={() => onNavigate(tabKey)}
                onMouseEnter={() => onPrefetchRoute?.(tabKey)}
                onFocus={() => onPrefetchRoute?.(tabKey)}
                onTouchStart={() => onPrefetchRoute?.(tabKey)} className="flex items-center gap-1 sm:gap-1.5">
                <Icon className="w-3 h-3 sm:w-3.5 sm:h-3.5" />
                <span>{routeLabel(lang, tabKey)}</span>
                {tabKey === 'guest_requests' && guestAlertCount > 0 && (
                  <span className={`min-w-4 h-4 px-0.5 rounded-full text-white text-[10px] font-bold flex items-center justify-center ${guestSosCount > 0 ? 'bg-rose-600 animate-pulse' : 'bg-amber-500'}`}>
                    {guestAlertCount > 99 ? '99+' : guestAlertCount}
                  </span>
                )}
              </button>
              {tabKey !== 'dashboard' && (
                <button
                  onClick={() => onCloseTab(tabKey)}
                  className="p-0.5 rounded hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-400"
                  title={lang === 'ar' ? 'إغلاق التبويب' : 'Close tab'}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          );
        })}
      </div>

      {/* ===== Main content: no page scrolling by design on desktop — lists are paginated.
          On small screens the page area may scroll vertically (standard mobile
          behaviour) but never horizontally. ===== */}
      <main className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden">
        <div className="h-full min-h-0 p-3 sm:p-4 max-w-[1760px] w-full mx-auto">{children}</div>
      </main>

      {/* «مساعد كيلاني» — floating popup window (overlay, never a drawer,
          never squeezes the page). Rendered at root level; fixed position. */}
      {assistantEverOpened && (
      <Suspense fallback={null}>
      <AssistantPanel
        open={assistantOpen}
        onClose={() => {
          setAssistantOpen(false);
          try {
            localStorage.setItem('kelany_assistant_open', '0');
          } catch {
            // ignore
          }
        }}
        user={user}
        lang={lang}
        onOpenDraft={onOpenBookingDraft}
        onNavigate={onNavigate}
        currentRoute={activeRoute}
        initialQuestion={assistantInitialQuestion}
      />
      </Suspense>
      )}
    </div>
  );
};
