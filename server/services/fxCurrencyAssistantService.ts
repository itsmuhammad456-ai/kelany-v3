/**
 * FX / currency + guest exchange — AI assistant (wave-3 item 1).
 *
 * READ-ONLY. The assistant never changes a rate, never sets a manual
 * rate, and never executes an exchange: it answers from the STORED
 * rates only (source + time), warns when a rate is older than the
 * fx_stale_hours setting (default 24h), and REFUSES a conversion or
 * an exchange quote when no stored rate is known — never 1:1.
 *
 * Rules (from the user's standing decisions):
 * - Base currency comes from settings, never assumed EGP; every rate
 *   carries its source and fetch time; a rate older than 24h warns;
 *   payment/exchange with no known rate is refused, never 1:1.
 * - A manual rate override needs the payments.fx_override permission
 *   and stays within a reasonable range of the last known rate — the
 *   assistant never sets one (fx_action is a specific refusal
 *   pointing at the Cash page FX strip).
 * - Each payment freezes the rate it used; later FX updates never
 *   change an old payment — so the assistant quotes, never rewrites.
 * - Gate `cash.view`: manager, accountant and reception may ask
 *   about FX (all hold cash.view); housekeeping may not.
 * - No salaries ever appear here; the service never touches payroll.
 * - Pending money is never counted as paid — it simply never appears
 *   here (FX answers carry rates and quotes only).
 *
 * Detection lives here too (detectFxIntent): the assistant's
 * detectIntent calls it from block 0c0d, BEFORE money_action (rule
 * 0) — «حوّل» IS in MONEY_ACTION_TOKENS, so a conversion question
 * would otherwise be refused as a money action. Room/type words
 * keep room-price questions with 0c7 («سعر الدبل بالدولار») and
 * folio words keep invoice questions with 0c9 — both guards live
 * inside detectFxIntent, and a quoted review text stays with 0c13
 * (the caller checks reviewReplyWord first).
 */

import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { AccountingError } from './accountingService.ts';
import { todayInPropertyTimezone } from './collectionService.ts';
import {
  getActiveCurrencies,
  getBaseCurrency,
  getFxStaleHours,
  getStoredRateDetail,
  rateAgeHours
} from './fxService.ts';
import {
  resolveExchangeContainers,
  type ExchangeDirection
} from './currencyExchangeService.ts';
import { getPortionBalance } from './cashContainerService.ts';
import { roundMoney } from '../utils/crypto.ts';


/* ------------------------------------------------------------------ */
/* types                                                               */
/* ------------------------------------------------------------------ */

export type FxSection = 'rate' | 'convert' | 'currencies' | 'exchange';

export interface FxRateRow {
  code: string;
  nameAr: string;
  /** Rate vs the base currency (1 <code> = rate <base>), or null when unknown. */
  rate: number | null;
  source: string;
  fetchedAt: string;
  /** Pre-formatted age label («منذ 3 ساعات» / «منذ يومين») — the client shows it as-is. */
  ageLabel: string;
  stale: boolean;
  staleHours: number | null;
  isManual: boolean;
  known: boolean;
  isBase: boolean;
}

export interface FxRich {
  kind: 'fx';
  section: FxSection;
  baseCurrency: string;
  fromCurrency: string | null;
  toCurrency: string | null;
  /** Resolved stored rate (1 from = rate to), or null when unknown. */
  rate: number | null;
  rateSource: string;
  rateFetchedAt: string;
  /** Pre-formatted age label for the rate. */
  rateAgeLabel: string;
  stale: boolean;
  staleHours: number | null;
  isManual: boolean;
  /** True when the rate was built cross-currency through the base (from → base → to). */
  cross: boolean;
  /** Amount the question named (convert / exchange), or null. */
  amount: number | null;
  /** Converted amount (convert: in `to`; exchange FOREIGN_TO_BASE: in base). */
  convertedAmount: number | null;
  /** Currencies list (currencies section only). */
  rows: FxRateRow[];
  direction: ExchangeDirection | null;
  /** Front-desk drawer note for an exchange quote (sufficiency / missing container). */
  drawerNote: string;
  unknown: boolean;
}

export interface FxAnswer {
  answer: string;
  rich: FxRich | null;
  sources: string[];
}

/** What detectFxIntent parsed from the question (direction is decided
 * in the service, which knows the base currency from settings). */
export interface FxDetected {
  intent: 'fx_rate' | 'fx_convert' | 'fx_currencies' | 'fx_exchange' | 'fx_action';
  fxFromCurrency?: string;
  fxToCurrency?: string;
  fxAmount?: number;
}

