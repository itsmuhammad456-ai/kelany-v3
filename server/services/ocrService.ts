// OCR orchestration: preprocess -> OCR engine (pooled Tesseract by
// default, PaddleOCR-ONNX behind the `ocr_engine` setting) ->
// deterministic parsers (MRZ, Egyptian ID) -> honest confidences.
// - No fabricated confidence floors: a field's confidence is the measured
//   OCR confidence (or the source field's, for deterministically derived
//   fields); unverified fields are marked verified:false.
// - requiresHumanReview is COMPUTED from quality signals (low confidence,
//   failed MRZ checks, invalid ID structure, repairs, missing required
//   fields). The workflow-level review gate (every scan stays
//   PENDING_REVIEW until a supervisor approves) is unchanged and lives in
//   the route — this flag only tells the reviewer how much to trust the
//   machine's reading.
// - Engine failure THROWS OcrEngineError (the route maps it to 502 and
//   stores no row). Nothing like `OCR_ENGINE_FALLBACK:` is ever stored.
import fs from 'node:fs';
import sharp from 'sharp';
import { parseMrz, detectMrzLines, parseMrzAnchored, mrzCheckScore, type MrzParseResult, type MrzRepair } from './mrzParser.ts';
import {
  extractEgyptianIdFields,
  normalizeArabicDigits,
  stripBidiMarks,
  repairArabicName,
  alefTolerantLabel,
  parseEgyptianNationalId,
  type EgyptianIdParse
} from './egyptianId.ts';
import { extractEgyptianIdBackFields, looksLikeIdBack, type EgyptianIdBackFields, type MaritalStatusValue } from './egyptianIdBack.ts';
import {
  extractMarriageCertificateFields,
  looksLikeMarriageCertificate,
  type MarriageCertificateFields
} from './marriageCertificate.ts';
import { preprocessImage, cropMrzBand, cropIdStripBand, resizeOnlyImage, preprocessMinimal, preprocessedLooksBlank, boundOcrInputSize, probeBlankImage, PreprocessError } from './ocrPreprocess.ts';
import { detectAndFlatten, type DetectedQuad } from './cardDetect.ts';
import { cropUnwarpedStrip, pickBetterDigitRead } from './unwarpedStrip.ts';
import { locateMrzBand } from './mrzBand.ts';
import { imageSharpnessScore, type ImageSharpness } from './imageSharpness.ts';
import { readIdStrip, digitReadConfidence, dobPrefixFromDob, dobPrefixMatches, loadTemplateBank, type DigitReadResult } from './digitReader.ts';
import {
  compoundPartsOf,
  isExactDictionaryWord,
  normalizeName,
  splitGluedNameWords,
  weightedEditDistance
} from './nameDictionary.ts';
import { correctLatinNameField } from './latinNameDictionary.ts';
import {
  EGY_ID_FRONT_ZONES,
  EGY_ID_FRONT_TOP_NAME_ZONE,
  EGY_ID_BACK_ZONE_MAP,
  cropZone,
  orientedBuffer,
  mapZoneToFlattened,
  extractNameFromZoneText,
  extractNumberCandidates,
  mergeNameField,
  mergeNumberField,
  mergeBackMaritalFields,
  resolveNameDispute,
  type DigitReadSummary,
  type MergedField,
  type NumberPrimary,
  type ZoneEngineText,
  type ZonePrimary
} from './ocrZones.ts';
import { getOcrPool, OcrEngineError, type OcrJobResult, type RecognizeOptions } from './ocrWorkerPool.ts';
import { runDigitLadder, cropBottomStripOriginal, digitLadderEvidence, runLazyNidPath, lazyNidEvidence, type DigitLadderResult, type LazyNidResult } from './digitLadder.ts';
import { unionMergeTexts, levenshtein } from './unionMerge.ts';
import { getPaddleEngine, describeOnnxModels, PADDLE_ENGINE_NAME, PADDLE_ENGINE_NAME_NO_CLS } from './paddleOcrEngine.ts';
import { extractTemplateSignals, mergeTemplateSignals, scoreTemplate } from './templateClassify.ts';
import { pickLanguageSet, describeLangPath, LANGUAGE_SETS, type LanguageSetId } from './ocrLanguages.ts';
import { isSupportedImage } from './ocrUploadValidation.ts';
import { COUNTRY_CODES, nationalityName, nationalityNameAr } from './countryCodes.ts';
import { APP_VERSION } from '../version.ts';

export { shutdownOcrPool } from './ocrWorkerPool.ts';
export { shutdownPaddleEngine } from './paddleOcrEngine.ts';
export { OcrEngineError };

export interface OcrFieldExtraction {
  value: string;
  confidence: number;
  lowConfidence: boolean;
  /** Passed structural / check-digit validation (MRZ checks, ID structure). */
  verified: boolean;
  /** Raw OCR line this field came from, when known (review provenance). */
  source?: string;
  /**
   * Focus track (dual-engine zones): the server flags the field as
   * needing mandatory manual review. While set on the name or the
   * national number, the modal blocks approval until the receptionist
   * edits the field or confirms it explicitly.
   */
  needsReview?: boolean;
  /** Focus track — dual-engine agreement (Paddle primary, Tesseract cross-check). */
  engineAgreement?: 'agree' | 'disagree' | 'single';
}

export type OcrTemplate = 'EGY_ID_FRONT' | 'EGY_ID_BACK' | 'PASSPORT_MRZ' | 'PASSPORT_VISUAL' | 'GENERIC' | 'MARRIAGE_CERT';

export interface OcrExtractionResult {
  documentType: 'NATIONAL_ID' | 'PASSPORT' | 'OTHER';
  template: OcrTemplate;
  /**
   * How the template was decided (depth-2 track 3): 'text-anchor' when a
   * text anchor fired (14-digit ID, MRZ, back/marriage markers, client
   * templateId/side), 'score' when the text-only parse was GENERIC and
   * the score-based classifier (templateClassify.ts) upgraded it from
   * pooled weak signals. 'score' templates are layout evidence only —
   * every field they unlock stays review-gated.
   */
  templateClassification?: { method: 'text-anchor' | 'score'; template: OcrTemplate; reasons: string[] };
  /**
   * Manual zones (zones track, 2026-12-06): the boxes the receptionist
   * drew for this scan, echoed back so the review screen can draw them
   * over the photo and the stored document keeps them. Present only on
   * zones scans.
   */
  zones?: UserZones;
  side?: 'front' | 'back';
  rawText: string;
  overallConfidence: number;
  requiresHumanReview: boolean;
  fields: {
    fullName: OcrFieldExtraction;
    fullNameAr: OcrFieldExtraction;
    idNumber: OcrFieldExtraction;
    nationality: OcrFieldExtraction;
    dateOfBirth: OcrFieldExtraction;
    issueDate: OcrFieldExtraction;
    expiryDate: OcrFieldExtraction;
    documentType: OcrFieldExtraction;
    gender: OcrFieldExtraction;
    address: OcrFieldExtraction;
    governorate: OcrFieldExtraction;
    /** ID-back only: factory number (unverified OCR reading). */
    factoryNumber: OcrFieldExtraction;
    /** Marriage certificate only: the wife (second person). */
    spouseFullName: OcrFieldExtraction;
    spouseIdNumber: OcrFieldExtraction;
    spouseDateOfBirth: OcrFieldExtraction;
    spouseNationality: OcrFieldExtraction;
    /** Marriage certificate only. */
    marriageDate: OcrFieldExtraction;
    marriagePlace: OcrFieldExtraction;
    certificateNumber: OcrFieldExtraction;
    registrar: OcrFieldExtraction;
    /**
     * ID back only (present only when the template is EGY_ID_BACK —
     * the modal renders these two fields only when the extraction
     * carries them): marital status and the husband's name from a
     * wife's card back, merged from the dual-engine zone pass.
     */
    maritalStatus?: OcrFieldExtraction;
    /** ID back only: husband's name from a wife's card back. */
    husbandName?: OcrFieldExtraction;
  };
  mrz: MrzParseResult | null;
  egyptianId: EgyptianIdParse | null;
  /** Marriage certificate: husband/wife blocks + marriage details. */
  marriage?: MarriageCertificateFields;
  /** ID back: printed fields (PDF417 is out of scope). */
  idBack?: EgyptianIdBackFields;
  repairs: MrzRepair[];
  warnings: string[];
  processingMs: number;
  languageSet: LanguageSetId;
  engine: string;
  preprocessingSteps: string[];
  lowResolutionSource: boolean;
  /**
   * Per-scan diagnostics (set by runDocumentOcr, also logged server-side
   * and returned in the scan API response): which build ran, where the
   * language data actually came from (+ per-file sizes), what the
   * preprocessed image looked like (mean/stddev — a blank output is
   * mean ~255 / stddev ~0), and how much text each pass returned.
   * This is what turns "0% on a perfect photo" from a guess into a
   * readable fact on the next scan from the failing machine.
   */
  diagnostics?: OcrScanDiagnostics;
}

/** One scan's diagnostic record — logged and returned with the result. */
export interface OcrScanDiagnostics {
  version: string;
  langPathSource: 'bundled' | 'cache' | 'cdn';
  langPath: string | null;
  langFiles: Array<{ lang: string; size: number; ok: boolean }>;
  preprocessed: { width: number; height: number; mean: number; stddev: number; angleCorrected: number; steps: string[] };
  firstPassChars: number;
  retry: 'none' | 'raw-resize';
  retryChars: number | null;
  /**
   * Preprocessing variant race (structural fix 2026-12-04): which
   * retry candidates ran, in order, and which one (if any) won under
   * the strict-superset rule. `retry` keeps its legacy meaning (the
   * raw-resize retry ran) so the pinned diagnostics tests hold.
   */
  retryVariants: string[];
  retryWinner: 'first' | 'raw-resize' | 'minimal';
  /**
   * Card detection (structural fix 2026-12-04): whether the document
   * rectangle was found and flattened before the pipeline ran, how
   * many documents were detected, and the largest quad's share of the
   * frame (null when no quad was found).
   */
  cardDetect: { applied: boolean; quads: number; quadAreaFrac: number | null; multiCard: boolean };
  /**
   * Crop-first mode (2026-12-05): the uploaded image was already a
   * cropped/flattened card, so card detection was skipped.
   */
  cropped?: boolean;
  /** MRZ band method: 'det' (detected strip) or 'geometric' (bottom 35%); null when the MRZ pass never ran. */
  mrzBandMethod: 'det' | 'geometric' | null;
  /**
   * Image sharpness (track 3, 2026-12-04): Laplacian variance of the
   * original photo (V2's image_sharpness_score, threshold 25). A
   * diagnostic hint only — a soft photo is NEVER a scan failure.
   */
  sharpness?: ImageSharpness;
  /**
   * Digit-strip comparison (depth-2 track, 2026-12-04): which strip the
   * chosen digit-reader result came from, and both strips' evidence
   * (metrics only — mean MSE, top-1/beam agreement, abstention reason;
   * no numbers). Null when the front zone pass never ran (non-front
   * templates) or the legacy fallback ran instead.
   */
  digitStrip?: {
    source: 'flattened' | 'unwarped';
    flat: { hasNumber: boolean; meanMse: number; agree: number; gateReason: string };
    unwarped: { hasNumber: boolean; meanMse: number; agree: number; gateReason: string } | null;
    /** Port track (2026-12-04): Tesseract digit ladder evidence (metrics only — never a number). */
    ladder: { attempted: boolean; found: boolean; bestLen: number; attempts: number; multiscale1xRan: boolean; ms: number };
    /** Card-detection track (2026-12-05): lazy NID path evidence (metrics only — never a number). */
    lazy: { attempted: boolean; found: boolean; bestLen: number; attempts: number; stripsAttempted: number; stripFound: string | null; ms: number };
  };
  /**
   * Union merge (port track, 2026-12-04): lines merged across the tried
   * preprocessing variants, near-duplicates dropped, variants that
   * contributed, and the fields the union parse filled (empty in the
   * winner parse). Absent when only one variant ran.
   */
  union?: { lines: number; dropped: number; variants: number; filledFields: string[] };
  /**
   * Engine failures swallowed by the zone pass (2026-12-20): engine +
   * zone + reason strings, never PII. Present only when a zone engine
   * or the digit reader threw — the signal that was missing when the
   * Paddle native library was absent from the Vercel bundle.
   */
  engineFailures?: string[];
  /**
   * Score-based template classification (depth-2 track 3): how the
   * template was decided and, when a Paddle classification pass ran,
   * how long it took (ms). Absent on old callers that build the
   * diagnostics object themselves.
   */
  templateClassification?: { method: 'text-anchor' | 'score'; template: OcrTemplate; reasons: string[] };
  templateClassMs?: number | null;
  /** The preprocessed image the engine actually saw looked blank (mean/stddev degenerate) — a preprocessing-erasure signal. */
  preprocessedBlank: boolean;
  rawTextLen: number;
  fieldsFilled: number;
  overallConfidence: number;
  processingMs: number;
}

export interface ScanOptions {
  documentType?: string;
  languageHint?: string;
  mode?: 'fast' | 'accurate';
  side?: 'front' | 'back';
  /** Client template id (EGY_ID_FRONT / EGY_ID_BACK / MARRIAGE_CERT / PASSPORT / GENERIC_ID). */
  templateId?: string;
  /**
   * OCR engine for this scan. 'tesseract' (default) = the pooled
   * Tesseract workers; 'paddle' = PaddleOCR-ONNX (det-v3 + rec-ar-v3).
   * The route resolves this from the `ocr_engine` setting (default
   * 'tesseract'); env OCR_ENGINE is the fallback for tests/scripts.
   * PaddleOCR stays behind the flag: on the 49-image specimen set
   * (2026-12-04 final comparison) it scored 73.9% field accuracy
   * with 16 false accepts vs Tesseract's 83.9% / 5, at ~2x the time.
   */
  engine?: 'paddle' | 'tesseract';
  /**
   * Dual-engine zone pass for Egyptian ID fronts/backs (default
   * true): crop the measured name/number/marital/husband zones and
   * run BOTH engines on each, merging under the zone contract
   * (ocrZones.ts). The `ocr_engine` default stays Tesseract — the
   * zone pass is a behaviour of the scan path, not a change of the
   * default engine. Set false for the before/after measurement
   * (legacy digit-reader fallback only) and for tests that pin the
   * old behaviour.
   */
  dualEngineZones?: boolean;
  /**
   * Crop-first mode (2026-12-05): the uploaded image IS already a
   * cropped/flattened card (the user cropped it in the modal, sent it
   * pre-cropped, or scanned it flat). Card detection is skipped
   * entirely — the zones / template reader run directly on the image,
   * which is also faster (no detection pass, no preprocessing race).
   */
  cropped?: boolean;
  /**
   * Manual zones (zones track, 2026-12-06): the receptionist drew the
   * name + national-number boxes (front) or the husband-name box
   * (back) on the photo in the modal, and the server reads ONLY those
   * regions — no card detection, no whole-page pass. The fallback the
   * user asked for when the crop itself fails ("حدّد المناطق بنفسك").
   */
  zones?: UserZones;
}

/**
 * One user-drawn zone, RELATIVE coordinates 0–1 on the uploaded image
 * (origin top-left). Relative, never pixels: the modal draws the boxes
 * on a downscaled display, and the server may upscale the image before
 * reading — relative coords survive both. Mirrors CardZone (ocrZones.ts)
 * but lives here so the route + client + service share one shape.
 */
export interface UserZone {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Manual zones for one scan (zones track, 2026-12-06). */
export interface UserZones {
  /** Front: the printed name lines. */
  name?: UserZone;
  /** Front: the 14-digit number row. */
  number?: UserZone;
  /** Back (wife's card): the husband-name band. */
  husbandName?: UserZone;
}

/**
 * Validate user-drawn zones (pure — unit-tested, and called by the
 * route before any engine runs). Returns an error message, or null
 * when the zones are usable: at least one zone, each with finite
 * in-range numbers, at least 2% of the image on each side (a smaller
 * box is a slip, not a region), and fully inside the image. A bad
 * zones payload is a 400, never a scan — a mis-drawn box must not
 * silently read the wrong part of the card.
 */
export function validateUserZones(zones: unknown): string | null {
  if (!zones || typeof zones !== 'object' || Array.isArray(zones)) {
    return 'zones: expected an object with name / number / husbandName boxes';
  }
  const z = zones as Record<string, unknown>;
  const keys = ['name', 'number', 'husbandName'] as const;
  const present = keys.filter((k) => z[k] !== undefined);
  if (present.length === 0) return 'zones: draw at least one region (name, number, or husband name)';
  for (const k of present) {
    const v = z[k] as Record<string, unknown> | null;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return `zones.${k}: expected {x, y, width, height}`;
    for (const f of ['x', 'y', 'width', 'height'] as const) {
      if (typeof v[f] !== 'number' || !Number.isFinite(v[f] as number)) return `zones.${k}.${f}: must be a number`;
    }
    const { x, y, width, height } = v as unknown as UserZone;
    if (width < 0.02 || height < 0.02) return `zones.${k}: too small — draw a box around the whole value`;
    if (x < 0 || y < 0 || x + width > 1 || y + height > 1) return `zones.${k}: must stay inside the photo`;
  }
  return null;
}

export type OcrEngineChoice = 'paddle' | 'tesseract';

export function resolveOcrEngine(opts: { engine?: 'paddle' | 'tesseract' } = {}): OcrEngineChoice {
  if (opts.engine === 'tesseract' || opts.engine === 'paddle') return opts.engine;
  const env = (process.env.OCR_ENGINE || '').trim().toLowerCase();
  if (env === 'paddle') return 'paddle';
  return 'tesseract';
}

/**
 * Wrong-side warning (2026-12-20): the receptionist picked the card
 * FRONT but photographed the BACK (or vice versa). Back detection
 * overrides the client template, so the scan silently returned the
 * other side's fields — name + national number empty with no hint
 * why (Muhammad's phone test: frame on the back, UI said الوجه).
 * Returns an Arabic retake warning, or null when sides agree.
 * Pure — unit-tested.
 */
export function sideMismatchWarning(
  clientTemplateId: string | undefined,
  detectedTemplate: OcrTemplate
): string | null {
  if (clientTemplateId === 'EGY_ID_FRONT' && detectedTemplate === 'EGY_ID_BACK') {
    return 'يبدو أن الصورة لظهر البطاقة بينما اخترت الوجه — الاسم والرقم القومي على الوجه. أعد التصوير بوجه البطاقة، أو غيّر نوع المستند إلى ظهر البطاقة.';
  }
  if (clientTemplateId === 'EGY_ID_BACK' && detectedTemplate === 'EGY_ID_FRONT') {
    return 'يبدو أن الصورة لوجه البطاقة بينما اخترت الظهر — الحالة الاجتماعية واسم الزوج على الظهر. أعد التصوير بظهر البطاقة، أو غيّر نوع المستند إلى وجه البطاقة.';
  }
  return null;
}

/**
 * Route one recognise call to the right engine. Both engines return the
 * same OcrJobResult shape, so the orchestration below is engine-blind.
 * Two calls NEVER go to Paddle, whatever the setting:
 * - the MRZ band ('mrz'): the Arabic rec dict has no '<', and MRZ check
 *   digits need the filler — to this model the filler is invisible
 *   (it reads 'P<EGY...' as 'PEGY...'), so the MRZ crop always uses
 *   the Tesseract pool (eng-only, '<' whitelist).
 * - CJK language sets: rec-ar has no CJK characters; a Chinese/Japanese
 *   document falls back to the Tesseract pool, which can load chi_sim.
 */
async function recognizeWithEngine(
  image: Buffer,
  opts: RecognizeOptions,
  kind: 'main' | 'mrz',
  engineChoice: OcrEngineChoice
): Promise<OcrJobResult> {
  const useTesseract =
    engineChoice === 'tesseract' || kind === 'mrz' || opts.languageSet.startsWith('cjk');
  if (useTesseract) return await getOcrPool().recognize(image, opts);
  return await getPaddleEngine().recognize(image, opts);
}

/** Engine name reported on a scan result (first-pass engine). */
function isPaddleEngineName(name: string): boolean {
  return name === PADDLE_ENGINE_NAME || name === PADDLE_ENGINE_NAME_NO_CLS;
}

/**
 * Template-classification pass (depth-2 track 3): one Paddle det+rec
 * run over the WHOLE photo (resized to a 1600px long edge), returning
 * its text for the signal pool. The whole photo — not the flattened
 * card — because the detected quad is a text fragment that often
 * excludes the header (measured: the flattened crop misses the header
 * on fronts whose whole-photo Paddle text reads it). The flattened
 * card's own text is already in the pool via bestText/passTexts.
 * Paddle is used regardless of the ocr_engine setting (like cardDetect
 * already does): its rec-ar model reads Arabic headers and Latin MRZ
 * labels in a single pass. Never throws for a bad image — callers
 * catch and keep GENERIC.
 */
async function classifyPhotoText(photo: Buffer): Promise<string> {
  const meta = await sharp(photo).metadata();
  const longEdge = Math.max(meta.width || 0, meta.height || 0);
  let img = photo;
  if (longEdge > 1600) {
    img = await sharp(photo)
      .resize({ width: 1600, height: 1600, fit: 'inside', kernel: 'lanczos3' })
      .jpeg({ quality: 90 })
      .toBuffer();
  }
  const res = await getPaddleEngine().recognize(img, { languageSet: 'core', psm: '11' });
  return res.text || '';
}

const LOW_CONF_THRESHOLD = 75;

function mkField(
  value: string,
  confidence: number,
  verified: boolean,
  source?: string,
  /** Positive evidence the value is suspect (failed check digit, repaired
   * name line, keyword-only classification) — forces lowConfidence even
   * when the OCR engine was confident. Without this, fixture 08's
   * corrupted DOB (check digit failing) read at conf 90 as trustworthy. */
  forceLowConfidence = false
): OcrFieldExtraction {
  const conf = Math.round(Math.max(0, Math.min(100, confidence)));
  return {
    value,
    confidence: value ? conf : 0,
    lowConfidence: !value || conf < LOW_CONF_THRESHOLD || forceLowConfidence,
    verified: Boolean(value) && verified,
    ...(source ? { source } : {})
  };
}

const DATE_RE = /\b(\d{4}[-/]\d{2}[-/]\d{2}|\d{2}[-/]\d{2}[-/]\d{4})\b/;

/**
 * OcrFieldExtraction from a ScoredField (ID-back focus fields, 0..1
 * confidence). The dual-engine zone pass overwrites these with its
 * merged values; this is the single-engine whole-page fallback.
 */
function scoredToField(
  value: string | null,
  confidence01: number,
  needsReview: boolean,
  source?: string
): OcrFieldExtraction {
  const conf = Math.round(Math.max(0, Math.min(1, confidence01)) * 100);
  return {
    value: value ?? '',
    confidence: value ? conf : 0,
    lowConfidence: !value || conf < LOW_CONF_THRESHOLD || needsReview,
    verified: false,
    needsReview,
    engineAgreement: 'single',
    ...(source ? { source } : {})
  };
}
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

/**
 * Passport visual-name cross-check (structural fix 2026-12-04): does
 * the MRZ name agree with the VISIBLE page text? The MRZ name line
 * carries no check digit, so a misread name passes every MRZ check —
 * on the real-20 set 9/11 passport names were wrong and UNFLAGGED.
 * Agreement = the MRZ surname AND at least one given-name token
 * appear as whole words in the text with the MRZ lines removed
 * (via detectMrzLines — otherwise the MRZ line itself would "agree"
 * with itself). The visual text is the whole page text, not a
 * label-parsed name: passport visual zones are "Surname / Given
 * names" headers, not "Name:" values, so the generic label loop never
 * captured them. Token presence (not exact string equality) is the
 * signal: OCR may split or merge words, and transliteration differs
 * from the printed form. A false agreement is still possible, which
 * is why the trust rule ALSO requires all MRZ checks to pass and
 * confidence >= 90.
 */
export function mrzNameAgreesWithVisual(mrz: MrzParseResult, cleanText: string): boolean {
  const surname = (mrz.surname || '').toUpperCase().replace(/[^A-Z]/g, '');
  const givens = (mrz.givenNames || '')
    .toUpperCase()
    .split(/[^A-Z]+/)
    .filter((w) => w.length >= 2);
  if (!surname || givens.length === 0) return false;
  const mrzLines = new Set(detectMrzLines(cleanText));
  const visual = cleanText
    .split('\n')
    .filter((l) => !mrzLines.has(l.trim()))
    .join('\n')
    .toUpperCase();
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hasWord = (w: string) => new RegExp(`\\b${escapeRe(w)}\\b`).test(visual);
  if (!hasWord(surname)) return false;
  return givens.some((g) => hasWord(g));
}

/**
 * Nationality visual cross-check (flags-all track 2026-12-04): does
 * the VISIBLE page text corroborate the MRZ nationality code? The
 * code carries NO check digit — neither its own field check nor the
 * MRZ composite covers it (TD3 composite = doc number + DOB + expiry
 * + optional data; TD1/TD2 the same shape) — so a misread code that
 * lands on another valid code used to read as verified=true from a
 * mere dictionary hit, at the page-average confidence. Corroboration
 * = the 3-letter code, the English nationality name, or the Arabic
 * name appears in the visual text with the MRZ lines removed first
 * (same removal as mrzNameAgreesWithVisual — otherwise the MRZ line
 * itself would "agree" with itself). Lenient by design: it only
 * clears the flag, it never proves the value.
 */
export function mrzNationalityAgreesWithVisual(mrz: MrzParseResult, cleanText: string): boolean {
  const code = (mrz.nationality || '').toUpperCase().replace(/[^A-Z]/g, '');
  if (code.length !== 3) return false;
  const mrzLines = new Set(detectMrzLines(cleanText));
  const visual = cleanText
    .split('\n')
    .filter((l) => !mrzLines.has(l.trim()))
    .join('\n');
  const visualUpper = visual.toUpperCase();
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`\\b${escapeRe(code)}\\b`).test(visualUpper)) return true;
  const enName = mrz.nationalityName;
  if (enName && new RegExp(`\\b${escapeRe(enName.toUpperCase())}\\b`).test(visualUpper)) return true;
  // Arabic has no \b word boundary in JS regexes: a substring match
  // on the normalised visual text (the name is long enough that a
  // coincidental substring is unlikely, and this only CLEARS a flag).
  const arName = nationalityNameAr(code);
  if (arName && normalizeName(visual).includes(normalizeName(arName))) return true;
  return false;
}

