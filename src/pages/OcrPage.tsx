import React, { useEffect, useState } from 'react';
import { ScanText, Upload, CheckCircle2, AlertTriangle, ShieldAlert, Camera } from 'lucide-react';
import type { Lang, UserSession } from '../types';
import { apiFetch, getStoredToken } from '../lib/api';

interface OcrField {
  value: string;
  confidence: number;
  lowConfidence: boolean;
}

interface ScanResponse {
  documentId: number;
  status: string;
  requiresHumanReview: boolean;
  extraction: {
    documentType: string;
    rawText: string;
    overallConfidence: number;
    fields: Record<string, OcrField>;
  };
  duplicateGuest: { id: number; guest_code: string; full_name_ar: string; id_number: string } | null;
}

export const OcrPage: React.FC<{ lang: Lang; user: UserSession; refreshSignal: number }> = ({ lang, user, refreshSignal }) => {
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string>('');
  const [scanning, setScanning] = useState(false);
  const [scanResult, setScanResult] = useState<ScanResponse | null>(null);
  const [fieldsForm, setFieldsForm] = useState({
    fullName: '',
    idNumber: '',
    nationality: '',
    dateOfBirth: '',
    issueDate: '',
    expiryDate: '',
    documentType: 'NATIONAL_ID',
    phone: ''
  });
  const [docs, setDocs] = useState<Array<{ id: number; document_type: string; overall_confidence: number; status: string; scanned_by_name: string; approved_by_name: string; created_at: string; image_url: string | null }>>([]);
  const [msg, setMsg] = useState('');

  const canApprove = user.permissions.includes('ocr.approve');
  const canViewPii = user.permissions.includes('ocr.view_pii');

  const loadDocs = async () => {
    const res = await apiFetch<{ documents: typeof docs }>('/api/ocr/documents');
    setDocs(res.documents);
  };

  useEffect(() => {
    loadDocs();
  }, [refreshSignal]);

  const onFileSelect = (f: File | null) => {
    setFile(f);
    if (f) {
      setPreviewUrl(URL.createObjectURL(f));
    } else {
      setPreviewUrl('');
    }
  };

  const handleScan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file) return;
    setScanning(true);
    setMsg('');
    try {
      const fd = new FormData();
      fd.append('image', file);
      const res = await apiFetch<ScanResponse>('/api/ocr/scan', {
        method: 'POST',
        body: fd
      });
      setScanResult(res);
      const f = res.extraction.fields;
      setFieldsForm({
        fullName: f.fullName?.value || '',
        idNumber: f.idNumber?.value || '',
        nationality: f.nationality?.value || '',
        dateOfBirth: f.dateOfBirth?.value || '',
        issueDate: f.issueDate?.value || '',
        expiryDate: f.expiryDate?.value || '',
        documentType: f.documentType?.value || 'NATIONAL_ID',
        phone: ''
      });
      loadDocs();
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setScanning(false);
    }
  };

  const handleReviewDecision = async (decision: 'APPROVE' | 'REJECT') => {
    if (!scanResult) return;
    setMsg('');
    try {
      const res = await apiFetch<{ status: string; guestId?: number }>(`/api/ocr/documents/${scanResult.documentId}/review`, {
        method: 'POST',
        body: JSON.stringify({
          decision,
          correctedFields: fieldsForm,
          linkGuestId: scanResult.duplicateGuest?.id || null
        })
      });
      setMsg(
        decision === 'APPROVE'
          ? lang === 'ar'
            ? `تم اعتماد بيانات المستند وربطها بملف النزيل #${res.guestId}`
            : `Document approved and linked to Guest #${res.guestId}`
          : lang === 'ar'
          ? 'تم رفض قراءة المستند'
          : 'Document rejected'
      );
      setScanResult(null);
      loadDocs();
    } catch (err) {
      setMsg((err as Error).message);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <ScanText className="w-5 h-5 text-amber-500" />
        <h2 className="text-lg font-extrabold">{lang === 'ar' ? 'نظام قراءة البطاقات وجوازات السفر (OCR)' : 'ID & Passport OCR Scanner'}</h2>
      </div>

      {msg && <div className="p-3 rounded-xl bg-amber-50 text-amber-900 border border-amber-200 text-xs font-semibold">{msg}</div>}

      <form onSubmit={handleScan} className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 flex flex-wrap items-center gap-3 text-xs">
        <label className="px-3 py-2 rounded-lg border border-dashed border-slate-400 cursor-pointer flex items-center gap-2 hover:bg-slate-50 dark:hover:bg-slate-800">
          <Upload className="w-4 h-4 text-amber-500" />
          <span>{file ? file.name : lang === 'ar' ? 'اختر صورة البطاقة أو جواز السفر' : 'Upload ID / Passport Image'}</span>
          <input type="file" accept="image/*" className="hidden" onChange={(e) => onFileSelect(e.target.files?.[0] || null)} />
        </label>

        <label className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 cursor-pointer flex items-center gap-2 hover:bg-slate-50 dark:hover:bg-slate-800">
          <Camera className="w-4 h-4 text-blue-500" />
          <span>{lang === 'ar' ? 'التقاط بالكاميرا (موبايل)' : 'Mobile Camera'}</span>
          <input type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => onFileSelect(e.target.files?.[0] || null)} />
        </label>

        <button
          type="submit"
          disabled={!file || scanning}
          className="px-4 py-2 rounded-lg bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold disabled:opacity-50"
        >
          {scanning ? (lang === 'ar' ? 'جاري قراءة النص...' : 'Running OCR...') : lang === 'ar' ? 'استخراج البيانات بالـ OCR' : 'Extract via OCR'}
        </button>
      </form>

      {scanResult && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4">
          {/* Side-by-side Image */}
          <div className="space-y-2">
            <div className="text-xs font-bold flex items-center justify-between">
              <span>{lang === 'ar' ? 'صورة المستند المرفوعة' : 'Uploaded Document Image'}</span>
              <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800">
                {lang === 'ar' ? 'متوسط الثقة:' : 'Confidence:'} {scanResult.extraction.overallConfidence}%
              </span>
            </div>
            {previewUrl && <img src={previewUrl} alt="Document preview" className="w-full max-h-80 object-contain rounded-lg border bg-slate-50" />}
            <details className="text-[11px] text-slate-500">
              <summary className="cursor-pointer font-semibold">{lang === 'ar' ? 'النص الخام المستخرج' : 'Raw OCR Text'}</summary>
              <pre className="mt-1 p-2 rounded bg-slate-100 dark:bg-slate-800 whitespace-pre-wrap">{scanResult.extraction.rawText}</pre>
            </details>
          </div>

          {/* Extracted Fields + Confidence + Manual Review */}
          <div className="space-y-3 text-xs">
            <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 text-amber-900 dark:text-amber-300 flex items-center gap-2 font-semibold">
              <ShieldAlert className="w-4 h-4 shrink-0" />
              <span>
                {lang === 'ar'
                  ? 'سياسة الأمان: بيانات OCR لا تُعتمد تلقائياً؛ يرجى مراجعة الحقول الصفراء (منخفضة الثقة) وتصحيحها قبل الاعتماد.'
                  : 'Human Review Required: Verify & correct highlighted low-confidence fields before approval.'}
              </span>
            </div>

            {scanResult.duplicateGuest && (
              <div className="p-2.5 rounded-lg bg-blue-50 border border-blue-200 text-blue-900 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>
                  {lang === 'ar'
                    ? `تنبيه: يوجد ملف نزيل مطابق برقم الهوية (${scanResult.duplicateGuest.guest_code} — ${scanResult.duplicateGuest.full_name_ar}) وسيتم الربط معه لمنع التكرار.`
                    : `Duplicate matched: ${scanResult.duplicateGuest.guest_code} — will link instead of duplicating.`}
                </span>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {(
                [
                  ['fullName', lang === 'ar' ? 'الاسم الكامل' : 'Full Name'],
                  ['idNumber', lang === 'ar' ? 'رقم الهوية / الجواز' : 'ID / Passport #'],
                  ['nationality', lang === 'ar' ? 'الجنسية' : 'Nationality'],
                  ['dateOfBirth', lang === 'ar' ? 'تاريخ الميلاد' : 'Date of Birth'],
                  ['issueDate', lang === 'ar' ? 'تاريخ الإصدار' : 'Issue Date'],
                  ['expiryDate', lang === 'ar' ? 'تاريخ الانتهاء' : 'Expiry Date']
                ] as const
              ).map(([key, label]) => {
                const fieldMeta = scanResult.extraction.fields[key];
                const low = !fieldMeta || fieldMeta.lowConfidence;
                return (
                  <div key={key}>
                    <div className="flex justify-between mb-1">
                      <label className="font-semibold">{label}</label>
                      <span className={`text-[10px] font-bold ${low ? 'text-amber-600' : 'text-emerald-600'}`}>
                        {fieldMeta?.confidence || 0}%
                      </span>
                    </div>
                    <input
                      type="text"
                      value={fieldsForm[key]}
                      onChange={(e) => setFieldsForm({ ...fieldsForm, [key]: e.target.value })}
                      className={`w-full px-2.5 py-1.5 rounded-lg border text-xs ${
                        low
                          ? 'border-amber-400 bg-amber-50/60 dark:bg-amber-950/30'
                          : 'border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800'
                      }`}
                    />
                  </div>
                );
              })}
            </div>

            {canApprove ? (
              <div className="flex gap-2 pt-2">
                <button
                  onClick={() => handleReviewDecision('APPROVE')}
                  className="px-4 py-2 rounded-lg bg-emerald-600 text-white font-bold flex items-center gap-1"
                >
                  <CheckCircle2 className="w-4 h-4" /> {lang === 'ar' ? 'اعتماد وربط بملف النزيل' : 'Approve & Link Guest'}
                </button>
                <button
                  onClick={() => handleReviewDecision('REJECT')}
                  className="px-4 py-2 rounded-lg bg-rose-600 text-white font-bold"
                >
                  {lang === 'ar' ? 'رفض' : 'Reject'}
                </button>
              </div>
            ) : (
              <div className="text-rose-600 font-semibold">
                {lang === 'ar' ? 'بانتظار مراجعة واعتماد المشرف المختص (صلاحية ocr.approve)' : 'Saved for supervisor review (requires ocr.approve)'}
              </div>
            )}
          </div>
        </div>
      )}

      {/* OCR Audit History */}
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 dark:bg-slate-800/70">
            <tr>
              <th className="p-2.5 text-start">#</th>
              <th className="p-2.5 text-start">{lang === 'ar' ? 'نوع المستند' : 'Doc Type'}</th>
              <th className="p-2.5 text-start">{lang === 'ar' ? 'الثقة' : 'Confidence'}</th>
              <th className="p-2.5 text-start">{lang === 'ar' ? 'قام بالمسح' : 'Scanned By'}</th>
              <th className="p-2.5 text-start">{lang === 'ar' ? 'المعتمد' : 'Approved By'}</th>
              <th className="p-2.5 text-start">{lang === 'ar' ? 'الحالة' : 'Status'}</th>
              <th className="p-2.5 text-start">{lang === 'ar' ? 'الصورة (PII)' : 'Protected Image'}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {docs.map((d) => (
              <tr key={d.id}>
                <td className="p-2.5 font-mono">{d.id}</td>
                <td className="p-2.5">{d.document_type}</td>
                <td className="p-2.5">{d.overall_confidence}%</td>
                <td className="p-2.5">{d.scanned_by_name}</td>
                <td className="p-2.5">{d.approved_by_name || '—'}</td>
                <td className="p-2.5 font-bold">{d.status}</td>
                <td className="p-2.5">
                  {canViewPii && d.image_url ? (
                    <a
                      href={`${d.image_url}?token=${encodeURIComponent(getStoredToken() || '')}`}
                      target="_blank"
                      rel="noreferrer"
                      className="text-amber-600 hover:underline"
                    >
                      {lang === 'ar' ? 'عرض المستند' : 'View PII'}
                    </a>
                  ) : (
                    <span className="text-slate-400">{lang === 'ar' ? 'محمي' : 'Restricted'}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};
