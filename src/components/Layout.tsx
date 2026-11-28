import React, { useEffect, useState } from 'react';
import {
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
  Search,
  Bell,
  Sun,
  Moon,
  Languages,
  Menu,
  X,
  LogOut,
  Wifi,
  WifiOff,
  Download,
  ChevronLeft,
  ChevronRight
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
  setActiveRoute: (r: RouteKey) => void;
  onLogout: () => void;
  online: boolean;
  wsConnected: boolean;
  installPrompt: Event | null;
  onInstallPwa: () => void;
  children: React.ReactNode;
}

interface NavItem {
  key: RouteKey;
  icon: React.ComponentType<{ className?: string }>;
  perm?: string;
}

const NAV_ITEMS: NavItem[] = [
  { key: 'dashboard', icon: LayoutDashboard, perm: 'dashboard.view' },
  { key: 'calendar', icon: CalendarDays, perm: 'reservations.view' },
  { key: 'reservations', icon: BookOpen, perm: 'reservations.view' },
  { key: 'frontdesk', icon: DoorOpen, perm: 'frontdesk.operate' },
  { key: 'rooms', icon: BedDouble, perm: 'rooms.view' },
  { key: 'guests', icon: Users, perm: 'guests.view' },
  { key: 'ocr', icon: ScanText, perm: 'ocr.scan' },
  { key: 'approvals', icon: CheckCircle2, perm: 'approvals.view' },
  { key: 'fb', icon: UtensilsCrossed, perm: 'fb.view' },
  { key: 'laundry', icon: Shirt, perm: 'laundry.view' },
  { key: 'tours', icon: Compass, perm: 'tours.view' },
  { key: 'accounting', icon: Calculator, perm: 'accounting.view' },
  { key: 'cash', icon: Wallet, perm: 'cash.view' },
  { key: 'inventory', icon: Boxes, perm: 'inventory.view' },
  { key: 'housekeeping', icon: Sparkles, perm: 'housekeeping.view' },
  { key: 'hr', icon: UserCog, perm: 'hr.view' },
  { key: 'reports', icon: BarChart3, perm: 'reports.view' },
  { key: 'settings', icon: Settings, perm: 'admin.settings' },
  { key: 'admin', icon: Shield, perm: 'admin.settings' }
];