/**
 * Known-nationality check (flags-all track 2026-12-04): is this
 * value a nationality name the dictionary knows (English or Arabic)?
 * A label-read nationality is a single OCR word — "Nationoltite"
 * (a misread of the label "Nationalité") came back at conf 80 with
 * no flag on the real-20 set because it inherited the page-average
 * confidence. An unknown word is not proof of a misread, but it is
 * exactly the "unconfirmed value" the reviewer must see flagged.
 * A bare 3-letter code is never a known name (codes are mapped to
 * names by setNationality, so a surviving code is unknown by
 * construction) — the modal already renders bare codes as "check".
 */
const KNOWN_NATIONALITY_NAMES: ReadonlySet<string> = new Set(
  Object.values(COUNTRY_CODES).flatMap((n) => [n.en.toLowerCase(), normalizeName(n.ar)])
);

export function isKnownNationalityName(value: string): boolean {
  const v = value.trim();
  if (!v) return false;
  if (/[A-Za-z]/.test(v)) {
    const latin = v.replace(/[^\p{L} ]/gu, '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (KNOWN_NATIONALITY_NAMES.has(latin)) return true;
  }
  if (/[\u0600-\u06FF]/.test(v)) {
    const arabic = normalizeName(v.replace(/[^\u0600-\u06FF ]/g, '').replace(/\s+/g, ' ').trim());
    if (KNOWN_NATIONALITY_NAMES.has(arabic)) return true;
  }
  return false;
}

/**
 * Printed form labels (Egyptian ID front/back + generic form words).
 * Used by the blank-template guard in parseArabicOrEnglishIdText: a
 * GENERIC heuristic "name" that is really one of these labels — garbled
 * by OCR — is template print, not a person's name.
 */
const GENERIC_FORM_LABELS = [
  'الاسم', 'العنوان', 'الجنسية', 'تاريخ', 'تاريخ الميلاد', 'تاريخ الاصدار',
  'تاريخ الإصدار', 'تاريخ الانتهاء', 'المهنة', 'الديانة', 'الحالة',
  'الحالة الاجتماعية', 'الرقم', 'الرقم القومي', 'رقم المصنع', 'بطاقة',
  'بطاقة تحقيق شخصية', 'جمهورية', 'جمهورية مصر العربية', 'اسم الزوج',
  'النوع', 'الصورة الشخصية', 'الاقامة', 'الميلاد', 'الاسم الاول',
  'وزارة الداخلية', 'مصر',
  'name', 'full name', 'nationality', 'date of birth', 'date of issue',
  'date of expiry', 'ministry', 'interior', 'republic',
];

/** Letters OCR swaps freely (differ only by dots/diacritics). Mapping
 * them to one class lets a garbled label match its clean form:
 * "تاريخ الاصدار" read as "تاريح..." (ح for خ) normalises to the
 * same string as the label. Spaces and punctuation are dropped so a
 * glued label ("تاريحالاصدار") still matches. */
const LABEL_CONFUSABLES: Record<string, string> = {
  'أ': 'ا', 'إ': 'ا', 'آ': 'ا',
  'ت': 'ب', 'ث': 'ب', 'ن': 'ب', 'ي': 'ب', 'ى': 'ب', 'ئ': 'ب',
  'خ': 'ح', 'ج': 'ح',
  'ف': 'ق',
  'ش': 'س',
  'ض': 'ص',
  'ظ': 'ط',
  'غ': 'ع',
  'ذ': 'د',
  'ز': 'ر',
  'ة': 'ه',
  'ؤ': 'و',
};

function normalizeGenericLabelText(s: string): string {
  return [...s]
    .map((c) => LABEL_CONFUSABLES[c] ?? c)
    .join('')
    .replace(/[^a-zA-Z\u0600-\u06FF]/g, '');
}

/**
 * True when a line looks like printed form text rather than a person's
 * name: it equals, starts with, is a prefix of, or is within 2 edits
 * of a known form label (after confusable normalisation). A real name
 * never satisfies this — the labels are form words, not name words
 * (verified: common names, including "أحمد مصري" / "مصري أحمد", all
 * return false). No substring check: a name containing a short label
 * as a substring ("مصري" contains "مصر") must NOT be flagged.
 */
function isGenericFormLabel(line: string): boolean {
  const n = normalizeGenericLabelText(line);
  if (n.length < 4) return false;
  for (const label of GENERIC_FORM_LABELS) {
    const ln = normalizeGenericLabelText(label);
    if (!ln || ln.length < 4) continue;
    if (n === ln) return true;
    if (n.length >= 5 && ln.length >= 5 && (n.startsWith(ln) || ln.startsWith(n))) return true;
    if (levenshtein(n, ln) <= 2) return true;
  }
  return false;
}

export function parseArabicOrEnglishIdText(
  rawText: string,
  wordConfidences: number[],
  avgConfidence: number,
  opts: {
    side?: 'front' | 'back';
    now?: Date;
    templateId?: string;
    /**
     * Score-based template hint (depth-2 track 3, from templateClassify
     * via runDocumentOcr). Consulted ONLY when the text-only parse
     * would otherwise stay GENERIC: it must never override a text
     * anchor (14-digit ID, MRZ, back/marriage markers, client
     * templateId/side). Lets the front positional block and the back
     * parser run on a template the anchors could not read.
     */
    classifiedTemplate?: OcrTemplate;
    classificationReasons?: string[];
  } = {}
): OcrExtractionResult {
  // Normalise digits across the WHOLE text before line-splitting (the old
  // code only normalised inside two regexes, so the key-value loop still
  // saw Eastern Arabic digits). Bidi marks are stripped too: Tesseract
  // emits a leading U+200F on RTL lines, which breaks ^-anchored label
  // matching ("الاسم: ..." never matched) — see G4.
  const clean = stripBidiMarks(normalizeArabicDigits(rawText.replace(/\r/g, '\n'))).trim();
  const lines = clean.split('\n').map((l) => l.trim()).filter(Boolean);
  // Score-based hint guard (depth-2 track 3): the hint may only upgrade
  // a GENERIC text-only parse — it must never override a text anchor
  // (MRZ lines, back/marriage markers, the passport word). The 14-digit
  // run is DELIBERATELY not an anchor here: an ID back prints the same
  // national number at its top, so a 14-digit run cannot arbitrate
  // front-vs-back — the scorer's back-exclusive precedence arbitrates
  // instead. (In the pipeline the call-site guard already passes the
  // hint only when the text-only parse is GENERIC; this is defence in
  // depth for direct callers.)
  const anchorPresent =
    detectMrzLines(clean).length >= 2 ||
    looksLikeIdBack(clean) ||
    looksLikeMarriageCertificate(clean) ||
    /passport|جواز\s*سفر/i.test(clean);
  const hint = anchorPresent ? undefined : opts.classifiedTemplate;
  const now = opts.now || new Date();
  const avg = Math.max(0, Math.min(100, avgConfidence || 0));
  const warnings: string[] = [];
  const repairs: MrzRepair[] = [];

  let fullName = '';
  let fullNameAr = '';
  let fullNameSource = '';
  let idNumber = '';
  let idVerified = false;
  let dob = '';
  let dobVerified = false;
  let nationality = '';
  let natVerified = false;
  /** Where the nationality value came from — the flag rules below
   * treat each source differently (an MRZ code has no check digit, a
   * label word has no cross-check, the Egyptian default follows from
   * a structurally validated national ID). */
  let natSource: '' | 'mrz' | 'egyptian-default' | 'label' | 'marriage' = '';
  let issueDate = '';
  let expiryDate = '';
  let gender = '';
  let address = '';
  let governorate = '';
  let mrz: MrzParseResult | null = null;
  let egyptianId: EgyptianIdParse | null = null;
  let marriage: MarriageCertificateFields | undefined;
  let idBack: EgyptianIdBackFields | undefined;
  let template: OcrTemplate = 'GENERIC';

  // 0. Marriage certificate and ID back are detected FIRST, before the
  // Egyptian-ID anchor can hijack them: a marriage certificate contains
  // two valid 14-digit IDs (the spouses'), and the front extractor would
  // treat the husband's ID as a card front; an ID back has no ID anchor
  // at all, but the MRZ detector could mistake the PDF417 label line
  // for an MRZ candidate. Both templates skip the MRZ + front steps
  // entirely and use their own parsers.
  const isMarriage =
    opts.templateId === 'MARRIAGE_CERT' ||
    hint === 'MARRIAGE_CERT' ||
    looksLikeMarriageCertificate(clean);
  const isIdBack =
    !isMarriage &&
    (opts.side === 'back' ||
      opts.templateId === 'EGY_ID_BACK' ||
      hint === 'EGY_ID_BACK' ||
      looksLikeIdBack(clean));
  if (isMarriage) {
    marriage = extractMarriageCertificateFields(clean);
    template = 'MARRIAGE_CERT';
    warnings.push(...marriage.warnings);
    fullName = marriage.husband.fullName;
    fullNameAr = marriage.husband.fullName;
    fullNameSource = marriage.sources['husband.fullName'] || '';
    idNumber = marriage.husband.idNumber;
    idVerified = Boolean(marriage.husband.id?.structureOk);
    dob = marriage.husband.dateOfBirth;
    dobVerified = Boolean(marriage.husband.id?.structureOk);
    nationality = marriage.husband.nationality;
    natVerified = Boolean(marriage.husband.id?.structureOk);
    natSource = 'marriage';
    gender = marriage.husband.gender;
  }
  if (isIdBack) {
    idBack = extractEgyptianIdBackFields(clean);
    template = 'EGY_ID_BACK';
    warnings.push(...idBack.warnings);
    address = idBack.address;
    if (idBack.issueDate && !issueDate) issueDate = idBack.issueDate;
    if (idBack.expiryDate && !expiryDate) expiryDate = idBack.expiryDate;
  }

  // 1. MRZ (authoritative when its check digits pass).
  const mrzLines = isMarriage || isIdBack ? [] : detectMrzLines(clean);
  if (mrzLines.length >= 2) {
    mrz = parseMrz(mrzLines, now);
  }
  // 1b. Anchor-based MRZ fallback (track 3, 2026-12-04): the strict
  // parser above needs two near-complete candidate lines, so a
  // left-truncated row 2 (holder photo over the number) or a row 2
  // the candidate filter rejected never parses — on the real-20 set
  // MRZ was detected in only 2/10 passports. The anchor parser
  // finds row 2 by structure at ANY offset and recovers a truncated
  // number only when the ICAO check digit proves exactly one
  // candidate. It never overrides a strict parse whose checks all
  // pass; acceptance is by strictly more passing check digits.
  if ((!mrz || !mrz.allChecksOk) && !isMarriage && !isIdBack) {
    const anchored = parseMrzAnchored(lines, now);
    if (anchored && (!mrz || mrzCheckScore(anchored) > mrzCheckScore(mrz))) {
      mrz = anchored;
    }
  }
  if (mrz) {
    repairs.push(...mrz.repairs);
    if (!mrz.allChecksOk) warnings.push('MRZ check digit(s) failed — verify every field manually');
    if (mrz.repairs.length > 0) {
      warnings.push(
        `MRZ repaired (${mrz.repairs.map((r) => `${r.field} @${r.line}:${r.position} ${r.from}→${r.to}`).join('; ')}) — confirm before approval`
      );
    }
    idNumber = mrz.documentNumber.value;
    idVerified = mrz.documentNumber.checkDigitOk === true && mrz.compositeOk;
    if (mrz.dateOfBirth.value) {
      dob = mrz.dateOfBirth.value;
      dobVerified = mrz.dateOfBirth.checkDigitOk === true;
    }
    if (mrz.expiryDate.value) expiryDate = mrz.expiryDate.value;
    if (mrz.expiryExpired) warnings.push('Passport expiry date is in the past');
    nationality = mrz.nationalityName || mrz.nationality;
    // The MRZ nationality code carries NO check digit (neither its
    // field check nor the composite covers it — see
    // mrzNationalityAgreesWithVisual), so a dictionary hit is not
    // verification: verified stays false and the flag block below
    // requires visual corroboration. An unknown code still warns.
    natVerified = false;
    natSource = 'mrz';
    if (!mrz.nationalityName && mrz.nationality) warnings.push(`Unknown MRZ nationality code ${mrz.nationality} — verify`);
    fullName = `${mrz.givenNames} ${mrz.surname}`.trim();
    fullNameSource = 'MRZ line 1';
    gender = mrz.sex === 'F' ? 'female' : mrz.sex === 'M' ? 'male' : '';
    template = 'PASSPORT_MRZ';
  }

  // 2. Egyptian national ID (front template). Anchor = 14-digit number.
  // Skipped for marriage/back — their own parsers above already ran.
  const egypt = isMarriage || isIdBack ? null : extractEgyptianIdFields(clean);
  if (egypt?.id) {
    egyptianId = egypt.id;
    template = opts.side === 'back' ? 'EGY_ID_BACK' : 'EGY_ID_FRONT';
    warnings.push(...egypt.warnings);
    if (!idNumber) {
      idNumber = egypt.id.nationalId;
      idVerified = egypt.id.structureOk;
    }
    if (!dob && egypt.dateOfBirth) {
      dob = egypt.dateOfBirth;
      dobVerified = egypt.id.structureOk;
    }
    if (!nationality) {
      nationality = 'Egyptian';
      natVerified = egypt.id.structureOk;
      // Definitional, not read: a genuine Egyptian national ID (its
      // 14-digit number structurally valid) is Egyptian by
      // construction. The structure check is the evidence, so
      // verified stands here — unlike the MRZ code or a label word.
      natSource = 'egyptian-default';
    }
    if (egypt.gender) gender = egypt.gender;
    governorate = egypt.id.governorateNameEn;
  }
  // The front extractor's name/address/dates are positional, not
  // ID-derived: apply them whenever the front template was explicitly
  // requested (or an ID was found), even when the ID line itself is
  // unread — the JPEG re-encode loses thin digit lines, and the
  // reviewer still confirms every field. Without this, a front scan
  // with an unread ID fell through to the generic fallback, which took
  // the PHOTO placeholder as the name.
  if (egypt && (egypt.id || opts.templateId === 'EGY_ID_FRONT' || opts.side === 'front' || hint === 'EGY_ID_FRONT')) {
    if (egypt.fullNameAr) {
      fullNameAr = egypt.fullNameAr;
      fullNameSource = egypt.sources.fullNameAr || '';
      if (!fullName) fullName = egypt.fullNameAr;
    }
    if (egypt.address) address = egypt.address;
    if (egypt.issueDate && !issueDate) issueDate = egypt.issueDate;
    if (egypt.expiryDate && !expiryDate) expiryDate = egypt.expiryDate;
    // A score-based front hint must never clobber a parsed MRZ: when
    // the MRZ branch already set PASSPORT_MRZ, the passport template
    // stands (the hint only ever fires when no MRZ was read, so this
    // is defence in depth, not a live path).
    if (template !== 'PASSPORT_MRZ' || !hint) {
      template = opts.side === 'back' ? 'EGY_ID_BACK' : 'EGY_ID_FRONT';
    }
  }

  // 3. Generic key-value extraction (labelled values only). No first-date /
  // last-date fallback and no "first plausible line is the name" guess for
  // templated documents — a missing date stays blank instead of wrong.
  //
  // The current pipeline (PSM 11 sparse text) puts a label and its value
  // on SEPARATE lines ("Name:" / "JOHN MICHAEL TEST"), so a same-line
  // `label: value` regex alone misses everything on such documents.
  // Both shapes are handled: same-line, and bare-label-then-value-on-the-
  // next-line. A value must look like a value: the old code accepted the
  // bare ":" after "Nationality:" as the nationality, and matched "name"
  // inside "Surname / Given names" as the name — both are guarded now.
  const isPassportText =
    Boolean(mrz) ||
    hint === 'PASSPORT_VISUAL' ||
    hint === 'PASSPORT_MRZ' ||
    /passport|جواز\s*سفر/i.test(clean);
  const BARE_LABEL_RE = new RegExp(
    `^(?:name|full name|${alefTolerantLabel('الاسم')}|nationality|${alefTolerantLabel('الجنسية')}|date of birth|birth|dob|ميلاد|${alefTolerantLabel('تاريخ الميلاد')}|date of issue|issue date|issue|إصدار|اصدار|${alefTolerantLabel('تاريخ الإصدار')}|${alefTolerantLabel('تاريخ الاصدار')}|date of expiry|expiry date|expiry|valid until|انتهاء|صالحة|${alefTolerantLabel('تاريخ الانتهاء')}|id no\\.?|id number|passport no\\.?|passport number|رقم الهوية|رقم الجواز|رقم)\\s*[:：\\-]?\\s*$`,
    'i'
  );
  const bareLabelKind = (line: string): 'name' | 'nationality' | 'dob' | 'issue' | 'expiry' | 'id' | null => {
    if (!BARE_LABEL_RE.test(line)) return null;
    if (/^(?:name|full name)/i.test(line)) return 'name';
    if (new RegExp(`^${alefTolerantLabel('الاسم')}`, 'i').test(line)) return 'name';
    if (/^(?:nationality)/i.test(line)) return 'nationality';
    if (new RegExp(`^${alefTolerantLabel('الجنسية')}`, 'i').test(line)) return 'nationality';
    if (/^(?:date of birth|birth|dob)/i.test(line)) return 'dob';
    if (new RegExp(`^(?:ميلاد|${alefTolerantLabel('تاريخ الميلاد')})`, 'i').test(line)) return 'dob';
    if (/^(?:date of issue|issue date|issue)/i.test(line)) return 'issue';
    if (new RegExp(`^(?:إصدار|اصدار|${alefTolerantLabel('تاريخ الإصدار')}|${alefTolerantLabel('تاريخ الاصدار')})`, 'i').test(line)) return 'issue';
    if (/^(?:date of expiry|expiry date|expiry|valid until)/i.test(line)) return 'expiry';
    if (new RegExp(`^(?:انتهاء|صالحة|${alefTolerantLabel('تاريخ الانتهاء')})`, 'i').test(line)) return 'expiry';
    return 'id';
  };
  // The next line is a value only if it is not itself a bare label.
  // Run-aware pairing: PSM 11 reads a two-column label/value block as
  // all labels first, then all values ("تاريخ الانتهاء" / "تاريخ الإصدار"
  // / "2027-01-14" / "2020-01-15"). When idx is part of a run of
  // consecutive bare labels, pair positionally — label[i] takes
  // value[i] — instead of taking the next line (which is the next
  // label, or the FIRST value, which belongs to the first label of
  // the run). Proven 2026-12-04 on variant 01b-latin-dates: issueDate
  // was the expiry date (2027-01-14) and expiryDate was empty.
  const nextValue = (idx: number): string | null => {
    let runStart = idx;
    while (runStart - 1 >= 0 && BARE_LABEL_RE.test(lines[runStart - 1])) runStart--;
    let runEnd = idx;
    while (runEnd + 1 < lines.length && BARE_LABEL_RE.test(lines[runEnd + 1])) runEnd++;
    if (runEnd > runStart) {
      const val = lines[runEnd + 1 + (idx - runStart)];
      if (!val || BARE_LABEL_RE.test(val)) return null;
      return val;
    }
    const v = lines[idx + 1];
    if (!v || BARE_LABEL_RE.test(v)) return null;
    return v;
  };
  const setNationality = (rawNat: string) => {
    const code = rawNat.replace(/[^A-Za-z]/g, '').toUpperCase();
    nationality = code.length === 3 && nationalityName(code) ? nationalityName(code)! : rawNat;
    // A label-read code is still just a label read: a dictionary hit
    // does not verify it (a misread code landing on another valid
    // code is indistinguishable from a correct one). verified stays
    // false; the flag block below checks the value against the known
    // nationality names instead.
    natVerified = false;
    natSource = 'label';
  };
  const tryDate = (raw: string): string | null => {
    const dm = raw.match(DATE_RE);
    if (!dm) return null;
    const d = normalizeDate(dm[1]);
    return isRealIsoDate(d) ? d : null;
  };
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    if (!fullName) {
      // Anchored: an unanchored /name/ also matches "Surname / Given names".
      // A name is at least two words — a single-word value ("PHOTO", the
      // placeholder box on a card) is never a person's name; accepting it
      // produced a false accept in browser verification (the JPEG
      // re-encode lost the ID line, the front extractor found no name,
      // and the bare-label fallback took the PHOTO box as the name).
      const m = line.match(new RegExp(`^(?:full name|name|${alefTolerantLabel('الاسم')})\\s*[:：\\-]?\\s*(.+)`, 'i'));
      if (m && m[1].trim().length >= 3 && /[\p{L}]/u.test(m[1]) && m[1].trim().split(/\s+/).length >= 2) {
        fullName = m[1].replace(new RegExp(`^(?:${alefTolerantLabel('الاسم')}|name)\\s*[:：\\-]?\\s*`, 'i'), '').trim();
        fullNameSource = line;
      } else if (bareLabelKind(line) === 'name') {
        const v = nextValue(li);
        if (v && v.trim().length >= 3 && /[\p{L}]/u.test(v) && !DATE_RE.test(v) && v.trim().split(/\s+/).length >= 2) {
          fullName = v.trim();
          fullNameSource = line;
        }
      }
    }
    if (!nationality) {
      const m = line.match(/(?:nationality|الجنسية)\s*[:：\-]?\s*(.+)/i);
      if (m && /[\p{L}\p{N}]/u.test(m[1])) {
        setNationality(m[1].trim());
      } else if (bareLabelKind(line) === 'nationality') {
        const v = nextValue(li);
        if (v && /[\p{L}]/u.test(v)) setNationality(v.trim());
      }
    }
    if (!dob) {
      const m = line.match(/(?:birth|dob|ميلاد)\s*[:：\-]?\s*(\d{2,4}[-/]\d{2}[-/]\d{2,4})/i);
      if (m) {
        const d = normalizeDate(m[1]);
        if (isRealIsoDate(d)) dob = d;
      } else if (bareLabelKind(line) === 'dob') {
        const v = nextValue(li);
        const d = v ? tryDate(v) : null;
        if (d) dob = d;
      }
    }
    if (!issueDate) {
      const m = line.match(/(?:issue|إصدار|اصدار)\s*[:：\-]?\s*(\d{2,4}[-/]\d{2}[-/]\d{2,4})/i);
      if (m) {
        const d = normalizeDate(m[1]);
        if (isRealIsoDate(d)) issueDate = d;
      } else if (bareLabelKind(line) === 'issue') {
        const v = nextValue(li);
        const d = v ? tryDate(v) : null;
        if (d) issueDate = d;
      }
    }
    if (!expiryDate) {
      const m = line.match(/(?:exp|expiry|valid|انتهاء|صالحة)\s*[:：\-]?\s*(\d{2,4}[-/]\d{2}[-/]\d{2,4})/i);
      if (m) {
        const d = normalizeDate(m[1]);
        if (isRealIsoDate(d)) expiryDate = d;
      } else if (bareLabelKind(line) === 'expiry') {
        const v = nextValue(li);
        const d = v ? tryDate(v) : null;
        if (d) expiryDate = d;
      }
    }
    // Generic ID / passport number (visual zone only — MRZ and the
    // Egyptian-ID anchor already fill idNumber when they apply).
    if (!idNumber && !mrz && !egyptianId) {
      const m = line.match(/(?:id no\.?|id number|passport no\.?|passport number)\s*[:：\-]?\s*([A-Z0-9][A-Z0-9 \-]{4,14})/i);
      const cand = m ? m[1].replace(/[\s-]/g, '').toUpperCase() : null;
      if (cand && /[0-9]/.test(cand) && !DATE_RE.test(line)) {
        idNumber = cand;
        idVerified = false;
      } else if (bareLabelKind(line) === 'id') {
        const v = nextValue(li);
        const c2 = v ? v.replace(/[\s-]/g, '').toUpperCase() : '';
        if (/^[A-Z0-9]{5,15}$/.test(c2) && /[0-9]/.test(c2) && !DATE_RE.test(v || '')) {
          idNumber = c2;
          idVerified = false;
        }
      }
    }
  }

  // 4. Last-resort name heuristic for GENERIC documents only: first
  // multi-word non-numeric line. Capped confidence, never verified.
  // Never for passports: on a passport page the "first plausible line"
  // is a header such as "Surname / Given names", not the name. Lines
  // containing '/' or label words are headers, never a person's name.
  let nameHeuristic = false;
  if (!fullName && template === 'GENERIC' && !isPassportText) {
    // A bare label line ("الاسم", "العنوان") is never a person's name —
    // the old filter only excluded English/identity keywords, so a
    // label-only line was picked as the name when the front extractor
    // had no ID anchor (JPEG variant of fixture 01).
    const GENERIC_NAME_LABEL_RE = /^(?:name|full name|الاسم|العنوان|الجنسية|تاريخ|المهنة|الديانة|الحالة|الرقم|بطاقة|جمهورية)/i;
    const candidate = lines.find(
      (l) =>
        l.length >= 5 &&
        !/\d{4}/.test(l) &&
        !/\//.test(l) &&
        !/\b(name|surname|given|passport|id)\b/i.test(l) &&
        !/republic|identity|passport|بطاقة|جمهورية/i.test(l) &&
        !GENERIC_NAME_LABEL_RE.test(l)
    );
    if (candidate) {
      // Blank-template guard (2026-12-07, refined same day): the
      // heuristic is the weakest signal in the pipeline — it fires on
      // ANY loose text line, and on a blank template every line is
      // printed label text, often garbled past the ^-anchored label
      // filter ("تاريخ الاصدار" read as "تاريح..." with ح for خ, so
      // ^تاريخ never matches). Suppress the candidate ONLY when it
      // looks like printed form text (isGenericFormLabel) AND the
      // document yielded no other identity content at all (no number,
      // date, nationality, address, MRZ, Egyptian ID, marriage/back
      // fields) — that conjunction is the blank-template signature.
      //
      // The first version of this guard used the "no other content"
      // condition alone, and it REGRESSED a real card (WA0016, full
      // mode name 5/5 -> 4/5, proven by A/B: base full-run 5/5 vs
      // fixed 4/5, every other row identical): a retry/union parse of
      // a real card often has no other content in its TEXT (the number
      // comes from the digit reader, not the text), so the guard
      // suppressed a correct retry name, the retry lost to the first
      // pass, and the name fell back to a wrong union/zone value. A
      // real person's name is never label-like, so the added fuzzy
      // condition restores the retry name while still catching the
      // blank template. A real GENERIC document whose only readable
      // field is a (non-label) name keeps it — the heuristic name is
      // always low-confidence (capped at 55 < 75) and flagged for
      // review anyway. Empty is the safe failure for a blank form —
      // and it matches the cropped path, where a blank back is
      // empty-ok because the back parser finds no husband name.
      const hasIdentityContent = Boolean(
        idNumber ||
          dob ||
          nationality ||
          address ||
          governorate ||
          gender ||
          issueDate ||
          expiryDate ||
          mrz ||
          egyptianId ||
          marriage ||
          idBack?.factoryNumber ||
          idBack?.address ||
          idBack?.profession ||
          idBack?.religion ||
          idBack?.maritalStatusDetail.value ||
          idBack?.husbandName.value
      );
      if (!hasIdentityContent && isGenericFormLabel(candidate)) {
        warnings.push(
          'No identity fields found — the generic name guess was suppressed; the document may be blank or unreadable.'
        );
      } else {
        fullName = candidate;
        fullNameSource = candidate;
        nameHeuristic = true;
      }
    }
  }

  // G3 defence in depth: a '?' placeholder (Tesseract's "unplaced glyph"
  // marker, which the MRZ path maps unknown characters to) must never
  // survive into a stored name — the MRZ parser already strips it, but
  // a visual-zone name can carry one too. Replace with a space.
  const sanitizeName = (s: string): string =>
    repairArabicName(s.replace(/\?+/g, ' ').replace(/\s+/g, ' ').trim());
  fullName = sanitizeName(fullName);
  fullNameAr = sanitizeName(fullNameAr);

  const docType: 'NATIONAL_ID' | 'PASSPORT' | 'OTHER' = isMarriage
    ? 'OTHER'
    : isIdBack
      ? 'NATIONAL_ID'
      : isPassportText
        ? 'PASSPORT'
        : egyptianId || /national|هوية|بطاقة|رقم قومي/i.test(clean)
          ? 'NATIONAL_ID'
          : 'OTHER';
  if (template === 'GENERIC' && docType === 'PASSPORT') template = 'PASSPORT_VISUAL';
  // Score-based passport hint: the scorer only returns PASSPORT_VISUAL
  // (never PASSPORT_MRZ — no MRZ was parsed), and only when the
  // text-only parse stayed GENERIC.
  if (template === 'GENERIC' && hint === 'PASSPORT_VISUAL') template = 'PASSPORT_VISUAL';

  // Honest confidences: the measured OCR confidence, nothing invented.
  // Derived fields (DOB/governorate/gender from the ID number, MRZ fields)
  // inherit the measured confidence — their trust comes from the
  // `verified` flag (structure / check digits), not from a higher number.
  const nameConf = nameHeuristic ? Math.min(avg, 55) : avg;
  // Names are never `verified`: no MRZ check digit and no ID structure
  // covers a name — only the reviewer can confirm it. (An earlier draft
  // marked MRZ-derived names verified; that was wrong.)
  // Positive-suspicion flags (see mkField): a failed check digit, a
  // failed ID structure, a name line that needed length normalisation
  // (filler read as letters, e.g. "TAIMANK"), a document type guessed
  // from keywords alone with no MRZ / ID anchor.
  const nameLineIdx = mrz ? (mrz.format === 'TD1' ? 2 : 0) : -1;
  const nameLineRepaired = Boolean(
    mrz && mrz.repairs.some((r) => r.field === 'line-length' && r.line === nameLineIdx)
  );
  const idStructureFailed = Boolean(egyptianId && !egyptianId.structureOk);
  /** The wife's ID on a marriage certificate, when present but
   * structurally invalid, impeaches her derived fields exactly as a
   * failed husband ID impeaches his (see idStructureFailed above). */
  const wifeStructureFailed = Boolean(marriage?.wife.id && !marriage.wife.id.structureOk);
  const typeGuessed = !mrz && !egyptianId;
  // Latin passport-name correction (name-dictionary expansion 2026-12-05):
  // the VISUAL name on a passport (label-parsed "Name:" line) is corrected
  // against the transliteration-aware Latin dictionary under the same
  // strict guard as the Arabic one (exactly one near match, or no
  // correction). MRZ-derived names are NEVER touched (fullNameSource
  // 'MRZ line 1' — the MRZ is the primary source and carries check
  // digits), and Arabic names are not Latin names. This changes only the
  // displayed VALUE: the passport review-flag block below still governs
  // trust (visual agreement is computed from the raw page text, not the
  // corrected value), so a correction can never unflag a field.
  if (docType === 'PASSPORT' && fullName && fullNameSource !== 'MRZ line 1' && !hasArabic(fullName)) {
    const latCorr = correctLatinNameField(fullName, nameConf);
    if (latCorr.source === 'dictionary') fullName = latCorr.value;
  }
  const fields = {
    fullName: mkField(fullName, nameConf, false, fullNameSource || undefined, nameLineRepaired),
    fullNameAr: mkField(fullNameAr || (hasArabic(fullName) ? fullName : ''), nameConf, false, fullNameSource || undefined, nameLineRepaired),
    idNumber: mkField(idNumber, avg, idVerified, undefined, mrz?.documentNumber.checkDigitOk === false || idStructureFailed),
    nationality: mkField(nationality, avg, natVerified),
    dateOfBirth: mkField(dob, avg, dobVerified, undefined, mrz?.dateOfBirth.checkDigitOk === false || idStructureFailed),
    issueDate: mkField(issueDate, avg, false),
    expiryDate: mkField(expiryDate, avg, Boolean(mrz && mrz.expiryDate.checkDigitOk), undefined, mrz?.expiryDate.checkDigitOk === false),
    documentType: mkField(docType, docType === 'OTHER' ? Math.min(avg, 50) : avg, !typeGuessed && docType !== 'OTHER', undefined, typeGuessed),
    // Gender is verified ONLY from a structurally valid Egyptian ID
    // number (the gender digit is part of that validated structure).
    // The MRZ sex character carries NO check digit (it sits outside
    // every field check and the composite), so an MRZ-derived sex is
    // never verified — the modal shows it as "check", not "verified".
    // A failed ID structure impeaches the derived gender too.
    gender: mkField(gender, avg, Boolean(egyptianId?.structureOk), undefined, idStructureFailed),
    address: mkField(address, avg, false),
    governorate: mkField(governorate, avg, Boolean(egyptianId?.structureOk), undefined, idStructureFailed),
    factoryNumber: mkField(idBack?.factoryNumber || '', avg, false, idBack?.sources.factoryNumber),
    spouseFullName: mkField(marriage?.wife.fullName || '', avg, false, marriage?.sources['wife.fullName']),
    spouseIdNumber: mkField(marriage?.wife.idNumber || '', avg, Boolean(marriage?.wife.id?.structureOk), marriage?.sources['wife.idNumber'], wifeStructureFailed),
    spouseDateOfBirth: mkField(marriage?.wife.dateOfBirth || '', avg, Boolean(marriage?.wife.id?.structureOk), marriage?.sources['wife.dateOfBirth'], wifeStructureFailed),
    spouseNationality: mkField(marriage?.wife.nationality || '', avg, false, marriage?.sources['wife.nationality']),
    marriageDate: mkField(marriage?.marriageDate || '', avg, false, marriage?.sources.marriageDate),
    marriagePlace: mkField(marriage?.marriagePlace || '', avg, false, marriage?.sources.marriagePlace),
    certificateNumber: mkField(marriage?.certificateNumber || '', avg, false, marriage?.sources.certificateNumber),
    registrar: mkField(marriage?.registrar || '', avg, false, marriage?.sources.registrar),
    // ID-back focus fields, present ONLY on the back template (the
    // modal renders them only when the extraction carries them — an
    // empty object on a front/passport scan would add two spurious
    // fields to the review grid). The dual-engine zone pass
    // overwrites them with its merged values when it runs.
    ...(isIdBack
      ? {
          maritalStatus: scoredToField(
            idBack?.maritalStatusDetail.value ?? null,
            idBack?.maritalStatusDetail.confidence ?? 0,
            idBack?.maritalStatusDetail.needsReview ?? true,
            idBack?.sources.maritalStatus
          ),
          husbandName: scoredToField(
            idBack?.husbandName.value ?? null,
            idBack?.husbandName.confidence ?? 0,
            idBack?.husbandName.needsReview ?? true,
            idBack?.sources.husbandName
          )
        }
      : {})
  };

  // Passport review flags (structural fix 2026-12-04): on the real-20
  // set 9/11 passport names were WRONG and UNFLAGGED — the MRZ name
  // line carries no check digit, so a misread name passes every MRZ
  // check. A passport name or MRZ number is therefore trusted ONLY
  // when the MRZ checks all pass AND the visual page text agrees with
  // the MRZ name (surname + at least one given-name token, MRZ lines
  // removed first) AND the OCR confidence is >= 90. Otherwise the
  // field is flagged needsReview + lowConfidence, which engages
  // requiresHumanReview (below) and the modal's approval block. A
  // wrong unflagged name is worse than an empty field. The MRZ number
  // has its own rule below (its own check digit is its validation).
  if (docType === 'PASSPORT' && fullName) {
    const mrzOk = Boolean(mrz?.allChecksOk);
    const visualAgrees = mrz ? mrzNameAgreesWithVisual(mrz, clean) : false;
    if (!(mrzOk && visualAgrees && nameConf >= 90)) {
      fields.fullName.needsReview = true;
      fields.fullName.lowConfidence = true;
      fields.fullNameAr.needsReview = true;
      fields.fullNameAr.lowConfidence = true;
    }
  }
  // (merge fix 2026-12-04: the `&& idNumber` guard used to sit on this
  // block, so a failing MRZ whose number came back EMPTY was never
  // flagged — the anchor parser can replace a strict parse with one
  // whose number field is unrecoverable (truncated, no printed-page
  // proof), leaving idNumber '' and needsReview undefined. An MRZ
  // whose document-number check did not pass is suspect whether or
  // not a number value survived: flag it either way. An empty field
  // is already lowConfidence from mkField; needsReview is the part
  // that was missing. Pinned by the structural-fix test 'failing MRZ
  // flags both the name and the number'.)
  if (mrz) {
    // The number is trusted on ITS OWN check digit alone — a failing
    // DOB/expiry check must not impeach a number whose own check digit
    // passes (pinned by the fixture-08 test: the DOB digit was
    // corrupted, its check failed, but B11223344's own check passed and
    // the number stays trusted). The composite/all-checks failure still
    // forces requiresHumanReview for the scan as a whole, so the human
    // looks — the number field itself is just not marked suspect.
    // No confidence threshold either: a passing check digit is a
    // mathematical validation, stronger than the engine's self-reported
    // confidence (the fixture-08 test runs at avg 85).
    if (mrz.documentNumber.checkDigitOk !== true) {
      fields.idNumber.needsReview = true;
      fields.idNumber.lowConfidence = true;
    }
  }

  // Nationality review flags (flags-all track 2026-12-04). The
  // baseline real-20 run reproduced the run-2 leak: a garbage
  // nationality ("Nationoltite", a misread of the label
  // "Nationalité") came back at conf 80 with NO flag, because every
  // nationality source inherited the page-average confidence and the
  // MRZ path additionally marked it verified=true from a mere
  // dictionary hit — the modal then showed the green "verified"
  // badge while the MRZ checks had failed. Rules by source:
  // - MRZ: never verified (no check digit covers the code); flagged
  //   unless the code is known AND the visual text corroborates it.
  // - Label: never verified; flagged unless the value is a known
  //   nationality name (English or Arabic).
  // - Egyptian default / marriage: the value follows from a
  //   structurally validated national ID — verified stands, no flag.
  if (fields.nationality.value) {
    // (natSource is assigned inside the label-loop closure as well
    // as in plain blocks; read it through a widened copy so TS does
    // not narrow the 'label' branch away.)
    const natSrc: string = natSource;
    if (natSrc === 'mrz') {
      fields.nationality.verified = false;
      const codeKnown = Boolean(mrz && mrz.nationalityName);
      const corroborated = mrz ? mrzNationalityAgreesWithVisual(mrz, clean) : false;
      if (!codeKnown || !corroborated) {
        fields.nationality.needsReview = true;
        fields.nationality.lowConfidence = true;
      }
    } else if (natSrc === 'label') {
      fields.nationality.verified = false;
      if (!isKnownNationalityName(fields.nationality.value)) {
        fields.nationality.needsReview = true;
        fields.nationality.lowConfidence = true;
      }
    }
  }

  // Address review flag (depth-2 merge, 2026-12-04): a free-text Arabic
  // address has NO deterministic validation — no gazetteer/lexicon, no
  // check digit, no per-word confidence in the pipeline — and the
  // flags-all track reproduced two wrong addresses at page-average
  // confidence 86/89 passing UNFLAGGED, with no signal to tell them
  // from correct ones. A machine-read address is therefore never
  // auto-trusted: any non-empty address is flagged for the reviewer to
  // confirm. Address is not a priority field, so the flag shows the
  // "check" badge and flips requiresHumanReview (via the extension
  // below) but does not block approval by itself. Per-word confidence
  // plumbing (the real fix) is still the next blocker.
  if (fields.address.value) {
    fields.address.needsReview = true;
    fields.address.lowConfidence = true;
  }

  // Impossible-value consistency flags (flags-all track 2026-12-04):
  // a date that cannot be true is evidence the VALUE is wrong (or
  // the label pairing is wrong), however confident the read looked.
  // An expiry date in the past is NOT flagged — it is valid data
  // about an expired document, and the "expiry in the past" warning
  // already covers it.
  const flagField = (f: OcrFieldExtraction) => {
    f.needsReview = true;
    f.lowConfidence = true;
  };
  if (fields.dateOfBirth.value) {
    const dobMs = Date.parse(`${fields.dateOfBirth.value}T00:00:00Z`);
    const ageYears = Number.isFinite(dobMs) ? (now.getTime() - dobMs) / (365.25 * 24 * 3600 * 1000) : NaN;
    if (!Number.isFinite(ageYears) || ageYears < 0 || ageYears > 120) flagField(fields.dateOfBirth);
  }
  if (fields.issueDate.value) {
    const issueMs = Date.parse(`${fields.issueDate.value}T00:00:00Z`);
    if (Number.isFinite(issueMs) && issueMs > now.getTime() + 24 * 3600 * 1000) flagField(fields.issueDate);
  }
  if (fields.issueDate.value && fields.expiryDate.value && fields.expiryDate.value <= fields.issueDate.value) {
    flagField(fields.issueDate);
    flagField(fields.expiryDate);
  }

  // Factory number format (flags-all track 2026-12-04): the back
  // parser stores digits only, and the fixture truth is exactly 7
  // digits — a shorter/longer reading is certainly a misread.
  if (fields.factoryNumber.value && !/^\d{7}$/.test(fields.factoryNumber.value)) {
    flagField(fields.factoryNumber);
  }

  // Overall = mean of the four identity fields, counting a missing field
  // as 0 (the old code dropped failed fields from the average, so a scan
  // that found only an ID number could score ~90).
  const overallConfidence = Math.round(
    (fields.fullName.confidence + fields.idNumber.confidence + fields.nationality.confidence + fields.dateOfBirth.confidence) / 4
  );

  const requiresHumanReview =
    overallConfidence < 85 ||
    fields.fullName.lowConfidence ||
    fields.idNumber.lowConfidence ||
    wordConfidences.some((c) => c < 65) ||
    (mrz !== null && !mrz.allChecksOk) ||
    repairs.length > 0 ||
    (egyptianId !== null && !egyptianId.structureOk) ||
    !fullName ||
    !idNumber ||
    // Flags-all track 2026-12-04: ANY non-empty field the machine
    // flagged (needsReview or lowConfidence) means the reviewer must
    // look — previously only the name/number could flip this signal,
    // so a scan whose only problem was an uncorroborated nationality
    // reported requiresHumanReview=false. Empty fields are excluded:
    // an absent value is already "missing", not a suspect value —
    // and so is a documentType of 'OTHER', which is the parser's
    // placeholder for "no type determined" (a marriage certificate
    // parses as template MARRIAGE_CERT with documentType OTHER
    // because the type taxonomy has no certificate value), not a
    // read value. (The workflow-level PENDING_REVIEW gate is
    // separate and unchanged.)
    Object.entries(fields).some(
      ([k, f]) =>
        Boolean(f.value) &&
        (f.needsReview === true || f.lowConfidence === true) &&
        !(k === 'documentType' && f.value === 'OTHER'),
    );

  // Fallback (depth-2 track 3): a strong text anchor suppresses the
  // classification hint, but if the anchor's parser fails the scan ends
  // GENERIC with the hint discarded — live: a French passport whose MRZ
  // lines were detected but did not parse, so the hint (PASSPORT_VISUAL,
  // scored from pooled Paddle+Tesseract text) was lost in the MRZ-merge
  // and accurate-mode re-parses. Apply the hint when nothing else
  // produced a template; it can never override a real anchor result,
  // because those set template !== 'GENERIC'.
  const fallbackApplied =
    template === 'GENERIC' &&
    Boolean(opts.classifiedTemplate) &&
    opts.classifiedTemplate !== 'GENERIC';
  if (fallbackApplied) {
    template = opts.classifiedTemplate as OcrTemplate;
  }

  // Score-based classification record (depth-2 track 3): the hint counts
  // as applied only when it produced the final template AND no strong
  // text anchor fired (MRZ, 14-digit ID, back/marriage markers,
  // passport word) — otherwise the anchor, not the score, decided. The
  // fallback above is the exception: the anchor fired but did not parse,
  // so the score decided after all.
  const strongAnchor =
    Boolean(mrz) ||
    Boolean(egyptianId) ||
    looksLikeIdBack(clean) ||
    looksLikeMarriageCertificate(clean) ||
    /passport|جواز\s*سفر/i.test(clean);
  const hintApplied =
    Boolean(opts.classifiedTemplate) &&
    opts.classifiedTemplate !== 'GENERIC' &&
    template === opts.classifiedTemplate &&
    (!strongAnchor || fallbackApplied);
  if (hintApplied) {
    warnings.push(
      fallbackApplied
        ? `Template identified from layout signals (${(opts.classificationReasons || []).join(', ') || 'no details'}) — the text anchor was read but did not parse, so the classified template was used as a fallback; confirm the document type in review.`
        : `Template identified from layout signals (${(opts.classificationReasons || []).join(', ') || 'no details'}) — no ID/MRZ anchor was read; confirm the document type in review.`
    );
  }
  const templateClassification: { method: 'text-anchor' | 'score'; template: OcrTemplate; reasons: string[] } =
    hintApplied
      ? { method: 'score', template, reasons: opts.classificationReasons || [] }
      : { method: 'text-anchor', template, reasons: [] };

  return {
    documentType: docType,
    template,
    templateClassification,
    ...(opts.side ? { side: opts.side } : {}),
    rawText: clean,
    overallConfidence,
    requiresHumanReview,
    fields,
    mrz,
    egyptianId,
    ...(marriage ? { marriage } : {}),
    ...(idBack ? { idBack } : {}),
    repairs,
    warnings,
    processingMs: 0,
    languageSet: 'core',
    engine: 'tesseract.js/6.0.1/lstm',
    preprocessingSteps: [],
    lowResolutionSource: false
  };
}

