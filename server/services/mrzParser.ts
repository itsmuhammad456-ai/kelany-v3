// Deterministic ICAO Doc 9303 MRZ parser (TD3 / TD2 / TD1).
// Pure functions, no I/O: every check digit is verified (7-3-1 mod-10),
// and any repair is recorded visibly — never applied silently.
// A passing checksum proves internal consistency only, NOT authenticity;
// the human-review gate must stay in place.
import { nationalityName } from './countryCodes.ts';


/** Hotel-local (Africa/Cairo) YYYY-MM-DD for an instant. */
function cairoDateOf(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(now);
}

export type MrzFormat = 'TD1' | 'TD2' | 'TD3';

export interface MrzFieldResult<T> {
  value: T;
  /** true = printed check digit matches; false = mismatch; null = no check digit for this field */
  checkDigitOk: boolean | null;
  raw: string;
}

export interface MrzRepair {
  field: string;
  /** 0-based position inside the MRZ line (line index in `line`, or -1 for a whole-line repair) */
  position: number;
  line: number;
  from: string;
  to: string;
}

export interface MrzParseResult {
  format: MrzFormat;
  documentCode: string;
  issuingState: string;
  surname: string;
  givenNames: string;
  documentNumber: MrzFieldResult<string>;
  nationality: string;
  nationalityName: string | null;
  dateOfBirth: MrzFieldResult<string>; // ISO YYYY-MM-DD ('' when the date is not a real calendar date)
  sex: 'F' | 'M' | null;
  expiryDate: MrzFieldResult<string>; // ISO YYYY-MM-DD
  expiryExpired: boolean;
  personalNumber: string; // TD3 only, '' when all '<'
  optionalData: string; // TD1 line-1 / line-2 optional data, '' when all '<'
  compositeOk: boolean;
  allChecksOk: boolean;
  repairs: MrzRepair[];
  /** normalised lines actually parsed (after length normalisation / repair) */
  lines: string[];
}

const WEIGHTS = [7, 3, 1];

function charValue(ch: string): number {
  if (ch === '<') return 0;
  if (ch >= '0' && ch <= '9') return ch.charCodeAt(0) - 48;
  if (ch >= 'A' && ch <= 'Z') return ch.charCodeAt(0) - 55; // A=10 .. Z=35
  return 0;
}

/** ICAO 7-3-1 weighted mod-10 check digit. */
export function mrzCheckDigit(field: string): string {
  let sum = 0;
  for (let i = 0; i < field.length; i++) sum += charValue(field[i]) * WEIGHTS[i % 3];
  return String(sum % 10);
}

function isRealDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * DOB century rule (audit §5 WP-2): if 20YY would be more than 5 years in
 * the future, the birth year is 19YY; otherwise 20YY. Boundary is unit-tested.
 */
export function resolveDobYear(yy: number, now = new Date()): number {
  const candidate20 = 2000 + yy;
  return candidate20 - now.getFullYear() > 5 ? 1900 + yy : candidate20;
}

/** Expiry is always 20YY (a 19YY expiry is expired by definition). */
export function resolveExpiryYear(yy: number): number {
  return 2000 + yy;
}

function parseYymmdd(raw: string, isDob: boolean, now = new Date()): { iso: string; valid: boolean } {
  if (!/^\d{6}$/.test(raw)) return { iso: '', valid: false };
  const yy = Number(raw.slice(0, 2));
  const mm = Number(raw.slice(2, 4));
  const dd = Number(raw.slice(4, 6));
  const year = isDob ? resolveDobYear(yy, now) : resolveExpiryYear(yy);
  if (!isRealDate(year, mm, dd)) return { iso: '', valid: false };
  return { iso: `${year}-${raw.slice(2, 4)}-${raw.slice(4, 6)}`, valid: true };
}

