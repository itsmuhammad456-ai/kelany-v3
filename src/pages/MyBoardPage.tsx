import React, { useCallback, useEffect, useState } from 'react';
import { LogIn, LogOut, CalendarDays, Plane, PlaneTakeoff, HandCoins, Wallet, MapPin, RefreshCw, EyeOff, Clock3, UserRound } from 'lucide-react';
import type { HotelProperty, Lang, RouteKey, UserSession } from '../types';
import { fmtHrMoney as fmtMoney, runStatusLabel } from '../lib/hr';
import {
  fetchBoardMe, fetchBoardPayslip, postBoardCheck, getCurrentPosition, geoErrorMessage,
  readBoardRejection, boardRejectionMessage, fmtClock, itemBooking, itemGuest, itemRoom, itemAmount,
  friendlyErrorMessage,
  type BoardMeResponse, type BoardPayslip, type BoardCheckType, type BoardStayRow, type BoardCollectionRow
} from '../lib/board';

/**
 * "لوحتي" — the employee's personal board (migration 039 track).
 * Every logged-in employee sees it; it shows ONLY his own data:
 * today's shift tasks (arrivals / departures / collections), his
 * check-in/out buttons (geofenced, location asked only at the tap),
 * his attendance today + absence this month, and his own latest payslip —
 * or "hidden by management decision" when hr_employee_sees_own_salary
 * is off (403 SALARY_HIDDEN), or "no payslip yet" (404 NO_PAYSLIP).
 * Read-only for money: no posting, approving or moving.
 * Shapes follow GET /api/board/me + /api/board/me/payslip exactly
 * (see src/lib/board.ts) — no `ok` wrapper, no `shift`/`week`.
 * No scrolling by design at desktop widths: lists are capped with
 * a "+N more" line.
 */

const MAX_LIST = 4;

type PayslipState =
  | { kind: 'loading' }
  | { kind: 'ok'; payslip: BoardPayslip }
  | { kind: 'hidden' }
  | { kind: 'none' }
  | { kind: 'error' };