function hasArabic(s: string): boolean {
  return /[\u0600-\u06FF]/.test(s);
}

function hasCjk(s: string): boolean {
  return /[\u4E00-\u9FFF]/.test(s);
}

/**
 * Full scan: preprocess -> pooled OCR (whole page, then an MRZ-crop second
 * pass when a passport MRZ is present or its validation failed) -> parse.
 * Throws OcrEngineError / PreprocessError — never returns fake text.
 */

/** Fields compared by the retry keep-rule (the 8 diagnostic fields). */
const RETRY_COMPARE_FIELDS = [
  'fullName',
  'fullNameAr',
  'idNumber',
  'nationality',
  'dateOfBirth',
  'issueDate',
  'expiryDate',
  'address'
] as const;

/**
 * Retry keep-rule: the retry parse is kept ONLY when it strictly ADDS
 * fields without dropping any the first pass filled (a strict superset
 * on the 8 diagnostic fields). Char count and mean confidence must NOT
 * decide this: fixture 11's retry read MORE chars at HIGHER confidence
 * (83 vs 56) yet got FEWER fields right (4/6 vs 5/6) — a shared field's
 * value changed for the worse while staying filled. Even this rule
 * cannot catch a value changing inside a still-filled field, which is
 * why the trigger (see runDocumentOcr) is deliberately narrow.
 * Measured 2026-12-04 on all 15 fixtures + 2 real cards.
 */
function retryFillsMoreFields(retryParsed: OcrExtractionResult, firstParsed: OcrExtractionResult): boolean {
  let extra = 0;
  for (const k of RETRY_COMPARE_FIELDS) {
    const retryFilled = Boolean(retryParsed.fields[k].value);
    const firstFilled = Boolean(firstParsed.fields[k].value);
    if (firstFilled && !retryFilled) return false;
    if (retryFilled && !firstFilled) extra++;
  }
  return extra > 0;
}
// ---------------------------------------------------------------------------
// Dual-engine zone pass (OCR focus track, 2026-12-04).
// Egyptian ID fronts: the name zone + the number strip are read by
// BOTH engines and merged under the zone contract (ocrZones.ts); the
// digit reader stays primary for the number. Egyptian ID backs: the
// marital-status + husband-name zones feed extractIdBackMaritalFields.
// A zone failure never fails the scan — that engine's reading is
// treated as empty and the merge degrades to single-engine /
// main-pass values, flagged for review.
// ---------------------------------------------------------------------------

