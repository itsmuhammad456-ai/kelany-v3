// Unit tests for the deterministic MRZ parser (WP-2).
// Vectors: the ICAO Doc 9303 worked example (TD3), plus TD1/TD2 lines
// constructed with correct check digits, a dropped-'<' repair, an O/0
// confusion repair, and an unrepairable digit error.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mrzCheckDigit, parseMrz, parseMrzAnchored, mrzCheckScore, resolveDobYear } from '../server/services/mrzParser.ts';

const TD3_L1 = 'P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<';
const TD3_L2 = 'L898902C36UTO7408122F1204159ZE184226B<<<<<10';

test('MRZ check digit: ICAO worked example 520727 -> 3', () => {
  assert.equal(mrzCheckDigit('520727'), '3');
  assert.equal(mrzCheckDigit('L898902C3'), '6');
  assert.equal(mrzCheckDigit('740812'), '2');
  assert.equal(mrzCheckDigit('120415'), '9');
  assert.equal(mrzCheckDigit('ZE184226B<<<<<'), '1');
});

test('TD3 valid: ICAO example parses every field and every check digit', () => {
  const r = parseMrz([TD3_L1, TD3_L2]);
  assert.ok(r, 'expected a parse result');
  assert.equal(r.format, 'TD3');
  assert.equal(r.documentCode, 'P<');
  assert.equal(r.issuingState, 'UTO');
  assert.equal(r.surname, 'ERIKSSON');
  assert.equal(r.givenNames, 'ANNA MARIA');
  assert.equal(r.documentNumber.value, 'L898902C3');
  assert.equal(r.documentNumber.checkDigitOk, true);
  assert.equal(r.nationality, 'UTO');
  assert.equal(r.dateOfBirth.value, '1974-08-12');
  assert.equal(r.dateOfBirth.checkDigitOk, true);
  assert.equal(r.sex, 'F');
  assert.equal(r.expiryDate.value, '2012-04-15');
  assert.equal(r.expiryDate.checkDigitOk, true);
  assert.equal(r.personalNumber, 'ZE184226B');
  assert.equal(r.compositeOk, true);
  assert.equal(r.allChecksOk, true);
  assert.deepEqual(r.repairs, []);
});

test('TD3 valid: parse from raw multi-line OCR text', () => {
  const r = parseMrz(`Some header line\n${TD3_L1}\n${TD3_L2}\nSome footer`);
  assert.ok(r);
  assert.equal(r.documentNumber.value, 'L898902C3');
  assert.equal(r.allChecksOk, true);
});

test('TD3 repair: one dropped < in the personal-number filler is repaired visibly', () => {
  const broken = TD3_L2.slice(0, 39) + TD3_L2.slice(40); // drop one '<' at index 39
  assert.equal(broken.length, 43);
  const r = parseMrz([TD3_L1, broken]);
  assert.ok(r, 'expected a parse result');
  assert.equal(r.allChecksOk, true, 'repair should restore all check digits');
  assert.equal(r.documentNumber.value, 'L898902C3');
  assert.equal(r.personalNumber, 'ZE184226B');
  assert.equal(r.dateOfBirth.value, '1974-08-12');
  assert.ok(r.repairs.length >= 1, 'repair must be recorded, never silent');
  assert.equal(r.lines[1], TD3_L2, 'repaired line must equal the original');
});

test('TD3 repair: O/0 confusion in the date of birth is repaired visibly', () => {
  const broken = TD3_L2.replace('740812', '74O812');
  const r = parseMrz([TD3_L1, broken]);
  assert.ok(r);
  assert.equal(r.allChecksOk, true);
  assert.equal(r.dateOfBirth.value, '1974-08-12');
  assert.ok(r.repairs.length >= 1);
  assert.ok(r.repairs.some((rep) => rep.from === 'O' && rep.to === '0'));
});