function parseName(nameField: string): { surname: string; givenNames: string } {
  // Surname = before the first '<<'; given names = EVERYTHING after it.
  // (An earlier version cut the given names at the next '<<', which
  // dropped every given name after the first — "AHMED<<MOHAMED" became
  // just "AHMED". Per ICAO the separator inside given names is a single
  // '<', but OCR/synthetic MRZ regularly uses '<<' there too.)
  // Trailing filler is a LONG run of '<' — and Tesseract often reads
  // that filler as letters ("AHMED<<<<<<<<<<" -> "AHMED CCCCCC"). So a
  // name token is kept only when the filler run before it is SHORT
  // (1-2 chars: the real separator); a token after a run of 3+ fillers
  // is padding garbage — drop it and everything after it.
  // '?' is Tesseract's placeholder for a glyph it could not place in the
  // MRZ alphabet — it is NEVER part of a name: a '?' run counts as filler
  // (a lone '?' inside a name becomes a space, per the same rule).
  const sep = nameField.indexOf('<<');
  const surnameRaw = sep >= 0 ? nameField.slice(0, sep) : nameField;
  const givenRaw = sep >= 0 ? nameField.slice(sep + 2) : '';
  const clean = (s: string) => s.replace(/[<?]+/g, ' ').replace(/\s+/g, ' ').trim();
  const givenParts: string[] = [];
  // Split on filler runs, keeping the run lengths: [token, run, token, ...]
  const segments = givenRaw.split(/([<?]+)/);
  for (let i = 0; i < segments.length; i += 2) {
    const token = segments[i];
    if (!token) continue;
    if (i > 0 && (segments[i - 1]?.length ?? 0) >= 3) break; // filler territory: stop
    // Filler read as letters: Tesseract reads the trailing '<' run as
    // C/E/Q letters, and when the filler directly follows the '<<'
    // separator the run-length rule above never fires (the separator is
    // only 2 chars) — "KHALED<<CCCCECECCCECCCEECC" kept the garbage as
    // a given name. A token of only C/E/Q letters (length ≥5) is never
    // a real given name — it is the filler, so drop it and stop. The
    // ≥5 floor keeps a real short name such as "CECE" safe.
    if (/^[CEQ]{5,}$/.test(token)) break;
    givenParts.push(clean(token));
  }
  return { surname: clean(surnameRaw), givenNames: givenParts.join(' ') };
}

/**
 * MRZ letter-fields (issuing state, nationality) contain letters only by
 * spec — a digit there is a misread letter (O/0, I/1, S/5, B/8). The
 * check digits never cover these codes, so normalise them; an unknown
 * code after normalisation still warns the reviewer.
 */
function cleanCode(raw: string): string {
  return raw
    .replace(/</g, '')
    .replace(/0/g, 'O')
    .replace(/1/g, 'I')
    .replace(/5/g, 'S')
    .replace(/8/g, 'B');
}

function field<T>(value: T, checkDigitOk: boolean | null, raw: string): MrzFieldResult<T> {
  return { value, checkDigitOk, raw };
}

interface RawParse {
  result: MrzParseResult;
  checksPassed: number;
  checksTotal: number;
}

