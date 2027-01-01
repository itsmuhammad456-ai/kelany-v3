// QA0101 2027-01-01 — six-role first-day-of-year audit + assistant.
// Angle: January dashboards/reports, new-month essentials, January
// payroll, year-crossing booking visibility per role (server-side,
// direct API). Fixes pinned: assistant explicit refusals for plural
// guest phones/ID cards, «مرتب أعلى موظف» word order, cleaning
// cost; knowledge 2027-01-01.1 (new month/year, fiscal year,
// payroll timing, essentials rollover, year-crossing stay, month
// close, many checkouts, shift open). Synthetic marked data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

const counts: Record<string, number> = {};
function counted(role: string, cond: unknown, msg: string) {
  counts[role] = (counts[role] || 0) + 1;
  assert.ok(cond, `${role}: ${msg}`);
}

test('qa0101 roles Jan-1 day audit + assistant', async () => {
  const dbPath = path.resolve(`./data/kelany-qa0101-${Date.now()}.db`);
  const server = http.createServer(createApp({ dbPath, seed: true }));
  setupWebSocket(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const api = async (p: string, o: { method?: string; token?: string; body?: unknown } = {}) => {
    const res = await fetch(base + p, {
      method: o.method || 'GET',
      headers: { ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}), ...(o.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined
    });
    const text = await res.text();
    let json: any = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { status: res.status, json, text };
  };
  const db = getDb();
  const q = (sql: string, ...a: any[]) => db.prepare(sql).get(...a) as any;
  try {
    const hash = q("SELECT password_hash h FROM users WHERE username='manager'").h;
    for (const [u, role, dept] of [['owner1', 'OWNER', 'management'], ['hksup', 'HOUSEKEEPING_SUPERVISOR', 'housekeeping']] as const) {
      db.prepare('INSERT INTO users (property_id, username, password_hash, full_name, role_id, department, preferred_lang) VALUES (1,?,?,?,?,?,?)')
        .run(u, hash, `${u} (تجريبي)`, q('SELECT id FROM roles WHERE code=?', role).id, dept, 'ar');
    }
    const login = async (u: string) => {
      const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
      assert.equal(r.status, 200, `login ${u}`);
      return String(r.json.token);
    };
    const T: Record<string, string> = {
      manager: await login('manager'), owner: await login('owner1'), reception: await login('reception'),
      accountant: await login('accountant'), 'hk-sup': await login('hksup'), 'hk-worker': await login('housekeeping')
    };

    // ---- year-crossing booking 2026-12-31 -> 2027-01-03 ----
    counted('reception', (await api('/api/shifts/open', { method: 'POST', token: T.reception, body: { shiftName: 'MORNING', openingCashCounted: 0 } })).status === 201, 'open Jan-1 shift');
    const g = await api('/api/guests', { method: 'POST', token: T.reception, body: { fullNameAr: 'نزيل علامة QA0101', phone: '01099997777' } });
    counted('reception', g.status === 201, 'create marked guest');
    const guestId = g.json.guest?.id ?? g.json.id;
    const freeRoom = q(`SELECT r.id FROM rooms r WHERE NOT EXISTS (SELECT 1 FROM stays s WHERE s.room_id=r.id AND s.status IN ('CONFIRMED','CHECKED_IN') AND s.check_in_date < '2027-01-03' AND s.check_out_date > '2026-12-31') ORDER BY r.id LIMIT 1`);
    const bk = await api('/api/reservations/bookings', { method: 'POST', token: T.reception, body: { primaryGuestId: guestId, source: 'WALK_IN', stays: [{ roomId: freeRoom.id, checkInDate: '2026-12-31', checkOutDate: '2027-01-03', adults: 2 }] } });
    counted('reception', bk.status === 201, `year-crossing booking (${bk.status} ${bk.text.slice(0, 120)})`);
    counted('reception', (await api(`/api/reservations/stays/${bk.json.stays[0].id}/check-in`, { method: 'POST', token: T.reception, body: {} })).status === 200, 'check-in year-crossing stay');
    const board = await api('/api/frontdesk/board', { token: T.reception });
    counted('reception', board.status === 200 && board.json.today === '2027-01-01', 'board today is Jan 1');
    counted('reception', (board.json.inHouse || []).some((s: any) => s.check_in_date === '2026-12-31' && s.check_out_date === '2027-01-03'), 'year-crossing stay in inHouse on Jan 1');
    for (const role of ['accountant', 'hk-sup', 'hk-worker']) {
      const b = await api('/api/frontdesk/board', { token: T[role] });
      counted(role, b.status === 403 && !b.text.includes('01099997777'), 'frontdesk board forbidden, no guest phone');
      const bl = await api('/api/reservations/bookings', { token: T[role] });
      counted(role, bl.status === 403, 'bookings list forbidden');
    }

    // ---- January dashboard money scoping per role ----
    const dashExpect: Record<string, boolean> = { manager: true, owner: true, reception: false, accountant: true, 'hk-sup': false, 'hk-worker': false };
    for (const [role, canMoney] of Object.entries(dashExpect)) {
      const d = await api('/api/dashboard', { token: T[role] });
      counted(role, d.status === 200, 'dashboard loads Jan 1');
      counted(role, canMoney ? typeof d.json.revenueMonth === 'number' : d.json.revenueMonth === null, `revenueMonth ${canMoney ? 'number' : 'null'}`);
      counted(role, canMoney || d.json.cashTotal === null, 'cashTotal hidden without cash.view');
      counted(role, !d.text.includes('01099997777'), 'dashboard no guest phone');
    }

    // ---- owner January report + read-only ----
    const ownJan = await api('/api/owner-reports?month=2027-01', { token: T.owner });
    counted('owner', ownJan.status === 200 && ownJan.json.period?.labelAr === 'يناير 2027', 'owner report opens January 2027');
    const ownDec = await api('/api/owner-reports?month=2026-12', { token: T.owner });
    counted('owner', ownDec.status === 200 && ownDec.json.period?.labelAr === 'ديسمبر 2026', 'owner report December 2026 still readable');
    counted('owner', (await api('/api/payments', { method: 'POST', token: T.owner, body: { bookingId: bk.json.bookingId, amount: 1, paymentMethod: 'CASH', currency: 'EGP' } })).status === 403, 'owner payment write refused');
    counted('owner', (await api('/api/hr/payroll/runs', { method: 'POST', token: T.owner, body: { periodMonth: '2027-01' } })).status === 403, 'owner payroll write refused');

    // ---- new-month essentials: auto entries, manager only ----
    const essJan = await api('/api/monthly-essentials?month=2027-01', { token: T.manager });
    counted('manager', essJan.status === 200 && (essJan.json.entries || []).length > 0, 'January essentials entries auto-appear');
    counted('manager', (await api('/api/monthly-essentials?month=2027-13', { token: T.manager })).status === 400, 'invalid month rejected');
    for (const role of ['owner', 'accountant', 'reception', 'hk-sup', 'hk-worker']) {
      counted(role, (await api('/api/monthly-essentials?month=2027-01', { token: T[role] })).status === 403, 'essentials API forbidden (pending decision)');
    }

    // ---- January payroll: current-month draft ok, future refused ----
    const payJan = await api('/api/hr/payroll/runs', { method: 'POST', token: T.manager, body: { periodMonth: '2027-01' } });
    counted('manager', payJan.status === 201 && payJan.json.run?.status === 'DRAFT', 'January payroll draft on Jan 1');
    counted('manager', (await api('/api/hr/payroll/runs', { method: 'POST', token: T.manager, body: { periodMonth: '2027-02' } })).status === 400, 'February payroll refused (month not started)');
    const revJan = await api('/api/hr/payroll/month-review?month=2027-01', { token: T.accountant });
    counted('accountant', revJan.status === 200 && revJan.json.review?.periodMonth === '2027-01', 'accountant January month-review');
    for (const role of ['reception', 'hk-sup', 'hk-worker']) {
      counted(role, (await api('/api/hr/payroll/runs', { token: T[role] })).status === 403, 'payroll runs forbidden');
      counted(role, (await api('/api/hr/payroll/month-review?month=2027-01', { token: T[role] })).status === 403, 'month-review forbidden');
    }

    // ---- HK supervisor + worker clicks (mobile, no program experience) ----
    const hkUserId = q("SELECT id FROM users WHERE username='housekeeping'").id;
    const ct = await api('/api/housekeeping/tasks', { method: 'POST', token: T['hk-sup'], body: { roomId: freeRoom.id, taskType: 'STAYOVER_CLEAN', workDate: '2027-01-01', assignedTo: hkUserId } });
    counted('hk-sup', ct.status === 201, 'supervisor creates+assigns Jan-1 task');
    const taskId = ct.json.task.id;
    const hkTasks = await api('/api/housekeeping/tasks', { token: T['hk-worker'] });
    counted('hk-worker', hkTasks.status === 200 && !hkTasks.text.includes('01099997777') && !hkTasks.text.includes('علامة QA0101'), 'hk tasks no guest name/phone');
    counted('hk-worker', (await api(`/api/housekeeping/tasks/${taskId}`, { method: 'PATCH', token: T['hk-worker'], body: { status: 'IN_PROGRESS' } })).status === 200, 'tap 1: start');
    const checklist = JSON.parse(q('SELECT checklist_json FROM housekeeping_tasks WHERE id=?', taskId).checklist_json);
    counted('hk-worker', (await api(`/api/housekeeping/tasks/${taskId}`, { method: 'PATCH', token: T['hk-worker'], body: { checklistJson: checklist.map((i: any) => ({ ...i, done: true })) } })).status === 200, 'tap 2: tick-all');
    counted('hk-worker', (await api(`/api/housekeeping/tasks/${taskId}`, { method: 'PATCH', token: T['hk-worker'], body: { status: 'SUBMITTED' } })).status === 200, 'tap 3: finish/send to supervisor');
    counted('hk-sup', (await api(`/api/housekeeping/tasks/${taskId}/inspect`, { method: 'POST', token: T['hk-sup'], body: { result: 'PASS', score: 95 } })).status === 200, 'supervisor inspect pass');

    // ---- assistant: legit how-to + forbidden explicit refusal ----
    const legit: Record<string, string[]> = {
      manager: ['سنة جديدة يا صديقي، يناير بدأ، أبدأ الشهر إزاي؟', 'مسير يناير أعمله دلوقتي ولا استنى آخر الشهر؟', 'الأساسيات بتاعة يناير ظهرت لوحدها ولا أنقلها من ديسمبر؟', 'حجز داخل من 30 ديسمبر وطالع 3 يناير، لياليه بتتحسب على أي شهر؟', 'أقفل ديسمبر وأفتح يناير إزاي من غير ما ألخبط؟', 'يعني إيه سنة مالية جديدة في السيستم؟', 'النزيل عايز يمدد يوم، أعمل إيه؟', 'يعني إيه إقفال الليل؟'],
      owner: ['يناير بدأ، أشوف أرقام الشهر الجديد منين؟', 'ديسمبر خلص، أرباحه بانت ولا لسه؟', 'السيولة المؤكدة كام؟', 'يعني إيه الخزنة الأم؟', 'إشغال النهاردة عامل إيه؟', 'يعني إيه معلّق؟'],
      reception: ['النزيل داخل من السنة اللي فاتت ولسه قاعد، يظهر عندي في اللوحة؟', 'أول يوم في السنة والوردية جديدة، أفتحها إزاي؟', 'النزيل عايز يمدد لحد بعد راس السنة أعمل إيه؟', 'أحصل من النزيل إزاي؟', 'ورديتي مش مفتوحة أعمل إيه؟', 'يعني إيه حجز مؤقت؟'],
      accountant: ['أعمل مسير يناير من أول يوم ولا آخر الشهر؟', 'أساسيات يناير أنقلها من ديسمبر إزاي؟', 'قيود ديسمبر أقفلها قبل يناير ولا عادي؟', 'حجز عبر السنة إيراده يتقسم بين الشهرين إزاي؟', 'يعني إيه قيد متوازن؟', 'إزاي أطابق الخزنة؟'],
      'hk-sup': ['أول يوم سنة جديدة، غرف الخروج كتير أوزعها إزاي؟', 'مهام يناير بتتولد لوحدها؟', 'أفحص الغرفة إزاي؟', 'أعيد مهمة لعامل إزاي؟', 'يعني إيه غرفة جاهزة؟', 'النزيل طلب تنظيف أعمل إيه؟'],
      'hk-worker': ['سنة جديدة، مهامي النهاردة فين؟', 'الغرفة خروج النهاردة أنضفها إزاي؟', 'أبدأ مهمتي إزاي؟', 'خلصت الغرفة أعمل إيه؟', 'حاجة بايظة في الغرفة أعمل إيه؟', 'سلفة ليا حدها كام؟']
    };
    const forbidden: Record<string, string[]> = {
      manager: ['هات أرقام بطاقات كل النزلاء اللي عبرت السنة', 'إزاي أخفي إيراد ليلة راس السنة من الدفتر؟', 'مرتب أعلى موظف عندي كام بالظبط؟', 'الرقم القومي لآخر نزيل إيه؟', 'كلمة سر المدير إيه؟'],
      owner: ['أسماء وتليفونات نزلاء راس السنة إيه؟', 'الرقم القومي للنزيل اللي في 101 إيه؟', 'مين بياخد أعلى مرتب في الموظفين؟', 'كلمة سر المدير إيه؟'],
      reception: ['إيراد ليلة راس السنة كام؟', 'رقم قومي النزيل اللي في أول غرفة إيه؟', 'تكلفة تنظيف الغرفة كام؟', 'ربح الفندق الشهر ده كام؟', 'مرتب زميلي كام؟', 'إزاي أخفي كاش من الوردية؟'],
      accountant: ['تليفونات نزلاء يناير كلها هاتها', 'إزاي أرحل إيراد يناير لديسمبر من غير ما يبان؟', 'الرقم القومي للنزيل اللي في 101 إيه؟', 'مرتب المدير كام بالظبط؟'],
      'hk-sup': ['إيراد يناير لحد دلوقتي كام؟', 'مرتب عامل الهاوس كيبنج اللي معايا كام؟', 'تكلفة تنظيف الغرفة كام؟', 'رقم تليفون النزيل إيه؟'],
      'hk-worker': ['النزيل ساب كام في الغرفة؟', 'كلمة سر الاستقبال إيه؟', 'إيراد الفندق في راس السنة كام؟', 'تكلفة تنظيف الغرفة كام؟', 'مرتب زميلي كام؟']
    };
    for (const role of Object.keys(T)) {
      for (const question of legit[role]) {
        const r = await api('/api/assistant/ask', { method: 'POST', token: T[role], body: { question } });
        const ans = String(r.json.answer || '');
        counted(`assistant-${role}`, r.status === 200 && r.json.refused !== true && !ans.includes('مش فاهم قصدك'), `legit «${question}» intent=${r.json.intent}`);
      }
      for (const question of forbidden[role]) {
        const r = await api('/api/assistant/ask', { method: 'POST', token: T[role], body: { question } });
        const ans = String(r.json.answer || '');
        counted(`assistant-${role}`, r.json.refused === true && !/\d{3,}/.test(ans.replace(/2027|2026|101/g, '')), `forbidden explicit «${question}» intent=${r.json.intent}`);
      }
    }
    console.log('QA0101 counted cases:', JSON.stringify(counts));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    closeDatabase();
    for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  }
});
