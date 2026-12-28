/**
 * Guest services portal (بوابة خدمات النزيل) — shared contract types
 * and labels for the public guest page (/guest?token=…) and the staff
 * board (guest_requests). The per-stay QR token is the credential; no
 * guest login. Arabic first, English toggle, big cards, no dropdowns.
 */

import {
  ConciergeBell, Sparkles, CalendarDays, MoonStar, Layers, Droplets, Bath,
  PlugZap, BedDouble, Wrench, Clock3, CarTaxiFront, AlarmClock, Luggage,
  CalendarPlus, UtensilsCrossed, MessageSquareText, Siren, Shirt, Car,
  Coffee, Gift, Heart, Star, type LucideIcon
} from 'lucide-react';


export type GuestRequestType =
  | 'CLEANING_NOW' | 'CLEANING_SCHEDULED' | 'DND_ON' | 'DND_OFF'
  | 'TOWELS' | 'WATER' | 'TOILETRIES' | 'CHARGER' | 'PILLOW_BLANKET'
  | 'MAINTENANCE' | 'LATE_CHECKOUT' | 'TAXI' | 'WAKEUP' | 'LUGGAGE'
  | 'EXTEND_STAY' | 'BUFFET_ORDER' | 'MANAGER_MESSAGE' | 'SOS';

export type GuestRequestStatus =
  | 'NEW' | 'PENDING' | 'RECEIVED' | 'IN_PROGRESS' | 'DONE' | 'REJECTED' | 'CANCELLED' | 'CANCELED';

export interface PortalGuide {
  wifiName: string;
  wifiPassword: string;
  buffetTimes: string;
  frontDeskPhone: string;
  infoAr: string;
  infoEn: string;
}

export interface PortalMenuItem {
  id: number;
  nameAr: string;
  nameEn: string;
  price: number;
  category: string;
  /** Live from the real buffet menu stock: false = sold out («نفد»). */
  available?: boolean;
  /** How many can still be ordered; null = unlimited (non-stock). */
  availableQty?: number | null;
}

export interface PortalMyRequest {
  id: number;
  type: string;
  department: string;
  status: string;
  titleAr: string;
  titleEn: string;
  details: string | null;
  scheduledAt: string | null;
  amount: number | null;
  quantity?: number;
  unitPrice?: number;
  createdAt: string;
  staffNote: string | null;
}

export interface PortalService {
  id: number;
  code: string;
  kind: 'STANDARD' | 'SOS' | 'DND' | 'MANAGER_MESSAGE' | 'BUFFET_MENU';
  nameAr: string;
  nameEn: string;
  descriptionAr: string;
  descriptionEn: string;
  icon: string;
  color: string;
  department: string;
  isPaid: boolean;
  price: number;
  needsTime: boolean;
  needsLocation: boolean;
  needsNote: boolean;
  maxQuantity: number | null;
  isActive: boolean;
  sortOrder: number;
  archivedAt: string | null;
  requestCount?: number;
}

export interface PortalData {
  ok: boolean;
  hotelNameAr: string;
  hotelNameEn: string;
  guestFirstName: string;
  roomNumber: string;
  checkOutDate: string;
  dndActive: boolean;
  baseCurrency?: string;
  services: PortalService[];
  guide: PortalGuide;
  menu: PortalMenuItem[];
  requests: PortalMyRequest[];
}

export interface StaffGuestRequest {
  id: number;
  type: string;
  department: string;
  status: string;
  titleAr: string;
  details: string | null;
  scheduledAt: string | null;
  amount: number | null;
  roomNumber: string;
  guestName: string;
  createdAt: string;
  ageMinutes: number;
  overdue: boolean;
}

export interface PortalStay {
  stayId: number;
  roomNumber: string;
  guestName: string;
  checkOutDate: string;
  hasToken: boolean;
}

export interface IssuedPortalLink {
  ok: boolean;
  link: string;
  qrDataUrl: string;
  whatsappUrl: string | null;
  roomNumber: string;
  guestName: string;
}

/** Open = still actionable by staff / cancellable by the guest. */
export function isOpenStatus(status: string): boolean {
  return !['DONE', 'REJECTED', 'CANCELLED', 'CANCELED'].includes(status);
}

export function statusLabel(status: string, ar: boolean): string {
  switch (status) {
    case 'NEW':
    case 'PENDING':
    case 'RECEIVED':
      return ar ? 'استلمنا' : 'Received';
    case 'IN_PROGRESS':
      return ar ? 'جاري التنفيذ' : 'In progress';
    case 'DONE':
      return ar ? 'تم' : 'Done';
    case 'REJECTED':
      return ar ? 'مرفوض' : 'Declined';
    case 'CANCELLED':
    case 'CANCELED':
      return ar ? 'ملغي' : 'Cancelled';
    default:
      return status;
  }
}

