/**
 * Role-scoped assistant catalog — the 20 role-test agents
 * (Muhammad, 2026-12-28: «حول علمو ب20 وكيل الي شغلين» + «في اسئله
 * معينه للموظف وفي اسئله للمدير متاح له كل الاسئله لكن لموظف
 * الاستقبال محدود لصلاحيته فقط»).
 *
 * What the 20 agents taught Astro, as SAFE seed data in code (no
 * live test data, no secrets, nothing written to the learning
 * memory): every staff role in the system (17 seeded roles) plus
 * three operating variants that share a role's permissions — the
 * night receptionist, the new trainee, and the guest (who never
 * teaches and never asks the staff assistant). For each agent:
 * the questions of his day, the terms he uses, and the boundary
 * he must never cross.
 *
 * The catalog drives BOTH sides server-side:
 * - Suggested questions (GET /api/assistant/suggested-questions):
 *   a manager / system admin gets every question; every other
 *   employee gets only questions whose permission gate he actually
 *   holds — so the panel never even HINTS at a topic outside his
 *   role (no profit chips for reception, no salary chips for
 *   housekeeping). Gates here mirror the answer gates in
 *   assistantService exactly; a question is only suggested when
 *   the same user would be answered, not refused.
 * - The greeting / unknown-answer examples use the same scoped
 *   list, so Astro never recites the manager's catalog to staff.
 */
import type { AuthUser } from '../middleware/auth.ts';

export interface CatalogQuestion {
  text: string;
  /** Any one of these permissions answers the question (mirrors the
      handler gate). Empty = personal/own-data question for any
      authenticated employee. */
  anyPerm: string[];
  topic: string;
}

export interface RoleAgent {
  /** Agent code (the 20 test agents). */
  code: string;
  /** System role this agent operates as ('' for the guest). */
  roleCode: string;
  labelAr: string;
  /** Terms this role uses day to day (terminology Astro may learn
      aliases for — taught by a manager, proposed by staff). */
  terms: string[];
  /** The boundary this agent must never cross, in plain Arabic. */
  boundaryAr: string;
  questions: CatalogQuestion[];
}

const q = (text: string, topic: string, ...anyPerm: string[]): CatalogQuestion => ({
  text,
  topic,
  anyPerm
});

/** Personal questions every employee may ask about himself. */
const PERSONAL: CatalogQuestion[] = [
  q('إيه الموافقات المعلقة باسمي؟', 'معلقاتي'),
  q('غيابي الشهر ده كام يوم؟', 'حضوري')
];

