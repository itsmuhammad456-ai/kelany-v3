import React, { useCallback, useEffect, useState } from 'react';
import { DatabaseBackup, Download, Play, RotateCcw, Settings2, ShieldCheck, Trash2, X } from 'lucide-react';
import { HelpTip } from './HelpTip';
import { HELP } from '../lib/helpTexts';
import { apiFetch, apiUrl, getStoredToken } from '../lib/api';
import { errMessage } from './HrShared';
import type { Lang } from '../types';

/**
 * النسخة الاحتياطية التلقائية والاستعادة المجرّبة (migration 068).
 * Manager-only tab inside Settings (admin.settings): daily automatic
 * snapshot status, editable retention/hour, manual backup now, list
 * with size/date + pagination, download, restore drill into a test
 * copy, and live restore behind a typed confirmation + automatic
 * pre-restore safety snapshot. Heavy work is server-side; this panel
 * only lists and triggers — safe on the weak reception device.
 */

type BackupRow = {
  id: number;
  fileName: string;
  sizeBytes: number;
  notes: string;
  createdAt: string;
  kind: 'manual' | 'auto' | 'pre-restore';
  status: string;
  storageKind: 'storage' | 'db' | 'file';
  tableCount: number;
  rowCount: number;
  cairoDate: string | null;
  verifiedAt: string | null;
  verifyDetail: string | null;
};

type BackupSettings = { autoEnabled: boolean; retentionCount: number; dailyHourCairo: number };

type ListResponse = {
  backups: BackupRow[];
  total: number;
  page: number;
  pageSize: number;
  settings: BackupSettings;
  storageMode: 'supabase' | 'local';
  lastAuto: BackupRow | null;
};

