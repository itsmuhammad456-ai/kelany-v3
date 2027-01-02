// QA 2027-01-02 — إدارة الأداء والسرعة.
// Regression bound for the owner-report fix: GET /owner-reports used
// to call getTrialBalance(), which computes ALL-TIME cumulative
// balances for every postable account (full journal scan, ~95ms of
// a ~124ms month report at 72k journal lines locally) although the
// report only reads the period totals. It now aggregates the period
// only, grouped by account with the same per-account rounding, so
// trialBalancePeriodDebit/Credit/Balanced must stay identical to
// getTrialBalance's period totals — including fractional cents,
// REVERSED entries, CLOSING journals (counted in trial totals even
// though revenue/expense breakdown excludes them), DRAFT exclusion
// and non-postable account exclusion. Synthetic QA0102 data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { getTrialBalance } from '../server/services/accountingService.ts';

const dbPath = path.join(os.tmpdir(), `kelany-qa0102-speed-${process.pid}.db`);
let server: http.Server;
let base = '';
let sqlSeen: string[] = [];

async function api(url: string, token: string) {
  const res = await fetch(`${base}${url}`, { headers: { Authorization: `Bearer ${token}` } });
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text), bytes: Buffer.byteLength(text), text };
}

test.before(async () => {
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  const app = createApp({ dbPath, seed: true });
  const db: any = getDb();
  const rev = db.prepare("SELECT id FROM chart_of_accounts WHERE code='4101'").get().id;
  const exp = db.prepare("SELECT id FROM chart_of_accounts WHERE account_type='EXPENSE' AND is_postable=true ORDER BY code LIMIT 1").get().id;
  const cash = db.prepare("SELECT id FROM chart_of_accounts WHERE code='1101'").get().id;
  const nonPostable = db.prepare('SELECT id FROM chart_of_accounts WHERE is_postable=false ORDER BY code LIMIT 1').get()?.id;

  db.exec('BEGIN');
  const insJe = db.prepare(
    `INSERT INTO journal_entries (property_id, entry_number, entry_date, source_module, description, status, total_debit, total_credit, created_by, created_at)
     VALUES (1,?,?,?,?,?,?,?,1,?)`
  );
  const insJl = db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?,?,?,?,?)');
  // 9,000 entries over 2025+2026 with fractional cents so per-account
  // rounding actually matters; every 97th is REVERSED, every 89th a
  // CLOSING journal, plus DRAFT and non-postable noise below.
  for (let i = 0; i < 9000; i++) {
    const year = i < 6000 ? 2026 : 2025;
    const date = `${year}-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + (i % 27)).padStart(2, '0')}`;
    const amount = 100 + (i % 7) * 0.005 + (i % 3) * 0.001;
    const status = i % 97 === 0 ? 'REVERSED' : 'POSTED';
    const source = i % 89 === 0 ? 'CLOSING' : 'QA0102';
    const je = Number(insJe.run(`QA0102-JE${i}`, date, source, 'QA0102', status, amount, amount, `${date} 10:00:00`).lastInsertRowid);
    if (i % 2 === 0) { insJl.run(je, cash, amount, 0, 'QA0102'); insJl.run(je, rev, 0, amount, 'QA0102'); }
    else { insJl.run(je, exp, amount, 0, 'QA0102'); insJl.run(je, cash, 0, amount, 'QA0102'); }
  }
  const draft = Number(insJe.run('QA0102-DRAFT', '2026-12-15', 'QA0102', 'QA0102', 'DRAFT', 777, 777, '2026-12-15 10:00:00').lastInsertRowid);
  insJl.run(draft, cash, 777, 0, 'QA0102'); insJl.run(draft, rev, 0, 777, 'QA0102');
  if (nonPostable) {
    const np = Number(insJe.run('QA0102-NONPOST', '2026-12-16', 'QA0102', 'QA0102', 'POSTED', 555, 555, '2026-12-16 10:00:00').lastInsertRowid);
    insJl.run(np, nonPostable, 555, 0, 'QA0102'); insJl.run(np, cash, 0, 555, 'QA0102');
  }
  db.exec('COMMIT');

  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql: string) => {
    const stmt = origPrepare(sql);
    return new Proxy(stmt, {
      get(t, prop) {
        const v = (t as any)[prop];
        if (typeof v === 'function' && ['all', 'get', 'run'].includes(String(prop))) {
          return (...a: any[]) => { sqlSeen.push(String(sql)); return v.apply(t, a); };
        }
        return typeof v === 'function' ? v.bind(t) : v;
      }
    });
  };

  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

test.after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  closeDatabase();
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
});

test('owner report period trial totals identical to getTrialBalance, no cumulative scan', async () => {
  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'manager', password: 'Kelany@2026' })
  });
  assert.equal(login.status, 200);
  const token = String(((await login.json()) as any).token);
  const db: any = getDb();

  for (const [url, start, end] of [
    ['/api/owner-reports?kind=month&month=2026-12', '2026-12-01', '2026-12-31'],
    ['/api/owner-reports?kind=custom&start=2026-01-01&end=2026-12-31', '2026-01-01', '2026-12-31'],
    ['/api/owner-reports?kind=month&month=2025-06', '2025-06-01', '2025-06-30']
  ] as const) {
    await api(url, token); // warm
    sqlSeen = [];
    const r = await api(url, token);
    assert.equal(r.status, 200, r.text.slice(0, 200));
    const apiSql = [...sqlSeen];
    const expected = (await getTrialBalance(db, 1, start, end)).totals;
    assert.equal(r.json.reconciliation.trialBalancePeriodDebit, expected.period_debit, `${url} debit`);
    assert.equal(r.json.reconciliation.trialBalancePeriodCredit, expected.period_credit, `${url} credit`);
    assert.equal(r.json.reconciliation.trialBalancePeriodBalanced, expected.period_is_balanced, `${url} balanced`);
    assert.ok(apiSql.length <= 13, `${url}: ${apiSql.length} SQL statements (bound 13)`);
    assert.ok(
      !apiSql.some((s) => s.includes('AS total_debit')),
      `${url}: cumulative trial-balance scan must not run`
    );
    assert.ok(r.bytes < 10000, `${url}: payload ${r.bytes} bytes (bound 10000)`);
  }
});
