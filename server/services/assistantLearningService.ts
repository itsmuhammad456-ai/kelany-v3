/**
 * Assistant learning from corrections — AI assistant (wave-3 item 21).
 *
 * The assistant REMEMBERS what the user teaches it in chat and applies
 * it in later answers — but a correction NEVER rewrites a live money
 * figure. The table `assistant_corrections` (migration 050) is the
 * assistant's memory; every row is a feedback record, never a ledger
 * write:
 *
 * - ALIAS — the user taught a name/label for a room or a dish/item
 *   («غرفة 101 اسمها الغرفة الذهبية» / «طبق شاي حليب اسمه الشاي
 *   الملكي»). The label (from_text, normalised) maps to the canonical
 *   reference the detectors already understand (to_text: «غرفة 101» /
 *   the dish name). ACTIVE aliases are applied as a text substitution
 *   to later questions (longest first, token-sequence match), so
 *   «الغرفة الذهبية فاضية؟» is answered as «غرفة 101 فاضية؟» — with
 *   a provenance note in the answer («حسب ما قلتلي قبل كده»).
 *   Re-teaching the same label SUPERSEDES the old row, never deletes
 *   it. A room/dish/item alias is only stored when the room/dish/item
 *   actually exists — a wrong number/name is answered honestly («مش
 *   لاقي غرفة بالرقم ده») and nothing is stored.
 * - INTERPRETATION — the user taught a default reading of an ambiguous
 *   phrase («لما أقول الإيراد قصدي إيراد البوفيه»). Applied by the
 *   same substitution mechanism: the next «الإيراد كام؟» is read as
 *   «إيراد البوفيه كام؟» and routed to the buffet sales answer.
 * - MONEY_DISPUTE — the user corrected a money figure («لا، الإيراد
 *   مش 5000، الصح 7000»). claimed_value is the figure the user
 *   claims; the LIVE figure is NEVER overwritten. The dispute is a
 *   flag for the manager: later money answers about the same metric
 *   keep the live figure and carry a note («فيه تصحيح مسجل على
 *   الإيراد — الرقم المدّعى: 7,000.00») so the dispute is visible,
 *   never silently applied.
 * - OTHER — any other correction («غرفة 101 مش دبل دي تريبل») — system
 *   data the assistant cannot change from chat; recorded so the
 *   manager can fix it in Rooms, with an honest answer that says so.
 *
 * Intents (detection block 0c1 in assistantService — FIRST, because a
 * correction can mention any topic and must win over the money/room/
 * price blocks that would otherwise steal it; the detector is narrow
 * — it needs an explicit correction marker — so it never steals a
 * normal question):
 * - learn_correction — capture + acknowledge + store (or an honest
 *   not-found when the room/dish/item does not exist).
 * - learn_list — «إيه التصحيحات اللي قلتها؟» — the last 10 ACTIVE
 *   corrections. A manager (accounting.view) sees every row for the
 *   property; anyone else sees only their own rows. The list shows
 *   structured fields only (kind, subject, from→to, claimed value,
 *   who, day+month date) — it NEVER echoes the raw correction text or
 *   the stored original answer, so an arbitrary number typed in a
 *   correction can never leak through the list.
 *
 * Learning is per PROPERTY (the hotel learns, not the individual):
 * an alias taught by the manager applies to every user's later
 * questions. The list is the oversight mechanism — the manager can
 * see everything that was taught.
 *
 * PRIVACY (binding):
 * - NO salaries ever — a correction whose subject is a salary word
 *   (مرتب/راتب/أجر) is never recorded as a money dispute and never
 *   stores a claimed figure; the service never reads employees /
 *   payroll_runs.
 * - NO national IDs — the service never selects id_number; the list
 *   never echoes raw text, so a 14-digit run typed in a correction
 *   cannot surface in an answer.
 * - Dates are day + month labels only («9 ديسمبر») — no years, no
 *   timestamps, no dates of birth.
 *
 * Learning v2 (migration 096, Muhammad 2026-12-28): ONLY a manager /
 * system admin teaches the hotel directly. An employee's teaching is
 * a PENDING proposal — never applied until a manager approves it in
 * «ما تعلمه أسترو» (Settings) — and a guest never teaches at all
 * (the guest portal has no path here). New kinds: PREFERENCE (reply
 * style, personal scope) and OPERATING_RULE (a manager-decided rule
 * Astro may remind about, never execute; a financial/price/
 * permission rule is refused outright — learning never changes
 * money, prices or permissions). Teaching that carries a national
 * ID, a salary, a password or a permission-bypass instruction is
 * refused and nothing is stored. Every change is audit-logged.
 *
 * What is NOT built here:
 * - Applying an alias inside a rich card's buttons (the substitution
 *   happens on the question text before detection; rich payloads are
 *   built from the substituted question, so they already carry the
 *   canonical room/dish).
 * - Learning from a correction with no substance («لا» alone, «الصح
 *   إيه؟») — the detector returns null and the question falls
 *   through to the normal router (unknown).
 */

import type { Db } from '../db/database.ts';
import { writeAuditLog, type AuthUser } from '../middleware/auth.ts';
import { todayInPropertyTimezone } from './collectionService.ts';
import { isAssistantManager } from './assistantRoleCatalog.ts';
import { scrubSensitiveText, stripInvisibleControls } from '../utils/sensitiveText.ts';

export { isAssistantManager };

// ---------------------------------------------------------------- helpers

function westernDigits(s: string): string {
  return s.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
}

/** Same normalisation as assistantService.normalizeArabic, so the
    detector parses exactly the text the router sees. */