const PAGE_SIZE = 8;

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} بايت`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} كيلوبايت`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} ميجابايت`;
}

function fmtCairo(iso: string): string {
  const d = new Date(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z');
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('ar-EG', {
    timeZone: 'Africa/Cairo',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).format(d);
}

const KIND_AR: Record<BackupRow['kind'], string> = {
  auto: 'تلقائية يومية',
  manual: 'يدوية',
  'pre-restore': 'أمان قبل الاستعادة'
};

const STORAGE_AR: Record<BackupRow['storageKind'], string> = {
  storage: 'تخزين ملفات خاص',
  db: 'داخل قاعدة البيانات',
  file: 'ملف محلي قديم'
};

export const BackupPanel: React.FC<{ lang: Lang }> = ({ lang }) => {
  const ar = lang === 'ar';
  const [data, setData] = useState<ListResponse | null>(null);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [form, setForm] = useState<BackupSettings>({ autoEnabled: true, retentionCount: 14, dailyHourCairo: 3 });
  const [restoreTarget, setRestoreTarget] = useState<BackupRow | null>(null);
  const [confirmText, setConfirmText] = useState('');
  const [ackOverwrite, setAckOverwrite] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<BackupRow | null>(null);

  const load = useCallback(async (p: number) => {
    setLoading(true);
    try {
      const d = await apiFetch<ListResponse>(`/api/admin/backups?page=${p}&pageSize=${PAGE_SIZE}`);
      setData(d);
      setForm(d.settings);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load(page);
  }, [page, load]);

  const act = async (key: string, fn: () => Promise<string>) => {
    setBusy(key);
    setError('');
    setMsg('');
    try {
      setMsg(await fn());
      await load(page);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy('');
    }
  };

  const createNow = () =>
    act('create', async () => {
      const r = await apiFetch<{ message: string; storageWarningAr: string | null }>('/api/admin/backups', {
        method: 'POST',
        body: JSON.stringify({})
      });
      return r.storageWarningAr ? `${r.message} ${r.storageWarningAr}` : r.message;
    });

  const drill = (b: BackupRow) =>
    act(`drill-${b.id}`, async () => {
      const r = await apiFetch<{ message: string }>(`/api/admin/backups/${b.id}/drill`, { method: 'POST', body: '{}' });
      return r.message;
    });

  const download = async (b: BackupRow) => {
    setBusy(`dl-${b.id}`);
    setError('');
    try {
      const res = await fetch(apiUrl(`/api/admin/backups/${b.id}/download`), {
        headers: { Authorization: `Bearer ${getStoredToken() || ''}` }
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.message || 'تعذّر تنزيل النسخة الاحتياطية.');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = b.fileName;
      a.click();
      URL.revokeObjectURL(url);
      setMsg('تم تنزيل النسخة الاحتياطية — احفظها في مكان آمن، فهي تحتوي كل بيانات الفندق.');
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy('');
    }
  };

  const saveSettings = () =>
    act('settings', async () => {
      const r = await apiFetch<{ message: string }>('/api/admin/backups/settings', {
        method: 'PUT',
        body: JSON.stringify(form)
      });
      setSettingsOpen(false);
      return r.message;
    });

  const doRestore = () => {
    if (!restoreTarget) return;
    const target = restoreTarget;
    act('restore', async () => {
      const r = await apiFetch<{ message: string }>(`/api/admin/backups/${target.id}/restore`, {
        method: 'POST',
        body: JSON.stringify({ confirmText, acknowledgeOverwrite: ackOverwrite })
      });
      setRestoreTarget(null);
      setConfirmText('');
      setAckOverwrite(false);
      return r.message;
    });
  };

  const doDelete = () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    act('delete', async () => {
      const r = await apiFetch<{ message: string }>(`/api/admin/backups/${target.id}`, { method: 'DELETE' });
      setDeleteTarget(null);
      return r.message;
    });
  };

  const totalPages = Math.max(1, Math.ceil((data?.total || 0) / PAGE_SIZE));
  const inputCls =
    'w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 focus:ring-2 focus:ring-amber-500 focus:outline-none';

  return (
    <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <h2 className="font-extrabold text-sm flex items-center gap-2">
          <DatabaseBackup className="w-4 h-4 text-amber-500" />
          {ar ? 'النسخة الاحتياطية والاستعادة' : 'Backup & restore'}
          <HelpTip text={HELP.backup} label="شرح: النسخة الاحتياطية والاستعادة" />
        </h2>
        <div className="flex gap-2">
          <button onClick={() => setSettingsOpen(true)} className="btn-secondary !py-1.5 !px-3 !text-xs flex items-center gap-1">
            <Settings2 className="w-3.5 h-3.5" /> {ar ? 'إعدادات النسخ' : 'Backup settings'}
          </button>
          <button onClick={createNow} disabled={busy === 'create'} className="btn-primary !py-1.5 !px-3 !text-xs">
            {busy === 'create' ? 'جاري إنشاء النسخة وتجربة استعادتها…' : ar ? 'نسخة احتياطية الآن' : 'Back up now'}
          </button>
        </div>
      </div>

      <p className="text-[11px] text-slate-500 mb-3">
        {ar
          ? 'كل يوم نسخة تلقائية من كل بيانات الفندق، وتُجرَّب استعادتها على نسخة اختبار فور إنشائها حتى نتأكد أن الأعداد مطابقة. الاستعادة على البيانات الحية للمدير فقط، وتأخذ نسخة أمان من البيانات الحالية قبلها تلقائيًا. صور البطاقات والإيصالات محفوظة في تخزين الملفات وليست داخل ملف النسخة.'
          : 'A daily automatic snapshot of all hotel data, restore-drilled into a test copy at creation. Live restore is manager-only and takes a safety snapshot first. Uploaded files live in object storage, not inside the snapshot.'}
      </p>

      {data && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-2 mb-3 text-center">
          <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800">
            <div className="text-[11px] text-slate-500">النسخ التلقائي اليومي</div>
            <div className="font-extrabold text-sm">{data.settings.autoEnabled ? `مفعّل — ${data.settings.dailyHourCairo}:00 القاهرة` : 'متوقف'}</div>
          </div>
          <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800">
            <div className="text-[11px] text-slate-500">الاحتفاظ بالنسخ التلقائية</div>
            <div className="font-extrabold text-sm">آخر {data.settings.retentionCount} نسخة</div>
          </div>
          <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800">
            <div className="text-[11px] text-slate-500">آخر نسخة تلقائية</div>
            <div className="font-extrabold text-sm">{data.lastAuto ? fmtCairo(data.lastAuto.createdAt) : 'لا توجد بعد'}</div>
          </div>
          <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800">
            <div className="text-[11px] text-slate-500">مكان الحفظ</div>
            <div className="font-extrabold text-sm">
              {data.lastAuto?.storageKind === 'db'
                ? 'داخل قاعدة البيانات ⚠'
                : data.storageMode === 'supabase'
                  ? 'Supabase Storage خاص'
                  : 'قرص الخادم المحلي'}
            </div>
          </div>
        </div>
      )}

      {data?.lastAuto?.storageKind === 'db' && (
        <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 text-xs font-semibold mb-3">
          النسخ محفوظة داخل قاعدة البيانات نفسها مؤقتًا لأن bucket «backups» غير موجود في Supabase Storage — لو ضاعت قاعدة البيانات ضاعت معها. أنشئ bucket باسم backups (Private) من لوحة Supabase، ونزّل نسخة على جهازك من زر التنزيل.
        </div>
      )}

      {msg && <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300 text-xs font-semibold mb-3">{msg}</div>}
      {error && <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 text-xs font-semibold mb-3">{error}</div>}

      {loading ? (
        <div className="text-sm text-slate-500 py-4">جاري تحميل النسخ الاحتياطية…</div>
      ) : !data || data.backups.length === 0 ? (
        <div className="text-sm text-slate-500 py-4">لا توجد نسخ احتياطية بعد — اضغط «نسخة احتياطية الآن» لإنشاء أول نسخة وتجربة استعادتها.</div>
      ) : (
        <div className="space-y-2">
          {data.backups.map((b) => (
            <div key={b.id} className="p-3 rounded-lg border border-slate-200 dark:border-slate-700 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="font-bold flex items-center gap-2">
                    #{b.id} — {KIND_AR[b.kind]}
                    {b.verifiedAt && b.status === 'ready' ? (
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300 flex items-center gap-1">
                        <ShieldCheck className="w-3 h-3" /> استعادة مجربة
                      </span>
                    ) : b.status === 'verify-failed' ? (
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-100 text-rose-700">فشل التحقق</span>
                    ) : (
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-slate-100 text-slate-500">غير مجربة</span>
                    )}
                  </div>
                  <div className="text-slate-500 mt-0.5">
                    {fmtCairo(b.createdAt)} — {fmtSize(b.sizeBytes)} — {b.tableCount} جدول، {b.rowCount.toLocaleString('en-US')} صف — {STORAGE_AR[b.storageKind]}
                  </div>
                  {b.verifyDetail && <div className="text-slate-500">{b.verifyDetail}</div>}
                  {b.notes && <div className="text-slate-400">{b.notes}</div>}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <button onClick={() => download(b)} disabled={busy === `dl-${b.id}`} className="btn-secondary !py-1 !px-2.5 !text-xs flex items-center gap-1">
                    <Download className="w-3.5 h-3.5" /> تنزيل
                  </button>
                  <button onClick={() => drill(b)} disabled={busy === `drill-${b.id}`} className="btn-secondary !py-1 !px-2.5 !text-xs flex items-center gap-1">
                    <Play className="w-3.5 h-3.5" /> {busy === `drill-${b.id}` ? 'جاري التجربة…' : 'تجربة استعادة'}
                  </button>
                  <button
                    onClick={() => {
                      setRestoreTarget(b);
                      setConfirmText('');
                      setAckOverwrite(false);
                    }}
                    className="btn-secondary !py-1 !px-2.5 !text-xs flex items-center gap-1 !text-rose-600"
                  >
                    <RotateCcw className="w-3.5 h-3.5" /> استعادة حية
                  </button>
                  <button onClick={() => setDeleteTarget(b)} className="btn-secondary !py-1 !px-2.5 !text-xs flex items-center gap-1">
                    <Trash2 className="w-3.5 h-3.5" /> حذف
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-center gap-2 mt-3 text-xs">
          <button disabled={page <= 1} onClick={() => setPage(page - 1)} className="btn-secondary !py-1 !px-3 !text-xs disabled:opacity-40">السابق</button>
          <span className="font-bold">صفحة {page} من {totalPages} — {data?.total} نسخة</span>
          <button disabled={page >= totalPages} onClick={() => setPage(page + 1)} className="btn-secondary !py-1 !px-3 !text-xs disabled:opacity-40">التالي</button>
        </div>
      )}

      {settingsOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={() => setSettingsOpen(false)}>
          <div className="bg-white dark:bg-slate-900 rounded-2xl p-5 w-full max-w-md space-y-3" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 className="font-extrabold">إعدادات النسخ الاحتياطي التلقائي</h3>
              <button onClick={() => setSettingsOpen(false)} aria-label="إغلاق"><X className="w-5 h-5" /></button>
            </div>
            <label className="flex items-start gap-2 p-3 rounded-lg border border-slate-200 dark:border-slate-700 cursor-pointer">
              <input type="checkbox" checked={form.autoEnabled} onChange={(e) => setForm({ ...form, autoEnabled: e.target.checked })} className="mt-0.5 w-4 h-4 accent-amber-500" />
              <span>
                <span className="block text-sm font-semibold">نسخة تلقائية كل يوم</span>
                <span className="block text-[11px] text-slate-500">تُنشأ وتُجرَّب استعادتها تلقائيًا، من غير ما حد يفتكر.</span>
              </span>
            </label>
            <label className="block text-xs">
              <span className="block font-semibold mb-1">ساعة النسخ اليومي (بتوقيت القاهرة، 0–23)</span>
              <input type="number" min={0} max={23} value={form.dailyHourCairo} onChange={(e) => setForm({ ...form, dailyHourCairo: Number(e.target.value) })} className={inputCls} />
              <span className="block text-[11px] text-slate-500 mt-1">النسخة تتم عند أول تشغيل مجدول بعد هذه الساعة.</span>
            </label>
            <label className="block text-xs">
              <span className="block font-semibold mb-1">الاحتفاظ بآخر كم نسخة تلقائية؟</span>
              <input type="number" min={1} max={365} value={form.retentionCount} onChange={(e) => setForm({ ...form, retentionCount: Number(e.target.value) })} className={inputCls} />
              <span className="block text-[11px] text-slate-500 mt-1">الأقدم من ذلك يُحذف تلقائيًا. النسخ اليدوية ونسخ الأمان لا تُحذف تلقائيًا أبدًا.</span>
            </label>
            <div className="flex gap-2 justify-end">
              <button onClick={() => setSettingsOpen(false)} className="btn-secondary !text-xs">إلغاء</button>
              <button onClick={saveSettings} disabled={busy === 'settings'} className="btn-primary !text-xs">{busy === 'settings' ? 'جاري الحفظ…' : 'حفظ الإعدادات'}</button>
            </div>
          </div>
        </div>
      )}

      {restoreTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={() => setRestoreTarget(null)}>
          <div className="bg-white dark:bg-slate-900 rounded-2xl p-5 w-full max-w-md space-y-3" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 className="font-extrabold text-rose-600">استعادة على البيانات الحية</h3>
              <button onClick={() => setRestoreTarget(null)} aria-label="إغلاق"><X className="w-5 h-5" /></button>
            </div>
            <p className="text-xs leading-relaxed">
              ستُستبدل بيانات الفندق الحالية كلها بنسخة <b>#{restoreTarget.id}</b> بتاريخ {fmtCairo(restoreTarget.createdAt)} ({restoreTarget.tableCount} جدول، {restoreTarget.rowCount.toLocaleString('en-US')} صف).
              قبلها تلقائيًا: تجربة استعادة على نسخة اختبار، ثم نسخة أمان من البيانات الحالية تقدر ترجع لها. بعد الاستعادة سيُسجَّل خروج كل المستخدمين.
            </p>
            {Date.now() - new Date(restoreTarget.createdAt.includes('T') ? restoreTarget.createdAt : restoreTarget.createdAt.replace(' ', 'T') + 'Z').getTime() > 24 * 60 * 60 * 1000 && (
              <label className="flex items-start gap-2 p-3 rounded-lg bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 cursor-pointer">
                <input type="checkbox" checked={ackOverwrite} onChange={(e) => setAckOverwrite(e.target.checked)} className="mt-0.5 w-4 h-4 accent-rose-600" />
                <span className="text-xs font-semibold">
                  هذه النسخة أقدم من يوم والبيانات الحية أحدث منها — أفهم أن الاستعادة ستستبدل البيانات الحالية كلها وسيضيع ما أُدخل بعد تاريخ النسخة (مع حفظ نسخة أمان قبلها).
                </span>
              </label>
            )}
            <label className="block text-xs">
              <span className="block font-semibold mb-1">للتأكيد اكتب كلمة «استعادة»</span>
              <input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} className={inputCls} placeholder="استعادة" />
            </label>
            <div className="flex gap-2 justify-end">
              <button onClick={() => setRestoreTarget(null)} className="btn-secondary !text-xs">إلغاء</button>
              <button onClick={doRestore} disabled={busy === 'restore' || confirmText.trim() !== 'استعادة' || (Date.now() - new Date(restoreTarget.createdAt.includes('T') ? restoreTarget.createdAt : restoreTarget.createdAt.replace(' ', 'T') + 'Z').getTime() > 24 * 60 * 60 * 1000 && !ackOverwrite)} className="btn-primary !text-xs !bg-rose-600 disabled:opacity-40">
                {busy === 'restore' ? 'جاري الاستعادة…' : 'تنفيذ الاستعادة'}
              </button>
            </div>
          </div>
        </div>
      )}

      {deleteTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={() => setDeleteTarget(null)}>
          <div className="bg-white dark:bg-slate-900 rounded-2xl p-5 w-full max-w-md space-y-3" onClick={(e) => e.stopPropagation()}>
            <h3 className="font-extrabold">حذف نسخة احتياطية</h3>
            <p className="text-xs">حذف النسخة #{deleteTarget.id} ({KIND_AR[deleteTarget.kind]}، {fmtCairo(deleteTarget.createdAt)}) نهائيًا؟ لا يمكن التراجع.</p>
            <div className="flex gap-2 justify-end">
              <button onClick={() => setDeleteTarget(null)} className="btn-secondary !text-xs">إلغاء</button>
              <button onClick={doDelete} disabled={busy === 'delete'} className="btn-primary !text-xs !bg-rose-600">حذف نهائي</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
