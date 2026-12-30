import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error plain JS agent module
import { isHikvisionResponse, isDigestAuthChallenge, classifyNetworkError, probeDevice, findDeviceOnLanDetailed, appendDeviceDiagnostic } from '../tools/hikvision-sync/sync.mjs';

/**
 * Live 2026-12-29 evening: SADP on the reception PC saw the
 * DS-K1T321EFWX-B Active/Verified at 192.168.1.162 (SDK 8000,
 * HTTP 80) and Muhammad reset its password there, yet setup said
 * the device did not answer and never showed the password box.
 * A Digest challenge is proof of reachability, not absence.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const tray = fs.readFileSync(path.join(here, '..', 'tools', 'hikvision-sync', 'tray.ps1'), 'utf8');
const sync = fs.readFileSync(path.join(here, '..', 'tools', 'hikvision-sync', 'sync.mjs'), 'utf8');

function response(status: number, body = '', headers: Record<string, string> = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => lower[k.toLowerCase()] || '' },
    text: async () => body
  };
}

const digest = {
  'www-authenticate': 'Digest realm="IP Camera", nonce="abc123", qop="auth", algorithm=MD5',
  server: 'App-webs/'
};
const openPorts = async (_host: string, port: number) => ({ host: _host, port, open: true, kind: 'open', code: '' });
const cfg = { deviceIp: '192.168.1.162', deviceUser: 'admin', devicePass: 'old-saved-pass' };

test('real DS-K1T fingerprint: IP Camera realm, App-webs, userCheck are Hikvision', () => {
  const headers = { get: (k: string) => (digest as Record<string, string>)[k.toLowerCase()] || '' };
  assert.equal(isDigestAuthChallenge(401, headers), true);
  assert.equal(isHikvisionResponse(401, headers, '<userCheck><statusValue>401</statusValue></userCheck>'), true);
  assert.equal(isHikvisionResponse(401, { get: () => '' }, 'Document Error: Unauthorized'), true);
  assert.equal(classifyNetworkError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })), 'refused');
  assert.equal(classifyNetworkError(Object.assign(new Error('x'), { code: 'ETIMEDOUT' })), 'timeout');
});

test('401 Digest then wrong saved password = auth immediately, AcsEvent never tried', async () => {
  const calls: string[] = [];
  const fetchImpl = async (url: string, init: any = {}) => {
    calls.push(`${init.method || 'GET'} ${url} auth=${Boolean(init.headers?.Authorization)}`);
    return response(401, '<userCheck/>', digest);
  };
  const result = await probeDevice(cfg, { fetchImpl, tcpProbeImpl: openPorts, timeoutMs: 1000 });
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'auth');
  assert.equal(result.ip, '192.168.1.162');
  assert.match(result.messageAr, /يستجيب على الشبكة وطلب المصادقة/);
  assert.match(result.messageAr, /كلمة السر الجديدة/);
  assert.ok(!calls.some((c) => c.includes('AcsEvent')), calls.join('\n'));
});

test('correct password proves deviceInfo AND AcsEvent before ok', async () => {
  const calls: string[] = [];
  const fetchImpl = async (url: string, init: any = {}) => {
    calls.push(url);
    if (!init.headers?.Authorization) return response(401, '<userCheck/>', digest);
    if (url.includes('deviceInfo')) return response(200, '<DeviceInfo><model>DS-K1T321EFWX-B</model></DeviceInfo>');
    return response(200, JSON.stringify({ AcsEvent: { InfoList: [] } }));
  };
  const result = await probeDevice({ ...cfg, devicePass: 'new-pass' }, { fetchImpl, tcpProbeImpl: openPorts });
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'ok');
  assert.equal(result.model, 'DS-K1T321EFWX-B');
  assert.ok(calls.some((c) => c.includes('/ISAPI/AccessControl/AcsEvent?format=json')));
});

test('SDK 8000 open + HTTP 80 refused = http-closed, not auth and not absent', async () => {
  const tcpProbeImpl = async (_host: string, port: number) => ({
    host: _host, port, open: port === 8000, kind: port === 8000 ? 'open' : 'refused', code: port === 8000 ? '' : 'ECONNREFUSED'
  });
  const fetchImpl = async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
  const result = await probeDevice(cfg, { fetchImpl, tcpProbeImpl });
  assert.equal(result.kind, 'http-closed');
  assert.match(result.messageAr, /8000 مفتوح/);
  assert.match(result.messageAr, /ليست هذه كلمة سر غير صحيحة/);
});

test('timeout is timeout; HTTP path error is http, neither asks password', async () => {
  const timeoutFetch = async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ETIMEDOUT' } }); };
  const timeoutPorts = async (_host: string, port: number) => ({ host: _host, port, open: false, kind: 'timeout', code: 'ETIMEDOUT' });
  assert.equal((await probeDevice(cfg, { fetchImpl: timeoutFetch, tcpProbeImpl: timeoutPorts })).kind, 'timeout');

  const httpFetch = async () => response(404, 'not found', { server: 'App-webs/' });
  const httpResult = await probeDevice(cfg, { fetchImpl: httpFetch, tcpProbeImpl: openPorts });
  assert.equal(httpResult.kind, 'http');
  assert.equal(httpResult.httpStatus, 404);
});

test('LAN scan returns authHost for Digest terminal rejecting saved password', async () => {
  const fetchImpl = async (url: string) => {
    if (url.includes('192.168.1.162')) return response(401, '<userCheck/>', digest);
    throw Object.assign(new Error('refused'), { cause: { code: 'ECONNREFUSED' } });
  };
  const result = await findDeviceOnLanDetailed(
    { ...cfg, deviceIp: '192.168.1.60' },
    { hosts: ['192.168.1.1', '192.168.1.162'], fetchImpl, concurrency: 1, timeoutMs: 100 }
  );
  assert.equal(result.found, '');
  assert.equal(result.authHost, '192.168.1.162');
  assert.equal(result.diagnostics.digestChallenges, 1);
});

test('diagnostic log is Arabic and carries no password or token', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-diag-'));
  const logPath = path.join(dir, 'device-diagnostics.log');
  appendDeviceDiagnostic(logPath, {
    kind: 'auth', ip: '192.168.1.162', httpStatus: 401,
    uri: '/ISAPI/System/deviceInfo',
    ports: [{ port: 80, open: true, kind: 'open' }, { port: 8000, open: true, kind: 'open' }],
    messageAr: 'الجهاز بيرد وطلب مصادقة'
  });
  const text = fs.readFileSync(logPath, 'utf8');
  assert.match(text, /النتيجة=auth/);
  assert.match(text, /80:مفتوح/);
  assert.doesNotMatch(text, /old-saved-pass|kdev_|Authorization/);
});

test('tray prompts password on auth marker before any LAN scan', () => {
  assert.match(tray, /2026-12-30\.4/);
  assert.match(sync, /2026-12-30\.4/);
  assert.match(tray, /--test-device/);
  assert.match(tray, /@@DEVICE@@/);
  assert.match(tray, /DEVICE_AUTH_HOST=/);
  const body = tray.slice(tray.indexOf('function Test-DeviceAndFinish'), tray.indexOf('function Poll-Pairing'));
  assert.ok(body.indexOf("kind -eq 'auth'") < body.indexOf('--find-device'));
  assert.match(body, /Show-DevicePasswordPrompt/);
  assert.doesNotMatch(body, /الجهاز مش بيرد على عنوانه المحفوظ/);
});


test('HTTP timeout falls back to HTTPS automatically', async () => {
  const calls: string[] = [];
  const fetchImpl = async (url: string, init: any = {}) => {
    calls.push(url);
    if (url.startsWith('http://')) {
      throw Object.assign(new Error('fetch failed'), { cause: { code: 'ETIMEDOUT' } });
    }
    if (!init.headers?.Authorization) return response(401, '<userCheck/>', digest);
    if (url.includes('deviceInfo')) return response(200, '<DeviceInfo><model>DS-K1T321EFWX-B</model></DeviceInfo>');
    return response(200, JSON.stringify({ AcsEvent: { InfoList: [] } }));
  };
  const result = await probeDevice({ ...cfg, devicePass: 'new-pass' }, { fetchImpl, tcpProbeImpl: openPorts });
  assert.equal(result.ok, true);
  assert.equal(result.transport, 'https');
  assert.equal(result.port, 443);
  assert.ok(calls.some((u) => u.startsWith('https://192.168.1.162/ISAPI/AccessControl/AcsEvent')));
});

test('HTTP+HTTPS closed falls back to SDK 8000 AcsEvent', async () => {
  const fetchImpl = async () => {
    throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  };
  const sdkCalls: string[] = [];
  const sdkBridgeImpl = async (_cfg: any, requests: any[]) => {
    sdkCalls.push(`${requests[0].method} ${requests[0].uri}`);
    return {
      ok: true,
      results: [{
        ok: true,
        body: requests[0].uri.includes('deviceInfo')
          ? '<DeviceInfo><model>DS-K1T321EFWX-B</model></DeviceInfo>'
          : JSON.stringify({ AcsEvent: { InfoList: [] } })
      }]
    };
  };
  const result = await probeDevice(cfg, { fetchImpl, tcpProbeImpl: openPorts, sdkBridgeImpl });
  assert.equal(result.ok, true);
  assert.equal(result.transport, 'sdk');
  assert.equal(result.port, 8000);
  assert.ok(sdkCalls.some((c) => c.includes('POST /ISAPI/AccessControl/AcsEvent?format=json')));
});

test('SDK login password refusal is auth, not unreachable', async () => {
  const fetchImpl = async () => {
    throw Object.assign(new Error('fetch failed'), { cause: { code: 'ETIMEDOUT' } });
  };
  const sdkBridgeImpl = async () => ({ ok: false, stage: 'login', errorCode: 1, statusText: 'password error' });
  const result = await probeDevice(cfg, { fetchImpl, tcpProbeImpl: openPorts, sdkBridgeImpl });
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'auth');
  assert.equal(result.transport, 'sdk');
  assert.match(result.messageAr, /منفذ SDK 8000/);
  assert.match(result.messageAr, /كلمة السر الجديدة/);
});

test('tray installs SDK bridge and auto-retries after one HTTP-enable step', () => {
  assert.match(tray, /sdk-bridge\.ps1/);
  assert.match(tray, /الإعدادات، ثم النظام، ثم الأمان/);
  assert.match(tray, /فعّل خدمة الويب/);
  assert.match(tray, /DeviceAutoRetryTimer[\s\S]{0,300}15000|15000[\s\S]{0,300}DeviceAutoRetryTimer/);
  assert.match(sync, /deviceHealthError/);
  assert.match(sync, /PAIRING_ONLY/);
});

test('moved DHCP address: silent saved IP returns at once for LAN discovery', async () => {
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    throw Object.assign(new Error('fetch failed'), { cause: { code: 'ETIMEDOUT' } });
  };
  const silentPorts = async (_host: string, port: number) => ({
    host: _host, port, open: false, kind: 'timeout', code: 'ETIMEDOUT'
  });
  const result = await probeDevice(
    { ...cfg, deviceIp: '192.168.1.147' },
    { fetchImpl, tcpProbeImpl: silentPorts, timeoutMs: 1000 }
  );
  assert.equal(result.kind, 'timeout');
  assert.equal(fetchCalls, 0, 'no HTTP/HTTPS timeout ladder on a silent old address');
  assert.match(result.messageAr, /192\.168\.1\.147/);
  assert.match(result.messageAr, /سيبحث المثبّت عنه تلقائيًا/);
  assert.match(result.messageAr, /يستبدل العنوان القديم/);
});

test('LAN discovery adopts the verified new address after DHCP move', async () => {
  const fetchImpl = async (url: string, init: any = {}) => {
    if (!url.includes('192.168.1.53')) {
      throw Object.assign(new Error('refused'), { cause: { code: 'ECONNREFUSED' } });
    }
    if (!init.headers?.Authorization) return response(401, '<userCheck/>', digest);
    return response(200, JSON.stringify({ AcsEvent: { InfoList: [] } }));
  };
  const result = await findDeviceOnLanDetailed(
    { ...cfg, deviceIp: '192.168.1.147', devicePass: 'saved-pass' },
    { hosts: ['192.168.1.147', '192.168.1.53'], fetchImpl, concurrency: 1, timeoutMs: 100 }
  );
  assert.equal(result.found, '192.168.1.53');
  assert.equal(result.authHost, '');
});

test('daemon scans after first unreachable cycle, not after three long cycles', () => {
  assert.match(sync, /unreachableCount >= 1 && Date\.now\(\) - lastLanScanAt > 120000/);
  assert.doesNotMatch(sync, /unreachableCount >= 3 && Date\.now\(\) - lastLanScanAt > 600000/);
  assert.match(sync, /cfg\.deviceIp = found;\s+updateEnvIp\(path\.join\(configDir, '\.env'\), found\)/);
});
