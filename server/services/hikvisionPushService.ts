import type { PunchInput } from './deviceAttendanceService.ts';

/**
 * Hikvision HTTP Listening push parser (Muhammad, 2027-01-02).
 *
 * The DS-K1T321EFWX-B terminal can push every event itself to an
 * HTTPS address (Network -> HTTP(S) -> HTTP Listening), so Kelany
 * no longer depends on a reception-PC sync program polling ISAPI.
 * Firmware sends the same AccessControllerEvent in one of three
 * envelopes depending on version/settings:
 *   - multipart/form-data with an `event_log` XML part (classic)
 *   - a bare XML EventNotificationAlert document
 *   - JSON ({ EventNotificationAlert: { AccessControllerEvent: … } }
 *     or a flat AccessControllerEvent object)
 * All three normalise to the PunchInput shape ingestDevicePunches
 * already dedupes/maps, so push and agent share one attendance path.
 * Non-person events (door, alarm, heartbeat) yield no punch.
 */

const GRANTED_MINORS = new Set([1, 38, 40, 43, 46, 54, 63, 66, 69, 72, 75, 77]);
const FAILED_MINORS = new Set([39, 41, 76]);
const MINOR_AUTH: Record<number, string> = {
  1: 'card', 40: 'card', 41: 'card',
  38: 'fingerprint', 39: 'fingerprint', 43: 'fingerprint', 46: 'fingerprint',
  54: 'fingerprint', 63: 'fingerprint', 66: 'fingerprint', 69: 'fingerprint', 72: 'fingerprint',
  75: 'face', 76: 'face', 77: 'face'
};

function authTypeOf(minor: number, verifyMode: string): string {
  if (MINOR_AUTH[minor]) return MINOR_AUTH[minor];
  const mode = verifyMode.toLowerCase();
  if (mode.includes('face')) return 'face';
  if (mode === 'fp' || mode.includes('finger') || mode.includes('fingerprint')) return 'fingerprint';
  if (mode.includes('card')) return 'card';
  if (mode.includes('pw') || mode.includes('pin') || mode.includes('password')) return 'pin';
  return '';
}

function parseEventTime(value: string): string {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/^\d{10,13}$/.test(raw)) {
    const n = Number(raw);
    const d = new Date(raw.length === 10 ? n * 1000 : n);
    return Number.isNaN(d.getTime()) ? '' : d.toISOString();
  }
  const normalised = raw.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/, '$1T$2');
  return Number.isNaN(Date.parse(normalised)) ? '' : new Date(normalised).toISOString();
}

function toPunch(fields: {
  major: number; minor: number; personId: string; time: string; verifyMode: string;
  eventType?: string; attendanceStatus?: string;
}): PunchInput | null {
  const personId = fields.personId.trim();
  const timestamp = parseEventTime(fields.time);
  const accessEvent = fields.major === 5
    || /accesscontrollerevent/i.test(fields.eventType || '')
    || /checkin|checkout/i.test(fields.attendanceStatus || '');
  if (!accessEvent || !personId || !timestamp) return null;
  const authType = authTypeOf(fields.minor, fields.verifyMode);
  const failed = FAILED_MINORS.has(fields.minor)
    || /fail|denied|reject/i.test(fields.attendanceStatus || '');
  const granted = !failed && (GRANTED_MINORS.has(fields.minor)
    || ['fingerprint', 'face', 'card', 'pin'].includes(authType)
    || /checkin|checkout/i.test(fields.attendanceStatus || ''));
  if (!granted && !failed) return null;
  return { personId, timestamp, authType, result: granted ? 'success' : 'failed' };
}

function xmlTag(xml: string, tag: string): string {
  const m = xml.match(new RegExp(`<(?:[A-Za-z0-9_-]+:)?${tag}(?:\\s[^>]*)?>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</(?:[A-Za-z0-9_-]+:)?${tag}>`, 'i'));
  return m ? m[1].replace(/<[^>]+>/g, '').trim() : '';
}

function firstXml(xml: string, tags: string[]): string {
  for (const tag of tags) { const v = xmlTag(xml, tag); if (v) return v; }
  return '';
}

function parseXmlEvents(xml: string): PunchInput[] {
  const out: PunchInput[] = [];
  // One alert per push in practice; split defensively if several.
  const alerts = xml.split(/<EventNotificationAlert[\s>]/i).slice(1);
  const chunks = alerts.length ? alerts : [xml];
  for (const chunk of chunks) {
    const punch = toPunch({
      major: Number(firstXml(chunk, ['majorEventType', 'major', 'eventMajorType', 'eventMajor'])),
      minor: Number(firstXml(chunk, ['subEventType', 'minor', 'eventMinorType', 'eventMinor'])),
      personId: firstXml(chunk, ['employeeNoString', 'employeeNo', 'employeeID', 'employeeId', 'personId', 'userId', 'userID']),
      time: firstXml(chunk, ['dateTime', 'time', 'eventTime', 'occurTime', 'attendanceTime']),
      verifyMode: firstXml(chunk, ['currentVerifyMode', 'verifyMode', 'verifyType', 'authType', 'label']),
      eventType: xmlTag(chunk, 'eventType'),
      attendanceStatus: xmlTag(chunk, 'attendanceStatus')
    });
    if (punch) out.push(punch);
  }
  return out;
}

