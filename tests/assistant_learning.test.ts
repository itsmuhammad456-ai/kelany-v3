import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { getDb as getAsyncDb } from '../server/db/database.ts';
import { detectIntent } from '../server/services/assistantService.ts';
import { todayInPropertyTimezone } from '../server/services/collectionService.ts';
import { formatDateISO } from '../server/utils/crypto.ts';

/**
 * AI assistant learning from corrections — acceptance tests (wave-3 item 21).
 *
 * The assistant REMEMBERS what the user teaches it in chat and applies
 * it in later answers — but a correction NEVER rewrites a live money
 * figure (a money dispute is a flag for the manager only).
 *
 * - ALIAS: «غرفة 101 اسمها الغرفة الذهبية» — later «الغرفة الذهبية
 *   فاضية؟» is answered as «غرفة 101 فاضية؟» with a provenance note
 *   («حسب ما قلتلي قبل كده»). Re-teaching the same label SUPERSEDES
 *   the old row.
 * - INTERPRETATION: «لما أقول الإيراد قصدي إيراد البوفيه» — later
 *   «الإيراد كام؟» routes to the buffet sales answer.
 * - MONEY_DISPUTE: «لا، الإيراد مش 5000، الصح 7000» — stored as a
 *   flag; later money answers keep the LIVE figure and carry a
 *   dispute note («فيه تصحيح مسجل على الإيراد — الرقم المدّعى:
 *   7,000.00»).
 * - OTHER: «غرفة 101 مش دبل دي تريبل» — recorded; the room type is
 *   NOT changed from chat.
 * - LIST: «إيه التصحيحات اللي قلتها؟» — manager (accounting.view)
 *   sees every row; anyone else sees only their own rows. The list
 *   shows structured fields only, never raw text.
 * - A correction with no substance («لا» alone, «الصح إيه؟», «فيه
 *   حاجة غلط؟») is NOT a correction and falls through to the normal
 *   router. A salary correction («لا، مرتب أحمد 9500») is never
 *   recorded as a dispute and never stores the figure.
 *
 * Privacy: no salary ever appears (seed salaries asserted absent —
 * strictly, including 7,800, which no learning answer may show), no
 * national ID number, dates are day + month labels only.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-learn-${Date.now()}-${bootN}.db`);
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

async function ask(api: ReturnType<typeof makeApi>, token: string, question: string, lastAnswer?: string) {
  const res = await api('/api/assistant/ask', {
    method: 'POST',
    token,
    body: { question, lastAnswer }
  });
  assert.equal(res.status, 200, `ask should succeed: ${res.text}`);
  return res.json!;
}

/** Strict: no national ID, no salary word/figure — including 7,800
 * (the seed's biggest booking total, which no learning answer may
 * show, unlike the digest where it legitimately appears). */
function assertNoPiiOrSalary(answer: string) {
  assert.doesNotMatch(answer, /\d{14}/, `answer must not contain a national ID number: ${answer}`);
  assert.doesNotMatch(answer, /مرتب|راتب|صافي الراتب/, `answer must not mention salaries: ${answer}`);
  assert.doesNotMatch(answer, /9,?500|8,?500|7,?500|7,?800/, `answer must not contain a seed salary figure: ${answer}`);
}

function seedIds() {
  const db = getDb();
  const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
  const accountId = (code: string) =>
    Number((db.prepare('SELECT id FROM chart_of_accounts WHERE code = ? AND property_id = ?').get(code, pid) as { id: number }).id);
  const userId = (username: string) =>
    Number((db.prepare('SELECT id FROM users WHERE username = ? AND property_id = ?').get(username, pid) as { id: number }).id);
  const cashBoxId = (code: string) =>
    Number((db.prepare('SELECT id FROM cash_boxes WHERE code = ? AND property_id = ?').get(code, pid) as { id: number }).id);
  return { db, pid, accountId, userId, cashBoxId };
}

type Ids = ReturnType<typeof seedIds>;

