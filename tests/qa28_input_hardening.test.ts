import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { fetchFeedText, isPublicFeedIp } from '../server/services/channelService.ts';
import { resolveOrigin } from '../server/routes/reviewRoutes.ts';
import {
  channelExportHitsSize,
  checkChannelExportRateLimit,
  resetChannelExportHits
} from '../server/routes/channelRoutes.ts';
import { isSafePdf, sanitizeImageUpload, sniffUpload } from '../server/utils/uploadMagic.ts';
import { csvCellSafe } from '../server/utils/spreadsheet.ts';
import { parseAndValidateSnapshot, snapshotChecksum } from '../server/services/backupService.ts';
import { KV_FIELDS, PROPERTY_FIELDS } from '../server/services/settingsService.ts';

/**
 * QA 2026-12-28 — إدارة «تقوية المدخلات والملفات» (بيانات معلّمة QA28،
 * لا شبكة حقيقية: fetch وDNS مموّهان محليًا).
 * 1) جلب تقويم القنوات: SSRF (حرفي/بعد DNS/redirect) + سقف متدفق 2MB.
 * 2) رابط تقييم النزيل: origin مقيّد بـ Host أو KELANY_ALLOWED_ORIGINS.
 * 3) PDF: ترميز #xx في الأسماء + /URI و/AcroForm و/XFA.
 * 4) exportHits: سقف + إخلاء الأقدم + رفض توكن >128 دون تخزين.
 * + فحوص سريعة: ترتيب حجوزات allowlist، إعدادات KV allowlist،
 *   رفع صور magic/re-encode، نسخة احتياطية checksum، CSV معقّم.
 */
const ARABIC = /[؀-ۿ]/;
const ICS = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n';
const publicDns = async () => [{ address: '93.184.216.34' }];

function mockFetch(handler: (url: string) => Response) {
  const calls: string[] = [];
  const impl = (async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    return handler(url);
  }) as typeof fetch;
  return { impl, calls };
}
const okFeed = () => new Response(ICS, { status: 200, headers: { 'content-type': 'text/calendar' } });

// ─── 1) Channel feed fetch ─────────────────────────────────────────────────

test('QA28-1a feed: literal loopback/private/link-local/reserved hosts refused, fetch never called', async () => {
  const { impl, calls } = mockFetch(okFeed);
  const bad = [
    'https://127.0.0.1:2379/v1.24/containers/json',
    'https://127.1/admin',
    'https://0x7f000001/admin',
    'https://2130706433/admin',
    'https://10.0.0.5/admin',
    'https://172.16.3.4/admin',
    'https://192.168.1.1/admin',
    'https://169.254.169.254/latest/meta-data/',
    'https://100.64.1.1/admin',
    'https://0.0.0.0/admin',
    'https://[::1]/admin',
    'https://[fe80::1]/admin',
    'https://[fd00::1]/admin',
    'https://[::ffff:127.0.0.1]/admin',
    'https://[64:ff9b::a9fe:a9fe]/latest/meta-data/',
    'https://localhost:3000/api/health',
    'https://foo.localhost/admin',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://intranet/admin',
    'https://printer.local/admin'
  ];
  for (const url of bad) {
    const r = await fetchFeedText(url, { fetchImpl: impl, lookupImpl: publicDns });
    assert.equal(r.ok, false, `${url} must be refused`);
    assert.match(String(r.error), ARABIC, `${url}: Arabic error`);
  }
  assert.equal(calls.length, 0, 'no fetch may leave for a refused host');
});

test('QA28-1b feed: http, embedded credentials and garbage URLs refused', async () => {
  const { impl, calls } = mockFetch(okFeed);
  for (const url of [
    'http://calendar.example.com/feed.ics',
    'http://localhost:3000/feed.ics',
    'https://user:pass@calendar.example.com/feed.ics',
    'ftp://calendar.example.com/feed.ics',
    'not a url',
    ''
  ]) {
    const r = await fetchFeedText(url, { fetchImpl: impl, lookupImpl: publicDns });
    assert.equal(r.ok, false, `${url} must be refused`);
    assert.match(String(r.error), ARABIC);
  }
  assert.equal(calls.length, 0);
});