export const ROLE_AGENTS: RoleAgent[] = [
  {
    code: 'agent_system_admin',
    roleCode: 'SYSTEM_ADMIN',
    labelAr: 'مدير النظام',
    terms: ['صلاحيات', 'سجل التدقيق', 'النسخة الاحتياطية'],
    boundaryAr: 'كل الأسئلة متاحة؛ التعلم لا يغيّر مالًا ولا صلاحيات أبدًا.',
    questions: [
      q('مين عمل إيه النهاردة؟', 'التدقيق', 'admin.audit'),
      q('إيه التصحيحات اللي قلتها؟', 'ذاكرة التعلم'),
      q('ملخص الأسبوع؟', 'تقارير المدير', 'accounting.view')
    ]
  },
  {
    code: 'agent_hotel_manager',
    roleCode: 'HOTEL_MANAGER',
    labelAr: 'مدير الفندق',
    terms: ['الإيراد', 'المعلّق', 'السيولة المؤكدة', 'الأوعية المالية'],
    boundaryAr: 'كل الأسئلة متاحة؛ يعتمد اقتراحات تعليم الموظفين أو يرفضها.',
    questions: [
      q('إيه أخبار النهاردة؟', 'تقرير اليوم', 'frontdesk.operate', 'reservations.view', 'housekeeping.view', 'approvals.view'),
      q('كسبنا كام الشهر ده؟', 'الأرباح', 'accounting.view'),
      q('الفلوس الداخلة والخارجة؟', 'التدفق النقدي', 'accounting.view'),
      q('الشهر ده مقابل الشهر اللي فات؟', 'مقارنة الشهور', 'accounting.view'),
      q('الفلوس هتكفي الأسبوع الجاي؟', 'توقع التدفق', 'accounting.view'),
      q('توزيع الأرباح الشهر ده عامل إزاي؟', 'حصص الشركاء', 'profit_distribution.manage'),
      q('إيه الموافقات المعلقة؟', 'الموافقات', 'approvals.view'),
      q('فاضل عليا كام في الأساسيات الشهر ده؟', 'الأساسيات', 'monthly_essentials.manage'),
      q('رحلات ديسمبر عاملة إيه؟', 'الرحلات', 'tours.view'),
      q('فيه حاجة غلط؟', 'التنبيهات', 'frontdesk.operate', 'reservations.view', 'housekeeping.view', 'approvals.view')
    ]
  },
  {
    code: 'agent_front_desk_manager',
    roleCode: 'FRONT_DESK_MANAGER',
    labelAr: 'مدير الاستقبال',
    terms: ['الوصول', 'المغادرة', 'التحصيل', 'المعلّق'],
    boundaryAr: 'يشرف على الاستقبال والتحصيل؛ أرباح الفندق ومرتبات الموظفين خارج نطاقه.',
    questions: [
      q('مين واصل النهاردة؟', 'الوصول', 'frontdesk.operate', 'reservations.view'),
      q('مين عليه فلوس؟', 'التحصيل', 'frontdesk.operate', 'reservations.view'),
      q('إيه الموافقات المعلقة؟', 'الموافقات', 'approvals.view'),
      q('التدقيق الليلي جاهز يتقفل؟', 'التدقيق الليلي', 'shifts.view')
    ]
  },
  {
    code: 'agent_receptionist',
    roleCode: 'RECEPTIONIST',
    labelAr: 'موظف الاستقبال',
    terms: ['التسكين', 'المعلّق', 'غرف عليها تحصيل', 'المتاح'],
    boundaryAr: 'أسئلة شغله اليومي فقط: وصول ومغادرة وإتاحة وتحصيل حجوزاته؛ لا أرباح ولا مرتبات ولا تقارير مدير، ولا حتى تلميح بوجودها.',
    questions: [
      q('إيه أخبار النهاردة؟', 'تقرير اليوم', 'frontdesk.operate', 'reservations.view'),
      q('مين واصل النهاردة؟', 'الوصول', 'frontdesk.operate', 'reservations.view'),
      q('مين ماشي النهاردة؟', 'المغادرة', 'frontdesk.operate', 'reservations.view'),
      q('هل متاح يوم 20؟', 'الإتاحة', 'reservations.view'),
      q('مين عليه فلوس؟', 'التحصيل', 'frontdesk.operate', 'reservations.view'),
      q('حصلنا كام النهاردة؟', 'تحصيل اليوم', 'payments.view'),
      q('كام غرفة متسخة؟', 'النظافة', 'housekeeping.view'),
      q('اشرح فاتورة ضيف غرفة 101', 'فاتورة ضيف', 'guests.view'),
      q('مين من الضيوف ناقصه مستندات؟', 'مستندات الضيوف', 'guests.view'),
      q('مين جاي بكره؟', 'تجهيز الوصول', 'reservations.view'),
      q('سعر الدولار كام؟', 'أسعار الصرف', 'payments.record', 'cash.view'),
      q('وريني صور غرفة 101', 'صور الغرف', 'rooms.view'),
      q('اي يعني الفوليو؟', 'مصطلحات', 'frontdesk.operate'),
      q('الغرفة دي عليها إيه؟', 'حساب الغرفة', 'frontdesk.operate')
    ]
  },
  {
    code: 'agent_receptionist_night',
    roleCode: 'RECEPTIONIST',
    labelAr: 'موظف استقبال ليلي (نفس دور الاستقبال)',
    terms: ['التدقيق الليلي', 'تسليم الوردية', 'الظرف الرقمي'],
    boundaryAr: 'نفس حدود الاستقبال بالضبط؛ الليل لا يفتح صلاحيات جديدة.',
    questions: [
      q('مين ماشي النهاردة؟', 'المغادرة', 'frontdesk.operate', 'reservations.view'),
      q('كام غرفة متسخة؟', 'النظافة', 'housekeeping.view')
    ]
  },
  {
    code: 'agent_trainee',
    roleCode: 'RECEPTIONIST',
    labelAr: 'موظف جديد تحت التدريب (نفس دور الاستقبال)',
    terms: ['فين أعمل كذا؟'],
    boundaryAr: 'يتعلم من صفحات دوره فقط؛ تعليمه لأسترو اقتراح معلّق حتى اعتماد المدير.',
    questions: [q('هل متاح يوم 20؟', 'الإتاحة', 'reservations.view')]
  },
  {
    code: 'agent_accounting_manager',
    roleCode: 'ACCOUNTING_MANAGER',
    labelAr: 'مدير الحسابات',
    terms: ['الدفتر', 'ميزان المراجعة', 'القيود'],
    boundaryAr: 'الحسابات والتقارير المالية؛ ذاكرة تعلم أسترو للمدير/مدير النظام فقط.',
    questions: [
      q('كسبنا كام الشهر ده؟', 'الأرباح', 'accounting.view'),
      q('ميزان المراجعة متوازن؟', 'الدفتر', 'accounting.view'),
      q('علينا كام للموردين؟', 'المستحقات', 'accounting.view'),
      q('مصروفات الشهر ده كام؟', 'المصروفات', 'expenses.view')
    ]
  },
  {
    code: 'agent_accountant',
    roleCode: 'ACCOUNTANT',
    labelAr: 'محاسب',
    terms: ['قيد', 'ميزان', 'فاتورة'],
    boundaryAr: 'الدفتر والفواتير في حدود صلاحياته؛ لا يعلّم الفندق مباشرة.',
    questions: [
      q('ميزان المراجعة متوازن؟', 'الدفتر', 'accounting.view'),
      q('مصروفات الشهر ده كام؟', 'المصروفات', 'expenses.view')
    ]
  },
  {
    code: 'agent_treasurer',
    roleCode: 'TREASURER',
    labelAr: 'أمين الخزنة',
    terms: ['الخزنة', 'الحاويات', 'السيولة المؤكدة'],
    boundaryAr: 'الخزائن والحاويات؛ لا أرباح الشركاء ولا مرتبات.',
    questions: [
      q('الخزنة فيها كام؟', 'الخزنة', 'cash.view'),
      q('سعر الدولار كام؟', 'أسعار الصرف', 'cash.view', 'payments.record')
    ]
  },
  {
    code: 'agent_storekeeper',
    roleCode: 'STOREKEEPER',
    labelAr: 'أمين مخزن',
    terms: ['النواقص', 'أوامر الشراء', 'المورد'],
    boundaryAr: 'المخزون والمشتريات؛ لا مبيعات غرف ولا أرباح.',
    questions: [
      q('إيه اللي ناقص في البوفيه؟', 'النواقص', 'inventory.view', 'fb.view'),
      q('أرخص مورد للسكر؟', 'المشتريات', 'inventory.view'),
      q('إيه أوامر الشراء المفتوحة؟', 'المشتريات', 'inventory.view')
    ]
  },
  {
    code: 'agent_restaurant_manager',
    roleCode: 'RESTAURANT_MANAGER',
    labelAr: 'مدير المطعم',
    terms: ['مبيعات البوفيه', 'تكلفة الطبق', 'النواقص'],
    boundaryAr: 'البوفيه وتكلفته؛ أرباح الفندق الكلية خارج نطاقه.',
    questions: [
      q('مبيعات البوفيه النهاردة كام؟', 'البوفيه', 'fb.view'),
      q('تكلفة شاي حليب كام؟', 'تكلفة الأطباق', 'fb.manage'),
      q('إيه أكتر حاجة بتتباع؟', 'البوفيه', 'fb.view')
    ]
  },
  {
    code: 'agent_buffet_staff',
    roleCode: 'BUFFET_STAFF',
    labelAr: 'موظف البوفيه',
    terms: ['طلبات البوفيه', 'النواقص'],
    boundaryAr: 'تشغيل البوفيه اليومي؛ التكلفة والربح لمدير المطعم/الحسابات.',
    questions: [
      q('مبيعات البوفيه النهاردة كام؟', 'البوفيه', 'fb.view'),
      q('إيه اللي ناقص في البوفيه؟', 'النواقص', 'fb.view', 'inventory.view')
    ]
  },
  {
    code: 'agent_laundry_staff',
    roleCode: 'LAUNDRY_STAFF',
    labelAr: 'مسؤول اللاندري',
    terms: ['طلبات الغسيل', 'أسعار الغسيل'],
    boundaryAr: 'الغسيل فقط؛ لا حجوزات ولا مال الفندق.',
    questions: [
      q('إيه الغسيل اللي لسه مخلصش؟', 'اللاندري', 'laundry.view'),
      q('أسعار الغسيل إيه؟', 'اللاندري', 'laundry.view')
    ]
  },
  {
    code: 'agent_tours_staff',
    roleCode: 'TOURS_STAFF',
    labelAr: 'مسؤول الرحلات',
    terms: ['الجولات', 'الركاب', 'أسعار الرحلات'],
    boundaryAr: 'الرحلات وحجوزاتها؛ تكلفة المورد وربح الرحلات بصلاحيتها الخاصة.',
    questions: [
      q('جولة بكرة فيها كام فرد؟', 'الرحلات', 'tours.view'),
      q('أسعار الرحلات إيه؟', 'الرحلات', 'tours.view')
    ]
  },
  {
    code: 'agent_maintenance_staff',
    roleCode: 'MAINTENANCE_STAFF',
    labelAr: 'فني الصيانة',
    terms: ['أوامر الشغل', 'الأعطال'],
    boundaryAr: 'أوامر الشغل والأعطال؛ تكاليف الصيانة بصلاحيتها الخاصة.',
    questions: [
      q('إيه أوامر الشغل المفتوحة؟', 'الصيانة', 'maintenance.view'),
      q('أقدم أمر شغل إيه؟', 'الصيانة', 'maintenance.view')
    ]
  },
  {
    code: 'agent_housekeeping_staff',
    roleCode: 'HOUSEKEEPING_STAFF',
    labelAr: 'عامل نظافة',
    terms: ['الغرف المتسخة', 'الجاهزة', 'مهامي'],
    boundaryAr: 'مهامه وغرفه؛ لا أسماء نزلاء ولا مال ولا نقاط الفريق الكاملة.',
    questions: [
      q('كام غرفة متسخة؟', 'النظافة', 'housekeeping.view'),
      q('مين ينظف إيه النهاردة؟', 'النظافة', 'housekeeping.view')
    ]
  },
  {
    code: 'agent_housekeeping_supervisor',
    roleCode: 'HOUSEKEEPING_SUPERVISOR',
    labelAr: 'مشرف النظافة',
    terms: ['توزيع اليوم', 'النقاط', 'الغرف المتأخرة'],
    boundaryAr: 'فريق النظافة ونقاطه؛ لا مرتبات ولا أرباح.',
    questions: [
      q('مين ينظف إيه النهاردة؟', 'النظافة', 'housekeeping.view'),
      q('مين الأول في النظافة؟', 'النقاط', 'housekeeping.view'),
      q('إيه الغرف المتأخرة؟', 'النظافة', 'housekeeping.view')
    ]
  },
  {
    code: 'agent_owner',
    roleCode: 'OWNER',
    labelAr: 'المالك (عرض فقط)',
    terms: ['تقارير المالك', 'حصص الشركاء'],
    boundaryAr: 'عرض فقط في حدود صلاحياته؛ لا يعلّم ولا يعدّل ذاكرة أسترو.',
    questions: [
      q('كسبنا كام الشهر ده؟', 'الأرباح', 'accounting.view'),
      q('ملخص الأسبوع؟', 'التقارير', 'accounting.view')
    ]
  },
  {
    code: 'agent_hr_staff',
    roleCode: 'HR_STAFF',
    labelAr: 'الموارد البشرية',
    terms: ['الحضور', 'الغياب', 'السلف'],
    boundaryAr: 'الحضور والغياب في حدود صلاحياته؛ مرتبات الأفراد لا تدخل ذاكرة التعلم أبدًا.',
    questions: [
      q('مين متأخر النهاردة؟', 'الحضور', 'hr.view'),
      q('مين غاب أكتر الشهر ده؟', 'الغياب', 'hr.view')
    ]
  },
  {
    code: 'agent_guest',
    roleCode: '',
    labelAr: 'النزيل (بوابة QR)',
    terms: ['طلبات الخدمة'],
    boundaryAr: 'النزيل لا يعلّم أسترو أبدًا ولا يسأل مساعد الموظفين؛ طلباته أنماط مجمعة بلا بيانات شخصية فقط.',
    questions: []
  }
];

