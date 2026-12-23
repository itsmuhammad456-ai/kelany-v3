import React, { useEffect, useRef, useState } from 'react';
import {
  X, ScanText, Upload, Camera, CheckCircle2, AlertTriangle, CircleDashed,
  ShieldAlert, RotateCcw, Loader2, Trash2, User, Users, Printer
} from 'lucide-react';
import type { Lang, UserSession } from '../types';
import { apiFetch, apiUrl, getStoredToken, ApiError } from '../lib/api';
import { egyptianIdError, groupNationalId, MARITAL_STATUS_OPTIONS, nameLooksShort, normalizeIdNumber, numberStripZone, parseGuestDate, translateOcrWarnings } from '../lib/ocrReview';
import { OcrCropper } from './OcrCropper';
import { OcrCameraCapture } from './OcrCameraCapture';
import { OcrZoneSelector, ZoneOverlayPreview } from './OcrZoneSelector';
import { OcrImageLightbox } from './OcrImageLightbox';
import type { UserZones } from '../lib/ocrUserZones';
import { StayDocumentsModal } from './StayDocumentsModal';
import type { WarpPoint } from '../lib/perspectiveWarp';
import { ImageUploadError, OCR_PROFILE, prepareImageForUpload } from '../lib/imageCompress';
import { IMAGE_UPLOAD_ERRORS } from '../lib/imageUploadPlan';
import { errMessage } from '../lib/errors';

/**
 * OcrScanModal — Track 4 (OCR) WP-6 + WP-7.
 *
 * Popup modal (never a side drawer). Flow:
 *   1. capture / upload + document-type picker (the template) + language hint
 *   2. client-side downscale (max ~2000px, JPEG ~0.85) then POST to
 *      /api/ocr/scan — the server picks the language set and runs Tesseract;
 *      this client NEVER loads Tesseract.
 *   3. REVIEW / CONFIRM (WP-7): every extracted field shows a state —
 *      verified (green), check (amber), missing (grey) — with per-field
 *      provenance (MRZ / visual zone / ID-number derivation / manual).
 *      Nothing is written to a guest record until the receptionist confirms
 *      or corrects EACH field and approves. full_name (Latin) and
 *      full_name_ar (Arabic) are separate fields, never the same string.
 *
 * Forward-compat: the server (WP-2/WP-3/WP-6) may return per-field
 * `source`, `checkDigitOk`, `repaired` and a top-level `repairs[]` list.
 * This modal honours them when present and derives states heuristically
 * when absent — it never assumes the server already validates MRZ/ID.
 *
 * Focus track (OCR priority: name + national number at 100%): every field
 * shows a confidence badge (90+ green / 70–89 amber / <70 red); the name
 * (Arabic + Latin) and the national number render large at the top of
 * review with their source (PaddleOCR primary, Tesseract cross-check)
 * and dual-engine agreement; while either still needs manual review
 * (server `needsReview`, engine disagreement, or confidence <70) the
 * approve button stays disabled until the receptionist edits the field
 * or confirms it explicitly. All new server signals are optional — an
 * old response without them renders exactly as before.
 */

export type OcrTemplateId = 'EGY_ID_FRONT' | 'EGY_ID_BACK' | 'PASSPORT' | 'MARRIAGE_CERT' | 'GENERIC_ID';

export interface OcrTemplate {
  id: OcrTemplateId;
  labelAr: string;
  labelEn: string;
  /** Value sent as `documentType` — the server's document enum. */
  documentType: 'NATIONAL_ID' | 'PASSPORT' | 'OTHER';
  side: 'front' | 'back' | 'single';
  /** Language hint sent to the server; the server picks the language set. */
  languageHint: string;
  noteAr?: string;
  noteEn?: string;
}

export const OCR_TEMPLATES: OcrTemplate[] = [
  {
    id: 'EGY_ID_FRONT', labelAr: 'بطاقة قومية — الوجه', labelEn: 'Egyptian ID — front',
    documentType: 'NATIONAL_ID', side: 'front', languageHint: 'ara+eng'
  },
  {
    id: 'EGY_ID_BACK', labelAr: 'بطاقة قومية — الظهر', labelEn: 'Egyptian ID — back',
    documentType: 'NATIONAL_ID', side: 'back', languageHint: 'ara+eng',
    noteAr: 'الباركود الخلفي (PDF417) لا يُقرأ في هذه النسخة — تُقرأ الحقول المطبوعة فقط.',
    noteEn: 'The back barcode (PDF417) is not read in this version — printed fields only.'
  },
  {
    id: 'PASSPORT', labelAr: 'جواز سفر', labelEn: 'Passport',
    documentType: 'PASSPORT', side: 'single', languageHint: 'eng+ara'
  },
  {
    id: 'MARRIAGE_CERT', labelAr: 'قسيمة زواج مصرية', labelEn: 'Egyptian marriage certificate',
    documentType: 'OTHER', side: 'single', languageHint: 'ara+eng',
    noteAr: 'مستند لشخصين (الزوج والزوجة) — النسخة المميكنة المطبوعة فقط، وليست الأصل المكتوب بخط اليد.',
    noteEn: 'Two-person document (husband + wife) — printed mechanical copy only, not the handwritten original.'
  },
  {
    id: 'GENERIC_ID', labelAr: 'مستند هوية آخر', labelEn: 'Other ID document',
    documentType: 'OTHER', side: 'single', languageHint: 'auto',
    noteAr: 'مستند غير معروف — كل الحقول تحتاج تحققاً يدوياً.',
    noteEn: 'Unknown document — every field needs manual verification.'
  }
];

export const LANGUAGE_HINTS: Array<{ id: string; labelAr: string; labelEn: string }> = [
  { id: 'auto', labelAr: 'تلقائي (حسب نوع المستند)', labelEn: 'Auto (by document type)' },
  { id: 'ara+eng', labelAr: 'عربي + إنجليزي', labelEn: 'Arabic + English' },
  { id: 'eng', labelAr: 'إنجليزي فقط', labelEn: 'English only' },
  { id: 'chi_sim+eng', labelAr: 'صيني مبسّط + إنجليزي', labelEn: 'Simplified Chinese + English' },
  { id: 'chi_tra+eng', labelAr: 'صيني تقليدي + إنجليزي', labelEn: 'Traditional Chinese + English' }
];

/** Confirmed values handed back to the caller after approval. */
export interface OcrConfirmedGuest {
  guestId?: number;
  /** Latin name — goes to guests.full_name. */
  fullName: string;
  /** Arabic name — goes to guests.full_name_ar. Never the same string as fullName. */
  fullNameAr: string;
  /** National ID number or passport number (see documentType). */
  idNumber: string;
  nationality: string;
  dateOfBirth: string;
  issueDate: string;
  expiryDate: string;
  gender: string;
  address: string;
  phone: string;
  documentType: string;
  documentId: number;
  /** Marriage certificate only: second person. */
  spouseFullName?: string;
  spouseIdNumber?: string;
  /** Marriage certificate only: wife guest created/linked on approval. */
  spouseGuestId?: number;
  spouseDateOfBirth?: string;
  spouseNationality?: string;
  marriageDate?: string;
  marriagePlace?: string;
  certificateNumber?: string;
  registrar?: string;
  /** ID-back only: factory number (kept on the document record). */
  factoryNumber?: string;
  /** Batch B: marital status (shown, NEVER required — «اظهر بس مش
   * مطلوبه») and the husband's name from the wife's card back. */
  maritalStatus?: string;
  husbandName?: string;
  /** Batch B front→back sequence: which person this approval belongs
   * to. 'wife' approvals must never replace the primary booking
   * guest in callers (the booking wizard ignores them). */
  sequenceRole?: 'primary' | 'wife';
}

export interface OcrExistingDoc {
  documentId: number;
  extraction: ScanResponse['extraction'];
  duplicateGuest?: ScanResponse['duplicateGuest'];
}

export interface OcrScanModalProps {
  open: boolean;
  lang: Lang;
  /** When omitted the modal resolves the session itself via /api/auth/me. */
  user?: UserSession;
  bookingId?: number | null;
  /** Link the scan to an existing guest (review links instead of creating). */
  guestId?: number | null;
  /** Re-open an already-scanned PENDING_REVIEW document for review. */
  existingDoc?: OcrExistingDoc | null;
  onClose: () => void;
  /** Fired only after the review is APPROVED — never with raw OCR output. */
  onLinked: (g: OcrConfirmedGuest) => void;
  /** Batch B sequence: «حجز جديد» after the back approval. When the
   * caller provides it, the done step offers starting a new booking
   * for the scanned guest; inside a booking already (wizard/drawer)
   * it is omitted and the button is hidden. */
  onNewBooking?: (g: OcrConfirmedGuest) => void;
}

export interface OcrField {
  value: string;
  confidence: number;
  lowConfidence: boolean;
  /** Server-side verification: MRZ check digits / ID structure passed.
   * Names are never server-verified (no check digit covers a name). */
  verified?: boolean;
  /** WP-2/WP-3 server provenance when available. Focus track adds the
   * engine sources: 'paddle' is the PRIMARY source for name + national
   * number (the user's old system used both engines and Paddle was best
   * on name/card), 'tesseract' is the cross-check, 'dual-agree' means
   * both engines produced the same value, 'digit-reader' is the
   * digit-strip reader, 'dictionary' is the Egyptian-name dictionary. */
  source?: 'mrz' | 'visual' | 'id-derivation' | 'manual' | 'tesseract' | 'paddle' | 'dual-agree' | 'digit-reader' | 'dictionary' | string;
  checkDigitOk?: boolean | null;
  repaired?: boolean;
  /** Focus track: the server flags the field as needing mandatory manual
   * review (low confidence / engine disagreement / dictionary miss).
   * While set on the name or the national number, approval is BLOCKED
   * until the receptionist edits the field or confirms it explicitly. */
  needsReview?: boolean;
  /** Focus track — dual-engine agreement (Paddle primary, Tesseract
   * cross-check). Absent on old responses: the modal renders as before. */
  engineAgreement?: 'agree' | 'disagree' | 'single';
}

export interface ScanResponse {
  documentId: number;
  status: string;
  requiresHumanReview: boolean;
  extraction: {
    documentType: string;
    /** Server template: EGY_ID_FRONT / EGY_ID_BACK / PASSPORT_MRZ / PASSPORT_VISUAL / GENERIC / MARRIAGE_CERT. */
    template?: string;
    rawText: string;
    overallConfidence: number;
    fields: Record<string, OcrField>;
    /** WP-2 repairs, when the server reports them. */
    repairs?: Array<{ field: string; position?: number; from?: string; to?: string; note?: string }>;
    /** Server warnings (marriage sanity checks, PDF417 note, …). */
    warnings?: string[];
    /** Marriage certificate blocks (husband/wife/marriage), when present. */
    marriage?: { warnings?: string[] };
    /** ID-back blocks (printed fields), when present. */
    idBack?: { warnings?: string[] };
    /** Manual zones (zones track): the boxes the receptionist drew for
     * this scan, in relative 0–1 coords — echoed by the server so the
     * review screen can draw them over the photo. */
    zones?: {
      name?: { x: number; y: number; width: number; height: number };
      number?: { x: number; y: number; width: number; height: number };
      husbandName?: { x: number; y: number; width: number; height: number };
    };
  };
  duplicateGuest: { id: number; guest_code: string; full_name_ar: string; full_name?: string; id_number: string } | null;
}

/** Focus-field re-read response (focus track, 2026-12-08): the server
 * returns ONLY the target field — the confirmed sibling is never
 * re-read and can never be overwritten. The value is always
 * needsReview (a proposal the user still confirms in the modal). */
export interface FocusFieldResponse {
  documentId: number;
  field: 'fullNameAr' | 'idNumber' | 'husbandName';
  value: string;
  confidence: number;
  lowConfidence: boolean;
  verified: false;
  source: string;
  needsReview: boolean;
  engineAgreement: 'agree' | 'disagree' | 'single';
  zoneSource: 'drawn' | 'template' | 'none';
  zoneUsed: { x: number; y: number; width: number; height: number } | null;
  variantsTried: string[];
  winnerVariant: string | null;
  warnings: string[];
  processingMs: number;
}

/* ------------------------------------------------------------------ */
/* Egyptian national ID — deterministic derivation from the 14 digits */
/* C YYMMDD GG SSSS X — century 2=19xx / 3=20xx, digits 8-9 governorate, */
/* digit 13 odd=male / even=female. No checksum is attempted: the      */
/* official algorithm is unpublished (see audit §3.4).                */
/* ------------------------------------------------------------------ */

const EGYPT_GOVERNORATES = new Set([
  '01', '02', '03', '04', '11', '12', '13', '14', '15', '16', '17', '18', '19',
  '21', '22', '23', '24', '25', '26', '27', '28', '29', '31', '32', '33', '34', '35', '88'
]);

export function deriveEgyptianId(idNumber: string): { dob: string; gender: 'male' | 'female'; governorate: string } | null {
  const d = (idNumber || '').trim();
  if (!/^[23]\d{13}$/.test(d)) return null;
  const century = d[0] === '2' ? 1900 : 2000;
  const yy = Number(d.slice(1, 3));
  const mm = Number(d.slice(3, 5));
  const dd = Number(d.slice(5, 7));
  const gov = d.slice(7, 9);
  if (!EGYPT_GOVERNORATES.has(gov)) return null;
  const date = new Date(century + yy, mm - 1, dd);
  if (date.getFullYear() !== century + yy || date.getMonth() !== mm - 1 || date.getDate() !== dd) return null;
  return {
    dob: `${century + yy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`,
    gender: Number(d[12]) % 2 === 1 ? 'male' : 'female',
    governorate: gov
  };
}

function hasArabic(s: string): boolean {
  return /[\u0600-\u06FF]/.test(s || '');
}

function isBareCountryCode(s: string): boolean {
  return /^[A-Z]{3}$/.test((s || '').trim());
}

/* ------------------------------------------------------------------ */
/* Client-side downscale before upload: max dimension ~2000px, JPEG    */
/* ~0.85 via canvas — keeps weak devices and slow networks usable,     */
/* and (Vercel batch 3) guarantees the upload stays under the 4.5 MB    */
/* platform body cap via the shared encoder's attempt ladder.          */
/* ------------------------------------------------------------------ */

export async function downscaleForOcr(file: Blob, maxSize = 2000): Promise<{ blob: Blob; width: number; height: number; downscaled: boolean }> {
  const { blob, width, height, downscaled } = await prepareImageForUpload(file, {
    maxEdge: maxSize,
    quality: OCR_PROFILE.quality
  });
  return { blob, width, height, downscaled };
}

