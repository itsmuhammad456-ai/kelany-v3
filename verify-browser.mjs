// Browser verification for item 19 (audit log entity/action filters).
// Live server :3122 (scratch seeded DB, fresh build, 25 synthetic audit
// rows: 12 BOOKING/STAY_CHECKED_IN, 5 STAY/STAY_CHECKED_OUT,
// 4 PAYMENT/PAYMENT_RECORDED, 4 USER/USER_CREATED).
// Checks at 1366x768 and 1920x1080: filter dropdowns list real values,
// entity filter narrows, action filter narrows, combined narrows to 0,
// text search finds one row, pagination pages, clear restores all, and
// the audit card itself has no internal scroll (pagination replaces it).
// NOTE: the Admin page as a whole scrolls (users + roles editor above the
// audit card) — pre-existing, not part of this item; only the audit card
// is asserted scroll-free.
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:3122';
const SHOTS = '/home/hatch/workspace/program-items/item-19-audit-filters/shots';
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(SHOTS, { recursive: true });

const browser = await chromium.launch({ executablePath: '/home/hatch/pwtest/chrome-linux64/chrome', args: ['--no-sandbox'] });

async function loginAs(page, username) {
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.evaluate(() => localStorage.clear());
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await sleep(800);
  await page.fill('input:not([type="password"])', username);
  await page.fill('input[type="password"]', 'Kelany@2026');
  await page.click('button[type="submit"]');
  await page.waitForSelector('text=إلى أين نبدأ اليوم؟', { timeout: 30000 });
  await sleep(1200);
}

const clickText = async (page, text) => page.evaluate((t) => {
  const els = [...document.querySelectorAll('button, a, [role="button"], div')].filter((e) => (e.textContent || '').trim() === t || ((e.textContent || '').trim().startsWith(t) && e.children.length < 4 && e.offsetParent !== null));
  const visible = els.filter((e) => e.offsetParent !== null);
  if (visible.length === 0) return false;
  visible[visible.length - 1].click();
  return true;
}, text);

// The audit card: the rounded-xl card that contains the entity filter
// select (precise anchor — text search would match ancestor divs).
const cardSelector = 'select[aria-label="فلتر حسب الكيان"]';

const auditCardText = async (page) => page.evaluate(() => {
  const card = document.querySelector('select[aria-label="فلتر حسب الكيان"]')?.closest('div.rounded-xl.border');
  return card ? (card.innerText || '') : '';
});

const auditCardScroll = async (page) => page.evaluate(() => {
  const card = document.querySelector('select[aria-label="فلتر حسب الكيان"]')?.closest('div.rounded-xl.border');
  if (!card) return { sh: -1, ch: -1, sw: -1, cw: -1 };
  return { sh: card.scrollHeight, ch: card.clientHeight, sw: card.scrollWidth, cw: card.clientWidth };
});

// Audit rows are the direct children of the divide-y list inside the card.
const countRows = async (page) => page.evaluate(() => {
  const card = document.querySelector('select[aria-label="فلتر حسب الكيان"]')?.closest('div.rounded-xl.border');
  const list = card?.querySelector('.divide-y');
  return list ? list.children.length : -1;
});

// Ground truth total straight from the API (logins write LOGIN audit rows,
// so the total grows as the script logs in — never hard-code it).
const apiTotal = async (page) => page.evaluate(async () => {
  const tok = localStorage.getItem('kelany_hms_token');
  const r = await fetch('/api/admin/audit-logs?pageSize=1', { headers: tok ? { Authorization: `Bearer ${tok}` } : {} });
  const j = await r.json();
  return j.total;
});

