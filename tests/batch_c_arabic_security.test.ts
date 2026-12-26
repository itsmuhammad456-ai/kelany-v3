import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import { errMessage, translateServerMessage, GENERIC_ERROR_AR } from '../src/lib/errors.ts';
import { statusLabel } from '../src/lib/statusAr.ts';
import { cairoToday, cairoDatePlus } from '../src/lib/dates.ts';
import { sniffUpload } from '../server/utils/uploadMagic.ts';
import { LoginRateLimiter } from '../server/utils/loginRateLimit.ts';
import { maskEmployeePii } from '../server/services/hrService.ts';

/**
 * Batch C — Arabic/silent/security: errMessage safety net, Cairo
 * today, Arabic status labels with unknown fallback, employee PII
 * masking for hr.view non-managers, upload magic bytes, security
 * headers, bounded login rate limit. Test data only.
 */

test('errMessage: known English server errors become Arabic, unknown becomes generic Arabic', () => {
  assert.match(errMessage(new Error('Invalid username or password')), /اسم المستخدم أو كلمة المرور/);
  assert.match(errMessage(new Error('Only JPEG, PNG or WebP images are accepted. HEIC (iPhone) photos are not supported')), /HEIC/);
  assert.match(errMessage(new Error('The OCR engine is busy with another scan — please retry in a moment.')), /مشغول/);
  assert.match(errMessage(new Error('Only 2 rooms of this type are free for 2026-12-23 → 2026-12-24 — requested 3')), /المتاح من هذا النوع 2 غرفة/);
  assert.match(errMessage(new Error('containerId is required — pick the container, never the cashbox')), /اختر الحاوية/);
  assert.match(errMessage(new Error('Menu item 9 not found')), /صنف القائمة غير موجود/);
  assert.match(errMessage(new Error('Discount cannot exceed the subtotal')), /الخصم أكبر/);
  assert.match(errMessage(new Error('Void reason is required')), /سبب الإلغاء/);
  assert.match(errMessage(new Error('Guest name is required')), /اسم النزيل مطلوب/);
  assert.equal(errMessage(new Error('fetch failed')), 'تعذّر الاتصال بالخادم — تأكد من الإنترنت وحاول تاني.');
  assert.equal(errMessage(new Error('some raw english boom')), GENERIC_ERROR_AR);
  assert.equal(errMessage(new Error('<html>500</html>')), GENERIC_ERROR_AR);
  // Arabic server messages pass through untouched.
  assert.equal(errMessage(new Error('الغرفة غير موجودة')), 'الغرفة غير موجودة');
  assert.equal(translateServerMessage('totally unknown'), null);
});

test('statusLabel: Arabic map + unknown fallback, never raw code in Arabic', () => {
  assert.equal(statusLabel('RECEIVED', true), 'تم الاستلام');
  assert.equal(statusLabel('RECEIPT', true), 'استلام');
  assert.equal(statusLabel('HELD', true), 'محفوظ عندنا');
  assert.equal(statusLabel('SETTLED', true), 'مسوّاة');
  assert.equal(statusLabel('POSTED', true), 'مرحّل');
  assert.equal(statusLabel('SOME_NEW_STATUS', true), 'حالة غير معروفة');
  assert.equal(statusLabel('', true), 'حالة غير معروفة');
  assert.equal(statusLabel('RECEIVED', false), 'RECEIVED');
});

test('cairoToday: after Cairo midnight it is already tomorrow (not UTC yesterday)', () => {
  // 23:30 UTC = 01:30 next day in Cairo (UTC+2 winter).
  assert.equal(cairoToday(new Date('2026-12-22T23:30:00Z')), '2026-12-23');
  assert.equal(cairoToday(new Date('2026-12-22T10:00:00Z')), '2026-12-22');
  assert.equal(cairoDatePlus(1, new Date('2026-12-22T23:30:00Z')), '2026-12-24');
});

