import React, { useEffect, useState } from 'react';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import {
  BedDouble,
  CalendarCheck,
  DollarSign,
  AlertTriangle,
  Clock,
  UtensilsCrossed,
  Shirt,
  Compass,
  Wallet,
  Boxes,
  Wrench,
  ArrowUpRight
} from 'lucide-react';
import type { HotelProperty, Lang, RouteKey } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';
import { errMessage } from '../lib/errors';

interface DashboardData {
  rooms: {
    total: number;
    available: number;
    occupied: number;
    reserved: number;
    dirty: number;
    cleaning: number;
    maintenance: number;
  };
  occupancyRate: number;
  arrivalsToday: number;
  departuresToday: number;
  revenueToday: number | null;
  revenueMonth: number | null;
  expensesMonth: number | null;
  netOperatingMonth: number | null;
  receivables: number | null;
  /** Currencies with no stored FX rate — their dues were EXCLUDED from receivables. */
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
  maintenanceSummary?: { open: number; urgent: number; unassigned: number; outOfOrderRooms: number } | null;
  recentApprovals: Array<{
    id: number;
    request_number: string;
    operation_type: string;
    amount: number;
    reason: string;
    requester_name: string;
  }>;
  cashBoxes: Array<{
    id: number;
    code: string;
    name_ar: string;
    name_en: string;
    box_type: string;
    current_balance: number;
    currency: string;
  }>;
}

