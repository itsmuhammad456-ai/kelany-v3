import React, { useEffect, useState } from 'react';
import { AlertTriangle, FileText, LogIn, LogOut, StickyNote, X } from 'lucide-react';
import type { Lang } from '../../types';
import { fmtMoney } from '../../i18n';
import { Pagination, paginate, usePagination } from '../../components/Pagination';
import { ATTENTION_REASON_META, attentionNoteText } from '../../lib/needsAttention';
import type { FrontDeskStay } from './types';

export interface WorkListsProps {
  arrivals: FrontDeskStay[];
  departures: FrontDeskStay[];
  inHouse: FrontDeskStay[];
  overdue: FrontDeskStay[];
  tomorrowArrivals: FrontDeskStay[];
  // "يحتاج انتباه" (program item 14): pre-derived, de-duplicated stays
  // with attention_reasons attached (see src/lib/needsAttention.ts).
  // Optional so older callers keep working.
  attention?: FrontDeskStay[];
  search: string;
  lang: Lang;
  onAction: (stayId: number, action: 'check-in' | 'check-out') => void;
  onStayClick?: (stay: FrontDeskStay) => void;
  // Single-section (tab) mode: render only this section, stretched to
  // fill its container, with its own pagination. When unset, the
  // classic five-section grid renders. Keeps the detail popup.
  onlySection?: SectionKind;
  perPage?: number;
}

const PER_PAGE = 4;

type SectionAction = 'check-in' | 'check-out' | null;
export type SectionKind = 'arrival' | 'departure' | 'inhouse' | 'overdue' | 'tomorrow' | 'attention';

