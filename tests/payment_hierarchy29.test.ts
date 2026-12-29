import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb as getRawDb } from '../server/db/connection.ts';
import { getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';
import { migration100 } from '../server/db/migrations/100_payment_hierarchy.ts';
import {
  assertMethodContainerLink, listPaymentMethods, resolvePaymentContainer,
} from '../server/services/paymentMethodService.ts';

/**
 * Payment hierarchy (Muhammad, 2026-12-29, migration 100): CB-MAIN is
 * the mother aggregate for display only, department safes inside it
 * hold method+currency containers; the employee picks method+currency
 * only (never a container, never «النقدية المشتركة»); an extra choice
 * appears only for two bank accounts / two wallets. Cash EGP/USD ->
 * same-currency cash portion in the department safe, folio second,
 * InstaPay/transfer one method into the bank account carrying
 * InstaPay, USD transfer -> Booking dollar account, one Etisalat
 * wallet automatic, Fawry independent, no cheque, no currency
 * without a container (EGP/USD only). Synthetic seed.
 */
const dbPath = path.resolve(`./data/kelany-payhierarchy29-${Date.now()}.db`);
let server: http.Server;
let baseUrl: string;

async function api(urlPath: string, options: { method?: string; token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body: BodyInit | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
  const text = await res.text();
  let json: Record<string, any> = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  return { status: res.status, json };
}
async function login(u: string): Promise<string> {
  const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
  assert.equal(r.status, 200, `login ${u}`);
  return String(r.json.token);
}
const raw = () => getRawDb() as any;
const one = (sql: string, ...args: unknown[]) => raw().prepare(sql).get(...args);
const all = (sql: string, ...args: unknown[]) => raw().prepare(sql).all(...args);
const run = (sql: string, ...args: unknown[]) => raw().prepare(sql).run(...args);

test.before(async () => {
  const app = createApp({ dbPath, seed: true });
  server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
test.after(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(dbPath + suffix)) try { fs.unlinkSync(dbPath + suffix); } catch { /* cleanup */ }
  }
});

test('catalog: mother aggregate, department safes inside, renamed containers, instapay/EUR inactive', async () => {
  const db = getDb();
  await listPaymentMethods(db as never, 1, 'FRONT_DESK'); // ensures laundry safe
  const main = one("SELECT id FROM cash_boxes WHERE code = 'CB-MAIN'");
  for (const code of ['CB-FD', 'CB-FB', 'CB-TOURS', 'CB-LAUNDRY']) {
    const box = one('SELECT parent_box_id FROM cash_boxes WHERE code = ?', code);
    assert.equal(box.parent_box_id, main.id, `${code} sits inside CB-MAIN`);
  }
  const byCode = (code: string) => one('SELECT * FROM cash_containers WHERE code = ?', code);
  assert.equal(byCode('CNT-CB-FB').name_ar, 'نقدي مصري');
  assert.equal(byCode('CNT-CB-BANK').name_ar, 'إنستاباي / تحويل بنكي');
  assert.equal(byCode('CNT-CB-BANK').current_balance, 370000, 'bank carries the merged InstaPay 20k');
  assert.equal(byCode('CNT-USD-BANK').name_ar, 'حساب بوكينج الدولاري');
  assert.equal(byCode('CNT-CB-VODACASH').name_ar, 'محفظة اتصالات كاش');
  assert.equal(byCode('CNT-CB-VODACASH').provider, 'ETISALAT_CASH');
  for (const code of ['CNT-CB-INSTAPAY', 'CNT-EUR-CASH']) {
    assert.equal(byCode(code).is_active, 0, `${code} inactive`);
    assert.equal(byCode(code).current_balance, 0, `${code} zero`);
  }
  const activeTotal = one('SELECT COALESCE(SUM(current_balance),0) AS t FROM cash_containers WHERE is_active = 1').t;
  assert.equal(activeTotal, 503000, 'no money created/destroyed');
});

test('list: order, EGP/USD only with containers, choices empty when single account/wallet', async () => {
  const db = getDb();
  const methods = await listPaymentMethods(db as never, 1, 'FRONT_DESK');
  assert.deepEqual(methods.map((m) => m.code),
    ['CASH', 'FOLIO', 'BANK_INSTAPAY', 'FAWRY', 'WALLET', 'CARD', 'CORPORATE_AR']);
  assert.equal(methods[0].is_default, true, 'cash first/default');
  const by = (code: string) => methods.find((m) => m.code === code)!;
  assert.deepEqual(by('CASH').currencies, ['EGP', 'USD']);
  assert.deepEqual(by('BANK_INSTAPAY').currencies, ['EGP', 'USD']);
  assert.deepEqual(by('FAWRY').currencies, ['EGP']);
  assert.deepEqual(by('WALLET').currencies, ['EGP']);
  for (const m of methods) {
    assert.deepEqual(m.choices, [], `${m.code}: no extra choice with a single account`);
    for (const cur of m.currencies) assert.ok(['EGP', 'USD'].includes(cur), `${m.code} ${cur}`);
  }
  assert.ok(by('BANK_INSTAPAY').containers.every((c: any) => c.kind === 'BANK'),
    'InstaPay is the bank account, never a separate container');
  assert.deepEqual(by('BANK_INSTAPAY').containers.map((c: any) => c.name_ar).sort(),
    ['إنستاباي / تحويل بنكي', 'حساب بوكينج الدولاري'].sort());
  assert.equal(by('WALLET').containers[0].name_ar, 'محفظة اتصالات كاش');
  const laundry = await listPaymentMethods(db as never, 1, 'LAUNDRY');
  const laundryCash = laundry.find((m) => m.code === 'CASH')!;
  assert.deepEqual(laundryCash.currencies, ['EGP', 'USD']);
  assert.ok(!laundryCash.containers.some((c: any) => c.code === 'CNT-CB-FB' && c.currency === 'EGP'),
    'laundry EGP never offered the general نقدي مصري');
  assert.ok(laundryCash.containers.some((c: any) => c.code === 'CNT-LAUNDRY-CASH'));
});

test('resolver: cash lands in department safe portion, folio none, bank/wallet/fawry automatic', async () => {
  const db = getDb();
  const cashEgp = await resolvePaymentContainer(db as never, 1,
    { methodCode: 'CASH', department: 'FRONT_DESK', currency: 'EGP' });
  assert.equal(cashEgp.container?.name_ar, 'نقدي مصري');
  assert.equal(cashEgp.box?.code, 'CB-FD');
  assert.deepEqual(cashEgp.choices, []);
  const cashUsd = await resolvePaymentContainer(db as never, 1,
    { methodCode: 'CASH', department: 'FRONT_DESK', currency: 'USD' });
  assert.equal(cashUsd.container?.code, 'CNT-USD-CASH');
  assert.equal(cashUsd.box?.code, 'CB-FD', 'USD cash portion in the FD safe');
  const laundryEgp = await resolvePaymentContainer(db as never, 1,
    { methodCode: 'CASH', department: 'LAUNDRY', currency: 'EGP' });
  assert.equal(laundryEgp.container?.code, 'CNT-LAUNDRY-CASH');
  assert.equal(laundryEgp.box?.code, 'CB-LAUNDRY');
  const laundryUsd = await resolvePaymentContainer(db as never, 1,
    { methodCode: 'CASH', department: 'LAUNDRY', currency: 'USD' });
  assert.equal(laundryUsd.container?.code, 'CNT-USD-CASH');
  assert.equal(laundryUsd.box?.code, 'CB-LAUNDRY');
  const fb = await resolvePaymentContainer(db as never, 1,
    { methodCode: 'CASH', department: 'FB', currency: 'EGP' });
  assert.equal(fb.box?.code, 'CB-FB');
  const tours = await resolvePaymentContainer(db as never, 1,
    { methodCode: 'CASH', department: 'TOURS', currency: 'USD' });
  assert.equal(tours.box?.code, 'CB-TOURS');

  const folio = await resolvePaymentContainer(db as never, 1,
    { methodCode: 'FOLIO', department: 'FRONT_DESK', currency: 'EGP' });
  assert.equal(folio.container, null);
  assert.equal(folio.box, null);

  const bankEgp = await resolvePaymentContainer(db as never, 1,
    { methodCode: 'BANK_INSTAPAY', department: 'FRONT_DESK', currency: 'EGP' });
  assert.equal(bankEgp.container?.name_ar, 'إنستاباي / تحويل بنكي');
  assert.equal(bankEgp.container?.kind, 'BANK');
  assert.deepEqual(bankEgp.choices, [], 'one EGP account: automatic');
  // Muhammad 2026-12-29 (101): the USD Booking account is
  // accommodation only — tours/buffet USD bank transfer refuses.
  const bankUsd = await resolvePaymentContainer(db as never, 1,
    { methodCode: 'BANK_TRANSFER', department: 'FRONT_DESK', currency: 'USD' });
  assert.equal(bankUsd.container?.name_ar, 'حساب بوكينج الدولاري');
  await assert.rejects(
    resolvePaymentContainer(db as never, 1,
      { methodCode: 'BANK_TRANSFER', department: 'TOURS', currency: 'USD' }),
    (e: any) => e.code === 'CURRENCY_WITHOUT_CONTAINER'
  );
  const wallet = await resolvePaymentContainer(db as never, 1,
    { methodCode: 'WALLET', department: 'FB', currency: 'EGP' });
  assert.equal(wallet.container?.name_ar, 'محفظة اتصالات كاش');
  assert.deepEqual(wallet.choices, [], 'single Etisalat wallet: automatic');
  const fawry = await resolvePaymentContainer(db as never, 1,
    { methodCode: 'FAWRY', department: 'FRONT_DESK', currency: 'EGP' });
  assert.equal(fawry.container?.kind, 'FAWRY');
});

test('resolver refuses cheque, EUR/SAR, currency without container, bad department/method', async () => {
  const db = getDb();
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ methodCode: 'CHEQUE', department: 'FRONT_DESK', currency: 'EGP' }, /الشيك مش من طرق الدفع/],
    [{ methodCode: 'CASH', department: 'FRONT_DESK', currency: 'EUR' }, /ملهاش حاوية تحصيل/],
    [{ methodCode: 'CASH', department: 'FRONT_DESK', currency: 'SAR' }, /الجنيه المصري أو الدولار فقط/],
    [{ methodCode: 'BANK_INSTAPAY', department: 'FRONT_DESK', currency: 'EUR' }, /ملهاش حاوية تحصيل/],
    [{ methodCode: 'WALLET', department: 'FRONT_DESK', currency: 'USD' }, /مفيش حاوية USD/],
    [{ methodCode: 'FAWRY', department: 'FRONT_DESK', currency: 'USD' }, /مفيش حاوية USD/],
    [{ methodCode: 'CASH', department: 'HACK', currency: 'EGP' }, /قسم التحصيل غير صحيح/],
    [{ methodCode: 'NOPE', department: 'FRONT_DESK', currency: 'EGP' }, /مش مفعّلة/],
  ];
  for (const [opts, pattern] of cases) {
    await assert.rejects(() => resolvePaymentContainer(db as never, 1, opts as never), pattern, JSON.stringify(opts));
  }
  // Link guard agrees: cheque, EUR and the dead InstaPay container refuse.
  const insta = one("SELECT id FROM cash_containers WHERE code = 'CNT-CB-INSTAPAY'");
  await assert.rejects(
    () => assertMethodContainerLink(db as never, 1,
      { storedMethod: 'WALLET', methodCode: 'BANK_INSTAPAY', containerId: insta.id, department: 'FRONT_DESK', currency: 'EGP' }),
    /إنستاباي مش حاوية لوحده/);
  await assert.rejects(
    () => assertMethodContainerLink(db as never, 1, { storedMethod: 'CHEQUE', containerId: 1 }),
    /الشيك مش من طرق الدفع/);
});

