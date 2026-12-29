import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb as getRawDb } from '../server/db/connection.ts';
import { getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';
import { migration101 } from '../server/db/migrations/101_usd_bank_front_desk_only.ts';
import {
  assertMethodContainerLink, listPaymentMethods, resolvePaymentContainer,
} from '../server/services/paymentMethodService.ts';

/**
 * Payment availability = department + currency + container
 * (Muhammad, 2026-12-29): «انا اخترت دولار ليه ظهر ليه تحويل بنكي
 * انستا باي في البوفية؟ … الحساب الدولاري هيرتبط بخزنة الاقامة
 * فقط». The Booking USD bank account was auto-linked to every
 * department. Now: buffet/laundry/tours USD = cash (+folio) only,
 * InstaPay is EGP-only, USD transfer only at FRONT_DESK, and a
 * stale/hand-made USD bank link outside FRONT_DESK neither lists
 * nor resolves. Balances/history untouched by migration 101.
 */
const dbPath = path.resolve(`./data/kelany-payavail29-${Date.now()}.db`);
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
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(dbPath + suffix); } catch { /* already gone */ }
  }
});

test('USD bank account links to FRONT_DESK only; buffet USD has no bank/InstaPay', async () => {
  const db = getDb();
  const pid = Number(one('SELECT id FROM properties ORDER BY id LIMIT 1').id);
  // Seed state: USD bank container exists and is linked.
  const usdBank = one("SELECT id, code FROM cash_containers WHERE property_id = ? AND kind = 'BANK' AND UPPER(currency) = 'USD'", pid);
  assert.ok(usdBank, 'USD bank container seeded');

  for (const dept of ['FB', 'LAUNDRY', 'TOURS', 'GENERAL']) {
    const methods = await listPaymentMethods(db, pid, dept);
    const bank = methods.find((m: any) => m.code === 'BANK_INSTAPAY');
    assert.ok(bank, `${dept} bank method listed for EGP`);
    assert.deepEqual(bank!.currencies, ['EGP'], `${dept}: InstaPay/transfer EGP only, no USD`);
    await assert.rejects(
      resolvePaymentContainer(db, pid, { methodCode: 'BANK_INSTAPAY', department: dept, currency: 'USD' }),
      (e: any) => e.code === 'CURRENCY_WITHOUT_CONTAINER',
      `${dept} USD bank transfer refused`
    );
    // Cash USD still collects in the department.
    const cash = await resolvePaymentContainer(db, pid, { methodCode: 'CASH', department: dept, currency: 'USD' });
    assert.equal(cash.container?.currency, 'USD', `${dept} cash USD resolves`);
  }

  // Accommodation: USD transfer -> Booking dollar account, EGP -> InstaPay account.
  const fd = await listPaymentMethods(db, pid, 'FRONT_DESK');
  assert.deepEqual(fd.find((m: any) => m.code === 'BANK_INSTAPAY')!.currencies, ['EGP', 'USD']);
  const usd = await resolvePaymentContainer(db, pid, { methodCode: 'BANK_INSTAPAY', department: 'FRONT_DESK', currency: 'USD' });
  assert.equal(Number(usd.container?.id), Number(usdBank.id), 'FRONT_DESK USD -> Booking account');
  const egp = await resolvePaymentContainer(db, pid, { methodCode: 'BANK_INSTAPAY', department: 'FB', currency: 'EGP' });
  assert.equal(egp.container?.currency, 'EGP', 'buffet EGP InstaPay still works');
});

test('stale USD bank link outside FRONT_DESK neither lists nor resolves; migration 101 unlinks, balances kept', async () => {
  const db = getDb();
  const pid = Number(one('SELECT id FROM properties ORDER BY id LIMIT 1').id);
  const usdBank = one("SELECT id, current_balance FROM cash_containers WHERE property_id = ? AND kind = 'BANK' AND UPPER(currency) = 'USD'", pid);
  run('UPDATE cash_containers SET current_balance = 123.45 WHERE id = ?', usdBank.id);
  // Recreate the old wrong auto-links.
  for (const dept of ['FB', 'LAUNDRY', 'TOURS', 'GENERAL']) {
    run(`INSERT INTO payment_method_containers (property_id, method_code, container_id, department, is_default)
         VALUES (?, 'BANK_INSTAPAY', ?, ?, 0) ON CONFLICT DO NOTHING`, pid, usdBank.id, dept);
  }
  const fb = await listPaymentMethods(db, pid, 'FB');
  assert.deepEqual(fb.find((m: any) => m.code === 'BANK_INSTAPAY')!.currencies, ['EGP'], 'stale link hidden');
  await assert.rejects(
    resolvePaymentContainer(db, pid, { methodCode: 'BANK_INSTAPAY', department: 'FB', currency: 'USD' }),
    (e: any) => e.code === 'CURRENCY_WITHOUT_CONTAINER'
  );
  await assert.rejects(
    assertMethodContainerLink(db, pid, {
      storedMethod: 'BANK_TRANSFER', methodCode: 'BANK_INSTAPAY',
      containerId: usdBank.id, department: 'FB', currency: 'USD',
    }),
    (e: any) => e.code === 'CONTAINER_NOT_LINKED'
  );

  migration101.up(raw());
  const links = all(
    `SELECT department FROM payment_method_containers
     WHERE property_id = ? AND method_code = 'BANK_INSTAPAY' AND container_id = ? ORDER BY department`,
    pid, usdBank.id
  ).map((r: any) => r.department);
  assert.deepEqual(links, ['FRONT_DESK'], 'only accommodation link remains');
  assert.equal(Number(one('SELECT current_balance FROM cash_containers WHERE id = ?', usdBank.id).current_balance), 123.45, 'balance untouched');
});

test('manager cannot re-link USD bank outside FRONT_DESK via API', async () => {
  const login = await api('/api/auth/login', { method: 'POST', body: { username: 'manager', password: 'Kelany@2026' } });
  assert.equal(login.status, 200);
  const token = String(login.json.token);
  const pid = Number(one('SELECT id FROM properties ORDER BY id LIMIT 1').id);
  const usdBank = one("SELECT id FROM cash_containers WHERE property_id = ? AND kind = 'BANK' AND UPPER(currency) = 'USD'", pid);
  const bad = await api('/api/payment-methods/links', {
    method: 'POST', token,
    body: { methodCode: 'BANK_INSTAPAY', department: 'FB', containerId: usdBank.id, linked: true },
  });
  assert.equal(bad.status, 409);
  assert.match(String(bad.json.message || ''), /الإقامة بس/);
  const list = await api('/api/payment-methods?department=FB', { token });
  const bank = list.json.methods.find((m: any) => m.code === 'BANK_INSTAPAY');
  assert.deepEqual(bank!.currencies, ['EGP']);
});