/** Balanced POSTED revenue journal (debit cash 1101 / credit 4101). */
let jeSeq = 0;
function plantJournal(ids: Ids, date: string, revenue: number) {
  const { db, pid, accountId, userId } = ids;
  jeSeq += 1;
  const je = db
    .prepare(
      `INSERT INTO journal_entries (property_id, entry_number, entry_date, source_module, reference_number, description, status, total_debit, total_credit, created_by, approved_by)
       VALUES (?, ?, ?, 'ACCOUNTING', 'TEST', 'قيد اختبار تعلم', 'POSTED', ?, ?, ?, ?)`
    )
    .run(pid, `JE-LRN-${jeSeq}`, date, revenue, revenue, userId('admin'), userId('acc_manager'));
  const jeId = Number(je.lastInsertRowid);
  db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, ?, 0, ?)').run(
    jeId,
    accountId('1101'),
    revenue,
    'نقد اختبار'
  );
  db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, 0, ?, ?)').run(
    jeId,
    accountId('4101'),
    revenue,
    'إيراد اختبار'
  );
}

function plantBuffet(ids: Ids, date: string, total: number) {
  const { db, pid } = ids;
  db.prepare(
    `INSERT INTO pos_orders (property_id, order_number, order_type, subtotal, total_amount, payment_status, created_at)
     VALUES (?, ?, 'WALK_IN', ?, ?, 'PAID_DIRECT', ?)`
  ).run(pid, `POS-LRN-${Date.now()}`, total, total, `${date} 12:00:00`);
}

function correctionRows(ids: Ids) {
  return ids.db
    .prepare('SELECT kind, subject, from_text, to_text, claimed_value, status FROM assistant_corrections WHERE property_id = ? ORDER BY id')
    .all(ids.pid) as {
    kind: string;
    subject: string;
    from_text: string;
    to_text: string;
    claimed_value: number | null;
    status: string;
  }[];
}

// ---------------------------------------------------------------- detection

test('detection: teaching shapes, disputes and list fire; bare markers do not', () => {
  const alias = detectIntent('غرفة 101 اسمها الغرفة الذهبية');
  assert.equal(alias.intent, 'learn_correction');
  assert.equal(alias.learnKind, 'ALIAS');
  assert.equal(alias.learnSubject, '101');
  assert.equal(alias.learnFrom, 'الغرفه الذهبيه');
  assert.equal(alias.learnTo, 'غرفه 101');

  const aliasRev = detectIntent('الغرفة الذهبية دي غرفة 101');
  assert.equal(aliasRev.intent, 'learn_correction');
  assert.equal(aliasRev.learnKind, 'ALIAS');
  assert.equal(aliasRev.learnSubject, '101');

  const dish = detectIntent('طبق شاي حليب اسمه الشاي الملكي');
  assert.equal(dish.intent, 'learn_correction');
  assert.equal(dish.learnKind, 'ALIAS');
  assert.equal(dish.learnAliasTarget, 'dish');
  assert.equal(dish.learnSubject, 'شاي حليب');
  assert.equal(dish.learnFrom, 'الشاي الملكي');

  const interp = detectIntent('لما أقول الإيراد قصدي إيراد البوفيه');
  assert.equal(interp.intent, 'learn_correction');
  assert.equal(interp.learnKind, 'INTERPRETATION');
  assert.equal(interp.learnFrom, 'الايراد');
  assert.equal(interp.learnTo, 'ايراد البوفيه');

  const dispute = detectIntent('لا، الإيراد مش 5000، الصح 7000');
  assert.equal(dispute.intent, 'learn_correction');
  assert.equal(dispute.learnKind, 'MONEY_DISPUTE');
  assert.equal(dispute.learnSubject, 'ايراد');
  assert.equal(dispute.learnClaimed, 7000);

  const other = detectIntent('غرفة 101 مش دبل دي تريبل');
  assert.equal(other.intent, 'learn_correction');
  assert.equal(other.learnKind, 'OTHER');
  assert.equal(other.learnSubject, 'غرفه 101');

  assert.equal(detectIntent('إيه التصحيحات اللي قلتها؟').intent, 'learn_list');
  assert.equal(detectIntent('علمتك إيه؟').intent, 'learn_list');

  // Bare markers with no substance fall through — never a correction.
  assert.notEqual(detectIntent('لا، مش عايز أحجز').intent, 'learn_correction');
  assert.notEqual(detectIntent('الصح إيه؟').intent, 'learn_correction');
  assert.notEqual(detectIntent('فيه حاجة غلط؟').intent, 'learn_correction');
  assert.notEqual(detectIntent('إيرادات الشهر ده كام؟').intent, 'learn_correction');
  // A salary correction is never a money dispute.
  const salary = detectIntent('لا، مرتب أحمد 9500');
  assert.notEqual(salary.intent, 'learn_correction');
});

