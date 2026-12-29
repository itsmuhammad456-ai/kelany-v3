import type { Db } from '../db/database.ts';
import { AccountingError } from './accountingService.ts';

/**
 * Payment methods ↔ containers (Muhammad, 2026-12-29).
 *
 * «خالي طريقة الاساسية سداد دايما وبعدين الفليو وهكذا… لاندري وحاوية
 * تحصيل دي مرتبطه بطريقة دفع ومش تجيب عملات مش موجود عندك ليه حاوية
 * غير لم تتعمل صراحتا… تحويل البنكي والانستا باي دي طريقة واحده
 * ومعنديش شيك… عندي ماكينة فوري… المحفظة الاكترونية… لو عندي اكتر
 * من محفظة مفروض هنا يختار بس لو مرتبطه… الخزنة الرئيسيه دي تجميع
 * كل الخزن المرتبطة».
 *
 * Model: a payment METHOD is what reception taps (سداد نقدي first and
 * default, then على الفوليو, then تحويل بنكي / إنستاباي as ONE method,
 * فوري, محفظة إلكترونية, بطاقة, آجل شركات). Each method is explicitly
 * linked to the containers it may collect into, per department. A
 * currency appears only when an active container in that currency is
 * linked to the method+department — creating such a container is an
 * explicit manager decision. There is no CHEQUE method. The main treasury (CB-MAIN) is an aggregate
 * of the linked safes, never a collection container reception picks:
 * cash lands in the department's own portion, and the aggregate only
 * reflects it — one movement, counted once.
 *
 * Hierarchy (migration 100, 2026-12-29): CB-MAIN is the mother safe
 * for DISPLAY/aggregation only; department safes sit inside it and
 * hold method+currency containers (portions). The employee picks a
 * method and a currency ONLY — never a container and never «النقدية
 * المشتركة» (renamed «نقدي مصري»). The one extra choice is which
 * bank account / which e-wallet, only when two or more are linked
 * for the same method+currency+department. InstaPay is not a
 * container: BANK_INSTAPAY collects into the bank account that
 * carries InstaPay (EGP), USD transfers into the Booking USD bank
 * account, a single Etisalat wallet is automatic, Fawry is its own
 * method/container, and only EGP/USD ever appear (a currency with
 * no linked container — EUR, SAR, … — never collects).
 */

export type PaymentMethodRow = {
  id: number; property_id: number; code: string; name_ar: string;
  sort_order: number; is_active: number | boolean; is_default: number | boolean;
  needs_container: number | boolean;
};

export const DEPARTMENTS = ['FRONT_DESK', 'FB', 'LAUNDRY', 'TOURS', 'GENERAL'] as const;

/** The only currencies that may ever collect (migration 100). */
export const PAYMENT_CURRENCIES = ['EGP', 'USD'] as const;

/** Methods whose linked accounts the employee may have to choose between. */
export const CHOICE_METHODS = ['BANK_INSTAPAY', 'WALLET'] as const;

/** Container kinds each known method may collect into. INSTAPAY is
 *  deliberately absent: InstaPay money lands in the bank account. */
export const METHOD_CONTAINER_KINDS: Record<string, string[]> = {
  CASH: ['CASH'],
  BANK_INSTAPAY: ['BANK'],
  FAWRY: ['FAWRY'],
  WALLET: ['WALLET'],
  CARD: ['OTHER'],
};

export type PaymentChoice = {
  account_id: number; container_id: number; id: number;
  code: string; name_ar: string; name_en: string;
  kind: string; currency: string; provider: string; account_ref: string;
};

export type ResolvedPaymentContainer = {
  methodCode: string;
  department: string;
  currency: string;
  container: (PaymentChoice & { primary_box_id: number | null; is_shared: boolean }) | null;
  box: { id: number; code: string; name_ar: string; department: string; currency: string } | null;
  choices: PaymentChoice[];
};

