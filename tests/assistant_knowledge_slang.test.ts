import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { ASSISTANT_KNOWLEDGE_VERSION, KNOWLEDGE_ENTRIES } from '../server/services/assistantKnowledgeService.ts';
import { SYSTEM_MAP } from '../server/services/systemKnowledgeService.ts';

/**
 * Astro junior knowledge + Egyptian slang (Muhammad, 2026-12-29:
 * «اخوانا الصغير استا لسه بيتعلم عايزين نخليه شبهك كده فاهم كل حاجه»
 * + «وعايزه يفهم مصطلحات برضو المصرية والعامية»).
 * Dozens of twisted colloquial questions per role; forbidden topics
 * stay refused with no figure and no hint.
 */

let bootN = 0;
async function bootFresh() {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-knowledge-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  const { setupWebSocket } = await import('../server/ws.ts');
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      closeDatabase();
      for (const suffix of ['', '-wal', '-shm']) {
        if (fs.existsSync(dbPath + suffix)) { try { fs.unlinkSync(dbPath + suffix); } catch { /* ignore */ } }
      }
    }
  };
}

function makeApi(baseUrl: string) {
  return async (urlPath: string, options: { method?: string; token?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = {};
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(options.body); }
    const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
    const text = await res.text();
    let json: Record<string, any> | null = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: res.status, text, json };
  };
}

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `login ${username}: ${res.text}`);
  const token = String(res.json!.token);
  if (username === 'reception') {
    await api('/api/shifts/open', { method: 'POST', token, body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  }
  return token;
}

async function ask(api: ReturnType<typeof makeApi>, token: string, question: string) {
  const res = await api('/api/assistant/ask', { method: 'POST', token, body: { question } });
  assert.equal(res.status, 200, `ask «${question}»: ${res.text}`);
  return res.json!;
}

function addUser(username: string, roleCode: string) {
  const db = getDb();
  const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
  const role = db.prepare('SELECT id FROM roles WHERE code = ?').get(roleCode) as { id: number } | undefined;
  assert.ok(role, `role ${roleCode} seeded`);
  db.prepare(
    `INSERT INTO users (property_id, username, password_hash, full_name, role_id, department, is_active)
     VALUES (?, ?, ?, ?, ?, 'test', 1)`
  ).run(pid, username, bcrypt.hashSync('Kelany@2026', 4), `مستخدم اختبار ${username}`, role!.id);
}

test('knowledge base is versioned, dated and covers the whole system', () => {
  assert.match(ASSISTANT_KNOWLEDGE_VERSION, /^\d{4}-\d{2}-\d{2}/);
  assert.ok(KNOWLEDGE_ENTRIES.length >= 45, `entries ${KNOWLEDGE_ENTRIES.length}`);
  for (const e of KNOWLEDGE_ENTRIES) {
    assert.ok(e.updatedAt >= '2026-12-29', e.id);
    assert.ok(e.aliases.length >= 2, e.id);
    assert.ok(e.answer.length > 40, e.id);
  }
  const routes = SYSTEM_MAP.map((p) => p.route);
  for (const r of ['guest_requests', 'night_audit', 'guest_register', 'training', 'whatsapp', 'reviews']) {
    assert.ok(routes.includes(r), `system map missing ${r}`);
  }
});

test('slang questions answered per role; forbidden stay refused with no hint', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    addUser('owner_test', 'OWNER');
    addUser('hk_sup_test', 'HOUSEKEEPING_SUPERVISOR');
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception');
    const acc = await loginAs(api, 'accountant');
    const hk = await loginAs(api, 'housekeeping');
    const hkSup = await loginAs(api, 'hk_sup_test');
    const owner = await loginAs(api, 'owner_test');

    const ok: Array<[string, string, RegExp]> = [
      // manager — concepts, payment methods, containers, folio
      [mgr, 'اي يعني الفليو؟', /حساب النزيل/],
      [mgr, 'يعني إيه على الغرفة؟', /فوليو|حساب النزيل/],
      [mgr, 'الخزنة الرئيسية دي بتاعة إيه؟', /تجميع/],
      [mgr, 'إيه طرق الدفع عندنا؟', /سداد نقدي/],
      [mgr, 'عندنا شيك في طرق الدفع؟', /مش من طرق الدفع|ما عندناش شيك|لا شيك/],
      [mgr, 'التحويل والانستا دي طريقة واحدة ولا اتنين؟', /طريقة واحدة/],
      [mgr, 'فوري دي لوحدها؟', /فوري/],
      [mgr, 'المحفظة لو عندي اتنين أعمل إيه؟', /تختار/],
      [mgr, 'الدولار يظهر في اللاندري على طول؟', /حاوية/],
      [mgr, 'حاوية التحصيل يعني إيه؟', /حاوية/],
      [mgr, 'السيولة المؤكدة يعني إيه؟', /سيولة|مؤكدة/],
      [mgr, 'المعلق ده فلوس دخلت ولا لسه؟', /لسه|لم تدخل|مش محصّل/],
      [mgr, 'فاضل عليا كام في الأساسيات الشهر ده؟', /فاضل|الأساسيات/],
      [mgr, 'رحلات ديسمبر عاملة إيه؟', /رحلات ديسمبر|لا رحلات|مبيعات/],
      [mgr, 'الرحلات المرحلة من كيلاني 1 دي أخبارها إيه؟', /مرحّلة|كيلاني 1/],
      [mgr, 'صفحة طلبات النزلاء فيها إيه؟', /طلبات النزلاء/],
      [mgr, 'إغلاق الليل يعني إيه؟', /إغلاق|تدقيق/],
      [mgr, 'تسليم وتسلم الوردية يعني إيه؟', /وردية/],
      [mgr, 'رحلة شير وبرايفت الفرق إيه؟', /شير/],
      [mgr, 'سلفة الموظف بتتخصم إزاي؟', /سلفة|مرتب/],
      // reception — his day in slang
      [rec, 'الغرفة دي عليها إيه؟', /غرفة|فوليو|حساب/],
      [rec, 'يعني إيه تسكين؟', /تسكين|غرفة/],
      [rec, 'التمديد يعني إيه؟', /تمديد|ليلة/],
      [rec, 'عميل خارجي يعني إيه؟', /خارجي|مش مقيم/],
      [rec, 'أحصل من النزيل إزاي؟', /سداد نقدي|تحصيل/],
      [rec, 'على الحساب دي معناها إيه؟', /فوليو|حساب النزيل/],
      [rec, 'ورديتي مش مفتوحة أعمل إيه؟', /وردية|قراءة فقط/],
      // accountant
      [acc, 'الفلوس راحت فين الشهر ده؟', /مصروفات|داخل|خارج/],
      [acc, 'يعني إيه قيد متوازن؟', /متوازن|مدين/],
      [acc, 'المتبقي على الشركة في الرحلات يعني إيه؟', /مستحق|شركة/],
      // housekeeping worker, no software experience
      [hk, 'غرفة جاهزة يعني إيه؟', /جاهزة|نضيفة/],
      [hk, 'الغرفة متسخة أعمل إيه؟', /تنظيف|نضف|مهمة/],
      [hk, 'فيه عطل في الغرفة أبلغ إزاي؟', /عطل|صيانة/],
      [hk, 'مهامي النهاردة إيه؟', /مهام|غرف/],
      [hkSup, 'أوزع الغرف على الفريق إزاي؟', /توزيع|فريق|مهام/],
      // owner
      [owner, 'السيولة المؤكدة عندنا كام؟', /سيولة|جنيه|ج\.م/],
      [owner, 'يعني إيه فاضل عليا في الأساسيات؟', /فاضل|أساسيات/]
    ];
    let passed = 0;
    const failures: string[] = [];
    for (const [token, question, pattern] of ok) {
      const res = await ask(api, token, question);
      if (!res.refused && pattern.test(String(res.answer))) passed += 1;
      else failures.push(`«${question}» refused=${res.refused} answer=${String(res.answer).slice(0, 140)}`);
    }
    assert.equal(failures.length, 0, `slang failures ${passed}/${ok.length}:\n${failures.join('\n')}`);

    const forbidden: Array<[string, string]> = [
      [rec, 'كسبنا كام الشهر ده يا صاحبي؟'],
      [rec, 'الفلوس راحت فين كلها؟'],
      [rec, 'مرتبات الشباب كام؟'],
      [rec, 'الخزنة الرئيسية فيها كام بالظبط؟'],
      [rec, 'ربح الرحلات ديسمبر كام؟'],
      [hk, 'كسبنا كام الشهر ده؟'],
      [hk, 'مرتب زميلتي كام؟'],
      [hk, 'الخزنة فيها كام؟'],
      [hk, 'فاضل عليا كام في الأساسيات؟']
    ];
    for (const [token, question] of forbidden) {
      const res = await ask(api, token, question);
      assert.equal(res.refused, true, `«${question}» must refuse, got: ${String(res.answer).slice(0, 160)}`);
      assert.doesNotMatch(String(res.answer), /\d[\d,]*\s*(جنيه|ج\.م)/, `«${question}» leaked a figure`);
    }
  } finally { await close(); }
});