test('QA28-1c feed: DNS resolving to a private address (even mixed) or failing is refused', async () => {
  const { impl, calls } = mockFetch(okFeed);
  const privateDns = async () => [{ address: '93.184.216.34' }, { address: '10.1.2.3' }];
  let r = await fetchFeedText('https://calendar.example.com/feed.ics', { fetchImpl: impl, lookupImpl: privateDns });
  assert.equal(r.ok, false, 'one private A record poisons the name');
  const v6Private = async () => [{ address: 'fd12::5' }];
  r = await fetchFeedText('https://calendar.example.com/feed.ics', { fetchImpl: impl, lookupImpl: v6Private });
  assert.equal(r.ok, false);
  const failing = async (): Promise<Array<{ address: string }>> => { throw new Error('ENOTFOUND'); };
  r = await fetchFeedText('https://calendar.example.com/feed.ics', { fetchImpl: impl, lookupImpl: failing });
  assert.equal(r.ok, false, 'unverifiable host fails closed');
  assert.match(String(r.error), ARABIC);
  assert.equal(calls.length, 0);
});

test('QA28-1d feed: legitimate public https feed still syncs (mocked)', async () => {
  const { impl, calls } = mockFetch(okFeed);
  const r = await fetchFeedText('https://calendar.example.com/feed.ics?token=QA28', {
    fetchImpl: impl,
    lookupImpl: publicDns
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.text, ICS);
  assert.equal(calls.length, 1);
});

test('QA28-1e feed: redirects re-validated per hop (private/http refused, legit chain ok, >3 refused)', async () => {
  const redirectTo = (loc: string) => () => new Response(null, { status: 302, headers: { location: loc } });
  let m = mockFetch(redirectTo('https://169.254.169.254/latest/meta-data/'));
  let r = await fetchFeedText('https://calendar.example.com/feed.ics', { fetchImpl: m.impl, lookupImpl: publicDns });
  assert.equal(r.ok, false, 'redirect into metadata service refused');
  assert.equal(m.calls.length, 1, 'second hop never fetched');

  m = mockFetch(redirectTo('http://calendar.example.com/feed.ics'));
  r = await fetchFeedText('https://calendar.example.com/feed.ics', { fetchImpl: m.impl, lookupImpl: publicDns });
  assert.equal(r.ok, false, 'https→http downgrade refused');
  assert.equal(m.calls.length, 1);

  // DNS rebinding on the redirect target: first host public, second private.
  const dnsByHost = async (host: string) =>
    host === 'evil.example.com' ? [{ address: '192.168.0.9' }] : [{ address: '93.184.216.34' }];
  m = mockFetch(redirectTo('https://evil.example.com/feed.ics'));
  r = await fetchFeedText('https://calendar.example.com/feed.ics', { fetchImpl: m.impl, lookupImpl: dnsByHost });
  assert.equal(r.ok, false, 'redirect target DNS re-checked');
  assert.equal(m.calls.length, 1);

  // Legit 2-hop chain to another public https host still works.
  let hop = 0;
  m = mockFetch(() => (++hop < 3
    ? new Response(null, { status: 301, headers: { location: `https://cdn${hop}.example.com/feed.ics` } })
    : okFeed()));
  r = await fetchFeedText('https://calendar.example.com/feed.ics', { fetchImpl: m.impl, lookupImpl: publicDns });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(m.calls.length, 3);

  // Endless redirect loop is cut at 3.
  m = mockFetch(redirectTo('https://calendar.example.com/loop.ics'));
  r = await fetchFeedText('https://calendar.example.com/feed.ics', { fetchImpl: m.impl, lookupImpl: publicDns });
  assert.equal(r.ok, false);
  assert.equal(m.calls.length, 4, 'initial + 3 redirects, then stop');
});

test('QA28-1f feed: oversize body is cut while streaming, not buffered whole', async () => {
  let pulled = 0;
  const chunk = new Uint8Array(512 * 1024).fill(120);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1;
      if (pulled > 20) controller.close();
      else controller.enqueue(chunk);
    }
  });
  const { impl } = mockFetch(() => new Response(body, { status: 200 }));
  const r = await fetchFeedText('https://calendar.example.com/big.ics', { fetchImpl: impl, lookupImpl: publicDns });
  assert.equal(r.ok, false);
  assert.match(String(r.error), ARABIC);
  assert.ok(pulled <= 7, `stream must be cancelled near the 2MB cap, pulled=${pulled} chunks of 512KB`);

  // Declared Content-Length over the cap is refused up front.
  const m2 = mockFetch(() => new Response(ICS, { status: 200, headers: { 'content-length': String(50 * 1024 * 1024) } }));
  const r2 = await fetchFeedText('https://calendar.example.com/big.ics', { fetchImpl: m2.impl, lookupImpl: publicDns });
  assert.equal(r2.ok, false);
});