test('endpoint: resolve + list over HTTP, Arabic refusals', async () => {
  const token = await login('manager');
  const ok = await api('/api/payment-methods/resolve?methodCode=CASH&department=LAUNDRY&currency=EGP', { token });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.container.code, 'CNT-LAUNDRY-CASH');
  assert.equal(ok.json.box.code, 'CB-LAUNDRY');
  assert.deepEqual(ok.json.choices, []);
  const eur = await api('/api/payment-methods/resolve?methodCode=CASH&department=FRONT_DESK&currency=EUR', { token });
  assert.equal(eur.status, 409);
  assert.match(String(eur.json.message), /ملهاش حاوية تحصيل/);
  const cheque = await api('/api/payment-methods/resolve?methodCode=CHEQUE&department=FRONT_DESK&currency=EGP', { token });
  assert.equal(cheque.status, 400);
  const createCheque = await api('/api/payment-methods',
    { method: 'POST', token, body: { code: 'CHEQUE', nameAr: 'شيك' } });
  assert.equal(createCheque.status, 400, 'manager cannot create a cheque method');
  const bank = one("SELECT id FROM cash_containers WHERE code = 'CNT-CB-BANK'");
  const badLink = await api('/api/payment-methods/links',
    { method: 'POST', token, body: { methodCode: 'CASH', containerId: bank.id, department: 'FRONT_DESK' } });
  assert.equal(badLink.status, 409, 'cash method never links the bank account');
});

