// جولة تعجيزية 2026-12-30 — بوابة النزيل QR + طلبات/SOS + مكالمة
// صوتية (إشارة فقط) + الطابور غير المتصل + النسخ/الاستعادة من
// زاوية التلاعب. بيانات بذرة محلية معلّمة فقط، لا حي ولا دفع.
// الصوت الحقيقي على واي فاي الفندق وضيف حقيقي: بوابات لا تُغلق هنا.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';
import { resetReviewRateLimits, checkRateLimit } from '../server/services/guestReviewService.ts';
import {
  OfflineQueue, memoryAdapter, classifySyncError, validateOfflineBody,
  type OfflineOp
} from '../src/lib/offlineQueue.ts';
import {
  BACKUP_EXCLUDED_TABLES, buildRestorePlan, exportSnapshot,
  parseAndValidateSnapshot, snapshotChecksum
} from '../server/services/backupService.ts';

process.env.KELANY_DISABLE_PUSH_DRAIN = '1';
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.DATABASE_URL;

let bootN = 0;
async function bootFresh() {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-qa30-${Date.now()}-${bootN}.db`);
  process.env.KELANY_UPLOAD_DIR = path.resolve(`./data/kelany-qa30-uploads-${Date.now()}-${bootN}`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const api = async (urlPath: string, options: {
    method?: string; token?: string; body?: unknown; headers?: Record<string, string>;
  } = {}) => {
    const headers: Record<string, string> = { ...(options.headers || {}) };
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
  };
  const login = async (u: string) => {
    const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
    assert.equal(r.status, 200, `login ${u}: ${JSON.stringify(r.json)}`);
    if (u === 'reception') {
      await api('/api/shifts/open', { method: 'POST', token: String(r.json.token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
    }
    return String(r.json.token);
  };
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(dbPath + suffix); } catch { /* cleanup */ }
    }
    fs.rmSync(process.env.KELANY_UPLOAD_DIR!, { recursive: true, force: true });
  };
  return { api, login, close, baseUrl };
}

const tokenFromLink = (link: string) => new URL(link).searchParams.get('token') || '';

/* ================= بوابة النزيل: توكن وطلبات وSOS ================= */

test('qa30 portal: forged/cross-stay tokens, SOS flood via serviceId, schedule bounds, injection text', async () => {
  const { api, login, close, baseUrl } = await bootFresh();
  try {
    resetReviewRateLimits();
    const db = getDb();
    const rec = await login('reception');
    const mgr = await login('manager');
    const hk = await login('housekeeping');
    const stays = (await api('/api/guest-portal/stays', { token: rec })).json.stays;
    assert.ok(stays.length >= 2);
    const [stayA, stayB] = stays;
    const issue = async (stayId: number) => {
      const r = await api('/api/guest-portal/tokens', { method: 'POST', token: rec, body: { stayId, origin: baseUrl } });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      return tokenFromLink(r.json.link);
    };
    const tokA = await issue(stayA.stayId);
    const tokB = await issue(stayB.stayId);
    const pubA = await api(`/api/public/guest-portal?token=${encodeURIComponent(tokA)}`);
    assert.equal(pubA.status, 200);
    const services = pubA.json.services as Array<any>;
    const svc = (code: string) => services.find((s) => s.code === code);

    // --- هجمات توكن (6) ---
    const forged = 'A'.repeat(43);
    const tampered = tokA.slice(0, -1) + (tokA.endsWith('A') ? 'B' : 'A');
    for (const [label, t] of [['forged', forged], ['tampered', tampered], ['empty', ''],
      ['short', 'abc'], ['sqlish', "' OR 1=1 --".padEnd(43, 'x')], ['arrayish', '[]']] as const) {
      const r = await api(`/api/public/guest-portal?token=${encodeURIComponent(t)}`);
      assert.ok(r.status === 404 || r.status === 410, `${label}: ${r.status}`);
      assert.match(String(r.json.message || ''), /[؀-ۿ]/, `${label} Arabic reason`);
    }
    // تعداد معرّفات: إلغاء طلب إقامة أخرى بتوكني + معرّفات عشوائية
    const reqB = await api('/api/public/guest-portal/requests', { method: 'POST', body: { token: tokB, type: 'LUGGAGE' } });
    assert.equal(reqB.status, 201, JSON.stringify(reqB.json));
    const crossCancel = await api(`/api/public/guest-portal/requests/${reqB.json.request.id}/cancel`,
      { method: 'POST', body: { token: tokA } });
    assert.equal(crossCancel.status, 404, 'cross-stay cancel must not work');
    for (const id of [999999, -1, 0]) {
      const r = await api(`/api/public/guest-portal/requests/${id}/cancel`, { method: 'POST', body: { token: tokA } });
      assert.equal(r.status, 404, `enumerate ${id}`);
    }
    // تسريب: صفحة النزيل لا تحمل اسم نزيل آخر ولا تكلفة ولا هاشات
    const pubJson = JSON.stringify(pubA.json);
    assert.ok(!pubJson.includes('cost_price') && !pubJson.includes('password_hash')
      && !pubJson.includes('token_hash'), 'no cost/secret fields');
    if (stayB.guestName && stayB.guestName !== stayA.guestName) {
      assert.ok(!pubJson.includes(stayB.guestName), 'other guest name leaked');
    }

    // --- SOS: إغراق عبر serviceId بلا type (تجاوز دلو SOS بالمسار) ---
    resetReviewRateLimits();
    const sosId = svc('SOS').id;
    const sosResults: number[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await api('/api/public/guest-portal/requests', { method: 'POST', body: { token: tokA, serviceId: sosId } });
      sosResults.push(r.status);
    }
    assert.deepEqual(sosResults.slice(0, 3), [201, 201, 201], `first SOS legit: ${sosResults}`);
    assert.ok(sosResults.slice(3).every((s) => s === 429),
      `SOS flood via serviceId must hit the SOS cap, got ${sosResults}`);
    // SOS بتوكن ميت
    const deadSos = await api('/api/public/guest-portal/requests', { method: 'POST', body: { token: forged, type: 'SOS' } });
    assert.equal(deadSos.status, 404);

    // --- حدود الجدولة: ماضٍ بعيد ومستقبل خيالي مرفوضان، القريب شرعي ---
    resetReviewRateLimits();
    const past = await api('/api/public/guest-portal/requests', {
      method: 'POST', body: { token: tokA, type: 'WAKEUP', scheduledAt: new Date(Date.now() - 86_400_000).toISOString() }
    });
    assert.equal(past.status, 400, `wakeup yesterday: ${JSON.stringify(past.json)}`);
    const far = await api('/api/public/guest-portal/requests', {
      method: 'POST', body: { token: tokA, type: 'TAXI', location: 'المطار', scheduledAt: '2999-01-01T10:00:00Z' }
    });
    assert.equal(far.status, 400, `taxi year 2999: ${JSON.stringify(far.json)}`);
    const soon = await api('/api/public/guest-portal/requests', {
      method: 'POST', body: { token: tokA, type: 'WAKEUP', scheduledAt: new Date(Date.now() + 2 * 3600_000).toISOString() }
    });
    assert.equal(soon.status, 201, `legit wakeup: ${JSON.stringify(soon.json)}`);

    // --- حقن في رسالة المدير: لا HTML ولا رابط يبقى كما هو ---
    const msg = await api('/api/public/guest-portal/requests', {
      method: 'POST',
      body: { token: tokA, type: 'MANAGER_MESSAGE', details: '<script>alert(1)</script> شوف https://evil.example/x?a=1' }
    });
    assert.equal(msg.status, 201, JSON.stringify(msg.json));
    const stored = String(msg.json.request.details || '');
    assert.ok(!stored.includes('<script') && !stored.includes('evil.example'),
      `injection stored verbatim: ${stored}`);

    // --- تمديد من البوابة: طلب فقط، تاريخ الخروج لا يتحرك بلا اعتماد ---
    const before = (await db.prepare('SELECT check_out_date FROM stays WHERE id = ?').get(stayA.stayId)) as any;
    const ext = await api('/api/public/guest-portal/requests', {
      method: 'POST', body: { token: tokA, type: 'EXTEND_STAY', details: 'عايز أمدد ليلة كمان' }
    });
    assert.equal(ext.status, 201);
    assert.equal(ext.json.request.status, 'NEW');
    const after = (await db.prepare('SELECT check_out_date FROM stays WHERE id = ?').get(stayA.stayId)) as any;
    assert.equal(after.check_out_date, before.check_out_date, 'extension auto-applied without approval');

    // --- إغراق مجاني مكرر + كميات شاذة ---
    resetReviewRateLimits();
    const clean1 = await api('/api/public/guest-portal/requests', { method: 'POST', body: { token: tokA, type: 'CLEANING_NOW' } });
    assert.equal(clean1.status, 201);
    const clean2 = await api('/api/public/guest-portal/requests', { method: 'POST', body: { token: tokA, type: 'CLEANING_NOW' } });
    assert.equal(clean2.status, 409, 'duplicate open free request');
    for (const q of [-3, 0, 2.5, 999, 'كثير']) {
      const r = await api('/api/public/guest-portal/requests', {
        method: 'POST', body: { token: tokA, type: 'TOWELS', quantity: q }
      });
      assert.equal(r.status, 400, `towels qty ${q}: ${r.status}`);
    }
    const towelsOk = await api('/api/public/guest-portal/requests', {
      method: 'POST', body: { token: tokA, type: 'TOWELS', quantity: 2 }
    });
    assert.equal(towelsOk.status, 201, 'legit towels');

    // --- انتقالات حالة الموظف: لا رجوع ولا استلام مزدوج ولا قسم آخر ---
    const lug = await api('/api/public/guest-portal/requests', { method: 'POST', body: { token: tokA, type: 'LUGGAGE' } });
    assert.equal(lug.status, 201, JSON.stringify(lug.json));
    const lugId = lug.json.request.id;
    const hkTouch = await api(`/api/guest-portal/requests/${lugId}/status`,
      { method: 'POST', token: hk, body: { status: 'RECEIVED' } });
    assert.equal(hkTouch.status, 403, 'housekeeping touching front-desk request');
    const claim1 = await api(`/api/guest-portal/requests/${lugId}/status`,
      { method: 'POST', token: rec, body: { status: 'RECEIVED' } });
    assert.equal(claim1.status, 200);
    const claim2 = await api(`/api/guest-portal/requests/${lugId}/status`,
      { method: 'POST', token: mgr, body: { status: 'RECEIVED' } });
    assert.equal(claim2.status, 409, `second claim overwrote handler: ${claim2.status}`);
    const prog = await api(`/api/guest-portal/requests/${lugId}/status`,
      { method: 'POST', token: rec, body: { status: 'IN_PROGRESS' } });
    assert.equal(prog.status, 200);
    const backwards = await api(`/api/guest-portal/requests/${lugId}/status`,
      { method: 'POST', token: rec, body: { status: 'RECEIVED' } });
    assert.equal(backwards.status, 409, 'backwards transition');
    const done = await api(`/api/guest-portal/requests/${lugId}/status`,
      { method: 'POST', token: rec, body: { status: 'DONE' } });
    assert.equal(done.status, 200);
    const doneAgain = await api(`/api/guest-portal/requests/${lugId}/status`,
      { method: 'POST', token: mgr, body: { status: 'DONE' } });
    assert.equal(doneAgain.status, 409, 'double close');
    const guestCancelDone = await api(`/api/public/guest-portal/requests/${lugId}/cancel`,
      { method: 'POST', body: { token: tokA } });
    assert.equal(guestCancelDone.status, 409, 'guest cancels closed request');

    // استلام متزامن من قسمين/شخصين: واحد فقط يكسب
    resetReviewRateLimits();
    const charger = await api('/api/public/guest-portal/requests', { method: 'POST', body: { token: tokA, type: 'CHARGER' } });
    assert.equal(charger.status, 201);
    const race = await Promise.all([
      api(`/api/guest-portal/requests/${charger.json.request.id}/status`, { method: 'POST', token: hk, body: { status: 'RECEIVED' } }),
      api(`/api/guest-portal/requests/${charger.json.request.id}/status`, { method: 'POST', token: mgr, body: { status: 'RECEIVED' } })
    ]);
    assert.deepEqual(race.map((r) => r.status).sort(), [200, 409], `concurrent claim: ${race.map((r) => r.status)}`);

    // --- موت الرابط: إعادة إصدار تلغي القديم، إلغاء يقتل، خروج يقتل ---
    const tokA2 = await issue(stayA.stayId);
    const oldDead = await api(`/api/public/guest-portal?token=${encodeURIComponent(tokA)}`);
    assert.equal(oldDead.status, 404, 'reissue must kill old link');
    const newAlive = await api(`/api/public/guest-portal?token=${encodeURIComponent(tokA2)}`);
    assert.equal(newAlive.status, 200, 'new link works');
    await api(`/api/guest-portal/tokens/${stayB.stayId}/revoke`, { method: 'POST', token: rec, body: {} });
    const revoked = await api(`/api/public/guest-portal?token=${encodeURIComponent(tokB)}`);
    assert.equal(revoked.status, 404, 'revoked link');
    await db.prepare("UPDATE stays SET status = 'CHECKED_OUT' WHERE id = ?").run(stayA.stayId);
    const afterCheckout = await api(`/api/public/guest-portal?token=${encodeURIComponent(tokA2)}`);
    assert.equal(afterCheckout.status, 410, 'link dies at checkout');
    const sosAfterCheckout = await api('/api/public/guest-portal/requests',
      { method: 'POST', body: { token: tokA2, type: 'SOS' } });
    assert.equal(sosAfterCheckout.status, 410, 'SOS after checkout');

    // حد المعدل نفسه (وحدة): الرابع في دلو 3 يُرفض
    resetReviewRateLimits();
    const rl = [0, 1, 2, 3].map(() => checkRateLimit('qa30-bucket', 'x', 3, 600_000).allowed);
    assert.deepEqual(rl, [true, true, true, false]);
  } finally { await close(); }
});

test('qa30 portal buffet/paid: client price tamper, quantity chaos, merged overflow, giant cart', async () => {
  const { api, login, close, baseUrl } = await bootFresh();
  try {
    resetReviewRateLimits();
    const rec = await login('reception');
    const mgr = await login('manager');
    const stays = (await api('/api/guest-portal/stays', { token: rec })).json.stays;
    const issued = await api('/api/guest-portal/tokens', {
      method: 'POST', token: rec, body: { stayId: stays[0].stayId, origin: baseUrl }
    });
    const tok = tokenFromLink(issued.json.link);
    const pub = await api(`/api/public/guest-portal?token=${encodeURIComponent(tok)}`);
    assert.ok(pub.json.menu.length > 0);
    const item = pub.json.menu.find((m: any) => m.available) || pub.json.menu[0];
    const buffetSvc = pub.json.services.find((s: any) => s.kind === 'BUFFET_MENU');
    const order = (items: unknown, extra: Record<string, unknown> = {}) =>
      api('/api/public/guest-portal/requests', {
        method: 'POST', body: { token: tok, serviceId: buffetSvc.id, type: buffetSvc.code, items, ...extra }
      });

    // سعر معدّل من العميل يُتجاهل: المبلغ = سعر القائمة الخادمي
    const tamper = await order([{ menuItemId: item.id, quantity: 1, price: 0.01, unitPrice: 0.01 }], { amount: 0.01 });
    assert.equal(tamper.status, 201, JSON.stringify(tamper.json));
    assert.equal(Number(tamper.json.request.amount), Number(item.price), 'client price must not stick');

    for (const q of [-1, 0, 1.5, 21, 10000, '2; DROP']) {
      const r = await order([{ menuItemId: item.id, quantity: q }]);
      assert.equal(r.status, 400, `buffet qty ${q}: ${r.status} ${JSON.stringify(r.json)}`);
    }
    // دمج سطرين يتجاوز الحد: رفض صريح لا قصّ صامت للكمية/المبلغ
    const merged = await order([
      { menuItemId: item.id, quantity: 15 }, { menuItemId: item.id, quantity: 15 }
    ]);
    assert.equal(merged.status, 400, `merged 15+15 silently capped: ${merged.status}`);
    // معرّف قمامة مخلوط بصالح: رفض لا تجاهل صامت
    const mixed = await order([{ menuItemId: 'x', quantity: 1 }, { menuItemId: item.id, quantity: 1 }]);
    assert.equal(mixed.status, 400, `garbage item id ignored: ${mixed.status}`);
    // سلة عملاقة
    const giant = await order(Array.from({ length: 200 }, () => ({ menuItemId: item.id, quantity: 1 })));
    assert.equal(giant.status, 400, `giant cart: ${giant.status}`);
    // صنف غير موجود
    const ghost = await order([{ menuItemId: 999999, quantity: 1 }]);
    assert.ok(ghost.status >= 400 && ghost.status < 500, `ghost item: ${ghost.status}`);
    // شرعي بعد كل ذلك
    resetReviewRateLimits();
    const legit = await order([{ menuItemId: item.id, quantity: 1 }]);
    assert.equal(legit.status, 201, `legit buffet order: ${JSON.stringify(legit.json)}`);

    // خدمة مدفوعة بالكتالوج: سعر العميل لا يحرّك المبلغ، كمية فوق الحد تُرفض
    const created = await api('/api/guest-portal/services', {
      method: 'POST', token: mgr,
      body: { nameAr: 'خدمة اختبار مدفوعة', department: 'HOUSEKEEPING', isPaid: true, price: 50, maxQuantity: 3 }
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const paidId = created.json.service.id;
    const overQty = await api('/api/public/guest-portal/requests', {
      method: 'POST', body: { token: tok, serviceId: paidId, quantity: 99 }
    });
    assert.equal(overQty.status, 400);
    const paidTamper = await api('/api/public/guest-portal/requests', {
      method: 'POST', body: { token: tok, serviceId: paidId, quantity: 2, price: 1, amount: 2 }
    });
    assert.equal(paidTamper.status, 201, JSON.stringify(paidTamper.json));
    assert.equal(Number(paidTamper.json.request.amount), 100, 'paid service frozen server price x2');
    // إلغاء طلب مدفوع من النزيل ممنوع (على حساب الغرفة)
    const cancelPaid = await api(`/api/public/guest-portal/requests/${paidTamper.json.request.id}/cancel`,
      { method: 'POST', body: { token: tok } });
    assert.equal(cancelPaid.status, 409);
  } finally { await close(); }
});

test('qa30 call signalling: forged/cross-stay token, wrong-side kinds, staff signal before answer', async () => {
  const { api, login, close, baseUrl } = await bootFresh();
  try {
    resetReviewRateLimits();
    const rec = await login('reception');
    const mgr = await login('manager');
    const stays = (await api('/api/guest-portal/stays', { token: rec })).json.stays;
    const issue = async (stayId: number) => tokenFromLink((await api('/api/guest-portal/tokens',
      { method: 'POST', token: rec, body: { stayId, origin: baseUrl } })).json.link);
    const tokA = await issue(stays[0].stayId);
    const tokB = await issue(stays[1].stayId);

    const forgedStart = await api('/api/public/guest-portal/call',
      { method: 'POST', body: { token: 'B'.repeat(43) } });
    assert.equal(forgedStart.status, 404, 'forged token call');

    const start = await api('/api/public/guest-portal/call', { method: 'POST', body: { token: tokA } });
    assert.equal(start.status, 201, JSON.stringify(start.json));
    const callId = start.json.call.id;
    // مكالمة ثانية متزامنة لنفس الإقامة
    const second = await api('/api/public/guest-portal/call', { method: 'POST', body: { token: tokA } });
    assert.equal(second.status, 409, 'one call per stay');

    // توكن إقامة أخرى: لا حالة ولا إشارة ولا إنهاء
    const crossState = await api(`/api/public/guest-portal/call/${callId}?token=${encodeURIComponent(tokB)}`);
    assert.equal(crossState.status, 404);
    const crossSignal = await api(`/api/public/guest-portal/call/${callId}/signal`,
      { method: 'POST', body: { token: tokB, kind: 'ICE', payload: { candidate: 'x' } } });
    assert.equal(crossSignal.status, 404);
    const crossEnd = await api(`/api/public/guest-portal/call/${callId}/end`,
      { method: 'POST', body: { token: tokB } });
    assert.equal(crossEnd.status, 404);

    // نوع إشارة من الطرف الخطأ
    const guestAnswer = await api(`/api/public/guest-portal/call/${callId}/signal`,
      { method: 'POST', body: { token: tokA, kind: 'ANSWER', payload: { type: 'answer', sdp: 'x' } } });
    assert.equal(guestAnswer.status, 400, `guest ANSWER accepted: ${guestAnswer.status}`);
    const guestOffer = await api(`/api/public/guest-portal/call/${callId}/signal`,
      { method: 'POST', body: { token: tokA, kind: 'OFFER', payload: { type: 'offer', sdp: 'v=0' } } });
    assert.equal(guestOffer.status, 200, 'legit guest OFFER');
    const giantSignal = await api(`/api/public/guest-portal/call/${callId}/signal`,
      { method: 'POST', body: { token: tokA, kind: 'ICE', payload: { candidate: 'x'.repeat(70_000) } } });
    assert.equal(giantSignal.status, 400, 'giant signal');

    // موظف لم يرد بعد لا يحقن ANSWER/ICE في مكالمة ترن
    const earlyStaff = await api(`/api/guest-portal/calls/${callId}/signal`,
      { method: 'POST', token: mgr, body: { kind: 'ANSWER', payload: { type: 'answer', sdp: 'evil' } } });
    assert.equal(earlyStaff.status, 409, `staff signal before answer: ${earlyStaff.status}`);
    const staffOffer = await api(`/api/guest-portal/calls/${callId}/signal`,
      { method: 'POST', token: rec, body: { kind: 'OFFER', payload: { type: 'offer', sdp: 'x' } } });
    assert.ok(staffOffer.status === 400 || staffOffer.status === 409, 'staff OFFER wrong side');

    // المسار الشرعي: رد الاستقبال ثم ANSWER ثم ICE من النزيل ثم إنهاء
    const answer = await api(`/api/guest-portal/calls/${callId}/answer`, { method: 'POST', token: rec, body: {} });
    assert.equal(answer.status, 200, JSON.stringify(answer.json));
    const staffAnswer = await api(`/api/guest-portal/calls/${callId}/signal`,
      { method: 'POST', token: rec, body: { kind: 'ANSWER', payload: { type: 'answer', sdp: 'v=0' } } });
    assert.equal(staffAnswer.status, 200, 'legit staff ANSWER after answering');
    const colleagueSignal = await api(`/api/guest-portal/calls/${callId}/signal`,
      { method: 'POST', token: mgr, body: { kind: 'ICE', payload: { candidate: 'y' } } });
    assert.equal(colleagueSignal.status, 409, 'colleague hijack signal');
    const guestIce = await api(`/api/public/guest-portal/call/${callId}/signal`,
      { method: 'POST', body: { token: tokA, kind: 'ICE', payload: { candidate: 'z' } } });
    assert.equal(guestIce.status, 200);
    const end = await api(`/api/public/guest-portal/call/${callId}/end`, { method: 'POST', body: { token: tokA } });
    assert.equal(end.status, 200);
    const signalAfterEnd = await api(`/api/public/guest-portal/call/${callId}/signal`,
      { method: 'POST', body: { token: tokA, kind: 'ICE', payload: { candidate: 'late' } } });
    assert.equal(signalAfterEnd.status, 409, 'signal after end');
  } finally { await close(); }
});

/* ================= الأوفلاين ================= */

const payBody = (bookingId: number, amount: number, containerId = 1, notes?: string) => JSON.stringify({
  bookingId,
  parts: [{ currency: 'EGP', originalAmount: amount, paymentMethod: 'CASH', containerId, ...(notes ? { notes } : {}) }]
});

test('qa30 offline client: persist-failure rollback, requeue twin, queue/body caps, corrupt row', async () => {
  // فشل الحفظ على الجهاز: العملية لا تبقى في الذاكرة كأنها محفوظة
  let failSave = true;
  const flaky = {
    data: [] as OfflineOp[],
    async load() { return [...this.data]; },
    async save(ops: OfflineOp[]) {
      if (failSave) throw new Error('مساحة تخزين الجهاز ممتلئة — العملية لم تُحفظ');
      this.data = [...ops];
    }
  };
  const q1 = new OfflineQueue(flaky);
  await assert.rejects(
    q1.enqueue({ id: 'qa30-flaky', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(1, 100) }),
    /لم تُحفظ/);
  assert.equal((await q1.list()).length, 0, 'failed persist left a ghost op in memory');
  failSave = false;
  await q1.enqueue({ id: 'qa30-flaky', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(1, 100) });
  assert.equal((await q1.list()).length, 1, 'legit enqueue after storage recovers');
  failSave = true;
  await assert.rejects(q1.remove('qa30-flaky'), /لم تُحفظ/);
  assert.equal((await q1.list()).length, 1, 'failed remove must roll back, not vanish');

  // إعادة إرسال عملية متعارضة توأم لعملية منتظرة بنفس الجسم ومفتاح آخر
  const twinBody = payBody(7, 250);
  const q2 = new OfflineQueue(memoryAdapter([
    { id: 'qa30-a', kind: 'payment', method: 'POST', path: '/api/payments/split', body: twinBody, labelAr: 'أ', createdAt: 1, attempts: 0, status: 'queued' },
    { id: 'qa30-b', kind: 'payment', method: 'POST', path: '/api/payments/split', body: twinBody, labelAr: 'ب', createdAt: 2, attempts: 1, status: 'conflict', errorAr: 'تعارض' }
  ]));
  await assert.rejects(q2.requeue('qa30-b'), /[؀-ۿ]/, 'requeue twin double-pays');
  const sent: string[] = [];
  const s = await q2.sync(async (op) => { sent.push(op.id); return {}; });
  assert.deepEqual(sent, ['qa30-a']);
  assert.equal(s.synced, 1);

  // صف تالف واحد لا يقتل الطابور ولا يختفي
  const q3 = new OfflineQueue(memoryAdapter([
    null as any,
    { id: 'qa30-ok', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(3, 10), labelAr: 'سليم', createdAt: 5, attempts: 0, status: 'queued' }
  ]));
  const sent3: string[] = [];
  await q3.sync(async (op) => { sent3.push(op.id); return {}; });
  assert.deepEqual(sent3, ['qa30-ok']);
  assert.equal((await q3.list()).length, 1, 'corrupt row stays visible for a human');

  // سقف حجم الجسم + سقف عدد العمليات
  const hugeBody = JSON.stringify({
    primaryGuestId: 1, note: 'x'.repeat(200_000),
    stays: [{ roomId: 1, checkInDate: '2027-08-10', checkOutDate: '2027-08-11', adults: 1 }]
  });
  assert.ok(validateOfflineBody('booking', '/api/reservations/bookings', hugeBody),
    'giant offline body accepted');
  const many: OfflineOp[] = Array.from({ length: 2000 }, (_, i) => ({
    id: `qa30-cap-${i}`, kind: 'payment' as const, method: 'POST', path: '/api/payments/split',
    body: payBody(1000 + i, 10), labelAr: 'x', createdAt: i, attempts: 0, status: 'queued' as const
  }));
  const q4 = new OfflineQueue(memoryAdapter(many));
  await assert.rejects(
    q4.enqueue({ id: 'qa30-one-more', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(9999, 10) }),
    /[؀-ۿ]/, 'queue flood beyond cap');

  // تصنيف أخطاء المزامنة: وردية أُغلقت أثناء الانقطاع = إعادة محاولة لا رفض نهائي
  assert.equal(classifySyncError(403, 'SHIFT_REQUIRED'), 'retry');
  assert.equal(classifySyncError(409, 'OVERLAPPING_BOOKING'), 'conflict');
  assert.equal(classifySyncError(400, 'VALIDATION_ERROR'), 'failed');
});

test('qa30 offline server: replay/modified key, cross-user non-queue replay, shift closed mid-queue', async () => {
  const { api, login, close } = await bootFresh();
  try {
    const db = getDb();
    const rec = await login('reception');
    const mgr = await login('manager');
    const laundry = await login('laundry');
    const room = (await db.prepare('SELECT id FROM rooms ORDER BY id LIMIT 1').get()) as any;
    const containerId = Number(((await db.prepare('SELECT id FROM cash_containers ORDER BY id LIMIT 1').get()) as any).id);
    const cnt = async (t: string) => Number(((await db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get()) as any).c);

    const bk = await api('/api/reservations/bookings', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa30-bk-1' },
      body: { primaryGuestId: 1, currency: 'EGP', stays: [{ roomId: room.id, checkInDate: '2027-09-10', checkOutDate: '2027-09-12', adults: 1 }] }
    });
    assert.equal(bk.status, 201, JSON.stringify(bk.json));
    const bookingId = bk.json.bookingId as number;

    // نفس العملية مرتين بنفس المفتاح: دفعة واحدة؛ مفتاح معدّل المبلغ: 409
    const pay = (amount: number, key: string, token = rec) => api('/api/payments/split', {
      method: 'POST', token, headers: { 'Idempotency-Key': key, 'X-Offline-Created-At': String(Date.now()) },
      body: JSON.parse(payBody(bookingId, amount, containerId))
    });
    const p0 = await cnt('payments');
    assert.equal((await pay(300, 'qa30-pay-1')).status, 201);
    assert.equal((await pay(300, 'qa30-pay-1')).status, 201, 'replay answers stored response');
    assert.equal(await cnt('payments'), p0 + 1, 'replay duplicated money');
    const modified = await pay(999, 'qa30-pay-1');
    assert.equal(modified.status, 409, 'same key, modified amount');
    assert.equal(await cnt('payments'), p0 + 1);

    // ترتيب معكوس: دفعة لحجز غير موجود تُرفض ولا تخلق مالًا يتيمًا
    const orphan = await api('/api/payments/split', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa30-orphan' },
      body: JSON.parse(payBody(999999, 100, containerId))
    });
    assert.ok(orphan.status >= 400 && orphan.status < 500, `orphan payment: ${orphan.status}`);
    assert.equal(await cnt('payments'), p0 + 1);

    // إعادة تشغيل عبر مستخدم آخر خارج مسارات الطابور (لاندري):
    // نفس المفتاح+الجسم من مستخدم ثانٍ عملية مستقلة لا ردّ مخزّن صامت
    const svcRow = (await db.prepare('SELECT id FROM laundry_services ORDER BY id LIMIT 1').get()) as any;
    const stayRow = (await db.prepare("SELECT booking_id FROM stays WHERE status = 'CHECKED_IN' ORDER BY id LIMIT 1").get()) as any;
    assert.ok(svcRow && stayRow, 'seed laundry service + checked-in stay');
    const laundryBody = {
      bookingId: stayRow.booking_id, billingMode: 'ROOM_CHARGE',
      items: [{ serviceId: svcRow.id, quantity: 1 }]
    };
    const l1 = await api('/api/laundry/orders', {
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa30-laundry-key' }, body: laundryBody
    });
    assert.equal(l1.status, 201, JSON.stringify(l1.json));
    const l1replay = await api('/api/laundry/orders', {
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa30-laundry-key' }, body: laundryBody
    });
    assert.equal(l1replay.json.orderId, l1.json.orderId, 'same-user replay is legit');
    const l2 = await api('/api/laundry/orders', {
      method: 'POST', token: laundry, headers: { 'Idempotency-Key': 'qa30-laundry-key' }, body: laundryBody
    });
    assert.equal(l2.status, 201, JSON.stringify(l2.json));
    assert.notEqual(l2.json.orderId, l1.json.orderId,
      'cross-user replay silently swallowed a second laundry order');

    // وردية أُغلقت أثناء الانقطاع: العملية تبقى منتظرة ثم تنجح بعد الفتح
    const q = new OfflineQueue(memoryAdapter());
    await q.enqueue({
      id: 'qa30-shift-pay', kind: 'payment', method: 'POST', path: '/api/payments/split',
      body: payBody(bookingId, 40, containerId, 'بعد الوردية'), now: Date.now()
    });
    const sender = async (op: OfflineOp) => {
      const r = await api(op.path, {
        method: op.method, token: rec,
        headers: { 'Idempotency-Key': op.id, 'X-Offline-Created-At': String(op.createdAt) },
        body: JSON.parse(op.body)
      });
      if (r.status >= 400) throw { status: r.status, code: r.json.error, message: r.json.message };
      return r.json;
    };
    await db.prepare("UPDATE fd_shifts SET status = 'CLOSED' WHERE status = 'OPEN'").run();
    const s1 = await q.sync(sender);
    assert.equal(s1.synced, 0);
    assert.equal(s1.stoppedForRetry, true, 'shift-closed must be retry, not dead-letter');
    assert.equal((await q.list())[0].status, 'queued');
    await db.prepare("UPDATE fd_shifts SET status = 'OPEN' WHERE id = (SELECT MAX(id) FROM fd_shifts)").run();
    // تجاوز مهلة التراجع في الاختبار فقط: إعادة ضبط nextRetryAt يدويًا
    const ops = await q.list();
    const q2 = new OfflineQueue(memoryAdapter(ops.map((o) => ({ ...o, nextRetryAt: undefined }))));
    const s2 = await q2.sync(sender);
    assert.equal(s2.synced, 1, `sync after shift reopened: ${JSON.stringify(s2)}`);
  } finally { await close(); }
});

/* ================= النسخ والاستعادة ================= */

test('qa30 backup: transient/secret exclusion, tamper matrix, concurrent restore, legit restore', async () => {
  const { api, login, close } = await bootFresh();
  try {
    const db = getDb();
    const mgr = await login('manager');
    const admin = await login('admin');
    const rec = await login('reception');

    // بذر صفوف عابرة/سرية معلّمة يجب ألا تسافر في الملف
    const snapshot = await exportSnapshot(db, 1);
    for (const t of ['idempotency_keys', 'guest_portal_call_signals', 'push_outbox',
      'whatsapp_queue', 'user_sessions', 'push_config', 'push_subscriptions',
      'device_pairing_codes', 'restore_gate', 'schema_migrations',
      'backups', 'backup_payloads']) {
      assert.ok(!(t in snapshot.tables), `transient/secret table in snapshot: ${t}`);
      assert.ok((BACKUP_EXCLUDED_TABLES as readonly string[]).includes(t), `${t} not in excluded list`);
    }
    const payload = JSON.stringify(snapshot);
    assert.ok(!payload.includes('Kelany@2026'), 'plaintext seed password in backup file');
    for (const [table, col] of [['guest_portal_tokens', 'token_hash'],
      ['channel_listings', 'export_token'], ['attendance_devices', 'token_hash'],
      ['guest_review_invites', 'token_hash']] as const) {
      const t = snapshot.tables[table];
      if (!t) continue;
      const idx = t.columns.indexOf(col);
      assert.ok(idx >= 0 && t.rows.every((r) => r[idx] === ''), `${table}.${col} not blanked`);
    }

    // مصفوفة تلاعب بالملف
    const clone = () => JSON.parse(JSON.stringify(snapshot)) as any;
    const fixMeta = (s: any) => {
      s.tableCount = Object.keys(s.tables).length;
      s.counts = Object.fromEntries(Object.entries<any>(s.tables).map(([k, v]) => [k, v.rows.length]));
      s.rowCount = Object.values<any>(s.tables).reduce((n, v) => n + v.rows.length, 0);
      s.checksum = snapshotChecksum(s.tables);
      return s;
    };
    const attacks: Array<[string, () => string]> = [
      ['truncated', () => payload.slice(0, Math.floor(payload.length / 2))],
      ['not-json', () => '###'],
      ['version-0', () => JSON.stringify({ ...clone(), version: 0 })],
      ['version-2', () => JSON.stringify({ ...clone(), version: 2 })],
      ['amount-edited-no-checksum', () => {
        const s = clone();
        const t = s.tables.rooms;
        t.rows[0][t.columns.indexOf('room_number')] = 'HACKED';
        return JSON.stringify(s);
      }],
      ['forbidden-table-injected', () => {
        const s = clone();
        s.tables.user_sessions = { columns: ['id', 'token'], rows: [[1, 'x']] };
        return JSON.stringify(fixMeta(s));
      }],
      ['counts-lie', () => { const s = clone(); s.counts.rooms = 9999; return JSON.stringify(s); }],
      ['row-width', () => {
        const s = clone(); s.tables.rooms.rows[0] = [1]; return JSON.stringify(fixMeta(s));
      }],
      ['bad-b64-cell', () => {
        const s = clone();
        s.tables.rooms.rows[0][0] = { __b64: '!!!not-base64!!!' };
        return JSON.stringify(fixMeta(s));
      }],
      ['empty-tables', () => JSON.stringify(fixMeta({ ...clone(), tables: {} }))],
      ['bad-table-name', () => {
        const s = clone();
        s.tables['rooms; DROP TABLE users'] = { columns: ['id'], rows: [] };
        return JSON.stringify(fixMeta(s));
      }]
    ];
    for (const [label, make] of attacks) {
      assert.throws(() => parseAndValidateSnapshot(make()),
        (e: any) => /[؀-ۿ]/.test(String(e.message)), label);
    }
    // حقول زائدة خطرة: جدول/عمود مجهول يُتخطى ويُبلّغ، لا يُخترع
    const extra = clone();
    extra.tables.evil_table = { columns: ['id'], rows: [[1]] };
    extra.tables.users.columns.push('is_superuser_backdoor');
    extra.tables.users.rows = extra.tables.users.rows.map((r: any[]) => [...r, 1]);
    const extraSnap = parseAndValidateSnapshot(JSON.stringify(fixMeta(extra)));
    const extraPlan = await buildRestorePlan(db, extraSnap, { expectedPropertyId: 1 });
    assert.ok(extraPlan.skippedTables.includes('evil_table'));
    assert.ok(extraPlan.droppedColumns.includes('users.is_superuser_backdoor'));
    // جدول أساسي ناقص / فندق آخر: رفض قبل لمس الحي
    const missingCore = clone();
    delete missingCore.tables.payments;
    await assert.rejects(
      buildRestorePlan(db, parseAndValidateSnapshot(JSON.stringify(fixMeta(missingCore))), { expectedPropertyId: 1 }),
      /[؀-ۿ]/, 'missing core table');
    await assert.rejects(
      buildRestorePlan(db, snapshot, { expectedPropertyId: 999999 }),
      /[؀-ۿ]/, 'foreign hotel snapshot');

    // استعادة شرعية + متزامنة: نسخة عبر API، تعديل، استعادتان معًا
    const created = await api('/api/admin/backups', { method: 'POST', token: mgr, body: { notes: 'qa30' } });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const backupId = created.json.backup.id;
    const download = await api(`/api/admin/backups/${backupId}/download`, { token: rec });
    assert.equal(download.status, 403, 'reception downloads backup with password hashes');
    const roomRow = (await db.prepare('SELECT id, room_number FROM rooms ORDER BY id LIMIT 1').get()) as any;
    await db.prepare('UPDATE rooms SET room_number = ? WHERE id = ?').run('QA30-TAMPERED', roomRow.id);
    const bookingsBefore = Number(((await db.prepare('SELECT COUNT(*) AS c FROM bookings').get()) as any).c);
    const restore = (token: string) => api(`/api/admin/backups/${backupId}/restore`, {
      method: 'POST', token, body: { confirmText: 'استعادة', acknowledgeOverwrite: true }
    });
    const both = await Promise.all([restore(mgr), restore(admin)]);
    const statuses = both.map((r) => r.status).sort();
    assert.equal(statuses[0], 200, `one restore wins: ${statuses} ${JSON.stringify(both.map((b) => b.json))}`);
    assert.ok([401, 403, 409].includes(statuses[1]), `twin restore refused: ${statuses}`);
    const roomAfter = (await db.prepare('SELECT room_number FROM rooms WHERE id = ?').get(roomRow.id)) as any;
    assert.equal(roomAfter.room_number, roomRow.room_number, 'restore rolled data back');
    const bookingsAfter = Number(((await db.prepare('SELECT COUNT(*) AS c FROM bookings').get()) as any).c);
    assert.equal(bookingsAfter, bookingsBefore, 'concurrent restore corrupted counts');
    // الجلسات ماتت بالاستعادة
    const staleSession = await api('/api/admin/backups', { token: mgr });
    assert.equal(staleSession.status, 401, 'pre-restore session still alive');
    // تأكيد خاطئ لا يستعيد
    const mgr2 = await login('manager');
    const wrongConfirm = await api(`/api/admin/backups/${backupId}/restore`, {
      method: 'POST', token: mgr2, body: { confirmText: 'نعم' }
    });
    assert.equal(wrongConfirm.status, 400);
  } finally { await close(); }
});
