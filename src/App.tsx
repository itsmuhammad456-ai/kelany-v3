import React, { Suspense, lazy, useEffect, useState } from 'react';
import type { HotelProperty, Lang, RouteKey, UserSession } from './types';
import { apiFetch, WS_URL, getStoredToken, setStoredToken } from './lib/api';
import { Layout } from './components/Layout';
import { LoginPage } from './pages/LoginPage';
// Code-splitting (Vercel pre-cutover): every page except the login entry
// is lazy-loaded by route, so the initial bundle no longer carries all
// 30+ pages. Pages use named exports, so each lazy() maps the export to
// a default. LoginPage stays eager — it is the first paint.
const HomePage = lazy(() => import('./pages/HomePage').then((m) => ({ default: m.HomePage })));
const ReservationsPage = lazy(() => import('./pages/ReservationsPage').then((m) => ({ default: m.ReservationsPage })));
const CalendarPage = lazy(() => import('./pages/CalendarPage').then((m) => ({ default: m.CalendarPage })));
const FrontDeskPage = lazy(() => import('./pages/FrontDeskPage').then((m) => ({ default: m.FrontDeskPage })));
const ShiftsPage = lazy(() => import('./pages/ShiftsPage').then((m) => ({ default: m.ShiftsPage })));
const RoomingPage = lazy(() => import('./pages/RoomingPage').then((m) => ({ default: m.RoomingPage })));
const RoomsPage = lazy(() => import('./pages/RoomsPage').then((m) => ({ default: m.RoomsPage })));
const GuestsPage = lazy(() => import('./pages/GuestsPage').then((m) => ({ default: m.GuestsPage })));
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
const CheckInPage = lazy(() => import('./pages/CheckInPage').then((m) => ({ default: m.CheckInPage })));
import { notificationsStore, runNotificationDigests, type NotificationItem } from './lib/notifications';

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
      const valid: RouteKey[] = ['myboard', 'calendar', 'reservations', 'frontdesk', 'shifts', 'rooming', 'rooms', 'guests', 'ocr', 'approvals', 'profit_distribution', 'fb', 'laundry', 'tours', 'accounting', 'cash', 'expenses', 'containers', 'inventory', 'housekeeping', 'hr', 'hr_employees', 'hr_attendance', 'hr_advances', 'hr_payroll', 'users', 'roles', 'reports', 'settings', 'admin', 'channels', 'notifications', 'my_devices'];
      return parsed.filter((r): r is RouteKey => valid.includes(r as RouteKey));
    } catch {
      return [];
    }
  });
  const [online, setOnline] = useState<boolean>(() => (typeof navigator !== 'undefined' ? navigator.onLine : true));
  const [wsConnected, setWsConnected] = useState(false);
  // 'connected' | 'reconnecting' (retrying with back-off) | 'failed'
  // (AUTH_FAILED — the token is revoked/expired, retrying is pointless).
  const [wsState, setWsState] = useState<'connected' | 'reconnecting' | 'failed'>('reconnecting');
  const [refreshSignal, setRefreshSignal] = useState(0);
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
    rooming: ['rooms.view'],
    rooms: ['rooms.view'],
    guests: ['guests.view'],
    ocr: ['ocr.scan'],
    approvals: ['approvals.view'],
    profit_distribution: ['profit_distribution.manage'],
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
    admin: ['admin.users', 'admin.settings', 'admin.audit']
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

  // Real-time WebSocket sync across devices & browser tabs.
  // Notification events go to the notifications store (the bell updates
  // live with no navigation and no page refresh); every other event
  // keeps today's refreshSignal behaviour.
  // Reconnect uses exponential back-off (3.5s → 7s → 15s → 30s cap,
  // ±20% jitter) and STOPS after AUTH_FAILED — retrying forever on a
  // revoked token used to spin the socket pointlessly.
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
    const BACKOFF_MS = [3500, 7000, 15000, 30000];
    let ws: WebSocket | null = null;
    let alive = true;
    let authFailed = false;
    let attempt = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (!alive || authFailed) return;
      setWsState('reconnecting');
      ws = new WebSocket(wsUrl);
      ws.onopen = () => {
        ws?.send(JSON.stringify({ type: 'AUTH', token }));
      };
      ws.onclose = () => {
        setWsConnected(false);
        if (!alive || authFailed) return;
        // Exponential back-off with jitter, capped at 30s.
        const base = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
        attempt += 1;
        const delay = Math.round(base * (0.8 + Math.random() * 0.4));
        setWsState('reconnecting');
        reconnectTimer = setTimeout(connect, delay);
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'CONNECTED') {
            setWsConnected(true);
            setWsState('connected');
            attempt = 0;
            // Missed-event resync: the server stays stateless, the
            // client re-fetches the bell list on every (re)connect.
            notificationsStore.resync();
            return;
          }
          if (msg.type === 'AUTH_FAILED') {
            // The session is revoked/expired: stop retrying. The user
            // must sign in again; the pill shows the session state.
            authFailed = true;
            setWsConnected(false);
            setWsState('failed');
            ws?.close();
            return;
          }
          if (msg.type === 'NOTIFICATION_CREATED' && msg.payload?.notification) {
            notificationsStore.prepend(msg.payload.notification as NotificationItem);
            return;
          }
          if (msg.type && msg.type !== 'PONG') {
            setRefreshSignal((s) => s + 1);
          }
        } catch {
          // ignore
        }
      };
    };

    connect();
    return () => {
      alive = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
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
  };

  const handleInstallPwa = async () => {
    const promptEvt = installPrompt as unknown as { prompt?: () => Promise<void> };
    if (promptEvt?.prompt) {
      await promptEvt.prompt();
      setInstallPrompt(null);
    }
  };

  // Public QR check-in route (/check-in?token=... — no login, like
  // the login page itself. Checked BEFORE the boot/login gate so a
  // logged-out employee opening his reception link lands straight here.
  const isCheckInRoute =
    typeof window !== 'undefined' &&
    window.location.pathname.replace(/\/$/, '') === '/check-in';
  if (isCheckInRoute) {
    return (
      <Suspense fallback={<PageLoading />}>
        <CheckInPage lang={lang} setLang={setLang} />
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
    >
      <Suspense fallback={<PageLoading />}>
      {activeRoute === 'dashboard' && <HomePage lang={lang} property={property} user={user} onNavigate={navigate} onOpenBooking={(id) => { setFocusBookingId(id); navigate('reservations'); }} onOpenGuest={(id) => { setFocusGuestId(id); navigate('guests'); }} onOpenRoom={(id) => { setFocusRoomId(id); navigate('rooming'); }} refreshSignal={refreshSignal} online={online} installPrompt={installPrompt} onInstallPwa={handleInstallPwa} />}
      {activeRoute === 'reservations' && <ReservationsPage lang={lang} user={user} property={property} refreshSignal={refreshSignal} focusBookingId={focusBookingId} onClearFocusBooking={() => setFocusBookingId(null)} onNavigate={navigate} onOpenBuffetCard={(bid) => { setFocusBookingId(bid); navigate('fb'); }} initialAction={pageAction?.route === 'reservations' ? pageAction.action : null} onActionConsumed={() => setPageAction(null)} initialDraftBooking={draftBooking} onClearDraftBooking={() => setDraftBooking(null)} />}
      {activeRoute === 'calendar' && <CalendarPage lang={lang} property={property} refreshSignal={refreshSignal} onOpenBooking={(bid) => { setFocusBookingId(bid); navigate('reservations'); }} />}
      {activeRoute === 'frontdesk' && <FrontDeskPage lang={lang} user={user} property={property} refreshSignal={refreshSignal} onNavigate={navigate} />}
      {activeRoute === 'shifts' && <ShiftsPage lang={lang} user={user} property={property} refreshSignal={refreshSignal} onNavigate={navigate} />}
      {activeRoute === 'rooming' && <RoomingPage lang={lang} user={user} property={property} refreshSignal={refreshSignal} focusRoomId={focusRoomId} onClearFocusRoom={() => setFocusRoomId(null)} onNavigate={navigate} onOpenBuffetCard={(bid) => { setFocusBookingId(bid); navigate('fb'); }} onOpenBooking={(bid) => { setFocusBookingId(bid); navigate('reservations'); }} />}
      {activeRoute === 'rooms' && <RoomsPage lang={lang} property={property} user={user} refreshSignal={refreshSignal} initialAction={pageAction?.route === 'rooms' ? pageAction.action : null} onActionConsumed={() => setPageAction(null)} />}
      {activeRoute === 'guests' && <GuestsPage lang={lang} user={user} refreshSignal={refreshSignal} focusGuestId={focusGuestId} onClearFocusGuest={() => setFocusGuestId(null)} initialAction={pageAction?.route === 'guests' ? pageAction.action : null} onActionConsumed={() => setPageAction(null)} onNavigate={navigate} />}
      {activeRoute === 'ocr' && <OcrPage lang={lang} user={user} refreshSignal={refreshSignal} initialAction={pageAction?.route === 'ocr' ? pageAction.action : null} onActionConsumed={() => setPageAction(null)} />}
      {activeRoute === 'approvals' && <ApprovalsPage lang={lang} user={user} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'profit_distribution' && <ProfitDistributionPage lang={lang} user={user} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'accounting' && <AccountingPage lang={lang} property={property} refreshSignal={refreshSignal} onNavigate={navigate} />}
      {activeRoute === 'cash' && <CashPage lang={lang} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'expenses' && <ExpensesPage lang={lang} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'containers' && <ContainersPage lang={lang} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'inventory' && <InventoryPage lang={lang} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'fb' && <FbPage lang={lang} property={property} refreshSignal={refreshSignal} focusBookingId={focusBookingId} onClearFocusBooking={() => setFocusBookingId(null)} />}
      {activeRoute === 'laundry' && <LaundryPage lang={lang} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'tours' && <ToursPage lang={lang} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'housekeeping' && <HousekeepingPage lang={lang} refreshSignal={refreshSignal} onNavigate={navigate} />}
      {activeRoute === 'hr' && <HrPage lang={lang} property={property} refreshSignal={refreshSignal} user={user} onNavigate={navigate} />}
      {activeRoute === 'hr_employees' && <HrEmployeesPage lang={lang} property={property} refreshSignal={refreshSignal} user={user} />}
      {activeRoute === 'hr_attendance' && <HrAttendancePage lang={lang} property={property} refreshSignal={refreshSignal} user={user} />}
      {activeRoute === 'hr_advances' && <HrAdvancesPage lang={lang} property={property} refreshSignal={refreshSignal} user={user} />}
      {activeRoute === 'hr_payroll' && <HrPayrollPage lang={lang} property={property} refreshSignal={refreshSignal} user={user} />}
      {activeRoute === 'users' && <UsersPage lang={lang} property={property} refreshSignal={refreshSignal} user={user} />}
      {activeRoute === 'roles' && <RolesPage lang={lang} property={property} refreshSignal={refreshSignal} user={user} />}
      {activeRoute === 'reports' && <ReportsPage lang={lang} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'settings' && <SettingsPage lang={lang} property={property} refreshSignal={refreshSignal} user={user} onNavigate={navigate} />}
      {activeRoute === 'channels' && <ChannelsPage lang={lang} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'admin' && <AdminPage lang={lang} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'notifications' && <NotificationsPage lang={lang} user={user} onNavigate={navigate} />}
      {activeRoute === 'myboard' && <MyBoardPage lang={lang} user={user} property={property} refreshSignal={refreshSignal} onNavigate={navigate} />}
      {activeRoute === 'my_devices' && <MyDevicesPage lang={lang} user={user} onNavigate={navigate} />}
      </Suspense>
    </Layout>
  );
}
