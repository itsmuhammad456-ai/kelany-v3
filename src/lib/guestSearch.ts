/**
 * Guest search normalization (audit fix 2026-12-20).
 *
 * Reception types names the way they sound, not the way they were
 * stored: ة vs ه, ي vs ى, أ/إ/آ vs ا, ؤ/ئ, diacritics, Eastern Arabic
 * digits (٠–٩) in ID/phone, and phone numbers with +20 vs leading 0.
 * Both the query and the stored values pass through the same
 * normalization before comparing, so any spelling finds the guest.
 * Matching is a literal substring test — `%` and `_` typed by the user
 * are plain characters, never LIKE wildcards.
 */

/** Eastern Arabic (٠-٩) and Persian (۰-۹) digits → Western digits. */
export function toWesternDigits(s: string): string {
  return String(s || '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

/**
 * Canonical form for Arabic/Latin search text: lowercase, Western
 * digits, diacritics + tatweel stripped, letter variants folded
 * (ة→ه، ى→ي، أإآٱ→ا، ؤ→و، ئ→ي), whitespace collapsed.
 */
export function normalizeSearchText(s: string): string {
  return toWesternDigits(String(s || ''))
    .toLowerCase()
    .replace(/[ً-ٰٟ]/g, '') // tanween/harakat/shadda/sukun + superscript alef
    .replace(/ـ/g, '') // tatweel
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Digits only (Western), for ID / phone comparison. */
export function digitsOnly(s: string): string {
  return toWesternDigits(String(s || '')).replace(/\D/g, '');
}

/**
 * Canonical Egyptian phone digits: +20 / 0020 / 20-prefixed numbers
 * fold to the local 0-prefixed form, so «+201012345678»,
 * «00201012345678» and «01012345678» all compare equal. Non-Egyptian
 * numbers keep their raw digits.
 */
export function canonicalPhoneDigits(s: string): string {
  const d = digitsOnly(s);
  if (d.startsWith('0020') && d.length > 4) return `0${d.slice(4)}`;
  if (d.startsWith('20') && d.length === 12) return `0${d.slice(2)}`;
  return d;
}

/** Escape LIKE wildcards — kept for any SQL LIKE caller; the guest
 * search itself matches literally in JS, so % and _ never widen it. */
export function escapeLike(s: string): string {
  return String(s || '').replace(/[\\%_]/g, (c) => `\\${c}`);
}

export interface SearchableGuest {
  guest_code?: string | null;
  full_name?: string | null;
  full_name_ar?: string | null;
  id_number?: string | null;
  phone?: string | null;
  email?: string | null;
}

/**
 * Does this guest match the receptionist's query? Name/code/email by
 * normalized substring; ID number and phone by digits (phone in
 * canonical +20/0 form, partial numbers included).
 */
export function matchesGuestSearch(guest: SearchableGuest, rawQuery: string): boolean {
  const q = normalizeSearchText(rawQuery);
  if (!q) return true;
  const textFields = [guest.full_name, guest.full_name_ar, guest.guest_code, guest.email];
  if (textFields.some((f) => f && normalizeSearchText(f).includes(q))) return true;
  const qDigits = digitsOnly(rawQuery);
  if (qDigits.length >= 3) {
    if (guest.id_number && digitsOnly(guest.id_number).includes(qDigits)) return true;
    if (guest.phone) {
      const phoneCanon = canonicalPhoneDigits(guest.phone);
      const qCanon = canonicalPhoneDigits(rawQuery);
      if (phoneCanon.includes(qCanon) || digitsOnly(guest.phone).includes(qDigits)) return true;
    }
    // A guest code typed with Eastern digits (GST-٠٠١) still matches.
    if (guest.guest_code && digitsOnly(guest.guest_code) && digitsOnly(guest.guest_code).includes(qDigits) && /gst/i.test(rawQuery)) return true;
  }
  return false;
}
