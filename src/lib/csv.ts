/** Tiny client-side CSV export (BOM so Arabic opens correctly in Excel). */

/** One CSV cell: quote when needed; neutralise spreadsheet formula
 * injection (QA 2026-12-25 — descriptions/names are user-entered and a
 * cell starting = + - @ | executes as a formula in Excel). */
export function csvCell(v: string | number | null | undefined): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (typeof v === 'string' && (/^[ \t]*[=+\-@|]/.test(s) || /^[\t\r]/.test(s))) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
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