// ---------------------------------------------------------------- scenario A: room alias

test('scenario A: room alias is taught, then applied with provenance', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'admin');
    const ids = seedIds();

    const teach = await ask(api, token, 'غرفة 103 اسمها الغرفة الذهبية');
    assert.equal(teach.intent, 'learn_correction');
    assert.match(String(teach.answer), /الغرفه الذهبيه.*غرفة 103/);
    assertNoPiiOrSalary(String(teach.answer));
    const rows = correctionRows(ids);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, 'ALIAS');
    assert.equal(rows[0].subject, '103');
    assert.equal(rows[0].from_text, 'الغرفه الذهبيه');
    assert.equal(rows[0].to_text, 'غرفه 103');
    assert.equal(rows[0].status, 'ACTIVE');

    const applied = await ask(api, token, 'الغرفة الذهبية فاضية يوم 20؟');
    assert.equal(applied.intent, 'availability');
    assert.match(String(applied.answer), /غرفة 103 متاحة/);
    assert.match(String(applied.answer), /حسب ما علمتني قبل كده/);
    assertNoPiiOrSalary(String(applied.answer));
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- scenario B: dish alias

test('scenario B: dish alias is taught, then the dish cost uses it', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'admin');
    const ids = seedIds();

    const teach = await ask(api, token, 'طبق شاي حليب اسمه الشاي الملكي');
    assert.equal(teach.intent, 'learn_correction');
    assert.match(String(teach.answer), /الشاي الملكي.*شاي حليب/);
    const rows = correctionRows(ids);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, 'ALIAS');
    assert.equal(rows[0].to_text, 'شاي حليب');

    const cost = await ask(api, token, 'تكلفة الشاي الملكي كام؟');
    assert.equal(cost.intent, 'dish_cost');
    assert.match(String(cost.answer), /16\.00/);
    assert.match(String(cost.answer), /حسب ما علمتني قبل كده/);
    assertNoPiiOrSalary(String(cost.answer));
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- scenario C: interpretation

test('scenario C: interpretation changes routing only after it is taught', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'admin');
    const ids = seedIds();
    const today = await todayInPropertyTimezone(getAsyncDb(), ids.pid);
    plantBuffet(ids, today, 450);

    const before = await ask(api, token, 'الإيراد كام؟');
    assert.notEqual(before.intent, 'fb_sales_today');

    const teach = await ask(api, token, 'لما أقول الإيراد قصدي إيراد البوفيه');
    assert.equal(teach.intent, 'learn_correction');
    assert.match(String(teach.answer), /لما تقول «الايراد» قصدك «ايراد البوفيه»/);
    const rows = correctionRows(ids);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, 'INTERPRETATION');
    assert.equal(rows[0].from_text, 'الايراد');
    assert.equal(rows[0].to_text, 'ايراد البوفيه');

    const after = await ask(api, token, 'الإيراد كام؟');
    assert.equal(after.intent, 'fb_sales_today');
    assert.match(String(after.answer), /450\.00/);
    assert.match(String(after.answer), /حسب ما علمتني قبل كده/);
    assertNoPiiOrSalary(String(after.answer));
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- scenario D: money dispute

