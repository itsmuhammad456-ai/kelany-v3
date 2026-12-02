import React, { useEffect, useState } from 'react';
import type { HotelProperty, Lang, RouteKey, UserSession } from './types';
import { apiFetch, getStoredToken, setStoredToken } from './lib/api';
import { Layout } from './components/Layout';
import { LoginPage } from './pages/LoginPage';
import { HomePage } from './pages/HomePage';
import { ReservationsPage } from './pages/ReservationsPage';
import { CalendarPage } from './pages/CalendarPage';
import { FrontDeskPage } from './pages/FrontDeskPage';
import { RoomsPage } from './pages/RoomsPage';
import { GuestsPage } from './pages/GuestsPage';
import { OcrPage } from './pages/OcrPage';
import { ApprovalsPage } from './pages/ApprovalsPage';
import { AccountingPage } from './pages/AccountingPage';
import { CashPage } from './pages/CashPage';
import { ExpensesPage } from './pages/ExpensesPage';
import { ContainersPage } from './pages/ContainersPage';
import { InventoryPage } from './pages/InventoryPage';
import { FbPage, LaundryPage, ToursPage } from './pages/DepartmentsPages';
import { AdminPage, HousekeepingPage, HrPage, ReportsPage } from './pages/OperationsAdminPages';
import { SettingsPage } from './pages/SettingsPage';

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
      const valid: RouteKey[] = ['calendar', 'reservations', 'frontdesk', 'rooms', 'guests', 'ocr', 'approvals', 'fb', 'laundry', 'tours', 'accounting', 'cash', 'expenses', 'containers', 'inventory', 'housekeeping', 'hr', 'reports', 'settings', 'admin'];
      return parsed.filter((r): r is RouteKey => valid.includes(r as RouteKey));
    } catch {
      return [];
    }
  });
  const [online, setOnline] = useState<boolean>(() => (typeof navigator !== 'undefined' ? navigator.onLine : true));
  const [wsConnected, setWsConnected] = useState(false);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [installPrompt, setInstallPrompt] = useState<Event | null>(null);
  const [focusBookingId, setFocusBookingId] = useState<number | null>(null);

  useEffect(() => {
    localStorage.setItem('kelany_tabs', JSON.stringify(openTabs));
  }, [openTabs]);

  const navigate = (r: RouteKey) => {
    setActiveRoute(r);
    if (r !== 'dashboard') {
      setOpenTabs((tabs) => (tabs.includes(r) ? tabs : [...tabs, r]));
    }
  };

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

  // Real-time WebSocket sync across devices & browser tabs
  useEffect(() => {
    if (!user) return;
    const token = getStoredToken();
    if (!token) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    // Security: token is never put in the URL. It is sent once as an AUTH
    // WebSocket message after the connection opens.
    const wsUrl = `${proto}//${window.location.host}/ws`;
    let ws: WebSocket | null = null;
    let alive = true;

    const connect = () => {
      if (!alive) return;
      ws = new WebSocket(wsUrl);
      ws.onopen = () => {
        ws?.send(JSON.stringify({ type: 'AUTH', token }));
      };
      ws.onclose = () => {
        setWsConnected(false);
        if (alive) setTimeout(connect, 3500);
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'CONNECTED') {
            setWsConnected(true);
            return;
          }
          if (msg.type === 'AUTH_FAILED') {
            setWsConnected(false);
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
      ws?.close();
    };
  }, [user]);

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
      installPrompt={installPrompt}
      onInstallPwa={handleInstallPwa}
    >
      {activeRoute === 'dashboard' && <HomePage lang={lang} property={property} user={user} onNavigate={navigate} refreshSignal={refreshSignal} online={online} installPrompt={installPrompt} onInstallPwa={handleInstallPwa} />}
      {activeRoute === 'reservations' && <ReservationsPage lang={lang} user={user} property={property} refreshSignal={refreshSignal} focusBookingId={focusBookingId} onClearFocusBooking={() => setFocusBookingId(null)} onNavigate={navigate} onOpenBuffetCard={(bid) => { setFocusBookingId(bid); navigate('fb'); }} />}
      {activeRoute === 'calendar' && <CalendarPage lang={lang} property={property} refreshSignal={refreshSignal} onOpenBooking={(bid) => { setFocusBookingId(bid); navigate('reservations'); }} />}
      {activeRoute === 'frontdesk' && <FrontDeskPage lang={lang} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'rooms' && <RoomsPage lang={lang} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'guests' && <GuestsPage lang={lang} user={user} refreshSignal={refreshSignal} />}
      {activeRoute === 'ocr' && <OcrPage lang={lang} user={user} refreshSignal={refreshSignal} />}
      {activeRoute === 'approvals' && <ApprovalsPage lang={lang} user={user} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'accounting' && <AccountingPage lang={lang} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'cash' && <CashPage lang={lang} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'expenses' && <ExpensesPage lang={lang} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'containers' && <ContainersPage lang={lang} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'inventory' && <InventoryPage lang={lang} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'fb' && <FbPage lang={lang} property={property} refreshSignal={refreshSignal} focusBookingId={focusBookingId} onClearFocusBooking={() => setFocusBookingId(null)} />}
      {activeRoute === 'laundry' && <LaundryPage lang={lang} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'tours' && <ToursPage lang={lang} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'housekeeping' && <HousekeepingPage lang={lang} refreshSignal={refreshSignal} />}
      {activeRoute === 'hr' && <HrPage lang={lang} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'reports' && <ReportsPage lang={lang} property={property} refreshSignal={refreshSignal} />}
      {activeRoute === 'settings' && <SettingsPage lang={lang} property={property} refreshSignal={refreshSignal} user={user} onNavigate={navigate} />}
      {activeRoute === 'admin' && <AdminPage lang={lang} property={property} refreshSignal={refreshSignal} />}
    </Layout>
  );
}
