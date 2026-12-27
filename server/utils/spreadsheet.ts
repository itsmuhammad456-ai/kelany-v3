/**
 * Spreadsheet-export safety (QA 2026-12-27, auditor/tamper round).
 *
 * Every name/description that reaches CSV/XLSX is user-entered
 * (guest, expense, account, partner, employee). One shared rule for
 * all exporters — the per-route copies had drifted: `%` and bidi
 * controls slipped through, and a `;` inside a cell splits into a
 * second cell in semicolon-locale Excel (Arabic Windows), where a
 * following `=...` then executes as a formula.
 */

// Bidi overrides/isolates + zero-width marks: visual spoofing in the
// exported sheet (a name can render as a different name/amount).
const BIDI_AND_INVISIBLE = /[​-‏‪-‮⁦-⁩﻿]/g;

/** Text cell that can never execute as a formula/DDE in a spreadsheet. */
export function safeSpreadsheetText(value: unknown): string {
  let s = String(value ?? '').replace(BIDI_AND_INVISIBLE, '');
  // Leading spaces/tabs/CR do not save a formula in Excel; | and %
  // start DDE/legacy formula forms in some spreadsheet apps.
  if (/^[ \t\r\n]*[=+\-@|%]/.test(s) || /^[\t\r]/.test(s)) s = `'${s}`;
  return s;
}

/** One CSV cell: formula-neutralised + quoted whenever a delimiter,
 * quote, newline or edge space could change the column structure.
 * `;` is quoted too — it is the list separator in Arabic locales. */
export function csvCellSafe(value: string | number | null | undefined): string {
  if (typeof value === 'number') return String(value);
  const s = safeSpreadsheetText(value ?? '');
  return /[",\n\r;]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Sanitise every string cell of a plain-object row (XLSX json rows).
 * Numbers stay numbers; SheetJS writes strings as text cells, and the
 * apostrophe prefix keeps them text if the sheet is re-saved as CSV. */
export function safeSheetRow<T extends Record<string, unknown>>(row: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = typeof v === 'string' ? safeSpreadsheetText(v) : v;
  }
  return out as T;
}
