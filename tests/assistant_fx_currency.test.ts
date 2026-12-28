import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { detectIntent } from '../server/services/assistantService.ts';
import { resolveExchangeContainers } from '../server/services/currencyExchangeService.ts';
import { getPortionBalance } from '../server/services/cashContainerService.ts';

/**
 * AI FX / currency + guest exchange acceptance tests (wave-3 item 1).
 *
 * READ-ONLY. The assistant never changes a rate, never sets a manual
 * rate, and never executes an exchange: every answer comes from the
 * STORED rates only (source + time), warns when a rate is older than
 * the fx_stale_hours setting (default 24h), and REFUSES a conversion
 * or an exchange quote when no stored rate is known — never 1:1.
 *
 * Planted rates (fresh seed has NO exchange_rates rows — rates arrive
 * via live fetch and cache, so the tests plant them with controlled
 * fetched_at: fresh vs stale):
 * - USD→EGP 54.00, source open.er-api.com, fresh (now).
 * - EUR→EGP 58.56, source open.er-api.com, fresh (now).
 * - SAR→EGP 14.40, source frankfurter, STALE (3 days ago).
 * - GBP: no row (unknown). AED: no row (unknown).
 *
 * Computed expectations (exact, no rounding games):
 * - 100 USD = 5,400.00 EGP; 200 USD = 10,800.00 EGP.
 * - 100 EUR → USD cross via EGP: 58.56/54 × 100 = 108.44 USD.
 * - 2,000 EGP → USD: 2,000/54 = 37.04 USD.
 * - 1 EGP = 1/54 USD ≈ 0.0185 (reverse-row inversion).
 *
 * Every live test boots its own FRESH-SEED app+DB. Base currency EGP.
 * Gate: `cash.view` (manager / accountant / reception hold it;
 * housekeeping does not). No salaries ever appear in any answer.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-fx-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  const { setupWebSocket } = await import('../server/ws.ts');
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try {
          fs.unlinkSync(dbPath + suffix);
        } catch {
          // ignore cleanup race
        }
      }
    }
  };
  return { baseUrl, close };
}

function makeApi(baseUrl: string) {
  return async (
    urlPath: string,
    options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
  ) => {
    const headers: Record<string, string> = { ...(options.headers || {}) };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, text, json: json as Record<string, any> | null };
  };
}

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `login ${username} should succeed: ${res.text}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json!.token);
}

async function ask(api: ReturnType<typeof makeApi>, token: string, question: string) {
  const res = await api('/api/assistant/ask', { method: 'POST', token, body: { question } });
  assert.equal(res.status, 200, `ask should succeed: ${res.text}`);
  return res.json!;
}

/** Plant the controlled stored rates (fresh seed has none). */
async function plantRates() {
  const db = getDb();
  const now = new Date().toISOString();
  const stale = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
  const ins = db.prepare(
    'INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at, is_manual) VALUES (1, ?, ?, ?, ?, ?, 0)'
  );
  await ins.run('USD', 'EGP', 54.0, 'open.er-api.com', now);
  await ins.run('EUR', 'EGP', 58.56, 'open.er-api.com', now);
  await ins.run('SAR', 'EGP', 14.4, 'frankfurter', stale);
}

/* ------------------------------------------------------------------ */
/* detection (pure — no server)                                        */
/* ------------------------------------------------------------------ */

test('detection: «سعر الدولار كام النهاردة؟» → fx_rate (USD)', () => {
  const d = detectIntent('سعر الدولار كام النهاردة؟');
  assert.equal(d.intent, 'fx_rate');
  assert.equal(d.fxFromCurrency, 'USD');
});

test('detection: «اليورو بكام؟» → fx_rate (EUR)', () => {
  const d = detectIntent('اليورو بكام؟');
  assert.equal(d.intent, 'fx_rate');
  assert.equal(d.fxFromCurrency, 'EUR');
});

test('detection: «سعر الجنيه الإسترليني كام؟» → fx_rate (GBP, not EGP)', () => {
  const d = detectIntent('سعر الجنيه الإسترليني كام؟');
  assert.equal(d.intent, 'fx_rate');
  assert.equal(d.fxFromCurrency, 'GBP');
});

test('detection: «سعر الريال السعودي كام؟» → fx_rate (SAR)', () => {
  const d = detectIntent('سعر الريال السعودي كام؟');
  assert.equal(d.intent, 'fx_rate');
  assert.equal(d.fxFromCurrency, 'SAR');
});

