/**
 * Arabic labels for raw status codes. An unknown code must never leak
 * to an Arabic screen as-is — it shows «حالة غير معروفة» instead, so a
 * new backend status is visible as a gap, not as English gibberish.
 */
export const STATUS_AR: Record<string, string> = {
  // generic / approvals / payments
  ACTIVE: 'نشط', INACTIVE: 'غير نشط', PENDING: 'قيد الانتظار',
  PENDING_APPROVAL: 'بانتظار الاعتماد', APPROVED: 'معتمد', REJECTED: 'مرفوض',
  CANCELLED: 'ملغى', VOIDED: 'ملغى', FAILED: 'فشل', OK: 'تم', SUCCESS: 'تم',
  OPEN: 'مفتوح', CLOSED: 'مغلق', DRAFT: 'مسودة', POSTED: 'مرحّل',
  REVERSED: 'معكوس', PAID: 'مدفوع', UNPAID: 'غير مدفوع',
  PARTIALLY_PAID: 'مدفوع جزئيًا', PARTIAL: 'جزئي', OVERDUE: 'متأخر',
  ISSUED: 'صادرة', SETTLED: 'مسوّاة', UNSETTLED: 'غير مسوّاة',
  CONFLICT: 'تعارض', BLOCKED: 'محظور', EXPIRED: 'منتهي',
  // bookings / stays
  CONFIRMED: 'مؤكد', TENTATIVE: 'قيد الانتظار', CHECKED_IN: 'مقيم',
  CHECKED_OUT: 'غادر', NO_SHOW: 'لم يحضر', PARTIAL_IN: 'وصول جزئي',
  PARTIAL_OUT: 'مغادرة جزئية', RESERVED: 'محجوز',
  // inventory movements + purchase orders
  RECEIPT: 'استلام', ISSUE: 'صرف', WASTE: 'هالك', ADJUSTMENT: 'تسوية',
  RETURN_SUPPLIER: 'مرتجع للمورد', RECEIVED: 'تم الاستلام',
  PARTIALLY_RECEIVED: 'استلام جزئي', PARTIAL_RECEIVED: 'استلام جزئي',
  REQUESTED: 'بانتظار الاعتماد', ORDERED: 'تم الطلب',
  // housekeeping / lost & found
  HELD: 'محفوظ عندنا', CLAIMED: 'استلمه صاحبه', DISPOSED: 'تم إتلافه',
  HANDED_TO_GUEST: 'سُلّم للنزيل', DIRTY: 'يحتاج تنظيف', CLEAN: 'نظيف',
  INSPECTED: 'تم الفحص', READY: 'جاهز', IN_PROGRESS: 'جارٍ التنفيذ',
  SUBMITTED: 'بانتظار الفحص', NEEDS_RECLEAN: 'يحتاج إعادة تنظيف',
  ON_HOLD: 'متوقف مؤقتًا', OUT_OF_SERVICE: 'خارج الخدمة',
  MAINTENANCE: 'صيانة', VACANT: 'خالية', OCCUPIED: 'مشغولة',
  // channels / sync
  SYNCED: 'تمت المزامنة', SYNCING: 'جارٍ المزامنة', DISABLED: 'معطّل',
  ENABLED: 'مفعّل', CONNECTED: 'متصل', DISCONNECTED: 'غير متصل',
  // misc
  RELEASED: 'تم تحريره', VARIANCE: 'يوجد فرق', VARIANCE_OPEN: 'فرق مفتوح',
  EXPECTED: 'متوقع', COMPLETED: 'اكتمل', DONE: 'تم', NEW: 'جديد', TERMINATED: 'منتهي الخدمة'
};

export function statusLabel(status: string | null | undefined, ar: boolean): string {
  const code = String(status || '').trim().toUpperCase();
  if (!ar) return code || 'Unknown status';
  return STATUS_AR[code] || 'حالة غير معروفة';
}