function tryParse(rawLines: string[], format: MrzFormat, now: Date): RawParse | null {
  const len = format === 'TD3' ? 44 : format === 'TD2' ? 36 : 30;
  const lines = rawLines.slice(0, format === 'TD1' ? 3 : 2);
  if (lines.length !== (format === 'TD1' ? 3 : 2)) return null;
  if (lines.some((l) => l.length !== len)) return null;

  const repairs: MrzRepair[] = [];
  let checksPassed = 0;
  let checksTotal = 0;
  const check = (ok: boolean) => {
    checksTotal++;
    if (ok) checksPassed++;
    return ok;
  };

  if (format === 'TD3' || format === 'TD2') {
    const l1 = lines[0];
    const l2 = lines[1];
    const docRaw = l2.slice(0, 9);
    const docOk = check(l2[9] === mrzCheckDigit(docRaw));
    const dobRaw = l2.slice(13, 19);
    const dobOk = check(l2[19] === mrzCheckDigit(dobRaw));
    const expRaw = l2.slice(21, 27);
    const expOk = check(l2[27] === mrzCheckDigit(expRaw));
    let personalOk: boolean | null = null;
    let personal = '';
    if (format === 'TD3') {
      const persRaw = l2.slice(28, 42);
      personal = persRaw.replace(/</g, '').trim();
      personalOk = check(l2[42] === mrzCheckDigit(persRaw));
    }
    const compSlice =
      format === 'TD3' ? l2.slice(0, 10) + l2.slice(13, 20) + l2.slice(21, 43) : l2.slice(0, 10) + l2.slice(13, 20) + l2.slice(21, 35);
    const compositeOk = check(l2[format === 'TD3' ? 43 : 35] === mrzCheckDigit(compSlice));
    const name = parseName(l1.slice(5));
    const dob = parseYymmdd(dobRaw, true, now);
    const exp = parseYymmdd(expRaw, false, now);
    const sexCh = l2[20];
    const nationalityCode = cleanCode(l2.slice(10, 13));
    const result: MrzParseResult = {
      format,
      documentCode: l1.slice(0, 2),
      issuingState: cleanCode(l1.slice(2, 5)),
      surname: name.surname,
      givenNames: name.givenNames,
      documentNumber: field(docRaw.replace(/</g, '').trim(), docOk, docRaw),
      nationality: nationalityCode,
      nationalityName: nationalityName(nationalityCode),
      dateOfBirth: field(dob.iso, dob.valid && dobOk, dobRaw),
      sex: sexCh === 'F' || sexCh === 'M' ? sexCh : null,
      expiryDate: field(exp.iso, exp.valid && expOk, expRaw),
      expiryExpired: exp.valid ? exp.iso < cairoDateOf(now) : false, // Cairo date (QA 2026-12-27)
      personalNumber: personal,
      optionalData: '',
      compositeOk,
      allChecksOk: false, // set below
      repairs,
      lines: [...lines]
    };
    result.allChecksOk = checksPassed === checksTotal && dob.valid && exp.valid;
    return { result, checksPassed, checksTotal };
  }

  // TD1
  const l1 = lines[0];
  const l2 = lines[1];
  const l3 = lines[2];
  const docRaw = l1.slice(5, 14);
  const docOk = check(l1[14] === mrzCheckDigit(docRaw));
  const dobRaw = l2.slice(0, 6);
  const dobOk = check(l2[6] === mrzCheckDigit(dobRaw));
  const expRaw = l2.slice(8, 14);
  const expOk = check(l2[14] === mrzCheckDigit(expRaw));
  const compSlice = l1.slice(5, 30) + l2.slice(0, 7) + l2.slice(8, 15) + l2.slice(18, 29);
  const compositeOk = check(l2[29] === mrzCheckDigit(compSlice));
  const name = parseName(l3);
  const dob = parseYymmdd(dobRaw, true, now);
  const exp = parseYymmdd(expRaw, false, now);
  const sexCh = l2[7];
  const nationalityCode = cleanCode(l2.slice(15, 18));
  const result: MrzParseResult = {
    format,
    documentCode: l1.slice(0, 2),
    issuingState: cleanCode(l1.slice(2, 5)),
    surname: name.surname,
    givenNames: name.givenNames,
    documentNumber: field(docRaw.replace(/</g, '').trim(), docOk, docRaw),
    nationality: nationalityCode,
    nationalityName: nationalityName(nationalityCode),
    dateOfBirth: field(dob.iso, dob.valid && dobOk, dobRaw),
    sex: sexCh === 'F' || sexCh === 'M' ? sexCh : null,
    expiryDate: field(exp.iso, exp.valid && expOk, expRaw),
    expiryExpired: exp.valid ? exp.iso < cairoDateOf(now) : false, // Cairo date (QA 2026-12-27)
    personalNumber: '',
    optionalData: (l1.slice(15, 30) + l2.slice(18, 29)).replace(/</g, '').trim(),
    compositeOk,
    allChecksOk: false,
    repairs,
    lines: [...lines]
  };
  result.allChecksOk = checksPassed === checksTotal && dob.valid && exp.valid;
  return { result, checksPassed, checksTotal };
}

/**
 * Upper-case, strip spaces; keep the MRZ alphabet plus '?' for any other
 * character (a misread glyph such as '(' for '0'). '?' preserves the
 * position so the check-digit repair can try candidates for it — deleting
 * the character instead would shift every later field.
 */
function normaliseLine(line: string): string {
  return line
    .replace(/[\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069\uFEFF]/g, '') // bidi marks: a leading U+200F would otherwise become a '?' at position 0
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/[^A-Z0-9<?]/g, '?');
}

function isCandidate(line: string): boolean {
  const n = normaliseLine(line);
  // 28 is the normal minimum — but a TD3 name line whose trailing '<'
  // filler Tesseract dropped (the MRZ-crop pass reads "P<EGYTEST<<OMAR<<
  // KHALED<<<<" as 27 chars) is unambiguously an MRZ name line when it
  // starts with a document code (P</I</V< + 3-letter issuing state), so
  // those are accepted from 20 chars. The same holds for a TD1 name
  // line ("TEST<<MARIA<<<<<<<<<" — 21 chars): it has no document code,
  // but a 20+ char line of letters and '<' that contains '<<' is an MRZ
  // name line and nothing else — '<<' does not occur in document text
  // outside an MRZ. A short non-code line is still rejected — the
  // 28-char floor stands for everything else.
  const isNameLine = /^[A-Z<]{20,}$/.test(n) && n.includes('<<');
  const minLen = /^[PIV]<[A-Z]{3}/.test(n) || isNameLine ? 20 : 28;
  if (n.length < minLen) return false;
  // Upper bound 50, not 44: Tesseract regularly reads trailing '<'
  // filler as letters (C/E/Q), which EXTENDS the line past 44 — a
  // 47-char line 1 is a real MRZ with garbage filler, not noise.
  // attemptRepair truncates the (check-digit-free) name line to the
  // format length; the check-bearing lines are length-gated again in
  // parseMrz, so a long line can never smuggle a bad check digit in.
  if (/^[A-Z0-9<?]{20,50}$/.test(n) && (n.includes('<<') || /^[PIV][<A-Z]/.test(n))) return true;
  return false;
}