/* ------------------------------------------------------------------ */
/* gates                                                               */
/* ------------------------------------------------------------------ */

/** FX questions — same gate the Cash page FX strip is read under:
 * manager / accountant / reception all hold `cash.view`;
 * housekeeping does not. */
export function canSeeFx(user: AuthUser): boolean {
  // QA 2026-12-25: migration 069 removed cash.view from RECEPTIONIST
  // (balances stay manager/accountant), but reception collects foreign
  // currency and the top bar shows live FX — rates are not balances.
  // payments.record holders may read rates; nobody gains cash access.
  return user.permissions.includes('cash.view') || user.permissions.includes('payments.record');
}

/* ------------------------------------------------------------------ */
/* currency words + parsing (pure — no DB)                             */
/* ------------------------------------------------------------------ */

/** Currency names the assistant recognises. Order matters: GBP is
 * listed before EGP so «جنيه استرليني» wins over the bare «جنيه»;
 * multi-word forms win over single words through overlap removal.
 * A two-word form («ريال سعودي») is expanded to its four definite-
 * article variants («الريال السعودي» / «ريال السعودي» / «الريال
 * سعودي») — Arabic adjectives usually carry «ال» («الجنيه
 * الإسترليني») and the bare form would never match as a substring. */
function expandFxForms(form: string): string[] {
  const words = form.split(' ');
  if (words.length < 2) return [form];
  const variants: string[] = [];
  for (const a of [words[0], `ال${words[0]}`]) {
    for (const b of [words[1], `ال${words[1]}`]) {
      variants.push(`${a} ${b}`);
    }
  }
  return variants;
}

const FX_WORDS: Array<{ code: string; nameAr: string; forms: string[] }> = [
  { code: 'GBP', nameAr: 'الجنيه الإسترليني', forms: [...expandFxForms('جنيه استرليني'), 'باوند', 'gbp', '£'] },
  { code: 'USD', nameAr: 'الدولار الأمريكي', forms: [...expandFxForms('دولار امريكي'), 'دولار', 'usd', '$'] },
  { code: 'EUR', nameAr: 'اليورو', forms: ['يورو', 'eur', '€'] },
  { code: 'SAR', nameAr: 'الريال السعودي', forms: [...expandFxForms('ريال سعودي'), 'ريال', 'sar'] },
  { code: 'AED', nameAr: 'الدرهم الإماراتي', forms: [...expandFxForms('درهم اماراتي'), 'درهم', 'aed'] },
  { code: 'EGP', nameAr: 'الجنيه المصري', forms: [...expandFxForms('جنيه مصري'), 'جنيه', 'egp'] },
];

/** Arabic display name for a currency code (falls back to the code). */
export function fxCurrencyNameAr(code: string): string {
  return FX_WORDS.find((c) => c.code === code.toUpperCase())?.nameAr ?? code.toUpperCase();
}

interface FxCurrencyMention {
  code: string;
  index: number;
  length: number;
}

/** Every currency mentioned in the normalised question, in order,
 * with overlapping matches resolved in favour of the longer form. */
export function findFxCurrencies(q: string): FxCurrencyMention[] {
  const mentions: FxCurrencyMention[] = [];
  for (const cur of FX_WORDS) {
    for (const form of cur.forms) {
      let from = 0;
      for (;;) {
        const idx = q.indexOf(form, from);
        if (idx < 0) break;
        mentions.push({ code: cur.code, index: idx, length: form.length });
        from = idx + form.length;
      }
    }
  }
  mentions.sort((a, b) => a.index - b.index || b.length - a.length);
  const out: FxCurrencyMention[] = [];
  let lastEnd = -1;
  for (const m of mentions) {
    if (m.index < lastEnd) continue;
    out.push(m);
    lastEnd = m.index + m.length;
  }
  return out;
}

/** First number in the normalised question (Eastern digits are
 * already Western by the time normalisation runs), or null. */
