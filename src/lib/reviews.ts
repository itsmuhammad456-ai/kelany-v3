/**
 * Guest reviews (تقييمات النزلاء, migration 076) — shared frontend
 * types + labels. The comment is plain text end to end: it is only
 * ever rendered as a React text node, never as HTML.
 */

export type ReviewCategoryKey = 'cleanliness' | 'staff' | 'comfort' | 'food' | 'value';

export const REVIEW_CATEGORY_LABELS: Array<{ key: ReviewCategoryKey; ar: string; en: string }> = [
  { key: 'cleanliness', ar: 'النظافة', en: 'Cleanliness' },
  { key: 'staff', ar: 'تعامل الموظفين', en: 'Staff' },
  { key: 'comfort', ar: 'الراحة والغرفة', en: 'Comfort & room' },
  { key: 'food', ar: 'الأكل والبوفيه', en: 'Food & buffet' },
  { key: 'value', ar: 'القيمة مقابل السعر', en: 'Value for money' }
];

export interface GuestReviewRow {
  id: number;
  stayId: number;
  bookingId: number;
  bookingNumber: string;
  roomNumber: string;
  guestName: string;
  overallRating: number;
  categories: Record<ReviewCategoryKey, number | null>;
  comment: string;
  submittedAt: string;
}

export interface ReviewsSummary {
  totalReviews: number;
  average: number | null;
  categoryAverages: Record<ReviewCategoryKey, number | null>;
  distribution: Record<string, number>;
  lowThreshold: number;
  lowCount: number;
  invites: { pending: number; submitted: number; revoked: number };
}

export interface PendingReviewInvite {
  inviteId: number;
  stayId: number;
  bookingId: number;
  bookingNumber: string;
  roomNumber: string;
  guestName: string;
  guestPhone: string;
  checkOutDate: string;
  expiresAt: string;
  expired: boolean;
}

export interface IssuedReviewShare {
  invite: {
    stayId: number;
    bookingNumber: string;
    roomNumber: string;
    guestName: string;
    expiresAt: string;
  };
  url: string;
  qrDataUrl: string;
  whatsappText: string;
  whatsappUrl: string | null;
}

export interface ReviewSettings {
  enabled: boolean;
  inviteDays: number;
  lowThreshold: number;
  whatsappTemplate: string;
}

/** «!» explanation shown beside the page title (hover + tap). */
export const REVIEWS_HELP_AR =
  'بعد مغادرة النزيل بيتنشأ رابط تقييم خاص بإقامته تلقائيًا. من تبويب «روابط معلّقة» ابعت الرابط واتساب أو اعرض الـQR للنزيل يمسحه — الرابط صالح لمدة محددة من الإعدادات وبيشتغل مرة واحدة بس. النزيل بيقيّم بالنجوم من غير تسجيل دخول، ولو التقييم منخفض بيوصلك تنبيه فورًا عشان تلحق تكلمه. الاستقبال يقدر يبعت الروابط بس، وقراءة التقييمات للمدير.';
export const REVIEWS_HELP_EN =
  'A private review link is created automatically at checkout. From “Pending links” send it by WhatsApp or show the QR — it expires after the days set in Settings and works once only. The guest rates with stars, no login; a low rating alerts the manager immediately. Reception can send links; reading reviews is manager-only.';