test('sniffUpload: magic bytes decide — SVG/HTML disguised as image/PDF rejected', () => {
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(16)]);
  const pdf = Buffer.from('%PDF-1.7\n' + 'x'.repeat(64));
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const html = Buffer.from('<!DOCTYPE html><html><script>alert(1)</script></html>');
  assert.equal(sniffUpload(jpeg)?.ext, '.jpg');
  assert.equal(sniffUpload(png)?.contentType, 'image/png');
  assert.equal(sniffUpload(webp)?.kind, 'webp');
  assert.equal(sniffUpload(pdf), null, 'PDF not allowed for payment proofs');
  assert.equal(sniffUpload(pdf, { allowPdf: true })?.ext, '.pdf');
  assert.equal(sniffUpload(svg), null);
  assert.equal(sniffUpload(svg, { allowPdf: true }), null);
  assert.equal(sniffUpload(html, { allowPdf: true }), null);
  assert.equal(sniffUpload(Buffer.from('GIF89a' + 'x'.repeat(32))), null);
});

test('login rate limiter: bounded pause, then reset — never permanent', () => {
  const rl = new LoginRateLimiter();
  const t0 = 1_000_000;
  for (let i = 0; i < 9; i++) rl.recordFailure('1.2.3.4', 'manager', t0 + i);
  assert.equal(rl.retryAfterSeconds('1.2.3.4', 'manager', t0 + 100), 0);
  rl.recordFailure('1.2.3.4', 'manager', t0 + 200);
  const wait = rl.retryAfterSeconds('1.2.3.4', 'manager', t0 + 300);
  assert.ok(wait > 0 && wait <= 60, `bounded wait, got ${wait}`);
  // Different IP (the manager elsewhere) is not locked out.
  assert.equal(rl.retryAfterSeconds('5.6.7.8', 'manager', t0 + 300), 0);
  // After the pause the counter reset: attempts allowed again.
  assert.equal(rl.retryAfterSeconds('1.2.3.4', 'manager', t0 + 200 + 61_000), 0);
  // Success clears.
  rl.recordFailure('1.2.3.4', 'manager', t0 + 100_000);
  rl.recordSuccess('1.2.3.4', 'manager');
  assert.equal(rl.retryAfterSeconds('1.2.3.4', 'manager', t0 + 100_100), 0);
});

test('maskEmployeePii: non-manager sees last 4 only, manager sees full', () => {
  const row = { id: 1, phone: '01001234567', national_id: '29901011234567' };
  const hrViewer = { roleCode: 'HR_STAFF', permissions: ['hr.view'] } as never;
  const manager = { roleCode: 'HOTEL_MANAGER', permissions: ['hr.view'] } as never;
  const masked = maskEmployeePii({ ...row }, hrViewer);
  assert.equal(masked.phone, '••••4567');
  assert.equal(masked.national_id, '••••4567');
  assert.ok(!JSON.stringify(masked).includes('0100123'));
  assert.deepEqual(maskEmployeePii({ ...row }, manager), row);
});

let bootN = 0;
async function bootFresh() {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-batch-c-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) { try { fs.unlinkSync(dbPath + suffix); } catch { /* race */ } }
    }
  };
  return { baseUrl: `http://127.0.0.1:${addr.port}`, close };
}

async function login(baseUrl: string, username: string, password = 'Kelany@2026') {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  return { status: res.status, headers: res.headers, json: await res.json() as Record<string, any> };
}