test('detection: «حوّل 100 دولار لكام جنيه؟» → fx_convert 100 USD→EGP', () => {
  const d = detectIntent('حوّل 100 دولار لكام جنيه؟');
  assert.equal(d.intent, 'fx_convert');
  assert.equal(d.fxAmount, 100);
  assert.equal(d.fxFromCurrency, 'USD');
  assert.equal(d.fxToCurrency, 'EGP');
});

test('detection: «100 دولار كام جنيه؟» (no verb) → fx_convert', () => {
  const d = detectIntent('100 دولار كام جنيه؟');
  assert.equal(d.intent, 'fx_convert');
  assert.equal(d.fxAmount, 100);
  assert.equal(d.fxFromCurrency, 'USD');
  assert.equal(d.fxToCurrency, 'EGP');
});

test('detection: Eastern digits «حوّل ١٠٠ دولار لكام جنيه؟» → fx_convert 100', () => {
  const d = detectIntent('حوّل ١٠٠ دولار لكام جنيه؟');
  assert.equal(d.intent, 'fx_convert');
  assert.equal(d.fxAmount, 100);
  assert.equal(d.fxFromCurrency, 'USD');
});

test('detection: «إيه عملات الفندق؟» → fx_currencies', () => {
  const d = detectIntent('إيه عملات الفندق؟');
  assert.equal(d.intent, 'fx_currencies');
});

test('detection: «الضيف عايز يبدّل 200 دولار» → fx_exchange 200 USD', () => {
  const d = detectIntent('الضيف عايز يبدّل 200 دولار');
  assert.equal(d.intent, 'fx_exchange');
  assert.equal(d.fxAmount, 200);
  assert.equal(d.fxFromCurrency, 'USD');
});

test('detection: «يبدّل 2000 جنيه لدولار» → fx_exchange 2000 EGP→USD', () => {
  const d = detectIntent('يبدّل 2000 جنيه لدولار');
  assert.equal(d.intent, 'fx_exchange');
  assert.equal(d.fxAmount, 2000);
  assert.equal(d.fxFromCurrency, 'EGP');
  assert.equal(d.fxToCurrency, 'USD');
});

test('detection: «غيّر سعر الدولار» → fx_action (not price_action)', () => {
  const d = detectIntent('غيّر سعر الدولار');
  assert.equal(d.intent, 'fx_action');
});

test('detection: «حدّث أسعار الصرف» → fx_action', () => {
  const d = detectIntent('حدّث أسعار الصرف');
  assert.equal(d.intent, 'fx_action');
});

test('detection regression: «سعر الدبل بالدولار كام؟» → price_suggest, NOT fx', () => {
  const d = detectIntent('سعر الدبل بالدولار كام؟');
  assert.equal(d.intent, 'price_suggest');
});

test('detection regression: «غيّر سعر غرفة 101 لـ 900» → price_action, NOT fx_action', () => {
  const d = detectIntent('غيّر سعر غرفة 101 لـ 900');
  assert.equal(d.intent, 'price_action');
});

test('detection regression: quoted review with «سعر الدولار» → rr_review_negative, NOT fx', () => {
  const d = detectIntent('رد على تقييم سلبي: سعر الدولار غالي والخدمة وحشة');
  assert.equal(d.intent, 'rr_review_negative');
});

test('detection regression: «اشرح فاتورة ضيف غرفة 101» → folio_explain, NOT fx', () => {
  const d = detectIntent('اشرح فاتورة ضيف غرفة 101');
  assert.equal(d.intent, 'folio_explain');
});

test('detection regression: «حوّل مبلغ للبوفيه» → money_action, NOT fx', () => {
  const d = detectIntent('حوّل مبلغ للبوفيه');
  assert.equal(d.intent, 'money_action');
});

test('detection regression: «حول 500 جنيه من خزينة الاستقبال للخزينة الرئيسية» → money_action, NOT fx_convert', () => {
  const d = detectIntent('حول 500 جنيه من خزينة الاستقبال للخزينة الرئيسية');
  assert.equal(d.intent, 'money_action');
});

test('detection regression: «حوّل 500 جنيه للبوفيه» → money_action, NOT fx_convert', () => {
  const d = detectIntent('حوّل 500 جنيه للبوفيه');
  assert.equal(d.intent, 'money_action');
});

test('detection: bare «حوّل 100 دولار» (no target) → fx_convert, defaults to base', () => {
  const d = detectIntent('حوّل 100 دولار');
  assert.equal(d.intent, 'fx_convert');
  assert.equal(d.fxAmount, 100);
  assert.equal(d.fxFromCurrency, 'USD');
});