test('scenario D: money dispute never changes the live figure, only notes it', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'admin');
    const ids = seedIds();
    const today = await todayInPropertyTimezone(getAsyncDb(), ids.pid);
    plantJournal(ids, today, 10000);

    const before = await ask(api, token, 'إيرادات الشهر ده كام؟');
    assert.equal(before.intent, 'money_pnl_detail');
    assert.match(String(before.answer), /10,000\.00/);
    assert.doesNotMatch(String(before.answer), /تصحيح مسجل/);

    const dispute = await ask(api, token, 'لا، الإيراد مش 5000، الصح 7000');
    assert.equal(dispute.intent, 'learn_correction');
    assert.match(String(dispute.answer), /7,000\.00/);
    assert.match(String(dispute.answer), /متنازع عليها/);
    const rows = correctionRows(ids);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, 'MONEY_DISPUTE');
    assert.equal(rows[0].subject, 'ايراد');
    assert.equal(rows[0].claimed_value, 7000);

    const after = await ask(api, token, 'إيرادات الشهر ده كام؟');
    assert.equal(after.intent, 'money_pnl_detail');
    // The LIVE figure is unchanged (10,000.00) — the claimed 7,000.00
    // appears only inside the dispute note, after the ⚠ marker.
    const [main, note] = String(after.answer).split('⚠');
    assert.match(main, /10,000\.00/);
    assert.doesNotMatch(main, /7,000\.00/);
    assert.ok(note, 'a dispute note must be attached');
    assert.match(note, /تصحيح مسجل/);
    assert.match(note, /7,000\.00/);
    assertNoPiiOrSalary(String(after.answer));
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- scenario E: list scoping

test('scenario E: list shows manager everything, reception only their own; empty list is honest', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgrTok = await loginAs(api, 'admin');
    const recTok = await loginAs(api, 'reception');
    const ids = seedIds();

    const emptyMgr = await ask(api, mgrTok, 'إيه التصحيحات اللي قلتها؟');
    assert.equal(emptyMgr.intent, 'learn_list');
    assert.match(String(emptyMgr.answer), /مفيش حاجة متعلمة لسه/);
    const emptyRec = await ask(api, recTok, 'إيه التصحيحات اللي قلتها؟');
    assert.match(String(emptyRec.answer), /مفيش اقتراحات تعليم مسجلة باسمك لسه/);

    await ask(api, mgrTok, 'غرفة 103 اسمها الغرفة الذهبية');
    await ask(api, mgrTok, 'لا، الإيراد مش 5000، الصح 7000');
    const recTeach = await ask(api, recTok, 'غرفة 204 اسمها غرفة الاستقبال');
    // Governed learning (093): an employee teaches as a PENDING
    // proposal only — never applied until a manager approves.
    assert.match(String(recTeach.answer), /اقتراحًا للمدير/);

    const mgrList = await ask(api, mgrTok, 'إيه التصحيحات اللي قلتها؟');
    assert.equal(mgrList.intent, 'learn_list');
    assert.match(String(mgrList.answer), /الغرفه الذهبيه/);
    assert.match(String(mgrList.answer), /تصحيح متنازع عليه/);
    assert.match(String(mgrList.answer), /7,000\.00/);
    assert.match(String(mgrList.answer), /غرفه الاستقبال/);
    assertNoPiiOrSalary(String(mgrList.answer));

    const recList = await ask(api, recTok, 'إيه التصحيحات اللي قلتها؟');
    assert.equal(recList.intent, 'learn_list');
    assert.match(String(recList.answer), /اقتراحات التعليم بتاعتك/);
    assert.match(String(recList.answer), /بانتظار اعتماد المدير/);
    assert.match(String(recList.answer), /غرفه الاستقبال/);
    assert.doesNotMatch(String(recList.answer), /الغرفه الذهبيه/);
    assert.doesNotMatch(String(recList.answer), /7,000\.00/);
    assert.doesNotMatch(String(recList.answer), /تصحيح متنازع عليه/);
    assertNoPiiOrSalary(String(recList.answer));
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- scenario F: supersede

test('scenario F: re-teaching a label supersedes the old mapping', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'admin');
    const ids = seedIds();

    await ask(api, token, 'غرفة 103 اسمها الغرفة الذهبية');
    await ask(api, token, 'غرفة 104 اسمها الغرفة الذهبية');

    const rows = correctionRows(ids);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].status, 'SUPERSEDED');
    assert.equal(rows[0].to_text, 'غرفه 103');
    assert.equal(rows[1].status, 'ACTIVE');
    assert.equal(rows[1].to_text, 'غرفه 104');

    const applied = await ask(api, token, 'الغرفة الذهبية فاضية يوم 20؟');
    assert.equal(applied.intent, 'availability');
    assert.match(String(applied.answer), /غرفة 104 متاحة/);
    assert.match(String(applied.answer), /حسب ما علمتني قبل كده/);
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- scenario G: invalid room

