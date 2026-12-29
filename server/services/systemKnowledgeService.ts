/**
 * System knowledge for the Kelany assistant (Astro) — v2.
 *
 * The assistant knows every page and tab of the system, from the app's
 * real navigation (App.tsx valid routes + Layout labels + the pages'
 * own tab lists, read 2026-12-08, refreshed 2026-12-29 (guest portal, essentials, payment methods, migrated tours)). It answers «فين أعمل كذا؟» /
 * «إيه اللي في صفحة كذا؟» with the right page and a navigation button.
 *
 * `perm` mirrors App.tsx ROUTE_PERMS (routes absent there are open to
 * all); the handler enforces it server-side too, so a stale entry can
 * never open a page the user may not see — it just yields a polite
 * «مش من صلاحياتك» with no nav button.
 *
 * Tabs are described in text. Navigation is route-level: in-page tabs
 * are internal useState, there is no deep-link mechanism for them.
 */

export interface SystemPage {
  route: string;
  titleAr: string;
  /** What the page is for, in one plain sentence. */
  what: string;
  /** Main tabs/sections inside the page (verified names only). */
  tabs: string[];
  /** Arabic words users use to ask about this page. */
  keywords: string[];
  /** Permission(s) that open this page (any one suffices); empty = all. */
  perms: string[];
}

