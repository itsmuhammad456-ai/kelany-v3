import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseSqlTs } from '../server/services/reservationService.ts';
import { normalizePgTimestamp } from '../server/db/pg.ts';
import { parseDeadlineMs } from '../src/lib/bookingConfirmation.ts';

// P0s found live on Postgres (Supabase) 2026-12-23, all invisible on
// SQLite — reproduced on a local Postgres 16 before fixing:
// 1. POST /payments + /payments/split 500 (22007): base-currency FX
//    sent exchange_rate_at='' into a timestamptz column.
// 2. Board / bookings / dashboard 500 (42883 numeric * text) once a
//    booking existed: CASE bk.currency WHEN ? THEN ? inferred the
//    rate param as text.
// 3. Housekeeping board 500 (42804): COALESCE(vip_level, 0) > 0 —
//    vip_level is TEXT ('STANDARD'/'GOLD'/'VIP').
// 4. Tentative extend shortened the deadline ~22h: PG timestamptz
//    text '...+00' parsed to NaN, extend fell back to now+hours.
// 5. /settings ~41s: the layout FX pill read live rates for every
//    currency sequentially on every page.

const read = (p: string) => fs.readFileSync(path.resolve(p), 'utf8');

test('parseSqlTs parses Postgres timestamptz text (+00) and house format alike', () => {
  const expected = Date.UTC(2026, 11, 24, 13, 20, 45);
  assert.equal(parseSqlTs('2026-12-24 13:20:45+00'), expected);
  assert.equal(parseSqlTs('2026-12-24 13:20:45.123+00'), expected + 123);
  assert.equal(parseSqlTs('2026-12-24 13:20:45'), expected);
  assert.equal(parseSqlTs('2026-12-24T13:20:45Z'), expected);
  assert.ok(Number.isNaN(parseSqlTs(null)));
});

test('frontend parseDeadlineMs parses Postgres timestamptz text (+00)', () => {
  assert.equal(parseDeadlineMs('2026-12-24 13:20:45+00'), Date.UTC(2026, 11, 24, 13, 20, 45));
  assert.equal(parseDeadlineMs('2026-12-24 13:20:45'), Date.UTC(2026, 11, 24, 13, 20, 45));
});

test('normalizePgTimestamp yields the SQLite house format', () => {
  assert.equal(normalizePgTimestamp('2026-12-23 13:16:15.128148+00'), '2026-12-23 13:16:15');
  assert.equal(normalizePgTimestamp('2026-12-23 13:16:15'), '2026-12-23 13:16:15');
});

test('dialect guards: no bare THEN ? rate, no vip_level numeric compare, no empty exchange_rate_at', () => {
  const reservation = read('server/services/reservationService.ts');
  assert.ok(!reservation.includes("return 'WHEN ? THEN ?';"), 'rate CASE must force numeric: THEN (? * 1.0)');
  assert.ok(reservation.includes("return 'WHEN ? THEN (? * 1.0)';"));

  const ops = read('server/routes/operationsRoutes.ts');
  assert.ok(!ops.includes('COALESCE(g.vip_level, 0)'), 'vip_level is TEXT — compare as text');

  const finance = read('server/routes/financeRoutes.ts');
  assert.ok(!finance.includes("exchangeRateAt: ''"), "exchange_rate_at is timestamptz on PG — '' is 22007");
  assert.ok(!finance.includes("fx.fetchedAt || ''"));
  assert.ok(finance.includes('exchangeRateAt: null'));
});

test('layout FX pill is stored-only (no live fetch per page load)', () => {
  const layout = read('src/components/Layout.tsx');
  assert.ok(layout.includes('/api/fx/rates/all?stored=1'));
});
