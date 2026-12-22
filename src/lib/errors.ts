/**
 * Arabic safety net for every error shown to reception.
 *
 * Server domain messages are mostly Arabic already; a few reception-
 * facing ones were English (login, OCR HEIC/busy, rooms-free, guest
 * name, container, menu, discount, void reason). Those are translated
 * at the source AND mapped here, so an older/cached backend or a raw
 * network failure ("fetch failed", "HTTP 500", an HTML error page)
 * can never leak English to an Arabic screen. Unknown English becomes
 * one clear Arabic line instead of the raw text.
 */
export const GENERIC_ERROR_AR = 'حصل خطأ أثناء تنفيذ الطلب — حاول تاني، ولو فضل كده راجع الإدارة.';

const CODE_AR: Record<string, string> = {
  INVALID_LOGIN: 'اسم المستخدم أو كلمة المرور غير صحيحة — راجعهم وحاول تاني.',
  MISSING_CREDENTIALS: 'اكتب اسم المستخدم وكلمة المرور أولاً.',
  LOGIN_RATE_LIMITED: 'محاولات دخول كتيرة غلط — استنى دقيقة وحاول تاني.',
  OCR_BUSY: 'محرك قراءة البطاقة مشغول بمسح تاني — استنى لحظة وحاول تاني.',
  OCR_ENGINE_FAILED: 'تعذّرت قراءة البطاقة — صوّرها أوضح وحاول تاني، أو اكتب البيانات يدويًا.',
  OCR_ENGINE_UNAVAILABLE: 'قراءة البطاقة غير متاحة حاليًا — اكتب البيانات يدويًا أو حاول بعد شوية.',
  IMAGE_REQUIRED: 'ارفع صورة البطاقة أو جواز السفر أولاً.',
  UNAUTHENTICATED: 'انتهت الجلسة — سجّل الدخول من جديد.',
  SESSION_EXPIRED: 'انتهت الجلسة — سجّل الدخول من جديد.',
  FORBIDDEN: 'ليس لديك صلاحية لتنفيذ هذا الإجراء — راجع المدير.',
  NOT_FOUND: 'العنصر المطلوب غير موجود — حدّث الصفحة وحاول تاني.',
  REASON_REQUIRED: 'اكتب سبب الإلغاء أولاً — السبب إجباري.',
  CONTAINER_NOT_FOUND: 'الحاوية المختارة غير موجودة — اختر حاوية تانية.',
  CASH_BOX_NOT_FOUND: 'الحاوية المختارة غير موجودة — اختر حاوية تانية.',
  INVALID_FILE_TYPE: 'نوع الملف غير مقبول — ارفع صورة JPG أو PNG أو WebP.',
  FILE_TOO_LARGE: 'حجم الملف كبير جدًا — قلّل حجم الصورة وحاول تاني.',
  OFFLINE_BLOCKED: 'لا يمكن تنفيذ أو تأكيد أي عملية مالية أو حجز أثناء انقطاع الإنترنت. يرجى إعادة الاتصال بالخادم.'
};

