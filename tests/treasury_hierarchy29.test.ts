import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import {
  ASSISTANT_KNOWLEDGE_VERSION,
  findKnowledge,
  knowledgeAllowed,
  matchKnowledge
} from '../server/services/assistantKnowledgeService.ts';

/**
 * Treasury hierarchy (Muhammad, 2026-12-29): the main treasury is a
 * mother — aggregate + display only; inside her the department
 * safes; each safe its containers by method+currency with portion
 * balances; a bank account carries its number, a wallet its number;
 * an extra choice only when several containers share method+currency;
 * a manager adds/stops safes and containers and links method+currency.
 * Astro junior learns the design in Egyptian/colloquial with the
 * permission boundary per role. Synthetic seed only.
 */

const cashPage = fs.readFileSync(path.resolve('src/pages/CashPage.tsx'), 'utf8');
const containersPage = fs.readFileSync(path.resolve('src/pages/ContainersPage.tsx'), 'utf8');

test('Cash page: mother is aggregate/display only, department safes inside her', () => {
  assert.match(cashPage, /الخزنة الرئيسية الأم — تجميع وعرض فقط/);
  assert.match(cashPage, /departmentBoxes = useMemo\(\(\) => boxes\.filter\(\(b\) => b\.code !== 'CB-MAIN'\)/);
  assert.match(cashPage, /sortedBoxes = useMemo\(\s*\(\) => \[\.\.\.departmentBoxes\]/);
  assert.match(cashPage, /جوّه الأم ← خزن الأقسام/);
  assert.match(cashPage, /خزن الأقسام جوّه الأم — اضغط خزنة القسم للشغل على حاوياتها/);
  // Mother cards are static display, never buttons opening money actions.
  assert.match(cashPage, /Mother = display only: her cards are not buttons/);
  assert.match(cashPage, /\{!isMainBox && popupContainers\.length > 0 && \(/);
  assert.match(cashPage, /كل إجراءات خزنة القسم جوّه نافذتها — الأم بلا أي إجراء/);
  // A container never lives in the mother; reconciliation never targets her.
  assert.match(cashPage, /الحاوية ما تسكنش فيها/);
  assert.match(cashPage, /\{activeDepartmentBoxes\.map\(\(b\) => \{/);
  assert.match(cashPage, /\{departmentBoxes\.map\(\(b\) => <option key=\{b\.id\} value=\{b\.id\}>\{b\.name_ar\}/);
});

test('Cash page: containers grouped by method+currency with portions and numbers', () => {
  assert.match(cashPage, /METHOD_AR\[c\.kind\] \|\| c\.kind\}\|\$\{c\.currency\}/);
  assert.match(cashPage, /حاويات الخزنة بطريقة\+عملة — الرقم الكبير حصة الخزنة دي/);
  assert.match(cashPage, /حصة الخزنة دي/);
  assert.match(cashPage, /رقم الحساب: /);
  assert.match(cashPage, /رقم المحفظة: /);
  assert.match(cashPage, /حساب البنك لازم برقمه/);
  assert.match(cashPage, /المحفظة لازم برقمها/);
  // Extra choice only when several share method+currency.
  assert.match(cashPage, /حاويات — اختيار إضافي عند التحصيل/);
  assert.match(cashPage, /حاوية واحدة — تتاخد تلقائيًا بلا اختيار إضافي/);
  assert.match(cashPage, /sameMethodCurrencyCount\(containerForm\.kind, containerForm\.currency, containerForm\.boxIds\)/);
});

test('Cash page: manager adds/stops a department safe and stops a container', () => {
  assert.match(cashPage, /خزنة قسم جديدة/);
  assert.match(cashPage, /parentBoxId: mainBox && mainBox\.currency === boxForm\.currency \? mainBox\.id : null/);
  assert.match(cashPage, /openingBalance: 0,/);
  assert.match(cashPage, /الخزنة نفسها ما فيهاش فلوس سايبة/);
  assert.match(cashPage, /apiFetch\(`\/api\/cash\/boxes\/\$\{boxAdmin\.id\}`, \{\s*method: 'PATCH'/);
  assert.match(cashPage, /تعديل \/ إيقاف الخزنة \(مدير\)/);
  assert.match(cashPage, /إيقاف خزنة برصيد غير صفر/);
  assert.match(cashPage, /apiFetch\(`\/api\/cash\/containers\/\$\{c\.id\}`, \{\s*method: 'PATCH'/);
  assert.match(cashPage, /إيقاف الحاوية \(مدير\)/);
});

test('Containers page: hierarchy, method+currency link, stop, no share-all', () => {
  assert.match(containersPage, /الخزنة الرئيسية الأم — تجميع وعرض فقط/);
  assert.match(containersPage, /الأم ← خزن الأقسام:/);
  assert.match(containersPage, /الطريقة \+ العملة/);
  assert.match(containersPage, /رقم الحساب \/ المحفظة/);
  assert.match(containersPage, /الحصص في خزن الأقسام/);
  assert.match(containersPage, /حصة عامة عند الأم/);
  assert.match(containersPage, /ربط طريقة\+عملة بقسم \(مدير\)/);
  assert.match(containersPage, /\/api\/payment-methods\/links/);
  assert.match(containersPage, /الاختيار الإضافي بيظهر بس عند تعدد الحاويات/);
  assert.match(containersPage, /doToggleActive/);
  // The old "share every container in every box" contradicts the
  // hierarchy (a container lives in its department safe) — gone.
  assert.doesNotMatch(containersPage, /share-all|اجعل كل الحاويات مشتركة/);
});

test('Astro knowledge: hierarchy in colloquial, permission boundary per role', () => {
  assert.equal(ASSISTANT_KNOWLEDGE_VERSION, '2026-12-30.1');
  for (const id of ['main_treasury', 'treasury_hierarchy', 'portion', 'extra_choice', 'bank_wallet_number', 'treasury_admin']) {
    assert.ok(findKnowledge(id), id);
  }
  assert.match(findKnowledge('main_treasury')!.answer, /أم تجميع وعرض فقط/);
  assert.match(findKnowledge('main_treasury')!.answer, /مفيش تحصيل ولا إيداع ولا سحب ولا جرد منها/);
  assert.match(findKnowledge('treasury_hierarchy')!.answer, /جوّاها خزن الأقسام/);
  assert.match(findKnowledge('treasury_hierarchy')!.answer, /بطريقة\+عملة وأرصدة حصصها/);
  assert.match(findKnowledge('portion')!.answer, /مجموع حصصها/);
  assert.match(findKnowledge('extra_choice')!.answer, /بس عند تعدد الحاويات لنفس الطريقة\+العملة/);
  assert.match(findKnowledge('bank_wallet_number')!.answer, /برقم الحساب البنكي/);
  assert.match(findKnowledge('treasury_admin')!.answer, /المدير بس هو اللي يضيف ويوقف ويربط/);

  const cases: Array<[string, string]> = [
    ['الخزنة الرئيسية دي بتاعة إيه؟', 'main_treasury'],
    ['يعني إيه الخزنة الأم؟', 'main_treasury'],
    ['أحصل على الرئيسية على طول؟', 'main_treasury'],
    ['خزن الأقسام يعني إيه؟', 'treasury_hierarchy'],
    ['حصة البوفيه من إنستاباي يعني إيه؟', 'portion'],
    ['ليه بيطلب أختار محفظة؟', 'extra_choice'],
    ['حساب البنك برقمه يعني إيه؟', 'bank_wallet_number'],
    ['أضيف خزنة قسم إزاي؟', 'treasury_admin'],
    ['أوقف حاوية إزاي؟', 'treasury_admin'],
    ['أربط طريقة بعملة إزاي؟', 'treasury_admin']
  ];
  for (const [q, id] of cases) assert.equal(matchKnowledge(q)?.id, id, q);

  const hierarchy = findKnowledge('treasury_hierarchy')!;
  const admin = findKnowledge('treasury_admin')!;
  const extra = findKnowledge('extra_choice')!;
  // Reception (cash.view + frontdesk) hears the concept and the
  // extra-choice rule, never how to add/stop/link.
  assert.equal(knowledgeAllowed(hierarchy, ['frontdesk.operate', 'payments.record'], false), true);
  assert.equal(knowledgeAllowed(extra, ['frontdesk.operate'], false), true);
  assert.equal(knowledgeAllowed(admin, ['frontdesk.operate', 'payments.record'], false), false);
  // Housekeeping hears none of the treasury design.
  assert.equal(knowledgeAllowed(hierarchy, ['housekeeping.view'], false), false);
  assert.equal(knowledgeAllowed(admin, ['housekeeping.view'], false), false);
  // Cash operator / settings admin / manager hear the admin design.
  assert.equal(knowledgeAllowed(admin, ['cash.operate'], false), true);
  assert.equal(knowledgeAllowed(admin, ['admin.settings'], false), true);
  assert.equal(knowledgeAllowed(admin, [], true), true);
});

// ---- API integration: the endpoints the pages call ----
const dbPath = path.resolve(`./data/kelany-treasury-hierarchy29-${Date.now()}.db`);
let server: http.Server;
let baseUrl: string;

async function api(urlPath: string, options: { method?: string; token?: string; body?: unknown } = {}) {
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
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  return { status: res.status, json };
}
async function login(u: string): Promise<string> {
  const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
  assert.equal(r.status, 200, `login ${u}: ${JSON.stringify(r.json)}`);
  return String(r.json.token);
}

test.before(async () => {
  const app = createApp({ dbPath, seed: true });
  server = http.createServer(app);
  const { setupWebSocket } = await import('../server/ws.ts');
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
test.after(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(dbPath + suffix)) try { fs.unlinkSync(dbPath + suffix); } catch { /* cleanup */ }
  }
});

test('manager adds a department safe inside the mother, a bank container with its number, links method+currency, stops both', async () => {
  const mgr = await login('manager');
  const boxesRes = await api('/api/cash/boxes', { token: mgr });
  assert.equal(boxesRes.status, 200, JSON.stringify(boxesRes.json));
  const main = boxesRes.json.boxes.find((b: any) => b.code === 'CB-MAIN');
  assert.ok(main, 'mother seeded');

  const safeRes = await api('/api/cash/boxes', {
    method: 'POST', token: mgr,
    body: {
      code: 'CB-ADMIN29', nameAr: 'خزنة الإدارة 29', nameEn: 'Admin Safe 29', kind: 'CASH',
      parentBoxId: main.id, department: 'ADMIN', departments: ['ADMIN'],
      provider: '', accountRef: '', currency: main.currency, openingBalance: 0
    }
  });
  assert.equal(safeRes.status, 201, JSON.stringify(safeRes.json));
  const safe = safeRes.json.box;
  assert.equal(Number(safe.parent_box_id), Number(main.id), 'department safe lives inside the mother');

  const contRes = await api('/api/cash/containers', {
    method: 'POST', token: mgr,
    body: {
      nameAr: 'حساب بنك الإدارة 29', nameEn: 'Admin Bank 29', kind: 'BANK', provider: '',
      accountRef: 'EG29-ACC-001', currency: main.currency, openingBalance: 0, boxIds: [safe.id], isShared: false
    }
  });
  assert.equal(contRes.status, 201, JSON.stringify(contRes.json));
  const container = contRes.json.container;
  assert.equal(container.account_ref, 'EG29-ACC-001', 'bank account carries its number');
  assert.ok(container.portions.some((pt: any) => Number(pt.box_id) === Number(safe.id)), 'portion sits in the department safe');

  // Link method+currency to a department (manager/admin.settings).
  const linkRes = await api('/api/payment-methods/links', {
    method: 'POST', token: mgr,
    body: { methodCode: 'BANK_INSTAPAY', department: 'FRONT_DESK', containerId: container.id, linked: true }
  });
  assert.equal(linkRes.status, 200, JSON.stringify(linkRes.json));
  const bankMethod = linkRes.json.methods.find((m: any) => m.code === 'BANK_INSTAPAY');
  assert.ok(bankMethod.containers.some((c: any) => Number(c.container_id ?? c.id) === Number(container.id)), `linked under bank/InstaPay method: ${JSON.stringify(bankMethod)}`);
  // Two EGP bank accounts now share method+currency -> extra choice.
  assert.ok((bankMethod.choices || []).some((c: any) => Number(c.container_id ?? c.id) === Number(container.id) && c.account_ref === 'EG29-ACC-001'),
    'extra choice appears only with several, told apart by account number');

  // Stop the container, then the safe (both zero balance).
  const stopCont = await api(`/api/cash/containers/${container.id}`, {
    method: 'PATCH', token: mgr, body: { isActive: false }
  });
  assert.equal(stopCont.status, 200, JSON.stringify(stopCont.json));
  assert.equal(Number(stopCont.json.container.is_active), 0);
  const stopSafe = await api(`/api/cash/boxes/${safe.id}`, {
    method: 'PATCH', token: mgr, body: { isActive: false }
  });
  assert.equal(stopSafe.status, 200, JSON.stringify(stopSafe.json));
  assert.equal(Number(stopSafe.json.box.is_active), 0);
});

test('Astro answers the hierarchy per role; admin design refused outside permission', async () => {
  const mgr = await login('manager');
  const rec = await login('reception');
  const hk = await login('housekeeping');
  const ask = async (token: string, question: string) => {
    const r = await api('/api/assistant/ask', { method: 'POST', token, body: { question } });
    assert.equal(r.status, 200, `ask «${question}»: ${JSON.stringify(r.json)}`);
    return r.json;
  };
  const mgrAns = await ask(mgr, 'أضيف خزنة قسم إزاي؟');
  assert.equal(mgrAns.refused, false, String(mgrAns.answer));
  assert.match(String(mgrAns.answer), /المدير بس/);
  const recConcept = await ask(rec, 'يعني إيه الخزنة الأم؟');
  assert.equal(recConcept.refused, false, String(recConcept.answer));
  assert.match(String(recConcept.answer), /تجميع وعرض فقط/);
  const recAdmin = await ask(rec, 'أضيف خزنة قسم إزاي؟');
  assert.equal(recAdmin.refused, true, String(recAdmin.answer));
  const hkAns = await ask(hk, 'خزن الأقسام يعني إيه؟');
  assert.equal(hkAns.refused, true, String(hkAns.answer));
});
