import React, { useEffect, useState } from 'react';
import {
  Search,
  Bell,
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
  Users,
  ScanText,
  CheckCircle2,
  UtensilsCrossed,
  Shirt,
  Compass,
  Calculator,
  Wallet,
  Boxes,
  Sparkles,
  UserCog,
  BarChart3,
  Settings,
  Shield,
  Clock3
} from 'lucide-react';
import type { HotelProperty, Lang, RouteKey, UserSession } from '../types';
import { t } from '../i18n';
import { apiFetch } from '../lib/api';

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
  installPrompt: Event | null;
  onInstallPwa: () => void;
  children: React.ReactNode;
}

const ROUTE_ICONS: Record<RouteKey, React.ComponentType<{ className?: string }>> = {
  dashboard: LayoutDashboard,
  calendar: CalendarDays,
  reservations: BookOpen,
  frontdesk: DoorOpen,
  rooms: BedDouble,
  guests: Users,
  ocr: ScanText,
  approvals: CheckCircle2,
  fb: UtensilsCrossed,
  laundry: Shirt,
  tours: Compass,
  accounting: Calculator,
  cash: Wallet,
  inventory: Boxes,
  housekeeping: Sparkles,
  hr: UserCog,
  reports: BarChart3,
  settings: Settings,
  admin: Shield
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
  installPrompt,
  onInstallPwa,
  children
}) => {
  const [searchQ, setSearchQ] = useState('');
  const [searchResults, setSearchResults] = useState<Array<{ type: string; id: number; title: string; subtitle: string; route: string }>>([]);
  const [notifOpen, setNotifOpen] = useState(false);
  const [notifications, setNotifications] = useState<Array<{ id: number; title_ar: string; title_en: string; body_ar: string; body_en: string; is_read: number; link_route: string; severity: string; created_at: string }>>([]);
  const [fxRates, setFxRates] = useState<Array<{ from: string; to: string; rate: number }>>([]);
  const [shiftOpen, setShiftOpen] = useState<boolean | null>(null);

  const loadNotifications = async () => {
    try {
      const data = await apiFetch<{ notifications: typeof notifications }>('/api/notifications');
      setNotifications(data.notifications || []);
    } catch {
      // ignore
    }
  };

  const loadFx = async () => {
    try {
      const data = await apiFetch<{ baseCurrency: string; rates: Array<{ from: string; to: string; rate: number }> }>('/api/fx/rates/all');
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

  useEffect(() => {
    loadNotifications();
    loadShift();
  }, [activeRoute]);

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

  const unreadCount = notifications.filter((n) => !n.is_read).length;

  const markAllRead = async () => {
    await apiFetch('/api/notifications/read', { method: 'POST', body: JSON.stringify({}) });
    loadNotifications();
  };

  const tabs: RouteKey[] = ['dashboard', ...openTabs.filter((r) => r !== 'dashboard')];

  return (
    <div className="h-screen flex flex-col overflow-hidden bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      {/* Offline Warning Banner */}
      {!online && (
        <div className="no-print shrink-0 bg-rose-600 text-white px-4 py-2 text-xs font-semibold flex items-center justify-center gap-2">
          <WifiOff className="w-4 h-4 shrink-0" />
          <span>{t(lang, 'offline')}</span>
        </div>
      )}

      {/* ===== Top bar (no sidebar anywhere in the system) ===== */}
      <header className="no-print shrink-0 h-14 bg-white/95 dark:bg-slate-900/95 backdrop-blur-sm border-b border-slate-200 dark:border-slate-800 px-3 sm:px-4 flex items-center gap-3">
        {/* Logo + hotel name */}
        <button onClick={() => onNavigate('dashboard')} className="flex items-center gap-2 shrink-0" title={lang === 'ar' ? 'الرئيسية' : 'Home'}>
          <span className="w-8 h-8 rounded-lg bg-amber-500 text-slate-950 font-black flex items-center justify-center text-sm">K</span>
          <span className="hidden md:block text-start leading-tight">
            <span className="block text-sm font-extrabold truncate max-w-40">
              {lang === 'ar' ? property?.name_ar || 'فندق الكيلاني' : property?.name_en || 'Kelany Hotel'}
            </span>
            <span className="block text-[10px] text-slate-400 font-semibold">Kelany HMS</span>
          </span>
        </button>

        {/* Quick search */}
        <div className="relative flex-1 min-w-0 max-w-md">
          <Search className="w-4 h-4 text-slate-400 absolute top-1/2 -translate-y-1/2 start-3" />
          <input
            type="text"
            value={searchQ}
            onChange={(e) => setSearchQ(e.target.value)}
            placeholder={t(lang, 'searchPlaceholder')}
            className="w-full ps-9 pe-3 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 focus:outline-none focus:ring-2 focus:ring-amber-500"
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
            <div className="hidden lg:flex items-center gap-2 px-2.5 py-1 rounded-full bg-slate-100 dark:bg-slate-800 text-[11px] font-bold font-mono" dir="ltr" title={lang === 'ar' ? 'أسعار الصرف' : 'Exchange rates'}>
              {fxRates.map((r) => (
                <span key={r.from}>{r.from}/{r.to} {r.rate.toFixed(2)}</span>
              ))}
            </div>
          )}

          {/* Shift status */}
          {shiftOpen !== null && (
            <button
              onClick={() => onNavigate('frontdesk')}
              className={`hidden md:flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold ${
                shiftOpen
                  ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                  : 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400'
              }`}
              title={lang === 'ar' ? 'حالة الوردية' : 'Shift status'}
            >
              <Clock3 className="w-3.5 h-3.5" />
              <span>{shiftOpen ? (lang === 'ar' ? 'وردية مفتوحة' : 'Shift open') : (lang === 'ar' ? 'لا وردية' : 'No shift')}</span>
            </button>
          )}

          {/* Connection status */}
          <div
            className={`hidden md:flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium ${
              online && wsConnected
                ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                : 'bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300'
            }`}
          >
            {online ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
            <span>{online ? t(lang, 'online') : 'Offline'}</span>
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
            className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold flex items-center gap-1"
            title="Switch Language"
          >
            <Languages className="w-4 h-4" />
            <span>{lang === 'ar' ? 'EN' : 'عربي'}</span>
          </button>

          {/* Day / night toggle — persisted in localStorage by App */}
          <button
            onClick={() => setDark(!dark)}
            className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
            title={dark ? (lang === 'ar' ? 'وضع نهاري' : 'Day mode') : (lang === 'ar' ? 'وضع ليلي' : 'Night mode')}
          >
            {dark ? <Sun className="w-4 h-4 text-amber-400" /> : <Moon className="w-4 h-4" />}
          </button>

          <div className="relative">
            <button
              onClick={() => setNotifOpen(!notifOpen)}
              className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 relative"
            >
              <Bell className="w-4 h-4" />
              {unreadCount > 0 && (
                <span className="absolute -top-1 -end-1 w-4 h-4 rounded-full bg-rose-600 text-white text-[10px] font-bold flex items-center justify-center">
                  {unreadCount > 9 ? '9+' : unreadCount}
                </span>
              )}
            </button>
            {notifOpen && (
              <div className="absolute end-0 top-full mt-2 w-80 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-2xl z-50 overflow-hidden">
                <div className="px-3 py-2 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs font-bold">
                  <span>{t(lang, 'notifications')}</span>
                  <button onClick={markAllRead} className="text-amber-600 hover:underline font-medium">
                    {t(lang, 'markAllRead')}
                  </button>
                </div>
                <div className="max-h-72 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
                  {notifications.length === 0 ? (
                    <div className="p-4 text-center text-xs text-slate-500">{t(lang, 'noData')}</div>
                  ) : (
                    notifications.map((n) => (
                      <div
                        key={n.id}
                        onClick={() => {
                          if (n.link_route) onNavigate(n.link_route.replace('/', '') as RouteKey);
                          setNotifOpen(false);
                        }}
                        className={`p-3 text-xs cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/60 ${
                          !n.is_read ? 'bg-amber-50/40 dark:bg-amber-950/20' : ''
                        }`}
                      >
                        <div className="font-semibold">{lang === 'ar' ? n.title_ar : n.title_en}</div>
                        <div className="text-slate-500 mt-0.5">{lang === 'ar' ? n.body_ar : n.body_en}</div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>

          {/* User chip + logout */}
          <div className="hidden sm:flex items-center gap-2 ps-2 border-s border-slate-200 dark:border-slate-700">
            <div className="text-end leading-tight">
              <div className="text-xs font-bold truncate max-w-28">{user.fullName}</div>
              <div className="text-[10px] text-amber-600 truncate max-w-28">
                {lang === 'ar' ? user.roleNameAr : user.roleNameEn}
              </div>
            </div>
            <button
              onClick={onLogout}
              className="p-2 rounded-lg text-rose-500 hover:bg-rose-500/10"
              title={t(lang, 'logout')}
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
          <button
            onClick={onLogout}
            className="sm:hidden p-2 rounded-lg text-rose-500 hover:bg-rose-500/10"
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
                  ? 'bg-amber-50 dark:bg-amber-950/30 text-amber-700 dark:text-amber-300 border-amber-500'
                  : 'text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 border-transparent'
              }`}
            >
              <button onClick={() => onNavigate(tabKey)} className="flex items-center gap-1 sm:gap-1.5">
                <Icon className="w-3 h-3 sm:w-3.5 sm:h-3.5" />
                <span>{routeLabel(lang, tabKey)}</span>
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
        <div className="h-full min-h-0 p-3 sm:p-4 max-w-[1600px] w-full mx-auto">{children}</div>
      </main>
    </div>
  );
};