const DEFAULT_METHODS: Array<{ code: string; name_ar: string; sort: number; isDefault: number; needsContainer: number }> = [
  { code: 'CASH', name_ar: 'سداد نقدي', sort: 1, isDefault: 1, needsContainer: 1 },
  { code: 'FOLIO', name_ar: 'على الفوليو', sort: 2, isDefault: 0, needsContainer: 0 },
  { code: 'BANK_INSTAPAY', name_ar: 'تحويل بنكي / إنستاباي', sort: 3, isDefault: 0, needsContainer: 1 },
  { code: 'FAWRY', name_ar: 'فوري', sort: 4, isDefault: 0, needsContainer: 1 },
  { code: 'WALLET', name_ar: 'محفظة إلكترونية', sort: 5, isDefault: 0, needsContainer: 1 },
  { code: 'CARD', name_ar: 'بطاقة', sort: 6, isDefault: 0, needsContainer: 1 },
  { code: 'CORPORATE_AR', name_ar: 'آجل شركات', sort: 7, isDefault: 0, needsContainer: 0 },
];

/** Which method codes a stored payments.payment_method may belong to. */
export function methodCodesForStoredMethod(stored: string): string[] {
  const m = String(stored || '').toUpperCase();
  if (m === 'CASH') return ['CASH'];
  if (m === 'BANK_TRANSFER') return ['BANK_INSTAPAY'];
  if (m === 'WALLET') return ['BANK_INSTAPAY', 'FAWRY', 'WALLET'];
  if (m === 'CARD') return ['CARD'];
  if (m === 'CORPORATE_AR') return ['CORPORATE_AR'];
  return [m];
}

const truthy = (v: unknown) => v === true || Number(v) === 1;

export async function ensureLaundryCash(db: Db, pid: number): Promise<void> {
  let box = await db.prepare("SELECT id, account_id, currency FROM cash_boxes WHERE property_id = ? AND code = 'CB-LAUNDRY'").get(pid) as
    | { id: number; account_id: number; currency: string } | undefined;
  if (!box) {
    const fd = await db.prepare("SELECT account_id, currency FROM cash_boxes WHERE property_id = ? AND code = 'CB-FD'").get(pid) as
      | { account_id: number; currency: string } | undefined;
    if (!fd) return;
    const res = await db.prepare(
      `INSERT INTO cash_boxes (property_id, code, name_ar, name_en, box_type, currency, account_id, opening_balance, current_balance, department, parent_box_id)
       VALUES (?, 'CB-LAUNDRY', 'خزنة اللاندري', 'Laundry Cash Box', 'CASH', ?, ?, 0, 0, 'LAUNDRY',
               (SELECT id FROM cash_boxes WHERE property_id = ? AND code = 'CB-MAIN'))`
    ).run(pid, fd.currency || 'EGP', fd.account_id, pid);
    box = { id: Number(res.lastInsertRowid), account_id: fd.account_id, currency: fd.currency || 'EGP' };
    await db.prepare(
      `INSERT INTO cash_box_departments (property_id, cash_box_id, department, is_default)
       VALUES (?, ?, 'LAUNDRY', true) ON CONFLICT DO NOTHING`
    ).run(pid, box.id);
  }
  // Foreign-currency cash containers carry a laundry portion row so
  // laundry USD/EUR lands in the laundry portion (explicit container
  // exists, so the currency may appear for laundry).
  const cashContainers = await db.prepare(
    "SELECT id FROM cash_containers WHERE property_id = ? AND kind = 'CASH' AND is_active = true"
  ).all(pid) as Array<{ id: number }>;
  for (const c of cashContainers) {
    await db.prepare(
      'INSERT INTO cash_box_containers (property_id, cash_box_id, container_id, balance) VALUES (?, ?, ?, 0) ON CONFLICT DO NOTHING'
    ).run(pid, box.id, c.id);
  }
  const existing = await db.prepare("SELECT id FROM cash_containers WHERE property_id = ? AND code = 'CNT-LAUNDRY-CASH'").get(pid) as { id: number } | undefined;
  if (!existing) {
    const res = await db.prepare(
      `INSERT INTO cash_containers (property_id, code, name_ar, name_en, kind, currency, account_id, opening_balance, current_balance, primary_box_id, is_active)
       VALUES (?, 'CNT-LAUNDRY-CASH', 'نقدية اللاندري', 'Laundry Cash', 'CASH', ?, ?, 0, 0, ?, true)`
    ).run(pid, box.currency || 'EGP', box.account_id, box.id);
    await db.prepare(
      'INSERT INTO cash_box_containers (property_id, cash_box_id, container_id, balance) VALUES (?, ?, ?, 0) ON CONFLICT DO NOTHING'
    ).run(pid, box.id, Number(res.lastInsertRowid));
  }
}