function addAccount(code: string, nameAr: string, kind: string, method: string, accountRef = ''): number {
  const src = one('SELECT account_id, primary_box_id FROM cash_containers WHERE kind = ? AND currency = ? LIMIT 1', kind, 'EGP');
  const res = run(
    `INSERT INTO cash_containers (property_id, code, name_ar, name_en, kind, currency, account_id, opening_balance, current_balance, primary_box_id, provider, account_ref, is_shared, is_mirror, is_active)
     VALUES (1, ?, ?, ?, ?, 'EGP', ?, 0, 0, ?, '', ?, 0, 0, 1)`,
    code, nameAr, code, kind, src.account_id, src.primary_box_id, accountRef);
  const id = Number(res.lastInsertRowid);
  run('INSERT INTO cash_box_containers (property_id, cash_box_id, container_id, balance) VALUES (1, ?, ?, 0)',
    src.primary_box_id, id);
  run('INSERT INTO payment_method_containers (property_id, method_code, container_id, department, is_default) VALUES (1, ?, ?, ?, 0)',
    method, id, 'FRONT_DESK');
  return id;
}
function removeAccount(id: number) {
  run('DELETE FROM payment_method_containers WHERE container_id = ?', id);
  run('DELETE FROM cash_box_containers WHERE container_id = ?', id);
  run('DELETE FROM cash_containers WHERE id = ?', id);
}

