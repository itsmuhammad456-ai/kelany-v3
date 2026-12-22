import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// QR attendance removed 2026-12-22 («هنشيل رمز qr من الاستقبال» +
// «من ملف موظفين»): fingerprint device + manager manual only.
// Historical QR events stay readable as «رمز الاستجابة».
const root = path.resolve(import.meta.dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

test('no QR attendance entry points in UI or routes', () => {
  for (const f of [
    'src/pages/HrEmployeesPage.tsx',
    'src/pages/HrAttendancePage.tsx',
    'src/pages/MyBoardPage.tsx',
    'src/pages/SettingsPage.tsx',
    'src/App.tsx',
    'server/routes/hrRoutes.ts',
    'server/routes/myBoardRoutes.ts'
  ]) {
    const s = read(f);
    assert.ok(!/qr-issue|qr-revoke|qr-card|checkin-link|attendance\/scan|geofence-attempts|board\/me\/check-|board\/check-in/.test(s), `${f} still exposes a QR/self check-in entry point`);
    assert.ok(!/رمز QR|بطاقة حضور QR|مسح حضور/.test(s), `${f} still shows QR attendance UI`);
  }
  assert.ok(!fs.existsSync(path.join(root, 'src/pages/CheckInPage.tsx')), 'public check-in page must be gone');
  assert.ok(!fs.existsSync(path.join(root, 'server/services/qrService.ts')), 'qrService must be gone');
  assert.ok(!fs.existsSync(path.join(root, 'server/services/geofenceService.ts')), 'geofenceService must be gone');
});

test('historical QR method label is Arabic رمز الاستجابة', () => {
  assert.ok(read('src/lib/hr.ts').includes("QR: 'رمز الاستجابة'"));
  assert.ok(read('server/routes/hrRoutes.ts').includes("QR: 'رمز الاستجابة'"));
});

test('migration 061 drops scan/geofence permissions, keeps history tables', () => {
  const mig = read('server/db/migrations/061_remove_qr_attendance.ts');
  assert.ok(mig.includes('hr.attendance.scan'));
  assert.ok(!/DROP TABLE|DELETE FROM attendance_events|DELETE FROM qr_tokens/.test(mig), 'history must be kept');
  const pg = read('server/db/migrations-pg/schema-o.sql');
  assert.ok(pg.includes('hr.attendance.scan'));
  assert.ok(!/DROP TABLE|DELETE FROM attendance_events|DELETE FROM qr_tokens/.test(pg));
});
