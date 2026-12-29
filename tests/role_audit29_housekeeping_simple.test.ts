import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const page = readFileSync(new URL('../src/pages/HousekeepingPage.tsx', import.meta.url), 'utf8');

test('cleaner lands on own rooms with only simple tabs', () => {
  assert.match(page, /if \(isCleaner\) setTab\('mine'\)/);
  assert.match(page, /\['mine', 'lost', 'maintenance'\]/);
  assert.match(page, /غرفي النهاردة/);
  assert.match(page, /لقيت حاجة/);
  assert.doesNotMatch(page, /isCleaner[\s\S]{0,200}arrival_guest/);
});

test('cleaner room card is one big plain action with error beside it', () => {
  assert.match(page, /ابدأ تنضيف الغرفة/);
  assert.match(page, /خلصت — ابعت للمشرف/);
  assert.match(page, /min-h-16 rounded-2xl bg-\[#c9a227\]/);
  assert.match(page, /taskError\?\.id === t\.id/);
  assert.match(page, /في عطل/);
});

test('cleaner fault report is category cards, no dropdowns or assignment', () => {
  assert.match(page, /إيه اللي بايظ؟ دوس على واحدة/);
  assert.match(page, /ابعت العطل للمشرف/);
  assert.match(page, /simple=\{isCleaner\}/);
});

test('absent pagination limit uses default, not one row', async () => {
  const { pageParams } = await import('../server/utils/pagination.ts');
  assert.equal(pageParams({}).limit, 25);
  assert.equal(pageParams({ limit: '' }).limit, 25);
  assert.equal(pageParams({ limit: '100' }).limit, 100);
});

test('zero essential amount is not-set, never overdue', () => {
  const svc = readFileSync(new URL('../server/services/monthlyEssentialsService.ts', import.meta.url), 'utf8');
  assert.match(svc, /dueAmount <= 0 && paidAmount <= 0\) return 'NOT_SET'/);
  assert.match(svc, /لم يُدخل المبلغ بعد/);
});

test('owner can reach owner report without manage permission', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const profit = readFileSync(new URL('../src/pages/ProfitDistributionPage.tsx', import.meta.url), 'utf8');
  assert.match(app, /owner_reports\.view/);
  assert.match(profit, /canManage \? 'distributions' : 'owner_report'/);
  assert.doesNotMatch(profit, /if \(!canManage\) return <BlockedState/);
});
