// Egyptian marriage certificate (قسيمة زواج) template.
// Two-person document: a husband block and a wife block, each with
// name + national ID + date of birth + nationality, plus the marriage
// itself (date, place, certificate number, registrar/ma'zoun) and
// witnesses (informational). Mechanical (typed) copies only — a
// handwritten original is unsupported in v1 (audit §3.5).
//
// Repairs applied (deterministic, validated against the ID structure):
// - name words glued by Tesseract ("علياختبار") split via
//   splitGluedArabicName; doubled alef ("أاحمد") collapsed.
// - certificate number printed year-first ("2023 /12345") reordered to
//   serial / year ("12345 / 2023").
// - dates with tofu-bracket separators ("2023[]06[]15") normalised.
// - a 14-digit ID read right-to-left (mirrored) is tried reversed.
// Sanity warnings: either spouse under 18 at the marriage date, the two
// IDs identical, either ID structurally invalid, marriage date in the
// future, identical spouse names.
import {
  stripBidiMarks,
  normalizeArabicDigits,
  normalizeOcrDateSeparators,
  splitGluedArabicName,
  collapseDoubleAlef,
  repairArabicName,
  alefTolerantLabel,
  parseEgyptianNationalId,
  type EgyptianIdParse
} from './egyptianId.ts';

export interface MarriagePerson {
  fullName: string;
  idNumber: string;
  dateOfBirth: string;
  nationality: string;
  gender: 'male' | 'female' | '';
  /** The validated 14-digit parse when the ID is structurally valid. */
  id: EgyptianIdParse | null;
}

export interface MarriageCertificateFields {
  husband: MarriagePerson;
  wife: MarriagePerson;
  marriageDate: string;
  marriagePlace: string;
  certificateNumber: string;
  registrar: string;
  witnesses: Array<{ fullName: string; idNumber: string }>;
  warnings: string[];
  sources: Record<string, string>;
}

const DATE_RE = /(\d{4}[-/]\d{2}[-/]\d{2}|\d{2}[-/]\d{2}[-/]\d{4})/;

