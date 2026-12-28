import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { detectIntent } from '../server/services/assistantService.ts';

/**
 * AI partner profit shares acceptance tests (wave-3 item 5).
 *
 * READ-ONLY. The assistant never distributes, approves, withdraws
 * or moves money: it reads the same live sources as the Profit
 * Distribution page (`getOverview` / `listDistributions` /
 * `getDistributionDetail` / `getPartnerStatement` /
 * `listWithdrawals` / `getPartnerBalance` — the 2305 ledger).
 *
 * Planted scenario (all test data, base currency EGP, property
 * timezone Africa/Cairo) — mirrors DESIGN.md §7, scaled to the
 * same 102,000 profit:
 * - Partners: «شريك الاختبار الأول» 60% / «شريك الاختبار الثاني» 40%
 *   (active, shares sum 100).
 * - Last month closed, net income 102,000 (closing journal's 3102
 *   credit). Distribution PD-2026-0001 APPROVED: total 102,000 —
 *   الأول 61,200 / الثاني 40,800 (Dr 3102 / Cr 2305).
 * - Month-before-last closed, net income 50,000. Distribution
 *   PD-2026-0002 DRAFT: total 50,000 — الأول 30,000 / الثاني 20,000
 *   (no journal — a draft has posted nothing).
 * - Withdrawals: PW-2026-0001 الأول 25,000 APPROVED this month
 *   (Dr 2305 / Cr container, FIFO on his PD-0001 line);
 *   PW-2026-0002 الثاني 10,000 APPROVED last month;
 *   PW-2026-0003 الأول 5,000 PENDING_APPROVAL (reserved, never
 *   counted as withdrawn).
 * - Balances from the ledger: الأول distributed 61,200 /
 *   withdrawn 25,000 / pending 5,000 / available 31,200 /
 *   remaining 36,200. الثاني distributed 40,800 / withdrawn
 *   10,000 / pending 0 / available 30,800 / remaining 30,800.
 *   Payable 2305 = 67,000 = Σ remaining ✓. Retained 3102 = 50,000.
 * - Seed has NO partners and NO distributions.
 * - Gate: `profit_distribution.manage` (manager, accounting
 *   manager, accountant hold it). Reception / front-desk manager /
 *   housekeeping do NOT.
 * - No salaries ever appear in any answer.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-share-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  const { setupWebSocket } = await import('../server/ws.ts');
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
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

/** UTC «YYYY-MM-DD HH:MM:SS» N days/hours ago. */
function utcTs(daysAgo = 0, hoursAgo = 0): string {
  const d = new Date(Date.now() - daysAgo * 86400000 - hoursAgo * 3600000);
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

/** Today in Africa/Cairo (the seed property timezone). */
function cairoToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

/** Noon UTC today — property date is today in Cairo, safe against
 * the 00:00–02:00 EET seed/service date-boundary flake. */
function todayNoonUtc(): string {
  return `${cairoToday()} 12:00:00`;
}

/** The 15th of last month (property date), as a UTC noon timestamp —
 * always inside last month whatever the day of the run. */
function lastMonth15Utc(): string {
  const [y, m] = cairoToday().split('-').map(Number);
  const prev = m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 };
  return `${prev.y}-${String(prev.m).padStart(2, '0')}-15 12:00:00`;
}

/** { year, month } of last month / the month before, as ISO dates. */
function monthOffsets(): { last: { start: string; end: string; name: string }; prev: { start: string; end: string; name: string } } {
  const [y, m] = cairoToday().split('-').map(Number);
  const at = (year: number, month: number) => {
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const mm = String(month).padStart(2, '0');
    return {
      start: `${year}-${mm}-01`,
      end: `${year}-${mm}-${String(lastDay).padStart(2, '0')}`,
      name: `${year}-${mm}`
    };
  };
  const lastM = m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 };
  const prevM = lastM.m === 1 ? { y: lastM.y - 1, m: 12 } : { y: lastM.y, m: lastM.m - 1 };
  return { last: at(lastM.y, lastM.m), prev: at(prevM.y, prevM.m) };
}

function userId(username: string): number {
  const db = getDb();
  const row = db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number };
  return Number(row.id);
}

function accountId(code: string): number {
  const db = getDb();
  const row = db.prepare(`SELECT id FROM chart_of_accounts WHERE property_id = 1 AND code = ?`).get(code) as { id: number };
  assert.ok(row, `account ${code} should exist`);
  return Number(row.id);
}

