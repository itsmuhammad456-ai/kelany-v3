import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';
import { assertMethodContainerLink, defaultContainerFor, listPaymentMethods } from '../server/services/paymentMethodService.ts';

/**
 * Payment methods ↔ containers (Muhammad, 2026-12-29): cash first and
 * default, folio second, bank+InstaPay one method, Fawry its own,
 * e-wallet one method with linked wallets, no cheque, a currency only
 * where a linked active container holds it, laundry cash in the
 * laundry container (CB-MAIN is only the aggregate). Synthetic seed.
 */
const dbPath = path.resolve(`./data/kelany-paymethods-${Date.now()}.db`);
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

test('methods ordered cash, folio, bank/instapay one, fawry, wallet — no cheque', async () => {
  const db = getDb();
  const methods = await listPaymentMethods(db as never, 1, 'LAUNDRY');
  const codes = methods.map((m) => m.code);
  assert.deepEqual(codes.slice(0, 5), ['CASH', 'FOLIO', 'BANK_INSTAPAY', 'FAWRY', 'WALLET']);
  assert.equal(methods[0].is_default, true);
  assert.ok(!codes.includes('CHEQUE'));
  const bank = methods.find((m) => m.code === 'BANK_INSTAPAY')!;
  const kinds = new Set(bank.containers.map((c: any) => c.kind));
  assert.ok(kinds.has('BANK') && !kinds.has('INSTAPAY'), 'one bank account container under the bank/instapay method');
  const wallet = methods.find((m) => m.code === 'WALLET')!;
  assert.ok(wallet.containers.every((c: any) => c.kind === 'WALLET'));
});

test('laundry cash default is the laundry container, not main', async () => {
  const db = getDb();
  const id = await defaultContainerFor(db as never, 1, 'CASH', 'LAUNDRY', 'EGP');
  const row = await db.prepare('SELECT code FROM cash_containers WHERE id = ?').get(id) as { code: string };
  assert.equal(row.code, 'CNT-LAUNDRY-CASH');
  const box = await db.prepare("SELECT code FROM cash_boxes WHERE department = 'LAUNDRY'").get() as { code: string };
  assert.equal(box.code, 'CB-LAUNDRY');
});

test('cheque refused, unlinked container refused, linked accepted', async () => {
  const db = getDb();
  await assert.rejects(
    () => assertMethodContainerLink(db as never, 1, { storedMethod: 'CHEQUE', containerId: 1 }),
    /الشيك مش من طرق الدفع/
  );
  const bank = await db.prepare("SELECT id FROM cash_containers WHERE kind = 'BANK' AND currency = 'EGP' LIMIT 1").get() as { id: number };
  await assert.rejects(
    () => assertMethodContainerLink(db as never, 1, { storedMethod: 'CASH', containerId: bank.id, department: 'LAUNDRY' }),
    /مش مرتبطة بطريقة الدفع/
  );
  await assertMethodContainerLink(db as never, 1, { storedMethod: 'BANK_TRANSFER', containerId: bank.id, department: 'LAUNDRY' });
});

test('currency without linked container does not appear; API serves ordered methods', async () => {
  const db = getDb();
  const methods = await listPaymentMethods(db as never, 1, 'TOURS');
  const cash = methods.find((m) => m.code === 'CASH')!;
  assert.ok(!cash.currencies.includes('SAR'), 'no SAR container -> SAR never appears');
  const token = await login('manager');
  const r = await api('/api/payment-methods?department=LAUNDRY', { token });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.methods[0].code, 'CASH');
  assert.equal(r.json.methods[1].code, 'FOLIO');
  assert.ok(!JSON.stringify(r.json).includes('CHEQUE'));
});