test('TD3 unrepairable: a wrong document-number digit is NOT silently accepted', () => {
  const broken = TD3_L2.replace('L898902C3', 'L898902D3');
  const r = parseMrz([TD3_L1, broken]);
  assert.ok(r);
  assert.equal(r.allChecksOk, false);
  assert.equal(r.documentNumber.value, 'L898902D3', 'raw value is kept, not invented');
  assert.equal(r.documentNumber.checkDigitOk, false);
  assert.equal(r.compositeOk, false);
  assert.deepEqual(r.repairs, [], 'no repair may be claimed when checks still fail');
});

test('TD3 unrepairable: wrong expiry check digit fails', () => {
  const broken = TD3_L2.slice(0, 27) + '8' + TD3_L2.slice(28); // expiry check 9 -> 8
  const r = parseMrz([TD3_L1, broken]);
  assert.ok(r);
  assert.equal(r.allChecksOk, false);
  assert.equal(r.expiryDate.checkDigitOk, false);
});

test('TD2 valid: 2x36 synthetic lines parse with composite', () => {
  const r = parseMrz(['I<EGYMANSOUR<<AHMED<<<<<<<<<<<<<<<<<', 'A123456784EGY8501020M3012316<<<<<<<6']);
  assert.ok(r);
  assert.equal(r.format, 'TD2');
  assert.equal(r.documentNumber.value, 'A12345678');
  assert.equal(r.documentNumber.checkDigitOk, true);
  assert.equal(r.dateOfBirth.value, '1985-01-02');
  assert.equal(r.sex, 'M');
  assert.equal(r.expiryDate.value, '2030-12-31');
  assert.equal(r.surname, 'MANSOUR');
  assert.equal(r.givenNames, 'AHMED');
  assert.equal(r.compositeOk, true);
  assert.equal(r.allChecksOk, true);
});

test('TD1 valid: 3x30 synthetic lines parse with cross-line composite', () => {
  const r = parseMrz([
    'I<EGYD123456785<<<<<<<<<<<<<<<',
    '8501020F3012316EGY<<<<<<<<<<<4',
    'MANSOUR<<AHMED<<<<<<<<<<<<<<<<'
  ]);
  assert.ok(r);
  assert.equal(r.format, 'TD1');
  assert.equal(r.documentNumber.value, 'D12345678');
  assert.equal(r.documentNumber.checkDigitOk, true);
  assert.equal(r.dateOfBirth.value, '1985-01-02');
  assert.equal(r.sex, 'F');
  assert.equal(r.expiryDate.value, '2030-12-31');
  assert.equal(r.surname, 'MANSOUR');
  assert.equal(r.givenNames, 'AHMED');
  assert.equal(r.compositeOk, true);
  assert.equal(r.allChecksOk, true);
});

test('DOB century pivot: 20YY more than 5 years in the future -> 19YY', () => {
  const now = new Date('2026-12-03T00:00:00Z');
  assert.equal(resolveDobYear(31, now), 2031); // exactly 5 years ahead -> 20YY
  assert.equal(resolveDobYear(32, now), 1932); // 6 years ahead -> 19YY
  assert.equal(resolveDobYear(74, now), 1974);
  assert.equal(resolveDobYear(5, now), 2005);
});

test('parseMrz returns null for non-MRZ text', () => {
  assert.equal(parseMrz('hello world\nno mrz here'), null);
  assert.equal(parseMrz(['short']), null);
});

test('Regression: old hand-written e2e MRZ string still extracts its values (checks fail honestly)', () => {
  const r = parseMrz([
    'P<EGYMANSOUR<<AHMED<<<<<<<<<<<<<<<<<<<<<<',
    'A123456789EGY8501025M3012315<<<<<<<<<<<<<<04'
  ]);
  assert.ok(r);
  assert.equal(r.documentNumber.value, 'A12345678');
  assert.equal(r.allChecksOk, false, 'hand-written check digits are wrong and must be flagged');
  assert.equal(r.surname, 'MANSOUR');
});