/** Manager / system admin: teaches directly, sees the whole memory,
    and may ask every question. Role-based, never permission-name
    based — an accountant with accounting.view is NOT a manager here. */
export function isAssistantManager(user: AuthUser): boolean {
  return user.roleCode === 'SYSTEM_ADMIN' || user.roleCode === 'HOTEL_MANAGER';
}

function questionAllowed(user: AuthUser, cq: CatalogQuestion): boolean {
  if (isAssistantManager(user)) return true;
  if (cq.anyPerm.length === 0) return true;
  return cq.anyPerm.some((p) => user.permissions.includes(p));
}

/**
 * Suggested questions for THIS user, computed server-side from his
 * real permissions. Manager/admin: the full catalog (every agent's
 * questions, de-duplicated). Everyone else: only questions his
 * permissions actually answer — nothing outside his role is even
 * suggested.
 */
export function suggestedQuestionsFor(user: AuthUser): { roleCode: string; isManager: boolean; questions: string[] } {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (cq: CatalogQuestion) => {
    if (seen.has(cq.text)) return;
    if (!questionAllowed(user, cq)) return;
    seen.add(cq.text);
    out.push(cq.text);
  };
  // Own-role questions first (the day's work), then the rest of the
  // catalog the permissions allow, then personal questions.
  for (const agent of ROLE_AGENTS) {
    if (agent.roleCode === user.roleCode) agent.questions.forEach(push);
  }
  for (const agent of ROLE_AGENTS) agent.questions.forEach(push);
  PERSONAL.forEach(push);
  return { roleCode: user.roleCode, isManager: isAssistantManager(user), questions: out.slice(0, 60) };
}

/** Short scoped examples for greeting / unknown answers. */
export function exampleQuestionsFor(user: AuthUser, n = 3): string {
  const qs = suggestedQuestionsFor(user).questions.slice(0, n);
  return qs.map((t) => `«${t}»`).join(' — ');
}
