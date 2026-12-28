import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import {
  checkRateLimit,
  escapeHtml,
  hashReviewToken,
  normalizeWhatsAppPhone,
  resetReviewRateLimits,
  sanitizeComment
} from '../server/services/guestReviewService.ts';

/**
 * Guest reviews after checkout (migration 076) — extreme cases:
 * reused token, expired link, revoked/rotated link, spam rate limit,
 * XSS comment, honeypot, permission walls, low-rating alert, and the
 * real check-out hook creating the invite automatically.
 * Fresh-seed app+DB, fake guests only.
 */
// QA 2026-12-28: review-link origins are honoured only for the request
// Host or KELANY_ALLOWED_ORIGINS — allowlist the deployed frontend here.
process.env.KELANY_ALLOWED_ORIGINS = 'https://kelany-v3.vercel.app';

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-reviews-${Date.now()}-${bootN}.db`);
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
    let json: Record<string, any> = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json, headers: res.headers };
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

let fixtureN = 0;
/** Fake guest + booking + stay in the given status. Returns stayId. */
function makeStay(status: string, phone = '01001234567'): number {
  fixtureN += 1;
  const db = getDb();
  const pid = (db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id;
  const room = db.prepare('SELECT id, room_type_id FROM rooms WHERE property_id = ? LIMIT 1').get(pid) as {
    id: number;
    room_type_id: number;
  };
  const guest = db
    .prepare(
      `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, phone)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(pid, `REV-G-${fixtureN}`, `Test Guest ${fixtureN}`, `نزيل تجريبي ${fixtureN}`, phone);
  const booking = db
    .prepare(
      `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status)
       VALUES (?, ?, ?, ?)`
    )
    .run(pid, `REV-B-${fixtureN}`, Number(guest.lastInsertRowid), status === 'CHECKED_IN' ? 'CHECKED_IN' : 'CHECKED_OUT');
  const stay = db
    .prepare(
      `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id,
                          check_in_date, check_out_date, actual_check_out_at, status)
       VALUES (?, ?, ?, ?, ?, '2026-12-20', '2026-12-22', datetime('now'), ?)`
    )
    .run(pid, Number(booking.lastInsertRowid), `REV-S-${fixtureN}`, room.id, room.room_type_id, status);
  db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, 1)').run(
    Number(stay.lastInsertRowid),
    Number(guest.lastInsertRowid)
  );
  return Number(stay.lastInsertRowid);
}

