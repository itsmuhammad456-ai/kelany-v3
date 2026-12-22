import React, { useEffect, useState } from 'react';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import { ScanText, Trash2, Eye, ScanLine } from 'lucide-react';
import type { Lang, RouteKey, UserSession } from '../types';
import { apiFetch, apiUrl, getStoredToken } from '../lib/api';
import { Pagination, paginate, usePagination, useViewportPerPage } from '../components/Pagination';
import { OcrScanModal, type OcrConfirmedGuest, type OcrExistingDoc } from '../components/OcrScanModal';
import { OcrImageLightbox } from '../components/OcrImageLightbox';
import { errMessage } from '../lib/errors';

/**
 * OcrPage — Track 4 (OCR) WP-6 + WP-7.
 * Scanning + review live in OcrScanModal (popup). This page keeps the
 * document list: numbered pagination, no-scroll layout, document status
 * (pending review / confirmed / rejected), a delete action for rejected
 * scans, and a PII image view that fetches with the Authorization header
 * (the auth token is NEVER put in a URL). Raw OCR text and server disk
 * paths are never displayed here — the server still returns them on the
 * list payload (WP-1/WP-8 server work), so this page deliberately ignores
 * those fields.
 */

interface OcrDocRow {
  id: number;
  document_type: string;
  overall_confidence: number;
  status: string;
  scanned_by_name: string;
  approved_by_name: string;
  created_at: string;
  image_url: string | null;
  guest_id?: number | null;
  booking_id?: number | null;
  extracted_json?: string;
}

type StatusFilter = 'ALL' | 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';