export async function ensurePaymentMethods(db: Db, pid: number): Promise<void> {
  await ensureLaundryCash(db, pid);
  const existing = await db.prepare('SELECT COUNT(*) AS cnt FROM payment_methods WHERE property_id = ?').get(pid) as { cnt: number };
  if (Number(existing?.cnt || 0) > 0) return;
  for (const m of DEFAULT_METHODS) {
    await db.prepare(
      `INSERT INTO payment_methods (property_id, code, name_ar, sort_order, is_active, is_default, needs_container)
       VALUES (?, ?, ?, ?, true, ?, ?) ON CONFLICT DO NOTHING`
    ).run(pid, m.code, m.name_ar, m.sort, m.isDefault === 1, m.needsContainer === 1);
  }
  await linkDefaultContainers(db, pid);
}

/** Link existing containers to methods/departments by kind (explicit rows). */
export async function linkDefaultContainers(db: Db, pid: number): Promise<void> {
  const containers = await db.prepare(
    'SELECT id, code, kind, currency, provider FROM cash_containers WHERE property_id = ? AND is_active = true'
  ).all(pid) as Array<{ id: number; code: string; kind: string; currency: string; provider: string }>;
  for (const c of containers) await linkContainerByKind(db, pid, c, true);
}

/**
 * Link ONE container to its method/departments by kind. Used at seed
 * time (with defaults) and when a manager explicitly creates a
 * container (QA29: creation is the explicit decision 098 asks for —
 * without the link the new currency could never collect; defaults
 * stay with the existing containers, and deliberately unlinked
 * containers are never re-linked by someone else's creation).
 */
export async function linkContainerByKind(
  db: Db, pid: number,
  c: { id: number; code: string; kind: string; currency: string },
  withDefaults: boolean
): Promise<void> {
  const link = async (method: string, dept: string, isDefault: boolean) => {
    await db.prepare(
      `INSERT INTO payment_method_containers (property_id, method_code, container_id, department, is_default)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`
    ).run(pid, method, c.id, dept, withDefaults && isDefault);
  };
  const kind = String(c.kind || '').toUpperCase();
  const currency = String(c.currency || '').toUpperCase();
  // Migration 100: a separate INSTAPAY container is never linked —
  // InstaPay lands in the bank account. (EGP/USD-only is the
  // employee hierarchy in list/resolve; a manager-created container
  // in another currency still links for manager flows.)
  if (kind === 'INSTAPAY') return;
  const isLaundryCash = c.code === 'CNT-LAUNDRY-CASH';
  const laundryBox = await db.prepare(
    "SELECT currency FROM cash_boxes WHERE property_id = ? AND department = 'LAUNDRY' ORDER BY id LIMIT 1"
  ).get(pid) as { currency: string } | undefined;
  const laundryCurrency = String(laundryBox?.currency || '').toUpperCase();
  if (kind === 'CASH') {
    for (const dept of DEPARTMENTS) {
      if (isLaundryCash && dept !== 'LAUNDRY') continue;
      // QA29 roles: laundry collects into its OWN container — the shared
      // base-currency cash container is not offered for LAUNDRY.
      if (dept === 'LAUNDRY' && !isLaundryCash && String(c.currency).toUpperCase() === laundryCurrency) continue;
      await link('CASH', dept, isLaundryCash ? dept === 'LAUNDRY' : dept !== 'LAUNDRY' && currency === 'EGP');
    }
  } else if (kind === 'BANK') {
    // The container IS the bank account (EGP = the InstaPay/transfer
    // account, USD = the Booking dollar account). Muhammad
    // 2026-12-29: the USD account belongs to accommodation ONLY —
    // «الحساب الدولاري هيرتبط بخزنة الاقامة فقط» — never buffet,
    // laundry or tours, so picking USD there never offers a bank
    // transfer. InstaPay itself is EGP-only.
    if (currency === 'USD') {
      await link('BANK_INSTAPAY', 'FRONT_DESK', false);
    } else {
      for (const dept of DEPARTMENTS) await link('BANK_INSTAPAY', dept, currency === 'EGP');
    }
  } else if (kind === 'FAWRY') {
    for (const dept of DEPARTMENTS) await link('FAWRY', dept, true);
  } else if (kind === 'WALLET') {
    for (const dept of DEPARTMENTS) await link('WALLET', dept, true);
  } else if (kind === 'OTHER') {
    for (const dept of ['FRONT_DESK', 'FB', 'GENERAL']) await link('CARD', dept, true);
  }
}

