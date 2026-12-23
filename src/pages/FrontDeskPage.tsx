import React, { useEffect, useMemo, useState } from 'react';
import { HelpTip } from '../components/HelpTip';
import { HELP } from '../lib/helpTexts';
import { AlertTriangle, BedDouble, BellRing, X } from 'lucide-react';
import type { HotelProperty, Lang, RouteKey, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import type { BoardData, FrontDeskStay } from './frontdesk/types';
import KpiStrip from './frontdesk/KpiStrip';
import MoneyStrip from './frontdesk/MoneyStrip';
import { WorkLists, type SectionKind } from './frontdesk/WorkLists';
import { ExceptionsPanel } from './frontdesk/ExceptionsPanel';
import { ExchangeModal } from './frontdesk/ExchangeModal';
import { CollectionReminderWindow } from '../components/reservations/CollectionReminderWindow';
import { CollectionListModal } from '../components/reservations/CollectionListModal';
import { HandoverTodayModal } from './frontdesk/HandoverTodayModal';
import { ShiftHandoverModal } from './frontdesk/ShiftHandoverModal';
import { CollectionsMonitor } from '../components/reservations/CollectionsMonitor';
import type { CollectionsToday } from '../lib/collections';
import { buildNeedsAttention } from '../lib/needsAttention';
import { errMessage } from '../lib/errors';

// Professional Reception Dashboard — no-scroll layout (content budget
// ~641px at 1366x768, same as CashPage):
//   Row 1  header ~32px   Row 2  KpiStrip ~66px   Row 3  MoneyStrip ~71px
//   (+ one compact FX warning chip when a currency has no stored rate)
//   Row 4  flex-1: tabbed work lists (ONE section, 5 rows/page, rows
//   stretch to fill) | right column ~360px: Exceptions + shift strip.
// The five work-list sections can never all show at once in this
// budget, so they live in tabs (same pattern as the app's open-pages
// tabs bar). Below lg the page may scroll (standard mobile behaviour).
export const FrontDeskPage: React.FC<{ lang: Lang; user: UserSession; property: HotelProperty | null; refreshSignal: number; onNavigate?: (route: RouteKey) => void }> = ({ lang, user, property, refreshSignal, onNavigate }) => {
  const ar = lang === 'ar';
  const [board, setBoard] = useState<BoardData | null>(null);
  const [loadError, setLoadError] = useState('');
  const [cachedAt, setCachedAt] = useState<number | null>(null);
  const [msg, setMsg] = useState('');
  const [search, setSearch] = useState('');
  const [activeTab, setActiveTab] = useState<SectionKind | 'collections'>('arrival');
  const [exchangeOpen, setExchangeOpen] = useState(false);
  // Daily collections (migration 034): quiet badge count for the header
  // + the reminder window / openable list. Manager-only follow-ups are
  // gated by role (HOTEL_MANAGER / SYSTEM_ADMIN / FRONT_DESK_MANAGER).
  const isManager = ['HOTEL_MANAGER', 'SYSTEM_ADMIN', 'FRONT_DESK_MANAGER'].includes(user.roleCode);
  const [collections, setCollections] = useState<CollectionsToday | null>(null);
  const [listOpen, setListOpen] = useState(false);
  // Custody handovers today (program item 18, GAP §18): the "تسليم"
  // counter in the KPI strip opens the list modal below.
  const [handoverOpen, setHandoverOpen] = useState(false);
  // FD shift (drawer → treasury): compact status line — the envelope
  // replaced the old handover panel after its first verified live
  // receive (plan §7). The shift_handovers table + endpoints stay as
  // history; only the panel usage was removed here.
  const [fdShift, setFdShift] = useState<{ id: number; number: string; name: string; status: string; pendingCount: number; pendingTotal: number } | null>(null);
  const [fullHandoverOpen, setFullHandoverOpen] = useState(false);

  const load = async () => {
    setLoadError('');
    let b: BoardData & { __cachedAt?: number };
    try {
      b = await apiFetch<BoardData & { __cachedAt?: number }>('/api/frontdesk/board');
      setCachedAt(b.__cachedAt ?? null);
    } catch (e) {
      // Never a stuck «Loading...»: Arabic error + retry.
      setLoadError(errMessage(e));
      return;
    }
    setBoard(b);
    // Daily collections (best-effort: the user may not have frontdesk.operate).
    try {
      const c = await apiFetch<CollectionsToday>('/api/collections/today');
      setCollections(c);
    } catch {
      setCollections(null);
    }
    // FD shift status (best-effort: the user may not have shifts.view).
    try {
      const cur = await apiFetch<{ shift: { id: number; shift_number: string; shift_name: string; status: string } | null }>('/api/shifts/current');
      const s = cur.shift;
      if (!s) { setFdShift(null); return; }
      try {
        const env = await apiFetch<{ operations: Array<{ status: string; direction: string; amount: number }> }>(`/api/shifts/${s.id}`);
        const pending = env.operations.filter((o) => o.status === 'PENDING');
        setFdShift({
          id: s.id,
          number: s.shift_number, name: s.shift_name, status: s.status,
          pendingCount: pending.length,
          pendingTotal: pending.reduce((sum, o) => sum + (o.direction === 'OUTBOUND' ? -Number(o.amount || 0) : Number(o.amount || 0)), 0)
        });
      } catch {
        setFdShift({ id: s.id, number: s.shift_number, name: s.shift_name, status: s.status, pendingCount: 0, pendingTotal: 0 });
      }
    } catch {
      setFdShift(null);
    }
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const [actingIds, setActingIds] = useState<Set<string>>(new Set());
  const act = async (stayId: number, action: 'check-in' | 'check-out') => {
    const guardKey = `${stayId}:${action}`;
    if (actingIds.has(guardKey)) return;
    setActingIds((prev) => new Set(prev).add(guardKey));
    setMsg('');
    try {
      await apiFetch(`/api/reservations/stays/${stayId}/${action}`, { method: 'POST', idempotent: true, body: '{}' });
      setMsg(ar ? (action === 'check-in' ? 'تم تسجيل وصول النزيل بنجاح' : 'تم تسجيل مغادرة النزيل بنجاح') : `${action} OK`);
      load();
    } catch (e) {
      setMsg(errMessage(e));
    } finally {
      setActingIds((prev) => { const next = new Set(prev); next.delete(guardKey); return next; });
    }
  };

  // "يحتاج انتباه" (program item 14, GAP §14): one unified list derived
  // live from the board's own stay lists — same single source as every
  // other tab, no extra fetch, no stored state. A stay in several lists
  // (in-house AND overdue) appears once, with all its reasons.
  // NOTE: this hook sits BEFORE the `if (!board)` early return below —
  // hooks must run in the same order on every render.
  const attention = useMemo(() => {
    if (!board) return [];
    const all = [
      ...board.arrivals,
      ...board.departures,
      ...board.inHouse,
      ...board.overdue,
      ...board.tomorrowArrivals
    ];
    return buildNeedsAttention(all).map(({ stay, reasons }) => ({
      ...stay,
      attention_reasons: reasons
    }));
  }, [board]);

  if (!board && loadError) return (
    <div className="h-full p-4 text-xs space-y-2">
      <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200 font-bold">{ar ? 'تعذّر تحميل لوحة الاستقبال — ' : 'Could not load the front desk — '}{loadError}</div>
      <button onClick={() => void load()} className="px-3 py-1.5 rounded-lg bg-slate-900 text-white font-bold">{ar ? 'إعادة المحاولة' : 'Retry'}</button>
    </div>
  );
  if (!board) return <div className="h-full p-4 text-xs text-slate-500">{ar ? 'جارٍ تحميل لوحة الاستقبال…' : 'Loading front desk…'}</div>;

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

  const tabs: Array<{ key: SectionKind | 'collections'; label: string; count: number }> = [
    { key: 'arrival', label: ar ? 'الوصول' : 'Arrivals', count: filterStays(board.arrivals).length },
    { key: 'departure', label: ar ? 'المغادرة' : 'Departures', count: filterStays(board.departures).length },
    { key: 'inhouse', label: ar ? 'المقيمون' : 'In-House', count: filterStays(board.inHouse).length },
    { key: 'overdue', label: ar ? 'متأخرة' : 'Overdue', count: filterStays(board.overdue).length },
    { key: 'attention', label: ar ? 'يحتاج انتباه' : 'Needs Attention', count: attention.length },
    { key: 'tomorrow', label: ar ? 'وصول الغد' : "Tomorrow's Arrivals", count: filterStays(board.tomorrowArrivals).length },
    { key: 'collections', label: ar ? 'التحصيل اليومي' : 'Collections', count: collections?.rows.length ?? 0 }
  ];

  return (
    <div className="relative h-full flex flex-col gap-2 overflow-x-hidden overflow-y-auto lg:overflow-hidden">
      {cachedAt && (
        <div className="shrink-0 rounded-lg bg-amber-100 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200 px-3 py-1.5 text-xs font-bold">
          {ar ? `غير متصل — دي آخر نسخة محفوظة من اللوحة (${new Date(cachedAt).toLocaleString('ar-EG')})، للاطّلاع بس ومش أرقام حية.` : `Offline — last saved board (${new Date(cachedAt).toLocaleString('en-GB')}), read-only, not live.`}
        </div>
      )}
      {/* Row 1 — header */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-extrabold">{ar ? `لوحة الاستقبال (${board.today})` : `Front Desk Operations (${board.today})`}</h2>
          <HelpTip text={HELP.frontDesk} />
        <div className="flex items-center gap-2">
          {/* Daily collections — quiet badge, opens the list on demand. */}
          {collections && collections.rows.length > 0 && (
            <button
              type="button"
              onClick={() => setListOpen(true)}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-extrabold whitespace-nowrap shrink-0 cursor-pointer ${
                collections.overdueRows.length > 0
                  ? 'bg-rose-600 text-white'
                  : 'text-slate-950'
              }`}
              style={collections.overdueRows.length > 0 ? undefined : { background: '#c9a227' }}
            >
              <BellRing className="h-3.5 w-3.5" />
              {ar ? `التحصيل اليومي | ${collections.rows.length}` : `Collections | ${collections.rows.length}`}
              {collections.overdueRows.length > 0 && (
                <span className="rounded-full bg-white/25 px-1.5 py-0.5 text-[10px]">{ar ? `${collections.overdueRows.length} متأخرة` : `${collections.overdueRows.length} overdue`}</span>
              )}
            </button>
          )}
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
        <KpiStrip
          kpis={board.kpis}
          baseCurrency={board.baseCurrency}
          lang={lang}
          hk={board.housekeeping}
          handovers={board.handoversToday}
          onHandoverClick={() => setHandoverOpen(true)}
        />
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
                      // "يحتاج انتباه" counts unread work: an amber count
                      // when non-empty so it catches the eye even inactive.
                      t.key === 'attention' && t.count > 0 && !active
                        ? 'bg-amber-500 text-white'
                        : active
                          ? 'bg-[#c9a227] text-slate-950'
                          : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {t.count}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="min-h-0 flex-1">
            {activeTab === 'collections' ? (
              <CollectionsMonitor lang={lang} baseCurrency={board.baseCurrency} refreshSignal={refreshSignal} isManager={isManager} />
            ) : (
              <WorkLists
                key={activeTab}
                arrivals={board.arrivals}
                departures={board.departures}
                inHouse={board.inHouse}
                overdue={board.overdue}
                tomorrowArrivals={board.tomorrowArrivals}
                attention={attention}
                search={search}
                lang={lang}
                onAction={act}
                onlySection={activeTab}
                perPage={5}
              />
            )}
          </div>
        </div>

        {/* RIGHT — exceptions + shift */}
        <div className="flex w-full shrink-0 flex-col gap-2 lg:w-[360px]">
          <ExceptionsPanel
            checkedOut={board.checkedOutWithBalance}
            pendingApprovalsCount={board.pendingApprovalsCount}
            pendingAmount={board.kpis.pendingAmount}
            overdueCount={board.overdue.length}
            baseCurrency={board.baseCurrency}
            lang={lang}
          />
          {/* FD shift strip — current drawer shift + one tap to the
              envelope (الورديات). The old handover panel was removed
              after the envelope's first verified live receive (§7). */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-2.5 flex items-center gap-2">
            <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${fdShift?.status === 'OPEN' ? 'bg-emerald-500 animate-pulse' : fdShift?.status === 'CLOSED' ? 'bg-amber-500' : 'bg-slate-300'}`} />
            <div className="flex-1 min-w-0">
              <div className="font-extrabold text-xs">
                {ar ? 'وردية الاستقبال' : 'Front-desk shift'}
                {fdShift ? ` — ${fdShift.name === 'MORNING' ? (ar ? 'صباحية' : 'Morning') : fdShift.name === 'EVENING' ? (ar ? 'مسائية' : 'Evening') : (ar ? 'ليلية' : 'Night')} ${fdShift.status === 'OPEN' ? (ar ? 'مفتوحة' : 'open') : fdShift.status === 'CLOSED' ? (ar ? 'مغلقة — بانتظار الاستلام' : 'closed — awaiting receive') : (ar ? 'مُستلَمة' : 'received')}` : (ar ? ' — لا توجد وردية' : ' — no shift')}
              </div>
              <div className="text-[11px] text-slate-500 font-semibold">
                {fdShift?.status === 'OPEN'
                  ? (ar ? `${fdShift.pendingCount} عملية معلّقة • ${fdShift.pendingTotal.toLocaleString()} ${board.baseCurrency}` : `${fdShift.pendingCount} pending ops • ${fdShift.pendingTotal.toLocaleString()} ${board.baseCurrency}`)
                  : fdShift?.status === 'CLOSED'
                    ? (ar ? 'افتح الظرف واستلم الوردية قبل فتح وردية جديدة' : 'Open the envelope and receive the shift before opening a new one')
                    : (ar ? 'افتح وردية جديدة من صفحة الورديات' : 'Open a new shift from the Shifts page')}
              </div>
            </div>
            {fdShift && (fdShift.status === 'OPEN' || fdShift.status === 'CLOSED') && user.permissions.includes('shifts.open') && (
              <button
                onClick={() => setFullHandoverOpen(true)}
                className="shrink-0 px-2.5 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-extrabold text-[11px] cursor-pointer"
              >
                تسليم الوردية
              </button>
            )}
            <button
              onClick={() => onNavigate?.('shifts')}
              className="shrink-0 px-2.5 py-1.5 rounded-lg bg-[#0d2a45] text-white font-bold text-[11px] cursor-pointer"
            >
              {ar ? 'الورديات' : 'Shifts'}
            </button>
          </div>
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

      {/* Daily collection reminders (migration 034): the window is a
          non-modal floating panel — never blocks the page behind it. */}
      <CollectionReminderWindow lang={lang} baseCurrency={board.baseCurrency} refreshSignal={refreshSignal} onOpenList={() => setListOpen(true)} />
      <CollectionListModal open={listOpen} lang={lang} baseCurrency={board.baseCurrency} onClose={() => setListOpen(false)} onPaid={load} isManager={isManager} />

      {/* Custody handovers today (program item 18, GAP §18): the list
          behind the "تسليم العهدة" counter — same single source as the
          custody ledger; the footer button navigates to it. */}
      {fullHandoverOpen && fdShift && (
        <ShiftHandoverModal
          currentUserId={user.id}
          shiftId={fdShift.id}
          onClose={() => setFullHandoverOpen(false)}
          onDone={() => {
            setMsg('تم تسليم الوردية الكامل وحفظ اللقطة');
            load();
          }}
        />
      )}
      <HandoverTodayModal
        open={handoverOpen}
        summary={board.handoversToday ?? { total: 0, completed: 0, pending: 0, handovers: [] }}
        today={board.today}
        lang={lang}
        onClose={() => setHandoverOpen(false)}
        onOpenShifts={() => {
          setHandoverOpen(false);
          onNavigate?.('shifts');
        }}
      />
    </div>
  );
};
