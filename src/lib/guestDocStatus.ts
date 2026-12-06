/**
 * Guest identity-document status (program item 11, GAP §11).
 *
 * One source of truth for the "وثائق الهوية" column in the guests
 * directory: a guest's status is derived ONLY from the OCR documents
 * actually on file for that guest (ocr_documents rows), never from a
 * hand-typed id_number — a typed number is not a document on file.
 *
 *   NEEDS_REVIEW — at least one scan is still PENDING_REVIEW
 *                   (a pending scan always wins: the receptionist must
 *                   see it even if an older scan was approved).
 *   HAS_DOC      — at least one APPROVED scan and none pending.
 *   NO_DOC       — no scans at all, or only REJECTED ones (a rejected
 *                   scan is not a document on file).
 *
 * The server computes the same rule in SQL inside GET /api/guests
 * (CASE over EXISTS subqueries); this helper is the shared rule for
 * the frontend (detail panel, filters) and the unit tests.
 */

export type GuestDocStatus = 'HAS_DOC' | 'NO_DOC' | 'NEEDS_REVIEW';

export const GUEST_DOC_STATUSES: GuestDocStatus[] = ['HAS_DOC', 'NO_DOC', 'NEEDS_REVIEW'];

/** The three OCR document states the rule reads. Unknown values are ignored. */
export function computeGuestDocStatus(docStatuses: Array<string | null | undefined>): GuestDocStatus {
  let hasApproved = false;
  for (const s of docStatuses) {
    if (s === 'PENDING_REVIEW') return 'NEEDS_REVIEW';
    if (s === 'APPROVED') hasApproved = true;
  }
  return hasApproved ? 'HAS_DOC' : 'NO_DOC';
}

export const GUEST_DOC_STATUS_META: Record<GuestDocStatus, { labelAr: string; labelEn: string; cls: string }> = {
  HAS_DOC: {
    labelAr: 'موجودة',
    labelEn: 'On file',
    cls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300',
  },
  NO_DOC: {
    labelAr: 'بدون وثيقة',
    labelEn: 'No document',
    cls: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400',
  },
  NEEDS_REVIEW: {
    labelAr: 'يحتاج مراجعة',
    labelEn: 'Needs review',
    cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
  },
};

/** Client-side filter for the directory: 'ALL' or one of the three states. */
export type GuestDocStatusFilter = 'ALL' | GuestDocStatus;

export function matchesDocStatusFilter(docStatus: GuestDocStatus | undefined, filter: GuestDocStatusFilter): boolean {
  if (filter === 'ALL') return true;
  // Guests from an older payload without doc_status count as NO_DOC.
  return (docStatus ?? 'NO_DOC') === filter;
}
