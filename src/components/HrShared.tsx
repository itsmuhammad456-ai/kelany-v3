import React, { useEffect, useState } from 'react';
import { X, ShieldAlert } from 'lucide-react';
import type { Lang } from '../types';
import { ApiError } from '../lib/api';
import { fetchContainers, containersForCurrency, containerLabel, type ContainerOption } from '../lib/containers';

// Shared popup-modal shell + small building blocks for the HR track.
// House style: popup modals, never side drawers; no-scroll pages.

export const ModalShell: React.FC<{
  title: string;
  onClose: () => void;
  wide?: boolean;
  children: React.ReactNode;
}> = ({ title, onClose, wide, children }) => (
  <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4" onClick={onClose}>
    <div
      className={`bg-white dark:bg-slate-900 rounded-2xl shadow-2xl ${wide ? 'max-w-3xl' : 'max-w-lg'} w-full max-h-[88vh] flex flex-col overflow-hidden`}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="px-4 py-3 border-b flex items-center justify-between bg-[#0d2a45] text-white shrink-0">
        <span className="font-extrabold text-sm">{title}</span>
        <button onClick={onClose} className="p-1 rounded hover:bg-white/20" aria-label="close">
          <X className="w-4 h-4" />
        </button>
      </div>
      <div className="p-4 overflow-y-auto text-sm space-y-3">{children}</div>
    </div>
  </div>
);

/** Instant page skeleton — the shell appears immediately while data loads. */
export const PageSkeleton: React.FC<{ title?: string }> = ({ title }) => (
  <div className="h-full flex flex-col gap-2" aria-busy="true">
    {title && <div className="text-lg font-extrabold">{title}</div>}
    <div className="grid grid-cols-4 sm:grid-cols-8 gap-2">
      {Array.from({ length: 8 }).map((_, i) => (
        <div key={i} className="rounded-xl border bg-white dark:bg-slate-900 px-2 py-3 animate-pulse">
          <div className="h-2.5 rounded bg-slate-200 dark:bg-slate-700 mx-2" />
          <div className="h-5 rounded bg-slate-200 dark:bg-slate-700 mx-4 mt-2" />
        </div>
      ))}
    </div>
    {Array.from({ length: 6 }).map((_, i) => (
      <div key={i} className="flex-1 min-h-[44px] rounded-xl border bg-white dark:bg-slate-900 animate-pulse flex items-center gap-3 px-3">
        <div className="w-9 h-9 rounded-full bg-slate-200 dark:bg-slate-700 shrink-0" />
        <div className="flex-1 space-y-2"><div className="h-3 w-1/3 rounded bg-slate-200 dark:bg-slate-700" /><div className="h-2.5 w-1/2 rounded bg-slate-200 dark:bg-slate-700" /></div>
      </div>
    ))}
  </div>
);

export const inputCls = 'w-full px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-800 text-sm';
export const btnNavy = 'px-3 py-1.5 rounded-lg bg-[#0d2a45] text-white text-xs font-bold hover:bg-[#143a5e] disabled:opacity-40';
export const btnGold = 'px-3 py-1.5 rounded-lg bg-[#c9a227] text-slate-950 text-xs font-bold hover:bg-[#d9b23a] disabled:opacity-40';
export const btnGhost = 'px-3 py-1.5 rounded-lg border text-xs font-bold hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40';
export const btnDanger = 'px-3 py-1.5 rounded-lg bg-rose-600 text-white text-xs font-bold hover:bg-rose-700 disabled:opacity-40';
export const btnGreen = 'px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-bold hover:bg-emerald-700 disabled:opacity-40';

export const field = (label: string, control: React.ReactNode) => (
  <label className="block text-xs">
    <span className="block font-semibold mb-1">{label}</span>
    {control}
  </label>
);

/** Full-page 403 / load-error state — never a stuck "Loading…". */
export const BlockedState: React.FC<{ lang: Lang; message?: string }> = ({ lang, message }) => (
  <div className="p-6 rounded-xl border bg-white dark:bg-slate-900 flex items-start gap-3">
    <ShieldAlert className="w-6 h-6 text-amber-500 shrink-0 mt-0.5" />
    <div>
      <div className="font-extrabold text-sm">{lang === 'ar' ? 'لا تملك صلاحية الوصول إلى هذه الصفحة' : 'You do not have permission to open this page'}</div>
      <div className="text-xs text-slate-500 mt-1">
        {message || (lang === 'ar' ? 'اطلب من مدير الفندق منحك الصلاحية المناسبة.' : 'Ask the hotel manager to grant you the right permission.')}
      </div>
    </div>
  </div>
);