/** Collect MRZ candidate lines (in order) from raw OCR text. */
export function detectMrzLines(rawText: string): string[] {
  return rawText
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && isCandidate(l));
}

const CONFUSIONS: Record<string, string[]> = {
  O: ['0'],
  '0': ['O', 'Q'],
  I: ['1'],
  '1': ['I'],
  S: ['5'],
  '5': ['S'],
  B: ['8'],
  '8': ['B'],
  Z: ['7'],
  '7': ['Z'],
  Q: ['0'],
  // '?' = a glyph OCR could not place in the MRZ alphabet (e.g. '(' for '0').
  '?': ['0', 'O', '<', '1', 'I', '5', 'S', '8', 'B', 'Z', '7', 'Q', 'C']
};

/**
 * Try to repair `lines` for `format` so that ALL check digits pass.
 * Attempts, in order: length normalisation (pad / drop trailing '<'),
 * single '<' insertion/deletion, single-char confusion substitution,
 * single-digit substitution inside a date field. A repair is accepted
 * ONLY when every check digit (including composite) then passes, and is
 * always recorded in `repairs`. Returns the repaired parse or null.
 */
function attemptRepair(lines: string[], format: MrzFormat, now: Date): RawParse | null {
  const len = format === 'TD3' ? 44 : format === 'TD2' ? 36 : 30;
  const nLines = format === 'TD1' ? 3 : 2;
  const working = lines.slice(0, nLines).map(normaliseLine);

  // 1. Length normalisation. The NAME line carries no check digits
  // (TD3/TD2 line 1, TD1 line 3), so it is padded/truncated freely —
  // real OCR often drops trailing '<' fillers there. Check-bearing lines
  // are padded on the right / stripped of trailing '<' only within ±2,
  // EXCEPT TD1 lines 1-2: their trailing optional-data fillers may be
  // dropped wholesale (line 1 read as 22 chars, line 2 as 25), and the
  // missing tail is optional data only when every checked field
  // position is present (line 1 >= 15 chars for the doc check at 14,
  // line 2 >= 18 for the nationality field) — pad those freely too.
  // Padding is '<' (filler) in the optional-data region, so it can
  // never fabricate a passing check.
  const nameLineIdx = format === 'TD1' ? 2 : 0;
  const padded = working.map((l, idx) => {
    if (idx === nameLineIdx) {
      if (l.length < len) return l + '<'.repeat(len - l.length);
      if (l.length > len) {
        let t = l;
        while (t.length > len && t.endsWith('<')) t = t.slice(0, -1);
        return t.slice(0, len);
      }
      return l;
    }
    if (format === 'TD1' && ((idx === 0 && l.length >= 15) || (idx === 1 && l.length >= 18)) && l.length < len) {
      return l + '<'.repeat(len - l.length);
    }
    if (l.length < len && len - l.length <= 2) return l + '<'.repeat(len - l.length);
    if (l.length > len && l.length - len <= 2) {
      let t = l;
      while (t.length > len && t.endsWith('<')) t = t.slice(0, -1);
      return t;
    }
    return l;
  });
  const lengthRepairs: MrzRepair[] = [];
  padded.forEach((l, i) => {
    if (l !== working[i]) {
      lengthRepairs.push({
        field: 'line-length',
        position: -1,
        line: i,
        from: working[i],
        to: l
      });
    }
  });
  const base = tryParse(padded, format, now);
  if (base && base.result.allChecksOk) {
    base.result.repairs = lengthRepairs;
    return base;
  }

  // 2. Single '<' insertion / deletion on the RAW line: OCR commonly drops
  // one filler '<' mid-line, which shifts every field after it by one.
  // Padding on the right (step 1) cannot fix that shift, so try inserting
  // '<' at every position of a 1-char-short line (or deleting one char
  // from a 1-char-long line) and accept only a full check-digit pass.
  // Positions are tried RIGHTMOST-first: a dropped filler is most likely
  // in a trailing '<' run, and scanning from the right avoids accepting
  // a coincidental all-pass insertion earlier in the line that would
  // displace a real character (mod-10 checks alone cannot tell those
  // apart — the rightmost passing repair is the conservative choice).
  for (let li = 0; li < nLines; li++) {
    const raw = working[li];
    const othersRepairs = lengthRepairs.filter((r) => r.line !== li);
    if (raw.length === len - 1) {
      for (let pos = raw.length; pos >= 0; pos--) {
        const cand = [...padded];
        cand[li] = raw.slice(0, pos) + '<' + raw.slice(pos);
        const r = tryParse(cand, format, now);
        if (r && r.result.allChecksOk) {
          r.result.repairs = [
            ...othersRepairs,
            { field: 'line-length', position: pos, line: li, from: '(missing)', to: '<' }
          ];
          return r;
        }
      }
    }
    if (raw.length === len + 1) {
      for (let pos = raw.length - 1; pos >= 0; pos--) {
        const cand = [...padded];
        cand[li] = raw.slice(0, pos) + raw.slice(pos + 1);
        const r = tryParse(cand, format, now);
        if (r && r.result.allChecksOk) {
          r.result.repairs = [
            ...othersRepairs,
            { field: 'line-length', position: pos, line: li, from: raw[pos], to: '(removed)' }
          ];
          return r;
        }
      }
    }
  }

  // 3. Single-char confusion substitution, digit fields only (TD3/TD2 line 2,
  // TD1 lines 1-2). Positions in the name field are never substituted.
  const digitFieldRanges: Array<{ line: number; from: number; to: number; field: string }> =
    format === 'TD1'
      ? [
          { line: 0, from: 5, to: 15, field: 'documentNumber' },
          { line: 1, from: 0, to: 15, field: 'dateOfBirth/expiryDate' },
          { line: 1, from: 18, to: 30, field: 'optionalData' }
        ]
      : [
          { line: 1, from: 0, to: 10, field: 'documentNumber' },
          { line: 1, from: 13, to: 20, field: 'dateOfBirth' },
          { line: 1, from: 21, to: 28, field: 'expiryDate' },
          { line: 1, from: 28, to: 44, field: 'personalNumber' }
        ];
  for (const range of digitFieldRanges) {
    const l = padded[range.line];
    if (!l) continue;
    for (let pos = range.from; pos < Math.min(range.to, l.length); pos++) {
      const alts = CONFUSIONS[l[pos]];
      if (!alts) continue;
      for (const alt of alts) {
        const cand = [...padded];
        cand[range.line] = l.slice(0, pos) + alt + l.slice(pos + 1);
        const r = tryParse(cand, format, now);
        if (r && r.result.allChecksOk) {
          r.result.repairs = [
            ...lengthRepairs,
            { field: range.field, position: pos, line: range.line, from: l[pos], to: alt }
          ];
          return r;
        }
      }
    }
  }

  // 4. Single-digit substitution inside a date field — ONLY when the
  // printed date is otherwise invalid (e.g. month 13 from a misread
  // digit). Never used to "fix" a valid date whose check digit fails:
  // changing a valid date to a different valid date that happens to
  // satisfy the checks would fabricate a wrong-but-consistent value.
  const dateRanges: Array<{ line: number; from: number; to: number; field: string }> =
    format === 'TD1'
      ? [
          { line: 1, from: 0, to: 6, field: 'dateOfBirth' },
          { line: 1, from: 8, to: 14, field: 'expiryDate' }
        ]
      : [
          { line: 1, from: 13, to: 19, field: 'dateOfBirth' },
          { line: 1, from: 21, to: 27, field: 'expiryDate' }
        ];
  for (const range of dateRanges) {
    const l = padded[range.line];
    if (!l) continue;
    const rawDate = l.slice(range.from, range.to);
    const isDob = range.field === 'dateOfBirth';
    if (parseYymmdd(rawDate, isDob, now).valid) continue; // valid date: do not invent another one
    for (let pos = range.from; pos < Math.min(range.to, l.length); pos++) {
      for (let d = 0; d <= 9; d++) {
        const alt = String(d);
        if (alt === l[pos]) continue;
        const cand = [...padded];
        cand[range.line] = l.slice(0, pos) + alt + l.slice(pos + 1);
        const r = tryParse(cand, format, now);
        if (r && r.result.allChecksOk) {
          r.result.repairs = [
            ...lengthRepairs,
            { field: range.field, position: pos, line: range.line, from: l[pos], to: alt }
          ];
          return r;
        }
      }
    }
  }

  // No repair makes all checks pass: return the best-effort parse (with any
  // length normalisation applied + recorded) so the reviewer sees the raw
  // values and allChecksOk=false. Never silently accept a failing MRZ.
  if (base) {
    base.result.repairs = lengthRepairs;
    return base;
  }
  return null;
}

