import React, { useEffect, useState } from 'react';
import {
  MessageCircle,
  BedDouble, BookOpen, Sparkles, Calculator, UtensilsCrossed, Shirt, Compass,
  BarChart3, UserCog, Shield, Settings, ScanText, DoorOpen, Wifi, WifiOff,
  Fingerprint, Download, X, ArrowLeft, CalendarDays, Users, CheckCircle2,
  Wallet, Boxes, Receipt, Bell, Globe, LayoutGrid, Clock3, HandCoins, KeyRound, PieChart, UserPlus, Zap, GraduationCap, MoonStar, Star, ScrollText, ConciergeBell
} from 'lucide-react';
import type { HotelProperty, Lang, RouteKey, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';
import { useNotifications } from '../lib/notifications';
import { visibleQuickActions, type QuickActionKey } from '../lib/quickActions';
import { CollectionReminderWindow } from '../components/reservations/CollectionReminderWindow';
import { CollectionListModal } from '../components/reservations/CollectionListModal';
import { GlobalSearch } from '../components/GlobalSearch';

// New home screen — the top bar + big cards replace the sidebar entirely.
// Every card carries a REAL quick number from live data (no demo numbers).
interface RoomTypeAvailability {
  id: number;
  nameAr: string;
  nameEn: string;
  total: number;
  available: number;
}

interface DashboardData {
  rooms: { total: number; available: number; occupied: number; reserved: number; dirty: number; cleaning: number; maintenance: number };
  // Rooms free TONIGHT (today → tomorrow) per room type, from the
  // bookings — the same single source the booking flow uses.
  availableByType: RoomTypeAvailability[];
  occupancyRate: number;
  arrivalsToday: number;
  departuresToday: number;
  revenueToday: number | null;
  revenueMonth: number | null;
  expensesMonth: number | null;
  netOperatingMonth: number | null;
  receivables: number | null;
  receivablesFxUnconvertedCurrencies?: string[];
  pendingPaymentsAmount: number | null;
  pendingPaymentsCount: number | null;
  pendingApprovalsCount: number | null;
  fbSalesMonth: number | null;
  laundrySalesMonth: number | null;
  toursSalesMonth: number | null;
  cashTotal: number | null;
  inventoryValue: number | null;
  lowStockCount: number | null;
  openMaintenance: number | null;
  // Speed batch B: home badge counters merged into /api/dashboard
  // (was ~11 separate requests). Null = no permission for that card.
  homeBadges?: {
    employeesCount: number | null;
    usersCount: number | null;
    rolesCount: number | null;
    guestsCount: number | null;
    containersCount: { total: number; shared: number } | null;
    partnerPayable: number | null;
    channelSummary: { openConflicts: number; receivable: { total: number } } | null;
    fbShift: ShiftInfo | null;
    fdShift: { number: string; name: string; status: string; pendingCount: number; pendingTotal: number } | null;
    collections: { rows: number; overdueRows: number } | null;
  };
}

interface ShiftInfo {
  id: number; status: string; opened_at: string; opening_cash: number; opened_by_name?: string | null;
}

interface HomeCard {
  key: string;
  route: RouteKey | 'offline';
  icon: React.ComponentType<{ className?: string }>;
  tone: string;
  perm?: string | string[];
  titleAr: string; titleEn: string;
  value: string;
  subAr: string; subEn: string;
}

interface HomeGroup { labelAr: string; labelEn: string; cards: HomeCard[] }

export const HomePage: React.FC<{
  lang: Lang;
  property: HotelProperty | null;
  user: UserSession;
  onNavigate: (r: RouteKey, action?: string) => void;
  onOpenBooking: (id: number) => void;
  onOpenGuest: (id: number) => void;
  onOpenRoom: (id: number) => void;
  refreshSignal: number;
  online: boolean;
  installPrompt: Event | null;
  onInstallPwa: () => void;
}> = ({ lang, property, user, onNavigate, onOpenBooking, onOpenGuest, onOpenRoom, refreshSignal, online, installPrompt, onInstallPwa }) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const [data, setData] = useState<DashboardData | null>(null);
  const [shift, setShift] = useState<ShiftInfo | null>(null);
  // FD shift (drawer → treasury): current shift + pending envelope ops.
  const [fdShift, setFdShift] = useState<{ number: string; name: string; status: string; pendingCount: number; pendingTotal: number } | null>(null);
  const [empCount, setEmpCount] = useState<number | null>(null);
  const [usersCount, setUsersCount] = useState<number | null>(null);
  const [rolesCount, setRolesCount] = useState<number | null>(null);
  const [guestsCount, setGuestsCount] = useState<number | null>(null);
  const [containersCount, setContainersCount] = useState<{ total: number; shared: number } | null>(null);
  const [channelSummary, setChannelSummary] = useState<{ openConflicts: number; receivable: { total: number } } | null>(null);
  const [partnerPayable, setPartnerPayable] = useState<number | null>(null);
  const [offlineOpen, setOfflineOpen] = useState(false);
  // Live unread count for the Notifications card (shared store).
  const { unreadCount } = useNotifications();
  // Daily collections (migration 034): quiet badge count for the card.
  const isManager = ['HOTEL_MANAGER', 'SYSTEM_ADMIN', 'FRONT_DESK_MANAGER'].includes(user.roleCode);
  const [collections, setCollections] = useState<{ rows: number; overdueRows: number } | null>(null);
  const [whatsappPending, setWhatsappPending] = useState<number | null>(null);
  const [listOpen, setListOpen] = useState(false);

  // Speed batch B: ONE dashboard request carries every home badge
  // counter (homeBadges) — no more hr/overview + admin/users +
  // admin/roles + guests + containers + profit + channels + shifts +
  // collections fan-out on every home load.
  const loadDashboard = () => {
    apiFetch<DashboardData>('/api/dashboard')
      .then((r) => {
        setData(r);
        const b = r.homeBadges;
        if (!b) return;
        setShift(b.fbShift || null);
        setFdShift(b.fdShift || null);
        setEmpCount(b.employeesCount);
        setUsersCount(b.usersCount);
        setRolesCount(b.rolesCount);
        setGuestsCount(b.guestsCount);
        setContainersCount(b.containersCount);
        setPartnerPayable(b.partnerPayable);
        setChannelSummary(b.channelSummary);
        setCollections(b.collections);
      })
      .catch(() => undefined);
  };
  const loadCollections = loadDashboard;

  useEffect(() => {
    loadDashboard();
    // eslint-disable-next-line react-hooks/exhaustive-deps
    // Guest WhatsApp queue (migration 072): ready-to-send count.
    if (user.permissions?.includes('whatsapp.view')) {
      apiFetch<{ pendingDue: number }>('/api/whatsapp/queue?status=PENDING&dueOnly=1&limit=1')
        .then((r) => setWhatsappPending(r.pendingDue ?? 0))
        .catch(() => setWhatsappPending(null));
    }
  }, [refreshSignal]);

  const perms = new Set(user.permissions);
  // A card may name several equivalent permissions (new HR codes with
  // their legacy fallback): showing needs ANY of them. The new
  // users.view / roles.view codes only exist after migration 037, so
  // the legacy admin.users fallback keeps the cards visible until then.
  const can = (perm?: string | string[]) => !perm || (Array.isArray(perm) ? perm.some((p) => perms.has(p)) : perms.has(perm));
  const canSearch = perms.has('guests.view') || perms.has('reservations.view') || perms.has('rooms.view');
  const canHousekeeping = perms.has('housekeeping.view') || perms.has('maintenance.view');
  const canAdmin = perms.has('admin.users') || perms.has('admin.settings') || perms.has('admin.audit');

  const d = data;
  const needCare = (d?.rooms.dirty || 0) + (d?.rooms.cleaning || 0) + (d?.rooms.maintenance || 0);
  const shiftOpen = shift?.status === 'OPEN';

  // Quick actions (program item 6, GAP §6): one tap from the home
  // screen into the flow that already exists — never a rebuilt flow.
  // Each button shows only for a user who holds that action's own
  // permission; the whole row hides when the user holds none.
  const quickActions = visibleQuickActions(user.permissions);
  const QUICK_ACTION_UI: Record<QuickActionKey, { icon: React.ComponentType<{ className?: string }>; titleAr: string; titleEn: string }> = {
    checkin: { icon: DoorOpen, titleAr: 'تسجيل دخول', titleEn: 'Check-in' },
    'new-booking': { icon: BookOpen, titleAr: 'حجز جديد', titleEn: 'New Booking' },
    'new-guest': { icon: UserPlus, titleAr: 'إضافة نزيل', titleEn: 'Add Guest' },
    'new-room': { icon: BedDouble, titleAr: 'إضافة غرفة', titleEn: 'Add Room' }
  };

  const groups: HomeGroup[] = [
    {
      labelAr: 'العمليات', labelEn: 'Operations',
      cards: [
        { key: 'reservations', route: 'reservations', icon: BookOpen, tone: 'text-blue-600 bg-blue-50 dark:bg-blue-950/50', perm: 'reservations.view', titleAr: 'الحجوزات', titleEn: 'Reservations', value: String(d?.arrivalsToday ?? 0), subAr: 'واصل اليوم', subEn: 'Arrivals today' },
        { key: 'rooming', route: 'rooming', icon: LayoutGrid, tone: 'text-[#0d2a45] bg-amber-50 dark:bg-amber-950/50', perm: 'rooms.view', titleAr: 'التسكين', titleEn: 'Rooming', value: `${d?.rooms.occupied ?? 0}/${d?.rooms.total ?? 0}`, subAr: 'كروكي الغرف — ادخل أي غرفة', subEn: 'Room map — enter any room' },
        { key: 'calendar', route: 'calendar', icon: CalendarDays, tone: 'text-teal-600 bg-teal-50 dark:bg-teal-950/50', perm: 'reservations.view', titleAr: 'التقويم', titleEn: 'Calendar', value: String(d?.arrivalsToday ?? 0), subAr: 'وصول اليوم', subEn: 'Arrivals today' },
        { key: 'channels', route: 'channels', icon: Globe, tone: 'text-sky-600 bg-sky-50 dark:bg-sky-950/50', perm: 'reservations.view', titleAr: 'القنوات والربط', titleEn: 'Channels & Sync', value: channelSummary ? String(channelSummary.openConflicts) : '—', subAr: channelSummary ? `تعارضات مفتوحة • مستحق ${fmtMoney(channelSummary.receivable?.total || 0, cur)}` : 'بوكينج / إير بي إن بي', subEn: channelSummary ? `Open conflicts • receivable ${fmtMoney(channelSummary.receivable?.total || 0, cur)}` : 'Booking.com / Airbnb' },
        { key: 'guests', route: 'guests', icon: Users, tone: 'text-cyan-600 bg-cyan-50 dark:bg-cyan-950/50', perm: 'guests.view', titleAr: 'الضيوف', titleEn: 'Guests', value: guestsCount === null ? '—' : guestsCount >= 100 ? '100+' : String(guestsCount), subAr: 'نزيل مسجل', subEn: 'Registered guests' },
        { key: 'guest_register', route: 'guest_register', icon: ScrollText, tone: 'text-[#0d2a45] bg-amber-50 dark:bg-amber-950/50', perm: 'guests.manage', titleAr: 'كشف النزلاء', titleEn: 'Guest Register', value: String(d?.arrivalsToday ?? 0), subAr: 'كشف رسمي يومي — طباعة وتصدير', subEn: 'Official daily register — print & export' },
        { key: 'housekeeping', route: 'housekeeping', icon: Sparkles, tone: 'text-violet-600 bg-violet-50 dark:bg-violet-950/50', titleAr: 'النظافة', titleEn: 'Housekeeping', value: String(needCare), subAr: 'غرف تحتاج عناية', subEn: 'Rooms need attention' },
        { key: 'whatsapp', route: 'whatsapp', icon: MessageCircle, tone: 'text-emerald-600 bg-emerald-50 dark:bg-emerald-950/50', perm: 'whatsapp.view', titleAr: 'رسائل واتساب', titleEn: 'Guest WhatsApp', value: whatsappPending === null ? '—' : String(whatsappPending), subAr: 'رسالة جاهزة للإرسال بضغطة', subEn: 'Ready to send, one tap' },
        { key: 'notifications', route: 'notifications', icon: Bell, tone: 'text-rose-600 bg-rose-50 dark:bg-rose-950/50', titleAr: 'الإشعارات', titleEn: 'Notifications', value: String(unreadCount), subAr: 'غير مقروء', subEn: 'Unread' },
        { key: 'reviews', route: 'reviews', icon: Star, tone: 'text-amber-600 bg-amber-50 dark:bg-amber-950/50', perm: ['reviews.view', 'reviews.invite'], titleAr: 'تقييمات النزلاء', titleEn: 'Guest Reviews', value: '★', subAr: 'رابط تقييم بعد المغادرة وتنبيه فوري عند التقييم المنخفض', subEn: 'Post-checkout review link, instant low-rating alert' },
        { key: 'guest_requests', route: 'guest_requests', icon: ConciergeBell, tone: 'text-rose-600 bg-rose-50 dark:bg-rose-950/50', perm: ['guest_portal.view', 'guest_portal.issue'], titleAr: 'طلبات النزلاء', titleEn: 'Guest Requests', value: 'QR', subAr: 'طلبات النزيل من QR الغرفة — تنظيف وبوفيه وSOS لحظيًا', subEn: 'Guest requests from the room QR — cleaning, buffet, SOS live' },
        { key: 'collections', route: 'frontdesk', icon: HandCoins, tone: 'text-amber-600 bg-amber-50 dark:bg-amber-950/50', perm: 'frontdesk.operate', titleAr: 'التحصيل اليومي', titleEn: 'Daily Collections', value: collections ? String(collections.rows) : '—', subAr: collections ? `غرف عليها تحصيل${collections.overdueRows > 0 ? ` • ${collections.overdueRows} متأخرة` : ''}` : 'تحصيل يومي للنزلاء', subEn: collections ? `Rooms due${collections.overdueRows > 0 ? ` • ${collections.overdueRows} overdue` : ''}` : 'Daily guest collections' }
      ].filter((c) => c.key === 'housekeeping' ? canHousekeeping : can(c.perm)) as HomeCard[]
    },
    {
      labelAr: 'المالية', labelEn: 'Finance',
      cards: [
        { key: 'accounting', route: 'accounting', icon: Calculator, tone: 'text-amber-600 bg-amber-50 dark:bg-amber-950/50', perm: 'accounting.view', titleAr: 'المحاسبة', titleEn: 'Accounting', value: fmtMoney(d?.revenueMonth || 0, cur), subAr: 'إيراد الشهر', subEn: 'Revenue this month' },
        { key: 'cash', route: 'cash', icon: Wallet, tone: 'text-emerald-600 bg-emerald-50 dark:bg-emerald-950/50', perm: 'cash.view', titleAr: 'الخزائن والبنوك', titleEn: 'Cash & Banks', value: fmtMoney(d?.cashTotal || 0, cur), subAr: 'إجمالي الخزن والحاويات', subEn: 'Cash & containers total' },
        { key: 'expenses', route: 'expenses', icon: Receipt, tone: 'text-rose-600 bg-rose-50 dark:bg-rose-950/50', titleAr: 'المصروفات', titleEn: 'Expenses', value: fmtMoney(d?.expensesMonth || 0, cur), subAr: 'مصروفات الشهر', subEn: 'Expenses this month' },
        { key: 'containers', route: 'containers', icon: Boxes, tone: 'text-violet-600 bg-violet-50 dark:bg-violet-950/50', perm: 'cash.view', titleAr: 'إدارة الحاويات', titleEn: 'Containers Management', value: containersCount === null ? '—' : String(containersCount.total), subAr: containersCount ? `حاوية • ${containersCount.shared} مشتركة` : 'إدارة وربط الحاويات', subEn: containersCount ? `${containersCount.total} containers • ${containersCount.shared} shared` : 'Manage & link containers' },
        { key: 'approvals', route: 'approvals', icon: CheckCircle2, tone: 'text-amber-600 bg-amber-50 dark:bg-amber-950/50', perm: 'approvals.view', titleAr: 'الاعتمادات', titleEn: 'Approvals', value: String(d?.pendingApprovalsCount ?? 0), subAr: 'بانتظار القرار', subEn: 'Pending decision' },
        { key: 'profit_distribution', route: 'profit_distribution', icon: PieChart, tone: 'text-sky-600 bg-sky-50 dark:bg-sky-950/50', perm: ['profit_distribution.manage', 'profit_distribution.view', 'owner_reports.view'], titleAr: 'الأرباح وتقرير المالك', titleEn: 'Profit Distribution', value: partnerPayable === null ? '—' : fmtMoney(partnerPayable, cur), subAr: 'مستحقات شركاء (2305)', subEn: 'Partner payables (2305)' },
        { key: 'shifts', route: 'shifts', icon: Clock3, tone: 'text-teal-600 bg-teal-50 dark:bg-teal-950/50', perm: 'shifts.view', titleAr: 'الورديات', titleEn: 'Shifts', value: fdShift ? (fdShift.status === 'OPEN' ? `${fdShift.pendingCount}` : fdShift.status === 'CLOSED' ? '!' : '✓') : '—', subAr: fdShift ? (fdShift.status === 'OPEN' ? `${fdShift.name === 'MORNING' ? 'صباحية' : fdShift.name === 'EVENING' ? 'مسائية' : 'ليلية'} مفتوحة • ${fdShift.pendingCount} معلّقة • ${fmtMoney(fdShift.pendingTotal, cur)}` : fdShift.status === 'CLOSED' ? 'وردية مغلقة بانتظار الاستلام' : 'آخر وردية مُستلَمة') : 'لا توجد وردية', subEn: fdShift ? (fdShift.status === 'OPEN' ? `${fdShift.pendingCount} pending • ${fmtMoney(fdShift.pendingTotal, cur)}` : fdShift.status === 'CLOSED' ? 'Closed shift awaiting receive' : 'Last shift received') : 'No shift' },
        { key: 'night_audit', route: 'night_audit', icon: MoonStar, tone: 'text-indigo-600 bg-indigo-50 dark:bg-indigo-950/50', perm: ['night_audit.view', 'night_audit.close'], titleAr: 'إقفال اليوم', titleEn: 'Night Audit', value: '🌙', subAr: 'مراجعة اليوم وتوقيع المدير', subEn: 'Day review & manager sign-off' },
        { key: 'inventory', route: 'inventory', icon: Boxes, tone: 'text-orange-600 bg-orange-50 dark:bg-orange-950/50', perm: 'inventory.view', titleAr: 'المخزون', titleEn: 'Inventory', value: fmtMoney(d?.inventoryValue || 0, cur), subAr: (d?.lowStockCount || 0) > 0 ? `قيمة المخزون • ⚠ ${d?.lowStockCount} صنف ناقص` : 'قيمة المخزون', subEn: (d?.lowStockCount || 0) > 0 ? `Stock value • ⚠ ${d?.lowStockCount} low` : 'Stock value' }
      ].filter((c) => can(c.perm)) as HomeCard[]
    },
    {
      labelAr: 'الخدمات', labelEn: 'Services',
      cards: [
        { key: 'fb', route: 'fb', icon: UtensilsCrossed, tone: 'text-orange-600 bg-orange-50 dark:bg-orange-950/50', perm: 'fb.view', titleAr: 'البوفيه', titleEn: 'Buffet', value: fmtMoney(d?.fbSalesMonth || 0, cur), subAr: 'مبيعات الشهر', subEn: 'Sales this month' },
        { key: 'laundry', route: 'laundry', icon: Shirt, tone: 'text-sky-600 bg-sky-50 dark:bg-sky-950/50', perm: 'laundry.view', titleAr: 'مغسلة الملابس', titleEn: 'Laundry', value: fmtMoney(d?.laundrySalesMonth || 0, cur), subAr: 'مبيعات الشهر', subEn: 'Sales this month' },
        { key: 'tours', route: 'tours', icon: Compass, tone: 'text-purple-600 bg-purple-50 dark:bg-purple-950/50', perm: 'tours.view', titleAr: 'الرحلات', titleEn: 'Tours', value: fmtMoney(d?.toursSalesMonth || 0, cur), subAr: 'مبيعات الشهر', subEn: 'Sales this month' }
      ].filter((c) => can(c.perm)) as HomeCard[]
    },
    {
      labelAr: 'الإدارة', labelEn: 'Management',
      cards: [
        { key: 'reports', route: 'reports', icon: BarChart3, tone: 'text-indigo-600 bg-indigo-50 dark:bg-indigo-950/50', perm: 'reports.view', titleAr: 'التقارير', titleEn: 'Reports', value: fmtMoney(d?.netOperatingMonth || 0, cur), subAr: 'صافي تشغيل الشهر', subEn: 'Net operating / month' },
        { key: 'rooms', route: 'rooms', icon: BedDouble, tone: 'text-teal-600 bg-teal-50 dark:bg-teal-950/50', perm: 'rooms.view', titleAr: 'المباني والغرف', titleEn: 'Buildings & Rooms', value: `${d?.rooms.occupied ?? 0}/${d?.rooms.total ?? 0}`, subAr: `إشغال ${d?.occupancyRate ?? 0}٪`, subEn: `Occupancy ${d?.occupancyRate ?? 0}%` },
        { key: 'hr', route: 'hr', icon: UserCog, tone: 'text-rose-600 bg-rose-50 dark:bg-rose-950/50', perm: 'hr.view', titleAr: 'الموظفون', titleEn: 'Employees', value: empCount === null ? '—' : String(empCount), subAr: 'موظف • حضور • سلف • رواتب', subEn: 'Employees • attendance • advances • payroll' },
        { key: 'users', route: 'users', icon: Users, tone: 'text-sky-600 bg-sky-50 dark:bg-sky-950/50', perm: ['users.view', 'users.manage', 'admin.users'], titleAr: 'المستخدمون', titleEn: 'Users', value: usersCount === null ? '—' : String(usersCount), subAr: 'إنشاء وتعطيل وربط موظف', subEn: 'Create, deactivate & link employee' },
        { key: 'roles', route: 'roles', icon: KeyRound, tone: 'text-violet-600 bg-violet-50 dark:bg-violet-950/50', perm: ['roles.view', 'roles.manage', 'admin.users'], titleAr: 'الأدوار والصلاحيات', titleEn: 'Roles & Permissions', value: rolesCount === null ? '—' : String(rolesCount), subAr: 'دور • صلاحيات • سجل تغييرات', subEn: 'Roles • permissions • change log' },
        { key: 'admin', route: 'admin', icon: Shield, tone: 'text-slate-600 bg-slate-100 dark:bg-slate-800', titleAr: 'الإدارة والأمان', titleEn: 'Admin & Security', value: usersCount === null ? '—' : String(usersCount), subAr: 'تدقيق ونسخ احتياطي', subEn: 'Audit & backups' },
        { key: 'settings', route: 'settings', icon: Settings, tone: 'text-slate-600 bg-slate-100 dark:bg-slate-800', perm: 'admin.settings', titleAr: 'الإعدادات', titleEn: 'Settings', value: cur, subAr: 'العملة الأساسية', subEn: 'Base currency' },
        { key: 'training', route: 'training', icon: GraduationCap, tone: 'text-amber-600 bg-amber-50 dark:bg-amber-950/50', perm: 'users.manage', titleAr: 'وضع التدريب', titleEn: 'Training Mode', value: 'وهمي', subAr: 'تمرين الموظف الجديد ببيانات وهمية معزولة', subEn: 'Train new staff on isolated fake data' },
        { key: 'ocr', route: 'ocr', icon: ScanText, tone: 'text-cyan-600 bg-cyan-50 dark:bg-cyan-950/50', perm: 'ocr.scan', titleAr: 'الذكاء المساعد', titleEn: 'AI Assistant', value: 'OCR', subAr: 'مسح بطاقة / جواز', subEn: 'Scan ID / passport' },
        { key: 'frontdesk', route: 'frontdesk', icon: DoorOpen, tone: 'text-emerald-600 bg-emerald-50 dark:bg-emerald-950/50', perm: 'frontdesk.operate', titleAr: 'مركز الوردية', titleEn: 'Shift Center', value: `${d?.arrivalsToday ?? 0} / ${d?.departuresToday ?? 0}`, subAr: 'وصول / مغادرة اليوم', subEn: 'Arrivals / departures' }
      ].filter((c) => {
        if (c.key === 'admin') return canAdmin;
        return can(c.perm);
      }) as HomeCard[]
    },
    {
      labelAr: 'أدوات التطوير', labelEn: 'Dev Tools',
      cards: [
        { key: 'offline', route: 'offline', icon: online ? Wifi : WifiOff, tone: online ? 'text-emerald-600 bg-emerald-50 dark:bg-emerald-950/50' : 'text-rose-600 bg-rose-50 dark:bg-rose-950/50', titleAr: 'التشغيل دون اتصال', titleEn: 'Offline Mode', value: online ? (ar ? 'متصل' : 'Online') : (ar ? 'غير متصل' : 'Offline'), subAr: 'حالة الاتصال والتطبيق', subEn: 'Connection & app status' },
        { key: 'identity', route: 'settings', icon: Fingerprint, tone: 'text-slate-600 bg-slate-100 dark:bg-slate-800', perm: 'admin.settings', titleAr: 'الهوية والإعداد', titleEn: 'Identity & Setup', value: ar ? (property?.name_ar || 'كيلاني') : (property?.name_en || 'Kelany'), subAr: 'بيانات الفندق', subEn: 'Hotel identity' }
      ].filter((c) => can(c.perm)) as HomeCard[]
    }
  ].filter((g) => g.cards.length > 0);

  const todayStr = new Date().toLocaleDateString(ar ? 'ar-EG' : 'en-GB', { weekday: 'long', day: 'numeric', month: 'long' });

  return (
    <div className="h-full flex flex-col gap-2 overflow-hidden">
      {/* Greeting + day stats */}
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div>
          <h1 className="text-lg font-extrabold leading-tight">{ar ? 'إلى أين نبدأ اليوم؟' : 'Where do we start today?'}</h1>
          <p className="text-[11px] text-slate-500">{todayStr} • {ar ? 'اختر وحدة العمل ثم ادخل مساحة العمل.' : 'Pick a unit, then enter its workspace.'}</p>
        </div>
        <div className="hidden items-center gap-2 text-[11px] font-bold sm:flex">
          <span className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border">{ar ? 'الإشغال' : 'Occupancy'} <b className="text-amber-600">{d?.occupancyRate ?? 0}٪</b></span>
          <span className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border">{ar ? 'وصول' : 'Arrivals'} <b className="text-emerald-600">{d?.arrivalsToday ?? 0}</b></span>
          <span className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border">{ar ? 'مغادرة' : 'Departures'} <b className="text-amber-600">{d?.departuresToday ?? 0}</b></span>
          <span className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border">{ar ? 'إيراد اليوم' : "Today's revenue"} <b className="text-emerald-600">{fmtMoney(d?.revenueToday || 0, cur)}</b></span>
        </div>
      </div>

      {/* Global search (program item 13, GAP §13): one box for guest /
          booking / room, over the existing search sources. The dropdown
          overlays the page, so the row never grows the layout or adds
          scrolling. Hidden entirely for a user with none of the three
          view permissions. */}
      {canSearch && (
        <GlobalSearch lang={lang} onOpenGuest={onOpenGuest} onOpenBooking={onOpenBooking} onOpenRoom={onOpenRoom} />
      )}

      {/* Active shift card — compact horizontal strip */}
      <div className="shrink-0 rounded-xl bg-gradient-to-l from-teal-700 to-teal-500 dark:from-teal-800 dark:to-teal-600 text-white px-3 py-2 sm:px-4 sm:py-2.5 flex items-center gap-2 sm:gap-x-5 shadow-sm">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${shiftOpen ? 'bg-emerald-300 animate-pulse' : 'bg-slate-300'}`} />
          <span className="min-w-0">
            <span className="block truncate text-xs sm:text-sm font-extrabold">
              {shiftOpen ? (ar ? 'وردية صباحية نشطة' : 'Active morning shift') : (ar ? 'لا توجد وردية مفتوحة' : 'No open shift')}
              <span className="hidden font-normal opacity-80 sm:inline"> • {ar ? 'مركز الوردية — الاستقبال' : 'Shift Center — Reception'}</span>
            </span>
            <span className="block truncate text-[11px] opacity-90 sm:text-xs">
              {ar ? 'تحصيلات اليوم' : 'Collections today'}: <b>{fmtMoney(d?.revenueToday || 0, cur)}</b> • {ar ? 'معلق' : 'Pending'}: <b>{d?.pendingApprovalsCount ?? 0}</b>
              {shift && (
                <span className="hidden opacity-80 sm:inline">
                  {' • '}{ar ? 'بدأت' : 'Started'} {String(shift.opened_at || '').slice(11, 16) || '—'}
                  {shift.opened_by_name ? ` • ${shift.opened_by_name}` : ''}
                </span>
              )}
            </span>
          </span>
        </div>
        <button
          onClick={() => onNavigate('frontdesk')}
          className="shrink-0 px-2.5 py-1.5 rounded-lg bg-white text-teal-800 text-[11px] sm:text-xs font-extrabold flex items-center gap-1 hover:bg-teal-50"
        >
          {ar ? 'فتح مركز الوردية' : 'Open Shift Center'} <ArrowLeft className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Quick actions — one row, permission-gated (GAP §6). Each button
          opens the existing flow: front-desk arrivals (check-in), the
          booking wizard, the guests quick-add form, the add-room popup. */}
      {quickActions.length > 0 && (
        <div className="shrink-0 flex flex-wrap items-center gap-2" role="group" aria-label={ar ? 'إجراءات سريعة' : 'Quick actions'}>
          <span className="hidden sm:flex items-center gap-1 text-[11px] font-extrabold text-[#0d2a45]/70 dark:text-slate-400">
            <Zap className="w-3.5 h-3.5 text-amber-500" /> {ar ? 'إجراءات سريعة:' : 'Quick actions:'}
          </span>
          {quickActions.map((a) => {
            const ui = QUICK_ACTION_UI[a.key];
            const Icon = ui.icon;
            return (
              <button
                key={a.key}
                onClick={() => onNavigate(a.route, a.key)}
                className="px-3 py-2 rounded-xl bg-[#0d2a45] text-white text-xs font-extrabold flex items-center gap-1.5 shadow-sm hover:bg-[#143a5e] transition"
              >
                <Icon className="w-4 h-4 text-amber-400" />
                {ar ? ui.titleAr : ui.titleEn}
              </button>
            );
          })}
        </div>
      )}

      {/* Rooms free TONIGHT by type — from the bookings (same source as
          the booking flow), never from the room status column. */}
      <div className="shrink-0 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 px-3 py-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs shadow-2xs">
        <span className="font-extrabold flex items-center gap-1.5">
          <BedDouble className="w-4 h-4 text-teal-600" />
          {ar ? 'الغرف المتاحة الليلة حسب النوع' : 'Rooms free tonight by type'}
        </span>
        {d?.availableByType && d.availableByType.length > 0 ? (
          d.availableByType.map((t) => (
            <span key={t.id} className="text-slate-600 dark:text-slate-300">
              {ar ? t.nameAr : t.nameEn}: <b className={t.available > 0 ? 'text-emerald-600' : 'text-rose-600'}>{t.available}</b>
              <span className="text-slate-400">/{t.total}</span>
            </span>
          ))
        ) : (
          <span className="text-slate-400">—</span>
        )}
      </div>

      {/* Section cards — every group fills the full width (auto-fit grid:
          cards stretch to fill the row, no empty cells on either side).
          Each group is flex-1, so the CARDS themselves grow to fill the
          screen height evenly — no big empty bands between groups and
          none below them on wide screens. On small screens the list
          scrolls inside the page area instead. */}
      <div className="flex-1 min-h-0 flex flex-col gap-2 overflow-y-auto lg:overflow-hidden">
        {groups.map((g) => (
          <div key={g.labelAr} className="flex-1 min-h-0 flex flex-col gap-1">
            <div className="text-[11px] font-extrabold text-[#0d2a45]/70 dark:text-slate-400 shrink-0">{ar ? g.labelAr : g.labelEn}</div>
            <div className={`grid flex-1 ${g.cards.length <= 2 ? 'grid-cols-2' : 'grid-cols-3'} lg:grid-cols-[repeat(auto-fit,minmax(170px,1fr))] gap-2`}>
              {g.cards.map((c) => {
                const Icon = c.icon;
                return (
                  <button
                    key={c.key}
                    onClick={() => (c.key === 'collections' ? setListOpen(true) : c.route === 'offline' ? setOfflineOpen(true) : onNavigate(c.route as RouteKey))}
                    className="text-start h-full p-1.5 sm:p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-amber-400 transition flex items-center gap-1.5 sm:gap-2.5 shadow-2xs"
                  >
                    <span className={`w-6 h-6 sm:w-11 sm:h-11 rounded-xl ${c.tone} flex items-center justify-center shrink-0`}>
                      <Icon className="w-3.5 h-3.5 sm:w-6 sm:h-6" />
                    </span>
                    <span className="min-w-0">
                      <span className="block text-[10px] sm:text-xs font-extrabold truncate">{ar ? c.titleAr : c.titleEn}</span>
                      <span className="block text-xs sm:text-base font-black leading-tight truncate" dir="ltr">{c.value}</span>
                      <span className="hidden sm:block text-[10px] text-slate-500 truncate">{ar ? c.subAr : c.subEn}</span>
                    </span>
                    <ArrowLeft className="hidden lg:block w-4 h-4 ms-auto shrink-0 text-slate-300 dark:text-slate-600" />
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {/* Offline mode popup */}
      {offlineOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={() => setOfflineOpen(false)}>
          <div className="w-full max-w-md bg-white dark:bg-slate-900 rounded-2xl border shadow-2xl p-4 space-y-3 text-xs" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <div className="font-extrabold text-sm">{ar ? 'التشغيل دون اتصال' : 'Offline Mode'}</div>
              <button onClick={() => setOfflineOpen(false)} className="w-7 h-7 rounded-full border flex items-center justify-center" aria-label="close"><X className="w-4 h-4" /></button>
            </div>
            <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
              {online
                ? (ar ? 'أنت متصل الآن. لو الاتصال قطع، الحجز والدفع بيتحفظوا على الجهاز ويتزامنوا تلقائيًا عند عودة الاتصال من غير تكرار، ولوحة الاستقبال بتظهر كآخر نسخة محفوظة للاطّلاع.' : 'You are online now. The system is a PWA: once pages are loaded, a cached copy keeps working offline and syncs automatically when the connection returns.')
                : (ar ? 'أنت غير متصل الآن. الحجز والدفع بيتحفظوا على الجهاز دلوقتي وهيتزامنوا تلقائيًا عند عودة الاتصال — شوف الشريط اللي فوق لقائمة العمليات المحفوظة.' : 'You are offline now. Previously loaded pages keep working, and changes sync automatically when the connection returns.')}
            </p>
            <div className="flex items-center gap-2">
              <span className={`px-2.5 py-1.5 rounded-full font-bold ${online ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200' : 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-200'}`}>
                {online ? (ar ? '● متصل' : '● Online') : (ar ? '● غير متصل' : '● Offline')}
              </span>
              {installPrompt && (
                <button onClick={onInstallPwa} className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-bold flex items-center gap-1">
                  <Download className="w-3.5 h-3.5" /> {ar ? 'تثبيت التطبيق' : 'Install App'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
      {/* Daily collection reminders (migration 034): the window is a
          non-modal floating panel — never blocks the page behind it. */}
      <CollectionReminderWindow lang={lang} baseCurrency={cur} refreshSignal={refreshSignal} onOpenList={() => setListOpen(true)} />
      <CollectionListModal open={listOpen} lang={lang} baseCurrency={cur} onClose={() => setListOpen(false)} onPaid={loadCollections} isManager={isManager} />
    </div>
  );
};