test('G3: multi-part given names separated by << are all kept (fixture 06)', () => {
  const r = parseMrz([
    'P<EGYTEST<<AHMED<<MOHAMED<<<<<<<<<<<<<<<<<<<',
    'A123456784EGY9003222M3205105<<<<<<<<<<<<<<04'
  ]);
  assert.ok(r);
  assert.equal(r.surname, 'TEST');
  assert.equal(r.givenNames, 'AHMED MOHAMED', 'every given name after the first << must survive');
  assert.equal(r.allChecksOk, true);
});

test("G3: '?' placeholders in the MRZ name never survive into the stored name", () => {
  const r = parseMrz([
    'P<EGYTEST<<AHMED<MOHAMED????????????????????',
    'A123456784EGY9003222M3205105<<<<<<<<<<<<<<04'
  ]);
  assert.ok(r);
  assert.equal(r.surname, 'TEST');
  assert.equal(r.givenNames, 'AHMED MOHAMED');
  assert.ok(!r.givenNames.includes('?') && !r.surname.includes('?'), 'no ? placeholder may remain');
});

test('G4: a leading bidi mark (U+200F) on an MRZ line does not corrupt the parse', () => {
  const r = parseMrz([
    '\u200FP<EGYTEST<<AHMED<MOHAMED<<<<<<<<<<<<<<<<<<<',
    'A123456784EGY9003222M3205105<<<<<<<<<<<<<<04'
  ]);
  assert.ok(r);
  assert.equal(r.documentNumber.value, 'A12345678');
  assert.equal(r.allChecksOk, true);
});

test('G3: trailing filler misread as letters (AHMED<<<<CCCC) is dropped, real names kept', () => {
  const r = parseMrz([
    'P<EGYMANSOUR<<AHMED<<<<<<<<<<<<<<<<<<<<CCCCC',
    'A123456784EGY8501020M3012316<<<<<<<<<<<<<<06'
  ]);
  assert.ok(r);
  assert.equal(r.surname, 'MANSOUR');
  assert.equal(r.givenNames, 'AHMED', 'letters after a long filler run are padding garbage, not a name');
});

test('After-run regression: 47-char MRZ line 1 (filler read as letters) still parses', () => {
  // Fixtures 12/15: Tesseract turned trailing '<' filler into C/E
  // letters, extending line 1 to 47 chars. The old 46-char candidate
  // cap dropped the whole MRZ and every MRZ field came back empty.
  const r = parseMrz([
    'P<TWNCHAN<<TAIMANK<<<<<CCECEEEECEEECEEECEECEECE',
    'F876543215TWN8809092M3209088<<<<<<<<<<<<<<06'
  ]);
  assert.ok(r, 'over-long line 1 must not kill the MRZ');
  assert.equal(r.format, 'TD3');
  assert.equal(r.documentNumber.value, 'F87654321');
  assert.equal(r.allChecksOk, true);
});

test('Follow-up regression (fixture 15): a 27-char TD3 name line whose trailing filler Tesseract dropped still parses', () => {
  // The MRZ-crop second pass reads the name line as
  // "P<EGYTEST<<OMAR<<KHALED<<<<" (27 chars) — the old 28-char
  // candidate floor dropped it, so the crop pass alone had one
  // candidate line and parseMrz returned null, and the merge gate in
  // runDocumentOcr never ran. A name line starting with a document
  // code (P</I</V< + 3-letter state) is a candidate from 20 chars.
  const r = parseMrz([
    'P<EGYTEST<<OMAR<<KHALED<<<<',
    'A555566662EGY9308259M3401206<<<<<<<<<<<<<<Q6'
  ]);
  assert.ok(r, 'short name line must not kill the MRZ');
  assert.equal(r.format, 'TD3');
  assert.equal(r.documentNumber.value, 'A55556666');
  assert.equal(r.givenNames, 'OMAR KHALED');
  assert.equal(r.surname, 'TEST');
  assert.equal(r.allChecksOk, true, 'Q at the personal check position is repaired to 0');
});