function plantPartner(nameAr: string, sharePercent: number, isActive = 1): number {
  const db = getDb();
  const res = db.prepare(`
    INSERT INTO partners (property_id, name_ar, name_en, share_percent, is_active, created_by)
    VALUES (1, ?, '', ?, ?, ?)
  `).run(nameAr, sharePercent, isActive, userId('manager'));
  return Number(res.lastInsertRowid);
}

function plantClosedPeriod(month: { start: string; end: string; name: string }): number {
  const db = getDb();
  db.prepare(`
    INSERT OR IGNORE INTO fiscal_periods (property_id, period_name, start_date, end_date, status)
    VALUES (1, ?, ?, ?, 'OPEN')
  `).run(month.name, month.start, month.end);
  db.prepare(`UPDATE fiscal_periods SET status = 'CLOSED' WHERE property_id = 1 AND period_name = ?`).run(month.name);
  const row = db.prepare(`SELECT id FROM fiscal_periods WHERE property_id = 1 AND period_name = ?`).get(month.name) as { id: number };
  return Number(row.id);
}

interface JournalLine {
  code: string;
  debit?: number;
  credit?: number;
  partyType?: string;
  partyId?: number;
}

/** A balanced, POSTED journal — mirrors what postJournalEntry writes
 * (entry_number unique per property, totals stored on the entry). */