function parseJsonEvents(value: unknown): PunchInput[] {
  const out: PunchInput[] = [];
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    const o = node as Record<string, unknown>;
    const aceRaw = o.AccessControllerEvent ?? o.accessControllerEvent ?? o.AcsEvent;
    if (typeof aceRaw === 'string') {
      const nested = parseHikvisionPushBody(aceRaw, aceRaw.trimStart().startsWith('<') ? 'application/xml' : 'application/json');
      out.push(...nested);
      return;
    }
    const ace = (aceRaw && typeof aceRaw === 'object') ? aceRaw as Record<string, unknown> : null;
    const src = ace || o;
    const personId = String(src.employeeNoString ?? src.employeeNo ?? src.employeeID ?? src.employeeId
      ?? src.personId ?? src.userId ?? src.userID ?? '').trim();
    if (personId) {
      const punch = toPunch({
        major: Number(src.majorEventType ?? src.major ?? src.eventMajorType ?? src.eventMajor ?? 5),
        minor: Number(src.subEventType ?? src.minor ?? src.eventMinorType ?? src.eventMinor ?? 0),
        personId,
        time: String(o.dateTime ?? o.time ?? o.eventTime ?? src.dateTime ?? src.time ?? src.eventTime ?? src.occurTime ?? src.attendanceTime ?? ''),
        verifyMode: String(src.currentVerifyMode ?? src.verifyMode ?? src.verifyType ?? src.authType ?? src.label ?? ''),
        eventType: String(o.eventType ?? src.eventType ?? ''),
        attendanceStatus: String(src.attendanceStatus ?? o.attendanceStatus ?? '')
      });
      if (punch) out.push(punch);
      return;
    }
    Object.values(o).forEach(visit);
  };
  visit(value);
  return out;
}

/**
 * Parse one raw HTTP Listening request body. `contentType` decides
 * the envelope; unknown shapes return [] (the caller still answers
 * 200 so the terminal does not retry a heartbeat forever).
 */
export function parseHikvisionPushBody(raw: string, contentType: string): PunchInput[] {
  const body = String(raw || '');
  if (!body.trim()) return [];
  const type = String(contentType || '').toLowerCase();
  if (type.includes('multipart/form-data')) {
    // Prefer the named event_log part; picture parts may contain
    // braces/markup-like binary and must not win the parse.
    const part = body.match(/name="event_log"[^]*?\r?\n\r?\n([\s\S]*?)(?:\r?\n--[^\r\n]*\r?\n|$)/i);
    const candidate = part ? part[1].trim() : body;
    if (candidate.includes('<')) {
      const xml = parseXmlEvents(candidate);
      if (xml.length) return xml;
    }
    const jsonAt = candidate.indexOf('{');
    if (jsonAt >= 0) {
      try { return parseJsonEvents(JSON.parse(candidate.slice(jsonAt, candidate.lastIndexOf('}') + 1))); } catch { return []; }
    }
    return [];
  }
  if (type.includes('json') || body.trimStart().startsWith('{')) {
    try { return parseJsonEvents(JSON.parse(body)); } catch { return []; }
  }
  if (body.includes('<')) return parseXmlEvents(body);
  return [];
}


const DIAGNOSTIC_FIELDS = [
  'EventNotificationAlert', 'AccessControllerEvent', 'eventType', 'eventState',
  'majorEventType', 'major', 'subEventType', 'minor', 'employeeNoString',
  'employeeNo', 'employeeID', 'personId', 'userId', 'currentVerifyMode',
  'verifyMode', 'verifyType', 'attendanceStatus', 'dateTime', 'time',
  'eventTime', 'occurTime', 'serialNo', 'cardReaderNo', 'doorNo', 'userType'
];

function safeDiagnosticValue(value: string): string {
  return String(value || '').replace(/[^A-Za-z0-9_.:+/-]/g, '').slice(0, 48);
}

/**
 * Safe structure diagnostic for an ignored push: field names and
 * classification values only. Never includes the secret, employee
 * number value, name, card number, network identifiers or picture.
 */
export function diagnoseHikvisionPushBody(raw: string, contentType: string): string {
  const body = String(raw || '');
  const type = String(contentType || '').toLowerCase();
  const kind = type.includes('multipart') ? 'multipart'
    : type.includes('json') || body.trimStart().startsWith('{') ? 'json'
    : body.includes('<') ? 'xml' : 'other';
  const fields = DIAGNOSTIC_FIELDS.filter((field) =>
    new RegExp(`["'<:]${field}["'>:\\s]`, 'i').test(body));
  const pick = (names: string[]): string => {
    for (const name of names) {
      const xml = xmlTag(body, name);
      if (xml) return safeDiagnosticValue(xml);
      const json = body.match(new RegExp(`"${name}"\\s*:\\s*"?([^",}]+)"?`, 'i'));
      if (json) return safeDiagnosticValue(json[1]);
    }
    return '-';
  };
  const employeePresent = /employeeNoString|employeeNo|employeeID|personId|userId/i.test(body)
    && Boolean(pick(['employeeNoString', 'employeeNo', 'employeeID', 'personId', 'userId']) !== '-');
  const time = pick(['dateTime', 'eventTime', 'occurTime', 'time']);
  return [
    `نوع=${kind}`,
    `حجم=${Buffer.byteLength(body, 'utf8')}`,
    `حقول=${fields.join(',') || '-'}`,
    `major=${pick(['majorEventType', 'major'])}`,
    `minor=${pick(['subEventType', 'minor'])}`,
    `eventType=${pick(['eventType'])}`,
    `verify=${pick(['currentVerifyMode', 'verifyMode', 'verifyType'])}`,
    `attendance=${pick(['attendanceStatus'])}`,
    `موظف=${employeePresent ? 'موجود' : 'غير موجود'}`,
    `وقت=${time}`
  ].join('؛ ').slice(0, 900);
}
