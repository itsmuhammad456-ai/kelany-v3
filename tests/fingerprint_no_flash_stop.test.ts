import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, '..', 'tools', 'hikvision-sync');
const read = (n: string) => fs.readFileSync(path.join(dir, n), 'utf8');
const tray = read('tray.ps1'); const setup = read('setup.ps1'); const bat = read('setup.bat');
const sync = read('sync.mjs'); const launcher = read('hidden-launcher.vbs');
const stop = read('stop-sync.ps1'); const stopBat = read('stop-sync.bat');

test('no blue console flash: background launches go through wscript, no per-minute watchdog', () => {
  assert.match(launcher, /shell\.Run command, 0, False/);
  assert.match(bat, /wscript\.exe.*hidden-launcher\.vbs/);
  assert.match(setup, /wscript\.exe/);
  assert.match(tray, /\$shortcut\.TargetPath = \$wscriptPath/);
  assert.match(tray, /New-ScheduledTaskAction -Execute \$wscriptPath/);
  assert.doesNotMatch(tray, /RepetitionInterval/);
  assert.match(tray, /Unregister-ScheduledTask -TaskName \(\$TaskName \+ ' - مراقبة'\)/);
  assert.match(tray, /-RestartCount 3/);
  assert.match(tray, /RestartInterval \(New-TimeSpan -Minutes 5\)/);
  assert.match(sync, /windowsHide: true/);
});

test('restart cap and backoff, safe stop without deleting data', () => {
  assert.match(tray, /SyncRestartCount -lt 5/);
  assert.match(tray, /@\(30, 60, 120, 240, 300\)/);
  assert.match(sync, /maxRestarts \?\? 5/);
  assert.match(stop, /stop\.flag/);
  assert.match(stop, /Disable-ScheduledTask/);
  assert.match(stop, /لم تُحذف أي بيانات/);
  assert.doesNotMatch(stop, /Remove-Item.*\.env|Unregister-ScheduledTask/);
  assert.match(stopBat, /wscript\.exe.*stop-sync\.ps1/);
  assert.match(tray, /إيقاف فوري دون حذف البيانات/);
  assert.match(tray, /StopFlagPath.*exit 0/);
});