type FieldState = 'verified' | 'check' | 'missing';

interface ReviewFieldDef {
  key: string;
  labelAr: string;
  labelEn: string;
  /** Required: approve is disabled while empty. */
  required?: boolean;
  /** Optional: may stay empty and still approve. */
  optional?: boolean;
  inputType?: string;
}

const REVIEW_FIELDS: ReviewFieldDef[] = [
  { key: 'fullNameAr', labelAr: 'الاسم الكامل (عربي)', labelEn: 'Full name (Arabic)' },
  { key: 'fullName', labelAr: 'الاسم الكامل (لاتيني)', labelEn: 'Full name (Latin)' },
  { key: 'idNumber', labelAr: 'رقم الهوية / الجواز', labelEn: 'ID / Passport number', required: true },
  { key: 'nationality', labelAr: 'الجنسية', labelEn: 'Nationality' },
  { key: 'dateOfBirth', labelAr: 'تاريخ الميلاد', labelEn: 'Date of birth', inputType: 'date' },
  { key: 'issueDate', labelAr: 'تاريخ الإصدار', labelEn: 'Issue date', inputType: 'date', optional: true },
  { key: 'expiryDate', labelAr: 'تاريخ الانتهاء', labelEn: 'Expiry date', inputType: 'date', optional: true },
  { key: 'gender', labelAr: 'النوع', labelEn: 'Gender', optional: true },
  { key: 'address', labelAr: 'العنوان', labelEn: 'Address', optional: true },
  { key: 'phone', labelAr: 'الهاتف', labelEn: 'Phone', optional: true }
];

const STATE_META: Record<FieldState, { labelAr: string; labelEn: string; badge: string; ring: string }> = {
  verified: {
    labelAr: 'مؤكد', labelEn: 'Verified',
    badge: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300',
    ring: 'border-emerald-400 bg-emerald-50/50 dark:bg-emerald-950/20'
  },
  check: {
    labelAr: 'راجِع', labelEn: 'Check',
    badge: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
    ring: 'border-amber-400 bg-amber-50/60 dark:bg-amber-950/30'
  },
  missing: {
    labelAr: 'ناقص', labelEn: 'Missing',
    badge: 'bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300',
    ring: 'border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-800/50'
  }
};

const SOURCE_LABEL: Record<string, { ar: string; en: string }> = {
  mrz: { ar: 'المصدر: شريط MRZ', en: 'Source: MRZ strip' },
  visual: { ar: 'المصدر: المنطقة المرئية', en: 'Source: visual zone' },
  'id-derivation': { ar: 'المصدر: مشتق من الرقم القومي', en: 'Source: derived from national ID' },
  manual: { ar: 'المصدر: إدخال يدوي', en: 'Source: manual entry' },
  server: { ar: 'المصدر: قراءة الخادم', en: 'Source: server OCR' },
  /* Focus track — Paddle is the PRIMARY source for name + number, Tesseract
   * is the cross-check (the user's old system: both engines, Paddle best). */
  paddle: { ar: 'المصدر: PaddleOCR (المصدر الأساسي)', en: 'Source: PaddleOCR (primary)' },
  tesseract: { ar: 'المصدر: Tesseract (تحقق متقاطع)', en: 'Source: Tesseract (cross-check)' },
  'dual-agree': { ar: 'المصدر: المحركان متفقان (PaddleOCR + Tesseract)', en: 'Source: both engines agree (PaddleOCR + Tesseract)' },
  'digit-reader': { ar: 'المصدر: قارئ الأرقام', en: 'Source: digit reader' },
  dictionary: { ar: 'المصدر: قاموس الأسماء', en: 'Source: name dictionary' }
};

/* ------------------------------------------------------------------ */
/* Focus track — per-field confidence bands, calibrated to the user's  */
/* old system (90% on name + card): 90+ high (green), 70–89 medium    */
/* (amber), <70 low (red → mandatory manual review for name/number).  */
/* Every helper below is defensive: when the server sends no          */
/* confidence / source / needsReview / engineAgreement (old response) */
/* the modal renders exactly as before — no badge, no block, no crash.*/
/* ------------------------------------------------------------------ */

export type ConfidenceLevel = 'high' | 'medium' | 'low';

export function confidenceLevel(conf: number | undefined | null): ConfidenceLevel | null {
  if (conf === undefined || conf === null || Number.isNaN(conf)) return null;
  const c = Math.max(0, Math.min(100, Math.round(conf)));
  if (c >= 90) return 'high';
  if (c >= 70) return 'medium';
  return 'low';
}

const CONFIDENCE_META: Record<ConfidenceLevel, { labelAr: string; labelEn: string; badge: string }> = {
  high: {
    labelAr: 'ثقة عالية', labelEn: 'High confidence',
    badge: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300'
  },
  medium: {
    labelAr: 'ثقة متوسطة', labelEn: 'Medium confidence',
    badge: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300'
  },
  low: {
    labelAr: 'ثقة منخفضة', labelEn: 'Low confidence',
    badge: 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300'
  }
};

/** Focus track — the two fields the user wants at 100%: name + national
 * ID. They render large at the top of review and gate approval. */
const PRIORITY_KEYS = ['fullNameAr', 'fullName', 'idNumber'];

/** Focus track — contract fields the server may send later (marital
 * status, husband's name from the wife's card back). Rendered in the
 * review grid ONLY when the extraction actually carries them. */
const EXTRA_REVIEW_FIELDS: Record<'maritalStatus' | 'husbandName', ReviewFieldDef> = {
  maritalStatus: { key: 'maritalStatus', labelAr: 'الحالة الاجتماعية', labelEn: 'Marital status' },
  husbandName: { key: 'husbandName', labelAr: 'اسم الزوج (من ظهر البطاقة)', labelEn: "Husband's name (from card back)" }
};

