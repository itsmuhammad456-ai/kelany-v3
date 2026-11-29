import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { Lang } from '../types';

/**
 * Items per page that adapts to the device: fewer cards on small screens
 * so a page still fits without clipping (mobile < 640px, tablet < 1024px,
 * desktop otherwise — the same breakpoints as the Tailwind grid).
 */
export function useViewportPerPage(desktop: number, tablet: number, mobile: number): number {
  const pick = () => {
    if (typeof window === 'undefined') return desktop;
    const w = window.innerWidth;
    if (w < 640) return mobile;
    if (w < 1024) return tablet;
    return desktop;
  };
  const [perPage, setPerPage] = useState(pick);
  useEffect(() => {
    const onResize = () => setPerPage(pick());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return perPage;
}

/**
 * Pagination system — the house rule for every list in the system:
 * no scrolling, numbered pages + easy filters, a fixed number of items
 * per page. Use `usePagination` for the page state (it resets to page 1
 * whenever `resetKey` changes, e.g. when a filter changes) and render
 * the `Pagination` bar under the list.
 */
export function usePagination(totalItems: number, perPage: number, resetKey: unknown) {
  const [page, setPage] = useState(1);
  const totalPages = Math.max(1, Math.ceil(totalItems / perPage));
  const safePage = Math.min(Math.max(1, page), totalPages);
  useEffect(() => {
    setPage(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey]);
  return { page: safePage, setPage, totalPages };
}

export function paginate<T>(items: T[], page: number, perPage: number): T[] {
  return items.slice((page - 1) * perPage, page * perPage);
}

function pageWindow(page: number, totalPages: number): Array<number | '…'> {
  if (totalPages <= 7) return Array.from({ length: totalPages }, (_, i) => i + 1);
  const out: Array<number | '…'> = [1];
  const lo = Math.max(2, page - 1);
  const hi = Math.min(totalPages - 1, page + 1);
  if (lo > 2) out.push('…');
  for (let p = lo; p <= hi; p++) out.push(p);
  if (hi < totalPages - 1) out.push('…');
  out.push(totalPages);
  return out;
}

export const Pagination: React.FC<{
  page: number;
  totalPages: number;
  onPage: (p: number) => void;
  total: number;
  perPage: number;
  lang: Lang;
}> = ({ page, totalPages, onPage, total, perPage, lang }) => {
  const ar = lang === 'ar';
  if (total === 0) return null;
  const from = (page - 1) * perPage + 1;
  const to = Math.min(total, page * perPage);
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 text-xs">
      <div className="text-slate-500 font-semibold">
        {ar ? `عرض ${from}–${to} من ${total}` : `Showing ${from}–${to} of ${total}`}
      </div>
      <div className="flex items-center gap-1" dir="ltr">
        <button
          onClick={() => onPage(page - 1)}
          disabled={page <= 1}
          className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-900 font-bold disabled:opacity-40 flex items-center gap-0.5"
          aria-label={ar ? 'السابق' : 'Previous'}
        >
          <ChevronLeft className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">{ar ? 'السابق' : 'Prev'}</span>
        </button>
        {pageWindow(page, totalPages).map((p, i) =>
          p === '…' ? (
            <span key={`gap-${i}`} className="px-1 text-slate-400 font-bold">…</span>
          ) : (
            <button
              key={p}
              onClick={() => onPage(p)}
              className={`min-w-8 px-2 py-1.5 rounded-lg border font-bold ${
                p === page
                  ? 'bg-amber-500 text-slate-950 border-amber-500'
                  : 'bg-white dark:bg-slate-900 hover:border-amber-400'
              }`}
            >
              {p}
            </button>
          )
        )}
        <button
          onClick={() => onPage(page + 1)}
          disabled={page >= totalPages}
          className="px-2 py-1.5 rounded-lg border bg-white dark:bg-slate-900 font-bold disabled:opacity-40 flex items-center gap-0.5"
          aria-label={ar ? 'التالي' : 'Next'}
        >
          <span className="hidden sm:inline">{ar ? 'التالي' : 'Next'}</span>
          <ChevronRight className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
};
