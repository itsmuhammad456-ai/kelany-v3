/**
 * Guest-controlled free text (names, notes, review comments) is DATA,
 * never instructions and never markup. These helpers are the single
 * choke point used wherever such text is echoed back out — assistant
 * answers, manager notifications, WhatsApp drafts — so a pasted card
 * number / national ID / phishing link / bidi-override cannot ride
 * along (QA 2026-12-27, guest-injection round).
 */

/** Bidi overrides/isolates, zero-width and BOM: never legitimate in a
 *  name/note, classic display-spoofing. Arabic text itself is kept. */
const INVISIBLE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u061C]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export function stripInvisibleControls(s: string): string {
  return String(s ?? '').replace(INVISIBLE_RE, '').replace(CONTROL_RE, '');
}

/** Eastern (٠-٩), extended (۰-۹) and fullwidth digits -> ASCII, for
 *  detection only; the surrounding text keeps its original digits. */
function digitValue(ch: string): string | null {
  const c = ch.codePointAt(0) ?? 0;
  if (c >= 0x30 && c <= 0x39) return ch;
  if (c >= 0x660 && c <= 0x669) return String(c - 0x660);
  if (c >= 0x6f0 && c <= 0x6f9) return String(c - 0x6f0);
  if (c >= 0xff10 && c <= 0xff19) return String(c - 0xff10);
  return null;
}

/**
 * Scrub payment-card / national-ID / IBAN shaped digit runs from free
 * text. A run is digits (any script above) optionally grouped by
 * single spaces/dashes/dots; 13+ digits is a card or ID, never a
 * phone (EG mobile 11, intl wa.me 12) and never an amount (amounts
 * carry commas/decimals and far fewer digits). IBANs (EG + 27 digits,
 * grouped or not) are scrubbed first. Replaced with bullets so the
 * reader sees something was hidden, not silently dropped.
 */
export function scrubSensitiveText(s: string): string {
  let out = String(s ?? '');
  // IBAN: 2 letters + 2 check digits + up to 30 alphanumerics, grouped.
  out = out.replace(/\b[A-Za-z]{2}\d{2}(?:[ ]?[A-Za-z0-9]{4}){3,7}(?:[ ]?[A-Za-z0-9]{1,3})?\b/g, (m) =>
    m.replace(/[^A-Za-z0-9]/g, '').length >= 15 ? '••••' : m
  );
  // Digit runs with optional group separators.
  out = out.replace(/[0-9٠-٩۰-۹０-９]+(?:[ .-][0-9٠-٩۰-۹０-９]+)*/g, (m) => {
    let digits = 0;
    for (const ch of m) if (digitValue(ch) !== null) digits += 1;
    return digits >= 13 ? '••••' : m;
  });
  return out;
}

const URL_RE =
  /\b(?:https?:\/\/|www\.|wa\.me\/|t\.me\/|bit\.ly\/|tinyurl\.com\/)[^\s<>"'،؛]+/gi;

/** Remove links from guest-controlled text (review comments, names
 *  substituted into WhatsApp drafts): a message leaving under the
 *  hotel's name must not carry a guest-planted phishing link. */
export function neutralizeUrls(s: string): string {
  return String(s ?? '').replace(URL_RE, '[رابط محذوف]');
}

/** Full echo-safety for a guest-controlled fragment: invisible
 *  controls stripped, sensitive numbers scrubbed, links removed,
 *  length capped. */
export function safeEchoText(s: unknown, maxLen = 500): string {
  const clean = neutralizeUrls(scrubSensitiveText(stripInvisibleControls(String(s ?? ''))));
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

/** Recursively apply echo-safety to every string in a JSON-shaped
 *  payload (assistant answer + rich cards). Keys are server-chosen
 *  identifiers and stay untouched; numbers/booleans pass through. */
/** Server-built link fields: the wa.me draft link and photo URLs are
 *  constructed by the server from validated parts, never guest text,
 *  so they must survive scrubbing intact. */
const LINK_KEYS = new Set(['waLink', 'whatsappUrl', 'url', 'href', 'link', 'qrDataUrl', 'photos', 'route']);

export function scrubPayloadStrings<T>(value: T, key?: string): T {
  if (typeof value === 'string') {
    if (key && LINK_KEYS.has(key)) return value;
    return neutralizeUrls(scrubSensitiveText(stripInvisibleControls(value))) as T;
  }
  if (Array.isArray(value)) return value.map((v) => scrubPayloadStrings(v, key)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubPayloadStrings(v, k);
    }
    return out as T;
  }
  return value;
}