/** Raw zone readings for one front card (harness entry point). */
export interface FrontZoneData {
  namePaddle: ZoneEngineText;
  nameTesseract: ZoneEngineText;
  /**
   * Name-track (2026-12-05): top-card name band readings, present only
   * when more than one document quad was detected (multiCard). The
   * standard name zone lands on the top card's address on a multi-card
   * union image, so the top band is the only zone that can read card
   * 1's name. Null when the top band was not run (single card).
   */
  topNamePaddle: ZoneEngineText | null;
  topNameTesseract: ZoneEngineText | null;
  stripPaddle: ZoneEngineText;
  stripTesseract: ZoneEngineText;
  /** Digit-reader result on the strip crop (null when the read threw). */
  digitRead: DigitReadSummary | null;
  /**
   * Depth-2 track (2026-12-04): the digit reader runs on BOTH the
   * flattened strip and the unwarped strip (cropped from the original
   * photo, no perspective warp); `digitRead` is the picked winner
   * (see pickBetterDigitRead) and `digitStripSource` names it. The
   * two per-strip summaries are kept for diagnostics / measurement.
   */
  digitReadFlat: DigitReadSummary | null;
  digitReadUnwarped: DigitReadSummary | null;
  /** True when an unwarped strip was supplied (false = the flattened strip ran alone). */
  digitReadUnwarpedAttempted: boolean;
  digitStripSource: 'flattened' | 'unwarped';
  /**
   * Port track (2026-12-04): the Tesseract digit ladder on the bottom
   * strip of the ORIGINAL photo (V2's NID band). Runs only when the
   * digit reader abstained (the merge ignores it otherwise).
   */
  digitLadder: DigitLadderResult | null;
  /** True when the ladder ran (false = reader already had a number, or no strip). */
  digitLadderAttempted: boolean;
  /**
   * Card-detection track (2026-12-05): the lazy NID path on the
   * ORIGINAL photo (extent-bottom strip + V2 photo bands). Runs only
   * when the digit reader AND the ladder both abstained; its number
   * flows through the same merge gates as the ladder's (structure +
   * DOB veto, always needsReview).
   */
  lazyNid: LazyNidResult | null;
  /** True when the lazy path ran (false = reader or ladder already had a number, or no photo). */
  lazyNidAttempted: boolean;
  zoneMs: number;
  /**
   * Engine failures swallowed by the zone pass (2026-12-20): a zone
   * engine that throws reads as empty text so the scan survives, but
   * the failure must be VISIBLE — on Vercel the Paddle native library
   * was missing from the function bundle and every zone silently
   * degraded to Tesseract-only (incomplete name, no strip cross-check)
   * with nothing in the logs or diagnostics. Entries are
   * `engine:zone: reason` strings, never PII.
   */
  engineFailures?: string[];
}

/**
 * Run both engines on one zone crop; a failed engine reads as empty
 * text so the scan survives — but the failure is logged and returned
 * (2026-12-20: silent allSettled rejections hid a missing Paddle
 * native library on Vercel for days; extraction degraded with no
 * signal anywhere). Failure strings carry engine + zone + reason
 * only, never image content.
 */
async function recognizeZoneWithBothEngines(
  crop: Buffer,
  zoneLabel = 'zone'
): Promise<{ paddle: ZoneEngineText; tesseract: ZoneEngineText; failures: string[] }> {
  // Small zone upscale (2026-12-20 real scans): phone guide-box crops
  // ~922px wide make name-zone text tiny for both engines (incomplete
  // name, conf 50-68). 2x Lanczos server-side before recognition.
  let workCrop = crop;
  try {
    const meta = await sharp(crop).metadata();
    if (meta.width && meta.width < 1200) {
      workCrop = await sharp(crop)
        .resize(meta.width * 2, (meta.height || 1) * 2, { kernel: 'lanczos3' })
        .png()
        .toBuffer();
    }
  } catch {
    workCrop = crop;
  }
  const [p, t] = await Promise.allSettled([
    getPaddleEngine().recognize(workCrop, { languageSet: 'core', psm: '6' }),
    getOcrPool().recognize(workCrop, { languageSet: 'core', psm: '6' })
  ]);
  const failures: string[] = [];
  if (p.status === 'rejected') {
    const reason = (p.reason as Error)?.message || String(p.reason);
    failures.push(`paddle:${zoneLabel}: ${reason}`);
    console.log(`[ocr] zone engine failed engine=paddle zone=${zoneLabel} reason=${reason}`);
  }
  if (t.status === 'rejected') {
    const reason = (t.reason as Error)?.message || String(t.reason);
    failures.push(`tesseract:${zoneLabel}: ${reason}`);
    console.log(`[ocr] zone engine failed engine=tesseract zone=${zoneLabel} reason=${reason}`);
  }
  return {
    paddle:
      p.status === 'fulfilled'
        ? { text: p.value.text, confidence: p.value.confidence }
        : { text: '', confidence: 0 },
    tesseract:
      t.status === 'fulfilled'
        ? { text: t.value.text, confidence: t.value.confidence }
        : { text: '', confidence: 0 },
    failures
  };
}

/**
 * Collect the front zone readings: name zone + number strip through
 * both engines, and the v9 digit reader on the strip crop. Exported
 * for the measurement harness (engines run once per image; the three
 * merge variants are computed from the same readings).
 *
 * Depth-2 track (2026-12-04): when `opts.unwarpedStrip` is provided
 * (the strip cropped from the ORIGINAL photo, no perspective warp),
 * the digit reader runs on it too and the better of the two reads wins
 * (pickBetterDigitRead — a passing read beats an abstention; both
 * passing, the lower mean MSE wins). The flattened strip stays the
 * fallback: a failed unwarped read never changes the result.
 */
export async function collectFrontZoneData(
  original: Buffer,
  opts: { unwarpedStrip?: Buffer | null; ladderStrip?: Buffer | null; ladderStrip1x?: Buffer | null; lazyPhoto?: Buffer | null; multiCard?: boolean } = {}
): Promise<FrontZoneData> {
  const t0 = Date.now();
  // Independent crops in parallel (speed track 2026-12-23): each crop is
  // a full sharp decode of the card; serialising them paid that decode
  // once per zone for no reason.
  const [strip, nameCrop] = await Promise.all([
    cropIdStripBand(original),
    cropZone(original, EGY_ID_FRONT_ZONES.name)
  ]);
  // Name-track (2026-12-05): on a multi-card photo also crop the top
  // card's name band — the standard zone lands on the address there.
  // Runs in parallel with the other recognitions; null on single cards.
  // Gated on BOTH quads.length > 1 AND the flattened image being
  // PORTRAIT: quads.length > 1 alone is true for single cards too (the
  // union plus fragment clusters — WA0013 has 3 quads for 1 card), and
  // the top band then read header garbage that overrode the correct
  // standard zone name. Two stacked cards make a portrait union; one
  // card (85.6x54mm, aspect 1.58) always flattens landscape.
  const flatMeta = await sharp(original).metadata();
  const isPortraitUnion = (flatMeta.height || 0) > (flatMeta.width || 0);
  const topNameCrop =
    opts.multiCard && isPortraitUnion ? await cropZone(original, EGY_ID_FRONT_TOP_NAME_ZONE) : null;
  const summarize = (r: DigitReadResult): DigitReadSummary => ({
    number: r.number,
    confidence: digitReadConfidence(r),
    dobPrefix: r.dobPrefix,
    dobKnown: r.dobKnown,
    dobMismatch: r.dobMismatch,
    checksumMismatch: r.checksumMismatch,
    meanMse: r.meanMse,
    agree: r.agree,
    gateReason: r.gateReason
  });
  const readStripSafe = async (
    buf: Buffer,
    label: string
  ): Promise<{ read: DigitReadSummary | null; failure: string | null }> => {
    try {
      return { read: summarize(await readIdStrip(buf)), failure: null };
    } catch (err) {
      const reason = (err as Error)?.message || String(err);
      console.log(`[ocr] digit reader failed strip=${label} reason=${reason}`);
      return { read: null, failure: `digit-reader:${label}: ${reason}` };
    }
  };
  // The template digit reader is independent of both zone engines (it
  // reads the same strip pixels, no engine output feeds it), so it runs
  // CONCURRENTLY with them instead of after them (speed track
  // 2026-12-23): its ~0.2 s of JS/sharp work hides inside the engines'
  // seconds. Same inputs, same gates, same result — only the wait
  // changes. Flat + unwarped reads likewise overlap each other.
  const unwarpedAttempted = Boolean(opts.unwarpedStrip);
  const [nameEngines, stripEngines, topNameEngines, flatRead, unwarpedRead] = await Promise.all([
    recognizeZoneWithBothEngines(nameCrop, 'name'),
    recognizeZoneWithBothEngines(strip, 'strip'),
    topNameCrop ? recognizeZoneWithBothEngines(topNameCrop, 'top-name') : Promise.resolve(null),
    readStripSafe(strip, 'strip'),
    opts.unwarpedStrip
      ? readStripSafe(opts.unwarpedStrip, 'unwarped')
      : Promise.resolve({ read: null, failure: null })
  ]);
  const engineFailures: string[] = [
    ...nameEngines.failures,
    ...stripEngines.failures,
    ...(topNameEngines?.failures ?? []),
    ...(flatRead.failure ? [flatRead.failure] : []),
    ...(unwarpedRead.failure ? [unwarpedRead.failure] : [])
  ];
  const digitReadFlat = flatRead.read;
  const digitReadUnwarped = unwarpedRead.read;
  const picked = pickBetterDigitRead(digitReadFlat, digitReadUnwarped);
  // Port track (2026-12-04): the Tesseract digit ladder runs ONLY when
  // the digit reader abstained — the merge ignores a ladder number
  // whenever the reader has one, so running it then would only cost
  // time (up to 8 sequential recognitions). A failed ladder reads as
  // null and never changes the result.
  let digitLadder: DigitLadderResult | null = null;
  const ladderBuf = opts.ladderStrip ?? null;
  // Rescue-stage budget (2026-12-23): the ladder is up to 8 sequential
  // Tesseract recognitions and the lazy path more — on a pathological
  // image (noise burned 29.8 s locally before this) they stack past any
  // platform function timeout and the receptionist gets a dead request
  // instead of an honest flagged result. Past the budget the number
  // stays blank for manual entry; every gate is unchanged.
  const rescueBudgetMs = Number(process.env.OCR_RESCUE_BUDGET_MS || 30_000);
  const ladderAttempted =
    Boolean(ladderBuf) && !picked.read?.number && Date.now() - t0 < rescueBudgetMs;
  if (ladderAttempted && ladderBuf) {
    try {
      digitLadder = await runDigitLadder(ladderBuf, opts.ladderStrip1x ?? null);
    } catch (err) {
      const reason = (err as Error)?.message || String(err);
      engineFailures.push(`digit-ladder: ${reason}`);
      console.log(`[ocr] digit ladder failed reason=${reason}`);
      digitLadder = null;
    }
  }
  // Card-detection track (2026-12-05): the lazy NID path runs ONLY
  // when the reader AND the ladder both abstained — its strips are
  // detection-independent (extent band + V2 photo bands on the
  // original photo), so it can rescue the number when the quad was a
  // fragment or detection failed outright. A failed lazy path reads
  // as null and never changes the result.
  let lazyNid: LazyNidResult | null = null;
  const lazyPhoto = opts.lazyPhoto ?? null;
  const lazyNidAttempted =
    Boolean(lazyPhoto) && !picked.read?.number && !digitLadder?.number && Date.now() - t0 < rescueBudgetMs;
  if (lazyNidAttempted && lazyPhoto) {
    try {
      lazyNid = await runLazyNidPath(lazyPhoto);
    } catch (err) {
      const reason = (err as Error)?.message || String(err);
      engineFailures.push(`lazy-nid: ${reason}`);
      console.log(`[ocr] lazy NID path failed reason=${reason}`);
      lazyNid = null;
    }
  }
  return {
    namePaddle: nameEngines.paddle,
    nameTesseract: nameEngines.tesseract,
    topNamePaddle: topNameEngines ? topNameEngines.paddle : null,
    topNameTesseract: topNameEngines ? topNameEngines.tesseract : null,
    stripPaddle: stripEngines.paddle,
    stripTesseract: stripEngines.tesseract,
    digitRead: picked.read,
    digitReadFlat,
    digitReadUnwarped,
    digitReadUnwarpedAttempted: unwarpedAttempted,
    digitStripSource: picked.source,
    digitLadder,
    digitLadderAttempted: ladderAttempted,
    lazyNid,
    lazyNidAttempted,
    zoneMs: Date.now() - t0,
    engineFailures
  };
}

/** Per-strip digit evidence for diagnostics (metrics only — no numbers). */
export function digitStripReadEvidence(s: DigitReadSummary | null): {
  hasNumber: boolean;
  meanMse: number;
  agree: number;
  gateReason: string;
} {
  return {
    hasNumber: s !== null && s.number !== null,
    meanMse: s?.meanMse ?? 0,
    agree: s?.agree ?? 0,
    gateReason: s?.gateReason ?? 'no result'
  };
}

/** Digit-strip comparison evidence for one FrontZoneData (metrics only — no numbers). */
export function digitStripEvidence(data: FrontZoneData): {
  source: 'flattened' | 'unwarped';
  flat: { hasNumber: boolean; meanMse: number; agree: number; gateReason: string };
  unwarped: { hasNumber: boolean; meanMse: number; agree: number; gateReason: string } | null;
  ladder: ReturnType<typeof digitLadderEvidence>;
  lazy: ReturnType<typeof lazyNidEvidence>;
} {
  return {
    source: data.digitStripSource,
    flat: digitStripReadEvidence(data.digitReadFlat),
    unwarped: data.digitReadUnwarpedAttempted ? digitStripReadEvidence(data.digitReadUnwarped) : null,
    ladder: digitLadderEvidence(data.digitLadder),
    lazy: lazyNidEvidence(data.lazyNid)
  };
}

/**
 * Union fill (port track, 2026-12-04): copy fields from the union
 * parse into the winner parse ONLY where the winner left a field
 * empty, and only when both parses agree on the template. A filled
 * field keeps the union value's confidence capped at 50 and is always
 * flagged needsReview + lowConfidence — the union text mixes variants,
 * so a filled value is a lead for the reviewer, never an accepted
 * fact. Returns the filled field names (for the warning). Pure —
 * unit-tested in tests/union-merge.test.ts.
 */
export function fillEmptyFieldsFromUnion(
  parsed: OcrExtractionResult,
  unionParsed: OcrExtractionResult
): string[] {
  if (unionParsed.template !== parsed.template) return [];
  const filled: string[] = [];
  const keys = Object.keys(parsed.fields) as Array<keyof typeof parsed.fields>;
  for (const key of keys) {
    const target = parsed.fields[key];
    const source = unionParsed.fields[key];
    if (!target || !source) continue;
    if (target.value || !source.value) continue;
    parsed.fields[key] = {
      ...source,
      confidence: Math.min(source.confidence, 50),
      lowConfidence: true,
      verified: false,
      needsReview: true
    };
    filled.push(key);
  }
  if (filled.includes('idNumber')) {
    const id = parseEgyptianNationalId(parsed.fields.idNumber.value);
    if (id && id.structureOk) parsed.egyptianId = id;
  }
  if (filled.length > 0) parsed.requiresHumanReview = true;
  return filled;
}

/**
 * Merge one front card's zone readings. Pure (no I/O): the harness
 * calls it three times per image (paddle / tesseract / agree-only
 * primaries) on the same collected data.
 */
export function mergeFrontZones(
  data: FrontZoneData,
  opts: { namePrimary?: ZonePrimary; numberPrimary?: NumberPrimary; dobPrefix?: string | null } = {}
): { name: MergedField; number: MergedField } {
  let name = mergeNameField(data.namePaddle, data.nameTesseract, { primary: opts.namePrimary ?? 'paddle' });
  // Name-track (2026-12-05): multi-card top band. The standard zone
  // lands on the top card's address on a multi-card union image, so
  // its name is empty or a disputed rest-only fragment. When the top
  // band (card 1's own name lines) produced a merged name, prefer it
  // only when the standard name is empty or a strict subset of the
  // top-band name (the top band read the fuller name). A merely
  // DISPUTED standard name is NOT enough — the top band can itself
  // read header garbage, and preferring it over a correct-but-disputed
  // standard name regressed WA0013. The top-band merge carries its own
  // needsReview/confidence — a disputed top-band name stays flagged;
  // it never silently overrides an agreed standard name.
  if (data.topNamePaddle && data.topNameTesseract) {
    const topName = mergeNameField(data.topNamePaddle, data.topNameTesseract, { primary: opts.namePrimary ?? 'paddle' });
    if (topName.value) {
      const standardTokens = normalizeName(name.value).split(/\s+/).filter(Boolean);
      const topTokens = normalizeName(topName.value).split(/\s+/).filter(Boolean);
      const topIsFuller =
        topTokens.length > standardTokens.length &&
        standardTokens.every((t) => topTokens.includes(t));
      if (!name.value || topIsFuller) {
        name = topName;
      }
    }
  }
  const paddleNums = extractNumberCandidates(data.stripPaddle.text);
  const tessNums = extractNumberCandidates(data.stripTesseract.text);
  const number = mergeNumberField(
    data.digitRead,
    paddleNums[0] ?? null,
    tessNums[0] ?? null,
    {
      primary: opts.numberPrimary ?? 'digit-reader-paddle',
      dobPrefix: opts.dobPrefix ?? null,
      // Card-detection track (2026-12-05): the lazy NID number sits
      // behind the ladder's in the same merge slot — same gates
      // (structure + DOB veto inside mergeNumberField), always
      // needsReview. The ladder is tried first; the lazy number only
      // counts when the ladder abstained.
      ladderNum: data.digitLadder?.number ?? data.lazyNid?.number ?? null
    }
  );
  return { name, number };
}

function mergedToField(m: MergedField): OcrFieldExtraction {
  return {
    value: m.value,
    confidence: m.confidence,
    lowConfidence: !m.value || m.confidence < LOW_CONF_THRESHOLD || m.needsReview,
    verified: false,
    source: m.source,
    needsReview: m.needsReview,
    engineAgreement: m.engineAgreement
  };
}

function recomputeOverall(parsed: OcrExtractionResult): void {
  parsed.overallConfidence = Math.round(
    (parsed.fields.fullName.confidence +
      parsed.fields.idNumber.confidence +
      parsed.fields.nationality.confidence +
      parsed.fields.dateOfBirth.confidence) /
      4
  );
}

/**
 * Zone-name guard (depth-2 merge, 2026-12-04): may a zone name replace
 * the whole-page name? Only when it agrees with it — same normalised
 * value, or it contains every whole-page token (the zone read is the
 * fuller one). A shorter or disagreeing zone name never overwrites:
 * on cut-off cards the zone crop is truncated and both engines garble
 * it, while the whole-page reading was correct. Pure — unit-tested in
 * tests/ocr-zone-name-guard.test.ts.
 *
 * Tokenisation covers both scripts: normalizeName is Arabic-only (it
 * strips Latin letters, so two different Latin names would both
 * normalise to '' and "agree"), so Latin tokens are normalised
 * separately (lowercased, letters only).
 */