export const MyBoardPage: React.FC<{
  lang: Lang;
  user: UserSession;
  property: HotelProperty | null;
  refreshSignal: number;
  onNavigate?: (r: RouteKey) => void;
}> = ({ lang, user, property, refreshSignal, onNavigate }) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const [data, setData] = useState<BoardMeResponse | null>(null);
  const [payslip, setPayslip] = useState<PayslipState>({ kind: 'loading' });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [geoState, setGeoState] = useState<'idle' | 'locating' | 'sending'>('idle');
  const [geoMsg, setGeoMsg] = useState('');
  const [geoOk, setGeoOk] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const d = await fetchBoardMe();
      setData(d);
    } catch (e) {
      const err = e as { status?: number; code?: string; message?: string };
      setError(err.code === 'EMPLOYEE_NOT_LINKED'
        ? (ar ? 'حساب الدخول غير مرتبط بملف موظف — اطلب من المدير ربط حسابك بملف موظف.' : 'This login is not linked to an employee file — ask the manager to link it.')
        : friendlyErrorMessage(e, ar ? 'تعذّر تحميل لوحتك — حاول مجددًا.' : 'Could not load your board — retry.'));
      setData(null);
    } finally {
      setLoading(false);
    }
    setPayslip({ kind: 'loading' });
    try {
      const p = await fetchBoardPayslip();
      setPayslip(p.payslip ? { kind: 'ok', payslip: p.payslip } : { kind: 'none' });
    } catch (e) {
      const rej = readBoardRejection(e);
      if (rej.code === 'SALARY_HIDDEN') setPayslip({ kind: 'hidden' });
      else if (rej.code === 'NO_PAYSLIP') setPayslip({ kind: 'none' });
      else setPayslip({ kind: 'error' });
    }
  }, [ar]);

  useEffect(() => { load(); }, [load, refreshSignal]);

  const doCheck = async (type: BoardCheckType) => {
    setGeoMsg('');
    setGeoOk(false);
    setGeoState('locating');
    let pos: GeolocationPosition;
    try {
      pos = await getCurrentPosition(15000);
    } catch (e) {
      setGeoState('idle');
      setGeoMsg(geoErrorMessage(e));
      return;
    }
    setGeoState('sending');
    try {
      const res = await postBoardCheck(type, pos.coords.latitude, pos.coords.longitude);
      setGeoOk(true);
      const at = res?.event?.event_at ? fmtClock(res.event.event_at) : new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
      const name = res?.employee?.fullName ? ` ${res.employee.fullName}` : '';
      setGeoMsg(type === 'IN'
        ? (ar ? `تم تسجيل دخول${name} الساعة ${at} — يوم موفق!` : `Checked in${name} at ${at} — have a good day!`)
        : (ar ? `تم تسجيل انصراف${name} الساعة ${at} — شكرًا لك.` : `Checked out${name} at ${at} — thank you.`));
      setGeoState('idle');
      load();
    } catch (e) {
      const rej = readBoardRejection(e);
      setGeoMsg(boardRejectionMessage(rej.code, rej.message || (ar ? 'تعذّر تسجيل الحضور' : 'Could not record attendance'), rej.distanceM, rej.reason));
      setGeoState('idle');
    }
  };

  if (loading) return <div className="p-4 text-xs text-slate-500">{ar ? 'جاري تحميل لوحتك…' : 'Loading your board…'}</div>;
  if (error && !data) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-3 text-center p-6">
        <UserRound className="w-10 h-10 text-slate-300" />
        <p className="text-sm font-bold">{error}</p>
        <button onClick={load} className="btn-primary !text-xs flex items-center gap-1"><RefreshCw className="w-3.5 h-3.5" /> {ar ? 'إعادة المحاولة' : 'Retry'}</button>
      </div>
    );
  }

  const empName = data?.employee?.fullName || user.fullName;
  const empCode = data?.employee?.employeeCode || '';
  const boardDate = data?.date || '';
  const arrivals = data?.arrivals || [];
  const departures = data?.departures || [];
  const collections = data?.collections?.rows || [];
  const today = data?.attendance || null;
  const inAt = today?.checkInAt ? fmtClock(today.checkInAt) : null;
  const outAt = today?.checkOutAt ? fmtClock(today.checkOutAt) : null;
  const checkedIn = Boolean(inAt && !outAt);
  const checkedOut = Boolean(outAt);
  const onLeave = today?.status === 'LEAVE';
  const statusLabel = today?.status === 'REST'
    ? (ar ? 'النهاردة راحتك الأسبوعية' : 'Today is your weekly rest day')
    : today?.status === 'NOT_STARTED'
      ? (ar ? 'ورديتك لسه ما بدأتش — سجّل دخولك لما توصل' : 'Your shift has not started yet')
      : onLeave
    ? (ar ? 'أنت في إجازة معتمدة اليوم' : 'You are on approved leave today')
    : !today || today.status === 'ABSENT'
      ? (ar ? 'لم تسجّل حضورك بعد اليوم' : 'Not checked in yet today')
      : checkedOut
        ? (ar ? `سجّلت خروجك الساعة ${outAt}` : `Checked out at ${outAt}`)
        : checkedIn
          ? (ar ? `دخلت الساعة ${inAt} — ورديتك جارية` : `Checked in at ${inAt} — shift in progress`)
          : (ar ? 'لم تسجّل حضورك بعد اليوم' : 'Not checked in yet today');
  const absence = data?.absence;
  const absenceDays = absence?.absentDays ?? 0;
  const absenceDates = absence?.absentDates || [];
  const totalDue = collections.reduce((s, c) => s + itemAmount(c), 0);
  const pay = payslip.kind === 'ok' ? payslip.payslip : null;
  const line = pay?.line || {};
  const net = Number(line.net_salary ?? 0);
  const gross = Number(line.gross_salary ?? 0);
  const payLines: Array<{ label: string; amount: number; kind: 'earn' | 'deduction' }> = pay ? [
    { label: ar ? 'الراتب الأساسي' : 'Base salary', amount: Number(line.base_salary ?? 0), kind: 'earn' as const },
    { label: ar ? 'بدلات' : 'Allowances', amount: Number(line.allowances ?? 0), kind: 'earn' as const },
    { label: ar ? 'مكافآت' : 'Bonuses', amount: Number(line.bonuses ?? 0), kind: 'earn' as const },
    { label: ar ? 'أوفر تايم' : 'Overtime', amount: Number(line.overtime_amount ?? 0), kind: 'earn' as const },
    { label: ar ? 'قسط سلفة' : 'Advance installment', amount: Number(line.advance_installment ?? 0), kind: 'deduction' as const },
    { label: ar ? 'خصم بوفيه' : 'Buffet deduction', amount: Number(line.buffet_deduction ?? 0), kind: 'deduction' as const },
    { label: ar ? 'خصم غياب' : 'Absence deduction', amount: Number(line.absence_deduction ?? 0), kind: 'deduction' as const },
    { label: ar ? 'خصم تأخير' : 'Late deduction', amount: Number(line.late_deduction ?? 0), kind: 'deduction' as const }
  ].filter((l) => l.amount !== 0) : [];

  return (
    <div className="h-full flex flex-col gap-2.5 text-slate-900 dark:text-slate-100">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2">
          <UserRound className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{ar ? 'لوحتي' : 'My Board'}</h2>
          <span className="text-xs text-slate-500">{empName}{empCode ? ` • ${empCode}` : ''}</span>
          <span className="text-xs text-slate-400">{boardDate}</span>
        </div>
        <button onClick={load} className="px-2.5 py-1.5 rounded-lg border bg-white dark:bg-slate-900 text-xs font-bold flex items-center gap-1">
          <RefreshCw className="w-3.5 h-3.5" /> {ar ? 'تحديث' : 'Refresh'}
        </button>
      </div>

      {/* Check-in / check-out — big buttons on top */}
      <div className="shrink-0 rounded-xl border bg-white dark:bg-slate-900 p-3 flex flex-wrap items-center gap-3">
        <div className="flex gap-2">
          <button
            onClick={() => doCheck('IN')}
            disabled={geoState !== 'idle' || checkedIn || onLeave}
            className="px-6 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white font-extrabold text-base flex items-center gap-2"
          >
            <LogIn className="w-5 h-5" /> {ar ? 'تسجيل دخول' : 'Check in'}
          </button>
          <button
            onClick={() => doCheck('OUT')}
            disabled={geoState !== 'idle' || !checkedIn}
            className="px-6 py-3 rounded-xl bg-[#0d2a45] hover:bg-[#0a1e32] disabled:opacity-40 text-white font-extrabold text-base flex items-center gap-2"
          >
            <LogOut className="w-5 h-5" /> {ar ? 'تسجيل انصراف' : 'Check out'}
          </button>
        </div>
        <div className="flex items-center gap-2 text-sm">
          <Clock3 className="w-4 h-4 text-slate-400" />
          <span className="font-bold">{statusLabel}</span>
          {inAt && (
            <span className="text-xs text-slate-500" dir="ltr">{ar ? 'دخول' : 'IN'} {inAt}{outAt ? ` • ${ar ? 'خروج' : 'OUT'} ${outAt}` : ''}</span>
          )}
          {today?.lateMinutes ? <span className="text-xs font-bold text-amber-600">{ar ? `متأخر ${today.lateMinutes} دقيقة` : `Late ${today.lateMinutes} min`}</span> : null}
        </div>
        <span className="ms-auto text-[11px] text-slate-400 flex items-center gap-1">
          <MapPin className="w-3.5 h-3.5" />
          {ar ? 'يُطلب موقعك لحظة التسجيل فقط، ولا يُخزَّن.' : 'Your location is requested only at check-in/out and never stored.'}
        </span>
        {geoState === 'locating' && <div className="w-full text-xs font-bold text-amber-700">{ar ? 'جارٍ تحديد موقعك…' : 'Locating you…'}</div>}
        {geoState === 'sending' && <div className="w-full text-xs font-bold text-amber-700">{ar ? 'جارٍ إرسال التسجيل…' : 'Sending…'}</div>}
        {geoMsg && (
          <div className={`w-full px-3 py-2 rounded-lg text-xs font-bold ${geoOk ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300' : 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300'}`}>
            {geoMsg}
          </div>
        )}
      </div>

      {/* Today's shift tasks */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 flex-1 min-h-0">
        <ShiftList
          ar={ar}
          title={ar ? 'وصولات اليوم' : "Today's arrivals"}
          icon={<Plane className="w-4 h-4 text-emerald-600" />}
          items={arrivals}
          empty={ar ? 'لا وصولات اليوم — وردية هادئة.' : 'No arrivals today.'}
          cur={cur}
          kind="plain"
        />
        <ShiftList
          ar={ar}
          title={ar ? 'مغادرات اليوم' : "Today's departures"}
          icon={<PlaneTakeoff className="w-4 h-4 text-sky-600" />}
          items={departures}
          empty={ar ? 'لا مغادرات اليوم.' : 'No departures today.'}
          cur={cur}
          kind="plain"
        />
        <ShiftList
          ar={ar}
          title={ar ? 'تحصيلات اليوم' : "Today's collections"}
          icon={<HandCoins className="w-4 h-4 text-amber-600" />}
          items={collections}
          empty={ar ? 'لا تحصيلات مستحقة اليوم.' : 'No collections due today.'}
          cur={cur}
          kind="collection"
          headerExtra={collections.length > 0 ? `${ar ? 'الإجمالي' : 'Total'} ${totalDue.toLocaleString('en-US', { minimumFractionDigits: 2 })} ${collections[0]?.currency || data?.collections?.baseCurrency || cur}` : undefined}
          onOpenFrontDesk={onNavigate ? () => onNavigate('frontdesk') : undefined}
        />
      </div>

      {/* Bottom row: attendance this month + payslip */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 shrink-0">
        <div className="rounded-xl border bg-white dark:bg-slate-900 p-3">
          <div className="flex items-center gap-2 mb-2">
            <CalendarDays className="w-4 h-4 text-amber-500" />
            <h3 className="font-extrabold text-sm">{ar ? 'حضوري وانصرافي هذا الشهر' : 'My attendance this month'}</h3>
            <span className="ms-auto text-xs font-bold text-rose-600">{ar ? 'أيام الغياب' : 'Absence days'}: {absenceDays}</span>
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
            <span>{ar ? 'أيام الحضور' : 'Present'}: <b>{absence?.presentDays ?? 0}</b></span>
            <span>{ar ? 'أيام التأخير' : 'Late days'}: <b>{absence?.lateDays?.length ?? 0}</b>{(absence?.lateMinutesTotal ?? 0) > 0 ? ` (${absence?.lateMinutesTotal} ${ar ? 'دقيقة' : 'min'})` : ''}</span>
            <span>{ar ? 'إجازات مدفوعة' : 'Paid leave'}: <b>{absence?.paidLeaveDays ?? 0}</b></span>
            <span>{ar ? 'إجازات غير مدفوعة' : 'Unpaid leave'}: <b>{absence?.unpaidLeaveDays ?? 0}</b></span>
          </div>
          <p className="text-xs text-slate-500 mt-1.5">
            {absenceDates.length > 0
              ? (ar ? `تواريخ الغياب (${absence?.periodMonth || ''}): ${absenceDates.slice(0, 5).join('، ')}${absenceDates.length > 5 ? `… (+${absenceDates.length - 5})` : ''}` : `Absent dates (${absence?.periodMonth || ''}): ${absenceDates.slice(0, 5).join(', ')}${absenceDates.length > 5 ? `… (+${absenceDates.length - 5})` : ''}`)
              : (ar ? 'لا أيام غياب هذا الشهر.' : 'No absence days this month.')}
          </p>
        </div>

        <div className="rounded-xl border bg-white dark:bg-slate-900 p-3">
          <div className="flex items-center gap-2 mb-2">
            <Wallet className="w-4 h-4 text-amber-500" />
            <h3 className="font-extrabold text-sm">{ar ? 'مرتبي — آخر مسير' : 'My salary — latest payslip'}</h3>
            {pay && <span className="ms-auto text-[11px] text-slate-500">{pay.run?.periodMonth || ''} • {pay.run?.voucherNumber || ''}</span>}
          </div>
          {payslip.kind === 'ok' && pay ? (
            <div className="flex items-start gap-3">
              <div className="shrink-0">
                <div className="text-[11px] font-bold text-slate-500">{ar ? 'الصافي' : 'Net'}</div>
                <div className="text-xl font-black text-emerald-600" dir="ltr">{fmtMoney(net, pay.baseCurrency || cur)}</div>
                <div className="text-[11px] text-slate-500">{ar ? 'الإجمالي' : 'Gross'} {fmtMoney(gross, pay.baseCurrency || cur)}{pay.run?.status ? ` • ${runStatusLabel(pay.run.status, ar)}` : ''}</div>
              </div>
              <div className="flex-1 min-w-0 space-y-1">
                {payLines.slice(0, 4).map((l, i) => (
                  <div key={i} className="flex items-center justify-between gap-2 text-xs">
                    <span className="truncate">{l.label}</span>
                    <span className={`font-bold shrink-0 ${l.kind === 'deduction' ? 'text-rose-600' : 'text-emerald-600'}`} dir="ltr">
                      {l.kind === 'deduction' ? '−' : '+'}{fmtMoney(Math.abs(Number(l.amount) || 0), pay.baseCurrency || cur)}
                    </span>
                  </div>
                ))}
                {payLines.length > 4 && (
                  <div className="text-[11px] text-slate-400">{ar ? `+ ${payLines.length - 4} بنود أخرى في المسير الكامل` : `+ ${payLines.length - 4} more lines in the full payslip`}</div>
                )}
                {payLines.length === 0 && (
                  <div className="text-xs text-slate-500">{ar ? 'لا توجد بنود تفصيلية في هذا المسير.' : 'No line breakdown in this payslip.'}</div>
                )}
                {pay.advance && Number(pay.advance.remaining ?? 0) > 0 && (
                  <div className="text-[11px] text-slate-500">{ar ? `متبقٍ من السلفة ${pay.advance.voucher_number || ''}: ` : `Advance remaining ${pay.advance.voucher_number || ''}: `}{fmtMoney(Number(pay.advance.remaining), pay.baseCurrency || cur)}</div>
                )}
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-2 text-xs text-slate-500">
              <EyeOff className="w-4 h-4 shrink-0" />
              <span>
                {payslip.kind === 'hidden'
                  ? (ar ? 'المرتب مخفي بقرار الإدارة.' : 'Salary is hidden by management decision.')
                  : payslip.kind === 'none'
                    ? (ar ? 'لا يوجد مسير راتب بعد — يظهر هنا فور اعتماد أول مسير.' : 'No payslip yet — it will appear here once the first run is approved.')
                    : (ar ? 'تعذّر تحميل المسير — حاول التحديث.' : 'Could not load the payslip — try refreshing.')}
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

function ShiftList({ ar, title, icon, items, empty, cur, kind, headerExtra, onOpenFrontDesk }: {
  ar: boolean;
  title: string;
  icon: React.ReactNode;
  items: Array<BoardStayRow | BoardCollectionRow>;
  empty: string;
  cur: string;
  kind: 'plain' | 'collection';
  headerExtra?: string;
  onOpenFrontDesk?: () => void;
}) {
  const shown = items.slice(0, MAX_LIST);
  return (
    <div className="rounded-xl border bg-white dark:bg-slate-900 p-3 flex flex-col min-h-0">
      <div className="flex items-center gap-2 mb-2 shrink-0">
        {icon}
        <h3 className="font-extrabold text-sm">{title}</h3>
        <span className="ms-auto text-xs font-black">{items.length}</span>
        {headerExtra && <span className="text-[11px] font-bold text-amber-700 dark:text-amber-300">{headerExtra}</span>}
      </div>
      {items.length === 0 ? (
        <p className="text-xs text-slate-500 flex-1 flex items-center">{empty}</p>
      ) : (
        <div className="flex-1 min-h-0 space-y-1.5">
          {shown.map((it, i) => (
            <div key={i} className="flex items-center gap-2 px-2 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-800/60 text-xs">
              <span className="font-mono font-bold shrink-0" dir="ltr">{itemRoom(it)}</span>
              <span className="flex-1 min-w-0 truncate font-semibold">{itemGuest(it)}</span>
              <span className="text-slate-500 shrink-0 font-mono" dir="ltr">{itemBooking(it)}</span>
              {kind === 'collection' ? (
                <span className="font-black text-amber-700 dark:text-amber-300 shrink-0" dir="ltr">
                  {itemAmount(it as BoardCollectionRow).toLocaleString('en-US', { minimumFractionDigits: 2 })} {(it as BoardCollectionRow).currency || cur}
                </span>
              ) : (
                (it as BoardStayRow).balanceDue > 0 ? (
                  <span className="font-bold text-amber-700 dark:text-amber-300 shrink-0" dir="ltr">
                    {Number((it as BoardStayRow).balanceDue).toLocaleString('en-US', { minimumFractionDigits: 2 })} {(it as BoardStayRow).balanceCurrency || cur}
                  </span>
                ) : null
              )}
            </div>
          ))}
          {items.length > MAX_LIST && (
            <div className="text-[11px] text-slate-400 text-center">{ar ? `+ ${items.length - MAX_LIST} أخرى` : `+ ${items.length - MAX_LIST} more`}</div>
          )}
        </div>
      )}
      {kind === 'collection' && onOpenFrontDesk && items.length > 0 && (
        <button onClick={onOpenFrontDesk} className="mt-2 shrink-0 text-xs font-bold text-[#0d2a45] dark:text-amber-300 hover:underline self-start">
          {ar ? 'فتح الاستقبال للتحصيل ←' : 'Open Front Desk to collect →'}
        </button>
      )}
    </div>
  );
}