export const SYSTEM_MAP: SystemPage[] = [
  { route: 'dashboard', titleAr: 'لوحة التحكم', what: 'الصفحة الرئيسية — أرقام حية: الإشغال، الوصول والمغادرة اليوم، التحصيلات، المعلق، والتنبيهات.', tabs: [], keywords: ['رئيسية', 'لوحة', 'الرئيسية', 'البداية', 'ملخص', 'أرقام'], perms: [] },
  { route: 'calendar', titleAr: 'تقويم الإشغال', what: 'تقويم شهري بألوان حالة كل غرفة يومًا بيوم، ومنه تفتح الحجوزات وتضيف حجزًا جديدًا.', tabs: [], keywords: ['تقويم', 'اشغال', 'إشغال', 'خريطة', 'شهري'], perms: ['reservations.view'] },
  { route: 'reservations', titleAr: 'الحجوزات والمجموعات', what: 'كل الحجوزات والمجموعات: بطاقات الحجز، الفلاتر والبحث، وإضافة حجز جديد من المعالج.', tabs: [], keywords: ['حجوزات', 'حجز', 'مجموعات', 'جروب', 'حجز جديد', 'قائمة الحجوزات'], perms: ['reservations.view'] },
  { route: 'frontdesk', titleAr: 'الاستقبال', what: 'لوحة الاستقبال: وصول اليوم، مغادرة اليوم، وتحصيلات اليوم — ومنها التسكين والمدفوعات.', tabs: ['الوصول', 'المغادرة', 'التحصيلات'], keywords: ['استقبال', 'لوحة الاستقبال', 'وصول', 'مغادرة', 'تسكين'], perms: ['frontdesk.operate'] },
  { route: 'shifts', titleAr: 'الورديات', what: 'الورديات: فتح وردية، الظرف الرقمي (المتوقع مقابل المعدود)، والتسليم بين الورديات.', tabs: [], keywords: ['ورديات', 'وردية', 'تسليم وردية', 'ظرف', 'شيفت'], perms: ['shifts.view'] },
  { route: 'rooming', titleAr: 'التسكين', what: 'خريطة الغرف حسب الدور ملونة بالحالة — تضغط على غرفة فتفتح صفحتها الكاملة، والعمليات تخص النزيل لا الغرفة.', tabs: [], keywords: ['تسكين', 'خريطة الغرف', 'خريطة', 'توزيع الغرف'], perms: ['rooms.view'] },
  { route: 'rooms', titleAr: 'الغرف والمباني', what: 'إدارة الغرف: إضافة غرفة وتعديل سعرها وحالتها، والأجنحة المركبة، وأنواع الغرف وأسعارها، والمباني والطوابق، وخطط الأسعار الموسمية.', tabs: ['الغرف', 'الأجنحة المركبة', 'أنواع الغرف والأسعار', 'المباني والطوابق', 'خطط الأسعار الموسمية'], keywords: ['غرف', 'مباني', 'ادوار', 'أدوار', 'اسعار الغرف', 'أسعار الغرف', 'حالة الغرف', 'انواع الغرف', 'أنواع الغرف', 'اجنحة', 'أجنحة'], perms: ['rooms.view'] },
  { route: 'guests', titleAr: 'النزلاء وCRM', what: 'دليل النزلاء: ملف كل ضيف (زياراته، VIP، القائمة السوداء، مستنداته، رصيده) وتعديل علاماته — العلامات للمدير فقط.', tabs: [], keywords: ['ضيوف', 'نزلاء', 'عميل', 'ملف ضيف', 'قائمه سوداء', 'قائمة سوداء', 'بلاك', 'في اي بي', 'VIP'], perms: ['guests.view'] },
  { route: 'ocr', titleAr: 'ماسح البطاقات OCR', what: 'مسح بطاقات الهوية بالكاميرا أو الرفع: قراءة الاسم والرقم القومي، القص الحر، والمناطق اليدوية، والتحديد التلقائي أثناء التصوير.', tabs: [], keywords: ['مسح', 'بطاقة', 'بطاقه', 'هوية', 'سكانر', 'تصوير بطاقة', 'او سي ار', 'OCR'], perms: ['ocr.scan'] },
  { route: 'approvals', titleAr: 'مركز الموافقات', what: 'كل ما ينتظر قرارًا: مدفوعات ونفقات وبوفيه وجولات — بالتفاصيل الكاملة قبل القرار، مع التصحيح والإلغاء العكسي.', tabs: [], keywords: ['موافقات', 'اعتماد', 'موافقة', 'طلبات معلقة', 'معلق', 'مركز الموافقات'], perms: ['approvals.view'] },
  { route: 'profit_distribution', titleAr: 'توزيع الأرباح', what: 'توزيع أرباح الفترة المغلقة على الشركاء بحصصهم، بقيود متوازنة واعتماد مدير.', tabs: [], keywords: ['ارباح', 'أرباح', 'توزيع ارباح', 'توزيع أرباح', 'حصص', 'شركاء'], perms: ['profit_distribution.manage'] },
  { route: 'fb', titleAr: 'البوفيه والمطعم', what: 'البوفيه: بطاقات النزلاء والزوار، طلب جديد من الكاشير، والمخزون (ثلاجة ومخزن خارجي).', tabs: ['البطاقات', 'الطلب', 'الكاشير'], keywords: ['بوفيه', 'مطعم', 'اكل', 'أكل', 'طلبات', 'منيو', 'فطار', 'غداء'], perms: ['fb.view'] },
  { route: 'laundry', titleAr: 'اللاندري', what: 'المغسلة: طلبات الغسيل على لوحة كانبان (وصل/يُغسل/جاهز/سُلّم) وأسعارها.', tabs: [], keywords: ['لاندري', 'غسيل', 'مغسلة', 'ملابس'], perms: ['laundry.view'] },
  { route: 'tours', titleAr: 'الرحلات والأنشطة', what: 'الرحلات: أرقام الفترة أولًا، تنبيه مستحق متأخر، إنشاء بكروت وتحصيل بكل عملة لها حاوية أو على الفوليو، سداد شركات التنفيذ من نفس الصف، كتالوج مدير، ورحلات مرحّلة من كيلاني 1 موسومة بحالتها.', tabs: [], keywords: ['رحلات', 'جولات', 'انشطة', 'أنشطة', 'سياحة', 'مورد', 'جولة'], perms: ['tours.view'] },
  { route: 'accounting', titleAr: 'الحسابات والميزانية', what: 'الدفتر العام بصيغة مبسطة للمالك (داخل/خارج/ربح/رصيد) وتبويب المحاسب بالقيود المدينة والدائنة.', tabs: ['صفحة المالك', 'تبويب المحاسب'], keywords: ['حسابات', 'دفتر', 'ميزانية', 'قيود', 'دفتر عام', 'دفتر الاستاذ', 'دفتر الأستاذ', 'محاسبة'], perms: ['accounting.view'] },
  { route: 'cash', titleAr: 'الخزائن والبنوك', what: 'الخزنة الرئيسية تجميع لأرصدة كل الخزن والحاويات المرتبطة بتفصيل كل واحدة، وطرق الدفع مرتبطة بحاوياتها: نقدي أساسي ثم فوليو وتحويل/إنستاباي واحد وفوري ومحفظة، ولا شيك ولا عملة بلا حاوية.', tabs: [], keywords: ['خزنة', 'خزائن', 'كاش', 'فلوس', 'بنوك', 'صناديق', 'خزينه'], perms: ['cash.view'] },
  { route: 'expenses', titleAr: 'المصروفات', what: 'المصروفات: مصروف سريع بكروت وإيصال أو سبب مكتوب واعتماد مدير، وتبويب الأساسيات الشهرية: إيجار وكهرباء تقديرية ثم إيصال فعلي ومرتبات، ولوحة فاضل عليك كام.', tabs: ['مصروف سريع', 'الأساسيات الشهرية'], keywords: ['مصروفات', 'مصاريف', 'نفقات', 'مصروف', 'أساسيات', 'فاضل عليا'], perms: ['expenses.view'] },
  { route: 'containers', titleAr: 'إدارة الحاويات', what: 'إدارة حاويات الدفع (نقدي، إنستاباي، محفظة، فوري، بنوك) وأرصدتها داخل كل صندوق.', tabs: [], keywords: ['حاويات', 'حاويه', 'كاش بوكس', 'صناديق الدفع', 'انستاباي', 'محفظة'], perms: ['cash.view'] },
  { route: 'inventory', titleAr: 'المخازن والمشتريات', what: 'المخزون والمشتريات: الأصناف والكميات، والمشتريات من الموردين، والجرد.', tabs: [], keywords: ['مخزن', 'مخازن', 'مشتريات', 'اصناف', 'أصناف', 'جرد', 'موردين'], perms: ['inventory.view'] },
  { route: 'housekeeping', titleAr: 'النظافة والصيانة', what: 'النظافة وتجهيز الغرف: مهام اليوم وتوزيعها، والنقاط، والغرف المتأخرة، والمفقودات، وأوامر الصيانة.', tabs: ['اليوم', 'الفريق', 'النقاط', 'مهامي', 'المفقودات', 'الصيانة'], keywords: ['نظافة', 'تنظيف', 'صيانة', 'تدبير', 'تدبير منزلي', 'نقاط', 'مفقودات'], perms: ['housekeeping.view', 'maintenance.view'] },
  { route: 'hr', titleAr: 'الموظفون والرواتب', what: 'الموارد البشرية: الموظفون والحضور والسلف والرواتب — بوابة أقسام الموارد البشرية.', tabs: [], keywords: ['موظفين', 'موارد بشرية', 'اتش ار', 'HR', 'موارد', 'شؤون الموظفين'], perms: ['hr.view', 'hr.manage'] },
  { route: 'hr_employees', titleAr: 'الموظفون', what: 'بيانات الموظفين: إضافة موظف، بياناته، وحالته.', tabs: [], keywords: ['موظفين', 'بيانات الموظفين', 'موظف'], perms: ['hr.view', 'hr.manage'] },
  { route: 'hr_attendance', titleAr: 'الحضور والانصراف', what: 'الحضور والانصراف: سجل الحضور اليومي، والحضور بجهاز البصمة أو تسجيل يدوي من المدير.', tabs: [], keywords: ['حضور', 'انصراف', 'بصمة', 'غياب', 'دوام', 'سجل الحضور'], perms: ['hr.attendance.view', 'hr.view', 'hr.manage'] },
  { route: 'hr_advances', titleAr: 'السلف', what: 'سلف الموظفين: طلب سلفة واعتمادها وخصمها من الراتب.', tabs: [], keywords: ['سلف', 'سلفة', 'سلفه'], perms: ['hr.view', 'hr.manage'] },
  { route: 'hr_payroll', titleAr: 'مسير الرواتب', what: 'مسير الرواتب الشهري: الرواتب والسلف والخصومات وكشوف الرواتب.', tabs: [], keywords: ['رواتب', 'مسير', 'مرتبات', 'قبض', 'كشف راتب'], perms: ['hr.view', 'hr.manage'] },
  { route: 'users', titleAr: 'المستخدمون', what: 'إدارة مستخدمي النظام وحسابات الدخول والأدوار.', tabs: [], keywords: ['مستخدمين', 'مستخدمون', 'حسابات', 'دخول'], perms: ['users.view', 'users.manage', 'admin.users'] },
  { route: 'roles', titleAr: 'الأدوار والصلاحيات', what: 'الأدوار والصلاحيات: تعريف الأدوار وتحديد ما يراه كل دور ويفعله.', tabs: [], keywords: ['ادوار', 'أدوار', 'صلاحيات', 'اذونات', 'أذونات'], perms: ['roles.view', 'roles.manage', 'admin.users'] },
  { route: 'reports', titleAr: 'التقارير والتحليلات', what: 'التقارير: الإشغال والإيرادات والتحصيلات والبوفيه والجولات، مع التصدير.', tabs: [], keywords: ['تقارير', 'تحليلات', 'احصائيات', 'إحصائيات', 'تقرير'], perms: ['reports.view'] },
  { route: 'settings', titleAr: 'إعدادات الفندق', what: 'إعدادات الفندق: بيانات الفندق، المالية والضرائب، الحجز والإلغاء، الأسعار الموسمية والعروض، العملات والصرف، الدفع والموافقات، التشغيل، الموارد البشرية، الأدوار، الإشعارات، واتساب النزلاء، والنسخة الاحتياطية اليومية التلقائية والاستعادة المجرّبة.', tabs: ['الفندق', 'المالية والضرائب', 'الحجز والإلغاء', 'الأسعار الموسمية والعروض', 'العملات والصرف', 'الدفع والموافقات', 'التشغيل', 'الموارد البشرية', 'الأدوار والصلاحيات', 'الإشعارات', 'واتساب النزلاء', 'النسخة الاحتياطية'], keywords: ['اعدادات', 'إعدادات', 'ضبط', 'خيارات', 'إعداد', 'اسعار موسمية', 'أسعار موسمية', 'عروض', 'موسم الذروة', 'خصم موسمي', 'نسخة احتياطية', 'نسخ احتياطي', 'استعادة', 'باك اب', 'backup'], perms: ['admin.settings'] },
  { route: 'admin', titleAr: 'الإدارة والأمان', what: 'الإدارة والأمان: سجل التدقيق الكامل وكل إجراء سُجل ضد من قام به.', tabs: [], keywords: ['ادارة', 'إدارة', 'امان', 'أمان', 'سجل التدقيق', 'اوديت', 'تدقيق'], perms: ['admin.users', 'admin.settings', 'admin.audit'] },
  { route: 'channels', titleAr: 'القنوات والربط', what: 'قنوات الحجز: Booking.com وAirbnb — التسويات والعمولات، والمزامنة.', tabs: [], keywords: ['قنوات', 'بوكينج', 'اير بي ان بي', 'ربط', 'قناة', 'Airbnb', 'Booking'], perms: ['reservations.view'] },
  { route: 'notifications', titleAr: 'الإشعارات', what: 'الإشعارات: كل التنبيهات الواصلة لك، وقواعد التوجيه، وأجهزتك.', tabs: [], keywords: ['اشعارات', 'إشعارات', 'تنبيهات', 'جرس'], perms: [] },
  { route: 'myboard', titleAr: 'لوحتي', what: 'لوحتك الشخصية: مهامك أنت، وراتبك وكشف راتبك أنت فقط، وحضورك وغيابك.', tabs: [], keywords: ['لوحتي', 'مهامي', 'راتبي', 'حضوري', 'لوحة شخصية'], perms: [] },
  { route: 'guest_requests', titleAr: 'طلبات النزلاء', what: 'لوحة طلبات QR الغرفة: تنظيف وعدم إزعاج وصيانة وتأخير مغادرة وتاكسي وإيقاظ وشنط وتمديد ورسالة مدير وطوارئ SOS وبوفيه على الغرفة ومكالمة صوتية للاستقبال، بتنبيه صوتي لحد الاستلام، وكتالوج خدمات قابل للتعديل للمدير.', tabs: ['الطلبات', 'خدمات البوابة', 'دليل الفندق'], keywords: ['طلبات النزلاء', 'طلبات نزلاء', 'كيو ار', 'خدمات البوابة', 'طوارئ'], perms: ['guest_portal.view', 'guest_portal.issue'] },
  { route: 'night_audit', titleAr: 'إغلاق الليل', what: 'التدقيق الليلي وإغلاق يوم التشغيل: بعد القفل التصحيح بعكس قيد بسبب وإعادة الفتح بصلاحية وسبب.', tabs: [], keywords: ['إغلاق الليل', 'تدقيق ليلي', 'قفل اليوم'], perms: ['night_audit.view', 'night_audit.close'] },
  { route: 'guest_register', titleAr: 'سجل النزلاء الرسمي', what: 'قائمة النزلاء الرسمية للطباعة والتصدير، والتصدير متدقق من غير أرقام قومية كاملة.', tabs: [], keywords: ['سجل النزلاء', 'قائمة رسمية', 'كشف النزلاء'], perms: ['guests.manage'] },
  { route: 'training', titleAr: 'وضع التدريب', what: 'فندق تجريبي معزول للتعلم، والخادم يرفض أي كتابة حقيقية من المتدرب.', tabs: [], keywords: ['تدريب', 'فندق تجريبي'], perms: ['users.manage'] },
  { route: 'whatsapp', titleAr: 'واتساب النزلاء', what: 'قوالب رسائل واتساب عربية قابلة للتعديل وقائمة إرسال يدوي مجاني من غير تكرار.', tabs: [], keywords: ['واتساب', 'رسائل النزلاء'], perms: ['whatsapp.view'] },
  { route: 'reviews', titleAr: 'تقييمات النزلاء', what: 'رابط وQR تقييم بعد المغادرة مرة واحدة لكل إقامة، وتنبيه عند تقييم منخفض.', tabs: [], keywords: ['تقييمات', 'تقييم النزيل', 'ريفيو'], perms: ['reviews.view', 'reviews.invite'] },
  { route: 'my_devices', titleAr: 'أجهزتي وإشعارات الهاتف', what: 'أجهزتك: إدارة اشتراكات الدفع للموبايل (تفعيل/إيقاف/حذف) وزر اختبار الإشعار.', tabs: [], keywords: ['اجهزتي', 'أجهزتي', 'اجهزة', 'هاتف', 'موبايل', 'دفع', 'إشعارات الهاتف'], perms: [] }
];

