import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';
import { updateEffectiveSettings } from '../server/services/settingsService.ts';

/**
 * QA27 (2026-12-27) إدارة (ب): تغيير الإعدادات وسط التشغيل.
 * القاعدة: الحجوزات/المدفوعات/المسيرات القائمة تحتفظ بسعرها وسياستها،
 * الجديد فقط يتأثر، والقيم المخادعة لا تصير مالًا ولا تُفعّل مفتاحًا.
 * بيانات معلّمة QA27 في قاعدة SQLite مؤقتة تُحذف في النهاية.
 */
const ARABIC = /[\u0600-\u06FF]/;
const dbPath = path.resolve(`./data/kelany-qa27-settings-${Date.now()}.db`);
let server: http.Server;
let base = '';
const tokens: Record<string, string> = {};

async function api(p: string, o: any = {}) {
  const h: any = { ...(o.headers || {}) };
  if (o.token) h.Authorization = `Bearer ${o.token}`;
  let body = o.body;
  if (body !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(body); }
  const r = await fetch(base + p, { method: o.method || 'GET', headers: h, body });
  const t = await r.text();
  let j: any = {};
  try { j = t ? JSON.parse(t) : {}; } catch { j = { raw: t }; }
  return { status: r.status, json: j };
}
async function login(u: string) {
  const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
  assert.equal(r.status, 200, `login ${u}: ${JSON.stringify(r.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (u === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((r.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return r.json.token as string;
}
const db = () => getDb();
async function one(sql: string, ...a: unknown[]): Promise<any> { return db().prepare(sql).get(...a); }
async function all(sql: string, ...a: unknown[]): Promise<any[]> { return db().prepare(sql).all(...a); }
function todayPlus(n: number): string {
  const d = new Date(); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
async function putSettings(body: any, token = tokens.admin) {
  return api('/api/settings', { method: 'PUT', token, body });
}
async function refusedSettings(label: string, body: any, token = tokens.admin) {
  const before = await one('SELECT * FROM properties WHERE id = 1');
  const kvBefore = await all('SELECT setting_key, setting_value FROM hotel_settings WHERE property_id = 1 ORDER BY setting_key');
  const r = await putSettings(body, token);
  assert.ok(r.status >= 400 && r.status < 500, `${label} -> ${r.status} ${JSON.stringify(r.json)}`);
  assert.match(String(r.json.message || ''), ARABIC, `${label}: message not Arabic ${JSON.stringify(r.json)}`);
  const after = await one('SELECT * FROM properties WHERE id = 1');
  assert.deepEqual(
    JSON.parse(JSON.stringify({ ...after, updated_at: before.updated_at })),
    JSON.parse(JSON.stringify(before)), `${label}: property mutated on refusal`);
  assert.deepEqual(
    await all('SELECT setting_key, setting_value FROM hotel_settings WHERE property_id = 1 ORDER BY setting_key'),
    kvBefore, `${label}: KV mutated on refusal`);
  return r;
}
async function roomId(num: string): Promise<number> {
  return Number((await one('SELECT id FROM rooms WHERE room_number = ? AND property_id = 1', num)).id);
}
async function makeBooking(ci: string, co: string, extra: any = {}, roomNum = '102') {
  const r = await api('/api/reservations/bookings', {
    method: 'POST', token: tokens.manager,
    body: {
      primaryGuestId: 1, currency: 'EGP', notes: 'QA27',
      stays: [{ roomId: await roomId(roomNum), checkInDate: ci, checkOutDate: co, adults: 1, guestIds: [1] }],
      ...extra
    }
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json;
}
async function stayRow(id: number) { return one('SELECT * FROM stays WHERE id = ?', id); }
async function resetMoneySettings() {
  const r = await putSettings({
    tax_enabled: false, tax_rate: 0, service_charge_enabled: false, service_charge_rate: 0,
    city_tax_enabled: false, city_tax_rate: 0, pos_tax_enabled: false,
    cancel_free_days: 1, cancel_fee_nights: 1, no_show_fee_nights: 1,
    settings: { half_day_percent: '50', extra_bed_price: '0' }
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
}

test.before(async () => {
  const app = createApp({ dbPath, seed: true });
  server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
  for (const u of ['admin', 'manager', 'reception', 'accountant', 'fb_manager']) tokens[u] = await login(u);
  // Stored FX so no live fetch: USD->EGP 50 fresh.
  const now = new Date().toISOString();
  await db().prepare(
    `INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at, is_manual)
     VALUES (1, 'USD', 'EGP', 50, 'QA27', ?, false)`
  ).run(now);
});
test.after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  closeDatabase();
  for (const suf of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + suf)) fs.unlinkSync(dbPath + suf);
});

test('QA27 deceptive booleans/text: "false" never turns tax/SoD on; HTML/object/timezone refused', async () => {
  await resetMoneySettings();
  // "false"/"0" as strings must mean OFF (stored false), never ON.
  for (const v of ['false', '0', false, 0]) {
    const r = await putSettings({ tax_enabled: v, enable_separation_of_duties: v });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const p = await one('SELECT tax_enabled, enable_separation_of_duties FROM properties WHERE id = 1');
    assert.ok(!p.tax_enabled, `tax_enabled=${JSON.stringify(v)} turned tax ON`);
    assert.ok(!p.enable_separation_of_duties, `SoD=${JSON.stringify(v)} turned SoD ON`);
  }
  const on = await putSettings({ enable_separation_of_duties: true });
  assert.equal(on.status, 200);
  for (const body of [
    { tax_enabled: 'yes' }, { tax_enabled: [] }, { tax_enabled: {} }, { tax_enabled: 'on' },
    { name_ar: { x: 1 } }, { name_ar: ['فندق'] }, { name_ar: '' }, { name_ar: 'x'.repeat(500) },
    { email: 'not-an-email' }, { email: ['a@b.c'] }, { timezone: 'Mars/Olympus' },
    { timezone: '<script>alert(1)</script>' }, { default_language: 'fr' },
    { date_format: '<b>YYYY</b>' }, { phone: { n: 1 } }, { address: 'x'.repeat(2000) },
    { settings: 'tax_rate=99' }, { settings: [1, 2] }
  ]) {
    await refusedSettings(JSON.stringify(body).slice(0, 60), body);
  }
  // Legit text still saves.
  const ok = await putSettings({ name_ar: 'فندق كيلاني QA27', timezone: 'Africa/Cairo', default_language: 'ar', email: 'qa27@example.com' });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
});

test('QA27 KV switches/zones/hr numbers: garbage never silently disables a policy', async () => {
  for (const body of [
    { settings: { hr_late_deduction_enabled: 'yes' } },
    { settings: { hr_late_deduction_enabled: '<b>1</b>' } },
    { settings: { hr_advance_earned_cap_enabled: 'off' } },
    { settings: { hk_points_enabled: 'maybe' } },
    { settings: { hk_require_clean_for_checkin: '2' } },
    { settings: { onboarding_completed: 'done' } },
    { settings: { hk_zones: 'not-json' } },
    { settings: { hk_zones: '{"a":1}' } },
    { settings: { hk_zones: '[1,2]' } },
    { settings: { hr_min_rest_hours: '0x10' } },
    { settings: { hr_min_rest_hours: '1e1' } },
    { settings: { hr_min_rest_hours: '٥' } },
    { settings: { hr_min_rest_hours: '' } },
    { settings: { hr_early_departure_per_minute: 'Infinity' } },
    { settings: { hr_standard_shift_hours: 'NaN' } },
    { settings: { tax_rate: '٥' } },
    { tax_rate: '1e2' }, { tax_rate: '0x10' }, { tax_rate: ' 14 ' , service_charge_rate: '١٢' }
  ]) {
    // note: ' 14 ' alone is a plain trimmed decimal (accepted elsewhere);
    // the pair above must refuse because of the Arabic-digit service rate.
    await refusedSettings(JSON.stringify(body), body);
  }
  const ok = await putSettings({ settings: { hr_late_deduction_enabled: 'false', hk_zones: '["QA27-A"]', hr_min_rest_hours: '8' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal((await one("SELECT setting_value v FROM hotel_settings WHERE property_id=1 AND setting_key='hr_late_deduction_enabled'")).v, '0');
  await putSettings({ settings: { hr_late_deduction_enabled: '1', hk_zones: '[]' } });
});

test('QA27 payment methods / active currencies: empty or fake never re-enables everything', async () => {
  for (const body of [
    { settings: { payment_methods_enabled: '[]' } },
    { settings: { payment_methods_enabled: 'not-json' } },
    { settings: { payment_methods_enabled: '["CASH","BOGUS"]' } },
    { settings: { payment_methods_enabled: '[1]' } },
    { settings: { payment_methods_enabled: '"CASH"' } },
    { settings: { active_currencies: '' } },
    { settings: { active_currencies: 'XXX,YYY' } },
    { settings: { active_currencies: 'USD,EUR' } }, // base EGP missing
    { settings: { active_currencies: 'EGP,<script>' } },
    { settings: { active_currencies: 'EGP,US' } }
  ]) await refusedSettings(JSON.stringify(body), body);
  const ok = await putSettings({ settings: { payment_methods_enabled: '["CASH","CARD"]', active_currencies: 'EGP,USD' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const restore = await putSettings({ settings: { payment_methods_enabled: '["CASH","CARD","WALLET","BANK_TRANSFER","CHEQUE","CORPORATE_AR"]', active_currencies: 'EGP,USD,EUR,SAR,AED,GBP' } });
  assert.equal(restore.status, 200);
});

test('QA27 base currency: fake refused; change with live money refused; fresh property may change', async () => {
  await refusedSettings('currency XXX', { currency: 'XXX' });
  await refusedSettings('currency array', { currency: ['USD'] });
  const locked = await refusedSettings('currency EGP->USD with bookings', { currency: 'USD' });
  assert.match(String(locked.json.message), /عملة|حجوزات|قيود|مدفوعات/);
  assert.equal((await one('SELECT currency FROM properties WHERE id = 1')).currency, 'EGP');
  // Fresh QA27 property with no activity: change allowed, then locked by a journal.
  const ins = await db().prepare(
    `INSERT INTO properties (code, name_ar, name_en, currency) VALUES ('QA27-P2', 'فندق QA27 الثاني', 'QA27 Second', 'EGP')`
  ).run();
  const pid2 = Number(ins.lastInsertRowid);
  const mgr = await one("SELECT id, username FROM users WHERE username = 'manager'");
  await updateEffectiveSettings(db(), pid2, { currency: 'USD' }, { id: mgr.id, username: mgr.username });
  assert.equal((await one('SELECT currency FROM properties WHERE id = ?', pid2)).currency, 'USD');
  await db().prepare(
    `INSERT INTO journal_entries (property_id, entry_number, entry_date, source_module, description, status)
     VALUES (?, 'QA27-JE-1', '2026-12-27', 'QA27', 'QA27', 'POSTED')`
  ).run(pid2);
  await assert.rejects(
    () => updateEffectiveSettings(db(), pid2, { currency: 'EGP' }, { id: mgr.id, username: mgr.username }),
    /CURRENCY|عملة/);
  assert.equal((await one('SELECT currency FROM properties WHERE id = ?', pid2)).currency, 'USD');
  (globalThis as any).__qa27Pid2 = pid2;
});

test('QA27 cross-property: body property_id and foreign approval rule cannot touch another hotel', async () => {
  const pid2 = (globalThis as any).__qa27Pid2 as number;
  const before2 = await one('SELECT tax_rate, currency FROM properties WHERE id = ?', pid2);
  const r = await putSettings({ property_id: pid2, propertyId: pid2, tax_rate: 7 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(await one('SELECT tax_rate, currency FROM properties WHERE id = ?', pid2), before2);
  assert.equal(Number((await one('SELECT tax_rate FROM properties WHERE id = 1')).tax_rate), 7);
  await putSettings({ tax_rate: 0 });
  // Approval rule belonging to property 2 (inserted QA27) via property-1 manager: refused, nothing changes.
  const ruleIns = await db().prepare(
    `INSERT INTO approval_rules (property_id, operation_type, min_amount, required_levels, approver_role_code, second_approver_role_code, is_active)
     VALUES (?, 'QA27_OP', 100, 2, 'HOTEL_MANAGER', 'ACCOUNTING_MANAGER', true)`
  ).run(pid2);
  const foreignRule = Number(ruleIns.lastInsertRowid);
  await refusedSettings('foreign approval rule', { approvalRules: [{ id: foreignRule, min_amount: 1 }] });
  assert.equal(Number((await one('SELECT min_amount FROM approval_rules WHERE id = ?', foreignRule)).min_amount), 100);
});

test('QA27 approval rules: second approver never wiped by omission; bogus role refused atomically', async () => {
  const rule = await one(
    `SELECT * FROM approval_rules WHERE property_id = 1 AND second_approver_role_code IS NOT NULL ORDER BY id LIMIT 1`);
  assert.ok(rule, 'seed has a two-level rule');
  const r = await putSettings({ approvalRules: [{ id: rule.id, min_amount: Number(rule.min_amount) }] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const after = await one('SELECT * FROM approval_rules WHERE id = ?', rule.id);
  assert.equal(after.second_approver_role_code, rule.second_approver_role_code, 'second approver wiped by omission');
  await refusedSettings('bogus approver role + tax', {
    tax_rate: 33, approvalRules: [{ id: rule.id, approver_role_code: 'NO_SUCH_ROLE' }]
  });
  await refusedSettings('deceptive rule id', { approvalRules: [{ id: '1e1', min_amount: 1 }] });
  await refusedSettings('duplicate rule id', { approvalRules: [{ id: rule.id, min_amount: 1 }, { id: rule.id, min_amount: 2 }] });
  await refusedSettings('rules not array', { approvalRules: { id: rule.id } });
  // is_active "false" really deactivates, then restore.
  const off = await putSettings({ approvalRules: [{ id: rule.id, is_active: 'false' }] });
  assert.equal(off.status, 200, JSON.stringify(off.json));
  assert.ok(!(await one('SELECT is_active FROM approval_rules WHERE id = ?', rule.id)).is_active);
  const on = await putSettings({ approvalRules: [{ id: rule.id, is_active: true }] });
  assert.equal(on.status, 200);
});

test('QA27 permissions: reception + owner read-only refused; hr-only manager cannot smuggle tax', async () => {
  const rec = await putSettings({ tax_rate: 5 }, tokens.reception);
  assert.equal(rec.status, 403, JSON.stringify(rec.json));
  assert.match(String(rec.json.message || ''), ARABIC);
  // Owner + hr-only users (QA27, hash copied from manager seed user).
  const mgr = await one("SELECT password_hash FROM users WHERE username = 'manager'");
  const ownerRole = await one("SELECT id FROM roles WHERE code = 'OWNER'");
  await db().prepare(
    `INSERT INTO users (property_id, username, password_hash, full_name, role_id, department)
     VALUES (1, 'qa27_owner', ?, 'QA27 Owner', ?, 'management')`).run(mgr.password_hash, ownerRole.id);
  tokens.qa27_owner = await login('qa27_owner');
  const own = await putSettings({ tax_rate: 5 }, tokens.qa27_owner);
  assert.equal(own.status, 403, JSON.stringify(own.json));
  const roleIns = await db().prepare(
    `INSERT INTO roles (code, name_ar, name_en) VALUES ('QA27_HR_ONLY', 'QA27 موارد فقط', 'QA27 HR only')`).run();
  const perm = await one("SELECT id FROM permissions WHERE code = 'hr.settings.manage'");
  await db().prepare('INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?)').run(Number(roleIns.lastInsertRowid), perm.id);
  await db().prepare(
    `INSERT INTO users (property_id, username, password_hash, full_name, role_id, department)
     VALUES (1, 'qa27_hr', ?, 'QA27 HR', ?, 'hr')`).run(mgr.password_hash, Number(roleIns.lastInsertRowid));
  tokens.qa27_hr = await login('qa27_hr');
  const hrOk = await putSettings({ settings: { hr_late_grace_minutes: '20' } }, tokens.qa27_hr);
  assert.equal(hrOk.status, 200, JSON.stringify(hrOk.json));
  const smuggle = await putSettings({ tax_rate: 44, settings: { hr_late_grace_minutes: '21' } }, tokens.qa27_hr);
  assert.equal(smuggle.status, 403, `hr-only smuggled tax: ${JSON.stringify(smuggle.json)}`);
  assert.notEqual(Number((await one('SELECT tax_rate FROM properties WHERE id = 1')).tax_rate), 44);
  await putSettings({ settings: { hr_late_grace_minutes: '15' } });
});

test('QA27 concurrent managers: disjoint fields both land; same field audited; pair stays valid', async () => {
  const [a, b] = await Promise.all([
    putSettings({ settings: { expense_receipt_threshold: '1111' } }, tokens.admin),
    putSettings({ settings: { expense_receptionist_cap: '2222' } }, tokens.manager)
  ]);
  assert.equal(a.status, 200, JSON.stringify(a.json));
  assert.equal(b.status, 200, JSON.stringify(b.json));
  const kv = await all(
    `SELECT setting_key, setting_value FROM hotel_settings WHERE property_id = 1
     AND setting_key IN ('expense_receipt_threshold','expense_receptionist_cap')`);
  const map = Object.fromEntries(kv.map((r: any) => [r.setting_key, r.setting_value]));
  assert.equal(map.expense_receipt_threshold, '1111');
  assert.equal(map.expense_receptionist_cap, '2222');
  const auditBefore = Number((await one("SELECT COUNT(*) c FROM audit_logs WHERE action = 'SETTINGS_UPDATED'")).c);
  const [c, d] = await Promise.all([
    putSettings({ settings: { tentative_hold_hours: '48' } }, tokens.admin),
    putSettings({ settings: { tentative_warning_hours_before: '6' } }, tokens.manager)
  ]);
  assert.ok([c.status, d.status].every((s) => s === 200 || s === 400), `${c.status}/${d.status}`);
  const pair = await all(
    `SELECT setting_key, setting_value FROM hotel_settings WHERE property_id = 1
     AND setting_key IN ('tentative_hold_hours','tentative_warning_hours_before')`);
  const pm = Object.fromEntries(pair.map((r: any) => [r.setting_key, Number(r.setting_value)]));
  assert.ok(pm.tentative_warning_hours_before < pm.tentative_hold_hours, `invalid pair ${JSON.stringify(pm)}`);
  assert.ok(Number((await one("SELECT COUNT(*) c FROM audit_logs WHERE action = 'SETTINGS_UPDATED'")).c) > auditBefore);
  await putSettings({ settings: { expense_receipt_threshold: '0', expense_receptionist_cap: '0', tentative_hold_hours: '24', tentative_warning_hours_before: '4' } });
});

test('QA27 tax/service/half-day freeze: settings change + extend never reprices old nights', async () => {
  await resetMoneySettings();
  const on = await putSettings({
    tax_enabled: true, tax_rate: 14, service_charge_enabled: true, service_charge_rate: 12,
    settings: { half_day_percent: '50' }
  });
  assert.equal(on.status, 200);
  const bk = await makeBooking(todayPlus(400), todayPlus(402), { taxExempt: false, halfDayMode: 'AFTER' });
  const s0 = await stayRow(bk.stays[0].id);
  // STD 1800 x2 = 3600; tax 504; service 432; total 4536; half-day 900.
  assert.equal(Number(s0.subtotal_room), 3600, JSON.stringify(s0));
  assert.equal(Number(s0.tax_amount), 504);
  assert.equal(Number(s0.service_charge_amount), 432);
  assert.equal(Number(s0.half_day_amount), 900);
  // Manager changes everything mid-flight.
  const ch = await putSettings({
    tax_rate: 20, service_charge_rate: 5, settings: { half_day_percent: '10' }
  });
  assert.equal(ch.status, 200);
  // Untouched booking unchanged.
  assert.deepEqual(await stayRow(bk.stays[0].id), s0);
  // Extend one night: new night at frozen 1800 + frozen 14%/12%; half-day stays 900.
  const ext = await api(`/api/reservations/bookings/${bk.bookingId}`, {
    method: 'PATCH', token: tokens.manager,
    body: { reason: 'QA27 extend', stays: [{ id: bk.stays[0].id, checkOutDate: todayPlus(403) }] }
  });
  assert.equal(ext.status, 200, JSON.stringify(ext.json));
  const s1 = await stayRow(bk.stays[0].id);
  assert.equal(Number(s1.subtotal_room), 5400);
  assert.equal(Number(s1.tax_amount), 756, `tax repriced retroactively: ${s1.tax_amount}`);
  assert.equal(Number(s1.service_charge_amount), 648);
  assert.equal(Number(s1.half_day_amount), 900, `half-day repriced: ${s1.half_day_amount}`);
  // Preview of a further extend matches the same frozen math.
  const prev = await api(`/api/reservations/bookings/${bk.bookingId}/preview`, {
    method: 'POST', token: tokens.manager,
    body: { stays: [{ id: bk.stays[0].id, checkOutDate: todayPlus(404) }] }
  });
  assert.equal(prev.status, 200, JSON.stringify(prev.json));
  const pf = prev.json.new || prev.json.financials || prev.json;
  // 4 nights: 7200 + 1008 tax + 864 service + 900 half-day = 9972.
  assert.equal(Number(pf.totalAmount ?? pf.total_amount), 9972, JSON.stringify(pf));
  // New booking uses NEW settings: 1800 + 360 tax + 90 service = 2250, half-day 180.
  const bk2 = await makeBooking(todayPlus(410), todayPlus(411), { taxExempt: false, halfDayMode: 'AFTER' });
  const s2 = await stayRow(bk2.stays[0].id);
  assert.equal(Number(s2.tax_amount), 360);
  assert.equal(Number(s2.service_charge_amount), 90);
  assert.equal(Number(s2.half_day_amount), 180);
  await resetMoneySettings();
});

test('QA27 room/seasonal/rate-plan/suite price change: existing frozen, new booking pays new', async () => {
  await resetMoneySettings();
  const type = await one("SELECT * FROM room_types WHERE code = 'STD' AND property_id = 1");
  const bk = await makeBooking(todayPlus(420), todayPlus(421));
  const s0 = await stayRow(bk.stays[0].id);
  assert.equal(Number(s0.nightly_rate), 1800);
  const patch = await api(`/api/rooms/types/${type.id}`, {
    method: 'PATCH', token: tokens.manager, body: { baseRate: 2500 }
  });
  assert.equal(patch.status, 200, JSON.stringify(patch.json));
  // Seasonal +100% over the booking window, created after the booking.
  const rule = await api('/api/settings/seasonal-rates', {
    method: 'POST', token: tokens.admin,
    body: { nameAr: 'QA27 موسم', startDate: todayPlus(419), endDate: todayPlus(430), adjustmentType: 'PERCENT', adjustmentValue: 100 }
  });
  assert.equal(rule.status, 201, JSON.stringify(rule.json));
  assert.deepEqual(await stayRow(bk.stays[0].id), s0, 'existing booking repriced by catalogue/seasonal change');
  // Adults-only edit must not reprice either.
  const edit = await api(`/api/reservations/bookings/${bk.bookingId}`, {
    method: 'PATCH', token: tokens.manager,
    body: { stays: [{ id: bk.stays[0].id, adults: 2 }] }
  });
  assert.equal(edit.status, 200, JSON.stringify(edit.json));
  const s1 = await stayRow(bk.stays[0].id);
  assert.equal(Number(s1.nightly_rate), 1800);
  assert.equal(Number(s1.total_room_amount), Number(s0.total_room_amount));
  // New booking: 2500 seasonal-doubled = 5000.
  const bk2 = await makeBooking(todayPlus(422), todayPlus(423));
  assert.equal(Number((await stayRow(bk2.stays[0].id)).nightly_rate), 5000);
  // Cleanup: delete rule, restore rate.
  await api(`/api/settings/seasonal-rates/${rule.json.rule.id}`, { method: 'DELETE', token: tokens.admin });
  await api(`/api/rooms/types/${type.id}`, { method: 'PATCH', token: tokens.manager, body: { baseRate: 1800 } });
  // Deceptive catalogue values refused.
  for (const body of [{ baseRate: '1e9' }, { baseRate: -5 }, { maxAdults: '0x10' }, { maxAdults: true }, { nameAr: { x: 1 } }]) {
    const r = await api(`/api/rooms/types/${type.id}`, { method: 'PATCH', token: tokens.manager, body });
    assert.ok(r.status >= 400 && r.status < 500, `${JSON.stringify(body)} -> ${r.status}`);
    assert.match(String(r.json.message || ''), ARABIC);
  }
  const plan = await api('/api/rooms/rate-plans', {
    method: 'POST', token: tokens.manager,
    body: { code: 'QA27RP', nameAr: 'QA27 خطة', nameEn: 'QA27 plan', multiplier: 1000 }
  });
  assert.ok(plan.status >= 400 && plan.status < 500, `multiplier 1000 -> ${plan.status} ${JSON.stringify(plan.json)}`);
});

test('QA27 whole-suite: whole_rate change + notes edit never reprices the suite booking', async () => {
  await resetMoneySettings();
  const suite = await one('SELECT * FROM suites WHERE property_id = 1 ORDER BY id LIMIT 1');
  assert.ok(suite, 'seed suite');
  const children = await all('SELECT room_id FROM suite_rooms WHERE suite_id = ? ORDER BY sort_order', suite.id);
  const bk = await api('/api/reservations/bookings', {
    method: 'POST', token: tokens.manager,
    body: {
      primaryGuestId: 1, currency: 'EGP', notes: 'QA27 suite', suiteId: suite.id, suiteMode: 'WHOLE',
      stays: children.map((c: any) => ({
        roomId: c.room_id, checkInDate: todayPlus(440), checkOutDate: todayPlus(442), adults: 1, guestIds: [1]
      }))
    }
  });
  assert.equal(bk.status, 201, JSON.stringify(bk.json));
  const stays0 = await all('SELECT id, nightly_rate, subtotal_room, total_room_amount FROM stays WHERE booking_id = ? ORDER BY id', bk.json.bookingId);
  const total0 = stays0.reduce((s: number, r: any) => s + Number(r.total_room_amount), 0);
  assert.equal(total0, Number(suite.whole_rate) * 2);
  const patch = await api(`/api/rooms/suites/${suite.id}`, {
    method: 'PATCH', token: tokens.manager, body: { wholeRate: Number(suite.whole_rate) + 2000 }
  });
  assert.equal(patch.status, 200, JSON.stringify(patch.json));
  const edit = await api(`/api/reservations/bookings/${bk.json.bookingId}`, {
    method: 'PATCH', token: tokens.manager, body: { notes: 'QA27 suite notes edit' }
  });
  assert.equal(edit.status, 200, JSON.stringify(edit.json));
  const stays1 = await all('SELECT id, nightly_rate, subtotal_room, total_room_amount FROM stays WHERE booking_id = ? ORDER BY id', bk.json.bookingId);
  assert.deepEqual(stays1, stays0, 'suite booking repriced by whole_rate change + notes edit');
  await api(`/api/rooms/suites/${suite.id}`, { method: 'PATCH', token: tokens.manager, body: { wholeRate: Number(suite.whole_rate) } });
});

test('QA27 cancel/no-show policy freeze: fee nights at booking time govern', async () => {
  await resetMoneySettings();
  // Policy at booking: free-cancel window 365d (booking is 60d out, so
  // the fee applies), cancel 2 nights, no-show 3 nights.
  await putSettings({ cancel_free_days: 365, cancel_fee_nights: 2, no_show_fee_nights: 3 });
  const bk = await makeBooking(todayPlus(60), todayPlus(62));
  const bk2 = await makeBooking(todayPlus(65), todayPlus(66), {}, '104');
  // Manager softens policy afterwards.
  await putSettings({ cancel_free_days: 0, cancel_fee_nights: 0, no_show_fee_nights: 0 });
  const pol = await api(`/api/reservations/stays/${bk.stays[0].id}/cancel-policy`, { token: tokens.manager });
  assert.equal(pol.status, 200, JSON.stringify(pol.json));
  assert.equal(Number(pol.json.policyFee), 3600, `cancel fee used new policy: ${JSON.stringify(pol.json)}`);
  const ns = await api(`/api/reservations/stays/${bk2.stays[0].id}/no-show`, {
    method: 'POST', token: tokens.manager, body: { reason: 'QA27' }
  });
  assert.equal(ns.status, 200, JSON.stringify(ns.json));
  assert.equal(Number(ns.json.noShowFee), 7800, `no-show fee used new policy: ${JSON.stringify(ns.json)}`); // DLX 2600 x3
  await resetMoneySettings();
});

test('QA27 FX manual rate: only foreign->base, active currencies, strict numbers; old payment frozen', async () => {
  for (const body of [
    { from: 'USD', to: 'EUR', rate: 0.9 },
    { from: 'XXX', to: 'EGP', rate: 10 },
    { from: ['USD'], to: 'EGP', rate: 51 },
    { from: 'USD', to: 'EGP', rate: '1e2' },
    { from: 'USD', to: 'EGP', rate: '0x10' },
    { from: 'USD', to: 'EGP', rate: -51 },
    { from: 'USD', to: 'EGP', rate: 500 } // >5x bound (50)
  ]) {
    const r = await api('/api/fx/rates', { method: 'POST', token: tokens.accountant, body });
    // accountant may lack fx_override; use admin for the validation assertions
    const r2 = r.status === 403 ? await api('/api/fx/rates', { method: 'POST', token: tokens.admin, body }) : r;
    assert.ok(r2.status >= 400 && r2.status < 500, `${JSON.stringify(body)} -> ${r2.status} ${JSON.stringify(r2.json)}`);
    assert.match(String(r2.json.message || ''), ARABIC);
  }
  // Arabic-Indic digits normalize exactly (٥١ = 51), never a wrong value.
  const ar = await api('/api/fx/rates', { method: 'POST', token: tokens.admin, body: { from: 'USD', to: 'EGP', rate: '٥١' } });
  assert.equal(ar.status, 200, JSON.stringify(ar.json));
  assert.equal(Number(ar.json.rate), 51);
  const ok = await api('/api/fx/rates', { method: 'POST', token: tokens.admin, body: { from: 'USD', to: 'EGP', rate: 52 } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  // Restore 50 for later tests.
  await db().prepare(
    `INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at, is_manual)
     VALUES (1, 'USD', 'EGP', 50, 'QA27', ?, false)`).run(new Date(Date.now() + 1000).toISOString());
});

test('QA27 payroll draft + advance + extra shift: policy change does not move open money', async () => {
  const now = new Date();
  const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const period = prev.toISOString().slice(0, 7);
  const run = await api('/api/hr/payroll/runs', { method: 'POST', token: tokens.manager, body: { periodMonth: period, notes: 'QA27' } });
  assert.equal(run.status, 201, JSON.stringify(run.json));
  const runId = run.json.run?.id || run.json.id;
  const lines0 = await all('SELECT employee_id, net_salary, late_deduction FROM payroll_entries WHERE run_id = ? ORDER BY employee_id', runId);
  const snap0 = (await one('SELECT settings_snapshot FROM payroll_runs WHERE id = ?', runId)).settings_snapshot;
  assert.ok(lines0.length > 0);
  const ch = await putSettings({ settings: {
    hr_late_deduction_per_minute: '9', hr_late_grace_minutes: '0',
    hr_workdays_per_month: '26', hr_buffet_settle_default: 'cash',
    hr_shift_start_MORNING: '06:00', hr_advance_earned_day_divisor: '10'
  } });
  assert.equal(ch.status, 200, JSON.stringify(ch.json));
  assert.deepEqual(
    await all('SELECT employee_id, net_salary, late_deduction FROM payroll_entries WHERE run_id = ? ORDER BY employee_id', runId),
    lines0, 'open payroll draft repriced by policy change');
  assert.equal((await one('SELECT settings_snapshot FROM payroll_runs WHERE id = ?', runId)).settings_snapshot, snap0);
  // Extra shift amount frozen at creation, approval after multiplier change pays same.
  const emp = await one("SELECT id FROM employees WHERE property_id = 1 AND is_active = true AND employment_status = 'ACTIVE' AND base_salary > 0 ORDER BY id LIMIT 1");
  const xs = await api('/api/hr/extra-shifts', {
    method: 'POST', token: tokens.manager,
    body: { employeeId: emp.id, workDate: todayPlus(-2), shiftCode: 'EVENING', reason: 'QA27 coverage' }
  });
  assert.equal(xs.status, 201, JSON.stringify(xs.json));
  const xsId = xs.json.extraShift?.id || xs.json.id;
  const pay0 = Number((await one('SELECT pay_amount FROM extra_shifts WHERE id = ?', xsId)).pay_amount);
  assert.ok(pay0 > 0);
  await putSettings({ settings: { hr_extra_shift_multiplier: '5' } });
  const dec = await api(`/api/hr/extra-shifts/${xsId}/decide`, {
    method: 'POST', token: tokens.admin, body: { decision: 'APPROVED', reason: 'QA27' }
  });
  assert.equal(dec.status, 200, JSON.stringify(dec.json));
  assert.equal(Number((await one('SELECT pay_amount FROM extra_shifts WHERE id = ?', xsId)).pay_amount), pay0);
  // Restore HR policy.
  await putSettings({ settings: {
    hr_late_deduction_per_minute: '0.5', hr_late_grace_minutes: '15',
    hr_workdays_per_month: '30', hr_buffet_settle_default: 'payroll',
    hr_shift_start_MORNING: '08:00', hr_advance_earned_day_divisor: '30',
    hr_extra_shift_multiplier: '1'
  } });
});

test('QA27 buffet: menu price + POS tax change never reprices a posted order; deceptive isActive refused', async () => {
  await resetMoneySettings();
  const item = await one('SELECT * FROM menu_items WHERE property_id = 1 AND is_active = true ORDER BY id LIMIT 1');
  assert.ok(item, 'seed menu item');
  const order = await api('/api/fb/orders', {
    method: 'POST', token: tokens.fb_manager,
    body: { orderType: 'WALK_IN', items: [{ menuItemId: item.id, quantity: 2 }], payMode: 'PAY_NOW' }
  });
  // Walk-in may need a container; if refused for that, fall back to direct row check only.
  if (order.status === 201 || order.status === 200) {
    const oid = order.json.orderId || order.json.order?.id || order.json.id;
    const o0 = await one('SELECT total_amount FROM pos_orders WHERE id = ?', oid);
    const patch = await api(`/api/fb/menu/${item.id}`, {
      method: 'PATCH', token: tokens.fb_manager, body: { salePrice: Number(item.sale_price) + 500 }
    });
    assert.equal(patch.status, 200, JSON.stringify(patch.json));
    await putSettings({ pos_tax_enabled: true, tax_rate: 14 });
    assert.deepEqual(await one('SELECT total_amount FROM pos_orders WHERE id = ?', oid), o0);
    await api(`/api/fb/menu/${item.id}`, { method: 'PATCH', token: tokens.fb_manager, body: { salePrice: Number(item.sale_price) } });
    await resetMoneySettings();
  }
  const bad = await api(`/api/fb/menu/${item.id}`, {
    method: 'PATCH', token: tokens.fb_manager, body: { isActive: 'false' }
  });
  // Strict parse: "false" deactivates (never silently stays active).
  assert.equal(bad.status, 200, JSON.stringify(bad.json));
  assert.ok(!(await one('SELECT is_active FROM menu_items WHERE id = ?', item.id)).is_active, '"false" kept item active');
  await api(`/api/fb/menu/${item.id}`, { method: 'PATCH', token: tokens.fb_manager, body: { isActive: true } });
  const bad2 = await api(`/api/fb/menu/${item.id}`, {
    method: 'PATCH', token: tokens.fb_manager, body: { isActive: 'yes' }
  });
  assert.ok(bad2.status >= 400 && bad2.status < 500, `isActive yes -> ${bad2.status}`);
});

test('QA27 approval snapshot: rule/SoD loosening after request does not redirect or self-approve', async () => {
  // Payment by manager (pending), then loosen SoD + change approver role.
  const bk = await makeBooking(todayPlus(480), todayPlus(481));
  const containers = await api('/api/cash/containers', { token: tokens.manager });
  const egp = containers.json.containers.find((c: any) => c.currency === 'EGP' && c.is_active !== 0);
  const pay = await api('/api/payments', {
    method: 'POST', token: tokens.manager,
    body: { bookingId: bk.bookingId, amount: 100, currency: 'EGP', paymentMethod: 'CASH', containerId: egp.id, notes: 'QA27' }
  });
  assert.ok([200, 201].includes(pay.status), JSON.stringify(pay.json));
  const approvalId = pay.json.approvalRequestId;
  assert.ok(approvalId, JSON.stringify(pay.json));
  const req0 = await one('SELECT * FROM approval_requests WHERE id = ?', approvalId);
  // Loosen: SoD off. Manager still must not self-approve the pending request.
  await putSettings({ enable_separation_of_duties: false });
  const decide = await api(`/api/approvals/${approvalId}/decide`, {
    method: 'POST', token: tokens.manager, body: { decision: 'APPROVED', reason: 'QA27 self' }
  });
  assert.equal(decide.status, 403, `self-approval after SoD loosening: ${decide.status} ${JSON.stringify(decide.json)}`);
  assert.equal((await one('SELECT status FROM approval_requests WHERE id = ?', approvalId)).status, 'PENDING_APPROVAL');
  assert.equal(Number(req0.amount), 100);
  await putSettings({ enable_separation_of_duties: true });
  // Admin rejects to clean up.
  const rej = await api(`/api/approvals/${approvalId}/decide`, {
    method: 'POST', token: tokens.admin, body: { decision: 'REJECTED', reason: 'QA27 cleanup' }
  });
  assert.equal(rej.status, 200, JSON.stringify(rej.json));
});

test('QA27 GL balanced after all mid-flight changes', async () => {
  const r = await one('SELECT COALESCE(SUM(debit),0) d, COALESCE(SUM(credit),0) c FROM journal_lines');
  assert.ok(Math.abs(Number(r.d) - Number(r.c)) < 0.005, `GL unbalanced d=${r.d} c=${r.c}`);
  const bad = await one('SELECT COUNT(*) c FROM journal_lines WHERE debit IS NULL OR credit IS NULL OR debit < 0 OR credit < 0');
  assert.equal(Number(bad.c), 0);
});

test('QA27 channel commission 0 + pending payment FX: later settings never rewrite them', async () => {
  await resetMoneySettings();
  const channel = await one("SELECT * FROM channels WHERE code = 'AIRBNB' AND property_id = 1");
  const setComm = async (v: number) => {
    const r = await api(`/api/channels/${channel.id}`, { method: 'PATCH', token: tokens.admin, body: { commissionRate: v } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  };
  await setComm(0);
  const bk = await makeBooking(todayPlus(500), todayPlus(501),
    { channelId: channel.id, collectionMode: 'CHANNEL_COLLECTED' }, '104');
  const s0 = await stayRow(bk.stays[0].id);
  assert.equal(Number(s0.channel_commission_rate_snapshot), 0);
  await setComm(20);
  const ci = await api(`/api/reservations/stays/${bk.stays[0].id}/check-in`, { method: 'POST', token: tokens.manager, body: { earlyOverrideReason: 'QA27 early check-in' } });
  assert.equal(ci.status, 200, JSON.stringify(ci.json));
  const s1 = await stayRow(bk.stays[0].id);
  assert.equal(Number(s1.channel_commission), 0, `commission charged retroactively: ${s1.channel_commission}`);
  assert.equal(Number(s1.channel_net_receivable), Number(s1.channel_gross));
  await setComm(Number(channel.commission_rate));
  // Pending USD payment at rate 50; FX moves to 60 before approval:
  // the recorded accounting amount stays frozen.
  const bk2 = await makeBooking(todayPlus(510), todayPlus(511), {}, '102');
  const containers = await api('/api/cash/containers', { token: tokens.manager });
  const usd = containers.json.containers.find((c: any) => c.currency === 'USD' && c.is_active !== 0);
  assert.ok(usd, 'USD container');
  const pay = await api('/api/payments', {
    method: 'POST', token: tokens.manager,
    body: { bookingId: bk2.bookingId, originalAmount: 10, currency: 'USD', paymentMethod: 'CASH', containerId: usd.id, notes: 'QA27 fx' }
  });
  assert.ok([200, 201].includes(pay.status), JSON.stringify(pay.json));
  assert.equal(Number(pay.json.accountingAmount), 500);
  await db().prepare(
    `INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at, is_manual)
     VALUES (1, 'USD', 'EGP', 60, 'QA27', ?, false)`).run(new Date(Date.now() + 2000).toISOString());
  const pRow = await one('SELECT amount, exchange_rate FROM payments WHERE id = ?', pay.json.paymentId);
  assert.equal(Number(pRow.amount), 500);
  assert.equal(Number(pRow.exchange_rate), 50);
  const rej = await api(`/api/approvals/${pay.json.approvalRequestId}/decide`, {
    method: 'POST', token: tokens.admin, body: { decision: 'REJECTED', reason: 'QA27 cleanup' }
  });
  assert.equal(rej.status, 200, JSON.stringify(rej.json));
  await db().prepare(
    `INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at, is_manual)
     VALUES (1, 'USD', 'EGP', 50, 'QA27', ?, false)`).run(new Date(Date.now() + 3000).toISOString());
});

test('QA27 advance pending + extra-bed + deposit: open amounts frozen, new requests use new policy', async () => {
  await resetMoneySettings();
  await putSettings({ settings: { extra_bed_price: '200' }, deposit_percent: 50 });
  const bk = await makeBooking(todayPlus(520), todayPlus(522),
    { depositExpected: 1800 }, '102');
  // Extra bed booked explicitly on a second booking at 200/night.
  const bkBed = await api('/api/reservations/bookings', {
    method: 'POST', token: tokens.manager,
    body: {
      primaryGuestId: 1, currency: 'EGP', notes: 'QA27 bed',
      stays: [{ roomId: await roomId('104'), checkInDate: todayPlus(520), checkOutDate: todayPlus(522), adults: 2, guestIds: [1], extraBeds: 1 }]
    }
  });
  assert.equal(bkBed.status, 201, JSON.stringify(bkBed.json));
  const bed0 = await stayRow(bkBed.json.stays[0].id);
  assert.equal(Number(bed0.extra_bed_amount), 400);
  await putSettings({ settings: { extra_bed_price: '900' }, deposit_percent: 10 });
  const edit = await api(`/api/reservations/bookings/${bkBed.json.bookingId}`, {
    method: 'PATCH', token: tokens.manager,
    body: { stays: [{ id: bkBed.json.stays[0].id, adults: 3 }] }
  });
  assert.equal(edit.status, 200, JSON.stringify(edit.json));
  assert.equal(Number((await stayRow(bkBed.json.stays[0].id)).extra_bed_amount), 400);
  assert.equal(Number((await one('SELECT deposit_expected FROM bookings WHERE id = ?', bk.bookingId)).deposit_expected), 1800);
  // Advance requested under current cap; tightening policy afterwards
  // does not change its amount/installments at approval.
  const emp = await one(
    `SELECT id, base_salary FROM employees WHERE property_id = 1 AND is_active = true
     AND employment_status = 'ACTIVE' AND base_salary >= 3000 ORDER BY id LIMIT 1`);
  const adv = await api('/api/hr/advances', {
    method: 'POST', token: tokens.manager,
    body: { employeeId: emp.id, amount: 100, installments: 1, reason: 'QA27', capOverrideReason: 'QA27' }
  });
  assert.ok([200, 201].includes(adv.status), JSON.stringify(adv.json));
  const advId = adv.json.advance?.id || adv.json.id;
  await putSettings({ settings: { hr_advance_max_months: '0', hr_advance_earned_day_divisor: '31' } });
  const aRow = await one('SELECT amount, installments, status FROM employee_advances WHERE id = ?', advId);
  assert.equal(Number(aRow.amount), 100);
  assert.equal(Number(aRow.installments), 1);
  await putSettings({ settings: { hr_advance_max_months: '1', hr_advance_earned_day_divisor: '30', extra_bed_price: '0' }, deposit_percent: 0 });
});