export const LoadError: React.FC<{ lang: Lang; message: string; onRetry: () => void }> = ({ lang, message, onRetry }) => (
  <div className="p-6 rounded-xl border bg-white dark:bg-slate-900 text-sm">
    <div className="font-extrabold text-rose-600">{lang === 'ar' ? 'تعذر تحميل البيانات' : 'Could not load data'}</div>
    <div className="text-xs text-slate-500 mt-1 break-words">{message}</div>
    <button onClick={onRetry} className={`${btnNavy} mt-3`}>{lang === 'ar' ? 'إعادة المحاولة' : 'Retry'}</button>
  </div>
);

export function errMessage(e: unknown): string {
  const raw = e instanceof ApiError ? e.message : ((e as Error)?.message || '');
  const ar = (() => { try { return localStorage.getItem('kelany_lang') !== 'en'; } catch { return true; } })();
  if (!ar) return raw || 'Request failed';
  // Arabic mode: server messages are Arabic; anything without Arabic
  // letters is a raw network/English error — show an Arabic line
  // instead of leaking it (e.g. "fetch failed", "HTTP 500").
  if (raw && /[\u0600-\u06FF]/.test(raw) && !raw.includes('<')) return raw;
  return 'حصل خطأ أثناء تنفيذ الطلب — حاول تاني، ولو فضل كده راجع الإدارة.';
}

/**
 * Container-only picker (Kelany payment rule: the user picks the
 * container, never the cashbox — the box is derived server-side).
 * Lists only containers in `currency` with their live balance.
 */
export const ContainerSelect: React.FC<{
  lang: Lang;
  currency: string;
  value: number | null;
  onChange: (id: number | null) => void;
  label?: string;
  defaultContainerId?: number | null;
  /** When true, no container is auto-picked and "none" is a valid choice. */
  optional?: boolean;
}> = ({ lang, currency, value, onChange, label, defaultContainerId, optional }) => {
  const ar = lang === 'ar';
  const [containers, setContainers] = useState<ContainerOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    setLoading(true);
    fetchContainers()
      .then((list) => {
        if (!alive) return;
        setContainers(list);
        setLoading(false);
        const inCur = containersForCurrency(list, currency);
        if (value == null && !optional) {
          const def = inCur.find((c) => c.id === defaultContainerId) || inCur[0];
          if (def) onChange(def.id);
        }
      })
      .catch((e) => {
        if (!alive) return;
        setError(errMessage(e));
        setLoading(false);
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currency]);
  const list = containersForCurrency(containers, currency);
  if (loading) return <div className="text-xs text-slate-500">{ar ? 'جاري تحميل الحاويات…' : 'Loading containers…'}</div>;
  if (error) return <div className="text-xs text-rose-600">{error}</div>;
  if (list.length === 0) {
    return (
      <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 text-xs font-semibold">
        {ar ? `لا توجد حاوية مفعلة بعملة ${currency} — أنشئ حاوية من صفحة الخزائن والبنوك أولاً.` : `No active container in ${currency} — create one from Cash & Banks first.`}
      </div>
    );
  }
  return (
    <label className="block text-xs">
      <span className="block font-semibold mb-1">{label || (ar ? 'الحاوية (يُخصم منها المبلغ)' : 'Container (amount is taken from it)')}</span>
      <select value={value ?? ''} onChange={(e) => onChange(e.target.value ? Number(e.target.value) : null)} className={inputCls}>
        <option value="">{optional ? (ar ? '— بدون حاوية افتراضية —' : '— No default container —') : (ar ? '— اختر الحاوية —' : '— Choose container —')}</option>
        {list.map((c) => (
          <option key={c.id} value={c.id}>{containerLabel(c, ar)}</option>
        ))}
      </select>
      {value != null && (
        <span className="block text-[11px] text-slate-500 mt-1">
          {ar ? 'الصندوق يُحدد تلقائياً من الحاوية — لا تختار صندوقاً.' : 'The cashbox is derived from the container automatically.'}
        </span>
      )}
    </label>
  );
};

/** Small status chip. */
export const Chip: React.FC<{ cls: string; children: React.ReactNode }> = ({ cls, children }) => (
  <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border whitespace-nowrap ${cls}`}>{children}</span>
);