async function runAt(width, height, tag) {
  const page = await browser.newPage({ viewport: { width, height } });
  await loginAs(page, 'admin');
  const clicked = await clickText(page, 'الإدارة والأمان');
  check(`${tag}: home card 'الإدارة والأمان' clickable`, clicked);
  await page.waitForSelector('text=سجل التدقيق (Audit Log)', { timeout: 30000 });
  await sleep(1500);

  // Filters present with real values.
  const entityOpts = await page.$$eval('select[aria-label="فلتر حسب الكيان"] option', (opts) => opts.map((o) => o.value));
  check(`${tag}: entity dropdown offers real values`, entityOpts.includes('BOOKING') && entityOpts.includes('STAY') && entityOpts.includes('PAYMENT') && entityOpts.includes('USER'), JSON.stringify(entityOpts));
  const actionOpts = await page.$$eval('select[aria-label="فلتر حسب العملية"] option', (opts) => opts.map((o) => o.value));
  check(`${tag}: action dropdown offers real values`, actionOpts.includes('STAY_CHECKED_IN') && actionOpts.includes('STAY_CHECKED_OUT') && actionOpts.includes('PAYMENT_RECORDED') && actionOpts.includes('USER_CREATED'), JSON.stringify(actionOpts));
  check(`${tag}: search input present`, (await page.$('input[aria-label="بحث في سجل التدقيق"]')) !== null);

  const total = await apiTotal(page);
  let text = await auditCardText(page);
  check(`${tag}: unfiltered total matches the API (${total} entries)`, text.includes(`${total} إدخال`), text.split('\n').slice(0, 3).join(' | '));
  check(`${tag}: page 1 shows 10 rows`, (await countRows(page)) === 10, `rows=${await countRows(page)}`);
  await page.screenshot({ path: `${SHOTS}/audit-${tag}.png` });

  // Entity filter narrows server-side.
  await page.selectOption('select[aria-label="فلتر حسب الكيان"]', 'BOOKING');
  await sleep(1200);
  text = await auditCardText(page);
  check(`${tag}: entity BOOKING narrows to 12`, text.includes('12 إدخال'), text.split('\n').slice(0, 3).join(' | '));
  check(`${tag}: BOOKING rows all BOOKING`, !text.includes('VIS19-ST-') && !text.includes('VIS19-PAY-') && text.includes('VIS19-BK-'));

  // Combined entity + action narrows to 0.
  await page.selectOption('select[aria-label="فلتر حسب العملية"]', 'STAY_CHECKED_OUT');
  await sleep(1200);
  text = await auditCardText(page);
  check(`${tag}: BOOKING + STAY_CHECKED_OUT narrows to 0`, text.includes('0 إدخال') && text.includes('لا توجد إدخالات مطابقة'));

  // Clear, then action filter alone.
  await clickText(page, 'مسح الفلاتر');
  await sleep(1200);
  await page.selectOption('select[aria-label="فلتر حسب العملية"]', 'STAY_CHECKED_OUT');
  await sleep(1200);
  text = await auditCardText(page);
  check(`${tag}: action STAY_CHECKED_OUT alone narrows to 5`, text.includes('5 إدخال'), text.split('\n').slice(0, 3).join(' | '));

  // Text search finds one row.
  await clickText(page, 'مسح الفلاتر');
  await sleep(1200);
  await page.fill('input[aria-label="بحث في سجل التدقيق"]', 'VIS19-PAY-02');
  await page.click('button:has-text("بحث")');
  await sleep(1200);
  text = await auditCardText(page);
  check(`${tag}: search VIS19-PAY-02 finds exactly 1`, text.includes('1 إدخال') && text.includes('VIS19-PAY-02') && !text.includes('VIS19-PAY-01'));

  // Pagination: clear, go to page 2, first row differs from page 1.
  await clickText(page, 'مسح الفلاتر');
  await sleep(1200);
  const firstRow = async () => page.evaluate(() => {
    const list = document.querySelector('select[aria-label="فلتر حسب الكيان"]')?.closest('div.rounded-xl.border')?.querySelector('.divide-y');
    return list?.children[0]?.textContent || '';
  });
  const row1 = await firstRow();
  await page.evaluate(() => {
    const btns = [...document.querySelectorAll('button')].filter((b) => b.textContent?.trim() === '2' && b.offsetParent);
    btns[btns.length - 1]?.click();
  });
  await sleep(1200);
  const row2 = await firstRow();
  check(`${tag}: pagination page 2 first row differs from page 1`, row1 !== '' && row2 !== '' && row1 !== row2, `p1: ${row1.slice(0, 60)} | p2: ${row2.slice(0, 60)}`);
  await page.screenshot({ path: `${SHOTS}/audit-page2-${tag}.png` });

  // The audit card itself has no internal scroll.
  const sc = await auditCardScroll(page);
  check(`${tag}: audit card no internal vertical scroll (sh ${sc.sh} <= ch ${sc.ch})`, sc.sh <= sc.ch + 1, JSON.stringify(sc));
  check(`${tag}: audit card no horizontal overflow (sw ${sc.sw} <= cw ${sc.cw})`, sc.sw <= sc.cw + 1, JSON.stringify(sc));
  await page.close();
}

await runAt(1366, 768, '1366');
await runAt(1920, 1080, '1920');
await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? ` — FAILURES: ${failed.map((f) => f.name).join('; ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