export function findSystemPage(route: string): SystemPage | undefined {
  return SYSTEM_MAP.find((p) => p.route === route);
}

/** One system-help answer: the page, what it does, its tabs, and a nav action. */
export interface SystemHelpRich {
  kind: 'system_help';
  route: string;
  title: string;
  what: string;
  tabs: string[];
  isCurrentPage: boolean;
  canOpen: boolean;
}

export function pageAllowed(page: SystemPage, perms: string[]): boolean {
  if (page.perms.length === 0) return true;
  return page.perms.some((p) => perms.includes(p));
}

/** Same normalization as the assistant's normalizeArabic (kept local to
 * avoid a circular import): alef forms, teh marbuta, yeh/alef-maqsura,
 * diacritics. Keywords are stored in display spelling; the question
 * arrives normalized — both sides must be normalized to match. */
function normalizeAr(s: string): string {
  return s
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Score a page against the question's words (0 = no relation). */
function scorePage(page: SystemPage, q: string): number {
  const nq = normalizeAr(q);
  let score = 0;
  if (nq.includes(normalizeAr(page.titleAr))) score += 5;
  for (const kw of page.keywords) {
    const nkw = normalizeAr(kw);
    if (nkw.length > 0 && nq.includes(nkw)) score += nkw.length >= 6 ? 3 : 2;
  }
  return score;
}

/**
 * Best matching page for a «where/how» question, or null. The caller
 * passes the user's permissions so a page they cannot open never wins.
 */
export function matchSystemPage(question: string, perms: string[]): SystemPage | null {
  const q = question;
  let best: SystemPage | null = null;
  let bestScore = 0;
  for (const page of SYSTEM_MAP) {
    if (!pageAllowed(page, perms)) continue;
    const s = scorePage(page, q);
    if (s > bestScore) {
      bestScore = s;
      best = page;
    }
  }
  return bestScore > 0 ? best : null;
}

/** The page a question names even when the user may not open it (for the polite «not your permission» answer). */
export function matchSystemPageAny(question: string): SystemPage | null {
  const q = question;
  let best: SystemPage | null = null;
  let bestScore = 0;
  for (const page of SYSTEM_MAP) {
    const s = scorePage(page, q);
    if (s > bestScore) {
      bestScore = s;
      best = page;
    }
  }
  return bestScore > 0 ? best : null;
}
