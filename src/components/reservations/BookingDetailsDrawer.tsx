import React, { useEffect, useState } from 'react';
import {
  X, BedDouble, User, CreditCard, History, FileText, LogIn, LogOut,
  Edit3, XCircle, Printer, Layers, Building2, CheckCircle2, Clock, PenLine, ConciergeBell, ScanText, MessageCircle
} from 'lucide-react';
import type { Lang, UserSession } from '../../types';
import { apiFetch } from '../../lib/api';
import { fmtMoney } from '../../i18n';
import { OcrScanModal } from '../OcrScanModal';
import { confirmedCollectedOf, guestDueOf } from '../../lib/guestDue';
import { tentativeDeadlineLabel, whatsAppConfirmationLink, type ConfirmationData } from '../../lib/bookingConfirmation';
import { BookingConfirmationModal } from './BookingConfirmationModal';
import { BOOKING_STATUS_META, STAY_STATUS_META, RateLines, PendingRateBadge, bookingPendingRates, ChannelBadge, ChannelRow, channelStayTotals, channelSettlementStatus, resolveChannel, type BookingRow, type StaySummary, type ChannelSource } from './BookingCard';
import type { ServicesSummary } from './MultiCurrencyPaymentModal';
import { errMessage } from '../../lib/errors';
import { statusLabel } from '../../lib/statusAr';

interface AuditLogEntry {
  id: number;
  username: string;
  action: string;
  message_ar: string;
  entity_label: string;
  entity_type: string;
  entity_id: number | string;
  reason: string;
  before_json: string | null;
  after_json: string | null;
  created_at: string;
}

interface BookingDetailPayload {
  booking: {
    id: number;
    booking_number: string;
    status: string;
    currency: string;
    discount_type: string;
    discount_value: number;
    deposit_expected: number;
    tax_exempt: number;
    notes: string;
    created_at: string;
    full_name: string;
    full_name_ar: string;
    phone: string;
    id_number: string;
    nationality: string;
    half_day_mode?: string;
    group_code?: string;
    group_name?: string;
    /** Booking channel (migration 028) — bk.* carries channel_id /
        collection_mode / external_reservation_code; channel_code and
        names come from the channel money endpoint until the backend
        joins them on the detail payload. */
    channel_id?: number | null;
    channel_code?: string | null;
    channel_name_ar?: string | null;
    channel_name_en?: string | null;
    collection_mode?: string | null;
    external_reservation_code?: string | null;
    source_name_ar?: string;
    source_name_en?: string;
    /** Tentative confirmation deadline (migration 054). */
    tentative_deadline_at?: string | null;
    tentative_warned_at?: string | null;
    is_blacklisted?: number | boolean;
    blacklist_reason?: string;
  };
  stays: Array<StaySummary & {
    discount_amount: number;
    subtotal_room: number;
    tax_amount: number;
    service_charge_amount: number;
    guests: Array<{ id: number; guest_code: string; full_name: string; full_name_ar: string; phone: string; is_primary: number }>;
  }>;
  charges: Array<{ id: number; charge_type: string; description_ar: string; description_en: string; total_amount: number; charge_date: string }>;
  payments: Array<{
    id: number; payment_number: string; direction: string; payment_method: string;
    amount: number; currency: string; status: string; gateway_status: string;
    cash_box_name_ar: string; cash_box_name_en: string; notes: string; created_at: string;
  }>;
  history: Array<{ id: number; action: string; details: string; user_name: string; created_at: string }>;
  financials: BookingRow['financials'];
}

interface BookingDetailsDrawerProps {
  bookingId: number | null;
  lang: Lang;
  currency: string;
  user: UserSession;
  onClose: () => void;
  onStayAction: (booking: BookingRow, stay: StaySummary, action: 'checkin' | 'checkout' | 'edit' | 'cancel') => void;
  onOpenPayment: (booking: BookingRow) => void;
  onPrint: (booking: BookingRow) => void;
  /** Print the stay's guest documents (per-stay sheet). Optional. */
  onPrintStayDocuments?: (booking: BookingRow) => void;
  onOpenEdit?: (booking: BookingRow) => void;
  refreshKey?: number;
}

