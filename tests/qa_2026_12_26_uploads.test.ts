import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { putObject } from '../server/db/storage.ts';
import {
  isSafePdf,
  sanitizeImageUpload,
  safeUploadDisplayName,
  uploadKeyBelongsToOtherProperty
} from '../server/utils/uploadMagic.ts';
import {
  parseStrictDecimal,
  parseStrictInteger,
  parseStrictMoney,
  parseStrictRate
} from '../server/utils/crypto.ts';

/**
 * QA 2026-12-26 — malicious files + closing 2026-12-25 leftovers
 * (adversarial, local only, invented/marked data).
 * 1) Uploads: fake types, SVG/script, polyglots, dimension bombs,
 *    EXIF, hostile filenames, zero bytes, oversize, no-permission,
 *    cross-property download/attach, stored-XSS serving headers,
 *    OCR non-image/corrupt/bomb -> Arabic, no crash/hang.
 * 2) Strict money: deceptive types must never become money on the
 *    surfaces closed today (buffet credit, laundry, tours, guest
 *    credit, journal, room types, settings, employee salary).
 * 3) LIKE wildcards in employees / inventory / purchase orders /
 *    expenses / reservation groups stay literal.
 */
process.env.KELANY_DISABLE_PUSH_DRAIN = '1';