export const WorkLists: React.FC<WorkListsProps> = ({
  arrivals,
  departures,
  inHouse,
  overdue,
  tomorrowArrivals,
  attention = [],
  search,
  lang,
  onAction,
  onStayClick,
  onlySection,
  perPage = PER_PAGE,
}) => {
  const ar = lang === 'ar';
  const [selected, setSelected] = useState<{ stay: FrontDeskStay; action: SectionAction } | null>(null);

  // Close the detail popup with Escape.
  useEffect(() => {
    if (!selected) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelected(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected]);

  const q = search.trim().toLowerCase();
  const filterStays = (list: FrontDeskStay[]) =>
    !q
      ? list
      : list.filter(
          (st) =>
            st.room_number.toLowerCase().includes(q) ||
            (st.full_name_ar || '').toLowerCase().includes(q) ||
            (st.full_name || '').toLowerCase().includes(q) ||
            (st.phone || '').toLowerCase().includes(q) ||
            st.booking_number.toLowerCase().includes(q) ||
            // Attention rows only: the note text itself is searchable,
            // so the receptionist can find "سرير إضافي" by typing it.
            (st.attention_reasons ? attentionNoteText(st).toLowerCase().includes(q) : false)
        );

  const openStay = (stay: FrontDeskStay, action: SectionAction) => {
    setSelected({ stay, action });
    onStayClick?.(stay);
  };

  const runAction = (stayId: number, action: 'check-in' | 'check-out') => {
    onAction(stayId, action);
    setSelected(null);
  };

  const guestName = (st: FrontDeskStay) => st.full_name_ar || st.full_name;
  const currencyOf = (st: FrontDeskStay) => st.balance_currency || 'EGP';

  /** Balance-due chip. Rendered from props only — never computed client-side.
      Guest view: the board sends guest_due (pending counts as collected);
      balance_due stays the official figure and is never shown as the
      guest's remaining. A guest covered by pending only gets an amber
      "awaiting confirmation" chip, never a red due chip. */
  const BalanceChip: React.FC<{ stay: FrontDeskStay; kind: SectionKind }> = ({ stay, kind }) => {
    const due = stay.guest_due ?? stay.balance_due ?? 0;
    const pending = stay.pending_amount ?? 0;
    if (due > 0) {
      const label = ar
        ? `متبقٍ ${fmtMoney(due, currencyOf(stay))}`
        : `Due ${fmtMoney(due, currencyOf(stay))}`;
      if (kind === 'departure') {
        // Prominent: a guest must not leave with an unpaid balance unnoticed.
        return (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-rose-600 px-2 py-1 text-[11px] font-extrabold text-white dark:bg-rose-500">
            <AlertTriangle className="h-3.5 w-3.5" />
            {label}
          </span>
        );
      }
      return (
        <span className="inline-flex shrink-0 items-center rounded-md bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
          {label}
        </span>
      );
    }
    // Fully paid — shown only on departure rows. Pending-only cover is
    // amber, not green: the money was collected but not yet confirmed.
    if (kind === 'departure') {
      if (pending > 0) {
        return (
          <span className="inline-flex shrink-0 items-center rounded-md bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
            {ar ? 'بانتظار التأكيد' : 'Awaiting confirmation'}
          </span>
        );
      }
      return (
        <span className="inline-flex shrink-0 items-center rounded-md bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300">
          {ar ? 'مدفوع' : 'Paid'}
        </span>
      );
    }
    if (pending > 0) {
      return (
        <span className="inline-flex shrink-0 items-center rounded-md bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
          {ar ? 'بانتظار التأكيد' : 'Awaiting confirmation'}
        </span>
      );
    }
    return null;
  };

  /** Reason chips for "يحتاج انتباه" rows: the note / guest-file reasons.
      The balance reason is NOT a chip here — the BalanceChip next to it
      already shows "متبقٍ X", which IS the reason with its amount. */
  const ReasonChips: React.FC<{ stay: FrontDeskStay }> = ({ stay }) => {
    const reasons = stay.attention_reasons ?? [];
    return (
      <>
        {reasons.includes('note') && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
            <FileText className="h-3 w-3" />
            {ar ? ATTENTION_REASON_META.note.labelAr : ATTENTION_REASON_META.note.labelEn}
          </span>
        )}
        {reasons.includes('guest_note') && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-sky-100 px-1.5 py-0.5 text-[10px] font-bold text-sky-800 dark:bg-sky-500/20 dark:text-sky-300">
            <StickyNote className="h-3 w-3" />
            {ar ? ATTENTION_REASON_META.guest_note.labelAr : ATTENTION_REASON_META.guest_note.labelEn}
          </span>
        )}
      </>
    );
  };

  const ActionButton: React.FC<{ stay: FrontDeskStay; action: 'check-in' | 'check-out' }> = ({
    stay,
    action,
  }) => (
    <button
      onClick={(e) => {
        e.stopPropagation();
        // Blacklist (migration 049): a blacklisted guest's check-in
        // must go through the confirm modal with the red warning —
        // never posted straight from the row button.
        if (action === 'check-in' && stay.is_blacklisted) {
          openStay(stay, 'check-in');
          return;
        }
        runAction(stay.id, action);
      }}
      className={`flex shrink-0 cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1 font-bold text-white ${
        action === 'check-in' ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-blue-600 hover:bg-blue-700'
      }`}
    >
      {action === 'check-in' ? <LogIn className="h-3.5 w-3.5" /> : <LogOut className="h-3.5 w-3.5" />}
      {action === 'check-in' ? (ar ? 'وصول' : 'Check-in') : ar ? 'مغادرة' : 'Check-out'}
    </button>
  );

  const Section: React.FC<{
    title: string;
    items: FrontDeskStay[];
    kind: SectionKind;
    action?: 'check-in' | 'check-out';
    muted?: boolean;
    spanFull?: boolean;
    // Tab mode: the section fills the panel height, but rows keep
    // their natural height — the pagination pins to the bottom
    // (a single stretched row looked like a bug: one tall band
    // with its text floating in the middle).
    stretch?: boolean;
  }> = ({ title, items, kind, action, muted, spanFull, stretch }) => {
    const filtered = filterStays(items);
    const { page, setPage, totalPages } = usePagination(filtered.length, perPage, search);
    const pageItems = paginate(filtered, page, perPage);
    return (
      <div
        className={`overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 ${
          spanFull ? 'md:col-span-2' : ''
        } ${stretch ? 'flex h-full min-h-0 flex-col' : ''}`}
      >
        <div className="flex shrink-0 justify-between border-b border-slate-200 px-4 py-2.5 text-xs font-bold dark:border-slate-800">
          <span>{title}</span>
          <span className="rounded-full bg-slate-100 px-2 py-0.5 dark:bg-slate-800">{filtered.length}</span>
        </div>
        <div className={`divide-y divide-slate-100 dark:divide-slate-800 ${stretch ? 'flex min-h-0 flex-1 flex-col' : ''}`}>
          {filtered.length === 0 ? (
            <div className={`text-center text-xs text-slate-500 dark:text-slate-400 ${stretch ? 'flex flex-1 items-center justify-center' : 'p-4'}`}>
              {ar ? 'لا يوجد' : 'None'}
            </div>
          ) : (
            pageItems.map((st) => (
              <div
                key={st.id}
                onClick={() => openStay(st, action ?? null)}
                className={`flex min-h-[52px] cursor-pointer items-center justify-between gap-2 px-3 py-2 text-xs transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/60 ${
                  muted ? 'opacity-70' : ''
                }`}
              >
                <div className="min-w-0">
                  <div className="truncate font-bold">
                    {kind === 'arrival' && st.room_hk_status && (
                      <span
                        className={`me-1 inline-block h-2.5 w-2.5 rounded-full align-middle ${
                          st.room_hk_status === 'READY' || st.room_hk_status === 'CLEAN'
                            ? 'bg-emerald-500'
                            : st.room_hk_status === 'CLEANING'
                              ? 'bg-amber-500'
                              : st.room_hk_status === 'INSPECTED'
                                ? 'bg-sky-500'
                                : 'bg-rose-500'
                        }`}
                        title={st.room_hk_status === 'READY' || st.room_hk_status === 'CLEAN' ? (ar ? 'الغرفة جاهزة' : 'Room ready') : st.room_hk_status === 'CLEANING' ? (ar ? 'قيد التنظيف' : 'Cleaning') : st.room_hk_status === 'INSPECTED' ? (ar ? 'بانتظار الفحص' : 'Awaiting inspection') : (ar ? 'الغرفة متسخة — تعيق الوصول' : 'Room dirty — blocks arrival')}
                      />
                    )}
                    #{st.room_number} ({st.room_type_name_ar}) — {guestName(st)}
                    {st.is_blacklisted ? (
                      <span className="ms-1 rounded-full bg-red-100 px-1.5 py-0.5 text-[10px] font-extrabold text-red-700 dark:bg-red-950/60 dark:text-red-300" title={st.blacklist_reason || (ar ? 'في القائمة السوداء' : 'Blacklisted')}>
                        ⚠ {ar ? 'قائمة سوداء' : 'Blacklist'}
                      </span>
                    ) : st.vip_level && st.vip_level !== 'STANDARD' ? (
                      <span className="ms-1 rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-extrabold text-amber-800 dark:bg-amber-950/60 dark:text-amber-200" title={st.vip_reason || ''}>
                        {st.vip_level === 'VIP' ? 'VIP' : ar ? 'ذهبي' : 'Gold'}
                      </span>
                    ) : null}
                  </div>
                  <div className="truncate text-[11px] text-slate-500 dark:text-slate-400">
                    {st.booking_number} • {st.check_in_date} → {st.check_out_date}
                    {st.phone ? ` • ${st.phone}` : ''}
                  </div>
                  {kind === 'attention' && attentionNoteText(st) && (
                    <div className="truncate text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                      “{attentionNoteText(st)}”
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {kind === 'attention' && <ReasonChips stay={st} />}
                  <BalanceChip stay={st} kind={kind} />
                  {action && <ActionButton stay={st} action={action} />}
                </div>
              </div>
            ))
          )}
        </div>
        {filtered.length > 0 && (
          <div className={`shrink-0 border-t border-slate-100 px-3 pb-2 dark:border-slate-800 ${stretch ? 'mt-auto' : ''}`}>
            <Pagination
              page={page}
              totalPages={totalPages}
              onPage={setPage}
              total={filtered.length}
              perPage={perPage}
              lang={lang}
            />
          </div>
        )}
      </div>
    );
  };

  const sel = selected?.stay;
  // Guest view (board snake_case): pending counts as collected.
  const selDue = sel ? (sel.guest_due ?? sel.balance_due ?? 0) : 0;
  const selPending = sel ? (sel.pending_amount ?? 0) : 0;

  // Single-section (tab) mode: one section stretched to fill, same
  // titles/actions as the grid. The detail popup below still renders.
  const singleDef: { title: string; items: FrontDeskStay[]; kind: SectionKind; action?: 'check-in' | 'check-out'; muted?: boolean } | null =
    onlySection === 'arrival'
      ? { title: ar ? 'وصول اليوم' : "Today's Arrivals", items: arrivals, kind: 'arrival', action: 'check-in' }
      : onlySection === 'departure'
        ? { title: ar ? 'مغادرة اليوم' : "Today's Departures", items: departures, kind: 'departure', action: 'check-out' }
        : onlySection === 'inhouse'
          ? { title: ar ? 'النزلاء المقيمون حالياً' : 'In-House Guests', items: inHouse, kind: 'inhouse', action: 'check-out' }
          : onlySection === 'overdue'
            ? { title: ar ? 'حجوزات / مغادرات متأخرة' : 'Overdue / Late', items: overdue, kind: 'overdue' }
            : onlySection === 'attention'
              ? { title: ar ? 'يحتاج انتباه' : 'Needs Attention', items: attention, kind: 'attention' }
              : onlySection === 'tomorrow'
                ? { title: ar ? 'وصول الغد (معاينة)' : "Tomorrow's Arrivals (preview)", items: tomorrowArrivals, kind: 'tomorrow', muted: true }
                : null;

  return (
    <div className={onlySection ? 'h-full min-h-0' : undefined}>
      {singleDef ? (
        <Section title={singleDef.title} items={singleDef.items} kind={singleDef.kind} action={singleDef.action} muted={singleDef.muted} stretch />
      ) : (
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <Section
          title={ar ? 'وصول اليوم' : "Today's Arrivals"}
          items={arrivals}
          kind="arrival"
          action="check-in"
        />
        <Section
          title={ar ? 'مغادرة اليوم' : "Today's Departures"}
          items={departures}
          kind="departure"
          action="check-out"
        />
        <Section
          title={ar ? 'النزلاء المقيمون حالياً' : 'In-House Guests'}
          items={inHouse}
          kind="inhouse"
          action="check-out"
        />
        <Section
          title={ar ? 'حجوزات / مغادرات متأخرة' : 'Overdue / Late'}
          items={overdue}
          kind="overdue"
        />
        <Section
          title={ar ? 'وصول الغد (معاينة)' : "Tomorrow's Arrivals (preview)"}
          items={tomorrowArrivals}
          kind="tomorrow"
          muted
          spanFull
        />
      </div>
      )}

      {/* Detail popup */}
      {sel && selected && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
          onClick={() => setSelected(null)}
        >
          <div
            className="max-h-[90dvh] w-full max-w-lg overflow-y-auto rounded-2xl border border-slate-200 bg-white shadow-xl dark:border-slate-700 dark:bg-slate-900"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-800">
              <div className="text-sm font-extrabold">
                {ar ? 'تفاصيل الإقامة' : 'Stay Details'} • {sel.booking_number}
              </div>
              <button
                onClick={() => setSelected(null)}
                className="cursor-pointer rounded-lg p-1 text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
                aria-label={ar ? 'إغلاق' : 'Close'}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 p-4 text-xs">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="text-base font-extrabold">{guestName(sel)}</div>
                  {sel.phone && (
                    <div className="mt-0.5 text-slate-500 dark:text-slate-400" dir="ltr">
                      {sel.phone}
                    </div>
                  )}
                </div>
                <span className="shrink-0 rounded-full bg-slate-100 px-2 py-1 font-bold dark:bg-slate-800">
                  {sel.status}
                </span>
              </div>
              {/* Blacklist warning (migration 049): shown BEFORE any
                  check-in confirm — a warning only; the decision stays
                  human, the confirm button below says so. */}
              {sel.is_blacklisted ? (
                <div className="rounded-xl border border-red-300 bg-red-50 p-3 dark:border-red-700 dark:bg-red-950/50">
                  <div className="font-extrabold text-red-800 dark:text-red-200">
                    ⚠ {ar ? 'تحذير: هذا الضيف في القائمة السوداء' : 'Warning: this guest is blacklisted'}
                  </div>
                  <p className="mt-1 text-red-700 dark:text-red-300">
                    {ar ? 'السبب: ' : 'Reason: '}{sel.blacklist_reason || (ar ? 'بدون سبب مسجل — راجع المدير' : 'No reason on file — check with the manager')}
                  </p>
                </div>
              ) : null}
              {sel.vip_level && sel.vip_level !== 'STANDARD' ? (
                <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 dark:border-amber-700 dark:bg-amber-950/40">
                  <div className="font-extrabold text-amber-800 dark:text-amber-300">
                    {sel.vip_level === 'VIP' ? 'VIP' : ar ? 'ذهبي' : 'Gold'}
                    {sel.vip_reason ? ` — ${sel.vip_reason}` : ''}
                  </div>
                </div>
              ) : null}
              <div className="grid grid-cols-2 gap-2">
                <div className="rounded-lg bg-slate-50 p-2.5 dark:bg-slate-800/70">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    {ar ? 'الغرفة' : 'Room'}
                  </div>
                  <div className="mt-0.5 font-bold">
                    #{sel.room_number} ({sel.room_type_name_ar})
                  </div>
                </div>
                <div className="rounded-lg bg-slate-50 p-2.5 dark:bg-slate-800/70">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    {ar ? 'رقم الحجز' : 'Booking'}
                  </div>
                  <div className="mt-0.5 font-bold">{sel.booking_number}</div>
                </div>
                <div className="rounded-lg bg-slate-50 p-2.5 dark:bg-slate-800/70">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    {ar ? 'تاريخ الوصول' : 'Check-in'}
                  </div>
                  <div className="mt-0.5 font-bold">{sel.check_in_date}</div>
                </div>
                <div className="rounded-lg bg-slate-50 p-2.5 dark:bg-slate-800/70">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    {ar ? 'تاريخ المغادرة' : 'Check-out'}
                  </div>
                  <div className="mt-0.5 font-bold">{sel.check_out_date}</div>
                </div>
              </div>
              <div
                className={`rounded-xl p-3 text-center ${
                  selDue > 0
                    ? 'bg-rose-50 dark:bg-rose-500/10'
                    : 'bg-emerald-50 dark:bg-emerald-500/10'
                }`}
              >
                <div className="text-[11px] font-bold text-slate-500 dark:text-slate-400">
                  {ar ? 'المبلغ المتبقي' : 'Balance due'}
                </div>
                <div
                  className={`mt-1 text-xl font-extrabold ${
                    selDue > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'
                  }`}
                >
                  {selDue > 0
                    ? fmtMoney(selDue, currencyOf(sel))
                    : selPending > 0
                      ? fmtMoney(selPending, currencyOf(sel))
                      : ar
                        ? 'مدفوع بالكامل'
                        : 'Fully paid'}
                </div>
                {selDue <= 0 && selPending > 0 && (
                  <div className="mt-1 text-[11px] font-bold text-amber-600 dark:text-amber-400">
                    {ar ? 'معلّق — تم التحصيل، بانتظار التأكيد' : 'Pending — collected, awaiting confirmation'}
                  </div>
                )}
              </div>
              {/* "يحتاج انتباه" (item 14): the reason's content, on the
                  card the row links to — the booking note verbatim, and
                  a pointer to the guest file when the reason is a
                  guest-file note. */}
              {attentionNoteText(sel) && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 dark:border-amber-700 dark:bg-amber-950/40">
                  <div className="flex items-center gap-1.5 font-bold text-amber-800 dark:text-amber-300">
                    <FileText className="h-3.5 w-3.5" />
                    {ar ? 'الطلبات الخاصة والملاحظات' : 'Special Requests & Notes'}
                  </div>
                  <p className="mt-1 whitespace-pre-wrap text-slate-700 dark:text-slate-300">
                    {attentionNoteText(sel)}
                  </p>
                </div>
              )}
              {sel.has_guest_note === 1 || sel.has_guest_note === true ? (
                <div className="rounded-xl border border-sky-200 bg-sky-50 p-3 text-sky-800 dark:border-sky-700 dark:bg-sky-950/40 dark:text-sky-300">
                  <div className="flex items-center gap-1.5 font-bold">
                    <StickyNote className="h-3.5 w-3.5" />
                    {ar ? 'يوجد ملاحظة على ملف النزيل — راجع صفحة النزلاء' : 'There is a note on the guest file — see the Guests page'}
                  </div>
                </div>
              ) : null}
              {selected.action && (
                <button
                  onClick={() => runAction(sel.id, selected.action as 'check-in' | 'check-out')}
                  className={`flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl px-4 py-2.5 text-sm font-bold text-white ${
                    selected.action === 'check-in'
                      ? 'bg-emerald-600 hover:bg-emerald-700'
                      : 'bg-blue-600 hover:bg-blue-700'
                  }`}
                >
                  {selected.action === 'check-in' ? (
                    <LogIn className="h-4 w-4" />
                  ) : (
                    <LogOut className="h-4 w-4" />
                  )}
                  {selected.action === 'check-in'
                    ? sel.is_blacklisted
                      ? ar
                        ? 'تسجيل الوصول رغم التحذير'
                        : 'Check in despite warning'
                      : ar
                        ? 'تسجيل الوصول'
                        : 'Check-in'
                    : ar
                      ? 'تسجيل المغادرة'
                      : 'Check-out'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default WorkLists;
