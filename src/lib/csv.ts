/** Tiny client-side CSV export (BOM so Arabic opens correctly in Excel). */

/** One CSV cell: quote when needed; neutralise spreadsheet formula
 * injection (QA 2026-12-25 — descriptions/names are user-entered and a
 * cell starting = + - @ | executes as a formula in Excel). */
export function csvCell(v: string | number | null | undefined): string {
  // QA 2026-12-27: mirror server/utils/spreadsheet.ts — % and bidi
  // controls too, and `;` quoted (list separator in Arabic locales,
  // where a following =... would become a formula cell).
  let s = v === null || v === undefined ? '' : String(v);
  if (typeof v === 'string') {
    s = s.replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '');
    if (/^[ \t\r\n]*[=+\-@|%]/.test(s) || /^[\t\r]/.test(s)) s = `'${s}`;
  }
  return /[",\n\r;]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
}

export function downloadCsv(filename: string, headers: string[], rows: Array<Array<string | number | null | undefined>>): void {
  const lines = [headers.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))];
  const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}
