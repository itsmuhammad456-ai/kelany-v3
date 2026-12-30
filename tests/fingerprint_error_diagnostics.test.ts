import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error plain JS agent module
import { arabicErrorMessage, diagnosticCode } from '../tools/hikvision-sync/sync.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const tray = fs.readFileSync(path.join(here, '..', 'tools', 'hikvision-sync', 'tray.ps1'), 'utf8');

test('live 2026-12-30.2 root cause: HTTPS/SDK names no longer erase the specific Fusha reason', () => {
  // The exact --once failure message shown after found data at
  // 192.168.1.147 contains HTTPS and SDK. The old sanitizer rejected
  // every Latin letter and replaced it with the generic screenshot.
  assert.match(tray, /latinProbe/);
  assert.match(tray, /HTTP\|HTTPS\|ISAPI\|ISUP\|SDK\|Node\|PowerShell/);
  assert.doesNotMatch(tray, /if \(\$clean -match '\[A-Za-z\]'\)/);
  assert.match(tray, /لم تكتمل مزامنة الاختبار بسبب تقطع الواي فاي[\s\S]{0,220}HTTPS وSDK 8000/);
});

test('every setup error starts rescue first and shows a short diagnostic code', () => {
  const body = tray.slice(tray.indexOf('function Set-SetupError'), tray.indexOf('function Ensure-PairTimer'));
  assert.ok(body.indexOf('Ensure-DaemonRescue') >= 0);
  assert.ok(body.indexOf('Ensure-DaemonRescue') < body.indexOf('SetupErrorLabel'));
  assert.match(body, /Get-DiagnosticCode/);
  assert.match(body, /رمز التشخيص/);
  assert.match(body, /Write-TechnicalDiagnostic/);
  assert.doesNotMatch(body, /حدث خطأ أثناء التثبيت\. اضغط/);
});

test('installer process failures are classified before they can bubble generic', () => {
  const body = tray.slice(tray.indexOf('function Invoke-NodeMode'), tray.indexOf('function New-TrayIcon'));
  assert.match(body, /Node غير مثبت/);
  assert.match(body, /sync\.mjs غير موجود/);
  assert.match(body, /ConvertTo-ArabicErrorMessage/);
  for (const phrase of ['المنفذ اللازم', 'جدار الحماية', 'سياسة تنفيذ PowerShell', 'مكتبة SDK', 'مكتبة مستقبل ISUP', 'قفل جهاز البصمة', 'بيانات غير مفهومة', 'مهمة المراقبة']) {
    assert.ok(tray.includes(phrase), phrase);
  }
});

test('sync failures each have a specific Fusha reason and diagnostic code', () => {
  const cases: Array<[any, RegExp, RegExp]> = [
    [Object.assign(new Error('missing'), { code: 'ENOENT' }), /ملف مطلوب/, /KFP-FILE-/],
    [Object.assign(new Error('denied'), { code: 'EACCES' }), /رفض نظام التشغيل/, /KFP-PERM-/],
    [Object.assign(new Error('busy'), { code: 'EBUSY' }), /قيد الاستخدام/, /KFP-LOCK-/],
    [Object.assign(new Error('full'), { code: 'ENOSPC' }), /مساحة كافية/, /KFP-DISK-/],
    [Object.assign(new Error('in use'), { code: 'EADDRINUSE' }), /المنفذ اللازم/, /KFP-PORT-/],
    [new Error('blocked by firewall'), /جدار الحماية/, /KFP-FIRE-/],
    [new Error('executionpolicy running scripts is disabled'), /PowerShell/, /KFP-PS-/],
    [new Error('DEVICE_SDK_MISSING HCNetSDK.dll not found'), /مكتبة SDK/, /KFP-SDK-/],
    [new Error('ISUP library missing HCEHomeCMS.dll'), /مكتبة مستقبل ISUP/, /KFP-ISUP-/],
    [Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }), /مهلة الاتصال/, /KFP-NET-/],
    [Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }), /رُفض الاتصال/, /KFP-NET-/],
    [Object.assign(new Error('unauthorized'), { status: 401 }), /رمز الجهاز/, /KFP-AUTH-/],
    [new SyntaxError('Unexpected token'), /بيانات غير مفهومة/, /KFP-DATA-/],
  ];
  for (const [err, message, code] of cases) {
    assert.match(arabicErrorMessage(err), message);
    assert.match(diagnosticCode(err, 'اختبار'), code);
    assert.doesNotMatch(arabicErrorMessage(err), /حدث خطأ أثناء التثبيت/);
  }
});