/**
 * Parse MRZ lines from OCR text (or an array of lines). Returns null when
 * no MRZ is found. Classification tries each format whose line count
 * matches and keeps the parse with the most check digits passing.
 */
export function parseMrz(input: string[] | string, now = new Date()): MrzParseResult | null {
  const rawLines = Array.isArray(input) ? input : detectMrzLines(input);
  // Same floor as isCandidate: a TD3 name line whose trailing '<' filler
  // Tesseract dropped (27 chars) is a candidate when it starts with a
  // document code (P</I</V< + 3-letter issuing state); a TD1 name line
  // ("TEST<<MARIA<<<<<<<<<", 21 chars) is a candidate when it is
  // letters-and-filler containing '<<'; other lines need 28.
  const candidates = rawLines
    .map(normaliseLine)
    .filter(
      (l) =>
        /^[PIV]<[A-Z]{3}/.test(l) || (/^[A-Z<]{20,}$/.test(l) && l.includes('<<'))
          ? l.length >= 20
          : l.length >= 28
    );
  if (candidates.length < 2) return null;

  // Group consecutive candidates; try every 2-line and 3-line window.
  const attempts: Array<{ format: MrzFormat; lines: string[] }> = [];
  for (let i = 0; i + 1 < candidates.length; i++) {
    attempts.push({ format: 'TD3', lines: candidates.slice(i, i + 2) });
    attempts.push({ format: 'TD2', lines: candidates.slice(i, i + 2) });
  }
  for (let i = 0; i + 2 < candidates.length; i++) {
    attempts.push({ format: 'TD1', lines: candidates.slice(i, i + 3) });
  }
  // Also try the whole candidate set as-is when it is exactly 2 or 3 lines.
  if (candidates.length === 2) {
    attempts.push({ format: 'TD3', lines: candidates });
    attempts.push({ format: 'TD2', lines: candidates });
  }
  if (candidates.length === 3) attempts.push({ format: 'TD1', lines: candidates });

  let best: RawParse | null = null;
  for (const a of attempts) {
    const len = a.format === 'TD3' ? 44 : a.format === 'TD2' ? 36 : 30;
    // Length gate applies only to check-bearing lines (TD3/TD2 line 2;
    // TD1 lines 1-2). The name line is padded freely in attemptRepair.
    // TD1 exception: a line whose trailing optional-data '<' fillers
    // were dropped is still usable when every checked field position is
    // present — line 1 needs its doc check digit at 14 (>= 15 chars),
    // line 2 needs its nationality field ending at 18 (>= 18 chars).
    // The missing tail is optional data only; attemptRepair pads it
    // with '<', which can never fabricate a passing check (the
    // composite is computed over the padded fillers and fails when
    // real optional data was dropped).
    const checkLines = a.format === 'TD1' ? [a.lines[0], a.lines[1]] : [a.lines[1]];
    const lineOk = (l: string | undefined, idx: number) => {
      if (!l) return false;
      if (a.format === 'TD1') {
        const min = idx === 0 ? 15 : 18;
        return l.length >= min && l.length <= len + 2;
      }
      return Math.abs(l.length - len) <= 2;
    };
    if (checkLines.some((l, i) => !lineOk(l, i))) continue;
    const repaired = attemptRepair(a.lines, a.format, now);
    if (!repaired) continue;
    if (repaired.result.allChecksOk) return repaired.result; // first full pass wins
    if (!best || repaired.checksPassed > best.checksPassed) best = repaired;
  }
  return best ? best.result : null;
}