test('two bank accounts: choices shown, ambiguity refused until accountId picks one', async () => {
  const db = getDb();
  const second = addAccount('CNT-TEST-BANK2', 'حساب بنكي تاني', 'BANK', 'BANK_INSTAPAY');
  try {
    const methods = await listPaymentMethods(db as never, 1, 'FRONT_DESK');
    const bank = methods.find((m) => m.code === 'BANK_INSTAPAY')!;
    assert.equal(bank.choices.length, 2, 'choices only because two EGP accounts');
    assert.ok(bank.choices.every((c) => c.currency === 'EGP'));
    await assert.rejects(
      () => resolvePaymentContainer(db as never, 1,
        { methodCode: 'BANK_INSTAPAY', department: 'FRONT_DESK', currency: 'EGP' }),
      (err: any) => err.code === 'ACCOUNT_CHOICE_REQUIRED' && err.choices.length === 2
        && /اختر الحساب/.test(err.message));
    const picked = await resolvePaymentContainer(db as never, 1,
      { methodCode: 'BANK_INSTAPAY', department: 'FRONT_DESK', currency: 'EGP', accountId: second });
    assert.equal(picked.container?.id, second);
    assert.equal(picked.choices.length, 2);
    await assert.rejects(
      () => resolvePaymentContainer(db as never, 1,
        { methodCode: 'BANK_INSTAPAY', department: 'FRONT_DESK', currency: 'EGP', accountId: 999999 }),
      /مش من الحسابات المرتبطة/);
    // USD still has one account: automatic, no choice.
    const usd = await resolvePaymentContainer(db as never, 1,
      { methodCode: 'BANK_INSTAPAY', department: 'FRONT_DESK', currency: 'USD' });
    assert.equal(usd.container?.name_ar, 'حساب بوكينج الدولاري');
    assert.deepEqual(usd.choices, []);
    const token = await login('manager');
    const amb = await api('/api/payment-methods/resolve?methodCode=BANK_INSTAPAY&department=FRONT_DESK&currency=EGP', { token });
    assert.equal(amb.status, 409);
    assert.equal(amb.json.error, 'ACCOUNT_CHOICE_REQUIRED');
    assert.equal(amb.json.choices.length, 2);
    const chosen = await api(
      `/api/payment-methods/resolve?methodCode=BANK_INSTAPAY&department=FRONT_DESK&currency=EGP&accountId=${second}`, { token });
    assert.equal(chosen.status, 200);
    assert.equal(chosen.json.container.id, second);
  } finally {
    removeAccount(second);
  }
});