type LinkRow = {
  method_code: string; department: string; is_default: unknown;
  container_id: number; code: string; name_ar: string; name_en: string;
  kind: string; currency: string; provider: string; account_ref: string;
  is_shared: unknown; primary_box_id: number | null;
};

const DEPT_AR: Record<string, string> = {
  FRONT_DESK: 'الاستقبال', FB: 'البوفيه', LAUNDRY: 'اللاندري',
  TOURS: 'الرحلات', GENERAL: 'عام', ADMIN: 'الإدارة',
};
const METHOD_AR: Record<string, string> = {
  CASH: 'سداد نقدي', FOLIO: 'على الفوليو', BANK_INSTAPAY: 'تحويل بنكي / إنستاباي',
  FAWRY: 'فوري', WALLET: 'محفظة إلكترونية', CARD: 'بطاقة', CORPORATE_AR: 'آجل شركات',
};

/** A linked row may collect only inside the hierarchy: EGP/USD, the
 *  kind its method owns (bank account for InstaPay/transfer, never a
 *  separate INSTAPAY container), laundry EGP cash only in laundry's
 *  own container, and laundry's container never for other departments. */
function linkCollects(l: LinkRow, department: string | null): boolean {
  const currency = String(l.currency || '').toUpperCase();
  if (!(PAYMENT_CURRENCIES as readonly string[]).includes(currency)) return false;
  const kinds = METHOD_CONTAINER_KINDS[String(l.method_code || '').toUpperCase()];
  if (kinds && !kinds.includes(String(l.kind || '').toUpperCase())) return false;
  if (String(l.kind || '').toUpperCase() === 'INSTAPAY') return false;
  const dept = department || String(l.department || '').toUpperCase();
  // Muhammad 2026-12-29: the USD bank (Booking) account collects for
  // accommodation only. A stale or hand-made link to buffet/laundry/
  // tours/general never lists and never resolves.
  if (String(l.method_code).toUpperCase() === 'BANK_INSTAPAY' && currency === 'USD' && dept !== 'FRONT_DESK') return false;
  if (String(l.method_code).toUpperCase() === 'CASH' && currency === 'EGP') {
    if (dept === 'LAUNDRY' && l.code !== 'CNT-LAUNDRY-CASH') return false;
    if (dept !== 'LAUNDRY' && l.code === 'CNT-LAUNDRY-CASH') return false;
  }
  return true;
}

function toChoice(l: LinkRow): PaymentChoice {
  const id = Number(l.container_id);
  return {
    account_id: id, container_id: id, id,
    code: l.code, name_ar: l.name_ar, name_en: l.name_en,
    kind: String(l.kind || '').toUpperCase(),
    currency: String(l.currency || '').toUpperCase(),
    provider: l.provider || '', account_ref: l.account_ref || '',
  };
}