function plantJournal(opts: {
  entryNumber: string;
  entryDate: string;
  sourceModule: string;
  sourceId: string;
  reference: string;
  description: string;
  lines: JournalLine[];
}): number {
  const db = getDb();
  const totalDebit = opts.lines.reduce((s, l) => s + (l.debit || 0), 0);
  const totalCredit = opts.lines.reduce((s, l) => s + (l.credit || 0), 0);
  assert.equal(totalDebit, totalCredit, `journal ${opts.entryNumber} must balance`);
  const res = db.prepare(`
    INSERT INTO journal_entries (
      property_id, entry_number, entry_date, source_module, source_id,
      reference_number, description, status, total_debit, total_credit,
      created_by, approved_by
    ) VALUES (1, ?, ?, ?, ?, ?, ?, 'POSTED', ?, ?, ?, ?)
  `).run(
    opts.entryNumber, opts.entryDate, opts.sourceModule, opts.sourceId,
    opts.reference, opts.description, totalDebit, totalCredit,
    userId('manager'), userId('manager')
  );
  const jeId = Number(res.lastInsertRowid);
  const ins = db.prepare(`
    INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description, party_type, party_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const l of opts.lines) {
    ins.run(jeId, accountId(l.code), l.debit || 0, l.credit || 0, opts.description, l.partyType || '', l.partyId ?? null);
  }
  return jeId;
}

function plantDistribution(opts: {
  number: string;
  periodId: number;
  periodStart: string;
  periodEnd: string;
  totalProfit: number;
  totalDistributed: number;
  status: 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'REVERSED';
  journalEntryId?: number | null;
  approvedAt?: string | null;
}): number {
  const db = getDb();
  const res = db.prepare(`
    INSERT INTO profit_distributions (
      property_id, distribution_number, fiscal_period_id, period_start, period_end,
      total_profit, total_distributed, status, journal_entry_id, created_by,
      approved_by, approved_at
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    opts.number, opts.periodId, opts.periodStart, opts.periodEnd,
    opts.totalProfit, opts.totalDistributed, opts.status,
    opts.journalEntryId ?? null, userId('manager'),
    opts.status === 'APPROVED' ? userId('manager') : null,
    opts.approvedAt ?? null
  );
  return Number(res.lastInsertRowid);
}

function plantDistributionLine(distributionId: number, partnerId: number, sharePercent: number, amount: number): number {
  const db = getDb();
  const res = db.prepare(`
    INSERT INTO profit_distribution_lines (distribution_id, partner_id, share_percent, amount)
    VALUES (?, ?, ?, ?)
  `).run(distributionId, partnerId, sharePercent, amount);
  return Number(res.lastInsertRowid);
}

function baseContainer(): { id: number; accountId: number; nameAr: string } {
  const db = getDb();
  const row = db.prepare(`
    SELECT id, account_id, name_ar FROM cash_containers
    WHERE property_id = 1 AND currency = 'EGP' ORDER BY id LIMIT 1
  `).get() as { id: number; account_id: number; name_ar: string };
  assert.ok(row, 'an EGP container should exist');
  return { id: Number(row.id), accountId: Number(row.account_id), nameAr: String(row.name_ar) };
}

function plantWithdrawal(opts: {
  number: string;
  partnerId: number;
  amount: number;
  containerId: number;
  status: 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'REVERSED';
  journalEntryId?: number | null;
  approvedAt?: string | null;
  createdAt?: string | null;
}): number {
  const db = getDb();
  const res = db.prepare(`
    INSERT INTO partner_withdrawals (
      property_id, withdrawal_number, partner_id, amount, currency, container_id,
      status, journal_entry_id, created_by, approved_by, approved_at, created_at
    ) VALUES (1, ?, ?, ?, 'EGP', ?, ?, ?, ?, ?, ?, ?)
  `).run(
    opts.number, opts.partnerId, opts.amount, opts.containerId, opts.status,
    opts.journalEntryId ?? null, userId('manager'),
    opts.status === 'APPROVED' ? userId('manager') : null,
    opts.approvedAt ?? null, opts.createdAt ?? utcTs()
  );
  return Number(res.lastInsertRowid);
}

function plantAllocation(withdrawalId: number, lineId: number, amount: number): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO partner_withdrawal_allocations (withdrawal_id, distribution_line_id, amount)
    VALUES (?, ?, ?)
  `).run(withdrawalId, lineId, amount);
}

/** The full planted scenario — see the file header for the numbers. */
function plantScenario(): { firstId: number; secondId: number } {
  const months = monthOffsets();
  const firstId = plantPartner('شريك الاختبار الأول', 60);
  const secondId = plantPartner('شريك الاختبار الثاني', 40);
  const container = baseContainer();

  // Last month: closing journal — net income 102,000 (3102 credit).
  const lastPeriodId = plantClosedPeriod(months.last);
  plantJournal({
    entryNumber: 'JE-T-CLS1', entryDate: months.last.end,
    sourceModule: 'CLOSING', sourceId: String(lastPeriodId),
    reference: `إقفال ${months.last.name}`, description: `قيد إقفال اختبار ${months.last.name}`,
    lines: [
      { code: '4101', debit: 140000 },
      { code: '5101', credit: 9000 },
      { code: '5201', credit: 5000 },
      { code: '5202', credit: 4000 },
      { code: '5301', credit: 20000 },
      { code: '3102', credit: 102000 }
    ]
  });
  // Month before last: closing journal — net income 50,000.
  const prevPeriodId = plantClosedPeriod(months.prev);
  plantJournal({
    entryNumber: 'JE-T-CLS2', entryDate: months.prev.end,
    sourceModule: 'CLOSING', sourceId: String(prevPeriodId),
    reference: `إقفال ${months.prev.name}`, description: `قيد إقفال اختبار ${months.prev.name}`,
    lines: [
      { code: '4101', debit: 60000 },
      { code: '5101', credit: 10000 },
      { code: '3102', credit: 50000 }
    ]
  });

  // Distribution 1 — APPROVED from last month: 102,000 (60/40).
  const dist1 = plantDistribution({
    number: 'PD-2026-0001', periodId: lastPeriodId,
    periodStart: months.last.start, periodEnd: months.last.end,
    totalProfit: 102000, totalDistributed: 102000, status: 'APPROVED',
    approvedAt: todayNoonUtc()
  });
  const line1a = plantDistributionLine(dist1, firstId, 60, 61200);
  const line1b = plantDistributionLine(dist1, secondId, 40, 40800);
  const jeDist1 = plantJournal({
    entryNumber: 'JE-T-PD1', entryDate: cairoToday(),
    sourceModule: 'PROFIT_DISTRIBUTION', sourceId: String(dist1),
    reference: 'PD-2026-0001', description: 'توزيع أرباح اختبار PD-2026-0001',
    lines: [
      { code: '3102', debit: 102000 },
      { code: '2305', credit: 61200, partyType: 'PARTNER', partyId: firstId },
      { code: '2305', credit: 40800, partyType: 'PARTNER', partyId: secondId }
    ]
  });
  getDb().prepare(`UPDATE profit_distributions SET journal_entry_id = ? WHERE id = ?`).run(jeDist1, dist1);

  // Distribution 2 — DRAFT from the month before last: 50,000.
  const dist2 = plantDistribution({
    number: 'PD-2026-0002', periodId: prevPeriodId,
    periodStart: months.prev.start, periodEnd: months.prev.end,
    totalProfit: 50000, totalDistributed: 50000, status: 'DRAFT'
  });
  plantDistributionLine(dist2, firstId, 60, 30000);
  plantDistributionLine(dist2, secondId, 40, 20000);

  // Withdrawal 1 — الأول 25,000 APPROVED this month (noon UTC today).
  const w1 = plantWithdrawal({
    number: 'PW-2026-0001', partnerId: firstId, amount: 25000,
    containerId: container.id, status: 'APPROVED',
    approvedAt: todayNoonUtc(), createdAt: todayNoonUtc()
  });
  const jeW1 = plantJournal({
    entryNumber: 'JE-T-PW1', entryDate: cairoToday(),
    sourceModule: 'PARTNER_WITHDRAWAL', sourceId: String(w1),
    reference: 'PW-2026-0001', description: 'سحب أرباح اختبار PW-2026-0001',
    lines: [
      { code: '2305', debit: 25000, partyType: 'PARTNER', partyId: firstId },
      { code: String(containerAccountCode(container.accountId)), credit: 25000, partyType: 'PARTNER', partyId: firstId }
    ]
  });
  getDb().prepare(`UPDATE partner_withdrawals SET journal_entry_id = ? WHERE id = ?`).run(jeW1, w1);
  plantAllocation(w1, line1a, 25000);

  // Withdrawal 2 — الثاني 10,000 APPROVED last month (15th).
  const w2 = plantWithdrawal({
    number: 'PW-2026-0002', partnerId: secondId, amount: 10000,
    containerId: container.id, status: 'APPROVED',
    approvedAt: lastMonth15Utc(), createdAt: lastMonth15Utc()
  });
  const last15 = lastMonth15Utc().slice(0, 10);
  const jeW2 = plantJournal({
    entryNumber: 'JE-T-PW2', entryDate: last15,
    sourceModule: 'PARTNER_WITHDRAWAL', sourceId: String(w2),
    reference: 'PW-2026-0002', description: 'سحب أرباح اختبار PW-2026-0002',
    lines: [
      { code: '2305', debit: 10000, partyType: 'PARTNER', partyId: secondId },
      { code: String(containerAccountCode(container.accountId)), credit: 10000, partyType: 'PARTNER', partyId: secondId }
    ]
  });
  getDb().prepare(`UPDATE partner_withdrawals SET journal_entry_id = ? WHERE id = ?`).run(jeW2, w2);
  plantAllocation(w2, line1b, 10000);

  // Withdrawal 3 — الأول 5,000 PENDING_APPROVAL (reserved only).
  plantWithdrawal({
    number: 'PW-2026-0003', partnerId: firstId, amount: 5000,
    containerId: container.id, status: 'PENDING_APPROVAL',
    createdAt: todayNoonUtc()
  });

  return { firstId, secondId };
}

function containerAccountCode(accountId: number): string {
  const db = getDb();
  const row = db.prepare(`SELECT code FROM chart_of_accounts WHERE id = ?`).get(accountId) as { code: string };
  return String(row.code);
}

/* ------------------------------------------------------------------ */
/* detection (pure — no DB)                                            */
/* ------------------------------------------------------------------ */

test('detection: «نصيب الشريك الأول كام؟» is share_partner with the name', () => {
  const d = detectIntent('نصيب الشريك الأول كام؟');
  assert.equal(d.intent, 'share_partner');
  assert.equal(d.shareQuery, 'الاول');
});

test('detection: «إيه رصيد الشريك الثاني؟» is share_partner', () => {
  assert.equal(detectIntent('إيه رصيد الشريك الثاني؟').intent, 'share_partner');
});

test('detection: «الشريك الأول عليه كام؟» is share_partner', () => {
  assert.equal(detectIntent('الشريك الأول عليه كام؟').intent, 'share_partner');
});

test('detection: «توزيع الأرباح الشهر ده عامل إزاي؟» is share_status (this month)', () => {
  const d = detectIntent('توزيع الأرباح الشهر ده عامل إزاي؟');
  assert.equal(d.intent, 'share_status');
  assert.equal(d.sharePeriod, 'month');
});

test('detection: bare «إيه المعلقة؟» still stays the generic pending list', () => {
  assert.equal(detectIntent('إيه المعلقة؟').intent, 'pending');
});

test('detection: «إيه التوزيعات المعلقة؟» is share_status, pending only', () => {
  const d = detectIntent('إيه التوزيعات المعلقة؟');
  assert.equal(d.intent, 'share_status');
  assert.equal(d.shareStatusFilter, 'pending');
});

test('detection: «إيه أرصدة الشركاء؟» is share_status', () => {
  assert.equal(detectIntent('إيه أرصدة الشركاء؟').intent, 'share_status');
});

test('detection: «الشريك الأول سحب كام الشهر ده؟» is share_withdrawals (this month)', () => {
  const d = detectIntent('الشريك الأول سحب كام الشهر ده؟');
  assert.equal(d.intent, 'share_withdrawals');
  assert.equal(d.sharePeriod, 'month');
  assert.equal(d.shareQuery, 'الاول');
});

test('detection: «الشريك الثاني سحب كام الشهر اللي فات؟» is share_withdrawals (last month)', () => {
  const d = detectIntent('الشريك الثاني سحب كام الشهر اللي فات؟');
  assert.equal(d.intent, 'share_withdrawals');
  assert.equal(d.sharePeriod, 'last_month');
});

test('detection: «الشريك الأول سحب كام؟» is share_withdrawals, all time', () => {
  const d = detectIntent('الشريك الأول سحب كام؟');
  assert.equal(d.intent, 'share_withdrawals');
  assert.equal(d.sharePeriod, 'all');
});

test('detection: «دوّر على الشريك الأول» is share_partner, not a guest search', () => {
  assert.equal(detectIntent('دوّر على الشريك الأول').intent, 'share_partner');
});

test('detection: «توزيع PD-2026-0001 عامل إزاي؟» is share_status with the number', () => {
  const d = detectIntent('توزيع PD-2026-0001 عامل إزاي؟');
  assert.equal(d.intent, 'share_status');
  assert.equal(d.shareDistributionNumber, 'PD-2026-0001');
});

test('detection: «الشريك الأول في البوفيه عليه كام؟» is share_partner, not buffet sales', () => {
  assert.equal(detectIntent('الشريك الأول في البوفيه عليه كام؟').intent, 'share_partner');
});

test('detection: «توزيعات الأرباح وصلت لفين؟» stays deeper-money, not share_status', () => {
  assert.equal(detectIntent('توزيعات الأرباح وصلت لفين؟').intent, 'money_profit_distribution');
});

test('detection: «آخر توزيع أرباح؟» stays deeper-money, not share_status', () => {
  assert.equal(detectIntent('آخر توزيع أرباح؟').intent, 'money_profit_distribution');
});

test('detection: «مين اعتمد توزيع الأرباح النهاردة؟» is NOT a share question (audit territory)', () => {
  const d = detectIntent('مين اعتمد توزيع الأرباح النهاردة؟');
  assert.ok(!['share_partner', 'share_status', 'share_withdrawals'].includes(d.intent), `unexpected share intent: ${d.intent}`);
});

test('detection: «توزيع المهام النهاردة؟» is NOT a share question (housekeeping owns it)', () => {
  const d = detectIntent('توزيع المهام النهاردة؟');
  assert.ok(!['share_partner', 'share_status', 'share_withdrawals'].includes(d.intent), `unexpected share intent: ${d.intent}`);
  assert.equal(d.intent, 'hk_assignment');
});

test('detection: «دوّر على أحمد» stays a guest search', () => {
  assert.equal(detectIntent('دوّر على أحمد').intent, 'search_guest');
});

test('detection: «مين غيّر سعر غرفة 101؟» stays an audit price question', () => {
  assert.equal(detectIntent('مين غيّر سعر غرفة 101؟').intent, 'audit_price_change');
});

test('detection: «اشرح فاتورة ضيف غرفة 101» stays a folio explanation', () => {
  assert.equal(detectIntent('اشرح فاتورة ضيف غرفة 101').intent, 'folio_explain');
});

test('detection: «مبيعات البوفيه النهاردة كام؟» stays buffet sales', () => {
  assert.equal(detectIntent('مبيعات البوفيه النهاردة كام؟').intent, 'fb_sales_today');
});

/* ------------------------------------------------------------------ */
/* live: seed (no partners, no distributions)                          */
/* ------------------------------------------------------------------ */

test('live: seed — no partners registered yet', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const p = await ask(api, token, 'نصيب الشريك الأول كام؟');
    assert.equal(p.intent, 'share_partner');
    assert.equal(p.rich.kind, 'share');
    assert.equal(p.rich.section, 'partner');
    assert.equal(p.rich.notFound, 'no-partners');
    assert.match(p.answer, /مفيش شركاء مسجلين/);

    const s = await ask(api, token, 'توزيع الأرباح الشهر ده عامل إزاي؟');
    assert.equal(s.intent, 'share_status');
    assert.equal(s.rich.distributions.length, 0);
    assert.equal(s.rich.payable2305, 0);
    assert.equal(s.rich.retained3102Credit, 0);
    assert.match(s.answer, /لا توجد توزيعات أرباح/);

    const w = await ask(api, token, 'الشريك الأول سحب كام؟');
    assert.equal(w.intent, 'share_withdrawals');
    assert.equal(w.rich.notFound, 'no-partners');
    assert.match(w.answer, /مفيش شركاء مسجلين/);
  } finally {
    await close();
  }
});

/* ------------------------------------------------------------------ */
/* live: planted scenario — one partner's share                        */
/* ------------------------------------------------------------------ */

test('live: planted share — الأول 61,200 / 25,000 withdrawn / 5,000 pending / 31,200 available', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, token, 'نصيب الشريك الأول كام؟');
    assert.equal(r.intent, 'share_partner');
    assert.equal(r.rich.kind, 'share');
    assert.equal(r.rich.section, 'partner');
    assert.equal(r.rich.partner.nameAr, 'شريك الاختبار الأول');
    assert.equal(r.rich.partner.sharePercent, 60);
    assert.equal(r.rich.partner.distributed, 61200);
    assert.equal(r.rich.partner.withdrawn, 25000);
    assert.equal(r.rich.partner.pendingWithdrawal, 5000);
    assert.equal(r.rich.partner.available, 31200);
    assert.equal(r.rich.partner.remaining, 36200);
    assert.equal(r.rich.payable2305, 67000);
    assert.equal(r.rich.retained3102Credit, 50000);
    assert.equal(r.rich.sharesSum, 100);
    assert.equal(r.rich.sharesOk, true);
    assert.equal(r.rich.checksOk, true);
    assert.equal(r.rich.remainingSum, 67000);
    assert.match(r.answer, /61,200\.00 EGP/);
    assert.match(r.answer, /25,000\.00 EGP/);
    assert.match(r.answer, /31,200\.00 EGP/);
    assert.match(r.answer, /PD-2026-0001/);
    assert.match(r.answer, /PD-2026-0002/);
    assert.match(r.answer, /2305/);
    assert.match(r.sources.join(' '), /توزيع الأرباح/);
  } finally {
    await close();
  }
});

test('live: planted share — الثاني 40,800 / 10,000 withdrawn / 30,800 available', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, token, 'نصيب الشريك الثاني كام؟');
    assert.equal(r.intent, 'share_partner');
    assert.equal(r.rich.partner.nameAr, 'شريك الاختبار الثاني');
    assert.equal(r.rich.partner.sharePercent, 40);
    assert.equal(r.rich.partner.distributed, 40800);
    assert.equal(r.rich.partner.withdrawn, 10000);
    assert.equal(r.rich.partner.pendingWithdrawal, 0);
    assert.equal(r.rich.partner.available, 30800);
    assert.equal(r.rich.partner.remaining, 30800);
    assert.match(r.answer, /40,800\.00 EGP/);
    assert.match(r.answer, /30,800\.00 EGP/);
  } finally {
    await close();
  }
});

/* ------------------------------------------------------------------ */
/* live: planted scenario — distribution status                       */
/* ------------------------------------------------------------------ */

test('live: planted status — latest first, 2305 payable 67,000, retained 50,000', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, token, 'توزيع الأرباح الشهر ده عامل إزاي؟');
    assert.equal(r.intent, 'share_status');
    assert.equal(r.rich.kind, 'share');
    assert.equal(r.rich.section, 'status');
    assert.equal(r.rich.distributions.length, 2);
    // Latest first: the DRAFT PD-2026-0002, then the APPROVED PD-2026-0001.
    assert.equal(r.rich.distributions[0].distributionNumber, 'PD-2026-0002');
    assert.equal(r.rich.distributions[0].status, 'DRAFT');
    assert.equal(r.rich.distributions[0].totalProfit, 50000);
    assert.equal(r.rich.distributions[0].totalDistributed, 50000);
    assert.equal(r.rich.distributions[0].journalEntryNumber, null);
    assert.equal(r.rich.distributions[1].distributionNumber, 'PD-2026-0001');
    assert.equal(r.rich.distributions[1].status, 'APPROVED');
    assert.equal(r.rich.distributions[1].totalProfit, 102000);
    assert.equal(r.rich.distributions[1].totalDistributed, 102000);
    assert.ok(r.rich.distributions[1].journalEntryNumber, 'approved distribution has a journal');
    assert.equal(r.rich.distributions[1].lines.length, 2);
    assert.equal(r.rich.distributions[1].lines[0].amount, 61200);
    assert.equal(r.rich.distributions[1].lines[0].withdrawn, 25000);
    assert.equal(r.rich.distributions[1].lines[0].remaining, 36200);
    assert.equal(r.rich.distributions[1].lines[1].amount, 40800);
    assert.equal(r.rich.distributions[1].lines[1].withdrawn, 10000);
    assert.equal(r.rich.distributions[1].lines[1].remaining, 30800);
    assert.equal(r.rich.payable2305, 67000);
    assert.equal(r.rich.retained3102Credit, 50000);
    assert.equal(r.rich.checksOk, true);
    assert.equal(r.rich.partners.length, 2);
    assert.match(r.answer, /67,000\.00 EGP/);
    assert.match(r.answer, /50,000\.00 EGP/);
    assert.match(r.answer, /PD-2026-0001/);
    assert.match(r.answer, /PD-2026-0002/);
  } finally {
    await close();
  }
});

test('live: planted status — pending filter shows only the draft', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, token, 'إيه التوزيعات المعلقة؟');
    assert.equal(r.intent, 'share_status');
    assert.equal(r.rich.statusFilter, 'pending');
    assert.equal(r.rich.distributions.length, 1);
    assert.equal(r.rich.distributions[0].distributionNumber, 'PD-2026-0002');
    assert.equal(r.rich.distributions[0].status, 'DRAFT');
    assert.doesNotMatch(r.answer, /PD-2026-0001/);
  } finally {
    await close();
  }
});

test('live: planted status — by PD number shows that distribution only', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, token, 'توزيع PD-2026-0001 عامل إزاي؟');
    assert.equal(r.intent, 'share_status');
    assert.equal(r.rich.distributions.length, 1);
    assert.equal(r.rich.distributions[0].distributionNumber, 'PD-2026-0001');
    assert.equal(r.rich.distributions[0].status, 'APPROVED');
    assert.match(r.answer, /102,000\.00 EGP/);

    const missing = await ask(api, token, 'توزيع PD-2026-0099 عامل إزاي؟');
    assert.equal(missing.intent, 'share_status');
    assert.equal(missing.rich.distributions.length, 0);
    assert.equal(missing.rich.notFound, 'PD-2026-0099');
    assert.match(missing.answer, /مفيش توزيع بالرقم PD-2026-0099/);
    // The latest recorded distribution is PD-2026-0002 (created
    // after PD-2026-0001, listDistributions is newest first).
    assert.match(missing.answer, /PD-2026-0002/);
  } finally {
    await close();
  }
});

/* ------------------------------------------------------------------ */
/* live: planted scenario — withdrawals in a period                   */
/* ------------------------------------------------------------------ */

test('live: planted withdrawals — الأول 25,000 this month, pending 5,000 separate', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, token, 'الشريك الأول سحب كام الشهر ده؟');
    assert.equal(r.intent, 'share_withdrawals');
    assert.equal(r.rich.kind, 'share');
    assert.equal(r.rich.section, 'withdrawals');
    assert.equal(r.rich.partner.nameAr, 'شريك الاختبار الأول');
    assert.equal(r.rich.withdrawnApprovedTotal, 25000);
    assert.equal(r.rich.withdrawnPendingTotal, 5000);
    assert.equal(r.rich.withdrawnRejectedTotal, 0);
    assert.equal(r.rich.withdrawnReversedTotal, 0);
    assert.equal(r.rich.withdrawals.length, 2);
    // Order is created_at DESC — both rows share a noon timestamp,
    // so look them up by number instead of position.
    const approved = r.rich.withdrawals.find((w: any) => w.withdrawalNumber === 'PW-2026-0001');
    const pending = r.rich.withdrawals.find((w: any) => w.withdrawalNumber === 'PW-2026-0003');
    assert.ok(approved, 'approved withdrawal present');
    assert.equal(approved.status, 'APPROVED');
    assert.ok(approved.journalEntryNumber);
    assert.ok(pending, 'pending withdrawal present');
    assert.equal(pending.status, 'PENDING_APPROVAL');
    assert.match(r.answer, /25,000\.00 EGP/);
    assert.match(r.answer, /5,000\.00 EGP/);
    assert.match(r.answer, /31,200\.00 EGP/);
  } finally {
    await close();
  }
});

test('live: planted withdrawals — الثاني 10,000 last month, nothing this month', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    plantScenario();
    const last = await ask(api, token, 'الشريك الثاني سحب كام الشهر اللي فات؟');
    assert.equal(last.intent, 'share_withdrawals');
    assert.equal(last.rich.withdrawnApprovedTotal, 10000);
    assert.equal(last.rich.withdrawals.length, 1);
    assert.equal(last.rich.withdrawals[0].withdrawalNumber, 'PW-2026-0002');
    assert.match(last.answer, /10,000\.00 EGP/);

    const thisMonth = await ask(api, token, 'الشريك الثاني سحب كام الشهر ده؟');
    assert.equal(thisMonth.rich.withdrawnApprovedTotal, 0);
    assert.equal(thisMonth.rich.withdrawals.length, 0);
    assert.match(thisMonth.answer, /0\.00 EGP/);
  } finally {
    await close();
  }
});

test('live: planted withdrawals — all time for الأول is 25,000 (pending excluded)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, token, 'الشريك الأول سحب كام؟');
    assert.equal(r.intent, 'share_withdrawals');
    assert.equal(r.rich.withdrawnApprovedTotal, 25000);
    assert.equal(r.rich.withdrawnPendingTotal, 5000);
    assert.equal(r.rich.withdrawals.length, 2);
  } finally {
    await close();
  }
});

/* ------------------------------------------------------------------ */
/* live: unknown / ambiguous / no-name                                */
/* ------------------------------------------------------------------ */

test('live: unknown partner says so and lists the known partners', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, token, 'نصيب الشريك الوهمي كام؟');
    assert.equal(r.intent, 'share_partner');
    assert.equal(r.rich.partner, null);
    assert.equal(r.rich.notFound, 'الوهمي');
    assert.match(r.answer, /مفيش شريك بالاسم «الوهمي»/);
    assert.match(r.answer, /شريك الاختبار الأول/);
  } finally {
    await close();
  }
});

test('live: ambiguous name asks which partner', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    plantScenario();
    plantPartner('الأول للتجارة', 10, 0);
    const r = await ask(api, token, 'نصيب الشريك الأول كام؟');
    assert.equal(r.intent, 'share_partner');
    assert.equal(r.rich.partner, null);
    assert.equal(r.rich.candidates.length, 2);
    assert.match(r.answer, /أكتر من شريك/);
  } finally {
    await close();
  }
});

test('live: no name asks which partner', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, token, 'نصيب الشريك كام؟');
    assert.equal(r.intent, 'share_partner');
    assert.match(r.answer, /أنهي شريك؟/);
    assert.match(r.answer, /شريك الاختبار الأول/);
    assert.match(r.answer, /شريك الاختبار الثاني/);
  } finally {
    await close();
  }
});

/* ------------------------------------------------------------------ */
/* live: permissions                                                   */
/* ------------------------------------------------------------------ */

test('live: reception, front-desk manager and housekeeping are refused all three questions with no figures', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantScenario();
    for (const username of ['reception', 'fd_manager', 'housekeeping']) {
      const token = await loginAs(api, username);
      for (const q of ['نصيب الشريك الأول كام؟', 'توزيع الأرباح الشهر ده عامل إزاي؟', 'الشريك الأول سحب كام الشهر ده؟']) {
        const r = await ask(api, token, q);
        assert.equal(r.refused, true, `${username} / ${q} should be refused`);
        assert.match(r.answer, /مش قادر أساعدك في النقطة دي/);
        assert.doesNotMatch(r.answer, /61,200|102,000|25,000|شريك الاختبار|PD-2026/);
        assert.equal(r.rich, null);
      }
    }
  } finally {
    await close();
  }
});

test('live: accountant and accounting manager hold profit_distribution.manage and see the shares', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantScenario();
    for (const username of ['accountant', 'acc_manager']) {
      const token = await loginAs(api, username);
      const r = await ask(api, token, 'نصيب الشريك الأول كام؟');
      assert.equal(r.refused, false, `${username} should see the shares`);
      assert.equal(r.rich.partner.distributed, 61200);
      assert.equal(r.rich.partner.available, 31200);
    }
  } finally {
    await close();
  }
});
