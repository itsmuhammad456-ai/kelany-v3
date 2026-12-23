import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, Printer, X } from 'lucide-react';
import type { HotelProperty, Lang } from '../../types';
import { apiFetch, ApiError } from '../../lib/api';
import { fmtMoney } from '../../i18n';
import { PrintModal } from '../../components/PrintModal';
import type {
  ExchangeApprovalMethod,
  ExchangeDirection,
  ExchangeOptions,
  ExchangeQuote,
  ExchangeRecord,
  FrontDeskStay
} from './types';
import { errMessage } from '../../lib/errors';

// Guest currency exchange (الصرافة) at the front desk — built against the
// frozen contract in frontdesk/types.ts. The employee holds base-currency
// cash in the FD drawer; a guest hands over foreign cash (or the reverse)
// at the STORED rate. SYSTEM approval creates a pending approval request
// in the Approvals Center; PHONE approval executes immediately with the
// approving manager's name recorded. Same shell/patterns as CashPage's
// TransferModal: max-h 94vh, two columns on md+, live quote with a 400ms
// debounce, no internal scroll at desktop sizes.
const QUICK_AMOUNTS = [10, 20, 50, 100];
const round2 = (v: number) => Math.round(v * 100) / 100;
// FX rates below 1 need more decimals — round2 would show 0.0037 as 0.
const fmtRate = (v: number) => (v >= 1 ? String(round2(v)) : v.toFixed(4).replace(/0+$/, '').replace(/\.$/, '') || '0');

const inputCls =
  'w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs';
const labelCls = 'block font-bold mb-1 text-[11px] text-slate-600 dark:text-slate-300';

interface ExchangeModalProps {
  lang: Lang;
  property: HotelProperty | null;
  inHouse: FrontDeskStay[];
  onClose: () => void;
  onDone: () => void;
}