test('two wallets (two numbers): choices shown, ambiguity refused until accountId picks one', async () => {
  const db = getDb();
  const second = addAccount('CNT-TEST-WALLET2', 'محفظة اتصالات كاش 0111', 'WALLET', 'WALLET', '0111');
  try {
    const methods = await listPaymentMethods(db as never, 1, 'FRONT_DESK');
    const wallet = methods.find((m) => m.code === 'WALLET')!;
    assert.equal(wallet.choices.length, 2);
    await assert.rejects(
      () => resolvePaymentContainer(db as never, 1,
        { methodCode: 'WALLET', department: 'FRONT_DESK', currency: 'EGP' }),
      (err: any) => err.code === 'ACCOUNT_CHOICE_REQUIRED' && /اختر المحفظة/.test(err.message));
    const picked = await resolvePaymentContainer(db as never, 1,
      { methodCode: 'WALLET', department: 'FRONT_DESK', currency: 'EGP', accountId: second });
    assert.equal(picked.container?.id, second);
    assert.equal(picked.container?.account_ref, '0111');
  } finally {
    removeAccount(second);
  }
  const back = await resolvePaymentContainer(db as never, 1,
    { methodCode: 'WALLET', department: 'FRONT_DESK', currency: 'EGP' });
  assert.deepEqual(back.choices, [], 'back to one wallet: automatic again');
});