export const BookingDetailsDrawer: React.FC<BookingDetailsDrawerProps> = ({
  bookingId, lang, currency, user, onClose, onStayAction, onOpenPayment, onPrint, onPrintStayDocuments, onOpenEdit, refreshKey
}) => {
  const ar = lang === 'ar';
  const [data, setData] = useState<BookingDetailPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [tab, setTab] = useState<'overview' | 'stays' | 'finance' | 'history'>('overview');
  const [services, setServices] = useState<ServicesSummary | null>(null);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  // Channel money split (channel nights vs direct extension nights) — only
  // fetched when the booking belongs to a channel. Shape mirrors the
  // /api/channels/bookings/:id/money endpoint (raw stay rows + totals).
  const [channelMoney, setChannelMoney] = useState<{
    channelName?: string; channelGross?: number; channelCommission?: number; channelNet?: number;
    extensionTotal?: number; outstanding?: number;
    channelStays?: { id: number; room_number: string; check_in_date: string; check_out_date: string; nightly_rate: number; channel_gross: number; channel_commission: number; channel_net_receivable: number; status: string }[];
    extensionStays?: { id: number; room_number: string; check_in_date: string; check_out_date: string; nightly_rate: number; total_room_amount: number; half_day_amount?: number; status: string }[];
    booking?: { collection_mode?: string; channel_code?: string; channel_name_ar?: string; channel_name_en?: string; channel_id?: number | null; external_reservation_code?: string | null };
  } | null>(null);

  const perms = new Set(user.permissions);
  const canOperate = perms.has('frontdesk.operate');
  const canEdit = perms.has('reservations.edit');
  const canCancel = perms.has('reservations.cancel');
  const canPay = perms.has('payments.record');
  const canScanId = perms.has('ocr.scan');
  // Track 4 OCR (WP-6): scan an ID/passport for this booking's primary guest.
  const [ocrOpen, setOcrOpen] = useState(false);
  const [ocrReloadKey, setOcrReloadKey] = useState(0);
  // Tentative deadline panel (batch C): confirm / extend / reverse,
  // all through the audited endpoints; errors in Arabic from server.
  const [statusBusy, setStatusBusy] = useState(false);
  const [statusError, setStatusError] = useState('');
  const [extendHours, setExtendHours] = useState('6');
  const [confirmPrintOpen, setConfirmPrintOpen] = useState(false);

  // Escape closes the modal (the X button was the only way out).
  // The OCR scan modal on top handles its own Escape; only close here
  // when it is not open.
  useEffect(() => {
    if (!bookingId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !ocrOpen) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [bookingId, ocrOpen, onClose]);
  const primaryGuestId = data?.stays
    .flatMap((s) => s.guests || [])
    .find((g) => g.is_primary === 1)?.id ?? null;

  useEffect(() => {
    if (!bookingId) { setData(null); setServices(null); setAuditLogs([]); return; }
    setLoading(true);
    apiFetch<BookingDetailPayload>(`/api/reservations/bookings/${bookingId}`)
      .then(setData)
      .catch(() => setData(null))
      .finally(() => setLoading(false));
    // Services summary (folio charges) — fetched lazily per booking, never on list load.
    apiFetch<ServicesSummary>(`/api/reservations/bookings/${bookingId}/services`)
      .then(setServices)
      .catch(() => setServices(null));
    // Arabic audit log. Server returns { audit: [...] }.
    apiFetch<{ audit?: AuditLogEntry[]; logs?: AuditLogEntry[] }>(`/api/reservations/bookings/${bookingId}/audit`)
      .then(res => setAuditLogs(res.audit || res.logs || []))
      .catch(() => setAuditLogs([]));
    // Channel money split (channel vs direct extension nights).
    setChannelMoney(null);
    apiFetch<any>(`/api/channels/bookings/${bookingId}/money`)
      .then(setChannelMoney)
      .catch(() => setChannelMoney(null));
  }, [bookingId, refreshKey, ocrReloadKey]);

  const reloadDetail = () => setOcrReloadKey((k) => k + 1);
  const postStatus = async (status: 'CONFIRMED' | 'TENTATIVE') => {
    if (!bookingId) return;
    setStatusBusy(true);
    setStatusError('');
    try {
      await apiFetch(`/api/reservations/bookings/${bookingId}/status`, {
        method: 'POST', idempotent: true, body: JSON.stringify({ status })
      });
      reloadDetail();
    } catch (e: unknown) {
      setStatusError(errMessage(e));
    } finally {
      setStatusBusy(false);
    }
  };
  const extendDeadline = async (hours: number) => {
    if (!bookingId) return;
    setStatusBusy(true);
    setStatusError('');
    try {
      await apiFetch(`/api/reservations/bookings/${bookingId}/tentative-extend`, {
        method: 'POST', idempotent: true, body: JSON.stringify({ hours })
      });
      reloadDetail();
    } catch (e: unknown) {
      setStatusError(errMessage(e));
    } finally {
      setStatusBusy(false);
    }
  };

  if (!bookingId) return null;

  const asBookingRow = (): BookingRow | null => {
    if (!data) return null;
    return {
      ...data.booking,
      stays: data.stays,
      financials: data.financials
    };
  };

  const sm = data ? (BOOKING_STATUS_META[data.booking.status] || { ar: 'حالة غير معروفة', en: 'Unknown status', cls: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300' }) : BOOKING_STATUS_META.CONFIRMED;
  // Guest-account rule (see src/lib/guestDue.ts): pending counts as
  // collected on the guest — the drawer shows the guest's remaining,
  // never the official (approved-only) balance, in guest-facing lines.
  const finGuestDue = data ? guestDueOf(data.financials) : 0;
  const finPending = data ? (data.financials.pendingApprovalAmount || 0) : 0;
  const finConfirmed = data ? confirmedCollectedOf(data.financials) : 0;
  const totalRoomSum = data ? data.stays.filter(s => s.status !== 'CANCELLED').reduce((s, x) => s + x.total_room_amount, 0) : 0;
  const totalTax = data ? data.stays.filter(s => s.status !== 'CANCELLED').reduce((s, x) => s + (x.tax_amount || 0), 0) : 0;
  const totalSvc = data ? data.stays.filter(s => s.status !== 'CANCELLED').reduce((s, x) => s + (x.service_charge_amount || 0), 0) : 0;
  const totalSub = data ? data.stays.filter(s => s.status !== 'CANCELLED').reduce((s, x) => s + (x.subtotal_room || 0), 0) : 0;
  const confirmationData = (): ConfirmationData | null => {
    if (!data) return null;
    const live = data.stays.filter((x) => x.status !== 'CANCELLED');
    const minIn = live.map((x) => x.check_in_date).sort()[0] || '';
    const maxOut = live.map((x) => x.check_out_date).sort().slice(-1)[0] || '';
    const nights = minIn && maxOut
      ? Math.max(1, Math.round((new Date(maxOut).getTime() - new Date(minIn).getTime()) / 86400000))
      : 1;
    return {
      bookingNumber: data.booking.booking_number,
      guestName: data.booking.full_name_ar || data.booking.full_name,
      roomNumbers: live.map((x) => `#${x.room_number}`),
      checkInDate: minIn,
      checkOutDate: maxOut,
      nights,
      total: Math.max(data.financials.totalCharges + data.financials.plannedUnpostedRoomAmount, totalRoomSum),
      paid: finConfirmed,
      pending: finPending,
      due: finGuestDue,
      currency: data.booking.currency || currency,
      status: data.booking.status,
      tentativeDeadlineAt: data.booking.tentative_deadline_at ?? null
    };
  };

  return (
    <div className="fixed inset-0 bg-black/55 backdrop-blur-xs z-50 flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 w-full max-w-3xl max-h-[92dvh] flex flex-col shadow-2xl rounded-2xl border border-slate-200 dark:border-slate-700">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
          {data ? (
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="font-extrabold text-base text-slate-900 dark:text-white truncate">
                  {data.booking.full_name_ar || data.booking.full_name}
                </h3>
                <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${sm.cls}`}>
                  {ar ? sm.ar : sm.en}
                </span>
              </div>
              <div className="text-xs text-slate-500 font-mono mt-0.5">
                {data.booking.booking_number} • {data.booking.created_at.slice(0, 10)}
              </div>
            </div>
          ) : (
            <div className="font-bold text-sm">{ar ? 'تفاصيل الحجز' : 'Booking Details'}</div>
          )}
          <div className="flex items-center gap-2">
            {data && (
              <>
                {canPay && data.booking.status !== 'CANCELLED' && finGuestDue > 0.01 && (
                  <button onClick={() => { const b = asBookingRow(); if (b) onOpenPayment(b); }} className="btn-xs btn-green flex items-center gap-1">
                    <CreditCard className="w-3.5 h-3.5" /> {ar ? 'دفعة' : 'Pay'}
                  </button>
                )}
                {canPay && data.booking.status !== 'CANCELLED' && finGuestDue <= 0.01 && finPending > 0 && (
                  <span className="btn-xs flex items-center gap-1 bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 border border-amber-300 dark:border-amber-700">
                    <Clock className="w-3.5 h-3.5" /> {ar ? 'بانتظار التأكيد' : 'Awaiting confirmation'}
                  </span>
                )}
                {canEdit && onOpenEdit && data.booking.status !== 'CANCELLED' && (
                  <button onClick={() => { const b = asBookingRow(); if (b) onOpenEdit(b); }} className="btn-xs bg-blue-600 text-white flex items-center gap-1">
                    <PenLine className="w-3.5 h-3.5" /> {ar ? 'تعديل الحجز' : 'Edit Booking'}
                  </button>
                )}
                {canScanId && data.booking.status !== 'CANCELLED' && (
                  <button onClick={() => setOcrOpen(true)} className="btn-xs bg-amber-500 text-slate-950 flex items-center gap-1">
                    <ScanText className="w-3.5 h-3.5" /> {ar ? 'مسح بطاقة' : 'Scan ID'}
                  </button>
                )}
                {(() => {
                  const conf = confirmationData();
                  const wa = conf ? whatsAppConfirmationLink(data.booking.phone, conf) : null;
                  return wa ? (
                    <a href={wa} target="_blank" rel="noreferrer" className="btn-xs bg-emerald-600 text-white flex items-center gap-1">
                      <MessageCircle className="w-3.5 h-3.5" /> {ar ? 'واتساب' : 'WhatsApp'}
                    </a>
                  ) : null;
                })()}
                <button onClick={() => setConfirmPrintOpen(true)} className="btn-xs bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 flex items-center gap-1">
                  <Printer className="w-3.5 h-3.5" /> {ar ? 'تأكيد الحجز' : 'Confirmation'}
                </button>
                <button onClick={() => { const b = asBookingRow(); if (b) onPrint(b); }} className="btn-xs bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 flex items-center gap-1">
                  <Printer className="w-3.5 h-3.5" /> {ar ? 'طباعة' : 'Print'}
                </button>
                {onPrintStayDocuments && perms.has('guests.view') && (
                  <button onClick={() => { const b = asBookingRow(); if (b) onPrintStayDocuments(b); }} className="btn-xs bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 flex items-center gap-1">
                    <Printer className="w-3.5 h-3.5" /> {ar ? 'وثائق النزلاء' : 'Guest documents'}
                  </button>
                )}
              </>
            )}
            <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Sub-tabs */}
        <div className="px-5 pt-2 border-b border-slate-200 dark:border-slate-800 flex gap-4 text-xs font-bold overflow-x-auto">
          {[
            { id: 'overview', label: ar ? 'الملخص والنزلاء' : 'Summary & Guests', icon: User },
            { id: 'stays', label: ar ? `الغرف (${data?.stays.length || 0})` : `Rooms (${data?.stays.length || 0})`, icon: BedDouble },
            { id: 'finance', label: ar ? 'الحساب والدفعات' : 'Billing & Payments', icon: CreditCard },
            { id: 'history', label: ar ? 'سجل العمليات' : 'Audit Log', icon: History }
          ].map(tItem => {
            const Icon = tItem.icon;
            const active = tab === tItem.id;
            return (
              <button
                key={tItem.id}
                onClick={() => setTab(tItem.id as typeof tab)}
                className={`pb-2.5 flex items-center gap-1.5 border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                  active ? 'border-blue-600 text-blue-600 dark:text-blue-400' : 'border-transparent text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'
                }`}
              >
                <Icon className="w-3.5 h-3.5" /> {tItem.label}
              </button>
            );
          })}
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {loading || !data ? (
            <div className="py-12 text-center text-xs text-slate-500">{ar ? 'جاري التحميل...' : 'Loading...'}</div>
          ) : (
            <>
              {/* Pending rate-override request: the current rate stays in
                  force until the manager approves — the requested rate is
                  never shown as the price. */}
              {(() => {
                const pending = bookingPendingRates({ ...asBookingRow()!, stays: data.stays } as BookingRow);
                if (pending.length === 0) return null;
                return (
                  <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-800 text-[11px] text-amber-700 dark:text-amber-300 font-bold flex flex-wrap items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5 shrink-0" />
                    <span>{ar ? 'يوجد طلب خفض سعر معلّق بانتظار اعتماد المدير — السعر الحالي لم يتغيّر:' : 'A rate-reduction request awaits manager approval — the current rate is unchanged:'}</span>
                    {pending.map((p, i) => <PendingRateBadge key={i} request={p} ar={ar} currency={data.booking.currency || currency} />)}
                  </div>
                );
              })()}
              {/* Tentative deadline panel (batch C): deadline countdown,
                  one-tap confirm, extend, and reverse-to-tentative for
                  a confirmed booking (server guards surface in Arabic:
                  payments/posted charges refuse the reverse). */}
              {(data.booking.status === 'TENTATIVE' || data.booking.status === 'CONFIRMED') && (
                <div className={`p-3 rounded-xl border text-xs space-y-2 ${data.booking.status === 'TENTATIVE' ? 'bg-amber-50 dark:bg-amber-900/20 border-amber-300 dark:border-amber-800' : 'bg-slate-50 dark:bg-slate-800/50 border-slate-200 dark:border-slate-700'}`}>
                  {data.booking.status === 'TENTATIVE' ? (
                    <>
                      <div className="font-extrabold text-amber-800 dark:text-amber-200 flex items-center gap-1.5">
                        <Clock className="w-4 h-4" />
                        {ar ? 'حجز قيد الانتظار — الغرفة محجوزة ولا يُحسب إيرادًا مؤكدًا' : 'Tentative booking — room held, not confirmed revenue'}
                      </div>
                      <div className="font-bold text-amber-700 dark:text-amber-300">
                        {data.booking.tentative_deadline_at
                          ? (ar ? `ينتهي التأكيد: ${tentativeDeadlineLabel(data.booking.tentative_deadline_at)} — بعدها يُحرَّر الحجز تلقائيًا ما لم يُؤكَّد` : `Confirm by: ${tentativeDeadlineLabel(data.booking.tentative_deadline_at)} — then it is released automatically unless confirmed`)
                          : (ar ? 'لا توجد مهلة تأكيد مسجلة لهذا الحجز — مدّد المهلة لتحديد واحدة، أو أكّد الحجز.' : 'No confirmation deadline recorded — extend to set one, or confirm the booking.')}
                      </div>
                      {canEdit && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button onClick={() => postStatus('CONFIRMED')} disabled={statusBusy} className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold cursor-pointer disabled:opacity-50">
                            {statusBusy ? (ar ? 'جاري التنفيذ...' : 'Working...') : (ar ? 'تأكيد الحجز' : 'Confirm booking')}
                          </button>
                          <button onClick={() => extendDeadline(6)} disabled={statusBusy} className="px-2.5 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-slate-950 font-bold cursor-pointer disabled:opacity-50">
                            {ar ? 'تمديد +6 ساعات' : 'Extend +6h'}
                          </button>
                          <button onClick={() => extendDeadline(24)} disabled={statusBusy} className="px-2.5 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-slate-950 font-bold cursor-pointer disabled:opacity-50">
                            {ar ? 'تمديد +24 ساعة' : 'Extend +24h'}
                          </button>
                          <span className="flex items-center gap-1">
                            <input
                              type="number" min={1} max={720} value={extendHours}
                              onChange={(e) => setExtendHours(e.target.value)}
                              className="w-16 px-2 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                              aria-label={ar ? 'ساعات التمديد' : 'Extend hours'}
                            />
                            <button onClick={() => extendDeadline(Number(extendHours))} disabled={statusBusy} className="px-2.5 py-1.5 rounded-lg border border-amber-400 text-amber-800 dark:text-amber-200 font-bold cursor-pointer disabled:opacity-50">
                              {ar ? 'تمديد بالساعات' : 'Extend by hours'}
                            </button>
                          </span>
                        </div>
                      )}
                    </>
                  ) : (
                    canEdit && (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-slate-600 dark:text-slate-300">{ar ? 'حجز مؤكد' : 'Confirmed booking'}</span>
                        <button onClick={() => postStatus('TENTATIVE')} disabled={statusBusy} className="px-2.5 py-1.5 rounded-lg border border-amber-400 text-amber-800 dark:text-amber-200 font-bold cursor-pointer disabled:opacity-50">
                          {ar ? 'إعادة إلى قيد الانتظار' : 'Back to tentative'}
                        </button>
                        <span className="text-[11px] text-slate-500">
                          {ar ? 'متاح فقط قبل أي دفعات أو رسوم مرحّلة — وستبدأ مهلة تأكيد جديدة.' : 'Only before any payments or posted charges — a fresh confirmation deadline starts.'}
                        </span>
                      </div>
                    )
                  )}
                  {statusError && <div className="font-bold text-rose-600 dark:text-rose-400">{statusError}</div>}
                </div>
              )}
              {tab === 'overview' && (
                <div className="space-y-4">
                  {/* Channel badge row — the booking's source at a glance,
                      with collection mode, channel-vs-direct rate and
                      settlement state (from the channel money endpoint).
                      The money endpoint's booking row carries channel_code
                      + channel_name_ar, which the detail payload lacks. */}
                  {(() => {
                    const drawerChannel: ChannelSource = {
                      ...data.booking,
                      channel_code: channelMoney?.booking?.channel_code ?? data.booking.channel_code ?? null,
                      channel_name_ar: channelMoney?.channelName || data.booking.channel_name_ar || null,
                      channel_name_en: data.booking.channel_name_en || null,
                    };
                    return (
                      <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 space-y-1.5">
                        <ChannelRow
                          channel={drawerChannel}
                          stays={data.stays}
                          currency={data.booking.currency || currency}
                          ar={ar}
                          settlement={channelMoney ? { outstanding: channelMoney.outstanding, net: channelMoney.channelNet } : null}
                          showExternalCode
                        />
                      </div>
                    );
                  })()}
                  {/* Quick financial banner — three guest lines:
                      الإجمالي / مؤكد / المتبقي على النزيل (guestDue).
                      Pending has its own amber line below — it is money
                      already collected, awaiting confirmation. */}
                  <div className="grid grid-cols-3 gap-3 text-center">
                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700">
                      <div className="text-[11px] text-slate-500">{ar ? 'الإجمالي' : 'Total'}</div>
                      <div className="font-extrabold text-sm text-slate-900 dark:text-white">{fmtMoney(Math.max(data.financials.totalCharges + data.financials.plannedUnpostedRoomAmount, totalRoomSum), currency)}</div>
                    </div>
                    <div className="p-3 rounded-xl bg-emerald-50/70 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-800">
                      <div className="text-[11px] text-emerald-700 dark:text-emerald-400">{ar ? 'مؤكد' : 'Confirmed'}</div>
                      <div className="font-extrabold text-sm text-emerald-700 dark:text-emerald-300">{fmtMoney(finConfirmed, currency)}</div>
                    </div>
                    <div className="p-3 rounded-xl bg-rose-50/70 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800">
                      <div className="text-[11px] text-rose-700 dark:text-rose-400">{ar ? 'المتبقي' : 'Balance Due'}</div>
                      <div className="font-extrabold text-sm text-rose-700 dark:text-rose-300">{fmtMoney(finGuestDue, currency)}</div>
                    </div>
                  </div>
                  {finPending > 0 && (
                    <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-800 text-[11px] text-amber-700 dark:text-amber-300 font-bold flex items-center gap-1.5">
                      <Clock className="w-3.5 h-3.5 shrink-0" />
                      {ar ? `معلّق — تم التحصيل، بانتظار التأكيد: ${fmtMoney(finPending, currency)}` : `Pending — collected, awaiting confirmation: ${fmtMoney(finPending, currency)}`}
                    </div>
                  )}

                  {/* Track 1 P0 — money exceptions, each its own line, only
                      when it exists (same rules as the booking card). */}
                  {data.financials.legacyFxUnknown && (
                    <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-800 text-[11px] text-amber-700 dark:text-amber-300 font-bold">
                      {ar
                        ? `⚠ لا يوجد سعر صرف لتحويل دفعة قديمة (${(data.financials.legacyFxCurrencies || []).join('، ') || 'عملة أجنبية'}) — لم تُحتسب في المدفوع، والمتبقي قد يكون أعلى من الحقيقي`
                        : `⚠ No exchange rate for a legacy payment (${(data.financials.legacyFxCurrencies || []).join(', ') || 'foreign currency'}) — not counted in Paid, so Due may be overstated`}
                    </div>
                  )}
                  {data.financials.approvedAwaitingGateway > 0 && (
                    <div className="text-[11px] text-sky-600 dark:text-sky-400 font-semibold">
                      {ar ? `بانتظار التسوية من البوابة: ${fmtMoney(data.financials.approvedAwaitingGateway, currency)}` : `Awaiting gateway settlement: ${fmtMoney(data.financials.approvedAwaitingGateway, currency)}`}
                    </div>
                  )}
                  {(data.financials.overpayment || 0) > 0 && (
                    <div className="text-[11px] text-emerald-600 dark:text-emerald-400 font-semibold">
                      {ar ? `مدفوع زيادة: ${fmtMoney(data.financials.overpayment || 0, currency)}` : `Overpaid: ${fmtMoney(data.financials.overpayment || 0, currency)}`}
                    </div>
                  )}
                  {data.financials.rejectedAmount > 0 && (
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 font-semibold">
                      {ar ? `مدفوعات مرفوضة: ${fmtMoney(data.financials.rejectedAmount, currency)}` : `Rejected payments: ${fmtMoney(data.financials.rejectedAmount, currency)}`}
                    </div>
                  )}
                  {data.financials.pendingApprovalAmount > 0 && (
                    <div className="text-[11px] text-amber-600 dark:text-amber-400 font-semibold">
                      {ar ? `معلّق — تم التحصيل، بانتظار التأكيد: ${fmtMoney(data.financials.pendingApprovalAmount, currency)}` : `Pending — collected, awaiting confirmation: ${fmtMoney(data.financials.pendingApprovalAmount, currency)}`}
                    </div>
                  )}

                  {/* Channel split: channel nights (paid by the channel) vs
                      direct extension nights (paid by the guest) */}
                  {channelMoney && channelMoney.channelStays && channelMoney.channelStays.length > 0 && (
                    <div className="p-4 rounded-xl border-2 border-amber-300 dark:border-amber-700 bg-amber-50/60 dark:bg-amber-950/20 space-y-3 text-xs">
                      <div className="font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5 flex-wrap">
                        <ChannelBadge channel={{ ...data.booking, channel_code: channelMoney.booking?.channel_code ?? data.booking.channel_code ?? null, channel_name_ar: channelMoney.channelName || data.booking.channel_name_ar || null }} ar={ar} />
                        {(() => {
                          const s = channelSettlementStatus(channelMoney.outstanding, channelMoney.channelNet);
                          return s ? <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${s.cls}`}>{ar ? s.ar : s.en}</span> : null;
                        })()}
                      </div>
                      <div className="space-y-1.5">
                        <div className="font-semibold text-amber-800 dark:text-amber-200">{ar ? 'ليالي القناة — يدفعها الضيف للقناة' : 'Channel nights — paid to the channel'}</div>
                        {channelMoney.channelStays.map(s => (
                          <div key={s.id} className="flex items-center justify-between gap-2 bg-white dark:bg-slate-900 rounded-lg px-2.5 py-1.5">
                            <span>#{s.room_number} • {s.check_in_date} → {s.check_out_date} • {fmtMoney(s.nightly_rate, currency)}{ar ? ' / ليلة' : ' / night'}</span>
                            <span className="font-bold">{fmtMoney(s.channel_gross, currency)} − {fmtMoney(s.channel_commission, currency)} = {fmtMoney(s.channel_net_receivable, currency)}</span>
                          </div>
                        ))}
                        <div className="flex justify-between font-bold px-1">
                          <span>{ar ? 'إجمالي ليالي القناة' : 'Channel nights total'}</span>
                          <span>{fmtMoney(channelMoney.channelGross || 0, currency)} − {fmtMoney(channelMoney.channelCommission || 0, currency)} = {fmtMoney(channelMoney.channelNet || 0, currency)}</span>
                        </div>
                      </div>
                      {(channelMoney.extensionStays?.length || 0) > 0 && (
                        <div className="space-y-1.5">
                          <div className="font-semibold text-emerald-800 dark:text-emerald-200">{ar ? 'ليالي التمديد المباشرة — يدفعها الضيف في الفندق (لا عمولة عليها)' : 'Direct extension nights — paid at the hotel (no commission)'}</div>
                          {channelMoney.extensionStays!.map(s => (
                            <div key={s.id} className="flex items-center justify-between gap-2 bg-white dark:bg-slate-900 rounded-lg px-2.5 py-1.5">
                              <span>#{s.room_number} • {s.check_in_date} → {s.check_out_date} • {fmtMoney(s.nightly_rate, currency)}{ar ? ' / ليلة' : ' / night'}</span>
                              <span className="font-bold">{fmtMoney(s.total_room_amount + (s.half_day_amount || 0), currency)}</span>
                            </div>
                          ))}
                          <div className="flex justify-between font-bold px-1">
                            <span>{ar ? 'إجمالي التمديد المباشر' : 'Direct extension total'}</span>
                            <span>{fmtMoney(channelMoney.extensionTotal || 0, currency)}</span>
                          </div>
                        </div>
                      )}
                      <div className="flex justify-between font-bold border-t border-amber-200 dark:border-amber-800 pt-2">
                        <span>{ar ? 'مستحق على القناة (لم يُستلم بعد)' : 'Outstanding receivable from channel'}</span>
                        <span className={channelMoney.outstanding ? 'text-rose-600' : 'text-emerald-600'}>{fmtMoney(channelMoney.outstanding || 0, currency)}</span>
                      </div>
                      <div className="text-[11px] text-slate-500">
                        {ar ? `العمولة ${fmtMoney(channelMoney.channelCommission || 0, currency)} مصروف على القناة — لا تُخصم من حساب الضيف، ولا يُحسب الحجز «مُحصَّلاً» قبل وصول دفعة القناة فعليًا.` : `Commission ${fmtMoney(channelMoney.channelCommission || 0, currency)} is a channel expense — never deducted from the guest, and the booking is not “collected” until the channel payout is actually received.`}
                      </div>
                    </div>
                  )}

                  {/* Guest card */}
                  <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2 text-xs">
                    <div className="font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                      <User className="w-4 h-4 text-blue-500" /> {ar ? 'بيانات النزيل الرئيسي' : 'Primary Guest'}
                    </div>
                    <div className="grid grid-cols-2 gap-2 text-slate-600 dark:text-slate-300">
                      <div><span className="text-slate-400">{ar ? 'الاسم:' : 'Name:'}</span> <strong>{data.booking.full_name_ar || data.booking.full_name}</strong></div>
                      <div><span className="text-slate-400">{ar ? 'الهاتف:' : 'Phone:'}</span> <strong dir="ltr">{data.booking.phone || '—'}</strong></div>
                      <div><span className="text-slate-400">{ar ? 'رقم الهوية:' : 'ID:'}</span> <strong>{data.booking.id_number || '—'}</strong></div>
                      <div><span className="text-slate-400">{ar ? 'الجنسية:' : 'Nationality:'}</span> <strong>{data.booking.nationality || '—'}</strong></div>
                    </div>
                  </div>

                  {/* Booking Metadata */}
                  <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2 text-xs">
                    <div className="font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                      <Building2 className="w-4 h-4 text-indigo-500" /> {ar ? 'معلومات الحجز' : 'Booking Metadata'}
                    </div>
                    <div className="grid grid-cols-2 gap-2 text-slate-600 dark:text-slate-300">
                      <div><span className="text-slate-400">{ar ? 'العملة:' : 'Currency:'}</span> <strong>{data.booking.currency || currency}</strong></div>
                      <div><span className="text-slate-400">{ar ? 'الضريبة ورسوم الخدمة:' : 'Tax & service charge:'}</span> <strong>{data.booking.tax_exempt ? (ar ? 'غير مضافة' : 'Not added') : (ar ? 'مضافة' : 'Added')}</strong></div>
                      {data.booking.group_code && (
                        <div className="col-span-2 flex items-center gap-1">
                          <Layers className="w-3.5 h-3.5 text-indigo-500" />
                          <span>{ar ? 'المجموعة:' : 'Group:'} <strong>{data.booking.group_name} ({data.booking.group_code})</strong></span>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Notes */}
                  <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-1.5 text-xs">
                    <div className="font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                      <FileText className="w-4 h-4 text-amber-500" /> {ar ? 'الطلبات الخاصة والملاحظات' : 'Special Requests & Notes'}
                    </div>
                    <p className="text-slate-600 dark:text-slate-300 whitespace-pre-wrap">
                      {data.booking.notes || (ar ? 'لا توجد ملاحظات مسجلة.' : 'No notes recorded.')}
                    </p>
                  </div>
                </div>
              )}

              {tab === 'stays' && (
                <div className="space-y-3">
                  {data.stays.map(st => {
                    const sMeta = STAY_STATUS_META[st.status] || STAY_STATUS_META.CONFIRMED;
                    const bkRow = asBookingRow()!;
                    return (
                      <div key={st.id} className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-3 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <div>
                            <div className="font-bold text-sm">#{st.room_number} — {ar ? st.room_type_name_ar : (st.room_type_name_en || st.room_type_name_ar)}</div>
                            <div className="text-[11px] text-slate-500 font-mono">{st.stay_number} • {st.meal_plan}</div>
                          </div>
                          <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${sMeta.cls}`}>{ar ? sMeta.ar : sMeta.en}</span>
                        </div>

                        <div className="grid grid-cols-3 gap-2 bg-slate-50 dark:bg-slate-800/50 rounded-lg p-2.5 text-[11px]">
                          <div><span className="text-slate-400 block">{ar ? 'الوصول' : 'Check-in'}</span><strong>{st.check_in_date}</strong></div>
                          <div><span className="text-slate-400 block">{ar ? 'المغادرة' : 'Check-out'}</span><strong>{st.check_out_date}</strong></div>
                          <div><span className="text-slate-400 block">{ar ? 'الإجمالي' : 'Total'}</span><strong>{fmtMoney(st.total_room_amount, currency)}</strong></div>
                        </div>

                        {/* Base rate vs booking rate (§10.1) + pending badge. */}
                        <div className="space-y-1">
                          <RateLines stay={st} currency={data.booking.currency || currency} ar={ar} />
                          {(() => {
                            const p = (st as StaySummary).pendingRateRequest || (st as StaySummary).pending_rate_request;
                            return p ? <PendingRateBadge request={p} ar={ar} currency={data.booking.currency || currency} /> : null;
                          })()}
                        </div>

                        {/* Suite badge per stay */}
                        {(st as unknown as { suite_id?: number | null; suite_name_ar?: string; suite_name_en?: string }).suite_id && (
                          <div>
                            <span className="px-2 py-0.5 rounded-md bg-violet-100 dark:bg-violet-900/40 text-violet-700 dark:text-violet-300 text-[11px] font-bold">
                              {ar
                                ? `${(data.booking as unknown as { suite_mode?: string }).suite_mode === 'WHOLE' ? 'سويت كامل' : 'غرفة من سويت'}: ${(st as unknown as { suite_name_ar?: string }).suite_name_ar || ''}`
                                : `${(data.booking as unknown as { suite_mode?: string }).suite_mode === 'WHOLE' ? 'Whole suite' : 'Room from suite'}: ${(st as unknown as { suite_name_en?: string }).suite_name_en || ''}`}
                            </span>
                          </div>
                        )}

                        {/* Half-day per stay */}
                        {(Boolean(st.half_day_before) || Boolean(st.half_day_after)) && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="px-2 py-0.5 rounded-md bg-violet-100 dark:bg-violet-900/40 text-violet-700 dark:text-violet-300 text-[11px] font-bold">
                              {ar
                                ? `نصف يوم ${st.half_day_before ? 'قبل الوصول' : ''}${st.half_day_before && st.half_day_after ? ' + ' : ''}${st.half_day_after ? 'بعد المغادرة' : ''}`
                                : `Half-day ${st.half_day_before ? 'before arrival' : ''}${st.half_day_before && st.half_day_after ? ' + ' : ''}${st.half_day_after ? 'after departure' : ''}`}
                            </span>
                            {(st.half_day_amount || 0) > 0 && (
                              <span className="text-[11px] font-bold text-violet-700 dark:text-violet-300">+{fmtMoney(st.half_day_amount || 0, currency)}</span>
                            )}
                            {(st.effectiveCheckInDate || st.effectiveCheckOutDate) && (
                              <span className="text-[11px] text-slate-500">
                                {ar ? 'الفترة الفعلية:' : 'Effective:'} {st.effectiveCheckInDate || st.check_in_date} → {st.effectiveCheckOutDate || st.check_out_date}
                              </span>
                            )}
                          </div>
                        )}

                        {st.guests && st.guests.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {st.guests.map(g => (
                              <span key={g.id} className="px-2 py-0.5 rounded-full bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 text-[11px]">
                                {g.full_name_ar || g.full_name} {g.is_primary ? (ar ? '(رئيسي)' : '(Primary)') : ''}
                              </span>
                            ))}
                          </div>
                        )}

                        <div className="flex flex-wrap gap-1.5 pt-1 border-t border-slate-100 dark:border-slate-800">
                          {canOperate && st.status === 'CONFIRMED' && (
                            <button onClick={() => onStayAction(bkRow, st, 'checkin')} className="btn-xs btn-green flex items-center gap-1">
                              <LogIn className="w-3.5 h-3.5" /> {ar ? 'تسجيل وصول' : 'Check-in'}
                            </button>
                          )}
                          {canOperate && st.status === 'CHECKED_IN' && (
                            <button onClick={() => onStayAction(bkRow, st, 'checkout')} className="btn-xs bg-blue-600 text-white flex items-center gap-1">
                              <LogOut className="w-3.5 h-3.5" /> {ar ? 'تسجيل مغادرة' : 'Check-out'}
                            </button>
                          )}
                          {canEdit && !['CHECKED_OUT', 'CANCELLED'].includes(st.status) && (
                            <button onClick={() => onStayAction(bkRow, st, 'edit')} className="btn-xs bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300 flex items-center gap-1">
                              <Edit3 className="w-3.5 h-3.5" /> {ar ? 'تعديل / تمديد' : 'Modify'}
                            </button>
                          )}
                          {canCancel && st.status === 'CONFIRMED' && (
                            <button onClick={() => onStayAction(bkRow, st, 'cancel')} className="btn-xs bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300 flex items-center gap-1">
                              <XCircle className="w-3.5 h-3.5" /> {ar ? 'إلغاء الغرفة' : 'Cancel Stay'}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {tab === 'finance' && (
                <div className="space-y-4 text-xs">
                  {/* Pricing breakdown */}
                  <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2">
                    <div className="font-bold text-sm">{(totalTax + totalSvc) > 0 ? (ar ? 'الأسعار والضرائب والخصومات' : 'Rates, Taxes & Discounts') : (ar ? 'الأسعار والخصومات' : 'Rates & Discounts')}</div>
                    <div className="space-y-1.5 text-slate-600 dark:text-slate-300">
                      {/* Per-stay base vs booking rate (§10.1). */}
                      {data.stays.filter(s => s.status !== 'CANCELLED').map(s => (
                        <div key={s.id} className="flex flex-wrap items-center justify-between gap-2">
                          <span>#{s.room_number} — {ar ? s.room_type_name_ar : (s.room_type_name_en || s.room_type_name_ar)}</span>
                          <RateLines stay={s} currency={data.booking.currency || currency} ar={ar} />
                        </div>
                      ))}
                      <div className="flex justify-between"><span>{(totalTax + totalSvc) > 0 ? (ar ? 'إجمالي الإقامة قبل الضريبة' : 'Room Subtotal') : (ar ? 'إجمالي الإقامة' : 'Rooms Total')}</span><strong>{fmtMoney(totalSub, currency)}</strong></div>
                      {(data.financials.halfDayTotal || 0) > 0 && (
                        <div className="flex justify-between text-violet-700 dark:text-violet-300">
                          <span>{ar ? 'نصف اليوم' : 'Half-day'}</span><strong>{fmtMoney(data.financials.halfDayTotal || 0, currency)}</strong>
                        </div>
                      )}
                      {(data.financials.servicesTotal || 0) > 0 && (
                        <div className="flex justify-between"><span>{ar ? 'الخدمات' : 'Services'}</span><strong>{fmtMoney(data.financials.servicesTotal || 0, currency)}</strong></div>
                      )}
                      {totalSvc > 0 && <div className="flex justify-between"><span>{ar ? 'رسم الخدمة' : 'Service Charge'}</span><strong>{fmtMoney(totalSvc, currency)}</strong></div>}
                      {totalTax > 0 && <div className="flex justify-between"><span>{ar ? 'الضريبة' : 'VAT / Tax'}</span><strong>{fmtMoney(totalTax, currency)}</strong></div>}
                      {data.booking.discount_value > 0 && (
                        <div className="flex justify-between text-emerald-600">
                          <span>{ar ? `الخصم (${data.booking.discount_type})` : `Discount (${data.booking.discount_type})`}</span>
                          <strong>-{data.booking.discount_value}{data.booking.discount_type === 'PERCENT' ? '%' : ` ${currency}`}</strong>
                        </div>
                      )}
                      <div className="flex justify-between pt-2 border-t border-slate-200 dark:border-slate-700 font-bold text-sm text-slate-900 dark:text-white">
                        <span>{ar ? 'إجمالي الغرف' : 'Total Rooms'}</span><span>{fmtMoney(totalRoomSum, currency)}</span>
                      </div>
                      {/* Channel nights inside the total: gross − commission
                          = net receivable from the channel (never guest due). */}
                      {(() => {
                        const t = channelStayTotals(data.stays);
                        const r = resolveChannel(data.booking);
                        if (!r.isChannel || !t.hasChannelStays) return null;
                        return (
                          <div className="flex justify-between text-sky-700 dark:text-sky-300">
                            <span>{ar ? `منها ليالي قناة (${r.labelAr}) — إجمالي − عمولة = صافي مستحق من القناة` : `Of which channel nights (${r.labelEn}) — gross − commission = net receivable`}</span>
                            <strong>{fmtMoney(t.gross, currency)} − {fmtMoney(t.commission, currency)} = {fmtMoney(t.net, currency)}</strong>
                          </div>
                        );
                      })()}
                    </div>
                  </div>

                  {/* Services */}
                  <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-sm flex items-center gap-1.5">
                        <ConciergeBell className="w-4 h-4 text-violet-500" /> {ar ? 'الخدمات' : 'Services'}
                      </span>
                      <span className="font-bold text-sm text-violet-700 dark:text-violet-300">
                        {fmtMoney(services?.total ?? data.financials.servicesTotal ?? 0, currency)}
                      </span>
                    </div>
                    {(() => {
                      const items = (services?.items || []).filter(i => i.count > 0);
                      const details = services?.details || [];
                      if (items.length === 0 && details.length === 0) {
                        return <div className="text-slate-500 text-center py-3">{ar ? 'لا توجد خدمات مضافة لهذا الحجز' : 'No services added to this booking'}</div>;
                      }
                      return (
                        <div className="space-y-2">
                          {items.length > 0 && (
                            <div className="flex flex-wrap gap-1.5">
                              {items.map(i => (
                                <span key={i.key} className="px-2 py-0.5 rounded-full bg-violet-50 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300 text-[11px] font-semibold">
                                  {ar ? i.labelAr : i.labelEn} {i.count} • {fmtMoney(i.total, currency)}
                                </span>
                              ))}
                            </div>
                          )}
                          {details.map((d, idx) => (
                            <div key={idx} className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2">
                              <div className="min-w-0">
                                <div className="font-bold truncate">{d.nameAr}</div>
                                <div className="text-[11px] text-slate-500 mt-0.5">
                                  {d.serviceDate?.slice(0, 10)} • {ar ? 'الكمية:' : 'Qty:'} {d.quantity} × {fmtMoney(d.unitPrice, currency)} • {ar ? d.billingStatusAr : d.billingStatusEn}
                                </div>
                              </div>
                              <div className="font-bold shrink-0">{fmtMoney(d.total, currency)}</div>
                            </div>
                          ))}
                        </div>
                      );
                    })()}
                  </div>

                  {/* Payments */}
                  <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-sm">{ar ? 'الدفعات وتوزيع العملات' : 'Payments & Currencies'}</span>
                      {canPay && data.booking.status !== 'CANCELLED' && finGuestDue > 0.01 && (
                        <button onClick={() => { const b = asBookingRow(); if (b) onOpenPayment(b); }} className="btn-xs btn-green">
                          + {ar ? 'إضافة دفعة' : 'Add Payment'}
                        </button>
                      )}
                      {canPay && data.booking.status !== 'CANCELLED' && finGuestDue <= 0.01 && finPending > 0 && (
                        <span className="btn-xs bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 border border-amber-300 dark:border-amber-700">
                          {ar ? 'بانتظار التأكيد' : 'Awaiting confirmation'}
                        </span>
                      )}
                    </div>
                    {data.payments.length === 0 ? (
                      <div className="text-slate-500 text-center py-4">{ar ? 'لا توجد دفعات مسجلة' : 'No payments recorded'}</div>
                    ) : (
                      <div className="space-y-2">
                        {data.payments.map(p => (
                          <div key={p.id} className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2">
                            <div>
                              <div className="font-bold flex items-center gap-1.5">
                                <span className="font-mono">{p.payment_number}</span>
                                <span className="px-1.5 py-0.5 rounded bg-slate-200 dark:bg-slate-700 text-[10px]">{p.payment_method}</span>
                                <span className="px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 text-[10px]">{p.currency}</span>
                              </div>
                              <div className="text-[11px] text-slate-500 mt-0.5">{ar ? p.cash_box_name_ar : p.cash_box_name_en} • {p.notes}</div>
                            </div>
                            <div className="text-end shrink-0">
                              <div className="font-bold text-sm">{fmtMoney(p.amount, currency)}</div>
                              <div className={`text-[10px] font-bold flex items-center justify-end gap-1 ${
                                p.status === 'APPROVED' ? 'text-emerald-600' : p.status === 'REJECTED' ? 'text-rose-600' : 'text-amber-600'
                              }`}>
                                {p.status === 'APPROVED' ? <CheckCircle2 className="w-3 h-3" /> : <Clock className="w-3 h-3" />}
                                {statusLabel(p.status, ar)}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {tab === 'history' && (
                <div className="space-y-4 text-xs">
                  {/* Arabic audit log (GET .../audit) */}
                  <div className="space-y-2">
                    <div className="font-bold text-sm text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                      <History className="w-4 h-4 text-blue-500" /> {ar ? 'سجل التدقيق' : 'Audit Log'}
                    </div>
                    {auditLogs.length === 0 ? (
                      <div className="text-center text-slate-500 py-4">{ar ? 'لا توجد قيود تدقيق مسجلة' : 'No audit entries recorded'}</div>
                    ) : (
                      auditLogs.map(log => (
                        <div key={log.id} className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="font-bold text-slate-800 dark:text-slate-100">{log.message_ar || log.action}</div>
                            <div className="text-slate-500 mt-0.5 flex flex-wrap gap-x-2">
                              {log.entity_label && <span>{log.entity_label}</span>}
                              {log.entity_type && <span>• {log.entity_type}</span>}
                              {log.action && log.message_ar && <span>• {log.action}</span>}
                            </div>
                            {log.reason && <div className="text-slate-500 mt-0.5">{ar ? 'السبب:' : 'Reason:'} {log.reason}</div>}
                          </div>
                          <div className="text-end text-[11px] text-slate-400 shrink-0">
                            <div>{log.username || 'System'}</div>
                            <div>{log.created_at}</div>
                          </div>
                        </div>
                      ))
                    )}
                  </div>

                  <div className="space-y-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                    <div className="font-bold text-sm text-slate-800 dark:text-slate-100">{ar ? 'سجل الإقامات' : 'Stay History'}</div>
                    {data.history.length === 0 ? (
                      <div className="text-center text-slate-500 py-8">{ar ? 'لا يوجد سجل عمليات' : 'No audit history'}</div>
                    ) : (
                      data.history.map(h => (
                        <div key={h.id} className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 flex items-start justify-between gap-3">
                          <div>
                            <div className="font-bold text-slate-800 dark:text-slate-100">{h.action}</div>
                            <div className="text-slate-500 mt-0.5">{h.details}</div>
                          </div>
                          <div className="text-end text-[11px] text-slate-400 shrink-0">
                            <div>{h.user_name || 'System'}</div>
                            <div>{h.created_at}</div>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Print/WhatsApp booking confirmation (batch C item 8). */}
      <BookingConfirmationModal
        open={confirmPrintOpen}
        lang={lang}
        data={confirmationData()}
        guestPhone={data?.booking.phone}
        onClose={() => setConfirmPrintOpen(false)}
      />

      {/* Track 4 OCR (WP-6): popup modal above the drawer (z-70 > drawer z-50). */}
      {ocrOpen && (
        <OcrScanModal
          open={ocrOpen}
          lang={lang}
          user={user}
          bookingId={bookingId}
          guestId={primaryGuestId}
          onClose={() => setOcrOpen(false)}
          onLinked={() => { setOcrReloadKey((k) => k + 1); }}
        />
      )}
    </div>
  );
};