test('integration: security headers, Arabic login error, rate limit, PII masking, upload magic', async () => {
  const { baseUrl, close } = await bootFresh();
  const uploaded: string[] = [];
  try {
    // Security headers + no X-Powered-By.
    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(health.headers.get('x-frame-options'), 'DENY');
    assert.equal(health.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(health.headers.get('x-powered-by'), null);

    // Arabic login failure.
    const bad = await login(baseUrl, 'manager', 'wrong-password');
    assert.equal(bad.status, 401);
    assert.match(String(bad.json.message), /اسم المستخدم أو كلمة المرور غير صحيحة/);

    // Bounded rate limit on a throwaway username: 10 fails -> 429 Arabic.
    for (let i = 0; i < 10; i++) await login(baseUrl, 'batchc-probe', 'nope');
    const limited = await login(baseUrl, 'batchc-probe', 'nope');
    assert.equal(limited.status, 429);
    assert.equal(limited.json.error, 'LOGIN_RATE_LIMITED');
    assert.match(String(limited.json.message), /محاولات دخول كتيرة/);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    // The manager is not locked out by someone else's failures.
    const mgr = await login(baseUrl, 'manager');
    assert.equal(mgr.status, 200);
    const mgrToken = String(mgr.json.token);

    // Employee PII: hr.view non-manager masked, manager full.
    getDb().prepare(
      `INSERT INTO employees (property_id, employee_code, full_name, department, job_title, phone, hire_date, base_salary, shift_name, national_id)
       VALUES (1, 'BATCHC-1', 'موظف اختبار', 'الاستقبال', 'موظف', '01009998877', '2026-01-01', 3000, 'MORNING', '29901019998877')`
    ).run();
    const hr = await login(baseUrl, 'hr');
    assert.equal(hr.status, 200, JSON.stringify(hr.json));
    const listAs = async (token: string) => {
      const r = await fetch(`${baseUrl}/api/hr/employees?search=BATCHC-1`, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(r.status, 200);
      const j = await r.json() as { employees: Array<Record<string, unknown>> };
      return j.employees.find((e) => e.employee_code === 'BATCHC-1');
    };
    const asHr = await listAs(String(hr.json.token));
    assert.ok(asHr, 'employee visible to hr.view');
    assert.equal(asHr!.phone, '••••8877');
    assert.equal(asHr!.national_id, '••••8877');
    const asMgr = await listAs(mgrToken);
    assert.equal(asMgr!.phone, '01009998877');
    assert.equal(asMgr!.national_id, '29901019998877');
    // Detail path masked too.
    const detail = await fetch(`${baseUrl}/api/hr/employees/${asHr!.id}`, { headers: { Authorization: `Bearer ${hr.json.token}` } });
    const detailJson = await detail.json() as { employee: Record<string, unknown> };
    assert.equal(detailJson.employee.phone, '••••8877');
    assert.equal(detailJson.employee.national_id, '••••8877');

    // Upload magic bytes: SVG disguised as PNG proof rejected (Arabic).
    const upload = async (urlPath: string, bytes: Buffer, name: string, type: string) => {
      const fd = new FormData();
      fd.append('file', new Blob([new Uint8Array(bytes)], { type }), name);
      const r = await fetch(`${baseUrl}${urlPath}`, { method: 'POST', headers: { Authorization: `Bearer ${mgrToken}` }, body: fd });
      return { status: r.status, json: await r.json() as Record<string, any> };
    };
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const disguised = await upload('/api/payments/proofs', svg, 'proof.png', 'image/png');
    assert.equal(disguised.status, 400);
    assert.match(String(disguised.json.message), /صورة حقيقية/);
    const htmlAsPdf = await upload('/api/expenses/receipts', Buffer.from('<!DOCTYPE html><html>x</html>'), 'receipt.pdf', 'application/pdf');
    assert.equal(htmlAsPdf.status, 400);
    // Real PNG bytes (even named .svg) stored as .png; a fake JPEG
    // header alone is refused since QA 2026-12-26 (must decode).
    const fakeJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
    assert.equal((await upload('/api/payments/proofs', fakeJpeg, 'proof.jpg', 'image/jpeg')).status, 400);
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    const okProof = await upload('/api/payments/proofs', png, 'proof.svg', 'image/svg+xml');
    assert.equal(okProof.status, 201, JSON.stringify(okProof.json));
    assert.match(String(okProof.json.path), /\.png$/);
    uploaded.push(String(okProof.json.path));
    const pdf = Buffer.from('%PDF-1.7\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
    const okReceipt = await upload('/api/expenses/receipts', pdf, 'receipt.html', 'text/html');
    assert.equal(okReceipt.status, 201, JSON.stringify(okReceipt.json));
    assert.match(String(okReceipt.json.path), /\.pdf$/);
    uploaded.push(String(okReceipt.json.path));
  } finally {
    for (const key of uploaded) {
      const local = path.resolve('./data/uploads', key);
      if (fs.existsSync(local)) { try { fs.unlinkSync(local); } catch { /* race */ } }
    }
    await close();
  }
});
