import React, { useEffect, useState } from 'react';
import { AlertTriangle, BedDouble, X } from 'lucide-react';
import type { HotelProperty, Lang, RouteKey } from '../types';
import { apiFetch } from '../lib/api';
import type { BoardData, FrontDeskStay, HandoverRow } from './frontdesk/types';
import KpiStrip from './frontdesk/KpiStrip';
import MoneyStrip from './frontdesk/MoneyStrip';
import { WorkLists, type SectionKind } from './frontdesk/WorkLists';
import { ExceptionsPanel } from './frontdesk/ExceptionsPanel';
import { HandoverPanel, type HandoverSubmitData } from './frontdesk/HandoverPanel';
import { ExchangeModal } from './frontdesk/ExchangeModal';

// Professional Reception Dashboard — no-scroll layout (content budget
// ~641px at 1366x768, same as CashPage):
//   Row 1  header ~32px   Row 2  KpiStrip ~66px   Row 3  MoneyStrip ~71px
//   (+ one compact FX warning chip when a currency has no stored rate)
//   Row 4  flex-1: tabbed work lists (ONE section, 5 rows/page, rows
//   stretch to fill) | right column ~360px: Exceptions + Handover.
// The five work-list sections can never all show at once in this
// budget, so they live in tabs (same pattern as the app's open-pages
// tabs bar). Below lg the page may scroll (standard mobile behaviour).
export const FrontDeskPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number; onNavigate?: (route: RouteKey) => void }> = ({ lang, property, refreshSignal, onNavigate }) => {
  const ar = lang === 'ar';
  const [board, setBoard] = useState<BoardData | null>(null);
  const [handovers, setHandovers] = useState<HandoverRow[]>([]);
  const [boxes, setBoxes] = useState<Array<{ id: number; name_ar: string }>>([]);
  const [cashBoxId, setCashBoxId] = useState<number>(2);
  const [msg, setMsg] = useState('');
  const [search, setSearch] = useState('');
  const [activeTab, setActiveTab] = useState<SectionKind>('arrival');
  const [exchangeOpen, setExchangeOpen] = useState(false);

  const load = async () => {
    const [b, h, cb] = await Promise.all([
      apiFetch<BoardData>('/api/frontdesk/board'),
      apiFetch<{ handovers: HandoverRow[] }>('/api/frontdesk/handovers'),
      apiFetch<{ boxes: typeof boxes }>('/api/cash/boxes').catch(() => ({ boxes: [] }))
    ]);
    setBoard(b);
    setHandovers(h.handovers);
    setBoxes(cb.boxes || []);
    if (cb.boxes?.[0]) setCashBoxId(cb.boxes[0].id);
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const act = async (stayId: number, action: 'check-in' | 'check-out') => {
    setMsg('');
    try {
      await apiFetch(`/api/reservations/stays/${stayId}/${action}`, { method: 'POST', idempotent: true, body: '{}' });
      setMsg(`${action} OK`);
      load();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };

  const submitHandover = async (data: HandoverSubmitData) => {
    setMsg('');
    try {
      await apiFetch('/api/frontdesk/handovers', {
        method: 'POST',
        body: JSON.stringify({ shiftName: data.shiftName, cashBoxId: data.cashBoxId, countedCash: data.countedCash, notes: data.notes })
      });
      load();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };

  if (!board) return <div className="h-full p-4 text-xs text-slate-500">Loading...</div>;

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
            st.booking_number.toLowerCase().includes(q)
        );

  // Currencies whose totals could NOT be converted to base (no stored
  // FX rate) — excluded from every total, never added 1:1. One chip
  // lists them all; empty when every currency converted cleanly.
  const fxCurrencies = [
    ...new Set([
      ...(board.collectedFxUnconvertedCurrencies ?? []),
      ...(board.pendingFxUnconvertedCurrencies ?? []),
      ...(board.receivablesFxUnconvertedCurrencies ?? [])
    ])
  ];

  const tabs: Array<{ key: SectionKind; label: string; count: number }> = [
    { key: 'arrival', label: ar ? 'الوصول' : 'Arrivals', count: filterStays(board.arrivals).length },
    { key: 'departure', label: ar ? 'المغادرة' : 'Departures', count: filterStays(board.departures).length },
    { key: 'inhouse', label: ar ? 'المقيمون' : 'In-House', count: filterStays(board.inHouse).length },
    { key: 'overdue', label: ar ? 'متأخرة' : 'Overdue', count: filterStays(board.overdue).length },
    { key: 'tomorrow', label: ar ? 'وصول الغد' : "Tomorrow's Arrivals", count: filterStays(board.tomorrowArrivals).length }
  ];

  return (
    <div className="relative h-full flex flex-col gap-2 overflow-x-hidden overflow-y-auto lg:overflow-hidden">
      {/* Row 1 — header */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-extrabold">{ar ? `لوحة الاستقبال (${board.today})` : `Front Desk Operations (${board.today})`}</h2>
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={ar ? 'بحث برقم الغرفة، النزيل، الهاتف، الحجز...' : 'Search room, guest, phone, booking...'}
            className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs w-72"
          />
          <button
            type="button"
            onClick={() => setExchangeOpen(true)}
            className="px-3 py-1.5 rounded-lg text-sm font-extrabold text-slate-950 whitespace-nowrap shrink-0"
            style={{ background: '#c9a227' }}
          >
            {ar ? '💱 تحويل عملة / صرافة' : '💱 Currency Exchange'}
          </button>
        </div>
      </div>

      {/* Row 2 — KPIs */}
      <div className="shrink-0">
        <KpiStrip kpis={board.kpis} baseCurrency={board.baseCurrency} lang={lang} hk={board.housekeeping} />
      </div>

      {/* Housekeeping blocking strip (migration 029): arrivals today whose
          room is not ready — top 3, tap to open the housekeeping board.
          When nothing blocks, a calm green line instead of an empty box. */}
      {board.housekeeping && (
        <button
          type="button"
          onClick={() => onNavigate?.('housekeeping')}
          className={`shrink-0 flex items-center gap-2 rounded-lg border px-2.5 py-1 text-[11px] font-bold text-start ${
            board.housekeeping.blockingArrivals > 0
              ? 'border-rose-300 bg-rose-50 text-rose-700 dark:border-rose-700 dark:bg-rose-950/40 dark:text-rose-300'
              : 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300'
          }`}
        >
          <BedDouble className="h-3.5 w-3.5 shrink-0" />
          {board.housekeeping.blockingArrivals > 0 ? (
            <span className="truncate">
              {ar ? `⚠ وصول محظور (${board.housekeeping.blockingArrivals}): ` : `⚠ Blocking arrivals (${board.housekeeping.blockingArrivals}): `}
              {board.housekeeping.blockingList.map((b) => `#${b.room_number} ${b.guest_name}${b.assigned_name ? ` (${b.assigned_name})` : ''}`).join(' • ')}
              {ar ? ' — اضغط لفتح النظافة' : ' — tap to open housekeeping'}
            </span>
          ) : (
            <span>{ar ? '✓ كل غرف الوصول جاهزة' : '✓ All arrival rooms are ready'}</span>
          )}
          {board.housekeeping.slaDueNow > 0 && (
            <span className="shrink-0 ms-auto">{ar ? `مستحقة الآن: ${board.housekeeping.slaDueNow}` : `SLA due: ${board.housekeeping.slaDueNow}`}</span>
          )}
        </button>
      )}

      {/* Row 3 — money strip + FX warning chip when needed */}
      <div className="shrink-0">
        <MoneyStrip byMethod={board.collectedByMethod} kpis={board.kpis} baseCurrency={board.baseCurrency} lang={lang} />
      </div>
      {fxCurrencies.length > 0 && (
        <div className="shrink-0 flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] font-bold text-amber-800 dark:border-amber-600 dark:bg-amber-950/40 dark:text-amber-300">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>
            {ar
              ? `⚠ عملات بلا سعر صرف مخزّن: ${fxCurrencies.join(', ')} — إجمالياتها غير محسوبة`
              : `⚠ Currencies with no stored FX rate: ${fxCurrencies.join(', ')} — their totals are excluded`}
          </span>
        </div>
      )}

      {/* Row 4 — tabbed work lists | exceptions + handover */}
      <div className="flex min-h-0 flex-1 flex-col gap-2 lg:flex-row">
        {/* LEFT — tabbed work lists */}
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex shrink-0 flex-wrap items-end gap-1" role="tablist">
            {tabs.map((t) => {
              const active = activeTab === t.key;
              return (
                <button
                  key={t.key}
                  role="tab"
                  aria-selected={active}
                  onClick={() => setActiveTab(t.key)}
                  className={`flex cursor-pointer items-center gap-1.5 rounded-t-lg px-3 py-1.5 text-xs font-bold border-b-2 whitespace-nowrap ${
                    active
                      ? 'bg-[#0d2a45]/5 dark:bg-amber-950/30 text-[#0d2a45] dark:text-amber-300 border-[#c9a227] dark:border-amber-400'
                      : 'text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 border-transparent'
                  }`}
                >
                  <span>{t.label}</span>
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[10px] font-extrabold ${
                      active ? 'bg-[#c9a227] text-slate-950' : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {t.count}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="min-h-0 flex-1">
            <WorkLists
              key={activeTab}
              arrivals={board.arrivals}
              departures={board.departures}
              inHouse={board.inHouse}
              overdue={board.overdue}
              tomorrowArrivals={board.tomorrowArrivals}
              search={search}
              lang={lang}
              onAction={act}
              onlySection={activeTab}
              perPage={5}
            />
          </div>
        </div>

        {/* RIGHT — exceptions + handover */}
        <div className="flex w-full shrink-0 flex-col gap-2 lg:w-[360px]">
          <ExceptionsPanel
            checkedOut={board.checkedOutWithBalance}
            pendingApprovalsCount={board.pendingApprovalsCount}
            pendingAmount={board.kpis.pendingAmount}
            overdueCount={board.overdue.length}
            baseCurrency={board.baseCurrency}
            lang={lang}
          />
          <HandoverPanel
            handovers={handovers}
            boxes={boxes}
            defaultCashBoxId={cashBoxId}
            lang={lang}
            onSubmit={submitHandover}
          />
        </div>
      </div>

      {/* Transient message — floating pill so it never steals vertical
          budget from the no-scroll layout. */}
      {msg && (
        <div className="absolute top-2 left-1/2 z-30 -translate-x-1/2 flex items-center gap-2 rounded-full bg-slate-900 px-3 py-1.5 text-xs font-bold text-white shadow-lg dark:bg-amber-500 dark:text-slate-950">
          <span>{msg}</span>
          <button onClick={() => setMsg('')} className="cursor-pointer rounded-full p-0.5 hover:bg-white/20" aria-label={ar ? 'إغلاق' : 'Dismiss'}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Guest currency exchange (الصرافة) — reloads the board on success
          so drawer-affecting exchanges show up immediately. */}
      {exchangeOpen && (
        <ExchangeModal
          lang={lang}
          property={property}
          inHouse={board.inHouse}
          onClose={() => setExchangeOpen(false)}
          onDone={load}
        />
      )}
    </div>
  );
};