async function loadLinks(db: Db, pid: number, department: string | null): Promise<LinkRow[]> {
  const rows = await db.prepare(
    `SELECT pmc.method_code, pmc.department, pmc.is_default, cc.id AS container_id, cc.code, cc.name_ar,
            cc.name_en, cc.kind, cc.currency, cc.provider, cc.account_ref, cc.is_shared, cc.primary_box_id
     FROM payment_method_containers pmc
     JOIN cash_containers cc ON cc.id = pmc.container_id
     WHERE pmc.property_id = ? AND cc.is_active = true ${department ? 'AND pmc.department = ?' : ''}
     ORDER BY pmc.is_default DESC, cc.id ASC`
  ).all(...(department ? [pid, department] : [pid])) as LinkRow[];
  // One row per method+container (a no-department list spans departments).
  const seen = new Set<string>();
  return rows.filter((l) => {
    if (!linkCollects(l, department)) return false;
    const key = `${l.method_code}:${l.container_id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Ordered methods for a department. The employee-facing contract is
 * method + currencies (EGP/USD only, each backed by a linked
 * container) + `choices` — populated ONLY when two bank accounts or
 * two wallets compete for the same method+currency, empty otherwise
 * (cash/Fawry/card/a single wallet are automatic). `containers`
 * stays for internal resolution/manager screens; the till never
 * offers it as a picker. No CHEQUE, ever.
 */
export async function listPaymentMethods(db: Db, pid: number, department?: string) {
  await ensurePaymentMethods(db, pid);
  const dept = department && (DEPARTMENTS as readonly string[]).includes(department.toUpperCase())
    ? department.toUpperCase() : null;
  const methods = await db.prepare(
    'SELECT * FROM payment_methods WHERE property_id = ? AND is_active = true ORDER BY sort_order ASC, id ASC'
  ).all(pid) as PaymentMethodRow[];
  const links = await loadLinks(db, pid, dept);
  return methods
    .filter((m) => String(m.code).toUpperCase() !== 'CHEQUE')
    .map((m) => {
      const containers = links.filter((l) => l.method_code === m.code);
      const currencies: string[] = PAYMENT_CURRENCIES.filter(
        (cur) => containers.some((c) => String(c.currency).toUpperCase() === cur)
      );
      const choices: PaymentChoice[] = [];
      if ((CHOICE_METHODS as readonly string[]).includes(m.code)) {
        for (const cur of currencies) {
          const inCurrency = containers.filter((c) => String(c.currency).toUpperCase() === cur);
          if (inCurrency.length > 1) choices.push(...inCurrency.map(toChoice));
        }
      }
      return {
        code: m.code, name_ar: m.name_ar, sort_order: m.sort_order,
        is_default: truthy(m.is_default), needs_container: truthy(m.needs_container),
        containers, currencies, choices,
      };
    })
    // A container method with no linked container in this department
    // does not appear at all — no dead buttons, no phantom currencies.
    .filter((m) => !m.needs_container || m.containers.length > 0);
}

async function departmentBox(db: Db, pid: number, department: string) {
  const codeByDept: Record<string, string> = {
    FRONT_DESK: 'CB-FD', FB: 'CB-FB', LAUNDRY: 'CB-LAUNDRY',
    TOURS: 'CB-TOURS', GENERAL: 'CB-MAIN', ADMIN: 'CB-MAIN',
  };
  const byDept = department !== 'GENERAL' && department !== 'ADMIN'
    ? await db.prepare(
      'SELECT id, code, name_ar, department, currency FROM cash_boxes WHERE property_id = ? AND UPPER(department) = ? AND is_active = true ORDER BY id ASC LIMIT 1'
    ).get(pid, department)
    : undefined;
  const row = byDept || await db.prepare(
    'SELECT id, code, name_ar, department, currency FROM cash_boxes WHERE property_id = ? AND code = ?'
  ).get(pid, codeByDept[department] || 'CB-MAIN');
  return (row as ResolvedPaymentContainer['box']) || null;
}

/**
 * Resolve method+department+currency to the ONE container (+ its
 * portion box) the money lands in — the employee never picks a
 * container. Cash EGP/USD lands in the same-currency cash container's
 * portion inside the department safe; InstaPay/transfer EGP lands in
 * the bank account carrying InstaPay, USD in the Booking dollar
 * account; a single wallet (اتصالات) and Fawry are automatic. Two
 * bank accounts / two wallets for the same currency refuse with
 * ACCOUNT_CHOICE_REQUIRED (choices attached) until accountId picks
 * one. CHEQUE and any currency without a linked EGP/USD container
 * refuse. Folio/corporate need no container (null/null).
 */
export async function resolvePaymentContainer(
  db: Db, pid: number,
  opts: { methodCode: string; department?: string | null; currency?: string | null; accountId?: unknown }
): Promise<ResolvedPaymentContainer> {
  await ensurePaymentMethods(db, pid);
  let methodCode = String(opts.methodCode || '').trim().toUpperCase();
  if (methodCode === 'BANK_TRANSFER' || methodCode === 'INSTAPAY') methodCode = 'BANK_INSTAPAY';
  const department = String(opts.department || 'GENERAL').trim().toUpperCase();
  if (!(DEPARTMENTS as readonly string[]).includes(department) && department !== 'ADMIN') {
    throw new AccountingError('INVALID_DEPARTMENT', 'قسم التحصيل غير صحيح — اختر قسمًا معروفًا (استقبال/بوفيه/لاندري/رحلات)', 400);
  }
  const currency = String(opts.currency || 'EGP').trim().toUpperCase();
  if (methodCode === 'CHEQUE') {
    throw new AccountingError('PAYMENT_METHOD_DISABLED', 'الشيك مش من طرق الدفع عندنا — اختر سداد نقدي أو تحويل بنكي / إنستاباي أو فوري أو محفظة', 400);
  }
  if (!(PAYMENT_CURRENCIES as readonly string[]).includes(currency)) {
    throw new AccountingError(
      'CURRENCY_WITHOUT_CONTAINER',
      `عملة ${currency} ملهاش حاوية تحصيل عندنا — التحصيل بالجنيه المصري أو الدولار فقط، ولو المدير عايز عملة تانية ينشئ حاويتها ويربطها صراحة`,
      409
    );
  }
  const method = await db.prepare(
    'SELECT * FROM payment_methods WHERE property_id = ? AND code = ? AND is_active = true'
  ).get(pid, methodCode) as PaymentMethodRow | undefined;
  if (!method) {
    throw new AccountingError('PAYMENT_METHOD_DISABLED', `طريقة الدفع «${METHOD_AR[methodCode] || methodCode}» مش مفعّلة عندنا — اختر طريقة من القائمة`, 400);
  }
  if (!truthy(method.needs_container)) {
    return { methodCode, department, currency, container: null, box: null, choices: [] };
  }
  const linkDept = department === 'ADMIN' ? 'GENERAL' : department;
  const candidates = (await loadLinks(db, pid, linkDept))
    .filter((l) => l.method_code === methodCode && String(l.currency).toUpperCase() === currency);
  if (candidates.length === 0) {
    throw new AccountingError(
      'CURRENCY_WITHOUT_CONTAINER',
      `مفيش حاوية ${currency} مرتبطة بطريقة «${METHOD_AR[methodCode] || method.name_ar}» في قسم ${DEPT_AR[department] || department} — العملة دي مش هتظهر لحد ما المدير ينشئ حاويتها ويربطها صراحة`,
      409
    );
  }
  const isChoiceMethod = (CHOICE_METHODS as readonly string[]).includes(methodCode);
  const choices = isChoiceMethod && candidates.length > 1 ? candidates.map(toChoice) : [];
  const accountId = opts.accountId === undefined || opts.accountId === null || opts.accountId === ''
    ? null : Number(opts.accountId);
  let picked: LinkRow | undefined;
  if (isChoiceMethod && candidates.length > 1) {
    if (accountId === null || !Number.isFinite(accountId)) {
      const names = choices.map((c) => c.name_ar).join(' / ');
      const err = new AccountingError(
        'ACCOUNT_CHOICE_REQUIRED',
        methodCode === 'WALLET'
          ? `عندنا أكتر من محفظة ${currency} مرتبطة (${names}) — اختر المحفظة اللي هتستلم عليها`
          : `عندنا أكتر من حساب بنكي ${currency} مرتبط (${names}) — اختر الحساب اللي هيستلم التحويل / الإنستاباي`,
        409
      ) as AccountingError & { choices: PaymentChoice[] };
      err.choices = choices;
      throw err;
    }
    picked = candidates.find((c) => Number(c.container_id) === accountId);
    if (!picked) {
      throw new AccountingError(
        'ACCOUNT_CHOICE_INVALID',
        'الحساب المختار مش من الحسابات المرتبطة بطريقة الدفع والعملة دي — اختر من الاختيارات المعروضة',
        409
      );
    }
  } else {
    // Automatic: linked default first, then the container whose
    // primary box is this department's safe, then lowest id. An
    // accountId sent for a non-choice method is never honoured —
    // cash/Fawry/card containers are not the employee's to pick.
    const deptBox = await departmentBox(db, pid, department);
    picked = [...candidates].sort((a, b) =>
      Number(truthy(b.is_default)) - Number(truthy(a.is_default))
      || Number(b.primary_box_id === deptBox?.id) - Number(a.primary_box_id === deptBox?.id)
      || Number(a.container_id) - Number(b.container_id))[0];
  }
  // Portion box: cash lands in the DEPARTMENT safe's portion of the
  // cash container; account containers (bank/wallet/Fawry/card) sit
  // in their primary box under the main treasury aggregate.
  let box: ResolvedPaymentContainer['box'] = null;
  if (methodCode === 'CASH' && department !== 'GENERAL' && department !== 'ADMIN') {
    box = await departmentBox(db, pid, department);
  }
  if (!box && picked.primary_box_id) {
    box = (await db.prepare(
      'SELECT id, code, name_ar, department, currency FROM cash_boxes WHERE property_id = ? AND id = ?'
    ).get(pid, picked.primary_box_id) as ResolvedPaymentContainer['box']) || null;
  }
  if (!box) box = await departmentBox(db, pid, department);
  return {
    methodCode, department, currency,
    container: { ...toChoice(picked), primary_box_id: picked.primary_box_id, is_shared: truthy(picked.is_shared) },
    box, choices,
  };
}

/**
 * Server guard: the picked container must be explicitly linked to the
 * payment method (and department when known), and its currency is the
 * only currency that method may collect in that department. CHEQUE,
 * non-EGP/USD currencies and separate INSTAPAY containers refuse.
 */
export async function assertMethodContainerLink(
  db: Db, pid: number,
  opts: { storedMethod?: string | null; methodCode?: string | null; containerId?: unknown; department?: string | null; currency?: string | null }
): Promise<void> {
  await ensurePaymentMethods(db, pid);
  const stored = String(opts.storedMethod || '').trim().toUpperCase();
  // QA29: a client-supplied methodCode must never widen the stored
  // method — CASH + paymentMethodCode=BANK_INSTAPAY used to land cash
  // in the bank container. The code is only honoured when it is one
  // of the codes the stored method may belong to.
  const allowedCodes = methodCodesForStoredMethod(stored);
  const claimed = opts.methodCode ? String(opts.methodCode).trim().toUpperCase() : '';
  if (claimed && !allowedCodes.includes(claimed)) {
    throw new AccountingError(
      'CONTAINER_NOT_LINKED',
      'طريقة الدفع المختارة لا تطابق حاوية التحصيل — اختر الطريقة والحاوية المرتبطة بها من جديد',
      409
    );
  }
  const codes = claimed ? [claimed] : allowedCodes;
  if (stored === 'CHEQUE' || codes.includes('CHEQUE')) {
    throw new AccountingError('PAYMENT_METHOD_DISABLED', 'الشيك مش من طرق الدفع عندنا — اختر سداد نقدي أو تحويل بنكي / إنستاباي أو فوري أو محفظة', 400);
  }
  if (opts.containerId === undefined || opts.containerId === null || opts.containerId === '') return;
  const dept = opts.department && (DEPARTMENTS as readonly string[]).includes(opts.department.toUpperCase())
    ? opts.department.toUpperCase() : null;
  const container = await db.prepare(
    'SELECT kind, currency, code FROM cash_containers WHERE id = ? AND property_id = ?'
  ).get(Number(opts.containerId), pid) as { kind: string; currency: string; code: string } | undefined;
  if (!container) {
    throw new AccountingError('CONTAINER_NOT_LINKED', 'حاوية التحصيل غير موجودة في هذا الفندق — حدّث الصفحة واختر من جديد', 404);
  }
  // Migration 100: a separate INSTAPAY container collects nothing —
  // InstaPay lands in the bank account that carries it. The kind must
  // be a kind one of the claimed methods owns, and laundry EGP cash
  // only ever lands in laundry's own container (never «نقدي مصري»).
  if (String(container.kind).toUpperCase() === 'INSTAPAY') {
    throw new AccountingError(
      'CONTAINER_NOT_LINKED',
      'إنستاباي مش حاوية لوحده — فلوس الإنستاباي بتدخل الحساب البنكي اللي عليه الإنستا، اختر طريقة «تحويل بنكي / إنستاباي»',
      409
    );
  }
  // Muhammad 2026-12-29: a USD bank transfer lands in the Booking
  // dollar account, which belongs to accommodation only — buffet,
  // laundry and tours never collect into it, link row or not.
  if (codes.includes('BANK_INSTAPAY') && dept && dept !== 'FRONT_DESK'
    && String(container.kind).toUpperCase() === 'BANK'
    && String(container.currency).toUpperCase() === 'USD') {
    throw new AccountingError(
      'CONTAINER_NOT_LINKED',
      'الحساب الدولاري بتاع بوكينج مرتبط بخزنة الإقامة بس — التحويل الدولاري ما يدخلش من البوفيه ولا اللاندري ولا الرحلات، اختر سداد نقدي دولار أو على الفوليو',
      409
    );
  }
  const kindSets = codes.map((code) => METHOD_CONTAINER_KINDS[code]).filter(Boolean);
  if (kindSets.length > 0 && !kindSets.some((kinds) => kinds.includes(String(container.kind).toUpperCase()))) {
    throw new AccountingError(
      'CONTAINER_NOT_LINKED',
      'حاوية التحصيل دي مش مرتبطة بطريقة الدفع دي — الموظف بيختار الطريقة والعملة بس والحاوية بتتحدد لوحدها',
      409
    );
  }
  if (codes.includes('CASH') && dept === 'LAUNDRY'
    && String(container.currency).toUpperCase() === 'EGP' && container.code !== 'CNT-LAUNDRY-CASH') {
    throw new AccountingError(
      'CONTAINER_NOT_LINKED',
      'نقدي اللاندري بيروح خزنة اللاندري نفسها مش النقدي المصري العام — اختر سداد نقدي من قسم اللاندري',
      409
    );
  }
  const row = await db.prepare(
    `SELECT pmc.id FROM payment_method_containers pmc
     JOIN payment_methods pm ON pm.property_id = pmc.property_id AND pm.code = pmc.method_code AND pm.is_active = true
     JOIN cash_containers cc ON cc.id = pmc.container_id AND cc.is_active = true
     WHERE pmc.property_id = ? AND pmc.container_id = ? AND pmc.method_code IN (${codes.map(() => '?').join(',')})
       ${dept ? 'AND pmc.department = ?' : ''} LIMIT 1`
  ).get(pid, Number(opts.containerId), ...codes, ...(dept ? [dept] : []));
  if (!row) {
    throw new AccountingError(
      'CONTAINER_NOT_LINKED',
      'حاوية التحصيل دي مش مرتبطة بطريقة الدفع دي — اختر من الحاويات المرتبطة بالطريقة، أو خلّي المدير يربطها من الإعدادات',
      409
    );
  }
  // QA29: the container itself must hold the payment currency. A
  // currency with no linked container in that currency never collects
  // converted into a base-currency till (SAR into EGP cash, USD into
  // the EGP drawer) — creating that container is the manager's
  // explicit decision, exactly as the method list already shows.
  if (opts.currency && String(container.currency).toUpperCase() !== String(opts.currency).trim().toUpperCase()) {
    throw new AccountingError(
      'CONTAINER_CURRENCY_MISMATCH',
      `عملة الدفعة ${String(opts.currency).toUpperCase()} لا تدخل حاوية بعملة ${String(container.currency).toUpperCase()} — اختر حاوية بنفس عملة الدفعة، ولو مش موجودة خلّي المدير ينشئها ويربطها صراحة`,
      409
    );
  }
  // QA29: stored WALLET is Fawry / e-wallet (InstaPay legacy aside) —
  // it must never land in a BANK container labelled as a wallet.
  // Bank + InstaPay collect as BANK_TRANSFER under their one method.
  if (stored === 'WALLET' && String(container.kind).toUpperCase() === 'BANK') {
    throw new AccountingError(
      'CONTAINER_NOT_LINKED',
      'المحفظة الإلكترونية لا تدخل الحساب البنكي — التحويل البنكي وإنستاباي طريقة واحدة، اخترها أو اختر حاوية المحفظة',
      409
    );
  }
}

/** Default container for method+department+currency (single wallet
 *  auto-picks; ambiguous bank/wallet accounts return null — the
 *  employee must choose, see resolvePaymentContainer). */
export async function defaultContainerFor(
  db: Db, pid: number, methodCode: string, department: string, currency?: string
): Promise<number | null> {
  try {
    const resolved = await resolvePaymentContainer(db, pid, {
      methodCode, department, currency: currency || 'EGP',
    });
    return resolved.container ? resolved.container.id : null;
  } catch {
    return null;
  }
}