/* ------------------------------------------------------------------ */
/* live answers (fresh-seed app+DB, planted rates)                     */
/* ------------------------------------------------------------------ */

test('live: fx_rate USD as manager — 54.00, source, fresh, no stale warning', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    await plantRates();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'سعر الدولار كام النهاردة؟');
    assert.equal(res.intent, 'fx_rate');
    assert.match(res.answer, /54\.00/);
    assert.match(res.answer, /open\.er-api\.com/);
    assert.doesNotMatch(res.answer, /قديم/);
    assert.equal(res.rich.kind, 'fx');
    assert.equal(res.rich.section, 'rate');
    assert.equal(res.rich.rate, 54);
    assert.equal(res.rich.fromCurrency, 'USD');
    assert.equal(res.rich.toCurrency, 'EGP');
    assert.equal(res.rich.stale, false);
    assert.equal(res.rich.unknown, false);
  } finally {
    await close();
  }
});

test('live: fx_rate SAR as manager — stale warning (3 days > 24h)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    await plantRates();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'سعر الريال السعودي كام؟');
    assert.equal(res.intent, 'fx_rate');
    assert.match(res.answer, /14\.40/);
    assert.match(res.answer, /frankfurter/);
    assert.match(res.answer, /قديم/);
    assert.match(res.answer, /24 ساعة/);
    assert.equal(res.rich.rate, 14.4);
    assert.equal(res.rich.stale, true);
  } finally {
    await close();
  }
});

test('live: fx_rate GBP as manager — unknown, refuses, never 1:1', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    await plantRates();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'سعر الجنيه الإسترليني كام؟');
    assert.equal(res.intent, 'fx_rate');
    assert.match(res.answer, /مفيش سعر صرف مخزّن معروف/);
    assert.match(res.answer, /الخزنة/);
    assert.equal(res.rich.unknown, true);
    assert.equal(res.rich.rate, null);
  } finally {
    await close();
  }
});

test('live: fx_rate EGP→USD as manager — reverse-row inversion (1/54)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    await plantRates();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'سعر الجنيه بالدولار؟');
    assert.equal(res.intent, 'fx_rate');
    assert.ok(Math.abs(res.rich.rate - 1 / 54) < 1e-9, `rate should be 1/54, got ${res.rich.rate}`);
    assert.match(res.answer, /0\.0185/);
  } finally {
    await close();
  }
});

test('live: fx_convert 100 USD → 5,400.00 EGP as manager', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    await plantRates();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'حوّل 100 دولار لكام جنيه؟');
    assert.equal(res.intent, 'fx_convert');
    assert.match(res.answer, /5,400\.00 EGP/);
    assert.match(res.answer, /54\.00/);
    assert.equal(res.rich.section, 'convert');
    assert.equal(res.rich.amount, 100);
    assert.equal(res.rich.convertedAmount, 5400);
    assert.equal(res.rich.rate, 54);
    assert.equal(res.rich.unknown, false);
  } finally {
    await close();
  }
});

test('live: fx_convert cross EUR→USD — 100 EUR = 108.44 USD (via EGP)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    await plantRates();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'حوّل 100 يورو لكام دولار؟');
    assert.equal(res.intent, 'fx_convert');
    assert.match(res.answer, /108\.44 USD/);
    assert.equal(res.rich.convertedAmount, 108.44);
    assert.equal(res.rich.cross, true);
  } finally {
    await close();
  }
});

test('live: fx_convert unknown GBP — refuses, no converted amount', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    await plantRates();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'حوّل 100 جنيه استرليني لكام جنيه؟');
    assert.equal(res.intent, 'fx_convert');
    assert.match(res.answer, /مفيش سعر صرف مخزّن معروف/);
    assert.equal(res.rich.unknown, true);
    assert.equal(res.rich.convertedAmount, null);
  } finally {
    await close();
  }
});

test('live: fx_convert with no amount asks for the amount', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    await plantRates();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'حوّل دولار لجنيه؟');
    assert.equal(res.intent, 'fx_convert');
    assert.match(res.answer, /حوّل كام؟/);
    assert.equal(res.rich.convertedAmount, null);
  } finally {
    await close();
  }
});

