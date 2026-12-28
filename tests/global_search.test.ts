import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Global search (program item 13, GAP §13): the home-screen box reuses
 * the EXISTING /api/search endpoint (the same one behind the top-bar
 * quick search) — flat results grouped by type in the UI, permission-
 * gated per section on the server. The home box adds what the top bar
 * lacks: grouped results and navigation to the actual record (guest
 * detail / booking details / room page) instead of just its page.
 * Every test boots its own FRESH-SEED app+DB. Seed data only — no real
 * names or numbers.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-global-search-${Date.now()}-${bootN}.db`);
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
    let json: Record<string, unknown> = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json };
  };
}

type Api = ReturnType<typeof makeApi>;

async function loginAs(api: Api, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

type SearchResult = { type: string; id: number; title: string; subtitle: string; route: string };

async function search(api: Api, token: string, q: string): Promise<{ status: number; results: SearchResult[] }> {
  const res = await api(`/api/search?q=${encodeURIComponent(q)}`, { token });
  return { status: res.status, results: (res.json.results as SearchResult[]) || [] };
}

const ofType = (results: SearchResult[], type: string) => results.filter((r) => r.type === type);

test('global search: guest by Arabic name, ID number and phone', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'reception');
    // Seed guest: خالد منصور السيد, ID 29005140102345, phone +201009998877.
    const byName = await search(api, token, 'خالد');
    assert.equal(byName.status, 200);
    assert.equal(ofType(byName.results, 'GUEST').length, 1);
    assert.equal(ofType(byName.results, 'GUEST')[0].title, 'خالد منصور السيد');
    // The same guest's booking matches by guest name too.
    assert.ok(ofType(byName.results, 'BOOKING').some((b) => b.title === 'BK-2026-0001'));

    const byId = await search(api, token, '29005140102345');
    assert.equal(ofType(byId.results, 'GUEST').length, 1);
    assert.ok(ofType(byId.results, 'GUEST')[0].subtitle.includes('29005140102345'));

    const byPhone = await search(api, token, '1009998877');
    assert.equal(ofType(byPhone.results, 'GUEST').length, 1);
    assert.ok(ofType(byPhone.results, 'GUEST')[0].subtitle.includes('+201009998877'));
  } finally {
    await close();
  }
});

test('global search: booking by number, by phone and by room; room by number', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'reception');

    const byBooking = await search(api, token, 'BK-2026-0002');
    assert.equal(ofType(byBooking.results, 'BOOKING').length, 1);
    assert.equal(ofType(byBooking.results, 'BOOKING')[0].title, 'BK-2026-0002');

    // Booking found through the guest's phone as well.
    const byPhone = await search(api, token, '1009998877');
    assert.ok(ofType(byPhone.results, 'BOOKING').some((b) => b.title === 'BK-2026-0001'));

    // Room 101 is occupied by BK-2026-0001: the room group finds it,
    // and the booking group finds the booking through its room.
    const byRoom = await search(api, token, '101');
    assert.ok(ofType(byRoom.results, 'ROOM').some((r) => r.title === 'غرفة 101'));
    assert.ok(ofType(byRoom.results, 'BOOKING').some((b) => b.title === 'BK-2026-0001'));
  } finally {
    await close();
  }
});

test('global search: no match returns empty results, not an error', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'reception');
    const res = await search(api, token, 'zzzz-no-such-guest-999');
    assert.equal(res.status, 200);
    assert.deepEqual(res.results, []);
  } finally {
    await close();
  }
});

test('global search: short or empty query never dumps data', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'reception');
    for (const q of ['', 'خ']) {
      const res = await search(api, token, q);
      assert.equal(res.status, 200, `q=${JSON.stringify(q)}`);
      assert.deepEqual(res.results, []);
    }
  } finally {
    await close();
  }
});

test('global search: sections the user may not see never appear', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    // Treasurer holds none of guests.view / reservations.view / rooms.view
    // (nor invoices.view / inventory.view) — nothing at all comes back.
    const treasurer = await loginAs(api, 'treasurer');
    const none = await search(api, treasurer, 'خالد');
    assert.equal(none.status, 200);
    assert.deepEqual(none.results, []);

    // Buffet staff sees guests + reservations but NOT rooms.
    const buffet = await loginAs(api, 'buffet');
    const partial = await search(api, buffet, '101');
    assert.equal(ofType(partial.results, 'ROOM').length, 0, 'rooms must stay hidden without rooms.view');
    assert.ok(ofType(partial.results, 'BOOKING').some((b) => b.title === 'BK-2026-0001'), 'booking found via its room');

    // Storekeeper holds none of the five search permissions either.
    const storekeeper = await loginAs(api, 'storekeeper');
    const sk = await search(api, storekeeper, 'BK-2026-0001');
    assert.deepEqual(sk.results, []);
  } finally {
    await close();
  }
});

test('global search: unauthenticated is rejected', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const res = await api('/api/search?q=%D8%AE%D8%A7%D9%84%D8%AF');
    assert.equal(res.status, 401);
  } finally {
    await close();
  }
});
