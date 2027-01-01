/**
 * QA0101 (perf): stored guest-search columns.
 *
 * Guest search used to run the Arabic-normalisation replace() chain
 * (~40 replaces) over 4 text columns plus 3 digit extractions for
 * EVERY guest on EVERY search — 114–366ms at 6,000 guests locally,
 * worse on the cloud DB. The normalised forms are now stored in
 * three columns maintained by database triggers (migration 103 +
 * PG twin schema-az.sql), so a search is a plain LIKE scan over
 * precomputed text. The expressions below are the exact ones the
 * search route used inline before; they live here so the migration
 * and any future rebuild share one definition.
 *
 * Columns (never returned to clients — maskGuestRow strips them;
 * search_digits contains the full national-ID digits):
 *   search_text        norm(full_name) ␁ norm(full_name_ar) ␁
 *                      norm(guest_code) ␁ norm(email)
 *   search_digits      digits(id_number) ␁ canonPhone(phone) ␁
 *                      digits(phone)
 *   search_code_digits digits(guest_code)  (only searched for
 *                      «gst…» queries, as before)
 * ␁ is char(1)/chr(1): queries have it stripped, so a match can
 * never span two fields — same result set as the per-column OR.
 */

export const GUEST_NORM_REPLACEMENTS: Array<[string, string]> = [
  ...'٠١٢٣٤٥٦٧٨٩'.split('').map((d, i) => [d, String(i)] as [string, string]),
  ...'۰۱۲۳۴۵۶۷۸۹'.split('').map((d, i) => [d, String(i)] as [string, string]),
  ...'ًٌٍَُِّْٰـ'.split('').map((d) => [d, ''] as [string, string]),
  ['أ', 'ا'], ['إ', 'ا'], ['آ', 'ا'], ['ٱ', 'ا'],
  ['ة', 'ه'], ['ى', 'ي'], ['ؤ', 'و'], ['ئ', 'ي']
];

/** SQL expression mirroring normalizeSearchText (guestSearch.ts). */
export function guestNormExpr(col: string): string {
  let expr = `lower(COALESCE(${col}, ''))`;
  for (const [from, to] of GUEST_NORM_REPLACEMENTS) {
    expr = `replace(${expr}, '${from}', '${to}')`;
  }
  // Collapse runs of spaces (normalizeSearchText collapses whitespace).
  expr = `replace(replace(${expr}, '  ', ' '), '  ', ' ')`;
  return expr;
}

/** SQL expression mirroring digitsOnly (guestSearch.ts). */
export function guestDigitsExpr(col: string): string {
  let expr = `COALESCE(${col}, '')`;
  for (const [from, to] of GUEST_NORM_REPLACEMENTS.slice(0, 20)) {
    expr = `replace(${expr}, '${from}', '${to}')`;
  }
  for (const ch of ['+', '-', ' ', '(', ')', '.', '/']) {
    expr = `replace(${expr}, '${ch}', '')`;
  }
  return expr;
}

/** SQL expression mirroring canonicalPhoneDigits (guestSearch.ts). */
export function guestPhoneCanonExpr(col: string): string {
  const d = guestDigitsExpr(col);
  return `(CASE WHEN ${d} LIKE '0020%' AND length(${d}) > 4 THEN '0' || substr(${d}, 5)
                WHEN ${d} LIKE '20%' AND length(${d}) = 12 THEN '0' || substr(${d}, 3)
                ELSE ${d} END)`;
}

/**
 * The three stored-column expressions. `ref` maps a bare column
 * name to its reference in context ('' for SQLite backfill/trigger
 * UPDATE, 'NEW.' for the Postgres trigger function); `sep` is the
 * field separator expression (char(1) SQLite / chr(1) Postgres).
 */
export function guestSearchColumnExprs(ref: (col: string) => string, sep: string) {
  return {
    search_text: [guestNormExpr(ref('full_name')), guestNormExpr(ref('full_name_ar')),
      guestNormExpr(ref('guest_code')), guestNormExpr(ref('email'))].join(` || ${sep} || `),
    search_digits: [guestDigitsExpr(ref('id_number')), guestPhoneCanonExpr(ref('phone')),
      guestDigitsExpr(ref('phone'))].join(` || ${sep} || `),
    search_code_digits: guestDigitsExpr(ref('guest_code'))
  };
}
