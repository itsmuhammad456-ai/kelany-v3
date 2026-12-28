// KPI strip for the professional Reception Dashboard — one compact
// horizontal row of stat blocks. Renders ONLY the props it receives;
// it never invents numbers. Pending is styled amber and kept visually
// distinct from collected (approved) money at all times.
import { LogIn, LogOut, Users, Percent, BedDouble, Wallet, Banknote, Hourglass, Handshake } from 'lucide-react';
import { fmtMoney } from '../../i18n';
import type { Lang } from '../../types';
import type { BoardKpis, HandoversTodaySummary, HousekeepingSummary } from './types';

export interface KpiStripProps {
  kpis: BoardKpis;
  baseCurrency: string;
  lang: Lang;
  // Housekeeping summary (migration 029) — second line of the rooms block.
  hk?: HousekeepingSummary;
  // Custody handovers today (program item 18, GAP §18) — the "تسليم"
  // counter next to arrivals/departures, from the same single source
  // as the custody ledger. Click opens today's handover list.
  handovers?: HandoversTodaySummary;
  onHandoverClick?: () => void;
}

export default function KpiStrip({ kpis, baseCurrency, lang, hk, handovers, onHandoverClick }: KpiStripProps) {
  const ar = lang === 'ar';
  const occ = Math.max(0, Math.min(100, kpis.occupancyPct || 0));
  const ho = handovers ?? { total: 0, completed: 0, pending: 0, handovers: [] };

  const block =
    'flex-1 min-w-0 rounded-xl border border-slate-200 bg-white px-3 py-2 dark:bg-slate-900 dark:border-slate-800';
  const label = 'text-[11px] font-bold text-slate-500 leading-tight truncate';
  const value = 'text-lg font-black leading-tight text-slate-900 dark:text-slate-100 truncate';

  return (
    <div className="flex gap-2" dir={ar ? 'rtl' : 'ltr'}>
      {/* 1 — وصول اليوم */}
      <div className={block}>
        <div className="flex items-center gap-1">
          <LogIn className="w-3.5 h-3.5 shrink-0 text-emerald-600" />
          <span className={label}>{ar ? 'وصول اليوم' : "Today's Arrivals"}</span>
        </div>
        <div className={value}>
          <span className="text-emerald-600">{kpis.arrivalsDone}</span>
          <span className="text-slate-400 font-bold text-base"> / {kpis.arrivalsTotal}</span>
        </div>
      </div>

      {/* 2 — مغادرة اليوم */}
      <div className={block}>
        <div className="flex items-center gap-1">
          <LogOut className="w-3.5 h-3.5 shrink-0 text-sky-600" />
          <span className={label}>{ar ? 'مغادرة اليوم' : "Today's Departures"}</span>
        </div>
        <div className={value}>
          <span className="text-sky-600">{kpis.departuresDone}</span>
          <span className="text-slate-400 font-bold text-base"> / {kpis.departuresTotal}</span>
        </div>
      </div>

      {/* 2b — تسليم العهدة اليوم (program item 18, GAP §18): the V2
          arrivals/departures page had a third summary number, "تسليم" —
          v3 had none. Completed / total, with the pending count kept
          visibly distinct (amber, never counted as completed). Click
          opens today's handover list (from → to, container, amount,
          status) with a link to the custody ledger in the Shifts page.
          A button, not a div, so it is keyboard-reachable. */}
      <button
        type="button"
        onClick={onHandoverClick}
        className={`${block} text-start cursor-pointer hover:border-amber-400 dark:hover:border-amber-500`}
        aria-label={ar ? `تسليم العهدة اليوم: ${ho.completed} مكتمل من ${ho.total}${ho.pending > 0 ? `، ${ho.pending} بانتظار` : ''} — اضغط لعرض القائمة` : `Today's custody handovers: ${ho.completed} of ${ho.total} completed${ho.pending > 0 ? `, ${ho.pending} pending` : ''} — tap to view the list`}
      >
        <div className="flex items-center gap-1">
          <Handshake className="w-3.5 h-3.5 shrink-0 text-amber-600" />
          <span className={label}>{ar ? 'تسليم العهدة' : 'Custody Handovers'}</span>
        </div>
        <div className={value}>
          <span className="text-emerald-600">{ho.completed}</span>
          <span className="text-slate-400 font-bold text-base"> / {ho.total}</span>
        </div>
        <div className="text-[11px] font-bold leading-tight truncate text-amber-600">
          {ho.pending > 0
            ? ar
              ? `${ho.pending} بانتظار القبول`
              : `${ho.pending} awaiting acceptance`
            : ar
              ? 'لا تسليمات بانتظار القبول'
              : 'none awaiting acceptance'}
        </div>
      </button>

      {/* 3 — مقيمون */}
      <div className={block}>
        <div className="flex items-center gap-1">
          <Users className="w-3.5 h-3.5 shrink-0 text-[#0d2a45] dark:text-slate-300" />
          <span className={label}>{ar ? 'مقيمون' : 'In House'}</span>
        </div>
        <div className={value}>{kpis.inHouse}</div>
      </div>

      {/* 4 — إشغال */}
      <div className={block}>
        <div className="flex items-center gap-1">
          <Percent className="w-3.5 h-3.5 shrink-0 text-[#c9a227]" />
          <span className={label}>{ar ? 'إشغال' : 'Occupancy'}</span>
        </div>
        <div className={value}>{occ}%</div>
        <div className="h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden mt-1">
          <div className="h-full rounded-full" style={{ width: `${occ}%`, background: '#c9a227' }} />
        </div>
      </div>

      {/* 5 — حالة الغرف: جاهزة / نظيفة / متسخة / قيد التنظيف / بانتظار الفحص / خارج الخدمة (ثنائية الأبعاد، migration 029) */}
      <div className={block}>
        <div className="flex items-center gap-1">
          <BedDouble className="w-3.5 h-3.5 shrink-0 text-slate-500" />
          <span className={label}>{ar ? 'حالة الغرف' : 'Room Status'}</span>
        </div>
        <div className="flex items-center gap-2 mt-0.5 text-[13px] font-black leading-tight truncate">
          <span className="text-emerald-600" title={ar ? 'جاهزة' : 'Ready'}>
            {ar ? 'جاهزة' : 'Ready'} {kpis.roomsReady}
          </span>
          <span className="text-amber-600" title={ar ? 'متسخة' : 'Dirty'}>
            {ar ? 'متسخة' : 'Dirty'} {kpis.roomsDirty}
          </span>
          <span className="text-rose-600" title={ar ? 'خارج الخدمة' : 'Out of service'}>
            {ar ? 'خ. الخدمة' : 'OOS'} {kpis.roomsOutOfService}
          </span>
        </div>
        {hk && (
          <div className="flex items-center gap-2 mt-0.5 text-[11px] font-bold leading-tight truncate">
            <span className="text-amber-600">{ar ? 'تنظيف' : 'Cleaning'} {hk.cleaning}</span>
            <span className="text-sky-600">{ar ? 'بانتظار الفحص' : 'Inspect'} {hk.inspectedPending}</span>
            <span className={hk.blockingArrivals > 0 ? 'text-rose-600' : 'text-emerald-600'}>
              {ar ? 'تعيق وصولاً' : 'Blocking'} {hk.blockingArrivals}
            </span>
            <span className="text-slate-500">{ar ? 'إنجاز' : 'Done'} {hk.todayProgressPct}%</span>
          </div>
        )}
      </div>

      {/* 6 — إيراد اليوم (manager money: hidden when server withholds) */}
      {kpis.revenueToday != null && (
      <div className={block}>
        <div className="flex items-center gap-1">
          <Wallet className="w-3.5 h-3.5 shrink-0 text-[#0d2a45] dark:text-slate-300" />
          <span className={label}>{ar ? 'إيراد اليوم' : "Today's Revenue"}</span>
        </div>
        <div className={value}>{fmtMoney(kpis.revenueToday, baseCurrency)}</div>
      </div>
      )}

      {/* 7 — محصّل اليوم (معتمد فقط) */}
      <div className={block}>
        <div className="flex items-center gap-1">
          <Banknote className="w-3.5 h-3.5 shrink-0 text-emerald-600" />
          <span className={label}>{ar ? 'محصّل معتمد' : 'Collected (Approved)'}</span>
        </div>
        <div className={`${value} text-emerald-700 dark:text-emerald-400`}>
          {fmtMoney(kpis.collectedToday, baseCurrency)}
        </div>
      </div>

      {/* 8 — معلّق: amber tint + dashed border so it can never be
          mistaken for collected money */}
      <div className="flex-1 min-w-0 rounded-xl border-2 border-dashed border-amber-400 bg-amber-50 px-3 py-2 dark:bg-amber-950/40 dark:border-amber-600">
        <div className="flex items-center gap-1">
          <Hourglass className="w-3.5 h-3.5 shrink-0 text-amber-600" />
          <span className="text-[11px] font-bold text-amber-700 dark:text-amber-400 leading-tight truncate">
            {ar ? `معلّق — ${kpis.pendingCount} دفعة` : `Pending — ${kpis.pendingCount} payments`}
          </span>
        </div>
        <div className="text-lg font-black leading-tight text-amber-700 dark:text-amber-400 truncate">
          {fmtMoney(kpis.pendingAmount, baseCurrency)}
        </div>
      </div>
    </div>
  );
}