// ---------------------------------------------------------------------------
// Anchor-based MRZ parsing (track 3, 2026-12-04).
//
// The strict parser above needs two near-complete candidate lines, so a
// left-truncated row 2 (the holder photo covers the passport number) or
// a row 2 the candidate filter rejected never parses at all — on the
// real-20 set MRZ was detected in only 2/10 passports. This parser
// finds row 2 by its STRUCTURE (country + DOB + expiry anchor) at ANY
// offset in ANY OCR line, reconstructs the two 44-char lines, and
// delegates every check digit to the same tryParse above — no second
// check-digit implementation. A truncated number is recovered from the
// printed page ONLY when the ICAO check digit proves exactly one
// candidate (an ambiguous recovery returns nothing — a wrong-but-
// plausible number is worse than an empty field).
// TD3 only: TD2/TD1 passports are rare in this hotel's clientele and
// the strict parser already handles them when fully read.
// ---------------------------------------------------------------------------

/** Row-2 anchor: country(3) + DOB(6) + dob-check + sex + expiry(6) + exp-check. */
const ROW2_ANCHOR = /([A-Z]{3})((?:[0-9OISBZD]){6})([0-9A-Z])([A-Z])((?:[0-9OISBZD]){6})([0-9A-Z])/;

/** OCR-B confusions inside NUMBER/DATE fields only (names stay letters). */
const ANCHOR_NUM_FIXES: Record<string, string> = { O: '0', I: '1', S: '5', B: '8', Z: '2', D: '0' };

function anchorFixDigits(s: string): string {
  return s.replace(/[OISBZD]/g, (c) => ANCHOR_NUM_FIXES[c] ?? c);
}

/** OCR misreads of a DIGIT as a letter -> the digits it could really be. */
const ANCHOR_LETTER_DIGITS: Record<string, string> = {
  O: '0', D: '0', Q: '0',
  I: '1', L: '1',
  Z: '2',
  E: '3',
  A: '4',
  S: '358',
  G: '6', C: '6',
  T: '7', J: '7',
  B: '8', R: '8'
};