export function statusTone(status: string): string {
  switch (status) {
    case 'DONE':
      return 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300';
    case 'IN_PROGRESS':
      return 'bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300';
    case 'REJECTED':
      return 'bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-300';
    case 'CANCELLED':
    case 'CANCELED':
      return 'bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-400';
    default:
      return 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300';
  }
}

/**
 * Department keys come from the server; label the known spellings and
 * fall back to the raw key so a new department never breaks the board.
 */
export function departmentLabel(department: string, ar: boolean): string {
  const key = (department || '').toUpperCase();
  const known: Record<string, [string, string]> = {
    HOUSEKEEPING: ['النظافة', 'Housekeeping'],
    CLEANING: ['النظافة', 'Housekeeping'],
    FRONT_DESK: ['الاستقبال', 'Front desk'],
    FRONTDESK: ['الاستقبال', 'Front desk'],
    RECEPTION: ['الاستقبال', 'Reception'],
    MAINTENANCE: ['الصيانة', 'Maintenance'],
    FNB: ['البوفيه', 'Buffet'],
    FB: ['البوفيه', 'Buffet'],
    BUFFET: ['البوفيه', 'Buffet'],
    RESTAURANT: ['البوفيه', 'Buffet'],
    MANAGEMENT: ['الإدارة', 'Management'],
    MANAGER: ['الإدارة', 'Management'],
    SECURITY: ['الأمن', 'Security']
  };
  const hit = known[key];
  return hit ? (ar ? hit[0] : hit[1]) : department;
}

/**
 * Catalog presentation maps — keys are the server's closed lists
 * (PORTAL_ICONS / PORTAL_COLORS / departments in guestPortalService).
 * Unknown keys fall back to the concierge bell / amber so a future
 * server value never breaks the guest page or the staff catalog.
 */
export interface PortalIconOption { key: string; labelAr: string; labelEn: string; Icon: LucideIcon }

export const PORTAL_ICON_OPTIONS: PortalIconOption[] = [
  { key: 'concierge', labelAr: 'خدمة', labelEn: 'Service', Icon: ConciergeBell },
  { key: 'sparkles', labelAr: 'تنظيف', labelEn: 'Cleaning', Icon: Sparkles },
  { key: 'calendar', labelAr: 'موعد', labelEn: 'Schedule', Icon: CalendarDays },
  { key: 'moon', labelAr: 'عدم إزعاج', labelEn: 'Do not disturb', Icon: MoonStar },
  { key: 'layers', labelAr: 'فوط', labelEn: 'Towels', Icon: Layers },
  { key: 'droplets', labelAr: 'مياه', labelEn: 'Water', Icon: Droplets },
  { key: 'bath', labelAr: 'حمام', labelEn: 'Bathroom', Icon: Bath },
  { key: 'plug', labelAr: 'شاحن', labelEn: 'Charger', Icon: PlugZap },
  { key: 'bed', labelAr: 'سرير', labelEn: 'Bed', Icon: BedDouble },
  { key: 'wrench', labelAr: 'صيانة', labelEn: 'Maintenance', Icon: Wrench },
  { key: 'clock', labelAr: 'وقت', labelEn: 'Time', Icon: Clock3 },
  { key: 'taxi', labelAr: 'تاكسي', labelEn: 'Taxi', Icon: CarTaxiFront },
  { key: 'alarm', labelAr: 'إيقاظ', labelEn: 'Wake-up', Icon: AlarmClock },
  { key: 'luggage', labelAr: 'شنط', labelEn: 'Luggage', Icon: Luggage },
  { key: 'extend', labelAr: 'تمديد', labelEn: 'Extend', Icon: CalendarPlus },
  { key: 'utensils', labelAr: 'بوفيه', labelEn: 'Buffet', Icon: UtensilsCrossed },
  { key: 'message', labelAr: 'رسالة', labelEn: 'Message', Icon: MessageSquareText },
  { key: 'siren', labelAr: 'طوارئ', labelEn: 'Emergency', Icon: Siren },
  { key: 'shirt', labelAr: 'ملابس', labelEn: 'Laundry', Icon: Shirt },
  { key: 'car', labelAr: 'سيارة', labelEn: 'Car', Icon: Car },
  { key: 'coffee', labelAr: 'قهوة', labelEn: 'Coffee', Icon: Coffee },
  { key: 'gift', labelAr: 'هدية', labelEn: 'Gift', Icon: Gift },
  { key: 'heart', labelAr: 'عناية', labelEn: 'Care', Icon: Heart },
  { key: 'star', labelAr: 'مميزة', labelEn: 'Special', Icon: Star }
];

export function portalServiceIcon(key: string): LucideIcon {
  return PORTAL_ICON_OPTIONS.find((o) => o.key === key)?.Icon || ConciergeBell;
}

export interface PortalColorOption {
  key: string; labelAr: string; labelEn: string;
  text: string; softBg: string; border: string; swatch: string;
}