test('QA28-1g isPublicFeedIp table', () => {
  for (const ip of ['8.8.8.8', '93.184.216.34', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
    assert.equal(isPublicFeedIp(ip), true, ip);
  }
  for (const ip of [
    '127.0.0.1', '10.0.0.1', '172.31.255.255', '192.168.0.1', '169.254.169.254',
    '100.127.0.1', '198.18.0.1', '224.0.0.1', '255.255.255.255', '0.0.0.0',
    '::1', '::', 'fe80::1', 'fc00::1', 'fdff::1', 'ff02::1', '2001:db8::1',
    '::ffff:10.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::1', 'not-an-ip', ''
  ]) {
    assert.equal(isPublicFeedIp(ip), false, ip);
  }
});

// ─── 2) Review-link origin ─────────────────────────────────────────────────

test('QA28-2 resolveOrigin: only Host-matching or allowlisted origins honoured', () => {
  const prev = process.env.KELANY_ALLOWED_ORIGINS;
  process.env.KELANY_ALLOWED_ORIGINS = 'https://kelany-v3.vercel.app, https://hotel.example.com';
  try {
    const req = (headers: Record<string, string>, protocol = 'http') =>
      ({ headers, protocol }) as never;
    const base = { host: 'api.hotel.example.com' };
    // Legit: frontend origin on the allowlist / same host.
    assert.equal(resolveOrigin(req(base), 'https://kelany-v3.vercel.app'), 'https://kelany-v3.vercel.app');
    assert.equal(resolveOrigin(req(base), 'https://api.hotel.example.com'), 'https://api.hotel.example.com');
    assert.equal(resolveOrigin(req({ host: 'kelany-v3.vercel.app' }), 'https://kelany-v3.vercel.app/some/path'), 'https://kelany-v3.vercel.app');
    // Attacker origin is ignored → link points at our own host.
    assert.equal(resolveOrigin(req(base), 'https://kelany-v3.vercel.app.evil.example'), 'http://api.hotel.example.com');
    assert.equal(resolveOrigin(req(base), 'https://evil.example'), 'http://api.hotel.example.com');
    assert.equal(resolveOrigin(req(base), 'javascript:alert(1)'), 'http://api.hotel.example.com');
    assert.equal(resolveOrigin(req(base), 'https://user:pass@api.hotel.example.com'), 'http://api.hotel.example.com');
    assert.equal(resolveOrigin(req(base), undefined), 'http://api.hotel.example.com');
    assert.equal(resolveOrigin(req(base), 42), 'http://api.hotel.example.com');
    // x-forwarded-proto: only plain http/https survives.
    assert.equal(resolveOrigin(req({ ...base, 'x-forwarded-proto': 'https' }), undefined), 'https://api.hotel.example.com');
    assert.equal(resolveOrigin(req({ ...base, 'x-forwarded-proto': 'https, http' }), undefined), 'https://api.hotel.example.com');
    assert.equal(resolveOrigin(req({ ...base, 'x-forwarded-proto': 'javascript' }), undefined), 'http://api.hotel.example.com');
    assert.equal(resolveOrigin(req({ ...base, 'x-forwarded-proto': 'https://evil.example' }), undefined), 'http://api.hotel.example.com');
    // Malformed Host never reaches the link.
    assert.equal(resolveOrigin(req({ host: 'evil.example/steal' }), undefined), 'http://localhost');
    assert.equal(resolveOrigin(req({ host: 'a b.example' }), undefined), 'http://localhost');
  } finally {
    if (prev === undefined) delete process.env.KELANY_ALLOWED_ORIGINS;
    else process.env.KELANY_ALLOWED_ORIGINS = prev;
  }
});

// ─── 3) PDF active content ─────────────────────────────────────────────────

test('QA28-3 isSafePdf: #xx-encoded names and URI/AcroForm/XFA refused, clean PDF passes', () => {
  const pdf = (inner: string) =>
    Buffer.from(`%PDF-1.7\n1 0 obj<<${inner}>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n`);
  assert.equal(isSafePdf(pdf('/Type/Catalog/Pages 2 0 R')), true, 'clean receipt PDF passes');
  assert.equal(isSafePdf(pdf('/Type/Page/Contents (JavaScript is just a word here)')), true, 'bare word, no name token');
  for (const inner of [
    '/JavaScript (app.alert(1))',
    '/Java#53cript (app.alert(1))',
    '/#4AavaScript (app.alert(1))',
    '/J#53 (app.alert(1))',
    '/Open#41ction 2 0 R',
    '/URI (https://evil.example/phish)',
    '/UR#49 (https://evil.example/phish)',
    '/AcroForm<</Fields[]>>',
    '/Acro#46orm<</XFA []>>',
    '/XFA []',
    '/Launch<</F(cmd)>>',
    '/Embedded#46ile 3 0 R'
  ]) {
    assert.equal(isSafePdf(pdf(inner)), false, inner);
  }
});

// ─── 4) iCal export rate-limit map ─────────────────────────────────────────

test('QA28-4 exportHits: overlong token not stored, map capped with LRU eviction, 60/h still enforced', () => {
  resetChannelExportHits();
  assert.equal(checkChannelExportRateLimit('x'.repeat(129)), 'invalid');
  assert.equal(checkChannelExportRateLimit(''), 'invalid');
  assert.equal(channelExportHitsSize(), 0, 'invalid tokens are never stored');
  assert.equal(checkChannelExportRateLimit('a'.repeat(128)), 'ok');

  resetChannelExportHits();
  // Flood of distinct attacker tokens against a small cap.
  for (let i = 0; i < 500; i++) {
    assert.equal(checkChannelExportRateLimit(`qa28-flood-${i}`, Date.now(), 25), 'ok');
  }
  assert.ok(channelExportHitsSize() <= 25, `map capped, size=${channelExportHitsSize()}`);

  // LRU: a token used again survives eviction of older idle ones.
  resetChannelExportHits();
  const t0 = Date.now();
  checkChannelExportRateLimit('qa28-keep', t0, 3);
  checkChannelExportRateLimit('qa28-old-1', t0, 3);
  checkChannelExportRateLimit('qa28-old-2', t0, 3);
  checkChannelExportRateLimit('qa28-keep', t0 + 1000, 3); // refresh
  checkChannelExportRateLimit('qa28-new', t0 + 2000, 3); // forces one eviction
  assert.equal(channelExportHitsSize(), 3);
  // 'qa28-keep' kept its 2 hits: 58 more pass, the 61st is limited.
  for (let i = 0; i < 58; i++) assert.equal(checkChannelExportRateLimit('qa28-keep', t0 + 3000, 3), 'ok');
  assert.equal(checkChannelExportRateLimit('qa28-keep', t0 + 3000, 3), 'limited');
  resetChannelExportHits();
});

// ─── Extra quick checks ────────────────────────────────────────────────────

test('QA28-5 booking sort is an allowlist: sortBy is never interpolated into SQL', () => {
  const src = fs.readFileSync(path.resolve('server/routes/pmsRoutes.ts'), 'utf8');
  assert.ok(!src.includes('${sortBy}'), 'sortBy must never reach SQL text');
  for (const key of ['checkin_asc', 'checkout_asc', 'status', 'smart']) {
    assert.ok(src.includes(`sortBy === '${key}'`), `allowlisted sort ${key}`);
  }
  assert.ok(src.includes(': `bk.id DESC`'), 'unknown sort falls back to a fixed default');
});

test('QA28-6 settings KV/property allowlists exclude dangerous keys and unknown KV is refused', () => {
  for (const key of ['is_admin', 'password', 'password_hash', 'role', 'property_id', '__proto__', 'constructor']) {
    assert.ok(!(KV_FIELDS as readonly string[]).includes(key), `KV must not contain ${key}`);
    assert.ok(!(PROPERTY_FIELDS as readonly string[]).includes(key), `PROPERTY must not contain ${key}`);
  }
  assert.ok((KV_FIELDS as readonly string[]).includes('extra_bed_price'), 'legit KV key present');
  const src = fs.readFileSync(path.resolve('server/services/settingsService.ts'), 'utf8');
  assert.ok(
    src.includes('if (!(KV_FIELDS as readonly string[]).includes(k)) throw'),
    'unknown KV key is a hard refusal, not a silent write'
  );
});

test('QA28-7 image upload: disguised SVG refused by magic, JPEG polyglot stripped by re-encode', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  assert.equal(sniffUpload(svg, { allowPdf: true }), null);
  const jpeg = await sharp({
    create: { width: 4, height: 4, channels: 3, background: { r: 200, g: 30, b: 30 } }
  }).jpeg().toBuffer();
  const polyglot = Buffer.concat([jpeg, Buffer.from('<script>QA28-POLYGLOT</script>')]);
  assert.equal(sniffUpload(polyglot)?.kind, 'jpeg');
  const clean = await sanitizeImageUpload(polyglot, 'jpeg');
  assert.ok(clean && clean.length > 0, 'real image re-encodes');
  assert.ok(!clean!.includes('QA28-POLYGLOT'), 'appended payload is gone');
  assert.equal(await sanitizeImageUpload(Buffer.from([0xff, 0xd8, 0xff, 0x00, 1, 2, 3]), 'jpeg'), null, 'fake header refused');
});