/** Printed-line digit runs (6-9 chars) that could be a passport number. */
function anchorPrintedNumberRuns(lines: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of lines) {
    if (!raw || raw.includes('<')) continue; // MRZ line — not a printed-number source
    const upper = raw.toUpperCase();
    for (const run of upper.match(/[A-Z0-9]{6,10}/g) ?? []) {
      if (run.length < 6 || run.length > 9) continue;
      if ([...run].some((ch) => !/[0-9]/.test(ch) && !(ch in ANCHOR_LETTER_DIGITS))) continue;
      if (!seen.has(run)) {
        seen.add(run);
        out.push(run);
      }
    }
  }
  return out;
}

/**
 * Recover a left-truncated MRZ number from printed lines. The MRZ suffix
 * (`visible`) is authoritative — printed lines only supply the HIDDEN
 * LEADING chars. Returns the number only when EXACTLY ONE candidate
 * passes the ICAO check digit (V2 returned the first passing candidate,
 * but the ICAO example itself collides: 'L898902C3' and '1898902C3'
 * share check digit 6 — an ambiguous recovery returns nothing).
 */
function anchorRecoverNumber(visible: string, check: string, printed: string[]): string | null {
  if (!check || !/^[0-9]$/.test(check) || visible.length < 2) return null;
  const found: string[] = [];
  for (const run of printed) {
    if (run.length <= visible.length) continue;
    const tail = run.slice(run.length - visible.length);
    let mism = 0;
    for (let i = 0; i < tail.length; i++) {
      const rc = tail[i];
      const vc = visible[i];
      const plausible = /[0-9]/.test(rc) ? rc : (ANCHOR_LETTER_DIGITS[rc] ?? '') + rc;
      if (!plausible.includes(vc)) mism++;
    }
    if (mism > 1) continue;
    const lead = run.slice(0, run.length - visible.length);
    const opts: string[][] = [...lead].map((ch) =>
      /[0-9]/.test(ch) ? [ch] : [...new Set((ANCHOR_LETTER_DIGITS[ch] ?? '') + ch)]
    );
    let total = 1;
    for (const o of opts) {
      total *= o.length;
      if (total > 2000) break;
    }
    if (total > 2000) continue;
    // Bounded enumeration over the leading chars' plausible digits.
    const combos: string[] = [''];
    for (const o of opts) {
      const next: string[] = [];
      for (const prefix of combos) for (const c of o) next.push(prefix + c);
      combos.length = 0;
      combos.push(...next);
    }
    for (const combo of combos) {
      const cand = combo + visible;
      if (mrzCheckDigit(cand) === check) found.push(cand);
    }
    if (found.length > 1) return null; // ambiguous — never guess
  }
  return found.length === 1 ? found[0] : null;
}

/**
 * Name field of a (possibly truncated) TD3 row 1: strip the P</country
 * prefix when present, then drop a country-code fragment (<= 3 chars,
 * a suffix of the country) left by a cut left edge — V2's rule.
 */
function anchorNameField(row1: string | null, country: string): string {
  if (!row1) return '';
  let s = row1.slice(0, 44);
  if (s.slice(0, 6).includes(country)) s = s.slice(s.indexOf(country) + 3);
  else if (s.startsWith('P<')) s = s.slice(2);
  else if (s.startsWith('P')) s = s.slice(1);
  s = s.replace(/^<+/, '');
  const first = s.split(/<+/)[0] ?? '';
  if (first && first.length <= 3 && country.endsWith(first)) {
    s = s.slice(first.length).replace(/^<+/, '');
  }
  return s;
}

/** How many ICAO check digits pass (document + DOB + expiry + composite). */
export function mrzCheckScore(m: MrzParseResult): number {
  return (
    (m.documentNumber.checkDigitOk === true ? 1 : 0) +
    (m.dateOfBirth.checkDigitOk === true ? 1 : 0) +
    (m.expiryDate.checkDigitOk === true ? 1 : 0) +
    (m.compositeOk ? 1 : 0)
  );
}

/**
 * Anchor-based TD3 parse over raw OCR lines (not candidates): find row 2
 * by its country+DOB+expiry structure at ANY offset, recover a truncated
 * number from the printed page only when the ICAO check digit proves
 * exactly one candidate, reconstruct the two 44-char lines, and let the
 * strict tryParse above verify every check digit. Returns null when no
 * anchor exists. Repairs record the truncation/recovery visibly.
 */