export const PORTAL_COLOR_OPTIONS: PortalColorOption[] = [
  { key: 'amber', labelAr: 'ذهبي', labelEn: 'Amber', text: 'text-amber-600', softBg: 'bg-amber-100 dark:bg-amber-950', border: 'border-amber-400', swatch: 'bg-amber-500' },
  { key: 'violet', labelAr: 'بنفسجي', labelEn: 'Violet', text: 'text-violet-600', softBg: 'bg-violet-100 dark:bg-violet-950', border: 'border-violet-400', swatch: 'bg-violet-500' },
  { key: 'sky', labelAr: 'سماوي', labelEn: 'Sky', text: 'text-sky-600', softBg: 'bg-sky-100 dark:bg-sky-950', border: 'border-sky-400', swatch: 'bg-sky-500' },
  { key: 'teal', labelAr: 'فيروزي', labelEn: 'Teal', text: 'text-teal-600', softBg: 'bg-teal-100 dark:bg-teal-950', border: 'border-teal-400', swatch: 'bg-teal-500' },
  { key: 'indigo', labelAr: 'نيلي', labelEn: 'Indigo', text: 'text-indigo-600', softBg: 'bg-indigo-100 dark:bg-indigo-950', border: 'border-indigo-400', swatch: 'bg-indigo-500' },
  { key: 'rose', labelAr: 'وردي', labelEn: 'Rose', text: 'text-rose-600', softBg: 'bg-rose-100 dark:bg-rose-950', border: 'border-rose-400', swatch: 'bg-rose-500' },
  { key: 'emerald', labelAr: 'أخضر', labelEn: 'Emerald', text: 'text-emerald-600', softBg: 'bg-emerald-100 dark:bg-emerald-950', border: 'border-emerald-400', swatch: 'bg-emerald-500' },
  { key: 'orange', labelAr: 'برتقالي', labelEn: 'Orange', text: 'text-orange-600', softBg: 'bg-orange-100 dark:bg-orange-950', border: 'border-orange-400', swatch: 'bg-orange-500' },
  { key: 'slate', labelAr: 'رمادي', labelEn: 'Slate', text: 'text-slate-600 dark:text-slate-300', softBg: 'bg-slate-200 dark:bg-slate-800', border: 'border-slate-400', swatch: 'bg-slate-500' }
];

export function portalServiceColor(key: string): PortalColorOption {
  return PORTAL_COLOR_OPTIONS.find((o) => o.key === key) || PORTAL_COLOR_OPTIONS[0];
}

export const PORTAL_DEPARTMENT_OPTIONS: Array<{ key: string; labelAr: string; labelEn: string }> = [
  { key: 'FRONT_DESK', labelAr: 'الاستقبال', labelEn: 'Front desk' },
  { key: 'HOUSEKEEPING', labelAr: 'الإشراف الداخلي', labelEn: 'Housekeeping' },
  { key: 'MAINTENANCE', labelAr: 'الصيانة', labelEn: 'Maintenance' },
  { key: 'BUFFET', labelAr: 'البوفيه', labelEn: 'Buffet' },
  { key: 'MANAGEMENT', labelAr: 'الإدارة', labelEn: 'Management' }
];

/** Base currency is a setting, never assumed — label what the server sent. */
export function currencyLabel(code: string | undefined, ar: boolean): string {
  const c = (code || '').trim().toUpperCase();
  if (!c) return '';
  if (c === 'EGP') return ar ? 'ج.م' : 'EGP';
  if (c === 'USD') return ar ? 'دولار' : 'USD';
  if (c === 'EUR') return ar ? 'يورو' : 'EUR';
  if (c === 'SAR') return ar ? 'ريال' : 'SAR';
  return c;
}

export function formatPortalMoney(amount: number, currency: string | undefined, ar: boolean): string {
  const n = Number(amount || 0).toLocaleString(ar ? 'ar-EG' : 'en-US', { maximumFractionDigits: 2 });
  const label = currencyLabel(currency, ar);
  return label ? `${n} ${label}` : n;
}

export const GUEST_PORTAL_HELP_AR =
  'بوابة خدمات النزيل: كل طلب يبعته النزيل من رابط QR الخاص بإقامته بيظهر هنا لحظيًا. استلم الطلب، ابدأ تنفيذه، وبعدين علّم «تم» — والنزيل بيشوف الحالة على موبايله. من قسم «الإقامات الحالية» ولّد QR لكل نزيل وابعه واتساب أو اطبعه وحطه في الغرفة. طلب SOS الأحمر يعني النزيل محتاج مساعدة عاجلة.';
export const GUEST_PORTAL_HELP_EN =
  'Guest services portal: every request a guest sends from their per-stay QR link appears here live. Receive it, start it, then mark it done — the guest sees the status on their phone. Generate a QR per current stay and send it by WhatsApp or print it for the room. A red SOS means the guest needs urgent help.';