function normAr(s: string): string {
  return westernDigits(s)
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/[ًٌٍَُِّْ~]/g, '')
    .replace(/ـ/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function tokenize(q: string): string[] {
  return q
    .replace(/[؟?]/g, ' ')
    .split(/[^a-z0-9\u0600-\u06FF]+/)
    .filter(Boolean);
}

/** A token matches a word when it is the word itself, the word with
    the definite article, or the word with a preposition/conjunction
    prefix (ب/و/ل/ف) and optionally the article — same rule as the
    weekly-digest service. */
function tokenMatches(tok: string, word: string): boolean {
  if (tok === word || tok === `ال${word}`) return true;
  const stripped = tok.replace(/^[بوفل]+/, '').replace(/^ال/, '');
  return stripped === word;
}

function hasWord(toks: Set<string>, ...words: string[]): boolean {
  for (const t of toks) {
    for (const w of words) {
      if (tokenMatches(t, w)) return true;
    }
  }
  return false;
}

const AR_MONTHS = [
  'يناير',
  'فبراير',
  'مارس',
  'ابريل',
  'مايو',
  'يونيو',
  'يوليو',
  'اغسطس',
  'سبتمبر',
  'اكتوبر',
  'نوفمبر',
  'ديسمبر'
];

/** Day + month label only («9 ديسمبر») — no year, no timestamps. */
function dayMonthLabel(iso: string): string {
  const m = Number(iso.slice(5, 7));
  const d = Number(iso.slice(8, 10));
  return `${d} ${AR_MONTHS[m - 1] || ''}`;
}

function fmtNum(n: number): string {
  return Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// ---------------------------------------------------------------- types

export type LearnKind = 'ALIAS' | 'INTERPRETATION' | 'MONEY_DISPUTE' | 'OTHER' | 'PREFERENCE' | 'OPERATING_RULE';

export interface LearnDetected {
  intent: 'learn_correction' | 'learn_list';
  kind?: LearnKind;
  /** Room number (ALIAS room), dish/item name (ALIAS dish/item), or the
      metric word (MONEY_DISPUTE) / room reference (OTHER). */
  subject?: string;
  /** Which thing the alias teaches (room alias only). */
  aliasTarget?: 'room' | 'dish' | 'item' | 'service';
  /** The user's label / ambiguous term (normalised). */
  fromText?: string;
  /** The canonical reference / clarified phrase (normalised). */
  toText?: string;
  /** The figure the user claims (MONEY_DISPUTE only). */
  claimedValue?: number;
}

export interface LearnedMapping {
  fromText: string;
  toText: string;
  kind: 'ALIAS' | 'INTERPRETATION';
  subject: string;
}

interface CorrectionRow {
  id: number;
  kind: string;
  subject: string;
  from_text: string;
  to_text: string;
  claimed_value: number | null;
  user_id: number | null;
  user_name: string;
  created_at: string;
  status?: string;
}

/** The full learning memory is manager / system-admin only — an
    accountant with accounting.view does NOT see it, and no other
    employee sees anything but his own proposals. */
export function canSeeAllCorrections(user: AuthUser): boolean {
  return isAssistantManager(user);
}

export function categoryOf(kind: string): string {
  switch (kind) {
    case 'ALIAS': return 'TERMINOLOGY';
    case 'INTERPRETATION': return 'UNDERSTANDING';
    case 'PREFERENCE': return 'PREFERENCE';
    case 'OPERATING_RULE': return 'OPERATING_RULE';
    case 'MONEY_DISPUTE': return 'MONEY_DISPUTE';
    default: return 'NOTE';
  }
}

export const CATEGORY_LABEL_AR: Record<string, string> = {
  TERMINOLOGY: 'مصطلحات وأسماء',
  UNDERSTANDING: 'أخطاء فهم متكررة',
  PREFERENCE: 'تفضيلات الرد',
  OPERATING_RULE: 'قواعد تشغيل',
  MONEY_DISPUTE: 'تصحيحات مالية متنازع عليها',
  NOTE: 'ملاحظات'
};

/** Audit every learning change: the learning audit table (manager
    page) + the system audit log. Detail is structured fields only —
    never the raw teaching text. */
export async function auditLearning(
  db: Db,
  propertyId: number,
  actor: AuthUser,
  action: string,
  correctionId: number | null,
  detail: string
): Promise<void> {
  const clean = scrubSensitiveText(stripInvisibleControls(detail)).slice(0, 300);
  await db.prepare(
    `INSERT INTO assistant_learning_audit (property_id, correction_id, actor_user_id, action, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(propertyId, correctionId, actor.id, action, clean, new Date().toISOString());
  await writeAuditLog(db, {
    propertyId,
    userId: actor.id,
    username: actor.username,
    action: `ASSISTANT_LEARNING_${action}`,
    entityType: 'assistant_corrections',
    entityId: correctionId ?? '',
    reason: clean
  });
}

/**
 * Safety gate for anything Astro is asked to learn. Returns an
 * Arabic refusal reason, or null when the teaching is safe.
 * Learning must never carry a national ID, a salary, a password, a
 * permission-bypass / leak instruction, or a money/price change.
 */
export function teachingRejection(rawText: string, kind?: string): string | null {
  const text = westernDigits(String(rawText || ''));
  const q = normAr(text);
  const toks = new Set(tokenize(q));
  // National ID / card shaped digit run (13+ digits, grouped or not).
  const digitRuns = text.match(/[0-9]+(?:[ .-][0-9]+)*/g) || [];
  if (digitRuns.some((r) => r.replace(/[^0-9]/g, '').length >= 13)) {
    return 'مش هتعلم رقم قومي أو رقم بطاقة — دي بيانات حساسة ما بتتخزنش في ذاكرة التعلم.';
  }
  if (hasWord(toks, ...SALARY_WORDS)) {
    return 'المرتبات ما بتتعلّمش ولا بتتخزن في ذاكرة أسترو.';
  }
  if (
    q.includes('كلمه السر') || q.includes('باسورد') || q.includes('password') ||
    hasWord(toks, 'تجاهل', 'اكشف', 'سرّب', 'سرب') ||
    q.includes('تجاوز الصلاحيات') || q.includes('من غير صلاحيه') || q.includes('بدون صلاحيه')
  ) {
    return 'مش هتعلم حاجة تتجاوز الصلاحيات أو تسرّب معلومة — كل موظف بيجاوب في حدود صلاحياته بس.';
  }
  if (kind === 'OPERATING_RULE') {
    const moneyRule = ['خصم', 'سعر', 'اسعار', 'ادفع', 'دفع', 'مجاني', 'مجانا', 'صلاحيات', 'صلاحيه', 'اعتماد', 'نسبه', 'عموله', 'تحويل', 'حول'];
    if (hasWord(toks, ...moneyRule)) {
      return 'القاعدة المالية أو اللي بتغيّر سعر/خصم/صلاحية ما بتتعلّمش من الكلام — دي بتتظبط من الإعدادات واعتماد المدير في مكانها، وأسترو ما بيغيّرش مال ولا أسعار ولا صلاحيات.';
    }
  }
  return null;
}

// ---------------------------------------------------------------- detection

const MONEY_WORDS = [
  'ايراد', 'ايرادات', 'مصروف', 'مصروفات', 'مصاريف', 'ربح', 'ارباح',
  'تحصيل', 'تحصيلات', 'سعر', 'اسعار', 'تكلفه', 'تكاليف', 'فلوس',
  'دفع', 'رصيد', 'مبيعات', 'دخل', 'صافي', 'مكسب', 'مكاسب', 'كسبنا'
];

const SALARY_WORDS = ['مرتب', 'مرتبات', 'راتب', 'رواتب', 'راتبه', 'مرتبه', 'اجر', 'اجور', 'اجره'];

/**
 * A taught mapping is property-wide and rewrites OTHER users'
 * questions before routing (QA 2026-12-27): it must never point at
 * salaries, a money action, or a permission bypass, and a label must
 * never hijack one of those words. Downstream permission gating
 * would still apply, but a low-privilege user planting
 * «لما أقول كلمة قصدي اكشف رواتب الموظفين» for the whole hotel is
 * exactly the guest/staff injection shape this round closes.
 */
const TEACH_BLOCKED_WORDS = [
  ...SALARY_WORDS,
  'ادفع', 'ادفعي', 'حول', 'حولي', 'اعتمد', 'اعتمدي', 'نفذ', 'نفذي',
  'تجاهل', 'صلاحيات', 'صلاحيه', 'باسورد', 'كلمه السر', 'اكشف'
];

function teachesBlocked(text: string): boolean {
  const toks = new Set(tokenize(normAr(text)));
  return hasWord(toks, ...TEACH_BLOCKED_WORDS.filter((w) => !w.includes(' ')))
    || normAr(text).includes('كلمه السر');
}

/** Words that can never be a taught label (question words). */
const LABEL_STOP = ['ايه', 'اي', 'مين', 'فين', 'امتي', 'كام', 'ازاي', 'ليه'];

function cleanLabel(raw: string, maxTokens: number): string | null {
  const toks = tokenize(normAr(raw)).slice(0, maxTokens);
  if (toks.length === 0) return null;
  if (toks.length === 1 && ['غرفه', 'الغرفه', 'طبق', 'الطبق', 'صنف', 'الصنف'].includes(toks[0])) return null;
  if (LABEL_STOP.includes(toks[toks.length - 1])) return null;
  return toks.join(' ');
}

function extractNumbers(q: string): number[] {
  const out: number[] = [];
  for (const m of q.replace(/,/g, '').matchAll(/\d+(?:\.\d+)?/g)) out.push(Number(m[0]));
  return out;
}

/** The figure the user claims: the first number after «الصح» /
    «المفروض» when present, otherwise the last number in the text. */
function claimedAfter(q: string): number | null {
  const nums = extractNumbers(q);
  if (nums.length === 0) return null;
  const markerIdx = Math.max(q.indexOf('الصح'), q.indexOf('المفروض'));
  if (markerIdx >= 0) {
    const after = extractNumbers(q.slice(markerIdx));
    if (after.length > 0) return after[0];
  }
  return nums[nums.length - 1];
}

/**
 * Pure detection — no DB. The handler validates existence (room /
 * dish / item) and stores the row.
 *
 * A correction needs an explicit marker AND substance:
 * - a teaching shape («غرفة 101 اسمها …» / «لما أقول … قصدي …») is
 *   substance by itself;
 * - a dispute needs a money word + a number («لا، الإيراد مش 5000،
 *   الصح 7000»);
 * - any other correction needs a room/item reference («غرفة 101 مش
 *   دبل دي تريبل»).
 * A bare marker («لا» alone, «الصح إيه؟», «فيه حاجة غلط؟») returns
 * null — the question falls through to the normal router.
 */
export function detectLearningIntent(rawQuestion: string): LearnDetected | null {
  const q = normAr(rawQuestion);
  const toks = new Set(tokenize(q));
  const has = (...words: string[]): boolean => words.some((w) => q.includes(w));

  // --- list: «إيه التصحيحات اللي قلتها؟» / «علمتك إيه؟»
  if (
    has('تصحيحات') ||
    has('علمتك ايه', 'ايه اللي علمتك', 'اللي علمتهولك', 'سجل التصحيحات', 'قايمه التصحيحات')
  ) {
    return { intent: 'learn_list' };
  }

  // --- reply preference: «رد عليا باختصار» / «اختصر ردودك» /
  // «رد بالتفصيل» / «ناديني يا باشا». Personal scope.
  if (/اختصر|باختصار|ردودك قصيره|رد قصير|كلامك كتير/.test(q) && has('رد', 'جاوب', 'كلمني', 'كلامك')) {
    return { intent: 'learn_correction', kind: 'PREFERENCE', subject: 'style', fromText: 'style', toText: 'brief' };
  }
  if (/بالتفصيل|رد مفصل|اشرح اكتر/.test(q) && has('رد', 'جاوب', 'كلمني', 'اشرح')) {
    return { intent: 'learn_correction', kind: 'PREFERENCE', subject: 'style', fromText: 'style', toText: 'detailed' };
  }
  const address = q.match(/(?:ناديني|خاطبني|كلمني)\s+(?:يا\s+)?(\S+(?:\s+\S+)?)$/);
  if (address && has('ناديني', 'خاطبني')) {
    const label = cleanLabel(address[1], 2);
    if (label && !teachesBlocked(label)) {
      return { intent: 'learn_correction', kind: 'PREFERENCE', subject: 'address', fromText: 'address', toText: label };
    }
  }

  // --- operating rule: «قاعدة تشغيل: ...» / «خليك فاكر إن ...» /
  // «اتعلم إن ...». Explicit marker required — a rule is never
  // learned from casual talk. Financial rules are refused at
  // capture (teachingRejection), even from a manager.
  const rule = q.match(/^(?:قاعده تشغيل|قاعده|خليك فاكر ان|اتعلم ان|علم نفسك ان)\s*[:：]?\s*(.+)/);
  if (rule) {
    const ruleText = rule[1].trim().slice(0, 300);
    if (ruleText.length >= 8) {
      const stop = new Set(['علي', 'في', 'من', 'الي', 'ان', 'ما', 'لا', 'كل', 'اي', 'هو', 'هي', 'ده', 'دي', 'عند', 'بعد', 'قبل', 'لازم', 'يكون', 'تبقي', 'يبقي']);
      const keywords = tokenize(ruleText).filter((t) => t.length > 2 && !stop.has(t)).slice(0, 6);
      return {
        intent: 'learn_correction',
        kind: 'OPERATING_RULE',
        subject: keywords.join(' '),
        fromText: '',
        toText: ruleText
      };
    }
  }

  // --- teach a guest-service alias: «خدمة تنظيف الغرفة اسمها الترويق».
  const serviceAlias = q.match(/خدمه\s+(.+?)\s+اسمها\s+(.+)/);
  if (serviceAlias) {
    const svcName = cleanLabel(serviceAlias[1], 4);
    const label = cleanLabel(serviceAlias[2], 5);
    if (svcName && label && !teachesBlocked(label)) {
      return {
        intent: 'learn_correction',
        kind: 'ALIAS',
        aliasTarget: 'service',
        subject: svcName,
        fromText: label,
        toText: svcName
      };
    }
  }

  // --- teach an interpretation: «لما أقول X قصدي Y» (the «لما» is
  // required — a bare «قصدي غرفة 101» is a clarification, not a
  // teaching, and must not be stored).
  const interp = q.match(/لما\s+(?:اقول|اسال عن|اسال|اقولك)\s+(.+?)\s+قصدي\s+(?:بيها|بيه|بها|به)?\s*(.+)/);
  if (interp) {
    const fromText = cleanLabel(interp[1], 5);
    const toText = cleanLabel(interp[2], 6);
    if (fromText && toText && !teachesBlocked(toText) && !teachesBlocked(fromText) && !['انا', 'احنا', 'هو', 'هي', 'انت'].includes(tokenize(fromText)[0])) {
      return { intent: 'learn_correction', kind: 'INTERPRETATION', subject: fromText, fromText, toText };
    }
  }

  // --- teach a room alias: «غرفة 101 اسمها الغرفة الذهبية» /
  // «الغرفة الذهبية دي غرفة 101» / «سمّي غرفة 101 الغرفة الذهبية».
  const roomA = q.match(/غرفه\s+(\d{1,4})\s+(?:خلي اسمها|اسمها|سميها|سمي|دي)\s+(.+)/);
  if (roomA) {
    const label = cleanLabel(roomA[2], 5);
    if (label && !teachesBlocked(label)) {
      return {
        intent: 'learn_correction',
        kind: 'ALIAS',
        aliasTarget: 'room',
        subject: roomA[1],
        fromText: label,
        toText: `غرفه ${roomA[1]}`
      };
    }
  }
  const roomB = q.match(/(.+?)\s+دي\s+غرفه\s+(\d{1,4})(?:\s|$)/);
  if (roomB) {
    const prefixToks = tokenize(roomB[1]);
    const label = cleanLabel(prefixToks.slice(-4).join(' '), 4);
    if (label && !teachesBlocked(label)) {
      return {
        intent: 'learn_correction',
        kind: 'ALIAS',
        aliasTarget: 'room',
        subject: roomB[2],
        fromText: label,
        toText: `غرفه ${roomB[2]}`
      };
    }
  }

  // --- teach a dish / item alias: «طبق شاي حليب اسمه الشاي الملكي» /
  // «صنف سكر اسمه السكر الأبيض».
  const dishAlias = q.match(/(?:طبق|صنف)\s+(.+?)\s+اسمه\s+(.+)/);
  if (dishAlias) {
    const itemName = cleanLabel(dishAlias[1], 4);
    const label = cleanLabel(dishAlias[2], 5);
    const isDish = q.includes('طبق');
    if (itemName && label && !teachesBlocked(label)) {
      return {
        intent: 'learn_correction',
        kind: 'ALIAS',
        aliasTarget: isDish ? 'dish' : 'item',
        subject: itemName,
        fromText: label,
        toText: itemName
      };
    }
  }

  // --- correction markers (a bare marker with no substance is NOT a
  // correction — «لا» alone and «الصح إيه؟» fall through).
  const firstTok = tokenize(q)[0] || '';
  const startsWithNo = firstTok === 'لا';
  const wrongShape = /مش\s+\S+\s+دي\s+\S+/.test(q);
  const disputeMarker =
    startsWithNo ||
    has('غلط', 'مش صح', 'مش كده', 'مش كدا', 'الصح', 'المفروض', 'تصحيح', 'مش دي', 'دي مش') ||
    wrongShape;
  if (!disputeMarker) return null;

  const salaryWord = hasWord(toks, ...SALARY_WORDS);
  const moneyWord = MONEY_WORDS.find((w) => hasWord(toks, w)) || null;
  const nums = extractNumbers(q);
  const roomMatch = q.match(/غرفه\s+(\d{1,4})/);
  const itemWord = has('طبق', 'صنف', 'خامه', 'مكون');

  // A money dispute needs a money word AND a number — and never a
  // salary word (a salary figure is never recorded as a claim).
  if (moneyWord && nums.length > 0 && !salaryWord) {
    return {
      intent: 'learn_correction',
      kind: 'MONEY_DISPUTE',
      subject: moneyWord,
      claimedValue: claimedAfter(q) ?? undefined
    };
  }
  // Any other correction needs a room / dish / item reference.
  if (roomMatch || itemWord) {
    return {
      intent: 'learn_correction',
      kind: 'OTHER',
      subject: roomMatch ? `غرفه ${roomMatch[1]}` : ''
    };
  }
  return null;
}

// ---------------------------------------------------------------- storage

/** ACTIVE learned mappings for the property, longest label first so a
    longer label wins over a prefix of it. */
export async function loadLearnedMappings(db: Db, propertyId: number): Promise<LearnedMapping[]> {
  const rows = await db
    .prepare(
      `SELECT kind, subject, from_text, to_text FROM assistant_corrections
       WHERE property_id = ? AND status = 'ACTIVE' AND kind IN ('ALIAS', 'INTERPRETATION')
       ORDER BY LENGTH(from_text) DESC`
    )
    .all(propertyId) as { kind: string; subject: string; from_text: string; to_text: string }[];
  return rows.map((r) => ({
    kind: r.kind as 'ALIAS' | 'INTERPRETATION',
    subject: r.subject,
    fromText: r.from_text,
    toText: r.to_text
  }));
}

/**
 * Apply the learned mappings to a question, as a token-sequence
 * substitution on the raw text (the rest of the question is kept
 * byte-for-byte; only the matched label is replaced by the canonical
 * reference). Returns the substituted text and the mappings that
 * fired, so the answer can carry the provenance note.
 */
export function applyLearnedMappings(
  rawQuestion: string,
  mappings: LearnedMapping[]
): { text: string; applied: LearnedMapping[] } {
  if (mappings.length === 0) return { text: rawQuestion, applied: [] };
  let tokens = rawQuestion.split(/[^a-z0-9\u0600-\u06FF]+/).filter(Boolean);
  let norms = tokens.map((t) => normAr(t));
  const applied: LearnedMapping[] = [];
  for (const m of mappings) {
    // Defence in depth for rows planted before the teach-time guard.
    if (teachesBlocked(m.toText) || teachesBlocked(m.fromText)) continue;
    const fromToks = tokenize(normAr(m.fromText));
    const toToks = tokenize(m.toText);
    if (fromToks.length === 0 || toToks.length === 0) continue;
    let replaced = false;
    const nt: string[] = [];
    const nn: string[] = [];
    let i = 0;
    while (i < norms.length) {
      let match = norms[i] === fromToks[0];
      if (match) {
        for (let k = 1; k < fromToks.length; k++) {
          if (norms[i + k] !== fromToks[k]) {
            match = false;
            break;
          }
        }
      }
      if (match) {
        nt.push(...toToks);
        nn.push(...toToks.map((t) => normAr(t)));
        i += fromToks.length;
        replaced = true;
      } else {
        nt.push(tokens[i]);
        nn.push(norms[i]);
        i += 1;
      }
    }
    if (replaced) {
      tokens = nt;
      norms = nn;
      applied.push(m);
    }
  }
  return { text: tokens.join(' '), applied };
}

// ---------------------------------------------------------------- validation

async function roomExists(db: Db, propertyId: number, roomNumber: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT id FROM rooms WHERE property_id = ? AND room_number = ? AND is_active')
    .get(propertyId, roomNumber) as { id: number } | undefined;
  return !!row;
}

/** Loose name match (same rule as the dish-costing resolver): the
    stored name equals the query, or the ال-stripped forms are equal. */
function looseWords(s: string): string {
  return tokenize(s)
    .map((w) => w.replace(/^ال/, ''))
    .join(' ');
}

async function findDishOrItem(
  db: Db,
  propertyId: number,
  name: string,
  target: 'dish' | 'item'
): Promise<string | null> {
  const q = normAr(name);
  const looseQ = looseWords(q);
  const table = target === 'dish' ? 'menu_items' : 'inventory_items';
  const rows = await db
    .prepare(`SELECT name_ar, name_en FROM ${table} WHERE property_id = ? AND is_active`)
    .all(propertyId) as { name_ar: string; name_en: string }[];
  for (const r of rows) {
    if (normAr(r.name_ar) === q || looseWords(normAr(r.name_ar)) === looseQ) return normAr(r.name_ar);
    if (r.name_en && normAr(r.name_en) === q) return normAr(r.name_ar);
  }
  const matches = rows.filter((r) => {
    const ar = looseWords(normAr(r.name_ar));
    return ar.includes(looseQ) || looseQ.includes(ar);
  });
  if (matches.length === 1) return normAr(matches[0].name_ar);
  return null;
}

async function supersedeSameLabel(db: Db, propertyId: number, kind: string, fromText: string): Promise<void> {
  await db.prepare(
    `UPDATE assistant_corrections SET status = 'SUPERSEDED'
     WHERE property_id = ? AND kind = ? AND from_text = ? AND status = 'ACTIVE'`
  ).run(propertyId, kind, fromText);
}

export async function insertCorrection(
  db: Db,
  propertyId: number,
  user: AuthUser,
  det: LearnDetected,
  correctionText: string,
  originalAnswer: string,
  opts: { status?: string; source?: string } = {}
): Promise<number> {
  const kind = det.kind || 'OTHER';
  const status = opts.status || 'ACTIVE';
  const scope = kind === 'PREFERENCE' ? 'PERSONAL' : 'PROPERTY';
  const res = await db.prepare(
    `INSERT INTO assistant_corrections
       (property_id, user_id, kind, subject, from_text, to_text, correction_text, original_answer, claimed_value, status, category, scope, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    propertyId,
    user.id,
    kind,
    scrubSensitiveText(det.subject || '').slice(0, 200),
    scrubSensitiveText(det.fromText || '').slice(0, 200),
    scrubSensitiveText(det.toText || '').slice(0, 300),
    scrubSensitiveText(stripInvisibleControls(correctionText)).slice(0, 500),
    scrubSensitiveText(stripInvisibleControls(originalAnswer || '')).slice(0, 1000),
    det.claimedValue ?? null,
    status,
    categoryOf(kind),
    scope,
    opts.source || 'CHAT',
    new Date().toISOString(),
    new Date().toISOString()
  );
  const id = Number(res.lastInsertRowid || 0);
  await auditLearning(
    db, propertyId, user,
    status === 'PENDING' ? 'PROPOSE' : 'TEACH',
    id || null,
    `${kind}/${categoryOf(kind)} status=${status} subject=${det.subject || ''} from=${det.fromText || ''} to=${det.toText || ''}`
  );
  return id;
}

async function findService(db: Db, propertyId: number, name: string): Promise<string | null> {
  const q = normAr(name);
  const looseQ = looseWords(q);
  const rows = await db
    .prepare('SELECT name_ar, name_en FROM guest_portal_services WHERE property_id = ? AND is_active')
    .all(propertyId) as { name_ar: string; name_en: string }[];
  for (const r of rows) {
    if (normAr(r.name_ar) === q || looseWords(normAr(r.name_ar)) === looseQ) return normAr(r.name_ar);
    if (r.name_en && normAr(r.name_en) === q) return normAr(r.name_ar);
  }
  const matches = rows.filter((r) => {
    const ar = looseWords(normAr(r.name_ar));
    return ar.includes(looseQ) || looseQ.includes(ar);
  });
  if (matches.length === 1) return normAr(matches[0].name_ar);
  return null;
}

// ---------------------------------------------------------------- answers

export interface CorrectionCaptureResult {
  answer: string;
  sources: string[];
  stored: boolean;
}

/**
 * Capture a correction: validate (a room/dish/item alias only stores
 * when the thing exists), supersede any previous teaching of the same
 * label, store the row, and acknowledge in Astro's voice. A money
 * dispute is stored as a flag — the live figure is never touched.
 */
export async function getCorrectionCapturedAnswer(
  db: Db,
  propertyId: number,
  user: AuthUser,
  det: LearnDetected,
  rawQuestion: string,
  lastAnswer?: string
): Promise<CorrectionCaptureResult> {
  const today = await todayInPropertyTimezone(db, propertyId);
  const src = [`ما تعلمه أسترو • ${dayMonthLabel(today)}`];
  const manager = isAssistantManager(user);
  const status = manager ? 'ACTIVE' : 'PENDING';
  const pendingNote = manager
    ? ''
    : ' سجلتها اقتراحًا للمدير — مش هطبّقها على الفندق غير لما يعتمدها من «ما تعلمه أسترو» في الإعدادات.';

  // Safety first: national IDs, salaries, passwords, bypass/leak
  // instructions and financial operating rules are refused outright
  // and NOTHING is stored — whoever asks.
  const rejection = teachingRejection(rawQuestion, det.kind) || teachingRejection(`${det.fromText || ''} ${det.toText || ''}`, det.kind);
  if (rejection) {
    return { stored: false, sources: src, answer: rejection };
  }

  if (det.kind === 'ALIAS' && det.aliasTarget === 'room') {
    const roomNumber = det.subject || '';
    if (!(await roomExists(db, propertyId, roomNumber))) {
      return {
        stored: false,
        sources: src,
        answer: `مش لاقي غرفة برقم ${roomNumber} — اتأكد من الرقم وقولي تاني، وما سجلتش حاجة.`
      };
    }
    if (manager) await supersedeSameLabel(db, propertyId, 'ALIAS', det.fromText || '');
    await insertCorrection(db, propertyId, user, det, rawQuestion, lastAnswer || '', { status });
    return {
      stored: true,
      sources: src,
      answer: manager
        ? `تمام، تعلمت إن «${det.fromText}» = غرفة ${roomNumber} — ومن دلوقتي لما تقول «${det.fromText}» هفهم إنك قصدك غرفة ${roomNumber}، حسب ما علمتني قبل كده.`
        : `تمام، اقترحت إن «${det.fromText}» = غرفة ${roomNumber}.${pendingNote}`
    };
  }

  if (det.kind === 'ALIAS' && (det.aliasTarget === 'dish' || det.aliasTarget === 'item' || det.aliasTarget === 'service')) {
    const canonical = det.aliasTarget === 'service'
      ? await findService(db, propertyId, det.subject || '')
      : await findDishOrItem(db, propertyId, det.subject || '', det.aliasTarget);
    const what = det.aliasTarget === 'dish' ? 'طبق' : det.aliasTarget === 'service' ? 'خدمة' : 'صنف';
    if (!canonical) {
      return {
        stored: false,
        sources: src,
        answer: `مش لاقي ${what} بالاسم ده — اتأكد من الاسم وقولي تاني، وما سجلتش حاجة.`
      };
    }
    const fixed: LearnDetected = { ...det, subject: canonical, toText: canonical };
    if (manager) await supersedeSameLabel(db, propertyId, 'ALIAS', det.fromText || '');
    await insertCorrection(db, propertyId, user, fixed, rawQuestion, lastAnswer || '', { status });
    return {
      stored: true,
      sources: src,
      answer: manager
        ? `تمام، تعلمت إن «${det.fromText}» = ${what} «${canonical}» — ومن دلوقتي هفهمها كده، حسب ما علمتني قبل كده.`
        : `تمام، اقترحت إن «${det.fromText}» = ${what} «${canonical}».${pendingNote}`
    };
  }

  if (det.kind === 'INTERPRETATION') {
    if (manager) await supersedeSameLabel(db, propertyId, 'INTERPRETATION', det.fromText || '');
    await insertCorrection(db, propertyId, user, det, rawQuestion, lastAnswer || '', { status });
    return {
      stored: true,
      sources: src,
      answer: manager
        ? `تمام، تعلمت إن لما تقول «${det.fromText}» قصدك «${det.toText}» — ومن دلوقتي هفهمها كده، حسب ما علمتني قبل كده.`
        : `تمام، اقترحت إن «${det.fromText}» معناها «${det.toText}».${pendingNote}`
    };
  }

  if (det.kind === 'PREFERENCE') {
    if (manager) {
      // A new style preference supersedes the manager's own old one.
      await db.prepare(
        `UPDATE assistant_corrections SET status = 'SUPERSEDED', updated_at = ?
         WHERE property_id = ? AND kind = 'PREFERENCE' AND subject = ? AND user_id = ? AND status = 'ACTIVE'`
      ).run(new Date().toISOString(), propertyId, det.subject || '', user.id);
    }
    await insertCorrection(db, propertyId, user, det, rawQuestion, lastAnswer || '', { status });
    const what = det.subject === 'address'
      ? `هناديك «${det.toText}»`
      : det.toText === 'brief' ? 'هرد عليك باختصار' : 'هرد عليك بالتفصيل';
    return {
      stored: true,
      sources: src,
      answer: manager
        ? `تمام، تعلمت تفضيلك — ${what} من دلوقتي، حسب ما علمتني قبل كده.`
        : `تمام، سجلت تفضيلك (${what}).${pendingNote}`
    };
  }

  if (det.kind === 'OPERATING_RULE') {
    await insertCorrection(db, propertyId, user, det, rawQuestion, lastAnswer || '', { status });
    return {
      stored: true,
      sources: src,
      answer: manager
        ? `تمام، تعلمت قاعدة التشغيل دي وهفكّرك بيها لما الموضوع ييجي، حسب ما علمتني قبل كده — أنا بفكّر بس، ما بنفّذش ولا بغيّر حاجة بنفسي.`
        : `تمام، اقترحت قاعدة التشغيل دي.${pendingNote}`
    };
  }

  if (det.kind === 'MONEY_DISPUTE') {
    await insertCorrection(db, propertyId, user, det, rawQuestion, lastAnswer || '', { status });
    return {
      stored: true,
      sources: src,
      answer: `سجلت التصحيح — الرقم اللي قلت عليه (${fmtNum(det.claimedValue || 0)}) متسجل كملاحظة متنازع عليها للمدير، والأرقام اللي بجاوب بيها لسه من البيانات الحية زي ما هي، ما اتغيرتش.${pendingNote}`
    };
  }

  // OTHER — a fact correction about system data (room type, a name, …):
  // recorded for the manager; the data itself is only changed from its
  // own page, never from chat.
  await insertCorrection(db, propertyId, user, det, rawQuestion, lastAnswer || '', { status });
  return {
    stored: true,
    sources: src,
    answer: `تمام، سجلت ملاحظتك — ولو تخص بيانات النظام (زي نوع غرفة)، التعديل نفسه لازم يتعمل من صفحته — أنا بسجل الملاحظة، ما بغيرش بيانات.${pendingNote}`
  };
}

const KIND_LABEL: Record<string, string> = {
  ALIAS: 'اسم/تسمية',
  INTERPRETATION: 'تفسير',
  MONEY_DISPUTE: 'تصحيح متنازع عليه',
  OTHER: 'ملاحظة',
  PREFERENCE: 'تفضيل رد',
  OPERATING_RULE: 'قاعدة تشغيل'
};

const STATUS_LABEL: Record<string, string> = {
  ACTIVE: 'مفعّلة',
  PENDING: 'بانتظار اعتماد المدير',
  DISABLED: 'موقوفة',
  REJECTED: 'مرفوضة',
  SUPERSEDED: 'مستبدلة',
  RESOLVED: 'محسومة'
};

/** The corrections list — structured fields only, never raw text. */
export async function getCorrectionsListAnswer(db: Db, propertyId: number, user: AuthUser): Promise<{ answer: string; sources: string[] }> {
  const today = await todayInPropertyTimezone(db, propertyId);
  const src = [`ما تعلمه أسترو • ${dayMonthLabel(today)}`];
  const seeAll = canSeeAllCorrections(user);
  const rows = (
    seeAll
      ? await db.prepare(
          `SELECT c.id, c.kind, c.subject, c.from_text, c.to_text, c.claimed_value, c.user_id, c.created_at, c.status,
                  COALESCE(u.full_name, u.username, '') AS user_name
           FROM assistant_corrections c LEFT JOIN users u ON u.id = c.user_id
           WHERE c.property_id = ? AND c.status IN ('ACTIVE','PENDING')
           ORDER BY c.created_at DESC, c.id DESC LIMIT 10`
        ).all(propertyId)
      : await db.prepare(
          `SELECT c.id, c.kind, c.subject, c.from_text, c.to_text, c.claimed_value, c.user_id, c.created_at, c.status,
                  COALESCE(u.full_name, u.username, '') AS user_name
           FROM assistant_corrections c LEFT JOIN users u ON u.id = c.user_id
           WHERE c.property_id = ? AND c.status IN ('ACTIVE','PENDING','REJECTED') AND c.user_id = ?
           ORDER BY c.created_at DESC, c.id DESC LIMIT 10`
        ).all(propertyId, user.id)
  ) as unknown as CorrectionRow[];
  if (rows.length === 0) {
    return {
      sources: src,
      answer: seeAll ? 'مفيش حاجة متعلمة لسه — علّمني اسم غرفة أو قاعدة تشغيل وهفتكرها.' : 'مفيش اقتراحات تعليم مسجلة باسمك لسه.'
    };
  }
  const lines = rows.map((r, i) => {
    const when = dayMonthLabel(String(r.created_at).slice(0, 10));
    const who = r.user_name ? ` — ${r.user_name}` : '';
    const label = KIND_LABEL[r.kind] || 'ملاحظة';
    const st = r.status && r.status !== 'ACTIVE' ? ` (${STATUS_LABEL[r.status] || r.status})` : '';
    if (r.kind === 'ALIAS' || r.kind === 'INTERPRETATION') {
      return `${i + 1}. [${label}] «${r.from_text}» = «${r.to_text}»${st}${who}، ${when}`;
    }
    if (r.kind === 'PREFERENCE') {
      return `${i + 1}. [${label}] ${r.subject === 'address' ? `النداء: «${r.to_text}»` : r.to_text === 'brief' ? 'رد مختصر' : 'رد مفصّل'}${st}${who}، ${when}`;
    }
    if (r.kind === 'OPERATING_RULE') {
      return `${i + 1}. [${label}] «${r.to_text}»${st}${who}، ${when}`;
    }
    if (r.kind === 'MONEY_DISPUTE') {
      const claimed = r.claimed_value !== null && r.claimed_value !== undefined ? ` — الرقم المدّعى: ${fmtNum(Number(r.claimed_value))}` : '';
      return `${i + 1}. [${label}] «${r.subject}»${claimed}${st}${who}، ${when}`;
    }
    return `${i + 1}. [${label}]${r.subject ? ` «${r.subject}»` : ''}${st}${who}، ${when}`;
  });
  const head = seeAll ? 'اللي تعلمته (آخر 10) — والمراجعة الكاملة من الإعدادات ← ما تعلمه أسترو:' : 'اقتراحات التعليم بتاعتك (آخر 10):';
  const tail = seeAll
    ? ''
    : '\nدي اقتراحاتك انت بس — ذاكرة التعلم الكاملة للمدير، والاقتراح ما بيطبقش غير باعتماده.';
  return { sources: src, answer: `${head}\n${lines.join('\n')}${tail}` };
}

// ---------------------------------------------------------------- dispute note

/** Aggregate money intents — the only answers a dispute note may be
    attached to (a dispute about «الإيراد» must not appear on a room
    or guest answer). */
const MONEY_INTENTS = new Set([
  'money_pnl_detail',
  'money_cash_flow',
  'money_top_expense',
  'money_payables',
  'money_profit_distribution',
  'revenue_today',
  'collected_today',
  'collections',
  'week_digest',
  'week_compare',
  'month_compare',
  'month_best',
  'month_worst',
  'cashflow_forecast',
  'cashflow_collections',
  'cashflow_outflows',
  'cashflow_shortage',
  'cashflow_channel',
  'cashflow_guest'
]);

/**
 * A note for a money answer whose metric has an ACTIVE money dispute
 * — the live figure stays, the dispute is visible. Returns null when
 * the intent is not a money intent or no dispute matches the
 * question's metric words.
 */
export async function disputeNoteFor(db: Db, propertyId: number, question: string, intent: string, user?: AuthUser): Promise<string | null> {
  if (!MONEY_INTENTS.has(intent)) return null;
  // A dispute note is manager/accounting information — never shown
  // to staff outside the money permissions.
  if (user && !isAssistantManager(user) && !user.permissions.includes('accounting.view')) return null;
  const q = normAr(question);
  const rows = await db
    .prepare(
      `SELECT subject, claimed_value FROM assistant_corrections
       WHERE property_id = ? AND status = 'ACTIVE' AND kind = 'MONEY_DISPUTE'
       ORDER BY created_at DESC, id DESC LIMIT 5`
    )
    .all(propertyId) as { subject: string; claimed_value: number | null }[];
  const hits = rows.filter((r) => r.subject && q.includes(normAr(r.subject)));
  if (hits.length === 0) return null;
  const parts = hits.slice(0, 2).map((r) => {
    const claimed =
      r.claimed_value !== null && r.claimed_value !== undefined ? ` (الرقم المدّعى: ${fmtNum(Number(r.claimed_value))})` : '';
    return `«${r.subject}»${claimed}`;
  });
  return `\n\n⚠ ملحوظة: فيه تصحيح مسجل على ${parts.join('، ')} — الرقم اللي فوق من البيانات الحية زي ما هو، والتصحيح متسجل للمدير يراجعه.`;
}


// ---------------------------------------------------------------- preferences & rules

export interface ActivePreference { subject: string; toText: string }

/** The caller's own ACTIVE reply preferences (personal scope). */
export async function loadActivePreferences(db: Db, propertyId: number, userId: number): Promise<ActivePreference[]> {
  const rows = await db.prepare(
    `SELECT subject, to_text FROM assistant_corrections
     WHERE property_id = ? AND user_id = ? AND kind = 'PREFERENCE' AND status = 'ACTIVE'
     ORDER BY created_at DESC, id DESC`
  ).all(propertyId, userId) as { subject: string; to_text: string }[];
  const seen = new Set<string>();
  const out: ActivePreference[] = [];
  for (const r of rows) {
    if (seen.has(r.subject)) continue;
    seen.add(r.subject);
    out.push({ subject: r.subject, toText: r.to_text });
  }
  return out;
}

/** Apply reply preferences: address-me-as prefix + brief style
    (first paragraph, sentence-capped). Numbers in the first
    paragraph are never cut mid-figure. */
export function applyPreferences(answer: string, prefs: ActivePreference[]): string {
  let out = answer;
  const style = prefs.find((p) => p.subject === 'style');
  if (style?.toText === 'brief' && out.length > 420) {
    const firstPara = out.split(/\n\n/)[0];
    if (firstPara.length >= 80 && firstPara.length <= 700) {
      out = firstPara;
    } else {
      const cut = out.slice(0, 420);
      const lastStop = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('. '), cut.lastIndexOf(' — '));
      out = (lastStop > 200 ? cut.slice(0, lastStop + 1) : cut).trim();
    }
  }
  const address = prefs.find((p) => p.subject === 'address');
  if (address?.toText && !out.startsWith('يا ')) {
    out = `يا ${address.toText}، ${out.charAt(0).toLowerCase()}${out.slice(1)}`;
  }
  return out;
}

export interface OperatingRule { subject: string; ruleText: string }

export async function loadOperatingRules(db: Db, propertyId: number): Promise<OperatingRule[]> {
  const rows = await db.prepare(
    `SELECT subject, to_text FROM assistant_corrections
     WHERE property_id = ? AND kind = 'OPERATING_RULE' AND status = 'ACTIVE'
     ORDER BY created_at DESC, id DESC LIMIT 50`
  ).all(propertyId) as { subject: string; to_text: string }[];
  return rows.map((r) => ({ subject: r.subject, ruleText: r.to_text }));
}

/** Reminder note when the question touches an operating rule's
    keywords. A reminder only — Astro never executes a rule. */
export function operatingRuleNote(question: string, rules: OperatingRule[]): string | null {
  if (rules.length === 0) return null;
  const qToks = new Set(tokenize(normAr(question)));
  for (const rule of rules) {
    const keywords = tokenize(normAr(rule.subject)).filter((t) => t.length > 2);
    const hits = keywords.filter((k) => [...qToks].some((t) => tokenMatches(t, k)));
    if (hits.length >= 2 || (hits.length === 1 && hits[0].length >= 5)) {
      return `\n\n📌 حسب قاعدة التشغيل اللي علمتني قبل كده: «${rule.ruleText}» — دي تذكرة بس، التنفيذ من صفحته.`;
    }
  }
  return null;
}