test('guest reviews: full flow + extreme cases', async (t) => {
  const { baseUrl, close } = await bootFresh();
  const api = makeApi(baseUrl);
  try {
    const manager = await loginAs(api, 'manager');
    const reception = await loginAs(api, 'reception');
    const accountant = await loginAs(api, 'accountant');

    await t.test('checkout auto-creates the invite; token never in checkout response', async () => {
      const stayId = makeStay('CHECKED_IN');
      const res = await api(`/api/reservations/stays/${stayId}/check-out`, {
        method: 'POST',
        token: reception,
        body: {}
      });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.deepEqual(res.json.reviewInviteStayIds, [stayId]);
      assert.ok(!JSON.stringify(res.json).includes('token'), 'no token leaks in checkout response');
      const invite = getDb()
        .prepare('SELECT status, token_hash FROM guest_review_invites WHERE stay_id = ?')
        .get(stayId) as { status: string; token_hash: string };
      assert.equal(invite.status, 'PENDING');
      assert.match(invite.token_hash, /^[0-9a-f]{64}$/, 'only the hash is stored');
    });

    await t.test('issue link: QR + WhatsApp share; public page shows first name only', async () => {
      resetReviewRateLimits();
      const stayId = makeStay('CHECKED_OUT');
      const res = await api('/api/reviews/invites', {
        method: 'POST',
        token: reception,
        body: { stayId, origin: 'https://kelany-v3.vercel.app' }
      });
      assert.equal(res.status, 201, JSON.stringify(res.json));
      assert.match(res.json.url, /^https:\/\/kelany-v3\.vercel\.app\/review\?token=[A-Za-z0-9_-]{43}$/);
      assert.ok(String(res.json.qrDataUrl).startsWith('data:image/png;base64,'));
      assert.ok(String(res.json.whatsappUrl).startsWith('https://wa.me/201001234567?text='));
      assert.ok(decodeURIComponent(String(res.json.whatsappUrl)).includes(res.json.url));
      const token = String(res.json.invite.token);
      const pub = await api(`/api/public/reviews?token=${token}`);
      assert.equal(pub.status, 200, JSON.stringify(pub.json));
      assert.equal(pub.json.guestFirstName, 'نزيل');
      assert.ok(!JSON.stringify(pub.json).includes('01001234567'), 'no phone on public page');
      assert.equal(pub.json.categories.length, 5);
    });

    await t.test('submit once; reused token is 409 everywhere', async () => {
      resetReviewRateLimits();
      const stayId = makeStay('CHECKED_OUT');
      const issued = await api('/api/reviews/invites', {
        method: 'POST',
        token: reception,
        body: { stayId, origin: 'https://example.test' }
      });
      const token = String(issued.json.invite.token);
      const submit = await api('/api/public/reviews/submit', {
        method: 'POST',
        body: { token, overallRating: 5, categories: { cleanliness: 5, staff: 4 }, comment: 'إقامة ممتازة' }
      });
      assert.equal(submit.status, 201, JSON.stringify(submit.json));
      assert.equal(submit.json.lowRatingAlert, false);

      const again = await api('/api/public/reviews/submit', {
        method: 'POST',
        body: { token, overallRating: 1, comment: 'محاولة تانية' }
      });
      assert.equal(again.status, 409);
      assert.equal(again.json.error, 'REVIEW_ALREADY_SUBMITTED');

      const pub = await api(`/api/public/reviews?token=${token}`);
      assert.equal(pub.status, 409);

      const reissue = await api('/api/reviews/invites', {
        method: 'POST',
        token: reception,
        body: { stayId, origin: 'https://example.test' }
      });
      assert.equal(reissue.status, 409, 'no new link after a review exists');

      const rows = getDb()
        .prepare('SELECT COUNT(*) AS c FROM guest_reviews WHERE stay_id = ?')
        .get(stayId) as { c: number };
      assert.equal(rows.c, 1, 'exactly one review per stay');
    });

    await t.test('low rating alerts managers; XSS comment stored as inert text', async () => {
      resetReviewRateLimits();
      const stayId = makeStay('CHECKED_OUT');
      const issued = await api('/api/reviews/invites', {
        method: 'POST',
        token: reception,
        body: { stayId, origin: 'https://example.test' }
      });
      const token = String(issued.json.invite.token);
      const xss = '<script>alert(1)</script><img src=x onerror=alert(2)>';
      const submit = await api('/api/public/reviews/submit', {
        method: 'POST',
        body: { token, overallRating: 1, categories: { cleanliness: 1 }, comment: xss }
      });
      assert.equal(submit.status, 201, JSON.stringify(submit.json));
      assert.equal(submit.json.lowRatingAlert, true);

      const notif = getDb()
        .prepare(
          `SELECT target_role_code, severity, title_ar FROM notifications
           WHERE category = 'GUEST_REVIEW_LOW' ORDER BY id DESC`
        )
        .all() as Array<{ target_role_code: string; severity: string; title_ar: string }>;
      assert.ok(notif.length >= 2, 'manager roles notified');
      assert.ok(notif.some((n) => n.target_role_code === 'HOTEL_MANAGER'));
      assert.ok(notif.every((n) => n.severity === 'error'), '1 star = error severity');

      const list = await api('/api/reviews?rating=1', { token: manager });
      assert.equal(list.status, 200);
      const row = list.json.reviews.find((r: any) => r.stayId === stayId);
      assert.ok(row, 'low review in manager list');
      assert.equal(row.comment, xss, 'comment round-trips verbatim as data');
      assert.equal(escapeHtml(row.comment).includes('<script>'), false, 'escapeHtml neutralises it');
      assert.ok(list.json.summary.lowCount >= 1);
      assert.ok(list.json.summary.average !== null);
    });

    await t.test('expired, revoked, rotated and garbage tokens all fail closed', async () => {
      resetReviewRateLimits();
      const stayId = makeStay('CHECKED_OUT');
      const first = await api('/api/reviews/invites', {
        method: 'POST',
        token: reception,
        body: { stayId, origin: 'https://example.test' }
      });
      const oldToken = String(first.json.invite.token);
      // Rotate: old link dies immediately.
      const second = await api('/api/reviews/invites', {
        method: 'POST',
        token: reception,
        body: { stayId, origin: 'https://example.test' }
      });
      const newToken = String(second.json.invite.token);
      assert.notEqual(oldToken, newToken);
      assert.equal((await api(`/api/public/reviews?token=${oldToken}`)).status, 404);
      assert.equal((await api(`/api/public/reviews?token=${newToken}`)).status, 200);

      // Expire it in the DB.
      getDb()
        .prepare("UPDATE guest_review_invites SET expires_at = '2020-01-01T00:00:00.000Z' WHERE stay_id = ?")
        .run(stayId);
      const expired = await api(`/api/public/reviews?token=${newToken}`);
      assert.equal(expired.status, 410);
      assert.equal(expired.json.error, 'REVIEW_LINK_EXPIRED');
      const expiredSubmit = await api('/api/public/reviews/submit', {
        method: 'POST',
        body: { token: newToken, overallRating: 5 }
      });
      assert.equal(expiredSubmit.status, 410);

      // Revoke path.
      const stay2 = makeStay('CHECKED_OUT');
      const issued2 = await api('/api/reviews/invites', {
        method: 'POST',
        token: reception,
        body: { stayId: stay2, origin: 'https://example.test' }
      });
      const token2 = String(issued2.json.invite.token);
      const revoke = await api(`/api/reviews/invites/${stay2}/revoke`, {
        method: 'POST',
        token: reception,
        body: {}
      });
      assert.equal(revoke.status, 200);
      assert.equal((await api(`/api/public/reviews?token=${token2}`)).status, 404);

      // Garbage / missing / SQL-flavoured tokens.
      for (const bad of ['', 'x', "' OR 1=1 --", 'A'.repeat(43), '../../etc/passwd']) {
        const r = await api(`/api/public/reviews?token=${encodeURIComponent(bad)}`);
        assert.equal(r.status, 404, `token ${JSON.stringify(bad)}`);
      }
    });

    await t.test('validation: rating bounds, honeypot, comment cap, not-checked-out', async () => {
      resetReviewRateLimits();
      const stayId = makeStay('CHECKED_OUT');
      const issued = await api('/api/reviews/invites', {
        method: 'POST',
        token: reception,
        body: { stayId, origin: 'https://example.test' }
      });
      const token = String(issued.json.invite.token);
      for (const body of [
        { token },
        { token, overallRating: 0 },
        { token, overallRating: 6 },
        { token, overallRating: 3.5 },
        { token, overallRating: 'five' },
        { token, overallRating: 4, categories: { staff: 9 } },
        { token, overallRating: 4, comment: 'x'.repeat(1001) }
      ]) {
        resetReviewRateLimits(); // each validation case judged on its own, not the spam budget
        const r = await api('/api/public/reviews/submit', { method: 'POST', body });
        assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80));
      }
      const honeypot = await api('/api/public/reviews/submit', {
        method: 'POST',
        body: { token, overallRating: 5, website: 'http://spam.example' }
      });
      assert.equal(honeypot.status, 404, 'bot trap fails like a bad link');
      // None of the failed attempts consumed the invite.
      const ok = await api('/api/public/reviews/submit', {
        method: 'POST',
        body: { token, overallRating: 4 }
      });
      assert.equal(ok.status, 201);

      const inHouse = makeStay('CHECKED_IN');
      const early = await api('/api/reviews/invites', {
        method: 'POST',
        token: reception,
        body: { stayId: inHouse, origin: 'https://example.test' }
      });
      assert.equal(early.status, 409);
      assert.equal(early.json.error, 'REVIEW_STAY_NOT_CHECKED_OUT');
    });

    await t.test('spam: submit rate limit trips with 429 + Retry-After', async () => {
      resetReviewRateLimits();
      let last: Awaited<ReturnType<Api>> | null = null;
      for (let i = 0; i < 12; i++) {
        last = await api('/api/public/reviews/submit', {
          method: 'POST',
          body: { token: 'B'.repeat(43), overallRating: 5 }
        });
        if (last.status === 429) break;
      }
      assert.equal(last?.status, 429);
      assert.equal(last?.json.error, 'REVIEW_RATE_LIMITED');
      assert.ok(Number(last?.headers.get('retry-after')) > 0);
      resetReviewRateLimits();
    });

    await t.test('permissions: reception sends but cannot read; accountant neither', async () => {
      const stayId = makeStay('CHECKED_OUT');
      assert.equal(
        (await api('/api/reviews/invites', { method: 'POST', token: accountant, body: { stayId } })).status,
        403
      );
      assert.equal((await api('/api/reviews', { token: reception })).status, 403);
      assert.equal((await api('/api/reviews', { token: accountant })).status, 403);
      assert.equal((await api('/api/reviews/pending', { token: accountant })).status, 403);
      assert.equal((await api('/api/reviews/pending', { token: reception })).status, 200);
      assert.equal((await api('/api/reviews', { token: manager })).status, 200);
      assert.equal((await api('/api/reviews')).status, 401);
      // Settings: manager (admin.settings via all-perms) yes, reception no.
      assert.equal(
        (await api('/api/reviews/settings', { method: 'PUT', token: reception, body: { inviteDays: 3 } })).status,
        403
      );
      const saved = await api('/api/reviews/settings', {
        method: 'PUT',
        token: manager,
        body: { inviteDays: 7, lowThreshold: 3 }
      });
      assert.equal(saved.status, 200, JSON.stringify(saved.json));
      assert.equal(saved.json.settings.inviteDays, 7);
      assert.equal(saved.json.settings.lowThreshold, 3);
      // Restore defaults for any later subtest.
      await api('/api/reviews/settings', {
        method: 'PUT',
        token: manager,
        body: { inviteDays: 14, lowThreshold: 2 }
      });
    });

    await t.test('unit: helpers', () => {
      assert.equal(normalizeWhatsAppPhone('0100 123 4567'), '201001234567');
      assert.equal(normalizeWhatsAppPhone('+20 100 123 4567'), '201001234567');
      assert.equal(normalizeWhatsAppPhone('00201001234567'), '201001234567');
      assert.equal(sanitizeComment('  أهلاً\u0007 بالعالم  '), 'أهلاً بالعالم');
      assert.match(hashReviewToken('abc'), /^[0-9a-f]{64}$/);
      resetReviewRateLimits();
      assert.equal(checkRateLimit('t', 'ip1', 2, 60000, 1000).allowed, true);
      assert.equal(checkRateLimit('t', 'ip1', 2, 60000, 1001).allowed, true);
      assert.equal(checkRateLimit('t', 'ip1', 2, 60000, 1002).allowed, false);
      assert.equal(checkRateLimit('t', 'ip1', 2, 60000, 1000 + 60001).allowed, true, 'window resets');
      resetReviewRateLimits();
    });
  } finally {
    await close();
  }
});