test('Follow-up regression (fixture 15): filler read as letters directly after the << separator is dropped', () => {
  // The whole-page pass reads the name field as
  // "TEST<<OMAR<<KHALED<<CCCCECECCCECCCEECC" — the filler letters
  // directly follow the '<<' separator, so the old run-length rule
  // (filler run >= 3) never fired and the garbage became a given name.
  const r = parseMrz([
    'P<EGYTEST<<OMAR<<KHALED<<CCCCECECCCECCCEECC',
    'A555566662EGY9308259M3401206<<<<<<<<<<<<<<06'
  ]);
  assert.ok(r);
  assert.equal(r.givenNames, 'OMAR KHALED');
  assert.equal(r.surname, 'TEST');
});

test('Follow-up: a real short given name of only C/E/Q letters (CECE) is kept', () => {
  // The filler-letters rule has a >= 5 floor so a real 4-letter name
  // such as CECE is never dropped as padding.
  const r = parseMrz([
    'P<EGYTEST<<CECE<<<<<<<<<<<<<<<<<<<<<<<<<<<<',
    'A555566662EGY9308259M3401206<<<<<<<<<<<<<<06'
  ]);
  assert.ok(r);
  assert.equal(r.givenNames, 'CECE');
});

test('PaddleOCR follow-up (fixture 09, TD1): a short TD1 name line + filler-truncated line 1 still parse best-effort', () => {
  // Under Paddle the whole-page text has no '<', so the MRZ comes only
  // from the Tesseract MRZ-crop pass, which reads the TD1 lines as:
  // line 1 "P<DEUT123456787<<<<<<" (22 chars — trailing optional-data
  // fillers dropped), line 2 "8506302F3006298DEU<<<<<<<<<<<Q" (30),
  // name line "TEST<<MARIA<<<<<<<<<" (21 chars — below the old 28-char
  // candidate floor). The parse must return the best-effort result
  // (failing composite — the trailing 'Q' is a misread '0') with the
  // CORRECT fields, all unverified, so the reviewer sees them flagged.
  // The whole-page Paddle text also contributes the header line
  // "PERSONALAUSWEIS I IDENTITY CARD" (a false candidate, as in the
  // Tesseract run) — the correct window must win on checks passed.
  const r = parseMrz([
    'PERSONALAUSWEIS I IDENTITY CARD',
    'P<DEUT123456787<<<<<<',
    '8506302F3006298DEU<<<<<<<<<<<Q',
    'TEST<<MARIA<<<<<<<<<'
  ]);
  assert.ok(r, 'TD1 with a short name line must not return null');
  assert.equal(r.format, 'TD1');
  assert.equal(r.documentNumber.value, 'T12345678');
  assert.equal(r.dateOfBirth.value, '1985-06-30');
  assert.equal(r.expiryDate.value, '2030-06-29');
  assert.equal(r.surname, 'TEST');
  assert.equal(r.givenNames, 'MARIA');
  assert.equal(r.nationality, 'DEU');
  // The trailing 'Q' is a misread '0' — the confusion repair (Q→0)
  // makes the composite pass too, so this MRZ is fully verified.
  assert.equal(r.allChecksOk, true);
  assert.equal(r.documentNumber.checkDigitOk, true);
  assert.equal(r.dateOfBirth.checkDigitOk, true);
});

test('PaddleOCR follow-up: a short all-letters line WITHOUT << is still not an MRZ candidate', () => {
  // The name-line carve-out requires '<<' — a short plain line must
  // never become a candidate, or any two long lines would parse as MRZ.
  assert.equal(parseMrz('NATIONAL IDENTITY CARD\nTEST DOCUMENT'), null);
  assert.equal(parseMrz(['TESTMARIA', '8506302F3006298DEU<<<<<<<<<<<Q']), null);
});