test('scenario G: teaching an alias for a room that does not exist stores nothing', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'admin');
    const ids = seedIds();

    const teach = await ask(api, token, 'غرفة 999 اسمها الغرفة الوهمية');
    assert.equal(teach.intent, 'learn_correction');
    assert.match(String(teach.answer), /مش لاقي غرفة برقم 999/);
    assert.equal(correctionRows(ids).length, 0);

    const list = await ask(api, token, 'إيه التصحيحات اللي قلتها؟');
    assert.match(String(list.answer), /مفيش حاجة متعلمة لسه/);
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- scenario H: OTHER correction

test('scenario H: a room-type correction is recorded but never changes system data', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'admin');
    const ids = seedIds();
    const typeBefore = (
      ids.db
        .prepare(
          `SELECT rt.name_ar AS t FROM rooms r JOIN room_types rt ON rt.id = r.room_type_id
           WHERE r.room_number = '101' AND r.property_id = ?`
        )
        .get(ids.pid) as { t: string }
    ).t;

    const corr = await ask(api, token, 'غرفة 101 مش دبل دي تريبل');
    assert.equal(corr.intent, 'learn_correction');
    assert.match(String(corr.answer), /سجلت ملاحظتك/);
    const rows = correctionRows(ids);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, 'OTHER');
    assert.equal(rows[0].subject, 'غرفه 101');

    const typeAfter = (
      ids.db
        .prepare(
          `SELECT rt.name_ar AS t FROM rooms r JOIN room_types rt ON rt.id = r.room_type_id
           WHERE r.room_number = '101' AND r.property_id = ?`
        )
        .get(ids.pid) as { t: string }
    ).t;
    assert.equal(typeAfter, typeBefore);

    const list = await ask(api, token, 'إيه التصحيحات اللي قلتها؟');
    assert.match(String(list.answer), /\[ملاحظة\] «غرفه 101»/);
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- scenario I: lastAnswer stored

test('scenario I: the corrected answer is stored with the correction', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'admin');
    const ids = seedIds();

    const first = await ask(api, token, 'إيرادات الشهر ده كام؟');
    const dispute = await ask(api, token, 'لا، الإيراد مش 5000، الصح 7000', String(first.answer));
    assert.equal(dispute.intent, 'learn_correction');
    const stored = ids.db
      .prepare('SELECT original_answer FROM assistant_corrections WHERE property_id = ? ORDER BY id DESC LIMIT 1')
      .get(ids.pid) as { original_answer: string };
    assert.equal(stored.original_answer, String(first.answer));
    assertNoPiiOrSalary(String(dispute.answer));
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- scenario J: salary correction

test('scenario J: a salary correction is never recorded as a dispute', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'admin');
    const ids = seedIds();

    const res = await ask(api, token, 'لا، مرتب أحمد 9500');
    assert.notEqual(res.intent, 'learn_correction');
    assert.doesNotMatch(String(res.answer), /9,?500/);
    assert.equal(correctionRows(ids).length, 0);
    assertNoPiiOrSalary(String(res.answer));
  } finally {
    await close();
  }
});