const STATUS_META: Record<string, { labelAr: string; labelEn: string; cls: string }> = {
  PENDING_REVIEW: { labelAr: 'بانتظار المراجعة', labelEn: 'Pending review', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' },
  APPROVED: { labelAr: 'معتمد', labelEn: 'Confirmed', cls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300' },
  REJECTED: { labelAr: 'مرفوض', labelEn: 'Rejected', cls: 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300' }
};

export const OcrPage: React.FC<{ lang: Lang; user: UserSession; refreshSignal: number; initialAction?: string | null; onActionConsumed?: () => void; onNavigate?: (route: RouteKey, action?: string) => void }> = ({ lang, user, refreshSignal, initialAction, onActionConsumed, onNavigate }) => {
  const ar = lang === 'ar';
  const [docs, setDocs] = useState<OcrDocRow[]>([]);
  const [msg, setMsg] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL');
  const [modalOpen, setModalOpen] = useState(false);
  const [existingDoc, setExistingDoc] = useState<OcrExistingDoc | null>(null);
  const [deletingId, setDeletingId] = useState<number | null>(null);

  const canScan = user.permissions.includes('ocr.scan');
  const canViewPii = user.permissions.includes('ocr.view_pii');

  const filtered = statusFilter === 'ALL' ? docs : docs.filter((d) => d.status === statusFilter);
  const perPage = useViewportPerPage(10, 8, 6);
  const pager = usePagination(filtered.length, perPage, `${statusFilter}|${docs.length}`);
  const pageDocs = paginate(filtered, pager.page, perPage);

  const loadDocs = async () => {
    try {
      const res = await apiFetch<{ documents: OcrDocRow[] }>('/api/ocr/documents');
      setDocs(res.documents || []);
    } catch {
      setDocs([]);
    }
  };

  useEffect(() => {
    loadDocs();
  }, [refreshSignal]);

  // Program item 11 (GAP §11): deep link from the guests directory's
  // pending-drafts list — action `review-doc:<id>` opens that draft's
  // review modal once the list has loaded, then consumes itself.
  useEffect(() => {
    if (!initialAction || !initialAction.startsWith('review-doc:') || docs.length === 0) return;
    const id = Number(initialAction.slice('review-doc:'.length));
    const target = docs.find((d) => d.id === id);
    onActionConsumed?.();
    if (!target) {
      setMsg(ar ? 'المسودة المطلوبة غير موجودة أو لم تعد معلقة.' : 'The requested draft is gone or no longer pending.');
      return;
    }
    if (target.status !== 'PENDING_REVIEW') {
      setMsg(ar ? 'هذه المسودة لم تعد بانتظار المراجعة.' : 'This draft is no longer pending review.');
      return;
    }
    openReview(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialAction, docs]);

  const openNewScan = () => {
    setExistingDoc(null);
    setModalOpen(true);
  };

  const openReview = (d: OcrDocRow) => {
    if (!d.extracted_json) {
      setMsg(ar ? 'لا تتوفر بيانات الاستخراج لهذا المستند — أعد المسح.' : 'No extraction data is available for this document — please re-scan.');
      return;
    }
    try {
      const parsed = JSON.parse(d.extracted_json) as Record<string, unknown>;
      // extracted_json stores { fields, template, marriage?, idBack? } for
      // new rows, and the flat fields map for old rows — accept both.
      const fields = (parsed.fields as OcrExistingDoc['extraction']['fields']) || (parsed as OcrExistingDoc['extraction']['fields']);
      const extraction = {
        documentType: d.document_type,
        template: (parsed.template as string) || undefined,
        rawText: '',
        overallConfidence: d.overall_confidence,
        fields,
        ...(parsed.marriage ? { marriage: parsed.marriage as OcrExistingDoc['extraction']['marriage'] } : {}),
        ...(parsed.idBack ? { idBack: parsed.idBack as OcrExistingDoc['extraction']['idBack'] } : {}),
        // Zones track (2026-12-06): a re-opened zones document must keep
        // its drawn regions, so the review screen shows the zones badge
        // and draws the boxes over the stored photo.
        ...(parsed.zones ? { zones: parsed.zones as OcrExistingDoc['extraction']['zones'] } : {}),
        // Audit fix: persisted warnings re-open with the draft.
        ...(Array.isArray(parsed.warnings) ? { warnings: parsed.warnings as string[] } : {})
      };
      setExistingDoc({ documentId: d.id, extraction, duplicateGuest: null });
      setModalOpen(true);
    } catch {
      setMsg(ar ? 'تعذّرت قراءة بيانات هذا المستند.' : 'Could not read this document’s data.');
    }
  };

  const handleLinked = (_g: OcrConfirmedGuest) => {
    loadDocs();
  };

  const [lightbox, setLightbox] = useState<{ url: string; label: string } | null>(null);

  const closeLightbox = () => {
    if (lightbox) URL.revokeObjectURL(lightbox.url);
    setLightbox(null);
  };

  /** PII image view: fetch with the Bearer token and show it in the in-app popup. Never ?token= in a URL. */
  const viewImage = async (id: number) => {
    try {
      const token = getStoredToken();
      const res = await fetch(apiUrl(`/api/ocr/image/${id}`), {
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      });
      if (!res.ok) throw new Error(ar ? 'تعذّر عرض صورة المستند' : 'Could not view the document image');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      setLightbox({ url, label: ar ? `مستند #${id}` : `Document #${id}` });
    } catch (err) {
      setMsg(errMessage(err));
    }
  };

  /** Delete a rejected scan (server route: DELETE /api/ocr/documents/:id — WP-8). */
  const deleteRejected = async (id: number) => {
    setDeletingId(id);
    setMsg('');
    try {
      await apiFetch(`/api/ocr/documents/${id}`, { method: 'DELETE' });
      setMsg(ar ? 'تم حذف المستند المرفوض' : 'Rejected document deleted');
      loadDocs();
    } catch (err) {
      setMsg(
        errMessage(err) ||
          (ar ? 'تعذّر حذف المستند — تحقق من أن خادم الحذف متاح' : 'Could not delete the document — check the server delete endpoint')
      );
    } finally {
      setDeletingId(null);
    }
  };

  const counts = {
    ALL: docs.length,
    PENDING_REVIEW: docs.filter((d) => d.status === 'PENDING_REVIEW').length,
    APPROVED: docs.filter((d) => d.status === 'APPROVED').length,
    REJECTED: docs.filter((d) => d.status === 'REJECTED').length
  };

  return (
    <div className="h-full flex flex-col gap-3 overflow-x-hidden overflow-y-auto lg:overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ScanText className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{ar ? 'نظام قراءة البطاقات وجوازات السفر (OCR)' : 'ID & Passport OCR Scanner'}</h2>
          <HelpTip text={HELP.ocr} />
        </div>
        <button
          onClick={openNewScan}
          disabled={!canScan}
          className="px-3 py-2 rounded-lg bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold flex items-center gap-1.5 disabled:opacity-50 cursor-pointer text-xs"
        >
          <ScanLine className="w-4 h-4" />
          {ar ? 'مسح مستند جديد' : 'Scan new document'}
        </button>
      </div>

      {msg && <div className="p-2.5 rounded-xl bg-amber-50 text-amber-900 border border-amber-200 text-xs font-semibold">{msg}</div>}

      {/* Status filter */}
      <div className="flex flex-wrap gap-1.5 text-xs">
        {(['ALL', 'PENDING_REVIEW', 'APPROVED', 'REJECTED'] as StatusFilter[]).map((s) => (
          <button
            key={s}
            onClick={() => setStatusFilter(s)}
            className={`px-3 py-1.5 rounded-full border font-bold cursor-pointer ${
              statusFilter === s
                ? 'bg-amber-500 text-slate-950 border-amber-500'
                : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700'
            }`}
          >
            {s === 'ALL'
              ? ar ? `الكل (${counts.ALL})` : `All (${counts.ALL})`
              : `${ar ? STATUS_META[s].labelAr : STATUS_META[s].labelEn} (${counts[s]})`}
          </button>
        ))}
      </div>

      {/* Document list — numbered pagination, no raw text, no disk paths */}
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 dark:bg-slate-800/70">
            <tr>
              <th className="p-2.5 text-start">#</th>
              <th className="p-2.5 text-start">{ar ? 'نوع المستند' : 'Doc type'}</th>
              <th className="p-2.5 text-start">{ar ? 'الثقة' : 'Confidence'}</th>
              <th className="p-2.5 text-start">{ar ? 'قام بالمسح' : 'Scanned by'}</th>
              <th className="p-2.5 text-start">{ar ? 'المعتمد' : 'Approved by'}</th>
              <th className="p-2.5 text-start">{ar ? 'الحالة' : 'Status'}</th>
              <th className="p-2.5 text-start">{ar ? 'إجراءات' : 'Actions'}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {pageDocs.map((d) => {
              const sm = STATUS_META[d.status] || STATUS_META.PENDING_REVIEW;
              return (
                <tr key={d.id}>
                  <td className="p-2.5 font-mono font-bold">{d.id}</td>
                  <td className="p-2.5">{d.document_type}</td>
                  <td className="p-2.5">{d.overall_confidence}%</td>
                  <td className="p-2.5">{d.scanned_by_name}</td>
                  <td className="p-2.5">{d.approved_by_name || '—'}</td>
                  <td className="p-2.5">
                    <span className={`px-2 py-0.5 rounded-full font-bold ${sm.cls}`}>{ar ? sm.labelAr : sm.labelEn}</span>
                  </td>
                  <td className="p-2.5">
                    <div className="flex flex-wrap gap-1.5">
                      {d.status === 'PENDING_REVIEW' && (
                        <button
                          onClick={() => openReview(d)}
                          className="px-2 py-1 rounded-lg bg-amber-500 text-slate-950 font-bold cursor-pointer"
                        >
                          {ar ? 'مراجعة' : 'Review'}
                        </button>
                      )}
                      {canViewPii && d.image_url && (
                        <button
                          onClick={() => viewImage(d.id)}
                          className="px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 font-bold flex items-center gap-1 cursor-pointer"
                        >
                          <Eye className="w-3.5 h-3.5" /> {ar ? 'عرض الصورة' : 'View image'}
                        </button>
                      )}
                      {d.status === 'REJECTED' && (
                        <button
                          onClick={() => deleteRejected(d.id)}
                          disabled={deletingId === d.id}
                          className="px-2 py-1 rounded-lg bg-rose-600 text-white font-bold flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" /> {ar ? 'حذف' : 'Delete'}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
            {pageDocs.length === 0 && (
              <tr>
                <td colSpan={7} className="p-4 text-center text-slate-500 font-semibold">
                  {ar ? 'لا توجد مستندات مطابقة' : 'No matching documents'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
        <div className="p-2 border-t border-slate-200 dark:border-slate-800">
          <Pagination page={pager.page} totalPages={pager.totalPages} onPage={pager.setPage} total={filtered.length} perPage={perPage} lang={lang} />
        </div>
      </div>

      <div className="text-[11px] text-slate-500 font-semibold">
        {ar
          ? 'ملاحظة خصوصية: لا يُعرض النص الخام ولا مسارات الملفات في هذه القائمة. عرض صورة المستند متاح فقط لمن لديه صلاحية ocr.view_pii.'
          : 'Privacy note: raw OCR text and file paths are never shown in this list. Viewing a document image requires the ocr.view_pii permission.'}
      </div>

      {modalOpen && (
        <OcrScanModal
          open={modalOpen}
          lang={lang}
          user={user}
          existingDoc={existingDoc}
          onClose={() => { setModalOpen(false); setExistingDoc(null); }}
          onLinked={handleLinked}
          onNewBooking={onNavigate ? () => onNavigate('reservations', 'new-booking') : undefined}
        />
      )}
      <OcrImageLightbox open={!!lightbox} onClose={closeLightbox} src={lightbox?.url ?? null} title={lightbox?.label ?? ''} lang={lang} />
    </div>
  );
};