export function parseMrzAnchored(lines: string[], now = new Date()): MrzParseResult | null {
  const normalised = lines.map((l) => normaliseLine(l));
  // 1. Row-2 anchor in a single line, else in two adjacent lines (a row 2
  // split across two OCR lines).
  let anchorLine = -1;
  let anchorSecondLine = -1;
  let anchor: RegExpExecArray | null = null;
  let anchorRaw = '';
  for (let i = 0; i < normalised.length; i++) {
    const m = ROW2_ANCHOR.exec(normalised[i]);
    if (m) {
      anchorLine = i;
      anchor = m;
      anchorRaw = normalised[i];
      break;
    }
  }
  if (!anchor) {
    for (let i = 0; i + 1 < normalised.length; i++) {
      const joined = normalised[i] + normalised[i + 1];
      const m = ROW2_ANCHOR.exec(joined);
      if (m) {
        anchorLine = i;
        anchorSecondLine = i + 1;
        anchor = m;
        anchorRaw = joined;
        break;
      }
    }
  }
  if (!anchor) return null;
  const country = anchor[1];
  const dob = anchorFixDigits(anchor[2]);
  const dobChk = anchorFixDigits(anchor[3]);
  const sex = anchor[4];
  const exp = anchorFixDigits(anchor[5]);
  const expChk = anchorFixDigits(anchor[6]);
  const preRaw = anchorRaw.slice(0, anchor.index);
  const post = anchorRaw.slice(anchor.index + anchor[0].length);
  // 2. Number field: text before the anchor; its last char is the check
  // digit. A complete field is proven by its own check digit; a
  // truncated field is recovered from the printed page (unique proof
  // only — see anchorRecoverNumber).
  let numberField = '';
  let numberChk = '';
  let recovered = false;
  if (preRaw.length >= 2) {
    const rawField = preRaw.slice(0, -1).replace(/^P/, '');
    const fixedField = anchorFixDigits(rawField);
    numberChk = anchorFixDigits(preRaw.slice(-1));
    const num9 = (rawField + '<'.repeat(9)).slice(0, 9);
    const fixed9 = (fixedField + '<'.repeat(9)).slice(0, 9);
    if (mrzCheckDigit(num9) === numberChk) numberField = num9;
    else if (mrzCheckDigit(fixed9) === numberChk) numberField = fixed9;
    if (!numberField) {
      const visible = rawField.replace(/</g, '');
      const fixedVisible = fixedField.replace(/</g, '');
      const printed = anchorPrintedNumberRuns(lines);
      const rec =
        anchorRecoverNumber(visible, numberChk, printed) ??
        (fixedVisible !== visible ? anchorRecoverNumber(fixedVisible, numberChk, printed) : null);
      if (rec) {
        numberField = (rec + '<'.repeat(9)).slice(0, 9);
        recovered = true;
      }
    }
  }
  // 3. Tail after the anchor: personal number (14) + its check + composite.
  // Any of them may be missing on a right-truncated line — '<' keeps the
  // positions honest and the composite check then fails, as it should.
  const personal = (post.slice(0, 14) + '<'.repeat(14)).slice(0, 14);
  const personalChk = post[14] ?? '<';
  const composite = post[15] ?? '<';
  // 4. Name row: nearest '<<' line to the anchor row, preferring above.
  let nameRaw: string | null = null;
  let bestD = Infinity;
  for (let i = 0; i < normalised.length; i++) {
    if (i === anchorLine || i === anchorSecondLine) continue;
    const c = normalised[i];
    if (!c.includes('<<') || !/[A-Z]{2,}<</.test(c)) continue;
    if (ROW2_ANCHOR.test(c)) continue; // another row-2-like line, not a name
    const d = i < anchorLine ? anchorLine - i : i - anchorLine + 0.5;
    if (d < bestD) {
      bestD = d;
      nameRaw = c;
    }
  }
  // 5. Reconstruct the two 44-char lines and let tryParse verify them.
  const row2 = (
    (numberField || '<'.repeat(9)) +
    (numberChk || '<') +
    country + dob + dobChk + sex + exp + expChk +
    personal + personalChk + composite
  ).slice(0, 44);
  const row1 = ('P<' + country + anchorNameField(nameRaw, country)).slice(0, 44).padEnd(44, '<');
  const parsed = tryParse([row1, row2], 'TD3', now);
  if (!parsed) return null;
  parsed.result.repairs = [
    {
      field: 'mrz-anchor',
      position: anchor.index,
      line: anchorLine,
      from: `row2 truncated (${anchorRaw.length} chars)`,
      to: 'reconstructed 44-char row2'
    }
  ];
  if (recovered) {
    parsed.result.repairs.push({
      field: 'documentNumber',
      position: -1,
      line: anchorLine,
      from: 'truncated number field',
      to: 'recovered from printed page (check-digit proven)'
    });
  }
  return parsed.result;
}
