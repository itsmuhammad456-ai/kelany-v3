import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import type { HotelProperty, Lang, RouteKey, UserSession } from './types';
import { apiFetch, WS_URL, getStoredToken, setStoredToken } from './lib/api';
import { Layout } from './components/Layout';
import { LoginPage } from './pages/LoginPage';
// Code-splitting (Vercel pre-cutover): every page except the login entry
// is lazy-loaded by route, so the initial bundle no longer carries all
// 30+ pages. Pages use named exports, so each lazy() maps the export to
// a default. LoginPage stays eager — it is the first paint.
// Page chunk loaders, keyed by route so a tab can be prefetched on
// hover/touch before the tap lands (weak reception device: the chunk
// parse must not sit between the tap and the first paint).
const pageLoaders: Record<string, () => Promise<unknown>> = {
  dashboard: () => import('./pages/HomePage'),
  reservations: () => import('./pages/ReservationsPage'),
  calendar: () => import('./pages/CalendarPage'),
  frontdesk: () => import('./pages/FrontDeskPage'),
  shifts: () => import('./pages/ShiftsPage'),
  night_audit: () => import('./pages/NightAuditPage'),
  rooming: () => import('./pages/RoomingPage'),
  rooms: () => import('./pages/RoomsPage'),
  guests: () => import('./pages/GuestsPage'),
  guest_register: () => import('./pages/GuestRegisterPage'),
  ocr: () => import('./pages/OcrPage'),
  approvals: () => import('./pages/ApprovalsPage'),
  profit_distribution: () => import('./pages/ProfitDistributionPage'),
  accounting: () => import('./pages/AccountingPage'),
  cash: () => import('./pages/CashPage'),
  expenses: () => import('./pages/ExpensesPage'),
  containers: () => import('./pages/ContainersPage'),
  inventory: () => import('./pages/InventoryPage'),
  fb: () => import('./pages/DepartmentsPages'),
  laundry: () => import('./pages/DepartmentsPages'),
  tours: () => import('./pages/DepartmentsPages'),
  admin: () => import('./pages/OperationsAdminPages'),
  hr: () => import('./pages/OperationsAdminPages'),
  reports: () => import('./pages/ReportsPage'),
  housekeeping: () => import('./pages/HousekeepingPage'),
  hr_employees: () => import('./pages/HrEmployeesPage'),
  hr_attendance: () => import('./pages/HrAttendancePage'),
  hr_advances: () => import('./pages/HrAdvancesPage'),
  hr_payroll: () => import('./pages/HrPayrollPage'),
  users: () => import('./pages/UsersPage'),
  roles: () => import('./pages/RolesPage'),
  settings: () => import('./pages/SettingsPage'),
  channels: () => import('./pages/ChannelsPage'),
  notifications: () => import('./pages/NotificationsPage'),
  my_devices: () => import('./pages/MyDevicesPage'),
  myboard: () => import('./pages/MyBoardPage'),
  training: () => import('./pages/TrainingPage'),
  whatsapp: () => import('./pages/WhatsAppPage'),
  reviews: () => import('./pages/ReviewsPage'),
  guest_requests: () => import('./pages/GuestRequestsPage'),
};
export function prefetchRoute(route: string): void {
  pageLoaders[route]?.().catch(() => { /* prefetch is best-effort */ });
}
const HomePage = lazy(() => import('./pages/HomePage').then((m) => ({ default: m.HomePage })));
const ReservationsPage = lazy(() => import('./pages/ReservationsPage').then((m) => ({ default: m.ReservationsPage })));
const CalendarPage = lazy(() => import('./pages/CalendarPage').then((m) => ({ default: m.CalendarPage })));
const FrontDeskPage = lazy(() => import('./pages/FrontDeskPage').then((m) => ({ default: m.FrontDeskPage })));
const ShiftsPage = lazy(() => import('./pages/ShiftsPage').then((m) => ({ default: m.ShiftsPage })));
const NightAuditPage = lazy(() => import('./pages/NightAuditPage').then((m) => ({ default: m.NightAuditPage })));
const RoomingPage = lazy(() => import('./pages/RoomingPage').then((m) => ({ default: m.RoomingPage })));
const RoomsPage = lazy(() => import('./pages/RoomsPage').then((m) => ({ default: m.RoomsPage })));
const GuestsPage = lazy(() => import('./pages/GuestsPage').then((m) => ({ default: m.GuestsPage })));
const GuestRegisterPage = lazy(() => import('./pages/GuestRegisterPage').then((m) => ({ default: m.GuestRegisterPage })));
const OcrPage = lazy(() => import('./pages/OcrPage').then((m) => ({ default: m.OcrPage })));
const ApprovalsPage = lazy(() => import('./pages/ApprovalsPage').then((m) => ({ default: m.ApprovalsPage })));
const ProfitDistributionPage = lazy(() => import('./pages/ProfitDistributionPage').then((m) => ({ default: m.ProfitDistributionPage })));
const AccountingPage = lazy(() => import('./pages/AccountingPage').then((m) => ({ default: m.AccountingPage })));
const CashPage = lazy(() => import('./pages/CashPage').then((m) => ({ default: m.CashPage })));
const ExpensesPage = lazy(() => import('./pages/ExpensesPage').then((m) => ({ default: m.ExpensesPage })));
const ContainersPage = lazy(() => import('./pages/ContainersPage').then((m) => ({ default: m.ContainersPage })));
const InventoryPage = lazy(() => import('./pages/InventoryPage').then((m) => ({ default: m.InventoryPage })));
const FbPage = lazy(() => import('./pages/DepartmentsPages').then((m) => ({ default: m.FbPage })));
const LaundryPage = lazy(() => import('./pages/DepartmentsPages').then((m) => ({ default: m.LaundryPage })));
const ToursPage = lazy(() => import('./pages/DepartmentsPages').then((m) => ({ default: m.ToursPage })));
const AdminPage = lazy(() => import('./pages/OperationsAdminPages').then((m) => ({ default: m.AdminPage })));
const HrPage = lazy(() => import('./pages/OperationsAdminPages').then((m) => ({ default: m.HrPage })));
const ReportsPage = lazy(() => import('./pages/ReportsPage').then((m) => ({ default: m.ReportsPage })));
const HousekeepingPage = lazy(() => import('./pages/HousekeepingPage').then((m) => ({ default: m.HousekeepingPage })));
const HrEmployeesPage = lazy(() => import('./pages/HrEmployeesPage').then((m) => ({ default: m.HrEmployeesPage })));
const HrAttendancePage = lazy(() => import('./pages/HrAttendancePage').then((m) => ({ default: m.HrAttendancePage })));
const HrAdvancesPage = lazy(() => import('./pages/HrAdvancesPage').then((m) => ({ default: m.HrAdvancesPage })));
const HrPayrollPage = lazy(() => import('./pages/HrPayrollPage').then((m) => ({ default: m.HrPayrollPage })));
const UsersPage = lazy(() => import('./pages/UsersPage').then((m) => ({ default: m.UsersPage })));
const RolesPage = lazy(() => import('./pages/RolesPage').then((m) => ({ default: m.RolesPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const ChannelsPage = lazy(() => import('./pages/ChannelsPage').then((m) => ({ default: m.ChannelsPage })));
const NotificationsPage = lazy(() => import('./pages/NotificationsPage').then((m) => ({ default: m.NotificationsPage })));
const MyDevicesPage = lazy(() => import('./pages/MyDevicesPage').then((m) => ({ default: m.MyDevicesPage })));
const MyBoardPage = lazy(() => import('./pages/MyBoardPage').then((m) => ({ default: m.MyBoardPage })));
const TrainingPage = lazy(() => import('./pages/TrainingPage').then((m) => ({ default: m.TrainingPage })));
const WhatsAppPage = lazy(() => import('./pages/WhatsAppPage').then((m) => ({ default: m.WhatsAppPage })));
const GuestReviewPage = lazy(() => import('./pages/GuestReviewPage').then((m) => ({ default: m.GuestReviewPage })));
const ReviewsPage = lazy(() => import('./pages/ReviewsPage').then((m) => ({ default: m.ReviewsPage })));
const GuestPortalPage = lazy(() => import('./pages/GuestPortalPage').then((m) => ({ default: m.GuestPortalPage })));
const GuestRequestsPage = lazy(() => import('./pages/GuestRequestsPage').then((m) => ({ default: m.GuestRequestsPage })));
import { notificationsStore, runNotificationDigests, type NotificationItem } from './lib/notifications';
import { LiveSyncController, type LiveState } from './lib/liveSync';

/** Shown while a lazy page chunk loads (first navigation to a route). */
const PageLoading: React.FC = () => (
  <div className="min-h-[50vh] flex items-center justify-center text-sm font-bold text-slate-400">
    جاري تحميل الصفحة...
  </div>
);

export default function App() {
  const [lang, setLang] = useState<Lang>(() => (localStorage.getItem('kelany_lang') as Lang) || 'ar');
  const [dark, setDark] = useState<boolean>(() => localStorage.getItem('kelany_dark') === '1');
  const [user, setUser] = useState<UserSession | null>(null);
  // Training mode (وضع التدريب): when active for me, the whole app is
  // replaced by the fake-data training screen under a permanent banner
  // — the real system is unreachable until exit (server also blocks writes).
  const [trainingActive, setTrainingActive] = useState(false);
  const [property, setProperty] = useState<HotelProperty | null>(null);
  const [booting, setBooting] = useState(true);
  const [activeRoute, setActiveRoute] = useState<RouteKey>('dashboard');
  // Open-pages tabs (persisted): the sidebar is gone, so opened sections
  // live as browser-like tabs under the top bar.
  const [openTabs, setOpenTabs] = useState<RouteKey[]>(() => {
    try {
      const raw = localStorage.getItem('kelany_tabs');
      if (!raw) return [];
      const parsed = JSON.parse(raw) as string[];
      // 'myboard' is deliberately in the valid list with NO entry in
      // ROUTE_PERMS below: every logged-in employee may open it.
      const valid: RouteKey[] = ['myboard', 'calendar', 'reservations', 'frontdesk', 'shifts', 'night_audit', 'rooming', 'rooms', 'guests', 'guest_register', 'ocr', 'approvals', 'profit_distribution', 'fb', 'laundry', 'tours', 'accounting', 'cash', 'expenses', 'containers', 'inventory', 'housekeeping', 'hr', 'hr_employees', 'hr_attendance', 'hr_advances', 'hr_payroll', 'users', 'roles', 'reports', 'settings', 'admin', 'channels', 'notifications', 'my_devices', 'training', 'whatsapp', 'reviews', 'guest_requests'];
      return parsed.filter((r): r is RouteKey => valid.includes(r as RouteKey));
    } catch {
      return [];
    }
  });
  const [online, setOnline] = useState<boolean>(() => (typeof navigator !== 'undefined' ? navigator.onLine : true));
  const [wsConnected, setWsConnected] = useState(false);
  // 'connected' | 'reconnecting' (retrying with back-off) | 'polling'
  // (no socket server — Vercel — updates arrive by 45 s polling) |
  // 'failed' (AUTH_FAILED — token revoked/expired, retrying pointless).
  const [wsState, setWsState] = useState<LiveState>('reconnecting');
  const [refreshSignal, setRefreshSignal] = useState(0);
  // Keep-alive tabs (2026-12-22, «تنقل بين تابات تقيل جدا»): switching
  // tabs used to unmount the page, so coming back remounted it and
  // re-fetched everything behind a loading skeleton. The last few
  // visited pages now stay mounted (hidden), so a switch back is
  // instant with zero requests. A hidden page keeps the refresh
  // signal it last saw — live events do not refetch hidden pages;
  // on return it gets the current signal and refetches once only if
  // something actually changed while it was hidden. Capped at 5
  // pages for the weak reception device's memory.
  const MAX_KEPT_PAGES = 5;
  const [visitedRoutes, setVisitedRoutes] = useState<RouteKey[]>(['dashboard']);
  const frozenSignalRef = useRef<Partial<Record<RouteKey, number>>>({});
  useEffect(() => {
    frozenSignalRef.current[activeRoute] = refreshSignal;
  }, [activeRoute, refreshSignal]);
  const [installPrompt, setInstallPrompt] = useState<Event | null>(null);
  const [focusBookingId, setFocusBookingId] = useState<number | null>(null);
  // Global search handoff (program item 13, GAP §13): same pattern as
  // focusBookingId — the home search sets the id, navigates, the target
  // page opens its existing detail once, then clears the focus.
  const [focusGuestId, setFocusGuestId] = useState<number | null>(null);
  const [focusRoomId, setFocusRoomId] = useState<number | null>(null);
  // Assistant group-draft handoff: the assistant drafts a group
  // distribution (read-only); a row's «احجز» opens the booking wizard
  // prefilled with that room + dates, then clears the draft.
  const [draftBooking, setDraftBooking] = useState<{ checkIn: string; checkOut: string; roomId: number } | null>(null);
  // Quick-action handoff (program item 6, GAP §6): HomePage asks for a
  // page AND an action ('new-booking' / 'new-guest' / 'new-room'); the
  // target page opens its existing flow once on mount, then consumes
  // the action so a later visit opens normally. Same pattern as
  // focusBookingId above. The nonce keeps a repeated tap working even
  // when the same action is requested twice in a row.
  const [pageAction, setPageAction] = useState<{ route: RouteKey; action: string; nonce: number } | null>(null);

  useEffect(() => {
    localStorage.setItem('kelany_tabs', JSON.stringify(openTabs));
  }, [openTabs]);

  // Idle-prefetch the receptionist's daily pages after login so the
  // first tap on each is not also a chunk download + parse.
  useEffect(() => {
    if (!user) return;
    const idle = (window as any).requestIdleCallback as ((cb: () => void) => number) | undefined;
    const run = () => ['reservations', 'rooming', 'frontdesk', 'guests', 'hr_attendance'].forEach(prefetchRoute);
    const id = idle ? idle(run) : window.setTimeout(run, 2500);
    return () => { if (!idle) window.clearTimeout(id); };
  }, [user]);

  // ---- Tab permission gating (audit G11 fix) ----
  // A tab the user lacks permission for must never open to a stuck
  // "Loading…" page: navigation refuses it, and persisted tabs are
  // filtered to what the current user may actually open. Each new
  // page ALSO handles its own 403 with a clear message, so a direct
  // route can never hang either.
  const ROUTE_PERMS: Partial<Record<RouteKey, string[]>> = {
    reservations: ['reservations.view'],
    calendar: ['reservations.view'],
    channels: ['reservations.view'],
    frontdesk: ['frontdesk.operate'],
    shifts: ['shifts.view'],
    night_audit: ['night_audit.view', 'night_audit.close'],
    rooming: ['rooms.view'],
    rooms: ['rooms.view'],
    guests: ['guests.view'],
    guest_register: ['guests.manage'],
    ocr: ['ocr.scan'],
    approvals: ['approvals.view'],
    profit_distribution: ['profit_distribution.manage', 'profit_distribution.view', 'owner_reports.view'],
    fb: ['fb.view'],
    laundry: ['laundry.view'],
    tours: ['tours.view'],
    accounting: ['accounting.view'],
    cash: ['cash.view'],
    expenses: ['expenses.view'],
    containers: ['cash.view'],
    inventory: ['inventory.view'],
    housekeeping: ['housekeeping.view', 'maintenance.view'],
    hr: ['hr.view', 'hr.manage'],
    hr_employees: ['hr.view', 'hr.manage'],
    hr_attendance: ['hr.attendance.view', 'hr.view', 'hr.manage'],
    hr_advances: ['hr.view', 'hr.manage'],
    hr_payroll: ['hr.view', 'hr.manage'],
    users: ['users.view', 'users.manage', 'admin.users'],
    roles: ['roles.view', 'roles.manage', 'admin.users'],
    reports: ['reports.view'],
    settings: ['admin.settings'],
    admin: ['admin.users', 'admin.settings', 'admin.audit'],
    training: ['users.manage'],
    whatsapp: ['whatsapp.view'],
    reviews: ['reviews.view', 'reviews.invite'],
    guest_requests: ['guest_portal.view', 'guest_portal.issue']
  };
  const routeAllowed = (r: RouteKey, perms: string[]): boolean => {
    if (r === 'dashboard' || r === 'notifications') return true;
    const need = ROUTE_PERMS[r];
    if (!need) return true;
    return need.some((p) => perms.includes(p));
  };

  const navigate = (r: RouteKey, action?: string) => {
    if (r !== 'dashboard' && user && !routeAllowed(r, user.permissions || [])) return;
    setActiveRoute(r);
    setVisitedRoutes((prev) => [...prev.filter((x) => x !== r), r].slice(-MAX_KEPT_PAGES));
    if (r !== 'dashboard') {
      setOpenTabs((tabs) => (tabs.includes(r) ? tabs : [...tabs, r]));
    }
    // A quick action rides along to the target page; a plain navigation
    // clears any stale one so it can never fire on a later visit.
    setPageAction(action ? { route: r, action, nonce: Date.now() } : null);
  };

  // Drop persisted tabs the current user may not open (e.g. a tab
  // saved by a manager's session, or a role change since last login).
  useEffect(() => {
    if (!user) return;
    setOpenTabs((tabs) => tabs.filter((t) => routeAllowed(t, user.permissions || [])));
    setActiveRoute((cur) => (cur !== 'dashboard' && !routeAllowed(cur, user.permissions || [])) ? 'dashboard' : cur);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  const closeTab = (r: RouteKey) => {
    setVisitedRoutes((prev) => prev.filter((x) => x !== r));
    setOpenTabs((tabs) => {
      const next = tabs.filter((t) => t !== r);
      if (activeRoute === r) {
        setActiveRoute(next.length > 0 ? next[next.length - 1] : 'dashboard');
      }
      return next;
    });
  };

  useEffect(() => {
    localStorage.setItem('kelany_lang', lang);
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
  }, [lang]);

  useEffect(() => {
    localStorage.setItem('kelany_dark', dark ? '1' : '0');
    document.documentElement.classList.toggle('dark', dark);
  }, [dark]);

  useEffect(() => {
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      setInstallPrompt(e);
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
    };
  }, []);

  useEffect(() => {
    const token = getStoredToken();
    if (!token) {
      setBooting(false);
      return;
    }
    apiFetch<{ user: UserSession; property: HotelProperty }>('/api/auth/me')
      .then((res) => {
        setUser(res.user);
        setProperty(res.property);
      })
      .catch(() => setStoredToken(null))
      .finally(() => setBooting(false));
  }, []);

  // Training status: checked on login, on window focus, and every 30s
  // (one tiny request) so a manager enabling training for a logged-in
  // trainee takes effect without a manual refresh.
  useEffect(() => {
    if (!user) { setTrainingActive(false); return; }
    let cancelled = false;
    const check = () => {
      apiFetch<{ active: boolean }>('/api/training/me')
        .then((r) => { if (!cancelled) setTrainingActive(!!r.active); })
        .catch(() => undefined);
    };
    check();
    const timer = window.setInterval(check, 30000);
    window.addEventListener('focus', check);
    return () => { cancelled = true; window.clearInterval(timer); window.removeEventListener('focus', check); };
  }, [user]);

  // Real-time live sync across devices & browser tabs (Vercel batch 5).
  // Local mode: WebSocket pushes instantly; reconnect uses capped
  // exponential back-off + jitter, stops after AUTH_FAILED, and
  // resyncs bell + live views so a dropped socket never leaves a
  // stale screen. Vercel mode: no shared socket server exists, the
  // handshake fails, and the controller falls back to polling
  // /api/live/version every 45 s (DB-backed change counter), resyncing
  // the same views when it moves — honest degradation, pill shows
  // «تحديث دوري». Polling runs only while the socket is down and the
  // tab is visible; a healthy local socket means zero polling.
  // Logic lives in src/lib/liveSync.ts (unit-tested, fake timers).
  useEffect(() => {
    if (!user) return;
    const token = getStoredToken();
    if (!token) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    // Security: token is never put in the URL. It is sent once as an AUTH
    // WebSocket message after the connection opens.
    // Deployed frontend: the backend lives on another origin, so the
    // socket goes to VITE_API_URL when set (WS_URL); same-origin fallback
    // keeps local dev and the all-in-one server working unchanged.
    const wsUrl = WS_URL || `${proto}//${window.location.host}/ws`;
    const controller = new LiveSyncController({
      wsUrl,
      token,
      fetchVersion: async () => {
        const res = await apiFetch<{ version: number }>('/api/live/version');
        return res.version;
      },
      onEvent: () => setRefreshSignal((s) => s + 1),
      onNotification: (n) => notificationsStore.prepend(n as NotificationItem),
      onBellResync: () => notificationsStore.resync(),
      onViewsResync: () => setRefreshSignal((s) => s + 1),
      onState: (state) => {
        setWsState(state);
        setWsConnected(state === 'connected');
      },
    });
    const onVisibility = () => controller.setVisible(document.visibilityState === 'visible');
    const onOnline = () => controller.notifyOnline();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', onOnline);
    controller.setVisible(document.visibilityState === 'visible');
    controller.start();
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onOnline);
      controller.stop();
    };
  }, [user]);

  // Digest checks (no scheduler in the server): on login and whenever
  // the Front Desk opens, run the idempotent on-open checks — arrivals
  // / departures today, overdue checkout, deposit unpaid, no-show, FX
  // stale. Date-scoped dedup keys make repeat calls no-ops.
  useEffect(() => {
    if (!user) return;
    if (activeRoute !== 'dashboard' && activeRoute !== 'frontdesk') return;
    let cancelled = false;
    runNotificationDigests().then((created) => {
      if (!cancelled && created.length > 0) notificationsStore.resync();
    });
    return () => {
      cancelled = true;
    };
  }, [user, activeRoute]);

  const handleLogin = (token: string, u: UserSession, p: HotelProperty) => {
    setStoredToken(token);
    setUser(u);
    setProperty(p);
    setOpenTabs([]);
    setVisitedRoutes(['dashboard']);
    setActiveRoute('dashboard');
  };

  const handleLogout = async () => {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST', body: '{}' });
    } catch {
      // ignore
    }
    setStoredToken(null);
    setUser(null);
    setOpenTabs([]);
    setVisitedRoutes(['dashboard']);
  };

  const handleInstallPwa = async () => {
    const promptEvt = installPrompt as unknown as { prompt?: () => Promise<void> };
    if (promptEvt?.prompt) {
      await promptEvt.prompt();
      setInstallPrompt(null);
    }
  };

  // Public guest review route (/review?token=…) — no login, the
  // expiring single-use token is the credential (migration 076).
  const isReviewRoute =
    typeof window !== 'undefined' &&
    window.location.pathname.replace(/\/$/, '') === '/review';
  if (isReviewRoute) {
    return (
      <Suspense fallback={<PageLoading />}>
        <GuestReviewPage lang={lang} setLang={setLang} />
      </Suspense>
    );
  }
  // Public guest services portal (/guest?token=…) — no login, the
  // per-stay QR token is the credential (same pattern as /review).
  const isGuestPortalRoute =
    typeof window !== 'undefined' &&
    window.location.pathname.replace(/\/$/, '') === '/guest';
  if (isGuestPortalRoute) {
    return (
      <Suspense fallback={<PageLoading />}>
        <GuestPortalPage lang={lang} setLang={setLang} />
      </Suspense>
    );
  }
  if (booting) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-950 text-white text-sm font-bold">
        Kelany Hotel Management System...
      </div>
    );
  }

  if (!user) {
    return <LoginPage lang={lang} setLang={setLang} onLogin={handleLogin} />;
  }

  if (trainingActive) {
    return (
      <div className="min-h-screen flex flex-col bg-amber-50 dark:bg-slate-950" dir="rtl">
        <div className="sticky top-0 z-50 bg-amber-500 text-white text-center font-extrabold text-sm sm:text-base px-3 py-2.5 shadow"
          style={{ backgroundImage: 'repeating-linear-gradient(45deg, rgba(0,0,0,0.12) 0 12px, transparent 12px 24px)' }}>
          وضع التدريب — بيانات وهمية • كل اللي بتعمله هنا تمرين بس ومش بيأثر على النظام الحقيقي
        </div>
        <div className="flex-1 min-h-0">
          <Suspense fallback={<PageLoading />}>
            <TrainingPage lang={lang} user={user} forced onExitTraining={() => setTrainingActive(false)} />
          </Suspense>
        </div>
      </div>
    );
  }

  return (
    <Layout
      lang={lang}
      setLang={setLang}
      dark={dark}
      setDark={setDark}
      user={user}
      property={property}
      activeRoute={activeRoute}
      openTabs={openTabs}
      onNavigate={navigate}
      onCloseTab={closeTab}
      onLogout={handleLogout}
      online={online}
      wsConnected={wsConnected}
      wsState={wsState}
      installPrompt={installPrompt}
      onInstallPwa={handleInstallPwa}
      onOpenBookingDraft={(d) => { setDraftBooking(d); navigate('reservations'); }}
      onPrefetchRoute={prefetchRoute}
    >
      {visitedRoutes.map((route) => {
        const isActive = route === activeRoute;
        const signal = isActive ? refreshSignal : (frozenSignalRef.current[route] ?? refreshSignal);
        return (
          <div key={route} style={{ display: isActive ? 'contents' : 'none' }} aria-hidden={!isActive}>
            <Suspense fallback={isActive ? <PageLoading /> : null}>
      {route === 'dashboard' && <HomePage lang={lang} property={property} user={user} onNavigate={navigate} onOpenBooking={(id) => { setFocusBookingId(id); navigate('reservations'); }} onOpenGuest={(id) => { setFocusGuestId(id); navigate('guests'); }} onOpenRoom={(id) => { setFocusRoomId(id); navigate('rooming'); }} refreshSignal={signal} online={online} installPrompt={installPrompt} onInstallPwa={handleInstallPwa} />}
      {route === 'reservations' && <ReservationsPage lang={lang} user={user} property={property} refreshSignal={signal} focusBookingId={isActive ? focusBookingId : null} onClearFocusBooking={() => setFocusBookingId(null)} onNavigate={navigate} onOpenBuffetCard={(bid) => { setFocusBookingId(bid); navigate('fb'); }} initialAction={isActive && pageAction?.route === 'reservations' ? pageAction.action : null} onActionConsumed={() => setPageAction(null)} initialDraftBooking={isActive ? draftBooking : null} onClearDraftBooking={() => setDraftBooking(null)} />}
      {route === 'calendar' && <CalendarPage lang={lang} property={property} refreshSignal={signal} onOpenBooking={(bid) => { setFocusBookingId(bid); navigate('reservations'); }} />}
      {route === 'frontdesk' && <FrontDeskPage lang={lang} user={user} property={property} refreshSignal={signal} onNavigate={navigate} />}
      {route === 'shifts' && <ShiftsPage lang={lang} user={user} property={property} refreshSignal={signal} onNavigate={navigate} />}
      {route === 'night_audit' && <NightAuditPage user={user} property={property} refreshSignal={signal} />}
      {route === 'rooming' && <RoomingPage lang={lang} user={user} property={property} refreshSignal={signal} focusRoomId={isActive ? focusRoomId : null} onClearFocusRoom={() => setFocusRoomId(null)} onNavigate={navigate} onOpenBuffetCard={(bid) => { setFocusBookingId(bid); navigate('fb'); }} onOpenBooking={(bid) => { setFocusBookingId(bid); navigate('reservations'); }} />}
      {route === 'rooms' && <RoomsPage lang={lang} property={property} user={user} refreshSignal={signal} initialAction={isActive && pageAction?.route === 'rooms' ? pageAction.action : null} onActionConsumed={() => setPageAction(null)} />}
      {route === 'guests' && <GuestsPage lang={lang} user={user} refreshSignal={signal} focusGuestId={isActive ? focusGuestId : null} onClearFocusGuest={() => setFocusGuestId(null)} initialAction={isActive && pageAction?.route === 'guests' ? pageAction.action : null} onActionConsumed={() => setPageAction(null)} onNavigate={navigate} />}
      {route === 'guest_register' && <GuestRegisterPage lang={lang} user={user} property={property} refreshSignal={signal} />}
      {route === 'ocr' && <OcrPage lang={lang} user={user} refreshSignal={signal} initialAction={isActive && pageAction?.route === 'ocr' ? pageAction.action : null} onActionConsumed={() => setPageAction(null)} onNavigate={navigate} />}
      {route === 'approvals' && <ApprovalsPage lang={lang} user={user} property={property} refreshSignal={signal} />}
      {route === 'profit_distribution' && <ProfitDistributionPage lang={lang} user={user} property={property} refreshSignal={signal} />}
      {route === 'accounting' && <AccountingPage lang={lang} property={property} refreshSignal={signal} onNavigate={navigate} />}
      {route === 'cash' && <CashPage lang={lang} property={property} refreshSignal={signal} />}
      {route === 'expenses' && <ExpensesPage lang={lang} property={property} refreshSignal={signal} user={user} />}
      {route === 'containers' && <ContainersPage lang={lang} property={property} refreshSignal={signal} />}
      {route === 'inventory' && <InventoryPage lang={lang} property={property} refreshSignal={signal} user={user} />}
      {route === 'fb' && <FbPage lang={lang} property={property} refreshSignal={signal} focusBookingId={isActive ? focusBookingId : null} onClearFocusBooking={() => setFocusBookingId(null)} />}
      {route === 'laundry' && <LaundryPage lang={lang} property={property} refreshSignal={signal} />}
      {route === 'tours' && <ToursPage lang={lang} property={property} refreshSignal={signal} />}
      {route === 'housekeeping' && <HousekeepingPage lang={lang} refreshSignal={signal} onNavigate={navigate} />}
      {route === 'hr' && <HrPage lang={lang} property={property} refreshSignal={signal} user={user} onNavigate={navigate} />}
      {route === 'hr_employees' && <HrEmployeesPage lang={lang} property={property} refreshSignal={signal} user={user} />}
      {route === 'hr_attendance' && <HrAttendancePage lang={lang} property={property} refreshSignal={signal} user={user} />}
      {route === 'hr_advances' && <HrAdvancesPage lang={lang} property={property} refreshSignal={signal} user={user} />}
      {route === 'hr_payroll' && <HrPayrollPage lang={lang} property={property} refreshSignal={signal} user={user} />}
      {route === 'users' && <UsersPage lang={lang} property={property} refreshSignal={signal} user={user} />}
      {route === 'roles' && <RolesPage lang={lang} property={property} refreshSignal={signal} user={user} />}
      {route === 'reports' && <ReportsPage lang={lang} property={property} refreshSignal={signal} />}
      {route === 'settings' && <SettingsPage lang={lang} property={property} refreshSignal={signal} user={user} onNavigate={navigate} />}
      {route === 'channels' && <ChannelsPage lang={lang} property={property} refreshSignal={signal} />}
      {route === 'admin' && <AdminPage lang={lang} property={property} refreshSignal={signal} />}
      {route === 'notifications' && <NotificationsPage lang={lang} user={user} onNavigate={navigate} />}
      {route === 'myboard' && <MyBoardPage lang={lang} user={user} property={property} refreshSignal={signal} onNavigate={navigate} />}
      {route === 'my_devices' && <MyDevicesPage lang={lang} user={user} onNavigate={navigate} />}
      {route === 'training' && <TrainingPage lang={lang} user={user} onTrainingActivated={() => setTrainingActive(true)} />}
      {route === 'whatsapp' && <WhatsAppPage lang={lang} user={user} refreshSignal={signal} />}
      {route === 'reviews' && <ReviewsPage lang={lang} user={user} refreshSignal={signal} />}
      {route === 'guest_requests' && <GuestRequestsPage lang={lang} user={user} refreshSignal={signal} />}
            </Suspense>
          </div>
        );
      })}
    </Layout>
  );
}
