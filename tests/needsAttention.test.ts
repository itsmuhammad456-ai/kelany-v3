import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import {
  ATTENTION_REASON_META,
  attentionNoteText,
  attentionReasonsFor,
  buildNeedsAttention,
} from '../src/lib/needsAttention.ts';
import type { FrontDeskStay } from '../src/pages/frontdesk/types.ts';

/**
 * Program item 14 (GAP §14): "يحتاج انتباه" in the front desk.
 *
 * One unified list, derived live from the board's own stay lists:
 * booking/stay notes, guest-file notes, or a collectable balance.
 * A stay with several reasons appears ONCE; a stay with no reason
 * never appears. Clicking a row opens the existing stay-detail popup
 * (the booking/guest card already in use by every other tab).
 * All names and notes below are synthetic test data.
 */

function stay(over: Partial<FrontDeskStay> & { id: number }): FrontDeskStay {
  return {
    stay_number: `ST-TEST-${over.id}`,
    booking_number: `BK-TEST-${over.id}`,
    room_number: '101',
    room_status: 'OCCUPIED',
    room_type_name_ar: 'قياسية',
    full_name: 'Test Guest',
    full_name_ar: 'نزيل اختبار',
    phone: '01000000000',
    check_in_date: '2026-12-06',
    check_out_date: '2026-12-08',
    status: 'CHECKED_IN',
    balance_due: 0,
    guest_due: 0,
    pending_amount: 0,
    ...over,
  };
}

test('pure: all three reasons merge into one item, never duplicated', () => {
  const s = stay({
    id: 1,
    booking_notes: 'سرير إضافي للطفل',
    has_guest_note: 1,
    guest_due: 500,
  });
  // Same stay in three board lists (in-house AND overdue AND departure).
  const list = buildNeedsAttention([s, s, { ...s }]);
  assert.equal(list.length, 1, 'one stay with three reasons appears once');
  assert.deepEqual(list[0].reasons, ['note', 'guest_note', 'balance']);
});

test('pure: a stay with no reason never appears', () => {
  assert.deepEqual(buildNeedsAttention([stay({ id: 1 })]), []);
  // Whitespace-only notes are not a reason.
  assert.deepEqual(buildNeedsAttention([stay({ id: 2, booking_notes: '   ', notes: '\n' })]), []);
  // A zero balance is not a reason either.
  assert.deepEqual(buildNeedsAttention([stay({ id: 3, guest_due: 0, balance_due: 0 })]), []);
});

test('pure: note text prefers the booking note, falls back to the stay note', () => {
  assert.equal(attentionNoteText(stay({ id: 1, booking_notes: 'طلب الحجز', notes: 'ملاحظة الإقامة' })), 'طلب الحجز');
  assert.equal(attentionNoteText(stay({ id: 2, booking_notes: '  ', notes: 'ملاحظة الإقامة' })), 'ملاحظة الإقامة');
  assert.equal(attentionNoteText(stay({ id: 3 })), '');
  assert.deepEqual(attentionReasonsFor(stay({ id: 4, notes: 'ملاحظة إقامة فقط' })), ['note']);
});

test('pure: balance reason uses the collectable guest due', () => {
  // Pending-only cover (official due > 0, guest owes nothing collectable)
  // is NOT a balance reason — it is already surfaced by the exceptions
  // panel and the "awaiting confirmation" chip.
  assert.deepEqual(attentionReasonsFor(stay({ id: 1, guest_due: 0, balance_due: 1200, pending_amount: 1200 })), []);
  assert.deepEqual(attentionReasonsFor(stay({ id: 2, guest_due: 250 })), ['balance']);
  // Older payloads without guest_due fall back to balance_due.
  assert.deepEqual(attentionReasonsFor(stay({ id: 3, guest_due: undefined, balance_due: 100 })), ['balance']);
  assert.deepEqual(attentionReasonsFor(stay({ id: 4, guest_due: undefined, balance_due: 0 })), []);
});

test('pure: guest-file note flag accepts 1 / true, ignores 0 / false', () => {
  assert.deepEqual(attentionReasonsFor(stay({ id: 1, has_guest_note: 1 })), ['guest_note']);
  assert.deepEqual(attentionReasonsFor(stay({ id: 2, has_guest_note: true })), ['guest_note']);
  assert.deepEqual(attentionReasonsFor(stay({ id: 3, has_guest_note: 0 })), []);
  assert.deepEqual(attentionReasonsFor(stay({ id: 4, has_guest_note: false })), []);
});

test('pure: list is sorted by check-in date, then room number', () => {
  const a = stay({ id: 1, room_number: '202', check_in_date: '2026-12-07', booking_notes: 'x' });
  const b = stay({ id: 2, room_number: '101', check_in_date: '2026-12-06', booking_notes: 'x' });
  const c = stay({ id: 3, room_number: '102', check_in_date: '2026-12-06', booking_notes: 'x' });
  assert.deepEqual(buildNeedsAttention([a, b, c]).map((i) => i.stay.id), [2, 3, 1]);
});