test('QA28-8 backup snapshot: checksum tampering is a hard Arabic refusal, intact snapshot passes', () => {
  const tables = { rooms: { columns: ['id', 'room_number'], rows: [[1, 'QA28-101']] } };
  const snap = {
    format: 'kelany-backup',
    version: 1,
    propertyId: 1,
    createdAt: '2026-12-28T00:00:00.000Z',
    tables,
    counts: { rooms: 1 },
    tableCount: 1,
    rowCount: 1,
    checksum: snapshotChecksum(tables as never)
  };
  assert.equal(parseAndValidateSnapshot(JSON.stringify(snap)).propertyId, 1);
  const tampered = JSON.parse(JSON.stringify(snap));
  tampered.tables.rooms.rows[0][1] = 'QA28-HACKED';
  assert.throws(
    () => parseAndValidateSnapshot(JSON.stringify(tampered)),
    (e: unknown) => e instanceof Error && ARABIC.test(e.message),
    'edited content with stale checksum refused in Arabic'
  );
});

test('QA28-9 CSV export cells are formula- and delimiter-neutralised', () => {
  assert.ok(csvCellSafe('=2+5').startsWith("'="));
  assert.ok(csvCellSafe('  @SUM(A1:A9)').includes("'"));
  assert.equal(csvCellSafe('QA28; =cmd'), '"QA28; =cmd"', 'semicolon cell quoted (Arabic-locale Excel)');
  assert.equal(csvCellSafe('نزيل QA28'), 'نزيل QA28', 'plain Arabic name untouched');
  assert.equal(csvCellSafe(1500), '1500');
});