export function extractFxAmount(q: string): number | null {
  const m = q.match(/(\d[\d,]*\.?\d*)/);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Detect an FX / currency / guest-exchange question in the normalised
 * question `q` (`rawQuestion` is the un-normalised text, used for the
 * trailing-question check). Returns null when the question is not an
 * FX question — room/type words keep room-price questions with 0c7,
 * folio words keep invoice questions with 0c9. Order inside:
 * action → exchange → convert → rate → currencies.
 */
export function detectFxIntent(q: string, rawQuestion: string): FxDetected | null {
  // Room / room-type words — «سعر الدبل بالدولار» / «سعر الغرفة
  // باليورو» are room-price questions (0c7), not FX questions.
  if (/(غرف[ةه]?|دبل|ديلوكس|قياسي|ستاندرد|جناح|سويت|ملكي)/.test(q)) return null;
  // Folio words — invoice questions stay with 0c9.
  if (q.includes('فاتور') || q.includes('كشف حساب')) return null;

  const mentions = findFxCurrencies(q);
  const hasCurrency = mentions.length > 0;
  const endsWithQuestion = /[؟?]\s*$/.test(rawQuestion.trim());
  const anyQuestionWord = /(مين|كم|كام|ايه|فين|هل|ليه|ازاي|كيف)/.test(q);
  const amount = extractFxAmount(q);
  const amountMatch = q.match(/(\d[\d,]*\.?\d*)/);
  const amountStart = amountMatch?.index ?? -1;
  const amountEnd = amountMatch ? amountStart + amountMatch[0].length : -1;

  // The currency the amount belongs to: the first mention at/after
  // the amount, else the last mention before it, else the first.
  const pickFromTo = (): { from: string | null; to: string | null } => {
    if (mentions.length === 0) return { from: null, to: null };
    let fromIdx = 0;
    if (amount !== null && amountEnd >= 0) {
      const after = mentions.findIndex((m) => m.index >= amountEnd);
      if (after >= 0) fromIdx = after;
      else {
        const before = [...mentions].reverse().find((m) => m.index < amountStart);
        fromIdx = before ? mentions.indexOf(before) : 0;
      }
    }
    const from = mentions[fromIdx].code;
    const to = mentions[fromIdx + 1]?.code ?? null;
    return { from, to };
  };

  // ACTION — a bare imperative to change/refresh a rate: «غيّر سعر
  // الدولار» / «حدّث أسعار الصرف» / «ثبّت سعر الدولار». A question
  // word anywhere or a trailing ؟ makes it a question, not an action.
  // No currency word is needed here: «حدّث أسعار الصرف» names none.
  const changeVerb = /(?:^|[\s؟?و])(غير|غيري|حدث|حدثي|عدل|عدلي|ثبت|ثبتي|ظبط|ظبطي|ارفع|ارفعي|خفض|خفضي|حدد|حددي|اعمل|اعملي|زود|زودي|قلل|قللي|نزل|نزلي)(?:[\s؟?]|$)/.test(q);
  const rateWord = q.includes('سعر') || q.includes('اسعار') || q.includes('صرف');
  if (!endsWithQuestion && !anyQuestionWord && changeVerb && rateWord) {
    return { intent: 'fx_action' };
  }

  // EXCHANGE — a guest wants to swap cash at the front desk: «الضيف
  // عايز يبدّل 200 دولار» / «اصرف 200 دولار» / «عايز أبدّل 2000
  // جنيه لدولار». «صرف» alone only counts with an amount and no
  // question word («صرف الدولار كام؟» is a rate question).
  const exchangeVerb =
    q.includes('بدل') ||
    q.includes('صراف') ||
    (q.includes('صرف') && amount !== null && !anyQuestionWord);
  if (exchangeVerb && hasCurrency) {
    const { from, to } = pickFromTo();
    return { intent: 'fx_exchange', fxFromCurrency: from ?? undefined, fxToCurrency: to ?? undefined, fxAmount: amount ?? undefined };
  }

  // CONVERT — «حوّل 100 دولار لكام جنيه؟» / «100 دولار كام جنيه؟» /
  // «حوّل دولار لجنيه؟» (no amount → the service asks for it). A
  // bare imperative that MOVES money somewhere («حول 500 جنيه من
  // خزينة الاستقبال للخزينة الرئيسية» / «حوّل 500 جنيه للبوفيه»)
  // is a money TRANSFER order, not a conversion — it names one
  // currency and a destination (cashbox / buffet / room / person /
  // bank), no target currency and no question word — so it falls
  // through to money_action (rule 0) instead of answering a
  // conversion. A conversion names its target currency, or is
  // phrased as a question (كام/كم/؟).
  const convertVerb = q.includes('حول') || q.includes('بيساوي') || q.includes('يساوي') || q.includes('=');
  const askHowMuch = q.includes('كام') || q.includes('كم') || q.includes('بكام');
  if (hasCurrency && (convertVerb || (mentions.length >= 2 && askHowMuch) || (amount !== null && mentions.length >= 2))) {
    const { from, to } = pickFromTo();
    const transferWord = /(خزين|صندوق|درج|بوفيه|ضيف|مورد|بنك|حساب|موظف|شريك)/.test(q);
    if (!anyQuestionWord && !endsWithQuestion && mentions.length < 2 && transferWord) return null;
    return { intent: 'fx_convert', fxFromCurrency: from ?? undefined, fxToCurrency: to ?? undefined, fxAmount: amount ?? undefined };
  }

  // RATE — «سعر الدولار كام النهاردة؟» / «اليورو بكام؟» / «الدولار
  // وصل كام؟» / «سعر الدولار باليورو؟».
  const rateQuestionWord =
    q.includes('سعر') || q.includes('صرف') || q.includes('بكام') || q.includes('كام') || q.includes('كم') || q.includes('وصل') || q.includes('بقي');
  if (hasCurrency && rateQuestionWord) {
    const { from, to } = pickFromTo();
    return { intent: 'fx_rate', fxFromCurrency: from ?? undefined, fxToCurrency: to ?? undefined };
  }

  // CURRENCIES — «إيه عملات الفندق؟» / «سعر الصرف كام؟» (no currency
  // named → the whole list).
  if (q.includes('عملات') || q.includes('عمله الفندق') || (q.includes('سعر الصرف') && !hasCurrency)) {
    return { intent: 'fx_currencies' };
  }

  return null;
}

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

/** Same shape as assistantService fmtMoney («5,400.00 EGP»). */
function fmtFxMoney(n: number, currency: string): string {
  const v = Number(n || 0);
  return `${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

/** Rate display: 2 decimals at/above 1 («54.00»), 4 below («0.0185»). */
export function formatFxRate(rate: number): string {
  return rate >= 1 ? rate.toFixed(2) : rate.toFixed(4);
}

/** Arabic age label for a rate («منذ 3 ساعات» / «منذ يومين»). */
export function formatFxAgeAr(hours: number | null): string {
  if (hours === null) return 'غير معروف';
  if (hours < 1) {
    const m = Math.max(1, Math.round(hours * 60));
    return m === 1 ? 'منذ دقيقة' : m === 2 ? 'منذ دقيقتين' : m <= 10 ? `منذ ${m} دقائق` : `منذ ${m} دقيقة`;
  }
  if (hours < 24) {
    const h = Math.round(hours);
    return h === 1 ? 'منذ ساعة' : h === 2 ? 'منذ ساعتين' : h <= 10 ? `منذ ${h} ساعات` : `منذ ${h} ساعة`;
  }
  const d = Math.floor(hours / 24);
  return d === 1 ? 'منذ يوم' : d === 2 ? 'منذ يومين' : d <= 10 ? `منذ ${d} أيام` : `منذ ${d} يوم`;
}

interface ResolvedFxRate {
  rate: number | null;
  source: string;
  fetchedAt: string;
  stale: boolean;
  staleHours: number | null;
  isManual: boolean;
  cross: boolean;
}

/**
 * Resolve a STORED rate only — never a live fetch, never a guess.
 * Direct row first (with the reverse-row inversion), then a cross
 * rate through the base currency (from → base → to). Returns
 * rate null when nothing stored is known.
 */
export async function resolveFxRate(db: Db, propertyId: number, from: string, to: string): Promise<ResolvedFxRate> {
  const staleLimit = await getFxStaleHours(db, propertyId);
  if (from.toUpperCase() === to.toUpperCase()) {
    return { rate: 1, source: '', fetchedAt: '', stale: false, staleHours: 0, isManual: false, cross: false };
  }
  const direct = await getStoredRateDetail(db, propertyId, from, to);
  if (direct) {
    const age = rateAgeHours(direct.fetchedAt);
    return {
      rate: direct.rate,
      source: direct.source,
      fetchedAt: direct.fetchedAt,
      stale: age > staleLimit,
      staleHours: age,
      isManual: direct.isManual,
      cross: false
    };
  }
  const base = await getBaseCurrency(db, propertyId);
  if (from.toUpperCase() !== base.toUpperCase() && to.toUpperCase() !== base.toUpperCase()) {
    const leg1 = await getStoredRateDetail(db, propertyId, from, base);
    const leg2 = await getStoredRateDetail(db, propertyId, base, to);
    if (leg1 && leg2) {
      const age1 = rateAgeHours(leg1.fetchedAt);
      const age2 = rateAgeHours(leg2.fetchedAt);
      const older = age1 >= age2 ? leg1 : leg2;
      const age = Math.max(age1, age2);
      return {
        rate: leg1.rate * leg2.rate,
        source: `${leg1.source} + ${leg2.source}`,
        fetchedAt: older.fetchedAt,
        stale: age > staleLimit,
        staleHours: age,
        isManual: leg1.isManual || leg2.isManual,
        cross: true
      };
    }
  }
  return { rate: null, source: '', fetchedAt: '', stale: false, staleHours: null, isManual: false, cross: false };
}

/** The stale-rate warning line (shared by rate / convert / exchange). */
function staleWarning(resolved: ResolvedFxRate, staleLimit: number): string {
  if (!resolved.stale) return '';
  return `\n⚠️ تحذير: السعر ده قديم — آخر تحديث ${formatFxAgeAr(resolved.staleHours)}، والحد المسموح في الإعدادات ${staleLimit} ساعة. حدّث الأسعار من صفحة الخزنة (شريط أسعار الصرف) قبل ما تعتمد عليه في دفع أو صرافة.`;
}

async function baseRich(db: Db, propertyId: number, section: FxSection): Promise<Omit<FxRich, 'fromCurrency' | 'toCurrency' | 'rate' | 'rateSource' | 'rateFetchedAt' | 'rateAgeLabel' | 'stale' | 'staleHours' | 'isManual' | 'cross' | 'amount' | 'convertedAmount' | 'rows' | 'direction' | 'drawerNote' | 'unknown'>> {
  return { kind: 'fx', section, baseCurrency: await getBaseCurrency(db, propertyId) };
}

async function sourcesFor(db: Db, propertyId: number): Promise<string[]> {
  return [`أسعار الصرف • ${await todayInPropertyTimezone(db, propertyId)}`];
}

/* ------------------------------------------------------------------ */
/* answers                                                             */
/* ------------------------------------------------------------------ */

/** «سعر الدولار كام النهاردة؟» — stored rate + source + time. */
export async function getFxRateAnswer(
  db: Db,
  user: AuthUser,
  opts: { from?: string; to?: string }
): Promise<FxAnswer> {
  const pid = user.propertyId;
  const base = await getBaseCurrency(db, pid);
  const from = (opts.from || base).toUpperCase();
  const to = (opts.to || base).toUpperCase();
  const staleLimit = await getFxStaleHours(db, pid);
  const resolved = await resolveFxRate(db, pid, from, to);
  const sources = await sourcesFor(db, pid);
  const common = await baseRich(db, pid, 'rate');

  if (from === to) {
    const answer =
      from === base
        ? `«${fxCurrencyNameAr(from)} (${from})» هي العملة الأساسية للفندق — 1 ${from} = 1 ${from} دائمًا، مفيش سعر صرف ليها.`
        : `1 ${from} = 1 ${to} — نفس العملة، مفيش تحويل.`;
    return {
      answer,
      sources,
      rich: { ...common, fromCurrency: from, toCurrency: to, rate: 1, rateSource: '', rateFetchedAt: '', rateAgeLabel: '', stale: false, staleHours: 0, isManual: false, cross: false, amount: null, convertedAmount: null, rows: [], direction: null, drawerNote: '', unknown: false }
    };
  }

  if (resolved.rate === null) {
    return {
      answer: `مفيش سعر صرف مخزّن معروف من ${fxCurrencyNameAr(from)} (${from}) إلى ${fxCurrencyNameAr(to)} (${to}). لازم تحدّث أسعار الصرف من صفحة الخزنة الأول (شريط أسعار الصرف — زر التحديث)، وبعدها اسألني تاني. أنا مش بستخدم 1:1 أبدًا من غير سعر معروف.`,
      sources,
      rich: { ...common, fromCurrency: from, toCurrency: to, rate: null, rateSource: '', rateFetchedAt: '', rateAgeLabel: '', stale: false, staleHours: null, isManual: false, cross: false, amount: null, convertedAmount: null, rows: [], direction: null, drawerNote: '', unknown: true }
    };
  }

  const crossNote = resolved.cross ? ` (سعر متقاطع عبر ${base})` : '';
  const manualNote = resolved.isManual ? ' (سعر يدوي)' : '';
  const answer =
    `1 ${from} = ${formatFxRate(resolved.rate)} ${to} — ${fxCurrencyNameAr(from)} مقابل ${fxCurrencyNameAr(to)}.${crossNote}` +
    `\nالمصدر: ${resolved.source}${manualNote} — ${formatFxAgeAr(resolved.staleHours)}.` +
    staleWarning(resolved, staleLimit);
  return {
    answer,
    sources,
    rich: { ...common, fromCurrency: from, toCurrency: to, rate: resolved.rate, rateSource: resolved.source, rateFetchedAt: resolved.fetchedAt, rateAgeLabel: formatFxAgeAr(resolved.staleHours), stale: resolved.stale, staleHours: resolved.staleHours, isManual: resolved.isManual, cross: resolved.cross, amount: null, convertedAmount: null, rows: [], direction: null, drawerNote: '', unknown: false }
  };
}

/** «حوّل 100 دولار لكام جنيه؟» — stored rate only; refuses instead
 * of 1:1 when no rate is known. */
export async function getFxConvertAnswer(
  db: Db,
  user: AuthUser,
  opts: { amount?: number; from?: string; to?: string }
): Promise<FxAnswer> {
  const pid = user.propertyId;
  const base = await getBaseCurrency(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = await baseRich(db, pid, 'convert');
  const emptyRich = (fromCurrency: string | null, toCurrency: string | null): FxRich => ({
    ...common, fromCurrency, toCurrency, rate: null, rateSource: '', rateFetchedAt: '', rateAgeLabel: '', stale: false, staleHours: null, isManual: false, cross: false, amount: opts.amount ?? null, convertedAmount: null, rows: [], direction: null, drawerNote: '', unknown: false
  });

  if (opts.amount === undefined || opts.amount === null) {
    return {
      answer: 'حوّل كام؟ قولي المبلغ — مثلًا «حوّل 100 دولار لكام جنيه؟».',
      sources,
      rich: emptyRich(opts.from ? opts.from.toUpperCase() : null, opts.to ? opts.to.toUpperCase() : null)
    };
  }
  if (!opts.from) {
    return {
      answer: 'حوّل من أي عملة؟ قولي العملة والمبلغ — مثلًا «حوّل 100 دولار لكام جنيه؟».',
      sources,
      rich: emptyRich(null, opts.to ? opts.to.toUpperCase() : null)
    };
  }
  const from = opts.from.toUpperCase();
  const to = (opts.to || base).toUpperCase();
  if (from === to) {
    return {
      answer: `حوّلها لأي عملة؟ «${fmtFxMoney(opts.amount, from)}» أصلًا ${fxCurrencyNameAr(from)} — قولي العملة اللي عايز تحوّل ليها.`,
      sources,
      rich: emptyRich(from, to)
    };
  }
  const staleLimit = await getFxStaleHours(db, pid);
  const resolved = await resolveFxRate(db, pid, from, to);
  if (resolved.rate === null) {
    return {
      answer: `مفيش سعر صرف مخزّن معروف من ${fxCurrencyNameAr(from)} (${from}) إلى ${fxCurrencyNameAr(to)} (${to}) — مش هقدر أحوّل ${fmtFxMoney(opts.amount, from)}. حدّث أسعار الصرف من صفحة الخزنة الأول (شريط أسعار الصرف — زر التحديث)، وبعدها اسألني تاني. أنا مش بستخدم 1:1 أبدًا من غير سعر معروف.`,
      sources,
      rich: { ...emptyRich(from, to), unknown: true }
    };
  }
  const converted = roundMoney(opts.amount * resolved.rate);
  const crossNote = resolved.cross ? ` (سعر متقاطع عبر ${base})` : '';
  const manualNote = resolved.isManual ? ' (سعر يدوي)' : '';
  const answer =
    `${fmtFxMoney(opts.amount, from)} = ${fmtFxMoney(converted, to)}${crossNote}` +
    `\nبسعر 1 ${from} = ${formatFxRate(resolved.rate)} ${to} — المصدر: ${resolved.source}${manualNote} — ${formatFxAgeAr(resolved.staleHours)}.` +
    staleWarning(resolved, staleLimit);
  return {
    answer,
    sources,
    rich: { ...common, fromCurrency: from, toCurrency: to, rate: resolved.rate, rateSource: resolved.source, rateFetchedAt: resolved.fetchedAt, rateAgeLabel: formatFxAgeAr(resolved.staleHours), stale: resolved.stale, staleHours: resolved.staleHours, isManual: resolved.isManual, cross: resolved.cross, amount: opts.amount, convertedAmount: converted, rows: [], direction: null, drawerNote: '', unknown: false }
  };
}

/** «إيه عملات الفندق؟» — configured currencies + their stored rates. */
export async function getFxCurrenciesAnswer(db: Db, user: AuthUser): Promise<FxAnswer> {
  const pid = user.propertyId;
  const base = await getBaseCurrency(db, pid);
  const staleLimit = await getFxStaleHours(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = await baseRich(db, pid, 'currencies');

  const rows: FxRateRow[] = await Promise.all((await getActiveCurrencies(db, pid)).map(async (code) => {
    const c = code.toUpperCase();
    if (c === base.toUpperCase()) {
      return { code: c, nameAr: fxCurrencyNameAr(c), rate: 1, source: 'العملة الأساسية', fetchedAt: '', ageLabel: '', stale: false, staleHours: 0, isManual: false, known: true, isBase: true };
    }
    const resolved = await resolveFxRate(db, pid, c, base);
    return {
      code: c,
      nameAr: fxCurrencyNameAr(c),
      rate: resolved.rate,
      source: resolved.source,
      fetchedAt: resolved.fetchedAt,
      ageLabel: resolved.rate === null ? '' : formatFxAgeAr(resolved.staleHours),
      stale: resolved.stale,
      staleHours: resolved.staleHours,
      isManual: resolved.isManual,
      known: resolved.rate !== null,
      isBase: false
    };
  }));

  const lines = rows.map((r) => {
    if (r.isBase) return `• ${r.nameAr} (${r.code}): العملة الأساسية للفندق`;
    if (!r.known || r.rate === null) return `• ${r.nameAr} (${r.code}): مفيش سعر مخزّن معروف — حدّث الأسعار من صفحة الخزنة`;
    const staleMark = r.stale ? ' — ⚠️ سعر قديم' : '';
    const manualMark = r.isManual ? ' (سعر يدوي)' : '';
    return `• ${r.nameAr} (${r.code}): 1 = ${formatFxRate(r.rate)} ${base} — المصدر: ${r.source}${manualMark} — ${r.ageLabel}${staleMark}`;
  });
  const staleCount = rows.filter((r) => r.stale && !r.isBase).length;
  const staleLine =
    staleCount > 0
      ? `\n⚠️ تحذير: ${staleCount === 1 ? 'عملة واحدة سعرها قديم' : `${staleCount} عملات سعرها قديم`} — آخر تحديث أقدم من ${staleLimit} ساعة. حدّث الأسعار من صفحة الخزنة (شريط أسعار الصرف) قبل ما تعتمد عليها في دفع أو صرافة.`
      : '';
  const answer = `عملات الفندق (العملة الأساسية: ${fxCurrencyNameAr(base)} (${base})):\n${lines.join('\n')}${staleLine}`;
  return {
    answer,
    sources,
    rich: { ...common, fromCurrency: null, toCurrency: base, rate: null, rateSource: '', rateFetchedAt: '', rateAgeLabel: '', stale: staleCount > 0, staleHours: null, isManual: false, cross: false, amount: null, convertedAmount: null, rows, direction: null, drawerNote: '', unknown: false }
  };
}

/**
 * «الضيف عايز يبدّل 200 دولار» — guest-exchange QUOTE at the stored
 * rate, per the existing exchange rule (front-desk drawer CB-FD,
 * frozen quoted amounts, FX gain/loss to 4910/5910). READ-ONLY: the
 * exchange itself happens from the Exchange page — the assistant
 * only quotes and checks whether the drawer can cover the payout.
 */
export async function getFxExchangeAnswer(
  db: Db,
  user: AuthUser,
  opts: { amount?: number; fromCurrency?: string; toCurrency?: string }
): Promise<FxAnswer> {
  const pid = user.propertyId;
  const base = await getBaseCurrency(db, pid);
  const staleLimit = await getFxStaleHours(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = await baseRich(db, pid, 'exchange');
  const emptyRich = (foreign: string | null, direction: ExchangeDirection | null): FxRich => ({
    ...common, fromCurrency: foreign, toCurrency: base, rate: null, rateSource: '', rateFetchedAt: '', rateAgeLabel: '', stale: false, staleHours: null, isManual: false, cross: false, amount: opts.amount ?? null, convertedAmount: null, rows: [], direction, drawerNote: '', unknown: false
  });

  if (!opts.fromCurrency) {
    return {
      answer: 'بدّل أي عملة؟ قولي العملة والمبلغ — مثلًا «الضيف عايز يبدّل 200 دولار».',
      sources,
      rich: emptyRich(null, null)
    };
  }
  if (opts.amount === undefined || opts.amount === null) {
    return {
      answer: `الضيف عايز يبدّل كام ${fxCurrencyNameAr(opts.fromCurrency)}؟ قولي المبلغ — مثلًا «يبدّل 200 دولار».`,
      sources,
      rich: emptyRich(opts.fromCurrency.toUpperCase(), null)
    };
  }

  // Direction: an amount in the base currency with a foreign target
  // is BASE_TO_FOREIGN («يبدّل 2000 جنيه لدولار»); anything else is
  // FOREIGN_TO_BASE («يبدّل 200 دولار»).
  const fromCode = opts.fromCurrency.toUpperCase();
  const toCode = opts.toCurrency ? opts.toCurrency.toUpperCase() : null;
  const direction: ExchangeDirection =
    fromCode === base.toUpperCase() && toCode && toCode !== base.toUpperCase() ? 'BASE_TO_FOREIGN' : 'FOREIGN_TO_BASE';
  const foreign = direction === 'BASE_TO_FOREIGN' ? (toCode as string) : fromCode;
  const resolved = await resolveFxRate(db, pid, foreign, base);

  if (resolved.rate === null) {
    return {
      answer: `مفيش سعر صرف مخزّن معروف من ${fxCurrencyNameAr(foreign)} (${foreign}) إلى ${fxCurrencyNameAr(base)} (${base}) — مش هقدر أحسب الصرافة. حدّث أسعار الصرف من صفحة الخزنة الأول (شريط أسعار الصرف — زر التحديث)، وبعدها اسألني تاني. أنا مش بستخدم 1:1 أبدًا من غير سعر معروف.`,
      sources,
      rich: { ...emptyRich(foreign, direction), unknown: true }
    };
  }

  const rate = resolved.rate;
  const foreignAmount = direction === 'FOREIGN_TO_BASE' ? opts.amount : roundMoney(opts.amount / rate);
  const baseAmount = direction === 'FOREIGN_TO_BASE' ? roundMoney(opts.amount * rate) : opts.amount;
  const manualNote = resolved.isManual ? ' (سعر يدوي)' : '';

  // Drawer check — the same containers the Exchange page uses
  // (resolveExchangeContainers): can the front-desk drawer cover the
  // payout in the currency the hotel hands over?
  let drawerNote = '';
  try {
    const containers = await resolveExchangeContainers(db, pid, foreign);
    const giveContainer = direction === 'FOREIGN_TO_BASE' ? containers.baseContainer : containers.foreignContainer;
    const giveCurrency = direction === 'FOREIGN_TO_BASE' ? base : foreign;
    const giveAmount = direction === 'FOREIGN_TO_BASE' ? baseAmount : foreignAmount;
    const portion = await getPortionBalance(db, pid, giveContainer.id, containers.fdBoxId);
    drawerNote =
      portion >= giveAmount
        ? `الدرج (${containers.fdBoxNameAr || 'الاستقبال'}) فيه ${fmtFxMoney(portion, giveCurrency)} — يكفي المبلغ ده.`
        : `⚠️ الدرج (${containers.fdBoxNameAr || 'الاستقبال'}) فيه ${fmtFxMoney(portion, giveCurrency)} بس — والمبلغ المطلوب ${fmtFxMoney(giveAmount, giveCurrency)} — مش هيكفي، لازم تزود الدرج الأول أو تقلل المبلغ.`;
  } catch (e) {
    drawerNote =
      e instanceof AccountingError
        ? e.message
        : 'تعذّر التحقق من رصيد الدرج — راجع صفحة الخزنة قبل الصرافة.';
  }

  const quoteLine =
    direction === 'FOREIGN_TO_BASE'
      ? `لو الضيف يبدّل ${fmtFxMoney(opts.amount, foreign)}، هياخد ${fmtFxMoney(baseAmount, base)}`
      : `لو الضيف يبدّل ${fmtFxMoney(opts.amount, base)}، هياخد ${fmtFxMoney(foreignAmount, foreign)}`;
  const answer =
    `${quoteLine} (بسعر 1 ${foreign} = ${formatFxRate(rate)} ${base} — المصدر: ${resolved.source}${manualNote} — ${formatFxAgeAr(resolved.staleHours)}).` +
    `\n${drawerNote}` +
    staleWarning(resolved, staleLimit) +
    `\nالصرافة نفسها بتتعمل من صفحة الاستقبال (الصرافة) — أنا بحسب بس، مش بنفّذ ولا بحرّك مال.`;
  return {
    answer,
    sources,
    rich: { ...common, fromCurrency: foreign, toCurrency: base, rate, rateSource: resolved.source, rateFetchedAt: resolved.fetchedAt, rateAgeLabel: formatFxAgeAr(resolved.staleHours), stale: resolved.stale, staleHours: resolved.staleHours, isManual: resolved.isManual, cross: resolved.cross, amount: opts.amount, convertedAmount: direction === 'FOREIGN_TO_BASE' ? baseAmount : foreignAmount, rows: [], direction, drawerNote, unknown: false }
  };
}