const ARABIC = /[؀-ۿ]/;
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const SAFE_PDF = Buffer.from('%PDF-1.7\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
const SVG_SCRIPT = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const HTML_SCRIPT = Buffer.from('<!DOCTYPE html><script>alert(1)</script>');

let base = '';
let server: http.Server;
let dbPath = '';
let manager = '';
let reception = '';
let laundry = '';

async function api(p: string, o: { method?: string; token?: string; body?: unknown } = {}) {
  const res = await fetch(base + p, {
    method: o.method || 'GET',
    headers: {
      ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}),
      ...(o.body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined
  });
  const text = await res.text();
  let json: any = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  return { status: res.status, json, text, headers: res.headers };
}
async function login(u: string) {
  const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
  assert.equal(r.status, 200, `${u}: ${r.text}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (u === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((r.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(r.json.token);
}
async function upload(urlPath: string, bytes: Buffer, name: string, type: string, token = manager) {
  const fd = new FormData();
  fd.append('file', new Blob([new Uint8Array(bytes)], { type }), name);
  const res = await fetch(base + urlPath, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: fd
  });
  const text = await res.text();
  let json: any = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  return { status: res.status, json, text };
}
const q = async (sql: string, ...a: any[]) => await getDb().prepare(sql).get(...a) as any;
const run = async (sql: string, ...a: any[]) => await getDb().prepare(sql).run(...a) as any;

before(async () => {
  dbPath = path.resolve('./data', `kelany-qa26-${Date.now()}.db`);
  server = http.createServer(createApp({ dbPath, seed: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  manager = await login('manager');
  reception = await login('reception');
  laundry = await login('laundry');
});
after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await closeDatabase();
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
});

// ---------- unit: strict money contract ----------
test('strict money: deceptive types never become money', () => {
  for (const evil of ['0x10', true, [50], '1e9', '', ' ', '5 0', '٥٠٬٠٠٠', '50,000', null, {}, NaN, Infinity, '0b101', '-50']) {
    assert.equal(parseStrictMoney(evil), null, JSON.stringify(evil));
  }
  assert.equal(parseStrictMoney(10.001), null, 'sub-piastre refused, never rounded');
  assert.equal(parseStrictMoney(0), null);
  assert.equal(parseStrictMoney(0, { allowZero: true }), 0);
  assert.equal(parseStrictMoney(50), 50);
  assert.equal(parseStrictMoney('50.25'), 50.25);
  // Existing contract (2026-12-25): outer whitespace trimmed and
  // Arabic-Indic digits / Arabic decimal separator normalised.
  assert.equal(parseStrictMoney(' 50 '), 50);
  assert.equal(parseStrictMoney('+50'), 50, 'leading + is plain decimal in existing contract');
  assert.equal(parseStrictMoney('٥٠٫٢٥'), 50.25);
  assert.equal(parseStrictRate('0x2'), null);
  assert.equal(parseStrictRate([2]), null);
  assert.equal(parseStrictRate('1.5'), 1.5);
  assert.equal(parseStrictInteger(true), null);
  assert.equal(parseStrictInteger([2]), null);
  assert.equal(parseStrictInteger('0x2'), null);
  assert.equal(parseStrictInteger('1e2'), null);
  assert.equal(parseStrictInteger(2.5), null);
  assert.equal(parseStrictInteger('3'), 3);
  assert.equal(parseStrictDecimal('0x10'), null);
  assert.equal(parseStrictDecimal(true), null);
  assert.equal(parseStrictDecimal('-2.5', { allowNegative: true }), -2.5);
  assert.equal(parseStrictDecimal('-2.5'), null);
});

test('upload helpers: PDF safety, display names, property-scoped keys', async () => {
  assert.equal(isSafePdf(SAFE_PDF), true);
  assert.equal(isSafePdf(Buffer.from('%PDF-1.7\n<</OpenAction 2 0 R>>\n%%EOF\n')), false);
  assert.equal(isSafePdf(Buffer.from('%PDF-1.7\n<</JavaScript (app.alert(1))>>\n%%EOF\n')), false);
  assert.equal(isSafePdf(Buffer.concat([SAFE_PDF, HTML_SCRIPT])), false, 'HTML after %%EOF');
  assert.equal(isSafePdf(Buffer.from('%PDF-1.7\nxxxx')), false, 'no EOF');
  const bidi = safeUploadDisplayName('‮evil‭.jpg');
  assert.ok(!/[‪-‮⁦-⁩]/.test(bidi), bidi);
  assert.ok(safeUploadDisplayName('x'.repeat(500)).length <= 80);
  assert.equal(uploadKeyBelongsToOtherProperty('expense-receipts/exp-p2-123-abc.jpg', 1), true);
  assert.equal(uploadKeyBelongsToOtherProperty('expense-receipts/exp-p1-123-abc.jpg', 1), false);
  assert.equal(uploadKeyBelongsToOtherProperty('expense-receipts/exp-123-abc.jpg', 1), false, 'legacy unscoped');
  // Sanitizer: polyglot tail and EXIF never survive re-encode.
  const jpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 9, g: 9, b: 9 } } })
    .withExif({ IFD0: { Copyright: 'QA26-EXIF-SECRET' } }).jpeg().toBuffer();
  const clean = await sanitizeImageUpload(Buffer.concat([jpeg, HTML_SCRIPT]), 'jpeg');
  assert.ok(clean !== null);
  assert.ok(!clean!.includes('<script>'));
  assert.ok(!clean!.includes('QA26-EXIF-SECRET'));
  assert.equal(await sanitizeImageUpload(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), 'jpeg'), null, 'fake header');
});

// ---------- uploads: receipts + proofs ----------
test('receipts/proofs: fake types, zero bytes, bombs refused in Arabic', async () => {
  const realJpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 200, g: 10, b: 10 } } }).jpeg().toBuffer();
  const bombPng = Buffer.from(PNG_1PX);
  // Inflate IHDR of a real PNG to a 100000x100000 decompression bomb.
  const bigPng = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 1, g: 2, b: 3 } } }).png().toBuffer();
  const bomb = Buffer.from(bigPng);
  bomb.writeUInt32BE(100000, 16);
  bomb.writeUInt32BE(100000, 20);
  void bombPng;
  for (const [urlPath, label] of [['/api/expenses/receipts', 'receipt'], ['/api/payments/proofs', 'proof']] as const) {
    for (const [bytes, name, type, why] of [
      [SVG_SCRIPT, 'x.jpg', 'image/jpeg', 'SVG script as jpg'],
      [HTML_SCRIPT, 'x.png', 'image/png', 'HTML as png'],
      [Buffer.alloc(0), 'x.jpg', 'image/jpeg', 'zero bytes'],
      [Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'x.jpg', 'image/jpeg', 'fake jpeg header'],
      [bomb, 'bomb.png', 'image/png', 'dimension bomb'],
      [realJpeg.subarray(0, 40), 'trunc.jpg', 'image/jpeg', 'truncated jpeg']
    ] as const) {
      const r = await upload(urlPath, Buffer.from(bytes), name, type);
      assert.equal(r.status, 400, `${label} ${why}: ${r.text}`);
      assert.match(String(r.json.message || ''), ARABIC, `${label} ${why} Arabic`);
    }
  }
  // Oversize: 413 with the right Arabic noun per surface.
  const big = Buffer.concat([realJpeg, Buffer.alloc(11 * 1024 * 1024)]);
  const bigReceipt = await upload('/api/expenses/receipts', big, 'big.jpg', 'image/jpeg');
  assert.equal(bigReceipt.status, 413, bigReceipt.text);
  assert.match(String(bigReceipt.json.message), /الإيصال/);
  const bigProof = await upload('/api/payments/proofs', big, 'big.jpg', 'image/jpeg');
  assert.equal(bigProof.status, 413, bigProof.text);
  assert.match(String(bigProof.json.message), /إثبات/);
  // No auth / no permission.
  assert.equal((await upload('/api/expenses/receipts', PNG_1PX, 'x.png', 'image/png', '')).status, 401);
  assert.equal((await upload('/api/payments/proofs', PNG_1PX, 'x.png', 'image/png', laundry)).status, 403);
});

test('receipts: polyglot/EXIF stripped, hostile names get server keys, PDF rules', async () => {
  const jpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 3, g: 3, b: 3 } } })
    .withExif({ IFD0: { Copyright: 'QA26-EXIF-SECRET' } }).jpeg().toBuffer();
  const poly = Buffer.concat([jpeg, HTML_SCRIPT]);
  for (const evilName of ['../../evil.jpg', '/etc/passwd.jpg', '‮صورة.jpg', 'CON.jpg', `${'a'.repeat(300)}.jpg`]) {
    const r = await upload('/api/expenses/receipts', poly, evilName, 'image/jpeg');
    assert.equal(r.status, 201, `${evilName}: ${r.text}`);
    assert.match(String(r.json.path), /^expense-receipts\/exp-p1-\d+-[0-9a-f]+\.jpg$/, String(r.json.path));
    const name = String(r.json.path).split('/').pop()!;
    const served = await fetch(`${base}/api/files/expense-receipts/${name}`, {
      headers: { Authorization: `Bearer ${manager}` }
    });
    assert.equal(served.status, 200);
    const bytes = Buffer.from(await served.arrayBuffer());
    assert.ok(!bytes.includes('<script>'), 'polyglot tail stripped');
    assert.ok(!bytes.includes('QA26-EXIF-SECRET'), 'EXIF stripped');
    assert.match(served.headers.get('content-type') || '', /image\/jpeg/);
    assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
    assert.match(served.headers.get('content-security-policy') || '', /sandbox/);
    assert.match(served.headers.get('cache-control') || '', /no-store/);
  }
  // PDF: safe accepted + served as attachment; active/appended refused.
  const okPdf = await upload('/api/expenses/receipts', SAFE_PDF, 'receipt.pdf', 'application/pdf');
  assert.equal(okPdf.status, 201, okPdf.text);
  const pdfName = String(okPdf.json.path).split('/').pop()!;
  const servedPdf = await fetch(`${base}/api/files/expense-receipts/${pdfName}`, {
    headers: { Authorization: `Bearer ${manager}` }
  });
  assert.equal(servedPdf.status, 200);
  assert.match(servedPdf.headers.get('content-type') || '', /application\/pdf/);
  assert.match(servedPdf.headers.get('content-disposition') || '', /attachment/);
  assert.equal(servedPdf.headers.get('x-content-type-options'), 'nosniff');
  for (const evil of [
    Buffer.from('%PDF-1.7\n<</OpenAction 2 0 R /JavaScript (x)>>\n%%EOF\n'),
    Buffer.concat([SAFE_PDF, HTML_SCRIPT]),
    HTML_SCRIPT
  ]) {
    const r = await upload('/api/expenses/receipts', evil, 'receipt.pdf', 'application/pdf');
    assert.equal(r.status, 400, r.text);
    assert.match(String(r.json.message || ''), ARABIC);
  }
  // Proofs do not accept PDF at all.
  assert.equal((await upload('/api/payments/proofs', SAFE_PDF, 'proof.pdf', 'application/pdf')).status, 400);
});

test('cross-property: download 404, attach refused, legacy planted HTML 404', async () => {
  const up = await upload('/api/expenses/receipts', PNG_1PX, 'mine.png', 'image/png');
  assert.equal(up.status, 201, up.text);
  const myPath = String(up.json.path);
  const myName = myPath.split('/').pop()!;
  // Second property + a manager there (same seed password hash).
  const p2 = await run(`INSERT INTO properties (code, name_ar, name_en) VALUES ('QA26-2', 'فندق اختبار ثانٍ', 'QA26 Two')`);
  const pid2 = Number(p2.lastInsertRowid);
  const mgr = await q("SELECT * FROM users WHERE username='manager'");
  await run(
    `INSERT INTO users (property_id, username, password_hash, full_name, role_id, is_active)
     VALUES (?, 'qa26mgr2', ?, 'مدير فندق ثانٍ', ?, true)`,
    pid2, mgr.password_hash, mgr.role_id
  );
  const mgr2 = await login('qa26mgr2');
  const cross = await api(`/api/files/expense-receipts/${myName}`, { token: mgr2 });
  assert.equal(cross.status, 404, 'other property must not fetch by key');
  // Attaching property 1's receipt to a property 2 expense is refused
  // before any category/container work in property 2.
  const cat = await q("SELECT id FROM expense_categories WHERE property_id=1 AND section='OPERATIONS' LIMIT 1");
  const attach = await api('/api/expenses', {
    method: 'POST', token: mgr2,
    body: {
      section: 'OPERATIONS', categoryId: cat.id, amount: 10, containerId: 1,
      payee: 'اختبار', date: new Date().toISOString().slice(0, 10), receiptPath: myPath
    }
  });
  assert.equal(attach.status, 400, attach.text);
  assert.match(String(attach.json.message || ''), ARABIC);
  // Legacy unscoped key with planted HTML bytes, referenced by a
  // same-property expense: bytes decide -> 404, never served as HTML.
  await putObject('expense-receipts', 'legacy-qa26.jpg', HTML_SCRIPT, 'image/jpeg');
  const containers = await api('/api/cash/containers', { token: manager });
  const cash = (containers.json.containers as any[]).find((c) => c.currency === 'EGP' && c.kind === 'CASH');
  const exp = await api('/api/expenses', {
    method: 'POST', token: manager,
    body: {
      section: 'OPERATIONS', categoryId: cat.id, amount: 10, containerId: cash.id,
      payee: 'مورد اختبار QA26', date: new Date().toISOString().slice(0, 10),
      receiptPath: 'expense-receipts/legacy-qa26.jpg'
    }
  });
  assert.equal(exp.status, 201, exp.text);
  const planted = await api('/api/files/expense-receipts/legacy-qa26.jpg', { token: manager });
  assert.equal(planted.status, 404, 'planted HTML under .jpg must not be served');
});

// ---------- OCR ----------
test('OCR check-frame/scan: non-image, corrupt, bomb -> Arabic, server alive', async () => {
  const bigPng = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 1, g: 1, b: 1 } } }).png().toBuffer();
  const bomb = Buffer.from(bigPng);
  bomb.writeUInt32BE(100000, 16);
  bomb.writeUInt32BE(100000, 20);
  for (const urlPath of ['/api/ocr/check-frame', '/api/ocr/scan']) {
    for (const [bytes, name, why] of [
      [SVG_SCRIPT, 'card.png', 'SVG as png'],
      [HTML_SCRIPT, 'card.jpg', 'HTML as jpg'],
      [Buffer.alloc(0), 'card.jpg', 'zero bytes'],
      [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]), 'card.png', 'corrupt png'],
      [bomb, 'card.png', 'dimension bomb']
    ] as const) {
      const fd = new FormData();
      fd.append('image', new Blob([new Uint8Array(bytes)], { type: 'image/png' }), name);
      const started = Date.now();
      const res = await fetch(base + urlPath, {
        method: 'POST', headers: { Authorization: `Bearer ${reception}` }, body: fd
      });
      const text = await res.text();
      assert.ok(Date.now() - started < 20000, `${urlPath} ${why} hung`);
      if (urlPath.endsWith('check-frame') && res.status === 200) {
        // Advisory probe: NO_CARD verdict is fine only with an Arabic
        // reason attached (never silent, never a hang/crash).
        assert.match(text, ARABIC, `${urlPath} ${why} Arabic reason`);
      } else {
        assert.ok(res.status >= 400 && res.status < 500, `${urlPath} ${why}: ${res.status} ${text.slice(0, 200)}`);
        assert.match(text, ARABIC, `${urlPath} ${why} Arabic message`);
      }
    }
  }
  const health = await api('/api/auth/me', { token: manager });
  assert.equal(health.status, 200, 'server alive after OCR abuse');
  // Planted OCR document with HTML bytes: image GET 404; real JPEG
  // bytes: served with nosniff/CSP/no-store.
  await putObject('ocr-documents', 'qa26-planted.jpg', HTML_SCRIPT, 'image/jpeg');
  const adminRow = await q("SELECT id FROM users WHERE username='admin'");
  const ins = await run(
    `INSERT INTO ocr_documents (property_id, document_type, image_path, raw_text, extracted_json,
       confidence_json, overall_confidence, status, requires_human_review, scanned_by)
     VALUES (1, 'EGY_ID_FRONT', 'ocr-documents/qa26-planted.jpg', '', '{}', '{}', 0.9, 'PENDING_REVIEW', true, ?)`,
    adminRow.id
  );
  const planted = await api(`/api/ocr/image/${Number(ins.lastInsertRowid)}`, { token: manager });
  assert.equal(planted.status, 404);
});

// ---------- room photos + maintenance ----------
test('room photos + maintenance photo: script/bomb refused, polyglot neutralised', async () => {
  const room = await q('SELECT id FROM rooms WHERE property_id=1 ORDER BY id LIMIT 1');
  const realJpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 7, g: 7, b: 7 } } }).jpeg().toBuffer();
  const bigPng = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 1, g: 1, b: 1 } } }).png().toBuffer();
  const bomb = Buffer.from(bigPng);
  bomb.writeUInt32BE(100000, 16);
  bomb.writeUInt32BE(100000, 20);
  const upPhotos = async (bytes: Buffer, name: string, type: string, token = manager) => {
    const fd = new FormData();
    fd.append('photos', new Blob([new Uint8Array(bytes)], { type }), name);
    const res = await fetch(`${base}/api/rooms/${room.id}/photos`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: fd
    });
    return { status: res.status, text: await res.text() };
  };
  for (const [bytes, name, type] of [
    [SVG_SCRIPT, 'x.jpg', 'image/jpeg'],
    [Buffer.alloc(0), 'x.jpg', 'image/jpeg'],
    [bomb, 'bomb.png', 'image/png']
  ] as const) {
    const r = await upPhotos(Buffer.from(bytes), name, type);
    assert.equal(r.status, 400, `${name}: ${r.text}`);
    assert.match(r.text, ARABIC);
  }
  const poly = await upPhotos(Buffer.concat([realJpeg, HTML_SCRIPT]), '‮evil.jpg', 'image/jpeg');
  assert.equal(poly.status, 201, poly.text);
  const list = await api(`/api/rooms/${room.id}/photos`, { token: manager });
  assert.equal(list.status, 200, list.text);
  const img = await fetch(`${base}/api/rooms/${room.id}/image/0`, {
    headers: { Authorization: `Bearer ${manager}` }
  });
  assert.equal(img.status, 200);
  assert.ok(!Buffer.from(await img.arrayBuffer()).includes('<script>'));
  assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
  assert.match(img.headers.get('cache-control') || '', /no-store/);
  await api(`/api/rooms/${room.id}/photos/0`, { method: 'DELETE', token: manager });

  // Maintenance fault photo as data URL.
  const mkTicket = (photoDataUrl: string) => api('/api/maintenance/tickets', {
    method: 'POST', token: manager,
    body: { roomId: room.id, category: 'AC', priority: 'LOW', title: 'بلاغ اختبار QA26', photoDataUrl }
  });
  const svgUrl = `data:image/png;base64,${SVG_SCRIPT.toString('base64')}`;
  const badSvg = await mkTicket(svgUrl);
  assert.equal(badSvg.status, 400, badSvg.text);
  assert.match(String(badSvg.json.message || ''), ARABIC);
  const hugeUrl = `data:image/jpeg;base64,${'A'.repeat(5 * 1024 * 1024)}`;
  const huge = await mkTicket(hugeUrl);
  assert.ok(huge.status === 400 || huge.status === 413, `oversize data URL: ${huge.status}`);
  assert.match(String(huge.json.message || ''), ARABIC);
  const polyUrl = `data:image/jpeg;base64,${Buffer.concat([realJpeg, HTML_SCRIPT]).toString('base64')}`;
  const okTicket = await mkTicket(polyUrl);
  assert.equal(okTicket.status, 201, okTicket.text);
  const photo = await fetch(`${base}/api/maintenance/tickets/${okTicket.json.id}/photo`, {
    headers: { Authorization: `Bearer ${manager}` }
  });
  assert.equal(photo.status, 200);
  assert.ok(!Buffer.from(await photo.arrayBuffer()).includes('<script>'));
  assert.equal(photo.headers.get('x-content-type-options'), 'nosniff');
});

// ---------- strict money endpoints ----------
test('strict money endpoints: buffet credit, laundry, tours, guest credit, journal, room type, settings, salary', async () => {
  const deceptive: unknown[] = ['0x10', true, [50], '1e9', ' ', '5 0'];
  const paymentsBefore = Number((await q('SELECT COUNT(*) AS c FROM payments')).c);
  const journalBefore = Number((await q('SELECT COUNT(*) AS c FROM journal_entries')).c);

  // Buffet credit customer limit + pay.
  for (const evil of deceptive) {
    const r = await api('/api/fb/credit-customers', {
      method: 'POST', token: manager,
      body: { name: 'عميل اختبار QA26', phone: '', creditLimit: evil }
    });
    assert.equal(r.status, 400, `creditLimit ${JSON.stringify(evil)}: ${r.text}`);
    assert.match(String(r.json.message || ''), ARABIC);
  }
  const cc = await api('/api/fb/credit-customers', {
    method: 'POST', token: manager,
    body: { name: 'عميل اختبار QA26', phone: '', creditLimit: 500 }
  });
  assert.equal(cc.status, 201, cc.text);
  const containers = await api('/api/cash/containers', { token: manager });
  const cash = (containers.json.containers as any[]).find((c) => c.currency === 'EGP' && c.kind === 'CASH');
  for (const evil of deceptive) {
    const r = await api(`/api/fb/credit-customers/${cc.json.id}/pay`, {
      method: 'POST', token: manager,
      body: { amount: evil, containerId: cash.id, paymentMethod: 'CASH' }
    });
    assert.equal(r.status, 400, `credit pay ${JSON.stringify(evil)}: ${r.text}`);
  }

  // Laundry service price + order quantity.
  for (const evil of deceptive) {
    const r = await api('/api/laundry/services', {
      method: 'POST', token: manager,
      body: { nameAr: 'خدمة اختبار QA26', price: evil }
    });
    assert.equal(r.status, 400, `laundry price ${JSON.stringify(evil)}: ${r.text}`);
  }
  const svc = await q('SELECT id FROM laundry_services WHERE property_id=1 ORDER BY id LIMIT 1');
  const badQty = await api('/api/laundry/orders', {
    method: 'POST', token: manager,
    body: { customerName: 'اختبار QA26', items: [{ serviceId: svc.id, quantity: true }] }
  });
  assert.equal(badQty.status, 400, badQty.text);

  // Tours: participants + supplier settlement amount.
  const tours = await api('/api/tours', { token: manager });
  const tour = (tours.json.tours as any[])[0];
  assert.ok(tour, 'seed tour');
  for (const evil of [true, [2], '0x2', '1e2', 2.5]) {
    const r = await api('/api/tours/bookings', {
      method: 'POST', token: reception,
      body: {
        tourId: tour.id, tourDate: new Date().toISOString().slice(0, 10),
        customerName: 'اختبار QA26', adults: evil, children: 0,
        billingMode: 'DIRECT_PAYMENT', containerId: cash.id
      }
    });
    assert.equal(r.status, 400, `adults ${JSON.stringify(evil)}: ${r.text}`);
  }
  for (const evil of deceptive) {
    const r = await api('/api/tours/settlements', {
      method: 'POST', token: manager,
      body: { supplierId: tour.supplier_id, amount: evil, containerId: cash.id }
    });
    assert.equal(r.status, 400, `settlement ${JSON.stringify(evil)}: ${r.text}`);
  }

  // Guest-credit top-up.
  const guest = await run(
    `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, phone)
     VALUES (1, 'QA26-G1', 'QA26 Guest', 'نزيل اختبار', '01000000026')`
  );
  for (const evil of deceptive) {
    const r = await api(`/api/guests/${Number(guest.lastInsertRowid)}/credit/top-up`, {
      method: 'POST', token: manager,
      body: { amount: evil, containerId: cash.id, paymentMethod: 'CASH' }
    });
    assert.equal(r.status, 400, `topup ${JSON.stringify(evil)}: ${r.text}`);
  }

  // Manual journal debit.
  const acct = await q('SELECT id FROM chart_of_accounts WHERE property_id=1 ORDER BY id LIMIT 2');
  const acct2 = await q('SELECT id FROM chart_of_accounts WHERE property_id=1 ORDER BY id LIMIT 1 OFFSET 1');
  for (const evil of deceptive) {
    const r = await api('/api/accounting/journals', {
      method: 'POST', token: manager,
      body: {
        entryDate: new Date().toISOString().slice(0, 10), description: 'قيد اختبار QA26',
        lines: [
          { accountId: acct.id, debit: evil, credit: 0 },
          { accountId: acct2.id, debit: 0, credit: 50 }
        ]
      }
    });
    assert.equal(r.status, 400, `journal debit ${JSON.stringify(evil)}: ${r.text}`);
  }

  // Room-type base rate.
  for (const evil of deceptive) {
    const r = await api('/api/rooms/types', {
      method: 'POST', token: manager,
      body: { nameAr: 'نوع اختبار QA26', nameEn: 'QA26 Type', baseRate: evil }
    });
    assert.equal(r.status, 400, `baseRate ${JSON.stringify(evil)}: ${r.text}`);
  }

  // Settings money knob.
  for (const evil of [true, [100], '0x10', '1e3']) {
    const r = await api('/api/settings', {
      method: 'PUT', token: manager,
      body: { hr_late_flat_amount: evil }
    });
    assert.ok(r.status >= 400 && r.status < 500, `setting ${JSON.stringify(evil)}: ${r.status} ${r.text}`);
  }

  // Employee base salary.
  for (const evil of deceptive) {
    const r = await api('/api/hr/employees', {
      method: 'POST', token: manager,
      body: {
        employeeCode: `QA26-${String(Math.random()).slice(2, 8)}`, fullName: 'موظف اختبار QA26',
        department: 'FRONT_DESK', baseSalary: evil
      }
    });
    assert.equal(r.status, 400, `baseSalary ${JSON.stringify(evil)}: ${r.text}`);
  }

  // Nothing moved.
  assert.equal(Number((await q('SELECT COUNT(*) AS c FROM payments')).c), paymentsBefore, 'no payment rows');
  assert.equal(Number((await q('SELECT COUNT(*) AS c FROM journal_entries')).c), journalBefore, 'no journal rows');
});

// ---------- LIKE wildcards ----------
test('LIKE wildcards stay literal: employees, inventory, purchase orders, expenses, groups', async () => {
  // Seed rows whose names contain literal % and _ plus a plain row.
  await run(
    `INSERT INTO employees (property_id, employee_code, full_name, department, job_title, hire_date, base_salary, is_active)
     VALUES (1, 'QA26-E1', 'خصم 50% اختبار', 'FRONT_DESK', 'موظف استقبال', '2026-01-01', 3000, true),
            (1, 'QA26-E2', 'موظف عادي اختبار', 'FRONT_DESK', 'موظف استقبال', '2026-01-01', 3000, true)`
  );
  const empPct = await api(`/api/hr/employees?search=${encodeURIComponent('%')}`, { token: manager });
  assert.equal(empPct.status, 200, empPct.text);
  const empNames = JSON.stringify(empPct.json);
  assert.ok(empNames.includes('خصم 50%'), 'literal % row found');
  assert.ok(!empNames.includes('موظف عادي اختبار'), '% must not enumerate everyone');
  const empUnd = await api(`/api/hr/employees?search=${encodeURIComponent('_')}`, { token: manager });
  assert.ok(!JSON.stringify(empUnd.json).includes('موظف عادي اختبار'), '_ must not match any char');

  const lowPct = await api(`/api/inventory/low-stock?q=${encodeURIComponent('%')}`, { token: manager });
  assert.equal(lowPct.status, 200, lowPct.text);
  const lowAll = await api('/api/inventory/low-stock', { token: manager });
  assert.ok(
    JSON.stringify(lowPct.json).length <= JSON.stringify(lowAll.json).length,
    'low-stock % search must not widen results'
  );

  const poPct = await api(`/api/inventory/purchase-requests?q=${encodeURIComponent('%')}`, { token: manager });
  assert.equal(poPct.status, 200, poPct.text);
  assert.equal(Number(poPct.json.total ?? (poPct.json.requests || []).length), 0, 'purchase-request % enumerates nothing');

  const expPct = await api(`/api/expenses?q=${encodeURIComponent('%')}`, { token: manager });
  assert.equal(expPct.status, 200, expPct.text);
  assert.ok(!JSON.stringify(expPct.json).includes('مورد اختبار QA26'), 'expenses % must not enumerate');

  const grpPct = await api(`/api/reservations/groups?q=${encodeURIComponent('%')}`, { token: manager });
  assert.equal(grpPct.status, 200, grpPct.text);
  assert.equal((grpPct.json.groups || []).length, 0, 'groups % enumerates nothing');

  const invPct = await api(`/api/invoices?q=${encodeURIComponent('%')}`, { token: manager });
  assert.equal(invPct.status, 200, invPct.text);
  assert.equal(Number(invPct.json.total ?? (invPct.json.invoices || []).length), 0, 'invoices % enumerates nothing');
});
