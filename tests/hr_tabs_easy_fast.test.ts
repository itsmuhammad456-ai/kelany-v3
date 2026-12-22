import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { HELP } from '../src/lib/helpTexts.ts';

const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('every «!» explanation says purpose + main action + example, in Arabic', () => {
  for (const [key, text] of Object.entries(HELP)) {
    assert.match(text, /أهم إجراء/, key);
    assert.match(text, /مثال:/, key);
    assert.match(text, /[\u0600-\u06FF]/, key);
  }
  // All employee tabs covered.
  for (const k of ['hrOverview','hrEmployees','hrAttendance','hrToday','hrMatrix','hrRisks','hrMonth','hrLeaves','hrExtra','hrBulk','hrDevices','hrAdvances','hrPayroll','hrPolicies','roles','users'] as const) {
    assert.ok(HELP[k], k);
  }
});

test('attendance page opens with one request; sub-tab data is lazy', () => {
  const src = read('src/pages/HrAttendancePage.tsx');
  const init = src.slice(src.indexOf('Fast open: ONE request'), src.indexOf('const ensureLoaded'));
  assert.match(init, /loadToday\(\)/);
  assert.doesNotMatch(init, /loadLeaves\(\)|loadExtraShifts\(\)|loadEmployees\(\)/);
  assert.match(src, /openSubTab/);
  assert.match(src, /HelpTip text=\{SUBTAB_HELP\[k\]\}/);
  // Pending badges come with the today response.
  const svc = read('server/services/attendanceService.ts');
  assert.match(svc, /pending: \{ leaves:/);
});

test('employees/advances pages do not fetch dropdown lists on open', () => {
  const emp = read('src/pages/HrEmployeesPage.tsx');
  assert.doesNotMatch(emp.slice(emp.indexOf('const load = async'), emp.indexOf('useEffect(() => { load(); }')), /admin\/users/);
  assert.match(emp, /ensureUsers/);
  const adv = read('src/pages/HrAdvancesPage.tsx');
  assert.doesNotMatch(adv.slice(adv.indexOf('const load = async'), adv.indexOf('useEffect(() => { load(); }')), /hr\/employees/);
  assert.match(adv, /ensureEmployees/);
});

test('HR pages show instant skeleton + «!» help beside the title', () => {
  for (const p of ['HrEmployeesPage','HrAttendancePage','HrAdvancesPage','HrPayrollPage','RolesPage']) {
    const src = read(`src/pages/${p}.tsx`);
    assert.match(src, /PageSkeleton/, p);
    assert.match(src, /HelpTip/, p);
  }
});