export const OcrScanModal: React.FC<OcrScanModalProps> = ({
  open, lang, user, bookingId, guestId, existingDoc, onClose, onLinked, onNewBooking
}) => {
  const ar = lang === 'ar';
  // Callers that already hold the session pass it; otherwise resolve it here
  // (precedent: AccountingPage / HousekeepingPage fetch /api/auth/me).
  const [meUser, setMeUser] = useState<UserSession | null>(null);
  useEffect(() => {
    if (!open || user) return;
    apiFetch<{ user: UserSession }>('/api/auth/me').then((d) => setMeUser(d.user)).catch(() => {});
  }, [open, user]);
  const effectiveUser = user || meUser;
  const canApprove = !!effectiveUser?.permissions.includes('ocr.approve');
  const canViewPii = !!effectiveUser?.permissions.includes('ocr.view_pii');
  const canScan = effectiveUser ? effectiveUser.permissions.includes('ocr.scan') : true; // server enforces; resolved by the time a scan runs

  const [step, setStep] = useState<'pick' | 'camera' | 'crop' | 'zones' | 'scanning' | 'review' | 'done'>('pick');
  const [templateId, setTemplateId] = useState<OcrTemplateId>('EGY_ID_FRONT');
  const [languageHint, setLanguageHint] = useState<string>('auto');
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState('');
  /** Enlarged preview of the card image (click the review/pick photo). */
  const [imageLightbox, setImageLightbox] = useState(false);
  const [scanStage, setScanStage] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const [scanResult, setScanResult] = useState<ScanResponse | null>(null);
  /** How this scan was read — 'full' (automatic, card detection on),
   * 'cropped' (free crop / perspective warp / already-cropped fast path)
   * or 'zones' (manual regions drawn by the receptionist). Shown as a
   * hint in review; for zones scans the drawn boxes are also drawn over
   * the photo. */
  const [scanMode, setScanMode] = useState<'full' | 'cropped' | 'zones'>('full');
  const [form, setForm] = useState<Record<string, string>>({});
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  /** Focus track — per-field explicit manual confirmation ("I checked it
   * against the card — the value is correct"). Set by the confirm button
   * on a field that needs mandatory review; cleared on every new scan. */
  const [confirmedFields, setConfirmedFields] = useState<Record<string, boolean>>({});
  /** Focus-field re-read (focus track, 2026-12-08): which field is
   * being re-read right now (null when idle), and the last focus
   * outcome message shown in review. */
  const [focusingField, setFocusingField] = useState<string | null>(null);
  const [focusMsg, setFocusMsg] = useState('');
  const [linkChoice, setLinkChoice] = useState<'link' | 'new'>('link');
  const [rejectReason, setRejectReason] = useState('');
  const [showReject, setShowReject] = useState(false);
  // ID-back only: the back has no name/ID, so approval needs a guest to
  // link to. When neither a duplicate match nor a guestId prop provides
  // one, the reviewer picks the guest by name / national ID.
  const [backLinkSearch, setBackLinkSearch] = useState('');
  const [backLinkResults, setBackLinkResults] = useState<Array<{ id: number; full_name: string; full_name_ar: string; id_number: string }>>([]);
  const [backLinkGuest, setBackLinkGuest] = useState<{ id: number; full_name: string; full_name_ar: string; id_number: string } | null>(null);
  const [backLinkBusy, setBackLinkBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [approvedGuestId, setApprovedGuestId] = useState<number | undefined>(undefined);
  const [approvedSpouseGuestId, setApprovedSpouseGuestId] = useState<number | undefined>(undefined);
  /** What approval ACTUALLY did (server-reported): created a new guest
   * file vs linked to the existing one — shown honestly on done. */
  const [approvedGuestAction, setApprovedGuestAction] = useState<'created' | 'linked' | null>(null);
  const [approvedSpouseAction, setApprovedSpouseAction] = useState<'created' | 'linked' | null>(null);
  const [approvedWasMarriage, setApprovedWasMarriage] = useState(false);
  /* Batch B — front→back sequence. After approving the FRONT the done
   * step offers «امسح الظهر الآن» for the SAME guest (sequenceGuestId
   * becomes the link target, overriding the guestId prop); after the
   * BACK it offers حجز جديد / مسح بطاقة الزوجة / انتهى. Every step is
   * skippable. sequenceRole marks the wife's own front→back run so
   * her approval never replaces the primary guest in callers. */
  const [sequenceGuestId, setSequenceGuestId] = useState<number | null>(null);
  /** True once a sequence scan starts: sequenceGuestId then OVERRIDES
   * the guestId prop even when null — the wife's front scan must
   * create/link HER file, never overwrite the primary guest the
   * modal was opened from. */
  const [sequenceActive, setSequenceActive] = useState(false);
  const [sequenceRole, setSequenceRole] = useState<'primary' | 'wife'>('primary');
  const [approvedTemplate, setApprovedTemplate] = useState<OcrTemplateId | null>(null);
  const [lastApprovedGuest, setLastApprovedGuest] = useState<OcrConfirmedGuest | null>(null);
  /** The primary guest of the sequence — «حجز جديد» books for HIM/HER,
   * even after the wife's card was scanned afterwards. */
  const [sequencePrimaryGuest, setSequencePrimaryGuest] = useState<OcrConfirmedGuest | null>(null);
  /** Natural aspect (w/h) of the preview photo — sizes the CSS-cropped
   * national-number strip exactly (Batch B digit verification). */
  const [previewAspect, setPreviewAspect] = useState(1.586);
  /** Approval error shown NEXT TO the approve button (the top banner
   * scrolls out of view — a failed approval must never look silent). */
  const [reviewError, setReviewError] = useState('');
  /** Pending draft created in THIS modal session — a re-scan/new photo
   * supersedes it server-side so duplicates don't pile up. */
  const sessionDraftRef = useRef<number | null>(null);
  // Stay documents print from the done step (single-guest reprint).
  const [docsGuestId, setDocsGuestId] = useState<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const elapsedTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const template = OCR_TEMPLATES.find((t) => t.id === templateId) || OCR_TEMPLATES[0];

  /* Reset on open; re-opening an existing pending document goes straight to review. */
  useEffect(() => {
    if (!open) return;
    setMsg('');
    setFocusMsg('');
    setFocusingField(null);
    setShowReject(false);
    setRejectReason('');
    setTouched({});
    setConfirmedFields({});
    setBackLinkSearch('');
    setBackLinkResults([]);
    setBackLinkGuest(null);
    setApprovedGuestId(undefined);
    setApprovedSpouseGuestId(undefined);
    setApprovedGuestAction(null);
    setApprovedSpouseAction(null);
    setApprovedWasMarriage(false);
    setSequenceGuestId(null);
    setSequenceActive(false);
    setSequenceRole('primary');
    setApprovedTemplate(null);
    setLastApprovedGuest(null);
    setSequencePrimaryGuest(null);
    setReviewError('');
    sessionDraftRef.current = null;
    setScanMode('full');
    if (existingDoc) {
      setScanResult({ documentId: existingDoc.documentId, status: 'PENDING_REVIEW', requiresHumanReview: true, extraction: existingDoc.extraction, duplicateGuest: existingDoc.duplicateGuest || null });
      setForm(buildFormFromExtraction(existingDoc.extraction));
      // Re-opening a stored document must show its own template's
      // sections (marriage / back), not the default front template.
      const storedTemplate = existingDoc.extraction.template as string | undefined;
      if (storedTemplate === 'EGY_ID_BACK' || storedTemplate === 'MARRIAGE_CERT' || storedTemplate === 'EGY_ID_FRONT') {
        setTemplateId(storedTemplate);
      } else if (storedTemplate === 'PASSPORT_MRZ' || storedTemplate === 'PASSPORT_VISUAL') {
        setTemplateId('PASSPORT');
      } else if (storedTemplate === 'GENERIC') {
        setTemplateId('GENERIC_ID');
      }
      setLinkChoice(existingDoc.duplicateGuest ? 'link' : 'new');
      setStep('review');
      // A re-opened zones document keeps its mode (and its drawn
      // regions, which the review step draws over the photo).
      setScanMode(existingDoc.extraction.zones ? 'zones' : 'full');
      // A re-opened document shows its stored photo too (when the
      // reviewer may view PII) — so the photo and the zones overlay
      // are visible on re-open, not only right after a fresh scan.
      // Without ocr.view_pii the preview stays empty, as before.
      setPreviewUrl('');
      if (canViewPii) {
        void (async () => {
          try {
            const token = getStoredToken();
            const imgRes = await fetch(apiUrl(`/api/ocr/image/${existingDoc.documentId}`), {
              headers: token ? { Authorization: `Bearer ${token}` } : {}
            });
            if (imgRes.ok) {
              const imgBlob = await imgRes.blob();
              setPreviewUrl((prev) => { if (prev) URL.revokeObjectURL(prev); return URL.createObjectURL(imgBlob); });
              // Keep the stored image as the working file too — preview
              // alone left «إعادة المسح» with a visible photo but every
              // scan button disabled (file === null), a silent dead end
              // Muhammad hit 2026-12-20.
              setFile(new File([imgBlob], 'stored-document.jpg', { type: imgBlob.type || 'image/jpeg' }));
            }
          } catch { /* keep the empty preview */ }
        })();
      }
      setFile(null);
    } else {
      // Audit fix: every fresh open starts on the card FRONT — a stale
      // «back» selection from the previous guest is a hazard.
      setTemplateId('EGY_ID_FRONT');
      setStep('pick');
      setScanResult(null);
      setForm({});
      setFile(null);
      setPreviewUrl('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  /* Revoke preview object URLs — the old page leaked them. */
  useEffect(() => {
    return () => { if (previewUrl) URL.revokeObjectURL(previewUrl); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (step === 'scanning') {
      const started = Date.now();
      elapsedTimer.current = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 500);
      return () => { if (elapsedTimer.current) clearInterval(elapsedTimer.current); };
    }
    return undefined;
  }, [step]);

  if (!open) return null;

  const setField = (key: string, value: string) => {
    // Eastern Arabic digits typed by reception become Western digits
    // immediately, spaces stripped — the counter and validation agree.
    const v = key === 'idNumber' || key === 'spouseIdNumber' ? normalizeIdNumber(value) : value;
    setForm((prev) => ({ ...prev, [key]: v }));
    setTouched((prev) => ({ ...prev, [key]: true }));
    // Focus track: editing a confirmed field un-locks it — a lock that
    // survives an edit would be dishonest. (The approval gate is
    // unchanged: the edit path still resolves the field.)
    setConfirmedFields((prev) => (prev[key] ? { ...prev, [key]: false } : prev));
  };

  function buildFormFromExtraction(extraction: ScanResponse['extraction']): Record<string, string> {
    const f = extraction.fields || {};
    const rawName = f.fullName?.value || '';
    // Arabic/Latin split: never put the same string in both fields.
    const nameAr = hasArabic(rawName) ? rawName : (f.fullNameAr?.value || '');
    const nameLat = hasArabic(rawName) ? (f.fullNameLat?.value || '') : rawName;
    const idNum = f.idNumber?.value || '';
    const derived = deriveEgyptianId(idNum);
    // Crop-first scope (2026-12-05): ID cards carry name + number
    // only (front) / husband's name (back) — never derive DOB or
    // gender from the number into the guest form for them.
    const isIdCardTemplate = extraction.template === 'EGY_ID_FRONT' || extraction.template === 'EGY_ID_BACK';
    return {
      fullNameAr: nameAr,
      fullName: nameLat,
      idNumber: idNum,
      nationality: f.nationality?.value || '',
      dateOfBirth: isIdCardTemplate ? (f.dateOfBirth?.value || '') : (f.dateOfBirth?.value || derived?.dob || ''),
      issueDate: f.issueDate?.value || '',
      expiryDate: f.expiryDate?.value || '',
      gender: isIdCardTemplate ? (f.gender?.value || '') : (f.gender?.value || derived?.gender || ''),
      address: f.address?.value || '',
      phone: f.phone?.value || '',
      factoryNumber: f.factoryNumber?.value || '',
      spouseFullName: f.spouseFullName?.value || '',
      spouseIdNumber: f.spouseIdNumber?.value || '',
      spouseDateOfBirth: f.spouseDateOfBirth?.value || '',
      spouseNationality: f.spouseNationality?.value || '',
      marriageDate: f.marriageDate?.value || '',
      marriagePlace: f.marriagePlace?.value || '',
      certificateNumber: f.certificateNumber?.value || '',
      registrar: f.registrar?.value || '',
      maritalStatus: f.maritalStatus?.value || '',
      husbandName: f.husbandName?.value || ''
    };
  }

  const onFileSelect = (f: File | null) => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setFile(f);
    setPreviewUrl(f ? URL.createObjectURL(f) : '');
    setMsg('');
    // A new image restarts the flow at the pick step (never mid-crop).
    setStep((s) => (s === 'crop' ? 'pick' : s));
  };

  /** Crop step → scan. `source` is the cropped blob, or the original file when the crop was skipped.
   * `perspective` is the 4 relative card corners — the server flattens the card before OCR.
   * `cropped` means the uploaded image IS the card already (rectangular crop, perspective warp,
   * or the "already cropped" fast path) — the server still runs card detection on it and
   * flattens when the card is a sub-region of the upload (2026-12-07 cropped-flatten track);
   * a tight pre-cropped card is left as-is (areaFrac gate, see croppedFlattenApplies).
   * `zones` is the manual-regions mode (zones track): the receptionist drew the name + number
   * boxes (front) or the husband-name box (back) — the server reads ONLY those regions. The
   * ORIGINAL photo is sent, never a crop: the zones are relative 0–1 on it. */
  const handleScan = async (source?: Blob, perspective?: WarpPoint[], cropped?: boolean, zones?: UserZones) => {
    const image = source || file;
    if (!image) {
      // Never a silent no-op: say why and return to the picker.
      setMsg(ar ? 'لا توجد صورة للمسح — اختر صورة أو صوّر البطاقة أولًا.' : 'No image to scan — choose or capture the card first.');
      setStep('pick');
      return;
    }
    setMsg('');
    setScanMode(zones ? 'zones' : cropped ? 'cropped' : 'full');
    setScanning(true);
    try {
      setScanStage(ar ? 'جارٍ تحضير الصورة (تصغير قبل الرفع)…' : 'Preparing image (downsizing before upload)…');
      const { blob } = await downscaleForOcr(image);
      const fd = new FormData();
      fd.append('image', blob, 'scan.jpg');
      fd.append('documentType', template.documentType);
      fd.append('templateId', template.id);
      fd.append('documentSide', template.side);
      fd.append('languageHint', languageHint === 'auto' ? template.languageHint : languageHint);
      if (perspective) fd.append('perspective', JSON.stringify(perspective));
      if (cropped) fd.append('cropped', 'true');
      if (zones) {
        fd.append('zones', JSON.stringify(zones));
        fd.append('cropped', 'true');
      }
      if (bookingId) fd.append('bookingId', String(bookingId));
      // Batch B sequence: the back scan links to the guest the front
      // scan just created/linked (sequenceGuestId wins over the prop).
      const scanGuestId = sequenceActive ? sequenceGuestId : guestId;
      if (scanGuestId) fd.append('guestId', String(scanGuestId));
      if (sessionDraftRef.current) fd.append('supersedesDocumentId', String(sessionDraftRef.current));
      setScanStage(ar ? 'جارٍ رفع الصورة…' : 'Uploading image…');
      await new Promise((r) => setTimeout(r, 150));
      setScanStage(ar ? 'جارٍ قراءة النص على الخادم…' : 'Reading text on the server…');
      const res = await apiFetch<ScanResponse>('/api/ocr/scan', { method: 'POST', body: fd });
      sessionDraftRef.current = res.documentId;
      setScanResult(res);
      setForm(buildFormFromExtraction(res.extraction));
      setConfirmedFields({});
      setLinkChoice(res.duplicateGuest ? 'link' : 'new');
      // Perspective mode: the stored image is the FLATTENED card, not the
      // tilted original — show it in review when the user may view PII.
      // (Without ocr.view_pii the local preview stays; the scan itself
      // already used the flattened image.)
      if (perspective && canViewPii) {
        try {
          const token = getStoredToken();
          const imgRes = await fetch(apiUrl(`/api/ocr/image/${res.documentId}`), {
            headers: token ? { Authorization: `Bearer ${token}` } : {}
          });
          if (imgRes.ok) {
            const imgBlob = await imgRes.blob();
            if (previewUrl) URL.revokeObjectURL(previewUrl);
            setPreviewUrl(URL.createObjectURL(imgBlob));
          }
        } catch { /* keep the local preview */ }
      }
      setStep('review');
    } catch (err) {
      // Client-side preparation failures (HEIC, oversize) carry a
      // typed code so both languages get a clear retake message
      // instead of a platform 413 surprise.
      if (err instanceof ImageUploadError) {
        setMsg(ar ? IMAGE_UPLOAD_ERRORS[err.code].ar : IMAGE_UPLOAD_ERRORS[err.code].en);
      } else {
        setMsg(errMessage(err) || (ar ? 'تعذّرت قراءة المستند — حاول مرة أخرى' : 'Could not read the document — try again'));
      }
    } finally {
      setScanning(false);
    }
  };

  /** «إعادة المسح»: re-run extraction on the SAME image immediately.
   * The old button only returned to the pick step; for a re-opened
   * stored document the photo was visible but file was null, so every
   * scan button stayed disabled and re-scan looked broken
   * (Muhammad, 2026-12-20). Fall back to fetching the preview blob;
   * if truly no image exists, say so in Arabic and open the picker. */
  const handleRescan = async () => {
    if (file) {
      void handleScan(file, undefined, scanMode !== 'full' ? true : undefined);
      return;
    }
    if (previewUrl) {
      try {
        const blob = await (await fetch(previewUrl)).blob();
        const f = new File([blob], 'stored-document.jpg', { type: blob.type || 'image/jpeg' });
        setFile(f);
        void handleScan(f, undefined, scanMode !== 'full' ? true : undefined);
        return;
      } catch { /* fall through to the message below */ }
    }
    setMsg(ar ? 'الصورة غير متاحة لإعادة المسح — صوّر البطاقة أو اختر صورتها من جديد.' : 'The image is unavailable for re-scan — capture or choose it again.');
    setStep('pick');
  };

  const setScanning = (v: boolean) => {
    if (v) { setStep('scanning'); setElapsed(0); }
  };

  /** The cropped blob is what gets scanned — so the review step shows
   * it, not the original wide shot. The server stores the uploaded
   * file as-is, so the stored image and this preview share the framing. */
  const handleCropApply = (cropped: Blob) => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewUrl(URL.createObjectURL(cropped));
    void handleScan(cropped, undefined, true);
  };

  /** Perspective mode: send the ORIGINAL file + corners; the server flattens it. */
  const handlePerspectiveApply = (corners: WarpPoint[]) => {
    void handleScan(undefined, corners, true);
  };

  /* ---- WP-7 field states ----
   * A field is 'verified' ONLY when the machine proved it (the server's
   * `verified` flag: MRZ check digits / Egyptian-ID structure passed),
   * when the value is deterministically derived from a validated ID
   * number, or when a human typed/corrected it. Confidence alone NEVER
   * verifies a field — the old `confidence >= 85` rule marked the
   * garbled MRZ name "AHMED MOHAMED????... TEST" as "مؤكد ✓" while the
   * server said verified:false. A '?' placeholder in the value is an
   * unread glyph: never verified, however confident the read looked. */
  const fieldState = (key: string): FieldState => {
    const value = (form[key] || '').trim();
    if (!value) return 'missing';
    const extractionField = scanResult?.extraction.fields?.[key]
      || (key === 'fullNameAr' ? scanResult?.extraction.fields?.fullName : undefined)
      || (key === 'fullName' ? scanResult?.extraction.fields?.fullName : undefined);
    if (value.includes('?')) return 'check';
    // Audit fix: a FLAGGED field (server needsReview / low confidence /
    // confidence <70) must NEVER show green «مؤكد» — not even when the
    // ID structure parses. Only a manual edit or an explicit manual
    // confirmation clears the flag.
    const flagged = extractionField && (
      extractionField.needsReview === true ||
      extractionField.lowConfidence === true ||
      (typeof extractionField.confidence === 'number' && extractionField.confidence < 70)
    );
    const manuallyResolved = confirmedFields[key] || (touched[key] && extractionField && extractionField.value !== value);
    if (flagged && !manuallyResolved) return 'check';
    // Server-verified: MRZ check digit passed / ID structure valid.
    if (extractionField?.verified === true) return 'verified';
    // Manual entry by the receptionist counts as confirmed by a human.
    if (touched[key] && !extractionField?.value) return 'verified';
    if (touched[key] && extractionField && extractionField.value !== value) return 'verified';
    if (key === 'idNumber') {
      const derived = deriveEgyptianId(value);
      if (derived) return 'verified';
      return 'check';
    }
    if (key === 'dateOfBirth') {
      const derived = deriveEgyptianId(form.idNumber || '');
      if (derived && derived.dob === value) return 'verified';
      if (derived && derived.dob !== value) return 'check';
      return 'check';
    }
    if (key === 'nationality' && isBareCountryCode(value)) return 'check';
    return 'check';
  };

  const fieldSource = (key: string): string => {
    const extractionField = scanResult?.extraction.fields?.[key]
      || (key === 'fullNameAr' || key === 'fullName' ? scanResult?.extraction.fields?.fullName : undefined);
    if (touched[key]) return 'manual';
    if (extractionField?.source) return extractionField.source;
    if (key === 'dateOfBirth' || key === 'gender') {
      const derived = deriveEgyptianId(form.idNumber || '');
      if (derived) return 'id-derivation';
    }
    if (key === 'fullName' && scanResult?.extraction.documentType === 'PASSPORT') return 'mrz';
    if (key === 'idNumber' && scanResult?.extraction.documentType === 'PASSPORT') return 'mrz';
    return 'visual';
  };

  const fieldNote = (key: string): string => {
    const state = fieldState(key);
    const extractionField = scanResult?.extraction.fields?.[key];
    if (extractionField?.repaired) return ar ? 'تم إصلاح حرف أثناء القراءة — يرجى التأكيد' : 'A character was repaired during reading — please confirm';
    if (key === 'dateOfBirth') {
      const derived = deriveEgyptianId(form.idNumber || '');
      if (derived && derived.dob !== (form.dateOfBirth || '').trim()) {
        return ar ? `التاريخ المشتق من الرقم القومي هو ${derived.dob} — يختلف عن المطبوع` : `Date derived from the national ID is ${derived.dob} — differs from the printed one`;
      }
    }
    if (key === 'nationality' && isBareCountryCode(form.nationality || '')) {
      return ar ? 'رمز دولة من MRZ — تأكد من الاسم الكامل للجنسية' : 'Country code from MRZ — confirm the full nationality name';
    }
    if (state === 'missing') return ar ? 'لم يُعثر عليه في المستند — اكتبه يدوياً' : 'Not found on the document — type it manually';
    if (state === 'check') return ar ? 'ثقة منخفضة أو يحتاج تأكيداً' : 'Low confidence or needs confirmation';
    return '';
  };

  /* ---- Focus track — per-field confidence + mandatory manual review ----
   * All defensive: every optional server signal (confidence / source /
   * needsReview / engineAgreement) may be absent on old responses. */
  /** Extraction record for a form key. fullNameAr/fullName share the
   * server's `fullName` field (plus fullNameAr/fullNameLat when sent). */
  const extractionFieldFor = (key: string): OcrField | undefined => {
    const f = scanResult?.extraction.fields || {};
    if (f[key]) return f[key];
    if (key === 'fullNameAr') return f.fullNameAr || f.fullName;
    // Latin name is optional and separate: never borrow the Arabic
    // name's extraction record (its flags would block the Latin field).
    if (key === 'fullName') return f.fullNameLat || (f.fullName && !hasArabic(f.fullName.value) ? f.fullName : undefined);
    return undefined;
  };
  /** Numeric confidence clamped to 0–100, or null when the server sent none. */
  const fieldConfidence = (key: string): number | null => {
    const c = extractionFieldFor(key)?.confidence;
    return typeof c === 'number' && !Number.isNaN(c) ? Math.max(0, Math.min(100, Math.round(c))) : null;
  };
  /** Visible confidence badge: "الثقة 92%" — green ≥90, amber 70–89,
   * red <70. Renders nothing when the server sent no confidence. */
  const confBadge = (key: string) => {
    const conf = fieldConfidence(key);
    if (conf === null) return null;
    const level = confidenceLevel(conf);
    if (!level) return null;
    const cm = CONFIDENCE_META[level];
    return (
      <span title={ar ? cm.labelAr : cm.labelEn} className={`px-1.5 py-0.5 rounded text-[10px] font-extrabold ${cm.badge}`}>
        {ar ? `الثقة ${conf}%` : `Conf. ${conf}%`}
      </span>
    );
  };
  /** Dual-engine agreement line (Paddle primary, Tesseract cross-check). */
  const agreementText = (key: string): { text: string; tone: 'agree' | 'disagree' | 'single' } | null => {
    const agreement = extractionFieldFor(key)?.engineAgreement;
    if (!agreement) return null;
    if (agreement === 'agree') {
      return { text: ar ? '✓ المحركان متفقان (Paddle أساسي + Tesseract تحقق)' : '✓ Engines agree (Paddle primary + Tesseract check)', tone: 'agree' };
    }
    if (agreement === 'disagree') {
      return { text: ar ? '⚠ المحركان مختلفان — يُراجع يدوياً' : '⚠ Engines disagree — review manually', tone: 'disagree' };
    }
    return { text: ar ? 'محرك واحد فقط' : 'Single engine only', tone: 'single' };
  };
  /** Provenance line under a field: source + engine agreement (+ the
   * review note for main-grid fields). `withBadge` prepends the
   * confidence badge — used where the field has no label-row badge. */
  const renderFieldMeta = (key: string, withNote: boolean, withBadge = false) => {
    const ef = extractionFieldFor(key);
    const src = SOURCE_LABEL[fieldSource(key)] || SOURCE_LABEL.server;
    const note = withNote ? fieldNote(key) : '';
    const agreement = agreementText(key);
    // No provenance at all and no note: render nothing (old responses
    // without per-field source stay exactly as they were).
    if (!ef?.source && !agreement && !note && fieldConfidence(key) === null) return null;
    return (
      <div className="text-[10px] text-slate-500 mt-0.5 font-semibold flex flex-wrap items-center gap-1">
        {withBadge && confBadge(key)}
        <span>
          {ar ? src.ar : src.en}
          {agreement && (
            <span className={agreement.tone === 'agree' ? ' text-emerald-700 dark:text-emerald-300' : agreement.tone === 'disagree' ? ' text-rose-700 dark:text-rose-300' : ''}>
              {' • '}{agreement.text}
            </span>
          )}
          {note ? ` • ${note}` : ''}
        </span>
      </div>
    );
  };
  /** Does this field need mandatory manual review? The server's explicit
   * flag wins; otherwise a machine-verified field (MRZ check digits / ID
   * structure) is trusted, while engine disagreement, the server's
   * low-confidence flag, or confidence <70 all require a human. */
  const fieldNeedsManualReview = (key: string): boolean => {
    const ef = extractionFieldFor(key);
    if (!ef) return false;
    if (ef.needsReview === true) return true;
    if (ef.verified === true) return false;
    if (ef.lowConfidence === true) return true;
    if (ef.engineAgreement === 'disagree') return true;
    const c = fieldConfidence(key);
    return c !== null && c < 70;
  };
  /** Resolved when the receptionist explicitly confirmed the field, or
   * edited it to a different value (an edit IS a manual review). */
  const fieldReviewResolved = (key: string): boolean => {
    if (confirmedFields[key]) return true;
    if (!touched[key]) return false;
    return (form[key] || '').trim() !== (extractionFieldFor(key)?.value || '').trim();
  };
  /** The gate: only non-empty priority fields can block (an empty name or
   * number is already owned by the missing-required rule). */
  const fieldBlocked = (key: string): boolean => {
    if (!(form[key] || '').trim()) return false;
    return fieldNeedsManualReview(key) && !fieldReviewResolved(key);
  };
  /** Focus-field re-read (focus track, 2026-12-08): after the user
   * confirms one priority field, re-extract ONLY the empty field with
   * the full effort ("ركّز على الفاضي"). The confirmed field is never
   * re-read and can never be overwritten: the server returns only the
   * target field, and this handler updates ONLY that field's form
   * value + extraction record. The returned value is always
   * needsReview — the user still confirms it with the existing confirm
   * button before approval; it is never marked confirmed here. */
  const handleFocusField = async (target: 'fullNameAr' | 'idNumber' | 'husbandName') => {
    if (!scanResult || focusingField) return;
    setFocusingField(target);
    setFocusMsg('');
    try {
      const res = await apiFetch<FocusFieldResponse>(`/api/ocr/documents/${scanResult.documentId}/focus-field`, {
        method: 'POST',
        body: JSON.stringify({ field: target })
      });
      if (res.value && res.value.trim()) {
        setForm((prev) => ({ ...prev, [target]: res.value }));
        setScanResult((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            extraction: {
              ...prev.extraction,
              fields: {
                ...prev.extraction.fields,
                [target]: {
                  value: res.value,
                  confidence: res.confidence,
                  lowConfidence: true,
                  verified: false,
                  source: res.source,
                  needsReview: true,
                  engineAgreement: res.engineAgreement
                }
              }
            }
          };
        });
        setFocusMsg(ar
          ? `🎯 إعادة القراءة المركزة وجدت قيمة${res.winnerVariant ? ` (${res.winnerVariant})` : ''} — راجعها يدوياً قبل الاعتماد.`
          : `🎯 Focused re-read found a value${res.winnerVariant ? ` (${res.winnerVariant})` : ''} — review it manually before approving.`);
      } else {
        setFocusMsg(ar ? '🎯 ما زال فارغًا بعد إعادة القراءة المركزة — اكتبه يدوياً.' : '🎯 Still empty after the focused re-read — type it manually.');
      }
    } catch (err) {
      setFocusMsg(errMessage(err) || (ar ? 'تعذّرت إعادة القراءة المركزة — حاول مرة أخرى' : 'Focused re-read failed — try again'));
    } finally {
      setFocusingField(null);
    }
  };
  /** Show the "ركّز على…" button for a target field when its sibling is
   * settled (non-empty + confirmed or edited) and the target is empty
   * or still needs review and is not already resolved. */
  const showFocusButton = (target: 'fullNameAr' | 'idNumber'): boolean => {
    // Audit fix: offer the focused re-read for ANY empty or flagged
    // field — the old sibling-settled condition hid it exactly when
    // both fields needed help.
    if (!(form[target] || '').trim()) return true;
    return fieldNeedsManualReview(target) && !fieldReviewResolved(target);
  };
  /** One review-grid field: state badge + confidence badge + editable
   * input + provenance line. Used for the main grid and for the
   * contract fields (maritalStatus / husbandName) when present. */
  const renderReviewField = (def: ReviewFieldDef) => {
    const state = fieldState(def.key);
    const meta = STATE_META[state];
    return (
      <div key={def.key} className={def.key === 'address' ? 'sm:col-span-2' : ''}>
        <div className="flex justify-between items-center mb-1 gap-2">
          <label className="font-bold">
            {ar ? def.labelAr : def.labelEn}
            {def.required && <span className="text-rose-600"> *</span>}
          </label>
          <span className="flex items-center gap-1">
            {confBadge(def.key)}
            <span className={`px-1.5 py-0.5 rounded text-[10px] font-extrabold ${meta.badge}`}>
              {state === 'verified' ? '✓ ' : state === 'check' ? '⚠ ' : '○ '}
              {ar ? meta.labelAr : meta.labelEn}
            </span>
          </span>
        </div>
        {def.key === 'gender' ? (
          <select
            value={form.gender || ''}
            onChange={(e) => setField('gender', e.target.value)}
            className={`w-full px-2.5 py-1.5 rounded-lg border text-xs ${meta.ring}`}
          >
            <option value="">{ar ? '— غير محدد —' : '— unspecified —'}</option>
            <option value="male">{ar ? 'ذكر' : 'Male'}</option>
            <option value="female">{ar ? 'أنثى' : 'Female'}</option>
          </select>
        ) : (
          <input
            type={def.inputType || 'text'}
            value={form[def.key] || ''}
            onChange={(e) => setField(def.key, e.target.value)}
            dir={def.key === 'fullNameAr' ? 'rtl' : undefined}
            placeholder={state === 'missing' ? (ar ? 'اكتب القيمة يدوياً…' : 'Type the value manually…') : ''}
            className={`w-full px-2.5 py-1.5 rounded-lg border text-xs ${meta.ring}`}
          />
        )}
        {renderFieldMeta(def.key, true)}
      </div>
    );
  };

  /* Batch B — marital status: SHOWN and editable, NEVER required
   * («اظهر بس مش مطلوبه»). A select of the canonical printed values;
   * a non-canonical extracted value stays selectable so nothing the
   * machine read is silently dropped. Empty = «غير مسجلة» and never
   * blocks approval. */
  const renderMaritalField = () => {
    const value = (form.maritalStatus || '').trim();
    const options = (MARITAL_STATUS_OPTIONS as readonly string[]).includes(value) || !value
      ? [...MARITAL_STATUS_OPTIONS]
      : [value, ...MARITAL_STATUS_OPTIONS];
    return (
      <div>
        <div className="flex justify-between items-center mb-1 gap-2">
          <label className="font-bold">{ar ? 'الحالة الاجتماعية' : 'Marital status'}</label>
          <span className="flex items-center gap-1">
            {confBadge('maritalStatus')}
            <span className="px-1.5 py-0.5 rounded text-[10px] font-extrabold bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400">
              {ar ? 'اختياري — لا يوقف الاعتماد' : 'Optional — never blocks approval'}
            </span>
          </span>
        </div>
        <select
          value={value}
          onChange={(e) => setField('maritalStatus', e.target.value)}
          className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-xs"
        >
          <option value="">{ar ? '— غير مسجلة —' : '— not recorded —'}</option>
          {options.map((o) => <option key={o} value={o}>{o}</option>)}
        </select>
        {renderFieldMeta('maritalStatus', false)}
        <div className="text-[10px] text-slate-500 mt-0.5 font-semibold">
          {ar
            ? 'تُقرأ من ظهر البطاقة وتُحفظ في ملف النزيل — اتركها فارغة إن لم تُقرأ، الاعتماد لا يتوقف عليها.'
            : 'Read from the card back and saved to the guest file — leave it empty if unread; approval never depends on it.'}
        </div>
      </div>
    );
  };

  /* Batch B — digit-by-digit verification: the number grouped 4-4-4-2
   * in large boxes + an enlarged CSS crop of the number strip from
   * the existing preview photo (no server round-trip, weak-device
   * safe). A flagged (unverified) number is rose and prominent. */
  const renderGroupedNumber = (value: string, flagged: boolean) => {
    const groups = groupNationalId(value);
    if (groups.length === 0) return null;
    return (
      <div dir="ltr" className="flex flex-wrap items-center gap-1.5 mt-1.5" aria-label={ar ? 'الرقم القومي مجمّعًا للمقارنة' : 'National ID grouped for comparison'}>
        {groups.map((g, i) => (
          <span
            key={i}
            className={`px-2 py-1 rounded-lg border-2 font-mono font-extrabold tracking-[0.2em] ${flagged
              ? 'border-rose-500 bg-rose-100 text-rose-900 dark:bg-rose-950/60 dark:text-rose-100 text-xl'
              : 'border-slate-300 bg-white text-slate-900 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100 text-lg'}`}
          >
            {g}
          </span>
        ))}
        <span className={`text-[11px] font-extrabold ${flagged ? 'text-rose-700 dark:text-rose-300' : 'text-slate-500'}`}>
          {flagged
            ? (ar ? '⚠ رقم غير مؤكد — قارنه رقمًا برقم مع الشريط المكبّر والبطاقة' : '⚠ Unverified number — compare digit by digit with the enlarged strip and the card')
            : (ar ? 'قارن المجموعات مع البطاقة' : 'Compare the groups with the card')}
        </span>
      </div>
    );
  };
  const renderNumberStrip = (flagged: boolean) => {
    const zone = numberStripZone(scanResult?.extraction.zones?.number, templateId);
    if (!previewUrl || !zone) return null;
    return (
      <div className="mt-1.5">
        <div className={`text-[11px] font-extrabold mb-1 ${flagged ? 'text-rose-700 dark:text-rose-300' : 'text-slate-500'}`}>
          {ar ? '🔍 شريط الرقم القومي مكبّرًا من الصورة — اضغط للتكبير الكامل:' : '🔍 Enlarged national-number strip from the photo — click for full size:'}
        </div>
        <div
          onClick={() => setImageLightbox(true)}
          title={ar ? 'اضغط للتكبير' : 'Click to enlarge'}
          className={`relative overflow-hidden rounded-lg border-2 cursor-pointer bg-slate-50 dark:bg-slate-800 ${flagged ? 'border-rose-500' : 'border-slate-300 dark:border-slate-600'}`}
          style={{ aspectRatio: `${(zone.width * previewAspect) / zone.height}` }}
        >
          <img
            src={previewUrl}
            alt={ar ? 'شريط الرقم القومي مكبّرًا' : 'Enlarged national number strip'}
            className="block max-w-none"
            style={{
              width: `${100 / zone.width}%`,
              transform: `translate(${-zone.x * 100}%, ${-zone.y * 100}%)`
            }}
          />
        </div>
      </div>
    );
  };

  const isIdBack = templateId === 'EGY_ID_BACK';
  /** Crop-first scope (2026-12-05): ID cards review name + number
   * (front) / husband's name (back) only — the rest of the fields are
   * not extracted anymore, so the review grid below is hidden for them. */
  const isIdCard = templateId === 'EGY_ID_FRONT' || templateId === 'EGY_ID_BACK';
  // Back link target: duplicate match, guestId prop, or the guest the
  // reviewer picked with the back-link search box.
  const backLinkTarget = scanResult?.duplicateGuest?.id || (sequenceActive ? sequenceGuestId : guestId) || backLinkGuest?.id || null;
  const searchBackLink = async () => {
    const q = backLinkSearch.trim();
    if (!q) return;
    setBackLinkBusy(true);
    try {
      const d = await apiFetch<{ guests: Array<{ id: number; full_name: string; full_name_ar: string; id_number: string }> }>(
        `/api/guests?q=${encodeURIComponent(q)}`
      );
      setBackLinkResults(d.guests || []);
    } catch {
      setBackLinkResults([]);
    } finally {
      setBackLinkBusy(false);
    }
  };
  const nameMissing = !(form.fullName || '').trim() && !(form.fullNameAr || '').trim();
  const idMissing = !(form.idNumber || '').trim();
  const missingRequired: string[] = [];
  if (isIdBack) {
    // A back scan has no name or ID number — it supplements an existing
    // guest. Audit fix: approval does NOT require a husband name (a
    // man's card has none); it is required only when the marital
    // status indicates a married woman. Address/expiry still record.
    const marital = (form.maritalStatus || '').trim();
    const marriedFemale = /متزوجة/.test(marital) || (/married/i.test(marital) && /female|أنثى|انثى/i.test(form.gender || ''));
    if (marriedFemale && !(form.husbandName || '').trim()) {
      missingRequired.push(ar ? 'اسم الزوج (الحالة: متزوجة)' : "Husband's name (marital status: married)");
    }
    if (!backLinkTarget) {
      missingRequired.push(ar ? 'ربط بملف نزيل موجود (ابحث بالاسم أو الرقم القومي)' : 'Link to an existing guest (search by name or national ID)');
    }
  } else {
    // Muhammad: Arabic name is the required primary; the Latin name
    // is fully optional and never blocks approval.
    if (nameMissing) missingRequired.push(ar ? 'الاسم العربي' : 'Arabic name');
    if (idMissing) missingRequired.push(ar ? 'رقم الهوية / الجواز' : 'ID / Passport number');
    // Audit fix: Egyptian national ID must be exactly 14 digits.
    const isEgyptianId = templateId === 'EGY_ID_FRONT' || templateId === 'MARRIAGE_CERT' || template.documentType === 'NATIONAL_ID';
    if (!idMissing && isEgyptianId) {
      const idErr = egyptianIdError(form.idNumber || '');
      if (idErr) missingRequired.push(idErr);
    }
    if (templateId === 'MARRIAGE_CERT') {
      // The wife is the point of the template — her name + ID are
      // required so the server can create/link her guest record.
      if (!(form.spouseFullName || '').trim()) missingRequired.push(ar ? 'اسم الزوجة' : 'Wife full name');
      if (!(form.spouseIdNumber || '').trim()) missingRequired.push(ar ? 'الرقم القومي للزوجة' : 'Wife national ID');
      else {
        const wifeErr = egyptianIdError(form.spouseIdNumber || '');
        if (wifeErr) missingRequired.push(ar ? `الرقم القومي للزوجة: ${wifeErr}` : wifeErr);
      }
    }
  }
  // Date fields: empty is fine (issue/expiry are on the card back),
  // but a non-empty impossible/unreadable date blocks with the field
  // named — the same rule the server enforces (parseGuestDate).
  for (const [key, labelAr] of [
    ['dateOfBirth', 'تاريخ الميلاد'],
    ['issueDate', 'تاريخ إصدار البطاقة'],
    ['expiryDate', 'تاريخ انتهاء البطاقة'],
    ['spouseDateOfBirth', 'تاريخ ميلاد الزوجة'],
  ] as const) {
    const parsed = parseGuestDate(form[key] || '', labelAr);
    if (!parsed.ok) missingRequired.push(parsed.message);
  }
  /* Focus track — mandatory manual-review gate: approval is BLOCKED
   * while the name or the national number still needs review and the
   * receptionist has neither edited it nor confirmed it explicitly. */
  const blockedPriority = PRIORITY_KEYS.filter((k) => k !== 'fullName' && fieldBlocked(k));
  const blockedPriorityLabels = blockedPriority.map((k) => {
    const def = REVIEW_FIELDS.find((d) => d.key === k);
    return def ? (ar ? def.labelAr : def.labelEn) : k;
  });
  const canSubmitReview = missingRequired.length === 0 && blockedPriority.length === 0;

  const handleReview = async (decision: 'APPROVE' | 'REJECT') => {
    if (!scanResult) return;
    // Focus track: never approve while a priority field still needs
    // mandatory manual review (the button is disabled too — this is the
    // second lock, so no path approves an unreviewed name/number).
    if (decision === 'APPROVE' && !canSubmitReview) return;
    setMsg('');
    setReviewError('');
    setBusy(true);
    try {
      const correctedFields = {
        fullName: (form.fullName || '').trim(),
        fullNameAr: (form.fullNameAr || '').trim(),
        idNumber: normalizeIdNumber(form.idNumber || ''),
        nationality: (form.nationality || '').trim(),
        dateOfBirth: (form.dateOfBirth || '').trim(),
        issueDate: (form.issueDate || '').trim(),
        expiryDate: (form.expiryDate || '').trim(),
        gender: (form.gender || '').trim(),
        address: (form.address || '').trim(),
        phone: (form.phone || '').trim(),
        documentType: scanResult.extraction.fields?.documentType?.value || template.documentType,
        template: scanResult.extraction.template || templateId,
        factoryNumber: (form.factoryNumber || '').trim(),
        spouseFullName: (form.spouseFullName || '').trim(),
        spouseIdNumber: normalizeIdNumber(form.spouseIdNumber || ''),
        spouseDateOfBirth: (form.spouseDateOfBirth || '').trim(),
        spouseNationality: (form.spouseNationality || '').trim(),
        marriageDate: (form.marriageDate || '').trim(),
        marriagePlace: (form.marriagePlace || '').trim(),
        certificateNumber: (form.certificateNumber || '').trim(),
        registrar: (form.registrar || '').trim(),
        maritalStatus: (form.maritalStatus || '').trim(),
        husbandName: (form.husbandName || '').trim()
      };
      const res = await apiFetch<{ status: string; guestId?: number; spouseGuestId?: number; guestAction?: 'created' | 'linked'; spouseGuestAction?: 'created' | 'linked' }>(
        `/api/ocr/documents/${scanResult.documentId}/review`,
        {
          method: 'POST',
          body: JSON.stringify({
            decision,
            correctedFields,
            // A scan opened from a guest file links to THAT guest;
            // otherwise the duplicate-match choice decides. The
            // server still links by national ID / phone when no
            // explicit target is sent, and reports what it did.
            linkGuestId: decision === 'APPROVE'
              ? ((sequenceActive ? sequenceGuestId : guestId) || (linkChoice === 'link' || isIdBack
                  ? (scanResult.duplicateGuest?.id || backLinkGuest?.id || null)
                  : null))
              : null,
            bookingId: bookingId || null,
            notes: decision === 'REJECT' ? (rejectReason || 'Rejected by reviewer') : ''
          })
        }
      );
      sessionDraftRef.current = null;
      if (decision === 'REJECT') {
        // A rejected sequence scan must not re-show the previous
        // approval's success/choices as if this scan succeeded.
        setApprovedGuestId(undefined);
        setApprovedTemplate(null);
        setStep('done');
        return;
      }
      const linked: OcrConfirmedGuest = {
        guestId: res.guestId,
        fullName: correctedFields.fullName,
        fullNameAr: correctedFields.fullNameAr,
        idNumber: correctedFields.idNumber,
        nationality: correctedFields.nationality,
        dateOfBirth: correctedFields.dateOfBirth,
        issueDate: correctedFields.issueDate,
        expiryDate: correctedFields.expiryDate,
        gender: correctedFields.gender,
        address: correctedFields.address,
        phone: correctedFields.phone,
        documentType: correctedFields.documentType,
        documentId: scanResult.documentId,
        spouseFullName: correctedFields.spouseFullName || undefined,
        spouseIdNumber: correctedFields.spouseIdNumber || undefined,
        spouseGuestId: res.spouseGuestId,
        spouseDateOfBirth: correctedFields.spouseDateOfBirth || undefined,
        spouseNationality: correctedFields.spouseNationality || undefined,
        marriageDate: correctedFields.marriageDate || undefined,
        marriagePlace: correctedFields.marriagePlace || undefined,
        certificateNumber: correctedFields.certificateNumber || undefined,
        registrar: correctedFields.registrar || undefined,
        factoryNumber: correctedFields.factoryNumber || undefined,
        maritalStatus: correctedFields.maritalStatus || undefined,
        husbandName: correctedFields.husbandName || undefined,
        sequenceRole
      };
      setApprovedTemplate(templateId);
      setLastApprovedGuest(linked);
      if (sequenceRole === 'primary') setSequencePrimaryGuest(linked);
      setApprovedGuestId(res.guestId);
      setApprovedSpouseGuestId(res.spouseGuestId);
      setApprovedGuestAction(res.guestAction || (res.guestId ? 'linked' : null));
      setApprovedSpouseAction(res.spouseGuestAction || null);
      setApprovedWasMarriage(isMarriage);
      setStep('done');
      onLinked(linked);
    } catch (err) {
      // Arabic, next to the button — never a silent failure and never
      // raw English technical text in front of reception.
      const code = err instanceof ApiError ? err.code : '';
      const serverMsg = (err as Error).message || '';
      // The server's diagnostic code (e.g. a Postgres SQLSTATE) rides
      // in the error body — show it next to the button so the exact
      // failure can be reported, instead of a generic message alone.
      const diagCode = err instanceof ApiError
        ? String((err.data as { code?: string } | undefined)?.code || '')
        : '';
      const arabic = /[\u0600-\u06FF]/.test(serverMsg)
        ? serverMsg
        : code === 'ALREADY_REVIEWED'
          ? 'هذا المستند تمت مراجعته بالفعل — أغلق النافذة وحدّث القائمة.'
          : code === 'NOT_FOUND'
            ? 'المستند أو ملف النزيل غير موجود — أغلق النافذة وحاول من جديد.'
            : code === 'FORBIDDEN'
              ? 'حسابك لا يملك صلاحية اعتماد المستندات — اطلب من المدير الاعتماد أو منحك الصلاحية.'
              : decision === 'APPROVE'
              ? 'تعذّر اعتماد المستند — لم يتم الحفظ. راجع البيانات وحاول مرة أخرى، وإن تكرر الخطأ أبلغ المشرف.'
              : 'تعذّر رفض المستند — حاول مرة أخرى.';
      const withCode = diagCode && !arabic.includes(diagCode)
        ? `${arabic} (كود الخطأ: ${diagCode})`
        : arabic;
      setReviewError(ar ? withCode : serverMsg || withCode);
      setMsg(ar ? withCode : serverMsg || withCode);
    } finally {
      setBusy(false);
    }
  };

  /* Batch B — front→back sequence transitions. Each next scan starts
   * clean (new photo, empty form) with its template preselected and,
   * for the back, the same guest as the link target. Skipping the
   * back/wife scan lands on the next-step choices — never a dead end. */
  const startSequenceScan = (nextTemplate: OcrTemplateId, role: 'primary' | 'wife', linkGuestId: number | null) => {
    setSequenceRole(role);
    setSequenceGuestId(linkGuestId);
    setSequenceActive(true);
    setTemplateId(nextTemplate);
    setScanResult(null);
    setForm({});
    setTouched({});
    setConfirmedFields({});
    setFile(null);
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewUrl('');
    setMsg('');
    setFocusMsg('');
    setReviewError('');
    setShowReject(false);
    setBackLinkSearch('');
    setBackLinkResults([]);
    setBackLinkGuest(null);
    setScanMode('full');
    sessionDraftRef.current = null;
    setStep('pick');
  };
  /** In a sequence pick step (back/wife), «تخطي» returns to the
   * next-step choices instead of forcing the scan. */
  const inSequencePick = step === 'pick' && lastApprovedGuest !== null;
  const skipSequenceScan = () => {
    // Pretend the back step finished so the done step shows the
    // حجز جديد / مسح بطاقة الزوجة / انتهى choices.
    setApprovedTemplate('EGY_ID_BACK');
    setApprovedGuestId(lastApprovedGuest?.guestId);
    setStep('done');
  };

  const repairs = scanResult?.extraction.repairs || [];
  const overall = scanResult?.extraction.overallConfidence ?? 0;
  const isMarriage = templateId === 'MARRIAGE_CERT';

  return (
    <div className="fixed inset-0 bg-black/55 backdrop-blur-xs z-[70] flex items-center justify-center p-4">
      <div className={`bg-white dark:bg-slate-900 w-full ${step === 'review' ? 'max-w-4xl' : 'max-w-2xl'} max-h-[92dvh] flex flex-col shadow-2xl rounded-2xl border border-slate-200 dark:border-slate-700`}>
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <ScanText className="w-5 h-5 text-amber-500 shrink-0" />
            <div className="min-w-0">
              <h3 className="font-extrabold text-base truncate">
                {step === 'review'
                  ? (ar ? 'مراجعة بيانات المستند وتأكيدها' : 'Review & confirm document data')
                  : step === 'crop'
                    ? (ar ? 'قصّ صورة البطاقة قبل المسح' : 'Crop the card photo before scanning')
                    : (ar ? 'مسح بطاقة / جواز سفر (OCR)' : 'Scan ID / Passport (OCR)')}
              </h3>
              <div className="text-[11px] text-slate-500">
                {step === 'review'
                  ? (ar ? 'لا تُعتمد أي بيانات تلقائياً — راجع كل حقل قبل الحفظ' : 'Nothing is saved automatically — review every field before saving')
                  : template.labelAr}
              </div>
            </div>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer shrink-0" aria-label={ar ? 'إغلاق' : 'Close'}>
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 space-y-4 text-xs overflow-y-auto">
          {msg && <div className="p-3 rounded-xl bg-amber-50 text-amber-900 border border-amber-200 font-semibold">{msg}</div>}

          {/* ============ STEP 1: pick document + capture ============ */}
          {step === 'pick' && (
            <>
              {/* Batch B sequence: this pick step is the back (or the
                  wife's front) continuing the same guest — say so, and
                  let reception skip it without losing the approval. */}
              {inSequencePick && (
                <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 text-emerald-900 dark:text-emerald-200 flex flex-wrap items-center justify-between gap-2 font-semibold">
                  <span>
                    {templateId === 'EGY_ID_BACK'
                      ? (ar
                          ? `✓ تم اعتماد الوجه — الآن امسح ظهر بطاقة ${lastApprovedGuest?.fullNameAr || lastApprovedGuest?.fullName || ''} (نفس النزيل، سيُربط بملفه تلقائيًا).`
                          : `✓ Front approved — now scan the BACK of ${lastApprovedGuest?.fullNameAr || lastApprovedGuest?.fullName || ''}'s card (same guest, linked automatically).`)
                      : (ar
                          ? 'مسح بطاقة الزوجة — سيُنشأ ملفها أو يُربط بملفها الموجود.'
                          : "Scanning the wife's card — her file will be created or linked.")}
                  </span>
                  <button
                    type="button"
                    onClick={skipSequenceScan}
                    className="px-3 py-1.5 rounded-lg border border-emerald-400 bg-white dark:bg-slate-800 font-extrabold cursor-pointer"
                  >
                    {ar ? 'تخطي هذه الخطوة' : 'Skip this step'}
                  </button>
                </div>
              )}
              {!canScan && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 font-semibold">
                  {ar ? 'لا تملك صلاحية مسح المستندات (ocr.scan).' : 'You do not have permission to scan documents (ocr.scan).'}
                </div>
              )}
              <div>
                <label className="font-bold block mb-1.5">{ar ? 'نوع المستند' : 'Document type'}</label>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {OCR_TEMPLATES.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setTemplateId(t.id)}
                      className={`p-2.5 rounded-xl border text-start cursor-pointer ${templateId === t.id ? 'border-amber-500 bg-amber-50 dark:bg-amber-950/40 ring-1 ring-amber-500/40' : 'border-slate-200 dark:border-slate-700 hover:border-amber-300'}`}
                    >
                      <div className="font-bold">{ar ? t.labelAr : t.labelEn}</div>
                      <div className="text-[10px] text-slate-500 mt-0.5">{t.documentType}{t.side !== 'single' ? ` • ${t.side === 'front' ? (ar ? 'وجه' : 'front') : (ar ? 'ظهر' : 'back')}` : ''}</div>
                    </button>
                  ))}
                </div>
                {template.noteAr && (
                  <div className="mt-2 p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300 font-semibold">
                    {ar ? template.noteAr : template.noteEn}
                  </div>
                )}
              </div>

              <div>
                <label className="font-bold block mb-1.5">{ar ? 'لغة القراءة (تلميح للخادم)' : 'Reading language (hint to the server)'}</label>
                <select value={languageHint} onChange={(e) => setLanguageHint(e.target.value)} className="w-full px-2.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800">
                  {LANGUAGE_HINTS.map((h) => (
                    <option key={h.id} value={h.id}>{ar ? h.labelAr : h.labelEn}</option>
                  ))}
                </select>
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="px-3 py-2 rounded-lg border border-dashed border-slate-400 flex items-center gap-2 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer font-bold"
                >
                  <Upload className="w-4 h-4 text-amber-500" />
                  {file ? file.name : (ar ? 'اختر صورة المستند' : 'Choose document image')}
                </button>
                <button
                  type="button"
                  onClick={() => cameraInputRef.current?.click()}
                  className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 flex items-center gap-2 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer font-bold"
                >
                  <Camera className="w-4 h-4 text-blue-500" />
                  {ar ? 'التقاط بالكاميرا (موبايل)' : 'Mobile camera'}
                </button>
                {/* Auto-capture track (2026-12-07): in-site camera with a
                    live guide frame + auto-capture when the card is
                    steady — the photo comes out right the first time.
                    Upload / file-camera stay available as fallbacks. */}
                <button
                  type="button"
                  onClick={() => setStep('camera')}
                  disabled={!canScan}
                  data-testid="camera-open"
                  className="px-3 py-2 rounded-lg border border-emerald-500 bg-emerald-50 dark:bg-emerald-950/40 flex items-center gap-2 hover:bg-emerald-100 dark:hover:bg-emerald-900/40 cursor-pointer font-bold disabled:opacity-50"
                >
                  <Camera className="w-4 h-4 text-emerald-600" />
                  {ar ? '📷 تصوير بالكاميرا داخل الموقع' : '📷 In-site camera capture'}
                </button>
                <input ref={fileInputRef} type="file" accept="image/*" className="hidden" onChange={(e) => onFileSelect(e.target.files?.[0] || null)} />
                <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => onFileSelect(e.target.files?.[0] || null)} />
              </div>

              {previewUrl && (
                <div>
                  <img src={previewUrl} alt="Document preview" title={ar ? 'اضغط للتكبير' : 'Click to enlarge'} onClick={() => setImageLightbox(true)} className="w-full max-h-64 object-contain rounded-lg border bg-slate-50 dark:bg-slate-800 cursor-pointer" />
                  <div className="text-[11px] text-slate-500 mt-1 font-semibold">
                    {ar ? 'قبل المسح ستظهر أداة قصّ — حدّد إطار البطاقة إن كانت صغيرة وسط خلفية كبيرة، أو تخطَّ القصّ. سيتم تصغير الصورة إلى حد أقصى 2000 بكسل (JPEG ‏0.85) قبل الرفع لتسريع القراءة.' : 'Before scanning, a crop tool appears — frame the card if it is small inside a big background, or skip the crop. The image is downsized to max 2000px (JPEG 0.85) before upload for faster reading.'}
                  </div>
                </div>
              )}

              <div className="flex gap-2 pt-1">
                <button
                  onClick={() => setStep('crop')}
                  disabled={!file || !canScan}
                  className="px-4 py-2 rounded-lg bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold disabled:opacity-50 cursor-pointer"
                >
                  {ar ? 'التالي: قصّ ثم استخراج البيانات' : 'Next: crop, then extract'}
                </button>
                {/* Crop-first fast path: the image is already a cropped
                    card (kept pre-cropped / scanner) — scan it directly,
                    skipping the crop step. */}
                <button
                  onClick={() => void handleScan(file || undefined, undefined, true)}
                  disabled={!file || !canScan}
                  className="px-4 py-2 rounded-lg bg-amber-500 text-slate-950 font-bold disabled:opacity-50 cursor-pointer"
                >
                  {ar ? 'مقصوصة جاهزة ✓ — مسح مباشر' : 'Already cropped ✓ — scan directly'}
                </button>
                {/* Zones track (2026-12-06, the user's idea): when the
                    automatic read and the crop both fail, draw the name +
                    number boxes yourself and read only those regions.
                    Front + back of the Egyptian ID only. */}
                {(templateId === 'EGY_ID_FRONT' || templateId === 'EGY_ID_BACK') && (
                  <button
                    onClick={() => setStep('zones')}
                    disabled={!file || !canScan}
                    data-testid="zones-open"
                    className="px-4 py-2 rounded-lg bg-violet-600 text-white font-bold disabled:opacity-50 cursor-pointer"
                  >
                    {ar ? '🎯 حدّد المناطق بنفسك' : '🎯 Mark the regions yourself'}
                  </button>
                )}
                <button onClick={onClose} className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 font-bold cursor-pointer">
                  {ar ? 'إلغاء' : 'Cancel'}
                </button>
              </div>
            </>
          )}

          {/* ============ STEP 1b: crop the card before scanning ============ */}
          {step === 'crop' && file && previewUrl && (
            <OcrCropper
              file={file}
              imageUrl={previewUrl}
              lang={lang}
              onApply={handleCropApply}
              onApplyPerspective={handlePerspectiveApply}
              onSkip={() => void handleScan()}
              onBack={() => setStep('pick')}
            />
          )}

          {/* ============ STEP 1c: mark the regions yourself (zones track) ============ */}
          {step === 'zones' && file && previewUrl && (
            <OcrZoneSelector
              imageUrl={previewUrl}
              lang={lang}
              side={template.side === 'back' ? 'back' : 'front'}
              onApply={(zones) => void handleScan(undefined, undefined, true, zones)}
              onBack={() => setStep('pick')}
            />
          )}

          {/* ============ STEP 1d: live camera capture (auto-capture track) ============ */}
          {step === 'camera' && (
            <OcrCameraCapture
              lang={lang}
              templateId={templateId}
              onAccept={(blob) => {
                const f = new File([blob], 'camera-capture.jpg', { type: 'image/jpeg' });
                onFileSelect(f);
                // The camera blob IS the guide-box crop — tell the
                // server it is already cropped (crop-first path),
                // like the manual cropper does.
                void handleScan(blob, undefined, true);
              }}
              onBack={() => setStep('pick')}
            />
          )}

          {/* ============ STEP 2: scanning progress ============ */}
          {step === 'scanning' && (
            <div className="py-8 flex flex-col items-center gap-3 text-center">
              <Loader2 className="w-8 h-8 text-amber-500 animate-spin" />
              <div className="font-bold text-sm">{scanStage}</div>
              <div className="w-full max-w-sm h-2 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
                <div className="h-full bg-amber-500 rounded-full animate-pulse" style={{ width: '70%' }} />
              </div>
              <div className="text-slate-500 font-semibold">
                {ar ? `مرّ ${elapsed} ثانية — تتم القراءة على الخادم، لا تغلق النافذة` : `${elapsed}s elapsed — reading runs on the server, keep this window open`}
              </div>
              <div className="text-[11px] text-slate-400">
                {ar ? 'نوع المستند: ' : 'Document type: '}{ar ? template.labelAr : template.labelEn}
              </div>
            </div>
          )}

          {/* ============ STEP 3: WP-7 review / confirm ============ */}
          {step === 'review' && scanResult && (
            /* Batch B: the card image stays FIXED beside the fields
               (sticky column on wide screens, sticky strip on mobile)
               so digit-by-digit comparison never scrolls it away. */
            <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-start">
              <div className="sticky top-0 z-10 bg-white dark:bg-slate-900 pb-1 lg:pb-0">
                {previewUrl ? (
                  <div onClick={() => setImageLightbox(true)} title={ar ? 'اضغط للتكبير' : 'Click to enlarge'} className="cursor-pointer">
                    {scanMode === 'zones' && scanResult?.extraction.zones ? (
                      <ZoneOverlayPreview imageUrl={previewUrl} zones={scanResult.extraction.zones} lang={lang} />
                    ) : (
                      <img
                        src={previewUrl}
                        alt="Document preview"
                        onLoad={(e) => {
                          const img = e.currentTarget;
                          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                            setPreviewAspect(img.naturalWidth / img.naturalHeight);
                          }
                        }}
                        className="w-full max-h-44 lg:max-h-[72dvh] object-contain rounded-lg border bg-slate-50 dark:bg-slate-800"
                      />
                    )}
                    <div className="text-[10px] text-slate-500 font-semibold mt-1 text-center">
                      {ar ? 'صورة البطاقة ثابتة بجانب الحقول — اضغط للتكبير' : 'Card image fixed beside the fields — click to enlarge'}
                    </div>
                  </div>
                ) : (
                  <div className="p-3 rounded-lg border border-dashed border-slate-300 dark:border-slate-600 text-slate-500 font-semibold text-center">
                    {ar ? 'لا توجد صورة معروضة — قارن البيانات بالبطاقة نفسها.' : 'No image shown — compare against the card itself.'}
                  </div>
                )}
              </div>
              <div className="space-y-4 min-w-0">
              <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 text-amber-900 dark:text-amber-300 flex items-center gap-2 font-semibold">
                <ShieldAlert className="w-4 h-4 shrink-0" />
                <span>
                  {ar
                    ? 'سياسة الأمان: بيانات OCR لا تُعتمد تلقائياً. راجع كل حقل — الأخضر مؤكد، الكهرماني يحتاج تأكيداً، الرمادي ناقص ويجب كتابته. الاسم والرقم القومي لا يُعتمدان عند انخفاض الثقة أو اختلاف المحركين إلا بعد مراجعة يدوية.'
                    : 'Security policy: OCR data is never auto-approved. Review every field — green is verified, amber needs checking, grey is missing and must be typed. Name & national ID cannot be approved on low confidence or engine disagreement until manually reviewed.'}
                </span>
              </div>

              {(() => {
                const bannerWarnings = translateOcrWarnings([
                  ...(scanResult.extraction.warnings || []),
                  ...(scanResult.extraction.marriage?.warnings || []),
                  ...(scanResult.extraction.idBack?.warnings || [])
                ]);
                return bannerWarnings.length > 0 ? (
                  <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 text-amber-900 dark:text-amber-200 space-y-1 font-semibold">
                    <div className="font-extrabold flex items-center gap-1.5">
                      <AlertTriangle className="w-4 h-4" />
                      {ar ? 'تنبيهات القراءة — راجعها قبل الاعتماد:' : 'Reading warnings — check before approving:'}
                    </div>
                    {bannerWarnings.map((w, i) => <div key={i}>⚠ {w}</div>)}
                  </div>
                ) : null;
              })()}

              <div className="flex flex-wrap items-center gap-2">
                <span className="px-2 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 font-bold">
                  {ar ? 'متوسط الثقة: ' : 'Confidence: '}{overall}%
                </span>
                <span className="px-2 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 font-bold">
                  {ar ? 'المستند #' : 'Document #'}{scanResult.documentId}
                </span>
                <span className="px-2 py-1 rounded-lg bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300 font-bold">
                  {ar ? 'بانتظار المراجعة' : 'Pending review'}
                </span>
                {scanMode === 'cropped' && (
                  <span className="px-2 py-1 rounded-lg bg-emerald-100 dark:bg-emerald-900/40 text-emerald-800 dark:text-emerald-300 font-bold">
                    {ar ? '✂ بطاقة مقصوصة — تم تخطي كشف البطاقة' : '✂ Cropped card — card detection skipped'}
                  </span>
                )}
                {scanMode === 'zones' && (
                  <span className="px-2 py-1 rounded-lg bg-violet-100 dark:bg-violet-900/40 text-violet-800 dark:text-violet-300 font-bold">
                    {ar ? '🎯 مناطق محددة يدويًا — قراءة من المنطقتين فقط' : '🎯 Hand-marked regions — read from those regions only'}
                  </span>
                )}
              </div>

              {/* Focus track — priority fields first, large: name + national ID.
                  PaddleOCR is the primary source, Tesseract the cross-check.
                  Crop-first scope: a back scan has no name/number — the
                  priority block is hidden for it (husband's name only). */}
              {!isIdBack && (
              <div className="rounded-xl border-2 border-amber-400 dark:border-amber-600 bg-amber-50/60 dark:bg-amber-950/20 p-3 space-y-3">
                <div className="font-extrabold flex items-center gap-1.5 text-sm">
                  <User className="w-4 h-4 text-amber-500" />
                  {ar ? 'البيانات الأساسية — الاسم والرقم القومي (أعلى أولوية)' : 'Key data — full name & national ID (top priority)'}
                </div>
                <div className="text-[11px] text-slate-600 dark:text-slate-300 font-semibold">
                  {ar
                    ? 'المصدر الأساسي للاسم والرقم هو PaddleOCR، وTesseract تحقق متقاطع — عند اختلاف المحركين أو انخفاض الثقة تُراجع القيمة يدوياً قبل الاعتماد.'
                    : 'PaddleOCR is the primary source for name & number, Tesseract is the cross-check — when the engines disagree or confidence is low, the value must be reviewed manually before approval.'}
                </div>
                {PRIORITY_KEYS.filter((key) => {
                  // Muhammad: Latin name fully optional — shown only
                  // when the document carries it (passport) or it was
                  // already filled; never a required-looking empty box
                  // on an Egyptian ID.
                  if (key !== 'fullName') return true;
                  return Boolean((form.fullName || '').trim()) || templateId === 'PASSPORT' || Boolean(extractionFieldFor('fullName')?.value);
                }).map((key) => {
                  const def = REVIEW_FIELDS.find((d) => d.key === key)!;
                  const state = fieldState(key);
                  const meta = STATE_META[state];
                  const needs = fieldNeedsManualReview(key);
                  const resolved = fieldReviewResolved(key);
                  const blocked = key !== 'fullName' && fieldBlocked(key);
                  const flaggedNumber = key === 'idNumber' && state === 'check' && needs && !resolved;
                  return (
                    <div key={key}>
                      <div className="flex flex-wrap justify-between items-center mb-1 gap-2">
                        <label className="font-extrabold text-sm">
                          {key === 'fullName'
                            ? (ar ? 'الاسم اللاتيني (اختياري — إن وُجد على المستند)' : 'Latin name (optional — only if on the document)')
                            : (ar ? def.labelAr : def.labelEn)}
                          {key !== 'fullName' && <span className="text-rose-600"> *</span>}
                          {key === 'idNumber' && (
                            <span dir="ltr" className={`ms-2 text-[11px] font-extrabold ${normalizeIdNumber(form.idNumber || '').length === 14 ? 'text-emerald-600' : 'text-rose-600'}`}>
                              {normalizeIdNumber(form.idNumber || '').length}/14
                            </span>
                          )}
                        </label>
                        <span className="flex items-center gap-1">
                          {confBadge(key)}
                          {key === 'fullName' && state === 'missing' ? (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-extrabold bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400">
                              {ar ? 'اختياري' : 'Optional'}
                            </span>
                          ) : (
                            <span className={`px-1.5 py-0.5 rounded text-[10px] font-extrabold ${flaggedNumber ? 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300' : meta.badge}`}>
                              {state === 'verified' ? '✓ ' : state === 'check' ? '⚠ ' : '○ '}
                              {flaggedNumber ? (ar ? 'راجِع الرقم' : 'Check the number') : (ar ? meta.labelAr : meta.labelEn)}
                            </span>
                          )}
                        </span>
                      </div>
                      <input
                        type="text"
                        value={form[key] || ''}
                        onChange={(e) => setField(key, e.target.value)}
                        dir={key === 'fullNameAr' ? 'rtl' : 'ltr'}
                        inputMode={key === 'idNumber' ? 'numeric' : undefined}
                        placeholder={state === 'missing' && key !== 'fullName' ? (ar ? 'اكتب القيمة يدوياً…' : 'Type the value manually…') : ''}
                        className={`w-full px-3 py-2 rounded-lg border text-sm font-bold ${blocked ? 'border-rose-400 bg-rose-50/60 dark:bg-rose-950/20' : meta.ring}`}
                      />
                      {/* Batch B: digit-by-digit verification — grouped
                          number + enlarged strip crop under the field. */}
                      {key === 'idNumber' && renderGroupedNumber(form.idNumber || '', flaggedNumber)}
                      {key === 'idNumber' && renderNumberStrip(flaggedNumber)}
                      {renderFieldMeta(key, true)}
                      {needs && !resolved && (
                        <div className="mt-1.5 p-2 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-300 text-rose-800 dark:text-rose-200 flex flex-wrap items-center justify-between gap-2">
                          <span className="font-bold">
                            {ar ? '⚠ مراجعة يدوية إلزامية — قارن القيمة بالبطاقة نفسها قبل الاعتماد.' : '⚠ Mandatory manual review — compare the value against the card itself before approving.'}
                          </span>
                          <button
                            type="button"
                            onClick={() => setConfirmedFields((prev) => ({ ...prev, [key]: true }))}
                            className="px-2.5 py-1 rounded-lg bg-rose-600 text-white text-[11px] font-extrabold cursor-pointer"
                          >
                            {ar ? '✓ راجعتها يدوياً — القيمة صحيحة' : '✓ I checked it manually — value is correct'}
                          </button>
                        </div>
                      )}
                      {needs && resolved && (
                        <div className="mt-1 text-[11px] font-extrabold text-emerald-700 dark:text-emerald-300">
                          ✓ {ar ? 'تمت المراجعة اليدوية' : 'Manually reviewed'}
                          {confirmedFields[key] && (ar ? ' — 🔒 مقفل، لن تُعاد قراءته' : ' — 🔒 locked, will not be re-read')}
                        </div>
                      )}
                      {(key === 'fullNameAr' || key === 'idNumber') && showFocusButton(key) && (
                        <button
                          type="button"
                          disabled={focusingField !== null}
                          onClick={() => handleFocusField(key)}
                          className="mt-1.5 px-3 py-1.5 rounded-lg bg-amber-600 text-white text-xs font-extrabold cursor-pointer disabled:opacity-50"
                        >
                          {focusingField === key
                            ? (ar ? '🎯 جارٍ التركيز على الحقل…' : '🎯 Focusing on the field…')
                            : key === 'idNumber'
                              ? (ar ? '🎯 ركّز على الرقم' : '🎯 Focus on the number')
                              : (ar ? '🎯 ركّز على الاسم' : '🎯 Focus on the name')}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
              )}

              {!isIdBack && nameLooksShort(form.fullNameAr || form.fullName || '') && (
                <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 text-amber-900 dark:text-amber-200 font-bold">
                  ⚠ {ar ? 'الاسم يبدو ناقصًا (أقل من 3 كلمات) — تأكد من الاسم الكامل على البطاقة. يمكنك الاعتماد رغم ذلك إن كان الاسم هكذا فعلًا.' : 'The name looks incomplete (fewer than 3 words) — check the full name on the card. You may still approve if that is really the name.'}
                </div>
              )}

              {focusMsg && (
                <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 text-amber-900 dark:text-amber-200 text-xs font-bold">
                  {focusMsg}
                </div>
              )}

              {repairs.length > 0 && (
                <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 text-amber-900 dark:text-amber-200 space-y-1">
                  <div className="font-extrabold flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4" />
                    {ar ? 'تم إصلاح أحرف أثناء القراءة — راجعها قبل الاعتماد:' : 'Characters were repaired during reading — check them before approving:'}
                  </div>
                  {repairs.map((r, i) => (
                    <div key={i} className="font-mono text-[11px]">
                      {r.field}: {ar ? 'من' : 'from'} “{r.from}” {ar ? 'إلى' : 'to'} “{r.to}”{r.note ? ` — ${r.note}` : ''}
                    </div>
                  ))}
                </div>
              )}

              {scanResult.duplicateGuest && (
                <div className="p-3 rounded-xl bg-blue-50 dark:bg-blue-950/40 border border-blue-200 text-blue-900 dark:text-blue-200 space-y-2">
                  <div className="font-bold flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4" />
                    {ar
                      ? `يوجد ملف نزيل مطابق برقم الهوية (${scanResult.duplicateGuest.guest_code} — ${scanResult.duplicateGuest.full_name_ar || scanResult.duplicateGuest.full_name})`
                      : `A matching guest profile exists (${scanResult.duplicateGuest.guest_code} — ${scanResult.duplicateGuest.full_name_ar || scanResult.duplicateGuest.full_name})`}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <label className="flex items-center gap-1.5 cursor-pointer font-semibold">
                      <input type="radio" checked={linkChoice === 'link'} onChange={() => setLinkChoice('link')} />
                      {ar ? 'ربط البيانات بهذا الملف (منع التكرار)' : 'Link to this profile (avoid duplication)'}
                    </label>
                    <label className="flex items-center gap-1.5 cursor-pointer font-semibold">
                      <input type="radio" checked={linkChoice === 'new'} onChange={() => setLinkChoice('new')} />
                      {ar ? 'إنشاء ملف نزيل جديد' : 'Create a new guest profile'}
                    </label>
                  </div>
                </div>
              )}

              {/* Crop-first scope: ID cards show the priority block
                  (front) / husband's name (back) only — the rest of
                  the fields are not extracted anymore. The grid below
                  renders only when it has something to show. */}
              {/* Batch B: marital status is ALWAYS shown for an Egyptian
                  ID (front + back), editable and optional — «اظهر بس مش
                  مطلوبه». The husband's name always shows on the back
                  (required only when married — enforced above), and on
                  the front when extracted or the status is متزوجة.
                  Other documents keep the old rule: shown only when the
                  extraction carries them. */}
              {(() => {
                const showMarital = isIdCard || Boolean(scanResult?.extraction.fields?.maritalStatus);
                const showHusband = isIdBack
                  || Boolean(scanResult?.extraction.fields?.husbandName)
                  || /متزوجة/.test(form.maritalStatus || '');
                if (isIdCard && !showMarital && !showHusband) return null;
                return (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {!isIdCard && REVIEW_FIELDS.filter((d) => !PRIORITY_KEYS.includes(d.key)).map((def) => renderReviewField(def))}
                {showMarital && renderMaritalField()}
                {showHusband && (
                    <div>
                      {renderReviewField(EXTRA_REVIEW_FIELDS.husbandName)}
                      {(!(form.husbandName || '').trim() || (fieldNeedsManualReview('husbandName') && !fieldReviewResolved('husbandName'))) && (
                        <button
                          type="button"
                          disabled={focusingField !== null}
                          onClick={() => handleFocusField('husbandName')}
                          className="mt-1.5 px-3 py-1.5 rounded-lg bg-amber-600 text-white text-xs font-extrabold cursor-pointer disabled:opacity-50"
                        >
                          {focusingField === 'husbandName'
                            ? (ar ? '🎯 جارٍ التركيز على الحقل…' : '🎯 Focusing on the field…')
                            : (ar ? '🎯 ركّز على اسم الزوج' : '🎯 Focus on the husband name')}
                        </button>
                      )}
                    </div>
                  )}
              </div>
                );
              })()}

              {isMarriage && (
                <div className="rounded-xl border border-slate-200 dark:border-slate-700 p-3 space-y-3">
                  <div className="font-extrabold flex items-center gap-1.5">
                    <Users className="w-4 h-4 text-amber-500" />
                    {ar ? 'الشخص الثاني — الزوجة (قسيمة الزواج مستند لشخصين)' : 'Second person — wife (a marriage certificate covers two people)'}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="font-bold block mb-1">{ar ? 'اسم الزوجة' : 'Wife full name'} <span className="text-rose-600">*</span></label>
                      <input
                        type="text"
                        value={form.spouseFullName || ''}
                        onChange={(e) => setField('spouseFullName', e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs"
                      />
                      {extractionFieldFor('spouseFullName') && renderFieldMeta('spouseFullName', false, true)}
                    </div>
                    <div>
                      <label className="font-bold block mb-1">{ar ? 'الرقم القومي للزوجة' : 'Wife national ID'} <span className="text-rose-600">*</span>
                        <span dir="ltr" className={`ms-2 text-[11px] font-extrabold ${normalizeIdNumber(form.spouseIdNumber || '').length === 14 ? 'text-emerald-600' : 'text-rose-600'}`}>{normalizeIdNumber(form.spouseIdNumber || '').length}/14</span>
                      </label>
                      <input
                        type="text"
                        dir="ltr"
                        inputMode="numeric"
                        value={form.spouseIdNumber || ''}
                        onChange={(e) => setField('spouseIdNumber', e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs"
                      />
                      {renderGroupedNumber(form.spouseIdNumber || '', false)}
                      {extractionFieldFor('spouseIdNumber') && renderFieldMeta('spouseIdNumber', false, true)}
                    </div>
                    <div>
                      <label className="font-bold block mb-1">{ar ? 'تاريخ ميلاد الزوجة' : 'Wife date of birth'}</label>
                      <input
                        type="date"
                        value={form.spouseDateOfBirth || ''}
                        onChange={(e) => setField('spouseDateOfBirth', e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs"
                      />
                      {extractionFieldFor('spouseDateOfBirth') && renderFieldMeta('spouseDateOfBirth', false, true)}
                    </div>
                    <div>
                      <label className="font-bold block mb-1">{ar ? 'جنسية الزوجة' : 'Wife nationality'}</label>
                      <input
                        type="text"
                        value={form.spouseNationality || ''}
                        onChange={(e) => setField('spouseNationality', e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs"
                      />
                      {extractionFieldFor('spouseNationality') && renderFieldMeta('spouseNationality', false, true)}
                    </div>
                    <div>
                      <label className="font-bold block mb-1">{ar ? 'تاريخ الزواج' : 'Marriage date'}</label>
                      <input
                        type="date"
                        value={form.marriageDate || ''}
                        onChange={(e) => setField('marriageDate', e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs"
                      />
                      {extractionFieldFor('marriageDate') && renderFieldMeta('marriageDate', false, true)}
                    </div>
                    <div>
                      <label className="font-bold block mb-1">{ar ? 'مكان الزواج' : 'Marriage place'}</label>
                      <input
                        type="text"
                        value={form.marriagePlace || ''}
                        onChange={(e) => setField('marriagePlace', e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs"
                      />
                      {extractionFieldFor('marriagePlace') && renderFieldMeta('marriagePlace', false, true)}
                    </div>
                    <div>
                      <label className="font-bold block mb-1">{ar ? 'رقم القسيمة' : 'Certificate number'}</label>
                      <input
                        type="text"
                        value={form.certificateNumber || ''}
                        onChange={(e) => setField('certificateNumber', e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs"
                      />
                      {extractionFieldFor('certificateNumber') && renderFieldMeta('certificateNumber', false, true)}
                    </div>
                    <div>
                      <label className="font-bold block mb-1">{ar ? 'المأذون' : 'Registrar / Ma’zoun'}</label>
                      <input
                        type="text"
                        value={form.registrar || ''}
                        onChange={(e) => setField('registrar', e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs"
                      />
                      {extractionFieldFor('registrar') && renderFieldMeta('registrar', false, true)}
                    </div>
                  </div>
                  <div className="text-[11px] text-slate-500 font-semibold">
                    {ar
                      ? 'عند الاعتماد يُنشأ ملف نزيل ثانٍ للزوجة (أو يُربط بملفها إن وجد) وتُسجَّل بيانات الزواج على ملف الزوج.'
                      : 'On approval a second guest profile is created for the wife (or linked if it exists), and the marriage details are recorded on the husband’s profile.'}
                  </div>
                </div>
              )}

              {isIdBack && (
                <div className="rounded-xl border border-slate-200 dark:border-slate-700 p-3 space-y-3">
                  <div className="font-extrabold flex items-center gap-1.5">
                    <ScanText className="w-4 h-4 text-amber-500" />
                    {ar ? 'بيانات الظهر — تُضاف إلى ملف النزيل الموجود' : 'Back fields — added to the existing guest profile'}
                  </div>
                  <div className="p-2 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 text-amber-900 dark:text-amber-200 font-semibold">
                    {ar
                      ? 'الباركود الخلفي (PDF417) لا يُقرأ في هذه النسخة — من الظهر تُعرض الحالة الاجتماعية (اختيارية، لا توقف الاعتماد) واسم الزوج (مطلوب فقط إن كانت الحالة «متزوجة»).'
                      : 'The back barcode (PDF417) is not read in this version — the back shows marital status (optional, never blocks approval) and the husband’s name (required only when married).'}
                  </div>
                  {/* Back link: the back has no name/ID, so the reviewer
                      picks the guest these fields belong to. */}
                  {!(scanResult.duplicateGuest?.id || (sequenceActive ? sequenceGuestId : guestId)) && (
                    <div className="space-y-2">
                      <label className="font-bold block">{ar ? 'ربط الظهر بملف نزيل — ابحث بالاسم أو الرقم القومي' : 'Link the back to a guest — search by name or national ID'}</label>
                      {backLinkGuest ? (
                        <div className="flex items-center justify-between gap-2 p-2 rounded-lg bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-300 font-semibold">
                          <span>✓ {backLinkGuest.full_name_ar || backLinkGuest.full_name} — {backLinkGuest.id_number}</span>
                          <button onClick={() => { setBackLinkGuest(null); setBackLinkResults([]); }} className="px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-600 cursor-pointer">
                            {ar ? 'تغيير' : 'Change'}
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="flex gap-2">
                            <input
                              type="text"
                              value={backLinkSearch}
                              onChange={(e) => setBackLinkSearch(e.target.value)}
                              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); searchBackLink(); } }}
                              placeholder={ar ? 'مثال: أحمد محمد أو 29205150102316' : 'e.g. Ahmed Mohamed or 29205150102316'}
                              className="flex-1 px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs"
                            />
                            <button onClick={searchBackLink} disabled={backLinkBusy || !backLinkSearch.trim()} className="px-3 py-1.5 rounded-lg bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold disabled:opacity-50 cursor-pointer">
                              {ar ? 'بحث' : 'Search'}
                            </button>
                          </div>
                          {backLinkResults.length > 0 && (
                            <div className="space-y-1">
                              {backLinkResults.slice(0, 5).map((g) => (
                                <button
                                  key={g.id}
                                  onClick={() => { setBackLinkGuest(g); setBackLinkResults([]); }}
                                  className="w-full text-start px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 hover:border-amber-400 font-semibold cursor-pointer"
                                >
                                  {g.full_name_ar || g.full_name} — {g.id_number}
                                </button>
                              ))}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}
                  {/* Crop-first scope: the old back fields (factory
                      number / expiry date) are no longer extracted —
                      the back shows the husband's name only (rendered
                      in the review grid above) + the link picker. */}
                  <div className="text-[11px] text-slate-500 font-semibold">
                    {ar
                      ? 'الظهر بلا اسم أو رقم قومي — الاعتماد يربط اسم الزوج بملف النزيل الموجود (من مسح الوجه أو من حجز النزيل).'
                      : 'The back has no name or ID number — approval links the husband’s name to the existing guest profile (from the front scan or the guest’s booking).'}
                  </div>
                </div>
              )}

              {!canSubmitReview && (
                <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 font-semibold space-y-1">
                  {missingRequired.length > 0 && (
                    <div>{ar ? `لا يمكن الاعتماد قبل إكمال الحقول المطلوبة: ${missingRequired.join('، ')}` : `Cannot approve until required fields are complete: ${missingRequired.join(', ')}`}</div>
                  )}
                  {blockedPriority.length > 0 && (
                    <div>
                      {ar
                        ? `مراجعة يدوية إلزامية قبل الاعتماد: ${blockedPriorityLabels.join('، ')} — حرّر الحقل أو اضغط «راجعتها يدوياً» بعد مقارنته بالبطاقة نفسها.`
                        : `Mandatory manual review before approval: ${blockedPriorityLabels.join(', ')} — edit the field or press “I checked it manually” after comparing it against the card itself.`}
                    </div>
                  )}
                </div>
              )}

              {reviewError && (
                <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-300 text-rose-800 dark:text-rose-200 font-bold">
                  ⚠ {reviewError}
                </div>
              )}
              {/* Audit fix: re-scan / new photo stay available even
                  without approve permission — only approve/reject gate. */}
              <div className="flex flex-wrap gap-2 pt-1">
                {canApprove && (
                  <>
                    <button
                      onClick={() => handleReview('APPROVE')}
                      disabled={!canSubmitReview || busy}
                      className="px-4 py-2 rounded-lg bg-emerald-600 text-white font-bold flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                    >
                      <CheckCircle2 className="w-4 h-4" /> {busy ? (ar ? 'جارٍ الاعتماد…' : 'Approving…') : (ar ? 'اعتماد وربط بملف النزيل' : 'Approve & link guest')}
                    </button>
                    <button
                      onClick={() => setShowReject((v) => !v)}
                      className="px-4 py-2 rounded-lg bg-rose-600 text-white font-bold cursor-pointer"
                    >
                      {ar ? 'رفض القراءة' : 'Reject scan'}
                    </button>
                  </>
                )}
                <button
                  onClick={() => void handleRescan()}
                  disabled={busy}
                  className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 font-bold flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                >
                  <RotateCcw className="w-4 h-4" /> {ar ? 'إعادة المسح' : 'Re-scan'}
                </button>
                <button
                  onClick={() => { setStep('pick'); setScanResult(null); }}
                  className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 font-bold flex items-center gap-1 cursor-pointer"
                >
                  <Camera className="w-4 h-4" /> {ar ? 'صورة جديدة' : 'New image'}
                </button>
              </div>
              {!canApprove && (
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 font-semibold text-slate-600 dark:text-slate-300">
                  {ar
                    ? 'تم حفظ المستند بانتظار مراجعة واعتماد المشرف المختص. يمكنك إعادة المسح أو التقاط صورة جديدة الآن، وسيظهر المستند في قائمة مستندات OCR للمراجعة.'
                    : 'The document is saved pending supervisor review. You can re-scan or take a new photo now; it will appear in the OCR documents list for review.'}
                </div>
              )}

              {showReject && canApprove && (
                <div className="rounded-xl border border-rose-300 bg-rose-50 dark:bg-rose-950/30 p-3 space-y-2">
                  <label className="font-bold block">{ar ? 'سبب الرفض' : 'Rejection reason'}</label>
                  <input
                    type="text"
                    value={rejectReason}
                    onChange={(e) => setRejectReason(e.target.value)}
                    placeholder={ar ? 'مثال: الصورة غير واضحة / بيانات خاطئة…' : 'e.g. blurry photo / wrong data…'}
                    className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs bg-white dark:bg-slate-800"
                  />
                  <button
                    onClick={() => handleReview('REJECT')}
                    disabled={busy}
                    className="px-4 py-2 rounded-lg bg-rose-700 text-white font-bold flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                  >
                    <Trash2 className="w-4 h-4" /> {ar ? 'تأكيد الرفض' : 'Confirm rejection'}
                  </button>
                </div>
              )}
              </div>
            </div>
          )}

          {/* ============ STEP 4: done ============ */}
          {step === 'done' && (
            <div className="py-8 flex flex-col items-center gap-3 text-center">
              <CheckCircle2 className="w-10 h-10 text-emerald-500" />
              <div className="font-extrabold text-sm">
                {approvedGuestId
                  ? approvedGuestAction === 'created'
                    ? (ar ? `تم اعتماد المستند وإنشاء ملف نزيل جديد #${approvedGuestId} وربط المستند به` : `Document approved — new guest file #${approvedGuestId} created and the document linked to it`)
                    : (ar ? `تم اعتماد المستند ورُبط بالملف الموجود #${approvedGuestId}` : `Document approved and linked to the existing guest file #${approvedGuestId}`)
                  : (ar ? 'تم رفض قراءة المستند' : 'Document scan rejected')}
              </div>
              {approvedSpouseGuestId ? (
                <div className="font-bold text-sm text-emerald-700 dark:text-emerald-300">
                  {approvedSpouseAction === 'created'
                    ? (ar ? `وتم إنشاء ملف جديد للزوجة #${approvedSpouseGuestId}` : `A new wife profile #${approvedSpouseGuestId} was created`)
                    : (ar ? `ورُبطت الزوجة بملفها الموجود #${approvedSpouseGuestId}` : `The wife was linked to her existing profile #${approvedSpouseGuestId}`)}
                </div>
              ) : approvedWasMarriage && approvedGuestId ? (
                <div className="font-bold text-sm text-amber-700 dark:text-amber-300">
                  {ar ? 'لم يُنشأ ملف للزوجة في هذه المسحة.' : 'No wife profile was created from this scan.'}
                </div>
              ) : null}
              <div className="text-slate-500 font-semibold flex items-center gap-1.5">
                <User className="w-4 h-4" />
                {approvedGuestId
                  ? (ar ? 'تمت تعبئة بيانات النزيل من القيم المؤكدة فقط — وليس من نص OCR الخام.' : 'Guest data was filled from confirmed values only — never from raw OCR text.')
                  : (ar ? 'يمكن حذف المستند المرفوض من قائمة مستندات OCR.' : 'The rejected document can be deleted from the OCR documents list.')}
              </div>
              {/* Batch B sequence next steps — every step skippable:
                  front → «امسح الظهر الآن» (same guest) or انتهى;
                  back → حجز جديد / مسح بطاقة الزوجة / انتهى. */}
              {approvedGuestId && approvedTemplate === 'EGY_ID_FRONT' && (
                <div className="text-slate-600 dark:text-slate-300 font-semibold">
                  {ar
                    ? 'الخطوة التالية: امسح ظهر البطاقة لاستكمال الحالة الاجتماعية واسم الزوج (إن وُجد) — أو تخطَّها، الاعتماد محفوظ.'
                    : 'Next: scan the card back for marital status and husband name (if any) — or skip it; the approval is saved.'}
                </div>
              )}
              <div className="flex items-center justify-center gap-2 flex-wrap">
                {approvedGuestId && approvedTemplate === 'EGY_ID_FRONT' && (
                  <button
                    onClick={() => startSequenceScan('EGY_ID_BACK', sequenceRole, approvedGuestId)}
                    className="px-5 py-2.5 rounded-lg bg-emerald-600 text-white font-extrabold flex items-center gap-1.5 cursor-pointer"
                  >
                    <Camera className="w-4 h-4" /> {ar ? 'امسح الظهر الآن' : 'Scan the back now'}
                  </button>
                )}
                {approvedGuestId && approvedTemplate === 'EGY_ID_BACK' && onNewBooking && sequencePrimaryGuest && (
                  <button
                    onClick={() => { onNewBooking(sequencePrimaryGuest); onClose(); }}
                    className="px-5 py-2.5 rounded-lg bg-emerald-600 text-white font-extrabold cursor-pointer"
                  >
                    {ar ? 'حجز جديد' : 'New booking'}
                  </button>
                )}
                {approvedGuestId && approvedTemplate === 'EGY_ID_BACK' && sequenceRole === 'primary' && (
                  <button
                    onClick={() => startSequenceScan('EGY_ID_FRONT', 'wife', null)}
                    className="px-5 py-2.5 rounded-lg bg-amber-500 text-slate-950 font-extrabold flex items-center gap-1.5 cursor-pointer"
                  >
                    <Camera className="w-4 h-4" /> {ar ? 'مسح بطاقة الزوجة' : "Scan the wife's card"}
                  </button>
                )}
                {approvedGuestId && (
                  <button onClick={() => setDocsGuestId(approvedGuestId)} className="px-4 py-2 rounded-lg bg-[#0d2a45] text-white font-bold flex items-center gap-1.5 cursor-pointer">
                    <Printer className="w-4 h-4" /> {ar ? 'طباعة الوثيقة' : 'Print document'}
                  </button>
                )}
                <button onClick={onClose} className="px-4 py-2 rounded-lg bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold cursor-pointer">
                  {approvedGuestId && (approvedTemplate === 'EGY_ID_FRONT' || approvedTemplate === 'EGY_ID_BACK')
                    ? (ar ? 'انتهى' : 'Done')
                    : (ar ? 'إغلاق' : 'Close')}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Single-guest document print from the done step. */}
      {docsGuestId != null && (
        <StayDocumentsModal
          open={true}
          lang={lang}
          guestId={docsGuestId}
          onClose={() => setDocsGuestId(null)}
        />
      )}

      <OcrImageLightbox open={imageLightbox} onClose={() => setImageLightbox(false)} src={previewUrl || null} title={ar ? 'صورة المستند' : 'Document image'} lang={lang} />
    </div>
  );
};
