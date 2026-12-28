/**
 * Guest services portal (بوابة خدمات النزيل) — shared contract types
 * and labels for the public guest page (/guest?token=…) and the staff
 * board (guest_requests). The per-stay QR token is the credential; no
 * guest login. Arabic first, English toggle, big cards, no dropdowns.
 */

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
  createdAt: string;
  staffNote: string | null;
}

export interface PortalData {
  ok: boolean;
  hotelNameAr: string;
  hotelNameEn: string;
  guestFirstName: string;
  roomNumber: string;
  checkOutDate: string;
  dndActive: boolean;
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

export const GUEST_PORTAL_HELP_AR =
  'بوابة خدمات النزيل: كل طلب يبعته النزيل من رابط QR الخاص بإقامته بيظهر هنا لحظيًا. استلم الطلب، ابدأ تنفيذه، وبعدين علّم «تم» — والنزيل بيشوف الحالة على موبايله. من قسم «الإقامات الحالية» ولّد QR لكل نزيل وابعه واتساب أو اطبعه وحطه في الغرفة. طلب SOS الأحمر يعني النزيل محتاج مساعدة عاجلة.';
export const GUEST_PORTAL_HELP_EN =
  'Guest services portal: every request a guest sends from their per-stay QR link appears here live. Receive it, start it, then mark it done — the guest sees the status on their phone. Generate a QR per current stay and send it by WhatsApp or print it for the room. A red SOS means the guest needs urgent help.';
