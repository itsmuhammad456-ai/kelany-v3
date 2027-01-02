import React, { useEffect, useState } from 'react';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import { Settings as SettingsIcon, Building2, Calculator, CalendarClock, Coins, Wallet, ShieldCheck, Sparkles, X, Check, UserCog, Bell, CalendarRange, DatabaseBackup } from 'lucide-react';
import type { HotelProperty, Lang, RouteKey, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { NotificationRoutingPanel } from '../components/NotificationRoutingPanel';
import { BackupPanel } from '../components/BackupPanel';
import { errMessage } from '../components/HrShared';
import { WhatsAppTemplatesPanel } from '../components/WhatsAppPanel';
import { MessageCircle } from 'lucide-react';
import { SeasonalRatesPanel } from '../components/SeasonalRatesPanel';
import { AssistantLearningPanel } from '../components/AssistantLearningPanel';
import { GraduationCap } from 'lucide-react';

/**
 * Settings Center — the page that makes Kelany fit ANY hotel.
 * Every hotel policy lives here and nowhere else: the booking engine,
 * payments, FX and F&B all read these values from the server, so a hotel
 * configures itself instead of needing code changes. Every edit happens
 * in a popup modal (Muhammad's preference). Old bookings keep their
 * stored amounts — settings only steer FUTURE pricing.
 */
type EffectiveSettings = {
  property: HotelProperty & Record<string, unknown>;
  settings: Record<string, string>;
  taxPolicy: { taxEnabled: boolean; taxRate: number; serviceEnabled: boolean; serviceRate: number; cityTaxEnabled: boolean; cityTaxRate: number; posTaxEnabled: boolean; taxDefaultOn?: boolean };
  bookingPolicy: { depositPercent: number; cancelFreeDays: number; cancelFeeNights: number; noShowFeeNights: number; halfDayPercent: number; extraBedPrice: number; halfDayCheckinTime: string; halfDayCheckoutTime: string; defaultAdults: number; defaultChildren: number; checkInTime: string; checkOutTime: string };
  fxPolicy: { primary: string; fallback: string; staleHours: number; activeCurrencies: string[]; baseCurrency: string };
  paymentMethods: string[];
  approvalRules: Array<{ id: number; operation_type: string; min_amount: number; max_amount: number | null; required_levels: number; approver_role_code: string; second_approver_role_code: string | null; require_sod: number; is_active: number }>;
  cashBoxes: Array<{ id: number; code: string; name_ar: string; name_en: string; box_type: string; currency: string; current_balance: number; is_active: number }>;
};

const CURRENCIES = ['EGP', 'USD', 'EUR', 'SAR', 'AED', 'GBP', 'KWD', 'QAR', 'BHD', 'OMR', 'JOD', 'TRY'];
const TIMEZONES = ['Africa/Cairo', 'Asia/Riyadh', 'Asia/Dubai', 'Asia/Qatar', 'Asia/Kuwait', 'Asia/Bahrain', 'Asia/Muscat', 'Asia/Amman', 'Africa/Tunis', 'Europe/Paris', 'Europe/London', 'Europe/Berlin', 'Asia/Istanbul', 'America/New_York'];
const PAYMENT_METHODS = [
  { code: 'CASH', ar: 'سداد نقدي (الأساسية دائمًا أولًا)', en: 'Cash (always first/default)' },
  { code: 'BANK_TRANSFER', ar: 'تحويل بنكي / إنستاباي (طريقة واحدة)', en: 'Bank / InstaPay (one method)' },
  { code: 'WALLET', ar: 'فوري / محفظة إلكترونية (حسب الحاوية المرتبطة)', en: 'Fawry / e-wallet (by linked container)' },
  { code: 'CARD', ar: 'بطاقة', en: 'Card' },
  { code: 'CORPORATE_AR', ar: 'آجل شركات', en: 'Corporate AR' }
];
const FX_SOURCES = ['open.er-api.com', 'frankfurter'];

/**
 * Collection reminder frequency (migration 034) — how many times the
 * reminder window appears. Management-owned, never hard-coded.
 */
const COLLECTION_FREQUENCIES = [
  { value: 'day1', ar: 'مرة في اليوم', en: 'Once per day' },
  { value: 'day2', ar: 'مرتين في اليوم', en: 'Twice per day' },
  { value: 'day3', ar: '٣ مرات في اليوم', en: '3 times per day' },
  { value: 'shift1', ar: 'مرة كل وردية', en: 'Once per shift' },
  { value: 'shift2', ar: 'مرتين كل وردية', en: 'Twice per shift' }
];
const collectionFrequencyLabel = (raw: string | undefined, ar: boolean): string => {
  const opt = COLLECTION_FREQUENCIES.find((o) => o.value === raw);
  if (!opt) return ar ? 'مرتين في اليوم' : 'Twice per day';
  return ar ? opt.ar : opt.en;
};

const TABS = [
  { id: 'hotel', ar: 'الفندق', en: 'Hotel', icon: Building2 },
  { id: 'finance', ar: 'المالية والضرائب', en: 'Finance & Tax', icon: Calculator },
  { id: 'booking', ar: 'الحجز والإلغاء', en: 'Booking', icon: CalendarClock },
  { id: 'seasonal', ar: 'الأسعار الموسمية والعروض', en: 'Seasonal rates & offers', icon: CalendarRange },
  { id: 'fx', ar: 'العملات والصرف', en: 'Currencies & FX', icon: Coins },
  { id: 'payments', ar: 'الدفع والموافقات', en: 'Payments', icon: Wallet },
  { id: 'ops', ar: 'التشغيل', en: 'Operations', icon: Sparkles },
  { id: 'hr', ar: 'الموارد البشرية', en: 'Human Resources', icon: UserCog },
  { id: 'roles', ar: 'الأدوار والصلاحيات', en: 'Roles', icon: ShieldCheck },
  { id: 'notifications', ar: 'الإشعارات', en: 'Notifications', icon: Bell },
  { id: 'whatsapp', ar: 'واتساب النزلاء', en: 'Guest WhatsApp', icon: MessageCircle },
  { id: 'backup', ar: 'النسخة الاحتياطية', en: 'Backup', icon: DatabaseBackup },
  { id: 'assistant_learning', ar: 'ما تعلمه أسترو', en: 'What Astro Learned', icon: GraduationCap }
] as const;

export const SettingsPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number; user: UserSession; onNavigate?: (r: RouteKey) => void }> = ({ lang, property, refreshSignal, user, onNavigate }) => {
  const ar = lang === 'ar';
  const canEdit = user.permissions?.includes('admin.settings');
  // Notifications tab: visible only to whoever holds
  // notifications.manage (SYSTEM_ADMIN + HOTEL_MANAGER per migration
  // 038). Both roles also hold admin.settings, so the page gate
  // above never hides the tab from its intended audience.
  const canManageNotifications = user.permissions?.includes('notifications.manage');
  const isAssistantManager = user.roleCode === 'SYSTEM_ADMIN' || user.roleCode === 'HOTEL_MANAGER';
  // HR settings are editable only with hr.settings.manage (design §3) —
  // admin.settings is accepted too as a fallback until migration 037
  // seeds the new code; HR staff never hold either, so they still
  // cannot edit. Changing a setting never rewrites an APPROVED run.
  const canHrSettings = user.permissions?.includes('hr.settings.manage') || canEdit;
  const [data, setData] = useState<EffectiveSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  // Partners & profit shares (migration 043): managed from the finance
  // tab; the distribution page itself also manages them. The share sum
  // is enforced at distribution creation, not here, so the first
  // partner can always be added.
  const canManagePartners = user.permissions?.includes('profit_distribution.manage');
  const [partners, setPartners] = useState<Array<{ id: number; name_ar: string; name_en: string | null; share_percent: number; is_active: number }>>([]);
  const loadPartners = () => {
    apiFetch<{ partners: Array<{ id: number; name_ar: string; name_en: string | null; share_percent: number; is_active: number }> }>('/api/profit-distributions/partners')
      .then((r) => setPartners(r.partners || []))
      .catch(() => setPartners([]));
  };
  useEffect(() => { if (canManagePartners) loadPartners(); }, [refreshSignal]);
  const [tab, setTab] = useState<string>('hotel');
  const [modal, setModal] = useState<string | null>(null);
  const [form, setForm] = useState<Record<string, unknown>>({});
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState('');
  const [wizard, setWizard] = useState(false);
  const [wizardStep, setWizardStep] = useState(0);


  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const d = await apiFetch<EffectiveSettings>('/api/settings');
      setData(d);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, [refreshSignal]);

  const p = (data?.property || {}) as Record<string, unknown>;
  const s = data?.settings || {};
  const set = (k: string, v: unknown) => setForm((f) => ({ ...f, [k]: v }));

  const openModal = (section: string) => {
    if (!data) return;
    const base: Record<string, unknown> = {
      hotel: { name_ar: p.name_ar, name_en: p.name_en, currency: p.currency, timezone: p.timezone, default_language: p.default_language || 'ar', address: p.address, phone: p.phone, email: p.email, tax_number: p.tax_number, taxpayer_activity_code: p.taxpayer_activity_code ?? '', branch_id: p.branch_id ?? '0', governate: p.governate ?? '', region_city: p.region_city ?? '', street: p.street ?? '', building_number: p.building_number ?? '', postal_code: p.postal_code ?? '', check_in_time: p.check_in_time, check_out_time: p.check_out_time },
      finance: { tax_enabled: data.taxPolicy.taxEnabled, tax_rate: data.taxPolicy.taxRate, service_charge_enabled: data.taxPolicy.serviceEnabled, service_charge_rate: data.taxPolicy.serviceRate, city_tax_enabled: data.taxPolicy.cityTaxEnabled, city_tax_rate: data.taxPolicy.cityTaxRate, pos_tax_enabled: data.taxPolicy.posTaxEnabled, tax_default_on: data.taxPolicy.taxDefaultOn ?? s.tax_default_on === '1', expense_receipt_threshold: Number(s.expense_receipt_threshold ?? 0), expense_receptionist_cap: Number(s.expense_receptionist_cap ?? 0) },
      booking: { deposit_percent: data.bookingPolicy.depositPercent, cancel_free_days: data.bookingPolicy.cancelFreeDays, cancel_fee_nights: data.bookingPolicy.cancelFeeNights, no_show_fee_nights: data.bookingPolicy.noShowFeeNights, half_day_percent: data.bookingPolicy.halfDayPercent, extra_bed_price: data.bookingPolicy.extraBedPrice ?? 0, half_day_checkin_time: data.bookingPolicy.halfDayCheckinTime, half_day_checkout_time: data.bookingPolicy.halfDayCheckoutTime, default_adults: data.bookingPolicy.defaultAdults, default_children: data.bookingPolicy.defaultChildren, collection_reminder_frequency: s.collection_reminder_frequency ?? 'day2',
        // Pending-aging escalation (program item 17, GAP §17): master
        // switch + two tier thresholds (defaults on / 2 / 5 days).
        tentative_hold_hours: Number(s.tentative_hold_hours ?? 24),
        tentative_warning_hours_before: Number(s.tentative_warning_hours_before ?? 4),
        pending_aging_enabled: s.pending_aging_enabled !== '0',
        pending_aging_tier1_days: Number(s.pending_aging_tier1_days ?? 2),
        pending_aging_tier2_days: Number(s.pending_aging_tier2_days ?? 5) },
      fx: { active_currencies: data.fxPolicy.activeCurrencies.join(', '), fx_source_primary: data.fxPolicy.primary, fx_source_fallback: data.fxPolicy.fallback, fx_stale_hours: data.fxPolicy.staleHours },
      payments: { payment_methods_enabled: data.paymentMethods, require_gateway_settlement_for_card: p.require_gateway_settlement_for_card, enable_separation_of_duties: p.enable_separation_of_duties, allow_negative_stock: p.allow_negative_stock },
      // Sensitive-button policy (GAP §8, item 8) — display-only
      // switches, ALL OFF by default; a switch that is off hides its
      // button even from a user who holds the permission.
      sensitive: {
        show_void_button: s.show_void_button === '1',
        show_hard_delete_button: s.show_hard_delete_button === '1',
        show_correct_payment_method_button: s.show_correct_payment_method_button === '1',
        show_laundry_delete_button: s.show_laundry_delete_button === '1'
      },
      hr: {
        hr_pay_day: Number(s.hr_pay_day ?? 28), hr_workdays_per_month: Number(s.hr_workdays_per_month ?? 30),
        hr_late_grace_minutes: Number(s.hr_late_grace_minutes ?? 15), hr_late_deduction_enabled: s.hr_late_deduction_enabled !== '0', hr_late_deduction_mode: s.hr_late_deduction_mode || 'per_minute',
        hr_late_deduction_per_minute: Number(s.hr_late_deduction_per_minute ?? 0.5), hr_late_deduction_per_hour: Number(s.hr_late_deduction_per_hour ?? 25),
        hr_late_flat_amount: Number(s.hr_late_flat_amount ?? 50), hr_late_max_per_day: Number(s.hr_late_max_per_day ?? 200),
        hr_absence_deduction_per_day: s.hr_absence_deduction_per_day ?? '',
        hr_overtime_enabled: s.hr_overtime_enabled === '1', hr_overtime_rate_per_hour: Number(s.hr_overtime_rate_per_hour ?? 30),
        hr_advance_max_months: Number(s.hr_advance_max_months ?? 1), hr_advance_max_installments: Number(s.hr_advance_max_installments ?? 3),
        hr_auto_checkout_time: s.hr_auto_checkout_time || '23:59', hr_buffet_settle_default: s.hr_buffet_settle_default || 'payroll',
        // checked at check-in/out moment only; salary-visibility toggle.
        hr_employee_sees_own_salary: s.hr_employee_sees_own_salary !== '0',
        hr_shift_start_MORNING: s.hr_shift_start_MORNING || '08:00', hr_shift_end_MORNING: s.hr_shift_end_MORNING || '16:00', hr_shift_grace_MORNING: s.hr_shift_grace_MORNING ?? '', hr_shift_start_DAY: s.hr_shift_start_DAY || '09:00', hr_shift_end_DAY: s.hr_shift_end_DAY || '17:00', hr_shift_grace_DAY: s.hr_shift_grace_DAY ?? '', hr_shift_start_EVENING: s.hr_shift_start_EVENING || '16:00', hr_shift_end_EVENING: s.hr_shift_end_EVENING || '00:00', hr_shift_grace_EVENING: s.hr_shift_grace_EVENING ?? '', hr_shift_start_NIGHT: s.hr_shift_start_NIGHT || '22:00', hr_shift_end_NIGHT: s.hr_shift_end_NIGHT || '06:00', hr_shift_grace_NIGHT: s.hr_shift_grace_NIGHT ?? '', hr_shift_start_SAHAR: s.hr_shift_start_SAHAR || '00:00', hr_shift_end_SAHAR: s.hr_shift_end_SAHAR || '08:00', hr_shift_grace_SAHAR: s.hr_shift_grace_SAHAR ?? '', hr_shift_start_SPLIT: s.hr_shift_start_SPLIT || '08:00', hr_shift_end_SPLIT: s.hr_shift_end_SPLIT || '12:00', hr_shift_grace_SPLIT: s.hr_shift_grace_SPLIT ?? '', hr_shift_start2_SPLIT: s.hr_shift_start2_SPLIT || '16:00', hr_shift_end2_SPLIT: s.hr_shift_end2_SPLIT || '20:00', hr_default_leave_policy: s.hr_default_leave_policy || 'WEEKLY', hr_default_monthly_leave_days: Number(s.hr_default_monthly_leave_days ?? 4), hr_default_weekly_rest_days: Number(s.hr_default_weekly_rest_days ?? 1),
        hr_extra_shift_pay_mode: s.hr_extra_shift_pay_mode || 'multiplier', hr_extra_shift_multiplier: Number(s.hr_extra_shift_multiplier ?? 1), hr_extra_shift_flat_amount: Number(s.hr_extra_shift_flat_amount ?? 0), hr_night_differential_percent: Number(s.hr_night_differential_percent ?? 0), hr_max_daily_hours_flag: Number(s.hr_max_daily_hours_flag ?? 16),
        hr_min_rest_hours: Number(s.hr_min_rest_hours ?? 8), hr_no_rest_streak_days: Number(s.hr_no_rest_streak_days ?? 7), hr_standard_shift_hours: Number(s.hr_standard_shift_hours ?? 8), hr_device_open_session_max_hours: Number(s.hr_device_open_session_max_hours ?? 18), hr_extra_shift_detect_min_hours: Number(s.hr_extra_shift_detect_min_hours ?? 2), hr_extra_shift_window_before_minutes: Number(s.hr_extra_shift_window_before_minutes ?? 45), hr_extra_shift_window_after_minutes: Number(s.hr_extra_shift_window_after_minutes ?? 120), hr_default_rest_weekday: Number(s.hr_default_rest_weekday ?? 5), hr_overtime_threshold_minutes: Number(s.hr_overtime_threshold_minutes ?? 0), hr_overtime_rounding_minutes: Number(s.hr_overtime_rounding_minutes ?? 0), hr_early_departure_grace_minutes: Number(s.hr_early_departure_grace_minutes ?? 15), hr_early_departure_per_minute: Number(s.hr_early_departure_per_minute ?? 0.5), hr_early_departure_max_per_day: Number(s.hr_early_departure_max_per_day ?? 200), hr_min_worked_hours_present: Number(s.hr_min_worked_hours_present ?? 0), hr_risk_absent_threshold: Number(s.hr_risk_absent_threshold ?? 3), hr_risk_late_threshold: Number(s.hr_risk_late_threshold ?? 3), hr_risk_high_threshold: Number(s.hr_risk_high_threshold ?? 5), hr_early_departure_enabled: s.hr_early_departure_enabled === '1', hr_salary_rounding: s.hr_salary_rounding || 'cent', hr_auto_checkout_mode: s.hr_auto_checkout_mode || 'shift_end'
      }
    }[section] || {};
    setForm(base);
    setModal(section);
  };

  const save = async (body: Record<string, unknown>) => {
    setSaving(true);
    setError('');
    try {
      const d = await apiFetch<EffectiveSettings>('/api/settings', { method: 'PUT', body: JSON.stringify(body) });
      setData(d);
      setSavedMsg(ar ? 'تم حفظ الإعدادات بنجاح — تسري على الحجوزات الجديدة فقط، والحجوزات القديمة تحتفظ بقيمها.' : 'Settings saved — they apply to new bookings only; old bookings keep their stored values.');
      setModal(null);
      setWizard(false);
      setTimeout(() => setSavedMsg(''), 6000);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const saveModal = async () => {
    if (!modal) return;
    if (modal === 'hr' && !window.confirm(ar ? 'حفظ سياسات الحضور والمرتبات؟ تسري على الحسابات الجديدة فقط، والمسيرات الموجودة تحتفظ بنسختها.' : 'Save attendance & payroll policies? New calculations only.')) return;
    const body: Record<string, unknown> = {};
    const settings: Record<string, unknown> = {};
    if (modal === 'booking') {
      Object.assign(body, {
        deposit_percent: Number(form.deposit_percent ?? 0),
        cancel_free_days: Number(form.cancel_free_days ?? 1), cancel_fee_nights: Number(form.cancel_fee_nights ?? 1),
        no_show_fee_nights: Number(form.no_show_fee_nights ?? 1),
        half_day_checkin_time: form.half_day_checkin_time, half_day_checkout_time: form.half_day_checkout_time,
        default_adults: Number(form.default_adults ?? 2), default_children: Number(form.default_children ?? 0)
      });
      settings.half_day_percent = String(Number(form.half_day_percent ?? 50));
      settings.extra_bed_price = String(Math.max(0, Number(form.extra_bed_price ?? 0)));
      // Collection reminder window frequency (migration 034): how many
      // times the window appears, per day or per shift.
      settings.collection_reminder_frequency = String(form.collection_reminder_frequency || 'day2');
      // Pending-aging escalation (program item 17, GAP §17): master
      // switch + tier thresholds in whole days (0 = that tier off;
      // the server rejects tier 2 <= tier 1 when both are on).
      settings.tentative_hold_hours = String(Math.max(1, Math.min(720, Math.round(Number(form.tentative_hold_hours ?? 24)))));
      settings.tentative_warning_hours_before = String(Math.max(1, Math.min(168, Math.round(Number(form.tentative_warning_hours_before ?? 4)))));
      settings.pending_aging_enabled = form.pending_aging_enabled ? '1' : '0';
      settings.pending_aging_tier1_days = String(Math.max(0, Math.min(30, Math.round(Number(form.pending_aging_tier1_days ?? 2)))));
      settings.pending_aging_tier2_days = String(Math.max(0, Math.min(30, Math.round(Number(form.pending_aging_tier2_days ?? 5)))));
    } else if (modal === 'fx') {
      settings.active_currencies = String(form.active_currencies || '');
      settings.fx_stale_hours = String(Number(form.fx_stale_hours ?? 24));
      Object.assign(body, { fx_source_primary: form.fx_source_primary, fx_source_fallback: form.fx_source_fallback });
    } else if (modal === 'payments') {
      settings.payment_methods_enabled = JSON.stringify((form.payment_methods_enabled as string[]) || []);
      Object.assign(body, {
        require_gateway_settlement_for_card: form.require_gateway_settlement_for_card ? 1 : 0,
        enable_separation_of_duties: form.enable_separation_of_duties ? 1 : 0,
        allow_negative_stock: form.allow_negative_stock ? 1 : 0
      });
    } else if (modal === 'sensitive') {
      // Sensitive-button policy (GAP §8, item 8) — display-only
      // switches. The change itself is audited (SETTINGS_UPDATED) and
      // the PUT already requires admin.settings.
      settings.show_void_button = form.show_void_button ? '1' : '0';
      settings.show_hard_delete_button = form.show_hard_delete_button ? '1' : '0';
      settings.show_correct_payment_method_button = form.show_correct_payment_method_button ? '1' : '0';
      settings.show_laundry_delete_button = form.show_laundry_delete_button ? '1' : '0';
    } else if (modal === 'hr') {
      // HR rules (design §3.1) — all hr_* keys, base currency, never
      // hard-coded. Empty absence value = computed (base ÷ workdays).
      settings.hr_pay_day = String(Math.min(28, Math.max(1, Number(form.hr_pay_day ?? 28))));
      settings.hr_workdays_per_month = String(Number(form.hr_workdays_per_month ?? 30));
      settings.hr_late_grace_minutes = String(Number(form.hr_late_grace_minutes ?? 15));
      settings.hr_late_deduction_enabled = form.hr_late_deduction_enabled ? '1' : '0';
      settings.hr_late_deduction_mode = String(form.hr_late_deduction_mode || 'per_minute');
      settings.hr_late_deduction_per_minute = String(Number(form.hr_late_deduction_per_minute ?? 0.5));
      settings.hr_late_deduction_per_hour = String(Number(form.hr_late_deduction_per_hour ?? 25));
      settings.hr_late_flat_amount = String(Number(form.hr_late_flat_amount ?? 50));
      settings.hr_late_max_per_day = String(Number(form.hr_late_max_per_day ?? 200));
      settings.hr_absence_deduction_per_day = String(form.hr_absence_deduction_per_day ?? '');
      settings.hr_overtime_enabled = form.hr_overtime_enabled ? '1' : '0';
      settings.hr_overtime_rate_per_hour = String(Number(form.hr_overtime_rate_per_hour ?? 30));
      settings.hr_advance_max_months = String(Number(form.hr_advance_max_months ?? 1));
      settings.hr_advance_max_installments = String(Number(form.hr_advance_max_installments ?? 3));
      settings.hr_advance_allow_multiple = form.hr_advance_allow_multiple ? '1' : '0';
      settings.hr_advance_earned_cap_enabled = form.hr_advance_earned_cap_enabled ? '1' : '0';
      settings.hr_advance_earned_day_divisor = String(Number(form.hr_advance_earned_day_divisor ?? 30));
      settings.hr_scan_duplicate_window_minutes = String(Number(form.hr_scan_duplicate_window_minutes ?? 15));
      settings.hr_device_push_stale_hours = String(Number(form.hr_device_push_stale_hours ?? 26));
      settings.hr_auto_checkout_time = String(form.hr_auto_checkout_time || '23:59');
      settings.hr_buffet_settle_default = String(form.hr_buffet_settle_default || 'payroll');
      settings.hr_employee_sees_own_salary = form.hr_employee_sees_own_salary ? '1' : '0';
      settings.hr_shift_start_MORNING = String(form.hr_shift_start_MORNING || '08:00'); settings.hr_shift_end_MORNING = String(form.hr_shift_end_MORNING || '16:00'); settings.hr_shift_grace_MORNING = form.hr_shift_grace_MORNING === '' || form.hr_shift_grace_MORNING == null ? '' : String(Number(form.hr_shift_grace_MORNING));
      settings.hr_shift_start_DAY = String(form.hr_shift_start_DAY || '09:00'); settings.hr_shift_end_DAY = String(form.hr_shift_end_DAY || '17:00'); settings.hr_shift_grace_DAY = form.hr_shift_grace_DAY === '' || form.hr_shift_grace_DAY == null ? '' : String(Number(form.hr_shift_grace_DAY));
      settings.hr_shift_start_EVENING = String(form.hr_shift_start_EVENING || '16:00'); settings.hr_shift_end_EVENING = String(form.hr_shift_end_EVENING || '00:00'); settings.hr_shift_grace_EVENING = form.hr_shift_grace_EVENING === '' || form.hr_shift_grace_EVENING == null ? '' : String(Number(form.hr_shift_grace_EVENING));
      settings.hr_shift_start_NIGHT = String(form.hr_shift_start_NIGHT || '22:00'); settings.hr_shift_end_NIGHT = String(form.hr_shift_end_NIGHT || '06:00'); settings.hr_shift_grace_NIGHT = form.hr_shift_grace_NIGHT === '' || form.hr_shift_grace_NIGHT == null ? '' : String(Number(form.hr_shift_grace_NIGHT));
      settings.hr_shift_start_SAHAR = String(form.hr_shift_start_SAHAR || '00:00'); settings.hr_shift_end_SAHAR = String(form.hr_shift_end_SAHAR || '08:00'); settings.hr_shift_grace_SAHAR = form.hr_shift_grace_SAHAR === '' || form.hr_shift_grace_SAHAR == null ? '' : String(Number(form.hr_shift_grace_SAHAR));
      settings.hr_shift_start_SPLIT = String(form.hr_shift_start_SPLIT || '08:00'); settings.hr_shift_end_SPLIT = String(form.hr_shift_end_SPLIT || '12:00'); settings.hr_shift_grace_SPLIT = form.hr_shift_grace_SPLIT === '' || form.hr_shift_grace_SPLIT == null ? '' : String(Number(form.hr_shift_grace_SPLIT));
      settings.hr_shift_start2_SPLIT = String(form.hr_shift_start2_SPLIT || '16:00'); settings.hr_shift_end2_SPLIT = String(form.hr_shift_end2_SPLIT || '20:00');
      settings.hr_default_leave_policy = String(form.hr_default_leave_policy || 'WEEKLY'); settings.hr_default_monthly_leave_days = String(Number(form.hr_default_monthly_leave_days ?? 4)); settings.hr_default_weekly_rest_days = String(Number(form.hr_default_weekly_rest_days ?? 1));
      settings.hr_extra_shift_pay_mode = String(form.hr_extra_shift_pay_mode || 'multiplier');
      settings.hr_extra_shift_multiplier = String(Number(form.hr_extra_shift_multiplier ?? 1));
      settings.hr_extra_shift_flat_amount = String(Number(form.hr_extra_shift_flat_amount ?? 0));
      settings.hr_night_differential_percent = String(Number(form.hr_night_differential_percent ?? 0));
      settings.hr_max_daily_hours_flag = String(Number(form.hr_max_daily_hours_flag ?? 16));
      settings.hr_min_rest_hours = String(Number(form.hr_min_rest_hours ?? 8));
      settings.hr_no_rest_streak_days = String(Number(form.hr_no_rest_streak_days ?? 7));
      settings.hr_standard_shift_hours = String(Number(form.hr_standard_shift_hours ?? 8));
      settings.hr_device_open_session_max_hours = String(Number(form.hr_device_open_session_max_hours ?? 18));
      settings.hr_extra_shift_detect_min_hours = String(Number(form.hr_extra_shift_detect_min_hours ?? 2));
      settings.hr_extra_shift_window_before_minutes = String(Number(form.hr_extra_shift_window_before_minutes ?? 45));
      settings.hr_extra_shift_window_after_minutes = String(Number(form.hr_extra_shift_window_after_minutes ?? 120));
      settings.hr_default_rest_weekday = String(Number(form.hr_default_rest_weekday ?? 5));
      settings.hr_overtime_threshold_minutes = String(Number(form.hr_overtime_threshold_minutes ?? 0));
      settings.hr_overtime_rounding_minutes = String(Number(form.hr_overtime_rounding_minutes ?? 0));
      settings.hr_early_departure_grace_minutes = String(Number(form.hr_early_departure_grace_minutes ?? 15));
      settings.hr_early_departure_per_minute = String(Number(form.hr_early_departure_per_minute ?? 0.5));
      settings.hr_early_departure_max_per_day = String(Number(form.hr_early_departure_max_per_day ?? 200));
      settings.hr_min_worked_hours_present = String(Number(form.hr_min_worked_hours_present ?? 0));
      settings.hr_risk_absent_threshold = String(Number(form.hr_risk_absent_threshold ?? 3));
      settings.hr_risk_late_threshold = String(Number(form.hr_risk_late_threshold ?? 3));
      settings.hr_risk_high_threshold = String(Number(form.hr_risk_high_threshold ?? 5));
      settings.hr_early_departure_enabled = form.hr_early_departure_enabled ? '1' : '0';
      settings.hr_salary_rounding = String(form.hr_salary_rounding || 'cent');
      settings.hr_auto_checkout_mode = String(form.hr_auto_checkout_mode || 'shift_end');
    } else {
      for (const [k, v] of Object.entries(form)) body[k] = v;
    }
    if (modal === 'finance') {
      settings.tax_default_on = form.tax_default_on ? '1' : '0';
      settings.expense_receipt_threshold = String(Number(form.expense_receipt_threshold ?? 0));
      settings.expense_receptionist_cap = String(Number(form.expense_receptionist_cap ?? 0));
    }
    if (Object.keys(settings).length > 0) body.settings = settings;
    await save(body);
  };

  const saveRule = async (ruleId: number, patch: Record<string, unknown>) => {
    await save({ approvalRules: [{ id: ruleId, ...patch }] });
  };

  // ---- Onboarding wizard (first-run setup for a new hotel) ----
  const wizardForm = form;
  const openWizard = () => {
    setForm({
      name_ar: p.name_ar, name_en: p.name_en, currency: p.currency, timezone: p.timezone, default_language: p.default_language || 'ar',
      check_in_time: p.check_in_time, check_out_time: p.check_out_time,
      tax_enabled: data?.taxPolicy.taxEnabled, tax_rate: data?.taxPolicy.taxRate, service_charge_enabled: data?.taxPolicy.serviceEnabled, service_charge_rate: data?.taxPolicy.serviceRate,
      deposit_percent: data?.bookingPolicy.depositPercent, half_day_percent: data?.bookingPolicy.halfDayPercent
    });
    setWizardStep(0);
    setWizard(true);
  };
  const finishWizard = async () => {
    await save({
      name_ar: form.name_ar, name_en: form.name_en, currency: form.currency, timezone: form.timezone,
      default_language: form.default_language, check_in_time: form.check_in_time, check_out_time: form.check_out_time,
      tax_enabled: form.tax_enabled ? 1 : 0, tax_rate: Number(form.tax_rate ?? 0),
      service_charge_enabled: form.service_charge_enabled ? 1 : 0, service_charge_rate: Number(form.service_charge_rate ?? 0),
      deposit_percent: Number(form.deposit_percent ?? 0),
      settings: { half_day_percent: String(Number(form.half_day_percent ?? 50)), onboarding_completed: '1' }
    });
  };

  if (loading) return <div className="p-6 text-sm">{ar ? 'جاري تحميل الإعدادات...' : 'Loading settings...'}</div>;
  if (!data) return <div className="p-6 text-sm text-rose-600">{error || (ar ? 'تعذر تحميل الإعدادات' : 'Could not load settings')}</div>;
  if (!canEdit) return <div className="p-6 text-sm">{ar ? 'هذه الصفحة تحتاج صلاحية إعدادات الفندق (admin.settings).' : 'This page requires the admin.settings permission.'}</div>;

  const onboardingDone = s.onboarding_completed !== '0';
  const row = (label: string, value: React.ReactNode) => (
    <div className="flex items-center justify-between gap-3 py-2 border-b border-slate-100 dark:border-slate-800 last:border-0 text-sm">
      <span className="text-slate-500">{label}</span>
      <span className="font-semibold text-end">{value}</span>
    </div>
  );
  const boolBadge = (v: boolean) => (
    <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${v ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300' : 'bg-slate-100 text-slate-500 dark:bg-slate-800'}`}>
      {v ? (ar ? 'مفعّل' : 'On') : (ar ? 'متوقف' : 'Off')}
    </span>
  );
  const inputCls = 'w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 focus:ring-2 focus:ring-amber-500 focus:outline-none';
  const field = (label: string, control: React.ReactNode) => (
    <label className="block text-xs">
      <span className="block font-semibold mb-1">{label}</span>
      {control}
    </label>
  );
  const checkField = (label: string, hint: string, key: string) => (
    <label className="flex items-start gap-2 p-3 rounded-lg border border-slate-200 dark:border-slate-700 cursor-pointer">
      <input type="checkbox" checked={Boolean(form[key])} onChange={(e) => set(key, e.target.checked)} className="mt-0.5 w-4 h-4 accent-amber-500" />
      <span><span className="block text-sm font-semibold">{label}</span><span className="block text-[11px] text-slate-500">{hint}</span></span>
    </label>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-extrabold flex items-center gap-2"><SettingsIcon className="w-5 h-5 text-amber-500" /> {ar ? 'إعدادات الفندق' : 'Hotel Settings'}</h1>
          <HelpTip text={HELP.settings} />
          <p className="text-xs text-slate-500">{ar ? 'إعدادات واحدة تناسب أي فندق — غيّرها هنا، وتسري على الحجوزات والدفع والفواتير الجديدة فورًا. الحجوزات القديمة تحتفظ بقيمها.' : 'One settings center for any hotel — changes apply to new bookings, payments and invoices immediately. Old bookings keep their stored values.'}</p>
        </div>
        <button onClick={openWizard} className="btn-primary">{ar ? 'معالج إعداد فندق جديد' : 'New hotel setup wizard'}</button>
      </div>

      {savedMsg && <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300 text-xs font-semibold flex items-center gap-2"><Check className="w-4 h-4" /> {savedMsg}</div>}
      {error && <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 text-xs font-semibold">{error}</div>}
      {!onboardingDone && (
        <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 text-xs font-semibold flex items-center justify-between gap-2">
          <span>{ar ? 'لم تكمل إعداد الفندق بعد — أكمل معالج الإعداد في دقائق.' : 'Hotel setup is not finished yet — complete the setup wizard in minutes.'}</span>
          <button onClick={openWizard} className="btn-primary !py-1 !px-3 !text-xs">{ar ? 'ابدأ الإعداد' : 'Start setup'}</button>
        </div>
      )}

      <div className="flex flex-wrap gap-1.5">
        {TABS.filter((t) => (t.id !== 'notifications' || canManageNotifications) && (t.id !== 'assistant_learning' || isAssistantManager)).map((t) => (
          <button key={t.id} onClick={() => setTab(t.id)} className={`px-3 py-1.5 rounded-full text-xs font-bold flex items-center gap-1.5 ${tab === t.id ? 'bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950' : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700'}`}>
            <t.icon className="w-3.5 h-3.5" /> {ar ? t.ar : t.en}
          </button>
        ))}
      </div>

      {tab === 'hotel' && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4">
          <div className="flex items-center justify-between mb-2"><h2 className="font-extrabold text-sm">{ar ? 'بيانات الفندق' : 'Hotel profile'}</h2><button onClick={() => openModal('hotel')} className="btn-primary !py-1.5 !px-3 !text-xs">{ar ? 'تعديل' : 'Edit'}</button></div>
          {row(ar ? 'الاسم (عربي)' : 'Name (AR)', p.name_ar as string)}
          {row(ar ? 'الاسم (إنجليزي)' : 'Name (EN)', p.name_en as string)}
          {row(ar ? 'العملة الأساسية' : 'Base currency', p.currency as string)}
          {row(ar ? 'المنطقة الزمنية' : 'Timezone', p.timezone as string)}
          {row(ar ? 'اللغة الافتراضية' : 'Default language', (p.default_language as string) || 'ar')}
          {row(ar ? 'موعد الدخول' : 'Check-in', p.check_in_time as string)}
          {row(ar ? 'موعد الخروج' : 'Check-out', p.check_out_time as string)}
          {row(ar ? 'العنوان' : 'Address', (p.address as string) || '—')}
          {row(ar ? 'الهاتف' : 'Phone', (p.phone as string) || '—')}
          {row(ar ? 'البريد' : 'Email', (p.email as string) || '—')}
          {row(ar ? 'الرقم الضريبي' : 'Tax number', (p.tax_number as string) || '—')}
        </div>
      )}

      {tab === 'finance' && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4">
          <div className="flex items-center justify-between mb-2"><h2 className="font-extrabold text-sm">{ar ? 'المالية والضرائب' : 'Finance & tax'}</h2><button onClick={() => openModal('finance')} className="btn-primary !py-1.5 !px-3 !text-xs">{ar ? 'تعديل' : 'Edit'}</button></div>
          <p className="text-[11px] text-slate-500 mb-2">{ar ? 'الضريبة اختيارية دائمًا: تُحسب فقط إذا فعّلتها هنا واختارها الحجز نفسه. إيقافها هنا يخفيها من كل الحجوزات والفواتير.' : 'Tax is always opt-in: it is charged only when enabled here and the booking opts in. Turning it off hides it from all bookings and invoices.'}</p>
          {row(ar ? 'الضريبة' : 'Tax', <span className="flex items-center gap-2">{boolBadge(data.taxPolicy.taxEnabled)} {data.taxPolicy.taxRate}%</span>)}
          {row(ar ? 'رسم الخدمة' : 'Service charge', <span className="flex items-center gap-2">{boolBadge(data.taxPolicy.serviceEnabled)} {data.taxPolicy.serviceRate}%</span>)}
          {row(ar ? 'ضريبة المدينة' : 'City tax', <span className="flex items-center gap-2">{boolBadge(data.taxPolicy.cityTaxEnabled)} {data.taxPolicy.cityTaxRate}%</span>)}
          {row(ar ? 'ضريبة المطعم / نقاط البيع' : 'Restaurant / POS tax', boolBadge(data.taxPolicy.posTaxEnabled))}
          {row(ar ? 'الضريبة والخدمة مفعّلة افتراضيًا في الحجز' : 'Tax & service on by default in bookings', boolBadge(data.taxPolicy.taxDefaultOn ?? s.tax_default_on === '1'))}
          <h3 className="font-extrabold text-sm mt-4 mb-1">{ar ? 'المصروفات' : 'Expenses'}</h3>
          <p className="text-[11px] text-slate-500 mb-1">{ar ? 'المصروفات بالعملة الأساسية فقط، وتُعتمد كسند صرف في مركز الموافقات. الحدان اختياريان — 0 تعني بدون حد. والسبب المكتوب لعدم وجود إيصال مطلوب دائمًا عند عدم إرفاق إيصال.' : 'Expenses are in base currency only and are confirmed as payment vouchers in the Approvals Center. Both limits are optional — 0 means no limit. The written no-receipt reason is always required when no receipt is attached.'}</p>
          {row(ar ? 'حد الإيصال الإجباري' : 'Receipt threshold', Number(s.expense_receipt_threshold ?? 0) > 0 ? `${Number(s.expense_receipt_threshold).toLocaleString('en-US')} ${data.fxPolicy.baseCurrency}` : (ar ? 'بدون حد' : 'No limit'))}
          {row(ar ? 'حد مصروف الريسبشن الواحد' : 'Receptionist expense cap', Number(s.expense_receptionist_cap ?? 0) > 0 ? `${Number(s.expense_receptionist_cap).toLocaleString('en-US')} ${data.fxPolicy.baseCurrency}` : (ar ? 'بدون حد' : 'No limit'))}
          <h3 className="font-extrabold text-sm mt-4 mb-1">{ar ? 'الشركاء ونسب الأرباح' : 'Partners & profit shares'}</h3>
          <p className="text-[11px] text-slate-500 mb-1">{ar ? 'نسب توزيع الأرباح — مجموع نسب الشركاء النشطين يجب أن يكون 100% تمامًا قبل أي توزيع. تغيير نسبة لا يغيّر توزيعات سابقة (تُحفظ لقطة النسبة في كل توزيع).' : 'Profit distribution shares — active partners’ shares must add to exactly 100% before any distribution. Changing a share never rewrites a past distribution (each one keeps its snapshot).'}</p>
          <div className="space-y-2">
            {partners.length === 0 && <p className="text-xs text-slate-500">{ar ? 'لا يوجد شركاء بعد — أضف الشركاء ونسبهم هنا أو من صفحة توزيع الأرباح.' : 'No partners yet — add partners and their shares here or from the Profit Distribution page.'}</p>}
            {partners.map((pt) => (
              <div key={pt.id} className="p-3 rounded-lg border border-slate-200 dark:border-slate-700 text-xs flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="font-bold">{ar ? pt.name_ar : (pt.name_en || pt.name_ar)} {pt.is_active ? '' : (ar ? ' — متوقف' : ' — inactive')}</div>
                  <div className="text-slate-500">{ar ? `النسبة: ${pt.share_percent}%` : `Share: ${pt.share_percent}%`}</div>
                </div>
                {canManagePartners && <button onClick={() => { setForm({ partnerId: pt.id, name_ar: pt.name_ar, name_en: pt.name_en || '', share_percent: pt.share_percent, is_active: pt.is_active === 1 }); setModal('partner'); }} className="btn-secondary !py-1 !px-3 !text-xs">{ar ? 'تعديل' : 'Edit'}</button>}
              </div>
            ))}
            <div className="text-xs font-bold">
              {ar ? `المجموع النشط: ${partners.filter((p) => p.is_active === 1).reduce((s, p) => s + Number(p.share_percent || 0), 0).toFixed(2)}%` : `Active total: ${partners.filter((p) => p.is_active === 1).reduce((s, p) => s + Number(p.share_percent || 0), 0).toFixed(2)}%`}
              {Math.abs(partners.filter((p) => p.is_active === 1).reduce((s, p) => s + Number(p.share_percent || 0), 0) - 100) > 0.001 && <span className="text-rose-600"> {ar ? '— ليس 100%، لا يمكن توزيع الأرباح حتى يُصحَّح.' : '— not 100%, profit distribution is blocked until fixed.'}</span>}
            </div>
            {canManagePartners && <button onClick={() => { setForm({ partnerId: 0, name_ar: '', name_en: '', share_percent: 0, is_active: true }); setModal('partner'); }} className="btn-primary !py-1.5 !px-3 !text-xs">{ar ? 'إضافة شريك' : 'Add partner'}</button>}
          </div>
        </div>
      )}

      {tab === 'booking' && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4">
          <div className="flex items-center justify-between mb-2"><h2 className="font-extrabold text-sm">{ar ? 'الحجز والإلغاء ونصف اليوم' : 'Booking, cancellation & half-day'}</h2><button onClick={() => openModal('booking')} className="btn-primary !py-1.5 !px-3 !text-xs">{ar ? 'تعديل' : 'Edit'}</button></div>
          {row(ar ? 'نسبة العربون الافتراضية' : 'Default deposit %', `${data.bookingPolicy.depositPercent}%`)}
          {row(ar ? 'إلغاء مجاني قبل الوصول بـ' : 'Free cancellation before arrival by', `${data.bookingPolicy.cancelFreeDays} ${ar ? 'يوم' : 'day(s)'}`)}
          {row(ar ? 'رسوم الإلغاء داخل المهلة' : 'Cancellation fee inside window', `${data.bookingPolicy.cancelFeeNights} ${ar ? 'ليلة' : 'night(s)'}`)}
          {row(ar ? 'رسوم عدم الحضور' : 'No-show fee', `${data.bookingPolicy.noShowFeeNights} ${ar ? 'ليلة' : 'night(s)'}`)}
          {row(ar ? 'نسبة نصف اليوم' : 'Half-day %', `${data.bookingPolicy.halfDayPercent}%`)}
          {row(ar ? 'دخول نصف اليوم' : 'Half-day check-in', data.bookingPolicy.halfDayCheckinTime)}
          {row(ar ? 'خروج نصف اليوم' : 'Half-day check-out', data.bookingPolicy.halfDayCheckoutTime)}
          {row(ar ? 'عدد النزلاء الافتراضي' : 'Default guests', `${data.bookingPolicy.defaultAdults} ${ar ? 'بالغ' : 'adult(s)'} / ${data.bookingPolicy.defaultChildren} ${ar ? 'طفل' : 'child(ren)'}`)}
          {row(ar ? 'نافذة تذكير التحصيل' : 'Collection reminder window', collectionFrequencyLabel(s.collection_reminder_frequency, ar))}
          <p className="text-[11px] text-slate-500">{ar ? 'كم مرة تظهر نافذة التذكير للاستقبال — في اليوم أو في الوردية. بعد استنفاد العدد لا تظهر مجدداً حتى الفترة التالية، ويبقى الشريط والقائمة متاحين.' : 'How often the reminder window appears for reception — per day or per shift. Once the count is reached it stays away until the next period; the badge and list remain available.'}</p>
          {row(ar ? 'تصعيد المعلق — الدرجة الأولى' : 'Pending escalation — tier 1', s.pending_aging_enabled === '0' ? (ar ? 'متوقف' : 'Off') : (ar ? `بعد ${s.pending_aging_tier1_days ?? '2'} ${Number(s.pending_aging_tier1_days ?? 2) === 1 ? 'يوم' : 'أيام'} — تذكير لمسؤول المعاملة` : `After ${s.pending_aging_tier1_days ?? '2'} day(s) — reminder to the transaction owner`))}
          {row(ar ? 'تصعيد المعلق — الدرجة الثانية' : 'Pending escalation — tier 2', s.pending_aging_enabled === '0' ? (ar ? 'متوقف' : 'Off') : (ar ? `بعد ${s.pending_aging_tier2_days ?? '5'} ${Number(s.pending_aging_tier2_days ?? 5) === 1 ? 'يوم' : 'أيام'} — تنبيه أعلى للمدير` : `After ${s.pending_aging_tier2_days ?? '5'} day(s) — higher alert to the manager`))}
          <p className="text-[11px] text-slate-500">{ar ? 'معاملة بلا قرار تبقى معلّقة: الدرجة الأولى تذكّر من سجّلها، والثانية تنبّه المدير. كل درجة تُرسل مرة واحدة لكل معاملة — بلا تكرار يومي.' : 'An undecided transaction stays pending: tier 1 reminds whoever recorded it, tier 2 alerts the manager. Each tier fires once per transaction — never repeated daily.'}</p>
        </div>
      )}

      {tab === 'fx' && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4">
          <div className="flex items-center justify-between mb-2"><h2 className="font-extrabold text-sm">{ar ? 'العملات وأسعار الصرف' : 'Currencies & FX'}</h2><button onClick={() => openModal('fx')} className="btn-primary !py-1.5 !px-3 !text-xs">{ar ? 'تعديل' : 'Edit'}</button></div>
          {row(ar ? 'عملة الفندق' : 'Hotel currency', data.fxPolicy.baseCurrency)}
          {row(ar ? 'العملات المفعلة' : 'Active currencies', data.fxPolicy.activeCurrencies.join(', '))}
          {row(ar ? 'المصدر الأساسي للأسعار' : 'Primary FX source', data.fxPolicy.primary)}
          {row(ar ? 'المصدر الاحتياطي' : 'Fallback FX source', data.fxPolicy.fallback)}
          {row(ar ? 'اعتبار السعر قديمًا بعد' : 'Rate stale after', `${data.fxPolicy.staleHours} ${ar ? 'ساعة' : 'hour(s)'}`)}
        </div>
      )}

      {tab === 'payments' && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4">
          <div className="flex items-center justify-between mb-2"><h2 className="font-extrabold text-sm">{ar ? 'الدفع والموافقات' : 'Payments & approvals'}</h2><button onClick={() => openModal('payments')} className="btn-primary !py-1.5 !px-3 !text-xs">{ar ? 'تعديل' : 'Edit'}</button></div>
          {row(ar ? 'طرق الدفع المفعلة' : 'Enabled payment methods', data.paymentMethods.join(', '))}
          {row(ar ? 'تسوية البطاقات عبر بوابة' : 'Card gateway settlement required', boolBadge(Boolean(p.require_gateway_settlement_for_card)))}
          {row(ar ? 'فصل المهام (لا يعتمد أحد طلب نفسه)' : 'Separation of duties', boolBadge(Boolean(p.enable_separation_of_duties)))}
          {row(ar ? 'السماح بمخزون سالب' : 'Allow negative stock', boolBadge(Boolean(p.allow_negative_stock)))}
          {/* Sensitive-button policies (GAP §8, item 8 — Kelany 1's
              hide-sensitive-buttons-by-default, grouped by function
              as in V1). Display-only switches, all OFF by default:
              an OFF switch hides its button even from a user who
              holds the permission; an ON switch shows it only to a
              user who holds the permission. Permissions, SoD and
              audit are untouched. Placed above the (long) approval
              rules list so the whole section fits at 1366×768 with
              no scrolling. */}
          <h3 className="font-extrabold text-sm mt-4 mb-1">{ar ? 'سياسات الأزرار الحساسة' : 'Sensitive-button policies'}</h3>
          <p className="text-[11px] text-slate-500 mb-1">{ar ? 'الأزرار الحساسة مخفية افتراضيًا — لا تظهر إلا بقرار إداري صريح هنا، وحتى حينها تظهر فقط لمن يملك الصلاحية. المفاتيح طبقة عرض فقط؛ الصلاحيات وفصل المهام والتدقيق كما هي.' : 'Sensitive buttons are hidden by default — they appear only by an explicit management decision here, and even then only to users who hold the permission. These switches are a display layer only; permissions, separation of duties and audit are unchanged.'}</p>
          <h4 className="font-bold text-xs mt-2 mb-1">{ar ? 'المحاسبة والتحكم الحساس' : 'Accounting & sensitive control'}</h4>
          {row(ar ? 'إظهار زر الإبطال (عكس المعاملة المعتمدة)' : 'Show void button (reverse approved transaction)', boolBadge(s.show_void_button === '1'))}
          {row(ar ? 'إظهار الحذف النهائي (حساب في دليل الحسابات)' : 'Show hard delete (chart-of-accounts account)', boolBadge(s.show_hard_delete_button === '1'))}
          {row(ar ? 'إظهار تعديل طريقة الدفع بعد التأكيد' : 'Show payment-method correction after confirmation', boolBadge(s.show_correct_payment_method_button === '1'))}
          <h4 className="font-bold text-xs mt-2 mb-1">{ar ? 'التشغيل والخدمات' : 'Operations & services'}</h4>
          {row(ar ? 'إظهار حذف خدمات اللاندري (قائمة الأسعار)' : 'Show laundry service delete (price list)', boolBadge(s.show_laundry_delete_button === '1'))}
          <button onClick={() => openModal('sensitive')} className="btn-primary !py-1.5 !px-3 !text-xs mt-2">{ar ? 'تعديل سياسات الأزرار' : 'Edit button policies'}</button>
          <h3 className="font-extrabold text-sm mt-4 mb-2">{ar ? 'قواعد الاعتماد' : 'Approval rules'}</h3>
          <div className="space-y-2">
            {data.approvalRules.map((r) => (
              <div key={r.id} className="p-3 rounded-lg border border-slate-200 dark:border-slate-700 text-xs flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="font-bold">{r.operation_type}</div>
                  <div className="text-slate-500">{ar ? `من ${r.min_amount} — ${r.required_levels} مستوى — المعتمد: ${r.approver_role_code}` : `From ${r.min_amount} — ${r.required_levels} level(s) — Approver: ${r.approver_role_code}`}{r.is_active ? '' : ar ? ' — متوقفة' : ' — inactive'}</div>
                </div>
                <button
                  onClick={() => { setForm({ ruleId: r.id, min_amount: r.min_amount, required_levels: r.required_levels, approver_role_code: r.approver_role_code, is_active: Boolean(r.is_active) }); setModal('rule'); }}
                  className="btn-secondary !py-1 !px-3 !text-xs"
                >{ar ? 'تعديل القاعدة' : 'Edit rule'}</button>
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === 'ops' && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4">
          <h2 className="font-extrabold text-sm mb-2">{ar ? 'التشغيل: الصناديق' : 'Operations: cash boxes'}</h2>
          <p className="text-[11px] text-slate-500 mb-2">{ar ? 'الصناديق تُدار من صفحة الخزائن والبنوك. هنا عرض فقط.' : 'Cash boxes are managed from the Cash & Banks page. Read-only here.'}</p>
          <div className="space-y-2">
            {data.cashBoxes.map((cb) => (
              <div key={cb.id} className="p-3 rounded-lg border border-slate-200 dark:border-slate-700 text-xs flex items-center justify-between gap-2">
                <div><div className="font-bold">{ar ? cb.name_ar : cb.name_en} ({cb.code})</div><div className="text-slate-500">{cb.box_type} — {cb.currency}</div></div>
                <div className="font-bold">{Number(cb.current_balance || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })} {cb.currency}</div>
              </div>
            ))}
          </div>
          {onNavigate && <button onClick={() => onNavigate('cash')} className="btn-secondary mt-3 !text-xs">{ar ? 'فتح الخزائن والبنوك' : 'Open Cash & Banks'}</button>}
        </div>
      )}

      {tab === 'hr' && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4">
          <div className="flex items-center justify-between mb-2">
            <h2 className="font-extrabold text-sm">{ar ? 'سياسات الحضور والمرتبات' : 'Human Resources — salary, attendance & advance rules'}</h2>
            <HelpTip text={HELP.hrPolicies} label="شرح: سياسات الحضور والمرتبات" />
            {canHrSettings && <button onClick={() => openModal('hr')} className="btn-primary !py-1.5 !px-3 !text-xs">{ar ? 'تعديل' : 'Edit'}</button>}
          </div>
          <p className="text-[11px] text-slate-500 mb-2">
            {ar
              ? 'معادلة الراتب (للقراءة فقط — لا تُعدَّل من هنا، بل من الحقول أدناه): الصافي = (أساسي + بدلات + إضافي − خصم غياب − خصم تأخير) − قسط السلفة − خصم البوفيه. يوم الغياب = الأساسي ÷ عدد أيام العمل في الشهر. تغيير أي قاعدة لا يعيد كتابة مسير معتمد أبداً — المسيرات تحفظ نسخة من الإعدادات وقت إنشائها.'
              : 'Salary formula (read-only — change it via the fields below): net = (base + allowances + overtime − absence − late) − advance installment − buffet deduction. One absent day = base ÷ workdays per month. Changing a rule never rewrites an approved run — runs freeze the settings snapshot from draft time.'}
          </p>
          {!canHrSettings && <p className="text-[11px] text-amber-700 mb-2">{ar ? 'التعديل بصلاحية إدارة إعدادات الموارد البشرية فقط.' : 'Editing needs the HR settings permission.'}</p>}
          {row(ar ? 'يوم صرف الراتب من الشهر' : 'Pay day of month', `${Number(s.hr_pay_day ?? 28)}`)}
          {row(ar ? 'أيام العمل في الشهر (مقسوم الراتب اليومي)' : 'Workdays per month (daily-rate divisor)', `${Number(s.hr_workdays_per_month ?? 30)}`)}
          {row(ar ? 'تفعيل خصم التأخير' : 'Late deduction enabled', boolBadge(s.hr_late_deduction_enabled !== '0'))}
          {row(ar ? 'فترة السماح للتأخير (دقيقة)' : 'Late grace (minutes)', `${Number(s.hr_late_grace_minutes ?? 15)}`)}
          {row(ar ? 'طريقة خصم التأخير' : 'Late deduction mode', (s.hr_late_deduction_mode || 'per_minute') === 'per_minute' ? (ar ? 'لكل دقيقة' : 'Per minute') : (s.hr_late_deduction_mode === 'per_hour' ? (ar ? 'لكل ساعة' : 'Per hour') : (ar ? 'مبلغ ثابت لليوم' : 'Flat per day')))}
          {row(ar ? `خصم الدقيقة المتأخرة (${data.fxPolicy.baseCurrency})` : `Late deduction per minute (${data.fxPolicy.baseCurrency})`, `${Number(s.hr_late_deduction_per_minute ?? 0.5)}`)}
          {row(ar ? `خصم الساعة المتأخرة (${data.fxPolicy.baseCurrency})` : `Late deduction per hour (${data.fxPolicy.baseCurrency})`, `${Number(s.hr_late_deduction_per_hour ?? 25)}`)}
          {row(ar ? `خصم التأخير الثابت لليوم (${data.fxPolicy.baseCurrency})` : `Flat late deduction per day (${data.fxPolicy.baseCurrency})`, `${Number(s.hr_late_flat_amount ?? 50)}`)}
          {row(ar ? `أقصى خصم تأخير في اليوم (${data.fxPolicy.baseCurrency})` : `Max late deduction per day (${data.fxPolicy.baseCurrency})`, `${Number(s.hr_late_max_per_day ?? 200)}`)}
          {row(ar ? `خصم يوم الغياب (${data.fxPolicy.baseCurrency})` : `Absence deduction per day (${data.fxPolicy.baseCurrency})`, (s.hr_absence_deduction_per_day ?? '') === '' ? (ar ? 'يُحسب: الأساسي ÷ أيام العمل' : 'Computed: base ÷ workdays') : `${Number(s.hr_absence_deduction_per_day)}`)}
          {row(ar ? 'الإضافي (أوفر تايم)' : 'Overtime', <span className="flex items-center gap-2">{boolBadge(s.hr_overtime_enabled === '1')} {s.hr_overtime_enabled === '1' ? `${Number(s.hr_overtime_rate_per_hour ?? 30)} ${data.fxPolicy.baseCurrency}/${ar ? 'ساعة' : 'hour'}` : (ar ? 'متوقف افتراضياً' : 'Off by default')}</span>)}
          {row(ar ? 'أقصى سلفة (× الراتب الأساسي)' : 'Max advance (× base salary)', `${Number(s.hr_advance_max_months ?? 1)}`)}
          {row(ar ? 'أقصى أقساط للسلفة' : 'Max advance installments', `${Number(s.hr_advance_max_installments ?? 3)}`)}
          {row(ar ? 'سلف مفتوحة متعددة للموظف' : 'Multiple open advances per employee', boolBadge(s.hr_advance_allow_multiple === '1'))}
          {row(ar ? 'نافذة تكرار البصمة (دقيقة)' : 'Duplicate punch window (minutes)', `${Number(s.hr_scan_duplicate_window_minutes ?? 15)}`)}
          {row(ar ? 'تنبيه انقطاع الدفع المباشر بعد (ساعة)' : 'Direct-push silence alert after (hours)', `${Number(s.hr_device_push_stale_hours ?? 26)}`)}
          {row(ar ? 'حد السلفة بأيام الحضور المستحقة' : 'Earned-days advance cap', boolBadge(s.hr_advance_earned_cap_enabled !== '0'))}
          {row(ar ? 'مقسوم أجر اليوم للسلفة' : 'Advance daily-rate divisor', `${Number(s.hr_advance_earned_day_divisor ?? 30)}`)}
          {row(ar ? 'نافذة تكرار المسح (دقيقة)' : 'Scan duplicate window (minutes)', `${Number(s.hr_scan_duplicate_window_minutes ?? 15)}`)}
          {row(ar ? 'وقت الخروج التلقائي' : 'Auto check-out time', s.hr_auto_checkout_time || '23:59')}
          {row(ar ? 'تسوية بوفيه الموظفين الافتراضية' : 'Default staff buffet settlement', (s.hr_buffet_settle_default || 'payroll') === 'payroll' ? (ar ? 'تُخصم من الراتب' : 'Deduct from salary') : (ar ? 'تبقى — يدفع نقداً' : 'Left — paid in cash'))}
          {row(ar ? 'الموظف يرى مرتبه الخاص' : 'Employee sees own salary', boolBadge(s.hr_employee_sees_own_salary !== '0'))}
          {onNavigate && <button onClick={() => onNavigate('hr')} className="btn-secondary mt-3 !text-xs">{ar ? 'فتح لوحة الموارد البشرية' : 'Open HR dashboard'}</button>}
        </div>
      )}

      {tab === 'roles' && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4">
          <h2 className="font-extrabold text-sm mb-2">{ar ? 'الأدوار والصلاحيات' : 'Roles & permissions'}</h2>
          <p className="text-xs text-slate-500 mb-3">{ar ? 'الأدوار والصلاحيات موجودة أصلًا في النظام ولا نعيد بناءها — تُدار من صفحة الإدارة والأمان (المستخدمون)، وهنا تظهر قواعد الاعتماد المرتبطة بالأدوار.' : 'Roles and permissions already exist and are managed from Admin & Security (Users). Approval rules linked to roles are shown under Payments.'}</p>
          {onNavigate && <button onClick={() => onNavigate('admin')} className="btn-primary !text-xs">{ar ? 'فتح الإدارة والأمان' : 'Open Admin & Security'}</button>}
        </div>
      )}

      {tab === 'seasonal' && <SeasonalRatesPanel lang={lang} canEdit={Boolean(canEdit)} baseCurrency={data.fxPolicy.baseCurrency} />}

      {tab === 'notifications' && canManageNotifications && (
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <h2 className="font-extrabold text-sm">{ar ? 'إشعارات الهاتف وتوجيهها' : 'Phone notifications & routing'}</h2>
            <HelpTip text={HELP.notificationsRouting} label="شرح: إشعارات الهاتف وتوجيهها" />
          </div>
          <NotificationRoutingPanel lang={lang} />
        </div>
      )}

      {tab === 'whatsapp' && (
        <WhatsAppTemplatesPanel
          lang={lang}
          canEdit={Boolean(user.permissions?.includes('whatsapp.templates.manage') || canEdit)}
        />
      )}

      {tab === 'backup' && <BackupPanel lang={lang} />}

      {tab === 'assistant_learning' && isAssistantManager && <AssistantLearningPanel lang={lang} />}

      {/* ===== Edit popup modal ===== */}
      {modal && modal !== 'rule' && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={() => setModal(null)}>
          <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-lg max-h-[85dvh] overflow-y-auto p-5" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-3">
              <h3 className="font-extrabold">{ar ? 'تعديل الإعدادات' : 'Edit settings'}</h3>
              <button onClick={() => setModal(null)} className="p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"><X className="w-4 h-4" /></button>
            </div>
            <div className="space-y-3">
              {modal === 'hotel' && (<>
                {field(ar ? 'اسم الفندق (عربي)' : 'Hotel name (AR)', <input className={inputCls} value={String(form.name_ar ?? '')} onChange={(e) => set('name_ar', e.target.value)} />)}
                {field(ar ? 'اسم الفندق (إنجليزي)' : 'Hotel name (EN)', <input className={inputCls} value={String(form.name_en ?? '')} onChange={(e) => set('name_en', e.target.value)} />)}
                {field(ar ? 'العملة الأساسية' : 'Base currency', <select className={inputCls} value={String(form.currency ?? 'EGP')} onChange={(e) => set('currency', e.target.value)}>{CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}</select>)}
                {field(ar ? 'المنطقة الزمنية' : 'Timezone', <select className={inputCls} value={String(form.timezone ?? 'Africa/Cairo')} onChange={(e) => set('timezone', e.target.value)}>{TIMEZONES.map((z) => <option key={z} value={z}>{z}</option>)}</select>)}
                {field(ar ? 'اللغة الافتراضية' : 'Default language', <select className={inputCls} value={String(form.default_language ?? 'ar')} onChange={(e) => set('default_language', e.target.value)}><option value="ar">العربية</option><option value="en">English</option></select>)}
                <div className="grid grid-cols-2 gap-3">
                  {field(ar ? 'موعد الدخول' : 'Check-in', <input type="time" className={inputCls} value={String(form.check_in_time ?? '14:00')} onChange={(e) => set('check_in_time', e.target.value)} />)}
                  {field(ar ? 'موعد الخروج' : 'Check-out', <input type="time" className={inputCls} value={String(form.check_out_time ?? '12:00')} onChange={(e) => set('check_out_time', e.target.value)} />)}
                </div>
                {field(ar ? 'العنوان' : 'Address', <input className={inputCls} value={String(form.address ?? '')} onChange={(e) => set('address', e.target.value)} />)}
                {field(ar ? 'الهاتف' : 'Phone', <input className={inputCls} value={String(form.phone ?? '')} onChange={(e) => set('phone', e.target.value)} />)}
                {field(ar ? 'البريد' : 'Email', <input className={inputCls} value={String(form.email ?? '')} onChange={(e) => set('email', e.target.value)} />)}
                {field(ar ? 'الرقم الضريبي' : 'Tax number', <input className={inputCls} value={String(form.tax_number ?? '')} onChange={(e) => set('tax_number', e.target.value)} />)}
                <p className="text-[11px] text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 rounded-lg p-2">{ar ? 'بيانات الفاتورة الإلكترونية (المُصدِر): تُطبع على الفاتورة وتدخل في ملف التصدير بتنسيق مصلحة الضرائب. تنسيق متوافق للتصدير، الربط الرسمي بمنظومة الفاتورة الإلكترونية خطوة منفصلة — النظام لا يرسل للمصلحة ولا يحصل على UUID رسمي.' : 'E-invoice issuer data: printed on invoices and included in the ETA-format export. Export-compatible format only; official ETA integration is a separate step.'}</p>
                <div className="grid grid-cols-2 gap-3">
                  {field(ar ? 'كود النشاط الضريبي' : 'Taxpayer activity code', <input className={inputCls} value={String(form.taxpayer_activity_code ?? '')} onChange={(e) => set('taxpayer_activity_code', e.target.value)} placeholder="مثال: 5510" />)}
                  {field(ar ? 'كود الفرع' : 'Branch ID', <input className={inputCls} value={String(form.branch_id ?? '0')} onChange={(e) => set('branch_id', e.target.value)} />)}
                </div>
                <div className="grid grid-cols-2 gap-3">
                  {field(ar ? 'المحافظة' : 'Governate', <input className={inputCls} value={String(form.governate ?? '')} onChange={(e) => set('governate', e.target.value)} />)}
                  {field(ar ? 'المدينة / المنطقة' : 'Region / city', <input className={inputCls} value={String(form.region_city ?? '')} onChange={(e) => set('region_city', e.target.value)} />)}
                </div>
                <div className="grid grid-cols-3 gap-3">
                  {field(ar ? 'الشارع' : 'Street', <input className={inputCls} value={String(form.street ?? '')} onChange={(e) => set('street', e.target.value)} />)}
                  {field(ar ? 'رقم المبنى' : 'Building no.', <input className={inputCls} value={String(form.building_number ?? '')} onChange={(e) => set('building_number', e.target.value)} />)}
                  {field(ar ? 'الرمز البريدي' : 'Postal code', <input className={inputCls} value={String(form.postal_code ?? '')} onChange={(e) => set('postal_code', e.target.value)} />)}
                </div>
              </>)}
              {modal === 'finance' && (<>
                {checkField(ar ? 'تفعيل الضريبة' : 'Enable tax', ar ? 'إذا أوقفتها، لن تُحسب الضريبة في أي حجز ولن تظهر في الفواتير.' : 'When off, no tax is charged on any booking and it never appears on invoices.', 'tax_enabled')}
                {field(ar ? 'نسبة الضريبة %' : 'Tax rate %', <input type="number" step="0.01" min={0} max={100} className={inputCls} value={Number(form.tax_rate ?? 0)} onChange={(e) => set('tax_rate', Number(e.target.value))} />)}
                {checkField(ar ? 'تفعيل رسم الخدمة' : 'Enable service charge', ar ? 'نفس قاعدة الضريبة: اختياري ويظهر فقط عند التفعيل.' : 'Same opt-in rule as tax.', 'service_charge_enabled')}
                {field(ar ? 'نسبة رسم الخدمة %' : 'Service charge %', <input type="number" step="0.01" min={0} max={100} className={inputCls} value={Number(form.service_charge_rate ?? 0)} onChange={(e) => set('service_charge_rate', Number(e.target.value))} />)}
                {checkField(ar ? 'تفعيل ضريبة المدينة' : 'Enable city tax', '', 'city_tax_enabled')}
                {field(ar ? 'نسبة ضريبة المدينة %' : 'City tax %', <input type="number" step="0.01" min={0} max={100} className={inputCls} value={Number(form.city_tax_rate ?? 0)} onChange={(e) => set('city_tax_rate', Number(e.target.value))} />)}
                {checkField(ar ? 'الضريبة والخدمة مفعّلة افتراضيًا عند إنشاء/تعديل حجز' : 'Tax & service on by default in booking wizard/edit', ar ? 'متوقف افتراضيًا: الحجز يبدأ بدون ضريبة والريسبشن يفعّلها يدويًا. عند التفعيل يبدأ مربع الضريبة والخدمة مفعّلًا (ويقدر يوقفه في أي حجز) — ولا تُحسب إلا إذا كانت الضريبة أو الخدمة مفعّلة أصلًا أعلاه.' : 'Off by default: bookings start tax-free and reception ticks it manually. When on, the tax & service box starts ticked (still untickable per booking) — charged only if tax/service themselves are enabled above.', 'tax_default_on')}
                {checkField(ar ? 'تفعيل ضريبة المطعم / نقاط البيع' : 'Enable restaurant / POS tax', ar ? 'أوامر البوفيه والمطعم تُحسب ضريبتها فقط عند التفعيل.' : 'F&B orders are taxed only when enabled.', 'pos_tax_enabled')}
                {field(ar ? `حد الإيصال الإجباري (${data.fxPolicy.baseCurrency})` : `Receipt threshold (${data.fxPolicy.baseCurrency})`, <input type="number" min={0} className={inputCls} value={Number(form.expense_receipt_threshold ?? 0)} onChange={(e) => set('expense_receipt_threshold', Number(e.target.value))} />)}
                <p className="text-[11px] text-slate-500 -mt-2">{ar ? 'المصروف بهذا المبلغ أو أكثر يحتاج صورة إيصال إجبارية؛ أقل من ذلك يكفي سبب مكتوب لعدم وجود إيصال. 0 تعني بدون حد.' : 'An expense at or above this amount requires a receipt photo; below it a written no-receipt reason is enough. 0 means no limit.'}</p>
                {field(ar ? `حد مصروف الريسبشن الواحد (${data.fxPolicy.baseCurrency})` : `Receptionist expense cap (${data.fxPolicy.baseCurrency})`, <input type="number" min={0} className={inputCls} value={Number(form.expense_receptionist_cap ?? 0)} onChange={(e) => set('expense_receptionist_cap', Number(e.target.value))} />)}
                <p className="text-[11px] text-slate-500 -mt-2">{ar ? 'أقصى مبلغ لمصروف واحد يسجله موظف الاستقبال؛ ما زاد عنه يحتاج مديرًا، وكل مصروفات الريسبشن تبقى معلقة حتى اعتماد المدير. 0 تعني بدون حد.' : 'Maximum amount for a single expense recorded by a receptionist; above it needs a manager, and every receptionist expense stays pending until the manager approves it. 0 means no limit.'}</p>
              </>)}
              {modal === 'booking' && (<>
                {field(ar ? 'نسبة العربون الافتراضية %' : 'Default deposit %', <input type="number" step="0.01" min={0} max={100} className={inputCls} value={Number(form.deposit_percent ?? 0)} onChange={(e) => set('deposit_percent', Number(e.target.value))} />)}
                <div className="grid grid-cols-3 gap-3">
                  {field(ar ? 'إلغاء مجاني قبل (يوم)' : 'Free cancel before (days)', <input type="number" min={0} max={365} className={inputCls} value={Number(form.cancel_free_days ?? 1)} onChange={(e) => set('cancel_free_days', Number(e.target.value))} />)}
                  {field(ar ? 'رسوم الإلغاء (ليلة)' : 'Cancel fee (nights)', <input type="number" step="0.5" min={0} max={30} className={inputCls} value={Number(form.cancel_fee_nights ?? 1)} onChange={(e) => set('cancel_fee_nights', Number(e.target.value))} />)}
                  {field(ar ? 'رسوم عدم الحضور (ليلة)' : 'No-show fee (nights)', <input type="number" step="0.5" min={0} max={30} className={inputCls} value={Number(form.no_show_fee_nights ?? 1)} onChange={(e) => set('no_show_fee_nights', Number(e.target.value))} />)}
                </div>
                {field(ar ? 'نسبة نصف اليوم %' : 'Half-day %', <input type="number" step="0.5" min={0} max={100} className={inputCls} value={Number(form.half_day_percent ?? 50)} onChange={(e) => set('half_day_percent', Number(e.target.value))} />)}
                {field(ar ? `سعر السرير الإضافي / ليلة (${data.fxPolicy.baseCurrency})` : `Extra bed price / night (${data.fxPolicy.baseCurrency})`, <input type="number" step="0.01" min={0} className={inputCls} value={Number(form.extra_bed_price ?? 0)} onChange={(e) => set('extra_bed_price', Number(e.target.value))} />)}
                <p className="text-[11px] text-slate-500 -mt-2">{ar ? '0 تعني أن السرير الإضافي غير مفعّل ولا يظهر في الحجز. السعر يُثبَّت على الحجز وقت إنشائه، وتغييره هنا لا يغيّر الحجوزات القائمة.' : '0 means extra beds are off and hidden in booking. The price is snapshotted onto each booking at creation; changing it here never rewrites existing bookings.'}</p>
                <div className="grid grid-cols-2 gap-3">
                  {field(ar ? 'دخول نصف اليوم' : 'Half-day check-in', <input type="time" className={inputCls} value={String(form.half_day_checkin_time ?? '08:00')} onChange={(e) => set('half_day_checkin_time', e.target.value)} />)}
                  {field(ar ? 'خروج نصف اليوم' : 'Half-day check-out', <input type="time" className={inputCls} value={String(form.half_day_checkout_time ?? '18:00')} onChange={(e) => set('half_day_checkout_time', e.target.value)} />)}
                </div>
                <div className="grid grid-cols-2 gap-3">
                  {field(ar ? 'بالغون افتراضيًا' : 'Default adults', <input type="number" min={0} max={20} className={inputCls} value={Number(form.default_adults ?? 2)} onChange={(e) => set('default_adults', Number(e.target.value))} />)}
                  {field(ar ? 'أطفال افتراضيًا' : 'Default children', <input type="number" min={0} max={20} className={inputCls} value={Number(form.default_children ?? 0)} onChange={(e) => set('default_children', Number(e.target.value))} />)}
                </div>
                {field(ar ? 'نافذة تذكير التحصيل — كم مرة تظهر؟' : 'Collection reminder window — how often?', (
                  <select className={inputCls} value={String(form.collection_reminder_frequency ?? 'day2')} onChange={(e) => set('collection_reminder_frequency', e.target.value)}>
                    {COLLECTION_FREQUENCIES.map((o) => <option key={o.value} value={o.value}>{ar ? o.ar : o.en}</option>)}
                  </select>
                ))}
                <p className="text-[11px] text-slate-500 -mt-2">{ar ? 'نافذة منسقة تظهر للاستقبال بغرف عليها تحصيل — يغلقها الموظف بنفسه ولا تعطله عن عمله. بعد استنفاد العدد لا تظهر مجدداً حتى اليوم/الوردية التالية.' : 'A neat window shown to reception for rooms with collection due — the receptionist closes it himself and it never blocks his work. Once the count is reached it stays away until the next day/shift.'}</p>
                <div className="grid grid-cols-2 gap-3">
                  {field(ar ? 'مهلة تأكيد الحجز قيد الانتظار (ساعة)' : 'Tentative hold (hours)', <input type="number" min={1} max={720} className={inputCls} value={Number(form.tentative_hold_hours ?? 24)} onChange={(e) => set('tentative_hold_hours', Number(e.target.value))} />)}
                  {field(ar ? 'تحذير قبل انتهاء المهلة بـ (ساعة)' : 'Warn before deadline (hours)', <input type="number" min={1} max={168} className={inputCls} value={Number(form.tentative_warning_hours_before ?? 4)} onChange={(e) => set('tentative_warning_hours_before', Number(e.target.value))} />)}
                </div>
                <p className="text-[11px] text-slate-500 -mt-2">{ar ? 'الحجز «قيد الانتظار» يحجز الغرفة حتى نهاية المهلة — بحد أقصى يوم الوصول 6 مساءً بتوقيت القاهرة — ويصل تحذير قبل انتهائها، وبعدها يُحرَّر تلقائيًا ما لم يُؤكَّد (إلا لو عليه دفعات، ساعتها يتنبّه المدير ولا يُلغى). المهلة تُثبَّت على كل حجز وقت إنشائه، وتغييرها هنا لا يحرّك مهل الحجوزات القائمة. التحذير لازم يكون أقل من المهلة.' : 'A tentative booking holds its room until the deadline — at most arrival day 18:00 Cairo — with a warning before it ends, then it is released automatically unless confirmed (if it has payments, the manager is alerted instead of cancelling). The deadline is snapshotted per booking at creation; changing it here never moves existing deadlines. The warning must be less than the hold.'}</p>
                {checkField(ar ? 'تفعيل تنبيهات تقادم المعلق' : 'Enable pending-aging alerts', ar ? 'معاملة بلا قرار: تذكير لمسؤولها بعد الدرجة الأولى، وتنبيه أعلى للمدير بعد الدرجة الثانية — كل درجة تُرسل مرة واحدة لكل معاملة.' : 'An undecided transaction: a reminder to its owner after tier 1, a higher manager alert after tier 2 — each tier fires once per transaction.', 'pending_aging_enabled')}
                <div className="grid grid-cols-2 gap-3">
                  {field(ar ? 'الدرجة الأولى بعد (يوم) — 0 للإيقاف' : 'Tier 1 after (days) — 0 to disable', <input type="number" min={0} max={30} className={inputCls} value={Number(form.pending_aging_tier1_days ?? 2)} onChange={(e) => set('pending_aging_tier1_days', Number(e.target.value))} />)}
                  {field(ar ? 'الدرجة الثانية بعد (يوم) — 0 للإيقاف' : 'Tier 2 after (days) — 0 to disable', <input type="number" min={0} max={30} className={inputCls} value={Number(form.pending_aging_tier2_days ?? 5)} onChange={(e) => set('pending_aging_tier2_days', Number(e.target.value))} />)}
                </div>
              </>)}
              {modal === 'fx' && (<>
                {field(ar ? 'العملات المفعلة (مفصولة بفاصلة)' : 'Active currencies (comma separated)', <input className={inputCls} value={String(form.active_currencies ?? '')} onChange={(e) => set('active_currencies', e.target.value)} placeholder="EGP, USD, EUR, SAR" />)}
                {field(ar ? 'المصدر الأساسي للأسعار' : 'Primary FX source', <select className={inputCls} value={String(form.fx_source_primary ?? 'open.er-api.com')} onChange={(e) => set('fx_source_primary', e.target.value)}>{FX_SOURCES.map((s) => <option key={s} value={s}>{s}</option>)}</select>)}
                {field(ar ? 'المصدر الاحتياطي' : 'Fallback FX source', <select className={inputCls} value={String(form.fx_source_fallback ?? 'frankfurter')} onChange={(e) => set('fx_source_fallback', e.target.value)}>{FX_SOURCES.map((s) => <option key={s} value={s}>{s}</option>)}</select>)}
                {field(ar ? 'اعتبار السعر قديمًا بعد (ساعة)' : 'Rate stale after (hours)', <input type="number" min={1} max={720} className={inputCls} value={Number(form.fx_stale_hours ?? 24)} onChange={(e) => set('fx_stale_hours', Number(e.target.value))} />)}
              </>)}
              {modal === 'payments' && (<>
                <div className="space-y-2">
                  <span className="block text-xs font-semibold">{ar ? 'طرق الدفع المفعلة — سداد نقدي أولًا دائمًا، ثم على الفوليو حيث ينطبق، ولا شيك إلا لو أنشأته صراحة. الحاويات والعملات المرتبطة بكل طريقة وقسم تُدار من صفحة الخزينة والحاويات، والعملة لا تظهر إلا لو لها حاوية مفعّلة مرتبطة.' : 'Enabled payment methods'}</span>
                  {PAYMENT_METHODS.map((m) => (
                    <label key={m.code} className="flex items-center gap-2 text-sm cursor-pointer">
                      <input type="checkbox" checked={((form.payment_methods_enabled as string[]) || []).includes(m.code)} onChange={(e) => { const cur = ((form.payment_methods_enabled as string[]) || []); set('payment_methods_enabled', e.target.checked ? [...cur, m.code] : cur.filter((c) => c !== m.code)); }} className="w-4 h-4 accent-amber-500" />
                      {ar ? m.ar : m.en} <span className="text-slate-400 text-xs">({m.code})</span>
                    </label>
                  ))}
                </div>
                {checkField(ar ? 'تسوية البطاقات عبر بوابة دفع' : 'Card gateway settlement required', '', 'require_gateway_settlement_for_card')}
                {checkField(ar ? 'فصل المهام (لا يعتمد أحد طلب نفسه)' : 'Separation of duties', '', 'enable_separation_of_duties')}
                {checkField(ar ? 'السماح بمخزون سالب' : 'Allow negative stock', '', 'allow_negative_stock')}
              </>)}
              {modal === 'sensitive' && (<>
                <p className="text-[11px] text-slate-500">{ar ? 'مفاتيح عرض فقط — المفتاح المتوقف يخفي الزر حتى لمن يملك الصلاحية، والمفتاح المشغّل يُظهره لمن يملك الصلاحية فقط. الصلاحيات وفصل المهام والتدقيق لا تتغير. التغيير هنا يُسجَّل في سجل التدقيق.' : 'Display-only switches — an off switch hides the button even from a user who holds the permission; an on switch shows it only to a user who holds the permission. Permissions, separation of duties and audit do not change. Changes here are written to the audit log.'}</p>
                <h4 className="font-bold text-xs mt-1">{ar ? 'المحاسبة والتحكم الحساس' : 'Accounting & sensitive control'}</h4>
                {checkField(ar ? 'إظهار زر الإبطال' : 'Show void button', ar ? 'زر «عكس المعاملة» في تفاصيل طلب الاعتماد المعتمد (للمدير فقط).' : 'The “Reverse transaction” button on an approved approval request (manager only).', 'show_void_button')}
                {checkField(ar ? 'إظهار الحذف النهائي' : 'Show hard delete', ar ? 'زر «حذف نهائي» لحساب في دليل الحسابات (للمدير فقط).' : 'The “Delete” button on a chart-of-accounts account (manager only).', 'show_hard_delete_button')}
                {checkField(ar ? 'إظهار تعديل طريقة الدفع بعد التأكيد' : 'Show payment-method correction after confirmation', ar ? 'زر «تصحيح طريقة الدفع» في تفاصيل طلب الاعتماد (للمدير فقط).' : 'The “Correct payment method” button on an approval request (manager only).', 'show_correct_payment_method_button')}
                <h4 className="font-bold text-xs mt-1">{ar ? 'التشغيل والخدمات' : 'Operations & services'}</h4>
                {checkField(ar ? 'إظهار حذف خدمات اللاندري' : 'Show laundry service delete', ar ? 'زر «حذف» لخدمة في قائمة أسعار اللاندري. طلبات اللاندري نفسها لا تُحذف أبدًا — تنتقل للأرشيف.' : 'The “Delete” button on a laundry price-list service. Laundry orders themselves are never deleted — they move to the archive.', 'show_laundry_delete_button')}
              </>)}
              {modal === 'hr' && (<>
                <p className="text-[11px] text-slate-500">{ar ? 'الصافي = (أساسي + بدلات + إضافي − خصم غياب − خصم تأخير) − قسط السلفة − خصم البوفيه. تغيير القواعد لا يعيد كتابة مسير معتمد.' : 'Net = (base + allowances + overtime − absence − late) − advance installment − buffet deduction. Rule changes never rewrite an approved run.'}</p>
                <div className="grid grid-cols-2 gap-3">
                  {field(ar ? 'يوم صرف الراتب (1–28)' : 'Pay day (1–28)', <input type="number" min={1} max={28} className={inputCls} value={Number(form.hr_pay_day ?? 28)} onChange={(e) => set('hr_pay_day', Number(e.target.value))} />)}
                  {field(ar ? 'أيام العمل في الشهر' : 'Workdays per month', <input type="number" min={1} max={31} className={inputCls} value={Number(form.hr_workdays_per_month ?? 30)} onChange={(e) => set('hr_workdays_per_month', Number(e.target.value))} />)}
                  {field(ar ? 'فترة سماح التأخير (دقيقة)' : 'Late grace (minutes)', <input type="number" min={0} max={180} className={inputCls} value={Number(form.hr_late_grace_minutes ?? 15)} onChange={(e) => set('hr_late_grace_minutes', Number(e.target.value))} />)}
                  {field(ar ? 'طريقة خصم التأخير' : 'Late deduction mode', (
                    <select className={inputCls} value={String(form.hr_late_deduction_mode || 'per_minute')} onChange={(e) => set('hr_late_deduction_mode', e.target.value)}>
                      <option value="per_minute">{ar ? 'لكل دقيقة' : 'Per minute'}</option>
                      <option value="per_hour">{ar ? 'لكل ساعة' : 'Per hour'}</option>
                      <option value="flat">{ar ? 'مبلغ ثابت لليوم' : 'Flat per day'}</option>
                    </select>
                  ))}
                  {field(ar ? `خصم الدقيقة (${data.fxPolicy.baseCurrency})` : `Per-minute deduction (${data.fxPolicy.baseCurrency})`, <input type="number" min={0} step="0.01" className={inputCls} value={Number(form.hr_late_deduction_per_minute ?? 0.5)} onChange={(e) => set('hr_late_deduction_per_minute', Number(e.target.value))} />)}
                  {field(ar ? `خصم الساعة (${data.fxPolicy.baseCurrency})` : `Per-hour deduction (${data.fxPolicy.baseCurrency})`, <input type="number" min={0} step="0.01" className={inputCls} value={Number(form.hr_late_deduction_per_hour ?? 25)} onChange={(e) => set('hr_late_deduction_per_hour', Number(e.target.value))} />)}
                  {field(ar ? `خصم اليوم الثابت (${data.fxPolicy.baseCurrency})` : `Flat per-day deduction (${data.fxPolicy.baseCurrency})`, <input type="number" min={0} step="0.01" className={inputCls} value={Number(form.hr_late_flat_amount ?? 50)} onChange={(e) => set('hr_late_flat_amount', Number(e.target.value))} />)}
                  {field(ar ? `أقصى خصم تأخير/يوم (${data.fxPolicy.baseCurrency})` : `Max late deduction/day (${data.fxPolicy.baseCurrency})`, <input type="number" min={0} step="0.01" className={inputCls} value={Number(form.hr_late_max_per_day ?? 200)} onChange={(e) => set('hr_late_max_per_day', Number(e.target.value))} />)}
                  {field(ar ? `خصم يوم الغياب — فارغ = يُحسب (${data.fxPolicy.baseCurrency})` : `Absence deduction/day — empty = computed (${data.fxPolicy.baseCurrency})`, <input type="number" min={0} step="0.01" className={inputCls} value={String(form.hr_absence_deduction_per_day ?? '')} onChange={(e) => set('hr_absence_deduction_per_day', e.target.value)} placeholder={ar ? 'فارغ = الأساسي ÷ أيام العمل' : 'Empty = base ÷ workdays'} />)}
                  {field(ar ? `أجر الساعة الإضافية (${data.fxPolicy.baseCurrency})` : `Overtime rate/hour (${data.fxPolicy.baseCurrency})`, <input type="number" min={0} step="0.01" className={inputCls} value={Number(form.hr_overtime_rate_per_hour ?? 30)} onChange={(e) => set('hr_overtime_rate_per_hour', Number(e.target.value))} />)}
                  {field(ar ? 'أقصى سلفة (× الراتب)' : 'Max advance (× salary)', <input type="number" min={0} max={12} step="0.5" className={inputCls} value={Number(form.hr_advance_max_months ?? 1)} onChange={(e) => set('hr_advance_max_months', Number(e.target.value))} />)}
                  {field(ar ? 'أقصى أقساط للسلفة' : 'Max advance installments', <input type="number" min={1} max={12} className={inputCls} value={Number(form.hr_advance_max_installments ?? 3)} onChange={(e) => set('hr_advance_max_installments', Number(e.target.value))} />)}
                  {field(ar ? 'نافذة تكرار البصمة (دقيقة)' : 'Duplicate punch window (min)', <input type="number" min={1} max={60} className={inputCls} value={Number(form.hr_scan_duplicate_window_minutes ?? 15)} onChange={(e) => set('hr_scan_duplicate_window_minutes', Number(e.target.value))} />)}
                  {field(ar ? 'تنبيه انقطاع الدفع المباشر بعد (ساعة)' : 'Direct-push silence alert after (hours)', <input type="number" min={1} max={168} className={inputCls} value={Number(form.hr_device_push_stale_hours ?? 26)} onChange={(e) => set('hr_device_push_stale_hours', Number(e.target.value))} />)}
                  {field(ar ? 'مقسوم أجر اليوم للسلفة' : 'Advance daily-rate divisor', <input type="number" min={1} max={31} className={inputCls} value={Number(form.hr_advance_earned_day_divisor ?? 30)} onChange={(e) => set('hr_advance_earned_day_divisor', Number(e.target.value))} />)}
                  {field(ar ? 'نافذة تكرار المسح (دقيقة)' : 'Scan duplicate window (min)', <input type="number" min={1} max={60} className={inputCls} value={Number(form.hr_scan_duplicate_window_minutes ?? 15)} onChange={(e) => set('hr_scan_duplicate_window_minutes', Number(e.target.value))} />)}
                  {field(ar ? 'وقت الخروج التلقائي' : 'Auto check-out time', <input type="time" className={inputCls} value={String(form.hr_auto_checkout_time || '23:59')} onChange={(e) => set('hr_auto_checkout_time', e.target.value)} />)}
                  {field(ar ? 'تسوية بوفيه الموظفين الافتراضية' : 'Default staff buffet settlement', (
                    <select className={inputCls} value={String(form.hr_buffet_settle_default || 'payroll')} onChange={(e) => set('hr_buffet_settle_default', e.target.value)}>
                      <option value="payroll">{ar ? 'تُخصم من الراتب' : 'Deduct from salary'}</option>
                      <option value="cash">{ar ? 'تبقى — يدفع نقداً' : 'Left — paid in cash'}</option>
                    </select>
                  ))}
                <h4 className="font-extrabold text-sm pt-2">{ar ? 'قوالب الورديات وأنظمة الإجازة' : 'Shift templates & leave systems'}</h4>
                <p className="text-[11px] text-slate-500 -mt-1">{ar ? 'صباحي/مسائي/ليلي/سهر/بيني بفترتين، وغير المحدد ساعات فقط بلا خصم تأخير. السماح الافتراضي 15 دقيقة ثم خصم بالدقيقة. نظام الإجازة وعدد أيامها يتحدد لكل موظف من ملفه.' : 'Templates with grace; flexible counts hours only. Leave system is per employee.'}</p>
                <div className="grid grid-cols-3 gap-3">
                  {field('صباحي — بداية', <input type="time" className={inputCls} value={String(form.hr_shift_start_MORNING || '08:00')} onChange={(e) => set('hr_shift_start_MORNING', e.target.value)} />)}
                  {field('صباحي — نهاية', <input type="time" className={inputCls} value={String(form.hr_shift_end_MORNING || '16:00')} onChange={(e) => set('hr_shift_end_MORNING', e.target.value)} />)}
                  {field('صباحي — سماح (دقيقة)', <input type="number" min={0} max={180} className={inputCls} value={String(form.hr_shift_grace_MORNING ?? '')} placeholder={ar ? 'فارغ = السماح العام' : 'Empty = global'} onChange={(e) => set('hr_shift_grace_MORNING', e.target.value)} />)}
                  {field('نهاري — بداية', <input type="time" className={inputCls} value={String(form.hr_shift_start_DAY || '09:00')} onChange={(e) => set('hr_shift_start_DAY', e.target.value)} />)}
                  {field('نهاري — نهاية', <input type="time" className={inputCls} value={String(form.hr_shift_end_DAY || '17:00')} onChange={(e) => set('hr_shift_end_DAY', e.target.value)} />)}
                  {field('نهاري — سماح (دقيقة)', <input type="number" min={0} max={180} className={inputCls} value={String(form.hr_shift_grace_DAY ?? '')} placeholder={ar ? 'فارغ = السماح العام' : 'Empty = global'} onChange={(e) => set('hr_shift_grace_DAY', e.target.value)} />)}
                  {field('مسائي — بداية', <input type="time" className={inputCls} value={String(form.hr_shift_start_EVENING || '16:00')} onChange={(e) => set('hr_shift_start_EVENING', e.target.value)} />)}
                  {field('مسائي — نهاية', <input type="time" className={inputCls} value={String(form.hr_shift_end_EVENING || '00:00')} onChange={(e) => set('hr_shift_end_EVENING', e.target.value)} />)}
                  {field('مسائي — سماح (دقيقة)', <input type="number" min={0} max={180} className={inputCls} value={String(form.hr_shift_grace_EVENING ?? '')} placeholder={ar ? 'فارغ = السماح العام' : 'Empty = global'} onChange={(e) => set('hr_shift_grace_EVENING', e.target.value)} />)}
                  {field('ليلي — بداية', <input type="time" className={inputCls} value={String(form.hr_shift_start_NIGHT || '22:00')} onChange={(e) => set('hr_shift_start_NIGHT', e.target.value)} />)}
                  {field('ليلي — نهاية', <input type="time" className={inputCls} value={String(form.hr_shift_end_NIGHT || '06:00')} onChange={(e) => set('hr_shift_end_NIGHT', e.target.value)} />)}
                  {field('ليلي — سماح (دقيقة)', <input type="number" min={0} max={180} className={inputCls} value={String(form.hr_shift_grace_NIGHT ?? '')} placeholder={ar ? 'فارغ = السماح العام' : 'Empty = global'} onChange={(e) => set('hr_shift_grace_NIGHT', e.target.value)} />)}
                  {field('سهر — بداية', <input type="time" className={inputCls} value={String(form.hr_shift_start_SAHAR || '00:00')} onChange={(e) => set('hr_shift_start_SAHAR', e.target.value)} />)}
                  {field('سهر — نهاية', <input type="time" className={inputCls} value={String(form.hr_shift_end_SAHAR || '08:00')} onChange={(e) => set('hr_shift_end_SAHAR', e.target.value)} />)}
                  {field('سهر — سماح (دقيقة)', <input type="number" min={0} max={180} className={inputCls} value={String(form.hr_shift_grace_SAHAR ?? '')} placeholder={ar ? 'فارغ = السماح العام' : 'Empty = global'} onChange={(e) => set('hr_shift_grace_SAHAR', e.target.value)} />)}
                  {field('بيني — بداية', <input type="time" className={inputCls} value={String(form.hr_shift_start_SPLIT || '08:00')} onChange={(e) => set('hr_shift_start_SPLIT', e.target.value)} />)}
                  {field('بيني — نهاية', <input type="time" className={inputCls} value={String(form.hr_shift_end_SPLIT || '12:00')} onChange={(e) => set('hr_shift_end_SPLIT', e.target.value)} />)}
                  {field('بيني — سماح (دقيقة)', <input type="number" min={0} max={180} className={inputCls} value={String(form.hr_shift_grace_SPLIT ?? '')} placeholder={ar ? 'فارغ = السماح العام' : 'Empty = global'} onChange={(e) => set('hr_shift_grace_SPLIT', e.target.value)} />)}
                  {field('بيني — بداية الفترة الثانية', <input type="time" className={inputCls} value={String(form.hr_shift_start2_SPLIT || '16:00')} onChange={(e) => set('hr_shift_start2_SPLIT', e.target.value)} />)}
                  {field('بيني — نهاية الفترة الثانية', <input type="time" className={inputCls} value={String(form.hr_shift_end2_SPLIT || '20:00')} onChange={(e) => set('hr_shift_end2_SPLIT', e.target.value)} />)}
                  {field(ar ? 'نظام الإجازة الافتراضي للموظف الجديد' : 'Default leave system', (
                    <select className={inputCls} value={String(form.hr_default_leave_policy || 'WEEKLY')} onChange={(e) => set('hr_default_leave_policy', e.target.value)}>
                      <option value="WEEKLY">{ar ? 'إجازة أسبوعية' : 'Weekly'}</option>
                      <option value="MONTHLY_DAYS">{ar ? 'عدد أيام في الشهر' : 'Days/month'}</option>
                      <option value="NONE">{ar ? 'بدون إجازة' : 'None'}</option>
                    </select>
                  ))}
                  {field(ar ? 'أيام الإجازة الشهرية الافتراضية' : 'Default monthly leave days', <input type="number" min={0} max={31} className={inputCls} value={Number(form.hr_default_monthly_leave_days ?? 4)} onChange={(e) => set('hr_default_monthly_leave_days', Number(e.target.value))} />)}
                  {field(ar ? 'أيام الراحة الأسبوعية الافتراضية' : 'Default weekly rest days', <input type="number" min={0} max={6} className={inputCls} value={Number(form.hr_default_weekly_rest_days ?? 1)} onChange={(e) => set('hr_default_weekly_rest_days', Number(e.target.value))} />)}
                </div>
                <h4 className="font-extrabold text-sm pt-2">{ar ? 'الوردية الإضافية (التغطية) والبدل الليلي' : 'Extra shift (coverage) & night differential'}</h4>
                <p className="text-[11px] text-slate-500 -mt-1">{ar ? 'موظف يغطي وردية زميل غائب = وردية إضافية تُعتمد من المدير قبل الصرف، وتظهر سطرًا مستقلًا في القسيمة. الافتراضي: أجر يوم كامل (الأساسي ÷ 30) × 1. قانون العمل: الإضافي النهاري 135% والليلي 170% ويوم الراحة 200% — عدّل المضاعف لو حبيت. البدل الليلي متوقف (0%) حتى تفعّله.' : 'Covering an absent colleague = an extra shift, manager-approved before pay, its own payslip line. Default: one day rate × 1. Night differential off (0%) until set.'}</p>
                <div className="grid grid-cols-2 gap-3">
                  {field(ar ? 'طريقة حساب الوردية الإضافية' : 'Extra-shift pay mode', (
                    <select className={inputCls} value={String(form.hr_extra_shift_pay_mode || 'multiplier')} onChange={(e) => set('hr_extra_shift_pay_mode', e.target.value)}>
                      <option value="multiplier">{ar ? 'مضاعف × أجر اليوم (الأساسي ÷ أيام العمل)' : 'Multiplier × day rate'}</option>
                      <option value="flat">{ar ? 'مبلغ ثابت لكل تغطية' : 'Flat amount per coverage'}</option>
                    </select>
                  ))}
                  {field(ar ? 'المضاعف (1 = يوم كامل، 1.5 = يوم ونصف)' : 'Multiplier (1 = full day)', <input type="number" min={0} max={5} step="0.05" className={inputCls} value={Number(form.hr_extra_shift_multiplier ?? 1)} onChange={(e) => set('hr_extra_shift_multiplier', Number(e.target.value))} />)}
                  {field(ar ? `المبلغ الثابت للتغطية (${data.fxPolicy.baseCurrency})` : `Flat coverage amount (${data.fxPolicy.baseCurrency})`, <input type="number" min={0} step="0.01" className={inputCls} value={Number(form.hr_extra_shift_flat_amount ?? 0)} onChange={(e) => set('hr_extra_shift_flat_amount', Number(e.target.value))} />)}
                  {field(ar ? 'البدل الليلي % (0 = متوقف)' : 'Night differential % (0 = off)', <input type="number" min={0} max={100} step="0.5" className={inputCls} value={Number(form.hr_night_differential_percent ?? 0)} onChange={(e) => set('hr_night_differential_percent', Number(e.target.value))} />)}
                  {field(ar ? 'تنبيه يوم عمل أطول من (ساعة)' : 'Long-day flag above (hours)', <input type="number" min={1} max={24} step="0.5" className={inputCls} value={Number(form.hr_max_daily_hours_flag ?? 16)} onChange={(e) => set('hr_max_daily_hours_flag', Number(e.target.value))} />)}
                </div>

                <h4 className="font-extrabold text-sm pt-2">{ar ? 'سياسات الحضور والمرتبات' : 'Attendance & payroll policies'}</h4>
                <p className="text-[11px] text-slate-500 -mt-1">{ar ? 'كل قاعدة هنا قابلة للتعديل وتسري من الحفظ على الحسابات الجديدة فقط — المسيرات الموجودة تحتفظ بنسخة إعداداتها. كل مجموعة لها زر إعادة للافتراضي.' : 'Every rule is editable and applies to new calculations only — existing runs keep their snapshot.'}</p>
                <h5 className="font-bold text-xs pt-1">{ar ? 'الحضور والتأخير والانصراف' : 'Attendance, late & early departure'}</h5>
                <div className="grid grid-cols-2 gap-3">
                  {field(ar ? 'أقل ساعات عمل لليوم الحاضر (0 = أي بصمة حضور)' : 'Min worked hours to count present (0 = any punch)', <input type="number" min={0} max={24} step="0.5" className={inputCls} value={Number(form.hr_min_worked_hours_present ?? 0)} onChange={(e) => set('hr_min_worked_hours_present', Number(e.target.value))} />)}
                  {field(ar ? 'أقصى مدة جلسة مفتوحة لجهاز البصمة (ساعة)' : 'Device open-session max (hours)', <input type="number" min={1} max={48} className={inputCls} value={Number(form.hr_device_open_session_max_hours ?? 18)} onChange={(e) => set('hr_device_open_session_max_hours', Number(e.target.value))} />)}
                  {field(ar ? 'طريقة الخروج التلقائي' : 'Auto check-out mode', (<select className={inputCls} value={String(form.hr_auto_checkout_mode || 'shift_end')} onChange={(e) => set('hr_auto_checkout_mode', e.target.value)}><option value="shift_end">{ar ? 'عند نهاية الوردية' : 'At shift end'}</option><option value="fixed_time">{ar ? 'في وقت ثابت' : 'At fixed time'}</option></select>))}
                  {field(ar ? 'سماح الانصراف المبكر (دقيقة)' : 'Early-departure grace (min)', <input type="number" min={0} max={240} className={inputCls} value={Number(form.hr_early_departure_grace_minutes ?? 15)} onChange={(e) => set('hr_early_departure_grace_minutes', Number(e.target.value))} />)}
                  {field(ar ? `خصم دقيقة الانصراف المبكر (${data.fxPolicy.baseCurrency})` : 'Early-departure per minute', <input type="number" min={0} step="0.01" className={inputCls} value={Number(form.hr_early_departure_per_minute ?? 0.5)} onChange={(e) => set('hr_early_departure_per_minute', Number(e.target.value))} />)}
                  {field(ar ? `أقصى خصم انصراف مبكر/يوم (${data.fxPolicy.baseCurrency})` : 'Max early-departure deduction/day', <input type="number" min={0} step="0.01" className={inputCls} value={Number(form.hr_early_departure_max_per_day ?? 200)} onChange={(e) => set('hr_early_departure_max_per_day', Number(e.target.value))} />)}
                </div>
                {checkField(ar ? 'خصم الانصراف المبكر' : 'Early-departure deduction', ar ? 'متوقف افتراضيًا — عند التفعيل يُخصم الخروج قبل نهاية الوردية بعد فترة السماح.' : 'Off by default.', 'hr_early_departure_enabled')}
                <button type="button" className="btn-secondary !py-1 !px-2 !text-[11px]" onClick={() => { set('hr_min_worked_hours_present', 0); set('hr_device_open_session_max_hours', 18); set('hr_auto_checkout_mode', 'shift_end'); set('hr_early_departure_enabled', false); set('hr_early_departure_grace_minutes', 15); set('hr_early_departure_per_minute', 0.5); set('hr_early_departure_max_per_day', 200); }}>{ar ? 'إعادة مجموعة الحضور للافتراضي' : 'Reset attendance group'}</button>
                <h5 className="font-bold text-xs pt-1">{ar ? 'الإجازات والراحة' : 'Leave & rest'}</h5>
                <div className="grid grid-cols-2 gap-3">
                  {field(ar ? 'يوم الراحة الافتراضي للموظف الجديد' : 'Default rest weekday', (<select className={inputCls} value={Number(form.hr_default_rest_weekday ?? 5)} onChange={(e) => set('hr_default_rest_weekday', Number(e.target.value))}>{['الأحد','الاثنين','الثلاثاء','الأربعاء','الخميس','الجمعة','السبت'].map((d, i) => <option key={i} value={i}>{d}</option>)}</select>))}
                  {field(ar ? 'أقل راحة بين ورديتين — تنبيه (ساعة)' : 'Min rest between shifts — flag (hours)', <input type="number" min={0} max={24} step="0.5" className={inputCls} value={Number(form.hr_min_rest_hours ?? 8)} onChange={(e) => set('hr_min_rest_hours', Number(e.target.value))} />)}
                  {field(ar ? 'تنبيه أيام عمل متصلة بلا راحة' : 'Flag consecutive worked days', <input type="number" min={1} max={31} className={inputCls} value={Number(form.hr_no_rest_streak_days ?? 7)} onChange={(e) => set('hr_no_rest_streak_days', Number(e.target.value))} />)}
                  {field(ar ? 'تنبيه غياب متكرر من (يوم)' : 'Repeated-absence flag from (days)', <input type="number" min={1} max={31} className={inputCls} value={Number(form.hr_risk_absent_threshold ?? 3)} onChange={(e) => set('hr_risk_absent_threshold', Number(e.target.value))} />)}
                  {field(ar ? 'تنبيه تأخير متكرر من (مرة)' : 'Repeated-late flag from (times)', <input type="number" min={1} max={31} className={inputCls} value={Number(form.hr_risk_late_threshold ?? 3)} onChange={(e) => set('hr_risk_late_threshold', Number(e.target.value))} />)}
                  {field(ar ? 'شدة التنبيه عالية من (مرة/يوم)' : 'High severity from', <input type="number" min={1} max={31} className={inputCls} value={Number(form.hr_risk_high_threshold ?? 5)} onChange={(e) => set('hr_risk_high_threshold', Number(e.target.value))} />)}
                </div>
                <button type="button" className="btn-secondary !py-1 !px-2 !text-[11px]" onClick={() => { set('hr_default_rest_weekday', 5); set('hr_min_rest_hours', 8); set('hr_no_rest_streak_days', 7); set('hr_risk_absent_threshold', 3); set('hr_risk_late_threshold', 3); set('hr_risk_high_threshold', 5); }}>{ar ? 'إعادة مجموعة الإجازات للافتراضي' : 'Reset leave group'}</button>
                <h5 className="font-bold text-xs pt-1">{ar ? 'الأوفرتايم والوردية الإضافية وخصومات المرتب' : 'Overtime, extra shift & salary deductions'}</h5>
                <div className="grid grid-cols-2 gap-3">
                  {field(ar ? 'ساعات الوردية القياسية (مقسوم أجر الساعة)' : 'Standard shift hours (hourly divisor)', <input type="number" min={1} max={24} step="0.5" className={inputCls} value={Number(form.hr_standard_shift_hours ?? 8)} onChange={(e) => set('hr_standard_shift_hours', Number(e.target.value))} />)}
                  {field(ar ? 'الأوفرتايم يبدأ بعد (دقيقة من نهاية الوردية)' : 'Overtime starts after (minutes)', <input type="number" min={0} max={1440} className={inputCls} value={Number(form.hr_overtime_threshold_minutes ?? 0)} onChange={(e) => set('hr_overtime_threshold_minutes', Number(e.target.value))} />)}
                  {field(ar ? 'تقريب الأوفرتايم لأسفل (دقيقة، 0 = بالدقيقة)' : 'Overtime rounding down (min, 0 = exact)', <input type="number" min={0} max={240} className={inputCls} value={Number(form.hr_overtime_rounding_minutes ?? 0)} onChange={(e) => set('hr_overtime_rounding_minutes', Number(e.target.value))} />)}
                  {field(ar ? 'اكتشاف التغطية: أقل كتلة شغل (ساعة)' : 'Coverage detection: min block (hours)', <input type="number" min={0} max={24} step="0.5" className={inputCls} value={Number(form.hr_extra_shift_detect_min_hours ?? 2)} onChange={(e) => set('hr_extra_shift_detect_min_hours', Number(e.target.value))} />)}
                  {field(ar ? 'اكتشاف التغطية: قبل بداية الوردية (دقيقة)' : 'Coverage window before start (min)', <input type="number" min={0} max={720} className={inputCls} value={Number(form.hr_extra_shift_window_before_minutes ?? 45)} onChange={(e) => set('hr_extra_shift_window_before_minutes', Number(e.target.value))} />)}
                  {field(ar ? 'اكتشاف التغطية: بعد بداية الوردية (دقيقة)' : 'Coverage window after start (min)', <input type="number" min={0} max={720} className={inputCls} value={Number(form.hr_extra_shift_window_after_minutes ?? 120)} onChange={(e) => set('hr_extra_shift_window_after_minutes', Number(e.target.value))} />)}
                  {field(ar ? 'تقريب صافي المرتب' : 'Net salary rounding', (<select className={inputCls} value={String(form.hr_salary_rounding || 'cent')} onChange={(e) => set('hr_salary_rounding', e.target.value)}><option value="cent">{ar ? 'لأقرب قرش' : 'Nearest cent'}</option><option value="pound">{ar ? 'لأقرب جنيه' : 'Nearest pound'}</option><option value="five">{ar ? 'لأقرب 5 جنيهات' : 'Nearest 5'}</option></select>))}
                </div>
                <button type="button" className="btn-secondary !py-1 !px-2 !text-[11px]" onClick={() => { set('hr_standard_shift_hours', 8); set('hr_overtime_threshold_minutes', 0); set('hr_overtime_rounding_minutes', 0); set('hr_extra_shift_detect_min_hours', 2); set('hr_extra_shift_window_before_minutes', 45); set('hr_extra_shift_window_after_minutes', 120); set('hr_salary_rounding', 'cent'); }}>{ar ? 'إعادة مجموعة الأوفرتايم والخصومات للافتراضي' : 'Reset overtime group'}</button>
                {checkField(ar ? 'الموظف يرى مرتبه الخاص' : 'Employee sees own salary', ar ? 'ظاهر افتراضياً — يرى الموظف مرتبه ومسيره فقط، لا مرتبات زملائه. إيقافه يعرض «المرتب مخفي بقرار الإدارة» في لوحته.' : 'Visible by default — the employee sees only his own salary and payslip, never colleagues’. Off shows “Salary hidden by management decision” on his board.', 'hr_employee_sees_own_salary')}
                </div>
                {checkField(ar ? 'تفعيل الإضافي (أوفر تايم)' : 'Enable overtime', ar ? 'متوقف افتراضياً — يُدفع فقط عند التفعيل، ولساعات الخروج المسجلة فقط (لا خروج تلقائي).' : 'Off by default — paid only when enabled, and only for recorded check-outs (never auto-closed).', 'hr_overtime_enabled')}
                {checkField(ar ? 'السماح بسلف مفتوحة متعددة للموظف' : 'Allow multiple open advances per employee', ar ? 'متوقف افتراضياً — سلفة واحدة مفتوحة لكل موظف.' : 'Off by default — one open advance per employee.', 'hr_advance_allow_multiple')}
                                {checkField(ar ? 'تفعيل خصم التأخير' : 'Enable late deduction', ar ? 'قرار المدير: إيقافه يجعل خصم التأخير صفرًا في المسيرات الجديدة، ودقائق التأخير تبقى مسجلة. ويمكن للمدير إعفاء موظف معين في مسير معين قبل الاعتماد بسبب مسجل.' : 'Manager choice: off means zero late deduction in new runs; recorded late minutes stay. A manager can also waive one employee in one draft run with a reason.', 'hr_late_deduction_enabled')}
                {checkField(ar ? 'حد السلفة بأيام الحضور المستحقة' : 'Earned-days advance cap', ar ? 'الحد التراكمي هذا الشهر = الراتب ÷ المقسوم × أيام الحضور الفعلية. التجاوز بصلاحية وسبب مسجل فقط، والسلفة تُخصم كاملة آخر الشهر.' : 'Cumulative cap = salary ÷ divisor × actual attended days. Exceeding needs permission and a recorded reason; deducted in full at month-end.', 'hr_advance_earned_cap_enabled')}
{checkField(ar ? 'السماح بسلف مفتوحة متعددة للموظف' : 'Allow multiple open advances per employee', ar ? 'متوقف افتراضياً — سلفة واحدة مفتوحة لكل موظف.' : 'Off by default — one open advance per employee.', 'hr_advance_allow_multiple')}
              </>)}
            </div>
            <div className="flex justify-end gap-2 mt-5">
              <button onClick={() => setModal(null)} className="btn-secondary">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button onClick={saveModal} disabled={saving} className="btn-primary">{saving ? '...' : ar ? 'حفظ الإعدادات' : 'Save settings'}</button>
            </div>
          </div>
        </div>
      )}

      {/* ===== Approval rule popup ===== */}
      {modal === 'rule' && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={() => setModal(null)}>
          <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-md p-5" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-3"><h3 className="font-extrabold">{ar ? 'تعديل قاعدة اعتماد' : 'Edit approval rule'}</h3><button onClick={() => setModal(null)} className="p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"><X className="w-4 h-4" /></button></div>
            <div className="space-y-3">
              {field(ar ? 'الحد الأدنى للمبلغ' : 'Minimum amount', <input type="number" min={0} className={inputCls} value={Number(form.min_amount ?? 0)} onChange={(e) => set('min_amount', Number(e.target.value))} />)}
              {field(ar ? 'عدد المستويات' : 'Required levels', <select className={inputCls} value={Number(form.required_levels ?? 1)} onChange={(e) => set('required_levels', Number(e.target.value))}><option value={1}>1</option><option value={2}>2</option></select>)}
              {field(ar ? 'دور المعتمد' : 'Approver role', <input className={inputCls} value={String(form.approver_role_code ?? '')} onChange={(e) => set('approver_role_code', e.target.value)} />)}
              {checkField(ar ? 'القاعدة مفعلة' : 'Rule active', '', 'is_active')}
            </div>
            <div className="flex justify-end gap-2 mt-5">
              <button onClick={() => setModal(null)} className="btn-secondary">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button onClick={() => saveRule(Number(form.ruleId), { min_amount: Number(form.min_amount ?? 0), required_levels: Number(form.required_levels ?? 1), approver_role_code: String(form.approver_role_code ?? ''), is_active: form.is_active ? 1 : 0 })} disabled={saving} className="btn-primary">{ar ? 'حفظ القاعدة' : 'Save rule'}</button>
            </div>
          </div>
        </div>
      )}

      {/* ===== Partner popup (migration 043) ===== */}
      {modal === 'partner' && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={() => setModal(null)}>
          <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-md p-5" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-3"><h3 className="font-extrabold">{Number(form.partnerId) > 0 ? (ar ? 'تعديل شريك' : 'Edit partner') : (ar ? 'إضافة شريك' : 'Add partner')}</h3><button onClick={() => setModal(null)} className="p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"><X className="w-4 h-4" /></button></div>
            <div className="space-y-3">
              {field(ar ? 'اسم الشريك (عربي)' : 'Partner name (Arabic)', <input className={inputCls} value={String(form.name_ar ?? '')} onChange={(e) => set('name_ar', e.target.value)} />)}
              {field(ar ? 'اسم الشريك (إنجليزي)' : 'Partner name (English)', <input className={inputCls} value={String(form.name_en ?? '')} onChange={(e) => set('name_en', e.target.value)} />)}
              {field(ar ? 'نسبة الأرباح %' : 'Profit share %', <input type="number" min={0} max={100} step={0.01} className={inputCls} value={Number(form.share_percent ?? 0)} onChange={(e) => set('share_percent', Number(e.target.value))} />)}
              {checkField(ar ? 'شريك نشط' : 'Active partner', ar ? 'الشريك المتوقف لا يدخل في مجموع النسب ولا في التوزيعات الجديدة.' : 'An inactive partner is excluded from the share sum and from new distributions.', 'is_active')}
            </div>
            <div className="flex justify-end gap-2 mt-5">
              <button onClick={() => setModal(null)} className="btn-secondary">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button
                onClick={async () => {
                  setSaving(true);
                  try {
                    const body = { name_ar: String(form.name_ar || '').trim(), name_en: String(form.name_en || '').trim() || null, share_percent: Number(form.share_percent ?? 0), is_active: form.is_active ? 1 : 0 };
                    if (Number(form.partnerId) > 0) await apiFetch(`/api/profit-distributions/partners/${Number(form.partnerId)}`, { method: 'PUT', body: JSON.stringify(body) });
                    else await apiFetch('/api/profit-distributions/partners', { method: 'POST', body: JSON.stringify(body) });
                    setModal(null);
                    loadPartners();
                  } catch (e) { setError(errMessage(e)); } finally { setSaving(false); }
                }}
                disabled={saving || !String(form.name_ar || '').trim()}
                className="btn-primary"
              >{ar ? 'حفظ الشريك' : 'Save partner'}</button>
            </div>
          </div>
        </div>
      )}

      {/* ===== Onboarding wizard popup ===== */}
      {wizard && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-lg max-h-[85dvh] overflow-y-auto p-5">
            <div className="flex items-center justify-between mb-1"><h3 className="font-extrabold">{ar ? 'معالج إعداد فندق جديد' : 'New hotel setup wizard'}</h3><button onClick={() => setWizard(false)} className="p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"><X className="w-4 h-4" /></button></div>
            <p className="text-[11px] text-slate-500 mb-4">{ar ? `الخطوة ${wizardStep + 1} من 4 — كل خطوة اختيارية، ويمكنك تعديلها لاحقًا من الإعدادات.` : `Step ${wizardStep + 1} of 4 — every step is optional and editable later in Settings.`}</p>
            <div className="space-y-3">
              {wizardStep === 0 && (<>
                {field(ar ? 'اسم الفندق (عربي)' : 'Hotel name (AR)', <input className={inputCls} value={String(wizardForm.name_ar ?? '')} onChange={(e) => set('name_ar', e.target.value)} />)}
                {field(ar ? 'اسم الفندق (إنجليزي)' : 'Hotel name (EN)', <input className={inputCls} value={String(wizardForm.name_en ?? '')} onChange={(e) => set('name_en', e.target.value)} />)}
                {field(ar ? 'العملة الأساسية' : 'Base currency', <select className={inputCls} value={String(wizardForm.currency ?? 'EGP')} onChange={(e) => set('currency', e.target.value)}>{CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}</select>)}
                {field(ar ? 'المنطقة الزمنية' : 'Timezone', <select className={inputCls} value={String(wizardForm.timezone ?? 'Africa/Cairo')} onChange={(e) => set('timezone', e.target.value)}>{TIMEZONES.map((z) => <option key={z} value={z}>{z}</option>)}</select>)}
                <div className="grid grid-cols-2 gap-3">
                  {field(ar ? 'موعد الدخول' : 'Check-in', <input type="time" className={inputCls} value={String(wizardForm.check_in_time ?? '14:00')} onChange={(e) => set('check_in_time', e.target.value)} />)}
                  {field(ar ? 'موعد الخروج' : 'Check-out', <input type="time" className={inputCls} value={String(wizardForm.check_out_time ?? '12:00')} onChange={(e) => set('check_out_time', e.target.value)} />)}
                </div>
              </>)}
              {wizardStep === 1 && (<>
                {checkField(ar ? 'الفندق يفرض ضريبة' : 'Hotel charges tax', ar ? 'إذا أوقفتها لن تظهر الضريبة في أي حجز.' : 'When off, tax never appears on any booking.', 'tax_enabled')}
                {field(ar ? 'نسبة الضريبة %' : 'Tax rate %', <input type="number" step="0.01" min={0} max={100} className={inputCls} value={Number(wizardForm.tax_rate ?? 0)} onChange={(e) => set('tax_rate', Number(e.target.value))} />)}
                {checkField(ar ? 'الفندق يفرض رسم خدمة' : 'Hotel charges a service charge', '', 'service_charge_enabled')}
                {field(ar ? 'نسبة رسم الخدمة %' : 'Service charge %', <input type="number" step="0.01" min={0} max={100} className={inputCls} value={Number(wizardForm.service_charge_rate ?? 0)} onChange={(e) => set('service_charge_rate', Number(e.target.value))} />)}
              </>)}
              {wizardStep === 2 && (<>
                {field(ar ? 'نسبة العربون الافتراضية %' : 'Default deposit %', <input type="number" step="0.01" min={0} max={100} className={inputCls} value={Number(wizardForm.deposit_percent ?? 0)} onChange={(e) => set('deposit_percent', Number(e.target.value))} />)}
                {field(ar ? 'نسبة نصف اليوم %' : 'Half-day %', <input type="number" step="0.5" min={0} max={100} className={inputCls} value={Number(wizardForm.half_day_percent ?? 50)} onChange={(e) => set('half_day_percent', Number(e.target.value))} />)}
                <p className="text-[11px] text-slate-500">{ar ? 'بعد الحفظ، أضف غرفك وأسعارها من صفحة الغرف والمباني (تبويب الأجنحة والأنواع)، ثم ابدأ الحجز.' : 'After saving, add your rooms and prices from Rooms & Property, then start booking.'}</p>
              </>)}
              {wizardStep === 3 && (
                <div className="text-sm space-y-2">
                  <p>{ar ? 'راجع إعداداتك قبل الحفظ:' : 'Review your settings before saving:'}</p>
                  {row(ar ? 'الفندق' : 'Hotel', `${wizardForm.name_ar} — ${wizardForm.currency}`)}
                  {row(ar ? 'الضريبة' : 'Tax', wizardForm.tax_enabled ? `${wizardForm.tax_rate}%` : (ar ? 'متوقفة' : 'Off'))}
                  {row(ar ? 'رسم الخدمة' : 'Service', wizardForm.service_charge_enabled ? `${wizardForm.service_charge_rate}%` : (ar ? 'متوقف' : 'Off'))}
                  {row(ar ? 'العربون' : 'Deposit', `${wizardForm.deposit_percent}%`)}
                  {row(ar ? 'نصف اليوم' : 'Half-day', `${wizardForm.half_day_percent}%`)}
                </div>
              )}
            </div>
            <div className="flex justify-between gap-2 mt-5">
              <button onClick={() => (wizardStep === 0 ? setWizard(false) : setWizardStep(wizardStep - 1))} className="btn-secondary">{wizardStep === 0 ? (ar ? 'إلغاء' : 'Cancel') : (ar ? 'رجوع' : 'Back')}</button>
              {wizardStep < 3
                ? <button onClick={() => setWizardStep(wizardStep + 1)} className="btn-primary">{ar ? 'التالي' : 'Next'}</button>
                : <button onClick={finishWizard} disabled={saving} className="btn-primary">{saving ? '...' : ar ? 'حفظ وإنهاء الإعداد' : 'Save & finish setup'}</button>}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