test('live: fx_currencies as manager — all 6, USD/EUR known, SAR stale, GBP/AED unknown', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    await plantRates();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'إيه عملات الفندق؟');
    assert.equal(res.intent, 'fx_currencies');
    assert.match(res.answer, /54\.00/);
    assert.match(res.answer, /58\.56/);
    assert.match(res.answer, /قديم/);
    assert.match(res.answer, /مفيش سعر مخزّن معروف/);
    assert.equal(res.rich.section, 'currencies');
    assert.equal(res.rich.rows.length, 6);
    const byCode = Object.fromEntries(res.rich.rows.map((r: any) => [r.code, r]));
    assert.equal(byCode.EGP.isBase, true);
    assert.equal(byCode.USD.rate, 54);
    assert.equal(byCode.EUR.rate, 58.56);
    assert.equal(byCode.SAR.rate, 14.4);
    assert.equal(byCode.SAR.stale, true);
    assert.equal(byCode.GBP.known, false);
    assert.equal(byCode.AED.known, false);
    // No salaries ever in an FX answer.
    assert.doesNotMatch(res.answer, /9,?500|7,?800|مرتب/);
  } finally {
    await close();
  }
});

test('live: fx_exchange 200 USD as manager — 10,800 EGP quote + drawer note', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    await plantRates();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const db = getDb();
    const containers = await resolveExchangeContainers(db, 1, 'USD');
    const portion = await getPortionBalance(db, 1, containers.baseContainer.id, containers.fdBoxId);
    const res = await ask(api, token, 'الضيف عايز يبدّل 200 دولار');
    assert.equal(res.intent, 'fx_exchange');
    assert.match(res.answer, /10,800\.00 EGP/);
    assert.match(res.answer, /54\.00/);
    assert.match(res.answer, /الاستقبال/);
    assert.match(res.answer, /بحسب بس/);
    assert.equal(res.rich.section, 'exchange');
    assert.equal(res.rich.direction, 'FOREIGN_TO_BASE');
    assert.equal(res.rich.convertedAmount, 10800);
    assert.match(res.rich.drawerNote, /الدرج/);
    // Drawer verdict must match the real FD portion (no invented balance).
    assert.equal(res.rich.drawerNote.includes('يكفي'), portion >= 10800);
    assert.equal(res.rich.drawerNote.includes('مش هيكفي'), portion < 10800);
  } finally {
    await close();
  }
});

test('live: fx_exchange BASE_TO_FOREIGN — 2,000 EGP → 37.04 USD', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    await plantRates();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'يبدّل 2000 جنيه لدولار');
    assert.equal(res.intent, 'fx_exchange');
    assert.match(res.answer, /37\.04 USD/);
    assert.equal(res.rich.direction, 'BASE_TO_FOREIGN');
    assert.equal(res.rich.convertedAmount, 37.04);
  } finally {
    await close();
  }
});

test('live: fx_exchange huge amount — drawer cannot cover it', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    await plantRates();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'الضيف عايز يبدّل 1000000 دولار');
    assert.equal(res.intent, 'fx_exchange');
    assert.match(res.answer, /54,000,000\.00 EGP/);
    assert.match(res.rich.drawerNote, /مش هيكفي/);
  } finally {
    await close();
  }
});

test('live: fx_exchange unknown GBP — refuses, never 1:1', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    await plantRates();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'الضيف عايز يبدّل 100 جنيه استرليني');
    assert.equal(res.intent, 'fx_exchange');
    assert.match(res.answer, /مفيش سعر صرف مخزّن معروف/);
    assert.equal(res.rich.unknown, true);
    assert.equal(res.rich.convertedAmount, null);
  } finally {
    await close();
  }
});

test('live: fx_action as manager — specific refusal pointing at the Cash page', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    await plantRates();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'غيّر سعر الدولار');
    assert.equal(res.intent, 'fx_action');
    assert.match(res.answer, /الخزنة/);
    assert.match(res.answer, /ما بحدّثش/);
  } finally {
    await close();
  }
});

test('live: fx_rate as housekeeping — permission refusal, no numbers', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    await plantRates();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'housekeeping');
    const res = await ask(api, token, 'سعر الدولار كام؟');
    assert.equal(res.intent, 'fx_rate');
    assert.equal(res.refused, true);
    assert.match(res.answer, /مش قادر أساعدك في النقطة دي/);
    assert.doesNotMatch(res.answer, /54\.00/);
  } finally {
    await close();
  }
});

test('live: fx_rate as reception — allowed (cash.view)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    await plantRates();
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'reception');
    const res = await ask(api, token, 'سعر الدولار كام؟');
    assert.equal(res.intent, 'fx_rate');
    assert.equal(res.refused, false);
    assert.match(res.answer, /54\.00/);
  } finally {
    await close();
  }
});