export const DashboardPage: React.FC<{
  lang: Lang;
  property: HotelProperty | null;
  onNavigate: (r: RouteKey) => void;
  refreshSignal: number;
}> = ({ lang, property, onNavigate, refreshSignal }) => {
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState('');
  const cur = property?.currency || 'EGP';

  useEffect(() => {
    apiFetch<DashboardData>('/api/dashboard')
      .then(setData)
      .catch((e) => setError(errMessage(e)));
  }, [refreshSignal]);

  if (error) return <div className="p-4 rounded-xl bg-rose-50 text-rose-700 text-sm">{error}</div>;
  if (!data) return <div className="p-6 text-sm text-slate-500">{lang === 'ar' ? 'جاري تحميل البيانات الحية...' : 'Loading live hotel metrics...'}</div>;

  const kpis: Array<{
    labelAr: string;
    labelEn: string;
    value: string | number;
    subAr?: string;
    subEn?: string;
    route: RouteKey;
    icon: React.ComponentType<{ className?: string }>;
    tone: string;
  }> = [
    {
      labelAr: 'إجمالي الغرف / الإشغال',
      labelEn: 'Total Rooms / Occupancy',
      value: `${data.rooms.occupied}/${data.rooms.total} (${data.occupancyRate}%)`,
      subAr: `متاح: ${data.rooms.available} • محجوز: ${data.rooms.reserved}`,
      subEn: `Available: ${data.rooms.available} • Reserved: ${data.rooms.reserved}`,
      route: 'rooms',
      icon: BedDouble,
      tone: 'text-blue-600 bg-blue-50 dark:bg-blue-950/40'
    },
    {
      labelAr: 'الوصول والمغادرة اليوم',
      labelEn: 'Arrivals & Departures Today',
      value: `${data.arrivalsToday} / ${data.departuresToday}`,
      subAr: 'اضغط لفتح لوحة الاستقبال',
      subEn: 'Open Front Desk Board',
      route: 'frontdesk',
      icon: CalendarCheck,
      tone: 'text-emerald-600 bg-emerald-50 dark:bg-emerald-950/40'
    },
    {
      labelAr: 'متسخة / تنظيف / صيانة',
      labelEn: 'Dirty / Cleaning / Maint.',
      value: `${data.rooms.dirty} / ${data.rooms.cleaning} / ${data.rooms.maintenance}`,
      subAr: data.maintenanceSummary
        ? `أعطال مفتوحة: ${data.maintenanceSummary.open} • عاجلة: ${data.maintenanceSummary.urgent} • بدون تعيين: ${data.maintenanceSummary.unassigned} • غرف خارج الخدمة: ${data.maintenanceSummary.outOfOrderRooms}`
        : `أعطال مفتوحة: ${data.openMaintenance}`,
      subEn: data.maintenanceSummary
        ? `Open faults: ${data.maintenanceSummary.open} • Urgent: ${data.maintenanceSummary.urgent} • Unassigned: ${data.maintenanceSummary.unassigned} • Out of order: ${data.maintenanceSummary.outOfOrderRooms}`
        : `Open Tickets: ${data.openMaintenance}`,
      route: 'housekeeping',
      icon: Wrench,
      tone: 'text-amber-600 bg-amber-50 dark:bg-amber-950/40'
    },
    {
      labelAr: 'إيرادات اليوم / الشهر',
      labelEn: 'Revenue Today / Month',
      value: fmtMoney(data.revenueMonth, cur),
      subAr: `اليوم: ${fmtMoney(data.revenueToday, cur)}`,
      subEn: `Today: ${fmtMoney(data.revenueToday, cur)}`,
      route: 'accounting',
      icon: DollarSign,
      tone: 'text-indigo-600 bg-indigo-50 dark:bg-indigo-950/40'
    },
    {
      labelAr: 'المصروفات / صافي التشغيل',
      labelEn: 'Expenses / Net Operating',
      value: fmtMoney(data.netOperatingMonth, cur),
      subAr: `المصروفات: ${fmtMoney(data.expensesMonth, cur)}`,
      subEn: `Expenses: ${fmtMoney(data.expensesMonth, cur)}`,
      route: 'reports',
      icon: DollarSign,
      tone: 'text-teal-600 bg-teal-50 dark:bg-teal-950/40'
    },
    {
      labelAr: 'ذمم مستحقة / مدفوعات معلقة',
      labelEn: 'Receivables / Pending Payments',
      value: fmtMoney(data.receivables, cur),
      subAr: `معلق اعتماد (${data.pendingPaymentsCount}): ${fmtMoney(data.pendingPaymentsAmount, cur)}${(data.receivablesFxUnconvertedCurrencies?.length || 0) > 0 ? ` — تنبيه: لا يوجد سعر صرف لـ ${data.receivablesFxUnconvertedCurrencies!.join('، ')}، والمبلغ لا يشمل حجوزاتها` : ''}`,
      subEn: `Pending (${data.pendingPaymentsCount}): ${fmtMoney(data.pendingPaymentsAmount, cur)}${(data.receivablesFxUnconvertedCurrencies?.length || 0) > 0 ? ` — Warning: no FX rate for ${data.receivablesFxUnconvertedCurrencies!.join(', ')}, those bookings are excluded` : ''}`,
      route: 'approvals',
      icon: Clock,
      tone: 'text-rose-600 bg-rose-50 dark:bg-rose-950/40'
    },
    {
      labelAr: 'البوفيه والمطعم (الشهر)',
      labelEn: 'F&B Sales (Month)',
      value: fmtMoney(data.fbSalesMonth, cur),
      route: 'fb',
      icon: UtensilsCrossed,
      tone: 'text-orange-600 bg-orange-50 dark:bg-orange-950/40'
    },
    {
      labelAr: 'اللاندري والرحلات (الشهر)',
      labelEn: 'Laundry & Tours (Month)',
      value: fmtMoney((data.laundrySalesMonth || 0) + (data.toursSalesMonth || 0), cur),
      subAr: `لاندري: ${fmtMoney(data.laundrySalesMonth, cur)} • رحلات: ${fmtMoney(data.toursSalesMonth, cur)}`,
      subEn: `Laundry: ${fmtMoney(data.laundrySalesMonth, cur)} • Tours: ${fmtMoney(data.toursSalesMonth, cur)}`,
      route: 'tours',
      icon: Compass,
      tone: 'text-purple-600 bg-purple-50 dark:bg-purple-950/40'
    },
    {
      labelAr: 'أرصدة الخزائن والبنوك',
      labelEn: 'Cash & Bank Balances',
      value: fmtMoney(data.cashTotal, cur),
      route: 'cash',
      icon: Wallet,
      tone: 'text-emerald-700 bg-emerald-50 dark:bg-emerald-950/40'
    },
    {
      labelAr: 'قيمة المخازن / نواقص',
      labelEn: 'Inventory Value / Low Stock',
      value: fmtMoney(data.inventoryValue, cur),
      subAr: `أصناف تحت الحد: ${data.lowStockCount}`,
      subEn: `Low Stock Items: ${data.lowStockCount}`,
      route: 'inventory',
      icon: Boxes,
      tone: 'text-cyan-600 bg-cyan-50 dark:bg-cyan-950/40'
    }
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-extrabold">{lang === 'ar' ? 'لوحة التشغيل والمالية الحية' : 'Live Hotel Operations & Financial Dashboard'}</h2>
          <HelpTip text={HELP.dashboard} />
          <p className="text-xs text-slate-500">
            {lang === 'ar' ? 'اضغط على أي مؤشر للانتقال مباشرة إلى تفاصيله الفعلية' : 'Click any metric to inspect live underlying transactions'}
          </p>
        </div>
        {(data.pendingApprovalsCount || 0) > 0 && (
          <button
            onClick={() => onNavigate('approvals')}
            className="px-3.5 py-2 rounded-xl bg-amber-500 text-slate-950 text-xs font-bold flex items-center gap-2 hover:bg-amber-400"
          >
            <AlertTriangle className="w-4 h-4" />
            <span>
              {lang === 'ar'
                ? `${data.pendingApprovalsCount} عمليات بانتظار الاعتماد`
                : `${data.pendingApprovalsCount} Pending Approvals`}
            </span>
          </button>
        )}
      </div>

      {/* Compact Operational KPI Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-3">
        {kpis.map((k, idx) => {
          const Icon = k.icon;
          return (
            <button
              key={idx}
              onClick={() => onNavigate(k.route)}
              className="text-start p-3.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-amber-400 transition group shadow-2xs"
            >
              <div className="flex items-center justify-between mb-2">
                <span className={`p-2 rounded-lg ${k.tone}`}>
                  <Icon className="w-4 h-4" />
                </span>
                <ArrowUpRight className="w-3.5 h-3.5 text-slate-400 group-hover:text-amber-500" />
              </div>
              <div className="text-[11px] text-slate-500 font-medium">{lang === 'ar' ? k.labelAr : k.labelEn}</div>
              <div className="text-base font-extrabold mt-0.5 truncate">{k.value}</div>
              {(k.subAr || k.subEn) && (
                <div className="text-[11px] text-slate-500 mt-1 truncate">{lang === 'ar' ? k.subAr : k.subEn}</div>
              )}
            </button>
          );
        })}
      </div>

      {/* Split Panels: Pending Approvals & Cash Boxes */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <h3 className="text-sm font-bold">{lang === 'ar' ? 'العمليات المعلقة بانتظار الموافقة' : 'Pending Approval Queue'}</h3>
            <button onClick={() => onNavigate('approvals')} className="text-xs text-amber-600 font-semibold hover:underline">
              {lang === 'ar' ? 'فتح مركز الموافقات' : 'Open Approval Center'}
            </button>
          </div>
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {data.recentApprovals.length === 0 ? (
              <div className="p-4 text-xs text-slate-500 text-center">{lang === 'ar' ? 'لا توجد موافقات معلقة' : 'No pending approvals'}</div>
            ) : (
              data.recentApprovals.map((a) => (
                <div key={a.id} className="px-4 py-2.5 flex items-center justify-between text-xs hover:bg-slate-50 dark:hover:bg-slate-800/40">
                  <div>
                    <div className="font-bold">
                      {a.request_number} • <span className="text-amber-600">{a.operation_type}</span>
                    </div>
                    <div className="text-slate-500">{a.requester_name} — {a.reason}</div>
                  </div>
                  <div className="font-bold text-slate-900 dark:text-white">{fmtMoney(a.amount, cur)}</div>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <h3 className="text-sm font-bold">{lang === 'ar' ? 'أرصدة الخزائن والبنوك المعتمدة' : 'Approved Cash & Bank Balances'}</h3>
            <button onClick={() => onNavigate('cash')} className="text-xs text-amber-600 font-semibold hover:underline">
              {lang === 'ar' ? 'إدارة الخزائن' : 'Manage Cash Boxes'}
            </button>
          </div>
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {data.cashBoxes.map((cb) => (
              <div key={cb.id} className="px-4 py-2.5 flex items-center justify-between text-xs">
                <div>
                  <div className="font-bold">{lang === 'ar' ? cb.name_ar : cb.name_en}</div>
                  <div className="text-[11px] text-slate-500 font-mono">{cb.code} • {cb.box_type}</div>
                </div>
                <div className="font-extrabold text-emerald-600 dark:text-emerald-400">
                  {fmtMoney(cb.current_balance, cb.currency)}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Quick Dept Shortcuts */}
      <div className="flex flex-wrap gap-2">
        <button onClick={() => onNavigate('reservations')} className="px-3 py-1.5 rounded-lg bg-slate-900 text-white dark:bg-slate-800 text-xs font-semibold">
          + {lang === 'ar' ? 'حجز جديد' : 'New Reservation'}
        </button>
        <button onClick={() => onNavigate('calendar')} className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold">
          {lang === 'ar' ? 'تقويم الإشغال' : 'Occupancy Calendar'}
        </button>
        <button onClick={() => onNavigate('ocr')} className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold">
          {lang === 'ar' ? 'مسح بطاقة/جواز OCR' : 'Scan ID/Passport OCR'}
        </button>
        <button onClick={() => onNavigate('laundry')} className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold flex items-center gap-1">
          <Shirt className="w-3.5 h-3.5" /> {lang === 'ar' ? 'طلب لاندري' : 'Laundry Order'}
        </button>
      </div>
    </div>
  );
};