test('migration 100 merges a live InstaPay container into the bank with a balanced journal', async () => {
  // Rewind to the pre-100 shape, then run the migration itself.
  const main = one("SELECT id FROM cash_boxes WHERE code = 'CB-MAIN'");
  const bank = one("SELECT * FROM cash_containers WHERE code = 'CNT-CB-BANK'");
  const insta = one("SELECT * FROM cash_containers WHERE code = 'CNT-CB-INSTAPAY'");
  run("UPDATE cash_containers SET name_ar = 'النقدية المشتركة' WHERE code = 'CNT-CB-FB'");
  run("UPDATE cash_containers SET name_ar = 'الحساب البنكي الرئيسي', current_balance = 350000 WHERE id = ?", bank.id);
  run('UPDATE cash_box_containers SET balance = 350000 WHERE container_id = ? AND cash_box_id = ?', bank.id, main.id);
  run("UPDATE cash_containers SET is_active = 1, current_balance = 20000 WHERE id = ?", insta.id);
  run('UPDATE cash_box_containers SET balance = 20000 WHERE container_id = ? AND cash_box_id = ?', insta.id, main.id);
  run(`INSERT INTO payment_method_containers (property_id, method_code, container_id, department, is_default)
       VALUES (1, 'BANK_INSTAPAY', ?, 'FRONT_DESK', 1) ON CONFLICT DO NOTHING`, insta.id);
  run("UPDATE cash_containers SET name_ar = 'محفظة فودافون كاش', provider = 'VODAFONE_CASH' WHERE code = 'CNT-CB-VODACASH'");
  const eur = one("SELECT id FROM cash_containers WHERE code = 'CNT-EUR-CASH'");
  run('UPDATE cash_containers SET is_active = 1 WHERE id = ?', eur.id);
  run(`INSERT INTO payment_method_containers (property_id, method_code, container_id, department, is_default)
       VALUES (1, 'CASH', ?, 'FRONT_DESK', 0) ON CONFLICT DO NOTHING`, eur.id);
  run(`INSERT INTO payment_methods (property_id, code, name_ar, sort_order, is_active, is_default, needs_container)
       VALUES (1, 'CHEQUE', 'شيك', 8, 1, 0, 1) ON CONFLICT(property_id, code) DO UPDATE SET is_active = 1`);
  run('UPDATE cash_boxes SET parent_box_id = NULL WHERE property_id = 1');
  const totalBefore = one('SELECT COALESCE(SUM(current_balance),0) AS t FROM cash_containers WHERE is_active = 1').t;
  const boxBefore = all('SELECT id, current_balance FROM cash_boxes ORDER BY id');

  migration100.up(raw());

  const byCode = (code: string) => one('SELECT * FROM cash_containers WHERE code = ?', code);
  assert.equal(byCode('CNT-CB-FB').name_ar, 'نقدي مصري');
  assert.equal(byCode('CNT-CB-BANK').name_ar, 'إنستاباي / تحويل بنكي');
  assert.equal(byCode('CNT-CB-BANK').current_balance, 370000);
  assert.equal(byCode('CNT-CB-INSTAPAY').is_active, 0);
  assert.equal(byCode('CNT-CB-INSTAPAY').current_balance, 0);
  assert.equal(one('SELECT COALESCE(SUM(balance),0) AS t FROM cash_box_containers WHERE container_id = ?', insta.id).t, 0);
  assert.equal(one('SELECT balance FROM cash_box_containers WHERE container_id = ? AND cash_box_id = ?', bank.id, main.id).balance, 370000);
  assert.equal(byCode('CNT-CB-VODACASH').name_ar, 'محفظة اتصالات كاش');
  assert.equal(byCode('CNT-EUR-CASH').is_active, 0);
  assert.equal(one('SELECT COUNT(*) AS n FROM payment_method_containers WHERE container_id IN (?, ?)', insta.id, eur.id).n, 0);
  assert.equal(one("SELECT is_active FROM payment_methods WHERE code = 'CHEQUE'").is_active, 0);
  assert.equal(one("SELECT parent_box_id FROM cash_boxes WHERE code = 'CB-FD'").parent_box_id, main.id);
  assert.equal(one('SELECT COALESCE(SUM(current_balance),0) AS t FROM cash_containers WHERE is_active = 1').t, totalBefore,
    'container total preserved');
  assert.deepEqual(all('SELECT id, current_balance FROM cash_boxes ORDER BY id'), boxBefore,
    'box balances untouched by the merge');
  const je = one("SELECT * FROM journal_entries WHERE reference_number = ?", `MERGE-INSTAPAY-100-${insta.id}`);
  assert.ok(je, 'balanced merge journal exists');
  assert.equal(je.total_debit, 20000);
  assert.equal(je.total_credit, 20000);
  const lines = all('SELECT * FROM journal_lines WHERE journal_entry_id = ? ORDER BY debit DESC', je.id);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].account_id, bank.account_id, 'Dr bank account');
  assert.equal(lines[0].debit, 20000);
  assert.equal(lines[1].account_id, insta.account_id, 'Cr InstaPay account');
  assert.equal(lines[1].credit, 20000);
  const txs = all('SELECT * FROM cash_container_transactions WHERE journal_entry_id = ? ORDER BY signed_amount ASC', je.id);
  assert.deepEqual(txs.map((t: any) => [t.container_id, t.signed_amount]),
    [[insta.id, -20000], [bank.id, 20000]]);
});
