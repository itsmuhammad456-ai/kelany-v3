import React, { useMemo, useState } from 'react';
import { Check, Search, Users, X } from 'lucide-react';
import type { Lang } from '../types';

/* ------------------------------------------------------------------ */
/* Employee picker — §7.5 filter (manager only).                       */
/* Source: GET /api/approvals/requesters → [{ id, name, username,      */
/* role_code }]. Multi-select; nothing selected = everyone. The        */
/* modal never scrolls: 8 cards/page with numbered pagination.         */
/* ------------------------------------------------------------------ */
export interface Requester {
  id: number;
  name: string;
  username?: string;
  role_code?: string;
}

const ROLE_LABEL: Record<string, string> = {
  SYSTEM_ADMIN: 'مدير النظام',
  HOTEL_MANAGER: 'مدير الفندق',
  manager: 'مدير',
  assistant_manager: 'مساعد مدير',
  reception: 'استقبال',
  accountant: 'محاسب',
  housekeeping: 'هاوس كيبنج',
  admin: 'إداري'
};

function roleLabel(code?: string): string {
  if (!code) return '—';
  return ROLE_LABEL[code] || code;
}

const PAGE_SIZE = 8;

export const EmployeePickerModal: React.FC<{
  lang: Lang;
  requesters: Requester[];
  loading: boolean;
  error: string;
  appliedIds: number[];
  onApply: (ids: number[]) => void;
  onClose: () => void;
}> = ({ lang, requesters, loading, error, appliedIds, onApply, onClose }) => {
  const ar = lang === 'ar';
  const [search, setSearch] = useState('');
  const [draft, setDraft] = useState<Set<number>>(new Set(appliedIds));
  const [page, setPage] = useState(1);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return requesters;
    return requesters.filter((r) =>
      [r.name, r.username, r.role_code].filter(Boolean).some((v) => String(v).toLowerCase().includes(q))
    );
  }, [requesters, search]);

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, pages);
  const slice = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const toggle = (id: number) => {
    setDraft((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectVisible = () => {
    setDraft((prev) => {
      const next = new Set(prev);
      filtered.forEach((r) => next.add(r.id));
      return next;
    });
  };

  const clearAll = () => setDraft(new Set());

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div
        className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-2xl max-h-[94dvh] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div className="flex items-center justify-between px-5 pt-4 pb-3 border-b border-slate-200 dark:border-slate-800">
          <div>
            <h3 className="text-base font-extrabold flex items-center gap-2">
              <Users className="w-5 h-5 text-indigo-600" /> {ar ? 'اختيار الموظفين' : 'Select employees'}
            </h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              {ar
                ? 'اختر موظفاً أو أكثر لعرض معاملاتهم فقط — لا شيء محدد يعني كل الموظفين. مفيد لمراجعة وردية موظف كاملة.'
                : 'Pick one or more employees to show only their transactions — nothing selected means everyone. Useful for reviewing one employee’s whole shift.'}
            </p>
          </div>
          <button onClick={onClose} className="text-slate-400 font-bold text-lg leading-none" aria-label={ar ? 'إغلاق' : 'Close'}>✕</button>
        </div>

        <div className="px-5 py-3 space-y-3 text-xs">
          <div className="flex flex-wrap gap-2 items-center">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-4 h-4 absolute top-1/2 -translate-y-1/2 start-3 text-slate-400" />
              <input
                value={search}
                onChange={(e) => { setSearch(e.target.value); setPage(1); }}
                placeholder={ar ? 'ابحث باسم الموظف...' : 'Search by employee name...'}
                className="w-full ps-9 pe-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
              />
            </div>
            <button type="button" onClick={selectVisible} className="px-3 py-2 rounded-lg border font-bold">
              {ar ? 'تحديد الظاهر' : 'Select visible'}
            </button>
            <button type="button" onClick={clearAll} className="px-3 py-2 rounded-lg border border-rose-200 dark:border-rose-900 text-rose-600 font-bold">
              {ar ? 'مسح الكل' : 'Clear all'}
            </button>
          </div>

          {loading ? (
            <div className="py-10 text-center text-slate-500">{ar ? 'جارٍ تحميل الموظفين...' : 'Loading employees...'}</div>
          ) : error ? (
            <div className="p-3 rounded-xl bg-rose-50 text-rose-700 font-semibold text-center">{error}</div>
          ) : filtered.length === 0 ? (
            <div className="py-8 text-center text-slate-500 font-semibold">{ar ? 'لا يوجد موظف مطابق للبحث' : 'No employee matches the search'}</div>
          ) : (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {slice.map((r) => {
                  const selected = draft.has(r.id);
                  return (
                    <button
                      key={r.id}
                      type="button"
                      onClick={() => toggle(r.id)}
                      className={`p-3 rounded-xl border text-start flex items-center justify-between gap-2 ${selected ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950/40 ring-1 ring-indigo-500' : 'border-slate-200 dark:border-slate-700'}`}
                    >
                      <span className="min-w-0">
                        <span className="block font-extrabold text-sm truncate">{r.name}</span>
                        <span className="block text-[11px] text-slate-500 mt-0.5">{roleLabel(r.role_code)}{r.username ? ` • ${r.username}` : ''}</span>
                      </span>
                      <span className={`shrink-0 px-2 py-0.5 rounded-full font-bold flex items-center gap-1 ${selected ? 'bg-indigo-600 text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-500'}`}>
                        {selected && <Check className="w-3 h-3" />}
                        {selected ? (ar ? 'محدد' : 'Selected') : (ar ? 'غير محدد' : 'Not selected')}
                      </span>
                    </button>
                  );
                })}
              </div>
              {pages > 1 && (
                <div className="flex items-center justify-center gap-1" dir="ltr">
                  {Array.from({ length: pages }, (_, i) => i + 1).map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => setPage(p)}
                      className={`w-6 h-6 rounded-md text-[11px] font-bold ${p === safePage ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900' : 'border border-slate-300 dark:border-slate-700'}`}
                    >
                      {p}
                    </button>
                  ))}
                </div>
              )}
            </>
          )}

          <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-200 dark:border-slate-800">
            <span className="text-slate-500 font-semibold">
              {draft.size === 0
                ? (ar ? 'لم يُحدد أحد — سيُعرض الكل' : 'Nobody selected — everyone will be shown')
                : (ar ? `تم تحديد ${draft.size} موظف` : `${draft.size} employee(s) selected`)}
            </span>
            <div className="flex gap-2">
              <button type="button" onClick={onClose} className="px-4 py-2 rounded-lg border font-bold flex items-center gap-1">
                <X className="w-3.5 h-3.5" /> {ar ? 'إغلاق' : 'Close'}
              </button>
              <button
                type="button"
                onClick={() => onApply(Array.from(draft))}
                className="px-4 py-2 rounded-lg bg-indigo-600 text-white font-bold"
              >
                {ar ? 'تطبيق الفلتر' : 'Apply filter'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
