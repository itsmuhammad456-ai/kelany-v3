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
  if (mode.includes('fp') || mode.includes('finger')) return 'fingerprint';
  if (mode.includes('card')) return 'card';
  if (mode.includes('pw') || mode.includes('pin') || mode.includes('password')) return 'pin';
  return '';
}

function toPunch(fields: {
  major: number; minor: number; personId: string; time: string; verifyMode: string;
}): PunchInput | null {
  const personId = fields.personId.trim();
  const time = fields.time.trim().replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/, '$1T$2');
  if (fields.major !== 5 || !personId || !time || Number.isNaN(Date.parse(time))) return null;
  const authType = authTypeOf(fields.minor, fields.verifyMode);
  const failed = FAILED_MINORS.has(fields.minor);
  const granted = !failed && (GRANTED_MINORS.has(fields.minor)
    || ['fingerprint', 'face', 'card', 'pin'].includes(authType));
  if (!granted && !failed) return null;
  return {
    personId,
    timestamp: new Date(time).toISOString(),
    authType,
    result: granted ? 'success' : 'failed'
  };
}

function xmlTag(xml: string, tag: string): string {
  const m = xml.match(new RegExp(`<${tag}[^>]*>([^<]*)</${tag}>`, 'i'));
  return m ? m[1].trim() : '';
}

function parseXmlEvents(xml: string): PunchInput[] {
  const out: PunchInput[] = [];
  // One alert per push in practice; split defensively if several.
  const alerts = xml.split(/<EventNotificationAlert[\s>]/i).slice(1);
  const chunks = alerts.length ? alerts : [xml];
  for (const chunk of chunks) {
    const punch = toPunch({
      major: Number(xmlTag(chunk, 'majorEventType') || xmlTag(chunk, 'major')),
      minor: Number(xmlTag(chunk, 'subEventType') || xmlTag(chunk, 'minor')),
      personId: xmlTag(chunk, 'employeeNoString') || xmlTag(chunk, 'employeeNo'),
      time: xmlTag(chunk, 'dateTime') || xmlTag(chunk, 'time'),
      verifyMode: xmlTag(chunk, 'currentVerifyMode')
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
    const ace = (o.AccessControllerEvent && typeof o.AccessControllerEvent === 'object')
      ? o.AccessControllerEvent as Record<string, unknown> : null;
    const src = ace || o;
    const personId = String(src.employeeNoString ?? src.employeeNo ?? '').trim();
    if (personId) {
      const punch = toPunch({
        major: Number(src.majorEventType ?? src.major ?? 5),
        minor: Number(src.subEventType ?? src.minor ?? 0),
        personId,
        time: String(o.dateTime ?? src.dateTime ?? src.time ?? ''),
        verifyMode: String(src.currentVerifyMode ?? '')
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
    // Text parts only: the XML/JSON event part; picture parts are
    // binary and simply contain no AccessControllerEvent markup.
    const xmlAt = body.search(/<EventNotificationAlert[\s>]/i);
    if (xmlAt >= 0) return parseXmlEvents(body.slice(xmlAt));
    const jsonAt = body.indexOf('{');
    if (jsonAt >= 0) {
      try { return parseJsonEvents(JSON.parse(body.slice(jsonAt, body.lastIndexOf('}') + 1))); } catch { return []; }
    }
    return [];
  }
  if (type.includes('json') || body.trimStart().startsWith('{')) {
    try { return parseJsonEvents(JSON.parse(body)); } catch { return []; }
  }
  if (body.includes('<')) return parseXmlEvents(body);
  return [];
}