function normalizeDate(raw: string): string {
  const p = raw.replace(/\//g, '-').split('-');
  const iso = p[0].length === 4 ? `${p[0]}-${p[1]}-${p[2]}` : `${p[2]}-${p[1]}-${p[0]}`;
  // Year plausibility guard: Tesseract misreads Eastern Arabic digits as
  // Western fragments that can form a VALID but absurd date (fixture 02:
  // the Eastern DOB ١٩٨٨-١١-٣٠ read as '01-11-5144' -> '5144-11-01', a
  // false accept). No real Egyptian document carries a date outside
  // 1900-2100; an implausible year means the digits were hallucinated,
  // so the date stays blank for the reviewer instead of wrong.
  // (Proven 2026-12-04.)
  const year = Number(iso.slice(0, 4));
  if (!Number.isFinite(year) || year < 1900 || year > 2100) return '';
  return iso;
}

function isRealIsoDate(iso: string): boolean {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return dt.getUTCFullYear() === Number(m[1]) && dt.getUTCMonth() === Number(m[2]) - 1 && dt.getUTCDate() === Number(m[3]);
}

function tryDate(raw: string): string {
  const dm = normalizeOcrDateSeparators(raw).match(DATE_RE);
  if (!dm) return '';
  const d = normalizeDate(dm[1]);
  return isRealIsoDate(d) ? d : '';
}

const squash = (s: string) => s.replace(/\s+/g, '');

export function looksLikeMarriageCertificate(rawText: string): boolean {
  const normalized = stripBidiMarks(normalizeArabicDigits(rawText));
  if (/MARRIAGE CERTIFICATE/i.test(normalized)) return true;
  if (/قسيمة\s*زواج|عقد\s*زواج|شهادة\s*زواج/i.test(normalized)) return true;
  // Tesseract glues the label: "قسيمةزواج".
  const sq = squash(normalized);
  return sq.includes('قسيمةزواج') || sq.includes('عقدزواج') || sq.includes('شهادةزواج');
}

function repairName(raw: string): string {
  return repairArabicName(raw.replace(/[?\[\]]+/g, ' ').replace(/\s+/g, ' ').trim());
}

/** Find a 14-digit national ID in a line: direct, space-joined fragments, or reversed (RTL mirror). */
function findIdCandidate(line: string): string | null {
  const digitsOnly = line.replace(/\D/g, '');
  if (/^\d{14}$/.test(digitsOnly)) return digitsOnly;
  const runs = line.match(/\d{4,}/g) || [];
  for (const run of runs) {
    if (/^\d{14}$/.test(run)) return run;
    if (run.length === 14) return run;
  }
  // Space-separated fragments: "2920 5150 1023 16" -> join and retry.
  const joined = runs.join('');
  if (/^\d{14}$/.test(joined)) return joined;
  // RTL mirroring: Tesseract sometimes reads the whole digit run
  // right-to-left. A reversed candidate is accepted ONLY if its
  // structure validates (parseEgyptianNationalId below).
  if (digitsOnly.length === 14) return digitsOnly.split('').reverse().join('');
  return null;
}

function extractPerson(lines: string[], role: 'male' | 'female', sources: Record<string, string>, prefix: string): MarriagePerson {
  let fullName = '';
  let idNumber = '';
  let id: EgyptianIdParse | null = null;
  let dob = '';
  let dobSource = '';
  let nationality = '';
  let nameSource = '';
  let idSource = '';

  for (const line of lines) {
    if (!fullName) {
      // "الاسم" is often read "الإسم" (hamza-alef) — the label regex is
      // alef-tolerant; the VALUE keeps the original text.
      const m = line.match(new RegExp(`^(?:${alefTolerantLabel('الاسم')}|اسم)\\s*[:：.\\-ـ]?\\s*(.+)`));
      if (m && m[1].trim().length >= 3 && /[\u0600-\u06FF]/.test(m[1])) {
        fullName = repairName(m[1]);
        nameSource = line;
      }
    }
    if (!idNumber) {
      const m = line.match(/(?:الرقم\s*القومي|الرقم|رقم\s*قومي)\s*[:：.\-ـ]?\s*(.+)/);
      const hay = m ? m[1] : line;
      const cand = findIdCandidate(hay);
      if (cand) {
        const parsed = parseEgyptianNationalId(cand);
        if (parsed) {
          idNumber = cand;
          id = parsed;
          idSource = line;
        } else if (!idNumber) {
          // Keep the first 14-digit run as an unverified reading — the
          // reviewer corrects it; never silently drop a number.
          idNumber = cand;
          idSource = line;
        }
      }
    }
    if (!dob) {
      const m = line.match(/(?:تاريخ\s*الميلاد|الميلاد|ميلاد)\s*[:：.\-ـ]?\s*(.+)/);
      if (m) {
        const d = tryDate(m[1]);
        if (d) {
          dob = d;
          dobSource = line;
        }
      }
    }
    if (!nationality) {
      const m = line.match(/^(?:الجنسية|جنسية)\s*[:：.\-ـ]?\s*(.+)/);
      if (m && /[\u0600-\u06FFA-Za-z]/.test(m[1])) {
        const v = m[1].trim().replace(/[?\[\]]/g, '').trim();
        nationality = /^(مصري|مصرية|Egyptian)$/i.test(v) ? 'Egyptian' : v;
        sources[`${prefix}.nationality`] = line;
      }
    }
  }

  // The ID-derived DOB is authoritative when the ID is structurally
  // valid (the encoded DOB is part of the validated structure). A
  // printed DOB that disagrees is a warning, not an override.
  if (id && id.dateOfBirth) {
    if (dob && dob !== id.dateOfBirth) {
      sources[`${prefix}.dobMismatch`] = `printed ${dob} vs ID-derived ${id.dateOfBirth}`;
    }
    dob = id.dateOfBirth;
  }
  if (nameSource) sources[`${prefix}.fullName`] = nameSource;
  if (idSource) sources[`${prefix}.idNumber`] = idSource;
  if (dobSource) sources[`${prefix}.dateOfBirth`] = dobSource;

  return {
    fullName,
    idNumber,
    dateOfBirth: dob,
    nationality,
    gender: id ? id.gender : role,
    id
  };
}

export function extractMarriageCertificateFields(rawText: string): MarriageCertificateFields {
  const normalized = stripBidiMarks(normalizeArabicDigits(rawText.replace(/\r/g, '\n')));
  const lines = normalized.split('\n').map((l) => l.trim()).filter(Boolean);
  const warnings: string[] = [];
  const sources: Record<string, string> = {};

  // Split into husband / wife blocks at the section headers. "الزوجة"
  // starts with "الزوج", so the wife header is tested FIRST. Headers
  // are compared with alefs normalised (Tesseract reads "الزوج" as
  // "ألزوج" and vice versa).
  const normAlefs = (s: string) => s.replace(/[اأإآٱ]/g, 'ا');
  const isWifeHeader = (l: string) => {
    const s = normAlefs(squash(l));
    return s === 'الزوجة' || s.startsWith('بياناتالزوجة') || s.startsWith('الزوجة:');
  };
  const isHusbandHeader = (l: string) => {
    const s = normAlefs(squash(l));
    return s === 'الزوج' || s.startsWith('بياناتالزوج') || s.startsWith('الزوج:');
  };
  let husbandIdx = lines.findIndex(isHusbandHeader);
  let wifeIdx = lines.findIndex(isWifeHeader);
  if (husbandIdx < 0 || wifeIdx < 0) {
    // Fallback: split at the second "الاسم" line (first person =
    // husband, second = wife) — headers are sometimes unread.
    const nameIdx = lines.map((l, i) => (new RegExp(`^${alefTolerantLabel('الاسم')}\\s*[:：.\\-ـ]`).test(l) ? i : -1)).filter((i) => i >= 0);
    if (nameIdx.length >= 2) {
      // Marriage block = lines before the first الاسم line (cert number,
      // marriage date/place sit above the spouse blocks).
      husbandIdx = nameIdx[0];
      wifeIdx = nameIdx[1];
    } else {
      husbandIdx = husbandIdx < 0 ? 0 : husbandIdx;
      wifeIdx = wifeIdx < 0 ? Math.ceil(lines.length / 2) : wifeIdx;
    }
  }
  const witnessIdx = lines.findIndex((l) => /الشاهد/.test(l));
  // Each block follows its OWN header, wherever it is in the text
  // (RTL reading order can put the wife block first). The marriage
  // block is everything before the first spouse header.
  const firstHeader = Math.min(husbandIdx, wifeIdx);
  const headLines = lines.slice(0, firstHeader);
  const blockAfter = (hdrIdx: number) => {
    const nextHdr = [wifeIdx, husbandIdx, witnessIdx].filter((i) => i > hdrIdx);
    const end = nextHdr.length ? Math.min(...nextHdr) : lines.length;
    return lines.slice(hdrIdx, end).filter((l) => !isHusbandHeader(l) && !isWifeHeader(l));
  };
  const husbandLines = blockAfter(husbandIdx);
  const wifeLines = blockAfter(wifeIdx);

  const husband = extractPerson(husbandLines, 'male', sources, 'husband');
  const wife = extractPerson(wifeLines, 'female', sources, 'wife');

  // Marriage block (before the husband header).
  let marriageDate = '';
  let marriagePlace = '';
  let certificateNumber = '';
  let registrar = '';
  for (const line of headLines) {
    if (!certificateNumber) {
      const m = line.match(/رقم\s*القسيمة\s*[:：.\-ـ]?\s*(.+)/);
      if (m) {
        let v = m[1].trim().replace(/\[\]/g, '/').replace(/\s+/g, ' ').trim();
        // Printed year-first ("2023 /12345") — reorder to serial / year.
        const ym = v.match(/^(\d{4})\s*\/\s*(\d{4,5})$/);
        if (ym && (ym[1].startsWith('19') || ym[1].startsWith('20'))) {
          v = `${ym[2]} / ${ym[1]}`;
        }
        certificateNumber = v;
        sources.certificateNumber = line;
      }
    }
    if (!marriageDate) {
      const m = line.match(/تاريخ\s*الزواج\s*[:：.\-ـ]?\s*(.+)/);
      if (m) {
        const d = tryDate(m[1]);
        if (d) {
          marriageDate = d;
          sources.marriageDate = line;
        }
      }
    }
    if (!marriagePlace) {
      const m = line.match(/مكان\s*الزواج\s*[:：.\-ـ]?\s*(.+)/);
      if (m && m[1].trim().length >= 2) {
        marriagePlace = m[1].trim().replace(/[?\[\]]/g, '').trim();
        sources.marriagePlace = line;
      }
    }
    if (!registrar) {
      const m = line.match(new RegExp(`(?:${alefTolerantLabel('المأذون')}|اسم\\s*${alefTolerantLabel('المأذون')})\\s*[:：.\\-ـ]?\\s*(.+)`));
      if (m && m[1].trim().length >= 3) {
        registrar = repairName(m[1]);
        sources.registrar = line;
      }
    }
  }

  // Witnesses (informational): name + optional national ID.
  const witnesses: Array<{ fullName: string; idNumber: string }> = [];
  for (const line of lines) {
    const m = line.match(/الشاهد\s*(?:الأول|الثاني|الثالث)?\s*[:：.\-ـ]?\s*(.+)/);
    if (!m) continue;
    let rest = m[1].trim();
    let wid = '';
    const idm = rest.match(/الرقم\s*القومي\s*[:：.\-ـ]?\s*(\d{14})/);
    if (idm) {
      wid = idm[1];
      rest = rest.slice(0, idm.index).trim();
    }
    rest = rest.replace(/\[\]/g, ' ').replace(/\s+/g, ' ').trim();
    if (rest.length >= 3) witnesses.push({ fullName: repairName(rest), idNumber: wid });
  }

  // Sanity warnings (minimum marriage age 18, audit §3.5).
  if (husband.idNumber && husband.idNumber === wife.idNumber) {
    warnings.push('Husband and wife national IDs are identical — one of them was misread');
  }
  if (husband.idNumber && !husband.id) {
    warnings.push('Husband national ID failed structural validation — verify it manually');
  }
  if (wife.idNumber && !wife.id) {
    warnings.push('Wife national ID failed structural validation — verify it manually');
  }
  if (marriageDate) {
    const md = new Date(`${marriageDate}T00:00:00Z`);
    if (md.getTime() > Date.now()) warnings.push('Marriage date is in the future — verify it');
    const ageAt = (dob: string) => {
      if (!dob) return null;
      return (md.getTime() - new Date(`${dob}T00:00:00Z`).getTime()) / (365.25 * 24 * 3600 * 1000);
    };
    const ha = ageAt(husband.dateOfBirth);
    const wa = ageAt(wife.dateOfBirth);
    if (ha !== null && ha < 18) warnings.push(`Husband was ${ha.toFixed(1)} years old at the marriage date (minimum 18) — verify the dates`);
    if (wa !== null && wa < 18) warnings.push(`Wife was ${wa.toFixed(1)} years old at the marriage date (minimum 18) — verify the dates`);
  }
  if (husband.fullName && husband.fullName === wife.fullName) {
    warnings.push('Husband and wife names are identical — one of them was misread');
  }
  if (!husband.fullName || !wife.fullName) warnings.push('One spouse name was not read — enter it manually');
  if (!husband.idNumber || !wife.idNumber) warnings.push('One spouse national ID was not read — enter it manually');

  return { husband, wife, marriageDate, marriagePlace, certificateNumber, registrar, witnesses, warnings, sources };
}