function zoneGuardTokens(name: string): string[] {
  const arabic = normalizeName(name)
    .split(/\s+/)
    .filter(Boolean)
    .flatMap((t) => {
      // A joined compound counts as its parts (نورالدين == نور + الدين):
      // a joined zone name must not be rejected against a split
      // whole-page name, or vice versa.
      const parts = compoundPartsOf(t);
      if (parts) return parts.map((p) => normalizeName(p));
      // A glued token counts as the words it is made of (اميراحمد ==
      // امير + احمد): the engines glue two name words into one token,
      // and a glued whole-page token must not block a zone name that
      // has both words separately. A token that IS a dictionary word
      // is never split; an unsplittable token comes back unchanged.
      return splitGluedNameWords(t).map((w) => normalizeName(w));
    });
  const latin = name
    .toLowerCase()
    .replace(/[^a-z ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return [...arabic, ...latin];
}

export function zoneNameMayReplaceWholePage(zoneName: string, wholePageName: string): boolean {
  const zoneTokens = zoneGuardTokens(zoneName);
  const wholeTokens = zoneGuardTokens(wholePageName);
  if (wholeTokens.length === 0) return true;
  // Garbage gate (name track, 2026-12-05): a whole-page name that mixes
  // scripts (Arabic + Latin in one string — a real printed name is one
  // script) or carries symbols that never occur in a printed name is OCR
  // garbage, not a name. It has no evidential value, so it must not
  // block the zone: a whole-page reading like "aw! LAS محمد علي حسن"
  // (Latin fragments mixed into the Arabic name) once blocked the
  // correct dual-agree zone name. A single-script name (Arabic or Latin)
  // is NOT garbage — it is still protected by the token rule below.
  if (isGarbageNameText(wholePageName)) return true;
  if (zoneTokens.join(' ') === wholeTokens.join(' ')) return true;
  // Containment, with the same one-letter-extension relation the merge's
  // first-token composition uses: a whole-page token is covered when a
  // zone token equals it, or is exactly one leading letter longer and
  // BOTH are real dictionary words (a dropped initial letter, e.g.
  // whole-page "حمد" covered by zone "محمد"). Without this the guard
  // would reject a composed zone name the merge produced legitimately.
  // The result is still flagged for review by the merge, so this is not
  // an auto-accept — it only stops the guard from discarding a
  // composition that follows the same evidence rule.
  const covers = (whole: string): boolean => {
    if (zoneTokens.includes(whole)) return true;
    return zoneTokens.some(
      (z) =>
        (z.length === whole.length + 1 &&
          z.endsWith(whole) &&
          isExactDictionaryWord(z) &&
          isExactDictionaryWord(whole)) ||
        // Dictionary correction (2026-12-05): the zone merge applies
        // the dictionary, the whole-page parser does not — so a zone
        // token that IS a dictionary correction of the whole token
        // (a real dictionary word within 0.5 edits — one confusable
        // substitution, e.g. the zone "اختيار" correcting the
        // whole-page "اختبار") is the SAME name, not a disagreement.
        // Without this the guard rejects every zone name the
        // dictionary corrected, keeping the uncorrected reading.
        (isExactDictionaryWord(z) && weightedEditDistance(whole, z) <= 0.5)
    );
  };
  return wholeTokens.every(covers);
}

/**
 * True when a name string is OCR garbage, not a name: mixed scripts
 * (Arabic + Latin) or symbols that never occur in a printed name
 * (hyphen/apostrophe/period/comma are NOT in the set — they are
 * legitimate in Latin names or OCR noise).
 */
function isGarbageNameText(name: string): boolean {
  const hasArabic = /[\u0600-\u06FF]/.test(name);
  const hasLatin = /[A-Za-z]/.test(name);
  if (hasArabic && hasLatin) return true;
  return /[|!?"«»+_=\\/<>{}[\]@#$%^&*~`]/.test(name);
}

/**
 * Front zone pass (production defaults: Paddle primary for the name,
 * digit reader primary + Paddle cross-check for the number — Tesseract
 * never votes on the number). Overwrites fullName /
 * fullNameAr / idNumber only when the merge produced a value; a
 * disagreement with the whole-page reading is warned about (without
 * ever printing the values — warnings reach logs and the API).
 */
/**
 * Front zone pass: dual-engine zone readings + the v9 template digit
 * reader on the number strip, merged into the parsed fields.
 * Depth-2 track (2026-12-04): when `unwarpedStrip` is provided, the
 * digit reader runs on it too and the better read wins (the flattened
 * strip stays the fallback). Returns the collected zone data (for the
 * digit-strip diagnostics) or null when the zone pass failed.
 */
async function applyFrontZonePass(
  original: Buffer,
  parsed: OcrExtractionResult,
  unwarpedStrip: Buffer | null = null,
  ladderStrip: Buffer | null = null,
  ladderStrip1x: Buffer | null = null,
  lazyPhoto: Buffer | null = null,
  multiCard = false
): Promise<FrontZoneData | null> {
  let data: FrontZoneData;
  try {
    data = await collectFrontZoneData(original, { unwarpedStrip, ladderStrip, ladderStrip1x, lazyPhoto, multiCard });
  } catch (err) {
    parsed.warnings.push(`Dual-engine zone pass failed: ${(err as Error).message} — kept the whole-page result.`);
    return null;
  }
  const dobRaw = parsed.fields.dateOfBirth.value;
  const dobPrefix = /^\d{4}-\d{2}-\d{2}$/.test(dobRaw) ? dobPrefixFromDob(dobRaw) : null;
  if (data.engineFailures && data.engineFailures.length > 0) {
    parsed.warnings.push(
      `OCR engine unavailable (${data.engineFailures.join('; ')}) — extraction ran degraded; fields may be incomplete, confirm in review.`
    );
    parsed.requiresHumanReview = true;
  }
  const { name, number } = mergeFrontZones(data, { dobPrefix });

  if (name.value) {
    const prevName = parsed.fields.fullName.value || parsed.fields.fullNameAr.value;
    // Card-detection track (2026-12-05): whether the whole-page name
    // was already flagged. A zone name that merely agrees with it must
    // NOT unflag it (see the adopt branch below).
    const prevNameFlagged = Boolean(
      parsed.fields.fullName.needsReview ||
        parsed.fields.fullName.lowConfidence ||
        parsed.fields.fullNameAr?.needsReview ||
        parsed.fields.fullNameAr?.lowConfidence
    );
    // Zone-name guard (depth-2 merge, 2026-12-04): the template-class
    // track showed the zone pass overwriting a CORRECT whole-page name
    // with a TRUNCATED zone name on cut-off cards (front name
    // 1/1/4/0 → 0/1/5/0 once fronts were classified and the zone pass
    // started running). A zone name may replace the whole-page name
    // only when it agrees with it (same normalised value, or it
    // contains every whole-page token — i.e. the zone read is the
    // fuller one). A shorter or disagreeing zone name never
    // overwrites: the whole-page value is kept and flagged for review.
    // A wrong-but-flagged name is reviewable; a wrong auto-accepted
    // truncation is not.
    const zoneAgreesWithWholePage = zoneNameMayReplaceWholePage(name.value, prevName ?? '');
    if (prevName && !zoneAgreesWithWholePage) {
      parsed.fields.fullName.needsReview = true;
      parsed.fields.fullName.lowConfidence = true;
      parsed.fields.fullNameAr.needsReview = true;
      parsed.fields.fullNameAr.lowConfidence = true;
      parsed.requiresHumanReview = true;
      parsed.warnings.push(
        'Zone name is shorter than or disagrees with the whole-page name — the whole-page name was kept; confirm it in review.'
      );
    } else {
      // Majority tie-break (see resolveNameDispute): on a disputed zone
      // name, when the whole-page name equals the SECONDARY engine's
      // zone reading, that is 2-vs-1 against the primary — keep the
      // whole-page value, still flagged for review.
      const dispute = resolveNameDispute({
        wholePage: prevName,
        merged: name,
        secondary: extractNameFromZoneText(data.nameTesseract.text)
      });
      if (dispute === 'whole-page') {
        parsed.fields.fullName.needsReview = true;
        parsed.fields.fullName.lowConfidence = true;
        parsed.fields.fullNameAr.needsReview = true;
        parsed.fields.fullNameAr.lowConfidence = true;
        parsed.requiresHumanReview = true;
        parsed.warnings.push(
          'Zone Paddle name differs from the whole-page name, but the Tesseract zone reading agrees with the whole-page name — the whole-page name was kept; confirm it in review.'
        );
      } else {
        if (prevName && normalizeName(prevName) !== normalizeName(name.value)) {
          parsed.warnings.push('Zone name differs from the whole-page name — the zone value was kept; confirm it in review.');
        }
        const field = mergedToField(name);
        // Card-detection track (2026-12-05): a zone name that agrees
        // with an ALREADY-FLAGGED whole-page name must not unflag it.
        // Both readings look at the same pixels, so agreement is not
        // independent confirmation — internet ex1 proved it: both zone
        // engines read the same wrong name, the dual-agree merge
        // cleared the flag, and the card went from wrong-flagged
        // (GENERIC, zone pass never ran) to wrong-UNFLAGGED once the
        // classification fix let the zone pass run. Preserve the
        // whole-page flag; a correct zone name stays correct
        // (flagged), a wrong one stays flagged for review. The deeper
        // dual-agree hole (a wrong name both engines agree on with no
        // flagged whole-page value to preserve) is a later track.
        if (prevNameFlagged) {
          field.needsReview = true;
          field.lowConfidence = true;
        }
        parsed.fields.fullName = field;
        parsed.fields.fullNameAr = { ...field };
        parsed.requiresHumanReview = parsed.requiresHumanReview || field.needsReview === true;
      }
    }
  }

  if (number.value) {
    const prevNumber = parsed.fields.idNumber.value;
    if (prevNumber && prevNumber !== number.value) {
      parsed.warnings.push('Zone number differs from the whole-page number — the zone value was kept; confirm it in review.');
    }
    parsed.fields.idNumber = mergedToField(number);
    const parsedId = parseEgyptianNationalId(number.value);
    if (parsedId && parsedId.structureOk) {
      parsed.egyptianId = parsedId;
      const conf = number.confidence;
      if (!parsed.fields.nationality.value) {
        parsed.fields.nationality = { value: 'Egyptian', confidence: conf, lowConfidence: true, verified: false };
      }
      if (!parsed.fields.gender.value) {
        parsed.fields.gender = { value: parsedId.gender, confidence: conf, lowConfidence: true, verified: false };
      }
      if (!parsed.fields.governorate.value && parsedId.governorateNameEn) {
        parsed.fields.governorate = { value: parsedId.governorateNameEn, confidence: conf, lowConfidence: true, verified: false };
      }
      // DOB comes from the ID structure only when the printed DOB box
      // was read and agreed with the number (full or partial prefix);
      // it is still unverified — the reviewer confirms it. A
      // dobMismatch number (unconstrained fallback) never fills the
      // DOB: the box and the number disagree, so the DOB stays blank
      // for the reviewer instead of taking a disputed value.
      if (!parsed.fields.dateOfBirth.value && number.source === 'digit-reader' && data.digitRead?.dobPrefix && !data.digitRead.dobMismatch) {
        parsed.fields.dateOfBirth = { value: parsedId.dateOfBirth, confidence: conf, lowConfidence: true, verified: false, source: 'DOB box cross-check' };
      }
    }
    if (number.source === 'digit-reader' && data.digitRead) {
      parsed.warnings.push(
        `ID number read by the template digit reader (v9, mean MSE ${data.digitRead.meanMse.toFixed(3)}, agree ${data.digitRead.agree}/14, confidence ${number.confidence}) — UNVERIFIED, confirm before approval.` +
          (data.digitRead.dobMismatch
            ? ' DOB box DISAGREES with the number — the printed birth-date reading may be wrong; verify the number against the card.'
            : data.digitRead.dobPrefix
              ? ' DOB cross-check matched.'
              : ' DOB box unreadable — no cross-check.') +
          (data.digitRead.checksumMismatch
            ? ' Unofficial checksum MISMATCH — verify every digit against the card.'
            : '')
      );
    } else if (number.source === 'digit-ladder' && data.digitLadder?.number) {
      parsed.warnings.push(
        `ID number read by the Tesseract digit ladder (${data.digitLadder.attempts.length} rungs, longest digit run ${data.digitLadder.bestLen}) — UNVERIFIED, confirm before approval.`
      );
    } else if (number.source === 'digit-ladder' && data.lazyNid?.number) {
      // Card-detection track (2026-12-05): the number came from the
      // lazy NID path (detection-independent strips on the original
      // photo) — same merge gates as the ladder, always needsReview.
      parsed.warnings.push(
        `ID number read by the lazy NID strip path (${data.lazyNid.stripFound ?? 'unknown strip'}, longest digit run ${data.lazyNid.bestLen}) — UNVERIFIED, confirm before approval.`
      );
    } else {
      parsed.warnings.push(
        'ID number from dual-engine zone agreement (digit reader abstained) — UNVERIFIED, confirm before approval.'
      );
    }
    parsed.requiresHumanReview = true;
  } else {
    if (!data.digitRead?.number) {
      parsed.warnings.push(
        `Template digit reader abstained (${data.digitRead?.gateReason ?? 'no result'}) — ID number left blank for manual entry.`
      );
    }
    if (number.engineAgreement === 'disagree' && parsed.fields.idNumber.value) {
      // The engines disagreed and no zone value was taken: the
      // whole-page number stands, flagged for review.
      parsed.fields.idNumber = {
        ...parsed.fields.idNumber,
        needsReview: true,
        engineAgreement: 'disagree',
        lowConfidence: true
      };
      parsed.requiresHumanReview = true;
    }
  }

  parsed.preprocessingSteps.push('dual-engine-zones(front)');
  recomputeOverall(parsed);
  return data;
}

/**
 * Back zone pass: crop the marital-status + husband-name zones, run
 * both engines on each, merge through extractIdBackMaritalFields.
 * Overwrites the two focus fields (and the idBack ScoredFields) only
 * when at least one engine returned zone text — otherwise the
 * single-engine whole-page parse stands.
 */
async function applyBackZonePass(original: Buffer, parsed: OcrExtractionResult): Promise<void> {
  let maritalCrop: Buffer;
  let husbandCrop: Buffer;
  try {
    [maritalCrop, husbandCrop] = await Promise.all([
      cropZone(original, EGY_ID_BACK_ZONE_MAP.maritalStatus),
      cropZone(original, EGY_ID_BACK_ZONE_MAP.husbandName)
    ]);
  } catch (err) {
    parsed.warnings.push(`Dual-engine zone pass failed: ${(err as Error).message} — kept the whole-page result.`);
    return;
  }
  const [maritalEngines, husbandEngines] = await Promise.all([
    recognizeZoneWithBothEngines(maritalCrop, 'marital-status'),
    recognizeZoneWithBothEngines(husbandCrop, 'husband-name')
  ]);
  const backFailures = [...maritalEngines.failures, ...husbandEngines.failures];
  if (backFailures.length > 0) {
    parsed.warnings.push(
      `OCR engine unavailable (${backFailures.join('; ')}) — extraction ran degraded; fields may be incomplete, confirm in review.`
    );
    parsed.requiresHumanReview = true;
  }
  const paddleText = [maritalEngines.paddle.text, husbandEngines.paddle.text].filter(Boolean).join('\n');
  const tesseractText = [maritalEngines.tesseract.text, husbandEngines.tesseract.text].filter(Boolean).join('\n');
  if (!paddleText && !tesseractText) {
    parsed.warnings.push('Dual-engine zone pass read no text on the back zones — kept the whole-page result.');
    return;
  }
  const merged = mergeBackMaritalFields(paddleText, tesseractText);
  parsed.fields.maritalStatus = mergedToField(merged.maritalStatus);
  parsed.fields.husbandName = mergedToField(merged.husbandName);
  if (parsed.idBack) {
    parsed.idBack.maritalStatusDetail = {
      value: merged.maritalStatus.value ? (merged.maritalStatus.value as MaritalStatusValue) : null,
      confidence: merged.maritalStatus.confidence / 100,
      source: parsed.idBack.maritalStatusDetail.source,
      needsReview: merged.maritalStatus.needsReview
    };
    parsed.idBack.husbandName = {
      value: merged.husbandName.value || null,
      confidence: merged.husbandName.confidence / 100,
      source: parsed.idBack.husbandName.source,
      needsReview: merged.husbandName.needsReview
    };
  }
  parsed.requiresHumanReview = parsed.requiresHumanReview || merged.maritalStatus.needsReview || merged.husbandName.needsReview;
  parsed.preprocessingSteps.push('dual-engine-zones(back)');
}

/**
 * Legacy digit-reader fallback (pre-zone behaviour): when the front
 * template was requested and the main pass left the ID number empty,
 * read the strip with the v9 template classifier. Used only when the
 * zone pass is disabled (opts.dualEngineZones === false) — the
 * before/after measurement and tests that pin the old behaviour.
 */
/**
 * Legacy digit-reader fallback (non-front templates): the v9 reader on
 * the number strip. Depth-2 track (2026-12-04): when `unwarpedStrip`
 * is provided, the reader runs on it too and the better read wins
 * (the flattened strip stays the fallback). Returns the digit-strip
 * evidence for the diagnostics, or null when the pass never ran. All
 * acceptance gates (MSE 0.10, mod-11 reject-only checksum, structure,
 * DOB cross-check) are unchanged — a number that passes them is still
 * UNVERIFIED and flagged for reception review.
 */
async function applyLegacyDigitReaderFallback(
  original: Buffer,
  parsed: OcrExtractionResult,
  unwarpedStrip: Buffer | null = null
): Promise<ReturnType<typeof digitStripEvidence> | null> {
  try {
    const strip = await cropIdStripBand(original);
    const summarize = (r: DigitReadResult): DigitReadSummary => ({
      number: r.number,
      confidence: digitReadConfidence(r),
      dobPrefix: r.dobPrefix,
      dobKnown: r.dobKnown,
      dobMismatch: r.dobMismatch,
    checksumMismatch: r.checksumMismatch,
      meanMse: r.meanMse,
      agree: r.agree,
      gateReason: r.gateReason
    });
    const flat = summarize(await readIdStrip(strip));
    let unwarped: DigitReadSummary | null = null;
    const unwarpedAttempted = Boolean(unwarpedStrip);
    if (unwarpedStrip) {
      try {
        unwarped = summarize(await readIdStrip(unwarpedStrip));
      } catch {
        unwarped = null;
      }
    }
    const picked = pickBetterDigitRead(flat, unwarped);
    const evidence = {
      source: picked.source,
      flat: digitStripReadEvidence(flat),
      unwarped: unwarpedAttempted ? digitStripReadEvidence(unwarped) : null,
      // Legacy fallback path: the ladder never runs here (it lives in
      // the zone pass), so its evidence is "not attempted".
      ladder: digitLadderEvidence(null),
      lazy: lazyNidEvidence(null)
    };
    const digitRead = picked.read;
    if (digitRead && digitRead.number) {
      const parsedId = parseEgyptianNationalId(digitRead.number);
      if (parsedId && parsedId.structureOk) {
        parsed.egyptianId = parsedId;
        const conf = digitRead.confidence;
        const src = 'digit-template strip (v9)';
        parsed.fields.idNumber = { value: digitRead.number, confidence: conf, lowConfidence: true, verified: false, source: src };
        if (!parsed.fields.nationality.value) {
          parsed.fields.nationality = { value: 'Egyptian', confidence: conf, lowConfidence: true, verified: false };
        }
        if (!parsed.fields.gender.value) {
          parsed.fields.gender = { value: parsedId.gender, confidence: conf, lowConfidence: true, verified: false };
        }
        if (!parsed.fields.governorate.value && parsedId.governorateNameEn) {
          parsed.fields.governorate = { value: parsedId.governorateNameEn, confidence: conf, lowConfidence: true, verified: false };
        }
        if (!parsed.fields.dateOfBirth.value && digitRead.dobPrefix) {
          parsed.fields.dateOfBirth = { value: parsedId.dateOfBirth, confidence: conf, lowConfidence: true, verified: false, source: 'DOB box cross-check' };
        }
        parsed.warnings.push(
          `ID number read by the template digit reader (v9, mean MSE ${digitRead.meanMse.toFixed(3)}, agree ${digitRead.agree}/14, confidence ${conf}) — UNVERIFIED, confirm before approval.` +
            (digitRead.dobPrefix
              ? ` DOB cross-check ${digitRead.dobPrefix} matched.`
              : ' DOB box unreadable — no cross-check.')
        );
        parsed.preprocessingSteps.push('digit-template-pass');
        parsed.requiresHumanReview = true;
        recomputeOverall(parsed);
      }
    } else {
      parsed.warnings.push(`Template digit reader abstained (${flat.gateReason}) — ID number left blank for manual entry.`);
    }
    return evidence;
  } catch (err) {
    parsed.warnings.push(`Digit-template second pass failed: ${(err as Error).message}`);
    return null;
  }
}

/**
 * Crop-first scope narrowing (2026-12-05, user direction): an
 * Egyptian ID scan returns ONLY the fields the user needs — front:
 * name + national number; back: husband's name only. Everything else
 * the pipeline read (nationality, DOB, address, marital status,
 * factory number, …) is cleared at the end of runDocumentOcr, so the
 * review modal and the stored record carry only the narrowed scope.
 * Passports / marriage certificates / GENERIC are untouched.
 * DOB stays an internal detail only (the digit reader's cross-check
 * already ran before this) — it is never returned as a field.
 * overallConfidence is recomputed from the kept fields only: the old
 * 4-field average would count the cleared fields as zeros and sink
 * every good scan. requiresHumanReview is never cleared here — the
 * per-field review flags on the kept fields still gate approval.
 */
const EMPTY_FIELD: OcrFieldExtraction = { value: '', confidence: 0, lowConfidence: false, verified: false };

/** Optional extraction fields (absent when never read): delete, don't empty — the modal renders an EXTRA field whenever the key exists, even with an empty value. */
const OPTIONAL_SCOPE_KEYS = new Set(['maritalStatus', 'husbandName']);

function narrowIdCardScope(parsed: OcrExtractionResult): void {
  const clearFields = (keys: Array<keyof OcrExtractionResult['fields']>) => {
    for (const k of keys) {
      if (OPTIONAL_SCOPE_KEYS.has(k)) {
        delete (parsed.fields as Record<string, OcrFieldExtraction | undefined>)[k];
      } else {
        (parsed.fields as Record<string, OcrFieldExtraction>)[k] = { ...EMPTY_FIELD };
      }
    }
  };
  if (parsed.template === 'EGY_ID_FRONT') {
    clearFields([
      'nationality', 'dateOfBirth', 'issueDate', 'expiryDate', 'gender', 'address', 'governorate',
      'factoryNumber', 'spouseFullName', 'spouseIdNumber', 'spouseDateOfBirth', 'spouseNationality',
      'marriageDate', 'marriagePlace', 'certificateNumber', 'registrar', 'maritalStatus', 'husbandName'
    ]);
    const confs = [parsed.fields.fullName.confidence, parsed.fields.idNumber.confidence].filter((c) => c > 0);
    if (confs.length > 0) {
      parsed.overallConfidence = Math.round(confs.reduce((a, b) => a + b, 0) / confs.length);
    }
  } else if (parsed.template === 'EGY_ID_BACK') {
    clearFields([
      'fullName', 'fullNameAr', 'idNumber', 'nationality', 'dateOfBirth', 'issueDate', 'expiryDate',
      'gender', 'address', 'governorate', 'factoryNumber', 'spouseFullName', 'spouseIdNumber',
      'spouseDateOfBirth', 'spouseNationality', 'marriageDate', 'marriagePlace', 'certificateNumber',
      'registrar', 'maritalStatus'
    ]);
    if (parsed.idBack) {
      parsed.idBack = {
        ...parsed.idBack,
        address: '',
        factoryNumber: '',
        issueDate: '',
        expiryDate: '',
        profession: '',
        religion: '',
        maritalStatus: '',
        maritalStatusDetail: { ...parsed.idBack.maritalStatusDetail, value: null, confidence: 0, needsReview: false }
      };
    }
    const h = parsed.fields.husbandName;
    if (h && h.value) parsed.overallConfidence = Math.round(h.confidence);
  }
}

/**
 * Crop one user-drawn relative zone from the image (sharp extract, EXIF
 * auto-orient). The number zone is cropped RAW (no greyscale/resize):
 * readIdStrip decodes it itself, and the template reader was tuned on
 * original pixels. The name zone goes through cropZone instead (the
 * standard name-zone path: greyscale + 1600px cap).
 */
async function cropUserZone(input: Buffer, zone: UserZone): Promise<Buffer> {
  // EXIF rule (zones mapping fix, 2026-12-06): measure the rect on the
  // ORIENTED pixels — the old metadata-then-rotate order read the wrong
  // region on orientation-6 phone photos. See cropZone (ocrZones.ts).
  // orientedBuffer is gated + lossless: no-EXIF photos pass through
  // byte-identical, so the digit reader's pixels never change.
  const oriented = await orientedBuffer(input);
  const meta = await sharp(oriented).metadata();
  const w = meta.width || 0;
  const h = meta.height || 0;
  if (!w || !h) throw new Error('Could not read image dimensions');
  const left = Math.max(0, Math.floor(w * zone.x));
  const top = Math.max(0, Math.floor(h * zone.y));
  const width = Math.min(w - left, Math.max(1, Math.floor(w * zone.width)));
  const height = Math.min(h - top, Math.max(1, Math.floor(h * zone.height)));
  return await sharp(oriented).extract({ left, top, width, height }).jpeg({ quality: 90 }).toBuffer();
}

/**
 * Crop a user-drawn NUMBER zone the way the digit reader was tuned to
 * be fed: from the ORIGINAL full-res image (never the downscaled work
 * copy), resized to width 1600 + greyscale + PNG — exactly the
 * cropIdStripBand preprocessing. A zone cropped from the downscaled
 * photo is too small when the card is a fraction of the frame (WA0012:
 * card 39% of the frame → zone ~600px wide → "no 14-digit row found"),
 * while the standard strip is ~1500px wide. Same preprocessing as the
 * strip the Paddle/Tesseract cross-check runs on in the standard path.
 * Unlike cropIdStripBand, enlargement IS allowed here: a small photo's
 * zone (card 21: 960px wide) must be presented at the 1600px working
 * resolution — the min-margin gate rejects the 960px read (margin
 * 0.0003) but accepts the 1600px read, exactly as the v1 work-crop
 * did. Upscaling adds no information, only a readable size.
 */
async function cropUserZoneStrip(input: Buffer, zone: UserZone): Promise<Buffer> {
  // EXIF rule (zones mapping fix, 2026-12-06): measure the rect on the
  // ORIENTED pixels — see cropZone (ocrZones.ts). Gated + lossless:
  // no-EXIF photos pass through byte-identical.
  const oriented = await orientedBuffer(input);
  const meta = await sharp(oriented).metadata();
  const w = meta.width || 0;
  const h = meta.height || 0;
  if (!w || !h) throw new Error('Could not read image dimensions');
  const left = Math.max(0, Math.floor(w * zone.x));
  const top = Math.max(0, Math.floor(h * zone.y));
  const width = Math.min(w - left, Math.max(1, Math.floor(w * zone.width)));
  const height = Math.min(h - top, Math.max(1, Math.floor(h * zone.height)));
  return await sharp(oriented)
    .extract({ left, top, width, height })
    .resize({ width: 1600, kernel: 'lanczos3' })
    .greyscale()
    .png()
    .toBuffer();
}

/**
 * Manual-zones scan (zones track, 2026-12-06): read ONLY the regions
 * the receptionist drew in the modal — the name + national-number boxes
 * on the front, the husband-name box on the back. No card detection, no
 * whole-page pass, no union / ladder / lazy fallbacks: a zones scan is
 * the explicit fallback when the automatic read AND the crop both
 * failed, so it must read exactly what was pointed at and nothing else.
 *
 * The same merge contract as the standard zone pass applies inside each
 * region: name = Paddle primary + dictionary + Tesseract cross-check
 * (mergeNameField); number = v9 template digit reader primary + Paddle
 * cross-check (mergeNumberField, 'digit-reader-paddle') — Tesseract
 * never votes on the number, and the checksum gate still rejects a
 * structurally-valid wrong number. One measured exception: the digit
 * reader was tuned on a FLATTENED card at ~1600px strip width, so on a
 * tilted photo the zone read abstains — when it abstains, the SAME
 * drawn region is re-read de-slanted from the flattened card
 * (mapZoneToFlattened: the box's corners through the card quad). The
 * old code instead read the STANDARD strip band of the flattened card
 * plus a bottom-strip digit ladder — regions OUTSIDE the drawn box
 * (a number box drawn over the name lines still returned the number,
 * and the P1 WA0012 baseline number came from the flattened strip, not
 * the box). Both out-of-region fallbacks are removed (zones mapping
 * fix, 2026-12-06): a zones scan reads exactly what was pointed at
 * and nothing else; a region that reads empty leaves its field empty
 * for manual entry — never a guess.
 * The number zone is cropped from the ORIGINAL full-res image with the
 * strip's own preprocessing (cropUserZoneStrip), never from the
 * downscaled work copy, for the same resolution reason.
 * Every filled field stays review-flagged exactly as the merge decides;
 * the document is always requiresHumanReview.
 */
export async function runUserZonesOcr(
  image: Buffer,
  opts: {
    zones: UserZones;
    templateId?: string;
    side?: 'front' | 'back';
    documentType?: string;
    mode?: 'fast' | 'accurate';
    engine?: 'paddle' | 'tesseract';
  }
): Promise<OcrExtractionResult> {
  const started = Date.now();
  const zoneErr = validateUserZones(opts.zones);
  if (zoneErr) throw new PreprocessError('INVALID_ZONES', zoneErr);
  const zones = opts.zones;
  // The v9 template reader's result, in the shape the number merge
  // expects (same mapping as collectFrontZoneData's local summarize).
  const summarizeReader = (r: DigitReadResult): DigitReadSummary => ({
    number: r.number,
    confidence: digitReadConfidence(r),
    dobPrefix: r.dobPrefix,
    dobKnown: r.dobKnown,
    dobMismatch: r.dobMismatch,
    checksumMismatch: r.checksumMismatch,
    meanMse: r.meanMse,
    agree: r.agree,
    gateReason: r.gateReason
  });
  // Zones exist only for Egyptian ID front/back — anything else is a
  // client bug (the modal offers zones only for those templates).
  let isBack: boolean;
  if (opts.templateId === 'EGY_ID_BACK') isBack = true;
  else if (opts.templateId === 'EGY_ID_FRONT') isBack = false;
  else if (opts.templateId) {
    throw new PreprocessError('INVALID_ZONES', 'zones: manual regions are only for Egyptian ID front/back');
  } else isBack = opts.side === 'back';
  const template: OcrTemplate = isBack ? 'EGY_ID_BACK' : 'EGY_ID_FRONT';

  // Orient ONCE (zones mapping fix, 2026-12-06): the receptionist draws
  // on the browser-oriented photo, so every downstream step — the zone
  // crops, the work upscale, card detection/flattening — must share
  // the oriented coordinate space. A stored-orientation buffer would
  // make the crops measure in stored dimensions and apply after
  // .rotate() (wrong region, sometimes a throw — see cropZone).
  // orientedBuffer is gated + lossless: no-EXIF photos pass through
  // byte-identical, so the digit reader's pixels never change.
  try {
    image = await orientedBuffer(image);
  } catch {
    // Scan the image as-is, never smaller.
  }

  // Upscale small images to the pipeline's working resolution (same rule
  // as the cropped path): zones are relative, so they stay valid on the
  // upscaled buffer. Upscaling adds no information — it only presents
  // the existing pixels at a readable size.
  const mode = opts.mode === 'accurate' ? 'accurate' : 'fast';
  const targetLongEdge = mode === 'accurate' ? 2400 : 1600;
  let work = image;
  let lowRes = false;
  try {
    const meta = await sharp(image).metadata();
    const longEdge = Math.max(meta.width || 0, meta.height || 0);
    lowRes = longEdge > 0 && longEdge < 800;
    if (longEdge > 0 && longEdge < targetLongEdge) {
      work = await sharp(image)
        .resize({ width: targetLongEdge, height: targetLongEdge, fit: 'inside', kernel: 'lanczos3' })
        .jpeg({ quality: 90 })
        .toBuffer();
    }
  } catch {
    // Scan the image as-is, never smaller.
  }

  const emptyFields = (): OcrExtractionResult['fields'] => ({
    fullName: { ...EMPTY_FIELD },
    fullNameAr: { ...EMPTY_FIELD },
    idNumber: { ...EMPTY_FIELD },
    nationality: { ...EMPTY_FIELD },
    dateOfBirth: { ...EMPTY_FIELD },
    issueDate: { ...EMPTY_FIELD },
    expiryDate: { ...EMPTY_FIELD },
    documentType: { ...EMPTY_FIELD },
    gender: { ...EMPTY_FIELD },
    address: { ...EMPTY_FIELD },
    governorate: { ...EMPTY_FIELD },
    factoryNumber: { ...EMPTY_FIELD },
    spouseFullName: { ...EMPTY_FIELD },
    spouseIdNumber: { ...EMPTY_FIELD },
    spouseDateOfBirth: { ...EMPTY_FIELD },
    spouseNationality: { ...EMPTY_FIELD },
    marriageDate: { ...EMPTY_FIELD },
    marriagePlace: { ...EMPTY_FIELD },
    certificateNumber: { ...EMPTY_FIELD },
    registrar: { ...EMPTY_FIELD }
  });
  const parsed: OcrExtractionResult = {
    documentType: (opts.documentType as OcrExtractionResult['documentType']) || 'NATIONAL_ID',
    template,
    side: isBack ? 'back' : 'front',
    rawText: '',
    overallConfidence: 0,
    requiresHumanReview: true,
    fields: emptyFields(),
    mrz: null,
    egyptianId: null,
    repairs: [],
    warnings: [],
    processingMs: 0,
    languageSet: 'core',
    engine: resolveOcrEngine({ engine: opts.engine }),
    preprocessingSteps: ['user-zones'],
    lowResolutionSource: lowRes,
    zones
  };

  // Flattened-card memo (zones mapping fix): the de-slanted re-read of
  // the SAME drawn region, used only when the raw zone read yields
  // nothing. detectAndFlatten runs at most once per scan; the flattened
  // buffer is upscaled to 1600 like the standard path (a flattened
  // card is only 225–765px long edge on real photos, and the strip
  // reader fails on a small strip — WA0013: checksum-fail at ~500px,
  // correct at 1600px). Mapped coords are relative, so they stay valid
  // on the upscaled buffer.
  let flatCache: { applied: boolean; buffer: Buffer; quad: DetectedQuad | null } | null = null;
  const getFlat = async (): Promise<{ applied: boolean; buffer: Buffer; quad: DetectedQuad | null }> => {
    if (!flatCache) {
      const flat = await detectAndFlatten(image);
      let flatBuf = flat.buffer;
      try {
        const flatMeta = await sharp(flatBuf).metadata();
        const flatLongEdge = Math.max(flatMeta.width || 0, flatMeta.height || 0);
        if (flat.applied && flatLongEdge > 0 && flatLongEdge < 1600) {
          flatBuf = await sharp(flatBuf)
            .resize({ width: 1600, height: 1600, fit: 'inside', kernel: 'lanczos3' })
            .jpeg({ quality: 90 })
            .toBuffer();
        }
      } catch {
        // Use the flattened buffer as-is.
      }
      flatCache = { applied: flat.applied, buffer: flatBuf, quad: flat.quad };
    }
    return flatCache;
  };
  /** Map one drawn zone onto the flattened card (null: no quad / bad geometry). */
  const mappedZone = async (
    zone: UserZone
  ): Promise<{ mapped: { x: number; y: number; width: number; height: number }; flatBuf: Buffer } | null> => {
    try {
      const flat = await getFlat();
      if (!flat.applied || !flat.quad) return null;
      const [imgMeta, flatMeta] = await Promise.all([sharp(image).metadata(), sharp(flat.buffer).metadata()]);
      const mapped = mapZoneToFlattened(
        zone,
        flat.quad.quad,
        imgMeta.width || 0,
        imgMeta.height || 0,
        flatMeta.width || 0,
        flatMeta.height || 0
      );
      if (!mapped) return null;
      return { mapped, flatBuf: flat.buffer };
    } catch {
      return null;
    }
  };

  const zoneTexts: string[] = [];
  let digitEvidence: ReturnType<typeof digitStripReadEvidence> | null = null;
  if (!isBack) {
    if (zones.name) {
      const nameCrop = await cropZone(work, zones.name);
      const { paddle, tesseract } = await recognizeZoneWithBothEngines(nameCrop);
      zoneTexts.push(paddle.text, tesseract.text);
      let name = mergeNameField(paddle, tesseract);
      if (!name.value) {
        // Same drawn region, de-slanted: on a tilted photo the raw
        // zone crop holds slanted glyphs the engines cannot read.
        const m = await mappedZone(zones.name);
        if (m) {
          const flatCrop = await cropZone(m.flatBuf, m.mapped);
          const flatEngines = await recognizeZoneWithBothEngines(flatCrop);
          zoneTexts.push(flatEngines.paddle.text, flatEngines.tesseract.text);
          const flatName = mergeNameField(flatEngines.paddle, flatEngines.tesseract);
          if (flatName.value) {
            name = flatName;
            parsed.warnings.push(
              'Name region unreadable on the raw photo (tilted?) — read the same marked region de-slanted from the flattened card; verify the name against the card.'
            );
          }
        }
      }
      if (name.value) {
        const field = mergedToField(name);
        parsed.fields.fullName = field;
        parsed.fields.fullNameAr = { ...field };
      } else {
        parsed.warnings.push('Name region read empty — type the name manually.');
      }
    }
    if (zones.number) {
      // Number zone: cropped from the ORIGINAL full-res image with the
      // strip's own preprocessing (cropUserZoneStrip) — never from the
      // downscaled work copy (see its comment: WA0012's card is 39% of
      // the frame, and the downscaled zone is too small for the reader).
      const numberCrop = await cropUserZoneStrip(image, zones.number);
      let reader: DigitReadSummary | null = null;
      try {
        reader = summarizeReader(await readIdStrip(numberCrop));
      } catch {
        reader = null;
      }
      const stripEngines = await recognizeZoneWithBothEngines(numberCrop);
      zoneTexts.push(stripEngines.paddle.text, stripEngines.tesseract.text);
      const paddleNums = extractNumberCandidates(stripEngines.paddle.text);
      const tessNums = extractNumberCandidates(stripEngines.tesseract.text);
      let number = mergeNumberField(reader, paddleNums[0] ?? null, tessNums[0] ?? null, {
        primary: 'digit-reader-paddle',
        dobPrefix: reader?.dobPrefix ?? null
      });
      // De-slanted re-read of the SAME drawn region (zones mapping
      // fix, 2026-12-06): the digit reader was tuned on a FLATTENED
      // card, so on a tilted photo the raw zone read abstains ("no
      // 14-digit row found") at every band — the band and the
      // preprocessing are NOT the cause; the perspective is. The old
      // code then read the STANDARD strip band of the flattened card
      // (a region outside the drawn box) and after that a bottom-strip
      // digit ladder (also outside the box). Both are removed: the only
      // second attempt maps the drawn box itself through the card quad
      // onto the flattened card (mapZoneToFlattened) and reads that
      // region. The value stays flagged for review and the warning says
      // where it came from. Never fires when the zone read produced a
      // value.
      if (!number.value) {
        try {
          const m = await mappedZone(zones.number);
          if (m) {
            const mappedCrop = await cropUserZoneStrip(m.flatBuf, m.mapped);
            let flatReader: DigitReadSummary | null = null;
            try {
              flatReader = summarizeReader(await readIdStrip(mappedCrop));
            } catch {
              flatReader = null;
            }
            const flatEngines = await recognizeZoneWithBothEngines(mappedCrop);
            zoneTexts.push(flatEngines.paddle.text, flatEngines.tesseract.text);
            const flatPaddleNums = extractNumberCandidates(flatEngines.paddle.text);
            const flatTessNums = extractNumberCandidates(flatEngines.tesseract.text);
            const flatNumber = mergeNumberField(flatReader, flatPaddleNums[0] ?? null, flatTessNums[0] ?? null, {
              primary: 'digit-reader-paddle',
              dobPrefix: flatReader?.dobPrefix ?? null
            });
            if (flatNumber.value) {
              number = flatNumber;
              reader = flatReader;
              parsed.warnings.push(
                'Number zone unreadable on the raw photo (tilted?) — read the same marked region de-slanted from the flattened card; verify the number against the card.'
              );
            }
          }
        } catch {
          // Mapped re-read failed — the field stays empty for manual entry.
        }
      }
      digitEvidence = digitStripReadEvidence(reader);
      // No digit ladder here (zones mapping fix): the ladder reads the
      // bottom strip of the whole photo — a region outside the drawn
      // box — so it must never rescue a zones scan. A zones number that
      // neither the raw zone read nor the mapped de-slanted re-read
      // produced stays empty for manual entry.
      if (number.value) {
        parsed.fields.idNumber = mergedToField(number);
        const parsedId = parseEgyptianNationalId(number.value);
        if (parsedId && parsedId.structureOk) parsed.egyptianId = parsedId;
        parsed.warnings.push(
          `ID number read from the marked number region (template digit reader v9` +
            (reader ? `, mean MSE ${reader.meanMse.toFixed(3)}, agree ${reader.agree}/14, confidence ${number.confidence}` : '') +
            `) — UNVERIFIED, confirm before approval.` +
            (reader?.dobMismatch
              ? ' DOB box DISAGREES with the number — verify the number against the card.'
              : reader?.dobPrefix
                ? ' DOB cross-check matched.'
                : ' DOB box unreadable — no cross-check.')
        );
      } else {
        parsed.warnings.push(
          `Template digit reader abstained on the marked number region (${reader?.gateReason ?? 'no result'}) — type the number manually.`
        );
      }
    }
  } else if (zones.husbandName) {
    const crop = await cropZone(work, zones.husbandName);
    const { paddle, tesseract } = await recognizeZoneWithBothEngines(crop);
    zoneTexts.push(paddle.text, tesseract.text);
    let merged = mergeBackMaritalFields(paddle.text, tesseract.text);
    if (!merged.husbandName.value) {
      // Same drawn region, de-slanted (zones mapping fix).
      const m = await mappedZone(zones.husbandName);
      if (m) {
        const flatCrop = await cropZone(m.flatBuf, m.mapped);
        const flatEngines = await recognizeZoneWithBothEngines(flatCrop);
        zoneTexts.push(flatEngines.paddle.text, flatEngines.tesseract.text);
        const flatMerged = mergeBackMaritalFields(flatEngines.paddle.text, flatEngines.tesseract.text);
        if (flatMerged.husbandName.value) {
          merged = flatMerged;
          parsed.warnings.push(
            'Husband-name region unreadable on the raw photo (tilted?) — read the same marked region de-slanted from the flattened card; verify the name against the card.'
          );
        }
      }
    }
    if (merged.husbandName.value) {
      parsed.fields.husbandName = mergedToField(merged.husbandName);
    } else {
      parsed.warnings.push('Husband-name region read empty — type the name manually.');
    }
  }

  parsed.rawText = zoneTexts.filter(Boolean).join('\n');
  const confs = [
    parsed.fields.fullName.confidence,
    parsed.fields.idNumber.confidence,
    parsed.fields.husbandName?.confidence ?? 0
  ].filter((c) => c > 0);
  parsed.overallConfidence = confs.length > 0 ? Math.round(confs.reduce((a, b) => a + b, 0) / confs.length) : 0;
  parsed.warnings.unshift(
    'Read from the regions you marked by hand — compare the values against the card itself before approving.'
  );
  parsed.processingMs = Date.now() - started;
  // Diagnostics (honest subset): no whole-page pass ran, so there is no
  // first-pass text or preprocessing race to report; the stats describe
  // the image the zones were actually read from.
  let workMeta = { width: 0, height: 0, mean: 0, stddev: 0 };
  try {
    const meta = await sharp(work).metadata();
    const stats = await sharp(work).stats();
    const means = stats.channels.map((c) => c.mean);
    const stds = stats.channels.map((c) => c.stdev);
    workMeta = {
      width: meta.width || 0,
      height: meta.height || 0,
      mean: means.length ? means.reduce((a, b) => a + b, 0) / means.length : 0,
      stddev: stds.length ? stds.reduce((a, b) => a + b, 0) / stds.length : 0
    };
  } catch {
    // Diagnostics stay zeroed; the scan itself already succeeded.
  }
  const fieldsFilled = [
    parsed.fields.fullName,
    parsed.fields.fullNameAr,
    parsed.fields.idNumber,
    parsed.fields.husbandName
  ].filter((f) => f?.value).length;
  parsed.diagnostics = {
    version: APP_VERSION,
    langPathSource: 'bundled',
    langPath: null,
    langFiles: [],
    preprocessed: {
      width: workMeta.width,
      height: workMeta.height,
      mean: workMeta.mean,
      stddev: workMeta.stddev,
      angleCorrected: 0,
      steps: ['user-zones']
    },
    firstPassChars: 0,
    retry: 'none',
    retryChars: null,
    retryVariants: [],
    retryWinner: 'first',
    cardDetect: { applied: false, quads: 0, quadAreaFrac: null, multiCard: false },
    cropped: true,
    mrzBandMethod: null,
    digitStrip: digitEvidence
      ? {
          source: 'flattened',
          flat: digitEvidence,
          unwarped: null,
          ladder: digitLadderEvidence(null),
          lazy: lazyNidEvidence(null)
        }
      : undefined,
    preprocessedBlank: workMeta.mean > 250 && workMeta.stddev < 5,
    rawTextLen: (parsed.rawText || '').length,
    fieldsFilled,
    overallConfidence: parsed.overallConfidence,
    processingMs: parsed.processingMs
  };
  console.log(
    `[ocr] scan done ${parsed.processingMs}ms version=${APP_VERSION} template=${template} zones ` +
      `name=${zones.name ? 'y' : 'n'} number=${zones.number ? 'y' : 'n'} husband=${zones.husbandName ? 'y' : 'n'} ` +
      `fields=${fieldsFilled} conf=${parsed.overallConfidence}`
  );
  return parsed;
}

/**
 * Focus-field re-read (focus track, 2026-12-08): re-extract ONE field
 * with the full effort, after the user confirmed the other field
 * ("ركّز على الفاضي"). Reuses the zones machinery (cropZone,
 * cropUserZoneStrip, mapZoneToFlattened, orientedBuffer,
 * detectAndFlatten, recognizeZoneWithBothEngines) — no full re-scan,
 * and the result contains ONLY the target field: the confirmed field
 * is never re-read and can never be overwritten.
 *
 * Variants (first non-empty value wins; 45s soft budget checked
 * between variants): number — raw strip, 2x-upscaled strip, rotated
 * ±3°, de-slanted mapped zone (drawn only). No digit ladder and no
 * lazy NID: both already ran in full mode / are forbidden outside a
 * drawn box, so they add nothing here. Name — raw wide zone,
 * de-slanted mapped zone (drawn only), wider (+15% context — tight
 * name boxes fail from lack of context), rotated ±3°.
 *
 * SAFETY: the merge contracts can return an agreed name with
 * needsReview=false (the dictionary accepts it) — the known dual-agree
 * defect (card 21's agreed-wrong name). refocusOcrField therefore
 * FORCES needsReview: true, verified: false, lowConfidence: true on
 * any returned value, regardless of the merge: a focus value is a
 * proposal the user still confirms in the modal, never an accepted
 * fact.
 */
export type FocusFieldKey = 'fullNameAr' | 'idNumber' | 'husbandName';
export type FocusZoneSource = 'drawn' | 'template' | 'none';
export interface FocusFieldResult {
  field: FocusFieldKey;
  value: string;
  confidence: number;
  lowConfidence: boolean;
  verified: false;
  source: string;
  needsReview: boolean;
  engineAgreement: 'agree' | 'disagree' | 'single';
  zoneSource: FocusZoneSource;
  zoneUsed: { x: number; y: number; width: number; height: number } | null;
  variantsTried: string[];
  winnerVariant: string | null;
  warnings: string[];
  processingMs: number;
}

/** Soft per-field budget for the focused re-read (ms). */
export const FOCUS_FIELD_BUDGET_MS = 45000;

function focusExpandZone(zone: UserZone, frac: number): UserZone {
  const dx = (zone.width * frac) / 2;
  const dy = (zone.height * frac) / 2;
  const x0 = Math.max(0, zone.x - dx);
  const y0 = Math.max(0, zone.y - dy);
  const x1 = Math.min(1, zone.x + zone.width + dx);
  const y1 = Math.min(1, zone.y + zone.height + dy);
  return { x: x0, y: y0, width: Math.max(0, x1 - x0), height: Math.max(0, y1 - y0) };
}

export async function refocusOcrField(
  image: Buffer,
  field: FocusFieldKey,
  opts: { drawnZone?: UserZone } = {}
): Promise<FocusFieldResult> {
  const started = Date.now();
  const warnings: string[] = [];
  const variantsTried: string[] = [];
  const budgetLeft = () => Date.now() - started < FOCUS_FIELD_BUDGET_MS;
  const emptyResult = (zoneSource: FocusZoneSource): FocusFieldResult => ({
    field,
    value: '',
    confidence: 0,
    lowConfidence: true,
    verified: false,
    source: 'focus-field',
    needsReview: true,
    engineAgreement: 'single',
    zoneSource,
    zoneUsed: null,
    variantsTried,
    winnerVariant: null,
    warnings,
    processingMs: Date.now() - started
  });

  const isBack = field === 'husbandName';
  // Same input bound as the scan path (2026-12-23): a giant stored or
  // uploaded image must not decode at full size inside detect/flatten.
  try {
    image = (await boundOcrInputSize(image)).buffer;
  } catch (err) {
    warnings.push(err instanceof PreprocessError ? err.message : 'تعذّرت قراءة الصورة — صوّر البطاقة من جديد.');
    return emptyResult('none');
  }
  const oriented = await orientedBuffer(image).catch(() => image);
  let base: Buffer = oriented;
  let zone: UserZone | null = null;
  let zoneSource: FocusZoneSource = 'none';
  let flatCache: Awaited<ReturnType<typeof detectAndFlatten>> | null = null;
  const getFlat = async () => {
    if (!flatCache) flatCache = await detectAndFlatten(oriented);
    return flatCache;
  };

  if (opts.drawnZone) {
    base = oriented;
    zone = opts.drawnZone;
    zoneSource = 'drawn';
  } else if (isBack) {
    base = oriented;
    const hz = EGY_ID_BACK_ZONE_MAP.husbandName;
    zone = { x: hz.x, y: hz.y, width: hz.width, height: hz.height };
    zoneSource = 'template';
  } else {
    const flat = await getFlat();
    if (flat.applied) {
      base = flat.buffer;
      zoneSource = 'template';
    } else if (flat.quad && flat.quad.areaFrac >= 0.5) {
      base = oriented;
      zoneSource = 'template';
    } else {
      warnings.push('Card not found in the photo — draw the region yourself (zones) and retry.');
      return emptyResult('none');
    }
    if (field === 'fullNameAr') {
      const nz = EGY_ID_FRONT_ZONES.name;
      zone = { x: nz.x, y: nz.y, width: nz.width, height: nz.height };
    }
    // idNumber: the strip band is the zone (see zoneUsed below).
  }

  const zoneUsed = zone
    ? { x: zone.x, y: zone.y, width: zone.width, height: zone.height }
    : field === 'idNumber'
      ? { x: 0, y: 0.55, width: 1, height: 0.45 }
      : null;

  const toFocusResult = (merged: MergedField, variant: string): FocusFieldResult => ({
    field,
    value: merged.value,
    confidence: merged.confidence,
    // FORCED: a focus value is a proposal — the user still confirms it.
    lowConfidence: true,
    verified: false,
    source: merged.source,
    needsReview: true,
    engineAgreement: merged.engineAgreement,
    zoneSource,
    zoneUsed,
    variantsTried,
    winnerVariant: variant,
    warnings,
    processingMs: Date.now() - started
  });

  const mappedZone = async (): Promise<{ flat: Buffer; zone: UserZone } | null> => {
    if (!zone || zoneSource !== 'drawn') return null;
    try {
      const flat = await getFlat();
      if (!flat.applied || !flat.quad) return null;
      const [imgMeta, flatMeta] = await Promise.all([sharp(oriented).metadata(), sharp(flat.buffer).metadata()]);
      const mapped = mapZoneToFlattened(
        zone,
        flat.quad.quad,
        imgMeta.width || 0,
        imgMeta.height || 0,
        flatMeta.width || 0,
        flatMeta.height || 0
      );
      if (!mapped) return null;
      return { flat: flat.buffer, zone: mapped };
    } catch {
      return null;
    }
  };

  if (field === 'idNumber') {
    const baseStrip = zoneSource === 'drawn' && zone
      ? await cropUserZoneStrip(oriented, zone)
      : await cropIdStripBand(base);
    const readStrip = async (strip: Buffer): Promise<MergedField> => {
      let reader: DigitReadSummary | null = null;
      try {
        const r = await readIdStrip(strip);
        reader = {
          number: r.number,
          confidence: digitReadConfidence(r),
          dobPrefix: r.dobPrefix,
          dobKnown: r.dobKnown,
          dobMismatch: r.dobMismatch,
    checksumMismatch: r.checksumMismatch,
          meanMse: r.meanMse,
          agree: r.agree,
          gateReason: r.gateReason
        };
      } catch { reader = null; }
      const { paddle, tesseract } = await recognizeZoneWithBothEngines(strip);
      const paddleNums = extractNumberCandidates(paddle.text);
      const tessNums = extractNumberCandidates(tesseract.text);
      return mergeNumberField(reader, paddleNums[0] ?? null, tessNums[0] ?? null, {
        primary: 'digit-reader-paddle',
        dobPrefix: reader?.dobPrefix ?? null
      });
    };
    const variants: Array<{ name: string; build: () => Promise<Buffer> }> = [
      { name: 'raw', build: async () => baseStrip },
      { name: 'upscaled-2x', build: async () => await sharp(baseStrip).resize({ width: 3200, kernel: 'lanczos3' }).png().toBuffer() },
      { name: 'rotated+3', build: async () => await sharp(baseStrip).rotate(3, { background: { r: 255, g: 255, b: 255 } }).png().toBuffer() },
      { name: 'rotated-3', build: async () => await sharp(baseStrip).rotate(-3, { background: { r: 255, g: 255, b: 255 } }).png().toBuffer() }
    ];
    if (zoneSource === 'drawn') {
      // Drawn zone: the de-slanted strip is the most different evidence
      // (flattened card, not the raw photo the zones scan already read)
      // — try it FIRST so the 45s budget never cuts it off.
      variants.unshift({
        name: 'deslanted',
        build: async () => {
          const m = await mappedZone();
          if (!m) throw new Error('no mapped zone');
          return await cropUserZoneStrip(m.flat, m.zone);
        }
      });
    }
    for (const v of variants) {
      if (!budgetLeft()) { warnings.push(`Focus budget (${FOCUS_FIELD_BUDGET_MS / 1000}s) reached after ${variantsTried.length} variants.`); break; }
      variantsTried.push(v.name);
      let merged: MergedField | null = null;
      try { merged = await readStrip(await v.build()); } catch { merged = null; }
      if (merged && merged.value) return toFocusResult(merged, v.name);
    }
    return emptyResult(zoneSource);
  }

  // Name fields (front fullNameAr / back husbandName).
  const baseCrop = await cropZone(base, zone!);
  const readCrop = async (crop: Buffer): Promise<MergedField> => {
    const { paddle, tesseract } = await recognizeZoneWithBothEngines(crop);
    if (isBack) return mergeBackMaritalFields(paddle.text, tesseract.text).husbandName;
    return mergeNameField(paddle, tesseract);
  };
  const variants: Array<{ name: string; build: () => Promise<Buffer> }> = [
    { name: 'raw', build: async () => baseCrop }
  ];
  if (zoneSource === 'drawn') {
    // Drawn zone: de-slanted (flattened card) and wider (+15% context)
    // are the genuinely new evidence — the zones scan already read the
    // raw drawn zone. Try them FIRST so the 45s budget never cuts them off.
    variants.unshift(
      {
        name: 'deslanted',
        build: async () => {
          const m = await mappedZone();
          if (!m) throw new Error('no mapped zone');
          return await cropZone(m.flat, m.zone);
        }
      },
      {
        name: 'wider',
        build: async () => await cropZone(base, focusExpandZone(zone!, 0.15))
      }
    );
  }
  variants.push(
    { name: 'rotated+3', build: async () => await sharp(baseCrop).rotate(3, { background: { r: 255, g: 255, b: 255 } }).png().toBuffer() },
    { name: 'rotated-3', build: async () => await sharp(baseCrop).rotate(-3, { background: { r: 255, g: 255, b: 255 } }).png().toBuffer() }
  );
  for (const v of variants) {
    if (!budgetLeft()) { warnings.push(`Focus budget (${FOCUS_FIELD_BUDGET_MS / 1000}s) reached after ${variantsTried.length} variants.`); break; }
    variantsTried.push(v.name);
    let merged: MergedField | null = null;
    try { merged = await readCrop(await v.build()); } catch { merged = null; }
    if (merged && merged.value) return toFocusResult(merged, v.name);
  }
  return emptyResult(zoneSource);
}

/**
 * Flatten-on-upload gate (2026-12-07): a cropped upload is flattened
 * only when the detected card is clearly a SUB-REGION of the upload —
 * i.e. the upload is a full photo with background to remove. A tight
 * pre-cropped card fills the frame (areaFrac 0.65–1.0); re-flattening
 * it to a tilted inner quad CUTS content — measured: WA0012's flat
 * upload re-flattened to a 0.884 quad lost its name (correct → empty).
 * Measured on the real-20 set: full photos needing flatten are
 * 0.21–0.41, flat uploads are 0.65–1.0. Full mode is unaffected (it
 * trusts detectAndFlatten's own applied flag directly).
 */
export const CROPPED_FLATTEN_MAX_AREA_FRAC = 0.5;
export function croppedFlattenApplies(quad: DetectedQuad | null): boolean {
  return !!quad && quad.areaFrac < CROPPED_FLATTEN_MAX_AREA_FRAC;
}

/**
 * Scan-level concurrency bound (2026-12-23 adversarial track): the
 * engine queues are bounded per job, but nothing bounded how many
 * SCANS ran at once — each holds several full-size buffers and sharp
 * pipelines, so a burst of uploads multiplies memory until the process
 * dies (a single 200x20000 image already OOM-killed locally). At most
 * OCR_MAX_CONCURRENT_SCANS (default 2) scans run; the rest wait in a
 * bounded queue (OCR_SCAN_QUEUE_MAX, default 10) with a wait timeout,
 * then fail as OCR_BUSY (route: 503, clear Arabic) instead of piling
 * up. On Vercel this is per instance, which is exactly the memory
 * domain that needs bounding.
 */
const MAX_CONCURRENT_SCANS = Math.max(1, Number(process.env.OCR_MAX_CONCURRENT_SCANS || 2));
const SCAN_QUEUE_MAX = Math.max(0, Number(process.env.OCR_SCAN_QUEUE_MAX ?? 10));
const SCAN_QUEUE_TIMEOUT_MS = Number(process.env.OCR_SCAN_QUEUE_TIMEOUT_MS || 90_000);
let activeScans = 0;
const scanWaiters: Array<() => void> = [];

async function acquireScanSlot(): Promise<void> {
  if (activeScans < MAX_CONCURRENT_SCANS) {
    activeScans++;
    return;
  }
  if (scanWaiters.length >= SCAN_QUEUE_MAX) {
    throw new OcrEngineError('OCR_BUSY', 'Too many scans in progress — please retry in a moment');
  }
  await new Promise<void>((resolve, reject) => {
    const waiter = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      const i = scanWaiters.indexOf(waiter);
      if (i >= 0) scanWaiters.splice(i, 1);
      reject(new OcrEngineError('OCR_BUSY', 'Scan queue wait timed out — please retry in a moment'));
    }, SCAN_QUEUE_TIMEOUT_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
    scanWaiters.push(waiter);
  });
  activeScans++;
}

function releaseScanSlot(): void {
  activeScans = Math.max(0, activeScans - 1);
  const next = scanWaiters.shift();
  if (next) next();
}

export async function runDocumentOcr(imagePath: string, opts: ScanOptions = {}): Promise<OcrExtractionResult> {
  await acquireScanSlot();
  try {
    return await runDocumentOcrInner(imagePath, opts);
  } finally {
    releaseScanSlot();
  }
}

/**
 * Warm every engine + the digit template bank in the background
 * (2026-12-23): a cold instance's first scan otherwise pays Paddle
 * session load + Tesseract worker spawn + bank parse inside the
 * receptionist's wait (cold first scan measured 21.9 s vs ~13 s warm
 * locally, synthetic). Fire-and-forget from server startup; each leg
 * already swallows its own failure.
 */
export function warmOcrEngines(): void {
  void getPaddleEngine().warmUp();
  void getOcrPool().warmUp();
  try {
    loadTemplateBank();
  } catch (err) {
    console.warn(`[ocr] digit bank warm-up failed: ${(err as Error).message}`);
  }
}

async function runDocumentOcrInner(imagePath: string, opts: ScanOptions = {}): Promise<OcrExtractionResult> {
  if (!fs.existsSync(imagePath)) {
    throw new Error(`OCR image file not found: ${imagePath}`);
  }
  const started = Date.now();
  const mode = opts.mode === 'accurate' ? 'accurate' : 'fast';
  /** Crop-first mode: the uploaded image is already a cropped card. */
  const cropped = opts.cropped === true;
  let original: Buffer = fs.readFileSync(imagePath);
  // Keep the FULL photo for the template-classification pass (below):
  // `original` is reassigned to the flattened card by cardDetect, and
  // the flattened quad is often a text fragment that excludes the
  // header — the header evidence for classification lives in the
  // whole photo. `fullPhoto` is a reference to the same buffer, never
  // mutated (reassignment does not mutate).
  let fullPhoto: Buffer = original;
  // Every whole-page text the pipeline produces, for the classifier's
  // signal pool (first pass + retry candidates + CJK re-run). Free
  // evidence — these recognitions already ran.
  const passTexts: string[] = [];
  /** Whole-page confidence per passTexts entry (parallel array). */
  const passConfs: number[] = [];

  // DoS guard (WP-1): magic bytes FIRST. A non-image must never reach
  // sharp or the Tesseract worker thread — the baseline repro proved a
  // .txt upload makes leptonica's pixReadStream throw inside the worker
  // thread, uncaught, killing the whole Node process. The multer MIME
  // filter cannot stop this: it trusts the client-supplied Content-Type.
  if (!isSupportedImage(original)) {
    throw new PreprocessError(
      'UNSUPPORTED_FILE_TYPE',
      'صيغة الصورة غير مدعومة (HEIC بتاعة آيفون) — صوّر بصيغة JPEG أو PNG وحاول تاني.'
    );
  }

  // Input-size bound + blank fast path (2026-12-23 adversarial track,
  // synthetic measurements): a 12000x9000 white JPEG (634 KB) took
  // 61.7 s / 737 MB peak, a 20000x200 strip 71.9 s, a 200x20000 strip
  // OOM-KILLED the process, and a plain white/black 1600x1000 frame
  // burned 16.7-17.7 s of engine time to return 0%. Bound the
  // dimensions before any pixel loop or engine decode (downscale once
  // to a 4000 px long edge — nothing downstream reads more; reject
  // >64 MP / <600 px / <40 px short edge with clear Arabic), and
  // return an honest empty result immediately for a solid frame.
  const bounded = await boundOcrInputSize(original);
  if (bounded.resized) {
    original = bounded.buffer;
    fullPhoto = bounded.buffer;
    console.log(`[ocr] oversized upload downscaled to ${bounded.width}x${bounded.height} before scan`);
  }
  const blankProbe = await probeBlankImage(original);
  if (blankProbe.blank) {
    const parsed = parseArabicOrEnglishIdText('', [], 0, { side: opts.side, templateId: opts.templateId });
    parsed.warnings.push('الصورة فارغة أو بلون واحد — صوّر البطاقة داخل الإطار بإضاءة جيدة وحاول تاني.');
    parsed.requiresHumanReview = true;
    parsed.processingMs = Date.now() - started;
    parsed.preprocessingSteps = ['blank-fast-path'];
    parsed.diagnostics = {
      version: APP_VERSION,
      langPathSource: 'bundled',
      langPath: null,
      langFiles: [],
      preprocessed: {
        width: bounded.width,
        height: bounded.height,
        mean: blankProbe.mean,
        stddev: blankProbe.stddev,
        angleCorrected: 0,
        steps: ['blank-fast-path']
      },
      firstPassChars: 0,
      retry: 'none',
      retryChars: null,
      retryVariants: [],
      retryWinner: 'first',
      cardDetect: { applied: false, quads: 0, quadAreaFrac: null, multiCard: false },
      cropped,
      mrzBandMethod: null,
      digitStrip: undefined,
      union: undefined,
      engineFailures: undefined,
      templateClassification: parsed.templateClassification,
      templateClassMs: null,
      preprocessedBlank: true,
      rawTextLen: 0,
      fieldsFilled: 0,
      overallConfidence: 0,
      processingMs: parsed.processingMs
    };
    console.log(`[ocr] blank image fast path ${parsed.processingMs}ms mean=${blankProbe.mean} stddev=${blankProbe.stddev}`);
    return parsed;
  }

  // Sharpness diagnostic (track 3): Laplacian variance of the original
  // photo. Never blocks the scan — a soft photo only earns a
  // 'retake the photo' hint in the response (warning push near the end
  // of this function). Computed once, up front, on the unflattened
  // original (flattening would resample it). A diagnostic failure is
  // never a scan failure. Started as a promise and awaited near the
  // end (2026-12-23): it is pure diagnostic, so its decode + JS loop
  // overlaps card detection instead of serialising in front of it.
  const sharpnessPromise: Promise<ImageSharpness | null> = opts.zones
    ? Promise.resolve(null)
    : imageSharpnessScore(original).catch(() => null);

  // Manual-zones mode (zones track, 2026-12-06): the receptionist drew
  // the name + number boxes (or the husband-name box on the back) — read
  // ONLY those regions. Returns early; the standard pipeline below
  // (card detection, preprocessing race, whole-page, union, ladder,
  // lazy) never runs for a zones scan.
  if (opts.zones) {
    return await runUserZonesOcr(original, {
      zones: opts.zones,
      templateId: opts.templateId,
      side: opts.side,
      documentType: opts.documentType,
      mode,
      engine: resolveOcrEngine(opts)
    });
  }

  // Structural fix 2026-12-04 (real-20 test): the zones were measured
  // on frame-filling cards, but real phone photos hold a small tilted
  // card in a big frame — the zones then read the header/address as
  // the name (Egyptian-front name 0/8). Detect the document rectangle
  // and flatten it FIRST; every later pass (preprocess, zones, MRZ,
  // strip) then works on the flattened card. In-memory only: the
  // stored upload is NOT overwritten (the manual-perspective route
  // already overwrites the file when the client supplies corners).
  // Detection failure never fails the scan — the whole photo is used
  // exactly as before. Multi-card photos scan the LARGEST document
  // and warn about the rest (the user rescans the others separately);
  // scanning every card in one request would need a multi-result
  // response the route does not have.
  let cardDetectInfo = { applied: false, quads: 0, quadAreaFrac: null as number | null, multiCard: false };
  const cardSteps: string[] = ['card-detect:none'];
  const preScanWarnings: string[] = [];
  // Depth-2 track (2026-12-04): the strip the digit reader needs is
  // cropped from the ORIGINAL photo, so keep it before the flatten
  // reassignment below. Geometry for the inverse map: the quad the
  // warp used, the flattened size before upscale, and the upscaled
  // size (the strip rect is defined in upscaled card coords).
  const photoBeforeFlatten = original;
  let unwarpedStripBuf: Buffer | null = null;
  let detectedQuad: DetectedQuad | null = null;
  let flatW0 = 0;
  let flatH0 = 0;
  let upW = 0;
  let upH = 0;
  try {
    // Flatten-on-upload (2026-12-07): run the SAME card detection
    // the full path trusts, also in cropped mode. The cropped upload
    // may be a FULL photo (the modal's full-frame crop, or the
    // "pre-cropped" fast path tapped on an uncropped photo) — scanning
    // that unflattened leaves Tesseract on the whole tilted photo
    // with background, which crawls toward the 30s per-job guard
    // (WA0012/WA0002 502 on the fixed-crop path; full-frame walls
    // 24–26s on a quiet VM, name+number degraded). A tight
    // pre-cropped card fills the frame, and detectAndFlatten already
    // declines those (FRAME_FILLING_FRAC); the croppedFlattenApplies
    // gate below is the second guard for near-frame quads that would
    // cut content (see its comment).
    const rawDetected = await detectAndFlatten(original);
    const flattenApplies =
      rawDetected.applied && (!cropped || croppedFlattenApplies(rawDetected.quad));
    const detected = flattenApplies
      ? rawDetected
      : { applied: false, quads: rawDetected.quads, quad: rawDetected.quad, buffer: original };
    cardDetectInfo = {
      applied: detected.applied,
      quads: detected.quads.length,
      quadAreaFrac: detected.quad ? detected.quad.areaFrac : null,
      multiCard: detected.quads.length > 1
    };
    if (detected.applied) {
      let flatBuf = detected.buffer;
      // Upscale small crops to the pipeline's working resolution: a
      // flattened crop is only the document's pixels inside the photo
      // (225–765px long edge on the real-20 set), and preprocessImage
      // refuses anything under MIN_LONG_EDGE=800 — 14/20 real scans
      // 400ed on this before any OCR ran. The floor is about the
      // UPLOAD's quality (the original photo passes it); the crop must
      // be enlarged to be read — Tesseract reads ~30px x-height best,
      // and the pipeline never enlarges (withoutEnlargement), so
      // enlarge here with lanczos3. Upscaling adds no information, it
      // only presents the existing pixels at a readable size. The
      // upscale runs BEFORE `original` is reassigned, so a failure
      // here falls back to the whole photo (catch below), never to a
      // small crop that preprocess would reject.
      const targetLongEdge = mode === 'accurate' ? 2400 : 1600;
      const flatMeta = await sharp(flatBuf).metadata();
      const flatLongEdge = Math.max(flatMeta.width || 0, flatMeta.height || 0);
      flatW0 = flatMeta.width || 0;
      flatH0 = flatMeta.height || 0;
      detectedQuad = detected.quad;
      cardSteps[0] = cropped ? 'card-detect:cropped-flattened' : 'card-detect:flattened';
      if (flatLongEdge > 0 && flatLongEdge < targetLongEdge) {
        flatBuf = await sharp(flatBuf)
          .resize({ width: targetLongEdge, height: targetLongEdge, fit: 'inside', kernel: 'lanczos3' })
          .jpeg({ quality: 90 })
          .toBuffer();
        cardSteps.push('card-upscaled');
      }
      const upMeta = await sharp(flatBuf).metadata();
      upW = upMeta.width || 0;
      upH = upMeta.height || 0;
      original = flatBuf;
      if (detected.quads.length > 1) {
        preScanWarnings.push(
          `Detected ${detected.quads.length} documents in this photo — scanned the largest; rescan the others separately.`
        );
      }
    } else if (cropped) {
      // No card quad found (tight pre-cropped card, or no document
      // detected): the old cropped behaviour — upscale a small crop to
      // the pipeline's working resolution (same 1600px long-edge step
      // as the flatten path). preprocessImage refuses anything under
      // MIN_LONG_EDGE=800, and the digit reader needs ~30px glyphs.
      // Upscaling adds no information — it only presents the existing
      // pixels at a readable size. A failure scans the crop as-is,
      // never smaller.
      cardSteps[0] = 'card-detect:skipped-cropped';
      try {
        const cropMeta = await sharp(original).metadata();
        const cropLongEdge = Math.max(cropMeta.width || 0, cropMeta.height || 0);
        const targetLongEdge = mode === 'accurate' ? 2400 : 1600;
        if (cropLongEdge > 0 && cropLongEdge < targetLongEdge) {
          original = await sharp(original)
            .resize({ width: targetLongEdge, height: targetLongEdge, fit: 'inside', kernel: 'lanczos3' })
            .jpeg({ quality: 90 })
            .toBuffer();
          cardSteps.push('card-upscaled');
        }
      } catch (err) {
        console.log(`[ocr] cropped-card upscale failed, scanning as-is: ${(err as Error).message}`);
      }
    }
  } catch (err) {
    cardSteps[0] = 'card-detect:error';
    console.log(`[ocr] card detection failed, using whole photo: ${(err as Error).message}`);
  }

  // Depth-2 track: crop the number strip from the ORIGINAL photo (no
  // perspective warp) — the warped strip blurs glyphs past the digit
  // reader's MSE gate on tilted photos. Best-effort: any failure here
  // leaves the flattened strip as the only read (the incumbent
  // behaviour); the front zone pass records whether a strip was
  // attempted in the diagnostics, never a number.
  if (cardDetectInfo.applied && detectedQuad) {
    try {
      unwarpedStripBuf = await cropUnwarpedStrip(photoBeforeFlatten, detectedQuad.quad, flatW0, flatH0, upW, upH);
    } catch (err) {
      console.log(`[ocr] unwarped strip crop failed, flattened strip only: ${(err as Error).message}`);
      unwarpedStripBuf = null;
    }
  }

  // Port track (2026-12-04): the digit ladder reads the bottom strip of
  // the ORIGINAL photo (V2's NID band, y 0.70–1.00 — independent of
  // quad/template). Cropped here like the unwarped strip, best-effort:
  // any failure skips the ladder (the incumbent behaviour). The 1x
  // strip is the same crop at native resolution (multi-scale pass).
  let ladderStripBuf: Buffer | null = null;
  let ladderStrip1xBuf: Buffer | null = null;
  // Crop-first mode: the strips below are cropped from the ORIGINAL
  // photo using the detected quad — there is no quad and no wider
  // photo here; the digit reader reads the strip band of the cropped
  // card itself (collectFrontZoneData).
  if (!cropped) {
    try {
      // Independent crops of the same photo — parallel (2026-12-23).
      [ladderStripBuf, ladderStrip1xBuf] = await Promise.all([
        cropBottomStripOriginal(photoBeforeFlatten),
        cropBottomStripOriginal(photoBeforeFlatten, null)
      ]);
    } catch (err) {
      console.log(`[ocr] ladder strip crop failed, ladder skipped: ${(err as Error).message}`);
      ladderStripBuf = null;
      ladderStrip1xBuf = null;
    }
  }

  const preprocessed = await preprocessImage(original, mode);
  const engineChoice = resolveOcrEngine(opts);

  const firstSet = pickLanguageSet({ languageHint: opts.languageHint, mode });
  const setDef = LANGUAGE_SETS[firstSet];
  const first = await recognizeWithEngine(preprocessed.buffer, { languageSet: firstSet, psm: '11' }, 'main', engineChoice);
  passTexts.push(first.text || '');
  passConfs.push(first.confidence || 0);
  // Language/model diagnostics describe the MAIN engine (the first
  // pass): ONNX model files for Paddle, tessdata packs for Tesseract.
  const langDesc = isPaddleEngineName(first.engine)
    ? describeOnnxModels()
    : describeLangPath(setDef.langs, setDef.tier);
  let mainEngineName = first.engine;
  let bestText = first.text;
  let bestConf = first.confidence;
  let bestWords = first.wordConfidences;
  let languageSet: LanguageSetId = firstSet;
  let mrzSecondPassRan = false;
  let mrzBandMethod: 'det' | 'geometric' | null = null;
  // Digit-strip comparison evidence (depth-2 track): set by the front
  // zone pass or the legacy fallback; null when neither ran.
  let digitStrip: ReturnType<typeof digitStripEvidence> | null = null;
  // Zone engine failures (2026-12-20): surfaced in diagnostics + log.
  let engineFailures: string[] = [];
  // The buffer the passes actually read. Normally the preprocessed
  // image; replaced by the near-original when the retry wins (below).
  let scanBuffer = preprocessed.buffer;
  let retry: 'none' | 'raw-resize' = 'none';
  let retryChars: number | null = null;
  let retryWarning: string | null = null;
  let retryKept = false;
  let retryReason: string | null = null;

  // Quality-based retry (was: empty-first-pass only, firstChars < 20).
  // The old char-count trigger never fired on a "read as garbage" card
  // (163 chars of garbage sails past <20), so a poor first pass was
  // returned as-is — and in the 10 cases where it did fire it rescued
  // nothing. The trigger is now quality: almost no text, low overall
  // confidence, or the name unread on a template that has one. The name
  // is the one field no later pass can rescue (the digit reader rescues
  // the ID/DOB, the MRZ pass rescues passport fields). ID backs are
  // excluded from the confidence rule: their overall confidence is
  // structurally 0 (no name/ID/DOB on a back), so it carries no signal.
  // The retry is KEPT only under the strict-superset rule (see
  // retryFillsMoreFields) — never on char count or confidence, which
  // fixture 11 proved untrustworthy. Measured 2026-12-04 on all 15
  // fixtures + 2 real cards: the trigger fires on the rescuable case
  // (real card 2: name EMPTY -> filled by the retry) and on no
  // corrupting case; the known misses (degraded fixture 03's expiry,
  // passports 06/12) are covered downstream by the MRZ pass or stay
  // for the reviewer.
  const firstChars = (first.text || '').replace(/\s/g, '').length;
  const firstParsed = parseArabicOrEnglishIdText(first.text, first.wordConfidences, first.confidence, {
    side: opts.side,
    templateId: opts.templateId
  });
  const NAME_EXPECTING: OcrTemplate[] = ['EGY_ID_FRONT', 'GENERIC', 'MARRIAGE_CERT'];
  const nameMissing =
    NAME_EXPECTING.includes(firstParsed.template) &&
    !firstParsed.fields.fullName.value &&
    !firstParsed.fields.fullNameAr.value;
  const poorConfidence = firstParsed.template !== 'EGY_ID_BACK' && firstParsed.overallConfidence < 50;
  retryReason =
    firstChars < 20
      ? `almost no text (${firstChars} chars)`
      : poorConfidence
        ? `low overall confidence (${firstParsed.overallConfidence})`
        : nameMissing
          ? 'name unread'
          : null;
  // Preprocessing variant race (structural fix 2026-12-04): the first
  // pass can be ERASED by preprocessing (0 chars on several real
  // photos — the near-original retry is what rescued the text).
  // normalise and median are only kept when they measurably help, so
  // race the candidates in order [raw-resize, minimal-grey] while the
  // current best is weak; each is kept only under the strict-superset
  // rule (retryFillsMoreFields) — never on char count or confidence.
  // `retry` keeps its legacy meaning (the raw-resize retry ran) so the
  // pinned diagnostics tests hold; retryVariants/retryWinner record
  // the race. The minimal variant is EXIF rotate + resize + greyscale
  // only — no median, no normalise.
  let bestParsed = firstParsed;
  let retryWinner: 'first' | 'raw-resize' | 'minimal' = 'first';
  const retryVariants: string[] = [];
  const weaknessOf = (p: OcrExtractionResult, chars: number): string | null =>
    chars < 20
      ? `almost no text (${chars} chars)`
      : p.template !== 'EGY_ID_BACK' && p.overallConfidence < 50
        ? `low overall confidence (${p.overallConfidence})`
        : NAME_EXPECTING.includes(p.template) && !p.fields.fullName.value && !p.fields.fullNameAr.value
          ? 'name unread'
          : null;
  let currentReason = retryReason;
  for (const cand of [
    { name: 'raw-resize' as const, build: async () => await resizeOnlyImage(original, mode) },
    { name: 'minimal' as const, build: async () => await preprocessMinimal(original, mode) }
  ]) {
    // Crop-first mode: no preprocessing race — the cropped card gets
    // one preprocessImage pass + one first pass (the race exists
    // because preprocessing can ERASE text on whole photos; a
    // cropped card has no such failure mode to race against).
    if (cropped || currentReason === null) break;
    try {
      const candBuf = await cand.build();
      const candRun = await recognizeWithEngine(candBuf, { languageSet: firstSet, psm: '11' }, 'main', engineChoice);
      passTexts.push(candRun.text || '');
      passConfs.push(candRun.confidence || 0);
      if (cand.name === 'raw-resize') retry = 'raw-resize';
      retryVariants.push(cand.name);
      const candChars = (candRun.text || '').replace(/\s/g, '').length;
      if (retryChars === null) retryChars = candChars;
      const candParsed = parseArabicOrEnglishIdText(candRun.text, candRun.wordConfidences, candRun.confidence, {
        side: opts.side,
        templateId: opts.templateId
      });
      if (retryFillsMoreFields(candParsed, bestParsed)) {
        bestText = candRun.text;
        bestConf = candRun.confidence;
        bestWords = candRun.wordConfidences;
        bestParsed = candParsed;
        scanBuffer = candBuf;
        retryKept = true;
        retryWinner = cand.name;
        mainEngineName = candRun.engine;
      }
      currentReason = weaknessOf(bestParsed, (bestText || '').replace(/\s/g, '').length);
    } catch (err) {
      retryWarning = `${cand.name} retry failed: ${(err as Error).message}`;
    }
  }

  // CJK script detection: a fast-pass text full of Han characters on a
  // core (eng+ara) run means the wrong language set — re-run with CJK.
  if (languageSet === 'core' && hasCjk(bestText)) {
    const cjkSet = pickLanguageSet({ languageHint: 'chi_sim', mode });
    const cjk = await recognizeWithEngine(scanBuffer, { languageSet: cjkSet, psm: '11' }, 'main', engineChoice);
    passTexts.push(cjk.text || '');
    passConfs.push(cjk.confidence || 0);
    bestText = cjk.text;
    bestConf = cjk.confidence;
    bestWords = cjk.wordConfidences;
    languageSet = cjkSet;
    mainEngineName = cjk.engine;
  }

  let parsed = parseArabicOrEnglishIdText(bestText, bestWords, bestConf, { side: opts.side, templateId: opts.templateId });
  parsed.languageSet = languageSet;
  // Score-based template classification (depth-2 track 3): when the
  // text-only anchors found nothing (GENERIC), pool the weak signals
  // from every whole-page text already produced plus ONE Paddle
  // recognition pass on the whole photo, and re-parse with the scored
  // template as a hint. The Paddle pass runs ONLY for GENERIC scans
  // (~2-5s single-core; 10s worst case on the largest photo) and never
  // throws — a failure keeps GENERIC. The hint is threaded into the
  // MRZ-merge and accurate-mode re-parses below so they cannot drop it.
  let classifiedHint: OcrTemplate | undefined;
  let templateClassMs: number | null = null;
  // Crop-first mode with a known client templateId (EGY_ID_FRONT /
  // EGY_ID_BACK / PASSPORT / MARRIAGE_CERT): the user already told us
  // the template, and the parser honors it wherever the text allows
  // (the classified hint cannot rescue the remaining cases — the
  // front block needs a parsed Egyptian ID either way). Skip the
  // ~2-5s whole-photo Paddle classification pass. Non-cropped scans
  // keep the old behaviour.
  const knownTemplateId =
    opts.templateId === 'EGY_ID_FRONT' ||
    opts.templateId === 'EGY_ID_BACK' ||
    opts.templateId === 'PASSPORT' ||
    opts.templateId === 'MARRIAGE_CERT';
  if (parsed.template === 'GENERIC' && !(cropped && knownTemplateId)) {
    try {
      const classT0 = Date.now();
      const paddleText = await classifyPhotoText(fullPhoto);
      const pooled = mergeTemplateSignals(
        extractTemplateSignals(bestText),
        ...passTexts.map((t) => extractTemplateSignals(t)),
        extractTemplateSignals(paddleText)
      );
      const scored = scoreTemplate(pooled);
      templateClassMs = Date.now() - classT0;
      if (scored.template !== 'GENERIC') {
        classifiedHint = scored.template as OcrTemplate;
        const reParsed = parseArabicOrEnglishIdText(bestText, bestWords, bestConf, {
          side: opts.side,
          templateId: opts.templateId,
          classifiedTemplate: classifiedHint,
          classificationReasons: scored.reasons
        });
        reParsed.languageSet = languageSet;
        parsed = reParsed;
        parsed.preprocessingSteps.push(`template-class(score:${scored.template})`);
      }
    } catch (err) {
      console.log(`[ocr] template classification pass failed, kept GENERIC: ${(err as Error).message}`);
    }
  }
  if (retryWarning) parsed.warnings.push(retryWarning);
  if (retry === 'raw-resize' && retryChars !== null && retryReason !== null) {
    if (retryKept) {
      parsed.warnings.push(
        `First pass was poor quality (${retryReason}) — retried on the ${retryWinner === 'minimal' ? 'minimal greyscale' : 'near-original'} image, which filled more fields; kept the retry.`
      );
      parsed.preprocessingSteps.push(`retry(${retryWinner})`);
    } else if (firstChars < 20 && retryChars < 20) {
      // Degenerate case, wording pinned by tests/ocr-diagnostics.test.ts:
      // both passes read almost nothing, so the image may be blank.
      parsed.warnings.push(
        `Preprocessed image read almost nothing (${firstChars} chars) — retry on the near-original also read almost nothing (${retryChars} chars); the image may be blank or unreadable.`
      );
    } else {
      parsed.warnings.push(
        `First pass was poor quality (${retryReason}) — retry on the near-original filled no additional fields; kept the first pass.`
      );
    }
  }
  // No Arabic at all on an Egyptian ID front whose scan DID return
  // some (Latin/digit) text means the Arabic model almost certainly
  // did not load on this machine (a silent degradation — the worker
  // keeps going with the remaining languages). Say so plainly instead
  // of returning empty fields. (An entirely empty scan is covered by
  // the retry warning above, not this one.)
  const rawChars = (parsed.rawText || '').replace(/\s/g, '').length;
  if (parsed.template === 'EGY_ID_FRONT' && rawChars > 0 && !/[\u0600-\u06FF]/.test(parsed.rawText || '')) {
    parsed.warnings.push(
      'NO_ARABIC_TEXT: the scan returned no Arabic characters — the Arabic language data may not have loaded on this machine (check the server log for "Failed loading language").'
    );
  }

  // MRZ-crop second pass: bottom band, PSM 6, eng only, MRZ whitelist.
  // MRZ on a tight crop with a whitelist is far more reliable than
  // whole-page MRZ, and it is what makes the check digits pass.
  const looksLikePassport =
    opts.documentType === 'PASSPORT' || parsed.documentType === 'PASSPORT' || detectMrzLines(bestText).length >= 1;
  const mrzNeedsRetry = parsed.mrz !== null && !parsed.mrz.allChecksOk;
  // Paddle blind spot: the whole-page text can never contain an MRZ
  // line under Paddle (the rec dict has no '<' — the filler is
  // invisible, so 'P<DEU...' reads as 'PDEU...' and detectMrzLines
  // finds nothing). The absence of MRZ lines in the main text therefore
  // carries no signal, and the crop pass is the ONLY MRZ detector. Run
  // it for any document that is not a known MRZ-free template (ID
  // front/back, marriage certificate). The merge still requires ALL
  // check digits to pass, so a non-passport crop can never inject a
  // false MRZ — the cost is one Tesseract crop run on generic scans.
  const paddleMrzBlindSpot =
    isPaddleEngineName(mainEngineName) &&
    !parsed.mrz &&
    parsed.template !== 'EGY_ID_FRONT' &&
    parsed.template !== 'EGY_ID_BACK' &&
    parsed.template !== 'MARRIAGE_CERT';
  // ROI gate (track 3): the MRZ band crop + second OCR pass is the
  // expensive ROI — run it only when the page has NOT already proven
  // its MRZ at high confidence (all checks passing AND page_conf >=
  // 90). A literal "page_conf < 0.90" gate would also skip the pass
  // when a confident page simply never read its MRZ (the Paddle
  // blind spot), so the gate is "already proven", not "low conf".
  const mrzAlreadyProven = parsed.mrz?.allChecksOk === true && parsed.overallConfidence >= 90;
  // Egyptian ID / marriage templates have no MRZ by construction
  // (2026-12-23): a spurious pseudo-MRZ line from the digit strip used
  // to trigger the whole band-locate + Tesseract crop pass on plain ID
  // scans (measured on the synthetic guide-crop and back fixtures —
  // mrzBand=det on both, seconds burned, nothing mergeable). Only an
  // explicit passport request overrides the template evidence.
  const mrzFreeTemplate =
    (parsed.template === 'EGY_ID_FRONT' ||
      parsed.template === 'EGY_ID_BACK' ||
      parsed.template === 'MARRIAGE_CERT') &&
    opts.documentType !== 'PASSPORT';
  if ((looksLikePassport || mrzNeedsRetry || paddleMrzBlindSpot) && !mrzAlreadyProven && !mrzFreeTemplate) {
    try {
      // MRZ band detection (structural fix 2026-12-04): on tilted
      // phone photos the MRZ strip was found in 1/11 only — the
      // geometric bottom-35% band misses a tilted strip. Detect the
      // strip from the text boxes first; locateMrzBand falls back to
      // the geometric band internally and never throws. The input is
      // the flattened card (or the whole photo when no card was
      // detected), so the band coordinates are in the right frame.
      let band: Buffer;
      try {
        const located = await locateMrzBand(original);
        band = located.crop;
        mrzBandMethod = located.method;
      } catch {
        band = await cropMrzBand(original);
        mrzBandMethod = 'geometric';
      }
      // The MRZ band always goes to the Tesseract pool (see
      // recognizeWithEngine): the Arabic rec dict has no '<'.
      const mrzRun = await recognizeWithEngine(
        band,
        {
          languageSet: 'core',
          langs: ['eng'],
          psm: '6',
          whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789<'
        },
        'mrz',
        engineChoice
      );
      mrzSecondPassRan = true;
      // The crop alone often fails to parse (its name line lost its
      // filler tail, so it has only one candidate line) while the
      // MERGED text (whole-page name line + crop data line) parses
      // cleanly — fixture 15 proved it. So attempt the merge whenever
      // the crop has any MRZ candidate line and the whole-page MRZ is
      // missing or failing. Acceptance: a PASSING merged MRZ always
      // replaces the current result; a FAILING merged MRZ replaces it
      // only when there is no whole-page MRZ at all. That is the
      // parser's own best-effort rule (a failing MRZ still fills
      // fields, all unverified, review required — exactly what the
      // whole-page path does for Tesseract): under Paddle there is
      // never a whole-page MRZ, so rejecting a failing crop MRZ would
      // leave the scan with no MRZ at all (fixtures 08/09 proved it).
      // A failing MRZ never replaces an existing one, passing or not.
      const cropHasMrz = detectMrzLines(mrzRun.text).length >= 1;
      if (cropHasMrz && (!parsed.mrz || !parsed.mrz.allChecksOk)) {
        const merged = parseArabicOrEnglishIdText(
          `${bestText}\n${mrzRun.text}`,
          [...bestWords, ...mrzRun.wordConfidences],
          Math.max(bestConf, mrzRun.confidence),
          {
            side: opts.side,
            templateId: opts.templateId,
            classifiedTemplate: classifiedHint,
            classificationReasons: parsed.templateClassification?.method === 'score' ? parsed.templateClassification.reasons : undefined
          }
        );
        if (merged.mrz && (merged.mrz.allChecksOk || !parsed.mrz)) {
          merged.languageSet = languageSet;
          parsed = merged;
        }
      }
    } catch (err) {
      // A failed second pass must not fail the scan — the whole-page
      // result stands, flagged for review.
      parsed.warnings.push(`MRZ second pass failed: ${(err as Error).message}`);
    }
  }

  // Accurate mode: second whole-page pass at PSM 6 with the standard
  // language set; keep whichever pass filled more fields (MRZ fields
  // always come from the MRZ-crop pass when its checks pass).
  if (mode === 'accurate' && languageSet !== 'core-accurate') {
    try {
      const accSet = pickLanguageSet({ languageHint: opts.languageHint, mode: 'accurate' });
      const acc = await recognizeWithEngine(scanBuffer, { languageSet: accSet, psm: '6' }, 'main', engineChoice);
      const accParsed = parseArabicOrEnglishIdText(acc.text, acc.wordConfidences, acc.confidence, {
        side: opts.side,
        templateId: opts.templateId,
        classifiedTemplate: classifiedHint,
        classificationReasons: parsed.templateClassification?.method === 'score' ? parsed.templateClassification.reasons : undefined
      });
      const filled = (r: OcrExtractionResult) =>
        [r.fields.fullName, r.fields.idNumber, r.fields.nationality, r.fields.dateOfBirth, r.fields.expiryDate].filter(
          (f) => f.value
        ).length;
      // Never discard a verified MRZ (all checks passing) for an
      // unverified one, however confident the second pass looks.
      const parsedMrzOk = parsed.mrz?.allChecksOk === true;
      const accMrzOk = accParsed.mrz?.allChecksOk === true;
      if ((!parsedMrzOk || accMrzOk) && (filled(accParsed) > filled(parsed) || accParsed.overallConfidence > parsed.overallConfidence + 10)) {
        const keepMrz = parsed.mrz && parsed.mrz.allChecksOk ? parsed.mrz : accParsed.mrz;
        accParsed.mrz = keepMrz;
        accParsed.languageSet = accSet;
        parsed = accParsed;
        languageSet = accSet;
        mainEngineName = acc.engine;
      }
    } catch (err) {
      parsed.warnings.push(`Accurate-mode second pass failed: ${(err as Error).message}`);
    }
  }

  // Union merge (port track, 2026-12-04): the retry race tried several
  // whole-page variants — merge their LINES (fuzzy dedup, highest
  // confidence wins) and parse the union text. The union parse only
  // FILLS fields the winner left empty (never overwrites) on the same
  // template; every filled field is review-flagged. This recovers the
  // case no single variant read everything (name in one, number in
  // another) without ever discarding the winner's values.
  let unionFilledFields: string[] = [];
  let unionDiagnostics: { lines: number; dropped: number; variants: number } | null = null;
  if (passTexts.length > 1) {
    try {
      const union = unionMergeTexts(passTexts.map((t, i) => ({ text: t, confidence: passConfs[i] ?? 0 })));
      unionDiagnostics = { lines: union.lines.length, dropped: union.droppedDuplicates, variants: union.variantsUsed };
      if (union.text && union.text !== bestText) {
        const unionParsed = parseArabicOrEnglishIdText(union.text, bestWords, bestConf, {
          side: opts.side,
          templateId: opts.templateId,
          classifiedTemplate: classifiedHint,
          classificationReasons: parsed.templateClassification?.method === 'score' ? parsed.templateClassification.reasons : undefined
        });
        unionFilledFields = fillEmptyFieldsFromUnion(parsed, unionParsed);
        if (unionFilledFields.length > 0) {
          parsed.warnings.push(
            `Union of the tried preprocessing variants filled ${unionFilledFields.length} empty field(s) (${unionFilledFields.join(', ')}) — confirm in review.`
          );
        }
      }
    } catch (err) {
      console.log(`[ocr] union merge failed, kept the winner parse: ${(err as Error).message}`);
    }
  }

  // Dual-engine zone pass (focus track): front cards get the name
  // zone + the number strip through both engines (digit reader
  // primary for the number); backs get the marital-status +
  // husband-name zones. When the zone pass is disabled
  // (opts.dualEngineZones === false — the before/after measurement
  // and tests pinning the old behaviour), the legacy digit-reader
  // fallback runs instead: it only fills an empty ID number.
  if (parsed.template === 'EGY_ID_FRONT') {
    if (opts.dualEngineZones !== false) {
      // Crop-first mode: no unwarped/ladder strips and no lazy photo
      // — the digit reader reads the strip band of the cropped card
      // itself (collectFrontZoneData); the lazy path needs the wider
      // original photo, which does not exist here.
      const zoneData = await applyFrontZonePass(
        original,
        parsed,
        cropped ? null : unwarpedStripBuf,
        cropped ? null : ladderStripBuf,
        cropped ? null : ladderStrip1xBuf,
        cropped ? null : photoBeforeFlatten,
        cropped ? false : cardDetectInfo.multiCard
      );
      if (zoneData) {
        digitStrip = digitStripEvidence(zoneData);
        if (zoneData.engineFailures && zoneData.engineFailures.length > 0) {
          engineFailures = zoneData.engineFailures;
        }
      }
    } else if (!parsed.fields.idNumber.value) {
      digitStrip = await applyLegacyDigitReaderFallback(original, parsed, cropped ? null : unwarpedStripBuf);
    }
  } else if (parsed.template === 'EGY_ID_BACK' && opts.dualEngineZones !== false) {
    await applyBackZonePass(original, parsed);
  } else if (parsed.template === 'GENERIC' && !cropped && !parsed.fields.idNumber.value) {
    // Card-detection track (2026-12-05): GENERIC cards never get the
    // front zone pass, so the digit reader and the ladder never run
    // for them — the number strip path is dead (internet-8 baseline:
    // 2/3 HF cards GENERIC, digitStrip null). Run the lazy NID path
    // on the original photo as a last resort. Same gates as the
    // ladder: structure + DOB veto, always needsReview, never
    // auto-accepted. Passports and other templates are excluded: the
    // lazy path hunts an Egyptian national number, which must never
    // fill a passport document-number field.
    try {
      const lazy = await runLazyNidPath(photoBeforeFlatten);
      const lazyEvidence = lazyNidEvidence(lazy);
      digitStrip = {
        source: 'flattened',
        flat: { hasNumber: false, meanMse: 0, agree: 0, gateReason: 'no front zone pass (GENERIC)' },
        unwarped: null,
        ladder: digitLadderEvidence(null),
        lazy: lazyEvidence
      };
      if (lazy.number) {
        const dobRaw = parsed.fields.dateOfBirth.value;
        const dobPrefix = /^\d{4}-\d{2}-\d{2}$/.test(dobRaw) ? dobPrefixFromDob(dobRaw) : null;
        const parsedId = parseEgyptianNationalId(lazy.number);
        const vetoed = dobPrefix ? !dobPrefixMatches(dobPrefix, lazy.number) : false;
        if (parsedId && parsedId.structureOk && !vetoed) {
          parsed.egyptianId = parsedId;
          parsed.fields.idNumber = { value: lazy.number, confidence: dobPrefix ? 50 : 45, lowConfidence: true, verified: false, source: 'lazy-nid-strip' };
          parsed.warnings.push(
            `ID number read by the lazy NID strip path (${lazy.stripFound ?? 'unknown strip'}, longest digit run ${lazy.bestLen}) — UNVERIFIED, confirm before approval.`
          );
          parsed.requiresHumanReview = true;
          recomputeOverall(parsed);
        }
      }
    } catch (err) {
      console.log(`[ocr] lazy NID path failed on GENERIC card: ${(err as Error).message}`);
    }
  }

  // Pre-scan warnings (e.g. multi-card) are pushed LAST: the MRZ merge
  // and the accurate-mode pass can replace `parsed` with a fresh parse,
  // which would silently drop warnings pushed earlier.
  if (preScanWarnings.length) parsed.warnings.push(...preScanWarnings);

  // Sharpness hint (track 3): diagnostic only — never a failure, never
  // a block. The receptionist sees it in the modal's warnings and can
  // retake the photo when the fields came back thin.
  const sharpness = await sharpnessPromise;
  if (sharpness?.ok && sharpness.tooSoft) {
    parsed.warnings.push(
      `الصورة غير حادة (حدة Laplacian ${sharpness.laplacianVar}، الحد 25) — أعد التصوير بإضاءة أفضل وثبّت الهاتف إن أمكن؛ الحقول قد تكون ناقصة.`
    );
  }
  // Crop-first scope narrowing (2026-12-05): Egyptian ID scans return
  // name + number (front) / husband's name (back) only. Runs LAST,
  // after every pass filled its fields — the DOB cross-check and the
  // zone merges above already used the full fields.
  // Wrong-side guard (2026-12-20): front selected but back
  // photographed (or vice versa) — say so plainly instead of
  // returning the other side's empty fields without a hint.
  const sideWarning = sideMismatchWarning(opts.templateId, parsed.template);
  if (sideWarning) {
    parsed.warnings.push(sideWarning);
    parsed.requiresHumanReview = true;
  }
  narrowIdCardScope(parsed);
  parsed.processingMs = Date.now() - started;
  // The engine that produced the final text (the parse function itself
  // hardcodes the Tesseract name for direct unit-test calls).
  parsed.engine = mainEngineName;
  // Prepend (don't overwrite): the retry and digit-template markers
  // pushed onto parsed.preprocessingSteps earlier in this function
  // ('retry(raw-resize)', 'digit-template-pass') were silently wiped
  // by the plain assignment here — the steps list never showed them.
  // Found 2026-12-04 while verifying the quality-based retry.
  parsed.preprocessingSteps = [...cardSteps, ...preprocessed.stepsApplied, ...parsed.preprocessingSteps];
  parsed.lowResolutionSource = preprocessed.lowResolution;
  if (mrzSecondPassRan) parsed.preprocessingSteps.push('mrz-crop-pass');

  // Per-scan diagnostics: logged (one line, always) and returned with
  // the result so the failing machine can show exactly where a scan
  // broke — lang source + file sizes, the image the engine actually
  // saw (mean/stddev), and how much text each pass returned.
  const fieldsFilled = [
    parsed.fields.fullName,
    parsed.fields.fullNameAr,
    parsed.fields.idNumber,
    parsed.fields.nationality,
    parsed.fields.dateOfBirth,
    parsed.fields.issueDate,
    parsed.fields.expiryDate,
    parsed.fields.address
  ].filter((f) => f.value).length;
  parsed.diagnostics = {
    version: APP_VERSION,
    langPathSource: langDesc.source,
    langPath: langDesc.langPath,
    langFiles: langDesc.files,
    preprocessed: {
      width: preprocessed.width,
      height: preprocessed.height,
      mean: preprocessed.stats.mean,
      stddev: preprocessed.stats.stddev,
      angleCorrected: preprocessed.angleCorrected,
      steps: preprocessed.stepsApplied
    },
    firstPassChars: firstChars,
    retry,
    retryChars,
    retryVariants,
    retryWinner,
    cardDetect: cardDetectInfo,
    cropped,
    mrzBandMethod,
    sharpness: sharpness ?? undefined,
    digitStrip: digitStrip ?? undefined,
    union: unionDiagnostics ? { ...unionDiagnostics, filledFields: unionFilledFields } : undefined,
    engineFailures: engineFailures.length > 0 ? engineFailures : undefined,
    templateClassification: parsed.templateClassification,
    templateClassMs,
    preprocessedBlank: preprocessedLooksBlank(preprocessed.stats),
    rawTextLen: (parsed.rawText || '').length,
    fieldsFilled,
    overallConfidence: parsed.overallConfidence,
    processingMs: parsed.processingMs
  };
  console.log(
    `[ocr] scan done ${parsed.processingMs}ms version=${APP_VERSION} template=${parsed.template} ` +
      `class=${parsed.templateClassification?.method ?? 'n/a'}:${parsed.templateClassification?.template ?? parsed.template} ` +
      `lang=${langDesc.source}:${langDesc.langPath ?? 'cdn'}[${langDesc.files.map((f) => `${f.lang}=${f.size}${f.ok ? '' : '!BAD'}`).join(',')}] ` +
      `preproc=${preprocessed.width}x${preprocessed.height} mean=${preprocessed.stats.mean} stddev=${preprocessed.stats.stddev} ` +
      `card=${cropped ? 'cropped' : cardDetectInfo.applied ? `flattened(${cardDetectInfo.quads})` : 'none'} mrzBand=${mrzBandMethod ?? 'n/a'} sharp=${sharpness ? `${sharpness.laplacianVar}${sharpness.tooSoft ? '/soft' : ''}` : 'n/a'} ` +
      `digitStrip=${digitStrip ? `${digitStrip.source}(flat:${digitStrip.flat.hasNumber ? 'read' : digitStrip.flat.gateReason}${digitStrip.unwarped ? `,unwarped:${digitStrip.unwarped.hasNumber ? 'read' : digitStrip.unwarped.gateReason}` : ',unwarped:n/a'},ladder:${digitStrip.ladder.attempted ? (digitStrip.ladder.found ? 'read' : `best${digitStrip.ladder.bestLen}`) : 'n/a'},lazy:${digitStrip.lazy.attempted ? (digitStrip.lazy.found ? 'read' : `best${digitStrip.lazy.bestLen}`) : 'n/a'})` : 'n/a'} ` +
      `union=${unionDiagnostics ? `${unionDiagnostics.lines}lines/${unionDiagnostics.dropped}dup/${unionDiagnostics.variants}var filled:${unionFilledFields.length}` : 'n/a'} ` +
      `firstChars=${firstChars} retry=${retry}${retryChars === null ? '' : `(${retryChars})`} retryWinner=${retryWinner} rawTextLen=${(parsed.rawText || '').length} ` +
      `engines=${engineFailures.length > 0 ? `FAILED(${engineFailures.join(';')})` : 'ok'} ` +
      `fields=${fieldsFilled}/8 conf=${parsed.overallConfidence}`
  );
  return parsed;
}
