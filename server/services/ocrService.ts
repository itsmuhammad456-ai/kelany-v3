import { createWorker } from 'tesseract.js';
import fs from 'node:fs';

export interface OcrFieldExtraction {
  value: string;
  confidence: number;
  lowConfidence: boolean;
}

export interface OcrExtractionResult {
  documentType: 'NATIONAL_ID' | 'PASSPORT' | 'OTHER';
  rawText: string;
  overallConfidence: number;
  requiresHumanReview: boolean;
  fields: {
    fullName: OcrFieldExtraction;
    idNumber: OcrFieldExtraction;
    nationality: OcrFieldExtraction;
    dateOfBirth: OcrFieldExtraction;
    issueDate: OcrFieldExtraction;
    expiryDate: OcrFieldExtraction;
    documentType: OcrFieldExtraction;
  };
}

function parseArabicOrEnglishIdText(rawText: string, wordConfidences: number[], avgConfidence: number): OcrExtractionResult {
  const clean = rawText.replace(/\r/g, '\n').trim();
  const lines = clean.split('\n').map((l) => l.trim()).filter(Boolean);

  // Detect Passport MRZ (starts with P< or contains <<<)
  const mrzLines = lines.filter((l) => /P<[A-Z]{3}/.test(l) || (l.includes('<<') && l.length >= 25));
  const isPassport = mrzLines.length >= 1 || /passport|جواز\s*سفر/i.test(clean);

  // Detect Egyptian 14-digit National ID (starts with 2 or 3)
  const normalizedDigits = clean.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
  const egyptIdMatch = normalizedDigits.match(/\b([23]\d{13})\b/);
  const passportNumMatch = clean.match(/\b([A-Z]{1,2}\d{6,9})\b/);

  let idNumber = '';
  let idConf = 0;
  let dob = '';
  let dobConf = 0;
  let nationality = '';
  let natConf = 0;
  let fullName = '';
  let nameConf = 0;
  let issueDate = '';
  let issueConf = 0;
  let expiryDate = '';
  let expiryConf = 0;

  if (egyptIdMatch) {
    idNumber = egyptIdMatch[1];
    idConf = Math.min(95, Math.max(avgConfidence, 82));
    // Derive DOB from Egyptian 14-digit ID: C YY MM DD ...
    const century = idNumber[0] === '2' ? '19' : '20';
    const yy = idNumber.slice(1, 3);
    const mm = idNumber.slice(3, 5);
    const dd = idNumber.slice(5, 7);
    if (Number(mm) >= 1 && Number(mm) <= 12 && Number(dd) >= 1 && Number(dd) <= 31) {
      dob = `${century}${yy}-${mm}-${dd}`;
      dobConf = 88;
    }
    nationality = 'Egyptian';
    natConf = 85;
  } else if (mrzLines.length > 0) {
    const line1 = mrzLines.find((l) => l.startsWith('P<')) || mrzLines[0];
    if (line1.startsWith('P<')) {
      const natCode = line1.slice(2, 5).replace(/</g, '');
      const namesPart = line1.slice(5).split('<<');
      const surname = (namesPart[0] || '').replace(/</g, ' ').trim();
      const given = (namesPart[1] || '').replace(/</g, ' ').trim();
      fullName = `${given} ${surname}`.trim();
      nameConf = fullName ? Math.max(70, avgConfidence) : 30;
      nationality = natCode || 'Unknown';
      natConf = natCode ? 80 : 30;
    }
    if (mrzLines[1] && mrzLines[1].length >= 28) {
      const l2 = mrzLines[1];
      idNumber = l2.slice(0, 9).replace(/</g, '').trim();
      idConf = idNumber ? 82 : 35;
      const dobRaw = l2.slice(13, 19);
      if (/^\d{6}$/.test(dobRaw)) {
        const y = Number(dobRaw.slice(0, 2));
        const prefix = y > 30 ? '19' : '20';
        dob = `${prefix}${dobRaw.slice(0, 2)}-${dobRaw.slice(2, 4)}-${dobRaw.slice(4, 6)}`;
        dobConf = 80;
      }
      const expRaw = l2.slice(21, 27);
      if (/^\d{6}$/.test(expRaw)) {
        expiryDate = `20${expRaw.slice(0, 2)}-${expRaw.slice(2, 4)}-${expRaw.slice(4, 6)}`;
        expiryConf = 80;
      }
    }
  } else if (passportNumMatch) {
    idNumber = passportNumMatch[1];
    idConf = Math.max(55, avgConfidence - 5);
  }

  // Fallback text key-value extraction for both Arabic and English cards
  const dateMatches = normalizedDigits.match(/\b(\d{4}[-/]\d{2}[-/]\d{2}|\d{2}[-/]\d{2}[-/]\d{4})\b/g) || [];
  const normalizeDate = (raw: string) => {
    const p = raw.replace(/\//g, '-').split('-');
    if (p[0].length === 4) return `${p[0]}-${p[1]}-${p[2]}`;
    return `${p[2]}-${p[1]}-${p[0]}`;
  };

  for (const line of lines) {
    if (!fullName && /(?:name|الاسم)\s*[:：\-]?\s*(.+)/i.test(line)) {
      const m = line.match(/(?:name|الاسم)\s*[:：\-]?\s*(.+)/i);
      if (m && m[1].trim().length >= 3) {
        fullName = m[1].trim();
        nameConf = Math.min(92, Math.max(55, avgConfidence));
      }
    }
    if (!nationality && /(?:nationality|الجنسية)\s*[:：\-]?\s*(.+)/i.test(line)) {
      const m = line.match(/(?:nationality|الجنسية)\s*[:：\-]?\s*(.+)/i);
      if (m) {
        nationality = m[1].trim();
        natConf = Math.max(60, avgConfidence);
      }
    }
    if (!dob && /(?:birth|dob|ميلاد)\s*[:：\-]?\s*(\d{2,4}[-/]\d{2}[-/]\d{2,4})/i.test(line)) {
      const m = line.match(/(\d{2,4}[-/]\d{2}[-/]\d{2,4})/);
      if (m) {
        dob = normalizeDate(m[1]);
        dobConf = Math.max(60, avgConfidence);
      }
    }
    if (!issueDate && /(?:issue|إصدار|اصدار)\s*[:：\-]?\s*(\d{2,4}[-/]\d{2}[-/]\d{2,4})/i.test(line)) {
      const m = line.match(/(\d{2,4}[-/]\d{2}[-/]\d{2,4})/);
      if (m) {
        issueDate = normalizeDate(m[1]);
        issueConf = Math.max(58, avgConfidence);
      }
    }
    if (!expiryDate && /(?:exp|expiry|valid|انتهاء|صالحة)\s*[:：\-]?\s*(\d{2,4}[-/]\d{2}[-/]\d{2,4})/i.test(line)) {
      const m = line.match(/(\d{2,4}[-/]\d{2}[-/]\d{2,4})/);
      if (m) {
        expiryDate = normalizeDate(m[1]);
        expiryConf = Math.max(58, avgConfidence);
      }
    }
  }

  // Heuristic if name still blank: pick first non-numeric multi-word line
  if (!fullName) {
    const candidate = lines.find((l) => l.length >= 5 && !/\d{4}/.test(l) && !/republic|identity|passport|بطاقة|جمهورية/i.test(l));
    if (candidate) {
      fullName = candidate;
      nameConf = Math.min(68, avgConfidence);
    }
  }
  if (!dob && dateMatches[0]) {
    dob = normalizeDate(dateMatches[0]);
    dobConf = 52;
  }
  if (!expiryDate && dateMatches.length > 1) {
    expiryDate = normalizeDate(dateMatches[dateMatches.length - 1]);
    expiryConf = 50;
  }

  const docType: 'NATIONAL_ID' | 'PASSPORT' | 'OTHER' = isPassport
    ? 'PASSPORT'
    : egyptIdMatch || /national|هوية|بطاقة|رقم قومي/i.test(clean)
    ? 'NATIONAL_ID'
    : 'OTHER';

  const mkField = (val: string, conf: number): OcrFieldExtraction => ({
    value: val,
    confidence: Math.round(val ? conf : 0),
    lowConfidence: !val || conf < 75
  });

  const fields = {
    fullName: mkField(fullName, nameConf),
    idNumber: mkField(idNumber, idConf),
    nationality: mkField(nationality, natConf),
    dateOfBirth: mkField(dob, dobConf),
    issueDate: mkField(issueDate, issueConf),
    expiryDate: mkField(expiryDate, expiryConf),
    documentType: mkField(docType, docType === 'OTHER' ? 50 : 88)
  };

  const scores = [fields.fullName.confidence, fields.idNumber.confidence, fields.nationality.confidence, fields.dateOfBirth.confidence].filter((s) => s > 0);
  const overallConfidence = scores.length > 0 ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : Math.round(avgConfidence);

  // Sensitive PII or low confidence ALWAYS requires human review before final approval
  const requiresHumanReview =
    overallConfidence < 85 ||
    fields.fullName.lowConfidence ||
    fields.idNumber.lowConfidence ||
    wordConfidences.some((c) => c < 65);

  return {
    documentType: docType,
    rawText: clean,
    overallConfidence,
    requiresHumanReview: true, // Policy: ID/passport OCR always requires explicit human confirmation before creating/updating guest PII
    fields
  };
}

export async function runDocumentOcr(imagePath: string): Promise<OcrExtractionResult> {
  if (!fs.existsSync(imagePath)) {
    throw new Error(`OCR image file not found: ${imagePath}`);
  }

  let rawText = '';
  let avgConfidence = 0;
  const wordConfidences: number[] = [];

  try {
    // Try English + Arabic; if offline/missing ara traineddata, fallback cleanly to eng
    let worker;
    try {
      worker = await createWorker(['eng', 'ara'], 1, { logger: () => {} });
    } catch {
      worker = await createWorker('eng', 1, { logger: () => {} });
    }
    try {
      const result = await worker.recognize(imagePath);
      rawText = result.data.text || '';
      avgConfidence = result.data.confidence || 0;
      const blocks = result.data.blocks || [];
      for (const b of blocks) {
        for (const p of b.paragraphs || []) {
          for (const l of p.lines || []) {
            for (const w of l.words || []) {
              if (typeof w.confidence === 'number') wordConfidences.push(w.confidence);
            }
          }
        }
      }
    } finally {
      await worker.terminate();
    }
  } catch (err) {
    rawText = `OCR_ENGINE_FALLBACK: ${(err as Error).message}`;
    avgConfidence = 0;
  }

  return parseArabicOrEnglishIdText(rawText, wordConfidences, avgConfidence);
}

export { parseArabicOrEnglishIdText };