export const Layout: React.FC<LayoutProps> = ({
  lang,
  setLang,
  dark,
  setDark,
  user,
  property,
  activeRoute,
  setActiveRoute,
  onLogout,
  online,
  wsConnected,
  installPrompt,
  onInstallPwa,
  children
}) => {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [searchQ, setSearchQ] = useState('');
  const [searchResults, setSearchResults] = useState<Array<{ type: string; id: number; title: string; subtitle: string; route: string }>>([]);
  const [notifOpen, setNotifOpen] = useState(false);
  const [notifications, setNotifications] = useState<Array<{ id: number; title_ar: string; title_en: string; body_ar: string; body_en: string; is_read: number; link_route: string; severity: string; created_at: string }>>([]);

  const perms = new Set(user.permissions);
  const visibleNav = NAV_ITEMS.filter((item) => {
    if (item.key === 'housekeeping') return perms.has('housekeeping.view') || perms.has('maintenance.view');
    if (item.key === 'admin') return perms.has('admin.users') || perms.has('admin.settings') || perms.has('admin.audit');
    return !item.perm || perms.has(item.perm);
  });

  const loadNotifications = async () => {
    try {
      const data = await apiFetch<{ notifications: typeof notifications }>('/api/notifications');
      setNotifications(data.notifications || []);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    loadNotifications();
  }, [activeRoute]);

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

  return (
    <div className="min-h-screen flex bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      {/* Mobile overlay */}
      {mobileOpen && (
        <div
          className="fixed inset-0 z-40 bg-slate-900/50 backdrop-blur-xs lg:hidden"
          onClick={() => setMobileOpen(false)}
        />
      )}

      {/* Sidebar */}
      <aside
        className={`no-print fixed lg:sticky top-0 z-50 h-screen flex flex-col bg-slate-900 text-slate-100 border-e border-slate-800 transition-all duration-200 ${
          collapsed ? 'w-16' : 'w-64'
        } ${mobileOpen ? 'translate-x-0' : lang === 'ar' ? 'translate-x-full lg:translate-x-0' : '-translate-x-full lg:translate-x-0'}`}
      >
        <div className="h-14 px-3 flex items-center justify-between border-b border-slate-800">
          {!collapsed && (
            <div className="flex items-center gap-2.5 overflow-hidden">
              <div className="w-8 h-8 rounded-lg bg-amber-500 text-slate-950 font-black flex items-center justify-center shrink-0">
                K
              </div>
              <div className="truncate">
                <div className="text-sm font-bold leading-tight truncate">Kelany HMS</div>
                <div className="text-[10px] text-slate-400 truncate">
                  {lang === 'ar' ? property?.name_ar : property?.name_en}
                </div>
              </div>
            </div>
          )}
          <button
            onClick={() => setCollapsed(!collapsed)}
            className="hidden lg:flex p-1.5 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-white"
            title="Toggle Sidebar"
          >
            {collapsed ? (lang === 'ar' ? <ChevronLeft className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />) : (lang === 'ar' ? <ChevronRight className="w-4 h-4" /> : <ChevronLeft className="w-4 h-4" />)}
          </button>
          <button onClick={() => setMobileOpen(false)} className="lg:hidden p-1.5 rounded-lg hover:bg-slate-800">
            <X className="w-5 h-5" />
          </button>
        </div>

        <nav className="flex-1 overflow-y-auto py-2 px-2 space-y-0.5">
          {visibleNav.map((item) => {
            const Icon = item.icon;
            const active = activeRoute === item.key;
            return (
              <button
                key={item.key}
                onClick={() => {
                  setActiveRoute(item.key);
                  setMobileOpen(false);
                }}
                className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-xs font-medium transition-colors ${
                  active
                    ? 'bg-amber-500 text-slate-950 font-bold shadow-xs'
                    : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                }`}
                title={t(lang, item.key)}
              >
                <Icon className="w-4 h-4 shrink-0" />
                {!collapsed && <span className="truncate">{t(lang, item.key)}</span>}
              </button>
            );
          })}
        </nav>

        <div className="p-2 border-t border-slate-800 text-xs">
          {!collapsed && (
            <div className="px-2 py-1.5 mb-1 rounded-lg bg-slate-800/70">
              <div className="font-semibold truncate">{user.fullName}</div>
              <div className="text-[11px] text-amber-400 truncate">
                {lang === 'ar' ? user.roleNameAr : user.roleNameEn}
              </div>
            </div>
          )}
          <button
            onClick={onLogout}
            className="w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-rose-300 hover:bg-rose-500/10"
          >
            <LogOut className="w-4 h-4 shrink-0" />
            {!collapsed && <span>{t(lang, 'logout')}</span>}
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Offline Warning Banner */}
        {!online && (
          <div className="no-print bg-rose-600 text-white px-4 py-2 text-xs font-semibold flex items-center justify-center gap-2">
            <WifiOff className="w-4 h-4 shrink-0" />
            <span>{t(lang, 'offline')}</span>
          </div>
        )}

        {/* Top Header */}
        <header className="no-print sticky top-0 z-30 h-14 bg-white/95 dark:bg-slate-900/95 backdrop-blur-sm border-b border-slate-200 dark:border-slate-800 px-3 sm:px-5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 flex-1 max-w-xl">
            <button
              onClick={() => setMobileOpen(true)}
              className="lg:hidden p-2 rounded-lg border border-slate-200 dark:border-slate-700"
            >
              <Menu className="w-4 h-4" />
            </button>

            <div className="relative flex-1">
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
                        setActiveRoute(r || 'dashboard');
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
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2">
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

            <button
              onClick={() => setDark(!dark)}
              className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
              title="Toggle Theme"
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
                            if (n.link_route) setActiveRoute(n.link_route.replace('/', '') as RouteKey);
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
          </div>
        </header>

        <main className="flex-1 p-3 sm:p-5 max-w-[1600px] w-full mx-auto">{children}</main>
      </div>
    </div>
  );
};