test('pure: reason labels are Arabic-first', () => {
  assert.equal(ATTENTION_REASON_META.note.labelAr, 'ملاحظة / طلب خاص');
  assert.equal(ATTENTION_REASON_META.guest_note.labelAr, 'ملاحظة على ملف النزيل');
  assert.equal(ATTENTION_REASON_META.balance.labelAr, 'متبقٍّ عليه مبلغ');
});

// --- Live wiring: the board exposes booking_notes + has_guest_note ---

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-item14-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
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
    options: { method?: string; token?: string; body?: unknown } = {}
  ) => {
    const headers: Record<string, string> = {};
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json };
  };
}

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  return String(res.json.token);
}

type BoardRow = {
  id: number;
  booking_id: number;
  guest_id: number;
  booking_number: string;
  room_number: string;
  check_in_date: string;
  check_out_date: string;
  status: string;
  booking_notes?: string | null;
  has_guest_note?: number;
  guest_due?: number;
  balance_due?: number;
  pending_amount?: number;
};

test('API: board rows carry booking_notes + has_guest_note, and the derived list merges them', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const db = getDb();
    const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);

    const board = async () => {
      const res = await api('/api/frontdesk/board', { token: admin });
      assert.equal(res.status, 200, `board failed: ${JSON.stringify(res.json)}`);
      return res.json as Record<string, BoardRow[]>;
    };
    const allRows = (b: Record<string, BoardRow[]>) => [
      ...(b.arrivals ?? []),
      ...(b.departures ?? []),
      ...(b.inHouse ?? []),
      ...(b.overdue ?? []),
      ...(b.tomorrowArrivals ?? []),
    ];
    const byBooking = (b: Record<string, BoardRow[]>, n: string) =>
      allRows(b).find((r) => r.booking_number === n);

    const before = await board();
    // Seeded stays: BK-2026-0002 arrives today (room 202),
    // BK-2026-0001 is in-house (room 101), BK-2026-0003 leaves today.
    const row2 = byBooking(before, 'BK-2026-0002');
    const row1 = byBooking(before, 'BK-2026-0001');
    const row3 = byBooking(before, 'BK-2026-0003');
    assert.ok(row2, 'seeded arrival BK-2026-0002 must be on the board');
    assert.ok(row1, 'seeded in-house BK-2026-0001 must be on the board');
    assert.ok(row3, 'seeded departure BK-2026-0003 must be on the board');
    // Every row carries the new fields, even when empty.
    for (const r of [row2, row1, row3]) {
      assert.equal(r!.booking_notes ?? '', '', `seed booking ${r!.booking_number} starts with no notes`);
      assert.equal(r!.has_guest_note ?? 0, 0, `seed guest of ${r!.booking_number} starts with no guest note`);
    }

    // Synthetic data only: a booking note on the arrival, a guest-file
    // note on the in-house guest.
    db.prepare('UPDATE bookings SET notes = ? WHERE id = ?').run('اختبار: سرير إضافي للطفل', row2!.booking_id);
    db.prepare(
      `INSERT INTO guest_notes (property_id, guest_id, note_type, title, details, created_by)
       VALUES (?, ?, 'NOTE', 'اختبار ملاحظة نزيل', 'تفاصيل اختبار فقط', 1)`
    ).run(pid, row1!.guest_id);

    const after = await board();
    const r2 = byBooking(after, 'BK-2026-0002')!;
    const r1 = byBooking(after, 'BK-2026-0001')!;
    const r3 = byBooking(after, 'BK-2026-0003')!;
    assert.equal(r2.booking_notes, 'اختبار: سرير إضافي للطفل', 'booking note reaches the board row');
    assert.equal(r1.has_guest_note, 1, 'guest-file note flag reaches the board row');
    assert.equal(r3.booking_notes ?? '', '', 'untouched booking still has no notes');
    assert.equal(r3.has_guest_note ?? 0, 0, 'untouched guest still has no guest note');

    // The derived list (same pure function the page uses) merges the
    // live rows: each flagged stay once, with its reasons.
    const built = buildNeedsAttention(allRows(after) as unknown as FrontDeskStay[]);
    const ids = built.map((i) => i.stay.id);
    assert.equal(new Set(ids).size, ids.length, 'no stay is duplicated in the attention list');
    const item2 = built.find((i) => i.stay.booking_number === 'BK-2026-0002');
    const item1 = built.find((i) => i.stay.booking_number === 'BK-2026-0001');
    assert.ok(item2, 'arrival with a booking note is in the attention list');
    assert.ok(item2.reasons.includes('note'), 'arrival reason includes note');
    assert.ok(item1, 'in-house guest with a guest-file note is in the attention list');
    assert.ok(item1.reasons.includes('guest_note'), 'in-house reason includes guest_note');
    // A stay with no reason at all is absent — BK-2026-0003 has no note
    // and no guest note; it appears only if it owes a collectable due.
    const item3 = built.find((i) => i.stay.booking_number === 'BK-2026-0003');
    if (item3) {
      assert.deepEqual(item3.reasons, ['balance'], 'untouched departure appears only via a real balance due');
    }
  } finally {
    await close();
  }
});