export const ExchangeModal: React.FC<ExchangeModalProps> = ({ lang, property, inHouse, onClose, onDone }) => {
  const ar = lang === 'ar';

  // --- options ------------------------------------------------------
  const [options, setOptions] = useState<ExchangeOptions | null>(null);
  const [optionsError, setOptionsError] = useState<string | null>(null);
  const [optionsLoading, setOptionsLoading] = useState(true);

  const loadOptions = async () => {
    setOptionsLoading(true);
    setOptionsError(null);
    try {
      const o = await apiFetch<ExchangeOptions>('/api/frontdesk/exchange/options');
      setOptions(o);
      if (o.foreignCurrencies.length > 0) setForeignCurrency(o.foreignCurrencies[0].code);
    } catch (e) {
      // 404 = backend not deployed yet: the modal stays open and shows a
      // clean error state instead of crashing.
      setOptionsError(
        (e as ApiError).status === 404
          ? ar
            ? 'خدمة الصرافة غير متاحة بعد — نقاط النهاية لم تُنشر على الخادم بعد.'
            : 'Currency exchange is not available yet — the endpoints are not deployed on the server.'
          : errMessage(e)
      );
    } finally {
      setOptionsLoading(false);
    }
  };

  useEffect(() => {
    loadOptions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // --- form ---------------------------------------------------------
  const [guestSel, setGuestSel] = useState<string>('walkin');
  const [guestName, setGuestName] = useState('');
  const [roomNumber, setRoomNumber] = useState('');
  const [bookingId, setBookingId] = useState<number | undefined>(undefined);
  const [stayId, setStayId] = useState<number | undefined>(undefined);
  const [direction, setDirection] = useState<ExchangeDirection>('FOREIGN_TO_BASE');
  const [foreignCurrency, setForeignCurrency] = useState('');
  const [foreignAmount, setForeignAmount] = useState('');
  const [approvalMethod, setApprovalMethod] = useState<ExchangeApprovalMethod>('SYSTEM');
  const [approverName, setApproverName] = useState('');
  const [notes, setNotes] = useState('');

  const pickGuest = (sel: string) => {
    setGuestSel(sel);
    if (sel === 'walkin') {
      setGuestName('');
      setRoomNumber('');
      setBookingId(undefined);
      setStayId(undefined);
      return;
    }
    const st = inHouse.find((s) => String(s.id) === sel);
    if (st) {
      setGuestName(st.full_name_ar || st.full_name || '');
      setRoomNumber(st.room_number || '');
      // FrontDeskStay carries no numeric booking id — only the booking
      // number string — so bookingId is left unset; stayId + room
      // identify the guest for the backend.
      setBookingId(undefined);
      setStayId(st.id);
    }
  };

  // --- live quote (400ms debounce, TransferModal pattern) -----------
  const [quote, setQuote] = useState<ExchangeQuote | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const reqSeq = useRef(0);

  const amt = Number(foreignAmount);
  const amtValid = Number.isFinite(amt) && amt > 0;

  useEffect(() => {
    if (!options || !foreignCurrency) {
      setQuote(null);
      setQuoteLoading(false);
      setQuoteError(null);
      return;
    }
    if (!amtValid) {
      // No server call for an empty/invalid amount — the issues panel
      // below shows the local validation message instead.
      setQuote(null);
      setQuoteLoading(false);
      setQuoteError(null);
      return;
    }
    setQuoteLoading(true);
    const mySeq = ++reqSeq.current;
    const t = setTimeout(() => {
      const qs = new URLSearchParams({
        direction,
        foreignCurrency,
        foreignAmount: String(amt)
      });
      apiFetch<ExchangeQuote>(`/api/frontdesk/exchange/quote?${qs.toString()}`)
        .then((q) => {
          if (reqSeq.current !== mySeq) return;
          setQuote(q);
          setQuoteError(null);
          setQuoteLoading(false);
        })
        .catch((err) => {
          if (reqSeq.current !== mySeq) return;
          setQuote(null);
          setQuoteError(
            (err as ApiError).status === 404
              ? ar
                ? 'خدمة الصرافة غير متاحة بعد — نقاط النهاية لم تُنشر على الخادم بعد.'
                : 'Currency exchange is not available yet — the endpoints are not deployed on the server.'
              : errMessage(err)
          );
          setQuoteLoading(false);
        });
    }, 400);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options, foreignCurrency, foreignAmount, direction]);

  // --- submit -------------------------------------------------------
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [success, setSuccess] = useState<ExchangeRecord | null>(null);
  const [executed, setExecuted] = useState(false);

  const guestReady = guestName.trim().length > 0;
  const approverReady = approvalMethod === 'SYSTEM' || approverName.trim().length > 0;
  const canSubmit =
    !!quote && quote.canExecute && !quoteLoading && !submitting && guestReady && approverReady && amtValid;

  const submit = async () => {
    if (!canSubmit || !quote) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const out = await apiFetch<{ ok: boolean; exchange: ExchangeRecord; executed: boolean }>(
        '/api/frontdesk/exchange',
        {
          method: 'POST',
          idempotent: true,
          body: JSON.stringify({
            guestName: guestName.trim(),
            bookingId,
            stayId,
            roomNumber: roomNumber.trim() || undefined,
            direction,
            foreignCurrency,
            foreignAmount: amt,
            approvalMethod,
            approverName: approvalMethod === 'PHONE' ? approverName.trim() : undefined,
            notes: notes.trim() || undefined
          })
        }
      );
      setSuccess(out.exchange);
      setExecuted(out.executed);
      onDone();
    } catch (e) {
      setSubmitError(errMessage(e));
    } finally {
      setSubmitting(false);
    }
  };

  // --- receipt ------------------------------------------------------
  const [receipt, setReceipt] = useState<ExchangeRecord | null>(null);
  const [receiptLoading, setReceiptLoading] = useState(false);
  const [receiptError, setReceiptError] = useState<string | null>(null);
  const [printOpen, setPrintOpen] = useState(false);

  const openReceipt = async () => {
    if (!success) return;
    setReceiptLoading(true);
    setReceiptError(null);
    try {
      const r = await apiFetch<{ exchange: ExchangeRecord }>(`/api/frontdesk/exchange/${success.id}`);
      setReceipt(r.exchange);
      setPrintOpen(true);
    } catch (e) {
      setReceiptError(errMessage(e));
    } finally {
      setReceiptLoading(false);
    }
  };

  const fxSourceLabel = (s: string | null) =>
    s === null
      ? '—'
      : s === 'manual'
        ? ar
          ? 'يدوي'
          : 'Manual'
        : s === 'stored'
          ? ar
            ? 'مخزّن'
            : 'Stored'
          : s;

  const directionLabel = (d: ExchangeDirection) =>
    d === 'FOREIGN_TO_BASE'
      ? ar
        ? 'أجنبي ← جنيه (الزبون يدي عملة أجنبية وياخد جنيه)'
        : 'Foreign → base (guest gives foreign currency, takes base)'
      : ar
        ? 'جنيه ← أجنبي (الزبون يدي جنيه وياخد عملة أجنبية)'
        : 'Base → foreign (guest gives base currency, takes foreign)';

  const baseCurrency = options?.baseCurrency ?? property?.currency ?? 'EGP';
  const selectedForeign = options?.foreignCurrencies.find((c) => c.code === foreignCurrency);

  return (
    <div className="fixed inset-0 bg-black/55 backdrop-blur-xs z-50 flex items-center justify-center p-2 sm:p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-4xl max-h-[94dvh] flex flex-col shadow-2xl">
        <div className="px-4 py-2.5 sm:py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between shrink-0">
          <h3 className="font-extrabold text-base text-slate-900 dark:text-white">
            {ar ? '💱 تحويل عملة / صرافة' : '💱 Currency Exchange'}
          </h3>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>

        {optionsLoading ? (
          <div className="p-6 flex items-center justify-center gap-2 text-xs text-slate-500">
            <Loader2 className="w-4 h-4 animate-spin" />
            {ar ? 'جارٍ تحميل خيارات الصرافة…' : 'Loading exchange options…'}
          </div>
        ) : optionsError && !options ? (
          <div className="p-4 sm:p-5 space-y-3 text-xs">
            <p className="flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 dark:bg-amber-900/20 px-3 py-2.5 font-bold text-amber-800 dark:text-amber-200">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-px" />
              {optionsError}
            </p>
            <div className="flex justify-end gap-2">
              <button onClick={loadOptions} className="px-4 py-2 rounded bg-[#0d2a45] text-white dark:bg-amber-500 dark:text-slate-950 font-bold text-xs">
                {ar ? 'إعادة المحاولة' : 'Retry'}
              </button>
              <button onClick={onClose} className="px-4 py-2 rounded border font-bold text-xs">
                {ar ? 'إغلاق' : 'Close'}
              </button>
            </div>
          </div>
        ) : success ? (
          <>
            <div className="p-4 sm:p-5 overflow-y-auto flex-1 space-y-3 text-xs">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-8 h-8 text-emerald-600 shrink-0" />
                <div>
                  <div className="font-extrabold text-base">
                    {executed
                      ? ar
                        ? 'تم تنفيذ الصرافة بنجاح'
                        : 'Exchange executed'
                      : ar
                        ? 'تم إرسال طلب الصرافة للاعتماد'
                        : 'Exchange sent for approval'}
                  </div>
                  <div className="text-slate-500">
                    {ar ? 'رقم العملية' : 'Exchange no.'}{' '}
                    <span className="font-mono font-black text-amber-600 text-sm">{success.exchangeNumber}</span>
                    {success.voucherNumber && (
                      <>
                        {' • '}
                        {ar ? 'رقم السند' : 'Voucher'}{' '}
                        <span className="font-mono font-black text-amber-600 text-sm">{success.voucherNumber}</span>
                      </>
                    )}
                  </div>
                </div>
              </div>
              <div className="rounded-xl border p-3 space-y-1.5 bg-slate-50 dark:bg-slate-800/50">
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">{ar ? 'النزيل' : 'Guest'}</span>
                  <strong>
                    {success.guestName}
                    {success.roomNumber ? ` — ${ar ? 'غرفة' : 'Room'} ${success.roomNumber}` : ''}
                  </strong>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">{ar ? 'الاتجاه' : 'Direction'}</span>
                  <strong className="text-end">{directionLabel(success.direction)}</strong>
                </div>
                <div className="flex justify-between gap-2 font-mono">
                  <span className="text-slate-500">{ar ? 'عملة أجنبية' : 'Foreign'}</span>
                  <strong>
                    {fmtMoney(success.foreignAmount, success.foreignCurrency)}
                  </strong>
                </div>
                <div className="flex justify-between gap-2 font-mono">
                  <span className="text-slate-500">{ar ? 'المقابل' : 'Base equivalent'}</span>
                  <strong className="text-emerald-600">{fmtMoney(success.baseAmount, success.baseCurrency)}</strong>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">{ar ? 'سعر الصرف' : 'FX rate'}</span>
                  <strong>
                    {success.fxRate !== null ? fmtRate(success.fxRate) : '—'}{' '}
                    <span className="text-slate-500 font-normal">({fxSourceLabel(success.fxSource)})</span>
                  </strong>
                </div>
              </div>
              {executed ? (
                <p className="text-[11px] text-slate-500">
                  {ar
                    ? 'تم تنفيذ العملية ورُحّلت قيودها. اطبع الإيصال وسلّمه للنزيل.'
                    : 'The exchange was executed and posted. Print the receipt and hand it to the guest.'}
                </p>
              ) : (
                <p className="flex items-start gap-1.5 rounded-xl border border-amber-300 bg-amber-50 dark:bg-amber-900/20 px-2.5 py-2 font-bold text-amber-800 dark:text-amber-200">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-px" />
                  {ar
                    ? `بانتظار اعتماد المدير في مركز الموافقات${success.approvalRequestNumber ? ` — طلب رقم ${success.approvalRequestNumber}` : ''}. لن تتحرك أي أموال قبل الاعتماد.`
                    : `Waiting for manager approval in the Approvals Center${success.approvalRequestNumber ? ` — request ${success.approvalRequestNumber}` : ''}. No money moves before approval.`}
                </p>
              )}
              {receiptError && <p className="text-[11px] text-rose-600 font-bold">{receiptError}</p>}
            </div>
            <div className="px-4 py-3 border-t border-slate-200 dark:border-slate-800 flex justify-end gap-2 shrink-0">
              <button
                onClick={openReceipt}
                disabled={receiptLoading}
                className="px-4 py-2 rounded bg-[#0d2a45] text-white dark:bg-amber-500 dark:text-slate-950 font-bold text-xs disabled:opacity-40 flex items-center gap-1.5"
              >
                {receiptLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Printer className="w-3.5 h-3.5" />}
                {ar ? 'طباعة الإيصال' : 'Print receipt'}
              </button>
              <button onClick={onClose} className="px-5 py-2 rounded border font-bold text-xs">
                {ar ? 'إغلاق' : 'Close'}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="p-2.5 sm:p-4 overflow-y-auto flex-1">
              <div className="grid gap-2 sm:gap-3 md:grid-cols-[1.05fr_1fr]">
                {/* ===== Column 1: guest + direction + amount ===== */}
                <div className="space-y-2 sm:space-y-2.5">
                  <h4 className="font-extrabold text-[13px] text-slate-700 dark:text-slate-200 hidden md:block">
                    {ar ? 'النزيل والاتجاه' : 'Guest & direction'}
                  </h4>
                  <div>
                    <label className={labelCls}>{ar ? 'النزيل' : 'Guest'}</label>
                    <select value={guestSel} onChange={(e) => pickGuest(e.target.value)} className={`${inputCls} font-bold`}>
                      <option value="walkin">{ar ? 'زبون من الخارج (walk-in)' : 'Walk-in customer'}</option>
                      {inHouse.map((st) => (
                        <option key={st.id} value={String(st.id)}>
                          {ar ? 'غرفة' : 'Room'} {st.room_number} — {st.full_name_ar || st.full_name}
                        </option>
                      ))}
                    </select>
                  </div>
                  {guestSel === 'walkin' && (
                    <div>
                      <label className={labelCls}>{ar ? 'اسم الزبون *' : 'Customer name *'}</label>
                      <input
                        value={guestName}
                        onChange={(e) => setGuestName(e.target.value)}
                        className={inputCls}
                        placeholder={ar ? 'اسم الزبون' : 'Customer name'}
                      />
                    </div>
                  )}
                  {guestSel !== 'walkin' && (
                    <div className="text-[11px] text-slate-500">
                      {ar ? 'النزيل:' : 'Guest:'} <strong className="text-slate-800 dark:text-slate-200">{guestName}</strong>
                      {roomNumber && (
                        <>
                          {' • '}
                          {ar ? 'غرفة' : 'Room'} <strong className="text-slate-800 dark:text-slate-200">{roomNumber}</strong>
                        </>
                      )}
                    </div>
                  )}
                  <div>
                    <label className={labelCls}>{ar ? 'الاتجاه' : 'Direction'}</label>
                    <div className="grid grid-cols-2 gap-2">
                      {(
                        [
                          ['FOREIGN_TO_BASE', ar ? 'أجنبي ← جنيه' : 'Foreign → base', ar ? 'الزبون يدي عملة أجنبية وياخد جنيه' : 'Guest gives foreign, takes base'],
                          ['BASE_TO_FOREIGN', ar ? 'جنيه ← أجنبي' : 'Base → foreign', ar ? 'الزبون يدي جنيه وياخد عملة أجنبية' : 'Guest gives base, takes foreign']
                        ] as Array<[ExchangeDirection, string, string]>
                      ).map(([d, title, sub]) => (
                        <button
                          key={d}
                          type="button"
                          onClick={() => setDirection(d)}
                          className={`px-2.5 py-2 rounded-xl border-2 text-start cursor-pointer ${
                            direction === d
                              ? 'border-[#c9a227] bg-amber-50 dark:bg-amber-900/20'
                              : 'border-slate-200 dark:border-slate-700 hover:border-amber-300'
                          }`}
                        >
                          <span className="block font-extrabold text-xs">{title}</span>
                          <span className="block text-[11px] text-slate-500 mt-0.5 leading-snug">{sub}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="grid grid-cols-[1fr_1.4fr] gap-2">
                    <div>
                      <label className={labelCls}>{ar ? 'العملة الأجنبية' : 'Foreign currency'}</label>
                      <select
                        value={foreignCurrency}
                        onChange={(e) => setForeignCurrency(e.target.value)}
                        className={`${inputCls} font-bold`}
                      >
                        {(options?.foreignCurrencies ?? []).map((c) => (
                          <option key={c.code} value={c.code}>
                            {c.code} — {c.nameAr}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className={labelCls}>{ar ? 'المبلغ الأجنبي' : 'Foreign amount'}</label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        inputMode="decimal"
                        value={foreignAmount}
                        onChange={(e) => setForeignAmount(e.target.value)}
                        className={`${inputCls} !py-1.5 !text-base font-black text-center`}
                        placeholder="0.00"
                        autoFocus
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {QUICK_AMOUNTS.map((q) => (
                      <button
                        key={q}
                        type="button"
                        onClick={() => setForeignAmount(String(q))}
                        className="px-2 py-1 rounded-md border border-slate-300 dark:border-slate-600 text-[11px] font-bold hover:border-amber-500 hover:text-amber-700 dark:hover:text-amber-400 cursor-pointer"
                      >
                        {q}
                      </button>
                    ))}
                    {selectedForeign && (
                      <span className="ms-auto text-[11px] text-slate-500 self-center">
                        {ar ? 'حاوية:' : 'Container:'} {selectedForeign.nameAr}
                      </span>
                    )}
                  </div>
                  <div>
                    <label className={labelCls}>{ar ? 'طريقة الاعتماد *' : 'Approval method *'}</label>
                    <div className="space-y-1.5">
                      <label className="flex items-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1.5 cursor-pointer text-xs">
                        <input
                          type="radio"
                          name="exchange-approval"
                          checked={approvalMethod === 'SYSTEM'}
                          onChange={() => setApprovalMethod('SYSTEM')}
                          className="accent-amber-600"
                        />
                        <span className="font-bold">{ar ? 'اعتماد من مركز الموافقات' : 'Approval from the Approvals Center'}</span>
                        <span className="text-slate-500 text-[11px]">{ar ? '(تنتظر اعتماد المدير)' : '(waits for manager approval)'}</span>
                      </label>
                      <label className="flex items-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1.5 cursor-pointer text-xs">
                        <input
                          type="radio"
                          name="exchange-approval"
                          checked={approvalMethod === 'PHONE'}
                          onChange={() => setApprovalMethod('PHONE')}
                          className="accent-amber-600"
                        />
                        <span className="font-bold">{ar ? 'موافقة هاتفية من الإدارة' : 'Phone approval from management'}</span>
                        <span className="text-slate-500 text-[11px]">{ar ? '(تُنفَّذ فورًا)' : '(executes immediately)'}</span>
                      </label>
                    </div>
                    {approvalMethod === 'PHONE' && (
                      <input
                        value={approverName}
                        onChange={(e) => setApproverName(e.target.value)}
                        className={`${inputCls} mt-1.5`}
                        placeholder={ar ? 'اسم المدير اللي وافق بالتليفون *' : 'Name of the manager who approved by phone *'}
                      />
                    )}
                  </div>
                  {/* Notes stay on tablet/desktop — on phones the window
                      must fit without scrolling, so they are hidden there. */}
                  <div className="hidden sm:block">
                    <label className={labelCls}>{ar ? 'ملاحظات' : 'Notes'}</label>
                    <input value={notes} onChange={(e) => setNotes(e.target.value)} className={inputCls} />
                  </div>
                </div>

                {/* ===== Column 2: live quote ===== */}
                <div className="space-y-2 sm:space-y-2.5">
                  <h4 className="font-extrabold text-[13px] text-slate-700 dark:text-slate-200 hidden md:flex items-center gap-2">
                    {ar ? 'معاينة الصرافة' : 'Exchange quote'}
                    {quoteLoading && <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-600" />}
                  </h4>
                  {quoteError && (
                    <p className="text-[11px] rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-900/60 text-amber-800 dark:text-amber-200 px-2.5 py-2">
                      {quoteError}
                    </p>
                  )}
                  {!quote && !quoteError && !quoteLoading && (
                    <p className="text-slate-500 text-xs">
                      {foreignAmount.trim() === ''
                        ? ar
                          ? 'أدخل المبلغ الأجنبي لعرض المعاينة.'
                          : 'Enter the foreign amount to see the quote.'
                        : ar
                          ? 'أدخل مبلغًا أكبر من صفر لعرض المعاينة.'
                          : 'Enter an amount greater than zero to see the quote.'}
                    </p>
                  )}
                  {quote && (
                    <div className="space-y-2 text-xs">
                      {/* Big base-equivalent banner */}
                      <div className="rounded-xl border-2 border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-900/20 px-3 py-2.5 text-center">
                        <div className="text-[11px] font-bold text-emerald-700 dark:text-emerald-300">
                          {direction === 'FOREIGN_TO_BASE'
                            ? ar
                              ? 'الزبون يستلم بالجنيه'
                              : 'Guest receives in base currency'
                            : ar
                              ? 'الزبون يدفع بالجنيه'
                              : 'Guest pays in base currency'}
                        </div>
                        <div className="font-black text-xl sm:text-2xl text-emerald-700 dark:text-emerald-300 font-mono">
                          {quote.baseAmount !== null ? fmtMoney(quote.baseAmount, quote.baseCurrency) : '—'}
                        </div>
                        <div className="text-[11px] text-slate-500">
                          {ar ? 'مقابل' : 'for'} {fmtMoney(quote.foreignAmount, quote.foreignCurrency)}
                        </div>
                      </div>
                      <div className="rounded-xl border border-slate-200 dark:border-slate-700 p-2.5 space-y-1">
                        <div className="flex justify-between gap-2">
                          <span className="text-slate-500">{ar ? 'سعر الصرف' : 'FX rate'}</span>
                          <strong>
                            {quote.fxRate !== null ? fmtRate(quote.fxRate) : '—'}{' '}
                            <span className="text-slate-500 font-normal">({fxSourceLabel(quote.fxSource)})</span>
                          </strong>
                        </div>
                        {quote.fxRateAt && (
                          <div className="flex justify-between gap-2">
                            <span className="text-slate-500">{ar ? 'وقت السعر' : 'Rate time'}</span>
                            <span>{new Date(quote.fxRateAt).toLocaleString(ar ? 'ar-EG' : 'en-GB')}</span>
                          </div>
                        )}
                        <div className="flex justify-between gap-2">
                          <span className="text-slate-500">{ar ? 'من' : 'From'}</span>
                          <strong className="text-end">
                            {quote.fromContainerNameAr ?? '—'} ({quote.fromContainerCurrency ?? '—'})
                          </strong>
                        </div>
                        <div className="flex justify-between gap-2">
                          <span className="text-slate-500">{ar ? 'إلى' : 'To'}</span>
                          <strong className="text-end">
                            {quote.toContainerNameAr ?? '—'} ({quote.toContainerCurrency ?? '—'})
                          </strong>
                        </div>
                        <div className="flex justify-between gap-2 font-mono">
                          <span className="text-slate-500">
                            {ar ? `حصة ${quote.boxNameAr} قبل / بعد` : `Portion in ${quote.boxNameAr} before / after`}
                          </span>
                          <span>
                            {quote.sourcePortion !== null ? fmtMoney(quote.sourcePortion, quote.fromContainerCurrency ?? quote.baseCurrency) : '—'} ←{' '}
                            {quote.sourcePortionAfter !== null ? fmtMoney(quote.sourcePortionAfter, quote.fromContainerCurrency ?? quote.baseCurrency) : '—'}
                          </span>
                        </div>
                      </div>
                      {quote.issues.length === 0 ? (
                        <p className="flex items-center gap-1.5 text-emerald-600 font-bold">
                          <CheckCircle2 className="w-4 h-4" />
                          {ar ? 'كل البيانات سليمة — جاهز للتنفيذ' : 'Everything checks out — ready to execute'}
                        </p>
                      ) : (
                        <ul className="space-y-1">
                          {quote.issues.map((iss, i) => (
                            <li
                              key={`${iss.code}-${i}`}
                              className="flex items-start gap-1.5 text-rose-600 font-bold bg-rose-50 dark:bg-rose-900/20 rounded-lg px-2 py-1.5"
                            >
                              <AlertTriangle className="w-4 h-4 shrink-0 mt-px" />
                              <span>
                                {iss.code === 'FX_RATE_UNKNOWN' && !iss.message
                                  ? ar
                                    ? 'لا يوجد سعر صرف مخزّن — حدّث الأسعار من صفحة الخزائن أولًا'
                                    : 'No stored FX rate — update rates from the Cash page first'
                                  : iss.message}
                                {iss.maxAvailable !== undefined && (
                                  <span className="block text-slate-600 dark:text-slate-300 font-normal">
                                    {ar ? 'المتاح: ' : 'Available: '}
                                    {fmtMoney(iss.maxAvailable, quote.fromContainerCurrency ?? quote.baseCurrency)}
                                  </span>
                                )}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
            <div className="px-4 py-2 sm:py-3 border-t border-slate-200 dark:border-slate-800 shrink-0">
              {submitError && <p className="text-[11px] text-rose-600 font-bold mb-2">{submitError}</p>}
              <p className="text-[11px] text-slate-500 mb-2 hidden sm:block">
                {ar
                  ? 'تُنفَّذ الصرافة بسعر الصرف المخزّن، وتُرحَّل قيودها على درج الاستقبال. الموافقة الهاتفية تُنفَّذ فورًا ويُسجَّل اسم المدير؛ اعتماد المركز ينتظر موافقة المدير قبل تحريك أي أموال.'
                  : 'The exchange runs at the stored FX rate and posts to the front-desk drawer. Phone approval executes immediately with the manager’s name recorded; Center approval waits for the manager before any money moves.'}
              </p>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={onClose} className="px-4 py-2 rounded border font-bold text-xs">
                  {ar ? 'إلغاء' : 'Cancel'}
                </button>
                <button
                  type="button"
                  onClick={submit}
                  disabled={!canSubmit}
                  className="px-5 py-2 rounded bg-[#0d2a45] text-white dark:bg-amber-500 dark:text-slate-950 font-bold text-xs disabled:opacity-40 flex items-center gap-1.5"
                >
                  {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  {submitting
                    ? ar
                      ? 'جارٍ التنفيذ…'
                      : 'Submitting…'
                    : approvalMethod === 'PHONE'
                      ? ar
                        ? 'تنفيذ الصرافة'
                        : 'Execute exchange'
                      : ar
                        ? 'إرسال للاعتماد'
                        : 'Send for approval'}
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Receipt — full row fetched by id, official Kelany header. */}
      {printOpen && receipt && (
        <PrintModal
          open={printOpen}
          onClose={() => setPrintOpen(false)}
          title={ar ? 'سند صرف عملة' : 'Currency Exchange Voucher'}
          lang={lang}
          property={property}
        >
          <div dir={ar ? 'rtl' : 'ltr'} className="space-y-4">
            <div className="grid grid-cols-2 gap-3 text-sm">
              <div>
                <div className="text-[11px] text-slate-500">{ar ? 'رقم السند' : 'Voucher no.'}</div>
                <div className="font-mono font-black">{receipt.voucherNumber ?? receipt.exchangeNumber}</div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">{ar ? 'رقم العملية' : 'Exchange no.'}</div>
                <div className="font-mono font-black">{receipt.exchangeNumber}</div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">{ar ? 'التاريخ' : 'Date'}</div>
                <div className="font-bold">
                  {receipt.createdAt
                    ? new Date(receipt.createdAt).toLocaleString(ar ? 'ar-EG' : 'en-GB')
                    : receipt.executedAt
                      ? new Date(receipt.executedAt).toLocaleString(ar ? 'ar-EG' : 'en-GB')
                      : new Date().toLocaleString(ar ? 'ar-EG' : 'en-GB')}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">{ar ? 'الحالة' : 'Status'}</div>
                <div className="font-bold">{receipt.status}</div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">{ar ? 'النزيل' : 'Guest'}</div>
                <div className="font-bold">
                  {receipt.guestName}
                  {receipt.roomNumber ? ` — ${ar ? 'غرفة' : 'Room'} ${receipt.roomNumber}` : ''}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">{ar ? 'درج الاستقبال' : 'Front-desk drawer'}</div>
                <div className="font-bold">{receipt.boxNameAr ?? options?.fdBoxName ?? '—'}</div>
              </div>
            </div>
            <div className="rounded-xl border p-3 space-y-1.5 bg-slate-50">
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">{ar ? 'الاتجاه' : 'Direction'}</span>
                <strong>{directionLabel(receipt.direction)}</strong>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">{ar ? 'المبلغ الأجنبي' : 'Foreign amount'}</span>
                <strong className="font-mono">{fmtMoney(receipt.foreignAmount, receipt.foreignCurrency)}</strong>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">{ar ? 'المقابل بالعملة الأساسية' : 'Base equivalent'}</span>
                <strong className="font-mono text-emerald-700">{fmtMoney(receipt.baseAmount, receipt.baseCurrency)}</strong>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">{ar ? 'سعر الصرف' : 'FX rate'}</span>
                <strong>
                  {receipt.fxRate !== null ? fmtRate(receipt.fxRate) : '—'}{' '}
                  <span className="text-slate-500 font-normal">({fxSourceLabel(receipt.fxSource)})</span>
                </strong>
              </div>
              {receipt.fxRateAt && (
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">{ar ? 'وقت السعر' : 'Rate time'}</span>
                  <span>{new Date(receipt.fxRateAt).toLocaleString(ar ? 'ar-EG' : 'en-GB')}</span>
                </div>
              )}
              {receipt.journalNumber ? (
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">{ar ? 'قيد اليومية' : 'Journal entry'}</span>
                  <strong className="font-mono">{receipt.journalNumber}</strong>
                </div>
              ) : (
                receipt.journalEntryId !== null &&
                receipt.journalEntryId !== undefined && (
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-500">{ar ? 'قيد اليومية' : 'Journal entry'}</span>
                    <strong className="font-mono">{receipt.journalEntryId}</strong>
                  </div>
                )
              )}
            </div>
            <div className="grid grid-cols-2 gap-3 text-sm">
              <div>
                <div className="text-[11px] text-slate-500">{ar ? 'سجّلها' : 'Recorded by'}</div>
                <div className="font-bold">{receipt.requesterName ?? '—'}</div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">{ar ? 'اعتمدها' : 'Approved by'}</div>
                <div className="font-bold">
                  {receipt.approvalMethod === 'PHONE'
                    ? `${receipt.approverName ?? '—'} (${ar ? 'موافقة هاتفية' : 'phone approval'})`
                    : `${receipt.approverUserName ?? (ar ? 'بانتظار الاعتماد' : 'pending approval')} (${ar ? 'مركز الموافقات' : 'Approvals Center'})`}
                </div>
              </div>
            </div>
            {receipt.notes && (
              <div className="text-sm">
                <div className="text-[11px] text-slate-500">{ar ? 'ملاحظات' : 'Notes'}</div>
                <div>{receipt.notes}</div>
              </div>
            )}
          </div>
        </PrintModal>
      )}
    </div>
  );
};
