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
 * explicit manager decision. No CHEQUE method exists unless a manager
 * creates it explicitly. The main treasury (CB-MAIN) is an aggregate
 * of the linked safes, never a collection container reception picks:
 * cash lands in the department's own portion, and the aggregate only
 * reflects it — one movement, counted once.
 */

export type PaymentMethodRow = {
  id: number; property_id: number; code: string; name_ar: string;
  sort_order: number; is_active: number | boolean; is_default: number | boolean;
  needs_container: number | boolean;
};

export const DEPARTMENTS = ['FRONT_DESK', 'FB', 'LAUNDRY', 'TOURS', 'GENERAL'] as const;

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
      `INSERT INTO cash_boxes (property_id, code, name_ar, name_en, box_type, currency, account_id, opening_balance, current_balance, department)
       VALUES (?, 'CB-LAUNDRY', 'خزنة اللاندري', 'Laundry Cash Box', 'CASH', ?, ?, 0, 0, 'LAUNDRY')`
    ).run(pid, fd.currency || 'EGP', fd.account_id);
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
  const laundryBox = await db.prepare(
    "SELECT currency FROM cash_boxes WHERE property_id = ? AND department = 'LAUNDRY' ORDER BY id LIMIT 1"
  ).get(pid) as { currency: string } | undefined;
  const laundryCurrency = String(laundryBox?.currency || '').toUpperCase();
  const link = async (method: string, containerId: number, dept: string, isDefault: boolean) => {
    await db.prepare(
      `INSERT INTO payment_method_containers (property_id, method_code, container_id, department, is_default)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`
    ).run(pid, method, containerId, dept, isDefault);
  };
  for (const c of containers) {
    const kind = String(c.kind || '').toUpperCase();
    const isLaundryCash = c.code === 'CNT-LAUNDRY-CASH';
    if (kind === 'CASH') {
      for (const dept of DEPARTMENTS) {
        if (isLaundryCash && dept !== 'LAUNDRY') continue;
        // QA29 roles: laundry collects into its OWN container
        // (CNT-LAUNDRY-CASH) — the shared base-currency cash container
        // is not offered for LAUNDRY, so laundry cash can never land
        // in the general till by picking the wrong row. Foreign
        // containers stay (explicit container = currency may appear,
        // with a laundry portion row from ensureLaundryCash).
        if (dept === 'LAUNDRY' && !isLaundryCash && String(c.currency).toUpperCase() === laundryCurrency) continue;
        await link('CASH', c.id, dept, isLaundryCash ? dept === 'LAUNDRY' : dept !== 'LAUNDRY' && String(c.currency).toUpperCase() !== 'USD' && String(c.currency).toUpperCase() !== 'EUR');
      }
    } else if (kind === 'BANK' || kind === 'INSTAPAY') {
      for (const dept of DEPARTMENTS) await link('BANK_INSTAPAY', c.id, dept, kind === 'INSTAPAY');
    } else if (kind === 'FAWRY') {
      for (const dept of DEPARTMENTS) await link('FAWRY', c.id, dept, true);
    } else if (kind === 'WALLET') {
      for (const dept of DEPARTMENTS) await link('WALLET', c.id, dept, true);
    } else if (kind === 'OTHER') {
      for (const dept of ['FRONT_DESK', 'FB', 'GENERAL']) await link('CARD', c.id, dept, true);
    }
  }
}

export async function listPaymentMethods(db: Db, pid: number, department?: string) {
  await ensurePaymentMethods(db, pid);
  const dept = department && (DEPARTMENTS as readonly string[]).includes(department.toUpperCase())
    ? department.toUpperCase() : null;
  const methods = await db.prepare(
    'SELECT * FROM payment_methods WHERE property_id = ? AND is_active = true ORDER BY sort_order ASC, id ASC'
  ).all(pid) as PaymentMethodRow[];
  const links = await db.prepare(
    `SELECT pmc.method_code, pmc.department, pmc.is_default, cc.id AS container_id, cc.code, cc.name_ar,
            cc.kind, cc.currency, cc.provider, cc.is_shared, cc.primary_box_id
     FROM payment_method_containers pmc
     JOIN cash_containers cc ON cc.id = pmc.container_id
     WHERE pmc.property_id = ? AND cc.is_active = true ${dept ? 'AND pmc.department = ?' : ''}
     ORDER BY pmc.is_default DESC, cc.id ASC`
  ).all(...(dept ? [pid, dept] : [pid])) as Array<Record<string, unknown>>;
  return methods
    .map((m) => {
      const containers = links.filter((l) => l.method_code === m.code);
      const currencies = [...new Set(containers.map((c) => String(c.currency).toUpperCase()))];
      return {
        code: m.code, name_ar: m.name_ar, sort_order: m.sort_order,
        is_default: truthy(m.is_default), needs_container: truthy(m.needs_container),
        containers, currencies,
      };
    })
    // A container method with no linked container in this department
    // does not appear at all — no dead buttons, no phantom currencies.
    .filter((m) => !m.needs_container || m.containers.length > 0);
}

/**
 * Server guard: the picked container must be explicitly linked to the
 * payment method (and department when known), and its currency is the
 * only currency that method may collect in that department. CHEQUE is
 * refused unless a manager explicitly created an active CHEQUE method.
 */
export async function assertMethodContainerLink(
  db: Db, pid: number,
  opts: { storedMethod?: string | null; methodCode?: string | null; containerId?: unknown; department?: string | null }
): Promise<void> {
  await ensurePaymentMethods(db, pid);
  const stored = String(opts.storedMethod || '').toUpperCase();
  const codes = opts.methodCode ? [String(opts.methodCode).toUpperCase()] : methodCodesForStoredMethod(stored);
  if (stored === 'CHEQUE' || codes.includes('CHEQUE')) {
    const cheque = await db.prepare(
      "SELECT id FROM payment_methods WHERE property_id = ? AND code = 'CHEQUE' AND is_active = true"
    ).get(pid);
    if (!cheque) {
      throw new AccountingError('PAYMENT_METHOD_DISABLED', 'الشيك مش من طرق الدفع عندنا — لو المدير عايز يفعّله ينشئه صراحة من إعدادات طرق الدفع', 400);
    }
  }
  if (opts.containerId === undefined || opts.containerId === null || opts.containerId === '') return;
  const dept = opts.department && (DEPARTMENTS as readonly string[]).includes(opts.department.toUpperCase())
    ? opts.department.toUpperCase() : null;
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
}

/** Default container for method+department+currency (single wallet auto-picks). */
export async function defaultContainerFor(
  db: Db, pid: number, methodCode: string, department: string, currency?: string
): Promise<number | null> {
  await ensurePaymentMethods(db, pid);
  const rows = await db.prepare(
    `SELECT pmc.container_id, pmc.is_default, cc.currency FROM payment_method_containers pmc
     JOIN cash_containers cc ON cc.id = pmc.container_id AND cc.is_active = true
     WHERE pmc.property_id = ? AND pmc.method_code = ? AND pmc.department = ?
     ORDER BY pmc.is_default DESC, cc.id ASC`
  ).all(pid, methodCode.toUpperCase(), department.toUpperCase()) as Array<{ container_id: number; is_default: unknown; currency: string }>;
  const cur = currency ? currency.toUpperCase() : null;
  const inCurrency = cur ? rows.filter((r) => String(r.currency).toUpperCase() === cur) : rows;
  if (inCurrency.length === 0) return null;
  return Number(inCurrency[0].container_id);
}