test('Anchor-based: left-truncated row 2 recovers its number from the printed page (check-digit proven)', () => {
  // Real-20 failure mode: the holder photo covers the first 4 chars of
  // row 2 ('A123'), so the strict parser never sees two candidate
  // lines. The anchor finds row 2 by structure; the printed
  // 'Passport No. A12345678' supplies the hidden leading chars, and
  // the ICAO check digit proves the recovery is unique.
  const r = parseMrzAnchored([
    'PASSPORT',
    'Surname TEST',
    'Passport No. A12345678',
    'P<EGYTEST<<AHMED<<MOHAMED<<<<<<<<<<<<<<<<<<<',
    '456784EGY9003222M3205105<<<<<<<<<<<<<<04'
  ]);
  assert.ok(r, 'anchor should find the truncated row 2');
  assert.equal(r.format, 'TD3');
  assert.equal(r.documentNumber.value, 'A12345678');
  assert.equal(r.documentNumber.checkDigitOk, true);
  assert.equal(r.dateOfBirth.value, '1990-03-22');
  assert.equal(r.dateOfBirth.checkDigitOk, true);
  assert.equal(r.expiryDate.value, '2032-05-10');
  assert.equal(r.surname, 'TEST');
  assert.equal(r.givenNames, 'AHMED MOHAMED');
  assert.equal(r.allChecksOk, true, 'reconstructed row 2 passes every check digit');
  assert.ok(r.repairs.some((rep) => rep.field === 'mrz-anchor'), 'truncation must be recorded');
  assert.ok(r.repairs.some((rep) => rep.field === 'documentNumber'), 'recovery must be recorded');
});

test('Anchor-based: ambiguous check-digit recovery returns no number (never guesses)', () => {
  // ICAO example: 'L898902C3' and '1898902C3' share check digit 6, so
  // a truncated row 2 cannot prove which one is real — the number
  // stays empty while the check-proven dates still parse.
  const r = parseMrzAnchored([
    'P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<',
    '02C36UTO7408122F1204159ZE184226B<<<<<10',
    'Passport No. L898902C3'
  ]);
  assert.ok(r, 'anchor still parses the dates');
  assert.equal(r.documentNumber.value, '', 'ambiguous number stays empty');
  assert.equal(r.documentNumber.checkDigitOk, false);
  assert.equal(r.dateOfBirth.value, '1974-08-12');
  assert.equal(r.dateOfBirth.checkDigitOk, true);
  assert.equal(r.expiryDate.value, '2012-04-15');
  assert.equal(r.surname, 'ERIKSSON');
  assert.equal(r.givenNames, 'ANNA MARIA');
  assert.equal(r.allChecksOk, false, 'unproven number + failed composite stay flagged');
});

test('Anchor-based: a lone truncated row 2 (name line lost) still parses its dates', () => {
  const r = parseMrzAnchored(['456784EGY9003222M3205105<<<<<<<<<<<<<<04']);
  assert.ok(r);
  assert.equal(r.documentNumber.value, '', 'no printed source, no recovery — number stays empty');
  assert.equal(r.dateOfBirth.value, '1990-03-22');
  assert.equal(r.expiryDate.value, '2032-05-10');
  assert.equal(r.surname, '', 'no name row — no name is invented');
  assert.equal(r.allChecksOk, false);
});

test('mrzCheckScore counts passing check digits', () => {
  const full = parseMrz([TD3_L1, TD3_L2]);
  assert.ok(full);
  assert.equal(mrzCheckScore(full), 4);
  const broken = parseMrz([TD3_L1, 'L898902C36UTO7408122F1204158ZE184226B<<<<<10']);
  assert.ok(broken);
  assert.ok(mrzCheckScore(broken) < 4, 'a failing expiry check lowers the score');
});