/** Pattern translations for known English server messages (with numbers kept). */
export function translateServerMessage(raw: string): string | null {
  const s = String(raw || '').trim();
  if (!s) return null;
  let m: RegExpMatchArray | null;
  if (/invalid username or password/i.test(s)) return CODE_AR.INVALID_LOGIN;
  if (/username and password are required/i.test(s)) return CODE_AR.MISSING_CREDENTIALS;
  if (/too many (login|failed login)|login.*rate/i.test(s)) return CODE_AR.LOGIN_RATE_LIMITED;
  if (/HEIC/i.test(s) || /only jpeg, png or webp/i.test(s)) {
    return 'صيغة الصورة غير مدعومة (HEIC بتاعة آيفون) — صوّر بصيغة JPEG أو PNG وحاول تاني.';
  }
  if (/ocr engine is busy|engine is busy with another scan/i.test(s)) return CODE_AR.OCR_BUSY;
  if (/ocr engine failed|frame check failed|focus re-read failed/i.test(s)) return CODE_AR.OCR_ENGINE_FAILED;
  if ((m = s.match(/only (\d+) rooms? of this type are free/i))) {
    return `المتاح من هذا النوع ${m[1]} غرفة فقط في التواريخ دي — قلّل عدد الغرف أو غيّر التواريخ.`;
  }
  if ((m = s.match(/room (\S+) is already booked/i))) return `غرفة ${m[1]} محجوزة بالفعل في التواريخ دي — اختر غرفة أو تواريخ تانية.`;
  if ((m = s.match(/room (\S+) is currently (?:in )?(\S+)/i))) return `غرفة ${m[1]} غير متاحة حاليًا — اختر غرفة تانية.`;
  if (/room not found/i.test(s)) return 'الغرفة غير موجودة أو غير مفعّلة — حدّث القائمة واختر غرفة تانية.';
  if (/guest (name )?(is )?required|full ?name.*required|name is required/i.test(s)) return 'اسم النزيل مطلوب — اكتب اسم النزيل أولاً.';
  if (/guest not found|leader guest not found/i.test(s)) return 'النزيل غير موجود — ابحث عنه أو أنشئ ملف نزيل جديد.';
  if (/booking not found/i.test(s)) return 'الحجز غير موجود — حدّث الصفحة وحاول تاني.';
  if (/containerId is required|valid containerId required|a container is required|container is required/i.test(s)) {
    return 'اختر الحاوية أولاً — الدفع بيتم من حاوية، مش من خزنة مباشرة.';
  }
  if (/container not found|payout container not found/i.test(s)) return CODE_AR.CONTAINER_NOT_FOUND;
  if (/cash box not found|a cash box is required/i.test(s)) return 'اختر الحاوية أولاً — لم يتم العثور على مصدر الدفع.';
  if (/menu item .*not found|menu item not found/i.test(s)) return 'صنف القائمة غير موجود — حدّث القائمة واختر صنفًا تاني.';
  if (/discount cannot be negative/i.test(s)) return 'الخصم لا يمكن أن يكون سالبًا.';
  if (/discount cannot exceed/i.test(s)) return 'الخصم أكبر من إجمالي الطلب — قلّل الخصم.';
  if (/void reason is required/i.test(s)) return 'اكتب سبب الإلغاء أولاً — السبب إجباري.';
  if (/reason is required/i.test(s)) return 'اكتب السبب أولاً — السبب إجباري.';
  if (/order items are required/i.test(s)) return 'أضف صنفًا واحدًا على الأقل للطلب.';
  if (/quantity (and unit cost )?must be positive|quantity must be/i.test(s)) return 'الكمية يجب أن تكون أكبر من صفر.';
  if (/amount must be positive|amountBase must be greater than zero/i.test(s)) return 'المبلغ يجب أن يكون أكبر من صفر.';
  if (/authentication (token )?required|invalid or expired session/i.test(s)) return CODE_AR.SESSION_EXPIRED;
  if (/file not found/i.test(s)) return 'الملف غير موجود — حدّث الصفحة وحاول تاني.';
  if (/failed to fetch|fetch failed|networkerror|load failed/i.test(s)) {
    return 'تعذّر الاتصال بالخادم — تأكد من الإنترنت وحاول تاني.';
  }
  return null;
}

function isArabicMode(): boolean {
  try { return localStorage.getItem('kelany_lang') !== 'en'; } catch { return true; }
}

/** The one way to turn a caught error into text for the user. */
export function errMessage(e: unknown): string {
  const raw = e instanceof Error ? e.message : String((e as { message?: unknown })?.message ?? e ?? '');
  if (!isArabicMode()) return raw || 'Request failed';
  if (raw && /[\u0600-\u06FF]/.test(raw) && !raw.includes('<')) return raw;
  const code = String((e as { code?: unknown })?.code ?? '');
  if (code && CODE_AR[code]) return CODE_AR[code];
  return translateServerMessage(raw) || GENERIC_ERROR_AR;
}
